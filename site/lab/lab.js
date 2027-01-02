// The lab: one object that holds a session's target, suite, runs and results, and that
// the page and the assistant's site actions both drive. It emits "change" events; the
// UI (ui.js) renders from lab.state.

import { loadTarget, publisherClaims, LoadError } from "./loader.js";
import { validateSuite, casesFor, SCORING_VERSION } from "./suite.js";
import { runCase } from "./harness.js";
import { evolve, evaluateOnce, scoreHoldout, summarizeTrials, publicView, DEFAULT_PARAMS } from "./evolve.js";
import { buildRecord, collectAnswers, recordText, redact, verifyRecord } from "./record.js";
import { AgentProposer } from "./proposer.js";
import { Budget } from "./meter.js";
import { PracticeModel, PRACTICE_MODEL, PRACTICE_NETWORK, PRACTICE_SKIPS } from "./practice.js";
import { lintNetwork } from "./lint.js";
import { capabilitySurface, surfaceSummary } from "./gate.js";
import { textChanges } from "./operators.js";
import { hashJson } from "./canonical.js";
import { caseRates, wilson } from "./stats.js";

const SESSION_KEY = "lineage-lab-v2";
const HISTORY_KEY = "lineage-history-v1";
const HISTORY_KEEP = 5;
const SCORES_KEY = "lineage-scores-v1";
const SCORES_KEEP = 12;
/** The most models one comparison may name. */
export const MAX_MODELS = 6;
const MAX_QUESTION = 500;

/** Everything measured for one network and suite. Loading another clears it. */
const NO_RESULTS = Object.freeze({ baseline: null, events: [], individuals: [], result: null, holdout: null, record: null, models: null, asked: null });

