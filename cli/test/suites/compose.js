// The prompt line, without a prompt. compose.js owns no terminal and no timer, so every
// rule it holds can be asserted from a string and a cursor: what the faint guess would
// say, which `@path` the cursor is in, what several held lines add up to, and what a
// pasted block turns into. The REPL's job — drawing any of it — is covered by the pty run.
import {
  GHOST_MIN, GHOST_MAX, DRAFT_MAX_LINES, PASTE_MIN_LINES, PASTE_MIN_CHARS, STASH_MAX,
  PASTE_ON, PASTE_OFF, PASTE_START, PASTE_END,
  pasteSummary, stashLabel, pasteMarker, atToken, opensMentions, ghostFor, createComposer,
} from "../../src/compose.js";
import { stripAnsi } from "../../src/theme.js";

const HISTORY = ["/model mock:test", "run the tests", "/memory add the port is 3000"];
const COMMANDS = [
  { name: "/model [name]", hint: "choose the model for this session" },
  { name: "/memory add <note>", hint: "remember one thing" },
  { name: "/cost", hint: "what this session has spent" },
];

export default function register(test, { assert }) {
  // ─── the faint guess at the rest of the line ──────────────────────────────────

  test("the guess is the rest of a line that was typed before, and only the rest of it", () => {
    assert.equal(ghostFor("/mo", { history: HISTORY }), "del mock:test");
    assert.equal(ghostFor("run", { history: HISTORY }), " the tests");
    assert.equal(ghostFor("/model mock:test", { history: HISTORY }), "", "a line already whole has no rest");
  });

  test("nothing is guessed from one character, because one character matches everything", () => {
    assert.equal(GHOST_MIN, 2);
    assert.equal(ghostFor("/", { history: HISTORY }), "");
    assert.equal(ghostFor("r", { history: HISTORY }), "");
    assert.equal(ghostFor("", { history: HISTORY }), "");
  });

  test("the history is searched in the order it is given, so the newest line wins", () => {
    const history = ["run the tests twice", "run the tests"];
    assert.equal(ghostFor("run", { history }), " the tests twice");
    assert.equal(ghostFor("run", { history: [...history].reverse() }), " the tests");
  });

  test("a line that starts with a slash falls back to the commands when the history has nothing", () => {
    assert.equal(ghostFor("/co", { history: [], commands: COMMANDS }), "st");
    assert.equal(
      ghostFor("/mem", { history: [], commands: COMMANDS }),
      "ory",
      "the guess stops at the command name — the arguments are the user's to write",
    );
    assert.equal(ghostFor("co", { history: [], commands: COMMANDS }), "", "and only for a line that is a command");
  });

  test("a command given as a plain string is a candidate too", () => {
    assert.equal(ghostFor("/th", { history: [], commands: ["/theme <name>"] }), "eme");
  });

  test("nothing is guessed while the cursor is somewhere in the middle of the line", () => {
    assert.equal(ghostFor("/mo", { history: HISTORY, cursor: 3 }), "del mock:test");
    assert.equal(ghostFor("/mo", { history: HISTORY, cursor: 1 }), "", "the rest of the line is not what is being typed");
  });

  test("a held draft is never guessed at, and a very long guess is cut to what will fit", () => {
    assert.equal(ghostFor("two\nlines", { history: ["two\nlines and more"] }), "");
    const long = `abc${"x".repeat(GHOST_MAX + 40)}`;
    assert.equal(ghostFor("abc", { history: [long] }).length, GHOST_MAX);
  });

  test("bad arguments answer with no guess rather than throwing", () => {
    assert.equal(ghostFor(null, {}), "");
    assert.equal(ghostFor("/mo", { history: null, commands: null }), "");
    assert.equal(ghostFor("/mo"), "");
  });

  // ─── the @path token under the cursor ─────────────────────────────────────────

  test("the token under the cursor is the whitespace-delimited run that starts with an @", () => {
    const found = atToken("look at @src/app.js now", 14);
    assert.deepEqual(found, { start: 8, end: 19, query: "src/app.js", token: "@src/app.js" });
  });

  test("a cursor at either end of the token still finds it, and one outside does not", () => {
    assert.equal(atToken("@src/app.js", 0).query, "src/app.js", "at the @ itself");
    assert.equal(atToken("@src/app.js", 11).query, "src/app.js", "and at the end of the path");
    assert.equal(atToken("@src/app.js ", 12), null, "past the space it is no longer inside it");
    assert.equal(atToken("no mention here", 4), null);
  });

  test("with no cursor given the end of the line is assumed, which is where typing happens", () => {
    assert.equal(atToken("open @src").query, "src");
    assert.equal(atToken("open @src", null).query, "src");
    assert.equal(atToken("open @src", 999).query, "src", "a cursor past the end is clamped to it");
  });

  test("an @ inside a word is not a mention, because that is what an address looks like", () => {
    assert.equal(atToken("mail me@example.com", 8), null);
    assert.equal(atToken("", 0), null);
  });

  test("the file list opens on an @ that begins a word and on no other @", () => {
    assert.equal(opensMentions("@", 1), true);
    assert.equal(opensMentions("look at @", 9), true);
    assert.equal(opensMentions("me@", 3), false, "mid-word, so it is probably an address");
    assert.equal(opensMentions("look at @src", 12), false, "the list is already past — this is typing, not opening");
    assert.equal(opensMentions("", 0), false);
  });

  // ─── holding several lines together ───────────────────────────────────────────

  test("a fresh composer is holding nothing and says so", () => {
    const composer = createComposer();
    assert.equal(composer.drafting, false);
    assert.equal(composer.depth, 0);
    assert.equal(composer.pasting, false);
    assert.equal(composer.stashed, 0);
    assert.equal(composer.full, false);
    assert.equal(composer.marker(), "", "with nothing held there is no line to number");
  });

  test("holding a line keeps it and numbers the next one", () => {
    const composer = createComposer();
    assert.deepEqual(composer.hold("first"), { ok: true, depth: 1 });
    assert.equal(composer.drafting, true);
    assert.deepEqual(composer.held, ["first"]);
    assert.equal(stripAnsi(composer.marker()).trim().startsWith("2"), true, "the line being typed is the second one");
  });

  test("a trailing backslash is the older way of asking for the same thing and is dropped", () => {
    const composer = createComposer();
    composer.hold("first \\");
    composer.hold("second \\\\");
    assert.deepEqual(composer.held, ["first ", "second "]);
  });

  test("sending joins what is held to what is on the line, newest last", () => {
    const composer = createComposer();
    composer.hold("first");
    composer.hold("second");
    const sent = composer.send("third");
    assert.equal(sent.text, "first\nsecond\nthird");
    assert.equal(sent.lines, 3);
    assert.equal(composer.drafting, false, "and the next prompt starts a new message");
    assert.equal(composer.depth, 0);
  });

  test("sending an empty line still sends what was held, because Enter means send", () => {
    const composer = createComposer();
    composer.hold("only this");
    assert.equal(composer.send("").text, "only this");
  });

  test("trailing whitespace is trimmed off the message rather than sent as empty rows", () => {
    const composer = createComposer();
    composer.hold("a line");
    composer.hold("");
    assert.equal(composer.send("   ").text, "a line");
  });

  test("backspace on an empty line takes the last held line back for editing", () => {
    const composer = createComposer();
    composer.hold("first");
    composer.hold("second");
    assert.deepEqual(composer.unhold(), { ok: true, line: "second", depth: 1 });
    assert.deepEqual(composer.held, ["first"]);
    composer.unhold();
    assert.deepEqual(composer.unhold(), { ok: false, line: "", depth: 0 }, "with nothing held there is nothing to take back");
  });

  test("a draft refuses to grow without end, and says what to do instead", () => {
    const composer = createComposer({ maxLines: 3 });
    for (let row = 0; row < 3; row += 1) assert.equal(composer.hold(`row ${row}`).ok, true);
    assert.equal(composer.full, true);
    const refused = composer.hold("one too many");
    assert.equal(refused.ok, false);
    assert.match(refused.error, /at most 3 lines/);
    assert.match(refused.error, /Enter sends/, "a limit with no way past it is a trap");
    assert.equal(composer.depth, 3, "and the line that was refused was not kept");
    assert.equal(DRAFT_MAX_LINES, 60, "the shipped limit is a message rather than a file");
  });

  test("a draft is also capped by size, so one enormous row cannot be held either", () => {
    const composer = createComposer({ maxChars: 40 });
    assert.equal(composer.hold("x".repeat(30)).ok, true);
    assert.equal(composer.hold("y".repeat(30)).ok, false);
  });

  test("discarding throws away everything held and reports how much that was", () => {
    const composer = createComposer();
    composer.hold("first");
    composer.hold("second");
    assert.equal(composer.discard(), 2);
    assert.equal(composer.drafting, false);
    assert.equal(composer.discard(), 0, "and discarding nothing is not an error");
  });

  test("the status line while a draft is held names the keys that end it", () => {
    const composer = createComposer();
    composer.hold("first");
    const wide = stripAnsi(composer.hint({ columns: 100 }));
    assert.match(wide, /1 line held/);
    assert.match(wide, /Alt\+Enter adds a line/);
    assert.match(wide, /Enter sends/);
    assert.match(wide, /Esc clears/);
    composer.hold("second");
    assert.match(stripAnsi(composer.hint({ columns: 100 })), /2 lines held/);
    const narrow = stripAnsi(composer.hint({ columns: 50 }));
    assert.match(narrow, /Enter sends/, "a narrow window keeps the way out and drops the rest");
    assert.doesNotMatch(narrow, /Alt\+Enter/);
  });

  // ─── a paste that arrives as one block ───────────────────────────────────────

  test("the two paste markers are recognised however the terminal reports them", () => {
    assert.equal(pasteMarker({ name: "paste-start" }), "start", "Node 22 and later name them");
    assert.equal(pasteMarker({ name: "paste-end" }), "end");
    assert.equal(pasteMarker({ sequence: `${PASTE_START}` }), "start");
    assert.equal(pasteMarker({ sequence: `${PASTE_END}` }), "end");
    assert.equal(pasteMarker({ code: "[200~" }), "start", "older readline reports it as a code");
    assert.equal(pasteMarker({ code: "[201~" }), "end");
    assert.equal(pasteMarker("[200~"), "start", "and as a bare string on others");
    assert.equal(pasteMarker({ sequence: "a" }), "");
    assert.equal(pasteMarker({}), "");
    assert.equal(pasteMarker(null), "");
  });

  test("the on and off sequences are the ones terminals answer to", () => {
    assert.equal(PASTE_ON.endsWith("?2004h"), true);
    assert.equal(PASTE_OFF.endsWith("?2004l"), true);
    assert.equal(PASTE_ON.startsWith("\u001b["), true, "written as real escapes, from the one place they live");
    assert.equal(PASTE_START.startsWith("\u001b["), true);
  });

  test("a paste is read one keypress at a time and a carriage return in it is a newline", () => {
    const composer = createComposer();
    composer.pasteBegin();
    assert.equal(composer.pasting, true);
    for (const key of ["a", "b", "\r", "c"]) composer.pasteFeed({ sequence: key });
    const done = composer.pasteEnd();
    assert.equal(done.ok, true);
    assert.equal(done.text, "ab\nc");
    assert.equal(composer.pasting, false, "and the paste is over");
  });

  test("feeding characters when no paste is open is refused rather than collected", () => {
    const composer = createComposer();
    assert.equal(composer.pasteFeed({ sequence: "a" }), false);
    assert.equal(composer.pasteEnd().ok, false);
  });

  test("a paste is measured in lines and, once it is worth saying, in kilobytes", () => {
    assert.equal(pasteSummary("one line").label, "1 line");
    assert.equal(pasteSummary("one\ntwo").label, "2 lines");
    assert.match(pasteSummary("x".repeat(4096)).label, /1 line, 4 kB/);
    assert.equal(pasteSummary("").lines, 0);
  });

  test("any paste with a newline in it is held aside, because readline would read it as Enter", () => {
    assert.equal(PASTE_MIN_LINES, 1);
    assert.equal(pasteSummary("one\ntwo").big, true);
    assert.equal(pasteSummary("one line").big, false, "one short line is just typing");
    assert.equal(pasteSummary("x".repeat(PASTE_MIN_CHARS)).big, true, "and one enormous line would wrap into a mess");
  });

  test("a held paste is named on the line and put back in full when the line is sent", () => {
    const composer = createComposer();
    const stashed = composer.stashPaste("one\ntwo\nthree");
    assert.equal(stashed.stashed, true);
    assert.equal(stashed.index, 1);
    assert.equal(stashed.token, "[#1 pasted 3 lines]");
    assert.equal(composer.stashed, 1);
    const sent = composer.send(`look at ${stashed.token} please`);
    assert.equal(sent.text, "look at one\ntwo\nthree please");
    assert.equal(sent.pastes, 1);
    assert.equal(sent.typed, `look at ${stashed.token} please`, "what was typed is kept as well as what it meant");
    assert.equal(composer.stashed, 0, "and the next message starts with nothing held aside");
  });

  test("the token survives being edited around, and two pastes stay apart", () => {
    const composer = createComposer();
    const first = composer.stashPaste("first\nblock");
    const second = composer.stashPaste("second\nblock");
    assert.equal(second.index, 2);
    const sent = composer.send(`${second.token} then ${first.token}`);
    assert.equal(sent.text, "second\nblock then first\nblock");
  });

  test("a small paste is handed back to be typed rather than hidden behind a token", () => {
    const composer = createComposer();
    const stashed = composer.stashPaste("just a phrase");
    assert.equal(stashed.stashed, false);
    assert.equal(stashed.text, "just a phrase");
    assert.equal(composer.stashed, 0);
  });

  test("a token that names nothing is left alone rather than expanded into emptiness", () => {
    const composer = createComposer();
    assert.equal(composer.expand("see [#9 pasted 4 lines]"), "see [#9 pasted 4 lines]");
    assert.equal(composer.expand(""), "");
  });

  test("windows line endings in a paste become plain newlines", () => {
    const composer = createComposer();
    const stashed = composer.stashPaste("one\r\ntwo\rthree");
    assert.equal(stashed.text, "one\ntwo\nthree");
  });

  test("only so many pastes are held at once, and past that a paste is handed back whole", () => {
    const composer = createComposer();
    for (let index = 0; index < STASH_MAX; index += 1) {
      assert.equal(composer.stashPaste(`block ${index}\nsecond row`).stashed, true);
    }
    const extra = composer.stashPaste("one too many\nsecond row");
    assert.equal(extra.stashed, false);
    assert.equal(extra.text, "one too many\nsecond row", "and the text still comes back, so nothing is lost");
  });

  test("discarding clears the held pastes and any paste being read", () => {
    const composer = createComposer();
    composer.hold("a line");
    composer.stashPaste("one\ntwo");
    composer.pasteBegin();
    assert.equal(composer.discard(), 2, "the held line and the held paste");
    assert.equal(composer.pasting, false);
    assert.equal(composer.stashed, 0);
  });

  test("the label a held paste is given is the label it was measured with", () => {
    assert.equal(stashLabel(3, pasteSummary("a\nb")), "[#3 pasted 2 lines]");
    assert.equal(stashLabel(1, null), "[#1 pasted text]");
  });

  // ─── the composer's own view of the line ─────────────────────────────────────

  test("the composer answers the same questions the free functions do", () => {
    const composer = createComposer({ history: HISTORY, commands: COMMANDS });
    assert.equal(composer.ghost("/mo"), "del mock:test");
    assert.equal(composer.at("open @src", 9).query, "src");
    assert.equal(composer.opens("open @", 6), true);
  });

  test("a history given as a function is re-read every time, because readline rewrites its own", () => {
    const rows = ["run the tests"];
    const composer = createComposer({ history: () => rows });
    assert.equal(composer.ghost("run"), " the tests");
    rows.unshift("run the linter");
    assert.equal(composer.ghost("run"), " the linter", "a copy taken at startup would be stale within a turn");
  });

  test("the history and the commands can both be replaced while the session runs", () => {
    const composer = createComposer();
    assert.equal(composer.ghost("/mo"), "");
    composer.setHistory(HISTORY);
    assert.equal(composer.ghost("/mo"), "del mock:test");
    composer.setHistory([]);
    composer.setCommands(COMMANDS);
    assert.equal(composer.ghost("/co"), "st");
  });
}
