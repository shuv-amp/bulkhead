#!/usr/bin/env node
// The demo's bots: the price keeper, the janitor and the faucet. The demo
// service (server.mjs) runs all three; the end-to-end run uses them too.
//
//   node cloud/demo/bots.mjs janitor <config.json> [plain|bulkhead]
//
// runs the janitor once after a theft, by hand (if the service stopped in
// the middle of one, say). It prints one JSON line per step.
//
// The price keeper reads Pyth's on-chain SOL/USD price feed account through
// the RPC (cloud/lib/pyth.mjs; public Hermes now needs a key) and posts it to
// the perpetual market of both venues every few seconds, and a fixed price to
// the event market before it ages. Each post is stamped with the chain's own
// clock and only when that is later than the market's last price: the
// program refuses a price that is not strictly newer, or later than the
// clock. While a theft runs on a venue the keeper leaves it alone (a thief
// holding the oracle key has the prices to itself) and posts the true price
// again as soon as the theft is over.
//
// The janitor puts a venue back the way it was after a theft, so the next
// visitor robs a fresh one. Its decisions are `janitorPlan`, a pure function
// of what the chain shows; `janitor` carries them out.
//
// On the guardian keys. The janitor holds two guardian keys and, after a
// theft on the Bulkhead venue, signs an unfreeze with both once the guardian
// has frozen the venue and cancelled every ticket, then resets the limiter's
// backlog (one guardian key; it never grants more than an empty bucket). It
// does nothing else with them: it ejects no one, moves no funds, cancels no
// ticket. A demo venue holding its own guardian quorum is not how a real
// venue is run. On a real venue each guardian key is on its own host, under
// its own operator (docs/07 §6), and an unfreeze is a quorum of people
// deciding the incident is over; here it is a script, because the demo's
// incidents are its own.

import { readFileSync } from "node:fs";
import { key, b58encode } from "../lib/solana.mjs";
import { readPriceUpdate, PYTH_RECEIVERS } from "../lib/pyth.mjs";
import { budgetLeft, KIND } from "../lib/quay.mjs";
import { U64_MAX, VENUES, jsonText, exactUnits } from "./world.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// --- the price keeper ---------------------------------------------------------

/**
 * A Pyth price as a venue price (USDC base units per unit: exponent -6),
 * rounded down; null for a price that is not positive.
 */
export function venuePrice(update) {
  const p = BigInt(update.price);
  if (p <= 0n) return null;
  const e = update.expo + 6;
  return e >= 0 ? p * 10n ** BigInt(e) : p / 10n ** BigInt(-e);
}

/**
 * The time to stamp a new price with, or null: the chain's clock, when it is
 * later than the market's last price (the program refuses a price stamped at
 * or before the last one, or later than the clock).
 */
export function postTime(priceAtS, chainNowS) {
  return chainNowS > priceAtS ? chainNowS : null;
}

/**
 * Whether the keeper posts to a market now: a perpetual on every tick (its
 * price follows Pyth's), an event market once half its `maxAgeS` has passed
 * or when its price is not the configured one. Never on a resolved market.
 */
export function keeperShouldPost(market, chainNowS, { kind, price }) {
  if (!market || market.status !== 0) return false;
  if (postTime(market.priceAt, chainNowS) === null) return false;
  if (kind === "perp") return true;
  return market.price !== price || chainNowS - market.priceAt >= Math.floor(market.maxAgeS / 2);
}

