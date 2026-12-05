// The review pass: the part of the audit where something actually reads the code.
//
// Everything before this file is pattern matching. A rule fires on a line, and that rule carries a
// sentence about what the pattern usually means — written months ago, about nobody's code in
// particular. Printing that sentence under a filename is the thing this pass exists to stop. It
// reads like analysis and it is not, and a report that cannot tell those two apart cannot be
// trusted about either of them.
//
// So every lead is taken back to the file it came from, a window of real lines is cut around it,
// and a model is asked one question per file: in these exact lines, is this reachable, and what
// would you change. The answer comes back as JSON, is stamped with the model that wrote it and the
// line range it was shown, and is thrown away if it cannot say which lead it is about.
//
// The pass also asks the opposite question — what is wrong in these lines that no rule mentioned —
// because a scanner only ever finds what somebody already wrote a rule for, and the reason to have
// a model read the file at all is that it is not limited to the list.
import fsp from "node:fs/promises";
import { createFinding, SEVERITY, severityRank } from "./findings.js";

export const VERDICTS = ["vulnerable", "safe", "unclear"];

// How many lines either side of a lead the model is shown. Enough to see where a value came from
// and what happens to it after; not so much that the answer is about a different function.
export const RADIUS = 14;
export const DEEP_RADIUS = 40;

// Ceilings, so a review of a large repository is slow rather than unbounded. Every one of them is
// reported when it bites: a lead that was never looked at must not read as a lead that passed.
export const LIMITS = { files: 24, leadsPerFile: 12, linesPerFile: 340, extraPerFile: 4 };
export const DEEP_LIMITS = { files: 80, leadsPerFile: 24, linesPerFile: 900, extraPerFile: 8 };

// The briefing. Two rules carry the honesty of the whole pass: answer only about the lines you
// were shown, and say "safe" when it is safe. A reviewer that never clears anything is a reviewer
// whose confirmations mean nothing, so dismissing a lead is stated as the expected outcome rather
// than as a failure to find something.
export const REVIEW_SYSTEM = [
  "You are reviewing a security scanner's leads against the real source they came from.",
  "",
  "A lead is a pattern match. It is not a finding yet. Your job is to decide, from the lines you are",
  "shown and nothing else, whether each one is actually exploitable in this code.",
  "",
  "Rules:",
  "- Judge only what is visible in the lines given. If deciding needs a function you cannot see,",
  "  the verdict is \"unclear\" and you say which function you would need to read.",
  "- Say \"safe\" whenever the code is safe. Most scanner leads are. A review that confirms",
  "  everything is worth nothing.",
  "- Never restate the rule's own description back as your analysis. Describe what THIS code does:",
  "  name the variable, the caller, the line the untrusted value enters on.",
  "- \"input\" must quote the actual expression carrying untrusted data, with its line number, or be",
  "  empty. Do not guess a path you cannot see.",
  "- A fix is a concrete change to these lines: the call to use instead, the check to add, the",
  "  parameter to bind. Not \"validate input\".",
  "- In \"extra\", report weaknesses you can see in these lines that no lead mentions. Anything real:",
  "  authorization gaps, unsafe deserialization, race conditions, path traversal, missing output",
  "  encoding, logic errors that let a check be skipped. Leave it empty if there are none.",
  "- For a vulnerable or unclear lead, preserve the reasoning chain in evidence: short entries for",
  "  the untrusted source, each meaningful transform or missing barrier, and the sensitive sink.",
  "  Use an empty array when the lines do not support a chain; never invent a caller or a line.",
  "",
  "Answer with one JSON object and nothing else. No prose before it, no code fence around it:",
  '{"leads":[{"ref":"L1","verdict":"vulnerable|safe|unclear","input":"expr on line N or empty",',
  '"why":"what this code does","impact":"what an attacker gets","fix":"the change to make",',
  '"evidence":["source: req.body.id (line 12)","sink: db.query (line 18)"],',
  '"severity":"critical|high|medium|low|info"}],',
  '"extra":[{"line":N,"title":"short name","severity":"high","input":"","why":"","impact":"","fix":""}]}',
].join("\n");

