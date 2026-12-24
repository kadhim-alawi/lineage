// Edits that turn a parent network into a child. Edits are data, proposed by an agent
// or by code, and applied here to a copy of the raw config. The gate (gate.js) then
// decides whether the child may run; nothing here needs to be trusted for that.

import { cloneJson } from "./canonical.js";

export const MAX_TEXT = 8000;

/** The edit operations, with the fields each one takes. */
export const EDIT_OPS = {
  set_instructions: ["agent", "text"],
  append_instructions: ["agent", "text"],
  replace_in_instructions: ["agent", "find", "text"],
  set_description: ["agent", "text"],
  set_param_description: ["agent", "param", "text"],
  set_replacement_string: ["key", "text"],
  remove_agent: ["agent"],
  set_tools: ["agent", "tools"],
};

/** Fields that are not strings. */
const LIST_FIELDS = new Set(["tools"]);

/**
 * An edit that cannot be applied.
 */
export class EditError extends Error {
  constructor(message) {
    super(message);
    this.name = "EditError";
  }
}

function agentByName(config, name) {
  const agent = (config.tools || []).find((item) => item && item.name === name);
  if (!agent) throw new EditError(`No agent named "${name}".`);
  return agent;
}

function checkText(text) {
  if (typeof text !== "string") throw new EditError("Edit text must be a string.");
  if (text.length > MAX_TEXT) throw new EditError(`Edit text is longer than ${MAX_TEXT} characters.`);
  return text;
}

/**
 * Check one edit's shape, without applying it.
 *
 * :param edit: The edit object.
 * :raises EditError: When the op is unknown or a field is missing or extra.
 */
export function checkEdit(edit) {
  if (!edit || typeof edit !== "object" || Array.isArray(edit)) throw new EditError("An edit must be an object.");
  const fields = EDIT_OPS[edit.op];
  if (!fields) throw new EditError(`Unknown edit op "${edit.op}".`);
  for (const field of fields) {
    if (LIST_FIELDS.has(field)) {
      const list = edit[field];
      if (!Array.isArray(list) || list.length > 32 || list.some((item) => typeof item !== "string" && (!item || typeof item !== "object" || Array.isArray(item)))) {
        throw new EditError(`Edit "${edit.op}" needs "${field}" as a list of agent names, URLs or MCP descriptors.`);
      }
    } else if (typeof edit[field] !== "string") {
      throw new EditError(`Edit "${edit.op}" needs a string "${field}".`);
    }
  }
  for (const key of Object.keys(edit)) {
    if (key !== "op" && key !== "why" && !fields.includes(key)) throw new EditError(`Edit "${edit.op}" does not take "${key}".`);
  }
}

/**
 * Remove an agent and give its callers the agent's own tools instead, so nothing that
 * was reachable through it is lost and nothing new is added.
 *
 * :param config: The config to change in place.
 * :param name: The agent to remove.
 */
function removeAgent(config, name) {
  const removed = agentByName(config, name);
  const front = (config.tools || []).find((agent) => agent.instructions && !agent.class && !agent.toolbox);
  if (front && front.name === name) throw new EditError("The front agent cannot be removed.");
  if (removed.toolbox || removed.class) throw new EditError(`"${name}" is a tool, not an agent. Use set_tools to stop an agent calling it.`);
  config.tools = config.tools.filter((agent) => agent !== removed);
  for (const agent of config.tools) {
    if (!Array.isArray(agent.tools) || !agent.tools.includes(name)) continue;
    const next = [];
    for (const ref of agent.tools) {
      const add = ref === name ? (removed.tools || []).filter((r) => r !== agent.name) : [ref];
      for (const item of add) {
        const key = JSON.stringify(item);
        if (!next.some((existing) => JSON.stringify(existing) === key)) next.push(item);
      }
    }
    agent.tools = next;
  }
}

/**
 * Apply a list of edits to a copy of the config.
 *
 * :param parent: The parent's raw config. It is not changed.
 * :param edits: The edits, in order.
 * :return: The child's raw config.
 * :raises EditError: When any edit is malformed or names something that does not exist.
 */
