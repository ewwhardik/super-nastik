// Unit tests for call_tree and type_def tools.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { callTreeTool, typeDefTool } from "../../src/tools/code.js";
import { createWorkspace } from "../../src/workspace.js";

export default function register(test) {
  test("call_tree tool metadata is valid", () => {
    assert.equal(callTreeTool.name, "call_tree");
    assert.equal(callTreeTool.risk, "safe");
    assert.equal(callTreeTool.group, "code");
    assert.ok(callTreeTool.description.length > 50);
  });

  test("type_def tool metadata is valid", () => {
    assert.equal(typeDefTool.name, "type_def");
    assert.equal(typeDefTool.risk, "safe");
    assert.equal(typeDefTool.group, "code");
    assert.ok(typeDefTool.description.length > 50);
  });

  test("call_tree and type_def run cleanly in a workspace", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "nastik-calltree-"));
    try {
      const mainJs = `
function helper() {
  return 42;
}

function compute() {
  return helper() * 2;
}

export class Calculator {
  run() {
    return compute();
  }
}
`;
      await fs.writeFile(path.join(tmp, "main.js"), mainJs, "utf8");
      const ws = await createWorkspace([tmp]);
      const ctx = { ws, signal: null };

      const treeRes = await callTreeTool.run({ name: "compute", direction: "both", depth: 2 }, ctx);
      assert.equal(treeRes.ok, true);
      assert.ok(treeRes.output.includes('Call tree for "compute"'));

      const typeRes = await typeDefTool.run({ name: "Calculator" }, ctx);
      assert.equal(typeRes.ok, true);
      assert.ok(typeRes.output.includes("Calculator"));
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
}
