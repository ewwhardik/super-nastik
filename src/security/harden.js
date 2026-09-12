// Defense-in-depth architectural hardening advisor.
// Scans project codebase for missing systemic security controls and suggests concrete remedies.
// Zero runtime dependencies, pure standard ESM.

export const HARDENING_CONTROLS = [
  {
    id: "H-HEADERS",
    category: "Transport & UI",
    title: "HTTP Security Headers (CSP, HSTS, X-Frame-Options)",
    check: (content) => /\b(?:helmet|content-security-policy|x-frame-options|strict-transport-security)\b/i.test(content),
    fixSnippet: "import helmet from 'helmet';\napp.use(helmet());",
    impact: "Protects against clickjacking, MIME sniffing, and cross-site scripting via defense-in-depth browser directives.",
  },
  {
    id: "H-COOKIES",
    category: "Session Security",
    title: "Secure Cookie Flags (HttpOnly, Secure, SameSite)",
    check: (content) => /\b(?:httpOnly\s*:\s*true|sameSite\s*:\s*["'](?:strict|lax)["'])/i.test(content),
    fixSnippet: "res.cookie('token', val, { httpOnly: true, secure: true, sameSite: 'strict' });",
    impact: "Prevents client-side scripts from reading session cookies and mitigates Cross-Site Request Forgery (CSRF).",
  },
  {
    id: "H-CORS",
    category: "Access Control",
    title: "Strict CORS Origin Allowlist",
    check: (content) => !/\bcors\s*\(\s*\{\s*origin\s*:\s*["']\*["']/i.test(content),
    fixSnippet: "app.use(cors({ origin: ['https://app.example.com'], credentials: true }));",
    impact: "Avoids wildcard CORS with credentials which allows untrusted domains to make authenticated API requests.",
  },
  {
    id: "H-RATELIMIT",
    category: "Availability",
    title: "Rate Limiting on Sensitive Endpoints",
    check: (content) => /\b(?:rateLimit|rate-limit|express-rate-limit|limiter)\b/i.test(content),
    fixSnippet: "import rateLimit from 'express-rate-limit';\napp.use('/api/', rateLimit({ windowMs: 15 * 60 * 1000, max: 100 }));",
    impact: "Prevents brute-force credential stuffing, API scraping, and denial of service.",
  },
  {
    id: "H-VALIDATION",
    category: "Input Integrity",
    title: "Input Schema Validation (Zod, Joi, or Yup)",
    check: (content) => /\b(?:zod|schema\.parse|joi\.validate|yup\.object|ajv)\b/i.test(content),
    fixSnippet: "import { z } from 'zod';\nconst schema = z.object({ id: z.string().uuid() });\nschema.parse(req.body);",
    impact: "Guarantees untrusted data adheres to strict types and constraints before reaching application logic.",
  },
  {
    id: "H-ERROR-LEAK",
    category: "Information Protection",
    title: "Production Error Sanitization",
    check: (content) => !/\bres\.(?:send|json)\s*\(\s*(?:err|error)\.(?:message|stack)\b/i.test(content),
    fixSnippet: "app.use((err, req, res, next) => {\n  console.error(err);\n  res.status(500).json({ error: 'Internal Server Error' });\n});",
    impact: "Prevents internal database schemas, paths, and stack traces from being disclosed to attackers.",
  },
];

export function auditHardening(files = []) {
  const list = Array.isArray(files) ? files.filter((f) => f && typeof f.content === "string") : [];
  const aggregatedContent = list.map((f) => f.content).join("\n");

  const results = [];
  let passedCount = 0;

  for (const control of HARDENING_CONTROLS) {
    const passed = control.check(aggregatedContent);
    if (passed) passedCount += 1;
    results.push({
      id: control.id,
      category: control.category,
      title: control.title,
      passed,
      impact: control.impact,
      fixSnippet: control.fixSnippet,
    });
  }

  const score = Math.round((passedCount / HARDENING_CONTROLS.length) * 100);

  return {
    score,
    total: HARDENING_CONTROLS.length,
    passed: passedCount,
    missing: HARDENING_CONTROLS.length - passedCount,
    controls: results,
  };
}

export function renderHardeningReport(report = {}) {
  const lines = [
    `Defense-in-Depth Hardening Score: ${report.score || 0}/100 (${report.passed || 0}/${report.total || 0} controls active)`,
    "",
  ];

  const active = report.controls?.filter((c) => c.passed) || [];
  const missing = report.controls?.filter((c) => !c.passed) || [];

  if (active.length) {
    lines.push("Active Security Controls:");
    for (const c of active) {
      lines.push(`  [PASS] [${c.category}] ${c.title}`);
    }
    lines.push("");
  }

  if (missing.length) {
    lines.push("Recommended Security Controls to Implement:");
    for (const c of missing) {
      lines.push(`  [MISSING] [${c.category}] ${c.title}`);
      lines.push(`    Impact: ${c.impact}`);
      lines.push("    Recommended Implementation:");
      for (const row of c.fixSnippet.split("\n")) lines.push(`      ${row}`);
      lines.push("");
    }
  } else {
    lines.push("All baseline defense-in-depth architectural controls detected.");
  }

  return lines.join("\n");
}

export default {
  HARDENING_CONTROLS,
  auditHardening,
  renderHardeningReport,
};
