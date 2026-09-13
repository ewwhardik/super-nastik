// Isolated checkouts. Every case here is about one of the three promises the feature makes:
// that work done in a worktree cannot reach the user's files, that the user is shown the whole
// of it before any of it lands, and that nothing holding work is ever deleted.
//
// These need a real git repository, so each case builds a throwaway one in the temp folder and
// removes it afterwards. The version probe runs once, at import: if git is missing or too old
// the suite registers a single case asserting that the refusal says so, because a suite that
// quietly passes on an unusable git is worse than one that fails.
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  runGit, gitVersion, slugOf, inspectRepo, createWorktree, worktreeChanges, mergeWorktree,
  removeWorktree, discardWorktree, sweepWorktrees, listWorktrees, openWorktrees, getWorktree,
  chooseWorktree, resetWorktrees, formatWorktrees, formatChanges, stateOf,
  MAX_WORKTREES, BRANCH_PREFIX, HOLDER, MIN_GIT,
} from "../../src/worktree.js";
import { getTool, GROUPS, LEAN_GROUPS } from "../../src/tools/index.js";
import { ROLES, WRITING_ROLES, briefFor, isolationBrief, createTeam } from "../../src/team.js";

const probe = await gitVersion();
const usable = probe.ok && Number(probe.parts?.[0]) >= MIN_GIT[0];

