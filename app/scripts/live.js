// One real turn, with no Electron and no window.
//
// `scripts/check.js` proves the wiring lines up on paper. This proves it runs: the same
// `createCore` the main process calls, loading the same agent core the terminal loads, taking a
// tool call through an approval, writing a file, answering a slash command and shutting its
// background work down again — all in plain Node against a mock model server on localhost.
//
// It is a separate script from `check.js` because it needs a scratch home directory and a few
// seconds, and because a failure here means something different: not that two files disagree,
// but that the product does not work.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { pathToFileURL } from "node:url";

// The home directory is redirected before a single line of the core is loaded, because
// `config.js` resolves the global settings folder from `os.homedir()` when it is imported. A
// test that reads the settings of whoever runs it is a test that behaves differently on every
// machine; one that writes them is worse than that.
const home = await fs.mkdtemp(path.join(os.tmpdir(), "nastik-app-home-"));
process.env.HOME = home;
process.env.USERPROFILE = home;

const { createCore, coreDir } = await import("../src/core.js");
const ui = await import(pathToFileURL(path.join(coreDir(), "ui.js")).href);

// Ollama's shape, because it is the provider that needs no key: the four endpoints the core
// asks about, and a scripted answer for each turn.
function mockModel(script) {
  const server = http.createServer(async (request, response) => {
    const json = (body) => {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify(body));
    };
    if (request.url === "/api/tags") return json({ models: [{ name: "mock:test" }] });
    if (request.url === "/api/show") return json({ capabilities: ["tools"] });
    if (request.url === "/api/ps") return json({ models: [] });
    if (request.url !== "/api/chat") { response.writeHead(404).end(); return; }

    for await (const chunk of request) void chunk;
    const turn = script.shift() || { content: "Done." };
    response.writeHead(200, { "Content-Type": "application/x-ndjson" });
    const line = (body) => response.write(`${JSON.stringify(body)}\n`);
    for (const piece of String(turn.content ?? "").match(/.{1,12}/gs) || []) {
      line({ message: { role: "assistant", content: piece }, done: false });
    }
    if (turn.toolCalls?.length) {
      line({
        message: {
          role: "assistant",
          content: "",
          tool_calls: turn.toolCalls.map((call) => ({ function: { name: call.name, arguments: call.args } })),
        },
        done: false,
      });
    }
    line({ done: true, done_reason: "stop", prompt_eval_count: 11, eval_count: 7, total_duration: 5_000_000 });
    response.end();
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve({
      url: `http://127.0.0.1:${server.address().port}`,
      close: () => new Promise((done) => server.close(done)),
    }));
  });
}

async function project() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "nastik-app-work-"));
  await fs.mkdir(path.join(dir, "src"), { recursive: true });
  await fs.writeFile(path.join(dir, "src", "app.js"), "export const port = 3000;\n", "utf8");
  await fs.writeFile(path.join(dir, "README.md"), "# demo\n", "utf8");
  // A file with holes in it, so the audit has something real to find and the window has
  // something real to draw. It lives in a scratch folder under the system temp directory and is
  // deleted at the end of the run; nothing like it is ever written into this repository.
  await fs.writeFile(path.join(dir, "src", "run.js"), [
    'import { exec } from "node:child_process";',
    "export function ping(host) {",
    '  exec("ping -c 1 " + host);',
    "}",
    'export const key = "AKIAIOSFODNN7EXAMPLE";',
    "export const greet = (name) => `<b>${name}</b>`;",
    "",
  ].join("\n"), "utf8");
  return dir;
}

const steps = [];
const step = (name, fn) => steps.push({ name, fn });

// The script the mock model reads from, in order: a tool call the user has to approve, the
// sentence that follows it, a read whose contents fill a card, the sentence after that, and one
// plain reply for the turn that proves a second turn cannot start while the first is running.
const script = [
  { content: "", toolCalls: [{ name: "edit_file", args: { path: "src/app.js", old_string: "port = 3000", new_string: "port = 8080" } }] },
  { content: "Changed the port to 8080." },
  { content: "", toolCalls: [{ name: "read_file", args: { path: "src/run.js" } }] },
  { content: "It shells out to ping." },
  { content: "Earlier, the port was changed and the run.js file was inspected." },
  { content: "Hello." },
];

