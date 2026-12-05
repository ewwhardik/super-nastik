// Minimal line diff used by the edit preview and /diff.
// LCS for normal files, prefix/suffix fallback for very large ones.

function split(text) {
  return String(text ?? "").replace(/\r\n?/g, "\n").split("\n");
}

export function diffLines(oldText, newText) {
  const a = split(oldText);
  const b = split(newText);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let endA = a.length - 1;
  let endB = b.length - 1;
  while (endA >= start && endB >= start && a[endA] === b[endB]) { endA -= 1; endB -= 1; }

  const head = a.slice(0, start).map((text, i) => ({ type: "equal", oldLine: i + 1, newLine: i + 1, text }));
  const midA = a.slice(start, endA + 1);
  const midB = b.slice(start, endB + 1);
  const tail = a.slice(endA + 1).map((text, i) => ({
    type: "equal", oldLine: endA + 2 + i, newLine: endB + 2 + i, text,
  }));

  let middle;
  if (midA.length * midB.length > 4_000_000) {
    middle = [
      ...midA.map((text, i) => ({ type: "del", oldLine: start + 1 + i, newLine: null, text })),
      ...midB.map((text, i) => ({ type: "add", oldLine: null, newLine: start + 1 + i, text })),
    ];
  } else {
    middle = lcsDiff(midA, midB, start);
  }
  return [...head, ...middle, ...tail];
}

function lcsDiff(a, b, offset) {
  const rows = a.length;
  const cols = b.length;
  const table = Array.from({ length: rows + 1 }, () => new Uint32Array(cols + 1));
  for (let i = rows - 1; i >= 0; i -= 1) {
    for (let j = cols - 1; j >= 0; j -= 1) {
      table[i][j] = a[i] === b[j]
        ? table[i + 1][j + 1] + 1
        : Math.max(table[i + 1][j], table[i][j + 1]);
    }
  }
  const result = [];
  let i = 0;
  let j = 0;
  while (i < rows && j < cols) {
    if (a[i] === b[j]) {
      result.push({ type: "equal", oldLine: offset + i + 1, newLine: offset + j + 1, text: a[i] });
      i += 1; j += 1;
    } else if (table[i + 1][j] >= table[i][j + 1]) {
      result.push({ type: "del", oldLine: offset + i + 1, newLine: null, text: a[i] });
      i += 1;
    } else {
      result.push({ type: "add", oldLine: null, newLine: offset + j + 1, text: b[j] });
      j += 1;
    }
  }
  while (i < rows) { result.push({ type: "del", oldLine: offset + i + 1, newLine: null, text: a[i] }); i += 1; }
  while (j < cols) { result.push({ type: "add", oldLine: null, newLine: offset + j + 1, text: b[j] }); j += 1; }
  return result;
}

export function diffStats(diff) {
  const entries = Array.isArray(diff) ? diff : [];
  const flat = entries.flatMap((entry) => (entry && Array.isArray(entry.lines) ? entry.lines : [entry]));
  return {
    added: flat.filter((entry) => entry?.type === "add").length,
    removed: flat.filter((entry) => entry?.type === "del").length,
  };
}

export function hunks(diff, context = 3) {
  const entries = Array.isArray(diff) ? diff : [];
  const keep = new Array(entries.length).fill(false);
  entries.forEach((entry, index) => {
    if (entry.type === "equal") return;
    for (let i = Math.max(0, index - context); i <= Math.min(entries.length - 1, index + context); i += 1) keep[i] = true;
  });
  const groups = [];
  let current = null;
  keep.forEach((wanted, index) => {
    if (!wanted) { current = null; return; }
    if (!current) { current = { lines: [] }; groups.push(current); }
    current.lines.push(entries[index]);
  });
  return groups.map((group) => {
    const olds = group.lines.filter((entry) => entry.oldLine != null);
    const news = group.lines.filter((entry) => entry.newLine != null);
    return {
      oldStart: olds[0]?.oldLine ?? 0,
      oldCount: olds.length,
      newStart: news[0]?.newLine ?? 0,
      newCount: news.length,
      lines: group.lines,
    };
  });
}

