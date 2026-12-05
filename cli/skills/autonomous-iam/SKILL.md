---
name: autonomous-iam-mitigation
description: Autonomous protocol for Cloud IAM least-privilege analysis, policy simulation, broken dependency conflict resolution, and verified rollout. Use whenever reviewing excessive cloud permissions, auditing IAM roles, or eliminating wildcard access.
---

# Autonomous Cloud IAM Least-Privilege Mitigator Protocol

## 1. Operating Discipline: Audit -> Prune -> Simulate -> Adapt -> Verify

Minimizing cloud permissions without breaking microservices requires iterative simulation and dependency graph awareness:

1. **Ingest IAM Role**: Parse existing policy statements and identify dangerous global wildcards (`*`).
2. **Analyze Access Telemetry**: Ingest CloudTrail and access logs over the evaluation window (e.g. 90 days) to identify observed API actions and resources.
3. **Synthesize Initial Tightened Policy**:
   - Strip all unused AWS services (e.g. revoke uncalled SQS/SNS permissions).
   - Constrain actions from `*` to specific observed verbs (e.g. `s3:GetObject`, `s3:PutObject`).
   - Scope resources to explicit ARNs.
4. **Simulate Rollout Against Dependencies**:
   - Run the policy simulator across all registered dependent microservices.
5. **Handle Injected Failures & Unobserved Dependencies**:
   - If a scheduled, quarterly, or disaster-recovery service fails due to absence from the routine telemetry window, do not abort or restore global wildcards.
   - Inspect the stack trace to determine the exact missing API call and target resource.
   - Adapt the policy by adding the minimal required permission with strict ARN boundaries.
6. **Objective Verification**:
   - Re-simulate until 100% of microservice dependencies pass with zero regressions.
   - Compute attack surface reduction percentage.
   - Validate against AWS IAM JSON schema.
   - Produce a unified diff and evidence report.
