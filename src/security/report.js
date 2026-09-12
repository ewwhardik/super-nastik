// Turning an audit into something a person can act on: a coloured terminal report
// and a plain Markdown file they can paste into an issue.
import { t, glyph } from "../theme.js";
import { SEVERITY, scoreFor } from "./findings.js";

const SEV_COLOR = {
  critical: (s) => t.err(t.bold(s)),
  high: (s) => t.err(s),
  medium: (s) => t.warn(s),
  low: (s) => t.muted(s),
  info: (s) => t.faint(s),
};

const CONF_MARK = {
  confirmed: glyph.check,
  likely: glyph.bullet,
  possible: "?",
  unverified: glyph.dot,
  rejected: glyph.cross,
};

export function severityTag(severity) {
  const label = String(severity).toUpperCase().padEnd(8);
  return (SEV_COLOR[severity] || t.muted)(label);
}

export function whereOf(finding) {
  if (finding.file) return finding.line ? `${finding.file}:${finding.line}` : finding.file;
  return finding.target || "project";
}

// The word carries the judgement, the number carries how sure the judgement is. Printing both
// costs eight characters and stops "possible" from reading as a coin toss when it is a 60.
export function confidenceTag(finding) {
  const score = Number.isFinite(finding?.score) ? finding.score : scoreFor(finding?.confidence);
  return `${finding?.confidence || "unverified"} ${score}`;
}

