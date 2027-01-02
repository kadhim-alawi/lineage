// The lab's interface. It renders from lab.state and calls the lab's methods; it holds no
// results of its own. Each part re-renders only when what it shows has changed.

import { casesFor } from "./suite.js";
import { lineDiff } from "./operators.js";
import { MAX_MODELS, PRESETS } from "./lab.js";
import { CLEAR_GAINS, VERDICT_TEXT, wilson } from "./stats.js";
import { familyTree, scatter, intervals } from "./charts.js";
import { h, fill, pct, num, compact, short, plural, time, money, download, ask } from "./dom.js";

const answerChecks = (c) => h("ul", { class: "checks" }, c.checks.map((k) => h("li", { class: k.pass ? "ok" : "no" }, k.pass ? checkText(k) : k.detail)));

function checkText(check) {
  return check.detail && check.detail !== "ok" ? check.detail : check.type.replace(/_/g, " ");
}

export class LabView {
  /**
   * :param root: The workspace element; slot: where the URL form goes in the hero.
   * :param options: hero (hidden once a network is loaded), openModel (opens model settings).
   */
  constructor(root, slot, { hero, openModel }) {
    this.root = root;
    this.slot = slot;
    this.hero = hero;
    this.openModel = openModel;
    this.selected = null;
    this.seen = new Map();
  }

  attach(lab, demos) {
    this.lab = lab;
    this.demos = demos;
    this.urlInput = h("input", { id: "target-url", type: "url", required: true, placeholder: "https://site.example/network_name", autocomplete: "url", spellcheck: "false", autocapitalize: "none" });
    this.loadButton = h("button", { type: "submit" }, "Load network");
    this.practiceButton = h("button", { type: "button", class: "practice", id: "practice", onclick: () => this.practice() }, "Watch a practice run");
    this.heroNote = h("div", { role: "alert" });
    this.slot.replaceChildren(
      h("form", { id: "target-form", onsubmit: (event) => { event.preventDefault(); this.load(this.urlInput.value); } },
        h("label", { for: "target-url" }, "Network URL"),
        h("div", { class: "url" }, this.urlInput, this.loadButton)),
      this.heroNote,
      h("div", { class: "buttons" }, demos.some((d) => d.practice) ? this.practiceButton : null,
        demos.map((demo) => h("button", { type: "button", class: "text", onclick: () => { this.urlInput.value = demo.url; this.load(demo.url); } }, `Load ${demo.label}`))),
      demos.some((d) => d.practice) ? h("p", { class: "or" }, "A practice run needs no key. It evolves a demo ferry company's assistant on a simulated model, in under a minute.") : null);

    const part = (id, attrs = {}) => { const el = h("div", { id, ...attrs }); return el; };
    this.parts = {
      strip: part("part-strip"), message: part("part-message"), results: part("part-results"), evolution: part("part-evolution"), run: part("part-run"), models: part("part-models"),
      ask: part("part-ask"), tests: part("part-tests"), reach: part("part-reach"), history: part("part-history"),
    };
    this.live = h("p", { class: "sr", role: "status", "aria-live": "polite" });
    this.root.append(...Object.values(this.parts), this.runbar = this.makeRunbar(), this.live);
    lab.addEventListener("change", () => this.render());
    lab.addEventListener("progress", () => this.renderProgress());
    setInterval(() => { if (lab.state.busy) this.renderProgress(); }, 1000);
    // Charts are drawn for the screen's size, so draw them again when it changes class.
    matchMedia("(max-width: 639px)").addEventListener("change", () => { this.seen.clear(); this.render(); });
    this.render();
  }

  prefill(url) {
    this.urlInput.value = url;
  }

  async act(fn) {
    try {
      return await fn();
    } catch (error) {
      if (!this.lab.state.error) this.lab.update({ error: String(error?.message || error) });
      return null;
    }
  }

  async load(url) {
    this.selected = null;
    const result = await this.act(() => this.lab.loadTarget(url));
    if (result && result.ok !== false) {
      this.parts.strip.querySelector("h1")?.focus();
      window.scrollTo({ top: 0 });
    }
    return result && result.ok !== false;
  }

  /** Load the demo if needed, then evolve it on the built-in simulation. */
  async practice() {
    if (!this.lab.practiceReady && !await this.load(this.demos.find((d) => d.practice).url)) return;
    this.selected = null;
    await this.act(() => this.lab.evolve({ practice: true }));
  }

  /**
   * Ask before contacting a site. Nothing is fetched until the visitor chooses.
   */
  async askConsent({ origin, purpose, url }) {
    const host = new URL(origin).host;
    const answer = await ask({
      title: `Contact ${host}?`,
      body: [h("p", {}, purpose), h("dl", {}, h("dt", {}, "First request"), h("dd", {}, url), h("dt", {}, "What is sent"), h("dd", {}, "Only the request, with no key and no cookies."))],
      actions: [{ label: `Allow ${host}`, value: "allow", class: "main" }, { label: "Don't contact it", value: "decline" }],
    });
    return answer === "allow" ? "allow" : "decline";
  }

  /** Re-render a part only when one of its inputs changed. */
  when(name, deps, draw) {
    const before = this.seen.get(name);
    if (before && before.length === deps.length && before.every((d, i) => Object.is(d, deps[i]))) return;
    this.seen.set(name, deps);
    fill(this.parts[name], draw());
  }

