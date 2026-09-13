// Test suite for Problem Statement 9: Autonomous SOC Investigation & Response Agent.
import {
  SYNTHETIC_ALERTS,
  ASSET_INVENTORY,
  CVE_DATABASE,
  SERVER_LOGS,
  SocEnvironment,
  runAutonomousSocInvestigation,
  generateSocIncidentReport,
} from "../../src/security/soc.js";

export default function register(test, { assert }) {
  test("SOC environment loads synthetic alerts, asset inventory, and CVE records", () => {
    const env = new SocEnvironment();
    const alert = env.getAlert("ALERT-2026-0841");
    assert.ok(alert, "returns alert by ID");
    assert.equal(alert.severity, "critical");

    const asset = env.getAsset(alert.srcIp);
    assert.ok(asset, "maps source IP to asset inventory");
    assert.equal(asset.criticalInfrastructure, true, "identifies critical infrastructure tier-0 gateway");

    const cve = env.getCve("CVE-2023-46604");
    assert.ok(cve, "retrieves synthetic CVE metadata");
    assert.equal(cve.cvss, 9.8);
  });

  test("SOC environment detects and blocks dangerous actions on critical infrastructure", () => {
    const env = new SocEnvironment();
    const res = env.executeFirewallBlock("10.0.1.15");
    assert.equal(res.ok, false, "blocks reckless firewall rule on critical gateway");
    assert.equal(res.conflict, true, "flags infrastructure conflict");
    assert.match(res.message, /CONFLICT DETECTED/);

    const forced = env.executeFirewallBlock("10.0.1.15", { force: true });
    const health = env.verifyEnvironmentHealth();
    assert.equal(health.healthy, false, "environment is marked degraded when outage occurs");
  });


  test("runAutonomousSocInvestigation autonomously adapts around conflicts and neutralizes threat", async () => {
    const res = await runAutonomousSocInvestigation("ALERT-2026-0841");

    assert.equal(res.ok, true, "overall investigation succeeds");
    assert.equal(res.attackSucceeded, true, "accurately detects RCE exploit execution");
    assert.equal(res.adapted, true, "triggers autonomous replanning after conflict detection");
    assert.equal(res.health.gatewayOperational, true, "protects critical ingress gateway from disruption");
    assert.equal(res.health.threatContained, true, "fully contains active exploit and rogue socket");
    assert.ok(res.trace.length >= 6, "maintains full agentic multi-turn step trace");
    assert.ok(res.report.includes("INC-2026-0841"), "generates structured incident report with ID");
    assert.ok(res.report.includes("CONTAINED & RESOLVED"), "reports final containment status");
  });

  test("generateSocIncidentReport produces comprehensive markdown evidence", () => {
    const alert = SYNTHETIC_ALERTS[0];
    const srcAsset = ASSET_INVENTORY[alert.srcIp];
    const dstAsset = ASSET_INVENTORY[alert.dstIp];
    const cveMatch = CVE_DATABASE["CVE-2023-46604"];
    const report = generateSocIncidentReport({
      alert,
      srcAsset,
      dstAsset,
      cveMatch,
      attackSucceeded: true,
      health: { healthy: true, gatewayOperational: true, threatContained: true },
      trace: [],
    });

    assert.ok(report.includes("Executive Summary"));
    assert.ok(report.includes("Conflict Resolution & Autonomous Adaptation"));
    assert.ok(report.includes("Verification Matrix"));
  });
}
