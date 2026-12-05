// Root-cause grouping: the promise that findings which share an origin cluster under one cause
// with one fix, that the worst symptom sets the cause's severity, and that a lone finding is not
// dressed up as a "cause" of itself.
import { rootCauseOf, groupFindings, annotateRootCauses, sharedCauses } from "../../src/security/rootcause.js";
import { createFinding } from "../../src/security/findings.js";

export default function register(test, { assert }) {
  test("a finding names the cause behind it, not just its own symptom", () => {
    const dep = rootCauseOf({ category: "deps", rule: "vulnerable-dep", target: "lodash" });
    assert.equal(dep.key, "dep:lodash");
    assert.match(dep.label, /lodash/);
    assert.match(dep.fix, /[Uu]pgrade/);

    const inj = rootCauseOf({ category: "injection", rule: "semgrep:js.sql-injection-2" });
    assert.equal(inj.key, "injection:sql-injection", "the scanner prefix and the instance number fall away");

    const secretA = rootCauseOf({ category: "secrets", rule: "hardcoded-secret-key", snippet: "TOKEN = 'abc123'" });
    const secretSame = rootCauseOf({ category: "secrets", rule: "hardcoded-secret-key", snippet: "TOKEN='abc123'" });
    assert.equal(secretA.key, secretSame.key, "the same secret value clusters no matter the spacing or quotes");
  });

  test("findings that share a cause become one group, worst severity and surest score leading", () => {
    const findings = [
      createFinding({ rule: "sql-injection", category: "injection", file: "a.js", line: 1, severity: "high", score: 60 }),
      createFinding({ rule: "sql-injection", category: "injection", file: "b.js", line: 2, severity: "critical", score: 88, fix: "Use parameterized queries." }),
      createFinding({ rule: "sql-injection", category: "injection", file: "c.js", line: 3, severity: "medium", score: 40, fix: "Use parameterized queries." }),
      createFinding({ rule: "weak-crypto-md5", category: "crypto", file: "d.js", line: 9, severity: "medium", score: 72 }),
    ];
    const groups = groupFindings(findings);
    const sql = groups.find((g) => g.key === "injection:sql-injection");
    assert.equal(sql.count, 3, "three sql findings, one cause");
    assert.equal(sql.severity, "critical", "the cause is as severe as its worst symptom");
    assert.equal(sql.score, 88, "and as sure as its surest symptom");
    assert.equal(sql.fix, "Use parameterized queries.", "the fix its members agreed on wins");
    assert.deepEqual(sql.files.sort(), ["a.js", "b.js", "c.js"]);
    assert.equal(groups[0].key, "injection:sql-injection", "the worst, biggest cause sorts first");
  });

  test("only a cause with more than one symptom is stamped onto its findings", () => {
    const findings = [
      createFinding({ rule: "sql-injection", category: "injection", file: "a.js", line: 1, severity: "high" }),
      createFinding({ rule: "sql-injection", category: "injection", file: "b.js", line: 2, severity: "high" }),
      createFinding({ rule: "weak-crypto-md5", category: "crypto", file: "c.js", line: 3, severity: "medium" }),
    ];
    annotateRootCauses(findings);
    assert.ok(findings[0].rootCause && findings[0].rootCause === findings[1].rootCause, "the shared cause is stamped on both");
    assert.equal(findings[2].rootCause, "", "a lone finding is not labelled the cause of itself");

    const shared = sharedCauses(findings);
    assert.equal(shared.length, 1, "one cause consolidates more than one finding");
    assert.equal(shared[0].count, 2);
    assert.ok(!("findings" in shared[0]) === false || Array.isArray(shared[0].findings), "sharedCauses keeps the member list for callers that want it");
  });

  test("many advisories against one package are one dependency to upgrade", () => {
    const findings = [
      createFinding({ rule: "vulnerable-dep", category: "deps", target: "minimist", file: "package-lock.json", severity: "high" }),
      createFinding({ rule: "vulnerable-dep", category: "deps", target: "minimist", file: "package-lock.json", line: 2, severity: "critical" }),
      createFinding({ rule: "vulnerable-dep", category: "deps", target: "lodash", file: "package-lock.json", severity: "medium" }),
    ];
    const shared = sharedCauses(findings);
    const minimist = shared.find((g) => g.key === "dep:minimist");
    assert.ok(minimist, "the two minimist advisories cluster");
    assert.equal(minimist.count, 2);
    assert.equal(shared.find((g) => g.key === "dep:lodash"), undefined, "the lone lodash advisory is not a shared cause");
  });
}
