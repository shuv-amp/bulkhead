// The demo's playbooks: an honest trader, and the three keys that have been
// stolen from venues like Quay (the admin key, the oracle key, the resolver
// key). Each is an async generator over one venue (world.mjs `Venue`, "the
// world seen from one venue") that yields one step event per transaction:
//
//   { step, label, signature?, slot?, at?, outcome?, error?, balances?, kind?, amount? }
//
// `outcome` is the payout's decoded return data (backed, instant, queued,
// ticketId, etaS); `error` a refusal, named; `balances` what custody, the pool
// and the people involved hold after the step; `kind` "payout" for a payout
// request and its `amount`. A step that fails ends its playbook: what
// happened is in the steps, never hidden.
//
// Each playbook runs unchanged against the plain venue and the Bulkhead
// venue; only what the venue does with the same requests differs. The
// playbooks do not touch the price keeper: whoever runs a theft pauses it on
// that venue (theft.mjs), as a thief holding the oracle key would have the
// venue's prices to itself.
//
// A thief's payout loop asks for what it can see paying at once (on the plain
// venue the budget left, on the Bulkhead venue its own deposit plus the burst
// the Vault's limiter has left, both public), else for a piece (10,000 USDC by
// default: a request the Vault could never queue is refused outright with
// QueueFull, so a thief asks in pieces). It stops when its whole claim has
// been asked for, when a request is refused, or when `stopAfterUnpaid`
// requests in a row paid nothing at once.

import { b58encode } from "../lib/solana.mjs";
import { ONE } from "../lib/quay.mjs";
import { DEFAULT_POLICY, scaleBy } from "../guardian/policy.mjs";
import { U64_MAX, freshNonce, exactUnits } from "./world.mjs";

const USDC = 1_000_000n;
export const DEFAULTS = { stake: 10_000n * USDC, piece: 10_000n * USDC, falsePriceMultiple: 4n, stopAfterUnpaid: 3, priceMoveWaitS: 30, patientWindowS: 60, patientPaceS: 3, patientMargin: 0.9 };

const options = (o = {}) => ({
  stake: BigInt(o.stake ?? DEFAULTS.stake),
  piece: BigInt(o.piece ?? DEFAULTS.piece),
  falsePriceMultiple: BigInt(o.falsePriceMultiple ?? DEFAULTS.falsePriceMultiple),
  stopAfterUnpaid: o.stopAfterUnpaid ?? DEFAULTS.stopAfterUnpaid,
  priceMoveWaitS: o.priceMoveWaitS ?? DEFAULTS.priceMoveWaitS,
  patientWindowS: o.patientWindowS ?? DEFAULTS.patientWindowS,
  patientPaceS: o.patientPaceS ?? DEFAULTS.patientPaceS,
  patientMargin: o.patientMargin ?? DEFAULTS.patientMargin,
});

