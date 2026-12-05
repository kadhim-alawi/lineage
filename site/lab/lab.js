// The lab: one object that holds a session's target, suite, runs and results, and that
// the page and the assistant's site actions both drive. It emits "change" events; the
// UI (ui.js) renders from lab.state.

import { loadTarget, LoadError } from "./loader.js";
import { validateSuite, casesFor } from "./suite.js";
import { runCase } from "./harness.js";
import { evolve, evaluateOnce, scoreHoldout, summarizeTrials, publicView, DEFAULT_PARAMS } from "./evolve.js";
import { buildRecord, recordText, redact } from "./record.js";
import { AgentProposer } from "./proposer.js";
import { Budget } from "./meter.js";
import { lintNetwork } from "./lint.js";
import { capabilitySurface, surfaceSummary } from "./gate.js";
import { textChanges } from "./operators.js";
import { hashJson } from "./canonical.js";

const SESSION_KEY = "lineage-lab-v1";

/**
 * Rough tokens for one test case before anything is measured: every model call resends
 * the instructions and tool schemas, and a case takes about three calls.
 *
 * :param config: The network config.
 * :return: Estimated tokens per case.
 */
export function roughTokensPerCase(config) {
  const chars = (config.tools || []).reduce((sum, agent) => sum + (agent.instructions || "").length + JSON.stringify(agent.function || {}).length, 0);
  return Math.round((chars / 4 + 2500) * 3);
}

export class Lab extends EventTarget {
  /** The page's lab, for site-actions.js. */
  static current = null;

  /**
   * :param options: lineageConfig (Lineage's own network config), fetchImpl,
   *   modelSource: () => {ready, reason, client, modelName, routerHost, secrets},
   *   consent: async ({origin, purpose, url}) => "allow" | "decline".
   */
  constructor({ lineageConfig = null, fetchImpl = globalThis.fetch?.bind(globalThis), modelSource = () => ({ ready: false, reason: "No model is set up." }), consent = null, storage = null } = {}) {
    super();
    this.lineageConfig = lineageConfig;
    this.fetchImpl = fetchImpl;
    this.modelSource = modelSource;
    this.consent = consent;
    this.storage = storage;
    this.approvedOrigins = new Set();
    this.abort = null;
    this.state = {
      phase: "start", // start | loaded | measuring | measured | evolving | done
      busy: false,
      error: null,
      notice: null,
      target: null,
      lint: null,
      suite: null,
      suiteSource: null,
      suiteErrors: [],
      baseline: null,
      events: [],
      individuals: [],
      result: null,
      holdout: null,
      record: null,
      budget: null,
      params: { ...DEFAULT_PARAMS, generations: 4, offspring: 4, frontTrials: 2, holdoutTrials: 2 },
      budgetTokens: 400_000,
    };
  }

  emit() {
    this.dispatchEvent(new Event("change"));
  }

  update(fields) {
    Object.assign(this.state, fields);
    this.emit();
  }

  fail(error) {
    this.update({ busy: false, error: String(error?.message || error) });
  }

  /** Remember the target URL across the reload that saving AI settings causes. */
  persist() {
    try {
      this.storage?.setItem(SESSION_KEY, JSON.stringify({ url: this.state.target?.url || null, suiteSource: this.state.suiteSource }));
    } catch { /* storage full or off */ }
  }

  restored() {
    try { return JSON.parse(this.storage?.getItem(SESSION_KEY) || "null"); } catch { return null; }
  }

  /**
   * Load a target network by URL, after the visitor's consent.
   *
   * :param url: The network URL.
   * :return: A short summary for the assistant.
   */
  async loadTarget(url) {
    if (this.state.busy) throw new Error("The lab is busy. Wait for the current step or stop it.");
    this.update({ busy: true, error: null, notice: `Loading ${url}…` });
    try {
      const target = await loadTarget(url, { fetchImpl: this.fetchImpl, consent: this.consent, approvedOrigins: this.approvedOrigins });
      const surface = surfaceSummary(capabilitySurface(target.config, target.name));
      const lint = lintNetwork(target.config, target.name);
      this.update({
        busy: false,
        notice: null,
        phase: "loaded",
        target: { url: target.url, base: target.base, origin: target.origin, name: target.name, config: target.config, hash: target.hash, entry: target.entry, surface },
        lint,
        suite: null,
        suiteSource: null,
        suiteErrors: [],
        baseline: null,
        events: [],
        individuals: [],
        result: null,
        holdout: null,
        record: null,
      });
      this.persist();
      await this.loadPublishedSuite().catch(() => {});
      return { network: target.name, url: target.url, sha256: target.hash, surface, lint: { errors: lint.errors, warnings: lint.warnings.length }, suite: this.state.suite ? { name: this.state.suite.name, cases: this.state.suite.cases.length } : null };
    } catch (error) {
      this.fail(error);
      if (error instanceof LoadError) return { ok: false, reason: error.message };
      throw error;
    }
  }

