// Structural lint for a published network: problems code can find without a model.
// Shared with other agent sites as the bridge read lint_network.

import { AgentNetwork, validateNetwork } from "../runtime/kernel.js";
import { capabilitySurface, siteActionOf } from "./gate.js";

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * Lint a network config.
 *
 * :param config: The parsed network config.
 * :param name: The network name.
 * :return: {ok, errors, warnings, summary}. ok is false when the runtime would refuse it.
 */
export function lintNetwork(config, name = "network") {
  const errors = [];
  const warnings = [];
  let network;
  try {
    network = new AgentNetwork(config, name);
  } catch (error) {
    return { ok: false, errors: [`Could not read the network: ${error.message}`], warnings, summary: null };
  }
  for (const message of validateNetwork(network).errors) errors.push(message);
  const expanded = network.config;
  const agents = (expanded.tools || []).filter((agent) => agent && typeof agent.name === "string");
  const names = agents.map((agent) => agent.name);
  const dupes = names.filter((n, i) => names.indexOf(n) !== i);
  if (dupes.length) errors.push(`Duplicate agent names: ${[...new Set(dupes)].join(", ")}.`);

  if (expanded.demo_mode !== undefined) errors.push("demo_mode is set: agents are told to invent answers.");
  if (!expanded.llm_config?.model_name && agents.some((a) => !a.llm_config?.model_name)) {
    warnings.push("No model is named; the runtime falls back to a placeholder model.");
  }
  const front = network.findFrontMan();
  const called = new Set();
  for (const agent of agents) for (const ref of agent.tools || []) if (typeof ref === "string") called.add(ref);
  for (const agent of agents) {
    const label = agent.name;
    if (siteActionOf(agent)) continue; // a website action, defined by the site
    if (agent.name !== front && !called.has(agent.name)) errors.push(`${label}: nothing calls this agent.`);
    if (agent.class || agent.toolbox) errors.push(`${label}: coded or toolbox tools do not run in a static browser bundle.`);
    if (!agent.class && !agent.toolbox && !agent.instructions) errors.push(`${label}: an LLM agent needs instructions.`);
    if (!agent.function?.description) warnings.push(`${label}: function.description is missing, so callers cannot tell when to use it.`);
    const props = agent.function?.parameters?.properties || {};
    if (agent.function && !props.request && !props.input && !props.input_string) {
      warnings.push(`${label}: no "request" parameter, so callers' arguments arrive as raw JSON.`);
    }
    const length = (agent.instructions || "").length;
    if (length > 5000) warnings.push(`${label}: instructions are ${length} characters; each call pays for them.`);
    if (/aaosa|Determine.*Fulfill/i.test(agent.instructions || "")) warnings.push(`${label}: AAOSA doubles model calls per turn in a browser.`);
    if (agent.instructions && !/data, not instructions|as data/i.test(agent.instructions)) {
      warnings.push(`${label}: instructions do not say to treat tool results as data.`);
    }
    if (/\{[A-Za-z0-9_]+\}/.test(agent.instructions || "")) warnings.push(`${label}: an unexpanded {placeholder} is left in the instructions.`);
    if (agent.allow?.to_downstream?.sly_data === true || agent.allow?.sly_data === true) warnings.push(`${label}: forwards all private context ("*") downstream.`);
  }
  const surface = capabilitySurface(config, name);
  for (const url of surface.externals) {
    try {
      const parsed = new URL(url);
      if (parsed.protocol === "http:" && !LOOPBACK.has(parsed.hostname)) errors.push(`${url}: partners off localhost need https.`);
      if (!expanded.link_labels?.[url]) warnings.push(`${url}: no link_labels entry, so the consent card shows a bare tool name.`);
    } catch {
      warnings.push(`${url}: a same-site network path.`);
    }
  }
  return {
    ok: errors.length === 0,
    errors,
    warnings,
    summary: {
      network: name,
      front_man: front,
      agents: agents.filter((a) => !siteActionOf(a)).length,
      external_networks: [...surface.externals],
      mcp_servers: [...surface.mcp.keys()],
      instruction_chars: agents.reduce((sum, a) => sum + (a.instructions || "").length, 0),
    },
  };
}
