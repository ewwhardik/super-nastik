// The agent core, running inside the app's own main process.
//
// There is no server here and no socket: Electron's main process is Node, so the CLI's core
// is loaded with a plain dynamic import and every store it owns — memory, standing
// instructions, the recall index, the learning ledger, the reflexes — is the same code
// reading the same `.super-nastik/` folder the terminal reads. The window never sees any of
// it directly; it sends requests over the preload bridge and receives events.
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));

// Where `cli/src` lives, in a checkout and inside a packaged app. Kept as a lookup rather
// than a constant because the packaged layout puts it under resources/, and a wrong guess
// here is the difference between a working app and a blank window.
export function coreDir() {
  const tried = [
    path.resolve(here, "..", "..", "cli", "src"),
    process.resourcesPath ? path.join(process.resourcesPath, "cli", "src") : "",
  ].filter(Boolean);
  for (const dir of tried) {
    if (fs.existsSync(path.join(dir, "index.js"))) return dir;
  }
  throw new Error(`The Super Nastik core was not found. Looked in: ${tried.join(", ")}`);
}

const load = (dir, file) => import(pathToFileURL(path.join(dir, file)).href);

// What one tool call is allowed to push across the bridge. A read of a large file is a
// perfectly ordinary tool result, and handing the whole of it to the window would move
// megabytes through IPC to draw a card the user folds shut. So the body is cut here, once,
// and the window is told how much it is not being shown rather than being left to guess.
const OUTPUT_LINES = 400;
const OUTPUT_CHARS = 40_000;

// Same reasoning for a diff. The window draws the changed lines and the few around them, so
// only the hunks travel; a thousand unchanged lines of an untouched file never leave here.
const DIFF_LINES = 600;

// Cut a tool's output to something a card can hold, reporting what was left behind so the
// window can say "4,812 more lines" instead of quietly showing a truncated file as whole.
export function capOutput(text, { lines: maxLines = OUTPUT_LINES, chars: maxChars = OUTPUT_CHARS } = {}) {
  const rows = String(text ?? "").split("\n");
  let kept = rows.length > maxLines ? rows.slice(0, maxLines) : rows;
  let body = kept.join("\n");
  if (body.length > maxChars) {
    const cut = body.slice(0, maxChars);
    // Cut on a line boundary when there is one worth cutting on, so the last row shown is whole.
    const edge = cut.lastIndexOf("\n");
    body = edge > maxChars / 2 ? cut.slice(0, edge) : cut;
    kept = body.split("\n");
  }
  const dropped = rows.length - kept.length;
  return { text: body, dropped, truncated: dropped > 0 };
}

// The palette the terminal uses, as CSS custom properties, so the window and the terminal
// are visibly one product rather than two that happen to agree. Generated from the same
// THEMES table `theme.js` colours itself with.
export function themeVars(themes, name) {
  const chosen = themes[name] || themes.nastik || Object.values(themes)[0];
  const vars = {};
  for (const [key, rgb] of Object.entries(chosen.raw || {})) {
    vars[`--${key}`] = `rgb(${rgb[0]} ${rgb[1]} ${rgb[2]})`;
  }
  return { name, label: chosen.label || name, dark: chosen.dark !== false, vars };
}

/**
 * Build the agent and everything that outlives a turn, exactly as the REPL builds it.
 *
 * @param {object} options
 * @param {string[]} options.folders Folders the agent may read and write.
 * @param {object} [options.overrides] Config overrides, same keys as the CLI's.
 * @param {(channel: string, payload: object) => void} options.emit How an event reaches the window.
 * @param {boolean} [options.echo] Also write captured output to stdout, for `--dev`.
 */
