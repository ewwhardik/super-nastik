// Root-cause grouping. A scanner reports symptoms: this file that opens a request-controlled
// path, that file that builds the same query by hand, the nine advisories that all point at one
// outdated package. A person does not fix symptoms one at a time — they fix the cause and watch
// the symptoms fall away together. So findings that share an origin are clustered under one
// cause with one consolidated fix, and the report can say "fix this one thing and eight findings
// go with it" instead of listing eight things to chase.

import { SEVERITY, severityRank, scoreFor } from "./findings.js";

// A small deterministic hash, so the same secret value clusters to the same key across files.
function hash(text) {
  let h = 5381;
  const s = String(text || "");
  for (let i = 0; i < s.length; i += 1) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0;
  return h.toString(36).padStart(6, "0").slice(0, 8);
}

// Strip the scanner prefix (semgrep:, built-in:…) and any trailing instance number, so
// `semgrep:js.sql-injection` and `sql-injection-2` fold onto the same base rule.
function ruleBase(rule) {
  return String(rule || "unknown")
    .replace(/^[a-z][a-z0-9-]*:/i, "")
    .replace(/^[a-z0-9_.]*\./, "")
    .replace(/[-_]?\d+$/, "")
    .toLowerCase() || "unknown";
}

// The word a person uses for why a whole class of finding exists.
const CATEGORY_CAUSE = {
  injection: "Unsanitized input reaches a sensitive sink",
  crypto: "A weak cryptographic choice is used",
  config: "An insecure configuration is committed",
  authz: "A route is missing an authorization check",
  secrets: "A secret is hard-coded in the source",
  deps: "A vulnerable dependency is installed",
  recon: "A surface is exposed to the network",
  headers: "A response is missing a security header",
  tls: "The TLS configuration is weak",
  code: "A risky code pattern is repeated",
};

// The one cause behind one finding: a stable key to cluster on, a human label, and the fix that
// resolves the cause rather than the single symptom. Deterministic, so a run reproduces exactly.
export function rootCauseOf(finding = {}) {
  const category = String(finding.category || "code");
  const base = ruleBase(finding.rule);

  if (category === "deps") {
    const pkg = String(finding.target || base || "a dependency");
    return {
      key: `dep:${pkg.toLowerCase()}`,
      label: `Vulnerable dependency: ${pkg}`,
      fix: finding.fix || `Upgrade ${pkg} to a version that carries the fix, then re-run the audit.`,
    };
  }
  if (category === "secrets") {
    // The same literal secret in two files is one leak, not two. Cluster on the value when we
    // have it; fall back to the rule so at least "the same kind of secret" groups together.
    const sig = finding.snippet ? hash(String(finding.snippet).replace(/["'\s]/g, "")) : base;
    return {
      key: `secret:${sig}`,
      label: "Hard-coded secret in the source",
      fix: finding.fix || "Rotate the credential, remove it from the code and history, and load it from the environment.",
    };
  }
  // Everything else is a repeated code weakness: the cause is the rule, and fixing every place
  // it fires is one campaign. Category keeps two unrelated rules from colliding on a shared word.
  const phrase = CATEGORY_CAUSE[category] || CATEGORY_CAUSE.code;
  return {
    key: `${category}:${base}`,
    label: `${phrase} (${base})`,
    fix: finding.fix || "",
  };
}

// Cluster findings by their cause. Each group carries the worst severity and the surest score
// among its members (that is what it should sort by), a count, the member ids, and a single fix:
// the most common non-empty fix its members named, so the advice is the one the scanners agreed on.
export function groupFindings(findings = []) {
  const groups = new Map();
  for (const finding of findings) {
    const cause = rootCauseOf(finding);
    if (!groups.has(cause.key)) {
      groups.set(cause.key, { key: cause.key, label: cause.label, fixes: new Map(), findings: [] });
    }
    const group = groups.get(cause.key);
    group.findings.push(finding);
    const fix = String(cause.fix || finding.fix || "").trim();
    if (fix) group.fixes.set(fix, (group.fixes.get(fix) || 0) + 1);
  }

  const out = [];
  for (const group of groups.values()) {
    let severity = "info";
    let score = 0;
    for (const f of group.findings) {
      if (severityRank(f.severity) < severityRank(severity)) severity = f.severity;
      const s = Number.isFinite(f.score) ? f.score : scoreFor(f.confidence);
      if (s > score) score = s;
    }
    const fix = [...group.fixes.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || "";
    out.push({
      key: group.key,
      label: group.label,
      severity,
      score,
      count: group.findings.length,
      fix,
      ids: group.findings.map((f) => f.id),
      files: [...new Set(group.findings.map((f) => f.file || f.target).filter(Boolean))],
      findings: group.findings,
    });
  }

  // Worst first; within a severity, the biggest clusters first, because those buy the most.
  out.sort((a, b) => severityRank(a.severity) - severityRank(b.severity)
    || b.count - a.count
    || b.score - a.score
    || String(a.label).localeCompare(String(b.label)));
  return out;
}

// Stamp each finding that shares a cause with at least one other with the cause's label, so the
// per-finding view shows what it belongs to. Singletons are left alone: a cause with one symptom
// is just that finding, and labelling it would be noise. Returns the groups for the report.
export function annotateRootCauses(findings = []) {
  const groups = groupFindings(findings);
  for (const group of groups) {
    if (group.count < 2) continue;
    for (const finding of group.findings) finding.rootCause = group.label;
  }
  return groups;
}

// The groups worth calling out: only the ones that consolidate more than one finding. A report
// with none of these just lists its findings as before.
export function sharedCauses(findings = []) {
  return annotateRootCauses(findings).filter((group) => group.count >= 2);
}

export default { rootCauseOf, groupFindings, annotateRootCauses, sharedCauses, SEVERITY };
