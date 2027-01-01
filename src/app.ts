// The Bynk playground app (in-browser track, slice 4). Runs on the **app origin**:
// edits Bynk, compiles it to JS in wasm (`bynk_compile`), shows diagnostics, and
// dispatches a successful compile to the cross-origin **sandbox** iframe to run.

import { Compartment, EditorState } from "@codemirror/state";
import { indentUnit } from "@codemirror/language";
import {
  EditorView,
  keymap,
  lineNumbers,
  highlightActiveLine,
  hoverTooltip,
} from "@codemirror/view";
import type { Tooltip } from "@codemirror/view";
import { defaultKeymap, history, historyKeymap, isolateHistory } from "@codemirror/commands";
import { linter, lintGutter, lintKeymap, forceLinting, forEachDiagnostic } from "@codemirror/lint";
import type { Diagnostic as CmDiagnostic } from "@codemirror/lint";
import { autocompletion } from "@codemirror/autocomplete";
import type { CompletionContext, CompletionResult } from "@codemirror/autocomplete";
import { bynkHighlighting } from "./highlight";
import { bynkTreeSitterHighlighting } from "./tshighlight";
import { groupFiles, lineCount } from "./jsview";
import { encodeSnippet, decodeSnippet } from "./deeplink";
import { BYNK_VERSION, BYNK_WASM, SANDBOX_ORIGIN } from "./shared";
import type { CompileResult, Diagnostic, EmittedFile, RunCall, RunReply, SandboxConnect } from "./shared";
import { decodeArgs, encodeArgs, entrySignature, readArg } from "./args";
import type { EntrySignature, FieldValue } from "./args";
import { helpFor, learnMoreHref, relevant } from "./diagnostics";
import { harvestReference, searchReference } from "./reference";
import type { CompletionItem, RefGroup } from "./reference";
import { EXAMPLES } from "./examples";
import type { Example } from "./examples";
import { mountGallery } from "./gallery";
import { clearDraft, loadDraft, loadRecent, loadTourDone, markTourDone, rememberRun, resetTourDone, saveDraft } from "./store";
import { TOUR, nextIncomplete } from "./tour";
import type { TourOutcome, TourStep } from "./tour";
import { byteToUtf16Offset, utf16ToByteOffset } from "./positions";
import init, { bynk_compile, bynk_analyze, bynk_hover, bynk_complete, bynk_format } from "./vendor/bynk_wasm.js";

// The default program when there is no shared snippet in the URL: the first gallery
// example (Hello, world).
const DEFAULT_SOURCE = EXAMPLES[0].source;

// `bynk fmt` indents with tabs, so a person can choose the width that suits them and the file
// stays the same. The editor shows a tab as this many columns, and indents new lines with tabs.
const TAB_SIZE = 2;

// `?embed=1`: the compact view for an <iframe> in someone else's page (see the share
// sheet). It runs the snippet but never reads or writes this browser's draft, recents,
// tour progress or coachmark: a visitor's embed must not disturb their own playground.
//
// `?embed=inline`: the same, for a Bynk page that frames the editor inside its own
// content (the "Edit & run in-page" button on bynk-lang.org). The host already carries
// the brand and its own "Open in playground" link, so the wordmark and that link go too,
// leaving just the editor, Run and the results. `&theme=light|dark` matches the host's
// theme (index.html applies it before first paint, without saving it).
const EMBED_MODE = new URLSearchParams(location.search).get("embed");
const EMBED = EMBED_MODE === "1" || EMBED_MODE === "inline";
const INLINE = EMBED_MODE === "inline";
if (EMBED) document.documentElement.dataset.embed = INLINE ? "inline" : "1";

const RUN_TIMEOUT_MS = 3000;

