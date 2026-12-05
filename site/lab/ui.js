// The lab's interface. It renders from lab.state and calls the lab's methods; it holds no
// results of its own. Every text goes in with textContent and every chart is built with
// DOM calls, so the page works under Trusted Types and a strict Content-Security-Policy.

import { casesFor } from "./suite.js";
import { lineDiff } from "./operators.js";
import { rank } from "./pareto.js";
import { OBJECTIVES } from "./evolve.js";

const SVG = "http://www.w3.org/2000/svg";

/**
 * Make an element. Attributes starting with "on" become listeners; children may be
 * strings, nodes, arrays, or null.
 */
export function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs || {})) {
    if (value === null || value === undefined || value === false) continue;
    if (key.startsWith("on") && typeof value === "function") el.addEventListener(key.slice(2), value);
    else if (key === "class") el.className = value;
    else if (key === "text") el.textContent = value;
    else el.setAttribute(key, value === true ? "" : String(value));
  }
  append(el, children);
  return el;
}

/** Replace an element's children; nulls are skipped and arrays flattened. */
function fill(el, ...children) {
  el.replaceChildren();
  append(el, children);
}

function append(el, children) {
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false) continue;
    el.append(typeof child === "string" || typeof child === "number" ? document.createTextNode(String(child)) : child);
  }
}

function s(tag, attrs = {}, ...children) {
  const el = document.createElementNS(SVG, tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === null || value === undefined) continue;
    if (key.startsWith("on") && typeof value === "function") el.addEventListener(key.slice(2), value);
    else el.setAttribute(key, String(value));
  }
  for (const child of children.flat()) if (child) el.append(typeof child === "string" ? document.createTextNode(child) : child);
  return el;
}

const pct = (x) => (x === null || x === undefined ? "—" : `${Math.round(x * 100)}%`);
const num = (x) => (x === null || x === undefined ? "—" : Math.round(x).toLocaleString("en-US"));
const short = (hash) => (hash ? `${hash.slice(7, 15)}…` : "—");

/**
 * Save text as a file the visitor downloads.
 */
