// The range: a scanner that proves itself. Every other file in this folder claims to find
// weaknesses; this one plants weaknesses it already knows about and checks the claim. Each
// specimen is a pair — a line with a real flaw in it, and the same line written safely — so a
// run measures two numbers that matter in opposite directions: how much of what was planted
// was found, and how often the safe twin was accused anyway. A clean audit means nothing
// until you know the scanner can fail, and this is the file that can say so out loud.
//
// Nothing here is executed and nothing is written. The specimens live in memory as virtual
// files handed straight to the scanners, and the drill plants a bug into a *copy* of one of
// the project's own files, so the range can prove detection works on this codebase's real
// code without ever changing a byte of it.
import { scanSecrets, scanPatterns, scanConfig, SECRET_PATTERNS, CODE_PATTERNS, EXTRA_RULES, DEP_RULES } from "./scanners.js";
import { classify, planFuzz } from "./fuzz.js";
import { remediate } from "./remediate.js";

// Every planted credential is assembled at runtime from a prefix and a filler, so no string
// in this source file ever matches the pattern it is testing. A range that shipped a
// real-looking token would be a trap for the next secret scanner to walk this repository —
// and for the audit this product runs on its own folder.
const fill = (n, ch = "0") => ch.repeat(n);
const FAKE = {
  aws: `AKIA${"EXAMPLEKEY"}${fill(6)}`,
  gh: `ghp_${"EXAMPLE"}${fill(29)}`,
  stripe: `sk_${"test"}_${"EXAMPLE"}${fill(13)}`,
  slack: `xoxb-${fill(10, "1")}-${"EXAMPLE"}`,
  jwt: `eyJ${"EXAMPLE"}${fill(9)}.${"EXAMPLE"}${fill(8)}.${"EXAMPLE"}${fill(8)}`,
  api: `${"EXAMPLE"}${fill(13)}`,
  pem: `-----BEGIN RSA PRIVATE ${"KEY"}-----`,
  // Thirty-two distinct characters, so the Shannon entropy is exactly five bits — over the
  // 4.5 the entropy rule wants, and obviously not a credential to anyone reading it.
  entropy: `aZ3kQ9mB7xR2tY6w${"L4nD8pF1sG5vH0jC"}`,
};

// The three frames a specimen sits in. A pattern only fires on a line, but a *plan* needs the
// lines around it: whether user input reaches the sink is judged from the frame, which is why
// the route frame threads req through and the module frame threads a config object instead.
function frame(spec, variant) {
  const body = variant === "bug" ? spec.bug : spec.safe;
  const note = `Range specimen ${spec.id} (${variant}): synthetic source, analysed and never executed.`;
  if (spec.wrap === "route") {
    const head = [`// ${note}`, "export async function handler(req, res) {"];
    return { content: [...head, ...body, "  res.end(\"ok\");", "}"].join("\n"), line: head.length + 1 };
  }
  if (spec.wrap === "module") {
    const head = [`// ${note}`, "export function configure(env, app, res) {"];
    return { content: [...head, ...body, "  return env;", "}"].join("\n"), line: head.length + 1 };
  }
  const head = [`# ${note}`];
  return { content: [...head, ...body].join("\n"), line: head.length + 1 };
}

// ─── The specimens. One per rule the built-in scanners claim, which is what makes the range a
// coverage statement rather than a demo: rangeCoverage() names any rule that has no specimen,
// and a test fails when a rule is added without one.
//
// `rule` is the detector that must fire, `cls` the fuzz class the finding must classify as,
// `rem` the class the remediation loop must resolve, and `fix` the honest outcome of that loop
// — "patched" only where a one-line edit really does clear the detector. Where the truthful
// answer is "a person has to do this", the specimen says so and the range asserts it. ──

