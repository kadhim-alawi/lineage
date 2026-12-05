// Canonical JSON and SHA-256 hashes for networks, suites and lineage records.
// Runs unchanged in the browser and in Node 22 (both have WebCrypto).

/**
 * Serialize a JSON value with object keys sorted and no whitespace, so two documents
 * with the same data always give the same text and the same hash.
 *
 * :param value: Any JSON value.
 * :return: The canonical text.
 * :raises TypeError: For values JSON cannot hold, such as functions or NaN.
 */
export function canonicalJson(value) {
  if (value === null) return "null";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError("Canonical JSON cannot hold a non-finite number.");
    return JSON.stringify(value);
  }
  if (typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object") {
    const keys = Object.keys(value).filter((key) => value[key] !== undefined).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  }
  throw new TypeError(`Canonical JSON cannot hold a ${typeof value}.`);
}

/**
 * Hex SHA-256 of a string, encoded as UTF-8.
 *
 * :param text: The text to hash.
 * :return: 64 lowercase hex characters.
 */
export async function sha256Hex(text) {
  const bytes = new TextEncoder().encode(text);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * The hash Lineage uses for any JSON document: "sha256:" and the hex digest of its
 * canonical JSON.
 *
 * :param value: A JSON value, such as a network config.
 * :return: The hash string.
 */
export async function hashJson(value) {
  return `sha256:${await sha256Hex(canonicalJson(value))}`;
}

/**
 * A deep copy of plain JSON data.
 *
 * :param value: A JSON value.
 * :return: The copy.
 */
export function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}
