// The team: roles, the shared board, and running several teammates at once.
import {
  ROLES,
  ROLE_NAMES,
  resolveRole,
  knownRole,
  describeRoles,
  createBlackboard,
  createTeam,
  briefFor,
  concurrencyOf,
  DEFAULT_CONCURRENCY,
  MAX_CONCURRENCY,
  WORKFLOW_PRESETS,
  workflowPreset,
} from "../../src/team.js";

// A stand-in for a sub-agent. It records the prompt it was given, waits however long
// the script says, and reports whatever the script says, so a whole team can be
// exercised without a provider anywhere near it.
function fakeSpawnFactory(script = {}) {
  const seen = [];
  let inFlight = 0;
  let peak = 0;
  const spawn = (options = {}) => {
    const role = options.role || "explorer";
    const plan = script[role] || script.default || { text: `${role} report` };
    const agent = {
      options,
      stopped: false,
      usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15, turns: 1, toolCalls: 2, cost: 0 },
      async send(prompt) {
        seen.push({ role, prompt, options });
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        try {
          if (plan.delay) await new Promise((resolve) => setTimeout(resolve, plan.delay));
          if (agent.stopped) return { text: plan.text || "", stopped: true };
          if (plan.throws) throw new Error(plan.throws);
          return { text: plan.text ?? "", stopped: Boolean(plan.stopped) };
        } finally {
          inFlight -= 1;
        }
      },
      stop() { agent.stopped = true; },
    };
    return agent;
  };
  return { spawn, seen, get peak() { return peak; } };
}

