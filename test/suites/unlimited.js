// An unlimited window, from the word a person types to the number that goes on the wire.
//
// The whole feature rests on one promise: nothing here is allowed to invent a figure.
// `numCtx max` means "as much as this machine can really back", and there are exactly
// three things that can settle it — what memory can hold beside the weights, what the
// model says it was trained for, and a number the user set by hand. Anything else would
// be a guess presented as a limit.
//
// Two failure shapes are what these cases exist to catch. The first is arithmetic:
// `Number("max")` is NaN, `JSON.stringify(NaN)` is `null`, and a provider reading a null
// window answers in forty tokens and looks broken. The second is quieter and worse — a
// window silently smaller than the one asked for, with nobody told, which gets blamed on
// the model for the rest of the session.
import { contextBudget, contextReport, optimizeContext, DEFAULT_WINDOW } from "../../src/context.js";
import { UNLIMITED, coerceSetting, describeSetting, settingNumber } from "../../src/config.js";
import { WINDOW_STEPS, UNKNOWN_TRAINED, fitContext, resolveWindow, machineProfile, tune } from "../../src/tune.js";
import {
  contextWindowFor, replyLimit, replyCapFor, describeProvider,
  buildAnthropicBody, buildOpenAIBody, buildGeminiBody,
} from "../../src/providers.js";
import { contextMeter, contextBadge } from "../../src/ui.js";

const ESC = String.fromCharCode(27);
const stripAnsi = (text) => String(text).split(new RegExp(`${ESC}\\[[0-9;]*m`, "g")).join("");

// A machine with a known amount of room, so "held there by memory" is a figure this file
// chose rather than whatever the test runner happens to be running on.
const box = (gb) => machineProfile({ vramGb: gb, ramReserveGb: 0, env: {} });

// A small local model whose weights and cache are cheap enough that a real window fits.
const smallModel = (extra = {}) => ({
  id: "qwen2.5-coder:7b", params: 7, quant: "Q4_K_M", family: "qwen",
  layers: 28, kvHeads: 4, headDim: 128, local: true, ...extra,
});

// The config a local model is reached through. It matters to the resolver: this machine's
// memory limits a window it is holding the cache for, and limits nothing at all otherwise.
const localConfig = (extra = {}) => ({ provider: "ollama", ...extra });

const messages = () => [
  { role: "user", content: "what does this project do?" },
  { role: "assistant", content: "", tool_calls: [{ id: "c1", name: "read_file", args: { path: "README.md" } }] },
  { role: "tool", name: "read_file", tool_call_id: "c1", content: "x".repeat(4000) },
  { role: "assistant", content: "It is a terminal coding agent." },
];

