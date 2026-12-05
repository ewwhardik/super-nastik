import { snapshotFindings, compareSnapshots } from "../../src/security/regression.js";

export default function register(test, { assert }) {
  test("snapshots only safe finding metadata", () => {
    const [row] = snapshotFindings([{ id: "a", rule: "secret", file: "x.js", line: 3, snippet: "DO_NOT_COPY_SECRET" }]);
    assert.deepEqual(row, { id: "a", rule: "secret", severity: "info", file: "x.js", line: 3 });
    assert.ok(!JSON.stringify(row).includes("DO_NOT_COPY_SECRET"));
  });

  test("compares baselines into new, resolved and unchanged findings", () => {
    const result = compareSnapshots([{ id: "old" }, { id: "same" }], [{ id: "same" }, { id: "new" }]);
    assert.deepEqual(result.newFindings.map((finding) => finding.id), ["new"]);
    assert.deepEqual(result.resolved.map((finding) => finding.id), ["old"]);
    assert.deepEqual(result.unchanged.map((finding) => finding.id), ["same"]);
  });
}