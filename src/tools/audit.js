// The audit tool group: what makes the model cyber-active. It does not ask the model
// to remember every CVE; it runs a real pipeline and hands back structured evidence.
import path from "node:path";
import fs from "node:fs/promises";
import { AuditController, enrichVerdict } from "../security/orchestrator.js";
import { markdownReport } from "../security/report.js";
import { SEVERITY, CONFIDENCE, severityRank } from "../security/findings.js";
import { PROBES, probeToolbox } from "../security/toolbox.js";
import { planFuzz, CLASSES } from "../security/fuzz.js";
import { remediate } from "../security/remediate.js";
import { runRange, runDrill, renderRange, renderDrill, RANGE_SIZE } from "../security/range.js";
import { threatProfile, prioritizeFindings, THREAT_PROFILES, analyzeStrideThreats, renderStrideThreatModel, synthesizeAttackGraph, renderAttackGraph } from "../security/threatmodel.js";
import { traceProjectDataflow, renderTaintGraph } from "../security/dataflow.js";
import { synthesizePoc, renderPoc } from "../security/poc.js";
import { auditHardening, renderHardeningReport } from "../security/harden.js";
import { classifyFinding } from "../security/cvss.js";
import { loadBaseline, saveBaseline, compareSnapshots } from "../security/regression.js";
import { auditDependencies, renderDependencyReport } from "../security/dependency.js";
import { evaluateCompliance, renderComplianceScorecard } from "../security/compliance.js";
import { runAutonomousSocInvestigation } from "../security/soc.js";
import { runAutonomousIamMitigation } from "../security/iam.js";

// The last audit in this session, so follow-up tools can query it without re-scanning.
let session = { report: null, controller: null, at: 0, target: "" };

export function lastAudit() { return session; }
export function resetAudit() { session = { report: null, controller: null, at: 0, target: "" }; }

function normalizeTarget(input) {
  const raw = String(input || "").trim();
  if (!raw) return "";
  const withScheme = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
  try { return new URL(withScheme).hostname; } catch { return ""; }
}

// Whether the flagged lines will actually be read. Unset means decide from the mode, because in
// hack mode a report of pattern matches is not what the user asked for; an explicit false is the
// caller saying it wants the cheap pass and knows what that costs in honesty.
function wantsReview(args, ctx) {
  if (typeof ctx?.consult !== "function") return false;
  if (args?.review === undefined || args?.review === null) return ctx?.config?.mode === "hack";
  return Boolean(args.review);
}

export const securityAudit = {
  name: "security_audit",
  title: "Audit",
  group: "audit",
  risk: "exec",
  description: "Run a full agentic security audit of the attached folders. It maps the codebase, then picks its next step from a toolbox of probes based on what it has already found: dependency advisories, secret scanning, static exploit patterns, configuration review and authorization gaps. External scanners (semgrep, gitleaks, trivy, nuclei, npm audit) are used when they are installed on this machine and built-in Node scanners cover the gaps when they are not. Pass target only when the user has explicitly authorized probing that host; without it the audit never touches the network except to look up dependency advisories. What comes back is a list of leads, each with a severity, a file and a line: the wording attached to a lead belongs to the rule that matched it and is not analysis of this code. Set review to have the real lines read and judged before the list is returned, and call security_findings afterwards to filter or re-read them.",
  parameters: {
    type: "object",
    properties: {
      target: { type: "string", description: "Hostname or URL to probe live. Only pass this when the user has typed an explicit authorization for that host." },
      deep: { type: "boolean", description: "Spend a larger step budget, walk every file rather than the first few thousand, and widen the code window around each lead" },
      review: { type: "boolean", description: "Read the real lines around every lead and judge each one before returning: false positives come back rejected, reachable ones come back with the untrusted expression named, and anything else visible in those lines is reported too. Costs one model call per file and is on by default in hack mode." },
      threat_model: { type: "string", enum: ["api", "web", "cli", "worker", "container", "general"], description: "Prioritize risks for the system being audited without hiding lower-priority findings." },
      min_severity: { type: "string", enum: SEVERITY, description: "Lowest severity to include in the returned list (default low)" },
      save_report: { type: "string", description: "Path for a Markdown report, relative to the attached folder" },
      baseline: { type: "string", enum: ["compare", "save"], description: "Compare with or explicitly replace the safe security baseline." },
    },
  },
  summarize: (args) => (args?.target ? `codebase and ${args.target}` : "codebase"),
  async preview(args, ctx) {
    const target = normalizeTarget(args?.target);
    const box = await probeToolbox();
    const deep = Boolean(args?.deep);
    const review = wantsReview(args, ctx);
    const lines = [
      `Audit the attached folders${target ? ` and probe ${target} over the network` : " (no network probing)"}.`,
      `Step budget: ${deep ? 40 : 20}${deep ? ", every file walked, a wider window around each lead" : ""}.`,
      `Scanners on this machine: ${box.present.join(", ") || "none, so the built-in scanners will run"}.`,
      review
        ? "Every lead will be handed back to the model with the real lines around it, one call per file."
        : "No model will read the flagged lines, so the result is pattern matches only. Pass review to change that.",
    ];
    if (target) lines.push(`Only ${target} and its subdomains will be contacted. Confirm the user owns it.`);
    return lines.join("\n");
  },
  async run(args, ctx) {
    const target = normalizeTarget(args?.target);
    if (args?.target && !target) {
      const message = `"${args.target}" is not a hostname or URL I can parse. Ask the user for the exact host.`;
      return { ok: false, summary: "bad target", output: message, error: message };
    }

    const decision = await ctx.approve({
      kind: "exec",
      key: target ? "audit-live" : "audit",
      readOnly: !target,
      title: target ? `Audit the code and probe ${target}` : "Audit the attached folders",
      detail: await this.preview(args, ctx),
    });
    if (decision === "deny") {
      const message = "The user declined the audit. Do not run it again; ask what they would rather look at.";
      return { ok: false, summary: "denied", output: message, error: message };
    }

    const review = wantsReview(args, ctx);
    const controller = new AuditController({
      workspace: ctx.ws,
      config: ctx.config,
      // The security code never sees a provider or an agent, only a function that answers a
      // question. A caller with no model omits it and gets a report that says so on its first line.
      ask: review ? ({ system, user, signal }) => ctx.consult({ system, user, signal }) : null,
      model: review ? String(ctx.config?.model || "") : "",
    });
    const onAbort = () => controller.abort();
    ctx.signal?.addEventListener?.("abort", onAbort, { once: true });
    try {
      await controller.run({ target: target || null, deep: Boolean(args?.deep), review });
    } finally {
      ctx.signal?.removeEventListener?.("abort", onAbort);
    }

    const minSeverity = SEVERITY.includes(args?.min_severity) ? args.min_severity : "low";
    const profile = threatProfile(args?.threat_model);
    const report = controller.report({ minSeverity, maxFindings: 60 });
    report.threatModel = profile;
    report.findings = prioritizeFindings(report.findings, profile);
    const baseline = await loadBaseline(ctx.ws);
    report.baseline = compareSnapshots(baseline.findings, report.findings);
    if (args?.baseline === "save") {
      const savedBaseline = await saveBaseline(ctx.ws, report.findings);
      report.baseline.savedAt = savedBaseline.updatedAt;
    }
    session = { report, controller, at: Date.now(), target };

    let saved = "";
    if (args?.save_report) {
      const resolved = ctx.ws.resolve(args.save_report);
      if (resolved.ok) {
        const text = markdownReport(controller.report({ minSeverity: "info", maxFindings: 500 }), { target });
        await ctx.ws.writeFile(resolved.abs, text).catch(() => null);
        saved = resolved.rel || path.basename(resolved.abs);
      }
    }

    return {
      ok: true,
      summary: report.headline,
      output: textFor(report, { saved, target }),
      data: { counts: report.counts, findings: report.findings.length, steps: report.steps.length, threatModel: profile.name, saved },
    };
  },
};

