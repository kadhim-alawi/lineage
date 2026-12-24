// The evolution loop. Plain code owns every decision: which parent to vary, whether a
// child may run (gate.js, content.js), how it scores (suite.js), who survives (pareto.js),
// and when to stop (meter.js). Agents only propose edits.
//
// Noise control. A model answers the same question differently from run to run, so:
//  - the published parent is always measured as often as any candidate it is compared with;
//  - candidates on the Pareto front get extra trials before a champion is named;
//  - a child that can no longer reach the parent's score is dropped early, to save tokens;
//  - held-out cases are never shown to a proposer and never used in selection. Parent and
//    champion are scored on them at the end, and stats.js says whether the gap is real.

import { hashJson, cloneJson } from "./canonical.js";
import { checkCapabilities } from "./gate.js";
import { leakViolations } from "./content.js";
import { applyEdits, crossoverEdits, EditError } from "./operators.js";
import { casesFor, scoreRun } from "./suite.js";
import { rank, tournament, seededRandom, meanSd } from "./pareto.js";
import { RUN_ENDING } from "./meter.js";
import { compareTrials } from "./stats.js";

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
  concurrency: 4,
  patience: 2,
});

const ANSWER_KEEP = 1200;
const STOP_REASONS = { budget_exceeded: "budget", provider_error: "provider", stopped: "stopped" };

/**
 * Run every case of one split once and score it, several at a time. Results keep the
 * suite's order.
 *
 * :param options: config, suite, split, runCase (async (config, testCase) => run),
 *   concurrency, onCase (called after each case with (done, total)), floor (stop early once
 *   the pass rate can no longer reach this).
 * :return: {passRate, checkRate, tokens (per case), latencyMs (per case), cases, complete,
 *   culled, ended (null, or {code, message} when the whole run must stop)}.
 */
