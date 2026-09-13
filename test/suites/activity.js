// The activity block — what a tool call looks like while it runs and after it has —
// and the two bars that frame the window. Colour may be off in the terminal running
// this suite, so every assertion is about text and structure, never about escapes.
import { stripAnsi, width, glyph } from "../../src/theme.js";
import { setSink, setWatcher, toolStart, toolResult, toolOutput, fitBar, termWidth } from "../../src/ui.js";
import { headerSegments, statusSegments } from "../../src/repl.js";

// Run a renderer with the output captured instead of printed. Returning true from the
// sink absorbs the write, which is the same contract the reading mode uses, so a suite
// that renders a hundred blocks does not scribble over the progress dots.
function capture(fn) {
  const lines = [];
  setSink((text) => { lines.push(text); return true; });
  try { fn(); } finally { setSink(null); }
  return lines.join("").replace(/\n$/, "").split("\n").map(stripAnsi);
}

// Render at a known width, because how many rows a detail wraps to is the whole point
// of several of these cases and the terminal running the suite has a width of its own.
function atWidth(columns, fn) {
  const had = Object.prototype.hasOwnProperty.call(process.stdout, "columns");
  const before = process.stdout.columns;
  try {
    Object.defineProperty(process.stdout, "columns", { value: columns, configurable: true, writable: true });
    return capture(fn);
  } finally {
    if (had) Object.defineProperty(process.stdout, "columns", { value: before, configurable: true, writable: true });
    else delete process.stdout.columns;
  }
}

