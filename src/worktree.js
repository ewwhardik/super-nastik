// A private worktree: a second checkout of the same repository, on its own branch, so an
// agent can change files without touching the tree the user is looking at.
//
// This exists for the one case a single tree cannot serve: two coders at once. Both would
// write the same files, each would run the tests over the other's half-finished work, and
// whichever happened to finish last would decide what the diff said. A worktree per teammate
// gives each of them a real checkout at a real path, and gives the user one diff per branch to
// take or throw away.
//
// Three rules run through everything below.
//
//   A worktree starts from a commit, so uncommitted work is not in it. That makes a dirty
//   tree a refusal rather than a warning: the isolated work would be built on code the user
//   cannot see in it, and merging back would collide with the very files they had not finished.
//
//   Merging is all or nothing. A merge that conflicts is aborted and reported with the files
//   that clashed, because a half-merged tree full of conflict markers is worse than no merge —
//   and it is the user's own tree it would be left in.
//
//   Nothing is deleted while it still holds work. Background commands are swept away when the
//   session ends; a worktree can hold an afternoon of edits, so an empty one is removed and a
//   full one is kept, named, and its path printed.
import { spawn } from "node:child_process";
import path from "node:path";

// A ceiling on checkouts rather than on ambition: each one is a full copy of the tree on
// disk, and a model that has four open has already stopped keeping track of them.
export const MAX_WORKTREES = 4;
// How many finished worktrees stay in the session's report after their checkout has gone.
export const KEEP_CLOSED = 8;
// Every branch made here is prefixed, so `git branch` shows at a glance which ones came from
// an agent and can be deleted without asking anybody.
export const BRANCH_PREFIX = "nastik/";
// Inside the repository's own git directory: git never reports it as untracked, no build tool
// walks it, and it is on the same filesystem as the repo. A sibling folder would appear in the
// user's file manager, and a temp folder would be swept away by the operating system with work
// still in it.
export const HOLDER = "nastik-worktrees";
// `git worktree remove` arrived in git 2.17. Everything else used here is older than that.
export const MIN_GIT = [2, 17];
// What a diff hands back before it is trimmed. A worktree diff is read by a model, so it is
// held to roughly the same size as a git_diff result.
export const MAX_PATCH = 24_000;

// ─── talking to git ──────────────────────────────────────────────────────────────

// The one place in the product a git subprocess is started. git is invoked with an argument
// list rather than a command line, so a path with a space in it needs no quoting and nothing
// the user typed is ever handed to a shell. The git tools import this rather than keeping a
// second copy, so a change to how git is called happens once.
export function runGit(args, cwd, { timeoutMs = 30_000, signal } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn("git", args, {
        cwd,
        env: { ...process.env, NO_COLOR: "1", GIT_PAGER: "cat", PAGER: "cat", GIT_TERMINAL_PROMPT: "0" },
        windowsHide: true,
      });
    } catch (error) {
      resolve({ code: null, output: "", error: error.message });
      return;
    }
    let output = "";
    let errors = "";
    child.stdout?.on("data", (chunk) => { if (output.length < 400_000) output += chunk.toString("utf8"); });
    child.stderr?.on("data", (chunk) => { if (errors.length < 8000) errors += chunk.toString("utf8"); });
    const timer = setTimeout(() => { try { child.kill(); } catch { /* gone */ } }, timeoutMs);
    if (timer.unref) timer.unref();
    const abort = () => { try { child.kill(); } catch { /* gone */ } };
    signal?.addEventListener?.("abort", abort, { once: true });
    child.on("error", (problem) => {
      clearTimeout(timer);
      signal?.removeEventListener?.("abort", abort);
      resolve({ code: null, output, error: problem.code === "ENOENT" ? "git is not installed, or not on PATH." : problem.message });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      signal?.removeEventListener?.("abort", abort);
      resolve({ code, output: output.replace(/\r\n/g, "\n"), error: errors.trim() });
    });
  });
}

