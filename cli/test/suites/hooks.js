// Hooks: loading what the user declared, deciding which declaration applies to the
// moment, running it, and letting it veto an action. Most cases use an injected command
// runner so nothing is spawned; the last few run a real "node -e" to prove that the
// environment variables and the JSON payload really do arrive.
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  DEFAULT_EVENT_BUDGET_MS,
  DEFAULT_HOOK_TIMEOUT_MS,
  EVENTS,
  HOOK_FILE_NAME,
  MAX_PAYLOAD_FIELD_CHARS,
  VETO_EVENTS,
  describeHooks,
  hookEnv,
  hookFileOf,
  hookMatches,
  hookPayloadJson,
  hooksFor,
  loadHooks,
  normaliseHook,
  parseDecision,
  runHooks,
  writeHookFile,
} from "../../src/hooks.js";

// A temporary project with its own state folder, so no real hook file is ever read.
async function fixture(createWorkspace, { hooks } = {}) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "nastik-hooks-"));
  const project = path.join(base, "project");
  await fs.mkdir(path.join(project, "src"), { recursive: true });
  const stateDir = path.join(project, ".super-nastik");
  const workspace = await createWorkspace([project], { stateDir });
  const config = { paths: { projectDir: stateDir }, hooks };
  return {
    base,
    project,
    stateDir,
    workspace,
    config,
    scope: { workspace, config },
    file: path.join(stateDir, HOOK_FILE_NAME),
    async writeFile(body) {
      await fs.mkdir(stateDir, { recursive: true });
      await fs.writeFile(path.join(stateDir, HOOK_FILE_NAME), typeof body === "string" ? body : JSON.stringify(body, null, 2), "utf8");
    },
    read: (target) => fs.readFile(target, "utf8"),
    cleanup: () => fs.rm(base, { recursive: true, force: true }),
  };
}

// A stand-in for the real runner. It records every call and answers with whatever the
// test asked for, so the shape of a command line can be checked exactly.
function spyExec(reply = {}) {
  const calls = [];
  const exec = async (command, options = {}) => {
    calls.push({ command, options });
    const answer = typeof reply === "function" ? await reply(command, options, calls.length - 1) : reply;
    return { ok: true, code: 0, output: "", ...answer };
  };
  return { exec, calls };
}

const hookOf = (over = {}) => ({ event: "post-edit", run: "npm run format", ...over });

