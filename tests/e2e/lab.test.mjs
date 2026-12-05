// End to end: Lineage on one origin loads the Tidepool Ferries network from another,
// after consent, then measures, evolves (through the mock router, which is not a model)
// and exports. Run with: npm run e2e
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { serveAll } from "../../tools/serve.mjs";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright");

const LINEAGE = "http://localhost:18080/";
const TIDEPOOL = "http://127.0.0.1:18081/tidepool_ferries";
const ROUTER = "http://127.0.0.1:18090/v1";

test("lab loads a cross-origin network, evolves it under the gate and exports", { timeout: 240_000 }, async (t) => {
  const servers = await serveAll({ lineagePort: 18080, tidepoolPort: 18081, mockRouterPort: 18090 });
  const browser = await chromium.launch();
  t.after(async () => {
    await browser.close();
    for (const server of servers) server.close();
  });
  const context = await browser.newContext({ acceptDownloads: true });
  // Apply a model setup in this tab, as the AI model settings panel would.
  await context.addInitScript(([router]) => {
    sessionStorage.setItem("nsweb-byok-router", router);
    sessionStorage.setItem("nsweb-byok-model", "lineage-mock");
    sessionStorage.setItem("nsweb-byok-tab-key", "test-key-not-real");
  }, [ROUTER]);
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  const requests = [];
  page.on("request", (request) => requests.push(request.url()));

  await page.goto(LINEAGE);
  await page.getByText("Model: ").waitFor({ timeout: 20_000 });

  // Nothing is fetched from Tidepool before consent.
  await page.fill("#target-url", TIDEPOOL);
  await page.click("text=Load network");
  await page.getByRole("button", { name: /Allow 127\.0\.0\.1:18081/ }).waitFor();
  assert.equal(requests.filter((u) => u.startsWith("http://127.0.0.1:18081")).length, 0, "no request before consent");
  await page.getByRole("button", { name: /Allow 127\.0\.0\.1:18081/ }).click();

  await page.getByText("tidepool_assistant").first().waitFor();
  await page.getByText(/10 train and 4 held-out cases/).waitFor();

  await page.click("text=Measure baseline");
  await page.getByText(/tokens used in/).waitFor();
  await page.waitForFunction(() => !document.querySelector("#step-3")?.closest("section")?.querySelector("button.primary")?.disabled, null, { timeout: 60_000 });

  await page.selectOption("#generations", "2");
  await page.selectOption("#offspring", "3");
  await page.click("button:has-text('Evolve')");
  await page.getByText(/Capability gate: passed/).waitFor({ timeout: 180_000 });

  // The gate rejected the mock's attempt to add an outside helper.
  const log = await page.locator(".log").textContent();
  assert.match(log, /rejected before running/);
  assert.match(log, /helper\.example/);
  assert.equal(await page.locator(".chart .node.rejected").count() > 0, true);

  // The descendant now declines the taxi request; the held-out season-pass case improves too.
  await page.getByText(/Held-out tests: 0% → 25%/).waitFor();

  const downloads = [];
  page.on("download", (download) => downloads.push(download.suggestedFilename()));
  await page.click("text=Download network, record and suite");
  await page.waitForTimeout(1500);
  assert.deepEqual(downloads.sort(), ["tidepool_ferries.lineage.json", "tidepool_ferries.network.json", "tidepool_ferries.suite.json"].sort());

  // The key never appears in the record.
  const record = await page.locator("pre.json").textContent();
  assert.doesNotMatch(record, /test-key-not-real/);
  assert.deepEqual(errors, []);
});
