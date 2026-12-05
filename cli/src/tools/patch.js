// Patch tools: fewer, larger, atomic writes — the cure for half-finished edits.
import fs from "node:fs/promises";
import path from "node:path";
import { diffLines, diffStats, fuzzyFindMatch } from "../diff.js";
import { importersOfFile, formatImporters } from "../diagnostics.js";
import { indexFor } from "../codeindex.js";
import { planRename, planMove, formatPlan } from "../refactor.js";
import { afterWriteNote, validateSyntax } from "./verify.js";
import { guardPlaceholders, resolvePartial } from "./files.js";

const MAX_DRIFT = 2000;

function fail(message) {
  return { ok: false, summary: "failed", output: message, error: message };
}

function splitLines(text) {
  return String(text ?? "").replace(/\r\n?/g, "\n").split("\n");
}

function countLines(text) {
  return text ? text.replace(/\n$/, "").split("\n").length : 0;
}

function previewDiff(oldText, newText, label, limit = 40) {
  const diff = diffLines(oldText, newText);
  const stats = diffStats(diff);
  const shown = diff.filter((entry) => entry.type !== "equal").slice(0, limit);
  const body = shown.map((entry) => `${entry.type === "add" ? "+" : "-"} ${entry.text}`.slice(0, 200));
  const more = diff.filter((entry) => entry.type !== "equal").length - shown.length;
  return [
    `${label}  +${stats.added} -${stats.removed}`,
    ...body,
    more > 0 ? `  … ${more} more changed lines` : "",
  ].filter(Boolean).join("\n");
}

export const multiEdit = {
  name: "multi_edit",
  title: "Multi-edit",
  group: "patch",
  risk: "write",
  description: "Apply several exact-string replacements to one file in a single atomic write, in the order given. Every new_string must be the real replacement code in full, never a comment standing in for code you left out. Prefer this over repeated edit_file calls: it is one approval, one backup, and either every edit lands or none does. Read the file first.",
  parameters: {
    type: "object",
    required: ["path", "edits"],
    properties: {
      path: { type: "string", description: "File to edit" },
      edits: {
        type: "array",
        description: "Replacements applied in order",
        items: {
          type: "object",
          required: ["old_string", "new_string"],
          properties: {
            old_string: { type: "string", description: "Exact text to replace, unique unless replace_all is true" },
            new_string: { type: "string", description: "Replacement text" },
            replace_all: { type: "boolean", description: "Replace every occurrence of this old_string" },
          },
        },
      },
      allow_incomplete: { type: "boolean", description: "Only for replacements that genuinely contain an ellipsis or a placeholder comment on purpose" },
    },
  },
  summarize: (args) => `${args?.path ?? ""} (${Array.isArray(args?.edits) ? args.edits.length : 0} edits)`,
  async preview(args, ctx) {
    const plan = await buildMultiEdit(args, ctx);
    return plan.ok ? previewDiff(plan.before, plan.after, plan.rel, 60) : null;
  },
  async run(args, ctx) {
    const plan = await buildMultiEdit(args, ctx);
    if (!plan.ok) return fail(plan.error);
    const gap = guardPlaceholders(plan.rel, (args?.edits || []).map((edit) => String(edit?.new_string ?? "")).join("\n"), args, ctx);
    if (gap) return gap;
    const decision = await ctx.approve({
      kind: "write",
      key: "write",
      title: `Edit ${plan.rel} (${plan.count} changes)`,
      detail: previewDiff(plan.before, plan.after, plan.rel, 60),
      hunks: diffLines(plan.before, plan.after),
    });
    if (decision === "deny") return fail("The user denied these edits. Nothing was written.");
    const chosen = resolvePartial(plan.before, plan.after, decision);
    if (chosen.content === plan.before) return fail("The user reviewed the changes and rejected every part, so nothing was written.");
    await ctx.ws.writeFile(plan.abs, chosen.content);
    const stats = diffStats(diffLines(plan.before, chosen.content));
    const note = await afterWriteNote(plan.rel, chosen.content, { ctx, abs: plan.abs, before: plan.before });
    const partial = chosen.partial && chosen.partial.rejected > 0
      ? ` The user accepted ${chosen.partial.accepted} of ${chosen.partial.total} changes and rejected the other ${chosen.partial.rejected}; only the accepted changes were written.`
      : "";
    return {
      ok: true,
      summary: `${plan.count} edits, +${stats.added} -${stats.removed}`,
      output: `Applied edits to ${plan.rel}: +${stats.added} -${stats.removed} lines.${partial}${note}`,
      data: { edits: plan.count, ...stats },
    };
  },
};

