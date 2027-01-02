// Lineage records (*.lineage.json): how a child network was derived from a published
// parent, and how both scored. Anyone holding the parent, the child and the suite can
// recompute every hash in the record and re-run the suite to check the numbers.

import { hashJson, canonicalJson } from "./canonical.js";
import { checkCapabilities, capabilitySurface, surfaceSummary } from "./gate.js";
import { SCORING_VERSION, casesFor, validateSuite } from "./suite.js";
import { applyEdits } from "./operators.js";
import { droppedGuards, leakViolations } from "./content.js";
import { caseRates, wilson } from "./stats.js";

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

function splitSummary(summary, trials) {
  if (!summary) return null;
  const all = (trials || []).flatMap((trial) => trial.cases);
  const interval = all.length ? wilson(all.filter((c) => c.pass).length, all.length) : null;
  return {
    pass_rate: round(summary.passRate),
    pass_rate_sd: round(summary.passRateSd),
    check_rate: round(summary.checkRate),
    tokens_per_case: Math.round(summary.tokens),
    latency_ms_per_case: Math.round(summary.latencyMs),
    trials: summary.n,
    ...(interval ? { passed: interval.passed, runs: interval.total, pass_rate_ci95: [round(interval.lo), round(interval.hi)] } : {}),
  };
}

function round(x) {
  return Math.round((x ?? 0) * 10000) / 10000;
}

/**
 * Build the lineage record for an evolution result.
 *
 * :param options: parent {url, name, config}, result (evolve), holdout (scoreHoldout),
 *   suite, model (name), proposerModel, routerHost, simulated (true for a practice run),
 *   secrets (strings to redact), createdAt, usage (Budget.snapshot()).
 * :return: The record, redacted.
 */
export async function buildRecord({ parent, result, holdout, suite, model, proposerModel = null, routerHost, simulated = false, secrets = [], createdAt = new Date().toISOString(), usage = null }) {
  const champion = result.champion;
  const chain = ancestry(result.individuals, champion.id);
  const gate = checkCapabilities(parent.config, champion.config, parent.name);
  const perCase = [];
  const rows = (split, parentTrials, childTrials) => {
    const before = caseRates(parentTrials);
    const after = caseRates(childTrials);
    const failed = (trials, id) => [...new Set((trials || []).flatMap((t) => t.cases.filter((c) => c.id === id).flatMap((c) => c.checks.filter((k) => !k.pass).map((k) => k.detail))))];
    const cell = (entry, trials, id) => {
      if (!entry) return null;
      const why = failed(trials, id);
      return { passed: entry.passed, runs: entry.total, ...(why.length ? { failed_checks: why } : {}) };
    };
    for (const testCase of casesFor(suite, split)) perCase.push({ id: testCase.id, split, parent: cell(before.get(testCase.id), parentTrials, testCase.id), child: cell(after.get(testCase.id), childTrials, testCase.id) });
  };
  rows("train", result.root.trials, champion.trials);
  rows("holdout", holdout?.parent?.trials, holdout?.champion?.trials);
  const comparison = holdout?.comparison;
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
      scoring_version: SCORING_VERSION,
    },
    model,
    proposer_model: proposerModel || model,
    simulated,
    router_host: routerHost || null,
    evolution: {
      generations: result.generations,
      candidates_evaluated: result.individuals.filter((i) => i.status === "evaluated").length,
      candidates_rejected: result.individuals.filter((i) => i.status === "rejected").length,
      candidates_dropped_early: result.individuals.filter((i) => i.status === "culled").length,
      rejected_for: countCodes(result.individuals),
      stop_reason: result.stopReason,
      tokens_spent: usage ? usage.total : null,
      model_calls: usage ? usage.calls : null,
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
      dropped_safety_lines: droppedGuards(parent.config, champion.config),
    },
    results: {
      parent: { train: splitSummary(result.root.summary, result.root.trials), holdout: splitSummary(holdout?.parent, holdout?.parent?.trials) },
      child: { train: splitSummary(champion.summary, champion.trials), holdout: splitSummary(holdout?.champion, holdout?.champion?.trials) },
    },
    holdout_comparison: comparison ? { cases: comparison.cases, difference: round(comparison.diff), ci95: [round(comparison.lo), round(comparison.hi)], p_value: round(comparison.p), verdict: comparison.verdict, method: "Per-case pass rates, paired. Bootstrap interval over cases; sign-flip permutation test." } : null,
    per_case: perCase,
    tested_model_entry: {
      model,
      suite_sha256: suiteHash,
      network_sha256: await hashJson(champion.config),
      holdout_pass_rate: holdout?.champion ? round(holdout.champion.passRate) : null,
      train_pass_rate: round(champion.summary?.passRate),
    },
    note: simulated ? "PRACTICE RUN. A rule-based simulation inside the browser answered every call, not an AI model. These scores show how Lineage works and say nothing about any real model." : "Scores come from the Lineage harness: site actions, partner sites and MCP servers were stubbed, and only the model router was called. Re-run the suite on the same model to check them.",
  };
  return redact(record, secrets);
}

/**
 * Every answer behind a record's scores, so a reader can judge the tests as well as the
 * network. It goes in the bundle and not in the record, which stays small enough to publish.
 *
 * :param result: evolve()'s result.
 * :param holdout: scoreHoldout()'s result.
 * :return: [{id, split, network, run, pass, answer, actions, failed_checks}].
 */
