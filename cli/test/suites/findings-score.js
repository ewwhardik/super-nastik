// Confidence as a number, not only a word: the band arithmetic, what survives a merge, and the
// promise that every verdict the judge can reach carries a score inside its own band.
import {
  createFinding, mergeFinding, FindingSet, CONFIDENCE, CONFIDENCE_BANDS,
  scoreFor, bandFor, clampScore,
} from "../../src/security/findings.js";
import { judge } from "../../src/security/orchestrator.js";

export default function register(test, { assert }) {
  test("a word implies a number and a number implies a word", () => {
    for (const word of CONFIDENCE) {
      const [low, high] = CONFIDENCE_BANDS[word];
      const score = scoreFor(word);
      assert.ok(score >= low && score <= high, `${word} scores ${score}, outside ${low}-${high}`);
      assert.equal(bandFor(score), word, `${score} should read back as ${word}`);
    }
    assert.equal(bandFor(0), "rejected");
    assert.equal(bandFor(100), "confirmed");
  });

  test("clampScore refuses nonsense instead of passing it on", () => {
    assert.equal(clampScore(-40), 0);
    assert.equal(clampScore(1e9), 100);
    assert.equal(clampScore("77"), 77);
    assert.equal(clampScore("banana"), 0);
    assert.equal(clampScore(62.6), 63);
  });

  test("a finding takes the score it is given and names the band for it", () => {
    const scored = createFinding({ rule: "r", file: "a.js", score: 91 });
    assert.equal(scored.score, 91);
    assert.equal(scored.confidence, "confirmed", "a score with no word still gets a word");

    const worded = createFinding({ rule: "r", file: "b.js", confidence: "possible" });
    assert.equal(worded.confidence, "possible");
    assert.ok(worded.score >= 35 && worded.score <= 64);

    const both = createFinding({ rule: "r", file: "c.js", confidence: "likely", score: 88 });
    assert.equal(both.confidence, "likely", "an explicit word is not overruled by the score");
    assert.equal(both.score, 88, "and the explicit score is kept as given");

    const junk = createFinding({ rule: "r", file: "d.js", score: "not a number" });
    assert.equal(junk.confidence, "unverified");
    assert.equal(junk.score, scoreFor("unverified"));
  });

  test("a justification is one line and is trimmed to fit a report", () => {
    const finding = createFinding({ rule: "r", justification: "  it reaches\n  the sink  " });
    assert.equal(finding.justification, "it reaches the sink");
    const long = createFinding({ rule: "r", justification: "x".repeat(400) });
    assert.equal(long.justification.length, 240);
  });

  test("two scanners agreeing keep the surer score and the sentence behind it", () => {
    const weak = createFinding({ rule: "sql", file: "a.js", line: 3, confidence: "possible", score: 40, justification: "pattern only" });
    const strong = { ...weak, source: "semgrep", confidence: "likely", score: 86, justification: "taint reaches the query" };
    const merged = mergeFinding(weak, strong);
    assert.equal(merged.score, 86);
    assert.equal(merged.justification, "taint reaches the query");
    assert.equal(merged.confidence, "likely");
    assert.equal(mergeFinding(strong, weak).score, 86, "the order of the two must not change the outcome");
    assert.equal(mergeFinding(strong, weak).justification, "taint reaches the query");
  });

  test("findings of one severity are listed surest first", () => {
    const set = new FindingSet([
      { rule: "a", file: "a.js", line: 1, severity: "high", score: 42 },
      { rule: "b", file: "b.js", line: 1, severity: "high", score: 95 },
      { rule: "c", file: "c.js", line: 1, severity: "high", score: 70 },
      { rule: "d", file: "d.js", line: 1, severity: "critical", score: 12 },
    ]);
    assert.deepEqual(set.list().map((f) => f.rule), ["d", "b", "c", "a"], "severity still leads, the score breaks the tie");
    assert.deepEqual(set.list({ minScore: 65 }).map((f) => f.rule), ["b", "c"]);
    assert.deepEqual(set.list({ minScore: 96 }).map((f) => f.rule), []);
  });

  test("a verdict records the number, the sentence and a line of history", () => {
    const set = new FindingSet([{ rule: "sql", file: "a.js", line: 9, severity: "high", confidence: "possible" }]);
    const [before] = set.list();
    const after = set.verify(before.id, { score: 93, note: "I wrote a payload that reached the query" });
    assert.equal(after.score, 93);
    assert.equal(after.confidence, "confirmed", "a score alone moves the word with it");
    assert.equal(after.justification, "I wrote a payload that reached the query");
    assert.match(after.history.at(-1), /93/);

    const rejected = set.verify(before.id, { confidence: "rejected", note: "the call is dead code" });
    assert.equal(rejected.confidence, "rejected");
    assert.ok(rejected.score < 10, "a word alone moves the number into its band");
    assert.equal(set.list().length, 0, "and a rejected finding leaves the default list");
    assert.equal(set.list({ includeRejected: true }).length, 1);
  });

  test("every verdict the judge can reach scores inside its own band", () => {
    const cases = [
      [{ category: "injection", snippet: "// query(`select ${id}`)", severity: "high" }, "", "src/a.js", "// query(`select ${id}`)"],
      [{ category: "secrets", snippet: "token = 'changeme'", severity: "critical" }, "", "src/a.js", "token = 'changeme'"],
      [{ category: "secrets", snippet: "token = 'ab12cd34ef'", severity: "critical" }, "", "src/a.js", "token = 'ab12cd34ef'"],
      [{ category: "secrets", snippet: "token = process.env.T", severity: "critical" }, "", "src/a.js", "token = process.env.T"],
      [{ category: "injection", snippet: "query(x)", severity: "high" }, "sanitize(x)", "src/a.js", "query(x)"],
      [{ category: "injection", snippet: "query(x)", severity: "high" }, "const x = req.body.q", "src/a.js", "query(x)"],
      [{ category: "crypto", snippet: "createHash('md5')", severity: "medium" }, "", "src/a.js", "createHash('md5')"],
      [{ category: "injection", snippet: "query(x)", severity: "high" }, "", "src/a.js", "query(x)"],
      [{ category: "injection", snippet: "query(x)", severity: "high" }, "", "test/a.test.js", "query(x)"],
    ];
    for (const [finding, context, rel, line] of cases) {
      const verdict = judge(finding, context, rel, line);
      assert.ok(Number.isFinite(verdict.score), `no score for ${rel} ${finding.category}`);
      const [low, high] = CONFIDENCE_BANDS[verdict.confidence];
      assert.ok(
        verdict.score >= low && verdict.score <= high,
        `${verdict.confidence} scored ${verdict.score}, outside its ${low}-${high} band`,
      );
      assert.ok(verdict.note && verdict.note.length > 10, "every verdict has to explain itself in words too");
    }
  });
}
