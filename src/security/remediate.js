// The remediation loop: detect, explain, patch, verify, retry. A finding says "here is a sink a
// scanner recognised"; this file takes the next four steps a person would. It explains the
// weakness in plain language, proposes a concrete edit to the one line, then — and this is the
// part that separates a suggestion from a fix — re-runs the same detector against the patched
// line to prove the sink is gone. When a patch does not clear the detector, the loop does not
// pretend it did: it records the failed attempt and escalates to a stronger strategy, and if
// none of them clear it, it hands back honest manual guidance instead of a false green.
//
// Everything here is deterministic and offline. The verifier is a regex family aligned with the
// built-in scanners, so "patched" means "the thing that detected this no longer fires", not a
// guess. No model call, no network, no filesystem — the caller supplies the line and its
// context, so the same function serves a unit test and a live audit.
import { classify, CLASSES, planFuzz } from "./fuzz.js";

// Resolve the remediation class of a finding. The injection family comes straight from the fuzz
// classifier so the two taxonomies never drift; the crypto and config rules the fuzzer does not
// model are matched here by rule and snippet, because they still have a clean mechanical fix.
export function remClass(finding = {}) {
  const rule = String(finding.rule || "").toLowerCase();
  const hay = `${rule} ${String(finding.snippet || "").toLowerCase()}`;
  if (/weak-crypto-(md5|sha1)/.test(rule) || (/createhash/.test(hay) && /['"](md5|sha1)['"]/.test(hay))) return "weak-hash";
  if (/weak-random/.test(rule) || /math\.random/.test(hay)) return "weak-random";
  if (/cors-wildcard/.test(rule) || /access-control-allow-origin/.test(hay)) return "cors";
  return classify(finding);
}

// The verifier. Does the dangerous shape still stand in this line? A good patch turns each of
// these false. Classes with no safe one-line fix are not listed: they have no strategy to run,
// so the loop resolves them to manual guidance rather than a mechanical edit it cannot verify.
export function stillVulnerable(cls, line) {
  const s = String(line || "");
  switch (cls) {
    case "sqli":
      return /\b(query|execute|exec|raw|prepare)\s*\(/i.test(s)
        && (/`[^`]*\$\{[^`]*}[^`]*`/.test(s) || /['"][^'"]*['"]\s*\+/.test(s) || /\+\s*(req|request|params|body|query|input|user)\b/i.test(s));
    case "command":
      return /\b(exec|execSync)\s*\(/.test(s)
        && (/\$\{/.test(s) || /['"][^'"]*['"]\s*\+/.test(s) || /\+\s*(req|request|param|arg|input|user|host|cmd|dir|file|name)\b/i.test(s));
    case "path":
      return /\b(readFile|readFileSync|createReadStream|access|stat|open|sendFile)\s*\(/.test(s)
        && /\b(req|request|params|body|query|input|user)\b/.test(s)
        && !/path\.(basename|normalize|resolve)\s*\(/.test(s);
    case "xss":
      return /\.innerHTML\s*=\s*(?!['"`]\s*<)/.test(s);
    case "weak-hash":
      return /createHash\s*\(\s*['"](md5|sha1)['"]/i.test(s);
    case "cors":
      return /access-control-allow-origin['"]?\s*[,:]\s*['"]\*/i.test(s);
    default:
      return false;
  }
}

// ─── Transforms. Each takes the source line and returns a patched line, or null when it does
// not apply to this line. They are deliberately narrow: a transform that cannot be sure it is
// safe returns null and lets the next strategy try, rather than guessing. ──

// SQL: a template literal fed to a query sink, its ${expr} holes turned into ? placeholders and
// the expressions moved into a parameter array where the driver will bind them as data.
function parameterizeTemplate(line) {
  const m = line.match(/(\b(?:query|execute|exec|raw|prepare)\s*\(\s*)`([^`]*)`(\s*\))/i);
  if (!m) return null;
  const [full, pre, body, post] = m;
  if (!body.includes("${")) return null;
  const params = [];
  const rewritten = body.replace(/\$\{([^}]*)\}/g, (_, expr) => { params.push(expr.trim()); return "?"; });
  if (!params.length) return null;
  const sql = rewritten.replace(/'/g, "\\'");
  return line.replace(full, `${pre}'${sql}', [${params.join(", ")}]${post}`);
}

// SQL: a string literal concatenated with a user expression, rewritten the same way — the
// literal keeps a ? where the value went, and the value becomes a bound parameter.
function parameterizeConcat(line) {
  const m = line.match(/(\b(?:query|execute|exec|raw|prepare)\s*\(\s*)(['"])([^'"]*)\2\s*\+\s*([^),;]+?)(\s*\))/i);
  if (!m) return null;
  const [full, pre, q, str, expr, post] = m;
  return line.replace(full, `${pre}${q}${str}?${q}, [${expr.trim()}]${post}`);
}

// Command: the naive first attempt a developer reaches for — wrap the interpolation in quotes.
// It is deliberately included so the loop can *show* it does not hold: quoting does not stop a
// shell metacharacter inside the value, so the verifier still flags it and the loop escalates.
function quoteShellArg(line) {
  const m = line.match(/\b(exec|execSync)\s*\(\s*`([^`]*\$\{[^`]*)`/i);
  if (!m) return null;
  const body = m[2];
  if (/"\$\{/.test(body)) return null;
  const quoted = body.replace(/\$\{([^}]*)\}/g, '"${$1}"');
  return line.replace(body, quoted);
}

// Command: the real fix — drop the shell and pass an argument vector, so the value can never be
// read as a second command. Works on a template literal whose first word is a fixed program.
function toExecFile(line) {
  const m = line.match(/\b(exec|execSync)\s*\(\s*`([^`]*)`\s*\)/i);
  if (!m) return null;
  const body = m[2];
  if (!body.includes("${")) return null;
  const tokens = body.match(/\$\{[^}]*\}|[^\s]+/g) || [];
  if (tokens.length < 1 || /^\$\{/.test(tokens[0])) return null;
  const prog = tokens[0];
  const args = tokens.slice(1).map((tok) => {
    const t = tok.match(/^\$\{([^}]*)\}$/);
    return t ? t[1].trim() : `'${tok.replace(/'/g, "\\'")}'`;
  });
  const fn = m[1] === "execSync" ? "execFileSync" : "execFile";
  return line.replace(m[0], `${fn}('${prog}', [${args.join(", ")}])`);
}

// Command: the same fix for the concatenation form, exec("prog fixed " + userExpr).
function toExecFileConcat(line) {
  const m = line.match(/\b(exec|execSync)\s*\(\s*(['"])([^'"]*)\2\s*\+\s*([^),;]+?)\s*\)/i);
  if (!m) return null;
  const words = m[3].trim().split(/\s+/).filter(Boolean);
  if (!words.length) return null;
  const litArgs = words.slice(1).map((w) => `'${w.replace(/'/g, "\\'")}'`);
  const fn = m[1] === "execSync" ? "execFileSync" : "execFile";
  const args = [...litArgs, m[4].trim()].join(", ");
  return line.replace(m[0], `${fn}('${words[0]}', [${args}])`);
}

// XSS: assigning to innerHTML parses the value as markup; assigning to textContent inserts it
// as text, so the identical expression can no longer smuggle a tag onto the page.
function toTextContent(line) {
  if (!/\.innerHTML\s*=/.test(line)) return null;
  const out = line.replace(/\.innerHTML(\s*=)/g, ".textContent$1");
  return out === line ? null : out;
}

// Path: wrap the user-controlled argument in path.basename, which strips every directory
// component, so "../../etc/passwd" collapses to "passwd" and cannot climb out of the base.
function wrapBasename(line) {
  const m = line.match(/\b(readFile|readFileSync|createReadStream|access|stat|open|sendFile)\s*\(\s*([^,)]+)/i);
  if (!m) return null;
  const arg = m[2].trim();
  if (/path\.(basename|normalize|resolve)/.test(arg)) return null;
  if (!/\b(req|request|params|body|query|input|user)\b/.test(arg)) return null;
  return line.replace(arg, `path.basename(${arg})`);
}

// Crypto: swap a broken digest for SHA-256. A pure rename of the algorithm string, so it is the
// one remediation in this file that is always safe to apply unread.
function strongHash(line) {
  if (!/createHash\s*\(\s*['"](md5|sha1)['"]/i.test(line)) return null;
  return line.replace(/(createHash\s*\(\s*['"])(md5|sha1)(['"])/gi, "$1sha256$3");
}

// CORS: replace the "*" origin with a named allowlist reference the developer fills in, so the
// header stops reflecting every origin back as trusted.
function tightenCors(line) {
  if (!/access-control-allow-origin['"]?\s*[,:]\s*['"]\*/i.test(line)) return null;
  return line.replace(/(access-control-allow-origin['"]?\s*[,:]\s*)(['"])\*\2/i, "$1$2https://your-allowed-origin.example$2");
}

// ─── The strategy table. Ordered surgical → aggressive; the loop tries each in turn and keeps
// the first whose result the verifier declares clean. A class absent from this table has no
// mechanical fix and falls through to manual guidance. ──
export const STRATEGIES = {
  sqli: [
    { name: "parameterize-template", note: "Move the interpolated values out of the SQL string and bind them as query parameters.", apply: parameterizeTemplate },
    { name: "parameterize-concat", note: "Replace the concatenated value with a bound parameter placeholder.", apply: parameterizeConcat },
  ],
  command: [
    { name: "quote-argument", note: "Quote the interpolated value in the shell string.", apply: quoteShellArg },
    { name: "exec-file-template", note: "Drop the shell and pass an argument vector to execFile.", apply: toExecFile },
    { name: "exec-file-concat", note: "Drop the shell and pass an argument vector to execFile.", apply: toExecFileConcat },
  ],
  path: [
    { name: "basename", note: "Strip directory components with path.basename so the value cannot traverse.", apply: wrapBasename },
  ],
  xss: [
    { name: "text-content", note: "Insert the value as text with textContent instead of parsing it as markup.", apply: toTextContent },
  ],
  "weak-hash": [
    { name: "sha-256", note: "Replace the broken digest with SHA-256.", apply: strongHash },
  ],
  cors: [
    { name: "named-origin", note: "Replace the wildcard origin with a named allowlist.", apply: tightenCors },
  ],
};

// The honest fallback: when no mechanical patch clears the detector, this is what a human does.
export const GUIDANCE = {
  ssrf: "Resolve the target host and reject private, loopback, link-local and metadata addresses; allowlist the hosts the request may reach.",
  code: "Never evaluate input as code. Replace eval / Function with a real parser, a lookup table, or JSON.parse for data.",
  template: "Render user input as data, not as a template. Escape it, or keep it out of the template source entirely.",
  deser: "Validate the shape against a schema before deserializing, and never deserialize into arbitrary types.",
  redirect: "Allowlist redirect destinations or restrict them to relative, same-site paths.",
  nosql: "Reject object-valued query parameters and cast the value to a string before it reaches the filter.",
  xpath: "Bind the value as an XPath variable instead of concatenating it into the expression.",
  xxe: "Disable DOCTYPE and external-entity resolution in the XML parser.",
  crlf: "Strip carriage returns and newlines from any value placed into a header or a log line.",
  ldap: "Escape LDAP filter metacharacters ( ) * \\ and the null byte before building the filter.",
  csv: "Prefix any cell that starts with = + - @ with a single quote before writing the spreadsheet.",
  nullbyte: "Reject embedded null bytes, and validate the value after decoding rather than before.",
  proto: "Reject __proto__, constructor and prototype keys, or merge with a null-prototype target.",
  redos: "Rewrite the expression to remove nested or overlapping quantifiers, or cap the input length.",
  "weak-random": "Use crypto.randomBytes / crypto.randomInt for anything a security decision depends on.",
};

// One line on why the class matters, for the explanation. Kept short: CLASSES already says what
// the class tests, so this adds the consequence rather than repeating the definition.
const RISK = {
  sqli: "An attacker can read or destroy the whole database.",
  command: "An attacker can run arbitrary commands on the server.",
  path: "An attacker can read files outside the intended directory.",
  xss: "An attacker can run script in another user's browser.",
  "weak-hash": "The digest can be forged or reversed, so it protects nothing.",
  "weak-random": "The value is predictable, so tokens and keys built on it can be guessed.",
  cors: "Any site can read authenticated responses from this API.",
  ssrf: "An attacker can make the server reach into your internal network.",
  code: "An attacker can run arbitrary code in the process.",
  template: "An attacker can evaluate expressions inside the template engine.",
  deser: "An attacker can shape the deserialized object into a live gadget.",
  redirect: "An attacker can send your users to a site they control.",
};

// Explain the finding: what the class is, where it sits, what it costs, and whether input can
// actually reach it — the four things a reviewer asks before spending time on a fix.
export function explain(finding = {}, context = "", cls = remClass(finding)) {
  const meta = CLASSES[cls];
  const what = meta ? `${meta.title}: ${meta.tests}.` : `${finding.category || "a"} weakness (${finding.rule || "unknown"}).`;
  const where = finding.file ? ` It is at ${finding.file}${finding.line ? `:${finding.line}` : ""}.` : "";
  const risk = RISK[cls] ? ` ${RISK[cls]}` : "";
  const plan = planFuzz(finding, context);
  const reach = plan.applicable
    ? (plan.reachable ? " User input reaches this sink, so it is exploitable rather than theoretical." : ` ${plan.note}.`)
    : "";
  return `${what}${where}${risk}${reach}`.replace(/\s+/g, " ").trim();
}

// ─── The loop. detect (the finding is the input) → explain → patch → verify → retry. ──
export function remediate(finding = {}, { line = "", context = "" } = {}) {
  const cls = remClass(finding);
  const src = String(line || finding.snippet || "");
  const explanation = explain(finding, context, cls);
  const base = { id: finding.id || "", rule: finding.rule || "", class: cls, explanation, attempts: [] };
  if (!cls) return { ...base, status: "not-applicable", patch: null, guidance: finding.fix || "" };

  const strategies = STRATEGIES[cls] || [];
  const attempts = [];
  for (const strat of strategies) {
    let patched = null;
    try { patched = strat.apply(src); } catch { patched = null; }
    if (patched == null || patched === src) { attempts.push({ strategy: strat.name, outcome: "not-applicable" }); continue; }
    const clean = !stillVulnerable(cls, patched);
    attempts.push({ strategy: strat.name, outcome: clean ? "verified" : "still-flagged", patched });
    if (clean) {
      return { ...base, attempts, status: "patched", strategy: strat.name, patch: { line: src, patched, rationale: strat.note }, guidance: GUIDANCE[cls] || finding.fix || "" };
    }
    // The patch did not clear the detector. Do not claim it did; try the next strategy.
  }
  return { ...base, attempts, status: "manual", patch: null, guidance: GUIDANCE[cls] || finding.fix || "This needs a human; see the finding's fix." };
}

// Run the loop over many findings. `resolve(finding)` returns the source line and its context;
// callers that have already loaded the files supply it synchronously.
export function remediateAll(findings = [], resolve = () => ({})) {
  return findings.map((finding) => remediate(finding, resolve(finding) || {}));
}

export default { remClass, stillVulnerable, STRATEGIES, GUIDANCE, explain, remediate, remediateAll };
