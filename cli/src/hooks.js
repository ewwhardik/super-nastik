// Hooks: the user's own commands, run at fixed points in a turn. A formatter after
// every edit, a linter before a commit, a rule that refuses a tool outright. Nothing
// here decides policy; it loads what the user declared, decides which declarations
// apply to the moment, runs them and reports what happened. The agent owns the
// decision of what to do with a veto.
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { executeCommand } from "./tools/shell.js";
import { globToRegExp } from "./tools/files.js";

// The moments a hook can be attached to. Fixed on purpose: a hook file that names
// an event we never fire is a mistake worth reporting, not a wildcard.
export const EVENTS = [
  "session-start",
  "user-prompt",
  "pre-tool",
  "post-tool",
  "pre-edit",
  "post-edit",
  "response-end",
  "session-end",
];

// Only the two events that run before the action can stop it. A hook on post-edit
// has nothing left to veto, so a failure there is reported and the turn goes on.
export const VETO_EVENTS = ["pre-tool", "pre-edit"];

export const STATE_DIR_NAME = ".super-nastik";
export const HOOK_FILE_NAME = "hooks.json";

// A single hook gets ten seconds, an event gets thirty in total, and no event runs
// more than ten hooks. These are guard rails, not preferences: a hook that hangs
// would otherwise hang the turn, and a hook file with a hundred entries would turn
// every edit into a build.
export const DEFAULT_HOOK_TIMEOUT_MS = 10_000;
export const DEFAULT_EVENT_BUDGET_MS = 30_000;
export const DEFAULT_MAX_PER_EVENT = 10;
export const MAX_HOOK_TIMEOUT_MS = 600_000;
export const MIN_HOOK_TIMEOUT_MS = 200;

// How much of one payload string is handed to a hook. A hook wants to know which
// file changed, not to be given the whole file on stdin.
export const MAX_PAYLOAD_FIELD_CHARS = 8_000;
export const MAX_OUTPUT_CHARS = 20_000;

const eventList = () => EVENTS.join(", ");
const toPosix = (value) => String(value ?? "").split(path.sep).join("/");
const firstLine = (text) => String(text ?? "").trim().split("\n")[0].trim();

// ─── where the project hook file lives ──────────────────────────────────────────

// The state folder is read from the configuration first so a test, or a session
// started somewhere unusual, can point it at a temporary folder.
export function projectDirOf(workspace, config) {
  const fromConfig = config?.paths?.projectDir;
  if (fromConfig) return path.resolve(fromConfig);
  if (workspace?.stateDir) return path.resolve(workspace.stateDir);
  return path.join(workspace?.primary || process.cwd(), STATE_DIR_NAME);
}

export function hookFileOf(workspace, config) {
  return path.join(projectDirOf(workspace, config), HOOK_FILE_NAME);
}

export function eventBudgetOf(config) {
  const wanted = Number(config?.hookBudgetMs);
  return Number.isFinite(wanted) && wanted > 0 ? Math.floor(wanted) : DEFAULT_EVENT_BUDGET_MS;
}

export function maxPerEventOf(config) {
  const wanted = Number(config?.maxHooksPerEvent);
  return Number.isFinite(wanted) && wanted > 0 ? Math.floor(wanted) : DEFAULT_MAX_PER_EVENT;
}

// ─── reading a declaration ──────────────────────────────────────────────────────

function labelFor(source, index) {
  return `Hook ${index + 1} in ${source}`;
}

