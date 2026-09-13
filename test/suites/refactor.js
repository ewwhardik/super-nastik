// Renaming and moving on the index. Every case here is a file where the old name also
// appears somewhere a textual replace would hit and must not: a comment, a string, a
// property, a shadowing local, an aliased import. A suite that only checked the happy line
// would pass on a tool that broke all five, so the fixtures carry them deliberately.
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createWorkspace } from "../../src/workspace.js";
import { indexFor } from "../../src/codeindex.js";
import { planRename, planMove, formatPlan, applyEdits, checkName, rebase } from "../../src/refactor.js";
import { getTool } from "../../src/tools/index.js";

const CART = `export function total(items) {
  const count = items.length;
  return count;
}
export const rate = 0.2;
// total is only a word in this comment
const label = "total";
export function summary(items) {
  return { total: total(items), label };
}
export function inner() {
  const total = 1;
  return { total };
}
`;

const BILL = `import { total, rate } from "./cart.js";
import { total as sum } from "./cart.js";
export { total } from "./cart.js";
export function bill(items) {
  return total(items) * rate + sum(items);
}
`;

export default function register(test, { assert }) {
  const build = async (files = {}) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "nastik-refactor-"));
    const written = { "cart.js": CART, "bill.js": BILL, ...files };
    for (const [rel, body] of Object.entries(written)) {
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
  const nextOf = (plan, rel) => plan.files.find((file) => file.rel === rel)?.next ?? null;

  test("a new name has to be one JavaScript would accept", () => {
    assert.equal(checkName("subtotal"), null);
    assert.equal(checkName("$_a1"), null);
    assert.equal(checkName("type"), null, "a contextual word is a legal identifier");
    assert.match(checkName(""), /Give the new name/);
    assert.match(checkName("two words"), /not a legal identifier/);
    assert.match(checkName("1st"), /not a legal identifier/);
    assert.match(checkName("class"), /reserved word/);
  });

  test("edits are spliced from the end, so one replacement cannot move the next", () => {
    const text = "aaa bbb ccc";
    const out = applyEdits(text, [
      { start: 0, end: 3, text: "longer" },
      { start: 8, end: 11, text: "x" },
    ]);
    assert.equal(out, "longer bbb x");
  });

  test("a rename touches the declaration and its resolved uses, and nothing that only looks like one", async () => {
    const { dir, index, at } = await build();
    const plan = await planRename(index, { abs: at("cart.js"), name: "total", to: "subtotal", line: 1 });
    assert.equal(plan.ok, true);
    const next = nextOf(plan, "cart.js");
    assert.match(next, /export function subtotal\(items\)/);
    assert.match(next, /\/\/ total is only a word in this comment/, "a comment is not code");
    assert.match(next, /const label = "total";/, "a string is not code");
    assert.match(next, /return \{ total: subtotal\(items\), label \};/,
      "the property keeps its name; only the call moved");
    assert.match(next, /const total = 1;\n {2}return \{ total \};/,
      "the local inside inner() shadows the export and is a different binding entirely");
    await clean(dir);
  });

  test("a name declared twice is a question, not a guess", async () => {
    const { dir, index, at } = await build();
    const plan = await planRename(index, { abs: at("cart.js"), name: "total", to: "subtotal" });
    assert.equal(plan.ok, false);
    assert.match(plan.refusal, /declares total 2 times/);
    assert.match(plan.refusal, /Name the one you mean with line/);
    assert.deepEqual(plan.candidates.map((one) => one.line), [1, 12]);

    const wrong = await planRename(index, { abs: at("cart.js"), name: "total", to: "subtotal", line: 7 });
    assert.equal(wrong.ok, false);
    assert.match(wrong.refusal, /declares total at line 1, line 12, not at line 7/);
    await clean(dir);
  });

  test("shorthand grows a property name, because one token was standing in for two", async () => {
    const { dir, index, at } = await build();
    const plan = await planRename(index, { abs: at("cart.js"), name: "total", to: "count2", line: 12 });
    assert.equal(plan.ok, true);
    assert.equal(plan.counts.importers, 0, "an inner local does not leave the file, whatever the module exports");
    assert.match(nextOf(plan, "cart.js"), /const count2 = 1;\n {2}return \{ total: count2 \};/);
    await clean(dir);
  });

  test("a destructuring pattern binds by the property's name, so it is expanded too", async () => {
    const { dir, index, at } = await build({
      "read.js": "export function read(row) {\n  const { total, rate } = row;\n  return total + rate;\n}\n",
    });
    const plan = await planRename(index, { abs: at("read.js"), name: "total", to: "amount", line: 2 });
    assert.equal(plan.ok, true);
    assert.match(nextOf(plan, "read.js"), /const \{ total: amount, rate \} = row;/);
    assert.match(nextOf(plan, "read.js"), /return amount \+ rate;/);
    await clean(dir);
  });

  test("a rename that would change which binding a line means is refused whole", async () => {
    const { dir, index, at } = await build();
    const clash = await planRename(index, { abs: at("cart.js"), name: "total", to: "rate", line: 1 });
    assert.equal(clash.ok, false);
    assert.match(clash.refusal, /rate already binds in cart\.js at line 5/);
    assert.match(clash.refusal, /nothing was changed/);

    const reserved = await planRename(index, { abs: at("cart.js"), name: "total", to: "class", line: 1 });
    assert.equal(reserved.ok, false);
    assert.match(reserved.refusal, /reserved word/);

    // The other direction: the new name is already used inside the scope the renamed
    // binding covers, and the renamed binding would stand in front of it.
    const capture = await build({
      "capture.js": "const limit = 10;\nexport function run(rows) {\n  const size = rows.length;\n  return size + limit;\n}\n",
    });
    const shadow = await planRename(capture.index, { abs: capture.at("capture.js"), name: "size", to: "limit", line: 3 });
    assert.equal(shadow.ok, false);
    assert.match(shadow.refusal, /limit already binds/);
    await clean(dir);
    await clean(capture.dir);
  });

  test("an importer is brought along, and an alias is left alone", async () => {
    const { dir, index, at } = await build();
    const plan = await planRename(index, { abs: at("cart.js"), name: "total", to: "subtotal", line: 1 });
    assert.equal(plan.crossFile, true);
    assert.equal(plan.counts.importers, 1);
    const next = nextOf(plan, "bill.js");
    assert.match(next, /^import \{ subtotal, rate \} from "\.\/cart\.js";/m);
    assert.match(next, /^import \{ subtotal as sum \} from "\.\/cart\.js";/m,
      "the local name sum is this file's own word and none of the rename's business");
    assert.match(next, /return subtotal\(items\) \* rate \+ sum\(items\);/);
    assert.ok(plan.notes.some((one) => /imports it as sum/.test(one)));
    await clean(dir);
  });

  test("a module that passes the name on keeps offering it, so its own importers are unaffected", async () => {
    const { dir, index, at } = await build({
      "pass.js": 'import { total } from "./cart.js";\nexport { total };\nexport const twice = (n) => total(n) + total(n);\n',
    });
    const plan = await planRename(index, { abs: at("cart.js"), name: "total", to: "subtotal", line: 1 });
    assert.equal(plan.ok, true);
    assert.match(nextOf(plan, "bill.js"), /export \{ subtotal as total \} from "\.\/cart\.js";/);
    assert.match(nextOf(plan, "pass.js"), /export \{ subtotal as total \};/);
    assert.match(nextOf(plan, "pass.js"), /const twice = \(n\) => subtotal\(n\) \+ subtotal\(n\);/);
    assert.ok(plan.notes.some((one) => /passes total on under that name/.test(one)));
    await clean(dir);
  });

  test("what the index cannot follow is said out loud rather than rewritten", async () => {
    const { dir, index, at } = await build({
      "star.js": 'export * from "./cart.js";\n',
      "ns.js": 'import * as cart from "./cart.js";\nexport const go = (items) => cart.total(items);\n',
      "old.js": 'const { total } = require("./cart.js");\nmodule.exports = total;\n',
      "dyn.js": 'import { rate } from "./cart.js";\nconst pick = (n) => require(n);\nexport const go = (n) => pick(n) + rate;\n',
    });
    const plan = await planRename(index, { abs: at("cart.js"), name: "total", to: "subtotal", line: 1 });
    assert.equal(plan.ok, true);
    assert.ok(plan.attention.some((one) => /star\.js:1 re-exports everything/.test(one)));
    assert.ok(plan.attention.some((one) => /ns\.js:2 reads \.total off a namespace import/.test(one)));
    assert.equal(nextOf(plan, "star.js"), null, "a star re-export has nothing to rewrite");
    assert.equal(nextOf(plan, "ns.js"), null, "and a property is not a resolved reference");
    // require() reaches a module without an import statement, and a plan that stayed quiet
    // about it would read as a complete one.
    const rewritten = plan.files.map((file) => file.rel);
    assert.ok(!rewritten.includes("old.js"));
    assert.ok(plan.attention.some((one) => /old\.js:1 reaches cart\.js through require\(\)/.test(one)));
    // A specifier built at run time could name anything, so it is only mentioned where the
    // file already imports the renamed module.
    assert.ok(plan.attention.some((one) => /dyn\.js:2 calls require\(\) with a specifier built at run time/.test(one)));
    await clean(dir);
  });

  test("a default export is renamed at home and left to its importers elsewhere", async () => {
    const { dir, index, at } = await build({
      "solo.js": "function pay(amount) { return amount; }\nfunction fee(n) { return n / 10; }\nexport { fee as charge };\nexport default pay;\n",
      "solo-user.js": 'import pay, { charge } from "./solo.js";\nexport const run = (n) => pay(n) + charge(n);\n',
    });
    const asDefault = await planRename(index, { abs: at("solo.js"), name: "pay", to: "settle", line: 1 });
    assert.equal(asDefault.ok, true);
    assert.equal(asDefault.counts.importers, 0);
    assert.match(nextOf(asDefault, "solo.js"), /export default settle;/);
    assert.ok(asDefault.notes.some((one) => /names a default import itself/.test(one)));

    const behindAlias = await planRename(index, { abs: at("solo.js"), name: "fee", to: "levy", line: 2 });
    assert.equal(behindAlias.counts.importers, 0);
    assert.match(nextOf(behindAlias, "solo.js"), /export \{ levy as charge \};/);
    assert.ok(behindAlias.notes.some((one) => /importers ask for charge/.test(one)));
    await clean(dir);
  });

  test("renaming a local copy of an import keeps asking the other module for the same name", async () => {
    const { dir, index, at } = await build();
    const plan = await planRename(index, { abs: at("bill.js"), name: "rate", to: "vat", line: 1 });
    assert.equal(plan.ok, true);
    assert.equal(plan.crossFile, false);
    assert.match(nextOf(plan, "bill.js"), /import \{ total, rate as vat \} from "\.\/cart\.js";/);
    assert.match(nextOf(plan, "bill.js"), /\* vat \+/);
    await clean(dir);
  });

  test("a file the index could not read whole stops the rename instead of half doing it", async () => {
    const { dir, index, at } = await build({
      "broken.js": 'import { total } from "./cart.js";\nexport function go(n) { return total(n);\n',
    });
    const plan = await planRename(index, { abs: at("cart.js"), name: "total", to: "subtotal", line: 1 });
    assert.equal(plan.ok, false);
    assert.match(plan.refusal, /broken\.js imports cart\.js but does not read cleanly/);
    assert.match(plan.refusal, /Fix that file first/);
    await clean(dir);
  });

  test("a specifier is re-based in the style it was written in", () => {
    const home = path.join(path.sep, "p");
    assert.equal(rebase(path.join(home, "a"), path.join(home, "b", "c.js"), "./x.js"), "../b/c.js");
    assert.equal(rebase(path.join(home, "a"), path.join(home, "b", "c.ts"), "./x.js"), "../b/c.js",
      "a .js written for a TypeScript file is TypeScript's own convention and is kept");
    assert.equal(rebase(path.join(home, "a"), path.join(home, "b", "c.js"), "./x"), "../b/c",
      "a path written without an extension keeps none");
    assert.equal(rebase(path.join(home, "a"), path.join(home, "b", "index.js"), "./x"), "../b",
      "a folder written as a folder stays a folder");
    assert.equal(rebase(path.join(home, "a"), path.join(home, "b", "index.js"), "./x/index.js"), "../b/index.js");
    assert.equal(rebase(path.join(home, "a"), path.join(home, "a", "c.js"), "./x.js"), "./c.js");
  });

  test("a move rewrites both what reaches the file and what the file reaches", async () => {
    const { dir, index, at } = await build({
      "helpers/index.js": "export const help = 1;\n",
      "mover.js": 'import { help } from "./helpers";\nimport { rate } from "./cart.js";\nexport const all = [help, rate];\n',
      "user.js": 'import { all } from "./mover.js";\nexport default all;\n',
    });
    const plan = await planMove(index, { from: at("mover.js"), to: at("deep/inner/mover.js") });
    assert.equal(plan.ok, true);
    assert.match(nextOf(plan, "deep/inner/mover.js"), /from "\.\.\/\.\.\/helpers";/);
    assert.match(nextOf(plan, "deep/inner/mover.js"), /from "\.\.\/\.\.\/cart\.js";/);
    assert.match(nextOf(plan, "user.js"), /from "\.\/deep\/inner\/mover\.js";/);
    assert.equal(plan.counts.importers, 1);
    await clean(dir);
  });

  test("a move re-bases the path inside a call as well, since only a path is in question there", async () => {
    const { dir, index, at } = await build({
      "hub.js": 'const { rate } = require("./cart.js");\nmodule.exports = rate;\n',
      "cjs/reader.js": 'const { rate } = require("../cart.js");\nconst slow = () => import("../cart.js");\nmodule.exports = { rate, slow };\n',
    });
    const plan = await planMove(index, { from: at("cart.js"), to: at("lib/cart.js") });
    assert.equal(plan.ok, true);
    assert.match(nextOf(plan, "hub.js"), /require\("\.\/lib\/cart\.js"\)/);
    assert.match(nextOf(plan, "cjs/reader.js"), /require\("\.\.\/lib\/cart\.js"\)/);
    assert.match(nextOf(plan, "cjs/reader.js"), /import\("\.\.\/lib\/cart\.js"\)/,
      "a dynamic import is a path too, whatever it hands back");
    assert.match(nextOf(plan, "bill.js"), /from "\.\/lib\/cart\.js"/);
    await clean(dir);
  });

  test("what a moved file reaches by a call moves with it, and a path built at run time is named", async () => {
    const { dir, index, at } = await build({
      "loader.js": 'const { rate } = require("./cart.js");\nconst pick = (n) => require(`./${n}.js`);\nmodule.exports = { rate, pick };\n',
    });
    const plan = await planMove(index, { from: at("loader.js"), to: at("deep/loader.js") });
    assert.equal(plan.ok, true);
    assert.match(nextOf(plan, "deep/loader.js"), /require\("\.\.\/cart\.js"\)/);
    assert.ok(plan.attention.some((one) => /specifier built at run time/.test(one)),
      "the directory moved under it, so a path assembled at run time is now wrong and cannot be fixed from here");
    await clean(dir);
  });

  test("a move refuses when the file is not there, and says so when the destination is taken", async () => {
    const { dir, index, at } = await build();
    const missing = await planMove(index, { from: at("nope.js"), to: at("lib/nope.js") });
    assert.equal(missing.ok, false);
    assert.match(missing.refusal, /is not a file, so there is nothing to move/);

    const same = await planMove(index, { from: at("cart.js"), to: at("cart.js") });
    assert.equal(same.ok, false);
    assert.match(same.refusal, /already there/);

    const taken = await planMove(index, { from: at("cart.js"), to: at("bill.js") });
    assert.equal(taken.ok, true, "overwriting is the caller's decision, and it takes a backup");
    assert.ok(taken.notes.some((one) => /already exists and will be overwritten/.test(one)));
    await clean(dir);
  });

  test("the preview names the files, the decisions and the places it could not follow", async () => {
    const { dir, index, at } = await build({ "star.js": 'export * from "./cart.js";\n' });
    const plan = await planRename(index, { abs: at("cart.js"), name: "total", to: "subtotal", line: 1 });
    const text = formatPlan(plan);
    assert.match(text, /total {2}→ {2}subtotal {2}\(function at cart\.js:1\)/);
    assert.match(text, /bill\.js {2}4 changes/);
    assert.match(text, /- {2}export function total\(items\) \{/);
    assert.match(text, /\+ {2}export function subtotal\(items\) \{/);
    assert.match(text, /Decisions:/);
    assert.match(text, /could not follow these/);
    await clean(dir);
  });

  test("the tool writes every file or none, and parse-checks what it wrote", async () => {
    const { dir, ws, at } = await build();
    const asked = [];
    const ctx = { ws, config: {}, signal: null, approve: async (request) => { asked.push(request); return "once"; } };
    const result = await getTool("rename_symbol").run(
      { path: "cart.js", name: "total", to: "subtotal", line: 1 }, ctx);
    assert.equal(result.ok, true);
    assert.equal(asked.length, 1, "one approval for the whole rename, not one per file");
    assert.match(asked[0].title, /Rename total to subtotal across 2 files/);
    assert.equal(asked[0].hunks, undefined, "half a rename is worse than either answer, so there is nothing to part-accept");
    assert.match(result.output, /Renamed total to subtotal: 6 edits in 2 files/);
    assert.match(result.output, /Syntax check passed/);
    assert.match(await fs.readFile(at("cart.js"), "utf8"), /export function subtotal/);
    assert.match(await fs.readFile(at("bill.js"), "utf8"), /import \{ subtotal, rate \}/);
    await clean(dir);
  });

  test("a denied rename writes nothing at all", async () => {
    const { dir, ws, at } = await build();
    const ctx = { ws, config: {}, signal: null, approve: async () => "deny" };
    const result = await getTool("rename_symbol").run(
      { path: "cart.js", name: "total", to: "subtotal", line: 1 }, ctx);
    assert.equal(result.ok, false);
    assert.match(result.output, /Nothing was written/);
    assert.equal(await fs.readFile(at("cart.js"), "utf8"), CART);
    assert.equal(await fs.readFile(at("bill.js"), "utf8"), BILL);
    await clean(dir);
  });

  test("a refused rename comes back with the lines to choose from", async () => {
    const { dir, ws } = await build();
    const ctx = { ws, config: {}, signal: null, approve: async () => "once" };
    const result = await getTool("rename_symbol").run({ path: "cart.js", name: "total", to: "subtotal" }, ctx);
    assert.equal(result.ok, false);
    assert.match(result.output, /declares total 2 times/);
    assert.match(result.output, /line 1 {2}function/);
    assert.match(result.output, /line 12 {2}const/);
    await clean(dir);
  });

  test("the preview shows the plan before anything is written", async () => {
    const { dir, ws, at } = await build();
    const ctx = { ws, config: {}, signal: null, approve: async () => "once" };
    const preview = await getTool("rename_symbol").preview(
      { path: "cart.js", name: "total", to: "subtotal", line: 1 }, ctx);
    assert.match(preview, /bill\.js {2}4 changes/);
    assert.equal(await fs.readFile(at("cart.js"), "utf8"), CART, "a preview is a preview");
    await clean(dir);
  });
}