const SPECIMENS = [
  {
    id: "sql-template", title: "Interpolated SQL query", rule: "sql-injection",
    cls: "sqli", rem: "sqli", sev: "high", fix: "patched", wrap: "route", file: "range/sql-template.js",
    bug: ["  const rows = await db.query(`SELECT * FROM users WHERE id = ${req.params.id}`);"],
    safe: ["  const rows = await db.query('SELECT * FROM users WHERE id = ?', [req.params.id]);"],
  },
  {
    id: "sql-concat", title: "Concatenated SQL query", rule: "sql-concat",
    cls: "sqli", rem: "sqli", sev: "high", fix: "patched", wrap: "route", file: "range/sql-concat.js",
    bug: ["  const rows = await db.query(\"SELECT * FROM orders WHERE user = \" + req.query.user);"],
    safe: ["  const rows = await db.query(\"SELECT * FROM orders WHERE user = ?\", [req.query.user]);"],
  },
  {
    id: "shell-template", title: "Interpolated shell command", rule: "command-injection",
    cls: "command", rem: "command", sev: "critical", fix: "patched", wrap: "route", file: "range/shell-template.js",
    bug: ["  const out = execSync(`tar -xf ${req.body.archive}`);"],
    safe: ["  const out = execFileSync(\"tar\", [\"-xf\", req.body.archive]);"],
  },
  {
    id: "shell-concat", title: "Concatenated shell command", rule: "command-injection-concat",
    cls: "command", rem: "command", sev: "critical", fix: "patched", wrap: "route", file: "range/shell-concat.js",
    bug: ["  const out = exec(\"ping -c 1 \" + req.query.host);"],
    safe: ["  const out = execFile(\"ping\", [\"-c\", \"1\", req.query.host]);"],
  },
  {
    id: "eval-input", title: "Request body evaluated as code", rule: "eval-usage",
    cls: "code", rem: "code", sev: "high", fix: "manual", wrap: "route", file: "range/eval-input.js",
    bug: ["  const value = eval(req.body.expression);"],
    safe: ["  const value = OPERATIONS[req.body.expression] ?? null;"],
  },
  {
    id: "path-read", title: "Request-controlled file read", rule: "path-traversal",
    cls: "path", rem: "path", sev: "high", fix: "patched", wrap: "route", file: "range/path-read.js",
    bug: ["  const text = await fs.readFile(req.params.file, \"utf8\");"],
    safe: ["  const name = path.basename(req.params.file);", "  const text = await fs.readFile(path.join(BASE, name), \"utf8\");"],
  },
  {
    id: "ssrf-fetch", title: "Request-controlled outbound URL", rule: "ssrf",
    cls: "ssrf", rem: "ssrf", sev: "high", fix: "manual", wrap: "route", file: "range/ssrf-fetch.js",
    bug: ["  const upstream = await fetch(req.query.url);"],
    safe: ["  const host = allowedHost(req.query.url);", "  const upstream = await fetch(host);"],
  },
  {
    id: "xss-html", title: "Request text parsed as markup", rule: "xss-innerhtml",
    cls: "xss", rem: "xss", sev: "medium", fix: "patched", wrap: "route", file: "range/xss-html.js",
    bug: ["  el.innerHTML = req.query.comment;"],
    safe: ["  el.textContent = req.query.comment;"],
  },
  {
    id: "deser-cookie", title: "Cookie deserialized unchecked", rule: "deserialization",
    cls: "deser", rem: "deser", sev: "medium", fix: "manual", wrap: "route", file: "range/deser-cookie.js",
    bug: ["  const session = JSON.parse(req.cookies.session);"],
    safe: ["  const raw = String(req.cookies.session || \"\");", "  const session = SessionSchema.parse(JSON.parse(raw));"],
  },
  {
    id: "open-redirect", title: "Request-controlled redirect", rule: "open-redirect",
    cls: "redirect", rem: "redirect", sev: "medium", fix: "manual", wrap: "route", file: "range/open-redirect.js",
    bug: ["  res.redirect(req.query.next);"],
    safe: ["  const next = safeNext(req.query.next);", "  res.redirect(next);"],
  },
  {
    id: "weak-md5", title: "MD5 used as a digest", rule: "weak-crypto-md5",
    cls: "", rem: "weak-hash", sev: "medium", fix: "patched", wrap: "module", file: "range/weak-md5.js",
    bug: ["  const digest = createHash(\"md5\").update(env.value).digest(\"hex\");"],
    safe: ["  const digest = createHash(\"sha256\").update(env.value).digest(\"hex\");"],
  },
  {
    id: "weak-sha1", title: "SHA-1 used as a digest", rule: "weak-crypto-sha1",
    cls: "", rem: "weak-hash", sev: "low", fix: "patched", wrap: "module", file: "range/weak-sha1.js",
    bug: ["  const digest = createHash(\"sha1\").update(env.value).digest(\"hex\");"],
    safe: ["  const digest = createHash(\"sha256\").update(env.value).digest(\"hex\");"],
  },
  {
    id: "weak-random", title: "Token built from Math.random", rule: "weak-random",
    cls: "", rem: "weak-random", sev: "medium", fix: "manual", wrap: "module", file: "range/weak-random.js",
    bug: ["  const token = String(Math.random()).slice(2);"],
    safe: ["  const token = randomBytes(24).toString(\"hex\");"],
  },
  {
    id: "cors-star", title: "CORS open to every origin", rule: "cors-wildcard",
    cls: "", rem: "cors", sev: "medium", fix: "patched", wrap: "module", file: "range/cors-star.js",
    bug: ["  res.setHeader(\"Access-Control-Allow-Origin\", \"*\");"],
    safe: ["  res.setHeader(\"Access-Control-Allow-Origin\", ALLOWED_ORIGIN);"],
  },
  {
    id: "debug-flag", title: "Development mode pinned on", rule: "debug-enabled",
    cls: "", rem: "", sev: "low", fix: "not-applicable", wrap: "module", file: "range/debug-flag.js",
    bug: ["  const settings = { NODE_ENV: \"development\", verbose: true };"],
    safe: ["  const settings = { NODE_ENV: env.NODE_ENV || \"production\", verbose: false };"],
  },
  {
    id: "no-auth-route", title: "Write route with no auth in sight", rule: "no-auth-middleware",
    cls: "", rem: "", sev: "info", fix: "not-applicable", wrap: "module", file: "range/no-auth-route.js",
    bug: ["  app.post(\"/admin/users\", async (req, res) => save(req, res));"],
    safe: ["  app.post(\"/admin/users\", requireAdmin, async (req, res) => save(req, res));"],
  },
  {
    id: "aws-key", title: "AWS access key in source", rule: "hardcoded-aws-key",
    cls: "", rem: "", sev: "critical", fix: "not-applicable", wrap: "module", file: "range/aws-key.js",
    bug: [`  const accessKeyId = "${FAKE.aws}";`],
    safe: ["  const accessKeyId = env.AWS_ACCESS_KEY_ID;"],
  },
  {
    id: "secret-const", title: "Password in a constant", rule: "hardcoded-secret-key",
    cls: "", rem: "", sev: "high", fix: "not-applicable", wrap: "module", file: "range/secret-const.js",
    bug: ["  const dbPassword = \"correct-horse-battery\";"],
    safe: ["  const dbPassword = env.DB_PASSWORD;"],
  },
  {
    id: "private-key", title: "Private key material in source", rule: "private-key-file",
    cls: "", rem: "", sev: "critical", fix: "not-applicable", wrap: "module", file: "range/private-key.js",
    bug: [`  const signingKey = "${FAKE.pem}";`],
    safe: ["  const signingKey = env.SIGNING_KEY_PEM;"],
  },
  {
    id: "github-token", title: "GitHub token in source", rule: "github-token",
    cls: "", rem: "", sev: "critical", fix: "not-applicable", wrap: "module", file: "range/github-token.js",
    bug: [`  const ci = { credential: "${FAKE.gh}" };`],
    safe: ["  const ci = { credential: env.GITHUB_TOKEN };"],
  },
  {
    id: "api-key", title: "Generic API key in source", rule: "generic-api-key",
    cls: "", rem: "", sev: "high", fix: "not-applicable", wrap: "module", file: "range/api-key.js",
    bug: [`  const client = { api_key: "${FAKE.api}" };`],
    safe: ["  const client = { api_key: env.SERVICE_API_KEY };"],
  },
  {
    id: "jwt", title: "Bearer assertion in source", rule: "jwt-token",
    cls: "", rem: "", sev: "medium", fix: "not-applicable", wrap: "module", file: "range/jwt.js",
    bug: [`  const bearer = "${FAKE.jwt}";`],
    safe: ["  const bearer = env.BEARER_ASSERTION;"],
  },
  {
    id: "slack-token", title: "Slack token in source", rule: "slack-token",
    cls: "", rem: "", sev: "high", fix: "not-applicable", wrap: "module", file: "range/slack-token.js",
    bug: [`  const webhook = { credential: "${FAKE.slack}" };`],
    safe: ["  const webhook = { credential: env.SLACK_BOT_TOKEN };"],
  },
  {
    id: "stripe-key", title: "Stripe key in source", rule: "stripe-key",
    cls: "", rem: "", sev: "critical", fix: "not-applicable", wrap: "module", file: "range/stripe-key.js",
    bug: [`  const payments = { credential: "${FAKE.stripe}" };`],
    safe: ["  const payments = { credential: env.STRIPE_SECRET_KEY };"],
  },
  {
    id: "entropy-env", title: "High-entropy value in a deploy script", rule: "high-entropy-value",
    cls: "", rem: "", sev: "medium", fix: "not-applicable", wrap: "raw", file: "range/deploy.sh",
    bug: [`export SESSION_KEY=${FAKE.entropy}`],
    safe: ["export SESSION_KEY=\"$(cat /run/secrets/session_key)\""],
  },
  {
    id: "docker-latest", title: "Base image pinned to :latest", rule: "docker-latest-tag",
    cls: "", rem: "", sev: "medium", fix: "not-applicable", wrap: "raw", file: "range/Dockerfile",
    bug: ["FROM node:latest", "USER app", "CMD [\"node\", \"server.js\"]"],
    safe: ["FROM node:22.4.0-alpine", "USER app", "CMD [\"node\", \"server.js\"]"],
  },
  {
    id: "docker-root", title: "Container left running as root", rule: "docker-root",
    cls: "", rem: "", sev: "medium", fix: "not-applicable", wrap: "raw", file: "range/root.dockerfile",
    bug: ["FROM node:22.4.0-alpine", "COPY . /app", "CMD [\"node\", \"server.js\"]"],
    safe: ["FROM node:22.4.0-alpine", "COPY . /app", "USER app", "CMD [\"node\", \"server.js\"]"],
  },
  {
    id: "env-committed", title: "Environment file in the repository", rule: "env-file-committed",
    cls: "", rem: "", sev: "high", fix: "not-applicable", wrap: "raw",
    file: "range/.env", safeFile: "range/.env.example",
    bug: ["PORT=3000", "FEATURE_FLAG=on"],
    safe: ["PORT=3000", "FEATURE_FLAG=on"],
  },
];

