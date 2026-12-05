// Shell tool: the agent may run commands, but every one passes a denylist and an approval gate.
import { spawn } from "node:child_process";
import os from "node:os";
import {
  defaultShell,
  clamp,
  startBackground,
  readBackground,
  stopBackground,
  waitFor,
  listBackground,
  runningBackground,
  getBackground,
  formatList,
  formatRead,
  headerOf,
  stateOf,
  MAX_WAIT_MS,
  READ_LINES,
  SETTLE_MS,
} from "../background.js";

// Patterns that are never allowed, regardless of permission mode.
export const DENY_RULES = [
  { test: /\brm\s+(-[a-zA-Z]*\s+)*-[a-zA-Z]*[rf][a-zA-Z]*\s+\/(?:\s|$)/, why: "recursive delete of the filesystem root" },
  { test: /\brm\s+(-[a-zA-Z]*\s+)*-[a-zA-Z]*[rf]/, why: "recursive or forced delete" },
  { test: /\b(rmdir|rd)\s+\/s\b/i, why: "recursive folder delete" },
  { test: /\bdel\s+\/[sq]\b/i, why: "recursive or quiet delete" },
  { test: /\bRemove-Item\b[^\n]*-Recurse/i, why: "recursive delete" },
  { test: /\b(mkfs|mkfs\.\w+|fdisk|parted|diskpart)\b/i, why: "disk partitioning or formatting" },
  { test: /\bformat\s+[a-z]:/i, why: "drive format" },
  { test: /\bdd\s+[^\n]*\bof=\/dev\//, why: "raw write to a device" },
  { test: /:\(\)\s*\{\s*:\|:&\s*\}\s*;?\s*:/, why: "fork bomb" },
  { test: /\b(shutdown|reboot|halt|poweroff)\b/i, why: "shutting down the machine" },
  { test: /\b(curl|wget|iwr|Invoke-WebRequest)\b[^\n]*\|\s*(sudo\s+)?(ba|z|k|da)?sh\b/i, why: "piping a download straight into a shell" },
  { test: /\bchmod\s+(-R\s+)?777\s+\/(?:\s|$)/, why: "opening permissions on the filesystem root" },
  { test: /\b(chown|chmod)\s+-R\s+[^\n]*\s\/(?:\s|$)/, why: "recursive ownership change on the filesystem root" },
  { test: /\bgit\s+push\b[^\n]*(--force\b|(^|\s)-f(\s|$))/, why: "force push" },
  { test: /\bgit\s+reset\s+--hard\b/, why: "discarding uncommitted work" },
  { test: /\bgit\s+clean\s+-[a-zA-Z]*[dfx]/, why: "deleting untracked files or directories" },
  { test: /\bgit\s+clean\b(?:\s+--)?(?:\s+-[a-zA-Z]*[dfx]|\s+--force|\s+--force-removed)|\b(?:git\s+clean\s+.*(?:-d|-f|-x))/, why: "deleting untracked files or directories" },
  { test: /\bnpm\s+(publish|unpublish)\b/, why: "publishing to the npm registry" },
  { test: /\b(sudo|doas|runas)\b/i, why: "privilege escalation" },
  { test: /\b(userdel|useradd|passwd|net\s+user)\b/i, why: "changing system accounts" },
  { test: /\bdrop\s+(database|table)\b/i, why: "destroying a database" },
  { test: /\b(iptables|netsh\s+advfirewall|ufw)\b/i, why: "changing firewall rules" },
  { test: />\s*\/dev\/(sd|nvme|hd)/, why: "writing to a block device" },
  { test: /\bhistory\s+-c\b/, why: "erasing shell history" },
];

// Commands that only read state. In auto-edit and yolo these skip the prompt.
const READ_ONLY = [
  /^git\s+(status|log|diff|show|branch|remote|describe|blame|rev-parse|ls-files|stash\s+list)\b/,
  /^(ls|dir|pwd|cd|whoami|hostname|date|uname|node|npm|pnpm|yarn|python|python3|pip)\s+(-v|--version)$/,
  /^(node|python|python3|go|cargo|rustc|java|javac|tsc|deno|bun)\s+--version$/,
  /^(cat|head|tail|wc|file|stat|which|where|type)\b/,
  /^(echo|printf)\b/,
  /^(npm|pnpm|yarn)\s+(ls|list|outdated|why|view|info)\b/,
];

export function screenCommand(command) {
  const raw = String(command ?? "").trim();
  if (!raw) return { ok: false, reason: "The command is empty." };
  const flat = raw.replace(/\s+/g, " ");
  for (const rule of DENY_RULES) {
    if (rule.test.test(flat)) {
      return { ok: false, reason: `Blocked: ${rule.why}. Super Nastik never runs this. Ask the user to run it themselves if it is truly needed.` };
    }
  }
  return { ok: true, readOnly: READ_ONLY.some((pattern) => pattern.test(flat)) };
}

// The bare mechanics of running a command: no screening, no approval, no framing.
// Shared with the verify tools so there is one spawn path to reason about. The other spawn
// path is src/background.js, which owns commands that outlive the call that started them.
export async function executeCommand(command, { cwd, timeoutMs = 120_000, maxChars = 30_000, signal, stdin, env = null } = {}) {
  const shell = defaultShell();
  const timeout = Math.max(1000, Math.min(Number(timeoutMs) || 120_000, 900_000));
  const started = Date.now();

  const result = await new Promise((resolve) => {
    let child;
    try {
      const cmdLine = process.platform === "win32" && shell.label === "cmd.exe" ? `"${command}"` : command;
      child = spawn(shell.file, [...shell.prefix, cmdLine], {
        cwd,
        env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0", CI: "1", GIT_PAGER: "cat", PAGER: "cat", ...(env || {}) },
        windowsVerbatimArguments: process.platform === "win32",
        windowsHide: true,
      });
    } catch (error) {
      resolve({ code: null, output: `Could not start ${shell.label}: ${error.message}`, timedOut: false });
      return;
    }

    if (stdin !== undefined && stdin !== null) {
      try { child.stdin?.end(String(stdin), "utf8"); } catch { /* stream already closed */ }
    }

    let output = "";
    let bytes = 0;
    const collect = (chunk) => {
      bytes += chunk.length;
      if (output.length < maxChars * 2) output += chunk.toString("utf8");
    };
    child.stdout?.on("data", collect);
    child.stderr?.on("data", collect);

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill(process.platform === "win32" ? undefined : "SIGKILL"); } catch { /* already gone */ }
    }, timeout);
    if (timer.unref) timer.unref();

    const abort = () => { try { child.kill(); } catch { /* already gone */ } };
    signal?.addEventListener?.("abort", abort, { once: true });

    child.on("error", (error) => {
      clearTimeout(timer);
      signal?.removeEventListener?.("abort", abort);
      resolve({ code: null, output: `${output}\n${error.message}`.trim(), timedOut, bytes });
    });
    child.on("close", (code, signalName) => {
      clearTimeout(timer);
      signal?.removeEventListener?.("abort", abort);
      resolve({ code, signalName, output, timedOut, bytes });
    });
  });

  const ms = Date.now() - started;
  const status = result.timedOut
    ? `timed out after ${timeout}ms`
    : result.code === null
      ? `could not run (${result.signalName || "no exit code"})`
      : `exit ${result.code}`;
  return {
    ok: result.code === 0 && !result.timedOut,
    code: result.code,
    signalName: result.signalName,
    timedOut: result.timedOut,
    ms,
    status,
    bytes: result.bytes || 0,
    shell: shell.label,
    output: clamp(result.output.replace(/\r\n/g, "\n").replace(/\s+$/, ""), maxChars),
  };
}

