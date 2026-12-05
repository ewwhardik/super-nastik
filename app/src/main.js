// The Electron main process: one window, and the agent core running beside it in this same
// process. Nothing here listens on a network interface, so there is nothing to authenticate
// and nothing to pay for — the whole product is this executable and the user's own model key.
import path from "node:path";
import fs from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { app, BrowserWindow, ipcMain, dialog, shell, Menu } from "electron";
import { createCore } from "./core.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const dev = process.argv.includes("--dev");

let win = null;
let core = null;
let opening = null;

// The one thing worth remembering between launches: which folder was open. An app started
// from an icon has no meaningful working directory, so without this every launch would begin
// with a folder picker.
const lastFile = () => path.join(app.getPath("userData"), "last-folders.json");

async function readLast() {
  try {
    const raw = await fs.readFile(lastFile(), "utf8");
    const saved = JSON.parse(raw);
    const folders = Array.isArray(saved?.folders) ? saved.folders.filter((entry) => typeof entry === "string") : [];
    const usable = [];
    for (const folder of folders) {
      try {
        const stat = await fs.stat(folder);
        if (stat.isDirectory()) usable.push(folder);
      } catch { /* a folder that has moved is simply not offered */ }
    }
    return usable;
  } catch { return []; }
}

async function writeLast(folders) {
  try {
    await fs.mkdir(path.dirname(lastFile()), { recursive: true });
    await fs.writeFile(lastFile(), `${JSON.stringify({ folders }, null, 2)}\n`, "utf8");
  } catch { /* forgetting the last folder is not worth an error dialog */ }
}

const send = (channel, payload) => {
  if (win && !win.isDestroyed()) win.webContents.send("event", { channel, payload });
};

// Folders named on the command line win, so `super-nastik-app .` behaves the way a developer
// expects even though the icon path does not use it.
function foldersFromArgv() {
  const flag = process.argv.find((arg) => arg.startsWith("--folder="));
  if (flag) return [path.resolve(flag.slice("--folder=".length))];
  return [];
}

async function openFolders(folders) {
  if (!folders?.length) return { ok: false, error: "No folder was chosen." };
  if (opening) return { ok: false, error: "A folder is already being opened." };
  opening = true;
  try {
    if (core) {
      await core.dispose();
      core = null;
    }
    core = await createCore({
      folders,
      emit: (channel, payload) => send(channel, payload),
      echo: dev,
    });
    await writeLast(folders);
    const info = core.info();
    send("session/ready", info);
    if (win && !win.isDestroyed()) win.setTitle(`${info.product} — ${path.basename(folders[0])}`);
    return { ok: true, info };
  } catch (error) {
    const message = error?.message || String(error);
    // The recent list travels with the failure. The window falls back to its welcome panel when
    // an open fails, and a welcome panel with no folders on it would strand the user in a file
    // picker over what is usually a folder that simply moved.
    send("session/failed", { error: message, recent: await readLast() });
    return { ok: false, error: message };
  } finally {
    opening = null;
  }
}

async function chooseFolder() {
  const picked = await dialog.showOpenDialog(win, {
    title: "Choose a folder for Super Nastik to work in",
    properties: ["openDirectory", "createDirectory"],
    buttonLabel: "Attach folder",
  });
  if (picked.canceled || !picked.filePaths.length) return { ok: false, error: "cancelled" };
  return openFolders(picked.filePaths);
}

function createWindow() {
  win = new BrowserWindow({
    width: 1280,
    height: 840,
    minWidth: 720,
    minHeight: 480,
    show: false,
    backgroundColor: "#0b0e10",
    autoHideMenuBar: true,
    title: "Super Nastik",
    webPreferences: {
      preload: path.join(here, "preload.cjs"),
      // The window can write files and run commands through the core, so it is treated as
      // untrusted: no Node, no module system, a separate context for the bridge, and a
      // sandboxed renderer. The bridge exposes named actions and nothing else.
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      sandbox: true,
      webviewTag: false,
      spellcheck: false,
      devTools: dev,
    },
  });

  win.once("ready-to-show", () => win.show());

  // Nothing in this app loads remote content, so navigation away from the bundled page and
  // any attempt to open a second window are both refused. Real links go to the system browser.
  win.webContents.on("will-navigate", (event, url) => {
    if (url !== win.webContents.getURL()) event.preventDefault();
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) shell.openExternal(url);
    return { action: "deny" };
  });
  win.webContents.on("will-attach-webview", (event) => event.preventDefault());

  win.on("closed", () => { win = null; });
  win.loadFile(path.join(here, "..", "ui", "index.html"));
}