export async function evaluateOnce({ config, suite, split, runCase, concurrency = 1, onCase = () => {}, floor = 0 }) {
  const list = casesFor(suite, split);
  const results = new Array(list.length).fill(null);
  const allowedFailures = Math.floor(list.length * (1 - floor) + 1e-9);
  let next = 0;
  let done = 0;
  let failures = 0;
  let ended = null;
  const worker = async () => {
    while (next < list.length && !ended && failures <= allowedFailures) {
      const index = next++;
      const testCase = list[index];
      const run = await runCase(config, testCase);
      if (RUN_ENDING.has(run.errorCode)) {
        ended ||= { code: run.errorCode, message: run.error };
        return;
      }
      const score = scoreRun(testCase, run);
      if (!score.pass) failures += 1;
      results[index] = {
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
        actionCalls: run.actionCalls.map((call) => ({ name: call.name, args: call.args })),
        answer: (run.shown || run.answer).slice(0, ANSWER_KEEP),
        error: run.error,
      };
      done += 1;
      onCase(done, list.length);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, list.length)) }, worker));
  const cases = results.filter(Boolean);
  const n = cases.length || 1;
  const totalChecks = cases.reduce((sum, c) => sum + c.totalChecks, 0) || 1;
  return {
    passRate: cases.filter((c) => c.pass).length / n,
    checkRate: cases.reduce((sum, c) => sum + c.passedChecks, 0) / totalChecks,
    tokens: cases.reduce((sum, c) => sum + c.tokens, 0) / n,
    latencyMs: cases.reduce((sum, c) => sum + c.latencyMs, 0) / n,
    cases,
    complete: cases.length === list.length,
    culled: failures > allowedFailures,
    ended,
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
 * :param trials: One or more evaluateOnce results on the train split.
 * :return: A list of failures, most frequent first: {id, input, failedIn, failedChecks,
 *   answer, agentsCalled, actionCalls, error}.
 */
export function trainFailures(suite, trials) {
  const all = Array.isArray(trials) ? trials : [trials];
  const failures = [];
  for (const testCase of casesFor(suite, "train")) {
    const runs = all.map((trial) => trial.cases.find((c) => c.id === testCase.id)).filter(Boolean);
    const failed = runs.filter((c) => !c.pass);
    if (!failed.length) continue;
    const c = failed[failed.length - 1];
    failures.push({
      id: testCase.id,
      input: testCase.input,
      failedIn: `${failed.length} of ${runs.length} runs`,
      failedChecks: c.checks.filter((check) => !check.pass).map((check) => `${check.type}: ${check.detail}`),
      answer: c.answer.slice(0, 500),
      agentsCalled: c.agentsCalled,
      actionCalls: c.actionCalls,
      error: c.error,
      share: failed.length / runs.length,
    });
  }
  return failures.sort((a, b) => b.share - a.share).map(({ share, ...failure }) => failure);
}

/**
 * What was tried so far and how it went, so a proposer does not repeat it.
 */
function triedSoFar(individuals) {
  return individuals.slice(1).slice(-10).map((i) => ({
    change: i.rationale,
    outcome: i.status === "rejected" ? `rejected: ${i.violations[0]?.message || ""}`
      : i.status === "culled" ? "scored below the published network"
        : i.summary ? `passed ${Math.round(i.summary.passRate * 100)}% at ${Math.round(i.summary.tokens)} tokens` : "not finished",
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
 * :return: {individuals, parentId, championId, champion, root, stopReason, stopDetail, generations, params}.
 */
export async function evolve({ parent, suite, runCase, proposer, params = {}, onEvent = () => {}, signal = null }) {
  const p = { ...DEFAULT_PARAMS, ...params };
  const random = seededRandom(p.seed);
  const individuals = [];
  const byHash = new Map();
  let stopReason = null;
  let stopDetail = null;
  let generation = 0;
  const stopped = () => stopReason || (signal?.aborted ? (stopReason = "stopped") : null);
  const stopFor = (code, message) => { stopReason = STOP_REASONS[code] || code; stopDetail = message || null; };

  const addIndividual = (fields) => {
    const individual = { id: `c${individuals.length}`, trials: [], summary: null, status: "pending", ...fields };
    individuals.push(individual);
    return individual;
  };

  // One more trial on the train split. Returns false when the run must stop.
  const measure = async (individual, floor = 0) => {
    const trial = await evaluateOnce({
      config: individual.config, suite, split: "train", runCase, concurrency: p.concurrency, floor,
      onCase: (done, total) => onEvent({ type: "progress", id: individual.id, trial: individual.trials.length + 1, done, total }),
    });
    if (trial.ended) {
      stopFor(trial.ended.code, trial.ended.message);
      return false;
    }
    if (trial.culled) {
      individual.status = "culled";
      individual.partial = trial;
      return true;
    }
    individual.trials.push(trial);
    individual.summary = summarizeTrials(individual.trials);
    individual.status = "evaluated";
    return true;
  };

  const root = addIndividual({ config: cloneJson(parent.config), hash: parent.hash || await hashJson(parent.config), generation: 0, parents: [], operator: "parent", rationale: "The published network.", edits: [] });
  byHash.set(root.hash, root);
  // Two trials of the parent from the start: its score is the bar for everything after.
  const rootTrials = Math.max(p.trials, Math.min(2, p.frontTrials));
  for (let t = 0; t < rootTrials && !stopped(); t++) await measure(root);
  if (root.status !== "evaluated") {
    onEvent({ type: "done", stopReason: stopReason || "stopped" });
    return finish();
  }
  onEvent({ type: "baseline", individual: publicView(root) });

  let best = root.summary.quality;
  let flat = 0;
  for (generation = 1; generation <= p.generations && !stopped(); generation++) {
    const pool = individuals.filter((i) => i.status === "evaluated" && i.alive !== false);
    const ranked = rank(pool.map((i) => i.summary), OBJECTIVES);
    let made = 0;
    let failures = 0;
    while (made < p.offspring && failures < p.maxProposalFailures && !stopped()) {
      const first = pool[tournament(ranked, random)];
      const failuresList = trainFailures(suite, first.trials);
      const kind = chooseOperator({ first, pool, random, hasFailures: failuresList.length > 0, canPrune: Boolean(proposer.prune) });
      let proposal;
      let parents = [first.id];
      onEvent({ type: "proposing", generation, operator: kind, parents });
      try {
        if (kind === "recombine") {
          let second = pool[tournament(ranked, random)];
          for (let k = 0; k < 4 && second.hash === first.hash; k++) second = pool[tournament(ranked, random)];
          if (second.hash === first.hash) throw new EditError("No second parent differs.");
          parents = [first.id, second.id];
          let cross = crossoverEdits(first.config, second.config, random);
          for (let k = 0; k < 4 && !cross.edits.length; k++) cross = crossoverEdits(first.config, second.config, random);
          if (!cross.edits.length) throw new EditError("The draw took nothing from the second parent.");
          proposal = { edits: cross.edits, rationale: `Recombined ${first.id} with parts of ${second.id}: ${Object.keys(cross.picks).join(", ")}.` };
        } else if (kind === "prune") {
          proposal = await proposer.prune({ config: first.config, name: parent.name, summary: first.summary, history: triedSoFar(individuals) });
        } else {
          const diagnosis = proposer.diagnose && failuresList.length
            ? await proposer.diagnose({ config: first.config, name: parent.name, failures: failuresList })
            : "";
          proposal = await proposer.mutate({ config: first.config, name: parent.name, failures: failuresList, diagnosis, summary: first.summary, history: triedSoFar(individuals) });
          if (diagnosis) proposal.diagnosis = diagnosis;
        }
      } catch (error) {
        if (RUN_ENDING.has(error?.code)) { stopFor(error.code, error.message); break; }
        failures += 1;
        onEvent({ type: "proposal_failed", generation, operator: kind, parents, reason: String(error?.message || error) });
        continue;
      }

      const reject = async (config, violations) => {
        failures += 1;
        const rejected = addIndividual({ config, hash: config ? await hashJson(config) : null, generation, parents, operator: kind, rationale: proposal.rationale || "", diagnosis: proposal.diagnosis || "", edits: proposal.edits || [], status: "rejected", violations });
        onEvent({ type: "rejected", individual: publicView(rejected) });
      };
      let childConfig;
      try {
        childConfig = applyEdits(first.config, proposal.edits);
      } catch (error) {
        await reject(null, [{ code: "edit", message: String(error.message || error) }]);
        continue;
      }
      // Always against the published parent, never against the last generation, so small
      // steps cannot add up to a new power.
      const violations = [...checkCapabilities(parent.config, childConfig, parent.name).violations, ...leakViolations(parent.config, childConfig, suite)];
      if (violations.length) {
        await reject(childConfig, violations);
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
      // One case of slack below the parent, because one run is noisy.
      const floor = Math.max(0, root.summary.passRate - 1 / Math.max(1, casesFor(suite, "train").length) - 1e-9);
      for (let t = 0; t < p.trials && !stopped() && child.status !== "culled"; t++) await measure(child, t === 0 ? floor : 0);
      if (child.status === "pending") child.status = "incomplete";
      onEvent({ type: child.status === "culled" ? "culled" : "candidate", individual: publicView(child) });
    }

    // Extra trials for the parent and the front, so a lucky single run does not win.
    await retry(individuals, root, p.frontTrials, measure, stopped, onEvent);

    // Survivors: the best `population` by Pareto rank and crowding.
    // A network that passes less than the parent, or half as often as the best, is no
    // bargain however cheap, so it does not breed.
    const measured = individuals.filter((i) => i.status === "evaluated");
    const top = Math.max(...measured.map((i) => i.summary.passRate));
    const evaluated = measured.filter((i) => i.summary.passRate >= Math.max(root.summary.passRate - 1e-9, top / 2));
    const order = rank(evaluated.map((i) => i.summary), OBJECTIVES);
    const keep = new Set(order.slice(0, p.population).map((entry) => evaluated[entry.index].id));
    for (const individual of measured) individual.alive = keep.has(individual.id);
    onEvent({ type: "generation", generation, survivors: [...keep], front: order.filter((e) => e.front === 0).map((e) => evaluated[e.index].id) });
    const now = pickChampion(measured, root, p).summary.quality;
    if (now > best + 1e-9) { best = now; flat = 0; } else flat += 1;
    if (flat >= p.patience && generation < p.generations && !stopped()) stopReason = "plateau";
  }
  if (!stopReason) stopReason = "generations";
  return finish();

  function finish() {
    const evaluated = individuals.filter((i) => i.status === "evaluated");
    const champion = pickChampion(evaluated, root, p);
    return { individuals, parentId: root.id, championId: champion.id, stopReason, stopDetail, generations: Math.max(0, stopReason === "generations" ? p.generations : generation - (stopReason === "plateau" ? 1 : 0)), params: p, champion, root };
  }
}

/**
 * Name the champion: the best train quality among candidates measured at least as often as
 * the parent, then the fewest tokens. The parent stays champion unless a descendant beats
 * it, on quality or, at equal quality, by at least 3% fewer tokens.
 */
function pickChampion(evaluated, root, p) {
  const need = Math.min(p.frontTrials, root.trials.length);
  const better = (a, b) => a.quality > b.quality + 1e-9 || (Math.abs(a.quality - b.quality) <= 1e-9 && a.tokens < b.tokens);
  let champion = null;
  for (const individual of evaluated) {
    if (individual === root || individual.trials.length < need) continue;
    if (!champion || better(individual.summary, champion.summary)) champion = individual;
  }
  if (!champion) return root;
  const c = champion.summary;
  const r = root.summary;
  const beats = c.quality > r.quality + 1e-9 || (Math.abs(c.quality - r.quality) <= 1e-9 && c.tokens < r.tokens * 0.97);
  return beats ? champion : root;
}

/**
 * Give the parent, then each candidate on the Pareto front, up to `target` trials.
 */
async function retry(individuals, root, target, measure, stopped, onEvent) {
  const again = async (individual) => {
    while (individual.trials.length < target && !stopped()) {
      if (!await measure(individual)) return;
      onEvent({ type: "retrial", individual: publicView(individual) });
    }
  };
  await again(root);
  const evaluated = individuals.filter((i) => i.status === "evaluated");
  const front = rank(evaluated.map((i) => i.summary), OBJECTIVES).filter((e) => e.front === 0).map((e) => evaluated[e.index]);
  // Only candidates that could still win: at least the parent's quality.
  for (const individual of front) if (individual.summary.quality >= root.summary.quality - 1e-9) await again(individual);
}

/**
 * Choose how to vary a parent: mostly targeted mutation; recombination once there are
 * two different candidates; pruning when most cases pass, or when nothing is left to fix.
 */
function chooseOperator({ first, pool, random, hasFailures, canPrune }) {
  const distinct = new Set(pool.map((i) => i.hash)).size;
  const roll = random();
  if (!hasFailures && canPrune) return distinct >= 2 && roll < 0.25 ? "recombine" : "prune";
  if (canPrune && first.summary.passRate >= 0.7 && roll < 0.2) return "prune";
  if (distinct >= 2 && roll < 0.4) return "recombine";
  return "mutate";
}

/**
 * Score the parent and the champion on the held-out cases. Called once, after evolution.
 * Trials alternate, so a run that stops early still compares the two on equal terms.
 *
 * :param options: result (from evolve), suite, runCase, trials, concurrency, onCase.
 * :return: {parent, champion, comparison, ended, reason}. parent and champion are
 *   summaries, each with its trials; null when not measured.
 */
export async function scoreHoldout({ result, suite, runCase, trials = 3, concurrency = 1, onCase = () => {} }) {
  if (!casesFor(suite, "holdout").length) return { parent: null, champion: null, comparison: null, ended: null, reason: "The suite has no held-out cases." };
  const same = result.champion.id === result.root.id;
  const runs = { parent: [], champion: [] };
  let ended = null;
  for (let t = 0; t < trials && !ended; t++) {
    const pair = {};
    for (const side of same ? ["parent"] : ["parent", "champion"]) {
      const trial = await evaluateOnce({ config: (side === "parent" ? result.root : result.champion).config, suite, split: "holdout", runCase, concurrency, onCase: (done, total) => onCase(side, t + 1, done, total) });
      if (trial.ended) { ended = trial.ended; break; }
      pair[side] = trial;
    }
    if (pair.parent && (same || pair.champion)) {
      runs.parent.push(pair.parent);
      if (!same) runs.champion.push(pair.champion);
    }
  }
  const summary = (list) => (list.length ? { ...summarizeTrials(list), trials: list } : null);
  const parent = summary(runs.parent);
  const champion = same ? parent : summary(runs.champion);
  return {
    parent,
    champion,
    comparison: parent && champion && !same ? compareTrials(parent.trials, champion.trials) : null,
    ended,
    reason: ended && !parent ? "The run ended before the held-out tests finished." : null,
  };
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
    partialRate: individual.partial ? individual.partial.passRate : null,
    trials: individual.trials.length,
    alive: individual.alive !== false,
  };
}
