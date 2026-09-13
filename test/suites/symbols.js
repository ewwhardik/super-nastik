// The code index: the lexer and the binding resolver that everything calling itself
// "code intelligence" in this program is built on. A regular expression cannot tell a
// call to `render` from the word "render" in a comment, and the whole point of these
// two files is that difference — so the tests are about the cases a text search gets
// wrong, and about the promise that the resolver either answers or says it cannot.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { tokenize, codeTokens, tokensFor, isLexable } from "../../src/lex.js";
import { analyze, LIMITS } from "../../src/symbols.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

const names = (source, jsx = true) => codeTokens(tokenize(source, { jsx }).tokens)
  .filter((token) => token.kind === "name")
  .map((token) => token.value);

const kinds = (source, jsx = true) => tokenize(source, { jsx }).tokens
  .filter((token) => token.kind === "regex" || token.kind === "template"
    || token.kind === "string" || token.kind === "comment" || token.kind === "jsx-text")
  .map((token) => `${token.kind}:${token.value}`);

const declOf = (out, name, kind = null) => out.declarations
  .find((record) => record.name === name && (kind === null || record.kind === kind));

const refsTo = (out, name) => out.references.filter((ref) => ref.name === name);

const walkSource = (dir, found = []) => {
  for (const entry of fs.readdirSync(dir)) {
    if (entry === "node_modules" || entry.startsWith(".")) continue;
    const abs = path.join(dir, entry);
    if (fs.statSync(abs).isDirectory()) { walkSource(abs, found); continue; }
    if (isLexable(abs)) found.push(abs);
  }
  return found;
};

