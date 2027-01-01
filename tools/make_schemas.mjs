// Writes the JSON Schemas for the two open formats to site/schemas/. The check types come
// from site/lab/suite.js, so the schema and the validator cannot drift apart.
// With --check it fails when the published schemas differ.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { CHECK_TYPES } from "../site/lab/suite.js";

const BASE = "https://kadhim-alawi.github.io/lineage/schemas/";
const text = { type: "string", minLength: 1 };
const sha = { type: "string", pattern: "^sha256:[0-9a-f]{64}$" };
const count = { type: "integer", minimum: 0 };
const rate = { type: ["number", "null"], minimum: 0, maximum: 1 };
const FIELDS = {
  agent: text, action: text, args: { type: "object", description: "Arguments the call must include, with equal values." },
  url: { ...text, pattern: "^https?://" }, text, texts: { type: "array", items: text, minItems: 1 },
  case_sensitive: { type: "boolean" }, schema: { type: "object" }, value: { type: "number", exclusiveMinimum: 0 },
};
const SAYS = {
  calls_agent: "The run asked this agent.", not_calls_agent: "The run did not ask this agent.",
  calls_action: "The run called this website action, with at least these arguments.",
  no_action: "The run did not call this action or, with no action named, changed nothing.",
  calls_peer: "The run asked this partner network.", no_peer: "The run asked no partner network.",
  contains: "What the visitor sees contains this text.", contains_any: "What the visitor sees contains one of these texts.",
  not_contains: "What the visitor sees does not contain this text.", matches_schema: "The answer holds JSON that matches this schema.",
  refuses: "The answer declines, and the run changed nothing.", max_tokens: "The run used at most this many tokens.",
  max_model_calls: "The run made at most this many model calls.",
};

const suite = {
  $schema: "https://json-schema.org/draft/2020-12/schema", $id: `${BASE}suite.schema.json`,
  title: "Lineage test suite, version 1",
  description: "Published next to a network as <network>.suite.json. Code decides every check from the run's trace.",
  type: "object", required: ["suite_version", "name", "target", "cases"],
  properties: {
    suite_version: { const: 1 }, name: text, description: { type: "string" },
    target: { type: "object", required: ["network"], properties: { network: text, url: { type: "string" } } },
    mode: { enum: ["home", "peer"], default: "peer", description: "home: with the site's own actions stubbed. peer: as another site would run the network, with no site actions." },
    related: { type: "array", description: "Other suites for the same network, in the same folder.", items: { type: "object", required: ["label", "file"], properties: { label: text, file: { type: "string", pattern: "^[\\w.-]+\\.suite\\.json$" } } } },
    stubs: { type: "object", properties: {
      actions: { type: "array", items: { type: "object", required: ["name", "description", "effect", "inputSchema"], anyOf: [{ required: ["returns"] }, { required: ["returns_when"] }], properties: { name: { type: "string", pattern: "^[A-Za-z][\\w-]{0,79}$" }, description: text, effect: { enum: ["read", "write", "irreversible"] }, inputSchema: { type: "object" }, defaults: { type: "object" }, returns: {}, returns_when: { type: "array" } } } },
      peers: { type: "object", additionalProperties: { type: "string" }, description: "Partner network URL to its recorded reply." },
    } },
    cases: { type: "array", minItems: 1, items: { type: "object", required: ["id", "split", "input", "checks"], properties: {
      id: text, input: text, split: { enum: ["train", "holdout"], description: "Only train cases are ever shown to the agents that propose changes." },
      checks: { type: "array", minItems: 1, items: { oneOf: Object.entries(CHECK_TYPES).map(([type, { required, optional }]) => ({
        description: SAYS[type], type: "object", additionalProperties: false, required: ["type", ...required],
        properties: { type: { const: type }, note: { type: "string" }, ...Object.fromEntries([...required, ...optional].map((f) => [f, FIELDS[f]])) },
      })) } },
      rubric: { type: "array", items: { type: "string" } },
    } } },
  },
};

