// The command line itself: the flags that let a user size Super Nastik to their own
// machine before a session starts. Each case runs the real entry point as a child
// process, because that is the only way to see what a user would see. No provider is
// contacted: every case either prints and exits, or fails while parsing.
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const ENTRY = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..", "..", "bin", "super-nastik.js",
);

function cli(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [ENTRY, ...args], {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, NO_COLOR: "1", SUPER_NASTIK_WINDOW: "0" },
    });
    let text = "";
    child.stdout.on("data", (chunk) => { text += chunk; });
    child.stderr.on("data", (chunk) => { text += chunk; });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, output: text }));
  });
}

export default function register(integration, { assert }) {
  integration("--settings prints every setting, grouped, with its default", async () => {
    const { code, output } = await cli(["--settings"]);
    assert.equal(code, 0);
    assert.match(output, /numCtx/);
    assert.match(output, /theme/);
    assert.match(output, /what it does/, "the table says what each key is for");
    assert.match(output, /--set numCtx=32k/, "and how to change one");
  });

  integration("--settings never prints a key, only that there is one", async () => {
    const { output } = await cli(["--settings"]);
    assert.match(output, /apiKey/);
    assert.match(output, /never printed/);
  });

  integration("--set takes any setting the schema knows, in the words a person uses", async () => {
    const { code, output } = await cli(["--set", "numCtx=32k", "--set", "theme=paper", "--help"]);
    assert.equal(code, 0, `a valid --set should not stop the run: ${output}`);
  });

  integration("--set refuses a value out of range, and says nothing was changed", async () => {
    const { code, output } = await cli(["--set", "numCtx=12", "--version"]);
    assert.equal(code, 2);
    assert.match(output, /numCtx/);
    assert.match(output, /between/);
  });

  integration("--set refuses a key that does not exist and points at the list", async () => {
    const { code, output } = await cli(["--set", "wardrobe=blue", "--version"]);
    assert.equal(code, 2);
    assert.match(output, /no setting called wardrobe/);
    assert.match(output, /--settings/);
  });

  integration("--set without key=value explains the shape rather than guessing", async () => {
    const { code, output } = await cli(["--set", "numCtx", "--version"]);
    assert.equal(code, 2);
    assert.match(output, /key=value/);
  });

  integration("the help names the flags that make it customisable", async () => {
    const { code, output } = await cli(["--help"]);
    assert.equal(code, 0);
    assert.match(output, /--theme <name>/);
    assert.match(output, /--set key=value/);
    assert.match(output, /--settings/);
    assert.match(output, /--num-ctx <n>/);
  });

  integration("--theme is accepted as a flag, like every other setting", async () => {
    const { code } = await cli(["--theme", "matrix", "--version"]);
    assert.equal(code, 0);
  });
}