const trimmed = (result) => String(result.output ?? "").trim();
const worked = (result) => result.code === 0;

// The version, as three numbers where they can be read. A refusal that names the version the
// machine actually has is one the user can act on; "your git is too old" is not.
export async function gitVersion({ signal = null } = {}) {
  const result = await runGit(["--version"], process.cwd(), { timeoutMs: 8000, signal });
  if (!worked(result)) return { ok: false, reason: result.error || "git could not be run." };
  const text = trimmed(result);
  const found = text.match(/(\d+)\.(\d+)(?:\.(\d+))?/);
  if (!found) return { ok: true, version: text, parts: [0, 0, 0] };
  return { ok: true, version: text.replace(/^git version /, ""), parts: [Number(found[1]), Number(found[2]), Number(found[3] || 0)] };
}

function newEnough(parts) {
  if (parts[0] !== MIN_GIT[0]) return parts[0] > MIN_GIT[0];
  return parts[1] >= MIN_GIT[1];
}

// A branch name from whatever the caller called the job. Git forbids a run of dots, a leading
// dash, a trailing dot and a handful of characters outright, so this keeps to letters, digits
// and single hyphens rather than trying to encode the rest.
export function slugOf(label, fallback = "work") {
  const slug = String(label ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/g, "");
  return slug || fallback;
}

// ─── what the repository will and will not allow ─────────────────────────────────

// Everything a decision about isolating work depends on, read in one pass: whether this is a
// git work tree at all, where its git directory is, what HEAD is, and precisely what is
// uncommitted. Returns `{ ok: false, reason }` rather than throwing, because every caller here
// turns the reason into a sentence for the user instead of handling an error.
export async function inspectRepo(cwd, { signal = null } = {}) {
  const version = await gitVersion({ signal });
  if (!version.ok) return { ok: false, reason: version.reason };
  if (!newEnough(version.parts)) {
    return {
      ok: false,
      reason: `git ${version.version} cannot remove a worktree once it is made; that arrived in git ${MIN_GIT.join(".")}. Isolated work needs a newer git.`,
    };
  }

  const inside = await runGit(["rev-parse", "--is-inside-work-tree"], cwd, { signal });
  if (!worked(inside) || trimmed(inside) !== "true") {
    const message = /not a git repository/i.test(inside.error || "")
      ? `${cwd} is not inside a git repository, so there is no branch to isolate work on. Isolated work needs one; without it, run the change here and read the diff before keeping it.`
      : inside.error || `${cwd} is not a git work tree.`;
    return { ok: false, reason: message };
  }

  const root = await runGit(["rev-parse", "--show-toplevel"], cwd, { signal });
  if (!worked(root)) return { ok: false, reason: root.error || "git could not find the top of this work tree." };
  // Relative in most versions of git, absolute in some, and this is the one path that must be
  // right whether the caller is in the main tree or already inside a linked worktree.
  const common = await runGit(["rev-parse", "--git-common-dir"], cwd, { signal });
  if (!worked(common)) return { ok: false, reason: common.error || "git could not find this repository's git directory." };

  const head = await runGit(["rev-parse", "--verify", "-q", "HEAD"], cwd, { signal });
  if (!worked(head)) {
    return { ok: false, reason: "This repository has no commits yet, and a worktree has to start from one. Make the first commit, then isolate the work." };
  }
  const branch = await runGit(["rev-parse", "--abbrev-ref", "HEAD"], cwd, { signal });
  const status = await runGit(["status", "--porcelain=v1"], cwd, { signal });
  if (!worked(status)) return { ok: false, reason: status.error || "git status failed, so what is uncommitted here is unknown." };

  // Not `trimmed`: a porcelain row begins with two status columns, and the first of them is a
  // space for a file that is modified but unstaged. Trimming the whole block eats that space on
  // the first row only, which would print one wrong filename in an otherwise correct refusal.
  const rows = String(status.output ?? "").split("\n").map((row) => row.replace(/\r$/, "")).filter(Boolean);
  const tracked = rows.filter((row) => !row.startsWith("??")).map((row) => row.slice(3).trim());
  const untracked = rows.filter((row) => row.startsWith("??")).map((row) => row.slice(3).trim());
  const name = trimmed(branch);
  return {
    ok: true,
    version: version.version,
    root: path.resolve(trimmed(root)),
    commonDir: path.resolve(cwd, trimmed(common)),
    head: trimmed(head),
    branch: name === "HEAD" ? "" : name,
    dirty: tracked,
    untracked,
  };
}

