// Hack mode: the security-audit posture. It makes one bargain with the user and the whole
// suite is about holding both halves of it — reading, searching and scanning stop asking,
// because an audit interrupted on every file is an audit nobody finishes, and writing keeps
// asking exactly as it does in ask mode, because a security pass is not a licence to edit.
// The third promise is quieter and matters most: a live reach into a host is never waved
// through by a mode setting, however permissive the mode.
import { Agent } from "../../src/agent.js";
import { MODES, DEFAULTS, SETTINGS } from "../../src/config.js";
import { buildSystemPrompt } from "../../src/prompt.js";
import { HACK_GROUPS, LEAN_GROUPS, GROUPS, getTool } from "../../src/tools/index.js";
import { handleCommand } from "../../src/repl.js";
import { banner, setSink } from "../../src/ui.js";
import { stripAnsi } from "../../src/theme.js";

// An agent with no provider to talk to and no folder to touch: enough for the two things
// under test here, which are which tools it offers and what it asks before doing them.
function hackAgent({ mode = "hack", numCtx = 32_768, toolGroups = [], answers = [] } = {}) {
  const asked = [];
  const io = { confirm: async (request) => { asked.push(request); return answers.shift() ?? "once"; } };
  const config = { ...DEFAULTS, provider: "ollama", baseUrl: "http://127.0.0.1:9", model: "m", mode, numCtx, toolGroups, toolMode: "native", alwaysAllow: [] };
  const agent = new Agent({ config, workspace: { roots: ["/tmp"], display: (p) => p }, io });
  return { agent, config, asked };
}

function commandContext(mode = "ask") {
  const painted = [];
  const config = { ...DEFAULTS, provider: "ollama", model: "start", mode };
  const agent = {
    messages: [],
    usage: { promptTokens: 0, completionTokens: 0, turns: 0, toolCalls: 0 },
    provider: { label: "Ollama", baseUrl: "http://x", health: async () => ({ ok: true }) },
    buildSystem: async () => "",
    report: () => ({ used: 10, window: 100, budget: 100, percent: 10 }),
    cost: () => ({ usd: 0, known: false, rate: null }),
    activeToolNames: () => ["read_file", "security_audit"],
    contextStats: null,
    // The real agent reads and writes the mode through the config, and clears the briefing
    // when it changes. A fake that keeps its own copy would let a broken command pass.
    get mode() { return config.mode; },
    set mode(next) { config.mode = next; },
  };
  const ctx = {
    agent, config,
    workspace: { roots: ["/tmp"], primary: "/tmp", display: (p) => p },
    rl: { history: [] },
    screen: { enabled: false, capable: false, reason: "this session is a pipe", refresh: () => {} },
    measure: async () => {},
    drawStatus: () => { painted.push(true); },
  };
  return { ctx, agent, config, painted };
}

async function quietly(fn) {
  const real = process.stdout.write.bind(process.stdout);
  const chunks = [];
  process.stdout.write = (chunk) => { chunks.push(String(chunk)); return true; };
  try {
    const value = await fn();
    return { value, output: stripAnsi(chunks.join("")) };
  } finally {
    process.stdout.write = real;
  }
}

function captured(fn) {
  const lines = [];
  setSink((text) => { lines.push(stripAnsi(text)); return true; });
  try { fn(); } finally { setSink(null); }
  return lines.join("\n");
}