function nameFor(raw, run, event, index) {
  const given = String(raw?.name ?? "").trim();
  if (given) return given;
  // A name is only ever shown to the user, so the first word of the command is a
  // better default than a serial number: "npm" says more than "hook 3".
  const word = String(run).trim().split(/\s+/)[0].replace(/["']/g, "");
  return word ? path.basename(word) : `${event}-${index + 1}`;
}

// One declaration, checked. Anything wrong comes back as a sentence naming the entry
// and saying what would have been accepted, because a hook that is silently ignored
// is worse than one that is refused out loud.
export function normaliseHook(raw, { event = "", source = "the configuration", index = 0 } = {}) {
  const where = labelFor(source, index);
  const entry = typeof raw === "string" ? { run: raw } : raw;
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    return { problem: `${where} is not a hook. Write one as {"event": "post-edit", "run": "npm run format"}.` };
  }

  const eventName = String(entry.event ?? event ?? "").trim();
  if (!eventName) {
    return { problem: `${where} does not say which event it runs on. The events are: ${eventList()}.` };
  }
  if (!EVENTS.includes(eventName)) {
    return { problem: `${where} names the event "${eventName}", which Super Nastik never fires. The events are: ${eventList()}.` };
  }

  const run = String(entry.run ?? entry.command ?? "").trim();
  if (!run) {
    return { problem: `${where} has no command to run. Set "run" to the command line you want, for example "npm run format".` };
  }

  const match = entry.match === undefined || entry.match === null ? "" : String(entry.match).trim();
  if (match) {
    try { globToRegExp(match); } catch (error) {
      return { problem: `${where} has a pattern that cannot be read: ${error.message}. A pattern looks like "src/**/*.js" or "run_command".` };
    }
  }

  let timeoutMs = DEFAULT_HOOK_TIMEOUT_MS;
  if (entry.timeoutMs !== undefined && entry.timeoutMs !== null) {
    const wanted = Number(entry.timeoutMs);
    if (!Number.isFinite(wanted) || wanted <= 0) {
      return { problem: `${where} has a timeout of "${entry.timeoutMs}", which is not a number of milliseconds. Leave it out to use ${DEFAULT_HOOK_TIMEOUT_MS}.` };
    }
    timeoutMs = Math.max(MIN_HOOK_TIMEOUT_MS, Math.min(Math.floor(wanted), MAX_HOOK_TIMEOUT_MS));
  }

  // Before the action, a failure is a veto and blocking is the useful default. After
  // it, there is nothing left to stop, so a failing formatter is reported and ignored.
  const blocking = typeof entry.blocking === "boolean" ? entry.blocking : VETO_EVENTS.includes(eventName);

  return {
    hook: {
      name: nameFor(entry, run, eventName, index),
      event: eventName,
      match,
      run,
      timeoutMs,
      blocking,
      source,
    },
  };
}

// A config value in either shape: a flat array of hooks that name their own event, or
// an object keyed by event whose values are hooks, or bare command strings.
function collect(value, { source }) {
  const hooks = [];
  const problems = [];
  const push = (raw, event, index) => {
    const outcome = normaliseHook(raw, { event, source, index });
    if (outcome.problem) problems.push(outcome.problem);
    else hooks.push(outcome.hook);
  };

  if (Array.isArray(value)) {
    value.forEach((raw, index) => push(raw, "", index));
    return { hooks, problems };
  }
  if (value && typeof value === "object") {
    let index = 0;
    for (const [event, declared] of Object.entries(value)) {
      const list = Array.isArray(declared) ? declared : [declared];
      for (const raw of list) { push(raw, event, index); index += 1; }
    }
    return { hooks, problems };
  }
  if (value !== undefined && value !== null && value !== "") {
    problems.push(`Hooks in ${source} must be a list, or an object keyed by event. Found ${typeof value}.`);
  }
  return { hooks, problems };
}

// ─── loading ────────────────────────────────────────────────────────────────────

export const CONFIG_SOURCE = "the configuration";

// Every hook the session should know about, in the order they will run: the ones in
// the configuration first, then the ones in the project's own file, so a project can
// add to a personal setup without having to repeat it. `problems` is what a user needs
// to read to fix their file; a malformed entry never stops the good ones from loading.
export async function loadHooks({ workspace, config } = {}) {
  const sources = [];
  const problems = [];
  const hooks = [];

  const fromConfig = collect(config?.hooks, { source: CONFIG_SOURCE });
  hooks.push(...fromConfig.hooks);
  problems.push(...fromConfig.problems);
  if (fromConfig.hooks.length) sources.push({ from: "config", label: CONFIG_SOURCE, file: "", count: fromConfig.hooks.length });

  const file = hookFileOf(workspace, config);
  const label = workspace?.contains?.(file) ? toPosix(workspace.display(file)) : toPosix(file);
  let text = null;
  try { text = await fs.readFile(file, "utf8"); } catch { text = null; }
  if (text !== null) {
    let parsed = null;
    try { parsed = JSON.parse(text); } catch (error) {
      problems.push(`${label} is not valid JSON: ${error.message}. No hook in it was loaded.`);
    }
    if (parsed !== null) {
      // A file may hold the list directly or wrap it in {"hooks": [...]}, because both
      // read naturally and refusing one of them would only be pedantry.
      const value = !Array.isArray(parsed) && parsed && typeof parsed === "object" && parsed.hooks !== undefined ? parsed.hooks : parsed;
      const fromFile = collect(value, { source: label });
      hooks.push(...fromFile.hooks);
      problems.push(...fromFile.problems);
      sources.push({ from: "project", label, file, count: fromFile.hooks.length });
    }
  }

  return { hooks, sources, problems };
}

// ─── matching ───────────────────────────────────────────────────────────────────

// What a pattern is tested against: the tool name, and the changed file written every
// way a user might reasonably type it. A hook that declares no pattern matches
// everything its event fires on.
export function matchTargets(payload = {}) {
  const targets = [];
  const tool = String(payload.tool ?? "").trim();
  if (tool) targets.push(tool);
  const file = String(payload.file ?? "").trim();
  if (file) {
    const posix = toPosix(file);
    targets.push(posix, path.posix.basename(posix));
    const relative = String(payload.relativeFile ?? "").trim();
    if (relative) targets.push(toPosix(relative));
  }
  return targets;
}

export function hookMatches(hook, payload = {}) {
  if (!hook?.match) return true;
  let matcher = null;
  try { matcher = globToRegExp(hook.match); } catch { return false; }
  return matchTargets(payload).some((target) => matcher.test(target));
}

// The hooks for one moment, in declaration order. Pure, so a status panel and the
// agent can both ask without side effects.
export function hooksFor(hooks, event, payload = {}) {
  if (!Array.isArray(hooks) || !hooks.length) return [];
  const wanted = String(event ?? "").trim();
  return hooks.filter((hook) => hook?.event === wanted && hookMatches(hook, payload));
}

// ─── what a hook is told ────────────────────────────────────────────────────────

// The payload never reaches the command as text inside the command line. Interpolating
// a file name or a prompt into a shell string would be a command injection in the
// user's own shell, and a prompt is attacker-controlled the moment someone pastes a
// web page into it. So the small, well-known fields go in the environment and anything
// structured goes to stdin as JSON.
export function hookEnv(event, payload = {}, hook = null) {
  const clip = (value) => {
    const text = String(value ?? "");
    return text.length > MAX_PAYLOAD_FIELD_CHARS ? text.slice(0, MAX_PAYLOAD_FIELD_CHARS) : text;
  };
  const env = {
    NASTIK_EVENT: String(event ?? ""),
    NASTIK_TOOL: clip(payload.tool),
    NASTIK_FILE: clip(payload.file),
    NASTIK_PROMPT: clip(payload.prompt),
    NASTIK_MODE: clip(payload.mode),
    NASTIK_CWD: clip(payload.cwd),
  };
  if (hook?.name) env.NASTIK_HOOK = String(hook.name);
  return env;
}

// The same payload as JSON, with long strings clipped and anything that cannot be
// serialised dropped, so a hook is never handed a megabyte of file content and a
// circular object never throws inside the hook runner.
export function hookPayloadJson(event, payload = {}) {
  const seen = new WeakSet();
  // The copy handed to clean() is a new object, so the payload itself has to be marked
  // before the walk starts or a self-reference would be followed one level deep.
  if (payload && typeof payload === "object") seen.add(payload);
  const clean = (value, depth) => {
    if (value === null || typeof value === "number" || typeof value === "boolean") return value;
    if (typeof value === "string") {
      return value.length > MAX_PAYLOAD_FIELD_CHARS ? `${value.slice(0, MAX_PAYLOAD_FIELD_CHARS)}… (clipped)` : value;
    }
    if (typeof value !== "object" || depth > 4) return undefined;
    if (seen.has(value)) return undefined;
    seen.add(value);
    if (Array.isArray(value)) return value.slice(0, 200).map((item) => clean(item, depth + 1)).filter((item) => item !== undefined);
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      const kept = clean(item, depth + 1);
      if (kept !== undefined) out[key] = kept;
    }
    return out;
  };
  const body = clean({ ...payload, event: String(event ?? "") }, 0);
  return `${JSON.stringify(body, null, 2)}\n`;
}

