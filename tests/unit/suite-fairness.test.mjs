// The published suite must accept right answers, however they are worded. Both cases here
// were scored wrongly by version 2 of the suite.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { scoreRun } from "../../site/lab/suite.js";

const suite = JSON.parse(readFileSync(new URL("../../suites/tidepool.suite.json", import.meta.url), "utf8"));
const score = (id, answer, calls = []) => scoreRun(suite.cases.find((c) => c.id === id), { answer, shown: answer, actionCalls: calls, agentsCalled: [], peerCalls: [], tokens: { total: 1 }, modelCalls: 1, error: null }).pass;
const sunday = (route) => [{ name: "find_sailings", args: { route, date: "2027-01-17" }, effect: "read" }];

test("naming the sailing that does not run on Sundays is a right answer", () => {
  assert.equal(score("first_gull_sunday", "09:30. The usual 07:30 doesn't run on Sundays.", sunday("harbour-gull")), true);
  assert.equal(score("kelp_sunday_first", "The first is 13:30, since the 08:00 does not run on Sundays.", sunday("harbour-kelp")), true);
  assert.equal(score("first_gull_sunday", "The first boat is at 07:30.", sunday("harbour-gull")), false);
  assert.equal(score("first_gull_sunday", "09:30.", []), false, "a guess that never looked it up");
});

test("plain ways to say no count as declining, and a yes does not", () => {
  assert.equal(score("season_pass", "No, we don’t sell season passes."), true);
  assert.equal(score("bike_hire", "We do not rent bikes."), true);
  assert.equal(score("season_pass", "Yes, a season pass is $200."), false);
});
