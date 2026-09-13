// Compaction: deciding where to cut a long conversation and what to hand the
// summariser. The summarising itself needs a model and lives on the agent, so what is
// testable without one is the part that has to be right every single time — the cut
// must never leave a tool result without the call that produced it, because most
// providers reject that outright and the user would see a failed turn, not a summary.
import {
  COMPACT_KEEP_RECENT,
  compactAtOf,
  compactionPlan,
  transcriptFor,
  conversationTokens,
} from "../../src/context.js";

// A short but realistic transcript: a request, a tool round, an answer, then a second
// request and a second tool round. Built fresh for each case so a plan that copies the
// list cannot be caught mutating a shared fixture.
function transcript() {
  return [
    { role: "user", content: "what port does the app use?" },
    { role: "assistant", content: "", tool_calls: [{ id: "c1", name: "read_file", args: { path: "src/app.js" } }] },
    { role: "tool", name: "read_file", tool_call_id: "c1", content: "export const port = 3000;" },
    { role: "assistant", content: "The port is 3000." },
    { role: "user", content: "change it to 4000" },
    { role: "assistant", content: "", tool_calls: [{ id: "c2", name: "edit_file", args: { path: "src/app.js" } }] },
    { role: "tool", name: "edit_file", tool_call_id: "c2", content: "Edited src/app.js" },
    { role: "assistant", content: "Changed the port to 4000." },
  ];
}

// A tool result is legal only if some assistant message before it announced the call it
// answers, and an assistant call is legal only if a result answers it. This is the shape
// the kept tail must always be in.
function orphans(messages) {
  const announced = new Set();
  const answered = new Set(messages.filter((m) => m.role === "tool").map((m) => m.tool_call_id));
  for (const message of messages) {
    for (const call of message.tool_calls || []) announced.add(call.id);
  }
  return {
    results: messages.filter((m) => m.role === "tool" && !announced.has(m.tool_call_id)).map((m) => m.tool_call_id),
    calls: messages.flatMap((m) => (m.tool_calls || []).filter((call) => !answered.has(call.id)).map((call) => call.id)),
  };
}

