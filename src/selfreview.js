// The self-review pass: the last thing a turn does before it tells the user the work is
// done. It reads two things it can be certain about — the diff this turn actually produced,
// and the words the model just used — and reports where they disagree with each other or
// with what is on disk.
//
// Three rules keep it worth reading. Every finding is a fact, not an opinion: a conflict
// marker is in the file or it is not, and nothing here has a view on how code should be
// written. Every finding names a file and a line, so it can be acted on rather than argued
// with. And a finding is never phrased as an accusation about authorship unless the pass
// knows what the file held before, because "you added this" about a line that was already
// there is the kind of confident mistake that teaches a model to ignore the whole report.
//
// What it cannot do is stated where the model reads it. This is a rule-based pass over one
// turn's diff: it misses any fault it has no rule for, it cannot know whether the change
// was the one the user wanted, and some of what it finds will be deliberate.
import path from "node:path";
import { diffLines, diffStats } from "./diff.js";
import { SECRET_PATTERNS } from "./security/scanners.js";
import { validateSyntax } from "./tools/verify.js";

// The secret patterns are shared with the security scanners, which run them with the global
// flag to walk a file. A shared global regex carries lastIndex between calls, so testing a
// line with one would skip matches; these are the same patterns without that flag.
const SECRETS = SECRET_PATTERNS.map(({ rule, pattern, detail }) => ({
  rule, detail, re: new RegExp(pattern.source, pattern.flags.replace("g", "")),
}));

