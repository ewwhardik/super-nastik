// Dependency supply chain analysis, lockfile parsing, and known CVE auditing.
// Pure Node.js ESM with zero runtime dependencies.

const packageName = (name) => {
  const parts = String(name || "").split("/");
  return String(name || "").startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
};

export const KNOWN_ADVISORIES = [
  {
    name: "lodash",
    vulnerableRanges: ["<4.17.21"],
    cve: "CVE-2019-10744",
    cwe: "CWE-1321",
    cvss: 7.4,
    severity: "high",
    title: "Prototype Pollution in lodash",
    description: "Vulnerable to prototype pollution via defaultsDeep, merge, and setWith functions.",
    fix: "Upgrade to lodash >= 4.17.21",
  },
  {
    name: "axios",
    vulnerableRanges: ["<0.21.2", "<1.6.0"],
    cve: "CVE-2023-45857",
    cwe: "CWE-918",
    cvss: 7.5,
    severity: "high",
    title: "Server-Side Request Forgery in axios",
    description: "CSRF/SSRF via follow-redirects handling when handling cross-domain redirects.",
    fix: "Upgrade to axios >= 1.6.0",
  },
  {
    name: "minimist",
    vulnerableRanges: ["<1.2.6"],
    cve: "CVE-2020-7598",
    cwe: "CWE-1321",
    cvss: 7.5,
    severity: "high",
    title: "Prototype Pollution in minimist",
    description: "Prototype pollution via parse function in constructor properties.",
    fix: "Upgrade to minimist >= 1.2.6",
  },
  {
    name: "node-serialize",
    vulnerableRanges: ["*"],
    cve: "CVE-2017-5941",
    cwe: "CWE-502",
    cvss: 9.8,
    severity: "critical",
    title: "Remote Code Execution via Insecure Deserialization",
    description: "Untrusted object deserialization allows arbitrary code execution via JavaScript IIFE payloads.",
    fix: "Remove node-serialize; replace with JSON.parse or a safe schema validator",
  },
  {
    name: "tar",
    vulnerableRanges: ["<4.4.18", "<6.1.9"],
    cve: "CVE-2021-37701",
    cwe: "CWE-22",
    cvss: 8.6,
    severity: "high",
    title: "Arbitrary File Overwrite via Path Traversal in tar",
    description: "Tar directory traversal allows overwriting arbitrary files during extraction.",
    fix: "Upgrade to tar >= 6.1.9",
  },
  {
    name: "semver",
    vulnerableRanges: ["<5.7.2", "<6.3.1", "<7.5.2"],
    cve: "CVE-2022-25883",
    cwe: "CWE-1333",
    cvss: 7.5,
    severity: "high",
    title: "Regular Expression Denial of Service in semver",
    description: "Inefficient regex evaluation on long version strings causes ReDoS.",
    fix: "Upgrade to semver >= 7.5.2",
  },
  {
    name: "ip",
    vulnerableRanges: ["<1.1.9", "<2.0.1"],
    cve: "CVE-2024-29415",
    cwe: "CWE-918",
    cvss: 8.1,
    severity: "high",
    title: "Improper IP Address Validation in ip package",
    description: "isPrivate returns false on certain hexadecimal, octal, or leading-zero representations allowing SSRF bypass.",
    fix: "Upgrade to ip >= 2.0.1",
  },
  {
    name: "event-stream",
    vulnerableRanges: ["3.3.6"],
    cve: "CVE-2018-3721",
    cwe: "CWE-506",
    cvss: 9.8,
    severity: "critical",
    title: "Malicious Supply Chain Payload in event-stream",
    description: "Compromised version contains malicious dependency flatmap-stream targeting cryptocurrency wallets.",
    fix: "Downgrade to 3.3.4 or upgrade to 4.0.1",
  },
];

export const TYPOSQUAT_PATTERNS = [
  { target: "cross-env", variants: ["crossenv", "cross_env"] },
  { target: "express", variants: ["expresss", "expres"] },
  { target: "react", variants: ["reactt", "react-js"] },
  { target: "jsonwebtoken", variants: ["jwt", "json-web-token"] },
  { target: "chalk", variants: ["chalk-color", "chalkjs"] },
];

