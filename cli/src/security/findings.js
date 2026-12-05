// The one shape every scanner speaks: a Finding.
export const SEVERITY = ["critical", "high", "medium", "low", "info"];
const RANK = new Map(SEVERITY.map((n, i) => [n, i]));
export const CONFIDENCE = ["confirmed", "likely", "possible", "unverified", "rejected"];
const CONF_RANK = new Map(CONFIDENCE.map((n, i) => [n, i]));

export function severityRank(v) { return RANK.has(String(v)) ? RANK.get(String(v)) : 4; }
export function atLeast(severity, floor) { return severityRank(severity) <= severityRank(floor); }

// A confidence word is a band, and a band has a middle. Findings carry both: the word, because
// it reads well and filters cleanly, and a number, because "high severity, 92" and "high
// severity, 51" deserve different attention and the word alone cannot say so. Either one can be
// supplied and the other is derived, so no caller has to compute both.
export const CONFIDENCE_BANDS = {
  confirmed: [90, 100], likely: [65, 89], possible: [35, 64], unverified: [10, 34], rejected: [0, 9],
};

export function scoreFor(confidence) {
  const band = CONFIDENCE_BANDS[String(confidence)] || CONFIDENCE_BANDS.unverified;
  return Math.round((band[0] + band[1]) / 2);
}

export function bandFor(score) {
  const n = clampScore(score);
  for (const name of CONFIDENCE) {
    const [low, high] = CONFIDENCE_BANDS[name];
    if (n >= low && n <= high) return name;
  }
  return "unverified";
}

export function clampScore(score) {
  const n = Math.round(Number(score));
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(100, n));
}

export function fingerprint({ rule = "", file = "", line = 0, target = "", snippet = "" } = {}) {
  const basis = [rule, file, target, line || 0, String(snippet).trim().slice(0, 80)].join("|").toLowerCase();
  let hash = 5381;
  for (let i = 0; i < basis.length; i += 1) hash = ((hash * 33) ^ basis.charCodeAt(i)) >>> 0;
  return hash.toString(36).padStart(7, "0").slice(0, 8);
}

export function createFinding(input = {}) {
  const severity = SEVERITY.includes(input.severity) ? input.severity : "medium";
  const hasWord = CONFIDENCE.includes(input.confidence);
  const hasScore = Number.isFinite(Number(input.score));
  const confidence = hasWord ? input.confidence : (hasScore ? bandFor(input.score) : "unverified");
  const score = hasScore ? clampScore(input.score) : scoreFor(confidence);
  const finding = {
    id: "", rule: String(input.rule || "unknown"), title: String(input.title || input.rule || "Unnamed").trim(),
    severity, confidence, score,
    justification: String(input.justification || "").replace(/\s+/g, " ").trim().slice(0, 240),
    source: String(input.source || "built-in"),
    category: String(input.category || "code"),
    file: input.file ? String(input.file) : "", line: Number(input.line) || 0, column: Number(input.column) || 0,
    target: input.target ? String(input.target) : "",
    snippet: String(input.snippet || "").slice(0, 400),
    detail: String(input.detail || "").trim(), fix: String(input.fix || "").trim(),
    reference: String(input.reference || "").trim(),
    cve: Array.isArray(input.cve) ? input.cve.map(String) : input.cve ? [String(input.cve)] : [],
    evidence: Array.isArray(input.evidence) ? input.evidence.map(String) : [],
    dataflow: input.dataflow && typeof input.dataflow === "object" ? { ...input.dataflow } : null,
    rootCause: input.rootCause ? String(input.rootCause) : "",
    // What a model said after reading the real lines, or null when nothing read them. The two are
    // kept apart on purpose: `detail` and `fix` are a rule's stock wording, written about nobody's
    // code, and a report that prints them as if they were analysis of this file is lying about
    // where the sentence came from. Anything in here is attributed — who said it, which lines they
    // were shown — and the report prints it under that attribution or not at all.
    analysis: input.analysis && typeof input.analysis === "object" ? { ...input.analysis } : null,
    history: [],
  };
  finding.id = fingerprint(finding);
  return finding;
}