// What the model reads back. Dense on purpose: file, line, rule, confidence, fix. The one thing it
// must never do is blur the two voices in a finding. A rule's `detail` and `fix` were written years
// ago about nobody's code; a model that reads them here and repeats them to the user has reported a
// sentence, not a weakness. So every lead is labelled with where its words came from.
function textFor(report, { saved = "", target = "" } = {}) {
  const lines = [];
  lines.push(`Audit finished: ${report.headline}.`);
  lines.push(`Inspected ${report.files} files and ${report.routes} HTTP routes${target ? `, probed ${target}` : ""}.`);
  lines.push(`Scanners used: ${report.tools.present.join(", ") || "built-in only"}.`);
  lines.push("");
  lines.push(...readingNote(report));
  lines.push("");
  lines.push("Steps taken:");
  for (const step of report.steps) lines.push(`  ${step.action}: ${step.detail}`);
  if (report.adaptations.length) {
    lines.push("");
    lines.push("Course changes:");
    for (const note of report.adaptations) lines.push(`  ${note}`);
  }
  if (report.groups?.length) {
    lines.push("");
    lines.push("Root causes (fix one, resolve many):");
    for (const group of report.groups) {
      lines.push(`  [${group.severity}] ${group.label} — ${group.count} findings${group.files.length ? ` in ${group.files.join(", ")}` : ""}`);
      if (group.fix) lines.push(`    fix: ${group.fix}`);
    }
  }
  if (report.findings.length) {
    lines.push("");
    lines.push("Findings:");
    for (const f of report.findings) lines.push(...findingLines(f, "  "));
  } else {
    lines.push("");
    lines.push("No findings at or above the requested severity.");
  }
  if (report.counts.rejected) {
    lines.push("");
    lines.push(`${report.counts.rejected} candidate findings were rejected on a second look and are not listed.`);
  }
  if (saved) lines.push("", `Full report written to ${saved}.`);
  lines.push("", report.review?.ran
    ? "Next: fix the critical and high findings first. Anything still marked possible or unclear was read but could not be settled from those lines alone — follow the value back to where it enters."
    : "Next: nothing here has been read. Open each file at the line given, decide for yourself, and record the verdict with judge_finding. Do not repeat the rule's wording to the user as if it were your analysis of their code.");
  return lines.join("\n");
}

// The first thing the model should learn about a list of findings is who, if anyone, looked at them.
function readingNote(report) {
  const review = report.review;
  if (review?.ran) {
    const out = [`Read by a model: ${review.note}`];
    if (review.errors?.length) out.push(`  a call did not come back cleanly: ${review.errors[0]}`);
    if (review.skipped) out.push(`  ${review.skipped} lead${review.skipped === 1 ? "" : "s"} went unread. Unread is not cleared.`);
    return out;
  }
  return [
    "Nothing below has been read by a model. Every entry is a pattern match, and the words on it belong to the rule that matched, not to this code.",
    "Do not present those words as your own analysis. Read the file at the line given, or re-run this tool with review set.",
  ];
}

