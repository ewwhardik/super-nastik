import { createFinding } from "./findings.js";

const WRITE_ROUTE = /\b(?:app|router|api|server)\.(post|put|patch|delete)\s*\(\s*["'`]([^"'`]+)/i;
const ID_PARAM = /:\w*id\b|:\w+/i;
const MUTATION = /\b(?:update|delete|remove|destroy|findOneAnd(?:Update|Delete)|execute|query)\s*\(/i;
const GUARD = /\b(?:owner|userId|tenantId|organizationId|authorize|authorization|permission|role|admin|isAuthenticated|requireAuth|guard|session|jwt|bearer)\b/i;

function routeWindow(lines, start) {
  const body = [];
  for (let index = start; index < Math.min(lines.length, start + 28); index += 1) {
    if (index > start && WRITE_ROUTE.test(lines[index])) break;
    body.push(lines[index]);
    if (/\}\s*\)\s*;?\s*$/.test(lines[index])) break;
  }
  return body.join("\n");
}

export function scanAuthorization(files = []) {
  const findings = [];
  for (const file of Array.isArray(files) ? files : []) {
    const lines = String(file.content || "").split("\n");
    for (let index = 0; index < lines.length; index += 1) {
      const match = lines[index].match(WRITE_ROUTE);
      if (!match || !ID_PARAM.test(match[2])) continue;
      const window = routeWindow(lines, index);
      if (!MUTATION.test(window) || GUARD.test(window)) continue;
      findings.push(createFinding({
        rule: "idor-unverified-resource-ownership",
        title: `${match[1].toUpperCase()} ${match[2]} mutates an identified resource without a visible ownership check`,
        severity: "high", confidence: "possible", source: "built-in:authorization", category: "authz",
        file: file.rel, line: index + 1, snippet: lines[index].trim().slice(0, 220),
        detail: "A user-controlled resource identifier reaches a state-changing route without a visible owner or tenant boundary.",
        fix: "Load the resource through the caller's tenant/owner scope and reject unauthorized access.",
      }));
    }
    for (let index = 0; index < lines.length; index += 1) {
      if (!/\b(?:app|router|api|server)\.(?:get|post|put|patch|delete)\s*\(\s*["'`]\/admin\b/i.test(lines[index])) continue;
      const window = lines.slice(index, Math.min(lines.length, index + 10)).join("\n");
      const codeWithoutRoute = window.replace(/\b(?:app|router|api|server)\.[a-z]+\s*\(\s*["'`][^"'`]+["'`]/i, "");
      if (GUARD.test(codeWithoutRoute)) continue;
      findings.push(createFinding({
        rule: "admin-route-without-admin-guard", title: "Admin route has no visible admin authorization guard",
        severity: "high", confidence: "possible", source: "built-in:authorization", category: "authz",
        file: file.rel, line: index + 1, snippet: lines[index].trim().slice(0, 220),
        detail: "An administrative route should require an explicit role or permission check.", fix: "Require an admin role or narrowly scoped permission before the handler.",
      }));
    }
  }
  return findings;
}

export default { scanAuthorization };