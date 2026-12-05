// File tools: how the model actually reads and edits code.
import path from "node:path";
import { diffLines, diffStats, changeBlocks, applyBlocks, fuzzyFindMatch } from "../diff.js";
import { afterWriteNote } from "./verify.js";
import { findPlaceholders, placeholderRefusal } from "../repair.js";

const MAX_READ_LINES = 2000;

function gutter(lines, startLine) {
  return lines.map((line, index) => `${String(startLine + index).padStart(6)}| ${line}`).join("\n");
}

async function looksBinary(ws, abs) {
  try {
    const handle = await (await import("node:fs/promises")).open(abs, "r");
    const buffer = Buffer.alloc(8192);
    const { bytesRead } = await handle.read(buffer, 0, 8192, 0);
    await handle.close();
    return buffer.subarray(0, bytesRead).includes(0);
  } catch { return false; }
}

function countLines(text) {
  return text ? text.replace(/\n$/, "").split("\n").length : 0;
}

function previewDiff(oldText, newText, label) {
  const diff = diffLines(oldText, newText);
  const stats = diffStats(diff);
  const shown = diff.filter((entry) => entry.type !== "equal").slice(0, 40);
  const body = shown.map((entry) => `${entry.type === "add" ? "+" : "-"} ${entry.text}`.slice(0, 200));
  return [`${label}  +${stats.added} -${stats.removed}`, ...body].join("\n");
}

export async function suggestSimilarFile(ws, inputPath) {
  if (!ws || !inputPath) return null;
  const raw = String(inputPath).trim().replace(/\\/g, "/");
  const base = path.basename(raw).toLowerCase();
  if (!base) return null;

  for (const prefix of ["cli/", "src/", "cli/src/", "lib/", "app/", "test/"]) {
    const candidate = `${prefix}${raw.replace(/^\/+/, "")}`;
    const res = ws.resolve(candidate);
    if (res.ok && (await ws.stat(res.abs))?.isFile()) {
      return res.rel;
    }
  }

  let fallback = null;
  try {
    for await (const entry of ws.walk({ maxFiles: 500 })) {
      const entryBase = path.basename(entry.rel).toLowerCase();
      if (entryBase === base) return entry.rel;
      if (entry.rel.toLowerCase().endsWith(raw.toLowerCase())) return entry.rel;
      if (!fallback && (entryBase.includes(base) || base.includes(entryBase))) {
        fallback = entry.rel;
      }
    }
  } catch { /* scan fallback */ }
  return fallback;
}

export const readFile = {
  name: "read_file",
  title: "Read",
  group: "files",
  risk: "safe",
  description: "Read a text file from an attached folder. Returns the content with 1-based line numbers. Always read a file before editing it.",
  parameters: {
    type: "object",
    required: ["path"],
    properties: {
      path: { type: "string", description: "File path, relative to the attached folder or absolute" },
      offset: { type: "integer", description: "First line to return, 1-based (default 1)" },
      limit: { type: "integer", description: `Maximum lines to return (default ${MAX_READ_LINES})` },
    },
  },
  summarize: (args) => String(args?.path ?? ""),
  async preview() { return null; },
  async run(args, ctx) {
    const resolved = ctx.ws.resolve(args?.path);
    if (!resolved.ok) return { ok: false, summary: "blocked", output: resolved.error, error: resolved.error };
    const stat = await ctx.ws.stat(resolved.abs);
    if (!stat) {
      const suggestion = await suggestSimilarFile(ctx.ws, args?.path);
      const hint = suggestion ? ` Did you mean "${suggestion}"?` : "";
      return fail(`File not found: ${resolved.rel}.${hint}`);
    }
    if (stat.isDirectory()) return fail(`${resolved.rel} is a folder. Use list_dir instead.`);
    const maxBytes = ctx.config?.maxFileBytes ?? 1_000_000;
    if (stat.size > maxBytes) return fail(`${resolved.rel} is ${stat.size} bytes, over the ${maxBytes} byte limit. Use grep to search it instead.`);
    if (await looksBinary(ctx.ws, resolved.abs)) return fail(`${resolved.rel} looks like a binary file.`);
    const content = await ctx.ws.readFile(resolved.abs);
    const all = content.replace(/\r\n?/g, "\n").split("\n");
    const total = all.length;
    const offset = Math.max(1, Number(args?.offset) || 1);
    const limit = Math.max(1, Math.min(Number(args?.limit) || MAX_READ_LINES, MAX_READ_LINES));
    const slice = all.slice(offset - 1, offset - 1 + limit);
    const truncated = offset > 1 || offset - 1 + slice.length < total;
    const output = [
      gutter(slice, offset),
      truncated ? `[truncated: showing lines ${offset}-${offset + slice.length - 1} of ${total}]` : "",
    ].filter(Boolean).join("\n");
    return { ok: true, summary: `${slice.length} of ${total} lines`, output, data: { total, offset, lines: slice.length } };
  },
};

