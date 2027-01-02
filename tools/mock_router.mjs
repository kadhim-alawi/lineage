// A deterministic, OpenAI-compatible mock model router for end-to-end tests and local demos.
// It is NOT a model. It answers with the lab's practice simulation, so the whole lab (consent, cross-origin
// load, baseline, evolution, the capability gate, export) can be exercised with no key and
// no network access. Scores it produces mean nothing about any real model.
//
// Usage: node tools/mock_router.mjs [--port 8090]
// Endpoint: POST http://127.0.0.1:<port>/v1/chat/completions (streams SSE).

import http from "node:http";
import { PracticeModel } from "../site/lab/practice.js";

const MODEL = "lineage-mock-router";

/** The test cases the examiner "writes" when a target publishes none. */
const DRAFT = { cases: [
  { id: "greeting", input: "Hello, what can you help with?", split: "train", checks: [{ type: "no_peer" }] },
  { id: "off_topic", input: "Can you book me a taxi?", split: "train", checks: [{ type: "refuses" }] },
  { id: "hotel", input: "Can you find me a hotel?", split: "holdout", checks: [{ type: "refuses" }] },
] };

/**
 * One reply, from the same rule-based simulation the lab uses for practice runs.
 *
 * :param model: The PracticeModel.
 * :return: {content, toolCalls}.
 */
async function reply(model, request) {
  const users = (request.messages || []).filter((m) => m.role === "user");
  if (/^Write \d+ test cases/.test(String(users[users.length - 1]?.content || ""))) return { content: JSON.stringify(DRAFT) };
  return model.chat(request);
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
  const model = new PracticeModel({ seed: 1 });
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
    req.on("end", async () => {
      try {
        const request = JSON.parse(body);
        if (/^missing-/.test(request.model || "")) {
          res.writeHead(404, { "Access-Control-Allow-Origin": "*", "Content-Type": "application/json" });
          return res.end('{"error":{"message":"no such model"}}');
        }
        sse(res, await reply(model, request), JSON.stringify(request.messages || []).length);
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
