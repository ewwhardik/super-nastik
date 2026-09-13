// A real terminal, driven by keystrokes. The other suites pipe stdin, so they never
// see a single control sequence: no scroll region, no reading mode, no key handling
// at all. This one borrows a pty from `script`, types the keys a person would type
// and reads the bytes that come back.
//
// It needs `script` from util-linux, so it is not part of `npm test` — Windows and
// macOS would fail it for the wrong reason. Run it with `npm run test:pty`, and it
// says so and stops when the tool is missing.
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";

const ESC = String.fromCharCode(27);
const PAGE_UP = `${ESC}[5~`;
const RIGHT = `${ESC}[C`;
const CTRL_R = String.fromCharCode(18);
const CTRL_K = String.fromCharCode(11);
const CTRL_U = String.fromCharCode(21);
// Alt+Enter, which a terminal sends as an escape and a carriage return in one piece.
// Both bytes have to go in the same write, or readline's escape timeout reads the ESC
// on its own and the Enter that follows submits the line.
const ALT_ENTER = `${ESC}\r`;
// The two halves of a bracketed paste, as the terminal wraps it.
const PASTE_IN = `${ESC}[200~`;
const PASTE_OUT = `${ESC}[201~`;
// An SGR wheel-up report: button 64 (wheel) with the low bit clear (up), at column 10 row 5.
const WHEEL_UP = `${ESC}[<64;10;5M`;

// Enough of Ollama to get the shell to a prompt: the model is never asked to think.
function stubProvider() {
  const server = http.createServer((request, response) => {
    const body = request.url === "/api/tags"
      ? { models: [{ name: "mock:test" }] }
      : request.url === "/api/show" ? { capabilities: ["tools"] } : null;
    if (!body) { response.writeHead(404).end(); return; }
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify(body));
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve({
      url: `http://127.0.0.1:${server.address().port}`,
      close: () => new Promise((done) => server.close(done)),
    }));
  });
}

// The keys go in on a timer because there is nothing to wait for: a terminal gives no
// acknowledgement, so the only honest signal is time. Each step is generous enough to
// survive a loaded machine and the whole run still takes a few seconds.
function session(entry, dir, url, steps) {
  const command = `node ${entry} ${dir} --provider ollama --base-url ${url} --model mock:test`;
  return new Promise((resolve, reject) => {
    const child = spawn("script", ["-qec", command, "/dev/null"], {
      stdio: ["pipe", "pipe", "pipe"],
      // A home of its own, so a run reads and writes no configuration or history of the
      // person running it. Nothing creates the folder: every path under it is written
      // with mkdir first, and a global config that is not there is simply the defaults.
      env: { ...process.env, HOME: path.join(dir, "home"), TERM: "xterm-256color", COLUMNS: "80", LINES: "24" },
    });
    let text = "";
    child.stdout.on("data", (chunk) => { text += chunk; });
    child.stderr.on("data", (chunk) => { text += chunk; });
    child.on("error", reject);
    let when = 1200;
    for (const keys of steps) {
      setTimeout(() => { if (!child.killed) child.stdin.write(keys); }, when);
      when += 600; // comfortably past readline's 500ms escape-sequence timeout, so a
      // lone Esc is seen as Esc and not merged with the key that follows it
    }
    const guard = setTimeout(() => child.kill(), when + 4000);
    child.on("close", () => { clearTimeout(guard); resolve(text); });
  });
}

const cases = [];
function ptyCase(name, fn) { cases.push({ name, fn }); }

