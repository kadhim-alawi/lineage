#!/usr/bin/env node
// Lineage on the command line, on the same code as the web lab. No dependencies.
//
// The key is read from LINEAGE_API_KEY only, so it never shows up in a process list or a
// shell history, and no output holds it.
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { Lab, PRESETS } from "../site/lab/lab.js";
import { lintNetwork } from "../site/lab/lint.js";
import { casesFor } from "../site/lab/suite.js";
import { checkCapabilities, surfaceSummary, capabilitySurface } from "../site/lab/gate.js";
import { droppedGuards, leakViolations } from "../site/lab/content.js";
import { declareTested, verifyRecord } from "../site/lab/record.js";
import { hashJson } from "../site/lab/canonical.js";
import { parseHocon } from "../site/runtime/hocon.js";
import { LlmClient } from "../site/runtime/llm.js";
import { TraceBus } from "../site/runtime/trace.js";

const HELP = `Lineage: test and evolve agent networks under a gate that adds no powers.

  lint <network.json>                      Structural problems, no model needed
  gate <parent.json> <child.json>          Exit 1 when the child can reach anything new
  verify <bundle.json>                     Check a lineage record against its files
  verify <record> <parent> <child> <suite>
  declare <agent-manifest.json> <bundle.json>
                                           Write the tested model into your manifest
  test <network.json> <suite.json>         Score a network on your model
  evolve <network.json> <suite.json>       Breed a better one

Networks may be files or https:// URLs. The network's name comes from its file name.

Options
  --suite <file>      gate: also check for copied test answers
  --model <id>        Model for test and evolve (or LINEAGE_MODEL)
  --base-url <url>    OpenAI-compatible API (or LINEAGE_BASE_URL)
  --proposer <id>     evolve: another model for Lineage's own agents
  --preset <name>     evolve: ${Object.keys(PRESETS).join(", ")}
  --budget <tokens>   Hard token limit
  --min-pass <0-1>    test: exit 1 below this pass rate
  --out <folder>      evolve: where to write the files (default: lineage-out)
  --practice          Use the built-in simulation (Tidepool Ferries only, no key)
  --json              Machine-readable output

Put your key in the environment variable LINEAGE_API_KEY.
Exit codes: 0 passed, 1 a check failed, 2 could not run.`;

class UsageError extends Error {}

const nameOf = (source) => path.basename(source).replace(/\.network\.json$|\.json$/, "");

/** Read JSON from a file or an https URL. */
async function read(source) {
  if (!source) throw new UsageError("A file is missing. Run with --help.");
  let text;
  if (/^https:\/\//.test(source)) {
    const response = await fetch(source, { credentials: "omit" });
    if (!response.ok) throw new UsageError(`${source} answered HTTP ${response.status}.`);
    text = await response.text();
  } else {
    try { text = readFileSync(source, "utf8"); } catch { throw new UsageError(`Cannot read ${source}.`); }
  }
  try { return JSON.parse(text); } catch { throw new UsageError(`${source} is not valid JSON.`); }
}

const readText = (file) => { try { return readFileSync(file, "utf8"); } catch { throw new UsageError(`Cannot read ${file}.`); } };

const pct = (x) => (x === null || x === undefined ? "–" : `${Math.round(x * 100)}%`);

/** A lab with a local network and suite in it, as if loaded from its site. */
async function openLab(networkFile, suiteFile, opts) {
  const config = await read(networkFile);
  const suite = await read(suiteFile);
  const name = suite.target?.network || nameOf(networkFile);
  const model = opts.model || process.env.LINEAGE_MODEL;
  const baseUrl = opts["base-url"] || process.env.LINEAGE_BASE_URL;
  const key = process.env.LINEAGE_API_KEY || "";
  if (!opts.practice && (!model || !baseUrl)) throw new UsageError("Name a model and an API: --model and --base-url, with the key in LINEAGE_API_KEY.");
  const lab = new Lab({
    lineageConfig: JSON.parse(readFileSync(new URL("../site/lineage.network.json", import.meta.url), "utf8")),
    practiceDelayMs: 0,
    modelSource: () => (model && baseUrl ? { ready: true, client: new LlmClient({ baseUrl, apiKey: key, trace: new TraceBus() }), modelName: model, routerHost: new URL(baseUrl).host, secrets: key ? [key] : [] } : { ready: false, reason: "No model is set." }),
  });
  const url = /^https:/.test(networkFile) ? networkFile.replace(/\.network\.json$/, "") : null;
  lab.update({ phase: "loaded", target: { url, base: url ? url.replace(/\/[^/]*$/, "") : "https://local.invalid", origin: "local", name, config, hash: await hashJson(config), entry: null, surface: surfaceSummary(capabilitySurface(config, name)) } });
  const set = lab.setSuite(suite, `from ${suiteFile}`);
  if (!set.ok) throw new UsageError(`The suite cannot be used:\n  ${set.errors.join("\n  ")}`);
  if (opts.preset) {
    if (!PRESETS[opts.preset]) throw new UsageError(`Unknown preset "${opts.preset}".`);
    lab.setPreset(opts.preset);
  }
  lab.configure({ proposerModel: opts.proposer || "", budgetTokens: opts.budget ? Number(opts.budget) : null });
  let stage = "";
  lab.addEventListener("progress", () => {
    const next = lab.state.progress?.stage;
    if (next && next !== stage) { stage = next; process.stderr.write(`${stage}…\n`); }
  });
  process.once("SIGINT", () => { process.stderr.write("Stopping…\n"); lab.stop(); });
  return lab;
}