const model = await mockModel(script);
const dir = await project();
const events = [];
let core = null;
// What the next authorize dialog will have typed into it. A real window shows a box; the steps
// below set this instead, and the interesting value is a wrong one.
let typeBack = null;

const seen = (channel) => events.filter((entry) => entry.channel === channel);
const streamed = (kind) => seen("stream").filter((entry) => entry.payload.kind === kind)
  .map((entry) => entry.payload.text).join("");

core = await createCore({
  folders: [dir],
  overrides: { provider: "ollama", baseUrl: model.url, model: "mock:test", mode: "ask", toolMode: "native" },
  emit: (channel, payload) => {
    events.push({ channel, payload });
    // The window's job, done here by three lines: an approval is a question the core is parked
    // on, and answering it is what lets the turn continue.
    if (channel === "approval/request") core.answer(payload.id, "once");
    // The same for a live target, except that the answer is text rather than a decision, and
    // whether it authorizes anything is judged in the core, not here.
    if (channel === "authorize/request") core.authorized(payload.id, typeBack ?? "");
  },
});

step("the core comes up knowing what it is", () => {
  const info = core.info();
  assert.match(info.product, /Nastik/);
  assert.deepEqual(info.folders, [dir]);
  assert.match(info.theme.vars["--accent"], /^rgb\(\d+ \d+ \d+\)$/);
  assert.ok(info.commands.some((entry) => entry.name === "/status"), "the window needs the command list");
  assert.equal(info.vitals.model, "mock:test");
  for (const key of ["learn", "soul", "recall", "soma", "jobs"]) {
    assert.equal(typeof info.features[key], "boolean", `${key} must be reported as on or off`);
  }
});

step("a turn runs, the approval is asked for, and the file is written", async () => {
  const done = await core.send("change the port to 8080");
  assert.equal(done.ok, true, done.error || "");
  assert.match(done.text, /8080/);

  const asks = seen("approval/request");
  assert.equal(asks.length, 1, "an edit in ask mode has to be shown before it happens");
  assert.match(asks[0].payload.detail, /\+ export const port = 8080;/);
  assert.ok(asks[0].payload.id, "an approval the window cannot answer is a hang");

  const body = await fs.readFile(path.join(dir, "src", "app.js"), "utf8");
  assert.match(body, /port = 8080/);
});

step("the window is told what happened, in the order it happened", () => {
  const order = events.map((entry) => entry.channel);
  assert.equal(order[order.indexOf("turn/start")], "turn/start");
  assert.ok(order.indexOf("turn/start") < order.indexOf("approval/request"), "the message is drawn before the question");
  assert.ok(order.indexOf("approval/request") < order.lastIndexOf("turn/end"), "the question comes inside the turn");
  assert.ok(seen("turn/phase").length >= 2, "the phase line should have moved");
  assert.ok(seen("vitals").length >= 2, "the status strip should have been refreshed");
  assert.match(streamed("prose"), /Changed the port to 8080/);
});

// ---- the live view, from a real tool call --------------------------------------------------------
//
// `check.js` proves the three tool events are emitted and handled. These three prove what a real
// call looks like coming out: one id shared by the card, its output and its result, a diff the
// window can draw line by line, and — the part that would be obvious on screen and invisible in a
// unit test — no second copy of the same call arriving as terminal text beside it.

