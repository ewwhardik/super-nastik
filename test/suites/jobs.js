// Jobs: the work that happens when nobody is waiting. Every case builds a throwaway project,
// drives the runner by hand rather than by the clock, and asserts on the words a person would
// read in /jobs.
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  DEFAULT_IDLE_MS,
  DEFAULT_INTERVAL_MS,
  DEFAULT_TIMEOUT_MS,
  MAX_HISTORY,
  STATE_VERSION,
  agoOf,
  builtinJobs,
  checkJobName,
  createJobRunner,
  dayOf,
  defineJob,
  describeWhen,
  dueFor,
  emptyRow,
  emptyState,
  idleMsOf,
  inOf,
  jobsAllowedBy,
  jobsDirOf,
  minutesInto,
  minutesOf,
  nextRunAt,
  reviveState,
} from "../../src/jobs.js";

const AT = Date.parse("2026-05-05T10:00:00.000Z");
// A local moment, so the tests mean the same thing in every timezone.
const LOCAL = (hour, minute = 0, day = 5) => new Date(2026, 4, day, hour, minute, 0, 0).getTime();

async function fixture(createWorkspace, { config: extra = {}, jobs = [], idle = null, busy = null } = {}) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "nastik-jobs-"));
  const project = path.join(base, "project");
  await fs.mkdir(project, { recursive: true });
  const stateDir = path.join(project, ".super-nastik");
  const workspace = await createWorkspace([project], { stateDir });
  const config = { paths: { projectDir: stateDir }, ...extra };
  const runner = await createJobRunner({ workspace, config, jobs, idle, busy });
  return {
    base,
    project,
    stateDir,
    workspace,
    config,
    runner,
    again: (more = {}) => createJobRunner({ workspace, config, jobs, ...more }),
    cleanup: () => fs.rm(base, { recursive: true, force: true }),
  };
}

const counter = () => {
  const seen = { count: 0, last: 0 };
  return { seen, run: (context) => { seen.count += 1; seen.last = context.at; return `done ${seen.count}`; } };
};