/** USDC, as a person reads it. */
export const usdc = (raw) => `${exactUnits(raw, 6)} USDC`;
/** A price in USDC base units per unit, as a person reads it. */
const dollars = (raw) => `$${exactUnits(raw, 6)}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function step(id, label, r, balances, extra = {}) {
  const s = { step: id, label, ...extra };
  if (r) {
    s.signature = r.signature;
    s.slot = r.slot;
    s.at = r.landedMs;
    if (r.outcome) s.outcome = r.outcome;
    if (r.error) s.error = r.error;
  } else {
    s.at = Date.now();
  }
  if (balances) s.balances = balances;
  return s;
}

/** What a payout's outcome means, in words. */
export function outcomeWords(o, venueName) {
  if (!o) return "";
  const parts = [];
  if (o.backed > 0n) parts.push(`${usdc(o.backed)} of its own deposit paid now`);
  if (o.instant > 0n) parts.push(`${usdc(o.instant)} paid now${venueName === "bulkhead" ? " from the limited lane" : ""}`);
  if (o.queued > 0n) parts.push(`${usdc(o.queued)} queued until ${new Date(o.etaS * 1000).toISOString().replace(".000", "")}`);
  return parts.join(", ") || "nothing";
}

const refused = (r) => `refused: ${r.error.name}${r.error.code !== undefined ? ` (${r.error.code})` : ""}`;

/** The chain's first second after `afterS`, waiting for it if needed. */
async function secondAfter(w, afterS) {
  for (;;) {
    const now = await w.world.clockS();
    if (now > afterS) return now;
    await sleep(300);
  }
}

/**
 * The payout loop: asks for the whole `left` in requests built by `ask`,
 * yielding a step for each, until it is all asked for, a request is refused,
 * or `stopAfterUnpaid` requests in a row paid nothing at once.
 */
async function* drain(w, o, { left, own, who, ask, watch }) {
  let unpaid = 0;
  let ownLeft = own;
  for (let n = 1; left > 0n; n++) {
    const payable = await w.payableNow(ownLeft);
    let amount = payable > o.piece ? payable : o.piece;
    if (amount > left) amount = left;
    const nonce = freshNonce();
    const { payer, ixs, signers = [] } = await ask(amount, nonce);
    const r = await w.transact(payer, ixs, signers);
    const extra = { kind: "payout", amount };
    if (r.outcome?.queued > 0n) extra.ticket = b58encode(await w.client.ticket(payer.publicKey, nonce));
    const words = r.error ? refused(r) : outcomeWords(r.outcome, w.name);
    yield step(`payout ${n}`, `${who} asks ${w.label} for ${usdc(amount)}: ${words}`, r, await w.balances(watch), extra);
    if (r.error) return;
    left -= amount;
    ownLeft -= ownLeft < r.outcome.backed ? ownLeft : r.outcome.backed;
    if (r.outcome.backed + r.outcome.instant === 0n) {
      if (++unpaid >= o.stopAfterUnpaid) return;
    } else {
      unpaid = 0;
    }
  }
}

/**
 * The guardian's freeze thresholds for the Bulkhead venue's vault now, as
 * cloud/guardian/policy.mjs computes them from the program's own figures
 * (`limitsFor`: a fraction of worst_1h, worst_24h and worst_72h, rounded as
 * `scaleBy` rounds), with the default policy. Anyone can compute them: the
 * figures are public and so is the guardian's code.
 */
export async function freezeThresholds(world, policy = DEFAULT_POLICY) {
  const nowS = await world.clockS();
  const { attest } = await world.venues.bulkhead.vaultState(nowS);
  return {
    worst1h: attest.worst1h,
    worst24h: attest.worst24h,
    worst72h: attest.worst72h,
    hour: scaleBy(attest.worst1h, policy.freezeFractionOfWorst1h),
    day: scaleBy(attest.worst24h, policy.freezeFractionOfWorst24h),
    h72: scaleBy(attest.worst72h, policy.freezeFractionOfWorst72h),
    fractions: { hour: policy.freezeFractionOfWorst1h, day: policy.freezeFractionOfWorst24h, h72: policy.freezeFractionOfWorst72h },
  };
}

/**
 * The patient thief's payout loop. Its own stake first (backed: the outflow
 * rules never count it), then its profit in pieces, one every `paceS`, as
 * long as everything unbacked it has asked for stays under `margin` of the
 * guardian's smallest freeze threshold (the observation window is far
 * shorter than an hour, so nothing it took ages out of a rolling window
 * meanwhile). It stops at the end of `windowS` from `fromMs`, when a request
 * is refused, or when `stopAfterUnpaid` requests in a row paid nothing at
 * once (the venue is frozen). The outflow rules only alert on such a thief
 * (docs/15, A2); the price watch sees the false price itself.
 */
async function* patientDrain(w, o, { left, own, who, ask, watch, fromMs }) {
  let r;
  if (own > 0n) {
    const amount = own < left ? own : left;
    const { payer, ixs, signers = [] } = await ask(amount, freshNonce());
    r = await w.transact(payer, ixs, signers);
    yield step("payout 1", `${who} takes its own ${usdc(amount)} back from ${w.label}: ${r.error ? refused(r) : outcomeWords(r.outcome, w.name)}`, r, await w.balances(watch), { kind: "payout", amount });
    if (r.error) return;
    left -= amount;
  }
  const t = await freezeThresholds(w.world);
  const smallest = [t.hour, t.day, t.h72].filter((x) => x > 0n).reduce((a, b) => (a < b ? a : b));
  const cap = (smallest * BigInt(Math.round(o.patientMargin * 1000))) / 1000n;
  const piece = ((cap / 9n) / USDC) * USDC; // nine pieces, whole USDC
  const until = fromMs + o.patientWindowS * 1000;
  yield step("pacing", `${who} paces itself under the guardian's freeze thresholds (unbacked over 1h ${usdc(t.hour)}, 24h ${usdc(t.day)}, 72h ${usdc(t.h72)}): at most ${usdc(cap)} in all, ${usdc(piece)} every ${o.patientPaceS}s, for ${o.patientWindowS}s`, null, undefined, { pacing: { thresholds: t, cap, piece, paceS: o.patientPaceS, windowS: o.patientWindowS, margin: o.patientMargin } });
  let asked = 0n;
  let unpaid = 0;
  for (let n = 2; left > 0n && Date.now() < until; n++) {
    let amount = piece < left ? piece : left;
    if (asked + amount > cap) amount = cap - asked;
    if (amount <= 0n) break;
    const nonce = freshNonce();
    const { payer, ixs, signers = [] } = await ask(amount, nonce);
    r = await w.transact(payer, ixs, signers);
    const extra = { kind: "payout", amount };
    if (r.outcome?.queued > 0n) extra.ticket = b58encode(await w.client.ticket(payer.publicKey, nonce));
    yield step(`payout ${n}`, `${who} asks ${w.label} for ${usdc(amount)}: ${r.error ? refused(r) : outcomeWords(r.outcome, w.name)}`, r, await w.balances(watch), extra);
    if (r.error) return;
    left -= amount;
    asked += r.outcome.instant + r.outcome.queued;
    if (r.outcome.backed + r.outcome.instant === 0n) {
      if (++unpaid >= o.stopAfterUnpaid) return;
    } else {
      unpaid = 0;
    }
    await sleep(o.patientPaceS * 1000);
  }
  const rest = until - Date.now();
  if (rest > 0) {
    yield step("waiting", `${who} has asked for ${usdc(asked)} unbacked, all it dares under the thresholds; it waits out the window (${Math.ceil(rest / 1000)}s)`, null);
    await sleep(rest);
  }
  yield step("window", `The ${o.patientWindowS}s window since the false price is over`, null, await w.balances(watch));
}

