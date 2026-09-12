// Renaming and moving, done on the binding index rather than on the text.
//
// A textual rename is the single most destructive thing an agent does to a codebase: the
// word `total` appears in a comment, in a string, as somebody else's local, as a property on
// an unrelated object, and a search-and-replace hits all of them. This module rewrites a
// *binding* — the declaration the index resolved and the references the index resolved to it
// — so the comment, the string, the shadowing local and the member access are all left
// alone, not by luck but because they were never in the set.
//
// Two rules run through everything here. The first is that a rename either happens whole or
// does not happen at all: if any file in the set cannot be parsed, or a name is already
// taken where the new one would land, the plan is refused with the line that stopped it
// rather than half applied. The second is that what the index cannot see is said out loud —
// `require()`, `import()` with a built specifier, and `export * from` all move names around
// invisibly, and a plan that stayed quiet about them would read as a complete one.
import path from "node:path";
import { isIndexable, isPythonFile, NOT_INDEXED } from "./language.js";

// Why neither of these runs on Python. The index reads Python well enough to answer questions
// about it, but rewriting is a different promise. A rename would have to follow a name into
// `getattr`, into a string passed to `importlib`, and out through a `__init__.py` that
// re-exports it, and none of those is a binding this index resolved. A move is worse: a Python
// module's name *is* its import path, so moving one changes the dotted name every absolute
// importer wrote down — `from app.helpers import tidy` — as well as the leading dots in every
// relative one, and rebasing a path with slashes in it would produce specifiers that do not
// mean what they say. Refusing by name costs the model one turn; a half-applied rewrite of a
// package costs an afternoon.
const PYTHON_REFUSAL = "this rewriter reads bindings in JavaScript and TypeScript only."
  + " In Python a name can be reached through getattr, a string given to importlib, or a"
  + " re-export in an __init__.py, and a module's own dotted name is what its importers"
  + " wrote down — so a rewrite here would be a guess. Use find_references to see every"
  + " use the index can resolve, and make the change yourself.";

const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

// Renaming something to a keyword produces a file that does not parse, so the check is
// worth having even though a caller has to be trying. Contextual words — `type`, `from`,
// `of` — are legal identifiers and are deliberately absent from this list.
const RESERVED = new Set([
  "await", "break", "case", "catch", "class", "const", "continue", "debugger", "default",
  "delete", "do", "else", "enum", "export", "extends", "false", "finally", "for", "function",
  "if", "import", "in", "instanceof", "new", "null", "return", "super", "switch", "this",
  "throw", "true", "try", "typeof", "var", "void", "while", "with", "yield",
]);

export function checkName(to) {
  const text = String(to ?? "").trim();
  if (!text) return "Give the new name.";
  if (!IDENTIFIER.test(text)) return `${text} is not a legal identifier, so nothing was changed.`;
  if (RESERVED.has(text)) return `${text} is a reserved word, so nothing was changed.`;
  return null;
}

// The parser's complaint, on one line: a caret diagram is unreadable in a list of findings.
const oneLine = (value) => String(value ?? "").split("\n")[0].trim();

// Splice a list of edits into a string. Right to left, so an earlier edit's replacement
// cannot shift a later edit's offsets — the offsets all came from one reading of the file.
export function applyEdits(text, edits) {
  const sorted = [...edits].sort((a, b) => b.start - a.start);
  let out = String(text);
  for (const edit of sorted) out = out.slice(0, edit.start) + edit.text + out.slice(edit.end);
  return out;
}

// One file's worth of a plan, built up as the sweep finds reasons to touch it.
class FileEdits {
  constructor(entry) {
    this.rel = entry.rel;
    this.abs = entry.abs;
    this.text = entry.text;
    this.edits = [];
    this.seen = new Set();
  }

  // The same token can be reached twice — a reference that is also an export clause entry —
  // and writing it twice would double the replacement.
  add(start, end, text, why, line) {
    const key = `${start}:${end}`;
    if (this.seen.has(key)) return false;
    this.seen.add(key);
    this.edits.push({ start, end, text, why, line });
    return true;
  }

  get next() {
    return applyEdits(this.text, this.edits);
  }
}