/** How hard to search. Each preset fixes the trials too, since they set how sure the result is. */
export const PRESETS = {
  quick: { label: "Quick", hint: "A first look. Few trials, so small gains may be noise.", params: { generations: 2, offspring: 2, frontTrials: 2, holdoutTrials: 2 } },
  standard: { label: "Standard", hint: "The usual choice.", params: { generations: 3, offspring: 3, frontTrials: 2, holdoutTrials: 3 } },
  thorough: { label: "Thorough", hint: "More candidates and trials, for a result you will publish.", params: { generations: 5, offspring: 4, frontTrials: 3, holdoutTrials: 4 } },
};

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
   *   storage: sessionStorage (this tab); archive: localStorage (past runs);
   *   consent: async ({origin, purpose, url}) => "allow" | "decline".
   */
  constructor({ lineageConfig = null, fetchImpl = globalThis.fetch?.bind(globalThis), modelSource = () => ({ ready: false, reason: "No model is set up." }), consent = null, storage = null, archive = null, practiceDelayMs = 90 } = {}) {
    super();
    this.lineageConfig = lineageConfig;
    this.fetchImpl = fetchImpl;
    this.modelSource = modelSource;
    this.consent = consent;
    this.storage = storage;
    this.archive = archive;
    this.practiceDelayMs = practiceDelayMs;
    // Consent lasts for this tab, across the reload that saving AI settings causes.
    this.approvedOrigins = new Set(this.restored()?.approved || []);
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
      claims: [], // what the publisher says it tested on
      ...NO_RESULTS,
      budget: null,
      progress: null, // {stage, id, trial, done, total}
      practice: false, // the current or last run used the practice model
      startedAt: null,
      preset: "standard",
      params: { ...DEFAULT_PARAMS, ...PRESETS.standard.params },
      budgetTokens: null, // null: use suggestedBudget()
      price: null, // {input, output} in dollars per million tokens
      proposerModel: "",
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
      const { target, suite, suiteSource, preset, budgetTokens, price, proposerModel, baseline, record } = this.state;
      const own = suite && !/^published by /.test(suiteSource || "") ? suite : null;
      this.storage?.setItem(SESSION_KEY, JSON.stringify({ url: target?.url || null, suite: own, suiteSource, approved: [...this.approvedOrigins], preset, budgetTokens, price, proposerModel, baseline: baseline?.for && !record ? redact(baseline, this.modelSource().secrets || []) : null }));
    } catch { /* storage full or off */ }
  }

  restored() {
    try { return JSON.parse(this.storage?.getItem(SESSION_KEY) || "null"); } catch { return null; }
  }

  /**
   * Bring back this tab's network, tests and settings after a reload. The visitor already
   * allowed the site in this tab, so nothing new is contacted.
   */
  async restore() {
    const saved = this.restored();
    if (!saved) return false;
    if (PRESETS[saved.preset]) this.setPreset(saved.preset);
    Object.assign(this.state, { budgetTokens: saved.budgetTokens ?? null, price: saved.price ?? null, proposerModel: saved.proposerModel || "" });
    if (!saved.url || !this.approvedOrigins.has(new URL(saved.url).origin)) return false;
    const loaded = await this.loadTarget(saved.url);
    if (loaded?.ok === false) return false;
    if (saved.suite) this.setSuite(saved.suite, saved.suiteSource);
    // A score holds only for the very network and tests it was measured on.
    if (saved.baseline && this.state.suite && saved.baseline.for === await this.fingerprint()) {
      this.update({ baseline: saved.baseline, phase: "measured" });
      this.persist();
    }
    return true;
  }

  /** Names the loaded network, its tests and how they are scored. */
  async fingerprint() {
    return `${this.state.target.hash} ${await hashJson(this.state.suite)} ${SCORING_VERSION}`;
  }

  setPreset(name) {
    if (!PRESETS[name]) return;
    this.update({ preset: name, params: { ...this.state.params, ...PRESETS[name].params } });
    this.persist();
  }

  /** Change run settings: params, budgetTokens, price or proposerModel. */
  configure(fields) {
    this.update(fields);
    this.persist();
  }

  /** A budget that lets the chosen search finish, with room for longer answers. */
  suggestedBudget() {
    return Math.max(50_000, Math.ceil((this.estimate("evolve").tokens * 1.3) / 50_000) * 50_000);
  }

  budgetLimit() {
    return this.state.budgetTokens || this.suggestedBudget();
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
        claims: publisherClaims(target.entry, target.hash),
        ...NO_RESULTS,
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
  async loadPublishedSuite(file = null) {
    const target = this.state.target;
    if (!target) return null;
    const url = `${target.base}/${file || `${target.name}.suite.json`}`;
    const response = await this.fetchImpl(url, { credentials: "omit", redirect: "error", cache: "no-store" });
    if (!response.ok) { if (file) throw new Error(`${file} could not be loaded (HTTP ${response.status}).`); return null; }
    const suite = JSON.parse(await response.text());
    // A suite chosen by the visitor is kept over a reload, like one they wrote.
    return this.setSuite(suite, `${file ? "chosen from those " : ""}published by ${new URL(target.base).host}`);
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
    this.update({ suite, suiteSource: source, suiteErrors: [], ...NO_RESULTS });
    this.persist();
    return { ok: true, errors: [] };
  }

  /** Put the network away and start again. Consent given in this tab stays. */
  unload() {
    if (this.state.busy) return;
    this.update({ target: null, lint: null, suite: null, suiteSource: null, suiteErrors: [], ...NO_RESULTS, phase: "start", error: null, notice: null });
    this.persist();
  }

  /** Whether the practice model can run the loaded network. */
  get practiceReady() {
    const { target, suite } = this.state;
    return Boolean(target && suite && target.name === PRACTICE_NETWORK && !PRACTICE_SKIPS.test(suite.name) && this.lineageConfig);
  }

  /**
   * The model a run uses: the visitor's, or the built-in simulation for a practice run.
   *
   * :raises Error: When there is no model, with what to do about it.
   */
  model(practice = false) {
    if (practice) {
      if (!this.practiceReady) throw new Error("Practice runs work only with the Tidepool Ferries demo and its tests, because the simulation is written for that site.");
      return { ready: true, client: new PracticeModel({ seed: this.state.params.seed, delayMs: this.practiceDelayMs }), modelName: PRACTICE_MODEL, routerHost: "none: simulated in this browser", secrets: [] };
    }
    const source = this.modelSource();
    if (!source.ready) throw new Error(source.reason || "Set up an AI model first, in AI model settings.");
    return source;
  }

  /**
   * Tokens one case is expected to take: measured when there is a baseline, else rough.
   */
  tokensPerCase() {
    const { baseline } = this.state;
    // The simulation's token counts say little about a real model.
    const measured = baseline && !baseline.practice ? baseline.summary.tokens : null;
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
    if (step === "baseline") { const p = this.state.params; const tokens = train * perCase; return { tokens, runs: train, perCase, seconds: Math.round((train * 6) / p.concurrency), cost: this.costOf(tokens) }; }
    const p = this.state.params;
    const candidates = p.generations * p.offspring;
    // Every child once, the parent and about two leaders per generation again, then parent
    // and champion on the held-out cases.
    const runs = train * (candidates * p.trials + p.frontTrials + Math.min(candidates, p.generations * 2) * Math.max(0, p.frontTrials - 1)) + holdout * p.holdoutTrials * 2;
    const proposals = candidates * 9000;
    const tokens = runs * perCase + proposals;
    const { baseline } = this.state;
    const perRun = (baseline && !baseline.practice && baseline.summary.latencyMs) || 6000;
    return { tokens, runs, perCase, proposals, seconds: Math.round((runs * perRun) / 1000 / p.concurrency + candidates * 12), cost: this.costOf(tokens) };
  }

  /** Dollars for a token estimate, when the visitor gave prices. About 95% is input. */
  costOf(tokens) {
    const { price } = this.state;
    return price ? (tokens * (0.95 * price.input + 0.05 * price.output)) / 1e6 : null;
  }

  /** Show progress without a full render: many cases finish each second in practice. */
  progress(fields, budget) {
    this.state.progress = { ...this.state.progress, ...fields };
    if (budget) this.state.budget = budget.snapshot();
    this.dispatchEvent(new Event("progress"));
  }

  runner(model, budget, signal) {
    const target = this.state.target;
    const suite = this.state.suite;
    return (config, testCase) => runCase({ config, name: target.name, input: testCase.input, suite, model: model.client, modelName: model.modelName, budget, base: target.base, signal });
  }

  /**
   * Start a step: check it can run, and set up its budget and Stop button.
   */
  begin(phase, { practice, budgetTokens, priced = true, clear = {} }) {
    const { target, suite } = this.state;
    if (!target || !suite) throw new Error("Load a network and its tests first.");
    if (this.state.busy) throw new Error("The lab is busy with another step. Wait for it, or stop it first.");
    const model = this.model(practice);
    const budget = new Budget({ maxTokens: budgetTokens, pricePerMillion: practice || !priced ? null : this.state.price });
    this.abort = new AbortController();
    this.update({ busy: true, error: null, notice: null, phase, practice, startedAt: Date.now(), budget: budget.snapshot(), progress: { stage: "Starting", id: null, trial: 1, done: 0, total: 0 }, ...clear });
    return { target, suite, model, budget, signal: this.abort.signal };
  }

  /**
   * Run the train cases once on the published network.
   */
  async measureBaseline({ budgetTokens = null, practice = false } = {}) {
    const { target, suite, model, budget, signal } = this.begin("measuring", { practice, budgetTokens: budgetTokens || Math.max(100_000, this.estimate("baseline").tokens * 3) });
    try {
      const trial = await evaluateOnce({
        config: target.config, suite, split: "train", concurrency: this.state.params.concurrency,
        runCase: this.runner(model, budget, signal),
        onCase: (done, total) => this.progress({ stage: "Testing the published network", id: "c0", done, total }, budget),
      });
      if (trial.ended?.code === "provider_error") throw new Error(providerText(trial.ended.message));
      if (!trial.cases.length) throw new Error(trial.ended?.message || "No test case finished.");
      const baseline = { trial, summary: summarizeTrials([trial]), model: model.modelName, routerHost: model.routerHost, partial: !trial.complete, practice, for: await this.fingerprint() };
      this.update({ busy: false, phase: "measured", baseline, budget: budget.snapshot(), progress: null, notice: trial.ended ? `${trial.ended.message} ${trial.cases.length} cases finished.` : null });
      this.persist();
      if (trial.complete) this.rememberScore(model.modelName, trial, practice);
      return { simulated: practice, passRate: baseline.summary.passRate, tokensPerCase: Math.round(baseline.summary.tokens), cases: trial.cases.map((c) => ({ id: c.id, pass: c.pass })) };
    } catch (error) {
      this.update({ phase: "loaded", progress: null, budget: budget.snapshot() });
      this.fail(error);
      throw error;
    } finally {
      this.abort = null;
    }
  }

  /**
   * Evolve the target, then score parent and champion on the held-out cases.
   *
   * :param options: budgetTokens, params, and practice (use the built-in simulation).
   */
  async evolve({ budgetTokens = null, params = {}, practice = false } = {}) {
    if (!this.lineageConfig) throw new Error("Lineage's own network did not load, so it has no agents to propose edits.");
    const p = { ...this.state.params, ...params };
    const { target, suite, model, budget, signal } = this.begin("evolving", {
      practice,
      budgetTokens: practice ? Infinity : budgetTokens || this.budgetLimit(),
      clear: { events: [], individuals: [], result: null, holdout: null, record: null, models: null, asked: null, params: p },
    });
    const proposer = new AgentProposer({ lineageConfig: this.lineageConfig, model: model.client, modelName: (!practice && this.state.proposerModel) || model.modelName, budget, signal });
    const runCaseFn = this.runner(model, budget, signal);
    const holdoutRuns = casesFor(suite, "holdout").length * p.holdoutTrials * 2;
    try {
      const result = await evolve({
        parent: { config: target.config, name: target.name, url: target.url, hash: target.hash },
        suite,
        runCase: runCaseFn,
        proposer,
        params: p,
        signal,
        onEvent: (event) => {
          if (event.type === "progress") return this.progress({ stage: event.id === "c0" ? "Testing the published network" : `Testing ${event.id}`, ...event }, budget);
          if (event.type === "proposing") return this.progress({ stage: { mutate: "The critic and mutator are writing a change", prune: "The pruner is looking for savings", recombine: "Recombining two candidates" }[event.operator], id: null, done: 0, total: 0 }, budget);
          if (event.type === "baseline" && Number.isFinite(budget.maxTokens)) {
            // Keep the held-out tests' share, so evolving can never spend it.
            budget.hold(Math.min(budget.maxTokens * 0.4, holdoutRuns * event.individual.summary.tokens * 1.5));
          }
          this.state.events = [...this.state.events, event];
          if (event.individual) this.state.individuals = [...this.state.individuals.filter((i) => i.id !== event.individual.id), event.individual];
          this.update({ budget: budget.snapshot() });
        },
      });
      if (result.root.status !== "evaluated") throw new Error(result.stopReason === "provider" ? providerText(result.stopDetail) : result.stopDetail || "Stopped before the published network was measured.");
      budget.hold(0);
      this.update({ individuals: result.individuals.map(publicView) });
      const blocked = ["stopped", "provider"].includes(result.stopReason);
      const holdout = blocked
        ? { parent: null, champion: null, comparison: null, ended: null, reason: "The held-out tests did not run, because the run ended early." }
        : await scoreHoldout({ result, suite, runCase: runCaseFn, trials: p.holdoutTrials, concurrency: p.concurrency, onCase: (side, trial, done, total) => this.progress({ stage: `Held-out tests, ${side === "parent" ? "published network" : "descendant"}`, id: null, trial, done, total }, budget) });
      const secrets = model.secrets || [];
      const record = await buildRecord({ parent: { url: target.url, name: target.name, config: target.config }, result, holdout, suite, model: model.modelName, proposerModel: proposer.modelName, routerHost: model.routerHost, simulated: practice, secrets, usage: budget.snapshot() });
      const trial = result.root.trials[0];
      this.update({
        busy: false, phase: "done", result, holdout, record, budget: budget.snapshot(), progress: null,
        baseline: { trial, summary: result.root.summary, model: model.modelName, routerHost: model.routerHost, practice },
        notice: stopText(result.stopReason),
        error: result.stopReason === "provider" ? providerText(result.stopDetail) : null,
      });
      this.remember();
      return { simulated: practice, stopReason: result.stopReason, record: summarizeRecord(record) };
    } catch (error) {
      this.update({ phase: this.state.baseline ? "measured" : "loaded", progress: null, budget: budget.snapshot() });
      this.fail(error);
      throw error;
    } finally {
      this.abort = null;
    }
  }

  /** Whether there is a descendant to compare with the published network. */
  get hasDescendant() {
    const { result } = this.state;
    return Boolean(result && result.championId !== result.parentId);
  }

  /** What compareModels would run: which tests, and how many per model. */
  comparisonPlan() {
    const pair = this.hasDescendant && casesFor(this.state.suite, "holdout").length > 0;
    const split = pair ? "holdout" : "train";
    return { pair, split, runs: casesFor(this.state.suite, split).length * (pair ? 2 : 1) };
  }

  /** A score already paid for, when it came from this model at this provider. */
  measuredRow(name, routerHost, pair) {
    const { baseline, holdout, record } = this.state;
    if (pair) return !record.simulated && record.model === name && record.router_host === routerHost && holdout?.parent && holdout.champion ? modelRow(name, holdout.parent.trials, holdout.champion.trials, holdout.comparison) : null;
    return baseline && !baseline.practice && !baseline.partial && baseline.model === name && baseline.routerHost === routerHost ? modelRow(name, [baseline.trial]) : null;
  }

  /**
   * Run the same tests on several models at the visitor's provider. Before an evolution that
   * is the published network on the training tests. After one it is both networks on the
   * held-out tests, which shows whether a gain carries over to models it was not bred on.
   *
   * :param names: Model names, up to MAX_MODELS.
   * :return: {split, models: [{model, published, descendant, verdict, error}]}.
   */
  async compareModels(names) {
    const list = [...new Set((names || []).map((n) => String(n).trim()).filter(Boolean))];
    if (!list.length) throw new Error("Name at least one model.");
    if (list.length > MAX_MODELS) throw new Error(`Compare at most ${MAX_MODELS} models at once.`);
    if (!this.state.target || !this.state.suite) throw new Error("Load a network and its tests first.");
    const before = this.state.phase;
    const { pair, split, runs } = this.comparisonPlan();
    // Prices differ by model, so this run counts tokens and not dollars.
    const { target, suite, model, budget, signal } = this.begin("comparing", { practice: false, priced: false, budgetTokens: Math.max(100_000, runs * list.length * this.tokensPerCase() * 3), clear: { models: null } });
    const { result } = this.state;
    const concurrency = this.state.params.concurrency;
    const rows = [];
    let fatal = null;
    try {
      for (const name of list) {
        let row = this.measuredRow(name, model.routerHost, pair);
        if (!row) {
          const runCaseFn = this.runner({ ...model, modelName: name }, budget, signal);
          const show = (done, total, what) => this.progress({ stage: `${name}: ${what}`, id: null, trial: 1, done, total }, budget);
          let ended;
          if (pair) {
            const scored = await scoreHoldout({ result, suite, runCase: runCaseFn, trials: 1, concurrency, onCase: (side, t, done, total) => show(done, total, side === "parent" ? "published network" : "descendant") });
            ended = scored.ended;
            if (!ended) row = modelRow(name, scored.parent.trials, scored.champion.trials, scored.comparison);
          } else {
            const trial = await evaluateOnce({ config: target.config, suite, split, concurrency, runCase: runCaseFn, onCase: (done, total) => show(done, total, "published network") });
            ended = trial.ended;
            if (!ended) { row = modelRow(name, [trial]); this.rememberScore(name, trial, false); }
          }
          if (ended) {
            // One unknown model must not lose the others. A refused key or Stop ends it all.
            row = { model: name, error: ended.code === "provider_error" ? providerText(ended.message) : ended.message };
            if (ended.code !== "provider_error" || /\b40[123]\b/.test(ended.message)) fatal = ended;
          }
        }
        rows.push(row);
        this.update({ models: { split, pair, rows: [...rows] }, budget: budget.snapshot() });
        if (fatal) break;
      }
      const stopped = fatal && fatal.code !== "provider_error";
      this.update({ busy: false, phase: before, progress: null, budget: budget.snapshot(), notice: stopped ? "The comparison ended early. Finished models are shown." : null, error: fatal && !stopped ? providerText(fatal.message) : null });
      return { split, models: rows.map((r) => ({ model: r.model, published: r.published?.rate ?? null, descendant: r.descendant?.rate ?? null, verdict: r.comparison?.verdict ?? null, error: r.error || null })) };
    } catch (error) {
      this.update({ phase: before, progress: null, budget: budget.snapshot() });
      this.fail(error);
      throw error;
    } finally {
      this.abort = null;
    }
  }

  /** Whether askBoth would use the simulation: after a practice run, or with no model. */
  get asksPractice() {
    return this.practiceReady && (this.state.record ? this.state.record.simulated : !this.modelSource().ready);
  }

  /**
   * Put one question of the visitor's own to the published network and, when there is one,
   * to the descendant. Site actions are stand-ins, as in the tests. Nothing is scored.
   *
   * :param question: The question.
   * :return: {question, model, simulated, answers: [{network, text, actions, tokens}]}.
   */
  async askBoth(question) {
    const input = String(question || "").trim();
    if (!input) throw new Error("Type a question first.");
    if (input.length > MAX_QUESTION) throw new Error(`Keep the question under ${MAX_QUESTION} characters.`);
    const before = this.state.phase;
    const practice = this.asksPractice;
    const { target, model, budget, signal } = this.begin("asking", { practice, budgetTokens: practice ? Infinity : 250_000, clear: { asked: null } });
    try {
      const sides = [["Published", target.config], ...(this.hasDescendant ? [["Descendant", this.state.result.champion.config]] : [])];
      this.progress({ stage: sides.length > 1 ? "Asking both networks" : "Asking the published network" }, budget);
      const run = this.runner(model, budget, signal);
      const runs = await Promise.all(sides.map(([, config]) => run(config, { input })));
      const ended = runs.find((r) => r.errorCode);
      if (ended) throw new Error(ended.errorCode === "provider_error" ? providerText(ended.error) : ended.error);
      const asked = redact({ question: input, model: model.modelName, simulated: practice, answers: runs.map((r, i) => ({ network: sides[i][0], text: r.shown || r.answer || r.error || "", actions: r.actionCalls.map((c) => c.name), agents: r.agentsCalled, tokens: r.tokens.total })) }, model.secrets || []);
      this.update({ busy: false, phase: before, progress: null, budget: budget.snapshot(), asked });
      return asked;
    } catch (error) {
      this.update({ phase: before, progress: null, budget: budget.snapshot() });
      this.fail(error);
      throw error;
    } finally {
      this.abort = null;
    }
  }

  stop() {
    if (!this.abort) return { ok: false, reason: "Nothing is running." };
    this.abort.abort();
    this.update({ notice: "Stopping…" });
    return { ok: true };
  }

  /** Everything needed to check a finished run, in one object. */
  bundle() {
    const { result, holdout, record, target, suite } = this.state;
    if (!result || !record) throw new Error("Run an evolution first.");
    const secrets = this.modelSource().secrets || [];
    return { bundle_version: 1, record, parent: target.config, child: redact(result.champion.config, secrets), suite, answers: redact(collectAnswers(result, holdout), secrets) };
  }

  /** Keep the last few runs in this browser, so a reload does not lose a paid result. */
  remember() {
    try {
      const list = [{ id: `${Date.now()}`, summary: summarizeRecord(this.state.record), network: this.state.target.name, host: new URL(this.state.target.base).host, at: this.state.record.created_at, bundle: this.bundle() }, ...this.history()].slice(0, HISTORY_KEEP);
      for (let keep = list.length; keep > 0; keep--) {
        try { this.archive?.setItem(HISTORY_KEY, JSON.stringify(list.slice(0, keep))); return; } catch { /* full: keep fewer */ }
      }
    } catch { /* storage off */ }
  }

  history() {
    try { return JSON.parse(this.archive?.getItem(HISTORY_KEY) || "[]"); } catch { return []; }
  }

  /** Keep a line about each finished test, so scores outlast the page. */
  rememberScore(model, trial, simulated) {
    const { target, suite } = this.state;
    const score = { at: new Date().toISOString(), network: target.name, host: new URL(target.base).host, suite: suite.name, model, simulated, passed: trial.cases.filter((c) => c.pass).length, total: trial.cases.length };
    try { this.archive?.setItem(SCORES_KEY, JSON.stringify([score, ...this.scores()].slice(0, SCORES_KEEP))); } catch { /* storage full or off */ }
  }

  /** Past scores, newest first. */
  scores() {
    try { const list = JSON.parse(this.archive?.getItem(SCORES_KEY) || "[]"); return Array.isArray(list) ? list : []; } catch { return []; }
  }

  forgetHistory() {
    try { this.archive?.removeItem(HISTORY_KEY); this.archive?.removeItem(SCORES_KEY); } catch { /* storage off */ }
    this.emit();
  }

  /**
   * Put a record's parent and child through its held-out tests again.
   *
   * :param documents: {record, parent, child, suite}.
   * :param options: practice: use the built-in simulation.
   * :return: {parent, child, comparison, model, tokens, cost}.
   */
  async remeasure({ record, parent, child, suite }, { practice = false, trials = 2 } = {}) {
    if (this.state.busy) throw new Error("The lab is busy with another step.");
    const errors = validateSuite(suite);
    if (errors.length) throw new Error(`The tests are not valid: ${errors[0]}`);
    const name = record.parent.network;
    const model = practice
      ? { client: new PracticeModel({ seed: 2, delayMs: this.practiceDelayMs }), modelName: PRACTICE_MODEL }
      : this.model();
    const cases = casesFor(suite, "holdout").length;
    if (!cases) throw new Error("The suite has no held-out tests to run.");
    const budget = new Budget({ maxTokens: practice ? Infinity : cases * trials * 2 * Math.max(roughTokensPerCase(parent), roughTokensPerCase(child)) * 2, pricePerMillion: practice ? null : this.state.price });
    this.abort = new AbortController();
    const phase = this.state.phase;
    this.update({ busy: true, phase: "verifying", practice, startedAt: Date.now(), budget: budget.snapshot(), progress: { stage: "Starting", done: 0, total: 0 } });
    try {
      const { signal } = this.abort;
      const holdout = await scoreHoldout({
        result: { root: { id: "parent", config: parent }, champion: { id: "child", config: child } },
        suite, trials, concurrency: this.state.params.concurrency,
        runCase: (config, testCase) => runCase({ config, name, input: testCase.input, suite, model: model.client, modelName: model.modelName, budget, signal }),
        onCase: (side, trial, done, total) => this.progress({ stage: `Testing the ${side === "parent" ? "published network" : "descendant"}`, trial, done, total }, budget),
      });
      if (!holdout.parent) throw new Error(holdout.ended?.code === "provider_error" ? providerText(holdout.ended.message) : holdout.ended?.message || "The tests did not finish.");
      return { parent: holdout.parent, child: holdout.champion, comparison: holdout.comparison, model: model.modelName, tokens: budget.total, cost: budget.cost() };
    } finally {
      this.abort = null;
      this.update({ busy: false, phase, progress: null, budget: budget.snapshot() });
    }
  }

  /**
   * Check a record against its files, fetching the parent from its published URL when the
   * visitor allows it.
   *
   * :param documents: {record, parent, child, suite}.
   * :param options: fetchParent: also load the parent from record.parent.url.
   * :return: verifyRecord's result, plus publishedParent: {url, sha256} when fetched.
   */
  async verify({ record, parent, child, suite }, { fetchParent = false } = {}) {
    let source = null;
    if (fetchParent && record?.parent?.url) {
      const live = await loadTarget(record.parent.url, { fetchImpl: this.fetchImpl, consent: this.consent, approvedOrigins: this.approvedOrigins });
      source = { url: live.url, sha256: live.hash };
      this.lastParent = live.config;
      parent = parent && await hashJson(parent) === record.parent.sha256 ? parent : live.config;
    }
    const outcome = await verifyRecord(record, { parent, child, suite });
    if (source) {
      const same = source.sha256 === record.parent.sha256;
      outcome.checks.push({ id: "published_parent", label: "The site still publishes that parent network", status: same ? "pass" : "note", detail: same ? source.url : `${source.url} now publishes a different version. The record is about an earlier one.` });
    }
    return outcome;
  }

  /**
   * Draft a suite with Lineage's examiner agent, for a target with no published suite.
   */
  async draftSuite({ budgetTokens = 60_000, count = 14 } = {}) {
    const { target } = this.state;
    if (!target) throw new Error("Load a network first.");
    if (this.state.busy) throw new Error("The lab is busy with another step.");
    if (!this.lineageConfig) throw new Error("Lineage's own network did not load.");
    const model = this.model();
    const budget = new Budget({ maxTokens: budgetTokens });
    this.abort = new AbortController();
    this.update({ busy: true, error: null, notice: null, phase: "drafting", startedAt: Date.now(), budget: budget.snapshot(), progress: { stage: "The examiner is writing tests", done: 0, total: 0 } });
    try {
      const proposer = new AgentProposer({ lineageConfig: this.lineageConfig, model: model.client, modelName: this.state.proposerModel || model.modelName, budget, signal: this.abort.signal });
      const { suite, dropped } = await proposer.draftSuite({ config: target.config, name: target.name, url: target.url, manifestEntry: target.entry, count });
      this.update({ busy: false, phase: "loaded", progress: null, budget: budget.snapshot(), notice: dropped.length ? `${dropped.length} drafted case(s) were invalid and dropped.` : null });
      if (!suite.cases.length) throw new Error("The examiner wrote no valid cases. Try again or upload a suite.");
      return this.setSuite(suite, "drafted by Lineage's examiner ");
    } catch (error) {
      this.update({ phase: "loaded", progress: null });
      this.fail(error);
      throw error;
    } finally {
      this.abort = null;
    }
  }

  /**
   * The files to download after a run.
   *
   * :return: [{name, text}].
   */
  async exportFiles() {
    const { record, child, suite, ...rest } = this.bundle();
    const { name } = this.state.target;
    return [
      { name: `${name}.network.json`, what: "The descendant, a drop-in replacement", text: `${JSON.stringify(child, null, 2)}\n` },
      { name: `${name}.lineage.json`, what: "The lineage record", text: recordText(record) },
      { name: `${name}.suite.json`, what: "The test suite", text: `${JSON.stringify(suite, null, 2)}\n` },
      { name: `${name}.bundle.json`, what: "All of it in one file with every answer, for Verify", text: `${JSON.stringify({ ...rest, record, child, suite }, null, 1)}\n` },
    ];
  }

  /**
   * The manifest entry a publisher can add to say which model the network was tested on.
   */
  testedModelSnippet() {
    const { record } = this.state;
    return record && !record.simulated ? JSON.stringify({ "x-tested-models": [record.tested_model_entry] }, null, 2) : null;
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
      practice_run: { available: this.practiceReady, last_run_simulated: s.practice, note: "Practice runs use a rule-based simulation, need no key, and say nothing about real models." },
      progress: s.progress,
      suite: s.suite ? { name: s.suite.name, source: s.suiteSource, train: casesFor(s.suite, "train").length, holdout: casesFor(s.suite, "holdout").length, sha256: await hashJson(s.suite) } : null,
      baseline: s.baseline ? { passRate: s.baseline.summary.passRate, tokensPerCase: Math.round(s.baseline.summary.tokens), failed: s.baseline.trial.cases.filter((c) => !c.pass).map((c) => ({ id: c.id, failed: c.checks.filter((k) => !k.pass).map((k) => k.detail) })) } : null,
      publisher_says_tested_on: s.claims,
      model_comparison: s.models ? { tests: s.models.split, models: s.models.rows.map((r) => ({ model: r.model, published: r.published?.rate ?? null, descendant: r.descendant?.rate ?? null, verdict: r.comparison?.verdict ?? null, error: r.error || null })) } : null,
      candidates: s.individuals.map((i) => ({ id: i.id, operator: i.operator, status: i.status, passRate: i.summary?.passRate ?? null, tokens: i.summary ? Math.round(i.summary.tokens) : null, rationale: i.rationale, rejectedFor: (i.violations || []).map((v) => v.message) })).slice(-20),
      record: s.record ? summarizeRecord(s.record) : null,
      budget: s.budget,
      estimates: s.suite ? { baseline: this.estimate("baseline"), evolve: this.estimate("evolve") } : null,
    };
  }
}