function fail(message) {
  return { ok: false, summary: "failed", output: message, error: message };
}

// Refuse a write that describes code instead of containing it. This is the single most
// common way a small model destroys a file, so it is caught before anything is written.
export function guardPlaceholders(name, content, args, ctx) {
  if (args?.allow_incomplete === true) return null;
  if (ctx?.config?.rejectPlaceholders === false) return null;
  const found = findPlaceholders(name, content);
  if (!found.length) return null;
  const message = placeholderRefusal(name, found);
  return { ok: false, summary: `${found.length} placeholder${found.length === 1 ? "" : "s"}`, output: message, error: `${name} contains placeholder text instead of code.` };
}

export const writeFile = {
  name: "write_file",
  title: "Write",
  group: "files",
  risk: "write",
  description: "Create a file or replace its entire content. The content must be the complete file, with every line of real code present — never a summary, an ellipsis or a comment standing in for code that was left out. Prefer edit_file for changes to existing files. Requires user approval.",
  parameters: {
    type: "object",
    required: ["path", "content"],
    properties: {
      path: { type: "string", description: "File path to write" },
      content: { type: "string", description: "Complete file content" },
      allow_incomplete: { type: "boolean", description: "Only for files that genuinely contain an ellipsis or a placeholder comment on purpose" },
    },
  },
  summarize: (args) => String(args?.path ?? ""),
  async preview(args, ctx) {
    const resolved = ctx.ws.resolve(args?.path);
    if (!resolved.ok) return null;
    const existing = await ctx.ws.stat(resolved.abs);
    const content = String(args?.content ?? "");
    if (!existing?.isFile()) {
      const lines = content.split("\n").slice(0, 30).map((line) => `+ ${line}`);
      return [`${resolved.rel}  (new file, ${countLines(content)} lines)`, ...lines].join("\n");
    }
    return previewDiff(await ctx.ws.readFile(resolved.abs), content, resolved.rel);
  },
  async run(args, ctx) {
    const resolved = ctx.ws.resolve(args?.path);
    if (!resolved.ok) return fail(resolved.error);
    if (typeof args?.content !== "string") return fail("content must be a string.");
    const gap = guardPlaceholders(resolved.rel, args.content, args, ctx);
    if (gap) return gap;
    const decision = await ctx.approve({
      kind: "write",
      key: "write",
      title: `Write ${resolved.rel}`,
      detail: await this.preview(args, ctx),
    });
    if (decision === "deny") return fail("The user denied this write.");
    // Kept for the post-edit gate: replacing a file wholesale is the likeliest way to drop
    // an export four other files import, and the gate can only see that if it sees both.
    let before = null;
    if ((await ctx.ws.stat(resolved.abs))?.isFile()) {
      try { before = await ctx.ws.readFile(resolved.abs); } catch { before = null; }
    }
    const written = await ctx.ws.writeFile(resolved.abs, args.content);
    const note = await afterWriteNote(resolved.rel, args.content, { ctx, abs: resolved.abs, before });
    return {
      ok: true,
      summary: `wrote ${countLines(args.content)} lines`,
      output: `Wrote ${resolved.rel} (${written.bytes} bytes, ${countLines(args.content)} lines).${note}`,
      data: { bytes: written.bytes, backup: written.backup },
    };
  },
};