// Where a name binds, looked up the way the resolver looks it up: this scope, then out. The
// answer is the scope's id, or -1, and it is what decides whether a rename would collide.
function bindingScope(out, scopeId, name) {
  let scope = out.scopes[scopeId];
  while (scope) {
    if (scope.names.includes(name)) return scope.id;
    scope = scope.parent === null ? null : out.scopes[scope.parent];
  }
  return -1;
}

// Is `inner` the same scope as `outer`, or inside it?
function within(out, inner, outer) {
  let scope = out.scopes[inner];
  while (scope) {
    if (scope.id === outer) return true;
    scope = scope.parent === null ? null : out.scopes[scope.parent];
  }
  return false;
}

const lineOf = (text, offset) => {
  let line = 1;
  for (let i = 0; i < offset && i < text.length; i += 1) if (text.charCodeAt(i) === 10) line += 1;
  return line;
};

const declarationAt = (out, scopeId, name) =>
  out.declarations.find((one) => one.scope === scopeId && one.name === name) || null;

// The binding this rename is about. A file can declare the same name four times in four
// scopes, and picking one of them for the caller would be a guess with a blast radius, so a
// name that is not unique is handed back as a question with the lines on it.
function pickTarget(entry, name, line) {
  const out = entry.out;
  const all = out.declarations.filter((one) => one.name === name);
  if (!all.length) {
    return { refusal: `Nothing named ${name} is declared in ${entry.rel}. Use find_symbol to see where it comes from.` };
  }
  const wanted = line === null || line === undefined ? null : Number(line);
  if (wanted !== null) {
    const found = all.find((one) => one.line === wanted);
    if (found) return { target: found };
    return {
      refusal: `${entry.rel} declares ${name} at ${all.map((one) => `line ${one.line}`).join(", ")}, not at line ${wanted}.`,
      candidates: all.map((one) => ({ line: one.line, kind: one.kind })),
    };
  }
  if (all.length > 1) {
    return {
      refusal: `${entry.rel} declares ${name} ${all.length} times — ${all.map((one) => `${one.kind} at line ${one.line}`).join(", ")}. Name the one you mean with line.`,
      candidates: all.map((one) => ({ line: one.line, kind: one.kind })),
    };
  }
  return { target: all[0] };
}

// Would the new name mean something else where this binding is used, or would this binding
// now stand in front of something else? Both are the same question asked from two ends, and
// either one makes the rename a silent change of meaning rather than a rename.
function collisionIn(entry, target, to) {
  const out = entry.out;
  const mine = [target, ...out.references.filter((ref) => ref.declaration === target.id)];
  for (const at of mine) {
    const holder = bindingScope(out, at.scope, to);
    if (holder === -1) continue;
    const clash = declarationAt(out, holder, to);
    return {
      rel: entry.rel,
      line: clash ? clash.line : at.line,
      why: `${to} already binds in ${entry.rel}${clash ? ` at line ${clash.line}` : ""}, and ${target.name} is used at line ${at.line}, so the rename would change which one that line means`,
    };
  }
  // The other end: a use of some other `to` that sits inside the renamed binding's scope
  // would be captured by the new declaration.
  for (const ref of out.references) {
    if (ref.name !== to || ref.declaration === null) continue;
    const holder = out.declarations[ref.declaration];
    if (!holder) continue;
    if (!within(out, ref.scope, target.scope)) continue;
    if (within(out, holder.scope, target.scope) && holder.scope !== target.scope) continue;
    if (holder.scope === target.scope) continue;
    return {
      rel: entry.rel,
      line: ref.line,
      why: `${entry.rel}:${ref.line} already uses a ${to} declared outside ${target.name}'s scope, and the renamed binding would stand in front of it`,
    };
  }
  return null;
}

// The import clause that produced an import declaration, matched on offsets: the record
// keeps both halves of `{ total as sum }`, and which half to touch is the whole question.
function clauseFor(out, decl) {
  for (const record of out.imports) {
    for (const one of record.names) {
      if (one.start === decl.start && one.end === decl.end) return { record, name: one };
    }
  }
  return null;
}

// What a single token becomes. A shorthand — `{ total }` in a literal, or `{ total }` in a
// pattern — has to grow a property name, because the one token was standing in for two.
const textFor = (at, old, to) => (at.shorthand ? `${old}: ${to}` : to);

