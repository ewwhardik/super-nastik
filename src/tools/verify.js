// Verification: let the model check its own work instead of handing the user broken code.
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { analyzeSource, INDEXED_LANGUAGES, isIndexable } from "../language.js";
import { diagnose, formatDiagnostics, GATE_LIMITS } from "../diagnostics.js";
import { parseFailures, recordRun, formatRun, historyFor, resetTestRuns, detectRunner } from "../testrun.js";
import { indexFor } from "../codeindex.js";
import { impactOf, narrowCommand, formatImpact, IMPACT_LIMITS } from "../impact.js";
import { screenCommand, executeCommand } from "./shell.js";

const JS_EXT = new Set([".js", ".mjs", ".cjs"]);
const JSON_EXT = new Set([".json", ".jsonc", ".webmanifest"]);
const PY_EXT = new Set([".py", ".pyi"]);

// Files we can parse but not with a compiler we are sure exists. Reported, never guessed at.
const UNCHECKED = new Set([
  ".ts", ".tsx", ".jsx", ".mts", ".cts", ".vue", ".svelte", ".go", ".rs",
  ".java", ".cs", ".kt", ".rb", ".php", ".c", ".h", ".cc", ".cpp", ".hpp",
]);

function fail(message) {
  return { ok: false, summary: "failed", output: message, error: message };
}

// Run a program directly, with no shell in the way, so paths with spaces cannot bite.
function spawnDirect(file, args, { cwd, timeoutMs = 20_000 } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(file, args, { cwd, env: { ...process.env, NO_COLOR: "1" }, windowsHide: true });
    } catch (error) {
      resolve({ code: null, output: error.message });
      return;
    }
    let output = "";
    const collect = (chunk) => { if (output.length < 16_000) output += chunk.toString("utf8"); };
    child.stdout?.on("data", collect);
    child.stderr?.on("data", collect);
    const timer = setTimeout(() => { try { child.kill(); } catch { /* gone */ } }, timeoutMs);
    if (timer.unref) timer.unref();
    child.on("error", (error) => { clearTimeout(timer); resolve({ code: null, output: `${output}\n${error.message}`.trim() }); });
    child.on("close", (code) => { clearTimeout(timer); resolve({ code, output }); });
  });
}

let pythonCommand;
async function findPython() {
  if (pythonCommand !== undefined) return pythonCommand;
  for (const candidate of process.platform === "win32" ? ["python", "python3"] : ["python3", "python"]) {
    const probe = await spawnDirect(candidate, ["--version"], { timeoutMs: 5000 });
    if (probe.code === 0) { pythonCommand = candidate; return pythonCommand; }
  }
  pythonCommand = null;
  return pythonCommand;
}

async function withTempFile(content, ext, fn) {
  const file = path.join(os.tmpdir(), `nastik-check-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}${ext}`);
  await fs.writeFile(file, content, "utf8");
  try { return await fn(file); } finally { await fs.rm(file, { force: true }); }
}

