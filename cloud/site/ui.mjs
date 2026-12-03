// Small DOM helpers the pages share (browser only). Every value on screen is
// text set here or in a page, never HTML built from data.

import { explorer, REPO, doc } from "./config.mjs";

/** An element: `h("p", { class: "x" }, "text", child)`. */
export function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs ?? {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === "class") el.className = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const c of children.flat()) if (c !== null && c !== undefined && c !== false) el.append(c instanceof Node ? c : String(c));
  return el;
}

/**
 * An address or signature: a link to the explorer for devnet, the plain
 * value for a local validator. `text` replaces the shown value.
 */
export function chainLink(cluster, kind, id, text = null, cls = "addr") {
  if (!id) return h("span", { class: "dash" }, "—");
  const href = explorer(cluster, kind, id);
  const shown = text ?? id;
  const title = kind === "tx" ? `Transaction ${id}` : `Account ${id}`;
  return href ? h("a", { class: cls, href, title, rel: "noopener" }, shown) : h("span", { class: cls, title }, shown);
}

/** A number that links to the account it was read from. */
export function sourced(cluster, account, text, cls = "num") {
  const href = explorer(cluster, "address", account);
  return href ? h("a", { class: cls || null, href, title: `Read from ${account}`, rel: "noopener" }, text) : h("span", { class: cls || null, title: `Read from ${account}` }, text);
}

/**
 * Replaces `el`'s content. An element marked `data-flash` is marked changed
 * when its text differs: a number that moved is the one animation the site has.
 */
export function put(el, ...children) {
  if (!el) return;
  const before = el.textContent;
  el.replaceChildren(...children.flat(3).filter((c) => c !== null && c !== undefined && c !== false).map((c) => (c instanceof Node ? c : document.createTextNode(String(c)))));
  if (el.hasAttribute("data-flash") && before && before !== "—" && before !== el.textContent) {
    el.classList.remove("changed");
    void el.offsetWidth;
    el.classList.add("changed");
  }
}

export const dash = () => h("span", { class: "dash", "aria-label": "not loaded" }, "—");

/** The footer every page ends with. */
export function footer({ statusHref = "../status/" } = {}) {
  return h(
    "div",
    { class: "wrap" },
    h("p", {}, "Devnet. Test tokens. Not audited."),
    h("nav", { "aria-label": "Sources" }, h("a", { href: REPO }, "Repository"), h("a", { href: doc("docs/19-QUAY.md") }, "docs/19-QUAY.md"), h("a", { href: statusHref }, "Status page")),
  );
}

/** The status page, filled in for the Bulkhead venue's vault when the cluster has a public RPC. */
export function statusHref(world) {
  if (!world || world.cluster !== "devnet") return "../status/";
  const q = new URLSearchParams({ rpc: "https://api.devnet.solana.com", vault: world.vaultProgram, protocol: world.venues.bulkhead.program, mints: world.mint });
  return `../status/?${q}`;
}

/** Keeps the query's `api` setting on links between the site's pages. */
export function carryApi() {
  const api = new URLSearchParams(location.search).get("api");
  if (!api) return;
  for (const a of document.querySelectorAll("a[data-page]")) {
    const u = new URL(a.getAttribute("href"), location.href);
    u.searchParams.set("api", api);
    a.setAttribute("href", u.pathname.split("/").pop() + u.search);
  }
}