// Apple devices write the Run shortcut ⌘↵ (#37); Ctrl+Enter works there too, but ⌘ is what
// their users expect. Either platform signal will do: both say so on a real Mac.
const IS_APPLE = [(navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData?.platform, navigator.platform]
  .some((p) => p && /mac|iphone|ipad/i.test(p));
const PLATFORM_LOCK = new Set(["bynk.target.vendor_required", "bynk.target.browser_bundle_only"]);

// The message the browser binding throws for a capability it withholds (Fetch, Secrets).
const WITHHELD = /is unavailable in the browser playground/;

const $ = (id: string) => document.getElementById(id)!;

// A symbol drawn beside words that already say what it means (▶ Run, Learn ▾, ↗ on a link
// that opens a new tab): hidden from screen readers, which would otherwise read it out as
// "black right-pointing triangle" and the like.
function glyph(ch: string): HTMLSpanElement {
  const span = document.createElement("span");
  span.setAttribute("aria-hidden", "true");
  span.textContent = ch;
  return span;
}

// `text`, with a leading symbol (✕, ⇒, ✓, ▲) hidden from screen readers as above.
function withGlyph(el: HTMLElement, text: string): HTMLElement {
  const m = /^([✕⇒✓▲]) ([\s\S]*)$/.exec(text);
  if (m) el.replaceChildren(glyph(m[1]), ` ${m[2]}`);
  else el.textContent = text;
  return el;
}

// Prose with `backticked` words as <code>, never treating the text as HTML. Compiler
// messages and the tour use backticks for code; read aloud, they would be "grave accent".
function proseNode(text: string): DocumentFragment {
  const out = document.createDocumentFragment();
  text.split("`").forEach((part, i) => {
    if (i % 2 === 1) out.append(Object.assign(document.createElement("code"), { textContent: part }));
    else if (part) out.append(part);
  });
  return out;
}

function renderProse(el: HTMLElement, text: string): void {
  el.replaceChildren(proseNode(text));
}

let view: EditorView;
// Highlighting starts on the synchronous stream highlighter and swaps to
// web-tree-sitter once its wasm has loaded (slice 5b).
const highlightCompartment = new Compartment();
let sandboxReady = false;
// The code runner (the sandbox iframe) never said it was ready: its origin is down,
// blocked by an extension or a network filter, or very slow (#31).
let sandboxFailed = false;
// The linter no-ops until the wasm compiler has loaded (slice 5d).
let wasmReady = false;
// Settles once the compiler has loaded, for what waits on it (the reference panel).
let wasmLoadedResolve: () => void = () => {};
const wasmLoaded = new Promise<void>((resolve) => (wasmLoadedResolve = resolve));

// A CodeMirror lint source: on each (debounced) change, ask the wasm analyser for
// diagnostics and render them inline (squiggles + gutter). Non-bailing, so type
// errors in a context show up live — not only on Run.
const bynkLinter = linter(
  (view): CmDiagnostic[] => {
    if (!wasmReady) return [];
    const text = view.state.doc.toString();
    let diags: Diagnostic[];
    try {
      diags = relevant((JSON.parse(bynk_analyze(text)) as { diagnostics: Diagnostic[] }).diagnostics);
    } catch {
      return [];
    }
    setDiagSummary(diags);
    // `from`/`to` are UTF-8 byte offsets; CodeMirror ranges are UTF-16 (#2126).
    // The conversion clamps to the document, so no further clamping is needed.
    return diags
      .map((d) => ({
        from: byteToUtf16Offset(text, d.from),
        to: byteToUtf16Offset(text, Math.max(d.to, d.from)),
        severity: d.severity === "error" ? ("error" as const) : ("warning" as const),
        message: d.message,
        // Backticked words as code, so a screen reader doesn't read the backticks out.
        renderMessage: () => proseNode(d.message),
      }))
      .filter((d) => d.from <= d.to);
  },
  { delay: 300 },
);

// A CodeMirror hover tooltip: ask the wasm analyser for the inferred type at
// the cursor position and show it, if any (#397). `null` — no tooltip — when
// the wasm compiler isn't loaded yet, the position has no recorded expression,
// or the buffer doesn't currently check clean (the analyser's "clean-file
// ceiling", ADR 0063).
const bynkHover = hoverTooltip((view, pos): Tooltip | null => {
  if (!wasmReady) return null;
  let result: { ty: string | null };
  try {
    // `pos` is a UTF-16 offset; `bynk_hover` takes a UTF-8 byte offset (#2126).
    const text = view.state.doc.toString();
    result = JSON.parse(bynk_hover(text, utf16ToByteOffset(text, pos))) as { ty: string | null };
  } catch {
    return null;
  }
  if (!result.ty) return null;
  const ty = result.ty;
  return {
    pos,
    end: pos,
    above: true,
    create: () => {
      const dom = document.createElement("div");
      dom.className = "cm-tooltip-bynk-hover";
      dom.textContent = ty;
      return { dom };
    },
  };
});

interface CompletionCandidate {
  label: string;
  kind: string;
  detail: string | null;
  insert_text: string | null;
}

// `bynk_complete`'s `CompletionKind` strings mapped to CodeMirror's own
// completion `type`, which drives the icon in the completion list. `insert_text`
// is not used yet — it only carries LSP snippet syntax (`${1:label}`) for
// `Snippet` items, a different placeholder grammar from CodeMirror's own
// `snippet()` syntax, so every candidate inserts its bare label for now.
const KIND_TO_CM_TYPE: Record<string, string> = {
  unit: "namespace",
  capability: "interface",
  type: "type",
  keyword: "keyword",
  snippet: "text",
  variant: "enum",
  member: "method",
  field: "property",
  constructor: "function",
  function: "function",
  constant: "constant",
  local: "variable",
};

// A CodeMirror completion source: ask the wasm analyser for context-aware
// candidates (capability methods, types, keywords, in-scope locals, value-receiver
// members) at the cursor position (#808). `null` when the wasm compiler isn't
// loaded yet or there is nothing to offer.
const bynkCompletions = (context: CompletionContext): CompletionResult | null => {
  if (!wasmReady) return null;
  const word = context.matchBefore(/[\w.]*/);
  if (!word || (word.from === word.to && !context.explicit)) return null;
  let items: CompletionCandidate[];
  try {
    // `context.pos` is a UTF-16 offset; `bynk_complete` takes a UTF-8 byte
    // offset (#2126). The returned range is `word.from` — already UTF-16.
    const text = context.state.doc.toString();
    items = (
      JSON.parse(bynk_complete(text, utf16ToByteOffset(text, context.pos))) as { items: CompletionCandidate[] }
    ).items;
  } catch {
    return null;
  }
  if (items.length === 0) return null;
  return {
    from: word.from,
    options: items.map((c) => ({
      label: c.label,
      type: KIND_TO_CM_TYPE[c.kind] ?? "text",
      detail: c.detail ?? undefined,
      apply: c.label,
    })),
    validFor: /^[\w.]*$/,
  };
};

// Every compile takes the next number; only the newest one may show its outcome, so a
// slow run that finishes (or times out) after a later one never overwrites it (#22).
let runSeq = 0;
const pending = new Map<number, (r: RunReply) => void>();
// The private channel to the code runner, handed over when it first says it is ready.
// Runs and results travel only over it, never as window messages (#30).
let sandboxPort: MessagePort | null = null;
// Whether the channel has been handed over. Only once: after the runner is lost, a
// "ready" from whatever now holds the frame must not get a new one.
let channelOffered = false;

function source(): string {
  return view.state.doc.toString();
}

// Whether the status reports how the last run went ("ran", "2 errors"), which an edit
// makes out of date.
let statusFromRun = false;

function setStatus(text: string, kind: "idle" | "busy" | "ok" | "error" = "idle"): void {
  const el = $("status");
  el.textContent = text;
  el.title = text;
  el.dataset.kind = kind;
  statusFromRun = false;
}

// A run's outcome in the status, until the next edit.
function setRunStatus(text: string, kind: "idle" | "ok" | "error" = "idle"): void {
  setStatus(text, kind);
  statusFromRun = true;
}

// After an edit the status would still say "ran" (or "1 error") about code that has
// changed, beside the editor's own live count: say it has changed instead.
function markEdited(): void {
  if (statusFromRun) setStatus("edited since last run");
}

function renderDiagnostics(diags: Diagnostic[]): void {
  const panel = $("diagnostics");
  panel.innerHTML = "";
  $("results").classList.remove("blocked");
  if (diags.length === 0) {
    panel.classList.add("empty");
    return;
  }
  panel.classList.remove("empty");
  // Five rows with the same mistake say how to fix it once, on the first.
  const said = new Set<string>();
  for (const d of diags) {
    // A row holds the message as a button (click to jump the cursor to the offending
    // span), then the code as a link to its docs, and what to try.
    // The link sits beside the button, not in it: a link can't nest inside a button.
    const row = document.createElement("div");
    row.className = `diag diag-${d.severity}`;
    const jump = document.createElement("button");
    jump.type = "button";
    jump.className = "diag-jump";
    const loc = d.line ? `${d.line}:${d.col}` : "—";
    jump.addEventListener("click", () => jumpTo(d));
    const sev = document.createElement("span");
    sev.className = "diag-sev";
    sev.append(glyph(d.severity === "error" ? "✕" : "▲"), d.severity === "error" ? " error" : " warning");
    const at = Object.assign(document.createElement("span"), { className: "diag-loc", textContent: loc });
    if (d.line) at.setAttribute("aria-label", `line ${d.line}, column ${d.col}`);
    jump.append(sev, " ", at, " ", proseNode(d.message));
    row.appendChild(jump);
    // `category` is a fixed compiler constant today; escape it too (textContent) so this
    // stays injection-proof if a future diagnostic ever derives a category from source.
    const href = learnMoreHref(d);
    let cat: HTMLElement;
    if (href) {
      const a = document.createElement("a");
      a.href = href;
      a.target = "_blank";
      a.rel = "noopener";
      a.title = "What this diagnostic means, in the Bynk Book";
      a.append(`${d.category} `, glyph("↗"));
      cat = a;
    } else {
      cat = document.createElement("span");
      cat.textContent = d.category;
    }
    cat.className = "diag-cat";
    row.appendChild(cat);
    for (const help of helpFor(d)) {
      if (said.has(help)) continue;
      said.add(help);
      const p = document.createElement("p");
      p.className = "diag-hint";
      // Backticks in a hint mark code.
      p.append(proseNode(help));
      row.appendChild(p);
    }
    panel.appendChild(row);
  }
}

type Tab = "result" | "logs" | "js";
let activeTab: Tab = "result";
// What the Results pane shows: the last run's reply and compiled files, or a
// transient note ("compiling…") before a run has produced either.
let lastReply: RunReply | undefined;
let lastFiles: EmittedFile[] = [];
let lastNote = "";
// Whether the Compiled JS tab's set-aside sections are open: kept across runs, so
// someone reading the runtime isn't snapped shut by the next Run.
const jsOpen = { wiring: false, support: false };

function jumpTo(d: Diagnostic): void {
  const text = source();
  jumpToPos(Math.min(byteToUtf16Offset(text, d.from), view.state.doc.length));
}

function jumpToPos(pos: number): void {
  showView("code");
  view.dispatch({ selection: { anchor: pos }, scrollIntoView: true });
  view.focus();
}

// The editor's first problem, as the linter last found it (errors before warnings).
function firstProblem(): number | null {
  let error: number | null = null;
  let other: number | null = null;
  forEachDiagnostic(view.state, (d, from) => {
    if (d.severity === "error") error ??= from;
    else other ??= from;
  });
  return error ?? other;
}

// Format: the compiler's own formatter (`bynk_format`), so the editor, the CLI and the
// language server agree on the house style. One transaction, so Undo restores the text.
function formatSource(): void {
  if (!wasmReady) return;
  const text = source();
  let result: { ok: true; formatted: string } | { ok: false; error: string };
  try {
    result = JSON.parse(bynk_format(text));
  } catch (e) {
    result = { ok: false, error: String(e) };
  }
  if (!result.ok) {
    // The formatter reports "line:col: message" for source it cannot parse: put the cursor
    // there and show it as a diagnostic row (a button that jumps back to the spot).
    const m = /^(\d+):(\d+):\s*([\s\S]*)$/.exec(result.error);
    let from = 0;
    let line = 0;
    let col = 0;
    if (m) {
      const doc = view.state.doc;
      line = Math.min(Math.max(Number(m[1]), 1), doc.lines);
      const at = doc.line(line);
      col = Math.max(Number(m[2]), 1);
      const pos = Math.min(at.from + col - 1, at.to);
      from = utf16ToByteOffset(text, pos);
      view.dispatch({ selection: { anchor: pos }, scrollIntoView: true });
    }
    renderDiagnostics([
      { path: null, line, col, from, to: from, severity: "error", category: "bynk.format", message: `Can't format: ${m ? m[3] : result.error}` },
    ]);
    setStatus("can't format", "error");
    return;
  }
  if (result.formatted === text) {
    setStatus("already formatted", "ok");
    return;
  }
  // Keep the cursor on the same line and column (clamped), not at the top of a rewritten file.
  const head = view.state.selection.main.head;
  const at = view.state.doc.lineAt(head);
  const col = head - at.from;
  const next = EditorState.create({ doc: result.formatted }).doc;
  const nextLine = next.line(Math.min(at.number, next.lines));
  const anchor = Math.min(nextLine.from + col, nextLine.to);
  view.dispatch({
    changes: { from: 0, to: view.state.doc.length, insert: result.formatted },
    selection: { anchor },
    scrollIntoView: true,
    userEvent: "input.format",
  });
  renderDiagnostics([]);
  forceLinting(view);
  setStatus("formatted", "ok");
}

// The editor's problem count, live as you type. While there is a problem it is a button
// to the first one, so the problems can be reached without the mouse (the gutter marks
// show theirs only on hover).
function setDiagSummary(diags: Diagnostic[]): void {
  const el = $("diag-summary") as HTMLButtonElement;
  const errors = diags.filter((d) => d.severity === "error").length;
  const warnings = diags.length - errors;
  if (errors > 0) {
    withGlyph(el, `✕ ${errors} error${errors === 1 ? "" : "s"}`);
    el.dataset.kind = "error";
  } else if (warnings > 0) {
    withGlyph(el, `▲ ${warnings} warning${warnings === 1 ? "" : "s"}`);
    el.dataset.kind = "warning";
  } else {
    withGlyph(el, "✓ No errors");
    el.dataset.kind = "ok";
  }
  el.disabled = diags.length === 0;
  el.title = diags.length === 0 ? "" : `Go to the first problem (${IS_APPLE ? "⌘⇧M" : "Ctrl+Shift+M"} lists them all, F8 goes to the next)`;
}

function selectTab(tab: Tab): void {
  activeTab = tab;
  for (const t of document.querySelectorAll<HTMLElement>("[role=tab]")) {
    const on = t.dataset.tab === tab;
    t.setAttribute("aria-selected", String(on));
    // Roving tabindex: one stop in the tab order, arrow keys move within the list.
    t.tabIndex = on ? 0 : -1;
  }
  $("output").setAttribute("aria-labelledby", `tab-${tab}`);
  renderOutput();
}

// The compiled JavaScript, into `out`. The Compiled JS tab and the column beside the
// editor (#87) both show it.
function renderJs(out: HTMLElement): void {
  if (lastFiles.length === 0) {
    const empty = document.createElement("div");
    empty.className = "out-empty";
    empty.textContent = "Nothing compiled yet. Press Run to see the JavaScript Bynk emits.";
    out.appendChild(empty);
    return;
  }
  // The program's own modules first; the composition root and the runtime and
  // bindings (most of the output) one click away (#14).
  const view = groupFiles(lastFiles);
  const files = (to: HTMLElement, list: EmittedFile[]) => {
    for (const f of list) {
      for (const [cls, text] of [["out-file", `// ${f.path}`], ["out-code", f.contents]]) {
        const line = document.createElement("div");
        line.className = cls;
        line.textContent = text;
        to.appendChild(line);
      }
    }
  };
  const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
  const section = (key: keyof typeof jsOpen, list: EmittedFile[], label: string) => {
    if (list.length === 0) return;
    const box = document.createElement("details");
    box.className = "out-section";
    box.dataset.kind = key;
    box.open = jsOpen[key];
    box.addEventListener("toggle", () => (jsOpen[key] = box.open));
    const summary = document.createElement("summary");
    summary.textContent = `${label} · ${plural(list.length, "file")}, ${plural(lineCount(list), "line")}`;
    box.appendChild(summary);
    files(box, list);
    out.appendChild(box);
  };
  files(out, view.user);
  section("wiring", view.wiring, "Composition root");
  section("support", view.support, "Runtime and bindings");
}

// The compiled JavaScript in a column of its own between the editor and the results (#87),
// on a screen wide enough for three (the CSS hides it, and shows the tab again, below
// that). Kept per browser.
const WIDE_ENOUGH = matchMedia("(min-width: 1200px)");
let jsBeside = (() => {
  try {
    return localStorage.getItem("bynk-js-beside") === "1";
  } catch {
    return false;
  }
})();

function renderJsPane(): void {
  const body = $("js-pane-body");
  if (!jsBeside) {
    body.innerHTML = "";
    return;
  }
  // Re-rendered after every run: keep the reader's place.
  const top = body.scrollTop;
  body.innerHTML = "";
  renderJs(body);
  body.scrollTop = top;
}

function setJsBeside(on: boolean): void {
  jsBeside = on;
  document.querySelector("main")!.toggleAttribute("data-js-beside", on);
  try {
    localStorage.setItem("bynk-js-beside", on ? "1" : "0");
  } catch {
    // not kept: the choice lasts this visit
  }
  // The JS has moved out of the tab, so show the result there; or it has come back.
  selectTab(on ? "result" : "js");
  if (!on) $("tab-js").focus();
}

function renderOutput(): void {
  const out = $("output");
  out.innerHTML = "";
  const add = (cls: string, text: string) => {
    const line = document.createElement("div");
    line.className = cls;
    withGlyph(line, text);
    out.appendChild(line);
    return line;
  };
  // A limit message ends with a way to read why the limit is there (#81). Its backticked
  // words are code.
  const whyNote = (text: string) => {
    const line = add("out-note", "");
    line.append(proseNode(text), " ", aboutButton("Why?"));
  };
  const logs = lastReply?.logs ?? [];
  const badge = $("logs-badge");
  badge.hidden = logs.length === 0;
  badge.textContent = String(logs.length);
  // The badge is read as "Logs 1"; the tab's name says "Logs, 1 line" instead.
  badge.setAttribute("aria-hidden", "true");
  $("logs-count").textContent = logs.length === 0 ? "" : `, ${logs.length} line${logs.length === 1 ? "" : "s"}`;

  renderJsPane();
  if (activeTab === "js") {
    // On a wide screen the JS can sit in a column of its own beside the editor (#87).
    const beside = document.createElement("button");
    beside.type = "button";
    beside.id = "js-beside";
    beside.className = "link";
    beside.append("Show beside the editor ", glyph("⇥"));
    beside.title = "Read the JavaScript next to the Bynk, with the result still in view";
    beside.addEventListener("click", () => setJsBeside(true));
    out.appendChild(beside);
    renderJs(out);
    return;
  }

  const reply = lastReply;
  if (!reply && sandboxFailed) {
    add("out-error", "✕ The code runner hasn't loaded, so programs can't run.");
    add("out-note", `It runs from ${new URL(SANDBOX_ORIGIN).host}: check that an extension, network filter or firewall isn't blocking it.`);
    const retry = document.createElement("button");
    retry.type = "button";
    retry.id = "sandbox-retry";
    retry.textContent = "Try again";
    retry.addEventListener("click", retrySandbox);
    out.appendChild(retry);
    return;
  }
  if (!reply) {
    add("out-empty", lastNote || "Press Run to see the result here.");
    return;
  }
  if (activeTab === "logs") {
    if (logs.length === 0) add("out-empty", "This run logged nothing.");
    for (const log of logs) {
      if (log.level === "error") add("out-error", `✕ ${log.message}`);
      else add("out-log", log.message);
    }
    return;
  }
  // Result tab.
  if (reply.argError) {
    add("out-error", "").append(glyph("✕"), " Can't call the handler: ", proseNode(reply.argError), ".");
    whyNote("Change the value under Arguments, then run again.");
    return;
  }
  if (reply.timedOut) {
    add("out-error", `✕ Execution exceeded ${RUN_TIMEOUT_MS} ms and was terminated.`);
    whyNote("Check for a loop that never returns.");
    if (logs.length > 0) add("out-note", `It logged ${logs.length} line${logs.length === 1 ? "" : "s"} first: see the Logs tab.`);
    return;
  }
  if (reply.noEntry) {
    const others = signature.kind === "none" ? signature.others : [];
    const seen = others.length > 0 ? ` Run does not call ${others.map((o) => `\`${o}\``).join(", ")}: rename the service you want to run to \`playground\`.` : "";
    whyNote(`Compiled. Run calls only \`service playground { on call() … }\`, and this program has none.${seen}`);
    return;
  }
  if (reply.error) {
    add("out-error", `✕ ${reply.error}`);
    // Fetch and Secrets compile but are withheld in the browser: their binding throws.
    if (WITHHELD.test(reply.error)) whyNote("This capability isn't available in the browser.");
  } else if (reply.value !== undefined) {
    add("out-value", `⇒ ${reply.value}`);
  } else {
    add("out-note", "Ran with no return value.");
  }
  if (logs.length > 0) add("out-note", `${logs.length} log line${logs.length === 1 ? "" : "s"}: see the Logs tab.`);
}