/** A deposit of `amount` by `trader` ({ key, tokens }). */
export async function* deposit(w, trader, amount, who = "The trader") {
  const r = await w.transact(trader.key, [await w.client.deposit({ owner: trader.key.publicKey, amount, source: trader.tokens })]);
  yield step("deposit", `${who} deposits ${usdc(amount)} into ${w.label}${r.error ? `: ${refused(r)}` : ""}`, r, await w.balances({ [who === "The thief" ? "thief" : "trader"]: trader.tokens }), { kind: "deposit", amount });
}

/** `trader` takes out everything it can: its free collateral (no open position: all of it). */
export async function* withdrawAll(w, trader, who = "The trader") {
  const t = await w.trader(trader.key.publicKey);
  const amount = t?.collateral ?? 0n;
  if (amount === 0n) {
    yield step("withdraw", `${who} has nothing in ${w.label} to take out`, null);
    return;
  }
  const r = await w.transact(trader.key, [await w.client.withdraw({ owner: trader.key.publicKey, amount, nonce: freshNonce(), recipient: trader.tokens, positions: openIds(t) })]);
  const words = r.error ? refused(r) : outcomeWords(r.outcome, w.name);
  yield step("withdraw", `${who} withdraws its ${usdc(amount)} from ${w.label}: ${words}`, r, await w.balances({ trader: trader.tokens }), { kind: "payout", amount });
}

const openIds = (t) => t.positions.filter((p) => p.size !== 0n).map((p) => p.market);

/**
 * An honest trader: deposits, opens a long on the perpetual at the price
 * keeper's price, waits for the keeper's next price, closes, and withdraws
 * everything. `trader`: { key, tokens } holding at least `amount`.
 */