export default function register(test, { assert }) {
  // ─── what is about to happen ──────────────────────────────────────────────────

  test("a tool call names the tool and shows what it was asked to do", () => {
    const rows = capture(() => toolStart("Read file", "src/agent.js"));
    assert.equal(rows.length, 1, "a short detail sits beside the title");
    assert.match(rows[0], /Read file/);
    assert.match(rows[0], /src\/agent\.js/);
  });

  test("a long detail wraps instead of ending in an ellipsis, because it is the part being trusted", () => {
    const command = "rsync --archive --delete --exclude node_modules --exclude .git ./build/ deploy@example.com:/srv/app/current/";
    const rows = atWidth(80, () => toolStart("Run command", command, { risk: "exec" }));
    assert.ok(rows.length > 1, "a command line longer than the window takes more than one row");
    const joined = rows.join(" ").replace(/\s+/g, " ");
    for (const piece of ["rsync", "--delete", "node_modules", "/srv/app/current/"]) {
      assert.ok(joined.includes(piece), `the command survived whole, missing ${piece}`);
    }
    for (const row of rows) assert.ok(width(row) <= termWidth(), `row too wide: ${row}`);
  });

  test("a detail longer than the allowance is cut once, at the end, and says so", () => {
    const rows = atWidth(80, () => toolStart("Search", "pattern ".repeat(120)));
    assert.ok(rows.length <= 3, "three rows of detail is the ceiling");
    assert.ok(rows[rows.length - 1].endsWith(glyph.ellipsis), "and the reader is told it was cut");
  });

  test("a call in a parallel batch says where it sits, and a lone call is not decorated", () => {
    assert.match(capture(() => toolStart("Read file", "a.js", { step: 2, of: 3 }))[0], /2\/3/);
    const lone = capture(() => toolStart("Read file", "a.js", { step: 1, of: 1 }))[0];
    assert.ok(!lone.includes("1/1"), "a single call is not labelled as a batch of one");
  });

  test("risk changes the colour of the mark and nothing a reader depends on", () => {
    const safe = capture(() => toolStart("Read file", "a.js", { risk: "safe" }))[0];
    const exec = capture(() => toolStart("Read file", "a.js", { risk: "exec" }))[0];
    assert.equal(safe, exec, "the words are the same; only the colour of the mark differs");
  });

  // ─── what happened ────────────────────────────────────────────────────────────

  test("a result reports its summary, and a failure reports the error instead", () => {
    assert.match(capture(() => toolResult({ ok: true, detail: "wrote 12 lines" }))[0], /wrote 12 lines/);
    assert.match(capture(() => toolResult({ ok: false, error: "no such file" }))[0], /no such file/);
  });

  test("a result with nothing to say still says something", () => {
    assert.match(capture(() => toolResult({ ok: true }))[0], /done/);
    assert.match(capture(() => toolResult({ ok: false }))[0], /failed/);
  });

  test("timing shows only once it is worth reading, so it is signal and not decoration", () => {
    assert.ok(!/\dms/.test(capture(() => toolResult({ ok: true, detail: "read", ms: 4 }))[0]), "4ms on every read is noise");
    assert.match(capture(() => toolResult({ ok: true, detail: "read", ms: 2400 }))[0], /2\.4s|2s/);
  });

  test("a long error wraps into the gutter rather than being cut off mid-sentence", () => {
    const failure = "the build failed because tsconfig.json sets moduleResolution to node16 while the package declares type commonjs, which node cannot satisfy";
    const rows = atWidth(80, () => toolResult({ ok: false, error: failure }));
    assert.ok(rows.length > 1);
    assert.ok(rows.join(" ").includes("moduleResolution"));
  });

  // ─── what came back ───────────────────────────────────────────────────────────

  test("output shorter than the allowance is shown whole, in a gutter of its own", () => {
    const rows = capture(() => toolOutput("one\ntwo\nthree"));
    assert.equal(rows.length, 3);
    assert.ok(rows.every((row) => row.includes(glyph.block)), "every row carries the gutter");
    assert.match(rows[2], /three/);
  });

  test("nothing is drawn for output that is empty or only whitespace", () => {
    assert.deepEqual(capture(() => toolOutput("")), [""]);
    assert.deepEqual(capture(() => toolOutput("   \n\n")), [""]);
  });

  test("a long block is shown head and tail, because the end of a log is where the failure is", () => {
    const body = Array.from({ length: 400 }, (_, index) => `line ${index + 1}`).join("\n");
    const rows = capture(() => toolOutput(body, { maxLines: 12 }));
    assert.ok(rows.length <= 13, `${rows.length} rows is more than the allowance plus its marker`);
    assert.ok(rows.some((row) => row.includes("line 1")), "the head is shown");
    assert.ok(rows.some((row) => row.includes("line 400")), "and so is the tail");
    const marker = rows.find((row) => row.includes("more line"));
    assert.ok(marker, "the reader is told how much was left out");
    assert.match(marker, /\d+ more lines/);
    assert.match(marker, /in all/, "and how big the whole thing was");
  });

  test("a block barely over the allowance is not elided, because the marker would cost more than it saves", () => {
    const body = Array.from({ length: 13 }, (_, index) => `line ${index + 1}`).join("\n");
    const rows = capture(() => toolOutput(body, { maxLines: 12 }));
    assert.ok(!rows.some((row) => row.includes("more line")), "eliding one row to add a marker row is not a saving");
  });

  test("indentation survives, because a block of source is unreadable without it", () => {
    const rows = capture(() => toolOutput("function x() {\n    return 1;\n}"));
    const body = rows.find((row) => row.includes("return 1;"));
    assert.match(body, /\s{4}return 1;/, "four spaces of indent are still four spaces");
  });

  test("a tab is widened before the block is measured, so a line does not print wider than it measures", () => {
    const rows = atWidth(80, () => toolOutput(`\tconst value = ${"x".repeat(200)};`));
    for (const row of rows) assert.ok(width(row) <= termWidth(), `row too wide: ${row}`);
    assert.ok(!rows.join("").includes("\t"), "no tab reaches the terminal");
  });

  test("syntax colouring changes the colours and not the text", () => {
    const source = "const x = 1; // a note";
    assert.deepEqual(
      capture(() => toolOutput(source, { lang: "javascript" })),
      capture(() => toolOutput(source)),
      "highlighted output reads exactly the same with colour stripped",
    );
  });

  // ─── fitting a bar to the window ──────────────────────────────────────────────

  test("a bar that fits keeps every segment, in the order it was given", () => {
    const bar = fitBar([{ text: "one", weight: 1 }, { text: "two", weight: 2 }], 40);
    assert.equal(bar, "one  two");
  });

  test("an empty segment is left out rather than drawn as a gap", () => {
    assert.equal(fitBar([{ text: "one", weight: 1 }, { text: "", weight: 9 }, { text: "two", weight: 1 }], 40), "one  two");
  });

  test("a bar too wide for the window drops its cheapest segments first", () => {
    const segments = [
      { text: "mode", weight: 100 },
      { text: "model", weight: 70 },
      { text: "provider", weight: 20 },
    ];
    assert.equal(fitBar(segments, 40), "mode  model  provider");
    assert.equal(fitBar(segments, 14), "mode  model", "the cheapest goes when the row will not hold it");
    assert.equal(fitBar(segments, 6), "mode", "and the most valuable is the last one standing");
  });

  test("among segments worth the same, the one furthest right goes first", () => {
    const bar = fitBar([{ text: "left", weight: 5 }, { text: "right", weight: 5 }], 6);
    assert.equal(bar, "left", "a bar is read left to right, so the left end is what was put first");
  });

  test("the last segment is kept even in a window with no room for it, because an empty bar tells nobody anything", () => {
    assert.equal(fitBar([{ text: "ask", weight: 1 }], 0), "ask");
    assert.equal(fitBar([], 40), "");
  });

  test("the separator counts against the width, so a fitted bar really does fit", () => {
    const segments = [{ text: "aaaa", weight: 3 }, { text: "bbbb", weight: 2 }, { text: "cccc", weight: 1 }];
    for (const room of [8, 10, 12, 14, 20, 30]) {
      assert.ok(width(fitBar(segments, room)) <= room || fitBar(segments, room) === "aaaa", `${room} columns overflowed`);
    }
  });

  // ─── the header and the status bar ─────────────────────────────────────────────

  const STATE = {
    mode: "ask",
    model: "qwen2.5-coder:14b",
    vimOn: true,
    vim: "normal",
    nativeTools: true,
    thinking: true,
    phase: "thinking",
    spin: glyph.spinner[0],
    busy: true,
    elapsed: 4200,
    rate: 38,
    badge: "42%",
    cost: "$0.12",
    compactions: 2,
    usage: { promptTokens: 12_000, completionTokens: 900, turns: 3, toolCalls: 7 },
  };

  test("a wide window shows the whole status bar", () => {
    const { left, right } = statusSegments(STATE, 160);
    const both = `${stripAnsi(left)} ${stripAnsi(right)}`;
    for (const piece of ["ask", "NORMAL", "qwen2.5-coder:14b", "thinking", "42%", "$0.12", "compacted", "tok/s"]) {
      assert.ok(both.includes(piece), `a wide window has room for ${piece}`);
    }
  });

  test("a narrow window keeps the mode, the phase and how full the window is", () => {
    const { left, right } = statusSegments(STATE, 46);
    assert.match(stripAnsi(left), /ask/);
    assert.match(stripAnsi(left), /thinking/);
    assert.match(stripAnsi(right), /42%/, "the context figure is the one number that must survive");
    assert.ok(!stripAnsi(right).includes("tok/s"), "the rate is a luxury and goes first");
    assert.ok(width(left) + width(right) <= 46, "and the row still fits the window");
  });

  test("the status bar fits every window from the smallest upward", () => {
    for (let columns = 40; columns <= 200; columns += 7) {
      const { left, right } = statusSegments(STATE, columns);
      assert.ok(width(left) + width(right) + 4 <= columns + 4, `${columns} columns overflowed`);
      assert.match(stripAnsi(left), /ask/, `the mode was lost at ${columns} columns`);
    }
  });

  test("a reading-mode legend owns the whole bar, so the way out of the mode is never cut", () => {
    const { left, right } = statusSegments({ ...STATE, overlay: "reading  q exit" }, 60);
    assert.equal(stripAnsi(left), "reading  q exit");
    assert.equal(right, "", "nothing shares the row with an overlay");
  });

  test("a badge that has nothing to report is not drawn as an empty one", () => {
    const quiet = statusSegments({ ...STATE, compactions: 0, cost: "", busy: false, rate: 0 }, 160);
    const both = `${stripAnsi(quiet.left)} ${stripAnsi(quiet.right)}`;
    assert.ok(!both.includes("compacted"), "a session that never compacted says nothing about compaction");
    assert.ok(!both.includes("$"), "a free model shows no price");
    assert.ok(!both.includes("tok/s"), "an idle session has no rate");
    assert.match(both, /3 turns/, "and reports its turns instead of a stopwatch");
  });

  test("the header names the product, the model and the folders it may touch", () => {
    const { left, right } = headerSegments({
      name: "Super Nastik", version: "1.0.0", model: "gpt-4o-mini",
      provider: "OpenAI", roots: ["/home/dev/project"], tools: 34,
    }, 160);
    assert.match(stripAnsi(left), /Super Nastik/);
    assert.match(stripAnsi(left), /v1\.0\.0/);
    assert.match(stripAnsi(left), /gpt-4o-mini/);
    assert.match(stripAnsi(left), /OpenAI/);
    assert.match(stripAnsi(right), /project/);
  });

  test("a narrow header keeps the product and the model and drops the trimmings", () => {
    const { left } = headerSegments({
      name: "Super Nastik", version: "1.0.0", model: "gpt-4o-mini",
      provider: "OpenAI", roots: ["/home/dev/project"], tools: 34,
    }, 56);
    const plain = stripAnsi(left);
    assert.match(plain, /Super Nastik/);
    assert.match(plain, /gpt-4o-mini/);
    assert.ok(!plain.includes("34 tools"), "the tool count is the first thing a small window can do without");
  });

  // ─── the same call, as structure ──────────────────────────────────────────────
  //
  // A window draws a tool call as a card it can animate rather than as rows of text, so the
  // three renderers above tee what they were told to a watcher. The contract matches the sink's:
  // returning true means the front end has taken the call, and nothing is printed. A front end
  // that received both would show every call twice.

  function observe(fn) {
    const events = [];
    const lines = [];
    setWatcher((event) => { events.push(event); return true; });
    setSink((text) => { lines.push(text); return true; });
    try { fn(); } finally { setWatcher(null); setSink(null); }
    return { events, printed: lines.join("") };
  }

  test("a watcher is handed the tool call as an object, and the text is not printed as well", () => {
    const { events, printed } = observe(() => {
      toolStart("Edit", "src/app.js", { risk: "write", step: 1, of: 2 });
      toolOutput("const port = 8080;", { lang: "js", maxLines: 8 });
      toolResult({ ok: true, detail: "+1 -1", ms: 1200 });
    });
    assert.equal(printed, "", "a watcher that takes the call leaves nothing to print");
    assert.deepEqual(events.map((event) => event.kind), ["start", "output", "result"]);
    assert.deepEqual(events[0], { kind: "start", title: "Edit", detail: "src/app.js", risk: "write", step: 1, of: 2 });
    assert.deepEqual(events[1], { kind: "output", text: "const port = 8080;", lang: "js", maxLines: 8 });
    assert.deepEqual(events[2], { kind: "result", ok: true, detail: "+1 -1", error: "", ms: 1200 });
  });

  test("a failure reaches the watcher as a failure, with the message intact", () => {
    const { events } = observe(() => toolResult({ ok: false, error: "no such file", ms: 4 }));
    assert.equal(events[0].ok, false);
    assert.equal(events[0].error, "no such file");
  });

  test("output is handed over whole, so folding is the front end's decision", () => {
    const body = Array.from({ length: 40 }, (unused, index) => `line ${index + 1}`).join("\n");
    const { events } = observe(() => toolOutput(body, { maxLines: 8 }));
    assert.equal(events[0].text.split("\n").length, 40, "the window decides what to hide, not the terminal");
    assert.equal(events[0].maxLines, 8, "and is told what the terminal would have shown");
  });

  test("a watcher that only observes leaves the terminal exactly as it was", () => {
    const events = [];
    const lines = [];
    setWatcher((event) => { events.push(event); return false; });
    setSink((text) => { lines.push(text); return true; });
    try { toolStart("Read file", "src/agent.js"); } finally { setWatcher(null); setSink(null); }
    assert.equal(events.length, 1);
    assert.match(stripAnsi(lines.join("")), /Read file/, "not absorbing means the rows are still printed");
  });

  test("a watcher that throws drops itself rather than silencing the product", () => {
    const lines = [];
    setWatcher(() => { throw new Error("the window has gone"); });
    setSink((text) => { lines.push(text); return true; });
    try {
      toolStart("Read file", "src/agent.js");
      toolStart("Read file", "src/ui.js");
    } finally { setWatcher(null); setSink(null); }
    const printed = stripAnsi(lines.join(""));
    assert.match(printed, /src\/agent\.js/, "the call that faulted is still shown");
    assert.match(printed, /src\/ui\.js/, "and so is the next one");
  });

  test("output with nothing in it is not announced to the watcher at all", () => {
    const { events } = observe(() => { toolOutput(""); toolOutput("   \n  "); });
    assert.deepEqual(events, [], "an empty block is not a card worth drawing");
  });
}
