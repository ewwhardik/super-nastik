// Project memory: the three layers, the imports they may pull in, the token budget that
// keeps them affordable, and the four operations a session performs on them. Every case
// works inside a fresh temporary folder and points the global layer at a temporary home,
// so nothing here can read or change the real home directory.
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  DEFAULT_BUDGET,
  MAX_IMPORT_DEPTH,
  ROOT_FILE,
  budgetOf,
  displayOf,
  expandFile,
  forget,
  loadMemory,
  memoryFiles,
  memoryReport,
  memorySources,
  remember,
  searchMemory,
  slugify,
  targetFor,
} from "../../src/memory.js";

async function put(file, text) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, text, "utf8");
  return file;
}

// A temporary home and a temporary project. The configuration carries both paths, which
// is the only way the module learns where the global layer lives.
async function fixture(createWorkspace) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "nastik-memory-"));
  const project = path.join(base, "project");
  const home = path.join(base, "home");
  await fs.mkdir(project, { recursive: true });
  await fs.mkdir(home, { recursive: true });
  const stateDir = path.join(project, ".super-nastik");
  const notesDir = path.join(stateDir, "memory");
  const workspace = await createWorkspace([project], { stateDir });
  const config = { paths: { globalDir: home, projectDir: stateDir } };
  return {
    base,
    project,
    home,
    stateDir,
    notesDir,
    workspace,
    config,
    scope: { workspace, config },
    globalFile: path.join(home, ROOT_FILE),
    briefFile: path.join(project, ROOT_FILE),
    writeGlobal: (text) => put(path.join(home, ROOT_FILE), text),
    writeBrief: (text) => put(path.join(project, ROOT_FILE), text),
    writeNote: (name, text) => put(path.join(notesDir, name), text),
    writeDoc: (rel, text) => put(path.join(project, rel), text),
    read: (file) => fs.readFile(file, "utf8"),
    cleanup: () => fs.rm(base, { recursive: true, force: true }),
  };
}

const paragraph = (label) => Array.from({ length: 40 }, (_, index) => `- ${label} fact number ${index} that takes up room.`).join("\n");

