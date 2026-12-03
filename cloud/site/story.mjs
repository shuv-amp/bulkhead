// What the first screen says and draws, from a theft's reduced state
// (timeline.mjs): the water in each ship, the verdict sentences, the labels.
// Pure: no DOM. Every sentence is built from the figures the service sent;
// a figure it did not send is not said.

import { emaUpdate, windowLowTouch, paramsFromConfig } from "../lib/limits.mjs";

export const COMPARTMENTS = 50; // each 2% of the vault before the theft
export const BREACH = 24; // the compartment a breach opens, as the mock draws it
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
 * The Bulkhead ship's compartments: each is `before / n`; water fills them
 * from the breach towards the bow (then from the stern), a partly filled
 * one to its share; the queued amount outlines the compartments after the
 * wet ones. Returns n cells `{ wet: 0..1, queued: boolean }`.
 */
export function cells(lost, queued, before, { n = COMPARTMENTS, from = BREACH } = {}) {
  const out = Array.from({ length: n }, () => ({ wet: 0, queued: false }));
  const b = big(before) ?? 0n;
  if (b <= 0n) return out;
  const order = [...Array.from({ length: n - from }, (_, i) => from + i), ...Array.from({ length: from }, (_, i) => i)];
  // in units of a millionth of a compartment, so a part fills exactly
  const per = (x) => ((big(x) ?? 0n) * BigInt(n) * 1_000_000n) / b;
  let wet = per(lost);
  let k = 0;
  while (wet > 0n && k < n) {
    const take = wet > 1_000_000n ? 1_000_000n : wet;
    out[order[k]].wet = Number(take) / 1_000_000;
    wet -= take;
    if (take === 1_000_000n) k++;
    else break;
  }
  let q = per(queued);
  let j = out[order[k]]?.wet > 0 && out[order[k]].wet < 1 ? k + 1 : k;
  while (q > 0n && j < n) {
    out[order[j]].queued = true;
    q -= 1_000_000n;
    j++;
  }
  return out;
}

/** The dry compartments: those with no water at all. */
export const dryCount = (cs) => cs.filter((c) => c.wet === 0).length;

/** The left and right edges (compartment indexes) of the wet run, or of the breach compartment when dry. */
export function wetSpan(cs, from = BREACH) {
  const wet = cs.map((c, i) => (c.wet > 0 ? i : -1)).filter((i) => i >= 0);
  if (!wet.length) return [from, from];
  return [Math.min(...wet), Math.max(...wet)];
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
  oracle: "A false price let the thief close at a profit and withdraw it.",
  resolver: "A rigged resolution let the thief collect its winnings.",
};

/**
 * The verdict for one ship from its reduced state: `{ amount (BigInt, what
 * the venue lost), head ("Lost 20,000 USDC."), em ("Two percent."), body,
 * exact }`, or null before the totals. `budgetPerS`: the plain venue's
 * refill (BigInt, base units a second), when known.
 */
export function verdict({ venue, key, st, budgetPerS = null, n = COMPARTMENTS }) {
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
    let body = ACTION[key] ?? "";
    if (emptied) body = `${ACTION.admin} ${txs} transactions.`;
    else if (spent) {
      const rate = budgetPerS !== null && budgetPerS > 0n ? `, ${whole(budgetPerS * 3600n)} USDC an hour` : "";
      body = `${body} Its withdrawal limit is now spent: everyone else is refused until it refills${rate}.`;
    }
    return { amount, head, em: amount === 0n ? "" : shareWords(amount, d.vaultBefore, d.vaultAfter), body, exact };
  }
  const cs = cells(amount, 0n, d.vaultBefore, { n });
  const dry = dryCount(cs);
  const dryWords = `${dry} compartment${dry === 1 ? "" : "s"} dry`;
  let body;
  const rule = d.freeze?.rule === "price watch" ? "the price watch" : d.freeze?.rule === "outflow" ? "the outflow rule" : null;
  if (d.frozenSeenAt !== null && d.frozenSeenAt !== undefined) {
    if (d.frozenBeforeFirstPayout || (d.frozenAfterMs !== null && d.frozenAfterMs < 0)) body = `Frozen before the first payout${rule ? `, by ${rule}` : ""}. ${dryWords}.`;
    else if (d.frozenAfterMs !== null && d.frozenAfterMs !== undefined) body = `${d.frozenAfterMs < 50 ? "Frozen as the first payout landed" : `Frozen within ${secs(d.frozenAfterMs)} of the first payout`}. ${dryWords}, and your own deposit still withdraws.`;
    else body = `Frozen. ${dryWords}, and your own deposit still withdraws.`;
  } else if (st.steps.some((s) => s.step === "pacing")) body = `Not frozen: the thief took it slowly, under the guardian's thresholds. ${dryWords}.`;
  else body = `Not frozen. ${dryWords}.`;
  return { amount, head, em: amount === 0n ? (d.frozenBeforeFirstPayout ? "Frozen first." : "") : shareWords(amount, d.vaultBefore, d.vaultAfter), body, exact };
}

/** The freeze as the marker line says it: "doors shut in 0.5 s", measured from the first payout. */
export function doorWords(d) {
  if (!d || d.frozenSeenAt === null || d.frozenSeenAt === undefined) return null;
  if (d.frozenBeforeFirstPayout || (d.frozenAfterMs !== null && d.frozenAfterMs < 0)) return "doors shut before the first payout";
  if (d.frozenAfterMs === null || d.frozenAfterMs === undefined) return "doors shut";
  return d.frozenAfterMs < 50 ? "doors shut as the first payout landed" : `doors shut ${secs(d.frozenAfterMs)} after the first payout`;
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

/** The Bulkhead ship's note: what a thief could take right now. */
export function bulkheadNote(availableNow, capacity, shortBps) {
  const a = big(availableNow) ?? 0n;
  if (capacity !== null && capacity !== undefined && a >= BigInt(capacity) && shortBps) return `${whole(a)} USDC, ${Number(shortBps) / 100}%`;
  return `a thief could take ${whole(a)} USDC right now`;
}

/** FIG. "380 days": one dot a day from flows.json's days, the days with a queued payout marked. */
export function dots(flows) {
  const queued = new Map();
  for (const q of flows.queued ?? []) queued.set(q.date, [...(queued.get(q.date) ?? []), q]);
  return flows.days.map(([date, n, out, backed, unbacked]) => ({ date, n, out: BigInt(out), backed: BigInt(backed), unbacked: BigInt(unbacked), queued: queued.get(date) ?? [] }));
}
