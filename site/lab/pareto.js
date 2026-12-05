// Multi-objective selection in the style of NSGA-II: rank candidates into Pareto fronts,
// then prefer less crowded points within a front.
//
// An objective is {key, direction}: direction "max" or "min". A candidate dominates
// another when it is no worse on every objective and better on at least one.

/**
 * Whether a dominates b.
 *
 * :param a: Values by key.
 * :param b: Values by key.
 * :param objectives: [{key, direction}].
 * :return: True when a dominates b.
 */
export function dominates(a, b, objectives) {
  let better = false;
  for (const { key, direction } of objectives) {
    const x = direction === "max" ? a[key] : -a[key];
    const y = direction === "max" ? b[key] : -b[key];
    if (x < y) return false;
    if (x > y) better = true;
  }
  return better;
}

/**
 * Sort points into fronts: front 0 is dominated by nothing, front 1 only by front 0, and so on.
 *
 * :param points: Values by key, one per candidate.
 * :param objectives: [{key, direction}].
 * :return: A list of fronts, each a list of indexes into points.
 */
export function nondominatedSort(points, objectives) {
  const dominatedBy = points.map(() => 0);
  const dominatesList = points.map(() => []);
  const fronts = [[]];
  for (let i = 0; i < points.length; i++) {
    for (let j = 0; j < points.length; j++) {
      if (i === j) continue;
      if (dominates(points[i], points[j], objectives)) dominatesList[i].push(j);
      else if (dominates(points[j], points[i], objectives)) dominatedBy[i] += 1;
    }
    if (dominatedBy[i] === 0) fronts[0].push(i);
  }
  let current = 0;
  while (fronts[current].length) {
    const next = [];
    for (const i of fronts[current]) {
      for (const j of dominatesList[i]) {
        dominatedBy[j] -= 1;
        if (dominatedBy[j] === 0) next.push(j);
      }
    }
    current += 1;
    fronts.push(next);
  }
  fronts.pop();
  return fronts;
}

/**
 * Crowding distance of each point in one front. Boundary points get Infinity.
 *
 * :param points: All points.
 * :param front: Indexes of the points in this front.
 * :param objectives: [{key, direction}].
 * :return: Map of index -> distance.
 */
export function crowdingDistance(points, front, objectives) {
  const distance = new Map(front.map((i) => [i, 0]));
  if (front.length <= 2) {
    for (const i of front) distance.set(i, Infinity);
    return distance;
  }
  for (const { key } of objectives) {
    const sorted = [...front].sort((a, b) => points[a][key] - points[b][key]);
    const lo = points[sorted[0]][key];
    const hi = points[sorted[sorted.length - 1]][key];
    distance.set(sorted[0], Infinity);
    distance.set(sorted[sorted.length - 1], Infinity);
    if (hi === lo) continue;
    for (let k = 1; k < sorted.length - 1; k++) {
      const gap = (points[sorted[k + 1]][key] - points[sorted[k - 1]][key]) / (hi - lo);
      distance.set(sorted[k], distance.get(sorted[k]) + gap);
    }
  }
  return distance;
}

/**
 * Rank every point: front number, then crowding distance (larger is better).
 *
 * :param points: Values by key.
 * :param objectives: [{key, direction}].
 * :return: A list of {index, front, crowding}, best first.
 */
export function rank(points, objectives) {
  const fronts = nondominatedSort(points, objectives);
  const ranked = [];
  fronts.forEach((front, frontIndex) => {
    const crowding = crowdingDistance(points, front, objectives);
    for (const index of front) ranked.push({ index, front: frontIndex, crowding: crowding.get(index) });
  });
  ranked.sort((a, b) => a.front - b.front || b.crowding - a.crowding || a.index - b.index);
  return ranked;
}

/**
 * Pick the best k points by rank.
 *
 * :param points: Values by key.
 * :param objectives: [{key, direction}].
 * :param k: How many to keep.
 * :return: Indexes of the kept points, best first.
 */
export function selectBest(points, objectives, k) {
  return rank(points, objectives).slice(0, k).map((entry) => entry.index);
}

/**
 * Binary tournament: draw two at random, keep the better ranked.
 *
 * :param ranked: Output of rank().
 * :param random: Function returning [0, 1).
 * :return: The winner's index into points.
 */
export function tournament(ranked, random) {
  const a = ranked[Math.floor(random() * ranked.length)];
  const b = ranked[Math.floor(random() * ranked.length)];
  if (a.front !== b.front) return a.front < b.front ? a.index : b.index;
  return a.crowding >= b.crowding ? a.index : b.index;
}

/**
 * A seeded random number generator (mulberry32), so runs can be replayed.
 *
 * :param seed: An integer.
 * :return: A function returning [0, 1).
 */
export function seededRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Mean and sample standard deviation.
 *
 * :param values: Numbers.
 * :return: {mean, sd, n}.
 */
export function meanSd(values) {
  const n = values.length;
  if (!n) return { mean: 0, sd: 0, n: 0 };
  const mean = values.reduce((a, b) => a + b, 0) / n;
  const sd = n > 1 ? Math.sqrt(values.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1)) : 0;
  return { mean, sd, n };
}