  render() {
    const st = this.lab.state;
    const model = this.lab.modelSource();
    const modelKey = model.ready ? `${model.modelName}@${model.routerHost}` : model.reason;
    this.hero.hidden = Boolean(st.target);
    this.loadButton.disabled = st.busy;
    this.practiceButton.disabled = st.busy;
    fill(this.heroNote, st.error && !st.target ? h("div", { class: "note bad" }, h("p", {}, st.error)) : null);
    this.when("strip", [st.target, st.claims, st.busy], () => this.drawStrip(st));
    this.when("message", [st.error, st.notice, st.target], () => (st.target && (st.error || st.notice) ? h("div", { class: `note ${st.error ? "bad" : ""}`, role: st.error ? "alert" : "status" }, st.error ? h("p", {}, st.error) : null, st.notice ? h("p", {}, st.notice) : null) : null));
    this.when("results", [st.record, st.holdout, st.baseline, st.busy], () => (st.record ? this.drawResults(st) : st.baseline && !st.busy ? this.drawBaseline(st) : null));
    this.when("run", [st.target, st.suite, st.busy, modelKey, st.preset, st.params, st.budgetTokens, st.price, st.proposerModel, st.baseline], () => (st.target && st.suite && !st.busy ? this.drawRun(st, model) : null));
    // Before a result, evolving comes first. After one, trying the descendant does.
    const first = Boolean(st.record);
    if (first !== this.askFirst) { this.askFirst = first; if (first) this.parts.run.before(this.parts.ask); else this.parts.models.after(this.parts.ask); }
    this.when("ask", [st.target, st.suite, st.asked, st.busy, st.result, modelKey], () => (st.target && st.suite && (model.ready || this.lab.practiceReady) ? this.drawAsk(st, model) : null));
    this.when("models", [st.target, st.suite, st.models, st.busy, st.baseline, st.result, modelKey], () => (st.target && st.suite && (model.ready || st.models) ? this.drawModels(st, model) : null));
    this.when("evolution", [st.individuals, st.events, st.result, this.selected], () => (st.individuals.length ? this.drawEvolution(st) : null));
    this.when("tests", [st.target, st.suite, st.suiteErrors, st.baseline, st.result, st.holdout, st.busy, modelKey], () => (st.target ? this.drawTests(st, model) : null));
    this.when("reach", [st.target, st.lint, st.claims], () => (st.target ? this.drawReach(st) : null));
    this.when("history", [st.record, st.target, st.phase], () => this.drawHistory(st));
    this.runbar.hidden = !st.busy || !st.progress;
    this.renderProgress();
  }

  drawStrip(st) {
    if (!st.target) return null;
    return h("div", { class: "strip" },
      h("div", {}, h("h1", { tabindex: "-1" }, st.target.name), h("p", { class: "soft" }, `Published by ${new URL(st.target.base).host}, version ${short(st.target.hash)}`), st.claims.length ? h("p", { class: "soft", id: "claims" }, claimsText(st.claims)) : null),
      h("div", { class: "buttons" }, h("button", { type: "button", "data-k": "change", disabled: st.busy, onclick: () => { this.lab.unload(); this.urlInput.focus(); } }, "Load another network")));
  }

  makeRunbar() {
    this.stage = h("p", {});
    this.meter = h("p", { class: "fine" });
    this.track = h("span");
    return h("div", { class: "runbar", hidden: true },
      this.stage, this.meter,
      h("button", { type: "button", id: "stop", onclick: () => this.lab.stop() }, "Stop"),
      h("div", { class: "track", "aria-hidden": "true" }, this.track));
  }

  renderProgress() {
    const st = this.lab.state;
    if (!st.busy || !st.progress) return;
    const { stage, trial, done, total } = st.progress;
    const text = `${stage}${trial > 1 ? `, run ${trial}` : ""}${total ? `: ${done} of ${total}` : "…"}`;
    this.stage.textContent = text;
    // Screen readers get the stage, not every finished test.
    if (this.live.textContent !== stage) this.live.textContent = stage;
    const b = st.budget;
    const spent = b ? `${num(b.total)}${b.maxTokens ? (Number.isFinite(b.maxTokens) ? ` of ${compact(b.maxTokens)}` : "") : ""} ${st.practice ? "simulated " : ""}tokens${b.cost !== null && b.cost !== undefined ? `, ${money(b.cost)}` : ""}${b.retries ? `, waited for the provider ${plural(b.retries, "time")}` : ""}` : "";
    this.meter.textContent = [st.practice ? "Practice run, not an AI model" : null, spent, st.startedAt ? time((Date.now() - st.startedAt) / 1000) : null].filter(Boolean).join(" · ");
    this.track.style.width = `${total ? Math.round((done / total) * 100) : 0}%`;
  }

  drawRun(st, model) {
    const e = this.lab.estimate("evolve");
    const b = this.lab.estimate("baseline");
    const set = (fields) => this.lab.configure(fields);
    const param = (key, value) => set({ params: { ...st.params, [key]: value } });
    const number = (key, label, hint, min, max) => h("label", {}, label, h("input", { id: `p-${key}`, "data-k": `p-${key}`, type: "number", min, max, value: st.params[key], onchange: (event) => param(key, Math.min(max, Math.max(min, Math.round(Number(event.target.value)) || min))) }), h("small", {}, hint));
    const preset = h("fieldset", { class: "presets" }, h("legend", {}, "How hard to search"), Object.entries(PRESETS).map(([key, p]) => h("label", {}, h("input", { type: "radio", name: "preset", value: key, "data-k": `preset-${key}`, checked: st.preset === key, onchange: () => this.lab.setPreset(key) }), p.label, h("small", {}, p.hint))));
    const price = (side) => (event) => {
      const value = event.target.value === "" ? null : Math.max(0, Number(event.target.value) || 0);
      const next = { input: st.price?.input ?? 0, output: st.price?.output ?? 0, [side]: value ?? 0 };
      set({ price: next.input || next.output ? next : null });
    };
    const practice = this.lab.practiceReady ? h("button", { type: "button", id: "run-practice", "data-k": "run-practice", class: model.ready ? "" : "main", onclick: () => this.practice() }, "Practice run, no key") : null;
    return h("section", { class: "panel", "aria-labelledby": "run-h" },
      h("h2", { id: "run-h" }, st.record ? "Run it again" : "Evolve this network"),
      h("div", { class: "run" },
        h("div", {}, preset,
          h("details", { "data-k": "advanced" }, h("summary", {}, "More settings"),
            h("div", { class: "grid3" },
              number("generations", "Generations", "Rounds of breeding", 1, 10),
              number("offspring", "Children per round", "Changes tried each round", 1, 8),
              number("frontTrials", "Repeat tests", "Runs behind each leading score", 1, 5),
              number("holdoutTrials", "Repeat held-out tests", "Runs behind the final score", 1, 8),
              number("concurrency", "Tests at once", "Lower it if your provider says it is busy", 1, 12),
              number("seed", "Seed", "Same seed, same choices", 1, 1_000_000)),
            h("div", { class: "grid3" },
              h("label", {}, "Token budget", h("input", { id: "budget", "data-k": "budget", type: "number", min: 20000, step: 10000, value: st.budgetTokens || "", placeholder: num(this.lab.suggestedBudget()), onchange: (event) => set({ budgetTokens: event.target.value ? Math.max(20_000, Number(event.target.value)) : null }) }), h("small", {}, "A hard stop. Empty means the suggested budget.")),
              h("label", {}, "Model for Lineage's agents", h("input", { id: "proposer", "data-k": "proposer", value: st.proposerModel, placeholder: model.ready ? model.modelName : "Same model", spellcheck: "false", onchange: (event) => set({ proposerModel: event.target.value.trim() }) }), h("small", {}, "A stronger model at your provider often writes better changes.")),
              h("label", {}, "Input price", h("input", { id: "price-in", "data-k": "price-in", type: "number", min: 0, step: "0.01", value: st.price?.input ?? "", placeholder: "$ per million tokens", onchange: price("input") }), h("small", {}, "Optional, to show costs in dollars.")),
              h("label", {}, "Output price", h("input", { id: "price-out", "data-k": "price-out", type: "number", min: 0, step: "0.01", value: st.price?.output ?? "", placeholder: "$ per million tokens", onchange: price("output") }), h("small", {}, "Optional."))))),
        h("div", {},
          model.ready
            ? h("p", { class: "cost" }, h("strong", {}, `About ${compact(e.tokens)} tokens`), [money(e.cost), `around ${time(e.seconds)}`, `on ${model.modelName}`].filter(Boolean).join(", "))
            : h("p", { class: "cost" }, h("strong", {}, "No model yet"), "Evolving runs on your own AI provider account."),
          h("p", { class: "soft" }, model.ready
            ? `${st.baseline && !st.baseline.practice ? "Estimated from your last test of this network. " : "A rough estimate until the network has been tested once. "}The run stops at ${compact(this.lab.budgetLimit())} tokens at the latest. Your provider bills you.`
            : "Choose a provider and add a key. It stays in this browser."),
          h("div", { class: "buttons" },
            model.ready ? h("button", { type: "button", class: "main", id: "evolve", "data-k": "evolve", onclick: () => { this.selected = null; this.act(() => this.lab.evolve()); } }, "Evolve") : null,
            model.ready ? h("button", { type: "button", id: "baseline", "data-k": "baseline", onclick: () => this.act(() => this.lab.measureBaseline()) }, `Only test it (${compact(b.tokens)} tokens)`) : null,
            practice,
            model.ready ? null : h("button", { type: "button", class: practice ? "" : "main", "data-k": "setup", onclick: () => this.openModel() }, "Set up model")))));
  }