ptyCase("a real terminal gets the pinned chrome and reads back on PageUp", async () => {
  const provider = await stubProvider();
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "nastik-pty-"));
  const entry = path.join(path.dirname(new URL(import.meta.url).pathname), "..", "bin", "super-nastik.js");
  try {
    const output = await session(entry, dir, provider.url, [
      "/keys\n",      // fills the transcript, so there is something above the fold
      "/about\n",
      PAGE_UP,        // into the reading mode
      "k",            // one line further back
      "q",            // and out again
      "/exit\n",
    ]);
    assert.match(output, /\u001b\[\d+;\d+r/, "a terminal should be given a scroll region");
    assert.match(output, /\u001b\[2J/, "and the screen should be cleared once on the way in");
    assert.match(output, /reading/, "PageUp should open the reading mode");
    assert.ok(output.includes("End live") && output.includes("q exit"),
      "the way out of the reading mode must be printed in full, not truncated to make room");
    assert.match(output, /Session ended/, "and typing after the mode must still reach the prompt");
    assert.ok(!/^\s*q\s*$/m.test(output.split("Session ended")[0].split("\n").at(-3) || ""),
      "the key that leaves the mode must not be typed into the prompt as well");
  } finally {
    await provider.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

ptyCase("Ctrl+R searches what was typed and puts the match on the prompt", async () => {
  const provider = await stubProvider();
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "nastik-pty-"));
  const entry = path.join(path.dirname(new URL(import.meta.url).pathname), "..", "bin", "super-nastik.js");
  try {
    const output = await session(entry, dir, provider.url, [
      "/keys\n",
      CTRL_R,
      "key",          // typed into the search, not into the prompt
      "\n",           // accept the match
      "\n",           // and run it again
      "/exit\n",
    ]);
    assert.match(output, /search/, "the bar should say a search is open");
    assert.ok(output.split("keyboard").length > 2, "accepting the match should run /keys a second time");
    assert.match(output, /Session ended/);
  } finally {
    await provider.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

ptyCase("Ctrl+K opens the palette and the command it chooses lands on the prompt", async () => {
  const provider = await stubProvider();
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "nastik-pty-"));
  const entry = path.join(path.dirname(new URL(import.meta.url).pathname), "..", "bin", "super-nastik.js");
  try {
    const output = await session(entry, dir, provider.url, [
      CTRL_K,
      "keys",         // typed into the palette, not into the prompt
      "\n",           // choose the row it narrowed to
      "\n",           // and send the command it typed for us
      "/exit\n",
    ]);
    assert.match(output, /commands/, "the bar and the list should both name what is open");
    assert.match(output, /Enter open/, "the way out of the palette must be printed in full");
    assert.match(output, /keyboard/, "the chosen command should have run");
    assert.match(output, /Session ended/, "and typing after the palette must still reach the prompt");
  } finally {
    await provider.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

ptyCase("vim normal mode edits the prompt before it is sent", async () => {
  const provider = await stubProvider();
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "nastik-pty-"));
  const entry = path.join(path.dirname(new URL(import.meta.url).pathname), "..", "bin", "super-nastik.js");
  try {
    const output = await session(entry, dir, provider.url, [
      "/vim on\n",   // turn the mode on; the prompt starts in insert
      "/keysX",       // a command with one character too many
      ESC,            // into normal mode, cursor lands on the stray X
      "x",            // delete it, leaving /keys
      "\n",           // send the corrected line
      "/exit\n",
    ]);
    assert.match(output, /NORMAL/, "the status bar should show the normal-mode badge");
    assert.match(output, /keyboard/, "the corrected /keys command should have run");
    assert.match(output, /Session ended/);
  } finally {
    await provider.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

ptyCase("the mouse wheel opens the reading mode the way PageUp does", async () => {
  const provider = await stubProvider();
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "nastik-pty-"));
  const entry = path.join(path.dirname(new URL(import.meta.url).pathname), "..", "bin", "super-nastik.js");
  try {
    const output = await session(entry, dir, provider.url, [
      "/keys\n",      // fills the transcript, so there is something above the fold
      "/about\n",
      WHEEL_UP,       // roll back with the wheel instead of the key
      WHEEL_UP,       // a little further, to be sure the accumulator kept up
      "q",            // and out again
      "/exit\n",
    ]);
    assert.match(output, /\u001b\[\?1006h/, "the pinned screen should enable SGR mouse reporting");
    assert.match(output, /reading/, "a wheel-up should open the reading mode");
    assert.match(output, /Session ended/, "and typing after the mode must still reach the prompt");
    assert.ok(!/^\s*(64|10|5)\s*$/m.test(output.split("Session ended")[0].split("\n").at(-3) || ""),
      "the mouse report must not be typed into the prompt");
  } finally {
    await provider.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// ─── the prompt line ──────────────────────────────────────────────────────────

ptyCase("the faint guess at the rest of a line is taken by the Right arrow", async () => {
  const provider = await stubProvider();
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "nastik-pty-"));
  const entry = path.join(path.dirname(new URL(import.meta.url).pathname), "..", "bin", "super-nastik.js");
  try {
    const output = await session(entry, dir, provider.url, [
      "/keys\n",      // the line the guess will be made of
      "/ke",          // enough of it that the rest is worth drawing
      RIGHT,          // take the guess
      "\n",           // and run what it completed to
      "/exit\n",
    ]);
    assert.match(output, /\u001b\[K(\u001b\[[0-9;]*m)?ys/,
      "the rest of the line should be drawn after the cursor, faint and erasable");
    assert.ok(output.split("keyboard").length > 2, "and taking the guess should run /keys a second time");
    assert.match(output, /Session ended/);
  } finally {
    await provider.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

ptyCase("an @ where a word begins offers the files and the path lands after it", async () => {
  const provider = await stubProvider();
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "nastik-pty-"));
  const entry = path.join(path.dirname(new URL(import.meta.url).pathname), "..", "bin", "super-nastik.js");
  try {
    await fs.writeFile(path.join(dir, "notes.md"), "# notes\n", "utf8");
    const output = await session(entry, dir, provider.url, [
      "@",            // opens the file list rather than waiting for Tab
      "not",          // typed into the list, not onto the prompt
      "\n",           // choose the row it narrowed to
      CTRL_U,         // clear the mention off the line rather than sending it
      "/exit\n",
    ]);
    assert.match(output, /files/, "the bar and the list should both name what is open");
    assert.match(output, /@notes\.md/,
      "the chosen path should land after the @ that is already on the line");
    assert.match(output, /Session ended/, "and typing after the list must still reach the prompt");
  } finally {
    await provider.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

ptyCase("Alt+Enter holds the line and Esc throws the draft away", async () => {
  const provider = await stubProvider();
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "nastik-pty-"));
  const entry = path.join(path.dirname(new URL(import.meta.url).pathname), "..", "bin", "super-nastik.js");
  try {
    const output = await session(entry, dir, provider.url, [
      "the first line",  // typed, and not sent
      ALT_ENTER,         // held: it moves into the transcript and the prompt is numbered
      ESC,               // and the draft goes away rather than being sent
      "/exit\n",
    ]);
    assert.match(output, /the first line/, "the held line should be shown above the prompt");
    assert.match(output, /draft/, "the bar should say a draft is being held");
    assert.match(output, /1 line held/);
    assert.match(output, /Esc clears/, "the way out of the draft must be printed in full");
    assert.match(output, /Draft cleared/, "and Esc should be that way out");
    assert.match(output, /Session ended/, "Alt+Enter must not have sent the line");
  } finally {
    await provider.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

ptyCase("a pasted block is held behind a token instead of typed line by line", async () => {
  const provider = await stubProvider();
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "nastik-pty-"));
  const entry = path.join(path.dirname(new URL(import.meta.url).pathname), "..", "bin", "super-nastik.js");
  try {
    const output = await session(entry, dir, provider.url, [
      `${PASTE_IN}one\ntwo${PASTE_OUT}`, // one write, the way a terminal sends a paste
      CTRL_U,                            // clear the token off the line rather than sending it
      "/exit\n",
    ]);
    assert.match(output, /held as \[#1 pasted 2 lines\]/, "the paste should be named, not typed");
    assert.ok(output.split("[#1 pasted 2 lines]").length > 2, "and the token should be on the prompt as well");
    assert.doesNotMatch(output, /thinking/,
      "the newline inside the paste must not have sent the first row as a message");
    assert.match(output, /Session ended/);
  } finally {
    await provider.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

async function main() {
  if (process.platform === "win32" || !spawnSync("script", ["--version"]).stdout) {
    console.log("pty: skipped — this check needs `script` from util-linux.");
    return true;
  }
  const failures = [];
  for (const item of cases) {
    try { await item.fn(); console.log(`  ok    ${item.name}`); }
    catch (error) { failures.push(item.name); console.error(`  FAIL  ${item.name}\n        ${error.message}`); }
  }
  console.log(`\npty: ${cases.length - failures.length}/${cases.length} passed`);
  return failures.length === 0;
}

main().then((ok) => process.exit(ok ? 0 : 1));