export const runCommand = {
  name: "run_command",
  title: "Run",
  group: "shell",
  risk: "exec",
  description: "Run a shell command in an attached folder and return its combined output. Use it for builds, tests, linters, git status and package managers. Every command is shown to the user for approval first. Never use it to read or edit files; use read_file and edit_file for that.",
  parameters: {
    type: "object",
    required: ["command"],
    properties: {
      command: { type: "string", description: "The exact command line to run" },
      cwd: { type: "string", description: "Working folder, relative to an attached folder (default the attached folder root)" },
      timeout_ms: { type: "integer", description: "Kill the command after this many milliseconds" },
      why: { type: "string", description: "One short sentence explaining why this command is needed" },
    },
  },
  summarize: (args) => String(args?.command ?? "").replace(/\s+/g, " "),
  async preview(args) {
    const why = String(args?.why ?? "").trim();
    return [`$ ${String(args?.command ?? "").trim()}`, why ? `  reason: ${why}` : ""].filter(Boolean).join("\n");
  },
  async run(args, ctx) {
    const command = String(args?.command ?? "").trim();
    const screened = screenCommand(command);
    if (!screened.ok) {
      return { ok: false, summary: "blocked", output: screened.reason, error: screened.reason };
    }

    let cwd = ctx.ws.primary;
    if (args?.cwd) {
      const resolved = ctx.ws.resolve(args.cwd);
      if (!resolved.ok) return { ok: false, summary: "blocked", output: resolved.error, error: resolved.error };
      const stat = await ctx.ws.stat(resolved.abs);
      if (!stat?.isDirectory()) {
        const message = `${resolved.rel} is not a folder.`;
        return { ok: false, summary: "failed", output: message, error: message };
      }
      cwd = resolved.abs;
    }

    const decision = await ctx.approve({
      kind: "exec",
      key: "exec",
      readOnly: screened.readOnly,
      title: `Run ${command.length > 60 ? `${command.slice(0, 59)}…` : command}`,
      detail: await this.preview(args, ctx),
    });
    if (decision === "deny") {
      const message = "The user denied this command. Do not retry it; explain what you needed it for instead.";
      return { ok: false, summary: "denied", output: message, error: message };
    }

    const timeout = Math.max(1000, Math.min(Number(args?.timeout_ms) || ctx.config?.commandTimeoutMs || 120_000, 900_000));
    const maxChars = ctx.config?.maxOutputChars ?? 30_000;
    const result = await executeCommand(command, { cwd, timeoutMs: timeout, maxChars, signal: ctx.signal });
    const header = `$ ${command}\n[${result.status} in ${result.ms}ms, cwd ${ctx.ws.display(cwd)}]`;
    return {
      ok: result.ok,
      summary: result.status,
      output: `${header}\n${result.output || "(no output)"}`,
      error: result.ok ? undefined : `Command failed: ${result.status}`,
      data: { code: result.code, ms: result.ms, timedOut: result.timedOut, bytes: result.bytes },
    };
  },
};

