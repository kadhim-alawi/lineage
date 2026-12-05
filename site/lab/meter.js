// Token metering and the run-wide budget.
//
// Every model call Lineage makes, for a candidate network or for its own agents, goes
// through a MeteredModel. It counts tokens (the provider's usage when it sends one, an
// estimate otherwise), times the call, and stops before a call once the budget is spent.

/**
 * Thrown when a call would go over the budget. Nothing is sent.
 */
export class BudgetExceeded extends Error {
  constructor(message) {
    super(message);
    this.name = "BudgetExceeded";
    this.code = "budget_exceeded";
  }
}

/**
 * Estimate tokens from characters: about four characters per token.
 *
 * :param chars: A character count.
 * :return: A whole number of tokens.
 */
export function estimateTokens(chars) {
  return Math.ceil(Math.max(0, chars) / 4);
}

/**
 * A token budget shared by every model call in one Lineage run.
 */
export class Budget {
  /**
   * :param maxTokens: The most tokens to spend, or Infinity.
   * :param pricePerMillion: Optional {input, output} in dollars, to show cost.
   */
  constructor({ maxTokens = Infinity, pricePerMillion = null } = {}) {
    this.maxTokens = maxTokens;
    this.pricePerMillion = pricePerMillion;
    this.prompt = 0;
    this.completion = 0;
    this.calls = 0;
    this.estimatedCalls = 0;
  }

  get total() {
    return this.prompt + this.completion;
  }

  get remaining() {
    return Math.max(0, this.maxTokens - this.total);
  }

  /**
   * Refuse a call that would start once the budget is spent, or whose prompt alone is
   * over what is left.
   *
   * :param promptTokens: The call's estimated prompt tokens.
   * :raises BudgetExceeded: When the call must not start.
   */
  assertCanSpend(promptTokens) {
    if (this.total >= this.maxTokens || promptTokens > this.remaining) {
      throw new BudgetExceeded(`The token budget of ${this.maxTokens.toLocaleString("en-US")} is spent (${this.total.toLocaleString("en-US")} used). Nothing more was sent.`);
    }
  }

  /**
   * Record one call's tokens.
   *
   * :param usage: {prompt, completion, estimated}.
   */
  add(usage) {
    this.prompt += usage.prompt;
    this.completion += usage.completion;
    this.calls += 1;
    if (usage.estimated) this.estimatedCalls += 1;
  }

  /**
   * Dollar cost when prices are known, else null.
   *
   * :return: A number or null.
   */
  cost() {
    if (!this.pricePerMillion) return null;
    return (this.prompt * this.pricePerMillion.input + this.completion * this.pricePerMillion.output) / 1e6;
  }

  snapshot() {
    return { prompt: this.prompt, completion: this.completion, total: this.total, calls: this.calls, estimatedCalls: this.estimatedCalls, maxTokens: this.maxTokens, cost: this.cost() };
  }
}

/**
 * Wraps a model client ({chat(request)}) to count tokens and time, per run and against
 * a shared budget.
 */
export class MeteredModel {
  /**
   * :param inner: A client with chat(request) returning {content, toolCalls, usage}.
   * :param budget: The shared Budget, or null for none.
   * :param maxCallTokens: Optional cap for this meter alone (one test case).
   */
  constructor(inner, { budget = null, maxTokens = Infinity, now = () => Date.now() } = {}) {
    this.inner = inner;
    this.budget = budget;
    this.maxTokens = maxTokens;
    this.now = now;
    this.prompt = 0;
    this.completion = 0;
    this.calls = 0;
    this.latencyMs = 0;
    this.estimated = false;
  }

  get total() {
    return this.prompt + this.completion;
  }

  async chat(request) {
    const promptChars = JSON.stringify(request.messages || []).length + JSON.stringify(request.tools || []).length;
    const promptEstimate = estimateTokens(promptChars);
    if (this.total >= this.maxTokens || promptEstimate > this.maxTokens - this.total) {
      throw new BudgetExceeded(`This test case reached its limit of ${this.maxTokens} tokens.`);
    }
    this.budget?.assertCanSpend(promptEstimate);
    const started = this.now();
    const reply = await this.inner.chat(request);
    this.latencyMs += this.now() - started;
    const usage = reply.usage || null;
    const completionChars = (reply.content || "").length
      + (reply.toolCalls || []).reduce((sum, call) => sum + (call.function?.name || "").length + (call.function?.arguments || "").length, 0);
    const counted = {
      prompt: Number.isFinite(usage?.prompt_tokens) ? usage.prompt_tokens : promptEstimate,
      completion: Number.isFinite(usage?.completion_tokens) ? usage.completion_tokens : estimateTokens(completionChars),
      estimated: !(Number.isFinite(usage?.prompt_tokens) && Number.isFinite(usage?.completion_tokens)),
    };
    if (counted.estimated) this.estimated = true;
    this.prompt += counted.prompt;
    this.completion += counted.completion;
    this.calls += 1;
    this.budget?.add(counted);
    return reply;
  }
}
