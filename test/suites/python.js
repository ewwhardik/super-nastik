// Python, read by the same two passes that read JavaScript. The reason this suite is long is
// that Python's block structure is whitespace, its module surface is a convention rather than
// a keyword, and its imports are dotted names that may be a file, a folder with an
// `__init__.py`, a submodule nothing in that folder mentions, or a package that was never
// vendored. Every one of those is a place where a reader can answer confidently and wrongly,
// so every one of them is pinned here — including the places this reader declines to answer,
// because a gate that guesses at Python is worse than one that says it cannot see.
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { analyze, tokenize, codeTokens, PY_LIMITS, isPython } from "../../src/python.js";
import { languageOf, isIndexable, isPythonFile, analyzeSource, limitsFor } from "../../src/language.js";
import { indexFor } from "../../src/codeindex.js";
import { diagnose, formatDiagnostics } from "../../src/diagnostics.js";
import { getTool } from "../../src/tools/index.js";
import { outlineTool, findSymbolTool, findReferencesTool, depsTool, projectMapTool } from "../../src/tools/code.js";

// A small package, laid out the way real ones are: a folder whose `__init__.py` re-exports
// from its neighbours, a subpackage two levels deep, a test that reaches the package by its
// dotted name from outside, and a scripts folder with no `__init__.py` where a bare name means
// the file beside it. Each of those is one resolution rule, and none of them is guessable from
// the specifier alone.
const TREE = {
  "app/__init__.py": 'from .helpers import shape\nfrom . import main\n\n__all__ = ["shape", "main"]\n',
  "app/main.py": 'from .helpers import shape\nfrom .store import Bag\nfrom .store.deep.digger import dig\nimport os\nimport requests\n\n\ndef run(rows):\n    return shape(Bag(rows)) + dig(os.sep)\n',
  "app/helpers.py": 'def shape(rows):\n    """Shape the rows."""\n    return list(rows)\n\n\ndef _private(rows):\n    return rows\n',
  "app/store/__init__.py": 'from .core import Bag\n\n__all__ = ["Bag"]\n',
  "app/store/core.py": "class Bag:\n    def __init__(self, rows):\n        self.rows = rows\n",
  "app/store/deep/__init__.py": "\n",
  "app/store/deep/digger.py": "def dig(where):\n    return where\n",
  "tests/test_main.py": "from app.main import run\nfrom app import helpers\n\n\ndef test_run():\n    assert run([1]) == helpers.shape([1])\n",
  "scripts/tool.py": "from sibling import share\n\n\ndef main():\n    return share()\n",
  "scripts/sibling.py": "def share():\n    return 1\n",
};

