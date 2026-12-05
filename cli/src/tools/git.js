// Git tools: read the repository's state cheaply, without a shell in the way.
//
// The subprocess itself lives in `../worktree.js`, which is the module that has to get every
// detail of calling git right — no pager, no colour, no terminal prompt, killed on abort. There
// was a second copy of it here until worktrees arrived; two copies of a spawn is two places for
// an environment variable to be forgotten.
import { runGit } from "../worktree.js";

function fail(message) {
  return { ok: false, summary: "failed", output: message, error: message };
}

function clip(text, max) {
  const value = String(text ?? "").replace(/\s+$/, "");
  if (value.length <= max) return value;
  return `${value.slice(0, max)}\n[output trimmed at ${max} characters — narrow it with the path argument]`;
}

// Resolve the folder to run in and confirm it really is a work tree.
async function repoAt(args, ctx) {
  let cwd = ctx.ws.primary;
  if (args?.cwd) {
    const resolved = ctx.ws.resolve(args.cwd);
    if (!resolved.ok) return { ok: false, error: resolved.error };
    const stat = await ctx.ws.stat(resolved.abs);
    if (!stat?.isDirectory()) return { ok: false, error: `${resolved.rel} is not a folder.` };
    cwd = resolved.abs;
  }
  const probe = await runGit(["rev-parse", "--is-inside-work-tree"], cwd, { signal: ctx.signal });
  if (probe.code !== 0) {
    const message = /not a git repository/i.test(probe.error || "")
      ? `${ctx.ws.display(cwd)} is not inside a git repository, so there is no history to read.`
      : probe.error || "git could not read this folder.";
    return { ok: false, error: message };
  }
  return { ok: true, cwd };
}

const STATUS_WORDS = {
  M: "modified", A: "added", D: "deleted", R: "renamed", C: "copied", U: "conflicted", "?": "untracked", "!": "ignored",
};

export const gitStatus = {
  name: "git_status",
  title: "Git status",
  group: "git",
  risk: "safe",
  description: "Report the current branch, how it compares with its upstream, and which files are staged, modified or untracked. Call it before making changes so you know what was already dirty, and after, to see exactly what you touched.",
  parameters: {
    type: "object",
    properties: { cwd: { type: "string", description: "Folder inside the repository (default the attached folder root)" } },
  },
  summarize: () => "status",
  async preview() { return null; },
  async run(args, ctx) {
    const repo = await repoAt(args, ctx);
    if (!repo.ok) return fail(repo.error);
    const result = await runGit(["status", "--porcelain=v1", "--branch"], repo.cwd, { signal: ctx.signal });
    if (result.code !== 0) return fail(result.error || "git status failed.");

    const lines = result.output.split("\n").filter(Boolean);
    const header = lines.filter((line) => line.startsWith("##")).map((line) => line.slice(3));
    const entries = lines.filter((line) => !line.startsWith("##"));
    const staged = entries.filter((line) => line[0] !== " " && line[0] !== "?").length;
    const untracked = entries.filter((line) => line.startsWith("??")).length;
    const unstaged = entries.filter((line) => !line.startsWith("??") && line[1] !== " ").length;

    const body = entries.slice(0, 60).map((line) => {
      const code = line.slice(0, 2);
      const file = line.slice(3);
      const what = code === "??" ? "untracked" : [...new Set(code.trim().split(""))].map((letter) => STATUS_WORDS[letter] || letter).join(" and ");
      return `  ${code}  ${file}${what ? `  (${what})` : ""}`;
    });
    const more = entries.length > 60 ? [`  … ${entries.length - 60} more`] : [];
    const summary = entries.length ? `${staged} staged, ${unstaged} unstaged, ${untracked} untracked` : "clean";
    return {
      ok: true,
      summary,
      output: [
        `branch: ${header[0] || "unknown"}`,
        summary,
        ...(entries.length ? ["", ...body, ...more] : ["", "  the work tree is clean"]),
      ].join("\n"),
      data: { staged, unstaged, untracked, total: entries.length },
    };
  },
};

