// The soul: the three documents that say who this agent is in this project, who it is
// working with, and what the project itself is. They are plain Markdown, they live where
// the user can open them, and they are the user's to edit at any time.
//
//   SOUL.md     standing character and house rules for this project — how to behave here.
//               A global one applies everywhere; a project one is read after it, so the
//               nearer file has the last word.
//   user.md     what is known about the person. Global, because the person does not change
//               when the folder does.
//   project.md  what is known about this project. Local, for the same reason.
//
// The loop may notice something worth writing down, but it never writes it: propose()
// records a suggestion, the user sees the exact line, and accept() appends it. Every
// suggestion carries the evidence it came from, so "why does it think that" always has an
// answer, and a line the user declines is never suggested again.
import fs from "node:fs/promises";
import path from "node:path";
import { displayOf, globalDirOf, projectDirOf } from "./memory.js";
import { bestVerify } from "./learn.js";

export const DIR_NAME = "soul";
export const SOUL_FILE = "SOUL.md";
export const USER_FILE = "user.md";
export const PROJECT_FILE = "project.md";
export const PROPOSALS_FILE = "proposals.json";
export const RECORD_VERSION = 1;
export const TARGETS = ["soul", "user", "project"];
export const DEFAULT_BUDGET = 1400;
export const MAX_PENDING = 24;
export const MAX_DECLINED = 60;
export const MAX_LINE = 240;

// Where an accepted line is appended. A document may have any headings the user likes;
// these are only the ones this module will add to, and it creates one if it is missing.
export const SECTIONS = {
  soul: "## How to work here",
  user: "## What is known about you",
  project: "## How this project works",
};

// Which scope each document belongs to. The soul is read from both and written to the
// project unless a scope is asked for by name.
export const SCOPES = { soul: ["global", "project"], user: ["global"], project: ["project"] };

const collapse = (value) => String(value ?? "").replace(/\s+/g, " ").trim();
const BULLET = /^\s*[-*+]\s+/;

// ─── the documents ──────────────────────────────────────────────────────────────

export function budgetOf(config) {
  const wanted = Number(config?.soulBudget);
  return Number.isFinite(wanted) && wanted > 0 ? Math.floor(wanted) : DEFAULT_BUDGET;
}

export function soulDirOf(workspace, config, scope = "project") {
  const base = scope === "global" ? globalDirOf(config) : projectDirOf(workspace, config);
  return path.join(base, DIR_NAME);
}

export function fileFor(target, { workspace, config, scope } = {}) {
  const name = { soul: SOUL_FILE, user: USER_FILE, project: PROJECT_FILE }[target];
  if (!name) return "";
  const wanted = scope || SCOPES[target][SCOPES[target].length - 1];
  return path.join(soulDirOf(workspace, config, wanted), name);
}

// The first version of each document: enough to be worth opening, and honest about who
// fills it in. Nothing here pretends to know anything yet.
export function templateFor(target, { project = "" } = {}) {
  if (target === "soul") {
    return [
      "# SOUL.md",
      "",
      "How Super Nastik should work in this project. This file is yours: edit it freely, and",
      "delete anything you disagree with. It is read at the start of every session.",
      "",
      SECTIONS.soul,
      "",
      "- Say what was checked and what was not. Never call work done on a check that did not run.",
      "",
    ].join("\n");
  }
  if (target === "user") {
    return [
      "# About you",
      "",
      "What Super Nastik has been told about the person it works with. Lines are only added",
      "here after you have seen them and said yes.",
      "",
      SECTIONS.user,
      "",
    ].join("\n");
  }
  return [
    `# ${project || "This project"}`,
    "",
    "What Super Nastik knows about this project, beyond what the code already says.",
    "Lines are only added here after you have seen them and said yes.",
    "",
    SECTIONS.project,
    "",
  ].join("\n");
}

// ─── editing a document by the line ─────────────────────────────────────────────

// One line of a profile: a single sentence, no bullet, no newlines. Anything longer is a
// paragraph, and a paragraph belongs in the file the user edits by hand.
export function normalizeLine(text) {
  const one = collapse(text).replace(BULLET, "");
  return one.length > MAX_LINE ? `${one.slice(0, MAX_LINE - 1).trimEnd()}…` : one;
}

