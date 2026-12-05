// The review pass, held to its promises.
//
// This is the file that decides whether an audit is analysis or a rule table with filenames on it,
// so the tests here are less about parsing and more about honesty. Four of them are load-bearing:
// a lead the model dismissed must come back rejected, a lead the model never mentioned must come
// back unread rather than cleared, a model must not be able to talk a low into a critical, and a
// weakness the model saw for itself must be labelled as the model's own and capped accordingly.
//
// No network, no provider, no real model: `ask` is a function that returns a string, which is the
// entire contract `reviewFindings` has with the outside world.
import {
  reviewFindings, buildQuestion, windowsFor, renderWindows, rangeLabel,
  extractJson, clampSeverity, readVerdict, discoveredFinding,
  REVIEW_SYSTEM, LIMITS, DEEP_LIMITS, RADIUS, DEEP_RADIUS, VERDICTS,
} from "../../src/security/review.js";
import { FindingSet, createFinding } from "../../src/security/findings.js";

// A file of numbered lines, so a window's contents can be checked against the numbers it claims.
const sourceLines = (count) => Array.from({ length: count }, (_, i) => `line ${i + 1}`);

// One lead in one file, as the scanners would have produced it.
function lead({ id = "f1", file = "app/handler.js", line = 30, rule = "js-eval", severity = "high", detail = "eval() with a non-literal argument usually means remote code execution." } = {}) {
  return createFinding({ id, rule, title: "Dynamic evaluation", severity, confidence: "possible", score: 45, detail, category: "code", source: "pattern", file, line, snippet: `line ${line}` });
}

// A set holding a single lead, plus the file table `reviewFindings` resolves paths through.
function oneLead(overrides = {}) {
  const finding = lead(overrides);
  const set = new FindingSet([finding]);
  const id = set.list()[0].id;
  return {
    set,
    id,
    files: [{ rel: finding.file, abs: `/nowhere/${finding.file}` }],
    read: async () => sourceLines(80).join("\n"),
  };
}