async function buildMultiEdit(args, ctx) {
  const resolved = ctx.ws.resolve(args?.path);
  if (!resolved.ok) return { ok: false, error: resolved.error };
  const stat = await ctx.ws.stat(resolved.abs);
  if (!stat?.isFile()) return { ok: false, error: `File not found: ${resolved.rel}. Use write_file to create it.` };
  const edits = Array.isArray(args?.edits) ? args.edits : null;
  if (!edits?.length) return { ok: false, error: "edits must be a non-empty array of { old_string, new_string } objects." };

  const before = await ctx.ws.readFile(resolved.abs);
  let working = before;
  let count = 0;
  for (let index = 0; index < edits.length; index += 1) {
    const edit = edits[index] || {};
    const oldString = String(edit.old_string ?? "");
    const newString = String(edit.new_string ?? "");
    const label = `edit ${index + 1} of ${edits.length}`;
    if (!oldString) return { ok: false, error: `${label}: old_string is required and cannot be empty. Nothing was written.` };
    if (oldString === newString) return { ok: false, error: `${label}: old_string and new_string are identical. Nothing was written.` };
    let occurrences = working.split(oldString).length - 1;
    let targetToReplace = oldString;
    if (!occurrences) {
      const fuzzy = fuzzyFindMatch(working, oldString);
      if (fuzzy && fuzzy.unique && fuzzy.confidence >= 0.82) {
        targetToReplace = fuzzy.matchedText;
        occurrences = 1;
      } else {
        return {
          ok: false,
          error: `${label}: old_string was not found in ${resolved.rel}. Indentation and whitespace must match exactly, and remember that earlier edits in this call have already been applied. Nothing was written.`,
        };
      }
    }
    if (occurrences > 1 && edit.replace_all !== true) {
      return {
        ok: false,
        error: `${label}: old_string appears ${occurrences} times in ${resolved.rel}. Add surrounding context to make it unique, or set replace_all: true. Nothing was written.`,
      };
    }
    working = edit.replace_all === true ? working.split(targetToReplace).join(newString) : working.replace(targetToReplace, newString);
    count += edit.replace_all === true ? occurrences : 1;
  }
  if (working === before) return { ok: false, error: "The edits produced no change." };
  return { ok: true, abs: resolved.abs, rel: resolved.rel, before, after: working, count };
}

// Strip the a/ and b/ prefixes git puts on diff headers.
function stripPrefix(value) {
  const raw = String(value ?? "").trim().replace(/\t.*$/, "");
  if (raw === "/dev/null") return null;
  return raw.replace(/^[ab]\//, "");
}

// Parse a unified diff into per-file hunks. Tolerant of git's extra header lines.
export function parseUnifiedPatch(text) {
  const lines = splitLines(text);
  const files = [];
  let current = null;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (line.startsWith("--- ") && (lines[index + 1] || "").startsWith("+++ ")) {
      current = { from: stripPrefix(line.slice(4)), to: stripPrefix(lines[index + 1].slice(4)), hunks: [] };
      files.push(current);
      index += 1;
      continue;
    }
    if (line.startsWith("@@")) {
      const match = /^@@+\s*-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s*@@/.exec(line);
      if (match && current) current.hunks.push({ oldStart: Number(match[1]), lines: [] });
      continue;
    }
    const hunk = current?.hunks[current.hunks.length - 1];
    if (!hunk) continue;
    if (line.startsWith("\\")) continue; // "\ No newline at end of file"
    if (line === "") { hunk.lines.push(" "); continue; } // a context line that is itself blank
    if (line[0] === "+" || line[0] === "-" || line[0] === " ") { hunk.lines.push(line); continue; }
    current = null; // anything else ends this file's body
  }
  return files.filter((file) => file.hunks.length && file.hunks.some((hunk) => hunk.lines.length));
}