export function applyEdits(parent, edits) {
  if (!Array.isArray(edits) || edits.length === 0) throw new EditError("A proposal needs at least one edit.");
  if (edits.length > 12) throw new EditError("A proposal may have at most 12 edits.");
  const config = cloneJson(parent);
  for (const edit of edits) {
    checkEdit(edit);
    switch (edit.op) {
      case "set_instructions":
        agentByName(config, edit.agent).instructions = checkText(edit.text);
        break;
      case "append_instructions": {
        const agent = agentByName(config, edit.agent);
        agent.instructions = checkText(`${(agent.instructions || "").replace(/\s+$/, "")}\n${edit.text}`);
        break;
      }
      case "replace_in_instructions": {
        const agent = agentByName(config, edit.agent);
        const text = agent.instructions || "";
        const count = edit.find ? text.split(edit.find).length - 1 : 0;
        if (count !== 1) throw new EditError(`"find" must occur exactly once in ${edit.agent}'s instructions; it occurs ${count} times.`);
        agent.instructions = checkText(text.replace(edit.find, () => edit.text));
        break;
      }
      case "set_description": {
        const agent = agentByName(config, edit.agent);
        agent.function = { ...(agent.function || {}), description: checkText(edit.text) };
        break;
      }
      case "set_param_description": {
        const agent = agentByName(config, edit.agent);
        const property = agent.function?.parameters?.properties?.[edit.param];
        if (!property || typeof property !== "object") throw new EditError(`"${edit.agent}" has no parameter "${edit.param}".`);
        property.description = checkText(edit.text);
        break;
      }
      case "set_replacement_string": {
        const strings = config.commondefs?.replacement_strings;
        if (!strings || !Object.hasOwn(strings, edit.key)) throw new EditError(`No replacement string "${edit.key}".`);
        if (/\{[A-Za-z0-9_]+\}/.test(edit.text)) throw new EditError("A replacement string must not contain another {placeholder}.");
        strings[edit.key] = checkText(edit.text);
        break;
      }
      case "remove_agent":
        removeAgent(config, edit.agent);
        break;
      case "set_tools":
        // Any rewiring is allowed here; the capability gate rejects new reach.
        agentByName(config, edit.agent).tools = cloneJson(edit.tools);
        break;
      default:
        throw new EditError(`Unknown edit op "${edit.op}".`);
    }
  }
  return config;
}

/**
 * Mix two versions of a text: walk their line diff, and for each changed passage keep the
 * first version or take the second.
 */
function mixLines(first, second, random) {
  const out = [];
  let hunk = [];
  const flush = () => {
    if (!hunk.length) return;
    // A passage that only adds lines is mixed line by line; a rewrite is taken whole.
    const rewrite = hunk.some((line) => line.type === "del");
    const whole = random() < 0.5;
    for (const line of hunk) {
      const take = rewrite ? whole : random() < 0.5;
      if ((line.type === "add") === take) out.push(line.text);
    }
    hunk = [];
  };
  for (const line of lineDiff(first, second)) {
    if (line.type === "same") { flush(); out.push(line.text); } else hunk.push(line);
  }
  flush();
  return out.join("\n");
}

/**
 * Recombine two parents of the same lineage: for each agent and each replacement string,
 * mix the two texts. Instructions are mixed line by line, so a child can hold one rule from
 * each parent. Structure (agents, tools) comes from the
 * first parent, so the child stays inside its surface.
 *
 * :param first: The first parent's raw config (structure donor).
 * :param second: The second parent's raw config.
 * :param random: A function returning numbers in [0, 1).
 * :return: {edits, picks}: the edits that turn first into the child, and which parent each part came from.
 */