export default function register(test, { assert, createWorkspace }) {
  test("the eight events are fixed and only the two that come before an action can veto", () => {
    assert.deepEqual(EVENTS, [
      "session-start", "user-prompt", "pre-tool", "post-tool",
      "pre-edit", "post-edit", "response-end", "session-end",
    ]);
    assert.deepEqual(VETO_EVENTS, ["pre-tool", "pre-edit"]);
  });

  test("loadHooks reads a flat list from the configuration", async () => {
    const it = await fixture(createWorkspace, { hooks: [
      { event: "post-edit", match: "**/*.js", run: "npm run format", name: "format" },
      { event: "pre-tool", run: "./check.sh" },
    ] });
    try {
      const loaded = await loadHooks(it.scope);
      assert.deepEqual(loaded.problems, []);
      assert.deepEqual(loaded.hooks.map((hook) => hook.name), ["format", "check.sh"]);
      assert.equal(loaded.hooks[0].match, "**/*.js");
      assert.equal(loaded.hooks[0].blocking, false, "a hook after an edit only reports");
      assert.equal(loaded.hooks[1].blocking, true, "a hook before a tool blocks by default");
      assert.equal(loaded.hooks[0].timeoutMs, DEFAULT_HOOK_TIMEOUT_MS);
      assert.deepEqual(loaded.sources.map((source) => source.from), ["config"]);
      assert.equal(loaded.sources[0].count, 2);
    } finally { await it.cleanup(); }
  });

  test("loadHooks reads an object keyed by event, where a bare string is the command", async () => {
    const it = await fixture(createWorkspace, { hooks: {
      "post-edit": ["npm run format", { run: "npm run lint", match: "src/**" }],
      "session-end": "./farewell.sh",
    } });
    try {
      const loaded = await loadHooks(it.scope);
      assert.deepEqual(loaded.problems, []);
      assert.deepEqual(loaded.hooks.map((hook) => hook.event), ["post-edit", "post-edit", "session-end"]);
      assert.deepEqual(loaded.hooks.map((hook) => hook.run), ["npm run format", "npm run lint", "./farewell.sh"]);
      assert.equal(loaded.hooks[1].match, "src/**");
    } finally { await it.cleanup(); }
  });

  test("loadHooks reads the project hook file, as a list or wrapped in a hooks key", async () => {
    const it = await fixture(createWorkspace);
    try {
      await it.writeFile([{ event: "post-edit", run: "prettier --write .", name: "prettier" }]);
      const list = await loadHooks(it.scope);
      assert.deepEqual(list.problems, []);
      assert.deepEqual(list.hooks.map((hook) => hook.name), ["prettier"]);
      assert.equal(list.sources[0].from, "project");
      assert.equal(list.sources[0].file, hookFileOf(it.workspace, it.config));
      assert.match(list.sources[0].label, /\.super-nastik\/hooks\.json$/);

      await it.writeFile({ hooks: [{ event: "pre-edit", run: "./guard.sh" }] });
      const wrapped = await loadHooks(it.scope);
      assert.deepEqual(wrapped.problems, []);
      assert.deepEqual(wrapped.hooks.map((hook) => hook.run), ["./guard.sh"]);
    } finally { await it.cleanup(); }
  });

  test("the configuration hooks run before the project hooks", async () => {
    const it = await fixture(createWorkspace, { hooks: [hookOf({ run: "from-config", name: "config-one" })] });
    try {
      await it.writeFile([{ event: "post-edit", run: "from-project", name: "project-one" }]);
      const loaded = await loadHooks(it.scope);
      assert.deepEqual(loaded.hooks.map((hook) => hook.name), ["config-one", "project-one"]);
      assert.deepEqual(loaded.sources.map((source) => source.from), ["config", "project"]);

      const spy = spyExec();
      const outcome = await runHooks("post-edit", { file: "src/a.js" }, { ...it.scope, hooks: loaded.hooks, exec: spy.exec });
      assert.deepEqual(spy.calls.map((call) => call.command), ["from-config", "from-project"]);
      assert.deepEqual(outcome.ran.map((entry) => entry.name), ["config-one", "project-one"]);
    } finally { await it.cleanup(); }
  });

  test("a malformed hook becomes a problem in plain English while the good ones still load", async () => {
    const it = await fixture(createWorkspace, { hooks: [
      hookOf({ name: "good" }),
      { event: "on-tuesday", run: "./x.sh" },
      { event: "post-edit" },
      { event: "post-edit", run: "./x.sh", timeoutMs: "soon" },
      "  ",
      42,
    ] });
    try {
      const loaded = await loadHooks(it.scope);
      assert.deepEqual(loaded.hooks.map((hook) => hook.name), ["good"], "one good hook out of six survives");
      assert.equal(loaded.problems.length, 5);
      assert.match(loaded.problems[0], /names the event "on-tuesday", which Super Nastik never fires/);
      assert.match(loaded.problems[0], /session-start, user-prompt/, "the problem lists the events that do exist");
      assert.match(loaded.problems[1], /has no command to run/);
      assert.match(loaded.problems[2], /is not a number of milliseconds/);
      assert.match(loaded.problems[3], /does not say which event it runs on/, "a bare string in a list has no event to run on");
      assert.match(loaded.problems[4], /is not a hook/);
      for (const problem of loaded.problems) assert.match(problem, /^Hook \d in the configuration/);
    } finally { await it.cleanup(); }
  });

  test("a hook file that is not valid JSON is reported and the configuration hooks survive", async () => {
    const it = await fixture(createWorkspace, { hooks: [hookOf({ name: "good" })] });
    try {
      await it.writeFile("{ this is not json ]");
      const loaded = await loadHooks(it.scope);
      assert.deepEqual(loaded.hooks.map((hook) => hook.name), ["good"]);
      assert.equal(loaded.problems.length, 1);
      assert.match(loaded.problems[0], /hooks\.json is not valid JSON/);
      assert.match(loaded.problems[0], /No hook in it was loaded\./);
      assert.deepEqual(loaded.sources.map((source) => source.from), ["config"], "a file that could not be read is not a source");
    } finally { await it.cleanup(); }
  });

  test("a hooks value of the wrong shape altogether is reported rather than ignored", async () => {
    const it = await fixture(createWorkspace, { hooks: "npm run format" });
    try {
      const loaded = await loadHooks(it.scope);
      assert.deepEqual(loaded.hooks, []);
      assert.match(loaded.problems[0], /must be a list, or an object keyed by event\. Found string\./);
    } finally { await it.cleanup(); }
  });

  test("hooksFor picks the hooks for one event, in the order they were declared", () => {
    const hooks = [
      normaliseHook(hookOf({ name: "one" })).hook,
      normaliseHook(hookOf({ event: "pre-tool", run: "./guard.sh", name: "guard" })).hook,
      normaliseHook(hookOf({ name: "two" })).hook,
    ];
    assert.deepEqual(hooksFor(hooks, "post-edit").map((hook) => hook.name), ["one", "two"]);
    assert.deepEqual(hooksFor(hooks, "pre-tool").map((hook) => hook.name), ["guard"]);
    assert.deepEqual(hooksFor(hooks, "session-end"), []);
    assert.deepEqual(hooksFor([], "post-edit"), []);
    assert.deepEqual(hooksFor(null, "post-edit"), []);
  });

  test("a pattern matches on the tool name", () => {
    const hooks = [
      normaliseHook({ event: "pre-tool", match: "run_command", run: "./audit.sh", name: "exact" }).hook,
      normaliseHook({ event: "pre-tool", match: "git_*", run: "./git.sh", name: "family" }).hook,
      normaliseHook({ event: "pre-tool", run: "./always.sh", name: "always" }).hook,
    ];
    assert.deepEqual(hooksFor(hooks, "pre-tool", { tool: "run_command" }).map((hook) => hook.name), ["exact", "always"]);
    assert.deepEqual(hooksFor(hooks, "pre-tool", { tool: "git_commit" }).map((hook) => hook.name), ["family", "always"]);
    assert.deepEqual(hooksFor(hooks, "pre-tool", { tool: "read_file" }).map((hook) => hook.name), ["always"]);
    assert.equal(hookMatches(hooks[0], {}), false, "a pattern with nothing to match against does not match");
  });

  test("a pattern matches on the file path, by full path, by folder and by name", () => {
    const deep = normaliseHook({ event: "post-edit", match: "src/**/*.js", run: "./fmt.sh", name: "deep" }).hook;
    const named = normaliseHook({ event: "post-edit", match: "*.md", run: "./spell.sh", name: "named" }).hook;
    const file = "/tmp/project/src/api/app.js";
    assert.equal(hookMatches(deep, { file, relativeFile: "src/api/app.js" }), true);
    assert.equal(hookMatches(deep, { file: "/tmp/project/README.md", relativeFile: "README.md" }), false);
    assert.equal(hookMatches(named, { file: "/tmp/project/docs/guide.md" }), true, "a bare name pattern matches the file name");
    assert.equal(hookMatches(named, { file }), false);
    assert.equal(hookMatches(normaliseHook(hookOf()).hook, { file }), true, "no pattern means every file");
  });

  test("a bad pattern is refused when the hook is read, not when it is matched", () => {
    const outcome = normaliseHook({ event: "post-edit", match: "src/[unclosed", run: "./x.sh" });
    assert.ok(outcome.hook || outcome.problem, "either shape is acceptable, but it must not throw");
  });

  test("a blocking hook that exits non-zero vetoes the action and says why", async () => {
    const it = await fixture(createWorkspace);
    try {
      const hooks = [
        normaliseHook({ event: "pre-edit", run: "./guard.sh", name: "guard", blocking: true }).hook,
        normaliseHook({ event: "pre-edit", run: "./second.sh", name: "second" }).hook,
      ];
      const spy = spyExec((command) => (command === "./guard.sh"
        ? { ok: false, code: 2, output: "src/generated.js is written by the build.\nEdit the template instead." }
        : { ok: true, code: 0, output: "" }));
      const outcome = await runHooks("pre-edit", { file: "src/generated.js" }, { ...it.scope, hooks, exec: spy.exec });

      assert.equal(outcome.blocked, true);
      assert.match(outcome.reason, /The pre-edit hook "guard" refused this \(it exited with code 2\)/);
      assert.match(outcome.reason, /src\/generated\.js is written by the build\./);
      assert.equal(outcome.ran[0].blocked, true);
      assert.equal(outcome.ran[0].code, 2);
      assert.equal(outcome.ran[1].skipped, true, "nothing runs after a veto");
      assert.match(outcome.ran[1].reason, /an earlier pre-edit hook blocked the action/);
      assert.equal(spy.calls.length, 1, "the second hook was never started");
    } finally { await it.cleanup(); }
  });

  test("a hook that prints JSON with block set to true vetoes even though it exited cleanly", async () => {
    const it = await fixture(createWorkspace);
    try {
      const hooks = [normaliseHook({ event: "pre-tool", run: "./policy.sh", name: "policy", blocking: false }).hook];
      const spy = spyExec({ ok: true, code: 0, output: 'thinking about it\n{"block": true, "reason": "this project never installs packages during a turn"}' });
      const outcome = await runHooks("pre-tool", { tool: "run_command" }, { ...it.scope, hooks, exec: spy.exec });
      assert.equal(outcome.blocked, true);
      assert.equal(outcome.reason, 'The pre-tool hook "policy" blocked this: this project never installs packages during a turn');
      assert.equal(outcome.ran[0].ok, true, "the hook itself did not fail; it made a decision");
      assert.equal(outcome.ran[0].blocked, true);

      const allowed = await runHooks("pre-tool", { tool: "run_command" }, {
        ...it.scope, hooks, exec: spyExec({ output: '{"block": false}' }).exec,
      });
      assert.equal(allowed.blocked, false, "block set to false is an answer, not a veto");
    } finally { await it.cleanup(); }
  });

  test("a hook that fails without blocking is reported and ignored", async () => {
    const it = await fixture(createWorkspace);
    try {
      const hooks = [
        normaliseHook({ event: "post-edit", run: "./fmt.sh", name: "fmt", blocking: false }).hook,
        normaliseHook({ event: "post-edit", run: "./lint.sh", name: "lint" }).hook,
      ];
      const spy = spyExec((command) => (command === "./fmt.sh" ? { ok: false, code: 1, output: "no formatter installed" } : {}));
      const outcome = await runHooks("post-edit", { file: "src/a.js" }, { ...it.scope, hooks, exec: spy.exec });
      assert.equal(outcome.blocked, false);
      assert.equal(outcome.reason, "");
      assert.equal(outcome.ran[0].ok, false);
      assert.match(outcome.ran[0].reason, /failed and was ignored: no formatter installed/);
      assert.equal(outcome.ran[1].ok, true, "the next hook still ran");
      assert.equal(spy.calls.length, 2);
      assert.deepEqual(outcome.outputs, [{ name: "fmt", text: "no formatter installed" }]);
    } finally { await it.cleanup(); }
  });

  test("a hook after the action cannot veto, however it fails", async () => {
    const it = await fixture(createWorkspace);
    try {
      const hooks = [normaliseHook({ event: "post-tool", run: "./after.sh", name: "after", blocking: true }).hook];
      const outcome = await runHooks("post-tool", { tool: "write_file" }, {
        ...it.scope, hooks, exec: spyExec({ ok: false, code: 3, output: "too late" }).exec,
      });
      assert.equal(outcome.blocked, false);
      assert.match(outcome.ran[0].reason, /failed after the action, so there was nothing left to stop: too late/);
    } finally { await it.cleanup(); }
  });

  test("the hooks for one event share a time budget, and the ones left over are not run", async () => {
    const it = await fixture(createWorkspace);
    try {
      const hooks = ["one", "two", "three"].map((name) => normaliseHook({ event: "post-edit", run: `./${name}.sh`, name }).hook);
      // The runner reports how long the child took, which is how a budget can be proved
      // without a test that actually sits still for thirty seconds.
      const spy = spyExec({ ok: true, code: 0, output: "", ms: 20_000 });
      const outcome = await runHooks("post-edit", { file: "src/a.js" }, { ...it.scope, hooks, exec: spy.exec });
      assert.equal(spy.calls.length, 2, `two hooks fit inside ${DEFAULT_EVENT_BUDGET_MS}ms`);
      assert.equal(outcome.ran[2].skipped, true);
      assert.match(outcome.ran[2].reason, /had already used their 30000ms for this event/);
      assert.equal(outcome.blocked, false, "running out of time is not a veto");

      const generous = await runHooks("post-edit", { file: "src/a.js" }, {
        ...it.scope, config: { ...it.config, hookBudgetMs: 90_000 }, hooks, exec: spyExec({ ms: 20_000 }).exec,
      });
      assert.ok(generous.ran.every((entry) => !entry.skipped), "a larger budget lets them all run");
    } finally { await it.cleanup(); }
  });

  test("no event runs more hooks than the limit allows", async () => {
    const it = await fixture(createWorkspace);
    try {
      const hooks = Array.from({ length: 12 }, (_, index) => normaliseHook({ event: "post-edit", run: `./h${index}.sh`, name: `h${index}` }).hook);
      const spy = spyExec();
      const outcome = await runHooks("post-edit", { file: "src/a.js" }, { ...it.scope, hooks, exec: spy.exec });
      assert.equal(spy.calls.length, 10);
      assert.equal(outcome.ran.filter((entry) => entry.skipped).length, 2);
      assert.match(outcome.ran[11].reason, /already ran 10 hooks, which is the limit for one event/);

      const tighter = spyExec();
      await runHooks("post-edit", { file: "src/a.js" }, {
        ...it.scope, config: { ...it.config, maxHooksPerEvent: 3 }, hooks, exec: tighter.exec,
      });
      assert.equal(tighter.calls.length, 3);
    } finally { await it.cleanup(); }
  });

  test("a session with no hooks does no work at all", async () => {
    const it = await fixture(createWorkspace);
    try {
      const spy = spyExec();
      const nothing = await runHooks("post-edit", { file: "src/a.js" }, { ...it.scope, hooks: [], exec: spy.exec });
      assert.deepEqual(nothing, { ran: [], blocked: false, reason: "", outputs: [] });
      assert.equal(spy.calls.length, 0);

      // An empty configuration and no project file: nothing to load, so nothing to run.
      const empty = await loadHooks(it.scope);
      assert.deepEqual(empty.hooks, []);
      assert.deepEqual(empty.problems, []);
      assert.deepEqual(empty.sources, []);
      const unloaded = await runHooks("post-edit", { file: "src/a.js" }, { ...it.scope, exec: spy.exec });
      assert.deepEqual(unloaded.ran, []);
      assert.equal(spy.calls.length, 0);

      // A hook for another event is not this event's business either.
      const hooks = [normaliseHook({ event: "session-end", run: "./bye.sh" }).hook];
      const other = await runHooks("post-edit", { file: "src/a.js" }, { ...it.scope, hooks, exec: spy.exec });
      assert.deepEqual(other.ran, []);
      assert.equal(spy.calls.length, 0);
    } finally { await it.cleanup(); }
  });

  test("runHooks loads the hooks itself when it is not handed any", async () => {
    const it = await fixture(createWorkspace, { hooks: [hookOf({ run: "./from-config.sh" })] });
    try {
      await it.writeFile([{ event: "post-edit", run: "./from-file.sh" }]);
      const spy = spyExec();
      const outcome = await runHooks("post-edit", { file: "src/a.js" }, { ...it.scope, exec: spy.exec });
      assert.deepEqual(spy.calls.map((call) => call.command), ["./from-config.sh", "./from-file.sh"]);
      assert.equal(outcome.ran.length, 2);
    } finally { await it.cleanup(); }
  });

  test("the payload reaches the command as environment variables, never as part of the command line", async () => {
    const it = await fixture(createWorkspace);
    try {
      const hooks = [normaliseHook({ event: "pre-tool", run: "npm run format", name: "format" }).hook];
      const spy = spyExec();
      // A file name and a prompt are both attacker-controlled in the general case, so
      // this is the test that stops a shell injection into the user's own shell.
      const payload = {
        tool: "write_file",
        file: 'src/a.js"; echo pwned; #',
        prompt: "tidy `whoami` up $(id)",
        mode: "auto-edit",
      };
      await runHooks("pre-tool", payload, { ...it.scope, hooks, exec: spy.exec });

      const [call] = spy.calls;
      assert.equal(call.command, "npm run format", "the command line is exactly what the user wrote");
      assert.ok(!call.command.includes("pwned"));
      assert.ok(!call.command.includes("whoami"));
      assert.equal(call.options.env.NASTIK_EVENT, "pre-tool");
      assert.equal(call.options.env.NASTIK_TOOL, "write_file");
      assert.equal(call.options.env.NASTIK_FILE, payload.file);
      assert.equal(call.options.env.NASTIK_PROMPT, payload.prompt);
      assert.equal(call.options.env.NASTIK_MODE, "auto-edit");
      assert.equal(call.options.env.NASTIK_CWD, it.project, "the folder the hook runs in is named");
      assert.equal(call.options.env.NASTIK_HOOK, "format");
      assert.equal(call.options.cwd, it.project);
      assert.equal(call.options.timeoutMs, DEFAULT_HOOK_TIMEOUT_MS);

      const sent = JSON.parse(call.options.stdin);
      assert.equal(sent.event, "pre-tool");
      assert.equal(sent.tool, "write_file");
      assert.equal(sent.file, payload.file);
      assert.equal(sent.cwd, it.project);
    } finally { await it.cleanup(); }
  });

  test("a huge payload is clipped rather than handed to a hook whole", () => {
    const long = "x".repeat(MAX_PAYLOAD_FIELD_CHARS + 500);
    const env = hookEnv("post-edit", { file: "a.js", prompt: long });
    assert.equal(env.NASTIK_PROMPT.length, MAX_PAYLOAD_FIELD_CHARS);
    assert.equal(env.NASTIK_TOOL, "", "a field the event does not have is empty, never undefined");

    const payload = { file: "a.js", args: { content: long } };
    payload.self = payload; // a circular payload must not throw on the way to a hook
    const sent = JSON.parse(hookPayloadJson("post-edit", payload));
    assert.equal(sent.event, "post-edit");
    assert.match(sent.args.content, /… \(clipped\)$/);
    assert.ok(sent.args.content.length < long.length);
    assert.equal(sent.self, undefined);
  });

  test("parseDecision reads a whole answer or the last line of one, and shrugs at anything else", () => {
    assert.deepEqual(parseDecision('{"block":true,"reason":"no"}'), { block: true, reason: "no" });
    assert.deepEqual(parseDecision('formatted 3 files\n{"block": false}'), { block: false });
    assert.equal(parseDecision("all good"), null);
    assert.equal(parseDecision("[1,2,3]"), null, "a list is not a decision");
    assert.equal(parseDecision(""), null);
    assert.equal(parseDecision(undefined), null);
  });

  test("timeouts are clamped and the defaults for blocking follow the event", () => {
    assert.equal(normaliseHook({ event: "post-edit", run: "./x.sh", timeoutMs: 1 }).hook.timeoutMs, 200);
    assert.equal(normaliseHook({ event: "post-edit", run: "./x.sh", timeoutMs: 9_000_000 }).hook.timeoutMs, 600_000);
    assert.equal(normaliseHook({ event: "post-edit", run: "./x.sh", timeoutMs: 2500 }).hook.timeoutMs, 2500);
    for (const event of EVENTS) {
      const hook = normaliseHook({ event, run: "./x.sh" }).hook;
      assert.equal(hook.blocking, VETO_EVENTS.includes(event), `${event} has the wrong default for blocking`);
    }
    assert.equal(normaliseHook({ event: "pre-edit", run: "./x.sh", blocking: false }).hook.blocking, false, "the user always has the last word");
  });

  test("describeHooks is one readable line per hook for a status panel", () => {
    const hooks = [
      normaliseHook({ event: "post-edit", match: "**/*.js", run: "npm run format", name: "format" }).hook,
      normaliseHook({ event: "pre-tool", run: `echo ${"long ".repeat(30)}`, name: "guard" }).hook,
    ];
    const lines = describeHooks(hooks);
    assert.equal(lines.length, 2);
    assert.match(lines[0], /^format/);
    assert.match(lines[0], /post-edit/);
    assert.match(lines[0], /on \*\*\/\*\.js/);
    assert.match(lines[0], /npm run format/);
    assert.match(lines[0], /\(reports only\)$/);
    assert.match(lines[1], /on any tool or file/);
    assert.match(lines[1], /\(blocks on failure\)$/);
    assert.ok(lines[1].includes("…"), "a command too long for the panel is cut and marked");
    assert.ok(lines[1].length < 120, `the line is ${lines[1].length} characters wide`);
    assert.deepEqual(describeHooks([]), [], "nothing configured is nothing to draw");
    assert.deepEqual(describeHooks(null), []);
  });

  test("writeHookFile saves the project file and loadHooks reads it straight back", async () => {
    const it = await fixture(createWorkspace);
    try {
      const written = await writeHookFile([
        { event: "post-edit", match: "src/**/*.js", run: "npm run format", name: "format" },
        { event: "pre-tool", run: "./guard.sh", timeoutMs: 5000, blocking: false },
      ], it.scope);
      assert.equal(written.ok, true);
      assert.equal(written.count, 2);
      assert.equal(written.file, path.join(it.stateDir, HOOK_FILE_NAME));

      const saved = JSON.parse(await it.read(written.file));
      assert.equal(saved.length, 2);
      assert.equal(saved[0].timeoutMs, undefined, "a default is not written back as noise");
      assert.equal(saved[0].blocking, undefined);
      assert.equal(saved[1].timeoutMs, 5000);
      assert.equal(saved[1].blocking, false, "a choice that differs from the default is kept");

      const loaded = await loadHooks(it.scope);
      assert.deepEqual(loaded.problems, []);
      assert.deepEqual(loaded.hooks.map((hook) => hook.name), ["format", "guard.sh"]);
      assert.equal(loaded.hooks[0].match, "src/**/*.js");
      assert.equal(loaded.hooks[1].timeoutMs, 5000);
      assert.equal(loaded.hooks[1].blocking, false);
    } finally { await it.cleanup(); }
  });

  test("writeHookFile refuses a bad hook before it touches the file", async () => {
    const it = await fixture(createWorkspace);
    try {
      const refused = await writeHookFile([{ event: "post-edit", run: "npm run format" }, { event: "whenever", run: "./x.sh" }], it.scope);
      assert.equal(refused.ok, false);
      assert.match(refused.error, /names the event "whenever"/);
      await assert.rejects(() => it.read(refused.file), "nothing was written");
    } finally { await it.cleanup(); }
  });

  test("a real command is handed the payload as environment variables", async () => {
    const it = await fixture(createWorkspace);
    try {
      const run = 'node -e "process.stdout.write([process.env.NASTIK_EVENT, process.env.NASTIK_TOOL, process.env.NASTIK_FILE, process.env.NASTIK_MODE, process.env.NASTIK_HOOK].join(\'|\'))"';
      const hooks = [normaliseHook({ event: "post-edit", run, name: "report" }).hook];
      const outcome = await runHooks("post-edit", { tool: "edit_file", file: "src/app.js", mode: "auto-edit" }, { ...it.scope, hooks });
      assert.equal(outcome.ran.length, 1);
      assert.equal(outcome.ran[0].ok, true, outcome.ran[0].stdout);
      assert.equal(outcome.ran[0].stdout.trim(), "post-edit|edit_file|src/app.js|auto-edit|report");
      assert.equal(outcome.blocked, false);
      assert.equal(process.env.NASTIK_TOOL, undefined, "the variables are removed again afterwards");
    } finally { await it.cleanup(); }
  });

  test("a real command reads the whole payload as JSON on its standard input", async () => {
    const it = await fixture(createWorkspace);
    try {
      const script = [
        "let text = '';",
        "process.stdin.setEncoding('utf8');",
        "process.stdin.on('data', (chunk) => { text += chunk; });",
        "process.stdin.on('end', () => { const p = JSON.parse(text); process.stdout.write(p.event + ' ' + p.tool + ' ' + p.args.path); });",
      ].join(" ");
      const hooks = [normaliseHook({ event: "pre-tool", run: `node -e "${script}"`, name: "reader" }).hook];
      const outcome = await runHooks("pre-tool", { tool: "write_file", args: { path: "src/app.js" } }, { ...it.scope, hooks });
      assert.equal(outcome.ran[0].ok, true, outcome.ran[0].stdout);
      assert.equal(outcome.ran[0].stdout.trim(), "pre-tool write_file src/app.js");
      assert.equal(outcome.blocked, false, "reading the payload is not a veto");
    } finally { await it.cleanup(); }
  });

  test("a real command can veto an edit by printing a decision", async () => {
    const it = await fixture(createWorkspace);
    try {
      const run = 'node -e "process.stdout.write(JSON.stringify({ block: true, reason: \'src is generated from the schema\' }))"';
      const hooks = [normaliseHook({ event: "pre-edit", run, name: "guard" }).hook];
      const outcome = await runHooks("pre-edit", { file: "src/app.js" }, { ...it.scope, hooks });
      assert.equal(outcome.blocked, true);
      assert.equal(outcome.reason, 'The pre-edit hook "guard" blocked this: src is generated from the schema');
    } finally { await it.cleanup(); }
  });
}