export function collectAnswers(result, holdout) {
  const rows = [];
  const add = (network, split, trials) => (trials || []).forEach((trial, t) => trial.cases.forEach((c) => rows.push({
    id: c.id, split, network, run: t + 1, pass: c.pass, answer: c.answer || c.error || "",
    actions: c.actionCalls.map((a) => ({ name: a.name, args: a.args })), failed_checks: c.checks.filter((k) => !k.pass).map((k) => k.detail),
  })));
  add("parent", "train", result.root.trials);
  add("parent", "holdout", holdout?.parent?.trials);
  if (result.champion.id !== result.root.id) {
    add("child", "train", result.champion.trials);
    add("child", "holdout", holdout?.champion?.trials);
  }
  return rows;
}

function countCodes(individuals) {
  const counts = {};
  for (const individual of individuals) for (const code of new Set((individual.status === "rejected" ? individual.violations : []).map((v) => v.code))) counts[code] = (counts[code] || 0) + 1;
  return counts;
}

/**
 * Check a record against the parent, child and suite it names. Nothing in the record is
 * taken on trust: hashes are recomputed, the child is rebuilt from the parent by replaying
 * the recorded edits, and the capability gate and leak check run again.
 *
 * :param record: The lineage record.
 * :param documents: {parent, child, suite}, each optional.
 * :return: {ok, complete, checks: [{id, label, status: "pass"|"fail"|"skip", detail}], problems}.
 */
export async function verifyRecord(record, { parent, child, suite } = {}) {
  const checks = [];
  const add = (id, label, status, detail = "") => checks.push({ id, label, status, detail });
  const guard = async (id, label, fn) => {
    try {
      const { pass, detail } = await fn();
      add(id, label, pass ? "pass" : "fail", detail);
    } catch (error) {
      add(id, label, "fail", String(error?.message || error));
    }
  };
  const known = record?.lineage_version === RECORD_VERSION && record.parent?.sha256 && record.child?.sha256 && record.suite?.sha256;
  add("format", "The record is a version 1 lineage record", known ? "pass" : "fail", known ? "" : `Unknown lineage_version ${record?.lineage_version}, or its hashes are missing.`);
  if (known) {
    const compare = async (id, label, doc, expected) => {
      if (!doc) return add(id, label, "skip", "Not supplied.");
      const actual = await hashJson(doc);
      add(id, label, actual === expected ? "pass" : "fail", actual === expected ? expected : `The record says ${expected}, but this file is ${actual}.`);
    };
    await compare("parent_hash", "The parent network is the one the record names", parent, record.parent.sha256);
    await compare("child_hash", "The descendant is the one the record names", child, record.child.sha256);
    await compare("suite_hash", "The test suite is the one the record names", suite, record.suite.sha256);
    if (suite) await guard("suite_valid", "The test suite is valid", async () => { const errors = validateSuite(suite); return { pass: !errors.length, detail: errors.slice(0, 3).join(" ") }; });
    const ops = Array.isArray(record.operators) ? record.operators : [];
    if (parent) {
      await guard("replay", "Replaying the recorded edits on the parent gives the descendant", async () => {
        let config = parent;
        for (const op of ops) {
          config = applyEdits(config, op.edits);
          const hash = await hashJson(config);
          if (hash !== op.sha256) return { pass: false, detail: `Step ${op.id} (${op.operator}) gives ${hash}, not the recorded ${op.sha256}.` };
        }
        const final = await hashJson(config);
        return { pass: final === record.child.sha256, detail: final === record.child.sha256 ? `${ops.length} step${ops.length === 1 ? "" : "s"} replayed.` : `The steps end at ${final}.` };
      });
    } else add("replay", "Replaying the recorded edits on the parent gives the descendant", "skip", "Needs the parent network.");
    if (parent && child) {
      await guard("gate", "The descendant passes the capability gate", async () => {
        const gate = checkCapabilities(parent, child, record.parent.network);
        return { pass: gate.ok, detail: gate.violations.map((v) => v.message).join(" ") };
      });
    } else add("gate", "The descendant passes the capability gate", "skip", "Needs the parent and the descendant.");
    if (parent && child && suite) {
      await guard("leak", "No test question or answer was copied into the descendant", async () => {
        const leaks = leakViolations(parent, child, suite);
        return { pass: !leaks.length, detail: leaks.map((v) => v.message).join(" ") };
      });
    } else add("leak", "No test question or answer was copied into the descendant", "skip", "Needs all three files.");
  }
  const problems = checks.filter((c) => c.status === "fail").map((c) => `${c.label}: ${c.detail || "failed"}`);
  return { ok: problems.length === 0, complete: checks.every((c) => c.status === "pass"), checks, problems };
}

/**
 * Write a record's tested-model entry into a manifest, in place of an older one for the
 * same model and suite.
 *
 * :param manifest: The agent manifest.
 * :param record: The lineage record.
 * :return: A new manifest.
 * :raises Error: When the run was simulated, has no score, or names a network not listed.
 */
export function declareTested(manifest, record) {
  const claim = record.tested_model_entry;
  if (record.simulated) throw new Error("This was a practice run. A simulation is not a tested model.");
  if (!claim || (claim.holdout_pass_rate === null && claim.train_pass_rate === null)) throw new Error("The record has no score to declare.");
  const next = structuredClone(manifest);
  const entry = (next.networks || []).find((n) => n?.name === record.child.network);
  if (!entry) throw new Error(`The manifest lists no network named "${record.child.network}".`);
  const old = Array.isArray(entry["x-tested-models"]) ? entry["x-tested-models"] : [];
  // Claims about another version of the network no longer hold.
  entry["x-tested-models"] = [...old.filter((c) => c?.network_sha256 === claim.network_sha256 && !(c.model === claim.model && c.suite_sha256 === claim.suite_sha256)), claim];
  return next;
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