  /** One question of the visitor's own, to both networks. */
  drawAsk(st, model) {
    const both = this.lab.hasDescendant;
    const practice = this.lab.asksPractice;
    const input = h("input", { id: "ask-input", "data-k": "ask-input", maxlength: 500, autocomplete: "off", required: true, placeholder: st.suite.cases[0]?.input || "", value: this.question ?? st.asked?.question ?? "", oninput: (event) => { this.question = event.target.value; } });
    return h("section", { class: "panel", "aria-labelledby": "ask-h" },
      h("h2", { id: "ask-h" }, both ? "Ask both yourself" : "Ask it yourself"),
      h("p", { class: "soft" }, practice ? "The simulation answers, not an AI model. It understands only questions like those in the tests." : `Runs on ${model.modelName} and costs a few thousand tokens. Actions are recorded stand-ins, so dates and bookings outside the tests may have no answer.`),
      h("form", { class: "ask", onsubmit: (event) => { event.preventDefault(); this.act(() => this.lab.askBoth(input.value)); } },
        h("label", { for: "ask-input" }, "Your question"),
        h("div", { class: "url" }, input, h("button", { type: "submit", "data-k": "ask-go", disabled: st.busy }, both ? "Ask both" : "Ask"))),
      st.asked ? h("div", { id: "asked" },
        h("p", { class: "question" }, st.asked.question),
        h("div", { class: "answers" }, st.asked.answers.map((a) => h("div", { class: `answer ${a.network === "Published" ? "parent-a" : "champ-a"}` }, h("h3", {}, a.network), h("blockquote", { tabindex: "0", "aria-label": `${a.network} answer` }, a.text || "(no answer)"),
          h("p", { class: "fine" }, [a.actions.length ? `Actions: ${a.actions.join(", ")}` : "No actions", `${num(a.tokens)} tokens`].join(" · "))))),
        h("p", { class: "fine" }, st.asked.simulated ? "Simulated answers. Not scored." : `Answered by ${st.asked.model}. Not scored.`)) : null);
  }

