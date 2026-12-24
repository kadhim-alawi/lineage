// The lab's charts, drawn as SVG with DOM calls. The parent is always blue and the chosen
// descendant always orange; everything else is neutral, and every state also has a shape
// or a label, so no meaning rests on color alone.

import { h, s, pct, num, compact } from "./dom.js";
import { rank } from "./pareto.js";
import { OBJECTIVES } from "./evolve.js";

/** Small screens get smaller drawings, so their text stays readable. */
const narrow = () => globalThis.innerWidth < 640;

function role(i, championId) {
  if (i.operator === "parent") return "parent";
  if (i.id === championId) return "champ";
  return i.status === "rejected" ? "rejected" : i.status === "culled" ? "culled" : "other";
}

function describe(i, championId) {
  const what = { parent: "the published network", champ: "the chosen descendant", rejected: "rejected before it ran", culled: "dropped early, it scored below the parent", other: "" }[role(i, championId)];
  const score = i.summary ? `${pct(i.summary.passRate)} of tests at ${num(i.summary.tokens)} tokens per test` : i.violations?.[0]?.message || "";
  return [i.id, what, score].filter(Boolean).join(", ");
}

const pick = (i, onSelect) => ({
  tabindex: "0", role: "button", "data-k": `${i.id}`, onclick: () => onSelect(i.id),
  onkeydown: (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onSelect(i.id); } },
});

/**
 * Family tree: one row per generation, the parent on top, a line from each child to what it
 * was bred from.
 */
export function familyTree(items, championId, selected, onSelect) {
  const generations = new Map();
  for (const i of [...items].sort((a, b) => Number(a.id.slice(1)) - Number(b.id.slice(1)))) {
    if (!generations.has(i.generation)) generations.set(i.generation, []);
    generations.get(i.generation).push(i);
  }
  const rows = [...generations.entries()].sort((a, b) => a[0] - b[0]);
  const widest = Math.max(...rows.map(([, list]) => list.length));
  const W = Math.max(narrow() ? 300 : 460, widest * 58 + 40);
  const step = 98;
  const H = rows.length * step - 14;
  const at = new Map();
  rows.forEach(([, list], row) => list.forEach((i, k) => at.set(i.id, { x: 20 + ((k + 0.5) * (W - 40)) / list.length, y: 30 + row * step })));
  const svg = s("svg", { viewBox: `0 0 ${W} ${H}`, width: W, height: H, role: "group", "aria-label": `Family tree: ${items.length} networks over ${rows.length} generations` });
  // The line of descent of the champion, drawn heavier.
  const line = new Set();
  for (let id = championId; id;) { const i = items.find((item) => item.id === id); line.add(id); id = i?.parents?.[0]; }
  for (const i of items) {
    (i.parents || []).forEach((p, n) => {
      const a = at.get(p);
      const b = at.get(i.id);
      if (!a || !b) return;
      const main = n === 0 && championId && line.has(i.id) && line.has(p);
      const mid = (a.y + b.y) / 2 + 10;
      svg.append(s("path", { d: `M${a.x} ${a.y + 40}C${a.x} ${mid} ${b.x} ${mid} ${b.x} ${b.y - 18}`, class: `edge${main ? " main" : ""}${i.status === "rejected" ? " cut" : ""}` }));
    });
  }
  for (const i of items) {
    const { x, y } = at.get(i.id);
    const kind = role(i, championId);
    const label = i.summary ? pct(i.summary.passRate) : "";
    svg.append(s("g", { ...pick(i, onSelect), class: `node ${kind}${i.id === selected ? " sel" : ""}${i.alive ? "" : " old"}`, "aria-label": describe(i, championId), "aria-pressed": String(i.id === selected) },
      s("title", {}, describe(i, championId)),
      s("circle", { cx: x, cy: y, r: 23, class: "hit" }),
      s("circle", { cx: x, cy: y, r: 18, class: "disc" }),
      kind === "rejected" ? s("path", { d: `M${x - 6} ${y - 6}l12 12m0 -12l-12 12`, class: "cross" })
        : kind === "culled" ? s("path", { d: `M${x - 7} ${y}h14`, class: "dash" })
          : s("text", { x, y: y + 4.5, "text-anchor": "middle", class: "score" }, label),
      s("text", { x, y: y + 34, "text-anchor": "middle", class: "name" }, kind === "parent" ? "published" : kind === "champ" ? `${i.id}, best` : i.id)));
  }
  return h("div", { class: "scroll", "data-scroll": "tree" }, svg);
}

/**
 * Score against cost for every measured candidate.
 */
