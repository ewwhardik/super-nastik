// The closed learning loop: what each task did, whether it actually worked, and what
// the project should be told the next time something like it comes along.
//
// Four things are kept, and every one of them is derived from something that happened:
//
//   episodes  one row per finished task — the request, the tools it used in the order it
//             used them, the files it touched, and what the verification said.
//   knacks    a procedure distilled from two or more *verified* successes that took the
//             same shape. Unverified work is never distilled: a run nobody checked is not
//             evidence, and a playbook built from one would teach a habit that may not work.
//   scars     a tool failure worth not repeating, with the advice that follows from it.
//   profile   the counted facts about this project: which verification passes here, which
//             files the work keeps returning to, which tools actually do it.
//
// Nothing here writes a skill or edits a note by itself. propose() returns proposals and
// the caller shows them; accept() is a separate call, made only once the user has said yes.
// That is the same bargain as auto-tuning: the loop may notice, the user decides.
import fs from "node:fs/promises";
import path from "node:path";
import { terms, slugify } from "./memory.js";
import { checkSkillName, renderSkillFile, writeSkill, SKILL_FILE } from "./skills.js";

export const DIR_NAME = "learn";
export const EPISODES_FILE = "episodes.jsonl";
export const KNACKS_FILE = "knacks.json";
export const SCARS_FILE = "scars.json";
export const PROFILE_FILE = "profile.json";
export const RECORD_VERSION = 1;
// Two hundred episodes is a long project history and a few hundred kilobytes at most,
// so the cap is applied on every write rather than waiting to be asked.
export const DEFAULT_MAX_EPISODES = 200;
// One verified success is an anecdote. Two of the same shape is a way of working here.
export const MIN_FOR_KNACK = 2;
export const OUTCOMES = ["worked", "failed", "unclear", "abandoned"];
export const MAX_SCARS = 60;

// Tools whose presence says nothing about how a task was done, so they are left out of
// an episode's shape: every task may or may not keep a checklist, and that is not method.
const SHAPELESS = new Set(["update_plan", "read_memory", "list_skills"]);

// Commands that are a project checking itself. A run_command that matches counts as a
// verification, because most projects are verified by their own script rather than by
// the verify tool, and an episode that was checked is the only kind worth distilling.
const VERIFY_COMMAND = /\b(test|tests|check|checks|lint|typecheck|tsc|build|pytest|jest|vitest|mocha|cargo|gradle|mvn|make)\b/i;

export function learnDirOf(workspace, config) {
  const projectDir = config?.paths?.projectDir
    || workspace?.stateDir
    || path.join(workspace?.primary || process.cwd(), ".super-nastik");
  return path.join(path.resolve(projectDir), DIR_NAME);
}

export function maxEpisodesOf(config) {
  const wanted = Number(config?.learnMax);
  return Number.isFinite(wanted) && wanted > 0 ? Math.floor(wanted) : DEFAULT_MAX_EPISODES;
}

const clean = (value, max = 400) => String(value ?? "").replace(/\s+/g, " ").trim().slice(0, max);
const countIn = (table, key, by = 1) => { if (key) table[key] = (Number(table[key]) || 0) + by; };
const topOf = (table, limit = 5) => Object.entries(table || {})
  .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
  .slice(0, Math.max(1, limit));

// ─── one episode ────────────────────────────────────────────────────────────────

let episodeSeq = 0;

export function beginEpisode({ request = "", mode = "", model = "", at = "", id = "" } = {}) {
  episodeSeq += 1;
  return {
    v: RECORD_VERSION,
    id: id || `${Date.now().toString(36)}${episodeSeq.toString(36).padStart(2, "0")}`,
    at: at || new Date().toISOString(),
    request: clean(request, 400),
    mode: String(mode || ""),
    model: String(model || ""),
    // Tools in the order they were first used, which is the part worth learning from.
    tools: [],
    files: [],
    errors: [],
    verified: "not run",
    verifyCommand: "",
    rounds: 0,
    ms: 0,
    outcome: "unclear",
    terms: [],
  };
}

// Whether a call was this task checking itself, and with what. The verify tool is the
// obvious case; a shell command that runs the project's own tests is the common one.
export function verificationFrom({ name = "", args = null, summary = "" } = {}) {
  const tool = String(name || "");
  if (tool === "verify") {
    const command = clean(args?.command || summary, 120);
    return { verified: true, command: command || "the project's own check" };
  }
  if (tool !== "run_command") return { verified: false, command: "" };
  const command = clean(args?.command, 120);
  return VERIFY_COMMAND.test(command) ? { verified: true, command } : { verified: false, command: "" };
}

