// Unit tests for CVSS v3.1 calculation and CWE classification.
import {
  CWE_MAP,
  calculateCvssScore,
  classifyFinding,
} from "../../src/security/cvss.js";

export default function register(test, { assert }) {
  test("CWE_MAP defines standard CWE taxonomy", () => {
    assert.equal(CWE_MAP["sql-injection"].id, "CWE-89");
    assert.equal(CWE_MAP["command-injection"].id, "CWE-78");
    assert.equal(CWE_MAP["path-traversal"].id, "CWE-22");
    assert.equal(CWE_MAP["xss"].id, "CWE-79");
    assert.equal(CWE_MAP["secrets"].id, "CWE-798");
    assert.equal(CWE_MAP["authz"].id, "CWE-862");
  });

  test("calculateCvssScore computes accurate base scores per CVSS v3.1 specification", () => {
    // Critical: Remote, unauthenticated, low complexity RCE / SQLi
    const rce = calculateCvssScore({ AV: "N", AC: "L", PR: "N", UI: "N", S: "U", C: "H", I: "H", A: "H" });
    assert.equal(rce.score, 9.8);
    assert.equal(rce.severity, "CRITICAL");
    assert.equal(rce.vector, "CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H");

    // High: Local/untrusted file read / path traversal
    const traversal = calculateCvssScore({ AV: "N", AC: "L", PR: "N", UI: "N", S: "U", C: "H", I: "N", A: "N" });
    assert.equal(traversal.score, 7.5);
    assert.equal(traversal.severity, "HIGH");

    // Medium: Reflected XSS (requires user interaction UI:R, scope change S:C)
    const xss = calculateCvssScore({ AV: "N", AC: "L", PR: "N", UI: "R", S: "C", C: "L", I: "L", A: "N" });
    assert.equal(xss.score, 6.1);
    assert.equal(xss.severity, "MEDIUM");

    // Low: Security headers missing
    const headers = calculateCvssScore({ AV: "N", AC: "L", PR: "N", UI: "R", S: "U", C: "L", I: "N", A: "N" });
    assert.equal(headers.score, 4.3);
    assert.equal(headers.severity, "MEDIUM");
  });

  test("classifyFinding infers CWE and CVSS from finding properties", () => {
    const sqliFinding = { rule: "sql-concat", title: "Unescaped SQL query", category: "injection" };
    const sqliClass = classifyFinding(sqliFinding);
    assert.equal(sqliClass.cwe.id, "CWE-89");
    assert.equal(sqliClass.cvss.score, 9.8);
    assert.equal(sqliClass.cvss.severity, "CRITICAL");

    const secretFinding = { rule: "jwt-hardcoded-secret", title: "Hardcoded HMAC key", category: "secrets" };
    const secretClass = classifyFinding(secretFinding);
    assert.equal(secretClass.cwe.id, "CWE-798");
    assert.equal(secretClass.cvss.score, 7.5);
    assert.equal(secretClass.cvss.severity, "HIGH");
  });
}
