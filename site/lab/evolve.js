// The evolution loop. Plain code owns every decision: which parent to vary, whether a
// child may run (gate.js), how it scores (suite.js), who survives (pareto.js), and when
// to stop (meter.js). Agents only propose edits.
//
// Noise control: each candidate's train score can be measured over several trials, and
// candidates on the Pareto front get extra trials before the champion is named. Held-out
// cases are never shown to a proposer and never used in selection; parent and champion
// are scored on them once, at the end.

import { hashJson, cloneJson } from "./canonical.js";
import { checkCapabilities } from "./gate.js";
import { applyEdits, crossoverEdits, EditError } from "./operators.js";
import { casesFor, scoreRun } from "./suite.js";
import { rank, tournament, seededRandom, meanSd } from "./pareto.js";

export const OBJECTIVES = [
  { key: "quality", direction: "max" },
  { key: "tokens", direction: "min" },
];

export const DEFAULT_PARAMS = Object.freeze({
  population: 6,
  offspring: 4,
  generations: 5,
  trials: 1,
  frontTrials: 3,
  holdoutTrials: 3,
  seed: 1,
  maxProposalFailures: 6,
});

const ANSWER_KEEP = 800;

/**
 * Run every case of one split once and score it.
 *
 * :param options: config, name, suite, split, runCase (async (config, testCase) => run).
 * :return: {passRate, checkRate, tokens (per case), latencyMs (per case), cases, budgetHit}.
 */
export async function evaluateOnce({ config, suite, split, runCase }) {
  const cases = [];
  let budgetHit = false;
  for (const testCase of casesFor(suite, split)) {
    const run = await runCase(config, testCase);
    if (run.errorCode === "budget_exceeded") {
      budgetHit = true;
      break;
    }
    const score = scoreRun(testCase, run);
    cases.push({
      id: testCase.id,
      pass: score.pass,
      passedChecks: score.passedChecks,
      totalChecks: score.totalChecks,
      checks: score.checks,
      tokens: run.tokens.total,
      tokensEstimated: run.tokens.estimated,
      latencyMs: run.latencyMs,
      modelCalls: run.modelCalls,
      agentsCalled: run.agentsCalled,
      actionCalls: run.actionCalls.map((call) => call.name),
      answer: run.answer.slice(0, ANSWER_KEEP),
      error: run.error,
    });
  }
  const n = cases.length || 1;
  const totalChecks = cases.reduce((sum, c) => sum + c.totalChecks, 0) || 1;
  return {
    passRate: cases.filter((c) => c.pass).length / n,
    checkRate: cases.reduce((sum, c) => sum + c.passedChecks, 0) / totalChecks,
    tokens: cases.reduce((sum, c) => sum + c.tokens, 0) / n,
    latencyMs: cases.reduce((sum, c) => sum + c.latencyMs, 0) / n,
    cases,
    budgetHit,
  };
}

/**
 * Combine trials into one summary with spread.
 *
 * :param trials: Results of evaluateOnce.
 * :return: {passRate, checkRate, tokens, latencyMs, quality, n} with mean and sd for passRate.
 */
export function summarizeTrials(trials) {
  const pass = meanSd(trials.map((t) => t.passRate));
  const checks = meanSd(trials.map((t) => t.checkRate));
  const tokens = meanSd(trials.map((t) => t.tokens));
  const latency = meanSd(trials.map((t) => t.latencyMs));
  return {
    passRate: pass.mean,
    passRateSd: pass.sd,
    checkRate: checks.mean,
    tokens: tokens.mean,
    tokensSd: tokens.sd,
    latencyMs: latency.mean,
    // Whole passing cases count most; passed checks break ties between equal pass rates.
    quality: pass.mean + 0.1 * checks.mean,
    n: trials.length,
  };
}

/**
 * Describe what went wrong on the train split, for the critic and the mutator. Only
 * train cases appear here.
 *
 * :param suite: The suite.
 * :param trial: One evaluateOnce result on the train split.
 * :return: A list of failures: {id, input, failedChecks, answer, agentsCalled, actionCalls, error}.
 */
export function trainFailures(suite, trial) {
  const byId = new Map(casesFor(suite, "train").map((c) => [c.id, c]));
  return trial.cases.filter((c) => !c.pass).map((c) => ({
    id: c.id,
    input: byId.get(c.id)?.input || "",
    failedChecks: c.checks.filter((check) => !check.pass).map((check) => `${check.type}: ${check.detail}`),
    answer: c.answer.slice(0, 500),
    agentsCalled: c.agentsCalled,
    actionCalls: c.actionCalls,
    error: c.error,
  }));
}