export default function register(test, { assert }) {
  // ---- the window ---------------------------------------------------------------------------

  test("review windows merge when two leads are close and split when they are not", () => {
    const near = windowsFor([30, 34], 200, 4, 340);
    assert.equal(near.length, 1, "four lines apart is one window, not two with a hole");
    assert.equal(near[0].from, 26);
    assert.equal(near[0].to, 38);
    const far = windowsFor([10, 120], 200, 4, 340);
    assert.equal(far.length, 2);
  });

  test("a window never runs off either end of the file", () => {
    const [only] = windowsFor([2], 6, 14, 340);
    assert.equal(only.from, 1);
    assert.equal(only.to, 6);
  });

  test("the line cap is spent on the earliest leads and the rest are dropped, not silently shrunk", () => {
    const ranges = windowsFor([20, 200], 400, 10, 21);
    const shown = ranges.reduce((sum, r) => sum + (r.to - r.from + 1), 0);
    assert.ok(shown <= 21, `the cap must hold, got ${shown}`);
    assert.equal(ranges[0].from, 10, "the first lead keeps its context");
  });

  test("the rendered window carries the file's own line numbers and marks what was left out", () => {
    const text = renderWindows(sourceLines(60), [{ from: 10, to: 12 }, { from: 40, to: 41 }]);
    assert.match(text, /10 \| line 10/);
    assert.match(text, /41 \| line 41/);
    assert.equal((text.match(/\.\.\./g) || []).length, 3, "before, between and after");
    assert.ok(!text.includes("line 25"), "an elided line must not appear");
  });

  test("rangeLabel names where the review looked, so a verdict can be opened", () => {
    assert.equal(rangeLabel("a/b.js", [{ from: 10, to: 24 }, { from: 90, to: 90 }]), "a/b.js:10-24,90");
    assert.equal(rangeLabel("a/b.js", []), "a/b.js");
  });

  // ---- the question -------------------------------------------------------------------------

  test("the question hands the rule's sentence over as an allegation, not as fact", () => {
    const built = buildQuestion({ rel: "app/handler.js", lines: sourceLines(80), leads: [{ id: "f1", line: 30, rule: "js-eval", severity: "high", claim: "eval() means RCE" }] });
    assert.match(built.text, /\[L1\] line 30 · rule js-eval/);
    assert.match(built.text, /the rule's claim, which you are judging, not repeating: eval\(\) means RCE/);
    assert.equal(built.leads[0].ref, "L1");
    assert.equal(built.dropped.length, 0);
  });

  test("a lead whose line fell outside the cap is handed back as dropped rather than asked about", () => {
    const built = buildQuestion({ rel: "big.js", lines: sourceLines(400), leads: [{ id: "a", line: 20, rule: "r", severity: "low" }, { id: "b", line: 380, rule: "r", severity: "low" }], radius: 10, cap: 21 });
    assert.equal(built.leads.length, 1);
    assert.equal(built.dropped.length, 1);
    assert.equal(built.dropped[0].id, "b");
  });

  test("the briefing tells the model that dismissing a lead is the expected outcome", () => {
    assert.match(REVIEW_SYSTEM, /Say "safe" whenever the code is safe/);
    assert.match(REVIEW_SYSTEM, /Never restate the rule's own description back as your analysis/);
    assert.match(REVIEW_SYSTEM, /report weaknesses you can see in these lines that no lead mentions/);
    assert.ok(VERDICTS.includes("unclear"), "there has to be a way to say 'I could not tell'");
  });

  // ---- reading the answer -------------------------------------------------------------------

  test("extractJson survives a fence, a preamble and a sign-off", () => {
    const wrapped = "Sure! Here you go:\n```json\n{\"leads\":[{\"ref\":\"L1\",\"verdict\":\"safe\"}]}\n```\nHope that helps.";
    assert.equal(extractJson(wrapped).leads[0].verdict, "safe");
  });

  test("extractJson finds the balanced object even when a brace sits inside a string", () => {
    const said = 'note: {"leads":[{"ref":"L1","verdict":"vulnerable","why":"the } is literal"}]}';
    const parsed = extractJson(said);
    assert.equal(parsed.leads[0].why, "the } is literal");
  });

  test("extractJson returns null rather than half-guessing at prose", () => {
    assert.equal(extractJson("I could not review this file."), null);
    assert.equal(extractJson("{ this is not json"), null);
  });

  test("a model may argue a severity one rung, never two", () => {
    assert.equal(clampSeverity("low", "medium"), "medium");
    assert.equal(clampSeverity("low", "critical"), "medium", "low to critical in one step is a rewrite, not a correction");
    assert.equal(clampSeverity("critical", "info"), "high");
    assert.equal(clampSeverity("high", "nonsense"), "high", "an unreadable severity leaves the rule's own");
  });

  test("quoting the untrusted expression is what separates a good confirmation from a guess", () => {
    const quoted = readVerdict({ verdict: "vulnerable", input: "req.query.path on line 31", why: "joined into the read path", evidence: ["source: req.query.path (line 31)", "sink: fs.readFile (line 42)", "", "extra", "more", "six", "seven", "eight", "nine"] }, { severity: "high" }, { model: "m" });
    const vague = readVerdict({ verdict: "vulnerable", why: "looks reachable" }, { severity: "high" }, { model: "m" });
    assert.equal(quoted.confidence, "likely");
    assert.equal(quoted.score, 84);
    assert.equal(vague.score, 70);
    assert.equal(quoted.analysis.by, "m");
    assert.deepEqual(quoted.analysis.evidence, ["source: req.query.path (line 31)", "sink: fs.readFile (line 42)", "extra", "more", "six", "seven", "eight", "nine"]);
  });

  test("reading source can reach likely and no further, because nothing was run", () => {
    const said = readVerdict({ verdict: "vulnerable", input: "req.body.cmd", severity: "critical" }, { severity: "critical" }, {});
    assert.equal(said.confidence, "likely", "confirmed is kept for probes that actually ran something");
  });

  test("a safe verdict rejects the lead and keeps the rule's own severity", () => {
    const said = readVerdict({ verdict: "safe", why: "the argument is a literal on line 29", severity: "info" }, { severity: "high" }, {});
    assert.equal(said.confidence, "rejected");
    assert.equal(said.score, 5);
    assert.equal(said.severity, "high", "dismissing a lead is a confidence judgement, not a severity one");
  });

  test("an unreadable verdict is unclear, and unclear still writes a sentence of its own", () => {
    const said = readVerdict({ verdict: "probably fine" }, { severity: "medium" }, {});
    assert.equal(said.verdict, "unclear");
    assert.equal(said.confidence, "possible");
    assert.match(said.justification, /could not decide from them alone/);
  });

  // ---- what the model found for itself ------------------------------------------------------

  test("a discovery is the model's own, capped, and carries no rule wording", () => {
    const made = discoveredFinding({ line: 12, title: "Authorization check missing on delete", severity: "high", input: "req.params.id", why: "no ownership test before the delete", impact: "any user deletes any record", fix: "check the row's owner first" }, { rel: "api/del.js", lines: sourceLines(40), model: "m", window: "api/del.js:1-40" });
    assert.equal(made.source, "model");
    assert.equal(made.confidence, "possible", "a discovery with an expression quoted may reach possible and no higher");
    assert.equal(made.detail, "", "there is no rule here, so there is no rule wording to print");
    assert.equal(made.fix, "");
    assert.equal(made.analysis.discovered, true);
    assert.equal(made.analysis.fix, "check the row's owner first");
    assert.match(made.rule, /^model-/);
  });

  test("a discovery with nothing to point at is weaker still, and one with nothing to say is dropped", () => {
    const vague = discoveredFinding({ line: 3, title: "Something smells here" }, { rel: "a.js", lines: sourceLines(10) });
    assert.equal(vague.confidence, "unverified");
    assert.equal(vague.score, 28);
    assert.equal(discoveredFinding({ line: 3 }, { rel: "a.js", lines: sourceLines(10) }), null);
  });

  // ---- the pass -----------------------------------------------------------------------------

  test("with no model to ask, the pass says so on its own first line", async () => {
    const out = await reviewFindings({ findings: new FindingSet([lead()]), ask: null });
    assert.equal(out.ran, false);
    assert.match(out.note, /No model read this code/);
    assert.equal(out.calls, 0);
  });

  test("a dismissed lead comes back rejected, with the model's sentence attached", async () => {
    const { set, id, files, read } = oneLead();
    const out = await reviewFindings({
      findings: set, files, read, model: "test-model",
      ask: async () => JSON.stringify({ leads: [{ ref: "L1", verdict: "safe", why: "the argument is the literal on line 29" }] }),
    });
    assert.equal(out.ran, true);
    assert.equal(out.cleared, 1);
    assert.equal(out.skipped, 0);
    const after = set.get(id);
    assert.equal(after.confidence, "rejected");
    assert.equal(after.score, 5);
    assert.equal(after.analysis.verdict, "safe");
    assert.equal(after.analysis.by, "test-model");
    assert.match(after.analysis.window, /^app\/handler\.js:\d+-\d+$/);
    assert.match(after.justification, /the literal on line 29/);
  });

  test("a lead the answer never mentioned is unread, and unread is not cleared", async () => {
    const { set, id, files, read } = oneLead();
    const out = await reviewFindings({ findings: set, files, read, ask: async () => JSON.stringify({ leads: [] }) });
    assert.equal(out.reviewed, 0);
    assert.equal(out.skipped, 1);
    assert.equal(out.cleared, 0);
    assert.equal(set.get(id).confidence, "possible", "the lead must be exactly as unread as it started");
    assert.match(out.note, /never read and stay unreviewed/);
  });

  test("a second verdict on the same lead is the model contradicting itself, and the first one stands", async () => {
    const { set, id, files, read } = oneLead();
    const out = await reviewFindings({
      findings: set, files, read,
      ask: async () => JSON.stringify({ leads: [
        { ref: "L1", verdict: "safe", why: "a literal" },
        { ref: "L1", verdict: "vulnerable", why: "on reflection, no" },
      ] }),
    });
    assert.equal(out.reviewed, 1);
    assert.equal(out.cleared, 1);
    assert.equal(set.get(id).confidence, "rejected");
  });

  test("a verdict that cannot name its lead is dropped rather than applied to a guess", async () => {
    const { set, id, files, read } = oneLead();
    const out = await reviewFindings({ findings: set, files, read, ask: async () => JSON.stringify({ leads: [{ ref: "L9", verdict: "vulnerable" }] }) });
    assert.equal(out.reviewed, 0);
    assert.equal(out.skipped, 1);
    assert.equal(set.get(id).confidence, "possible");
  });

  test("an answer that is not JSON leaves its leads unreviewed and says which file failed", async () => {
    const { set, id, files, read } = oneLead();
    const out = await reviewFindings({ findings: set, files, read, ask: async () => "I would rather not." });
    assert.equal(out.skipped, 1);
    assert.equal(out.errors.length, 1);
    assert.match(out.errors[0], /app\/handler\.js: the review answer was not JSON/);
    assert.equal(set.get(id).confidence, "possible");
  });

  test("a call that throws is an error and a skip, never a silent pass", async () => {
    const { set, files, read } = oneLead();
    const out = await reviewFindings({ findings: set, files, read, ask: async () => { throw new Error("no route to host"); } });
    assert.equal(out.ran, false);
    assert.equal(out.skipped, 1);
    assert.match(out.errors[0], /the review call failed — no route to host/);
  });

  test("a file that cannot be re-read is reported, not assumed clean", async () => {
    const { set, files } = oneLead();
    const out = await reviewFindings({ findings: set, files, read: async () => { throw new Error("ENOENT"); }, ask: async () => "{}" });
    assert.equal(out.skipped, 1);
    assert.match(out.errors[0], /could not be re-read for review — ENOENT/);
  });

  test("a lead with no file on disk is skipped rather than asked about blind", async () => {
    const { set } = oneLead();
    const out = await reviewFindings({ findings: set, files: [], ask: async () => "{}" });
    assert.equal(out.skipped, 1);
    assert.equal(out.calls, 0);
  });

  test("extras become the model's own findings, and cap.extraPerFile is a real ceiling", async () => {
    const { set, files, read } = oneLead();
    const extra = Array.from({ length: 6 }, (_, i) => ({ line: i + 2, title: `Gap ${i}`, severity: "high", why: "seen while reading" }));
    const out = await reviewFindings({
      findings: set, files, read, model: "m", limits: { extraPerFile: 2 },
      ask: async () => JSON.stringify({ leads: [{ ref: "L1", verdict: "unclear", why: "need the caller" }], extra }),
    });
    assert.equal(out.discovered, 2);
    const mine = set.list({ includeRejected: true }).filter((f) => String(f.source).split("+").includes("model"));
    assert.equal(mine.length, 2);
    assert.ok(mine.every((f) => f.detail === ""), "a discovery carries no rule wording");
    assert.match(out.note, /found 2 that no rule flagged/);
  });

  test("a confirmed finding and the model's own findings are not sent back for a second opinion", async () => {
    const proven = lead({ id: "p1", line: 12 });
    proven.confidence = "confirmed";
    const set = new FindingSet([proven, lead({ id: "m1", line: 14 })]);
    for (const f of set.list()) if (f.line === 14) f.source = "model";
    let asked = 0;
    const out = await reviewFindings({
      findings: set,
      files: [{ rel: "app/handler.js", abs: "/nowhere/app/handler.js" }],
      read: async () => sourceLines(40).join("\n"),
      ask: async () => { asked += 1; return "{}"; },
    });
    assert.equal(asked, 0, "a probe has proven more than reading can, and a discovery is already the model's");
    assert.equal(out.calls, 0);
  });

  test("the file cap counts the leads it did not read instead of pretending they passed", async () => {
    const findings = new FindingSet([lead({ id: "a", file: "one.js", line: 5 }), lead({ id: "b", file: "two.js", line: 5 })]);
    const out = await reviewFindings({
      findings,
      files: [{ rel: "one.js", abs: "/nowhere/one.js" }, { rel: "two.js", abs: "/nowhere/two.js" }],
      read: async () => sourceLines(20).join("\n"),
      limits: { files: 1 },
      ask: async () => JSON.stringify({ leads: [{ ref: "L1", verdict: "safe", why: "a literal" }] }),
    });
    assert.equal(out.files, 1);
    assert.equal(out.cleared, 1);
    assert.equal(out.skipped, 1);
  });

  test("an aborted signal stops the pass and every remaining lead is counted unread", async () => {
    const { set, files, read } = oneLead();
    const out = await reviewFindings({ findings: set, files, read, ask: async () => "{}", signal: { aborted: true } });
    assert.equal(out.calls, 0);
    assert.equal(out.skipped, 1);
  });

  test("deep widens the window and raises every ceiling", () => {
    assert.ok(DEEP_RADIUS > RADIUS);
    for (const key of Object.keys(LIMITS)) {
      assert.ok(DEEP_LIMITS[key] > LIMITS[key], `deep should raise ${key}`);
    }
  });

  test("the closing note names the model, the files and every outcome", async () => {
    const { set, files, read } = oneLead();
    const out = await reviewFindings({
      findings: set, files, read, model: "llama-review",
      ask: async () => JSON.stringify({ leads: [{ ref: "L1", verdict: "vulnerable", input: "req.query.q", why: "reaches eval" }] }),
    });
    assert.match(out.note, /^llama-review read 1 file and judged 1 lead:/);
    assert.match(out.note, /1 exploitable, 0 dismissed, 0 undecided\./);
  });
}