step("a tool call arrives as a card, and not as rows of text as well", () => {
  const starts = seen("tool/start");
  assert.ok(starts.length >= 1, "the edit should have opened a card");
  const call = starts[0].payload;
  assert.ok(call.id, "a card the output cannot be attached to is a card that never fills in");
  assert.ok(call.title, "the card needs something to call the tool");
  assert.match(call.detail, /src[\\/]app\.js/, "and has to say what the tool was pointed at");
  assert.ok(["safe", "write", "exec"].includes(call.risk), `risk should be one of the three, not ${call.risk}`);
  // The watcher absorbs what it takes, so the rows the terminal would have printed for this call
  // were never written. If they had been, the window would draw the call twice: once as a card and
  // once as the text of a card, which is what this looks for.
  const leaked = seen("stream").filter((entry) => /src[\\/]app\.js/.test(entry.payload.text));
  assert.deepEqual(leaked.map((entry) => entry.payload.text), [], "a call taken as a card must not also be streamed");
});

step("the result and the output find the card that was opened for them", () => {
  const id = seen("tool/start")[0].payload.id;
  const ends = seen("tool/end").filter((entry) => entry.payload.id === id);
  assert.equal(ends.length, 1, "a card is resolved once");
  assert.equal(ends[0].payload.ok, true, ends[0].payload.error || "");
  assert.equal(typeof ends[0].payload.ms, "number", "the card reports how long the call took");

  const order = events.map((entry) => entry.channel);
  assert.ok(order.indexOf("tool/start") < order.indexOf("tool/end"), "a card is opened before it is closed");
});

step("the approval carries the change as hunks the window can draw", () => {
  const ask = seen("approval/request")[0].payload;
  assert.ok(Array.isArray(ask.hunks) && ask.hunks.length > 0, "a write has to show the change, not a sentence about it");
  const lines = ask.hunks.flatMap((group) => group.lines);
  const gone = lines.find((line) => line.type === "del");
  const added = lines.find((line) => line.type === "add");
  assert.match(gone.text, /port = 3000/, "the line being replaced");
  assert.match(added.text, /port = 8080/, "and the line replacing it");
  assert.equal(typeof ask.hunks[0].oldStart, "number", "each hunk says where in the file it sits");
  for (const line of lines) {
    assert.ok(["add", "del", "equal"].includes(line.type), `a line the window cannot colour: ${line.type}`);
    assert.equal(typeof line.text, "string");
  }
  // The window receives this as a structured clone. JSON is the stricter of the two, so surviving
  // it means the hunks will certainly survive the trip across the bridge.
  assert.deepEqual(JSON.parse(JSON.stringify(ask.hunks)), ask.hunks);
});

step("a read fills its own card with what came back", async () => {
  const before = seen("tool/output").length;
  const done = await core.send("what does run.js do?");
  assert.equal(done.ok, true, done.error || "");

  const outputs = seen("tool/output").slice(before);
  assert.ok(outputs.length >= 1, "a read that shows nothing back is a card with a hole in it");
  const out = outputs[0].payload;
  const card = seen("tool/start").find((entry) => entry.payload.id === out.id);
  assert.ok(card, `output arrived stamped ${out.id}, which no card was opened for`);
  assert.match(card.payload.detail, /src[\\/]run\.js/, "and it is the card for the file that was read");
  assert.match(out.text, /child_process/, "the contents are what the window draws in the card");
  assert.equal(typeof out.dropped, "number", "the window is told how much it is not being shown");
  assert.equal(out.truncated, false, "seven lines is not a result worth cutting");
  assert.ok(out.text.split("\n").length <= 400, "and a longer one would have been cut before crossing the bridge");
  // Output arrives after the result, which is what lets the window attach it to the card that has
  // just closed rather than opening a second one for it.
  const at = (channel) => events.findIndex((entry) => entry.channel === channel && entry.payload.id === out.id);
  assert.ok(at("tool/start") < at("tool/end"), "the card was opened before it was closed");
  assert.ok(at("tool/end") < at("tool/output"), "output follows the result, so the card is already there to fill");
  const leaked = seen("stream").filter((entry) => /child_process/.test(entry.payload.text));
  assert.deepEqual(leaked, [], "the contents drawn in a card must not be streamed as text as well");
});