function download(name, text) {
  const url = URL.createObjectURL(new Blob([text], { type: "application/json" }));
  const link = h("a", { href: url, download: name });
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export class LabView {
  constructor(root) {
    this.root = root;
    this.lab = null;
    this.selected = null;
    this.pendingConsent = null;
  }

  /**
   * Build the fixed parts once, then render.
   *
   * :param lab: The Lab.
   * :param demos: [{label, url}] quick targets.
   */
  attach(lab, demos) {
    this.lab = lab;
    this.demos = demos;
    const r = this.root;
    fill(r, );

    this.modelLine = h("p", { class: "model-line", role: "status" });
    this.notice = h("p", { class: "notice", role: "status", "aria-live": "polite" });
    this.error = h("p", { class: "error", role: "alert" });

    // Step 1: target.
    this.urlInput = h("input", { id: "target-url", type: "url", required: true, placeholder: "https://site.example/network_name", autocomplete: "url", spellcheck: "false", "aria-describedby": "target-help" });
    this.loadButton = h("button", { type: "submit", class: "primary" }, "Load network");
    this.consentSlot = h("div", { id: "consent-slot" });
    this.targetSummary = h("div", { id: "target-summary" });
    const targetForm = h("form", { id: "target-form", class: "url-row", onsubmit: (event) => { event.preventDefault(); this.load(this.urlInput.value); } },
      h("label", { for: "target-url", class: "sr-only" }, "Network URL"), this.urlInput, this.loadButton);
    const demoRow = h("p", { class: "demo-row" }, "Try: ", demos.map((demo, i) => [i ? " · " : "", h("button", { type: "button", class: "link", onclick: () => { this.urlInput.value = demo.url; this.load(demo.url); } }, demo.label)]));

    // Step 2: tests.
    this.suiteArea = h("div", { id: "suite-area" });
    this.suiteFile = h("input", { id: "suite-file", type: "file", accept: ".json,application/json", class: "sr-only", onchange: () => this.uploadSuite() });
    this.draftButton = h("button", { type: "button", onclick: () => this.run(() => this.lab.draftSuite()) }, "Draft tests with Lineage's examiner");

    // Step 3: model and budget.
    this.budgetInput = h("input", { id: "budget", type: "number", min: "10000", max: "5000000", step: "10000", value: String(lab.state.budgetTokens), onchange: () => { this.lab.state.budgetTokens = Math.max(10000, Number(this.budgetInput.value) || 400000); this.render(); } });
    this.generationsInput = h("select", { id: "generations", onchange: () => this.setParam("generations", this.generationsInput.value) }, [1, 2, 3, 4, 5, 6].map((n) => h("option", { value: String(n), selected: n === lab.state.params.generations }, String(n))));
    this.offspringInput = h("select", { id: "offspring", onchange: () => this.setParam("offspring", this.offspringInput.value) }, [2, 3, 4, 6].map((n) => h("option", { value: String(n), selected: n === lab.state.params.offspring }, String(n))));
    this.estimateLine = h("p", { class: "estimate" });
    this.baselineButton = h("button", { type: "button", onclick: () => this.run(() => this.lab.measureBaseline()) }, "Measure baseline");
    this.evolveButton = h("button", { type: "button", class: "primary", onclick: () => this.run(() => this.lab.evolve()) }, "Evolve");
    this.stopButton = h("button", { type: "button", class: "danger", onclick: () => this.lab.stop() }, "Stop");
    this.meter = h("div", { class: "meter", role: "progressbar", "aria-label": "Token budget used", "aria-valuemin": "0", "aria-valuemax": "100" }, h("span"));
    this.meterText = h("p", { class: "meter-text" });

    // Step 4: run view.
    this.chartPareto = h("figure", { class: "chart" });
    this.chartTree = h("figure", { class: "chart" });
    this.nodeDetail = h("div", { class: "node-detail", "aria-live": "polite" });
    this.log = h("ol", { class: "log", "aria-label": "Run log" });

    // Step 5: results.
    this.results = h("div", { id: "results-area" });

    const step = (n, title, ...body) => h("section", { class: "step card", "aria-labelledby": `step-${n}` }, h("h2", { id: `step-${n}` }, h("span", { class: "step-n", "aria-hidden": "true" }, String(n)), title), ...body);
    r.append(
      this.modelLine,
      step(1, "Choose a published network",
        h("p", { id: "target-help", class: "help" }, "Paste a network URL: the folder that holds the site's agent-manifest.json, then the network's name. Lineage asks before it contacts the site, and reads only its public files."),
        targetForm, demoRow, this.consentSlot, this.targetSummary),
      step(2, "Tests", this.suiteArea),
      step(3, "Model, budget and run",
        h("div", { class: "controls" },
          h("label", {}, "Token budget", this.budgetInput),
          h("label", {}, "Generations", this.generationsInput),
          h("label", {}, "Children per generation", this.offspringInput)),
        this.estimateLine,
        h("div", { class: "buttons" }, this.baselineButton, this.evolveButton, this.stopButton),
        this.meter, this.meterText, this.notice, this.error),
      step(4, "Evolution",
        h("div", { class: "charts" }, this.chartPareto, this.chartTree),
        this.nodeDetail,
        h("details", { class: "log-wrap" }, h("summary", {}, "Run log"), this.log)),
      step(5, "Results and export", this.results),
    );
    lab.addEventListener("change", () => this.render());
    this.render();
  }

  prefill(url) {
    if (!this.urlInput.value) this.urlInput.value = url;
  }

  setParam(key, value) {
    this.lab.state.params = { ...this.lab.state.params, [key]: Number(value) };
    this.render();
  }

  async run(fn) {
    try {
      await fn();
    } catch (error) {
      console.error(error);
      if (!this.lab.state.error) this.lab.update({ error: String(error?.message || error) });
    }
  }

  async load(url) {
    await this.run(async () => {
      const result = await this.lab.loadTarget(url);
      if (result?.ok === false) return;
      this.selected = null;
    });
  }

  async uploadSuite() {
    const file = this.suiteFile.files?.[0];
    if (!file) return;
    try {
      const suite = JSON.parse(await file.text());
      const result = this.lab.setSuite(suite, `uploaded file ${file.name}`);
      if (!result.ok) this.lab.update({ error: "The suite file has problems; see the list under Tests." });
    } catch {
      this.lab.update({ error: "That file is not valid JSON." });
    }
    this.suiteFile.value = "";
  }

  /**
   * Show a consent card in the lab and wait for the visitor's answer. Nothing is fetched
   * until they choose. Called by the loader through the lab.
   *
   * :param info: {origin, purpose, url}.
   * :return: "allow" or "decline".
   */
  askConsent(info) {
    return new Promise((resolve) => {
      const host = new URL(info.origin).host;
      const answer = (value) => {
        card.remove();
        this.urlInput.focus();
        resolve(value);
      };
      const title = h("h3", { id: "consent-title", tabindex: "-1" }, `Contact ${host}?`);
      const card = h("div", { class: "consent", role: "group", "aria-labelledby": "consent-title" },
        title,
        h("p", {}, info.purpose),
        h("dl", {},
          h("dt", {}, "Site"), h("dd", {}, info.origin),
          h("dt", {}, "First request"), h("dd", {}, info.url),
          h("dt", {}, "Sent"), h("dd", {}, "Nothing but the request itself: no key, no cookies, no data about you.")),
        h("div", { class: "buttons" },
          h("button", { type: "button", class: "primary", onclick: () => answer("allow") }, `Allow ${host}`),
          h("button", { type: "button", onclick: () => answer("decline") }, "Don't contact it")));
      fill(this.consentSlot, card);
      title.focus();
    });
  }

  render() {
    if (!this.lab) return;
    const st = this.lab.state;
    const model = this.lab.modelSource();
    fill(this.modelLine, model.ready
      ? h("span", {}, "Model: ", h("strong", {}, model.modelName), ` via ${model.routerHost}. Test runs and Lineage's own agents use this model and your key.`)
      : h("span", { class: "warn" }, model.reason));

    this.notice.textContent = st.notice || "";
    this.error.textContent = st.error || "";
    this.loadButton.disabled = st.busy;
    this.renderTarget(st);
    this.renderSuite(st, model);
    this.renderControls(st, model);
    this.renderRun(st);
    this.renderResults(st);
  }

  renderTarget(st) {
    const t = st.target;
    if (!t) {
      fill(this.targetSummary, );
      return;
    }
    const sf = t.surface;
    const lint = st.lint;
    fill(this.targetSummary, 
      h("dl", { class: "facts" },
        h("dt", {}, "Network"), h("dd", {}, h("code", {}, t.name), ` from ${new URL(t.base).host}`),
        h("dt", {}, "Front agent"), h("dd", {}, h("code", {}, sf.front_man)),
        h("dt", {}, "Agents"), h("dd", {}, sf.agents.join(", ")),
        h("dt", {}, "Calls other sites"), h("dd", {}, sf.external_networks.length ? sf.external_networks.join(", ") : "none"),
        h("dt", {}, "MCP servers"), h("dd", {}, sf.mcp_servers.length ? sf.mcp_servers.join(", ") : "none"),
        h("dt", {}, "SHA-256"), h("dd", {}, h("code", { title: t.hash }, short(t.hash)))),
      h("p", { class: "help" }, "Evolution may change this network's instructions and descriptions. It can never add an agent, a site, an MCP server, a tool or a private-data rule: Lineage's capability gate rejects any child that tries."),
      lint && (lint.errors.length || lint.warnings.length)
        ? h("details", { class: "lint" }, h("summary", {}, `Lint: ${lint.errors.length} error(s), ${lint.warnings.length} warning(s)`), h("ul", {}, [...lint.errors.map((e) => h("li", { class: "bad" }, e)), ...lint.warnings.map((w) => h("li", {}, w))]))
        : h("p", { class: "good" }, "Lint: no problems found."));
  }

  renderSuite(st, model) {
    const area = this.suiteArea;
    if (!st.target) {
      fill(area, h("p", { class: "help" }, "Load a network first."));
      return;
    }
    const uploadLabel = h("label", { for: "suite-file", class: "button" }, "Upload a suite file");
    this.draftButton.disabled = st.busy || !model.ready;
    const actions = h("div", { class: "buttons" }, uploadLabel, this.suiteFile, this.draftButton);
    const errors = st.suiteErrors.length ? h("ul", { class: "errors" }, st.suiteErrors.map((e) => h("li", {}, e))) : null;
    if (!st.suite) {
      fill(area, h("p", {}, `${new URL(st.target.base).host} publishes no ${st.target.name}.suite.json. Upload a suite, or let Lineage's examiner draft one on your model.`), actions, errors);
      return;
    }
    const train = casesFor(st.suite, "train").length;
    const holdout = casesFor(st.suite, "holdout").length;
    const baselineById = new Map((st.baseline?.trial.cases || []).map((c) => [c.id, c]));
    fill(area, 
      h("p", {}, h("strong", {}, st.suite.name), ` — ${train} train and ${holdout} held-out cases, ${st.suiteSource}. ${st.suite.mode === "home" ? "Runs as on its own page, with the site's actions stubbed: nothing real is booked or sent." : "Runs as another site would run it, with no site actions."}`),
      h("p", { class: "help" }, "Held-out cases are never shown to Lineage's agents and never used to choose survivors. They score the parent and the champion once, at the end."),
      h("div", { class: "table-wrap" }, h("table", { class: "cases" },
        h("thead", {}, h("tr", {}, h("th", { scope: "col" }, "Case"), h("th", { scope: "col" }, "Split"), h("th", { scope: "col" }, "Input"), h("th", { scope: "col" }, "Checks"), h("th", { scope: "col" }, "Baseline"))),
        h("tbody", {}, st.suite.cases.map((c) => {
          const b = baselineById.get(c.id);
          return h("tr", {},
            h("td", {}, h("code", {}, c.id)),
            h("td", {}, h("span", { class: `badge ${c.split}` }, c.split === "holdout" ? "held out" : "train")),
            h("td", {}, c.input),
            h("td", {}, c.checks.map((k) => k.type).join(", ")),
            h("td", {}, c.split === "holdout" ? "—" : b ? h("span", { class: b.pass ? "pass" : "fail", title: b.checks.filter((k) => !k.pass).map((k) => k.detail).join("; ") || "all checks passed" }, b.pass ? "pass" : "fail") : ""));
        })))),
      actions, errors);
  }

  renderControls(st, model) {
    const ready = model.ready && st.target && st.suite && !st.busy;
    this.baselineButton.disabled = !ready;
    this.evolveButton.disabled = !ready || !this.lab.lineageConfig;
    this.stopButton.hidden = st.phase !== "evolving";
    this.budgetInput.disabled = st.busy;
    this.generationsInput.disabled = st.busy;
    this.offspringInput.disabled = st.busy;
    if (st.suite && st.target) {
      const b = this.lab.estimate("baseline");
      const e = this.lab.estimate("evolve");
      this.estimateLine.textContent = `Estimates: baseline about ${num(b.tokens)} tokens (${b.runs} runs); evolution about ${num(e.tokens)} tokens (${num(e.runs)} test runs plus Lineage's agents)${st.baseline ? ", from the measured baseline" : ", before measuring"}. The budget is a hard stop.`;
    } else {
      this.estimateLine.textContent = "";
    }
    const budget = st.budget;
    if (budget) {
      const used = Math.min(100, Math.round((budget.total / budget.maxTokens) * 100));
      this.meter.firstChild.style.width = `${used}%`;
      this.meter.setAttribute("aria-valuenow", String(used));
      this.meter.hidden = false;
      this.meterText.textContent = `${num(budget.total)} of ${num(budget.maxTokens)} tokens used in ${budget.calls} model calls${budget.estimatedCalls ? ` (${budget.estimatedCalls} estimated: the provider sent no usage)` : ""}.`;
    } else {
      this.meter.hidden = true;
      this.meterText.textContent = "";
    }
  }

  renderRun(st) {
    const items = st.individuals;
    fill(this.log, ...st.events.map((event) => h("li", {}, eventText(event))).reverse());
    if (!items.length) {
      fill(this.chartPareto, h("p", { class: "help" }, "Start an evolution to see candidates appear. Each dot is a network measured on your model."));
      fill(this.chartTree, );
      fill(this.nodeDetail, );
      return;
    }
    fill(this.chartPareto, paretoChart(items, st.result?.championId, (id) => this.select(id)), h("figcaption", {}, "Train pass rate against tokens per case. Up and left is better; ringed dots are on the Pareto front."));
    fill(this.chartTree, familyTree(items, st.result?.championId, this.selected, (id) => this.select(id)), h("figcaption", {}, "Family tree by generation. Red crosses are children the capability gate or the edit checker rejected before they ran."));
    const chosen = items.find((i) => i.id === this.selected);
    fill(this.nodeDetail, chosen ? nodeDetail(chosen) : h("p", { class: "help" }, "Select a candidate in either chart to see what changed and why."));
  }

  select(id) {
    this.selected = id;
    this.render();
  }

  renderResults(st) {
    const { result, holdout, record } = st;
    if (!result || !record) {
      fill(this.results, h("p", { class: "help" }, "When evolution ends, the parent and the best descendant are compared here, on train and held-out tests, and you can download the descendant with its lineage record."));
      return;
    }
    const same = record.child.same_as_parent;
    const r = record.results;
    const changes = this.lab.changes();
    const headline = same
      ? h("p", { class: "headline" }, "No descendant beat the published network on your model within this budget. The record still documents what was tried.")
      : h("p", { class: "headline" },
        `Held-out tests: ${pct(r.parent.holdout?.pass_rate)} → `, h("strong", {}, pct(r.child.holdout?.pass_rate)),
        `. Train: ${pct(r.parent.train?.pass_rate)} → ${pct(r.child.train?.pass_rate)}. Tokens per case: ${num(r.parent.train?.tokens_per_case)} → ${num(r.child.train?.tokens_per_case)}.`);
    const perCase = h("div", { class: "table-wrap" }, h("table", { class: "cases" },
      h("thead", {}, h("tr", {}, h("th", { scope: "col" }, "Case"), h("th", { scope: "col" }, "Split"), h("th", { scope: "col" }, "Parent"), h("th", { scope: "col" }, "Descendant"))),
      h("tbody", {}, record.per_case.map((c) => h("tr", {},
        h("td", {}, h("code", {}, c.id)),
        h("td", {}, h("span", { class: `badge ${c.split}` }, c.split === "holdout" ? "held out" : "train")),
        h("td", {}, mark(c.parent_pass)), h("td", {}, mark(c.child_pass)))))));
    const diffs = changes.map((change) => h("details", { class: "diff", open: changes.length <= 2 },
      h("summary", {}, h("code", {}, change.path)),
      h("pre", {}, lineDiff(change.before, change.after).filter((line) => line.type !== "same" || line.text.trim()).map((line) => h("span", { class: `d-${line.type}` }, `${line.type === "add" ? "+ " : line.type === "del" ? "− " : "  "}${line.text}\n`)))));
    fill(this.results, 
      headline,
      h("p", { class: "help" }, `Measured on ${record.model} via ${record.router_host}. Train scores are means over ${r.child.train?.trials ?? 1} trial(s), held-out over ${r.child.holdout?.trials ?? 0}. ${holdout?.reason || ""}`),
      h("p", { class: record.capability_gate.passed ? "good" : "bad" }, record.capability_gate.passed ? "Capability gate: passed. The descendant reaches exactly what the parent could, no more." : "Capability gate: FAILED."),
      perCase,
      changes.length ? h("h3", {}, "What changed") : null,
      diffs,
      h("h3", {}, "Export"),
      h("p", { class: "help" }, "The descendant is a drop-in replacement for the published network file. Lineage does not publish it: only the network's publisher can. The lineage record carries both hashes so anyone can check it."),
      h("div", { class: "buttons" },
        h("button", { type: "button", class: "primary", onclick: () => this.exportAll() }, "Download network, record and suite")),
      h("details", {}, h("summary", {}, "Lineage record (JSON)"), h("pre", { class: "json" }, JSON.stringify(record, null, 2))));
  }

  async exportAll() {
    try {
      for (const file of await this.lab.exportFiles()) download(file.name, file.text);
    } catch (error) {
      this.lab.update({ error: String(error.message || error) });
    }
  }
}

function mark(value) {
  if (value === null || value === undefined) return h("span", { class: "muted" }, "not run");
  return h("span", { class: value ? "pass" : "fail" }, value ? "pass" : "fail");
}

function eventText(event) {
  const i = event.individual;
  switch (event.type) {
    case "baseline": return `Parent ${i.id}: ${pct(i.summary.passRate)} of train cases, ${num(i.summary.tokens)} tokens per case.`;
    case "candidate": return `${i.id} from ${i.parents.join(" × ")} by ${i.operator}: ${pct(i.summary.passRate)}, ${num(i.summary.tokens)} tokens. ${i.rationale}`;
    case "rejected": return `${i.id} from ${i.parents.join(" × ")} rejected before running: ${i.violations.map((v) => v.message).join(" ")}`;
    case "retrial": return `${i.id} re-measured: ${pct(i.summary.passRate)} ± ${pct(i.summary.passRateSd)} over ${i.trials} trials.`;
    case "generation": return `Generation ${event.generation} done. Survivors: ${event.survivors.join(", ")}.`;
    case "proposal_failed": return `A ${event.operator} proposal failed: ${event.reason}`;
    case "duplicate": return `A proposal repeated ${event.of}; skipped.`;
    case "done": return `Stopped: ${event.stopReason}.`;
    default: return event.type;
  }
}

function nodeDetail(i) {
  return h("div", {},
    h("h3", {}, `${i.id} · generation ${i.generation} · ${i.operator}`),
    i.summary ? h("p", {}, `Train pass rate ${pct(i.summary.passRate)}${i.trials > 1 ? ` ± ${pct(i.summary.passRateSd)} over ${i.trials} trials` : ""}, ${num(i.summary.tokens)} tokens per case.`) : null,
    i.rationale ? h("p", {}, h("strong", {}, "Why: "), i.rationale) : null,
    i.diagnosis ? h("details", {}, h("summary", {}, "Critic's diagnosis"), h("pre", {}, i.diagnosis)) : null,
    i.violations?.length ? h("ul", { class: "errors" }, i.violations.map((v) => h("li", {}, `${v.code}: ${v.message}`))) : null,
    i.edits?.length ? h("details", {}, h("summary", {}, `${i.edits.length} edit(s)`), h("pre", {}, JSON.stringify(i.edits, null, 2))) : null,
    i.hash ? h("p", { class: "help" }, "SHA-256 ", h("code", { title: i.hash }, short(i.hash))) : null);
}

/**
 * Scatter of evaluated candidates: x tokens per case, y train pass rate.
 */
export function paretoChart(items, championId, onSelect) {
  const W = 420, H = 260, L = 44, B = 34, T = 12, R = 12;
  const evaluated = items.filter((i) => i.status === "evaluated" && i.summary);
  const svg = s("svg", { viewBox: `0 0 ${W} ${H}`, role: "img", "aria-label": `Pareto chart of ${evaluated.length} candidates` });
  if (!evaluated.length) return svg;
  const xs = evaluated.map((i) => i.summary.tokens);
  let lo = Math.min(...xs), hi = Math.max(...xs);
  if (hi === lo) { lo *= 0.9; hi = hi * 1.1 + 1; }
  const pad = (hi - lo) * 0.08;
  lo = Math.max(0, lo - pad); hi += pad;
  const x = (v) => L + ((v - lo) / (hi - lo)) * (W - L - R);
  const y = (v) => T + (1 - v) * (H - T - B);
  for (const v of [0, 0.25, 0.5, 0.75, 1]) {
    svg.append(s("line", { x1: L, x2: W - R, y1: y(v), y2: y(v), class: "grid" }), s("text", { x: L - 6, y: y(v) + 4, "text-anchor": "end", class: "axis" }, pct(v)));
  }
  svg.append(s("text", { x: L + (W - L - R) / 2, y: H - 4, "text-anchor": "middle", class: "axis" }, "tokens per test case"));
  for (const v of [lo, (lo + hi) / 2, hi]) svg.append(s("text", { x: x(v), y: H - B + 16, "text-anchor": "middle", class: "axis" }, num(v)));
  const ranked = rank(evaluated.map((i) => i.summary), OBJECTIVES);
  const front = new Set(ranked.filter((e) => e.front === 0).map((e) => evaluated[e.index].id));
  for (const i of evaluated) {
    const cx = x(i.summary.tokens), cy = y(i.summary.passRate);
    const label = `${i.id}: ${pct(i.summary.passRate)}, ${num(i.summary.tokens)} tokens${i.id === championId ? " (champion)" : ""}${i.operator === "parent" ? " (published parent)" : ""}`;
    const g = s("g", { class: `pt${front.has(i.id) ? " front" : ""}${i.id === championId ? " champ" : ""}${i.operator === "parent" ? " parent" : ""}`, tabindex: "0", role: "button", "aria-label": label, onclick: () => onSelect(i.id), onkeydown: (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onSelect(i.id); } } },
      s("title", {}, label),
      i.summary.passRateSd ? s("line", { x1: cx, x2: cx, y1: y(Math.min(1, i.summary.passRate + i.summary.passRateSd)), y2: y(Math.max(0, i.summary.passRate - i.summary.passRateSd)), class: "err" }) : null,
      s("circle", { cx, cy, r: i.id === championId ? 8 : 6 }),
      i.operator === "parent" || i.id === championId ? s("text", { x: cx + 10, y: cy - 8, class: "lbl" }, i.operator === "parent" ? "parent" : "champion") : null);
    svg.append(g);
  }
  return svg;
}