  /**
   * Look for a suite the target publishes next to its network, as <name>.suite.json.
   * The origin is already approved, so this asks nothing new.
   */
  async loadPublishedSuite() {
    const target = this.state.target;
    if (!target) return null;
    const url = `${target.base}/${target.name}.suite.json`;
    const response = await this.fetchImpl(url, { credentials: "omit", redirect: "error", cache: "no-store" });
    if (!response.ok) return null;
    const suite = JSON.parse(await response.text());
    return this.setSuite(suite, `published by ${new URL(target.base).host}`);
  }

  /**
   * Use a suite. It must be valid and be written for the target network.
   *
   * :param suite: The suite.
   * :param source: Where it came from, for the UI.
   * :return: {ok, errors}.
   */
  setSuite(suite, source) {
    const errors = validateSuite(suite);
    if (this.state.target && suite?.target?.network !== this.state.target.name) {
      errors.push(`This suite is for "${suite?.target?.network}", not "${this.state.target.name}".`);
    }
    if (errors.length) {
      this.update({ suiteErrors: errors });
      return { ok: false, errors };
    }
    this.update({ suite, suiteSource: source, suiteErrors: [], baseline: null, result: null, holdout: null, record: null, events: [], individuals: [] });
    this.persist();
    return { ok: true, errors: [] };
  }

  /** The visitor's model, or a reason it is not ready. */
  model() {
    const source = this.modelSource();
    if (!source.ready) throw new Error(source.reason || "Set up an AI model first, in AI model settings.");
    return source;
  }

  /**
   * Tokens one case is expected to take: measured when there is a baseline, else rough.
   */
  tokensPerCase() {
    const measured = this.state.baseline?.summary?.tokens;
    return Math.max(500, Math.round(measured || roughTokensPerCase(this.state.target?.config || {})));
  }

  /**
   * What a step will cost, before it starts.
   *
   * :param step: "baseline" or "evolve".
   * :return: {tokens, cases, runs, note}.
   */
  estimate(step) {
    const suite = this.state.suite;
    if (!suite) return { tokens: 0, runs: 0 };
    const train = casesFor(suite, "train").length;
    const holdout = casesFor(suite, "holdout").length;
    const perCase = this.tokensPerCase();
    if (step === "baseline") return { tokens: train * perCase, runs: train, perCase };
    const p = this.state.params;
    const candidates = p.generations * p.offspring;
    const runs = train * (candidates * p.trials + p.population * Math.max(0, p.frontTrials - 1)) + holdout * p.holdoutTrials * 2;
    const proposals = candidates * 9000;
    return { tokens: runs * perCase + proposals, runs, perCase, proposals };
  }

  runner(model, budget) {
    const target = this.state.target;
    const suite = this.state.suite;
    return (config, testCase) => runCase({ config, name: target.name, input: testCase.input, suite, model: model.client, modelName: model.modelName, budget, base: target.base });
  }

  /**
   * Run the train cases once on the parent.
   */
  async measureBaseline({ budgetTokens = this.state.budgetTokens } = {}) {
    const { target, suite } = this.state;
    if (!target || !suite) throw new Error("Load a network and its tests first.");
    if (this.state.busy) throw new Error("The lab is busy.");
    const model = this.model();
    const budget = new Budget({ maxTokens: budgetTokens });
    this.update({ busy: true, error: null, phase: "measuring", notice: "Measuring the published network…", budget: budget.snapshot() });
    try {
      const trial = await evaluateOnce({
        config: target.config,
        suite,
        split: "train",
        runCase: async (config, testCase) => {
          const run = await this.runner(model, budget)(config, testCase);
          this.update({ budget: budget.snapshot(), notice: `Measured ${testCase.id}…` });
          return run;
        },
      });
      const baseline = { trial, summary: summarizeTrials([trial]), model: model.modelName, routerHost: model.routerHost, budgetHit: trial.budgetHit };
      this.update({ busy: false, phase: "measured", baseline, budget: budget.snapshot(), notice: trial.budgetHit ? "The budget ran out before every case ran." : null });
      return { passRate: baseline.summary.passRate, tokensPerCase: Math.round(baseline.summary.tokens), cases: trial.cases.map((c) => ({ id: c.id, pass: c.pass })) };
    } catch (error) {
      this.update({ phase: "loaded" });
      this.fail(error);
      throw error;
    }
  }