export default function register(test, { assert, createWorkspace }) {
  test("memorySources lists the global brief, the project brief and every note, lowest priority first", async () => {
    const it = await fixture(createWorkspace);
    try {
      await it.writeGlobal("# Global\n");
      await it.writeBrief("# Project\n");
      await it.writeNote("build.md", "# Build\n");
      await it.writeNote("testing.md", "# Testing\n");
      const sources = await memorySources(it.scope);
      assert.deepEqual(sources.map((source) => source.scope), ["global", "root", "note", "note"]);
      assert.deepEqual(sources.slice(2).map((source) => path.basename(source.file)), ["build.md", "testing.md"]);
    } finally { await it.cleanup(); }
  });

  test("loadMemory presents the three scopes in priority order, with the global layer first", async () => {
    const it = await fixture(createWorkspace);
    try {
      await it.writeGlobal("Always answer in English.\n");
      await it.writeBrief("This project uses tabs.\n");
      await it.writeNote("notes.md", "- 2026-01-01 The port is 3000.\n");
      const loaded = await loadMemory(it.scope);
      assert.equal(loaded.blocks.length, 3);
      assert.deepEqual(loaded.blocks.map((block) => block.scope), ["global", "root", "note"]);
      assert.ok(loaded.text.indexOf("English") < loaded.text.indexOf("tabs"), "the global brief comes before the project brief");
      assert.ok(loaded.text.indexOf("tabs") < loaded.text.indexOf("port is 3000"), "the project brief comes before the project's notes");
      assert.equal(loaded.truncated, false);
    } finally { await it.cleanup(); }
  });

  test("memory from the project root beats the global file when there is not room for both", async () => {
    const it = await fixture(createWorkspace);
    try {
      await it.writeGlobal(paragraph("global"));
      await it.writeBrief(paragraph("project"));
      const loaded = await loadMemory({ ...it.scope, budget: 60 });
      assert.equal(loaded.blocks.length, 1);
      assert.equal(loaded.blocks[0].scope, "root", "the more specific layer is the one that survives");
      assert.deepEqual(loaded.dropped.map((block) => block.scope), ["global"]);
      assert.match(loaded.text, /project fact number 0/);
    } finally { await it.cleanup(); }
  });

  test("every memory file is named in a way the user would recognise", async () => {
    const it = await fixture(createWorkspace);
    try {
      assert.equal(displayOf(it.workspace, it.config, it.briefFile), ROOT_FILE);
      assert.equal(displayOf(it.workspace, it.config, it.globalFile), `~/.super-nastik/${ROOT_FILE}`);
    } finally { await it.cleanup(); }
  });

  test("an @import line on its own pulls the imported file into the text", async () => {
    const it = await fixture(createWorkspace);
    try {
      await it.writeBrief("Read the style guide.\n@docs/style.md\nThat is all.\n");
      await it.writeDoc(path.join("docs", "style.md"), "Two spaces of indentation.\n");
      const expanded = await expandFile(it.briefFile, it.scope);
      assert.match(expanded.text, /Two spaces of indentation\./);
      assert.doesNotMatch(expanded.text, /@docs\/style\.md/, "the import line is replaced by what it imported");
      assert.equal(expanded.imported.length, 1);
    } finally { await it.cleanup(); }
  });

  test("an address or a decorator is never mistaken for an import", async () => {
    const it = await fixture(createWorkspace);
    try {
      await it.writeBrief("Write to hardik@example.md when the build breaks.\n");
      const expanded = await expandFile(it.briefFile, it.scope);
      assert.match(expanded.text, /hardik@example\.md/);
      assert.equal(expanded.imported.length, 0);
    } finally { await it.cleanup(); }
  });

  test("an import further away than the depth limit is skipped and says why", async () => {
    const it = await fixture(createWorkspace);
    try {
      await it.writeBrief(`@docs/one.md\n`);
      await it.writeDoc(path.join("docs", "one.md"), "level one\n@two.md\n");
      await it.writeDoc(path.join("docs", "two.md"), "level two\n@three.md\n");
      await it.writeDoc(path.join("docs", "three.md"), "level three\n@four.md\n");
      await it.writeDoc(path.join("docs", "four.md"), "level four\n");
      const expanded = await expandFile(it.briefFile, it.scope);
      assert.match(expanded.text, /level three/);
      assert.doesNotMatch(expanded.text, /level four/, "the fourth level is beyond the limit");
      assert.match(expanded.text, new RegExp(`Memory import skipped: four\\.md is more than ${MAX_IMPORT_DEPTH} levels of imports away`));
    } finally { await it.cleanup(); }
  });

  test("an import cycle stops at the file it has already read instead of looping forever", async () => {
    const it = await fixture(createWorkspace);
    try {
      await it.writeBrief("the brief\n@docs/loop.md\n");
      await it.writeDoc(path.join("docs", "loop.md"), `back again\n@../${ROOT_FILE}\n`);
      const expanded = await expandFile(it.briefFile, it.scope);
      assert.match(expanded.text, /back again/);
      assert.match(expanded.text, /is already part of this file, so the loop stops here/);
      assert.equal(expanded.text.match(/the brief/g).length, 1, "the first file is read exactly once");
    } finally { await it.cleanup(); }
  });

  test("a missing import is reported in the text rather than crashing the read", async () => {
    const it = await fixture(createWorkspace);
    try {
      await it.writeBrief("keep this\n@docs/nope.md\nand this\n");
      const expanded = await expandFile(it.briefFile, it.scope);
      assert.match(expanded.text, /Memory import missing: docs\/nope\.md could not be read/);
      assert.match(expanded.text, /keep this/);
      assert.match(expanded.text, /and this/);
      assert.equal(expanded.imported.length, 0);
    } finally { await it.cleanup(); }
  });

  test("expandFile returns nothing at all for a file that does not exist", async () => {
    const it = await fixture(createWorkspace);
    try {
      assert.equal(await expandFile(path.join(it.project, "absent.md"), it.scope), null);
    } finally { await it.cleanup(); }
  });

  test("memoryFiles counts an imported file as part of memory", async () => {
    const it = await fixture(createWorkspace);
    try {
      await it.writeBrief("@docs/style.md\n");
      await it.writeDoc(path.join("docs", "style.md"), "no trailing whitespace\n");
      const files = await memoryFiles(it.scope);
      assert.deepEqual(files.map((row) => row.rel).sort(), [ROOT_FILE, "docs/style.md"]);
      assert.ok(files.every((row) => row.scope === "root"));
    } finally { await it.cleanup(); }
  });

  test("loadMemory keeps the highest-priority blocks when the budget is too small for all of them", async () => {
    const it = await fixture(createWorkspace);
    try {
      await it.writeGlobal(paragraph("global"));
      await it.writeBrief(paragraph("project"));
      await it.writeNote("notes.md", "- 2026-01-01 The port is 3000.\n");
      const loaded = await loadMemory({ ...it.scope, budget: 80 });
      assert.equal(loaded.truncated, true);
      assert.equal(loaded.blocks.length, 1);
      assert.equal(loaded.blocks[0].scope, "note");
      assert.deepEqual(loaded.dropped.map((block) => block.scope), ["global", "root"]);
      assert.ok(loaded.tokens <= 200, `the result should be small, got ${loaded.tokens} tokens`);
    } finally { await it.cleanup(); }
  });

  test("loadMemory appends an honest note naming what it left out and how to get it back", async () => {
    const it = await fixture(createWorkspace);
    try {
      await it.writeGlobal(paragraph("global"));
      await it.writeBrief(paragraph("project"));
      await it.writeNote("notes.md", "- 2026-01-01 The port is 3000.\n");
      const loaded = await loadMemory({ ...it.scope, budget: 80 });
      assert.match(loaded.text, /Memory was trimmed to fit a 80 token budget/);
      assert.match(loaded.text, /Left out, lowest priority first: ~\/\.super-nastik\/NASTIK\.md, NASTIK\.md/);
      assert.match(loaded.text, /Ask for a file by name if you need it/);
    } finally { await it.cleanup(); }
  });

  test("a single block that is larger than the whole budget is clipped rather than dropped", async () => {
    const it = await fixture(createWorkspace);
    try {
      await it.writeNote("notes.md", paragraph("only"));
      const loaded = await loadMemory({ ...it.scope, budget: 40 });
      assert.equal(loaded.blocks.length, 1, "the last remaining block is never thrown away");
      assert.ok(loaded.clipped > 0, "some lines were left out");
      assert.equal(loaded.truncated, true);
      assert.match(loaded.text, new RegExp(`The last ${loaded.clipped} lines of this file were left out`));
      assert.match(loaded.text, /only fact number 0/, "the beginning of the file is what is kept");
    } finally { await it.cleanup(); }
  });

  test("loadMemory reports empty memory without inventing anything", async () => {
    const it = await fixture(createWorkspace);
    try {
      const loaded = await loadMemory(it.scope);
      assert.deepEqual(loaded.blocks, []);
      assert.equal(loaded.text, "");
      assert.equal(loaded.truncated, false);
      assert.equal(loaded.budget, DEFAULT_BUDGET);
    } finally { await it.cleanup(); }
  });

  test("budgetOf uses the setting when it is sensible and the default when it is not", () => {
    assert.equal(budgetOf({}), DEFAULT_BUDGET);
    assert.equal(budgetOf({ memoryBudget: "not a number" }), DEFAULT_BUDGET);
    assert.equal(budgetOf({ memoryBudget: -5 }), DEFAULT_BUDGET);
    assert.equal(budgetOf({ memoryBudget: 500 }), 500);
  });

  test("remember creates the notes file the first time anything is recorded", async () => {
    const it = await fixture(createWorkspace);
    try {
      const result = await remember("The tests are run with npm test.", it.scope);
      assert.equal(result.ok, true);
      assert.equal(result.added, true);
      assert.equal(result.scope, "note");
      assert.equal(result.file, path.join(it.notesDir, "notes.md"));
      const body = await it.read(result.file);
      assert.match(body, /^# Project notes/);
      assert.match(body, /The tests are run with npm test\./);
    } finally { await it.cleanup(); }
  });

  test("remember dates the entry it appends", async () => {
    const it = await fixture(createWorkspace);
    try {
      const result = await remember("The port is 3000.", { ...it.scope, at: new Date("2026-03-04T09:00:00Z") });
      assert.equal(result.line, "- 2026-03-04 The port is 3000.");
      assert.match(await it.read(result.file), /- 2026-03-04 The port is 3000\./);
    } finally { await it.cleanup(); }
  });

  test("remember refuses to add a line that is already there", async () => {
    const it = await fixture(createWorkspace);
    try {
      await remember("The tests are run with npm test.", { ...it.scope, at: new Date("2026-01-01T00:00:00Z") });
      const again = await remember("the   tests are run with NPM TEST.", it.scope);
      assert.equal(again.ok, true);
      assert.equal(again.added, false);
      assert.equal(again.duplicate, true);
      assert.equal(again.line, "- 2026-01-01 The tests are run with npm test.");
      const body = await it.read(again.file);
      assert.equal(body.match(/npm test/gi).length, 1, "nothing was written a second time");
    } finally { await it.cleanup(); }
  });

  test("remember appends to a file without disturbing what is already in it", async () => {
    const it = await fixture(createWorkspace);
    try {
      await it.writeNote("notes.md", "# Project notes\n\n- 2026-01-01 An older fact.\n");
      const result = await remember("A newer fact.", it.scope);
      const body = await it.read(result.file);
      assert.match(body, /An older fact\./);
      assert.ok(body.indexOf("An older fact") < body.indexOf("A newer fact"), "the new line goes at the end");
      assert.equal(body.match(/# Project notes/g).length, 1, "the heading is not repeated");
    } finally { await it.cleanup(); }
  });

  test("remember with a topic writes to a file of its own, named after the topic", async () => {
    const it = await fixture(createWorkspace);
    try {
      const result = await remember("The build output goes to dist and is generated.", { ...it.scope, topic: "Build & Release" });
      assert.equal(path.basename(result.file), "build-release.md");
      assert.match(await it.read(result.file), /^# Build & Release/);
      const other = await remember("The API is versioned under /v2.", { ...it.scope, topic: "api" });
      assert.equal(path.basename(other.file), "api.md");
      assert.notEqual(other.file, result.file, "facts about different subjects live in different files");
    } finally { await it.cleanup(); }
  });

  test("remember at the root scope writes the project brief instead of a dated note", async () => {
    const it = await fixture(createWorkspace);
    try {
      const result = await remember("Never edit the generated folder by hand.", { ...it.scope, scope: "root" });
      assert.equal(result.file, it.briefFile);
      assert.match(await it.read(result.file), /^# Project memory/);
    } finally { await it.cleanup(); }
  });

  test("remember refuses an empty note and explains itself", async () => {
    const it = await fixture(createWorkspace);
    try {
      const result = await remember("   ", it.scope);
      assert.equal(result.ok, false);
      assert.equal(result.error, "A memory note cannot be empty.");
    } finally { await it.cleanup(); }
  });

  test("targetFor and slugify agree on where a topic belongs", async () => {
    const it = await fixture(createWorkspace);
    try {
      assert.equal(slugify("Build & Release"), "build-release");
      assert.equal(slugify(""), "notes");
      const target = targetFor({ ...it.scope, topic: "Testing" });
      assert.equal(target.file, path.join(it.notesDir, "testing.md"));
    } finally { await it.cleanup(); }
  });

  test("forget removes only the matching lines and reports every one of them", async () => {
    const it = await fixture(createWorkspace);
    try {
      await it.writeNote("notes.md", "# Project notes\n\n- 2026-01-01 The port is 3000.\n- 2026-01-02 The tests are run with npm test.\n");
      await it.writeBrief("The port is documented in the readme.\nUse two spaces.\n");
      const result = await forget("port", it.scope);
      assert.equal(result.ok, true);
      assert.equal(result.count, 2);
      assert.deepEqual(result.removed.map((row) => row.rel).sort(), [ROOT_FILE, ".super-nastik/memory/notes.md"].sort());
      assert.ok(result.removed.every((row) => /port/i.test(row.text)));
      const notes = await it.read(path.join(it.notesDir, "notes.md"));
      assert.doesNotMatch(notes, /3000/);
      assert.match(notes, /npm test/, "the line that did not match is still there");
      assert.match(await it.read(it.briefFile), /Use two spaces\./);
    } finally { await it.cleanup(); }
  });

  test("forget leaves every file alone when nothing matches", async () => {
    const it = await fixture(createWorkspace);
    try {
      await it.writeNote("notes.md", "- 2026-01-01 The port is 3000.\n");
      const before = await it.read(path.join(it.notesDir, "notes.md"));
      const result = await forget("kubernetes", it.scope);
      assert.equal(result.count, 0);
      assert.deepEqual(result.files, []);
      assert.equal(await it.read(path.join(it.notesDir, "notes.md")), before);
    } finally { await it.cleanup(); }
  });

  test("forget without a pattern asks for one instead of emptying memory", async () => {
    const it = await fixture(createWorkspace);
    try {
      await it.writeNote("notes.md", "- 2026-01-01 The port is 3000.\n");
      const result = await forget("   ", it.scope);
      assert.equal(result.ok, false);
      assert.equal(result.error, "Say which text to forget.");
      assert.match(await it.read(path.join(it.notesDir, "notes.md")), /3000/);
    } finally { await it.cleanup(); }
  });

  test("searchMemory ranks a close match above a weak one", async () => {
    const it = await fixture(createWorkspace);
    try {
      await it.writeNote("notes.md", [
        "# Project notes",
        "",
        "- 2026-01-01 The command palette is generated from a manifest.",
        "- 2026-01-02 The test command is npm test in the server folder.",
        "",
      ].join("\n"));
      const hits = await searchMemory("test command", it.scope);
      assert.equal(hits.length, 2);
      assert.match(hits[0].text, /npm test/);
      assert.ok(hits[0].score > hits[1].score, `${hits[0].score} should beat ${hits[1].score}`);
      assert.deepEqual(hits[0].matched.sort(), ["command", "test"]);
    } finally { await it.cleanup(); }
  });

  test("searchMemory says which file and line a match came from", async () => {
    const it = await fixture(createWorkspace);
    try {
      await it.writeNote("build.md", "# Build\n\n- 2026-01-01 The bundle is built with esbuild.\n");
      const hits = await searchMemory("esbuild", it.scope);
      assert.equal(hits.length, 1);
      assert.equal(hits[0].rel, ".super-nastik/memory/build.md");
      assert.equal(hits[0].scope, "note");
      assert.equal(hits[0].line, 3);
    } finally { await it.cleanup(); }
  });

  test("searchMemory returns nothing when memory has no answer", async () => {
    const it = await fixture(createWorkspace);
    try {
      await it.writeNote("notes.md", "- 2026-01-01 The port is 3000.\n");
      assert.deepEqual(await searchMemory("kubernetes ingress", it.scope), []);
      assert.deepEqual(await searchMemory("", it.scope), []);
    } finally { await it.cleanup(); }
  });

  test("memoryReport counts the files, the lines and the tokens memory costs", async () => {
    const it = await fixture(createWorkspace);
    try {
      await it.writeGlobal("Always answer in English.\n");
      await it.writeNote("notes.md", "# Project notes\n\n- 2026-01-01 The port is 3000.\n");
      const report = await memoryReport(it.scope);
      assert.equal(report.files.length, 2);
      assert.deepEqual(report.files.map((row) => row.scope), ["global", "note"]);
      assert.equal(report.files[0].lines, 1);
      assert.equal(report.files[1].lines, 3);
      assert.ok(report.files.every((row) => row.tokens > 0 && row.bytes > 0));
      assert.equal(report.tokens, report.files.reduce((sum, row) => sum + row.tokens, 0));
      assert.equal(report.budget, DEFAULT_BUDGET);
      assert.equal(report.overBudget, false);
    } finally { await it.cleanup(); }
  });

  test("memoryReport says plainly when memory has outgrown its budget", async () => {
    const it = await fixture(createWorkspace);
    try {
      await it.writeNote("notes.md", paragraph("large"));
      const report = await memoryReport({ workspace: it.workspace, config: { ...it.config, memoryBudget: 20 } });
      assert.equal(report.budget, 20);
      assert.equal(report.overBudget, true);
      assert.ok(report.tokens > 20);
    } finally { await it.cleanup(); }
  });
}
