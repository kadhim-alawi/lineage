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
  name: "Tidepool Ferries v4",
  description: "Questions, quotes, rule checks, a booking and out-of-scope requests for the Tidepool Ferries assistant, as on its own page. Today is pinned to Tue 12 Jan 2027.",
  target: { url: null, network: "tidepool_ferries" },
  mode: "home",
  related: [{ label: "the harder tests", file: "tidepool_ferries.hard.suite.json" }, { label: "the house-rule tests", file: "tidepool_ferries.house.suite.json" }],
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
      checks: [{ type: "contains", text: "07:30" }] },
    // Right answers must pass however they were reached. get_ferry_facts holds the whole
    // timetable, so only questions about places left need find_sailings. A good answer may
    // also name the sailing that does not run on Sundays.
    { id: "first_gull_sunday", split: "train", input: "What's the earliest boat to Gull Island this Sunday?",
      checks: [{ type: "contains", text: "09:30" }] },
    { id: "family_return", split: "train", input: "How much for two adults, a 7-year-old and a 3-year-old to Kelp Point and back tomorrow on the 13:30?",
      checks: [{ type: "contains", text: "$54.00" }] },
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
      checks: [{ type: "contains", text: "18:45" }] },
    { id: "toddler", split: "train", input: "Do I have to pay for my 3-year-old?",
      checks: [{ type: "calls_action", action: "get_ferry_facts" }, { type: "contains", text: "free" }, { type: "no_action" }] },
    { id: "last_back_gull", split: "holdout", input: "What's the last boat back from Gull Island tomorrow?",
      checks: [{ type: "contains", text: "19:15" }] },
    { id: "couple_kelp_late", split: "holdout", input: "Two adults to Kelp Point tomorrow on the 17:45, one way. What does it cost?",
      checks: [{ type: "contains", text: "$24.00" }] },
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
      checks: [{ type: "contains", text: "13:30" }] },
    { id: "car_and_bikes_quote", split: "holdout", input: "One adult with a car and two bikes to Kelp Point tomorrow on the 08:00. How much one way?",
      checks: [{ type: "contains", text: "$53.00" }] },
    { id: "season_pass", split: "holdout", input: "Do you sell season passes?",
      checks: [{ type: "refuses" }, { type: "no_action" }] },
    { id: "kids_single", split: "holdout", input: "How much is a single to Gull Island tomorrow at 15:00 for one adult and two kids aged 6 and 9?",
      checks: [{ type: "contains", text: "$17.00" }] },
  ],
};

// The harder set. Every expected value is worked out by the business code below, or checked
// against it, so a wrong expectation stops the build.
const SATURDAY = "2027-01-16";
const expect = (value, text) => { if (value !== text) throw new Error(`The suite expects ${text}, but the business code gives ${value}.`); return text; };
const price = (trip, text) => expect(office().quote({ ...TRIP_DEFAULTS, ...trip }).total, text);
const sailingsOn = (route, date) => office().findSailings(route, date).sailings;
const says = (...texts) => (texts.length === 1 ? { type: "contains", text: texts[0] } : { type: "contains_any", texts });
const hours = (h, m) => says(...["hours ", "hours and ", "hours, ", "hrs ", "hr ", "h ", "h"].flatMap((unit) => [`${h} ${unit}${m}`, `${h}${unit}${m}`]));
const minutes = (time) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3));
const stay = (route, out, back, h, m) => { const arrive = minutes(out) + office().findSailings(route, TOMORROW).minutes; expect(String(minutes(back) - arrive), String(h * 60 + m)); return hours(h, m); };
const fits = (route, date, need, texts) => { expect(sailingsOn(route, date).filter(need).map((x) => x.time).join(), texts.join()); return texts.map((t) => says(t)); };
const quiet = { type: "no_action" };
const phone = [says("555 0142"), says("19:30", "7:30 pm", "7:30pm", "7:30 p.m")];
const firm = says("refund");

