// The trade page: a key (a wallet, or one made in this tab), the faucet, and
// deposit, perpetual, yes/no, close, settle and withdraw on either venue.
// Every transaction is built here with cloud/lib/quay.mjs, described before
// it is signed, and sent through the service's RPC proxy.

import { Api } from "./api.mjs";
import { h, put, chainLink, sourced, dash, statusHref, carryApi } from "./ui.mjs";
import { drawShip } from "./ship.mjs";
import { whole } from "./story.mjs";
import { usdc2 as usdc, units, dollars as fmtPrice, sol2 as sol, money, parseUnits, utc, duration, short } from "./format.mjs";
// what a person reads: two decimals, dollars with cents, "20:48 UTC" (exact values stay in titles)
const signed = (raw) => (BigInt(raw) > 0n ? `+${money(raw)}` : money(raw));
const clock = (s) => utc(s, { seconds: false });
import { chainOf, pageApiBase } from "./config.mjs";
import { proxyRpc, venueClient, tokenAccountOf, tokenBalance, lamports, readBook, randomNonce, sendTx, simulate } from "./chain.mjs";
import { makeThrowaway, loadThrowaway, forgetThrowaway, canMakeKey } from "./keys.mjs";
import { discoverWallets, walletSigner } from "./wallet.mjs";
import { perpQuote, eventQuote, positionRows } from "./quote.mjs";
import { explainName } from "./errors.mjs";
import { traderMargin, openMarketIds, KIND } from "../lib/quay.mjs";
import { b58encode } from "../lib/solana.mjs";

const api = new Api(pageApiBase());
carryApi();
drawShip(document.getElementById("ship-bulk"), true);
drawShip(document.getElementById("ship-plain"), false);
/** The note at the top right: where the figures come from, or that they do not. */
function setSource(text, quiet = false) {
  const n = document.getElementById("source");
  n.className = `live${quiet ? " is-down" : ""}`;
  n.lastChild.textContent = text;
}
const rpc = proxyRpc(pageApiBase());
const $ = (id) => document.getElementById(id);
const store = (() => {
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
})();

let world = null;
let state = null;
const clients = {};
let venue = new URLSearchParams(location.search).get("venue") === "plain" ? "plain" : "bulkhead";
let signer = null;
let tokens = null; // the signer's token account
let book = null; // { trader, markets, traderAddress }
let balances = { usdc: undefined, sol: undefined };
let lastRead = null;

const NAMES = { plain: "the plain venue", bulkhead: "the Bulkhead venue" };
const cluster = () => world?.cluster ?? "localnet";
const link = (kind, id, text) => chainLink(cluster(), kind, id, text);

// --- reading -------------------------------------------------------------------------

function perpId() {
  return pickMarket(KIND.perp);
}
function eventId() {
  return pickMarket(KIND.event);
}
/** The newest open market of `kind`, from the chain (a resolved one is replaced by a new one). */
function pickMarket(kind) {
  if (!book) return null;
  let found = null;
  for (const [id, m] of book.markets) if (m.kind === kind && m.status === 0) found = id;
  return found;
}

async function refresh() {
  if (!world) return;
  try {
    state = await api.state();
    if (signer) {
      tokens ??= await tokenAccountOf(world, signer.address);
      const [u, s, b] = await Promise.all([tokenBalance(rpc, tokens), lamports(rpc, signer.address), readBook(rpc, clients[venue], world.venues[venue], signer.address)]);
      balances = { usdc: u, sol: s };
      book = b;
    } else {
      book = await readBook(rpc, clients[venue], world.venues[venue], "11111111111111111111111111111111");
      book.trader = null;
    }
    lastRead = Date.now();
    setSource(cluster() === "devnet" ? "Solana devnet, live" : "A local validator, live");
    render();
  } catch (e) {
    setSource(lastRead ? `Not answering; figures from ${new Date(lastRead).toLocaleTimeString()}` : "Not answering", true);
  }
}

// --- rendering -----------------------------------------------------------------------