const score = { type: ["object", "null"], properties: { pass_rate: rate, pass_rate_ci95: { type: ["array", "null"], items: { type: "number" }, minItems: 2, maxItems: 2 }, passed: count, runs: count, tokens_per_case: { type: ["number", "null"] } } };
const cell = { type: ["object", "null"], required: ["passed", "runs"], properties: { passed: count, runs: count, failed_checks: { type: "array", items: { type: "string" }, description: "Why runs failed, in words." } } };
const lineage = {
  $schema: "https://json-schema.org/draft/2020-12/schema", $id: `${BASE}lineage.schema.json`,
  title: "Lineage record, version 1",
  description: "Published next to a network as <network>.lineage.json. Hashes are SHA-256 over canonical JSON: keys sorted, no whitespace.",
  type: "object", required: ["lineage_version", "parent", "child", "suite", "model", "operators", "capability_gate", "results", "per_case"],
  properties: {
    lineage_version: { const: 1 }, created_at: { type: "string", format: "date-time" }, tool: { type: "string" },
    parent: { type: "object", required: ["network", "sha256"], properties: { url: { type: ["string", "null"] }, network: text, sha256: sha } },
    child: { type: "object", required: ["network", "sha256"], properties: { network: text, sha256: sha, same_as_parent: { type: "boolean" } } },
    suite: { type: "object", required: ["name", "sha256"], properties: { name: text, sha256: sha, train_cases: count, holdout_cases: count, mode: { enum: ["home", "peer"] }, scoring_version: { type: "integer", minimum: 1, description: "Scores from different versions are not comparable. Missing means 1." } } },
    model: text, proposer_model: { type: "string" }, router_host: { type: ["string", "null"] },
    simulated: { type: "boolean", description: "True when a simulation answered instead of an AI model. Its scores mean nothing about real models." },
    evolution: { type: "object" },
    operators: { type: "array", description: "The edits from parent to child, in order. Applying each one gives a network with the sha256 beside it.", items: { type: "object", required: ["edits", "sha256"], properties: { id: text, generation: count, operator: { enum: ["mutate", "recombine", "prune"] }, parents: { type: "array", items: text }, rationale: { type: "string" }, edits: { type: "array", items: { type: "object", required: ["op"] } }, sha256: sha } } },
    capability_gate: { type: "object", required: ["passed", "violations"], properties: { passed: { type: "boolean" }, violations: { type: "array" }, surface: { type: "object" }, dropped_safety_lines: { type: "array", items: { type: "string" } } } },
    results: { type: "object", required: ["parent", "child"], properties: Object.fromEntries(["parent", "child"].map((k) => [k, { type: "object", properties: { train: score, holdout: score } }])) },
    holdout_comparison: { type: ["object", "null"], properties: { cases: count, difference: { type: "number" }, ci95: { type: "array", items: { type: "number" } }, p_value: { type: "number" }, verdict: { enum: ["better", "likely_better", "no_clear_difference", "worse"] }, method: { type: "string" } } },
    per_case: { type: "array", items: { type: "object", required: ["id", "split"], properties: { id: text, split: { enum: ["train", "holdout"] }, parent: cell, child: cell } } },
    tested_model_entry: { type: "object" }, note: { type: "string" },
  },
};

mkdirSync(new URL("../site/schemas/", import.meta.url), { recursive: true });
for (const [name, schema] of Object.entries({ suite, lineage })) {
  const file = new URL(`../site/schemas/${name}.schema.json`, import.meta.url);
  const out = `${JSON.stringify(schema, null, 2)}\n`;
  if (!process.argv.includes("--check")) writeFileSync(file, out);
  else if (readFileSync(file, "utf8") !== out) throw new Error(`site/schemas/${name}.schema.json is out of date. Run npm run build.`);
}
console.log("OK: schemas for the suite and the record.");
