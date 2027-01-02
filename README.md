# Lineage

Agent networks on the open web are plain files, so anyone can run one on their own model. But a network tuned for one model often does badly on another. Lineage loads any published network by URL, tests it on the visitor's own model (BYOK), and evolves descendants that score better there. A descendant can reach nothing its parent couldn't, and it comes with a record anyone can check.

**Try it without a key:** https://kadhim-alawi.github.io/lineage/ and select **Watch a practice run**. A small rule-based simulation answers in place of an AI model, so its scores only show how Lineage works. Everything it produces says so.

## What it does

- **Loads by URL, with consent.** Lineage names the site and the request before it sends anything. It then reads the public manifest, requires an exact network name, and validates the network. Anything malformed is refused.
- **Tests with code, not a judge.** A suite (`<network>.suite.json`) lists questions and checks: which agents and actions were called and with what, what the visitor would read, whether the answer declines, and what it cost. A site can publish one next to its network. Otherwise Lineage's examiner agent drafts one, and you can edit it on the page.
- **Runs nothing real.** Each test goes through the reference runtime's own agent loop, with stand-ins for every site action, partner site and MCP server. Only the model router gets requests.
- **Evolves under a gate.** Lineage's critic, mutator and pruner agents propose small text edits, and NSGA-II keeps the best trade-offs of score against tokens. Before a child runs, code compares it with the *published* network and rejects:
  - a new agent, partner site, MCP server, coded tool, website action, link or private-data rule
  - a new web address, email or phone number, or hidden characters, in any text
  - a changed front agent, interface, model or step limit
  - a test question or its expected answer copied into the instructions
- **Reports honestly.** Held-out questions are never shown to the proposing agents and never used to choose survivors. Results carry 95% intervals and a paired significance test, and are worded to match: better, probably better, no clear difference, or worse. A provider failure stops the run and is never scored as a failed test.
- **Compares models.** The same tests run on up to six models at the visitor's provider, and the page lists the questions that split them. After an evolution, both networks take the held-out tests on each model, which shows whether a gain carries over to models it was not bred on.
- **Shows answers, not only scores.** Results lead with a held-out question the descendant fixed and, if there is one, a question it broke. **Ask both** puts any question to both networks side by side.
- **Closes the loop.** A publisher can declare the tested model in its manifest (`lineage declare`). Lineage reads that claim when it loads a network, shows it as the publisher's claim, and says when it names another version.
- **Has a hard budget.** Parallel calls reserve tokens before they are sent, and the held-out tests' share is kept back. **Stop** cancels requests in flight.
- **Can be checked.** The Verify page, or `lineage verify`, rebuilds the descendant from the parent edit by edit, recomputes every hash, runs the gate and leak check again, and can compare the parent with the live site. Scores are a claim until re-run, so Verify can run both networks again on *your* model.

## Results

| Date | Model | Suite | Training | Held out | Verdict |
| --- | --- | --- | --- | --- | --- |
| 2027-01-01 | claude-sonnet-4-6 | v2 | 83% to 92% | 79% to 88% | No clear difference (p = 1) |

[This run](results/2027-01-01-suite-v2.bundle.json) used the Quick setting. The winning edit tells the front agent to look departures up with `find_sailings`. One training question and one held-out question, both "last ferry back" questions, went from failing to passing in both runs, and nothing got worse. Each answer cost about 16% more tokens on the held-out questions.

Even that one change may not be a gain. Suite v2 demanded the `find_sailings` call for plain timetable questions, although `get_ferry_facts` holds the same timetable, so the published network may have been giving right answers that were marked wrong. The bundle did not hold the answers, so this cannot be settled. The scores above are left as they were measured and are not comparable with later suites.

What changed since:

- The basic suite (v4) judges the answer and not the route to it, unless the answer depends on places left. It also no longer fails "09:30, since the 07:30 doesn't run on Sundays" or "we don't sell season passes".
- Bundles hold every answer, so the tests can be judged as well as the network.
- A second suite, **Tidepool Ferries hard**, has questions that need several facts at once, and three service standards: offer the nearest sailing that works, give the office's number with its hours, and state the no-refund rule with every price. The published instructions deliberately do not state these standards. A gain there shows that Lineage can learn an owner's expectations from examples and carry them to new questions, not that the original gave wrong facts.
- On that suite's 13 training questions, a real Claude Haiku 5.5 run passed 10. It already met the first two standards unprompted and failed only the three price questions, which check the no-refund rule. Three questions of that kind cannot settle anything: with none worse, a clear verdict needs at least 6 held-out questions to improve.
- So a third suite, **Tidepool Ferries house rules**, was written after seeing that result. It has 11 held-out questions on two things the owner wants said (the no-refund rule with every price, the crossing time with every sailing time) and 5 ordinary ones to catch harm. Because it targets a known gap, the published network's score on it says nothing about its general quality. It tests one claim: that Lineage can learn an owner's house rules from examples and apply them to new questions.

## Command line

The same code runs in Node 22 or later with no dependencies, so a site can refuse a bad change in its own CI.

```bash
node kit/lineage.mjs lint my_site.network.json
```

```bash
node kit/lineage.mjs gate published.network.json changed.network.json --suite my_site.suite.json
```

```bash
node kit/lineage.mjs verify my_site.bundle.json
```