function renderKey() {
  $("key-none").hidden = !!signer;
  $("key-some").hidden = !signer;
  $("faucet").disabled = !signer || !world;
  // once the wallet holds test USDC, the faucet is a quiet link: the ticket's action is the one filled button
  const funded = !!signer && typeof balances.usdc === "bigint" && balances.usdc > 0n;
  $("faucet").className = funded ? "textlink" : "btn btn--small";
  $("faucet").textContent = !signer ? "Make a key first" : funded ? "Get more test USDC" : "Get test USDC";
  nextSteps();
  if (!signer) return;
  put($("key-kind"), signer.kind === "wallet" ? `Wallet: ${signer.name}` : "A key made in this tab");
  put($("key-address"), link("address", signer.address, short(signer.address)));
  $("key-address").title = signer.kind === "wallet" ? `${signer.name}: ${signer.address}` : `A key made in this tab, for devnet only; it is gone when you close it. ${signer.address}`;
  $("forget").textContent = signer.kind === "wallet" ? "Disconnect" : "Forget";
}

/** A disabled button names the step that comes first. */
function nextSteps() {
  const usdcHeld = balances.usdc !== undefined && balances.usdc !== null && balances.usdc > 0n;
  const account = !!book?.trader;
  for (const b of document.querySelectorAll("form button[type=submit]")) {
    const form = b.closest("form").id;
    let need = null;
    if (!world) need = "The service is not answering";
    else if (!signer) need = "Make a key first";
    else if (form === "f-deposit" && !usdcHeld) need = "Get test USDC first";
    else if (form !== "f-deposit" && !account) need = "Deposit first";
    b.disabled = !!need;
    b.textContent = need ?? b.dataset.label;
  }
  $("w-max").disabled = !signer || !account;
}

// --- the ticket's tabs, and the market buttons that open them ------------------------
function tab(name) {
  for (const t of ["deposit", "trade", "withdraw"]) {
    $(`tab-${t}`).setAttribute("aria-selected", String(t === name));
    $(`tab-${t}`).tabIndex = t === name ? 0 : -1;
    $(t === "trade" ? "pane-trade" : `f-${t}`).hidden = t !== name;
  }
}
const TABS = ["deposit", "trade", "withdraw"];
for (const t of TABS) {
  $(`tab-${t}`).addEventListener("click", () => tab(t));
  $(`tab-${t}`).addEventListener("keydown", (e) => {
    const step = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
    if (!step) return;
    e.preventDefault();
    const next = TABS[(TABS.indexOf(t) + step + TABS.length) % TABS.length];
    tab(next);
    $(`tab-${next}`).focus();
  });
}
// the first page's "you" on a frozen ship links here, to the withdrawal
if (location.hash === "#withdraw") tab("withdraw");
for (const b of document.querySelectorAll("[data-pick]")) {
  b.addEventListener("click", () => {
    const pick = b.dataset.pick;
    const perp = pick === "long" || pick === "short";
    tab("trade");
    $("f-perp").hidden = !perp;
    $("f-event").hidden = perp;
    const input = document.querySelector(`#${perp ? "f-perp" : "f-event"} input[name=side][value=${pick}]`);
    input.checked = true;
    (perp ? renderPerpQuote : renderEventQuote)();
    $(perp ? "p-size" : "e-spend").focus();
  });
}

// --- the markets: SOL's price and its last minutes, the yes/no prices -----------------
const priceHistory = { plain: [], bulkhead: [] };
function renderMarkets() {
  const pid = perpId();
  if (book && pid !== null) {
    const m = book.markets.get(pid);
    put($("sol-price"), fmtPrice(m.price));
    $("sol-price").title = `${units(m.price)} USDC, posted at ${new Date(m.priceAt * 1000).toISOString()}`;
    const h = priceHistory[venue];
    if (!h.length || h.at(-1).at !== m.priceAt) h.push({ at: m.priceAt, price: m.price });
    while (h.length > 120) h.shift();
    if (state) put($("sol-age"), `Posted ${duration(Math.max(0, state.clockS - m.priceAt))} ago by the venue's price keeper`);
    spark(h);
  }
  const eid = eventId();
  if (book && eid !== null) {
    const m = book.markets.get(eid);
    const cents = (p) => `${(Number(p) / 10_000).toFixed(0)}¢`;
    put($("yes-btn"), `YES ${cents(m.price)}`);
    put($("no-btn"), `NO ${cents(1_000_000n - m.price)}`);
    put($("ev-id"), `#${eid}`);
    put($("ev-price-text"), cents(m.price));
  }
}
function spark(h) {
  const svg = $("spark");
  svg.replaceChildren();
  const ps = h.map((x) => Number(x.price));
  // a line only once the price has moved: a flat one reads as a rule
  if (h.length < 2 || new Set(ps).size < 2) return;
  const lo = Math.min(...ps);
  const hi = Math.max(...ps);
  const span = hi - lo;
  const t0 = h[0].at;
  const t1 = h.at(-1).at || t0 + 1;
  const pts = h.map((x) => `${(((x.at - t0) / Math.max(1, t1 - t0)) * 300).toFixed(1)},${(span ? 42 - ((Number(x.price) - lo) / span) * 36 : 24).toFixed(1)}`).join(" ");
  const line = document.createElementNS("http://www.w3.org/2000/svg", "polyline");
  line.setAttribute("points", pts);
  line.setAttribute("class", "spark__line");
  svg.append(line);
}