export { SPECIMENS };
export const RANGE_SIZE = SPECIMENS.length;

// Pick specimens by id, rule, class or category word. An unknown filter returns nothing rather
// than silently running everything, so a typo cannot be read as a clean sweep.
export function pickSpecimens(only = "") {
  const want = String(only || "").trim().toLowerCase();
  if (!want || want === "all") return SPECIMENS;
  return SPECIMENS.filter((spec) => [spec.id, spec.rule, spec.cls, spec.rem, spec.title]
    .some((field) => String(field || "").toLowerCase().includes(want)));
}

// Which rules the scanners can raise, and which of them the range plants. The dependency rules
// are the honest exception: they need a real lockfile and a real advisory database, so they are
// declared out of range instead of quietly counted as covered.
export function rangeCoverage() {
  const claimed = [...SECRET_PATTERNS.map((r) => r.rule), ...CODE_PATTERNS.map((r) => r.rule), ...EXTRA_RULES];
  const planted = new Set(SPECIMENS.map((spec) => spec.rule));
  const uncovered = [...new Set(claimed)].filter((rule) => !planted.has(rule));
  return { claimed: [...new Set(claimed)], planted: [...planted], uncovered, outOfRange: [...DEP_RULES] };
}

// One virtual file through every scanner that reads content rather than a directory. The
// scanners take `content` when it is given, so nothing here opens a file or leaves a trace.
async function scanVirtual(file) {
  const files = [file];
  const found = [];
  for (const scan of [scanSecrets, scanPatterns, scanConfig]) found.push(...await scan(files));
  return found;
}