export class PriceKeeper {
  /**
   * `pyth`: { account, feedId } of a Pyth price feed account. `everyS`: how
   * often it posts. `eventPrice`: the event markets' price (USDC base units,
   * at most 1,000,000). `maxPythAgeS`: an older Pyth price is not posted.
   */
  constructor(world, { pyth, everyS = 5, eventPrice = 100_000n, maxPythAgeS = 120, log = () => {} }) {
    this.world = world;
    this.pyth = pyth;
    this.everyMs = everyS * 1000;
    this.eventPrice = BigInt(eventPrice);
    this.maxPythAgeS = maxPythAgeS;
    this.log = log;
    this.paused = new Set();
    this.running = false;
    this.last = new Map();
    /** Per venue, the post in flight: posts to one venue never overlap. */
    this.inflight = new Map();
  }
  /** Runs `fn` after whatever this keeper is posting to `name`, never beside it. */
  serial(name, fn) {
    const prev = this.inflight.get(name) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(fn);
    this.inflight.set(name, next.catch(() => {}));
    return next;
  }
  /** Pyth's price now, read as the guardian reads it: owner, Full verification, feed, age. */
  async truePrice(chainNowS = null) {
    const a = await this.world.rpc.account(this.pyth.account, "confirmed", { owner: PYTH_RECEIVERS });
    if (!a) throw new Error(`no Pyth price feed account at ${this.pyth.account}`);
    const { update, problem } = readPriceUpdate(a.bytes);
    if (problem) throw new Error(`the Pyth account ${problem}`);
    const want = String(this.pyth.feedId).toLowerCase().replace(/^0x/, "");
    if (update.feedId !== want) throw new Error(`the Pyth account is feed ${update.feedId}, not ${want}`);
    const now = chainNowS ?? (await this.world.clockS());
    const age = now - Number(update.publishTime);
    if (age > this.maxPythAgeS) throw new Error(`Pyth's price is ${age}s old, past ${this.maxPythAgeS}s: not posted`);
    const price = venuePrice(update);
    if (price === null) throw new Error(`Pyth's price is ${update.price}, not positive`);
    return { price, publishTime: Number(update.publishTime), conf: update.conf, expo: update.expo };
  }
  /**
   * Posts what is due on one venue, in one transaction; `force` posts every
   * open market. Posts to one venue run one at a time: two in the same second
   * would be refused (PriceOutOfOrder).
   */
  postVenue(name, opts = {}) {
    return this.serial(name, () => this.post(name, opts));
  }
  async post(name, { force = false } = {}) {
    if (!force && this.paused.has(name)) return null;
    const v = this.world.venues[name];
    const [markets, nowS] = await Promise.all([v.markets(), this.world.clockS()]);
    const truth = await this.truePrice(nowS);
    const ixs = [];
    const posted = [];
    for (const kind of ["perp", "event"]) {
      const id = await v.openMarket(kind, markets);
      if (id === null) continue;
      const m = markets.get(id);
      const price = kind === "perp" ? truth.price : this.eventPrice;
      const at = postTime(m.priceAt, nowS);
      if (at === null || !(force || keeperShouldPost(m, nowS, { kind, price }))) continue;
      ixs.push(await v.client.postPrice({ oracle: this.world.keys.oracle.publicKey, marketId: id, price, at }));
      posted.push({ market: id, kind, price, at });
    }
    if (!ixs.length) return null;
    const r = await v.transact(this.world.keys.oracle, ixs);
    if (r.error) throw new Error(`posting to ${v.label} was refused: ${r.error.name}`);
    this.last.set(name, { posted, signature: r.signature });
    return { signature: r.signature, posted };
  }
  async tick() {
    for (const name of VENUES) {
      if (this.paused.has(name)) continue;
      try {
        await this.postVenue(name);
      } catch (e) {
        this.log({ level: "warn", bot: "keeper", venue: name, msg: e.message });
      }
    }
  }
  start() {
    if (this.running) return this;
    this.running = true;
    this.loop = (async () => {
      while (this.running) {
        const t0 = Date.now();
        await this.tick();
        await sleep(Math.max(0, this.everyMs - (Date.now() - t0)));
      }
    })();
    return this;
  }
  async stop() {
    this.running = false;
    await this.loop;
  }
  /**
   * Leaves a venue alone (a theft is running on it). Resolves once a post
   * already on its way to that venue has landed or failed: after that the
   * venue's prices are the thief's.
   */
  async pause(name) {
    this.paused.add(name);
    await (this.inflight.get(name) ?? Promise.resolve());
  }
  /** Back to work on a venue, posting the true price at once. */
  async resume(name) {
    this.paused.delete(name);
    for (let i = 0; i < 10; i++) {
      try {
        return await this.postVenue(name, { force: true });
      } catch (e) {
        this.log({ level: "warn", bot: "keeper", venue: name, msg: `re-posting the true price: ${e.message}` });
        await sleep(1000);
      }
    }
    return null;
  }
}

// --- the janitor ------------------------------------------------------------------