const COMMANDS = {
  async lint([file]) {
    const result = lintNetwork(await read(file), nameOf(file));
    return { ok: result.ok, data: result, lines: [...result.errors.map((e) => `error    ${e}`), ...result.warnings.map((w) => `warning  ${w}`), result.ok ? "No errors." : "Errors found."] };
  },

  async gate([parentFile, childFile], opts) {
    const [parent, child] = [await read(parentFile), await read(childFile)];
    const gate = checkCapabilities(parent, child, nameOf(parentFile));
    const suite = opts.suite ? await read(opts.suite) : null;
    const violations = [...gate.violations, ...(suite ? leakViolations(parent, child, suite) : [])];
    const dropped = droppedGuards(parent, child);
    return {
      ok: !violations.length,
      data: { ok: !violations.length, violations, dropped_safety_lines: dropped },
      lines: [...violations.map((v) => `rejected  ${v.message}`), ...dropped.map((l) => `notice    A line that looks like a safety rule is gone: ${l}`), violations.length ? "The child can do something its parent couldn't." : "Passed: no new powers."],
    };
  },

  async verify(files) {
    const first = await read(files[0]);
    const documents = first.bundle_version ? first : { record: first, parent: files[1] && await read(files[1]), child: files[2] && await read(files[2]), suite: files[3] && await read(files[3]) };
    if (!documents.record) throw new UsageError("That file is not a lineage record or bundle.");
    const result = await verifyRecord(documents.record, documents);
    return { ok: result.ok, data: result, lines: [...result.checks.map((c) => `${{ pass: "pass", fail: "FAIL", skip: "skip" }[c.status]}  ${c.label}${c.status !== "pass" && c.detail ? `\n      ${c.detail}` : ""}`), result.ok ? (result.complete ? "Every check passed." : "No check failed, but some could not run.") : "The record does not hold up.", ...(documents.record.simulated ? ["This is a practice run. Its scores come from a simulation."] : [])] };
  },

  async declare([manifestFile, bundleFile]) {
    const manifest = await read(manifestFile);
    const bundle = await read(bundleFile);
    if (!bundle.bundle_version || !bundle.record) throw new UsageError("The second file must be a Lineage bundle.");
    if (/^https:/.test(manifestFile)) throw new UsageError("The manifest must be a local file, since this writes to it.");
    const checked = await verifyRecord(bundle.record, bundle);
    if (!checked.ok || !checked.complete) return { ok: false, data: checked, lines: ["Nothing was written. The bundle does not check out:", ...checked.checks.filter((c) => c.status !== "pass").map((c) => `  ${c.label}`)] };
    let next;
    try { next = declareTested(manifest, bundle.record); } catch (error) { throw new UsageError(error.message); }
    // A claim names one exact version, so the site must already publish that version.
    const entry = next.networks.find((n) => n.name === bundle.record.child.network);
    const source = /^https:/.test(entry.hocon) ? entry.hocon : path.resolve(path.dirname(manifestFile), entry.hocon);
    const published = await hashJson(parseHocon(/^https:/.test(source) ? await (await fetch(source, { credentials: "omit" })).text() : readText(source)));
    if (published !== bundle.record.child.sha256) return { ok: false, data: { ok: false, published, tested: bundle.record.child.sha256 }, lines: [`Nothing was written. ${entry.hocon} is not the version this bundle tested. Put the bundle's network there first.`] };
    writeFileSync(manifestFile, `${JSON.stringify(next, null, 2)}\n`);
    const claim = bundle.record.tested_model_entry;
    return { ok: true, data: { ok: true, claim }, lines: [`${manifestFile} now says ${entry.name} was tested on ${claim.model}: ${pct(claim.holdout_pass_rate ?? claim.train_pass_rate)}.`] };
  },

  async test([networkFile, suiteFile], opts) {
    const lab = await openLab(networkFile, suiteFile, opts);
    // Score every case: nothing is being tuned here.
    const suite = structuredClone(lab.state.suite);
    for (const c of suite.cases) c.split = "train";
    lab.setSuite(suite, "all cases");
    await lab.measureBaseline({ practice: opts.practice, budgetTokens: opts.budget ? Number(opts.budget) : null });
    const { baseline } = lab.state;
    const floor = opts["min-pass"] === undefined ? null : Number(opts["min-pass"]);
    const { passRate } = baseline.summary;
    const ok = !baseline.partial && (floor === null || passRate >= floor);
    const cases = baseline.trial.cases.map((c) => ({ id: c.id, pass: c.pass, tokens: c.tokens, failed: c.checks.filter((k) => !k.pass).map((k) => k.detail) }));
    return { ok, data: { ok, simulated: Boolean(opts.practice), model: baseline.model, pass_rate: passRate, complete: !baseline.partial, cases }, lines: [...cases.map((c) => `${c.pass ? "pass" : "FAIL"}  ${c.id}${c.failed.length ? `: ${c.failed.join("; ")}` : ""}`), `${pct(passRate)} passed on ${baseline.model}.${baseline.partial ? " Not every test finished." : ""}`] };
  },

  async evolve([networkFile, suiteFile], opts) {
    const lab = await openLab(networkFile, suiteFile, opts);
    if (!casesFor(lab.state.suite, "holdout").length) process.stderr.write("Warning: no held-out tests, so nothing can show a gain is real.\n");
    await lab.evolve({ practice: opts.practice });
    const folder = opts.out || "lineage-out";
    mkdirSync(folder, { recursive: true });
    const files = (await lab.exportFiles()).map((f) => { const file = path.join(folder, f.name); writeFileSync(file, f.text); return file; });
    const { record } = lab.state;
    const r = record.results;
    return { ok: true, data: { record, files }, lines: [record.child.same_as_parent ? "Nothing beat the published network." : `Training ${pct(r.parent.train.pass_rate)} to ${pct(r.child.train.pass_rate)}. Held out ${pct(r.parent.holdout?.pass_rate)} to ${pct(r.child.holdout?.pass_rate)}: ${(record.holdout_comparison?.verdict || "not measured").replace(/_/g, " ")}.`, ...(record.simulated ? ["This was a practice run. A simulation answered, not an AI model."] : []), ...record.capability_gate.dropped_safety_lines.map((l) => `Notice: a line that looks like a safety rule is gone: ${l}`), ...files.map((f) => `Wrote ${f}`)] };
  },
};