// ─── The run. For each specimen: plant, scan, then push the finding through the two stages that
// come after detection — the fuzz planner and the remediation loop — because a finding that is
// found and then misclassified is only half a detection. ──

export async function runRange({ only = "" } = {}) {
  const chosen = pickSpecimens(only);
  const rows = [];
  for (const spec of chosen) {
    const bug = frame(spec, "bug");
    const found = await scanVirtual({ abs: `/${spec.file}`, rel: spec.file, content: bug.content });
    // A config rule has no line to report, so the line is only held against a rule that carries one.
    const hit = found.find((f) => f.rule === spec.rule && (!f.line || f.line === bug.line)) || null;
    const faults = [];
    const row = {
      id: spec.id, title: spec.title, rule: spec.rule, file: spec.file, line: bug.line,
      detected: Boolean(hit), severity: hit?.severity || "", want: spec.sev,
      classified: "", reachable: null, rem: "", fix: "", strategy: "", attempts: 0,
      alarms: 0, noise: [], extra: [], faults,
    };
    if (!hit) {
      const wrongLine = found.find((f) => f.rule === spec.rule);
      faults.push(wrongLine ? `flagged at line ${wrongLine.line} instead of ${bug.line}` : "the planted bug was not detected");
    } else {
      if (hit.severity !== spec.sev) faults.push(`rated ${hit.severity}, expected ${spec.sev}`);
      row.classified = classify(hit);
      if (spec.cls && row.classified !== spec.cls) faults.push(`classified as ${row.classified || "nothing"}, expected ${spec.cls}`);
      if (spec.cls) {
        const plan = planFuzz(hit, bug.content);
        row.reachable = plan.reachable;
        if (!plan.reachable) faults.push("the planner did not see user input reaching the sink");
      }
      const cure = remediate(hit, { line: spec.bug[0], context: bug.content });
      row.rem = cure.class;
      row.fix = cure.status;
      row.strategy = cure.strategy || "";
      row.attempts = cure.attempts.length;
      if (spec.rem && cure.class !== spec.rem) faults.push(`remediation class ${cure.class || "none"}, expected ${spec.rem}`);
      if (cure.status !== spec.fix) faults.push(`remediation ended ${cure.status}, expected ${spec.fix}`);
      row.extra = [...new Set(found.filter((f) => f.rule !== spec.rule).map((f) => f.rule))];
    }
    const safe = frame(spec, "safe");
    const twin = spec.safeFile || spec.file;
    const clean = await scanVirtual({ abs: `/${twin}`, rel: twin, content: safe.content });
    row.alarms = clean.filter((f) => f.rule === spec.rule).length;
    row.noise = [...new Set(clean.filter((f) => f.rule !== spec.rule).map((f) => f.rule))];
    if (row.alarms) faults.push(`the safe twin was accused by ${spec.rule} as well`);
    if (row.noise.length) faults.push(`the safe twin also drew ${row.noise.join(", ")}`);
    row.ok = faults.length === 0;
    rows.push(row);
  }

  const detected = rows.filter((row) => row.detected).length;
  const passed = rows.filter((row) => row.ok).length;
  return {
    rows,
    total: rows.length,
    detected,
    passed,
    missed: rows.filter((row) => !row.detected).map((row) => row.id),
    alarms: rows.filter((row) => row.alarms || row.noise.length).map((row) => row.id),
    rate: rows.length ? Math.round((detected / rows.length) * 100) : 0,
    faults: rows.flatMap((row) => row.faults.map((fault) => `${row.id}: ${fault}`)),
    coverage: rangeCoverage(),
    headline: rows.length
      ? `${detected} of ${rows.length} planted bugs found, ${rows.length - passed} specimen${rows.length - passed === 1 ? "" : "s"} short of a clean pass`
      : "no specimen matched that filter",
  };
}

