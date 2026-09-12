// Commands that outlive the call that started them. A dev server, a file watcher, a build
// that takes four minutes: each one is a child process the agent starts, walks away from,
// and comes back to read. Running those in the foreground is what makes an agent look stuck —
// the turn sits inside one tool call until a timeout it cannot learn anything from, and the
// output arrives all at once, after the moment it was useful.
//
// Everything here is written around three honesty rules, because a background process is the
// one thing an agent can lose track of:
//
//   1. A read moves a cursor. "Nothing new since you last looked" is an answer, and it is a
//      different answer from "no output at all".
//   2. Output is capped, and what the cap threw away is counted and said out loud. A silently
//      truncated log is worse than a short one, because the missing lines are invisible.
//   3. Nothing outlives the session. A server the agent started and the user never saw is the
//      worst possible leftover: it holds a port, it writes files, and nobody knows its name.
import { spawn, spawnSync } from "node:child_process";
import { StringDecoder } from "node:string_decoder";

// Eight at once is more than any real task needs and few enough that the list stays readable.
// The cap is on *running* processes: one that has finished costs nothing but its output.
export const MAX_RUNNING = 8;
export const KEEP_FINISHED = 8;
// The ring holds recent lines, not the whole log. A watcher left running for an hour would
// otherwise fill memory with output nobody will ever read.
export const MAX_LINES = 2000;
export const MAX_BYTES = 512 * 1024;
// What one read hands back. A model reading a build log wants the end of it, so a read that
// cannot fit everything keeps the newest lines and says how many it skipped.
export const READ_LINES = 200;
export const READ_CHARS = 8000;
// A wait is bounded, because a wait that never returns is the stall this module exists to
// avoid. Sixty seconds is long enough for a slow compiler and short enough to interrupt.
export const MAX_WAIT_MS = 60_000;
// How long a start waits before reporting, so a command that dies immediately is seen dying
// rather than reported as running.
export const SETTLE_MS = 600;
// Asked to stop, then made to stop. A watcher usually needs a moment to close its files.
export const GRACE_MS = 2000;

export function defaultShell() {
  if (process.platform === "win32") {
    // `/s` applies cmd's legacy outer-quote stripping. The command is already one
    // deliberate string and may contain a quoted Node path such as `C:\\Program Files`;
    // stripping its first and last quotes corrupts the inline script on Windows.
    return { file: process.env.ComSpec || "cmd.exe", prefix: ["/d", "/c"], label: "cmd.exe" };
  }
  const shell = process.env.SHELL || "/bin/sh";
  return { file: shell, prefix: ["-lc"], label: shell };
}

// Long output, trimmed in the middle rather than at the end: the first lines say what was
// being attempted and the last say how it went, and the gap is labelled with what it cost.
export function clamp(text, max) {
  const value = String(text ?? "");
  if (value.length <= max) return value;
  const head = value.slice(0, Math.floor(max * 0.6));
  const tail = value.slice(-Math.floor(max * 0.3));
  return `${head}\n\n[... ${value.length - head.length - tail.length} characters trimmed ...]\n\n${tail}`;
}

// A span of time as a person would say it. Under ten seconds it is worth a decimal, because
// the difference between "0.2s" and "9s" is the difference between a command that refused to
// start and one that did some work first.
export function sinceOf(from, to = Date.now()) {
  const ms = Math.max(0, Number(to) - Number(from));
  if (ms < 10_000) return `${(ms / 1000).toFixed(1)}s`;
  const seconds = Math.round(ms / 1000);
  if (seconds < 90) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  if (minutes < 60) return rest ? `${minutes}m ${rest}s` : `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ${minutes % 60}m`;
}