// Split a line diff into blocks of consecutive changes — the unit a per-hunk
// review accepts or rejects one at a time. Each block carries up to `context`
// unchanged lines on either side for display; the block index (its position in
// the returned array) is what applyBlocks() selects on, and it does not depend on
// the context width, so the two functions always agree on which block is which.
export function changeBlocks(diff, context = 3) {
  const entries = Array.isArray(diff) ? diff : [];
  const blocks = [];
  let i = 0;
  while (i < entries.length) {
    if (entries[i].type === "equal") { i += 1; continue; }
    let j = i;
    while (j < entries.length && entries[j].type !== "equal") j += 1;
    const changes = entries.slice(i, j);
    const before = entries.slice(Math.max(0, i - context), i);
    const after = entries.slice(j, Math.min(entries.length, j + context));
    const olds = changes.filter((entry) => entry.oldLine != null);
    const news = changes.filter((entry) => entry.newLine != null);
    blocks.push({
      changes,
      lines: [...before, ...changes, ...after],
      added: changes.filter((entry) => entry.type === "add").length,
      removed: changes.filter((entry) => entry.type === "del").length,
      oldStart: olds[0]?.oldLine ?? before[before.length - 1]?.oldLine ?? 0,
      newStart: news[0]?.newLine ?? before[before.length - 1]?.newLine ?? 0,
    });
    i = j;
  }
  return blocks;
}

// Rebuild the file text applying only the accepted change blocks. Accepted blocks
// take the new side, rejected blocks keep the original lines, and unchanged lines
// pass through untouched — so accepting every block reproduces the proposed text
// and accepting none reproduces the original, exactly.
export function applyBlocks(diff, accepted) {
  const entries = Array.isArray(diff) ? diff : [];
  const set = accepted instanceof Set ? accepted : new Set(accepted || []);
  const out = [];
  let block = -1;
  let i = 0;
  while (i < entries.length) {
    const entry = entries[i];
    if (entry.type === "equal") { out.push(entry.text); i += 1; continue; }
    block += 1;
    const take = set.has(block);
    while (i < entries.length && entries[i].type !== "equal") {
      const e = entries[i];
      if (take && e.type === "add") out.push(e.text);
      else if (!take && e.type === "del") out.push(e.text);
      i += 1;
    }
  }
  return out.join("\n");
}

export function unified(oldText, newText, { path = "", context = 3 } = {}) {
  const groups = hunks(diffLines(oldText, newText), context);
  if (!groups.length) return "";
  const lines = [`--- ${path || "a"}`, `+++ ${path || "b"}`];
  for (const group of groups) {
    lines.push(`@@ -${group.oldStart},${group.oldCount} +${group.newStart},${group.newCount} @@`);
    for (const entry of group.lines) {
      lines.push(`${entry.type === "add" ? "+" : entry.type === "del" ? "-" : " "}${entry.text}`);
    }
  }
  return lines.join("\n");
}

export function fuzzyFindMatch(content, needle, options = {}) {
  const threshold = options.threshold ?? 0.82;
  if (!needle || !content) return null;

  const exactIndex = content.indexOf(needle);
  if (exactIndex !== -1) {
    const occurrences = content.split(needle).length - 1;
    return {
      index: exactIndex,
      length: needle.length,
      matchedText: needle,
      exact: true,
      unique: occurrences === 1,
      occurrences,
      confidence: 1.0,
    };
  }

  const contentLines = content.replace(/\r\n/g, "\n").split("\n");
  const needleLines = needle.replace(/\r\n/g, "\n").split("\n").filter((l) => l.trim().length > 0);

  if (needleLines.length === 0) return null;

  let bestScore = 0;
  let bestStartLine = -1;
  let bestEndLine = -1;
  let matchCount = 0;

  for (let i = 0; i <= contentLines.length - needleLines.length; i++) {
    let matchedLines = 0;
    for (let j = 0; j < needleLines.length; j++) {
      const cLine = contentLines[i + j].trim();
      const nLine = needleLines[j].trim();
      if (cLine === nLine) {
        matchedLines += 1;
      } else if (cLine.includes(nLine) || nLine.includes(cLine)) {
        matchedLines += 0.7;
      }
    }
    const score = matchedLines / needleLines.length;
    if (score >= threshold) {
      if (score > bestScore + 0.05) {
        bestScore = score;
        bestStartLine = i;
        bestEndLine = i + needleLines.length;
        matchCount = 1;
      } else if (Math.abs(score - bestScore) <= 0.05) {
        matchCount += 1;
      }
    }
  }

  if (bestScore >= threshold && matchCount === 1) {
    const matchedSlice = contentLines.slice(bestStartLine, bestEndLine).join("\n");
    const charIndex = contentLines.slice(0, bestStartLine).join("\n").length + (bestStartLine > 0 ? 1 : 0);
    return {
      index: charIndex,
      length: matchedSlice.length,
      matchedText: matchedSlice,
      exact: false,
      unique: true,
      confidence: bestScore,
      lineStart: bestStartLine + 1,
      lineEnd: bestEndLine,
    };
  }

  return null;
}

export default { diffLines, diffStats, hunks, changeBlocks, applyBlocks, unified, fuzzyFindMatch };