// Parse-check a file's contents. Never writes to the workspace and never runs the code.
export async function validateSyntax(name, content) {
  const ext = path.extname(String(name ?? "")).toLowerCase();
  const body = String(content ?? "");

  if (JSON_EXT.has(ext)) {
    try { JSON.parse(body); return { checked: true, ok: true, language: "json" }; }
    catch (error) { return { checked: true, ok: false, language: "json", error: error.message }; }
  }

  if (JS_EXT.has(ext)) {
    const isModule = /^\s*(?:import|export)[\s{*]/m.test(body);
    const tempExt = ext === ".cjs" ? ".cjs" : isModule ? ".mjs" : ".cjs";
    const run = await withTempFile(body, tempExt, (file) => spawnDirect(process.execPath, ["--check", file], { timeoutMs: 20_000 }));
    if (run.code === 0) return { checked: true, ok: true, language: "javascript" };
    const cleaned = String(run.output || "")
      .split("\n")
      .filter((line) => line.trim() && !/^\s*at\s/.test(line) && !/^Node\.js v/.test(line))
      .join("\n")
      .replace(/\S*nastik-check-[\w.-]+/g, String(name));
    return { checked: true, ok: false, language: "javascript", error: cleaned.trim() || "the file does not parse" };
  }

  if (PY_EXT.has(ext)) {
    const python = await findPython();
    // With no interpreter to ask, the bundled tokenizer is a narrower reader rather than no
    // reader at all: it finds an unterminated string, a bracket left open and an indent that
    // cannot be made sense of. Those are the faults an edit actually introduces, so they are
    // reported as a failed check — while the note says which reader spoke, because a file that
    // passes here has not been parsed by Python and may still be wrong in a way only Python
    // would catch.
    if (!python) {
      const read = analyzeSource(body, { file: name });
      const first = read.problems[0];
      if (first) {
        return {
          checked: true, ok: false, language: "python",
          error: `line ${first.line}: ${first.message} (read by the bundled tokenizer — no Python interpreter on PATH)`,
        };
      }
      return {
        checked: false, ok: true, language: "python",
        note: "no Python interpreter on PATH, so only the bundled tokenizer read this file:"
          + " it finds an unterminated string, an unclosed bracket or a broken indent, and not"
          + " every syntax error Python would refuse",
      };
    }
    const program = [
      "import ast, sys",
      "try:",
      "    ast.parse(open(sys.argv[1], encoding='utf-8').read())",
      "except SyntaxError as problem:",
      "    sys.stderr.write('line %s column %s: %s' % (problem.lineno, problem.offset, problem.msg))",
      "    sys.exit(1)",
    ].join("\n");
    const run = await withTempFile(body, ".py", (file) => spawnDirect(python, ["-c", program, file], { timeoutMs: 20_000 }));
    if (run.code === 0) return { checked: true, ok: true, language: "python" };
    return { checked: true, ok: false, language: "python", error: String(run.output || "").trim() || "the file does not parse" };
  }

  if (UNCHECKED.has(ext)) return { checked: false, ok: true, note: `no bundled parser for ${ext} files` };
  return { checked: false, ok: true, note: "not a source file" };
}

// Called by every tool that writes code, so a fault is reported in the same round it is
// made. Two gates run here, in the order a person would want them: does the file parse, and
// then — for the languages the index reads — does it still hold together with the files around
// it. The second gate needs the session to reach the other files, so a caller that has one
// passes it; a caller that does not still gets the syntax check it always got.
export async function afterWriteNote(name, content, { ctx, abs, before } = {}) {
  const check = await validateSyntax(name, content);
  if (check.checked && !check.ok) {
    return `\nSYNTAX CHECK FAILED for ${name}:\n${check.error}\nFix this now with edit_file before doing anything else. Do not tell the user the work is done.`;
  }
  const head = check.checked ? `\nSyntax check passed (${check.language}).` : "";
  if (!ctx?.ws || !abs) return head;
  if (ctx.config?.postEditCheck === false) return head;
  let report = null;
  try {
    report = await diagnose({
      abs, rel: name, content, before, ws: ctx.ws, signal: ctx.signal,
      callers: ctx.config?.postEditCallers !== false,
    });
  } catch { return head; }
  return `${head}${formatDiagnostics(report)}`;
}

const CHECKABLE = new Set([...JS_EXT, ...JSON_EXT, ...PY_EXT]);

export const checkSyntaxTool = {
  name: "check_syntax",
  title: "Check",
  group: "verify",
  risk: "safe",
  description: `Parse-check files without running them, and check ${INDEXED_LANGUAGES} against the files around them: imports that point at nothing, names taken from a module that does not export them, bindings declared twice. Give it a file to check one, or a folder to check every source file under it. Use it after writing code, and before telling the user a change is finished.`,
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "File or folder to check (default the attached folder root)" },
      bindings: { type: "boolean", description: `Include the binding checks for ${INDEXED_LANGUAGES} (default true)` },
    },
  },
  summarize: (args) => String(args?.path || "."),
  async preview() { return null; },
  async run(args, ctx) {
    const resolved = ctx.ws.resolve(args?.path || ".");
    if (!resolved.ok) return fail(resolved.error);
    const stat = await ctx.ws.stat(resolved.abs);
    if (!stat) return fail(`Not found: ${resolved.rel}`);
    const wantBindings = args?.bindings !== false;

    const targets = [];
    if (stat.isFile()) targets.push(resolved.abs);
    else {
      for await (const file of ctx.ws.walk({ root: resolved.abs, maxFiles: 20_000 })) {
        if (ctx.signal?.aborted) break;
        if (targets.length >= 120) break;
        const ext = path.extname(file.abs).toLowerCase();
        if (CHECKABLE.has(ext) || (wantBindings && isIndexable(file.abs))) targets.push(file.abs);
      }
    }
    if (!targets.length) {
      return {
        ok: true,
        summary: "nothing to check",
        output: `No checkable files under ${resolved.rel}. check_syntax parses JavaScript, JSON and Python, and checks bindings in ${INDEXED_LANGUAGES}.`,
      };
    }

    const problems = [];
    const notes = [];
    let checked = 0;
    let skipped = 0;
    let bound = 0;
    let faults = 0;
    for (const abs of targets) {
      if (ctx.signal?.aborted) break;
      let content;
      try { content = await ctx.ws.readFile(abs); } catch { continue; }
      const rel = ctx.ws.display(abs);
      const result = await validateSyntax(rel, content);
      if (result.checked) {
        checked += 1;
        if (!result.ok) { problems.push(`${rel}\n  ${String(result.error).split("\n").join("\n  ")}`); continue; }
      } else skipped += 1;
      if (!wantBindings || !isIndexable(abs)) continue;
      // One file at a time is a poor place to ask who imports it, so the caller-side check
      // is left to the post-edit gate, which knows what the exports were a moment ago.
      const report = await diagnose({ abs, rel, content, ws: ctx.ws, signal: ctx.signal, callers: false });
      if (!report.indexed) continue;
      bound += 1;
      const errors = report.findings.filter((one) => one.severity === "error");
      if (!errors.length) continue;
      faults += errors.length;
      notes.push(`${rel}\n${errors.map((one) => `  line ${one.line}  ${one.message}`).join("\n")}`);
    }

    const head = [
      `parsed ${checked} file${checked === 1 ? "" : "s"}`,
      skipped ? `skipped ${skipped} with no bundled parser` : "",
      bound ? `checked bindings in ${bound}` : "",
    ].filter(Boolean).join(", ");
    const data = { checked, problems: problems.length, bindings: bound, faults };
    if (!problems.length && !notes.length) {
      return { ok: true, summary: `${checked || bound} clean`, output: `${head}\nEverything parses, and every import resolves.`, data };
    }
    const body = [
      problems.length ? problems.join("\n\n") : "",
      notes.length ? `${faults} binding problem${faults === 1 ? "" : "s"}:\n\n${notes.join("\n\n")}` : "",
    ].filter(Boolean).join("\n\n");
    const counted = [
      problems.length ? `${problems.length} do not parse` : "",
      faults ? `${faults} binding problem${faults === 1 ? "" : "s"}` : "",
    ].filter(Boolean).join(", ");
    return {
      ok: false,
      summary: counted,
      output: `${head}\n\n${body}\n\nFix these before continuing.\n${GATE_LIMITS}`,
      error: counted,
      data,
    };
  },
};

