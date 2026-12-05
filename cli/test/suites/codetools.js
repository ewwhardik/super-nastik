// The code tools, tested on the cases a text search gets wrong. Every one of these files
// is written so that grep, and the line patterns these tools used to rely on, would answer
// confidently and wrongly: the word in a comment, the word in a string, the word in JSX
// prose, the property that shares a local's name, the second file whose name ends the same
// way. A tool that answers "no references" when there are five, or lists a file that never
// imported anything, is worse than no tool at all, because it is believed.
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { outlineTool, findSymbolTool, findReferencesTool, depsTool, projectMapTool } from "../../src/tools/code.js";
import { indexFor } from "../../src/codeindex.js";

// One file, holding every way a name can appear without being a use of the binding.
const APP = `import { helper } from "./helper.js";

// render is mentioned here, and this comment must never count as a use.
const label = "call render() twice";

export function render(node) {
  return page.render(node);
}

export const Panel = () => <div title="render">render is prose, not a call</div>;

render(helper);
`;

const HELPER = "export const helper = 1;\n";

// A second file whose name ends the same way as the first. The old importer search matched
// the basename inside any quoted string, so this file's importer was reported as an
// importer of app.js — the exact false positive the index removes.
const DECOY = 'import { render } from "./app.js";\nexport const other = render;\n';

const PY = "def render(node):\n    return node\n";

// A language the index has no reader for, kept in the fixture on purpose: two of these tests
// exist to prove that an answer from a line pattern is never dressed up as an answer from the
// index. Ruby is a fair stand-in — `def render` is the shape the fallback matches, and nothing
// here resolves a binding.
const RUBY = "# render is mentioned here too, and no reader resolves it.\ndef render(node)\n  node\nend\n";