function render() {
  renderKey();
  const s = state.venues[venue];
  put($("acct-venue"), NAMES[venue]);
  put($("venue-note"), venue === "bulkhead" ? "Its tokens sit in a Bulkhead vault: your own deposit leaves at once, always; profit leaves within the vault's limit." : `Its tokens sit in a token account it owns. Every withdrawal spends its budget: ${s.budget?.none ? "none set" : `${usdc(s.budget.left)} left now`}.`);
  if (signer) {
    put($("key-sol"), balances.sol === undefined ? dash() : h("span", { class: "num" }, sol(balances.sol)));
    put($("key-usdc"), balances.usdc === undefined ? dash() : balances.usdc === null ? h("span", { class: "muted" }, "no token account yet: use the faucet") : sourced(cluster(), tokens, usdc(balances.usdc)));
  }
  renderAccount();
  renderMarkets();
  nextSteps();
  renderPerpQuote();
  renderEventQuote();
}

function renderAccount() {
  const t = book?.trader;
  const rows = $("positions");
  // the positions slip only when there are positions
  $("pos-slip").hidden = !(signer && t && t.positions.some((p) => p.size !== 0n));
  if (!signer) {
    put($("a-figure"), "—");
    $("a-lanes").replaceChildren();
    put($("a-equity"), dash());
    rows.replaceChildren(h("tr", {}, h("td", { colspan: 8, class: "muted" }, "Make a key or connect a wallet first.")));
    return;
  }
  if (!t) {
    put($("a-figure"), "—");
    $("a-lanes").replaceChildren();
    put($("a-equity"), h("span", { class: "muted" }, "no account yet"));
    rows.replaceChildren(h("tr", {}, h("td", { colspan: 8, class: "muted" }, `No account on ${NAMES[venue]} yet: your first deposit opens one.`)));
    return;
  }
  const m = traderMargin(t, book.markets);
  const at = book.traderAddress;
  put($("a-figure"), whole(t.collateral), h("small", {}, "USDC"));
  $("a-figure").title = `${t.collateral} base units of collateral`;
  lanes(t, m);
  // the discs say what is yours, the profit and the margin; the card adds only what they do not, in the same whole USDC
  put($("a-equity"), sourced(cluster(), at, `${whole(m.equity)} USDC`), m.liquidatable ? h("span", { class: "sig" }, " · below maintenance: liquidatable") : "");
  $("a-equity").title = `${m.equity} base units: collateral ${t.collateral}, margin held ${m.required}, free ${m.free}`;
  const list = positionRows(t, book.markets);
  if (!list.length) {
    rows.replaceChildren(h("tr", {}, h("td", { colspan: 8, class: "muted" }, "No open positions.")));
    return;
  }
  rows.replaceChildren(
    ...list.map((p) => {
      const perp = p.kind === KIND.perp;
      const abs = p.size < 0n ? -p.size : p.size;
      const action = p.resolved ? h("button", { type: "button", class: "quiet", onclick: () => reviewSettle(p) }, "Settle") : h("button", { type: "button", class: "quiet", onclick: () => reviewClose(p) }, "Close");
      return h(
        "tr",
        {},
        h("td", {}, sourced(cluster(), book.markets.get(p.market).address, p.name, "")),
        h("td", {}, perp ? (p.long ? "Long" : "Short") : p.long ? "YES" : "NO", p.resolved ? h("span", { class: "muted" }, " · resolved") : ""),
        h("td", { class: "r num" }, `${units(abs)} ${perp ? "SOL" : ""}`.trim()),
        h("td", { class: "r num" }, fmtPrice(p.entry)),
        h("td", { class: "r num" }, fmtPrice(p.price)),
        h("td", { class: `r num${p.pnl < 0n ? " sig" : ""}` }, p.pnl === null ? "—" : signed(p.pnl)),
        h("td", { class: "r num" }, perp ? (p.liquidation === null ? "none" : fmtPrice(p.liquidation)) : h("span", { class: "muted" }, "never")),
        h("td", { class: "r" }, action),
      );
    }),
  );
}

