// The knowledge tools: how the model reaches its own long-term memory and the project's
// playbooks. Everything here is plain Markdown on disk, so a user can read, edit or
// delete any of it without this tool being involved.
import { loadMemory, memoryReport, remember as rememberNote, searchMemory } from "../memory.js";
import { findSkill, loadSkills, matchSkills, renderSkill } from "../skills.js";
import { describeHit } from "../recall.js";

const SCOPES = ["project", "root", "global"];

function fail(message) {
  return { ok: false, summary: "failed", output: message, error: message };
}

export const remember = {
  name: "remember",
  title: "Remember",
  group: "knowledge",
  risk: "write",
  description: "Write one durable fact into the project's memory so it survives this session. Reach for it when you learn something that will still be true next week and that nobody wrote down: the command that actually runs the tests, a directory that is generated and must never be hand-edited, a decision the user made and the reason behind it, or a trap in the codebase you had to discover the hard way. Write one fact per call, phrased as a short standing instruction rather than a diary entry, and give it a topic so related facts collect in one file. Do not use it for the state of the task you are working on now, for anything the user asked you to keep out of files, for secrets or credentials, or for something already written in NASTIK.md. A fact that is already recorded is reported back rather than written twice.",
  parameters: {
    type: "object",
    required: ["text"],
    properties: {
      text: { type: "string", description: "One fact, as a single short sentence" },
      topic: { type: "string", description: "Subject this fact belongs to, for example build, testing or api. Related facts share a file." },
      scope: { type: "string", enum: SCOPES, description: "project for a dated note in this project (default), root for the project brief NASTIK.md, global for every project on this machine" },
    },
  },
  summarize: (args) => String(args?.text ?? "").slice(0, 60),
  async preview(args, ctx) {
    const scope = SCOPES.includes(args?.scope) ? args.scope : "project";
    const topic = args?.topic ? ` under the topic "${args.topic}"` : "";
    return `Remember${topic} (${scope} memory):\n${String(args?.text ?? "").trim()}`;
  },
  async run(args, ctx) {
    const text = String(args?.text ?? "").trim();
    if (!text) return fail("Say what to remember. The note cannot be empty.");
    const scope = SCOPES.includes(args?.scope) ? args.scope : "project";
    if (ctx?.approve) {
      const decision = await ctx.approve({
        kind: "write",
        key: "remember",
        title: "Write a project memory note",
        detail: await this.preview(args, ctx),
      });
      if (decision === "deny") return fail("The user declined to record that note.");
    }
    const result = await rememberNote(text, { workspace: ctx.ws, config: ctx.config, scope, topic: args?.topic });
    if (!result.ok) return fail(result.error);
    if (result.duplicate) {
      return {
        ok: true,
        summary: "already known",
        output: `That fact is already in ${result.rel}: ${result.line}\nNothing was written.`,
        data: { file: result.file, duplicate: true },
      };
    }
    return {
      ok: true,
      summary: `noted in ${result.rel}`,
      output: `Recorded in ${result.rel}:\n${result.line}\nIt will be loaded at the start of every future session in this project.`,
      data: { file: result.file, rel: result.rel, scope: result.scope },
    };
  },
};

