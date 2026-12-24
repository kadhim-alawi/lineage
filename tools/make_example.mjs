// Writes site/examples/tidepool-practice.bundle.json: a complete, reproducible practice run
// (parent, descendant, suite and record) for the Verify page. With --check it runs again
// and fails when the published example differs, so CI proves the example is reproducible.
//
// The model is Lineage's built-in simulation, not an AI model, and the record says so.
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { PracticeModel, PRACTICE_MODEL } from "../site/lab/practice.js";
import { evolve, scoreHoldout } from "../site/lab/evolve.js";
import { runCase } from "../site/lab/harness.js";
import { AgentProposer } from "../site/lab/proposer.js";
import { Budget } from "../site/lab/meter.js";
import { buildRecord, verifyRecord } from "../site/lab/record.js";

const read = (path) => JSON.parse(readFileSync(new URL(`../${path}`, import.meta.url), "utf8"));
const OUT = new URL("../site/examples/tidepool-practice.bundle.json", import.meta.url);
const NAME = "tidepool_ferries";

export async function practiceRun({ seed = 1, params = {} } = {}) {
  const config = read("peer/tidepool/tidepool_ferries.network.json");
  const suite = read("suites/tidepool.suite.json");
  const model = new PracticeModel({ seed });
  const budget = new Budget();
  // Wall-clock time is the one thing that differs between machines, so leave it out.
  const run = async (network, testCase) => ({ ...await runCase({ config: network, name: NAME, input: testCase.input, suite, model, budget }), latencyMs: 0 });
  let n = 0;
  const random = () => ((n += 1) * 0.6180339887) % 1;
  const proposer = new AgentProposer({ lineageConfig: read("site/lineage.network.json"), model, budget, random });
  const result = await evolve({ parent: { config, name: NAME }, suite, runCase: run, proposer, params: { generations: 4, offspring: 3, frontTrials: 2, holdoutTrials: 3, seed, ...params } });
  const holdout = await scoreHoldout({ result, suite, runCase: run, trials: 3, concurrency: 4 });
  const record = await buildRecord({ parent: { url: "https://kadhim-alawi.github.io/lineage/tidepool/tidepool_ferries", name: NAME, config }, result, holdout, suite, model: PRACTICE_MODEL, routerHost: "none: simulated in this browser", simulated: true, createdAt: "2026-12-24T00:00:00.000Z", usage: budget.snapshot() });
  return { bundle_version: 1, record, parent: config, child: result.champion.config, suite };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const bundle = await practiceRun();
  const verified = await verifyRecord(bundle.record, bundle);
  if (!verified.complete) throw new Error(verified.problems.join("\n"));
  const text = `${JSON.stringify(bundle)}\n`;
  if (process.argv.includes("--check")) {
    if (readFileSync(OUT, "utf8") !== text) throw new Error("site/examples/tidepool-practice.bundle.json is not what a fresh practice run gives. Run npm run build.");
    console.log("OK: the example practice run reproduces exactly.");
  } else {
    mkdirSync(new URL(".", OUT), { recursive: true });
    writeFileSync(OUT, text);
    console.log("Wrote site/examples/tidepool-practice.bundle.json", JSON.stringify(bundle.record.holdout_comparison), bundle.record.operators.length, "steps");
  }
}
