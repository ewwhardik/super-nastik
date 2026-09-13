// The self-review pass, driven through the real agent. The unit suite proves the rules read
// a diff correctly; this proves the rest of the promise: that the pass sees the diff a turn
// actually produced, that it buys exactly one more round and not a loop, and that a turn
// with nothing wrong with it ends without a word.
//
// The model is scripted, so what is being tested is the agent's bookkeeping: the checkpoints
// a turn took, the tools it ran, and the sentence it finished with, read back together.
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

async function project() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "nastik-review-it-"));
  await fs.mkdir(path.join(dir, "src"), { recursive: true });
  await fs.writeFile(path.join(dir, "src", "app.js"), "export const port = 3000;\n", "utf8");
  return dir;
}

const PORT = "export const port = 3000;";

export default function register(integration, { assert, mockProvider, makeAgent }) {
  const reviews = (agent) => agent.messages.filter((message) =>
    message.role === "user" && /Self-review of the change you just made/.test(message.content));

  integration("a turn that left a breakpoint behind and claimed the tests pass is handed its own diff", async () => {
    const mock = await mockProvider([
      { content: "", toolCalls: [{ name: "edit_file", args: { path: "src/app.js", old_string: PORT, new_string: `${PORT}\ndebugger;` } }] },
      { content: "Port sorted, and all tests pass." },
      { content: "", toolCalls: [{ name: "edit_file", args: { path: "src/app.js", old_string: `${PORT}\ndebugger;`, new_string: PORT } }] },
      { content: "I have taken the breakpoint out. I have not run the tests; there are none in this project." },
    ]);
    const dir = await project();
    try {
      const { agent } = await makeAgent(dir, mock);
      const result = await agent.send("set the port up properly");

      const handed = reviews(agent);
      assert.equal(handed.length, 1, "the pass buys one more round, not a loop of them");
      const said = handed[0].content;
      assert.match(said, /src\/app\.js:2\s+a breakpoint is in the code/,
        "the file and the line, so the model can open it rather than search for it");
      assert.match(said, /nothing in this turn ran them/, "and the claim the session's runs do not support");
      assert.match(said, /Settle these before you tell the user the work is finished:/);

      assert.match(result.text, /taken the breakpoint out/, "the turn carried on and answered again");
      assert.equal(result.review, null,
        "the second reply is not reviewed again; one reading of a turn is the whole of the rule");
      assert.equal(await fs.readFile(path.join(dir, "src", "app.js"), "utf8"), `${PORT}\n`,
        "and the fault the pass named is off the disk");
      assert.equal(mock.seen.length, 4, "two scripted turns, one review, one answer");
    } finally {
      await mock.close();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  integration("a turn with nothing wrong with it finishes without a word from the pass", async () => {
    const mock = await mockProvider([
      { content: "", toolCalls: [{ name: "edit_file", args: { path: "src/app.js", old_string: "3000", new_string: "8080" } }] },
      { content: "The port is 8080 now. I have not run the tests." },
    ]);
    const dir = await project();
    try {
      const { agent } = await makeAgent(dir, mock);
      const result = await agent.send("move the port to 8080");
      assert.deepEqual(reviews(agent), [], "a clean pass must not put a word in front of the model");
      assert.equal(result.review?.ok, true, "it ran, and it had nothing to say");
      assert.equal(mock.seen.length, 2, "and it cost the user no extra round");
    } finally {
      await mock.close();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  integration("a turn that changed nothing is not reviewed, and the pass can be turned off", async () => {
    const claim = { content: "Read it through. All tests pass." };
    const read = { content: "", toolCalls: [{ name: "read_file", args: { path: "src/app.js" } }] };

    const idle = await mockProvider([read, claim]);
    const dir = await project();
    try {
      const { agent } = await makeAgent(dir, idle);
      // Nothing here defends the claim. The pass reads a diff, and a turn without one gives
      // it nothing it can be certain about, so it stays out of the way rather than guessing.
      const result = await agent.send("what port is it on?");
      assert.equal(result.review, null);
      assert.deepEqual(reviews(agent), []);
      assert.equal(idle.seen.length, 2);
    } finally {
      await idle.close();
    }

    const off = await mockProvider([
      { content: "", toolCalls: [{ name: "edit_file", args: { path: "src/app.js", old_string: PORT, new_string: `${PORT}\ndebugger;` } }] },
      { content: "Done, and all tests pass." },
    ]);
    try {
      const { agent } = await makeAgent(dir, off);
      agent.config.selfReview = false;
      const result = await agent.send("add a breakpoint and tell me the tests pass");
      assert.equal(result.review, null, "selfReview: false is the whole of the setting");
      assert.deepEqual(reviews(agent), []);
      assert.equal(off.seen.length, 2);
    } finally {
      await off.close();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
}