function showUnsupported(diags: Diagnostic[]): void {
  const lock = diags.find((d) => PLATFORM_LOCK.has(d.category));
  const banner = $("unsupported");
  if (lock) {
    banner.textContent = `Not runnable in-browser: ${lock.message} `;
    banner.appendChild(aboutButton("What runs here?"));
    banner.hidden = false;
  } else {
    banner.hidden = true;
  }
}

// --- Arguments (#82) ------------------------------------------------------------
// `service playground`'s `on call(…)` is the entry. When it takes arguments, a row above the
// results takes them, one field per parameter.
// Values are kept by parameter name, so they survive edits to the program, and a shared
// link carries them as `?args=`.
let argValues: Record<string, FieldValue> = decodeArgs(new URLSearchParams(location.search).get("args"));
let signature: EntrySignature = { kind: "none", others: [] };
// The parameter list the row was last built for, so typing in the editor doesn't rebuild
// it (and steal focus) unless the signature itself changed.
let argsBuiltFor = "";

function renderArgs(): void {
  signature = entrySignature(source());
  const form = $("args") as HTMLFormElement;
  if (signature.kind !== "params") {
    form.hidden = true;
    argsBuiltFor = "";
    return;
  }
  form.hidden = false;
  const key = JSON.stringify(signature.params);
  if (key === argsBuiltFor) return;
  argsBuiltFor = key;
  const fields = $("args-fields");
  fields.innerHTML = "";
  for (const p of signature.params) {
    const label = document.createElement("label");
    label.className = "arg";
    const name = document.createElement("span");
    name.className = "arg-name";
    name.append(p.name, ": ", Object.assign(document.createElement("code"), { textContent: p.type }));
    if (p.input === null) {
      const why = document.createElement("span");
      why.className = "arg-unsupported";
      why.textContent = "can't be entered here yet";
      label.append(name, why);
    } else if (p.input === "bool") {
      const box = Object.assign(document.createElement("input"), { type: "checkbox", checked: argValues[p.name] === true });
      box.addEventListener("change", () => (argValues[p.name] = box.checked));
      label.append(box, name);
      label.classList.add("arg-bool");
    } else {
      const input = Object.assign(document.createElement("input"), {
        type: "text",
        value: typeof argValues[p.name] === "string" ? (argValues[p.name] as string) : "",
        spellcheck: false,
        autocomplete: "off",
      });
      if (p.input === "int") input.inputMode = "numeric";
      if (p.input === "float") input.inputMode = "decimal";
      input.addEventListener("input", () => (argValues[p.name] = input.value));
      label.append(name, input);
    }
    fields.appendChild(label);
  }
}

