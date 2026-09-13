import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { contextBudget, shrink, DEFAULT_WINDOW } from "../../src/context.js";
import { resolveWindow } from "../../src/tune.js";
import { suggestSimilarFile } from "../../src/tools/files.js";

export default function register(test, { assert, createWorkspace }) {
  // --- dynamic context scaling ---

  test("hosted models automatically scale context window beyond 16k default", () => {
    // Claude 3.7 Sonnet (200k)
    const claudeBudget = contextBudget({ model: "claude-3-7-sonnet" });
    assert.equal(claudeBudget.window, 200_000, "Claude gets full 200k context window");
    assert.ok(claudeBudget.usable > 130_000, "usable space reflects large window");

    // Gemini 2.5 Flash / Pro (1M)
    const geminiBudget = contextBudget({ model: "gemini-2.5-flash" });
    assert.equal(geminiBudget.window, 1_048_576, "Gemini gets 1M context window");
    assert.ok(geminiBudget.usable > 900_000);

    // GPT-4o (128k)
    const gptBudget = contextBudget({ model: "gpt-4o" });
    assert.equal(gptBudget.window, 128_000, "GPT-4o gets 128k context window");

    // DeepSeek Reasoner (128k)
    const deepseekBudget = contextBudget({ model: "deepseek-reasoner" });
    assert.equal(deepseekBudget.window, 128_000, "DeepSeek Reasoner gets 128k window");

    // Qwen3 Coder (262k)
    const qwenBudget = contextBudget({ model: "qwen/qwen3-coder" });
    assert.equal(qwenBudget.window, 262_144, "Qwen3 Coder gets 262k window");
  });

  test("explicit user setting for numCtx is strictly honored across all models", () => {
    const customBudget = contextBudget({
      model: "claude-3-7-sonnet",
      numCtx: 32_768,
      sources: { numCtx: "session" },
    });
    assert.equal(customBudget.window, 32_768, "user session override wins over model capability");
  });

  test("resolveWindow dynamically scales unpinned models while preserving explicit settings", () => {
    // Unpinned hosted model
    const resolvedClaude = resolveWindow({ config: { model: "claude-3-7-sonnet", numCtx: 16384, sources: { numCtx: "default" } } });
    assert.equal(resolvedClaude.tokens, 200_000);
    assert.equal(resolvedClaude.by, "model");

    // Unpinned Gemini
    const resolvedGemini = resolveWindow({ config: { model: "gemini-2.0-flash", numCtx: 16384, sources: { numCtx: "default" } } });
    assert.equal(resolvedGemini.tokens, 1_048_576);

    // Explicit user-pinned setting
    const pinned = resolveWindow({ config: { model: "claude-3-7-sonnet", numCtx: 65536, sources: { numCtx: "flag" } } });
    assert.equal(pinned.tokens, 65536);
    assert.equal(pinned.by, "your setting");
  });

  // --- reasoning reply expansion ---

  test("reasoning models receive expanded reply budget for extended CoT", () => {
    // Claude 3.7 with thinking mode
    const claudeThinking = contextBudget({ model: "claude-3-7-sonnet", thinking: true });
    assert.ok(claudeThinking.reply >= 32_000, "reasoning model gets large thinking reply budget");

    // DeepSeek Reasoner
    const deepseekReasoning = contextBudget({ model: "deepseek-reasoner" });
    assert.ok(deepseekReasoning.reply >= 32_000, "DeepSeek reasoner gets expanded reply budget");

    // Standard model with 128k window gets balanced generation budget
    const gptBudget = contextBudget({ model: "gpt-4o" });
    assert.equal(gptBudget.reply, 16_384, "standard 128k model gets 16k reply budget");

    // Small 8k window maintains proportional 20% allocation
    const smallBudget = contextBudget({ numCtx: 8192 });
    assert.equal(smallBudget.reply, 1638);
  });

  // --- structure-aware semantic trimming ---

  test("shrink preserves diff hunks and file headers instead of slicing blindly", () => {
    const diffText = [
      "diff --git a/cli/src/context.js b/cli/src/context.js",
      "index 1234..5678 100644",
      "--- a/cli/src/context.js",
      "+++ b/cli/src/context.js",
      "@@ -10,5 +10,12 @@ export function estimateTokens",
      " const a = 1;",
      ...Array.from({ length: 100 }, (_, i) => ` const intermediateLine_${i} = ${i};`),
      "@@ -80,4 +87,8 @@ export function contextBudget",
      " const b = 2;",
      " export default contextBudget;",
    ].join("\n");

    const shrunken = shrink(diffText, 500);
    assert.ok(shrunken.length < diffText.length, "trimmer reduces content length");
    assert.ok(shrunken.includes("diff --git"), "head diff header is preserved");
    assert.ok(shrunken.includes("--- a/cli/src/context.js"), "patch source line is preserved");
    assert.ok(shrunken.includes("characters of this older tool result were dropped to save context"), "standard drop note is present");
    assert.ok(shrunken.includes("export default contextBudget"), "tail export is preserved");
  });

  test("shrink preserves error messages and stack frames in multi-line tool outputs", () => {
    const errorOutput = [
      "Running security test runner...",
      "Test 1 passed",
      "Test 2 passed",
      ...Array.from({ length: 80 }, (_, i) => `log info message ${i} processed`),
      "Error: Target host returned AccessDenied on internal socket",
      "  at verifyEnvironmentHealth (cli/src/security/soc.js:42:15)",
      "  at async runAutonomousSocInvestigation (cli/src/security/soc.js:88:20)",
      "FAIL test/security/soc.test.js (1 failed, 2 passed)",
    ].join("\n");

    const shrunken = shrink(errorOutput, 600);
    assert.ok(shrunken.includes("Running security test runner"), "head test startup preserved");
    assert.ok(shrunken.includes("Error: Target host returned AccessDenied") || shrunken.includes("FAIL test/security"), "critical error or failure summary preserved");
  });

  // --- self-healing tool layer ---

  test("suggestSimilarFile locates files across workspace subdirectories", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "nastik-scale-"));
    try {
      await fs.mkdir(path.join(tmp, "app/sub/nested"), { recursive: true });
      await fs.writeFile(path.join(tmp, "app/sub/nested/target.js"), "export const ok = true;\n");
      await fs.writeFile(path.join(tmp, "package.json"), "{}\n");

      const ws = await createWorkspace([tmp]);

      // LLM asks for nested/target.js without app/sub/
      const suggestion1 = await suggestSimilarFile(ws, "nested/target.js");
      assert.equal(suggestion1, "app/sub/nested/target.js", "resolves missing root prefix");

      // LLM asks for bare basename target.js
      const suggestion2 = await suggestSimilarFile(ws, "target.js");
      assert.equal(suggestion2, "app/sub/nested/target.js", "resolves bare filename to full relative path");

      // Non-existent file with no resemblance returns null
      const suggestion3 = await suggestSimilarFile(ws, "completely_unrelated_xyz.py");
      assert.equal(suggestion3, null);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true }).catch(() => {});
    }
  });
}