/** One model's line in a comparison. */
function modelRow(model, published, descendant = null, comparison = null) {
  const side = (trials) => {
    const cases = trials.flatMap((t) => t.cases);
    const ci = wilson(cases.filter((c) => c.pass).length, cases.length);
    return { ...ci, tokens: cases.reduce((sum, c) => sum + c.tokens, 0) / (cases.length || 1), cases: Object.fromEntries([...caseRates(trials)].map(([id, r]) => [id, r.rate])) };
  };
  return { model, published: side(published), descendant: descendant ? side(descendant) : null, comparison };
}

/** Say what a provider error means for the visitor. */
function providerText(message) {
  const text = String(message || "the AI provider failed");
  if (/\b401\b|\b403\b/.test(text)) return `The AI provider refused your key. Check it in Model settings. (${text})`;
  if (/\b402\b/.test(text)) return `Your AI provider account is out of credit. (${text})`;
  if (/\b404\b/.test(text)) return `The AI provider does not know this model or address. Check both in Model settings. (${text})`;
  if (/\b429\b/.test(text)) return `The AI provider kept saying it is too busy, even after waiting. Lower "Tests at once" or try later. (${text})`;
  return `The AI provider could not be reached or failed, so the run stopped. This is not counted against the network. (${text})`;
}

function stopText(reason) {
  return {
    budget: "The token budget ran out, so the search ended early.",
    stopped: "You stopped the run. These are the results so far.",
    plateau: "The search ended early: two generations in a row brought no improvement.",
  }[reason] || null;
}

export function summarizeRecord(record) {
  return {
    parent_sha256: record.parent.sha256,
    child_sha256: record.child.sha256,
    same_as_parent: record.child.same_as_parent,
    model: record.model,
    simulated: record.simulated,
    verdict: record.holdout_comparison?.verdict ?? null,
    train: { parent: record.results.parent.train?.pass_rate, child: record.results.child.train?.pass_rate },
    holdout: { parent: record.results.parent.holdout?.pass_rate ?? null, child: record.results.child.holdout?.pass_rate ?? null },
    tokens_per_case: { parent: record.results.parent.train?.tokens_per_case, child: record.results.child.train?.tokens_per_case },
    operators: record.operators.map((o) => `${o.operator}: ${o.rationale}`),
    gate_passed: record.capability_gate.passed,
  };
}