export default function register(test, { assert, createWorkspace }) {
  const read = (src) => analyze(src, { file: "probe.py" });
  const messages = (report) => report.problems.map((one) => one.message);
  const declOf = (report, name) => report.declarations.find((one) => one.name === name);
  const scopeOf = (report, id) => report.scopes.find((one) => one.id === id);
  const exportNames = (report) => report.exports.map((one) => one.name);

  const build = async (extra = {}) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "nastik-python-"));
    for (const [rel, body] of Object.entries({ ...TREE, ...extra })) {
      const abs = path.join(dir, rel);
      await fs.mkdir(path.dirname(abs), { recursive: true });
      await fs.writeFile(abs, body, "utf8");
    }
    const ws = await createWorkspace([dir], { stateDir: path.join(dir, ".super-nastik") });
    indexFor(ws).invalidate();
    return { dir, ws, at: (rel) => path.join(dir, rel), ctx: { ws, config: {}, signal: null, approve: async () => "once" } };
  };
  const clean = (dir) => fs.rm(dir, { recursive: true, force: true });
  const gate = async (ws, abs, rel, content) => diagnose({ abs, rel, content, ws });
  const kinds = (report) => report.findings.map((one) => one.kind);

  // ---------------------------------------------------------------- the tokenizer

  test("indentation is emitted as block structure, so a resolver can see blocks it cannot read", () => {
    const tokens = tokenize("def go():\n    value = 1\n    return value\n").tokens;
    const shape = tokens.map((one) => one.kind).filter((kind) => kind === "indent" || kind === "dedent");
    assert.deepEqual(shape, ["indent", "dedent"], "one block opened and one closed, with no character of its own");
    assert.ok(codeTokens(tokens).some((one) => one.kind === "indent"),
      "and unlike the JavaScript lexer's whitespace, they survive the filter, because here they are the syntax");
    assert.equal(codeTokens(tokens).some((one) => one.kind === "eof"), false);
  });

  test("a triple-quoted string is one token, and a hash inside it does not start a comment", () => {
    const report = read('DOC = """\n# not a comment\nstill string\n"""\nvalue = 1\n');
    assert.deepEqual(messages(report), [], "the literal closes on line 4, so nothing is left open");
    assert.deepEqual(exportNames(report), ["DOC", "value"],
      "`value` is reached, which it would not be if the string had been read as a comment to end of line");
  });

  test("an f-string's braces hold code, and its prose does not", () => {
    const report = read('name = "x"\nline = f"hello {name} # not a comment"\n');
    assert.deepEqual(messages(report), []);
    assert.equal(declOf(report, "name").references, 2,
      "the write on line 1 and the read inside the braces on line 2: the text around them is not a third");
    assert.equal(report.references.filter((one) => one.name === "hello").length, 0,
      "a word in the literal part of an f-string is prose");
  });

  test("a backslash before a line break continues the line, and one before anything else does not", () => {
    const joined = read("total = 1 + \\\n    2\n");
    assert.deepEqual(messages(joined), [], "the two lines are one statement");
    assert.deepEqual(joined.declarations.map((one) => one.name), ["total"],
      "and the second line is not a statement of its own");

    const stray = read("total = 1 + \\ \nvalue = 2\n");
    assert.deepEqual(messages(stray), ["a backslash here continues nothing: only a line break may follow one"],
      "a space after the backslash is the fault, and naming it is more use than reporting the line as unreadable");
  });

  test("the three faults a half-written Python file actually has are each named with their line", () => {
    assert.deepEqual(messages(read('text = "never closed\nvalue = 1\n')), ["unterminated string"]);

    const open = read("rows = [1,\n2\nvalue = 3\n");
    assert.deepEqual(messages(open), ["a [ opened on line 1 is never closed"],
      "the bracket is named, and so is the line it was opened on, because that is the line to go back to");

    const stepped = read("def go():\n        value = 1\n    return value\n");
    assert.deepEqual(messages(stepped), ["this line is indented to a level no enclosing block opened"],
      "a dedent that lands between two open levels is Python's own IndentationError, not a rounding decision");
    assert.equal(stepped.problems[0].line, 3);
  });

  test("every answer carries what this reading of Python cannot see", () => {
    const report = read("value = 1\n");
    assert.deepEqual(report.limits, PY_LIMITS);
    assert.equal(PY_LIMITS.length, 5);
    assert.ok(PY_LIMITS.some((line) => /getattr/.test(line)), "a name reached dynamically is the first thing missed");
    assert.ok(PY_LIMITS.some((line) => /reported as a duplicate declaration/.test(line)),
      "and a name bound twice is the check this reader deliberately does not run");
  });

  // ---------------------------------------------------------------- scopes and bindings

  test("an if and its else bind into the function around them, because Python has no block scope", () => {
    const report = read("def outer():\n    if True:\n        inner = 1\n    else:\n        inner = 2\n    return inner\n");
    const both = report.declarations.filter((one) => one.name === "inner");
    assert.equal(both.length, 2, "two writes, and in Python two writes to one name are two records");
    assert.deepEqual([...new Set(both.map((one) => one.scope))], [1],
      "and both land in the function's scope, so the return on line 6 resolves to one of them");
    assert.deepEqual(report.unresolved, [], "nothing is left over");
  });

  test("an attribute assigned on self is a field of the class, so a bare name is not a use of it", () => {
    const report = read("class Bag:\n    def __init__(self, rows):\n        self.count = len(rows)\n\n    def show(self):\n        return count\n");
    const field = declOf(report, "count");
    assert.equal(field.kind, "field");
    assert.equal(scopeOf(report, field.scope).kind, "class", "it belongs to the class, not to the method that wrote it");
    assert.deepEqual(report.unresolved.map((one) => `${one.name}:${one.line}`), ["count:6"],
      "`count` on its own is not `self.count`, and saying so is the whole point of resolving rather than matching");
    assert.equal(declOf(report, "__init__").kind, "constructor");
    assert.equal(declOf(report, "show").kind, "method");
  });

  test("global and nonlocal redirect a binding rather than declaring a new one", () => {
    const lifted = read("def go():\n    global total\n    total = 1\n    return total\n");
    assert.equal(declOf(lifted, "total").via, "global");
    assert.ok(scopeOf(lifted, 0).names.includes("total"),
      "the module scope gains the name, which is what `global` is for");

    const outer = read("def outer():\n    value = 1\n\n    def inner():\n        nonlocal value\n        value = 2\n\n    return value\n");
    assert.equal(outer.declarations.filter((one) => one.name === "value").length, 1,
      "`nonlocal` points at the binding one scope out; it does not make a second one");
    assert.deepEqual(scopeOf(outer, 2).names, [], "so the inner function declares nothing at all");
  });

  test("a comprehension has a scope of its own and leaks nothing out of it", () => {
    const report = read("def go():\n    return [x * 2 for x in range(3)]\n");
    const inner = report.scopes.find((one) => one.kind === "comprehension");
    assert.ok(inner, "the comprehension is a scope");
    assert.deepEqual(inner.names, ["x"]);
    assert.ok(!scopeOf(report, 1).names.includes("x"), "and `x` is not visible in the function after it");
    assert.deepEqual(report.unresolved, []);
  });

  test("a builtin is resolved as a global rather than reported as a name nobody declared", () => {
    const report = read("def go(rows):\n    return len(sorted(rows))\n");
    assert.deepEqual(report.unresolved, [], "len and sorted are Python's, not this file's");
    const call = report.references.find((one) => one.name === "len");
    assert.equal(call.global, true, "and they are marked as coming from outside the file");
    assert.equal(call.declaration, null);
  });

  // ---------------------------------------------------------------- imports and the surface

  test("each shape of import records the name bound here and the name asked for there", () => {
    const report = read("import os.path\nimport numpy as np\nfrom . import sibling\nfrom .deep.thing import dig as excavate\n");
    const spec = (name) => declOf(report, name);
    assert.equal(spec("os").spec, "os.path", "`import os.path` binds `os` and reaches os.path");
    assert.equal(spec("np").spec, "numpy");
    assert.ok(!spec("np").imported, "an aliased module import has no separate imported name");
    assert.equal(spec("sibling").spec, ".");
    assert.equal(spec("sibling").imported, "sibling", "`from . import sibling` asks the package for one of its own");
    assert.equal(spec("excavate").spec, ".deep.thing");
    assert.equal(spec("excavate").imported, "dig", "the name to look for over there is `dig`, not `excavate`");
  });

  test("a __future__ import is a directive, so it is never called an unused import", () => {
    const report = read("from __future__ import annotations\n\n\ndef go(rows: list) -> int:\n    return len(rows)\n");
    assert.equal(report.imports[0].spec, "__future__");
    assert.equal(report.imports[0].sideEffect, true, "it changes how the file is compiled and binds nothing to use");
    assert.equal(declOf(report, "annotations"), undefined, "so there is no binding for a checker to call idle");
  });

  test("a star import widens the surface without naming what it adds, and silences the unresolved list", () => {
    const report = read("from app.helpers import *\n\n\ndef go(rows):\n    return shape(rows)\n");
    const star = report.exports.find((one) => one.name === "*");
    assert.equal(star.kind, "re-export");
    assert.equal(star.from, "app.helpers");
    assert.deepEqual(report.unresolved, [],
      "`shape` was never imported by name and may still be there, so calling it undeclared would be a guess");
  });

  test("__all__ decides the surface where it is written, including what append and extend add to it", () => {
    const report = read('__all__ = ["one"]\n__all__.extend(["two"])\n__all__.append("ghost")\n\none = 1\ntwo = 2\n_hidden = 3\n');
    assert.deepEqual(exportNames(report), ["one", "two", "ghost"],
      "a list built over three statements is still the list");
    assert.ok(!exportNames(report).includes("_hidden"), "and a name outside it is private however it is spelled");
    const absent = report.exports.find((one) => one.name === "ghost");
    assert.equal(absent.localStart, undefined,
      "`ghost` is promised and not defined, so there is no range in this file to point at");
  });

  test("with no __all__ the surface is every top-level name that does not begin with an underscore", () => {
    const report = read("value = 1\n_hidden = 2\n\n\ndef _helper():\n    return _hidden\n\n\ndef go():\n    return _helper()\n");
    assert.deepEqual(exportNames(report), ["value", "go"]);
    assert.equal(declOf(report, "_helper").exported, false,
      "the convention is the only surface Python has, so it is the one read here");
  });

  test("a name's own assignment counts as a reference, a definition does not, and an import never does", () => {
    const report = read("import os\n\nsquares = [1]\n\n\ndef _hidden():\n    return squares\n");
    assert.equal(declOf(report, "squares").references, 2, "the write on line 3 and the read on line 7");
    assert.equal(declOf(report, "_hidden").references, 0,
      "a def that nothing calls has no uses, so `find_references` can say so");
    assert.equal(declOf(report, "os").references, 0,
      "an import binds without using, which is exactly what makes an unused import detectable");
  });

  // ---------------------------------------------------------------- resolving a dotted name

  test("a relative import finds the module beside it, and a package by the __init__.py it means", async () => {
    const { dir, ws, at } = await build();
    const index = indexFor(ws);
    const seen = {};
    for (const spec of [".helpers", ".store", ".store.deep.digger", "os", "requests"]) {
      const found = await index.resolveSpec(at("app/main.py"), spec);
      seen[spec] = found.kind === "file" ? path.relative(dir, found.abs).split(path.sep).join("/") : found.kind;
    }
    assert.deepEqual(seen, {
      ".helpers": "app/helpers.py",
      ".store": "app/store/__init__.py",
      ".store.deep.digger": "app/store/deep/digger.py",
      os: "builtin",
      requests: "package",
    }, "a dotted name is a path, a package is its __init__.py, and a name that is neither is said to be which");
    await clean(dir);
  });

  test("`from . import main` draws the edge to the submodule, which the __init__.py never mentions", async () => {
    const { dir, ws, at } = await build();
    const index = indexFor(ws);
    const entry = await index.entry(at("app/__init__.py"));
    const record = entry.out.imports.find((one) => one.spec === ".");
    const found = await index.resolveImport(at("app/__init__.py"), record);
    assert.equal(found.target.abs, at("app/__init__.py"), "the package itself is the module asked for");
    assert.deepEqual(found.submodules.map((one) => `${one.name}=${path.basename(one.abs)}`), ["main=main.py"],
      "and `main` is a legal import from it purely because the file sits beside the __init__.py");
    await clean(dir);
  });

  test("an absolute dotted import resolves from the first folder above the package, so a test outside it works", async () => {
    const { dir, ws, at } = await build();
    const index = indexFor(ws);
    const module = await index.resolveSpec(at("tests/test_main.py"), "app.main");
    assert.equal(module.abs, at("app/main.py"),
      "`tests` has no __init__.py, so the search starts at the attached folder and `app` is found there");
    const entry = await index.entry(at("tests/test_main.py"));
    const found = await index.resolveImport(at("tests/test_main.py"), entry.out.imports.find((one) => one.spec === "app"));
    assert.equal(found.target.abs, at("app/__init__.py"));
    assert.deepEqual(found.submodules.map((one) => one.name), ["helpers"],
      "`from app import helpers` is a submodule import, and the graph gets that edge too");
    await clean(dir);
  });

  test("in a folder with no __init__.py a bare name means the file beside it", async () => {
    const { dir, ws, at } = await build();
    const found = await indexFor(ws).resolveSpec(at("scripts/tool.py"), "sibling");
    assert.equal(found.abs, at("scripts/sibling.py"),
      "a flat scripts folder is how most Python starts, and `import sibling` there is not a package");
    await clean(dir);
  });

  test("a relative import that lands nowhere is missing, and an absolute one is only unresolved", async () => {
    const { dir, ws } = await build({
      "app/edge.py": "from .nowhere import thing\nimport unvendored\n\n\ndef go():\n    return thing(unvendored)\n",
    });
    const traced = await depsTool.run({ path: "app/edge.py" }, { ws, signal: null });
    assert.equal(traced.data.missing, 1, "`.nowhere` is a path this package does not have, and that is a fault");
    assert.match(traced.output, /line 1: \.nowhere/);
    assert.match(traced.output, /package unvendored/,
      "`unvendored` may be installed in an environment this index cannot see, so it is named a package, not a hole");
    await clean(dir);
  });

  // ---------------------------------------------------------------- the post-edit gate

  test("a name taken from a Python module that has no such name is an error, with the surface named", async () => {
    const { dir, ws, at } = await build();
    const report = await gate(ws, at("probe.py"), "probe.py",
      "from app.helpers import shape, ghost\n\n\ndef go(rows):\n    return shape(rows)\n");
    assert.equal(report.language, "python");
    const absent = report.findings.find((one) => one.kind === "export");
    assert.ok(absent, "app.helpers defines shape and _private, and `ghost` is neither");
    assert.equal(absent.severity, "error");
    assert.match(absent.message, /ghost is taken from "app\.helpers", which has no such export — it exports shape/,
      "`_private` is not offered as a near miss, because the underscore says it is not on the surface");
    await clean(dir);
  });

  test("a submodule of a package is not called absent, though the __init__.py never names it", async () => {
    const { dir, ws, at } = await build();
    const report = await gate(ws, at("probe.py"), "probe.py",
      "from app import helpers, main\n\n\ndef go(rows):\n    return helpers.shape(rows) + main.run(rows)\n");
    assert.deepEqual(report.findings, [],
      "`main` is in __all__ and `helpers` is not, but both are files beside the __init__.py and both are importable");
    await clean(dir);
  });

  test("a module with a __getattr__ has an open surface, so nothing is reported absent from it", async () => {
    const { dir, ws, at } = await build({ "app/lazy.py": "def __getattr__(name):\n    return name\n" });
    const report = await gate(ws, at("probe.py"), "probe.py",
      "from app.lazy import anything\n\n\ndef go():\n    return anything\n");
    assert.equal(report.findings.filter((one) => one.kind === "export").length, 0,
      "PEP 562 lets a module answer for a name it never defined, so the surface cannot be enumerated");
    await clean(dir);
  });

  test("an import nothing uses is worth a word, and the two places that convention forbids saying it are quiet", async () => {
    const { dir, ws, at } = await build();
    const idle = await gate(ws, at("probe.py"), "probe.py", "import os\nimport sys\n\n\ndef go():\n    return os.sep\n");
    const unused = idle.findings.find((one) => one.kind === "unused");
    assert.equal(unused.severity, "warning");
    assert.match(unused.message, /sys is imported and never used/);
    assert.equal(unused.line, 2);

    const init = await gate(ws, at("app/__init__.py"), "app/__init__.py", TREE["app/__init__.py"]);
    assert.deepEqual(init.findings, [],
      "an __init__.py imports in order to re-export, so an import it never calls is the point of the file");

    const listed = await gate(ws, at("probe.py"), "probe.py", 'from app.helpers import shape\n\n__all__ = ["shape"]\n');
    assert.deepEqual(listed.findings, [], "and a name in __all__ is used by being there");
    await clean(dir);
  });

  test("a name bound twice at module level is not reported, because in Python it is not a mistake", async () => {
    const { dir, ws, at } = await build();
    const report = await gate(ws, at("probe.py"), "probe.py", "def f():\n    return 1\n\n\ndef f():\n    return 2\n");
    assert.deepEqual(report.findings, [],
      "rebinding is how Python does conditional imports, decorators and platform branches: it cannot be a finding");
    assert.equal(kinds(report).includes("duplicate"), false);
    await clean(dir);
  });

  test("a Python file that does not tokenize stops at that, and its bindings are not guessed at", async () => {
    const { dir, ws, at } = await build();
    const report = await gate(ws, at("probe.py"), "probe.py", "def broken(:\n    return 1\n");
    assert.equal(report.partial, true);
    assert.deepEqual([...new Set(kinds(report))], ["structure"]);
    const text = formatDiagnostics(report);
    assert.match(text, /a \( opened on line 1 is never closed/);
    assert.match(text, /Fix the errors above before you go on/);
    await clean(dir);
  });

  // ---------------------------------------------------------------- the five code tools

  test("outline reads a Python file as nesting, signatures and resolved imports", async () => {
    const { dir, ws } = await build();
    const ctx = { ws, signal: null };
    const out = await outlineTool.run({ path: "app/main.py" }, ctx);
    assert.equal(out.data.indexed, true);
    assert.doesNotMatch(out.output, /by line pattern/, "Python is read, not matched");
    assert.match(out.output, /function\s+run\(rows\)/);
    assert.match(out.output, /\.store\.deep\.digger\s+app[\\/]store[\\/]deep[\\/]digger\.py/,
      "a dotted relative import is shown as the file it lands on");
    assert.match(out.output, /os\s+builtin/);
    assert.match(out.output, /requests\s+package requests/);

    const cls = await outlineTool.run({ path: "app/store/core.py" }, ctx);
    assert.match(cls.output, /class\s+Bag/);
    assert.match(cls.output, /constructor __init__\(self, rows\)/, "`__init__` is the constructor, and is shown as one");
    await clean(dir);
  });

  test("find_symbol counts a Python def, and a docstring that spells the name is not one", async () => {
    const { dir, ws } = await build();
    const found = await findSymbolTool.run({ name: "shape" }, { ws, signal: null });
    assert.equal(found.data.patterned, 0, "every answer came from the index");
    assert.equal(found.data.count, 3, "the def, and the two imports that bind the name here");
    assert.match(found.output, /app[\\/]helpers\.py:1\s+function/);
    assert.match(found.output, /app[\\/]main\.py:1\s+import/);
    assert.ok(!found.output.includes("Shape the rows"), "the docstring names it and declares nothing");
    await clean(dir);
  });

  test("find_references separates a use of the binding from an attribute that shares its name", async () => {
    const { dir, ws } = await build();
    const found = await findReferencesTool.run({ name: "shape" }, { ws, signal: null });
    assert.equal(found.data.total, 1, "one call of the imported binding, in app/main.py");
    assert.equal(found.data.members, 1, "`helpers.shape` in the test is an attribute, and is counted apart");
    assert.equal(found.data.declarations, 3);
    assert.match(found.output, /member access(es)? named "shape" are left out/);

    const shown = await findReferencesTool.run({ name: "shape", members: true }, { ws, signal: null });
    assert.equal(shown.data.total, 2, "asked for, the attribute appears");
    assert.match(shown.output, /helpers\.shape/);
    await clean(dir);
  });

  test("project_map puts a Python package in the graph and names its outside packages", async () => {
    const { dir, ws } = await build();
    const map = await projectMapTool.run({}, { ws, signal: null });
    assert.equal(map.data.files, 10, "every Python file in the tree, and nothing else");
    assert.equal(map.data.missing, 0);
    assert.equal(map.data.cycles, 0,
      "app/__init__.py imports app/main.py which imports back through .helpers, and neither closes a ring");
    assert.equal(map.data.packages, 1);
    assert.match(map.output, /3 importers\s+app[\\/]helpers\.py/,
      "the __init__.py, main.py and the test all reach it, the last through a submodule edge");
    assert.match(map.output, /1\s+requests/);
    await clean(dir);
  });

  test("impacted_tests reads the Python graph backwards, at one hop and at three", async () => {
    const { dir, ws } = await build();
    const ctx = { ws, config: { testCommand: "python3 -m pytest" }, signal: null, approve: async () => "once" };
    const near = await getTool("impacted_tests").run({ paths: ["app/helpers.py"], run: false }, ctx);
    assert.equal(near.data.tests, 1);
    assert.match(near.output, /tests[\\/]test_main\.py\s+\(imports it directly\)/);
    assert.match(near.output, /\$ python3 -m pytest tests[\\/]test_main\.py/, "and the command is narrowed to it");

    const far = await getTool("impacted_tests").run({ paths: ["app/store/core.py"], run: false }, ctx);
    assert.match(far.output, /3 imports away/, "core.py is reached through app/store/__init__.py and app/main.py");

    const orphan = await getTool("impacted_tests").run({ paths: ["scripts/sibling.py"], run: false }, ctx);
    assert.equal(orphan.data.tests, 0);
    assert.equal(orphan.data.narrowed, false, "nothing to narrow to is not the same as narrowing to nothing");
    await clean(dir);
  });

  // ---------------------------------------------------------------- what it declines to do

  test("rename_symbol and move_file refuse a Python file by name, and say what to do instead", async () => {
    const { dir, ws } = await build();
    const ctx = { ws, config: {}, signal: null, approve: async () => "once" };
    const renamed = await getTool("rename_symbol").run({ path: "app/helpers.py", name: "shape", to: "figure" }, ctx);
    assert.equal(renamed.ok, false);
    assert.match(renamed.output, /reads bindings in JavaScript and TypeScript only/);
    assert.match(renamed.output, /getattr/, "the reason is given, because a refusal without one reads as a gap");
    assert.match(renamed.output, /Use find_references/, "and the tool that does answer is named");

    const moved = await getTool("move_file").run({ from: "app/helpers.py", to: "app/shapes.py" }, ctx);
    assert.equal(moved.ok, false);
    assert.match(moved.output, /a module's own dotted name is what its importers wrote down/);
    assert.match(moved.output, /Move it with run_command/);
    assert.equal(await fs.readFile(path.join(dir, "app/helpers.py"), "utf8"), TREE["app/helpers.py"],
      "and nothing was half rewritten on the way to refusing");
    await clean(dir);
  });

  test("check_syntax reports a Python file that will not parse, whichever reader is available", async () => {
    const { dir, ws } = await build({ "app/bad.py": "def broken(:\n    return 1\n" });
    const ctx = { ws, config: {}, signal: null, approve: async () => "once" };
    const bad = await getTool("check_syntax").run({ path: "app/bad.py" }, ctx);
    assert.equal(bad.ok, false, "an unclosed bracket is a fault Python's parser and the bundled one both see");
    assert.equal(bad.data.problems, 1);
    assert.match(bad.output, /line 1/, "with a line to go to, whether the message came from ast.parse or the tokenizer");

    const good = await getTool("check_syntax").run({ path: "app/main.py" }, ctx);
    assert.equal(good.ok, true);
    assert.equal(good.data.bindings, 1, "it parsed, so its bindings were checked as well");
    assert.match(good.output, /Everything parses, and every import resolves/);
    await clean(dir);
  });

  test("check_syntax finds a binding fault in a Python file nobody just wrote", async () => {
    const { dir, ws } = await build({ "app/stale.py": "from .helpers import gone\n\n\ndef go():\n    return gone()\n" });
    const ctx = { ws, config: {}, signal: null, approve: async () => "once" };
    const checked = await getTool("check_syntax").run({ path: "app/stale.py" }, ctx);
    assert.equal(checked.ok, false, "it parses, and it still cannot run");
    assert.equal(checked.data.problems, 0, "nothing here failed to parse");
    assert.match(checked.output, /1 binding problem/);
    assert.match(checked.output, /gone is taken from "\.helpers"/);
    await clean(dir);
  });

  // ---------------------------------------------------------------- the one language seam

  test("one module answers which language a file is and who reads it, and Python is among them", () => {
    assert.equal(languageOf("a/b.py"), "python");
    assert.equal(languageOf("a/b.pyi"), "python");
    assert.equal(isPythonFile("a/b.py"), true);
    assert.equal(isPython("a/b.py"), true, "python.js answers for itself, and language.js asks it");
    assert.equal(isIndexable("a/b.py"), true);
    assert.equal(isIndexable("a/b.rb"), false, "a language with no reader is said to have none");
    assert.equal(limitsFor("python"), PY_LIMITS, "and the caveats printed under an answer are Python's own");
    assert.notEqual(limitsFor("javascript"), PY_LIMITS);
    assert.equal(limitsFor(languageOf("a/b.py")), PY_LIMITS, "which is reached from a path through one call");
  });

  test("analyzeSource sends a file to the reader for its language without the caller choosing", () => {
    const python = analyzeSource("def go():\n    return 1\n", { file: "a.py" });
    assert.equal(python.declarations[0].kind, "function");
    assert.deepEqual(python.problems, []);
    const script = analyzeSource("export const go = () => 1;\n", { file: "a.js" });
    assert.equal(script.declarations[0].name, "go");
    assert.notDeepEqual(script.limits, PY_LIMITS, "the two readers carry their own limits, and neither borrows");
  });
}
