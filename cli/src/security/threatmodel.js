// Threat-model profiles and automated STRIDE threat modeling.
// Zero runtime dependencies, pure standard ESM.

export const THREAT_PROFILES = {
  library: { label: "Library", boosts: { injection: 2, deps: 2, secrets: 1 }, hints: "public API boundaries, unsafe defaults, dependency exposure and input contracts" },
  api: { label: "API", boosts: { authz: 2, injection: 2, secrets: 1, config: 1 }, hints: "authentication, authorization, tenant isolation, rate limits, input validation" },
  web: { label: "Web application", boosts: { authz: 2, injection: 2, config: 1, crypto: 1 }, hints: "sessions, CSRF, XSS, redirects, security headers, cookie flags" },
  cli: { label: "CLI", boosts: { injection: 2, secrets: 2, config: 1 }, hints: "argument injection, filesystem boundaries, secret handling, unsafe subprocesses" },
  worker: { label: "Worker", boosts: { injection: 2, config: 2, deps: 1 }, hints: "message authenticity, replay, deserialization, privilege and retry safety" },
  container: { label: "Container", boosts: { config: 2, secrets: 2, deps: 1, recon: 1 }, hints: "root processes, image provenance, exposed ports, credentials and least privilege" },
};

export const STRIDE_CATEGORIES = {
  S: { code: "S", title: "Spoofing", about: "Pretending to be someone or something other than oneself" },
  T: { code: "T", title: "Tampering", about: "Modifying data or code maliciously" },
  R: { code: "R", title: "Repudiation", about: "Performing actions that cannot be traced or proven" },
  I: { code: "I", title: "Information Disclosure", about: "Exposing information to unauthorized actors" },
  D: { code: "D", title: "Denial of Service", about: "Preventing legitimate users from accessing service" },
  E: { code: "E", title: "Elevation of Privilege", about: "Gaining permissions beyond authorized scope" },
};

export function threatProfile(name = "general") {
  const key = String(name || "general").trim().toLowerCase();
  return THREAT_PROFILES[key] ? { name: key, ...THREAT_PROFILES[key] } : { name: "general", label: "General", boosts: {}, hints: "common application security risks" };
}

export function prioritizeFindings(findings = [], profile = "general") {
  const selected = typeof profile === "string" ? threatProfile(profile) : profile;
  return [...findings].sort((a, b) => {
    const scoreA = Number(a.score) || 0;
    const scoreB = Number(b.score) || 0;
    const boostA = Number(selected?.boosts?.[a.category]) || 0;
    const boostB = Number(selected?.boosts?.[b.category]) || 0;
    return (scoreB + boostB * 20) - (scoreA + boostA * 20);
  });
}

// ─── Automated STRIDE Threat Analysis ──────────────────────────────────────────