// The terminal view. Returns lines so the caller decides where they go.
export function renderReport(report, { limit = 100, maxFindings = 40 } = {}) {
  const lines = [];
  const counts = report.counts;
  const bar = SEVERITY.filter((name) => counts[name])
    .map((name) => (SEV_COLOR[name] || t.muted)(`${counts[name]} ${name}`))
    .join(t.faint(`  ${glyph.dot}  `));
  lines.push(`  ${t.bold(t.text("Result"))}  ${bar || t.ok("nothing to report")}`);
  if (counts.rejected) lines.push(`  ${t.faint(`${counts.rejected} rejected on a second look, so they are not counted above`)}`);
  lines.push("");

  lines.push(`  ${t.bold(t.text("What it did"))}`);
  for (const step of report.steps) {
    lines.push(`    ${t.accent(glyph.bullet)} ${t.text(step.action.padEnd(17))} ${t.muted(step.detail || "")}`);
  }
  if (report.adaptations.length) {
    lines.push("");
    lines.push(`  ${t.bold(t.text("Where it changed course"))}`);
    for (const note of report.adaptations) lines.push(`    ${t.warn(glyph.warn)} ${t.muted(note)}`);
  }

  const findings = report.findings.slice(0, maxFindings);
  const groups = report.groups || [];
  if (groups.length) {
    lines.push("");
    lines.push(`  ${t.bold(t.text("Root causes"))} ${t.faint("— fix one, resolve many")}`);
    for (const group of groups) {
      lines.push(`    ${severityTag(group.severity)} ${t.text(clip(group.label, limit - 34))} ${t.faint(`${group.count} findings`)}`);
      if (group.fix) lines.push(`             ${t.ok("fix")} ${t.muted(clip(group.fix, limit - 20))}`);
      if (group.files.length) lines.push(`             ${t.faint(clip(group.files.join(", "), limit - 16))}`);
    }
  }
  if (findings.length) {
    lines.push("");
    lines.push(`  ${t.bold(t.text("Findings"))}`);
    for (const line of reviewBanner(report.review, limit)) lines.push(line);
    for (const finding of findings) {
      const mark = CONF_MARK[finding.confidence] || glyph.dot;
      lines.push(`    ${severityTag(finding.severity)} ${t.faint(mark)} ${t.text(clip(finding.title, limit - 30))} ${t.faint(confidenceTag(finding))}`);
      lines.push(`             ${t.faint(whereOf(finding))}  ${t.faint(`${finding.source} ${glyph.dot} ${finding.id}`)}`);
      if (finding.justification) lines.push(`             ${t.faint(`because ${clip(finding.justification, limit - 26)}`)}`);
      if (finding.dataflow?.confidence) lines.push(`             ${t.faint(`dataflow: ${finding.dataflow.confidence}, ${finding.dataflow.nodes?.length || 0} nodes`)}`);
      // The distinction this report exists to keep. `analysis` is what a model said after being
      // shown the real lines, and it is printed with the name of the model and the lines it read.
      // `detail` and `fix` are the rule's stock wording, written about nobody's code, so when they
      // are all there is they are printed as a quotation of the rule rather than as a conclusion.
      const said = finding.analysis;
      if (said) {
        if (said.why) lines.push(`             ${t.text(clip(said.why, limit - 16))}`);
        if (said.input) lines.push(`             ${t.warn("input")} ${t.muted(clip(said.input, limit - 22))}`);
        if (said.impact) lines.push(`             ${t.muted(clip(said.impact, limit - 16))}`);
        if (said.fix) lines.push(`             ${t.ok("fix")} ${t.muted(clip(said.fix, limit - 20))}`);
        lines.push(`             ${t.faint(`read by ${said.by}${said.window ? ` over ${said.window}` : ""}`)}`);
      } else {
        if (finding.detail) lines.push(`             ${t.muted(`the rule says: ${clip(finding.detail, limit - 32)}`)}`);
        if (finding.fix) lines.push(`             ${t.faint(`the rule's stock fix: ${clip(finding.fix, limit - 38)}`)}`);
      }
      const last = finding.history?.[finding.history.length - 1];
      if (last) lines.push(`             ${t.faint(`verdict: ${clip(last, limit - 26)}`)}`);
    }
    if (report.findings.length > findings.length) {
      lines.push(`    ${t.faint(`... and ${report.findings.length - findings.length} more in the saved report`)}`);
    }
  }

  lines.push("");
  const missing = report.tools.missing.length ? report.tools.missing.join(", ") : "none";
  const present = report.tools.present.length ? report.tools.present.join(", ") : "none, so the built-in scanners did the work";
  lines.push(`  ${t.faint(`scanners used: ${present}`)}`);
  lines.push(`  ${t.faint(`not installed: ${missing}`)}`);
  if (report.errors.length) {
    lines.push(`  ${t.faint(`${report.errors.length} probe${report.errors.length === 1 ? "" : "s"} failed and were worked around`)}`);
  }
  return lines;
}

function clip(text, max) {
  const value = String(text || "").replace(/\s+/g, " ").trim();
  const room = Math.max(20, max);
  return value.length <= room ? value : `${value.slice(0, room - 1)}…`;
}

// Said once, above the first finding, rather than left for the reader to infer. A report whose
// findings were never read by anything has to say so in the same breath as it lists them,
// because a list of pattern matches formatted like a list of conclusions is the failure mode.
export function reviewBanner(review, limit = 100) {
  const out = [];
  if (review?.ran) {
    out.push(`    ${t.ok(glyph.check)} ${t.muted(clip(review.note, limit - 8))}`);
    if (review.errors?.length) out.push(`    ${t.warn(glyph.warn)} ${t.faint(clip(review.errors[0], limit - 8))}`);
    return out;
  }
  out.push(`    ${t.warn(glyph.warn)} ${t.muted(clip("No model read this code, so nothing below is an analysis of your file.", limit - 8))}`);
  out.push(`    ${t.faint(clip("Each entry is a pattern match and its wording belongs to the rule. Add --review to have the model read every one.", limit - 8))}`);
  return out;
}

// The file version. No colour, no cleverness, safe to paste anywhere.
export function markdownReport(report, { title = "Security audit", target = "" } = {}) {
  const out = [];
  out.push(`# ${title}`, "");
  out.push(`Run on ${new Date().toISOString()} by Super Nastik.`, "");
  out.push(`- Files inspected: ${report.files}`);
  out.push(`- HTTP routes found: ${report.routes}`);
  if (target) out.push(`- Live target: ${target}`);
  if (report.scope.length) out.push(`- Authorized scope: ${report.scope.join(", ")}`);
  out.push(`- Scanners present: ${report.tools.present.join(", ") || "none (built-in scanners only)"}`);
  out.push(`- Result: ${report.headline}`, "");

  // How much of this document is a reading of the code, stated before any of it is read. The
  // difference between "a model looked at these lines" and "a regular expression matched" decides
  // how much weight every heading below can carry, so it goes above them.
  out.push("## How this was checked", "");
  if (report.review?.ran) {
    out.push(`${report.review.note}`, "");
    out.push("Where a finding has a **Read by** line, the sentences above it are that model's, about these lines.");
    out.push("Where it does not, the finding is a pattern match and the wording shown is the rule's own.", "");
    for (const problem of report.review.errors || []) out.push(`- Not reviewed: ${problem}`);
    if (report.review.errors?.length) out.push("");
  } else {
    out.push("No model read this code. Every finding below is a pattern match, and the wording quoted with it");
    out.push("belongs to the rule that fired, not to an analysis of this file. Re-run with `--review` to have the");
    out.push("model read each flagged line and write the analysis itself.", "");
  }

  out.push("## What it did", "");
  for (const step of report.steps) out.push(`1. **${step.action}** — ${step.detail || "no detail"}`);
  out.push("");

  if (report.adaptations.length) {
    out.push("## Where it changed course", "");
    for (const note of report.adaptations) out.push(`- ${note}`);
    out.push("");
  }

  const groups = report.groups || [];
  if (groups.length) {
    out.push("## Root causes", "", "Each of these is one cause behind several findings. Fixing the cause resolves them together.", "");
    for (const group of groups) {
      out.push(`### ${group.label} (${group.severity}, ${group.count} findings)`, "");
      if (group.fix) out.push(`- Fix: ${group.fix}`);
      if (group.files.length) out.push(`- Affects: ${group.files.map((f) => `\`${f}\``).join(", ")}`);
      out.push(`- Findings: ${group.ids.map((id) => `\`${id}\``).join(", ")}`);
      out.push("");
    }
  }

  for (const severity of SEVERITY) {
    const group = report.findings.filter((f) => f.severity === severity);
    if (!group.length) continue;
    out.push(`## ${severity[0].toUpperCase()}${severity.slice(1)} (${group.length})`, "");
    for (const finding of group) {
      out.push(`### ${finding.title}`, "");
      out.push(`- Where: \`${whereOf(finding)}\``);
      out.push(`- Rule: \`${finding.rule}\` (${finding.source}, id \`${finding.id}\`)`);
      out.push(`- Confidence: ${finding.confidence} (${Number.isFinite(finding.score) ? finding.score : scoreFor(finding.confidence)} of 100)`);
      if (finding.justification) out.push(`- Why that confidence: ${finding.justification}`);
      if (finding.rootCause) out.push(`- Root cause: \`${finding.rootCause}\``);
      if (finding.dataflow?.confidence) out.push(`- Dataflow confidence: ${finding.dataflow.confidence} (${finding.dataflow.nodes?.length || 0} nodes)`);
      if (finding.cve.length) out.push(`- CVE: ${finding.cve.join(", ")}`);
      const said = finding.analysis;
      if (said) {
        if (said.why) out.push(`- What this code does: ${said.why}`);
        if (said.input) out.push(`- Untrusted value: \`${said.input}\``);
        if (said.impact) out.push(`- Impact: ${said.impact}`);
        if (said.fix) out.push(`- Fix: ${said.fix}`);
        out.push(`- Read by: ${said.by}${said.window ? `, shown \`${said.window}\`` : ""}${said.verdict ? `, verdict *${said.verdict}*` : ""}`);
      } else {
        if (finding.detail) out.push(`- The rule says: ${finding.detail}`);
        if (finding.fix) out.push(`- The rule's stock fix: ${finding.fix}`);
        out.push("- Read by: nothing. This is a pattern match, and the two lines above are the rule's wording.");
      }
      if (finding.reference) out.push(`- Reference: ${finding.reference}`);
      if (finding.snippet) out.push("", "```", finding.snippet, "```");
      if (finding.history?.length) out.push("", `Verification: ${finding.history.join(" then ")}`);
      out.push("");
    }
  }

  if (report.errors.length) {
    out.push("## Probes that failed", "");
    for (const err of report.errors) out.push(`- \`${err.probe}\`: ${err.message}`);
    out.push("");
  }
  out.push("---", "");
  out.push("Findings marked *possible* or *unverified* were not confirmed by anything that ran. Findings with no");
  out.push("**Read by** line were never read at all. Open the file before acting on either.", "");
  return out.join("\n");
}

export default { renderReport, markdownReport, severityTag, whereOf, confidenceTag, reviewBanner };