/**
 * Evolve a network.
 *
 * :param options:
 *   parent: {config, name, url, hash};
 *   suite: a valid suite;
 *   runCase: async (config, testCase) => run record (harness.runCase bound to a model);
 *   proposer: {mutate, prune?, diagnose?}, each async, returning {edits, rationale} (diagnose returns text);
 *   params: overrides of DEFAULT_PARAMS;
 *   onEvent: called with each event, for the UI;
 *   signal: an AbortSignal to stop early.
 * :return: {individuals, parentId, championId, baseline, champion, holdout, stopReason, generations}.
 */
export async function evolve({ parent, suite, runCase, proposer, params = {}, onEvent = () => {}, signal = null }) {
  const p = { ...DEFAULT_PARAMS, ...params };
  const random = seededRandom(p.seed);
  const individuals = [];
  const byHash = new Map();
  let stopReason = null;
  let generation = 0;
  let root = null;
  const stopped = () => stopReason || (signal?.aborted ? (stopReason = "stopped") : null);

  const addIndividual = (fields) => {
    const individual = { id: `c${individuals.length}`, trials: [], summary: null, status: "pending", ...fields };
    individuals.push(individual);
    return individual;
  };

  // One more trial on the train split. Returns false when the budget ran out.
  const measure = async (individual) => {
    const trial = await evaluateOnce({ config: individual.config, suite, split: "train", runCase });
    if (trial.budgetHit) {
      stopReason = "budget";
      return false;
    }
    individual.trials.push(trial);
    individual.summary = summarizeTrials(individual.trials);
    individual.status = "evaluated";
    return true;
  };

  root = addIndividual({ config: cloneJson(parent.config), hash: parent.hash || await hashJson(parent.config), generation: 0, parents: [], operator: "parent", rationale: "The published network.", edits: [] });
  byHash.set(root.hash, root);
  for (let t = 0; t < p.trials && !stopped(); t++) await measure(root);
  if (root.status !== "evaluated") {
    onEvent({ type: "done", stopReason: stopReason || "stopped" });
    return finish();
  }
  onEvent({ type: "baseline", individual: publicView(root) });

  for (generation = 1; generation <= p.generations && !stopped(); generation++) {
    const pool = individuals.filter((i) => i.status === "evaluated" && i.alive !== false);
    const ranked = rank(pool.map((i) => i.summary), OBJECTIVES);
    let made = 0;
    let failures = 0;
    while (made < p.offspring && failures < p.maxProposalFailures && !stopped()) {
      const first = pool[tournament(ranked, random)];
      const kind = chooseOperator(first, pool, random);
      let proposal;
      let parents = [first.id];
      try {
        if (kind === "recombine") {
          let second = pool[tournament(ranked, random)];
          for (let k = 0; k < 4 && second.hash === first.hash; k++) second = pool[tournament(ranked, random)];
          if (second.hash === first.hash) throw new EditError("No second parent differs.");
          parents = [first.id, second.id];
          const { edits, picks } = crossoverEdits(first.config, second.config, random);
          if (!edits.length) throw new EditError("The two parents share every text.");
          proposal = { edits, rationale: `Recombined ${first.id} and ${second.id}: ${Object.keys(picks).join(", ")} from ${second.id}.` };
        } else {
          const failuresList = trainFailures(suite, first.trials[first.trials.length - 1]);
          const diagnosis = kind === "mutate" && proposer.diagnose && failuresList.length
            ? await proposer.diagnose({ config: first.config, name: parent.name, failures: failuresList })
            : "";
          proposal = kind === "prune" && proposer.prune
            ? await proposer.prune({ config: first.config, name: parent.name, summary: first.summary })
            : await proposer.mutate({ config: first.config, name: parent.name, failures: failuresList, diagnosis, summary: first.summary });
          if (diagnosis) proposal.diagnosis = diagnosis;
        }
      } catch (error) {
        if (error?.code === "budget_exceeded") { stopReason = "budget"; break; }
        failures += 1;
        onEvent({ type: "proposal_failed", generation, operator: kind, parents, reason: String(error?.message || error) });
        continue;
      }

      let childConfig;
      try {
        childConfig = applyEdits(first.config, proposal.edits);
      } catch (error) {
        failures += 1;
        const rejected = addIndividual({ config: null, hash: null, generation, parents, operator: kind, rationale: proposal.rationale || "", edits: proposal.edits || [], status: "rejected", violations: [{ code: "edit", message: String(error.message || error) }] });
        onEvent({ type: "rejected", individual: publicView(rejected) });
        continue;
      }
      const gate = checkCapabilities(parent.config, childConfig, parent.name);
      if (!gate.ok) {
        failures += 1;
        const rejected = addIndividual({ config: childConfig, hash: await hashJson(childConfig), generation, parents, operator: kind, rationale: proposal.rationale || "", edits: proposal.edits, status: "rejected", violations: gate.violations });
        onEvent({ type: "rejected", individual: publicView(rejected) });
        continue;
      }
      const hash = await hashJson(childConfig);
      if (byHash.has(hash)) {
        failures += 1;
        onEvent({ type: "duplicate", generation, hash, of: byHash.get(hash).id });
        continue;
      }
      const child = addIndividual({ config: childConfig, hash, generation, parents, operator: kind, rationale: proposal.rationale || "", diagnosis: proposal.diagnosis || "", edits: proposal.edits });
      byHash.set(hash, child);
      made += 1;
      for (let t = 0; t < p.trials && !stopped(); t++) await measure(child);
      if (child.status === "evaluated") onEvent({ type: "candidate", individual: publicView(child) });
      else child.status = "incomplete";
    }

    // Extra trials for the front, so a lucky single run does not win.
    await retryFront(individuals, p.frontTrials, measure, stopped, onEvent);

    // Survivors: the best `population` by Pareto rank and crowding.
    const evaluated = individuals.filter((i) => i.status === "evaluated");
    const order = rank(evaluated.map((i) => i.summary), OBJECTIVES);
    const keep = new Set(order.slice(0, p.population).map((entry) => evaluated[entry.index].id));
    for (const individual of evaluated) individual.alive = keep.has(individual.id);
    onEvent({ type: "generation", generation, survivors: [...keep], front: order.filter((e) => e.front === 0).map((e) => evaluated[e.index].id) });
  }
  if (!stopReason) stopReason = "generations";
  return finish();

  function finish() {
    const evaluated = individuals.filter((i) => i.status === "evaluated");
    // Only candidates measured as often as the best-measured one (up to frontTrials) may
    // win, so a single lucky trial cannot beat a repeated measurement.
    const most = Math.min(p.frontTrials, Math.max(0, ...evaluated.map((i) => i.trials.length)));
    let champion = root;
    for (const individual of evaluated) {
      if (individual.trials.length < most) continue;
      const s = individual.summary;
      const c = champion.trials.length >= most ? champion.summary : null;
      if (!c || s.quality > c.quality + 1e-9 || (Math.abs(s.quality - c.quality) < 1e-9 && s.tokens < c.tokens)) champion = individual;
    }
    return { individuals, parentId: root.id, championId: champion.id, stopReason, generations: Math.max(0, generation - 1), params: p, champion, root };
  }
}

