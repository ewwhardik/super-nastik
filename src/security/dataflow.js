// Conservative, explainable taint tracing for common source-to-sink paths.
// It never claims a path that cannot be shown in the supplied source text.

const SOURCE = /\b(?:req(?:uest)?\.(?:body|query|params|headers|cookies)|ctx\.request\.(?:body|query|params)|process\.env\.[A-Za-z_$][\w$]*|process\.argv|event\.[A-Za-z_$][\w$]*)\b/;
const SANITIZER = /\b(?:escape|sanitize|encode|validate|parameteri[sz]e|prepared|bind|allowlist|whitelist|schema\.parse|zod|joi|yup)\b/i;
const SINK = /\b(?:query|execute|exec|execSync|spawn|spawnSync|readFile|open|fetch|axios|redirect|innerHTML|eval|Function)\s*\(/i;

const lineLabel = (line, text) => `${String(text).trim().slice(0, 150)} (line ${line})`;

function graphFromEvidence(evidence = [], reachable = false, barrier = false) {
  const nodes = evidence.map((entry, index) => ({ id: `n${index + 1}`, kind: String(entry).split(":", 1)[0], label: String(entry) }));
  return {
    nodes,
    edges: nodes.slice(1).map((node, index) => ({ from: nodes[index].id, to: node.id, blocked: barrier && node.kind === "sink" })),
    confidence: reachable ? "likely" : (barrier ? "guarded" : "possible"),
  };
}

function importTargets(source = "") {
  const found = [];
  for (const match of String(source).matchAll(/import\s+(?:\{\s*([^}]+)\s*\}|([A-Za-z_$][\w$]*))\s+from\s+["'](.+?)["']/g)) {
    const names = (match[1] || match[2] || "").split(",").map((name) => name.trim().split(/\s+as\s+/i)[0]).filter(Boolean);
    found.push({ names, spec: match[3] });
  }
  return found;
}

function resolveImport(from, spec, files) {
  if (!spec.startsWith(".")) return null;
  const base = String(from).replace(/\\/g, "/").split("/");
  base.pop();
  const normalised = [];
  for (const part of [...base, ...spec.split("/")]) {
    if (!part || part === ".") continue;
    if (part === "..") { normalised.pop(); continue; }
    normalised.push(part);
  }
  const target = normalised.join("/");
  const candidates = [target, `${target}.js`, `${target}.mjs`, `${target}.ts`, `${target}/index.js`];
  return files.find((file) => candidates.includes(String(file.rel || "").replace(/\\/g, "/"))) || null;
}

export function traceProjectDataflow(files = [], options = {}) {
  const list = Array.isArray(files) ? files.filter((file) => file?.rel && typeof file.content === "string") : [];
  const target = list.find((file) => String(file.rel).replace(/\\/g, "/") === String(options.file || "").replace(/\\/g, "/"));
  if (!target) return { reachable: false, barrier: false, sourceLine: 0, sinkLine: 0, evidence: [], graph: graphFromEvidence([], false, false) };
  const local = traceDataflow(target.content, options);
  if (!local.evidence.length) return local;
  const evidence = [...local.evidence];
  for (const imported of importTargets(target.content)) {
    const helper = resolveImport(target.rel, imported.spec, list);
    if (!helper) continue;
    const helperLines = helper.content.split("\n");
    for (const name of imported.names) {
      const line = helperLines.findIndex((row) => new RegExp(`(?:function\\s+${name}\\b|(?:const|let|var)\\s+${name}\\s*=)`).test(row));
      if (line < 0) continue;
      evidence.push(`transform: ${lineLabel(line + 1, `${helper.rel}: ${helperLines[line]}`)}`);
      const body = helperLines.slice(line, line + 20).join("\n");
      if (SANITIZER.test(body)) {
        evidence.push(`barrier: ${lineLabel(line + 1, `${helper.rel}: sanitizer in ${name}`)}`);
        local.barrier = true;
      }
    }
  }
  const finalEvidence = [...new Set(evidence)].slice(0, 8);
  const reachable = local.barrier ? false : local.reachable;
  return { ...local, reachable, evidence: finalEvidence, graph: graphFromEvidence(finalEvidence, reachable, local.barrier) };
}

export function traceDataflow(source = "", { sinkLine = 0, sinkText = "" } = {}) {
  const lines = String(source).split("\n");
  const tainted = new Map();
  const evidence = [];
  let sourceLine = 0;
  let barrier = false;

  for (let index = 0; index < lines.length; index += 1) {
    const lineNumber = index + 1;
    const line = lines[index];
    const sourceMatch = line.match(SOURCE);
    if (sourceMatch && !sourceLine) {
      sourceLine = lineNumber;
      evidence.push(`source: ${lineLabel(lineNumber, sourceMatch[0])}`);
    }

    const assignment = line.match(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(.+)/);
    if (assignment) {
      const [, name, expression] = assignment;
      const inherited = SOURCE.test(expression) || [...tainted.keys()].some((key) => new RegExp(`\\b${key}\\b`).test(expression));
      if (inherited) {
        tainted.set(name, lineNumber);
        if (SANITIZER.test(expression)) {
          barrier = true;
          evidence.push(`barrier: ${lineLabel(lineNumber, expression)}`);
        } else if (lineNumber !== sourceLine) {
          evidence.push(`transform: ${lineLabel(lineNumber, `${name} = ${expression}`)}`);
        }
      }
    }

    const isSinkLine = (sinkLine && lineNumber === sinkLine) || (sinkText && line.includes(sinkText.trim()));
    const hasSink = isSinkLine || SINK.test(line);
    const reachesSink = hasSink && (SOURCE.test(line) || [...tainted.keys()].some((key) => new RegExp(`\\b${key}\\b`).test(line)));
    if (reachesSink) {
      evidence.push(`sink: ${lineLabel(lineNumber, line)}`);
      const finalEvidence = evidence.slice(0, 8);
      const reachable = !barrier;
      return { reachable, barrier, sourceLine, sinkLine: lineNumber, evidence: finalEvidence, graph: graphFromEvidence(finalEvidence, reachable, barrier) };
    }
  }
  const finalEvidence = evidence.slice(0, 8);
  return { reachable: false, barrier, sourceLine, sinkLine: 0, evidence: finalEvidence, graph: graphFromEvidence(finalEvidence, false, barrier) };
}

// Visual ASCII Diagram renderer for terminal display
export function renderTaintGraph(result = {}) {
  const evidence = Array.isArray(result.evidence) ? result.evidence : [];
  if (!evidence.length) return "No taint evidence traced.";

  const lines = [];
  lines.push(`Taint Analysis: ${result.reachable ? "REACHABLE (Sink compromised)" : result.barrier ? "GUARDED (Sanitizer barrier detected)" : "UNREACHABLE"}`);
  lines.push("");

  for (let i = 0; i < evidence.length; i += 1) {
    const item = evidence[i];
    const isFirst = i === 0;
    const isLast = i === evidence.length - 1;
    const [kind, ...rest] = item.split(":");
    const label = rest.join(":").trim();

    let tag = `[${kind.toUpperCase()}]`;
    if (kind === "barrier") tag = `[!] [BARRIER: ${kind.toUpperCase()}]`;
    else if (kind === "sink") tag = result.reachable ? `[!!! SINK (EXPLOITABLE)]` : `[SINK (GUARDED)]`;

    lines.push(`${tag} ${label}`);
    if (!isLast) {
      if (kind === "barrier") {
        lines.push("   │ [BLOCKED BY SANITIZER]");
        lines.push("   x");
      } else {
        lines.push("   │");
        lines.push("   ▼");
      }
    }
  }

  return lines.join("\n");
}

export default { traceDataflow, traceProjectDataflow, renderTaintGraph };