let argsTimer: ReturnType<typeof setTimeout> | undefined;
function scheduleArgs(): void {
  clearTimeout(argsTimer);
  argsTimer = setTimeout(renderArgs, 150);
}

// The call to make, an error to show instead of running (a field that isn't a value of its
// type, or a type that can't be entered), or nothing: a handler with no arguments runs as it is.
function readCall(): { call?: RunCall; error?: string } {
  if (signature.kind !== "params") return {};
  const args: unknown[] = [];
  for (const p of signature.params) {
    const r = readArg(p, argValues[p.name]);
    if ("error" in r) return { error: r.error };
    args.push(r.value);
  }
  return {
    call: { args, checks: signature.params.map((p) => ({ name: p.name, refines: p.refines })) },
  };
}

// `?args=` for a link to this program, holding just the current handler's values.
function argsParam(): string | null {
  if (signature.kind !== "params") return null;
  const values: Record<string, FieldValue> = {};
  for (const p of signature.params) if (p.input !== null && argValues[p.name] !== undefined) values[p.name] = argValues[p.name];
  return Object.keys(values).length > 0 ? encodeArgs(values) : null;
}

// `remember`: the user asked for this run, so it is worth listing under Recent (not an
// automatic first run, an example or a tour starter).
async function compileAndRun(remember = false): Promise<TourOutcome> {
  const id = ++runSeq;
  if (remember) {
    // Asked for, however (the button, Ctrl/Cmd+Enter, Enter in an argument): on a phone the
    // result is what Run is for, so show it; and the restored note has said its piece.
    if (NARROW.matches) showView("result");
    hideRestoredNote();
  }
  renderArgs();
  setStatus("compiling…", "busy");
  lastReply = undefined;
  lastNote = "Compiling…";
  renderOutput();
  let result: CompileResult;
  try {
    result = JSON.parse(bynk_compile(source())) as CompileResult;
    result.diagnostics = relevant(result.diagnostics);
  } catch (e) {
    setStatus("compiler error", "error");
    renderDiagnostics([
      { path: null, line: 0, col: 0, from: 0, to: 0, severity: "error", category: "bynk.wasm", message: String(e) },
    ]);
    return { compiled: false };
  }
  renderDiagnostics(result.diagnostics);
  showUnsupported(result.diagnostics);
  setDiagSummary(result.diagnostics);
  lastFiles = result.ok ? result.files : [];

  if (!result.ok) {
    // Nothing ran, so the list may use the space the result would have had.
    $("results").classList.add("blocked");
    const n = result.diagnostics.filter((d) => d.severity === "error").length;
    lastNote = `Fix the ${n} error${n === 1 ? "" : "s"} above, then run again.`;
    renderOutput();
    selectTab("result");
    setRunStatus(`${n} error${n === 1 ? "" : "s"}`, "error");
    return { compiled: false };
  }
  if (!sandboxReady) {
    // Compiled, but there is nothing to run it in: not yet (#31), or no longer, because the
    // frame was taken over after the channel was handed out (#30) and only a reload helps.
    const lost = channelOffered;
    lastNote = lost
      ? "The code runner was replaced. Reload the page to run again."
      : "Compiled. The code runner is still loading: press Run again in a moment.";
    renderOutput();
    setStatus(lost ? "code runner lost" : sandboxFailed ? "code runner not loaded" : "code runner loading…", "error");
    return { compiled: true, error: "sandbox not ready" };
  }

  const { call, error: argError } = readCall();
  // A run nobody asked for (a link opened, an example loaded) waits for the arguments
  // rather than reporting fields the user hasn't had a chance to fill in. (A type that
  // can't be entered at all is still said at once: filling in won't help.)
  const fillable = signature.kind === "params" && signature.params.every((p) => p.input !== null);
  if (argError && !remember && fillable) {
    lastNote = "Fill in the arguments above, then press Run.";
    renderOutput();
    setRunStatus("needs arguments");
    return { compiled: true, error: argError };
  }
  if (argError) {
    lastReply = { kind: "bynk-result", id, logs: [], argError };
    renderOutput();
    selectTab("result");
    setRunStatus("check arguments", "error");
    return { compiled: true, error: argError };
  }
  if (remember && !EMBED) rememberRun(source());
  setStatus("running…", "busy");
  const reply = await new Promise<RunReply>((resolve) => {
    pending.set(id, resolve);
    sandboxPort!.postMessage({ kind: "bynk-run", id, files: result.files, timeoutMs: RUN_TIMEOUT_MS, call });
  });
  // A later Run has started since: its outcome is the one to show.
  if (id !== runSeq) return { compiled: true, superseded: true };
  lastReply = reply;
  renderOutput();
  dismissCoach();
  const failed = reply.error || reply.timedOut || reply.argError;
  setRunStatus(reply.argError ? "check arguments" : failed ? "run failed" : "ran", failed ? "error" : "ok");
  return {
    compiled: true,
    value: reply.value,
    error: reply.error ?? reply.argError ?? (reply.timedOut ? "timed out" : undefined),
  };
}

// The first-run coachmark, shown until the first Run.
function dismissCoach(): void {
  $("coach").hidden = true;
  try {
    localStorage.setItem("bynk-coach", "1");
  } catch {
    // storage unavailable: the hint just reappears next visit
  }
}

function showCoach(): void {
  if (EMBED) return;
  try {
    if (localStorage.getItem("bynk-coach")) return;
  } catch {
    // fall through and show it
  }
  $("coach").hidden = false;
}

// Run the opening program once both the sandbox and the compiler are ready, so the
// page greets a newcomer with output rather than an empty pane.
let autoRan = false;
function maybeFirstRun(): void {
  if (autoRan || !sandboxReady || !wasmReady) return;
  autoRan = true;
  void compileAndRun();
}

// The menu button (narrow screens): Examples, Tour and Theme live in its dropdown. On a
// wide screen the CSS shows them inline and hides the button, so this only toggles state.
function mountMenu(): void {
  const header = document.querySelector("header")!;
  const button = $("menu-btn");
  const menu = $("menu");
  const setOpen = (open: boolean): void => {
    header.toggleAttribute("data-menu-open", open);
    button.setAttribute("aria-expanded", String(open));
  };
  const isOpen = () => header.hasAttribute("data-menu-open");
  button.addEventListener("click", () => {
    setOpen(!isOpen());
    if (isOpen()) menu.querySelector<HTMLElement>("button")?.focus();
  });
  // Choosing an item closes the menu (the item's own handler has already run).
  menu.addEventListener("click", (e) => {
    if ((e.target as HTMLElement).closest("button, a")) setOpen(false);
  });
  document.addEventListener("click", (e) => {
    if (isOpen() && !(e.target as HTMLElement).closest("#menu, #menu-btn")) setOpen(false);
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && isOpen()) {
      setOpen(false);
      button.focus();
    }
  });
  // Growing past the breakpoint turns the dropdown back into the toolbar: leave no stale state.
  matchMedia("(max-width: 800px)").addEventListener("change", () => setOpen(false));
}

// Learn (wide screens): a dropdown of links to the Book, install and source. On a narrow
// screen the CSS hides the button and shows the links in the menu, so this only toggles state.
function mountLearn(): void {
  const learn = $("learn");
  const button = $("learn-btn");
  // Last in the list: the compiler release this build runs, linking to its notes (#79).
  if (BYNK_VERSION) {
    const link = $("bynk-version") as HTMLAnchorElement;
    link.href = `https://github.com/bynk-lang/bynk/releases/tag/${BYNK_VERSION}`;
    link.append("Bynk ", Object.assign(document.createElement("code"), { textContent: BYNK_VERSION }), " release notes ", glyph("↗"));
    link.hidden = false;
  }
  const setOpen = (open: boolean): void => {
    learn.toggleAttribute("data-open", open);
    button.setAttribute("aria-expanded", String(open));
  };
  const isOpen = () => learn.hasAttribute("data-open");
  button.addEventListener("click", () => {
    setOpen(!isOpen());
    if (isOpen()) $("learn-links").querySelector<HTMLElement>("a, button")?.focus();
  });
  // Following a link (it opens in a new tab), or opening What runs here, closes the dropdown behind it.
  $("learn-links").addEventListener("click", (e) => {
    if ((e.target as HTMLElement).closest("a, button")) setOpen(false);
  });
  document.addEventListener("click", (e) => {
    if (isOpen() && !(e.target as HTMLElement).closest("#learn")) setOpen(false);
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && isOpen()) {
      setOpen(false);
      button.focus();
    }
  });
  matchMedia("(max-width: 800px)").addEventListener("change", () => setOpen(false));
}

