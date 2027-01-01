// The lab end to end in Node, on the practice simulation and on failing providers.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Lab } from "../../site/lab/lab.js";
import { verifyRecord } from "../../site/lab/record.js";
import { checkCapabilities } from "../../site/lab/gate.js";
import { main } from "../../kit/lineage.mjs";

const file = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
const json = (path) => JSON.parse(file(path));
const BASE = "https://ferries.example";
const FILES = { "/agent-manifest.json": "peer/tidepool/agent-manifest.json", "/tidepool_ferries.network.json": "peer/tidepool/tidepool_ferries.network.json", "/tidepool_ferries.suite.json": "peer/tidepool/tidepool_ferries.suite.json" };

function store() {
  const map = new Map();
  return { getItem: (k) => map.get(k) ?? null, setItem: (k, v) => map.set(k, v), removeItem: (k) => map.delete(k), map };
}

function makeLab(options = {}) {
  const requests = [];
  const fetchImpl = async (url) => {
    requests.push(String(url));
    const path = FILES[new URL(url).pathname];
    return path ? new Response(file(path), { headers: { "Content-Type": "application/json" } }) : new Response("no", { status: 404 });
  };
  const lab = new Lab({ lineageConfig: json("site/lineage.network.json"), fetchImpl, consent: async () => "allow", storage: store(), archive: store(), practiceDelayMs: 0, ...options });
  lab.requests = requests;
  return lab;
}

test("declining consent sends nothing", async () => {
  const lab = makeLab({ consent: async () => "decline" });
  assert.equal((await lab.loadTarget(`${BASE}/tidepool_ferries`)).ok, false);
  assert.deepEqual(lab.requests, []);
});

test("a practice run improves the network, is labelled, and checks out", async () => {
  const lab = makeLab();
  await lab.loadTarget(`${BASE}/tidepool_ferries`);
  const done = await lab.evolve({ practice: true });
  assert.equal(done.simulated, true);
  const { record } = lab.state;
  assert.equal(record.simulated, true);
  assert.match(record.model, /not an AI model/);
  assert.ok(record.results.child.holdout.pass_rate > record.results.parent.holdout.pass_rate);
  assert.ok(record.evolution.candidates_rejected >= 2);
  assert.equal(lab.testedModelSnippet(), null, "a simulation is not a tested model");
  const bundle = lab.bundle();
  assert.equal((await lab.verify(bundle, { fetchParent: true })).complete, true);
  assert.equal(lab.history().length, 1);
  assert.equal((await lab.exportFiles()).length, 4);
  // The bundle holds an answer for every scored run, and says why each failure failed.
  const runs = record.per_case.reduce((n, c) => n + c.parent.runs + c.child.runs, 0);
  assert.equal(bundle.answers.length, runs);
  assert.ok(bundle.answers.every((a) => a.pass === (a.failed_checks.length === 0)));

  // The gate holds against the published network, not only the previous generation.
  assert.equal(checkCapabilities(bundle.parent, bundle.child, "tidepool_ferries").ok, true);

  // Any change to a claim that code can check is caught.
  const tamper = async (fn) => { const copy = structuredClone(bundle); fn(copy); return (await verifyRecord(copy.record, copy)).ok; };
  assert.equal(await tamper(() => {}), true);
  assert.equal(await tamper((b) => { b.child.tools[0].instructions += " "; }), false);
  assert.equal(await tamper((b) => { b.record.operators[0].edits[0].text = "Something else."; }), false);
  assert.equal(await tamper((b) => { b.suite.cases[0].input += "?"; }), false);
  assert.equal(await tamper((b) => { b.record.operators.pop(); }), false);

  const again = await lab.remeasure(bundle, { practice: true });
  assert.equal(again.comparison.verdict, "better");
  assert.equal(lab.state.busy, false);
});

test("estimates ignore the simulation's token counts", async () => {
  const lab = makeLab();
  await lab.loadTarget(`${BASE}/tidepool_ferries`);
  const before = lab.estimate("evolve").tokens;
  await lab.measureBaseline({ practice: true });
  assert.equal(lab.estimate("evolve").tokens, before);
});

test("a refused key stops the run, says so, and scores nothing", async () => {
  const lab = makeLab({ modelSource: () => ({ ready: true, modelName: "m", routerHost: "r", secrets: [], client: { chat: async () => { throw new Error("LLM HTTP 401: no"); } } }) });
  await lab.loadTarget(`${BASE}/tidepool_ferries`);
  await assert.rejects(lab.evolve(), /refused your key/);
  assert.equal(lab.state.record, null);
  assert.equal(lab.state.busy, false);
});

test("stop ends a run and leaves the lab usable", async () => {
  const lab = makeLab({ practiceDelayMs: 5 });
  await lab.loadTarget(`${BASE}/tidepool_ferries`);
  const run = lab.evolve({ practice: true }).catch(() => {});
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(lab.stop().ok, true);
  await run;
  assert.equal(lab.state.busy, false);
  assert.equal(lab.stop().ok, false);
});

test("a reload brings the network back without asking again, and keeps no key", async () => {
  const storage = store();
  const secret = "sk-not-real-0000";
  const first = makeLab({ storage, modelSource: () => ({ ready: true, modelName: "m", routerHost: "r", secrets: [secret], client: null }) });
  await first.loadTarget(`${BASE}/tidepool_ferries`);
  first.setPreset("quick");
  let asked = 0;
  const second = makeLab({ storage, consent: async () => { asked += 1; return "allow"; } });
  assert.equal(await second.restore(), true);
  assert.equal(asked, 0);
  assert.equal(second.state.preset, "quick");
  assert.ok(![...storage.map.values()].join().includes(secret));
});

test("the command line verifies, gates and scores", async () => {
  const parent = new URL("../../peer/tidepool/tidepool_ferries.network.json", import.meta.url).pathname;
  const suite = new URL("../../suites/tidepool.suite.json", import.meta.url).pathname;
  const example = new URL("../../site/examples/tidepool-practice.bundle.json", import.meta.url).pathname;
  assert.equal((await main(["verify", example])).code, 0);
  assert.equal((await main(["gate", parent, parent])).code, 0);
  assert.equal((await main(["gate", parent, new URL("../../site/lineage.network.json", import.meta.url).pathname])).code, 1);
  assert.equal((await main(["test", parent, suite, "--practice", "--min-pass", "0.9"])).code, 1);
  assert.equal((await main(["test", parent, suite])).code, 2, "no model named");
  assert.equal((await main(["nonsense"])).code, 2);
});

test("the published example and suite follow the published schemas", () => {
  const { record } = json("site/examples/tidepool-practice.bundle.json");
  const schema = json("site/schemas/lineage.schema.json");
  for (const key of schema.required) assert.ok(key in record, key);
  for (const key of Object.keys(record)) assert.ok(key in schema.properties, `undocumented record field ${key}`);
  const suite = json("suites/tidepool.suite.json");
  const known = json("site/schemas/suite.schema.json");
  for (const key of Object.keys(suite)) assert.ok(key in known.properties, `undocumented suite field ${key}`);
});
