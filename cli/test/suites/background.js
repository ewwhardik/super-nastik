// Commands that outlive the call that started them. Everything here is about the three things
// a background command can lie about: that you have seen all of its output, that it stopped
// when you asked it to, and that it is still there at all. The fixtures are short node
// programs rather than real servers, written with double quotes outside and single quotes
// inside so the same line survives both /bin/sh and cmd.exe.
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  startBackground, readBackground, stopBackground, stopAllBackground, waitFor, resetBackground,
  listBackground, runningBackground, getBackground, isAlive, guardingBackground,
  formatList, formatRead, headerOf, stateOf, defaultShell, clamp,
  MAX_RUNNING, READ_LINES,
} from "../../src/background.js";
import { getTool } from "../../src/tools/index.js";

const NODE = process.execPath.includes(" ") ? `"${process.execPath}"` : process.execPath;
const forever = `${NODE} -e "setInterval(() => {}, 400)"`;
const says = (text) => `${NODE} -e "console.log('${text}'); setInterval(() => {}, 400)"`;
const counts = (n) => `${NODE} -e "for (let i = 1; i <= ${n}; i += 1) console.log('line ' + i)"`;

export default function register(test, { assert, createWorkspace }) {
  // Every case tidies up after itself: a process left running would hold a signal handler,
  // and a registry left populated would make the next case's ids and counts wrong.
  const done = async () => { await stopAllBackground({ graceMs: 200 }); resetBackground(); };
  const start = async (command, options = {}) => {
    const result = await startBackground(command, { cwd: process.cwd(), rel: "fixture", ...options });
    assert.equal(result.ok, true, result.reason || "the fixture should have started");
    return result.proc;
  };

  // A folder for the tools to work in, and a context of the shape agent.js hands them.
  const project = async ({ approve = async () => "once" } = {}) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "nastik-bg-"));
    await fs.writeFile(path.join(dir, "package.json"), '{ "name": "bg-fixture", "type": "module" }\n', "utf8");
    const ws = await createWorkspace([dir], { stateDir: path.join(dir, ".super-nastik") });
    const asked = [];
    const ctx = { ws, config: {}, signal: null, approve: async (request) => { asked.push(request); return approve(request); } };
    return {
      dir, ws, ctx, asked,
      clean: async () => { await done(); await fs.rm(dir, { recursive: true, force: true }); },
    };
  };

  test("a read moves the cursor, so nothing new is a different answer from no output", async () => {
    const proc = await start(says("hello"));
    await waitFor(proc, { ms: 3000, until: "hello" });
    const first = readBackground(proc);
    assert.equal(first.held, 1);
    assert.equal(first.text, "hello");
    const second = readBackground(proc);
    assert.equal(second.held, 0);
    assert.equal(second.lines, 1, "the line is still counted, it has simply been seen");
    assert.match(formatRead(second, proc), /Nothing new since the last read\. 1 line in all/);
    const everything = readBackground(proc, { all: true });
    assert.equal(everything.held, 1, "all ignores the cursor rather than resetting it");
    await done();
  });

  test("output that overflows the ring is counted out loud, not quietly lost", async () => {
    const proc = await start(counts(50), { maxLines: 10 });
    await waitFor(proc, { ms: 4000, exit: true });
    const read = readBackground(proc, { limit: 4 });
    assert.equal(read.lines, 50, "every line it produced is counted");
    assert.equal(read.waiting, 10, "only ten are still held");
    assert.equal(read.held, 4, "this read asked for four");
    assert.equal(read.skipped, 6, "the six it left out are named as left out");
    assert.equal(read.missed, 40, "the forty the ring dropped are named as dropped");
    assert.equal(read.text.split("\n")[0], "line 47", "the newest are the ones kept");
    const report = formatRead(read, proc);
    assert.match(report, /40 earlier lines were dropped to keep memory bounded/);
    assert.match(report, /6 older lines are not shown here, only the newest 4/);
    await done();
  });

  test("a line with no newline yet is shown as unfinished, and is not shown twice", async () => {
    const proc = await start(`${NODE} -e "process.stdout.write('progress 40%'); setTimeout(() => console.log(' done'), 150); setInterval(() => {}, 400)"`);
    await waitFor(proc, { ms: 3000, until: "progress" });
    const early = readBackground(proc);
    assert.equal(early.held, 0, "nothing has finished a line yet");
    assert.equal(early.unfinished, "progress 40%");
    assert.match(formatRead(early, proc), /this line has no newline yet, so it will appear again once it ends/);
    await waitFor(proc, { ms: 3000, until: "done" });
    const later = readBackground(proc);
    assert.equal(later.held, 1, "once it ends it arrives as one whole line");
    assert.equal(later.text, "progress 40% done");
    assert.equal(later.unfinished, "");
    await done();
  });

  test("waiting says which of the six things woke it", async () => {
    const proc = await start(says("listening on 3000"));
    const matched = await waitFor(proc, { ms: 3000, until: "LISTENING ON" });
    assert.equal(matched.woke, "match", "the search is case-insensitive");
    assert.equal(matched.match, "listening on 3000");
    readBackground(proc);

    const late = await waitFor(proc, { ms: 120, until: "never printed" });
    assert.equal(late.woke, "timeout");
    assert.equal(proc.waiters.size, 0, "a timed-out waiter does not stay registered");

    assert.equal((await waitFor(proc, { ms: 0 })).woke, "now", "no wait asked for, nothing waiting");
    assert.equal((await waitFor(proc, { ms: 0, exit: true })).woke, "timeout", "it has not finished");

    const controller = new AbortController();
    setTimeout(() => controller.abort(), 40);
    const stopped = await waitFor(proc, { ms: 4000, exit: true, signal: controller.signal });
    assert.equal(stopped.woke, "interrupted");
    assert.equal(proc.waiters.size, 0, "an interrupted waiter does not stay registered");
    assert.equal(isAlive(proc), true, "interrupting the wait does not touch the process");
    await done();
  });

  test("output already waiting wakes a reader at once, and an ended process wakes it too", async () => {
    const proc = await start(counts(3));
    await waitFor(proc, { ms: 4000, exit: true });
    assert.equal((await waitFor(proc, { ms: 0 })).woke, "output", "three unread lines are waiting");
    readBackground(proc);
    assert.equal((await waitFor(proc, { ms: 4000, until: "line 1" })).woke, "exit",
      "text that has already been read will not come round again, and it cannot say it now");
    assert.equal((await waitFor(proc, { ms: 4000, exit: true })).woke, "exit");
    await done();
  });

  test("stopping takes what the command started, not only the shell", async () => {
    // The whole point of a process group: `npm run dev` is a shell that spawns node, and
    // killing the shell alone leaves the server holding the port.
    const child = `${NODE} -e "console.log(process.pid); setInterval(() => {}, 400)"`;
    const proc = await start(`${NODE} -e "require('child_process').spawn(process.argv[0], ['-e', 'console.log(process.pid); setInterval(() => {}, 400)'], { stdio: ['ignore', 'inherit', 'inherit'] }); setInterval(() => {}, 400)"`);
    await waitFor(proc, { ms: 4000 });
    await waitFor(proc, { ms: 300 });
    const grandchild = Number(readBackground(proc).text.trim());
    assert.ok(grandchild > 0, `the fixture should have printed a pid, got ${JSON.stringify(child)}`);
    const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
    assert.equal(alive(grandchild), true, "the grandchild is running before the stop");
    const result = await stopBackground(proc);
    assert.equal(result.ok, true);
    assert.equal(result.stubborn, false);
    await new Promise((resolve) => setTimeout(resolve, 250));
    assert.equal(alive(grandchild), false, "the grandchild went with the group");
    await done();
  });

  test("a process that ignores being asked is killed, and the report says which happened", async () => {
    if (process.platform === "win32") return; // Windows has no ignorable SIGTERM to test with
    const deaf = `${NODE} -e "process.on('SIGTERM', () => {}); console.log('deaf'); setInterval(() => {}, 400)"`;
    const proc = await start(deaf);
    await waitFor(proc, { ms: 4000, until: "deaf" });
    const result = await stopBackground(proc, { graceMs: 250 });
    assert.equal(result.ok, true);
    assert.equal(result.forced, true, "it took a kill, and the report says so");
    assert.equal(result.stubborn, false);
    assert.equal(proc.state, "stopped");

    const polite = await start(says("well behaved"));
    await waitFor(polite, { ms: 4000, until: "behaved" });
    const gentle = await stopBackground(polite);
    assert.equal(gentle.forced, false, "one that goes when asked is not reported as killed");
    await done();
  });

  test("output stays readable after the command has been stopped", async () => {
    const proc = await start(says("started up"));
    await waitFor(proc, { ms: 4000, until: "started up" });
    await stopBackground(proc);
    const read = readBackground(proc);
    assert.equal(read.held, 1);
    assert.equal(read.text, "started up");
    assert.match(formatRead(read, proc), /^bg\d+ {2}\$ /);
    assert.match(stateOf(proc), /^stopped after /);
    assert.equal(headerOf(proc).includes("pid"), false, "a finished process has no pid worth printing");
    await done();
  });

  test("the cap on running commands refuses by name rather than starting a ninth", async () => {
    for (let n = 0; n < MAX_RUNNING; n += 1) await start(forever);
    const refused = await startBackground(forever, { cwd: process.cwd() });
    assert.equal(refused.ok, false);
    assert.match(refused.reason, new RegExp(`^${MAX_RUNNING} background commands are already running \\(bg1, bg2`));
    assert.match(refused.reason, /Stop one before starting another\./);
    assert.equal(runningBackground().length, MAX_RUNNING);
    const swept = await stopAllBackground({ graceMs: 300 });
    assert.equal(swept.stopped, MAX_RUNNING);
    assert.deepEqual(swept.left, []);
    assert.equal(runningBackground().length, 0);
    assert.equal(listBackground().length, MAX_RUNNING, "stopping them does not forget them");
    await done();
  });

  test("a signal handler exists only while something is running", async () => {
    assert.equal(guardingBackground(), false, "a session that started nothing installs nothing");
    const proc = await start(forever);
    assert.equal(guardingBackground(), true);
    await stopBackground(proc);
    assert.equal(guardingBackground(), false, "the last one ending takes the handler with it");
    await done();
  });

  test("an empty command and a command that cannot start are refused, not registered", async () => {
    const empty = await startBackground("   ", { cwd: process.cwd() });
    assert.equal(empty.ok, false);
    assert.match(empty.reason, /There is no command to start\./);
    const nowhere = await startBackground(forever, { cwd: `${process.cwd()}/no-such-folder-here` });
    assert.equal(nowhere.ok, false, "a working folder that does not exist is a failure to hand back");
    assert.match(nowhere.reason, /could not start/);
    assert.equal(listBackground().length, 0, "neither left anything in the list");
    await done();
  });

  test("the list is honest about an empty session and counts one command in the singular", async () => {
    assert.equal(formatList([]), "No background commands have been started in this session.");
    const proc = await start(says("only me"));
    await waitFor(proc, { ms: 4000, until: "only me" });
    const one = formatList(listBackground());
    assert.match(one, /^1 background command\.$/m);
    assert.match(one, /running for \d/);
    assert.match(one, /1 unread of 1 line/);
    readBackground(proc);
    assert.match(formatList(listBackground()), /0 unread of 1 line/);
    await done();
  });

  test("start_command screens the command and asks before starting anything", async () => {
    const blocked = await project();
    const stopped = await getTool("start_command").run({ command: "rm -rf /" }, blocked.ctx);
    assert.equal(stopped.ok, false);
    assert.equal(stopped.summary, "blocked");
    assert.match(stopped.output, /recursive delete of the filesystem root/);
    assert.equal(blocked.asked.length, 0, "a blocked command is never put to the user");
    assert.equal(listBackground().length, 0);
    await blocked.clean();

    const refused = await project({ approve: async () => "deny" });
    const denied = await getTool("start_command").run({ command: forever, why: "watch the build" }, refused.ctx);
    assert.equal(denied.ok, false);
    assert.equal(denied.summary, "denied");
    assert.match(denied.output, /Do not retry it/);
    assert.equal(listBackground().length, 0, "a denied command is not started");
    assert.equal(refused.asked[0].kind, "exec", "the same gate as a foreground command");
    assert.equal(refused.asked[0].key, "exec", "and the same key, so allowing one does not mean allowing more");
    assert.match(refused.asked[0].title, /^Start in the background: /);
    assert.match(refused.asked[0].detail, /\(in the background\)/);
    assert.match(refused.asked[0].detail, /reason: watch the build/);
    await refused.clean();
  });

  test("start_command waits for the line that says it is ready, then reports it", async () => {
    const fixture = await project();
    const late = `${NODE} -e "setTimeout(() => console.log('listening on 4321'), 150); setInterval(() => {}, 400)"`;
    const result = await getTool("start_command").run({ command: late, until: "listening on" }, fixture.ctx);
    assert.equal(result.ok, true);
    assert.equal(result.data.woke, "match");
    assert.equal(result.data.state, "running");
    assert.match(result.summary, /^bg1 running for /);
    assert.match(result.output, /It printed "listening on 4321", so the wait ended there\./);
    assert.match(result.output, /listening on 4321/);
    assert.match(result.output, /Still running\. Read it again for more, or stop it with stop_command bg1\./);
    await fixture.clean();
  });

  test("start_command that is told to wait for what never comes says so and hands back what it has", async () => {
    const fixture = await project();
    const result = await getTool("start_command").run(
      { command: says("this is all it says"), until: "ready to serve", wait_ms: 250 }, fixture.ctx);
    assert.equal(result.ok, true, "the command started; only the wait came to nothing");
    assert.equal(result.data.woke, "timeout");
    assert.match(result.output, /It had not printed "ready to serve" after 250ms of waiting/);
    assert.match(result.output, /this is all it says/);
    await fixture.clean();
  });

  test("read_output needs an id only when there is a choice to make", async () => {
    const fixture = await project();
    await getTool("start_command").run({ command: says("first one") }, fixture.ctx);
    const alone = await getTool("read_output").run({}, fixture.ctx);
    assert.equal(alone.ok, true);
    assert.equal(alone.data.id, "bg1", "one command needs no naming");
    assert.match(alone.output, /first one/);

    await getTool("start_command").run({ command: says("second one") }, fixture.ctx);
    const ambiguous = await getTool("read_output").run({}, fixture.ctx);
    assert.equal(ambiguous.ok, false, "two of them is a question, not a guess");
    assert.match(ambiguous.output, /Name which one with id: bg1 \(\$ /);
    assert.match(ambiguous.output, /bg2 \(\$ /);

    const wrong = await getTool("read_output").run({ id: "bg9" }, fixture.ctx);
    assert.equal(wrong.ok, false);
    assert.match(wrong.output, /There is no background command called bg9\. This session has bg1, bg2\./);

    const named = await getTool("read_output").run({ id: "bg2" }, fixture.ctx);
    assert.equal(named.ok, true);
    assert.match(named.output, /second one/);
    assert.equal(named.output.includes("first one"), false, "each command has a cursor of its own");
    await fixture.clean();
  });

  test("read_output can wait for the command to finish rather than reading an empty result", async () => {
    const fixture = await project();
    const slow = `${NODE} -e "setTimeout(() => { console.log('build finished'); process.exit(2); }, 200)"`;
    await getTool("start_command").run({ command: slow, wait_ms: 0 }, fixture.ctx);
    const result = await getTool("read_output").run({ wait_for_exit: true, wait_ms: 5000 }, fixture.ctx);
    assert.equal(result.ok, true);
    assert.equal(result.data.woke, "exit");
    assert.equal(result.data.state, "exited");
    assert.equal(result.data.code, 2, "a failing exit code is carried, not hidden behind a successful read");
    assert.match(result.output, /exit 2 after /);
    assert.match(result.output, /build finished/);
    assert.match(result.output, /It has finished, so there is nothing more to wait for\./);
    assert.equal(result.output.includes("Still running"), false);
    await fixture.clean();
  });

  test("read_output holds a cursor per command, and all ignores it", async () => {
    const fixture = await project();
    // Printed after a moment, so start_command's own first read cannot have taken these
    // lines already: what start_command shows, read_output does not show again.
    const later = `${NODE} -e "setTimeout(() => { for (let i = 1; i <= 4; i += 1) console.log('line ' + i); }, 150)"`;
    const started = await getTool("start_command").run({ command: later, wait_ms: 0 }, fixture.ctx);
    assert.equal(started.data.lines, 0, "nothing had been printed when it returned");
    const first = await getTool("read_output").run({ wait_for_exit: true, wait_ms: 5000 }, fixture.ctx);
    assert.equal(first.data.held, 4);
    const second = await getTool("read_output").run({}, fixture.ctx);
    assert.equal(second.data.held, 0);
    assert.match(second.output, /Nothing new since the last read\. 4 lines in all/);
    const everything = await getTool("read_output").run({ all: true }, fixture.ctx);
    assert.equal(everything.data.held, 4);
    assert.match(everything.output, /4 lines, of 4 in all\./, "reading it all is not reading it new");
    await fixture.clean();
  });

  test("stop_command names what it did and says what is still unread", async () => {
    const fixture = await project();
    await getTool("start_command").run({ command: says("up and running"), until: "running" }, fixture.ctx);
    const started = await getTool("start_command").run({ command: says("also up"), wait_ms: 0 }, fixture.ctx);
    assert.equal(started.data.id, "bg2");

    const one = await getTool("stop_command").run({ id: "bg1" }, fixture.ctx);
    assert.equal(one.ok, true);
    assert.equal(one.summary, "stopped");
    assert.equal(one.data.id, "bg1");
    assert.match(one.output, /bg1 stopped in \d+ms/);
    assert.equal(one.output.includes("still unread"), false, "bg1 had been read when it started");
    assert.equal(fixture.asked.length, 2, "stopping asks nobody: the start was already approved");

    const missing = await getTool("stop_command").run({ id: "bg1" }, fixture.ctx);
    assert.equal(missing.ok, true, "stopping what is already stopped is not an error to report");
    assert.match(missing.output, /bg1 was not running: it had already been stopped\./);

    const gone = await getTool("stop_command").run({ id: "bg7" }, fixture.ctx);
    assert.equal(gone.ok, false);
    assert.match(gone.output, /There is no background command called bg7\. This session has bg1, bg2\./);

    const rest = await getTool("stop_command").run({ all: true }, fixture.ctx);
    assert.equal(rest.ok, true);
    assert.equal(rest.summary, "stopped 1 of 1");
    assert.match(rest.output, /^bg2 {2}stopped/m);
    const nothing = await getTool("stop_command").run({ all: true }, fixture.ctx);
    assert.match(nothing.output, /Nothing is running in the background\./);
    await fixture.clean();
  });

  test("stop_command on the only running command needs no id, and mentions unread output", async () => {
    const fixture = await project();
    await getTool("start_command").run({ command: says("noise nobody read"), wait_ms: 0 }, fixture.ctx);
    await getTool("read_output").run({ until: "noise", wait_ms: 4000 }, fixture.ctx);
    await getTool("start_command").run({ command: says("more noise"), wait_ms: 0 }, fixture.ctx);
    await new Promise((resolve) => setTimeout(resolve, 200));
    const result = await getTool("stop_command").run({}, fixture.ctx);
    assert.equal(result.ok, false, "two are running, so which one is a question");
    assert.match(result.output, /Name which one with id: bg1/);
    await getTool("stop_command").run({ id: "bg1" }, fixture.ctx);
    const last = await getTool("stop_command").run({}, fixture.ctx);
    assert.equal(last.ok, true, "one left running needs no naming");
    assert.equal(last.data.id, "bg2");
    assert.match(last.output, /1 line is still unread; read_output will show them\./);
    await fixture.clean();
  });

  test("list_commands counts what is running against what was started", async () => {
    const fixture = await project();
    const empty = await getTool("list_commands").run({}, fixture.ctx);
    assert.equal(empty.summary, "none");
    assert.match(empty.output, /No background commands have been started in this session\./);
    await getTool("start_command").run({ command: says("one"), wait_ms: 0 }, fixture.ctx);
    await getTool("start_command").run({ command: says("two"), wait_ms: 0 }, fixture.ctx);
    await getTool("stop_command").run({ id: "bg1" }, fixture.ctx);
    const listed = await getTool("list_commands").run({}, fixture.ctx);
    assert.equal(listed.summary, "1 running of 2");
    assert.deepEqual(listed.data.ids, ["bg1", "bg2"]);
    assert.match(listed.output, /^2 background commands\.$/m);
    assert.match(listed.output, /stopped after /);
    assert.match(listed.output, /running for /);
    await fixture.clean();
  });

  test("a working folder that is not a folder is refused before anything is started", async () => {
    const fixture = await project();
    await fs.writeFile(path.join(fixture.dir, "notes.txt"), "text\n", "utf8");
    const result = await getTool("start_command").run({ command: forever, cwd: "notes.txt" }, fixture.ctx);
    assert.equal(result.ok, false);
    assert.match(result.output, /notes\.txt is not a folder\./);
    assert.equal(fixture.asked.length, 0);
    assert.equal(listBackground().length, 0);

    const outside = await getTool("start_command").run({ command: forever, cwd: "../elsewhere" }, fixture.ctx);
    assert.equal(outside.ok, false);
    assert.equal(outside.summary, "blocked");
    assert.equal(listBackground().length, 0);
    await fixture.clean();
  });

  test("the shell and the output clamp are the ones the foreground path uses", async () => {
    const shell = defaultShell();
    assert.ok(shell.file && Array.isArray(shell.prefix) && shell.label, "one shell choice, shared");
    assert.equal(clamp("abcdef", 10), "abcdef");
    const trimmed = clamp("x".repeat(500), 100);
    assert.ok(trimmed.length < 500);
    assert.match(trimmed, /characters trimmed/);
    assert.equal(READ_LINES > 0, true);
  });
}
