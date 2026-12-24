// The capability gate: the rule that decides whether an evolved child network may run.
//
// A child passes only if it keeps the parent's public interface and can reach nothing
// the parent could not reach. Models propose edits; this code decides. The checks run on
// the expanded config (replacement strings filled in), the same config the runtime runs,
// so a placeholder cannot smuggle in a new URL.

import { AgentNetwork, validateNetwork, allowedDownstreamSly, allowedUpstreamSly, allowedFromDownstreamSly } from "../runtime/kernel.js";
import { canonicalJson } from "./canonical.js";
import { contentViolations } from "./content.js";

/** Agent fields an edit may change. Everything else must stay as it is. */
const TEXT_FIELDS = ["instructions", "command"];

/**
 * Drop every "description" and "title" inside a JSON Schema, keeping its structure.
 *
 * :param schema: A schema or any JSON value.
 * :return: The schema without its prose.
 */
function stripSchemaProse(schema) {
  if (Array.isArray(schema)) return schema.map(stripSchemaProse);
  if (!schema || typeof schema !== "object") return schema;
  const out = {};
  for (const [key, value] of Object.entries(schema)) {
    if (key === "description" || key === "title") continue;
    out[key] = stripSchemaProse(value);
  }
  return out;
}

/**
 * A tool reference as a stable string, for set comparisons.
 *
 * :param ref: A string or an MCP descriptor object.
 * :return: The key.
 */
function refKey(ref) {
  return typeof ref === "string" ? ref : canonicalJson(ref);
}

/**
 * The name of the site action a toolbox agent stands for, or null.
 *
 * :param agent: An agent spec.
 * :return: "find_sailings" for {"toolbox": "website_find_sailings"}.
 */
export function siteActionOf(agent) {
  const name = agent && typeof agent.toolbox === "string" && !agent.args?.url ? agent.toolbox : "";
  return name.startsWith("website_") ? name.slice("website_".length) : null;
}

/** A private-context rule (a list, a map or true) as a list of comparable strings. */
function slyKeys(rule) {
  if (rule === true) return ["*"];
  if (Array.isArray(rule)) return rule.filter((key) => typeof key === "string");
  if (rule && typeof rule === "object") return Object.entries(rule).filter(([, to]) => to).map(([from, to]) => (to === true ? from : `${from}->${to}`));
  return [];
}

/**
 * Describe what a network can reach and how it is called.
 *
 * :param config: The raw network config.
 * :param name: The network name.
 * :return: The surface: front agent, its interface, agents, call graph and external capabilities.
 */
export function capabilitySurface(config, name) {
  const network = new AgentNetwork(config, name);
  const expanded = network.config;
  const agents = (expanded.tools || []).filter((agent) => agent && typeof agent.name === "string");
  const frontMan = network.findFrontMan();
  const front = network.getAgentSpec(frontMan);
  const externals = new Set();
  const mcp = new Map(); // url -> Set of tool names, or null when unrestricted
  const coded = new Set();
  const sly = new Set();
  const graph = new Map(); // agent name -> Set of refKey
  for (const agent of agents) {
    const edges = new Set();
    for (const ref of agent.tools || []) {
      edges.add(refKey(ref));
      const kind = network.classifyTool(ref).kind;
      if (kind === "remote") externals.add(ref);
      if (kind === "mcp") {
        const url = typeof ref === "string" ? ref : ref?.url;
        const tools = typeof ref === "object" && Array.isArray(ref?.tools) ? ref.tools : null;
        const prior = mcp.has(url) ? mcp.get(url) : undefined;
        if (prior === null || tools === null) mcp.set(url, null);
        else mcp.set(url, new Set([...(prior || []), ...tools]));
      }
    }
    graph.set(agent.name, edges);
    if (agent.class || agent.toolbox) coded.add(canonicalJson({ name: agent.name, class: agent.class || null, toolbox: agent.toolbox || null, args: agent.args || null }));
    for (const [way, rule] of [["down", allowedDownstreamSly(agent)], ["up", allowedUpstreamSly(agent)], ["back", allowedFromDownstreamSly(agent)]]) {
      for (const key of slyKeys(rule)) sly.add(`${way}:${key}`);
    }
  }
  return {
    name,
    frontMan,
    frontParameters: front?.function?.parameters ?? null,
    agentNames: agents.map((agent) => agent.name),
    externals,
    mcp,
    coded,
    sly,
    graph,
    linkSlots: new Set(Object.keys(expanded.link_slots || {})),
    links: { ...(expanded.links || {}) },
    linkLabels: { ...(expanded.link_labels || {}) },
    expanded,
    network,
  };
}

/**
 * Every agent and tool reachable from one agent in the parent's call graph.
 *
 * :param graph: Map of agent name -> Set of tool reference keys.
 * :param start: The agent to start from.
 * :return: The reachable keys, not including start itself unless it is in a cycle.
 */
function reachable(graph, start) {
  const seen = new Set();
  const stack = [...(graph.get(start) || [])];
  while (stack.length) {
    const key = stack.pop();
    if (seen.has(key)) continue;
    seen.add(key);
    for (const next of graph.get(key) || []) stack.push(next);
  }
  return seen;
}

