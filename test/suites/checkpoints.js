// Checkpoints: the bytes of every file a change is about to touch, saved just before the
// change lands, and the rewind that puts them back. Every case builds a fresh temporary
// project and points the store at a folder inside it, so nothing here can read or change
// the real home directory.
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  DEFAULT_MAX,
  MAX_FILE_BYTES,
  checkpointsDirOf,
  createCheckpointStore,
  describeRecord,
  maxOf,
} from "../../src/checkpoints.js";

// A temporary project, a workspace attached to it, and a store whose records live in the
// project's own state folder. The configuration carries the path, which is the only way
// the module learns where to keep its records.
async function fixture(createWorkspace, extraConfig = {}) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "nastik-checkpoints-"));
  const project = path.join(base, "project");
  await fs.mkdir(project, { recursive: true });
  const stateDir = path.join(project, ".super-nastik");
  const workspace = await createWorkspace([project], { stateDir });
  const config = { paths: { projectDir: stateDir }, ...extraConfig };
  const store = await createCheckpointStore({ workspace, config });
  return {
    base,
    project,
    stateDir,
    workspace,
    config,
    store,
    write: async (rel, text) => {
      const file = path.join(project, rel);
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, text, "utf8");
      return file;
    },
    put: (name, text) => fs.writeFile(path.join(store.dir, name), text, "utf8"),
    read: (rel) => fs.readFile(path.join(project, rel), "utf8"),
    exists: async (rel) => Boolean(await workspace.stat(path.join(project, rel))),
    cleanup: () => fs.rm(base, { recursive: true, force: true }),
  };
}

// The longest start the two ids have in common, which is the prefix that cannot tell them
// apart. Working it out rather than assuming a length keeps the case honest whether the two
// snapshots landed in the same millisecond or not.
function sharedStart(left, right) {
  let index = 0;
  while (index < left.length && left[index] === right[index]) index += 1;
  return left.slice(0, index);
}

