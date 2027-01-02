// End to end in a real browser. Lineage runs on one origin and the Tidepool Ferries demo
// on another. "On a model" runs go to the mock router, which is a rule-based simulation.
// Run with: npm run e2e
import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { serveAll } from "../../tools/serve.mjs";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const axe = readFileSync(require.resolve("axe-core/axe.min.js"), "utf8");

const LINEAGE = "http://localhost:18080/";
const PEER = "http://127.0.0.1:18081";
const ROUTER = "http://127.0.0.1:18090/v1";
const HOSTILE = "http://127.0.0.1:18082";
const KEY = "test-key-not-real";
let servers;
let browser;

/** A site whose published files try to inject markup and script. */
function hostileSite() {
  const evil = `<img src=x onerror="window.pwned=1"><script>window.pwned=1</script>`;
  const files = {
    "/agent-manifest.json": { spec: "nsai-agentic-web/0.3", name: evil, networks: [{ name: "bad", front_man: "front", hocon: "./bad.network.json", description: evil, "x-tested-models": [{ model: evil, holdout_pass_rate: 0.9 }, { model: 5 }, "x"] }] },
    "/bad.network.json": { llm_config: { model_name: "x/y" }, tools: [{ name: "front", function: { description: evil }, instructions: evil, tools: [] }] },
    "/bad.suite.json": { suite_version: 1, name: evil, target: { network: "bad" }, mode: "peer", cases: [{ id: "a", split: "train", input: evil, checks: [{ type: "contains", text: evil }] }] },
  };
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const body = files[new URL(req.url, "http://x").pathname];
      res.writeHead(body ? 200 : 404, { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" });
      res.end(JSON.stringify(body || {}));
    }).listen(18082, "127.0.0.1", () => resolve(server));
  });
}