export function compareSemver(v1, v2) {
  const p1 = (v1 || "").replace(/^[^0-9]+/, "").split(".").map(Number);
  const p2 = (v2 || "").replace(/^[^0-9]+/, "").split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    const num1 = p1[i] || 0;
    const num2 = p2[i] || 0;
    if (num1 > num2) return 1;
    if (num1 < num2) return -1;
  }
  return 0;
}

export function isVersionVulnerable(version, range) {
  if (range === "*") return true;
  if (range.startsWith("<=")) {
    return compareSemver(version, range.slice(2)) <= 0;
  }
  if (range.startsWith("<")) {
    return compareSemver(version, range.slice(1)) < 0;
  }
  if (range.startsWith("==")) {
    return compareSemver(version, range.slice(2)) === 0;
  }
  return false;
}

export function parsePackageLock(jsonText) {
  const packages = [];
  try {
    const data = JSON.parse(jsonText);
    if (data.packages) {
      for (const [key, pkg] of Object.entries(data.packages)) {
        if (!key) continue;
        const name = pkg.name || key.replace(/^node_modules\//, "");
        const version = pkg.version;
        if (name && version) {
          packages.push({ name, version, path: key, dev: Boolean(pkg.dev) });
        }
      }
    } else if (data.dependencies) {
      for (const [name, pkg] of Object.entries(data.dependencies)) {
        packages.push({ name, version: pkg.version, dev: Boolean(pkg.dev) });
      }
    }
  } catch {}
  return packages;
}

export function parseRequirementsTxt(text) {
  const packages = [];
  const lines = String(text ?? "").replace(/\r\n?/g, "\n").split("\n");
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const match = trimmed.match(/^([a-zA-Z0-9_-]+)(?:([<>=!~]+)([^;\s]+))?/);
    if (match) {
      packages.push({
        name: match[1],
        version: match[3] || "latest",
        specifier: match[2] || "",
      });
    }
  }
  return packages;
}

export function parseCargoLock(text) {
  const packages = [];
  const lines = String(text ?? "").replace(/\r\n?/g, "\n").split("\n");
  let curName = "";
  let curVer = "";
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed === "[[package]]") {
      if (curName && curVer) packages.push({ name: curName, version: curVer });
      curName = "";
      curVer = "";
      continue;
    }
    const nameMatch = trimmed.match(/^name\s*=\s*"([^"]+)"/);
    if (nameMatch) curName = nameMatch[1];
    const verMatch = trimmed.match(/^version\s*=\s*"([^"]+)"/);
    if (verMatch) curVer = verMatch[1];
  }
  if (curName && curVer) packages.push({ name: curName, version: curVer });
  return packages;
}

export function dependencyUsage(files = [], packageNames = []) {
  const wanted = new Set(packageNames.map(packageName));
  const used = new Map([...wanted].map((name) => [name, []]));
  for (const file of Array.isArray(files) ? files : []) {
    const text = String(file?.content || "");
    for (const name of wanted) {
      const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const pattern = new RegExp(`(?:import[^"']*from\\s*["']${escaped}(?:/[^"']*)?["']|require\\(\\s*["']${escaped}(?:/[^"']*)?["']\\s*\\))`);
      if (pattern.test(text)) used.get(name).push(file.rel);
    }
  }
  return used;
}

export function annotateDependencyReachability(findings = [], files = []) {
  const names = findings.map((finding) => finding.target).filter(Boolean);
  const used = dependencyUsage(files, names);
  return findings.map((finding) => {
    const name = packageName(finding.target);
    const filesUsing = used.get(name) || [];
    return {
      ...finding,
      evidence: [...new Set([...(finding.evidence || []), filesUsing.length ? `imported by: ${filesUsing.slice(0, 6).join(", ")}` : "not directly imported by indexed source"])].slice(0, 12),
      justification: filesUsing.length ? `The package is directly imported by ${filesUsing.length} project file${filesUsing.length === 1 ? "" : "s"}.` : "The advisory is present, but no direct import was observed in indexed source.",
      reachability: filesUsing.length ? "direct" : "unobserved",
    };
  });
}