// ─── the registry ────────────────────────────────────────────────────────────────

const registry = new Map();
let counter = 0;

export const listWorktrees = () => [...registry.values()];
export const getWorktree = (id) => registry.get(String(id ?? "").trim().toLowerCase()) || null;
export const openWorktrees = () => listWorktrees().filter((wt) => wt.state === "open");

// A merged or discarded worktree is remembered so a session can be asked what it did with the
// work. Only the record survives — the checkout and its branch are gone by then — so the cap is
// about how long a report should be, not about memory.
function forgetOldest() {
  const closed = listWorktrees().filter((wt) => wt.state !== "open");
  for (const wt of closed.slice(0, Math.max(0, closed.length - KEEP_CLOSED))) registry.delete(wt.id);
}

// Forgets the worktrees without touching the disk. Nothing here deletes a checkout, because a
// checkout is where the work is: removing one is always an explicit act by the caller.
export function resetWorktrees() {
  registry.clear();
  counter = 0;
}

function nameFor(label) {
  const base = `${BRANCH_PREFIX}${slugOf(label)}`;
  // Only the open ones: a closed record is kept for the session's report, but its branch is
  // gone, so holding the name against it would push every later worktree to a numbered one.
  const taken = new Set(openWorktrees().map((wt) => wt.branch));
  if (!taken.has(base)) return base;
  for (let n = 2; n < 40; n += 1) if (!taken.has(`${base}-${n}`)) return `${base}-${n}`;
  return `${base}-${Date.now()}`;
}

async function freeBranch(name, cwd, signal) {
  let candidate = name;
  for (let n = 2; n < 40; n += 1) {
    const exists = await runGit(["show-ref", "--verify", "--quiet", `refs/heads/${candidate}`], cwd, { signal });
    if (!worked(exists)) return candidate;
    candidate = `${name}-${n}`;
  }
  return `${name}-${Date.now()}`;
}

// ─── making one ──────────────────────────────────────────────────────────────────

function dirtyRefusal(repo) {
  const shown = repo.dirty.slice(0, 6).join(", ");
  const more = repo.dirty.length > 6 ? `, and ${repo.dirty.length - 6} more` : "";
  return [
    `${repo.dirty.length} tracked file${repo.dirty.length === 1 ? " is" : "s are"} uncommitted here (${shown}${more}).`,
    "A worktree is checked out from a commit, so that work would not be in it, and merging the branch back would land on top of the very files you have not finished.",
    "Commit or stash first, then isolate the work.",
  ].join(" ");
}

