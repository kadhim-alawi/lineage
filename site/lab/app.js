// Starts the page: the views, the lab, and the assistant drawer. The visitor's model comes
// from the runtime's AI settings, which site.js boots.
import { Lab } from "./lab.js";
import { LabView } from "./ui.js";
import { VerifyView } from "./verify-view.js";
import { LlmClient } from "../runtime/llm.js";
import { TraceBus } from "../runtime/trace.js";

/**
 * Demo targets offered as one-click choices. The Tidepool Ferries demo runs on its own
 * origin; locally that is port 8081 on another host name (tools/serve.mjs).
 */
export function demoTargets(loc = globalThis.location) {
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(loc.hostname);
  const configured = globalThis.document?.querySelector('meta[name="lineage-demo-target"]')?.content;
  const port = Number(loc.port) ? Number(loc.port) + 1 : 8081;
  const tidepool = configured || (local ? `http://${loc.hostname === "127.0.0.1" ? "localhost" : "127.0.0.1"}:${port}/tidepool_ferries` : null);
  return [
    ...(tidepool ? [{ label: "the demo ferry site", url: tidepool, practice: true }] : []),
    { label: "Lineage's own network", url: new URL("./lineage", new URL("../", import.meta.url)).href },
  ];
}

/**
 * Read the visitor's model from the runtime the assistant booted. A separate client and
 * trace keep test runs out of the chat's activity panel; the key stays in memory.
 *
 * :return: {ready, reason} or {ready, client, modelName, routerHost, secrets}.
 */
function modelSource() {
  const engine = globalThis.__nsweb?.engine;
  if (!engine?.top?.llm) return { ready: false, reason: "The AI runtime has not loaded yet." };
  const llm = engine.top.llm;
  const needsKey = !engine.mockLLM && !engine.publisherFundedLLM && (!engine.byokKey || engine.byokKey === "demo");
  if (needsKey) return { ready: false, reason: "Add your AI provider key in Model settings first." };
  const modelName = engine.modelOverride || engine.callerModel();
  const client = new LlmClient({ baseUrl: llm.baseUrl, apiKey: llm.apiKey, trace: new TraceBus(), mock: llm.mock, publisherFunded: llm.publisherFunded });
  let routerHost = llm.baseUrl;
  try { routerHost = new URL(llm.baseUrl).host; } catch { /* keep as is */ }
  return { ready: true, client, modelName, routerHost, secrets: engine.byokKey ? [engine.byokKey] : [] };
}

/** The assistant drawer: the chat, and the model settings the lab uses too. */
class Drawer {
  constructor() {
    this.el = document.querySelector("#assistant");
    this.buttons = [document.querySelector("#open-settings"), document.querySelector("#open-assistant")];
    this.buttons[0].addEventListener("click", () => this.settings());
    this.buttons[1].addEventListener("click", () => (this.el.hidden ? this.chat() : this.close()));
    document.querySelector("#close-assistant").addEventListener("click", () => this.close());
    this.el.addEventListener("keydown", (event) => { if (event.key === "Escape") this.close(); });
  }

  open(from) {
    this.from = from;
    this.el.hidden = false;
    for (const b of this.buttons) b.setAttribute("aria-expanded", "true");
  }

  chat() {
    this.open(this.buttons[1]);
    document.querySelector("#ns-input")?.focus();
  }

  settings() {
    this.open(this.buttons[0]);
    const panel = document.querySelector("#agent-app .ns-settings");
    if (panel) panel.open = true;
    this.el.scrollTop = 0;
    document.querySelector("#ns-key")?.focus();
  }

  close() {
    this.el.hidden = true;
    for (const b of this.buttons) b.setAttribute("aria-expanded", "false");
    this.from?.focus();
  }
}

/** Show one view for the address's "#…", so each view has a link and Back works. */
function route() {
  const name = location.hash.slice(1).split("?")[0] || "lab";
  const views = [...document.querySelectorAll("[data-view]")];
  if (!views.some((v) => v.dataset.view === name)) return false;
  const changed = views.some((v) => v.dataset.view !== name && !v.hidden);
  for (const view of views) view.hidden = view.dataset.view !== name;
  for (const link of document.querySelectorAll(".bar nav a")) {
    if (link.hash === `#${name}`) link.setAttribute("aria-current", "page"); else link.removeAttribute("aria-current");
  }
  if (changed) window.scrollTo(0, 0);
  return changed;
}

async function start() {
  let lineageConfig = null;
  try {
    lineageConfig = await (await fetch(new URL("../lineage.network.json", import.meta.url), { cache: "no-store" })).json();
  } catch (error) {
    console.error("Could not load Lineage's own network", error);
  }
  const drawer = new Drawer();
  const openModel = () => drawer.settings();
  const view = new LabView(document.querySelector("#lab"), document.querySelector("#target-slot"), { hero: document.querySelector("#hero"), openModel });
  const tabStore = globalThis.sessionStorage;
  const lab = new Lab({ lineageConfig, modelSource, consent: (info) => view.askConsent(info), storage: tabStore, archive: globalThis.localStorage });
  Lab.current = lab;
  view.attach(lab, demoTargets());
  const verify = new VerifyView(document.querySelector("#view-verify"), lab, { openModel });
  view.onVerify = async (bundle) => { location.hash = "#verify"; await verify.open(bundle); };

  route();
  window.addEventListener("hashchange", () => {
    if (!route()) return;
    if (!document.querySelector("#view-verify").hidden) verify.render();
    document.querySelector("#main").focus({ preventScroll: true });
  });

  const settings = document.querySelector("#open-settings");
  const sync = () => {
    const model = modelSource();
    settings.textContent = model.ready ? model.modelName : "Set up model";
    settings.setAttribute("aria-label", model.ready ? `Model settings. Using ${model.modelName}` : "Set up model");
    settings.title = model.ready ? `${model.modelName} at ${model.routerHost}` : "Choose an AI provider and add your key";
    view.render();
  };
  window.addEventListener("lineage:runtime-ready", sync);
  sync();
  // A link may fill in a network, but only the visitor can load it.
  const wanted = new URLSearchParams(location.search).get("target");
  if (wanted) view.prefill(wanted);
  else await lab.restore().catch(() => {});
}

await start();
