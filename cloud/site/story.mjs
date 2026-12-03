// What the first screen says and draws, from a theft's reduced state
// (timeline.mjs): the water in each ship, the verdict sentences, the labels.
// Pure: no DOM. Every sentence is built from the figures the service sent;
// a figure it did not send is not said.

import { emaUpdate, windowLowTouch, paramsFromConfig } from "../lib/limits.mjs";

export const COMPARTMENTS = 50; // each 2% of the vault before the theft
export const COLS = 10; // the hold is a cutaway grid: 10 columns by 5 decks
export const DECKS = 5;
export const BREACH = 4; // the column a breach opens, on the bottom deck
export const WATERLINE = 0.62; // the sea meets each hull at this share of its height
export const SINK = 0.99; // a plain ship that lost this share of its hold sinks

const big = (v) => (v === null || v === undefined ? null : BigInt(v));
const ONE = 1_000_000n;

/** Base units to whole USDC, rounded half up, grouped: "1,005,000". */
export function whole(raw) {
  const v = big(raw) ?? 0n;
  const w = (v + ONE / 2n) / ONE;
  return w.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/** What the venue has lost so far: custody before the theft less custody now, never below 0. */
export function lostOf(st) {
  const before = st.done?.vaultBefore ?? st.tally.before;
  const now = st.done?.vaultAfter ?? st.tally.now;
  if (before === null || now === null) return 0n;
  return before > now ? before - now : 0n;
}

/** The custody the theft started from. */
export const beforeOf = (st) => st.done?.vaultBefore ?? st.tally.before;

/** `part` / `whole` as a Number in [0, 1] (drawing only). */
export function shareOf(part, wholeAmount) {
  const p = big(part) ?? 0n;
  const w = big(wholeAmount) ?? 0n;
  if (w <= 0n || p <= 0n) return 0;
  if (p >= w) return 1;
  return Number((p * 1_000_000n) / w) / 1_000_000;
}

/**
 * The order compartments flood in: from the breach outward along the
 * bottom deck (deck 4), then the next deck up. Each entry is an index
 * `deck * COLS + col`.
 */
export function floodOrder(from = BREACH) {
  const cols = Array.from({ length: COLS }, (_, c) => c).sort((a, b) => Math.abs(a - from) - Math.abs(b - from) || a - b);
  const out = [];
  for (let deck = DECKS - 1; deck >= 0; deck--) for (const col of cols) out.push(deck * COLS + col);
  return out;
}

/**
 * The Bulkhead ship's compartments, each `before / 50`: water fills them in
 * `floodOrder`, a partly filled one to its share; the queued amount
 * outlines the compartments after the wet ones. Returns 50 cells
 * `{ col, deck, wet: 0..1, queued: boolean }`, by index `deck * 10 + col`.
 */
export function cells(lost, queued, before, { from = BREACH } = {}) {
  const n = COLS * DECKS;
  const out = Array.from({ length: n }, (_, i) => ({ col: i % COLS, deck: Math.floor(i / COLS), wet: 0, queued: false }));
  const b = big(before) ?? 0n;
  if (b <= 0n) return out;
  const order = floodOrder(from);
  // in millionths of a compartment, so a part fills exactly
  const per = (x) => ((big(x) ?? 0n) * BigInt(n) * 1_000_000n) / b;
  let wet = per(lost);
  let k = 0;
  while (wet > 0n && k < n) {
    const take = wet > 1_000_000n ? 1_000_000n : wet;
    out[order[k]].wet = Number(take) / 1_000_000;
    wet -= take;
    k++;
  }
  let q = per(queued);
  let j = k;
  while (q > 0n && j < n) {
    out[order[j]].queued = true;
    q -= 1_000_000n;
    j++;
  }
  return out;
}

/** The dry compartments: those with no water at all. */
export const dryCount = (cs) => cs.filter((c) => c.wet === 0).length;

/** The indexes of the wet compartments, or the breach's when none is wet: where the doors close. */
export function doorCells(cs, from = BREACH) {
  const wet = cs.map((c, i) => (c.wet > 0 ? i : -1)).filter((i) => i >= 0);
  return wet.length ? wet : [(DECKS - 1) * COLS + from];
}

/** The plain hold's level as drawn: at least `minShare` when anything was lost, so a small loss is seen. */
export function drawnLevel(share, minShare) {
  return share > 0 && share < minShare ? minShare : share;
}

/** `part` / `whole` as a percentage with one decimal, rounded half up: "0.8%". */
export function pct1(part, wholeAmount) {
  const w = big(wholeAmount) ?? 0n;
  if (w <= 0n) return "";
  const t = ((big(part) ?? 0n) * 2000n + w) / (2n * w);
  return `${t / 10n}.${t % 10n}%`;
}

/** Where the sea meets a berth: its ship's top in the berth plus 62% of the ship's height, both from layout (not transformed) boxes. */
export const waterline = (shipTop, shipHeight) => shipTop + shipHeight * WATERLINE;

const WORDS = ["Nothing", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine", "Ten"];

/** A share as the verdict says it: "All of it.", "Two percent.", "1.8 percent." */
export function shareWords(stolen, before, after) {
  if (big(after) === 0n && big(before) > 0n) return "All of it.";
  const b = big(before) ?? 0n;
  if (b <= 0n) return "";
  const tenths = ((big(stolen) ?? 0n) * 2000n + b) / (2n * b); // percent × 10, rounded half up
  if (tenths % 10n === 0n && tenths / 10n <= 10n) return tenths === 0n ? "Less than a tenth of a percent." : `${WORDS[Number(tenths / 10n)]} percent.`;
  return `${tenths / 10n}.${tenths % 10n} percent.`;
}

/** Milliseconds as the verdict says them: "0.5 s", "2.2 s". */
export function secs(ms) {
  const t = Math.max(0, Math.round(Number(ms) / 100));
  return `${Math.trunc(t / 10)}.${t % 10} s`;
}

const ACTION = {
  admin: "The admin key lifted the exchange's own withdrawal limit, then emptied the account.",
  oracle: "A false price let the thief withdraw false profit.",
  resolver: "A rigged resolution let the thief collect winnings it never earned.",
};

const minutesWords = (m) => (m <= 1 ? "a minute" : m < 90 ? `${WORDS[m] ? WORDS[m].toLowerCase() : m} minutes` : `${Math.round(m / 60)} hours`);

/** Whether anything at all was paid (the thief's own stake included). */
const paidAny = (d) => (d.paid ?? 0n) > 0n;

/** What the books still credit an oracle thief with: its claim less every request that left the books. */
export function stillOwed(st) {
  const claim = st.steps.find((s) => s.step === "claim" && s.collateral !== undefined);
  if (!claim) return null;
  const asked = st.steps.filter((s) => s.kind === "payout" && !s.error).reduce((a, s) => a + (s.amount ?? 0n), 0n);
  const left = claim.collateral - asked;
  return left > 0n ? left : 0n;
}

/**
 * The verdict for one ship from its reduced state: `{ amount (BigInt, what
 * the venue lost), head ("Lost 20,000 USDC."), em ("Two percent."), body,
 * exact }`, or null before the totals. `budgetPerS`: the plain venue's
 * refill (base units a second), when known. `allowance`: when the vault's
 * hourly allowance was not full as the key turned, `{ minutes }` since the
 * last robbery and `binding` ("hour" | "day"). `nextDoor`: for the Bulkhead
 * ship, the ordinary ship's result `{ lost, emptied }` from the same key.
 * The body is at most three sentences; specific facts that do not fit are
 * returned in `more`, for the log's summary.
 *
 * What the plain venue's sentences rest on (programs/quay/src):
 * every withdrawal spends the venue's one budget, a trader's own deposit
 * included (lib.rs `withdraw` calls `spend_budget` on the whole amount;
 * state.rs `spend_budget`); nothing but the admin stops payouts: no freeze,
 * no guardian, and the budget refills by the second (math.rs `refill`);
 * the oracle key can post again whenever it likes on a perpetual, which
 * never resolves (lib.rs `post_price`, `resolve`: event markets only, once).
 */
export function verdict({ venue, key, st, budgetPerS = null, allowance = null, nextDoor = null }) {
  const d = st.done;
  if (!d) return null;
  const amount = d.stolen ?? lostOf(st);
  const exact = `${amount} base units`;
  const head = amount === 0n ? "Lost nothing." : `Lost ${whole(amount)} USDC.`;
  const txs = st.steps.filter((s) => s.signature).length;
  if (venue === "plain") {
    const emptied = d.vaultAfter === 0n;
    const last = [...st.steps].reverse().find((s) => s.kind === "payout");
    const spent = last?.error?.name === "BudgetExhausted";
    const perHour = budgetPerS !== null && budgetPerS > 0n ? `${whole(budgetPerS * 3600n)} USDC an hour` : null;
    if (emptied) return { amount, head, em: "All of it.", body: `${ACTION.admin} ${txs} transactions.`, exact, spent: false, more: [] };
    if (spent && key === "oracle") {
      // the limit held this time; nothing shuts the door, and the key can post another false price
      const refills = perHour ? `refills at ${perHour}` : "refills";
      return { amount, head, em: "So far.", body: `${ACTION.oracle} The exchange's limit held, and ${refills} with nothing to shut the door: while the key is stolen, the thief can come back for more.`, exact, spent: true, more: [] };
    }
    if (spent) {
      // past tense: the demo's janitor refills it while the other theft is still running
      const wait = perHour ? `, at ${perHour}` : "";
      return { amount, head, em: "Its limit ran out for everyone.", body: `${ACTION[key] ?? ""} The limit counts every withdrawal, deposits included, so honest traders wait while it refills${wait}.`.trim(), exact, spent: true, more: [] };
    }
    return { amount, head, em: amount === 0n ? "" : shareWords(amount, d.vaultBefore, d.vaultAfter), body: ACTION[key] ?? "", exact, spent: false, more: [] };
  }
  const cs = cells(amount, 0n, d.vaultBefore);
  const dry = dryCount(cs);
  const parts = [];
  const frozen = d.frozenSeenAt !== null && d.frozenSeenAt !== undefined;
  const before = d.frozenBeforeFirstPayout || (d.frozenAfterMs !== null && d.frozenAfterMs !== undefined && d.frozenAfterMs < 0);
  const first = paidAny(d) ? "payout" : "request";
  const rule = d.freeze?.rule === "price watch" ? "the price watch" : d.freeze?.rule === "outflow" ? "the outflow rule" : null;
  if (amount === 0n) {
    // what stopped it, from the data
    if (frozen && before) parts.push(`${rule ? `${rule[0].toUpperCase()}${rule.slice(1)} froze it` : "Frozen"} before any payout.`);
    else if (d.queued > 0n && d.cancelled >= d.queued) parts.push(`Every request${(d.deposited ?? 0n) > 0n ? " beyond its own stake" : ""} queued, and the guardian cancelled ${whole(d.cancelled)} USDC.`);
    else if (frozen) parts.push(`Frozen within ${secs(d.frozenAfterMs)} of the first ${first}.`);
  } else if (!frozen) parts.push(st.steps.some((s) => s.step === "pacing") ? "Not frozen: the thief took it slowly, under the guardian's thresholds." : "Not frozen.");
  // the specific facts, in this order; the body keeps as many as fit in three sentences
  const special = [];
  if (allowance) {
    const what = amount === 0n ? "nothing was left to take" : "this is what was left";
    special.push(allowance.binding === "day" ? `Earlier requests today, queued ones included, had used the vault's 5% for the day; ${what}.` : `The last robbery, ${minutesWords(allowance.minutes)} ago, had used the hourly 2%; ${what}.`);
  }
  // the ordinary ship lost less: say why, so nobody reads Bulkhead as the worse of the two
  if (nextDoor && !nextDoor.emptied && BigInt(nextDoor.lost ?? 0n) < amount) special.push("Next door lost less because its limit counts deposits too, honest ones included; here a deposit never waits.");
  if (st.steps.some((s) => s.step === "lift budget" && !s.error)) special.push("The key lifted the exchange's own limit in one transaction; the vault's takes at least 72 hours to loosen, in public.");
  const owed = key === "oracle" ? stillOwed(st) : null;
  const books = owed ? `Its books still credit the thief with ${whole(owed)} USDC of false profit; none of it has left the vault.` : null;
  // with the next-door sentence, the false profit goes to the log's summary
  const nextSaid = special.some((x) => x.startsWith("Next door"));
  if (books && !nextSaid) special.push(books);
  const room = Math.max(0, 2 - parts.length); // three sentences: what stopped it, the facts, the dry compartments
  parts.push(...special.slice(0, room));
  parts.push(special.length ? `${dry} compartment${dry === 1 ? "" : "s"} dry.` : `${dry} compartment${dry === 1 ? "" : "s"} dry, and your own deposit still withdraws.`);
  return { amount, head, em: amount === 0n ? "" : shareWords(amount, d.vaultBefore, d.vaultAfter), body: parts.join(" "), exact, spent: false, more: [...special.slice(room), ...(books && nextSaid ? [books] : [])] };
}

/** The freeze as the marker says it: "doors shut 1.8 s after the first payout" ("request" when nothing was paid). */
export function doorWords(d, { short = false } = {}) {
  if (!d || d.frozenSeenAt === null || d.frozenSeenAt === undefined) return null;
  if (d.frozenBeforeFirstPayout || (d.frozenAfterMs !== null && d.frozenAfterMs < 0)) return short ? "shut before any payout" : "doors shut before any payout";
  const first = paidAny(d) ? "payout" : "request";
  if (d.frozenAfterMs === null || d.frozenAfterMs === undefined) return "doors shut";
  if (short) return d.frozenAfterMs < 50 ? "doors shut at once" : `doors shut in ${secs(d.frozenAfterMs)}`;
  return d.frozenAfterMs < 50 ? `doors shut as the first ${first} landed` : `doors shut ${secs(d.frozenAfterMs)} after the first ${first}`;
}

/**
 * The caption while a theft runs: a sentence about the step in hand.
 * `{ head, body }`; on the plain ship a payout's head is the running loss
 * ("Taking 410,000 USDC…", the figure rolls), on the Bulkhead ship what the
 * vault did with the request.
 */
export function caption(venue, step, lost) {
  if (!step) return null;
  const o = step.outcome;
  if (step.kind === "payout") {
    const asked = whole(step.amount ?? 0n);
    if (step.error) return { head: `Asked for ${asked} USDC. Refused.`, body: step.error.name === "BudgetExhausted" ? "The exchange's own limit is spent." : `The program said ${step.error.name}.` };
    if (venue === "plain") return { head: "Taking", figure: lost, tail: " USDC…", body: `Asked for ${asked} USDC; paid at once.` };
    if (!o) return { head: `Asked for ${asked} USDC.`, body: "" };
    if (o.queued > 0n && o.backed + o.instant === 0n) return { head: `Asked for ${asked} USDC. Queued, not paid.`, body: "It waits in the public queue, where a guardian can cancel it." };
    if (o.queued > 0n) return { head: `Asked for ${asked} USDC. Part paid, part queued.`, body: `${whole(o.backed + o.instant)} paid, ${whole(o.queued)} waits in the public queue.` };
    if (o.backed > 0n && o.instant === 0n) return { head: `Asked for ${asked} USDC. Its own stake back.`, body: "A deposit leaves at once, whoever deposited it." };
    return { head: `Asked for ${asked} USDC. Paid ${whole(o.backed + o.instant)}.`, body: o.backed > 0n ? `${whole(o.backed)} of it the thief's own stake.` : "Within the vault's hourly allowance." };
  }
  const say = {
    thief: ["A thief makes a fresh account.", "Nothing has moved yet."],
    deposit: ["The thief deposits its stake.", "This part is the thief's own: it can always take it back."],
    "lift budget": ["The admin key lifts the exchange's own limit.", "One instruction, at once."],
    open: ["The thief goes long at the true price.", ""],
    buy: ["The thief buys the cheap side of a yes/no market.", ""],
    "false price": ["The oracle key posts a false price.", step.price ? `${dollars(step.price)} for SOL, about four times the real one.` : ""],
    close: ["The thief closes at the false price.", "The books now owe it a profit."],
    claim: ["The books owe the thief.", step.collateral !== undefined ? `${whole(step.collateral)} USDC, its stake and the false profit.` : ""],
    resolve: ["The resolver key names the winner.", "The thief's side."],
    settle: ["The thief's position settles.", ""],
    pacing: ["The thief paces itself.", "Small pieces, under the guardian's thresholds."],
    waiting: ["The thief waits.", ""],
    window: ["The thief's window ends.", ""],
  }[step.step];
  return say ? { head: say[0], body: say[1] } : { head: step.label, body: "" };
}

const dollars = (raw) => {
  const c = (BigInt(raw) + 5_000n) / 10_000n;
  return `$${(c / 100n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",")}.${(c % 100n).toString().padStart(2, "0")}`;
};

/**
 * Which of the limiter's two buckets binds now, and each one's room:
 * `{ short, long, capacity: { short, long }, binding: "hour" | "day" }`,
 * computed from the vault's own state as the program computes it.
 */
export function allowanceState(vault, balance, nowS) {
  const bal = BigInt(balance);
  const ref = emaUpdate(vault.refBalance, vault.refUpdatedS, bal, nowS, vault.refInitialized);
  const l = windowLowTouch(vault.low ?? { prev: 0n, cur: 0n, window: 0n }, bal, nowS, vault.refInitialized && vault.low !== undefined);
  let base = ref < bal ? ref : bal;
  const low = l.prev < l.cur ? l.prev : l.cur;
  if (low < base) base = low;
  const p = paramsFromConfig(vault.limits, base);
  const now = BigInt(nowS) * 1000n;
  const room = (tat, b) => {
    const t = BigInt(tat);
    const backlog = (t > now ? t : now) - now;
    const r = b.windowMs - backlog;
    return r <= 0n ? 0n : (r * b.capacity) / b.windowMs;
  };
  const short = room(vault.tatShortMs, p.short);
  const long = room(vault.tatLongMs, p.long);
  return { short, long, capacity: { short: p.short.capacity, long: p.long.capacity }, binding: long < short ? "day" : "hour" };
}

/** Why a key can take less than the full 2% now, said from the bucket that binds. */
export function allowanceReason(a, minutes, { shortPct = "2%", longPct = "5%" } = {}) {
  if (!a) return null;
  if (a.binding === "day") return `Earlier requests today, queued ones included, used the vault's ${longPct} for the day; it refills at ${longPct} a day.`;
  return `${minutes !== null && minutes !== undefined ? `The last robbery, ${minutes < 90 ? `${minutes} minute${minutes === 1 ? "" : "s"}` : `${Math.round(minutes / 60)} hours`} ago, used the hourly ${shortPct}` : `The hourly ${shortPct} is not full`}; it refills at ${shortPct} an hour.`;
}

/**
 * The limiter's burst when full (the short bucket's capacity) for a decoded
 * vault at `balance` and `nowS`, as the program computes it.
 */
export function burstCapacity(vault, balance, nowS) {
  const bal = BigInt(balance);
  const ref = emaUpdate(vault.refBalance, vault.refUpdatedS, bal, nowS, vault.refInitialized);
  const l = windowLowTouch(vault.low ?? { prev: 0n, cur: 0n, window: 0n }, bal, nowS, vault.refInitialized && vault.low !== undefined);
  let base = ref < bal ? ref : bal;
  const low = l.prev < l.cur ? l.prev : l.cur;
  if (low < base) base = low;
  return paramsFromConfig(vault.limits, base).short.capacity;
}

/**
 * What a stolen key can take of what isn't its own, as shares of the vault: at
 * once (the burst), within an hour and within a day if no guardian stops it.
 * G1 (docs/03 §2.4): each bucket's burst plus its refill over the time,
 * min(C_s·(W_s+T)/W_s, C_l·(W_l+T)/W_l), for limits as the vault stores them.
 */
export function limitShares(L) {
  const s = Number(L.shortBps), l = Number(L.longBps), ws = Number(L.shortWindowS), wl = Number(L.longWindowS);
  const bps = (t) => Math.min((s * (ws + t)) / ws, (l * (wl + t)) / wl);
  const pct = (b) => `${Number((b / 100).toFixed(2))}%`;
  return { now: pct(bps(0)), hour: pct(bps(3600)), day: pct(bps(86_400)) };
}

/** The plain ship's note: its balance, and what a key can take. */
export const plainNote = (custody) => `${whole(custody)} USDC · a key can take all of it`;

/** The Bulkhead ship's note: its balance, and what a key can take right now. */
export function bulkheadNote(balance, availableNow, recording = false) {
  return recording ? `${whole(balance)} USDC · in the recording, a key could take ${whole(availableNow)}` : `${whole(balance)} USDC · a key can take ${whole(availableNow)} right now`;
}

/** Whether the hourly allowance is short of full (by more than a whole USDC). */
export const allowanceShort = (availableNow, capacity) => capacity !== null && capacity !== undefined && BigInt(availableNow) + 1_000_000n < BigInt(capacity);

/** FIG. "380 days": one dot a day from flows.json's days, the days with a queued payout marked. */
export function dots(flows) {
  const queued = new Map();
  for (const q of flows.queued ?? []) queued.set(q.date, [...(queued.get(q.date) ?? []), q]);
  return flows.days.map(([date, n, out, backed, unbacked]) => ({ date, n, out: BigInt(out), backed: BigInt(backed), unbacked: BigInt(unbacked), queued: queued.get(date) ?? [] }));
}