// One finding, with the rule's voice and the model's voice kept apart and each labelled.
function findingLines(f, pad = "  ", { snippet = false } = {}) {
  const where = f.file ? `${f.file}:${f.line}` : f.target || "project";
  const out = [`${pad}[${f.severity}/${f.confidence} ${f.score}] ${f.id} ${f.rule} at ${where}`];
  out.push(`${pad}  ${f.title}`);
  if (f.justification) out.push(`${pad}  confidence: ${f.justification}`);
  if (snippet && f.snippet) out.push(`${pad}  code: ${f.snippet.replace(/\s+/g, " ").slice(0, 160)}`);
  const said = f.analysis;
  if (said) {
    if (said.why) out.push(`${pad}  read: ${said.why}`);
    if (said.input) out.push(`${pad}  untrusted value: ${said.input}`);
    if (said.impact) out.push(`${pad}  impact: ${said.impact}`);
    if (said.fix) out.push(`${pad}  fix: ${said.fix}`);
    out.push(`${pad}  ${said.discovered ? "found by" : "judged by"} ${said.by}${said.window ? ` over ${said.window}` : ""}`);
  } else {
    if (f.detail) out.push(`${pad}  the rule claims: ${f.detail}`);
    if (f.fix) out.push(`${pad}  the rule's stock fix: ${f.fix}`);
    out.push(`${pad}  unread: this is a pattern match. The two lines above are the rule's wording, not analysis of this file.`);
  }
  if (f.cve?.length) out.push(`${pad}  cve: ${f.cve.join(", ")}`);
  const cls = classifyFinding(f);
  if (cls?.cwe?.id) out.push(`${pad}  ${cls.cwe.id}: ${cls.cwe.name} (CVSS: ${cls.cvss.score} ${cls.cvss.severity})`);
  const verdict = f.history?.[f.history.length - 1];
  if (verdict) out.push(`${pad}  verdict: ${verdict}`);
  return out;
}

export const securityFindings = {
  name: "security_findings",
  title: "Findings",
  group: "audit",
  risk: "safe",
  description: "Read the findings from the audit that already ran in this session, filtered by severity, category, confidence or file. Use it instead of running security_audit again when the user asks about a subset of the results, wants the fix for one finding, or asks which files are worst affected. It costs nothing because it reads the audit that is already in memory.",
  parameters: {
    type: "object",
    properties: {
      min_severity: { type: "string", enum: SEVERITY, description: "Lowest severity to include (default info)" },
      category: { type: "string", description: "Only findings in this category, for example secrets, injection, deps, config, authz, tls, headers, recon" },
      confidence: { type: "string", description: "Only findings at this confidence: confirmed, likely, possible, unverified or rejected" },
      min_score: { type: "integer", description: "Only findings scored at least this sure, from 0 to 100. Use 65 to see everything likely or better." },
      file: { type: "string", description: "Only findings whose path contains this text" },
      id: { type: "string", description: "One finding by its short id" },
      limit: { type: "integer", description: "Maximum findings to return (default 40)" },
    },
  },
  summarize: (args) => [args?.min_severity, args?.category, args?.confidence, args?.file].filter(Boolean).join(" ") || "all",
  async preview() { return null; },
  async run(args) {
    if (!session.report) {
      const message = "No audit has run in this session yet. Call security_audit first.";
      return { ok: false, summary: "no audit", output: message, error: message };
    }
    const all = session.controller.state.findings.list({
      minSeverity: SEVERITY.includes(args?.min_severity) ? args.min_severity : "info",
      includeRejected: args?.confidence === "rejected",
      minScore: Number.isFinite(Number(args?.min_score)) ? Number(args.min_score) : 0,
    });
    const limit = Math.max(1, Math.min(Number(args?.limit) || 40, 200));
    const wanted = all.filter((f) => {
      if (args?.id && f.id !== String(args.id).trim()) return false;
      if (args?.category && f.category !== String(args.category).trim()) return false;
      if (args?.confidence && f.confidence !== String(args.confidence).trim()) return false;
      if (args?.file && !String(f.file).toLowerCase().includes(String(args.file).toLowerCase())) return false;
      return true;
    });
    if (!wanted.length) {
      return { ok: true, summary: "none matched", output: `Nothing matched that filter. The audit holds ${all.length} findings: ${session.report.headline}.` };
    }
    const shown = wanted.slice(0, limit);
    const lines = [`${wanted.length} finding${wanted.length === 1 ? "" : "s"} matched${wanted.length > shown.length ? `, showing ${shown.length}` : ""}.`, ""];
    lines.push(...readingNote(session.report));
    lines.push("");
    for (const f of shown) {
      lines.push(...findingLines(f, "", { snippet: true }));
      lines.push("");
    }
    return { ok: true, summary: `${wanted.length} matched`, output: lines.join("\n"), data: { matched: wanted.length, ids: shown.map((f) => f.id) } };
  },
};

