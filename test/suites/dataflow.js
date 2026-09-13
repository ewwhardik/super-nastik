import { traceDataflow, traceProjectDataflow, renderTaintGraph } from "../../src/security/dataflow.js";

export default function register(test, { assert }) {
  test("renderTaintGraph outputs ASCII dataflow diagram", () => {
    const result = traceDataflow([
      "const id = req.query.id;",
      "const statement = `select * from users where id = ${id}`;",
      "db.query(statement);",
    ].join("\n"), { sinkLine: 3, sinkText: "db.query" });
    const rendered = renderTaintGraph(result);
    assert.ok(rendered.includes("Taint Analysis: REACHABLE"));
    assert.ok(rendered.includes("[SOURCE]"));
    assert.ok(rendered.includes("SINK (EXPLOITABLE)"));
  });
  test("traces request input through assignments into a sensitive sink", () => {
    const result = traceDataflow([
      "const id = req.query.id;",
      "const statement = `select * from users where id = ${id}`;",
      "db.query(statement);",
    ].join("\n"), { sinkLine: 3, sinkText: "db.query" });
    assert.equal(result.reachable, true);
    assert.equal(result.barrier, false);
    assert.equal(result.sourceLine, 1);
    assert.match(result.evidence.join("\n"), /source:/);
    assert.match(result.evidence.join("\n"), /transform:/);
    assert.match(result.evidence.join("\n"), /sink:/);
    assert.equal(result.graph.confidence, "likely");
    assert.ok(result.graph.edges.length >= 2);
  });

  test("records a sanitizer barrier and does not call the path reachable", () => {
    const result = traceDataflow([
      "const value = req.body.name;",
      "const safe = parameterize(value);",
      "db.query(safe);",
    ].join("\n"), { sinkLine: 3, sinkText: "db.query" });
    assert.equal(result.reachable, false);
    assert.equal(result.barrier, true);
    assert.match(result.evidence.join("\n"), /barrier:/);
    assert.equal(result.graph.confidence, "guarded");
  });

  test("does not invent a path for constants", () => {
    const result = traceDataflow("const id = 42;\ndb.query(id);", { sinkLine: 2, sinkText: "db.query" });
    assert.equal(result.reachable, false);
    assert.deepEqual(result.evidence, []);
  });

  test("adds evidence from an imported helper without claiming an unresolved import", () => {
    const result = traceProjectDataflow([
      { rel: "routes.js", content: "import { makeQuery } from './query.js';\nconst id = req.query.id;\ndb.query(makeQuery(id));" },
      { rel: "query.js", content: "export function makeQuery(id) { return `select ${id}`; }" },
    ], { file: "routes.js", sinkLine: 3, sinkText: "db.query" });
    assert.equal(result.reachable, true);
    assert.match(result.evidence.join("\n"), /query\.js/);
    assert.match(result.evidence.join("\n"), /transform:/);
  });
}