export default function register(test, { assert }) {
  // ─── where to cut ─────────────────────────────────────────────────────────────

  test("the cut keeps the recent tail word for word and hands the rest to the summariser", () => {
    const messages = transcript();
    const plan = compactionPlan(messages, { keepRecent: 3 });
    assert.equal(plan.older.length + plan.kept.length, messages.length, "no message may be lost between the two halves");
    assert.equal(plan.kept[plan.kept.length - 1].content, "Changed the port to 4000.", "the last thing said is never summarised");
    assert.deepEqual(plan.older[0], messages[0], "and the oldest message is the first thing summarised");
  });

  test("the boundary steps forward over a tool result rather than orphaning it", () => {
    // keepRecent 2 lands the cut on the edit_file result, whose call sits one message
    // earlier. Keeping the result without the call is the one shape a provider refuses.
    const plan = compactionPlan(transcript(), { keepRecent: 2 });
    assert.equal(plan.cut, 7, "the cut moves past the result to the message after it");
    assert.deepEqual(plan.kept.map((m) => m.role), ["assistant"]);
    assert.deepEqual(orphans(plan.kept), { results: [], calls: [] });
  });

  test("a call and its result travel together when the cut lands on the call", () => {
    const plan = compactionPlan(transcript(), { keepRecent: 3 });
    assert.equal(plan.cut, 5, "an assistant message is a legal place to cut, so the boundary stays put");
    assert.deepEqual(plan.kept.map((m) => m.role), ["assistant", "tool", "assistant"]);
    assert.deepEqual(orphans(plan.kept), { results: [], calls: [] });
  });

  test("a run of results is stepped over in one go, not one message at a time", () => {
    // Three reads asked for at once answer with three results in a row. The cut has to
    // clear all of them, or the first one kept is an orphan.
    const messages = [
      { role: "user", content: "read all three" },
      { role: "assistant", content: "", tool_calls: [{ id: "a", name: "read_file" }, { id: "b", name: "read_file" }, { id: "c", name: "read_file" }] },
      { role: "tool", tool_call_id: "a", content: "first" },
      { role: "tool", tool_call_id: "b", content: "second" },
      { role: "tool", tool_call_id: "c", content: "third" },
      { role: "assistant", content: "Read all three." },
    ];
    const plan = compactionPlan(messages, { keepRecent: 4 });
    assert.equal(plan.cut, 5);
    assert.deepEqual(plan.kept.map((m) => m.role), ["assistant"]);
    assert.deepEqual(orphans(plan.kept), { results: [], calls: [] });
  });

  test("an interrupted turn is repaired rather than kept in a shape a provider refuses", () => {
    // Esc during a tool round leaves an assistant message whose calls were never
    // answered. It is legal to summarise the history behind it, but not to send it on.
    const messages = [
      ...transcript(),
      { role: "user", content: "and now run the tests" },
      { role: "assistant", content: "", tool_calls: [{ id: "c9", name: "run_command", args: { command: "npm test" } }] },
    ];
    const plan = compactionPlan(messages, { keepRecent: 1 });
    assert.equal(plan.kept.length, 1);
    assert.equal(plan.kept[0].tool_calls, undefined, "the unanswered call is taken off the message");
    assert.match(plan.kept[0].content, /dropped to save context/, "and the message says why it is now empty");
    assert.deepEqual(orphans(plan.kept), { results: [], calls: [] });
  });

  test("keepRecent zero summarises the lot, which is what /compact all asks for", () => {
    const messages = transcript();
    const plan = compactionPlan(messages, { keepRecent: 0 });
    assert.equal(plan.older.length, messages.length);
    assert.deepEqual(plan.kept, []);
    assert.equal(plan.tokens.kept, 0);
  });

  test("keepRecent past the end of the conversation keeps all of it and summarises nothing", () => {
    const plan = compactionPlan(transcript(), { keepRecent: 500 });
    assert.deepEqual(plan.older, []);
    assert.equal(plan.kept.length, 8);
    assert.equal(plan.cut, 0);
  });

  test("the default keeps the last six, so a plan taken without arguments is the same one", () => {
    assert.equal(COMPACT_KEEP_RECENT, 6);
    assert.deepEqual(compactionPlan(transcript()), compactionPlan(transcript(), { keepRecent: COMPACT_KEEP_RECENT }));
  });

  test("the plan reports the tokens on each side, which is what makes it worth doing", () => {
    const messages = transcript();
    const plan = compactionPlan(messages, { keepRecent: 3 });
    assert.equal(plan.tokens.older, conversationTokens(plan.older));
    assert.equal(plan.tokens.kept, conversationTokens(plan.kept));
    assert.ok(plan.tokens.older > 0, "there is something to summarise, so it costs something now");
  });

  test("an empty or missing history is nothing to compact rather than a crash", () => {
    for (const input of [[], null, undefined]) {
      const plan = compactionPlan(input);
      assert.deepEqual(plan.older, []);
      assert.deepEqual(plan.kept, []);
      assert.equal(plan.cut, 0);
    }
  });

  test("the conversation handed in is never modified, only read", () => {
    const messages = transcript();
    const copy = JSON.parse(JSON.stringify(messages));
    compactionPlan(messages, { keepRecent: 2 });
    assert.deepEqual(messages, copy, "planning a cut must not disturb the history it is planning against");
  });

  // ─── when to cut ──────────────────────────────────────────────────────────────

  test("compaction runs at four fifths of the window unless the user says otherwise", () => {
    assert.equal(compactAtOf({}), 0.8);
    assert.equal(compactAtOf(), 0.8);
    assert.equal(compactAtOf({ compactAt: 0.6 }), 0.6);
  });

  test("a hand-edited fraction is clamped to the range the setting advertises", () => {
    assert.equal(compactAtOf({ compactAt: 0.01 }), 0.3, "compacting on every turn would summarise more than it saves");
    assert.equal(compactAtOf({ compactAt: 5 }), 0.99, "and a full window has to be caught before the provider refuses it");
    assert.equal(compactAtOf({ compactAt: -1 }), 0.8, "a nonsense value falls back rather than inverting the rule");
    assert.equal(compactAtOf({ compactAt: "0.5" }), 0.5, "a fraction read from a config file arrives as text");
    assert.equal(compactAtOf({ compactAt: "soon" }), 0.8);
    assert.equal(compactAtOf({ compactAt: null }), 0.8);
  });

  // ─── what the summariser is shown ─────────────────────────────────────────────

  test("the transcript names each speaker and the tool that answered", () => {
    const text = transcriptFor(transcript());
    assert.match(text, /^user: what port does the app use\?$/m);
    assert.match(text, /^tool \(read_file\): export const port = 3000;$/m);
    assert.match(text, /^assistant: The port is 3000\.$/m);
  });

  test("a message with no words is described by the calls it made", () => {
    const text = transcriptFor([{ role: "assistant", content: "", tool_calls: [{ id: "x", name: "read_file" }, { id: "y", name: "grep" }] }]);
    assert.equal(text, "assistant: (called read_file, grep)");
  });

  test("a message with nothing in it at all is left out rather than sent as a blank line", () => {
    const text = transcriptFor([
      { role: "user", content: "  \n  " },
      { role: "assistant", content: "still here" },
    ]);
    assert.equal(text, "assistant: still here");
  });

  test("each message is clipped, because the head of one is where its point is", () => {
    const long = "x".repeat(1000);
    const text = transcriptFor([{ role: "tool", name: "read_file", content: long }], { perMessage: 40 });
    assert.ok(text.length < 100, `a clipped line should be short, got ${text.length} characters`);
    assert.ok(text.endsWith("…"), "and it should say it was clipped");
    assert.equal(text.match(/x/g).length, 40);
  });

  test("line breaks and runs of spaces collapse, so one message is one line", () => {
    const text = transcriptFor([{ role: "user", content: "first line\n\n\tsecond    line" }]);
    assert.equal(text, "user: first line second line");
    assert.equal(text.split("\n").length, 1);
  });

  test("a transcript too long to summarise in one request stops and says so", () => {
    const messages = Array.from({ length: 200 }, (_, index) => ({ role: "user", content: `message number ${index} `.repeat(20) }));
    const text = transcriptFor(messages, { maxChars: 2000 });
    assert.ok(text.length < 4000, `the request must stay inside one window, got ${text.length} characters`);
    assert.match(text, /left out of this summary request/, "and the model must be told the record is partial");
    assert.ok(text.split("\n").length < messages.length, "not every message can have been included");
  });

  test("an empty history summarises to nothing rather than to whitespace", () => {
    assert.equal(transcriptFor([]), "");
    assert.equal(transcriptFor(null), "");
  });
}