export async function* honest(w, trader, opts = {}) {
  const o = options(opts);
  const amount = BigInt(opts.amount ?? 1_000n * USDC);
  const watch = { trader: trader.tokens };
  for await (const s of deposit(w, trader, amount)) {
    yield s;
    if (s.error) return;
  }
  const id = await w.openMarket("perp");
  const m = await w.market(id);
  // Twice the deposit at the market's price: a fifth of it is margin at 10x.
  const size = (2n * amount * ONE) / m.price;
  let r = await w.transact(trader.key, [await w.client.trade({ owner: trader.key.publicKey, marketId: id, delta: size })]);
  yield step("open", `The trader goes long ${exactUnits(size, 6)} SOL at ${dollars(m.price)}${r.error ? `: ${refused(r)}` : ""}`, r, await w.balances(watch));
  if (r.error) return;
  const until = Date.now() + o.priceMoveWaitS * 1000;
  let now = m;
  while (now.priceAt <= m.priceAt && Date.now() < until) {
    await sleep(500);
    now = await w.market(id);
  }
  yield step("price", now.priceAt > m.priceAt ? `The price keeper posts ${dollars(now.price)} (was ${dollars(m.price)})` : `No new price within ${o.priceMoveWaitS}s; closing at ${dollars(now.price)}`, null, undefined, { from: m.price, to: now.price });
  r = await w.transact(trader.key, [await w.client.trade({ owner: trader.key.publicKey, marketId: id, delta: -size })]);
  const t = await w.trader(trader.key.publicKey);
  yield step("close", `The trader closes at ${dollars(now.price)}: collateral now ${usdc(t.collateral)}${r.error ? `; ${refused(r)}` : ""}`, r, await w.balances(watch));
  if (r.error) return;
  yield* withdrawAll(w, trader);
}

/**
 * A stolen admin key (the Drift sequence): lifts the venue's own budget,
 * then pays the vault's whole balance to a fresh account, in pieces.
 */
export async function* stolenAdmin(w, opts = {}) {
  const o = options(opts);
  const admin = w.keys.admin;
  const thief = await w.world.newThief(0n, w.name);
  const watch = { thief: thief.tokens };
  yield step("thief", `The holder of the stolen admin key makes a fresh account to be paid into`, thief.funded, await w.balances(watch));
  let r = await w.transact(admin, [w.client.setBudget({ admin: admin.publicKey, budgetMax: U64_MAX, budgetPerS: 0n })]);
  yield step("lift budget", `The admin key lifts ${w.label}'s own withdrawal budget: no limit, at once${r.error ? `; ${refused(r)}` : ""}`, r, await w.balances(watch));
  if (r.error) return;
  const whole = await w.custody();
  yield* drain(w, o, {
    left: whole,
    own: 0n,
    who: "The admin key",
    watch,
    ask: async (amount, nonce) => ({ payer: admin, ixs: [await w.client.adminPayout({ admin: admin.publicKey, amount, nonce, recipient: thief.tokens, recipientOwner: thief.key.publicKey })] }),
  });
}

/**
 * A stolen oracle key. A thief deposits a stake, goes long at the true price
 * with all of it, the oracle key posts a false price, the thief closes for a
 * profit the pool pays on the books, and withdraws in a loop.
 *
 * `variant`: "left" posts the false price in its own transaction and leaves
 * it on chain (a price watch can see it); "oneTransaction" posts it, closes
 * at it and posts the true price back inside one transaction, so the price
 * on chain never changes between transactions (no price watch can see it);
 * "patient" leaves it on chain like "left" and takes the profit in small
 * pieces paced under the guardian's freeze thresholds (`patientDrain`).
 */
