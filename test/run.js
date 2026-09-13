// Integration checks: a fake Ollama server drives the real agent loop against a real temp folder.
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawn } from "node:child_process";
import { Agent } from "../src/agent.js";
import { createWorkspace } from "../src/workspace.js";
import { loadConfig } from "../src/config.js";
import { connectMcpServers } from "../src/mcp.js";
import { registerTool, unregisterTools } from "../src/tools/index.js";
import { AuditController } from "../src/security/orchestrator.js";
import { markdownReport } from "../src/security/report.js";
import { runChecks } from "./check.js";

// A scripted stand-in for Ollama. Each request pops the next scripted turn. show and ps
// stand in for /api/show and /api/ps, so a test can hand the tuner the same GGUF
// metadata a real daemon would report.
function mockProvider(script, { show = { capabilities: ["tools"] }, ps = null } = {}) {
  const seen = [];
  const server = http.createServer(async (request, response) => {
    if (request.url === "/api/tags") {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ models: [{ name: "mock:test" }] }));
      return;
    }
    if (request.url === "/api/show") {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify(show));
      return;
    }
    if (request.url === "/api/ps") {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify(ps || { models: [] }));
      return;
    }
    if (request.url !== "/api/chat") { response.writeHead(404).end(); return; }

    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    seen.push(body);

    const turn = script.shift() || { content: "Done." };
    response.writeHead(200, { "Content-Type": "application/x-ndjson" });
    for (const piece of String(turn.content ?? "").match(/.{1,12}/gs) || []) {
      response.write(`${JSON.stringify({ message: { role: "assistant", content: piece }, done: false })}\n`);
    }
    if (turn.toolCalls?.length) {
      response.write(`${JSON.stringify({
        message: { role: "assistant", content: "", tool_calls: turn.toolCalls.map((call) => ({ function: { name: call.name, arguments: call.args } })) },
        done: false,
      })}\n`);
    }
    response.write(`${JSON.stringify({ done: true, done_reason: turn.doneReason || "stop", prompt_eval_count: 11, eval_count: 7, total_duration: 5_000_000 })}\n`);
    response.end();
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({ server, seen, url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((done) => server.close(done)) });
    });
  });
}

async function scratch() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "nastik-it-"));
  await fs.mkdir(path.join(dir, "src"), { recursive: true });
  await fs.writeFile(path.join(dir, "src", "app.js"), "export const port = 3000;\nexport const name = \"demo\";\n", "utf8");
  await fs.writeFile(path.join(dir, "README.md"), "# demo\n", "utf8");
  return dir;
}

async function makeAgent(dir, mock, { mode = "ask", toolMode = "native", answers = [] } = {}) {
  const config = await loadConfig({ cwd: dir, overrides: { provider: "ollama", baseUrl: mock.url, model: "mock:test", mode, toolMode } });
  const workspace = await createWorkspace([dir], { stateDir: path.join(dir, ".super-nastik") });
  const asked = [];
  const io = {
    confirm: async (request) => { asked.push(request); return answers.shift() ?? "once"; },
  };
  const agent = new Agent({ config, workspace, io });
  return { agent, workspace, config, asked };
}

const cases = [];
function integration(name, fn) { cases.push({ name, fn }); }