export default function register(test, { assert }) {
  test("hack is a permission mode the settings know about, not a hidden flag", () => {
    assert.ok(MODES.includes("hack"), "the mode list is what /mode, --mode and the enum all read from");
    const entry = SETTINGS.find((setting) => setting.key === "mode");
    assert.ok(entry.choices.includes("hack"), "so /set mode hack is accepted rather than rejected as invalid");
    assert.match(entry.about, /security/i, "the description says what the mode is for");
  });

  test("the groups a security pass cannot work without are real groups", () => {
    const known = new Set(GROUPS.map((group) => group.name));
    for (const group of HACK_GROUPS) assert.ok(known.has(group), `${group} is a real tool group`);
    assert.ok(HACK_GROUPS.includes("audit"), "the audit group is the whole point of the set");
    assert.ok(HACK_GROUPS.includes("files") && HACK_GROUPS.includes("code"), "a finding has to be read before it is judged");
  });

  test("the audit tools survive a context window too small to hold them all", () => {
    // A small window normally narrows the tool set to the lean groups, and audit is not one
    // of them. In hack mode that narrowing is widened back: a model told to hunt for flaws
    // with no scanner in reach does not find fewer, it invents more.
    const lean = hackAgent({ mode: "ask", numCtx: 8192 }).agent.activeToolNames();
    assert.ok(!lean.includes("security_audit"), "ask mode in a small window keeps the lean set");
    const hack = hackAgent({ mode: "hack", numCtx: 8192 }).agent.activeToolNames();
    for (const name of ["security_audit", "security_findings", "judge_finding", "fuzz_finding", "remediate_finding"]) {
      assert.ok(hack.includes(name), `${name} is offered in hack mode even in a small window`);
    }
    for (const group of LEAN_GROUPS) assert.ok(GROUPS.some((entry) => entry.name === group));
    assert.ok(hack.includes("read_file") && hack.includes("grep"), "the lean tools are added to, not replaced");
  });

  test("an explicitly narrowed tool set is widened too, rather than overruled", () => {
    const { agent } = hackAgent({ mode: "hack", toolGroups: ["files"] });
    const names = agent.activeToolNames();
    assert.ok(names.includes("read_file"), "the group the user asked for is still there");
    assert.ok(names.includes("security_audit"), "and the audit group is added to it");
    const off = hackAgent({ mode: "ask", toolGroups: ["files"] }).agent.activeToolNames();
    assert.ok(!off.includes("security_audit"), "outside hack mode the user's choice stands untouched");
  });

  test("hack reads without asking", async () => {
    const { agent, asked } = hackAgent();
    const decision = await agent.approve({ kind: "read", key: "read_file", readOnly: true, path: "src/app.js" });
    assert.equal(decision, "once");
    assert.equal(asked.length, 0, "an audit that stops on every file it opens is an audit nobody finishes");
  });

  test("hack still asks before it writes, exactly as ask mode does", async () => {
    const { agent, asked } = hackAgent({ answers: ["once"] });
    const decision = await agent.approve({ kind: "write", key: "edit_file", readOnly: false, path: "src/app.js" });
    assert.equal(decision, "once", "the user said yes, so it goes ahead");
    assert.equal(asked.length, 1, "but it was put to the user first");
    const refused = hackAgent({ answers: ["deny"] });
    assert.equal(await refused.agent.approve({ kind: "write", key: "write_file", readOnly: false }), "deny");
    assert.equal(refused.asked.length, 1);
  });

  test("hack still asks before it runs a command", async () => {
    const { agent, asked } = hackAgent({ answers: ["once"] });
    await agent.approve({ kind: "exec", key: "run_command", readOnly: false, command: "npm test" });
    assert.equal(asked.length, 1, "a scanner posture is not a licence to run things unwatched");
  });

  test("a live probe of a host is never waved through by the mode", async () => {
    // The requests are taken from the audit tool itself rather than written out here, so
    // this stays true if the tool ever changes the shape of what it asks for. Both are
    // refused, so nothing is scanned and no host is contacted while the suite runs.
    const tool = getTool("security_audit");
    const captured = [];
    const stub = { ws: { roots: ["/tmp"], primary: "/tmp" }, config: {}, approve: async (request) => { captured.push(request); return "deny"; } };
    await tool.run({}, stub);
    await tool.run({ target: "example.test" }, stub);
    const [scan, probe] = captured;
    assert.equal(scan.key, "audit");
    assert.equal(scan.readOnly, true, "reading the attached folders changes nothing");
    assert.equal(probe.key, "audit-live");
    assert.equal(probe.readOnly, false, "reaching a host is marked as an act, whatever it only reads");

    const { agent, asked } = hackAgent({ answers: ["deny"] });
    assert.equal(await agent.approve(scan), "once");
    assert.equal(asked.length, 0, "a code-only audit runs without interruption in hack mode");
    assert.equal(await agent.approve(probe), "deny", "and the probe is refused because it was put to the user");
    assert.equal(asked.length, 1, "pointing traffic at a machine is permission given per run, not a mode setting");

    const relaxed = hackAgent({ mode: "auto-edit", answers: ["once"] });
    await relaxed.agent.approve(probe);
    assert.equal(relaxed.asked.length, 1, "auto-edit asks too, since it only relaxes writes");
  });

  test("the briefing carries the security posture, and only in hack mode", () => {
    const base = { roots: ["/tmp"], model: "m", toolNames: ["read_file"], tree: "" };
    const hack = buildSystemPrompt({ ...base, mode: "hack" });
    assert.match(hack, /# Security work/, "the posture is its own section, not a line buried in conduct");
    assert.match(hack, /Audit before you assert/);
    assert.match(hack, /names a file and a line/, "a finding nobody can point at is not a finding");
    assert.match(hack, /remediate_finding/, "the fix path is named, so a patch is proved rather than guessed");
    assert.match(hack, /judge_finding/);
    assert.match(hack, /audit_range/, "a clean audit has to be backed by evidence the detectors fire");
    const ask = buildSystemPrompt({ ...base, mode: "ask" });
    assert.ok(!ask.includes("# Security work"), "in every other posture those rules are dead weight in a shared window");
    assert.ok(!ask.includes("Audit before you assert"));
  });

  test("the posture forbids the two things a security agent must not do", () => {
    const hack = buildSystemPrompt({ roots: [], model: "m", mode: "hack", toolNames: [] });
    assert.match(hack, /never scan a third party|has not explicitly authorised/, "recon is for targets the user owns");
    assert.match(hack, /Do not write malware/, "the work is finding and fixing weaknesses, not building a weapon");
  });

  test("the environment line says what hack relaxes and what it does not", () => {
    const hack = buildSystemPrompt({ roots: [], model: "m", mode: "hack", toolNames: [] });
    assert.match(hack, /Permission mode: hack/);
    assert.match(hack, /still require approval/, "the model is told writes still ask, so it stops proposing silent edits");
    assert.match(hack, /live probe of a host/);
  });

  test("the banner names the posture rather than leaving the mode bare", () => {
    const shown = captured(() => banner({ model: "m", provider: "ollama", roots: [], mode: "hack", tools: 30 }));
    assert.match(shown, /security audit/i);
    assert.match(shown, /still asks before writing/);
    const plain = captured(() => banner({ model: "m", provider: "ollama", roots: [], mode: "ask", tools: 30 }));
    assert.ok(!/security audit/i.test(plain), "the ordinary posture needs no annotation");
  });

  test("/hack reports the posture without changing anything", async () => {
    const { ctx, config, painted } = commandContext("auto-edit");
    const { output } = await quietly(() => handleCommand("/hack", ctx));
    assert.match(output, /Hack mode is off/);
    assert.match(output, /auto-edit/, "and says which posture the session is actually in");
    assert.equal(config.mode, "auto-edit", "asking is not switching");
    assert.equal(painted.length, 0, "nothing changed, so nothing is repainted");
  });

  test("/hack on turns the posture on and says what it does not relax", async () => {
    const { ctx, config, painted } = commandContext("auto-edit");
    const { output } = await quietly(() => handleCommand("/hack on", ctx));
    assert.equal(config.mode, "hack");
    assert.match(output, /Hack mode on/);
    assert.match(output, /Writes and commands still ask/);
    assert.match(output, /live probe asks every time/);
    assert.ok(painted.length >= 1, "the banner and status bar name the mode, so they must repaint");
    const again = await quietly(() => handleCommand("/hack on", ctx));
    assert.match(again.output, /already on/);
    assert.equal(config.mode, "hack");
  });

  test("/hack off returns to the posture the session came from", async () => {
    const { ctx, config } = commandContext("auto-edit");
    await quietly(() => handleCommand("/hack on", ctx));
    const { output } = await quietly(() => handleCommand("/hack off", ctx));
    assert.equal(config.mode, "auto-edit", "the user is put back where they were, not somewhere safe-looking");
    assert.match(output, /back to auto-edit/);
    const again = await quietly(() => handleCommand("/hack off", ctx));
    assert.match(again.output, /already off/);
  });

  test("/hack with a word it does not know changes nothing", async () => {
    const { ctx, config } = commandContext("ask");
    const { output } = await quietly(() => handleCommand("/hack maybe", ctx));
    assert.match(output, /Usage: \/hack/);
    assert.equal(config.mode, "ask");
  });

  test("/hack status and /hack posture render cybersecurity dashboard", async () => {
    const { ctx } = commandContext("hack");
    const { output: statusOut } = await quietly(() => handleCommand("/hack status", ctx));
    assert.match(statusOut, /Cybersecurity Hack Posture Dashboard/);
    assert.match(statusOut, /Mode:\s+HACK/);
    assert.match(statusOut, /Local Scanners:/);
    assert.match(statusOut, /Threat Profile:/);

    const { output: postureOut } = await quietly(() => handleCommand("/hack posture", ctx));
    assert.match(postureOut, /Cybersecurity Hack Posture Dashboard/);
  });

  test("/hack soc and /hack iam shortcuts execute autonomous triage and mitigation", async () => {
    const { ctx } = commandContext("hack");
    const { output: socOut } = await quietly(() => handleCommand("/hack soc --demo", ctx));
    assert.match(socOut, /PS9|ALERT|Investigation|SOC/i);

    const { output: iamOut } = await quietly(() => handleCommand("/hack iam --demo", ctx));
    assert.match(iamOut, /PS10|IAM|Least-Privilege|Mitigation/i);
  });

  test("/mode hack is the same switch, and says the same thing", async () => {
    const { ctx, config } = commandContext("ask");
    const { output } = await quietly(() => handleCommand("/mode hack", ctx));
    assert.equal(config.mode, "hack");
    assert.match(output, /Mode set to hack/);
    assert.match(output, /live probe asks every time/);
  });
}