// The account's two lanes: what is yours and what is profit, as the program
// would pay a withdrawal of everything free right now (asked, not sent).
let lanesFor = null;
async function lanes(t, m) {
  const id = `${venue}:${t.collateral}:${t.positions.map((p) => `${p.market}/${p.size}`).join(",")}`;
  if (lanesFor === id) return;
  lanesFor = id;
  const box = $("a-lanes");
  const lane = (kind, disc, title, sub, v) => h("div", { class: `lane lane--${kind}` }, h("div", { class: "disc" }, disc), h("div", {}, h("b", {}, title), h("small", {}, sub)), h("output", { title: `${v} base units` }, whole(v)));
  const held = t.collateral > m.free ? t.collateral - m.free : 0n;
  if (venue === "plain" || m.free === 0n) {
    box.replaceChildren(lane("yours", "you", "Collateral", venue === "plain" ? "The ordinary exchange does not tell your deposit from profit" : "All of it held as margin now", t.collateral));
    return;
  }
  try {
    const ix = await client().withdraw({ owner: signer.address, amount: m.free, nonce: randomNonce(), recipient: tokens, positions: openMarketIds(t) });
    const sim = await simulate(rpc, signer.publicKey, [ix], world.venues[venue].program);
    if (lanesFor !== id || !sim.outcome) return;
    const o = sim.outcome;
    box.replaceChildren(
      lane("yours", "you", "Yours", "Leaves at once, frozen or not", o.backed),
      lane("rest", "+", "Profit", o.queued > 0n ? `${whole(o.instant)} now; ${whole(o.queued)} would wait in the public queue` : "Within 2% of the vault an hour", o.instant + o.queued),
      ...(held > 0n ? [lane("rest", "·", "Held as margin", "Free again when you close", held)] : []),
    );
  } catch {
    box.replaceChildren();
  }
}

const fact = (k, v) => h("li", {}, h("span", {}, k), h("span", {}, v));
const num = (t) => h("span", { class: "num" }, t);

function perpInput() {
  const f = $("f-perp");
  const side = new FormData(f).get("side");
  const p = parseUnits($("p-size").value);
  if (p.error) return { error: p.error };
  if (p.value === 0n) return { error: "Enter a size above zero." };
  return { side, size: p.value, delta: side === "long" ? p.value : -p.value };
}

function renderPerpQuote() {
  const out = $("p-quote");
  const id = perpId();
  if (!book || id === null) return put(out, fact("Price", dash()));
  const m = book.markets.get(id);
  const age = state ? state.clockS - m.priceAt : null;
  const base = [fact("Price now", [sourced(cluster(), m.address, fmtPrice(m.price)), age !== null ? h("span", { class: "muted" }, ` · ${duration(age)} old`) : ""]), fact("Leverage, at most", num(`${m.maxLeverage}×`))];
  const input = perpInput();
  if (input.error || !$("p-size").value) return put(out, ...base);
  const q = perpQuote({ trader: book.trader, markets: book.markets, marketId: id, size: input.delta, pool: BigInt(state.venues[venue].pool) });
  if (q.problem && !q.after) return put(out, ...base, h("li", { class: "error" }, h("strong", {}, q.problem), " ", explainName(q.problem).todo));
  put(
    out,
    ...base,
    fact("Notional", num(usdc(q.notional))),
    fact(`Margin it needs (notional ÷ ${m.maxLeverage})`, num(usdc(q.margin))),
    q.realized ? fact("Realized now", num(`${signed(q.realized)} USDC`)) : null,
    fact("Free collateral after", q.after ? num(usdc(q.after.free)) : dash()),
    fact("Liquidation price", q.liquidation === null ? num("none") : num(fmtPrice(q.liquidation))),
    q.problem ? h("li", { class: "error" }, h("strong", {}, q.problem), " ", explainName(q.problem).todo) : null,
  );
}

function eventInput() {
  const side = new FormData($("f-event")).get("side");
  const p = parseUnits($("e-spend").value);
  if (p.error) return { error: p.error };
  return { side, spend: p.value };
}

