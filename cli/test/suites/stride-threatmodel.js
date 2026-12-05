// Unit tests for STRIDE Threat Modeling & Trust Boundary Analysis.
import {
  STRIDE_CATEGORIES,
  threatProfile,
  prioritizeFindings,
  analyzeStrideThreats,
  renderStrideThreatModel,
  synthesizeAttackGraph,
  renderAttackGraph,
} from "../../src/security/threatmodel.js";

export default function register(test, { assert }) {
  test("STRIDE categories define S, T, R, I, D, E", () => {
    assert.equal(STRIDE_CATEGORIES.S.title, "Spoofing");
    assert.equal(STRIDE_CATEGORIES.T.title, "Tampering");
    assert.equal(STRIDE_CATEGORIES.R.title, "Repudiation");
    assert.equal(STRIDE_CATEGORIES.I.title, "Information Disclosure");
    assert.equal(STRIDE_CATEGORIES.D.title, "Denial of Service");
    assert.equal(STRIDE_CATEGORIES.E.title, "Elevation of Privilege");
  });

  test("threatProfile falls back to general and boosts appropriately", () => {
    const api = threatProfile("api");
    assert.equal(api.name, "api");
    assert.ok(api.boosts.authz > 0);

    const unknown = threatProfile("nonexistent");
    assert.equal(unknown.name, "general");
  });

  test("prioritizeFindings boosts target profile categories", () => {
    const findings = [
      { id: "F1", category: "secrets", score: 50 },
      { id: "F2", category: "authz", score: 45 },
    ];
    const prioritized = prioritizeFindings(findings, "api");
    // In API profile, authz has boost of 2 (+40 score equivalent), so F2 should rank first
    assert.equal(prioritized[0].id, "F2");
  });

  test("analyzeStrideThreats detects trust boundaries and threat vectors", () => {
    const files = [
      {
        rel: "src/server.js",
        content: [
          'const express = require("express");',
          'const app = express();',
          'app.post("/api/user", (req, res) => {',
          '  const userId = req.headers["x-user"];',
          '  const cmd = `echo ${req.body.name}`;',
          '  child_process.exec(cmd);',
          '  res.send(err.stack);',
          '});',
        ].join("\n"),
      },
    ];

    const model = analyzeStrideThreats(files, {});
    assert.ok(model.boundaryCount > 0, "should identify HTTP and child_process boundaries");
    assert.ok(model.threatCount >= 2, "should identify Spoofing, Tampering and Info Disclosure threats");
    assert.ok(model.counts.S > 0, "should flag unverified header as Spoofing");
    assert.ok(model.counts.T > 0, "should flag command string interpolation as Tampering");
    assert.ok(model.counts.I > 0, "should flag err.stack as Information Disclosure");

    const rendered = renderStrideThreatModel(model);
    assert.ok(rendered.includes("STRIDE Threat Model:"));
    assert.ok(rendered.includes("Key Trust Boundaries Discovered:"));
    assert.ok(rendered.includes("Identified STRIDE Threats:"));
    assert.ok(rendered.includes("Attack Kill-Chain Graph"));
    assert.ok(rendered.includes("Critical Chokepoint:"));
  });

  test("synthesizeAttackGraph maps multi-stage kill chains and critical chokepoints", () => {
    const boundaries = [
      { kind: "http-route", label: "HTTP Route Endpoint", detail: "/api/orders", file: "routes.js", line: 12 },
      { kind: "child-process", label: "Subprocess Execution Boundary", detail: "exec()", file: "worker.js", line: 35 },
      { kind: "sensitive-data", label: "Sensitive Data Boundary", detail: "apiKey", file: "config.js", line: 4 },
    ];
    const threats = [
      { id: "T1", category: "S", title: "Unverified Identity Header", severity: "high", file: "routes.js", line: 15, mitigation: "Verify JWT signatures" },
      { id: "T2", category: "T", title: "Command Parameter Tampering / Shell Injection", severity: "critical", file: "worker.js", line: 36, mitigation: "Use spawn() vector" },
      { id: "T3", category: "E", title: "Mass Assignment of Role", severity: "critical", file: "user.js", line: 80, mitigation: "Allowlist fields" },
      { id: "T4", category: "I", title: "Error Object & Stack Trace Disclosure", severity: "medium", file: "routes.js", line: 90, mitigation: "Sanitize errors" },
    ];

    const graph = synthesizeAttackGraph({ boundaries, threats });
    assert.ok(graph.totalNodes >= 4);
    assert.ok(graph.stages.ingress.length >= 2, "ingress has http-route and spoofing threat");
    assert.ok(graph.stages.exploitation.length >= 2, "exploitation has child-process and tampering");
    assert.ok(graph.stages.escalation.length >= 1, "escalation has elevation threat");
    assert.ok(graph.stages.impact.length >= 2, "impact has sensitive-data and disclosure");
    assert.equal(graph.feasibility, "CRITICAL", "all 4 stages populated means critical kill-chain feasibility");
    assert.ok(graph.chokepoint, "critical chokepoint should be identified");
    assert.ok(graph.paths.length > 0, "attack pathways should be correlated");

    const text = renderAttackGraph(graph);
    assert.ok(text.includes("Kill-Chain Feasibility: CRITICAL"));
    assert.ok(text.includes("Critical Chokepoint:"));
    assert.ok(text.includes("Stage 1: Ingress"));
    assert.ok(text.includes("Stage 2: Exploitation"));
    assert.ok(text.includes("Stage 3: Privilege Escalation"));
    assert.ok(text.includes("Stage 4: Exfiltration"));
    assert.ok(text.includes("Correlated Attack Paths:"));
  });
}