// What two lines have to share to count as the same line. Punctuation and case are not
// meaning, so "Run npm test." and "run npm test" are one fact, not two.
export function keyOfLine(text) {
  return normalizeLine(text).toLowerCase().replace(/[^a-z0-9 ]+/g, " ").replace(/\s+/g, " ").trim();
}

export function linesUnder(document, section) {
  const lines = String(document ?? "").replace(/\r\n?/g, "\n").split("\n");
  const start = lines.findIndex((line) => line.trim().toLowerCase() === section.trim().toLowerCase());
  if (start === -1) return [];
  const found = [];
  for (const line of lines.slice(start + 1)) {
    if (/^#{1,6}\s/.test(line)) break;
    if (BULLET.test(line)) found.push(normalizeLine(line));
  }
  return found;
}

// Whether a document already says this, under any heading. A fact the user has written in
// their own words is still that fact, so the check is over the whole file.
export function hasLine(document, text) {
  const wanted = keyOfLine(text);
  if (!wanted) return true;
  return String(document ?? "").replace(/\r\n?/g, "\n").split("\n").some((line) => keyOfLine(line) === wanted);
}

// Append one bullet under a heading, creating the heading at the end if the document does
// not have it. The rest of the file is left exactly as it was: this is the user's document,
// and a tidy-up nobody asked for is a change nobody can review.
export function appendUnder(document, section, text) {
  const line = `- ${normalizeLine(text)}`;
  const body = String(document ?? "").replace(/\r\n?/g, "\n");
  if (!body.trim()) return `${section}\n\n${line}\n`;
  const lines = body.replace(/\n+$/, "").split("\n");
  const start = lines.findIndex((entry) => entry.trim().toLowerCase() === section.trim().toLowerCase());
  if (start === -1) return `${lines.join("\n")}\n\n${section}\n\n${line}\n`;
  let end = lines.length;
  for (let index = start + 1; index < lines.length; index += 1) {
    if (/^#{1,6}\s/.test(lines[index])) { end = index; break; }
  }
  let insert = end;
  while (insert > start + 1 && !lines[insert - 1].trim()) insert -= 1;
  // A heading is followed by a blank line before its first bullet, which is what the
  // Markdown the user reads everywhere else looks like.
  lines.splice(insert, 0, ...(insert === start + 1 ? ["", line] : [line]));
  return `${lines.join("\n")}\n`;
}

// ─── what the model is told ─────────────────────────────────────────────────────

// A document, trimmed to fit, cut on a line boundary and honest about the cut.
export function fit(text, budget) {
  const body = String(text ?? "").replace(/\r\n?/g, "\n").trim();
  const cap = Math.max(80, Number(budget) || 0);
  if (body.length <= cap) return body;
  const cut = body.slice(0, cap).split("\n").slice(0, -1).join("\n").trimEnd();
  return `${cut || body.slice(0, cap).trimEnd()}\n[the rest of this file was left out to save room; /soul shows all of it]`;
}

// The block that goes into the system prompt. The order is deliberate: who you are, then
// who you are working with, then what you are working on — the same order a person would
// be told, and the order that matters most if the budget cuts the end off.
export function soulBlock(documents = [], { budget = DEFAULT_BUDGET } = {}) {
  const wanted = [
    { target: "soul", title: "--- how to work in this project ---" },
    { target: "user", title: "--- what is known about the person you are working with ---" },
    { target: "project", title: "--- what is known about this project ---" },
  ];
  const cap = Math.max(200, Number(budget) || DEFAULT_BUDGET);
  const parts = [];
  let left = cap;
  for (const { target, title } of wanted) {
    const text = documents
      .filter((doc) => doc.target === target && doc.text?.trim())
      .map((doc) => stripHeadings(doc.text))
      .filter(Boolean)
      .join("\n\n");
    if (!text || left < 120) continue;
    const share = fit(text, Math.min(left, Math.max(200, Math.floor(cap / 2))));
    parts.push(`${title}\n${share}`);
    left -= share.length + title.length + 2;
  }
  return parts.join("\n\n");
}

// The prose that explains the file to the user is not worth a token in the prompt: the
// first heading and the paragraph under it are dropped, and the content is what is left.
export function stripHeadings(text) {
  const lines = String(text ?? "").replace(/\r\n?/g, "\n").split("\n");
  const start = lines.findIndex((line) => /^#{2,6}\s/.test(line) || BULLET.test(line));
  return (start === -1 ? lines : lines.slice(start)).join("\n").trim();
}

// ─── suggestions, and where they come from ──────────────────────────────────────

function hashOf(text) {
  let hash = 0;
  for (const character of String(text ?? "")) hash = (hash * 31 + character.codePointAt(0)) | 0;
  return Math.abs(hash).toString(36);
}

// A suggestion is identified by what it says, not by when it was made, so the same
// suggestion offered twice is one row, and declining it once is enough.
export function makeProposal({ target = "project", text = "", why = "", at = "" } = {}) {
  const line = normalizeLine(text);
  const key = keyOfLine(line);
  return {
    v: RECORD_VERSION,
    id: `s${hashOf(`${target}|${key}`)}`,
    target: TARGETS.includes(target) ? target : "project",
    text: line,
    why: collapse(why).slice(0, 200),
    key,
    at: at || new Date().toISOString(),
  };
}

export function describeProposal(proposal) {
  if (!proposal) return "";
  const why = proposal.why ? `  (${proposal.why})` : "";
  return `${proposal.id}  ${proposal.target}  ${proposal.text}${why}`;
}

// What the counted facts of the project are worth writing down. Every line here is read
// straight off the profile, and every one carries the count it came from: a suggestion the
// user cannot check is a suggestion they cannot fairly say yes to.
export function proposalsFromProfile(profile, { existing = {}, limit = 3 } = {}) {
  if (!profile?.episodes) return [];
  const out = [];
  const add = (target, text, why) => {
    if (out.length >= Math.max(1, limit)) return;
    if (hasLine(existing[target] || "", text)) return;
    out.push(makeProposal({ target, text, why }));
  };

  const verify = bestVerify(profile);
  if (verify && verify.passed >= 2) {
    add(
      "project",
      `The check that passes here is ${verify.command}. Run it before reporting work as done.`,
      `it passed ${verify.passed} times${verify.failed ? ` and failed ${verify.failed}` : ""}`,
    );
  }
  const files = Object.entries(profile.files || {}).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const [hot, count] = files[0] || ["", 0];
  if (hot && count >= 3) add("project", `Most work here touches ${hot}; read it before changing anything nearby.`, `${count} of ${profile.episodes} tasks touched it`);

  const outcomes = profile.outcomes || {};
  if (profile.episodes >= 5 && (outcomes.unclear || 0) > (outcomes.worked || 0)) {
    add(
      "project",
      "Most tasks here have finished without any check being run. Run the project's own check before saying a change works.",
      `${outcomes.unclear} of ${profile.episodes} tasks were never checked`,
    );
  }
  return out;
}

// ─── the store ──────────────────────────────────────────────────────────────────

async function readJson(file, fallback) {
  try {
    const data = JSON.parse(await fs.readFile(file, "utf8"));
    return data ?? fallback;
  } catch {
    return fallback;
  }
}

async function writeJson(file, data) {
  const text = `${JSON.stringify(data, null, 2)}\n`;
  const temp = `${file}.${Date.now().toString(36)}.tmp`;
  try {
    await fs.writeFile(temp, text, "utf8");
    await fs.rename(temp, file);
  } catch {
    await fs.rm(temp, { force: true }).catch(() => {});
    await fs.writeFile(file, text, "utf8");
  }
}

// The documents are read through the workspace when they sit inside an attached folder, so
// a write is backed up and announced the same way any other file change is.
async function readDoc(workspace, file) {
  try {
    if (workspace?.contains?.(file)) return await workspace.readFile(file);
    return await fs.readFile(file, "utf8");
  } catch { return null; }
}

async function writeDoc(workspace, file, text) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  if (workspace?.contains?.(file)) return workspace.writeFile(file, text);
  await fs.writeFile(file, text, "utf8");
  return { bytes: Buffer.byteLength(text, "utf8"), backup: null };
}

export async function createSoulStore({ workspace = null, config = {} } = {}) {
  const dir = soulDirOf(workspace, config, "project");
  const globalDir = soulDirOf(workspace, config, "global");
  const problems = [];
  let enabled = true;

  const note = (message) => { if (!problems.includes(message)) problems.push(message); };
  const where = (target, scope) => fileFor(target, { workspace, config, scope });

  try {
    await fs.mkdir(dir, { recursive: true });
  } catch (error) {
    enabled = false;
    note(`The soul folder could not be created (${error.code || error.message}), so nothing can be written to it this session.`);
  }

  async function documents() {
    const out = [];
    for (const target of TARGETS) {
      for (const scope of SCOPES[target]) {
        const file = where(target, scope);
        const text = await readDoc(workspace, file);
        out.push({
          target,
          scope,
          file,
          rel: displayOf(workspace, config, file),
          exists: text !== null,
          text: text || "",
        });
      }
    }
    return out;
  }

  // Everything the project currently says about one thing, whatever scope it says it in.
  // Used to decide whether a suggestion would be telling the user something they know.
  async function textOf(target) {
    const docs = await documents();
    return docs.filter((doc) => doc.target === target).map((doc) => doc.text).join("\n");
  }

  async function block(options = {}) {
    return soulBlock(await documents(), { budget: budgetOf(config), ...options });
  }

  async function init(target, { scope } = {}) {
    if (!TARGETS.includes(target)) return { ok: false, error: `There is no soul document called "${target}". Try soul, user or project.` };
    const file = where(target, scope);
    if (await readDoc(workspace, file) !== null) return { ok: false, error: `${displayOf(workspace, config, file)} already exists, so it was left alone.`, file };
    const project = path.basename(workspace?.primary || process.cwd());
    await writeDoc(workspace, file, templateFor(target, { project }));
    return { ok: true, target, file, rel: displayOf(workspace, config, file), created: true };
  }

  // Append one line to a document. This is the only way anything is ever written to them,
  // whether the line came from the user typing it or from a suggestion they accepted.
  async function add({ target = "project", text = "", scope = "", section = "" } = {}) {
    if (!TARGETS.includes(target)) return { ok: false, error: `There is no soul document called "${target}". Try soul, user or project.` };
    const line = normalizeLine(text);
    if (!line) return { ok: false, error: "There is nothing to write down." };
    const file = where(target, scope);
    const current = await readDoc(workspace, file);
    const body = current === null ? templateFor(target, { project: path.basename(workspace?.primary || process.cwd()) }) : current;
    const rel = displayOf(workspace, config, file);
    if (hasLine(body, line)) return { ok: true, already: true, target, file, rel, line };
    try {
      await writeDoc(workspace, file, appendUnder(body, section || SECTIONS[target], line));
    } catch (error) {
      note(`${rel} could not be written (${error.code || error.message}).`);
      return { ok: false, error: `${rel} could not be written: ${error.message}` };
    }
    return { ok: true, target, file, rel, line, created: current === null };
  }

  async function ledger() {
    const stored = await readJson(path.join(dir, PROPOSALS_FILE), null);
    return {
      v: RECORD_VERSION,
      pending: (Array.isArray(stored?.pending) ? stored.pending : []).filter((row) => row?.id && row?.text),
      declined: (Array.isArray(stored?.declined) ? stored.declined : []).filter((row) => row?.id),
    };
  }

  const saveLedger = (book) => writeJson(path.join(dir, PROPOSALS_FILE), {
    v: RECORD_VERSION,
    pending: book.pending.slice(-MAX_PENDING),
    declined: book.declined.slice(-MAX_DECLINED),
  });

  async function pending() {
    return (await ledger()).pending;
  }

  // Record a suggestion. It is dropped rather than stored if the document already says it
  // or if the user has already turned it down, so a list of suggestions stays a list of
  // things that have not been decided yet.
  async function suggest({ target = "project", text = "", why = "" } = {}) {
    if (!enabled) return { ok: false, error: "The soul folder is not writable, so suggestions cannot be kept." };
    const proposal = makeProposal({ target, text, why });
    if (!proposal.text) return { ok: false, error: "There is nothing to suggest." };
    if (!TARGETS.includes(target)) return { ok: false, error: `There is no soul document called "${target}". Try soul, user or project.` };
    const book = await ledger();
    if (book.declined.some((row) => row.id === proposal.id)) return { ok: true, skipped: "declined", proposal };
    if (hasLine(await textOf(proposal.target), proposal.text)) return { ok: true, skipped: "known", proposal };
    if (book.pending.some((row) => row.id === proposal.id)) return { ok: true, skipped: "pending", proposal };
    book.pending = [...book.pending, proposal];
    await saveLedger(book);
    return { ok: true, proposal, pending: Math.min(book.pending.length, MAX_PENDING) };
  }

  // Read the project's counted facts and offer what they are worth writing down. Returns
  // only what is new, so a caller can say nothing when there is nothing to say.
  async function propose({ profile = null, limit = 3 } = {}) {
    if (!enabled || !profile) return [];
    const existing = { project: await textOf("project"), user: await textOf("user"), soul: await textOf("soul") };
    const fresh = [];
    for (const candidate of proposalsFromProfile(profile, { existing, limit })) {
      const kept = await suggest(candidate);
      if (kept.ok && !kept.skipped) fresh.push(kept.proposal);
    }
    return fresh;
  }

  async function accept(idOrProposal) {
    const book = await ledger();
    const wanted = typeof idOrProposal === "string" ? idOrProposal : idOrProposal?.id;
    const proposal = book.pending.find((row) => row.id === wanted)
      || (typeof idOrProposal === "object" && idOrProposal?.text ? makeProposal(idOrProposal) : null);
    if (!proposal) return { ok: false, error: `There is no suggestion called ${wanted || "that"} waiting.` };
    const written = await add({ target: proposal.target, text: proposal.text });
    if (!written.ok) return written;
    book.pending = book.pending.filter((row) => row.id !== proposal.id);
    await saveLedger(book);
    return { ...written, id: proposal.id, why: proposal.why };
  }

  async function decline(idOrProposal) {
    const book = await ledger();
    const wanted = typeof idOrProposal === "string" ? idOrProposal : idOrProposal?.id;
    const proposal = book.pending.find((row) => row.id === wanted)
      || (typeof idOrProposal === "object" && idOrProposal?.text ? makeProposal(idOrProposal) : null);
    if (!proposal) return { ok: false, error: `There is no suggestion called ${wanted || "that"} waiting.` };
    book.pending = book.pending.filter((row) => row.id !== proposal.id);
    if (!book.declined.some((row) => row.id === proposal.id)) {
      book.declined = [...book.declined, { id: proposal.id, target: proposal.target, text: proposal.text, at: new Date().toISOString() }];
    }
    await saveLedger(book);
    return { ok: true, id: proposal.id, declined: book.declined.length };
  }

  // Removing a document is a real deletion and says which file went. Suggestions are
  // cleared as a group, because a list of things nobody decided is not worth curating.
  async function forget(what = "suggestions", { scope = "" } = {}) {
    const wanted = String(what || "").toLowerCase();
    if (wanted === "suggestions") {
      await saveLedger({ pending: [], declined: [] });
      return { ok: true, what: wanted };
    }
    if (!TARGETS.includes(wanted)) return { ok: false, error: `There is nothing called "${what}" to forget. Try soul, user, project or suggestions.` };
    const file = where(wanted, scope);
    const rel = displayOf(workspace, config, file);
    const existed = await readDoc(workspace, file) !== null;
    try { await fs.rm(file, { force: true }); }
    catch (error) { return { ok: false, error: `${rel} could not be removed: ${error.message}` }; }
    return { ok: true, what: wanted, file, rel, removed: existed };
  }

  async function report() {
    const [docs, book] = await Promise.all([documents(), ledger()]);
    return {
      dir,
      globalDir,
      enabled,
      problems: problems.slice(),
      documents: docs,
      pending: book.pending,
      declined: book.declined,
      lines: Object.fromEntries(TARGETS.map((target) => [
        target,
        docs.filter((doc) => doc.target === target).reduce((count, doc) => count + linesUnder(doc.text, SECTIONS[target]).length, 0),
      ])),
    };
  }

  return {
    dir,
    globalDir,
    get enabled() { return enabled; },
    get problems() { return problems.slice(); },
    fileFor: (target, scope) => where(target, scope),
    documents,
    textOf,
    block,
    init,
    add,
    suggest,
    propose,
    pending,
    ledger,
    accept,
    decline,
    forget,
    report,
  };
}

export default {
  createSoulStore,
  soulDirOf,
  fileFor,
  templateFor,
  budgetOf,
  normalizeLine,
  keyOfLine,
  linesUnder,
  hasLine,
  appendUnder,
  fit,
  soulBlock,
  stripHeadings,
  makeProposal,
  describeProposal,
  proposalsFromProfile,
  DIR_NAME,
  SOUL_FILE,
  USER_FILE,
  PROJECT_FILE,
  TARGETS,
  SECTIONS,
  SCOPES,
  DEFAULT_BUDGET,
};