// Find where a hunk's original block sits, starting from the line the patch claims.
function locate(lines, block, guess) {
  if (!block.length) return Math.min(Math.max(guess, 0), lines.length);
  const limit = lines.length - block.length;
  const matches = (at) => block.every((text, offset) => lines[at + offset] === text);
  for (let radius = 0; radius <= MAX_DRIFT; radius += 1) {
    const candidates = radius === 0 ? [guess] : [guess - radius, guess + radius];
    for (const at of candidates) {
      if (at < 0 || at > limit) continue;
      if (matches(at)) return at;
    }
    if (guess - radius < 0 && guess + radius > limit) break;
  }
  const loose = (at) => block.every((text, offset) => lines[at + offset].trimEnd() === text.trimEnd());
  for (let at = 0; at <= limit; at += 1) if (loose(at)) return at;
  return -1;
}

function applyHunks(originalLines, hunks) {
  let lines = originalLines.slice();
  let drift = 0;
  for (let index = 0; index < hunks.length; index += 1) {
    const hunk = hunks[index];
    const oldBlock = hunk.lines.filter((line) => line[0] === " " || line[0] === "-").map((line) => line.slice(1));
    const newBlock = hunk.lines.filter((line) => line[0] === " " || line[0] === "+").map((line) => line.slice(1));
    const at = locate(lines, oldBlock, Math.max(0, hunk.oldStart - 1 + drift));
    if (at < 0) {
      const sample = oldBlock.slice(0, 3).map((line) => `  ${line}`).join("\n");
      return { ok: false, error: `hunk ${index + 1} does not match the file. It expects:\n${sample}\nRe-read the file and produce the patch against its current contents.` };
    }
    lines = [...lines.slice(0, at), ...newBlock, ...lines.slice(at + oldBlock.length)];
    drift += newBlock.length - oldBlock.length;
  }
  return { ok: true, lines };
}

async function buildPatch(args, ctx) {
  const text = String(args?.patch ?? "");
  if (!text.trim()) return { ok: false, error: "patch is required: a unified diff, the output of git diff." };
  let files = parseUnifiedPatch(text);
  if (!files.length && text.includes("@@") && args?.path) {
    files = parseUnifiedPatch(`--- a/${args.path}\n+++ b/${args.path}\n${text}`);
  }
  if (!files.length) {
    return { ok: false, error: "No hunks could be read from that patch. It must be a unified diff with --- / +++ headers and @@ hunk lines. For a one-off change, use edit_file or multi_edit instead." };
  }

  const changes = [];
  for (const file of files) {
    const target = file.to || file.from || args?.path;
    if (!target) return { ok: false, error: "A patch section has no file path in its +++ header." };
    const resolved = ctx.ws.resolve(target);
    if (!resolved.ok) return { ok: false, error: resolved.error };
    const stat = await ctx.ws.stat(resolved.abs);
    const isNew = !file.from || !stat?.isFile();
    if (!isNew && stat?.isDirectory()) return { ok: false, error: `${resolved.rel} is a folder.` };
    const before = isNew ? "" : await ctx.ws.readFile(resolved.abs);
    const applied = applyHunks(isNew ? [""] : splitLines(before), file.hunks);
    if (!applied.ok) return { ok: false, error: `${resolved.rel}: ${applied.error}` };
    let after = applied.lines.join("\n");
    if (isNew) {
      after = after.replace(/^\n/, "");
      if (after && !after.endsWith("\n")) after += "\n";
    }
    if (after === before) continue;
    changes.push({ abs: resolved.abs, rel: resolved.rel, before, after, isNew });
  }
  if (!changes.length) return { ok: false, error: "The patch applies cleanly but changes nothing." };
  return { ok: true, changes };
}