// The lines a process has produced lately, and an honest count of the ones it has not kept.
// Every line carries the number it was given, so a reader's cursor survives the dropping:
// asking for everything since line 40 when line 40 is gone answers with what is left *and*
// with how many are missing, rather than pretending the gap is not there.
function createRing({ maxLines = MAX_LINES, maxBytes = MAX_BYTES } = {}) {
  const held = [];
  let firstSeq = 1;
  let nextSeq = 1;
  let dropped = 0;
  let bytes = 0;
  return {
    get nextSeq() { return nextSeq; },
    get dropped() { return dropped; },
    get held() { return held.length; },
    push(text, err) {
      held.push({ seq: nextSeq, text, err: Boolean(err) });
      nextSeq += 1;
      bytes += text.length + 1;
      while (held.length > maxLines || (bytes > maxBytes && held.length > 1)) {
        const gone = held.shift();
        bytes -= gone.text.length + 1;
        dropped += 1;
        firstSeq = gone.seq + 1;
      }
      return held[held.length - 1];
    },
    from(cursor) {
      const want = Math.max(1, Math.floor(Number(cursor) || 1));
      return { lines: held.filter((one) => one.seq >= want), missed: Math.max(0, firstSeq - want) };
    },
  };
}

// ─── the registry ────────────────────────────────────────────────────────────────

const registry = new Map();
let counter = 0;
let guarding = false;

export const isAlive = (proc) => Boolean(proc) && proc.state === "running";
export const listBackground = () => [...registry.values()];
export const getBackground = (id) => registry.get(String(id ?? "").trim().toLowerCase()) || null;
export const runningBackground = () => listBackground().filter(isAlive);

// A finished process is kept so its output can still be read — a build that failed while the
// model was looking elsewhere is exactly what it needs — but not for ever. The oldest finished
// ones go first, and only they: a running process is never evicted from under its reader.
function evictFinished() {
  const finished = listBackground().filter((proc) => !isAlive(proc));
  for (const proc of finished.slice(0, Math.max(0, finished.length - KEEP_FINISHED))) registry.delete(proc.id);
}

// One chunk off a pipe, turned into whole lines. The decoder holds back a byte that is half of
// a character; the tail holds back a line that has no newline yet, so a progress bar or a
// prompt is not stored as a hundred fragments. A bare carriage return is treated as a line
// break, which is what a progress bar means by it.
function feed(proc, chunk, err) {
  const where = err ? "err" : "out";
  const text = proc.decode[where].write(chunk);
  proc.bytes += chunk.length;
  if (!text) return;
  proc.lastOutputAt = Date.now();
  const parts = `${proc.tail[where]}${text}`.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  proc.tail[where] = parts.pop();
  for (const part of parts) {
    proc.ring.push(part, err);
    if (err) proc.stderr += 1;
    wake(proc, "output", part);
  }
  if (proc.tail[where]) wake(proc, "output", proc.tail[where]);
}

// Whoever is waiting on this process, told why they can stop waiting. A waiter looking for
// particular text is only woken by text that contains it; one waiting for anything at all is
// woken by the first line either stream produces. Exit wakes everybody.
function wake(proc, why, text = "") {
  for (const waiter of [...proc.waiters]) {
    if (why === "exit") { proc.waiters.delete(waiter); waiter.resolve({ woke: "exit" }); continue; }
    if (waiter.exitOnly) continue;
    if (!waiter.until) { proc.waiters.delete(waiter); waiter.resolve({ woke: "output" }); continue; }
    if (String(text).toLowerCase().includes(waiter.until)) {
      proc.waiters.delete(waiter);
      waiter.resolve({ woke: "match", match: String(text).trim() });
    }
  }
}

// The end of a process, whatever caused it. The half-lines both streams were holding are
// flushed here, because the last thing a failing command prints is often the thing without a
// newline after it.
function finish(proc, code, signalName) {
  for (const where of ["out", "err"]) {
    const rest = proc.decode[where].end();
    const text = `${proc.tail[where]}${rest}`;
    proc.tail[where] = "";
    for (const part of text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n")) {
      if (part) proc.ring.push(part, where === "err");
    }
  }
  proc.endedAt = Date.now();
  proc.code = typeof code === "number" ? code : null;
  proc.signalName = signalName || "";
  proc.state = proc.stopping ? "stopped" : "exited";
  proc.child = null;
  wake(proc, "exit");
  if (!runningBackground().length) unguard();
}