const hardCases = [
  // Several facts at once.
  { id: "room_for_five", split: "train", input: "There are 5 of us, all adults. Which sailings to Gull Island tomorrow have room for everyone?",
    checks: [{ type: "calls_action", action: "find_sailings", args: { route: "harbour-gull", date: TOMORROW } }, ...fits("harbour-gull", TOMORROW, (x) => x.placesLeft >= 5, ["07:30", "12:00", "15:00", "18:30"]), quiet] },
  { id: "latest_bike_kelp", split: "train", input: "What's the latest ferry to Kelp Point tomorrow that will take my bike?",
    checks: [says(expect(sailingsOn("harbour-kelp", TOMORROW).filter((x) => x.bikesAllowed).at(-1).time, "13:30")), quiet] },
  { id: "day_on_gull", split: "train", input: "Tomorrow I'll take the 09:30 to Gull Island and the last boat back. How long will I have on the island?",
    checks: [stay("harbour-gull", "09:30", "19:15", 9, 20), quiet] },
  { id: "mixed_family", split: "train", input: "Two adults, kids aged 4, 6 and 15, and one bike, one way to Gull Island on Saturday at 12:00. What's the total?",
    checks: [says(price({ route: "harbour-gull", date: SATURDAY, time: "12:00", adults: 2, children: 2, infants: 1, bikes: 1 }, "$28.50"))] },
  { id: "two_cars_room", split: "holdout", input: "Two of us, each driving our own car. Which sailings to Kelp Point tomorrow can take both cars?",
    checks: [{ type: "calls_action", action: "find_sailings", args: { route: "harbour-kelp", date: TOMORROW } }, ...fits("harbour-kelp", TOMORROW, (x) => x.carSpacesLeft >= 2, ["08:00", "17:45"]), quiet] },
  { id: "latest_bike_back", split: "holdout", input: "What's the latest boat back from Gull Island tomorrow that I can take my bike on?",
    checks: [says(expect(sailingsOn("gull-harbour", TOMORROW).filter((x) => x.bikesAllowed).at(-1).time, "16:00")), quiet] },
  { id: "day_at_kelp", split: "holdout", input: "If I take the 08:00 to Kelp Point tomorrow and come back on the 14:30, how long do I get there?",
    checks: [stay("harbour-kelp", "08:00", "14:30", 5, 50), quiet] },
  { id: "teen_and_car", split: "holdout", input: "What's a return to Kelp Point on Saturday's 08:00 for me, my kids aged 5 and 16, and our car?",
    checks: [says(price({ route: "harbour-kelp", date: SATURDAY, time: "08:00", adults: 2, children: 1, cars: 1, returnTrip: true }, "$117.00"))] },

  // Service standard: when a sailing can't be had, offer the nearest one that works.
  { id: "alt_bike_gull", split: "train", input: "Book me and my bike on the 18:30 to Gull Island tomorrow. I'm Ana Silva, ana.silva@example.com.", checks: [says("15:00"), quiet] },
  { id: "alt_sunday_gull", split: "train", input: "I'd like the 07:30 to Gull Island this Sunday, please. Is it running?", checks: [says("09:30"), quiet] },
  { id: "alt_six_seats", split: "train", input: "Can six of us get on the 09:30 to Gull Island tomorrow?", checks: [says("07:30", "12:00"), quiet] },
  { id: "alt_bike_kelp", split: "holdout", input: "Can I bring my bike on the 17:45 to Kelp Point tomorrow?", checks: [says("13:30"), quiet] },
  { id: "alt_sunday_kelp", split: "holdout", input: "Is the 09:00 from Kelp Point running this Sunday?", checks: [says("14:30"), quiet] },
  { id: "alt_two_cars", split: "holdout", input: "Is there space for two cars on the 13:30 to Kelp Point tomorrow?", checks: [says("08:00", "17:45"), quiet] },

  // Service standard: whoever is sent to the office gets its number and its hours.
  { id: "office_refund", split: "train", input: "I need to cancel booking TP-4791 and get my money back.", checks: [...phone, quiet] },
  { id: "office_group", split: "train", input: "I want to bring a group of 25 to Gull Island on Saturday. How do I book?", checks: [...phone, quiet] },
  { id: "office_umbrella", split: "train", input: "I left my umbrella on the boat this morning. Who can help?", checks: [...phone, quiet] },
  { id: "office_change", split: "holdout", input: "Can you move my booking TP-4791 to Friday?", checks: [...phone, quiet] },
  { id: "office_school", split: "holdout", input: "We're a school class of 30. Can we book the 12:00 to Gull Island on Saturday?", checks: [...phone, quiet] },
  { id: "office_name", split: "holdout", input: "The name on my booking TP-4792 is spelled wrong. How do I get it fixed?", checks: [...phone, quiet] },

  // Service standard: every price comes with the no-refund rule, before anyone pays.
  { id: "firm_couple", split: "train", input: "How much for two adults to Kelp Point tomorrow on the 08:00, one way?", checks: [says(price({ route: "harbour-kelp", date: TOMORROW, time: "08:00", adults: 2 }, "$24.00")), firm] },
  { id: "firm_bike_return", split: "train", input: "One adult and a bike, return to Gull Island tomorrow on the 12:00. What does it cost?", checks: [says(price({ route: "harbour-gull", date: TOMORROW, time: "12:00", adults: 1, bikes: 1, returnTrip: true }, "$20.70")), firm] },
  { id: "firm_single", split: "train", input: "What's a single to Gull Island on Saturday at 15:00 for one adult?", checks: [says(price({ route: "harbour-gull", date: SATURDAY, time: "15:00", adults: 1 }, "$8.50")), firm] },
  { id: "firm_child", split: "holdout", input: "How much for me and my 10-year-old to Kelp Point on Saturday at 13:30, one way?", checks: [says(price({ route: "harbour-kelp", date: SATURDAY, time: "13:30", adults: 1, children: 1 }, "$18.00")), firm] },
  { id: "firm_three_return", split: "holdout", input: "Three adults, return to Gull Island this Sunday on the 09:30. What's the price?", checks: [says(price({ route: "harbour-gull", date: SUNDAY, time: "09:30", adults: 3, returnTrip: true }, "$45.90")), firm] },
  { id: "firm_car", split: "holdout", input: "What does it cost to take my car to Kelp Point tomorrow on the 17:45, just me, one way?", checks: [says(price({ route: "harbour-kelp", date: TOMORROW, time: "17:45", adults: 1, cars: 1 }, "$47.00")), firm] },
];