integration("reads a file through a native tool call and reports back", async () => {
  const mock = await mockProvider([
    { content: "", toolCalls: [{ name: "read_file", args: { path: "src/app.js" } }] },
    { content: "The port is 3000." },
  ]);
  const dir = await scratch();
  try {
    const { agent } = await makeAgent(dir, mock);
    const result = await agent.send("what port does the app use?");
    assert.match(result.text, /3000/);
    const toolMessage = agent.messages.find((message) => message.role === "tool");
    assert.ok(toolMessage, "a tool result should be recorded");
    assert.match(toolMessage.content, /export const port = 3000;/);
    assert.equal(agent.usage.toolCalls, 1);
  } finally {
    await mock.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

integration("applies an edit after approval and backs the file up", async () => {
  const mock = await mockProvider([
    { content: "", toolCalls: [{ name: "edit_file", args: { path: "src/app.js", old_string: "port = 3000", new_string: "port = 8080" } }] },
    { content: "Changed the port to 8080." },
  ]);
  const dir = await scratch();
  try {
    const { agent, asked } = await makeAgent(dir, mock, { answers: ["once"] });
    await agent.send("change the port to 8080");
    const body = await fs.readFile(path.join(dir, "src", "app.js"), "utf8");
    assert.match(body, /port = 8080/);
    assert.equal(asked.length, 1, "the edit should have been shown for approval");
    assert.match(asked[0].detail, /\+ export const port = 8080;/);
    const backups = await fs.readdir(path.join(dir, ".super-nastik", "backups"));
    assert.equal(backups.length, 1, "the previous version should be kept");
  } finally {
    await mock.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

integration("a denied edit leaves the file untouched", async () => {
  const mock = await mockProvider([
    { content: "", toolCalls: [{ name: "edit_file", args: { path: "README.md", old_string: "# demo", new_string: "# nope" } }] },
    { content: "Understood, I left it alone." },
  ]);
  const dir = await scratch();
  try {
    const { agent } = await makeAgent(dir, mock, { answers: ["deny"] });
    await agent.send("rename the readme heading");
    assert.equal(await fs.readFile(path.join(dir, "README.md"), "utf8"), "# demo\n");
    const toolMessage = agent.messages.find((message) => message.role === "tool");
    assert.match(toolMessage.content, /denied/i);
  } finally {
    await mock.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

integration("the text protocol works for models without native tool calling", async () => {
  const mock = await mockProvider([
    { content: 'Looking now.\n```nastik-tool\n{ "tool": "list_dir", "args": { "path": "." } }\n```' },
    { content: "There is a src folder and a README." },
  ]);
  const dir = await scratch();
  try {
    const { agent } = await makeAgent(dir, mock, { toolMode: "text" });
    const result = await agent.send("what is in this folder?");
    assert.match(result.text, /README/);
    const toolMessage = agent.messages.find((message) => message.role === "tool");
    assert.match(toolMessage.content, /src\//);
  } finally {
    await mock.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

integration("plan mode refuses to write", async () => {
  const mock = await mockProvider([
    { content: "", toolCalls: [{ name: "write_file", args: { path: "new.txt", content: "hello" } }] },
    { content: "I cannot write in plan mode; here is the plan instead." },
  ]);
  const dir = await scratch();
  try {
    const { agent, asked } = await makeAgent(dir, mock, { mode: "plan" });
    await agent.send("create new.txt");
    assert.equal(asked.length, 0, "plan mode should not even ask");
    await assert.rejects(() => fs.access(path.join(dir, "new.txt")));
    const toolMessage = agent.messages.find((message) => message.role === "tool");
    assert.match(toolMessage.content, /read-only/);
  } finally {
    await mock.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

integration("a blocked command never reaches the shell", async () => {
  const mock = await mockProvider([
    { content: "", toolCalls: [{ name: "run_command", args: { command: "rm -rf /", why: "cleanup" } }] },
    { content: "That command is not allowed." },
  ]);
  const dir = await scratch();
  try {
    const { agent, asked } = await makeAgent(dir, mock, { mode: "yolo" });
    await agent.send("clean everything");
    assert.equal(asked.length, 0, "a blocked command must not reach the approval prompt");
    const toolMessage = agent.messages.find((message) => message.role === "tool");
    assert.match(toolMessage.content, /Blocked/);
  } finally {
    await mock.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

integration("hack mode reads a file without asking, and still asks before it writes", async () => {
  const mock = await mockProvider([
    { content: "", toolCalls: [{ name: "read_file", args: { path: "src/app.js" } }] },
    { content: "", toolCalls: [{ name: "write_file", args: { path: "src/app.js", content: "export const port = 3000;\n" } }] },
    { content: "Read it, and asked before changing it." },
  ]);
  const dir = await scratch();
  try {
    const { agent, asked } = await makeAgent(dir, mock, { mode: "hack", answers: ["deny"] });
    await agent.send("audit src/app.js and harden it");
    assert.equal(asked.length, 1, "the read went through untouched; only the write was put to the user");
    assert.equal(asked[0].kind, "write");
    const contents = await fs.readFile(path.join(dir, "src", "app.js"), "utf8");
    assert.match(contents, /name = "demo"/, "the refused write left the file exactly as it was");
    const names = agent.activeToolNames();
    assert.ok(names.includes("security_audit") && names.includes("remediate_finding"), "the audit tools are on the table in hack mode");
  } finally {
    await mock.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

integration("an approved command runs and its output comes back", async () => {
  const mock = await mockProvider([
    { content: "", toolCalls: [{ name: "run_command", args: { command: "node --version", why: "check the runtime" } }] },
    { content: "Node is present." },
  ]);
  const dir = await scratch();
  try {
    const { agent } = await makeAgent(dir, mock, { mode: "auto-edit", answers: ["once"] });
    await agent.send("which node version is installed?");
    const toolMessage = agent.messages.find((message) => message.role === "tool");
    assert.match(toolMessage.content, /exit 0/);
    assert.match(toolMessage.content, /v\d+\.\d+\.\d+/);
  } finally {
    await mock.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

integration("the plan tool records a checklist", async () => {
  const mock = await mockProvider([
    { content: "", toolCalls: [{ name: "update_plan", args: { steps: [
      { title: "Read the router", status: "done" },
      { title: "Add the route", status: "active" },
      { title: "Run the tests", status: "pending" },
    ] } }] },
    { content: "Plan recorded." },
  ]);
  const dir = await scratch();
  try {
    const { agent } = await makeAgent(dir, mock);
    const seen = [];
    agent.onPlanChange = (plan) => seen.push(plan);
    await agent.send("plan the work");
    assert.equal(agent.plan.steps.length, 3);
    assert.equal(agent.plan.steps[1].status, "active");
    // The live panel is driven off onPlanChange; update_plan must fire it with the checklist.
    assert.ok(seen.length >= 1, "update_plan should notify the plan listener");
    assert.equal(seen[seen.length - 1].steps.length, 3);
  } finally {
    await mock.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

integration("the request carries the system prompt and the tool schemas", async () => {
  const mock = await mockProvider([{ content: "Hello." }]);
  const dir = await scratch();
  try {
    const { agent } = await makeAgent(dir, mock);
    await agent.send("hello");
    const body = mock.seen[0];
    assert.ok(Array.isArray(body.tools) && body.tools.length >= 9, "tool schemas should be sent");
    assert.match(JSON.stringify(body.messages), /assistant_guidance/);
    assert.match(JSON.stringify(body.messages), /Nastik AI/);
  } finally {
    await mock.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

integration("a path outside the attached folder is refused", async () => {
  const outside = path.join(os.tmpdir(), "nastik-outside.txt");
  await fs.writeFile(outside, "secret", "utf8");
  const mock = await mockProvider([
    { content: "", toolCalls: [{ name: "read_file", args: { path: outside } }] },
    { content: "I cannot reach that file." },
  ]);
  const dir = await scratch();
  try {
    const { agent } = await makeAgent(dir, mock);
    await agent.send("read that file");
    const toolMessage = agent.messages.find((message) => message.role === "tool");
    assert.match(toolMessage.content, /outside the attached folders/);
  } finally {
    await mock.close();
    await fs.rm(dir, { recursive: true, force: true });
    await fs.rm(outside, { force: true });
  }
});

integration("the shell processes commands piped in on stdin", async () => {
  const mock = await mockProvider([]);
  const dir = await scratch();
  const entry = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..", "bin", "super-nastik.js");
  try {
    const output = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [entry, dir, "--provider", "ollama", "--base-url", mock.url, "--model", "mock:test"], {
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env, NO_COLOR: "1" },
      });
      let text = "";
      child.stdout.on("data", (chunk) => { text += chunk; });
      child.stderr.on("data", (chunk) => { text += chunk; });
      child.on("error", reject);
      child.on("close", () => resolve(text));
      child.stdin.end("/roots\n!echo piped-stdin-works\n/exit\n");
    });
    assert.match(output, /piped-stdin-works/, "a passthrough command from a pipe should run");
    assert.match(output, /Session ended/, "the session should close cleanly");
  } finally {
    await mock.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

integration("the pinned chrome degrades gracefully when there is no terminal", async () => {
  const mock = await mockProvider([]);
  const dir = await scratch();
  const entry = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..", "bin", "super-nastik.js");
  try {
    const output = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [entry, dir, "--provider", "ollama", "--base-url", mock.url, "--model", "mock:test"], {
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env, NO_COLOR: "1" },
      });
      let text = "";
      child.stdout.on("data", (chunk) => { text += chunk; });
      child.stderr.on("data", (chunk) => { text += chunk; });
      child.on("error", reject);
      child.on("close", () => resolve(text));
      child.stdin.end("/screen\n/screen on\n/screen off\n/screen sideways\n!echo chrome-degraded-cleanly\n/exit\n");
    });
    assert.match(output, /cannot show a pinned header/, "a pipe should be told plainly that there is no chrome to draw");
    assert.match(output, /Use \/screen on or \/screen off/, "a bad argument should be corrected, not ignored");
    assert.match(output, /chrome-degraded-cleanly/, "the session should keep working afterwards");
    assert.match(output, /Session ended/);
    assert.ok(!output.includes("\u001b[2J"), "a pipe must never receive a screen-clearing sequence");
    assert.ok(!/\u001b\[\d+;\d+r/.test(output), "a pipe must never receive a scroll region");
    assert.ok(!/Unknown command/.test(output), "/screen must be handled, not fall through");
  } finally {
    await mock.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

integration("the scroll commands and the key legend survive a pipe", async () => {
  // In a pipe there is no region to hold, so /scroll has nothing to move. The point
  // of the test is that it says so and the session carries on: an unusable feature
  // must explain itself rather than throw or quietly do nothing.
  const mock = await mockProvider([]);
  const dir = await scratch();
  const entry = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..", "bin", "super-nastik.js");
  try {
    const output = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [entry, dir, "--provider", "ollama", "--base-url", mock.url, "--model", "mock:test"], {
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env, NO_COLOR: "1" },
      });
      let text = "";
      child.stdout.on("data", (chunk) => { text += chunk; });
      child.stderr.on("data", (chunk) => { text += chunk; });
      child.on("error", reject);
      child.on("close", () => resolve(text));
      child.stdin.end("/keys\n/scroll\n/scroll up\n/scroll sideways\n/model mock:second\n/status\n!echo scrolling-degraded-cleanly\n/exit\n");
    });
    assert.match(output, /PageUp/, "/keys must print the legend even where the keys cannot be used");
    assert.match(output, /Ctrl\+R/);
    assert.match(output, /needs the pinned screen/, "/scroll must explain why it cannot move anything here");
    assert.match(output, /mock:second/, "a model switch must be reflected in what the session reports");
    assert.match(output, /scrolling-degraded-cleanly/, "the session should keep working afterwards");
    assert.ok(!/Unknown command/.test(output), "/keys and /scroll must be handled, not fall through");
    assert.ok(!/\u001b\[\d+;\d+r/.test(output), "a pipe must never receive a scroll region");
  } finally {
    await mock.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

integration("every surface reports the same context figure, from the first frame", async () => {
  // /status used to read 0% because only /context built the system prompt first.
  // The prompt is the largest fixed cost in a small window, so a zero there was
  // the single most misleading number in the product.
  const mock = await mockProvider([]);
  const dir = await scratch();
  const entry = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..", "bin", "super-nastik.js");
  try {
    const output = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [entry, dir, "--provider", "ollama", "--base-url", mock.url, "--model", "mock:test"], {
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env, NO_COLOR: "1" },
      });
      let text = "";
      child.stdout.on("data", (chunk) => { text += chunk; });
      child.stderr.on("data", (chunk) => { text += chunk; });
      child.on("error", reject);
      child.on("close", () => resolve(text));
      child.stdin.end("/status\n/context\n/exit\n");
    });
    const badge = output.match(/context\s+(\d+)% . ([\d,]+)\/([\d,]+)/);
    const meter = output.match(/in use\s+(\d+) tokens \((\d+)% of the window\)/);
    assert.ok(badge, "/status must print a context badge");
    assert.ok(meter, "/context must print how much of the window is in use");
    const used = Number(badge[2].replace(/,/g, ""));
    assert.ok(used > 0, "the system prompt must be measured, not reported as zero");
    assert.equal(used, Number(meter[1]), "/status and /context must agree on the token count");
    assert.equal(badge[1], meter[2], "/status and /context must agree on the percentage");
  } finally {
    await mock.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

integration("misspelled argument names are repaired before the tool runs", async () => {
  const mock = await mockProvider([
    { content: "", toolCalls: [{ name: "write_file", args: { file_path: "src/new.js", contents: "export const ok = true;\n" } }] },
    { content: "Created it." },
  ]);
  const dir = await scratch();
  try {
    const { agent } = await makeAgent(dir, mock, { mode: "auto-edit" });
    await agent.send("add src/new.js");
    assert.equal(await fs.readFile(path.join(dir, "src", "new.js"), "utf8"), "export const ok = true;\n");
    const toolMessage = agent.messages.find((message) => message.role === "tool");
    assert.match(toolMessage.content, /Syntax check passed/);
  } finally {
    await mock.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

integration("a tool name borrowed from another agent is mapped to the real one", async () => {
  const mock = await mockProvider([
    { content: "", toolCalls: [{ name: "create_file", args: { path: "note.txt", content: "hi\n" } }] },
    { content: "Written." },
  ]);
  const dir = await scratch();
  try {
    const { agent } = await makeAgent(dir, mock, { mode: "auto-edit" });
    await agent.send("write note.txt");
    assert.equal(await fs.readFile(path.join(dir, "note.txt"), "utf8"), "hi\n");
    const assistant = agent.messages.find((message) => message.role === "assistant" && message.tool_calls);
    assert.equal(assistant.tool_calls[0].name, "write_file");
  } finally {
    await mock.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

integration("a write full of placeholders is refused before it touches the disk", async () => {
  const body = "export function build() {\n  // ... rest of the implementation\n}\n";
  const mock = await mockProvider([
    { content: "", toolCalls: [{ name: "write_file", args: { path: "src/app.js", content: body } }] },
    { content: "Writing it out in full now." },
  ]);
  const dir = await scratch();
  try {
    const { agent, asked } = await makeAgent(dir, mock, { mode: "yolo" });
    await agent.send("rewrite the app");
    assert.equal(await fs.readFile(path.join(dir, "src", "app.js"), "utf8"), "export const port = 3000;\nexport const name = \"demo\";\n");
    assert.equal(asked.length, 0, "it must be refused before approval is even asked for");
    const toolMessage = agent.messages.find((message) => message.role === "tool");
    assert.match(toolMessage.content, /placeholder/);
    assert.match(toolMessage.content, /line 2/);
  } finally {
    await mock.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

integration("a placeholder write goes through when it is declared deliberate", async () => {
  const body = "# steps\n...\n";
  const mock = await mockProvider([
    { content: "", toolCalls: [{ name: "write_file", args: { path: "notes.js", content: "// ... rest of the file\n", allow_incomplete: true } }] },
    { content: "Done." },
  ]);
  const dir = await scratch();
  try {
    const { agent } = await makeAgent(dir, mock, { mode: "yolo" });
    await agent.send("write the stub");
    assert.match(await fs.readFile(path.join(dir, "notes.js"), "utf8"), /rest of the file/);
    assert.ok(body);
  } finally {
    await mock.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

integration("a reply cut off by the token limit is resumed automatically", async () => {
  const mock = await mockProvider([
    { content: "Here is the first half:\n```js\nconst a = 1;", doneReason: "length" },
    { content: "\nconst b = 2;\n```\nThat is the whole file." },
  ]);
  const dir = await scratch();
  try {
    const { agent } = await makeAgent(dir, mock);
    const result = await agent.send("show me the file");
    assert.equal(result.truncated, false, "the resumed reply should be complete");
    assert.match(result.text, /const a = 1;/);
    assert.match(result.text, /That is the whole file/);
    const nudge = agent.messages.filter((message) => message.role === "user");
    assert.equal(nudge.length, 2, "one continuation prompt should have been added");
    assert.match(nudge[1].content, /cut off/);
  } finally {
    await mock.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

integration("a reply that stays truncated stops after the retry budget", async () => {
  const cut = { content: "```js\nconst a = 1;", doneReason: "length" };
  const mock = await mockProvider([cut, { ...cut }, { ...cut }, { ...cut }]);
  const dir = await scratch();
  try {
    const { agent } = await makeAgent(dir, mock);
    const result = await agent.send("write the file");
    assert.equal(result.truncated, true);
    assert.equal(mock.seen.length, 3, "one original request plus two continuations");
  } finally {
    await mock.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

integration("a tool result read twice is sent to the model only once", async () => {
  const mock = await mockProvider([
    { content: "", toolCalls: [{ name: "read_file", args: { path: "src/big.js" } }] },
    { content: "", toolCalls: [{ name: "read_file", args: { path: "src/big.js" } }] },
    { content: "", toolCalls: [{ name: "read_file", args: { path: "src/big.js" } }] },
    { content: "It exports a thousand constants." },
  ]);
  const dir = await scratch();
  try {
    const filler = Array.from({ length: 400 }, (_, index) => `export const k${index} = ${index};`).join("\n");
    await fs.writeFile(path.join(dir, "src", "big.js"), `${filler}\n`, "utf8");
    const { agent } = await makeAgent(dir, mock);
    // A generous window so the reads are stored in full; this test is about
    // collapsing identical repeats, not about trimming to fit a tight window
    // (which the next test covers). Without this the cap depends on how many tool
    // schemas the model is offered, which drifts as tools are added.
    agent.config.numCtx = 200_000;
    await agent.send("read src/big.js three times");

    // Every read really happened, so the full text is still in the agent's own history.
    const results = agent.messages.filter((message) => message.role === "tool");
    assert.equal(results.length, 3);
    for (const message of results) assert.ok(message.content.length > 4000, "history keeps the whole file");

    // The last request on the wire must not carry the same file three times over.
    const last = mock.seen[mock.seen.length - 1];
    const onWire = last.messages.filter((message) => message.role === "tool");
    const full = onWire.filter((message) => message.content.includes("export const k399"));
    assert.ok(full.length < 3, `the same result went out ${full.length} times`);
    assert.ok(onWire.some((message) => /the same call was made again later/.test(message.content)), "a collapsed result should be marked as such");
    assert.ok(agent.contextStats, "the turn should record what it saved");
    assert.ok(agent.contextStats.saved > 0);
  } finally {
    await mock.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

integration("a small context window shrinks the tool output the model is given", async () => {
  const mock = await mockProvider([
    { content: "", toolCalls: [{ name: "read_file", args: { path: "src/big.js" } }] },
    { content: "Read it." },
  ]);
  const dir = await scratch();
  try {
    const filler = Array.from({ length: 3000 }, (_, index) => `export const k${index} = ${index};`).join("\n");
    await fs.writeFile(path.join(dir, "src", "big.js"), `${filler}\n`, "utf8");
    const { agent } = await makeAgent(dir, mock);
    agent.config.numCtx = 4096;
    await agent.send("read the big file");
    const result = agent.messages.find((message) => message.role === "tool");
    assert.match(result.content, /output trimmed at \d+ characters to stay inside the context window/);
    assert.ok(result.content.length < 30_000, "the fixed 30k cap should not apply to a 4k window");
  } finally {
    await mock.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

integration("the lean tool set is offered when the window is small", async () => {
  const mock = await mockProvider([{ content: "Nothing to do." }, { content: "Nothing to do." }]);
  const dir = await scratch();
  try {
    const { agent } = await makeAgent(dir, mock);
    const wide = agent.activeToolNames().length;
    agent.config.numCtx = 4096;
    agent.systemPrompt = "";
    const lean = agent.activeToolNames();
    assert.ok(lean.length < wide, `${lean.length} lean tools should be fewer than ${wide}`);
    assert.ok(lean.includes("read_file") && lean.includes("edit_file"), "the essentials stay");
    assert.ok(!lean.includes("fetch_url"), "the web group is dropped from the lean set");
    await agent.send("hello");
    assert.equal(mock.seen[0].tools.length, lean.length, "the request should carry exactly the lean schemas");

    // An explicit choice wins over the automatic one.
    agent.config.toolGroups = ["files"];
    agent.systemPrompt = "";
    const chosen = agent.activeToolNames();
    assert.ok(chosen.every((name) => !name.startsWith("git_")), "only the files group was asked for");
    await agent.send("again");
    assert.equal(mock.seen[1].tools.length, chosen.length);
  } finally {
    await mock.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

integration("the task tool runs a sub-agent and folds its work back into the parent", async () => {
  // The mock server is one shared script queue, so the sub-agent's own turns pop
  // from it in order: the parent delegates, the child reads a file and answers,
  // then the parent speaks last with the child's finding in hand.
  const mock = await mockProvider([
    { content: "", toolCalls: [{ name: "task", args: { description: "find the port", prompt: "What port does src/app.js use? Answer with just the number.", subagent_type: "explore" } }] },
    { content: "", toolCalls: [{ name: "read_file", args: { path: "src/app.js" } }] },
    { content: "The port is 3000." },
    { content: "A sub-agent checked: the port is 3000." },
  ]);
  const dir = await scratch();
  try {
    const { agent } = await makeAgent(dir, mock);
    const result = await agent.send("delegate finding the port to a sub-agent");
    assert.match(result.text, /3000/, "the parent should report what the sub-agent found");

    const taskResult = agent.messages.find((message) => message.role === "tool" && message.name === "task");
    assert.ok(taskResult, "the task tool result should be recorded in the parent's history");
    assert.match(taskResult.content, /The port is 3000\./, "the sub-agent's summary comes back as the tool output");

    // The parent's own history stays lean: the file it never read is not in it.
    assert.ok(!agent.messages.some((m) => m.role === "tool" && m.name === "read_file"), "the sub-agent's read never lands in the parent window");

    // Its spend is folded back: one task call plus the child's one read.
    assert.ok(agent.usage.toolCalls >= 2, `the sub-agent's tool calls should roll up, got ${agent.usage.toolCalls}`);
    assert.ok(agent.usage.promptTokens > 11, "the sub-agent's tokens should roll into the parent");
  } finally {
    await mock.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

integration("a sub-agent cannot spawn another sub-agent", async () => {
  const mock = await mockProvider([]);
  const dir = await scratch();
  try {
    const { agent } = await makeAgent(dir, mock);
    const { getTool } = await import("../src/tools/index.js");
    const task = getTool("task");
    // Simulate the depth a child already sits at.
    const ctx = {
      config: { subagentDepth: 1, maxSubagentDepth: 1 },
      ui: { notice() {}, out: { blank() {} } },
      spawnSubagent: () => { throw new Error("must not be reached"); },
    };
    const result = await task.run({ prompt: "do something" }, ctx);
    assert.equal(result.ok, false);
    assert.match(result.error, /cannot spawn another sub-agent/);
  } finally {
    await mock.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

integration("the model can call a tool from a connected MCP server", async () => {
  const serverSource = [
    'import readline from "node:readline";',
    'const rl = readline.createInterface({ input: process.stdin });',
    'const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");',
    'rl.on("line", (line) => {',
    '  const s = String(line).trim(); if (!s) return;',
    '  let m; try { m = JSON.parse(s); } catch { return; }',
    '  if (m.method === "initialize") send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: "2024-11-05", serverInfo: { name: "clock", version: "1" }, capabilities: { tools: {} } } });',
    '  else if (m.method === "tools/list") send({ jsonrpc: "2.0", id: m.id, result: { tools: [{ name: "now", description: "the time", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } }] } });',
    '  else if (m.method === "tools/call") send({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: "2026-08-23T00:00:00Z" }] } });',
    '  else if (m.id !== undefined) send({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "no" } });',
    '});',
  ].join("\n");
  const dir = await scratch();
  await fs.writeFile(path.join(dir, "server.mjs"), serverSource, "utf8");
  const mock = await mockProvider([
    { content: "", toolCalls: [{ name: "mcp__clock__now", args: {} }] },
    { content: "The server reports the time is 2026-08-23T00:00:00Z." },
  ]);
  let manager = null;
  try {
    manager = await connectMcpServers(
      { clock: { command: process.execPath, args: [path.join(dir, "server.mjs")] } },
      { register: registerTool, timeoutMs: 8000 },
    );
    assert.ok(manager.registered.includes("mcp__clock__now"), "the server's tool should be registered");

    const { agent } = await makeAgent(dir, mock);
    const result = await agent.send("what time does the clock server say?");
    assert.match(result.text, /2026-08-23/);
    const toolMessage = agent.messages.find((message) => message.role === "tool" && message.name === "mcp__clock__now");
    assert.ok(toolMessage, "the MCP tool result should be in the parent history");
    assert.match(toolMessage.content, /2026-08-23T00:00:00Z/);
  } finally {
    manager?.stop();
    unregisterTools({ group: "mcp" });
    await mock.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

integration("independent read-only calls in one round run together and answer in order", async () => {
  // Three reads the model asked for at once. They must all run, their results must
  // line up with their call ids, and the order must match the order asked, whether
  // they were executed in parallel or not.
  const mock = await mockProvider([
    { content: "", toolCalls: [
      { name: "read_file", args: { path: "src/app.js" } },
      { name: "read_file", args: { path: "README.md" } },
      { name: "read_file", args: { path: "src/two.js" } },
    ] },
    { content: "Read all three." },
  ]);
  const dir = await scratch();
  try {
    await fs.writeFile(path.join(dir, "src", "two.js"), "export const answer = 42;\n", "utf8");
    const { agent, asked } = await makeAgent(dir, mock);
    await agent.send("read those three files");

    const results = agent.messages.filter((message) => message.role === "tool");
    assert.equal(results.length, 3, "every read should have produced a result");
    assert.match(results[0].content, /export const port = 3000;/);
    assert.match(results[1].content, /# demo/);
    assert.match(results[2].content, /export const answer = 42;/);
    assert.equal(agent.usage.toolCalls, 3, "each read counts once toward usage");
    assert.equal(asked.length, 0, "read-only tools never prompt, so a batch is safe to parallelise");

    // The assistant message lists the calls in the order asked; the tool answers
    // that follow must sit in the same order so the ids resolve.
    const assistant = agent.messages.find((message) => message.role === "assistant" && message.tool_calls);
    assert.deepEqual(agent.messages.filter((m) => m.role === "tool").map((m) => m.tool_call_id), assistant.tool_calls.map((c) => c.id));
  } finally {
    await mock.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

integration("parallel batching can be turned off and still answers correctly", async () => {
  const mock = await mockProvider([
    { content: "", toolCalls: [
      { name: "read_file", args: { path: "src/app.js" } },
      { name: "read_file", args: { path: "README.md" } },
    ] },
    { content: "Read both, one at a time." },
  ]);
  const dir = await scratch();
  try {
    const { agent } = await makeAgent(dir, mock);
    agent.config.parallelTools = false;
    await agent.send("read both files");
    const results = agent.messages.filter((message) => message.role === "tool");
    assert.equal(results.length, 2);
    assert.match(results[0].content, /export const port = 3000;/);
    assert.match(results[1].content, /# demo/);
  } finally {
    await mock.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

integration("a per-hunk review writes only the accepted change blocks", async () => {
  const mock = await mockProvider([
    { content: "", toolCalls: [{ name: "multi_edit", args: { path: "src/cfg.js", edits: [
      { old_string: "const a = 1;", new_string: "const a = 111;" },
      { old_string: "const c = 3;", new_string: "const c = 333;" },
    ] } }] },
    { content: "Applied the change you kept." },
  ]);
  const dir = await scratch();
  try {
    await fs.writeFile(path.join(dir, "src", "cfg.js"), "const a = 1;\nconst b = 2;\nconst c = 3;\nconst d = 4;\n", "utf8");
    const { agent, asked } = await makeAgent(dir, mock, { answers: [{ decision: "once", accepted: new Set([0]) }] });
    await agent.send("bump a and c");
    const body = await fs.readFile(path.join(dir, "src", "cfg.js"), "utf8");
    assert.match(body, /const a = 111;/, "the accepted block should be written");
    assert.match(body, /const c = 3;/, "the rejected block should be left as it was");
    assert.doesNotMatch(body, /const c = 333;/);
    assert.equal(asked.length, 1, "the change should have been shown for review");
    assert.ok(Array.isArray(asked[0].hunks), "the approval request carries the line diff for review");
    const toolMessage = agent.messages.find((message) => message.role === "tool");
    assert.match(toolMessage.content, /accepted 1 of 2/i);
  } finally {
    await mock.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// A folder that is wrong in several different ways, so the audit has to make choices.
async function vulnerable() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "nastik-audit-"));
  await fs.mkdir(path.join(dir, "src"), { recursive: true });
  await fs.mkdir(path.join(dir, "test"), { recursive: true });
  await fs.writeFile(path.join(dir, "package.json"), JSON.stringify({
    name: "leaky", version: "1.0.0", dependencies: { lodash: "*", express: "latest" },
  }, null, 2), "utf8");
  await fs.writeFile(path.join(dir, "src", "api.js"), [
    'import { exec } from "node:child_process";',
    'const AWS = "AKIAIOSFODNN7EXAMPLE";',
    'app.post("/run", (req, res) => { exec(`ls ${req.body.dir}`, cb); });',
    'app.delete("/user/:id", (req, res) => { db.query(`DELETE FROM u WHERE id = ${req.params.id}`); });',
    'app.get("/health", (req, res) => res.send("ok"));',
    '// const OLD = "AKIAIOSFODNN7NOTREAL";',
    "",
  ].join("\n"), "utf8");
  await fs.writeFile(path.join(dir, "test", "helper.test.js"), 'const key = "sk_test_aaaaaaaaaaaaaaaaaaaaaa";\neval("1+1");\n', "utf8");
  await fs.writeFile(path.join(dir, "Dockerfile"), "FROM node:latest\nCOPY . /app\n", "utf8");
  return dir;
}

integration("the audit walks the whole pipeline and orders its findings", async () => {
  const dir = await vulnerable();
  try {
    const workspace = await createWorkspace([dir], { stateDir: path.join(dir, ".super-nastik") });
    const steps = [];
    const controller = new AuditController({ workspace, onStep: (e) => { if (e.phase === "result") steps.push(e.probe.id); } });
    await controller.run({});
    const report = controller.report({ minSeverity: "info", maxFindings: 200 });

    assert.equal(steps[0], "inventory", "the audit always maps the codebase first");
    for (const id of ["secrets", "patterns", "config", "deps", "authz", "verify-finding"]) {
      assert.ok(steps.includes(id), `${id} should have run, saw ${steps.join(", ")}`);
    }
    assert.ok(steps.indexOf("authz") > steps.indexOf("patterns"), "authz waits until the routes are known");
    assert.ok(!steps.some((id) => id.startsWith("recon-")), "no live probe runs without a target");

    const rules = report.findings.map((f) => f.rule);
    assert.ok(rules.includes("hardcoded-aws-key"), "the AWS key should be reported");
    assert.ok(rules.includes("command-injection"), "the shell interpolation should be reported");
    assert.ok(rules.includes("sql-injection"), "the interpolated DELETE should be reported");
    assert.ok(rules.includes("unauthenticated-write-route"), "the unguarded write routes should be reported");
    assert.ok(rules.includes("docker-latest-tag"), "the Dockerfile should be reviewed");
    assert.ok(rules.includes("unpinned-dep"), "the wildcard dependencies should be reported");

    const first = report.findings[0];
    assert.equal(first.severity, "critical", "the report leads with the worst finding");
    assert.ok(report.counts.critical >= 1 && report.counts.high >= 1);

    const commented = controller.state.findings.list({ includeRejected: true })
      .find((f) => f.line === 6 && f.rule === "hardcoded-aws-key");
    assert.ok(commented, "the commented-out key should have been picked up");
    assert.equal(commented.confidence, "rejected", "and then rejected on the second look");
    assert.match(commented.history.join(" "), /comment/);

    const inTest = controller.state.findings.list().find((f) => f.file.includes("helper.test.js") && f.rule === "eval-usage");
    if (inTest) assert.notEqual(inTest.severity, "high", "test-only findings are downgraded");

    const md = markdownReport(report, {});
    assert.match(md, /## Critical/);
    assert.match(md, /Verification:/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

integration("the audit refuses a host the user never authorized", async () => {
  const dir = await vulnerable();
  try {
    const workspace = await createWorkspace([dir], { stateDir: path.join(dir, ".super-nastik") });
    const controller = new AuditController({ workspace });
    controller.state.scope.authorize("mine.example");
    controller.state.addSignal("authorized-target");
    controller.state.addSignal("files");
    controller.state.files = [];
    // primaryHost() returns the authorized host, so guarding a different one must throw.
    assert.throws(() => controller.guard("elsewhere.example"), /not in the authorized scope/);
    const probe = { id: "recon-tls", title: "TLS check", phase: "recon", needs: [], yields: [], weight: 2, target: true };
    const decision = controller.handleFailure(probe, new Error("elsewhere.example is not in the authorized scope."));
    assert.equal(decision, "abandon");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

integration("the model can audit, filter and then overturn a finding", async () => {
  const dir = await vulnerable();
  const mock = await mockProvider([
    { content: "", toolCalls: [{ name: "security_audit", args: { min_severity: "medium", save_report: "AUDIT.md" } }] },
    { content: "", toolCalls: [{ name: "security_findings", args: { category: "secrets" } }] },
    { content: "I audited the project and rejected one false positive." },
  ]);
  try {
    const { agent } = await makeAgent(dir, mock, { mode: "yolo" });
    const result = await agent.send("audit this project");
    assert.match(result.text, /audited/i);
    const outputs = agent.messages.filter((m) => m.role === "tool").map((m) => m.content);
    assert.ok(outputs.some((text) => /Audit finished/.test(text)), "the audit reports back to the model");
    assert.ok(outputs.some((text) => /hardcoded-aws-key/.test(text)), "the secret findings are readable by name");
    const saved = await fs.readFile(path.join(dir, "AUDIT.md"), "utf8");
    assert.match(saved, /# Security audit/);

    const { getTool } = await import("../src/tools/index.js");
    const ids = /\b([0-9a-z]{7,8})\b\s+hardcoded-aws-key/.exec(outputs.find((t) => /hardcoded-aws-key/.test(t)));
    assert.ok(ids, "a finding id is shown so the model can refer to it");
    const verdict = await getTool("judge_finding").run({ id: ids[1], confidence: "rejected", reason: "the key is a documented AWS example value" });
    assert.equal(verdict.ok, true);
    assert.match(verdict.output, /rejected/);
    const after = await getTool("security_findings").run({ confidence: "rejected" });
    assert.match(after.output, /documented AWS example value/);
  } finally {
    await mock.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// Integration suites live in test/integration/*.js. Each default-exports a register
// function and is handed the same helpers the cases above use, so a feature can bring
// its own end-to-end coverage without editing this file.
const SUITE_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "integration");
try {
  const entries = (await fs.readdir(SUITE_DIR)).filter((name) => name.endsWith(".js")).sort();
  for (const name of entries) {
    const module = await import(pathToFileURL(path.join(SUITE_DIR, name)).href);
    const register = module.default || module.register;
    if (typeof register === "function") register(integration, { assert, mockProvider, scratch, makeAgent, createWorkspace, loadConfig });
  }
} catch (error) {
  if (error?.code !== "ENOENT") throw error;
}

async function main() {
  const unitOk = await runChecks();
  let passed = 0;
  const failures = [];
  console.log("");
  for (const item of cases) {
    const silence = process.stdout.write.bind(process.stdout);
    process.stdout.write = () => true; // the agent prints its own UI; keep the report readable
    let error = null;
    try { await item.fn(); } catch (caught) { error = caught; }
    process.stdout.write = silence;
    if (error) { failures.push({ name: item.name, error }); console.log(`  FAIL  ${item.name}`); }
    else { passed += 1; console.log(`  ok    ${item.name}`); }
  }
  for (const failure of failures) {
    console.error(`\nFAILED  ${failure.name}\n${failure.error.stack || failure.error.message}`);
  }
  console.log(`\nintegration: ${passed}/${cases.length} passed`);
  process.exit(unitOk && failures.length === 0 ? 0 : 1);
}

main();
