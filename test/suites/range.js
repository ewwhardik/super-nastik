// The range's own tests. The range exists to keep the scanners honest; this suite exists to keep
// the range honest, which is a shorter job but not a smaller one. Three things are held here.
// First, that every rule the built-in scanners claim has a specimen planted for it — so adding a
// detector without proving it fails the build rather than passing silently. Second, that a run
// comes back with no faults at all: each planted bug detected, at the planted line, at the stated
// severity, classified into the stated sink class, carried to the stated remediation outcome, and
// with its safe twin left unaccused. Third, that the drill plants into a copy and finds the bug in
// this project's real code without inventing findings elsewhere.
//
// Nothing here reads or writes the filesystem. The specimens are virtual files and the drill is
// handed text this suite builds itself, so the suite is as offline as the thing it tests.
import {
  SPECIMENS, RANGE_SIZE, pickSpecimens, rangeCoverage,
  runRange, runDrill, plantInto, drillSpecimens, renderRange, renderDrill,
} from "../../src/security/range.js";
import { SECRET_PATTERNS, CODE_PATTERNS, EXTRA_RULES, DEP_RULES } from "../../src/security/scanners.js";

// A small module with imports and a body, for the drill to plant into.
const HOST = [
  "// A stand-in module, so the drill has real-looking code to plant into.",
  "import fs from \"node:fs/promises\";",
  "import path from \"node:path\";",
  "",
  "export async function load(name) {",
  "  const text = await fs.readFile(path.join(\"data\", path.basename(name)), \"utf8\");",
  "  return JSON.parse(text);",
  "}",
].join("\n");

