// Jobs: the work that should happen when nobody is waiting for it. Reindexing recall,
// looking over what the project has learned, checking that memory still fits its budget —
// none of it belongs in the middle of an answer. A job only runs when the runner is told the
// prompt is idle, one at a time, with a deadline, and a job that would touch anything outside
// the state folder is never started on its own: it waits to be asked for by name.
import fs from "node:fs/promises";
import path from "node:path";
import { projectDirOf, displayOf } from "./memory.js";

export const DIR_NAME = "jobs";
export const STATE_FILE = "state.json";
export const STATE_VERSION = 1;
export const WHENS = ["idle", "interval", "daily", "exit", "manual"];
// Twenty seconds of quiet is long enough that the person has stopped typing, short enough
// that a job still gets its turn between two questions.
export const DEFAULT_IDLE_MS = 20_000;
export const DEFAULT_COOLDOWN_MS = 5 * 60_000;
export const DEFAULT_INTERVAL_MS = 30 * 60_000;
export const DEFAULT_TIMEOUT_MS = 60_000;
export const DEFAULT_TICK_MS = 5_000;
export const DEFAULT_DAILY_AT = "03:00";
export const MAX_HISTORY = 40;
export const MAX_NOTICES = 12;
export const NAME_LIMIT = 40;

const collapse = (value) => String(value ?? "").replace(/\s+/g, " ").trim();
const clamp = (value, low, high, fallback) => {
  const wanted = Number(value);
  if (!Number.isFinite(wanted)) return fallback;
  return Math.min(high, Math.max(low, Math.floor(wanted)));
};
const isPlainObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);

export function jobsDirOf(workspace, config) {
  return path.join(projectDirOf(workspace, config), DIR_NAME);
}

// A job is named the way a command is named, because that is how a person will ask for it.
export function checkJobName(name) {
  const value = collapse(name).toLowerCase();
  if (!value) return { ok: false, error: "A job needs a name." };
  if (value.length > NAME_LIMIT) return { ok: false, error: `A job name is at most ${NAME_LIMIT} characters.` };
  if (!/^[a-z][a-z0-9-]*$/.test(value)) return { ok: false, error: "A job name is lower-case letters, digits and hyphens, starting with a letter." };
  return { ok: true, name: value };
}

export function minutesOf(at) {
  const match = /^(\d{1,2}):(\d{2})$/.exec(collapse(at));
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) return null;
  return hour * 60 + minute;
}