export default function register(test, { assert, createWorkspace }) {
  const build = async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "nastik-codetools-"));
    await fs.mkdir(path.join(dir, "sub"), { recursive: true });
    await fs.writeFile(path.join(dir, "app.jsx"), APP, "utf8");
    await fs.writeFile(path.join(dir, "helper.js"), HELPER, "utf8");
    await fs.writeFile(path.join(dir, "sub", "app.js"), "export const render = 2;\n", "utf8");
    await fs.writeFile(path.join(dir, "sub", "uses.js"), DECOY, "utf8");
    await fs.writeFile(path.join(dir, "tool.py"), PY, "utf8");
    await fs.writeFile(path.join(dir, "legacy.rb"), RUBY, "utf8");
    await fs.writeFile(path.join(dir, "notes.md"), "render everything\n", "utf8");
    const ws = await createWorkspace([dir], { stateDir: path.join(dir, ".super-nastik") });
    indexFor(ws).invalidate();
    return { dir, ctx: { ws, signal: null } };
  };
  const clean = (dir) => fs.rm(dir, { recursive: true, force: true });

  test("find_symbol reports the declaration and not the four ways the word is written", async () => {
    const { dir, ctx } = await build();
    const found = await findSymbolTool.run({ name: "render" }, ctx);
    assert.equal(found.ok, true);
    const lines = found.output.split("\n").filter((line) => /^\s{2}\S.*:\d+/.test(line));
    const places = lines.map((line) => line.trim().split(/\s+/)[0]).sort();
    assert.deepEqual(places, ["app.jsx:6", "legacy.rb:2", "sub/app.js:1", "sub/uses.js:1", "tool.py:1"],
      "the function, the const, the import, the Python def and the Ruby def — not the comment,"
      + " the string or the JSX prose");
    assert.ok(!found.output.includes("must never count"), "the comment is not a declaration");
    assert.ok(!found.output.includes("render is prose"), "JSX prose is not a declaration");
    await clean(dir);
  });

  test("find_symbol falls back to line patterns for a language the index cannot read, and says so", async () => {
    const { dir, ctx } = await build();
    const found = await findSymbolTool.run({ name: "render", kind: "function" }, ctx);
    assert.match(found.output, /tool\.py:1/, "Python is read by the index, so its def is a resolved declaration");
    assert.match(found.output, /legacy\.rb:2/, "the Ruby declaration is still found");
    assert.match(found.output, /by line pattern, in languages this index does not read:[\s\S]*legacy\.rb:2/,
      "an answer from a pattern must not read as an answer from the index");
    assert.match(found.output, /matched by line pattern/, "the header says how much of the tree each path covered");
    await clean(dir);
  });

  test("find_references counts uses of the binding, and counts member access apart from them", async () => {
    const { dir, ctx } = await build();
    const found = await findReferencesTool.run({ name: "render", path: "app.jsx" }, ctx);
    assert.equal(found.data.total, 1, "one use of the binding: `render(helper)`, and `page.render` is not a second");
    assert.equal(found.data.members, 1, "the property is counted, but apart");
    assert.equal(found.data.declarations, 1, "the declaration is shown as well, and counted as itself");
    assert.ok(!found.output.includes("must never count"), "the comment line is not a reference");
    assert.ok(!found.output.includes("call render() twice"), "a string that contains the name is not a reference");
    assert.ok(!found.output.includes("prose, not a call"), "JSX text is not a reference");
    assert.match(found.output, /member access(es)? named "render" are left out/);

    const withMembers = await findReferencesTool.run({ name: "render", path: "app.jsx", members: true }, ctx);
    assert.equal(withMembers.data.total, 2, "asked for, the property appears");
    assert.match(withMembers.output, /page\.render/);
    await clean(dir);
  });

  test("find_references says nothing rather than guessing when a name is only ever written in prose", async () => {
    const { dir, ctx } = await build();
    const found = await findReferencesTool.run({ name: "twice", path: "app.jsx" }, ctx);
    assert.equal(found.summary, "no references",
      "`twice` appears in a string and nowhere else, so there is nothing to report");
    await clean(dir);
  });

  test("outline gives the nesting, the signatures and the resolved imports of an indexed file", async () => {
    const { dir, ctx } = await build();
    const out = await outlineTool.run({ path: "app.jsx" }, ctx);
    assert.equal(out.data.indexed, true);
    assert.match(out.output, /function\s+render\(node\)/, "the signature is the one written");
    assert.match(out.output, /\.\/helper\.js\s+helper\.js/, "a relative import is resolved to the file it means");
    assert.match(out.output, /exports: render, Panel/);
    assert.match(out.output, /names are used here but declared nowhere/, "`page` is not declared, and that is worth saying");
    await clean(dir);
  });

  test("outline of a file the index cannot read admits which reading it used", async () => {
    const { dir, ctx } = await build();
    const out = await outlineTool.run({ path: "legacy.rb" }, ctx);
    assert.match(out.output, /by line pattern/);
    assert.match(out.output, /may be missed or invented here/,
      "the fallback has to state what it can get wrong");
    assert.notEqual(out.data?.indexed, true);

    const python = await outlineTool.run({ path: "tool.py" }, ctx);
    assert.equal(python.data.indexed, true, "Python is read by the index, not by a pattern");
    assert.doesNotMatch(python.output, /by line pattern/);
    await clean(dir);
  });

  test("deps resolves every specifier, so a file with a similar name is not called an importer", async () => {
    const { dir, ctx } = await build();
    const traced = await depsTool.run({ path: "sub/app.js" }, ctx);
    assert.equal(traced.data.importers, 1, "sub/uses.js imports sub/app.js");
    assert.match(traced.output, /sub\/uses\.js:1/);

    const root = await depsTool.run({ path: "app.jsx" }, ctx);
    assert.equal(root.data.importers, 0,
      "nothing imports app.jsx; the file that imports ./app.js means the one beside it");
    assert.ok(!root.output.includes("uses.js"), "the old basename match reported this file here");
    assert.match(root.output, /helper\.js/, "what it does import is resolved to a path");
    await clean(dir);
  });

  test("deps names a specifier that points at nothing rather than passing over it", async () => {
    const { dir, ctx } = await build();
    await fs.writeFile(path.join(dir, "broken.js"), 'import { gone } from "./gone.js";\nexport default gone;\n', "utf8");
    const traced = await depsTool.run({ path: "broken.js" }, ctx);
    assert.equal(traced.data.missing, 1);
    assert.match(traced.output, /resolve to no file on disk/);
    await clean(dir);
  });

  test("project_map draws the tree, and names the cycle and the dead specifier in it", async () => {
    const { dir, ctx } = await build();
    await fs.writeFile(path.join(dir, "ring-a.js"), 'import { b } from "./ring-b.js";\nexport const a = b;\n', "utf8");
    await fs.writeFile(path.join(dir, "ring-b.js"), 'import { a } from "./ring-a.js";\nexport const b = a;\n', "utf8");
    await fs.writeFile(path.join(dir, "hole.js"), 'import x from "./nowhere.js";\nexport default x;\n', "utf8");
    const map = await projectMapTool.run({}, ctx);
    assert.equal(map.ok, true);
    assert.equal(map.data.files, 8, "every file the index reads, and nothing else");
    assert.equal(map.data.cycles, 1);
    assert.equal(map.data.missing, 1);
    assert.match(map.output, /ring-a\.js → ring-b\.js → ring-a\.js/);
    assert.match(map.output, /hole\.js:1\s+\.\/nowhere\.js/);
    assert.match(map.output, /helper\.js/, "the file two others import is at the top of the graph");
    assert.match(map.output, /tool\.py/, "a Python file is part of the graph");
    assert.ok(!map.output.includes("notes.md"), "a Markdown file is not part of the import graph");
    assert.ok(!map.output.includes("legacy.rb"), "a language the index does not read is not in the graph either");
    await clean(dir);
  });

  test("the index answers a second question about an unchanged file from cache, and re-reads an edited one", async () => {
    const { dir, ctx } = await build();
    const index = indexFor(ctx.ws);
    await findSymbolTool.run({ name: "render", path: "app.jsx" }, ctx);
    const first = index.stats();
    await findSymbolTool.run({ name: "Panel", path: "app.jsx" }, ctx);
    const second = index.stats();
    assert.equal(second.misses, first.misses, "nothing changed, so nothing was read again");
    assert.ok(second.hits > first.hits);

    await fs.writeFile(path.join(dir, "app.jsx"), `${APP}export const added = 1;\n`, "utf8");
    index.invalidate(path.join(dir, "app.jsx"));
    const after = await findSymbolTool.run({ name: "added", path: "app.jsx" }, ctx);
    assert.equal(after.data.count, 1, "the edited file is read again, and the new declaration is there");
    await clean(dir);
  });
}
