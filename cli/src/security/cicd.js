import { createFinding } from "./findings.js";

export function scanCicd(files = []) {
  const findings = [];
  for (const file of Array.isArray(files) ? files : []) {
    const name = String(file.rel || "").replace(/\\/g, "/").toLowerCase();
    const text = String(file.content || "");
    const lines = text.split("\n");
    if (/(?:^|\/)dockerfile(?:\.|$)/i.test(name)) {
      for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index];
        if (/^\s*from\s+\S+:latest\b/i.test(line)) findings.push(createFinding({ rule: "container-unpinned-image", title: "Container image uses the latest tag", severity: "medium", confidence: "confirmed", source: "built-in:cicd", category: "config", file: file.rel, line: index + 1, snippet: line.trim(), detail: "A moving image tag breaks reproducibility and can change without review.", fix: "Pin the image to a version and preferably a digest." }));
        if (/\b(?:curl|wget)\b.*\|\s*(?:sh|bash)\b/i.test(line)) findings.push(createFinding({ rule: "container-piped-install", title: "Container executes a downloaded script through a shell", severity: "high", confidence: "possible", source: "built-in:cicd", category: "config", file: file.rel, line: index + 1, snippet: line.trim(), detail: "A remote script is executed without an integrity boundary.", fix: "Pin and verify the downloaded artifact before execution." }));
      }
    }
    if (/(?:^|\/)(?:\.github\/workflows\/|\.gitlab-ci\.ya?ml$)/i.test(name)) {
      if (/permissions\s*:\s*write-all/i.test(text)) findings.push(createFinding({ rule: "ci-write-all-permissions", title: "CI workflow grants write-all permissions", severity: "high", confidence: "confirmed", source: "built-in:cicd", category: "config", file: file.rel, line: 1, detail: "The workflow token has broader write access than individual jobs require.", fix: "Set least-privilege permissions at job or workflow scope." }));
      for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index];
        if (/uses:\s*[^\s@]+@(?:main|master|latest)\b/i.test(line)) findings.push(createFinding({ rule: "ci-unpinned-action", title: "CI action is pinned to a moving ref", severity: "medium", confidence: "confirmed", source: "built-in:cicd", category: "config", file: file.rel, line: index + 1, snippet: line.trim(), detail: "A moving action ref can change code without a dependency review.", fix: "Pin the action to a reviewed commit SHA." }));
        if (/run:\s*.*\$\{\{\s*github\.event\./i.test(line)) findings.push(createFinding({ rule: "ci-untrusted-shell-interpolation", title: "Workflow interpolates event data into a shell command", severity: "high", confidence: "possible", source: "built-in:cicd", category: "injection", file: file.rel, line: index + 1, snippet: line.trim(), detail: "Untrusted event fields can become shell syntax in pull-request workflows.", fix: "Pass event data through environment variables and quote it as data." }));
      }
    }
  }
  return findings;
}

export default { scanCicd };