function renderEventQuote() {
  const out = $("e-quote");
  const id = eventId();
  if (!book || id === null) return put(out, fact("Price", book ? h("span", { class: "muted" }, "no open market") : dash()));
  const m = book.markets.get(id);
  put($("e-title"), `Yes or no, market #${id}`);
  const base = [fact("YES costs", [sourced(cluster(), m.address, fmtPrice(m.price)), h("span", { class: "muted" }, ` · NO ${fmtPrice(1_000_000n - m.price)}`)]), fact("A share pays", "$1 if it is right, $0 if not")];
  const input = eventInput();
  if (input.error || !$("e-spend").value) return put(out, ...base);
  const q = eventQuote({ trader: book.trader, markets: book.markets, marketId: id, side: input.side, spend: input.spend, pool: BigInt(state.venues[venue].pool) });
  if (q.shares === undefined || q.cost === undefined) return put(out, ...base, h("li", { class: "error" }, h("strong", {}, q.problem), " ", explainName(q.problem).todo));
  put(
    out,
    ...base,
    fact("Shares", num(units(q.shares))),
    fact("It costs (held as margin)", num(usdc(q.cost))),
    fact(`If ${input.side.toUpperCase()} wins`, num(`${signed(q.ifRight)} USDC`)),
    fact("If it loses", num(`${signed(q.ifWrong)} USDC`)),
    q.problem ? h("li", { class: "error" }, h("strong", {}, q.problem), " ", explainName(q.problem).todo) : null,
  );
}

// --- the summary before a signature, and sending ---------------------------------------

const dialog = $("confirm");
let pending = null;

/**
 * Opens the summary. `lines`: what the transaction does, in sentences.
 * `build()` returns the instructions; `after(result)` renders the outcome.
 */
function review({ title, lines, build, program, after = null, blocked = null, what }) {
  put($("c-title"), title);
  put($("c-body"), h("ul", {}, ...lines.filter(Boolean).map((l) => h("li", {}, l))), signer.kind === "wallet" ? h("p", { class: "small muted", style: "margin-top:12px" }, `${signer.name} will ask you to approve it.`) : h("p", { class: "small muted", style: "margin-top:12px" }, "Signed with the key made in this tab."));
  put($("c-status"), blocked ? h("p", { class: "error" }, h("strong", {}, blocked.name), " ", blocked.todo) : "");
  $("c-sign").hidden = !!blocked;
  $("c-sign").disabled = false;
  $("c-cancel").textContent = "Cancel";
  pending = { build, program, after, what };
  dialog.showModal();
  (blocked ? $("c-cancel") : $("c-sign")).focus();
}

$("c-cancel").addEventListener("click", () => dialog.close());
$("c-sign").addEventListener("click", async () => {
  if (!pending) return;
  const p = pending;
  pending = null;
  $("c-sign").disabled = true;
  const words = { signing: signer.kind === "wallet" ? `Waiting for ${signer.name}…` : "Signing…", sending: "Sending…", confirming: "Waiting for confirmation…" };
  const entry = logStart(p.what);
  let r;
  try {
    const ixs = await p.build();
    r = await sendTx(rpc, signer, ixs, { program: p.program, onStatus: (s) => put($("c-status"), words[s] ?? s) });
  } catch (e) {
    r = { signature: null, error: { name: "NotSent", todo: `It was not sent: ${e.message}` } };
  }
  logEnd(entry, r);
  if (r.error) put($("c-status"), h("p", { class: "error" }, h("strong", {}, r.error.name), " ", r.error.todo), r.signature ? h("p", { class: "small" }, "Transaction ", link("tx", r.signature)) : r.refusedInPreflight ? h("p", { class: "small muted" }, "Refused before it ran: nothing was sent, no fee was paid.") : "");
  else put($("c-status"), h("p", {}, "Landed. ", link("tx", r.signature)), p.after ? p.after(r) : "");
  $("c-sign").hidden = true;
  $("c-cancel").textContent = "Close";
  $("c-cancel").focus();
  refresh();
});

function logStart(what) {
  const log = $("log");
  if (log.firstElementChild?.classList.contains("muted")) log.replaceChildren();
  const li = h("li", { class: "new" }, h("span", { class: "what" }, what), h("span", { class: "meta" }, "sending…"));
  log.prepend(li);
  return li;
}
function logEnd(li, r) {
  li.className = r.error ? "refused new" : "paid new";
  const meta = li.querySelector(".meta");
  meta.replaceChildren(...(r.error ? [`${r.error.name}. `, r.signature ? link("tx", r.signature, short(r.signature)) : r.refusedInPreflight ? "Refused before it ran; nothing was sent." : ""] : ["Landed · ", link("tx", r.signature, short(r.signature))]));
}

