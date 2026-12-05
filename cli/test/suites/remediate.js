// The remediation loop, held to its one promise: it never calls a line fixed unless the same
// detector that flagged it goes quiet on the patched line. Everything else here — the escalation
// when a weak fix does not hold, the honest fall back to manual guidance, the plain-language
// explanation — exists to keep that promise legible. A green here means a proposed patch is a
// proof, not a guess.
import { remClass, stillVulnerable, remediate, remediateAll, explain, STRATEGIES } from "../../src/security/remediate.js";
import { createFinding } from "../../src/security/findings.js";

const F = (o) => createFinding(o);

export default function register(test, { assert }) {
  test("a finding is routed to the class whose fix fits it", () => {
    // The three the fuzzer does not model are matched here; the injection family is delegated.
    assert.equal(remClass(F({ rule: "weak-crypto-md5", category: "crypto" })), "weak-hash");
    assert.equal(remClass(F({ rule: "weak-random" })), "weak-random");
    assert.equal(remClass(F({ rule: "cors-wildcard" })), "cors");
    assert.equal(remClass(F({ rule: "sql-injection", category: "injection" })), "sqli", "the injection taxonomy is shared with the fuzzer");
    assert.equal(remClass(F({ rule: "debug-enabled", category: "config" })), "", "a finding with no mechanical fix has no class");
  });

  test("the verifier flags the dangerous shape and clears once it is gone", () => {
    assert.equal(stillVulnerable("sqli", "db.query(`SELECT ${req.params.id}`)"), true);
    assert.equal(stillVulnerable("sqli", "db.query('SELECT ?', [req.params.id])"), false, "a parameterised query no longer fires");
    assert.equal(stillVulnerable("command", "execSync(`ls ${req.query.dir}`)"), true);
    assert.equal(stillVulnerable("command", "execFileSync('ls', [req.query.dir])"), false, "an argument vector no longer fires");
    assert.equal(stillVulnerable("weak-hash", "createHash('md5')"), true);
    assert.equal(stillVulnerable("weak-hash", "createHash('sha256')"), false);
  });

  test("an interpolated query is patched, and the patch is what silences the detector", () => {
    const r = remediate(F({ rule: "sql-injection", category: "injection", file: "a.js", line: 2 }), {
      line: "db.query(`SELECT * FROM users WHERE id = ${req.params.id}`)",
      context: "app.get('/u', (req, res) => db.query(`SELECT * FROM users WHERE id = ${req.params.id}`))",
    });
    assert.equal(r.status, "patched");
    assert.equal(r.class, "sqli");
    assert.equal(r.strategy, "parameterize-template");
    assert.match(r.patch.patched, /\?/, "the value left the string as a placeholder");
    assert.match(r.patch.patched, /\[req\.params\.id\]/, "and moved into a bound-parameter array");
    assert.equal(stillVulnerable("sqli", r.patch.patched), false, "the returned patch is the thing that clears the verifier");
  });

  test("a weak first fix is recorded as failed and the loop escalates to one that holds", () => {
    // Quoting a shell interpolation does not stop a metacharacter inside the value, so the
    // verifier still fires; the loop must not stop there, and must not call it fixed.
    const r = remediate(F({ rule: "command-injection", category: "injection" }), {
      line: "execSync(`ls ${req.query.dir}`)",
      context: "execSync(`ls ${req.query.dir}`)",
    });
    assert.equal(r.status, "patched");
    assert.equal(r.attempts[0].strategy, "quote-argument");
    assert.equal(r.attempts[0].outcome, "still-flagged", "the naive quote is honestly marked as not holding");
    assert.equal(r.strategy, "exec-file-template");
    assert.match(r.patch.patched, /execFileSync\('ls', \[req\.query\.dir\]\)/);
    assert.equal(stillVulnerable("command", r.patch.patched), false);
  });

  test("a strategy that does not fit the line is skipped, not forced", () => {
    const r = remediate(F({ rule: "sql-injection", category: "injection" }), {
      line: "db.query('SELECT * FROM users WHERE name = ' + req.body.name)",
      context: "db.query('SELECT * FROM users WHERE name = ' + req.body.name)",
    });
    assert.equal(r.attempts[0].outcome, "not-applicable", "the template strategy has no template to work on");
    assert.equal(r.strategy, "parameterize-concat", "so the concat strategy is the one that lands");
    assert.equal(r.status, "patched");
  });

  test("a class with no safe one-line fix returns honest manual guidance, not a false patch", () => {
    const ssrf = remediate(F({ rule: "ssrf", category: "injection" }), { line: "fetch(req.query.url)", context: "fetch(req.query.url)" });
    assert.equal(ssrf.status, "manual");
    assert.equal(ssrf.patch, null);
    assert.match(ssrf.guidance, /allowlist|private|loopback/i);

    const rand = remediate(F({ rule: "weak-random", category: "crypto" }), { line: "Math.random()", context: "Math.random()" });
    assert.equal(rand.status, "manual");
    assert.match(rand.guidance, /randomBytes|randomInt/);
  });

  test("a finding with no sink class is not dressed up as patchable", () => {
    const r = remediate(F({ rule: "debug-enabled", category: "config" }), { line: "app.set('env', 'development')", context: "" });
    assert.equal(r.status, "not-applicable");
    assert.equal(r.patch, null);
    assert.deepEqual(r.attempts, []);
  });

  test("the explanation names the class, the place, the cost, and whether input reaches it", () => {
    const text = explain(F({ rule: "sql-injection", category: "injection", file: "a.js", line: 3 }), "db.query(`x ${req.params.id}`)");
    assert.match(text, /SQL injection/);
    assert.match(text, /a\.js:3/);
    assert.match(text, /database/i, "the risk sentence says what it costs");
    assert.match(text, /reaches this sink|exploitable/i, "and reachability is folded in from the fuzz planner");
  });

  test("every patch the loop returns as patched actually clears its own detector", () => {
    // The invariant the whole file rests on, checked across each mechanical class at once.
    const cases = [
      { cls: "sqli", finding: { rule: "sql-injection", category: "injection" }, line: "db.query(`SELECT ${req.params.id}`)" },
      { cls: "command", finding: { rule: "command-injection", category: "injection" }, line: "exec('convert ' + req.body.file)" },
      { cls: "path", finding: { rule: "path-traversal", category: "injection" }, line: "fs.readFile(req.query.name, cb)" },
      { cls: "xss", finding: { rule: "xss-innerhtml", category: "injection" }, line: "el.innerHTML = req.query.msg" },
      { cls: "weak-hash", finding: { rule: "weak-crypto-md5", category: "crypto" }, line: "crypto.createHash('md5').update(x)" },
      { cls: "cors", finding: { rule: "cors-wildcard", category: "config" }, line: "res.setHeader('Access-Control-Allow-Origin', '*')" },
    ];
    for (const c of cases) {
      const r = remediate(F(c.finding), { line: c.line, context: c.line });
      assert.equal(r.status, "patched", `${c.cls} should have a mechanical fix`);
      assert.equal(stillVulnerable(c.cls, r.patch.patched), false, `${c.cls} patch must clear the verifier`);
      assert.ok(STRATEGIES[c.cls]?.some((s) => s.name === r.strategy), `${c.cls} used a strategy from its own table`);
    }
  });

  test("remediateAll walks a list, asking the caller for each line and its context", () => {
    const findings = [F({ rule: "weak-crypto-md5", category: "crypto" }), F({ rule: "debug-enabled", category: "config" })];
    const out = remediateAll(findings, (f) => f.rule === "weak-crypto-md5"
      ? { line: "crypto.createHash('md5')", context: "crypto.createHash('md5')" }
      : { line: "x = 1", context: "x = 1" });
    assert.equal(out.length, 2);
    assert.equal(out[0].status, "patched");
    assert.equal(out[1].status, "not-applicable");
  });
}
