// Test suite for Problem Statement 10: Autonomous Cloud IAM Least-Privilege Mitigator.
import {
  PERMISSIVE_ROLES,
  CLOUDTRAIL_ACCESS_LOGS,
  SERVICE_DEPENDENCIES,
  IamPolicySimulator,
  runAutonomousIamMitigation,
  generateIamMitigationReport,
} from "../../src/security/iam.js";

export default function register(test, { assert }) {
  test("IAM environment loads permissive roles and CloudTrail telemetry", () => {
    const role = PERMISSIVE_ROLES.PaymentProcessorRole;
    assert.ok(role, "retrieves PaymentProcessorRole");
    assert.equal(role.policy.Statement.length, 4, "role has 4 statements with global wildcards");

    assert.ok(CLOUDTRAIL_ACCESS_LOGS.length >= 7, "contains 90 days of access logs");
    assert.ok(SERVICE_DEPENDENCIES.length >= 3, "registers dependent microservices");
  });

  test("IamPolicySimulator detects broken service dependencies", () => {
    // A restrictive policy that only allows DynamoDB
    const restrictivePolicy = {
      Version: "2012-10-17",
      Statement: [
        { Effect: "Allow", Action: "dynamodb:*", Resource: "*" },
      ],
    };

    const sim = IamPolicySimulator.runTestSuite(restrictivePolicy);
    assert.equal(sim.passed, false, "simulation fails when S3 and KMS permissions are absent");
    assert.ok(sim.failedCount >= 1, "records failed microservices");
  });

  test("runAutonomousIamMitigation autonomously reduces wildcards, resolves injected failure, and verifies zero regressions", async () => {
    const res = await runAutonomousIamMitigation("PaymentProcessorRole");

    assert.equal(res.ok, true, "mitigation succeeds and completes verification");
    assert.equal(res.metrics.wildcardActionsEliminated, 4, "eliminates all 4 wildcard statements");
    assert.ok(res.metrics.attackSurfaceReductionPercent > 70, "achieves significant attack surface reduction");
    assert.equal(res.metrics.breakingChangesCount, 0, "verifies zero microservice regressions");
    assert.ok(res.diff.length > 0, "generates valid unified policy diff");
    assert.ok(res.report.includes("PaymentProcessorRole"), "report names the target role");
    assert.ok(res.report.includes("Injected Failure & Adaptation Narrative"), "documents failure recovery");
  });

  test("generateIamMitigationReport produces full audit evidence", () => {
    const role = PERMISSIVE_ROLES.PaymentProcessorRole;
    const report = generateIamMitigationReport({
      role,
      adaptedPolicy: role.policy,
      metrics: {
        attackSurfaceReductionPercent: 84.5,
        dependencyPassRate: "3/3 (100%)",
      },
      diff: "--- a\n+++ b",
      trace: [],
    });

    assert.ok(report.includes("Executive Summary"));
    assert.ok(report.includes("Security & Risk Metrics"));
    assert.ok(report.includes("Unified Policy Diff"));
  });
}