export default function register(test, { assert }) {
  test("a regular expression is not division, and division is not a regular expression", () => {
    const source = "const a = b / c; const re = /a\\/b[/]/g; if (x) /y/.test(z);";
    assert.deepEqual(names(source), ["const", "a", "b", "c", "const", "re", "if", "x", "test", "z"]);
    assert.deepEqual(kinds(source), ["regex:/a\\/b[/]/g", "regex:/y/"]);
  });

  test("a template substitution is a world of its own, however deeply it nests", () => {
    const source = "const s = `a${`b${c}d`}e`; const t = `x`;";
    assert.deepEqual(names(source), ["const", "s", "c", "const", "t"]);
    const result = tokenize(source, { jsx: true });
    assert.equal(result.problems.length, 0, "nested templates are not a problem to report");
  });

  test("an apostrophe in JSX prose does not open a string", () => {
    const result = tokenize("const el = <p>don't {name} do</p>;", { jsx: true });
    assert.equal(result.problems.length, 0, "`don't` must not read as an unterminated string");
    assert.deepEqual(names("const el = <p>don't {name} do</p>;"), ["const", "el", "name"]);
  });

  test("code written inside a comment or a string declares nothing", () => {
    assert.deepEqual(names("// const fake = 1;\n/* let other = 2 */ const real = 3;"),
      ["const", "real"]);
    assert.deepEqual(names('const s = "function notReal() {}"; function real() {}'),
      ["const", "s", "function", "real"]);
  });

  test("an unterminated string is a problem to report, not an exception to throw", () => {
    const result = tokenize('const s = "oops\nfunction f() {', { jsx: true });
    assert.equal(result.ok, false);
    assert.match(result.problems[0].message, /unterminated string/);
    assert.match(result.problems[1].message, /unbalanced braces/);
    assert.equal(result.problems[0].line, 1, "a problem carries the line it is on");
  });

  test("a comparison is not a type argument list", () => {
    assert.deepEqual(names("let a = b < c && d > e;", false),
      ["let", "a", "b", "c", "d", "e"]);
  });

  test("a generic arrow in a .tsx file is code, not markup", () => {
    // The trailing comma of `<T,>` exists for exactly this decision, and a type
    // argument list on a call has to be read the same way.
    const generic = tokenize("const pick = <T,>(list: T[]): T => list[0];", { jsx: true });
    assert.equal(generic.problems.length, 0, "`<T,>` must not swallow the file as markup");
    const call = tokenize("class A { static of<T>(seed: T[]) { return seed; } }", { jsx: true });
    assert.equal(call.problems.length, 0, "`of<T>(` is a generic call, whatever `of` also means");
    const markup = tokenize("const el = <T>text</T>;", { jsx: true });
    assert.equal(markup.tokens.some((token) => token.kind === "jsx-text"), true,
      "a plain `<T>` is still markup, which is why the comma is written");
  });

  test("JSX is switched off for the file types that cannot hold it", () => {
    assert.equal(tokensFor("const a = 1;", "x.ts").jsx, false);
    assert.equal(tokensFor("const a = 1;", "x.tsx").jsx, true);
    assert.equal(tokensFor("const a = 1;", "x.mts").jsx, false);
    assert.equal(tokensFor("const a = 1;", "x.js").jsx, true);
    assert.equal(isLexable("src/agent.js"), true);
    assert.equal(isLexable("README.md"), false);
  });

  test("a shadowed name resolves to the nearest binding, not to the first one", () => {
    const out = analyze(`
      const seen = new Set();
      for (const item of list) {
        let seen = item;
        seen.add(1);
      }
      seen.clear();
    `, { file: "a.js" });
    const both = out.declarations.filter((record) => record.name === "seen");
    assert.equal(both.length, 2, "the inner `seen` is a second declaration, not the same one");
    assert.notEqual(both[0].id, both[1].id);
    const uses = refsTo(out, "seen").map((ref) => ref.declaration);
    assert.deepEqual([...new Set(uses)].sort(), [both[0].id, both[1].id].sort(),
      "each use answers to the binding that covers it");
    assert.equal(both[0].references, 1);
    assert.equal(both[1].references, 1);
  });

  test("a property is not a use of a variable that happens to share its name", () => {
    const out = analyze("const add = 1; list.add(2); obj?.add; class A { #add = 3; }", { file: "a.js" });
    const add = declOf(out, "add", "const");
    assert.equal(add.references, 0, "`list.add` reaches for a member, not for the constant");
    assert.deepEqual(refsTo(out, "add").map((ref) => ref.role).sort(), ["property", "property"]);
  });

  test("a class member is not a binding, so a getter cannot capture its own closure", () => {
    const out = analyze(`
      const enabled = true;
      export const box = { get enabled() { return enabled; } };
    `, { file: "a.js" });
    const outer = declOf(out, "enabled", "const");
    const read = refsTo(out, "enabled").find((ref) => ref.role === "read");
    assert.equal(read.declaration, outer.id, "the getter's body sees the constant, not the getter");
    assert.equal(outer.references, 1);
  });

  test("`var` belongs to the function; `let` stays in its block", () => {
    const out = analyze(`
      function f() {
        if (a) { var hoisted = 1; let scoped = 2; }
        return hoisted;
      }
    `, { file: "a.js" });
    const hoisted = declOf(out, "hoisted");
    const scoped = declOf(out, "scoped");
    assert.equal(out.scopes[hoisted.scope].kind, "function");
    assert.equal(out.scopes[scoped.scope].kind, "block");
    assert.equal(hoisted.references, 1, "the `return` sees the hoisted binding");
  });

  test("imports and exports are recorded with the names as written on both sides", () => {
    const out = analyze(`
      import fs, { readFile as read, type Opts } from "node:fs";
      import * as path from "node:path";
      import "./side-effect.js";
      const helper = () => read(fs, path);
      export { helper as aid };
      export * from "./other.js";
      export default helper;
    `, { file: "a.ts" });
    assert.deepEqual(out.imports.map((entry) => entry.spec),
      ["node:fs", "node:path", "./side-effect.js", "./other.js"],
      "a re-export names a module this file depends on, so it is an import as well");
    const fsImport = out.imports[0];
    assert.deepEqual(fsImport.names.map((n) => `${n.imported}->${n.local}`),
      ["default->fs", "readFile->read", "Opts->Opts"]);
    assert.equal(fsImport.names[2].typeOnly, true, "a type import is marked as one");
    assert.equal(out.imports[2].sideEffect, true);
    assert.equal(out.imports[1].names[0].namespace, true);
    const named = out.exports.find((entry) => entry.name === "aid");
    assert.equal(named.local, "helper", "the export keeps the local name it points at");
    assert.ok(out.exports.some((entry) => entry.kind === "re-export" && entry.name === "*"
      && entry.from === "./other.js"));
    assert.equal(out.imports[3].reExport, true, "the same line is both an export and a dependency");
    assert.ok(out.exports.some((entry) => entry.name === "default"));
    assert.equal(declOf(out, "helper").references, 2, "the export and the default both use it");
  });

  test("a module reached by a call is recorded as a call, with the specifier only when it is written out", () => {
    const out = analyze([
      'const { helper } = require("./helper.js");',
      'const later = () => import("./slow.js");',
      "const guess = (name) => require(name);",
      'const text = "require(\\"./lie.js\\")";',
      "// require(\"./comment.js\")",
      "export default [helper, later, guess, text];",
    ].join("\n"), { file: "a.js" });
    assert.deepEqual(out.calls.map((one) => `${one.kind}:${one.spec}`),
      ["require:./helper.js", "import:./slow.js", "require:null"],
      "a specifier built at run time is recorded with none, and neither a string nor a comment is a call");
    assert.deepEqual(out.imports, [], "a call is not an import: nothing here declares a binding from a module");
    const first = out.calls[0];
    assert.equal(first.line, 1);
    assert.equal(out.calls[1].line, 2);
    assert.equal(first.quote, '"');
    assert.equal(analyze("").calls.length, 0, "an empty file reaches nothing");
    // The bounds are the text inside the quotes, so a move can re-base the path and leave
    // the quote style alone.
    const source = 'const { helper } = require("./helper.js");';
    assert.equal(source.slice(first.specStart, first.specEnd), "./helper.js");
  });

  test("the outline nests what is written inside something else", () => {
    const out = analyze(`
      export class Store extends Base {
        #count = 0;
        static make() { return new Store(); }
        get size() { return this.#count; }
      }
      export const api = {
        run(a) { return a; },
        name: "x",
      };
    `, { file: "a.js" });
    const store = out.outline.find((item) => item.name === "Store");
    assert.equal(store.kind, "class");
    assert.equal(store.exported, true);
    assert.deepEqual(store.children.map((child) => `${child.kind} ${child.name}`),
      ["field #count", "method make", "method size"]);
    assert.equal(store.children[1].static, true);
    assert.equal(store.children[2].accessor, "get");
    const api = out.outline.find((item) => item.name === "api");
    assert.deepEqual(api.children.map((child) => child.name), ["run"],
      "an object of functions lists its methods, not its data");
  });

  test("a type parameter is a binding, and a cast is a type rather than a value", () => {
    const out = analyze(`
      export function map<K, V>(input: Map<K, V>, fn: (value: V) => V): Map<K, V> {
        const out = new Map<K, V>();
        return out as Map<K, V>;
      }
      const frozen = { a: 1 } as const;
      const cast = JSON.parse("{}") as Record<string, number>;
    `, { file: "a.ts" });
    assert.deepEqual(out.unresolved, [], "nothing in a typed signature is a missing value");
    const params = out.declarations.filter((record) => record.kind === "typeparam");
    assert.deepEqual(params.map((record) => record.name), ["K", "V"]);
    assert.ok(params[0].references >= 3, "each mention of K answers to the parameter");
    assert.ok(declOf(out, "cast"), "the declarator after a comma inside angles is not lost");
    assert.ok(declOf(out, "frozen"));
    assert.equal(declOf(out, "number"), undefined, "`Record<string, number>` declares nothing");
  });

  test("an interface lists members, not uses of look-alike variables", () => {
    const out = analyze(`
      const mode = "outer";
      export interface Props<T> extends Node<T> {
        readonly items: T[];
        mode?: Mode;
        onPick(item: T): void;
        [key: string]: unknown;
      }
    `, { file: "a.ts" });
    assert.equal(declOf(out, "mode", "const").references, 0,
      "`mode?: Mode` inside the interface is a member, not a use of the constant");
    const props = out.outline.find((item) => item.name === "Props");
    assert.deepEqual(props.children.map((child) => `${child.kind} ${child.name}`),
      ["field items", "field mode", "method onPick"]);
  });

  test("a JSX component name is a use of what it was imported as", () => {
    const out = analyze(`
      import { Button } from "./Button.jsx";
      export const Panel = () => <div className="p"><Button onClick={go} />text</div>;
    `, { file: "a.jsx" });
    const button = declOf(out, "Button");
    assert.equal(button.references, 1, "<Button /> is a use of the import");
    assert.equal(refsTo(out, "div").length, 0, "a lowercase tag names nothing in the project");
    assert.equal(refsTo(out, "className").length, 0, "an attribute name is not a value");
    assert.deepEqual(out.unresolved.map((entry) => entry.name), ["go"],
      "an unknown value inside markup is still reported");
  });

  test("a loop label is a jump target, not a value that went missing", () => {
    const out = analyze(`
      outer: for (const n of list) {
        for (const m of list) { if (m > n) continue outer; }
        break outer;
      }
    `, { file: "a.js" });
    assert.deepEqual(out.unresolved.map((entry) => entry.name), ["list"]);
    assert.equal(refsTo(out, "outer").length, 0);
  });

  test("a member name that reads like a keyword is still a member name", () => {
    const out = analyze("const plan = { class: 1, for: 2 }; log(`${plan.class} ${plan.for}`);", { file: "a.js" });
    assert.equal(out.problems.length, 0, "`plan.class` must not be read as a class declaration");
    assert.equal(declOf(out, "plan").references, 2);
    assert.equal(refsTo(out, "class").every((ref) => ref.role === "property" || ref.role === "key"), true);
  });

  test("a half-written file is still answered, with the damage named", () => {
    const out = analyze("export function broken() { const a = 1;", { file: "a.js" });
    assert.equal(out.ok, false);
    assert.match(out.problems[0].message, /unbalanced braces/);
    assert.ok(declOf(out, "broken"), "what could be read is still reported");
    assert.ok(declOf(out, "a"));
  });

  test("the resolver states its limits, so a tool can pass them on", () => {
    assert.ok(LIMITS.length >= 5);
    for (const limit of LIMITS) {
      assert.equal(typeof limit, "string");
      assert.ok(limit.length > 30 && limit.endsWith("."), `a limit is a sentence: ${limit}`);
    }
    assert.equal(analyze("const a = 1;", { file: "a.js" }).limits, LIMITS,
      "every answer carries them");
  });

  test("every source file in this program reads cleanly, and nothing in it is unexplained", () => {
    const files = walkSource(path.join(ROOT, "src"));
    assert.ok(files.length > 50, `expected the whole of src/, found ${files.length} files`);
    const broken = [];
    const unknown = [];
    let values = 0;
    let resolved = 0;
    for (const file of files) {
      const out = analyze(fs.readFileSync(file, "utf8"), { file });
      const rel = path.relative(ROOT, file);
      for (const problem of out.problems) broken.push(`${rel}:${problem.line} ${problem.message}`);
      for (const entry of out.unresolved) unknown.push(`${rel}:${entry.line} ${entry.name}`);
      for (const ref of out.references) {
        if (ref.role === "property" || ref.role === "key" || ref.role === "type") continue;
        values += 1;
        if (ref.declaration !== null || ref.global) resolved += 1;
      }
    }
    assert.deepEqual(broken, [], "the lexer must read our own source without complaint");
    assert.deepEqual(unknown, [], "an unresolved name is either a missing global or a real bug");
    assert.ok(values > 25_000, `expected a real corpus, counted ${values} value references`);
    assert.equal(resolved, values);
  });
}