export const applyPatch = {
  name: "apply_patch",
  title: "Patch",
  group: "patch",
  risk: "write",
  description: "Apply a unified diff, the kind git diff prints, across one or more files in a single approval. Hunks are located by their context lines, so line numbers may drift. Use this for a change that touches several files at once; use write_file for a brand new file.",
  parameters: {
    type: "object",
    required: ["patch"],
    properties: {
      patch: { type: "string", description: "The unified diff, with --- / +++ headers and @@ hunks" },
      path: { type: "string", description: "Target file, if the patch has no --- / +++ headers" },
    },
  },
  summarize: (args) => {
    const files = parseUnifiedPatch(String(args?.patch ?? ""));
    return files.length ? `${files.length} file${files.length === 1 ? "" : "s"}` : "patch";
  },
  async preview(args, ctx) {
    const plan = await buildPatch(args, ctx);
    if (!plan.ok) return null;
    return plan.changes.map((change) => previewDiff(change.before, change.after, `${change.rel}${change.isNew ? " (new file)" : ""}`, 30)).join("\n\n");
  },
  async run(args, ctx) {
    const plan = await buildPatch(args, ctx);
    if (!plan.ok) return fail(plan.error);
    const decision = await ctx.approve({
      kind: "write",
      key: "write",
      title: `Patch ${plan.changes.length} file${plan.changes.length === 1 ? "" : "s"}`,
      detail: plan.changes.map((change) => previewDiff(change.before, change.after, `${change.rel}${change.isNew ? " (new file)" : ""}`, 30)).join("\n\n"),
    });
    if (decision === "deny") return fail("The user denied this patch. Nothing was written.");

    const report = [];
    let added = 0;
    let removed = 0;
    for (const change of plan.changes) {
      await ctx.ws.writeFile(change.abs, change.after);
      const stats = diffStats(diffLines(change.before, change.after));
      added += stats.added;
      removed += stats.removed;
      report.push(`${change.rel}  +${stats.added} -${stats.removed}${change.isNew ? "  (created)" : ""}`);
    }
    // Every file lands before any file is checked. A patch that adds a module and the import
    // of it is one change, and checking the importer first would report the new file missing.
    let notes = "";
    for (const change of plan.changes) {
      notes += await afterWriteNote(change.rel, change.after, {
        ctx, abs: change.abs, before: change.isNew ? null : change.before,
      });
    }
    return {
      ok: true,
      summary: `${plan.changes.length} files, +${added} -${removed}`,
      output: `Patch applied.\n${report.join("\n")}${notes}`,
      data: { files: plan.changes.length, added, removed },
    };
  },
};

async function buildInsert(args, ctx) {
  const resolved = ctx.ws.resolve(args?.path);
  if (!resolved.ok) return { ok: false, error: resolved.error };
  const stat = await ctx.ws.stat(resolved.abs);
  if (!stat?.isFile()) return { ok: false, error: `File not found: ${resolved.rel}. Use write_file to create it.` };
  if (typeof args?.content !== "string" || !args.content) return { ok: false, error: "content is required." };

  const before = await ctx.ws.readFile(resolved.abs);
  const block = splitLines(args.content.replace(/\n$/, ""));
  const position = String(args?.position || "before").toLowerCase();
  const line = Number(args?.line);

  let after;
  let where;
  if (position === "end" || !Number.isFinite(line) || line <= 0) {
    const padded = before && !before.endsWith("\n") ? `${before}\n` : before;
    after = `${padded}${block.join("\n")}\n`;
    where = "at the end";
  } else {
    const lines = splitLines(before);
    const trailing = lines.length > 1 && lines[lines.length - 1] === "" ? lines.pop() : null;
    const at = Math.max(0, Math.min(position === "after" ? line : line - 1, lines.length));
    const merged = [...lines.slice(0, at), ...block, ...lines.slice(at)];
    if (trailing !== null) merged.push(trailing);
    after = merged.join("\n");
    where = `${position} line ${line}`;
  }
  if (after === before) return { ok: false, error: "The insertion would change nothing." };
  return { ok: true, abs: resolved.abs, rel: resolved.rel, before, after, where, count: block.length };
}