export default function register(test, { assert }) {
  test("the range plants a specimen for every rule the scanners claim", () => {
    const coverage = rangeCoverage();
    assert.deepEqual(coverage.uncovered, [], `these rules have no specimen: ${coverage.uncovered.join(", ")}`);
    const claimed = new Set([...SECRET_PATTERNS.map((r) => r.rule), ...CODE_PATTERNS.map((r) => r.rule), ...EXTRA_RULES]);
    assert.equal(coverage.claimed.length, claimed.size, "coverage counts every rule in the tables");
    assert.deepEqual(coverage.outOfRange, DEP_RULES, "the dependency rules are declared out of range, not counted as covered");
    for (const rule of DEP_RULES) assert.ok(!claimed.has(rule), `${rule} must not be claimed as plantable`);
  });

  test("every specimen is fully described", () => {
    assert.equal(RANGE_SIZE, SPECIMENS.length);
    assert.ok(RANGE_SIZE >= 28, `the range should hold at least 28 specimens, holds ${RANGE_SIZE}`);
    const ids = new Set();
    const fixes = new Set(["patched", "manual", "not-applicable"]);
    for (const spec of SPECIMENS) {
      assert.ok(spec.id && !ids.has(spec.id), `${spec.id} is missing or duplicated`);
      ids.add(spec.id);
      assert.ok(spec.title && spec.rule && spec.file, `${spec.id} needs a title, a rule and a file`);
      assert.ok(["route", "module", "raw"].includes(spec.wrap), `${spec.id} has an unknown wrap ${spec.wrap}`);
      assert.ok(fixes.has(spec.fix), `${spec.id} states an unknown remediation outcome ${spec.fix}`);
      assert.ok(spec.bug.length > 0 && spec.safe.length > 0, `${spec.id} needs both a bug and a safe twin`);
      // Most twins differ in what the line says. One differs in what the file is called: the rule
      // that flags a committed .env fires on the name, so its safe twin is the same contents under
      // a name that is meant to be committed. Either kind of difference counts; none is no twin.
      if (spec.bug.join("\n") === spec.safe.join("\n")) {
        assert.ok(spec.safeFile && spec.safeFile !== spec.file, `${spec.id}'s twin is neither a different line nor a different file`);
      }
    }
  });

  test("no planted credential is a real credential", () => {
    // The specimens carry token-shaped strings on purpose. They must be shaped enough to trip the
    // detector and obvious enough that a person reading them is not misled, so every one says
    // EXAMPLE out loud. A range that shipped a plausible secret would be its own finding.
    for (const spec of SPECIMENS) {
      const text = spec.bug.join("\n");
      if (!/hardcoded-aws-key|github-token|slack-token|stripe-key|jwt-token|generic-api-key|private-key-file/.test(spec.rule)) continue;
      assert.match(text, /EXAMPLE|KEY-----/, `${spec.id} should look plainly fake`);
    }
  });

  test("a full run finds every planted bug and reports no faults", async () => {
    const result = await runRange();
    assert.equal(result.total, RANGE_SIZE, "a run with no filter runs the whole range");
    assert.equal(result.detected, result.total, `missed: ${result.missed.join(", ")}`);
    assert.equal(result.rate, 100);
    assert.deepEqual(result.faults, [], result.faults.join(" | "));
    assert.equal(result.passed, result.total, "every specimen should pass every stage");
    assert.deepEqual(result.alarms, [], `safe twins accused: ${result.alarms.join(", ")}`);
    assert.match(result.headline, /28 of 28|of \d+ planted bugs found/);
  });

  test("each specimen reaches the stage it claims", async () => {
    const result = await runRange();
    const byId = new Map(result.rows.map((row) => [row.id, row]));
    for (const spec of SPECIMENS) {
      const row = byId.get(spec.id);
      assert.ok(row, `${spec.id} produced no row`);
      assert.equal(row.detected, true, `${spec.id} was not detected`);
      assert.equal(row.severity, spec.sev, `${spec.id} was rated ${row.severity}`);
      assert.equal(row.fix, spec.fix, `${spec.id} ended ${row.fix}`);
      if (spec.cls) {
        assert.equal(row.classified, spec.cls, `${spec.id} classified as ${row.classified}`);
        assert.equal(row.reachable, true, `${spec.id} should read as reachable inside its frame`);
      }
      if (spec.fix === "patched") assert.ok(row.strategy, `${spec.id} claims a patch but names no strategy`);
      else assert.equal(row.strategy, "", `${spec.id} is not patched, so it should name no strategy`);
    }
  });

  test("a filter narrows the range and a typo runs nothing", async () => {
    assert.equal(pickSpecimens("").length, RANGE_SIZE);
    assert.equal(pickSpecimens("all").length, RANGE_SIZE);
    assert.ok(pickSpecimens("sql").length >= 2, "sql matches both SQL specimens");
    assert.equal(pickSpecimens("sql").every((s) => /sql/i.test(`${s.id} ${s.rule} ${s.cls}`)), true);
    assert.equal(pickSpecimens("no-such-thing").length, 0, "an unknown filter matches nothing rather than everything");
    const empty = await runRange({ only: "no-such-thing" });
    assert.equal(empty.total, 0);
    assert.match(empty.headline, /no specimen matched/i);
  });

  test("plantInto lands below the imports and leaves the file otherwise intact", () => {
    const { content, line } = plantInto(HOST, "  const x = 1;");
    const rows = content.split("\n");
    assert.equal(rows[line - 1], "  const x = 1;", "the planted line is where it says it is");
    assert.equal(line, 4, "the plant lands after the last import");
    assert.equal(rows.length, HOST.split("\n").length + 1, "exactly one line was added");
    assert.equal(rows.filter((r) => r !== "  const x = 1;").join("\n"), HOST, "nothing else changed");
    const at = plantInto(HOST, "  const y = 2;", { at: 6 });
    assert.equal(at.line, 7, "an explicit position is honoured");
    const short = plantInto("", "  const z = 3;");
    assert.equal(short.line, 1, "an empty file plants at the first line");
  });

  test("the drill catches a bug planted in real code, with no collateral", async () => {
    const drill = await runDrill([{ abs: "/host.js", rel: "host.js", content: HOST }], { limit: 20 });
    assert.equal(drill.ok, true, drill.note);
    assert.equal(drill.host, "host.js");
    assert.ok(drill.total >= 8, `the drill should plant several specimens, planted ${drill.total}`);
    assert.equal(drill.caught, drill.total, `missed in real code: ${drill.missed.join(", ")}`);
    assert.deepEqual(drill.leaked, [], `these plants caused findings elsewhere: ${drill.leaked.join(", ")}`);
    for (const row of drill.rows) assert.ok(row.line >= 1, `${row.id} needs a planted line number`);
    assert.match(drill.note, /Nothing was written/i);
  });

  test("the drill accounts for the line every existing finding shifts to", async () => {
    // The host already carries a finding below the plant point. Inserting a line moves it down by
    // one, and the drill has to recognise it as the same finding rather than a new one — otherwise
    // every plant would look like it caused collateral damage.
    const dirty = HOST.replace("  return JSON.parse(text);", "  return eval(text);");
    const drill = await runDrill([{ abs: "/dirty.js", rel: "dirty.js", content: dirty }], { limit: 4 });
    assert.ok(drill.baseline >= 1, "the host should start with at least one finding of its own");
    assert.equal(drill.caught, drill.total, `missed: ${drill.missed.join(", ")}`);
    assert.deepEqual(drill.leaked, [], "a shifted pre-existing finding is not collateral");
  });

  test("the drill says so plainly when there is nothing to plant into", async () => {
    const none = await runDrill([{ abs: "/notes.txt", rel: "notes.txt", content: "nothing to see" }]);
    assert.equal(none.ok, false);
    assert.equal(none.total, 0);
    assert.match(none.note, /nothing to plant/i);
    const empty = await runDrill([]);
    assert.equal(empty.ok, false);
  });

  test("only single-line code specimens are drillable", () => {
    const drillable = drillSpecimens();
    assert.ok(drillable.length >= 8, `expected several drillable specimens, found ${drillable.length}`);
    for (const spec of drillable) {
      assert.equal(spec.bug.length, 1, `${spec.id} must be one line to plant`);
      assert.ok(spec.wrap !== "raw", `${spec.id} is a config file, not code to plant into`);
    }
  });

  test("the renderers say what happened without an escape byte in sight", async () => {
    const result = await runRange({ only: "sql" });
    const lines = renderRange(result);
    const text = lines.join("\n");
    assert.ok(lines.length > 3);
    assert.match(text, /\[pass\] sql-template/);
    assert.match(text, /planted bugs detected \(100%\)/);
    assert.match(text, /Out of range by design: vulnerable-dep/);
    const drill = renderDrill(await runDrill([{ abs: "/host.js", rel: "host.js", content: HOST }], { only: "sql" })).join("\n");
    assert.match(drill, /\[caught\] sql-template/);
    assert.match(drill, /nothing was written|Nothing was written/);
    for (const body of [text, drill]) {
      // The forbidden bytes are built at runtime, never typed: this suite has to stay clean of
      // them itself, which is the same rule the range output keeps.
      const control = new RegExp("[" + String.fromCharCode(27) + String.fromCharCode(0) + String.fromCharCode(7) + "]");
      assert.equal(control.test(body), false, "range output carries no raw control byte");
    }
  });

  test("the range is reachable as a tool and as a command", async () => {
    const { auditTools } = await import("../../src/tools/audit.js");
    const tool = auditTools.find((t) => t.name === "audit_range");
    assert.ok(tool, "audit_range is registered in the audit group");
    assert.equal(tool.group, "audit");
    assert.equal(tool.risk, "safe", "planting bugs in memory writes nothing, so it needs no approval");
    assert.match(tool.description, /plants/i);
    const result = await tool.run({ only: "weak", drill: false }, {});
    assert.equal(result.ok, true, result.error);
    assert.equal(result.data.faults, 0, result.output);
    assert.equal(result.data.drill, null, "drill off means no drill in the data");
    assert.match(result.summary, /range clean/);
    const bad = await tool.run({ only: "no-such-thing", drill: false }, {});
    assert.equal(bad.ok, false);
    assert.match(bad.error, /No specimen matches/);

    const { COMMANDS } = await import("../../src/repl.js");
    assert.ok(COMMANDS.some((c) => c.name.startsWith("/range")), "/range is in the command list");
  });
}