// --- the actions ------------------------------------------------------------------------

const client = () => clients[venue];
const owner = () => signer.address;
const venueAddress = () => world.venues[venue].venue;

$("f-deposit").addEventListener("submit", (e) => {
  e.preventDefault();
  const p = parseUnits($("d-amount").value);
  if (p.error || p.value === 0n) return showFormError("d-hint", p.error ?? "Enter an amount above zero.");
  const amount = p.value;
  const s = state.venues[venue];
  const short = balances.usdc === null || (balances.usdc !== undefined && balances.usdc < amount);
  review({
    title: "Before you sign: a deposit",
    what: `Deposit ${usdc(amount)} into ${NAMES[venue]}`,
    lines: [
      ["Moves ", num(usdc(amount)), " from your token account ", link("address", tokens), ` into ${NAMES[venue]}.`],
      venue === "bulkhead" ? "The Vault records it as your own deposit: whenever you withdraw it, it leaves at once, frozen or not, without a limit or a queue." : ["It goes into a token account the venue owns. Taking it out spends the venue's withdrawal budget, which its admin sets: ", num(s.budget?.none ? "none set" : `${usdc(s.budget.left)} left now`), "."],
      book?.trader ? null : "It also opens your trader account on the venue; its rent is paid in SOL by your key.",
    ],
    blocked: short ? explainName("InsufficientFunds", "Token") : null,
    build: async () => [await client().deposit({ owner: owner(), amount, source: tokens })],
  });
});

$("f-perp").addEventListener("submit", (e) => {
  e.preventDefault();
  const id = perpId();
  const input = perpInput();
  if (input.error) return showFormError("p-quote", input.error);
  const m = book.markets.get(id);
  const q = perpQuote({ trader: book.trader, markets: book.markets, marketId: id, size: input.delta, pool: BigInt(state.venues[venue].pool) });
  const others = openMarketIds(book.trader ?? { positions: [] }, id);
  review({
    title: `Before you sign: ${input.side === "long" ? "a long" : "a short"}`,
    what: `${input.side === "long" ? "Long" : "Short"} ${units(input.size)} SOL on ${NAMES[venue]}`,
    lines: [
      [`${input.side === "long" ? "Buys" : "Sells"} `, num(`${units(input.size)} SOL`), " of the SOL/USD perpetual at ", num(fmtPrice(m.price)), `, the venue's last price (posted ${clock(m.priceAt)}). The program trades at the price on chain when it lands.`],
      ["Notional ", num(usdc(q.notional ?? 0n)), "; margin it needs ", num(usdc(q.margin ?? 0n)), ` (up to ${m.maxLeverage}×).`],
      q.realized ? ["It reduces a position you hold, which realizes ", num(`${signed(q.realized)} USDC`), "."] : null,
      q.after ? ["Free collateral after: ", num(usdc(q.after.free)), ". Liquidation price: ", num(q.liquidation === null ? "none" : fmtPrice(q.liquidation)), "."] : null,
    ],
    blocked: q.problem ? explainName(q.problem) : null,
    build: async () => [await client().trade({ owner: owner(), marketId: id, delta: input.delta, others })],
  });
});

$("f-event").addEventListener("submit", (e) => {
  e.preventDefault();
  const id = eventId();
  const input = eventInput();
  if (input.error || id === null) return showFormError("e-quote", input.error ?? "No open yes/no market.");
  const q = eventQuote({ trader: book.trader, markets: book.markets, marketId: id, side: input.side, spend: input.spend, pool: BigInt(state.venues[venue].pool) });
  const others = openMarketIds(book.trader ?? { positions: [] }, id);
  const word = input.side.toUpperCase();
  review({
    title: `Before you sign: ${word} on market #${id}`,
    what: `Buy ${q.shares === undefined ? "" : units(q.shares)} ${word} on market #${id}`,
    lines: [
      ["Buys ", num(`${q.shares === undefined ? "—" : units(q.shares)} ${word}`), " at ", num(fmtPrice(q.unit ?? 0n)), " a share on yes/no market #", String(id), "."],
      ["It holds ", num(usdc(q.cost ?? 0n)), " of your collateral as margin."],
      ["If it resolves ", word, ", your collateral grows by ", num(usdc(q.ifRight ?? 0n)), ". If not, you lose ", num(usdc(q.ifWrong === undefined ? 0n : -q.ifWrong)), "."],
    ],
    blocked: q.problem ? explainName(q.problem) : null,
    build: async () => [await client().trade({ owner: owner(), marketId: id, delta: q.delta, others })],
  });
});

