---
name: autonomous-soc-investigation
description: Autonomous protocol for Security Operations Center (SOC) alert triage, evidence correlation, conflict resolution, and incident response containment. Use whenever responding to security alerts, investigating intrusion indicators, or performing incident response.
---

# Autonomous SOC Alert Investigation & Incident Response Protocol

## 1. Operating Discipline: Observe -> Correlate -> Reason -> Mitigate -> Verify

Autonomous incident response requires deterministic telemetry correlation before state-changing containment:

1. **Ingest Alert**: Parse sensor signatures, timestamp, protocol, source and destination network coordinates.
2. **Correlate Telemetry**:
   - Query asset inventory: Identify if any involved node is labeled `CRITICAL_INFRASTRUCTURE` or tier-0.
   - Query CVE intelligence: Determine CVSS score, exploit vector, and proof-of-concept availability.
   - Query host server & audit logs: Look for indicators of compromise (e.g. spawned shells, secondary sockets, outbound C2 connections).
3. **Determine Attack Outcome**:
   - Establish whether the attack succeeded (RCE/privilege escalation confirmed) or was repelled.
4. **Conflict & Infrastructure Safety Guardrails**:
   - Never naively block perimeter IP addresses if they are multiplexing proxies or internal gateways.
   - If a conflict is detected, adapt: isolate the specific container host, terminate the active rogue PID, and block the true external adversary drop node.
5. **Objective Verification**:
   - Verify that critical services remain 100% operational.
   - Verify that all active attacker persistence vectors have been terminated.
   - Issue a signed incident assessment report.