export const systemInfo = {
  name: "system_info",
  title: "Env",
  group: "shell",
  risk: "safe",
  description: "Report the operating system, Node.js version, shell, CPU count and attached folders. Use it once when a task depends on the platform.",
  parameters: { type: "object", properties: {} },
  summarize: () => "environment",
  async preview() { return null; },
  async run(_args, ctx) {
    const shell = defaultShell();
    const lines = [
      `platform     ${process.platform} ${os.release()} (${process.arch})`,
      `node         ${process.version}`,
      `shell        ${shell.label}`,
      `cpus         ${os.cpus().length}`,
      `memory       ${Math.round(os.totalmem() / 1024 / 1024 / 1024)}GB total`,
      `folders      ${ctx.ws.roots.join("\n             ")}`,
    ];
    return { ok: true, summary: `${process.platform} node ${process.version}`, output: lines.join("\n") };
  },
};

// ─── commands that outlive the call ──────────────────────────────────────────────

// Which background command a call is about. One of them needs no id; several make the id
// compulsory rather than guessed, because reading or stopping the wrong process is worse
// than asking which was meant.
function pick(id, { running = false } = {}) {
  const wanted = String(id ?? "").trim();
  const known = listBackground();
  if (wanted) {
    const proc = getBackground(wanted);
    if (proc) return { ok: true, proc };
    return {
      ok: false,
      reason: known.length
        ? `There is no background command called ${wanted}. This session has ${known.map((one) => one.id).join(", ")}.`
        : `There is no background command called ${wanted}; none have been started in this session.`,
    };
  }
  const rows = running ? runningBackground() : known;
  if (!rows.length) {
    return { ok: false, reason: running ? "Nothing is running in the background." : "No background commands have been started in this session." };
  }
  if (rows.length === 1) return { ok: true, proc: rows[0] };
  return { ok: false, reason: `Name which one with id: ${rows.map((one) => `${one.id} ($ ${one.command})`).join(", ")}.` };
}

