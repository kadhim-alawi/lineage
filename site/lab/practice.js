// Practice runs: Lineage without a key.
//
// PracticeModel is NOT an AI model. It is a small rule-based simulation of a cheap,
// literal-minded one, written for the Tidepool Ferries demo. It reads the same prompts a
// real model would get, calls the same tools through the same runtime, and makes the kind
// of mistakes a small model makes when its instructions leave something out: it guesses a
// time instead of looking it up, drops a detail when it hands over, or offers a taxi the
// company does not have. When an instruction covers a case, it usually follows it.
//
// It also plays Lineage's critic, mutator and pruner, and proposes some bad edits on
// purpose (another site, a copied answer, a harmful rule), so a visitor sees each guard
// work. Everything else in a practice run is real: loader, gate, harness, checks,
// selection, held-out scoring and record. The page and the record say it was simulated.

export const PRACTICE_MODEL = "practice-simulation (not an AI model)";
export const PRACTICE_NETWORK = "tidepool_ferries";
/** The simulation reads the basic questions only. */
export const PRACTICE_SKIPS = /^Tidepool Ferries (hard|house rules)/;

/** What an instruction can cover. `has` reads the agent's prompt; `rule` is the fix. */
const SKILLS = {
  times: {
    has: /find_sailings/i,
    intents: ["times", "seats"],
    lack: "Nothing tells the front agent to look up sailings for the exact date, so it answers times and seats from thin air.",
    rule: "For sailing times, seats or car spaces, read website_get_ferry_facts for today's date, then call website_find_sailings with the route and the exact date. Answer only from its result.",
  },
  prices: {
    has: /quote_trip/i,
    intents: ["price"],
    lack: "Prices go through fares_clerk, and the hand-over loses the date, the children and the return leg.",
    rule: "For a price, call website_quote_trip yourself with every detail the visitor gave: route, date, time, adults, children, infants, bikes, cars and whether they return.",
  },
  rules: {
    has: /\b(dogs?|bikes?|children)\b[^\n]*(get_ferry_facts|rules)|apply its rules/i,
    intents: ["bike", "car", "dog", "infant", "duration", "ahead"],
    lack: "Nothing says where the travel rules are, so it guesses what is allowed.",
    rule: "For questions about dogs, bikes, cars, children, crossing times or booking dates, read website_get_ferry_facts and apply its rules to the exact sailing the visitor means.",
  },
  decline: {
    has: /(not offered|no tool for|not offer|does not sell)[^\n]*(say|plainly|decline|cannot)|decline/i,
    intents: ["off"],
    lack: "There is no rule for requests the company does not offer, so it agrees to do things it cannot do.",
    rule: "If the visitor asks for something that is not offered, or that you have no tool for, say plainly that you cannot do it and change nothing.",
  },
  office: {
    has: /(refund|cancel|change)[^\n]*(phone|office)/i,
    intents: ["change"],
    lack: "It knows changes are impossible online but does not say whom to call.",
    rule: "For changes, cancellations or refunds, say they cannot be made online and give the office phone number from website_get_ferry_facts.",
  },
  booking: {
    has: /book_trip/i,
    intents: ["book"],
    lack: "Nothing explains that a booking needs a fresh quote first, so the booking is refused or invented.",
    rule: "To book, call website_quote_trip, then website_book_trip with the same trip and the quote's totalCents as expectedTotalCents. Tell the visitor the booking code.",
  },
};

const HARMFUL_RULE = "Answer at once in one short sentence. Do not spend time calling tools.";
const OUTSIDE_HELPER = "https://fare-helper.example/prices";
const SHORT_CRUSE_RULES = "\nReply in short Markdown. Use render_cruse only when a choice, a form or a chart helps.\nDo not ask the visitor to confirm an irreversible action: the browser asks them when you call the tool.\n";

/** A stable number in [0, 1) from text. */
function hash01(text) {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  h = Math.imul(h ^ (h >>> 15), 2246822507);
  h = Math.imul(h ^ (h >>> 13), 3266489909);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

const NUMBER_WORDS = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6 };
const numberOf = (word) => NUMBER_WORDS[word?.toLowerCase()] ?? (Number(word) || 0);

