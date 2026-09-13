// Recall: past sessions, made searchable. Every case builds a throwaway project with its own
// sessions folder, so the real state directory is never read or written here.
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  DEFAULT_LIMIT,
  DEFAULT_MAX_SESSIONS,
  DEFAULT_PASSAGE,
  INDEX_VERSION,
  addRecord,
  buildIndex,
  chunksOf,
  createRecallStore,
  describeHit,
  describeStaleness,
  emptyIndex,
  maxSessionsOf,
  passageSizeOf,
  recallDirOf,
  recordFrom,
  removeSession,
  reviveIndex,
  searchIndex,
  snippetFor,
  stalenessOf,
  statsOf,
  words,
} from "../../src/recall.js";

const said = (role, content) => ({ role, content });
const titleOf = (messages) => String(messages.find((message) => message.role === "user")?.content || "").slice(0, 60);

async function fixture(createWorkspace, extraConfig = {}) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "nastik-recall-"));
  const project = path.join(base, "project");
  await fs.mkdir(project, { recursive: true });
  const stateDir = path.join(project, ".super-nastik");
  const sessionsDir = path.join(stateDir, "sessions");
  await fs.mkdir(sessionsDir, { recursive: true });
  const workspace = await createWorkspace([project], { stateDir });
  const config = { paths: { projectDir: stateDir }, ...extraConfig };
  const store = await createRecallStore({ workspace, config });
  let clock = Date.parse("2026-01-01T00:00:00.000Z");

  // A saved transcript, with the file's own timestamp moved to match the session's, so the
  // newest-first order the store relies on is the same on every machine.
  async function write(id, messages, { at } = {}) {
    clock += 60_000;
    const when = at || new Date(clock).toISOString();
    const file = path.join(sessionsDir, `${id}.json`);
    const record = {
      id,
      at: when,
      updatedAt: when,
      title: titleOf(messages),
      messages,
      turns: messages.filter((message) => message.role === "user").length,
    };
    await fs.writeFile(file, `${JSON.stringify(record, null, 2)}\n`, "utf8");
    const stamp = new Date(when);
    await fs.utimes(file, stamp, stamp);
    return file;
  }

  return {
    base,
    project,
    stateDir,
    sessionsDir,
    workspace,
    config,
    store,
    write,
    cleanup: () => fs.rm(base, { recursive: true, force: true }),
  };
}

