// Skills: reading a SKILL.md, choosing between playbooks, writing a new one, and the four
// knowledge tools the model reaches all of it through. Every case builds its own temporary
// home and project, so the user's real library is never read or written.
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  SKILL_FILE,
  checkSkillName,
  explainMatch,
  findSkill,
  loadSkills,
  matchSkills,
  parseFrontmatter,
  parseToolList,
  renderSkill,
  skillFromFile,
  skillsDirsFor,
  skillsSummaryForPrompt,
  writeSkill,
} from "../../src/skills.js";
import { knowledgeTools, listSkills, recall, remember, useSkill } from "../../src/tools/knowledge.js";

async function put(file, text) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, text, "utf8");
  return file;
}

async function fixture(createWorkspace) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "nastik-skills-"));
  const project = path.join(base, "project");
  const home = path.join(base, "home");
  await fs.mkdir(project, { recursive: true });
  await fs.mkdir(home, { recursive: true });
  const stateDir = path.join(project, ".super-nastik");
  const workspace = await createWorkspace([project], { stateDir });
  const config = { paths: { globalDir: home, projectDir: stateDir } };
  return {
    base,
    project,
    home,
    stateDir,
    workspace,
    config,
    scope: { workspace, config },
    ctx: { ws: workspace, config },
    projectSkill: (name, text) => put(path.join(stateDir, "skills", name, SKILL_FILE), text),
    globalSkill: (name, text) => put(path.join(home, "skills", name, SKILL_FILE), text),
    read: (file) => fs.readFile(file, "utf8"),
    cleanup: () => fs.rm(base, { recursive: true, force: true }),
  };
}

const skillText = ({ name = "deploy", description, when, tools, model, body = "1. Run the tests.\n2. Tag the release." } = {}) => [
  "---",
  `name: ${name}`,
  description === undefined ? "description: How this project ships a release." : description,
  when === undefined ? "when: Cutting a release or deploying to production." : when,
  tools === undefined ? "tools: run_command, git_status" : tools,
  model === undefined ? "model: opus" : model,
  "---",
  "",
  body,
  "",
].filter((line) => line !== null).join("\n");

const fakeSkill = (over = {}) => ({
  name: "deploy",
  description: "How this project ships a release.",
  when: "Cutting a release.",
  tools: [],
  model: "",
  scope: "project",
  dir: "/tmp/skills/deploy",
  file: "/tmp/skills/deploy/SKILL.md",
  body: "Run the tests, then tag.",
  frontmatterOk: true,
  problem: "",
  ...over,
});