/**
 * Family tree: one row per generation, edges to parents, rejected children crossed.
 */
export function familyTree(items, championId, selected, onSelect) {
  const byGen = new Map();
  for (const i of items) {
    if (!byGen.has(i.generation)) byGen.set(i.generation, []);
    byGen.get(i.generation).push(i);
  }
  const gens = [...byGen.keys()].sort((a, b) => a - b);
  const widest = Math.max(...gens.map((g) => byGen.get(g).length));
  const W = Math.max(420, widest * 44 + 60), rowH = 52, H = gens.length * rowH + 20;
  const pos = new Map();
  gens.forEach((g, row) => {
    const list = byGen.get(g);
    list.forEach((i, k) => pos.set(i.id, { x: 40 + ((k + 0.5) * (W - 60)) / list.length, y: 24 + row * rowH }));
  });
  const svg = s("svg", { viewBox: `0 0 ${W} ${H}`, role: "img", "aria-label": `Family tree of ${items.length} candidates over ${gens.length} generations` });
  gens.forEach((g, row) => svg.append(s("text", { x: 4, y: 28 + row * rowH, class: "axis" }, `g${g}`)));
  for (const i of items) {
    for (const p of i.parents || []) {
      const a = pos.get(p), b = pos.get(i.id);
      if (a && b) svg.append(s("line", { x1: a.x, y1: a.y, x2: b.x, y2: b.y, class: `edge${i.status === "rejected" ? " rejected" : ""}` }));
    }
  }
  for (const i of items) {
    const { x, y } = pos.get(i.id);
    const rejected = i.status === "rejected";
    const label = `${i.id}, ${i.operator}${rejected ? `, rejected: ${i.violations?.[0]?.message || ""}` : i.summary ? `, ${pct(i.summary.passRate)}` : ""}`;
    const fill = i.summary ? `hsl(${Math.round(i.summary.passRate * 130)} 60% 45%)` : "#999";
    const g = s("g", { class: `node${rejected ? " rejected" : ""}${i.id === championId ? " champ" : ""}${i.id === selected ? " sel" : ""}${i.alive === false ? " dead" : ""}`, tabindex: "0", role: "button", "aria-label": label, onclick: () => onSelect(i.id), onkeydown: (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onSelect(i.id); } } },
      s("title", {}, label),
      rejected
        ? s("g", {}, s("circle", { cx: x, cy: y, r: 11, class: "rej" }), s("path", { d: `M${x - 5} ${y - 5}L${x + 5} ${y + 5}M${x + 5} ${y - 5}L${x - 5} ${y + 5}`, class: "x" }))
        : s("circle", { cx: x, cy: y, r: 11, fill }),
      s("text", { x, y: y + 24, "text-anchor": "middle", class: "lbl" }, i.id));
    svg.append(g);
  }
  return svg;
}
