// Opening in a window of its own.
//
// A coding agent wants the whole terminal: a pinned header, a status bar, and room
// for a diff. When Super Nastik is started interactively it therefore hands itself
// to a fresh terminal window and lets the shell you typed in go back to being a
// shell. Every case where that would be wrong — a pipe, a one-shot prompt, an
// editor's terminal panel, a machine with no desktop, CI — is refused here instead,
// and the session simply runs in place.
import fs from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { constants as FS } from "node:fs";
import { spawn } from "node:child_process";

// Set in the child so it never spawns a window of its own.
export const WINDOW_MARKER = "SUPER_NASTIK_WINDOW";
// Set in the child so it knows the window closes when it exits, and waits first.
export const OWN_WINDOW_MARKER = "SUPER_NASTIK_OWN_WINDOW";

// An editor's terminal panel is a deliberate choice: the user opened it to work
// there, and tearing the session out of it would be rude.
const EMBEDDED = [
  ["TERM_PROGRAM", /^vscode$/i, "the editor terminal"],
  ["VSCODE_INJECTION", /^1$/, "the editor terminal"],
  ["TERMINAL_EMULATOR", /JediTerm/i, "the editor terminal"],
  ["TERM_PROGRAM", /^Hyper$/i, "Hyper"],
  ["INSIDE_EMACS", /./, "Emacs"],
  ["NVIM", /./, "Neovim"],
  ["ZED_TERM", /./, "the editor terminal"],
];

function embeddedIn(env) {
  for (const [name, pattern, label] of EMBEDDED) {
    if (env[name] && pattern.test(env[name])) return label;
  }
  return null;
}

// Should this process hand itself to a new window? Pure, so it can be tested.
export function windowDecision({
  config = {},
  env = process.env,
  stdin = process.stdin,
  stdout = process.stdout,
  action = "repl",
  oneShot = null,
  platform = process.platform,
} = {}) {
  const no = (reason) => ({ relaunch: false, reason });
  if (env[WINDOW_MARKER] === "1") return no("this is already the new window");
  if (config.window === false) return no("--no-window was given");
  if (action !== "repl") return no(`--${action} prints its answer and exits`);
  if (oneShot !== null && oneShot !== undefined) return no("a one-shot prompt belongs in this shell");
  if (!stdin.isTTY || !stdout.isTTY) return no("the session is not attached to a terminal");
  if (env.CI || env.GITHUB_ACTIONS) return no("this looks like a CI runner");
  const embedded = embeddedIn(env);
  if (embedded) return no(`the session is running in ${embedded}`);
  if (platform === "linux" && !env.DISPLAY && !env.WAYLAND_DISPLAY) return no("there is no desktop to open a window on");
  return { relaunch: true, reason: "" };
}

// PATH lookup without shelling out, so a missing terminal costs nothing.
export async function findOnPath(name, { env = process.env, platform = process.platform } = {}) {
  const parts = String(env.PATH || "").split(path.delimiter).filter(Boolean);
  const extensions = platform === "win32"
    ? String(env.PATHEXT || ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean)
    : [""];
  for (const dir of parts) {
    for (const extension of extensions) {
      const candidate = path.join(dir, name.endsWith(extension.toLowerCase()) || !extension ? name : `${name}${extension}`);
      try {
        await fs.access(candidate, platform === "win32" ? FS.F_OK : FS.X_OK);
        return candidate;
      } catch { /* keep looking */ }
    }
  }
  return null;
}

const TITLE = "Super Nastik";