// Make a checkout of `from` on a branch of its own, and remember it. Every refusal below names
// what is wrong and what to do about it, because the alternative — an agent quietly working in
// the user's own tree after asking not to — is the failure this whole file exists to prevent.
export async function createWorktree({ cwd = process.cwd(), label = "", from = "HEAD", signal = null } = {}) {
  const repo = await inspectRepo(cwd, { signal });
  if (!repo.ok) return { ok: false, reason: repo.reason };
  if (repo.dirty.length) return { ok: false, reason: dirtyRefusal(repo) };

  const open = openWorktrees();
  if (open.length >= MAX_WORKTREES) {
    return {
      ok: false,
      reason: `${MAX_WORKTREES} worktrees are already open (${open.map((wt) => wt.id).join(", ")}). Merge or discard one before starting another.`,
    };
  }

  const wanted = String(from ?? "HEAD").trim() || "HEAD";
  const base = await runGit(["rev-parse", "--verify", "-q", `${wanted}^{commit}`], repo.root, { signal });
  if (!worked(base)) return { ok: false, reason: `${wanted} is not a commit in this repository, so there is nothing to branch from.` };

  const branch = await freeBranch(nameFor(label || "work"), repo.root, signal);
  counter += 1;
  const id = `wt${counter}`;
  const dir = path.join(repo.commonDir, HOLDER, id);
  const made = await runGit(["worktree", "add", "--quiet", "-b", branch, dir, trimmed(base)], repo.root, { timeoutMs: 120_000, signal });
  if (!worked(made)) {
    counter -= 1;
    return { ok: false, reason: made.error || `git could not create a worktree at ${dir}.` };
  }

  const wt = {
    id,
    label: String(label || "").trim(),
    branch,
    path: dir,
    root: repo.root,
    commonDir: repo.commonDir,
    base: trimmed(base),
    baseRef: wanted,
    baseBranch: repo.branch,
    // Recorded rather than refused: an untracked file is not in the checkout either, and a
    // build that needs one will fail in a way nobody would connect to this.
    untracked: repo.untracked.length,
    state: "open",
    createdAt: Date.now(),
    endedAt: 0,
    outcome: "",
  };
  registry.set(id, wt);
  return { ok: true, id, wt };
}

// ─── what is in one ──────────────────────────────────────────────────────────────

// The whole of what a worktree has done, whether or not the agent working in it thought to
// commit. Both halves matter: the commits it made, and the edits sitting in its tree. They are
// read as one diff against the commit the branch started from, so the answer does not depend on
// a model's housekeeping.
//
// Untracked files are marked intent-to-add first. That is a real change to the worktree's
// index, and it is the honest one: without it a brand-new file is missing from the diff the
// user is shown, and then arrives in the merge anyway, which is the one surprise a diff exists
// to prevent.
export async function worktreeChanges(wt, { patch = false, only = "", signal = null } = {}) {
  if (!wt) return { ok: false, reason: "There is no worktree by that name." };
  if (wt.state !== "open") return { ok: false, reason: `${wt.id} was ${wt.outcome || "closed"}, so its files are no longer on disk.` };
  await runGit(["add", "--intent-to-add", "--all"], wt.path, { signal });

  const numbers = await runGit(["diff", "--numstat", wt.base, ...(only ? ["--", only] : [])], wt.path, { timeoutMs: 60_000, signal });
  if (!worked(numbers)) return { ok: false, reason: numbers.error || "git could not diff this worktree." };
  const names = await runGit(["diff", "--name-status", wt.base, ...(only ? ["--", only] : [])], wt.path, { timeoutMs: 60_000, signal });
  const commits = await runGit(["rev-list", "--count", `${wt.base}..HEAD`], wt.path, { signal });

  const letters = new Map(
    trimmed(names).split("\n").filter(Boolean).map((row) => {
      const [code, ...rest] = row.split("\t");
      return [rest[rest.length - 1], code.trim()];
    }),
  );
  let insertions = 0;
  let deletions = 0;
  let binary = 0;
  const files = trimmed(numbers).split("\n").filter(Boolean).map((row) => {
    const [added, removed, ...rest] = row.split("\t");
    const file = rest[rest.length - 1];
    const isBinary = added === "-" || removed === "-";
    if (isBinary) binary += 1;
    else { insertions += Number(added) || 0; deletions += Number(removed) || 0; }
    return { file, added: isBinary ? 0 : Number(added) || 0, removed: isBinary ? 0 : Number(removed) || 0, binary: isBinary, code: letters.get(file) || "M" };
  });

  let text = "";
  if (patch && files.length) {
    const full = await runGit(["diff", "--no-color", "--unified=3", wt.base, ...(only ? ["--", only] : [])], wt.path, { timeoutMs: 60_000, signal });
    const body = String(full.output ?? "").replace(/\s+$/, "");
    text = body.length > MAX_PATCH ? `${body.slice(0, MAX_PATCH)}\n[diff trimmed at ${MAX_PATCH} characters — narrow it with the path argument]` : body;
  }
  return {
    ok: true,
    id: wt.id,
    files,
    insertions,
    deletions,
    binary,
    commits: Number(trimmed(commits)) || 0,
    text,
    empty: files.length === 0,
  };
}