const timeOf = (minutes) => `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;

// One unit of background work, with every dial given a sane value rather than left undefined,
// so a job written in three lines still behaves like the built-in ones.
export function defineJob(spec = {}) {
  const named = checkJobName(spec?.name);
  if (!named.ok) return null;
  if (typeof spec.run !== "function") return null;
  const when = WHENS.includes(spec.when) ? spec.when : "manual";
  const minutes = minutesOf(spec.at);
  return {
    name: named.name,
    title: collapse(spec.title) || named.name,
    when,
    // How long the prompt must have been quiet before an idle job may start.
    afterMs: clamp(spec.afterMs, 250, 3_600_000, DEFAULT_IDLE_MS),
    // The soonest this job may run again, whatever the trigger says.
    everyMs: clamp(spec.everyMs, 250, 86_400_000, when === "interval" ? DEFAULT_INTERVAL_MS : DEFAULT_COOLDOWN_MS),
    at: minutes === null ? DEFAULT_DAILY_AT : timeOf(minutes),
    timeoutMs: clamp(spec.timeoutMs, 250, 600_000, DEFAULT_TIMEOUT_MS),
    // A safe job reads the project and writes only inside the state folder. Anything else is
    // never started on a timer; it has to be asked for.
    safe: spec.safe !== false,
    run: spec.run,
  };
}

export function describeWhen(job) {
  if (!job) return "";
  const seconds = Math.round(job.afterMs / 1000);
  const minutes = Math.round(job.everyMs / 60_000);
  const often = job.everyMs >= 60_000 ? `${minutes} ${minutes === 1 ? "minute" : "minutes"}` : `${Math.round(job.everyMs / 1000)} seconds`;
  if (job.when === "idle") {
    const gap = job.everyMs >= 60_000 ? `, and at most every ${often}` : "";
    return `when nothing has happened for ${seconds} ${seconds === 1 ? "second" : "seconds"}${gap}`;
  }
  if (job.when === "interval") return `every ${often}`;
  if (job.when === "daily") return `once a day at ${job.at}`;
  if (job.when === "exit") return "when the session ends";
  return "only when you ask for it";
}

// The local day a moment falls in, as YYYY-MM-DD. A daily job is "once today", and today is
// the day the person is having, not the day in London.
export function dayOf(at) {
  const when = new Date(at);
  if (Number.isNaN(when.getTime())) return "";
  return `${when.getFullYear()}-${String(when.getMonth() + 1).padStart(2, "0")}-${String(when.getDate()).padStart(2, "0")}`;
}

export function minutesInto(at) {
  const when = new Date(at);
  if (Number.isNaN(when.getTime())) return 0;
  return when.getHours() * 60 + when.getMinutes();
}

export function emptyRow() {
  return { lastAt: 0, lastMs: 0, runs: 0, fails: 0, ok: true, note: "", day: "" };
}

// Whether a job may start right now, and if not, the reason in the words the report will use.
// Nothing here reads the clock or the disk, so every case in the tests is one call.
export function dueFor(job, row = emptyRow(), { at = Date.now(), idleMs = 0, reason = "tick" } = {}) {
  if (!job || typeof job.run !== "function") return { due: false, why: "this job has nothing to run" };
  const last = Number(row?.lastAt) || 0;
  const since = at - last;
  if (reason === "exit") {
    if (job.when !== "exit") return { due: false, why: "not something to do on the way out" };
    return last && dayOf(last) === dayOf(at) && since < job.everyMs
      ? { due: false, why: "already done this session" }
      : { due: true, why: "the session is ending" };
  }
  if (job.when === "exit") return { due: false, why: "waits for the session to end" };
  if (job.when === "manual") return { due: false, why: "only when you ask for it" };
  if (last && since < job.everyMs) {
    const minutes = Math.max(1, Math.round((job.everyMs - since) / 60_000));
    return { due: false, why: `ran recently; not again for about ${minutes} ${minutes === 1 ? "minute" : "minutes"}` };
  }
  if (job.when === "idle") {
    if (idleMs < job.afterMs) {
      const seconds = Math.max(1, Math.round((job.afterMs - idleMs) / 1000));
      return { due: false, why: `waiting for ${seconds} more ${seconds === 1 ? "second" : "seconds"} of quiet` };
    }
    return { due: true, why: "the prompt has been quiet long enough" };
  }
  if (job.when === "interval") return { due: true, why: "its turn has come round" };
  if (job.when === "daily") {
    const target = minutesOf(job.at) ?? 0;
    if (row?.day === dayOf(at)) return { due: false, why: "already done today" };
    if (minutesInto(at) < target) return { due: false, why: `not until ${job.at}` };
    return { due: true, why: `it is past ${job.at} and today's run has not happened` };
  }
  return { due: false, why: "nothing triggers this job" };
}

// When a job will next come round, for the report. An idle job has no answer to this: it
// depends on when the person stops typing, and saying "in 5 minutes" would be a guess.
export function nextRunAt(job, row = emptyRow(), { at = Date.now() } = {}) {
  if (!job) return null;
  const last = Number(row?.lastAt) || 0;
  if (job.when === "interval") return last ? last + job.everyMs : at;
  if (job.when === "daily") {
    const target = minutesOf(job.at) ?? 0;
    const midnight = new Date(at);
    midnight.setHours(0, 0, 0, 0);
    const todayAt = midnight.getTime() + target * 60_000;
    if (row?.day !== dayOf(at) && todayAt <= at) return at;
    return todayAt > at ? todayAt : todayAt + 86_400_000;
  }
  return null;
}

export function agoOf(then, at = Date.now()) {
  const last = Number(then) || 0;
  if (!last) return "never";
  const seconds = Math.max(0, Math.round((at - last) / 1000));
  if (seconds < 45) return "just now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} ${minutes === 1 ? "minute" : "minutes"} ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 36) return `${hours} ${hours === 1 ? "hour" : "hours"} ago`;
  const days = Math.round(hours / 24);
  return `${days} ${days === 1 ? "day" : "days"} ago`;
}

