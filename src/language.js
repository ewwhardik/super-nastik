// Which language a source file is written in, and which reader answers questions about it.
//
// The index, the post-edit gate and the five code tools were built when there was one reader,
// and every one of them asked `isLexable` whether it should look at a file. Adding a second
// language by teaching each of those places about extensions again would leave the answer in
// eleven places and the truth in none, so all of it lives here: one predicate that says
// whether a file can be indexed at all, one call that analyses it, and one sentence naming
// the languages, for the many places that have to tell the model what was not read.
//
// Nothing here touches the disk. A path is enough to know the language, and the analysers
// take text, so this module stays cheap enough for the walk of a whole tree to call it once
// per file.
import { isLexable, LEXABLE } from "./lex.js";
import { analyze as analyzeScript, LIMITS as SCRIPT_LIMITS } from "./symbols.js";
import { analyze as analyzePython, isPython, PY_EXTENSIONS, PY_LIMITS } from "./python.js";
import { analyze as analyzeGo, isGo, GO_EXTENSIONS, GO_LIMITS } from "./go.js";
import { analyze as analyzeRust, isRust, RUST_EXTENSIONS, RUST_LIMITS } from "./rust.js";

export { LEXABLE, PY_EXTENSIONS, GO_EXTENSIONS, RUST_EXTENSIONS, SCRIPT_LIMITS, PY_LIMITS, GO_LIMITS, RUST_LIMITS };

// What every message that has to name them calls them. One constant, so a language added
// later cannot leave half the tool descriptions claiming it is not read.
export const INDEXED_LANGUAGES = "JavaScript, TypeScript, Python, Go or Rust";

export const NOT_INDEXED = `not ${INDEXED_LANGUAGES}`;

// The language of a file, or null when this index has no reader for it. Extension only: a
// shebang would be a better answer for a file with no extension at all, but a path is what
// every caller has, and guessing from content would make the answer depend on a read.
export function languageOf(target) {
  if (isLexable(target)) return "javascript";
  if (isPython(target)) return "python";
  if (isGo(target)) return "go";
  if (isRust(target)) return "rust";
  return null;
}

export const isIndexable = (target) => languageOf(target) !== null;

export const isPythonFile = isPython;
export const isGoFile = isGo;
export const isRustFile = isRust;

// One analysed file, from whichever reader owns the language. All return the same shape —
// declarations, references, imports, exports, scopes, outline and the limits of the answer —
// so everything downstream is written once.
export function analyzeSource(text, options = {}) {
  const language = languageOf(options.file ?? "");
  if (language === "python") return analyzePython(text, options);
  if (language === "go") return analyzeGo(text, options);
  if (language === "rust") return analyzeRust(text, options);
  return analyzeScript(text, options);
}

export function limitsFor(language) {
  if (language === "python") return PY_LIMITS;
  if (language === "go") return GO_LIMITS;
  if (language === "rust") return RUST_LIMITS;
  return SCRIPT_LIMITS;
}

const ABOUT = {
  javascript: { perFile: 0, members: 1, dynamic: 2, surface: 4 },
  python: { perFile: 0, members: 2, dynamic: 3, surface: 3 },
  go: { perFile: 0, members: 0, dynamic: 1, surface: 2 },
  rust: { perFile: 0, members: 0, dynamic: 1, surface: 2 },
};

export function limitAbout(language, key) {
  const where = ABOUT[language] ?? ABOUT.javascript;
  return limitsFor(language)[where[key]] ?? null;
}

export default {
  INDEXED_LANGUAGES, NOT_INDEXED, languageOf, isIndexable, isPythonFile, isGoFile, isRustFile, analyzeSource,
  limitsFor, limitAbout, LEXABLE, PY_EXTENSIONS, GO_EXTENSIONS, RUST_EXTENSIONS, SCRIPT_LIMITS, PY_LIMITS, GO_LIMITS, RUST_LIMITS,
};