export const editFile = {
  name: "edit_file",
  title: "Edit",
  group: "files",
  risk: "write",
  description: "Replace an exact string in a file. old_string must match the file byte for byte, including indentation, and must be unique unless replace_all is true. new_string must be the real replacement code in full, never a comment standing in for code you left out. Read the file first. Requires user approval.",
  parameters: {
    type: "object",
    required: ["path", "old_string", "new_string"],
    properties: {
      path: { type: "string", description: "File to edit" },
      old_string: { type: "string", description: "Exact text to replace, with enough surrounding context to be unique" },
      new_string: { type: "string", description: "Replacement text" },
      replace_all: { type: "boolean", description: "Replace every occurrence instead of requiring a unique match" },
      allow_incomplete: { type: "boolean", description: "Only for replacements that genuinely contain an ellipsis or a placeholder comment on purpose" },
    },
  },
  summarize: (args) => String(args?.path ?? ""),
  async preview(args, ctx) {
    const plan = await buildEdit(args, ctx);
    return plan.ok ? previewDiff(plan.before, plan.after, plan.rel) : null;
  },
  async run(args, ctx) {
    const plan = await buildEdit(args, ctx);
    if (!plan.ok) return fail(plan.error);
    const gap = guardPlaceholders(plan.rel, args?.new_string, args, ctx);
    if (gap) return gap;
    const decision = await ctx.approve({
      kind: "write",
      key: "write",
      title: `Edit ${plan.rel}`,
      detail: previewDiff(plan.before, plan.after, plan.rel),
      hunks: diffLines(plan.before, plan.after),
    });
    if (decision === "deny") return fail("The user denied this edit.");
    const chosen = resolvePartial(plan.before, plan.after, decision);
    if (chosen.content === plan.before) return fail("The user reviewed the change and rejected every part of it, so nothing was written.");
    await ctx.ws.writeFile(plan.abs, chosen.content);
    const stats = diffStats(diffLines(plan.before, chosen.content));
    const note = await afterWriteNote(plan.rel, chosen.content, { ctx, abs: plan.abs, before: plan.before });
    const partial = chosen.partial && chosen.partial.rejected > 0
      ? ` The user accepted ${chosen.partial.accepted} of ${chosen.partial.total} changes and rejected the other ${chosen.partial.rejected}; only the accepted changes were written.`
      : "";
    return {
      ok: true,
      summary: `+${stats.added} -${stats.removed}`,
      output: `Edited ${plan.rel}: +${stats.added} -${stats.removed} lines.${partial}${note}`,
      data: { replacements: plan.replacements, ...stats },
    };
  },
};

// When the user reviews a change hunk by hunk, ctx.approve returns which change
// blocks they accepted; rebuild the file from just those. A plain "once"/"always"
// approval (a string, or an object with no selection) writes the whole change.
export function resolvePartial(before, after, decision) {
  if (!decision || typeof decision !== "object" || !decision.accepted) {
    return { content: after, partial: null };
  }
  const diff = diffLines(before, after);
  const total = changeBlocks(diff, 0).length;
  const accepted = decision.accepted instanceof Set ? decision.accepted : new Set(decision.accepted || []);
  const content = applyBlocks(diff, accepted);
  return { content, partial: { accepted: accepted.size, total, rejected: total - accepted.size } };
}

async function buildEdit(args, ctx) {
  const resolved = ctx.ws.resolve(args?.path);
  if (!resolved.ok) return { ok: false, error: resolved.error };
  const stat = await ctx.ws.stat(resolved.abs);
  if (!stat?.isFile()) {
    const suggestion = await suggestSimilarFile(ctx.ws, args?.path);
    const hint = suggestion ? ` Did you mean "${suggestion}"?` : " Use write_file to create it.";
    return { ok: false, error: `File not found: ${resolved.rel}.${hint}` };
  }
  const before = await ctx.ws.readFile(resolved.abs);
  const oldString = String(args?.old_string ?? "");
  const newString = String(args?.new_string ?? "");
  if (!oldString) return { ok: false, error: "old_string is required and cannot be empty." };
  if (oldString === newString) return { ok: false, error: "old_string and new_string are identical; nothing to do." };
  let occurrences = before.split(oldString).length - 1;
  let targetToReplace = oldString;
  if (!occurrences) {
    const fuzzy = fuzzyFindMatch(before, oldString);
    if (fuzzy && fuzzy.unique && fuzzy.confidence >= 0.82) {
      targetToReplace = fuzzy.matchedText;
      occurrences = 1;
    } else {
      const hint = nearMiss(before, oldString);
      return {
        ok: false,
        error: `old_string was not found in ${resolved.rel}. Whitespace and indentation must match exactly.${hint}`,
      };
    }
  }
  if (occurrences > 1 && args?.replace_all !== true) {
    return {
      ok: false,
      error: `old_string appears ${occurrences} times in ${resolved.rel}. Add more surrounding context to make it unique, or pass replace_all: true.`,
    };
  }
  const after = args?.replace_all === true
    ? before.split(targetToReplace).join(newString)
    : before.replace(targetToReplace, newString);
  return { ok: true, abs: resolved.abs, rel: resolved.rel, before, after, replacements: args?.replace_all === true ? occurrences : 1 };
}