/**
 * What the janitor does to one venue, from a snapshot of it (`janitorSnapshot`)
 * and the venue as configured (`target`: { keys: { admin, oracle, resolver },
 * pool, budgetMax, budgetPerS }). Pure. In order:
 *
 *   wait            Bulkhead: tickets are pending. While the venue is frozen
 *                   the guardian cancels them; the janitor never does, and
 *                   does nothing else until they are gone.
 *   setKeys         a venue key is not the configured one (a playbook rotated it)
 *   sweep           a thief's token account holds tokens: back to the house
 *   poolDeposit     the pool is below its configured size: the house deposits
 *                   the difference (`mint` of it from the mint authority)
 *   coverDeficit    plain: the books promise more than the plain vault holds
 *                   (a stolen admin key took the traders' collateral too):
 *                   test tokens minted straight into the plain vault
 *   setBudget       the budget is not the configured one, or (after a theft)
 *                   it is spent: set again, which refills it
 *   newEventMarket  no open event market (a resolver key resolved it)
 *   unfreeze        after a theft, Bulkhead: frozen, nothing pending: a
 *                   quorum of two guardian keys
 *   resetBacklog    after a theft, Bulkhead: the limiter holds a backlog past
 *                   "just emptied" (the queued requests reserved it); a reset
 *                   clamps it to an empty bucket, which refills at its rate
 *
 * Unfreezing and resetting happen only `afterTheft`: a freeze the service did
 * not cause is left for people to look at.
 */
export function janitorPlan(s, target, { afterTheft = false } = {}) {
  const bulkhead = s.custody === "bulkhead";
  if (bulkhead && s.pendingTickets > 0) {
    const frozen = s.frozenUntil > s.nowS;
    return [{ type: "wait", why: frozen ? `${s.pendingTickets} ticket(s) still pending: the guardian cancels them while the venue is frozen` : `${s.pendingTickets} ticket(s) pending and the venue is not frozen: the guardian has not acted` }];
  }
  const plan = [];
  const k = target.keys;
  if (s.keys.admin !== k.admin || s.keys.oracle !== k.oracle || s.keys.resolver !== k.resolver) plan.push({ type: "setKeys", admin: s.keys.admin });
  let house = BigInt(s.houseTokens);
  for (const l of s.loot) {
    if (BigInt(l.amount) <= 0n) continue;
    plan.push({ type: "sweep", owner: l.owner, from: l.tokens, amount: BigInt(l.amount) });
    house += BigInt(l.amount);
  }
  let pool = BigInt(s.pool);
  let held = BigInt(s.held);
  const want = BigInt(target.pool);
  if (pool < want) {
    const amount = want - pool;
    plan.push({ type: "poolDeposit", amount, mint: amount > house ? amount - house : 0n });
    pool += amount;
    held += amount;
  }
  if (!bulkhead) {
    const deficit = pool + BigInt(s.collateralTotal) - held;
    if (deficit > 0n) plan.push({ type: "coverDeficit", amount: deficit });
  }
  const max = BigInt(target.budgetMax);
  const perS = BigInt(target.budgetPerS);
  if (BigInt(s.budgetMax) !== max || BigInt(s.budgetPerS) !== perS || (afterTheft && max !== U64_MAX && BigInt(s.budgetLeft) < max)) plan.push({ type: "setBudget", budgetMax: max, budgetPerS: perS });
  if (!s.eventOpen) plan.push({ type: "newEventMarket" });
  if (bulkhead && afterTheft) {
    if (s.frozenUntil > s.nowS) plan.push({ type: "unfreeze" });
    const nowMs = BigInt(s.nowS) * 1000n;
    if (BigInt(s.tatShortMs) > nowMs + BigInt(s.shortWindowS) * 1000n || BigInt(s.tatLongMs) > nowMs + BigInt(s.longWindowS) * 1000n) plan.push({ type: "resetBacklog" });
  }
  return plan;
}

/** What `janitorPlan` reads, from the chain. */
export async function janitorSnapshot(world, name) {
  const v = world.venues[name];
  const nowS = await world.clockS();
  const venue = await v.venue();
  const markets = await v.markets(venue.marketCount);
  const loot = [];
  for (const [owner, t] of world.thieves) {
    if (t.venue !== name) continue;
    const amount = await world.tokenBalance(t.tokens);
    if (amount > 0n) loot.push({ owner, tokens: t.tokens, amount });
  }
  const s = {
    custody: name,
    nowS,
    keys: { admin: venue.admin, oracle: venue.oracle, resolver: venue.resolver },
    pool: venue.pool,
    collateralTotal: venue.collateralTotal,
    budgetMax: venue.budgetMax,
    budgetPerS: venue.budgetPerS,
    budgetLeft: budgetLeft(venue, nowS),
    eventOpen: (await v.openMarket("event", markets)) !== null,
    marketCount: venue.marketCount,
    houseTokens: await world.tokenBalance(world.houseTokens),
    loot,
  };
  if (name === "plain") {
    s.held = await v.custody();
    return s;
  }
  const { protocol, vault, balance } = await v.vaultState(nowS);
  Object.assign(s, {
    held: balance - vault.queuedAmount - vault.cancelled,
    frozenUntil: protocol.frozenUntil,
    pendingTickets: vault.pendingTickets,
    tatShortMs: vault.tatShortMs,
    tatLongMs: vault.tatLongMs,
    shortWindowS: vault.limits.shortWindowS,
    longWindowS: vault.limits.longWindowS,
  });
  return s;
}

