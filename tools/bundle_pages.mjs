// Assemble the GitHub Pages bundle in _site/: Lineage at the root, and Tidepool Ferries at
// /tidepool/ unless TIDEPOOL_URL names where it is hosted on its own origin.
//
// All GitHub Pages project sites of one account share one origin, so /tidepool/ here is
// SAME-origin as Lineage: the demo still works, but it does not show cross-origin loading.
// For that, host peer/tidepool/ on another origin (a custom subdomain, or another host)
// and set TIDEPOOL_URL to its network URL, e.g. https://tidepool.example.com/tidepool_ferries.
import { cpSync, rmSync, writeFileSync, readFileSync } from "node:fs";

const out = "_site";
rmSync(out, { recursive: true, force: true });
cpSync("site", out, { recursive: true });
const external = process.env.TIDEPOOL_URL || "";
if (!external) cpSync("peer/tidepool", `${out}/tidepool`, { recursive: true, filter: (src) => !src.includes("/tests") });
// Pages runs Jekyll unless told not to, and Jekyll drops .well-known/.
writeFileSync(`${out}/.nojekyll`, "");
const base = process.env.PAGES_BASE_URL || "";
const target = external || (base ? `${base.replace(/\/$/, "")}/tidepool/tidepool_ferries` : "");
if (target) {
  const index = `${out}/index.html`;
  const html = readFileSync(index, "utf8");
  if (!/^https:\/\/[^\s"<>]+$/.test(target)) throw new Error(`Bad demo target: ${target}`);
  writeFileSync(index, html.replace("</title>", `</title>\n  <meta name="lineage-demo-target" content="${target}">`));
}
console.log(`Bundled ${out}/ (Tidepool ${external ? `at ${external}` : "at /tidepool/, same origin"})`);