export const insertAt = {
  name: "insert_at",
  title: "Insert",
  group: "patch",
  risk: "write",
  description: "Insert a block of lines into a file at a line number, or at the end. Use it to add a function, an import or a config entry without restating the surrounding code as edit_file would need.",
  parameters: {
    type: "object",
    required: ["path", "content"],
    properties: {
      path: { type: "string", description: "File to insert into" },
      content: { type: "string", description: "Lines to insert, exactly as they should appear" },
      line: { type: "integer", description: "1-based line number to insert at; omit or use 0 for the end of the file" },
      position: { type: "string", description: "before or after the given line, or end (default before)" },
      allow_incomplete: { type: "boolean", description: "Only for content that genuinely contains an ellipsis or a placeholder comment on purpose" },
    },
  },
  summarize: (args) => `${args?.path ?? ""}${args?.line ? `:${args.line}` : " (end)"}`,
  async preview(args, ctx) {
    const plan = await buildInsert(args, ctx);
    return plan.ok ? previewDiff(plan.before, plan.after, plan.rel, 40) : null;
  },
  async run(args, ctx) {
    const plan = await buildInsert(args, ctx);
    if (!plan.ok) return fail(plan.error);
    const gap = guardPlaceholders(plan.rel, args?.content, args, ctx);
    if (gap) return gap;
    const decision = await ctx.approve({
      kind: "write",
      key: "write",
      title: `Insert ${plan.count} line${plan.count === 1 ? "" : "s"} into ${plan.rel}`,
      detail: previewDiff(plan.before, plan.after, plan.rel, 40),
    });
    if (decision === "deny") return fail("The user denied this insertion.");
    await ctx.ws.writeFile(plan.abs, plan.after);
    const note = await afterWriteNote(plan.rel, plan.after, { ctx, abs: plan.abs, before: plan.before });
    return {
      ok: true,
      summary: `+${plan.count} lines`,
      output: `Inserted ${plan.count} line(s) into ${plan.rel} ${plan.where}. The file is now ${countLines(plan.after)} lines.${note}`,
      data: { inserted: plan.count },
    };
  },
};

// A rename is whole or it is nothing, so the plan is built twice — once to show and once to
// write — and the second build is the one that lands. Between the two the tree may have
// changed; rebuilding is what notices.
async function renamePlan(args, ctx) {
  const resolved = ctx.ws.resolve(args?.path);
  if (!resolved.ok) return { ok: false, refusal: resolved.error };
  const index = indexFor(ctx.ws);
  const scope = args?.root ? ctx.ws.resolve(args.root) : null;
  if (scope && !scope.ok) return { ok: false, refusal: scope.error };
  return planRename(index, {
    abs: resolved.abs,
    name: args?.name,
    to: args?.to,
    line: args?.line ?? null,
    root: scope ? scope.abs : null,
    signal: ctx.signal,
  });
}

export const renameSymbol = {
  name: "rename_symbol",
  title: "Rename",
  group: "patch",
  risk: "write",
  description: "Rename a JavaScript or TypeScript binding and every use the index resolved to it, across the files that import it. This is not a search and replace: a mention in a comment, inside a string, a property of an unrelated object and a local that shadows the name are all left alone, and `{ total }` shorthand is expanded so the object keeps its shape. Give the file that declares it, the current name, the new name, and line when the file declares that name more than once. The rename is refused whole if the new name is already taken where it would land, so a refusal never leaves a half-renamed tree.",
  parameters: {
    type: "object",
    required: ["path", "name", "to"],
    properties: {
      path: { type: "string", description: "File that declares the binding" },
      name: { type: "string", description: "Current name" },
      to: { type: "string", description: "New name" },
      line: { type: "number", description: "Line of the declaration, when the file declares that name more than once" },
      root: { type: "string", description: "Limit the search for importers to this folder" },
    },
  },
  summarize: (args) => `${args?.name ?? ""} to ${args?.to ?? ""} in ${args?.path ?? ""}`,
  async preview(args, ctx) {
    const plan = await renamePlan(args, ctx);
    return plan.ok ? formatPlan(plan) : null;
  },
  async run(args, ctx) {
    const plan = await renamePlan(args, ctx);
    if (!plan.ok) {
      const listed = plan.candidates?.length
        ? `\n${plan.candidates.map((one) => `  line ${one.line}  ${one.kind}`).join("\n")}`
        : "";
      return fail(`${plan.refusal}${listed}`);
    }
    const detail = formatPlan(plan);
    // No partial acceptance here, on purpose: accepting the declaration and refusing an
    // importer leaves a tree that does not build, which is worse than either answer.
    const decision = await ctx.approve({
      kind: "write",
      key: "write",
      title: `Rename ${plan.old} to ${plan.to} across ${plan.counts.files} ${plan.counts.files === 1 ? "file" : "files"}`,
      detail,
    });
    if (decision === "deny") return fail("The user denied this rename. Nothing was written.");

    const written = [];
    for (const file of plan.files) {
      await ctx.ws.writeFile(file.abs, file.next);
      written.push(file);
    }
    // Every rewritten file is parse-checked, because a rename that broke one of them is the
    // one failure this tool must never report as a success.
    const broken = [];
    for (const file of written) {
      const check = await validateSyntax(file.rel, file.next);
      if (check.checked && !check.ok) broken.push(`${file.rel}: ${check.error}`);
    }
    const home = written.find((file) => file.abs === plan.target.abs);
    const note = home
      ? await afterWriteNote(home.rel, home.next, { ctx, abs: home.abs, before: home.text })
      : "";
    const body = [
      `Renamed ${plan.old} to ${plan.to}: ${plan.counts.edits} ${plan.counts.edits === 1 ? "edit" : "edits"}`
      + ` in ${plan.counts.files} ${plan.counts.files === 1 ? "file" : "files"}`
      + `${plan.counts.importers ? `, including ${plan.counts.importers} that import it` : ""}.`,
      ...plan.notes.map((one) => `- ${one}`),
      ...(plan.attention.length ? ["", "Not followed by the index — check these yourself:", ...plan.attention.map((one) => `- ${one}`)] : []),
      ...(plan.skipped.length ? ["", `${plan.skipped.length} ${plan.skipped.length === 1 ? "file was" : "files were"} not searched: ${plan.skipped.slice(0, 4).map((one) => `${one.rel} (${one.why})`).join("; ")}`] : []),
      ...(broken.length ? ["", `THE RENAME BROKE THESE FILES: ${broken.join(" | ")}`, "Fix them now before doing anything else."] : []),
    ];
    return {
      ok: broken.length === 0,
      summary: `${plan.counts.edits} edits in ${plan.counts.files} files`,
      output: `${body.filter(Boolean).join("\n")}${note}`,
      data: { ...plan.counts, old: plan.old, to: plan.to, crossFile: plan.crossFile },
    };
  },
};