  /** The same tests on several models: where the network holds up, and where a gain does. */
  drawModels(st, model) {
    const plan = this.lab.comparisonPlan();
    const rows = st.models?.rows || [];
    const scored = rows.filter((r) => !r.error);
    const input = h("input", { id: "models", "data-k": "models", value: this.modelNames ?? (model.ready ? `${model.modelName}, ` : ""), spellcheck: "false", autocomplete: "off", autocapitalize: "none", oninput: (event) => { this.modelNames = event.target.value; cost(); } });
    const button = h("button", { type: "button", id: "compare", "data-k": "compare", disabled: st.busy || !model.ready, onclick: () => this.act(() => this.lab.compareModels(names())) });
    const names = () => [...new Set(input.value.split(/[,\n]/).map((n) => n.trim()).filter(Boolean))];
    const cost = () => {
      const fresh = model.ready ? names().filter((n) => !this.lab.measuredRow(n, model.routerHost, plan.pair)).length : 0;
      button.textContent = `Compare (about ${compact(fresh * plan.runs * this.lab.tokensPerCase())} tokens)`;
    };
    cost();
    const pair = st.models?.pair;
    const rate = (side) => (side ? h("span", {}, h("strong", {}, pct(side.rate)), h("span", { class: "fine" }, ` ${side.passed} of ${side.total}`), h("span", { class: "meter", "aria-hidden": "true" }, bar(side.rate))) : "–");
    const split = scored.length > 1 ? st.suite.cases.filter((c) => c.split === st.models.split && new Set(scored.map((r) => r.published.cases[c.id])).size > 1) : [];
    return h("section", { class: "panel", "aria-labelledby": "mod-h" },
      h("h2", { id: "mod-h" }, scored.length > 1 ? modelsTitle(scored, pair) : "Does it hold up on other models?"),
      h("p", {}, plan.pair
        ? "Visitors bring their own model. Run the published network and the descendant on models the descendant was not bred on, using the held-out tests."
        : "Visitors bring their own model, and a network tuned for one may do badly on another. Run the training tests on several at your provider."),
      rows.length ? h("div", { class: "scroll", "data-scroll": "models", tabindex: "0", role: "region", "aria-label": "Scores by model" }, h("table", { class: "scores" },
        h("caption", { class: "sr" }, `Share of ${pair ? "held-out" : "training"} tests passed, by model`),
        h("thead", {}, h("tr", {}, ["Model", "Published", pair ? "Descendant" : null, pair ? "Verdict" : null, "Tokens per test"].filter(Boolean).map((t) => h("th", { scope: "col" }, t)))),
        h("tbody", {}, rows.map((r) => h("tr", {}, h("th", { scope: "row" }, r.model),
          r.error ? h("td", { colspan: pair ? 4 : 2, class: "fail" }, r.error) : [
            h("td", { class: "parent" }, rate(r.published)),
            pair ? h("td", { class: "champ" }, rate(r.descendant)) : null,
            pair ? h("td", {}, { better: "Better", likely_better: "Probably better", no_clear_difference: "No clear difference", worse: "Worse" }[r.comparison?.verdict] || "–") : null,
            h("td", {}, pair ? `${num(r.published.tokens)} to ${num(r.descendant.tokens)}` : num(r.published.tokens))]))))) : null,
      split.length ? h("details", { "data-k": "split" }, h("summary", {}, `${plural(split.length, "question")} split the models`),
        h("div", { class: "scroll", "data-scroll": "split", tabindex: "0", role: "region", "aria-label": "Questions that split the models" }, h("table", { class: "scores" },
          h("caption", { class: "sr" }, "The published network, by question and model"),
          h("thead", {}, h("tr", {}, h("th", { scope: "col" }, "Question"), scored.map((r) => h("th", { scope: "col" }, r.model)))),
          h("tbody", {}, split.map((c) => h("tr", {}, h("th", { scope: "row" }, c.input), scored.map((r) => { const x = r.published.cases[c.id]; return h("td", { class: x === 1 ? "pass" : x ? "" : "fail" }, x === 1 ? "passes" : x ? pct(x) : x === 0 ? "fails" : "–"); }))))))) : null,
      scored.length ? h("p", { class: "fine" }, `A model tested here for the first time answers each question once, so a gap of one or two questions may be chance.`) : null,
      model.ready ? h("div", { class: "ask" }, h("label", { for: "models" }, "Models"), h("div", { class: "url" }, input, button), h("p", { class: "fine" }, `Up to ${MAX_MODELS} names, separated by commas, spelled as your provider spells them. Scores you already have are reused.`)) : null);
  }

  drawEvolution(st) {
    const champion = st.result?.championId;
    const select = (id) => { this.selected = this.selected === id ? null : id; this.render(); };
    const chosen = st.individuals.find((i) => i.id === this.selected);
    const count = (status) => st.individuals.filter((i) => i.status === status).length;
    return h("section", { class: "panel", "aria-labelledby": "evo-h" },
      h("h2", { id: "evo-h" }, "The family tree"),
      h("p", { class: "soft" }, `${plural(count("evaluated") - 1, "descendant")} tested, ${count("culled")} dropped early, ${count("rejected")} rejected before running. Select one to see what changed and why.`),
      h("div", { class: "charts" },
        h("figure", {}, familyTree(st.individuals, champion, this.selected, select), h("figcaption", {}, "Each row is a generation. The number is the share of training tests passed. A cross is a child the rules rejected; a dash is one dropped for scoring below the published network.")),
        h("figure", {}, scatter(st.individuals, champion, this.selected, select), h("figcaption", {}, "Higher is better, further left is cheaper. The dashed line joins the best trade-offs."))),
      chosen ? this.drawDetail(chosen, champion) : null,
      h("details", { "data-k": "log" }, h("summary", {}, "Run log"), h("ol", { class: "log", "data-scroll": "log" }, st.events.map(eventText).filter(Boolean).map((t) => h("li", {}, t)))));
  }

  drawDetail(i, champion) {
    const title = i.operator === "parent" ? "The published network" : `${i.id}${i.id === champion ? ", the best descendant" : ""}`;
    const how = { mutate: "a change by the mutator", recombine: "recombination", prune: "a saving by the pruner" }[i.operator];
    return h("div", { class: "detail" },
      h("h3", {}, title),
      h("p", { class: "soft" }, [how ? `Bred from ${i.parents.join(" and ")} by ${how}` : null, i.summary ? `${pct(i.summary.passRate)} of training tests, ${num(i.summary.tokens)} tokens per test, ${plural(i.trials, "run")}` : null].filter(Boolean).join(". ")),
      i.violations.length ? h("ul", { class: "checks" }, i.violations.map((v) => h("li", { class: "no" }, v.message))) : null,
      i.status === "culled" ? h("p", {}, "Dropped early: too many tests had failed for it to catch up with the published network.") : null,
      i.operator !== "parent" && i.rationale ? h("p", {}, i.rationale) : null,
      i.diagnosis ? h("details", { "data-k": "diagnosis" }, h("summary", {}, "What the critic saw"), h("pre", {}, i.diagnosis)) : null,
      i.edits?.length ? h("details", { "data-k": "edits", open: true }, h("summary", {}, plural(i.edits.length, "edit")), i.edits.map((edit) => h("pre", {}, editText(edit)))) : null);
  }