export async function auditDependencies({ lockfiles = [], sourceFiles = [] } = {}) {
  const allPackages = [];
  for (const file of lockfiles) {
    const content = file.content || "";
    if (file.name.endsWith("package-lock.json")) {
      allPackages.push(...parsePackageLock(content));
    } else if (file.name.endsWith("requirements.txt")) {
      allPackages.push(...parseRequirementsTxt(content));
    } else if (file.name.endsWith("Cargo.lock")) {
      allPackages.push(...parseCargoLock(content));
    }
  }

  const pkgNames = allPackages.map((p) => p.name);
  const usageMap = dependencyUsage(sourceFiles, pkgNames);

  const findings = [];
  const typosquatRisks = [];

  for (const pkg of allPackages) {
    const advisories = KNOWN_ADVISORIES.filter((a) => a.name.toLowerCase() === pkg.name.toLowerCase());
    for (const adv of advisories) {
      const isVuln = adv.vulnerableRanges.some((r) => isVersionVulnerable(pkg.version, r));
      if (isVuln) {
        const importers = usageMap.get(pkg.name) || [];
        findings.push({
          package: pkg.name,
          version: pkg.version,
          cve: adv.cve,
          cwe: adv.cwe,
          cvss: adv.cvss,
          severity: adv.severity,
          title: adv.title,
          description: adv.description,
          fix: adv.fix,
          reachability: importers.length > 0 ? "direct" : "transitive_uncalled",
          importers,
        });
      }
    }

    for (const typo of TYPOSQUAT_PATTERNS) {
      if (typo.variants.includes(pkg.name.toLowerCase())) {
        typosquatRisks.push({
          package: pkg.name,
          intendedTarget: typo.target,
          severity: "high",
          title: `Potential Typosquatting: ${pkg.name}`,
          description: `Package name "${pkg.name}" closely resembles popular package "${typo.target}". Verify origin.`,
        });
      }
    }
  }

  return {
    totalDependencies: allPackages.length,
    vulnerabilities: findings,
    typosquats: typosquatRisks,
  };
}

export function renderDependencyReport(auditResult) {
  const { totalDependencies, vulnerabilities, typosquats } = auditResult;
  const lines = [
    `Dependency Supply Chain Audit: ${totalDependencies} package(s) scanned`,
    `Vulnerabilities: ${vulnerabilities.length} | Typosquatting Risks: ${typosquats.length}`,
    "",
  ];

  if (!vulnerabilities.length && !typosquats.length) {
    lines.push("  [✓] Zero known high-risk supply-chain advisories detected in lockfiles.");
    return lines.join("\n");
  }

  if (vulnerabilities.length > 0) {
    lines.push("Known Vulnerabilities:");
    for (const v of vulnerabilities) {
      const reachTag = v.reachability === "direct" ? "[DIRECT USE]" : "[TRANSITIVE]";
      lines.push(`  [!] ${v.severity.toUpperCase()} (${v.cvss}): ${v.package}@${v.version} — ${v.title} ${reachTag}`);
      lines.push(`      Advisory: ${v.cve} (${v.cwe})`);
      lines.push(`      Impact: ${v.description}`);
      if (v.importers.length > 0) {
        lines.push(`      Imported by: ${v.importers.slice(0, 4).join(", ")}`);
      }
      lines.push(`      Fix: ${v.fix}`);
      lines.push("");
    }
  }

  if (typosquats.length > 0) {
    lines.push("Typosquatting & Suspicious Packages:");
    for (const t of typosquats) {
      lines.push(`  [!] HIGH: ${t.package} (likely typo of ${t.intendedTarget})`);
      lines.push(`      Description: ${t.description}`);
      lines.push("");
    }
  }

  return lines.join("\n");
}

export default {
  dependencyUsage,
  annotateDependencyReachability,
  parsePackageLock,
  parseRequirementsTxt,
  parseCargoLock,
  auditDependencies,
  renderDependencyReport,
  KNOWN_ADVISORIES,
};