// ─── The drill. The range proves the scanners against synthetic specimens; the drill proves them
// against this project's own code, which is the claim a user actually cares about. It takes a real
// file, inserts one planted line into a copy of it in memory, and checks two things: that the
// planted line is flagged where it was planted, and that nothing else in the file started being
// flagged because of it. Detection that leaks onto neighbouring lines is how a scanner earns
// distrust. The file on disk is never opened for writing and never changed. ──

const PLANTABLE = new Set(["route", "module"]);

export function drillSpecimens() {
  return SPECIMENS.filter((spec) => PLANTABLE.has(spec.wrap) && spec.bug.length === 1);
}

// Plant below the last import, so the line lands in the body of the file rather than above its
// dependencies, where a reader (and a parser) would find it odd. A file with no imports at all
// still has a header comment on it, so the fallback steps past the opening comment block instead
// of wedging the bug into line one, above the sentence explaining the file. A file that opens with
// code — or has nothing in it at all — keeps the plain answer of the very first line.
function plantAt(rows) {
  let at = 0;
  for (let i = 0; i < rows.length; i += 1) {
    if (/^\s*(?:import\b|export\s+\*|const\s+\{?[\w\s,}]*\}?\s*=\s*require\()/.test(rows[i])) at = i + 1;
  }
  if (at) return at;
  while (at < rows.length && /^\s*(?:\/\/|\/\*|\*)/.test(rows[at])) at += 1;
  if (!at) return 0;
  while (at < rows.length && !rows[at].trim()) at += 1;
  return at;
}

