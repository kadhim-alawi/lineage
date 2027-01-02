// Loads a published agent network by its URL, as spec section 3.2 describes:
// the last path component is the network name, the rest is the site base, and the
// base's agent-manifest.json maps the name to its network definition.
//
// Lineage is stricter than the minimum: it asks consent before each origin it contacts,
// sends no credentials, does not follow redirects, and validates the network with the
// reference runtime before anything else can use it.

import { parseHocon } from "../runtime/hocon.js";
import { AgentNetwork, validateNetwork } from "../runtime/kernel.js";
import { hashJson } from "./canonical.js";

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
const MAX_BYTES = 1_000_000;

/**
 * An error the visitor should read as written.
 */
export class LoadError extends Error {
  constructor(message, code) {
    super(message);
    this.name = "LoadError";
    this.code = code;
  }
}

/**
 * Split a network URL into its site base and network name.
 *
 * :param raw: A URL such as https://peer.example/agents/transit.
 * :return: {url, base, origin, name}.
 * :raises LoadError: When the URL is not http(s), uses http off loopback, or names no network.
 */
export function parseNetworkUrl(raw) {
  let url;
  try {
    url = new URL(String(raw || "").trim());
  } catch {
    throw new LoadError("Enter a complete network URL, such as https://peer.example/agents/transit.", "bad_url");
  }
  if (!["http:", "https:"].includes(url.protocol)) {
    throw new LoadError("A network URL must use https (or http on this computer only).", "bad_scheme");
  }
  if (url.protocol === "http:" && !LOOPBACK.has(url.hostname)) {
    throw new LoadError(`${url.host} must be loaded over https. Plain http is allowed only for localhost.`, "insecure");
  }
  if (url.username || url.password) {
    throw new LoadError("A network URL must not contain a user name or password.", "credentials_in_url");
  }
  const parts = url.pathname.split("/").filter(Boolean);
  const name = parts.pop();
  if (!name || url.pathname.endsWith("/")) {
    throw new LoadError("The URL must end with the network's name, such as .../tidepool_ferries.", "no_name");
  }
  if (!/^[A-Za-z0-9_.-]+$/.test(name)) {
    throw new LoadError(`"${name}" is not a valid network name.`, "bad_name");
  }
  const base = `${url.origin}${parts.length ? `/${parts.join("/")}` : ""}`;
  return { url: `${base}/${name}`, base, origin: url.origin, name };
}

/**
 * Fetch public JSON or text without credentials and without following redirects.
 *
 * :param fetchImpl: The fetch function.
 * :param url: The address.
 * :return: The response text.
 * :raises LoadError: On HTTP errors, redirects, oversize bodies or network failures.
 */
async function fetchPublic(fetchImpl, url) {
  let response;
  try {
    response = await fetchImpl(url, { credentials: "omit", redirect: "error", cache: "no-store" });
  } catch (error) {
    throw new LoadError(`Could not fetch ${url}. The site may be down, may redirect, or may not allow other sites to read it (CORS). ${error?.message || ""}`.trim(), "fetch_failed");
  }
  if (!response.ok) {
    throw new LoadError(`${url} answered HTTP ${response.status}.`, "http_error");
  }
  const text = await response.text();
  if (text.length > MAX_BYTES) {
    throw new LoadError(`${url} is larger than ${MAX_BYTES} bytes.`, "too_large");
  }
  return text;
}

/**
 * Load, parse and validate a published network.
 *
 * :param rawUrl: The network URL.
 * :param options: fetchImpl, and consent: async ({origin, purpose, url}) => "allow" | "always" | "decline".
 *   Consent is asked before the first request to each origin. Without a consent
 *   function the load is refused: Lineage never contacts a site silently.
 * :return: {url, base, origin, name, manifest, entry, hoconUrl, config, network, validation, hash}.
 * :raises LoadError: When consent is declined or anything fails to load or validate.
 */
