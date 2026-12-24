// Four things can end a model call, and mixing them up would falsify a score.
import assert from "node:assert/strict";
import test from "node:test";
import { Budget, MeteredModel, classifyModelError } from "../../site/lab/meter.js";

const ok = { content: "hi", toolCalls: [], usage: { prompt_tokens: 100, completion_tokens: 10 } };
const request = { messages: [{ role: "user", content: "x".repeat(40) }] };
const failing = (errors) => ({ calls: 0, async chat() { this.calls += 1; const e = errors.shift(); if (e) throw e; return ok; } });

test("counts the provider's own usage", async () => {
  const budget = new Budget({ pricePerMillion: { input: 1, output: 10 } });
  await new MeteredModel({ chat: async () => ok }, { budget }).chat(request);
  assert.equal(budget.total, 110);
  assert.ok(Math.abs(budget.cost() - 0.0002) < 1e-9);
  assert.equal(budget.pending, 0);
});

test("a case limit is not a spent budget", async () => {
  const model = new MeteredModel({ chat: async () => ok }, { maxTokens: 5 });
  await assert.rejects(model.chat(request), { code: "case_limit" });
  assert.equal(model.ended.code, "case_limit");
});

test("parallel calls cannot overrun the budget", async () => {
  const budget = new Budget({ maxTokens: 30 });
  let sent = 0;
  const slow = { chat: async () => { sent += 1; await new Promise((r) => setTimeout(r, 5)); return ok; } };
  const results = await Promise.allSettled(Array.from({ length: 5 }, () => new MeteredModel(slow, { budget }).chat(request)));
  assert.equal(sent, 1);
  assert.equal(results.filter((r) => r.reason?.code === "budget_exceeded").length, 4);
});

test("tokens held for the held-out tests cannot be spent earlier", async () => {
  const budget = new Budget({ maxTokens: 1000 });
  budget.hold(995);
  const model = () => new MeteredModel({ chat: async () => ok }, { budget });
  await assert.rejects(model().chat(request), /kept for the held-out tests/);
  budget.hold(0);
  await model().chat(request);
});

test("a busy provider is retried, then the call succeeds", async () => {
  const inner = failing([new Error("LLM HTTP 429: slow down"), new Error("LLM HTTP 503")]);
  const budget = new Budget();
  await new MeteredModel(inner, { budget, retryDelayMs: 1 }).chat(request);
  assert.equal(inner.calls, 3);
  assert.equal(budget.retries, 2);
});

test("a refused key ends the run at once and stays ended", async () => {
  const inner = failing([new Error("LLM HTTP 401: bad key")]);
  const model = new MeteredModel(inner, { retryDelayMs: 1 });
  await assert.rejects(model.chat(request), { code: "provider_error" });
  await assert.rejects(model.chat(request), { code: "provider_error" });
  assert.equal(inner.calls, 1);
});

test("stop ends a wait at once", async () => {
  const control = new AbortController();
  const model = new MeteredModel(failing([new Error("HTTP 429")]), { signal: control.signal, retryDelayMs: 60_000 });
  const call = assert.rejects(model.chat(request), { code: "stopped" });
  setTimeout(() => control.abort(), 5);
  await call;
});

test("a bad request fails one test, not the run", () => {
  assert.deepEqual(classifyModelError(new Error("LLM HTTP 400: too long")), { retry: false, fatal: false });
});
