// Lineage records (*.lineage.json): how a child network was derived from a published
// parent, and how both scored. Anyone holding the parent, the child and the suite can
// recompute every hash in the record and re-run the suite to check the numbers.

import { hashJson, canonicalJson } from "./canonical.js";
import { checkCapabilities, capabilitySurface, surfaceSummary } from "./gate.js";
import { casesFor } from "./suite.js";

export const RECORD_VERSION = 1;

/** Patterns of secrets that must never appear in an export. */
const SECRET_PATTERNS = [
  /sk-[A-Za-z0-9_-]{12,}/g,
  /sk-or-[A-Za-z0-9_-]{12,}/g,
  /otk_[A-Za-z0-9_-]{8,}/g,
  /AIza[0-9A-Za-z_-]{20,}/g,
  /Bearer\s+[A-Za-z0-9._~+/-]{12,}=*/gi,
];

/**
 * Replace secrets in every string of a JSON value.
 *
 * :param value: Any JSON value.
 * :param secrets: Exact strings to remove too, such as the visitor's key.
 * :return: A redacted copy.
 */
export function redact(value, secrets = []) {
  const exact = secrets.filter((s) => typeof s === "string" && s.length >= 6);
  const clean = (text) => {
    let out = text;
    for (const secret of exact) out = out.split(secret).join("[redacted]");
    for (const pattern of SECRET_PATTERNS) out = out.replace(pattern, "[redacted]");
    return out;
  };
  const walk = (v) => {
    if (typeof v === "string") return clean(v);
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object") {
      const out = {};
      for (const [key, item] of Object.entries(v)) out[clean(key)] = walk(item);
      return out;
    }
    return v;
  };
  return walk(value);
}

/**
 * The chain of individuals from the parent to one descendant.
 *
 * :param individuals: All individuals from evolve().
 * :param id: The descendant's id.
 * :return: The chain, parent first.
 */
export function ancestry(individuals, id) {
  const byId = new Map(individuals.map((i) => [i.id, i]));
  const chain = [];
  let current = byId.get(id);
  while (current) {
    chain.unshift(current);
    current = current.parents?.length ? byId.get(current.parents[0]) : null;
  }
  return chain;
}

function splitSummary(summary) {
  if (!summary) return null;
  return {
    pass_rate: round(summary.passRate),
    pass_rate_sd: round(summary.passRateSd),
    check_rate: round(summary.checkRate),
    tokens_per_case: Math.round(summary.tokens),
    latency_ms_per_case: Math.round(summary.latencyMs),
    trials: summary.n,
  };
}

function round(x) {
  return Math.round((x ?? 0) * 10000) / 10000;
}

/**
 * Build the lineage record for an evolution result.
 *
 * :param options: parent {url, name, config}, result (evolve), holdout (scoreHoldout),
 *   suite, model (name), routerHost, secrets (strings to redact), createdAt.
 * :return: The record, redacted.
 */