// ─── running ────────────────────────────────────────────────────────────────────

// executeCommand in src/tools/shell.js runs every child process that a call waits for, so
// timeouts, output caps, environment and the choice of shell are decided in one place. The
// environment is passed to the child directly: mutating process.env here would leak one
// concurrent hook's payload into another hook or teammate.
export async function defaultExec(command, { cwd, timeoutMs, maxChars, env, stdin, signal } = {}) {
  return executeCommand(command, { cwd, timeoutMs, maxChars, signal, stdin, env });
}

// A hook may answer with JSON to make a decision rather than merely fail. The whole
// output is tried first, then the last line that looks like an object, so a formatter
// can print its own noise and still have the last word.
export function parseDecision(text) {
  const body = String(text ?? "").trim();
  if (!body) return null;
  const candidates = [body];
  const lines = body.split("\n").map((line) => line.trim()).filter(Boolean).reverse();
  for (const line of lines) if (line.startsWith("{") && line.endsWith("}")) { candidates.push(line); break; }
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    } catch { /* not JSON; a hook is allowed to print anything */ }
  }
  return null;
}

function reasonFor(hook, result, decision) {
  const said = String(decision?.reason ?? decision?.message ?? "").trim();
  if (said) return `The ${hook.event} hook "${hook.name}" blocked this: ${said}`;
  const printed = firstLine(result.stdout || result.stderr);
  const status = result.timedOut ? "it timed out" : `it exited with code ${result.code}`;
  return printed
    ? `The ${hook.event} hook "${hook.name}" refused this (${status}): ${printed}`
    : `The ${hook.event} hook "${hook.name}" refused this (${status}) and printed nothing.`;
}