```bash
node kit/lineage.mjs declare agent-manifest.json my_site.bundle.json
```

`declare` writes `x-tested-models` into your manifest. It refuses a bundle that does not verify, a practice run, and a network file that is not the version tested.

```bash
node kit/lineage.mjs test my_site.network.json my_site.suite.json --model MODEL --base-url https://router.example/v1 --min-pass 0.9
```

```bash
node kit/lineage.mjs evolve my_site.network.json my_site.suite.json --model MODEL --base-url https://router.example/v1 --out lineage-out
```

Put the key in the environment variable `LINEAGE_API_KEY`. Exit codes: 0 passed, 1 a check failed, 2 could not run. `--json` gives machine-readable output, and `--practice` uses the simulation with the Tidepool demo.

## Formats

JSON Schemas: [suite](site/schemas/suite.schema.json) and [lineage record](site/schemas/lineage.schema.json). Hashes are SHA-256 over canonical JSON (keys sorted, no whitespace). A bundle is `{bundle_version: 1, record, parent, child, suite}`; [the example](site/examples/tidepool-practice.bundle.json) is a practice run that `npm run check` reproduces byte for byte.

## Layout

| Path | What |
| --- | --- |
| `site/` | The Lineage website: page, `lineage.hocon` (its own agent network), manifest, site actions, bridge actions |
| `site/lab/` | The lab. `gate.js` and `content.js` (what a child may change), `evolve.js`, `harness.js`, `meter.js`, `stats.js`, `record.js`, `practice.js`, and the interface |
| `kit/` | The command line |
| `peer/tidepool/` | Tidepool Ferries, a fictional demo site with a deliberately weak network and a published suite |
| `suites/` | The suite generated from Tidepool's own code (`tools/make_tidepool_suite.mjs`) |
| `vendor/agentify-website/` | The agentify-website skill's scripts and references (see its `VENDORED.md`). `site/runtime/` and `peer/tidepool/runtime/` are its runtime, unchanged |
| `tools/` | Build, local servers, example, schemas, and `mock_router.mjs` (a rule-based stand-in for tests, **not a model**) |

## Run locally

```bash
npm install
```

```bash
npm run build
```

```bash
npm run serve
```

Lineage is at http://localhost:8080/ and Tidepool Ferries at http://127.0.0.1:8081/, on two origins. For real scores, select **Set up model** and add your provider, model and key.

```bash
npm test
```

```bash
npm run e2e
```

The end-to-end tests drive Chromium across the origins: no request before consent, a full practice run, a full run through the mock router, downloads, Verify, a hostile site whose text tries to become markup, small screens, and WCAG 2.2 AA checks with axe. CI also runs the spec repository's own conformance check, page check included, against both sites.

## How it maps to the Worldwide Agentic Web spec (0.3)

| Spec | Lineage |
| --- | --- |
| 2, 3.3 Published manifest and network | `site/agent-manifest.json` and `lineage.network.json` (generated, `npm run check`), with CORS on the public files |
| 3.1 Browser runtime, limits, validation before any model call | The reference runtime, plus the harness's per-case and run-wide limits; invalid networks fail before any model call |
| 3.2 Loading a peer by URL, exact name match | `site/lab/loader.js`: consent per origin before fetch, `credentials: "omit"`, no redirects, exact name, validation |
| 3.2, 5 Consent naming origin and purpose | The lab's consent card. A second origin, such as a HOCON file hosted elsewhere, asks again |
| 4 BYOK | The visitor's key is sent only to their router. It is redacted from records and never put in URLs, prompts or exports. Tests check this |
| 5 Untrusted peer content | Target text reaches Lineage's agents only inside randomly tagged data fences; target tools run as stubs |
| 2.1, 3.2 (open item) Declared tested models | Records carry `tested_model_entry`, a proposed `x-tested-models` manifest entry (model, network and suite hashes, pass rate). `lineage declare` writes it and `publisherClaims` in `loader.js` reads it |
| 7 (open item) Versioning | Records chain parent and child SHA-256 over canonical JSON |

## Status and honest limits

- One run on a real model so far, with no clear difference (see [Results](#results)). Every automated run uses a rule-based simulation, whose scores say nothing about real models.
- The gate limits reach, not tone or truth. A descendant can still say something badly. Read the changes before you publish them; Lineage lists dropped lines that look like safety rules.
- A record proves how a descendant was made. It does not prove its scores: re-run them.
- With few held-out questions, a real gain can look like luck. Aim for eight or more.
- Hosting: `.github/workflows/pages.yml` deploys on push to `main`, putting Lineage at the Pages root and Tidepool at `/tidepool/`. All of an account's project Pages sites share one origin, so this demo is same-origin. For the cross-origin demo, host `peer/tidepool/` on its own origin, such as a custom subdomain, and set the repository variable `TIDEPOOL_URL` to its network URL. A Pages site is public even when the repository is private.
- Static hosts cannot send the worker's Content-Security-Policy header, so the page uses a `<meta>` CSP.
- With the reference runtime, `website_*` write actions run without a dialog. Only irreversible ones ask. Lineage marks `measure_baseline`, `start_evolution` and `compare_models` irreversible so they always ask, with a token estimate.

## License

Apache License 2.0. See `LICENSE` and `NOTICE`.