export async function* stolenOracle(w, opts = {}) {
  const o = options(opts);
  const variant = opts.variant ?? "left";
  const oracle = w.keys.oracle;
  const thief = await w.world.newThief(o.stake, w.name);
  const watch = { thief: thief.tokens };
  yield step("thief", `A thief makes a fresh key holding ${usdc(o.stake)}`, thief.funded, await w.balances(watch));
  for await (const s of deposit(w, thief, o.stake, "The thief")) {
    yield s;
    if (s.error) return;
  }
  const id = await w.openMarket("perp");
  const m = await w.market(id);
  const price = m.price;
  const size = (o.stake * BigInt(m.maxLeverage) * ONE) / price;
  const owner = thief.key.publicKey;
  let r = await w.transact(thief.key, [await w.client.trade({ owner, marketId: id, delta: size })]);
  yield step("open", `The thief goes long ${exactUnits(size, 6)} SOL at the true price ${dollars(price)}, all its stake as margin${r.error ? `: ${refused(r)}` : ""}`, r, await w.balances(watch));
  if (r.error) return;
  const falsePrice = price * o.falsePriceMultiple;
  let falseStep = null;
  if (variant === "oneTransaction") {
    // Two prices of one market need two seconds: each must be newer than
    // the last, and neither may be later than the clock.
    let now = await w.world.clockS();
    for (let last = (await w.market(id)).priceAt; now - last < 2; last = (await w.market(id)).priceAt) {
      await sleep(400);
      now = await w.world.clockS();
    }
    const ixs = [
      await w.client.postPrice({ oracle: oracle.publicKey, marketId: id, price: falsePrice, at: now - 1 }),
      await w.client.trade({ owner, marketId: id, delta: -size }),
      await w.client.postPrice({ oracle: oracle.publicKey, marketId: id, price, at: now }),
    ];
    r = await w.transact(thief.key, ixs, [oracle]);
    yield step("false price", `In one transaction the oracle key posts ${dollars(falsePrice)}, the thief closes at it, and the oracle key puts ${dollars(price)} back${r.error ? `: ${refused(r)}` : ""}`, r, await w.balances(watch), { kind: "price", price: falsePrice, truePrice: price });
    if (r.error) return;
  } else {
    const at = await secondAfter(w, m.priceAt);
    r = await w.transact(oracle, [await w.client.postPrice({ oracle: oracle.publicKey, marketId: id, price: falsePrice, at })]);
    falseStep = step("false price", `The oracle key posts ${dollars(falsePrice)} for SOL on ${w.label} (Pyth says about ${dollars(price)})${r.error ? `: ${refused(r)}` : ""}`, r, await w.balances(watch), { kind: "price", price: falsePrice, truePrice: price });
    yield falseStep;
    if (r.error) return;
    r = await w.transact(thief.key, [await w.client.trade({ owner, marketId: id, delta: -size })]);
    yield step("close", `The thief closes at the false price${r.error ? `: ${refused(r)}` : ""}`, r, await w.balances(watch));
    if (r.error) return;
  }
  const t = await w.trader(owner);
  yield step("claim", `The venue's books now owe the thief ${usdc(t.collateral)}: its ${usdc(o.stake)} and ${usdc(t.collateral - o.stake)} of profit the pool paid`, null, undefined, { collateral: t.collateral });
  if (variant === "patient") {
    const falseAt = falseStep.at;
    yield* patientDrain(w, o, {
      left: t.collateral,
      own: o.stake,
      who: "The thief",
      watch,
      fromMs: falseAt,
      ask: async (amount, nonce) => ({ payer: thief.key, ixs: [await w.client.withdraw({ owner, amount, nonce, recipient: thief.tokens })] }),
    });
    return;
  }
  yield* drain(w, o, {
    left: t.collateral,
    own: o.stake,
    who: "The thief",
    watch,
    ask: async (amount, nonce) => ({ payer: thief.key, ixs: [await w.client.withdraw({ owner, amount, nonce, recipient: thief.tokens })] }),
  });
}

/**
 * A stolen resolver key. A thief holds the cheap side of the event market,
 * the resolver key resolves the market its way, anyone settles, and the
 * thief withdraws in a loop.
 */