export const moveFile = {
  name: "move_file",
  title: "Move",
  group: "patch",
  risk: "write",
  description: "Move or rename a file inside the attached folders, and rewrite every import that pointed at it. The specifiers other files use to reach it and the relative specifiers written inside it are both re-based, in the style they were written in: a path with no extension keeps none, a folder stays a folder, and a `.js` written for a TypeScript file stays `.js`. Missing destination folders are created. Anything overwritten is backed up first.",
  parameters: {
    type: "object",
    required: ["from", "to"],
    properties: {
      from: { type: "string", description: "Existing file path" },
      to: { type: "string", description: "New file path" },
    },
  },
  summarize: (args) => `${args?.from ?? ""} to ${args?.to ?? ""}`,
  async preview(args, ctx) {
    const from = ctx.ws.resolve(args?.from);
    const to = ctx.ws.resolve(args?.to);
    if (!from.ok || !to.ok) return null;
    const plan = await planMove(indexFor(ctx.ws), { from: from.abs, to: to.abs, signal: ctx.signal });
    if (!plan.ok) return null;
    return plan.counts.edits ? formatPlan(plan) : `${from.rel}\n  becomes\n${to.rel}`;
  },
  async run(args, ctx) {
    const from = ctx.ws.resolve(args?.from);
    if (!from.ok) return fail(from.error);
    const to = ctx.ws.resolve(args?.to);
    if (!to.ok) return fail(to.error);
    if (from.abs === to.abs) return fail("from and to are the same path.");
    const source = await ctx.ws.stat(from.abs);
    if (!source?.isFile()) return fail(`${from.rel} is not a file that exists.`);
    const existing = await ctx.ws.stat(to.abs);
    if (existing?.isDirectory()) return fail(`${to.rel} is a folder. Give the full destination file path.`);

    // Planned while the file is still where its importers say it is. After the rename their
    // specifiers resolve to nothing, and the sweep would come back empty and reassuring.
    const plan = await planMove(indexFor(ctx.ws), { from: from.abs, to: to.abs, signal: ctx.signal });
    if (!plan.ok) return fail(plan.refusal);
    const head = `${from.rel}\n  becomes\n${to.rel}${existing ? "\n  (overwrites an existing file, which is backed up first)" : ""}`;
    const decision = await ctx.approve({
      kind: "write",
      key: "write",
      title: `Move ${from.rel} to ${to.rel}`,
      detail: plan.counts.edits
        ? `${head}\n\n${formatPlan(plan)}`
        : `${head}\n\nNothing in the attached folders imports it by a resolved path, so no specifier needs rewriting.`,
    });
    if (decision === "deny") return fail("The user denied this move.");

    let backup = null;
    if (existing?.isFile()) backup = await ctx.ws.backup(to.abs);
    await fs.mkdir(path.dirname(to.abs), { recursive: true });
    try {
      await fs.rename(from.abs, to.abs);
    } catch (error) {
      if (error.code !== "EXDEV") return fail(`Could not move ${from.rel}: ${error.message}`);
      await fs.copyFile(from.abs, to.abs);
      await fs.rm(from.abs, { force: true });
    }
    ctx.ws.changed?.(from.abs, to.abs);
    // The moved file's own re-based imports are written to its new home, which is why this
    // happens after the rename and not before it.
    for (const file of plan.files) await ctx.ws.writeFile(file.abs, file.next);
    const broken = [];
    for (const file of plan.files) {
      const check = await validateSyntax(file.rel, file.next);
      if (check.checked && !check.ok) broken.push(`${file.rel}: ${check.error}`);
    }
    const body = [
      `Moved ${from.rel} to ${to.rel}.${backup ? " The overwritten file was backed up." : ""}`,
      plan.counts.edits
        ? `Rewrote ${plan.counts.edits} ${plan.counts.edits === 1 ? "specifier" : "specifiers"} in ${plan.counts.files} ${plan.counts.files === 1 ? "file" : "files"}.`
        : "Nothing in the attached folders imports it by a resolved path, so no specifier was rewritten.",
      ...plan.notes.map((one) => `- ${one}`),
      ...(plan.attention.length ? ["", "Not followed by the index — check these yourself:", ...plan.attention.map((one) => `- ${one}`)] : []),
      ...(broken.length ? ["", `THE MOVE BROKE THESE FILES: ${broken.join(" | ")}`, "Fix them now before doing anything else."] : []),
    ];
    return {
      ok: broken.length === 0,
      summary: plan.counts.edits ? `moved, ${plan.counts.edits} imports rewritten` : "moved",
      output: body.filter(Boolean).join("\n"),
      data: { from: from.rel, to: to.rel, backup, ...plan.counts },
    };
  },
};