export const judgeFinding = {
  name: "judge_finding",
  title: "Judge",
  group: "audit",
  risk: "safe",
  description: "Record your own verdict on one finding after you have read the surrounding code. Use it to reject a false positive with a written reason, to raise the confidence of something you confirmed by reading the code, or to correct the severity. Give a score from 0 to 100 for how sure you are, and one sentence saying what in the code makes you that sure. Both are kept with the finding and appear in the saved report, so the user can see why a finding was dismissed instead of finding it silently gone.",
  parameters: {
    type: "object",
    required: ["id", "reason"],
    properties: {
      id: { type: "string", description: "The short finding id from security_audit or security_findings" },
      confidence: { type: "string", enum: ["confirmed", "likely", "possible", "unverified", "rejected"], description: "Your verdict after reading the code. Pass this, a score, or both." },
      score: { type: "integer", description: "How sure you are, from 0 (certainly not exploitable) to 100 (proven exploitable). 90+ means confirmed, 65-89 likely, 35-64 possible, under 10 rejected." },
      reason: { type: "string", description: "One sentence explaining what in the code led you to this verdict" },
      severity: { type: "string", enum: SEVERITY, description: "Correct the severity if the code shows the original rating was wrong" },
    },
  },
  summarize: (args) => `${args?.id ?? "?"} ${args?.confidence ?? (args?.score ?? "")}`.trim(),
  async preview() { return null; },
  async run(args, ctx) {
    if (!session.controller) {
      const message = "No audit has run in this session yet, so there is nothing to judge.";
      return { ok: false, summary: "no audit", output: message, error: message };
    }
    const id = String(args?.id ?? "").trim();
    const reason = String(args?.reason ?? "").trim();
    if (!reason) {
      const message = "A verdict needs a reason. Say what in the code led you to it.";
      return { ok: false, summary: "no reason", output: message, error: message };
    }
    const hasScore = Number.isFinite(Number(args?.score));
    if (!CONFIDENCE.includes(args?.confidence) && !hasScore) {
      const message = `A verdict needs a confidence word (${CONFIDENCE.join(", ")}) or a score from 0 to 100. Pass one of them.`;
      return { ok: false, summary: "no verdict", output: message, error: message };
    }
    const before = session.controller.state.findings.get(id);
    if (!before) {
      const message = `No finding has the id ${id}. Call security_findings to see the current ids.`;
      return { ok: false, summary: "unknown id", output: message, error: message };
    }
    const after = session.controller.state.findings.verify(id, {
      confidence: args.confidence,
      score: hasScore ? args.score : null,
      severity: SEVERITY.includes(args?.severity) ? args.severity : null,
      note: reason,
      justification: reason,
      // Recorded as analysis, not as a note, because it is: a verdict written after reading the
      // code is the one thing that lets the report stop calling this lead an unread pattern match.
      // The rule's own `detail` stays where it is, and the report prints this instead of it.
      analysis: {
        by: String(ctx?.config?.model || "the model"),
        at: new Date().toISOString(),
        verdict: args.confidence === "rejected" ? "safe" : "vulnerable",
        input: "",
        why: reason,
        impact: "",
        fix: "",
        window: before.file ? `${before.file}:${before.line}` : "",
      },
    });
    session.report = session.controller.report({ minSeverity: "info", maxFindings: 200 });
    const moved = severityRank(after.severity) === severityRank(before.severity)
      ? after.severity
      : `${before.severity} to ${after.severity}`;
    return {
      ok: true,
      summary: `${id} ${after.confidence} ${after.score}`,
      output: `${id} is now ${after.confidence} at ${after.score} of 100, severity ${moved}. Reason recorded: ${reason}\nThe project now stands at ${session.report.headline}.`,
      data: { id, confidence: after.confidence, score: after.score, severity: after.severity },
    };
  },
};

export const fuzzFinding = {
  name: "fuzz_finding",
  title: "Fuzz",
  group: "audit",
  risk: "safe",
  description: "Draw up a mutation-fuzzing plan for one finding from the audit: classify its sink, read the surrounding code to judge whether user input can reach it, and list the concrete payloads Super Nastik would send to prove it. It proves nothing by itself — it never touches the network, the shell, or a database — but it shows the exact cases that would confirm the finding, and when input clearly reaches the sink it raises the finding's confidence with that reasoning recorded. Use it after security_audit to decide which findings are worth writing a real payload for, or to understand why a finding is only 'possible'.",
  parameters: {
    type: "object",
    required: ["id"],
    properties: {
      id: { type: "string", description: "The short finding id from security_audit or security_findings" },
      limit: { type: "integer", description: "How many payload cases to list (default 8, max 24)" },
    },
  },
  summarize: (args) => `${args?.id ?? "?"}`,
  async preview() { return null; },
  async run(args) {
    if (!session.controller) {
      const message = "No audit has run in this session yet, so there is nothing to fuzz.";
      return { ok: false, summary: "no audit", output: message, error: message };
    }
    const id = String(args?.id ?? "").trim();
    const finding = session.controller.state.findings.get(id);
    if (!finding) {
      const message = `No finding has the id ${id}. Call security_findings to see the current ids.`;
      return { ok: false, summary: "unknown id", output: message, error: message };
    }

    // Read the lines around the sink so the planner judges reachability from real code, not
    // just the one-line snippet. Fall back to the snippet when the file is no longer readable.
    let context = String(finding.snippet || "");
    const entry = session.controller.state.files?.find((f) => f.rel === finding.file);
    if (entry) {
      const text = await fs.readFile(entry.abs, "utf8").catch(() => "");
      if (text) {
        const lines = text.split("\n");
        const at = Math.max(0, finding.line - 1);
        context = lines.slice(Math.max(0, at - 3), at + 4).join("\n");
      }
    }

    const limit = Math.max(1, Math.min(Number(args?.limit) || 8, 24));
    const plan = planFuzz(finding, context, { limit });
    if (!plan.applicable) {
      return {
        ok: true,
        summary: "no fuzzable sink",
        output: `${id} (${finding.rule}) has no sink class a payload can target: ${plan.note}. Judge it by reading the code instead.`,
        data: { id, applicable: false },
      };
    }

    const meta = CLASSES[plan.class] || {};
    const lines = [
      `${id} ${finding.rule} at ${finding.file ? `${finding.file}:${finding.line}` : finding.target || "project"}`,
      `Sink class: ${plan.class} — ${meta.title || plan.class}. Tests ${plan.tests || meta.tests || "the sink"}.`,
      `Reachability: ${plan.reachable ? "user input reaches this sink" : "no reachable input visible"}. ${plan.note}`,
      "",
      `Payloads Super Nastik would send (${plan.cases.length}${plan.cases.length < limit ? "" : ` of many, limit ${limit}`}):`,
    ];
    for (const c of plan.cases.slice(0, limit)) {
      lines.push(`  #${c.id} [mut ${c.variant}] ${JSON.stringify(c.input)}`);
    }

    // Fold the plan into the finding the same way the audit's verify pass does, so a reachable
    // sink is recorded as more than "possible" and the reasoning survives into the report.
    const enriched = enrichVerdict(
      { confidence: finding.confidence, score: finding.score, note: finding.justification || "" },
      plan,
    );
    const changed = enriched.confidence !== finding.confidence || enriched.score !== finding.score;
    if (changed) {
      session.controller.state.findings.verify(id, { ...enriched, justification: enriched.note });
      session.report = session.controller.report({ minSeverity: "info", maxFindings: 200 });
      const after = session.controller.state.findings.get(id);
      lines.push("", `Recorded: ${id} is now ${after.confidence} at ${after.score} of 100. ${enriched.note}`);
    } else {
      lines.push("", plan.reachable
        ? "The finding already reflects that input reaches this sink; no change recorded."
        : "Nothing recorded: write a payload against the real sink, or judge_finding after reading the code.");
    }

    return {
      ok: true,
      summary: `${plan.class} ${plan.reachable ? "reachable" : "unproven"}`,
      output: lines.join("\n"),
      data: { id, class: plan.class, reachable: plan.reachable, cases: plan.cases.length, confidence: session.controller.state.findings.get(id).confidence },
    };
  },
};