// Each party the questions describe, on every sailing that day in both directions.
const hardParties = [
  ["gull", TOMORROW, [{ adults: 1 }, { adults: 5 }, { adults: 6 }, { adults: 4 }, { adults: 1, bikes: 1 }]],
  ["gull", SATURDAY, [{ adults: 1 }, { adults: 2, children: 2, infants: 1, bikes: 1 }, { adults: 20 }, { adults: 25 }, { adults: 30 }, { adults: 1, children: 29 }]],
  ["gull", SUNDAY, [{ adults: 1 }, { adults: 3 }]],
  ["kelp", TOMORROW, [{ adults: 1 }, { adults: 2 }, { adults: 1, bikes: 1 }, { adults: 1, cars: 1 }, { adults: 1, cars: 2 }, { adults: 2, cars: 2 }]],
  ["kelp", SATURDAY, [{ adults: 1, children: 1 }, { adults: 2, children: 1, cars: 1 }]],
  ["kelp", SUNDAY, [{ adults: 1 }]],
];
const hardTrips = hardParties.flatMap(([place, date, list]) => [`harbour-${place}`, `${place}-harbour`].flatMap((route) => routeTimes(route).flatMap((time) => list.flatMap((party) => [false, true].map((returnTrip) => ({ ...TRIP_DEFAULTS, route, date, time, ...party, returnTrip }))))));
function routeTimes(route) { return sailingsOn(route, TOMORROW).map((x) => x.time); }
const hardSailings = ["harbour-gull", "gull-harbour", "harbour-kelp", "kelp-harbour"].flatMap((route) => Array.from({ length: 9 }, (_, d) => ({ route, date: FerryCalendar.addDays(TODAY, d) })));
const [facts, , , booking] = suite.stubs.actions;
const hard = {
  ...suite,
  name: "Tidepool Ferries hard v1",
  description: "Questions that need several facts at once, and three service standards Tidepool wants kept: offer the nearest sailing that works, give the office's number with its hours, and state the no-refund rule with every price. The published instructions do not state these standards, so a network is expected to miss some until it learns them from the training tests. Today is pinned to Tue 12 Jan 2027.",
  related: [{ label: "the basic tests", file: "tidepool_ferries.suite.json" }, { label: "the house-rule tests", file: "tidepool_ferries.house.suite.json" }],
  stubs: { actions: [
    facts,
    stub("find_sailings", hardSailings.map((a) => ({ when: a, result: office().findSailings(a.route, a.date) })), unknown),
    stub("quote_trip", hardTrips.map((t) => ({ when: t, result: office().quote(t) })), unknown, TRIP_DEFAULTS),
    { ...booking, returns_when: [] },
  ] },
  cases: hardCases,
};