  /**
   * Evolve the target, then score parent and champion on the held-out cases.
   */
  async evolve({ budgetTokens = this.state.budgetTokens, params = {} } = {}) {
    const { target, suite } = this.state;
    if (!target || !suite) throw new Error("Load a network and its tests first.");
    if (!this.lineageConfig) throw new Error("Lineage's own network did not load, so it has no agents to propose edits.");
    if (this.state.busy) throw new Error("The lab is busy.");
    const model = this.model();
    const budget = new Budget({ maxTokens: budgetTokens });
    const p = { ...this.state.params, ...params };
    this.abort = new AbortController();
    const proposer = new AgentProposer({ lineageConfig: this.lineageConfig, model: model.client, modelName: model.modelName, budget });
    this.update({ busy: true, error: null, phase: "evolving", events: [], individuals: [], result: null, holdout: null, record: null, notice: "Measuring the parent…", budget: budget.snapshot(), params: p });
    const runCaseFn = this.runner(model, budget);
    try {
      const result = await evolve({
        parent: { config: target.config, name: target.name, url: target.url, hash: target.hash },
        suite,
        runCase: async (config, testCase) => {
          const run = await runCaseFn(config, testCase);
          this.state.budget = budget.snapshot();
          return run;
        },
        proposer,
        params: p,
        signal: this.abort.signal,
        onEvent: (event) => {
          this.state.events = [...this.state.events, event];
          if (event.individual) {
            const others = this.state.individuals.filter((i) => i.id !== event.individual.id);
            this.state.individuals = [...others, event.individual];
          }
          this.update({ budget: budget.snapshot(), notice: describeEvent(event) });
        },
      });
      this.update({ notice: "Scoring parent and champion on held-out tests…", individuals: result.individuals.map(publicView) });
      const holdout = await scoreHoldout({ result, suite, runCase: runCaseFn, trials: p.holdoutTrials });
      const secrets = model.secrets || [];
      const record = await buildRecord({ parent: { url: target.url, name: target.name, config: target.config }, result, holdout, suite, model: model.modelName, routerHost: model.routerHost, secrets });
      this.update({ busy: false, phase: "done", result, holdout, record, budget: budget.snapshot(), notice: stopText(result.stopReason) });
      return { stopReason: result.stopReason, record: summarizeRecord(record) };
    } catch (error) {
      this.update({ phase: this.state.baseline ? "measured" : "loaded" });
      this.fail(error);
      throw error;
    } finally {
      this.abort = null;
    }
  }

  stop() {
    this.abort?.abort();
    this.update({ notice: "Stopping after the current test case…" });
  }

  /**
   * Draft a suite with Lineage's examiner agent, for a target with no published suite.
   */
  async draftSuite({ budgetTokens = 60_000 } = {}) {
    const { target } = this.state;
    if (!target) throw new Error("Load a network first.");
    if (!this.lineageConfig) throw new Error("Lineage's own network did not load.");
    const model = this.model();
    const budget = new Budget({ maxTokens: budgetTokens });
    this.update({ busy: true, error: null, notice: "The examiner is writing tests…" });
    try {
      const proposer = new AgentProposer({ lineageConfig: this.lineageConfig, model: model.client, modelName: model.modelName, budget });
      const { suite, dropped } = await proposer.draftSuite({ config: target.config, name: target.name, url: target.url, manifestEntry: target.entry });
      this.update({ busy: false, budget: budget.snapshot(), notice: dropped.length ? `${dropped.length} drafted case(s) were invalid and dropped.` : null });
      if (!suite.cases.length) throw new Error("The examiner wrote no valid cases. Try again or upload a suite.");
      return this.setSuite(suite, "drafted by Lineage's examiner (review it)");
    } catch (error) {
      this.fail(error);
      throw error;
    }
  }

