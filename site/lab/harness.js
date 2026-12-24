// The evaluation harness: runs one network on one test input with the reference runtime's
// own agent loop (runtime/runner.js), but with nothing real behind the tools.
//
// - Site actions are the suite's stubs. They record each call and return canned data,
//   so a write or irreversible action never runs anywhere. The visitor's real actions
//   are never registered here.
// - Peer networks and MCP servers are stubbed too. The harness contacts no site; only
//   the model router receives requests.
// - The runtime's own limits apply (agent invocations, peer calls, deadline), plus a
//   token cap per case and the run-wide budget (meter.js).

import { AgentNetwork, validateNetwork } from "../runtime/kernel.js";
import { ActionRegistry, cloneData } from "../runtime/actions.js";
import { runAgent } from "../runtime/runner.js";
import { TraceBus } from "../runtime/trace.js";
import { MeteredModel } from "./meter.js";

export const DEFAULT_LIMITS = Object.freeze({
  maxAgentCalls: 24,
  maxRemoteCalls: 4,
  maxCallsPerPeer: 1,
  deadlineMs: 90_000,
  maxStepsPerAgent: 12,
  maxTokensPerCase: 40_000,
});

/** The origin the harness gives a network that has no published home, such as a suite run from a file. */
export const HARNESS_BASE = "https://harness.lineage.invalid";

/**
 * All the text a visitor would see in a widget (tables, choices, info cards and so on).
 * Many models put the answer in a render_cruse table and only a short line in prose, and
 * that is a correct answer, so checks read both.
 *
 * :param presentation: The runtime's normalized presentation, or null.
 * :return: Plain text.
 */
export function presentationText(presentation) {
  const parts = [];
  const skip = new Set(["id", "type", "kind", "version", "schema", "chartType", "source"]);
  const walk = (value) => {
    if (typeof value === "string" || typeof value === "number") parts.push(String(value));
    else if (Array.isArray(value)) value.forEach(walk);
    else if (value && typeof value === "object") for (const [key, item] of Object.entries(value)) if (!skip.has(key)) walk(item);
  };
  walk(presentation?.components || []);
  return parts.join("\n").slice(0, 8000);
}

/**
 * Pick the stub result for one action call.
 *
 * :param stub: The suite's stub definition.
 * :param args: The validated arguments.
 * :return: The result to give the agent.
 */
export function stubResult(stub, args) {
  // Arguments the model left out take the stub's defaults, so {children: 0} and no
  // children match the same rule.
  const normalized = { ...(stub.defaults || {}), ...args };
  for (const rule of stub.returns_when || []) {
    const when = rule.when || {};
    if (Object.entries(when).every(([key, value]) => JSON.stringify(normalized[key]) === JSON.stringify(value))) {
      return cloneData(rule.result);
    }
  }
  if ("returns" in stub) return cloneData(stub.returns);
  return { ok: false, reason: "This stub has no answer for these arguments." };
}

/**
 * Build the runner context the engine would build, with stubs in place of the world.
 *
 * :param options: network, name, base, suite, llm, model, limits, record (the run record to fill).
 * :return: The context for runAgent.
 */
function harnessContext({ network, base, suite, llm, model, limits, record }) {
  const mode = suite?.mode || "peer";
  const registry = new ActionRegistry();
  const scope = { base, network: network.name };
  const stubs = new Map();
  if (mode === "home") {
    for (const stub of suite?.stubs?.actions || []) {
      stubs.set(stub.name, stub);
      registry.register(scope, {
        name: stub.name,
        description: stub.description,
        inputSchema: stub.inputSchema,
        effect: stub.effect,
        execute: (args) => {
          record.actionCalls.push({ name: stub.name, effect: stub.effect, args: cloneData(args) });
          return stubResult(stub, args);
        },
      });
    }
  }
  const manifest = { actions: { agentTools: [...stubs.keys()] }, allowed_peers: [], peer_policy: { mode: "closed" } };
  const peers = suite?.stubs?.peers || {};
  const mcp = suite?.stubs?.mcp || {};
  const deadline = Date.now() + limits.deadlineMs;
  return {
    network,
    manifest,
    actions: registry,
    baseOrigin: base,
    displayOrigin: new URL(base).host,
    trace: record.trace,
    llm,
    sandbox: { invoke: async () => { throw new Error("Coded tools do not run in the Lineage harness."); } },
    slyData: {},
    composition: {
      remoteCalls: 0,
      peerCalls: new Map(),
      maxRemoteCalls: limits.maxRemoteCalls,
      maxCallsPerPeer: limits.maxCallsPerPeer,
      agentCalls: 0,
      maxAgentCalls: limits.maxAgentCalls,
      deadline,
    },
    history: [],
    turnControl: null,
    isTop: mode === "home",
    frontMan: network.findFrontMan(),
    externalRunner: null,
    routerBaseUrl: "",
    mock: false,
    publisherFunded: false,
    apiKey: "",
    modelOverride: model || "",
    maxSteps: limits.maxStepsPerAgent,
    // The harness answers the runtime's consent questions itself: nothing it would
    // approve contacts a site, because every peer and MCP server below is a stub.
    requestConsent: async (info) => {
      record.consents.push({ kind: info.kind, peer: info.peerOrigin });
      return "allow";
    },
    // A visitor approving an irreversible action is simulated; the action is a stub.
    confirmWebsiteActions: async (items) => {
      record.confirmations += items.length;
      return true;
    },
    resolveRemote: async (url) => ({
      network: { name: String(url).split("/").pop() },
      func: async () => ({ description: "stub" }),
      invoke: async (request) => {
        const text = request?.user_message?.text || "";
        record.peerCalls.push({ url, request: text.slice(0, 2000) });
        return Object.hasOwn(peers, url) ? peers[url] : `Error from ${url}: this partner is not available in the Lineage test harness.`;
      },
    }),
    resolveMcp: async (ref) => {
      const url = typeof ref === "string" ? ref : ref.url;
      const server = mcp[url] || { tools: [] };
      return {
        url,
        listTools: async () => server.tools.map((tool) => ({ name: tool.name, description: tool.description, inputSchema: tool.inputSchema })),
        callTool: async (name, args) => {
          record.mcpCalls.push({ url, name, args: cloneData(args || {}) });
          const tool = server.tools.find((item) => item.name === name);
          return tool ? JSON.stringify(stubResult(tool, args || {})) : `Error: no tool ${name}`;
        },
      };
    },
    resolveLink: async () => null,
  };
}

