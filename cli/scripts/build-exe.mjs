// Build a shippable Super Nastik: a portable folder that runs with no npm install,
// and — where the toolchain allows it — a single executable.
//
// The package has no runtime dependencies, so there is nothing to bundle: the whole
// program is the ESM files in src/ and bin/. That makes both outputs simple.
//
//   1. portable  A folder holding the Node binary this script is run with, the source
//                tree, and a launcher. Copy it anywhere; it needs nothing installed.
//   2. exe       Node's own single-executable-application format. The sources travel
//                as one embedded asset and are unpacked to a cache folder on first
//                run, because SEA runs a CommonJS entry point and this package is
//                ESM. Injecting the blob needs postject, which is a build-time tool
//                and not a dependency of the product; when it is not available the
//                build says so and leaves the portable folder in place.
//
// Usage:  node scripts/build-exe.mjs [--out dist] [--portable-only]
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const WIN = process.platform === "win32";

function parseArgs(argv) {
  const options = { out: path.join(ROOT, "dist"), portableOnly: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--out") options.out = path.resolve(argv[index + 1] || options.out), (index += 1);
    else if (arg === "--portable-only") options.portableOnly = true;
    else if (arg === "--help" || arg === "-h") options.help = true;
  }
  return options;
}

async function readJson(file) {
  return JSON.parse(await fs.readFile(file, "utf8"));
}

// Every file the product needs at run time, relative to the package root. Tests,
// scripts and the git history are deliberately left out: a shipped build is the
// program, not the workshop.
async function sourceFiles() {
  const wanted = [];
  const walk = async (dir) => {
    for (const item of await fs.readdir(path.join(ROOT, dir), { withFileTypes: true })) {
      const rel = path.posix.join(dir, item.name);
      // A dotted folder here is state, not source: running the program from inside
      // bin/ leaves a .super-nastik with real session transcripts in it, and those
      // are the user's, not the product's. Nothing hidden goes into a build.
      if (item.name.startsWith(".")) continue;
      if (item.isDirectory()) await walk(rel);
      else if (item.name.endsWith(".js") || item.name.endsWith(".json")) wanted.push(rel);
    }
  };
  await walk("src");
  await walk("bin");
  for (const extra of ["package.json", "README.md", "LICENSE", "NASTIK.md"]) {
    try { await fs.access(path.join(ROOT, extra)); wanted.push(extra); } catch { /* optional */ }
  }
  return wanted;
}

function run(command, args, options = {}) {
  return new Promise((resolve) => {
    // A shell is needed on Windows to run a .cmd shim, and a shell means the words
    // have to be quoted here: a path with a space in it is the normal case on that
    // platform, not an edge case.
    const shell = options.shell ?? WIN;
    const quote = (word) => (shell && /[\s&|<>^]/.test(word) ? `"${word}"` : word);
    const child = spawn(shell ? quote(command) : command, shell ? args.map(quote) : args, {
      stdio: ["ignore", "pipe", "pipe"],
      ...options,
      shell,
    });
    let output = "";
    child.stdout?.on("data", (chunk) => { output += chunk; });
    child.stderr?.on("data", (chunk) => { output += chunk; });
    child.on("error", (error) => resolve({ ok: false, output: error.message }));
    child.on("close", (code) => resolve({ ok: code === 0, code, output }));
  });
}
// ─── the portable folder ────────────────────────────────────────────────────────

// A launcher rather than a rename: the Node binary has to be told which script to
// run, and a one-line shim is easier to trust than a wrapper compiled from nothing.
const CMD_LAUNCHER = [
  "@echo off",
  "setlocal",
  'set "HERE=%~dp0"',
  '"%HERE%node.exe" "%HERE%app\\bin\\super-nastik.js" %*',
  "endlocal",
  "",
].join("\r\n");

const SH_LAUNCHER = [
  "#!/bin/sh",
  '# Super Nastik — portable launcher. Published by Nastik AI.',
  'HERE=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)',
  'exec "$HERE/node" "$HERE/app/bin/super-nastik.js" "$@"',
  "",
].join("\n");

async function buildPortable(out, files, version) {
  const dir = path.join(out, `super-nastik-${version}-${process.platform}-${process.arch}`);
  await fs.rm(dir, { recursive: true, force: true });
  await fs.mkdir(path.join(dir, "app"), { recursive: true });

  for (const rel of files) {
    const target = path.join(dir, "app", rel);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.copyFile(path.join(ROOT, rel), target);
  }

  const node = path.join(dir, WIN ? "node.exe" : "node");
  await fs.copyFile(process.execPath, node);
  if (!WIN) await fs.chmod(node, 0o755);

  const launcher = path.join(dir, WIN ? "super-nastik.cmd" : "super-nastik");
  await fs.writeFile(launcher, WIN ? CMD_LAUNCHER : SH_LAUNCHER, "utf8");
  if (!WIN) await fs.chmod(launcher, 0o755);

  await fs.writeFile(path.join(dir, "README.txt"), [
    `Super Nastik ${version} — portable build`,
    "Published by Nastik AI. Proprietary — Copyright (c) 2026 Sai Ram Dash. All rights reserved.",
    "",
    WIN
      ? "Run super-nastik.cmd from a terminal, or pass a folder: super-nastik.cmd C:\\path\\to\\project"
      : "Run ./super-nastik from a terminal, or pass a folder: ./super-nastik ~/path/to/project",
    "",
    "Nothing is installed and nothing is written outside your own config folder.",
    "The Node runtime in this folder is the one the build was made with.",
    "",
  ].join("\n"), "utf8");

  return dir;
}
// ─── the single executable ──────────────────────────────────────────────────────