export const remediateFinding = {
  name: "remediate_finding",
  title: "Remediate",
  group: "audit",
  risk: "safe",
  description: "Run the detect-explain-patch-verify loop on one finding from the audit. It explains the weakness in plain language, proposes a concrete edit to the exact line, then re-runs the same detector against the patched line to prove the sink is gone. When the first fix does not clear the detector — a naive shell-quote that a metacharacter still defeats, say — it records the failed attempt and escalates to a stronger one, and if none of them clear it, it hands back honest manual guidance instead of a false fix. It changes nothing on disk: apply the proposed patch with edit_file or apply_patch once you have read it. Use it after security_audit to turn a finding into a reviewed, verified change.",
  parameters: {
    type: "object",
    required: ["id"],
    properties: {
      id: { type: "string", description: "The short finding id from security_audit or security_findings" },
    },
  },
  summarize: (args) => `${args?.id ?? "?"}`,
  async preview() { return null; },
  async run(args) {
    if (!session.controller) {
      const message = "No audit has run in this session yet, so there is nothing to remediate.";
      return { ok: false, summary: "no audit", output: message, error: message };
    }
    const id = String(args?.id ?? "").trim();
    const finding = session.controller.state.findings.get(id);
    if (!finding) {
      const message = `No finding has the id ${id}. Call security_findings to see the current ids.`;
      return { ok: false, summary: "unknown id", output: message, error: message };
    }

    // Pull the exact source line and the lines around it, so the patch edits real code and the
    // explanation can judge reachability. Fall back to the stored snippet when the file is gone.
    let line = String(finding.snippet || "");
    let context = line;
    const entry = session.controller.state.files?.find((f) => f.rel === finding.file);
    if (entry) {
      const text = await fs.readFile(entry.abs, "utf8").catch(() => "");
      if (text) {
        const rows = text.split("\n");
        const at = Math.max(0, finding.line - 1);
        line = rows[at] || line;
        context = rows.slice(Math.max(0, at - 3), at + 4).join("\n");
      }
    }

    const result = remediate(finding, { line, context });
    const out = [
      `${id} ${finding.rule} at ${finding.file ? `${finding.file}:${finding.line}` : finding.target || "project"}`,
      `Explanation: ${result.explanation}`,
      "",
    ];
    if (result.status === "patched") {
      out.push(`A patch cleared the detector (${result.strategy}). ${result.patch.rationale}`);
      out.push("  before: " + result.patch.line.trim());
      out.push("  after:  " + result.patch.patched.trim());
    } else if (result.status === "manual") {
      out.push("No mechanical patch cleared the detector for this class, so this one needs a human.");
      out.push(`  do this: ${result.guidance}`);
    } else {
      out.push("This finding has no sink class the loop can patch mechanically.");
      if (result.guidance) out.push(`  guidance: ${result.guidance}`);
    }
    if (result.attempts.length) {
      out.push("", "How it got there:");
      for (const a of result.attempts) {
        out.push(`  ${a.strategy}: ${a.outcome === "verified" ? "cleared the detector" : a.outcome === "still-flagged" ? "applied, but the detector still fired — escalated" : "did not apply"}`);
      }
    }
    if (result.status === "patched") {
      out.push("", "Nothing was written. Read the patch, then apply it with edit_file or apply_patch.");
    }
    return {
      ok: true,
      summary: `${result.class || "n/a"} ${result.status}`,
      output: out.join("\n"),
      data: { id, class: result.class, status: result.status, strategy: result.strategy || "", attempts: result.attempts.length },
    };
  },
};

