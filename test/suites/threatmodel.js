import { THREAT_PROFILES, threatProfile, prioritizeFindings } from "../../src/security/threatmodel.js";

export default function register(test, { assert }) {
  test("profiles describe distinct assets without hiding findings", () => {
    assert.ok(Object.keys(THREAT_PROFILES).includes("api"));
    assert.match(threatProfile("api").hints, /authorization/i);
    assert.equal(threatProfile("unknown").name, "general");
  });

  test("profile prioritization raises relevant categories while preserving every finding", () => {
    const findings = [
      { id: "config", category: "config", score: 80 },
      { id: "auth", category: "authz", score: 70 },
    ];
    const ordered = prioritizeFindings(findings, "api");
    assert.deepEqual(ordered.map((finding) => finding.id), ["auth", "config"]);
    assert.equal(ordered.length, findings.length);
  });
}