step("a second turn cannot start while the first is running", async () => {
  const running = core.send("say hello");
  const second = await core.send("and again");
  assert.equal(second.ok, false);
  assert.match(second.error, /already running/);
  const first = await running;
  assert.equal(first.ok, true, first.error || "");
  assert.match(first.text, /Hello/);
});

step("a slash command answers, through the same handler the terminal uses", async () => {
  const before = seen("stream").length;
  const done = await core.command("/status");
  assert.equal(done.ok, true, done.error || "");
  assert.equal(done.exit, false);
  assert.ok(seen("stream").length > before, "/status has to reach the window");
  const said = seen("stream").slice(before).map((entry) => entry.payload.text).join("");
  assert.match(said, /mock:test/, "the status should name the model in use");
  assert.ok(!said.includes(String.fromCharCode(27)), "the window is sent text, never terminal escapes");
});

step("the dials the status strip draws are the ones the commands read", () => {
  const now = core.vitals();
  assert.equal(now.provider, "ollama");
  assert.equal(now.model, "mock:test");
  assert.equal(now.mode, "ask");
  assert.ok(now.turns >= 2, "two turns ran");
  assert.ok(now.toolCalls >= 1, "one tool ran");
  assert.ok(now.window > 0 && now.used > 0, "the context meter needs both halves");
  assert.equal(now.busy, false);
});

step("an answer to a question nobody asked is refused, not guessed at", () => {
  assert.equal(core.answer("ask-nonexistent", "once"), false);
});

// ---- the security surface, run for real ---------------------------------------------------------
//
// `check.js` proves the audit, the range and the hack toggle are wired up. These four steps run
// them: the same controller the terminal drives, the same range, the same authorization rule —
// and the one case worth proving above all others, that a hostname typed wrong reaches no host.

step("hack mode changes the posture through the command that owns it", async () => {
  assert.equal(core.info().security.hack, false, "a session opens in the ordinary posture");
  // The promise `activeToolNames` makes: hack mode widens a narrowed tool set rather than
  // accepting it, because an audit with the audit tools withheld does not find less, it invents
  // more. Narrowing the groups here is what makes that visible; the setting is put back after.
  const groups = core.config.toolGroups;
  core.config.toolGroups = ["files"];
  const narrow = core.agent.activeToolNames();
  const on = await core.setHack(true);
  assert.equal(on.ok, true, on.error || "");
  assert.equal(on.hack, true);
  assert.equal(on.mode, "hack");
  assert.equal(core.info().security.hack, true, "the window has to see the change it asked for");
  const armed = core.agent.activeToolNames();
  assert.ok(armed.length > narrow.length, `hack mode should widen a set of ${narrow.length}, not leave it at ${armed.length}`);
  assert.ok(armed.some((name) => /audit|scan|probe|fuzz/.test(name)), "the audit set should be among them");
  const off = await core.setHack(false);
  assert.equal(off.hack, false);
  assert.equal(core.vitals().mode, "ask", "leaving hack mode returns the session to where it was");
  assert.deepEqual(core.agent.activeToolNames(), narrow, "and returns the tool set with it");
  core.config.toolGroups = groups;
});

step("an audit runs and reports something the window can draw", async () => {
  const before = seen("stream").length;
  const done = await core.audit({});
  assert.equal(done.ok, true, done.error || "");
  const report = done.report;
  assert.equal(report.target, "", "nothing was asked for, so no host should have been touched");
  assert.equal(report.probed, false);
  assert.ok(report.headline, "the report needs a sentence at the top of it");
  assert.ok(Array.isArray(report.findings), "the window draws the findings from an array");
  assert.ok(report.findings.length > 0, `the planted holes should have been found, not ${report.findings.length}`);
  assert.ok(Array.isArray(report.groups), "root causes are drawn from groups");
  assert.ok(Array.isArray(report.steps) && report.steps.length > 0, "the trace is drawn from steps");
  assert.ok(report.counts && typeof report.counts === "object", "the tally is drawn from counts");
  for (const finding of report.findings) {
    assert.ok(finding.severity, "every finding needs a rung to be drawn on");
    assert.ok(finding.title, "every finding needs a title");
  }
  // Whatever the window is handed crosses the bridge as a structured clone. JSON is the stricter
  // of the two, so a report that survives it will certainly survive the trip.
  const copy = JSON.parse(JSON.stringify(report));
  assert.equal(copy.findings.length, report.findings.length);
  assert.equal(copy.headline, report.headline);
  assert.equal(seen("audit/start").length, 1);
  assert.equal(seen("audit/report").length, 1, "the report is announced once, not once per finding");
  assert.equal(seen("audit/end").length, 1);
  assert.ok(seen("stream").length > before, "the trace still streams into the transcript");
});