// Text that stands in for code the model did not write. The first two are markers a person
// leaves on purpose and a model leaves by accident; the rest are the sentences a model
// writes when it has summarised a file instead of producing one.
const PLACEHOLDERS = [
  { re: /(?:\/\/|#|\/\*|\*)\s*(?:TODO|FIXME|XXX|HACK)\b/, why: "a TODO or FIXME marker" },
  { re: /(?:\/\/|#|\*)\s*\.\.\.\s*$/, why: "an ellipsis where code should be" },
  { re: /\b(?:rest of (?:the )?(?:code|file|class|function|implementation|logic)|remaining (?:code|logic)|unchanged|same as (?:before|above)|as before|your code here|implementation (?:goes )?here|fill (?:this|it) in|omitted for brevity|keep (?:the )?existing)\b/i, why: "a comment standing in for code that was left out" },
  { re: /\b(?:not implemented|NotImplementedError|unimplemented|TBD)\b/i, why: "an unimplemented body" },
];

// A breakpoint is never meant to survive a change. These are reported wherever they appear,
// because no project runs on purpose with one in it.
const BREAKPOINTS = /(?:^|[^\w.$])(?:debugger\s*;?|pdb\.set_trace\s*\(\s*\)|breakpoint\s*\(\s*\))\s*$/;
const CONSOLE = /\bconsole\.(?:log|debug|dir|trace)\s*\(/;
const CONFLICT_HEAD = /^<{7}(?:\s|$)/;
const CONFLICT_TAIL = /^>{7}(?:\s|$)/;
const CONFLICT_MID = /^={7}\s*$/;

// Sentences that claim a run happened. Split from the claim about what it said, because a
// model that ran nothing and a model that ran something red need different answers.
const CLAIMS_GREEN = /\b(?:all (?:the )?tests? (?:now )?pass|tests? (?:are|all) (?:now )?passing|the tests? (?:now )?pass|test suite passes|everything passes|every test passes|tests? ran clean|no failures)\b/i;
const CLAIMS_RAN = /\b(?:I ran the tests?|I have run the tests?|ran the (?:test )?suite|after running the tests?)\b/i;
const CLAIMS_CHECKED = /\b(?:type-?checks? pass|lint(?:ing)? passes|builds? (?:cleanly|successfully)|the build passes)\b/i;
const RUNNERS = new Set(["run_tests", "verify"]);

// A claim to have changed a named file. The window between the verb and the path is short
// on purpose: "updated the parser in src/parse.js" is a claim about that file, and a
// sentence long enough to hold two clauses is not read as one.
const CLAIMED_FILE = /\b(updated|update|changed|change|edited|edit|modified|modify|rewrote|rewritten|created|create|added|wrote|write|fixed|fix|patched|patch|deleted|removed)\b([^.\n]{0,48}?)[`'"( ]((?:[\w@.-]+\/)*[\w.-]+\.(?:js|jsx|mjs|cjs|ts|tsx|py|go|rs|rb|java|c|h|cc|cpp|cs|php|swift|kt|json|md|css|scss|html|yml|yaml|toml|sh|sql))[`'")\s,;:]/gi;
const NEGATED = /\b(?:not|never|without|instead of|rather than|no need to|did ?n[o']t|does ?n[o']t|cannot|could ?n[o']t)\b/i;

const MAX_FINDINGS = 12;

// The turn's own diff, rebuilt from the checkpoints it took. A checkpoint holds every file a
// call was about to change, so the earliest one that mentions a file holds the bytes the
// turn started from; the newest content comes off disk. Files the checkpoints never covered
// are still listed, with no before: the pass then says what is in the file rather than what
// was added to it, which is the only honest thing it can say without the earlier bytes.
export async function changesSince(store, ids = [], ws = null, { extra = [] } = {}) {
  const found = new Map();
  for (const id of ids) {
    let record = null;
    try { record = store && (await store.get(id)); } catch { record = null; }
    if (!record) continue;
    for (const entry of record.files || []) {
      if (entry.skipped) continue;
      const rel = entry.rel;
      if (found.has(rel)) continue;
      found.set(rel, { rel, abs: entry.abs, before: entry.existed ? entry.before : null, existed: entry.existed });
    }
  }
  for (const name of extra) {
    const resolved = ws?.resolve ? ws.resolve(name) : { ok: true, abs: path.resolve(String(name)) };
    if (!resolved.ok) continue;
    const rel = ws?.display ? ws.display(resolved.abs) : String(name);
    if (found.has(rel)) continue;
    found.set(rel, { rel, abs: resolved.abs, before: null, existed: null });
  }

  const changes = [];
  for (const one of found.values()) {
    let after = null;
    try {
      if (one.abs) after = await (ws?.readFile ? ws.readFile(one.abs) : Promise.reject(new Error("no session")));
    } catch { after = null; }
    if (after === one.before) continue; // A checkpoint the user then declined changed nothing.
    changes.push({ ...one, after, created: one.existed === false, deleted: after === null && one.existed === true });
  }
  return changes;
}

// The lines this turn put in a file, each with the line number it now sits on. A file with
// no known before is read whole: every line is a line the pass can see, and none of them is
// claimed to be new.
function addedLines(change) {
  const after = String(change.after ?? "");
  if (change.before === null || change.before === undefined) {
    return { lines: after.split("\n").map((text, at) => ({ text, line: at + 1 })), known: change.existed === false };
  }
  return {
    lines: diffLines(change.before, after)
      .filter((row) => row.type === "add")
      .map((row) => ({ text: row.text, line: row.newLine })),
    known: true,
  };
}

// A finding is a place and a sentence. `must` is a fault the pass is certain of, and a turn
// should not end on one; `check` is something that is usually a mistake and is sometimes
// deliberate, which is why the model is asked about it rather than told.
const must = (kind, file, line, note) => ({ kind, level: "must", file, line, note });
const check = (kind, file, line, note) => ({ kind, level: "check", file, line, note });

// A parser's complaint, on one line. The full report has the offending source and a caret
// under it, which is worth printing on its own and worth collapsing inside a list: the line
// that says what is wrong is the only part a list row has room for.
function oneLine(error) {
  const rows = String(error ?? "").split("\n").map((row) => row.trim()).filter(Boolean);
  const said = rows.find((row) => /(?:Error|error)\b/.test(row)) || rows[0] || "";
  const where = rows[0] && rows[0] !== said && /:\d+/.test(rows[0]) ? ` (${rows[0]})` : "";
  return `${said}${where}`.replace(/\s+/g, " ").slice(0, 200);
}

async function fileFindings(change) {
  const found = [];
  const after = String(change.after ?? "");
  const { lines, known } = addedLines(change);
  const rows = after.split("\n");

  // A conflict marker is read from the whole file, not only from what changed: half a
  // conflict left behind by an earlier edit is the same fault, and it is never intentional.
  const head = rows.findIndex((row) => CONFLICT_HEAD.test(row));
  const conflicted = head >= 0 && rows.some((row) => CONFLICT_TAIL.test(row) || CONFLICT_MID.test(row));
  if (conflicted) {
    found.push(must("conflict", change.rel, head + 1,
      "a merge conflict marker is in the file, so this was written over a conflict rather than through it"));
  }

  if (change.before && change.before.trim() && !after.trim()) {
    // A file that ends with a newline has not got an extra empty line at the end of it, and
    // a count that says it has is the kind of small wrongness that costs the report its
    // authority.
    const held = change.before.replace(/\n$/, "").split("\n").length;
    found.push(must("emptied", change.rel, 0, `the file held ${held} lines and is now empty`));
  }

  // A file with a conflict marker in it does not parse, and saying so twice would bury the
  // one line that explains why.
  const parsed = conflicted ? { checked: false } : await validateSyntax(change.rel, after);
  if (parsed.checked && !parsed.ok) {
    found.push(must("unparsable", change.rel, 0, `the file does not parse: ${oneLine(parsed.error)}`));
  }

  for (const row of lines) {
    for (const secret of SECRETS) {
      // The value itself is never repeated. Naming the line is enough to act on, and a
      // transcript that quotes the key has copied it somewhere new.
      if (!secret.re.test(row.text)) continue;
      found.push(must("secret", change.rel, row.line, `${secret.detail} on this line — move it to the environment`));
      break;
    }
    if (BREAKPOINTS.test(row.text)) {
      found.push(must("breakpoint", change.rel, row.line, "a breakpoint is in the code"));
    }
    for (const kind of PLACEHOLDERS) {
      if (!kind.re.test(row.text)) continue;
      found.push(check("placeholder", change.rel, row.line,
        `${kind.why} — if the code it stands for belongs there, write it`));
      break;
    }
    // Logging is a house style in plenty of projects, so it is only worth a word when this
    // turn is what brought it in. Without the earlier bytes there is no way to know that.
    if (known && change.before && CONSOLE.test(row.text) && !CONSOLE.test(String(change.before))) {
      found.push(check("logging", change.rel, row.line,
        "this file had no console logging before this change and now does"));
    }
  }

  if (change.before && after.trim()) {
    const stats = diffStats(diffLines(change.before, after));
    if (stats.removed >= 20 && stats.removed >= stats.added * 3) {
      found.push(check("shrunk", change.rel, 0,
        `this change removed ${stats.removed} lines and added ${stats.added}`
        + " — if it was meant to be narrower, git_diff shows what went"));
    }
  }
  return found;
}

// The reply read against what the turn actually did. Nothing here is about how the code is
// written: each one is a sentence the model wrote and a record that does not support it.
function claimFindings({ text = "", ran = [], tests = null, changes = [] }) {
  const found = [];
  const said = String(text || "");
  const claimsGreen = CLAIMS_GREEN.test(said) || CLAIMS_RAN.test(said);
  const ranTests = ran.some((name) => RUNNERS.has(name));

  if (claimsGreen && !ranTests) {
    found.push(must("unrun", "", 0,
      "the reply says the tests pass and nothing in this turn ran them: run run_tests, or say"
      + " plainly that you did not run the tests"));
  } else if (claimsGreen && tests && !tests.ok) {
    const failed = tests.counts?.failed;
    found.push(must("unrun", "", 0,
      `the reply says the tests pass, and the last run in this session failed${failed ? ` with ${failed} failing` : ""}`));
  }
  if (CLAIMS_CHECKED.test(said) && !ran.includes("verify")) {
    found.push(check("unchecked", "", 0,
      "the reply says a type check, a lint or a build passed; verify is the tool that runs those"
      + " and it did not run this turn"));
  }

  const touched = new Set();
  for (const change of changes) {
    touched.add(change.rel);
    touched.add(path.posix.basename(change.rel));
  }
  const seen = new Set();
  for (const hit of `${said}\n`.matchAll(CLAIMED_FILE)) {
    const [, verb, gap, file] = hit;
    const lead = said.slice(Math.max(0, hit.index - 28), hit.index);
    if (NEGATED.test(lead) || NEGATED.test(gap)) continue;
    const name = path.posix.basename(file);
    if (touched.has(file) || touched.has(name) || seen.has(name)) continue;
    seen.add(name);
    found.push(check("unclaimed", file, 0,
      `the reply says you ${verb.toLowerCase()} this file, and no change to it is in this turn's`
      + " diff — name the file you did change, or make the change"));
  }
  return found;
}

export async function reviewTurn({ changes = [], text = "", ran = [], tests = null, limit = MAX_FINDINGS } = {}) {
  const findings = [];
  for (const change of changes) {
    if (change.deleted || change.after === null) continue;
    findings.push(...(await fileFindings(change)));
  }
  findings.push(...claimFindings({ text, ran, tests, changes }));
  const shown = findings.slice(0, Math.max(1, limit));
  return {
    findings: shown,
    hidden: Math.max(0, findings.length - shown.length),
    total: findings.length,
    files: changes.length,
    must: shown.filter((one) => one.level === "must").length,
    ok: findings.length === 0,
  };
}

const HEAD = "Self-review of the change you just made. This is a rule-based reading of this"
  + " turn's own diff and of the words you just used, so every line below is a fact about what"
  + " is on disk or what you wrote, not an opinion about it.";

const TAIL = "Fix what is wrong, then answer again. If one of these is deliberate, say so in a"
  + " line rather than editing around it. This pass reads the diff and your reply and nothing"
  + " else: it cannot tell whether the change was the one the user asked for, and it misses any"
  + " fault it has no rule for.";

const place = (one) => (one.file ? `${one.file}${one.line ? `:${one.line}` : ""}  ` : "");

// What the model is handed. Grouped, because the two groups want different answers: the
// first has to be settled before the work can be called finished, and the second has to be
// either fixed or accounted for.
export function formatReview(review) {
  if (!review || review.ok) return "";
  const groups = [
    ["Settle these before you tell the user the work is finished:", "must"],
    ["Check these, and say why if they are deliberate:", "check"],
  ];
  const body = groups.flatMap(([title, level]) => {
    const rows = review.findings
      .filter((one) => one.level === level)
      .sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line)
      .map((one) => `  ${place(one)}${one.note}`);
    return rows.length ? [title, ...rows, ""] : [];
  });
  const rest = review.hidden ? [`  … and ${review.hidden} more.`, ""] : [];
  return [HEAD, "", ...body, ...rest, TAIL].join("\n");
}

// One line for the user's screen, so a pass that adds a round is never invisible.
export function reviewSummary(review) {
  if (!review || review.ok) return "";
  const settle = review.findings.filter((one) => one.level === "must").length;
  const look = review.findings.length - settle;
  const parts = [settle ? `${settle} to settle` : "", look ? `${look} to check` : ""].filter(Boolean);
  const files = review.files === 1 ? "1 file" : `${review.files} files`;
  return `Self-review of ${files}: ${parts.join(", ")}.`;
}

export default { changesSince, reviewTurn, formatReview, reviewSummary };