  /**
   * The files to download after a run.
   *
   * :return: [{name, text}].
   */
  async exportFiles() {
    const { result, record, target, suite } = this.state;
    if (!result || !record) throw new Error("Run an evolution first.");
    const secrets = this.modelSource().secrets || [];
    const champion = result.champion.config;
    return [
      { name: `${target.name}.network.json`, text: `${JSON.stringify(redact(champion, secrets), null, 2)}\n` },
      { name: `${target.name}.lineage.json`, text: recordText(record) },
      { name: `${target.name}.suite.json`, text: `${JSON.stringify(suite, null, 2)}\n` },
    ];
  }

  /** The text changes from parent to champion. */
  changes() {
    const { result, target } = this.state;
    if (!result) return [];
    return textChanges(target.config, result.champion.config);
  }

  /** A JSON summary for the assistant's get_lab_state. */
  async summary() {
    const s = this.state;
    const model = this.modelSource();
    return {
      phase: s.phase,
      busy: s.busy,
      error: s.error,
      notice: s.notice,
      model: model.ready ? { name: model.modelName, router: model.routerHost } : { ready: false, reason: model.reason },
      target: s.target ? { url: s.target.url, network: s.target.name, sha256: s.target.hash, surface: s.target.surface } : null,
      lint: s.lint ? { ok: s.lint.ok, errors: s.lint.errors, warnings: s.lint.warnings.slice(0, 8) } : null,
      suite: s.suite ? { name: s.suite.name, source: s.suiteSource, train: casesFor(s.suite, "train").length, holdout: casesFor(s.suite, "holdout").length, sha256: await hashJson(s.suite) } : null,
      baseline: s.baseline ? { passRate: s.baseline.summary.passRate, tokensPerCase: Math.round(s.baseline.summary.tokens), failed: s.baseline.trial.cases.filter((c) => !c.pass).map((c) => ({ id: c.id, failed: c.checks.filter((k) => !k.pass).map((k) => k.detail) })) } : null,
      candidates: s.individuals.map((i) => ({ id: i.id, operator: i.operator, status: i.status, passRate: i.summary?.passRate ?? null, tokens: i.summary ? Math.round(i.summary.tokens) : null, rationale: i.rationale, rejectedFor: (i.violations || []).map((v) => v.message) })).slice(-20),
      record: s.record ? summarizeRecord(s.record) : null,
      budget: s.budget,
      estimates: s.suite ? { baseline: this.estimate("baseline"), evolve: this.estimate("evolve") } : null,
    };
  }
}

function describeEvent(event) {
  switch (event.type) {
    case "baseline": return `Parent passes ${pct(event.individual.summary.passRate)} of train tests.`;
    case "candidate": return `${event.individual.id} (${event.individual.operator}) passes ${pct(event.individual.summary.passRate)} at ${Math.round(event.individual.summary.tokens)} tokens per case.`;
    case "rejected": return `${event.individual.id} rejected: ${event.individual.violations[0]?.message || "failed the gate"}`;
    case "retrial": return `Re-measuring ${event.individual.id} (${event.individual.trials} trials).`;
    case "generation": return `Generation ${event.generation} done.`;
    case "proposal_failed": return `A ${event.operator} proposal failed: ${event.reason}`;
    case "duplicate": return "A proposal repeated an existing network; skipped.";
    default: return null;
  }
}

function stopText(reason) {
  return { budget: "Stopped: the token budget is spent. Results so far are below.", stopped: "Stopped by you. Results so far are below.", generations: "Evolution finished." }[reason] || null;
}

function pct(x) {
  return `${Math.round((x ?? 0) * 100)}%`;
}

export function summarizeRecord(record) {
  return {
    parent_sha256: record.parent.sha256,
    child_sha256: record.child.sha256,
    same_as_parent: record.child.same_as_parent,
    model: record.model,
    train: { parent: record.results.parent.train?.pass_rate, child: record.results.child.train?.pass_rate },
    holdout: { parent: record.results.parent.holdout?.pass_rate ?? null, child: record.results.child.holdout?.pass_rate ?? null },
    tokens_per_case: { parent: record.results.parent.train?.tokens_per_case, child: record.results.child.train?.tokens_per_case },
    operators: record.operators.map((o) => `${o.operator}: ${o.rationale}`),
    gate_passed: record.capability_gate.passed,
  };
}