// Everything in one file that refers to one declaration, rewritten. Used for the file the
// binding is declared in and, when the rename crosses the module boundary, for an importer
// that asked for the old name without an alias.
//
// `imported` decides what happens to `import { total }`, where one token is both the name
// asked of the other module and the name bound here. Renaming a local copy has to keep the
// request intact and grow an alias; following a renamed export has to change both at once.
function rewriteLocal(file, out, decl, old, to, { surface = "rewrite", imported = "alias" } = {}) {
  let touched = 0;
  const clause = decl.kind === "import" ? clauseFor(out, decl) : null;
  const single = clause && clause.name.imported === old && clause.name.importedStart === clause.name.start;
  const declText = single && imported === "alias" ? `${old} as ${to}` : textFor(decl, old, to);
  if (file.add(decl.start, decl.end, declText, `${decl.kind} ${old}`, decl.line)) touched += 1;
  for (const ref of out.references) {
    if (ref.declaration !== decl.id) continue;
    // A re-export is this module's own surface, not the renamed module's. Rewriting it
    // plainly would rename a name this module promises to files nobody asked us to touch.
    const text = ref.role === "export" && surface === "hold" ? `${to} as ${old}` : textFor(ref, old, to);
    if (file.add(ref.start, ref.end, text, `${ref.role} of ${old}`, ref.line)) touched += 1;
  }
  return touched;
}

const no = (refusal, extra = null) => ({ ok: false, refusal, ...(extra || {}) });

// One importer of the renamed module, brought into line. Three shapes reach the same name:
// an import clause, a re-export written with `from`, and a namespace import whose member
// access carries the old name in a position the index deliberately leaves unresolved.
function rewriteImporter(file, entry, records, { old, to, notes, attention }) {
  const out = entry.out;
  let touched = 0;
  let namespaced = false;
  for (const record of records) {
    if (record.reExport) {
      for (const one of out.exports) {
        if (one.from !== record.spec) continue;
        if (one.name === "*") {
          attention.push(`${entry.rel}:${one.line} re-exports everything from the renamed module, so what it offers is now ${to} rather than ${old}. Anything importing ${to} from it will have to follow.`);
          continue;
        }
        if (one.local !== old || one.localStart === undefined) continue;
        // This module promises a name to files outside the rename, so the promise is kept
        // and only the request changes.
        const held = one.name === old;
        if (file.add(one.localStart, one.localEnd, held ? `${to} as ${old}` : to, `re-export of ${old}`, one.line)) touched += 1;
        if (held) {
          notes.push(`${entry.rel}:${one.line} passes ${old} on under that name, so it now reads ${to} as ${old} and its own importers are unaffected.`);
        }
      }
      continue;
    }
    for (const one of record.names) {
      if (one.namespace) { namespaced = true; continue; }
      if (one.imported !== old) continue;
      // `import { total as sum }` only ever asked for the old name; the local half is this
      // file's own choice of word and is none of the rename's business.
      if (one.importedStart !== one.start) {
        if (file.add(one.importedStart, one.importedEnd, to, `import of ${old}`, record.line)) touched += 1;
        notes.push(`${entry.rel}:${record.line} imports it as ${one.local}, so only the name it asks for changed.`);
        continue;
      }
      const decl = out.declarations.find((d) => d.kind === "import" && d.start === one.start && d.end === one.end);
      if (!decl) {
        if (file.add(one.start, one.end, to, `import of ${old}`, record.line)) touched += 1;
        continue;
      }
      const holder = bindingScope(out, decl.scope, to);
      if (holder !== -1) {
        const clash = declarationAt(out, holder, to);
        return {
          refusal: `${entry.rel} imports ${old} and already has a ${to}${clash ? ` at line ${clash.line}` : ""}, so the rename would collide there and nothing was changed.`,
          at: { rel: entry.rel, line: clash ? clash.line : record.line },
        };
      }
      touched += rewriteLocal(file, out, decl, old, to, { surface: "hold", imported: "follow" });
    }
  }
  // `cart.total` on a namespace import is the export's own name, but the index does not
  // resolve a property to the module it came from — a rewrite here would be a guess at
  // which object was meant, so the line is handed back instead.
  if (namespaced) {
    for (const ref of out.references) {
      if (ref.name !== old || ref.role !== "property") continue;
      attention.push(`${entry.rel}:${ref.line} reads .${old} off a namespace import. If that is the renamed module, the line needs ${to} — the index cannot tell which object a property belongs to.`);
    }
  }
  return { touched };
}