export const auditPlan = {
  name: "audit_plan",
  title: "Probes",
  group: "audit",
  risk: "safe",
  description: "List the probes the audit can choose from, what each one needs before it can run, and which external scanners this machine has installed. Use it when the user asks what the audit is capable of, why a particular probe did not run, or what they should install to get better coverage.",
  parameters: { type: "object", properties: {} },
  summarize: () => "toolbox",
  async preview() { return null; },
  async run() {
    const box = await probeToolbox();
    const lines = ["Probes, in the order they unlock:", ""];
    for (const probe of PROBES) {
      const needs = probe.needs.length ? probe.needs.join(", ") : "nothing";
      const flags = [probe.network ? "network" : "offline", probe.target ? "needs an authorized target" : ""].filter(Boolean).join(", ");
      lines.push(`${probe.id} (${probe.phase}, cost ${probe.weight}) — ${probe.title}`);
      lines.push(`  needs: ${needs}`);
      lines.push(`  yields: ${probe.yields.join(", ")}`);
      lines.push(`  ${flags}`);
    }
    lines.push("", `Installed scanners: ${box.present.join(", ") || "none"}`);
    lines.push(`Missing scanners: ${box.missing.join(", ") || "none"}`);
    lines.push("", "Missing scanners are not a blocker. The built-in Node scanners cover secrets, exploit patterns, configuration and dependencies without any of them.");
    return { ok: true, summary: `${PROBES.length} probes, ${box.present.length} scanners`, output: lines.join("\n") };
  },
};

// The range: the audit turning its detectors on bugs it planted itself, so a clean report can be
// read as evidence rather than as an absence of evidence.
export const auditRange = {
  name: "audit_range",
  title: "Range",
  group: "audit",
  risk: "safe",
  description: "Prove the scanners work before trusting a clean audit. It plants a known weakness for every rule the built-in scanners claim, checks each one is detected at the right line with the right severity, classified into the right sink class and carried to the right remediation outcome, and checks the safe twin of each specimen is not accused. With drill on, it also plants single bug lines into an in-memory copy of one of the project's own files and confirms they are caught there too, with no collateral findings. Nothing is executed and nothing is written. Use it when the user asks how good the detection is, why an audit came back clean, or which rules have never been seen to fire.",
  parameters: {
    type: "object",
    properties: {
      only: { type: "string", description: "Run only specimens matching this id, rule, sink class or word in the title" },
      drill: { type: "boolean", description: "Also plant bugs into a copy of one of the project's own files (default true)" },
    },
  },
  summarize: (args) => (args?.only ? `range: ${args.only}` : "full range"),
  async preview() { return null; },
  async run(args, ctx) {
    const only = String(args?.only ?? "").trim();
    const result = await runRange({ only });
    if (!result.total) {
      const message = `No specimen matches "${only}". The range holds ${RANGE_SIZE}; call it without only to see them all.`;
      return { ok: false, summary: "no match", output: message, error: message };
    }
    const lines = renderRange(result);

    // The drill needs real code to plant into. Take the first few JavaScript files the workspace
    // offers and read them here; runDrill copies the text and never touches the file again.
    let drill = null;
    if (args?.drill !== false && ctx?.ws) {
      const entries = [];
      for await (const entry of ctx.ws.walk({ maxFiles: 400, filter: (rel) => /\.(?:js|mjs|cjs|jsx|ts|tsx)$/i.test(rel) })) {
        if (entry.size > 256 * 1024) continue;
        entries.push(entry);
        if (entries.length >= 3) break;
      }
      const files = [];
      for (const entry of entries) {
        const content = await fs.readFile(entry.abs, "utf8").catch(() => null);
        if (content) files.push({ abs: entry.abs, rel: entry.rel, content });
      }
      drill = await runDrill(files, { only });
      lines.push("", ...renderDrill(drill));
    }

    const clean = !result.faults.length && (!drill?.ok || drill.caught === drill.total);
    return {
      ok: true,
      summary: clean ? `${result.detected}/${result.total} found, range clean` : `${result.detected}/${result.total} found, ${result.faults.length} fault${result.faults.length === 1 ? "" : "s"}`,
      output: lines.join("\n"),
      data: {
        total: result.total, detected: result.detected, passed: result.passed, rate: result.rate,
        missed: result.missed, accused: result.alarms, faults: result.faults.length,
        uncovered: result.coverage.uncovered,
        drill: drill?.ok ? { host: drill.host, caught: drill.caught, total: drill.total, missed: drill.missed, leaked: drill.leaked } : null,
      },
    };
  },
};

export const securityThreatModel = {
  name: "security_threat_model",
  title: "ThreatModel",
  group: "audit",
  risk: "safe",
  description: "Run an automated STRIDE threat model across the attached codebase. Maps trust boundaries (HTTP endpoints, database queries, subprocesses, authentication checkpoints) and identifies potential Spoofing, Tampering, Repudiation, Information Disclosure, Denial of Service, and Elevation of Privilege threat vectors with concrete mitigation guidance.",
  parameters: {
    type: "object",
    properties: {
      profile: { type: "string", enum: ["api", "web", "cli", "worker", "container", "library", "general"], description: "Architecture profile for tailored threat prioritization" },
      max_files: { type: "integer", description: "Maximum source files to walk (default 300)" },
    },
  },
  summarize: (args) => `STRIDE analysis (${args?.profile || "general"})`,
  async preview() { return null; },
  async run(args, ctx) {
    if (!ctx?.ws) return { ok: false, summary: "no workspace", output: "No workspace attached to inspect." };
    const maxFiles = Math.max(10, Math.min(Number(args?.max_files) || 300, 1000));
    const entries = [];
    for await (const entry of ctx.ws.walk({ maxFiles, filter: (rel) => /\.(?:js|mjs|cjs|jsx|ts|tsx|py)$/i.test(rel) })) {
      if (entry.size > 256 * 1024) continue;
      entries.push(entry);
    }
    const files = [];
    for (const entry of entries) {
      const content = await ctx.ws.readFile(entry.abs).catch(() => null);
      if (content) files.push({ abs: entry.abs, rel: entry.rel, content });
    }
    const profile = threatProfile(args?.profile);
    const model = analyzeStrideThreats(files, { profile });
    return {
      ok: true,
      summary: `${model.threatCount} threats, ${model.boundaryCount} boundaries`,
      output: renderStrideThreatModel(model),
      data: { boundaryCount: model.boundaryCount, threatCount: model.threatCount, counts: model.counts, attackGraph: model.attackGraph },
    };
  },
};