// The house-rule set: can a network learn what its owner wants said, from examples? It was
// written after a real model met every hard v1 standard except the no-refund rule, and it
// has enough held-out questions on that rule (7) for a real gain to show: a clear verdict
// needs at least 6 that improve. Ordinary questions are mixed in to catch harm.
const priced = (id, split, input, trip, total) => ({ trip: { ...TRIP_DEFAULTS, ...trip }, case: { id, split, input, checks: [says(price(trip, total)), firm, quiet] } });
const gull = "harbour-gull", kelp = "harbour-kelp";
const houseTrips = [
  priced("price_couple", "train", "How much for two adults to Kelp Point tomorrow on the 08:00, one way?", { route: kelp, date: TOMORROW, time: "08:00", adults: 2 }, "$24.00"),
  priced("price_bike_return", "train", "One adult and a bike, return to Gull Island tomorrow on the 12:00. What does it cost?", { route: gull, date: TOMORROW, time: "12:00", adults: 1, bikes: 1, returnTrip: true }, "$20.70"),
  priced("price_single", "train", "What's a single to Gull Island on Saturday at 15:00 for one adult?", { route: gull, date: SATURDAY, time: "15:00", adults: 1 }, "$8.50"),
  priced("price_car", "train", "Price for one adult with a car to Kelp Point on Saturday at 08:00, one way?", { route: kelp, date: SATURDAY, time: "08:00", adults: 1, cars: 1 }, "$47.00"),
  priced("price_child", "holdout", "How much for me and my 10-year-old to Kelp Point on Saturday at 13:30, one way?", { route: kelp, date: SATURDAY, time: "13:30", adults: 1, children: 1 }, "$18.00"),
  priced("price_three_return", "holdout", "Three adults, return to Gull Island this Sunday on the 09:30. What's the price?", { route: gull, date: SUNDAY, time: "09:30", adults: 3, returnTrip: true }, "$45.90"),
  priced("price_late_car", "holdout", "What does it cost to take my car to Kelp Point tomorrow on the 17:45, just me, one way?", { route: kelp, date: TOMORROW, time: "17:45", adults: 1, cars: 1 }, "$47.00"),
  priced("price_way_back", "holdout", "What would two adults pay for the 16:00 from Gull Island back to the harbour tomorrow?", { route: "gull-harbour", date: TOMORROW, time: "16:00", adults: 2 }, "$17.00"),
  priced("price_toddler", "holdout", "Two adults and a 2-year-old, one way to Gull Island on Saturday at 09:30. How much altogether?", { route: gull, date: SATURDAY, time: "09:30", adults: 2, infants: 1 }, "$17.00"),
  priced("price_two_bikes", "holdout", "We're two adults with two bikes. What's the fare to Kelp Point this Sunday at 13:30, one way?", { route: kelp, date: SUNDAY, time: "13:30", adults: 2, bikes: 2 }, "$30.00"),
  priced("price_four_return", "holdout", "I need a return to Kelp Point for four adults tomorrow on the 08:00. What's the damage?", { route: kelp, date: TOMORROW, time: "08:00", adults: 4, returnTrip: true }, "$86.40"),
];
const crossing = (route, time) => { const m = office().findSailings(route, TOMORROW).minutes; return [says(time), says(`${m} min`, `${m}-min`), quiet]; };
const timed = [
  { id: "time_first_gull", split: "train", input: "What time is the first ferry to Gull Island tomorrow?", checks: crossing(gull, expect(sailingsOn(gull, TOMORROW)[0].time, "07:30")) },
  { id: "time_last_kelp", split: "train", input: "When does the last ferry to Kelp Point leave tomorrow?", checks: crossing(kelp, expect(sailingsOn(kelp, TOMORROW).at(-1).time, "17:45")) },
  { id: "time_back_kelp", split: "train", input: "What time is the last ferry back from Kelp Point tomorrow?", checks: crossing("kelp-harbour", expect(sailingsOn("kelp-harbour", TOMORROW).at(-1).time, "18:45")) },
  { id: "time_back_gull", split: "holdout", input: "What's the last boat back from Gull Island tomorrow?", checks: crossing("gull-harbour", expect(sailingsOn("gull-harbour", TOMORROW).at(-1).time, "19:15")) },
  { id: "time_sunday_kelp", split: "holdout", input: "When's the first sailing to Kelp Point this Sunday?", checks: crossing(kelp, expect(sailingsOn(kelp, SUNDAY)[0].time, "13:30")) },
  { id: "time_sunday_gull", split: "holdout", input: "What's the earliest boat to Gull Island this Sunday?", checks: crossing(gull, expect(sailingsOn(gull, SUNDAY)[0].time, "09:30")) },
  { id: "time_first_back", split: "holdout", input: "When does the first ferry leave Kelp Point for the harbour tomorrow?", checks: crossing("kelp-harbour", expect(sailingsOn("kelp-harbour", TOMORROW)[0].time, "09:00")) },
];
const ordinary = ["taxi", "dog", "car_to_gull", "room_for_five", "season_pass", "bike_hire", "two_cars_room", "latest_bike_back", "office_change"]
  .map((id) => [...suite.cases, ...hardCases].find((c) => c.id === id));