step("a hostname typed wrong authorizes nothing", async () => {
  const reports = seen("audit/report").length;
  typeBack = "not-the-host.example";
  const done = await core.audit({ target: "example.com" });
  typeBack = null;
  assert.equal(done.ok, true, done.error || "");
  const report = done.report;
  const asks = seen("authorize/request");
  assert.equal(asks.length, 1, "a live target has to be asked for before it is touched");
  assert.equal(asks[0].payload.target, "example.com");
  assert.ok(asks[0].payload.id, "a question the window cannot answer is a hang");
  assert.equal(report.requested, "example.com", "the window still needs to say what was asked for");
  assert.equal(report.target, "", "the answer did not match, so the run reached no host");
  assert.equal(report.probed, false);
  assert.match(streamed("plain"), /will only read the code/);
  assert.equal(seen("audit/report").length, reports + 1, "a refused probe still reports on the code");
});

step("the range scores the detectors on bugs the product planted itself", async () => {
  const listing = async () => (await fs.readdir(path.join(dir, "src"))).sort().join(",");
  const before = await listing();
  const done = await core.range("");
  assert.equal(done.ok, true, done.error || "");
  const result = done.range;
  assert.equal(result.total, core.info().security.specimens, "the scoreboard counts the whole range");
  assert.equal(result.rows.length, result.total, "the window draws one row per specimen");
  assert.ok(result.detected > 0, "a range that detects nothing is a broken scanner");
  assert.ok(result.detected <= result.total);
  assert.equal(typeof result.rate, "number", "the meter is filled from the rate");
  assert.ok(Array.isArray(result.coverage?.uncovered), "the window reports the rules nothing plants for");
  assert.ok(result.drill && typeof result.drill.total === "number", "the drill plants into real code too");
  for (const row of result.rows) assert.ok(row.id && row.title, "every row needs something to label it");
  assert.equal(seen("range/report").length, 1);
  assert.equal(await listing(), before, "the range plants in memory and writes nothing");
});

step("shutting down stops the background work and hands stdout back", async () => {
  const before = seen("stream").length;
  await core.dispose();
  // The sink is how the window receives everything the product writes. If `dispose` left it
  // installed, the next line written would be posted into a window that has gone; if it removed
  // it properly, that line goes back to stdout where a terminal can see it.
  const caught = [];
  const real = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk) => { caught.push(String(chunk)); return true; };
  try {
    ui.out.line("after the window closed");
  } finally {
    process.stdout.write = real;
  }
  assert.equal(seen("stream").length, before, "a disposed core must not still be feeding a window");
  assert.match(caught.join(""), /after the window closed/, "output belongs to stdout again");
});

let passed = 0;
const failures = [];
for (const item of steps) {
  try {
    await item.fn();
    passed += 1;
    process.stdout.write(".");
  } catch (error) {
    failures.push({ name: item.name, error });
    process.stdout.write("x");
  }
}
process.stdout.write("\n");
for (const failure of failures) {
  console.error(`\nFAILED  ${failure.name}\n        ${failure.error.message}`);
}
console.log(`\nlive: ${passed}/${steps.length} passed`);

await model.close();
await fs.rm(dir, { recursive: true, force: true });
await fs.rm(home, { recursive: true, force: true });
process.exit(failures.length ? 1 : 0);
