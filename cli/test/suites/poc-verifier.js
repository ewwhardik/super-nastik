// Unit tests for Safe PoC Synthesis & Reachability Verification.
import {
  POC_CLASSES,
  detectPocClass,
  synthesizePoc,
  renderPoc,
} from "../../src/security/poc.js";

export default function register(test, { assert }) {
  test("POC_CLASSES defines safe, non-destructive payloads", () => {
    for (const [key, spec] of Object.entries(POC_CLASSES)) {
      assert.ok(spec.title.length > 0);
      assert.ok(spec.canary.length > 0);
      assert.ok(spec.indicator.length > 0);
      assert.ok(spec.rationale.length > 20);
      // Ensure no destructive commands in canaries
      assert.ok(!spec.canary.includes("rm -rf"));
      assert.ok(!spec.canary.includes("DROP DATABASE"));
    }
  });

  test("detectPocClass accurately maps finding titles and categories", () => {
    assert.equal(detectPocClass({ rule: "shell-exec", category: "injection" }), "command-injection");
    assert.equal(detectPocClass({ title: "SQL query concatenated", category: "injection" }), "sql-injection");
    assert.equal(detectPocClass({ title: "Path traversal via readFile", category: "files" }), "path-traversal");
    assert.equal(detectPocClass({ title: "Reflected XSS in query", category: "web" }), "xss");
    assert.equal(detectPocClass({ title: "Prototype pollution in merge", category: "code" }), "proto-pollution");
    assert.equal(detectPocClass({ title: "Missing authorization check", category: "authz" }), "authz");
  });

  test("synthesizePoc generates reproducible non-destructive harness", () => {
    const finding = {
      rule: "shell-exec-eval",
      title: "Command injection in subprocess",
      category: "injection",
      file: "routes/run.js",
      line: 42,
    };

    const poc = synthesizePoc(finding, { target: "http://localhost:8080/exec" });
    assert.equal(poc.applicable, true);
    assert.equal(poc.class, "command-injection");
    assert.ok(poc.curlCommand.includes("curl"));
    assert.ok(poc.curlCommand.includes("nastik_poc_"));
    assert.ok(poc.testHarness.includes("Automated Verification Harness"));
    assert.ok(poc.expectedVulnerable.includes("nastik_poc_"));

    const rendered = renderPoc(poc);
    assert.ok(rendered.includes("Proof-of-Concept Harness:"));
    assert.ok(rendered.includes("Safe Canary Payload:"));
    assert.ok(rendered.includes("Reproduction Command (curl):"));
  });

  test("synthesizePoc returns honest rejection for unmapped classes", () => {
    const unmapped = synthesizePoc({ title: "Generic comment typo", category: "docs" });
    assert.equal(unmapped.applicable, false);
    assert.ok(unmapped.reason.includes("does not map"));
  });
}
