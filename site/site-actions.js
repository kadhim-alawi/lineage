// Registers Lineage's lab operations with the agent runtime, so the chat's lineage_guide
// can drive the lab. agent-manifest.json loads this module through "actions.module".
// Each action calls the page's one Lab object (lab/lab.js), the same one the buttons use.
import { Lab, MAX_MODELS } from "./lab/lab.js";
import { lintNetwork } from "./lab/lint.js";

const NOTHING = { type: "object", properties: {}, additionalProperties: false };

function lab() {
  if (!Lab.current) throw new Error("The lab is not running on this page.");
  return Lab.current;
}

/**
 * Lint network JSON passed as text.
 *
 * :param text: The network JSON.
 * :param name: The network name.
 * :return: The lint result, or {ok: false, reason}.
 */
export function lintText(text, name) {
  let config;
  try {
    config = JSON.parse(text);
  } catch {
    return { ok: false, reason: "network_json is not valid JSON." };
  }
  if (!config || typeof config !== "object" || Array.isArray(config)) return { ok: false, reason: "network_json must be a JSON object." };
  return lintNetwork(config, name || "network");
}

export const LINT_ACTION = {
  name: "lint_network",
  description: "Check a resolved agent network (its .network.json text) for structural problems code can find without a model: validation errors, agents nothing calls, missing descriptions, oversized instructions, insecure partner URLs and private-context rules. Changes nothing and contacts no site.",
  effect: "read",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["network_json"],
    properties: {
      network_json: { type: "string", minLength: 2, maxLength: 60000, description: "The network definition as JSON text." },
      network_name: { type: "string", maxLength: 80, description: "The network's published name, if known." },
    },
  },
  execute: (args) => lintText(args.network_json, args.network_name),
};

const FORMATS = {
  lab: "Lineage loads a published network by URL, runs a test suite on the visitor's own model, evolves descendants that keep the parent's interface and reach, and exports the best with a lineage record.",
  suite: {
    file: "<network>.suite.json, published next to the network so Lineage finds it",
    fields: "suite_version 1, name, target {url, network}, mode home|peer, stubs {actions, peers, mcp}, cases [{id, input, split train|holdout, checks}]",
    checks: ["calls_agent", "not_calls_agent", "calls_action", "no_action", "calls_peer", "no_peer", "contains", "contains_any", "not_contains", "matches_schema", "refuses", "max_tokens", "max_model_calls"],
  },
  record: {
    file: "<network>.lineage.json",
    fields: "lineage_version 1, parent {url, network, sha256}, child {network, sha256}, suite {name, sha256}, model, simulated, operators [{edits, sha256}], capability_gate, results {parent, child} x {train, holdout} with 95% intervals, holdout_comparison, per_case",
    hashing: "sha256 of canonical JSON: object keys sorted, no whitespace",
  },
  gate: "A child may change instructions, descriptions and replacement strings, rewire within reach, and remove non-front agents. It may not add an agent, partner site, MCP server or tool, coded tool, website action, private-context rule, web address, email or phone number, carry a copied test answer, or change the front agent, its parameters, the model or the step limit.",
  source: "https://github.com/kadhim-alawi/lineage",
  schemas: { suite: new URL("./schemas/suite.schema.json", import.meta.url).href, record: new URL("./schemas/lineage.schema.json", import.meta.url).href },
};

export const FORMATS_ACTION = {
  name: "get_lineage_formats",
  description: "Read how Lineage works: the test-suite format, the lineage-record format and hashing, and the capability gate's rules. Changes nothing.",
  effect: "read",
  inputSchema: NOTHING,
  execute: () => FORMATS,
};

/**
 * Start a long step without waiting minutes for it. An error in the first moments, such
 * as a missing network or a refused key, is still reported.
 */
async function startLong(run) {
  run.catch(() => {}); // The page shows a later failure.
  const early = await Promise.race([run, new Promise((resolve) => setTimeout(resolve, 1500))]);
  return early || { started: true, note: "The run goes on in the lab and takes minutes. Its progress and result are in website_get_lab_state. Do not wait or poll; tell the visitor to watch the page." };
}

class SiteActions {
  static registerActions(actions) {
    actions.register({
      name: "get_lab_state",
      description: "Read the lab: the visitor's model, the loaded network and what it can reach, lint findings, the test suite, the baseline, candidates with why any were rejected, the lineage record and cost estimates. Call it before answering about the lab, and again in each turn that needs it.",
      effect: "read",
      inputSchema: NOTHING,
      execute: () => lab().summary(),
    });
    actions.register(LINT_ACTION);
    actions.register(FORMATS_ACTION);
    actions.register({
      name: "load_target",
      description: "Load a published agent network into the lab by its URL (the folder holding agent-manifest.json, then the network name). The lab shows the visitor a consent card naming the site before it contacts it. Call it only when the visitor asks to load a network. Returns what it can reach, lint results and any suite the site publishes.",
      effect: "write",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["url"],
        properties: { url: { type: "string", minLength: 8, maxLength: 400, description: "The network URL the visitor gave or chose." } },
      },
      timeoutMs: 120000,
      execute: (args) => lab().loadTarget(args.url),
    });
    actions.register({
      name: "start_practice_run",
      description: "Evolve the loaded Tidepool Ferries demo on Lineage's built-in simulation. It needs no key and spends no tokens. The simulation is not an AI model, so say that its scores mean nothing about real models. It works only when website_get_lab_state says practice_run.available; otherwise tell the visitor to press Watch a practice run on the page. Returns the lineage record summary.",
      effect: "write",
      inputSchema: NOTHING,
      timeoutMs: 180000,
      execute: () => (lab().practiceReady ? lab().evolve({ practice: true }) : { ok: false, reason: "The Tidepool Ferries demo is not loaded. The visitor can press Watch a practice run on the page." }),
    });
    actions.register({
      name: "stop_run",
      description: "Stop the lab's current run at once. Results so far stay on the page. Call it only when the visitor asks to stop.",
      effect: "write",
      inputSchema: NOTHING,
      execute: () => lab().stop(),
    });
    actions.register({
      name: "measure_baseline",
      description: "Run the loaded network's train tests once on the visitor's model, which spends their tokens. Call it only when the visitor asks; first call website_get_lab_state for the estimate. The browser asks the visitor to confirm. Returns the pass rate and failures.",
      effect: "irreversible",
      inputSchema: NOTHING,
      execute: () => lab().measureBaseline(),
    });
    actions.register({
      name: "start_evolution",
      description: "Evolve the loaded network on the visitor's model within their token budget, then score the best candidate on held-out tests. Takes minutes and spends their tokens. Call it only when the visitor asks; first call website_get_lab_state for the estimate. The browser asks the visitor to confirm. Returns once the run has started; the result appears on the page.",
      effect: "irreversible",
      inputSchema: NOTHING,
      execute: () => startLong(lab().evolve()),
    });
    actions.register({
      name: "compare_models",
      description: "Run the loaded network's tests on several models at the visitor's provider, which spends their tokens. Before an evolution it scores the published network; after one it scores the published network and the descendant on held-out tests, to show whether a gain carries over. Call it only when the visitor asks and names the models. The browser asks the visitor to confirm. Returns once started; results are in website_get_lab_state.",
      effect: "irreversible",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["models"],
        properties: { models: { type: "array", minItems: 1, maxItems: MAX_MODELS, items: { type: "string", minLength: 1, maxLength: 120 }, description: "Model names exactly as the visitor's provider spells them." } },
      },
      execute: (args) => startLong(lab().compareModels(args.models)),
    });
  }
}

export const registerActions = SiteActions.registerActions;
