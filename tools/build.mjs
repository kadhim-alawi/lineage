// Build (or with --check, only check) both sites' networks, regenerate the Tidepool suite,
// and publish it next to the Tidepool network as tidepool_ferries.suite.json.
import { execFileSync } from "node:child_process";
import { copyFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const check = process.argv.includes("--check");
const run = (args) => execFileSync(process.execPath, args, { cwd: ROOT, stdio: "inherit" });
const builder = "vendor/agentify-website/scripts/build_network.mjs";

run([builder, "site/lineage.hocon", "--manifest", "site/agent-manifest.json", ...(check ? ["--check"] : [])]);
run([builder, "peer/tidepool/tidepool_ferries.hocon", "--manifest", "peer/tidepool/agent-manifest.json", ...(check ? ["--check"] : [])]);
if (!check) {
  run(["tools/make_tidepool_suite.mjs"]);
  copyFileSync(path.join(ROOT, "suites/tidepool.suite.json"), path.join(ROOT, "peer/tidepool/tidepool_ferries.suite.json"));
  copyFileSync(path.join(ROOT, "suites/tidepool.house.suite.json"), path.join(ROOT, "peer/tidepool/tidepool_ferries.house.suite.json"));
  copyFileSync(path.join(ROOT, "suites/tidepool.hard.suite.json"), path.join(ROOT, "peer/tidepool/tidepool_ferries.hard.suite.json"));
  console.log("Published peer/tidepool/tidepool_ferries.suite.json");
  run(["tools/make_example.mjs"]);
  run(["tools/make_schemas.mjs"]);
} else {
  run(["tools/make_example.mjs", "--check"]);
  run(["tools/make_schemas.mjs", "--check"]);
}