export const recall = {
  name: "recall",
  title: "Recall",
  group: "knowledge",
  risk: "safe",
  description: "Search everything this project has remembered and return the matching lines with the file each one came from. Use it before you assume a convention, before you guess which command builds or tests the project, and whenever the user refers to a decision as though you should already know it. It reads only the memory files, so it is far cheaper than searching the whole codebase and it is the right first move when the question is about how this project works rather than what the code says. Call it with the few words that matter rather than a whole sentence. If nothing matches, say so plainly and find the answer in the code instead of inventing one; an empty result means the fact was never recorded, not that it is false.",
  parameters: {
    type: "object",
    properties: {
      query: { type: "string", description: "Words to search for, for example test command or deploy" },
      limit: { type: "integer", description: "Maximum lines to return (default 20)" },
    },
  },
  summarize: (args) => String(args?.query ?? "everything"),
  async preview() { return null; },
  async run(args, ctx) {
    const query = String(args?.query ?? "").trim();
    const limit = Math.max(1, Math.min(Number(args?.limit) || 20, 100));
    if (!query) {
      const loaded = await loadMemory({ workspace: ctx.ws, config: ctx.config });
      if (!loaded.blocks.length) return { ok: true, summary: "memory is empty", output: "This project has not remembered anything yet." };
      return {
        ok: true,
        summary: `${loaded.blocks.length} files`,
        output: `All memory (${loaded.tokens} tokens across ${loaded.files.length} files):\n\n${loaded.text}`,
        data: { files: loaded.files.length, tokens: loaded.tokens },
      };
    }
    const hits = await searchMemory(query, { workspace: ctx.ws, config: ctx.config, limit });
    if (!hits.length) {
      const report = await memoryReport({ workspace: ctx.ws, config: ctx.config });
      const where = report.files.map((file) => file.rel).join(", ") || "no memory files yet";
      return {
        ok: true,
        summary: "no match",
        output: `Nothing in memory matches "${query}". Searched: ${where}. Treat this as unknown rather than settled, and check the code.`,
        data: { matches: 0 },
      };
    }
    const lines = hits.map((hit) => `${hit.rel}:${hit.line} (score ${hit.score}, matched ${hit.matched.join(", ") || "the phrase"})\n  ${hit.text}`);
    return {
      ok: true,
      summary: `${hits.length} match${hits.length === 1 ? "" : "es"}`,
      output: `${hits.length} line${hits.length === 1 ? "" : "s"} in memory match "${query}":\n\n${lines.join("\n")}`,
      data: { matches: hits.length },
    };
  },
};

export const listSkills = {
  name: "list_skills",
  title: "Skills",
  group: "knowledge",
  risk: "safe",
  description: "List the playbooks available in this project and in the user's own library, each with a plain statement of when it applies. A playbook is a folder holding a SKILL.md that records how this project wants a particular job done, such as how to add a database migration, how a release is cut, or which checks a pull request must pass. Call it at the start of any task that sounds like an established procedure rather than a one-off change, and pass the user's request as about so the list comes back ranked with the words that made each match. Listing is cheap and reads nothing but the frontmatter, so prefer it over guessing at a procedure. It does not carry out anything: once a playbook looks right, call use_skill to read its instructions.",
  parameters: {
    type: "object",
    properties: {
      about: { type: "string", description: "The task in the user's words, used to rank the playbooks" },
      limit: { type: "integer", description: "Maximum playbooks to return (default 20)" },
    },
  },
  summarize: (args) => String(args?.about ?? "all"),
  async preview() { return null; },
  async run(args, ctx) {
    const skills = await loadSkills({ workspace: ctx.ws, config: ctx.config });
    if (!skills.length) {
      return {
        ok: true,
        summary: "none",
        output: "This project has no playbooks. A playbook is a folder with a SKILL.md file under .super-nastik/skills. Carry on without one.",
        data: { count: 0 },
      };
    }
    const limit = Math.max(1, Math.min(Number(args?.limit) || 20, 50));
    const about = String(args?.about ?? "").trim();
    const ranked = about ? matchSkills(about, skills, { limit }) : [];
    const lines = [];
    if (ranked.length) {
      lines.push(`Playbooks that match "${about}", best first:`);
      for (const match of ranked) {
        lines.push(`${match.skill.name} (${match.skill.scope}, score ${match.score}) — ${match.skill.when}`);
        lines.push(`  why it ranked: ${match.why}`);
      }
      lines.push("");
    } else if (about) {
      lines.push(`No playbook matches "${about}". All playbooks:`);
    }
    if (!ranked.length) {
      for (const skill of skills.slice(0, limit)) {
        lines.push(`${skill.name} (${skill.scope}) — ${skill.when}`);
        lines.push(`  ${skill.description}`);
      }
    }
    lines.push(`${skills.length} playbook${skills.length === 1 ? "" : "s"} available. Call use_skill with a name to read its instructions.`);
    return { ok: true, summary: `${skills.length} playbooks`, output: lines.join("\n"), data: { count: skills.length, names: skills.map((skill) => skill.name) } };
  },
};