// Rename one binding, everywhere the index can see it.
//
// The plan is a set of files with their next contents, not a set of writes: the caller shows
// it, asks, and only then writes, so a plan that turns out to be wrong costs a glance rather
// than a checkpoint. Every reason to refuse is checked before any file is rewritten, because
// a rename applied to four files out of five is worse than one that did not happen.
export async function planRename(index, options = {}) {
  const { abs, name, line = null, root = null, maxFiles = 400, signal = null } = options;
  const to = String(options.to ?? "").trim();
  const old = String(name ?? "").trim();
  const bad = checkName(to);
  if (bad) return no(bad);
  if (!old) return no("Give the name to rename.");
  if (old === to) return no(`${old} is already called ${to}, so nothing was changed.`);
  if (isPythonFile(abs)) return no(`${index.display(abs)} is Python, and ${PYTHON_REFUSAL}`);

  const entry = await index.entry(abs);
  if (!entry.out) return no(`${entry.rel} is ${entry.skipped}, so its bindings cannot be read.`);
  if (!entry.out.ok) {
    const first = entry.out.problems[0];
    return no(`${entry.rel} does not read cleanly — ${oneLine(first.message)} at line ${first.line} — and a rename on a file the index could not follow whole would be a guess.`);
  }

  const picked = pickTarget(entry, old, line);
  if (picked.refusal) return no(picked.refusal, picked.candidates ? { candidates: picked.candidates } : null);
  const target = picked.target;

  const clash = collisionIn(entry, target, to);
  if (clash) return no(`${clash.why}, so nothing was changed.`, { at: clash });

  const notes = [];
  const skipped = [];
  const own = new FileEdits(entry);
  let references = rewriteLocal(own, entry.out, target, old, to);

  // Does the rename leave the file at all? Only a binding this module exports under the old
  // name can be asked for by that name somewhere else — and it has to be *this* binding: a
  // module that exports a function called `total` may also have a local `total` inside
  // another function, and renaming that one is nobody else's business.
  const namesTarget = (one) => {
    if (one.localStart !== undefined) {
      return entry.out.references.some((ref) =>
        ref.start === one.localStart && ref.end === one.localEnd && ref.declaration === target.id);
    }
    if (one.kind === "expression") {
      return entry.out.references.some((ref) =>
        ref.role === "export" && ref.declaration === target.id && ref.line === one.line);
    }
    return Boolean(target.exported) && one.line === target.line && one.kind === target.kind;
  };
  const exported = entry.out.exports.filter((one) => !one.from && one.local === old && namesTarget(one));
  const byName = exported.find((one) => one.name === old);
  const aliased = exported.filter((one) => one.name !== old && one.name !== "default");
  const asDefault = exported.some((one) => one.name === "default");
  if (asDefault) {
    notes.push(`${entry.rel} exports ${old} as its default, and an importer names a default import itself, so no import was rewritten for that.`);
  }
  for (const one of aliased) {
    notes.push(`${entry.rel} exports it as ${one.name}, not as ${old}, so importers ask for ${one.name} and are untouched.`);
  }

  const files = [own];
  const attention = [];
  const importers = [];
  if (byName) {
    const home = path.resolve(entry.abs);
    const cache = new Map();
    let scanned = 0;
    for await (const file of index.sources({ root, signal })) {
      if (signal?.aborted) return no("The rename was interrupted, so nothing was changed.");
      if (path.resolve(file.abs) === home) continue;
      scanned += 1;
      // A cap that stopped the sweep quietly would hand back a plan that renames a name in
      // four files and leaves it in the fifth, so reaching it refuses instead.
      if (scanned > maxFiles) {
        return no(`More than ${maxFiles} files would have to be searched for uses of ${old}. Narrow it with root, or rename inside one folder at a time.`);
      }
      const other = await index.entry(file.abs);
      if (!other.out) { skipped.push({ rel: other.rel, why: other.skipped }); continue; }
      const hits = [];
      for (const record of other.out.imports) {
        const resolved = await index.resolveSpec(other.abs, record.spec, cache);
        if (resolved.abs && path.resolve(resolved.abs) === home) hits.push(record);
      }
      // A module can also be reached by a call, and a name taken off a call's result is a
      // property this index does not tie to a module. Those places are named, not rewritten.
      for (const call of await callsReaching(index, other, home, cache)) {
        if (call.computed) {
          // A specifier built at run time could name anything, so saying so for every one in
          // the tree would be noise. It is only worth a word in a file that imports the
          // renamed module anyway, where a second reach to the same place is plausible.
          if (hits.length) {
            attention.push(`${other.rel}:${call.line} calls ${call.kind}() with a specifier built at run time. If that names ${entry.rel}, the name it takes off it is still ${old}.`);
          }
          continue;
        }
        attention.push(`${other.rel}:${call.line} reaches ${entry.rel} through ${call.kind}(), which hands back a value rather than a module surface, so a ${old} read off it was left as it is.`);
      }

      if (!hits.length) {
        // Not an importer as far as the index can tell — but a file it could not follow
        // whole may hold an import it never recorded, and that has to be said.
        if (!other.out.ok) {
          skipped.push({ rel: other.rel, why: `does not read cleanly, so an import of ${entry.rel} in it may not have been seen` });
        }
        continue;
      }
      if (!other.out.ok) {
        const first = other.out.problems[0];
        return no(`${other.rel} imports ${entry.rel} but does not read cleanly — ${oneLine(first.message)} at line ${first.line} — so the rename cannot be finished there. Fix that file first.`);
      }
      const edits = new FileEdits(other);
      const result = rewriteImporter(edits, other, hits, { old, to, notes, attention });
      if (result.refusal) return no(result.refusal, result.at ? { at: result.at } : null);
      references += result.touched;
      if (edits.edits.length) {
        files.push(edits);
        importers.push({ rel: other.rel, edits: edits.edits.length });
      }
    }
  }

  return {
    ok: true, old, to,
    target: {
      rel: entry.rel, abs: entry.abs, line: target.line, kind: target.kind,
      exported: Boolean(target.exported), isDefault: Boolean(target.isDefault),
    },
    crossFile: Boolean(byName),
    files, notes, attention, skipped, importers,
    counts: {
      files: files.length,
      edits: files.reduce((sum, one) => sum + one.edits.length, 0),
      references,
      importers: importers.length,
    },
  };
}