/** Run one command. :return: {code, output}. */
export async function main(argv) {
  try {
    const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: { suite: { type: "string" }, model: { type: "string" }, "base-url": { type: "string" }, proposer: { type: "string" }, preset: { type: "string" }, budget: { type: "string" }, "min-pass": { type: "string" }, out: { type: "string" }, practice: { type: "boolean" }, json: { type: "boolean" }, help: { type: "boolean", short: "h" } } });
    for (const key of ["budget", "min-pass"]) if (values[key] !== undefined && !(Number(values[key]) >= 0)) throw new UsageError(`--${key} needs a number.`);
    const command = Object.hasOwn(COMMANDS, positionals[0] || "") ? COMMANDS[positionals[0]] : null;
    if (values.help || !positionals.length) return { code: values.help ? 0 : 2, output: HELP };
    if (!command) throw new UsageError(`Unknown command "${positionals[0]}". Run with --help.`);
    const { ok, data, lines } = await command(positionals.slice(1), values);
    return { code: ok ? 0 : 1, output: values.json ? JSON.stringify(data, null, 2) : lines.join("\n") };
  } catch (error) {
    return { code: 2, output: `Error: ${error.message}` };
  }
}

if (process.argv[1] && import.meta.url === new URL(`file://${path.resolve(process.argv[1])}`).href) {
  const { code, output } = await main(process.argv.slice(2));
  (code === 2 ? console.error : console.log)(output);
  process.exitCode = code;
}