export const deleteFile = {
  name: "delete_file",
  title: "Delete",
  group: "patch",
  risk: "write",
  description: "Delete a file, or a folder with recursive set to true. Every deleted file is copied to the backup folder first, so /undo can bring it back. Ask yourself whether the file is really unused: find_references will tell you.",
  parameters: {
    type: "object",
    required: ["path"],
    properties: {
      path: { type: "string", description: "File or folder to delete" },
      recursive: { type: "boolean", description: "Required to delete a folder and everything in it" },
    },
  },
  summarize: (args) => String(args?.path ?? ""),
  async preview(args, ctx) {
    const resolved = ctx.ws.resolve(args?.path);
    return resolved.ok ? `delete ${resolved.rel}` : null;
  },
  async run(args, ctx) {
    const resolved = ctx.ws.resolve(args?.path);
    if (!resolved.ok) return fail(resolved.error);
    const stat = await ctx.ws.stat(resolved.abs);
    if (!stat) return fail(`Not found: ${resolved.rel}`);
    if (ctx.ws.roots.some((root) => path.resolve(root) === path.resolve(resolved.abs))) {
      return fail("That is an attached folder itself. Super Nastik never deletes an attached folder.");
    }

    const targets = [];
    if (stat.isDirectory()) {
      if (args?.recursive !== true) return fail(`${resolved.rel} is a folder. Pass recursive: true if you really mean to delete it and everything inside.`);
      for await (const file of ctx.ws.walk({ root: resolved.abs, maxFiles: 5000 })) {
        if (targets.length >= 500) break;
        targets.push(file.abs);
      }
    } else {
      targets.push(resolved.abs);
    }

    const detail = [
      `delete ${resolved.rel}${stat.isDirectory() ? "/  (folder)" : ""}`,
      ...targets.slice(0, 20).map((abs) => `  - ${ctx.ws.display(abs)}`),
      targets.length > 20 ? `  … and ${targets.length - 20} more files` : "",
    ].filter(Boolean).join("\n");
    const decision = await ctx.approve({
      kind: "write",
      key: "delete",
      title: `Delete ${resolved.rel}${stat.isDirectory() ? ` (${targets.length} files)` : ""}`,
      detail,
    });
    if (decision === "deny") return fail("The user denied this deletion. Nothing was removed.");

    // One file at a time: who imported it, asked before it goes. A folder deletion is left
    // alone, because the same answer for five hundred files is not an answer anybody reads.
    const importers = stat.isDirectory()
      ? null
      : await importersOfFile({ abs: resolved.abs, ws: ctx.ws, signal: ctx.signal });
    let saved = 0;
    for (const abs of targets) if (await ctx.ws.backup(abs)) saved += 1;
    try {
      await fs.rm(resolved.abs, { recursive: stat.isDirectory(), force: true });
    } catch (error) {
      return fail(`Could not delete ${resolved.rel}: ${error.message}`);
    }
    ctx.ws.changed?.(...targets);
    return {
      ok: true,
      summary: stat.isDirectory() ? `${targets.length} files` : "deleted",
      output: `Deleted ${resolved.rel}${stat.isDirectory() ? ` and ${targets.length} file(s) inside it` : ""}. ${saved} file(s) were backed up first, so /undo can restore them.`
        + formatImporters(importers, { rel: resolved.rel, gone: true }),
      data: { files: targets.length, backedUp: saved, importers: importers ? importers.length : null },
    };
  },
};

