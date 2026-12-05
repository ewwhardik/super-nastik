// The test-driven repair loop, tested on the output seven real runners produce. Every fixture
// here is text a runner actually prints, kept in the shape it prints it: the nested TAP block
// node writes for a failing subtest, the bullet and chevron path jest writes, the summary
// mocha writes before its own failure list. A parser that only works on tidied output is a
// parser that reports nothing on the day it matters.
//
// The other half is the loop's memory. A run compared with the run before it is the only way
// to tell a fix from a coincidence, and the only way to notice that three attempts have
// produced the same failure and a fourth will too.
import { createWorkspace } from "../../src/workspace.js";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  detectRunner, parseFailures, signatureOf, compareRuns, recordRun,
  formatFailures, formatProgress, formatRun, historyFor, resetTestRuns, RUNNER_LABELS,
} from "../../src/testrun.js";
import { getTool } from "../../src/tools/index.js";

const NODE = `TAP version 13
# Subtest: math
    # Subtest: adds numbers
    not ok 1 - adds numbers
      ---
      duration_ms: 1.2
      location: '/repo/test/math.test.js:12:3'
      failureType: 'testCodeFailure'
      error: |-
        Expected values to be strictly equal:

        3 !== 4
      code: 'ERR_ASSERTION'
      expected: 4
      actual: 3
      stack: |-
        TestContext.<anonymous> (/repo/test/math.test.js:12:3)
        node:internal/test_runner/test:100:5
      ...
    1..1
not ok 1 - math
  ---
  duration_ms: 2.5
  failureType: 'subtestsFailed'
  error: '1 subtest failed'
  ...
1..1
# tests 2
# pass 0
# fail 2
# skipped 0
`;

const JEST = `FAIL  src/cart.test.js
  ● Cart › totals › adds tax to the subtotal

    expect(received).toBe(expected)

    Expected: 110
    Received: 100

      at Object.<anonymous> (src/cart.test.js:15:24)

  ● Cart › totals › rejects a negative quantity

    TypeError: Cannot read properties of undefined (reading 'qty')

      at Cart.add (src/cart.js:22:18)
      at Object.<anonymous> (src/cart.test.js:21:8)

Tests:       2 failed, 5 passed, 7 total
`;

const VITEST = ` FAIL  test/sum.spec.ts > sum > adds two numbers
AssertionError: expected 3 to be 4
 ❯ test/sum.spec.ts:9:20

 FAIL  test/load.spec.ts
Error: Cannot find module './missing.js'
 ❯ test/load.spec.ts:1:1

 Test Files  2 failed (2)
      Tests  1 failed | 3 passed (4)
`;

const MOCHA = `  parser
    1) reads a header

  4 passing (32ms)
  1 failing

  1) parser
       reads a header:

      AssertionError: expected 'a' to equal 'b'
      + expected - actual

      -a
      +b

      at Context.<anonymous> (test/parser.test.js:18:22)
`;

const PYTEST = `============================= test session starts ==============================
collected 6 items

=================================== FAILURES ===================================
____________________________ test_withdraw_too_much ____________________________

    def test_withdraw_too_much():
        account = Account(10)
>       assert account.withdraw(20) == 10
E       AssertionError: assert -10 == 10

tests/test_bank.py:14: AssertionError
=========================== short test summary info ============================
FAILED tests/test_bank.py::test_withdraw_too_much - AssertionError: assert -10 == 10
========================= 1 failed, 5 passed in 0.12s ==========================
`;

const GO = `=== RUN   TestAdd
--- FAIL: TestAdd (0.00s)
    math_test.go:11: Add(1, 2) = 4, want 3
=== RUN   TestSub
--- PASS: TestSub (0.00s)
=== RUN   TestTable/negative
--- FAIL: TestTable/negative (0.00s)
    math_test.go:24: got -1, want 1
FAIL
FAIL    example.com/calc        0.203s
`;