  drawTests(st, model) {
    const upload = h("input", { id: "suite-file", type: "file", accept: ".json,application/json", class: "sr", tabindex: "-1", "aria-label": "Test suite file", onchange: (event) => this.uploadSuite(event.target) });
    const related = (st.suite?.related || []).map((r) => h("button", { type: "button", "data-k": `related-${r.file}`, disabled: st.busy, onclick: () => this.act(() => this.lab.loadPublishedSuite(r.file)) }, `Use ${r.label}`));
    const tools = h("div", { class: "buttons" }, related,
      st.suite ? h("button", { type: "button", "data-k": "add-test", disabled: st.busy, onclick: () => this.addTest() }, "Add a test") : null,
      st.suite ? h("button", { type: "button", "data-k": "edit-suite", disabled: st.busy, onclick: () => this.editSuite() }, "Edit as JSON") : null,
      h("button", { type: "button", "data-k": "upload", disabled: st.busy, onclick: () => upload.click() }, "Upload tests"), upload,
      model.ready ? h("button", { type: "button", "data-k": "draft", disabled: st.busy, onclick: () => this.act(() => this.lab.draftSuite()) }, st.suite ? "Draft new tests with AI" : "Draft tests with AI") : null);
    const errors = st.suiteErrors.length ? h("div", { class: "note bad", role: "alert" }, h("p", {}, "Those tests can't be used:"), h("ul", {}, st.suiteErrors.slice(0, 8).map((e) => h("li", {}, e)))) : null;
    if (!st.suite) {
      return h("section", { class: "panel", "aria-labelledby": "tests-h" }, h("h2", { id: "tests-h" }, "This network needs tests"),
        h("p", {}, `${new URL(st.target.base).host} publishes none (${st.target.name}.suite.json). ${model.ready ? "Lineage's examiner can draft some from the network's own description. Read them before you trust the score." : "Set up a model and Lineage can draft some, or upload your own."}`),
        h("div", { class: "buttons" }, model.ready ? null : h("button", { type: "button", class: "main", "data-k": "setup2", onclick: () => this.openModel() }, "Set up model")), tools, errors);
    }
    const train = casesFor(st.suite, "train").length;
    const holdout = casesFor(st.suite, "holdout").length;
    const sides = this.caseRuns(st);
    return h("section", { class: "panel", "aria-labelledby": "tests-h" },
      h("h2", { id: "tests-h" }, st.result ? "Every test, before and after" : "The tests"),
      h("p", {}, `${st.suite.name}: ${plural(train, "training test")} and ${holdout} held out, ${st.suiteSource}. `, st.suite.mode === "home" ? "The site's actions are recorded stand-ins, so nothing is really booked or sent." : "Run as another site would run the network, without the site's own actions."),
      h("p", { class: "soft" }, "Lineage's agents see only training tests. Held-out tests decide the final score."),
      holdout > 0 && holdout < 8 ? h("p", { class: "note warn" }, `With ${plural(holdout, "held-out test")}, even a real gain will often look like luck. Eight or more gives a clearer answer.`) : null,
      holdout === 0 ? h("p", { class: "note warn" }, "There are no held-out tests, so nothing can show that a gain is real. Mark some tests as held out.") : null,
      h("ul", { class: "cases" },
        h("li", { class: "head", "aria-hidden": "true" }, h("span", {}, "Question"), h("span", {}, "Kind"), h("span", {}, "Published"), h("span", {}, st.result ? "Descendant" : "")),
        st.suite.cases.map((c) => this.drawCase(st, c))),
      tools, errors);
  }

  /** The runs to show for a case: [{label, kind, runs}]. */
  caseRuns(st) {
    if (st.result) {
      const same = st.result.championId === st.result.parentId;
      return [
        { label: "Published", kind: "parent-a", train: st.result.root.trials, holdout: st.holdout?.parent?.trials || [] },
        same ? null : { label: "Descendant", kind: "champ-a", train: st.result.champion.trials, holdout: st.holdout?.champion?.trials || [] },
      ].filter(Boolean);
    }
    return st.baseline ? [{ label: "Published", kind: "parent-a", train: [st.baseline.trial], holdout: [] }] : [];
  }

  drawCase(st, c) {
    const sides = this.caseRuns(st).map((side) => ({ ...side, runs: side[c.split].map((t) => t.cases.find((x) => x.id === c.id)).filter(Boolean) }));
    const mark = (side) => {
      if (!side?.runs.length) return h("span", { class: "soft" }, side ? "not run" : "");
      const ok = side.runs.filter((r) => r.pass).length;
      const n = side.runs.length;
      return h("span", { class: ok === n ? "pass" : ok ? "" : "fail" }, h("span", { class: "sr" }, `${side.label}: `), ok === n ? "passes" : ok ? `${ok} of ${n}` : "fails");
    };
    return h("li", {}, h("details", { "data-k": `case-${c.id}` },
      h("summary", {}, h("span", {}, c.input), h("span", { class: "badge" }, c.split === "holdout" ? "held out" : "training"), mark(sides[0]), mark(sides[1])),
      h("div", { class: "body" },
        sides.some((x) => x.runs.length)
          ? h("div", { class: "answers" }, sides.filter((x) => x.runs.length).map((side) => {
            const run = side.runs.find((r) => !r.pass) || side.runs[0];
            return h("div", { class: `answer ${side.kind}` }, h("h4", {}, side.label), h("blockquote", {}, run.answer || run.error || "(no answer)"), answerChecks(run),
              h("p", { class: "fine" }, [run.agentsCalled.length ? `Agents: ${run.agentsCalled.join(", ")}` : null, run.actionCalls.length ? `Actions: ${run.actionCalls.map((a) => a.name).join(", ")}` : "No actions", `${num(run.tokens)} tokens`].filter(Boolean).join(" · ")));
          }))
          : h("ul", { class: "checks" }, c.checks.map((k) => h("li", {}, wantText(k)))),
        st.busy ? null : h("div", { class: "buttons" },
          h("button", { type: "button", class: "text", "data-k": `split-${c.id}`, onclick: () => this.change((suite) => { const item = suite.cases.find((x) => x.id === c.id); item.split = item.split === "holdout" ? "train" : "holdout"; }) }, c.split === "holdout" ? "Use for training" : "Hold it out"),
          h("button", { type: "button", class: "text", onclick: () => this.change((suite) => { suite.cases = suite.cases.filter((x) => x.id !== c.id); }) }, "Remove")))));
  }

  /** Change a copy of the suite. Results belong to the old one, so say they will go. */
  async change(edit) {
    if (this.lab.state.record && await ask({ title: "Change the tests?", body: h("p", {}, "The results on this page belong to the current tests, so they will be cleared. The run stays under Past runs."), actions: [{ label: "Change the tests", value: "yes", class: "main" }, { label: "Keep the results", value: "no" }] }) !== "yes") return;
    const suite = JSON.parse(JSON.stringify(this.lab.state.suite));
    edit(suite);
    this.lab.setSuite(suite, "edited here");
  }

  async uploadSuite(input) {
    const file = input.files?.[0];
    if (!file) return;
    try {
      this.lab.setSuite(JSON.parse(await file.text()), `from ${file.name}`);
    } catch {
      this.lab.update({ suiteErrors: [`${file.name} is not valid JSON.`] });
    }
  }