// Start one, and do not report it as running until the operating system agrees that it is.
// A shell that could not be spawned at all is a failure to hand back, not a process to
// register: there would be nothing in it to read.
export async function startBackground(command, { cwd = process.cwd(), rel = "", env = null, shell = null, maxLines, maxBytes } = {}) {
  const line = String(command ?? "").trim();
  if (!line) return { ok: false, reason: "There is no command to start." };
  const running = runningBackground();
  if (running.length >= MAX_RUNNING) {
    return {
      ok: false,
      reason: `${MAX_RUNNING} background commands are already running (${running.map((one) => one.id).join(", ")}). Stop one before starting another.`,
    };
  }
  evictFinished();
  const shellUsed = shell || defaultShell();
  counter += 1;
  const id = `bg${counter}`;
  const proc = {
    id,
    command: line,
    cwd,
    rel: rel || cwd,
    shell: shellUsed.label,
    pid: 0,
    state: "starting",
    code: null,
    signalName: "",
    error: "",
    stopping: false,
    startedAt: Date.now(),
    endedAt: 0,
    lastOutputAt: 0,
    readAt: 0,
    cursor: 1,
    stderr: 0,
    bytes: 0,
    tail: { out: "", err: "" },
    decode: { out: new StringDecoder("utf8"), err: new StringDecoder("utf8") },
    ring: createRing({ maxLines, maxBytes }),
    waiters: new Set(),
    child: null,
  };

  let child;
  try {
    const cmdLine = process.platform === "win32" && shellUsed.label === "cmd.exe" ? `"${line}"` : line;
    child = spawn(shellUsed.file, [...shellUsed.prefix, cmdLine], {
      cwd,
      // Deliberately not CI=1, which the foreground path does set: CI tells a watcher to run
      // once and exit, and a watcher that exits is not what was asked for here.
      env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0", GIT_PAGER: "cat", PAGER: "cat", ...(env || {}) },
      windowsVerbatimArguments: process.platform === "win32",
      // No stdin at all. A background command that stops to ask a question would otherwise be
      // reading the same keyboard the user is typing their next message at; an immediate end
      // of input makes it fail loudly instead, which is the answer the model can act on.
      stdio: ["ignore", "pipe", "pipe"],
      // Its own process group, so stopping it stops everything it started: `npm run dev` is a
      // shell that spawns node, and killing the shell alone leaves the server holding the
      // port. On Windows detaching would open a console window of its own, so the tree is
      // taken down with taskkill instead.
      detached: process.platform !== "win32",
      windowsHide: true,
    });
  } catch (error) {
    return { ok: false, reason: `${shellUsed.label} could not start: ${error.message}` };
  }

  child.on("error", (error) => { if (!proc.error) proc.error = error.message; });
  child.stdout?.on("data", (chunk) => feed(proc, chunk, false));
  child.stderr?.on("data", (chunk) => feed(proc, chunk, true));
  const began = await new Promise((resolve) => {
    child.once("spawn", () => resolve({ ok: true }));
    child.once("error", (error) => resolve({ ok: false, reason: `${shellUsed.label} could not start: ${error.message}` }));
  });
  if (!began.ok) return { ok: false, reason: began.reason };

  proc.child = child;
  proc.pid = child.pid || 0;
  proc.state = "running";
  child.on("close", (code, signalName) => finish(proc, code, signalName));
  registry.set(id, proc);
  guard();
  return { ok: true, id, proc };
}

// ─── waiting, reading, stopping ──────────────────────────────────────────────────

// Text this process has produced that the reader has not seen yet, including the line it is
// still in the middle of writing. Searching only the unread part is the point: "wait until it
// says listening" is a question about what happens next, not about a line that scrolled by
// before the last read.
function findText(proc, wanted) {
  for (const line of proc.ring.from(proc.cursor).lines) {
    if (line.text.toLowerCase().includes(wanted)) return line.text.trim();
  }
  for (const where of ["out", "err"]) {
    if (proc.tail[where].toLowerCase().includes(wanted)) return proc.tail[where].trim();
  }
  return "";
}