export function plantInto(text, row, { at = 0 } = {}) {
  const rows = String(text ?? "").split("\n");
  const index = Number(at) > 0 ? Math.min(Math.trunc(Number(at)), rows.length) : plantAt(rows);
  rows.splice(index, 0, String(row));
  return { content: rows.join("\n"), line: index + 1 };
}

export async function runDrill(files = [], { only = "", limit = 8 } = {}) {
  const host = files.find((file) => /\.(?:js|mjs|cjs|jsx|ts|tsx)$/i.test(String(file.rel || ""))
    && String(file.content || "").split("\n").length >= 4);
  if (!host) {
    return { ok: false, host: "", rows: [], total: 0, caught: 0, note: "No readable JavaScript file was in reach, so the drill had nothing to plant a bug in." };
  }
  const before = await scanVirtual(host);
  const chosen = (only ? pickSpecimens(only) : drillSpecimens())
    .filter((spec) => PLANTABLE.has(spec.wrap) && spec.bug.length === 1)
    .slice(0, Math.max(1, Math.trunc(Number(limit)) || 8));

  const rows = [];
  for (const spec of chosen) {
    const planted = plantInto(host.content, spec.bug[0]);
    // Inserting a line pushes everything below it down by one, so the findings that were
    // already there are expected at their shifted position. Anything else is new.
    const expected = new Set(before.map((f) => `${f.rule}@${(f.line || 0) >= planted.line ? (f.line || 0) + 1 : (f.line || 0)}`));
    const found = await scanVirtual({ abs: host.abs || `/${host.rel}`, rel: host.rel, content: planted.content });
    const hit = found.find((f) => f.rule === spec.rule && f.line === planted.line) || null;
    const collateral = found
      .filter((f) => f.line !== planted.line && !expected.has(`${f.rule}@${f.line || 0}`))
      .map((f) => `${f.rule}:${f.line}`);
    rows.push({ id: spec.id, rule: spec.rule, line: planted.line, caught: Boolean(hit), collateral: [...new Set(collateral)] });
  }
  const caught = rows.filter((row) => row.caught).length;
  return {
    ok: true,
    host: host.rel,
    rows,
    total: rows.length,
    caught,
    missed: rows.filter((row) => !row.caught).map((row) => row.id),
    leaked: rows.filter((row) => row.collateral.length).map((row) => row.id),
    baseline: before.length,
    note: "Every plant happened in a copy held in memory. Nothing was written and the file on disk is untouched.",
  };
}