// Where a relative specifier was pointing, whether or not anything is there. A move re-bases
// on this when the index cannot resolve the target, so a path the author wrote by hand keeps
// naming the same place instead of being left behind pointing at a different one.
const intended = (from, spec) => path.resolve(path.dirname(from), spec);

// A module reached by `require()` or by a dynamic `import()`. The index records the call and
// its specifier, and resolves neither: what a call hands back is a value, and a name taken
// off that value is a property of it. So these are reported, never rewritten — except a
// specifier on a move, where only a path is in question and a path can be re-based.
async function callsReaching(index, entry, home, cache) {
  const found = [];
  for (const call of entry.out.calls ?? []) {
    if (!call.spec) { found.push({ ...call, resolved: null, computed: true }); continue; }
    if (!call.spec.startsWith(".")) continue;
    const resolved = await index.resolveSpec(entry.abs, call.spec, cache);
    if (!resolved.abs || path.resolve(resolved.abs) !== home) continue;
    found.push({ ...call, resolved: resolved.abs, computed: false });
  }
  return found;
}

// because changing any of them would put noise in the diff and, in the last case, break the
// build: a path written without an extension stays without one, a folder written as a folder
// stays a folder, and a `.js` written for a file that is really `.ts` stays `.js`.
export function rebase(fromDir, toAbs, written) {
  const writtenExt = path.extname(written);
  const realExt = path.extname(toAbs);
  let target = toAbs;
  if (!writtenExt) {
    const stem = realExt ? toAbs.slice(0, toAbs.length - realExt.length) : toAbs;
    const viaFolder = path.basename(stem) === "index" && !/(^|[\\/])index$/.test(written);
    target = viaFolder ? path.dirname(stem) : stem;
  } else if (writtenExt !== realExt) {
    target = toAbs.slice(0, toAbs.length - realExt.length) + writtenExt;
  }
  let rel = path.relative(fromDir, target).split(path.sep).join("/");
  if (!rel) rel = ".";
  if (!rel.startsWith(".")) rel = `./${rel}`;
  return rel;
}