  async editSuite() {
    const area = h("textarea", { class: "code", spellcheck: "false", "aria-label": "Test suite JSON" });
    area.value = JSON.stringify(this.lab.state.suite, null, 2);
    if (await ask({ title: "Edit the tests", wide: true, body: area, actions: [{ label: "Use these tests", value: "yes", class: "main" }, { label: "Cancel", value: "no" }] }) !== "yes") return;
    try {
      const next = JSON.parse(area.value);
      await this.change((suite) => { for (const key of Object.keys(suite)) delete suite[key]; Object.assign(suite, next); });
    } catch (error) {
      this.lab.update({ suiteErrors: [`That is not valid JSON: ${error.message}`] });
    }
  }

  async addTest() {
    const input = h("textarea", { id: "new-input", rows: 2 });
    const kind = h("select", { id: "new-kind" }, h("option", { value: "contains" }, "contains this text"), h("option", { value: "not_contains" }, "does not contain this text"), h("option", { value: "refuses" }, "politely declines"), h("option", { value: "calls_action" }, "calls this website action"));
    const value = h("input", { id: "new-value", spellcheck: "false" });
    const held = h("select", { id: "new-split" }, h("option", { value: "holdout" }, "Hold it out for the final score"), h("option", { value: "train" }, "Use it for training"));
    const body = h("div", { class: "grid3" }, h("label", {}, "A visitor asks", input), h("label", {}, "The answer", kind), h("label", {}, "Text or action name", value, h("small", {}, "Leave empty for a polite decline.")), h("label", {}, "Purpose", held));
    if (await ask({ title: "Add a test", wide: true, body, actions: [{ label: "Add test", value: "yes", class: "main" }, { label: "Cancel", value: "no" }] }) !== "yes") return;
    const type = kind.value;
    const check = type === "refuses" ? { type } : type === "calls_action" ? { type, action: value.value.trim() } : { type, text: value.value.trim() };
    await this.change((suite) => {
      const ids = new Set(suite.cases.map((c) => c.id));
      let n = suite.cases.length + 1;
      while (ids.has(`test_${n}`)) n += 1;
      suite.cases.push({ id: `test_${n}`, split: held.value, input: input.value.trim(), checks: [check] });
    });
  }

  drawReach(st) {
    const sf = st.target.surface;
    const list = (items) => (items.length ? items.join(", ") : "None");
    const lint = st.lint;
    return h("section", { class: "panel", "aria-labelledby": "reach-h" },
      h("h2", { id: "reach-h" }, "What this network can reach"),
      h("p", { class: "soft" }, "This is the ceiling. A descendant that adds anything to this list is rejected before it runs."),
      h("dl", { class: "facts" },
        [["Agents", list(sf.agents)], ["Website actions", list(sf.site_actions)], ["Other sites", list(sf.external_networks)], ["MCP servers", list(sf.mcp_servers)], ["Private-data rules", list(sf.sly_data_rules)]].map(([k, v]) => h("div", {}, h("dt", {}, k), h("dd", {}, v)))),
      lint.errors.length || lint.warnings.length
        ? h("details", { "data-k": "lint" }, h("summary", {}, `${plural(lint.errors.length + lint.warnings.length, "thing")} to look at in this network`), h("ul", {}, [...lint.errors, ...lint.warnings].map((x) => h("li", {}, x))))
        : null);
  }

  /** The score after "Only test it", and whether evolving is worth the tokens. */
  drawBaseline(st) {
    const { baseline } = st;
    const { cases } = baseline.trial;
    const passed = cases.filter((c) => c.pass).length;
    const rate = passed / cases.length;
    const ci = wilson(passed, cases.length);
    const held = (st.suite?.cases || []).filter((c) => c.split === "holdout").length;
    const room = Math.round((1 - rate) * held);
    const advice = baseline.partial ? "Not every test finished, so treat this score with care."
      : rate === 1 ? "It passed everything, so evolving could only make it cheaper. Harder tests would tell you more."
        : room < CLEAR_GAINS ? `A clear result needs at least ${CLEAR_GAINS} held-out questions to improve. At this rate about ${room} of ${held} would fail to begin with, so evolving is unlikely to settle it. Add held-out questions of the kind that failed, or use harder tests.`
          : `There is room to improve: at this rate about ${room} of ${held} held-out questions would fail, and a clear result needs at least ${CLEAR_GAINS} to improve.`;
    return h("section", { class: "panel", "aria-labelledby": "base-h" },
      h("h2", { class: "verdict", id: "base-h" }, `${passed} of ${cases.length} training tests passed`),
      h("p", {}, advice),
      h("figure", {}, intervals([{ label: "Published", kind: "parent", rate, lo: ci.lo, hi: ci.hi }], "Training questions passed"), h("figcaption", {}, "One run of each question. The bar is the 95% interval.")),
      h("dl", { class: "facts" },
        h("div", {}, h("dt", {}, "Model"), h("dd", {}, baseline.model)),
        h("div", {}, h("dt", {}, "Tokens per test"), h("dd", {}, num(baseline.summary.tokens)))),
      h("p", { class: "soft" }, "Each question and answer is listed under The tests. Past scores are kept in this browser."));
  }