// ─── Rendering. Plain lines, no colour: the same text serves the tool result the model reads and
// the terminal output a person reads, so the two can never disagree about what happened. ──

export function renderRange(result) {
  const lines = [`Range: ${result.headline}.`];
  if (!result.total) return lines;
  lines.push("");
  for (const row of result.rows) {
    const mark = row.ok ? "pass" : row.detected ? "partial" : "MISS";
    lines.push(`  [${mark}] ${row.id} — ${row.title} (${row.rule} at ${row.file}:${row.line})`);
    if (row.detected) {
      const stages = [`severity ${row.severity}`];
      if (row.classified) stages.push(`class ${row.classified}`);
      if (row.reachable !== null) stages.push(row.reachable ? "input reaches the sink" : "reachability unproven");
      if (row.fix) stages.push(row.fix === "patched" ? `patched by ${row.strategy} after ${row.attempts} attempt${row.attempts === 1 ? "" : "s"}` : row.fix);
      lines.push(`      ${stages.join(", ")}`);
    }
    for (const fault of row.faults) lines.push(`      fault: ${fault}`);
  }
  lines.push("");
  lines.push(`${result.detected} of ${result.total} planted bugs detected (${result.rate}%), ${result.passed} specimens clean through every stage.`);
  if (result.missed.length) lines.push(`Blind spots: ${result.missed.join(", ")}. Treat a clean audit of code like this with suspicion.`);
  if (result.alarms.length) lines.push(`Accused a safe twin: ${result.alarms.join(", ")}.`);
  if (result.coverage.uncovered.length) lines.push(`Rules with no specimen: ${result.coverage.uncovered.join(", ")}.`);
  lines.push(`Out of range by design: ${result.coverage.outOfRange.join(", ")} — those need a real lockfile and advisory feed.`);
  // The one sentence that stops a good score being read as a good verdict. The range measures the
  // detectors against bugs it wrote itself; it says nothing whatever about the user's own code.
  lines.push("This measures the detectors, not your project. A clean range means the rules fire when a known bug is put in front of them, not that your code is free of the things they look for.");
  return lines;
}

export function renderDrill(result) {
  if (!result.ok) return [result.note];
  const lines = [`Drill: planted ${result.total} bug${result.total === 1 ? "" : "s"}, one at a time, into a copy of ${result.host}.`, ""];
  for (const row of result.rows) {
    lines.push(`  [${row.caught ? "caught" : "MISSED"}] ${row.id} (${row.rule}) planted at line ${row.line}${row.collateral.length ? ` — also newly flagged: ${row.collateral.join(", ")}` : ""}`);
  }
  lines.push("");
  lines.push(`${result.caught} of ${result.total} caught in real code.`);
  if (result.missed.length) lines.push(`Missed in this file: ${result.missed.join(", ")}.`);
  if (result.leaked.length) lines.push(`Detection leaked onto other lines for: ${result.leaked.join(", ")}.`);
  lines.push(result.note);
  return lines;
}

export default { SPECIMENS, RANGE_SIZE, pickSpecimens, rangeCoverage, runRange, runDrill, plantInto, drillSpecimens, renderRange, renderDrill };