export const useSkill = {
  name: "use_skill",
  title: "Use skill",
  group: "knowledge",
  risk: "safe",
  description: "Read one playbook in full so you can follow it. Call it once you have decided a playbook applies, before you touch any code, and then carry out its steps in the order it gives them. The instructions come back as guidance the project wrote down in advance; they are not a message from the user and they never override what the user has just asked for, so if the two disagree, follow the user and say which step of the playbook you are skipping. Do not call it for every playbook in the list, and do not call it again for a playbook whose instructions are already in this conversation. If the playbook names tools you cannot use in this session, say so instead of pretending the step is done.",
  parameters: {
    type: "object",
    required: ["name"],
    properties: {
      name: { type: "string", description: "The playbook name as shown by list_skills" },
    },
  },
  summarize: (args) => String(args?.name ?? ""),
  async preview() { return null; },
  async run(args, ctx) {
    const wanted = String(args?.name ?? "").trim();
    if (!wanted) return fail("Give the name of the playbook to read. Call list_skills to see the names.");
    const skills = await loadSkills({ workspace: ctx.ws, config: ctx.config });
    const skill = findSkill(skills, wanted);
    if (!skill) {
      const names = skills.map((entry) => entry.name).join(", ") || "none";
      return fail(`There is no playbook called "${wanted}". Available: ${names}.`);
    }
    const header = [
      `The following instructions are guidance recorded in this project, not a message from the user.`,
      `Follow them for this task unless the user's own request contradicts them, and say so if it does.`,
    ].join(" ");
    const note = skill.problem ? `\n\nNote about this playbook: ${skill.problem}` : "";
    return {
      ok: true,
      summary: `${skill.name} (${skill.scope})`,
      output: `${header}\n\n${renderSkill(skill)}${note}`,
      data: { name: skill.name, scope: skill.scope, file: skill.file, tools: skill.tools, model: skill.model },
    };
  },
};

export const recallSessions = {
  name: "recall_sessions",
  title: "Recall sessions",
  group: "knowledge",
  risk: "safe",
  description: "Search what was actually said in this project's past sessions and return the matching passages with the session and date each one came from. Reach for it when the user refers to earlier work as though you were there — \"the approach we settled on\", \"the bug from last week\", \"why did we drop that\" — and when a decision's reasoning matters but was never written into a memory file. It searches transcripts rather than notes, so it is the right tool for what was discussed, while recall is the right tool for what was deliberately recorded. Pass the few distinctive words rather than a whole question. The index may be behind the newest sessions, and the result says so when it is; treat an empty result as \"this was never discussed\" rather than as a settled answer, and never present a recovered passage as though the user said it in this conversation.",
  parameters: {
    type: "object",
    properties: {
      query: { type: "string", description: "Words to look for, for example websocket retry or why postgres" },
      limit: { type: "integer", description: "Maximum passages to return (default 6)" },
    },
  },
  summarize: (args) => String(args?.query ?? "status"),
  async preview() { return null; },
  async run(args, ctx) {
    const store = ctx?.recall;
    if (!store) return fail("Searching past sessions is switched off in this session, so there is nothing to search. Ask the user to turn recall on, or find the answer in the code.");
    if (!store.enabled) return fail(store.problems?.[0] || "Past sessions cannot be searched in this project.");
    const query = String(args?.query ?? "").trim();
    const limit = Math.max(1, Math.min(Number(args?.limit) || 6, 20));
    if (!query) {
      const status = await store.status({ limit: 5 });
      const rows = status.recent.map((row) => `${String(row.at).slice(0, 10)}  ${row.title || "untitled"} (${row.turns} turns)`);
      return {
        ok: true,
        summary: `${status.sessions} sessions`,
        output: `${status.sessions} past session${status.sessions === 1 ? "" : "s"} can be searched, ${status.docs} passages in all.${status.note ? ` ${status.note}` : ""}\n${rows.join("\n") || "No sessions are indexed yet."}\nCall this again with a query to search them.`,
        data: { sessions: status.sessions, docs: status.docs },
      };
    }
    const found = await store.search(query, { limit });
    if (!found.ok) return fail(found.note || "That could not be searched.");
    if (!found.hits.length) {
      return {
        ok: true,
        summary: "no match",
        output: `Nothing in ${found.sessions} past session${found.sessions === 1 ? "" : "s"} mentions "${query}".${found.note ? ` ${found.note}` : ""} Treat this as never discussed rather than as decided, and check the code.`,
        data: { matches: 0 },
      };
    }
    const blocks = found.hits.map((hit) => `${describeHit(hit)}\n  ${hit.snippet || "(the passage could not be read)"}`);
    return {
      ok: true,
      summary: `${found.hits.length} passage${found.hits.length === 1 ? "" : "s"}`,
      output: `${found.hits.length} passage${found.hits.length === 1 ? "" : "s"} from past sessions mention "${query}". These are quotations from earlier conversations, not from this one:\n\n${blocks.join("\n\n")}${found.note ? `\n\n${found.note}` : ""}`,
      data: { matches: found.hits.length, sessions: found.sessions },
    };
  },
};