export const gitDiff = {
  name: "git_diff",
  title: "Git diff",
  group: "git",
  risk: "safe",
  description: "Show uncommitted changes as a unified diff. Start with summary: true to see which files changed and by how much, then narrow with path — that is far cheaper than reading whole files. The diff it prints can be fed straight back to apply_patch.",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "Limit the diff to this file or folder" },
      staged: { type: "boolean", description: "Show what is staged for commit instead of what is not" },
      summary: { type: "boolean", description: "Show only the per-file change counts" },
      revision: { type: "string", description: "Compare against a commit or range, for example HEAD~1 or main..HEAD" },
      cwd: { type: "string", description: "Folder inside the repository" },
    },
  },
  summarize: (args) => [args?.staged ? "staged" : "", args?.path || "", args?.revision || ""].filter(Boolean).join(" ") || "working tree",
  async preview() { return null; },
  async run(args, ctx) {
    const repo = await repoAt(args, ctx);
    if (!repo.ok) return fail(repo.error);
    const gitArgs = ["diff", "--no-color"];
    if (args?.staged === true) gitArgs.push("--cached");
    if (args?.summary === true) gitArgs.push("--stat");
    else gitArgs.push("--unified=3");
    if (args?.revision) gitArgs.push(String(args.revision));
    if (args?.path) {
      const resolved = ctx.ws.resolve(args.path);
      if (!resolved.ok) return fail(resolved.error);
      gitArgs.push("--", resolved.abs);
    }
    const result = await runGit(gitArgs, repo.cwd, { timeoutMs: 60_000, signal: ctx.signal });
    if (result.code !== 0 && !result.output) return fail(result.error || "git diff failed.");
    if (!result.output.trim()) {
      return { ok: true, summary: "no changes", output: `No ${args?.staged ? "staged " : ""}changes${args?.path ? ` in ${args.path}` : ""}.` };
    }
    const changed = (result.output.match(/^diff --git /gm) || []).length;
    return {
      ok: true,
      summary: args?.summary === true ? "summary" : `${changed || 1} file${changed === 1 ? "" : "s"}`,
      output: clip(result.output, Math.min(ctx.config?.maxOutputChars ?? 30_000, 24_000)),
      data: { files: changed },
    };
  },
};

export const gitLog = {
  name: "git_log",
  title: "Git log",
  group: "git",
  risk: "safe",
  description: "List recent commits: hash, date, author and subject, one per line. Pass a path to see the history of a single file, which is the quickest way to learn why code looks the way it does.",
  parameters: {
    type: "object",
    properties: {
      count: { type: "integer", description: "How many commits to list (default 15, maximum 100)" },
      path: { type: "string", description: "Only commits that touched this file or folder" },
      author: { type: "string", description: "Only commits by this author" },
      cwd: { type: "string", description: "Folder inside the repository" },
    },
  },
  summarize: (args) => String(args?.path || `${Math.max(1, Number(args?.count) || 15)} commits`),
  async preview() { return null; },
  async run(args, ctx) {
    const repo = await repoAt(args, ctx);
    if (!repo.ok) return fail(repo.error);
    const count = Math.max(1, Math.min(Number(args?.count) || 15, 100));
    const gitArgs = ["log", `-${count}`, "--date=short", "--pretty=format:%h  %ad  %an  %s"];
    if (args?.author) gitArgs.push(`--author=${String(args.author)}`);
    if (args?.path) {
      const resolved = ctx.ws.resolve(args.path);
      if (!resolved.ok) return fail(resolved.error);
      gitArgs.push("--", resolved.abs);
    }
    const result = await runGit(gitArgs, repo.cwd, { signal: ctx.signal });
    if (result.code !== 0) return fail(result.error || "git log failed.");
    if (!result.output.trim()) return { ok: true, summary: "no commits", output: "No commits match that." };
    const shown = result.output.split("\n").filter(Boolean);
    return { ok: true, summary: `${shown.length} commits`, output: shown.join("\n"), data: { commits: shown.length } };
  },
};

export const gitBranch = {
  name: "git_branch",
  title: "Git branches",
  group: "git",
  risk: "safe",
  description: "List the branches in this repository with their last commit, marking the one that is checked out. Read-only: it never switches or creates a branch. Ask the user to do that, or use run_command so they can approve it.",
  parameters: {
    type: "object",
    properties: {
      all: { type: "boolean", description: "Include remote-tracking branches" },
      cwd: { type: "string", description: "Folder inside the repository" },
    },
  },
  summarize: () => "branches",
  async preview() { return null; },
  async run(args, ctx) {
    const repo = await repoAt(args, ctx);
    if (!repo.ok) return fail(repo.error);
    const gitArgs = ["branch", "--no-color", "--sort=-committerdate", "--format=%(HEAD)%(refname:short)|%(committerdate:short)|%(contents:subject)"];
    if (args?.all === true) gitArgs.push("--all");
    const result = await runGit(gitArgs, repo.cwd, { signal: ctx.signal });
    if (result.code !== 0) return fail(result.error || "git branch failed.");
    const rows = result.output.split("\n").filter(Boolean).slice(0, 60).map((line) => {
      const current = line.startsWith("*");
      const [name, date, subject] = line.replace(/^[*\s]/, "").split("|");
      return `${current ? "* " : "  "}${String(name).padEnd(28)} ${date || ""}  ${String(subject || "").slice(0, 80)}`;
    });
    const current = result.output.split("\n").find((line) => line.startsWith("*"))?.replace(/^\*/, "").split("|")[0] || "detached";
    return {
      ok: true,
      summary: `on ${current}, ${rows.length} branch${rows.length === 1 ? "" : "es"}`,
      output: rows.join("\n") || "No branches yet.",
      data: { current, branches: rows.length },
    };
  },
};

export const gitTools = [gitStatus, gitDiff, gitLog, gitBranch];
export default gitTools;