// Every action the window is allowed to ask for, by name. A path or a command arriving here
// is still re-validated by the core — workspace containment and the shell denylist are the
// same code paths the terminal uses, and neither is skipped because a click is involved.
function wireBridge() {
  ipcMain.handle("app/hello", async () => ({
    ok: true,
    ready: Boolean(core),
    info: core ? core.info() : null,
    recent: await readLast(),
    dev,
  }));
  ipcMain.handle("folder/choose", () => chooseFolder());
  ipcMain.handle("folder/open", (event, folders) => openFolders(Array.isArray(folders) ? folders.map(String) : []));
  ipcMain.handle("turn/send", (event, text) => (core ? core.send(String(text ?? "")) : { ok: false, error: "No folder is open yet." }));
  ipcMain.handle("turn/stop", () => {
    core?.stop();
    return { ok: Boolean(core) };
  });
  ipcMain.handle("command/run", async (event, line) => {
    if (!core) return { ok: false, error: "No folder is open yet." };
    const done = await core.command(String(line ?? ""));
    if (done?.exit) app.quit();
    return done;
  });
  ipcMain.handle("approval/answer", (event, id, decision) => ({
    ok: Boolean(core?.answer(String(id), decision)),
  }));
  // The audit, the range and the hack toggle. Each one refuses before it starts when no folder
  // is open, because an auditor with nothing to read would report a clean bill of health.
  ipcMain.handle("audit/run", (event, input) => (core
    ? core.audit({
      target: String(input?.target ?? ""),
      deep: Boolean(input?.deep),
      // Passed through as a real boolean rather than left off, so the window's tick decides the
      // review pass instead of the permission mode deciding it behind the user's back.
      review: Boolean(input?.review),
      minSeverity: String(input?.minSeverity ?? ""),
      threatModel: String(input?.threatModel ?? ""),
      baseline: String(input?.baseline ?? ""),
    })
    : { ok: false, error: "No folder is open yet." }));
  ipcMain.handle("audit/authorized", (event, id, typed) => ({
    ok: Boolean(core?.authorized(String(id), String(typed ?? ""))),
  }));
  ipcMain.handle("range/run", (event, only) => (core
    ? core.range(String(only ?? ""))
    : { ok: false, error: "No folder is open yet." }));
  ipcMain.handle("audit/dependencies", () => (core
    ? core.auditDependencies()
    : { ok: false, error: "No folder is open yet." }));
  ipcMain.handle("audit/compliance", () => (core
    ? core.auditCompliance()
    : { ok: false, error: "No folder is open yet." }));
  ipcMain.handle("audit/threatmodel", (event, profile) => (core
    ? core.threatModel(String(profile ?? "general"))
    : { ok: false, error: "No folder is open yet." }));
  ipcMain.handle("hack/set", (event, on) => (core
    ? core.setHack(Boolean(on))
    : { ok: false, error: "No folder is open yet." }));
  // The pickers. `models/list` asks the provider, not a table in the window; `control/set` names
  // a setting and a value and the core turns that into the slash command that owns it, so there
  // is no path from a click to a config key that skips the command's own work.
  ipcMain.handle("models/list", () => (core
    ? core.models()
    : { ok: false, models: [], current: "", provider: "", error: "No folder is open yet." }));
  ipcMain.handle("control/set", (event, name, value) => (core
    ? core.setControl(String(name ?? ""), value)
    : { ok: false, error: "No folder is open yet." }));
  ipcMain.handle("vitals/read", () => (core ? core.vitals() : null));
  ipcMain.handle("link/open", (event, url) => {
    // Two schemes and no others. The window has no navigation and no `connect-src`, so a link is
    // always somebody else's program opening: a browser for a web address, a mail client for the
    // contact address on the About card. Anything else — file:, javascript:, a shell path — is
    // dropped here rather than handed to the operating system to interpret.
    const wanted = String(url ?? "");
    if (/^https?:\/\/[^\s]+$/.test(wanted) || /^mailto:[^\s@]+@[^\s@]+$/.test(wanted)) {
      shell.openExternal(wanted);
      return { ok: true };
    }
    return { ok: false, error: "Only http, https and mailto addresses are opened." };
  });
}

// One instance per machine: a second launch focuses the window that is already open rather
// than starting a second agent on the same state directory.
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (win) {
      if (win.isMinimized()) win.restore();
      win.focus();
    }
  });

  app.whenReady().then(async () => {
    Menu.setApplicationMenu(dev ? Menu.getApplicationMenu() : null);
    wireBridge();
    createWindow();
    // A folder named on the command line, otherwise the last one, otherwise nothing: the
    // window opens on its own welcome panel and asks.
    const wanted = foldersFromArgv();
    const folders = wanted.length ? wanted : await readLast();
    if (folders.length) await openFolders(folders);
    else send("session/none", { recent: [] });
  });

  app.on("window-all-closed", async () => {
    await core?.dispose();
    core = null;
    if (process.platform !== "darwin") app.quit();
  });

  app.on("activate", async () => {
    if (BrowserWindow.getAllWindows().length) return;
    createWindow();
    const folders = await readLast();
    if (folders.length) await openFolders(folders);
  });

  app.on("before-quit", async () => {
    await core?.dispose();
    core = null;
  });

  // A crash in a turn must not take the window with it: the transcript is where the user
  // finds out what happened, so it has to survive the thing it is reporting.
  process.on("unhandledRejection", (reason) => {
    send("stream", { kind: "error", text: `Something failed in the background: ${reason?.message || reason}` });
  });
}