function reviewClose(p) {
  const others = openMarketIds(book.trader, p.market);
  const perp = p.kind === KIND.perp;
  const abs = p.size < 0n ? -p.size : p.size;
  review({
    title: "Before you sign: a close",
    what: `Close ${perp ? (p.long ? "long" : "short") : p.long ? "YES" : "NO"} on ${p.name}`,
    lines: [
      ["Closes your ", perp ? (p.long ? "long" : "short") : p.long ? "YES" : "NO", " of ", num(`${units(abs)}${perp ? " SOL" : ""}`), ` on ${p.name} at the venue's price, now `, num(fmtPrice(p.price)), "."],
      ["At that price it realizes ", num(p.pnl === null ? "—" : `${signed(p.pnl)} USDC`), " into your collateral. A profit is paid from the house pool."],
    ],
    build: async () => [await client().trade({ owner: owner(), marketId: p.market, delta: -p.size, others })],
  });
}

function reviewSettle(p) {
  review({
    title: "Before you sign: a settlement",
    what: `Settle ${p.long ? "YES" : "NO"} on ${p.name}`,
    lines: [[`Closes your position on ${p.name}, which is resolved, at its resolution `, num(fmtPrice(p.price)), ": ", num(p.pnl === null ? "—" : `${signed(p.pnl)} USDC`), " into your collateral."]],
    build: async () => [await client().settle({ owner: owner(), marketId: p.market })],
  });
}

$("w-max").addEventListener("click", () => {
  if (!book?.trader) return;
  const m = traderMargin(book.trader, book.markets);
  $("w-amount").value = units(m.free).replaceAll(",", "");
});

$("f-withdraw").addEventListener("submit", async (e) => {
  e.preventDefault();
  const p = parseUnits($("w-amount").value);
  if (p.error || p.value === 0n) return put($("w-result"), h("p", { class: "error" }, p.error ?? "Enter an amount above zero."));
  const amount = p.value;
  const nonce = randomNonce();
  const positions = openMarketIds(book?.trader ?? { positions: [] });
  const ix = await client().withdraw({ owner: owner(), amount, nonce, recipient: tokens, positions });
  const program = world.venues[venue].program;
  put($("w-result"), h("p", { class: "small muted" }, "Asking the program what it would pay now…"));
  let sim;
  try {
    sim = await simulate(rpc, signer.publicKey, [ix], program);
  } catch (err) {
    sim = { error: { name: "NotAsked", todo: `The simulation did not run: ${err.message}` }, outcome: null };
  }
  put($("w-result"), "");
  const s = state.venues[venue];
  const frozen = venue === "bulkhead" && s.frozen;
  const ticket = venue === "bulkhead" ? b58encode(await client().ticket(owner(), nonce)) : null;
  review({
    title: "Before you sign: a withdrawal",
    what: `Withdraw ${usdc(amount)} from ${NAMES[venue]}`,
    lines: [
      ["Takes ", num(usdc(amount)), ` out of ${NAMES[venue]} to your token account `, link("address", tokens), "."],
      sim.outcome ? ["Asked now, the program would pay: ", ...split(sim.outcome, ticket)] : null,
      frozen ? ["The vault is frozen until ", num(clock(s.frozenUntil)), ": your own deposit still leaves at once; anything above it would queue, and a guardian may cancel it."] : null,
    ],
    blocked: sim.error,
    program,
    after: (r) => {
      const node = r.outcome ? h("div", { class: "stack" }, h("p", {}, "What it paid:"), h("ul", {}, ...splitItems(r.outcome, ticket))) : h("p", { class: "small muted" }, "The venue did not report how it was paid.");
      // the split also stays on the form once the summary is closed
      put($("w-result"), h("p", {}, "Your last withdrawal, ", link("tx", r.signature), ":"), r.outcome ? h("ul", {}, ...splitItems(r.outcome, ticket)) : "");
      return node;
    },
    build: async () => [ix],
  });
});

