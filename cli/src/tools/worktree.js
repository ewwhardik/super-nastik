// Worktree tools: give a piece of work its own checkout, read what it did there, and take it
// back into the user's tree only when the user says so.
//
// These are deliberately not in the `git` group. That group is handed to the read-only roles —
// explorer, reviewer, security — whose brief says in as many words that they do not edit. A
// merge tool sitting in it would quietly hand every one of them the ability to move the user's
// branch, which is a larger permission than any of them was granted.
import {
  createWorktree, worktreeChanges, mergeWorktree, discardWorktree,
  listWorktrees, chooseWorktree, openWorktrees,
  formatWorktrees, formatChanges, stateOf,
  MAX_WORKTREES, MAX_PATCH,
} from "../worktree.js";

const fail = (message, summary = "failed") => ({ ok: false, summary, output: message, error: message });

// Which worktree a call means. The rule itself lives beside the registry in ../worktree.js,
// because /wt has to answer the same question the same way.
const pick = chooseWorktree;

export const worktreeStart = {
  name: "worktree_start",
  title: "Isolate",
  group: "worktree",
  risk: "write",
  description: "Check the repository out again on a branch of its own, so work can be done without touching the files the user is looking at. Use it before a change you are not sure of, and whenever two pieces of work would edit the same files at once. It reports the folder to work in; every later read or write must use that path. Refused on a dirty tree, because a worktree starts from a commit and the uncommitted work would not be in it.",
  parameters: {
    type: "object",
    properties: {
      label: { type: "string", description: "What the work is, in a few words — it names the branch" },
      from: { type: "string", description: "The commit or branch to start from (default HEAD)" },
      cwd: { type: "string", description: "Folder inside the repository (default the attached folder root)" },
    },
    required: ["label"],
  },
  summarize: (args) => String(args?.label ?? "").trim() || "isolated work",
  async preview(args) {
    const from = String(args?.from ?? "").trim();
    return `A separate checkout for: ${String(args?.label ?? "").trim() || "unlabelled work"}${from && from !== "HEAD" ? `, from ${from}` : ""}`;
  },
  async run(args, ctx) {
    let cwd = ctx.ws.primary;
    if (args?.cwd) {
      const resolved = ctx.ws.resolve(args.cwd);
      if (!resolved.ok) return fail(resolved.error, "blocked");
      cwd = resolved.abs;
    }
    const made = await createWorktree({ cwd, label: String(args?.label ?? ""), from: String(args?.from ?? "HEAD"), signal: ctx.signal });
    if (!made.ok) return fail(made.reason, "refused");
    const wt = made.wt;
    const lines = [
      `${wt.id} is a separate checkout of this repository on ${wt.branch}, made from ${wt.baseRef}.`,
      `Work in ${wt.path} — read and write files under that path, not the ones you were reading before.`,
      "Nothing done there is visible in the user's tree until worktree_merge, and worktree_diff shows what is waiting.",
    ];
    if (wt.untracked) {
      lines.push(`${wt.untracked} untracked file${wt.untracked === 1 ? "" : "s"} in the user's tree ${wt.untracked === 1 ? "is" : "are"} not in this checkout: a build that needs one will fail here and not there.`);
    }
    return {
      ok: true,
      summary: `${wt.id} on ${wt.branch}`,
      output: lines.join("\n"),
      data: { id: wt.id, branch: wt.branch, path: wt.path, base: wt.base, open: openWorktrees().length, max: MAX_WORKTREES },
    };
  },
};

export const worktreeDiff = {
  name: "worktree_diff",
  title: "Isolated diff",
  group: "worktree",
  risk: "safe",
  description: "Show everything a worktree has changed since it was made, whether it was committed there or not. Read this before merging: it is the whole of what a merge would bring into the user's tree. Start without patch for the file list and counts, then ask for the patch, narrowing with path when it is large.",
  parameters: {
    type: "object",
    properties: {
      id: { type: "string", description: "Which worktree (default the only open one)" },
      patch: { type: "boolean", description: "Include the unified diff, not only the per-file counts" },
      path: { type: "string", description: "Limit it to this file or folder, relative to the worktree" },
    },
  },
  summarize: (args) => String(args?.id ?? "").trim() || "the open worktree",
  async preview() { return null; },
  async run(args, ctx) {
    const chosen = pick(args?.id);
    if (!chosen.ok) return fail(chosen.reason, "not found");
    const changes = await worktreeChanges(chosen.wt, {
      patch: Boolean(args?.patch),
      only: String(args?.path ?? "").trim(),
      signal: ctx.signal,
    });
    if (!changes.ok) return fail(changes.reason);
    const text = formatChanges(changes, chosen.wt);
    const cap = Math.min(ctx.config?.maxOutputChars ?? 30_000, MAX_PATCH + 4000);
    return {
      ok: true,
      summary: changes.empty ? "nothing changed" : `${changes.files.length} file${changes.files.length === 1 ? "" : "s"}, +${changes.insertions} -${changes.deletions}`,
      output: text.length > cap ? `${text.slice(0, cap)}\n[trimmed — narrow it with the path argument]` : text,
      data: {
        id: chosen.wt.id, files: changes.files.length, insertions: changes.insertions,
        deletions: changes.deletions, commits: changes.commits, empty: changes.empty,
      },
    };
  },
};