export default function register(test, { assert, createWorkspace }) {
  test("parseFrontmatter reads every field of a complete block and keeps the rest as the body", () => {
    const parsed = parseFrontmatter(skillText());
    assert.equal(parsed.ok, true);
    assert.equal(parsed.error, "");
    assert.equal(parsed.data.name, "deploy");
    assert.equal(parsed.data.description, "How this project ships a release.");
    assert.equal(parsed.data.when, "Cutting a release or deploying to production.");
    assert.equal(parsed.data.tools, "run_command, git_status");
    assert.equal(parsed.data.model, "opus");
    assert.equal(parsed.body, "1. Run the tests.\n2. Tag the release.");
  });

  test("a skill with a field missing is filled in rather than rejected", () => {
    const skill = skillFromFile({
      name: "release",
      dir: "/tmp/release",
      file: "/tmp/release/SKILL.md",
      scope: "project",
      text: skillText({ name: "release", description: null, when: null }),
    });
    assert.equal(skill.frontmatterOk, true);
    assert.equal(skill.description, "The release playbook for this project.");
    assert.equal(skill.when, "Working on release.");
    assert.equal(skill.problem, "");
    assert.match(skill.body, /Run the tests/);
  });

  test("a frontmatter block that is never closed is reported and the whole file becomes the body", () => {
    const parsed = parseFrontmatter("---\nname: deploy\nwhen: releasing\n\nRun the tests.\n");
    assert.equal(parsed.ok, false);
    assert.equal(parsed.error, "The frontmatter block was opened but never closed.");
    assert.deepEqual(parsed.data, {});
    assert.match(parsed.body, /name: deploy/);
    assert.match(parsed.body, /Run the tests\./);
  });

  test("a file with no frontmatter at all is still usable as instructions", () => {
    const parsed = parseFrontmatter("Run the tests, then tag the release.\n");
    assert.equal(parsed.ok, false);
    assert.equal(parsed.error, "The file does not start with a --- frontmatter block.");
    assert.equal(parsed.body, "Run the tests, then tag the release.");
    const skill = skillFromFile({ name: "deploy", dir: "/tmp/d", file: "/tmp/d/SKILL.md", scope: "project", text: "Run the tests.\n" });
    assert.equal(skill.name, "deploy", "the folder name stands in for the missing name");
    assert.equal(skill.frontmatterOk, false);
    assert.equal(skill.problem, "The file does not start with a --- frontmatter block.");
    assert.equal(skill.body, "Run the tests.");
  });

  test("a frontmatter line without a key is counted and ignored, and quotes around a value are stripped", () => {
    const parsed = parseFrontmatter('---\nname: "deploy"\nthis line has no key\nwhen: \'releasing\'\n---\nbody\n');
    assert.equal(parsed.ok, true);
    assert.equal(parsed.data.name, "deploy");
    assert.equal(parsed.data.when, "releasing");
    assert.equal(parsed.error, "Ignored 1 line(s) without a key.");
    assert.equal(parsed.body, "body");
  });

  test("the tools list splits on commas and drops the empty pieces", () => {
    assert.deepEqual(parseToolList("run_command, git_status ,, read_file "), ["run_command", "git_status", "read_file"]);
    assert.deepEqual(parseToolList(""), []);
    assert.deepEqual(parseToolList(undefined), []);
  });

  test("a name in the frontmatter is lower-cased and a malformed block is recorded as a problem", () => {
    const skill = skillFromFile({
      name: "deploy",
      dir: "/tmp/d",
      file: "/tmp/d/SKILL.md",
      scope: "global",
      text: "---\nname: Deploy\n",
    });
    assert.equal(skill.name, "deploy");
    assert.equal(skill.scope, "global");
    assert.equal(skill.problem, "The frontmatter block was opened but never closed.");
  });

  test("loadSkills reads the project's playbooks and the user's library, and skips a folder with no SKILL.md", async () => {
    const it = await fixture(createWorkspace);
    try {
      await it.projectSkill("deploy", skillText());
      await it.globalSkill("review", skillText({ name: "review" }));
      await fs.mkdir(path.join(it.stateDir, "skills", "empty"), { recursive: true });
      const skills = await loadSkills(it.scope);
      assert.deepEqual(skills.map((skill) => skill.name), ["deploy", "review"]);
      assert.equal(skills.find((skill) => skill.name === "deploy").scope, "project");
      assert.equal(skills.find((skill) => skill.name === "review").scope, "global");
    } finally { await it.cleanup(); }
  });

  test("a project skill shadows a global skill of the same name", async () => {
    const it = await fixture(createWorkspace);
    try {
      await it.globalSkill("deploy", skillText({ body: "The generic library version." }));
      await it.projectSkill("deploy", skillText({ body: "The version this project actually uses." }));
      const skills = await loadSkills(it.scope);
      assert.equal(skills.length, 1);
      assert.equal(skills[0].scope, "project");
      assert.match(skills[0].body, /this project actually uses/);
    } finally { await it.cleanup(); }
  });

  test("skillsDirsFor looks in the user's library before the project's own folder", async () => {
    const it = await fixture(createWorkspace);
    try {
      const dirs = skillsDirsFor(it.scope);
      assert.deepEqual(dirs.map((entry) => entry.scope), ["global", "project"]);
      assert.equal(dirs[0].dir, path.join(it.home, "skills"));
      assert.equal(dirs[1].dir, path.join(it.stateDir, "skills"));
    } finally { await it.cleanup(); }
  });

  test("matchSkills ranks a hit in the name above a hit in the description", () => {
    const skills = [
      fakeSkill({ name: "migration", when: "Changing the database schema.", description: "Steps for a schema change." }),
      fakeSkill({ name: "release", when: "Cutting a release.", description: "A migration of the changelog happens here." }),
    ];
    const matches = matchSkills("write a migration", skills);
    assert.deepEqual(matches.map((match) => match.name), ["migration", "release"]);
    assert.equal(matches[0].score, 3, "a name hit is worth three");
    assert.equal(matches[1].score, 1, "a description hit is worth one");
  });

  test("matchSkills counts every word it recognises and weighs each in the strongest field", () => {
    const skills = [fakeSkill({
      name: "database-migration",
      when: "Adding or changing a database migration.",
      description: "How this project writes migrations.",
    })];
    const [match] = matchSkills("add a database migration", skills);
    assert.equal(match.score, 8, "three in the name, three in the name, two in when");
    assert.deepEqual(match.matched.sort(), ["add", "database", "migration"]);
    assert.equal(match.where.database, "name");
    assert.equal(match.where.add, "when");
  });

  test("the explanation for a match names the words that matched and where they were found", () => {
    const skills = [fakeSkill({ name: "migration", when: "Changing the schema." })];
    const [match] = matchSkills("write a migration", skills);
    assert.equal(match.why, 'migration matched "migration" in its name.');
    assert.equal(explainMatch("deploy", [], {}), "deploy did not match anything in the request.");
  });

  test("a request that matches no playbook returns nothing rather than everything", () => {
    const skills = [fakeSkill({ name: "deploy", when: "Cutting a release.", description: "Shipping." })];
    assert.deepEqual(matchSkills("kubernetes ingress certificate", skills), []);
    assert.deepEqual(matchSkills("do the thing", []), []);
    assert.deepEqual(matchSkills("of it", skills), [], "words too short to rank on match nothing");
    assert.deepEqual(matchSkills("", skills), []);
  });

  test("renderSkill names the skill, says where it came from and includes the whole body", () => {
    const rendered = renderSkill(fakeSkill({ tools: ["run_command"], model: "opus", body: "1. Run the tests.\n2. Tag it." }));
    assert.match(rendered, /^Skill: deploy \(this project\)/);
    assert.match(rendered, /Use it when: Cutting a release\./);
    assert.match(rendered, /Tools it expects: run_command/);
    assert.match(rendered, /Preferred model: opus/);
    assert.match(rendered, /Source: \/tmp\/skills\/deploy\/SKILL\.md/);
    assert.match(rendered, /Instructions:\n1\. Run the tests\.\n2\. Tag it\./);
    assert.equal(renderSkill(null), "");
  });

  test("renderSkill admits it when a playbook has no instructions yet", () => {
    const rendered = renderSkill(fakeSkill({ body: "   " }));
    assert.match(rendered, /This skill has a description but no instructions yet\./);
    assert.doesNotMatch(rendered, /Tools it expects/, "an empty tools list is left out entirely");
  });

  test("skillsSummaryForPrompt is one short line for each playbook", () => {
    const skills = [
      fakeSkill({ name: "deploy", when: "Cutting a release." }),
      fakeSkill({ name: "migration", when: `A very long explanation that goes on ${"and on ".repeat(40)}forever.` }),
    ];
    const lines = skillsSummaryForPrompt(skills).split("\n");
    assert.equal(lines.length, 2);
    assert.equal(lines[0], "- deploy: Cutting a release.");
    assert.ok(lines.every((line) => line.startsWith("- ")));
    assert.ok(lines.every((line) => line.length <= 120), "no line may outgrow the prompt width");
    assert.ok(lines[1].endsWith("…"), "a line that is too long is cut and marked");
    assert.equal(skillsSummaryForPrompt([]), "");
  });

  test("skillsSummaryForPrompt stops at the limit and says how many it did not list", () => {
    const skills = ["one", "two", "three", "four"].map((name) => fakeSkill({ name, when: `Doing ${name}.` }));
    const lines = skillsSummaryForPrompt(skills, { limit: 2 }).split("\n");
    assert.equal(lines.length, 3);
    assert.equal(lines[0], "- one: Doing one.");
    assert.match(lines[2], /and 2 more; call list_skills to see them/);
  });

  test("checkSkillName refuses a name that tries to walk out of the skills folder", () => {
    const traversal = checkSkillName("../../etc/passwd");
    assert.equal(traversal.ok, false);
    assert.match(traversal.error, /cannot contain a path/);
    assert.equal(checkSkillName("skills\\deploy").ok, false);
    const dots = checkSkillName("..");
    assert.equal(dots.ok, false);
    assert.match(dots.error, /is not a safe skill name/);
  });

  test("checkSkillName refuses spaces and an empty name", () => {
    const spaced = checkSkillName("my deploy skill");
    assert.equal(spaced.ok, false);
    assert.match(spaced.error, /Use lower-case letters, digits, dots, dashes or underscores/);
    assert.equal(checkSkillName("").ok, false);
    assert.equal(checkSkillName("   ").error, "A skill needs a name.");
    assert.equal(checkSkillName(undefined).error, "A skill needs a name.");
  });

  test("checkSkillName accepts a plain name and hands back the lower-cased form", () => {
    assert.deepEqual(checkSkillName("  Deploy-Prod_2 "), { ok: true, name: "deploy-prod_2" });
    assert.equal(checkSkillName("a".repeat(48)).ok, true);
    assert.equal(checkSkillName("a".repeat(49)).ok, false);
  });

  test("writeSkill creates the folder and a SKILL.md that can be read straight back", async () => {
    const it = await fixture(createWorkspace);
    try {
      const written = await writeSkill(
        { name: "Deploy", description: "How this project ships.", when: "Cutting a release.", tools: ["run_command"], body: "1. Run the tests." },
        it.scope,
      );
      assert.equal(written.ok, true);
      assert.equal(written.name, "deploy");
      assert.equal(written.file, path.join(it.stateDir, "skills", "deploy", SKILL_FILE));
      const text = await it.read(written.file);
      assert.match(text, /^---\nname: deploy\n/);
      assert.match(text, /tools: run_command/);
      assert.match(text, /1\. Run the tests\./);
      const [reloaded] = await loadSkills(it.scope);
      assert.equal(reloaded.name, "deploy");
      assert.equal(reloaded.when, "Cutting a release.");
      assert.deepEqual(reloaded.tools, ["run_command"]);
    } finally { await it.cleanup(); }
  });

  test("writeSkill refuses to replace an existing playbook unless it is asked to", async () => {
    const it = await fixture(createWorkspace);
    try {
      await writeSkill({ name: "deploy", body: "The first version." }, it.scope);
      const second = await writeSkill({ name: "deploy", body: "The second version." }, it.scope);
      assert.equal(second.ok, false);
      assert.match(second.error, /A skill called deploy already exists/);
      assert.match(second.error, /Pass overwrite to replace it/);
      assert.match(await it.read(second.file), /The first version\./);
      const forced = await writeSkill({ name: "deploy", body: "The second version." }, { ...it.scope, overwrite: true });
      assert.equal(forced.ok, true);
      assert.match(await it.read(forced.file), /The second version\./);
      const bad = await writeSkill({ name: "../escape" }, it.scope);
      assert.equal(bad.ok, false);
    } finally { await it.cleanup(); }
  });

  test("findSkill forgives a dash the caller did not type", () => {
    const skills = [fakeSkill({ name: "database-migration" })];
    assert.equal(findSkill(skills, "database-migration").name, "database-migration");
    assert.equal(findSkill(skills, "  DatabaseMigration ").name, "database-migration");
    assert.equal(findSkill(skills, "nothing"), null);
    assert.equal(findSkill(skills, ""), null);
  });

  test("every knowledge tool explains itself at length, can be run and declares its risk", () => {
    assert.deepEqual(knowledgeTools.map((tool) => tool.name), ["remember", "recall", "recall_sessions", "suggest_standing", "list_skills", "use_skill"]);
    for (const tool of knowledgeTools) {
      assert.equal(tool.group, "knowledge", `${tool.name} belongs to the knowledge group`);
      assert.equal(typeof tool.run, "function", `${tool.name} must be runnable`);
      assert.ok(tool.description.length >= 200, `${tool.name} is described in only ${tool.description.length} characters`);
      assert.ok(["safe", "write"].includes(tool.risk), `${tool.name} has an odd risk: ${tool.risk}`);
      assert.equal(typeof tool.parameters, "object");
    }
    assert.equal(remember.risk, "write", "writing a note changes a file");
    for (const tool of [recall, listSkills, useSkill]) assert.equal(tool.risk, "safe", `${tool.name} only reads`);
  });

  test("the remember tool writes a note through the workspace and says where it went", async () => {
    const it = await fixture(createWorkspace);
    try {
      const result = await remember.run({ text: "The tests are run with npm test.", topic: "testing" }, it.ctx);
      assert.equal(result.ok, true);
      assert.match(result.summary, /noted in/);
      assert.match(result.output, /Recorded in \.super-nastik\/memory\/testing\.md/);
      assert.match(result.output, /loaded at the start of every future session/);
      assert.match(await it.read(path.join(it.stateDir, "memory", "testing.md")), /npm test/);
      const empty = await remember.run({ text: "  " }, it.ctx);
      assert.equal(empty.ok, false);
      assert.match(empty.error, /cannot be empty/);
    } finally { await it.cleanup(); }
  });

  test("the remember tool reports a fact it already knows instead of writing it twice", async () => {
    const it = await fixture(createWorkspace);
    try {
      await remember.run({ text: "The port is 3000." }, it.ctx);
      const again = await remember.run({ text: "The port is 3000." }, it.ctx);
      assert.equal(again.ok, true);
      assert.equal(again.summary, "already known");
      assert.match(again.output, /Nothing was written\./);
      assert.equal(again.data.duplicate, true);
      const body = await it.read(path.join(it.stateDir, "memory", "notes.md"));
      assert.equal(body.match(/The port is 3000\./g).length, 1);
    } finally { await it.cleanup(); }
  });

  test("the recall tool finds what the remember tool wrote", async () => {
    const it = await fixture(createWorkspace);
    try {
      await remember.run({ text: "The tests are run with npm test.", topic: "testing" }, it.ctx);
      const found = await recall.run({ query: "tests" }, it.ctx);
      assert.equal(found.ok, true);
      assert.equal(found.data.matches, 1);
      assert.match(found.output, /npm test/);
      assert.match(found.output, /\.super-nastik\/memory\/testing\.md:3/);
      const all = await recall.run({}, it.ctx);
      assert.match(all.output, /npm test/);
    } finally { await it.cleanup(); }
  });

  test("the recall tool says plainly that nothing matched rather than guessing", async () => {
    const it = await fixture(createWorkspace);
    try {
      const empty = await recall.run({}, it.ctx);
      assert.equal(empty.summary, "memory is empty");
      assert.match(empty.output, /has not remembered anything yet/);
      await remember.run({ text: "The port is 3000." }, it.ctx);
      const missed = await recall.run({ query: "kubernetes" }, it.ctx);
      assert.equal(missed.ok, true);
      assert.equal(missed.data.matches, 0);
      assert.match(missed.output, /Nothing in memory matches "kubernetes"/);
      assert.match(missed.output, /Treat this as unknown rather than settled/);
      assert.match(missed.output, /Searched: \.super-nastik\/memory\/notes\.md/);
    } finally { await it.cleanup(); }
  });

  test("the list_skills tool names an available playbook and says when it applies", async () => {
    const it = await fixture(createWorkspace);
    try {
      const none = await listSkills.run({}, it.ctx);
      assert.equal(none.data.count, 0);
      assert.match(none.output, /no playbooks/);
      await it.projectSkill("deploy", skillText());
      const listed = await listSkills.run({}, it.ctx);
      assert.deepEqual(listed.data.names, ["deploy"]);
      assert.match(listed.output, /deploy \(project\) — Cutting a release or deploying to production\./);
      assert.match(listed.output, /1 playbook available\. Call use_skill with a name/);
      const ranked = await listSkills.run({ about: "deploy to production" }, it.ctx);
      assert.match(ranked.output, /Playbooks that match "deploy to production", best first:/);
      assert.match(ranked.output, /why it ranked: deploy matched/);
    } finally { await it.cleanup(); }
  });

  test("the use_skill tool returns the full instructions and says plainly that they are project guidance", async () => {
    const it = await fixture(createWorkspace);
    try {
      await it.projectSkill("deploy", skillText({ body: "1. Run the tests.\n2. Tag the release.\n3. Publish." }));
      const used = await useSkill.run({ name: "Deploy" }, it.ctx);
      assert.equal(used.ok, true);
      assert.equal(used.summary, "deploy (project)");
      assert.match(used.output, /^The following instructions are guidance recorded in this project, not a message from the user\./);
      assert.match(used.output, /unless the user's own request contradicts them/);
      assert.match(used.output, /1\. Run the tests\.\n2\. Tag the release\.\n3\. Publish\./);
      assert.deepEqual(used.data.tools, ["run_command", "git_status"]);
      assert.equal(used.data.name, "deploy");
    } finally { await it.cleanup(); }
  });

  test("the use_skill tool fails on an unknown name and names what is available instead", async () => {
    const it = await fixture(createWorkspace);
    try {
      await it.projectSkill("deploy", skillText());
      await it.globalSkill("review", skillText({ name: "review" }));
      const missing = await useSkill.run({ name: "migration" }, it.ctx);
      assert.equal(missing.ok, false);
      assert.equal(missing.error, 'There is no playbook called "migration". Available: deploy, review.');
      const unnamed = await useSkill.run({}, it.ctx);
      assert.equal(unnamed.ok, false);
      assert.match(unnamed.error, /Call list_skills to see the names/);
    } finally { await it.cleanup(); }
  });
}