export const securityTaintTrace = {
  name: "security_taint_trace",
  title: "TaintTrace",
  group: "audit",
  risk: "safe",
  description: "Trace dataflow from untrusted input sources (req.body, req.query, process.argv, headers) through variable assignments and inter-file imports to sensitive sinks (SQL queries, child_process execution, file system operations). Reports whether the sink is reachable, blocked by sanitizers/validators, or guarded, and produces an ASCII dataflow trace diagram.",
  parameters: {
    type: "object",
    required: ["file"],
    properties: {
      file: { type: "string", description: "File path containing the source or sink to trace" },
      sink_line: { type: "integer", description: "Optional specific sink line number to trace towards" },
      sink_text: { type: "string", description: "Optional sink text snippet to match" },
    },
  },
  summarize: (args) => `trace ${args?.file || "?"}`,
  async preview() { return null; },
  async run(args, ctx) {
    if (!ctx?.ws) return { ok: false, summary: "no workspace", output: "No workspace attached to inspect." };
    const resolved = ctx.ws.resolve(args?.file);
    if (!resolved.ok) return { ok: false, summary: "blocked", output: resolved.error, error: resolved.error };
    
    const entries = [];
    for await (const entry of ctx.ws.walk({ maxFiles: 100, filter: (rel) => /\.(?:js|mjs|cjs|jsx|ts|tsx)$/i.test(rel) })) {
      if (entry.size > 256 * 1024) continue;
      entries.push(entry);
    }
    const files = [];
    for (const entry of entries) {
      const content = await ctx.ws.readFile(entry.abs).catch(() => null);
      if (content) files.push({ abs: entry.abs, rel: entry.rel, content });
    }

    const result = traceProjectDataflow(files, {
      file: resolved.rel,
      sinkLine: Number(args?.sink_line) || 0,
      sinkText: String(args?.sink_text || ""),
    });

    const rendered = renderTaintGraph(result);
    return {
      ok: true,
      summary: result.reachable ? "sink reachable" : result.barrier ? "guarded by sanitizer" : "not reachable",
      output: rendered,
      data: { reachable: result.reachable, barrier: result.barrier, evidenceCount: result.evidence.length },
    };
  },
};

export const securityPoc = {
  name: "security_poc",
  title: "PoC",
  group: "audit",
  risk: "safe",
  description: "Synthesize a safe, non-destructive Proof-of-Concept (PoC) reproduction harness (curl command or unit test snippet) for a finding from security_audit or an identified flaw. Uses non-damaging canary probes to prove reachability and verify whether a vulnerability is real or theoretical.",
  parameters: {
    type: "object",
    properties: {
      id: { type: "string", description: "Short finding ID from security_audit or security_findings" },
      file: { type: "string", description: "File path of the vulnerable component (if id is omitted)" },
      line: { type: "integer", description: "Line number of the sink (if id is omitted)" },
      title: { type: "string", description: "Short title or rule name (e.g. command-injection, sql-injection, path-traversal)" },
      target: { type: "string", description: "Base URL or endpoint for reproduction command (default http://localhost:3000/api)" },
    },
  },
  summarize: (args) => `poc for ${args?.id || args?.title || args?.file || "?"}`,
  async preview() { return null; },
  async run(args, ctx) {
    let finding = null;
    if (args?.id && session.controller) {
      finding = session.controller.state.findings.get(String(args.id).trim());
    }
    if (!finding) {
      finding = {
        rule: args?.title || "security-finding",
        title: args?.title || "Security Finding",
        category: "injection",
        file: args?.file || "",
        line: Number(args?.line) || 0,
      };
    }

    const poc = synthesizePoc(finding, { target: args?.target });
    const rendered = renderPoc(poc);
    return {
      ok: true,
      summary: poc.applicable ? `${poc.class} harness generated` : "no automated harness",
      output: rendered,
      data: { applicable: poc.applicable, class: poc.class, canary: poc.canary },
    };
  },
};

export const securityHarden = {
  name: "security_harden",
  title: "Harden",
  group: "audit",
  risk: "safe",
  description: "Scan the codebase for defense-in-depth architectural controls (HTTP security headers, secure cookie attributes, strict CORS policies, rate limiting, input schema validation, production error sanitization). Produces a hardening score from 0 to 100 and concrete remediation code snippets.",
  parameters: {
    type: "object",
    properties: {},
  },
  summarize: () => "defense-in-depth audit",
  async preview() { return null; },
  async run(args, ctx) {
    if (!ctx?.ws) return { ok: false, summary: "no workspace", output: "No workspace attached to inspect." };
    const entries = [];
    for await (const entry of ctx.ws.walk({ maxFiles: 200, filter: (rel) => /\.(?:js|mjs|cjs|jsx|ts|tsx)$/i.test(rel) })) {
      if (entry.size > 256 * 1024) continue;
      entries.push(entry);
    }
    const files = [];
    for (const entry of entries) {
      const content = await ctx.ws.readFile(entry.abs).catch(() => null);
      if (content) files.push({ abs: entry.abs, rel: entry.rel, content });
    }

    const report = auditHardening(files);
    return {
      ok: true,
      summary: `Hardening score ${report.score}/100 (${report.passed}/${report.total})`,
      output: renderHardeningReport(report),
      data: { score: report.score, passed: report.passed, total: report.total },
    };
  },
};