// ─── merging one back ────────────────────────────────────────────────────────────

const NO_IDENTITY = /please tell me who you are|author identity unknown|empty ident/i;
const BORROWED = ["-c", "user.name=Super Nastik", "-c", "user.email=super-nastik@localhost"];

// git refuses to write a commit for a repository that has never been told who its user is.
// "The merge failed" is a poor answer to that, so the call is retried under a name that says
// plainly where the commit came from, and the caller is told the name was borrowed rather than
// left to discover it in the log.
async function withIdentity(args, cwd, options) {
  const first = await runGit(args, cwd, options);
  if (worked(first) || !NO_IDENTITY.test(first.error || "")) return { ...first, borrowed: false };
  const second = await runGit([...BORROWED, ...args], cwd, options);
  return { ...second, borrowed: true };
}

// Everything the worktree holds, as one commit. A model that committed as it went leaves
// nothing to do here; one that only edited files gets its work committed for it, because a
// merge can only carry commits.
async function commitAll(wt, message, signal) {
  const staged = await runGit(["add", "--all"], wt.path, { signal });
  if (!worked(staged)) return { ok: false, reason: staged.error || "git could not stage this worktree's changes." };
  // Exit 0 from --quiet means no difference, so there is nothing of its own to commit.
  const pending = await runGit(["diff", "--cached", "--quiet"], wt.path, { signal });
  if (worked(pending)) return { ok: true, committed: false, borrowed: false };
  const result = await withIdentity(["commit", "-m", message], wt.path, { timeoutMs: 60_000, signal });
  if (!worked(result)) return { ok: false, reason: result.error || "git could not commit this worktree's changes." };
  return { ok: true, committed: true, borrowed: result.borrowed };
}

// Take the branch back into the tree it came from, or leave that tree exactly as it was. There
// is no third outcome on purpose: a conflicted merge is aborted rather than handed back
// half-applied, because the tree it would be left in belongs to the user and not to the agent.
export async function mergeWorktree(wt, { message = "", keep = false, signal = null } = {}) {
  if (!wt) return { ok: false, reason: "There is no worktree by that name." };
  if (wt.state !== "open") return { ok: false, reason: `${wt.id} was already ${wt.outcome || "closed"}.` };

  const before = await worktreeChanges(wt, { signal });
  if (!before.ok) return { ok: false, reason: before.reason };
  if (before.empty && !before.commits) {
    return { ok: false, reason: `${wt.id} has changed nothing, so there is nothing to merge. Discard it instead.` };
  }

  const repo = await inspectRepo(wt.root, { signal });
  if (!repo.ok) return { ok: false, reason: repo.reason };
  if (repo.dirty.length) {
    const one = repo.dirty.length === 1;
    const shown = repo.dirty.slice(0, 6).join(", ");
    const more = repo.dirty.length > 6 ? `, and ${repo.dirty.length - 6} more` : "";
    return {
      ok: false,
      reason: `${repo.dirty.length} file${one ? " is" : "s are"} uncommitted in your own tree (${shown}${more}). git will not merge over ${one ? "it" : "them"}, and this does not commit ${one ? "it" : "them"} for you. Commit or stash, then merge ${wt.id}.`,
    };
  }

  const committed = await commitAll(wt, message || `${wt.label || wt.id}: work from ${wt.branch}`, signal);
  if (!committed.ok) return { ok: false, reason: committed.reason };

  const merge = await withIdentity(["merge", "--no-ff", "--no-edit", wt.branch], repo.root, { timeoutMs: 120_000, signal });
  if (!worked(merge)) {
    const clashes = await runGit(["diff", "--name-only", "--diff-filter=U"], repo.root, { signal });
    const conflicts = trimmed(clashes).split("\n").filter(Boolean);
    await runGit(["merge", "--abort"], repo.root, { signal });
    const midway = await runGit(["rev-parse", "-q", "--verify", "MERGE_HEAD"], repo.root, { signal });
    const stuck = worked(midway);
    return {
      ok: false,
      conflicts,
      stuck,
      reason: conflicts.length
        ? `${wt.id} conflicts with ${repo.branch || "your branch"} in ${conflicts.length} file${conflicts.length === 1 ? "" : "s"} (${conflicts.slice(0, 6).join(", ")}).${stuck ? " The merge could not be aborted, so your tree is mid-merge: run git merge --abort yourself." : " Nothing was merged and your tree is untouched."} The branch is still there, so the change can be reworked on top of what moved.`
        : `git refused the merge: ${merge.error || "no reason given"}.${stuck ? " Your tree is mid-merge; run git merge --abort." : " Nothing was merged."}`,
    };
  }

  const landed = await runGit(["rev-parse", "--short", "HEAD"], repo.root, { signal });
  wt.state = "closed";
  wt.outcome = "merged";
  wt.endedAt = Date.now();
  const swept = keep ? { ok: true, kept: true } : await removeWorktree(wt, { deleteBranch: true, signal });
  return {
    ok: true,
    id: wt.id,
    branch: wt.branch,
    into: repo.branch,
    commit: trimmed(landed),
    files: before.files.length,
    insertions: before.insertions,
    deletions: before.deletions,
    commits: before.commits + (committed.committed ? 1 : 0),
    borrowed: committed.borrowed || merge.borrowed,
    kept: Boolean(keep),
    left: swept.ok ? "" : swept.reason || "",
  };
}