// ─── cutting the window ─────────────────────────────────────────────────────────

// Ranges around each lead, merged where they touch. Two leads eight lines apart are one window, so
// the model sees the code between them instead of the same function twice with a hole in it.
export function windowsFor(lineNumbers, total, radius = RADIUS, cap = LIMITS.linesPerFile) {
  const wanted = [...new Set(lineNumbers.map((n) => Math.max(1, Math.min(total, Number(n) || 1))))].sort((a, b) => a - b);
  const ranges = [];
  for (const line of wanted) {
    const from = Math.max(1, line - radius);
    const to = Math.min(total, line + radius);
    const last = ranges[ranges.length - 1];
    // A gap of three lines or less is not worth breaking the window for: the elision marker
    // would be longer than the lines it replaced.
    if (last && from <= last.to + 4) last.to = Math.max(last.to, to);
    else ranges.push({ from, to });
  }
  // The cap is spent in order, so the earliest leads are the ones that keep their context.
  const kept = [];
  let spent = 0;
  for (const range of ranges) {
    if (spent >= cap) break;
    const room = cap - spent;
    const to = Math.min(range.to, range.from + room - 1);
    kept.push({ from: range.from, to });
    spent += to - range.from + 1;
  }
  return kept;
}

// The file as the model sees it: real line numbers down the left, and a marker wherever lines were
// left out, so a verdict about "line 40" is about line 40 of the user's file.
export function renderWindows(lines, ranges) {
  const out = [];
  let previous = 0;
  for (const range of ranges) {
    if (range.from > previous + 1 && range.from > 1) out.push("     ...");
    const pad = String(range.to).length;
    for (let n = range.from; n <= range.to; n += 1) {
      out.push(`${String(n).padStart(pad, " ")} | ${lines[n - 1] ?? ""}`);
    }
    previous = range.to;
  }
  if (previous < lines.length) out.push("     ...");
  return out.join("\n");
}

// ─── the question ───────────────────────────────────────────────────────────────

// One question per file, covering every lead in it. The rule's own description is included, marked
// as the rule's claim rather than as fact, because the model needs to know what was alleged in
// order to disagree with it — and because a lead with no wording at all invites the model to invent
// the allegation as well as the verdict.
export function buildQuestion({ rel = "", lines = [], leads = [], radius = RADIUS, cap = LIMITS.linesPerFile } = {}) {
  const ranges = windowsFor(leads.map((lead) => lead.line), lines.length, radius, cap);
  const shown = new Set();
  for (const range of ranges) for (let n = range.from; n <= range.to; n += 1) shown.add(n);
  // A lead whose line fell outside the cap is not asked about, and is handed back so the caller
  // can report it as unreviewed rather than let it pass for cleared.
  const asked = leads.filter((lead) => shown.has(Math.max(1, Math.min(lines.length, Number(lead.line) || 1))));
  const dropped = leads.filter((lead) => !asked.includes(lead));
  const refs = asked.map((lead, index) => ({ ...lead, ref: `L${index + 1}` }));

  const parts = [`File: ${rel}`, `Lines in the file: ${lines.length}`, ""];
  parts.push(`Leads in this file (${refs.length}):`);
  for (const lead of refs) {
    parts.push(`[${lead.ref}] line ${lead.line} · rule ${lead.rule} · the rule calls this ${lead.severity}`);
    if (lead.claim) parts.push(`      the rule's claim, which you are judging, not repeating: ${lead.claim}`);
  }
  parts.push("", "Source, with the file's own line numbers:", renderWindows(lines, ranges));
  return { text: parts.join("\n"), leads: refs, dropped, ranges };
}

// Where the review looked, in a form a reader can open. A verdict that cannot name its lines is
// not a verdict, so this string travels with every analysis the pass writes.
export function rangeLabel(rel, ranges) {
  if (!ranges?.length) return rel;
  return `${rel}:${ranges.map((range) => (range.from === range.to ? `${range.from}` : `${range.from}-${range.to}`)).join(",")}`;
}