// Errors that teach nothing. A refusal, an interruption or a mode that forbade the call
// are all facts about this session, not about the project, so they leave no scar.
const NOT_A_LESSON = [
  /denied/i, /interrupted/i, /aborted/i, /plan mode/i, /blocked by a/i,
  /there is no tool named/i, /no such tool/i, /stopped by the user/i,
];

export function worthRemembering(error) {
  const text = clean(error, 300);
  if (text.length < 8) return false;
  return !NOT_A_LESSON.some((pattern) => pattern.test(text));
}

export function noteTool(episode, { name = "", ok = true, error = "", files = [], args = null, summary = "" } = {}) {
  if (!episode || !name) return episode;
  const found = episode.tools.find((entry) => entry.name === name);
  const entry = found || { name, calls: 0, failed: 0 };
  entry.calls += 1;
  if (!ok) entry.failed += 1;
  if (!found) episode.tools.push(entry);

  for (const rel of Array.isArray(files) ? files : [files]) {
    const value = clean(rel, 200);
    if (value && !episode.files.includes(value) && episode.files.length < 20) episode.files.push(value);
  }
  if (!ok && worthRemembering(error) && episode.errors.length < 5) {
    episode.errors.push({ tool: name, error: clean(error, 300) });
  }
  const check = verificationFrom({ name, args, summary });
  if (check.verified) {
    // The last verification is the one that counts: a failing run followed by a fix and a
    // passing run is a task that worked, and the other way round is one that did not.
    episode.verified = ok ? "passed" : "failed";
    episode.verifyCommand = check.command;
  }
  return episode;
}

// What the episode is worth, decided by evidence and nothing else. A turn nobody checked
// is "unclear", however smoothly it went — the same rule the system prompt puts on the
// model applies to the record it leaves behind.
export function finishEpisode(episode, { ms = 0, rounds = 0, stopped = false } = {}) {
  if (!episode) return episode;
  episode.ms = Math.max(0, Math.round(Number(ms) || 0));
  episode.rounds = Math.max(0, Math.round(Number(rounds) || 0));
  episode.terms = terms([episode.request, ...episode.files.map((rel) => rel.split("/").pop())].join(" ")).slice(0, 24);
  if (stopped) episode.outcome = "abandoned";
  else if (episode.verified === "passed") episode.outcome = "worked";
  else if (episode.verified === "failed") episode.outcome = "failed";
  else episode.outcome = "unclear";
  return episode;
}

export function describeEpisode(episode) {
  if (!episode) return "";
  const when = String(episode.at || "").slice(0, 16).replace("T", " ");
  const tools = episode.tools.map((entry) => entry.name).join(" > ") || "no tools";
  const parts = [episode.id, when, episode.outcome, tools];
  if (episode.files.length) parts.push(`${episode.files.length} ${episode.files.length === 1 ? "file" : "files"}`);
  if (episode.verifyCommand) parts.push(`${episode.verified}: ${episode.verifyCommand}`);
  return parts.join("  ");
}

// ─── scars: the failures worth carrying ─────────────────────────────────────────

// Generic, true advice per tool. It is deliberately about the tool rather than about the
// particular error, because the error text is already stored beside it and a sentence
// invented from a single message would be a guess dressed as a lesson.
const ADVICE = {
  edit_file: "Read the file again and copy the exact text before editing; the string that was matched was not in it.",
  multi_edit: "Read the file first and take each old_string from what is actually there.",
  apply_patch: "Rebuild the patch from the current file: the context lines had moved.",
  write_file: "Check the path resolves inside an attached folder before writing it.",
  run_command: "This command failed here before. Read the output, or ask for the right one.",
  verify: "The project's own check failed here. Fix the cause before reporting the work done.",
  read_file: "Find the file with glob or grep first; this path was not there.",
  grep: "Widen the pattern or the folder; this search found nothing here.",
  fetch_url: "The network is not dependable here. Work from the code instead.",
};