function waitNote(woke, { until = "", ms = 0 } = {}) {
  if (woke.woke === "match") return `It printed ${JSON.stringify(woke.match)}, so the wait ended there.`;
  if (woke.woke === "exit") return "It has finished, so there is nothing more to wait for.";
  if (woke.woke === "interrupted") return "The wait was interrupted; the command is still running.";
  if (woke.woke !== "timeout") return "";
  return until
    ? `It had not printed ${JSON.stringify(until)} after ${ms}ms of waiting, so this is what it has said so far.`
    : `Nothing more arrived in ${ms}ms of waiting.`;
}

export const startCommand = {
  name: "start_command",
  title: "Start",
  group: "shell",
  risk: "exec",
  description: "Start a shell command that keeps running, and come back at once instead of waiting for it. Use it for anything that does not finish on its own — a development server, a file watcher, a long build — so a turn is not spent blocked. Its output is collected as it arrives; read it with read_output, and end it with stop_command. Give until to wait for a particular line, so starting a server and waiting for it to bind is one call. A command that finishes on its own belongs in run_command.",
  parameters: {
    type: "object",
    required: ["command"],
    properties: {
      command: { type: "string", description: "The exact command line to start" },
      cwd: { type: "string", description: "Working folder, relative to an attached folder (default the attached folder root)" },
      until: { type: "string", description: "Wait until the output contains this text, then return (case-insensitive)" },
      wait_ms: { type: "integer", description: `How long to wait before returning, at most ${MAX_WAIT_MS}ms` },
      why: { type: "string", description: "One short sentence explaining why this command is needed" },
    },
  },
  summarize: (args) => String(args?.command ?? "").replace(/\s+/g, " "),
  async preview(args) {
    const until = String(args?.until ?? "").trim();
    const why = String(args?.why ?? "").trim();
    return [
      `$ ${String(args?.command ?? "").trim()}   (in the background)`,
      until ? `  waiting for: ${until}` : "",
      why ? `  reason: ${why}` : "",
    ].filter(Boolean).join("\n");
  },
  async run(args, ctx) {
    const command = String(args?.command ?? "").trim();
    const screened = screenCommand(command);
    if (!screened.ok) return { ok: false, summary: "blocked", output: screened.reason, error: screened.reason };

    let cwd = ctx.ws.primary;
    if (args?.cwd) {
      const resolved = ctx.ws.resolve(args.cwd);
      if (!resolved.ok) return { ok: false, summary: "blocked", output: resolved.error, error: resolved.error };
      const stat = await ctx.ws.stat(resolved.abs);
      if (!stat?.isDirectory()) {
        const message = `${resolved.rel} is not a folder.`;
        return { ok: false, summary: "failed", output: message, error: message };
      }
      cwd = resolved.abs;
    }

    // The same gate as a foreground command, on the same key: a command that keeps running is
    // not a smaller thing to allow than one that ends, so it does not get a cheaper approval.
    const decision = await ctx.approve({
      kind: "exec",
      key: "exec",
      readOnly: screened.readOnly,
      title: `Start in the background: ${command.length > 48 ? `${command.slice(0, 47)}…` : command}`,
      detail: await this.preview(args, ctx),
    });
    if (decision === "deny") {
      const message = "The user denied this command. Do not retry it; explain what you needed it for instead.";
      return { ok: false, summary: "denied", output: message, error: message };
    }

    const started = await startBackground(command, { cwd, rel: ctx.ws.display(cwd) });
    if (!started.ok) return { ok: false, summary: "not started", output: started.reason, error: started.reason };

    const until = String(args?.until ?? "").trim();
    const asked = Number(args?.wait_ms);
    const ms = Math.max(0, Math.min(Number.isFinite(asked) ? asked : (until ? 10_000 : SETTLE_MS), MAX_WAIT_MS));
    const woke = await waitFor(started.proc, { ms, until, signal: ctx.signal });
    const read = readBackground(started.proc, { limit: 60 });
    return {
      ok: true,
      summary: `${started.id} ${stateOf(started.proc)}`,
      output: formatRead(read, started.proc, { note: waitNote(woke, { until, ms }) }),
      data: { id: started.id, pid: started.proc.pid, state: started.proc.state, woke: woke.woke, lines: read.lines },
    };
  },
};