export const securityDependencies = {
  name: "security_dependencies",
  title: "Supply chain audit",
  group: "audit",
  risk: "safe",
  description: "Audit project dependencies, lockfiles (package-lock.json, requirements.txt, Cargo.lock) for known CVE advisories, malicious packages, reachability from source, and typosquatting risks.",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "Optional lockfile or folder to inspect" },
    },
  },
  summarize: () => "dependency supply-chain audit",
  async run(args, ctx) {
    if (!ctx?.ws) return { ok: false, summary: "no workspace", output: "Workspace not available." };

    const lockfiles = [];
    const sourceFiles = [];

    for await (const entry of ctx.ws.walk({ maxFiles: 400 })) {
      const name = path.basename(entry.abs);
      if (["package-lock.json", "requirements.txt", "Cargo.lock"].includes(name)) {
        const content = await ctx.ws.readFile(entry.abs).catch(() => null);
        if (content) lockfiles.push({ name, abs: entry.abs, rel: entry.rel, content });
      } else if (/\.(?:js|mjs|cjs|ts|tsx|py|go|rs)$/i.test(name)) {
        if (sourceFiles.length < 100) {
          const content = await ctx.ws.readFile(entry.abs).catch(() => null);
          if (content) sourceFiles.push({ abs: entry.abs, rel: entry.rel, content });
        }
      }
    }

    if (!lockfiles.length) {
      return {
        ok: true,
        summary: "no lockfiles found",
        output: "No supported dependency lockfiles (package-lock.json, requirements.txt, Cargo.lock) were found in the attached folders.",
      };
    }

    const auditRes = await auditDependencies({ lockfiles, sourceFiles });
    return {
      ok: true,
      summary: `${auditRes.vulnerabilities.length} CVE(s), ${auditRes.typosquats.length} typosquat(s)`,
      output: renderDependencyReport(auditRes),
      data: auditRes,
    };
  },
};

export const securityCompliance = {
  name: "security_compliance",
  title: "OWASP & ASVS compliance",
  group: "audit",
  risk: "safe",
  description: "Map security findings against the OWASP Top 10 (2021) standard and OWASP ASVS v4.0 verification levels. Produces an executive compliance scorecard, overall maturity grade, and prioritized remediation actions.",
  parameters: {
    type: "object",
    properties: {},
  },
  summarize: () => "OWASP Top 10 compliance scorecard",
  async run(args, ctx) {
    const findings = session.report?.findings || [];
    const result = evaluateCompliance(findings);
    return {
      ok: true,
      summary: `OWASP Grade: ${result.grade} (${result.score}/100)`,
      output: renderComplianceScorecard(result),
      data: result,
    };
  },
};

export const securitySocInvestigate = {
  name: "security_soc_investigate",
  title: "SOC alert investigation & response",
  group: "audit",
  risk: "exec",
  description: "Autonomous Security Operations Center (SOC) investigation and response agent. Ingests NIDS and SIEM security alerts, correlates network telemetry, packet captures, server execution logs, and asset inventory to evaluate breach validity. Autonomously replans when encountering conflicts (such as protected critical infrastructure gateways), executes targeted host quarantine and process termination, blocks adversary command-and-control endpoints, and outputs a verified incident assessment report.",
  parameters: {
    type: "object",
    properties: {
      alert_id: { type: "string", description: "Alert identifier to investigate (default ALERT-2026-0841)" },
    },
  },
  summarize: (args) => `SOC triage for alert ${args?.alert_id || "ALERT-2026-0841"}`,
  async run(args, ctx) {
    const alertId = args?.alert_id || "ALERT-2026-0841";
    const res = await runAutonomousSocInvestigation(alertId);
    return {
      ok: res.ok,
      summary: `SOC Incident ${alertId}: ${res.attackSucceeded ? "Breach Confirmed" : "Repelled"}, ${res.health.healthy ? "Threat Contained" : "Degraded"}`,
      output: res.report,
      data: res,
    };
  },
};

export const securityIamMitigate = {
  name: "security_iam_mitigate",
  title: "Cloud IAM least-privilege mitigator",
  group: "audit",
  risk: "write",
  description: "Autonomous Cloud IAM Least-Privilege Mitigator agent. Ingests over-privileged IAM roles with wildcard permissions, analyzes historical CloudTrail access telemetry, and synthesizes a least-privilege policy. Simulates policy rollout across registered microservice dependencies, detects broken dependency regressions (injected failure), adaptively refines resource scoping and required actions, and verifies zero-regression rollout alongside a unified diff and evidence report.",
  parameters: {
    type: "object",
    properties: {
      role_name: { type: "string", description: "IAM Role name to analyze and mitigate (default PaymentProcessorRole)" },
    },
  },
  summarize: (args) => `IAM least-privilege mitigation for ${args?.role_name || "PaymentProcessorRole"}`,
  async run(args, ctx) {
    const roleName = args?.role_name || "PaymentProcessorRole";
    const res = await runAutonomousIamMitigation(roleName);
    return {
      ok: res.ok,
      summary: `IAM Mitigator: Reduced ${res.metrics.attackSurfaceReductionPercent}% attack surface, ${res.metrics.dependencyPassRate} microservice pass rate`,
      output: res.report,
      data: res,
    };
  },
};

export const auditTools = [
  securityAudit,
  securityFindings,
  judgeFinding,
  fuzzFinding,
  remediateFinding,
  auditPlan,
  auditRange,
  securityThreatModel,
  securityTaintTrace,
  securityPoc,
  securityHarden,
  securityDependencies,
  securityCompliance,
  securitySocInvestigate,
  securityIamMitigate,
];
export default auditTools;