const normalizeError = (error) => clean(error, 200)
  .toLowerCase()
  .replace(/[a-z]:\\[^\s"']+|\/[\w.\-/]{6,}/g, "<path>")
  .replace(/\d+/g, "#")
  .slice(0, 90);

export function fingerprintScar({ tool = "", error = "" } = {}) {
  return `${String(tool || "?")}|${normalizeError(error)}`;
}

export function scarsFrom(episode) {
  if (!episode || !Array.isArray(episode.errors)) return [];
  return episode.errors.map((failure) => ({
    id: fingerprintScar(failure),
    at: episode.at,
    seen: 1,
    tool: failure.tool,
    error: clean(failure.error, 300),
    request: episode.request,
    terms: Array.isArray(episode.terms) && episode.terms.length
      ? episode.terms.slice(0, 12)
      : terms(`${episode.request} ${failure.error}`).slice(0, 12),
    advice: ADVICE[failure.tool] || "It failed here before for this reason; read the error rather than trying the same call again.",
  }));
}

// The same failure twice is not two scars, it is one that has been seen twice — and how
// often it happened is exactly what decides whether it is worth a line of the prompt.
export function mergeScar(scars, scar) {
  const list = Array.isArray(scars) ? scars.slice() : [];
  const index = list.findIndex((entry) => entry.id === scar.id);
  if (index === -1) {
    list.unshift({ ...scar });
    return { scars: list.slice(0, MAX_SCARS), added: true };
  }
  const found = list[index];
  list[index] = {
    ...found,
    seen: (Number(found.seen) || 1) + 1,
    at: scar.at || found.at,
    error: scar.error || found.error,
    terms: [...new Set([...(found.terms || []), ...(scar.terms || [])])].slice(0, 16),
  };
  return { scars: list, added: false };
}

// Which scars this request should be warned about. A scar that keeps happening outranks a
// one-off with the same word overlap, because the point of the ranking is to spend a very
// small budget on the mistake most likely to be made again.
export function matchScars(text, scars = [], { limit = 3, minScore = 1 } = {}) {
  const words = terms(text);
  if (!words.length) return [];
  const scored = [];
  for (const scar of scars) {
    const pool = new Set([...(scar.terms || []), ...terms(`${scar.tool} ${scar.error}`)]);
    const matched = words.filter((word) => pool.has(word));
    const score = matched.length + Math.min(2, (Number(scar.seen) || 1) - 1);
    if (matched.length && score >= minScore) scored.push({ ...scar, score, matched });
  }
  scored.sort((a, b) => b.score - a.score || (Number(b.seen) || 1) - (Number(a.seen) || 1));
  return scored.slice(0, Math.max(1, Number(limit) || 3));
}

// ─── knacks: what worked here, twice ────────────────────────────────────────────

// An episode's shape: the tools it used, in the order it first used them. Two tasks with
// the same shape were done the same way, which is the thing a playbook can carry.
export function signatureOf(episode) {
  const names = [];
  for (const entry of episode?.tools || []) {
    if (SHAPELESS.has(entry.name) || names.includes(entry.name)) continue;
    names.push(entry.name);
    if (names.length === 6) break;
  }
  return names.join(">");
}

const commonTerms = (group) => {
  const counts = {};
  for (const episode of group) for (const word of new Set(episode.terms || [])) countIn(counts, word);
  const floor = Math.max(2, Math.ceil(group.length / 2));
  return topOf(counts, 8).filter(([, count]) => count >= floor).map(([word]) => word);
};

const knackName = (shared, signature) => {
  const fromWords = slugify(shared.slice(0, 3).join(" "));
  const fromShape = slugify((signature || "task").split(">").slice(0, 3).join(" ")) || "task";
  const base = (fromWords.length >= 3 ? fromWords : `${fromShape}-work`).slice(0, 40);
  return checkSkillName(base).ok ? base : `knack-${Math.abs(hashOf(signature)).toString(36)}`;
};

function hashOf(text) {
  let hash = 0;
  for (const character of String(text ?? "")) hash = (hash * 31 + character.codePointAt(0)) | 0;
  return hash;
}

// The body of a distilled skill. Every line in it is a count or a name taken from the
// episodes it was distilled from — there is no invented prose, because a playbook that
// asserts more than the evidence supports is worse than no playbook at all.
export function knackBody({ group, signature, files, verify, shared }) {
  const latest = group.map((episode) => String(episode.at || "")).sort().at(-1) || "";
  const lines = [
    `Distilled from ${group.length} verified run${group.length === 1 ? "" : "s"} in this project, the most recent on ${latest.slice(0, 10) || "an unrecorded day"}.`,
    "",
    `Tool order that worked: ${signature.split(">").join(" then ") || "no tools"}.`,
  ];
  if (files.length) lines.push(`Files those runs touched: ${files.map(([rel, count]) => `${rel} (${count})`).join(", ")}.`);
  if (verify) lines.push(`Checked afterwards with: ${verify}.`);
  if (shared.length) lines.push(`Recurring words in the requests: ${shared.join(", ")}.`);
  lines.push(
    "",
    "Work the same way unless the request says otherwise, and run the check above before",
    "reporting the work as done. If this order stops fitting the task, say so instead of",
    "forcing it — this file is a record of what worked, not a rule.",
  );
  return lines.join("\n");
}

// Group the verified successes by shape and offer the shapes that happened more than once.
// A shape already kept as a knack comes back as a revision rather than a second file: the
// point is a playbook that gets better, not a folder that fills up.
export function distil(episodes = [], { existing = [], declined = [], min = MIN_FOR_KNACK, limit = 3 } = {}) {
  const groups = new Map();
  for (const episode of episodes) {
    if (episode?.outcome !== "worked") continue;
    const signature = signatureOf(episode);
    if (!signature) continue;
    if (!groups.has(signature)) groups.set(signature, []);
    groups.get(signature).push(episode);
  }
  const taken = new Set(existing.map((knack) => knack.name));
  const refused = new Set(declined.map((entry) => entry.signature || entry));
  const proposals = [];

  for (const [signature, group] of groups) {
    if (group.length < Math.max(1, Number(min) || MIN_FOR_KNACK)) continue;
    const kept = existing.find((knack) => knack.signature === signature);
    if (refused.has(signature) && !kept) continue;
    // A knack already distilled from these very episodes has nothing new to say.
    if (kept && Number(kept.runs) >= group.length) continue;

    const shared = commonTerms(group);
    const fileCounts = {};
    for (const episode of group) for (const rel of episode.files || []) countIn(fileCounts, rel);
    const verifyCounts = {};
    for (const episode of group) countIn(verifyCounts, episode.verifyCommand);
    const files = topOf(fileCounts, 4);
    const verify = topOf(verifyCounts, 1)[0]?.[0] || "";

    let name = kept?.name || knackName(shared, signature);
    if (!kept) {
      let attempt = 2;
      while (taken.has(name)) { name = `${knackName(shared, signature).slice(0, 38)}-${attempt}`; attempt += 1; }
      taken.add(name);
    }
    proposals.push({
      name,
      signature,
      runs: group.length,
      revision: kept ? (Number(kept.revision) || 1) + 1 : 1,
      replaces: kept ? kept.name : "",
      from: group.map((episode) => episode.id),
      terms: shared,
      files: files.map(([rel]) => rel),
      verify,
      description: `How ${group.length > 2 ? "tasks like this are" : "this kind of task was"} carried out in this project: ${signature.split(">").join(" then ")}.`,
      when: shared.length
        ? `the request involves ${shared.slice(0, 4).join(", ")}`
        : `the task takes the same shape: ${signature.split(">").join(" then ")}`,
      body: knackBody({ group, signature, files, verify, shared }),
    });
  }
  proposals.sort((a, b) => b.runs - a.runs || a.name.localeCompare(b.name));
  return proposals.slice(0, Math.max(1, Number(limit) || 3));
}

export function renderKnack(proposal) {
  return renderSkillFile({
    name: proposal.name,
    description: proposal.description,
    when: proposal.when,
    body: proposal.body,
  });
}

// ─── the project profile ────────────────────────────────────────────────────────

export function emptyProfile() {
  return {
    v: RECORD_VERSION,
    since: "",
    updatedAt: "",
    episodes: 0,
    outcomes: { worked: 0, failed: 0, unclear: 0, abandoned: 0 },
    tools: {},
    files: {},
    verify: {},
    models: {},
  };
}

export function updateProfile(profile, episode) {
  const next = { ...emptyProfile(), ...(profile || {}) };
  next.outcomes = { ...emptyProfile().outcomes, ...(next.outcomes || {}) };
  next.tools = { ...(next.tools || {}) };
  next.files = { ...(next.files || {}) };
  next.verify = { ...(next.verify || {}) };
  next.models = { ...(next.models || {}) };
  if (!episode) return next;

  next.episodes += 1;
  next.since = next.since || episode.at || "";
  next.updatedAt = episode.at || new Date().toISOString();
  countIn(next.outcomes, OUTCOMES.includes(episode.outcome) ? episode.outcome : "unclear");
  for (const entry of episode.tools || []) countIn(next.tools, entry.name, entry.calls || 1);
  for (const rel of episode.files || []) countIn(next.files, rel);
  if (episode.model) countIn(next.models, episode.model);
  if (episode.verifyCommand) {
    const seen = next.verify[episode.verifyCommand] || { passed: 0, failed: 0 };
    next.verify[episode.verifyCommand] = {
      passed: seen.passed + (episode.verified === "passed" ? 1 : 0),
      failed: seen.failed + (episode.verified === "failed" ? 1 : 0),
    };
  }
  // The counts are the whole profile, so they are the thing that has to stay small: only
  // the names that keep coming back are worth carrying between sessions.
  next.files = Object.fromEntries(topOf(next.files, 40));
  next.tools = Object.fromEntries(topOf(next.tools, 30));
  return next;
}

// The verification this project actually passes with. A command that has failed more often
// than it has passed is not recommended, because a check nobody can pass teaches nothing.
export function bestVerify(profile) {
  const rows = Object.entries(profile?.verify || {})
    .map(([command, counts]) => ({ command, passed: Number(counts?.passed) || 0, failed: Number(counts?.failed) || 0 }))
    .filter((row) => row.passed > 0)
    .sort((a, b) => b.passed - a.passed || a.failed - b.failed);
  return rows[0] || null;
}

export function renderProfile(profile, { limit = 4 } = {}) {
  if (!profile?.episodes) return "";
  const lines = [];
  const outcomes = profile.outcomes || {};
  lines.push(`${profile.episodes} task${profile.episodes === 1 ? "" : "s"} recorded in this project: ${outcomes.worked || 0} verified, ${outcomes.failed || 0} failed, ${outcomes.unclear || 0} never checked.`);
  const verify = bestVerify(profile);
  if (verify) lines.push(`The check that passes here: ${verify.command} (${verify.passed} passed${verify.failed ? `, ${verify.failed} failed` : ""}).`);
  const files = topOf(profile.files, limit).filter(([, count]) => count > 1);
  if (files.length) lines.push(`Work here keeps returning to: ${files.map(([rel, count]) => `${rel} (${count})`).join(", ")}.`);
  const tools = topOf(profile.tools, limit);
  if (tools.length) lines.push(`Tools that do the work here: ${tools.map(([name, count]) => `${name} (${count})`).join(", ")}.`);
  return lines.join("\n");
}

// ─── what the model is told ─────────────────────────────────────────────────────

// The block that goes into the system prompt. Knacks are deliberately absent from it:
// an accepted knack is written as a project skill, so the skills index already names it,
// and saying the same thing twice in a small window is a poor trade for the room.
//
// `budget` is in characters and is a ceiling, not a target — a project with nothing to say
// contributes nothing, and a project with plenty is cut with a line saying what was cut.
export function learningBlock({ profile = null, scars = [], request = "" } = {}, { budget = 700, scarLimit = 3 } = {}) {
  const sections = [];
  const facts = renderProfile(profile);
  if (facts) sections.push(facts);

  const warned = matchScars(request, scars, { limit: scarLimit });
  if (warned.length) {
    sections.push([
      "What has gone wrong here before, so it does not go wrong again:",
      ...warned.map((scar) => {
        const seen = (Number(scar.seen) || 1) > 1 ? ` (seen ${scar.seen} times)` : "";
        return `- ${scar.tool} failed${seen}: ${clean(scar.error, 140)} ${scar.advice}`;
      }),
    ].join("\n"));
  }
  if (!sections.length) return "";

  const cap = Math.max(120, Number(budget) || 700);
  let text = sections.join("\n\n");
  if (text.length > cap) {
    const cut = text.slice(0, cap).split("\n").slice(0, -1).join("\n");
    text = `${cut}\n[the rest of what this project has learned was left out to save room; /learn shows all of it]`;
  }
  return text;
}

// ─── the store on disk ──────────────────────────────────────────────────────────

// Episodes are appended, one JSON object per line: appending is the cheapest safe write
// there is, and a line truncated by a crash costs one episode rather than the history.
// The three small documents beside it are written temp-then-rename.

async function readJson(file, fallback) {
  try {
    const data = JSON.parse(await fs.readFile(file, "utf8"));
    return data ?? fallback;
  } catch {
    return fallback;
  }
}

async function writeText(file, text) {
  const temp = `${file}.${Date.now().toString(36)}.tmp`;
  try {
    await fs.writeFile(temp, text, "utf8");
    await fs.rename(temp, file);
  } catch {
    // Some network shares and some containers will not rename across their own storage.
    // A store that works is worth more than a store that is atomic, so the plain write
    // is the fallback rather than a failure.
    await fs.rm(temp, { force: true }).catch(() => {});
    await fs.writeFile(file, text, "utf8");
  }
}

const writeJson = (file, data) => writeText(file, `${JSON.stringify(data, null, 2)}\n`);

// Read an episode back defensively. Anything that is not an episode becomes null and is
// counted by the caller: one bad line must not cost a project its whole history.
export function reviveEpisode(data) {
  if (!data || typeof data !== "object" || !data.id) return null;
  const episode = beginEpisode({ request: data.request, mode: data.mode, model: data.model, at: data.at, id: String(data.id) });
  episode.tools = (Array.isArray(data.tools) ? data.tools : [])
    .filter((entry) => entry?.name)
    .map((entry) => ({ name: String(entry.name), calls: Number(entry.calls) || 1, failed: Number(entry.failed) || 0 }));
  episode.files = (Array.isArray(data.files) ? data.files : []).map((rel) => clean(rel, 200)).filter(Boolean).slice(0, 20);
  episode.errors = (Array.isArray(data.errors) ? data.errors : [])
    .filter((row) => row?.tool)
    .map((row) => ({ tool: String(row.tool), error: clean(row.error, 300) }));
  episode.verified = ["passed", "failed", "not run"].includes(data.verified) ? data.verified : "not run";
  episode.verifyCommand = clean(data.verifyCommand, 120);
  episode.rounds = Number(data.rounds) || 0;
  episode.ms = Number(data.ms) || 0;
  episode.outcome = OUTCOMES.includes(data.outcome) ? data.outcome : "unclear";
  episode.terms = (Array.isArray(data.terms) ? data.terms : []).slice(0, 24).map(String);
  return episode;
}
// The store. It owns one folder inside the project's state directory and degrades to a
// no-op if that folder cannot be made: a project on a read-only checkout should still be
// able to run the agent, it just has nothing to learn with.
export async function createLearningStore({ workspace = null, config = {} } = {}) {
  const dir = learnDirOf(workspace, config);
  const max = maxEpisodesOf(config);
  const problems = [];
  let enabled = true;

  const note = (message) => { if (!problems.includes(message)) problems.push(message); };
  const at = (name) => path.join(dir, name);

  try {
    await fs.mkdir(dir, { recursive: true });
  } catch (error) {
    enabled = false;
    note(`Nothing can be learned this session: ${dir} could not be created (${error.code || error.message}).`);
  }

  async function episodes({ limit = 0 } = {}) {
    if (!enabled) return [];
    let text = "";
    try {
      text = await fs.readFile(at(EPISODES_FILE), "utf8");
    } catch (error) {
      if (error.code !== "ENOENT") note(`The episode log could not be read (${error.code || error.message}).`);
      return [];
    }
    const rows = [];
    let skipped = 0;
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      let episode = null;
      try { episode = reviveEpisode(JSON.parse(line)); } catch { episode = null; }
      if (episode) rows.push(episode);
      else skipped += 1;
    }
    if (skipped) note(`${skipped} line${skipped === 1 ? "" : "s"} of the episode log could not be read and were skipped.`);
    const wanted = Number(limit) || 0;
    return wanted > 0 ? rows.slice(-wanted) : rows;
  }

  async function scars() {
    const stored = await readJson(at(SCARS_FILE), []);
    return Array.isArray(stored) ? stored.filter((scar) => scar?.id && scar?.tool) : [];
  }
  async function profile() {
    const stored = await readJson(at(PROFILE_FILE), null);
    const empty = emptyProfile();
    if (!stored || typeof stored !== "object") return empty;
    return {
      ...empty,
      ...stored,
      outcomes: { ...empty.outcomes, ...(stored.outcomes || {}) },
      tools: stored.tools && typeof stored.tools === "object" ? stored.tools : {},
      files: stored.files && typeof stored.files === "object" ? stored.files : {},
      verify: stored.verify && typeof stored.verify === "object" ? stored.verify : {},
      models: stored.models && typeof stored.models === "object" ? stored.models : {},
      episodes: Number(stored.episodes) || 0,
    };
  }

  // The knack ledger: which shapes were kept, and which were offered and turned down. The
  // declined list is why a proposal the user said no to is not offered again next week.
  async function ledger() {
    const stored = await readJson(at(KNACKS_FILE), null);
    return {
      v: RECORD_VERSION,
      kept: (Array.isArray(stored?.kept) ? stored.kept : []).filter((knack) => knack?.name),
      declined: (Array.isArray(stored?.declined) ? stored.declined : []).filter((entry) => entry?.signature),
    };
  }

  async function append(episode) {
    await fs.appendFile(at(EPISODES_FILE), `${JSON.stringify(episode)}\n`, "utf8");
    const rows = await episodes();
    if (rows.length <= max) return rows.length;
    // The cap is kept on the way in rather than on the way out, so the log never grows
    // past it even if /learn is never opened.
    const kept = rows.slice(-max);
    await writeText(at(EPISODES_FILE), `${kept.map((row) => JSON.stringify(row)).join("\n")}\n`);
    return kept.length;
  }
  // Everything a finished episode changes, in one call: the log, the scars it leaves and
  // the project's counts. No knack is written here — a playbook needs the user's yes.
  async function record(episode) {
    if (!episode?.id) return { ok: false, error: "There is no episode to record." };
    if (!enabled) return { ok: false, error: "The learning store is not writable, so this task was not recorded." };
    try {
      const total = await append(episode);
      const fresh = scarsFrom(episode);
      let list = await scars();
      let added = 0;
      for (const scar of fresh) {
        const merged = mergeScar(list, scar);
        list = merged.scars;
        if (merged.added) added += 1;
      }
      if (fresh.length) await writeJson(at(SCARS_FILE), list);
      const next = updateProfile(await profile(), episode);
      await writeJson(at(PROFILE_FILE), next);
      return { ok: true, id: episode.id, outcome: episode.outcome, episodes: total, scars: fresh.length, newScars: added, profile: next };
    } catch (error) {
      note(`An episode could not be recorded (${error.code || error.message}).`);
      return { ok: false, error: error.message };
    }
  }

  // A recorder for one task. The agent holds it for the length of a turn, tells it about
  // each tool call as it happens, and finishes it once — after which it is on disk.
  function begin(seed = {}) {
    const episode = beginEpisode(seed);
    const startedAt = Date.now();
    let done = false;
    return {
      episode,
      get id() { return episode.id; },
      tool(call) { noteTool(episode, call); return this; },
      async finish({ rounds = 0, stopped = false, ms = 0 } = {}) {
        if (done) return { ok: false, error: "This episode was already recorded.", episode };
        done = true;
        finishEpisode(episode, { rounds, stopped, ms: ms || Date.now() - startedAt });
        const saved = await record(episode);
        return { ...saved, episode };
      },
    };
  }
  async function propose({ limit = 3, min = MIN_FOR_KNACK } = {}) {
    const [rows, book] = await Promise.all([episodes(), ledger()]);
    return distil(rows, { existing: book.kept, declined: book.declined, min, limit });
  }

  // Accepting a proposal writes it as a project skill, which is how a knack reaches the
  // model: the skills index already carries it into the prompt, so nothing else is needed.
  // An existing file is only replaced when this ledger is the thing that wrote it — a
  // hand-written skill that happens to share the name is left alone and reported.
  async function accept(proposal) {
    if (!proposal?.name) return { ok: false, error: "There is nothing to accept." };
    if (!enabled) return { ok: false, error: "The learning store is not writable." };
    const book = await ledger();
    const owned = book.kept.some((knack) => knack.name === proposal.name);
    const written = await writeSkill(
      { name: proposal.name, description: proposal.description, when: proposal.when, body: proposal.body },
      { workspace, config, scope: "project", overwrite: owned },
    );
    if (!written.ok) return written;
    book.kept = [
      ...book.kept.filter((knack) => knack.name !== proposal.name && knack.signature !== proposal.signature),
      {
        name: proposal.name,
        signature: proposal.signature,
        runs: Number(proposal.runs) || 1,
        revision: Number(proposal.revision) || 1,
        from: Array.isArray(proposal.from) ? proposal.from : [],
        verify: proposal.verify || "",
        at: new Date().toISOString(),
        file: written.file,
      },
    ];
    book.declined = book.declined.filter((entry) => entry.signature !== proposal.signature);
    await writeJson(at(KNACKS_FILE), book);
    return { ok: true, name: proposal.name, file: written.file, revision: Number(proposal.revision) || 1, kept: book.kept.length };
  }

  async function decline(proposal) {
    const signature = proposal?.signature || "";
    if (!signature) return { ok: false, error: "There is nothing to decline." };
    if (!enabled) return { ok: false, error: "The learning store is not writable." };
    const book = await ledger();
    if (!book.declined.some((entry) => entry.signature === signature)) {
      book.declined = [...book.declined, { signature, name: proposal.name || "", at: new Date().toISOString() }].slice(-40);
    }
    await writeJson(at(KNACKS_FILE), book);
    return { ok: true, signature, declined: book.declined.length };
  }
  // Undo an accept. Only a folder this ledger wrote is removed, only when it still looks
  // like the skill that was written, and the shape goes on the declined list so the next
  // idle moment does not offer the very thing that was just thrown away.
  async function revert(name) {
    const wanted = checkSkillName(name);
    if (!wanted.ok) return wanted;
    const book = await ledger();
    const knack = book.kept.find((entry) => entry.name === wanted.name);
    if (!knack) return { ok: false, error: `No knack called ${wanted.name} was distilled here, so there is nothing to undo.` };

    let removed = false;
    const folder = knack.file ? path.dirname(knack.file) : "";
    if (folder && path.basename(folder) === wanted.name) {
      const isSkill = await fs.stat(path.join(folder, SKILL_FILE)).then(() => true).catch(() => false);
      if (isSkill) {
        try { await fs.rm(folder, { recursive: true, force: true }); removed = true; }
        catch (error) { note(`The knack folder could not be removed (${error.code || error.message}).`); }
      }
    }
    book.kept = book.kept.filter((entry) => entry.name !== wanted.name);
    if (knack.signature && !book.declined.some((entry) => entry.signature === knack.signature)) {
      book.declined = [...book.declined, { signature: knack.signature, name: wanted.name, at: new Date().toISOString() }].slice(-40);
    }
    await writeJson(at(KNACKS_FILE), book);
    return { ok: true, name: wanted.name, removed, file: knack.file || "", kept: book.kept.length };
  }

  // What goes into the system prompt for this request, built from the profile and the
  // scars that match it. Cheap enough to call on every prompt build.
  async function block(request = "", options = {}) {
    if (!enabled) return "";
    const [facts, list] = await Promise.all([profile(), scars()]);
    return learningBlock({ profile: facts, scars: list, request }, options);
  }
  // Everything /learn shows, in one read.
  async function report({ limit = 8 } = {}) {
    const [rows, book, list, facts] = await Promise.all([episodes(), ledger(), scars(), profile()]);
    return {
      dir,
      enabled,
      max,
      problems: problems.slice(),
      total: rows.length,
      recent: rows.slice(-Math.max(1, limit)).reverse(),
      knacks: book.kept,
      declined: book.declined,
      scars: list,
      profile: facts,
      facts: renderProfile(facts),
    };
  }

  // Forgetting is part of the bargain: what the loop noticed, the user can unnotice. The
  // knack files themselves are left where they are — those are skills now, and removing
  // one is revert()'s job, which says out loud what it deletes.
  async function forget(what = "all") {
    const wanted = String(what || "all").toLowerCase();
    const targets = {
      episodes: [EPISODES_FILE],
      scars: [SCARS_FILE],
      profile: [PROFILE_FILE],
      knacks: [KNACKS_FILE],
      all: [EPISODES_FILE, SCARS_FILE, PROFILE_FILE, KNACKS_FILE],
    }[wanted];
    if (!targets) return { ok: false, error: `There is nothing called "${what}" to forget. Try episodes, scars, profile, knacks or all.` };
    const gone = [];
    for (const name of targets) {
      try { await fs.rm(at(name), { force: true }); gone.push(name); }
      catch (error) { note(`${name} could not be removed (${error.code || error.message}).`); }
    }
    return { ok: true, what: wanted, removed: gone };
  }

  return {
    dir,
    max,
    get enabled() { return enabled; },
    get problems() { return problems.slice(); },
    begin,
    record,
    episodes,
    scars,
    profile,
    knacks: async () => (await ledger()).kept,
    ledger,
    propose,
    accept,
    decline,
    revert,
    block,
    report,
    forget,
  };
}

export default {
  createLearningStore,
  learnDirOf,
  maxEpisodesOf,
  beginEpisode,
  noteTool,
  finishEpisode,
  describeEpisode,
  verificationFrom,
  worthRemembering,
  scarsFrom,
  mergeScar,
  matchScars,
  fingerprintScar,
  signatureOf,
  distil,
  renderKnack,
  emptyProfile,
  updateProfile,
  bestVerify,
  renderProfile,
  learningBlock,
  reviveEpisode,
  DIR_NAME,
  OUTCOMES,
  MIN_FOR_KNACK,
  DEFAULT_MAX_EPISODES,
  MAX_SCARS,
};
