// Serve Lineage and the Tidepool Ferries demo on two origins, as they would be deployed:
//   Lineage           http://localhost:8080/
//   Tidepool Ferries  http://127.0.0.1:8081/
// Different ports make different origins, so the lab's consent, CORS and cross-origin
// loading are exercised for real. JSON files get Access-Control-Allow-Origin: * (the
// public agent files); runtime/sandbox-worker.js gets its Content-Security-Policy.
//
// Usage: node tools/serve.mjs [--mock-router]   (adds the mock router on :8090)

import http from "node:http";
import path from "node:path";
import { readFile, stat } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WORKER_CSP = "default-src 'none'; script-src blob:; connect-src 'none'; worker-src 'none'";
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8", ".json": "application/json; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png", ".woff2": "font/woff2", ".txt": "text/plain; charset=utf-8" };

export function serveFolder(folder, { port, host = "127.0.0.1" }) {
  const root = path.resolve(ROOT, folder);
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, "http://x");
      let file = path.resolve(root, `.${decodeURIComponent(url.pathname)}`);
      if (file !== root && !file.startsWith(root + path.sep)) throw Object.assign(new Error("outside"), { status: 403 });
      if ((await stat(file).catch(() => null))?.isDirectory()) file = path.join(file, "index.html");
      const body = await readFile(file);
      const ext = path.extname(file);
      const headers = { "Content-Type": TYPES[ext] || "application/octet-stream", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
      if (ext === ".json") headers["Access-Control-Allow-Origin"] = "*";
      if (file.endsWith(`${path.sep}runtime${path.sep}sandbox-worker.js`)) headers["Content-Security-Policy"] = WORKER_CSP;
      res.writeHead(200, headers);
      res.end(req.method === "HEAD" ? undefined : body);
    } catch (error) {
      const status = error.status || (error.code === "ENOENT" ? 404 : 500);
      res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8", ...(req.url.endsWith(".json") ? { "Access-Control-Allow-Origin": "*" } : {}) });
      res.end(status === 404 ? "Not found" : "Error");
    }
  });
  return new Promise((resolve) => server.listen(port, host, () => resolve(server)));
}

export async function serveAll({ lineagePort = 8080, tidepoolPort = 8081, mockRouterPort = null } = {}) {
  const servers = [await serveFolder("site", { port: lineagePort }), await serveFolder("peer/tidepool", { port: tidepoolPort })];
  if (mockRouterPort) {
    const { startMockRouter } = await import("./mock_router.mjs");
    servers.push(await startMockRouter({ port: mockRouterPort }));
  }
  return servers;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const mock = process.argv.includes("--mock-router");
  await serveAll({ mockRouterPort: mock ? 8090 : null });
  console.log("Lineage:          http://localhost:8080/");
  console.log("Tidepool Ferries: http://127.0.0.1:8081/");
  if (mock) console.log("Mock router (not a model): http://127.0.0.1:8090/v1");
}