describe("Lineage in a browser", { concurrency: 4 }, () => {
before(async () => {
  servers = [...await serveAll({ lineagePort: 18080, tidepoolPort: 18081, mockRouterPort: 18090 }), await hostileSite()];
  browser = await chromium.launch();
});
after(async () => {
  await browser?.close();
  for (const server of servers || []) server.close();
});

async function open({ key = false, path = "", ...options } = {}) {
  const context = await browser.newContext({ acceptDownloads: true, ...options });
  if (key) {
    await context.addInitScript(([router, secret]) => {
      sessionStorage.setItem("nsweb-byok-router", router);
      sessionStorage.setItem("nsweb-byok-model", "lineage-mock");
      sessionStorage.setItem("nsweb-byok-tab-key", secret);
    }, [ROUTER, KEY]);
  }
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  page.errors = [];
  page.requests = [];
  page.on("pageerror", (error) => page.errors.push(String(error)));
  page.on("request", (request) => page.requests.push(request));
  await page.goto(LINEAGE + path);
  await page.locator("#open-settings", { hasText: key ? "lineage-mock" : "Set up model" }).waitFor();
  await page.waitForFunction(() => globalThis.__nsweb?.engine);
  return page;
}

async function accessible(page, where) {
  // The page's own CSP blocks injected script tags, so evaluate the checker instead.
  await page.evaluate(axe);
  const found = await page.evaluate(() => globalThis.axe.run(document, { exclude: ["#agent-app"], runOnly: ["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"] }).then((r) => r.violations.map((v) => `${v.id}: ${v.nodes.slice(0, 3).map((n) => `${n.target} ${n.failureSummary?.split("\n")[1] || ""}`).join(" | ")}`)));
  assert.deepEqual(found, [], where);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `${where} scrolls sideways`);
}

const allow = (page) => page.getByRole("button", { name: /^Allow / }).click();

test("no request leaves before consent, and declining sends none", async () => {
  const page = await open();
  await page.fill("#target-url", `${PEER}/tidepool_ferries`);
  await page.click("text=Load network");
  await page.getByRole("button", { name: "Don't contact it" }).click();
  await page.getByRole("alert").getByText(/./).first().waitFor();
  assert.equal(page.requests.filter((r) => r.url().startsWith(PEER)).length, 0);
});

test("a practice run needs no key, contacts no model, and verifies", { timeout: 120_000 }, async () => {
  const page = await open();
  await accessible(page, "home");
  await page.click("#practice");
  await allow(page);
  await page.locator("#res-h").waitFor({ timeout: 90_000 });
  await page.getByText("This was a practice run.").waitFor();
  assert.match(await page.locator("#res-h").textContent(), /questions it never saw/);
  assert.ok(await page.locator(".node.rejected").count() >= 1);
  assert.equal(page.requests.filter((r) => r.method() !== "GET").length, 0, "nothing was posted anywhere");
  await page.locator(".node.rejected").first().click();
  await page.locator(".detail .checks .no").first().waitFor();
  await page.locator(".cases summary").first().click();
  await page.locator(".cases .answer").first().waitFor();
  await page.locator("#example .answer").nth(1).waitFor();
  await page.fill("#ask-input", "Can you book me a taxi from the harbour?");
  await page.getByRole("button", { name: "Ask both", exact: true }).click();
  await page.locator("#asked .answer").nth(1).waitFor();
  assert.match(await page.locator("#asked blockquote").nth(1).textContent(), /can't help with that/);
  await page.getByText("Simulated answers. Not scored.").waitFor();
  await accessible(page, "results");
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/results.png`, fullPage: true });

  await page.click("text=Check this record");
  await page.getByRole("heading", { name: "Every check passed" }).waitFor();
  await page.click("text=Compare with the live site");
  await page.getByText("The site still publishes that parent network").waitFor();
  await page.click("#again-practice");
  await page.getByText(/Your run:/).waitFor({ timeout: 60_000 });
  await accessible(page, "verify");
  assert.deepEqual(page.errors, []);
});

test("a run on the visitor's model: gate, record, downloads, no key anywhere", { timeout: 120_000 }, async () => {
  const page = await open({ key: true });
  await page.fill("#target-url", `${PEER}/tidepool_ferries`);
  await page.click("text=Load network");
  await allow(page);
  await page.getByText(/12 training tests and 12 held out/).waitFor();
  await page.click("text=Quick");
  await page.click("#evolve");
  await page.locator("#stop").waitFor();
  await page.locator("#res-h").waitFor({ timeout: 90_000 });
  await page.click("text=Run log");
  assert.match(await page.locator(".log").first().textContent(), /rejected before running/);
  assert.equal(await page.getByText("This was a practice run.").count(), 0);
  const names = [];
  for (const button of await page.locator(".files button", { hasText: "Download" }).all()) {
    const [download] = await Promise.all([page.waitForEvent("download"), button.click()]);
    names.push(download.suggestedFilename());
    assert.ok(!readFileSync(await download.path(), "utf8").includes(KEY));
  }
  assert.deepEqual(names, ["network", "lineage", "suite", "bundle"].map((k) => `tidepool_ferries.${k}.json`));
  assert.ok(!(await page.evaluate(() => JSON.stringify(localStorage))).includes(KEY));
  assert.ok(page.requests.every((r) => !r.url().includes(KEY)));
  assert.ok(page.requests.filter((r) => r.headers().authorization).every((r) => r.url().startsWith(ROUTER)), "the key goes only to the router");

  // A reload keeps the network and the past run, and asks nothing again.
  await page.reload();
  await page.getByRole("heading", { name: "tidepool_ferries" }).waitFor();
  await page.getByRole("heading", { name: "Past runs" }).waitFor();
  assert.deepEqual(page.errors, []);
});

test("testing without evolving shows the score", async () => {
  const page = await open({ key: true });
  await page.fill("#target-url", `${PEER}/tidepool_ferries`);
  await page.click("text=Load network");
  await allow(page);
  await page.click("#baseline");
  await page.getByRole("heading", { name: /^\d+ of 12 training tests passed$/ }).waitFor();
  await accessible(page, "score");
  // The score outlives a reload, and the comparison does not pay for it twice.
  await page.reload();
  await page.getByRole("heading", { name: /^\d+ of 12 training tests passed$/ }).waitFor();
  await page.waitForFunction(() => document.querySelector("#models")?.value);
  await page.fill("#models", "lineage-mock, other-mock, missing-model");
  const before = page.requests.filter((r) => r.method() === "POST").length;
  await page.click("#compare");
  await page.getByRole("row", { name: /missing-model.*does not know this model/ }).waitFor();
  const named = page.requests.filter((r) => r.method() === "POST").slice(before).map((r) => JSON.parse(r.postData()).model);
  assert.ok(named.includes("other-mock") && !named.includes("lineage-mock"));
  assert.equal(await page.locator(".scores").first().locator("tbody tr").count(), 3);
  await accessible(page, "models");
  await page.setViewportSize({ width: 360, height: 740 });
  await accessible(page, "models on a phone");
  if (process.env.SHOTS) await page.locator("#part-models").screenshot({ path: `${process.env.SHOTS}/phone.png` });
  await page.setViewportSize({ width: 1280, height: 720 });
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/models.png`, fullPage: true });
  assert.deepEqual(page.errors, []);
});