export function inOf(when, at = Date.now()) {
  const target = Number(when) || 0;
  if (!target) return "";
  const seconds = Math.round((target - at) / 1000);
  if (seconds <= 5) return "any moment now";
  if (seconds < 90) return `in ${seconds} seconds`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 90) return `in ${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
  const hours = Math.round(minutes / 60);
  return `in ${hours} ${hours === 1 ? "hour" : "hours"}`;
}

async function readJson(file) {
  try {
    return JSON.parse(await fs.readFile(file, "utf8"));
  } catch {
    return null;
  }
}

async function writeJson(file, data) {
  const text = `${JSON.stringify(data, null, 2)}\n`;
  const temp = `${file}.${Date.now().toString(36)}.tmp`;
  try {
    await fs.writeFile(temp, text, "utf8");
    await fs.rename(temp, file);
  } catch {
    await fs.rm(temp, { force: true }).catch(() => {});
    await fs.writeFile(file, text, "utf8");
  }
  return Buffer.byteLength(text, "utf8");
}

export function emptyState() {
  return { v: STATE_VERSION, off: [], runs: {}, history: [] };
}

export function reviveState(data) {
  if (!isPlainObject(data) || data.v !== STATE_VERSION) return emptyState();
  const runs = {};
  if (isPlainObject(data.runs)) {
    for (const [name, row] of Object.entries(data.runs)) {
      if (!isPlainObject(row)) continue;
      runs[name] = {
        lastAt: Number(row.lastAt) || 0,
        lastMs: Number(row.lastMs) || 0,
        runs: Number(row.runs) || 0,
        fails: Number(row.fails) || 0,
        ok: row.ok !== false,
        note: collapse(row.note),
        day: typeof row.day === "string" ? row.day : "",
      };
    }
  }
  return {
    v: STATE_VERSION,
    off: Array.isArray(data.off) ? [...new Set(data.off.filter((name) => typeof name === "string"))] : [],
    runs,
    history: Array.isArray(data.history) ? data.history.filter(isPlainObject).slice(-MAX_HISTORY) : [],
  };
}

// A job that will not stop is a job that has failed. The deadline aborts the signal it was
// given and stops waiting; a job that ignores its signal is abandoned rather than killed,
// because the alternative is a half-finished write. This timer is deliberately not unref'd:
// it has to be able to wake a process that is waiting on nothing else.
function withDeadline(work, ms, controller) {
  let timer = null;
  const deadline = new Promise((resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      const spent = ms >= 1000 ? `${Math.round(ms / 1000)} seconds` : `${ms}ms`;
      reject(new Error(`it was still going after ${spent} and was stopped`));
    }, ms);
  });
  return Promise.race([work, deadline]).finally(() => clearTimeout(timer));
}

export function jobsAllowedBy(config) {
  return config?.jobs !== false && config?.jobsEnabled !== false;
}

export function idleMsOf(config) {
  const wanted = Number(config?.jobsIdleMs);
  return Number.isFinite(wanted) && wanted >= 250 ? Math.floor(wanted) : 0;
}

// The runner holds the jobs, remembers when each last ran, and is driven from outside: the
// REPL says how long the prompt has been quiet and whether a turn is in flight. Nothing here
// starts a timer of its own unless start() is called.
export async function createJobRunner({ workspace = null, config = {}, jobs = [], idle = null, busy = null, onNotice = null } = {}) {
  const dir = jobsDirOf(workspace, config);
  const file = path.join(dir, STATE_FILE);
  const problems = [];
  const registry = new Map();
  const pending = [];
  const allowed = jobsAllowedBy(config);
  const idleOverride = idleMsOf(config);
  let enabled = true;
  let state = null;
  let running = "";
  let timer = null;
  const note = (message) => {
    if (!problems.includes(message)) problems.push(message);
  };

  try {
    await fs.mkdir(dir, { recursive: true });
  } catch (error) {
    enabled = false;
    note(`Background work is off: ${dir} could not be created (${error.code || error.message}).`);
  }

  // Everything goes through defineJob, including a job that has already been through it: it
  // copies and clamps the same fields either way, so there is one shape in the registry.
  function register(spec) {
    const job = defineJob(spec);
    if (!job) return { ok: false, error: "A job needs a name and something to run." };
    if (registry.has(job.name)) return { ok: false, error: `There is already a job called ${job.name}.` };
    registry.set(job.name, job);
    return { ok: true, job };
  }

  for (const spec of Array.isArray(jobs) ? jobs : []) {
    const added = register(spec);
    if (!added.ok) note(`A job was not registered: ${added.error}`);
  }

  async function load() {
    if (state) return state;
    state = enabled ? reviveState(await readJson(file)) : emptyState();
    return state;
  }

  async function save() {
    if (!enabled) return 0;
    try {
      return await writeJson(file, state || emptyState());
    } catch (error) {
      note(`What the jobs have done could not be saved: ${error.code || error.message}.`);
      return 0;
    }
  }

  const list = () => [...registry.values()];
  const get = (name) => registry.get(collapse(name).toLowerCase()) || null;
  const rowOf = (name) => (state?.runs?.[name] ? { ...emptyRow(), ...state.runs[name] } : emptyRow());
  const isOff = (name) => Boolean(state?.off?.includes(name)) || Boolean(config?.jobsOff?.includes?.(name));
  // One setting can lengthen or shorten the quiet an idle job waits for, so a slow machine
  // can keep the background out of the way without editing any job.
  const effective = (job) => (idleOverride && job.when === "idle" ? { ...job, afterMs: idleOverride } : job);

  function pushNotice(entry) {
    pending.push(entry);
    while (pending.length > MAX_NOTICES) pending.shift();
    if (onNotice) {
      try {
        onNotice(entry);
      } catch {
        // A listener that throws is not allowed to fail the job that told it something.
      }
    }
  }

  // What the background has to say, handed over once. The REPL prints these between turns, so
  // reading them empties the queue.
  function notices({ clear = true } = {}) {
    const out = pending.slice();
    if (clear) pending.length = 0;
    return out;
  }

  // One job, run to the end or to its deadline. Two jobs never overlap: the second is told
  // what is already running instead of being queued behind it, because by the time the first
  // finishes the prompt may not be idle any more.
  async function runOne(name, { at = Date.now(), reason = "asked", force = false } = {}) {
    const job = typeof name === "string" ? get(name) : name;
    if (!job) return { ok: false, name: collapse(name), error: "There is no job by that name." };
    if (!enabled) return { ok: false, name: job.name, error: problems[0] || "Background work is off." };
    if (running) return { ok: false, name: job.name, skipped: "busy", error: `${running} is already running.` };
    if (!job.safe && !force) {
      return { ok: false, name: job.name, skipped: "needs asking", error: `${job.name} does more than tidy the state folder, so it runs only when you ask for it by name.` };
    }
    // Claimed before the first await, so a second caller in the same tick sees it taken.
    running = job.name;
    await load();
    const started = Date.now();
    const controller = new AbortController();
    const lines = [];
    const said = [];
    const context = {
      at,
      reason,
      config,
      workspace,
      signal: controller.signal,
      log: (line) => {
        const text = collapse(line);
        if (text) lines.push(text);
      },
      notice: (text) => {
        const message = collapse(text);
        if (message) said.push(message);
      },
    };
    let ok = true;
    let text = "";
    let error = "";
    try {
      const result = await withDeadline(Promise.resolve().then(() => job.run(context)), job.timeoutMs, controller);
      if (typeof result === "string") text = collapse(result);
      else if (isPlainObject(result)) {
        text = collapse(result.note);
        if (result.ok === false) ok = false;
        for (const one of Array.isArray(result.notices) ? result.notices : []) {
          const message = collapse(one);
          if (message) said.push(message);
        }
      }
    } catch (failure) {
      ok = false;
      error = collapse(failure?.message) || "it failed";
      text = error;
    } finally {
      running = "";
    }
    const ms = Date.now() - started;
    const row = rowOf(job.name);
    state.runs[job.name] = {
      lastAt: at,
      lastMs: ms,
      runs: row.runs + 1,
      fails: row.fails + (ok ? 0 : 1),
      ok,
      note: text,
      day: dayOf(at),
    };
    state.history.push({ at: new Date(at).toISOString(), name: job.name, ok, ms, note: text });
    while (state.history.length > MAX_HISTORY) state.history.shift();
    for (const message of said) pushNotice({ job: job.name, title: job.title, text: message, at: new Date(at).toISOString() });
    await save();
    return { ok, name: job.name, title: job.title, ms, note: text, error, notices: said, log: lines, row: state.runs[job.name] };
  }

  // A tick is an offer, not a promise. It runs what is due, at most a couple of jobs, and
  // returns why everything else was left alone so /jobs can explain itself.
  async function tick({ at = Date.now(), idleMs = null, busy: occupied = null, reason = "tick", limit = 2 } = {}) {
    const answer = { ran: [], skipped: [], reason, off: false, busy: false };
    if (!enabled || !allowed) {
      answer.off = true;
      answer.why = enabled ? "background work is switched off in the settings" : problems[0] || "the jobs folder could not be made";
      return answer;
    }
    const quiet = Number.isFinite(Number(idleMs)) ? Math.max(0, Number(idleMs)) : Number(idle?.()) || 0;
    const taken = typeof occupied === "boolean" ? occupied : Boolean(busy?.());
    if (taken || running) {
      answer.busy = true;
      answer.why = running ? `${running} is still running` : "there is a turn in flight";
      return answer;
    }
    await load();
    for (const job of list()) {
      if (answer.ran.length >= Math.max(1, clamp(limit, 1, 20, 2))) break;
      if (isOff(job.name)) {
        answer.skipped.push({ name: job.name, why: "switched off" });
        continue;
      }
      if (!job.safe) {
        answer.skipped.push({ name: job.name, why: "only when you ask for it" });
        continue;
      }
      const verdict = dueFor(effective(job), rowOf(job.name), { at, idleMs: quiet, reason });
      if (!verdict.due) {
        answer.skipped.push({ name: job.name, why: verdict.why });
        continue;
      }
      answer.ran.push(await runOne(job, { at, reason }));
    }
    return answer;
  }

  // The only timer in the module, and it does not hold the process open. The REPL can also
  // drive tick() itself, which is what the tests do.
  function start({ everyMs = DEFAULT_TICK_MS } = {}) {
    if (timer || !enabled || !allowed) return { ok: false, running: Boolean(timer) };
    const gap = clamp(everyMs, 250, 600_000, DEFAULT_TICK_MS);
    timer = setInterval(() => {
      tick({}).catch((failure) => note(`A background job failed unexpectedly: ${collapse(failure?.message)}.`));
    }, gap);
    if (timer?.unref) timer.unref();
    return { ok: true, everyMs: gap };
  }

  function stop() {
    if (!timer) return { ok: false };
    clearInterval(timer);
    timer = null;
    return { ok: true };
  }

  async function setOff(name, off) {
    const job = get(name);
    if (!job) return { ok: false, error: "There is no job by that name." };
    await load();
    const kept = state.off.filter((one) => one !== job.name);
    state.off = off ? [...kept, job.name] : kept;
    await save();
    return { ok: true, name: job.name, off: state.off.includes(job.name) };
  }

  async function report({ at = Date.now() } = {}) {
    await load();
    const rows = list().map((job) => {
      const row = rowOf(job.name);
      const off = isOff(job.name);
      const verdict = dueFor(effective(job), row, { at, idleMs: Number(idle?.()) || 0 });
      const next = nextRunAt(job, row, { at });
      return {
        name: job.name,
        title: job.title,
        when: job.when,
        whenText: describeWhen(effective(job)),
        safe: job.safe,
        off,
        due: !off && job.safe && verdict.due,
        why: off ? "switched off" : verdict.why,
        next,
        nextText: off ? "" : inOf(next, at),
        lastAt: row.lastAt,
        lastText: agoOf(row.lastAt, at),
        lastMs: row.lastMs,
        ok: row.ok,
        runs: row.runs,
        fails: row.fails,
        note: row.note,
      };
    });
    return {
      dir,
      file,
      rel: displayOf(workspace, config, file),
      enabled,
      allowed,
      problems: problems.slice(),
      running,
      ticking: Boolean(timer),
      idleMs: idleOverride,
      jobs: rows,
      pending: pending.slice(),
      history: [...(state.history || [])].reverse(),
    };
  }

  async function forget() {
    state = emptyState();
    pending.length = 0;
    if (!enabled) return { ok: false, removed: false, file };
    const existed = await fs.stat(file).then(() => true).catch(() => false);
    await fs.rm(file, { force: true }).catch(() => {});
    return { ok: true, removed: existed, file };
  }

  await load();

  return {
    dir,
    file,
    rel: displayOf(workspace, config, file),
    get enabled() { return enabled; },
    get allowed() { return allowed; },
    get problems() { return problems.slice(); },
    get running() { return running; },
    get ticking() { return Boolean(timer); },
    jobs: list,
    get,
    register,
    remove: (name) => registry.delete(collapse(name).toLowerCase()),
    run: runOne,
    tick,
    start,
    stop,
    notices,
    enable: (name) => setOff(name, false),
    disable: (name) => setOff(name, true),
    report,
    forget,
    state: () => (state ? JSON.parse(JSON.stringify(state)) : emptyState()),
  };
}

// The jobs this project ships with. Each one is only defined if the thing it works on was
// handed in, so a runner built without recall simply has no recall job rather than a job that
// fails every time it runs. None of them changes a file the user wrote: the first two keep the
// state folder current, the third only looks and reports, and the fourth runs a command and so
// is never started on its own.
export function builtinJobs({ recall = null, learning = null, soul = null, memoryReport = null, verify = null } = {}) {
  const jobs = [];

  if (recall) {
    jobs.push(defineJob({
      name: "recall-index",
      title: "Keep the search over past sessions up to date",
      when: "idle",
      everyMs: 5 * 60_000,
      timeoutMs: 30_000,
      run: async () => {
        if (!recall.enabled) return "past sessions cannot be searched in this project";
        const stale = await recall.staleness();
        if (stale.fresh) return "already covers every session";
        const done = await recall.refresh({});
        return `${done.indexed} indexed, ${done.removed} dropped, ${done.docs} passages in all`;
      },
    }));
  }

  if (learning || soul) {
    jobs.push(defineJob({
      name: "learn-review",
      title: "Look over what this project keeps doing, and offer it back",
      when: "idle",
      everyMs: 20 * 60_000,
      timeoutMs: 30_000,
      run: async () => {
        const notices = [];
        let knacks = 0;
        let lines = 0;
        if (learning?.enabled) knacks = (await learning.propose({})).length;
        if (soul?.enabled) {
          const profile = learning?.enabled ? await learning.profile() : null;
          lines = (await soul.propose({ profile })).length;
        }
        if (knacks) notices.push(`This project has repeated itself ${knacks === 1 ? "once" : `${knacks} ways`} often enough to be worth writing down. Run /learn show to see ${knacks === 1 ? "it" : "them"}.`);
        if (lines) notices.push(`There ${lines === 1 ? "is 1 line" : `are ${lines} lines`} waiting for you to accept or refuse. Run /soul pending to see ${lines === 1 ? "it" : "them"}.`);
        return { note: `${knacks} playbooks and ${lines} lines suggested`, notices };
      },
    }));
  }

  if (memoryReport) {
    jobs.push(defineJob({
      name: "memory-budget",
      title: "Check that project memory still fits the room it is given",
      when: "daily",
      at: "09:00",
      timeoutMs: 15_000,
      run: async () => {
        const report = await memoryReport();
        const size = `${report.tokens} tokens against a budget of ${report.budget}`;
        if (!report.overBudget) return `memory is ${size}`;
        return {
          note: `memory is over budget: ${size}`,
          notices: [`Project memory is ${size}, so the oldest of it is being left out of the prompt. Run /memory to see which files are the largest.`],
        };
      },
    }));
  }

  if (verify) {
    jobs.push(defineJob({
      name: "verify",
      title: "Run the project's own check in the background",
      when: "interval",
      everyMs: 30 * 60_000,
      timeoutMs: 300_000,
      // It runs a command, so it is never started on a timer without being asked for.
      safe: false,
      run: async (context) => {
        const done = await verify({ signal: context.signal });
        const command = collapse(done?.command) || "the check";
        if (done?.ok) return `${command} passed`;
        return {
          ok: false,
          note: `${command} failed`,
          notices: [`${command} is failing as of ${new Date(context.at).toLocaleTimeString()}. Nothing has been changed.`],
        };
      },
    }));
  }

  return jobs.filter(Boolean);
}

export default {
  createJobRunner, defineJob, builtinJobs, jobsDirOf, checkJobName, dueFor, nextRunAt, describeWhen,
  emptyRow, emptyState, reviveState, minutesOf, minutesInto, dayOf, agoOf, inOf, jobsAllowedBy, idleMsOf,
  DIR_NAME, STATE_FILE, STATE_VERSION, WHENS, DEFAULT_IDLE_MS, DEFAULT_COOLDOWN_MS, DEFAULT_INTERVAL_MS,
  DEFAULT_TIMEOUT_MS, DEFAULT_TICK_MS, DEFAULT_DAILY_AT, MAX_HISTORY, MAX_NOTICES,
};