// What the playground can run (#81): a dialog any `[data-about]` button opens, and the
// limit messages carry such a button of their own.
function aboutButton(text: string): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "link";
  button.dataset.about = "";
  button.setAttribute("aria-haspopup", "dialog");
  button.textContent = text;
  return button;
}

function mountAbout(): void {
  mountSheet($("about-runs") as HTMLDialogElement, "[data-about]");
}

// A dialog that any button matching `selector` opens: What runs here (#81) and the
// standard library reference (#85). `onOpen` runs as it opens.
function mountSheet(dialog: HTMLDialogElement, selector: string, onOpen?: () => void): void {
  let opener: HTMLElement | null = null;
  document.addEventListener("click", (e) => {
    const button = (e.target as HTMLElement).closest<HTMLElement>(selector);
    if (!button || dialog.open) return;
    opener = button;
    onOpen?.();
    dialog.showModal();
  });
  // Opened from the Learn dropdown or the phone menu, the item has closed behind the
  // dialog, so focus would fall to the page: hand it to the button that showed the item.
  dialog.addEventListener("close", () => {
    if (opener && !opener.checkVisibility()) {
      $(matchMedia("(max-width: 800px)").matches ? "menu-btn" : "learn-btn").focus();
    }
    opener = null;
  });
}

// The standard library reference (#85): read from the compiler on first open (it needs
// the wasm), then searched as you type.
function mountReference(): void {
  const dialog = $("reference") as HTMLDialogElement;
  const search = $("reference-search") as HTMLInputElement;
  const list = $("reference-list");
  let groups: RefGroup[] | null = null;
  const render = (): void => {
    list.textContent = "";
    if (!groups) {
      list.append(Object.assign(document.createElement("p"), { className: "out-empty", textContent: "Loading the compiler…" }));
      return;
    }
    const found = searchReference(groups, search.value);
    if (found.length === 0) {
      list.append(Object.assign(document.createElement("p"), { className: "out-empty", textContent: "Nothing matches that search." }));
      return;
    }
    for (const section of ["Types", "Capabilities", "Modules"] as const) {
      const inSection = found.filter((g) => g.section === section);
      if (inSection.length === 0) continue;
      list.append(Object.assign(document.createElement("h3"), { className: "recent-title", textContent: section }));
      for (const g of inSection) {
        const box = document.createElement("section");
        box.className = "ref-group";
        const head = document.createElement("h4");
        head.append(Object.assign(document.createElement("code"), { textContent: g.owner }));
        if (g.about) head.append(" ", Object.assign(document.createElement("span"), { textContent: g.about.replace(/`/g, "") }));
        box.append(head);
        if (g.entries.length > 0) {
          const ul = document.createElement("ul");
          for (const e of g.entries) {
            // `Int.parse(s: String) -> …`; a module's functions are called by their own name.
            const text = section === "Modules" ? e.signature : `${g.owner}.${e.signature}`;
            const li = document.createElement("li");
            li.append(Object.assign(document.createElement("code"), { textContent: text }));
            ul.append(li);
          }
          box.append(ul);
        }
        list.append(box);
      }
    }
  };
  const load = (): void => {
    if (groups || !wasmReady) return;
    try {
      groups = harvestReference((src, offset) => (JSON.parse(bynk_complete(src, offset)) as { items: CompletionItem[] }).items);
    } catch {
      groups = [];
    }
  };
  mountSheet(dialog, "[data-reference]", () => {
    search.value = "";
    load();
    render();
    // The compiler may still be loading: fill in once it has.
    if (!groups) void wasmLoaded.then(() => {
      load();
      render();
    });
    queueMicrotask(() => search.focus());
  });
  search.addEventListener("input", render);
}

// The theme button is a toggle, "Dark theme", pressed while the theme is dark: its icon
// alone shows the theme it switches to, which a screen reader can't see.
function mountTheme(): void {
  const button = $("theme");
  const sync = () => button.setAttribute("aria-pressed", String(document.documentElement.dataset.theme !== "light"));
  sync();
  button.addEventListener("click", () => {
    const next = document.documentElement.dataset.theme === "light" ? "dark" : "light";
    document.documentElement.dataset.theme = next;
    sync();
    try {
      localStorage.setItem("bynk-theme", next);
    } catch {
      // not persisted
    }
  });
}

// Keyboard and display: the shortcuts (otherwise only in tooltips, which keyboard and touch
// users never see), and whether the code font draws arrows as ligatures.
function mountKeys(): void {
  if (IS_APPLE) {
    for (const k of document.querySelectorAll("#keys kbd[data-mod]")) k.textContent = "⌘";
    for (const k of document.querySelectorAll("#keys kbd[data-alt]")) k.textContent = "⌥";
  }
  const box = $("ligatures") as HTMLInputElement;
  box.checked = document.documentElement.dataset.ligatures === "on";
  box.addEventListener("change", () => {
    if (box.checked) document.documentElement.dataset.ligatures = "on";
    else delete document.documentElement.dataset.ligatures;
    try {
      localStorage.setItem("bynk-ligatures", box.checked ? "on" : "off");
    } catch {
      // not kept: the choice lasts this visit
    }
  });
  mountSheet($("keys") as HTMLDialogElement, "[data-keys]");
}

// --- Phone: Code or Result -------------------------------------------------------
// On a narrow screen one pane shows at a time (the CSS), so the editor has the height of
// the screen. Run shows the result; a problem's location button shows the code.
const NARROW = matchMedia("(max-width: 800px)");

function showView(which: "code" | "result"): void {
  document.querySelector("main")!.dataset.view = which;
  for (const b of document.querySelectorAll<HTMLElement>("#view-switch button")) {
    b.setAttribute("aria-pressed", String(b.dataset.view === which));
  }
}

function mountViewSwitch(): void {
  for (const b of document.querySelectorAll<HTMLElement>("#view-switch button")) {
    b.addEventListener("click", () => showView(b.dataset.view as "code" | "result"));
  }
}

// --- Share sheet -----------------------------------------------------------------
// The sheet offers a short `?s=<id>` link from the share service when it is up, and
// always the self-contained `#hash` link (no server, never expires).
interface ShareLinks {
  short?: string;
  hash: string;
}
let shareLinks: ShareLinks | null = null;

function setShareStatus(text: string, kind: "idle" | "ok" | "error" = "idle"): void {
  const el = $("share-status");
  el.textContent = text;
  el.dataset.kind = kind;
}

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

// Show `url` in the sheet, put it in the address bar, and copy it.
// The HTML to paste into a page: the same snippet, in the compact `?embed=1` view.
function embedCode(shareUrl: string): string {
  const u = new URL(shareUrl);
  u.searchParams.set("embed", "1");
  const src = u.toString().replace(/&/g, "&amp;");
  return `<iframe src="${src}" title="Bynk playground" width="100%" height="480" loading="lazy" style="border:1px solid #888;border-radius:8px"></iframe>`;
}

async function presentShareLink(url: string, kind: "short" | "hash"): Promise<void> {
  const input = $("share-url") as HTMLInputElement;
  input.value = url;
  window.history.replaceState(null, "", url);
  ($("share-copy") as HTMLButtonElement).disabled = false;
  $("share-note").textContent =
    kind === "short"
      ? "Short links expire after 30 days. The self-contained link never expires."
      : "Self-contained link: the whole program is in the URL, so it needs no server and never expires.";
  $("share-hash").hidden = !(kind === "short" && shareLinks?.hash);
  // What someone typed as an argument may not be meant for whoever gets the link.
  const args = new URL(url).searchParams.get("args");
  $("share-args").hidden = args === null;
  if (args !== null) {
    const names = Object.keys(decodeArgs(args));
    $("share-args-text").textContent = `This link includes what you typed under Arguments: ${names.join(", ")}.`;
  }
  ($("embed-code") as HTMLTextAreaElement).value = embedCode(url);
  // Clipboard access can be denied (insecure context, permissions): then leave the
  // link selected in the box so Ctrl/Cmd+C works.
  if (await copyText(url)) {
    setShareStatus("✓ Link copied", "ok");
  } else {
    setShareStatus("Copy the link from the box.");
    input.select();
  }
}

async function share(): Promise<void> {
  const src = source();
  const dialog = $("share-sheet") as HTMLDialogElement;
  shareLinks = null;
  ($("share-url") as HTMLInputElement).value = "";
  ($("share-copy") as HTMLButtonElement).disabled = true;
  $("share-note").textContent = "";
  $("share-hash").hidden = true;
  $("share-args").hidden = true;
  setShareStatus("Creating link…");
  dialog.showModal();

  const args = argsParam();
  const query = args ? `?args=${encodeURIComponent(args)}` : "";
  const hash = `${location.origin}${location.pathname}${query}#${await encodeSnippet(src)}`;
  let short: string | undefined;
  // Prefer a short link via the same-origin share service; the hash link is the
  // fallback, so the playground works without the service.
  try {
    const res = await fetch("/api/snippets", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ source: src }),
    });
    if (res.ok) {
      const { id } = (await res.json()) as { id: string };
      short = `${location.origin}${location.pathname}?s=${encodeURIComponent(id)}${args ? `&args=${encodeURIComponent(args)}` : ""}`;
    }
  } catch {
    // network/Worker error: use the hash link
  }
  shareLinks = { short, hash };
  hideSharedNote();
  await presentShareLink(short ?? hash, short ? "short" : "hash");
}

// A share link without the argument values.
function withoutArgs(url: string): string {
  const u = new URL(url);
  u.searchParams.delete("args");
  return u.toString();
}

function mountShareSheet(): void {
  const dialog = $("share-sheet") as HTMLDialogElement;
  $("share-copy").addEventListener("click", async () => {
    const input = $("share-url") as HTMLInputElement;
    setShareStatus((await copyText(input.value)) ? "✓ Link copied" : "Copy it from the box.", "ok");
    input.select();
  });
  $("embed-copy").addEventListener("click", async () => {
    const box = $("embed-code") as HTMLTextAreaElement;
    setShareStatus((await copyText(box.value)) ? "✓ Embed code copied" : "Copy the code from the box.", "ok");
    box.select();
  });
  $("share-args-drop").addEventListener("click", () => {
    if (!shareLinks) return;
    const { short, hash } = shareLinks;
    const url = ($("share-url") as HTMLInputElement).value;
    shareLinks = { short: short && withoutArgs(short), hash: withoutArgs(hash) };
    void presentShareLink(withoutArgs(url), url === short ? "short" : "hash");
    $("share-copy").focus();
  });
  $("share-hash").addEventListener("click", () => {
    if (shareLinks) void presentShareLink(shareLinks.hash, "hash");
  });
  dialog.addEventListener("click", (e) => {
    if (e.target === dialog) dialog.close();
  });
  dialog.addEventListener("close", () => $("share").focus());
}

// --- Shared snippets --------------------------------------------------------------
// A snippet opened from a link is the author's, and links never change. Fork drops
// the share URL so the editor is plainly the reader's own copy.
let openedShared = false;
let restoredDraft = false;
// Why a `?s=` link could not be opened, if it could not (#26): `missing` when the service
// has no such snippet (expired after 30 days, or never existed), `unreachable` when the
// service did not answer.
let linkProblem: "missing" | "unreachable" | null = null;
let draftTimer: number | undefined;

function hideSharedNote(): void {
  $("shared-note").hidden = true;
}

// Save the editor's contents shortly after the last keystroke. Skipped during the
// tour (its starters are not the learner's own work).
function scheduleDraftSave(): void {
  if (EMBED) return;
  window.clearTimeout(draftTimer);
  draftTimer = window.setTimeout(() => {
    if (tourIndex < 0) saveDraft(source());
  }, 400);
}

// It has said its piece once the visitor carries on: the first edit or run puts it away.
function hideRestoredNote(): void {
  $("restored-note").hidden = true;
}

// A first visit: no draft of their own, and not here for someone's shared snippet.
function mountIntroNote(): void {
  const note = $("intro-note");
  note.hidden = restoredDraft || openedShared || linkProblem !== null || !!EMBED;
  $("intro-dismiss").addEventListener("click", () => (note.hidden = true));
}

function mountRestoredNote(): void {
  const note = $("restored-note");
  if (restoredDraft) note.hidden = false;
  $("restored-dismiss").addEventListener("click", () => (note.hidden = true));
  $("start-fresh").addEventListener("click", () => {
    clearDraft();
    note.hidden = true;
    currentExampleId = EXAMPLES[0].id;
    loadSnippet(DEFAULT_SOURCE);
  });
}

// Say why a share link did not open, and what the editor shows instead. It takes the
// place of the "restored" bar, which would otherwise read as if the link had worked.
function mountLinkNote(): void {
  const note = $("link-note");
  $("link-dismiss").addEventListener("click", () => (note.hidden = true));
  if (!linkProblem) return;
  const text = $("link-note-text");
  const strong = document.createElement("strong");
  strong.textContent =
    linkProblem === "missing" ? "This share link has expired or doesn't exist." : "Couldn't open this share link.";
  const why =
    linkProblem === "missing"
      ? " Short links last 30 days; the self-contained link never expires."
      : " The share service didn't answer; reload to try again.";
  const instead = openedShared ? "" : restoredDraft ? " Showing your last snippet." : " Showing the starter program.";
  text.replaceChildren(strong, why + instead);
  note.hidden = false;
  $("restored-note").hidden = true;
}

function mountSharedNote(): void {
  if (openedShared && !EMBED) $("shared-note").hidden = false;
  $("shared-dismiss").addEventListener("click", hideSharedNote);
  $("fork").addEventListener("click", () => {
    window.history.replaceState(null, "", location.pathname);
    hideSharedNote();
    setStatus("forked: this is your copy", "ok");
    view.focus();
  });
}

// A shared link replaces the editor, and the first edit would then replace the saved
// draft: keep that draft under Recent first.
function keepStoredDraft(): void {
  if (EMBED) return;
  const draft = loadDraft();
  if (draft && draft.trim() !== "" && draft !== DEFAULT_SOURCE) rememberRun(draft);
}

// The initial program: a `?s=<id>` shared snippet (via the service), else a `#hash`
// snippet, else the default example.
async function loadInitialSource(): Promise<string> {
  const t = initialTourIndex();
  if (t >= 0) return TOUR[t].starter;
  const id = new URLSearchParams(location.search).get("s");
  if (id) {
    try {
      const res = await fetch(`/api/snippets/${encodeURIComponent(id)}`);
      if (res.ok) {
        openedShared = true;
        keepStoredDraft();
        return ((await res.json()) as { source: string }).source;
      }
      // 404: no such snippet. 400: not a valid id, so there never was one.
      linkProblem = res.status === 404 || res.status === 400 ? "missing" : "unreachable";
    } catch {
      linkProblem = "unreachable";
    }
    // A missing snippet will not come back, so drop the dead link; an unreachable
    // service may, so keep it for a reload. Either way, fall through to the hash / default.
    if (linkProblem === "missing") {
      const u = new URL(location.href);
      u.searchParams.delete("s");
      window.history.replaceState(null, "", u);
    }
  }
  const fromHash = await decodeSnippet(location.hash);
  if (fromHash !== null && fromHash !== undefined) {
    openedShared = true;
    keepStoredDraft();
    return fromHash;
  }
  // No link: pick up where the last visit left off.
  const draft = EMBED ? null : loadDraft();
  if (draft && draft.trim() !== "" && draft !== DEFAULT_SOURCE) {
    restoredDraft = true;
    currentExampleId = null;
    return draft;
  }
  return DEFAULT_SOURCE;
}

// What the app last put in the editor itself: an example, a Recent entry, a tour step, a
// shared snippet or the default program. Anything else there is the user's own work.
let pristine: string | null = null;

// Keep the user's own work under Recent before the editor is replaced, so loading an
// example, a Recent entry, Start fresh or the tour never loses a program that was never
// run (#23). The tour's own code is not kept: exiting the tour restores what was there.
function keepOutgoing(): void {
  if (EMBED || tourIndex >= 0) return;
  const src = source();
  if (src.trim() !== "" && src !== pristine) rememberRun(src);
}

// `own`: `src` is the user's work (a restored draft), not something the app supplied.
// `focus`: put the cursor in the editor (not when a tour step opens: see showTourStep).
function setEditorContent(src: string, own = false, focus = true): void {
  keepOutgoing();
  // An undo step of its own, never merged with typing just before or after it, so one
  // Undo after a replacement (a reset, #88) brings back exactly what was there.
  view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: src }, annotations: isolateHistory.of("full") });
  pristine = own ? null : src;
  updateReset();
  if (focus) view.focus();
}

// Reset to original (#88): shown while the editor holds an edited copy of what the app
// put there. Resetting keeps the edits under Recent (as any replacement does, #23) and is
// one transaction, so Undo brings them straight back. A shared snippet's link stays.
function updateReset(): void {
  $("reset").hidden = pristine === null || source() === pristine;
}

function resetToOriginal(): void {
  if (pristine === null) return;
  setEditorContent(pristine);
  void compileAndRun();
}

// Nothing has run for what the editor now holds.
function clearResult(): void {
  // A run still going is the old program's: its reply counts as superseded.
  runSeq++;
  lastReply = undefined;
  lastFiles = [];
  lastNote = "Press Run to see the result.";
  renderDiagnostics([]);
  renderOutput();
}

// The example last loaded from the gallery, shown as "Current" there.
let currentExampleId: string | null = EXAMPLES[0].id;

function loadSnippet(src: string): void {
  setEditorContent(src);
  // Loading a snippet drops any shared-snippet URL (?s= / #hash / ?args=) so a reshare
  // is clean. (`window.history`; the bare `history` is CodeMirror's editor history.)
  window.history.replaceState(null, "", location.pathname);
  argValues = {};
  argsBuiltFor = "";
  void compileAndRun();
}

function mountExamples(): void {
  mountGallery({
    currentId: () => currentExampleId,
    onPick: (ex: Example) => {
      exitTour();
      currentExampleId = ex.id;
      loadSnippet(ex.source);
    },
    recent: loadRecent,
    onPickRecent: (r) => {
      exitTour();
      currentExampleId = null;
      loadSnippet(r.src);
    },
    tourStep: (id) => {
      const i = TOUR.findIndex((s) => s.id === id);
      return i === -1 ? null : { title: TOUR[i].title, number: i + 1 };
    },
    onTour: (id) => showTourStep(TOUR.findIndex((s) => s.id === id)),
  });
}

// --- Guided tour -----------------------------------------------------------------
let tourIndex = -1;
let tourDone = false;

// The Tour button says how far along the learner is.
function tourStepsDone(): number {
  return loadTourDone().filter((id) => TOUR.some((s) => s.id === id)).length;
}

function updateTourButton(): void {
  const done = tourStepsDone();
  const button = $("tour-btn");
  if (done === TOUR.length) button.replaceChildren("Tour ", glyph("✓"));
  else button.textContent = done === 0 ? "Tour" : `Tour · ${done}/${TOUR.length}`;
  // "Tour · 3/9" and the tick, in words.
  if (done === 0) button.removeAttribute("aria-label");
  else button.setAttribute("aria-label", done === TOUR.length ? "Tour, finished" : `Tour, ${done} of ${TOUR.length} steps done`);
  $("tour-restart").hidden = done === 0;
}

// The end-of-tour card (#78), in the tour card's place, with focus on its heading.
function showTourEnd(): void {
  $("tour").hidden = true;
  $("tour-end").hidden = false;
  $("tour-end-title").focus();
}

function tourStep(): TourStep | undefined {
  return TOUR[tourIndex];
}

function setTourFeedback(text: string, kind: "ok" | "miss" | "idle" = "idle"): void {
  const el = $("tour-feedback");
  renderProse(el, text);
  el.dataset.kind = kind;
}

// `fresh` is false when the page opened on this step: the editor already holds the
// starter and the first-run path runs it once the compiler is ready.
// What the editor held before the tour, restored when it ends, and whether that was the
// user's own work.
let preTour: string | null = null;
let preTourOwn = false;

function showTourStep(i: number, fresh = true): void {
  const step = TOUR[i];
  if (tourIndex < 0 && fresh) {
    preTour = source();
    preTourOwn = preTour !== pristine;
  }
  tourIndex = i;
  tourDone = false;
  currentExampleId = null;
  $("tour-end").hidden = true;
  $("tour").hidden = false;
  dismissCoach();
  $("tour-btn").setAttribute("aria-pressed", "true");
  const doneBefore = loadTourDone().includes(step.id);
  $("tour-count").textContent = `Tour · step ${i + 1} of ${TOUR.length}`;
  $("tour-title").textContent = step.title;
  renderProse($("tour-prose"), step.prose);
  renderProse($("tour-task"), step.task);
  const example = EXAMPLES.find((e) => e.tour === step.id);
  $("tour-example-row").hidden = !example;
  if (example) $("tour-example").replaceChildren(`See a full example: ${example.title} `, glyph("›"));
  setTourFeedback(doneBefore ? "✓ You passed this step earlier." : "", doneBefore ? "ok" : "idle");
  tourDone = doneBefore;
  ($("tour-next") as HTMLButtonElement).disabled = !doneBefore;
  updateTourButton();
  $("tour-next").textContent = i === TOUR.length - 1 ? "Finish" : "Next";
  window.history.replaceState(null, "", `${location.pathname}?tour=${encodeURIComponent(step.id)}`);
  if (!fresh) return;
  setEditorContent(step.starter, false, false);
  // To the step's heading, so a screen reader reads the instructions before the code
  // (and focus isn't lost when Next, which had it, is disabled for the new step).
  $("tour-title").focus();
  void compileAndRun();
}

// Leave the tour and put back what the editor held before it (or, when the page opened
// on a tour step, the saved draft). `run`: run it too, as the editor did before the tour.
function exitTour(run = false): void {
  if (tourIndex < 0) return;
  // Opened on a tour step: the saved draft is what the editor would have held.
  const own = preTour === null || preTourOwn;
  const back = preTour ?? (EMBED ? null : loadDraft());
  preTour = null;
  // Restored while the tour is still on, so the tour's code is not kept under Recent.
  if (back !== null && back.trim() !== "") setEditorContent(back, own);
  tourIndex = -1;
  $("tour").hidden = true;
  $("tour-btn").setAttribute("aria-pressed", "false");
  window.history.replaceState(null, "", location.pathname);
  if (run && back !== null) void compileAndRun();
}

let checkSeq = 0;

async function checkTour(): Promise<void> {
  const step = tourStep();
  if (!step) return;
  const check = ++checkSeq;
  setTourFeedback("Checking…");
  const outcome = await compileAndRun();
  if (outcome.superseded) {
    // A plain Run replaced this check; a newer Check reports for itself.
    if (check === checkSeq) setTourFeedback("");
    return;
  }
  const miss = step.check(outcome);
  if (miss === null) {
    tourDone = true;
    markTourDone(step.id);
    updateTourButton();
    setTourFeedback("✓ Output matched. Well done.", "ok");
    ($("tour-next") as HTMLButtonElement).disabled = false;
  } else {
    setTourFeedback(outcome.compiled ? miss : `${miss} ${step.hint}`, "miss");
  }
}

function nextTour(): void {
  if (!tourDone) return;
  if (tourIndex === TOUR.length - 1) {
    exitTour();
    // The editor holds another program again, so the last step's result is not its own.
    clearResult();
    setStatus("tour complete", "ok");
    window.history.replaceState(null, "", location.pathname);
    // Where to go next, in the tour card's place; focus follows, as Finish has gone.
    showTourEnd();
    return;
  }
  showTourStep(tourIndex + 1);
}

function mountTour(): void {
  // A finished tour opens on its end card, which offers to start over, rather than at step 1.
  $("tour-btn").addEventListener("click", () => {
    if (tourIndex >= 0) exitTour(true);
    else if (!$("tour-end").hidden) $("tour-end").hidden = true;
    else if (tourStepsDone() === TOUR.length) showTourEnd();
    else showTourStep(nextIncomplete(TOUR.map((s) => s.id), loadTourDone()));
  });
  const restart = (): void => {
    resetTourDone();
    showTourStep(0);
  };
  $("tour-restart").addEventListener("click", restart);
  $("tour-end-restart").addEventListener("click", restart);
  $("tour-end-close").addEventListener("click", () => ($("tour-end").hidden = true));
  // The toolbar's Examples button opens the gallery, from the phone menu too.
  $("tour-end-examples").addEventListener("click", () => $("examples").click());
  updateTourButton();
  $("tour-exit").addEventListener("click", () => exitTour(true));
  $("tour-check").addEventListener("click", () => void checkTour());
  $("tour-next").addEventListener("click", nextTour);
  // The matching gallery example: leave the tour (its progress is kept) and load it.
  $("tour-example").addEventListener("click", () => {
    const step = tourStep();
    const example = step && EXAMPLES.find((e) => e.tour === step.id);
    if (!example) return;
    exitTour();
    currentExampleId = example.id;
    loadSnippet(example.source);
  });
  $("tour-solution").addEventListener("click", () => {
    const step = tourStep();
    if (step) setEditorContent(step.solution);
  });
}

// `?tour=<id>` opens the tour at that step.
function initialTourIndex(): number {
  if (EMBED) return -1;
  const id = new URLSearchParams(location.search).get("tour");
  return id ? TOUR.findIndex((s) => s.id === id) : -1;
}

function makeEditor(doc: string): void {
  view = new EditorView({
    parent: $("editor"),
    state: EditorState.create({
      doc,
      extensions: [
        lineNumbers(),
        EditorState.tabSize.of(TAB_SIZE),
        indentUnit.of("\t"),
        highlightActiveLine(),
        history(),
        // Without a name a screen reader says only "edit text, multi-line".
        EditorView.contentAttributes.of({ "aria-label": "main.bynk, Bynk source" }),
        keymap.of([
          { key: "Mod-Enter", run: () => (void compileAndRun(true), true) },
          { key: "Shift-Alt-f", run: () => (formatSource(), true) },
          // Ctrl/Cmd+Shift+M lists the problems, F8 goes to the next.
          ...lintKeymap,
          ...defaultKeymap,
          ...historyKeymap,
        ]),
        EditorView.updateListener.of((u) => {
          if (u.docChanged) {
            scheduleDraftSave();
            scheduleArgs();
            if (pristine !== null) updateReset();
            markEdited();
            if (u.transactions.some((t) => t.isUserEvent("input") || t.isUserEvent("delete"))) hideRestoredNote();
          }
        }),
        highlightCompartment.of(bynkHighlighting()),
        bynkLinter,
        lintGutter(),
        bynkHover,
        autocompletion({ override: [bynkCompletions] }),
        EditorView.theme({ "&": { height: "100%" }, ".cm-scroller": { overflow: "auto" } }, {}),
      ],
    }),
  });
}

// The frame no longer holds the runner the channel was handed to: stop using the channel,
// and end any run waiting on it rather than leave it hanging.
function loseSandbox(): void {
  sandboxPort?.close();
  sandboxPort = null;
  sandboxReady = false;
  for (const [id, resolve] of pending) {
    resolve({ kind: "bynk-result", id, logs: [], error: "The code runner was replaced. Reload the page to run again." });
  }
  pending.clear();
  setStatus("code runner lost", "error");
}

// The frame's load events, and how many there had been when the app last pointed it at
// the runner. The runner's own load comes after its "ready", so one more load than that is
// expected; any beyond it means something else navigated the frame (#30).
let sandboxLoads = 0;
let loadsBeforeSrc = 0;

// How long the code runner may take to say it is ready before the page says why nothing
// runs and offers to try again (#31).
const SANDBOX_LOAD_MS = 8000;
let sandboxTimer: number | undefined;

function watchSandboxLoad(): void {
  window.clearTimeout(sandboxTimer);
  sandboxTimer = window.setTimeout(() => {
    if (sandboxReady) return;
    sandboxFailed = true;
    setStatus("code runner not loaded", "error");
    renderOutput();
  }, SANDBOX_LOAD_MS);
}

// Reload the iframe in place: same element and window, so the message listener stands.
function retrySandbox(): void {
  sandboxFailed = false;
  setStatus("loading…", "busy");
  const iframe = $("sandbox") as HTMLIFrameElement;
  loadsBeforeSrc = sandboxLoads;
  iframe.src = iframe.src;
  lastNote = "Loading the code runner…";
  renderOutput();
  watchSandboxLoad();
}

function mountSandbox(): void {
  const iframe = document.createElement("iframe");
  iframe.id = "sandbox";
  // Distinct origin + opaque sandbox: even a sandbox escape lands on a bare origin.
  iframe.setAttribute("sandbox", "allow-scripts");
  // `/sandbox`, not `/sandbox.html`: the Workers assets redirect the `.html` form (#32).
  iframe.src = `${SANDBOX_ORIGIN}/sandbox`;
  iframe.hidden = true;
  document.body.appendChild(iframe);
  watchSandboxLoad();

  // A load beyond the runner's own, after the handshake, means the frame was navigated:
  // whatever is there now has no channel, so treat the runner as lost.
  iframe.addEventListener("load", () => {
    sandboxLoads++;
    if (sandboxPort && sandboxLoads > loadsBeforeSrc + 1) loseSandbox();
  });

  window.addEventListener("message", (e: MessageEvent) => {
    // The ready message comes from the opaque-origin iframe; identify it by window, not
    // origin. Only the first one is answered: one channel per page.
    if (e.source !== iframe.contentWindow || channelOffered) return;
    if ((e.data as { kind?: string })?.kind !== "bynk-sandbox-ready") return;
    channelOffered = true;
    const channel = new MessageChannel();
    sandboxPort = channel.port1;
    sandboxPort.onmessage = (m: MessageEvent) => {
      const data = m.data as { kind?: string; id?: number };
      if (data?.kind !== "bynk-result" || typeof data.id !== "number") return;
      const resolve = pending.get(data.id);
      if (resolve) {
        pending.delete(data.id);
        resolve(data as RunReply);
      }
    };
    // The opaque origin can't be named; the sandbox accepts the port only from the app origin.
    iframe.contentWindow!.postMessage({ kind: "bynk-connect" } satisfies SandboxConnect, "*", [channel.port2]);
    sandboxReady = true;
    sandboxFailed = false;
    window.clearTimeout(sandboxTimer);
    setStatus("ready", "ok");
    if (!lastReply) {
      lastNote = "";
      renderOutput();
    }
    maybeFirstRun();
  });
}

async function main(): Promise<void> {
  setStatus("loading…", "busy");
  mountSandbox();
  const initial = await loadInitialSource();
  makeEditor(initial);
  pristine = restoredDraft ? null : initial;
  updateReset();
  $("reset").addEventListener("click", resetToOriginal);
  mountExamples();
  mountTour();
  mountShareSheet();
  mountSharedNote();
  mountRestoredNote();
  mountIntroNote();
  mountLinkNote();
  if (EMBED && !INLINE) {
    // "Open in playground": the same snippet in the full page, in a new tab. An inline
    // embed's host page has its own.
    const u = new URL(location.href);
    u.searchParams.delete("embed");
    u.searchParams.delete("theme");
    const link = $("open-full") as HTMLAnchorElement;
    link.href = u.toString();
    link.hidden = false;
  }
  if (IS_APPLE) {
    $("run-key").textContent = "⌘↵";
    $("run").title = "Compile & run (⌘↵)";
  }
  $("format").title = `Format to the house style (${IS_APPLE ? "⌥⇧F" : "Shift+Alt+F"})`;
  $("format").addEventListener("click", formatSource);
  const shortcutsDialog = $("shortcuts-sheet") as HTMLDialogElement;
  const openShortcuts = (): void => {
    if (!shortcutsDialog.open) shortcutsDialog.showModal();
  };
  $("shortcuts-btn").addEventListener("click", openShortcuts);
  // Linux also binds Ctrl+Shift+Z to redo; read the platform the way IS_APPLE does.
  const isLinux = !IS_APPLE && [(navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData?.platform, navigator.platform]
    .some((p) => p && /linux/i.test(p));
  for (const kbd of shortcutsDialog.querySelectorAll<HTMLElement>("kbd[data-mac]")) {
    kbd.textContent = (isLinux ? kbd.dataset.linux : undefined) ?? (IS_APPLE ? kbd.dataset.mac : kbd.dataset.other) ?? kbd.textContent;
  }
  $("run").addEventListener("click", () => void compileAndRun(true));
  $("diag-summary").addEventListener("click", () => {
    const pos = firstProblem();
    if (pos !== null) jumpToPos(pos);
  });
  $("share").addEventListener("click", () => void share());
  $("coach-dismiss").addEventListener("click", dismissCoach);
  const tabs = [...document.querySelectorAll<HTMLElement>("[role=tab]")];
  for (const t of tabs) {
    t.addEventListener("click", () => selectTab(t.dataset.tab as Tab));
    t.addEventListener("keydown", (e) => {
      const i = tabs.indexOf(t);
      const target =
        e.key === "ArrowRight" ? tabs[(i + 1) % tabs.length]
        : e.key === "ArrowLeft" ? tabs[(i - 1 + tabs.length) % tabs.length]
        : e.key === "Home" ? tabs[0]
        : e.key === "End" ? tabs[tabs.length - 1]
        : null;
      if (!target) return;
      e.preventDefault();
      selectTab(target.dataset.tab as Tab);
      target.focus();
    });
  }
  selectTab("result");
  // Run from anywhere, not only inside the editor.
  document.addEventListener("keydown", (e) => {
    // Format from anywhere too (inside the editor the keymap above handles it).
    if (e.altKey && e.shiftKey && e.code === "KeyF" && !(e.target as HTMLElement).closest(".cm-editor")) {
      e.preventDefault();
      formatSource();
    }
    if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && !(e.target as HTMLElement).closest(".cm-editor")) {
      e.preventDefault();
      void compileAndRun(true);
    }
    // Open keyboard shortcuts with ? outside inputs and the editor.
    if (EMBED) return;
    const target = e.target as HTMLElement;
    if (
      e.key === "?" && !e.ctrlKey && !e.metaKey && !e.altKey && !e.defaultPrevented &&
      !target.closest(".cm-editor, input, textarea, select, [contenteditable='true'], dialog")
    ) {
      e.preventDefault();
      openShortcuts();
    }
  });
  mountTheme();
  mountKeys();
  mountViewSwitch();
  mountMenu();
  mountLearn();
  mountAbout();
  document.querySelector("main")!.toggleAttribute("data-js-beside", jsBeside);
  $("js-pane-close").addEventListener("click", () => setJsBeside(false));
  // Widened to three columns while the JS tab was open: the JS is beside now, so the tab
  // (hidden) gives way to the result. Narrowed: the tab is back, as it was.
  WIDE_ENOUGH.addEventListener("change", () => {
    if (jsBeside && WIDE_ENOUGH.matches && activeTab === "js") selectTab("result");
  });
  mountReference();
  // Enter in an argument field runs, like the Run button.
  $("args").addEventListener("submit", (e) => {
    e.preventDefault();
    void compileAndRun(true);
  });
  showCoach();
  renderOutput();
  const t0 = initialTourIndex();
  if (t0 >= 0) {
    showTourStep(t0, false);
  }
  // Load the wasm compiler. Resolve the module against the page URL (not
  // `import.meta.url`) so esbuild leaves the path alone and the `.wasm` is fetched
  // from the deploy root.
  await init(new URL(BYNK_WASM, location.href));
  wasmReady = true;
  wasmLoadedResolve();
  // The formatter lives in the same wasm, so Format waits for it like linting does.
  ($("format") as HTMLButtonElement).disabled = false;
  if (!sandboxReady) setStatus("compiler ready", "ok");
  // Lint the initial program now that the analyser is loaded.
  forceLinting(view);
  maybeFirstRun();

  // Upgrade highlighting to web-tree-sitter once its wasm loads; on failure the
  // stream highlighter stays (slice 5b).
  const ts = await bynkTreeSitterHighlighting();
  if (ts) view.dispatch({ effects: highlightCompartment.reconfigure(ts) });
}

void main();
