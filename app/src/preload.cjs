// The bridge. Sandboxed, so this file is CommonJS on purpose: a sandboxed preload has no ES
// module loader. It exposes named actions and one event subscription, and nothing else — the
// renderer never gets `require`, `fs`, a path resolver or a way to name an arbitrary channel.
const { contextBridge, ipcRenderer } = require("electron");

const listeners = new Set();

ipcRenderer.on("event", (_event, message) => {
  for (const listener of listeners) {
    try { listener(message?.channel || "", message?.payload || {}); } catch { /* one bad subscriber must not stop the rest */ }
  }
});

contextBridge.exposeInMainWorld("nastik", {
  hello: () => ipcRenderer.invoke("app/hello"),
  chooseFolder: () => ipcRenderer.invoke("folder/choose"),
  openFolders: (folders) => ipcRenderer.invoke("folder/open", folders),
  send: (text) => ipcRenderer.invoke("turn/send", text),
  stop: () => ipcRenderer.invoke("turn/stop"),
  run: (line) => ipcRenderer.invoke("command/run", line),
  answer: (id, decision) => ipcRenderer.invoke("approval/answer", id, decision),
  // The security surface. `audit` takes an object rather than a flag string because the window
  // has fields, not a command line; `authorized` sends back exactly what the user typed, and the
  // core is where that text is judged against the hostname.
  audit: (input) => ipcRenderer.invoke("audit/run", input),
  authorized: (id, typed) => ipcRenderer.invoke("audit/authorized", id, typed),
  range: (only) => ipcRenderer.invoke("range/run", only),
  dependencies: () => ipcRenderer.invoke("audit/dependencies"),
  compliance: () => ipcRenderer.invoke("audit/compliance"),
  threatModel: (profile) => ipcRenderer.invoke("audit/threatmodel", profile),
  setHack: (on) => ipcRenderer.invoke("hack/set", on),
  // The control surface: the model picker, the permission mode, the theme and the thinking
  // toggle. One action for all four, because each of them is answered the same way — by running
  // the slash command that owns the setting — and one channel is one thing to audit.
  models: () => ipcRenderer.invoke("models/list"),
  setControl: (name, value) => ipcRenderer.invoke("control/set", name, value),
  vitals: () => ipcRenderer.invoke("vitals/read"),
  openLink: (url) => ipcRenderer.invoke("link/open", url),
  on: (listener) => {
    if (typeof listener !== "function") return () => {};
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
});
