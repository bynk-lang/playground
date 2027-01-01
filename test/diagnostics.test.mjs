// A diagnostic row's help (src/diagnostics.ts): every compiler code links to its own page
// in the Book, and each "Try:" hint is keyed by a code the staged
// compiler really emits for that mistake, so a renamed code fails here, not silently.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { transform } from "esbuild";

const vendor = new URL("../src/vendor/", import.meta.url);
const { default: init, bynk_compile } = await import(new URL("bynk_wasm.js", vendor));
await init({ module_or_path: await readFile(new URL("bynk_wasm_bg.wasm", vendor)) });

const source = await readFile(new URL("../src/diagnostics.ts", import.meta.url), "utf8");
const { code } = await transform(source, { loader: "ts", format: "esm" });
const { helpFor, hintFor, learnMoreHref, relevant } = await import(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`);

const program = (body, { decls = "", given = " given Logger" } = {}) =>
  `context demo.t\n\nconsumes bynk { Logger }\nactor Worker { auth = Internal }\n${decls}\nservice playground {\n\ton call() -> Effect[String] by Worker${given} {\n${body}\n\t}\n}\n`;

const noActor = `context demo.t\n\nservice playground {\n\ton call() -> Effect[String] {\n\t\t"x"\n\t}\n}\n`;

// Each newcomer mistake, and the code the compiler reports for it.
const MISTAKES = [
  ["a handler with no `by` actor", noActor, "bynk.actor.missing_by_on_call"],
  ["a capability used without `given`", program(`\t\tlet _ <- Logger.info("hi")\n\t\t"x"`, { given: "" }), "bynk.given.undeclared_capability"],
  ["a misspelt capability", program(`\t\t"x"`, { given: " given Clok" }), "bynk.given.unknown_capability"],
  ["a capability declared but not used", program(`\t\t"x"`), "bynk.given.unused_capability"],
  [
    "a match missing a case",
    program(`\t\tlet _ <- Logger.info("hi")\n\t\tmatch Green {\n\t\t\tRed => "stop",\n\t\t\tGreen => "go",\n\t\t}`, {
      decls: "\ntype Light = enum { Red, Green, Yellow }\n",
    }),
    "bynk.types.non_exhaustive_match",
  ],
  ["a body of the wrong type", program(`\t\tlet _ <- Logger.info("hi")\n\t\t42`), "bynk.types.return_mismatch"],
  ["a let of the wrong type", program(`\t\tlet _ <- Logger.info("hi")\n\t\tlet n: Int = "x"\n\t\t"y"`), "bynk.types.let_annotation_mismatch"],
  ["an argument of the wrong type", program(`\t\tlet _ <- Logger.info("hi")\n\t\tf("x")`, { decls: '\nfn f(n: Int) -> String { "a" }\n' }), "bynk.types.argument_mismatch"],
  [
    "a literal that breaks a refinement",
    program(`\t\tlet _ <- Logger.info("hi")\n\t\tlet s: Slug = "Hello"\n\t\t"y"`, { decls: '\ntype Slug = String where Matches("[a-z]+")\n' }),
    "bynk.refine.literal_violates",
  ],
  ["an unknown name", program(`\t\tlet _ <- Logger.info("hi")\n\t\tfoo`), "bynk.resolve.unknown_name"],
];

for (const [what, src, expected] of MISTAKES) {
  test(`${what} reports ${expected}, which has a hint and a docs link`, () => {
    const found = JSON.parse(bynk_compile(src)).diagnostics;
    const d = found.find((d) => d.category === expected);
    assert.ok(d, `expected ${expected}, got ${found.map((d) => d.category).join(", ")}`);
    assert.ok(hintFor(expected), `a hint for ${expected}`);
    assert.deepEqual(helpFor(d), [`Try: ${hintFor(expected)}`]);
    assert.equal(learnMoreHref(d), `https://bynk-lang.org/d/${expected}`);
  });
}

test("a code without a hint shows the compiler's own notes", () => {
  const [d] = JSON.parse(bynk_compile(program(`\t\tlet _ <- Logger.info("hi")\n\t\t"a" + "b"`))).diagnostics;
  assert.equal(d.category, "bynk.types.type_mismatch");
  assert.match(helpFor(d).join("\n"), /^Note: .*use string interpolation/);
  assert.deepEqual(helpFor({ category: "bynk.format" }), []);
});

test("a note about this very report wins over the stock hint", () => {
  const src = `context demo.t\n\nagent A {\n\tkey id: String\n\n\tstore n: Cell[Int]\n\n\ton call f() -> Effect[String] {\n\t\tid\n\t}\n}\n`;
  const d = JSON.parse(bynk_compile(src)).diagnostics.find((d) => d.category === "bynk.resolve.unknown_name");
  assert.match(helpFor(d).join("\n"), /^Note: .*self\.id/);
});

test("a syntax error comes without the error about the file's path", () => {
  const { diagnostics } = JSON.parse(bynk_compile(program(`\t\tlet a = 1;\n\t\t"x"`)));
  assert.deepEqual(relevant(diagnostics).map((d) => d.category), ["bynk.lex.unexpected_character"]);
  // Alone, it is the only reason there is.
  const path = { category: "bynk.project.inconsistent_commons_name", severity: "error" };
  assert.deepEqual(relevant([path]), [path]);
  assert.deepEqual(relevant([]), []);
});

test("the playground's own codes have no docs link", () => {
  assert.equal(learnMoreHref({ category: "bynk.format" }), null);
  assert.equal(learnMoreHref({ category: "bynk.wasm" }), null);
  assert.equal(learnMoreHref({ category: "bynk.wasm.panic", href: "https://bynk-lang.org/d/bynk.wasm.panic" }), null);
});
