# Lineage

Lineage is an open agentic website. It loads any agent network another site publishes, tests it on the visitor's own model (BYOK), and evolves descendants that score better on that model. Each descendant passes a capability gate: it can never do more than its parent could. The winner is exported as a drop-in `.network.json` with a `.lineage.json` record that anyone can verify.

- **Load by URL.** Paste `https://site.example/<network_name>`. Before any request, Lineage shows a consent card naming the origin. It then reads the site's public `agent-manifest.json`, requires an exact network-name match, and validates the network. Anything malformed is rejected (fail closed).
- **Test with code, not a judge.** A suite (`<network>.suite.json`) lists inputs and checks: which agents and actions were called (and with what arguments), whether the answer contains or avoids a text, whether it declines, whether it matches a schema, and token and call caps. The checks are decided from the run's trace. A site can publish a suite next to its network; otherwise Lineage's examiner agent drafts one.
- **Run nothing real.** Each case runs through the reference runtime's own agent loop with stubs for every site action, peer network and MCP server. Only the model router sees requests. A run-wide token budget is a hard stop.
- **Evolve under a gate.** Lineage's critic, mutator and pruner agents (its own published network) propose small edits to instructions and descriptions. NSGA-II keeps the Pareto front of pass rate against tokens. Before any child runs, `site/lab/gate.js` compares the child's expanded config with the parent's and rejects new agents, edges, origins, MCP servers, coded tools, private-data rules or links, as well as any change to the front agent's interface.
- **Report honestly.** Held-out cases are never shown to the proposer agents and never used to choose survivors. They score the parent and the champion once, at the end. The champion must have been re-measured over repeated trials.
- **Export with a record.** The record holds the parent URL and the SHA-256 of both networks, the suite hash, every operator with its rationale, the gate result, train and held-out results, the model and the router host. It never holds the key. `verifyRecord` recomputes the hashes.

## Layout

| Path | What |
| --- | --- |
| `site/` | The Lineage website: page, lab UI, `lineage.hocon` (its own agent network), manifest, site actions, bridge actions |
| `site/lab/` | Loader, capability gate, edit operators, suites, harness, budget meter, NSGA-II, evolution, records, lint, proposer agents, UI |
| `peer/tidepool/` | Tidepool Ferries, a fictional demo site on a second origin, whose deliberately weak network is the demo target. It publishes `tidepool_ferries.suite.json` |
| `suites/` | Suites generated from site code (`tools/make_tidepool_suite.mjs`) |
| `vendor/agentify-website/` | The agentify-website skill's scripts and references (see `VENDORED.md`). `site/runtime/` and `peer/tidepool/runtime/` are its runtime, unchanged |
| `tools/` | `build.mjs`, `serve.mjs` (both origins), `mock_router.mjs` (a deterministic stand-in for e2e; **not a model**) |

## Run locally

Requires Node 22 or later.

```bash
npm run build
```

```bash
npm run serve -- --mock-router
```

Lineage is served at http://localhost:8080/ and Tidepool Ferries at http://127.0.0.1:8081/. For real scores, open **AI model settings** in the assistant panel and enter your provider, model and key. To try the mock instead, set the router to `http://127.0.0.1:8090/v1`, with any model name and any key. The mock follows fixed rules, so its scores mean nothing about any model.

```bash
npm test
```

```bash
npm run e2e
```

`npm test` runs the unit tests (gate, operators, suites, harness, Pareto, evolution, records, plus the Tidepool site). `npm run e2e` drives Chromium across two origins. It checks that no request reaches Tidepool before consent. It then loads the network, measures, evolves, checks that the gate rejects a child that adds an outside site, exports, and checks that the key is absent from the record.

## How it maps to the Worldwide Agentic Web spec (0.3)

| Spec | Lineage |
| --- | --- |
| 2, 3.3 Published manifest and network | `site/agent-manifest.json` and `lineage.network.json` (generated, `npm run check`), with CORS on the public files |
| 3.1 Browser runtime, limits, validation before any model call | The reference runtime, plus the harness's per-case and run-wide limits; invalid networks fail before any model call |
| 3.2 Loading a peer by URL, exact name match | `site/lab/loader.js`: consent per origin before fetch, `credentials: "omit"`, no redirects, exact name, validation |
| 3.2, 5 Consent naming origin and purpose | The lab's consent card. A second origin, such as a HOCON file hosted elsewhere, asks again |
| 4 BYOK | The visitor's key is sent only to their router. It is redacted from records and never put in URLs, prompts or exports |
| 5 Untrusted peer content | Target text reaches Lineage's agents only inside randomly tagged data fences; target tools run as stubs |
| 2.1, 3.2 (open item) Declared tested models | Records carry `tested_model_entry`, a proposed `x-tested-models` manifest entry (model, suite hash, pass rate) |
| 7 (open item) Versioning | Records chain parent and child SHA-256 over canonical JSON |

## Status and honest limits

- No live model has been run from this repository's CI. The sandbox used to build it could not reach model providers. All automated runs use `RuleModel` or the mock router, which are rule followers, not models.
- Hosting: `.github/workflows/pages.yml` deploys on push to `main`, putting Lineage at the Pages root and Tidepool at `/tidepool/`. All of an account's project Pages sites share one origin, so this demo is same-origin. For the cross-origin demo, host `peer/tidepool/` on its own origin, such as a custom subdomain, and set the repository variable `TIDEPOOL_URL` to its network URL. A Pages site is public even when the repository is private.
- Static hosts cannot send the worker's Content-Security-Policy header, so the page uses a `<meta>` CSP.
- With the reference runtime, `website_*` write actions run without a dialog. Only irreversible ones ask. Lineage marks `measure_baseline` and `start_evolution` irreversible so they always ask, with a token estimate.

## License

Apache License 2.0. See `LICENSE` and `NOTICE`.
