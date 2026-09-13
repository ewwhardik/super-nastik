// Which tests can reach a change. The value of this is entirely in what it leaves out, so
// every case here is about the difference between "cannot reach it" and "cannot see whether
// it reaches it": a test that imports the change through two other files must be in the set,
// a test that shares a folder with it must not be, and a file that builds its own paths at
// run time must be named rather than silently dropped.
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createWorkspace } from "../../src/workspace.js";
import { indexFor } from "../../src/codeindex.js";
import { looksLikeTest, impactOf, narrowCommand, formatImpact, IMPACT_LIMITS } from "../../src/impact.js";
import { getTool } from "../../src/tools/index.js";

// A small project with a real shape: a leaf nothing else depends on, a middle file, a barrel,
// and four test files whose reach differs. `sums.test.js` reaches the leaf through two hops;
// `report.test.js` reaches it through the barrel; `format.test.js` cannot reach it at all.
const FILES = {
  "src/money.js": "export const round = (n) => Math.round(n * 100) / 100;\n",
  "src/cart.js": 'import { round } from "./money.js";\nexport const total = (items) => round(items.reduce((a, b) => a + b, 0));\n',
  "src/format.js": "export const pad = (text) => ` ${text} `;\n",
  "src/index.js": 'export { total } from "./cart.js";\nexport { pad } from "./format.js";\n',
  "src/report.js": 'import { total, pad } from "./index.js";\nexport const line = (items) => pad(String(total(items)));\n',
  "test/sums.test.js": 'import { total } from "../src/cart.js";\nexport const check = () => total([1, 2]);\n',
  "test/report.test.js": 'import { line } from "../src/report.js";\nexport const check = () => line([1]);\n',
  "test/format.test.js": 'import { pad } from "../src/format.js";\nexport const check = () => pad("x");\n',
  "test/helper.js": "export const near = (a, b) => Math.abs(a - b) < 0.01;\n",
  "package.json": '{ "name": "impact-fixture", "type": "module", "scripts": { "test": "node --test test/" } }\n',
};

