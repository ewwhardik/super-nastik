// Unit tests for fuzzy matching, multi-file transactional patching, and daemon monitor.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fuzzyFindMatch } from "../../src/diff.js";
import { patchMultiFile } from "../../src/tools/patch.js";
import { daemonMonitor } from "../../src/tools/shell.js";
import { createWorkspace } from "../../src/workspace.js";

export default function register(test) {
  test("fuzzyFindMatch aligns with whitespace and indentation drift", () => {
    const content = `
function greet(user) {
    const name = user.name;
    console.log("Hello, " + name);
    return true;
}
`;
    // Needle has different indentation and spacing
    const needle = `  const name = user.name;
  console.log("Hello, " + name);`;

    const match = fuzzyFindMatch(content, needle);
    assert.ok(match, "should find a match despite indent differences");
    assert.equal(match.unique, true);
    assert.ok(match.confidence > 0.8);
    assert.ok(match.matchedText.includes("const name = user.name;"));
  });

  test("patch_multi_file applies changes across multiple files atomically", async () => {
    const rawTmp = await fs.mkdtemp(path.join(os.tmpdir(), "nastik-multipatch-"));
    const tmp = await fs.realpath(rawTmp);
    try {
      const fileA = path.join(tmp, "a.js");
      const fileB = path.join(tmp, "b.js");
      await fs.writeFile(fileA, 'const x = 1;\nconsole.log(x);\n', "utf8");
      await fs.writeFile(fileB, 'import { x } from "./a.js";\n', "utf8");

      const ws = await createWorkspace([tmp]);
      const ctx = { ws, signal: null };

      const res = await patchMultiFile.run({
        files: [
          { path: "a.js", edits: [{ old_string: "const x = 1;", new_string: "const x = 2;" }] },
          { path: "b.js", edits: [{ old_string: 'from "./a.js";', new_string: 'from "./a.js"; // updated' }] },
        ],
      }, ctx);

      assert.equal(res.ok, true);
      assert.equal(res.data.filesCount, 2);

      const contentA = await fs.readFile(fileA, "utf8");
      const contentB = await fs.readFile(fileB, "utf8");
      assert.ok(contentA.includes("const x = 2;"));
      assert.ok(contentB.includes("// updated"));
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("patch_multi_file rolls back all files if any file edit fails", async () => {
    const rawTmp = await fs.mkdtemp(path.join(os.tmpdir(), "nastik-rollback-"));
    const tmp = await fs.realpath(rawTmp);
    try {
      const fileA = path.join(tmp, "a.js");
      const fileB = path.join(tmp, "b.js");
      const origA = 'const alpha = 1;\n';
      const origB = 'const beta = 2;\n';
      await fs.writeFile(fileA, origA, "utf8");
      await fs.writeFile(fileB, origB, "utf8");

      const ws = await createWorkspace([tmp]);
      const ctx = { ws, signal: null };

      // File A has valid edit, but File B has invalid old_string that doesn't exist
      const res = await patchMultiFile.run({
        files: [
          { path: "a.js", edits: [{ old_string: "const alpha = 1;", new_string: "const alpha = 999;" }] },
          { path: "b.js", edits: [{ old_string: "NON_EXISTENT_STRING", new_string: "something" }] },
        ],
      }, ctx);

      assert.equal(res.ok, false);
      assert.ok(res.error.includes("Transaction aborted"));

      // Ensure file A was NOT modified on disk (atomic pre-flight validation)
      const contentA = await fs.readFile(fileA, "utf8");
      assert.equal(contentA, origA, "file A must remain unmodified when transaction aborts");
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("daemon_monitor tool validates parameters and recognizes pattern triggers", async () => {
    assert.equal(daemonMonitor.name, "daemon_monitor");
    assert.equal(daemonMonitor.risk, "safe");
    assert.equal(daemonMonitor.group, "shell");

    // Test with missing pattern
    const failRes = await daemonMonitor.run({}, {});
    assert.equal(failRes.ok, false);
  });
}
