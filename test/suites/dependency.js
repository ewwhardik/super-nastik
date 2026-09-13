import { dependencyUsage, annotateDependencyReachability } from "../../src/security/dependency.js";

export default function register(test, { assert }) {
  test("finds direct package imports without confusing subpaths", () => {
    const used = dependencyUsage([{ rel: "src/app.js", content: "import express from 'express';\nconst x = require('lodash/get');" }], ["express", "lodash", "unused"]);
    assert.deepEqual(used.get("express"), ["src/app.js"]);
    assert.deepEqual(used.get("lodash"), ["src/app.js"]);
    assert.deepEqual(used.get("unused"), []);
  });

  test("annotates advisories with observed reachability", () => {
    const finding = { target: "express", evidence: [] };
    const [annotated] = annotateDependencyReachability([finding], [{ rel: "server.js", content: "import express from 'express';" }]);
    assert.equal(annotated.reachability, "direct");
    assert.match(annotated.evidence[0], /imported by: server\.js/);
  });
}