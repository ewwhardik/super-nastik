// OWASP Top 10 (2021) and ASVS v4.0 Compliance Mapping Engine.
// Pure Node.js ESM with zero runtime dependencies.

export const OWASP_TOP_10 = {
  "A01:2021": {
    name: "Broken Access Control",
    cwes: ["CWE-22", "CWE-23", "CWE-35", "CWE-59", "CWE-200", "CWE-284", "CWE-285", "CWE-639", "CWE-862", "CWE-863"],
    asvs: ["V1.4", "V4.1", "V4.2", "V4.3"],
    rules: ["path_traversal", "auth", "idor", "missing_role_check", "unauthorized_endpoint"],
  },
  "A02:2021": {
    name: "Cryptographic Failures",
    cwes: ["CWE-259", "CWE-310", "CWE-319", "CWE-326", "CWE-327", "CWE-328", "CWE-330", "CWE-798"],
    asvs: ["V2.1", "V2.2", "V2.3", "V6.1", "V6.2"],
    rules: ["hardcoded_secret", "weak_hash", "weak_crypto", "insecure_transport", "jwt_secret"],
  },
  "A03:2021": {
    name: "Injection",
    cwes: ["CWE-77", "CWE-78", "CWE-79", "CWE-89", "CWE-94", "CWE-95", "CWE-116", "CWE-1321"],
    asvs: ["V5.1", "V5.2", "V5.3", "V5.5"],
    rules: ["sqli", "command_injection", "xss", "code_injection", "prototype_pollution", "eval"],
  },
  "A04:2021": {
    name: "Insecure Design",
    cwes: ["CWE-209", "CWE-256", "CWE-501", "CWE-522"],
    asvs: ["V1.1", "V1.2", "V1.3"],
    rules: ["rate_limit", "unbounded_loop", "insecure_workflow"],
  },
  "A05:2021": {
    name: "Security Misconfiguration",
    cwes: ["CWE-16", "CWE-614", "CWE-1004", "CWE-1021", "CWE-1188"],
    asvs: ["V13.1", "V13.2", "V13.3", "V14.1", "V14.2"],
    rules: ["missing_csp", "missing_hsts", "cors_wildcard", "insecure_cookie", "debug_mode"],
  },
  "A06:2021": {
    name: "Vulnerable and Outdated Components",
    cwes: ["CWE-1104", "CWE-937"],
    asvs: ["V14.2"],
    rules: ["dependency", "vulnerable_package", "typosquat"],
  },
  "A07:2021": {
    name: "Identification and Authentication Failures",
    cwes: ["CWE-287", "CWE-384", "CWE-613", "CWE-620"],
    asvs: ["V2.1", "V2.4", "V2.5", "V2.8", "V3.1"],
    rules: ["session_fixation", "weak_password", "missing_mfa"],
  },
  "A08:2021": {
    name: "Software and Data Integrity Failures",
    cwes: ["CWE-494", "CWE-502", "CWE-565"],
    asvs: ["V10.1", "V10.2", "V10.3"],
    rules: ["insecure_deserialization", "unverified_import", "integrity_check"],
  },
  "A09:2021": {
    name: "Security Logging and Monitoring Failures",
    cwes: ["CWE-117", "CWE-778", "CWE-223"],
    asvs: ["V7.1", "V7.2", "V7.3"],
    rules: ["log_injection", "missing_audit_log", "unhandled_exception"],
  },
  "A10:2021": {
    name: "Server-Side Request Forgery",
    cwes: ["CWE-918"],
    asvs: ["V12.1", "V12.2"],
    rules: ["ssrf", "unvalidated_redirect", "internal_network_access"],
  },
};

export function mapFindingToOwasp(finding) {
  const cwe = String(finding?.cwe || "").toUpperCase();
  const rule = String(finding?.rule || finding?.id || "").toLowerCase();
  const title = String(finding?.title || finding?.name || "").toLowerCase();

  for (const [category, def] of Object.entries(OWASP_TOP_10)) {
    if (cwe && def.cwes.includes(cwe)) return { category, name: def.name, asvs: def.asvs };
    if (def.rules.some((r) => rule.includes(r) || title.includes(r))) {
      return { category, name: def.name, asvs: def.asvs };
    }
  }

  // Fallbacks based on flaw type
  if (title.includes("sql") || title.includes("command") || title.includes("inject")) {
    return { category: "A03:2021", name: OWASP_TOP_10["A03:2021"].name, asvs: OWASP_TOP_10["A03:2021"].asvs };
  }
  if (title.includes("secret") || title.includes("token") || title.includes("key")) {
    return { category: "A02:2021", name: OWASP_TOP_10["A02:2021"].name, asvs: OWASP_TOP_10["A02:2021"].asvs };
  }
  if (title.includes("auth") || title.includes("traversal") || title.includes("access")) {
    return { category: "A01:2021", name: OWASP_TOP_10["A01:2021"].name, asvs: OWASP_TOP_10["A01:2021"].asvs };
  }
  return { category: "A05:2021", name: OWASP_TOP_10["A05:2021"].name, asvs: OWASP_TOP_10["A05:2021"].asvs };
}

