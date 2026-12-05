// The repair loop, driven through the real agent against a real failing project. The unit
// suite proves the parser reads seven runners' output; this proves the reading reaches the
// model. Nothing here is mocked except the model itself: node's own test runner runs the
// project's tests, and what the tool hands back is what a model would have to work from.
//
// Three things are worth proving end to end and cannot be proved anywhere else: that a
// failure arrives with the file, the line and the two values, so the next turn has
// somewhere to start; that a second run knows what the edit in between did; and that three
// runs of the same failure produce the one piece of advice that says stop and ask.
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

// A project with one broken function and two tests, one of which passes. Both matter: a
// suite where everything fails says nothing about whether a fix was narrow, and the count
// the model reads back is only meaningful when something was passing to begin with.
const SOURCE = `export const add = (a, b) => a - b;\n`;

const TESTS = `import assert from "node:assert/strict";
import { test } from "node:test";
import { add } from "../src/math.js";

test("adds two numbers", () => { assert.equal(add(1, 2), 3); });
test("adds zero", () => { assert.equal(add(5, 0), 5); });
`;

async function project() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "nastik-repair-"));
  await fs.mkdir(path.join(dir, "src"), { recursive: true });
  await fs.mkdir(path.join(dir, "test"), { recursive: true });
  await fs.writeFile(path.join(dir, "package.json"), `${JSON.stringify({
    name: "repairing", private: true, type: "module", scripts: { test: "node --test test/" },
  }, null, 2)}\n`, "utf8");
  await fs.writeFile(path.join(dir, "src", "math.js"), SOURCE, "utf8");
  await fs.writeFile(path.join(dir, "test", "math.test.js"), TESTS, "utf8");
  return dir;
}

// The command the scripted model asks for. `npm test` would work on a developer's machine
// and is what the tool resolves to on its own, but a test that shells out to npm is a test
// that depends on npm's own output; node's runner directly is the same run without that.
const COMMAND = `"${process.execPath}" --test`;
const testCall = () => ({ name: "run_tests", args: { command: COMMAND } });

export default function register(integration, { assert, mockProvider, makeAgent }) {
  const outputs = (agent) => agent.messages.filter((message) => message.role === "tool").map((m) => m.content);

  integration("a failing test arrives with its file, line and values, and the fix is reported as a fix", async () => {
    const mock = await mockProvider([
      { content: "", toolCalls: [testCall()] },
      { content: "", toolCalls: [{ name: "read_file", args: { path: "src/math.js" } }] },
      { content: "", toolCalls: [{ name: "edit_file", args: { path: "src/math.js", old_string: "a - b", new_string: "a + b" } }] },
      { content: "", toolCalls: [testCall()] },
      { content: "add was subtracting. It now adds, and both tests pass." },
    ]);
    const dir = await project();
    try {
      const { agent, asked } = await makeAgent(dir, mock);
      const result = await agent.send("the tests are failing, please fix them");
      assert.match(result.text, /subtracting/);

      const said = outputs(agent);
      assert.equal(said.length, 4, "two runs, a read and an edit");
      const first = said[0];
      assert.match(first, /math\.test\.js:5/, "the line of the failing assertion, not the file alone");
      assert.match(first, /adds two numbers/, "and the name of the test that failed");
      assert.match(first, /wanted 3, got -1/, "and the two values, the way round the test meant them");
      assert.match(first, /1 failed, 1 passed of 2/,
        "what still passes is part of knowing how wide the fix has to be");
      assert.match(first, /Read the failing test itself/, "the first attempt is told where to look");
      assert.ok(!/Attempt 1/.test(first), "an attempt count on the first run would be noise");

      const last = said[3];
      assert.match(last, /Attempt 2: 1 failure fixed since the last run\./);
      assert.match(last, /Everything passes/);
      assert.match(last, /says nothing about the ones nobody has written/,
        "a green run is handed back with what it does not cover");

      const execs = asked.filter((request) => request.kind === "exec");
      assert.equal(execs.length, 2, "each run of the suite is a command, and each was put to the user");
      assert.ok(execs.every((request) => request.key === "run_tests"),
        "approval is remembered per tool, so a session can allow the suite without allowing every command");

      const fixed = await fs.readFile(path.join(dir, "src", "math.js"), "utf8");
      assert.match(fixed, /a \+ b/, "the edit the loop reported as a fix is on disk");
    } finally {
      await mock.close();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  integration("the same failure three times over tells the model to stop editing and ask", async () => {
    const mock = await mockProvider([
      { content: "", toolCalls: [testCall()] },
      { content: "", toolCalls: [testCall()] },
      { content: "", toolCalls: [testCall()] },
      { content: "I have run the suite three times without changing what it exercises. add(1, 2) returns -1 where the test wants 3; before I edit further, is the test the one you want kept?" },
    ]);
    const dir = await project();
    try {
      const { agent, workspace } = await makeAgent(dir, mock, { mode: "yolo" });
      await agent.send("keep running the tests");
      const said = outputs(agent);
      assert.equal(said.length, 3);
      assert.match(said[1], /Attempt 2: 1 failure unchanged\./);
      assert.match(said[1], /Nothing changed/, "a run with no edit between is told so, not congratulated");
      assert.match(said[2], /survived three runs/);
      assert.match(said[2], /ask the user/, "the one verdict that stops the loop rather than steering it");
      assert.match(said[2], /failing since attempt 1/);

      // Clearing the conversation clears the loop with it. Left behind, the history would
      // tell the next attempt it was the fourth of a run of failures nobody remembers.
      agent.reset();
      const { getTool } = await import("../../src/tools/index.js");
      const again = await getTool("run_tests").run({ command: COMMAND },
        { ws: workspace, config: {}, signal: null, approve: async () => "once" });
      assert.equal(again.data.attempt, 1, "a cleared session starts the loop again");
      assert.equal(again.data.verdict, "first");
    } finally {
      await mock.close();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
}