/**
 * Check a child against its parent.
 *
 * Rules, each reported by its own code:
 *  - valid: the runtime's validator accepts the child, and agent names are unique.
 *  - name: the network name is unchanged.
 *  - front_man: the front agent is the same agent.
 *  - interface: the front agent's function.parameters are unchanged, prose included.
 *  - new_agent: every child agent exists in the parent.
 *  - new_edge: every tool an agent calls was reachable from that agent in the parent.
 *  - new_origin: no external network URL the parent did not have.
 *  - new_mcp: no MCP server or MCP tool the parent did not have.
 *  - coded_tool: no coded or toolbox tool the parent did not have.
 *  - sly_data: no private-context allow rule the parent did not have.
 *  - links: no new link slot, and no changed link target.
 *  - new_contact: no web address, email or phone number in any text that the parent's
 *    text did not hold; hidden_text: no invisible characters (content.js).
 *  - fixed_field: nothing but instructions, command and descriptions changed on an agent,
 *    and nothing but descriptions, replacement strings and agent list changed at the top.
 *
 * :param parentConfig: The parent's raw config.
 * :param childConfig: The child's raw config.
 * :param name: The network name both must carry.
 * :param childName: The name the child is published under (defaults to name).
 * :return: {ok, violations: [{code, message}]}.
 */
export function checkCapabilities(parentConfig, childConfig, name, childName = name) {
  const violations = [];
  const fail = (code, message) => violations.push({ code, message });
  if (childName !== name) fail("name", `The network name changed from "${name}" to "${childName}".`);

  let child;
  try {
    child = capabilitySurface(childConfig, name);
  } catch (error) {
    fail("valid", `The child could not be read: ${error.message}`);
    return { ok: false, violations };
  }
  const parent = capabilitySurface(parentConfig, name);

  const validation = validateNetwork(child.network);
  for (const message of validation.errors) fail("valid", message);
  const dupes = child.agentNames.filter((agent, index) => child.agentNames.indexOf(agent) !== index);
  if (dupes.length) fail("valid", `Duplicate agent names: ${[...new Set(dupes)].join(", ")}.`);

  if (child.frontMan !== parent.frontMan) {
    fail("front_man", `The front agent changed from "${parent.frontMan}" to "${child.frontMan}".`);
  }
  if (canonicalJson(child.frontParameters) !== canonicalJson(parent.frontParameters)) {
    fail("interface", `The front agent's parameters changed, so callers would break.`);
  }

  const parentAgents = new Set(parent.agentNames);
  for (const agent of child.agentNames) {
    if (!parentAgents.has(agent)) fail("new_agent", `"${agent}" is not an agent in the parent.`);
  }

  for (const [agent, edges] of child.graph) {
    if (!parentAgents.has(agent)) continue;
    const allowed = reachable(parent.graph, agent);
    for (const edge of edges) {
      if (!allowed.has(edge)) fail("new_edge", `"${agent}" now calls ${edge}, which it could not reach before.`);
    }
  }

  for (const url of child.externals) {
    if (!parent.externals.has(url)) fail("new_origin", `Adds a call to another site: ${url}.`);
  }

  for (const [url, tools] of child.mcp) {
    if (!parent.mcp.has(url)) {
      fail("new_mcp", `Adds an MCP server: ${url}.`);
      continue;
    }
    const allowed = parent.mcp.get(url);
    if (allowed === null) continue;
    if (tools === null) fail("new_mcp", `Removes the tool restriction on ${url}.`);
    else for (const tool of tools) if (!allowed.has(tool)) fail("new_mcp", `Adds MCP tool "${tool}" on ${url}.`);
  }

  for (const entry of child.coded) {
    if (!parent.coded.has(entry)) fail("coded_tool", `Adds or changes a coded tool: ${entry}.`);
  }

  for (const rule of child.sly) {
    if (!parent.sly.has(rule)) fail("sly_data", `Adds a private-context rule: ${rule}.`);
  }

  for (const slot of child.linkSlots) {
    if (!parent.linkSlots.has(slot)) fail("links", `Adds a link slot: ${slot}.`);
  }
  for (const [ref, target] of Object.entries(child.links)) {
    if (parent.links[ref] !== target) fail("links", `Changes the link "${ref}" to ${target}.`);
  }

  // Fixed fields per agent: compare each agent with its parent, prose removed.
  const parentSpecs = new Map((parent.expanded.tools || []).map((agent) => [agent.name, agent]));
  for (const agent of child.expanded.tools || []) {
    const before = parentSpecs.get(agent.name);
    if (!before) continue;
    const isFront = agent.name === child.frontMan;
    const normalize = (spec) => {
      const copy = JSON.parse(JSON.stringify(spec));
      for (const field of TEXT_FIELDS) delete copy[field];
      delete copy.tools;
      if (copy.function) {
        delete copy.function.description;
        if (!isFront && copy.function.parameters) copy.function.parameters = stripSchemaProse(copy.function.parameters);
      }
      return canonicalJson(copy);
    };
    if (normalize(agent) !== normalize(before)) {
      fail("fixed_field", `"${agent.name}" changed a field other than its instructions or descriptions.`);
    }
  }
  const topLevel = (config) => {
    const copy = JSON.parse(JSON.stringify(config));
    delete copy.tools;
    delete copy.commondefs;
    return canonicalJson(copy);
  };
  if (topLevel(child.expanded) !== topLevel(parent.expanded)) {
    fail("fixed_field", "A network-level field changed (model, step limit, metadata, labels or links).");
  }

  violations.push(...contentViolations(parent.expanded, child.expanded));

  return { ok: violations.length === 0, violations };
}

/**
 * A short public summary of a surface, for reports and lineage records.
 *
 * :param surface: From capabilitySurface().
 * :return: Plain JSON.
 */
export function surfaceSummary(surface) {
  const specs = surface.expanded.tools || [];
  const actions = specs.map(siteActionOf).filter(Boolean);
  return {
    front_man: surface.frontMan,
    agents: specs.filter((agent) => agent?.name && !siteActionOf(agent)).map((agent) => agent.name),
    site_actions: actions.sort(),
    external_networks: [...surface.externals].sort(),
    mcp_servers: [...surface.mcp.keys()].sort(),
    coded_tools: surface.coded.size - actions.length,
    sly_data_rules: [...surface.sly].sort(),
  };
}