export function evaluateCompliance(findings = []) {
  const categoryStats = {};
  for (const cat of Object.keys(OWASP_TOP_10)) {
    categoryStats[cat] = {
      name: OWASP_TOP_10[cat].name,
      count: 0,
      severities: { critical: 0, high: 0, medium: 0, low: 0 },
      findings: [],
    };
  }

  let totalPenalties = 0;

  for (const finding of findings) {
    const mapping = mapFindingToOwasp(finding);
    const cat = mapping.category;
    if (categoryStats[cat]) {
      categoryStats[cat].count += 1;
      const sev = String(finding.severity || "medium").toLowerCase();
      if (categoryStats[cat].severities[sev] !== undefined) {
        categoryStats[cat].severities[sev] += 1;
      }
      categoryStats[cat].findings.push(finding);

      if (sev === "critical") totalPenalties += 25;
      else if (sev === "high") totalPenalties += 12;
      else if (sev === "medium") totalPenalties += 4;
      else totalPenalties += 1;
    }
  }

  const complianceScore = Math.max(0, Math.min(100, Math.round(100 - totalPenalties)));
  let grade = "A+";
  if (complianceScore < 60) grade = "F";
  else if (complianceScore < 70) grade = "D";
  else if (complianceScore < 80) grade = "C";
  else if (complianceScore < 90) grade = "B";
  else if (complianceScore < 98) grade = "A";

  const asvsMaturity = complianceScore >= 95 ? "ASVS Level 3 (Advanced)"
    : complianceScore >= 80 ? "ASVS Level 2 (Standard)"
    : complianceScore >= 60 ? "ASVS Level 1 (Opportunistic)"
    : "Non-Compliant (Requires Immediate Remediation)";

  return {
    score: complianceScore,
    grade,
    asvsMaturity,
    totalFindings: findings.length,
    categories: categoryStats,
  };
}

export function renderComplianceScorecard(compliance) {
  const { score, grade, asvsMaturity, totalFindings, categories } = compliance;
  const lines = [
    "============================================================",
    `  OWASP Top 10 (2021) & ASVS Executive Compliance Scorecard`,
    "============================================================",
    `  Overall Maturity Grade: [ ${grade} ] (Score: ${score} / 100)`,
    `  ASVS Target Level:      ${asvsMaturity}`,
    `  Identified Violations:  ${totalFindings} total finding(s)`,
    "------------------------------------------------------------",
    "  Category Breakdown:",
    "",
  ];

  for (const [code, stat] of Object.entries(categories)) {
    const status = stat.count === 0 ? "[PASS]" : `[FAIL - ${stat.count} issue(s)]`;
    const sevBreakdown = stat.count > 0
      ? `(Crit: ${stat.severities.critical}, High: ${stat.severities.high}, Med: ${stat.severities.medium})`
      : "";
    lines.push(`  ${code.padEnd(10)} ${status.padEnd(22)} ${stat.name} ${sevBreakdown}`);
  }

  lines.push("------------------------------------------------------------");
  if (totalFindings === 0) {
    lines.push("  Remediation Recommendation: All evaluated baseline security controls");
    lines.push("  meet OWASP Top 10 standards. Maintain continuous scanning.");
  } else {
    lines.push("  Priority Remediation Actions:");
    let actionIdx = 1;
    for (const [code, stat] of Object.entries(categories)) {
      if (stat.severities.critical > 0 || stat.severities.high > 0) {
        lines.push(`  ${actionIdx++}. Remediate ${stat.severities.critical + stat.severities.high} critical/high flaw(s) in ${code} (${stat.name})`);
      }
    }
  }
  lines.push("============================================================");

  return lines.join("\n");
}

export default {
  OWASP_TOP_10,
  mapFindingToOwasp,
  evaluateCompliance,
  renderComplianceScorecard,
};
