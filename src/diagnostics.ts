// Help for a diagnostic row: where to read about its code, and what to try: a one-line
// "Try:" hint for the mistakes newcomers make most, or the compiler's own notes.
//
// The compiler sends each diagnostic with a link to its code's own page in the Book, and
// with notes that say more about it, often what to write instead.

import type { Diagnostic } from "./shared";

// Codes the playground makes up itself (a formatter failure, a wasm fault): not in the
// compiler's index, so there is nothing to link to.
const LOCAL = /^bynk\.(format|wasm)(\.|$)/;

/// The Book page for a diagnostic's code, or null for a code that isn't the compiler's.
export function learnMoreHref(d: Pick<Diagnostic, "category" | "href">): string | null {
  return d.href?.startsWith("https://bynk-lang.org/") && !LOCAL.test(d.category) ? d.href : null;
}

// An editor with one unnamed file has no path to get wrong. Bynk 1.6.0 and earlier report
// one all the same after any syntax error, with a span over the whole program.
const PATH_MISMATCH = "bynk.project.inconsistent_commons_name";

/// The diagnostics worth showing: without the path error that follows a syntax error. On
/// its own it stays, so a failed compile never comes with no reason.
export function relevant(diags: Diagnostic[]): Diagnostic[] {
  const rest = diags.filter((d) => d.category !== PATH_MISMATCH);
  return rest.some((d) => d.severity === "error") ? rest : diags;
}

const TYPE_MISMATCH = "Make the two types agree: convert the value, or change the type that was declared.";

// The hints, by exact code. Each code here is one the pinned compiler really emits for
// the mistake (test/diagnostics.test.mjs triggers every one), so a rename shows up.
const HINTS: Record<string, string> = {
  "bynk.actor.missing_by_on_call":
    "Declare who may call the handler: add `actor Worker { auth = Internal }` to the file, and put `by Worker` after the return type, e.g. `on call() -> Effect[String] by Worker`.",
  "bynk.given.undeclared_capability":
    "List the capability after `given` in the handler's signature, e.g. `on call() -> Effect[String] by Worker given Logger`, where `Worker` is the actor the file declares.",
  "bynk.given.unknown_capability":
    "Check the spelling, and bring the capability in with `consumes bynk { … }` at the top of the file.",
  "bynk.given.unused_capability": "Remove it from `given`, or use it in the handler's body.",
  "bynk.types.non_exhaustive_match": "Add an arm for each missing case, or a last `_ => …` arm for the rest.",
  "bynk.types.return_mismatch": TYPE_MISMATCH,
  "bynk.types.let_annotation_mismatch": TYPE_MISMATCH,
  "bynk.types.argument_mismatch": TYPE_MISMATCH,
  "bynk.refine.literal_violates":
    "Use a value that meets the type's rule, or check one at run time with `T.of(…)`, which returns `Ok` or `Err`.",
  "bynk.resolve.unknown_name": "Check the spelling: a name has to be declared, or brought in with `consumes`, before it's used.",
};

/// A one-line fix to try for `code`, or null when there isn't a stock one.
export function hintFor(code: string): string | null {
  return HINTS[code] ?? null;
}

// The notes the compiler puts on every report of a hinted code. The hint says the same,
// for someone new to Bynk, so it stands in for them.
const STOCK_NOTES = [
  /^`by Caller` admits any context/,
  /^add `.+` to the handler's `given` clause/,
  /^alternatively, use the capability in the body/,
  /^add a match arm for this variant/,
  /^only parameters, `let` bindings, and functions/,
];

/// What to show under a diagnostic: the stock hint for its code, unless the compiler has
/// something to say about this very report, else the compiler's notes.
export function helpFor(d: Pick<Diagnostic, "category" | "notes">): string[] {
  const notes = d.notes ?? [];
  const hint = hintFor(d.category);
  const specific = hint ? notes.filter((note) => !STOCK_NOTES.some((stock) => stock.test(note))) : notes;
  return hint && specific.length === 0 ? [`Try: ${hint}`] : specific.map((note) => `Note: ${note}`);
}