export async function buildRecord({ parent, result, holdout, suite, model, routerHost, secrets = [], createdAt = new Date().toISOString() }) {
  const champion = result.champion;
  const chain = ancestry(result.individuals, champion.id);
  const gate = checkCapabilities(parent.config, champion.config, parent.name);
  const perCase = [];
  const lastTrain = (individual) => individual.trials[individual.trials.length - 1];
  const parentTrain = lastTrain(result.root);
  const childTrain = lastTrain(champion);
  for (const testCase of casesFor(suite, "train")) {
    perCase.push({
      id: testCase.id,
      split: "train",
      parent_pass: parentTrain?.cases.find((c) => c.id === testCase.id)?.pass ?? null,
      child_pass: childTrain?.cases.find((c) => c.id === testCase.id)?.pass ?? null,
    });
  }
  const parentHold = holdout?.parent?.trials?.[0];
  const childHold = holdout?.champion?.trials?.[0];
  for (const testCase of casesFor(suite, "holdout")) {
    perCase.push({
      id: testCase.id,
      split: "holdout",
      parent_pass: parentHold?.cases.find((c) => c.id === testCase.id)?.pass ?? null,
      child_pass: childHold?.cases.find((c) => c.id === testCase.id)?.pass ?? null,
    });
  }
  const suiteHash = await hashJson(suite);
  const record = {
    lineage_version: RECORD_VERSION,
    created_at: createdAt,
    tool: "Lineage (https://github.com/kadhim-alawi/lineage)",
    parent: {
      url: parent.url || null,
      network: parent.name,
      sha256: await hashJson(parent.config),
    },
    child: {
      network: parent.name,
      sha256: await hashJson(champion.config),
      same_as_parent: champion.id === result.root.id,
    },
    suite: {
      name: suite.name,
      sha256: suiteHash,
      train_cases: casesFor(suite, "train").length,
      holdout_cases: casesFor(suite, "holdout").length,
      mode: suite.mode || "peer",
    },
    model,
    router_host: routerHost || null,
    evolution: {
      generations: result.generations,
      candidates_evaluated: result.individuals.filter((i) => i.status === "evaluated").length,
      candidates_rejected: result.individuals.filter((i) => i.status === "rejected").length,
      stop_reason: result.stopReason,
      params: result.params,
    },
    operators: chain.slice(1).map((individual) => ({
      id: individual.id,
      generation: individual.generation,
      operator: individual.operator,
      parents: individual.parents,
      rationale: individual.rationale,
      edits: individual.edits,
      sha256: individual.hash,
    })),
    capability_gate: {
      passed: gate.ok,
      violations: gate.violations,
      surface: surfaceSummary(capabilitySurface(champion.config, parent.name)),
    },
    results: {
      parent: { train: splitSummary(result.root.summary), holdout: splitSummary(holdout?.parent) },
      child: { train: splitSummary(champion.summary), holdout: splitSummary(holdout?.champion) },
    },
    per_case: perCase,
    tested_model_entry: {
      model,
      suite_sha256: suiteHash,
      network_sha256: await hashJson(champion.config),
      holdout_pass_rate: holdout?.champion ? round(holdout.champion.passRate) : null,
      train_pass_rate: round(champion.summary?.passRate),
    },
    note: "Scores come from the Lineage harness: site actions, partner sites and MCP servers were stubbed, and only the model router was called. Re-run the suite on the same model to check them.",
  };
  return redact(record, secrets);
}

/**
 * Check a record against the parent, child and suite it names.
 *
 * :param record: The lineage record.
 * :param documents: {parent, child, suite} configs.
 * :return: {ok, problems}.
 */
export async function verifyRecord(record, { parent, child, suite }) {
  const problems = [];
  if (record?.lineage_version !== RECORD_VERSION) problems.push(`Unknown lineage_version ${record?.lineage_version}.`);
  if (parent && await hashJson(parent) !== record.parent?.sha256) problems.push("The parent network does not match parent.sha256.");
  if (child && await hashJson(child) !== record.child?.sha256) problems.push("The child network does not match child.sha256.");
  if (suite && await hashJson(suite) !== record.suite?.sha256) problems.push("The suite does not match suite.sha256.");
  if (parent && child) {
    const gate = checkCapabilities(parent, child, record.parent.network);
    if (!gate.ok) problems.push(`The child fails the capability gate: ${gate.violations.map((v) => v.message).join(" ")}`);
  }
  const ops = record.operators || [];
  if (ops.length && child && ops[ops.length - 1].sha256 !== await hashJson(child)) problems.push("The last operator's hash is not the child's.");
  return { ok: problems.length === 0, problems };
}

/**
 * The text of a record for download: stable key order, two-space indent.
 *
 * :param record: The record.
 * :return: JSON text.
 */
export function recordText(record) {
  return `${JSON.stringify(JSON.parse(canonicalJson(record)), null, 2)}\n`;
}
