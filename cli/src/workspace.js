// Workspace: the folders the agent is allowed to touch, plus path safety.
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";

const IGNORED_DIRS = new Set([
  "node_modules", ".git", ".hg", ".svn", "dist", "build", "out", ".next", ".nuxt",
  ".turbo", ".cache", "coverage", "__pycache__", ".venv", "venv", "env",
  ".idea", ".vscode", ".gradle", "target", "vendor", ".super-nastik",
]);
const BINARY_EXT = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".bmp", ".tiff", ".pdf", ".zip",
  ".gz", ".tar", ".rar", ".7z", ".exe", ".dll", ".so", ".dylib", ".bin", ".class",
  ".jar", ".woff", ".woff2", ".ttf", ".otf", ".eot", ".mp3", ".mp4", ".mov", ".avi",
  ".wav", ".flac", ".psd", ".sqlite", ".db", ".pyc", ".node", ".wasm",
]);

const toPosix = (value) => value.split(path.sep).join("/");

export class Workspace {
  constructor(roots, { stateDir } = {}) {
    this.roots = roots;
    this.stateDir = stateDir || path.join(roots[0], ".super-nastik");
    this.backupsDir = path.join(this.stateDir, "backups");
    this.listeners = new Set();
  }

  get primary() { return this.roots[0]; }

  // Anything that changes a file on disk says so here, and anything holding an analysed
  // copy of that file listens. A cache keyed on modification time is not enough by itself:
  // two writes inside the same millisecond are the same file as far as `stat` can tell.
  onChange(listener) {
    if (typeof listener !== "function") return () => {};
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  changed(...paths) {
    for (const abs of paths) {
      if (!abs) continue;
      // A listener that throws must not fail the write that told it something changed.
      for (const listener of this.listeners) { try { listener(abs); } catch { /* not our problem */ } }
    }
  }

  async add(dir) {
    const abs = path.resolve(expandHome(dir));
    const stat = await this.stat(abs);
    if (!stat) return { ok: false, error: `No such folder: ${abs}` };
    if (!stat.isDirectory()) return { ok: false, error: `Not a folder: ${abs}` };
    if (this.roots.some((root) => samePath(root, abs))) return { ok: false, error: "That folder is already attached." };
    this.roots.push(abs);
    return { ok: true, path: abs };
  }

  remove(dir) {
    const abs = path.resolve(expandHome(dir));
    if (this.roots.length <= 1) return false;
    const index = this.roots.findIndex((root) => samePath(root, abs));
    if (index <= -1) return false;
    this.roots.splice(index, 1);
    return true;
  }

  rootFor(abs) {
    return this.roots.find((root) => samePath(root, abs) || abs.startsWith(root + path.sep)) || null;
  }

  contains(abs) { return Boolean(this.rootFor(path.resolve(abs))); }

  resolve(input, { base } = {}) {
    const raw = String(input ?? "").trim();
    if (!raw) return { ok: false, error: "A path is required." };
    const expanded = expandHome(raw);
    const abs = path.isAbsolute(expanded)
      ? path.resolve(expanded)
      : path.resolve(base || this.primary, expanded);
    const root = this.rootFor(abs);
    if (!root) {
      return {
        ok: false,
        error: `Path is outside the attached folders: ${abs}. Attached: ${this.roots.join(", ")}. Use /add to attach another folder.`,
      };
    }
    const rel = toPosix(path.relative(root, abs)) || ".";
    return { ok: true, abs, rel, root, display: this.display(abs) };
  }

  display(abs) {
    const root = this.rootFor(abs);
    if (!root) return abs;
    const rel = toPosix(path.relative(root, abs)) || ".";
    if (this.roots.length === 1) return rel;
    return `${path.basename(root)}/${rel === "." ? "" : rel}`;
  }

  isIgnored(target) {
    const value = toPosix(String(target ?? ""));
    const segments = value.split("/").filter(Boolean);
    if (segments.some((segment) => IGNORED_DIRS.has(segment))) return true;
    const ext = path.extname(value).toLowerCase();
    return BINARY_EXT.has(ext);
  }

  isBinaryName(target) { return BINARY_EXT.has(path.extname(String(target)).toLowerCase()); }

  async stat(abs) {
    try { return await fs.stat(abs); } catch { return null; }
  }

  async readFile(abs) { return fs.readFile(abs, "utf8"); }

  async writeFile(abs, content) {
    const text = String(content ?? "");
    let backup = null;
    const existing = await this.stat(abs);
    if (existing?.isFile()) backup = await this.backup(abs);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, text, "utf8");
    this.changed(abs);
    return { bytes: Buffer.byteLength(text, "utf8"), backup };
  }