export async function createCore({ folders, overrides = {}, emit, echo = false }) {
  const dir = coreDir();
  const [entry, repl, ui, theme, learn, soul, recall, soma, jobs, memory, prompt, findings, range, diff, settings, providers, dependency, compliance, threatmodel] = await Promise.all([
    load(dir, "index.js"),
    load(dir, "repl.js"),
    load(dir, "ui.js"),
    load(dir, "theme.js"),
    load(dir, "learn.js"),
    load(dir, "soul.js"),
    load(dir, "recall.js"),
    load(dir, "soma.js"),
    load(dir, "jobs.js"),
    load(dir, "memory.js"),
    load(dir, "prompt.js"),
    load(dir, "security/findings.js"),
    load(dir, "security/range.js"),
    load(dir, "diff.js"),
    load(dir, "config.js"),
    load(dir, "providers.js"),
    load(dir, "security/dependency.js"),
    load(dir, "security/compliance.js"),
    load(dir, "security/threatmodel.js"),
  ]);

  // The flat line diff a write tool hands to `ctx.approve`, turned into the hunks the window
  // draws. The grouping is the CLI's own `hunks()`, so the window and the terminal agree on
  // where a change begins and how much of its surroundings is worth showing. A diff too big to
  // read is cut at a whole hunk, never mid-hunk, because half a hunk is a misleading diff.
  const groupHunks = (flat) => {
    if (!Array.isArray(flat) || !flat.length) return [];
    const groups = diff.hunks(flat, 3);
    const kept = [];
    let rows = 0;
    for (const group of groups) {
      if (rows + group.lines.length > DIFF_LINES && kept.length) break;
      kept.push({
        oldStart: group.oldStart,
        newStart: group.newStart,
        lines: group.lines.map((line) => ({
          type: line.type,
          oldLine: line.oldLine,
          newLine: line.newLine,
          text: String(line.text ?? ""),
        })),
      });
      rows += group.lines.length;
    }
    return kept;
  };

  // Approvals travel as an event and come back as an answer, so the model waits on a click
  // rather than on a keypress. The promise is held here until the window replies; a window
  // that closes mid-question rejects them all, and a rejected approval reads as a refusal.
  const waiting = new Map();
  let nextAsk = 1;
  const io = {
    confirm(request) {
      const id = `ask-${nextAsk += 1}`;
      return new Promise((resolve) => {
        waiting.set(id, resolve);
        emit("approval/request", {
          id,
          kind: request?.kind || "exec",
          key: request?.key || "",
          title: request?.title || "Allow this?",
          detail: request?.detail || "",
          readOnly: Boolean(request?.readOnly),
          // A write asks to be judged on its diff, and the terminal has already laid one out in
          // `detail` as columns of text. The window can do better than re-reading those columns:
          // it is handed the change itself, grouped into hunks with a few lines of context, and
          // colours the rows it draws. Only the hunks travel — an untouched thousand-line file
          // has nothing in it worth sending.
          hunks: groupHunks(request?.hunks),
        });
      });
    },
  };

  const agent = await entry.createAgent({ folders, io, ...overrides });
  const { config, ws: workspace } = { config: agent.config, ws: agent.ws };

  // The five stores, gated the way the REPL gates them: a setting turned off hands over null
  // rather than a store that quietly does nothing, so a command can say which setting to flip.
  const learning = config.learn !== false ? await learn.createLearningStore({ workspace, config }) : null;
  const standing = config.soul !== false ? await soul.createSoulStore({ workspace, config }) : null;
  const sessions = config.recall !== false ? await recall.createRecallStore({ workspace, config }) : null;
  const body = soma.somaAllowedBy(config) ? await soma.createSoma({ workspace, config }) : null;
  agent.attach({ learning, soul: standing, recall: sessions, soma: body });

  let busy = false;
  let lastAt = Date.now();
  const upkeep = jobs.jobsAllowedBy(config)
    ? await jobs.createJobRunner({
      workspace,
      config,
      jobs: jobs.builtinJobs({
        recall: sessions,
        learning,
        soul: standing,
        memoryReport: () => memory.memoryReport({ workspace, config }),
      }),
      idle: () => (busy ? 0 : Date.now() - lastAt),
      busy: () => busy,
      onNotice: () => {
        for (const said of upkeep?.notices({ clear: true }) || []) {
          emit("stream", { kind: "notice", text: `${said.title}: ${said.text}` });
        }
      },
    })
    : null;

  // Everything the product writes goes through `ui`, and `setSink` tees it. A sink that
  // returns true absorbs the line, which is what we want: the window is the only output, and
  // a stray line on stdout would be a line the user cannot see. The phase tags each block,
  // which is what lets the transcript separate prose from tool chatter without the core
  // having to emit structured events yet. A command and an audit trace are already laid out in
  // columns, so those are tagged `plain` and the window shows them as written.
  let phase = "";
  const TAGS = { tool: "tool", plain: "plain" };
  ui.setSink((text) => {
    const clean = theme.stripAnsi(String(text));
    if (clean.trim() || clean === "\n") emit("stream", { kind: TAGS[phase] || "prose", text: clean });
    if (echo) process.stdout.write(text);
    return true;
  });

  // ---- a tool call, as a card rather than as rows -------------------------------------------
  //
  // The terminal draws a tool call as three blocks of text and scrolls them away. A window can do
  // better: it can open a card the moment the call starts, leave it running while the tool works,
  // and resolve it in place when the result arrives. That needs the call as structure, which is
  // what `setWatcher` hands over — and because a watcher returning true absorbs the call, the same
  // three renderers stop printing, so the window shows a card *or* the text of one, never both.
  //
  // The core is the last place that can see the whole of a tool's output, and the right place to
  // cut it: everything past here is IPC. What travels is capped, and what was cut is counted.
  let callSeq = 0;
  let openCall = 0;
  ui.setWatcher((event) => {
    try {
      if (event.kind === "start") {
        callSeq += 1;
        openCall = callSeq;
        emit("tool/start", {
          id: openCall,
          title: event.title,
          // The detail is a tool's own one-line summary of its arguments, which for a file tool is
          // the path. It is the part of a call the user is really being asked to trust, so it is
          // sent whole and cut in the window, where the room it has is known.
          detail: event.detail,
          risk: event.risk || "safe",
          step: Number(event.step) || 0,
          of: Number(event.of) || 0,
        });
        return true;
      }
      if (event.kind === "result") {
        emit("tool/end", {
          id: openCall,
          ok: event.ok !== false,
          detail: event.detail,
          error: event.error,
          ms: Number(event.ms) || 0,
        });
        return true;
      }
      if (event.kind === "output") {
        // Output arrives after the result, so it belongs to the call that has just closed: the
        // window attaches it to that card rather than opening a new one.
        const capped = capOutput(event.text);
        emit("tool/output", {
          id: openCall,
          text: capped.text,
          dropped: capped.dropped,
          truncated: capped.truncated,
          lang: event.lang || "",
          // What the terminal would have folded to. The window folds to the same shape, so a call
          // read in one front end and then the other looks like the same call.
          maxLines: Number(event.maxLines) || 0,
        });
        return true;
      }
      return false;
    } catch (error) {
      // A card that cannot be built is a reason to fall back to the text, not to lose the call.
      emit("stream", { kind: "error", text: `A tool call could not be drawn: ${error?.message || error}` });
      return false;
    }
  });

  // Everything the status strip draws, read from the same places `/status`, `/cost` and
  // `/soma` read so the window can never disagree with the commands.
  const vitals = () => {
    const window_ = agent.report();
    const spend = agent.cost();
    let mood = "";
    let held = "";
    if (body) {
      try {
        mood = body.mood();
        const said = body.report({});
        held = said?.summary || "";
      } catch { /* a dial that cannot be read is a dial the strip leaves out */ }
    }
    return {
      provider: config.provider,
      model: config.model,
      mode: config.mode,
      used: window_.used || 0,
      // An unlimited window has no size and no percentage of one. Both fields fall back
      // to 0 if they are read as numbers, which would paint an empty gauge over the
      // largest session the machine can hold, so the strip is told which case it is in.
      unlimited: Boolean(window_.unlimited),
      window: Number.isFinite(window_.window) ? window_.window : 0,
      percent: window_.percent === null || window_.percent === undefined ? null : window_.percent,
      messages: window_.messages || 0,
      turns: agent.usage.turns,
      toolCalls: agent.usage.toolCalls,
      usd: spend.known ? spend.usd : null,
      mood,
      held,
      busy,
    };
  };

  const sendVitals = () => { try { emit("vitals", vitals()); } catch { /* the strip is cosmetic */ } };

  // One turn. The phase drives both the status line and the tagging of captured output, so it
  // is set here rather than inside the sink.
  async function send(text) {
    if (busy) return { ok: false, error: "A turn is already running." };
    busy = true;
    phase = "think";
    emit("turn/start", { text });
    sendVitals();
    try {
      const answer = await agent.send(String(text), {
        onStatus: (status) => {
          phase = status?.phase || "";
          emit("turn/phase", { phase, round: status?.round || 0, tool: status?.tool || "" });
          sendVitals();
        },
      });
      return { ok: true, stopped: Boolean(answer?.stopped), text: answer?.text || "" };
    } catch (error) {
      emit("stream", { kind: "error", text: error?.message || String(error) });
      return { ok: false, error: error?.message || String(error) };
    } finally {
      busy = false;
      phase = "";
      lastAt = Date.now();
      emit("turn/end", {});
      sendVitals();
    }
  }

  // Any slash command, through the same `handleCommand` the terminal calls. This is the
  // reason the app has the CLI's whole feature set on the first day: /learn, /soul, /recall,
  // /jobs, /soma, /cost, /status, /memory, /skills, /checkpoints, /team, /audit and the rest
  // all work here, and their output arrives through the sink like everything else.
  async function command(line) {
    if (busy) return { ok: false, error: "Wait for the current turn to finish." };
    busy = true;
    phase = "plain";
    try {
      const done = await repl.handleCommand(String(line), {
        agent,
        config,
        workspace,
        rl: null,
        learning,
        soul: standing,
        recall: sessions,
        soma: body,
        jobs: upkeep,
        // The window has no terminal chrome to redraw, and re-measuring is what the REPL does
        // to keep the two-half prompt cache honest; both are answered with the vitals event.
        measure: async () => {},
        drawStatus: () => {},
      });
      return { ok: true, exit: done === "exit" };
    } catch (error) {
      emit("stream", { kind: "error", text: error?.message || String(error) });
      return { ok: false, error: error?.message || String(error) };
    } finally {
      busy = false;
      lastAt = Date.now();
      sendVitals();
    }
  }

  function answer(id, decision) {
    const resolve = waiting.get(id);
    if (!resolve) return false;
    waiting.delete(id);
    resolve(decision);
    return true;
  }

  // ---- the control surface -------------------------------------------------------------------
  //
  // A picker in the window does not assign a config key. Each one runs the slash command that
  // owns that setting, because every one of those commands does more than assign: /model
  // re-resolves the tool protocol and re-offers a context fit, /mode rebuilds the cached system
  // prompt, /theme changes the palette both front ends read, /think flips a flag the provider
  // body is built from and writes it to disk. A dropdown that set `config.model` itself would
  // leave the agent talking to a new model through the old model's tool protocol — so there is
  // exactly one path into a setting, and the window is on it.
  const CONTROLS = {
    model: (value) => `/model ${String(value).trim()}`,
    mode: (value) => `/mode ${String(value).trim()}`,
    theme: (value) => `/theme ${String(value).trim()}`,
    thinking: (value) => `/think ${value ? "on" : "off"}`,
  };

  // The window is told the truth after every control change, whatever the command decided: an
  // unknown model name is refused by /model, so the picker reads its own state back from
  // `info().controls` rather than trusting the row that was clicked.
  async function setControl(name, value) {
    const key = String(name || "");
    if (!Object.prototype.hasOwnProperty.call(CONTROLS, key)) {
      return { ok: false, error: `Unknown control "${key}".` };
    }
    if (busy) return { ok: false, error: "Wait for the current turn to finish." };
    const done = await command(CONTROLS[key](value));
    return { ...done, controls: info().controls };
  }

  // The provider's own list, not a table written here. Ollama and LM Studio answer with what is
  // pulled onto the machine; a hosted API answers with what the key can reach. Either way the
  // model the session is already using is included even when the listing fails, because a
  // picker with nothing in it is worse than a picker with one true row.
  async function models() {
    let list = [];
    let trouble = "";
    try {
      list = await agent.provider.listModels();
    } catch (error) {
      trouble = error?.message || String(error);
    }
    const names = [...new Set((Array.isArray(list) ? list : []).map((name) => String(name)).filter(Boolean))];
    if (config.model && !names.includes(config.model)) names.unshift(String(config.model));
    return { ok: !trouble, models: names, current: config.model || "", provider: config.provider || "", error: trouble };
  }

  // ---- the security work ---------------------------------------------------------------------
  //
  // The window runs the same audit the terminal runs — `runAudit` from the REPL, the same
  // controller, the same detectors, the same rule about live targets — and differs only in what
  // it does with the result. The trace still streams line by line, because an audit that shows
  // only a verdict is an audit you cannot check; the findings table does not, because the window
  // draws it from the report object instead of reading columns of text.

  const authorizing = new Map();
  let nextTyped = 1;
  let lastSecurity = null;

  // A live probe is the one thing in this product that reaches off the machine, so it is not
  // granted by a click. The window asks the user to type the hostname and sends back exactly
  // what was typed; whether that authorizes anything is decided inside `runAudit`, which is
  // also where the terminal's answer is judged. Neither front end can widen the rule.
  function authorize({ target }) {
    const id = `host-${nextTyped += 1}`;
    return new Promise((resolve) => {
      authorizing.set(id, resolve);
      emit("authorize/request", { id, target: String(target || "") });
    });
  }

  function authorized(id, typed) {
    const resolve = authorizing.get(id);
    if (!resolve) return false;
    authorizing.delete(id);
    resolve(String(typed ?? ""));
    return true;
  }

  async function audit(input = {}) {
    if (busy) return { ok: false, error: "Wait for the current turn to finish." };
    // The fields are turned back into flags so that `parseAuditFlags` validates them: the
    // hostname, the severity floor and the refusal of anything it does not recognise are all
    // checked by the code the terminal uses, not by a second copy of the rules living here.
    const parts = [];
    const target = String(input.target || "").trim().split(/\s+/)[0];
    if (target) parts.push(`--target=${target}`);
    if (input.deep) parts.push("--deep");
    // The window's tick is a plain yes or no, so it is sent as the explicit flag rather than left
    // unset: unset means "decide from the mode", and a user who cleared the box in hack mode meant
    // to clear it. `--no-review` is what says so.
    if (input.review !== undefined) parts.push(input.review ? "--review" : "--no-review");
    if (input.threatModel) parts.push(`--profile=${String(input.threatModel).trim()}`);
    if (input.baseline) parts.push(`--baseline=${String(input.baseline).trim()}`);
    if (input.minSeverity) parts.push(`--severity=${String(input.minSeverity).trim()}`);
    const flags = repl.parseAuditFlags(parts.join(" "));
    if (flags.error) return { ok: false, error: flags.error };

    busy = true;
    phase = "plain";
    const started = Date.now();
    emit("audit/start", { target: flags.target, deep: flags.deep, minSeverity: flags.minSeverity, review: flags.review });
    sendVitals();
    try {
      // The agent goes in so the review pass can ask the configured model about the real lines,
      // and so those tokens are counted against this session instead of vanishing off the meter.
      const report = await repl.runAudit(flags, { workspace, config, rl: null, agent, authorize, printReport: false });
      if (!report) return { ok: false, error: "The audit stopped before it could report." };
      // `report.target` is the effective one, which is empty when the typed hostname did not match.
      // The requested one is kept beside it so the window can say what was asked for and refused.
      const done = { ...report, requested: flags.target, deep: Boolean(flags.deep), took: Date.now() - started };
      lastSecurity = {
        headline: done.headline || "",
        counts: done.counts || {},
        threatModel: done.threatModel?.label || done.threatModel?.name || "General",
        findings: Array.isArray(done.findings) ? done.findings.length : 0,
        rawFindings: Array.isArray(done.findings) ? done.findings : [],
        evidence: Array.isArray(done.findings) ? done.findings.filter((finding) => Array.isArray(finding.evidence) && finding.evidence.length).length : 0,
        baseline: done.baseline ? {
          added: done.baseline.newFindings?.length || 0,
          resolved: done.baseline.resolved?.length || 0,
          increased: done.baseline.severityIncreases?.length || 0,
          savedAt: done.baseline.savedAt || "",
        } : null,
        at: Date.now(),
      };
      emit("audit/report", done);
      return { ok: true, report: done };
    } catch (error) {
      emit("stream", { kind: "error", text: error?.message || String(error) });
      return { ok: false, error: error?.message || String(error) };
    } finally {
      // Whatever happened, the question is over. Leaving a promise parked here would hang the
      // next audit behind a dialog the window has already closed.
      for (const [, resolve] of authorizing) resolve("");
      authorizing.clear();
      busy = false;
      phase = "";
      lastAt = Date.now();
      emit("audit/end", {});
      sendVitals();
    }
  }

  // The range: the detectors turned on bugs the product planted itself. Nothing is executed,
  // nothing is written, no host is contacted, so it needs neither approval nor authorization —
  // which is why it is a button rather than a command with flags.
  async function runRange(only = "") {
    if (busy) return { ok: false, error: "Wait for the current turn to finish." };
    busy = true;
    phase = "plain";
    sendVitals();
    try {
      const result = await repl.runRangeCommand(String(only || ""), { workspace, printResult: false });
      emit("range/report", result);
      return { ok: true, range: result };
    } catch (error) {
      emit("stream", { kind: "error", text: error?.message || String(error) });
      return { ok: false, error: error?.message || String(error) };
    } finally {
      busy = false;
      phase = "";
      lastAt = Date.now();
      sendVitals();
    }
  }

  async function auditDependencies() {
    if (busy) return { ok: false, error: "Wait for the current turn to finish." };
    busy = true;
    phase = "plain";
    sendVitals();
    try {
      const lockfiles = [];
      const sourceFiles = [];
      for (const root of workspace.roots || []) {
        for await (const entry of workspace.walk(root)) {
          if (entry.kind !== "file") continue;
          const base = path.basename(entry.rel);
          if (["package-lock.json", "requirements.txt", "Cargo.lock"].includes(base)) {
            const content = await workspace.readFile(entry.abs).catch(() => null);
            if (content) lockfiles.push({ file: entry.rel, content });
          } else if (/\.(?:js|mjs|cjs|ts|tsx|py|rs)$/i.test(base) && entry.size < 256 * 1024) {
            const content = await workspace.readFile(entry.abs).catch(() => null);
            if (content) sourceFiles.push({ file: entry.rel, content });
          }
        }
      }
      const auditRes = await dependency.auditDependencies({ lockfiles, sourceFiles });
      emit("audit/dependencies", auditRes);
      return { ok: true, dependencies: auditRes };
    } catch (error) {
      emit("stream", { kind: "error", text: error?.message || String(error) });
      return { ok: false, error: error?.message || String(error) };
    } finally {
      busy = false;
      phase = "";
      lastAt = Date.now();
      sendVitals();
    }
  }

  async function auditCompliance() {
    if (busy) return { ok: false, error: "Wait for the current turn to finish." };
    busy = true;
    phase = "plain";
    sendVitals();
    try {
      const currentFindings = lastSecurity?.rawFindings || [];
      const result = compliance.evaluateCompliance(currentFindings);
      emit("audit/compliance", result);
      return { ok: true, compliance: result };
    } catch (error) {
      emit("stream", { kind: "error", text: error?.message || String(error) });
      return { ok: false, error: error?.message || String(error) };
    } finally {
      busy = false;
      phase = "";
      lastAt = Date.now();
      sendVitals();
    }
  }

  async function threatModel(profile = "general") {
    if (busy) return { ok: false, error: "Wait for the current turn to finish." };
    busy = true;
    phase = "plain";
    sendVitals();
    try {
      const files = [];
      for (const root of workspace.roots || []) {
        for await (const entry of workspace.walk(root)) {
          if (entry.kind !== "file" || entry.size > 256 * 1024) continue;
          if (/\.(?:js|mjs|cjs|ts|tsx|jsx|py|go|rs|rb|php|java|cs|c|cpp|h|json|ya?ml)$/i.test(entry.rel)) {
            const content = await workspace.readFile(entry.abs).catch(() => null);
            if (content) files.push({ abs: entry.abs, rel: entry.rel, content });
          }
          if (files.length >= 200) break;
        }
      }
      const selected = threatmodel.threatProfile(profile);
      const model = threatmodel.analyzeStrideThreats(files, { profile: selected });
      emit("audit/threatmodel", model);
      return { ok: true, threatModel: model };
    } catch (error) {
      emit("stream", { kind: "error", text: error?.message || String(error) });
      return { ok: false, error: error?.message || String(error) };
    } finally {
      busy = false;
      phase = "";
      lastAt = Date.now();
      sendVitals();
    }
  }

  // Hack mode through the command that owns it, so the posture, the tool set, the briefing and
  // the cached system prompt all change in one place. A toggle that set `config.mode` itself
  // would leave the model still reading yesterday's briefing.
  async function setHack(on) {
    const done = await command(on ? "/hack on" : "/hack off");
    return { ...done, mode: config.mode, hack: config.mode === "hack" };
  }

  async function dispose() {
    upkeep?.stop();
    for (const [, resolve] of waiting) resolve("deny");
    waiting.clear();
    // An unanswered hostname resolves to the empty string, which fails the comparison in
    // `runAudit` and downgrades the run to reading code. A closing window can never widen scope.
    for (const [, resolve] of authorizing) resolve("");
    authorizing.clear();
    if (body) {
      try { await body.slumber({ reason: "exit" }); } catch { /* a session must be able to end */ }
    }
    ui.setSink(null);
    ui.setWatcher(null);
  }

  upkeep?.start({});
  for (const trouble of upkeep?.problems || []) emit("stream", { kind: "notice", text: trouble });

  // What the window needs before it can draw anything: the palette, the commands for the
  // palette and the ghost text, the folders, and who made this.
  const info = () => ({
    product: prompt.PRODUCT?.name || "Super Nastik",
    about: prompt.ABOUT || "",
    version: prompt.PRODUCT?.version || "",
    // Who made this, read from the one record that holds it. The window prints these strings
    // verbatim; none of them is written a second time in the page.
    company: {
      name: prompt.PRODUCT?.publisher || "Nastik AI",
      developer: prompt.PRODUCT?.developer || "",
      tagline: prompt.PRODUCT?.tagline || "",
      site: prompt.PRODUCT?.site || "",
      contact: prompt.PRODUCT?.contact || "",
      licence: prompt.PRODUCT?.licence || "",
      privacy: prompt.PRODUCT?.privacy || "",
      family: [...(prompt.PRODUCT?.family || [])].map((entry) => ({ name: entry.name, what: entry.what })),
    },
    folders: [...(workspace.roots || [])],
    theme: themeVars(theme.THEMES, theme.resolveThemeName(config.theme)),
    themes: Object.entries(theme.THEMES).map(([name, entry]) => ({ name, label: entry.label, dark: entry.dark !== false })),
    commands: repl.COMMANDS.map((entry) => ({ name: entry.name, hint: entry.hint })),
    // Everything a picker in the window needs to draw itself and to know what is selected. The
    // lists come from the modules that own them, so a new permission mode reaches the dropdown
    // without an edit here.
    controls: {
      provider: config.provider || "",
      model: config.model || "",
      mode: config.mode || "ask",
      modes: [...(settings.MODES || [])],
      theme: theme.resolveThemeName(config.theme),
      thinking: Boolean(config.thinking),
      thinkingBudget: Number(config.thinkingBudget ?? -1),
      // Whether the model can show its reasoning at all. Turning the toggle on for a model that
      // never emits any would be a switch that does nothing, and the window says so instead.
      reasoning: Boolean(providers.capabilitiesFor(config)?.supportsThinking),
      nativeTools: Boolean(agent.nativeTools),
    },
    features: {
      learn: Boolean(learning),
      soul: Boolean(standing),
      recall: Boolean(sessions),
      soma: Boolean(body),
      jobs: Boolean(upkeep),
    },
    // The severity ladder and the confidence words come from the findings module rather than
    // being spelled again in the window, so a new rung appears in the filter without an edit
    // here; the specimen count is what the range scoreboard counts up to.
    security: {
      hack: config.mode === "hack",
      severity: [...findings.SEVERITY],
      confidence: [...findings.CONFIDENCE],
      specimens: range.RANGE_SIZE,
      lastAudit: lastSecurity,
    },
    vitals: vitals(),
  });

  return {
    agent,
    config,
    workspace,
    info,
    vitals,
    send,
    command,
    answer,
    audit,
    authorized,
    range: runRange,
    auditDependencies,
    auditCompliance,
    threatModel,
    setHack,
    setControl,
    models,
    dispose,
    stop: () => agent.stop(),
  };
}

export default { createCore, coreDir, themeVars, capOutput };





