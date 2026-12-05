// Starts the lab on the page: loads Lineage's own network (for its proposer agents),
// connects to the visitor's model through the runtime's AI settings, and mounts the UI.
import { Lab } from "./lab.js";
import { LabView } from "./ui.js";
import { LlmClient } from "../runtime/llm.js";
import { TraceBus } from "../runtime/trace.js";

/**
 * Demo targets offered as one-click choices. The Tidepool Ferries demo runs on its own
 * origin; locally that is port 8081 on another host name (tools/serve.mjs).
 */
export function demoTargets(loc = globalThis.location) {
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(loc.hostname);
  const configured = globalThis.document?.querySelector('meta[name="lineage-demo-target"]')?.content;
  const tidepool = configured || (local ? `http://${loc.hostname === "127.0.0.1" ? "localhost" : "127.0.0.1"}:8081/tidepool_ferries` : null);
  const self = new URL("./lineage", new URL("../", import.meta.url)).href;
  return [
    ...(tidepool ? [{ label: "Tidepool Ferries (demo site)", url: tidepool }] : []),
    { label: "Lineage's own network", url: self },
  ];
}

/**
 * Read the visitor's model from the runtime the assistant booted. A separate client and
 * trace keep test runs out of the chat's activity panel; the key stays in memory.
 *
 * :return: {ready, reason} or {ready, client, modelName, routerHost, secrets}.
 */
function modelSource() {
  const engine = globalThis.__lineageEngine;
  if (!engine?.top?.llm) return { ready: false, reason: "The AI runtime has not loaded yet. If this persists, reload the page." };
  const llm = engine.top.llm;
  const needsKey = !engine.mockLLM && !engine.publisherFundedLLM && (!engine.byokKey || engine.byokKey === "demo");
  if (needsKey) return { ready: false, reason: "Add your AI provider key in “AI model settings” (in the assistant panel), then select Save and start." };
  const modelName = engine.modelOverride || engine.callerModel();
  const client = new LlmClient({ baseUrl: llm.baseUrl, apiKey: llm.apiKey, trace: new TraceBus(), mock: llm.mock, publisherFunded: llm.publisherFunded });
  let routerHost = llm.baseUrl;
  try { routerHost = new URL(llm.baseUrl).host; } catch { /* keep as is */ }
  return { ready: true, client, modelName, routerHost, secrets: engine.byokKey ? [engine.byokKey] : [] };
}

async function start() {
  const mount = document.querySelector("#lab");
  let lineageConfig = null;
  try {
    const response = await fetch(new URL("../lineage.network.json", import.meta.url), { cache: "no-store" });
    lineageConfig = await response.json();
  } catch (error) {
    console.error("Could not load Lineage's own network", error);
  }
  const view = new LabView(mount);
  const lab = new Lab({
    lineageConfig,
    modelSource,
    consent: (info) => view.askConsent(info),
    storage: globalThis.sessionStorage,
  });
  Lab.current = lab;
  view.attach(lab, demoTargets());
  const sync = () => {
    // site.js keeps the booted engine on AssistantMount; it lives on window via __nsweb too.
    globalThis.__lineageEngine = globalThis.__nsweb?.engine || null;
    view.render();
  };
  window.addEventListener("lineage:runtime-ready", sync);
  sync();
  const restored = lab.restored();
  if (restored?.url) view.prefill(restored.url);
}

await start();
