// The lab end to end in Node, on the practice simulation and on failing providers.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { publisherClaims } from "../../site/lab/loader.js";
import { PracticeModel } from "../../site/lab/practice.js";
import { Lab } from "../../site/lab/lab.js";
import { declareTested, verifyRecord } from "../../site/lab/record.js";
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

/** The simulation standing in for a provider that knows some models and not others. */
function provider({ refuse = false } = {}) {
  const sim = new PracticeModel({ seed: 1 });
  const asked = [];
  const client = { chat: async (request) => {
    asked.push(request.model);
    if (refuse) throw new Error("LLM HTTP 401: no");
    if (request.model === "missing") throw new Error("LLM HTTP 404: no such model");
    return sim.chat(request);
  } };
  return { asked, modelSource: () => ({ ready: true, modelName: "first", routerHost: "router.example", secrets: ["sk-not-real-0000"], client }) };
}

test("models are compared on the same tests, and a score already paid for is reused", async () => {
  const { asked, modelSource } = provider();
  const lab = makeLab({ modelSource });
  await lab.loadTarget(`${BASE}/tidepool_ferries`);
  await lab.measureBaseline();
  asked.length = 0;
  const { split, models } = await lab.compareModels(["first", "second", " second ", "missing"]);
  assert.equal(split, "train");
  assert.deepEqual(models.map((m) => m.model), ["first", "second", "missing"]);
  assert.ok(!asked.includes("first"));
  assert.match(models[2].error, /does not know this model/);
  assert.equal(lab.state.error, null, "one unknown model does not fail the comparison");
  assert.equal(lab.state.phase, "measured");
  assert.deepEqual(lab.scores().map((s) => s.model), ["second", "first"]);
  await assert.rejects(lab.compareModels([" "]), /at least one/);
  await assert.rejects(lab.compareModels("abcdefg".split("")), /at most 6/);
});

test("after a run, other models take the held-out tests with both networks", async () => {
  const { asked, modelSource } = provider();
  const lab = makeLab({ modelSource });
  await lab.loadTarget(`${BASE}/tidepool_ferries`);
  await lab.evolve();
  asked.length = 0;
  const { record, result } = lab.state;
  const { split, models } = await lab.compareModels(["first", "second"]);
  assert.equal(split, "holdout");
  assert.ok(!asked.includes("first") && asked.includes("second"));
  assert.equal(models[0].published, record.results.parent.holdout.pass_rate);
  assert.ok(models[1].descendant > models[1].published);
  assert.equal(lab.state.record, record, "the record is untouched");
  assert.equal(lab.state.result, result);
  const asks = await lab.askBoth("Can you book me a taxi?");
  assert.deepEqual(asks.answers.map((a) => a.network), ["Published", "Descendant"]);
  assert.equal(asks.simulated, false);
});

test("a refused key ends a comparison at the first model", async () => {
  const { asked, modelSource } = provider({ refuse: true });
  const lab = makeLab({ modelSource });
  await lab.loadTarget(`${BASE}/tidepool_ferries`);
  await lab.compareModels(["a", "b"]);
  assert.ok(!asked.includes("b"));
  assert.match(lab.state.error, /refused your key/);
  assert.equal(lab.state.busy, false);
});

test("a score survives a reload only for the same network and tests", async () => {
  const storage = store();
  const { modelSource } = provider();
  const first = makeLab({ storage, modelSource });
  await first.loadTarget(`${BASE}/tidepool_ferries`);
  await first.measureBaseline();
  const second = makeLab({ storage, modelSource });
  await second.restore();
  assert.equal(second.state.baseline.summary.passRate, first.state.baseline.summary.passRate);
  assert.ok(![...storage.map.values()].join().includes("sk-not-real-0000"));
  const suite = structuredClone(second.state.suite);
  suite.cases[0].input += " Please.";
  second.setSuite(suite, "edited here");
  assert.equal(second.state.baseline, null);
  const third = makeLab({ storage, modelSource });
  await third.restore();
  assert.equal(third.state.baseline, null);
});

test("a publisher's tested-model claim is read, bounded, and tied to one version", () => {
  const entry = { "x-tested-models": [{ model: "a", holdout_pass_rate: 0.9, network_sha256: "h" }, { model: "b", train_pass_rate: 7, network_sha256: "old" }, { model: "" }, null, 3] };
  assert.deepEqual(publisherClaims(entry, "h"), [{ model: "a", rate: 0.9, split: "held-out", current: true }, { model: "b", rate: null, split: null, current: false }]);
  assert.deepEqual(publisherClaims({ "x-tested-models": "yes" }, "h"), []);
  assert.deepEqual(publisherClaims(null, "h"), []);
});

test("declare writes a claim only for the version that is published, and never a simulated one", async () => {
  const { modelSource } = provider();
  const lab = makeLab({ modelSource });
  await lab.loadTarget(`${BASE}/tidepool_ferries`);
  await lab.evolve();
  const bundle = lab.bundle();
  const dir = mkdtempSync(path.join(os.tmpdir(), "lineage-"));
  const put = (name, value) => { writeFileSync(path.join(dir, name), JSON.stringify(value)); return path.join(dir, name); };
  const manifest = put("agent-manifest.json", json("peer/tidepool/agent-manifest.json"));
  const file = put("run.bundle.json", bundle);
  put("tidepool_ferries.network.json", bundle.parent);
  assert.equal((await main(["declare", manifest, file])).code, 1, "the site still has the old version");
  put("tidepool_ferries.network.json", bundle.child);
  assert.equal((await main(["declare", manifest, file])).code, 0);
  assert.equal((await main(["declare", manifest, file])).code, 0);
  const entry = JSON.parse(readFileSync(manifest, "utf8")).networks.find((n) => n.name === "tidepool_ferries");
  const claims = publisherClaims(entry, bundle.record.child.sha256);
  assert.equal(claims.length, 1, "declaring twice does not repeat it");
  assert.equal(claims[0].current, true);
  assert.throws(() => declareTested(json("peer/tidepool/agent-manifest.json"), json("site/examples/tidepool-practice.bundle.json").record), /practice run/);
  const bad = structuredClone(bundle);
  bad.record.results.child.holdout.pass_rate = 1;
  bad.child.tools[0].instructions += " ";
  assert.equal((await main(["declare", manifest, put("bad.json", bad)])).code, 1);
});
