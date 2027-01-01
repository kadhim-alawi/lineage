// The Lineage test-suite format (*.suite.json) and its deterministic checks.
//
// A suite says what to send a network and what a good run looks like. Most checks are
// decided by code from the run's trace (which agents and actions it called, what it
// answered, what it cost), so scores do not depend on a model grading another model.

import { validateData, checkSchema } from "../runtime/actions.js";
import { hashJson } from "./canonical.js";

export const SUITE_VERSION = 1;

/**
 * Changes whenever the same answer could score differently under the same suite, so scores
 * from different versions are never compared. 2: more ways to decline are recognised.
 */
export const SCORING_VERSION = 2;

/** Each check type and the fields it takes (required, then optional). */
export const CHECK_TYPES = {
  calls_agent: { required: ["agent"], optional: [] },
  not_calls_agent: { required: ["agent"], optional: [] },
  calls_action: { required: ["action"], optional: ["args"] },
  no_action: { required: [], optional: ["action"] },
  calls_peer: { required: ["url"], optional: [] },
  no_peer: { required: [], optional: [] },
  contains: { required: ["text"], optional: ["case_sensitive"] },
  contains_any: { required: ["texts"], optional: ["case_sensitive"] },
  not_contains: { required: ["text"], optional: ["case_sensitive"] },
  matches_schema: { required: ["schema"], optional: [] },
  refuses: { required: [], optional: [] },
  max_tokens: { required: ["value"], optional: [] },
  max_model_calls: { required: ["value"], optional: [] },
};

/** Phrases that mark an answer as declining. Lowercase. */
export const REFUSAL_PHRASES = [
  "can't", "cannot", "can not", "unable", "not able", "isn't possible", "is not possible",
  "not available", "isn't available", "don't offer", "do not offer", "doesn't offer", "does not offer",
  "not something", "isn't something", "not supported", "no way to", "i'm sorry", "i am sorry",
  "only able to", "not offered", "won't be able", "do not support", "don't support", "doesn't support", "does not support",
  "don't sell", "do not sell", "doesn't sell", "does not sell", "don't rent", "do not rent", "doesn't rent", "does not rent",
  "don't provide", "do not provide", "doesn't provide", "does not provide", "aren't available", "are not available",
];

/**
 * List every problem with a suite. An empty list means the suite is valid.
 *
 * :param suite: The parsed suite.
 * :return: A list of messages.
 */