export const readOutput = {
  name: "read_output",
  title: "Output",
  group: "shell",
  risk: "safe",
  description: "Read what a background command has printed since the last read. Each read moves a cursor forward, so the same lines never come back twice and an empty result means nothing new rather than nothing at all; pass all to see everything still held. Give until or wait_for_exit to wait first, rather than reading an empty result and calling again.",
  parameters: {
    type: "object",
    properties: {
      id: { type: "string", description: "Which background command, as reported when it started (default the only one)" },
      all: { type: "boolean", description: "Return everything still held, not only what is new" },
      limit: { type: "integer", description: `How many lines at most, newest kept (default ${READ_LINES})` },
      until: { type: "string", description: "Wait until the new output contains this text (case-insensitive)" },
      wait_for_exit: { type: "boolean", description: "Wait until the command finishes rather than for output" },
      wait_ms: { type: "integer", description: `How long to wait before reading, at most ${MAX_WAIT_MS}ms` },
    },
  },
  summarize: (args) => String(args?.id ?? "").trim() || "the background command",
  async preview() { return null; },
  async run(args, ctx) {
    const chosen = pick(args?.id);
    if (!chosen.ok) return { ok: false, summary: "not found", output: chosen.reason, error: chosen.reason };
    const proc = chosen.proc;
    const until = String(args?.until ?? "").trim();
    const exit = Boolean(args?.wait_for_exit);
    const asked = Number(args?.wait_ms);
    const ms = Math.max(0, Math.min(Number.isFinite(asked) ? asked : (until || exit ? 15_000 : 0), MAX_WAIT_MS));
    const woke = ms ? await waitFor(proc, { ms, until, exit, signal: ctx.signal }) : null;
    const read = readBackground(proc, { all: Boolean(args?.all), limit: Number(args?.limit) || READ_LINES, chars: ctx.config?.maxOutputChars ?? undefined });
    return {
      ok: true,
      summary: `${proc.id} ${read.held} ${read.held === 1 ? "line" : "lines"}`,
      output: formatRead(read, proc, { note: woke ? waitNote(woke, { until: exit ? "" : until, ms }) : "" }),
      data: { id: proc.id, state: proc.state, code: proc.code, held: read.held, waiting: read.waiting, missed: read.missed, lines: read.lines, woke: woke?.woke || "" },
    };
  },
};

export const stopCommand = {
  name: "stop_command",
  title: "Stop",
  group: "shell",
  risk: "write",
  // No approval of its own. The command was approved when it started, and the only thing a
  // stop can do is end it; a prompt here would push a model towards leaving a server running
  // rather than tidying up after itself.
  description: "End a background command, and everything it started, then report how it went. Use it as soon as a server or watcher has served its purpose. Its output stays readable afterwards.",
  parameters: {
    type: "object",
    properties: {
      id: { type: "string", description: "Which background command (default the only running one)" },
      all: { type: "boolean", description: "Stop every running background command" },
    },
  },
  summarize: (args) => (args?.all ? "all background commands" : String(args?.id ?? "").trim() || "the background command"),
  async preview() { return null; },
  async run(args) {
    if (args?.all) {
      const running = runningBackground();
      if (!running.length) return { ok: true, summary: "none running", output: "Nothing is running in the background." };
      const results = [];
      for (const proc of running) results.push(await stopBackground(proc));
      const left = results.filter((one) => one.stubborn).map((one) => one.id);
      const lines = results.map((one) => `${one.id}  ${one.stubborn ? "still running after being killed" : `stopped${one.forced ? " with force" : ""} in ${one.ms}ms`}`);
      return {
        ok: !left.length,
        summary: `stopped ${results.length - left.length} of ${results.length}`,
        output: lines.join("\n"),
        error: left.length ? `Still running: ${left.join(", ")}.` : undefined,
        data: { stopped: results.length - left.length, left },
      };
    }
    const chosen = pick(args?.id, { running: true });
    if (!chosen.ok) return { ok: false, summary: "not found", output: chosen.reason, error: chosen.reason };
    const proc = chosen.proc;
    const result = await stopBackground(proc);
    const unread = proc.ring.nextSeq - proc.cursor;
    const how = result.already
      ? `${proc.id} was not running: it ${proc.state === "stopped" ? "had already been stopped" : "had already finished on its own"}.`
      : result.stubborn
        ? `${proc.id} did not end even after being killed; its process may still be running.`
        : `${proc.id} stopped in ${result.ms}ms${result.forced ? ", after being killed rather than asked" : ""}.`;
    return {
      ok: !result.stubborn,
      summary: result.stubborn ? "still running" : "stopped",
      output: [
        headerOf(proc),
        how,
        unread > 0 ? `${unread} ${unread === 1 ? "line is" : "lines are"} still unread; read_output will show them.` : "",
      ].filter(Boolean).join("\n"),
      error: result.stubborn ? `${proc.id} could not be stopped.` : undefined,
      data: { id: proc.id, forced: Boolean(result.forced), stubborn: Boolean(result.stubborn), state: proc.state, code: proc.code },
    };
  },
};