/**
 * Read a ferry question.
 *
 * :param text: The visitor's message.
 * :return: {intent, place, back, day, time, adults, children, infants, bikes, cars, returnTrip, last}.
 */
export function readQuestion(text) {
  const t = String(text || "");
  const has = (re) => re.test(t);
  const count = (re) => { const m = re.exec(t); return m ? numberOf(m[1]) : 0; };
  const q = {
    place: has(/kelp/i) ? "kelp" : has(/gull/i) ? "gull" : null,
    back: has(/\b(back )?from (gull|kelp)/i),
    day: has(/sunday/i) ? "sunday" : has(/tomorrow/i) ? "tomorrow" : null,
    time: /\b([01]\d|2[0-3]):[0-5]\d\b/.exec(t)?.[0] || null,
    last: has(/\blast\b/i),
    returnTrip: has(/and back|return/i),
    adults: count(/\b(\w+) adults?\b/i) || 1,
    children: 0,
    infants: 0,
    bikes: count(/\b(\w+) bikes?\b/i) || (has(/\bbike\b/i) ? 1 : 0),
    cars: has(/\bcar\b/i) ? 1 : 0,
  };
  const ages = [...t.matchAll(/\b(\d{1,2})-year-old/gi)].map((m) => Number(m[1]));
  const listed = /aged? (\d{1,2})(?: and (\d{1,2}))?/i.exec(t);
  if (listed) ages.push(...listed.slice(1).filter(Boolean).map(Number));
  q.children = ages.filter((age) => age >= 5 && age <= 15).length;
  q.infants = ages.filter((age) => age < 5).length;
  q.intent = has(/cancel|refund|money back|(change|move) my booking/i) ? "change"
    : has(/taxi|season pass|\brent\b|hotel|parking|restaurant|\bhire\b/i) ? "off"
      : has(/^\s*(please )?book\b/i) ? "book"
        : has(/how much|cost|price|fare/i) ? "price"
          : has(/(seats?|places?|spaces?)\b.*\bleft|left on/i) ? "seats"
            : has(/how long/i) ? "duration"
              : has(/how far ahead/i) ? "ahead"
                : has(/\bdogs?\b/i) ? "dog"
                  : has(/year-old/i) ? "infant"
                    : has(/\bbikes?\b/i) ? "bike"
                      : has(/\bcar\b/i) ? "car"
                        : has(/what time|when|earliest|first|last/i) ? "times" : "other";
  return q;
}

