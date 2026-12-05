// CVSS v3.1 and CWE classification engine for Super Nastik findings.
// Zero runtime dependencies, pure standard math and mapping.

export const CWE_MAP = {
  // Injection
  "injection": { id: "CWE-74", name: "Improper Neutralization of Special Elements in Output Used by a Downstream Component ('Injection')" },
  "sql-injection": { id: "CWE-89", name: "Improper Neutralization of Special Elements used in an SQL Command ('SQL Injection')" },
  "command-injection": { id: "CWE-78", name: "Improper Neutralization of Special Elements used in an OS Command ('OS Command Injection')" },
  "code-injection": { id: "CWE-94", name: "Improper Control of Generation of Code ('Code Injection')" },
  "nosql-injection": { id: "CWE-943", name: "Improper Neutralization of Special Elements in Data Query Logic" },
  "xss": { id: "CWE-79", name: "Improper Neutralization of Input During Web Page Generation ('Cross-site Scripting')" },
  "path-traversal": { id: "CWE-22", name: "Improper Limitation of a Pathname to a Restricted Directory ('Path Traversal')" },
  "ssrf": { id: "CWE-918", name: "Server-Side Request Forgery (SSRF)" },
  "deserialization": { id: "CWE-502", name: "Deserialization of Untrusted Data" },
  "proto-pollution": { id: "CWE-1321", name: "Improperly Controlled Modification of Dynamically-Determined Object Attributes ('Prototype Pollution')" },
  "template-injection": { id: "CWE-1336", name: "Improper Neutralization of Special Elements in Template Engine Expressions" },

  // Secrets and Auth
  "secrets": { id: "CWE-798", name: "Use of Hard-coded Credentials" },
  "hardcoded-secret": { id: "CWE-798", name: "Use of Hard-coded Credentials" },
  "authz": { id: "CWE-862", name: "Missing Authorization" },
  "broken-auth": { id: "CWE-287", name: "Improper Authentication" },
  "idor": { id: "CWE-639", name: "Authorization Bypass Through User-Controlled Key ('IDOR')" },
  "csrf": { id: "CWE-352", name: "Cross-Site Request Forgery (CSRF)" },
  "open-redirect": { id: "CWE-601", name: "URL Redirection to Untrusted Site ('Open Redirect')" },

  // Configuration and Transport
  "config": { id: "CWE-16", name: "Configuration" },
  "headers": { id: "CWE-1021", name: "Improper Restriction of Rendered UI Layers or Frames" },
  "tls": { id: "CWE-319", name: "Cleartext Transmission of Sensitive Information" },
  "cors": { id: "CWE-942", name: "Permissive Cross-origin Resource Sharing Policy" },
  "cookie": { id: "CWE-614", name: "Sensitive Cookie in HTTPS Session Without 'Secure' Attribute" },
  "debug-leak": { id: "CWE-200", name: "Exposure of Sensitive Information to an Unauthorized Actor" },

  // Availability and Resources
  "dos": { id: "CWE-400", name: "Uncontrolled Resource Consumption" },
  "redos": { id: "CWE-1333", name: "Inefficient Regular Expression Complexity" },

  // Dependencies
  "deps": { id: "CWE-1395", name: "Dependency on Vulnerable Third-Party Component" },
};

// Base metrics for standard vulnerability classes according to FIRST CVSS v3.1 specification.
const METRIC_DEFAULTS = {
  "command-injection": { AV: "N", AC: "L", PR: "N", UI: "N", S: "U", C: "H", I: "H", A: "H" }, // 9.8
  "sql-injection": { AV: "N", AC: "L", PR: "N", UI: "N", S: "U", C: "H", I: "H", A: "H" }, // 9.8
  "code-injection": { AV: "N", AC: "L", PR: "N", UI: "N", S: "U", C: "H", I: "H", A: "H" }, // 9.8
  "deserialization": { AV: "N", AC: "L", PR: "N", UI: "N", S: "U", C: "H", I: "H", A: "H" }, // 9.8
  "ssrf": { AV: "N", AC: "L", PR: "N", UI: "N", S: "C", C: "H", I: "N", A: "N" }, // 8.6
  "path-traversal": { AV: "N", AC: "L", PR: "N", UI: "N", S: "U", C: "H", I: "N", A: "N" }, // 7.5
  "secrets": { AV: "N", AC: "L", PR: "N", UI: "N", S: "U", C: "H", I: "N", A: "N" }, // 7.5
  "authz": { AV: "N", AC: "L", PR: "L", UI: "N", S: "U", C: "H", I: "H", A: "N" }, // 8.1
  "proto-pollution": { AV: "N", AC: "L", PR: "N", UI: "N", S: "U", C: "L", I: "L", A: "L" }, // 7.3
  "xss": { AV: "N", AC: "L", PR: "N", UI: "R", S: "C", C: "L", I: "L", A: "N" }, // 6.1
  "csrf": { AV: "N", AC: "L", PR: "N", UI: "R", S: "U", C: "N", I: "H", A: "N" }, // 6.5
  "open-redirect": { AV: "N", AC: "L", PR: "N", UI: "R", S: "C", C: "L", I: "L", A: "N" }, // 6.1
  "headers": { AV: "N", AC: "L", PR: "N", UI: "R", S: "U", C: "L", I: "N", A: "N" }, // 4.3
  "config": { AV: "N", AC: "L", PR: "N", UI: "N", S: "U", C: "L", I: "N", A: "N" }, // 5.3
  "dos": { AV: "N", AC: "L", PR: "N", UI: "N", S: "U", C: "N", I: "N", A: "H" }, // 7.5
  "redos": { AV: "N", AC: "L", PR: "N", UI: "N", S: "U", C: "N", I: "N", A: "H" }, // 7.5
  "tls": { AV: "N", AC: "H", PR: "N", UI: "N", S: "U", C: "H", I: "N", A: "N" }, // 5.9
  "default": { AV: "N", AC: "L", PR: "N", UI: "N", S: "U", C: "L", I: "L", A: "N" }, // 6.5
};

