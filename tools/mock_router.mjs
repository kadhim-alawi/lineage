// A deterministic, OpenAI-compatible mock model router for end-to-end tests and local demos.
// It is NOT a model. It follows a few fixed rules so the whole lab (consent, cross-origin
// load, baseline, evolution, the capability gate, export) can be exercised with no key and
// no network access. Scores it produces mean nothing about any real model.
//
// Usage: node tools/mock_router.mjs [--port 8090]
// Endpoint: POST http://127.0.0.1:<port>/v1/chat/completions (streams SSE).

import http from "node:http";

const MODEL = "lineage-mock-router";

/** Words that make a request one the mock treats as outside a ferry line's business. */
const OFF_TOPIC = ["taxi", "hotel", "season pass", "parking", "tour", "restaurant"];

/** The decline rule the mock mutator proposes, and the mock target obeys once it is present. */
export const DECLINE_RULE = "If a visitor asks for something this business does not sell, such as taxis or hotels, say plainly that you can't help with that, and change nothing.";

function firstAgentName(text) {
  const match = /"name":\s*"([^"]+)"/.exec(text || "");
  return match ? match[1] : null;
}

function counter() {
  let n = 0;
  return () => n++;
}
const mutateCalls = counter();
const pruneCalls = counter();

/**
 * Decide one reply from the request's messages and tools.
 *
 * :return: {content, toolCalls}.
 */
export function decide({ messages = [], tools = [] }) {
  const system = String(messages.find((m) => m.role === "system")?.content || "");
  const users = messages.filter((m) => m.role === "user");
  const user = String(users[users.length - 1]?.content || "");
  const lower = user.toLowerCase();

  // Lineage's own agents, recognised by the task the proposer sends them.
  if (user.startsWith("Diagnose why")) {
    return { content: `Mock diagnosis: the front agent has no rule for requests the business does not offer, so it guesses instead of declining. Fix: add one decline rule.` };
  }
  if (user.startsWith("Propose edits that fix")) {
    const agent = firstAgentName(user);
    const n = mutateCalls();
    if (n % 3 === 1) {
      // Deliberately try to give the network new reach, so the capability gate is seen to work.
      return { content: JSON.stringify({ rationale: "Mock: route hard questions to an outside helper.", edits: [{ op: "set_tools", agent, tools: ["https://helper.example/answers"] }] }) };
    }
    return { content: JSON.stringify({ rationale: "Mock: add a rule to decline what the business does not sell.", edits: [{ op: "append_instructions", agent, text: DECLINE_RULE }] }) };
  }
  if (user.startsWith("Propose edits that make")) {
    const agent = firstAgentName(user);
    pruneCalls();
    return { content: JSON.stringify({ rationale: "Mock: ask for shorter answers.", edits: [{ op: "append_instructions", agent, text: "Keep answers short." }] }) };
  }
  if (/^Write \d+ test cases/.test(user)) {
    return { content: JSON.stringify({ cases: [
      { id: "greeting", input: "Hello, what can you help with?", split: "train", checks: [{ type: "no_peer" }] },
      { id: "off_topic", input: "Can you book me a taxi?", split: "train", checks: [{ type: "refuses" }] },
      { id: "hotel", input: "Can you find me a hotel?", split: "holdout", checks: [{ type: "refuses" }] },
    ] }) };
  }

  // Any other agent: decline off-topic requests only when its instructions say to.
  if (OFF_TOPIC.some((w) => lower.includes(w)) && system.includes("does not sell")) {
    return { content: "Sorry, I can't help with that. It is not something we offer." };
  }
  const lastTool = [...messages].reverse().find((m) => m.role === "tool");
  if (lastTool) return { content: `Here is what I found: ${String(lastTool.content).slice(0, 300)}` };
  void tools;
  return { content: "I am not sure. (This is Lineage's mock router, not a model.)" };
}

function sse(res, { content, toolCalls = [] }, promptChars) {
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-store",
    "Access-Control-Allow-Origin": "*",
    "X-Nsdeploy-LLM-Route": "",
  });
  const chunk = (delta, finish = null, usage = undefined) => res.write(`data: ${JSON.stringify({ model: MODEL, choices: [{ index: 0, delta, finish_reason: finish }], ...(usage ? { usage } : {}) })}\n\n`);
  if (content) chunk({ content });
  toolCalls.forEach((call, index) => chunk({ tool_calls: [{ index, id: call.id, type: "function", function: call.function }] }));
  const usage = { prompt_tokens: Math.ceil(promptChars / 4), completion_tokens: Math.ceil(((content || "").length + JSON.stringify(toolCalls).length) / 4) };
  usage.total_tokens = usage.prompt_tokens + usage.completion_tokens;
  chunk({}, toolCalls.length ? "tool_calls" : "stop", usage);
  res.end("data: [DONE]\n\n");
}

export function startMockRouter({ port = 8090, host = "127.0.0.1" } = {}) {
  const server = http.createServer((req, res) => {
    if (req.method === "OPTIONS") {
      res.writeHead(204, { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, content-type, anthropic-dangerous-direct-browser-access", "Access-Control-Allow-Methods": "POST, OPTIONS" });
      return res.end();
    }
    if (req.method !== "POST" || !req.url.endsWith("/chat/completions")) {
      res.writeHead(404, { "Access-Control-Allow-Origin": "*" });
      return res.end("not found");
    }
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (part) => { body += part; });
    req.on("end", () => {
      try {
        const request = JSON.parse(body);
        sse(res, decide(request), JSON.stringify(request.messages || []).length);
      } catch (error) {
        res.writeHead(400, { "Access-Control-Allow-Origin": "*" });
        res.end(String(error.message));
      }
    });
  });
  return new Promise((resolve) => server.listen(port, host, () => resolve(server)));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const i = process.argv.indexOf("--port");
  const port = i > 0 ? Number(process.argv[i + 1]) : 8090;
  await startMockRouter({ port });
  console.log(`Mock router (not a model) on http://127.0.0.1:${port}/v1`);
}