// Move a file and keep every import of it pointing at it.
//
// Two halves, and forgetting either one leaves a broken tree: the specifiers other files use
// to reach this one, and the relative specifiers inside it that were written from where it
// used to sit. The file's own contents move unchanged apart from those.
export async function planMove(index, options = {}) {
  const { root = null, maxFiles = 400, signal = null } = options;
  const src = String(options.from ?? "").trim();
  const dst = String(options.to ?? "").trim();
  if (!src || !dst) return no("Give both the file to move and where it should go.");
  const home = path.resolve(src);
  const away = path.resolve(dst);
  if (home === away) return no("The file is already there, so nothing was changed.");
  if (isPythonFile(home) || isPythonFile(away)) {
    return no(`${index.display(home)} is Python, and ${PYTHON_REFUSAL} Move it with run_command,`
      + " then fix the imports the change reaches — deps and impacted_tests will show you which.");
  }
  if (!(await index.isFile(home))) return no(`${index.display(home)} is not a file, so there is nothing to move.`);

  const notes = [];
  const skipped = [];
  const files = [];
  const importers = [];
  if (await index.isFile(away)) {
    // Overwriting is the caller's decision and it takes a backup; the plan only has to be
    // clear that the file at the destination is about to stop existing.
    notes.push(`${index.display(away)} already exists and will be overwritten.`);
  }
  const moved = await index.entry(home);
  if (!isIndexable(home)) {
    notes.push(`${index.display(home)} is ${NOT_INDEXED}, so only ESM imports of it were followed.`);
  } else if (!moved.out) {
    notes.push(`${moved.rel} is ${moved.skipped}, so the relative imports written inside it were left as they are.`);
  } else if (!moved.out.ok) {
    const first = moved.out.problems[0];
    return no(`${moved.rel} does not read cleanly — ${oneLine(first.message)} at line ${first.line} — so its own imports cannot be re-based safely.`);
  }

  const attention = [];
  const rel = index.display(away);

  // The file's own view of the tree. Everything it reaches by a relative path is now one
  // directory removed from where the author wrote it.
  if (moved.out) {
    const own = new FileEdits(moved);
    const cache = new Map();
    for (const record of moved.out.imports) {
      if (!record.spec || !record.spec.startsWith(".")) continue;
      if (record.specStart === undefined) {
        attention.push(`${moved.rel}:${record.line} writes its specifier in a form this rewriter will not touch, so ${record.spec} was left as it is.`);
        continue;
      }
      const resolved = await index.resolveSpec(home, record.spec, cache);
      // A specifier that resolves to nothing is re-based on the path as written: the author
      // meant a particular place, and a move should not silently change which place that is.
      if (!resolved.abs) {
        notes.push(`${moved.rel}:${record.line} imports ${record.spec}, which resolves to no file this index reads. It was re-based on the path as written.`);
      }
      const next = rebase(path.dirname(away), resolved.abs ?? intended(home, record.spec), record.spec);
      if (next === record.spec) continue;
      own.add(record.specStart, record.specEnd, next, `import of ${record.spec}`, record.line);
    }
    // Only a path is in question here, and a path can be re-based whatever the call does with
    // what it returns — so unlike a rename, a move does rewrite these.
    for (const call of moved.out.calls ?? []) {
      if (!call.spec) {
        attention.push(`${moved.rel}:${call.line} calls ${call.kind}() with a specifier built at run time, so nothing there was re-based. If it builds a relative path, that path has moved.`);
        continue;
      }
      if (!call.spec.startsWith(".") || call.specStart === undefined) continue;
      const resolved = await index.resolveSpec(home, call.spec, cache);
      const next = rebase(path.dirname(away), resolved.abs ?? intended(home, call.spec), call.spec);
      if (next === call.spec) continue;
      own.add(call.specStart, call.specEnd, next, `${call.kind}() of ${call.spec}`, call.line);
    }
    // The edits belong to the file's new home: by the time they are written the rename has
    // already happened, and writing them to the old path would put the file back.
    if (own.edits.length) {
      own.abs = away;
      own.rel = rel;
      own.moved = true;
      files.push(own);
    }
  }

  // Everyone else's view of the file. Its contents are irrelevant here; only the path is.
  const cache = new Map();
  let scanned = 0;
  for await (const file of index.sources({ root, signal })) {
    if (signal?.aborted) return no("The move was interrupted, so nothing was changed.");
    if (path.resolve(file.abs) === home) continue;
    scanned += 1;
    if (scanned > maxFiles) {
      return no(`More than ${maxFiles} files would have to be searched for imports of ${moved.rel}. Narrow it with root, or move one folder at a time.`);
    }
    const other = await index.entry(file.abs);
    if (!other.out) { skipped.push({ rel: other.rel, why: other.skipped }); continue; }
    const edits = new FileEdits(other);
    for (const record of other.out.imports) {
      const resolved = await index.resolveSpec(other.abs, record.spec, cache);
      if (!resolved.abs || path.resolve(resolved.abs) !== home) continue;
      if (record.specStart === undefined) {
        attention.push(`${other.rel}:${record.line} imports the moved file with a specifier this rewriter will not touch, so it now points at nothing.`);
        continue;
      }
      const next = rebase(path.dirname(other.abs), away, record.spec);
      if (next === record.spec) continue;
      edits.add(record.specStart, record.specEnd, next, `import of ${record.spec}`, record.line);
    }
    for (const call of await callsReaching(index, other, home, cache)) {
      if (call.computed) continue;
      const next = rebase(path.dirname(other.abs), away, call.spec);
      if (next === call.spec) continue;
      edits.add(call.specStart, call.specEnd, next, `${call.kind}() of ${call.spec}`, call.line);
    }
    if (edits.edits.length) {
      files.push(edits);
      importers.push({ rel: other.rel, edits: edits.edits.length });
    } else if (!other.out.ok) {
      skipped.push({ rel: other.rel, why: `does not read cleanly, so an import of ${moved.rel} in it may not have been seen` });
    }
  }

  return {
    ok: true,
    move: { from: moved.rel, to: rel, fromAbs: home, toAbs: away },
    text: moved.text ?? null,
    files, notes, attention, skipped, importers,
    counts: {
      files: files.length,
      edits: files.reduce((sum, one) => sum + one.edits.length, 0),
      importers: importers.length,
    },
  };
}

