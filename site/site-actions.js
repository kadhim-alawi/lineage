// Registers Lineage's lab operations with the agent runtime, so the chat's lineage_guide
// can drive the lab. agent-manifest.json loads this module through "actions.module".
// Each action calls the page's one Lab object (lab/lab.js), the same one the buttons use.
import { Lab } from "./lab/lab.js";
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
      execute: (args) => lab().loadTarget(args.url),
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
      description: "Evolve the loaded network on the visitor's model within their token budget, then score the best candidate on held-out tests. Takes minutes and spends their tokens. Call it only when the visitor asks; first call website_get_lab_state for the estimate. The browser asks the visitor to confirm. Returns the lineage record summary.",
      effect: "irreversible",
      inputSchema: NOTHING,
      timeoutMs: 300000,
      execute: () => lab().evolve(),
    });
  }
}

export const registerActions = SiteActions.registerActions;
