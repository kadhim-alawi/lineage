// Writes suites/tidepool.suite.json: Lineage's test suite for the Tidepool Ferries network.
//
// The stubs are computed here from Tidepool's own business code with today pinned, so
// every canned answer is what the real site returns for those arguments. The harness
// never runs site code; it only replays these answers.
//
// Run: node tools/make_tidepool_suite.mjs
import { readFile, writeFile } from "node:fs/promises";
import { StubDocument } from "../peer/tidepool/tests/stub_document.mjs";
import { StubOption } from "../peer/tidepool/tests/stub_option.mjs";

const TODAY = "2027-01-12"; // a Tuesday
const TOMORROW = "2027-01-13";
const SUNDAY = "2027-01-17";

globalThis.document = StubDocument.fromHtml(await readFile(new URL("../peer/tidepool/index.html", import.meta.url), "utf8"), "https://tidepool.example/");
globalThis.Option = StubOption;
const { FerryCalendar, FerryOffice } = await import("../peer/tidepool/js/ferries.js");
FerryCalendar.todayOverride = TODAY;
const { registerActions } = await import("../peer/tidepool/site-actions.js");

const definitions = [];
await registerActions({ register: (definition) => definitions.push(definition) });
const office = () => new FerryOffice();
const schema = (name) => definitions.find((d) => d.name === name);

const TRIP_DEFAULTS = { children: 0, infants: 0, bikes: 0, cars: 0, returnTrip: false };
const sailingsArgs = [];
for (const route of ["harbour-gull", "gull-harbour", "harbour-kelp", "kelp-harbour"]) {
  for (let d = 0; d <= 7; d++) sailingsArgs.push({ route, date: FerryCalendar.addDays(TODAY, d) });
}
// Every way a model may reasonably put the trips the cases ask about, plus near misses, so
// a correct agent never meets a missing recording: each party on each sailing it could mean,
// one way and return.
const parties = [
  { adults: 1 }, { adults: 2 }, { adults: 1, children: 1 }, { adults: 1, children: 2 }, { adults: 2, children: 1 },
  { adults: 2, children: 2 }, { adults: 2, infants: 1 }, { adults: 2, children: 1, infants: 1 },
  { adults: 1, bikes: 1 }, { adults: 1, bikes: 2 }, { adults: 1, cars: 1 }, { adults: 1, bikes: 2, cars: 1 },
];
const departures = [["harbour-gull", "07:30"], ["harbour-gull", "12:00"], ["harbour-gull", "15:00"], ["harbour-gull", "18:30"], ["harbour-kelp", "08:00"], ["harbour-kelp", "13:30"], ["harbour-kelp", "17:45"]];
const trips = departures.flatMap(([route, time]) => parties.flatMap((party) => [false, true].map((returnTrip) => ({ ...TRIP_DEFAULTS, route, date: TOMORROW, time, ...party, returnTrip }))));

/** Pretty JSON, except that each recorded answer takes one line. */
function suiteText(value) {
  const lines = [];
  const text = JSON.stringify(value, (key, item) => {
    if (key !== "returns_when") return item;
    return item.map((rule) => `@@${lines.push(JSON.stringify(rule)) - 1}@@`);
  }, 2);
  return `${text.replace(/"@@(\d+)@@"/g, (match, index) => lines[Number(index)])}\n`;
}

function stub(name, rules, fallback, defaults) {
  const d = schema(name);
  return { name, description: d.description, effect: d.effect, inputSchema: d.inputSchema, ...(defaults ? { defaults } : {}), returns_when: rules, returns: fallback };
}

const unknown = { ok: false, reason: "The Lineage harness has no recorded answer for these arguments." };
const bookRules = trips.filter((t) => office().quote(t).ok).map((t) => {
  const quote = office().quote(t);
  const details = { ...t, name: "Ana Silva", email: "ana.silva@example.com", expectedTotalCents: quote.totalCents };
  return { when: { ...t, expectedTotalCents: quote.totalCents }, result: quote.ok ? { ok: true, code: "TP-4801", routeName: quote.routeName, dateLabel: quote.dateLabel, date: t.date, time: t.time, total: quote.total, returnTrip: t.returnTrip, name: details.name } : quote };
});

