// Nastik AI — backend server
// Talks to your local Ollama instance and streams responses to the web UI.

import express from "express";
import cors from "cors";
import crypto from "crypto";
import path from "path";
import os from "os";
import fs from "fs/promises";
import { execFile } from "child_process";
import { promisify } from "util";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const execFileAsync = promisify(execFile);
const WORKSPACE_ROOT = path.resolve(__dirname, "..");

// ---- Configuration -------------------------------------------------------
// Change these if your setup is different.
const PORT = process.env.PORT || 3000;
const HOST = process.env.HOST || "127.0.0.1";
const BODY_LIMIT = process.env.BODY_LIMIT || "10mb";
const RESEARCH_FETCH_CONCURRENCY = Math.max(1, Number(process.env.RESEARCH_FETCH_CONCURRENCY) || 4);
const OLLAMA_HOST = process.env.OLLAMA_HOST || "http://127.0.0.1:11434";
const DEFAULT_MODEL = process.env.NASTIK_MODEL || "nastik-pico:base";
const NVIDIA_API_URL = process.env.NVIDIA_API_URL || "https://integrate.api.nvidia.com/v1/chat/completions";
const NVIDIA_API_KEY = process.env.NVIDIA_API_KEY || "";
const NVIDIA_MODEL = process.env.NVIDIA_MODEL || "minimaxai/minimax-m3";
const NVIDIA_MODELS = [NVIDIA_MODEL, "google/gemma-4-31b-it"];
const BUILTIN_SKILLS = {
  agent: { file: "agentSKILL.md", label: "Agent" },
  finance: { file: "financedataanalysisSKILL.md", label: "Finance Data" },
  coding: { label: "Coding", content: "Use a diagnose-first workflow. State the likely root cause, make the smallest focused change, preserve existing conventions, and validate with a targeted syntax, test, or runtime check. Explain changed behavior and remaining risk briefly." },
  writing: { label: "Writing", content: "Write for the requested audience and purpose. Lead with the answer, use clear structure, remove filler, preserve the requested tone, and provide a polished final draft that can be used directly." },
  research: { label: "Research", content: "Separate known facts, evidence, assumptions, and uncertainty. Prefer primary sources when available, compare conflicting evidence, and give a concise synthesis with useful next steps." },
  visualization: { label: "Data Visualization", content: "Choose a chart or table that matches the data and question. Label axes and units, preserve the supplied values, call synthetic data synthetic, and explain the main pattern without overstating it." },
};
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGIN || "")
  .split(",")
  .map((origin) => origin.trim())
  .filter(Boolean);

function isNvidiaModel(model) {
  return NVIDIA_MODELS.includes(String(model || "").trim());
}

function providerConfig(model) {
  if (isNvidiaModel(model)) {
    if (!NVIDIA_API_KEY) throw new Error("NVIDIA_API_KEY is not configured.");
    return {
      url: NVIDIA_API_URL,
      headers: { Authorization: `Bearer ${NVIDIA_API_KEY}`, Accept: "application/json" },
      remote: true,
      thinking: String(model || "").trim() === "google/gemma-4-31b-it",
    };
  }
  return {
    url: `${OLLAMA_HOST}/api/chat`,
    headers: { Accept: "application/json" },
    remote: false,
  };
}
// ---------------------------------------------------------------------------

const app = express();
app.disable("x-powered-by");

const clientRequests = new Map();
function rateLimit(limit = 120, windowMs = 60000) {
  return (req, res, next) => {
    const ip = req.ip || req.socket.remoteAddress || "127.0.0.1";
    const now = Date.now();
    const record = clientRequests.get(ip) || [];
    const valid = record.filter((t) => now - t < windowMs);
    if (valid.length >= limit) {
      return res.status(429).json({ error: "Rate limit exceeded. Please slow down." });
    }
    valid.push(now);
    clientRequests.set(ip, valid);
    next();
  };
}

setInterval(() => {
  const now = Date.now();
  for (const [ip, record] of clientRequests.entries()) {
    const valid = record.filter((t) => now - t < 60000);
    if (valid.length === 0) clientRequests.delete(ip);
    else clientRequests.set(ip, valid);
  }
}, 300000).unref();

app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  res.setHeader("Content-Security-Policy", "default-src 'self'; script-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data: https:; connect-src 'self' https:;");
  next();
});
app.use(cors(ALLOWED_ORIGINS.length ? { origin: ALLOWED_ORIGINS } : { origin: false }));
app.use(express.json({ limit: BODY_LIMIT }));
app.use(express.static(path.join(__dirname, "..", "public"), {
  maxAge: "1h",
  etag: true,
  setHeaders: (res, filePath) => {
    if (filePath.endsWith(".html")) res.setHeader("Cache-Control", "no-cache");
  },
}));