export default function register(test, { assert }) {
  // ─── roles ────────────────────────────────────────────────────────────────────

  test("every role carries a brief and a tool set, because either one alone is not a role", () => {
    for (const name of ROLE_NAMES) {
      const role = ROLES[name];
      assert.ok(role.brief && role.brief.length > 40, `${name} needs a brief`);
      assert.ok(Array.isArray(role.groups) && role.groups.length, `${name} needs tool groups`);
      assert.ok(role.about && role.about.length > 10, `${name} needs a description`);
    }
  });

  test("the reading roles are given no way to edit", () => {
    for (const name of ["explorer", "planner", "reviewer"]) {
      assert.ok(!ROLES[name].groups.includes("patch"), `${name} must not be able to patch`);
    }
    assert.ok(!ROLES.explorer.groups.includes("shell"), "the explorer must not be able to run commands");
  });

  test("the working roles can change files and check their own work", () => {
    for (const name of ["coder", "tester"]) {
      assert.ok(ROLES[name].groups.includes("patch"), `${name} needs to be able to edit`);
      assert.ok(ROLES[name].groups.includes("verify"), `${name} needs to be able to verify`);
    }
  });

  test("a role is found by its own name or by the word someone would reach for", () => {
    assert.equal(resolveRole("coder"), "coder");
    assert.equal(resolveRole("Implement"), "coder");
    assert.equal(resolveRole(" QA "), "tester");
    assert.equal(resolveRole("architect"), "planner");
    assert.equal(resolveRole("appsec"), "security");
    assert.equal(resolveRole("readme"), "docs");
    assert.equal(resolveRole("critic"), "reviewer");
  });

  test("an unknown role reads instead of guessing, because reading breaks nothing", () => {
    assert.equal(resolveRole("wizard"), "explorer");
    assert.equal(resolveRole(""), "explorer");
    assert.equal(resolveRole(null), "explorer");
  });

  test("a typed role is refused by name, because a person wants to be told they misspelled it", () => {
    // The model mid-turn is better served by the harmless role than by an error, which is
    // what resolveRole gives it. Someone typing /team wizard deserves the opposite.
    assert.equal(knownRole("wizard"), "", "a name that is not a role comes back empty rather than as an explorer");
    assert.equal(knownRole(""), "");
    assert.equal(knownRole(null), "");
    assert.equal(knownRole("coder"), "coder");
    assert.equal(knownRole(" QA "), "tester", "the aliases and the loose spacing still work");
    assert.equal(knownRole("Critic"), "reviewer");
    for (const name of ROLE_NAMES) assert.equal(knownRole(name), name, `${name} must be recognised by its own name`);
  });

  test("the roles describe themselves for the help screen", () => {
    const lines = describeRoles();
    assert.equal(lines.length, ROLE_NAMES.length);
    assert.ok(lines.every((line) => line.includes("Tools:")), "each line says which tools the role gets");
  });

  test("the secure-change preset wires architecture, coding, QA and security review in order", () => {
    assert.ok(WORKFLOW_PRESETS["secure-change"]);
    const preset = workflowPreset("secure-change", "harden the API");
    assert.equal(preset.mode, "pipeline");
    assert.deepEqual(preset.members.map((member) => member.role), ["planner", "coder", "tester", "reviewer", "security"]);
    assert.match(preset.members[0].prompt, /code index|symbol|dependency/i);
    assert.match(preset.members[2].prompt, /regression|failing reproduction/i);
    assert.match(preset.members[4].prompt, /security audit|dataflow/i);
    assert.equal(workflowPreset("missing"), null);
  });
  // ─── the blackboard ───────────────────────────────────────────────────────────

  test("a note gets a sequence number, a role and its tags", () => {
    const board = createBlackboard();
    const entry = board.post({ role: "explorer", label: "read the router", note: "routes live in src/routes.js", tags: ["Routes", " http "] });
    assert.equal(entry.seq, 1);
    assert.equal(entry.role, "explorer");
    assert.deepEqual(entry.tags, ["routes", "http"]);
    assert.equal(board.size, 1);
  });

  test("an empty note is refused rather than filed as a blank", () => {
    const board = createBlackboard();
    assert.equal(board.post({ role: "coder", note: "   " }), null);
    assert.equal(board.post({}), null);
    assert.equal(board.size, 0);
  });

  test("the board is append-only, so what a teammate read cannot be edited away", () => {
    const board = createBlackboard();
    board.post({ role: "explorer", note: "first" });
    board.post({ role: "coder", note: "second" });
    const entries = board.entries();
    entries[0].note = "tampered";
    assert.equal(board.entries()[0].note, "first", "the copy handed out is not the board itself");
  });

  test("notes can be read back by role, by tag, and by how recent they are", () => {
    const board = createBlackboard();
    board.post({ role: "explorer", note: "one", tags: ["scan"] });
    board.post({ role: "coder", note: "two", tags: ["edit"] });
    board.post({ role: "explorer", note: "three", tags: ["edit"] });
    assert.deepEqual(board.read({ role: "explorer" }).map((entry) => entry.note), ["one", "three"]);
    assert.deepEqual(board.read({ tag: "edit" }).map((entry) => entry.note), ["two", "three"]);
    assert.deepEqual(board.read({ limit: 1 }).map((entry) => entry.note), ["three"], "the most recent, not the oldest");
  });

  test("an oversized note is trimmed instead of filling the next teammate's window", () => {
    const board = createBlackboard();
    const entry = board.post({ role: "coder", note: "x".repeat(9000) });
    assert.ok(entry.note.length < 4100, "the note is clipped");
    assert.ok(entry.note.endsWith("…"), "and says that it was clipped");
  });

  test("the board forgets its oldest notes rather than growing without limit", () => {
    const board = createBlackboard({ limit: 3 });
    for (const note of ["a", "b", "c", "d"]) board.post({ role: "coder", note });
    assert.deepEqual(board.entries().map((entry) => entry.note), ["b", "c", "d"]);
  });

  test("rendering the board reads as a briefing, with the sequence and the role", () => {
    const board = createBlackboard();
    board.post({ role: "explorer", label: "map", note: "the parser is in src/parse.js" });
    const text = board.render();
    assert.match(text, /\[1\] explorer · map/);
    assert.match(text, /src\/parse\.js/);
    assert.equal(createBlackboard().render(), "", "an empty board renders as nothing at all");
  });
  // ─── the brief ────────────────────────────────────────────────────────────────

  test("a teammate is told who it is, then what is known, then what to do", () => {
    const text = briefFor({ role: "coder", goal: "ship the parser", board: "[1] explorer\nparser is in src/parse.js", prompt: "add the flag" });
    assert.ok(text.startsWith(ROLES.coder.brief), "the role comes first");
    assert.ok(text.indexOf("ship the parser") < text.indexOf("src/parse.js"), "the goal comes before the notes");
    assert.ok(text.indexOf("src/parse.js") < text.indexOf("add the flag"), "the notes come before the job");
    assert.match(text, /Only your final message comes back/);
  });

  test("a brief with nothing shared yet does not pretend there are notes", () => {
    const text = briefFor({ role: "explorer", prompt: "find the routes" });
    assert.ok(!text.includes("teammates have already posted"), "no empty briefing section");
    assert.match(text, /find the routes/);
  });

  test("the concurrency setting is clamped to something a provider will tolerate", () => {
    assert.equal(concurrencyOf({}), DEFAULT_CONCURRENCY);
    assert.equal(concurrencyOf({ teamConcurrency: 1 }), 1);
    assert.equal(concurrencyOf({ teamConcurrency: 0 }), 1);
    assert.equal(concurrencyOf({ teamConcurrency: -4 }), 1);
    assert.equal(concurrencyOf({ teamConcurrency: 99 }), MAX_CONCURRENCY);
    assert.equal(concurrencyOf({ teamConcurrency: "4" }), 4);
  });

  // ─── running a teammate ───────────────────────────────────────────────────────

  test("createTeam refuses to exist without a way to spawn anyone", () => {
    assert.throws(() => createTeam({}), /spawn function/);
  });

  test("a teammate gets exactly the tools its role allows and cannot nest another team", async () => {
    const fake = fakeSpawnFactory({ explorer: { text: "routes are in src/routes.js" } });
    const team = createTeam({ spawn: fake.spawn, config: {} });
    const result = await team.run({ role: "explorer", prompt: "find the routes", label: "map routes" });
    assert.equal(result.ok, true);
    assert.deepEqual(fake.seen[0].options.toolGroups, ROLES.explorer.groups);
    assert.equal(fake.seen[0].options.subagentDepth, 1);
    assert.equal(fake.seen[0].options.contextTree, false, "a teammate does not need the whole project tree");
  });

  test("a finished teammate posts its report so the next one is briefed with it", async () => {
    const fake = fakeSpawnFactory({ explorer: { text: "the parser is in src/parse.js" } });
    const team = createTeam({ spawn: fake.spawn, config: {} });
    await team.run({ role: "explorer", prompt: "find the parser" });
    assert.equal(team.blackboard.size, 1);
    await team.run({ role: "coder", prompt: "add a flag" });
    assert.match(fake.seen[1].prompt, /the parser is in src\/parse\.js/, "the coder was told what the explorer found");
  });
  test("a teammate can be told to keep its report to itself", async () => {
    const fake = fakeSpawnFactory({ default: { text: "a private note" } });
    const team = createTeam({ spawn: fake.spawn, config: {} });
    await team.run({ role: "explorer", prompt: "look around", share: false });
    assert.equal(team.blackboard.size, 0);
  });

  test("a teammate with no job is told so instead of being spawned", async () => {
    const fake = fakeSpawnFactory();
    const team = createTeam({ spawn: fake.spawn, config: {} });
    const result = await team.run({ role: "coder", prompt: "  " });
    assert.equal(result.ok, false);
    assert.match(result.error, /needs a prompt/);
    assert.equal(fake.seen.length, 0, "nothing was spawned");
  });

  test("a sub-agent cannot run a team of its own", async () => {
    const fake = fakeSpawnFactory();
    const team = createTeam({ spawn: fake.spawn, config: { subagentDepth: 1, maxAgentDepth: 1 } });
    const result = await team.run({ role: "coder", prompt: "do the work" });
    assert.equal(result.ok, false);
    assert.match(result.error, /cannot run a team of its own/);
    assert.equal(fake.seen.length, 0);
  });

  test("a deeper nesting limit lets a teammate build its own team when the user asked for it", async () => {
    const fake = fakeSpawnFactory({ default: { text: "done" } });
    const team = createTeam({ spawn: fake.spawn, config: { subagentDepth: 1, maxAgentDepth: 2 } });
    const result = await team.run({ role: "coder", prompt: "do the work" });
    assert.equal(result.ok, true);
    assert.equal(fake.seen[0].options.subagentDepth, 2);
  });

  test("one teammate failing is reported as that teammate's failure, not the team's", async () => {
    const fake = fakeSpawnFactory({ coder: { throws: "the provider refused" }, explorer: { text: "found it" } });
    const team = createTeam({ spawn: fake.spawn, config: {} });
    const bad = await team.run({ role: "coder", prompt: "edit" });
    const good = await team.run({ role: "explorer", prompt: "read" });
    assert.equal(bad.ok, false);
    assert.match(bad.error, /the provider refused/);
    assert.equal(good.ok, true, "the team keeps working");
    assert.equal(team.blackboard.size, 1, "only the report that exists is filed");
  });

  test("a stopped teammate is not filed as a finding", async () => {
    const fake = fakeSpawnFactory({ default: { text: "half an answer", stopped: true } });
    const team = createTeam({ spawn: fake.spawn, config: {} });
    const result = await team.run({ role: "explorer", prompt: "read" });
    assert.equal(result.ok, false);
    assert.match(result.error, /stopped before it finished/);
    assert.equal(team.blackboard.size, 0);
  });

  test("tokens are counted per role as well as in total, because that is the bill", async () => {
    const fake = fakeSpawnFactory({ default: { text: "ok" } });
    const team = createTeam({ spawn: fake.spawn, config: {} });
    await team.run({ role: "explorer", prompt: "read" });
    await team.run({ role: "explorer", prompt: "read more" });
    await team.run({ role: "coder", prompt: "write" });
    assert.equal(team.usage.total.totalTokens, 45);
    assert.equal(team.usage.byRole.explorer.totalTokens, 30);
    assert.equal(team.usage.byRole.coder.turns, 1);
    assert.equal(team.trace.length, 3);
  });
  // ─── running several at once ───────────────────────────────────────────────────

  test("parallel results come back in the order they were asked for, not the order they finished", async () => {
    const fake = fakeSpawnFactory({
      explorer: { text: "slow explorer", delay: 30 },
      reviewer: { text: "quick reviewer", delay: 1 },
    });
    const team = createTeam({ spawn: fake.spawn, config: {} });
    const results = await team.parallel([
      { role: "explorer", prompt: "read the code" },
      { role: "reviewer", prompt: "read the diff" },
    ]);
    assert.deepEqual(results.map((result) => result.role), ["explorer", "reviewer"]);
    assert.equal(results[0].text, "slow explorer");
  });

  test("the pool never runs more teammates at once than the setting allows", async () => {
    const fake = fakeSpawnFactory({ default: { text: "ok", delay: 10 } });
    const team = createTeam({ spawn: fake.spawn, config: { teamConcurrency: 2 } });
    const jobs = Array.from({ length: 6 }, (unused, index) => ({ role: "explorer", prompt: `job ${index}` }));
    const results = await team.parallel(jobs);
    assert.equal(results.length, 6);
    assert.ok(results.every((result) => result.ok));
    assert.ok(fake.peak <= 2, `at most two ran together, saw ${fake.peak}`);
  });

  test("an empty roster is not an error, it is simply nothing to do", async () => {
    const fake = fakeSpawnFactory();
    const team = createTeam({ spawn: fake.spawn, config: {} });
    assert.deepEqual(await team.parallel([]), []);
    assert.equal(fake.seen.length, 0);
  });

  test("a pipeline stops when a step fails, rather than briefing the next one from a gap", async () => {
    const fake = fakeSpawnFactory({ explorer: { text: "found it" }, planner: { throws: "no" }, coder: { text: "edited" } });
    const team = createTeam({ spawn: fake.spawn, config: {} });
    const results = await team.pipeline([
      { role: "explorer", prompt: "read" },
      { role: "planner", prompt: "plan" },
      { role: "coder", prompt: "write" },
    ]);
    assert.equal(results.length, 2, "the coder was never started");
    assert.equal(results[1].ok, false);
  });

  test("a pipeline can be told to carry on past a failure", async () => {
    const fake = fakeSpawnFactory({ planner: { throws: "no" }, default: { text: "ok" } });
    const team = createTeam({ spawn: fake.spawn, config: {} });
    const results = await team.pipeline([
      { role: "planner", prompt: "plan" },
      { role: "coder", prompt: "write" },
    ], { stopOnFailure: false });
    assert.equal(results.length, 2);
    assert.equal(results[1].ok, true);
  });

  test("a pipeline hands each step the notes the step before it posted", async () => {
    const fake = fakeSpawnFactory({ explorer: { text: "the bug is in src/parse.js" }, coder: { text: "fixed" } });
    const team = createTeam({ spawn: fake.spawn, config: {}, goal: "fix the parser" });
    await team.pipeline([
      { role: "explorer", prompt: "find the bug" },
      { role: "coder", prompt: "fix it" },
    ]);
    assert.ok(!fake.seen[0].prompt.includes("src/parse.js"), "the explorer had nothing to go on yet");
    assert.match(fake.seen[1].prompt, /the bug is in src\/parse\.js/);
    assert.match(fake.seen[1].prompt, /fix the parser/, "and both were told the goal");
  });
  // ─── stopping, and reporting back ─────────────────────────────────────────────

  test("stopping the team stops the teammate that is still running", async () => {
    const fake = fakeSpawnFactory({ default: { text: "half", delay: 20 } });
    const team = createTeam({ spawn: fake.spawn, config: {} });
    const running = team.run({ role: "explorer", prompt: "read" });
    await new Promise((resolve) => setTimeout(resolve, 5));
    team.stop();
    const result = await running;
    assert.equal(result.ok, false);
    assert.match(result.error, /stopped/);
  });

  test("once the team is stopped, no further teammate is started", async () => {
    const fake = fakeSpawnFactory({ default: { text: "ok" } });
    const team = createTeam({ spawn: fake.spawn, config: {} });
    team.stop();
    const result = await team.run({ role: "coder", prompt: "write" });
    assert.equal(result.ok, false);
    assert.match(result.error, /Cancelled/);
    assert.equal(fake.seen.length, 0);
  });

  test("an abort signal reaches the teammate rather than being ignored", async () => {
    const fake = fakeSpawnFactory({ default: { text: "half", delay: 20 } });
    const team = createTeam({ spawn: fake.spawn, config: {} });
    const controller = new AbortController();
    const running = team.run({ role: "explorer", prompt: "read", signal: controller.signal });
    await new Promise((resolve) => setTimeout(resolve, 5));
    controller.abort();
    const result = await running;
    assert.equal(result.ok, false);
  });

  test("the report says what each teammate did, how long it took and what it cost", async () => {
    const fake = fakeSpawnFactory({ explorer: { text: "found it" }, coder: { throws: "refused" } });
    const team = createTeam({ spawn: fake.spawn, config: {} });
    await team.run({ role: "explorer", prompt: "read", label: "map the code" });
    await team.run({ role: "coder", prompt: "write", label: "apply the fix" });
    const text = team.report();
    assert.match(text, /done · explorer · map the code/);
    assert.match(text, /failed · coder · apply the fix · .*refused/);
    assert.match(text, /Spent: .*tokens/);
  });

  test("a caller can bring its own board so notes outlive one team", async () => {
    const board = createBlackboard();
    board.post({ role: "lead", note: "the user wants the parser fixed" });
    const fake = fakeSpawnFactory({ default: { text: "ok" } });
    const team = createTeam({ spawn: fake.spawn, config: {}, board });
    await team.run({ role: "coder", prompt: "fix it" });
    assert.equal(board.size, 2, "the team wrote onto the board it was handed");
    assert.match(fake.seen[0].prompt, /the user wants the parser fixed/);
  });
}
