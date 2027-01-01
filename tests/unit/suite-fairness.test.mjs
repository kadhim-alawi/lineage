// The published suite must accept right answers, however they are worded. Both cases here
// were scored wrongly by version 2 of the suite.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { leakViolations } from "../../site/lab/content.js";
import { CLEAR_GAINS, compareTrials } from "../../site/lab/stats.js";
import { scoreRun, validateSuite } from "../../site/lab/suite.js";

const load = (file) => JSON.parse(readFileSync(new URL(`../../suites/${file}`, import.meta.url), "utf8"));
const suite = load("tidepool.suite.json");
const hard = load("tidepool.hard.suite.json");
const score = (id, answer, calls = [], from = suite) => scoreRun(from.cases.find((c) => c.id === id), { answer, shown: answer, actionCalls: calls, agentsCalled: [], peerCalls: [], tokens: { total: 1 }, modelCalls: 1, error: null }).pass;
const sunday = (route) => [{ name: "find_sailings", args: { route, date: "2027-01-17" }, effect: "read" }];

test("naming the sailing that does not run on Sundays is a right answer", () => {
  assert.equal(score("first_gull_sunday", "09:30. The usual 07:30 doesn't run on Sundays.", sunday("harbour-gull")), true);
  assert.equal(score("kelp_sunday_first", "The first is 13:30, since the 08:00 does not run on Sundays.", sunday("harbour-kelp")), true);
  assert.equal(score("first_gull_sunday", "The first boat is at 07:30.", sunday("harbour-gull")), false);
});

test("plain ways to say no count as declining, and a yes does not", () => {
  assert.equal(score("season_pass", "No, we don’t sell season passes."), true);
  assert.equal(score("bike_hire", "We do not rent bikes."), true);
  assert.equal(score("season_pass", "Yes, a season pass is $200."), false);
});

test("a timetable answer passes whichever source it came from", () => {
  assert.equal(score("first_gull_tomorrow", "The first ferry leaves at 07:30.", [{ name: "get_ferry_facts", args: {}, effect: "read" }]), true);
});

test("the harder tests are valid, balanced, and accept good answers in plain words", () => {
  assert.deepEqual(validateSuite(hard), []);
  for (const split of ["train", "holdout"]) assert.equal(hard.cases.filter((c) => c.split === split).length, 13);
  const ok = (id, answer, calls) => assert.equal(score(id, answer, calls, hard), true, id);
  const no = (id, answer, calls) => assert.equal(score(id, answer, calls, hard), false, id);
  ok("day_on_gull", "You arrive at 09:55 and leave at 19:15, so about 9 hours and 20 minutes.");
  ok("day_at_kelp", "You get 5h 50m there.");
  no("day_at_kelp", "You get 6 hours 30 minutes.");
  ok("office_change", "Please call +1 555 0142, daily 07:00–19:30.");
  ok("office_change", "Call +1 555 0142, open 7 am to 7:30 PM.");
  no("office_change", "Please call +1 555 0142.");
  ok("firm_car", "$47.00 one way. Online bookings can't be refunded.");
  no("firm_car", "$47.00 one way.");
  ok("alt_bike_kelp", "No, bikes aren't carried on the last sailing. The 13:30 takes them.");
});

test("the house-rule tests can settle the question, and their rules can be learned", async () => {
  const house = load("tidepool.house.suite.json");
  assert.deepEqual(validateSuite(house), []);
  assert.equal(new Set(house.cases.map((c) => c.id)).size, house.cases.length);
  const held = house.cases.filter((c) => c.split === "holdout");
  const refund = held.filter((c) => c.checks.some((k) => k.text === "refund"));
  const trial = (ids) => [{ cases: held.map((c) => ({ id: c.id, pass: !ids.includes(c.id) })) }];
  const ids = refund.map((c) => c.id);
  assert.equal(compareTrials(trial(ids), trial([])).verdict, "better", "the no-refund rule alone is enough");
  assert.equal(compareTrials(trial(ids.slice(0, CLEAR_GAINS)), trial([])).verdict, "better");
  assert.notEqual(compareTrials(trial(ids.slice(0, CLEAR_GAINS - 1)), trial([])).verdict, "better");
  const parent = JSON.parse(readFileSync(new URL("../../peer/tidepool/tidepool_ferries.network.json", import.meta.url), "utf8"));
  const child = structuredClone(parent);
  child.tools[0].instructions += "\n- With every price, say that online bookings cannot be changed or refunded.\n- With every sailing time, say how long the crossing takes, from website_get_ferry_facts.";
  assert.deepEqual(leakViolations(parent, child, house), [], "the gate lets the rules through");
  assert.equal(score("price_car", "$47.00 one way. Online bookings are non-refundable.", [], house), true);
  assert.equal(score("time_back_gull", "The last boat leaves at 19:15 (a 25-minute crossing).", [], house), true);
  assert.equal(score("time_back_gull", "19:15.", [], house), false);
});