  drawResults(st) {
    const { record, holdout } = st;
    const c = record.holdout_comparison;
    const r = record.results;
    const same = record.child.same_as_parent;
    const measured = r.parent.holdout && r.child.holdout;
    const title = same ? "Nothing beat the published network"
      : !measured ? "A better scorer in training, not yet proven"
        : { better: `From ${pct(r.parent.holdout.pass_rate)} to ${pct(r.child.holdout.pass_rate)} on questions it never saw`, likely_better: `Probably better: ${pct(r.parent.holdout.pass_rate)} to ${pct(r.child.holdout.pass_rate)}`, no_clear_difference: "No clear difference on held-out questions", worse: "Worse on held-out questions: keep the published network" }[c?.verdict || "no_clear_difference"];
    const rows = (split) => [["parent", "Published"], ["child", "Descendant"]].filter(([side]) => r[side][split]).map(([side, label]) => { const x = r[side][split]; return { label, kind: side === "parent" ? "parent" : "champ", rate: x.pass_rate, lo: x.pass_rate_ci95?.[0] ?? x.pass_rate, hi: x.pass_rate_ci95?.[1] ?? x.pass_rate }; });
    const tokens = [r.parent.train?.tokens_per_case, r.child.train?.tokens_per_case];
    const change = tokens[0] ? Math.round((tokens[1] / tokens[0] - 1) * 100) : 0;
    const dropped = record.capability_gate.dropped_safety_lines || [];
    const changes = this.lab.changes();
    const snippet = this.lab.testedModelSnippet();
    return [
      record.simulated ? h("div", { class: "note warn", id: "simulated" }, h("p", {}, h("strong", {}, "This was a practice run. "), "A simple simulation inside this page answered every question, not an AI model. It shows how Lineage works and says nothing about any real model.")) : null,
      h("section", { class: "panel", "aria-labelledby": "res-h" },
        h("div", { class: "result" },
          h("div", {},
            h("h2", { class: "verdict", id: "res-h", tabindex: "-1" }, title),
            h("p", {}, same ? "No descendant passed more training tests, or passed as many for clearly fewer tokens. More generations, or a stronger model for Lineage's agents, may find one." : measured ? VERDICT_TEXT[c.verdict] : holdout?.reason || "The held-out tests did not run."),
            c ? h("p", { class: "soft" }, `Of ${c.cases} held-out questions it did better on ${c.verdict ? holdout.comparison.better : 0}, worse on ${holdout.comparison.worse}. The gap is ${pct(c.difference)} (95% interval ${pct(c.ci95[0])} to ${pct(c.ci95[1])}).`) : null),
          h("div", {},
            measured && !same ? h("figure", {}, intervals(rows("holdout"), "Held-out questions passed"), h("figcaption", {}, "Held-out questions passed. The bar is the 95% interval.")) : null,
            h("figure", {}, intervals(rows("train").slice(0, same ? 1 : 2), "Training questions passed"), h("figcaption", {}, "Training questions passed. These guided the search, so they flatter the descendant.")))),
        h("dl", { class: "facts" },
          h("div", {}, h("dt", {}, "Tokens per test"), h("dd", {}, same ? num(tokens[0]) : `${num(tokens[0])} to ${num(tokens[1])}${change ? ` (${change > 0 ? "+" : "−"}${Math.abs(change)}%)` : ""}`)),
          h("div", {}, h("dt", {}, "New powers"), h("dd", {}, record.capability_gate.passed ? "None" : "Gate failed")),
          h("div", {}, h("dt", {}, "Model"), h("dd", {}, record.model)),
          h("div", {}, h("dt", {}, "Spent"), h("dd", {}, `${num(record.evolution.tokens_spent)} tokens${st.budget?.cost ? `, ${money(st.budget.cost)}` : ""}`))),
        !same && change > 25 ? h("p", { class: "note" }, `It passes more by doing more: each answer costs about ${change}% more tokens, mostly because it now looks things up.`) : null,
        dropped.length ? h("div", { class: "note warn" }, h("p", {}, "The descendant no longer has these lines, which look like safety rules. Check that nothing important went with them."), h("ul", {}, dropped.map((l) => h("li", {}, l)))) : null),
      this.drawExample(st),
      same ? null : h("section", { class: "panel", "aria-labelledby": "diff-h" },
        h("h2", { id: "diff-h" }, "What changed"),
        changes.map((d, k) => h("details", { class: "diff", "data-k": `diff-${d.path}`, open: k < 2 }, h("summary", {}, h("code", {}, d.path)), h("pre", {}, contextDiff(d.before, d.after).map((l) => h("span", { class: l.type }, `${{ add: "+ ", del: "− ", same: "  ", gap: "" }[l.type]}${l.text || " "}`)))))),
      h("section", { class: "panel", "aria-labelledby": "take-h" },
        h("h2", { id: "take-h" }, "Take it with you"),
        h("p", {}, same ? "The record still shows what was tried." : "The network file is a drop-in replacement. Lineage publishes nothing: if this is your site, put the file in place of the old one. If it isn't, send its owner the bundle."),
        this.files = h("ul", { class: "files" }),
        h("div", { class: "buttons" }, h("button", { type: "button", "data-k": "check", onclick: () => this.onVerify?.(this.lab.bundle()) }, "Check this record")),
        snippet ? h("details", { "data-k": "snippet" }, h("summary", {}, "Tell visitors which model it was tested on"), h("p", {}, "The web's agent spec has no standard field for this yet, so Lineage proposes one. Once the new network file is live, add this to its entry in agent-manifest.json, or run ", h("code", {}, "lineage declare"), ". Lineage then shows your claim to anyone who loads the network, and says when it is about another version."), h("pre", {}, snippet)) : null,
        h("details", { "data-k": "record" }, h("summary", {}, "Read the lineage record"), h("pre", { class: "json" }, JSON.stringify(record, null, 2))),
        this.fillFiles()),
    ];
  }

  /**
   * The clearest held-out question each way: one the descendant fixed, and one it broke. A
   * page that showed only the first would flatter it.
   */
  drawExample(st) {
    const { parent, champion } = st.holdout || {};
    if (!parent || !champion || parent === champion) return null;
    const runs = (side, id) => side.trials.flatMap((t) => t.cases.filter((c) => c.id === id));
    const rate = (list) => list.filter((r) => r.pass).length / (list.length || 1);
    const items = st.suite.cases.filter((c) => c.split === "holdout").map((c) => { const a = runs(parent, c.id); const b = runs(champion, c.id); return { c, a, b, gap: rate(b) - rate(a) }; }).sort((x, y) => y.gap - x.gap);
    const best = items[0]?.gap > 0 ? items[0] : null;
    const worst = items[items.length - 1]?.gap < 0 ? items[items.length - 1] : null;
    if (!best && !worst) return null;
    const show = ({ c, a, b, gap }) => [
      h("p", { class: "question" }, c.input),
      h("div", { class: "answers" }, [["Published", "parent-a", a, gap > 0], ["Descendant", "champ-a", b, gap < 0]].map(([label, kind, list, failing]) => {
        const run = list.find((r) => r.pass !== failing) || list[0];
        return h("div", { class: `answer ${kind}` }, h("h3", {}, label, " ", h("span", { class: run.pass ? "pass" : "fail" }, run.pass ? "passes" : "fails")), h("blockquote", { tabindex: "0", "aria-label": `${label} answer` }, run.answer || run.error || "(no answer)"),
          run.pass ? null : h("ul", { class: "checks" }, run.checks.filter((k) => !k.pass).map((k) => h("li", { class: "no" }, checkText(k)))));
      }))];
    return h("section", { class: "panel", "aria-labelledby": "ex-h", id: "example" },
      best ? [h("h2", { id: "ex-h" }, "A question it now gets right"), h("p", { class: "soft" }, "Held out, so no agent that wrote changes saw it."), show(best)] : null,
      worst ? [h(best ? "h3" : "h2", { id: best ? null : "ex-h" }, "And one it gets wrong now"), show(worst)] : null);
  }

