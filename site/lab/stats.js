// Is the difference real? Small suites on a noisy model need an honest answer, so every
// comparison Lineage reports carries an interval, and the verdict words follow from it.

import { seededRandom } from "./pareto.js";

/**
 * Wilson score interval for a pass rate: sensible for few cases and near 0% or 100%.
 *
 * :param passed: How many passed.
 * :param total: How many ran.
 * :param z: The normal quantile (1.96 for 95%).
 * :return: {rate, lo, hi, passed, total}, or null when nothing ran.
 */
export function wilson(passed, total, z = 1.96) {
  if (!total) return null;
  const p = passed / total;
  const z2 = z * z;
  const centre = (p + z2 / (2 * total)) / (1 + z2 / total);
  const half = (z * Math.sqrt((p * (1 - p)) / total + z2 / (4 * total * total))) / (1 + z2 / total);
  return { rate: p, lo: Math.max(0, centre - half), hi: Math.min(1, centre + half), passed, total };
}

/**
 * Each case's pass rate over the trials it ran in.
 *
 * :param trials: Results of evaluateOnce.
 * :return: Map of case id -> {passed, total, rate}.
 */
export function caseRates(trials) {
  const rates = new Map();
  for (const trial of trials || []) {
    for (const c of trial.cases) {
      const entry = rates.get(c.id) || { passed: 0, total: 0, rate: 0 };
      entry.total += 1;
      if (c.pass) entry.passed += 1;
      entry.rate = entry.passed / entry.total;
      rates.set(c.id, entry);
    }
  }
  return rates;
}

/**
 * Compare two networks on the same cases.
 *
 * The case is the unit: repeated trials of one case are averaged first, since they are not
 * independent evidence about other questions. The interval is a paired bootstrap over
 * cases. The p-value is a paired sign-flip test: exact up to 14 changed cases, sampled above.
 *
 * :param before: Trials of the parent.
 * :param after: Trials of the descendant.
 * :param seed: Seed for the resampling, so the same data gives the same numbers.
 * :return: {cases, before, after, diff, lo, hi, p, better, worse, same, verdict} or null.
 */
export function compareTrials(before, after, { seed = 7, samples = 4000 } = {}) {
  const a = caseRates(before);
  const b = caseRates(after);
  const ids = [...a.keys()].filter((id) => b.has(id));
  if (!ids.length) return null;
  const diffs = ids.map((id) => b.get(id).rate - a.get(id).rate);
  const mean = (list) => list.reduce((sum, x) => sum + x, 0) / list.length;
  const diff = mean(diffs);
  const random = seededRandom(seed);

  const boot = [];
  for (let s = 0; s < samples; s++) {
    let sum = 0;
    for (let i = 0; i < diffs.length; i++) sum += diffs[Math.floor(random() * diffs.length)];
    boot.push(sum / diffs.length);
  }
  boot.sort((x, y) => x - y);
  const lo = boot[Math.floor(samples * 0.025)];
  const hi = boot[Math.min(samples - 1, Math.floor(samples * 0.975))];

  const changed = diffs.filter((d) => Math.abs(d) > 1e-9);
  const observed = Math.abs(changed.reduce((sum, d) => sum + d, 0));
  let p = 1;
  if (changed.length && changed.length <= 14) {
    let extreme = 0;
    const total = 2 ** changed.length;
    for (let mask = 0; mask < total; mask++) {
      let sum = 0;
      for (let i = 0; i < changed.length; i++) sum += mask & (1 << i) ? changed[i] : -changed[i];
      if (Math.abs(sum) >= observed - 1e-9) extreme += 1;
    }
    p = extreme / total;
  } else if (changed.length) {
    let extreme = 1;
    for (let s = 0; s < samples; s++) {
      let sum = 0;
      for (const d of changed) sum += random() < 0.5 ? d : -d;
      if (Math.abs(sum) >= observed - 1e-9) extreme += 1;
    }
    p = extreme / (samples + 1);
  }
  const result = {
    cases: ids.length,
    before: mean(ids.map((id) => a.get(id).rate)),
    after: mean(ids.map((id) => b.get(id).rate)),
    diff,
    lo,
    hi,
    p,
    better: diffs.filter((d) => d > 1e-9).length,
    worse: diffs.filter((d) => d < -1e-9).length,
    same: diffs.length - changed.length,
  };
  return { ...result, verdict: verdictFor(result) };
}

/**
 * Put a comparison into one of four words.
 *
 * :param comparison: {diff, p, lo, hi}.
 * :return: "better", "likely_better", "no_clear_difference" or "worse".
 */
export function verdictFor({ diff, p, lo, hi }) {
  if (diff > 0 && p <= 0.05 && lo > 0) return "better";
  if (diff > 0 && lo >= 0 && p <= 0.25) return "likely_better";
  if (diff < 0 && hi <= 0 && p <= 0.25) return "worse";
  return "no_clear_difference";
}

/** The fewest held-out questions that must improve, with none worse, for "better": 2 / 2^6 = 0.03. */
export const CLEAR_GAINS = 6;

/** What each verdict means, for people. */
export const VERDICT_TEXT = {
  better: "Better: the gain is larger than this suite's noise.",
  likely_better: "Probably better, but the suite is too small to be sure. More held-out cases would settle it.",
  no_clear_difference: "No clear difference: this could be noise.",
  worse: "Worse than the parent on these tests.",
};
