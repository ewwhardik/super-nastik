import fs from "node:fs/promises";
import path from "node:path";

// Compare security findings across runs without storing source or secret values. Fingerprints are
// the stable identity; only safe metadata is retained for a reviewable regression baseline.
export function snapshotFindings(findings = []) {
  return (Array.isArray(findings) ? findings : []).map((finding) => ({
    id: String(finding.id || ""), rule: String(finding.rule || ""), severity: String(finding.severity || "info"),
    file: String(finding.file || ""), line: Number(finding.line) || 0,
  })).filter((finding) => finding.id);
}

export function compareSnapshots(previous = [], current = []) {
  const before = new Map(snapshotFindings(previous).map((finding) => [finding.id, finding]));
  const after = new Map(snapshotFindings(current).map((finding) => [finding.id, finding]));
  const severityIncreases = [...after.values()].filter((finding) => {
    const old = before.get(finding.id);
    return old && severityRank(finding.severity) < severityRank(old.severity);
  });
  return {
    newFindings: [...after.values()].filter((finding) => !before.has(finding.id)),
    resolved: [...before.values()].filter((finding) => !after.has(finding.id)),
    unchanged: [...after.values()].filter((finding) => before.has(finding.id)),
    severityIncreases,
  };
}

const severityRank = (value) => new Map(["critical", "high", "medium", "low", "info"].map((name, index) => [name, index])).get(String(value)) ?? 4;
export const BASELINE_FILE = "security-baseline.json";

export async function loadBaseline(workspace, file = BASELINE_FILE) {
  const target = path.join(workspace?.stateDir || ".super-nastik", file);
  try { return JSON.parse(await fs.readFile(target, "utf8")); } catch { return { version: 1, findings: [], updatedAt: "" }; }
}

export async function saveBaseline(workspace, findings, file = BASELINE_FILE) {
  const dir = workspace?.stateDir || ".super-nastik";
  await fs.mkdir(dir, { recursive: true });
  const baseline = { version: 1, updatedAt: new Date().toISOString(), findings: snapshotFindings(findings) };
  await fs.writeFile(path.join(dir, file), `${JSON.stringify(baseline, null, 2)}\n`, "utf8");
  return baseline;
}

export function suppressionRequest(finding, reason, approved = false) {
  if (!approved) return { ok: false, error: "Suppressing a security finding requires explicit approval." };
  const text = String(reason || "").trim();
  if (text.length < 8) return { ok: false, error: "A suppression needs a written reason of at least 8 characters." };
  return { ok: true, finding: String(finding?.id || ""), reason: text, approvedAt: new Date().toISOString() };
}

export default { snapshotFindings, compareSnapshots, loadBaseline, saveBaseline, suppressionRequest };