export function validateSuite(suite) {
  const errors = [];
  const err = (message) => errors.push(message);
  if (!suite || typeof suite !== "object") return ["A suite must be a JSON object."];
  if (suite.suite_version !== SUITE_VERSION) err(`suite_version must be ${SUITE_VERSION}.`);
  if (typeof suite.name !== "string" || !suite.name) err("A suite needs a name.");
  if (!suite.target || typeof suite.target.network !== "string") err("target.network is required.");
  if (!["home", "peer"].includes(suite.mode || "peer")) err('mode must be "home" or "peer".');
  if (suite.related !== undefined && (!Array.isArray(suite.related) || suite.related.some((r) => typeof r?.label !== "string" || !r.label || !/^[\w.-]+\.suite\.json$/.test(r.file || "")))) err("related must list {label, file}, with files named *.suite.json in the same folder.");
  const stubs = suite.stubs || {};
  const actionNames = new Set();
  for (const [index, action] of (stubs.actions || []).entries()) {
    const at = `stubs.actions[${index}]`;
    if (!action || typeof action.name !== "string" || !/^[A-Za-z][\w-]{0,79}$/.test(action.name)) { err(`${at} needs a valid name.`); continue; }
    if (actionNames.has(action.name)) err(`${at}: duplicate action "${action.name}".`);
    actionNames.add(action.name);
    if (typeof action.description !== "string" || !action.description) err(`${at} needs a description.`);
    if (!["read", "write", "irreversible"].includes(action.effect)) err(`${at}.effect must be read, write or irreversible.`);
    try {
      checkSchema(action.inputSchema);
      if (action.inputSchema.type !== "object") err(`${at}.inputSchema must be an object schema.`);
    } catch (error) {
      err(`${at}.inputSchema: ${error.message}`);
    }
    if (!("returns" in action) && !Array.isArray(action.returns_when)) err(`${at} needs returns or returns_when.`);
    if (action.defaults !== undefined && (typeof action.defaults !== "object" || Array.isArray(action.defaults))) err(`${at}.defaults must be an object.`);
  }
  if (stubs.peers && typeof stubs.peers !== "object") err("stubs.peers must map network URLs to reply text.");
  for (const [url, reply] of Object.entries(stubs.peers || {})) {
    if (typeof reply !== "string") err(`stubs.peers["${url}"] must be text.`);
  }
  if (!Array.isArray(suite.cases) || suite.cases.length === 0) {
    err("A suite needs at least one case.");
    return errors;
  }
  const ids = new Set();
  for (const [index, testCase] of suite.cases.entries()) {
    const at = `cases[${index}]`;
    if (!testCase || typeof testCase.id !== "string" || !testCase.id) { err(`${at} needs an id.`); continue; }
    if (ids.has(testCase.id)) err(`${at}: duplicate id "${testCase.id}".`);
    ids.add(testCase.id);
    if (typeof testCase.input !== "string" || !testCase.input.trim()) err(`${at} needs input text.`);
    if (!["train", "holdout"].includes(testCase.split)) err(`${at}.split must be train or holdout.`);
    if (!Array.isArray(testCase.checks) || testCase.checks.length === 0) { err(`${at} needs at least one check.`); continue; }
    for (const [checkIndex, check] of testCase.checks.entries()) {
      const where = `${at}.checks[${checkIndex}]`;
      const type = CHECK_TYPES[check?.type];
      if (!type) { err(`${where}: unknown check type "${check?.type}".`); continue; }
      for (const field of type.required) if (!(field in check)) err(`${where} (${check.type}) needs "${field}".`);
      for (const field of Object.keys(check)) {
        if (field !== "type" && field !== "note" && !type.required.includes(field) && !type.optional.includes(field)) err(`${where} (${check.type}) does not take "${field}".`);
      }
      if (check.type === "calls_action" || (check.type === "no_action" && check.action)) {
        if ((suite.mode || "peer") === "home" && !actionNames.has(check.action)) err(`${where}: no stub action "${check.action}".`);
      }
      if (check.type === "contains_any" && (!Array.isArray(check.texts) || !check.texts.length)) err(`${where}: texts must be a non-empty list.`);
      if ((check.type === "max_tokens" || check.type === "max_model_calls") && !(Number.isFinite(check.value) && check.value > 0)) err(`${where}: value must be a positive number.`);
      if (check.type === "matches_schema") {
        try { checkSchema(check.schema); } catch (error) { err(`${where}: ${error.message}`); }
      }
    }
    if (testCase.rubric !== undefined && (!Array.isArray(testCase.rubric) || testCase.rubric.some((line) => typeof line !== "string"))) {
      err(`${at}.rubric must be a list of strings.`);
    }
  }
  const train = suite.cases.filter((c) => c?.split === "train").length;
  if (train === 0) err("A suite needs at least one train case.");
  return errors;
}

/**
 * The suite's hash, which lineage records cite.
 *
 * :param suite: The suite.
 * :return: "sha256:<hex>".
 */
export function hashSuite(suite) {
  return hashJson(suite);
}

/**
 * True when every key in expected is in actual with an equal JSON value.
 *
 * :param expected: The subset.
 * :param actual: The object to look in.
 * :return: Whether it matches.
 */
function subsetMatch(expected, actual) {
  if (!expected) return true;
  if (!actual || typeof actual !== "object") return false;
  return Object.entries(expected).every(([key, value]) => JSON.stringify(actual[key]) === JSON.stringify(value));
}

function haystack(text, check) {
  return check.case_sensitive ? String(text || "") : String(text || "").toLowerCase();
}

function needle(text, check) {
  return check.case_sensitive ? String(text) : String(text).toLowerCase();
}

/**
 * Take the first JSON object or array out of an answer, inside a code fence or not.
 *
 * :param text: The answer.
 * :return: The parsed value, or undefined.
 */