// ─── reading the answer ─────────────────────────────────────────────────────────

// Models wrap JSON in things. A fence, a sentence of preamble, a closing "hope that helps". This
// finds the first balanced object in the text and parses that, so a good answer inside bad
// packaging still counts — and a genuinely unparseable answer still fails, loudly, rather than
// being half-guessed by a regex.
export function extractJson(text) {
  const body = String(text ?? "");
  const start = body.indexOf("{");
  if (start < 0) return null;
  let depth = 0;
  let quoted = false;
  let escaped = false;
  for (let i = start; i < body.length; i += 1) {
    const ch = body[i];
    if (escaped) { escaped = false; continue; }
    if (quoted) {
      if (ch === "\\") escaped = true;
      else if (ch === '"') quoted = false;
      continue;
    }
    if (ch === '"') { quoted = true; continue; }
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        try { return JSON.parse(body.slice(start, i + 1)); } catch { return null; }
      }
    }
  }
  return null;
}

// A model may argue a lead up or down one rung — a rule that guesses "high" for every eval() is
// worth correcting when the input turns out to be a constant. It may not rewrite the report: no
// number of confident sentences turns a low into a critical in one step.
export function clampSeverity(ruleSeverity, wanted) {
  const base = severityRank(ruleSeverity);
  if (!SEVERITY.includes(wanted)) return SEVERITY[base] || "medium";
  const asked = severityRank(wanted);
  return SEVERITY[Math.max(base - 1, Math.min(base + 1, asked))];
}

const clip = (value, max) => String(value ?? "").replace(/\s+/g, " ").trim().slice(0, max);

// ─── turning a verdict into a finding ───────────────────────────────────────────

// The scoring rule, in one place. "vulnerable" earns `likely`, and only `likely`: reading source
// cannot prove a request reached the sink, and `confirmed` is kept for the probes that actually
// ran something. Quoting the untrusted expression is worth the top of the band, because a reviewer
// who can point at where the data enters has done the work the rule could not.
export function readVerdict(said = {}, lead = {}, { model = "", window = "" } = {}) {
  const verdict = VERDICTS.includes(said.verdict) ? said.verdict : "unclear";
  const input = clip(said.input, 200);
  const why = clip(said.why, 600);
  const impact = clip(said.impact, 400);
  const fix = clip(said.fix, 600);
  const evidence = Array.isArray(said.evidence)
    ? said.evidence.map((item) => clip(item, 180)).filter(Boolean).slice(0, 8)
    : [];
  const quoted = Boolean(input) && !/^(unknown|none|n\/a|empty)$/i.test(input);

  let confidence = "possible";
  let score = 45;
  if (verdict === "safe") { confidence = "rejected"; score = 5; }
  else if (verdict === "vulnerable") { confidence = "likely"; score = quoted ? 84 : 70; }

  // The sentence the report prints next to the number. It is the model's, about this code — never
  // the rule's stock description, which is what this whole pass exists to stop printing.
  const justification = why || (verdict === "safe"
    ? "the model read these lines and found the pattern not reachable"
    : "the model read these lines and could not decide from them alone");

  return {
    verdict,
    confidence,
    score,
    severity: verdict === "safe" ? lead.severity : clampSeverity(lead.severity, said.severity),
    justification,
    analysis: {
      by: String(model || "the model"),
      at: new Date().toISOString(),
      verdict, input, why, impact, fix, window: String(window || ""),
      evidence,
    },
  };
}