export const worktreeMerge = {
  name: "worktree_merge",
  title: "Merge back",
  group: "worktree",
  risk: "write",
  description: "Take a worktree's branch into the tree it came from, then remove the checkout. Read worktree_diff first: this is the point at which isolated work becomes the user's. It is all or nothing — a conflict is reported and aborted, leaving the user's tree exactly as it was and the branch still there to rework. Refused while the user's own tree has uncommitted changes.",
  parameters: {
    type: "object",
    properties: {
      id: { type: "string", description: "Which worktree (default the only open one)" },
      message: { type: "string", description: "Commit message for whatever the worktree left uncommitted" },
      keep: { type: "boolean", description: "Leave the checkout and its branch in place after merging" },
    },
  },
  summarize: (args) => String(args?.id ?? "").trim() || "the open worktree",
  async preview(args, ctx) {
    const chosen = pick(args?.id);
    if (!chosen.ok) return chosen.reason;
    const changes = await worktreeChanges(chosen.wt, { signal: ctx?.signal });
    if (!changes.ok) return changes.reason;
    const files = changes.files.slice(0, 12).map((one) => `  ${one.code}  ${one.file}  ${one.binary ? "binary" : `+${one.added} -${one.removed}`}`);
    const more = changes.files.length > 12 ? [`  and ${changes.files.length - 12} more`] : [];
    return [
      `Merge ${chosen.wt.branch} into ${chosen.wt.baseBranch || "the current branch"}:`,
      ...files,
      ...more,
      changes.files.length ? `${changes.files.length} file${changes.files.length === 1 ? "" : "s"}, +${changes.insertions} -${changes.deletions}` : "nothing changed",
    ].join("\n");
  },
  async run(args, ctx) {
    const chosen = pick(args?.id);
    if (!chosen.ok) return fail(chosen.reason, "not found");
    const wt = chosen.wt;

    // A merge moves the user's branch, so it is asked about on its own key rather than under
    // the one that covers editing files: consenting to an agent writing in an isolated checkout
    // is not consenting to that work landing.
    const decision = await ctx.approve({
      kind: "write",
      key: "worktree-merge",
      title: `Merge ${wt.branch} into ${wt.baseBranch || "the current branch"}`,
      detail: await this.preview(args, ctx),
    });
    if (decision === "deny") {
      const message = `The user declined to merge ${wt.id}. Leave it alone — the work is still on ${wt.branch} — and say what it contains.`;
      return { ok: false, summary: "denied", output: message, error: message };
    }

    const merged = await mergeWorktree(wt, { message: String(args?.message ?? ""), keep: Boolean(args?.keep), signal: ctx.signal });
    if (!merged.ok) return { ok: false, summary: merged.conflicts?.length ? "conflicted" : "refused", output: merged.reason, error: merged.reason, data: { id: wt.id, conflicts: merged.conflicts || [] } };

    const lines = [
      `${wt.branch} is merged into ${merged.into || "your branch"} as ${merged.commit}: ${merged.files} file${merged.files === 1 ? "" : "s"}, +${merged.insertions} -${merged.deletions}.`,
      merged.kept ? `The checkout is still at ${wt.path}.` : "The checkout and its branch are gone; the commits are in the history.",
    ];
    if (merged.borrowed) lines.push("This repository has no configured user, so the commits are attributed to Super Nastik.");
    if (merged.left) lines.push(merged.left);
    return {
      ok: true,
      summary: `merged into ${merged.into || "the branch"}`,
      output: lines.join("\n"),
      data: {
        id: wt.id, branch: wt.branch, commit: merged.commit, files: merged.files,
        insertions: merged.insertions, deletions: merged.deletions, kept: merged.kept,
      },
    };
  },
};

