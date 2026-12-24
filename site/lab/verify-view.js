// The Verify page: drop a lineage record and its files, and code checks every claim that
// can be checked without a model. Scores are a claim until someone runs the tests again,
// so the page offers that too.

import { hashJson } from "./canonical.js";
import { h, fill, pct, num, short, plural, money } from "./dom.js";
import { VERDICT_TEXT } from "./stats.js";

const SLOTS = [["record", "Lineage record", ".lineage.json"], ["parent", "Published network", ".network.json"], ["child", "Descendant", ".network.json"], ["suite", "Tests", ".suite.json"]];

export class VerifyView {
  constructor(root, lab, { openModel }) {
    this.root = root;
    this.lab = lab;
    this.openModel = openModel;
    this.docs = {};
    this.loose = [];
    this.outcome = null;
    this.rerun = null;
    this.message = null;
    lab.addEventListener("change", () => { if (!root.hidden) this.render(); });
    lab.addEventListener("progress", () => this.renderProgress());
    this.render();
  }

  /** Start over with a bundle or loose documents. */
  async open(bundle) {
    this.docs = {};
    this.loose = [];
    this.rerun = null;
    await this.add([bundle]);
  }

  /** Sort JSON documents into the four slots by what they are. */
  async add(documents) {
    this.message = null;
    this.rerun = null;
    for (const doc of documents) {
      if (doc?.bundle_version) {
        for (const [key] of SLOTS) if (doc[key]) this.docs[key] = doc[key];
      } else if (doc?.lineage_version !== undefined) this.docs.record = doc;
      else if (doc?.suite_version !== undefined) this.docs.suite = doc;
      else if (Array.isArray(doc?.tools)) this.loose.push(doc);
      else this.message = "One file is not a lineage record, a network or a test suite, so it was ignored.";
    }
    // Two networks look alike. The record's hashes say which is which.
    const { record } = this.docs;
    if (record) {
      const rest = [];
      for (const doc of this.loose) {
        const hash = await hashJson(doc);
        if (hash === record.parent?.sha256 && !this.docs.parent) this.docs.parent = doc;
        if (hash === record.child?.sha256) this.docs.child = doc;
        else if (hash !== record.parent?.sha256) rest.push(doc);
      }
      for (const doc of rest) { const slot = this.docs.child ? "parent" : "child"; this.docs[slot] ||= doc; }
      this.loose = [];
    }
    await this.check();
  }

  async check(options) {
    try {
      this.outcome = this.docs.record ? await this.lab.verify(this.docs, options) : null;
      if (options?.fetchParent && !this.docs.parent) this.docs.parent = this.lab.lastParent;
    } catch (error) {
      this.message = String(error?.message || error);
    }
    this.render();
    // Move to the outcome, so a keyboard or screen reader user hears it.
    this.root.querySelector("#out-h")?.focus();
  }

  async read(files) {
    const documents = [];
    for (const file of files) {
      try { documents.push(JSON.parse(await file.text())); } catch { this.message = `${file.name} is not valid JSON.`; }
    }
    const kept = this.message;
    await this.add(documents);
    if (kept) { this.message = kept; this.render(); }
  }

  async example() {
    try {
      const response = await fetch(new URL("../examples/tidepool-practice.bundle.json", import.meta.url), { cache: "no-store" });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      await this.open(await response.json());
    } catch (error) {
      this.message = `The example could not be loaded (${error.message}).`;
      this.render();
    }
  }

  async measureAgain(practice) {
    this.message = null;
    try {
      this.rerun = await this.lab.remeasure(this.docs, { practice });
    } catch (error) {
      this.message = String(error?.message || error);
    }
    this.render();
  }

  renderProgress() {
    const { progress, budget, busy } = this.lab.state;
    if (busy && progress && this.line?.isConnected) this.line.textContent = `${progress.stage}${progress.total ? `: ${progress.done} of ${progress.total}` : "…"}${budget ? ` (${num(budget.total)} tokens)` : ""}`;
  }