// Wait for something to happen, for a bounded time. This is the call that replaces a model
// sleeping in a shell command and guessing how long a server takes to bind a port: it comes
// back the moment the thing happens, and it says which of `match`, `output`, `exit`, `timeout`,
// `now` or `interrupted` woke it. Three questions, one call: `until` is "tell me when it says
// this", `exit` is "tell me when it finishes" and neither is "tell me when it says anything".
// `exit` overrides `until`, because a process that has ended will never say the word.
export function waitFor(proc, { ms = 0, until = "", exit = false, signal = null } = {}) {
  const wanted = exit ? "" : String(until ?? "").trim().toLowerCase();
  const wait = Math.max(0, Math.min(Math.floor(Number(ms) || 0), MAX_WAIT_MS));
  if (!exit) {
    if (wanted) {
      const found = findText(proc, wanted);
      if (found) return Promise.resolve({ woke: "match", match: found });
    } else if (proc.ring.nextSeq > proc.cursor) {
      return Promise.resolve({ woke: "output" });
    }
  }
  if (!isAlive(proc)) return Promise.resolve({ woke: "exit" });
  if (!wait) return Promise.resolve({ woke: wanted || exit ? "timeout" : "now" });
  return new Promise((resolve) => {
    const waiter = { until: wanted, exitOnly: Boolean(exit), resolve: null };
    const timer = setTimeout(() => {
      proc.waiters.delete(waiter);
      signal?.removeEventListener?.("abort", abort);
      resolve({ woke: "timeout" });
    }, wait);
    function abort() {
      clearTimeout(timer);
      proc.waiters.delete(waiter);
      resolve({ woke: "interrupted" });
    }
    waiter.resolve = (value) => {
      clearTimeout(timer);
      signal?.removeEventListener?.("abort", abort);
      resolve(value);
    };
    proc.waiters.add(waiter);
    // A fast process can exit or emit the requested text between the checks above
    // and registering the waiter. Re-check after registration so it cannot create
    // a false timeout.
    if (!isAlive(proc)) {
      proc.waiters.delete(waiter);
      waiter.resolve({ woke: "exit" });
    } else if (!exit && (findText(proc, wanted) || (!wanted && proc.ring.nextSeq > proc.cursor))) {
      const match = wanted ? findText(proc, wanted) : "";
      proc.waiters.delete(waiter);
      waiter.resolve({ woke: wanted ? "match" : "output", ...(match ? { match } : {}) });
    }
    if (signal?.aborted) abort();
    else signal?.addEventListener?.("abort", abort, { once: true });
  });
}

// What has arrived since the last read. Four separate numbers, because they mean four
// different things and collapsing them would hide the one that matters: `held` is what came
// back, `skipped` is what this read left out to stay inside its limit, `missed` is what the
// ring had already dropped before the cursor reached it, and `unfinished` is a line the
// process has started and not ended.
export function readBackground(proc, { all = false, limit = READ_LINES, chars = READ_CHARS, advance = true } = {}) {
  const rows = Math.max(1, Math.floor(Number(limit) || READ_LINES));
  const found = proc.ring.from(all ? 1 : proc.cursor);
  const shown = found.lines.slice(-rows);
  const unfinished = [proc.tail.out, proc.tail.err].filter(Boolean).join("\n");
  if (advance) {
    proc.cursor = proc.ring.nextSeq;
    proc.readAt = Date.now();
  }
  return {
    id: proc.id,
    all: Boolean(all),
    waiting: found.lines.length,
    held: shown.length,
    skipped: found.lines.length - shown.length,
    missed: all ? proc.ring.dropped : found.missed,
    stderr: shown.filter((one) => one.err).length,
    text: clamp(shown.map((one) => one.text).join("\n"), Math.max(200, Math.floor(Number(chars) || READ_CHARS))),
    unfinished,
    lines: proc.ring.nextSeq - 1,
  };
}

