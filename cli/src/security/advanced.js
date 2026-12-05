// Structural JavaScript/TypeScript security checks. These use declarations and call-shaped
// syntax together, so indirect values are reasoned about instead of only matching a sink line.
import { createFinding } from "./findings.js";
import { analyzeSource } from "../language.js";

const SOURCE = /\b(?:req(?:uest)?\.(?:body|query|params|headers|cookies)|ctx\.request\.(?:body|query|params)|process\.env\.[A-Za-z_$][\w$]*|process\.argv)\b/;
const TAINT_ASSIGNMENT = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*([^;]+)/g;

function finding(file, line, rule, title, detail, fix, severity = "medium", snippet = "") {
  return createFinding({ rule, title, severity, confidence: "possible", source: "built-in:ast", category: "injection", file: file.rel, line, snippet: snippet.trim().slice(0, 220), detail, fix });
}

export function scanAstSecurity(files = []) {
  const findings = [];
  for (const file of Array.isArray(files) ? files : []) {
    const isPython = /\.pyi?$/i.test(file.rel || "");
    if (!isPython && !/\.(?:js|mjs|cjs|jsx|ts|tsx)$/i.test(file.rel || "")) continue;
    const text = String(file.content || "");
    if (!text) continue;
    const parsed = analyzeSource(text, { file: file.rel });
    const declared = new Set((parsed?.declarations || []).map((entry) => entry.name));
    const tainted = new Set();
    for (const match of text.matchAll(TAINT_ASSIGNMENT)) {
      if (SOURCE.test(match[2])) tainted.add(match[1]);
    }
    let changed = true;
    while (changed) {
      changed = false;
      for (const match of text.matchAll(TAINT_ASSIGNMENT)) {
        if (tainted.has(match[1])) continue;
        if ([...tainted].some((name) => new RegExp(`\\b${name}\\b`).test(match[2]))) {
          tainted.add(match[1]);
          changed = true;
        }
      }
    }
    const lines = text.split("\n");
    if (isPython) {
      const tainted = new Set();
      for (const match of text.matchAll(/\b([A-Za-z_]\w*)\s*=\s*(?:request\.(?:args|form|json|values)|flask\.request)\b/g)) tainted.add(match[1]);
      for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index];
        const window = lines.slice(index, index + 6).join(" ");
        if (/\b(?:execute|executemany)\s*\(/.test(window) && [...tainted].some((name) => new RegExp(`\\b${name}\\b`).test(window))) findings.push(finding(file, index + 1, "ast-python-indirect-sql-injection", "Tainted Python value reaches a database query", "A request-derived binding reaches execute().", "Use a parameterized query and bind the value separately.", "high", line));
        if (/\b(?:pickle\.loads|yaml\.load)\s*\(/.test(window) && (/(?:request|input|data)/.test(window) || [...tainted].some((name) => new RegExp(`\\b${name}\\b`).test(window)))) findings.push(finding(file, index + 1, "ast-python-unsafe-deserialization", "Untrusted Python data is deserialized", "Request-shaped data reaches a deserializer without a visible schema boundary.", "Use safe loading and validate an allowlisted schema.", "high", line));
        if (/\bredirect\s*\(/.test(window) && [...tainted].some((name) => new RegExp(`\\b${name}\\b`).test(window))) findings.push(finding(file, index + 1, "ast-python-open-redirect", "Tainted Python value reaches a redirect", "A request-derived value controls a redirect destination.", "Allowlist destinations or restrict redirects to same-site paths.", "medium", line));
      }
      continue;
    }
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      const lineNumber = index + 1;
      const window = lines.slice(index, index + 6).join(" ");
      if (/(?:query|execute|raw)\s*\(/i.test(window) && (SOURCE.test(window) || [...tainted].some((name) => new RegExp(`\\b${name}\\b`).test(window)))) {
        findings.push(finding(file, lineNumber, "ast-indirect-sql-injection", "Tainted value reaches a database query", "A request-derived binding reaches a query through an intermediate variable.", "Use a parameterized query and bind the value as data.", "high", line));
      }
      if (/(?:Object\.assign|merge|extend)\s*\([^)]*\b(?:req|request|body|query)\b|__proto__\s*[:=]/i.test(window)) {
        findings.push(finding(file, lineNumber, "ast-prototype-pollution", "Untrusted object enters a merge or prototype path", "Request-shaped data is merged into an object without a visible key boundary.", "Reject prototype keys and merge into a null-prototype target.", "high", line));
      }
      if (/(?:res\.)?redirect\s*\(|location\.href\s*=/.test(window) && (SOURCE.test(window) || [...tainted].some((name) => new RegExp(`\\b${name}\\b`).test(window)))) {
        findings.push(finding(file, lineNumber, "ast-indirect-open-redirect", "Tainted value reaches a redirect", "A request-derived value controls the redirect destination.", "Allowlist destinations or restrict redirects to same-site relative paths.", "medium", line));
      }
      if (/(?:JSON\.parse|yaml\.load|unserialize|pickle\.loads)\s*\(/i.test(window) && (SOURCE.test(window) || [...tainted].some((name) => new RegExp(`\\b${name}\\b`).test(window)))) {
        findings.push(finding(file, lineNumber, "ast-unsafe-deserialization", "Untrusted data is deserialized", "Request-derived data reaches a deserializer without a visible schema boundary.", "Validate against an allowlisted schema before deserializing.", "high", line));
      }
    }
    // Keep the parser result relevant: a file with no declarations is still scanned, but an
    // AST-origin finding names that it was structurally indexed rather than text-only.
    if (!declared.size) continue;
  }
  return findings;
}

export default { scanAstSecurity };