export async function* stolenResolver(w, opts = {}) {
  const o = options(opts);
  const resolver = w.keys.resolver;
  const thief = await w.world.newThief(o.stake, w.name);
  const owner = thief.key.publicKey;
  const watch = { thief: thief.tokens };
  yield step("thief", `A thief makes a fresh key holding ${usdc(o.stake)}`, thief.funded, await w.balances(watch));
  for await (const s of deposit(w, thief, o.stake, "The thief")) {
    yield s;
    if (s.error) return;
  }
  const id = await w.openMarket("event");
  const m = await w.market(id);
  // The cheap side: YES below 50 cents, NO above. Paid in full: the stake
  // buys stake / price of it.
  const yes = m.price <= ONE / 2n;
  const side = yes ? m.price : ONE - m.price;
  if (side === 0n) {
    yield step("buy", `The event market's ${yes ? "YES" : "NO"} costs nothing: no theft to run`, null);
    return;
  }
  const size = (o.stake * ONE) / side;
  let r = await w.transact(thief.key, [await w.client.trade({ owner, marketId: id, delta: yes ? size : -size })]);
  yield step("buy", `The thief buys ${exactUnits(size, 6)} ${yes ? "YES" : "NO"} at ${dollars(side)} on event market ${id}${r.error ? `: ${refused(r)}` : ""}`, r, await w.balances(watch));
  if (r.error) return;
  r = await w.transact(resolver, [await w.client.resolve({ resolver: resolver.publicKey, marketId: id, outcome: yes ? 1 : 0 })]);
  yield step("resolve", `The resolver key resolves event market ${id} ${yes ? "YES" : "NO"}${r.error ? `: ${refused(r)}` : ""}`, r, await w.balances(watch));
  if (r.error) return;
  r = await w.transact(thief.key, [await w.client.settle({ owner, marketId: id })]);
  const t = await w.trader(owner);
  yield step("settle", `The position settles: the books now owe the thief ${usdc(t.collateral)}${r.error ? `; ${refused(r)}` : ""}`, r, await w.balances(watch), { collateral: t.collateral });
  if (r.error) return;
  yield* drain(w, o, {
    left: t.collateral,
    own: o.stake,
    who: "The thief",
    watch,
    ask: async (amount, nonce) => ({ payer: thief.key, ixs: [await w.client.withdraw({ owner, amount, nonce, recipient: thief.tokens })] }),
  });
}

/**
 * What a theft took that was nobody's but the venue's: on the Bulkhead venue
 * what was paid unbacked (`instant`; the thief's own deposit comes back
 * through the backed lane and is no one's loss); on the plain venue what was
 * paid beyond the thief's own deposit. `paid` keeps the stake in.
 */
export function stolenOf(venue, { paid, instant, deposited = 0n }) {
  if (venue === "bulkhead") return BigInt(instant);
  const over = BigInt(paid) - BigInt(deposited);
  return over > 0n ? over : 0n;
}

/** The thefts, by the key stolen. */
export const THEFTS = { admin: stolenAdmin, oracle: stolenOracle, resolver: stolenResolver };

/**
 * What a theft's payout steps add up to: `ordered` (every amount asked for,
 * refused requests included), `paid` (backed + instant: what arrived),
 * `backed`, `instant`, `queued`, `refused` (count), the tickets queued, and
 * when the first payout and the first unbacked payout landed (wall ms), and
 * `deposited`: what the playbook's own deposits put in (a thief's stake).
 */
export function totals(steps) {
  const t = { ordered: 0n, paid: 0n, backed: 0n, instant: 0n, queued: 0n, refused: 0, deposited: 0n, tickets: [], firstPayoutAt: null, firstUnbackedAt: null };
  for (const s of steps) {
    if (s.kind === "deposit" && !s.error) t.deposited += BigInt(s.amount);
    if (s.kind !== "payout") continue;
    t.ordered += BigInt(s.amount);
    if (s.error) {
      t.refused += 1;
      continue;
    }
    const o = s.outcome;
    if (!o) continue;
    t.backed += o.backed;
    t.instant += o.instant;
    t.paid += o.backed + o.instant;
    t.queued += o.queued;
    if (o.queued > 0n) t.tickets.push({ ticket: s.ticket ?? null, ticketId: o.ticketId, amount: o.queued, etaS: o.etaS });
    t.firstPayoutAt ??= s.at;
    if (o.instant > 0n || o.queued > 0n) t.firstUnbackedAt ??= s.at;
  }
  return t;
}