const TOOL_DEFINITIONS = [
  {
    type: "function",
    function: {
      name: "calculator",
      description: "Evaluate a basic arithmetic expression. Use for exact numerical calculations.",
      parameters: {
        type: "object",
        required: ["expression"],
        properties: { expression: { type: "string", description: "Numbers and arithmetic operators only" } },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "current_time",
      description: "Get the current local time and date.",
      parameters: {
        type: "object",
        properties: { timeZone: { type: "string", description: "IANA timezone, for example UTC or Asia/Kolkata" } },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "weather",
      description: "Get current weather and a short forecast for a named place. Use this for weather, temperature, rain, wind, or forecast questions. This uses public Open-Meteo data and needs no API key.",
      parameters: {
        type: "object",
        required: ["location"],
        properties: { location: { type: "string", description: "City, town, region, or country name" }, days: { type: "integer", minimum: 1, maximum: 7 } },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "public_api",
      description: "Call an approved public HTTPS JSON API with a GET request. Use this for live data when no specialized tool exists. Common keyless providers include REST Countries, Open Library, OpenAlex, Crossref, CoinPaprika, Frankfurter, OpenAQ, WorldTimeAPI, Nominatim, OpenStreetMap, SpaceX, TVMaze, PokeAPI, JSONPlaceholder, and GitHub public endpoints. Use only an approved HTTPS URL, never credentials or private endpoints.",
      parameters: {
        type: "object",
        required: ["url"],
        properties: {
          url: { type: "string", description: "Complete HTTPS URL for an approved public JSON endpoint" },
          query: { type: "object", additionalProperties: { type: "string" }, description: "Optional URL query parameters" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "syntax_check",
      description: "Check JavaScript, JSON, or Python source for syntax errors without executing it.",
      parameters: {
        type: "object",
        required: ["code", "language"],
        properties: {
          code: { type: "string", description: "Source code to check" },
          language: { type: "string", enum: ["javascript", "json", "python"] },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "code_runner",
      description: "Run a supplied JavaScript or Python snippet locally in a temporary directory and return stdout, stderr, and the exit code. Use to verify code behavior.",
      parameters: {
        type: "object",
        required: ["language", "code"],
        properties: {
          language: { type: "string", enum: ["javascript", "python"] },
          code: { type: "string", description: "Complete source code to execute" },
          timeoutMs: { type: "number", description: "Timeout from 500 to 10000 milliseconds" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "project_check",
      description: "Run an allowlisted project check without a shell: syntax-check frontend/backend files, run the no-browser frontend harness, npm test, or git diff --check. Prefer frontend_checks after any edit under public/ — it catches far more than a syntax check.",
      parameters: {
        type: "object",
        required: ["check"],
        properties: {
          check: { type: "string", enum: ["server_syntax", "frontend_syntax", "frontend_checks", "npm_test", "diff_check"] },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "workspace_file",
      description: "Read a project file using a workspace-relative path for security analysis and inspection. Direct file writes are disabled on the web interface.",
      parameters: {
        type: "object",
        required: ["operation", "path"],
        properties: {
          operation: { type: "string", enum: ["read"] },
          path: { type: "string", description: "Workspace-relative path, for example public/app.js" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "cvss_calculator",
      description: "Calculate the CVSS v3.1 base score, severity rating, and vector string from standard vulnerability metrics (Attack Vector, Complexity, Privileges, User Interaction, Scope, Confidentiality, Integrity, Availability).",
      parameters: {
        type: "object",
        required: ["attackVector", "attackComplexity", "privilegesRequired", "userInteraction", "scope", "confidentiality", "integrity", "availability"],
        properties: {
          attackVector: { type: "string", enum: ["NETWORK", "ADJACENT_NETWORK", "LOCAL", "PHYSICAL"] },
          attackComplexity: { type: "string", enum: ["LOW", "HIGH"] },
          privilegesRequired: { type: "string", enum: ["NONE", "LOW", "HIGH"] },
          userInteraction: { type: "string", enum: ["NONE", "REQUIRED"] },
          scope: { type: "string", enum: ["UNCHANGED", "CHANGED"] },
          confidentiality: { type: "string", enum: ["NONE", "LOW", "HIGH"] },
          integrity: { type: "string", enum: ["NONE", "LOW", "HIGH"] },
          availability: { type: "string", enum: ["NONE", "LOW", "HIGH"] },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "security_advisor",
      description: "Lookup standard cybersecurity remediation advice, OWASP Top 10 mappings, and secure implementation patterns for known vulnerabilities (SQLi, XSS, SSRF, IDOR, Hardcoded Secrets, Prototype Pollution).",
      parameters: {
        type: "object",
        required: ["vulnerability"],
        properties: {
          vulnerability: { type: "string", description: "Vulnerability name, CWE ID, or category" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "regex_tester",
      description: "Safely test a regular expression against text input with timeout and catastrophic backtracking guards. Assesses ReDoS vulnerability risk.",
      parameters: {
        type: "object",
        required: ["pattern", "input"],
        properties: {
          pattern: { type: "string", description: "Regular expression pattern" },
          flags: { type: "string", description: "Optional flags such as 'i', 'g', 'm'" },
          input: { type: "string", description: "Sample text to test against" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "jwt_inspector",
      description: "Decode and inspect a JSON Web Token (JWT) structure without verifying unknown signatures. Checks for dangerous misconfigurations such as 'none' algorithm, weak HMAC, missing expiration (exp), or exposed sensitive claims.",
      parameters: {
        type: "object",
        required: ["token"],
        properties: {
          token: { type: "string", description: "The JWT token string (header.payload.signature)" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "json_format",
      description: "Validate and pretty-print JSON without executing it.",
      parameters: { type: "object", required: ["json"], properties: { json: { type: "string" } } },
    },
  },
  {
    type: "function",
    function: {
      name: "text_stats",
      description: "Count characters, words, lines, and non-empty lines in text.",
      parameters: { type: "object", required: ["text"], properties: { text: { type: "string" } } },
    },
  },
  {
    type: "function",
    function: {
      name: "unit_convert",
      description: "Convert a numeric value between compatible length, mass, temperature, time, or data units.",
      parameters: {
        type: "object",
        required: ["value", "from", "to"],
        properties: {
          value: { type: "number" },
          from: { type: "string", description: "Source unit, for example km, lb, celsius, hours, or MB" },
          to: { type: "string", description: "Target unit, for example miles, kg, fahrenheit, minutes, or GB" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "base64",
      description: "Encode text as Base64 or decode a Base64 string. Use UTF-8 text.",
      parameters: {
        type: "object",
        required: ["operation", "text"],
        properties: {
          operation: { type: "string", enum: ["encode", "decode"] },
          text: { type: "string", description: "Text to encode or Base64 text to decode" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "hash_text",
      description: "Create a cryptographic digest of text using SHA-256, SHA-1, or MD5.",
      parameters: {
        type: "object",
        required: ["text"],
        properties: {
          text: { type: "string" },
          algorithm: { type: "string", enum: ["sha256", "sha1", "md5"] },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "chart_builder",
      description: "Build a Mermaid bar, line, or pie chart from labeled numeric data. Use only supplied or explicitly synthetic data.",
      parameters: {
        type: "object",
        required: ["labels", "values"],
        properties: {
          type: { type: "string", enum: ["bar", "line", "pie"] },
          title: { type: "string" },
          labels: { type: "array", items: { type: "string" }, description: "Category labels" },
          values: { type: "array", items: { type: "number" }, description: "One numeric value for each label" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "table_builder",
      description: "Build a Markdown data table from matching labels and numeric values.",
      parameters: {
        type: "object",
        required: ["labels", "values"],
        properties: {
          column: { type: "string", description: "Name for the value column" },
          labels: { type: "array", items: { type: "string" } },
          values: { type: "array", items: { type: "number" } },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "synthetic_data",
      description: "Generate a clearly synthetic numeric example dataset for demos or chart prototypes. Never use it as real-world evidence.",
      parameters: {
        type: "object",
        properties: {
          count: { type: "number", description: "Number of rows, from 1 to 50" },
          prefix: { type: "string", description: "Label prefix, for example Day" },
          pattern: { type: "string", enum: ["random", "trend", "seasonal"] },
          minimum: { type: "number" },
          maximum: { type: "number" },
          seed: { type: "number", description: "Optional repeatable seed" },
        },
      },
    },
  },
];
const TOOL_NAMES = new Set(TOOL_DEFINITIONS.map((tool) => tool.function.name));

const UNIT_GROUPS = {
  length: {
    meter: 1, meters: 1, m: 1, kilometer: 1000, kilometers: 1000, km: 1000,
    centimeter: 0.01, centimeters: 0.01, cm: 0.01, millimeter: 0.001, millimeters: 0.001, mm: 0.001,
    mile: 1609.344, miles: 1609.344, mi: 1609.344, yard: 0.9144, yards: 0.9144, yd: 0.9144,
    foot: 0.3048, feet: 0.3048, ft: 0.3048, inch: 0.0254, inches: 0.0254, in: 0.0254,
  },
  mass: {
    gram: 1, grams: 1, g: 1, kilogram: 1000, kilograms: 1000, kg: 1000,
    milligram: 0.001, milligrams: 0.001, mg: 0.001, pound: 453.59237, pounds: 453.59237, lb: 453.59237,
    ounce: 28.349523125, ounces: 28.349523125, oz: 28.349523125,
  },
  time: { second: 1, seconds: 1, s: 1, minute: 60, minutes: 60, min: 60, hour: 3600, hours: 3600, h: 3600, day: 86400, days: 86400 },
  data: { byte: 1, bytes: 1, kb: 1000, kilobyte: 1000, kilobytes: 1000, mb: 1000000, megabyte: 1000000, megabytes: 1000000, gb: 1000000000, gigabyte: 1000000000, gigabytes: 1000000000 },
};

function normaliseUnit(unit) {
  return String(unit || "").trim().toLowerCase().replace(/\s+/g, "_");
}

function convertTemperature(value, unit) {
  if (["c", "celsius", "°c"].includes(unit)) return value;
  if (["f", "fahrenheit", "°f"].includes(unit)) return (value - 32) * 5 / 9;
  if (["k", "kelvin"].includes(unit)) return value - 273.15;
  return null;
}

function convertUnit(value, from, to) {
  const temperatureUnits = ["c", "celsius", "°c", "f", "fahrenheit", "°f", "k", "kelvin"];
  if (temperatureUnits.includes(from) || temperatureUnits.includes(to)) {
    const celsius = convertTemperature(value, from);
    if (celsius === null) return { error: "Temperature conversions require Celsius, Fahrenheit, or Kelvin." };
    if (["c", "celsius", "°c"].includes(to)) return celsius;
    if (["f", "fahrenheit", "°f"].includes(to)) return celsius * 9 / 5 + 32;
    if (["k", "kelvin"].includes(to)) return celsius + 273.15;
    return null;
  }
  for (const [group, units] of Object.entries(UNIT_GROUPS)) {
    if (from in units && to in units) return { group, value: value * units[from] / units[to] };
  }
  return { error: "Those units are not compatible or are unsupported." };
}

async function executeTool(name, args = {}) {
  if (name === "calculator") {
    const expression = String(args.expression || "").trim();
      if (!expression || expression.length > 200 || !/^[0-9+\-*/%().\s^]+$/.test(expression)) {
      return { error: "Only basic arithmetic expressions are allowed." };
    }
    try {
      const result = Function(`"use strict"; return (${expression.replace(/\^/g, "**")})`)();
      if (!Number.isFinite(result)) return { error: "The calculation did not produce a finite number." };
      return { expression, result };
    } catch {
      return { error: "Could not evaluate the arithmetic expression." };
    }
  }
  if (name === "current_time") {
    const timeZone = typeof args.timeZone === "string" && args.timeZone.trim() ? args.timeZone.trim() : undefined;
    try {
      return { timeZone: timeZone || "local", iso: new Date().toISOString(), formatted: new Intl.DateTimeFormat("en", { dateStyle: "full", timeStyle: "long", timeZone }).format(new Date()) };
    } catch {
      return { error: "Unknown timezone. Use an IANA timezone such as UTC or Asia/Kolkata." };
    }
  }
  if (name === "weather") {
    const location = String(args.location || "").trim().slice(0, 120);
    if (!location) return { error: "A location is required for weather." };
    try {
      const geocodeResponse = await fetch(`https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(location)}&count=1&language=en&format=json`);
      const geocode = await geocodeResponse.json();
      const place = geocode.results?.[0];
      if (!place) return { error: `Could not find a location matching '${location}'.` };
      const days = Math.min(7, Math.max(1, Number(args.days) || 3));
      const forecastResponse = await fetch(`https://api.open-meteo.com/v1/forecast?latitude=${place.latitude}&longitude=${place.longitude}&current=temperature_2m,relative_humidity_2m,apparent_temperature,precipitation,weather_code,wind_speed_10m&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max&forecast_days=${days}&timezone=auto`);
      const forecast = await forecastResponse.json();
      if (!forecastResponse.ok || forecast.error) return { error: forecast.reason || "Weather provider failed." };
      return { source: "Open-Meteo", location: `${place.name}, ${place.country}`, timezone: forecast.timezone, current: forecast.current, daily: forecast.daily };
    } catch (error) {
      return { error: `Weather lookup failed: ${error.message}` };
    }
  }
  if (name === "public_api") return fetchPublicApi(args);
  if (name === "json_format") {
    const json = String(args.json || "");
    if (!json || json.length > 100000) return { error: "JSON must be between 1 and 100,000 characters." };
    try { return { valid: true, formatted: JSON.stringify(JSON.parse(json), null, 2) }; }
    catch (error) { return { valid: false, error: error.message }; }
  }
  if (name === "text_stats") {
    const text = String(args.text || "");
    if (text.length > 100000) return { error: "Text must be 100,000 characters or less." };
    const lines = text ? text.split(/\r?\n/) : [];
    return { characters: text.length, words: text.trim() ? text.trim().split(/\s+/).length : 0, lines: lines.length, nonEmptyLines: lines.filter((line) => line.trim()).length };
  }
  if (name === "code_runner") {
    const language = String(args.language || "").toLowerCase();
    const code = String(args.code || "");
    if (!['javascript', 'python'].includes(language)) return { error: "Only JavaScript and Python are supported." };
    if (!code || code.length > 100000) return { error: "Code must be between 1 and 100,000 characters." };
    const timeout = Math.max(500, Math.min(10000, Number(args.timeoutMs) || 5000));
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "nastik-run-"));
    const filename = path.join(directory, `snippet${language === "python" ? ".py" : ".js"}`);
    try {
      await fs.writeFile(filename, code, "utf8");
      const command = language === "python" ? "python" : process.execPath;
      const commandArgs = language === "python" ? [filename] : [filename];
      const result = await execFileAsync(command, commandArgs, { cwd: directory, timeout, windowsHide: true, maxBuffer: 20000, env: { PATH: process.env.PATH } });
      return { language, exitCode: 0, stdout: result.stdout.slice(0, 10000), stderr: result.stderr.slice(0, 10000), timedOut: false };
    } catch (error) {
      return { language, exitCode: typeof error.code === "number" ? error.code : 1, stdout: (error.stdout || "").slice(0, 10000), stderr: (error.stderr || error.message || "Execution failed").slice(0, 10000), timedOut: error.killed === true };
    } finally {
      await fs.rm(directory, { recursive: true, force: true }).catch(() => {});
    }
  }
  if (name === "project_check") {
    const check = String(args.check || "");
    const checks = {
      server_syntax: { command: process.execPath, args: ["--check", path.join(__dirname, "server.js")] },
      frontend_syntax: { command: process.execPath, args: ["--check", path.join(__dirname, "..", "public", "app.js")] },
      // The whole no-browser harness, not just a parse. This is what actually
      // catches the failures the browser would swallow: a stale getElementById,
      // an undefined custom property, a dropped CSS declaration, a settings
      // toggle wired to nothing, or NaN in the Thread's path data.
      frontend_checks: { command: process.execPath, args: [path.join(__dirname, "..", "tools", "check-frontend.mjs")] },
      npm_test: { command: process.platform === "win32" ? "npm.cmd" : "npm", args: ["test", "--", "--runInBand"] },
      diff_check: { command: "git", args: ["diff", "--check"] },
    };
    if (!checks[check]) return { error: "Unknown project check." };
    try {
      const result = await execFileAsync(checks[check].command, checks[check].args, { cwd: path.join(__dirname, ".."), timeout: 15000, windowsHide: true, maxBuffer: 20000, env: { PATH: process.env.PATH } });
      return { check, passed: true, exitCode: 0, stdout: result.stdout.slice(0, 10000), stderr: result.stderr.slice(0, 10000) };
    } catch (error) {
      return { check, passed: false, exitCode: typeof error.code === "number" ? error.code : 1, stdout: (error.stdout || "").slice(0, 10000), stderr: (error.stderr || error.message || "Check failed").slice(0, 10000) };
    }
  }
  if (name === "workspace_file") {
    const operation = String(args.operation || "").toLowerCase();
    const relativePath = String(args.path || "").trim().replace(/\\/g, "/");
    if (!relativePath || relativePath.startsWith("/") || relativePath.includes("../") || relativePath === "..") return { error: "Use a safe workspace-relative path without parent traversal." };
    if (/(^|\/)(\.git|node_modules)(\/|$)|(^|\/)(\.env|\.env\.)/i.test(relativePath)) return { error: "Access to repository metadata, dependencies, and environment files is blocked." };
    const target = path.resolve(WORKSPACE_ROOT, relativePath);
    if (!target.startsWith(`${WORKSPACE_ROOT}${path.sep}`)) return { error: "Path must remain inside the workspace." };
    if (operation === "read") {
      try {
        const content = await fs.readFile(target, "utf8");
        return { operation, path: relativePath, content: content.slice(0, 200000), truncated: content.length > 200000 };
      } catch (error) {
        return { operation, path: relativePath, error: error.code === "ENOENT" ? "File not found." : "Unable to read file." };
      }
    }
    if (operation === "write") {
      return { error: "Direct file writes are disabled on the web interface for production security. Use the desktop app or CLI for local modifications." };
    }
    return { error: "Operation must be read." };
  }
  if (name === "cvss_calculator") {
    const avMap = { NETWORK: 0.85, ADJACENT_NETWORK: 0.62, LOCAL: 0.55, PHYSICAL: 0.2 };
    const acMap = { LOW: 0.77, HIGH: 0.44 };
    const prMapU = { NONE: 0.85, LOW: 0.62, HIGH: 0.27 };
    const prMapC = { NONE: 0.85, LOW: 0.68, HIGH: 0.5 };
    const uiMap = { NONE: 0.85, REQUIRED: 0.62 };
    const ciaMap = { NONE: 0.0, LOW: 0.22, HIGH: 0.56 };

    const av = String(args.attackVector || "NETWORK").toUpperCase();
    const ac = String(args.attackComplexity || "LOW").toUpperCase();
    const pr = String(args.privilegesRequired || "NONE").toUpperCase();
    const ui = String(args.userInteraction || "NONE").toUpperCase();
    const scope = String(args.scope || "UNCHANGED").toUpperCase();
    const c = String(args.confidentiality || "HIGH").toUpperCase();
    const i = String(args.integrity || "HIGH").toUpperCase();
    const a = String(args.availability || "NONE").toUpperCase();

    const scopeChanged = scope === "CHANGED";
    const prVal = scopeChanged ? (prMapC[pr] ?? 0.85) : (prMapU[pr] ?? 0.85);
    const exploitability = 8.22 * (avMap[av] ?? 0.85) * (acMap[ac] ?? 0.77) * prVal * (uiMap[ui] ?? 0.85);

    const iss = 1 - ((1 - (ciaMap[c] ?? 0)) * (1 - (ciaMap[i] ?? 0)) * (1 - (ciaMap[a] ?? 0)));
    let impact = 0;
    if (scopeChanged) {
      impact = 7.52 * (iss - 0.029) - 3.25 * Math.pow(iss - 0.02, 15);
    } else {
      impact = 6.42 * iss;
    }

    let baseScore = 0;
    if (impact > 0) {
      if (!scopeChanged) {
        baseScore = Math.min(10, Math.ceil((impact + exploitability) * 10) / 10);
      } else {
        baseScore = Math.min(10, Math.ceil((1.08 * (impact + exploitability)) * 10) / 10);
      }
    }

    let severity = "NONE";
    if (baseScore >= 9.0) severity = "CRITICAL";
    else if (baseScore >= 7.0) severity = "HIGH";
    else if (baseScore >= 4.0) severity = "MEDIUM";
    else if (baseScore >= 0.1) severity = "LOW";

    const avCode = { NETWORK: "N", ADJACENT_NETWORK: "A", LOCAL: "L", PHYSICAL: "P" }[av] || "N";
    const acCode = { LOW: "L", HIGH: "H" }[ac] || "L";
    const prCode = { NONE: "N", LOW: "L", HIGH: "H" }[pr] || "N";
    const uiCode = { NONE: "N", REQUIRED: "R" }[ui] || "N";
    const sCode = scopeChanged ? "C" : "U";
    const cCode = { NONE: "N", LOW: "L", HIGH: "H" }[c] || "N";
    const iCode = { NONE: "N", LOW: "L", HIGH: "H" }[i] || "N";
    const aCode = { NONE: "N", LOW: "L", HIGH: "H" }[a] || "N";
    const vector = `CVSS:3.1/AV:${avCode}/AC:${acCode}/PR:${prCode}/UI:${uiCode}/S:${sCode}/C:${cCode}/I:${iCode}/A:${aCode}`;

    return {
      vector,
      baseScore: Number(baseScore.toFixed(1)),
      severity,
      exploitabilityScore: Number(exploitability.toFixed(1)),
      impactScore: Number(impact.toFixed(1)),
    };
  }
  if (name === "security_advisor") {
    const vuln = String(args.vulnerability || "").trim().toLowerCase();
    const ADVICE_DATABASE = {
      sqli: {
        title: "SQL Injection (CWE-89 / OWASP A03:2021)",
        impact: "Allows attackers to bypass authentication, read, modify, or delete database contents, and potentially achieve remote code execution via database extensions.",
        remediation: [
          "Use parameterized queries / prepared statements with placeholder syntax (? or $1) for ALL user inputs.",
          "Adopt a type-safe ORM / query builder (e.g. Prisma, Knex) and never concatenate raw user strings into queries.",
          "Apply the principle of least privilege to database connection credentials.",
          "Use input validation / allowlists for dynamic identifiers like table names or sort directions that cannot be parameterized.",
        ],
      },
      xss: {
        title: "Cross-Site Scripting (CWE-79 / OWASP A03:2021)",
        impact: "Allows attackers to execute arbitrary JavaScript in the victim's browser, steal session tokens / cookies, and perform unauthorized actions.",
        remediation: [
          "Context-aware output encoding (HTML entity encoding, attribute encoding, JavaScript string encoding).",
          "Never assign untrusted input to innerHTML, outerHTML, or document.write; use textContent or safe DOM nodes.",
          "Deploy a strict Content Security Policy (CSP) forbidding unsafe-inline scripts.",
          "Set the HttpOnly and SameSite=Strict / Lax flags on authentication session cookies.",
        ],
      },
      ssrf: {
        title: "Server-Side Request Forgery (CWE-918 / OWASP A10:2021)",
        impact: "Forces the backend server to make unauthorized HTTP requests to internal networks, cloud metadata services (169.254.169.254), or local services.",
        remediation: [
          "Enforce strict host allowlists for outgoing requests; never allow arbitrary user-supplied URLs.",
          "Block private / link-local IP ranges (127.0.0.0/8, 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, 169.254.169.254, ::1).",
          "Disable HTTP redirect following or re-validate redirect target URLs against the allowlist.",
          "Use an isolated egress proxy or container network policy to isolate network reachability.",
        ],
      },
      idor: {
        title: "Insecure Direct Object Reference (CWE-639 / OWASP A01:2021)",
        impact: "Allows attackers to access or modify records belonging to other users simply by changing identifier parameters (e.g. /api/user/123 to /api/user/124).",
        remediation: [
          "Always perform tenant-isolation and ownership verification on the server for every object access.",
          "Query by both tenant/user ID and resource ID (e.g., SELECT * FROM orders WHERE id = $1 AND user_id = $2).",
          "Use indirect reference maps or unguessable UUIDs (UUIDv4) rather than sequential integer IDs.",
        ],
      },
      secret: {
        title: "Hardcoded Secrets & API Keys (CWE-798 / OWASP A02:2021)",
        impact: "Exposes administrative credentials, cloud provider keys, database passwords, or JWT secrets in source code or client bundles.",
        remediation: [
          "Store secrets in environment variables (.env kept outside version control) or a dedicated secrets manager (Vault, AWS Secrets Manager).",
          "Add pre-commit hooks and CI git-secrets scanners to prevent pushing credentials.",
          "Immediately revoke and rotate any secret that was committed to version control.",
        ],
      },
      prototype_pollution: {
        title: "Prototype Pollution (CWE-1321 / OWASP A03:2021)",
        impact: "Modifying Object.prototype properties leads to application crashes (DoS), logic tampering, or remote code execution.",
        remediation: [
          "Freeze Object.prototype via Object.freeze(Object.prototype) during bootstrap.",
          "Sanitize object keys: reject keys named '__proto__', 'constructor', or 'prototype'.",
          "Use Object.create(null) or Map for key-value dictionaries.",
          "Keep lodash, minimist, and merge utilities upgraded to non-vulnerable versions.",
        ],
      },
    };

    const matchKey = Object.keys(ADVICE_DATABASE).find((k) => vuln.includes(k)) || "sqli";
    return ADVICE_DATABASE[matchKey];
  }
  if (name === "regex_tester") {
    const pattern = String(args.pattern || "");
    const flags = String(args.flags || "").replace(/[^gimsuy]/g, "");
    const input = String(args.input || "");
    if (!pattern || pattern.length > 500) return { error: "Pattern must be between 1 and 500 characters." };
    if (input.length > 10000) return { error: "Input text must be 10,000 characters or less." };

    const redosSuspect = /(\+|\*|\{[0-9]+,\})\s*(\+|\*|\{[0-9]+,\})/.test(pattern)
      || /\((?:[^()]+[+*])+\)[+*]/.test(pattern);

    try {
      const regex = new RegExp(pattern, flags);
      const start = Date.now();
      const matches = [];
      let m;
      if (regex.global) {
        let count = 0;
        while ((m = regex.exec(input)) !== null && count < 50) {
          matches.push({ match: m[0], index: m.index, groups: m.slice(1) });
          if (m.index === regex.lastIndex) regex.lastIndex++;
          count++;
          if (Date.now() - start > 200) throw new Error("Execution timed out (possible ReDoS).");
        }
      } else {
        m = regex.exec(input);
        if (m) matches.push({ match: m[0], index: m.index, groups: m.slice(1) });
      }
      return {
        valid: true,
        pattern,
        flags,
        matched: matches.length > 0,
        matchCount: matches.length,
        matches,
        redosRisk: redosSuspect ? "HIGH (nested quantifiers detected; review for ReDoS vulnerability)" : "LOW",
        elapsedMs: Date.now() - start,
      };
    } catch (err) {
      return { valid: false, error: err.message, redosRisk: redosSuspect ? "HIGH" : "UNKNOWN" };
    }
  }
  if (name === "jwt_inspector") {
    const token = String(args.token || "").trim();
    const parts = token.split(".");
    if (parts.length !== 3) return { error: "Invalid JWT format. A valid token must have 3 dot-separated parts (header.payload.signature)." };

    const decodePart = (str) => {
      try {
        const base64 = str.replace(/-/g, "+").replace(/_/g, "/");
        const padded = base64.padEnd(base64.length + (4 - base64.length % 4) % 4, "=");
        return JSON.parse(Buffer.from(padded, "base64").toString("utf8"));
      } catch {
        return null;
      }
    };

    const header = decodePart(parts[0]);
    const payload = decodePart(parts[1]);
    if (!header || !payload) return { error: "Failed to decode JWT header or payload as JSON." };

    const issues = [];
    if (!header.alg || header.alg.toLowerCase() === "none") {
      issues.push("CRITICAL: Token uses 'none' algorithm (vulnerable to algorithm confusion / authentication bypass).");
    }
    if (header.alg === "HS256" && (header.typ === "JWT" || !header.typ)) {
      issues.push("NOTE: Token uses symmetric HMAC (HS256). Verify secret has high entropy (>= 256 bits).");
    }
    const nowSec = Math.floor(Date.now() / 1000);
    if (typeof payload.exp === "number") {
      if (payload.exp < nowSec) issues.push(`HIGH: Token expired ${nowSec - payload.exp} seconds ago.`);
      if (typeof payload.iat === "number" && (payload.exp - payload.iat) > 86400 * 30) {
        issues.push("MEDIUM: Excessive token lifetime (greater than 30 days).");
      }
    } else {
      issues.push("HIGH: Token lacks 'exp' (expiration) claim; token never expires.");
    }

    const sensitiveKeys = ["password", "secret", "private_key", "api_key", "token", "ssn", "credit_card"];
    for (const key of Object.keys(payload)) {
      if (sensitiveKeys.some((s) => key.toLowerCase().includes(s))) {
        issues.push(`WARNING: Sensitive claim '${key}' detected in unencrypted JWT payload.`);
      }
    }

    return {
      header,
      payload,
      hasSignature: Boolean(parts[2]),
      securityIssues: issues,
      verdict: issues.some((i) => i.startsWith("CRITICAL") || i.startsWith("HIGH")) ? "INSECURE" : "PASSABLE",
    };
  }
  if (name === "unit_convert") {
    const value = Number(args.value);
    const from = normaliseUnit(args.from);
    const to = normaliseUnit(args.to);
    if (!Number.isFinite(value) || Math.abs(value) > 1e100 || !from || !to) return { error: "Provide a finite numeric value and both source and target units." };
    const converted = convertUnit(value, from, to);
    if (typeof converted === "number") return { value, from, to, result: converted };
    if (converted?.value !== undefined) return { value, from, to, result: converted.value, group: converted.group };
    return converted;
  }
  if (name === "base64") {
    const text = String(args.text || "");
    const operation = String(args.operation || "encode").toLowerCase();
    if (text.length > 100000) return { error: "Text must be 100,000 characters or less." };
    if (operation === "encode") return { operation, result: Buffer.from(text, "utf8").toString("base64") };
    if (operation === "decode") {
      if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(text)) return { error: "Invalid Base64 input." };
      return { operation, result: Buffer.from(text, "base64").toString("utf8") };
    }
    return { error: "Operation must be encode or decode." };
  }
  if (name === "hash_text") {
    const text = String(args.text || "");
    const algorithm = String(args.algorithm || "sha256").toLowerCase();
    if (text.length > 100000) return { error: "Text must be 100,000 characters or less." };
    if (!["sha256", "sha1", "md5"].includes(algorithm)) return { error: "Algorithm must be sha256, sha1, or md5." };
    return { algorithm, hash: crypto.createHash(algorithm).update(text, "utf8").digest("hex") };
  }
  if (name === "chart_builder") {
    const labels = Array.isArray(args.labels) ? args.labels.map((label) => String(label).slice(0, 40)).slice(0, 30) : [];
    const values = Array.isArray(args.values) ? args.values.map(Number).slice(0, 30) : [];
    const type = ["line", "pie"].includes(args.type) ? args.type : "bar";
    const title = String(args.title || "Chart").replace(/["\r\n]/g, "'").slice(0, 100);
    if (!labels.length || labels.length !== values.length || values.some((value) => !Number.isFinite(value))) {
      return { error: "Provide matching labels and finite numeric values." };
    }
    if (type === "pie" && values.some((value) => value < 0)) return { error: "Pie chart values must be zero or greater." };
    const cleanLabels = labels.map((label) => `"${label.replace(/"/g, "'")}"`).join(", ");
    if (type === "pie") {
      const chart = ["```mermaid", "pie showData", `  title "${title}"`, ...labels.map((label, index) => `  "${label.replace(/"/g, "'")}" : ${values[index]}`), "```"].join("\n");
      return { type, title, labels, values, mermaid: chart };
    }
    const maximum = Math.max(...values, 0);
    const minimum = Math.min(...values, 0);
    const padding = Math.max((maximum - minimum) * 0.1, 1);
    const lower = Math.floor(minimum - padding);
    const upper = Math.ceil(maximum + padding);
    const chart = [
      "```mermaid",
      "xychart-beta",
      `  title "${title}"`,
      `  x-axis [${cleanLabels}]`,
      `  y-axis "Value" ${lower} --> ${upper}`,
      `  ${type} [${values.join(", ")}]`,
      "```",
    ].join("\n");
    return { type, title, labels, values, mermaid: chart };
  }
  if (name === "table_builder") {
    const labels = Array.isArray(args.labels) ? args.labels.map((label) => String(label).slice(0, 80)).slice(0, 50) : [];
    const values = Array.isArray(args.values) ? args.values.map(Number).slice(0, 50) : [];
    const column = String(args.column || "Value").replace(/[|\r\n]/g, " ").slice(0, 40);
    if (!labels.length || labels.length !== values.length || values.some((value) => !Number.isFinite(value))) {
      return { error: "Provide matching labels and finite numeric values." };
    }
    const markdown = [`| Label | ${column} |`, "| --- | ---: |", ...labels.map((label, index) => `| ${label.replace(/\|/g, "\\|")} | ${values[index]} |`)].join("\n");
    return { column, labels, values, markdown };
  }
  if (name === "synthetic_data") {
    const count = Math.max(1, Math.min(50, Math.floor(Number(args.count) || 7)));
    const minimum = Number.isFinite(Number(args.minimum)) ? Number(args.minimum) : 0;
    const maximum = Number.isFinite(Number(args.maximum)) ? Number(args.maximum) : 100;
    if (maximum <= minimum) return { error: "maximum must be greater than minimum." };
    const prefix = String(args.prefix || "Item").replace(/[|\r\n]/g, " ").slice(0, 30);
    const pattern = ["trend", "seasonal"].includes(args.pattern) ? args.pattern : "random";
    let seed = Number.isFinite(Number(args.seed)) ? Number(args.seed) >>> 0 : 123456789;
    const random = () => {
      seed = (1664525 * seed + 1013904223) >>> 0;
      return seed / 4294967296;
    };
    const span = maximum - minimum;
    const values = Array.from({ length: count }, (_, index) => {
      const noise = random() - 0.5;
      const progress = count === 1 ? 0.5 : index / (count - 1);
      const signal = pattern === "trend" ? progress : pattern === "seasonal" ? (Math.sin(index * Math.PI / 2) + 1) / 2 : random();
      return Number((minimum + span * Math.max(0, Math.min(1, signal + noise * 0.18))).toFixed(2));
    });
    const labels = values.map((_, index) => `${prefix} ${index + 1}`);
    return { synthetic: true, pattern, labels, values, rows: labels.map((label, index) => ({ label, value: values[index] })), note: "Synthetic example data; not real-world evidence." };
  }
  if (name === "syntax_check") {
    const code = String(args.code || "");
    const language = String(args.language || "").toLowerCase();
    if (!code || code.length > 100000) return { error: "Source must be between 1 and 100,000 characters." };
    if (!["javascript", "json", "python"].includes(language)) return { error: "Only JavaScript, JSON, and Python are supported." };
    if (language === "json") {
      try { JSON.parse(code); return { language, valid: true, message: "Valid JSON." }; }
      catch (error) { return { language, valid: false, message: error.message }; }
    }
    const extension = language === "python" ? ".py" : ".js";
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "nastik-syntax-"));
    const filename = path.join(directory, `source${extension}`);
    try {
      await fs.writeFile(filename, code, "utf8");
      const command = language === "python" ? "python" : process.execPath;
      const argsForCheck = language === "python" ? ["-m", "py_compile", filename] : ["--check", filename];
      await execFileAsync(command, argsForCheck, { timeout: 5000, windowsHide: true });
      return { language, valid: true, message: `Valid ${language} syntax.` };
    } catch (error) {
      return { language, valid: false, message: (error.stderr || error.message || "Syntax error").trim().slice(0, 2000) };
    } finally {
      await fs.rm(directory, { recursive: true, force: true }).catch(() => {});
    }
  }
  return { error: `Tool '${name}' is not available.` };
}

const PUBLIC_API_HOSTS = new Set([
  "api.open-meteo.com", "geocoding-api.open-meteo.com", "api.frankfurter.app", "open.er-api.com", "api.exchangerate.host", "api.coinpaprika.com", "api.coingecko.com", "api.github.com", "registry.npmjs.org", "pypi.org", "jsonplaceholder.typicode.com", "dummyjson.com", "reqres.in", "dog.ceo", "catfact.ninja", "uselessfacts.jsph.pl", "quotable.io", "api.quotable.io", "openlibrary.org", "gutendex.com", "pokeapi.co", "swapi.dev", "rickandmortyapi.com", "restcountries.com", "countriesnow.space", "api.universities.hipolabs.com", "agify.io", "genderize.io", "nationalize.io", "ipapi.co", "ipwho.is", "ipinfo.io", "zippopotam.us", "api.zippopotam.us", "sunrise-sunset.org", "api.sunrise-sunset.org", "timeapi.io", "worldtimeapi.org", "api.aladhan.com", "api.dictionaryapi.dev", "api.datamuse.com", "api.adviceslip.com", "api.chucknorris.io", "official-joke-api.appspot.com", "jokeapi.dev", "v2.jokeapi.dev", "api.breakingbadquotes.xyz", "api.gameofthronesquotes.xyz", "randomuser.me", "random-data-api.com", "fakerapi.it", "api.publicapis.org", "api.coindesk.com", "min-api.cryptocompare.com", "api.nbp.pl", "api.nomics.com", "api.tradingeconomics.com", "datausa.io", "api.census.gov", "api.worldbank.org", "api.imf.org", "api.oecd.org", "api.statista.com", "api.transportapi.com", "transportapi.com", "api.tfl.gov.uk", "api.vasttrafik.se", "api.translink.ca", "api.bart.gov", "api.openstreetmap.org", "nominatim.openstreetmap.org", "router.project-osrm.org", "api.mapbox.com", "api.nasa.gov", "api.spacexdata.com", "ll.thespacedevs.com", "api.le-systeme-solaire.net", "api.genshin.dev", "api.jikan.moe", "api.mangadex.org", "api.tvmaze.com", "api.tvshowtime.com", "www.episodate.com", "api.themoviedb.org", "api.tvdb.com", "www.omdbapi.com", "api.openweathermap.org", "api.weatherapi.com", "api.weather.gov", "api.met.no", "api.waqi.info", "api.openaq.org", "api.pollen.com", "api.spoonacular.com", "www.themealdb.com", "www.thecocktaildb.com", "api.nal.usda.gov", "api.edamam.com", "api.github.com", "gitlab.com", "api.gitter.im", "hub.docker.com", "crates.io", "rubygems.org", "packagist.org", "api.stackexchange.com", "stackoverflow.com", "api.crossref.org", "api.semanticscholar.org", "api.openalex.org", "eutils.ncbi.nlm.nih.gov", "api.arxiv.org", "export.arxiv.org", "api.gutenberg.org", "archive.org", "commons.wikimedia.org", "en.wikipedia.org", "wikimedia.org", "api.wikimedia.org", "api.waifu.pics", "api.npoint.io", "httpbin.org", "postman-echo.com", "api.ipify.org", "icanhazdadjoke.com", "randomfox.ca", "shibe.online", "api.thedogapi.com", "api.thecatapi.com", "api.kanye.rest", "evilinsult.com", "api.f1api.dev", "ergast.com", "api.nba.net", "site.api.espn.com", "api.football-data.org", "api.openligadb.de", "api.weatherbit.io", "api.worldnewsapi.com", "newsapi.org", "gnews.io", "api.currentsapi.services", "api.rss2json.com", "api.allorigins.win", "cors.isomorphic-git.org", "api.inaturalist.org", "api.gbif.org", "api.itis.gov", "api.fishbase.org", "api.opentopodata.org", "api.elevationapi.com", "api.mathjs.org", "api.wolframalpha.com", "api.qrserver.com", "quickchart.io", "image-charts.com", "api.exchangerate-api.com", "api.currencyapi.com", "api.postcodes.io", "api.gov.uk", "api.nhtsa.gov", "vpic.nhtsa.dot.gov", "api.fda.gov", "clinicaltrials.gov", "api.usa.gov", "api.data.gov", "api.weather.gov", "api.usaspending.gov", "api.congress.gov", "api.opensecrets.org", "api.elections.org", "api.usa.gov"
]);

async function fetchPublicApi(args = {}) {
  let target;
  try { target = new URL(String(args.url || "")); } catch { return { error: "Use a complete HTTPS URL from an approved public API." }; }
  if (target.protocol !== "https:" || !PUBLIC_API_HOSTS.has(target.hostname.toLowerCase()) || target.username || target.password) {
    return { error: "This public API host is not approved. Use one of the documented allowlisted public providers." };
  }
  if (args.query && typeof args.query === "object" && !Array.isArray(args.query)) {
    for (const [key, value] of Object.entries(args.query).slice(0, 20)) target.searchParams.set(String(key).slice(0, 80), String(value).slice(0, 300));
  }
  try {
    const response = await fetch(target, { signal: AbortSignal.timeout(8000), headers: { Accept: "application/json", "User-Agent": "Nastik-AI/1.0 (public-data-tool)" } });
    const contentType = response.headers.get("content-type") || "";
    const text = await response.text();
    if (!response.ok) return { error: `Public API responded ${response.status}.`, status: response.status, url: target.toString() };
    if (text.length > 1000000) return { error: "The public API response exceeded the 1 MB safety limit." };
    if (!contentType.includes("json")) return { error: "The approved endpoint did not return JSON." };
    try { return { source: target.hostname, url: target.toString(), data: JSON.parse(text) }; }
    catch { return { error: "The public API returned invalid JSON.", source: target.hostname }; }
  } catch (error) {
    return { error: `Public API request failed: ${error.message}` };
  }
}

function detectAutomaticTool(messages) {
  const latest = [...messages].reverse().find((message) => message.role === "user")?.content || "";
  const query = latest.replace(/<assistant_guidance>[\s\S]*?<\/assistant_guidance>/gi, "").trim();
  const arithmetic = query.match(/(?:calculate|compute|evaluate|solve|add|sum|subtract|minus|multiply|multiple|times|divide|divided|what is|what's)\s+((?:\d+(?:\.\d+)?\s*[+\-*/%^()]\s*)+\d+(?:\.\d+)?)/i);
  const bareArithmetic = query;
  const isArithmeticOnly = /\d/.test(bareArithmetic)
    && /[+\-*/%^]/.test(bareArithmetic)
    && /^[\d\s.+\-*/%^()]+$/.test(bareArithmetic)
    && !/^\d{4}-\d{1,2}-\d{1,2}$/.test(bareArithmetic);
  if (arithmetic || isArithmeticOnly) {
    return { name: "calculator", args: { expression: arithmetic?.[1].trim() || bareArithmetic } };
  }
  if (/^\s*(?:what is the )?(?:current|local) time(?:\s|[?.!]|$)|^\s*(?:what time is it|today's date|current date)\b/i.test(query)) {
    const zone = query.match(/\b(?:in|for)\s+([A-Za-z_]+\/[A-Za-z_]+)\b/i)?.[1];
    return { name: "current_time", args: zone ? { timeZone: zone } : {} };
  }
  if (/\b(check|validate|lint|find errors in)\b.*\b(syntax|code|javascript|python|json)\b/i.test(query)) {
    const language = /\bpython\b/i.test(query) ? "python" : /\bjson\b/i.test(query) ? "json" : "javascript";
    const code = query.match(/```[\w+-]*\s*([\s\S]*?)```/)?.[1] || "";
    if (code) return { name: "syntax_check", args: { code, language } };
  }
  const jsonMatch = latest.match(/\b(format|pretty print|validate)\b.*?json\s*[:\n]?\s*(```json\s*)?([\[{][\s\S]*[\]}])\s*```?/i);
  if (jsonMatch) return { name: "json_format", args: { json: jsonMatch[3] } };
  if (/\b(count|how many)\b.*\b(words|characters|lines)\b/i.test(latest)) {
    const text = latest.match(/```[\w+-]*\s*([\s\S]*?)```/)?.[1] || latest.split(/\b(words|characters|lines)\b/i).pop() || "";
    return { name: "text_stats", args: { text: text.trim() } };
  }
  const conversion = latest.match(/(?:convert|change|how much is)\s+(-?\d+(?:\.\d+)?)\s*([a-z°]+)\s+(?:to|in)\s+([a-z°]+)/i);
  if (conversion) return { name: "unit_convert", args: { value: Number(conversion[1]), from: conversion[2], to: conversion[3] } };
  if (/\b(?:encode|decode)\b.*\bbase64\b/i.test(latest)) {
    const operation = /\bdecode\b/i.test(latest) ? "decode" : "encode";
    const text = latest.match(/```[\w+-]*\s*([\s\S]*?)```/)?.[1] || latest.split(/\bbase64\b/i).pop() || "";
    return { name: "base64", args: { operation, text: text.trim() } };
  }
  if (/\b(?:hash|digest|checksum)\b/i.test(latest)) {
    const algorithm = latest.match(/\b(sha-?256|sha-?1|md5)\b/i)?.[1]?.replace("-", "").toLowerCase() || "sha256";
    const text = latest.match(/```[\w+-]*\s*([\s\S]*?)```/)?.[1] || latest.replace(/.*?\b(?:hash|digest|checksum)\b/i, "").replace(/\b(?:sha-?256|sha-?1|md5)\b/i, "").trim();
    if (text) return { name: "hash_text", args: { algorithm, text } };
  }
  return null;
}

function requestsModelTool(messages) {
  const latest = [...messages].reverse().find((message) => message.role === "user")?.content || "";
  return /\b(chart|graph|plot|visuali[sz]e|table|tabulate|format this data|turn this into data|generate (?:sample|synthetic) data|synthetic dataset|run (?:the )?code|execute (?:the )?code|syntax|unit test|npm test|git diff|cvss|owasp|cwe|vulnerability|jwt|regex)\b/i.test(latest);
}

function relevantToolNames(messages) {
  const latest = [...messages].reverse().find((message) => message.role === "user")?.content || "";
  const intent = requestIntent(messages);
  const relevant = new Set();
  if (/\b(weather|temperature|forecast|rainfall|humidity|wind speed|precipitation)\b/i.test(latest)) relevant.add("weather");
  if (intent === "build" && !/\b(run|test|check|validate|lint|execute|inspect)\b/i.test(latest)) return relevant;
  if (/\b(chart|graph|plot|visuali[sz]e)\b/i.test(latest)) {
    ["chart_builder", "synthetic_data"].forEach((name) => relevant.add(name));
  }
  if (/\b(table|tabulate|format this data|turn this into data)\b/i.test(latest)) {
    ["table_builder", "synthetic_data", "text_stats"].forEach((name) => relevant.add(name));
  }
  if (/\b(generate (?:sample|synthetic) data|synthetic dataset)\b/i.test(latest)) relevant.add("synthetic_data");
  if (/\b(run|execute|syntax|unit test|npm test|git diff)\b/i.test(latest)) {
    ["code_runner", "syntax_check", "project_check"].forEach((name) => relevant.add(name));
  }
  if (/\b(cvss|vulnerability score|severity calculation)\b/i.test(latest)) relevant.add("cvss_calculator");
  if (/\b(owasp|cwe|security remediation|remediation advice|vulnerability advice|sqli|xss|ssrf|idor)\b/i.test(latest)) relevant.add("security_advisor");
  if (/\b(regex|regular expression|redos|pattern test)\b/i.test(latest)) relevant.add("regex_tester");
  if (/\b(jwt|json web token|token inspection)\b/i.test(latest)) relevant.add("jwt_inspector");
  return relevant;
}

function requestIntent(messages) {
  const latest = [...messages].reverse().find((message) => message.role === "user")?.content || "";
  if (/\b(to[- ]?do|task list|checklist|action items|plan my|organize my)\b/i.test(latest)) return "planning";
  if (/\b(website|web app|ecommerce|e-commerce|frontend|landing page|html|css|react app|dashboard)\b/i.test(latest)
    && /\b(build|create|generate|make|write|design|implement|develop)\b/i.test(latest)) return "build";
  if (/\b(python|javascript|node(?:\.js)?|script|program|function|code)\b/i.test(latest)
    && /\b(write|create|generate|build|make|implement|fix|debug|example|script|program|code)\b/i.test(latest)) return "coding";
  return "general";
}

function classifyRequest(messages, enabledTools = TOOL_NAMES, route = null) {
  const latest = [...messages].reverse().find((message) => message.role === "user")?.content || "";
  if (route?.mode && typeof route.mode === "string") {
    return {
      mode: route.mode,
      tools: Array.isArray(route.tools) ? route.tools.filter((name) => enabledTools.has(name)) : undefined,
      reason: typeof route.reason === "string" ? route.reason : "LLM route selected.",
      source: route.source || "llm",
    };
  }
  const automatic = detectAutomaticTool(messages);
  const relevant = [...relevantToolNames(messages)].filter((name) => enabledTools.has(name));
  const intent = requestIntent(messages);
  if (automatic && enabledTools.has(automatic.name)) return { mode: "instant tool", tool: automatic.name, reason: "Exact local operation detected." };
  if (relevant.length) return { mode: "tool-assisted", tools: relevant, reason: "The request matches available data or coding tools." };
  if (intent === "planning") return { mode: "planning", reason: "The request is a local planning task; no research is needed." };
  if (intent === "build") return { mode: "build", reason: "The request is a local build task; research and unrelated tools are not needed." };
  if (intent === "coding") return { mode: "coding", reason: "The request is a code-generation task; research is not needed unless requested." };
  if (/\b(search|internet|online|latest|current|sources?|research|news|website)\b/i.test(latest)) {
    return { mode: /\b(research|deep|sources?)\b/i.test(latest) ? "research" : "web search", reason: "The request needs external or current information." };
  }
  return { mode: "conversation", reason: "No external tool is needed." };
}

function directToolAnswer(name, result) {
  if (name === "calculator") return result.error || `${result.expression} = ${result.result}`;
  if (name === "current_time") return result.error || `The current time is ${result.formatted}.`;
  if (name === "syntax_check") return result.valid ? `Syntax check passed: ${result.message}` : `Syntax check failed: ${result.message}`;
  if (name === "json_format") return result.valid ? `Formatted JSON:\n\n${result.formatted}` : `Invalid JSON: ${result.error}`;
  if (name === "text_stats") return `Text statistics: ${result.words} words, ${result.characters} characters, ${result.lines} lines, ${result.nonEmptyLines} non-empty lines.`;
  if (name === "code_runner") return result.error || `Exit code: ${result.exitCode}\n\nstdout:\n${result.stdout || "(empty)"}\n\nstderr:\n${result.stderr || "(empty)"}`;
  if (name === "project_check") return result.error || `${result.check}: ${result.passed ? "passed" : "failed"}\n${result.stdout || result.stderr || ""}`;
  if (name === "workspace_file") return result.error || `${result.operation} ${result.path}: ${result.written ? "written" : "read"}\n${result.content || ""}`;
  if (name === "unit_convert") return result.error || `${result.value} ${result.from} = ${result.result} ${result.to}`;
  if (name === "base64") return result.error || `${result.operation === "encode" ? "Base64" : "Decoded text"}: ${result.result}`;
  if (name === "hash_text") return result.error || `${result.algorithm.toUpperCase()}: ${result.hash}`;
  if (name === "chart_builder") return result.error || result.mermaid;
  if (name === "table_builder") return result.error || result.markdown;
  if (name === "synthetic_data") return result.error || `Synthetic example data (${result.pattern}):\n\n${result.rows.map((row) => `| ${row.label} | ${row.value} |`).join("\n")}`;
  if (name === "cvss_calculator") return result.error || `CVSS v3.1 Score: ${result.baseScore} (${result.severity})\nVector: ${result.vector}\nExploitability: ${result.exploitabilityScore} | Impact: ${result.impactScore}`;
  if (name === "security_advisor") return result.error || `${result.title}\nImpact: ${result.impact}\n\nRemediation:\n${result.remediation.map((r, i) => `${i + 1}. ${r}`).join("\n")}`;
  if (name === "regex_tester") return result.error || `Regex Test (${result.matched ? "MATCHED" : "NO MATCH"}):\n- Matches: ${result.matchCount}\n- ReDoS Risk: ${result.redosRisk}\n- Evaluation time: ${result.elapsedMs}ms`;
  if (name === "jwt_inspector") return result.error || `JWT Inspection Verdict: ${result.verdict}\nAlgorithm: ${result.header?.alg} | Type: ${result.header?.typ || "JWT"}\n\nFindings:\n${result.securityIssues.length ? result.securityIssues.map((issue) => `- ${issue}`).join("\n") : "- No immediate critical misconfigurations detected."}`;
  return "Tool completed successfully.";
}

// Simple in-memory model cache so we don't hammer Ollama on every keystroke.
let modelCache = { list: [], fetchedAt: 0 };
let modelRequest = null;

async function getModels() {
  const now = Date.now();
  if (now - modelCache.fetchedAt < 5000) return modelCache.list;
  if (!modelRequest) {
    modelRequest = fetch(`${OLLAMA_HOST}/api/tags`)
      .then((r) => {
        if (!r.ok) throw new Error(`Ollama responded ${r.status}`);
        return r.json();
      })
      .then((data) => {
        const list = (data.models || []).map((m) => m.name);
        modelCache = { list, fetchedAt: Date.now() };
        return list;
      })
      .finally(() => {
        modelRequest = null;
      });
  }
  return modelRequest;
}

function decodeHtml(value) {
  return value
    .replace(/<[^>]+>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
  .replace(/&gt;/g, ">");
}

function parseSearchResults(html) {
  const links = [...html.matchAll(/class=["'][^"']*result__a[^"']*["'][^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)];
  return links.slice(0, 8).map((match, index) => {
    const nextStart = links[index + 1]?.index ?? html.length;
    const resultHtml = html.slice(match.index, nextStart);
    const snippetMatch = resultHtml.match(/class=["'][^"']*result__snippet[^"']*["'][^>]*>([\s\S]*?)<\/a>/i);
    let url = match[1];
    try {
      const parsed = new URL(url, "https://duckduckgo.com");
      url = parsed.searchParams.get("uddg") || url;
    } catch {
      // Keep the original result URL if DuckDuckGo changes its redirect format.
    }
    return {
      title: decodeHtml(match[2]).trim(),
      url,
      snippet: snippetMatch ? decodeHtml(snippetMatch[1]).trim() : "",
    };
  }).filter((result) => result.title && result.url);
}

const LOW_QUALITY_DOMAINS = new Set([
  "pinterest.com", "quora.com", "scribd.com", "coursehero.com", "answers.com",
]);
const PRIMARY_DOMAIN_HINTS = [".gov", ".edu", "wikipedia.org", "github.com", "docs.", "developer."];
const SOURCE_TYPE_HINTS = {
  official: [".gov", ".edu", "who.int", "un.org", "worldbank.org", "oecd.org"],
  documentation: ["docs.", "developer.", "github.com", "readthedocs.io", "mdn."],
  journalism: ["reuters.com", "apnews.com", "bbc.com", "nytimes.com", "theguardian.com"],
};

function normaliseDomain(url) {
  try { return new URL(url).hostname.replace(/^www\./, "").toLowerCase(); } catch { return ""; }
}

function isStaticQuery(query) {
  return !/(latest|current|today|recent|news|update|202[0-9]|20[3-9][0-9]|version|release|price|stock|weather|who won|what happened|this week|this month)/i.test(query)
    && /^(what is|what are|define|explain|how do|how does|why is|calculate|convert|difference between|meaning of)\b/i.test(query.trim());
}

function buildResearchQueries(query) {
  const clean = query.replace(/[?!.]+$/g, "").trim();
  const parts = clean.split(/\s+(?:and|vs\.?|versus|compared with)\s+/i).map((part) => part.trim()).filter(Boolean);
  const queries = [clean];
  if (parts.length > 1) queries.push(...parts.slice(0, 2));
  if (/(latest|current|recent|today|update|202[0-9])/i.test(clean)) {
    queries.push(`${clean} latest facts dates`);
  } else {
    queries.push(`${clean} official documentation primary source`);
  }
  queries.push(`${clean} independent analysis evidence`);
  if (clean.split(/\s+/).length > 7) queries.push(`${clean} key facts timeline limitations`);
  return [...new Set(queries)].slice(0, 6);
}

function extractPublishedDate(html) {
  const patterns = [
    /<meta[^>]+(?:property|name)=["'](?:article:published_time|datePublished|pubdate|date)["'][^>]+content=["']([^"']+)/i,
    /<time[^>]+datetime=["']([^"']+)/i,
    /"datePublished"\s*:\s*"([^"]+)/i,
  ];
  for (const pattern of patterns) {
    const match = html.match(pattern);
    if (match?.[1] && !Number.isNaN(Date.parse(match[1]))) return new Date(match[1]).toISOString().slice(0, 10);
  }
  return "undated";
}

function extractPageText(html, maxWords = 1800) {
  const text = decodeHtml(html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<nav[\s\S]*?<\/nav>/gi, " ")
    .replace(/<footer[\s\S]*?<\/footer>/gi, " ")
    .replace(/<header[\s\S]*?<\/header>/gi, " ")
    .replace(/<(?:aside|form|button|noscript)[^>]*>[\s\S]*?<\/(?:aside|form|button|noscript)>/gi, " ")
    .replace(/<[^>]+>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
  return text.split(/\s+/).slice(0, maxWords).join(" ");
}

function extractPageTitle(html, fallback) {
  const match = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  return match?.[1] ? decodeHtml(match[1]).replace(/\s+/g, " ").trim().slice(0, 240) : fallback;
}

function extractRelevantPassage(content, query, maxWords = 850) {
  const sentences = content.split(/(?<=[.!?])\s+/).filter((sentence) => sentence.length > 35);
  const terms = query.toLowerCase().split(/[^a-z0-9]+/).filter((term) => term.length > 2);
  const ranked = sentences.map((sentence, index) => {
    const lower = sentence.toLowerCase();
    const matches = terms.reduce((count, term) => count + (lower.includes(term) ? 1 : 0), 0);
    const signal = /\b(data|study|report|research|according|found|percent|million|year|official|evidence|result)\b/i.test(sentence) ? 0.5 : 0;
    return { sentence, index, score: matches + signal };
  }).sort((a, b) => b.score - a.score || a.index - b.index);
  const selected = [];
  let words = 0;
  for (const item of ranked) {
    const count = item.sentence.split(/\s+/).length;
    if (words + count > maxWords) continue;
    selected.push(item);
    words += count;
    if (words >= maxWords * 0.8) break;
  }
  return selected.sort((a, b) => a.index - b.index).map((item) => item.sentence).join(" ") || content.split(/\s+/).slice(0, maxWords).join(" ");
}

function sourceType(domain) {
  for (const [type, hints] of Object.entries(SOURCE_TYPE_HINTS)) {
    if (hints.some((hint) => domain.includes(hint))) return type;
  }
  return "web";
}

function relevanceScore(query, result) {
  const terms = query.toLowerCase().split(/[^a-z0-9]+/).filter((term) => term.length > 2);
  const haystack = `${result.title} ${result.snippet} ${result.content || ""}`.toLowerCase();
  const matches = terms.filter((term) => haystack.includes(term)).length;
  const domain = normaliseDomain(result.url);
  const quality = LOW_QUALITY_DOMAINS.has(domain) ? -0.35 : PRIMARY_DOMAIN_HINTS.some((hint) => domain.includes(hint)) ? 0.2 : 0;
  const sourceBonus = result.sourceType === "official" || result.sourceType === "documentation" ? 0.18 : result.sourceType === "journalism" ? 0.08 : 0;
  const recency = result.published !== "undated" && /latest|current|recent|news|update|202[0-9]/i.test(query)
    ? Math.max(0, 0.25 - ((Date.now() - Date.parse(result.published)) / 86400000 / 3650)) : 0;
  return matches / Math.max(terms.length, 1) + quality + sourceBonus + recency;
}

async function enrichSearchResults(results, query, maxWords = 6000) {
  const candidates = [];
  const seenUrls = new Set();
  for (const result of results.slice(0, 18)) {
    let canonicalUrl = result.url;
    try {
      const parsed = new URL(result.url);
      parsed.hash = "";
      ["utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content"].forEach((key) => parsed.searchParams.delete(key));
      canonicalUrl = parsed.toString().replace(/\/$/, "");
    } catch { /* Keep the original URL when it cannot be parsed. */ }
    if (seenUrls.has(canonicalUrl)) continue;
    seenUrls.add(canonicalUrl);
    candidates.push({ ...result, url: canonicalUrl });
  }
  const enriched = new Array(candidates.length);
  let next = 0;
  async function worker() {
    while (next < candidates.length) {
      const index = next++;
      const result = candidates[index];
    try {
      const page = await fetch(result.url, {
        signal: AbortSignal.timeout(8000),
        headers: { "User-Agent": "Nastik-AI/1.0 (local research)" },
      });
      if (!page.ok || !(page.headers.get("content-type") || "").includes("text/html")) return null;
      const html = await page.text();
      const domain = normaliseDomain(result.url);
      const content = extractPageText(html, 2400);
      if (content.length <= 120) return null;
      return {
        ...result,
        title: extractPageTitle(html, result.title),
        content: extractRelevantPassage(content, query),
        published: extractPublishedDate(html),
        domain,
        sourceType: sourceType(domain),
      };
    } catch {
      enriched[index] = null;
    }
    }
  }
  await Promise.all(Array.from({ length: Math.min(RESEARCH_FETCH_CONCURRENCY, candidates.length) }, () => worker()));
  const ranked = enriched.filter(Boolean)
    .map((result) => ({ ...result, score: relevanceScore(query, result), domain: normaliseDomain(result.url) }))
    .sort((a, b) => b.score - a.score);
  const seenDomains = new Set();
  const unique = ranked.filter((result) => {
    if (seenDomains.has(result.domain)) return false;
    seenDomains.add(result.domain);
    return true;
  });
  let remainingWords = maxWords;
  return unique.slice(0, 10).map((result) => {
    if (remainingWords <= 0) return null;
    const words = result.content.split(/\s+/).slice(0, remainingWords);
    remainingWords -= words.length;
    return { ...result, content: words.join(" ") };
  }).filter(Boolean);
}

async function searchWeb(query) {
  const queries = buildResearchQueries(query);
  const responses = await Promise.allSettled(queries.map(async (searchQuery) => {
    const upstream = await fetch(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(searchQuery)}`, {
      signal: AbortSignal.timeout(8000),
      headers: { "User-Agent": "Nastik-AI/1.0 (local web research)" },
    });
    if (!upstream.ok) throw new Error(`Search provider responded ${upstream.status}`);
    return parseSearchResults(await upstream.text()).map((result) => ({ ...result, query: searchQuery }));
  }));
  const successfulResponses = responses.filter((response) => response.status === "fulfilled").map((response) => response.value);
  if (!successfulResponses.length) throw new Error("All research queries failed.");
  const seen = new Set();
  const results = successfulResponses.flat().filter((result) => {
    let canonicalUrl = result.url;
    try {
      const parsed = new URL(result.url);
      parsed.hash = "";
      ["utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content"].forEach((key) => parsed.searchParams.delete(key));
      canonicalUrl = parsed.toString().replace(/\/$/, "");
    } catch { /* Keep the original URL when it cannot be parsed. */ }
    if (seen.has(canonicalUrl)) return false;
    seen.add(canonicalUrl);
    result.url = canonicalUrl;
    return true;
  });
  return { queries, results };
}

// GET /api/models -> list of models installed in Ollama (for the model picker)
app.get("/api/models", async (req, res) => {
  try {
    const list = await getModels();
    if (NVIDIA_API_KEY) list.push(...NVIDIA_MODELS.filter((model) => !list.includes(model)));
    res.json({ models: list, default: DEFAULT_MODEL });
  } catch (err) {
    if (NVIDIA_API_KEY) return res.json({ models: NVIDIA_MODELS, default: NVIDIA_MODEL });
    res.status(502).json({
      error:
        "Could not reach Ollama. Is it running? Try 'ollama serve' in a terminal.",
    });
  }
});

// GET /api/skills/:id -> load one approved built-in skill from the workspace
app.get("/api/skills/:id", async (req, res) => {
  const skill = BUILTIN_SKILLS[String(req.params.id || "").toLowerCase()];
  if (!skill) return res.status(404).json({ error: "Built-in skill not found." });
  try {
    const content = skill.content || await fs.readFile(path.join(WORKSPACE_ROOT, skill.file), "utf8");
    res.json({ id: req.params.id, name: skill.file || `${req.params.id}-skill`, label: skill.label, content });
  } catch (error) {
    res.status(error.code === "ENOENT" ? 404 : 500).json({ error: "Built-in skill is unavailable." });
  }
});

// GET /api/search -> small server-side web search proxy for local models
app.get("/api/search", async (req, res) => {
  const query = typeof req.query.q === "string" ? req.query.q.trim().slice(0, 200) : "";
  const deep = req.query.depth === "deep";
  if (query.length < 2) return res.status(400).json({ error: "q must be at least 2 characters" });
  if (!deep && isStaticQuery(query)) return res.json({ query, depth: "skipped", static: true, queries: [], results: [] });

  try {
    const search = await searchWeb(query);
    let results = deep ? await enrichSearchResults(search.results, query, 6000) : search.results.slice(0, 5);
    res.json({ query, depth: deep ? "deep" : "quick", queries: search.queries, results });
  } catch (err) {
    res.status(502).json({ error: `Web search failed: ${err.message}` });
  }
});

// POST /api/tool -> execute one explicitly selected local tool after generation
app.post("/api/tool", rateLimit(60), async (req, res) => {
  const { name, args, selectedTools } = req.body || {};
  if (typeof name !== "string" || !TOOL_NAMES.has(name)) return res.status(400).json({ error: "Unknown tool." });
  if (Array.isArray(selectedTools) && !selectedTools.includes(name)) return res.status(403).json({ error: "Tool is not selected." });
  try {
    const result = await executeTool(name, args || {});
    res.json({ name, result });
  } catch (error) {
    res.status(500).json({ error: error.message || "Tool execution failed." });
  }
});

// POST /api/chat -> streams the model's reply back as newline-delimited JSON
// Body: { model, messages: [{role, content}], options? }
async function requestOllamaJson({ model, messages, options, think, keepAlive, signal, tools, format }) {
  const provider = providerConfig(model);
  const effectiveOptions = { ...(options || {}) };
  if (effectiveOptions.num_predict == null) effectiveOptions.num_predict = -1;
  const body = provider.remote
    ? {
        model: model || NVIDIA_MODEL,
        messages,
        stream: false,
        temperature: effectiveOptions.temperature,
        top_p: effectiveOptions.top_p,
        max_tokens: effectiveOptions.num_predict < 0 ? 8192 : effectiveOptions.num_predict,
        ...(provider.thinking ? { chat_template_kwargs: { enable_thinking: true } } : {}),
        ...(tools ? { tools } : {}),
        ...(format ? { response_format: { type: "json_object" } } : {}),
      }
    : { model: model || DEFAULT_MODEL, messages, stream: false, think, keep_alive: keepAlive || "5m", options: effectiveOptions, ...(tools ? { tools } : {}), ...(format ? { format } : {}) };
  const response = await fetch(provider.url, {
    method: "POST",
    headers: { ...provider.headers, "Content-Type": "application/json" },
    signal,
    body: JSON.stringify(body),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `Ollama error ${response.status}`);
  if (!provider.remote) return data;
  return {
    model: data.model || model || NVIDIA_MODEL,
    message: {
      role: "assistant",
      content: data.choices?.[0]?.message?.content || "",
      ...(data.choices?.[0]?.message?.tool_calls ? { tool_calls: data.choices[0].message.tool_calls } : {}),
    },
    done: true,
  };
}

function parseRouteResponse(response) {
  const content = response?.message?.content || "";
  try {
    const route = JSON.parse(content);
    const modes = new Set(["conversation", "research", "planning", "coding", "build", "tool"]);
    return {
      mode: modes.has(route.mode) ? route.mode : "conversation",
      web: route.mode === "research",
      research: route.mode === "research",
      useTools: Boolean(route.useTools),
      tools: Array.isArray(route.tools) ? route.tools.filter((name) => TOOL_NAMES.has(name)) : [],
      reason: typeof route.reason === "string" ? route.reason.slice(0, 240) : "LLM route selected.",
    };
  } catch {
    return null;
  }
}

app.post("/api/route", rateLimit(60), async (req, res) => {
  const { model, text, preferences = {} } = req.body || {};
  if (typeof text !== "string" || !text.trim()) return res.status(400).json({ error: "text is required" });
  const routePrompt = [
    "Classify the user's request for a local AI workspace.",
    "Return JSON only with this exact shape: {\"mode\":\"conversation|research|planning|coding|build|tool\",\"web\":false,\"research\":false,\"useTools\":false,\"tools\":[],\"reason\":\"short reason\"}.",
    "Use semantic understanding, not keyword matching. Choose research when current/external information is requested or necessary, including news, prices, public facts, weather, travel, and live conditions. Choose the weather tool for location-based weather questions, and choose public_api for other live data when an approved provider can answer it. The public_api tool accepts only approved HTTPS JSON endpoints; use the provider families available in its tool description, never credentials or private endpoints. Choose planning for task lists, coding for scripts/code, build for websites/apps, and tool for exact local calculations, conversions, formatting, charts, code execution, or file/project operations. Casual greetings are conversation.",
    `User preferences are constraints, not the final decision: ${JSON.stringify({ webSearch: Boolean(preferences.webSearch), research: Boolean(preferences.research), tools: Boolean(preferences.tools), selectedTools: Array.isArray(preferences.selectedTools) ? preferences.selectedTools : [] })}`,
    `User request: ${text.trim().slice(0, 4000)}`,
  ].join("\n\n");
  try {
    const response = await requestOllamaJson({
      model,
      messages: [{ role: "user", content: routePrompt }],
      options: { temperature: 0, top_p: 0.1, num_predict: 180 },
      think: false,
      keepAlive: "5m",
      format: "json",
      signal: AbortSignal.timeout(30000),
    });
    const route = parseRouteResponse(response);
    if (!route) throw new Error("The router returned invalid JSON.");
    if (/\b(weather|temperature|forecast|rainfall|humidity|wind speed|precipitation)\b/i.test(text)) {
      route.mode = "tool";
      route.useTools = true;
      route.tools = ["weather"];
      route.reason = "Location-based weather data requires the live weather provider.";
    }
    res.json({ ...route, source: "llm" });
  } catch (error) {
    console.warn(`[router] LLM route unavailable: ${error.message}`);
    const fallback = classifyRequest([{ role: "user", content: text }]);
    res.json({
      mode: fallback.mode === "web search" ? "research" : fallback.mode,
      web: fallback.mode === "web search" || fallback.mode === "research",
      research: fallback.mode === "research",
      useTools: fallback.mode === "instant tool" || fallback.mode === "tool-assisted",
      tools: fallback.tools || (fallback.tool ? [fallback.tool] : []),
      reason: `${fallback.reason} LLM router unavailable; local fallback used.`,
      source: "fallback",
    });
  }
});

app.post("/api/title", async (req, res) => {
  const { model, messages } = req.body || {};
  if (!Array.isArray(messages) || !messages.length) return res.status(400).json({ error: "messages[] is required" });
  const summary = messages
    .filter((message) => message && ["user", "assistant"].includes(message.role) && typeof message.content === "string")
    .slice(-6)
    .map((message) => `${message.role.toUpperCase()}: ${message.content.slice(0, 2400)}`)
    .join("\n\n");
  if (!summary.trim()) return res.status(400).json({ error: "messages contain no usable content" });
  try {
    const response = await requestOllamaJson({
      model,
      messages: [{
        role: "user",
        content: [
          "Create a useful title for this conversation.",
          "Return JSON only in this exact shape: {\"title\":\"short title\"}.",
          "Summarize the conversation's actual subject or goal, not the assistant's generic writing style.",
          "Use 3 to 8 words, maximum sixty characters, title case only when natural, and no quotation marks, markdown, prefixes, or trailing punctuation.",
          `Conversation:\n${summary}`,
        ].join("\n\n"),
      }],
      options: { temperature: 0.1, top_p: 0.2, num_predict: 40 },
      think: false,
      keepAlive: "5m",
      signal: AbortSignal.timeout(30000),
      format: "json",
    });
    const parsed = JSON.parse(response.message?.content || "{}");
    const title = typeof parsed.title === "string"
      ? parsed.title.replace(/[\\"'`*_#]+/g, "").replace(/[.!?:;,]+$/, "").replace(/\s+/g, " ").trim().slice(0, 60)
      : "";
    if (!title) throw new Error("The title model returned no usable title.");
    res.json({ title });
  } catch (error) {
    res.status(502).json({ error: `Conversation title unavailable: ${error.message}` });
  }
});

async function streamOllamaResponse({ model, messages, options, think, keepAlive, signal, res }) {
  const provider = providerConfig(model);
  const effectiveOptions = { ...(options || {}) };
  if (effectiveOptions.num_predict == null) effectiveOptions.num_predict = -1;
  const body = provider.remote
    ? {
        model: model || NVIDIA_MODEL,
        messages,
        stream: true,
        temperature: effectiveOptions.temperature,
        top_p: effectiveOptions.top_p,
        max_tokens: effectiveOptions.num_predict < 0 ? 8192 : effectiveOptions.num_predict,
        ...(provider.thinking ? { chat_template_kwargs: { enable_thinking: true } } : {}),
      }
    : { model: model || DEFAULT_MODEL, messages, stream: true, think: Boolean(think), keep_alive: keepAlive || "5m", options: effectiveOptions };
  const upstream = await fetch(provider.url, {
    method: "POST",
    headers: { ...provider.headers, Accept: provider.remote ? "text/event-stream" : "application/json", "Content-Type": "application/json" },
    signal,
    body: JSON.stringify(body),
  });
  if (!upstream.ok || !upstream.body) {
    const text = await upstream.text().catch(() => "");
    throw new Error(`Ollama error ${upstream.status}: ${text || "unknown error"}`);
  }
  const reader = upstream.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    if (res.destroyed) continue;
    const chunk = decoder.decode(value, { stream: true });
    if (!provider.remote) {
      res.write(chunk);
      continue;
    }
    buffer += chunk;
    const lines = buffer.split("\n");
    buffer = lines.pop() || "";
    for (const line of lines) {
      if (!line.startsWith("data:")) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === "[DONE]") continue;
      try {
        const data = JSON.parse(payload);
        const delta = data.choices?.[0]?.delta;
        if (delta?.content) res.write(`${JSON.stringify({ message: { role: "assistant", content: delta.content }, done: false })}\n`);
      } catch { /* Ignore incomplete provider events. */ }
    }
  }
  const remainder = decoder.decode();
  if (!res.destroyed && provider.remote && remainder) {
    buffer += remainder;
    for (const line of buffer.split("\n")) {
      if (!line.startsWith("data:")) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === "[DONE]") continue;
      try {
        const data = JSON.parse(payload);
        const content = data.choices?.[0]?.delta?.content;
        if (content) res.write(`${JSON.stringify({ message: { role: "assistant", content }, done: false })}\n`);
      } catch { /* Ignore incomplete provider events. */ }
    }
  } else if (!res.destroyed && remainder) res.write(remainder);
  if (provider.remote && !res.destroyed) res.write(`${JSON.stringify({ done: true })}\n`);
}

function prepareMessagesForModel(messages) {
  const systemMessages = messages.filter((message) => message.role === "system");
  if (!systemMessages.length) return messages;
  const guidance = systemMessages.map((message) => message.content).join("\n\n");
  const modelMessages = messages.filter((message) => message.role !== "system").map((message) => ({ ...message }));
  const firstUser = modelMessages.find((message) => message.role === "user");
  if (!firstUser) return modelMessages;
  firstUser.content = `<assistant_guidance>\n${guidance}\n</assistant_guidance>\n\n${firstUser.content}`;
  return modelMessages;
}

app.post("/api/chat", rateLimit(60), async (req, res) => {
  const { model, messages, options, think, keep_alive: keepAlive, enableTools, agentMode = false, toolMode = "auto", selectedTools, route } = req.body || {};

  if (!Array.isArray(messages) || messages.length === 0) {
    return res.status(400).json({ error: "messages[] is required" });
  }
  if (model != null && (typeof model !== "string" || model.length > 200)) {
    return res.status(400).json({ error: "model must be a short string" });
  }
  if (!messages.every((message) => (
    message && ["system", "user", "assistant"].includes(message.role) &&
    typeof message.content === "string"
  ))) {
    return res.status(400).json({ error: "messages contain an invalid role or content" });
  }
  if (options != null && (typeof options !== "object" || Array.isArray(options))) {
    return res.status(400).json({ error: "options must be an object" });
  }
  // Nastik Pico's Modelfile template rejects the API's system role. Preserve
  // the guidance while adapting it to the template's user-message contract.
  const modelMessages = isNvidiaModel(model) ? messages.map((message) => ({ ...message })) : prepareMessagesForModel(messages);
  const routedIntent = ["planning", "build", "coding"].includes(route?.mode) ? route.mode : null;
  const intent = routedIntent || requestIntent(messages);
  const routedOptions = { ...(options || {}) };
  if (intent === "build" && Number(routedOptions.num_predict) >= 0) routedOptions.num_predict = Math.max(4000, Number(routedOptions.num_predict));
  if (intent === "coding" && Number(routedOptions.num_predict) >= 0) routedOptions.num_predict = Math.max(2400, Number(routedOptions.num_predict));
  const intentGuidance = intent === "planning"
    ? "<task_guidance>Return a practical to-do list for the user's request. Use clear, actionable checkbox items, group them when useful, and do not claim that research or external tools are required unless the user asks for them.</task_guidance>\n\n"
    : intent === "build"
      ? "<task_guidance>Build the requested website or app completely. Return a runnable, self-contained implementation in a language-tagged code block, including the required HTML, CSS, and JavaScript when appropriate. Do not stop at an outline, requirements list, conceptual skeleton, or refusal. Prefer one complete file when the user did not provide a project structure. Briefly state how to run it. Do not research unless the user explicitly asks for current information or sources.</task_guidance>\n\n"
    : intent === "coding"
      ? "<task_guidance>Write the requested complete Python or JavaScript script directly. Include a language-tagged code block, make it runnable, explain how to run it briefly, and do not research unless the user explicitly asks for current information or sources.</task_guidance>\n\n"
      : "";
  if (intentGuidance) {
    const firstUser = modelMessages.find((message) => message.role === "user");
    if (firstUser) firstUser.content = `${intentGuidance}${firstUser.content}`;
  }
  if (agentMode) {
    const firstUser = modelMessages.find((message) => message.role === "user");
    if (firstUser) firstUser.content = `<agent_protocol>Plan the task, act with selected tools when useful, observe their results, and verify the final answer. Do not claim completion without checking the result.</agent_protocol>\n\n${firstUser.content}`;
  }
  const activeToolNames = Array.isArray(selectedTools)
    ? new Set(selectedTools.filter((name) => TOOL_NAMES.has(name)))
    : new Set(TOOL_NAMES);
  const availableTools = TOOL_DEFINITIONS.filter((tool) => activeToolNames.has(tool.function.name));

  res.setHeader("Content-Type", "application/x-ndjson; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("X-Accel-Buffering", "no");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Nastik-Stream", "ollama-proxy");
  res.flushHeaders();

  const upstreamController = new AbortController();
  const closeUpstream = () => upstreamController.abort();
  res.on("close", closeUpstream);
  try {
    const detectedTool = detectAutomaticTool(messages);
    const automaticTool = detectedTool && activeToolNames.has(detectedTool.name) ? detectedTool : null;
    const relevantNames = relevantToolNames(messages);
    const routedToolNames = Array.isArray(route?.tools) && route.tools.length ? new Set(route.tools) : null;
    const routeRelevantNames = route?.useTools && Array.isArray(route.tools) ? new Set(route.tools) : null;
    const relevantTools = availableTools.filter((tool) => (relevantNames.has(tool.function.name) || routeRelevantNames?.has(tool.function.name)) && (!routedToolNames || routedToolNames.has(tool.function.name)));
    const routedClassification = classifyRequest(messages, activeToolNames, route);
    if (!res.destroyed) res.write(`${JSON.stringify({ router_event: routedClassification })}\n`);
    const modelToolRequest = (route ? Boolean(route.useTools) : (enableTools || requestsModelTool(messages))) && toolMode === "auto" && relevantTools.length;
    const agentNeedsTools = agentMode && relevantTools.length;
    if (agentMode && !res.destroyed) res.write(`${JSON.stringify({ agent_event: { status: "complete", stage: "Plan", detail: automaticTool ? `Selected ${automaticTool.name} for an exact local operation.` : relevantTools.length ? `Selected ${relevantTools.length} relevant tool${relevantTools.length === 1 ? "" : "s"}.` : "No external tool is needed." } })}\n`);
    if (automaticTool || modelToolRequest || agentNeedsTools || (enableTools && toolMode === "force" && relevantTools.length)) {
      const toolMessages = modelMessages.map((message) => ({ ...message }));
      let finalResponse = null;
      if (automaticTool) {
        if (agentMode && !res.destroyed) res.write(`${JSON.stringify({ agent_event: { status: "complete", stage: "Act", detail: `Running ${automaticTool.name}.` } })}\n`);
        if (!res.destroyed) res.write(`${JSON.stringify({ tool_event: { status: "calling", name: automaticTool.name, args: automaticTool.args, automatic: true } })}\n`);
        const result = await executeTool(automaticTool.name, automaticTool.args);
        if (agentMode && !res.destroyed) res.write(`${JSON.stringify({ agent_event: { status: "complete", stage: "Observe", detail: result.error ? "The tool returned an error." : "Tool result received." } })}\n`);
        if (!res.destroyed) res.write(`${JSON.stringify({ tool_event: { status: "complete", name: automaticTool.name, result, automatic: true } })}\n`);
        finalResponse = { model: model || DEFAULT_MODEL, message: { role: "assistant", content: directToolAnswer(automaticTool.name, result) }, done: true, done_reason: "tool" };
      }
      for (let round = 0; round < 3; round += 1) {
        if (finalResponse) break;
        const observedToolResult = toolMessages.some((message) => message.role === "user" && message.content.startsWith("TOOL RESULT ("));
        if (observedToolResult) {
          if (agentMode && !res.destroyed) res.write(`${JSON.stringify({ agent_event: { status: "running", stage: "Verify", detail: "Streaming the final answer from the observed result." } })}\n`);
          await streamOllamaResponse({ model, messages: toolMessages, options: routedOptions, think: false, keepAlive, signal: upstreamController.signal, res });
          if (!res.destroyed) res.end();
          return;
        }
        if (agentMode && !res.destroyed) res.write(`${JSON.stringify({ agent_event: { status: "complete", stage: "Act", detail: `Asking the model to use the selected tool${relevantTools.length === 1 ? "" : "s"}.` } })}\n`);
        const response = await requestOllamaJson({
          model,
          messages: toolMessages,
          options: routedOptions,
          think: false,
          keepAlive,
          signal: upstreamController.signal,
          tools: relevantTools,
        });
        const calls = response.message?.tool_calls || [];
        if (!calls.length) {
          finalResponse = response;
          break;
        }
        toolMessages.push({ role: "assistant", content: response.message?.content || "" });
        for (const call of calls) {
          const name = call.function?.name;
          if (typeof name !== "string" || !activeToolNames.has(name)) {
            const result = { error: `The model requested unavailable tool '${name || "unknown"}'.` };
            if (!res.destroyed) res.write(`${JSON.stringify({ tool_event: { status: "complete", name: name || "unknown", result } })}\n`);
            toolMessages.push({ role: "user", content: `TOOL RESULT (${name || "unknown"}): ${JSON.stringify(result)}\nContinue by answering the user's original request without using unavailable tools.` });
            continue;
          }
          const rawArgs = call.function?.arguments || {};
          let args = rawArgs;
          if (typeof rawArgs === "string") {
            try { args = JSON.parse(rawArgs); } catch { args = {}; }
          }
          if (!res.destroyed) res.write(`${JSON.stringify({ tool_event: { status: "calling", name, args } })}\n`);
          let result = await executeTool(name, args);
          if (result.error && agentMode) {
            if (!res.destroyed) res.write(`${JSON.stringify({ agent_event: { status: "running", stage: "Retry", detail: `${name} failed; retrying once.` } })}\n`);
            result = await executeTool(name, args);
          }
          if (agentMode && !res.destroyed) res.write(`${JSON.stringify({ agent_event: { status: "complete", stage: "Observe", detail: result.error ? `${name} failed after retry.` : `${name} result received.` } })}\n`);
          if (!res.destroyed) res.write(`${JSON.stringify({ tool_event: { status: "complete", name, result } })}\n`);
          toolMessages.push({ role: "user", content: `TOOL RESULT (${name}): ${JSON.stringify(result)}\nUse this result to answer the user's original request. Do not mention internal tool protocol unless relevant.` });
        }
      }
      if (!finalResponse) throw new Error("Tool loop reached its maximum of 3 rounds without a final answer.");
      if (agentMode && !res.destroyed) res.write(`${JSON.stringify({ agent_event: { status: "complete", stage: "Verify", detail: "Final result prepared from the observed tool output." } })}\n`);
      if (!res.destroyed) res.end(`${JSON.stringify(finalResponse)}\n`);
      return;
    }
    if (agentMode && !res.destroyed) {
      for (const event of [
        { stage: "Act", detail: "Working from the available context." },
        { stage: "Observe", detail: "No external tool result was required." },
        { stage: "Verify", detail: "The response will be checked against the request before completion." },
      ]) res.write(`${JSON.stringify({ agent_event: { status: "complete", ...event } })}\n`);
    }
    await streamOllamaResponse({ model, messages: modelMessages, options: routedOptions, think, keepAlive, signal: upstreamController.signal, res });
    if (!res.destroyed) res.end();
    return;

  } catch (err) {
    if (err.name === "AbortError" || res.destroyed) return;
    if (enableTools) {
      try {
        const fallback = await requestOllamaJson({ model, messages: modelMessages, options: routedOptions, think: false, keepAlive, signal: upstreamController.signal });
        return res.end(`${JSON.stringify(fallback)}\n`);
      } catch (fallbackError) {
        res.write(JSON.stringify({ error: `Tool calling unavailable: ${fallbackError.message}`, done: true }) + "\n");
        return res.end();
      }
    }
    res.write(
      JSON.stringify({
        error: `Ollama request failed: ${err.message || "unknown error"}`,
        done: true,
      }) + "\n"
    );
    res.end();
  } finally {
    res.off("close", closeUpstream);
  }
});

// Health check for the frontend's connection indicator
app.get("/api/health", async (req, res) => {
  if (NVIDIA_API_KEY) return res.json({ ok: true, provider: "nvidia" });
  try {
    await getModels();
    res.json({ ok: true });
  } catch {
    res.json({ ok: false });
  }
});

app.listen(PORT, HOST, () => {
  console.log(`\n  Nastik AI is running`);
  console.log(`  ➜  http://${HOST}:${PORT}`);
  console.log(`  ➜  Talking to Ollama at ${OLLAMA_HOST}`);
  console.log(`  ➜  Default model: ${DEFAULT_MODEL}\n`);
});
