// The two real Workers, not the stand-in dev server the other browser tests use: the app
// Worker (assets, /api/* forwarded over the SHARE binding, SHARE_LIMIT rate limit) and the
// sandbox Worker (execution document only, everything else redirected to the app), run
// under `wrangler dev` from the repo's own wrangler.*.jsonc. These are the behaviours a
// deploy ships and the unit tests can only fake. Needs Chrome and network access for
// `npx wrangler@<WRANGLER_VERSION>` (the same pin ci.yml deploys with).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { findChrome, launchBrowser, startWorkers } from "./harness.mjs";

const chrome = findChrome();
if (!chrome && process.env.REQUIRE_CHROME) throw new Error("REQUIRE_CHROME is set but no Chrome/Chromium was found");
const skip = chrome ? false : "no Chrome/Chromium found (set CHROME=/path/to/chrome)";

let workers, browser, page;

before(async () => {
  if (skip) return;
  workers = await startWorkers();
  browser = await launchBrowser(chrome);
  page = browser.page;
  await page.setViewport(1512, 860);
});

after(async () => {
  try {
    await browser?.close();
  } finally {
    await workers?.stop();
  }
});

const settled = () =>
  page.waitFor(`/^(ran|run failed|\\d+ errors?)$/.test(document.getElementById("status").textContent)`, "a finished run");

test("the page runs a snippet through the sandbox Worker", { skip, timeout: 120000 }, async () => {
  await page.goto(workers.appOrigin);
  await page.eval("localStorage.clear()");
  await page.goto(workers.appOrigin);
  await settled();
  assert.equal(await page.text("#status"), "ran");
  assert.match(await page.text("#output"), /⇒ Hello from Bynk!/);
  assert.equal(await page.eval(`document.getElementById("sandbox").src`), `${workers.sandboxOrigin}/sandbox`);
});

test("the sandbox origin serves only the execution document and sends the rest to the app", { skip }, async () => {
  for (const path of ["/", "/index.html", "/app.js", "/?s=abc123"]) {
    const res = await fetch(workers.sandboxOrigin + path, { redirect: "manual" });
    assert.equal(res.status, 302, path);
    assert.equal(res.headers.get("location"), workers.appOrigin + path, path);
  }
  // Served from the sandbox origin itself: a redirect to the app (which also has these
  // files) must not pass for a 200.
  for (const path of ["/sandbox", "/sandbox.js"]) {
    const res = await fetch(workers.sandboxOrigin + path, { redirect: "manual" });
    assert.equal(res.status, 200, `${path} is served here, not redirected`);
  }
  const html = await fetch(workers.sandboxOrigin + "/sandbox.html", { redirect: "manual" });
  assert.equal(html.status, 307, "the platform's clean-URL redirect, not ours");
  // The platform may send the location relative or absolute: both mean this same origin.
  assert.equal(new URL(html.headers.get("location"), workers.sandboxOrigin).href, `${workers.sandboxOrigin}/sandbox`);
});

test("content-hashed files are cached for a year; the page is always revalidated", { skip }, async () => {
  const html = await (await fetch(workers.appOrigin + "/")).text();
  const files = [...html.matchAll(/"\.\/(static\/[^"]+)"/g)].map((m) => m[1]);
  assert.ok(files.some((f) => /^static\/app-\w+\.js$/.test(f)), `the page loads a hashed app bundle: ${files}`);
  for (const f of files) {
    const res = await fetch(`${workers.appOrigin}/${f}`);
    assert.equal(res.status, 200, f);
    assert.match(res.headers.get("cache-control") ?? "", /max-age=31536000.*immutable/, f);
  }
  const page = await fetch(workers.appOrigin + "/");
  assert.doesNotMatch(page.headers.get("cache-control") ?? "", /immutable/, "the HTML is never cached for good");
  assert.equal((await fetch(workers.appOrigin + "/_headers")).status, 404, "the headers file itself is not served");
});

test("the app origin refuses the sandbox's files, so untrusted code never runs there", { skip }, async () => {
  for (const path of ["/sandbox", "/sandbox.html", "/sandbox.js", "/sandbox.js.map"]) {
    const res = await fetch(workers.appOrigin + path, { redirect: "manual" });
    assert.equal(res.status, 404, path);
  }
});

test("the execution document runs programs under its no-network policy", { skip }, async () => {
  const res = await fetch(workers.sandboxOrigin + "/sandbox");
  assert.match(res.headers.get("content-security-policy") ?? "", /connect-src 'none'/);
  // The first test ran a program through this same document, so the policy lets it run.
});


test("the page carries its own policy, and the sandbox's document only the sandbox's", { skip }, async () => {
  const page = await fetch(workers.appOrigin + "/");
  const csp = page.headers.get("content-security-policy") ?? "";
  assert.match(csp, /default-src 'self'/);
  assert.match(csp, new RegExp(`frame-src ${workers.sandboxOrigin}`));
  assert.equal(page.headers.get("x-content-type-options"), "nosniff");
  // A second policy on the execution document would narrow its own (no blob: modules).
  const doc = await fetch(workers.sandboxOrigin + "/sandbox");
  const docCsp = doc.headers.get("content-security-policy") ?? "";
  assert.match(docCsp, /connect-src 'none'/);
  assert.doesNotMatch(docCsp, /frame-src/, "the app's policy is not applied to the sandbox's document");
});

test("Share makes a short link through the app Worker and the SHARE binding", { skip }, async () => {
  await page.goto(workers.appOrigin);
  await settled();
  await page.type("// via the worker\n");
  await page.click("#share");
  await page.waitFor(`document.getElementById("share-url").value.includes("?s=")`, "a short link");
  assert.match(await page.text("#share-note"), /expire after 30 days/);
  const link = await page.eval(`document.getElementById("share-url").value`);
  await page.eval(`document.getElementById("share-sheet").close()`);
  await page.goto(link);
  await settled();
  assert.ok((await page.editor()).includes("// via the worker"));
  assert.equal(await page.visible("#shared-note"), true);
});

test("snippet creation is rate limited by the SHARE_LIMIT binding; reads are not", { skip }, async () => {
  await page.goto(workers.appOrigin);
  await settled();
  const statuses = await page.eval(`(async () => {
    const out = [];
    let retry = null;
    // 10 creates a minute, counted by the clock's minute. A run that crosses into the next minute
    // gets a fresh allowance, so it takes up to 21 creates to be sure of a refusal.
    for (let i = 0; i < 21 && retry === null; i++) {
      const r = await fetch("/api/snippets", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ source: "context rl.t" + i + "\\n" }) });
      out.push(r.status);
      if (r.status === 429) retry = r.headers.get("retry-after");
    }
    const read = await fetch("/api/snippets/does-not-exist");
    return { out, read: read.status, retry };
  })()`);
  assert.ok(statuses.out.includes(429), `expected a 429 within 21 creates, got ${statuses.out}`);
  assert.ok(statuses.out.indexOf(429) > 0, "the first create must succeed");
  assert.equal(statuses.out[0], 201);
  assert.equal(statuses.read, 404, "reads still reach the share service once creates are limited");
  assert.equal(statuses.retry, "60");
});