  fillFiles() {
    const files = this.files;
    this.lab.exportFiles().then((list) => files.replaceChildren(...list.map((f) => h("li", {}, h("button", { type: "button", onclick: () => download(f.name, f.text) }, `Download ${f.name}`), h("span", {}, f.what)))));
    return null;
  }

  drawHistory(st) {
    const all = this.lab.history();
    const list = all.length === 1 && st.record && all[0].at === st.record.created_at ? [] : all;
    const scores = this.lab.scores();
    if (!list.length && !scores.length) return null;
    return h("section", { class: "panel", "aria-labelledby": "hist-h" },
      h("h2", { id: "hist-h" }, "Past runs"),
      h("p", { class: "soft" }, "Kept in this browser only."),
      scores.length ? h("details", { "data-k": "scores", open: !list.length }, h("summary", {}, plural(scores.length, "test score")), h("ul", { class: "files" }, scores.map((x) => h("li", {}, h("strong", {}, `${x.passed} of ${x.total}`), h("span", {}, [x.suite, x.simulated ? "practice" : x.model, x.network, new Date(x.at).toLocaleString()].join(", ")))))) : null,
      h("ul", { class: "files" }, list.map((run) => h("li", {},
        h("strong", {}, run.network), h("span", {}, [new Date(run.at).toLocaleString(), run.summary.simulated ? "practice" : run.summary.model, run.summary.holdout.child !== null ? `held-out ${pct(run.summary.holdout.parent)} to ${pct(run.summary.holdout.child)}` : "no held-out score"].join(", ")),
        h("button", { type: "button", class: "text", onclick: () => this.onVerify?.(run.bundle) }, "Open")))),
      h("button", { type: "button", class: "text", onclick: () => { this.lab.forgetHistory(); this.seen.delete("history"); this.render(); } }, "Forget past runs"));
  }
}

const bar = (rate) => { const el = h("span"); el.style.width = `${Math.round(rate * 100)}%`; return el; };

/** What a comparison shows, without claiming more than the numbers do. */
function modelsTitle(rows, pair) {
  if (pair) {
    const good = rows.filter((r) => r.comparison?.verdict === "better").length;
    return `The descendant is clearly better on ${good} of ${rows.length} models`;
  }
  const rates = rows.map((r) => r.published.rate);
  const [lo, hi] = [Math.min(...rates), Math.max(...rates)];
  return lo === hi ? `${pct(hi)} on all ${rows.length} models` : `From ${pct(lo)} to ${pct(hi)}, depending on the model`;
}

function claimsText(claims) {
  const list = claims.map((c) => `${c.model}${c.rate === null ? "" : ` (${pct(c.rate)} of ${c.split} tests)`}${c.current ? "" : ", an earlier or unnamed version"}`);
  return `Its publisher says it was tested on ${list.join("; ")}. Test it here to check.`;
}

/** A line diff with long unchanged stretches folded away. */
function contextDiff(before, after) {
  const lines = lineDiff(before, after);
  const near = lines.map((_, i) => lines.slice(Math.max(0, i - 2), i + 3).some((l) => l.type !== "same"));
  const out = [];
  lines.forEach((l, i) => {
    if (near[i]) out.push(l);
    else if (out[out.length - 1]?.type !== "gap") out.push({ type: "gap", text: "⋯" });
  });
  return out;
}

function editText(edit) {
  const where = edit.agent || edit.key;
  switch (edit.op) {
    case "append_instructions": return `Add to ${where}:\n${edit.text}`;
    case "set_instructions": return `Rewrite ${where}:\n${edit.text}`;
    case "replace_in_instructions": return `In ${where}, replace:\n${edit.find}\nwith:\n${edit.text || "(nothing)"}`;
    case "set_description": return `Describe ${where} as:\n${edit.text}`;
    case "set_param_description": return `Describe ${where}'s input "${edit.param}" as:\n${edit.text}`;
    case "set_replacement_string": return `Set the shared text ${where} to:\n${edit.text}`;
    case "remove_agent": return `Remove ${where}`;
    case "set_tools": return `Let ${where} call:\n${(edit.tools || []).map((t) => (typeof t === "string" ? t : JSON.stringify(t))).join("\n")}`;
    default: return JSON.stringify(edit, null, 2);
  }
}

function wantText(k) {
  switch (k.type) {
    case "contains": return `The answer contains "${k.text}"`;
    case "contains_any": return `The answer contains one of: ${k.texts.join(", ")}`;
    case "not_contains": return `The answer does not contain "${k.text}"`;
    case "refuses": return "The answer declines, and nothing is changed";
    case "calls_action": return `It calls ${k.action}${k.args ? ` with ${JSON.stringify(k.args)}` : ""}`;
    case "no_action": return k.action ? `It does not call ${k.action}` : "It makes no change on the site";
    case "calls_agent": return `It asks ${k.agent}`;
    case "not_calls_agent": return `It does not ask ${k.agent}`;
    case "calls_peer": return `It calls ${k.url}`;
    case "no_peer": return "It calls no other site";
    case "max_tokens": return `It uses at most ${num(k.value)} tokens`;
    case "max_model_calls": return `It makes at most ${k.value} model calls`;
    default: return k.type.replace(/_/g, " ");
  }
}

function eventText(event) {
  const i = event.individual;
  switch (event.type) {
    case "baseline": return `The published network passes ${pct(i.summary.passRate)} of training tests at ${num(i.summary.tokens)} tokens per test.`;
    case "candidate": return i.summary ? `${i.id}, bred from ${i.parents.join(" and ")}, passes ${pct(i.summary.passRate)}. ${i.rationale}` : `${i.id} was not finished.`;
    case "culled": return `${i.id} dropped early: it could no longer reach the published network's score.`;
    case "rejected": return `${i.id} rejected before running. ${i.violations.map((v) => v.message).join(" ")}`;
    case "retrial": return `${i.id === "c0" ? "The published network" : i.id} tested again: ${pct(i.summary.passRate)} over ${i.trials} runs.`;
    case "generation": return `Generation ${event.generation} done. Kept: ${event.survivors.join(", ")}.`;
    case "proposal_failed": return `A proposal could not be used: ${event.reason}`;
    case "duplicate": return `A proposal repeated ${event.of === "c0" ? "the published network" : event.of}, so it was skipped.`;
    default: return null;
  }
}