export default function register(test, { assert, createWorkspace }) {
  test("a job is named like a command, and given every dial a value", () => {
    assert.deepEqual(checkJobName("  Recall-Index "), { ok: true, name: "recall-index" });
    assert.match(checkJobName("no spaces here").error, /lower-case letters, digits and hyphens/);
    assert.match(checkJobName("9lives").error, /starting with a letter/);
    assert.match(checkJobName("").error, /needs a name/);
    assert.match(checkJobName("x".repeat(41)).error, /at most 40 characters/);

    const job = defineJob({ name: "tidy", run: () => "done" });
    assert.equal(job.title, "tidy", "a job with no title is known by its name");
    assert.equal(job.when, "manual", "a job with no trigger waits to be asked for");
    assert.equal(job.afterMs, DEFAULT_IDLE_MS);
    assert.equal(job.timeoutMs, DEFAULT_TIMEOUT_MS);
    assert.equal(job.at, "03:00");
    assert.equal(job.safe, true);
    assert.equal(defineJob({ name: "interval-one", when: "interval", run: () => {} }).everyMs, DEFAULT_INTERVAL_MS);
    assert.equal(defineJob({ name: "clamped", when: "idle", afterMs: 1, run: () => {} }).afterMs, 250, "a dial is clamped, not refused");
    assert.equal(defineJob({ name: "clock", when: "daily", at: "7:5", run: () => {} }).at, "03:00", "a time that is not a time falls back");
    assert.equal(defineJob({ name: "clock", when: "daily", at: "7:05", run: () => {} }).at, "07:05");
    assert.equal(defineJob({ name: "nope" }), null, "a job with nothing to run is not a job");
    assert.equal(defineJob({ name: "No Spaces", run: () => {} }), null);

    const twice = defineJob(defineJob({ name: "again", when: "daily", at: "07:05", safe: false, everyMs: 1234, run: () => {} }));
    assert.deepEqual(
      { when: twice.when, at: twice.at, safe: twice.safe, everyMs: twice.everyMs },
      { when: "daily", at: "07:05", safe: false, everyMs: 1234 },
      "defining a job twice does not change it",
    );
  });

  test("when a job runs is said in words, not in milliseconds", () => {
    assert.equal(minutesOf("03:00"), 180);
    assert.equal(minutesOf("24:00"), null);
    assert.equal(minutesOf("nonsense"), null);
    assert.equal(dayOf(LOCAL(23, 30)), "2026-05-05");
    assert.equal(dayOf("not a date"), "");
    assert.equal(minutesInto(LOCAL(9, 30)), 570);

    const idle = defineJob({ name: "a", when: "idle", afterMs: 20_000, everyMs: 300_000, run: () => {} });
    assert.equal(describeWhen(idle), "when nothing has happened for 20 seconds, and at most every 5 minutes");
    assert.equal(describeWhen(defineJob({ name: "b", when: "interval", everyMs: 1_800_000, run: () => {} })), "every 30 minutes");
    assert.equal(describeWhen(defineJob({ name: "c", when: "interval", everyMs: 30_000, run: () => {} })), "every 30 seconds");
    assert.equal(describeWhen(defineJob({ name: "d", when: "daily", at: "09:00", run: () => {} })), "once a day at 09:00");
    assert.equal(describeWhen(defineJob({ name: "e", when: "exit", run: () => {} })), "when the session ends");
    assert.equal(describeWhen(defineJob({ name: "f", run: () => {} })), "only when you ask for it");
    assert.equal(describeWhen(null), "");

    assert.equal(agoOf(0), "never");
    assert.equal(agoOf(AT - 10_000, AT), "just now");
    assert.equal(agoOf(AT - 600_000, AT), "10 minutes ago");
    assert.equal(agoOf(AT - 7_200_000, AT), "2 hours ago");
    assert.equal(agoOf(AT - 3 * 86_400_000, AT), "3 days ago");
    assert.equal(inOf(0), "");
    assert.equal(inOf(AT + 2000, AT), "any moment now");
    assert.equal(inOf(AT + 30_000, AT), "in 30 seconds");
    assert.equal(inOf(AT + 600_000, AT), "in 10 minutes");
    assert.equal(inOf(AT + 7_200_000, AT), "in 2 hours");
  });

  test("whether a job may start is decided in one call, with the reason it gives back", () => {
    const idle = defineJob({ name: "idle-one", when: "idle", afterMs: 20_000, everyMs: 300_000, run: () => {} });
    assert.deepEqual(dueFor(idle, emptyRow(), { at: AT, idleMs: 1000 }), { due: false, why: "waiting for 19 more seconds of quiet" });
    assert.equal(dueFor(idle, emptyRow(), { at: AT, idleMs: 30_000 }).due, true);
    const justRan = { ...emptyRow(), lastAt: AT - 60_000 };
    assert.deepEqual(dueFor(idle, justRan, { at: AT, idleMs: 30_000 }), { due: false, why: "ran recently; not again for about 4 minutes" });

    const every = defineJob({ name: "every-one", when: "interval", everyMs: 600_000, run: () => {} });
    assert.equal(dueFor(every, emptyRow(), { at: AT }).due, true, "a job that has never run is due");
    assert.equal(dueFor(every, { ...emptyRow(), lastAt: AT - 599_000 }, { at: AT }).due, false);
    assert.equal(dueFor(every, { ...emptyRow(), lastAt: AT - 601_000 }, { at: AT }).due, true);

    const daily = defineJob({ name: "daily-one", when: "daily", at: "09:00", run: () => {} });
    assert.deepEqual(dueFor(daily, emptyRow(), { at: LOCAL(8, 30) }), { due: false, why: "not until 09:00" });
    assert.equal(dueFor(daily, emptyRow(), { at: LOCAL(9, 30) }).due, true);
    const doneToday = { ...emptyRow(), lastAt: LOCAL(9, 5), day: dayOf(LOCAL(9, 5)) };
    assert.deepEqual(dueFor(daily, doneToday, { at: LOCAL(20) }), { due: false, why: "already done today" });
    assert.equal(dueFor(daily, doneToday, { at: LOCAL(9, 30, 6) }).due, true, "tomorrow is a new day");

    const parting = defineJob({ name: "exit-one", when: "exit", run: () => {} });
    assert.deepEqual(dueFor(parting, emptyRow(), { at: AT }), { due: false, why: "waits for the session to end" });
    assert.equal(dueFor(parting, emptyRow(), { at: AT, reason: "exit" }).due, true);
    assert.equal(dueFor(idle, emptyRow(), { at: AT, idleMs: 99_000, reason: "exit" }).due, false, "and the rest are not hurried on the way out");
    assert.deepEqual(dueFor(defineJob({ name: "asked", run: () => {} }), emptyRow(), { at: AT }), { due: false, why: "only when you ask for it" });
    assert.equal(dueFor(null).due, false);
    assert.equal(dueFor({ when: "idle" }).why, "this job has nothing to run");

    assert.equal(nextRunAt(every, { ...emptyRow(), lastAt: AT }, { at: AT }), AT + 600_000);
    assert.equal(nextRunAt(every, emptyRow(), { at: AT }), AT, "a job that has never run is due now");
    assert.equal(nextRunAt(daily, doneToday, { at: LOCAL(20) }), LOCAL(9, 0, 6), "once today is done, the answer is tomorrow");
    assert.equal(nextRunAt(daily, emptyRow(), { at: LOCAL(6) }), LOCAL(9), "and before the hour, it is today");
    assert.equal(nextRunAt(idle, emptyRow(), { at: AT }), null, "when the person will stop typing is not something to guess at");
    assert.equal(nextRunAt(null), null);
  });

  test("what the runner remembers survives a bad file and a new version", () => {
    assert.deepEqual(reviveState(null), emptyState());
    assert.deepEqual(reviveState({ v: STATE_VERSION + 1, runs: { a: { runs: 9 } } }), emptyState());
    const kept = reviveState({
      v: STATE_VERSION,
      off: ["verify", "verify", 7],
      runs: { tidy: { lastAt: "nonsense", runs: 3, ok: false, note: "  spaced   out ", day: "2026-05-05" }, bad: 7 },
      history: Array.from({ length: MAX_HISTORY + 10 }, (_, index) => ({ name: "tidy", at: String(index) })),
    });
    assert.deepEqual(kept.off, ["verify"], "a name twice is one name, and a number is not a name");
    assert.deepEqual(kept.runs.tidy, { lastAt: 0, lastMs: 0, runs: 3, fails: 0, ok: false, note: "spaced out", day: "2026-05-05" });
    assert.equal("bad" in kept.runs, false);
    assert.equal(kept.history.length, MAX_HISTORY, "the history is a tail, not a diary");
    assert.equal(kept.history[0].at, "10");
    assert.equal(jobsAllowedBy({}), true);
    assert.equal(jobsAllowedBy({ jobs: false }), false);
    assert.equal(jobsAllowedBy({ jobsEnabled: false }), false);
    assert.equal(idleMsOf({}), 0);
    assert.equal(idleMsOf({ jobsIdleMs: 5000 }), 5000);
    assert.equal(idleMsOf({ jobsIdleMs: 10 }), 0, "a quiet of ten milliseconds is not quiet");
  });

  test("a tick runs what is due, one job at a time, and says why it left the rest alone", async () => {
    const tidy = counter();
    const it = await fixture(createWorkspace, {
      jobs: [
        { name: "tidy", title: "Tidy the state folder", when: "idle", afterMs: 1000, everyMs: 60_000, run: tidy.run },
        { name: "shout", title: "Say something", when: "interval", everyMs: 60_000, run: () => ({ note: "said it", notices: ["there is something worth seeing"] }) },
      ],
    });
    try {
      assert.equal(it.runner.enabled, true);
      assert.equal(it.runner.dir, jobsDirOf(it.workspace, it.config));
      assert.deepEqual(it.runner.jobs().map((job) => job.name), ["tidy", "shout"]);

      const busy = await it.runner.tick({ at: AT, idleMs: 9000, busy: true });
      assert.equal(busy.busy, true);
      assert.equal(busy.ran.length, 0, "nothing runs while a turn is in flight");
      assert.match(busy.why, /turn in flight/);

      const tooSoon = await it.runner.tick({ at: AT, idleMs: 100, limit: 1 });
      assert.deepEqual(tooSoon.ran.map((row) => row.name), ["shout"], "the interval job is due; the idle one is not");
      assert.deepEqual(tooSoon.skipped, [{ name: "tidy", why: "waiting for 1 more second of quiet" }]);

      const quiet = await it.runner.tick({ at: AT, idleMs: 9000 });
      assert.deepEqual(quiet.ran.map((row) => [row.name, row.ok, row.note]), [["tidy", true, "done 1"]]);
      assert.equal(tidy.seen.count, 1);
      assert.equal(tidy.seen.last, AT, "a job is told the moment it is running for");
      assert.match(quiet.skipped[0].why, /ran recently/);

      assert.deepEqual(it.runner.notices().map((row) => row.text), ["there is something worth seeing"]);
      assert.deepEqual(it.runner.notices(), [], "what the background had to say is handed over once");

      const later = await it.runner.tick({ at: AT + 30_000, idleMs: 9000 });
      assert.deepEqual(later.ran, [], "the cooldown holds even when the prompt is quiet");
      const muchLater = await it.runner.tick({ at: AT + 120_000, idleMs: 9000, limit: 5 });
      assert.deepEqual(muchLater.ran.map((row) => row.name), ["tidy", "shout"]);
      assert.equal(tidy.seen.count, 2);
    } finally { await it.cleanup(); }
  });

  test("a job that does more than tidy the state folder waits to be asked for by name", async () => {
    let ran = 0;
    const it = await fixture(createWorkspace, {
      jobs: [{ name: "verify", title: "Run the check", when: "interval", everyMs: 1000, safe: false, run: () => { ran += 1; return "the check passed"; } }],
    });
    try {
      const tick = await it.runner.tick({ at: AT, idleMs: 60_000 });
      assert.deepEqual(tick.ran, []);
      assert.deepEqual(tick.skipped, [{ name: "verify", why: "only when you ask for it" }]);
      assert.equal(ran, 0, "a timer never starts it");

      const refused = await it.runner.run("verify", { at: AT });
      assert.equal(refused.ok, false);
      assert.match(refused.error, /runs only when you ask for it by name/);
      assert.equal(ran, 0);

      const asked = await it.runner.run("verify", { at: AT, force: true });
      assert.equal(asked.ok, true);
      assert.equal(asked.note, "the check passed");
      assert.equal(ran, 1);
      assert.equal((await it.runner.run("nothing-like-it")).error, "There is no job by that name.");
    } finally { await it.cleanup(); }
  });

  test("a failure is counted and kept, and a job that will not stop is stopped", async () => {
    const it = await fixture(createWorkspace, {
      jobs: [
        { name: "bad", title: "Throws", run: () => { throw new Error("it went wrong"); } },
        { name: "slow", title: "Never finishes", timeoutMs: 250, run: () => new Promise(() => {}) },
        { name: "quiet", title: "Says nothing", run: () => undefined },
      ],
    });
    try {
      const failed = await it.runner.run("bad", { at: AT });
      assert.equal(failed.ok, false);
      assert.equal(failed.error, "it went wrong");
      assert.equal(failed.note, "it went wrong", "the last thing that happened is what /jobs shows");

      const stopped = await it.runner.run("slow", { at: AT });
      assert.equal(stopped.ok, false);
      assert.match(stopped.error, /still going after 250ms and was stopped/);

      const nothing = await it.runner.run("quiet", { at: AT });
      assert.equal(nothing.ok, true);
      assert.equal(nothing.note, "", "a job that returns nothing has nothing to report");

      const report = await it.runner.report({ at: AT });
      const rows = new Map(report.jobs.map((row) => [row.name, row]));
      assert.equal(rows.get("bad").fails, 1);
      assert.equal(rows.get("bad").ok, false);
      assert.equal(rows.get("slow").fails, 1);
      assert.equal(rows.get("quiet").ok, true);
      assert.equal(report.history.length, 3);
      assert.deepEqual(report.history.map((row) => row.name), ["quiet", "slow", "bad"], "newest first");
    } finally { await it.cleanup(); }
  });

  test("two jobs never run at once", async () => {
    const it = await fixture(createWorkspace, {
      jobs: [
        { name: "slow", title: "Takes a while", timeoutMs: 5000, run: () => new Promise((resolve) => { setTimeout(() => resolve("finished"), 120); }) },
        { name: "tidy", title: "Tidy", when: "interval", everyMs: 1000, run: () => "tidied" },
      ],
    });
    try {
      const slow = it.runner.run("slow", { at: AT });
      assert.equal(it.runner.running, "slow");
      const tick = await it.runner.tick({ at: AT, idleMs: 60_000 });
      assert.equal(tick.busy, true);
      assert.match(tick.why, /slow is still running/);
      assert.match((await it.runner.run("tidy", { at: AT })).error, /slow is already running/);
      assert.equal((await slow).note, "finished");
      assert.equal(it.runner.running, "");
      assert.equal((await it.runner.tick({ at: AT, idleMs: 60_000 })).ran.length, 1, "and once it is done, the queue moves");
    } finally { await it.cleanup(); }
  });

  test("what has run is remembered between sessions, and a job can be switched off", async () => {
    const jobs = [{ name: "tidy", title: "Tidy", when: "interval", everyMs: 600_000, run: () => "tidied" }];
    const it = await fixture(createWorkspace, { jobs });
    try {
      assert.equal((await it.runner.tick({ at: AT })).ran.length, 1);
      const fresh = await it.again();
      const tick = await fresh.tick({ at: AT + 60_000 });
      assert.deepEqual(tick.ran, [], "a new session does not start the clock again");
      assert.match(tick.skipped[0].why, /ran recently/);
      assert.equal((await fresh.report({ at: AT + 60_000 })).jobs[0].runs, 1);

      assert.deepEqual(await fresh.disable("tidy"), { ok: true, name: "tidy", off: true });
      assert.deepEqual((await fresh.tick({ at: AT + 999_999 })).skipped, [{ name: "tidy", why: "switched off" }]);
      const later = await it.again();
      assert.equal((await later.report({ at: AT })).jobs[0].off, true, "and it stays off");
      assert.deepEqual(await later.enable("tidy"), { ok: true, name: "tidy", off: false });
      assert.equal((await later.tick({ at: AT + 999_999 })).ran.length, 1);
      assert.match((await later.disable("nothing-like-it")).error, /no job by that name/);
    } finally { await it.cleanup(); }
  });

  test("the settings can hold the whole thing back, lengthen the quiet, or single a job out", async () => {
    const jobs = [{ name: "tidy", title: "Tidy", when: "idle", afterMs: 1000, everyMs: 1000, run: () => "tidied" }];
    const off = await fixture(createWorkspace, { jobs, config: { jobs: false } });
    try {
      assert.equal(off.runner.allowed, false);
      const tick = await off.runner.tick({ at: AT, idleMs: 60_000 });
      assert.equal(tick.off, true);
      assert.deepEqual(tick.ran, []);
      assert.match(tick.why, /switched off in the settings/);
      assert.deepEqual(off.runner.start(), { ok: false, running: false }, "and no timer is started either");
      assert.equal((await off.runner.report({ at: AT })).allowed, false);
    } finally { await off.cleanup(); }

    const slower = await fixture(createWorkspace, { jobs, config: { jobsIdleMs: 45_000 } });
    try {
      assert.deepEqual((await slower.runner.tick({ at: AT, idleMs: 20_000 })).skipped, [{ name: "tidy", why: "waiting for 25 more seconds of quiet" }]);
      assert.equal((await slower.runner.tick({ at: AT, idleMs: 50_000 })).ran.length, 1);
      assert.match((await slower.runner.report({ at: AT })).jobs[0].whenText, /45 seconds/);
    } finally { await slower.cleanup(); }

    const named = await fixture(createWorkspace, { jobs, config: { jobsOff: ["tidy"] } });
    try {
      assert.deepEqual((await named.runner.tick({ at: AT, idleMs: 60_000 })).skipped, [{ name: "tidy", why: "switched off" }]);
      assert.equal((await named.runner.report({ at: AT })).jobs[0].off, true);
    } finally { await named.cleanup(); }
  });

  test("the runner can drive itself, and the timer does not hold the process open", async () => {
    let ran = 0;
    const it = await fixture(createWorkspace, {
      jobs: [{ name: "tidy", title: "Tidy", when: "interval", everyMs: 250, run: () => { ran += 1; return `tidied ${ran}`; } }],
      idle: () => 60_000,
      busy: () => false,
    });
    try {
      assert.equal(it.runner.ticking, false);
      const started = it.runner.start({ everyMs: 250 });
      assert.equal(started.ok, true);
      assert.equal(it.runner.ticking, true);
      assert.equal(it.runner.start().ok, false, "starting twice is not two timers");
      const deadline = Date.now() + 4000;
      while (ran < 1 && Date.now() < deadline) await new Promise((resolve) => { setTimeout(resolve, 50); });
      assert.ok(ran >= 1, "the timer ran the job without anyone asking");
      assert.deepEqual(it.runner.stop(), { ok: true });
      assert.equal(it.runner.ticking, false);
      assert.deepEqual(it.runner.stop(), { ok: false });
      await new Promise((resolve) => { setTimeout(resolve, 150); });
      const settled = ran;
      await new Promise((resolve) => { setTimeout(resolve, 400); });
      assert.equal(ran, settled, "and once stopped, it stays stopped");
    } finally { it.runner.stop(); await it.cleanup(); }
  });

  test("the report is what /jobs shows, and forgetting clears the record but not the jobs", async () => {
    const it = await fixture(createWorkspace, {
      jobs: [
        { name: "tidy", title: "Tidy the state folder", when: "idle", afterMs: 20_000, everyMs: 300_000, run: () => "tidied" },
        { name: "checkup", title: "Look at the memory budget", when: "daily", at: "09:00", run: () => "all fine" },
      ],
      idle: () => 0,
    });
    try {
      await it.runner.run("tidy", { at: AT });
      const report = await it.runner.report({ at: AT + 60_000 });
      assert.equal(report.enabled, true);
      assert.equal(report.allowed, true);
      assert.ok(report.rel && !report.rel.startsWith("/"), "the record says where it lives in the project's own terms");
      assert.deepEqual(report.problems, []);
      const rows = new Map(report.jobs.map((row) => [row.name, row]));
      assert.equal(rows.get("tidy").whenText, "when nothing has happened for 20 seconds, and at most every 5 minutes");
      assert.equal(rows.get("tidy").lastText, "1 minute ago");
      assert.equal(rows.get("tidy").note, "tidied");
      assert.equal(rows.get("tidy").nextText, "", "an idle job cannot say when it will next run");
      assert.match(rows.get("tidy").why, /ran recently/);
      assert.equal(rows.get("checkup").lastText, "never");
      assert.equal(rows.get("checkup").whenText, "once a day at 09:00");
      assert.equal(rows.get("checkup").safe, true);

      const gone = await it.runner.forget();
      assert.equal(gone.removed, true);
      const after = await it.runner.report({ at: AT });
      assert.equal(after.jobs.length, 2, "the jobs are still there");
      assert.equal(after.jobs[0].runs, 0, "but nothing has run yet as far as anyone knows");
      assert.deepEqual(after.history, []);
      assert.equal((await it.runner.forget()).removed, false);
    } finally { await it.cleanup(); }
  });

  test("the jobs this project ships with are the ones its own parts need", async () => {
    const calls = { refresh: 0, verify: 0, aborted: null };
    let fresh = false;
    let overBudget = false;
    let passing = true;
    const jobs = builtinJobs({
      recall: {
        enabled: true,
        staleness: async () => ({ fresh }),
        refresh: async () => { calls.refresh += 1; return { indexed: 2, removed: 1, docs: 9 }; },
      },
      learning: { enabled: true, propose: async () => ["one"], profile: async () => ({ languages: [] }) },
      soul: { enabled: true, propose: async () => ["a", "b"] },
      memoryReport: async () => ({ tokens: 900, budget: 1000, overBudget }),
      verify: async ({ signal }) => { calls.verify += 1; calls.aborted = signal?.aborted; return { ok: passing, command: "node test/check.js" }; },
    });
    assert.deepEqual(jobs.map((job) => job.name), ["recall-index", "learn-review", "memory-budget", "verify"]);
    assert.deepEqual(jobs.map((job) => job.safe), [true, true, true, false], "only the one that runs a command waits to be asked");
    assert.deepEqual(builtinJobs({}), [], "a runner built without those parts has no jobs at all");
    assert.deepEqual(builtinJobs({ soul: { enabled: true, propose: async () => [] } }).map((job) => job.name), ["learn-review"]);

    const it = await fixture(createWorkspace, { jobs });
    try {
      assert.equal((await it.runner.run("recall-index", { at: AT })).note, "2 indexed, 1 dropped, 9 passages in all");
      fresh = true;
      assert.equal((await it.runner.run("recall-index", { at: AT + 600_000 })).note, "already covers every session");
      assert.equal(calls.refresh, 1, "an index that already covers every session is not rebuilt");

      const review = await it.runner.run("learn-review", { at: AT });
      assert.equal(review.note, "1 playbooks and 2 lines suggested");
      assert.deepEqual(review.notices, [
        "This project has repeated itself once often enough to be worth writing down. Run /learn show to see it.",
        "There are 2 lines waiting for you to accept or refuse. Run /soul pending to see them.",
      ], "the background says what is waiting; accepting it is still yours to do");

      assert.equal((await it.runner.run("memory-budget", { at: AT })).note, "memory is 900 tokens against a budget of 1000");
      overBudget = true;
      const over = await it.runner.run("memory-budget", { at: AT });
      assert.equal(over.note, "memory is over budget: 900 tokens against a budget of 1000");
      assert.match(over.notices[0], /oldest of it is being left out of the prompt/);

      const refused = await it.runner.run("verify", { at: AT });
      assert.equal(refused.ok, false);
      assert.equal(calls.verify, 0, "the check is not run just because half an hour has passed");
      assert.equal((await it.runner.run("verify", { at: AT, force: true })).note, "node test/check.js passed");
      assert.equal(calls.aborted, false, "and the job is handed a signal it can watch");
      passing = false;
      const failed = await it.runner.run("verify", { at: AT, force: true });
      assert.equal(failed.ok, false);
      assert.equal(failed.note, "node test/check.js failed");
      assert.match(failed.notices[0], /is failing as of .*Nothing has been changed/);
      assert.equal(it.runner.notices().length, 4, "four things happened worth telling you about");
    } finally { await it.cleanup(); }
  });

  test("a folder that cannot be made turns the background off and says so, without throwing", async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), "nastik-jobs-off-"));
    try {
      const blocked = path.join(base, "not-a-folder");
      await fs.writeFile(blocked, "in the way", "utf8");
      let ran = 0;
      const runner = await createJobRunner({
        config: { paths: { projectDir: blocked } },
        jobs: [
          { name: "tidy", title: "Tidy", when: "interval", everyMs: 1000, run: () => { ran += 1; return "tidied"; } },
          { name: "tidy", title: "The same name twice", run: () => "never" },
        ],
      });
      assert.equal(runner.enabled, false);
      assert.ok(runner.problems.some((line) => /could not be created/.test(line)));
      assert.ok(runner.problems.some((line) => /already a job called tidy/.test(line)), "and a job registered twice is reported, not silently dropped");
      assert.equal(runner.jobs().length, 1);

      const tick = await runner.tick({ at: AT, idleMs: 60_000 });
      assert.equal(tick.off, true);
      assert.match(tick.why, /could not be created/);
      const asked = await runner.run("tidy", { at: AT, force: true });
      assert.equal(asked.ok, false);
      assert.match(asked.error, /could not be created/);
      assert.equal(ran, 0, "and nothing ran behind the refusal");
      assert.deepEqual(runner.start(), { ok: false, running: false });
      assert.equal((await runner.forget()).removed, false);

      const report = await runner.report({ at: AT });
      assert.equal(report.enabled, false);
      assert.equal(report.jobs.length, 1, "the job is still listed; it simply never starts");
      assert.deepEqual(report.history, []);
      assert.equal(await fs.readFile(blocked, "utf8"), "in the way", "and nothing of the user's was touched");
    } finally { await fs.rm(base, { recursive: true, force: true }); }
  });
}