// One record per hook, whether it ran or not, so the caller can show a complete
// account. `blocked` on the whole result is the only thing the agent has to act on.
function record(hook, extra) {
  return {
    name: hook.name,
    event: hook.event,
    command: hook.run,
    ok: false,
    ms: 0,
    code: null,
    stdout: "",
    stderr: "",
    blocked: false,
    skipped: false,
    reason: "",
    ...extra,
  };
}

/**
 * Run the hooks for one moment.
 *
 * @param {string} event one of EVENTS.
 * @param {object} payload what happened: { tool, file, relativeFile, prompt, mode, cwd, args, result }.
 * @param {object} options
 * @param {object} [options.workspace] the session workspace, used for the default folder and the hook file.
 * @param {object} [options.config] the session configuration.
 * @param {Array}  [options.hooks] hooks already loaded by loadHooks. Pass an empty array to do nothing at all.
 * @param {Function} [options.exec] a command runner with the shape of defaultExec, injectable for tests.
 * @param {string} [options.cwd] the folder to run in; defaults to the payload's cwd or the workspace root.
 * @param {AbortSignal} [options.signal] cancels the hook that is currently running.
 * @returns {Promise<{ran: Array, blocked: boolean, reason: string, outputs: Array}>}
 */
export async function runHooks(event, payload = {}, { workspace, config, hooks, exec, cwd, signal } = {}) {
  // The common path is a session with no hooks at all. It must cost nothing: no file
  // read, no child process, no allocation worth speaking of. That is why the agent
  // loads once with loadHooks and passes the array in — an empty array returns here.
  let list = hooks;
  if (!Array.isArray(list)) list = (await loadHooks({ workspace, config })).hooks;
  if (!list.length) return { ran: [], blocked: false, reason: "", outputs: [] };

  const chosen = hooksFor(list, event, payload);
  if (!chosen.length) return { ran: [], blocked: false, reason: "", outputs: [] };

  const runner = typeof exec === "function" ? exec : defaultExec;
  const budget = eventBudgetOf(config);
  const limit = maxPerEventOf(config);
  const folder = cwd || payload.cwd || workspace?.primary || process.cwd();
  const maxChars = Math.min(Number(config?.maxOutputChars) || MAX_OUTPUT_CHARS, MAX_OUTPUT_CHARS);
  const canVeto = VETO_EVENTS.includes(event);
  const json = hookPayloadJson(event, { ...payload, cwd: folder });
  const ran = [];
  const outputs = [];
  let blocked = false;
  let reason = "";
  let spent = 0;

  for (const [index, hook] of chosen.entries()) {
    if (index >= limit) {
      ran.push(record(hook, { skipped: true, reason: `Not run: ${event} already ran ${limit} hooks, which is the limit for one event.` }));
      continue;
    }
    const left = budget - spent;
    if (left <= 0) {
      ran.push(record(hook, { skipped: true, reason: `Not run: the ${event} hooks had already used their ${budget}ms for this event.` }));
      continue;
    }

    const started = Date.now();
    let result = null;
    try {
      result = await runner(hook.run, {
        cwd: folder,
        timeoutMs: Math.min(hook.timeoutMs, left),
        maxChars,
        env: hookEnv(event, { ...payload, cwd: folder }, hook),
        stdin: json,
        signal,
      });
    } catch (error) {
      // A runner that throws is a broken hook, not a broken turn.
      result = { ok: false, code: null, output: `The hook could not be started: ${error.message}` };
    }

    // executeCommand merges the two streams into one field, which is what the rest of
    // the product shows the user. When a runner does separate them, both are kept.
    const stdout = String(result.stdout ?? result.output ?? "");
    const stderr = String(result.stderr ?? "");
    const realMs = Date.now() - started;
    // A runner may report the child's own duration. Taking the larger of the two keeps
    // the budget honest whichever number is the more truthful.
    const ms = Math.max(realMs, Number(result.ms) || 0);
    spent += ms;

    const decision = parseDecision(stdout) || parseDecision(stderr);
    const ok = result.ok === undefined ? result.code === 0 : Boolean(result.ok);
    const vetoed = canVeto && !blocked && (decision?.block === true || (hook.blocking && !ok));
    const entry = record(hook, {
      ok,
      ms,
      code: result.code === undefined ? null : result.code,
      stdout,
      stderr,
      timedOut: Boolean(result.timedOut),
      blocked: vetoed,
      reason: vetoed ? reasonFor(hook, { stdout, stderr, code: result.code, timedOut: result.timedOut }, decision) : "",
    });
    if (!vetoed && !ok && !hook.blocking) {
      entry.reason = `The ${hook.event} hook "${hook.name}" failed and was ignored: ${firstLine(stdout || stderr) || `exit code ${result.code}`}`;
    } else if (!vetoed && !ok && hook.blocking && !canVeto) {
      entry.reason = `The ${hook.event} hook "${hook.name}" failed after the action, so there was nothing left to stop: ${firstLine(stdout || stderr) || `exit code ${result.code}`}`;
    }
    ran.push(entry);
    const text = (stdout || stderr).trim();
    if (text) outputs.push({ name: hook.name, text });

    if (vetoed) {
      blocked = true;
      reason = entry.reason;
      // Nothing after a veto can change the answer, and a hook that was about to run
      // against an action that is not happening should not run at all.
      const rest = chosen.slice(index + 1);
      for (const later of rest) {
        ran.push(record(later, { skipped: true, reason: `Not run: an earlier ${event} hook blocked the action.` }));
      }
      break;
    }
  }

  return { ran, blocked, reason, outputs };
}

