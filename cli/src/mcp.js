// MCP client: connect to Model Context Protocol servers over stdio and expose
// their tools as ordinary Super Nastik tools, with zero runtime dependencies.
//
// The transport is JSON-RPC 2.0 framed as newline-delimited JSON — one message
// per line, no embedded newlines — which is what the MCP stdio transport uses.
// A server is any process that speaks it: a filesystem server, a database
// server, a company's own tool server. We spawn it, shake hands, list its
// tools, and register each one so the model can call it exactly like a built-in.
//
// Nothing here imports the agent or the tool registry, so there is no cycle: the
// caller hands us a `register` function and we hand back tool objects.

import { spawn } from "node:child_process";

const PROTOCOL_VERSION = "2024-11-05";
const CLIENT_INFO = { name: "super-nastik", version: "1.0.0" };

// One connection to one server. Owns the child process and the JSON-RPC plumbing.
export class McpClient {
  constructor(name, spec = {}) {
    this.name = String(name || "server");
    this.spec = spec;
    this.child = null;
    this.tools = [];
    this.serverInfo = null;
    this.nextId = 1;
    this.pending = new Map();
    this.buffer = "";
    this.alive = false;
    this.startError = "";
  }

  // Spawn the process, complete the handshake and enumerate the tools. Resolves
  // with the raw tool descriptors; throws with a readable reason if anything in
  // the sequence fails, so the manager can report one bad server without taking
  // the others down.
  async start({ timeoutMs = 15_000 } = {}) {
    const command = String(this.spec.command || "").trim();
    if (!command) throw new Error(`MCP server "${this.name}" has no command to run.`);

    const env = { ...process.env, ...(this.spec.env || {}) };
    try {
      this.child = spawn(command, Array.isArray(this.spec.args) ? this.spec.args : [], {
        cwd: this.spec.cwd || process.cwd(),
        env,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (error) {
      throw new Error(`could not start "${command}": ${error.message}`);
    }

    this.child.on("error", (error) => { this.startError = error.message; this.fail(error); });
    this.child.on("exit", (code) => { this.alive = false; this.fail(new Error(`server exited${code == null ? "" : ` with code ${code}`})`)); });
    this.child.stdout.setEncoding("utf8");
    this.child.stdout.on("data", (chunk) => this.onData(chunk));
    // stderr is a server's own log; keep the last of it for a diagnostic but do
    // not let it pollute the transcript.
    this.child.stderr.setEncoding("utf8");
    this.child.stderr.on("data", (chunk) => { this.startError = String(chunk).trim().slice(-400) || this.startError; });
    this.alive = true;

    const init = await this.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: { tools: {} },
      clientInfo: CLIENT_INFO,
    }, { timeoutMs });
    this.serverInfo = init?.serverInfo || null;
    // The spec requires this notification before any other request.
    this.notify("notifications/initialized");

    const list = await this.request("tools/list", {}, { timeoutMs });
    this.tools = Array.isArray(list?.tools) ? list.tools : [];
    return this.tools;
  }

  onData(chunk) {
    this.buffer += chunk;
    let index;
    while ((index = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      if (!line) continue;
      let message;
      try { message = JSON.parse(line); } catch { continue; }
      this.onMessage(message);
    }
  }

  onMessage(message) {
    // A response to something we asked.
    if (message.id !== undefined && (message.result !== undefined || message.error !== undefined)) {
      const waiter = this.pending.get(message.id);
      if (!waiter) return;
      this.pending.delete(message.id);
      if (message.error) waiter.reject(new Error(message.error.message || `error ${message.error.code}`));
      else waiter.resolve(message.result);
      return;
    }
    // A request or notification from the server. We implement no server-callable
    // methods, so a request gets a polite "method not found"; notifications are
    // ignored. Either way the loop stays alive.
    if (message.id !== undefined && message.method) {
      this.send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "method not found" } });
    }
  }

  request(method, params, { timeoutMs = 15_000 } = {}) {
    if (!this.alive) return Promise.reject(new Error("the server is not running"));
    const id = this.nextId++;
    const payload = { jsonrpc: "2.0", id, method, params };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.has(id)) { this.pending.delete(id); reject(new Error(`"${method}" timed out after ${timeoutMs}ms`)); }
      }, timeoutMs);
      if (timer.unref) timer.unref();
      this.pending.set(id, {
        resolve: (value) => { clearTimeout(timer); resolve(value); },
        reject: (error) => { clearTimeout(timer); reject(error); },
      });
      this.send(payload);
    });
  }

  notify(method, params) {
    if (!this.alive) return;
    this.send({ jsonrpc: "2.0", method, params });
  }

  send(object) {
    try { this.child?.stdin?.write(`${JSON.stringify(object)}\n`); } catch { /* the exit handler will surface it */ }
  }

  // Invoke one tool and normalise the reply to text the model can read.
  async callTool(toolName, args, { timeoutMs = 120_000 } = {}) {
    const result = await this.request("tools/call", { name: toolName, arguments: args || {} }, { timeoutMs });
    const parts = Array.isArray(result?.content) ? result.content : [];
    const text = parts
      .map((part) => {
        if (part?.type === "text") return part.text;
        if (part?.type === "resource") return part.resource?.text || `[resource ${part.resource?.uri || ""}]`;
        if (part?.type === "image") return `[image ${part.mimeType || ""}]`;
        return part?.text || "";
      })
      .filter(Boolean)
      .join("\n");
    return { text: text || "(the tool returned no content)", isError: Boolean(result?.isError) };
  }

  fail(error) {
    for (const waiter of this.pending.values()) waiter.reject(error);
    this.pending.clear();
  }

  stop() {
    this.alive = false;
    this.fail(new Error("the client was stopped"));
    try { this.child?.kill(); } catch { /* already gone */ }
    this.child = null;
  }
}

