// The post-edit gate, tested on edits that parse. Every fixture here is a file `node --check`
// would pass and a program that would not run: the import whose file is gone, the name taken
// from a module that does not export it, the binding declared twice, the export deleted while
// another file still asks for it. A gate that only catches syntax errors would report all of
// these as clean, and the model would tell the user the work was done.
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createWorkspace } from "../../src/workspace.js";
import { diagnose, formatDiagnostics, importersOfFile, formatImporters } from "../../src/diagnostics.js";
import { indexFor } from "../../src/codeindex.js";
import { getTool } from "../../src/tools/index.js";

const GOOD = `import { helper } from "./helper.js";

export const run = () => helper(1);
export const name = "run";
`;

const HELPER = "export const helper = (n) => n;\nexport const spare = 2;\n";

export default function register(test, { assert }) {
  const build = async (files = {}) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "nastik-gate-"));
    const written = { "helper.js": HELPER, "app.js": GOOD, ...files };
    for (const [rel, body] of Object.entries(written)) {
      const abs = path.join(dir, rel);
      await fs.mkdir(path.dirname(abs), { recursive: true });
      await fs.writeFile(abs, body, "utf8");
    }
    const ws = await createWorkspace([dir], { stateDir: path.join(dir, ".super-nastik") });
    indexFor(ws).invalidate();
    return { dir, ws, at: (rel) => path.join(dir, rel) };
  };
  const clean = (dir) => fs.rm(dir, { recursive: true, force: true });
  const gate = async (ws, abs, content, extra = {}) =>
    diagnose({ abs, rel: path.basename(abs), content, ws, ...extra });
  const kinds = (report) => report.findings.map((one) => one.kind);

  test("a file that is right is reported as nothing at all, because a gate that always speaks is ignored", async () => {
    const { dir, ws, at } = await build();
    const report = await gate(ws, at("app.js"), GOOD);
    assert.equal(report.indexed, true);
    assert.deepEqual(report.findings, [], "no imports missing, no names loose, nothing to say");
    assert.equal(formatDiagnostics(report), "", "and silence is printed as silence");
    await clean(dir);
  });

  test("an import whose file is not there is named with its line and its specifier", async () => {
    const { dir, ws, at } = await build();
    const report = await gate(ws, at("app.js"), 'import { gone } from "./gone.js";\nexport default gone;\n');
    assert.ok(kinds(report).includes("missing"), "the specifier resolves to no file");
    const missing = report.findings.find((one) => one.kind === "missing");
    assert.equal(missing.line, 1);
    assert.equal(missing.severity, "error");
    assert.match(missing.message, /"\.\/gone\.js" resolves to no file on disk/);
    await clean(dir);
  });

  test("a name taken from a module that has no such export is an error, and the near miss is offered", async () => {
    const { dir, ws, at } = await build();
    const report = await gate(ws, at("app.js"), 'import { Helper } from "./helper.js";\nexport const run = () => Helper(1);\n');
    const absent = report.findings.find((one) => one.kind === "export");
    assert.ok(absent, "helper.js exports helper, not Helper");
    assert.equal(absent.severity, "error");
    assert.match(absent.message, /it exports helper/, "the name that differs only in case is worth naming");
    await clean(dir);
  });

  test("a module whose surface cannot be enumerated is left alone rather than guessed at", async () => {
    const { dir, ws, at } = await build({
      "wide.js": 'export * from "./helper.js";\nexport const own = 1;\n',
      "cjs.js": "module.exports = { thing: 1 };\n",
    });
    const wide = await gate(ws, at("app.js"), 'import { helper } from "./wide.js";\nexport default helper;\n');
    assert.equal(wide.findings.filter((one) => one.kind === "export").length, 0,
      "`export * from` widens the surface without naming what it adds, so nothing can be called absent");
    const cjs = await gate(ws, at("app.js"), 'import { thing } from "./cjs.js";\nexport default thing;\n');
    assert.equal(cjs.findings.filter((one) => one.kind === "export").length, 0,
      "a CommonJS surface is not one this index models");
    await clean(dir);
  });

  test("a binding declared twice in one scope is an error, and one declared twice in two scopes is not", async () => {
    const { dir, ws, at } = await build();
    const twice = await gate(ws, at("app.js"), "const value = 1;\nconst value = 2;\nexport default value;\n");
    const clash = twice.findings.find((one) => one.kind === "duplicate");
    assert.ok(clash, "two `const value` at module level is a SyntaxError waiting to run");
    assert.equal(clash.line, 2);
    assert.match(clash.message, /declared twice in the same scope, at line 1 and here/);

    const shadowed = await gate(ws, at("app.js"),
      "export function one() {\n  const value = 1;\n  return value;\n}\nexport function two() {\n  const value = 2;\n  return value;\n}\n");
    assert.equal(shadowed.findings.filter((one) => one.kind === "duplicate").length, 0,
      "the same name in two function bodies is two bindings, and both are fine");
    await clean(dir);
  });

  test("a merging TypeScript declaration is not called a duplicate", async () => {
    const { dir, ws, at } = await build({ "types.ts": "export interface Shape { a: number }\n" });
    const report = await gate(ws, at("types.ts"),
      "export interface Shape { a: number }\nexport interface Shape { b: number }\nexport enum Mode { on, off }\n");
    assert.equal(report.findings.filter((one) => one.kind === "duplicate").length, 0,
      "interfaces merge by design, so a second one is not a mistake");
    await clean(dir);
  });

  test("a name left behind when its import was deleted is reported, and a test runner's globals are not", async () => {
    const { dir, ws, at } = await build();
    const report = await gate(ws, at("app.js"), "export const run = () => helper(1);\n");
    const loose = report.findings.find((one) => one.kind === "undeclared");
    assert.ok(loose, "the call survived the import that made it work");
    assert.equal(loose.severity, "warning");
    assert.match(loose.message, /helper is used here but declared nowhere/);

    const spec = await gate(ws, at("app.js"), "describe('x', () => { it('y', () => expect(1).toBe(1)); });\n");
    assert.equal(spec.findings.filter((one) => one.kind === "undeclared").length, 0,
      "describe, it and expect come from the runner, and calling them undeclared would bury a real fault");
    await clean(dir);
  });

  test("an import nothing uses is worth a word, and one used only as a type is not", async () => {
    const { dir, ws, at } = await build({ "kinds.ts": "export type Shape = { a: number };\n" });
    const idle = await gate(ws, at("app.js"), 'import { helper } from "./helper.js";\nexport const run = () => 1;\n');
    assert.ok(idle.findings.some((one) => one.kind === "unused" && /helper is imported and never used/.test(one.message)));

    const typed = await gate(ws, at("app.ts"), 'import type { Shape } from "./kinds.ts";\nexport const run = (s: Shape) => s.a;\n');
    assert.equal(typed.findings.filter((one) => one.kind === "unused").length, 0,
      "a type position is a use, so a type-only import is not idle");
    await clean(dir);
  });

  test("a file that does not tokenize stops at that, because every binding after it is a guess", async () => {
    const { dir, ws, at } = await build();
    const report = await gate(ws, at("app.js"), 'const text = "never closed\nexport const run = () => missing(1);\n');
    assert.equal(report.partial, true);
    assert.deepEqual([...new Set(kinds(report))], ["structure"],
      "nothing else is reported from a file whose tokens ran out");
    assert.match(formatDiagnostics(report), /unterminated string/);
    await clean(dir);
  });

  test("deleting an export names the files that still import it, by line", async () => {
    const { dir, ws, at } = await build({
      "caller.js": 'import { run, name } from "./app.js";\nexport default run() + name;\n',
    });
    const report = await gate(ws, at("app.js"), 'import { helper } from "./helper.js";\nexport const run = () => helper(1);\n', { before: GOOD });
    const broken = report.findings.find((one) => one.kind === "callers");
    assert.ok(broken, "`name` is gone and caller.js still asks for it");
    assert.match(broken.message, /caller\.js:1 imports name from this file, which no longer exports it/);
    assert.equal(broken.severity, "error");

    const kept = await gate(ws, at("app.js"), `${GOOD}export const extra = 3;\n`, { before: GOOD });
    assert.equal(kept.findings.filter((one) => one.kind === "callers").length, 0,
      "adding an export cannot break a caller, so the tree is not walked for one");
    await clean(dir);
  });

  test("the report says what it cannot see, so a quiet answer is not read as a proof", async () => {
    const { dir, ws, at } = await build();
    const report = await gate(ws, at("app.js"), 'import { gone } from "./gone.js";\nexport default gone;\n');
    const text = formatDiagnostics(report);
    assert.match(text, /Post-edit check on app\.js: 1 problem/);
    assert.match(text, /Fix the errors above before you go on/);
    assert.match(text, /reads bindings, not text/);
    await clean(dir);
  });

  test("a language this index does not read is passed over rather than half-answered", async () => {
    const body = "def render(node)\n  node\nend\n";
    const python = "def render(node):\n    return node\n";
    const { dir, ws, at } = await build({ "legacy.rb": body, "tool.py": python });
    const report = await gate(ws, at("legacy.rb"), body);
    assert.equal(report.indexed, false);
    assert.deepEqual(report.findings, []);
    assert.equal(report.why, "not JavaScript, TypeScript, Python, Go or Rust");

    const read = await gate(ws, at("tool.py"), python);
    assert.equal(read.indexed, true, "Python is read, and the gate says so by answering");
    assert.equal(read.language, "python");
    await clean(dir);
  });

  test("write_file reports the broken import in the same result that reported the write", async () => {
    const { dir, ws, at } = await build();
    const ctx = { ws, config: {}, signal: null, approve: async () => "once" };
    const wrote = await getTool("write_file").run(
      { path: "app.js", content: 'import { helper } from "./nowhere.js";\nexport default helper;\n' }, ctx);
    assert.equal(wrote.ok, true, "the write itself succeeded: the file parses");
    assert.match(wrote.output, /Syntax check passed \(javascript\)/);
    assert.match(wrote.output, /"\.\/nowhere\.js" resolves to no file on disk/);
    assert.equal(await fs.readFile(at("app.js"), "utf8"), 'import { helper } from "./nowhere.js";\nexport default helper;\n');
    await clean(dir);
  });

  test("edit_file that removes an exported name names the file that imports it", async () => {
    const { dir, ws } = await build({
      "caller.js": 'import { name } from "./app.js";\nexport default name;\n',
    });
    const ctx = { ws, config: {}, signal: null, approve: async () => "once" };
    const edited = await getTool("edit_file").run(
      { path: "app.js", old_string: 'export const name = "run";\n', new_string: "" }, ctx);
    assert.equal(edited.ok, true);
    assert.match(edited.output, /caller\.js:1 imports name from this file/);
    await clean(dir);
  });

  test("the gate can be switched off, and then it says nothing beyond the syntax check", async () => {
    const { dir, ws } = await build();
    const ctx = { ws, config: { postEditCheck: false }, signal: null, approve: async () => "once" };
    const wrote = await getTool("write_file").run(
      { path: "app.js", content: 'import { helper } from "./nowhere.js";\nexport default helper;\n' }, ctx);
    assert.match(wrote.output, /Syntax check passed/);
    assert.ok(!wrote.output.includes("Post-edit check"), "switched off means silent, not quieter");
    await clean(dir);
  });

  test("a write invalidates the index, so the next question is answered from the file as it is now", async () => {
    const { dir, ws, at } = await build();
    const index = indexFor(ws);
    const before = await index.entry(at("app.js"));
    assert.equal(before.out.exports.some((one) => one.name === "name"), true);
    await ws.writeFile(at("app.js"), 'import { helper } from "./helper.js";\nexport const run = () => helper(2);\n');
    const after = await index.entry(at("app.js"));
    assert.equal(after.out.exports.some((one) => one.name === "name"), false,
      "the workspace told the index the file changed; a cache keyed on the clock alone would have missed it");
    await clean(dir);
  });

  test("moving a file rewrites what pointed at it, and deleting one lists what is now broken", async () => {
    const { dir, ws, at } = await build({
      "caller.js": 'import { run } from "./app.js";\nexport default run;\n',
    });
    const ctx = { ws, config: {}, signal: null, approve: async () => "once" };
    const importers = await importersOfFile({ abs: at("app.js"), ws });
    assert.equal(importers.length, 1);
    assert.match(formatImporters(importers, { rel: "app.js" }), /caller\.js:1\s+\.\/app\.js/);

    const moved = await getTool("move_file").run({ from: "app.js", to: "lib/app.js" }, ctx);
    assert.equal(moved.ok, true);
    // Both directions: the file others reach it by, and the file it reaches by itself. A move
    // that fixed only the first leaves a folder that imports its own old neighbours.
    assert.match(moved.output, /Rewrote 2 specifiers in 2 files/);
    assert.match(await fs.readFile(at("caller.js"), "utf8"), /from "\.\/lib\/app\.js"/);
    assert.match(await fs.readFile(at("lib/app.js"), "utf8"), /from "\.\.\/helper\.js"/);

    const removed = await getTool("delete_file").run({ path: "helper.js" }, ctx);
    assert.equal(removed.ok, true);
    assert.match(removed.output, /1 file imports helper\.js, and now imports a file that is not there/,
      "the moved file still reaches helper.js, because the move re-based the specifier it was written with");
    await clean(dir);
  });

  test("check_syntax reports the same faults on demand, for a file nobody just wrote", async () => {
    const { dir, ws } = await build({
      "broken.js": 'import { nope } from "./helper.js";\nimport { spare } from "./helper.js";\nexport default nope;\n',
    });
    const ctx = { ws, config: {}, signal: null, approve: async () => "once" };
    const checked = await getTool("check_syntax").run({ path: "broken.js" }, ctx);
    assert.equal(checked.ok, false, "it parses, and it still cannot run");
    assert.match(checked.output, /nope is taken from "\.\/helper\.js"/);
    assert.match(checked.output, /1 binding problem/);
    assert.equal(checked.data.bindings, 1);
    assert.equal(checked.data.problems, 0, "nothing here failed to parse");

    const clear = await getTool("check_syntax").run({ path: "app.js" }, ctx);
    assert.equal(clear.ok, true);
    assert.match(clear.output, /Everything parses, and every import resolves/);

    const off = await getTool("check_syntax").run({ path: "broken.js", bindings: false }, ctx);
    assert.equal(off.ok, true, "with the binding checks off, a file that parses is clean");
    await clean(dir);
  });

  test("a file the real parser rejects is reported by the parser, and its bindings are not guessed at", async () => {
    const { dir, ws } = await build({ "unparsed.js": "const x = 1;\nconst x = 2;\nexport default x;\n" });
    const ctx = { ws, config: {}, signal: null, approve: async () => "once" };
    const checked = await getTool("check_syntax").run({ path: "unparsed.js" }, ctx);
    assert.equal(checked.ok, false);
    assert.match(checked.output, /already been declared/, "node's own parser is the better witness when it has one");
    assert.equal(checked.data.bindings, 0,
      "the binding pass is skipped for a file that does not parse, so it cannot contradict the parser");
    await clean(dir);
  });
}