export function mergeFinding(a, b) {
  const merged = { ...a };
  if (severityRank(b.severity) < severityRank(a.severity)) merged.severity = b.severity;
  if (CONF_RANK.get(b.confidence) < CONF_RANK.get(a.confidence)) merged.confidence = b.confidence;
  // Two scanners agreeing is evidence, so the surer of the two verdicts survives, and the
  // sentence explaining it travels with the number rather than being left behind.
  const scoreA = Number.isFinite(a.score) ? a.score : scoreFor(a.confidence);
  const scoreB = Number.isFinite(b.score) ? b.score : scoreFor(b.confidence);
  merged.score = Math.max(scoreA, scoreB);
  merged.justification = scoreB > scoreA ? (b.justification || a.justification || "") : (a.justification || b.justification || "");
  merged.rootCause = a.rootCause || b.rootCause || "";
  // A read of the real code survives a later pattern hit that never opened the file.
  merged.analysis = b.analysis || a.analysis || null;
  const sources = new Set([...String(a.source).split("+"), ...String(b.source).split("+")].filter(Boolean));
  merged.source = [...sources].join("+");
  merged.cve = [...new Set([...a.cve, ...b.cve])];
  merged.evidence = [...new Set([...a.evidence, ...b.evidence])].slice(0, 12);
  merged.dataflow = b.dataflow || a.dataflow || null;
  if (!merged.detail && b.detail) merged.detail = b.detail;
  if (!merged.fix && b.fix) merged.fix = b.fix;
  if (!merged.reference && b.reference) merged.reference = b.reference;
  merged.history = [...(a.history || []), ...(b.history || [])].slice(-12);
  return merged;
}

export class FindingSet {
  constructor(items = []) { this.byId = new Map(); for (const i of items) this.add(i); }

  add(input) {
    const f = input?.id && input?.rule ? input : createFinding(input);
    const existing = this.byId.get(f.id);
    this.byId.set(f.id, existing ? mergeFinding(existing, f) : f);
    return this.byId.get(f.id);
  }
  addAll(items = []) { return items.map((i) => this.add(i)); }
  get(id) { return this.byId.get(String(id)) || null; }
  get size() { return this.byId.size; }

  verify(id, { confidence, note = "", severity = null, score = null, justification = "", analysis = null, evidence = null, dataflow = null } = {}) {
    const f = this.get(id);
    if (!f) return null;
    const next = { ...f };
    if (analysis && typeof analysis === "object") next.analysis = { ...analysis };
    const hasScore = Number.isFinite(Number(score));
    if (CONFIDENCE.includes(confidence)) next.confidence = confidence;
    else if (hasScore) next.confidence = bandFor(score);
    if (hasScore) next.score = clampScore(score);
    else if (CONFIDENCE.includes(confidence)) next.score = scoreFor(confidence);
    if (Array.isArray(evidence)) next.evidence = [...new Set(evidence.map(String).filter(Boolean))].slice(0, 12);
    if (dataflow && typeof dataflow === "object") next.dataflow = { ...dataflow };
    const said = String(justification || note || "").replace(/\s+/g, " ").trim();
    if (said) next.justification = said.slice(0, 240);
    if (severity && SEVERITY.includes(severity)) next.severity = severity;
    next.history = [...(f.history || []), `${confidence || bandFor(next.score)} ${next.score}: ${note}`.trim()].slice(-12);
    this.byId.set(next.id, next);
    return next;
  }

  list({ minSeverity = "info", includeRejected = false, minScore = 0 } = {}) {
    const floor = clampScore(minScore);
    return [...this.byId.values()]
      .filter((f) => includeRejected || f.confidence !== "rejected")
      .filter((f) => atLeast(f.severity, minSeverity))
      .filter((f) => (Number.isFinite(f.score) ? f.score : scoreFor(f.confidence)) >= floor)
      .sort((a, b) => severityRank(a.severity) - severityRank(b.severity)
        || (b.score ?? scoreFor(b.confidence)) - (a.score ?? scoreFor(a.confidence))
        || CONF_RANK.get(a.confidence) - CONF_RANK.get(b.confidence)
        || String(a.file || a.target).localeCompare(String(b.file || b.target))
        || a.line - b.line);
  }

  counts() {
    const out = { total: 0, rejected: 0 };
    for (const name of SEVERITY) out[name] = 0;
    for (const f of this.byId.values()) {
      if (f.confidence === "rejected") { out.rejected += 1; continue; }
      out[f.severity] += 1; out.total += 1;
    }
    return out;
  }

  headline() {
    const c = this.counts();
    if (!c.total) return "no issues found";
    return SEVERITY.filter((n) => c[n]).map((n) => `${c[n]} ${n}`).join(", ");
  }
}

export default {
  SEVERITY, CONFIDENCE, CONFIDENCE_BANDS, createFinding, mergeFinding, FindingSet,
  fingerprint, severityRank, atLeast, scoreFor, bandFor, clampScore,
};
