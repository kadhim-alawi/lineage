// Token metering and the run-wide budget.
//
// Every model call Lineage makes, for a candidate network or for its own agents, goes
// through a MeteredModel. It counts tokens (the provider's usage when it sends one, an
// estimate otherwise), times the call, retries a busy provider, and stops before a call
// once the budget is spent.
//
// Four different things can end a call, and they must not be confused:
//   budget_exceeded  the whole run's budget is spent: stop the run.
//   case_limit       one test case used its own allowance: that case fails, the run goes on.
//   provider_error   the provider refused or is unreachable: stop the run and say so. It is
//                    not the network's fault, so it must never be scored as a failed test.
//   stopped          the visitor pressed Stop.

/**
 * Thrown when a call would go over the run's budget. Nothing is sent.
 */
export class BudgetExceeded extends Error {
  constructor(message) {
    super(message);
    this.name = "BudgetExceeded";
    this.code = "budget_exceeded";
  }
}

/**
 * Thrown when one test case reaches its own token cap.
 */
export class CaseLimit extends Error {
  constructor(message) {
    super(message);
    this.name = "CaseLimit";
    this.code = "case_limit";
  }
}

/**
 * Thrown when the model provider refuses or cannot be reached.
 */
export class ProviderFailure extends Error {
  constructor(message, cause) {
    super(message);
    this.name = "ProviderFailure";
    this.code = "provider_error";
    this.cause = cause;
  }
}

/**
 * Thrown when the visitor stopped the run.
 */
export class Stopped extends Error {
  constructor() {
    super("Stopped by you.");
    this.name = "Stopped";
    this.code = "stopped";
  }
}

/** The codes that end a whole run, not just one test case. */
export const RUN_ENDING = new Set(["budget_exceeded", "provider_error", "stopped"]);

/**
 * Sort a model client's error: may a retry help, and whose fault is it?
 *
 * :param error: The error from chat().
 * :return: {retry, fatal}. fatal errors end the run; the rest fail one test case.
 */
export function classifyModelError(error) {
  const message = String(error?.message || error);
  const status = Number(/\bHTTP (\d{3})\b/.exec(message)?.[1]) || null;
  if (status === 429 || (status >= 500 && status <= 599) || /overloaded|rate.?limit|temporarily unavailable/i.test(message)) return { retry: true, fatal: true };
  if (error?.code === "LLM_NETWORK_ERROR" || error?.name === "ProviderError" || error instanceof TypeError && /fetch|network/i.test(message)) return { retry: true, fatal: true };
  if ([401, 402, 403, 404].includes(status) || /key is required|model is required/i.test(message)) return { retry: false, fatal: true };
  return { retry: false, fatal: false };
}

const sleep = (ms, signal) => new Promise((resolve, reject) => {
  if (signal?.aborted) return reject(new Stopped());
  const timer = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve(); }, ms);
  const onAbort = () => { clearTimeout(timer); reject(new Stopped()); };
  signal?.addEventListener("abort", onAbort, { once: true });
});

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
 *
 * Test cases run in parallel, so each call reserves its prompt before it is sent. Tokens
 * can also be held back for a later step: evolution holds the held-out tests' share, so it
 * can never spend the tokens that measure its own result.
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
    this.retries = 0;
    this.pending = 0;
    this.held = 0;
  }

  get total() {
    return this.prompt + this.completion;
  }

  /** What a new call may still use now. */
  get remaining() {
    return Math.max(0, this.maxTokens - this.total - this.pending - this.held);
  }

  /**
   * Keep tokens back for a later step.
   *
   * :param tokens: How many. 0 releases them.
   */
  hold(tokens) {
    this.held = Math.max(0, Math.round(tokens));
  }

  /**
   * Reserve a call's prompt, or refuse the call.
   *
   * :param promptTokens: The call's estimated prompt tokens.
   * :raises BudgetExceeded: When the call must not start.
   */
  reserve(promptTokens) {
    if (this.remaining <= 0 || promptTokens > this.remaining) {
      const held = this.held ? ` ${this.held.toLocaleString("en-US")} are kept for the held-out tests.` : "";
      throw new BudgetExceeded(`The token budget of ${this.maxTokens.toLocaleString("en-US")} is spent (${this.total.toLocaleString("en-US")} used).${held} Nothing more was sent.`);
    }
    this.pending += promptTokens;
  }

  /** Give back a reservation once its call has ended. */
  release(promptTokens) {
    this.pending = Math.max(0, this.pending - promptTokens);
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
    return { prompt: this.prompt, completion: this.completion, total: this.total, calls: this.calls, estimatedCalls: this.estimatedCalls, retries: this.retries, held: this.held, maxTokens: this.maxTokens, cost: this.cost() };
  }
}

/**
 * Wraps a model client ({chat(request)}) to count tokens and time, per run and against
 * a shared budget.
 */
export class MeteredModel {
  /**
   * :param inner: A client with chat(request) returning {content, toolCalls, usage}.
   * :param options: budget: the shared Budget, or null for none; maxTokens: a cap for this
   *   meter alone (one test case); signal: an AbortSignal; retries and retryDelayMs: how
   *   often and how long to wait for a busy provider.
   */
  constructor(inner, { budget = null, maxTokens = Infinity, now = () => Date.now(), signal = null, retries = 3, retryDelayMs = 1500 } = {}) {
    this.inner = inner;
    this.budget = budget;
    this.maxTokens = maxTokens;
    this.now = now;
    this.signal = signal;
    this.retries = retries;
    this.retryDelayMs = retryDelayMs;
    this.prompt = 0;
    this.completion = 0;
    this.calls = 0;
    this.latencyMs = 0;
    this.estimated = false;
    // The error that ended this meter. The runtime turns an error inside a called agent
    // into tool text and carries on, so the harness reads this instead of trusting that
    // the error reached it.
    this.ended = null;
  }

  get total() {
    return this.prompt + this.completion;
  }

  end(error) {
    this.ended ||= error;
    return this.ended;
  }

  async chat(request) {
    if (this.ended) throw this.ended;
    if (this.signal?.aborted) throw this.end(new Stopped());
    const promptChars = JSON.stringify(request.messages || []).length + JSON.stringify(request.tools || []).length;
    const promptEstimate = estimateTokens(promptChars);
    if (this.total + promptEstimate > this.maxTokens) {
      throw this.end(new CaseLimit(`This test case reached its limit of ${this.maxTokens.toLocaleString("en-US")} tokens.`));
    }
    try {
      this.budget?.reserve(promptEstimate);
    } catch (error) {
      throw this.end(error);
    }
    const started = this.now();
    let reply;
    try {
      reply = await this.send(request);
    } finally {
      this.budget?.release(promptEstimate);
      this.latencyMs += this.now() - started;
    }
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

  /** Send one request, waiting out a busy provider. Model calls only read, so a retry is safe. */
  async send(request) {
    const signal = this.signal && request.signal ? AbortSignal.any([this.signal, request.signal]) : this.signal || request.signal;
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.inner.chat({ ...request, signal: signal || undefined });
      } catch (error) {
        if (this.signal?.aborted) throw this.end(new Stopped());
        const { retry, fatal } = classifyModelError(error);
        if (retry && attempt < this.retries) {
          if (this.budget) this.budget.retries += 1;
          await sleep(this.retryDelayMs * 2 ** attempt * (0.75 + Math.random() / 2), this.signal).catch((stop) => { throw this.end(stop); });
          continue;
        }
        if (fatal) throw this.end(new ProviderFailure(String(error?.message || error), error));
        throw error;
      }
    }
  }
}
