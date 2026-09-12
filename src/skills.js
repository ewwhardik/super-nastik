// Skills: a folder holding a SKILL.md that tells the agent how this project wants a
// particular job done. A skill is guidance the project has written down once, so the
// user does not have to repeat it, and the agent does not have to guess.
import fs from "node:fs/promises";
import path from "node:path";
import { globalDirOf, projectDirOf, STATE_DIR_NAME, terms } from "./memory.js";

export const SKILL_FILE = "SKILL.md";
export const SKILLS_DIR_NAME = "skills";
export const FRONTMATTER_KEYS = ["name", "description", "when", "tools", "model"];
// A skill name becomes a folder name, so it is held to what is safe on every platform.
export const SAFE_NAME = /^[a-z0-9][a-z0-9._-]{0,47}$/;

const toPosix = (value) => String(value).split(path.sep).join("/");
const collapse = (value) => String(value ?? "").replace(/\s+/g, " ").trim();

export function skillsDirsFor({ workspace, config } = {}) {
  const dirs = [{ scope: "global", dir: path.join(globalDirOf(config), SKILLS_DIR_NAME) }];
  const roots = workspace?.roots?.length ? workspace.roots : [];
  const projectDir = projectDirOf(workspace, config);
  dirs.push({ scope: "project", dir: path.join(projectDir, SKILLS_DIR_NAME) });
  for (const root of roots) {
    const candidate = path.join(root, STATE_DIR_NAME, SKILLS_DIR_NAME);
    if (!dirs.some((entry) => path.resolve(entry.dir) === path.resolve(candidate))) {
      dirs.push({ scope: "project", dir: candidate });
    }
  }
  return dirs;
}

// The frontmatter is four or five plain "key: value" lines between two --- fences.
// A block that never closes, or a file with no fence at all, is not an error: the whole
// file becomes the body and the caller falls back to the folder name.
export function parseFrontmatter(text) {
  const raw = String(text ?? "").replace(/\r\n?/g, "\n");
  const lines = raw.split("\n");
  let start = 0;
  while (start < lines.length && !lines[start].trim()) start += 1;
  if (lines[start]?.trim() !== "---") {
    return { ok: false, data: {}, body: raw.trim(), error: "The file does not start with a --- frontmatter block." };
  }
  let end = -1;
  for (let index = start + 1; index < lines.length; index += 1) {
    if (lines[index].trim() === "---") { end = index; break; }
  }
  if (end === -1) {
    return { ok: false, data: {}, body: raw.trim(), error: "The frontmatter block was opened but never closed." };
  }
  return readPairs(lines, start, end, raw);
}

function readPairs(lines, start, end, raw) {
  const data = {};
  const unknown = [];
  for (const line of lines.slice(start + 1, end)) {
    const body = line.trim();
    if (!body || body.startsWith("#")) continue;
    const split = body.indexOf(":");
    if (split <= 0) { unknown.push(body); continue; }
    const key = body.slice(0, split).trim().toLowerCase();
    const value = stripQuotes(body.slice(split + 1).trim());
    if (!key) continue;
    data[key] = value;
  }
  return { ok: true, data, body: lines.slice(end + 1).join("\n").trim(), error: unknown.length ? `Ignored ${unknown.length} line(s) without a key.` : "", raw };
}

function stripQuotes(value) {
  const body = String(value ?? "").trim();
  if (body.length >= 2 && ((body.startsWith('"') && body.endsWith('"')) || (body.startsWith("'") && body.endsWith("'")))) {
    return body.slice(1, -1);
  }
  return body;
}

export function parseToolList(value) {
  return String(value ?? "").split(",").map((item) => item.trim()).filter(Boolean);
}

// One skill, as read from disk. A missing field is filled in rather than fatal: a skill
// with instructions and no description is still more use than no skill at all.
export function skillFromFile({ name, dir, file, scope, text }) {
  const parsed = parseFrontmatter(text);
  const data = parsed.data || {};
  return {
    name: (collapse(data.name) || name).toLowerCase(),
    description: collapse(data.description) || `The ${name} playbook for this project.`,
    when: collapse(data.when) || collapse(data.description) || `Working on ${name}.`,
    tools: parseToolList(data.tools),
    model: collapse(data.model) || "",
    scope,
    dir,
    file,
    body: parsed.body || "",
    frontmatterOk: parsed.ok,
    problem: parsed.ok ? parsed.error || "" : parsed.error,
  };
}