const BOUNDARY_PATTERNS = [
  { kind: "http-route", pattern: /\b(?:app|router)\.(?:get|post|put|delete|patch|use)\s*\(\s*["']([^"']+)["']/i, label: "HTTP Route Endpoint" },
  { kind: "fastify-route", pattern: /\bfastify\.(?:get|post|put|delete|patch)\s*\(\s*["']([^"']+)["']/i, label: "Fastify Endpoint" },
  { kind: "db-client", pattern: /\b(?:prisma|sequelize|knex|mongoose|typeorm|pg|mysql2|sqlite3)\b/i, label: "Database Client" },
  { kind: "child-process", pattern: /\b(?:exec|spawn|execSync|spawnSync)\s*\(/, label: "Subprocess Execution Boundary" },
  { kind: "fs-access", pattern: /\b(?:readFile|writeFile|createReadStream|createWriteStream|unlink)\s*\(/, label: "Filesystem Boundary" },
  { kind: "auth-check", pattern: /\b(?:authenticate|authorize|passport|jwt\.verify|session|requireAuth|checkAuth)\b/i, label: "Authentication/Authorization Boundary" },
  { kind: "sensitive-data", pattern: /\b(?:password|apiKey|api_key|secret|token|privateKey)\b/i, label: "Sensitive Data Boundary" },
];

export function analyzeStrideThreats(files = [], options = {}) {
  const list = Array.isArray(files) ? files.filter((f) => f && typeof f.content === "string") : [];
  const boundaries = [];
  const threats = [];
  let threatId = 0;

  for (const file of list) {
    const lines = file.content.split("\n");
    const rel = file.rel || file.path || "unknown";

    for (let index = 0; index < lines.length; index += 1) {
      const lineNum = index + 1;
      const line = lines[index];

      // Discover Trust Boundaries
      for (const bp of BOUNDARY_PATTERNS) {
        const match = line.match(bp.pattern);
        if (match) {
          boundaries.push({
            kind: bp.kind,
            label: bp.label,
            detail: match[1] || match[0],
            file: rel,
            line: lineNum,
          });
        }
      }

      // Check for S: Spoofing
      if (/\b(?:req\.(?:headers|query|body)\.user_id|req\.headers\[["']x-user["']\])/i.test(line) && !/verify|jwt|token|hmac/i.test(line)) {
        threatId += 1;
        threats.push({
          id: `T${threatId}`,
          category: "S",
          title: "Unverified Identity Header/Parameter",
          severity: "high",
          file: rel,
          line: lineNum,
          description: "User identity appears to be trusted directly from client headers or query parameters without cryptographic verification.",
          mitigation: "Authenticate requests using cryptographically signed session tokens or JWTs verified against server secrets.",
        });
      }

      // Check for T: Tampering
      if (/`[^`]*\$\{[^}]*(?:req\.|params\.|query\.|body\.)/.test(line) || /\b(?:child_process\.)?(?:exec|execSync|spawn|spawnSync)\s*\(\s*(?:`[^`]*\${|[a-zA-Z_$][\w$]*)/.test(line)) {
        threatId += 1;
        threats.push({
          id: `T${threatId}`,
          category: "T",
          title: "Command Parameter Tampering / Shell Injection",
          severity: "critical",
          file: rel,
          line: lineNum,
          description: "Command string is assembled via template string interpolation without strict argument vector separation.",
          mitigation: "Use spawn() with discrete argument vectors instead of shell-interpolated execution.",
        });
      }

      // Check for R: Repudiation
      if (/\b(?:transfer|deleteUser|changePassword|dropTable|chargeCard|updateRole)\b/i.test(line) && !/log|audit|logger|event/i.test(lines.slice(Math.max(0, index - 5), index + 5).join("\n"))) {
        threatId += 1;
        threats.push({
          id: `T${threatId}`,
          category: "R",
          title: "Unlogged Sensitive State Modification",
          severity: "medium",
          file: rel,
          line: lineNum,
          description: "Critical security-sensitive action performed without visible audit logging or event emission.",
          mitigation: "Emit non-repudiable audit log records including actor ID, timestamp, target resource, and outcome.",
        });
      }

      // Check for I: Information Disclosure
      if (/\b(?:res\.send|res\.json)\s*\(\s*(?:err|error|exception)\b/i.test(line) || /\berr\.stack\b/i.test(line)) {
        threatId += 1;
        threats.push({
          id: `T${threatId}`,
          category: "I",
          title: "Error Object & Stack Trace Disclosure",
          severity: "medium",
          file: rel,
          line: lineNum,
          description: "Raw internal exception object or stack trace returned directly in HTTP response.",
          mitigation: "Catch errors, log details internally, and return sanitized error codes to clients.",
        });
      }

      // Check for D: Denial of Service
      if (/\bnew\s+RegExp\s*\(\s*(?:req\.|params\.|query\.)/i.test(line)) {
        threatId += 1;
        threats.push({
          id: `T${threatId}`,
          category: "D",
          title: "User-Controlled Regular Expression (ReDoS Risk)",
          severity: "high",
          file: rel,
          line: lineNum,
          description: "RegExp constructed dynamically from untrusted user input without complexity or length limits.",
          mitigation: "Disallow dynamic RegExp compilation from client input, or enforce strict character allowlists and timeouts.",
        });
      }

      // Check for E: Elevation of Privilege
      if (/\b(?:isAdmin|role|permissions)\s*=\s*(?:req\.body|req\.query)/i.test(line)) {
        threatId += 1;
        threats.push({
          id: `T${threatId}`,
          category: "E",
          title: "Mass Assignment of Role / Privilege Attributes",
          severity: "critical",
          file: rel,
          line: lineNum,
          description: "Privileged role or permission flags can be overwritten directly through request payload parameters.",
          mitigation: "Explicitly allowlist assignable fields; protect role and permission updates behind admin authorization gates.",
        });
      }
    }
  }

  // Deduplicate boundaries
  const uniqueBoundaries = [];
  const seen = new Set();
  for (const b of boundaries) {
    const key = `${b.kind}:${b.file}:${b.line}`;
    if (!seen.has(key)) {
      seen.add(key);
      uniqueBoundaries.push(b);
    }
  }

  const counts = { S: 0, T: 0, R: 0, I: 0, D: 0, E: 0 };
  for (const t of threats) {
    if (counts[t.category] !== undefined) counts[t.category] += 1;
  }

  const attackGraph = synthesizeAttackGraph({ threats, boundaries: uniqueBoundaries });

  return {
    totalFiles: list.length,
    boundaryCount: uniqueBoundaries.length,
    threatCount: threats.length,
    counts,
    boundaries: uniqueBoundaries.slice(0, 40),
    threats,
    attackGraph,
  };
}

/**
 * Synthesizes multi-stage attack kill-chains and identifies critical chokepoints.
 * Correlates Ingress -> Exploitation -> Privilege Escalation -> Exfiltration & Impact.
 */
export function synthesizeAttackGraph({ findings = [], threats = [], boundaries = [] } = {}) {
  const fList = Array.isArray(findings) ? findings : [];
  const tList = Array.isArray(threats) ? threats : [];
  const bList = Array.isArray(boundaries) ? boundaries : [];

  const stages = {
    ingress: [],
    exploitation: [],
    escalation: [],
    impact: [],
  };

  const seen = new Set();
  function addNode(stage, item, fallbackKind, severity = "medium") {
    const file = item.file || item.path || item.rel || "unknown";
    const line = Number(item.line) || 1;
    const label = item.title || item.label || item.detail || item.rule || item.name || "Unknown";
    const kind = item.kind || item.category || fallbackKind;
    const id = item.id || `${stage}-${stages[stage].length + 1}`;
    const key = `${stage}:${file}:${line}:${label}`;
    if (seen.has(key)) return;
    seen.add(key);
    stages[stage].push({
      id,
      stage,
      kind,
      label,
      file,
      line,
      severity: item.severity || severity,
      description: item.description || item.detail || "",
      mitigation: item.mitigation || "",
    });
  }

  // 1. Ingress & Initial Access (Stage 1)
  for (const b of bList) {
    if (b.kind === "http-route" || b.kind === "fastify-route") {
      addNode("ingress", b, "http-route", "low");
    }
  }
  for (const t of tList) {
    if (t.category === "S" || /unverified|identity|spoof|header|token/i.test(t.title)) {
      addNode("ingress", t, "spoofing", t.severity || "high");
    }
  }
  for (const f of fList) {
    if (f.category === "authz" || f.category === "recon" || /route|endpoint|auth|spoof/i.test(f.title || f.rule)) {
      addNode("ingress", f, f.category, f.severity || "high");
    }
  }

  // 2. Exploitation & Execution (Stage 2)
  for (const b of bList) {
    if (b.kind === "child-process" || b.kind === "db-client") {
      addNode("exploitation", b, b.kind, "medium");
    }
  }
  for (const t of tList) {
    if (t.category === "T" || t.category === "D" || /tamper|inject|exec|command|redos|query/i.test(t.title)) {
      addNode("exploitation", t, "tampering", t.severity || "critical");
    }
  }
  for (const f of fList) {
    if (f.category === "injection" || f.category === "crypto" || f.category === "deps" || /inject|exec|deserializ/i.test(f.title || f.rule)) {
      addNode("exploitation", f, f.category, f.severity || "critical");
    }
  }

  // 3. Privilege Escalation & Lateral Movement (Stage 3)
  for (const b of bList) {
    if (b.kind === "auth-check" || b.kind === "fs-access") {
      addNode("escalation", b, b.kind, "medium");
    }
  }
  for (const t of tList) {
    if (t.category === "E" || /elevat|privilege|role|assign|admin/i.test(t.title)) {
      addNode("escalation", t, "elevation", t.severity || "critical");
    }
  }
  for (const f of fList) {
    if (f.category === "config" || /privilege|role|bypass|access|perm/i.test(f.title || f.rule)) {
      addNode("escalation", f, f.category, f.severity || "high");
    }
  }

  // 4. Exfiltration & Impact (Stage 4)
  for (const b of bList) {
    if (b.kind === "sensitive-data") {
      addNode("impact", b, "sensitive-data", "high");
    }
  }
  for (const t of tList) {
    if (t.category === "I" || t.category === "R" || /disclos|leak|secret|stack|repudiat/i.test(t.title)) {
      addNode("impact", t, "disclosure", t.severity || "medium");
    }
  }
  for (const f of fList) {
    if (f.category === "secrets" || /leak|disclos|token|credential/i.test(f.title || f.rule)) {
      addNode("impact", f, f.category, f.severity || "critical");
    }
  }

  // Correlate paths: connect Stage 1 -> 2 -> 3 -> 4
  const paths = [];
  const ingressNodes = stages.ingress.slice(0, 3);
  const exploitNodes = stages.exploitation.slice(0, 3);
  const escalNodes = stages.escalation.slice(0, 3);
  const impactNodes = stages.impact.slice(0, 3);

  if (ingressNodes.length > 0 && exploitNodes.length > 0) {
    for (const ing of ingressNodes) {
      for (const exp of exploitNodes) {
        const pathNodes = [ing, exp];
        if (escalNodes.length > 0) pathNodes.push(escalNodes[0]);
        if (impactNodes.length > 0) pathNodes.push(impactNodes[0]);
        paths.push(pathNodes);
        if (paths.length >= 3) break;
      }
      if (paths.length >= 3) break;
    }
  }

  const hasIngress = stages.ingress.length > 0;
  const hasExploit = stages.exploitation.length > 0;
  const hasEscal = stages.escalation.length > 0;
  const hasImpact = stages.impact.length > 0;

  let feasibility = "LOW";
  if (hasIngress && hasExploit && hasEscal && hasImpact) {
    feasibility = "CRITICAL";
  } else if (hasIngress && hasExploit && (hasEscal || hasImpact)) {
    feasibility = "HIGH";
  } else if ((hasIngress || hasExploit) && (hasEscal || hasImpact)) {
    feasibility = "MODERATE";
  }

  let chokepoint = null;
  const candidates = [
    ...stages.ingress.filter((n) => n.severity === "critical" || n.severity === "high"),
    ...stages.exploitation.filter((n) => n.severity === "critical" || n.severity === "high"),
    ...stages.ingress,
    ...stages.exploitation,
  ];

  if (candidates.length > 0) {
    const prime = candidates[0];
    chokepoint = {
      ...prime,
      recommendation: prime.mitigation || `Fortify input validation & boundary controls at ${prime.file}:${prime.line} to collapse downstream exploitation.`,
    };
  }

  return {
    feasibility,
    stages,
    totalNodes: stages.ingress.length + stages.exploitation.length + stages.escalation.length + stages.impact.length,
    chokepoint,
    paths,
  };
}

export function renderAttackGraph(graph = {}) {
  const lines = [];
  lines.push("─── Attack Kill-Chain Graph ──────────────────────────────────────────");
  lines.push(`Kill-Chain Feasibility: ${graph.feasibility || "UNKNOWN"} (${graph.totalNodes || 0} chain nodes identified)`);
  
  if (graph.chokepoint) {
    lines.push(`Critical Chokepoint: ${graph.chokepoint.file}:${graph.chokepoint.line} [${graph.chokepoint.label}]`);
    lines.push(`  └─► Mitigation Strategy: ${graph.chokepoint.recommendation}`);
  }
  lines.push("");

  const stageTitles = [
    { key: "ingress", name: "Stage 1: Ingress & Initial Access" },
    { key: "exploitation", name: "Stage 2: Exploitation & Execution" },
    { key: "escalation", name: "Stage 3: Privilege Escalation & Lateral Movement" },
    { key: "impact", name: "Stage 4: Exfiltration & Impact" },
  ];

  for (let i = 0; i < stageTitles.length; i += 1) {
    const { key, name } = stageTitles[i];
    const nodes = graph.stages?.[key] || [];
    lines.push(`[${name}] (${nodes.length} nodes)`);
    if (nodes.length === 0) {
      lines.push("  (no direct surface detected)");
    } else {
      for (const node of nodes.slice(0, 5)) {
        const sev = node.severity ? ` [${node.severity.toUpperCase()}]` : "";
        lines.push(`  └─► [${node.kind}]${sev} ${node.file}:${node.line} — ${node.label}`);
      }
      if (nodes.length > 5) {
        lines.push(`      ... and ${nodes.length - 5} more`);
      }
    }
    if (i < stageTitles.length - 1) {
      lines.push("       │");
      lines.push("       ▼");
    }
  }

  if (graph.paths?.length > 0) {
    lines.push("");
    lines.push("Correlated Attack Paths:");
    for (let p = 0; p < graph.paths.length; p += 1) {
      const stepStrs = graph.paths[p].map((n) => `${n.file}:${n.line}`);
      lines.push(`  Path ${p + 1}: ${stepStrs.join(" ──► ")}`);
    }
  }

  lines.push("──────────────────────────────────────────────────────────────────────");
  return lines.join("\n");
}

export function renderStrideThreatModel(model = {}) {
  const lines = [];
  lines.push(`STRIDE Threat Model: ${model.threatCount || 0} threats identified across ${model.boundaryCount || 0} trust boundaries.`);
  lines.push(`Category Breakdown: S:${model.counts?.S || 0} | T:${model.counts?.T || 0} | R:${model.counts?.R || 0} | I:${model.counts?.I || 0} | D:${model.counts?.D || 0} | E:${model.counts?.E || 0}`);
  lines.push("");

  if (model.boundaries?.length) {
    lines.push("Key Trust Boundaries Discovered:");
    for (const b of model.boundaries.slice(0, 15)) {
      lines.push(`  [${b.kind}] ${b.file}:${b.line} — ${b.detail}`);
    }
    lines.push("");
  }

  if (model.threats?.length) {
    lines.push("Identified STRIDE Threats:");
    for (const t of model.threats) {
      const cat = STRIDE_CATEGORIES[t.category]?.title || t.category;
      lines.push(`  [${t.id}] [${t.severity.toUpperCase()}] STRIDE:${cat} at ${t.file}:${t.line}`);
      lines.push(`    Threat: ${t.title}`);
      lines.push(`    Detail: ${t.description}`);
      lines.push(`    Mitigation: ${t.mitigation}`);
      lines.push("");
    }
  } else {
    lines.push("No explicit high-risk STRIDE anti-patterns matched in inspected boundaries.");
  }

  if (model.attackGraph && model.attackGraph.totalNodes > 0) {
    lines.push("");
    lines.push(renderAttackGraph(model.attackGraph));
  }

  return lines.join("\n");
}

export default {
  THREAT_PROFILES,
  STRIDE_CATEGORIES,
  threatProfile,
  prioritizeFindings,
  analyzeStrideThreats,
  renderStrideThreatModel,
  synthesizeAttackGraph,
  renderAttackGraph,
};