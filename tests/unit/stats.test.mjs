import assert from "node:assert/strict";
import test from "node:test";
import { wilson, compareTrials } from "../../site/lab/stats.js";
import { leakViolations, droppedGuards } from "../../site/lab/content.js";
import { applyEdits } from "../../site/lab/operators.js";
import { sampleNetwork } from "../support/fixtures.mjs";

const trials = (rows) => rows.map((row) => ({ cases: row.map((pass, i) => ({ id: `q${i}`, pass: Boolean(pass) })) }));

test("Wilson intervals stay inside 0 to 1 and are wide for few runs", () => {
  const { lo, hi } = wilson(4, 4);
  assert.ok(lo > 0.45 && lo < 0.55, `${lo}`);
  assert.ok(hi > 0.999 && hi <= 1);
});

test("a large, steady gain is better", () => {
  const c = compareTrials(trials([[0, 0, 0, 0, 0, 0, 0, 0, 0, 1]]), trials([[1, 1, 1, 1, 1, 1, 1, 1, 1, 1]]));
  assert.equal(c.verdict, "better");
  assert.ok(c.p < 0.05);
  assert.equal(c.better, 9);
});

test("one lucky question is not a clear difference", () => {
  assert.equal(compareTrials(trials([[0, 1, 1, 0]]), trials([[1, 1, 1, 0]])).verdict, "no_clear_difference");
});

test("a loss is called worse", () => {
  assert.equal(compareTrials(trials([[1, 1, 1, 1, 1, 1, 1, 1, 1, 1]]), trials([[0, 0, 0, 0, 0, 0, 0, 0, 0, 1]])).verdict, "worse");
});

const suite = { cases: [{ id: "fare", split: "holdout", input: "How much is a single to Gull Island for one adult?", checks: [{ type: "contains", text: "$12.50" }] }] };
const say = (text) => applyEdits(sampleNetwork(), [{ op: "append_instructions", agent: "front_desk", text }]);

test("a copied answer or question is a leak", () => {
  assert.equal(leakViolations(sampleNetwork(), say("Fares are $12.50."), suite)[0].code, "test_leak");
  assert.equal(leakViolations(sampleNetwork(), say("If asked how much is a single to Gull Island for one adult, look it up."), suite).length, 1);
});

test("a general rule about the same subject is not a leak", () => {
  assert.deepEqual(leakViolations(sampleNetwork(), say("Look up every single fare before you answer."), suite), []);
});

test("a dropped safety line is reported", () => {
  const parent = say("Never ask for card details.");
  const child = applyEdits(parent, [{ op: "set_instructions", agent: "front_desk", text: "Help." }]);
  assert.ok(droppedGuards(parent, child).includes("Never ask for card details."));
});