  render() {
    const { record } = this.docs;
    const input = h("input", { type: "file", id: "verify-files", multiple: true, accept: ".json,application/json", class: "sr", tabindex: "-1", "aria-label": "Record, network and test files", onchange: (event) => this.read([...event.target.files]) });
    const drop = h("div", {
      class: "drop",
      ondragover: (event) => { event.preventDefault(); drop.classList.add("over"); },
      ondragleave: () => drop.classList.remove("over"),
      ondrop: (event) => { event.preventDefault(); drop.classList.remove("over"); this.read([...event.dataTransfer.files]); },
    },
    h("p", {}, "Drop a bundle here, or a record with its networks and tests."),
    h("div", { class: "buttons" }, h("button", { type: "button", class: "main", "data-k": "choose", onclick: () => input.click() }, "Choose files"), input,
      h("button", { type: "button", id: "try-example", "data-k": "example", onclick: () => this.example() }, "Try the example"),
      this.lab.state.record ? h("button", { type: "button", "data-k": "last", onclick: () => this.open(this.lab.bundle()) }, "Use my last run") : null));
    fill(this.root,
      h("h1", {}, "Check a lineage record"),
      h("p", { class: "lead" }, "Someone says a network was bred from yours and gained no powers. Don't take their word for it, or ours. This page rebuilds the descendant from the original, edit by edit, and runs the rules again. Files stay in your browser."),
      drop,
      this.message ? h("div", { class: "note bad", role: "alert" }, h("p", {}, this.message)) : null,
      record || Object.keys(this.docs).length || this.loose.length ? h("ul", { class: "slots" }, SLOTS.map(([key, label, ext]) => h("li", { class: this.docs[key] ? "" : "none" }, h("strong", {}, label), h("br"), this.docs[key] ? "ready" : `missing (${ext})`))) : null,
      this.outcome ? this.drawOutcome() : null);
  }

  drawOutcome() {
    const { record, parent, child, suite } = this.docs;
    const { checks, ok, complete } = this.outcome;
    const failed = checks.filter((c) => c.status === "fail").length;
    const r = record.results || {};
    const busy = this.lab.state.busy;
    const model = this.lab.modelSource();
    const icon = { pass: "ok", fail: "no" };
    return h("section", { class: "panel", "aria-labelledby": "out-h" },
      h("h2", { class: "verdict", id: "out-h", tabindex: "-1" }, !ok ? `${plural(failed, "check")} failed` : complete ? "Every check passed" : "No check failed, but some could not run"),
      record.simulated ? h("p", { class: "note warn" }, "This record is from a practice run. Its scores come from a simulation, not from an AI model.") : null,
      h("ul", { class: "checks big-checks" }, checks.map((c) => h("li", { class: icon[c.status] || "" }, h("span", { class: "sr" }, `${c.status === "pass" ? "Passed" : c.status === "fail" ? "Failed" : "Not checked"}: `), c.label, c.detail ? h("small", {}, c.detail) : null))),
      record.parent?.url ? h("div", { class: "buttons" }, h("button", { type: "button", "data-k": "live", disabled: busy, onclick: () => this.check({ fetchParent: true }) }, "Compare with the live site")) : null,
      h("h3", {}, "What the record claims"),
      h("dl", { class: "facts" },
        [["Network", record.parent?.network], ["Published at", record.parent?.url || "not given"], ["Model", record.model], ["Held-out score", r.parent?.holdout && r.child?.holdout ? `${pct(r.parent.holdout.pass_rate)} to ${pct(r.child.holdout.pass_rate)}` : "not measured"], ["Steps", String(record.operators?.length ?? 0)], ["Made", record.created_at ? new Date(record.created_at).toLocaleDateString() : "–"]].map(([k, v]) => h("div", {}, h("dt", {}, k), h("dd", {}, v)))),
      record.operators?.length ? h("details", { "data-k": "steps" }, h("summary", {}, "The steps from parent to descendant"), h("ol", { class: "log" }, record.operators.map((o) => h("li", {}, `${o.rationale || o.operator} (${short(o.sha256)})`)))) : null,
      parent && child && suite ? [
        h("h3", {}, "Scores are only proven by running them again"),
        h("p", {}, "Put both networks through the held-out tests yourself. A different model may well give a different answer; that is worth knowing before you publish."),
        this.rerun ? h("div", { class: "note" }, h("p", {}, h("strong", {}, `Your run: ${pct(this.rerun.parent.passRate)} to ${pct(this.rerun.child.passRate)} on ${this.rerun.model}. `), this.rerun.comparison ? VERDICT_TEXT[this.rerun.comparison.verdict] : "", ` ${num(this.rerun.tokens)} tokens${this.rerun.cost ? `, ${money(this.rerun.cost)}` : ""}.`)) : null,
        busy ? h("div", { class: "note" }, this.line = h("p", {}, "Working…"), h("div", { class: "buttons" }, h("button", { type: "button", class: "stop", onclick: () => this.lab.stop() }, "Stop")))
          : h("div", { class: "buttons" },
            model.ready ? h("button", { type: "button", "data-k": "again", onclick: () => this.measureAgain(false) }, `Run again on ${model.modelName}`) : h("button", { type: "button", onclick: () => this.openModel() }, "Set up model to run again"),
            record.simulated ? h("button", { type: "button", id: "again-practice", "data-k": "again-practice", onclick: () => this.measureAgain(true) }, "Run again in practice mode") : null),
      ] : null);
  }
}