export function crossoverEdits(first, second, random) {
  const edits = [];
  const picks = {};
  const secondAgents = new Map((second.tools || []).map((agent) => [agent.name, agent]));
  for (const agent of first.tools || []) {
    const other = secondAgents.get(agent.name);
    if (!other) continue;
    if (other.instructions !== agent.instructions && typeof other.instructions === "string") {
      const text = mixLines(agent.instructions || "", other.instructions, random);
      if (text !== agent.instructions) {
        edits.push({ op: "set_instructions", agent: agent.name, text });
        picks[`${agent.name}.instructions`] = "second";
      }
    }
    const otherDescription = other.function?.description;
    if (typeof otherDescription === "string" && otherDescription !== agent.function?.description && random() < 0.5) {
      edits.push({ op: "set_description", agent: agent.name, text: otherDescription });
      picks[`${agent.name}.description`] = "second";
    }
  }
  const strings = first.commondefs?.replacement_strings || {};
  const otherStrings = second.commondefs?.replacement_strings || {};
  for (const key of Object.keys(strings)) {
    if (typeof otherStrings[key] === "string" && otherStrings[key] !== strings[key] && random() < 0.5) {
      edits.push({ op: "set_replacement_string", key, text: otherStrings[key] });
      picks[`commondefs.${key}`] = "second";
    }
  }
  return { edits: edits.slice(0, 12), picks };
}

/**
 * A line-level diff of two texts, for showing what an edit changed.
 *
 * :param before: The old text.
 * :param after: The new text.
 * :return: A list of {type: "same"|"add"|"del", text}.
 */
export function lineDiff(before, after) {
  const a = String(before ?? "").split("\n");
  const b = String(after ?? "").split("\n");
  const n = a.length;
  const m = b.length;
  const lcs = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
    }
  }
  const out = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) { out.push({ type: "same", text: a[i] }); i++; j++; }
    else if (lcs[i + 1][j] >= lcs[i][j + 1]) out.push({ type: "del", text: a[i++] });
    else out.push({ type: "add", text: b[j++] });
  }
  while (i < n) out.push({ type: "del", text: a[i++] });
  while (j < m) out.push({ type: "add", text: b[j++] });
  return out;
}

const toolText = (ref) => (typeof ref === "string" ? ref : JSON.stringify(ref));

/**
 * Every text difference between two configs, agent by agent, for the results view.
 *
 * :param parent: The parent's raw config.
 * :param child: The child's raw config.
 * :return: A list of {path, before, after}.
 */
export function textChanges(parent, child) {
  const changes = [];
  const childAgents = new Map((child.tools || []).map((agent) => [agent.name, agent]));
  for (const agent of parent.tools || []) {
    const next = childAgents.get(agent.name);
    if (!next) { changes.push({ path: `${agent.name}`, before: "(agent)", after: "(removed)" }); continue; }
    if ((agent.instructions || "") !== (next.instructions || "")) changes.push({ path: `${agent.name}.instructions`, before: agent.instructions || "", after: next.instructions || "" });
    if ((agent.function?.description || "") !== (next.function?.description || "")) changes.push({ path: `${agent.name}.function.description`, before: agent.function?.description || "", after: next.function?.description || "" });
    if (JSON.stringify(agent.tools || []) !== JSON.stringify(next.tools || [])) changes.push({ path: `${agent.name}.tools`, before: (agent.tools || []).map(toolText).join("\n"), after: (next.tools || []).map(toolText).join("\n") });
    const props = agent.function?.parameters?.properties || {};
    for (const [param, schema] of Object.entries(props)) {
      const after = next.function?.parameters?.properties?.[param]?.description;
      if (after !== undefined && after !== schema?.description) changes.push({ path: `${agent.name}.function.parameters.${param}.description`, before: schema?.description || "", after });
    }
  }
  const strings = parent.commondefs?.replacement_strings || {};
  const nextStrings = child.commondefs?.replacement_strings || {};
  for (const key of Object.keys(strings)) {
    if (strings[key] !== nextStrings[key]) changes.push({ path: `commondefs.replacement_strings.${key}`, before: strings[key], after: nextStrings[key] ?? "" });
  }
  return changes;
}