test("stop ends a run at once", async () => {
  const page = await open();
  await page.click("#practice");
  await allow(page);
  await page.locator("#stop").click();
  await page.locator("#run-practice").waitFor({ timeout: 10_000 });
  assert.equal(await page.locator(".runbar").isVisible(), false);
});

test("tests can be added, and a bad one is refused with a reason", async () => {
  const page = await open();
  await page.fill("#target-url", `${PEER}/tidepool_ferries`);
  await page.click("text=Load network");
  await allow(page);
  await page.click("text=Use the harder tests");
  await page.getByText(/13 training tests and 13 held out/).waitFor();
  assert.equal(await page.locator("#run-practice").count(), 0, "the simulation cannot answer these");
  await page.click("text=Use the house-rule tests");
  await page.getByText(/11 training tests and 16 held out/).waitFor();
  await page.click("text=Use the basic tests");
  await page.getByText(/12 training tests and 12 held out/).waitFor();
  await page.click("text=Add a test");
  await page.fill("#new-input", "Is there a cafe on board?");
  await page.selectOption("#new-kind", "refuses");
  await page.getByRole("button", { name: "Add test", exact: true }).click();
  await page.getByText(/12 training tests and 13 held out/).waitFor();
  await page.click("text=Add a test");
  await page.selectOption("#new-kind", "calls_action");
  await page.fill("#new-value", "no_such_action");
  await page.getByRole("button", { name: "Add test", exact: true }).click();
  await page.getByText(/no stub action "no_such_action"/).waitFor();
});

test("a hostile site's text stays text", async () => {
  const page = await open();
  await page.fill("#target-url", `${HOSTILE}/bad`);
  await page.click("text=Load network");
  await allow(page);
  await page.getByRole("heading", { name: "bad", exact: true }).waitFor();
  assert.match(await page.locator("#claims").textContent(), /^Its publisher says it was tested on <img.*90% of held-out tests/);
  await page.locator(".cases summary").first().click();
  assert.equal(await page.evaluate(() => window.pwned), undefined);
  assert.equal(await page.locator("#lab img, #lab script").count(), 0);
});

test("a link can fill in a network but not load it", async () => {
  const page = await open({ path: `?target=${encodeURIComponent(`${PEER}/tidepool_ferries`)}` });
  assert.equal(await page.inputValue("#target-url"), `${PEER}/tidepool_ferries`);
  assert.equal(page.requests.filter((r) => r.url().startsWith(PEER)).length, 0);
});

test("views, the example record and the drawer work on a small dark screen", async () => {
  const page = await open({ viewport: { width: 360, height: 740 }, colorScheme: "dark" });
  await accessible(page, "mobile home");
  await page.click("nav >> text=Verify");
  await page.click("#try-example");
  await page.getByRole("heading", { name: "Every check passed" }).waitFor();
  await accessible(page, "mobile verify");
  await page.click("nav >> text=How it works");
  await accessible(page, "mobile how");
  await page.goBack();
  await page.locator("#view-verify").waitFor();
  await page.click("#open-settings");
  assert.equal(await page.evaluate(() => document.activeElement.id), "ns-key");
  await page.keyboard.press("Escape");
  assert.equal(await page.evaluate(() => document.activeElement.id), "open-settings");
  assert.deepEqual(page.errors, []);
});
});
