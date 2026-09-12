// Built-in zero-dependency scanners. Each returns an array of raw finding objects.
// When semgrep/gitleaks/trivy exist they run instead, but these cover a bare machine.
import fs from "node:fs/promises";
import path from "node:path";
import { createFinding } from "./findings.js";

// ─── Secret scanner: entropy + patterns ─────────────────────────────────────────

// The rule tables are exported so the range can plant one specimen per rule and name any rule
// that has none. A detector nobody has ever seen fire is a detector nobody should trust.
export const SECRET_PATTERNS = [
  { rule: "hardcoded-aws-key", pattern: /(?:AKIA)[A-Z0-9]{16}/g, severity: "critical", detail: "AWS access key" },
  { rule: "hardcoded-secret-key", pattern: /(?:SECRET|PRIVATE|TOKEN|PASSWORD|PASSWD|PWD)\s*[:=]\s*["'][^"']{8,}["']/gi, severity: "high", detail: "Possible hardcoded credential" },
  { rule: "private-key-file", pattern: /-----BEGIN (?:RSA |EC |DSA |OPENSSH )?PRIVATE KEY-----/g, severity: "critical", detail: "Private key material in source" },
  { rule: "github-token", pattern: /gh[pousr]_[A-Za-z0-9_]{36,}/g, severity: "critical", detail: "GitHub personal access token" },
  { rule: "generic-api-key", pattern: /(?:api[_-]?key|apikey)\s*[:=]\s*["'][A-Za-z0-9\-_.]{20,}["']/gi, severity: "high", detail: "Generic API key" },
  { rule: "jwt-token", pattern: /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, severity: "medium", detail: "JWT in source" },
  { rule: "slack-token", pattern: /xox[baprs]-[0-9]{10,}-[A-Za-z0-9-]+/g, severity: "high", detail: "Slack token" },
  { rule: "stripe-key", pattern: /(?:sk|pk)_(?:live|test)_[A-Za-z0-9]{20,}/g, severity: "critical", detail: "Stripe API key" },
];

// Shannon entropy of a string.
function entropy(str) {
  const freq = new Map();
  for (const ch of str) freq.set(ch, (freq.get(ch) || 0) + 1);
  let e = 0;
  for (const count of freq.values()) { const p = count / str.length; e -= p * Math.log2(p); }
  return e;
}

export async function scanSecrets(files) {
  const findings = [];
  for (const { abs, rel, content } of files) {
    const text = content || await fs.readFile(abs, "utf8").catch(() => "");
    if (!text) continue;
    const lines = text.split("\n");
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      for (const rule of SECRET_PATTERNS) {
        rule.pattern.lastIndex = 0;
        let m;
        while ((m = rule.pattern.exec(line))) {
          findings.push(createFinding({
            rule: rule.rule, severity: rule.severity, confidence: "likely",
            source: "built-in:secrets", category: "secrets",
            file: rel || abs, line: i + 1,
            snippet: line.slice(Math.max(0, m.index - 10), m.index + m[0].length + 10),
            detail: rule.detail, fix: "Move to an environment variable or secret manager.",
          }));
        }
      }
      // High-entropy strings that look like base64 secrets
      const envMatch = line.match(/^\s*(?:export\s+)?([A-Z_]+)\s*=\s*["']?([^"'\s]+)/);
      if (envMatch && envMatch[2].length >= 16 && entropy(envMatch[2]) > 4.5) {
        findings.push(createFinding({
          rule: "high-entropy-value", severity: "medium", confidence: "possible",
          source: "built-in:secrets", category: "secrets",
          file: rel || abs, line: i + 1,
          snippet: `${envMatch[1]}=${envMatch[2].slice(0, 20)}...`,
          detail: `High-entropy value (${entropy(envMatch[2]).toFixed(1)} bits) assigned to ${envMatch[1]}.`,
        }));
      }
    }
  }
  return findings;
}

// ─── Static exploit patterns ────────────────────────────────────────────────────

export const CODE_PATTERNS = [
  { rule: "sql-injection", pattern: /(?:query|execute|exec|raw)\s*\(\s*['"`](?:SELECT|INSERT|UPDATE|DELETE|DROP)\b[^'"]*\$\{/gi, severity: "high", category: "injection", detail: "Template literal in SQL query", fix: "Use parameterized queries." },
  { rule: "sql-concat", pattern: /(?:query|execute)\s*\([^)]*\+\s*(?:req\.|request\.|params|body|query)/gi, severity: "high", category: "injection", detail: "String concatenation in SQL", fix: "Use parameterized queries." },
  { rule: "command-injection", pattern: /(?:exec|execSync|spawn|spawnSync)\s*\([^)]*\$\{/g, severity: "critical", category: "injection", detail: "Template literal in shell command", fix: "Use an argument array instead of shell interpolation." },
  { rule: "command-injection-concat", pattern: /(?:exec|execSync)\s*\([^)]*\+\s*(?:req|input|param|arg|user)/gi, severity: "critical", category: "injection", detail: "User input concatenated into a shell command", fix: "Use spawn() with an argument array." },
  { rule: "eval-usage", pattern: /\beval\s*\(/g, severity: "high", category: "injection", detail: "eval() can execute arbitrary code", fix: "Replace with a safe parser or AST-based evaluation." },
  { rule: "path-traversal", pattern: /(?:readFile|createReadStream|access|stat|open)\s*\([^)]*(?:req\.|request\.|params|body|query)/gi, severity: "high", category: "injection", detail: "User input in a filesystem path", fix: "Validate and canonicalize the path; reject ../ sequences." },
  { rule: "ssrf", pattern: /(?:fetch|axios|request|got|http\.get)\s*\([^)]*(?:req\.|request\.|params|body|query)/gi, severity: "high", category: "injection", detail: "User-controlled URL in an outbound request", fix: "Allowlist permitted hosts." },
  { rule: "xss-innerhtml", pattern: /\.innerHTML\s*=\s*(?!['"`]<)/g, severity: "medium", category: "injection", detail: "Dynamic innerHTML assignment", fix: "Use textContent or a sanitizer." },
  { rule: "weak-crypto-md5", pattern: /createHash\s*\(\s*['"]md5['"]\)/gi, severity: "medium", category: "crypto", detail: "MD5 is cryptographically broken", fix: "Use SHA-256 or better." },
  { rule: "weak-crypto-sha1", pattern: /createHash\s*\(\s*['"]sha1['"]\)/gi, severity: "low", category: "crypto", detail: "SHA-1 is deprecated for security use", fix: "Use SHA-256." },
  { rule: "weak-random", pattern: /Math\.random\s*\(\)/g, severity: "medium", category: "crypto", detail: "Math.random() is not cryptographically secure", fix: "Use crypto.randomBytes() or crypto.getRandomValues()." },
  { rule: "cors-wildcard", pattern: /['"]Access-Control-Allow-Origin['"]\s*[,:]\s*['"]\*/g, severity: "medium", category: "config", detail: "CORS allows any origin", fix: "Restrict to known origins." },
  { rule: "debug-enabled", pattern: /(?:DEBUG|NODE_ENV)\s*[:=]\s*['"](?:true|development)['"]/gi, severity: "low", category: "config", detail: "Debug or development mode flag", fix: "Ensure production builds disable debug." },
  // The handler argument is matched with a word boundary on purpose: without it, a route guarded by
  // a middleware whose name merely begins with those letters — requireAdmin, ctxLogger — was read as
  // the handler itself and the route was accused of having no guard at all. The range caught that.
  { rule: "no-auth-middleware", pattern: /app\.(?:post|put|patch|delete)\s*\(\s*['"][^'"]+['"]\s*,\s*(?:async\s*)?(?:function\s*)?\(?\s*(?:req|request|ctx|c)\b/gi, severity: "info", category: "authz", detail: "Write route without visible auth middleware", fix: "Ensure authentication and authorization are applied." },
  { rule: "deserialization", pattern: /(?:JSON\.parse|unserialize|pickle\.loads|yaml\.load)\s*\([^)]*(?:req|body|input|data)/gi, severity: "medium", category: "injection", detail: "Untrusted data deserialized directly", fix: "Validate schema before deserializing." },
  { rule: "open-redirect", pattern: /(?:redirect|location\.href|res\.redirect)\s*\([^)]*(?:req\.|query|params|body)/gi, severity: "medium", category: "injection", detail: "User-controlled redirect target", fix: "Allowlist redirect destinations or use relative paths." },
];

export async function scanPatterns(files) {
  const findings = [];
  for (const { abs, rel, content } of files) {
    const text = content || await fs.readFile(abs, "utf8").catch(() => "");
    if (!text) continue;
    const lines = text.split("\n");
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      for (const rule of CODE_PATTERNS) {
        rule.pattern.lastIndex = 0;
        if (rule.pattern.test(line)) {
          findings.push(createFinding({
            rule: rule.rule, severity: rule.severity, confidence: "possible",
            source: "built-in:patterns", category: rule.category,
            file: rel || abs, line: i + 1,
            snippet: line.trim().slice(0, 200),
            detail: rule.detail, fix: rule.fix,
          }));
        }
      }
    }
  }
  return findings;
}

// ─── Dependency scanner (npm audit / lockfile CVE) ──────────────────────────────

export async function scanDeps(root, { toolbox } = {}) {
  const findings = [];
  // Try npm audit first if npm is on PATH and package-lock.json exists
  const lockfile = path.join(root, "package-lock.json");
  const hasLock = await fs.stat(lockfile).then(() => true).catch(() => false);
  if (hasLock && toolbox?.has("npm")) {
    const { executeCommand } = await import("../tools/shell.js");
    const result = await executeCommand("npm audit --json 2>/dev/null", { cwd: root, timeoutMs: 30000 });
    if (result.output) {
      try {
        const audit = JSON.parse(result.output);
        const vulns = audit.vulnerabilities || audit.advisories || {};
        for (const [name, info] of Object.entries(vulns)) {
          const sev = info.severity || "medium";
          const mapped = sev === "moderate" ? "medium" : (SEVMAP[sev] || "medium");
          findings.push(createFinding({
            rule: "vulnerable-dep", severity: mapped, confidence: "confirmed",
            source: "npm-audit", category: "deps",
            file: "package-lock.json", target: name,
            title: `${name}: ${info.title || info.via?.[0]?.title || "known vulnerability"}`,
            detail: info.url || info.via?.[0]?.url || "",
            fix: info.fixAvailable ? `Upgrade: ${JSON.stringify(info.fixAvailable)}` : "Check for updates.",
            cve: info.cve ? [info.cve] : (info.via || []).filter((v) => v.cve).map((v) => v.cve),
          }));
        }
      } catch { /* malformed output, fall through to lockfile parse */ }
    }
  }
  // Fallback: parse package.json for known-bad versions (lightweight)
  if (!findings.length) {
    const pkgPath = path.join(root, "package.json");
    const pkgText = await fs.readFile(pkgPath, "utf8").catch(() => "");
    if (pkgText) {
      try {
        const pkg = JSON.parse(pkgText);
        const allDeps = { ...pkg.dependencies, ...pkg.devDependencies };
        for (const [name, version] of Object.entries(allDeps)) {
          // Flag wildcard or very old pinning
          if (version === "*" || version === "latest") {
            findings.push(createFinding({
              rule: "unpinned-dep", severity: "low", confidence: "confirmed",
              source: "built-in:deps", category: "deps",
              file: "package.json", target: name,
              title: `${name} uses "${version}" — unpinned dependency`,
              fix: "Pin to a specific version range.",
            }));
          }
        }
      } catch { /* unparseable package.json */ }
    }
  }
  return findings;
}

const SEVMAP = { critical: "critical", high: "high", moderate: "medium", medium: "medium", low: "low", info: "info" };

// ─── Config scanner ─────────────────────────────────────────────────────────────

export async function scanConfig(files) {
  const findings = [];
  for (const { abs, rel, content } of files) {
    const text = content || await fs.readFile(abs, "utf8").catch(() => "");
    if (!text) continue;
    const name = path.basename(abs).toLowerCase();
    // Dockerfile checks
    if (name === "dockerfile" || name.endsWith(".dockerfile")) {
      if (/^FROM\s+.*:latest/mi.test(text)) {
        findings.push(createFinding({ rule: "docker-latest-tag", severity: "medium", confidence: "confirmed", source: "built-in:config", category: "config", file: rel || abs, detail: "Using :latest tag is non-reproducible", fix: "Pin to a specific image digest." }));
      }
      if (/^USER\s+root/mi.test(text) || !/^USER\s+/mi.test(text)) {
        findings.push(createFinding({ rule: "docker-root", severity: "medium", confidence: "possible", source: "built-in:config", category: "config", file: rel || abs, detail: "Container runs as root", fix: "Add a USER directive with a non-root user." }));
      }
    }
    // .env files committed
    if (name === ".env" || name === ".env.local" || name === ".env.production") {
      findings.push(createFinding({ rule: "env-file-committed", severity: "high", confidence: "confirmed", source: "built-in:config", category: "secrets", file: rel || abs, detail: "Environment file with potential secrets is in the repository", fix: "Add to .gitignore and rotate any secrets." }));
    }
  }
  return findings;
}

export default { scanSecrets, scanPatterns, scanDeps, scanConfig };

// Rules these scanners can raise that are in neither pattern table: one is computed from entropy
// rather than matched, three come from the shape or the name of a config file. The dependency
// rules are listed apart because they need a real lockfile and a real advisory feed, so the range
// declares them out of reach instead of quietly counting them as covered.
export const EXTRA_RULES = ["high-entropy-value", "docker-latest-tag", "docker-root", "env-file-committed"];
export const DEP_RULES = ["vulnerable-dep", "unpinned-dep"];
