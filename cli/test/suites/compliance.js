// Unit tests for OWASP Top 10 and ASVS compliance mapping engine.
import assert from "node:assert/strict";
import { mapFindingToOwasp, evaluateCompliance, renderComplianceScorecard } from "../../src/security/compliance.js";
import { parsePackageLock, parseRequirementsTxt, parseCargoLock, auditDependencies } from "../../src/security/dependency.js";

export default function register(test) {
  test("mapFindingToOwasp classifies flaws into correct OWASP Top 10 categories", () => {
    assert.equal(mapFindingToOwasp({ cwe: "CWE-89", title: "SQL injection" }).category, "A03:2021");
    assert.equal(mapFindingToOwasp({ cwe: "CWE-798", title: "Hardcoded secret" }).category, "A02:2021");
    assert.equal(mapFindingToOwasp({ cwe: "CWE-22", title: "Path traversal" }).category, "A01:2021");
    assert.equal(mapFindingToOwasp({ cwe: "CWE-918", title: "SSRF" }).category, "A10:2021");
    assert.equal(mapFindingToOwasp({ cwe: "CWE-502", title: "Insecure deserialization" }).category, "A08:2021");
  });

  test("evaluateCompliance produces weighted scores and maturity grades", () => {
    const findings = [
      { cwe: "CWE-89", severity: "critical", title: "SQLi" },
      { cwe: "CWE-79", severity: "high", title: "XSS" },
      { cwe: "CWE-16", severity: "medium", title: "Missing header" },
    ];

    const scorecard = evaluateCompliance(findings);
    assert.ok(scorecard.score < 100);
    assert.ok(["A", "B", "C", "D", "F"].includes(scorecard.grade));
    assert.equal(scorecard.totalFindings, 3);
    assert.equal(scorecard.categories["A03:2021"].count, 2);

    const reportText = renderComplianceScorecard(scorecard);
    assert.ok(reportText.includes("Executive Compliance Scorecard"));
    assert.ok(reportText.includes("Injection"));
  });

  test("dependency audit parses lockfiles and catches known CVEs and typosquats", async () => {
    const packageLock = JSON.stringify({
      packages: {
        "node_modules/lodash": { version: "4.17.15" },
        "node_modules/crossenv": { version: "1.0.0" },
      },
    });

    const res = await auditDependencies({
      lockfiles: [{ name: "package-lock.json", content: packageLock }],
      sourceFiles: [{ rel: "app.js", content: "import lodash from 'lodash';" }],
    });

    assert.equal(res.totalDependencies, 2);
    assert.equal(res.vulnerabilities.length, 1);
    assert.equal(res.vulnerabilities[0].package, "lodash");
    assert.equal(res.vulnerabilities[0].cve, "CVE-2019-10744");
    assert.equal(res.vulnerabilities[0].reachability, "direct");

    assert.equal(res.typosquats.length, 1);
    assert.equal(res.typosquats[0].package, "crossenv");
    assert.equal(res.typosquats[0].intendedTarget, "cross-env");
  });
}