// Take the checkout off disk and, if asked, the branch with it. Both steps are reported
// separately: a worktree that will not go away is worth naming, because the next `worktree add`
// under the same id would fail and the reason would look like a bug in this file.
//
// The record stays in the registry after the directory has gone, so `/wt` can still say what
// happened to it. Only the oldest closed ones are forgotten, and only once there are more of
// them than a report would print.
export async function removeWorktree(wt, { deleteBranch = false, forceBranch = false, signal = null } = {}) {
  const gone = await runGit(["worktree", "remove", "--force", wt.path], wt.root, { signal });
  if (!worked(gone)) {
    // `git worktree prune` clears a registration whose directory is already gone, which is
    // the common case when something else deleted the folder underneath us.
    await runGit(["worktree", "prune"], wt.root, { signal });
    const still = await runGit(["worktree", "list", "--porcelain"], wt.root, { signal });
    if (trimmed(still).includes(wt.path)) {
      return { ok: false, reason: `${wt.id} could not be removed from disk: ${gone.error || "git gave no reason"}. It is still at ${wt.path}.` };
    }
  }
  if (wt.state === "open") {
    wt.state = "closed";
    wt.outcome = wt.outcome || "removed";
    wt.endedAt = Date.now();
  }
  forgetOldest();
  if (!deleteBranch) return { ok: true, branch: wt.branch, keptBranch: true };
  const dropped = await runGit(["branch", forceBranch ? "-D" : "-d", wt.branch], wt.root, { signal });
  if (worked(dropped)) return { ok: true, branch: wt.branch, keptBranch: false };
  // -d refuses a branch whose commits are not reachable from anywhere else. That is exactly
  // the case where the branch is the only copy of the work, so it is left alone and named:
  // -D is used only where the caller has already said in as many words to throw the work away.
  return { ok: true, branch: wt.branch, keptBranch: true, why: trimmed(dropped) || dropped.error || "" };
}