/**
 * Run one input through a network and record what happened.
 *
 * :param options:
 *   config: the network's raw config; name: its network name;
 *   input: the user message; suite: the suite (for stubs and mode);
 *   model: a client with chat(); modelName: the model to request;
 *   budget: the shared Budget; base: the network's site base;
 *   limits: overrides of DEFAULT_LIMITS; signal: an AbortSignal; retries, retryDelayMs:
 *   see MeteredModel.
 * :return: The run record: answer (prose), shown (prose and widget text, which checks read), agentsCalled, toolCalls, actionCalls, peerCalls,
 *   mcpCalls, modelCalls, tokens, latencyMs, error.
 */
export async function runCase({ config, name, input, suite, model, modelName = "", budget = null, base = HARNESS_BASE, limits = {}, signal = null, retries, retryDelayMs }) {
  const merged = { ...DEFAULT_LIMITS, ...limits };
  const record = {
    input,
    answer: "",
    shown: "",
    agentsCalled: [],
    toolCalls: [],
    actionCalls: [],
    peerCalls: [],
    mcpCalls: [],
    consents: [],
    confirmations: 0,
    modelCalls: 0,
    tokens: { prompt: 0, completion: 0, total: 0, estimated: false },
    latencyMs: 0,
    error: null,
    trace: new TraceBus(),
  };
  const network = new AgentNetwork(config, name);
  const validation = validateNetwork(network);
  if (validation.errors.length) {
    // Fail closed before any model call.
    record.error = `invalid network: ${validation.errors.join("; ")}`;
    return finish(record);
  }
  const metered = new MeteredModel(model, { budget, maxTokens: merged.maxTokensPerCase, signal, retries, retryDelayMs });
  const ctx = harnessContext({ network, base: base.replace(/\/$/, ""), suite, llm: metered, model: modelName, limits: merged, record });
  const started = Date.now();
  try {
    const result = await runAgent(ctx, ctx.frontMan, input, null, [`${ctx.baseOrigin}::${network.name}`]);
    record.answer = String(result?.text || "");
    record.shown = [record.answer, presentationText(result?.presentation)].filter(Boolean).join("\n");
  } catch (error) {
    record.error = String(error?.message || error);
    record.errorCode = error?.code || null;
  }
  // An error inside a called agent comes back as tool text; the meter still knows.
  if (metered.ended) {
    record.error = metered.ended.message;
    record.errorCode = metered.ended.code;
  }
  record.latencyMs = Date.now() - started;
  record.modelCalls = metered.calls;
  record.tokens = { prompt: metered.prompt, completion: metered.completion, total: metered.total, estimated: metered.estimated };
  return finish(record);
}

/**
 * Read agent and tool calls out of the trace, then drop the trace's live objects.
 *
 * :param record: The run record.
 * :return: The record, plain JSON apart from nothing.
 */
function finish(record) {
  for (const event of record.trace.events) {
    if (event.phase !== "start") continue;
    if (event.kind === "agent" && event.agent) record.agentsCalled.push(event.agent);
    if (event.kind === "tool" && event.tool) record.toolCalls.push({ name: event.tool, args: event.args ?? null });
  }
  const notes = record.trace.events.filter((event) => event.kind === "composition_limit").map((event) => event.reason);
  record.limitNotes = [...new Set(notes)];
  delete record.trace;
  return record;
}

/**
 * Run one agent of a network once, with no tools behind it: how Lineage calls its own
 * examiner, critic, mutator and judge agents. It goes through the same runtime loop.
 *
 * :param options: config, name, agent, input, model, modelName, budget, base.
 * :return: The agent's answer text.
 * :raises Error: When the run fails.
 */
export async function invokeAgent({ config, name, agent, input, model, modelName = "", budget = null, base = HARNESS_BASE, limits = {}, signal = null, retries, retryDelayMs }) {
  const merged = { ...DEFAULT_LIMITS, maxTokensPerCase: 60_000, ...limits };
  const network = new AgentNetwork(config, name);
  const validation = validateNetwork(network);
  if (validation.errors.length) throw new Error(`invalid network: ${validation.errors.join("; ")}`);
  if (!network.getAgentSpec(agent)) throw new Error(`no agent "${agent}" in ${name}`);
  const record = { actionCalls: [], peerCalls: [], mcpCalls: [], consents: [], confirmations: 0, trace: new TraceBus() };
  const metered = new MeteredModel(model, { budget, maxTokens: merged.maxTokensPerCase, signal, retries, retryDelayMs });
  const ctx = harnessContext({ network, base, suite: { mode: "peer" }, llm: metered, model: modelName, limits: merged, record });
  ctx.frontMan = agent;
  const result = await runAgent(ctx, agent, input, null, [`${base}::${name}`]);
  if (metered.ended) throw metered.ended;
  return { text: String(result?.text || ""), tokens: metered.total, modelCalls: metered.calls };
}