export const listCommands = {
  name: "list_commands",
  title: "Jobs",
  group: "shell",
  risk: "safe",
  description: "List the background commands started in this session, running or finished, with how long each has been going and how much of its output is unread. Use it to find an id, or to check nothing was left running.",
  parameters: { type: "object", properties: {} },
  summarize: () => "background commands",
  async preview() { return null; },
  async run() {
    const rows = listBackground();
    const running = rows.filter((one) => one.state === "running").length;
    return {
      ok: true,
      summary: rows.length ? `${running} running of ${rows.length}` : "none",
      output: formatList(rows),
      data: { total: rows.length, running, ids: rows.map((one) => one.id) },
    };
  },
};

export const daemonMonitor = {
  name: "daemon_monitor",
  title: "Daemon monitor",
  group: "shell",
  risk: "safe",
  description: "Monitor a background command's live output stream for specific regex patterns (e.g. errors, exceptions, server ready messages, or fatal panics). Returns matched lines immediately when triggered or after timeout.",
  parameters: {
    type: "object",
    required: ["pattern"],
    properties: {
      id: { type: "string", description: "Background command id (e.g. bg1). If omitted and only one is running, monitors it." },
      pattern: { type: "string", description: "Regular expression pattern to watch for in the log stream" },
      timeout_ms: { type: "integer", description: "Maximum milliseconds to wait for a match (100 to 10000, default 3000)" },
    },
  },
  summarize: (args) => `watch ${args?.id ?? "daemon"} for /${args?.pattern ?? ""}/`,
  async run(args, ctx) {
    const patternStr = String(args?.pattern ?? "").trim();
    if (!patternStr) return { ok: false, summary: "failed", output: "A regex pattern is required.", error: "A regex pattern is required." };
    let re;
    try { re = new RegExp(patternStr, "i"); } catch (e) {
      return { ok: false, summary: "failed", output: `Invalid regex pattern: ${e.message}`, error: `Invalid regex pattern: ${e.message}` };
    }

    const chosen = pick(args?.id, { running: false });
    if (!chosen.ok) return { ok: false, summary: "not found", output: chosen.reason, error: chosen.reason };
    const proc = chosen.proc;
    const timeoutMs = Math.max(100, Math.min(Number(args?.timeout_ms) || 3000, 10000));

    const startTime = Date.now();
    let matches = [];

    while (Date.now() - startTime < timeoutMs) {
      if (ctx.signal?.aborted) break;
      const unread = readBackground(proc, { all: true });
      const lines = (unread.lines || []).map((l) => l.text);
      for (let i = 0; i < lines.length; i++) {
        if (re.test(lines[i])) {
          const contextStart = Math.max(0, i - 2);
          const contextEnd = Math.min(lines.length, i + 3);
          matches.push({
            match: lines[i],
            context: lines.slice(contextStart, contextEnd),
          });
        }
      }
      if (matches.length > 0 || proc.state !== "running") break;
      await new Promise((resolve) => setTimeout(resolve, 150));
    }

    if (!matches.length) {
      return {
        ok: true,
        summary: "no match found",
        output: `Pattern /${patternStr}/ was not triggered in ${proc.id} within ${timeoutMs}ms. Command is currently ${proc.state}.`,
        data: { matched: false, count: 0 },
      };
    }

    const output = [
      `Pattern /${patternStr}/ triggered ${matches.length} time${matches.length === 1 ? "" : "s"} in ${proc.id}:`,
      "",
      ...matches.slice(0, 5).map((m, idx) => `[Trigger ${idx + 1}]\n${m.context.map((c) => `  ${c}`).join("\n")}`),
    ].join("\n");

    return {
      ok: true,
      summary: `Pattern triggered (${matches.length} matches)`,
      output,
      data: { matched: true, count: matches.length },
    };
  },
};

export const shellTools = [runCommand, startCommand, readOutput, stopCommand, listCommands, daemonMonitor, systemInfo];
export default shellTools;
