// Small DOM helpers. Text always goes in as text nodes, never as markup, so the page works
// under Trusted Types and nothing a target site publishes can become HTML.

const SVG = "http://www.w3.org/2000/svg";

function set(el, attrs) {
  for (const [key, value] of Object.entries(attrs || {})) {
    if (value === null || value === undefined || value === false) continue;
    if (key.startsWith("on") && typeof value === "function") el.addEventListener(key.slice(2), value);
    else if (key === "text") el.textContent = value;
    else el.setAttribute(key, value === true ? "" : String(value));
  }
}

function append(el, children) {
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false) continue;
    el.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return el;
}

/** Make an HTML element. "on…" attributes with functions become listeners; nulls are skipped. */
export function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  set(el, attrs);
  return append(el, children);
}

/** Make an SVG element. */
export function s(tag, attrs, ...children) {
  const el = document.createElementNS(SVG, tag);
  set(el, attrs);
  return append(el, children);
}

/**
 * Replace an element's children. Focus, open <details> and scroll offsets survive when the
 * new children carry the same data-k, so a live update never throws a keyboard user out.
 */
export function fill(el, ...children) {
  const focused = el.contains(document.activeElement) ? document.activeElement.closest("[data-k]")?.dataset.k : null;
  const open = new Map([...el.querySelectorAll("details[data-k]")].map((d) => [d.dataset.k, d.open]));
  const scroll = new Map([...el.querySelectorAll("[data-scroll]")].map((d) => [d.dataset.scroll, [d.scrollLeft, d.scrollTop]]));
  el.replaceChildren();
  append(el, children);
  for (const d of el.querySelectorAll("details[data-k]")) if (open.has(d.dataset.k)) d.open = open.get(d.dataset.k);
  for (const d of el.querySelectorAll("[data-scroll]")) if (scroll.has(d.dataset.scroll)) [d.scrollLeft, d.scrollTop] = scroll.get(d.dataset.scroll);
  if (focused) {
    const again = [...el.querySelectorAll("[data-k]")].find((d) => d.dataset.k === focused);
    (again?.matches("details") ? again.querySelector("summary") : again)?.focus({ preventScroll: true });
  }
}

export const pct = (x) => (x === null || x === undefined ? "–" : `${Math.round(x * 100)}%`);
export const num = (x) => (x === null || x === undefined || !Number.isFinite(x) ? "–" : Math.round(x).toLocaleString("en-US"));
export const compact = (x) => (x >= 1e6 ? `${(x / 1e6).toFixed(x >= 1e7 ? 0 : 1)}M` : x >= 1e3 ? `${Math.round(x / 1e3)}k` : String(Math.round(x)));
export const short = (hash) => (hash ? `${hash.replace("sha256:", "").slice(0, 10)}…` : "–");
export const plural = (n, one, many = `${one}s`) => `${num(n)} ${n === 1 ? one : many}`;
export const time = (seconds) => (seconds < 60 ? `${Math.max(1, Math.round(seconds))} s` : `${Math.round(seconds / 60)} min`);
export const money = (x) => (x === null || x === undefined ? null : `$${x < 0.1 ? x.toFixed(3) : x.toFixed(2)}`);

/** Save text as a file the visitor downloads. */
export function download(name, text) {
  const url = URL.createObjectURL(new Blob([text], { type: "application/json" }));
  const link = h("a", { href: url, download: name });
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/**
 * Open a modal dialog and wait for it.
 *
 * :param options: title, body (nodes), actions: [{label, value, class}], onOpen.
 * :return: The chosen action's value, or null when dismissed with Escape.
 */
export function ask({ title, body, actions, wide = false }) {
  return new Promise((resolve) => {
    const id = `dialog-${Math.random().toString(36).slice(2)}`;
    const before = document.activeElement;
    // Start on the heading, which Enter cannot activate, so a stray Enter answers nothing.
    const heading = h("h2", { id, tabindex: "-1", autofocus: true }, title);
    const dialog = h("dialog", { class: `modal${wide ? " wide" : ""}`, "aria-labelledby": id }, heading, body,
      h("div", { class: "buttons" }, actions.map((a) => h("button", { type: "button", class: a.class || "", onclick: () => dialog.close(a.value) }, a.label))));
    dialog.addEventListener("close", () => {
      const value = actions.some((a) => a.value === dialog.returnValue) ? dialog.returnValue : null;
      dialog.remove();
      if (before?.isConnected) before.focus();
      resolve(value);
    });
    document.body.append(dialog);
    dialog.showModal();
  });
}
