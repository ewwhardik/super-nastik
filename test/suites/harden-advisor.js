// Unit tests for Defense-in-Depth Architectural Hardening.
import {
  HARDENING_CONTROLS,
  auditHardening,
  renderHardeningReport,
} from "../../src/security/harden.js";

export default function register(test, { assert }) {
  test("HARDENING_CONTROLS defines systemic architectural controls", () => {
    assert.ok(HARDENING_CONTROLS.length >= 5);
    for (const c of HARDENING_CONTROLS) {
      assert.ok(c.id.startsWith("H-"));
      assert.ok(c.category.length > 0);
      assert.ok(c.title.length > 0);
      assert.equal(typeof c.check, "function");
      assert.ok(c.fixSnippet.length > 0);
      assert.ok(c.impact.length > 0);
    }
  });

  test("auditHardening scores an unhardened codebase low and offers fixes", () => {
    const rawFiles = [
      {
        rel: "src/app.js",
        content: [
          'const express = require("express");',
          'const app = express();',
          'app.get("/api", (req, res) => res.json({ ok: true }));',
        ].join("\n"),
      },
    ];

    const report = auditHardening(rawFiles);
    assert.ok(report.score < 50, "Unhardened app should score low");
    assert.ok(report.missing > 0);
    const missingHeaders = report.controls.find((c) => c.id === "H-HEADERS");
    assert.equal(missingHeaders.passed, false);

    const rendered = renderHardeningReport(report);
    assert.ok(rendered.includes("Defense-in-Depth Hardening Score:"));
    assert.ok(rendered.includes("Recommended Security Controls to Implement:"));
  });

  test("auditHardening detects active security controls", () => {
    const hardenedFiles = [
      {
        rel: "src/app.js",
        content: [
          'import helmet from "helmet";',
          'import { z } from "zod";',
          'import rateLimit from "express-rate-limit";',
          'app.use(helmet());',
          'app.use("/api/", rateLimit({ max: 50 }));',
          'res.cookie("session", id, { httpOnly: true, secure: true, sameSite: "strict" });',
          'const schema = z.object({ id: z.string() });',
        ].join("\n"),
      },
    ];

    const report = auditHardening(hardenedFiles);
    assert.ok(report.score >= 50, "Hardened app should score high");
    const headers = report.controls.find((c) => c.id === "H-HEADERS");
    assert.equal(headers.passed, true);
    const cookies = report.controls.find((c) => c.id === "H-COOKIES");
    assert.equal(cookies.passed, true);
    const ratelimit = report.controls.find((c) => c.id === "H-RATELIMIT");
    assert.equal(ratelimit.passed, true);
  });
}