export async function loadTarget(rawUrl, { fetchImpl = globalThis.fetch, consent, approvedOrigins = new Set() } = {}) {
  const target = parseNetworkUrl(rawUrl);
  if (typeof consent !== "function") {
    throw new LoadError("Lineage needs your consent before it contacts another site.", "no_consent_hook");
  }
  const ask = async (origin, purpose, url) => {
    if (approvedOrigins.has(origin)) return;
    const decision = await consent({ origin, purpose, url });
    if (decision !== "allow" && decision !== "always") {
      throw new LoadError(`You declined to contact ${new URL(origin).host}. Nothing was fetched.`, "declined");
    }
    approvedOrigins.add(origin);
  };

  const manifestUrl = `${target.base}/agent-manifest.json`;
  await ask(target.origin, "Read the site's public agent manifest and network definition (read-only, no key, no cookies).", manifestUrl);
  let manifest;
  try {
    manifest = JSON.parse(await fetchPublic(fetchImpl, manifestUrl));
  } catch (error) {
    if (error instanceof LoadError) throw error;
    throw new LoadError(`${manifestUrl} is not valid JSON.`, "bad_manifest");
  }
  if (!manifest || !Array.isArray(manifest.networks)) {
    throw new LoadError(`${manifestUrl} has no networks list.`, "bad_manifest");
  }
  // Spec 3.2: exact name match, or fail. Never fall back to another network.
  const entry = manifest.networks.find((item) => item && item.name === target.name);
  if (!entry) {
    const names = manifest.networks.map((item) => item?.name).filter(Boolean).join(", ") || "none";
    throw new LoadError(`${new URL(target.base).host} publishes no network named "${target.name}". Published: ${names}.`, "no_such_network");
  }
  if (typeof entry.hocon !== "string" || !entry.hocon) {
    throw new LoadError(`The manifest entry for "${target.name}" has no hocon location.`, "bad_manifest");
  }
  const hoconUrl = new URL(entry.hocon, `${target.base}/`).href;
  const hoconOrigin = new URL(hoconUrl).origin;
  if (!["http:", "https:"].includes(new URL(hoconUrl).protocol)) {
    throw new LoadError("The network definition must be served over http(s).", "bad_scheme");
  }
  if (hoconOrigin !== target.origin) {
    // A different origin is a new destination (spec section 5).
    await ask(hoconOrigin, `Read the network definition for "${target.name}" that ${new URL(target.origin).host} points to.`, hoconUrl);
  }
  const text = await fetchPublic(fetchImpl, hoconUrl);
  let config;
  try {
    config = parseHocon(text);
  } catch (error) {
    throw new LoadError(`The network definition could not be parsed: ${error.message}`, "parse_error");
  }
  const network = new AgentNetwork(config, target.name);
  const validation = validateNetwork(network);
  if (validation.errors.length) {
    throw new LoadError(`The network failed validation, so Lineage will not run it: ${validation.errors.join("; ")}`, "invalid_network");
  }
  return {
    ...target,
    manifest,
    entry,
    hoconUrl,
    config,
    network,
    validation,
    hash: await hashJson(config),
  };
}

/**
 * What a publisher says it tested this network on, from "x-tested-models" in its manifest
 * entry. A claim is untrusted text from another site: keep only well-formed fields.
 *
 * :param entry: The manifest entry.
 * :param hash: The hash of the network as loaded.
 * :return: [{model, rate, split, current}]. current says whether the claim names this exact
 *   version of the network; rate is null when the publisher gives none.
 */
export function publisherClaims(entry, hash) {
  const list = entry?.["x-tested-models"];
  if (!Array.isArray(list)) return [];
  const rate = (x) => (typeof x === "number" && x >= 0 && x <= 1 ? x : null);
  return list.filter((c) => c && typeof c.model === "string" && c.model.trim()).slice(0, 8).map((c) => {
    const held = rate(c.holdout_pass_rate);
    const train = rate(c.train_pass_rate);
    return { model: c.model.trim().slice(0, 120), rate: held ?? train, split: held !== null ? "held-out" : train !== null ? "training" : null, current: c.network_sha256 === hash };
  });
}

/**
 * Compile a network config already in hand, with the same validation as loadTarget.
 *
 * :param config: The parsed network config.
 * :param name: The network name.
 * :return: {config, network, validation, hash}.
 * :raises LoadError: When validation fails.
 */
export async function compileConfig(config, name) {
  const network = new AgentNetwork(config, name);
  const validation = validateNetwork(network);
  if (validation.errors.length) {
    throw new LoadError(`The network failed validation: ${validation.errors.join("; ")}`, "invalid_network");
  }
  return { config, network, validation, hash: await hashJson(config) };
}