// Ask, then insist. The signal goes to the whole group so the shell's children go with it;
// a process still alive after the grace period is killed outright, and a process that survives
// even that is reported as still running rather than assumed dead.
function killTree(proc, signal) {
  const child = proc.child;
  if (!child?.pid) return false;
  if (process.platform === "win32") {
    try {
      spawnSync("taskkill", ["/pid", String(child.pid), "/t", "/f"], { windowsHide: true, stdio: "ignore" });
      return true;
    } catch { /* fall through to the direct kill */ }
  } else {
    try {
      process.kill(-child.pid, signal);
      return true;
    } catch { /* the group is gone, or was never made; try the child alone */ }
  }
  try {
    child.kill(signal);
    return true;
  } catch {
    return false;
  }
}

const gone = (proc) => new Promise((resolve) => { proc.waiters.add({ until: "", exitOnly: true, resolve }); });

function within(promise, ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), Math.max(1, ms));
    promise.then(() => { clearTimeout(timer); resolve(true); });
  });
}

export async function stopBackground(proc, { graceMs = GRACE_MS } = {}) {
  if (!proc) return { ok: false, reason: "There is no background command by that name." };
  if (!isAlive(proc)) {
    return { ok: true, id: proc.id, already: true, state: proc.state, code: proc.code };
  }
  proc.stopping = true;
  const ended = gone(proc);
  killTree(proc, "SIGTERM");
  let quick = await within(ended, graceMs);
  let forced = false;
  if (!quick) {
    forced = true;
    killTree(proc, "SIGKILL");
    quick = await within(ended, 2000);
  }
  return { ok: !isAlive(proc), id: proc.id, forced, stubborn: !quick, state: proc.state, code: proc.code, ms: proc.endedAt ? proc.endedAt - proc.startedAt : 0 };
}

// Every one of them, on the way out. Stopped at the same time rather than one after another,
// because a session should not take eight grace periods to end.
export async function stopAllBackground({ graceMs = 700 } = {}) {
  const alive = runningBackground();
  if (!alive.length) return { stopped: 0, ids: [], left: [] };
  const results = await Promise.all(alive.map((proc) => stopBackground(proc, { graceMs })));
  return {
    stopped: results.filter((one) => one.ok).length,
    ids: alive.map((one) => one.id),
    left: results.filter((one) => !one.ok).map((one) => one.id),
  };
}

// ─── nothing outlives the session ────────────────────────────────────────────────

// The last resort, for the ways a process ends that no code of ours is waiting for. An `exit`
// handler may only do synchronous work, so this sends the signal and does not wait to see it
// land — which is why it sends the one that cannot be ignored.
//
// The signal handlers are installed only while something is actually running, and removed the
// moment the last process ends. That matters: a listener on SIGINT stops Node from ending the
// process by default, so a session that never started a background command must not have one.
// Each handler kills the children, takes itself off, and raises the same signal again, which
// then ends the process exactly as it would have before any of this existed.
function onExit() {
  for (const proc of runningBackground()) killTree(proc, "SIGKILL");
}

function onSignal(signal) {
  onExit();
  unguard();
  try {
    process.kill(process.pid, signal);
  } catch {
    process.exit(signal === "SIGINT" ? 130 : 143);
  }
}

const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"];

function guard() {
  if (guarding) return;
  guarding = true;
  process.on("exit", onExit);
  for (const signal of SIGNALS) process.on(signal, onSignal);
}

function unguard() {
  if (!guarding) return;
  guarding = false;
  process.off("exit", onExit);
  for (const signal of SIGNALS) process.off(signal, onSignal);
}

export const guardingBackground = () => guarding;

// For the tests, and for a session that is starting over: everything killed at once, with no
// grace period, and the numbering back to where it began.
export function resetBackground() {
  for (const proc of runningBackground()) {
    proc.stopping = true;
    killTree(proc, "SIGKILL");
  }
  registry.clear();
  counter = 0;
  unguard();
}

// ─── saying what happened ────────────────────────────────────────────────────────

