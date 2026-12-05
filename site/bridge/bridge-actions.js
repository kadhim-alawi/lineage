// The reads Lineage shares with other agent sites, through its action bridge. Both are
// pure code: they contact no site and spend no tokens, so every site may call them.
import { LINT_ACTION } from "../site-actions.js";

const EVERY_SITE = ["*"];

const FORMATS = {
  lab: "Lineage loads a published network by URL, runs a test suite on the visitor's own model, evolves descendants that keep the parent's interface and reach, and exports the best with a lineage record.",
  suite: {
    file: "<network>.suite.json, published next to the network so Lineage finds it",
    fields: "suite_version 1, name, target {url, network}, mode home|peer, stubs {actions, peers, mcp}, cases [{id, input, split train|holdout, checks}]",
    checks: ["calls_agent", "not_calls_agent", "calls_action", "no_action", "calls_peer", "no_peer", "contains", "contains_any", "not_contains", "matches_schema", "refuses", "max_tokens", "max_model_calls"],
  },
  record: {
    file: "<network>.lineage.json",
    fields: "lineage_version 1, parent {url, network, sha256}, child {network, sha256}, suite {name, sha256}, model, operators, capability_gate, results {parent, child} x {train, holdout}, per_case",
    hashing: "sha256 of canonical JSON: object keys sorted, no whitespace",
  },
  gate: "A child may change instructions, descriptions and replacement strings, rewire within reach, and remove non-front agents. It may not add an agent, partner site, MCP server or tool, coded tool or private-context rule, or change the front agent, its parameters, the model or the step limit.",
  source: "https://github.com/kadhim-alawi/lineage",
};

class BridgeActions {
  static registerActions(actions) {
    actions.register({ ...LINT_ACTION, availability: "bridge", callerOrigins: EVERY_SITE });
    actions.register({
      name: "get_lineage_formats",
      description: "Read how Lineage works: the test-suite format, the lineage-record format and hashing, and the capability gate's rules. Changes nothing.",
      effect: "read",
      availability: "bridge",
      callerOrigins: EVERY_SITE,
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      execute: () => FORMATS,
    });
  }
}

export const registerActions = BridgeActions.registerActions;