export default function register(test, { assert }) {
  // ─── the word, and what it becomes ────────────────────────────────────────────

  test("an unlimited window is a real value in arithmetic, never NaN", () => {
    // This is the root of every other case here. If the reader returned NaN, every
    // comparison below would be false and every body built would carry a null.
    assert.equal(settingNumber(UNLIMITED, DEFAULT_WINDOW), Infinity);
    assert.ok(!Number.isNaN(settingNumber(UNLIMITED)), "NaN would reach a provider as JSON null");
    assert.ok(Infinity > 1_000_000, "and it has to compare as the largest window, not the smallest");
    assert.equal(Math.min(settingNumber(UNLIMITED), 8192), 8192, "so Math.min still picks the real limit");
  });

  test("the sizes /tune can propose reach the whole of what the setting allows", () => {
    // A step table that stopped short of the setting's ceiling would quietly cap a
    // measured window on its way to being rounded — the invented limit, moved.
    const schema = describeSetting("numCtx");
    assert.equal(WINDOW_STEPS[WINDOW_STEPS.length - 1], schema.max, "the largest step is the largest window");
    const outside = WINDOW_STEPS.filter((step) => step < schema.min || step > schema.max);
    assert.deepEqual(outside, [], `these steps are windows the setting would refuse: ${outside.join(", ")}`);
    const rising = WINDOW_STEPS.every((step, index) => index === 0 || step > WINDOW_STEPS[index - 1]);
    assert.ok(rising, "the steps have to climb, or rounding could move a window downwards");
  });

  // ─── measuring the machine ────────────────────────────────────────────────────

  test("a window nobody asked for is still held back when the model is silent about itself", () => {
    // The caution limit is the old behaviour and it stays: asked for nothing, told
    // nothing, guessing upwards would hand a model a window it cannot attend over.
    const fit = fitContext({ profile: smallModel(), machine: box(64), wanted: 0 });
    assert.equal(fit.limitedBy, "caution");
    assert.equal(fit.tokens, UNKNOWN_TRAINED);
    assert.equal(fit.asked, 0, "nobody asked, which is not the same as asking for nothing");
    assert.equal(fit.unlimited, false);
    assert.equal(fit.trainedKnown, false);
  });

  test("asking for everything waives the caution limit, so memory decides instead", () => {
    // The heart of part one of the brief. Same silent model, same machine — the only
    // difference is that somebody asked, and now the answer comes from the hardware.
    const fit = fitContext({ profile: smallModel(), machine: box(64), wanted: Infinity });
    assert.equal(fit.unlimited, true);
    assert.equal(fit.limitedBy, "memory", "with nothing else to go on, the machine is the only real limit");
    assert.ok(fit.tokens > UNKNOWN_TRAINED, `an unlimited window should clear the cautious one, got ${fit.tokens}`);
    assert.equal(fit.tokens, fit.tokens, "and it is a number, not a word");
    assert.ok(Number.isFinite(fit.tokens), "a measured window is always finite");
  });

  test("the word and the value both mean unlimited, so a raw config reads the same", () => {
    const fromWord = fitContext({ profile: smallModel(), machine: box(64), wanted: UNLIMITED });
    const fromValue = fitContext({ profile: smallModel(), machine: box(64), wanted: Infinity });
    assert.equal(fromWord.tokens, fromValue.tokens);
    assert.equal(fromWord.unlimited, true);
  });

  test("a trained length the model states beats memory when it is the smaller of the two", () => {
    const fit = fitContext({ profile: smallModel({ trainedContext: 32_768 }), machine: box(64), wanted: Infinity });
    assert.equal(fit.limitedBy, "model");
    assert.equal(fit.tokens, 32_768, "there is no point holding more than the model was trained to read");
    assert.equal(fit.trainedKnown, true);
  });

  test("a machine with almost no room says memory, not the model, and is never zero", () => {
    const fit = fitContext({ profile: smallModel({ trainedContext: 1_048_576 }), machine: box(6), wanted: Infinity });
    assert.equal(fit.limitedBy, "memory", "the model would take a million tokens; this machine would not survive it");
    assert.ok(fit.tokens < 1_048_576);
    assert.ok(fit.affordable >= 0, "and what memory can afford is reported so the shortfall can be explained");
  });

  test("a number set by hand is honoured over both, because it was deliberate", () => {
    const fit = fitContext({ profile: smallModel({ trainedContext: 131_072 }), machine: box(64), wanted: 8192 });
    assert.equal(fit.limitedBy, "your setting");
    assert.equal(fit.tokens, 8192);
  });

  // ─── the one place a word becomes an integer ──────────────────────────────────

  test("a window given as a number passes straight through, unmeasured and unremarked", () => {
    const plan = resolveWindow({ config: localConfig({ numCtx: 32_768 }) });
    assert.equal(plan.tokens, 32_768);
    assert.equal(plan.unlimited, false);
    assert.equal(plan.note, "", "nothing was substituted, so there is nothing to announce");
  });

  test("an unlimited window resolves to a measured integer and says what settled it", () => {
    const plan = resolveWindow({
      config: localConfig({ numCtx: UNLIMITED }),
      profile: smallModel(),
      machine: box(64),
    });
    assert.equal(plan.unlimited, true);
    assert.equal(plan.guarded, true);
    assert.ok(Number.isFinite(plan.tokens) && plan.tokens >= 1024, `expected a real window, got ${plan.tokens}`);
    assert.equal(plan.asked, Infinity, "what was asked for is kept, so the two can be compared");
    assert.match(plan.note, /unlimited window came out as/, "a substitution has to be said out loud once");
    assert.match(plan.note, /memory/, "and the note has to name which limit did it");
  });

  test("a hosted model's window is not limited by this machine's memory, because it is not held here", () => {
    // Measuring local RAM for a model running in somebody else's data centre would
    // report a limit that does not exist, and then blame the shortfall on the machine.
    const plan = resolveWindow({
      config: { provider: "anthropic", numCtx: UNLIMITED },
      profile: { id: "claude-sonnet-4", trainedContext: 200_000, local: false },
      machine: box(4),
    });
    assert.equal(plan.tokens, 200_000, "the trained length is the only real ceiling on a hosted window");
    assert.equal(plan.by, "model");
    assert.match(plan.note, /memory does not come into it/);
  });

  test("a hosted model nobody has a length for asks for the ceiling and lets the provider answer", () => {
    const plan = resolveWindow({
      config: { provider: "openai", numCtx: UNLIMITED },
      profile: { id: "some-new-model", trainedContext: 0, local: false },
    });
    assert.ok(Number.isFinite(plan.tokens));
    assert.equal(plan.by, "the ceiling");
    assert.match(plan.note, /lets the provider answer/);
  });

  test("turning the guard off asks for the model's full trained length outright", () => {
    // Part one of the brief calls this the exceptional-speed path: no measurement, no
    // fitting, the length the model claims and nothing between.
    const plan = resolveWindow({
      config: localConfig({ numCtx: UNLIMITED, contextGuard: false }),
      profile: smallModel({ trainedContext: 262_144 }),
      machine: box(6),
    });
    assert.equal(plan.guarded, false);
    assert.equal(plan.tokens, 262_144, "the machine was not consulted, which is the point of turning it off");
    assert.equal(plan.by, "model");
    assert.match(plan.note, /unchecked/, "and going out unchecked is worth saying");
  });

  test("an unknown model with the guard off still gets a number rather than a word", () => {
    const plan = resolveWindow({ config: localConfig({ numCtx: UNLIMITED, contextGuard: false }), profile: {} });
    assert.ok(Number.isFinite(plan.tokens));
    assert.equal(plan.tokens, WINDOW_STEPS[WINDOW_STEPS.length - 1]);
  });

  test("a window too small to work with is raised to the floor, not sent as it stands", () => {
    const plan = resolveWindow({ config: localConfig({ numCtx: 16 }) });
    assert.equal(plan.tokens, 1024, "a window of sixteen tokens cannot hold a system prompt");
  });

  // ─── the wire ─────────────────────────────────────────────────────────────────

  test("no request body ever carries Infinity, NaN or null where a number belongs", () => {
    // The case this whole feature could have failed on. Every adapter, both settings
    // unlimited, and the serialised body checked as text — because JSON.stringify is
    // where Infinity and NaN both turn into `null` without anyone noticing.
    const config = { numCtx: UNLIMITED, maxTokens: UNLIMITED, model: "claude-sonnet-4" };
    const bodies = [
      ["anthropic", buildAnthropicBody({ messages: messages(), model: "claude-sonnet-4", tools: [], config })],
      ["openai", buildOpenAIBody({ messages: messages(), model: "gpt-4o", tools: [], config })],
      ["gemini", buildGeminiBody({ messages: messages(), model: "gemini-2.0-flash", tools: [], config })],
    ];
    for (const [name, body] of bodies) {
      const text = JSON.stringify(body);
      assert.ok(!text.includes("null"), `${name} put a null in the body: ${text.slice(0, 300)}`);
      assert.ok(!text.includes("Infinity"), `${name} put Infinity in the body`);
      assert.ok(!/"max_tokens":\s*0\b/.test(text), `${name} asked for a zero-token reply`);
    }
  });

  test("Anthropic must be told a reply cap, so unlimited is spelled as the real ceiling", () => {
    // The one provider where the field is mandatory. Omitting it fails the request and
    // guessing 8192 would cut a long answer off mid-sentence, so the model's own
    // documented maximum is what unlimited means here.
    const body = buildAnthropicBody({
      messages: messages(), model: "claude-sonnet-4", tools: [],
      config: { maxTokens: UNLIMITED },
    });
    assert.equal(body.max_tokens, replyCapFor("claude-sonnet-4"));
    assert.ok(body.max_tokens > 8192, "an unlimited reply should not land on the conservative default");
    assert.equal(typeof body.max_tokens, "number");
  });

  test("the providers that allow no reply cap are sent none rather than a made-up one", () => {
    const config = { maxTokens: UNLIMITED };
    const openai = buildOpenAIBody({ messages: messages(), model: "gpt-4o", tools: [], config });
    assert.equal("max_tokens" in openai, false, "leaving the field out is how OpenAI is told there is no cap");
    assert.equal("max_completion_tokens" in openai, false);
    const gemini = buildGeminiBody({ messages: messages(), model: "gemini-2.0-flash", tools: [], config });
    assert.equal(gemini.generationConfig?.maxOutputTokens, undefined);
  });

  test("one reader decides every reply cap, and zero is how it says send none", () => {
    assert.equal(replyLimit({ maxTokens: UNLIMITED }), 0);
    assert.equal(replyLimit({ maxTokens: 0 }), 0, "zero is the Unix spelling of no limit, not a zero-length reply");
    assert.equal(replyLimit({ maxTokens: -1 }), 0);
    assert.equal(replyLimit({ maxTokens: 4096 }), 4096);
    assert.equal(replyLimit({ maxTokens: "4096" }), 4096, "a cap read out of a config file arrives as text");
    assert.equal(replyLimit({}), 0);
  });

  test("a local window is reported as unlimited rather than as a large invented number", () => {
    assert.equal(contextWindowFor({ provider: "ollama", numCtx: UNLIMITED }), Infinity);
    assert.equal(contextWindowFor({ provider: "ollama", numCtx: 32_768 }), 32_768);
  });

  // ─── the transcript ───────────────────────────────────────────────────────────

  test("an unlimited budget divides nothing and reserves nothing", () => {
    const budget = contextBudget({ numCtx: UNLIMITED, maxTokens: 4096 });
    assert.equal(budget.unlimited, true);
    assert.equal(budget.window, Infinity);
    assert.equal(budget.usable, Infinity, "there is no room to run short of, so none is held back");
  });

  test("the trimming passes are skipped entirely, which is where the speed comes from", () => {
    const before = messages();
    const { messages: wire, stats } = optimizeContext(before, { system: "SYS", config: { numCtx: UNLIMITED } });
    assert.equal(stats.skipped, true);
    assert.equal(stats.saved, 0, "nothing was dropped, shrunk or collapsed");
    assert.equal(wire.length, before.length, "and every message went out");
    assert.equal(wire[2].content.length, 4000, "including the large tool result, in full");
    assert.match(stats.notes[0], /nothing was trimmed/);
  });

  test("an interrupted round is still repaired, because that is about shape and not size", () => {
    // The one pass kept under unlimited: a tool call with no result is a shape most
    // providers refuse outright, so skipping this would trade a large turn for a failed one.
    const broken = [
      { role: "user", content: "run the tests" },
      { role: "assistant", content: "", tool_calls: [{ id: "c9", name: "run_command", args: {} }] },
    ];
    const { messages: wire } = optimizeContext(broken, { config: { numCtx: UNLIMITED } });
    const dangling = wire.flatMap((m) => m.tool_calls || []);
    assert.deepEqual(dangling, [], "an unanswered call must not reach the provider even when nothing is trimmed");
  });

  test("a report of an unlimited window has no percentage, because there is none to have", () => {
    const report = contextReport(messages(), { system: "SYS", config: { numCtx: UNLIMITED } });
    assert.equal(report.unlimited, true);
    assert.equal(report.percent, null, "a percentage of unlimited would be an invented number");
    assert.ok(report.used > 0, "what is in use is still known and still counted");
  });

  // ─── what the user is shown ───────────────────────────────────────────────────

  test("the context meter says unlimited instead of drawing a bar against nothing", () => {
    const report = contextReport(messages(), { system: "SYS", config: { numCtx: UNLIMITED } });
    const text = stripAnsi(contextMeter(report));
    assert.match(text, /window\s+unlimited/);
    assert.ok(!text.includes("NaN"), "dividing by an unlimited window is how NaN gets on screen");
    assert.ok(!text.includes("Infinity"), "and Infinity is not a thing to show a person");
    assert.ok(!/\d+%\s+of the window/.test(text), "there is no window to be a percentage of");
    assert.match(text, /puts a ceiling back/, "and the way back to a bounded window is offered");
  });

  test("the status badge shows the tokens in use and the word, not a fraction", () => {
    const report = contextReport(messages(), { system: "SYS", config: { numCtx: UNLIMITED } });
    const badge = stripAnsi(contextBadge(report));
    assert.match(badge, /unlimited$/);
    assert.ok(!badge.includes("%"), "a badge that showed a percentage would be showing a made-up one");
    assert.ok(!badge.includes("NaN") && !badge.includes("Infinity"));
  });

  test("a bounded window still shows the bar and the percentage it always did", () => {
    const report = contextReport(messages(), { system: "SYS", config: { numCtx: 8192 } });
    assert.match(stripAnsi(contextBadge(report)), /%/);
    assert.match(stripAnsi(contextMeter(report)), /of the window/);
  });

  // ─── what the tuner does about it ─────────────────────────────────────────────

  test("the tuner proposes no ceiling where the user asked for none, and says the figure instead", () => {
    const result = tune({
      profile: smallModel(),
      config: localConfig({ numCtx: UNLIMITED }),
      sources: {},
      machine: box(64),
    });
    const proposed = result.changes.concat(result.locked).map((item) => item.key);
    assert.ok(!proposed.includes("numCtx"), `unlimited was asked for; the tuner offered ${proposed.join(", ")}`);
    const hint = result.hints.find((line) => /numCtx is unlimited/.test(line));
    assert.ok(hint, `the measurement should still be offered as something to know: ${result.hints.join(" | ")}`);
    assert.match(hint, /held there by/, "and the hint has to name the limit that settled it");
    assert.match(hint, /\/set numCtx \d/, "with the way to pin that figure, if pinning it is wanted");
  });

  test("the other rules reason about the window the turn will run in, not the cautious one", () => {
    // The defect this catches is quiet: Number("max") > 0 is false, so before the fix
    // every rule was shown UNKNOWN_TRAINED and proposed a lean tool set and an early
    // compaction for a session actually running in the largest window that fits.
    const config = localConfig({ numCtx: UNLIMITED });
    const machine = box(64);
    const result = tune({ profile: smallModel(), config, sources: {}, machine });
    const plan = resolveWindow({ config, profile: smallModel(), machine });
    assert.equal(result.window, plan.tokens, "the tuner's window is the resolver's window");
    assert.ok(result.window > result.fit.tokens, "and it is the larger of the two, or nothing was waived");
  });

  test("a numeric window the user set is still the window every rule reasons about", () => {
    const result = tune({
      profile: smallModel({ trainedContext: 131_072 }),
      config: localConfig({ numCtx: 8192 }),
      sources: { numCtx: "you" },
      machine: box(64),
    });
    assert.equal(result.window, 8192);
  });

  test("the provider line says unlimited rather than the zero a non-number rounds to", () => {
    // Number.isFinite(Infinity) is false, so the shared num() helper turns it into 0 —
    // which would put "0 context" in the header of the largest session the machine can hold.
    const line = describeProvider({ kind: "ollama", provider: "ollama", model: "qwen2.5-coder:7b", numCtx: UNLIMITED });
    assert.match(line, /unlimited context/);
    assert.ok(!line.includes("0 context"), "a window of zero tokens is not what unlimited means");
    assert.ok(!line.includes("Infinity"), "and Infinity is not a thing to show a person");
    const bounded = describeProvider({ kind: "ollama", provider: "ollama", model: "qwen2.5-coder:7b", numCtx: 32_768 });
    assert.match(bounded, /\d+k context/, "a number is still abbreviated the way it always was");
  });

  // ─── and the setting itself ───────────────────────────────────────────────────

  test("both settings take the word, and the schema still refuses nonsense", () => {
    assert.equal(coerceSetting("numCtx", "unlimited").value, UNLIMITED);
    assert.equal(coerceSetting("maxTokens", "infinite").value, UNLIMITED);
    assert.equal(coerceSetting("numCtx", "as much as possible").ok, false);
    assert.equal(coerceSetting("numCtx", "32k").value, 32_768, "a number is still a number");
  });
}