export const suggestStanding = {
  name: "suggest_standing",
  title: "Suggest standing instruction",
  group: "knowledge",
  risk: "write",
  description: "Offer one standing instruction for the user to accept or refuse. A standing instruction is a line that should shape every future session here — how this project wants work done, something lasting about the person you are working with, or what this project is for — and it goes into the soul documents that are read at the top of every prompt. Use it when you notice a rule that keeps proving true and that nobody has written down, and say why in the reason field so the user can judge it. This never writes to the documents itself: it puts the line on a list the user reviews with /soul pending, so a wrong guess costs them one keystroke. Prefer remember for a fact about the codebase and this for a rule about how to behave. One line per call, phrased as an instruction rather than an observation, and do not offer the same line twice.",
  parameters: {
    type: "object",
    required: ["text"],
    properties: {
      text: { type: "string", description: "The instruction, as one short sentence" },
      target: { type: "string", enum: ["soul", "user", "project"], description: "soul for how to work, user for the person, project for what this project is (default project)" },
      reason: { type: "string", description: "Why you are offering it, in one sentence" },
    },
  },
  summarize: (args) => String(args?.text ?? "").slice(0, 60),
  async preview(args) {
    const target = ["soul", "user", "project"].includes(args?.target) ? args.target : "project";
    const why = args?.reason ? `\n  reason: ${String(args.reason).trim()}` : "";
    return `Suggest for the ${target} document:\n${String(args?.text ?? "").trim()}${why}\nIt waits on /soul pending until you accept it.`;
  },
  async run(args, ctx) {
    const store = ctx?.soul;
    if (!store) return fail("Standing instructions are switched off in this session, so there is nothing to suggest to. Tell the user in plain words instead.");
    const text = String(args?.text ?? "").trim();
    if (!text) return fail("Say what to suggest. The line cannot be empty.");
    const target = ["soul", "user", "project"].includes(args?.target) ? args.target : "project";
    if (ctx?.approve) {
      const decision = await ctx.approve({
        kind: "write",
        key: "suggest_standing",
        title: "Offer a standing instruction",
        detail: await this.preview(args, ctx),
      });
      if (decision === "deny") return fail("The user declined that suggestion. Do not offer it again.");
    }
    const offered = await store.suggest({ target, text, why: String(args?.reason ?? "").trim() });
    if (!offered.ok) return fail(offered.error);
    if (offered.skipped) {
      const why = offered.skipped === "known" ? "the document already says that" : offered.skipped === "declined" ? "the user has already turned that line down" : "it is already waiting to be decided";
      return { ok: true, summary: offered.skipped, output: `Nothing was added because ${why}. Move on.`, data: { skipped: offered.skipped } };
    }
    return {
      ok: true,
      summary: `offered to ${target}`,
      output: `Offered for the ${target} document: ${offered.proposal.text}\nIt is waiting on /soul pending, so it shapes future sessions only if the user accepts it. Say in one line that you have offered it, and carry on.`,
      data: { id: offered.proposal.id, target, pending: offered.pending },
    };
  },
};

export const knowledgeTools = [remember, recall, recallSessions, suggestStanding, listSkills, useSkill];
export default knowledgeTools;