const SAFE_VERIFY = /(--check\b|--noEmit\b|\bvet\b|\bclippy\b|cargo check\b|\blint\b|\beslint\b|\bruff\b|\bflake8\b|\bmypy\b|\btsc\b)/;
const AUTO_ORDER = ["check", "test", "typecheck", "lint", "build"];

// A filter is spliced into a command line, so it is checked rather than quoted around. A
// name with a semicolon in it is not a test name anybody wrote; it is the beginning of a
// second command, and the right answer to it is no.
const SHELL_META = /[;&|`$><(){}\n\r\\"']/;

// How each runner is told to run one test rather than all of them.
const FILTER_FLAG = {
  node: (value) => `--test-name-pattern "${value}"`,
  jest: (value) => `-t "${value}"`,
  vitest: (value) => `-t "${value}"`,
  mocha: (value) => `--grep "${value}"`,
  pytest: (value) => `-k "${value}"`,
  go: (value) => `-run "${value}"`,
  cargo: (value) => `"${value}"`,
};

// Flags meant for the runner have to get past the package manager first.
const PASS_THROUGH = /^\s*(npm|pnpm|bun)\s+(?:run\s+\S+|test)\b/;
const WRAPPER = /^\s*(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(\S+)/;

async function scriptBehind(ctx, cwd, command) {
  const found = WRAPPER.exec(String(command ?? ""));
  if (!found) return "";
  const pkg = await readJson(ctx, path.join(cwd, "package.json"));
  const scripts = pkg?.scripts && typeof pkg.scripts === "object" ? pkg.scripts : {};
  const named = scripts[found[1]] ?? (found[1] === "test" ? scripts.test : "");
  return typeof named === "string" ? named : "";
}

const lastLines = (text, count) => {
  const list = String(text ?? "").replace(/\r\n?/g, "\n").split("\n").filter((row) => row.trim());
  return list.slice(-count).join("\n");
};

async function readJson(ctx, abs) {
  const stat = await ctx.ws.stat(abs);
  if (!stat?.isFile()) return null;
  try { return JSON.parse(await ctx.ws.readFile(abs)); } catch { return null; }
}

async function isFile(ctx, abs) {
  const stat = await ctx.ws.stat(abs);
  return Boolean(stat?.isFile());
}

// Work out how this project checks itself, from whatever manifest it happens to use.
export async function detectVerifyCommands(ctx, root) {
  const found = [];
  const add = (what, command) => { if (!found.some((entry) => entry.what === what)) found.push({ what, command }); };

  const pkg = await readJson(ctx, path.join(root, "package.json"));
  if (pkg) {
    const scripts = pkg.scripts && typeof pkg.scripts === "object" ? pkg.scripts : {};
    let runner = "npm run";
    if (await isFile(ctx, path.join(root, "pnpm-lock.yaml"))) runner = "pnpm run";
    else if (await isFile(ctx, path.join(root, "bun.lockb"))) runner = "bun run";
    else if (await isFile(ctx, path.join(root, "yarn.lock"))) runner = "yarn run";
    const pick = (names) => names.find((name) => typeof scripts[name] === "string" && scripts[name].trim());
    const script = {
      check: pick(["check", "verify", "validate"]),
      test: pick(["test", "tests", "test:unit"]),
      typecheck: pick(["typecheck", "type-check", "tsc"]),
      lint: pick(["lint", "eslint"]),
      build: pick(["build", "compile", "bundle"]),
    };
    for (const what of AUTO_ORDER) if (script[what]) add(what, `${runner} ${script[what]}`);
  }
  if (await isFile(ctx, path.join(root, "Cargo.toml"))) {
    add("check", "cargo check");
    add("test", "cargo test");
    add("lint", "cargo clippy");
    add("build", "cargo build");
  }
  if (await isFile(ctx, path.join(root, "go.mod"))) {
    add("check", "go vet ./...");
    add("test", "go test ./...");
    add("build", "go build ./...");
  }
  if ((await isFile(ctx, path.join(root, "pyproject.toml"))) || (await isFile(ctx, path.join(root, "requirements.txt")))) {
    const python = (await findPython()) || "python3";
    add("test", `${python} -m pytest -q`);
    add("lint", `${python} -m ruff check .`);
  }
  if (await isFile(ctx, path.join(root, "Makefile"))) {
    let body = "";
    try { body = await ctx.ws.readFile(path.join(root, "Makefile")); } catch { /* unreadable */ }
    for (const what of AUTO_ORDER) {
      if (new RegExp(`^${what}\\s*:`, "m").test(body)) add(what, `make ${what}`);
    }
  }
  return found;
}

export const verifyTool = {
  name: "verify",
  title: "Verify",
  group: "verify",
  risk: "exec",
  description: "Run this project's own check, test, lint, typecheck or build command, chosen automatically from its manifest. Call it after finishing a change so failures come back to you rather than to the user. Read the output and fix what it reports.",
  parameters: {
    type: "object",
    properties: {
      what: { type: "string", description: "One of: auto, check, test, lint, typecheck, build (default auto)" },
      command: { type: "string", description: "Exact command to run instead of the detected one" },
      cwd: { type: "string", description: "Folder to run in, relative to an attached folder" },
    },
  },
  summarize: (args) => String(args?.command || args?.what || "auto"),
  async preview(args, ctx) {
    if (args?.command) return `$ ${String(args.command).trim()}`;
    if (!ctx) return null;
    const plan = await resolveVerify(args, ctx);
    return plan.command ? `$ ${plan.command}` : null;
  },
  async run(args, ctx) {
    const plan = await resolveVerify(args, ctx);
    if (!plan.command) return fail(plan.error);

    const screened = screenCommand(plan.command);
    if (!screened.ok) return { ok: false, summary: "blocked", output: screened.reason, error: screened.reason };

    const decision = await ctx.approve({
      kind: "exec",
      key: "verify",
      readOnly: SAFE_VERIFY.test(plan.command),
      title: `Verify: ${plan.command}`,
      detail: `$ ${plan.command}\n  reason: verify the change (${plan.what})`,
    });
    if (decision === "deny") {
      const message = "The user denied the verification command. Do not retry it; say plainly that the change is unverified.";
      return { ok: false, summary: "denied", output: message, error: message };
    }

    const maxChars = ctx.config?.maxOutputChars ?? 30_000;
    const result = await executeCommand(plan.command, {
      cwd: plan.cwd,
      timeoutMs: Math.max(ctx.config?.commandTimeoutMs ?? 120_000, 300_000),
      maxChars,
      signal: ctx.signal,
    });
    const header = `$ ${plan.command}\n[${plan.what} — ${result.status} in ${result.ms}ms, cwd ${ctx.ws.display(plan.cwd)}]`;
    const tail = result.ok
      ? "Verification passed."
      : "Verification failed. Read the output above, fix the cause, then verify again.";
    return {
      ok: result.ok,
      summary: `${plan.what}: ${result.status}`,
      output: `${header}\n${result.output || "(no output)"}\n\n${tail}`,
      error: result.ok ? undefined : `${plan.what} failed: ${result.status}`,
      data: { what: plan.what, code: result.code, ms: result.ms },
    };
  },
};

async function resolveVerify(args, ctx) {
  let cwd = ctx.ws.primary;
  if (args?.cwd) {
    const resolved = ctx.ws.resolve(args.cwd);
    if (!resolved.ok) return { error: resolved.error };
    const stat = await ctx.ws.stat(resolved.abs);
    if (!stat?.isDirectory()) return { error: `${resolved.rel} is not a folder.` };
    cwd = resolved.abs;
  }
  if (args?.command) return { command: String(args.command).trim(), what: "custom", cwd };

  const wanted = String(args?.what || "auto").toLowerCase();
  const available = await detectVerifyCommands(ctx, cwd);
  if (!available.length) {
    return { error: `No check, test or build command could be detected in ${ctx.ws.display(cwd)}. Pass command explicitly, or use run_command.` };
  }
  if (wanted !== "auto") {
    const match = available.find((entry) => entry.what === wanted);
    if (!match) {
      return { error: `This project has no ${wanted} command. Detected: ${available.map((entry) => `${entry.what} (${entry.command})`).join(", ")}.` };
    }
    return { ...match, cwd };
  }
  return { ...available[0], cwd };
}

// Which command runs this project's tests, and how to tell it to run only one of them.
async function resolveTests(args, ctx) {
  let cwd = ctx.ws.primary;
  if (args?.cwd) {
    const resolved = ctx.ws.resolve(args.cwd);
    if (!resolved.ok) return { error: resolved.error };
    const stat = await ctx.ws.stat(resolved.abs);
    if (!stat?.isDirectory()) return { error: `${resolved.rel} is not a folder.` };
    cwd = resolved.abs;
  }

  let command = String(args?.command || ctx.config?.testCommand || "").trim();
  if (!command) {
    const available = await detectVerifyCommands(ctx, cwd);
    const found = available.find((entry) => entry.what === "test");
    if (!found) {
      const seen = available.map((entry) => entry.what).join(", ") || "none";
      return {
        error: `No test command could be detected in ${ctx.ws.display(cwd)} (found: ${seen}).`
          + " Pass command explicitly, or set testCommand, or use run_command if this project's"
          + " tests are run some other way.",
      };
    }
    command = found.command;
  }

  const filter = String(args?.filter || "").trim();
  if (!filter) return { command, cwd, filter: "" };
  if (SHELL_META.test(filter)) {
    return { error: "That filter has shell punctuation in it. Pass the test's name as plain text." };
  }
  const behind = await scriptBehind(ctx, cwd, command);
  const runner = detectRunner("", `${command} ${behind}`);
  const flag = FILTER_FLAG[runner];
  if (!flag) {
    return {
      error: `The runner behind "${command}" could not be identified, so a name filter cannot be`
        + " added safely. Run the whole suite, or pass the exact command including the runner's own filter flag.",
    };
  }
  const joined = PASS_THROUGH.test(command) ? `${command} -- ${flag(filter)}` : `${command} ${flag(filter)}`;
  return { command: joined, cwd, filter, runner };
}

// What the model reads back. The structured list comes first, because that is the part it can
// act on; the runner's own output follows, trimmed when the failures were understood and kept
// whole when they were not. A run this module could not parse has to arrive complete, or the
// one line naming the real cause is the line that got cut.
function report(plan, ctx, result, run, progress) {
  const where = ctx.ws.display(plan.cwd);
  const head = `$ ${plan.command}\n[tests — ${result.status} in ${result.ms}ms, cwd ${where}]`;
  const raw = String(result.output || "").trim();
  const body = run.failures.length ? lastLines(raw, 16) : raw;
  const label = run.failures.length ? "Last lines of the run:" : "Output:";
  const counted = run.counts.failed
    ? `${run.counts.failed} failing`
    : result.ok ? `${run.counts.passed || "all"} passing` : result.status;
  return {
    ok: result.ok,
    summary: counted,
    output: [head, formatRun(run, progress), `\n${label}\n${body || "(no output)"}`].join("\n"),
    error: result.ok ? undefined : `tests failed: ${result.status}`,
    data: {
      runner: run.runner,
      passed: run.counts.passed,
      failed: run.counts.failed,
      attempt: progress.attempt,
      verdict: progress.verdict,
      fixed: progress.fixed.length,
      appeared: progress.appeared.length,
    },
  };
}

export const runTestsTool = {
  name: "run_tests",
  title: "Tests",
  group: "verify",
  risk: "exec",
  description: "Run this project's tests and read the failures back as a list: the file, the line, the test's name, and what it expected against what it got. Runs of the same command are compared, so it also says which failures your last edit fixed, which are new since it, and when the same failure has survived three attempts. Use it after changing code that tests cover, and use filter to re-run one failing test while you work on it.",
  parameters: {
    type: "object",
    properties: {
      command: { type: "string", description: "Exact test command (default the project's own, detected from its manifest)" },
      filter: { type: "string", description: "Run only tests whose name contains this text" },
      cwd: { type: "string", description: "Folder to run in, relative to an attached folder" },
    },
  },
  summarize: (args) => String(args?.filter || args?.command || "the test suite"),
  async preview(args, ctx) {
    if (!ctx) return args?.command ? `$ ${String(args.command).trim()}` : null;
    const plan = await resolveTests(args, ctx);
    return plan.command ? `$ ${plan.command}` : null;
  },
  async run(args, ctx) {
    const plan = await resolveTests(args, ctx);
    if (!plan.command) return fail(plan.error);

    const screened = screenCommand(plan.command);
    if (!screened.ok) return { ok: false, summary: "blocked", output: screened.reason, error: screened.reason };

    const decision = await ctx.approve({
      kind: "exec",
      key: "run_tests",
      readOnly: false,
      title: `Run tests: ${plan.command}`,
      detail: `$ ${plan.command}\n  reason: run the tests and read the failures back`,
    });
    if (decision === "deny") {
      const message = "The user denied the test command. Do not retry it; say plainly that the change is untested.";
      return { ok: false, summary: "denied", output: message, error: message };
    }

    const result = await executeCommand(plan.command, {
      cwd: plan.cwd,
      timeoutMs: Math.max(ctx.config?.commandTimeoutMs ?? 120_000, 300_000),
      maxChars: ctx.config?.maxOutputChars ?? 30_000,
      signal: ctx.signal,
    });
    const run = parseFailures(result.output, { command: plan.command, ok: result.ok, limit: 10 });
    const progress = recordRun(historyFor(ctx.ws, plan.command), run);
    return report(plan, ctx, result, run, progress);
  },
};

// ─── running only the tests that can reach the change ────────────────────────────

// Which files this call is about: the ones named, or the ones this turn has already written.
// A turn's own edits are the case worth being good at, because that is the loop — write,
// check, fix — and asking the model to list what it just did is asking it to get it wrong.
async function changedFor(args, ctx) {
  const named = Array.isArray(args?.paths) ? args.paths : (args?.paths ? [args.paths] : []);
  const wanted = named.length ? named.map(String) : (ctx.changedThisTurn?.() ?? []);
  const found = [];
  const missing = [];
  for (const one of wanted) {
    const resolved = ctx.ws.resolve(one);
    if (!resolved.ok) { missing.push(`${one} (${resolved.error})`); continue; }
    if (!(await isFile(ctx, resolved.abs))) { missing.push(`${resolved.rel} (no such file)`); continue; }
    found.push(resolved.abs);
  }
  return { found, missing, named: named.length > 0 };
}

// A path the runner will accept: relative to the folder the command runs in, with forward
// slashes, because every runner here takes those on every platform and a backslash inside a
// rebuilt command line is a path one of them will try to unescape.
const forRunner = (cwd, abs) => path.relative(cwd, abs).split(path.sep).join("/");

export const impactedTestsTool = {
  name: "impacted_tests",
  title: "Impacted",
  group: "verify",
  risk: "exec",
  description: "Run only the test files that can reach what you just changed, instead of the whole suite. It follows the import graph backwards from the changed files — imports and require() calls the index could resolve — and names both the tests it chose and the ones it left out. Use it for the write-check-fix loop on a suite too slow to run in full; run the whole suite with run_tests before you tell the user the work is finished, because a test outside this set can still fail.",
  parameters: {
    type: "object",
    properties: {
      paths: {
        type: "array",
        items: { type: "string" },
        description: "Changed files to trace from (default the files this turn has written)",
      },
      command: { type: "string", description: "Exact test command to narrow (default the project's own)" },
      cwd: { type: "string", description: "Folder to run in, relative to an attached folder" },
      run: { type: "boolean", description: "Run the narrowed command (default true; false reports the set only)" },
    },
  },
  summarize: (args) => {
    const named = Array.isArray(args?.paths) ? args.paths : [];
    if (!named.length) return "what this turn changed";
    return named.length === 1 ? String(named[0]) : `${named.length} changed files`;
  },
  async preview() { return null; },
  async run(args, ctx) {
    const plan = await resolveTests({ command: args?.command, cwd: args?.cwd }, ctx);
    if (!plan.command) return fail(plan.error);

    const changed = await changedFor(args, ctx);
    if (!changed.found.length) {
      const why = changed.named
        ? `None of the paths given could be read: ${changed.missing.join(", ")}.`
        : "Nothing has been written in this turn, so there is no change to trace from."
          + " Pass paths to name the files yourself, or use run_tests to run the whole suite.";
      return { ok: false, summary: "nothing to trace", output: why, error: "no changed file to trace from" };
    }

    const impact = await impactOf(indexFor(ctx.ws), {
      changed: changed.found, root: plan.cwd, signal: ctx.signal,
    });
    const missingNote = changed.missing.length
      ? `\nNot traced, because they could not be read: ${changed.missing.join(", ")}.`
      : "";

    // Nothing reaches the change. Running the suite anyway would pass and prove nothing, so
    // say what that means instead of spending four minutes to be told it.
    if (impact.ok && !impact.tests.length) {
      return {
        ok: true,
        summary: "no test reaches it",
        output: `${formatImpact(impact)}${missingNote}\n\nNothing was run: no test file in this project`
          + " reaches what changed, so the suite would pass without touching it. Either write a"
          + " test for this code, or run the whole suite with run_tests if you think the graph is"
          + ` wrong.\n${IMPACT_LIMITS}`,
        data: { narrowed: false, ran: false, tests: 0, scanned: impact.scanned },
      };
    }

    const behind = await scriptBehind(ctx, plan.cwd, plan.command);
    const narrowed = impact.ok
      ? narrowCommand({
          command: plan.command,
          behind,
          runner: detectRunner("", `${plan.command} ${behind}`),
          files: impact.tests.map((one) => forRunner(plan.cwd, one.abs)),
        })
      : { ok: false, reason: impact.reason };

    const command = narrowed.ok ? narrowed.command : plan.command;
    // The first line of the report and of the approval, in both cases, because "the whole
    // suite ran" is the one thing a caller of this tool must not have to infer.
    const head = narrowed.ok
      ? `Narrowed to ${impact.tests.length} test file${impact.tests.length === 1 ? "" : "s"}.`
      : `The whole suite is running, because the run could not be narrowed: ${narrowed.reason}.`;
    const set = impact.ok ? formatImpact(impact) : `The impacted set could not be worked out: ${impact.reason}.`;

    if (args?.run === false) {
      return {
        ok: true,
        summary: narrowed.ok ? `${impact.tests.length} would run` : "not narrowed",
        output: `${head}\n\n${set}${missingNote}\n\n$ ${command}\nNothing was run: run was false.\n${IMPACT_LIMITS}`,
        data: { narrowed: narrowed.ok, ran: false, tests: impact.ok ? impact.tests.length : 0 },
      };
    }

    const screened = screenCommand(command);
    if (!screened.ok) return { ok: false, summary: "blocked", output: screened.reason, error: screened.reason };

    const decision = await ctx.approve({
      kind: "exec",
      key: "impacted_tests",
      readOnly: false,
      title: `Run tests: ${command}`,
      detail: `$ ${command}\n  reason: ${narrowed.ok
        ? `run the ${impact.tests.length} test file${impact.tests.length === 1 ? "" : "s"} that can reach this change`
        : `run the whole suite — ${narrowed.reason}`}`,
    });
    if (decision === "deny") {
      const message = "The user denied the test command. Do not retry it; say plainly that the change is untested.";
      return { ok: false, summary: "denied", output: message, error: message };
    }

    const result = await executeCommand(command, {
      cwd: plan.cwd,
      timeoutMs: Math.max(ctx.config?.commandTimeoutMs ?? 120_000, 300_000),
      maxChars: ctx.config?.maxOutputChars ?? 30_000,
      signal: ctx.signal,
    });
    const run = parseFailures(result.output, { command, ok: result.ok, limit: 10 });
    // Kept apart from run_tests' history: "which failures your last edit fixed" is only true
    // between runs of the same set of files, and a narrowed run has a different set each time.
    const written = report({ command, cwd: plan.cwd }, ctx, result, run, recordRun(historyFor(ctx.ws, `impacted:${command}`), run));
    return {
      ...written,
      output: `${head}\n\n${set}${missingNote}\n\n${written.output}\n\n${IMPACT_LIMITS}`,
      data: {
        ...written.data,
        narrowed: narrowed.ok,
        ran: true,
        tests: impact.ok ? impact.tests.length : null,
        skipped: impact.ok ? impact.skipped.length : null,
      },
    };
  },
};

export const verifyTools = [checkSyntaxTool, verifyTool, runTestsTool, impactedTestsTool];
export { resetTestRuns };
export default verifyTools;