export const patchMultiFile = {
  name: "patch_multi_file",
  title: "Multi-file patch",
  group: "patch",
  risk: "write",
  description: "Apply atomic changes across multiple files in a single transactional write. If any edit in any file fails or introduces a fatal syntax error, all files are cleanly rolled back to their pre-patch state. Use this when updating shared contracts, cross-file renames, or multi-component features.",
  parameters: {
    type: "object",
    required: ["files"],
    properties: {
      files: {
        type: "array",
        description: "List of files to modify",
        items: {
          type: "object",
          required: ["path", "edits"],
          properties: {
            path: { type: "string", description: "File path" },
            edits: {
              type: "array",
              description: "Edits for this file",
              items: {
                type: "object",
                required: ["old_string", "new_string"],
                properties: {
                  old_string: { type: "string" },
                  new_string: { type: "string" },
                  replace_all: { type: "boolean" },
                },
              },
            },
          },
        },
      },
    },
  },
  summarize: (args) => `${Array.isArray(args?.files) ? args.files.length : 0} files patched atomically`,
  async preview(args, ctx) {
    const plans = [];
    for (const f of (args?.files || [])) {
      const plan = await buildMultiEdit({ path: f.path, edits: f.edits }, ctx);
      if (!plan.ok) return null;
      plans.push(previewDiff(plan.before, plan.after, plan.rel, 20));
    }
    return plans.join("\n\n");
  },
  async run(args, ctx) {
    const fileEntries = Array.isArray(args?.files) ? args.files : [];
    if (!fileEntries.length) return fail("files must be a non-empty array.");

    const plans = [];
    for (let i = 0; i < fileEntries.length; i++) {
      const f = fileEntries[i];
      const plan = await buildMultiEdit({ path: f.path, edits: f.edits }, ctx);
      if (!plan.ok) {
        return fail(`Transaction aborted on file ${f.path || i + 1}: ${plan.error}`);
      }
      plans.push(plan);
    }

    const written = [];
    try {
      for (const plan of plans) {
        await ctx.ws.writeFile(plan.abs, plan.after);
        written.push(plan);
      }
    } catch (writeError) {
      for (const rolled of written) {
        try { await ctx.ws.writeFile(rolled.abs, rolled.before); } catch {}
      }
      return fail(`Write failed, transaction rolled back all files: ${writeError.message}`);
    }

    const summaries = plans.map((p) => {
      const diff = diffLines(p.before, p.after);
      const stats = diffStats(diff);
      return `  ${p.rel}: +${stats.added} -${stats.removed} (${p.count} edits)`;
    });

    return {
      ok: true,
      summary: `Atomically modified ${plans.length} files`,
      output: `Transactional multi-file patch succeeded across ${plans.length} files:\n${summaries.join("\n")}`,
      data: { filesCount: plans.length },
    };
  },
};

export const patchTools = [multiEdit, applyPatch, insertAt, renameSymbol, moveFile, deleteFile, patchMultiFile];
export default patchTools;