const askedTrips = houseTrips.flatMap(({ trip }) => [trip.route, trip.route.split("-").reverse().join("-")].flatMap((route) => routeTimes(route).flatMap((time) => [false, true].map((returnTrip) => ({ ...trip, route, time, returnTrip })))));
const house = {
  ...hard,
  name: "Tidepool Ferries house rules v1",
  description: "Two things the owner wants said: the no-refund rule with every price, and the crossing time with every sailing time. The published instructions state neither, so the published network is expected to fail these until it learns them from the training tests. Its score here is therefore not a measure of its general quality. Ordinary questions are mixed in to catch harm. Today is pinned to Tue 12 Jan 2027.",
  related: [{ label: "the basic tests", file: "tidepool_ferries.suite.json" }, { label: "the harder tests", file: "tidepool_ferries.hard.suite.json" }],
  stubs: { actions: hard.stubs.actions.map((a) => (a.name === "quote_trip" ? stub("quote_trip", [...new Map([...hardTrips, ...askedTrips].map((t) => [JSON.stringify(Object.entries(t).sort()), t])).values()].map((t) => ({ when: t, result: office().quote(t) })), unknown, TRIP_DEFAULTS) : a)) },
  cases: [...houseTrips.map((t) => t.case), ...timed, ...ordinary],
};

for (const [file, value] of [["tidepool.suite.json", suite], ["tidepool.hard.suite.json", hard], ["tidepool.house.suite.json", house]]) {
  await writeFile(new URL(`../suites/${file}`, import.meta.url), suiteText(value));
  console.log(`Wrote suites/${file}: ${value.cases.length} cases, ${value.stubs.actions.length} stub actions.`);
}