export default function register(test, { assert, createWorkspace }) {
  test("a passage is ranked on the words that carry meaning, repeats included", () => {
    assert.deepEqual(words("The ring buffer, the ring buffer!"), ["ring", "buffer", "ring", "buffer"]);
    assert.deepEqual(words("It is an X and a Y"), [], "words this short match everything, so they match nothing");
    assert.deepEqual(words("src/agent.js and node --check"), ["src/agent.js", "node", "check"]);
    assert.deepEqual(words("Ollama."), ["ollama"], "a full stop is not part of the word");
    assert.deepEqual(words(null), []);
  });

  test("a transcript is cut into passages of what was said, and nothing else", () => {
    const record = {
      id: "abc",
      messages: [
        said("system", "you are a helpful assistant"),
        said("user", "why is the status bar flickering"),
        said("assistant", "The bar is repainted on every state change."),
        said("tool", "run_command: npm test"),
        said("user", "   "),
      ],
    };
    const passages = chunksOf(record);
    assert.equal(passages.length, 1);
    assert.equal(passages[0].id, "abc#1", "a passage is addressed by where it starts");
    assert.equal(passages[0].from, 1);
    assert.equal(passages[0].to, 2, "the empty message and the tool traffic are not in it");
    assert.match(passages[0].text, /^you: why is the status bar flickering\nnastik: The bar is repainted/);
    assert.deepEqual(chunksOf({ messages: [said("user", "no id, no address")] }), []);
    assert.deepEqual(chunksOf(null), []);
  });

  test("a long conversation becomes several passages, in order", () => {
    const messages = [];
    for (let index = 0; index < 8; index += 1) {
      messages.push(said("user", `question ${index} `.padEnd(120, "x")));
      messages.push(said("assistant", `answer ${index} `.padEnd(120, "y")));
    }
    const passages = chunksOf({ id: "long", messages }, { size: 300 });
    assert.ok(passages.length >= 5, `${passages.length} passages is not a split`);
    assert.equal(passages[0].from, 0);
    assert.deepEqual(passages.map((passage) => passage.session), passages.map(() => "long"));
    for (let index = 1; index < passages.length; index += 1) {
      assert.ok(passages[index].from > passages[index - 1].to, "passages do not overlap");
    }
  });

  test("the rarer word decides the ranking, and the index never keeps the words themselves", () => {
    const records = [
      { id: "one", at: "2026-01-01", title: "ring buffer", bytes: 10, mtime: 1, messages: [said("user", "the scrollback ring buffer wraps"), said("assistant", "yes, the ring buffer wraps at the head")] },
      { id: "two", at: "2026-01-02", title: "buffer only", bytes: 10, mtime: 1, messages: [said("user", "the buffer holds output")] },
      { id: "three", at: "2026-01-03", title: "unrelated", bytes: 10, mtime: 1, messages: [said("user", "the provider retries with backoff")] },
    ];
    const index = buildIndex(records, { size: DEFAULT_PASSAGE });
    const stats = statsOf(index);
    assert.equal(stats.sessions, 3);
    assert.equal(stats.docs, 3);
    assert.ok(stats.terms > 6, `${stats.terms} terms is too few to search`);
    assert.ok(stats.builtAt, "an index says when it was built");

    const hits = searchIndex(index, "ring buffer");
    assert.deepEqual(hits.map((hit) => hit.session), ["one", "two"], "the passage with the rare word first, and nothing unrelated");
    assert.deepEqual(hits[0].matched.sort(), ["buffer", "ring"]);
    assert.ok(hits[0].score > hits[1].score);
    assert.equal(hits[0].title, "ring buffer", "a hit carries the session it came from");
    assert.deepEqual(searchIndex(index, "kubernetes"), [], "a word nobody said returns nothing");
    assert.deepEqual(searchIndex(index, "the and it"), [], "and neither does a query of nothing but common words");
    assert.equal(searchIndex(index, "buffer", { limit: 1 }).length, 1);
    assert.deepEqual(searchIndex(emptyIndex(), "buffer"), []);

    const raw = JSON.stringify(index);
    assert.ok(!raw.includes("wraps at the head"), "the index is an index, not a second copy of the conversation");
    assert.ok(raw.includes("scrollback"), "though it does know which words were used");
  });

  test("indexing the same session again replaces it rather than counting it twice", () => {
    const index = emptyIndex(DEFAULT_PASSAGE);
    assert.equal(addRecord(index, { id: "one", messages: [said("user", "the ring buffer wraps")] }), 1);
    assert.equal(addRecord(index, { id: "one", messages: [said("user", "the ring buffer wraps"), said("user", "and the viewport clamps")] }), 1);
    assert.equal(statsOf(index).sessions, 1);
    assert.equal(searchIndex(index, "viewport").length, 1, "the second reading is what is searched");
    assert.equal(addRecord(index, null), 0);
    assert.equal(addRecord(index, { id: "empty", messages: [said("user", "a b c")] }), 0, "a passage with no rankable word is not a passage");

    assert.equal(removeSession(index, "one"), 1);
    assert.deepEqual(searchIndex(index, "viewport"), []);
    assert.equal(statsOf(index).terms, 0, "a term nothing points at is dropped with it");
    assert.equal(removeSession(index, "nobody"), 0);
  });

  test("an index from another version, or half written, is rebuilt rather than trusted", () => {
    const good = buildIndex([{ id: "one", messages: [said("user", "the ring buffer wraps")] }], { size: DEFAULT_PASSAGE });
    const same = reviveIndex(JSON.parse(JSON.stringify(good)), { size: DEFAULT_PASSAGE });
    assert.equal(statsOf(same).docs, 1, "an index of the right shape survives a round trip");
    assert.equal(statsOf(reviveIndex({ ...good, v: INDEX_VERSION + 1 }, { size: DEFAULT_PASSAGE })).docs, 0);
    assert.equal(statsOf(reviveIndex({ ...good, postings: [] }, { size: DEFAULT_PASSAGE })).docs, 0);
    assert.equal(statsOf(reviveIndex(good, { size: 500 })).docs, 0, "a different passage size is a different index");
    assert.equal(statsOf(reviveIndex(null, {})).docs, 0);
    assert.equal(passageSizeOf({}), DEFAULT_PASSAGE);
    assert.equal(passageSizeOf({ recallPassage: 12 }), 200, "a passage too small to hold an exchange is raised to the floor");
    assert.equal(passageSizeOf({ recallPassage: 1200 }), 1200);
    assert.equal(maxSessionsOf({}), DEFAULT_MAX_SESSIONS);
    assert.equal(maxSessionsOf({ recallMaxSessions: 12 }), 12);
    assert.equal(recordFrom({ id: "", messages: [] }), null);
    assert.equal(recordFrom({ id: "one" }), null, "a file with no messages is not a transcript");
    assert.deepEqual(recordFrom({ id: "one", messages: [1, said("user", "hello")] }, { bytes: 4 }).messages.length, 1);
  });

  test("what the index is missing is reported in plain words, and never guessed at", () => {
    const index = buildIndex([{ id: "one", bytes: 10, mtime: 5, messages: [said("user", "the ring buffer wraps")] }]);
    const fresh = stalenessOf(index, [{ id: "one", bytes: 10, mtime: 5 }]);
    assert.equal(fresh.fresh, true);
    assert.equal(describeStaleness(fresh), "");

    const grown = stalenessOf(index, [{ id: "one", bytes: 40, mtime: 9 }, { id: "two", bytes: 1, mtime: 1 }]);
    assert.deepEqual(grown.added, ["two"]);
    assert.deepEqual(grown.changed, ["one"]);
    assert.deepEqual(grown.removed, []);
    assert.equal(grown.fresh, false);
    assert.equal(describeStaleness(grown), "This index does not cover 1 new, 1 changed sessions yet. Run /recall refresh to include them.");

    const gone = stalenessOf(index, []);
    assert.deepEqual(gone.removed, ["one"]);
    assert.equal(describeStaleness(gone), "This index does not cover 1 deleted session yet. Run /recall refresh to include it.");
    assert.deepEqual(stalenessOf(index, [{ bytes: 1 }]).added, [], "a file with no name is not a session");
  });

  test("a snippet is the window around the match, and says where it was cut", () => {
    const short = "you: the ring buffer wraps";
    assert.equal(snippetFor(short, ["ring"]), short);
    const long = `${"filler ".repeat(40)}the viewport clamps to the oldest row${" more".repeat(40)}`;
    const window = snippetFor(long, ["viewport"], { width: 80 });
    assert.ok(window.includes("viewport"), "the reason it matched is in the snippet");
    assert.ok(window.length <= 82, `${window.length} is not a window`);
    assert.match(window, /^…/);
    assert.match(window, /…$/);
    assert.match(snippetFor(long, ["nothing"], { width: 60 }), /^filler filler/, "with nothing to centre on, the start is shown");
    assert.equal(snippetFor("  spacing   is    collapsed  ", []), "spacing is collapsed");
  });

  test("a hit describes itself the way a person would ask for it back", () => {
    assert.equal(
      describeHit({ at: "2026-03-04T05:06:07.000Z", title: "the status bar flickers", session: "k1x", from: 4, to: 9 }),
      "2026-03-04  the status bar flickers  (k1x, messages 4-9)",
    );
    assert.equal(describeHit({ session: "k1x", from: 2, to: 2 }), "undated  untitled  (k1x, message 2)");
    assert.equal(DEFAULT_LIMIT, 8);
  });

  test("the index is built once, then only for the files that changed", async () => {
    const it = await fixture(createWorkspace);
    try {
      assert.equal(it.store.enabled, true);
      assert.equal(it.store.dir, recallDirOf(it.workspace, it.config));
      assert.equal(it.store.sessionsDir, it.sessionsDir);
      assert.equal(statsOf(await it.store.load()).docs, 0, "a project with no history has an empty index");

      await it.write("aaa", [said("user", "why is the scrollback ring buffer losing rows"), said("assistant", "The head index wrapped past the viewport.")]);
      await it.write("bbb", [said("user", "the ollama retry backoff is too aggressive"), said("assistant", "Backoff doubles from 400ms; a local model needs a lower ceiling.")]);
      const first = await it.store.refresh();
      assert.equal(first.ok, true);
      assert.equal(first.indexed, 2);
      assert.equal(first.added, 2);
      assert.equal(first.sessions, 2);
      assert.ok(first.bytes > 0, "the index is on disk, so the next session does not rebuild it");

      const again = await it.store.refresh();
      assert.equal(again.indexed, 0, "nothing changed, so nothing was read");
      assert.equal(again.sessions, 2);

      await it.write("aaa", [said("user", "why is the scrollback ring buffer losing rows"), said("assistant", "The head index wrapped past the viewport."), said("user", "and the mouse wheel scrolls the wrong way")]);
      const third = await it.store.refresh();
      assert.equal(third.changed, 1);
      assert.equal(third.indexed, 1, "one file changed, so one file was read");
      assert.equal((await it.store.search("mouse wheel")).hits.length, 1);

      await fs.rm(path.join(it.sessionsDir, "bbb.json"));
      const fourth = await it.store.refresh();
      assert.equal(fourth.removed, 1);
      assert.equal(fourth.sessions, 1);
      assert.deepEqual((await it.store.search("ollama backoff")).hits, [], "a deleted transcript is not searchable");
    } finally { await it.cleanup(); }
  });

  test("a search answers from the index it has and says what that index is missing", async () => {
    const it = await fixture(createWorkspace);
    try {
      await it.write("aaa", [said("user", "how do I stop the status bar flickering on every repaint")]);
      await it.store.refresh();
      const found = await it.store.search("status bar flickering");
      assert.equal(found.ok, true);
      assert.equal(found.hits.length, 1);
      assert.equal(found.hits[0].session, "aaa");
      assert.match(found.hits[0].snippet, /you: how do I stop the status bar flickering/, "the words come from the transcript, not the index");
      assert.equal(found.note, "", "an index that covers everything has nothing to apologise for");

      await it.write("bbb", [said("user", "the status bar should show the token spend")]);
      const stale = await it.store.search("status bar");
      assert.equal(stale.hits.length, 1, "the new session is not searchable until the index knows about it");
      assert.equal(stale.stale.fresh, false);
      assert.match(stale.note, /1 new session yet/);

      const refreshed = await it.store.search("status bar", { refresh: true });
      assert.equal(refreshed.hits.length, 2, "asking for a refresh is the only thing that rebuilds it");
      assert.equal(refreshed.note, "");
      assert.equal((await it.store.search("   ")).ok, false, "an empty question is not a search");
      assert.match((await it.store.search("")).note, /Say what to look for/);
      assert.deepEqual((await it.store.search("kubernetes")).hits, []);
    } finally { await it.cleanup(); }
  });

  test("a file in the sessions folder that is not a transcript is skipped and reported", async () => {
    const it = await fixture(createWorkspace);
    try {
      await it.write("aaa", [said("user", "the ring buffer wraps at the head")]);
      await fs.writeFile(path.join(it.sessionsDir, "notes.json"), '{"hello":true}\n', "utf8");
      await fs.writeFile(path.join(it.sessionsDir, "ccc.tmp.json"), "{ half written", "utf8");
      await fs.writeFile(path.join(it.sessionsDir, "readme.txt"), "not json at all", "utf8");
      const done = await it.store.refresh();
      assert.equal(done.indexed, 1);
      assert.equal(done.skipped, 1, "the half-written file and the text file were never candidates");
      assert.ok(it.store.problems.some((line) => line.includes("notes")), "and the one that looked like a session says so");
      assert.equal((await it.store.search("ring buffer")).hits.length, 1);
    } finally { await it.cleanup(); }
  });

  test("a project with more history than the cap keeps the newest of it", async () => {
    const it = await fixture(createWorkspace, { recallMaxSessions: 2 });
    try {
      await it.write("old", [said("user", "the oldest question about pagination")], { at: "2026-01-01T00:00:00.000Z" });
      await it.write("mid", [said("user", "a middling question about throttling")], { at: "2026-02-01T00:00:00.000Z" });
      await it.write("new", [said("user", "the newest question about caching")], { at: "2026-03-01T00:00:00.000Z" });
      const done = await it.store.refresh();
      assert.equal(it.store.maxSessions, 2);
      assert.equal(done.sessions, 2);
      assert.deepEqual((await it.store.search("pagination")).hits, [], "the oldest is beyond the cap");
      assert.equal((await it.store.search("caching")).hits.length, 1);
      assert.equal((await it.store.search("throttling")).hits.length, 1);
    } finally { await it.cleanup(); }
  });

  test("the report says what is indexed, where it lives, and what it has not caught up with", async () => {
    const it = await fixture(createWorkspace);
    try {
      await it.write("aaa", [said("user", "the first question about wrapping")], { at: "2026-01-01T00:00:00.000Z" });
      await it.write("bbb", [said("user", "the second question about scrolling")], { at: "2026-02-01T00:00:00.000Z" });
      await it.store.refresh();
      await it.write("ccc", [said("user", "a third question nobody has indexed")], { at: "2026-03-01T00:00:00.000Z" });

      const report = await it.store.status();
      assert.equal(report.enabled, true);
      assert.equal(report.sessions, 2);
      assert.equal(report.onDisk, 3, "the folder has one more than the index does");
      assert.equal(report.docs, 2);
      assert.ok(report.terms > 2);
      assert.ok(report.bytes > 0);
      assert.ok(report.rel && !report.rel.startsWith("/"), "the index says where it lives in the project's own terms");
      assert.deepEqual(report.recent.map((row) => row.id), ["bbb", "aaa"], "newest first");
      assert.equal(report.recent[0].passages, 1);
      assert.match(report.recent[0].title, /second question/);
      assert.match(report.note, /1 new session yet/);
      assert.deepEqual(report.problems, []);

      const gone = await it.store.forget();
      assert.equal(gone.removed, true);
      assert.equal(await fs.stat(it.store.file).then(() => true).catch(() => false), false);
      assert.deepEqual((await it.store.search("wrapping")).hits, [], "forgetting is forgetting");
      assert.equal((await it.store.forget()).removed, false, "the second time there is nothing to remove");
      assert.equal((await it.store.search("wrapping", { refresh: true })).hits.length, 1, "and it can all be built again");
    } finally { await it.cleanup(); }
  });

  test("a folder that cannot be made turns searching off and says so, without throwing", async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), "nastik-recall-off-"));
    try {
      const blocked = path.join(base, "not-a-folder");
      await fs.writeFile(blocked, "in the way", "utf8");
      const store = await createRecallStore({ config: { paths: { projectDir: blocked } } });
      assert.equal(store.enabled, false);
      assert.ok(store.problems.some((line) => /could not be created/.test(line)));
      const found = await store.search("anything at all");
      assert.equal(found.ok, false);
      assert.match(found.note, /could not be created/);
      assert.deepEqual(found.hits, []);
      assert.equal((await store.refresh()).ok, false);
      assert.equal((await store.forget()).ok, false);
      assert.equal((await store.status()).docs, 0);
      assert.equal(await fs.readFile(blocked, "utf8"), "in the way", "and nothing of the user's was touched");
    } finally { await fs.rm(base, { recursive: true, force: true }); }
  });
}