export function stateOf(proc, at = Date.now()) {
  if (!proc) return "gone";
  if (proc.state === "running") return `running for ${sinceOf(proc.startedAt, at)}`;
  if (proc.state === "starting") return "starting";
  const how = proc.code === null ? `ended on ${proc.signalName || "a signal"}` : `exit ${proc.code}`;
  const verb = proc.state === "stopped" ? "stopped" : how;
  return `${verb} after ${sinceOf(proc.startedAt, proc.endedAt || at)}`;
}

export function headerOf(proc, at = Date.now()) {
  const where = proc.state === "running" && proc.pid ? `, pid ${proc.pid}` : "";
  return `${proc.id}  $ ${proc.command}\n[${stateOf(proc, at)}${where}, cwd ${proc.rel}]`;
}

export function formatList(rows = listBackground(), { at = Date.now() } = {}) {
  if (!rows.length) return "No background commands have been started in this session.";
  const lines = [`${rows.length} background ${rows.length === 1 ? "command" : "commands"}.`];
  const state = rows.map((proc) => stateOf(proc, at));
  const width = Math.max(...state.map((one) => one.length));
  rows.forEach((proc, index) => {
    const unread = proc.ring.nextSeq - proc.cursor;
    const seen = proc.ring.nextSeq - 1;
    const output = seen
      ? `${unread} unread of ${seen} ${seen === 1 ? "line" : "lines"}`
      : "no output yet";
    const quiet = proc.lastOutputAt ? `, last ${sinceOf(proc.lastOutputAt, at)} ago` : "";
    lines.push(`  ${proc.id}  ${state[index].padEnd(width)}  ${output}${quiet}`);
    lines.push(`       $ ${proc.command}`);
  });
  return lines.join("\n");
}

// A read, written out. The counts come before the output because they are the part a model
// skips otherwise, and the part that says whether what follows is the whole story.
export function formatRead(read, proc, { at = Date.now(), note = "" } = {}) {
  const rows = [headerOf(proc, at)];
  if (note) rows.push(note);
  const notes = [];
  if (read.missed) notes.push(`${read.missed} earlier ${read.missed === 1 ? "line was" : "lines were"} dropped to keep memory bounded`);
  if (read.skipped) notes.push(`${read.skipped} older ${read.skipped === 1 ? "line is" : "lines are"} not shown here, only the newest ${read.held}`);
  if (read.stderr) notes.push(`${read.stderr} of these came on stderr`);
  if (!read.held && !read.unfinished) {
    const seen = read.lines;
    rows.push(read.all || !seen
      ? `No output at all${proc.state === "running" ? " yet" : ""}.`
      : `Nothing new since the last read. ${seen} ${seen === 1 ? "line" : "lines"} in all${proc.lastOutputAt ? `, the last of them ${sinceOf(proc.lastOutputAt, at)} ago` : ""}.`);
  } else {
    if (read.held) {
      rows.push(`${read.held} ${read.held === 1 ? "line" : "lines"}${read.all ? "" : " new"}, of ${read.lines} in all.${notes.length ? ` ${notes.join("; ")}.` : ""}`);
      if (read.text) rows.push(read.text);
    } else {
      rows.push(`Nothing new has finished a line yet${read.lines ? `, of ${read.lines} so far` : ""}.`);
    }
    if (read.unfinished) rows.push(`${read.unfinished}   [this line has no newline yet, so it will appear again once it ends]`);
  }
  if (proc.state === "running") rows.push(`Still running. Read it again for more, or stop it with stop_command ${proc.id}.`);
  return rows.join("\n");
}

export default {
  startBackground, readBackground, stopBackground, stopAllBackground, waitFor, resetBackground,
  listBackground, runningBackground, getBackground, isAlive, guardingBackground,
  formatList, formatRead, headerOf, stateOf, sinceOf, defaultShell, clamp,
  MAX_RUNNING, KEEP_FINISHED, MAX_LINES, MAX_BYTES, READ_LINES, READ_CHARS, MAX_WAIT_MS, SETTLE_MS, GRACE_MS,
};