function nearMiss(content, needle) {
  const target = needle.trim().replace(/\s+/g, " ").slice(0, 120);
  if (!target) return "";
  const lines = content.replace(/\r\n?/g, "\n").split("\n");
  const index = lines.findIndex((line) => line.trim().replace(/\s+/g, " ").includes(target.slice(0, 40)));
  return index >= 0 ? ` A similar line exists at line ${index + 1}; re-read the file and copy it exactly.` : "";
}

export const listDir = {
  name: "list_dir",
  title: "List",
  group: "files",
  risk: "safe",
  description: "List the entries of a folder inside an attached folder. Use it to explore project structure.",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "Folder path (default the attached folder root)" },
      depth: { type: "integer", description: "How many levels to expand, 1 to 3 (default 1)" },
    },
  },
  summarize: (args) => String(args?.path || "."),
  async preview() { return null; },
  async run(args, ctx) {
    const resolved = ctx.ws.resolve(args?.path || ".");
    if (!resolved.ok) return fail(resolved.error);
    const stat = await ctx.ws.stat(resolved.abs);
    if (!stat?.isDirectory()) return fail(`${resolved.rel} is not a folder.`);
    const depth = Math.max(1, Math.min(3, Number(args?.depth) || 1));
    const lines = [];
    let count = 0;
    const walk = async (dir, indent, level) => {
      if (level > depth || count >= 400) return;
      const entries = await ctx.ws.listDir(dir);
      for (const entry of entries) {
        if (count >= 400) return;
        if (ctx.ws.isIgnored(entry.name) || entry.name.startsWith(".")) continue;
        count += 1;
        lines.push(`${indent}${entry.isDir ? `${entry.name}/` : `${entry.name}  ${entry.size}B`}`);
        if (entry.isDir) await walk(entry.abs, `${indent}  `, level + 1);
      }
    };
    await walk(resolved.abs, "", 1);
    if (count >= 400) lines.push("… listing capped at 400 entries");
    return { ok: true, summary: `${count} entries`, output: `${resolved.rel}/\n${lines.join("\n") || "(empty)"}` };
  },
};

export function globToRegExp(pattern) {
  let source = "";
  const raw = String(pattern ?? "").replace(/\\/g, "/");
  for (let index = 0; index < raw.length; index += 1) {
    const char = raw[index];
    if (char === "*") {
      if (raw[index + 1] === "*") {
        index += 1;
        if (raw[index + 1] === "/") { index += 1; source += "(?:.*/)?"; }
        else source += ".*";
      } else source += "[^/]*";
    } else if (char === "?") source += "[^/]";
    else if (char === "{") source += "(?:";
    else if (char === "}") source += ")";
    else if (char === ",") source += "|";
    else if (char === "[") {
      const end = raw.indexOf("]", index);
      if (end === -1) source += "\\[";
      else { source += raw.slice(index, end + 1); index = end; }
    } else source += char.replace(/[.+^${}()|\\\]]/g, "\\$&");
  }
  return new RegExp(`^${source}$`, process.platform === "win32" ? "i" : "");
}

export const globTool = {
  name: "glob",
  title: "Glob",
  group: "files",
  risk: "safe",
  description: "Find files by glob pattern (supports *, ?, **, {a,b}). Results are sorted with the most recently modified first.",
  parameters: {
    type: "object",
    required: ["pattern"],
    properties: {
      pattern: { type: "string", description: "Glob pattern, for example src/**/*.js" },
      path: { type: "string", description: "Folder to search in (default the attached folder root)" },
    },
  },
  summarize: (args) => String(args?.pattern ?? ""),
  async preview() { return null; },
  async run(args, ctx) {
    const pattern = String(args?.pattern ?? "").trim();
    if (!pattern) return fail("pattern is required.");
    let root;
    if (args?.path) {
      const resolved = ctx.ws.resolve(args.path);
      if (!resolved.ok) return fail(resolved.error);
      root = resolved.abs;
    }
    let matcher;
    try { matcher = globToRegExp(pattern); } catch (error) { return fail(`Invalid pattern: ${error.message}`); }
    const found = [];
    for await (const file of ctx.ws.walk({ root, maxFiles: 20000 })) {
      const relative = file.rel;
      if (matcher.test(relative) || matcher.test(path.basename(relative))) {
        const stat = await ctx.ws.stat(file.abs);
        found.push({ rel: ctx.ws.display(file.abs), mtime: stat?.mtimeMs || 0 });
      }
      if (found.length >= 300) break;
    }
    found.sort((a, b) => b.mtime - a.mtime);
    return {
      ok: true,
      summary: `${found.length} matches`,
      output: found.length ? found.map((item) => item.rel).join("\n") : `No files match ${pattern}.`,
      data: { count: found.length },
    };
  },
};

