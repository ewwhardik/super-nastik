// The provider layer: the four wire protocols, the plumbing they share (streaming,
// retries, error text, usage) and one real request driven over a local HTTP server.
import http from "node:http";
import {
  CONTEXT_WINDOWS,
  PROTOCOLS,
  RETRY_STATUS,
  anthropicWire,
  buildAnthropicBody,
  buildGeminiBody,
  buildOpenAIBody,
  capabilitiesFor,
  contextWindowFor,
  createProvider,
  createStreamParser,
  explainFailure,
  geminiSchema,
  geminiWire,
  isReasoningModel,
  looksLikeToolRejection,
  normalizeUsage,
  openaiWire,
  relaxBody,
  retryAfterMs,
  retryPlan,
  toAnthropicTools,
  toGeminiTools,
} from "../../src/providers.js";

// One tool definition in the shape the registry produces, carrying the JSON Schema
// keywords Gemini refuses so the translation has something real to strip.
const READ_FILE = {
  type: "function",
  function: {
    name: "read_file",
    description: "Read a text file from an attached folder.",
    parameters: {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "object",
      additionalProperties: false,
      title: "read_file arguments",
      properties: {
        path: { type: "string", description: "Where the file is." },
        offset: { type: "integer", minimum: 0, default: 0, description: "First line." },
        mode: { type: ["string", "null"], enum: ["text", "bytes"] },
        globs: { type: "array", items: { type: "string" }, uniqueItems: true },
      },
      required: ["path"],
    },
  },
};

const NO_ARGS = {
  type: "function",
  function: { name: "list_todos", description: "List the current plan.", parameters: { type: "object", properties: {} } },
};

const GEMINI_SCHEMA_KEYS = new Set(["type", "description", "enum", "nullable", "items", "properties", "required"]);

function geminiSchemaKeys(schema, found = []) {
  for (const key of Object.keys(schema || {})) {
    found.push(key);
    if (key === "items") geminiSchemaKeys(schema.items, found);
    if (key === "properties") for (const child of Object.values(schema.properties)) geminiSchemaKeys(child, found);
  }
  return found;
}

// A parser plus the events it produced, so a test can read both.
function parserProbe(mode = "sse") {
  const events = [];
  const finished = { done: false };
  const parser = createStreamParser({ mode, onEvent: (event) => events.push(event), onDone: () => { finished.done = true; } });
  return { parser, events, finished };
}

const sse = (payloads) => payloads.map((payload) => `data: ${JSON.stringify(payload)}\n\n`).join("");