// Throw the isolated work away. The changes are read first so the report can say what went
// with it: "discarded" with no numbers beside it is not something a person can check.
export async function discardWorktree(wt, { force = false, signal = null } = {}) {
  if (wt.state !== "open") return { ok: false, reason: `${wt.id} is already ${wt.outcome || "closed"}.` };
  const changes = await worktreeChanges(wt, { signal });
  const held = changes.ok ? changes : null;
  if (held && !held.empty && !force) {
    return {
      ok: false,
      needsForce: true,
      files: held.files.length,
      insertions: held.insertions,
      deletions: held.deletions,
      reason: `${wt.id} holds ${plural(held.files.length, "changed file")} (+${held.insertions} -${held.deletions}${held.commits ? `, ${plural(held.commits, "commit")}` : ""}) that ${held.files.length === 1 ? "exists" : "exist"} nowhere else. Read the diff first, or pass force to throw it away.`,
    };
  }
  wt.state = "closed";
  wt.outcome = "discarded";
  wt.endedAt = Date.now();
  // The branch goes with the checkout, forcibly when the worktree had committed: a discard is
  // the one call where the caller has said outright that the work is not wanted, so leaving the
  // commits behind on a branch would be tidiness nobody asked for.
  const swept = await removeWorktree(wt, { deleteBranch: true, forceBranch: Boolean(force), signal });
  return {
    ok: true,
    id: wt.id,
    branch: wt.branch,
    files: held ? held.files.length : 0,
    insertions: held ? held.insertions : 0,
    deletions: held ? held.deletions : 0,
    commits: held ? held.commits : 0,
    keptBranch: Boolean(swept.keptBranch),
    left: swept.ok ? "" : swept.reason || "",
  };
}

// End of session. Anything empty is tidied away without asking, because an empty worktree is
// a checkout and a branch pointing at a commit that is already in the history — there is
// nothing in it to lose. Anything holding work is left where it is and named, so the next
// session can find it: this is the one place where being tidy would cost a person their
// afternoon, and a stale folder is the cheaper mistake.
export async function sweepWorktrees({ signal = null } = {}) {
  const removed = [];
  const kept = [];
  const stuck = [];
  for (const wt of openWorktrees()) {
    const changes = await worktreeChanges(wt, { signal });
    if (changes.ok && !changes.empty) {
      kept.push({ id: wt.id, branch: wt.branch, path: wt.path, files: changes.files.length, insertions: changes.insertions, deletions: changes.deletions });
      continue;
    }
    if (!changes.ok) {
      // The diff could not be read, so whether it holds work is unknown. Unknown is not
      // empty, and this sweep only removes what it is sure about.
      kept.push({ id: wt.id, branch: wt.branch, path: wt.path, files: 0, insertions: 0, deletions: 0, unread: true });
      continue;
    }
    wt.state = "closed";
    wt.outcome = "swept";
    wt.endedAt = Date.now();
    const out = await removeWorktree(wt, { deleteBranch: true, signal });
    if (out.ok) removed.push({ id: wt.id, branch: wt.branch });
    else stuck.push({ id: wt.id, path: wt.path, reason: out.reason });
  }
  return { removed, kept, stuck };
}

// A duration a person reads rather than parses. Kept here rather than borrowed from
// `background.js`, which has the same helper: ten lines of arithmetic are not a layer, and
// importing that module to reach them would put a process registry on the import path of
// every git call in this file.
function agoOf(from, to = Date.now()) {
  const seconds = Math.max(0, Math.round((Number(to) - Number(from)) / 1000));
  if (seconds < 90) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 90) return `${minutes}m`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