/**
 * Give each candidate on the Pareto front up to `target` trials.
 */
async function retryFront(individuals, target, measure, stopped, onEvent) {
  const evaluated = individuals.filter((i) => i.status === "evaluated");
  const order = rank(evaluated.map((i) => i.summary), OBJECTIVES);
  for (const entry of order.filter((e) => e.front === 0)) {
    const individual = evaluated[entry.index];
    while (individual.trials.length < target && !stopped()) {
      if (!await measure(individual)) return;
      onEvent({ type: "retrial", individual: publicView(individual) });
    }
  }
}

/**
 * Choose how to vary a parent: mostly targeted mutation; recombination once there are
 * two different candidates; pruning only for multi-agent networks that already pass most cases.
 */
function chooseOperator(first, pool, random) {
  const agents = (first.config.tools || []).length;
  const distinct = new Set(pool.map((i) => i.hash)).size;
  const roll = random();
  if (agents > 1 && first.summary.passRate >= 0.7 && roll < 0.15) return "prune";
  if (distinct >= 2 && roll < 0.4) return "recombine";
  return "mutate";
}

/**
 * Score the parent and the champion on the held-out cases. Called once, after evolution.
 *
 * :param options: result (from evolve), suite, runCase, trials.
 * :return: {parent, champion} summaries, each with its trials; null fields if the budget ran out.
 */
export async function scoreHoldout({ result, suite, runCase, trials = 3 }) {
  if (!casesFor(suite, "holdout").length) return { parent: null, champion: null, reason: "The suite has no held-out cases." };
  const score = async (individual) => {
    const runs = [];
    for (let t = 0; t < trials; t++) {
      const trial = await evaluateOnce({ config: individual.config, suite, split: "holdout", runCase });
      if (trial.budgetHit) break;
      runs.push(trial);
    }
    return runs.length ? { ...summarizeTrials(runs), trials: runs } : null;
  };
  const parent = await score(result.root);
  const champion = result.champion.id === result.root.id ? parent : await score(result.champion);
  return { parent, champion };
}

/**
 * The parts of an individual the UI and records show (no live objects).
 *
 * :param individual: An individual.
 * :return: Plain JSON.
 */
export function publicView(individual) {
  return {
    id: individual.id,
    hash: individual.hash,
    generation: individual.generation,
    parents: individual.parents,
    operator: individual.operator,
    rationale: individual.rationale,
    diagnosis: individual.diagnosis || "",
    edits: individual.edits,
    status: individual.status,
    violations: individual.violations || [],
    summary: individual.summary,
    trials: individual.trials.length,
    alive: individual.alive !== false,
  };
}