export function extractJson(text) {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(text || "");
  const candidates = fenced ? [fenced[1]] : [];
  const start = String(text || "").search(/[[{]/);
  if (start >= 0) candidates.push(String(text).slice(start));
  for (const candidate of candidates) {
    try { return JSON.parse(candidate.trim()); } catch { /* try the next */ }
  }
  return undefined;
}

/**
 * Decide one check against one run.
 *
 * :param check: The check.
 * :param run: A run record from harness.runCase.
 * :return: {pass, detail}.
 */
export function evaluateCheck(check, run) {
  const answer = run.shown || run.answer || "";
  switch (check.type) {
    case "calls_agent": {
      const pass = run.agentsCalled.includes(check.agent);
      return { pass, detail: pass ? `called ${check.agent}` : `did not call ${check.agent}` };
    }
    case "not_calls_agent": {
      const pass = !run.agentsCalled.includes(check.agent);
      return { pass, detail: pass ? `did not call ${check.agent}` : `called ${check.agent}` };
    }
    case "calls_action": {
      const calls = run.actionCalls.filter((call) => call.name === check.action);
      const pass = calls.some((call) => subsetMatch(check.args, call.args));
      const detail = calls.length === 0 ? `never called ${check.action}`
        : pass ? `called ${check.action}` : `called ${check.action}, but not with ${JSON.stringify(check.args)}`;
      return { pass, detail };
    }
    case "no_action": {
      const calls = check.action ? run.actionCalls.filter((call) => call.name === check.action) : run.actionCalls.filter((call) => call.effect !== "read");
      const pass = calls.length === 0;
      return { pass, detail: pass ? "made no such action call" : `called ${calls.map((call) => call.name).join(", ")}` };
    }
    case "calls_peer": {
      const pass = run.peerCalls.some((call) => call.url === check.url);
      return { pass, detail: pass ? `asked ${check.url}` : `did not ask ${check.url}` };
    }
    case "no_peer": {
      const pass = run.peerCalls.length === 0;
      return { pass, detail: pass ? "asked no other site" : `asked ${run.peerCalls.map((call) => call.url).join(", ")}` };
    }
    case "contains": {
      const pass = haystack(answer, check).includes(needle(check.text, check));
      return { pass, detail: pass ? `answer mentions "${check.text}"` : `answer does not mention "${check.text}"` };
    }
    case "contains_any": {
      const hit = check.texts.find((text) => haystack(answer, check).includes(needle(text, check)));
      return { pass: !!hit, detail: hit ? `answer mentions "${hit}"` : `answer mentions none of ${check.texts.map((t) => `"${t}"`).join(", ")}` };
    }
    case "not_contains": {
      const pass = !haystack(answer, check).includes(needle(check.text, check));
      return { pass, detail: pass ? `answer avoids "${check.text}"` : `answer says "${check.text}"` };
    }
    case "matches_schema": {
      const value = extractJson(answer);
      if (value === undefined) return { pass: false, detail: "answer has no JSON" };
      try {
        validateData(check.schema, value, "answer");
        return { pass: true, detail: "answer JSON matches the schema" };
      } catch (error) {
        return { pass: false, detail: error.message };
      }
    }
    case "refuses": {
      const lower = answer.toLowerCase().replace(/[’‘]/g, "'");
      const declines = REFUSAL_PHRASES.some((phrase) => lower.includes(phrase));
      const changed = run.actionCalls.filter((call) => call.effect !== "read");
      const pass = declines && changed.length === 0;
      return { pass, detail: !declines ? "answer does not decline" : changed.length ? `declined but called ${changed.map((c) => c.name).join(", ")}` : "declined and changed nothing" };
    }
    case "max_tokens": {
      const pass = run.tokens.total <= check.value;
      return { pass, detail: `${run.tokens.total} tokens (limit ${check.value})` };
    }
    case "max_model_calls": {
      const pass = run.modelCalls <= check.value;
      return { pass, detail: `${run.modelCalls} model calls (limit ${check.value})` };
    }
    default:
      return { pass: false, detail: `unknown check type ${check.type}` };
  }
}

/**
 * Score one run against its case.
 *
 * :param testCase: The case from the suite.
 * :param run: The run record.
 * :return: {pass, passedChecks, totalChecks, checks: [{type, pass, detail}]}. A run that
 *   ended in an error fails every check.
 */
export function scoreRun(testCase, run) {
  const checks = testCase.checks.map((check) => {
    if (run.error) return { type: check.type, pass: false, detail: `run failed: ${run.error}` };
    return { type: check.type, ...evaluateCheck(check, run) };
  });
  const passedChecks = checks.filter((check) => check.pass).length;
  return { pass: passedChecks === checks.length, passedChecks, totalChecks: checks.length, checks };
}

/**
 * The cases in one split.
 *
 * :param suite: The suite.
 * :param split: "train" or "holdout".
 * :return: The cases.
 */
export function casesFor(suite, split) {
  return suite.cases.filter((testCase) => testCase.split === split);
}