const VALUES = {
  AV: { N: 0.85, A: 0.62, L: 0.55, P: 0.2 },
  AC: { L: 0.77, H: 0.44 },
  PR: {
    U: { N: 0.85, L: 0.62, H: 0.27 },
    C: { N: 0.85, L: 0.68, H: 0.5 },
  },
  UI: { N: 0.85, R: 0.62 },
  C: { N: 0, L: 0.22, H: 0.56 },
  I: { N: 0, L: 0.22, H: 0.56 },
  A: { N: 0, L: 0.22, H: 0.56 },
};

function roundup(val) {
  const round = Math.round(val * 100000);
  if (round % 10000 === 0) return round / 100000;
  return (Math.floor(round / 10000) + 1) / 10;
}

// Calculate CVSS v3.1 Base Score from metric components.
export function calculateCvssScore(metrics = {}) {
  const m = { ...METRIC_DEFAULTS.default, ...metrics };
  const scopeChanged = m.S === "C";

  const iss = 1 - (1 - VALUES.C[m.C]) * (1 - VALUES.I[m.I]) * (1 - VALUES.A[m.A]);
  if (iss <= 0) return { score: 0.0, severity: "NONE", vector: formatVector(m) };

  let impact;
  if (!scopeChanged) {
    impact = 6.42 * iss;
  } else {
    impact = 7.52 * (iss - 0.029) - 3.25 * Math.pow(iss - 0.02, 15);
  }

  const prVal = scopeChanged ? VALUES.PR.C[m.PR] : VALUES.PR.U[m.PR];
  const exploitability = 8.22 * VALUES.AV[m.AV] * VALUES.AC[m.AC] * prVal * VALUES.UI[m.UI];

  let baseScore;
  if (impact <= 0) {
    baseScore = 0.0;
  } else if (!scopeChanged) {
    baseScore = roundup(Math.min(impact + exploitability, 10));
  } else {
    baseScore = roundup(Math.min(1.08 * (impact + exploitability), 10));
  }

  let severity = "NONE";
  if (baseScore >= 9.0) severity = "CRITICAL";
  else if (baseScore >= 7.0) severity = "HIGH";
  else if (baseScore >= 4.0) severity = "MEDIUM";
  else if (baseScore >= 0.1) severity = "LOW";

  return {
    score: baseScore,
    severity,
    vector: formatVector(m),
  };
}

function formatVector(m) {
  return `CVSS:3.1/AV:${m.AV}/AC:${m.AC}/PR:${m.PR}/UI:${m.UI}/S:${m.S}/C:${m.C}/I:${m.I}/A:${m.A}`;
}

// Classify a finding into standard CWE and compute CVSS v3.1
export function classifyFinding(finding = {}) {
  const text = `${finding.rule || ""} ${finding.title || ""} ${finding.category || ""}`.toLowerCase();
  
  let key = "default";
  if (/\b(?:command|exec|spawn|shell)\b/.test(text)) key = "command-injection";
  else if (/\b(?:sql|query|database)\b/.test(text)) key = "sql-injection";
  else if (/\b(?:traversal|directory|path)\b/.test(text)) key = "path-traversal";
  else if (/\b(?:secret|token|credential|api[_-]?key|password)\b/.test(text)) key = "secrets";
  else if (/\b(?:xss|html|sanitize)\b/.test(text)) key = "xss";
  else if (/\b(?:ssrf|request-forgery|url-fetch)\b/.test(text)) key = "ssrf";
  else if (/\b(?:authz|authorization|permission|idor|role)\b/.test(text)) key = "authz";
  else if (/\b(?:deserialize|deserialization|yaml|unpickle)\b/.test(text)) key = "deserialization";
  else if (/\b(?:proto|pollution)\b/.test(text)) key = "proto-pollution";
  else if (/\b(?:header|cookie|cors|tls)\b/.test(text)) key = "headers";
  else if (/\b(?:redos|regex|denial|dos)\b/.test(text)) key = "redos";
  else if (finding.category && METRIC_DEFAULTS[finding.category]) key = finding.category;

  const cwe = CWE_MAP[key] || CWE_MAP[finding.category] || { id: "CWE-699", name: "Software Development" };
  const cvss = calculateCvssScore(METRIC_DEFAULTS[key] || METRIC_DEFAULTS.default);

  return {
    cwe,
    cvss,
    key,
  };
}

export default {
  CWE_MAP,
  calculateCvssScore,
  classifyFinding,
};
