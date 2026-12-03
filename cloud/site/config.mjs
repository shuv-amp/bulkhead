// Where the site's API is, and how a number on screen links to the chain.
// The API base is one setting: `?api=` on the page's address, else
// `<meta name="quay-api" content="...">`, else same-origin `/api`.

/** The API base from a page's query and meta tag (both optional), without a trailing slash. */
export function apiBase({ search = "", meta = null } = {}) {
  const fromQuery = new URLSearchParams(search).get("api");
  const raw = fromQuery || meta || "/api";
  return raw.replace(/\/+$/, "");
}

/** The API base for this page in a browser. */
export function pageApiBase() {
  const meta = globalThis.document?.querySelector('meta[name="quay-api"]')?.getAttribute("content") || null;
  return apiBase({ search: globalThis.location?.search ?? "", meta });
}

export const REPO = "https://github.com/shuv-amp/bulkhead";
export const doc = (path) => `${REPO}/blob/main/${path}`;

/**
 * An explorer link for an address or a transaction, or null where there is
 * no public explorer (a local validator): then the value is shown plainly.
 */
export function explorer(cluster, kind, id) {
  if (!id) return null;
  if (cluster === "devnet") return `https://explorer.solana.com/${kind === "tx" ? "tx" : "address"}/${id}?cluster=devnet`;
  return null;
}

/** The Wallet Standard chain id for a cluster. */
export const chainOf = (cluster) => (cluster === "devnet" ? "solana:devnet" : "solana:localnet");