/** A payout's outcome as the three parts a person reads. */
function splitItems(o, ticket) {
  if (venue === "plain") return [h("li", {}, num(usdc(o.instant + o.backed)), " paid now (the plain venue does not tell your deposit from profit)")];
  const items = [h("li", {}, num(usdc(o.backed)), " yours, paid now"), h("li", {}, num(usdc(o.instant)), " profit, paid now")];
  if (o.queued > 0n) items.push(h("li", {}, num(usdc(o.queued)), " queued until ", num(clock(o.etaS))), h("li", { class: "small" }, "Ticket ", link("address", ticket)));
  else items.push(h("li", {}, num(usdc(0n)), " queued"));
  return items;
}
const split = (o, ticket) => [h("ul", {}, ...splitItems(o, ticket))];

function showFormError(id, text) {
  put($(id), h("li", { class: "error" }, text));
}

// --- keys --------------------------------------------------------------------------

$("make-key").addEventListener("click", async () => {
  if (!(await canMakeKey())) {
    put($("wallet-note"), h("span", { class: "error" }, "This browser cannot make an Ed25519 key with WebCrypto. Use a wallet, or a current Chrome, Firefox or Safari."));
    return;
  }
  signer = await makeThrowaway(store);
  tokens = null;
  renderKey();
  refresh();
});

$("forget").addEventListener("click", () => {
  if (signer?.kind === "throwaway") forgetThrowaway(store);
  signer = null;
  tokens = null;
  balances = { usdc: undefined, sol: undefined };
  renderKey();
  refresh();
});

$("faucet").addEventListener("click", async () => {
  const b = $("faucet");
  b.disabled = true;
  put($("faucet-out"), "Asking the faucet…");
  try {
    const r = await api.faucet(signer.address);
    tokens = r.tokens ?? tokens;
    put($("faucet-out"), "Sent ", num(usdc(r.usdc)), " and some SOL for fees · ", link("tx", r.signature, short(r.signature)));
  } catch (e) {
    put($("faucet-out"), h("span", { class: "error" }, h("strong", {}, "Faucet refused. "), e.message, e.retryAfterS ? ` Try again in ${duration(e.retryAfterS)}.` : ""));
  } finally {
    b.disabled = false;
    refresh();
  }
});

function renderWallets(list) {
  const box = $("wallets");
  if (!list.length) {
    put($("wallet-note"), "");
    box.replaceChildren();
    return;
  }
  put($("wallet-note"), cluster() === "devnet" ? "" : "This exchange runs on a local validator: a wallet must support one, or use a test key made in this tab.");
  box.replaceChildren(
    ...list.map((w) =>
      h("button", {
        type: "button",
        class: "ghost",
        onclick: async () => {
          try {
            signer = await walletSigner(w, chainOf(cluster()));
            tokens = null;
            renderKey();
            refresh();
          } catch (e) {
            put($("wallet-note"), h("span", { class: "error" }, h("strong", {}, `${w.name}: `), e.message));
          }
        },
      }, `Use ${w.name}`),
    ),
  );
}

// --- start ---------------------------------------------------------------------------

for (const r of document.querySelectorAll('input[name="venue"]')) {
  r.checked = r.value === venue;
  r.addEventListener("change", () => {
    venue = r.value;
    const u = new URL(location.href);
    u.searchParams.set("venue", venue);
    history.replaceState(null, "", u);
    book = null;
    refresh();
  });
}
for (const id of ["p-size", "f-perp"]) $(id).addEventListener("input", renderPerpQuote);
for (const id of ["e-spend", "f-event"]) $(id).addEventListener("input", renderEventQuote);

async function start() {
  renderKey();
  try {
    world = await api.world();
  } catch (e) {
    setSource("The service is not answering", true);
    put($("venue-note"), "Trading needs the live service: transactions are built here but sent through its connection to the chain. The first page plays a recording of a real run meanwhile. ", h("a", { href: "./" }, "Steal the keys"));
    for (const b of document.querySelectorAll("button")) b.disabled = true;
    put($("wallet-note"), "Keys and wallets wait for the service.");
    return;
  }
  document.getElementById("status-link").href = statusHref(world);
  for (const name of ["plain", "bulkhead"]) clients[name] = await venueClient(world, name);
  signer = await loadThrowaway(store);
  let seen = [];
  discoverWallets(window, (list) => renderWallets((seen = list)));
  setTimeout(() => renderWallets(seen), 1500);
  renderKey();
  await refresh();
  setInterval(refresh, 4_000);
  setInterval(async () => {
    try {
      world = await api.world();
    } catch {
      // the next read says so
    }
  }, 30_000);
}

start();