/** A venue's configured keys and sizes, from the demo config. */
export function venueTarget(world, name) {
  const c = world.cfg.venues[name];
  return {
    keys: { admin: world.keys.admin.address, oracle: world.keys.oracle.address, resolver: world.keys.resolver.address },
    pool: BigInt(c.pool),
    budgetMax: BigInt(c.budgetMax),
    budgetPerS: BigInt(c.budgetPerS),
  };
}

/**
 * Carries out `janitorPlan` on one venue, yielding a step for each action:
 * `{ step, label, signature?, error? }`. Waits (up to `waitS`) while the plan
 * says to; then does what does not need the wait to be over.
 */
export async function* janitor(world, name, { afterTheft = true, waitS = 120, pollMs = 2_000 } = {}) {
  const v = world.venues[name];
  const target = venueTarget(world, name);
  let s = await janitorSnapshot(world, name);
  let plan = janitorPlan(s, target, { afterTheft });
  const until = Date.now() + waitS * 1000;
  let said = false;
  while (plan[0]?.type === "wait" && Date.now() < until) {
    if (!said) yield { step: "wait", label: `The janitor waits on ${v.label}: ${plan[0].why}` };
    said = true;
    await sleep(pollMs);
    s = await janitorSnapshot(world, name);
    plan = janitorPlan(s, target, { afterTheft });
  }
  if (plan[0]?.type === "wait") {
    yield { step: "gave up", label: `The janitor gave up waiting on ${v.label} after ${waitS}s: ${plan[0].why}. It leaves the venue as it is.`, error: { name: "StillPending" } };
    return;
  }
  if (!plan.length) {
    yield { step: "clean", label: `${v.label[0].toUpperCase()}${v.label.slice(1)} needs nothing` };
    return;
  }
  for (const a of plan) {
    const r = await act(world, v, a, s);
    yield { step: a.type, label: r.label, signature: r.signature, slot: r.slot, error: r.error ?? undefined, at: Date.now() };
    if (r.error) return;
  }
}

async function act(world, v, a, s) {
  const k = world.keys;
  const c = v.client;
  const done = (label, r) => ({ label: r?.error ? `${label}: refused (${r.error.name})` : label, signature: r?.signature, slot: r?.slot, error: r?.error });
  switch (a.type) {
    case "setKeys": {
      const holder = a.admin === k.admin.address ? k.admin : world.thieves.get(a.admin)?.key;
      if (!holder) return { label: `The venue's admin is ${a.admin}, a key the demo does not hold: the keys cannot be put back`, error: { name: "UnknownAdmin" } };
      const r = await v.transact(holder, [c.setKeys({ admin: holder.publicKey, newAdmin: k.admin.publicKey, oracle: k.oracle.publicKey, resolver: k.resolver.publicKey })]);
      return done(`The janitor puts ${v.label}'s admin, oracle and resolver keys back`, r);
    }
    case "sweep": {
      const thief = world.thieves.get(a.owner);
      const r = await world.transact(thief.key, [world.transferIx(a.from, world.houseTokens, thief.key.publicKey, a.amount)]);
      return done(`The janitor sweeps the thief's ${fmt(a.amount)} back to the house`, r);
    }
    case "poolDeposit": {
      const ixs = [];
      if (a.mint > 0n) ixs.push(world.mintToIx(world.houseTokens, a.mint));
      ixs.push(await c.poolDeposit({ house: k.house.publicKey, amount: a.amount, source: world.houseTokens }));
      const r = await v.transact(k.house, ixs, a.mint > 0n ? [k.mintAuthority] : []);
      return done(`The house deposits ${fmt(a.amount)} into ${v.label}'s pool${a.mint > 0n ? ` (${fmt(a.mint)} of it new test tokens)` : ""}`, r);
    }
    case "coverDeficit": {
      const r = await world.transact(k.payer, [world.mintToIx(c.plainVault, a.amount)], [k.mintAuthority]);
      return done(`The books of ${v.label} promise ${fmt(a.amount)} more than its vault holds: the janitor mints that much into it`, r);
    }
    case "setBudget": {
      const r = await v.transact(k.admin, [c.setBudget({ admin: k.admin.publicKey, budgetMax: a.budgetMax, budgetPerS: a.budgetPerS })]);
      return done(a.budgetMax === U64_MAX ? `The janitor sets ${v.label}'s own budget back to none` : `The janitor sets ${v.label}'s budget back to ${fmt(a.budgetMax)}, refilling over ${a.budgetMax / (a.budgetPerS || 1n)}s`, r);
    }
    case "newEventMarket": {
      const id = s.marketCount;
      const now = await world.clockS();
      const eventPrice = BigInt(world.cfg.eventPrice ?? 100_000);
      const ixs = [
        await c.createMarket({ payer: k.payer.publicKey, admin: k.admin.publicKey, id, kind: KIND.event, maxLeverage: 0, maxAgeS: world.cfg.eventMaxAgeS ?? 60 }),
        await c.postPrice({ oracle: k.oracle.publicKey, marketId: id, price: eventPrice, at: now }),
      ];
      const r = await v.transact(k.payer, ixs, [k.admin, k.oracle]);
      return done(`The janitor opens event market ${id} on ${v.label}`, r);
    }
    case "unfreeze": {
      const [g1, g2] = k.guardians;
      if (!g1 || !g2) return { label: "The demo holds fewer than two guardian keys: it cannot unfreeze", error: { name: "NoQuorum" } };
      const r = await world.transact(g1, [world.vc.unfreeze([g1.publicKey, g2.publicKey])], [g2]);
      return done(`Two guardian keys unfreeze ${v.label} (the guardian has cancelled every ticket)`, r);
    }
    case "resetBacklog": {
      const g = k.guardians[0];
      const r = await world.transact(g, [world.vc.resetBacklog(c.vault, g.publicKey)]);
      return done(`A guardian key resets the limiter's backlog to an empty bucket: the burst refills over the next hour`, r);
    }
    default:
      return { label: `unknown action ${a.type}`, error: { name: "UnknownAction" } };
  }
}