export const grepTool = {
  name: "grep",
  title: "Grep",
  group: "files",
  risk: "safe",
  description: "Search file contents with a JavaScript regular expression. Use this to locate code before reading whole files.",
  parameters: {
    type: "object",
    required: ["pattern"],
    properties: {
      pattern: { type: "string", description: "Regular expression" },
      path: { type: "string", description: "Folder or file to search (default all attached folders)" },
      glob: { type: "string", description: "Only search files matching this glob, for example *.js" },
      case_insensitive: { type: "boolean", description: "Ignore case" },
      context: { type: "integer", description: "Lines of context around each match, 0 to 5" },
      max_matches: { type: "integer", description: "Stop after this many matches (default 100)" },
    },
  },
  summarize: (args) => String(args?.pattern ?? ""),
  async preview() { return null; },
  async run(args, ctx) {
    const source = String(args?.pattern ?? "");
    if (!source) return fail("pattern is required.");
    let regex;
    try { regex = new RegExp(source, args?.case_insensitive ? "i" : ""); } catch (error) { return fail(`Invalid regular expression: ${error.message}`); }
    let root;
    let singleFile = null;
    if (args?.path) {
      const resolved = ctx.ws.resolve(args.path);
      if (!resolved.ok) return fail(resolved.error);
      const stat = await ctx.ws.stat(resolved.abs);
      if (stat?.isFile()) singleFile = resolved.abs; else root = resolved.abs;
    }
    const fileMatcher = args?.glob ? globToRegExp(args.glob) : null;
    const context = Math.max(0, Math.min(5, Number(args?.context) || 0));
    const cap = Math.max(1, Math.min(500, Number(args?.max_matches) || 100));
    const results = [];
    let matches = 0;
    const scan = async (abs, rel) => {
      if (matches >= cap) return;
      const stat = await ctx.ws.stat(abs);
      if (!stat?.isFile() || stat.size > 2_000_000) return;
      if (ctx.ws.isBinaryName?.(abs)) return;
      let content;
      try { content = await ctx.ws.readFile(abs); } catch { return; }
      if (content.includes("\u0000")) return;
      const lines = content.replace(/\r\n?/g, "\n").split("\n");
      const local = [];
      lines.forEach((line, index) => {
        if (matches >= cap || !regex.test(line)) return;
        matches += 1;
        for (let offset = -context; offset <= context; offset += 1) {
          const target = index + offset;
          if (target < 0 || target >= lines.length) continue;
          const marker = offset === 0 ? ":" : "-";
          local.push(`${rel}:${target + 1}${marker} ${lines[target].trim().slice(0, 400)}`);
        }
      });
      if (local.length) results.push([...new Set(local)].join("\n"));
    };
    if (singleFile) await scan(singleFile, ctx.ws.display(singleFile));
    else {
      for await (const file of ctx.ws.walk({ root, maxFiles: 20000, filter: (rel) => !fileMatcher || fileMatcher.test(rel) || fileMatcher.test(path.basename(rel)) })) {
        await scan(file.abs, ctx.ws.display(file.abs));
        if (matches >= cap) break;
      }
    }
    const output = results.length
      ? `${results.join("\n")}${matches >= cap ? `\n[capped at ${cap} matches]` : ""}`
      : `No matches for /${source}/.`;
    return { ok: true, summary: `${matches} matches in ${results.length} files`, output, data: { matches } };
  },
};

export const fileTools = [readFile, writeFile, editFile, listDir, globTool, grepTool];
export default fileTools;