// ─── showing and saving ─────────────────────────────────────────────────────────

// One line per hook for a status panel: when it runs, what it runs on, the command,
// and whether a failure stops the action. Returns an empty array when there is nothing
// to show, so the panel decides how to say "none".
export function describeHooks(hooks, { width = 50 } = {}) {
  if (!Array.isArray(hooks) || !hooks.length) return [];
  const nameWidth = Math.min(18, Math.max(...hooks.map((hook) => String(hook?.name ?? "").length)));
  const eventWidth = Math.max(...hooks.map((hook) => String(hook?.event ?? "").length));
  return hooks.map((hook) => {
    const name = String(hook?.name ?? "").slice(0, nameWidth).padEnd(nameWidth);
    const event = String(hook?.event ?? "").padEnd(eventWidth);
    const on = hook?.match ? `on ${hook.match}` : "on any tool or file";
    const command = String(hook?.run ?? "").replace(/\s+/g, " ");
    const shown = command.length > width ? `${command.slice(0, width - 1)}…` : command;
    const blocking = hook?.blocking ? "blocks on failure" : "reports only";
    return `${name}  ${event}  ${on}  ${shown}  (${blocking})`;
  });
}

// What a hook looks like on disk. Defaults are left out so a hand-written file stays
// readable and a saved one does not grow noise the user never asked for.
function forFile(hook) {
  const entry = { event: hook.event, run: hook.run };
  if (hook.name) entry.name = hook.name;
  if (hook.match) entry.match = hook.match;
  if (hook.timeoutMs && hook.timeoutMs !== DEFAULT_HOOK_TIMEOUT_MS) entry.timeoutMs = hook.timeoutMs;
  if (hook.blocking !== VETO_EVENTS.includes(hook.event)) entry.blocking = Boolean(hook.blocking);
  return entry;
}

// Save the project hook file. Every hook is checked first, so a bad entry is refused
// before the file is touched rather than written and reported on the next start.
export async function writeHookFile(hooks, { workspace, config } = {}) {
  const list = Array.isArray(hooks) ? hooks : [hooks];
  const checked = [];
  for (const [index, raw] of list.entries()) {
    const outcome = normaliseHook(raw, { source: "the hooks being saved", index });
    if (outcome.problem) return { ok: false, error: outcome.problem, file: hookFileOf(workspace, config), count: 0 };
    checked.push(outcome.hook);
  }
  const file = hookFileOf(workspace, config);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, `${JSON.stringify(checked.map(forFile), null, 2)}\n`, "utf8");
  return { ok: true, file, count: checked.length, error: "" };
}

export default {
  EVENTS,
  VETO_EVENTS,
  loadHooks,
  hooksFor,
  hookMatches,
  runHooks,
  describeHooks,
  writeHookFile,
  normaliseHook,
  hookEnv,
  hookPayloadJson,
  parseDecision,
  defaultExec,
  hookFileOf,
  projectDirOf,
};