// The line a plan is about to change, before and after, on two rows. A unified diff of a
// rename is mostly noise — the same line twice with one word moved — so the preview shows
// the lines that change and nothing else.
function lineRows(file, limit) {
  const before = file.text.split("\n");
  // No edit here spans or adds a line break — a new name and a re-based specifier are both
  // one line — so a line number means the same thing on both sides.
  const after = file.next.split("\n");
  const touched = [...new Set(file.edits.map((edit) => edit.line))].sort((a, b) => a - b);
  const rows = [];
  for (const line of touched.slice(0, limit)) {
    rows.push(`  ${String(line).padStart(5)} -  ${(before[line - 1] ?? "").trim().slice(0, 150)}`);
    rows.push(`  ${" ".repeat(5)} +  ${(after[line - 1] ?? "").trim().slice(0, 150)}`);
  }
  if (touched.length > limit) rows.push(`  … ${touched.length - limit} more changed lines`);
  return rows;
}

// A plan, as the user reads it before saying yes. Files first, then everything the plan is
// not doing: a note is a decision that was made, an attention line is a place the index
// could not follow, and a skipped file is a file whose contents nobody has read.
export function formatPlan(plan, { limit = 8, files = 12 } = {}) {
  const out = [];
  if (plan.move) out.push(`${plan.move.from}  →  ${plan.move.to}`);
  else out.push(`${plan.old}  →  ${plan.to}  (${plan.target.kind} at ${plan.target.rel}:${plan.target.line})`);
  const shown = plan.files.slice(0, files);
  for (const file of shown) {
    out.push("", `${file.rel}  ${file.edits.length} ${file.edits.length === 1 ? "change" : "changes"}`);
    out.push(...lineRows(file, limit));
  }
  if (plan.files.length > shown.length) out.push("", `… and ${plan.files.length - shown.length} more files`);
  if (plan.notes.length) out.push("", "Decisions:", ...plan.notes.map((note) => `  - ${note}`));
  if (plan.attention.length) {
    out.push("", "The index could not follow these, so check them by hand:", ...plan.attention.map((note) => `  - ${note}`));
  }
  if (plan.skipped.length) {
    const listed = plan.skipped.slice(0, 6).map((one) => `  - ${one.rel}: ${one.why}`);
    const more = plan.skipped.length > 6 ? [`  … and ${plan.skipped.length - 6} more`] : [];
    out.push("", "Not searched:", ...listed, ...more);
  }
  return out.join("\n");
}