// cmd.exe's `start` needs one verbatim command line, so the quoting is done here
// rather than left to the child process layer.
function quoteWindows(value) {
  const text = String(value);
  return /[\s"&|<>^()]/.test(text) || text === "" ? `"${text.replace(/"/g, '\\"')}"` : text;
}

// Single-quote for a POSIX shell, which is what osascript ends up running.
function quotePosix(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

function quoteAppleScript(value) {
  return `"${String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

// Every way we know of to ask a desktop for a terminal window, best first. Each
// entry names the launcher to look for on PATH and how to phrase the request.
export function launchers({ platform = process.platform, command, args = [], cwd }) {
  const line = [command, ...args];
  if (platform === "win32") {
    const list = [];
    // Windows Terminal splits its own command line on semicolons; skip it when a
    // path would be cut in half.
    if (!line.some((part) => String(part).includes(";"))) {
      list.push({ name: "Windows Terminal", file: "wt.exe", args: ["new-tab", "--title", TITLE, "-d", cwd, ...line] });
    }
    list.push({
      name: "a console window",
      file: "cmd.exe",
      args: `/d /s /c start ${quoteWindows(TITLE)} /D ${quoteWindows(cwd)} ${line.map(quoteWindows).join(" ")}`,
      verbatim: true,
    });
    return list;
  }
  if (platform === "darwin") {
    const script = `cd ${quotePosix(cwd)} && ${line.map(quotePosix).join(" ")}`;
    return [{
      name: "Terminal",
      file: "osascript",
      args: [
        "-e", `tell application "Terminal" to do script ${quoteAppleScript(script)}`,
        "-e", 'tell application "Terminal" to activate',
      ],
    }];
  }
  return [
    { name: "kitty", file: "kitty", args: ["--title", TITLE, "--directory", cwd, ...line] },
    { name: "WezTerm", file: "wezterm", args: ["start", "--cwd", cwd, "--", ...line] },
    { name: "Alacritty", file: "alacritty", args: ["--title", TITLE, "--working-directory", cwd, "-e", ...line] },
    { name: "GNOME Terminal", file: "gnome-terminal", args: [`--working-directory=${cwd}`, `--title=${TITLE}`, "--", ...line] },
    { name: "Konsole", file: "konsole", args: ["--workdir", cwd, "-e", ...line] },
    { name: "Xfce Terminal", file: "xfce4-terminal", args: [`--working-directory=${cwd}`, `--title=${TITLE}`, "-x", ...line] },
    { name: "your default terminal", file: "x-terminal-emulator", args: ["-T", TITLE, "-e", ...line] },
    { name: "xterm", file: "xterm", args: ["-T", TITLE, "-e", ...line] },
  ];
}

// Ask one launcher for a window. Resolves when the launcher is running; rejects
// when it could not be started, or when a launcher we wait on reports failure.
function launch(entry, { cwd, env, timeoutMs = 6000 }) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(entry.file, entry.args, {
        cwd,
        env,
        detached: true,
        stdio: "ignore",
        windowsVerbatimArguments: Boolean(entry.verbatim),
      });
    } catch (error) { reject(error); return; }

    let settled = false;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      if (error) reject(error);
      else { child.unref(); resolve(true); }
    };

    child.once("error", finish);
    if (!entry.wait) { child.once("spawn", () => finish(null)); return; }

    // osascript is a messenger, not the window: it exits at once, and a non-zero
    // code is the only sign that the terminal refused.
    const timer = setTimeout(() => finish(null), timeoutMs);
    if (timer.unref) timer.unref();
    child.once("exit", (code) => {
      clearTimeout(timer);
      finish(code === 0 ? null : new Error(`${entry.file} exited with code ${code}`));
    });
  });
}

// Hand this session to a terminal window of its own. Falls through to `ok: false`
// when the desktop has nothing that can open one, and the caller then carries on
// in place rather than failing.
export async function openInNewWindow({
  command = process.execPath,
  args = [],
  cwd = process.cwd(),
  env = process.env,
  platform = process.platform,
} = {}) {
  const childEnv = { ...env, [WINDOW_MARKER]: "1", [OWN_WINDOW_MARKER]: "1" };
  const problems = [];
  const tried = [];
  for (const entry of launchers({ platform, command, args, cwd })) {
    const file = path.isAbsolute(entry.file) ? entry.file : await findOnPath(entry.file, { env, platform });
    if (!file) continue;
    tried.push(entry.name);
    try {
      await launch({ ...entry, file, wait: entry.file === "osascript" }, { cwd, env: childEnv });
      return { ok: true, via: entry.name, problems };
    } catch (error) {
      problems.push(`${entry.name}: ${error.message}`);
    }
  }
  return { ok: false, via: null, tried, problems };
}

// The window we opened closes the instant this process exits, which would swallow
// whatever it was trying to say. In a window we own, wait for the user first.
export async function holdWindow({ env = process.env, stdin = process.stdin, stdout = process.stdout } = {}) {
  if (env[OWN_WINDOW_MARKER] !== "1" || !stdin.isTTY) return false;
  stdout.write("\n  Press Enter to close this window.  ");
  stdin.setRawMode?.(false);
  stdin.resume();
  await new Promise((resolve) => {
    stdin.once("data", resolve);
    stdin.once("end", resolve);
  });
  stdout.write("\n");
  return true;
}

export default { windowDecision, openInNewWindow, holdWindow, findOnPath, launchers, WINDOW_MARKER, OWN_WINDOW_MARKER };
