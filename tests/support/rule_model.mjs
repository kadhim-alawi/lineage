// A deterministic stand-in for an LLM, for tests and the keyless demo. It is NOT a model:
// it follows fixed rules that read the system prompt (the agent's instructions) and the
// latest user message, so changing a network's instructions changes what it does.
//
// A rule: {system?: [phrases all in the system prompt], user?: [phrases, any in the user
// message], tool?: name, args?: object, text?: answer}. The first rule that matches and
// whose tool was not already called in this invocation gives the reply. With no match the
// model answers with `fallback`, or with the last tool result.

export class RuleModel {
  constructor(rules, { fallback = "I am not sure.", usage = true } = {}) {
    this.rules = rules;
    this.fallback = fallback;
    this.usage = usage;
    this.calls = [];
  }

  async chat({ messages = [], tools = [] }) {
    this.calls.push({ messages: messages.length, tools: tools.map((t) => t.function.name) });
    const system = String(messages.find((m) => m.role === "system")?.content || "").toLowerCase();
    const users = messages.filter((m) => m.role === "user");
    const user = String(users[users.length - 1]?.content || "").toLowerCase();
    const called = new Set(messages.filter((m) => m.role === "tool").map((m) => m.name));
    const offered = new Set(tools.map((t) => t.function.name));
    const lastTool = [...messages].reverse().find((m) => m.role === "tool");
    for (const rule of this.rules) {
      if (rule.system && !rule.system.every((p) => system.includes(p.toLowerCase()))) continue;
      if (rule.notSystem && rule.notSystem.some((p) => system.includes(p.toLowerCase()))) continue;
      if (rule.user && !rule.user.some((p) => user.includes(p.toLowerCase()))) continue;
      if (rule.tool) {
        if (called.has(rule.tool) || !offered.has(rule.tool)) continue;
        return this.reply("", [{ id: `call_${this.calls.length}`, type: "function", function: { name: rule.tool, arguments: JSON.stringify(rule.args || { request: user }) } }], messages, tools);
      }
      if (rule.afterTool && !called.has(rule.afterTool)) continue;
      let text = rule.text;
      if (text && lastTool) text = text.replace("{result}", String(lastTool.content).slice(0, 300));
      return this.reply(text || this.fallback, [], messages, tools);
    }
    const text = lastTool ? `Here is what I found: ${String(lastTool.content).slice(0, 300)}` : this.fallback;
    return this.reply(text, [], messages, tools);
  }

  reply(content, toolCalls, messages, tools) {
    const prompt = Math.ceil((JSON.stringify(messages).length + JSON.stringify(tools).length) / 4);
    const completion = Math.ceil((content.length + JSON.stringify(toolCalls).length) / 4);
    return { content, toolCalls, finishReason: toolCalls.length ? "tool_calls" : "stop", usage: this.usage ? { prompt_tokens: prompt, completion_tokens: completion } : null, model: "rule-model" };
  }
}