const plural = (count, one, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;

// The commit a worktree started from, at the length a person reads. The record keeps the whole
// hash, because that is what every git command in this file is given.
const shortOf = (sha) => String(sha ?? "").slice(0, 7);

export function stateOf(wt) {
  if (wt.state === "open") return "open";
  return wt.outcome || "closed";
}

// Which worktree a caller means. With one open and no id given, it means that one: nobody who
// has opened exactly one checkout should have to name it. With several, the id is required,
// because guessing which of two coders' work to merge is not a guess worth making. Shared by
// the tools and the /wt command so the two cannot disagree about what a bare id means.
export function chooseWorktree(id) {
  const wanted = String(id ?? "").trim().toLowerCase();
  if (wanted) {
    const found = getWorktree(wanted);
    if (!found) {
      const open = openWorktrees().map((one) => one.id);
      return { ok: false, reason: `There is no worktree called ${wanted}.${open.length ? ` Open: ${open.join(", ")}.` : " None are open."}` };
    }
    return { ok: true, wt: found };
  }
  const open = openWorktrees();
  if (open.length === 1) return { ok: true, wt: open[0] };
  if (!open.length) return { ok: false, reason: "No worktrees are open. Start one with worktree_start." };
  return { ok: false, reason: `${open.length} worktrees are open (${open.map((one) => one.id).join(", ")}), so name the one you mean.` };
}

// The size of what a worktree is holding, in the one line a list can spare.
const weightOf = (changes) => {
  if (!changes) return "not read";
  if (!changes.ok) return "cannot be read";
  if (changes.empty) return "nothing changed yet";
  const parts = [plural(changes.files.length, "file")];
  if (changes.insertions || changes.deletions) parts.push(`+${changes.insertions} -${changes.deletions}`);
  if (changes.commits) parts.push(plural(changes.commits, "commit"));
  return parts.join(", ");
};

export function formatWorktrees(rows = listWorktrees(), { at = Date.now(), sizes = null } = {}) {
  if (!rows.length) return "No worktrees have been opened in this session.";
  const open = rows.filter((wt) => wt.state === "open").length;
  const head = `${plural(rows.length, "worktree")} this session, ${open} still open.`;
  const state = rows.map((wt) => stateOf(wt));
  const width = Math.max(...state.map((one) => one.length));
  const lines = [head];
  for (const [index, wt] of rows.entries()) {
    const size = sizes?.get(wt.id);
    const age = wt.state === "open" ? `open ${agoOf(wt.createdAt, at)}` : `${agoOf(wt.endedAt || at, at)} ago`;
    lines.push(`  ${wt.id}  ${state[index].padEnd(width)}  ${wt.branch}  ${age}${size ? `  ${weightOf(size)}` : ""}`);
    lines.push(`       ${wt.label || "no label"}, from ${wt.baseRef} at ${shortOf(wt.base)}`);
    if (wt.state === "open") lines.push(`       ${wt.path}`);
  }
  return lines.join("\n");
}

// One worktree's diff, written out. The summary comes before the patch for the same reason
// the counts come before a command's output: it is the part that says whether what follows is
// the whole story, and it is the part a model skips if it is at the bottom.
export function formatChanges(changes, wt) {
  if (!changes?.ok) return changes?.reason || "The diff could not be read.";
  const head = `${wt.id} on ${wt.branch}, from ${wt.baseRef} at ${shortOf(wt.base)}`;
  if (changes.empty) {
    return `${head}\nNothing has changed in this worktree yet.${wt.untracked ? ` (${plural(wt.untracked, "untracked file")} in your own tree were not copied into it.)` : ""}`;
  }
  const rows = [head, `${weightOf(changes)}.`];
  const width = Math.max(...changes.files.map((one) => one.code.length));
  for (const file of changes.files) {
    const size = file.binary ? "binary" : `+${file.added} -${file.removed}`;
    rows.push(`  ${file.code.padEnd(width)}  ${file.file}  ${size}`);
  }
  if (changes.text) {
    rows.push("");
    rows.push(changes.text);
  }
  return rows.join("\n");
}

export default {
  runGit, gitVersion, slugOf, inspectRepo,
  createWorktree, worktreeChanges, mergeWorktree, removeWorktree, discardWorktree, sweepWorktrees,
  listWorktrees, getWorktree, openWorktrees, resetWorktrees, chooseWorktree,
  formatWorktrees, formatChanges, stateOf,
  MAX_WORKTREES, KEEP_CLOSED, BRANCH_PREFIX, HOLDER, MIN_GIT, MAX_PATCH,
};