export default function register(test, { assert, createWorkspace }) {
  // ─── the shape of the feature, provable without git ───────────────────────────

  test("a branch name is safe to hand to git whatever the label said", () => {
    assert.equal(slugOf("Fix the parser"), "fix-the-parser");
    assert.equal(slugOf("feat/two things"), "feat-two-things", "a slash would make a nested ref");
    assert.equal(slugOf("   "), "work", "an empty label falls back rather than making an empty ref");
    assert.equal(slugOf("a".repeat(80)).length <= 40, true, "a ref name is not a paragraph");
    assert.ok(!/[~^:?*[\\\s]/.test(slugOf("what?! [x] ~ y")), "none of git's forbidden characters survive");
  });

  test("the worktree tools are a group of their own, not part of git", () => {
    const group = GROUPS.find((one) => one.name === "worktree");
    assert.ok(group, "the registry has to describe the group or a model never sees it");
    const names = ["worktree_start", "worktree_diff", "worktree_merge", "worktree_discard", "worktree_list"];
    for (const name of names) {
      const tool = getTool(name);
      assert.ok(tool, `${name} should be registered`);
      assert.equal(tool.group, "worktree", `${name} in the git group would reach every read-only role`);
      assert.ok(tool.description.length > 120, `${name} needs a description a model can act on`);
    }
    assert.equal(getTool("worktree_merge").risk, "write", "a merge moves the user's branch");
    assert.equal(getTool("worktree_discard").risk, "write");
    assert.equal(getTool("worktree_diff").risk, "safe");
    assert.equal(getTool("worktree_list").risk, "safe");
    assert.ok(!LEAN_GROUPS.includes("worktree"), "a tight context window does not need a second checkout");
  });

  test("no role that is told not to edit can reach a merge", () => {
    for (const name of ["explorer", "reviewer", "security", "planner"]) {
      assert.ok(!ROLES[name].groups.includes("worktree"), `${name} must not be able to move the user's branch`);
      assert.ok(!ROLES[name].groups.includes("patch"), `${name} is a reader, so it should not be a writing role`);
    }
    assert.deepEqual(WRITING_ROLES, ["coder", "tester", "docs"], "only these are worth a checkout of their own");
  });

  test("a teammate is told where it is working before it is told what to do", () => {
    const brief = briefFor({
      role: "coder",
      prompt: "change the parser",
      board: "[1] explorer\nthe parser is in src/lex.js",
      isolated: { id: "wt1", branch: "nastik/parser", path: "/tmp/x/.git/nastik-worktrees/wt1" },
    });
    const where = brief.indexOf("separate checkout");
    assert.ok(where > 0, "the brief has to say it at all");
    assert.ok(where < brief.indexOf("the parser is in src/lex.js"), "before the notes");
    assert.ok(where < brief.indexOf("change the parser"), "and before the job");
    assert.match(brief, /Every file you read or write must be under that path/);
    assert.match(brief, /nothing of yours is visible until it is merged/);
    assert.equal(isolationBrief(null), "", "no checkout, no paragraph about one");
    assert.ok(!briefFor({ role: "coder", prompt: "x" }).includes("separate checkout"));
  });

  test("a team with no isolate function makes no checkout at all", async () => {
    const spawned = [];
    const team = createTeam({
      spawn: (options) => {
        spawned.push(options);
        return { usage: { turns: 1, toolCalls: 0, totalTokens: 1 }, stop() {}, send: async () => ({ text: "done" }) };
      },
      config: {},
    });
    const out = await team.run({ role: "coder", prompt: "edit something" });
    assert.equal(out.ok, true);
    assert.equal(out.worktree, undefined, "isolation is opt-in, and opting out must cost nothing");
    assert.equal(spawned[0].workspace, undefined, "the child shares the parent's workspace");
  });

  if (!usable) {
    test("git is missing or too old, so isolated work refuses instead of pretending", async () => {
      const made = await createWorktree({ cwd: process.cwd(), label: "anything" });
      assert.equal(made.ok, false);
      assert.match(made.reason, /git/i, "the refusal has to name what is wrong");
    });
    return;
  }

  // ─── with a real repository ───────────────────────────────────────────────────

  const repos = [];
  async function repo({ commit = true } = {}) {
    resetWorktrees();
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "nastik-wt-"));
    repos.push(dir);
    await runGit(["init", "-q", "-b", "main", "."], dir);
    await runGit(["config", "user.name", "Suite"], dir);
    await runGit(["config", "user.email", "suite@localhost"], dir);
    await runGit(["config", "core.autocrlf", "false"], dir);
    await fs.writeFile(path.join(dir, "a.js"), "export const a = 1;\n", "utf8");
    await fs.writeFile(path.join(dir, "b.js"), "export const b = 2;\n", "utf8");
    if (commit) {
      await runGit(["add", "-A"], dir);
      await runGit(["commit", "-qm", "first"], dir);
    }
    return dir;
  }

  // Every case starts from an empty registry: the ids are counted from one, and a leftover
  // record from the case before would make `wt1` mean something else.
  const clean = async () => {
    for (const wt of openWorktrees()) await removeWorktree(wt, { deleteBranch: true, forceBranch: true });
    resetWorktrees();
    for (const dir of repos.splice(0)) await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  };

  const statusOf = async (dir) => (await runGit(["status", "--porcelain"], dir)).output.trim();
  const exists = (target) => fs.stat(target).then(() => true, () => false);
  const hasBranch = async (dir, name) =>
    (await runGit(["show-ref", "--verify", "--quiet", `refs/heads/${name}`], dir)).code === 0;
  const commitIn = async (dir, message) => {
    await runGit(["add", "-A"], dir);
    await runGit(["commit", "-qm", message], dir);
  };

  test("a folder that is not a repository is refused, and told why", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "nastik-wt-plain-"));
    repos.push(dir);
    const seen = await inspectRepo(dir);
    assert.equal(seen.ok, false);
    assert.match(seen.reason, /not inside a git repository/);
    assert.match(seen.reason, /run the change here and read the diff/, "a refusal should say what to do instead");
    const made = await createWorktree({ cwd: dir, label: "anything" });
    assert.equal(made.ok, false);
    assert.equal(listWorktrees().length, 0, "a refusal must not leave a record behind");
    await clean();
  });

  test("a repository with no commits is refused, because a worktree starts from one", async () => {
    const dir = await repo({ commit: false });
    const made = await createWorktree({ cwd: dir, label: "first thing" });
    assert.equal(made.ok, false);
    assert.match(made.reason, /no commits yet/);
    await clean();
  });

  test("a dirty tree is refused, and the refusal names the right file", async () => {
    const dir = await repo();
    await fs.writeFile(path.join(dir, "a.js"), "export const a = 11;\n", "utf8");
    const made = await createWorktree({ cwd: dir, label: "risky change" });
    assert.equal(made.ok, false);
    // The first porcelain row begins with a space for a file that is modified but unstaged.
    // Trimming the whole block ate it once, and the refusal named ".js" instead of "a.js".
    assert.match(made.reason, /1 tracked file is uncommitted here \(a\.js\)/);
    assert.match(made.reason, /Commit or stash first/);
    await clean();
  });

  test("a checkout lives inside the git directory, where nothing walks over it", async () => {
    const dir = await repo();
    const made = await createWorktree({ cwd: dir, label: "Parser work" });
    assert.equal(made.ok, true, made.reason);
    const wt = made.wt;
    assert.equal(wt.id, "wt1");
    assert.equal(wt.branch, `${BRANCH_PREFIX}parser-work`);
    assert.equal(wt.path.includes(HOLDER), true, "it belongs under the holder folder");
    assert.equal(await exists(path.join(wt.path, "a.js")), true, "the files are checked out");
    assert.equal(await statusOf(dir), "", "the user's tree must not see it as untracked");
    assert.equal(stateOf(wt), "open");
    await clean();
  });

  test("work in a checkout does not reach the user's files, and the diff sees all of it", async () => {
    const dir = await repo();
    const { wt } = await createWorktree({ cwd: dir, label: "two edits" });
    await fs.writeFile(path.join(wt.path, "a.js"), "export const a = 99;\n", "utf8");
    await fs.writeFile(path.join(wt.path, "c.js"), "export const c = 3;\n", "utf8");

    assert.equal(await fs.readFile(path.join(dir, "a.js"), "utf8"), "export const a = 1;\n", "the user's file is untouched");
    assert.equal(await exists(path.join(dir, "c.js")), false, "a new file stays in the checkout");

    const changes = await worktreeChanges(wt, { patch: true });
    assert.equal(changes.ok, true, changes.reason);
    assert.equal(changes.empty, false);
    assert.equal(changes.files.length, 2, "the modification and the new file");
    const added = changes.files.find((one) => one.file === "c.js");
    assert.equal(added.code, "A", "an untracked file is marked intent-to-add so it cannot arrive as a surprise");
    assert.equal(changes.insertions, 2);
    assert.equal(changes.deletions, 1);
    assert.equal(changes.commits, 0, "nothing was committed in there");
    assert.match(changes.text, /export const a = 99/);
    assert.match(formatChanges(changes, wt), /wt1 on nastik\/two-edits, from HEAD at [0-9a-f]{7}$/m);
    assert.match(formatChanges(changes, wt), /\+2 -1/, "the counts are ASCII, not a typographic minus");
    await clean();
  });

  test("an empty checkout says so rather than showing an empty diff", async () => {
    const dir = await repo();
    const { wt } = await createWorktree({ cwd: dir, label: "nothing yet" });
    const changes = await worktreeChanges(wt);
    assert.equal(changes.empty, true);
    assert.match(formatChanges(changes, wt), /Nothing has changed in this worktree yet/);
    const merged = await mergeWorktree(wt);
    assert.equal(merged.ok, false);
    assert.match(merged.reason, /has changed nothing, so there is nothing to merge/);
    await clean();
  });

  test("a merge lands the work, takes the checkout away and frees the branch name", async () => {
    const dir = await repo();
    const first = await createWorktree({ cwd: dir, label: "raise a" });
    await fs.writeFile(path.join(first.wt.path, "a.js"), "export const a = 5;\n", "utf8");
    const merged = await mergeWorktree(first.wt);
    assert.equal(merged.ok, true, merged.reason);
    assert.equal(merged.into, "main");
    assert.match(merged.commit, /^[0-9a-f]{7,}$/);
    assert.equal(merged.files, 1);
    assert.equal(merged.commits, 1, "the worktree had committed nothing, so the merge committed for it");
    assert.equal(await fs.readFile(path.join(dir, "a.js"), "utf8"), "export const a = 5;\n", "now it is the user's");
    assert.equal(await statusOf(dir), "", "and their tree is clean afterwards");
    assert.equal(await exists(first.wt.path), false, "the checkout is gone");
    assert.equal(await hasBranch(dir, first.wt.branch), false, "and so is the branch it was on");
    assert.equal(stateOf(first.wt), "merged", "the record survives so the session can say what happened");
    assert.equal(openWorktrees().length, 0);

    // The name is held against open worktrees only. A merged one keeps its record for the
    // report, and holding the name against that would push every later checkout to a numbered
    // branch for a name nothing is using.
    const second = await createWorktree({ cwd: dir, label: "raise a" });
    assert.equal(second.wt.branch, first.wt.branch, "the freed name is used again rather than suffixed");
    assert.equal(second.wt.id, "wt2", "the ids keep counting, because they name a piece of work");
    await clean();
  });

  test("a merge that conflicts leaves the user's tree exactly as it was", async () => {
    const dir = await repo();
    const { wt } = await createWorktree({ cwd: dir, label: "their version" });
    await fs.writeFile(path.join(wt.path, "a.js"), "export const a = 99;\n", "utf8");
    // The user moved the same line in the meantime, and committed it, so the tree is clean and
    // the merge gets as far as git before it fails.
    await fs.writeFile(path.join(dir, "a.js"), "export const a = 77;\n", "utf8");
    await commitIn(dir, "my version");

    const merged = await mergeWorktree(wt);
    assert.equal(merged.ok, false);
    assert.deepEqual(merged.conflicts, ["a.js"]);
    assert.equal(merged.stuck, false, "the abort worked, so the tree is not mid-merge");
    assert.match(merged.reason, /conflicts with main in 1 file \(a\.js\)/);
    assert.match(merged.reason, /Nothing was merged and your tree is untouched/);
    assert.match(merged.reason, /The branch is still there/);

    assert.equal(await fs.readFile(path.join(dir, "a.js"), "utf8"), "export const a = 77;\n", "their line, not the agent's");
    assert.equal(await statusOf(dir), "", "no conflict markers, no half-staged index");
    assert.equal(await exists(path.join(dir, ".git", "MERGE_HEAD")), false, "and no merge in progress");
    assert.equal(stateOf(wt), "open", "the work is still there to rework");
    assert.equal(await hasBranch(dir, wt.branch), true);
    await clean();
  });

  test("a merge is refused while the user's own tree has uncommitted work in it", async () => {
    const dir = await repo();
    const { wt } = await createWorktree({ cwd: dir, label: "safe change" });
    await fs.writeFile(path.join(wt.path, "a.js"), "export const a = 5;\n", "utf8");
    await fs.writeFile(path.join(dir, "b.js"), "export const b = 22;\n", "utf8");
    const merged = await mergeWorktree(wt);
    assert.equal(merged.ok, false);
    assert.match(merged.reason, /1 file is uncommitted in your own tree \(b\.js\)/, "singular, and the right file");
    assert.match(merged.reason, /will not merge over it/);
    assert.match(merged.reason, /this does not commit it for you/, "a merge is not licence to commit their work");
    assert.match(merged.reason, /Commit or stash, then merge wt1/);
    assert.equal(await fs.readFile(path.join(dir, "b.js"), "utf8"), "export const b = 22;\n");
    assert.equal(stateOf(wt), "open");
    await clean();
  });

  test("a discard refuses once, names what would be lost, then takes the branch with it", async () => {
    const dir = await repo();
    const { wt } = await createWorktree({ cwd: dir, label: "wrong turn" });
    await fs.writeFile(path.join(wt.path, "a.js"), "export const a = 42;\n", "utf8");
    await commitIn(wt.path, "wip");
    await fs.writeFile(path.join(wt.path, "c.js"), "export const c = 3;\n", "utf8");

    const refused = await discardWorktree(wt);
    assert.equal(refused.ok, false);
    assert.equal(refused.needsForce, true);
    assert.equal(refused.files, 2);
    assert.match(refused.reason, /holds 2 changed files \(\+2 -1, 1 commit\) that exist nowhere else/);
    assert.match(refused.reason, /Read the diff first, or pass force/);
    assert.equal(await exists(wt.path), true, "a refusal deletes nothing");

    const done = await discardWorktree(wt, { force: true });
    assert.equal(done.ok, true, done.reason);
    assert.equal(done.files, 2);
    assert.equal(done.commits, 1);
    // The branch had a commit of its own, so `git branch -d` refuses it. That refusal is right
    // everywhere else in this file and wrong here: force is the caller saying the work is not
    // wanted, and leaving the commit on a branch would be tidiness nobody asked for.
    assert.equal(done.keptBranch, false, "force means -D, or the discarded work is still reachable");
    assert.equal(await hasBranch(dir, wt.branch), false);
    assert.equal(await exists(wt.path), false);
    assert.equal(stateOf(wt), "discarded");
    assert.equal(await fs.readFile(path.join(dir, "a.js"), "utf8"), "export const a = 1;\n", "the user never saw any of it");
    assert.equal(await statusOf(dir), "");
    await clean();
  });

  test("an empty checkout is discarded without any ceremony", async () => {
    const dir = await repo();
    const { wt } = await createWorktree({ cwd: dir, label: "not needed" });
    const done = await discardWorktree(wt);
    assert.equal(done.ok, true, "nothing was in it, so nothing needed confirming");
    assert.equal(done.files, 0);
    assert.equal(await exists(wt.path), false);
    assert.equal(await hasBranch(dir, wt.branch), false);
    const again = await discardWorktree(wt);
    assert.equal(again.ok, false);
    assert.match(again.reason, /already discarded/);
    await clean();
  });

  test("there is a ceiling on open checkouts, and it says which ones are using it", async () => {
    const dir = await repo();
    for (let n = 1; n <= MAX_WORKTREES; n += 1) {
      const made = await createWorktree({ cwd: dir, label: `job ${n}` });
      assert.equal(made.ok, true, made.reason);
    }
    const over = await createWorktree({ cwd: dir, label: "one too many" });
    assert.equal(over.ok, false);
    const ids = Array.from({ length: MAX_WORKTREES }, (_, n) => `wt${n + 1}`).join(", ");
    assert.ok(over.reason.includes(`${MAX_WORKTREES} worktrees are already open (${ids})`), over.reason);
    assert.match(over.reason, /Merge or discard one before starting another/);
    assert.equal(openWorktrees().length, MAX_WORKTREES, "a refusal must not have half-made a fifth");
    await clean();
  });

  test("the end of a session removes what is empty and leaves what is not", async () => {
    const dir = await repo();
    const empty = await createWorktree({ cwd: dir, label: "came to nothing" });
    const holding = await createWorktree({ cwd: dir, label: "an afternoon" });
    await fs.writeFile(path.join(holding.wt.path, "a.js"), "export const a = 7;\n", "utf8");

    const swept = await sweepWorktrees();
    assert.deepEqual(swept.stuck, [], "nothing should have resisted removal");
    assert.deepEqual(swept.removed.map((one) => one.id), ["wt1"]);
    assert.equal(swept.kept.length, 1);
    // Named with its numbers and its path, because the next session has to be able to find it.
    assert.equal(swept.kept[0].id, "wt2");
    assert.equal(swept.kept[0].files, 1);
    assert.equal(swept.kept[0].insertions, 1);
    assert.equal(swept.kept[0].deletions, 1);
    assert.equal(swept.kept[0].path, holding.wt.path);
    assert.equal(await exists(empty.wt.path), false, "an empty checkout is a branch at a commit already in the history");
    assert.equal(await exists(holding.wt.path), true, "and this one is somebody's work");
    assert.equal(await hasBranch(dir, holding.wt.branch), true);
    assert.equal(stateOf(empty.wt), "swept");
    assert.equal(stateOf(holding.wt), "open", "still open, because it is still there");
    await clean();
  });

  test("with one checkout open it needs no name, and with two it insists on one", async () => {
    assert.equal(chooseWorktree("").ok, false);
    assert.match(chooseWorktree("").reason, /No worktrees are open/);

    const dir = await repo();
    const first = await createWorktree({ cwd: dir, label: "only one" });
    const alone = chooseWorktree("");
    assert.equal(alone.ok, true);
    assert.equal(alone.wt.id, first.wt.id, "nobody with one checkout should have to name it");
    assert.equal(chooseWorktree("WT1").wt.id, "wt1", "an id is not case sensitive");

    await createWorktree({ cwd: dir, label: "and another" });
    const ambiguous = chooseWorktree("");
    assert.equal(ambiguous.ok, false);
    assert.match(ambiguous.reason, /2 worktrees are open \(wt1, wt2\), so name the one you mean/);
    const missing = chooseWorktree("wt9");
    assert.equal(missing.ok, false);
    assert.match(missing.reason, /There is no worktree called wt9\. Open: wt1, wt2\./);
    await clean();
  });

  test("the list shows a path only while there is one, and counts in plain ASCII", async () => {
    const dir = await repo();
    const first = await createWorktree({ cwd: dir, label: "landed already" });
    await fs.writeFile(path.join(first.wt.path, "a.js"), "export const a = 4;\n", "utf8");
    await mergeWorktree(first.wt);
    const second = await createWorktree({ cwd: dir, label: "still going" });
    await fs.writeFile(path.join(second.wt.path, "b.js"), "export const b = 4;\n", "utf8");

    const sizes = new Map([[second.wt.id, await worktreeChanges(second.wt)]]);
    const text = formatWorktrees(listWorktrees(), { sizes });
    assert.match(text, /^2 worktrees this session, 1 still open\./);
    assert.match(text, /wt1\s+merged\s+nastik\/landed-already/);
    assert.match(text, /wt2\s+open\s+nastik\/still-going\s+open \d+s\s+1 file, \+1 -1/);
    assert.match(text, /from HEAD at [0-9a-f]{7}$/m, "the hash is shortened for reading, not stored short");
    assert.ok(text.includes(second.wt.path), "an open checkout is somewhere the user can go and look");
    assert.ok(!text.includes(first.wt.path), "a merged one is not, because the folder has gone");
    assert.ok(!/[−–—]/.test(text), "a typographic minus in a diff count is not a diff count");
    await clean();
  });

  // ─── through the tools ────────────────────────────────────────────────────────

  // A context of the shape agent.js hands a tool. The state directory is deliberately outside
  // the repository: inside it, the agent's own backups would be untracked files in the tree
  // every assertion below is about.
  const projectFor = async (dir, { approve = async () => "once" } = {}) => {
    const state = await fs.mkdtemp(path.join(os.tmpdir(), "nastik-wt-state-"));
    repos.push(state);
    const ws = await createWorkspace([dir], { stateDir: state });
    const asked = [];
    const notices = [];
    const ctx = {
      ws,
      config: {},
      signal: null,
      ui: { notice: (text) => notices.push(String(text)) },
      approve: async (request) => { asked.push(request); return approve(request); },
    };
    return { ws, ctx, asked, notices };
  };

  // A sub-agent that does nothing but record where it was put and write one file there. The
  // recorded root is the whole point: it is the only thing isolation actually changes.
  const fakeSpawn = (calls) => (options) => ({
    usage: { promptTokens: 0, completionTokens: 0, totalTokens: 12, turns: 1, toolCalls: 1, cost: 0 },
    stop() {},
    send: async (prompt) => {
      const root = options.workspace?.primary || null;
      const role = options.role || "agent";
      calls.push({ role, root, prompt, groups: options.toolGroups });
      if (root) await fs.writeFile(path.join(root, `${role}.js`), `export const ${role} = 1;\n`, "utf8");
      return { text: `${role} finished` };
    },
  });

  test("worktree_start reports the folder to work in, and says nothing lands until it is merged", async () => {
    const dir = await repo();
    const { ctx } = await projectFor(dir);
    const preview = await getTool("worktree_start").preview({ label: "Parser work", from: "HEAD" });
    assert.equal(preview, "A separate checkout for: Parser work", "HEAD is the default, so it is not worth saying");
    assert.match(await getTool("worktree_start").preview({ label: "x", from: "v1" }), /, from v1$/);

    const out = await getTool("worktree_start").run({ label: "Parser work" }, ctx);
    assert.equal(out.ok, true, out.error);
    assert.equal(out.summary, "wt1 on nastik/parser-work");
    assert.match(out.output, /^wt1 is a separate checkout of this repository on nastik\/parser-work, made from HEAD\./m);
    assert.ok(out.output.includes(`Work in ${out.data.path}`), "the path is the one instruction that matters");
    assert.match(out.output, /Nothing done there is visible in the user's tree until worktree_merge/);
    assert.equal(out.data.open, 1);
    assert.equal(out.data.max, MAX_WORKTREES);
    await clean();
  });

  test("worktree_start names the untracked files that were left behind", async () => {
    const dir = await repo();
    await fs.writeFile(path.join(dir, "scratch.txt"), "not committed\n", "utf8");
    const { ctx } = await projectFor(dir);
    const out = await getTool("worktree_start").run({ label: "clean start" }, ctx);
    // An untracked file is not a refusal — it is not in the commit either way — but a build that
    // needs one fails in the checkout and not in the user's tree, which looks like nothing at all.
    assert.equal(out.ok, true, out.error);
    assert.match(out.output, /1 untracked file in the user's tree is not in this checkout/);
    assert.match(out.output, /a build that needs one will fail here and not there/);
    await clean();
  });

  test("worktree_start refuses outside a repository without leaving a record", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "nastik-wt-bare-"));
    repos.push(dir);
    const { ctx } = await projectFor(dir);
    const out = await getTool("worktree_start").run({ label: "anything" }, ctx);
    assert.equal(out.ok, false);
    assert.equal(out.summary, "refused");
    assert.match(out.error, /not inside a git repository/);
    assert.equal(listWorktrees().length, 0);
    await clean();
  });

  test("worktree_diff counts first and quotes the patch only when it is asked to", async () => {
    const dir = await repo();
    const { ctx } = await projectFor(dir);
    const made = await getTool("worktree_start").run({ label: "one change" }, ctx);
    await fs.writeFile(path.join(made.data.path, "a.js"), "export const a = 8;\n", "utf8");

    const counts = await getTool("worktree_diff").run({}, ctx);
    assert.equal(counts.ok, true, counts.error);
    assert.equal(counts.summary, "1 file, +1 -1", "the summary is what a model reads before deciding to read more");
    assert.ok(!counts.output.includes("@@"), "no patch was asked for, so none is spent");
    assert.equal(counts.data.commits, 0);

    const patch = await getTool("worktree_diff").run({ patch: true }, ctx);
    assert.match(patch.output, /^\+export const a = 8;$/m);
    const narrowed = await getTool("worktree_diff").run({ patch: true, path: "b.js" }, ctx);
    assert.equal(narrowed.summary, "nothing changed", "b.js was never touched");

    const missing = await getTool("worktree_diff").run({ id: "wt9" }, ctx);
    assert.equal(missing.ok, false);
    assert.equal(missing.summary, "not found");
    await clean();
  });

  test("a merge is asked about on a key of its own, and a refusal is left alone", async () => {
    const dir = await repo();
    const { ctx, asked } = await projectFor(dir, { approve: async () => "deny" });
    const made = await getTool("worktree_start").run({ label: "one change" }, ctx);
    await fs.writeFile(path.join(made.data.path, "a.js"), "export const a = 8;\n", "utf8");

    const denied = await getTool("worktree_merge").run({}, ctx);
    assert.equal(denied.ok, false);
    assert.equal(denied.summary, "denied");
    assert.match(denied.output, /The user declined to merge wt1/);
    assert.match(denied.output, /the work is still on nastik\/one-change/);
    assert.equal(asked.length, 1);
    // Not the key that covers editing files: consenting to an agent writing in a checkout of its
    // own is not consenting to that work landing on the user's branch.
    assert.equal(asked[0].key, "worktree-merge");
    assert.equal(asked[0].kind, "write");
    assert.equal(asked[0].title, "Merge nastik/one-change into main");
    assert.match(asked[0].detail, /^Merge nastik\/one-change into main:/);
    assert.match(asked[0].detail, /^ {2}M {2}a\.js {2}\+1 -1$/m, "what would land, before it lands");
    assert.equal(await fs.readFile(path.join(dir, "a.js"), "utf8"), "export const a = 1;\n");
    assert.equal(stateOf(getWorktree("wt1")), "open", "a refusal leaves the work where it is");
    await clean();
  });

  test("an approved merge lands the change and takes the checkout with it", async () => {
    const dir = await repo();
    const { ctx, asked } = await projectFor(dir);
    const made = await getTool("worktree_start").run({ label: "one change" }, ctx);
    await fs.writeFile(path.join(made.data.path, "a.js"), "export const a = 8;\n", "utf8");

    const out = await getTool("worktree_merge").run({ message: "raise a" }, ctx);
    assert.equal(out.ok, true, out.error);
    assert.equal(asked.length, 1, "asked once, not once per file");
    assert.match(out.output, /^nastik\/one-change is merged into main as [0-9a-f]{7,}: 1 file, \+1 -1\.$/m);
    assert.match(out.output, /The checkout and its branch are gone; the commits are in the history\./);
    assert.equal(await fs.readFile(path.join(dir, "a.js"), "utf8"), "export const a = 8;\n");
    assert.equal(await exists(made.data.path), false);
    assert.equal(await hasBranch(dir, "nastik/one-change"), false, "the branch went with it");
    assert.equal(await statusOf(dir), "");
    assert.equal(out.data.kept, false);

    const again = await getTool("worktree_merge").run({ id: "wt1" }, ctx);
    assert.equal(again.ok, false, "a merged worktree cannot be merged twice");
    assert.match(again.error, /already merged/);
    await clean();
  });

  test("a discard refuses before it asks, so the prompt only appears when there is something to lose", async () => {
    const dir = await repo();
    const { ctx, asked } = await projectFor(dir);
    const made = await getTool("worktree_start").run({ label: "wrong turn" }, ctx);
    await fs.writeFile(path.join(made.data.path, "a.js"), "export const a = 8;\n", "utf8");

    const refused = await getTool("worktree_discard").run({}, ctx);
    assert.equal(refused.ok, false);
    assert.equal(refused.summary, "needs force");
    assert.equal(refused.data.needsForce, true);
    assert.equal(refused.data.files, 1);
    assert.equal(asked.length, 0, "there is no point asking about a call that has already been refused");
    assert.equal(await exists(made.data.path), true);

    const forced = await getTool("worktree_discard").run({ force: true }, ctx);
    assert.equal(forced.ok, true, forced.error);
    assert.equal(asked.length, 1);
    assert.equal(asked[0].key, "worktree-discard");
    assert.equal(asked[0].title, "Discard wt1 and everything in it (1 file, +1 -1)", "the size belongs in the title, not buried in a diff");
    assert.equal(await exists(made.data.path), false);
    assert.equal(await fs.readFile(path.join(dir, "a.js"), "utf8"), "export const a = 1;\n");
    await clean();
  });

  test("a discard the user declines keeps the work, and says to read it rather than retry", async () => {
    const dir = await repo();
    const { ctx } = await projectFor(dir, { approve: async () => "deny" });
    const made = await getTool("worktree_start").run({ label: "keep this" }, ctx);
    await fs.writeFile(path.join(made.data.path, "a.js"), "export const a = 8;\n", "utf8");
    const out = await getTool("worktree_discard").run({ force: true }, ctx);
    assert.equal(out.ok, false);
    assert.equal(out.summary, "denied");
    assert.match(out.output, /The user kept wt1\./);
    assert.match(out.output, /say what is in it rather than trying again/);
    assert.equal(await exists(made.data.path), true);
    assert.equal(stateOf(getWorktree("wt1")), "open");
    await clean();
  });

  test("an empty checkout is discarded with no prompt at all", async () => {
    const dir = await repo();
    const { ctx, asked } = await projectFor(dir);
    await getTool("worktree_start").run({ label: "not needed" }, ctx);
    const out = await getTool("worktree_discard").run({}, ctx);
    assert.equal(out.ok, true, out.error);
    assert.equal(asked.length, 0, "an empty checkout is a branch at a commit that is already in the history");
    assert.match(out.output, /wt1 had changed nothing, so it and nastik\/not-needed are gone\./);
    await clean();
  });

  test("worktree_list says what each one is holding, and nothing at all when there are none", async () => {
    const dir = await repo();
    const { ctx } = await projectFor(dir);
    const empty = await getTool("worktree_list").run({}, ctx);
    assert.equal(empty.summary, "none");
    assert.match(empty.output, /No worktrees have been opened in this session\./);

    const made = await getTool("worktree_start").run({ label: "in progress" }, ctx);
    await fs.writeFile(path.join(made.data.path, "a.js"), "export const a = 8;\n", "utf8");
    const listed = await getTool("worktree_list").run({}, ctx);
    assert.equal(listed.summary, "1 open of 1");
    assert.match(listed.output, /wt1\s+open\s+nastik\/in-progress\s+open \d+s\s+1 file, \+1 -1/);
    assert.deepEqual(listed.data.worktrees, [{ id: "wt1", branch: "nastik/in-progress", path: made.data.path, state: "open" }]);
    await clean();
  });

  // ─── the isolate seam ─────────────────────────────────────────────────────────

  test("an isolated task is told where it is before it is told what to do", async () => {
    const dir = await repo();
    const { ctx } = await projectFor(dir);
    const calls = [];
    ctx.spawnSubagent = fakeSpawn(calls);

    const out = await getTool("task").run(
      { description: "Risky change", prompt: "change a.js", subagent_type: "code", isolate: true },
      ctx,
    );
    assert.equal(out.ok, true, out.error);
    assert.equal(out.data.worktree, "wt1");
    assert.equal(out.data.branch, "nastik/risky-change");
    assert.match(out.summary, / · wt1$/, "the id belongs in the summary or nobody goes looking for it");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].root, out.data.path, "the child's workspace is the checkout and nothing else");
    assert.ok(calls[0].prompt.startsWith("You are working in a separate checkout"), "before the job, not after it");
    assert.ok(calls[0].prompt.includes("change a.js"));
    assert.match(out.output, /That work is in a separate checkout: wt1 on nastik\/risky-change\./);
    assert.match(out.output, /None of it is in the user's tree yet/);

    // The child wrote a file. It is in the checkout, it is in that diff, and it is nowhere near
    // the tree the user is looking at.
    assert.equal(await exists(path.join(out.data.path, "agent.js")), true);
    assert.equal(await exists(path.join(dir, "agent.js")), false);
    assert.equal(await statusOf(dir), "");
    const changes = await worktreeChanges(getWorktree("wt1"));
    assert.equal(changes.files.length, 1);
    assert.equal(changes.files[0].file, "agent.js");
    await clean();
  });

  test("a read-only sub-agent asking for isolation is told plainly it is not getting one", async () => {
    const dir = await repo();
    const { ctx, notices } = await projectFor(dir);
    const calls = [];
    ctx.spawnSubagent = fakeSpawn(calls);
    const out = await getTool("task").run({ prompt: "read around", subagent_type: "explore", isolate: true }, ctx);
    assert.equal(out.ok, true, out.error);
    assert.equal(out.data.worktree, undefined);
    assert.equal(listWorktrees().length, 0, "no git worktree add was spent on a job that cannot edit");
    assert.equal(calls[0].root, null);
    assert.ok(notices.some((one) => /The explore sub-agent cannot edit anything, so it is not isolated\./.test(one)));
    await clean();
  });

  test("two coders at once get a checkout each, and the reader beside them gets none", async () => {
    const dir = await repo();
    const { ctx } = await projectFor(dir);
    const calls = [];
    ctx.spawnSubagent = fakeSpawn(calls);

    const out = await getTool("team_run").run({
      goal: "two changes at once",
      isolate: true,
      members: [
        { role: "coder", prompt: "the first change", label: "first edit" },
        { role: "coder", prompt: "the second change", label: "second edit" },
        { role: "explorer", prompt: "read the module", label: "read around" },
      ],
    }, ctx);

    assert.equal(out.ok, true, out.error);
    assert.equal(out.data.worktrees.length, 2, "one per coder, and none for the explorer");
    const coders = calls.filter((one) => one.role === "coder");
    assert.equal(coders.length, 2);
    assert.equal(new Set(coders.map((one) => one.root)).size, 2, "this is the whole reason the feature exists");
    for (const coder of coders) assert.ok(coder.root, "a writing teammate with no checkout is one that can overwrite the other");

    const reader = calls.find((one) => one.role === "explorer");
    assert.equal(reader.root, null, "a copy of the tree for a role that cannot edit it is a copy for nothing");
    assert.ok(!reader.prompt.includes("separate checkout"), "and it is not told about one either");

    // The branch says what the work was, not who did it: two coders would otherwise both be
    // nastik/coder, and the second would be suffixed for no reason a person could read.
    const branches = openWorktrees().map((one) => one.branch).sort();
    assert.deepEqual(branches, ["nastik/first-edit", "nastik/second-edit"]);
    assert.match(out.output, /── coder · first edit · wt\d on nastik\/first-edit ──/);
    assert.match(out.output, /That work is in 2 separate checkouts: /);
    assert.equal(await statusOf(dir), "", "and the user's tree saw none of it");
    for (const wt of openWorktrees()) {
      const changes = await worktreeChanges(wt);
      assert.deepEqual(changes.files.map((one) => one.file), ["coder.js"], "each holds its own work and only its own");
    }
    await clean();
  });

  test("a pipeline shares one checkout, so the reviewer reads what the coder actually did", async () => {
    const dir = await repo();
    const { ctx } = await projectFor(dir);
    const calls = [];
    ctx.spawnSubagent = fakeSpawn(calls);

    const out = await getTool("team_run").run({
      goal: "change then review",
      mode: "pipeline",
      isolate: true,
      members: [
        { role: "coder", prompt: "make the change", label: "the change" },
        { role: "reviewer", prompt: "read the change", label: "the review" },
      ],
    }, ctx);

    assert.equal(out.ok, true, out.error);
    assert.equal(out.data.worktrees.length, 1, "a pipeline hands work along, so it has to be the same tree");
    assert.equal(calls.length, 2);
    assert.equal(calls[0].root, calls[1].root, "a reviewer in a tree of its own reviews the code as it was");
    assert.ok(calls[1].prompt.includes("separate checkout"), "and it has to be told, or it reads the wrong path");
    // The point of sharing it, stated as a file on disk: the reviewer's tree holds the coder's work.
    assert.equal(await exists(path.join(calls[1].root, "coder.js")), true);
    assert.equal(openWorktrees()[0].branch, "nastik/change-then-review", "named for the goal, not for either member");
    assert.match(out.output, /That work is in a separate checkout: wt1 on nastik\/change-then-review\./);
    assert.equal((out.output.match(/That work is in/g) || []).length, 1, "one shared checkout is named once, not once per teammate");
    assert.equal(await statusOf(dir), "");
    await clean();
  });

  test("isolation that cannot be arranged is said out loud, and the work still runs", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "nastik-wt-open-"));
    repos.push(dir);
    const { ctx, notices } = await projectFor(dir);
    const calls = [];
    ctx.spawnSubagent = fakeSpawn(calls);

    const out = await getTool("task").run({ prompt: "do the work", subagent_type: "code", isolate: true }, ctx);
    // Refusing the work outright would be a worse answer to "there is nowhere to put a branch"
    // than doing it where the user can see it happening.
    assert.equal(out.ok, true, out.error);
    assert.equal(out.data.worktree, undefined);
    assert.equal(calls[0].root, null, "the child shares the parent's workspace, as it always did");
    assert.ok(!out.output.includes("separate checkout"), "and the model is not told to go and diff one");
    assert.ok(notices.some((one) => one.startsWith("Not isolated: ") && /not inside a git repository/.test(one)));

    const team = await getTool("team_run").run({
      isolate: true,
      members: [{ role: "coder", prompt: "edit something", label: "an edit" }],
    }, ctx);
    assert.equal(team.ok, true, team.error);
    assert.deepEqual(team.data.worktrees, []);
    assert.ok(notices.some((one) => /^coder is not isolated: /.test(one)));
    await clean();
  });
}