export function scatter(items, championId, selected, onSelect) {
  const W = narrow() ? 320 : 460;
  const H = narrow() ? 270 : 330;
  const L = 46;
  const R = 18;
  const T = 16;
  const B = 44;
  const measured = items.filter((i) => i.status === "evaluated" && i.summary);
  const svg = s("svg", { viewBox: `0 0 ${W} ${H}`, class: "scatter", role: "group", "aria-label": `Tests passed against tokens per test, ${measured.length} networks` });
  if (!measured.length) return svg;
  const xs = measured.map((i) => i.summary.tokens);
  const hi = Math.max(...xs) * 1.12;
  const lo = Math.max(0, Math.min(...xs) * 0.85);
  const x = (v) => L + ((v - lo) / (hi - lo || 1)) * (W - L - R);
  const y = (v) => T + (1 - v) * (H - T - B);
  for (const v of [0, 0.25, 0.5, 0.75, 1]) svg.append(s("line", { x1: L, x2: W - R, y1: y(v), y2: y(v), class: v ? "grid" : "base" }), s("text", { x: L - 8, y: y(v) + 4, "text-anchor": "end", class: "tick" }, pct(v)));
  for (const f of [0.08, 0.5, 0.92]) { const v = lo + f * (hi - lo); svg.append(s("text", { x: x(v), y: H - B + 18, "text-anchor": "middle", class: "tick" }, compact(v))); }
  svg.append(s("text", { x: L + (W - L - R) / 2, y: H - 6, "text-anchor": "middle", class: "tick" }, "Tokens per test (fewer is better)"));
  // The best trade-offs: nothing else is both cheaper and better.
  const front = rank(measured.map((i) => i.summary), OBJECTIVES).filter((e) => e.front === 0).map((e) => measured[e.index]).sort((a, b) => a.summary.tokens - b.summary.tokens);
  if (front.length > 1) svg.append(s("path", { d: front.map((i, k) => (k ? `H${x(i.summary.tokens)}V${y(i.summary.passRate)}` : `M${x(i.summary.tokens)} ${y(i.summary.passRate)}`)).join(""), class: "front" }));
  const order = { other: 0, parent: 1, champ: 2 };
  for (const i of [...measured].sort((a, b) => order[role(a, championId)] - order[role(b, championId)])) {
    const cx = x(i.summary.tokens);
    const cy = y(i.summary.passRate);
    const kind = role(i, championId);
    const flip = cx > W - 140;
    svg.append(s("g", { ...pick(i, onSelect), "data-k": `dot-${i.id}`, class: `dot ${kind}${i.id === selected ? " sel" : ""}`, "aria-label": describe(i, championId), "aria-pressed": String(i.id === selected) },
      s("title", {}, describe(i, championId)),
      s("circle", { cx, cy, r: 14, class: "hit" }),
      s("circle", { cx, cy, r: kind === "other" ? 5 : 8, class: "disc" }),
      kind === "other" ? null : s("text", { x: cx + (flip ? -13 : 13), y: cy + (kind === "parent" ? 18 : -9), "text-anchor": flip ? "end" : "start", class: "name" }, kind === "parent" ? "published" : "best descendant")));
  }
  return svg;
}

/**
 * Before and after with 95% intervals: one row per network, on one 0 to 100% axis.
 *
 * :param rows: [{label, kind: "parent"|"champ", rate, lo, hi}].
 */
export function intervals(rows, caption) {
  const W = narrow() ? 320 : 560;
  const L = narrow() ? 92 : 128;
  const R = 58;
  const step = 38;
  const H = rows.length * step + 26;
  const x = (v) => L + v * (W - L - R);
  const svg = s("svg", { viewBox: `0 0 ${W} ${H}`, class: "intervals", role: "img", "aria-label": `${caption}. ${rows.map((r) => `${r.label}: ${pct(r.rate)}, 95% interval ${pct(r.lo)} to ${pct(r.hi)}`).join(". ")}` });
  for (const v of [0, 0.5, 1]) svg.append(s("line", { x1: x(v), x2: x(v), y1: 4, y2: H - 22, class: "grid" }), s("text", { x: x(v), y: H - 6, "text-anchor": "middle", class: "tick" }, pct(v)));
  rows.forEach((r, k) => {
    const y = 22 + k * step;
    svg.append(s("text", { x: 0, y: y + 5, class: "name" }, r.label),
      s("g", { class: r.kind }, s("title", {}, `${r.label}: ${pct(r.rate)}, 95% interval ${pct(r.lo)} to ${pct(r.hi)}`),
        s("line", { x1: x(r.lo), x2: x(r.hi), y1: y, y2: y, class: "span" }),
        s("circle", { cx: x(r.rate), cy: y, r: 8, class: "disc" })),
      s("text", { x: W, y: y + 6, "text-anchor": "end", class: "value" }, pct(r.rate)));
  });
  return svg;
}