const CARGO = `running 3 tests
test tests::adds ... FAILED
test tests::subtracts ... ok
test tests::divides ... FAILED

failures:

---- tests::adds stdout ----
thread 'tests::adds' panicked at src/lib.rs:42:9:
assertion \`left == right\` failed
  left: 4
  right: 3

---- tests::divides stdout ----
thread 'tests::divides' panicked at 'attempt to divide by zero', src/lib.rs:50:9

failures:
    tests::adds
    tests::divides

test result: FAILED. 1 passed; 2 failed; 0 ignored; 0 measured; 0 filtered out
`;

export default function register(test, { assert }) {
  const read = (text, extra = {}) => parseFailures(text, { ok: false, ...extra });
  const only = (text, extra = {}) => {
    const run = read(text, extra);
    assert.equal(run.failures.length >= 1, true, "at least one failure was expected here");
    return run.failures[0];
  };

  test("each runner is recognised by what it prints, not by what it was asked to be", () => {
    const seen = {
      node: NODE, jest: JEST, vitest: VITEST, mocha: MOCHA, pytest: PYTEST, go: GO, cargo: CARGO,
    };
    for (const [name, text] of Object.entries(seen)) {
      assert.equal(detectRunner(text), name, `${name} output should be read as ${name}`);
    }
    assert.equal(detectRunner("", "npx vitest run"), "vitest", "the command answers when the output cannot");
    assert.equal(detectRunner("something else entirely", "npm test"), "unknown",
      "npm test says nothing about the runner behind it, and a guess here would be a lie");
    assert.equal(RUNNER_LABELS.unknown, "an unrecognised runner");
  });

  test("node's TAP gives the file, the line, the values, and the suite around the test", () => {
    const run = read(NODE);
    assert.equal(run.failures.length, 1, "the parent whose child failed is not a second failure");
    const one = run.failures[0];
    assert.equal(one.file, "/repo/test/math.test.js");
    assert.equal(one.line, 12);
    assert.equal(one.suite, "math");
    assert.equal(one.name, "adds numbers");
    assert.equal(one.expected, "4");
    assert.equal(one.actual, "3");
    assert.match(one.message, /strictly equal/);
    assert.equal(run.counts.failed, 1,
      "node counts the parent as a failing test; the count and the list have to agree");
    assert.equal(run.counts.total, 1);
  });

  test("jest's bullet path becomes a suite and a name, and its frame skips the code under test", () => {
    const run = read(JEST);
    assert.equal(run.failures.length, 2);
    assert.equal(run.failures[0].suite, "Cart > totals");
    assert.equal(run.failures[0].name, "adds tax to the subtotal");
    assert.equal(run.failures[0].file, "src/cart.test.js");
    assert.equal(run.failures[0].line, 15);
    assert.equal(run.failures[0].expected, "110");
    assert.equal(run.failures[0].actual, "100");
    assert.equal(run.failures[1].file, "src/cart.js",
      "the first project frame is where it threw, which is the line worth opening");
    assert.deepEqual(run.counts, { passed: 5, failed: 2, skipped: null, total: 7 });
  });

  test("vitest's compared values are read out of its sentence, and a file that never loaded is still named", () => {
    const run = read(VITEST);
    assert.equal(run.failures.length, 2);
    assert.equal(run.failures[0].expected, "4");
    assert.equal(run.failures[0].actual, "3");
    assert.equal(run.failures[0].line, 9);
    assert.equal(run.failures[1].name, "test/load.spec.ts did not load",
      "a file with no test name after it did not get as far as a test");
    assert.match(run.failures[1].message, /Cannot find module/);
    assert.equal(run.counts.total, 4);
  });

  test("mocha's failure list is read after its summary, not from the tree above it", () => {
    const one = only(MOCHA);
    assert.equal(one.suite, "parser");
    assert.equal(one.name, "reads a header",
      "the numbered marker in the running tree would otherwise swallow the summary under it");
    assert.equal(one.file, "test/parser.test.js");
    assert.equal(one.line, 18);
    assert.equal(one.expected, "b");
    assert.equal(one.actual, "a");
  });

  test("pytest's two accounts of one failure are read as one", () => {
    const run = read(PYTEST);
    assert.equal(run.failures.length, 1, "the summary line and the long form are the same failure");
    assert.equal(run.failures[0].file, "tests/test_bank.py");
    assert.equal(run.failures[0].line, 14, "only the long form has the line");
    assert.equal(run.failures[0].name, "test_withdraw_too_much");
    assert.match(run.failures[0].message, /assert -10 == 10/);
    assert.equal(run.counts.passed, 5);
  });

  test("go test counts what passed as well as what failed, and keeps a subtest's path", () => {
    const run = read(GO);
    assert.equal(run.failures.length, 2);
    assert.equal(run.failures[0].file, "math_test.go");
    assert.equal(run.failures[0].line, 11);
    assert.equal(run.failures[0].message, "Add(1, 2) = 4, want 3");
    assert.equal(run.failures[1].suite, "TestTable");
    assert.deepEqual(run.counts, { passed: 1, failed: 2, skipped: 0, total: 3 });
  });

  test("cargo's panic gives the place, and left and right are reported the way round they mean", () => {
    const run = read(CARGO);
    assert.equal(run.failures.length, 2);
    assert.equal(run.failures[0].file, "src/lib.rs");
    assert.equal(run.failures[0].line, 42);
    assert.equal(run.failures[0].expected, "3", "right is what the test asked for");
    assert.equal(run.failures[0].actual, "4", "left is what the code produced");
    assert.equal(run.failures[1].message, "attempt to divide by zero",
      "the older panic format quotes its message instead of putting it on the next line");
    assert.deepEqual(run.counts, { passed: 1, failed: 2, skipped: 0, total: 3 });
  });

  test("an output no parser here knows is never reported as a pass", () => {
    const run = parseFailures("the harness fell over before it started\n", { command: "make test", ok: false });
    assert.equal(run.runner, "unknown");
    assert.equal(run.parsed, false);
    assert.equal(run.ok, false);
    assert.deepEqual(run.failures, []);
    assert.match(formatFailures(run), /not in a shape this reader knows/,
      "silence about failures has to be said as silence, or it reads as a clean run");

    const crashed = parseFailures("TAP version 13\n# fail 0\n", { ok: false });
    assert.match(formatFailures(crashed), /no individual test failure could be read/,
      "a runner that failed without failing a test is a crash, and saying so is the useful answer");
  });

  test("more failures than the limit are counted rather than printed", () => {
    const many = Array.from({ length: 14 }, (_, at) =>
      `--- FAIL: TestOne${at} (0.00s)\n    a_test.go:${at + 1}: not equal`).join("\n");
    const run = parseFailures(`${many}\nFAIL\n`, { ok: false, limit: 4 });
    assert.equal(run.failures.length, 4);
    assert.equal(run.hidden, 10);
    assert.equal(run.total, 14);
    assert.match(formatFailures(run), /and 10 more failures/);
  });

  test("a failure keeps its identity when an edit above it moves its line", () => {
    const before = { name: "adds numbers", file: "test/math.test.js", line: 12 };
    const after = { name: "adds numbers", file: "./test/math.test.js", line: 46 };
    assert.equal(signatureOf(before), signatureOf(after),
      "the same test, further down the file, is not a new failure");
    assert.notEqual(signatureOf(before), signatureOf({ ...before, name: "adds strings" }));
    assert.equal(signatureOf({ name: "slow one (12ms)", file: "a.js" }), signatureOf({ name: "slow one", file: "a.js" }),
      "a runner's own timing is not part of the test's name");
  });

  const run = (names, ok = false) => ({
    runner: "node",
    label: "node --test",
    parsed: true,
    ok,
    counts: { passed: 3, failed: names.length, skipped: 0, total: 3 + names.length },
    failures: names.map((name) => ({ name, file: "test/a.js", line: 1, suite: "", message: "not equal", expected: "1", actual: "2" })),
    hidden: 0,
    total: names.length,
  });

  test("two runs of one command are compared by failure, not by count", () => {
    const change = compareRuns(run(["a", "b"]), run(["b", "c"]));
    assert.deepEqual(change.fixed, ["test/a.js|a"]);
    assert.deepEqual(change.appeared, ["test/a.js|c"]);
    assert.deepEqual(change.remaining, ["test/a.js|b"]);
    const still = compareRuns(run(["a", "b"]), run(["a", "b"]));
    assert.deepEqual([still.fixed.length, still.appeared.length], [0, 0],
      "two failures out and two in is not the same as nothing having happened");
  });

  test("the loop is told what its last edit did, in the words that follow from it", () => {
    const history = [];
    const ladder = [
      [["a", "b"], "first"],
      [["a", "b"], "same"],
      [["a", "b"], "stalled"],
      [["a"], "progress"],
      [["a", "c"], "worse"],
      [["c", "d"], "mixed"],
      [[], "green"],
    ];
    let last = null;
    for (const [names, expected] of ladder) {
      last = recordRun(history, run(names, names.length === 0));
      assert.equal(last.verdict, expected, `[${names.join(", ")}] should read as ${expected}`);
    }
    assert.equal(last.attempt, 7);
    assert.equal(history.length, 7, "every attempt is kept, and the verdict comes from the run of them");
  });

  test("the words for each verdict tell the model what to do, and only one of them says ask", () => {
    const history = [];
    recordRun(history, run(["a", "b"]));
    recordRun(history, run(["a", "b"]));
    const stuck = recordRun(history, run(["a", "b"]));
    const text = formatProgress(stuck);
    assert.match(text, /Attempt 3: 2 failures unchanged\./);
    assert.match(text, /survived three runs/);
    assert.match(text, /ask the user/, "the third identical run is the one place asking beats another guess");
    assert.match(text, /the test may be right and the code wrong/);

    const worse = recordRun(history, run(["a", "b", "c"]));
    assert.match(formatProgress(worse), /fixed nothing and broke tests that were passing/);
    assert.match(formatProgress(worse), /1 failure new since it/);
  });

  test("a failure that has been failing since the first attempt is named as such", () => {
    const history = [];
    recordRun(history, run(["a"]));
    recordRun(history, run(["a", "b"]));
    const third = recordRun(history, run(["a", "b"]));
    assert.equal(third.oldest.key, "test/a.js|a");
    assert.equal(third.oldest.since, 1);
    assert.match(formatProgress(third), /failing since attempt 1/);
  });

  test("a green run says what it does not cover, and a failing one does not repeat it", () => {
    const history = [];
    const green = recordRun(history, run([], true));
    const text = formatRun(run([], true), green);
    assert.match(text, /says nothing about the ones nobody has written/);
    const red = recordRun(history, run(["a"]));
    assert.ok(!formatRun(run(["a"]), red).includes("nobody has written"),
      "that caveat is about a pass, and printing it under failures would be noise");
  });

  test("history is kept per command and per session, and can be cleared", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "nastik-loop-"));
    const ws = await createWorkspace([dir], { stateDir: path.join(dir, ".super-nastik") });
    const other = await createWorkspace([dir], { stateDir: path.join(dir, ".super-nastik") });
    recordRun(historyFor(ws, "npm test"), run(["a"]));
    assert.equal(historyFor(ws, "npm test").length, 1);
    assert.equal(historyFor(ws, "npm run test:unit").length, 0,
      "a different command is a different loop, and comparing across the two would invent progress");
    assert.equal(historyFor(other, "npm test").length, 0, "one session's attempts are not another's");
    resetTestRuns(ws);
    assert.equal(historyFor(ws, "npm test").length, 0);
    await fs.rm(dir, { recursive: true, force: true });
  });

  // The tool, on a real project, with the real node test runner. Everything above works on
  // text that was pasted in; this is the only place that proves the text ever arrives.
  const project = async (body) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "nastik-tests-"));
    await fs.mkdir(path.join(dir, "test"), { recursive: true });
    await fs.writeFile(path.join(dir, "package.json"),
      JSON.stringify({ name: "sample", private: true, type: "module", scripts: { test: "node --test test/" } }, null, 2));
    await fs.writeFile(path.join(dir, "test", "sample.test.js"), body, "utf8");
    const ws = await createWorkspace([dir], { stateDir: path.join(dir, ".super-nastik") });
    resetTestRuns(ws);
    return { dir, ws, ctx: { ws, config: {}, signal: null, approve: async () => "once" } };
  };

  const FAILING = `import assert from "node:assert/strict";
import { test } from "node:test";

test("adds numbers", () => { assert.equal(1 + 1, 3); });
test("subtracts numbers", () => { assert.equal(2 - 1, 1); });
`;

  test("run_tests runs the project's own tests and hands back the line that failed", async () => {
    const { dir, ws, ctx } = await project(FAILING);
    const tool = getTool("run_tests");
    const command = `"${process.execPath}" --test`;
    const first = await tool.run({ command }, ctx);
    assert.equal(first.ok, false, "one of those two tests cannot pass");
    assert.equal(first.data.runner, "node", "the runner was recognised from what it printed");
    assert.equal(first.data.failed, 1);
    assert.equal(first.data.passed, 1);
    assert.equal(first.data.attempt, 1);
    assert.equal(first.data.verdict, "first");
    assert.match(first.output, /sample\.test\.js:4/, "the file and the line, from a stack it read itself");
    assert.match(first.output, /adds numbers/);
    assert.match(first.output, /wanted 3, got 2/);
    assert.match(first.output, /Read the failing test itself/);

    // The same wrong code again: the loop has to notice that nothing moved.
    const second = await tool.run({ command }, ctx);
    assert.equal(second.data.verdict, "same");
    assert.match(second.output, /Attempt 2: 1 failure unchanged\./);
    assert.match(second.output, /Nothing changed/);

    await fs.writeFile(path.join(dir, "test", "sample.test.js"), FAILING.replace("1 + 1, 3", "1 + 1, 2"), "utf8");
    const third = await tool.run({ command }, ctx);
    assert.equal(third.ok, true);
    assert.equal(third.data.verdict, "green");
    assert.equal(third.data.fixed, 1, "the failure that went away is named as fixed, not merely absent");
    assert.match(third.output, /says nothing about the ones nobody has written/);
    resetTestRuns(ws);
    await fs.rm(dir, { recursive: true, force: true });
  });

  test("the test command is found from the project's manifest when nobody names one", async () => {
    const { dir, ctx } = await project(FAILING);
    const shown = await getTool("run_tests").preview({}, ctx);
    assert.equal(shown, "$ npm run test",
      "the manifest's own test script is what a project means by running its tests");
    await fs.rm(dir, { recursive: true, force: true });
  });

  test("a filter is checked before it is spliced into a command line", async () => {
    const { dir, ctx } = await project(FAILING);
    const tool = getTool("run_tests");
    const refused = await tool.run({ command: "npm test", filter: 'x"; rm -rf /; echo "' }, ctx);
    assert.equal(refused.ok, false);
    assert.match(refused.output, /shell punctuation/,
      "a test name is text; punctuation that ends a command is not a test name anybody wrote");

    const spliced = await tool.preview({ command: "npm test", filter: "adds numbers" }, ctx);
    assert.equal(spliced, '$ npm test -- --test-name-pattern "adds numbers"',
      "the flag belongs to the runner behind the script, and it has to get past npm to reach it");

    const unknown = await tool.run({ command: "make check", filter: "adds numbers" }, ctx);
    assert.equal(unknown.ok, false);
    assert.match(unknown.output, /could not be identified/,
      "a filter guessed at is a command line guessed at, and that is not a guess worth making");
    await fs.rm(dir, { recursive: true, force: true });
  });
}
