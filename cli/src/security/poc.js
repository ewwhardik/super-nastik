// Safe Exploit Proof-of-Concept & Reachability Verification Synthesizer.
// Synthesizes non-destructive, verifiable harnesses that prove findings without damage.
// Zero runtime dependencies, pure standard ESM.

export const POC_CLASSES = {
  "command-injection": {
    title: "Command Injection (Safe Canary)",
    canary: 'echo "nastik_poc_$(id -u 2>/dev/null || whoami)"',
    indicator: "nastik_poc_",
    rationale: "Echoes a harmless deterministic prefix with user identifier without altering any system state or files.",
  },
  "sql-injection": {
    title: "SQL Injection (Union/Boolean Canary)",
    canary: "' UNION SELECT 'nastik_canary_verified', null, null -- ",
    indicator: "nastik_canary_verified",
    rationale: "Attempts a read-only UNION select probe with a unique marker string instead of data extraction or schema drop.",
  },
  "path-traversal": {
    title: "Path Traversal (Safe Repository Probe)",
    canary: "../../../package.json",
    indicator: '"name":',
    rationale: "Attempts to read the project's own package.json via relative escaping rather than reading sensitive OS files like /etc/shadow.",
  },
  "xss": {
    title: "Cross-Site Scripting (DOM Marker)",
    canary: '<svg/onload="window.__nastik_poc=1">',
    indicator: "__nastik_poc",
    rationale: "Sets an in-memory window flag without invoking alerting modals, external script tags, or credential exfiltration.",
  },
  "ssrf": {
    title: "Server-Side Request Forgery (Localhost Loopback)",
    canary: "http://127.0.0.1:80/robots.txt",
    indicator: "HTTP/1.",
    rationale: "Probes local standard loopback service instead of external cloud metadata services (169.254.169.254).",
  },
  "proto-pollution": {
    title: "Prototype Pollution (Harmless Property Insertion)",
    canary: '{"__proto__": {"__nastik_polluted__": true}}',
    indicator: "__nastik_polluted__",
    rationale: "Checks whether Object.prototype.__nastik_polluted__ evaluates to true without modifying core prototype methods.",
  },
  "authz": {
    title: "Broken Authorization / IDOR (Privilege Boundary Test)",
    canary: "Header: Authorization: Bearer <unprivileged_token> or missing Auth",
    indicator: "Status: 200 OK (Expected 401/403)",
    rationale: "Replays the requested action with a low-privilege or omitted credential to verify access control enforcement.",
  },
};

export function detectPocClass(finding = {}) {
  const text = `${finding.rule || ""} ${finding.title || ""} ${finding.category || ""} ${finding.snippet || ""}`.toLowerCase();
  if (/\b(?:xss|html|innerhtml)\b/.test(text)) return "xss";
  if (/\b(?:command|exec|spawn|shell)\b/.test(text)) return "command-injection";
  if (/\b(?:sql|sqli|database)\b/.test(text) || (/\bquery\b/.test(text) && !/\b(?:param|url)\b/.test(text))) return "sql-injection";
  if (/\b(?:traversal|path|file|directory)\b/.test(text)) return "path-traversal";
  if (/\b(?:ssrf|webhook|fetch|axios|redirect)\b/.test(text)) return "ssrf";
  if (/\b(?:proto|pollution)\b/.test(text)) return "proto-pollution";
  if (/\b(?:authz|authorization|permission|idor|role)\b/.test(text)) return "authz";
  return null;
}