// Convert one server's tool descriptors into Super Nastik tool objects. Names are
// prefixed `mcp__<server>__<tool>` so two servers can each expose a "search" tool
// without colliding, and so the model can see at a glance where a tool comes from.
export function toolsForClient(client) {
  return (client.tools || []).map((descriptor) => {
    const bare = String(descriptor.name || "tool");
    const readOnly = descriptor.annotations?.readOnlyHint === true;
    return {
      name: `mcp__${client.name}__${bare}`,
      title: bare,
      group: "mcp",
      // A server tool can do anything, so it needs approval unless it declares
      // itself read-only. That mirrors how the built-in exec tools behave.
      risk: readOnly ? "safe" : "exec",
      server: client.name,
      description: `[${client.name}] ${descriptor.description || `the ${bare} tool from the ${client.name} MCP server`}`,
      parameters: descriptor.inputSchema && typeof descriptor.inputSchema === "object"
        ? descriptor.inputSchema
        : { type: "object", properties: {} },
      summarize: () => `${client.name}: ${bare}`,
      async run(args, ctx) {
        if (this.risk !== "safe") {
          const decision = await ctx.approve({
            kind: "exec",
            key: `mcp:${client.name}`,
            readOnly: false,
            title: `Run ${bare} on the ${client.name} MCP server`,
            detail: `${bare}(${summariseArgs(args)})`,
          });
          if (decision === "deny") {
            const message = `The user denied running ${bare}. Do not retry it; ask them or take another route.`;
            return { ok: false, summary: "denied", output: message, error: message };
          }
        }
        try {
          const { text, isError } = await client.callTool(bare, args, { timeoutMs: Number(ctx.config?.commandTimeoutMs) || 120_000 });
          return { ok: !isError, summary: isError ? "server reported an error" : "ok", output: text, error: isError ? text : undefined };
        } catch (error) {
          return { ok: false, summary: "failed", output: error.message, error: error.message };
        }
      },
    };
  });
}

function summariseArgs(args) {
  if (!args || typeof args !== "object") return "";
  const flat = JSON.stringify(args);
  return flat.length > 200 ? `${flat.slice(0, 199)}…` : flat;
}

// Start every configured server, register their tools, and hand back a handle the
// REPL can query and shut down. One failing server is reported and skipped, never
// fatal — a coding session must survive a misconfigured connector.
export async function connectMcpServers(servers, { register, timeoutMs = 15_000 } = {}) {
  const entries = Object.entries(servers || {}).filter(([, spec]) => spec && spec.disabled !== true);
  const clients = [];
  const notes = [];
  const registered = [];

  for (const [name, spec] of entries) {
    const client = new McpClient(name, spec);
    try {
      await client.start({ timeoutMs });
      const tools = toolsForClient(client);
      for (const tool of tools) { register?.(tool); registered.push(tool.name); }
      clients.push(client);
      notes.push({ name, ok: true, count: tools.length, tools: tools.map((tool) => tool.name) });
    } catch (error) {
      client.stop();
      notes.push({ name, ok: false, error: client.startError || error.message });
    }
  }

  return {
    clients,
    notes,
    registered,
    status() {
      return clients.map((client) => ({
        name: client.name,
        alive: client.alive,
        tools: client.tools.map((tool) => tool.name),
        info: client.serverInfo,
      }));
    },
    stop() { for (const client of clients) client.stop(); },
  };
}

export default { McpClient, toolsForClient, connectMcpServers };