export const worktreeDiscard = {
  name: "worktree_discard",
  title: "Discard",
  group: "worktree",
  risk: "write",
  description: "Throw away a worktree and everything in it. Use it when an attempt did not work out, so the checkout is not left behind. It refuses the first time if the worktree has changed anything, and reports what would be lost; read worktree_diff, then pass force to go ahead.",
  parameters: {
    type: "object",
    properties: {
      id: { type: "string", description: "Which worktree (default the only open one)" },
      force: { type: "boolean", description: "Throw the work away even though the worktree changed something" },
    },
  },
  summarize: (args) => String(args?.id ?? "").trim() || "the open worktree",
  async preview() { return null; },
  async run(args, ctx) {
    const chosen = pick(args?.id);
    if (!chosen.ok) return fail(chosen.reason, "not found");
    const wt = chosen.wt;
    const force = Boolean(args?.force);

    // Without force, ask the module first: it removes a worktree that changed nothing without
    // any ceremony, and refuses one that is holding work while naming how much. So the refusal
    // arrives before the prompt, and the prompt only ever appears when there is something real
    // to lose — with the size of it in the title rather than buried in a diff.
    const attempt = force ? null : await discardWorktree(wt, { signal: ctx.signal });
    if (attempt && !attempt.ok) {
      return {
        ok: false,
        summary: "needs force",
        output: attempt.reason,
        error: attempt.reason,
        data: { id: wt.id, files: attempt.files, insertions: attempt.insertions, deletions: attempt.deletions, needsForce: true },
      };
    }
    if (attempt?.ok) {
      return {
        ok: true,
        summary: `${wt.id} discarded`,
        output: `${wt.id} had changed nothing, so it and ${wt.branch} are gone.${attempt.left ? `\n${attempt.left}` : ""}`,
        data: { id: wt.id, files: 0 },
      };
    }

    const held = await worktreeChanges(wt, { signal: ctx.signal });
    const size = held.ok && !held.empty ? `${held.files.length} file${held.files.length === 1 ? "" : "s"}, +${held.insertions} -${held.deletions}` : "no changes";
    const decision = await ctx.approve({
      kind: "write",
      key: "worktree-discard",
      title: `Discard ${wt.id} and everything in it (${size})`,
      detail: held.ok ? formatChanges({ ...held, text: "" }, wt) : `${wt.path}`,
    });
    if (decision === "deny") {
      const message = `The user kept ${wt.id}. The work is still on ${wt.branch}; say what is in it rather than trying again.`;
      return { ok: false, summary: "denied", output: message, error: message };
    }

    const done = await discardWorktree(wt, { force: true, signal: ctx.signal });
    if (!done.ok) return fail(done.reason);
    const lines = [`${wt.id} and ${wt.branch} are gone, with ${done.files} changed file${done.files === 1 ? "" : "s"} (+${done.insertions} -${done.deletions}).`];
    if (done.keptBranch) lines.push(`${wt.branch} could not be deleted, so the work is still reachable there.`);
    if (done.left) lines.push(done.left);
    return { ok: true, summary: `${wt.id} discarded`, output: lines.join("\n"), data: { id: wt.id, files: done.files } };
  },
};

export const worktreeList = {
  name: "worktree_list",
  title: "Worktrees",
  group: "worktree",
  risk: "safe",
  description: "List the worktrees this session has opened, what each is holding and what became of the ones that are finished. Call it when you have lost track of which checkout a piece of work is in.",
  parameters: { type: "object", properties: {} },
  summarize: () => "worktrees",
  async preview() { return null; },
  async run(args, ctx) {
    const rows = listWorktrees();
    if (!rows.length) {
      return { ok: true, summary: "none", output: "No worktrees have been opened in this session.", data: { open: 0, total: 0 } };
    }
    const sizes = new Map();
    for (const wt of rows) {
      if (wt.state !== "open") continue;
      sizes.set(wt.id, await worktreeChanges(wt, { signal: ctx.signal }));
    }
    const open = openWorktrees();
    return {
      ok: true,
      summary: `${open.length} open of ${rows.length}`,
      output: formatWorktrees(rows, { sizes }),
      data: {
        open: open.length,
        total: rows.length,
        worktrees: rows.map((wt) => ({ id: wt.id, branch: wt.branch, path: wt.path, state: stateOf(wt) })),
      },
    };
  },
};

export const worktreeTools = [worktreeStart, worktreeDiff, worktreeMerge, worktreeDiscard, worktreeList];
export default worktreeTools;