// Global skills are the user's own library; a project skill of the same name is more
// specific and therefore wins, exactly like the memory layers.
export async function loadSkills({ workspace, config } = {}) {
  const byName = new Map();
  for (const { scope, dir } of skillsDirsFor({ workspace, config })) {
    let entries = [];
    try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const skillDir = path.join(dir, entry.name);
      const file = path.join(skillDir, SKILL_FILE);
      let text;
      try { text = await fs.readFile(file, "utf8"); } catch { continue; }
      const skill = skillFromFile({ name: entry.name.toLowerCase(), dir: skillDir, file, scope, text });
      const existing = byName.get(skill.name);
      if (existing && existing.scope === "project" && scope === "global") continue;
      byName.set(skill.name, skill);
    }
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

// Ranking is deliberately dull: count the words the request and the skill share, weigh
// a hit in the name above a hit in "when" above a hit in the description, and hand back
// the words that matched so the choice can be explained in one line.
export const FIELD_WEIGHTS = { name: 3, when: 2, description: 1 };

export function matchSkills(text, skills = [], { limit = 5, minScore = 1 } = {}) {
  const words = terms(text);
  if (!words.length) return [];
  const matches = [];
  for (const skill of skills) {
    const fields = {
      name: skill.name.replace(/[-_]+/g, " "),
      when: skill.when || "",
      description: skill.description || "",
    };
    let score = 0;
    const matched = [];
    const where = {};
    for (const word of words) {
      let best = 0;
      let bestField = "";
      for (const [field, weight] of Object.entries(FIELD_WEIGHTS)) {
        if (fields[field].toLowerCase().includes(word) && weight > best) { best = weight; bestField = field; }
      }
      if (!best) continue;
      score += best;
      matched.push(word);
      where[word] = bestField;
    }
    if (score < minScore) continue;
    matches.push({ skill, name: skill.name, score, matched, where, why: explainMatch(skill.name, matched, where) });
  }
  matches.sort((a, b) => b.score - a.score || b.matched.length - a.matched.length || a.name.localeCompare(b.name));
  return matches.slice(0, Math.max(1, Number(limit) || 5));
}

export function explainMatch(name, matched, where) {
  if (!matched.length) return `${name} did not match anything in the request.`;
  const parts = matched.map((word) => `"${word}" in its ${where[word]}`);
  return `${name} matched ${parts.join(", ")}.`;
}

// What the model is handed. The header says where the instructions came from, because a
// model that cannot tell project guidance from a user request will follow the wrong one.
export function renderSkill(skill) {
  if (!skill) return "";
  const head = [
    `Skill: ${skill.name} (${skill.scope === "global" ? "your global library" : "this project"})`,
    `Use it when: ${skill.when}`,
    skill.tools.length ? `Tools it expects: ${skill.tools.join(", ")}` : "",
    skill.model ? `Preferred model: ${skill.model}` : "",
    `Source: ${toPosix(skill.file)}`,
  ].filter(Boolean).join("\n");
  const body = skill.body?.trim() || "This skill has a description but no instructions yet.";
  return `${head}\n\nInstructions:\n${body}`;
}

// A list short enough to sit in a system prompt on every turn: one line each, so the
// model knows a playbook exists and can ask for it by name.
export function skillsSummaryForPrompt(skills = [], { limit = 12, width = 120 } = {}) {
  if (!skills.length) return "";
  const shown = skills.slice(0, Math.max(1, Number(limit) || 12));
  const lines = shown.map((skill) => {
    const line = `- ${skill.name}: ${skill.when}`;
    return line.length > width ? `${line.slice(0, width - 1)}…` : line;
  });
  if (skills.length > shown.length) lines.push(`- … and ${skills.length - shown.length} more; call list_skills to see them.`);
  return lines.join("\n");
}

export function checkSkillName(name) {
  const wanted = String(name ?? "").trim().toLowerCase();
  if (!wanted) return { ok: false, error: "A skill needs a name." };
  if (wanted !== path.basename(wanted) || wanted.includes("/") || wanted.includes("\\")) {
    return { ok: false, error: `"${name}" is not a safe skill name: a name cannot contain a path.` };
  }
  if (wanted === "." || wanted === "..") return { ok: false, error: `"${name}" is not a safe skill name.` };
  if (!SAFE_NAME.test(wanted)) {
    return { ok: false, error: `"${name}" is not a safe skill name. Use lower-case letters, digits, dots, dashes or underscores, starting with a letter or digit, up to 48 characters.` };
  }
  return { ok: true, name: wanted };
}

export function renderSkillFile({ name, description, when, body, tools, model }) {
  const front = [
    "---",
    `name: ${name}`,
    `description: ${collapse(description) || `The ${name} playbook for this project.`}`,
    `when: ${collapse(when) || `Working on ${name}.`}`,
    tools?.length ? `tools: ${tools.join(", ")}` : "",
    model ? `model: ${model}` : "",
    "---",
  ].filter(Boolean).join("\n");
  const instructions = String(body ?? "").trim() || "Write the steps of this playbook here.";
  return `${front}\n\n${instructions}\n`;
}

// Create a skill folder. The scope decides whether it belongs to this project or to the
// user's library; an existing skill is never overwritten silently.
export async function writeSkill({ name, description, when, body, tools, model } = {}, { workspace, config, scope = "project", overwrite = false } = {}) {
  const checked = checkSkillName(name);
  if (!checked.ok) return checked;
  const base = scope === "global"
    ? path.join(globalDirOf(config), SKILLS_DIR_NAME)
    : path.join(projectDirOf(workspace, config), SKILLS_DIR_NAME);
  const dir = path.join(base, checked.name);
  const file = path.join(dir, SKILL_FILE);
  const exists = await fs.stat(file).then(() => true).catch(() => false);
  if (exists && !overwrite) {
    return { ok: false, error: `A skill called ${checked.name} already exists at ${toPosix(file)}. Pass overwrite to replace it.`, dir, file };
  }
  const text = renderSkillFile({ name: checked.name, description, when, body, tools, model });
  await fs.mkdir(dir, { recursive: true });
  if (workspace?.contains?.(file)) await workspace.writeFile(file, text);
  else await fs.writeFile(file, text, "utf8");
  return { ok: true, name: checked.name, scope, dir, file, rel: toPosix(path.relative(base, file)), path: file };
}

export function findSkill(skills = [], name) {
  const wanted = String(name ?? "").trim().toLowerCase();
  if (!wanted) return null;
  return skills.find((skill) => skill.name === wanted)
    || skills.find((skill) => skill.name.replace(/[-_]+/g, "") === wanted.replace(/[-_]+/g, ""))
    || null;
}

export default {
  loadSkills, matchSkills, renderSkill, skillsSummaryForPrompt, writeSkill, findSkill,
  parseFrontmatter, parseToolList, skillFromFile, skillsDirsFor, checkSkillName, renderSkillFile,
  explainMatch, SKILL_FILE, SKILLS_DIR_NAME, SAFE_NAME, FIELD_WEIGHTS, FRONTMATTER_KEYS,
};