  async backup(abs) {
    try {
      const root = this.rootFor(abs) || this.primary;
      const rel = toPosix(path.relative(root, abs)).replace(/[^\w.-]+/g, "_");
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      const target = path.join(this.backupsDir, `${stamp}__${rel}`);
      await fs.mkdir(this.backupsDir, { recursive: true });
      await fs.copyFile(abs, target);
      return target;
    } catch { return null; }
  }

  async listDir(abs) {
    const entries = await fs.readdir(abs, { withFileTypes: true });
    const rows = await Promise.all(entries.map(async (entry) => {
      const child = path.join(abs, entry.name);
      const isDir = entry.isDirectory();
      let size = 0;
      if (!isDir) size = (await this.stat(child))?.size ?? 0;
      return { name: entry.name, abs: child, rel: this.display(child), isDir, size };
    }));
    return rows.sort((a, b) => (a.isDir === b.isDir ? a.name.localeCompare(b.name) : a.isDir ? -1 : 1));
  }

  async *walk({ root, maxFiles = 5000, filter } = {}) {
    const bases = root ? [root] : this.roots;
    let seen = 0;
    for (const base of bases) {
      const queue = [base];
      while (queue.length) {
        if (seen >= maxFiles) return;
        const current = queue.shift();
        let entries = [];
        try { entries = await fs.readdir(current, { withFileTypes: true }); } catch { continue; }
        for (const entry of entries) {
          const abs = path.join(current, entry.name);
          if (entry.isDirectory()) {
            if (!IGNORED_DIRS.has(entry.name) && !entry.name.startsWith(".")) queue.push(abs);
            continue;
          }
          if (!entry.isFile()) continue;
          const rel = toPosix(path.relative(base, abs));
          if (this.isIgnored(rel)) continue;
          if (filter && !filter(rel, abs)) continue;
          const size = (await this.stat(abs))?.size ?? 0;
          seen += 1;
          yield { abs, rel, root: base, size };
          if (seen >= maxFiles) return;
        }
      }
    }
  }

  async tree({ maxEntries = 120, maxDepth = 3 } = {}) {
    const lines = [];
    for (const root of this.roots) {
      lines.push(`${path.basename(root) || root}/`);
      await this.#treeInto(root, "", 1, maxDepth, lines, maxEntries);
      if (lines.length >= maxEntries) { lines.push("  …"); break; }
    }
    return lines.slice(0, maxEntries).join("\n");
  }

  async #treeInto(dir, prefix, depth, maxDepth, lines, maxEntries) {
    if (depth > maxDepth || lines.length >= maxEntries) return;
    let entries = [];
    try { entries = await this.listDir(dir); } catch { return; }
    const visible = entries.filter((entry) => !IGNORED_DIRS.has(entry.name) && !entry.name.startsWith("."));
    for (const entry of visible.slice(0, 40)) {
      if (lines.length >= maxEntries) return;
      lines.push(`${prefix}  ${entry.isDir ? `${entry.name}/` : entry.name}`);
      if (entry.isDir) await this.#treeInto(entry.abs, `${prefix}  `, depth + 1, maxDepth, lines, maxEntries);
    }
    if (visible.length > 40) lines.push(`${prefix}  … ${visible.length - 40} more`);
  }
}

function samePath(a, b) {
  const left = path.resolve(a);
  const right = path.resolve(b);
  return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
}

export function expandHome(value) {
  const raw = String(value ?? "");
  if (raw === "~") return os.homedir();
  if (raw.startsWith("~/") || raw.startsWith("~\\")) return path.join(os.homedir(), raw.slice(2));
  return raw;
}

export async function createWorkspace(dirs = [], options = {}) {
  const wanted = (dirs.length ? dirs : [process.cwd()]).map((dir) => path.resolve(expandHome(dir)));
  const roots = [];
  const problems = [];
  for (const dir of wanted) {
    try {
      const stat = await fs.stat(dir);
      if (!stat.isDirectory()) { problems.push(`${dir} is not a folder`); continue; }
      if (!roots.some((root) => samePath(root, dir))) roots.push(dir);
    } catch { problems.push(`${dir} does not exist`); }
  }
  if (!roots.length) roots.push(process.cwd());
  const workspace = new Workspace(roots, options);
  workspace.problems = problems;
  return workspace;
}

export default { Workspace, createWorkspace, expandHome };