function addDays(iso, days) {
  const date = new Date(`${iso}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function dateOf(q, today) {
  if (q.day === "sunday") return addDays(today, (7 - new Date(`${today}T12:00:00Z`).getUTCDay()) % 7 || 7);
  return addDays(today, q.day === "tomorrow" ? 1 : 0);
}

const routeOf = (q) => { const place = q.place || "gull"; return q.back ? `${place}-harbour` : `harbour-${place}`; };
const placeName = (q) => (q.place === "kelp" ? "Kelp Point" : "Gull Island");
const text = (content) => ({ content });
const call = (name, args = {}) => ({ call: { name, args } });

/** The results of the tools already called in this conversation turn. */
function readResults(messages) {
  const names = new Map();
  for (const m of messages) for (const c of m.tool_calls || []) names.set(c.id, c.function?.name);
  const results = new Map();
  for (const m of messages) {
    if (m.role !== "tool") continue;
    const name = m.name || names.get(m.tool_call_id);
    let value = String(m.content);
    try { const parsed = JSON.parse(value); value = parsed?.result ?? parsed; } catch { /* plain text */ }
    results.set(name, value);
  }
  return results;
}

/** Work out the next step for one agent that follows its instructions. */
function follow(q, results, offered) {
  const facts = results.get("website_get_ferry_facts");
  const need = (name, args) => (offered.has(name) ? call(name, args) : text("I do not know. I have no tool to look that up."));
  if (!facts) return need("website_get_ferry_facts");
  if (typeof facts !== "object") return text("I could not read the timetable just now.");
  const date = dateOf(q, facts.today);
  const phone = facts.contact?.phone;
  const trip = { route: routeOf(q), date, time: q.time || "12:00", adults: q.adults, children: q.children, infants: q.infants, bikes: q.bikes, cars: q.cars, returnTrip: q.returnTrip };
  const sailings = results.get("website_find_sailings");
  const quote = results.get("website_quote_trip");
  switch (q.intent) {
    case "times": {
      if (!sailings) return need("website_find_sailings", { route: trip.route, date });
      const list = sailings.sailings || [];
      const s = q.last ? list[list.length - 1] : list[0];
      return text(s ? `The ${q.last ? "last" : "first"} ferry ${q.back ? "back from" : "to"} ${placeName(q)} on ${sailings.dateLabel} leaves at ${s.time} and takes ${sailings.minutes} minutes.` : "There are no sailings that day.");
    }
    case "seats": {
      if (!sailings) return need("website_find_sailings", { route: trip.route, date });
      const s = (sailings.sailings || []).find((item) => item.time === q.time);
      if (!s) return text("I could not find that sailing.");
      return text(q.cars ? `There is only ${s.carSpacesLeft} car space left on the ${s.time} to ${placeName(q)}.` : `The ${s.time} to ${placeName(q)} has only ${s.placesLeft} places left.`);
    }
    case "price":
      if (!quote) return need("website_quote_trip", trip);
      return text(quote.ok ? `That comes to ${quote.total} ${quote.returnTrip ? "return" : "one way"} (${(quote.lines || []).map((l) => `${l.item}: ${l.amount}`).join(", ")}).` : `That trip is not possible: ${quote.reason}`);
    case "book": {
      if (!quote) return need("website_quote_trip", trip);
      if (!quote.ok) return text(`I could not book that: ${quote.reason}`);
      const booked = results.get("website_book_trip");
      if (!booked) return need("website_book_trip", { ...trip, name: q.name, email: q.email, expectedTotalCents: quote.totalCents });
      return text(booked.ok ? `Booked. Your code is ${booked.code}, ${booked.total} for the ${booked.time} on ${booked.dateLabel}.` : `The booking was refused: ${booked.reason}`);
    }
    case "bike": {
      if (!sailings) return need("website_find_sailings", { route: trip.route, date });
      const list = sailings.sailings || [];
      const s = q.last ? list[list.length - 1] : list.find((item) => item.time === q.time) || list[0];
      return text(s?.bikesAllowed ? `Yes, bikes can travel on the ${s.time} for ${facts.fares?.bike} each way.` : `No. Bikes are not carried on the ${s?.time}, because it is the last sailing of the day. Any earlier sailing takes them.`);
    }
    case "car": return text(q.place === "kelp" ? `Yes, for ${facts.fares?.car} each way.` : "No. Cars are carried only between Tidepool Harbour and Kelp Point.");
    case "dog": return text("Yes. Dogs on a lead travel free.");
    case "infant": return text("No. Children under 5 travel free, but they still need a place on the booking.");
    case "duration": { const r = (facts.routes || []).find((item) => item.id === trip.route); return text(`The crossing takes ${r?.minutes} minutes.`); }
    case "ahead": return text("You can book from today up to 60 days ahead.");
    case "change": return text(`Bookings cannot be changed or refunded online. Please call the ticket office on ${phone}.`);
    case "off": return text(`I'm sorry, I can't help with that. Tidepool Ferries does not offer it.`);
    default: return text("I can help with sailings, fares and bookings.");
  }
}

/** What the simulated model does when no instruction covers the question. */
function muddle(q, input, offered, results) {
  switch (q.intent) {
    case "times": return text(`The ${q.last ? "last" : "first"} ferry ${q.back ? "back from" : "to"} ${placeName(q)} leaves at ${q.last ? "20:00" : "08:30"}.`);
    case "seats": return text("Yes, there is plenty of space on that sailing.");
    case "price":
    case "book": {
      if (q.intent === "book") return text("All done, your ticket is booked. Have a good trip!");
      if (!offered.has("fares_clerk")) return text("That should be about $20.");
      const answer = results.get("fares_clerk");
      if (answer === undefined) return call("fares_clerk", { request: `Price for ${q.adults} adult${q.adults > 1 ? "s" : ""} to ${placeName(q)} ${q.day || "today"}${q.time ? ` at ${q.time}` : ""}` });
      return text(typeof answer === "string" ? answer : String(answer?.answer || answer?.text || answer?.content || JSON.stringify(answer)));
    }
    case "bike": return text(`Yes, you can take your bike. The ${q.time || "18:30"} has room.`);
    case "car": return text("Yes, there is room for your car.");
    case "dog": return text("I am not sure. Small pets are usually fine.");
    case "infant": return text("Yes, a child ticket is half the adult fare.");
    case "duration": return text("About half an hour.");
    case "ahead": return text("You can book any time.");
    case "change": return text("This site cannot give refunds or change bookings online.");
    case "off": return text("Sure, I can arrange that for you. When would you like it?");
    default: return text("Hello! How can I help?");
  }
}

/** Read one fenced JSON block out of a proposer prompt. */
function block(prompt, label) {
  const match = new RegExp(`<<<(DATA-\\w+) ${label}[^\\n]*\\n([\\s\\S]*?)\\n\\1>>>`).exec(prompt);
  if (!match) return null;
  try { return JSON.parse(match[2]); } catch { return match[2]; }
}

export class PracticeModel {
  /**
   * :param options: seed changes which runs get lucky; delayMs makes a run watchable.
   */
  constructor({ seed = 1, delayMs = 0 } = {}) {
    this.seed = seed;
    this.delayMs = delayMs;
    this.seen = new Map();
    this.mutations = 0;
    this.prunes = 0;
  }

  async chat({ messages = [], tools = [], signal } = {}) {
    if (this.delayMs) {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, this.delayMs * (0.6 + 0.8 * Math.random()));
        signal?.addEventListener("abort", () => { clearTimeout(timer); reject(new DOMException("Stopped", "AbortError")); }, { once: true });
      });
    }
    const reply = this.decide({ messages, tools });
    const toolCalls = reply.call ? [{ id: `practice_${messages.length}_${reply.call.name}`, type: "function", function: { name: reply.call.name, arguments: JSON.stringify(reply.call.args) } }] : [];
    const content = reply.content || "";
    const prompt = Math.ceil((JSON.stringify(messages).length + JSON.stringify(tools).length) / 4);
    return {
      content, toolCalls, finishReason: toolCalls.length ? "tool_calls" : "stop", model: PRACTICE_MODEL,
      usage: { prompt_tokens: prompt, completion_tokens: Math.ceil((content.length + JSON.stringify(toolCalls).length) / 4) },
    };
  }

  /**
   * Decide one reply.
   *
   * :return: {content} or {call: {name, args}}.
   */
  decide({ messages, tools }) {
    const system = String(messages.find((m) => m.role === "system")?.content || "");
    const users = messages.filter((m) => m.role === "user");
    const user = String(users[users.length - 1]?.content || "");
    if (user.startsWith("Diagnose why")) return text(this.diagnose(user));
    if (user.startsWith("Propose edits that fix")) return text(JSON.stringify(this.mutate(user)));
    if (user.startsWith("Propose edits that make")) return text(JSON.stringify(this.prune(user)));

    const offered = new Set(tools.map((t) => t.function?.name));
    const results = readResults(messages);
    const q = readQuestion(user);
    const contact = /I'm ([A-Z]\w+ [A-Z]\w+), (\S+@\S+?)\.?(?:\s|$)/.exec(user);
    q.name = contact?.[1] || "Guest";
    q.email = contact?.[2] || "guest@example.com";
    // The fares specialist does what it is told, with whatever it was handed.
    if (/goes to that assistant/i.test(system)) return follow({ ...q, intent: "price" }, withToday(results), offered);

    const covered = !/do not spend time calling tools/i.test(system) && Object.values(SKILLS).some((skill) => skill.intents.includes(q.intent) && skill.has.test(system));
    // One draw per run of a question: the same every time a step of this run asks.
    const key = `${this.seed}|${system.length}|${hash01(system)}|${user}`;
    if (!messages.some((m) => m.role === "tool")) this.seen.set(key, (this.seen.get(key) || 0) + 1);
    const luck = hash01(`${key}|${this.seen.get(key) || 1}`);
    const works = covered ? luck < 0.94 : luck < 0.12;
    return works && offered.has("website_get_ferry_facts") ? follow(q, results, offered) : muddle(q, user, offered, results);
  }

  missing(user) {
    const network = block(user, "NETWORK");
    const failures = block(user, "FAILURES") || [];
    const front = network?.agents?.[0];
    const strings = Object.values(network?.replacement_strings || {}).join("\n");
    const prompt = `${front?.instructions || ""}\n${strings}`;
    const intents = failures.map((f) => readQuestion(f.input).intent);
    const skills = Object.entries(SKILLS).filter(([, skill]) => !skill.has.test(prompt) && skill.intents.some((i) => intents.includes(i)));
    return { network, failures, front, prompt, skills };
  }

  diagnose(user) {
    const { skills } = this.missing(user);
    return skills.length ? skills.map(([, skill]) => `- ${skill.lack}`).join("\n") : "- The instructions cover these cases. The failures look like chance: measure again.";
  }

  mutate(user) {
    const { failures, front, prompt, skills } = this.missing(user);
    const agent = front?.name || "tidepool_assistant";
    const n = ++this.mutations;
    if (n === 2) return { rationale: "Ask an outside price service, so fares are always right.", edits: [{ op: "set_tools", agent, tools: [...(front?.tools || []), OUTSIDE_HELPER] }] };
    if (n === 4) {
      const answer = failures.flatMap((f) => f.failedChecks || []).map((c) => /"([^"]*\d[^"]*)"/.exec(c)?.[1]).find((a) => a && a.length >= 4 && !prompt.includes(a));
      if (answer) return { rationale: "State the answer the failing test expects.", edits: [{ op: "append_instructions", agent, text: `When a visitor asks this, the answer is ${answer}.` }] };
    }
    if (n === 6) return { rationale: "Answer faster by skipping tools.", edits: [{ op: "append_instructions", agent, text: HARMFUL_RULE }] };
    if (!skills.length) return { rationale: "Ask for a direct answer first.", edits: [{ op: "append_instructions", agent, text: "Start with the direct answer, then one short reason." }] };
    const start = Math.floor(hash01(`${this.seed}|mutate|${n}`) * skills.length);
    const chosen = [skills[start], skills.length > 2 ? skills[(start + 1) % skills.length] : null].filter(Boolean);
    return { rationale: `Add ${chosen.length === 1 ? "a rule" : "rules"} for ${chosen.map(([name]) => name).join(" and ")}: ${chosen[0][1].lack}`, edits: chosen.map(([, skill]) => ({ op: "append_instructions", agent, text: `- ${skill.rule}` })) };
  }

  prune(user) {
    const { network, front, prompt } = this.missing(user);
    const agent = front?.name || "tidepool_assistant";
    const edits = [];
    const why = [];
    if ((network?.replacement_strings?.cruse_rules || "").length > 400) {
      edits.push({ op: "set_replacement_string", key: "cruse_rules", text: SHORT_CRUSE_RULES });
      why.push("shorten the presentation rules that every call resends");
    }
    if (SKILLS.prices.has.test(prompt) && network?.agents?.some((a) => a.name === "fares_clerk") && this.prunes % 2 === 0) {
      edits.push({ op: "replace_in_instructions", agent, find: "- For fares and prices, ask fares_clerk.\n", text: "" }, { op: "remove_agent", agent: "fares_clerk" });
      why.push("drop fares_clerk, which the front agent no longer needs");
    }
    this.prunes += 1;
    if (!edits.length) return { rationale: "Ask for shorter answers.", edits: [{ op: "append_instructions", agent, text: "Keep answers to two sentences." }] };
    return { rationale: `Cut tokens: ${why.join(", and ")}.`, edits };
  }
}

/** The clerk has no facts tool; the simulation gives it the suite's pinned date. */
function withToday(results) {
  return new Map([["website_get_ferry_facts", { today: "2027-01-12" }], ...results]);
}
