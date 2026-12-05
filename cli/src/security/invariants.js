// High-signal security invariants. These are policy checks, not exploit claims: each result says
// which expected guard was absent and leaves exploitability for review/dataflow to decide.
import { createFinding } from "./findings.js";

export function checkInvariants(files = []) {
  const findings = [];
  for (const file of Array.isArray(files) ? files : []) {
    const text = String(file?.content || "");
    if (!text) continue;
    const lines = text.split("\n");
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      if (/app\.(?:post|put|patch|delete)\s*\(/i.test(line) && !/(auth|protect|guard|require|session|login)/i.test(line)) {
        findings.push(createFinding({
          rule: "invariant-write-route-auth",
          title: "Write route has no visible authentication guard",
          severity: "medium", confidence: "possible", source: "built-in:invariants", category: "authz",
          file: file.rel, line: index + 1, snippet: line.trim().slice(0, 200),
          detail: "A state-changing route should show an authentication or authorization guard.",
          fix: "Require authentication and object-level authorization before the handler.",
        }));
      }
      if (/(?:child_process\.)?(?:exec|execSync)\s*\(/.test(line) && !/execFile|spawn\s*\(/.test(line)) {
        findings.push(createFinding({
          rule: "invariant-shell-boundary",
          title: "Shell execution crosses a security boundary",
          severity: "high", confidence: "possible", source: "built-in:invariants", category: "injection",
          file: file.rel, line: index + 1, snippet: line.trim().slice(0, 200),
          detail: "Shell execution requires an argument boundary and a trusted command allowlist.",
          fix: "Use execFile or spawn with an argument array and allowlisted commands.",
        }));
      }
    }
  }
  return findings;
}

export default { checkInvariants };