const slug = (value) => String(value || "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);

// A weakness the model saw that no rule mentions. This is the part of the pass that is not limited
// to the rule list, and it is also the part with nothing corroborating it, so it is capped: a
// discovery may be worth reading, it may never outrank a pattern hit that a probe also confirmed.
export function discoveredFinding(entry = {}, { rel = "", lines = [], model = "", window = "" } = {}) {
  const title = clip(entry.title, 120);
  const why = clip(entry.why, 600);
  if (!title && !why) return null;
  const line = Math.max(0, Math.min(lines.length, Number(entry.line) || 0));
  const input = clip(entry.input, 200);
  const confidence = input ? "possible" : "unverified";
  const finding = createFinding({
    rule: `model-${slug(title) || "finding"}`,
    title: title || "Weakness the review found",
    severity: SEVERITY.includes(entry.severity) ? entry.severity : "medium",
    confidence,
    score: input ? 50 : 28,
    justification: why || "the model reported this while reading these lines",
    source: "model",
    category: "code",
    file: rel,
    line,
    snippet: line ? String(lines[line - 1] ?? "").trim() : "",
    // `detail` and `fix` are the rule's own words everywhere else in the product. Here there is no
    // rule, so they are left empty and the model's sentences live in `analysis`, which the report
    // prints under the model's name. One field, one voice.
    rootCause: clip(entry.impact, 240),
    analysis: {
      by: String(model || "the model"),
      at: new Date().toISOString(),
      verdict: "vulnerable",
      input,
      why,
      impact: clip(entry.impact, 400),
      fix: clip(entry.fix, 600),
      window: String(window || ""),
      discovered: true,
    },
  });
  return finding;
}

// ─── the pass ───────────────────────────────────────────────────────────────────

// Every lead with a file and a line, grouped by file, one call each. Nothing here throws: a file
// that cannot be read, a call that fails, an answer that is not JSON — each of them lands in
// `errors` and adds to `skipped`, because the only unacceptable outcome is a lead that was never
// looked at reading afterwards as a lead that passed.
export async function reviewFindings({
  findings = null,
  files = [],
  ask = null,
  model = "",
  deep = false,
  radius = null,
  limits = null,
  read = null,
  minSeverity = "info",
  onStep = () => {},
  onFinding = () => {},
  signal = null,
} = {}) {
  const cap = { ...(deep ? DEEP_LIMITS : LIMITS), ...(limits || {}) };
  const reach = Number.isFinite(radius) ? radius : (deep ? DEEP_RADIUS : RADIUS);
  const out = {
    ran: false, model: String(model || ""), calls: 0, files: 0,
    reviewed: 0, cleared: 0, confirmed: 0, unclear: 0, discovered: 0,
    skipped: 0, errors: [], note: "",
  };
  if (typeof ask !== "function" || !findings) {
    out.note = "No model read this code, so every finding below is a pattern match and nothing more.";
    return out;
  }

  // Grouped in the order `list()` gives them, which is worst first, so the cap on files spends
  // itself on the findings that matter rather than on whatever sorted alphabetically first.
  const byFile = new Map();
  for (const finding of findings.list({ minSeverity })) {
    if (!finding.file || !finding.line) continue;
    // A probe that actually ran something has proven more than reading can, and a discovery is
    // already the model's own words. Neither is worth a second opinion from the same source.
    if (finding.confidence === "confirmed") continue;
    if (String(finding.source).split("+").includes("model")) continue;
    if (!byFile.has(finding.file)) byFile.set(finding.file, []);
    byFile.get(finding.file).push(finding);
  }

  const lookup = new Map(files.map((entry) => [entry.rel, entry]));
  const readFile = read || ((abs) => fsp.readFile(abs, "utf8"));

  for (const [rel, group] of byFile) {
    if (signal?.aborted) { out.skipped += group.length; continue; }
    if (out.files >= cap.files) { out.skipped += group.length; continue; }
    const entry = lookup.get(rel);
    if (!entry?.abs) { out.skipped += group.length; continue; }

    let text = "";
    try {
      text = await readFile(entry.abs);
    } catch (error) {
      out.errors.push(`${rel}: could not be re-read for review — ${error?.message || error}`);
      out.skipped += group.length;
      continue;
    }
    const lines = String(text).split("\n");

    // The lead table. `claim` is the rule's own sentence, handed over labelled as an allegation:
    // the model needs to know what was asserted in order to disagree with it.
    const leads = group.slice(0, cap.leadsPerFile).map((finding) => ({
      id: finding.id,
      line: finding.line,
      rule: finding.rule,
      severity: finding.severity,
      claim: clip(finding.detail || finding.title, 200),
    }));
    out.skipped += Math.max(0, group.length - leads.length);

    const question = buildQuestion({ rel, lines, leads, radius: reach, cap: cap.linesPerFile });
    out.skipped += question.dropped.length;
    if (!question.leads.length) continue;
    const label = rangeLabel(rel, question.ranges);
    out.files += 1;
    onStep({ file: rel, leads: question.leads.length, window: label });

    let answer = "";
    try {
      const said = await ask({ system: REVIEW_SYSTEM, user: question.text, signal });
      answer = typeof said === "string" ? said : String(said?.text ?? "");
      out.calls += 1;
    } catch (error) {
      out.errors.push(`${rel}: the review call failed — ${error?.message || error}`);
      out.skipped += question.leads.length;
      continue;
    }
    const parsed = extractJson(answer);
    if (!parsed) {
      out.errors.push(`${rel}: the review answer was not JSON, so its ${question.leads.length} lead(s) stay unreviewed`);
      out.skipped += question.leads.length;
      continue;
    }
    const byRef = new Map(question.leads.map((lead) => [lead.ref, lead]));
    const answered = new Set();
    for (const said of Array.isArray(parsed.leads) ? parsed.leads : []) {
      const lead = byRef.get(String(said?.ref || "").trim().toUpperCase());
      // A verdict that cannot name its lead is dropped rather than applied to a guess, and a
      // second verdict on the same lead is the model contradicting itself: the first one stands.
      if (!lead || answered.has(lead.ref)) continue;
      answered.add(lead.ref);
      const verdict = readVerdict(said, lead, { model, window: label });
      const updated = findings.verify(lead.id, {
        confidence: verdict.confidence,
        score: verdict.score,
        severity: verdict.severity,
        justification: verdict.justification,
        note: `${out.model || "model"} read ${label} and called this ${verdict.verdict}`,
        analysis: verdict.analysis,
        evidence: verdict.analysis.evidence,
      });
      out.reviewed += 1;
      if (verdict.verdict === "safe") out.cleared += 1;
      else if (verdict.verdict === "vulnerable") out.confirmed += 1;
      else out.unclear += 1;
      if (updated) onFinding(updated);
    }
    // A lead the answer simply did not mention is unreviewed. It is not cleared.
    out.skipped += question.leads.length - answered.size;

    for (const extra of (Array.isArray(parsed.extra) ? parsed.extra : []).slice(0, cap.extraPerFile)) {
      const made = discoveredFinding(extra, { rel, lines, model: out.model, window: label });
      if (!made) continue;
      out.discovered += 1;
      onFinding(findings.add(made));
    }
  }

  out.ran = out.calls > 0;
  const who = out.model || "the model";
  out.note = out.ran
    ? [
      `${who} read ${out.files} file${out.files === 1 ? "" : "s"} and judged ${out.reviewed} lead${out.reviewed === 1 ? "" : "s"}:`,
      `${out.confirmed} exploitable, ${out.cleared} dismissed, ${out.unclear} undecided`,
      out.discovered ? `, and found ${out.discovered} that no rule flagged` : "",
      out.skipped ? `. ${out.skipped} lead${out.skipped === 1 ? " was" : "s were"} never read and stay unreviewed` : "",
      ".",
    ].join("").replace(" .", ".")
    : "The review was asked for but no lead reached the model, so every finding below is a pattern match.";
  return out;
}

export default {
  VERDICTS, RADIUS, DEEP_RADIUS, LIMITS, DEEP_LIMITS, REVIEW_SYSTEM,
  windowsFor, renderWindows, buildQuestion, rangeLabel, extractJson,
  clampSeverity, readVerdict, discoveredFinding, reviewFindings,
};