/** USDC to the base unit, as the playbooks and the site write it. */
const fmt = (raw) => `${exactUnits(raw, 6)} USDC`;

// --- the faucet ---------------------------------------------------------------------

/** Whether `owner` may have the faucet now: once per `perOwnerS`. Pure. */
export function faucetAllowed(last, owner, nowMs, perOwnerS) {
  const at = last.get(owner);
  if (at == null || nowMs - at >= perOwnerS * 1000) return { ok: true };
  return { ok: false, retryAfterS: Math.ceil((at + perOwnerS * 1000 - nowMs) / 1000) };
}

export class Faucet {
  constructor(world, { usdc = 10_000_000_000n, lamports = 50_000_000n, perOwnerS = 3_600 } = {}) {
    this.world = world;
    this.usdc = BigInt(usdc);
    this.lamports = BigInt(lamports);
    this.perOwnerS = perOwnerS;
    this.last = new Map();
  }
  /** Test USDC and a little SOL to `owner` (base58), creating its token account. */
  async give(owner, nowMs = Date.now()) {
    const who = b58encode(key(owner));
    const allowed = faucetAllowed(this.last, who, nowMs, this.perOwnerS);
    if (!allowed.ok) return { refused: `this owner had the faucet less than ${this.perOwnerS / 60} minutes ago`, retryAfterS: allowed.retryAfterS };
    // Marked before sending, so two requests at once do not both pass.
    this.last.set(who, nowMs);
    try {
      const r = await this.world.fund(who, { usdc: this.usdc, lamports: this.lamports });
      // `sol` for reading, `lamports` exact (a decimal string in JSON).
      return { signature: r.signature, usdc: this.usdc, sol: Number(this.lamports) / 1e9, lamports: this.lamports, tokens: r.tokens };
    } catch (e) {
      this.last.delete(who);
      throw e;
    }
  }
}

// --- by hand --------------------------------------------------------------------------

if (import.meta.url === `file://${process.argv[1]}`) {
  const [what, configPath, only] = process.argv.slice(2);
  if (what !== "janitor" || !configPath) {
    console.error("usage: node cloud/demo/bots.mjs janitor <config.json> [plain|bulkhead]");
    process.exit(2);
  }
  const { loadConfig, refuseMainnet } = await import("./server.mjs");
  const cfg = loadConfig(JSON.parse(readFileSync(configPath, "utf8")));
  const { openWorld } = await import("./world.mjs");
  const world = await openWorld(cfg);
  await refuseMainnet(world.rpc, cfg.cluster);
  for (const name of only ? [only] : VENUES) {
    for await (const s of janitor(world, name, { afterTheft: true })) console.log(jsonText({ venue: name, ...s }));
  }
}