// The SEA entry point. It is CommonJS because that is what SEA runs, and it does as
// little as possible: unpack the ESM sources once per version, then hand over.
const BOOTSTRAP = `// Super Nastik single-executable bootstrap. Generated by scripts/build-exe.mjs.
"use strict";
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const sea = require("node:sea");

const payload = JSON.parse(sea.getAsset("app.json", "utf8"));
const home = process.env.SUPER_NASTIK_HOME || path.join(os.homedir(), ".super-nastik");
const root = path.join(home, "runtime", payload.version);
const stamp = path.join(root, ".complete");

if (!fs.existsSync(stamp)) {
  fs.rmSync(root, { recursive: true, force: true });
  for (const [rel, body] of Object.entries(payload.files)) {
    const target = path.join(root, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, body, "utf8");
  }
  fs.writeFileSync(stamp, payload.version, "utf8");
}

import(pathToFileURL(path.join(root, "bin", "super-nastik.js")).href).catch((error) => {
  process.stderr.write("Super Nastik could not start: " + (error && error.message) + "\\n");
  process.exit(1);
});
`;

async function buildExe(out, files, version) {
  const work = await fs.mkdtemp(path.join(os.tmpdir(), "nastik-sea-"));
  const payload = { version, files: {} };
  for (const rel of files) payload.files[rel] = await fs.readFile(path.join(ROOT, rel), "utf8");

  const bootstrap = path.join(work, "bootstrap.cjs");
  const asset = path.join(work, "app.json");
  const blob = path.join(work, "sea-prep.blob");
  const config = path.join(work, "sea-config.json");
  await fs.writeFile(bootstrap, BOOTSTRAP, "utf8");
  await fs.writeFile(asset, JSON.stringify(payload), "utf8");
  await fs.writeFile(config, `${JSON.stringify({
    main: bootstrap,
    output: blob,
    disableExperimentalSEAWarning: true,
    useSnapshot: false,
    useCodeCache: false,
    assets: { "app.json": asset },
  }, null, 2)}\n`, "utf8");

  const prepared = await run(process.execPath, ["--experimental-sea-config", config]);
  if (!prepared.ok) return { ok: false, why: `Node could not prepare the blob.\n${prepared.output.trim()}` };

  const exe = path.join(out, WIN ? "super-nastik.exe" : "super-nastik");
  await fs.mkdir(out, { recursive: true });
  await fs.rm(exe, { force: true });
  await fs.copyFile(process.execPath, exe);
  if (!WIN) await fs.chmod(exe, 0o755);

  // postject is a build-time tool. It is looked for in the usual places and never
  // installed silently, because a build script that reaches for the network without
  // being asked is a build script nobody can audit.
  const args = [exe, "NODE_SEA_BLOB", blob, "--sentinel-fuse", "NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2"];
  if (process.platform === "darwin") args.push("--macho-segment-name", "NODE_SEA");
  const local = path.join(ROOT, "node_modules", ".bin", WIN ? "postject.cmd" : "postject");
  const injected = await (async () => {
    try {
      await fs.access(local);
      return run(local, args);
    } catch {
      return run(WIN ? "postject.cmd" : "postject", args);
    }
  })();

  if (!injected.ok) {
    await fs.rm(exe, { force: true });
    return {
      ok: false,
      why: [
        "postject is not available, so the blob could not be injected.",
        "It is a build-time tool, not a dependency of Super Nastik. Install it when you want a single file:",
        "  npm install --no-save postject",
        "then run this script again. The portable folder above already runs anywhere.",
      ].join("\n"),
    };
  }
  await fs.rm(work, { recursive: true, force: true });
  return { ok: true, exe };
}
// ─── the script itself ──────────────────────────────────────────────────────────

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    process.stdout.write([
      "Build Super Nastik for distribution.",
      "",
      "  node scripts/build-exe.mjs [--out dist] [--portable-only]",
      "",
      "  --out <dir>       where to write the build (default dist)",
      "  --portable-only   skip the single executable and build only the folder",
      "",
    ].join("\n"));
    return;
  }

  const { version } = await readJson(path.join(ROOT, "package.json"));
  const files = await sourceFiles();
  process.stdout.write(`Super Nastik ${version}: ${files.length} files, Node ${process.version} on ${process.platform}-${process.arch}\n`);

  const folder = await buildPortable(options.out, files, version);
  process.stdout.write(`portable  ${folder}\n`);

  if (options.portableOnly) return;

  const major = Number(process.versions.node.split(".")[0]);
  if (major < 20) {
    process.stdout.write("exe       skipped: single executables need Node 20 or newer.\n");
    return;
  }

  const result = await buildExe(options.out, files, version);
  if (result.ok) process.stdout.write(`exe       ${result.exe}\n`);
  else process.stdout.write(`exe       not built. ${result.why}\n`);
}

main().catch((error) => {
  process.stderr.write(`${error.stack || error.message}\n`);
  process.exit(1);
});