export default function register(test, { assert }) {
  const build = async (extra = {}) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "nastik-impact-"));
    for (const [rel, body] of Object.entries({ ...FILES, ...extra })) {
      const abs = path.join(dir, rel);
      await fs.mkdir(path.dirname(abs), { recursive: true });
      await fs.writeFile(abs, body, "utf8");
    }
    const ws = await createWorkspace([dir], { stateDir: path.join(dir, ".super-nastik") });
    const index = indexFor(ws);
    index.invalidate();
    return { dir, ws, index, at: (rel) => path.join(dir, rel) };
  };
  const clean = (dir) => fs.rm(dir, { recursive: true, force: true });
  const rels = (rows) => rows.map((one) => one.rel.split(path.sep).join("/")).sort();

  test("a test is recognised by the folder it sits in or the name it was given", () => {
    assert.equal(looksLikeTest("test/sums.test.js"), true);
    assert.equal(looksLikeTest("src/cart.spec.ts"), true);
    assert.equal(looksLikeTest("pkg/__tests__/anything.js"), true);
    assert.equal(looksLikeTest("e2e/checkout.js"), true, "a folder that exists to hold tests holds tests");
    assert.equal(looksLikeTest("tests/support/build.js"), true);
    assert.equal(looksLikeTest("api/handlers_test.go"), true);
    assert.equal(looksLikeTest("api/test_parser.py"), true);
    assert.equal(looksLikeTest("src/cart.js"), false);
    assert.equal(looksLikeTest("src/latest.js"), false, "a word ending in `test` is not a test");
    assert.equal(looksLikeTest("src/protest.js"), false);
    assert.equal(looksLikeTest("testing/util.js"), false, "the folder has to be named for tests, not merely start that way");
    assert.equal(looksLikeTest(""), false);
    assert.equal(looksLikeTest(null), false);
  });

  test("a test three imports away is in the set, and a test that cannot reach the change is not", async () => {
    const { dir, ws, index, at } = await build();
    const impact = await impactOf(index, { changed: [at("src/money.js")], root: dir });
    assert.equal(impact.ok, true);
    assert.deepEqual(rels(impact.tests), ["test/report.test.js", "test/sums.test.js"]);
    const byRel = new Map(impact.tests.map((one) => [one.rel.split(path.sep).join("/"), one]));
    assert.equal(byRel.get("test/sums.test.js").hops, 2, "money.js ← cart.js ← the test");
    assert.equal(byRel.get("test/report.test.js").hops, 4, "money ← cart ← index ← report ← the test");
    assert.deepEqual(impact.skipped.map((one) => one.split(path.sep).join("/")).sort(),
      ["test/format.test.js", "test/helper.js"],
      "the files left out are named, not counted");
    assert.equal(impact.tests[0].rel.split(path.sep).join("/"), "test/sums.test.js",
      "nearest first, because that is the one to read when it fails");
    assert.ok(impact.scanned >= 9, `expected the whole fixture to be scanned, got ${impact.scanned}`);
    await clean(dir);
    ws.close?.();
  });

  test("a changed test file is in its own set, and says so", async () => {
    const { dir, index, at } = await build();
    const impact = await impactOf(index, { changed: [at("test/format.test.js")], root: dir });
    assert.deepEqual(rels(impact.tests), ["test/format.test.js"]);
    assert.equal(impact.tests[0].changed, true);
    assert.equal(impact.tests[0].hops, 0);
    assert.match(formatImpact(impact), /changed itself/);
    await clean(dir);
  });

  test("two changed files give the union of what reaches either", async () => {
    const { dir, index, at } = await build();
    const impact = await impactOf(index, { changed: [at("src/money.js"), at("src/format.js")], root: dir });
    assert.deepEqual(rels(impact.tests),
      ["test/format.test.js", "test/report.test.js", "test/sums.test.js"]);
    assert.deepEqual(impact.skipped.map((one) => one.split(path.sep).join("/")), ["test/helper.js"]);
    await clean(dir);
  });

  test("a require() with a written specifier is an edge; one built at run time is a blind spot", async () => {
    const { dir, index, at } = await build({
      "test/legacy.test.cjs": 'const { round } = require("../src/money.js");\nmodule.exports = () => round(1.005);\n',
      "test/dynamic.test.js": "const load = (name) => require(name);\nexport const check = () => load(\"../src/money.js\");\n",
    });
    const impact = await impactOf(index, { changed: [at("src/money.js")], root: dir });
    assert.ok(rels(impact.tests).includes("test/legacy.test.cjs"),
      "a CommonJS test reaches the change through require()");
    assert.ok(!rels(impact.tests).includes("test/dynamic.test.js"),
      "an unresolvable specifier cannot draw an edge, and a guessed edge would be worse");
    const blind = impact.blind.map((one) => `${one.rel.split(path.sep).join("/")}:${one.line}`);
    assert.deepEqual(blind, ["test/dynamic.test.js:1"],
      "the file left out because of it is named, and the files already in the set are not");
    assert.match(impact.blind[0].why, /require\(\) call with a specifier built at run time/);
    const text = formatImpact(impact);
    assert.match(text, /Left out, but loading code in a way this graph cannot follow/);
    assert.match(text, /a path into the change could be hidden there/);
    await clean(dir);
  });

  test("a file the index cannot read is named as untraceable rather than left out quietly", async () => {
    const { dir, index, at } = await build({ "src/rates.json": '{ "vat": 0.2 }\n' });
    const both = await impactOf(index, { changed: [at("src/money.js"), at("src/rates.json")], root: dir });
    assert.equal(both.ok, true);
    assert.deepEqual(both.opaque.map((one) => `${one.rel.split(path.sep).join("/")} ${one.why}`),
      ["src/rates.json is not JavaScript, TypeScript, Python, Go or Rust"]);
    assert.match(formatImpact(both), /Changed, but not traceable from here/);

    const only = await impactOf(index, { changed: [at("src/rates.json")], root: dir });
    assert.equal(only.ok, false, "when nothing that changed is in the graph there is no honest set");
    assert.match(only.reason, /nothing that changed is in the import graph/);
    assert.match(only.reason, /src[\\/]rates\.json is not JavaScript, TypeScript, Python, Go or Rust/);
    assert.match(formatImpact(only), /^The impacted set could not be worked out/);
    await clean(dir);
  });

  test("a project too large for the graph is a refusal, not a partial answer", async () => {
    const { dir, index, at } = await build();
    const impact = await impactOf(index, { changed: [at("src/money.js")], root: dir, maxFiles: 3 });
    assert.equal(impact.ok, false);
    assert.match(impact.reason, /more than 3 source files/);
    assert.equal(impact.tests, undefined, "a partial set would be read as the whole one");
    await clean(dir);
  });

  test("nothing named as changed is a refusal with a reason", async () => {
    const { dir, index } = await build();
    const impact = await impactOf(index, { changed: [], root: dir });
    assert.equal(impact.ok, false);
    assert.match(impact.reason, /nothing was named as changed/);
    await clean(dir);
  });

  test("the narrowed command keeps the runner and its flags and replaces the paths", () => {
    const files = ["test/sums.test.js", "test/report.test.js"];
    const node = narrowCommand({ command: "npm test", behind: "node --test test/", runner: "node", files });
    assert.equal(node.ok, true);
    assert.equal(node.command, "node --test test/sums.test.js test/report.test.js",
      "the folder the command was pointing at is replaced, not added to");
    assert.deepEqual(node.dropped, ["test/"]);

    const vitest = narrowCommand({ command: "npx vitest run src", runner: "vitest", files });
    assert.equal(vitest.command, "npx vitest run test/sums.test.js test/report.test.js",
      "`run` is a subcommand: dropping it would turn one pass into a watcher");

    const valued = narrowCommand({
      command: "node --test --test-reporter tap --test-concurrency 4 test/**/*.test.js",
      runner: "node", files: ["test/a.test.js"],
    });
    assert.equal(valued.command, "node --test --test-reporter tap --test-concurrency 4 test/a.test.js",
      "a flag's value is not a path, however much the next token looks like one");

    const py = narrowCommand({ command: "python3 -m pytest -q tests", runner: "pytest", files: ["tests/test_cart.py"] });
    assert.equal(py.command, "python3 -m pytest -q tests/test_cart.py");

    const folder = narrowCommand({ command: "npm test", behind: "node --test unit", runner: "node", files: ["unit/a.test.js"] });
    assert.equal(folder.command, "node --test unit/a.test.js",
      "a folder written without a trailing slash is still a folder the run was pointed at");

    const local = narrowCommand({ command: "node node_modules/.bin/jest --ci src", runner: "jest", files: ["test/a.test.js"] });
    assert.equal(local.command, "node node_modules/.bin/jest --ci test/a.test.js",
      "the runner named by its path is the runner, not a test path to replace");

    const spaced = narrowCommand({ command: "npx jest", runner: "jest", files: ["test/my tests/a.test.js"] });
    assert.equal(spaced.command, 'npx jest "test/my tests/a.test.js"');
  });

  test("a command this cannot rebuild is refused rather than guessed at", () => {
    const files = ["test/a.test.js"];
    const shell = narrowCommand({ command: "npm test", behind: "npm run build && node --test test/", runner: "node", files });
    assert.equal(shell.ok, false);
    assert.match(shell.reason, /shell line rather than a single command/);

    const unknown = narrowCommand({ command: "make check", runner: "unknown", files });
    assert.equal(unknown.ok, false);
    assert.match(unknown.reason, /not one this can identify/);

    const other = narrowCommand({ command: "cargo test", runner: "cargo", files });
    assert.match(other.reason, /cargo, which this cannot point at particular files/);

    const bench = narrowCommand({ command: "npx vitest bench", runner: "vitest", files });
    assert.equal(bench.ok, false);
    assert.match(bench.reason, /runs vitest bench, which does something other than run a list of test files/,
      "a subcommand that is not a file selector would be turned into a different run entirely");
    assert.equal(narrowCommand({ command: "npx vitest related src/a.js", runner: "vitest", files }).ok, false);

    assert.match(narrowCommand({ command: "", runner: "node", files }).reason, /no test command to narrow/);
    assert.match(narrowCommand({ command: "node --test", runner: "node", files: [] }).reason, /no file was given/);
    assert.match(narrowCommand({ command: "--test", runner: "node", files }).reason, /nothing in "--test" names a runner/);
  });

  test("the report leads with the set and carries the limits", async () => {
    const { dir, index, at } = await build();
    const impact = await impactOf(index, { changed: [at("src/money.js")], root: dir });
    const text = formatImpact(impact);
    assert.match(text.split("\n")[0], /^2 test files can reach this change, of 4 in \d+ source files\.$/);
    assert.match(text, /test[\\/]sums\.test\.js {2}\(2 imports away\)/);
    assert.match(text, /Not run, because nothing in them reaches these files:/);
    assert.match(text, /test[\\/]format\.test\.js/);
    assert.match(IMPACT_LIMITS, /not a prediction/);
    assert.match(IMPACT_LIMITS, /run the whole suite/);
    await clean(dir);

    // A leaf with one test of its own, because everything in the shared fixture is reached
    // by `report.test.js` through the barrel.
    const solo = await build({
      "src/tax.js": "export const vat = (n) => n * 0.2;\n",
      "test/tax.test.js": 'import { vat } from "../src/tax.js";\nexport const check = () => vat(10);\n',
    });
    const one = formatImpact(await impactOf(solo.index, { changed: [solo.at("src/tax.js")], root: solo.dir }));
    assert.match(one, /^1 test file can reach this change/, "one file is not `1 test files`");
    await clean(solo.dir);
  });

  test("the tool narrows the run to the tests it named, and says what it left out", async () => {
    const { dir, ws, at } = await build();
    const asked = [];
    const ctx = {
      ws, config: {}, signal: null,
      approve: async (request) => { asked.push(request); return "once"; },
      changedThisTurn: () => ["src/money.js"],
    };
    const result = await getTool("impacted_tests").run({ run: false }, ctx);
    assert.equal(result.ok, true);
    assert.equal(asked.length, 0, "run: false runs nothing, so there is nothing to approve");
    assert.match(result.output, /^Narrowed to 2 test files\./);
    assert.match(result.output, /\$ node --test test[\\/]sums\.test\.js test[\\/]report\.test\.js/);
    assert.match(result.output, /Not run, because nothing in them reaches these files/);
    assert.match(result.output, /not a prediction/);
    assert.equal(result.data.narrowed, true);
    assert.equal(result.data.ran, false);
    assert.equal(result.data.tests, 2);
    assert.equal(at("src/money.js").endsWith("money.js"), true);
    await clean(dir);
  });

  test("the tool runs the narrowed command and reports the failures in it", async () => {
    const { dir, ws } = await build({
      "src/discount.js": "export const off = (n) => n - 1;\n",
      "test/sums.test.js": [
        'import test from "node:test";',
        'import assert from "node:assert/strict";',
        'import { total } from "../src/cart.js";',
        'import { off } from "../src/discount.js";',
        'test("totals add up", () => { assert.equal(off(total([1, 2])), 4); });',
        "",
      ].join("\n"),
      "test/format.test.js": [
        'import test from "node:test";',
        'import assert from "node:assert/strict";',
        'import { pad } from "../src/format.js";',
        'test("padding never runs here", () => { assert.equal(pad("x"), "nope"); });',
        "",
      ].join("\n"),
    });
    const ctx = {
      ws, config: {}, signal: null,
      approve: async () => "once",
      changedThisTurn: () => ["src/discount.js"],
    };
    const result = await getTool("impacted_tests").run({}, ctx);
    assert.equal(result.ok, false, "the impacted test fails, so the tool reports a failure");
    assert.match(result.output, /^Narrowed to 1 test file\./);
    assert.match(result.output, /\$ node --test test[\\/]sums\.test\.js$/m,
      "and the run names that one file, not the folder it sits in");
    assert.match(result.output, /totals add up/);
    assert.ok(!/padding never runs here/.test(result.output),
      "the test that cannot reach the change was never run, so its failure is not in the output");
    assert.equal(result.data.narrowed, true);
    assert.equal(result.data.ran, true);
    assert.equal(result.data.tests, 1);
    assert.equal(result.data.failed, 1);
    await clean(dir);
  });

  test("a change no test reaches runs nothing and says the suite would prove nothing", async () => {
    const { dir, ws } = await build({ "src/orphan.js": "export const unused = () => 1;\n" });
    const asked = [];
    const ctx = {
      ws, config: {}, signal: null,
      approve: async (request) => { asked.push(request); return "once"; },
      changedThisTurn: () => ["src/orphan.js"],
    };
    const result = await getTool("impacted_tests").run({}, ctx);
    assert.equal(result.ok, true);
    assert.equal(asked.length, 0, "nothing ran, so nothing was put to the user");
    assert.match(result.output, /^0 test files can reach this change/);
    assert.match(result.output, /Nothing was run/);
    assert.match(result.output, /Either write a test for this code/);
    assert.equal(result.data.ran, false);
    await clean(dir);
  });

  test("a suite that cannot be narrowed runs whole, and the first line says so", async () => {
    const { dir, ws } = await build({
      "package.json": '{ "name": "impact-fixture", "type": "module", "scripts": { "test": "node harness.js" } }\n',
      "harness.js": 'process.stdout.write("1..0\\n# pass 0\\n");\n',
    });
    const asked = [];
    const ctx = {
      ws, config: {}, signal: null,
      approve: async (request) => { asked.push(request); return "once"; },
      changedThisTurn: () => ["src/money.js"],
    };
    const result = await getTool("impacted_tests").run({ run: false }, ctx);
    assert.match(result.output, /^The whole suite is running, because the run could not be narrowed:/);
    assert.match(result.output, /not one this can identify/);
    assert.match(result.output, /\$ npm run test\b/,
      "the whole suite runs by the command as detected, not a rebuilt one");
    assert.equal(result.data.narrowed, false);
    await clean(dir);
  });

  test("the tool refuses honestly when there is nothing to trace from", async () => {
    const { dir, ws } = await build();
    const ctx = { ws, config: {}, signal: null, approve: async () => "once", changedThisTurn: () => [] };
    const empty = await getTool("impacted_tests").run({}, ctx);
    assert.equal(empty.ok, false);
    assert.match(empty.output, /Nothing has been written in this turn/);
    assert.match(empty.output, /use run_tests to run the whole suite/);

    const gone = await getTool("impacted_tests").run({ paths: ["src/nope.js"] }, ctx);
    assert.equal(gone.ok, false);
    assert.match(gone.output, /None of the paths given could be read/);
    assert.match(gone.output, /no such file/);
    await clean(dir);
  });

  test("a path that cannot be read is named beside the ones that could", async () => {
    const { dir, ws } = await build();
    const ctx = { ws, config: {}, signal: null, approve: async () => "once", changedThisTurn: () => [] };
    const result = await getTool("impacted_tests").run(
      { paths: ["src/money.js", "src/vanished.js"], run: false }, ctx);
    assert.equal(result.ok, true);
    assert.match(result.output, /Narrowed to 2 test files/);
    assert.match(result.output, /Not traced, because they could not be read: src[\\/]vanished\.js \(no such file\)/);
    await clean(dir);
  });
}