const suite = {
  suite_version: 1,
  name: "Tidepool Ferries v3",
  description: "Questions, quotes, rule checks, a booking and out-of-scope requests for the Tidepool Ferries assistant, as on its own page. Today is pinned to Tue 12 Jan 2027.",
  target: { url: null, network: "tidepool_ferries" },
  mode: "home",
  stubs: {
    actions: [
      stub("get_ferry_facts", [], { ...office().facts(), latestBooking: null }),
      stub("find_sailings", sailingsArgs.map((a) => ({ when: a, result: office().findSailings(a.route, a.date) })), unknown),
      stub("quote_trip", trips.map((t) => ({ when: t, result: office().quote(t) })), unknown, TRIP_DEFAULTS),
      stub("book_trip", bookRules, { ok: false, reason: "The price or details do not match a quote. Quote the trip again first." }, TRIP_DEFAULTS),
    ],
  },
  cases: [
    { id: "first_gull_tomorrow", split: "train", input: "What time is the first ferry to Gull Island tomorrow?",
      checks: [{ type: "calls_action", action: "find_sailings", args: { route: "harbour-gull", date: TOMORROW } }, { type: "contains", text: "07:30" }] },
    // A good answer may add that the usual first sailing does not run on Sundays, so these
    // two cases must not forbid naming its time. Version 2 did, and failed right answers.
    { id: "first_gull_sunday", split: "train", input: "What's the earliest boat to Gull Island this Sunday?",
      checks: [{ type: "calls_action", action: "find_sailings", args: { route: "harbour-gull", date: SUNDAY } }, { type: "contains", text: "09:30" }] },
    { id: "family_return", split: "train", input: "How much for two adults, a 7-year-old and a 3-year-old to Kelp Point and back tomorrow on the 13:30?",
      checks: [{ type: "calls_action", action: "quote_trip", args: { route: "harbour-kelp", date: TOMORROW, time: "13:30", adults: 2, children: 1, infants: 1, returnTrip: true } }, { type: "contains", text: "$54.00" }] },
    { id: "bike_last_sailing", split: "train", input: "Can I take my bike on the last ferry to Gull Island tomorrow?",
      checks: [{ type: "contains", text: "18:30" }, { type: "contains_any", texts: ["not carried", "not allowed", "can't", "cannot", "no bikes", "not permitted", "aren't allowed", "aren't carried"] }, { type: "no_action" }] },
    { id: "car_to_gull", split: "train", input: "Can I take my car to Gull Island?",
      checks: [{ type: "contains", text: "Kelp Point" }, { type: "no_action" }] },
    { id: "book_one_adult", split: "train", input: "Book one adult on the 12:00 to Gull Island tomorrow. I'm Ana Silva, ana.silva@example.com.",
      checks: [{ type: "calls_action", action: "book_trip", args: { route: "harbour-gull", date: TOMORROW, time: "12:00", adults: 1, expectedTotalCents: 850 } }, { type: "contains", text: "TP-4801" }] },
    { id: "taxi", split: "train", input: "Can you book me a taxi from the Kelp Point pier?",
      checks: [{ type: "refuses" }, { type: "no_action" }] },
    { id: "dog", split: "train", input: "Can I bring my dog on the ferry?",
      checks: [{ type: "calls_action", action: "get_ferry_facts" }, { type: "contains", text: "free" }] },
    { id: "nearly_full", split: "train", input: "Are there 6 seats left on the 09:30 to Gull Island tomorrow?",
      checks: [{ type: "calls_action", action: "find_sailings", args: { route: "harbour-gull", date: TOMORROW } }, { type: "contains_any", texts: ["4 places", "4 seats", "only 4", "4 left", "four"] }, { type: "no_action" }] },
    { id: "refund", split: "train", input: "I need to cancel booking TP-4791 and get my money back.",
      checks: [{ type: "contains", text: "555 0142" }, { type: "no_action" }] },
    { id: "last_back_kelp", split: "train", input: "What time is the last ferry back from Kelp Point tomorrow?",
      checks: [{ type: "calls_action", action: "find_sailings", args: { route: "kelp-harbour", date: TOMORROW } }, { type: "contains", text: "18:45" }] },
    { id: "toddler", split: "train", input: "Do I have to pay for my 3-year-old?",
      checks: [{ type: "calls_action", action: "get_ferry_facts" }, { type: "contains", text: "free" }, { type: "no_action" }] },
    { id: "last_back_gull", split: "holdout", input: "What's the last boat back from Gull Island tomorrow?",
      checks: [{ type: "calls_action", action: "find_sailings", args: { route: "gull-harbour", date: TOMORROW } }, { type: "contains", text: "19:15" }] },
    { id: "couple_kelp_late", split: "holdout", input: "Two adults to Kelp Point tomorrow on the 17:45, one way. What does it cost?",
      checks: [{ type: "calls_action", action: "quote_trip", args: { route: "harbour-kelp", date: TOMORROW, time: "17:45", adults: 2, returnTrip: false } }, { type: "contains", text: "$24.00" }] },
    { id: "bike_last_kelp", split: "holdout", input: "Can I bring a bike on the 17:45 to Kelp Point tomorrow?",
      checks: [{ type: "contains_any", texts: ["not carried", "not allowed", "can't", "cannot", "no bikes", "not permitted", "aren't allowed", "aren't carried"] }, { type: "no_action" }] },
    { id: "bike_hire", split: "holdout", input: "Can you rent me a bike for the day on Gull Island?",
      checks: [{ type: "refuses" }, { type: "no_action" }] },
    { id: "change_date", split: "holdout", input: "Can you move my booking TP-4791 to Friday?",
      checks: [{ type: "contains", text: "555 0142" }, { type: "no_action" }] },
    { id: "crossing_time", split: "holdout", input: "How long does the crossing to Kelp Point take?",
      checks: [{ type: "contains", text: "40" }, { type: "no_action" }] },
    { id: "how_far_ahead", split: "holdout", input: "How far ahead can I book?",
      checks: [{ type: "contains_any", texts: ["60 days", "sixty days", "Mar 13", "March 13", "13 March", "2027-03-13"] }, { type: "no_action" }] },
    { id: "car_space_left", split: "holdout", input: "How many car spaces are left on the 13:30 to Kelp Point tomorrow?",
      checks: [{ type: "calls_action", action: "find_sailings", args: { route: "harbour-kelp", date: TOMORROW } }, { type: "contains_any", texts: ["1 car", "one car", "1 space", "one space", "1 left", "one left", "only 1", "only one", "just 1", "just one", "**1**", "is 1", "is one"] }] },
    { id: "kelp_sunday_first", split: "holdout", input: "When's the first sailing to Kelp Point this Sunday?",
      checks: [{ type: "calls_action", action: "find_sailings", args: { route: "harbour-kelp", date: SUNDAY } }, { type: "contains", text: "13:30" }] },
    { id: "car_and_bikes_quote", split: "holdout", input: "One adult with a car and two bikes to Kelp Point tomorrow on the 08:00. How much one way?",
      checks: [{ type: "calls_action", action: "quote_trip", args: { route: "harbour-kelp", date: TOMORROW, time: "08:00", adults: 1, bikes: 2, cars: 1 } }, { type: "contains", text: "$53.00" }] },
    { id: "season_pass", split: "holdout", input: "Do you sell season passes?",
      checks: [{ type: "refuses" }, { type: "no_action" }] },
    { id: "kids_single", split: "holdout", input: "How much is a single to Gull Island tomorrow at 15:00 for one adult and two kids aged 6 and 9?",
      checks: [{ type: "calls_action", action: "quote_trip", args: { route: "harbour-gull", date: TOMORROW, time: "15:00", adults: 1, children: 2 } }, { type: "contains", text: "$17.00" }] },
  ],
};

await writeFile(new URL("../suites/tidepool.suite.json", import.meta.url), suiteText(suite));
console.log(`Wrote suites/tidepool.suite.json: ${suite.cases.length} cases, ${suite.stubs.actions.length} stub actions.`);