export default function register(test, { assert, createWorkspace }) {
  test("a snapshot stores the contents each file has at that moment", async () => {
    const it = await fixture(createWorkspace);
    try {
      await it.write("src/app.js", "const port = 3000;\n");
      const snap = await it.store.snapshot({ label: "before the edit", files: ["src/app.js"], tool: "edit_file" });
      assert.equal(snap.ok, true);
      assert.deepEqual(snap.files, ["src/app.js"]);
      assert.deepEqual(snap.skipped, []);
      const record = await it.store.get(snap.id);
      assert.equal(record.files.length, 1);
      assert.equal(record.files[0].before, "const port = 3000;\n");
      assert.equal(record.files[0].existed, true);
      assert.equal(record.label, "before the edit");
      assert.equal(record.tool, "edit_file");
    } finally { await it.cleanup(); }
  });

  test("a restore puts an edited file back the way it was", async () => {
    const it = await fixture(createWorkspace);
    try {
      await it.write("src/app.js", "const port = 3000;\n");
      const snap = await it.store.snapshot({ files: ["src/app.js"] });
      await it.write("src/app.js", "const port = 8080;\nconst extra = true;\n");
      const result = await it.store.restore(snap.id);
      assert.equal(result.ok, true);
      assert.deepEqual(result.restored, ["src/app.js"]);
      assert.deepEqual(result.deleted, []);
      assert.equal(await it.read("src/app.js"), "const port = 3000;\n");
    } finally { await it.cleanup(); }
  });

  test("a restore removes a file that was not there when the snapshot was taken", async () => {
    const it = await fixture(createWorkspace);
    try {
      const snap = await it.store.snapshot({ files: ["src/new.js"] });
      assert.deepEqual(snap.skipped, [], "an absent file is recorded rather than skipped");
      await it.write("src/new.js", "export const added = true;\n");
      const result = await it.store.restore(snap.id);
      assert.deepEqual(result.deleted, ["src/new.js"]);
      assert.deepEqual(result.restored, []);
      assert.equal(await it.exists("src/new.js"), false);
    } finally { await it.cleanup(); }
  });

  test("a restore hands back the conversation cut to the length it had at the snapshot", async () => {
    const it = await fixture(createWorkspace);
    try {
      await it.write("notes.md", "one\n");
      const snap = await it.store.snapshot({
        files: ["notes.md"],
        messages: [{ role: "user" }, { role: "assistant" }, { role: "tool" }],
      });
      assert.equal(snap.messages, 3);
      const later = [
        { role: "user" }, { role: "assistant" }, { role: "tool" },
        { role: "assistant" }, { role: "user" }, { role: "assistant" },
      ];
      const result = await it.store.restore(snap.id, { messages: later });
      assert.equal(result.messages.length, 3);
      assert.deepEqual(result.messages, later.slice(0, 3));
      assert.equal(later.length, 6, "the list handed in is left alone");
    } finally { await it.cleanup(); }
  });

  test("a restore reports no conversation when it was not given one", async () => {
    const it = await fixture(createWorkspace);
    try {
      await it.write("notes.md", "one\n");
      const snap = await it.store.snapshot({ files: ["notes.md"], messages: [{ role: "user" }] });
      const result = await it.store.restore(snap.id);
      assert.equal(result.messages, null);
    } finally { await it.cleanup(); }
  });

  test("the start of an id is enough to name a checkpoint", async () => {
    const it = await fixture(createWorkspace);
    try {
      await it.write("notes.md", "one\n");
      const snap = await it.store.snapshot({ label: "only one", files: ["notes.md"] });
      const record = await it.store.get(snap.id.slice(0, 4));
      assert.equal(record.id, snap.id);
      assert.equal(record.label, "only one");
      await it.write("notes.md", "two\n");
      const result = await it.store.restore(snap.id.slice(0, 4));
      assert.equal(result.id, snap.id);
      assert.equal(await it.read("notes.md"), "one\n");
    } finally { await it.cleanup(); }
  });

  test("an id that matches two checkpoints is refused and both are named", async () => {
    const it = await fixture(createWorkspace);
    try {
      await it.write("notes.md", "one\n");
      const first = await it.store.snapshot({ files: ["notes.md"] });
      const second = await it.store.snapshot({ files: ["notes.md"] });
      const shared = sharedStart(first.id, second.id);
      assert.ok(shared.length > 0, "two ids made moments apart start the same way");
      const result = await it.store.restore(shared);
      assert.equal(result.ok, false);
      assert.match(result.error, /matches 2 checkpoints/);
      assert.match(result.error, new RegExp(first.id));
      assert.match(result.error, new RegExp(second.id));
      assert.match(result.error, /Use more of the id/);
    } finally { await it.cleanup(); }
  });

  test("an id nobody recognises says so and points at the list", async () => {
    const it = await fixture(createWorkspace);
    try {
      await it.write("notes.md", "one\n");
      await it.store.snapshot({ files: ["notes.md"] });
      const result = await it.store.restore("zzzzzz");
      assert.equal(result.ok, false);
      assert.match(result.error, /No checkpoint starts with "zzzzzz"/);
      assert.match(result.error, /checkpoint list/);
      assert.deepEqual(result.restored, []);
      assert.equal(await it.store.get("zzzzzz"), null);
    } finally { await it.cleanup(); }
  });

  test("a rewind with no id at all asks which checkpoint is meant", async () => {
    const it = await fixture(createWorkspace);
    try {
      const result = await it.store.restore("   ");
      assert.equal(result.ok, false);
      assert.match(result.error, /Which checkpoint\?/);
    } finally { await it.cleanup(); }
  });

  test("a diff shows the old text beside the new one and says which files changed", async () => {
    const it = await fixture(createWorkspace);
    try {
      await it.write("src/app.js", "const port = 3000;\n");
      await it.write("README.md", "# demo\n");
      const snap = await it.store.snapshot({ files: ["src/app.js", "README.md"] });
      await it.write("src/app.js", "const port = 8080;\n");
      const rows = await it.store.diff(snap.id);
      assert.equal(rows.length, 2);
      const edited = rows.find((row) => row.rel === "src/app.js");
      assert.equal(edited.before, "const port = 3000;\n");
      assert.equal(edited.after, "const port = 8080;\n");
      assert.equal(edited.changed, true);
      const untouched = rows.find((row) => row.rel === "README.md");
      assert.equal(untouched.changed, false, "a file nobody touched is not reported as a change");
      assert.equal(untouched.before, untouched.after);
    } finally { await it.cleanup(); }
  });

  test("a diff reports a file that has since been deleted as gone", async () => {
    const it = await fixture(createWorkspace);
    try {
      await it.write("notes.md", "keep me\n");
      const snap = await it.store.snapshot({ files: ["notes.md"] });
      await fs.rm(path.join(it.project, "notes.md"), { force: true });
      const rows = await it.store.diff(snap.id);
      assert.equal(rows.length, 1);
      assert.equal(rows[0].before, "keep me\n");
      assert.equal(rows[0].after, null);
      assert.equal(rows[0].changed, true);
    } finally { await it.cleanup(); }
  });

  test("the checkpoint list is newest first and counts rather than carries", async () => {
    const it = await fixture(createWorkspace);
    try {
      await it.write("a.txt", "a\n");
      await it.write("b.txt", "b\n");
      const first = await it.store.snapshot({ label: "first", files: ["a.txt"], messages: [{ role: "user" }] });
      const second = await it.store.snapshot({ label: "second", files: ["a.txt", "b.txt"] });
      const rows = await it.store.list();
      assert.deepEqual(rows.map((row) => row.id), [second.id, first.id]);
      assert.equal(rows[0].files, 2);
      assert.deepEqual(rows[0].paths, ["a.txt", "b.txt"]);
      assert.equal(rows[1].messages, 1);
      assert.ok(rows.every((row) => row.bytes > 0));
    } finally { await it.cleanup(); }
  });

  test("pruning keeps the newest records and throws the older ones away", async () => {
    const it = await fixture(createWorkspace);
    try {
      await it.write("a.txt", "a\n");
      const first = await it.store.snapshot({ files: ["a.txt"] });
      const second = await it.store.snapshot({ files: ["a.txt"] });
      const third = await it.store.snapshot({ files: ["a.txt"] });
      const result = await it.store.prune(1);
      assert.equal(result.removed, 2);
      assert.deepEqual(result.ids.sort(), [first.id, second.id].sort());
      const rows = await it.store.list();
      assert.deepEqual(rows.map((row) => row.id), [third.id]);
    } finally { await it.cleanup(); }
  });

  test("a snapshot applies the configured limit without being asked", async () => {
    const it = await fixture(createWorkspace, { maxCheckpoints: 2 });
    try {
      assert.equal(it.store.max, 2);
      await it.write("a.txt", "a\n");
      await it.store.snapshot({ files: ["a.txt"] });
      const second = await it.store.snapshot({ files: ["a.txt"] });
      const third = await it.store.snapshot({ files: ["a.txt"] });
      const rows = await it.store.list();
      assert.deepEqual(rows.map((row) => row.id), [third.id, second.id]);
    } finally { await it.cleanup(); }
  });

  test("a file over the size limit is left out with a reason instead of stored in part", async () => {
    const it = await fixture(createWorkspace);
    try {
      const big = "x".repeat(MAX_FILE_BYTES + 1);
      await it.write("huge.txt", big);
      const snap = await it.store.snapshot({ files: ["huge.txt"] });
      assert.deepEqual(snap.files, []);
      assert.equal(snap.skipped.length, 1);
      assert.equal(snap.skipped[0].rel, "huge.txt");
      assert.match(snap.skipped[0].reason, new RegExp(`over the ${MAX_FILE_BYTES} byte checkpoint limit`));
      const record = await it.store.get(snap.id);
      assert.equal(record.files[0].before, null, "not one byte of it was kept");
      const result = await it.store.restore(snap.id);
      assert.deepEqual(result.restored, []);
      assert.equal(result.skipped[0].rel, "huge.txt");
      assert.equal((await it.read("huge.txt")).length, big.length, "the file itself is left alone");
    } finally { await it.cleanup(); }
  });

  test("a binary name and a folder are both left out with reasons of their own", async () => {
    const it = await fixture(createWorkspace);
    try {
      await it.write("logo.png", "not really a picture");
      await it.write("src/app.js", "const a = 1;\n");
      const snap = await it.store.snapshot({ files: ["logo.png", "src"] });
      assert.deepEqual(snap.files, []);
      const reasons = Object.fromEntries(snap.skipped.map((row) => [row.rel, row.reason]));
      assert.match(reasons["logo.png"], /looks like a binary file/);
      assert.match(reasons.src, /It is a folder, not a file\./);
    } finally { await it.cleanup(); }
  });

  test("a path outside the attached folders is left out and says where it pointed", async () => {
    const it = await fixture(createWorkspace);
    try {
      const outside = path.join(it.base, "elsewhere.txt");
      await fs.writeFile(outside, "not mine\n", "utf8");
      const snap = await it.store.snapshot({ files: [outside] });
      assert.deepEqual(snap.files, []);
      assert.equal(snap.skipped.length, 1);
      assert.match(snap.skipped[0].reason, /outside the attached folders/);
      assert.equal(await fs.readFile(outside, "utf8"), "not mine\n");
    } finally { await it.cleanup(); }
  });

  test("the same path named twice is captured once, and empty names are ignored", async () => {
    const it = await fixture(createWorkspace);
    try {
      await it.write("a.txt", "a\n");
      const snap = await it.store.snapshot({ files: ["a.txt", "./a.txt", "", null, undefined] });
      assert.deepEqual(snap.files, ["a.txt"]);
      const record = await it.store.get(snap.id);
      assert.equal(record.files.length, 1);
    } finally { await it.cleanup(); }
  });

  test("a record file that is not readable JSON is skipped and the problem is reported", async () => {
    const it = await fixture(createWorkspace);
    try {
      await it.write("a.txt", "a\n");
      const good = await it.store.snapshot({ files: ["a.txt"] });
      await it.put("aaaaaaaaaa.json", "{ this is not json");
      const rows = await it.store.list();
      assert.deepEqual(rows.map((row) => row.id), [good.id], "the good record still lists");
      assert.ok(
        it.store.problems.some((problem) => /aaaaaaaaaa\.json could not be read, so it was skipped/.test(problem)),
        `the problem should be reported, saw ${JSON.stringify(it.store.problems)}`,
      );
    } finally { await it.cleanup(); }
  });

  test("a record file with the wrong shape is skipped rather than half believed", async () => {
    const it = await fixture(createWorkspace);
    try {
      await it.put("bbbbbbbbbb.json", JSON.stringify({ id: 5, files: "everything" }));
      assert.deepEqual(await it.store.list(), []);
      assert.ok(it.store.problems.some((problem) => /bbbbbbbbbb\.json is not a valid record/.test(problem)));
    } finally { await it.cleanup(); }
  });

  test("a store that cannot write does nothing at all and explains why once", async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), "nastik-checkpoints-off-"));
    try {
      const project = path.join(base, "project");
      await fs.mkdir(project, { recursive: true });
      await fs.writeFile(path.join(project, "a.txt"), "a\n", "utf8");
      // The state folder is asked for inside a plain file, so it can never be created.
      const blocker = path.join(base, "blocker");
      await fs.writeFile(blocker, "this is a file, not a folder\n", "utf8");
      const workspace = await createWorkspace([project], { stateDir: path.join(project, ".super-nastik") });
      const store = await createCheckpointStore({ workspace, config: { paths: { projectDir: path.join(blocker, "state") } } });
      assert.equal(store.enabled, false);
      assert.equal(store.problems.length, 1);
      assert.match(store.problems[0], /Checkpoints are turned off/);
      const snap = await store.snapshot({ files: ["a.txt"] });
      assert.equal(snap.ok, false);
      assert.equal(snap.id, null);
      assert.deepEqual(await store.list(), []);
      assert.deepEqual(await store.diff("anything"), []);
      assert.deepEqual(await store.prune(1), { removed: 0, ids: [] });
      const result = await store.restore("anything");
      assert.equal(result.ok, false);
      assert.match(result.error, /the project folder is not writable/);
      assert.deepEqual(result.restored, []);
      assert.equal(await fs.readFile(path.join(project, "a.txt"), "utf8"), "a\n");
    } finally { await fs.rm(base, { recursive: true, force: true }); }
  });

  test("a checkpoint reads as one plain line a person can scan", async () => {
    const line = describeRecord({
      id: "abc123",
      at: "2026-08-24T09:15:30.000Z",
      label: "before the edit",
      tool: "edit_file",
      files: [{ rel: "src/app.js" }],
      messages: 4,
    });
    assert.equal(line, "abc123  09:15:30  before the edit  1 file  edit_file  4 messages");
    assert.equal(describeRecord(null), "");
  });

  test("the same line is produced from a list row, which counts instead of carrying", async () => {
    const it = await fixture(createWorkspace);
    try {
      await it.write("a.txt", "a\n");
      await it.write("b.txt", "b\n");
      const snap = await it.store.snapshot({ files: ["a.txt", "b.txt"], messages: [{ role: "user" }] });
      const [row] = await it.store.list();
      const line = it.store.describe(row);
      assert.match(line, new RegExp(`^${snap.id}  \\d\\d:\\d\\d:\\d\\d  checkpoint  2 files  1 message$`));
      assert.equal(line, describeRecord(await it.store.get(snap.id)));
    } finally { await it.cleanup(); }
  });

  test("the records folder and the limit both follow the configuration", async () => {
    const it = await fixture(createWorkspace);
    try {
      assert.equal(it.store.dir, path.join(it.stateDir, "checkpoints"));
      assert.equal(checkpointsDirOf(it.workspace, it.config), it.store.dir);
      assert.equal(checkpointsDirOf(it.workspace, null), path.join(it.stateDir, "checkpoints"));
      assert.equal(maxOf({}), DEFAULT_MAX);
      assert.equal(maxOf({ maxCheckpoints: "not a number" }), DEFAULT_MAX);
      assert.equal(maxOf({ maxCheckpoints: 0 }), DEFAULT_MAX);
      assert.equal(maxOf({ maxCheckpoints: 7.6 }), 7);
    } finally { await it.cleanup(); }
  });
}