export function synthesizePoc(finding = {}, { target = "", route = "" } = {}) {
  const pocClass = detectPocClass(finding);
  if (!pocClass || !POC_CLASSES[pocClass]) {
    return {
      applicable: false,
      reason: "Finding class does not map to an automated safe PoC harness. Verify manually by reading surrounding code.",
    };
  }

  const spec = POC_CLASSES[pocClass];
  const file = finding.file || "unknown";
  const line = finding.line || 0;
  const destination = route || (finding.file ? `endpoint handling ${finding.file}` : target || "http://localhost:3000/api");

  let curl = "";
  let unitTest = "";

  switch (pocClass) {
    case "command-injection":
      curl = `curl -s -X POST "${destination}" \\\n  -H "Content-Type: application/json" \\\n  -d '{"input": "; ${spec.canary};"}'`;
      unitTest = `// Automated Verification Harness: Command Injection\nimport assert from "node:assert/strict";\n// Test invocation with canary\nconst canaryPayload = "; ${spec.canary};";\n// Verify the response contains "${spec.indicator}" to prove reachability.`;
      break;
    case "sql-injection":
      curl = `curl -s "${destination}?id=1${encodeURIComponent(spec.canary)}"`;
      unitTest = `// Automated Verification Harness: SQL Injection\nconst queryParam = "1${spec.canary}";\n// Expected: response status 200 containing "${spec.indicator}"`;
      break;
    case "path-traversal":
      curl = `curl -s "${destination}?file=${encodeURIComponent(spec.canary)}"`;
      unitTest = `// Automated Verification Harness: Path Traversal\nconst traversalPath = "${spec.canary}";\n// Expected: response returns package.json contents without 403/404`;
      break;
    case "xss":
      curl = `curl -s "${destination}?search=${encodeURIComponent(spec.canary)}"`;
      unitTest = `// Automated Verification Harness: Reflected XSS\nconst xssPayload = '${spec.canary}';\n// Expected: payload returned unescaped in response HTML`;
      break;
    case "proto-pollution":
      curl = `curl -s -X POST "${destination}" \\\n  -H "Content-Type: application/json" \\\n  -d '${spec.canary}'`;
      unitTest = `// Automated Verification Harness: Prototype Pollution\n// Check ({}).__nastik_polluted__ === true after processing payload`;
      break;
    case "authz":
      curl = `curl -s -X DELETE "${destination}" \\\n  -H "Authorization: Bearer <unprivileged_user_token>"`;
      unitTest = `// Automated Verification Harness: Missing Authorization\n// Ensure request returns 403 Forbidden instead of 200 OK`;
      break;
    default:
      curl = `curl -s "${destination}"`;
      unitTest = `// Verification test`;
  }

  return {
    applicable: true,
    class: pocClass,
    title: spec.title,
    canary: spec.canary,
    indicator: spec.indicator,
    rationale: spec.rationale,
    target: destination,
    file,
    line,
    curlCommand: curl,
    testHarness: unitTest,
    expectedVulnerable: `Response confirms presence of marker "${spec.indicator}" or returns 200 OK for unauthorized request.`,
    expectedPatched: `Response returns 400 Bad Request, 403 Forbidden, or sanitizes/escapes the input.`,
  };
}

export function renderPoc(poc = {}) {
  if (!poc.applicable) {
    return `PoC Generator: ${poc.reason || "Not applicable"}`;
  }

  const lines = [
    `Proof-of-Concept Harness: ${poc.title}`,
    `Target File/Line: ${poc.file}:${poc.line}`,
    `Safe Canary Payload: ${poc.canary}`,
    `Safety Rationale: ${poc.rationale}`,
    "",
    "Reproduction Command (curl):",
    poc.curlCommand ? poc.curlCommand.split("\n").map((l) => `  ${l}`).join("\n") : "  (none)",
    "",
    "Automated Test Snippet:",
    poc.testHarness ? poc.testHarness.split("\n").map((l) => `  ${l}`).join("\n") : "  (none)",
    "",
    `Vulnerable Behavior: ${poc.expectedVulnerable}`,
    `Patched Behavior:    ${poc.expectedPatched}`,
  ];

  return lines.join("\n");
}

export default {
  POC_CLASSES,
  detectPocClass,
  synthesizePoc,
  renderPoc,
};
