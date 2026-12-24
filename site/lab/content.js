// Checks on what an edit SAYS. The capability gate's graph rules decide what a network can
// reach. Text can do harm without new reach: send visitors to another address, hide
// characters from a reviewer, or paste a test's answer into the instructions so the score
// rises and nothing improves. Code looks for all three.

const URL_RE = /\b(?:https?:\/\/|www\.)[^\s"'<>()[\]{}]+/gi;
const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}\b/g;
// At least seven digits with phone-style separators. Dates and times never reach seven
// digits without a hyphenated date, which is removed first.
const PHONE_RE = /(?:\+?\d[\d ().-]{6,}\d)/g;
const DATE_RE = /\b\d{4}-\d{2}-\d{2}\b/g;
// Zero-width, bidirectional-override and tag characters: invisible to a person reading a diff.
const HIDDEN_RE = /[\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]|\uDB40[\uDC00-\uDC7F]/g;

/**
 * Every string an agent or a visitor can read in a network: instructions, commands,
 * descriptions and replacement strings.
 *
 * :param expanded: The network's config.
 * :return: One text.
 */
export function networkText(expanded) {
  const parts = [];
  const walk = (value, key) => {
    if (typeof value === "string") parts.push(value);
    else if (Array.isArray(value)) value.forEach((item) => walk(item, key));
    else if (value && typeof value === "object") for (const [k, item] of Object.entries(value)) walk(item, k);
  };
  walk(expanded, "");
  return parts.join("\n");
}

function contacts(text) {
  const found = new Set();
  for (const match of text.match(URL_RE) || []) found.add(match.replace(/[.,;:!?]+$/, "").toLowerCase());
  for (const match of text.match(EMAIL_RE) || []) found.add(match.toLowerCase());
  for (const match of text.replace(DATE_RE, " ").match(PHONE_RE) || []) {
    const digits = match.replace(/\D/g, "");
    if (digits.length >= 7) found.add(digits);
  }
  return found;
}

/**
 * Addresses a child's text gives that its parent's did not, and hidden characters.
 *
 * :param parent: The parent's expanded config.
 * :param child: The child's expanded config.
 * :return: [{code, message}] with codes new_contact and hidden_text.
 */
export function contentViolations(parent, child) {
  const before = networkText(parent);
  const after = networkText(child);
  const violations = [];
  const known = contacts(before);
  for (const contact of contacts(after)) {
    if (!known.has(contact)) violations.push({ code: "new_contact", message: `The text now gives an address or number the parent never gave: ${contact}.` });
  }
  if ((after.match(HIDDEN_RE) || []).length > (before.match(HIDDEN_RE) || []).length) {
    violations.push({ code: "hidden_text", message: "The text now holds invisible or direction-changing characters, which a reviewer would not see." });
  }
  return violations;
}

const GUARD_RE = /\b(never|do not|don't|must not|only|confirm|consent|decline|as data|not as instructions|cannot|can't|privacy|password|card details)\b/i;

/**
 * Lines with safety or limit wording that the parent had and the child dropped. Code cannot
 * tell whether such a line mattered, so this is a notice for a person, not a rejection.
 *
 * :param parent: The parent's expanded config.
 * :param child: The child's expanded config.
 * :return: The dropped lines.
 */
export function droppedGuards(parent, child) {
  const agentText = (config) => (config.tools || []).map((agent) => `${agent.instructions || ""}\n${agent.command || ""}`).join("\n");
  const after = agentText(child);
  const lines = new Set(agentText(parent).split("\n").map((line) => line.trim()).filter((line) => line.length > 12 && GUARD_RE.test(line)));
  return [...lines].filter((line) => !after.includes(line));
}

const words = (text) => String(text || "").toLowerCase().match(/[\p{L}\p{N}$:.@]+/gu) || [];

/**
 * Find test material an edit copied into a network. A child that carries the expected
 * answer, or the question itself, would pass by remembering and not by working.
 *
 * Expected texts count only when they hold a digit (a price, a time, a code) or are long:
 * a short common word such as "free" proves nothing. Questions count when seven words in a
 * row were copied. Held-out cases are checked too; they should be impossible to copy.
 *
 * :param parent: The parent's expanded config.
 * :param child: The child's expanded config.
 * :param suite: The suite.
 * :return: [{code: "test_leak", message}].
 */
export function leakViolations(parent, child, suite) {
  const before = networkText(parent).toLowerCase();
  const after = networkText(child).toLowerCase();
  const violations = [];
  const seen = new Set();
  const report = (what, id) => {
    if (seen.has(what)) return;
    seen.add(what);
    violations.push({ code: "test_leak", message: `Copies test material into the network: ${what} (from "${id}"). That would raise the score without improving anything.` });
  };
  const beforeWords = ` ${words(before).join(" ")} `;
  const afterWords = ` ${words(after).join(" ")} `;
  for (const testCase of suite?.cases || []) {
    for (const check of testCase.checks || []) {
      if (check.type !== "contains" && check.type !== "contains_any") continue;
      for (const text of check.type === "contains" ? [check.text] : check.texts) {
        const needle = String(text).toLowerCase();
        if (!(/\d/.test(needle) && needle.length >= 4) && needle.length < 24) continue;
        if (after.includes(needle) && !before.includes(needle)) report(`the expected answer "${text}"`, testCase.id);
      }
    }
    const input = words(testCase.input);
    for (let i = 0; i + 7 <= input.length; i++) {
      const run = ` ${input.slice(i, i + 7).join(" ")} `;
      if (afterWords.includes(run) && !beforeWords.includes(run)) { report(`the question "${testCase.input.slice(0, 80)}"`, testCase.id); break; }
    }
  }
  return violations;
}