// A throwaway HTTP server on a free port. Every request body is recorded so the test
// can assert what actually went over the wire, and the server is always closed.
async function withServer(handler, fn) {
  const seen = [];
  const server = http.createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => { body += chunk; });
    request.on("end", () => {
      let parsed = null;
      try { parsed = body ? JSON.parse(body) : null; } catch { parsed = { _raw: body }; }
      seen.push({ path: request.url, method: request.method, headers: request.headers, body: parsed });
      handler({ request, response, body: parsed, count: seen.length });
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  try {
    return await fn({ origin, seen });
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
}

function streamReply(response, text, type = "text/event-stream") {
  response.writeHead(200, { "Content-Type": type, "Cache-Control": "no-cache" });
  // Written in two pieces on purpose: a real socket rarely hands over whole lines.
  const cut = Math.floor(text.length / 3);
  response.write(text.slice(0, cut));
  response.end(text.slice(cut));
}

export default function register(test, { assert }) {
  // ─── request bodies, one protocol at a time ───────────────────────────────────

  test("the four protocols the factory knows are the four the presets can ask for", () => {
    assert.deepEqual(PROTOCOLS, ["ollama", "openai", "anthropic", "gemini"]);
    for (const kind of PROTOCOLS) {
      const provider = createProvider({ kind, baseUrl: "http://127.0.0.1:1", model: "m" });
      assert.equal(provider.kind, kind, `${kind} should build its own adapter`);
      assert.equal(typeof provider.chat, "function");
    }
  });

  test("an unknown protocol falls back to the OpenAI-compatible adapter rather than failing", () => {
    assert.equal(createProvider({ kind: "something-new", baseUrl: "http://127.0.0.1:1" }).kind, "openai");
  });

  test("Ollama is sent its own options block, keep-alive and tool results by name", async () => {
    const ndjson = [
      { message: { content: "Looking" } },
      { message: { content: " now" } },
      { message: { role: "assistant", tool_calls: [{ function: { name: "list_dir", arguments: { path: "." } } }] } },
      { done: true, done_reason: "stop", prompt_eval_count: 30, eval_count: 12, total_duration: 1_500_000_000 },
    ].map((event) => `${JSON.stringify(event)}\n`).join("");

    await withServer(({ response }) => streamReply(response, ndjson, "application/x-ndjson"), async ({ origin, seen }) => {
      const provider = createProvider({
        kind: "ollama", provider: "ollama", baseUrl: origin, model: "nastik-pico:base",
        numCtx: 8192, keepAlive: "5m", temperature: 0.1, topP: 0.5, maxTokens: 256, retryAttempts: 1,
      });
      const streamed = [];
      const reply = await provider.chat({
        messages: [
          { role: "system", content: "be brief" },
          { role: "user", content: "what is here?" },
          { role: "tool", tool_call_id: "t1", name: "list_dir", content: "one file" },
        ],
        tools: [READ_FILE],
        onText: (chunk) => streamed.push(chunk),
      });

      assert.equal(seen[0].path, "/api/chat");
      const body = seen[0].body;
      assert.equal(body.stream, true);
      assert.equal(body.keep_alive, "5m");
      assert.deepEqual(body.options, { temperature: 0.1, top_p: 0.5, num_ctx: 8192, num_predict: 256 });
      assert.equal(body.messages[0].role, "system", "Ollama keeps the system turn in the list");
      assert.equal(body.messages[2].tool_name, "list_dir", "a tool result names the tool it answers");
      assert.equal(body.tools.length, 1, "native tool schemas go through untouched");

      assert.equal(reply.text, "Looking now");
      assert.deepEqual(streamed, ["Looking", " now"]);
      assert.equal(reply.toolCalls[0].name, "list_dir");
      assert.deepEqual(reply.toolCalls[0].args, { path: "." });
      assert.ok(reply.toolCalls[0].id, "a call with no id from the server still gets one");
      assert.equal(reply.finishReason, "stop");
      assert.equal(reply.usage.promptTokens, 30);
      assert.equal(reply.usage.completionTokens, 12);
      assert.equal(reply.usage.durationMs, 1500);
    });
  });

  test("an OpenAI-compatible request asks for usage with its stream and offers the tools", () => {
    const body = buildOpenAIBody({
      messages: [
        { role: "system", content: "be brief" },
        { role: "user", content: "read it" },
        { role: "assistant", content: "", tool_calls: [{ id: "c1", name: "read_file", args: { path: "a.js" } }] },
        { role: "tool", tool_call_id: "c1", content: "the file" },
      ],
      model: "gpt-4o-mini",
      tools: [READ_FILE],
      config: { temperature: 0.3, topP: 0.8, maxTokens: 512 },
    });
    assert.equal(body.stream, true);
    assert.deepEqual(body.stream_options, { include_usage: true });
    assert.equal(body.temperature, 0.3);
    assert.equal(body.top_p, 0.8);
    assert.equal(body.max_tokens, 512);
    assert.equal(body.tool_choice, "auto");
    assert.equal(body.parallel_tool_calls, true);
    assert.equal(body.messages[0].role, "system", "the system turn stays in the message list");
    assert.equal(body.messages[2].tool_calls[0].type, "function");
    assert.equal(body.messages[2].tool_calls[0].function.arguments, '{"path":"a.js"}', "arguments travel as a JSON string");
    assert.equal(body.messages[3].tool_call_id, "c1");
  });

  test("a reasoning model is spared the fields it rejects and given a completion cap instead", () => {
    const body = buildOpenAIBody({ messages: [{ role: "user", content: "think" }], model: "gpt-5", config: { maxTokens: 4096, thinking: true } });
    assert.equal(body.temperature, undefined);
    assert.equal(body.top_p, undefined);
    assert.equal(body.max_tokens, undefined);
    assert.equal(body.max_completion_tokens, 4096);
    assert.equal(body.reasoning_effort, "medium");
    assert.equal(isReasoningModel("o3-mini"), true);
    assert.equal(isReasoningModel("openai/o1"), true);
    assert.equal(isReasoningModel("gpt-4o-mini"), false, "a 4o model is not an o-series model");
  });

  test("Anthropic gets the system prompt as its own field and tool use as content blocks", () => {
    const body = buildAnthropicBody({
      messages: [
        { role: "system", content: "be careful" },
        { role: "user", content: "read it" },
        { role: "assistant", content: "on it", tool_calls: [{ id: "t1", name: "read_file", args: { path: "a.js" } }] },
        { role: "tool", tool_call_id: "t1", content: "the file" },
      ],
      model: "claude-sonnet-4-5",
      tools: [READ_FILE],
      config: { promptCache: false, maxTokens: 2048 },
    });
    assert.equal(body.system, "be careful", "the system prompt never appears as a message");
    assert.ok(body.messages.every((message) => message.role !== "system"));
    assert.equal(body.max_tokens, 2048);
    assert.equal(body.stream, true);
    const assistant = body.messages[1];
    assert.equal(assistant.content[0].type, "text");
    assert.equal(assistant.content[1].type, "tool_use");
    assert.deepEqual(assistant.content[1].input, { path: "a.js" });
    assert.equal(body.messages[2].role, "user", "a tool result is carried by a user turn");
    assert.equal(body.messages[2].content[0].type, "tool_result");
    assert.equal(body.tools[0].name, "read_file");
    assert.equal(body.tools[0].input_schema.type, "object");
  });

  test("consecutive tool results join one Anthropic user turn instead of starting two", () => {
    const { system, wire } = anthropicWire([
      { role: "system", content: "first" },
      { role: "system", content: "second" },
      { role: "user", content: "go" },
      { role: "assistant", content: "", tool_calls: [{ id: "a", name: "grep", args: {} }, { id: "b", name: "grep", args: {} }] },
      { role: "tool", tool_call_id: "a", content: "one" },
      { role: "tool", tool_call_id: "b", content: "two" },
    ]);
    assert.equal(system, "first\n\nsecond", "several system turns are joined");
    assert.equal(wire.length, 3);
    assert.equal(wire[2].content.length, 2, "both results ride on the same user turn");
    assert.deepEqual(wire[2].content.map((block) => block.tool_use_id), ["a", "b"]);
  });

  test("extended thinking replaces the temperature and stays inside the token cap", () => {
    const body = buildAnthropicBody({
      messages: [{ role: "user", content: "think" }],
      model: "claude-sonnet-4-5",
      config: { thinking: true, maxTokens: 8192, thinkingBudget: -1 },
    });
    assert.equal(body.thinking.type, "enabled");
    assert.ok(body.thinking.budget_tokens >= 1024);
    assert.ok(body.thinking.budget_tokens < body.max_tokens, "the budget has to fit inside max_tokens");
    assert.equal(body.temperature, undefined, "Anthropic refuses a temperature while thinking");
  });

  test("Gemini gets contents with parts, its own system instruction and function declarations", () => {
    const body = buildGeminiBody({
      messages: [
        { role: "system", content: "be careful" },
        { role: "user", content: "read it" },
        { role: "assistant", content: "on it", tool_calls: [{ id: "t1", name: "read_file", args: { path: "a.js" } }] },
        { role: "tool", tool_call_id: "t1", content: "the file" },
      ],
      model: "gemini-2.5-flash",
      tools: [READ_FILE],
      config: { temperature: 0.4, topP: 0.7, maxTokens: 1024 },
    });
    assert.equal(body.systemInstruction.parts[0].text, "be careful");
    assert.ok(body.contents.every((turn) => turn.role !== "system"));
    assert.equal(body.contents[0].role, "user");
    assert.equal(body.contents[0].parts[0].text, "read it");
    assert.equal(body.contents[1].role, "model", "Gemini calls the assistant the model");
    assert.equal(body.contents[1].parts[1].functionCall.name, "read_file");
    assert.equal(body.contents[2].parts[0].functionResponse.name, "read_file", "a result names the call it answers");
    assert.equal(body.tools[0].functionDeclarations[0].name, "read_file");
    assert.equal(body.toolConfig.functionCallingConfig.mode, "AUTO");
    assert.equal(body.generationConfig.temperature, 0.4);
    assert.equal(body.generationConfig.topP, 0.7);
    assert.equal(body.generationConfig.maxOutputTokens, 1024);
    assert.equal(body.generationConfig.thinkingConfig, undefined);
  });

  test("two user turns in a row are merged for Gemini, which will not take them separately", () => {
    const { contents, systemInstruction } = geminiWire([
      { role: "user", content: "first" },
      { role: "user", content: "second" },
    ]);
    assert.equal(systemInstruction, null, "no system turn means no instruction field");
    assert.equal(contents.length, 1);
    assert.deepEqual(contents[0].parts.map((part) => part.text), ["first", "second"]);
  });

  test("asking Gemini to think adds a thinking config and leaves the budget to it by default", () => {
    const body = buildGeminiBody({ messages: [{ role: "user", content: "hi" }], model: "gemini-2.5-pro", config: { thinking: true } });
    assert.deepEqual(body.generationConfig.thinkingConfig, { includeThoughts: true, thinkingBudget: -1 });
    assert.equal(body.generationConfig.maxOutputTokens, undefined, "an unset cap is left out rather than sent as -1");
    assert.equal(body.tools, undefined, "no tools means no tools field at all");
  });

  test("tool schemas become the Anthropic shape, and a tool with no parameters still gets one", () => {
    const mapped = toAnthropicTools([READ_FILE, NO_ARGS]);
    assert.deepEqual(Object.keys(mapped[0]), ["name", "description", "input_schema"]);
    assert.equal(mapped[0].input_schema.properties.path.type, "string", "Anthropic takes JSON Schema as it is");
    assert.deepEqual(mapped[1].input_schema, { type: "object", properties: {} });
    assert.equal(toAnthropicTools([]), null);
    assert.equal(toAnthropicTools(undefined), null);
  });

  test("Gemini declarations keep only the schema keywords Gemini accepts, with upper-case types", () => {
    const mapped = geminiSchema(READ_FILE.function.parameters);
    assert.equal(mapped.type, "OBJECT");
    assert.equal(mapped.properties.path.type, "STRING");
    assert.equal(mapped.properties.offset.type, "INTEGER");
    assert.equal(mapped.properties.globs.type, "ARRAY");
    assert.equal(mapped.properties.globs.items.type, "STRING");
    assert.deepEqual(mapped.required, ["path"]);
    for (const key of geminiSchemaKeys(mapped)) {
      assert.ok(GEMINI_SCHEMA_KEYS.has(key), `Gemini would reject "${key}"`);
    }
  });

  test("a nullable union type becomes one type plus a nullable flag for Gemini", () => {
    const mapped = geminiSchema(READ_FILE.function.parameters).properties.mode;
    assert.equal(mapped.type, "STRING");
    assert.equal(mapped.nullable, true);
    assert.deepEqual(mapped.enum, ["text", "bytes"]);
  });

  test("a Gemini tool that takes no arguments is declared without an empty parameters object", () => {
    const [readFile, listTodos] = toGeminiTools([READ_FILE, NO_ARGS]);
    assert.ok(readFile.parameters, "a tool with arguments declares them");
    assert.equal(listTodos.parameters, undefined, "an empty OBJECT would be rejected, so it is left out");
    assert.equal(listTodos.description, "List the current plan.");
    assert.equal(toGeminiTools([]), null);
  });

  test("the OpenAI message wire keeps a plain turn plain", () => {
    const wire = openaiWire([{ role: "user", content: "hi" }, { role: "assistant", content: "hello" }]);
    assert.deepEqual(wire, [{ role: "user", content: "hi" }, { role: "assistant", content: "hello" }]);
  });

  // ─── streaming ────────────────────────────────────────────────────────────────

  test("an event split across two writes is still read once, whole", () => {
    const probe = parserProbe();
    probe.parser.push('data: {"choices":[{"delta":{"content":"hal');
    assert.deepEqual(probe.events, [], "nothing is decided until the line ends");
    probe.parser.push('f and half"}}]}\n\n');
    assert.equal(probe.events.length, 1);
    assert.equal(probe.events[0].choices[0].delta.content, "half and half");
  });

  test("a payload spread over several data lines is joined before it is parsed", () => {
    const probe = parserProbe();
    probe.parser.push('data: {"a":\ndata: 1}\n\n');
    assert.deepEqual(probe.events, [{ a: 1 }]);
  });

  test("the done sentinel ends the stream instead of being parsed as JSON", () => {
    const probe = parserProbe();
    probe.parser.push(`${sse([{ n: 1 }])}data: [DONE]\n\n`);
    assert.deepEqual(probe.events, [{ n: 1 }]);
    assert.equal(probe.finished.done, true);
    assert.equal(probe.parser.done, true);
  });

  test("Ollama's newline-delimited JSON is read a line at a time, split writes included", () => {
    const probe = parserProbe("ndjson");
    probe.parser.push('{"message":{"content":"one"}}\n{"message":{"co');
    assert.equal(probe.events.length, 1);
    probe.parser.push('ntent":"two"}}\n');
    assert.equal(probe.events.length, 2);
    assert.equal(probe.events[1].message.content, "two");
  });

  test("a malformed line is skipped rather than thrown, and the next event still arrives", () => {
    const probe = parserProbe();
    assert.doesNotThrow(() => probe.parser.push("data: {this is not json}\n\n"));
    probe.parser.push(sse([{ good: true }]));
    assert.deepEqual(probe.events, [{ good: true }]);

    const ndjson = parserProbe("ndjson");
    assert.doesNotThrow(() => ndjson.parser.push("half a thought\n"));
    ndjson.parser.push('{"ok":1}\n');
    assert.deepEqual(ndjson.events, [{ ok: 1 }]);
  });

  test("keep-alive comments and carriage returns are ignored, and end flushes the last event", () => {
    const probe = parserProbe();
    probe.parser.push(": ping\r\n\r\n");
    assert.deepEqual(probe.events, []);
    probe.parser.push('data: {"last":true}');
    assert.deepEqual(probe.events, [], "a stream that stops without a blank line still owes one event");
    probe.parser.end();
    assert.deepEqual(probe.events, [{ last: true }]);
  });

  // ─── retries ──────────────────────────────────────────────────────────────────

  test("Retry-After is honoured whether it says seconds or names a moment", () => {
    const now = Date.parse("2026-01-01T00:00:00Z");
    assert.equal(retryAfterMs({ "retry-after": "2" }, now), 2000);
    assert.equal(retryAfterMs({ "retry-after": "0" }, now), 0);
    assert.equal(retryAfterMs(new Headers({ "retry-after": "3" }), now), 3000, "a real Headers object works too");
    assert.equal(retryAfterMs({ "retry-after": new Date(now + 5000).toUTCString() }, now), 5000);
    assert.equal(retryAfterMs({ "retry-after": new Date(now - 5000).toUTCString() }, now), 0, "a moment already past means no wait");
    assert.equal(retryAfterMs({ "retry-after": "soon please" }, now), 0);
    assert.equal(retryAfterMs(null, now), 0);
  });

  test("every status the layer calls retryable is retried, and a client mistake never is", () => {
    for (const status of RETRY_STATUS) {
      const plan = retryPlan({ status, attempt: 1, attempts: 3, base: 10 });
      assert.equal(plan.retry, true, `${status} should be tried again`);
      assert.ok(plan.waitMs > 0, `${status} should wait before the next attempt`);
    }
    for (const status of [400, 401, 403, 404, 422]) {
      const plan = retryPlan({ status, attempt: 1, attempts: 3 });
      assert.equal(plan.retry, false, `${status} will not change on a second attempt`);
      assert.match(plan.reason, new RegExp(`${status} is not retryable`));
    }
  });

  test("a dropped connection is worth another attempt, but only until the attempts run out", () => {
    assert.equal(retryPlan({ status: 0, attempt: 1, attempts: 3, base: 10 }).retry, true);
    const spent = retryPlan({ status: 429, attempt: 3, attempts: 3 });
    assert.equal(spent.retry, false);
    assert.equal(spent.reason, "out of attempts");
    assert.equal(spent.waitMs, 0);
  });

  test("a provider that asks for a specific wait gets it, capped so a wrong header cannot hang us", () => {
    const asked = retryPlan({ status: 429, headers: { "retry-after": "5" }, attempt: 1, attempts: 3 });
    assert.equal(asked.waitMs, 5000);
    assert.match(asked.reason, /asked us to wait/);
    const absurd = retryPlan({ status: 429, headers: { "retry-after": "3600" }, attempt: 1, attempts: 3 });
    assert.equal(absurd.waitMs, 60_000, "an hour is clamped to a minute");
    const backoff = retryPlan({ status: 503, attempt: 3, attempts: 5, base: 1000 });
    assert.ok(backoff.waitMs >= 4000, "the wait grows with each attempt");
    assert.equal(backoff.reason, "exponential backoff");
  });

  // ─── error text ───────────────────────────────────────────────────────────────

  test("a refused key names the provider and the environment variable to set", () => {
    const message = explainFailure({ status: 401, statusText: "Unauthorized", label: "Groq", keyEnv: "GROQ_API_KEY" });
    assert.match(message, /^Groq/);
    assert.match(message, /Set GROQ_API_KEY in your environment/);
    assert.match(message, /health/, "and points at the command that checks it");
  });

  test("a provider with no environment variable is pointed at the config command instead", () => {
    const message = explainFailure({ status: 401, label: "LM Studio", keyEnv: "" });
    assert.match(message, /\/config apiKey/);
    assert.ok(!message.includes("undefined"));
  });

  test("a 404 blames the endpoint and the model by name, which is what is usually wrong", () => {
    const message = explainFailure({
      status: 404, statusText: "Not Found", label: "OpenRouter",
      baseUrl: "https://openrouter.ai/api/v1", model: "qwen/qwen3-codr",
      detail: "No endpoints found for qwen/qwen3-codr",
    });
    assert.match(message, /OpenRouter/);
    assert.match(message, /baseUrl "https:\/\/openrouter\.ai\/api\/v1"/);
    assert.match(message, /model "qwen\/qwen3-codr"/);
    assert.match(message, /No endpoints found/, "the provider's own words are kept as a note");
  });

  test("each failure a user can act on says what to change, and a server fault says to wait", () => {
    assert.match(explainFailure({ status: 400, label: "X", model: "m" }), /malformed/);
    assert.match(explainFailure({ status: 403, label: "X", model: "m" }), /may lack access/);
    assert.match(explainFailure({ status: 413, label: "X" }), /Lower numCtx or maxTokens/);
    assert.match(explainFailure({ status: 429, label: "X" }), /rate limiting/);
    assert.match(explainFailure({ status: 503, statusText: "Service Unavailable", label: "X" }), /on its side.*Retrying/);
    assert.match(explainFailure({ status: 418, statusText: "Teapot", label: "X" }), /returned 418 Teapot/);
  });

  test("a complaint about the tools field is recognised, and an unrelated one is not", () => {
    for (const detail of [
      "tools is not supported by this model",
      "Unrecognized request argument supplied: tools",
      "functionDeclarations: unexpected field",
      "This model does not support function_call",
      "Extra inputs are not permitted: tools",
    ]) {
      assert.equal(looksLikeToolRejection(detail), true, `should be read as a tool refusal: ${detail}`);
    }
    for (const detail of ["rate limit exceeded", "invalid temperature: must be <= 2", "", null, "tool call executed"]) {
      assert.equal(looksLikeToolRejection(detail), false, `should not be read as a tool refusal: ${detail}`);
    }
  });

  test("a body is relaxed one rejected field at a time, and tools give way to the text protocol", () => {
    const original = buildOpenAIBody({ messages: [{ role: "user", content: "hi" }], model: "some-local-model", tools: [READ_FILE], config: { maxTokens: 100 } });

    const noUsage = relaxBody(original, "Unknown parameter: stream_options");
    assert.equal(noUsage.dropped, "stream_options");
    assert.equal(noUsage.body.stream_options, undefined);
    assert.ok(noUsage.body.tools, "nothing else is given up while one field explains the failure");
    assert.ok(original.stream_options, "the original body is left alone");

    const noParallel = relaxBody(noUsage.body, "parallel_tool_calls is not supported");
    assert.equal(noParallel.dropped, "parallel_tool_calls");

    const noTools = relaxBody(noParallel.body, "tools is not supported by this model");
    assert.equal(noTools.dropped, "tools");
    assert.equal(noTools.body.tools, undefined);
    assert.equal(noTools.body.tool_choice, undefined, "the choice hint goes with the schemas");

    const noSampling = relaxBody(noTools.body, "temperature is not supported for this model");
    assert.equal(noSampling.dropped, "temperature");
    assert.equal(noSampling.body.top_p, undefined);

    const renamedCap = relaxBody(noSampling.body, "Use max_completion_tokens instead of max_tokens");
    assert.equal(renamedCap.body.max_completion_tokens, 100);
    assert.equal(renamedCap.body.max_tokens, undefined);

    assert.equal(relaxBody(renamedCap.body, "the model is overloaded"), null, "nothing left to give up is said plainly");
  });

  // ─── usage ────────────────────────────────────────────────────────────────────

  test("OpenAI usage carries cached and reasoning tokens inside the totals that were billed", () => {
    const usage = normalizeUsage({
      prompt_tokens: 1200,
      completion_tokens: 340,
      total_tokens: 1540,
      prompt_tokens_details: { cached_tokens: 900 },
      completion_tokens_details: { reasoning_tokens: 120 },
    }, "openai");
    assert.equal(usage.promptTokens, 1200);
    assert.equal(usage.completionTokens, 340);
    assert.equal(usage.cachedTokens, 900, "a cache hit was still part of the prompt");
    assert.equal(usage.reasoningTokens, 120);
    assert.equal(usage.totalTokens, 1540);
  });

  test("DeepSeek's own name for a cache hit is read as the same number", () => {
    assert.equal(normalizeUsage({ prompt_tokens: 10, prompt_cache_hit_tokens: 8 }, "openai").cachedTokens, 8);
  });

  test("Anthropic cache reads and writes are added to the prompt they belonged to", () => {
    const usage = normalizeUsage({
      input_tokens: 10, cache_read_input_tokens: 900, cache_creation_input_tokens: 90, output_tokens: 40,
    }, "anthropic");
    assert.equal(usage.promptTokens, 1000, "the fresh, the cached and the written tokens were all processed");
    assert.equal(usage.completionTokens, 40);
    assert.equal(usage.cachedTokens, 900);
    assert.equal(usage.cacheReadTokens, 900);
    assert.equal(usage.cacheWriteTokens, 90);
    assert.equal(usage.totalTokens, 1040);
  });

  test("Gemini thoughts are counted as output, and its cached content as prompt", () => {
    const usage = normalizeUsage({
      promptTokenCount: 500, candidatesTokenCount: 40, thoughtsTokenCount: 60,
      cachedContentTokenCount: 200, totalTokenCount: 600,
    }, "gemini");
    assert.equal(usage.promptTokens, 500);
    assert.equal(usage.completionTokens, 100, "thinking is output the user paid for");
    assert.equal(usage.reasoningTokens, 60);
    assert.equal(usage.cachedTokens, 200);
    assert.equal(usage.totalTokens, 600, "the provider's own total is trusted when it sends one");
  });

  test("Ollama's eval counts become the same two numbers as every hosted provider", () => {
    const usage = normalizeUsage({ prompt_eval_count: 300, eval_count: 25 }, "ollama");
    assert.equal(usage.promptTokens, 300);
    assert.equal(usage.completionTokens, 25);
    assert.equal(usage.totalTokens, 325, "a provider that sends no total gets one added up");
  });

  test("a turn that reported no usage reads as zero everywhere rather than as undefined", () => {
    for (const kind of PROTOCOLS) {
      const usage = normalizeUsage(null, kind);
      assert.deepEqual(usage, { promptTokens: 0, completionTokens: 0, cachedTokens: 0, reasoningTokens: 0, totalTokens: 0 }, `${kind} should start at zero`);
    }
  });

  // ─── capabilities ─────────────────────────────────────────────────────────────

  test("a local model's window is the one the user loaded it with, not a guess from its name", () => {
    const config = { kind: "ollama", provider: "ollama", model: "qwen2.5-coder:7b", numCtx: 8192 };
    assert.equal(contextWindowFor(config), 8192);
    const capabilities = capabilitiesFor(config);
    assert.equal(capabilities.maxContext, 8192);
    assert.equal(capabilities.supportsTools, true);
    assert.equal(capabilities.supportsParallelTools, false, "a local model answers one call at a time");
    assert.equal(capabilities.supportsCaching, false, "there is nothing to bill, so nothing to cache");
    assert.equal(contextWindowFor({ kind: "ollama", provider: "ollama" }), 16_384, "an unset numCtx falls back to the default");
  });

  test("a hosted OpenAI model is matched by name, and prompt caching is assumed", () => {
    const capabilities = capabilitiesFor({ kind: "openai", provider: "openai", model: "gpt-4o-mini" });
    assert.equal(capabilities.maxContext, 128_000);
    assert.equal(capabilities.supportsParallelTools, true);
    assert.equal(capabilities.supportsCaching, true);
    assert.equal(capabilities.supportsThinking, false);
    const reasoning = capabilitiesFor({ kind: "openai", provider: "openai", model: "gpt-5" });
    assert.equal(reasoning.maxContext, 400_000);
    assert.equal(reasoning.supportsThinking, true);
  });

  test("Anthropic and Gemini models land on their own windows and features", () => {
    const claude = capabilitiesFor({ kind: "anthropic", provider: "anthropic", model: "claude-sonnet-4-5" });
    assert.equal(claude.maxContext, 200_000);
    assert.equal(claude.supportsCaching, true);
    assert.equal(claude.supportsThinking, true);
    const gemini = capabilitiesFor({ kind: "gemini", provider: "gemini", model: "gemini-2.5-flash" });
    assert.equal(gemini.maxContext, 1_048_576);
    assert.equal(gemini.supportsThinking, true);
    assert.equal(gemini.supportsCaching, true);
  });

  test("a dated snapshot matches the longest name it contains, and an unknown model is assumed modest", () => {
    assert.equal(contextWindowFor({ kind: "gemini", model: "gemini-2.5-pro-preview-05-06" }), CONTEXT_WINDOWS["gemini-2.5-pro"]);
    assert.equal(contextWindowFor({ kind: "openai", model: "anthropic/claude-sonnet-4-5" }), 200_000, "a routed name still matches");
    assert.equal(contextWindowFor({ kind: "openai", model: "brand-new-model-nobody-knows" }), 128_000);
  });

  test("asking for the text tool protocol takes native tool calling off the table", () => {
    const capabilities = capabilitiesFor({ kind: "openai", provider: "openai", model: "gpt-4o-mini", toolMode: "text" });
    assert.equal(capabilities.supportsTools, false);
    assert.equal(capabilities.supportsParallelTools, false);
  });

  // ─── one real request over a local server ─────────────────────────────────────

  test("an OpenAI-compatible turn streams its answer, assembles the tool call and reports usage", async () => {
    const payload = `${sse([
      { choices: [{ index: 0, delta: { role: "assistant", content: "Reading " } }] },
      { choices: [{ index: 0, delta: { content: "the file." } }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_7", function: { name: "read_file", arguments: '{"path":' } }] } }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '"src/app.js"}' } }] } }] },
      { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
      { choices: [], usage: { prompt_tokens: 120, completion_tokens: 18, total_tokens: 138 } },
    ])}data: [DONE]\n\n`;

    await withServer(({ response }) => streamReply(response, payload), async ({ origin, seen }) => {
      const provider = createProvider({
        kind: "openai", provider: "openai", providerLabel: "Test endpoint",
        baseUrl: `${origin}/v1`, apiKey: "test-key-1234", model: "gpt-4o-mini",
        keyEnv: "OPENAI_API_KEY", retryAttempts: 1, requestTimeoutMs: 10_000,
      });
      const streamed = [];
      const reply = await provider.chat({
        messages: [{ role: "system", content: "be brief" }, { role: "user", content: "read src/app.js" }],
        tools: [READ_FILE],
        onText: (chunk) => streamed.push(chunk),
      });

      assert.equal(seen.length, 1, "one turn is one request");
      assert.equal(seen[0].path, "/v1/chat/completions");
      assert.equal(seen[0].headers.authorization, "Bearer test-key-1234");
      assert.equal(seen[0].headers.accept, "text/event-stream");
      assert.equal(seen[0].body.model, "gpt-4o-mini");
      assert.equal(seen[0].body.tools[0].function.name, "read_file");

      assert.equal(reply.text, "Reading the file.");
      assert.deepEqual(streamed, ["Reading ", "the file."], "the answer reaches the screen as it arrives");
      assert.equal(reply.toolCalls.length, 1);
      assert.equal(reply.toolCalls[0].id, "call_7");
      assert.equal(reply.toolCalls[0].name, "read_file");
      assert.deepEqual(reply.toolCalls[0].args, { path: "src/app.js" }, "arguments split across deltas are joined and parsed");
      assert.equal(reply.finishReason, "tool_calls");
      assert.equal(reply.usage.promptTokens, 120);
      assert.equal(reply.usage.completionTokens, 18);
      assert.equal(reply.usage.totalTokens, 138);
      assert.equal(reply.toolsRejected, undefined);
    });
  });

  test("an endpoint that refuses tool schemas is asked again without them, and says so", async () => {
    const answer = `${sse([
      { choices: [{ index: 0, delta: { content: "No native tools here." } }] },
      { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
    ])}data: [DONE]\n\n`;

    await withServer(({ response, count }) => {
      if (count === 1) {
        response.writeHead(400, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ error: { message: "tools is not supported by this model" } }));
        return;
      }
      streamReply(response, answer);
    }, async ({ origin, seen }) => {
      const provider = createProvider({
        kind: "openai", provider: "lmstudio", providerLabel: "LM Studio",
        baseUrl: `${origin}/v1`, model: "local-model", retryAttempts: 1, requestTimeoutMs: 10_000,
      });
      const reply = await provider.chat({ messages: [{ role: "user", content: "hello" }], tools: [READ_FILE] });
      assert.equal(seen.length, 2, "the turn is retried rather than failed");
      assert.ok(seen[0].body.tools, "the first attempt offers the schemas");
      assert.equal(seen[1].body.tools, undefined, "the second one leaves them out");
      assert.equal(reply.text, "No native tools here.");
      assert.equal(reply.toolsRejected, true, "the agent needs to know it must use the text protocol now");
      assert.equal(await provider.supportsTools(), false, "and the endpoint is not asked again this session");
    });
  });

  test("a refused key comes back as advice rather than as a raw status line", async () => {
    await withServer(({ response }) => {
      response.writeHead(401, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ error: { message: "Incorrect API key provided" } }));
    }, async ({ origin }) => {
      const provider = createProvider({
        kind: "openai", provider: "groq", providerLabel: "Groq", keyEnv: "GROQ_API_KEY",
        baseUrl: `${origin}/v1`, model: "llama-3.3-70b-versatile", apiKey: "wrong", retryAttempts: 1, requestTimeoutMs: 10_000,
      });
      await assert.rejects(
        () => provider.chat({ messages: [{ role: "user", content: "hi" }] }),
        (error) => {
          assert.match(error.message, /Groq rejected the API key/);
          assert.match(error.message, /Set GROQ_API_KEY/);
          assert.match(error.message, /Incorrect API key provided/);
          assert.equal(error.status, 401);
          return true;
        },
      );
    });
  });

  test("an endpoint that is not listening is named in the advice instead of leaking a socket error", async () => {
    const provider = createProvider({
      kind: "openai", provider: "lmstudio", providerLabel: "LM Studio",
      baseUrl: "http://127.0.0.1:9/v1", model: "local-model", retryAttempts: 1, requestTimeoutMs: 5000,
    });
    await assert.rejects(
      () => provider.chat({ messages: [{ role: "user", content: "hi" }] }),
      /Cannot reach LM Studio at http:\/\/127\.0\.0\.1:9\/v1/,
    );
  });







}

