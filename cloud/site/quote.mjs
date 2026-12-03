// What a trade will do, before it is signed, with the venue's own arithmetic
// (cloud/lib/quay.mjs, math.rs in BigInt): the margin it needs, the free
// collateral after, the liquidation price, what a yes/no position costs and
// pays. The booking of a trade follows state.rs `trade` step by step.

import { KIND, ONE, pnl, initialMargin, blendedEntry, freeCollateral, notional } from "../lib/quay.mjs";

const abs = (x) => (x < 0n ? -x : x);

/** The trader's positions with their markets' prices, as `freeCollateral` takes them. */
export function positionsOf(trader, markets, override = {}) {
  return (trader?.positions ?? [])
    .filter((p) => p.size !== 0n)
    .map((p) => {
      const m = markets.get(p.market);
      if (!m) throw new Error(`no market ${p.market} for an open position`);
      return { market: p.market, kind: m.kind, size: p.size, entry: p.entry, price: override[p.market] ?? m.price, maxLeverage: m.maxLeverage };
    });
}

/**
 * The trader after `delta` on `marketId` at `price` (state.rs `trade`):
 * `{ trader, needsMargin, realized }`, or `{ problem }` (the program's error name).
 */
export function applyTrade(trader, marketId, price, delta, pool = null) {
  if (delta === 0n) return { problem: "ZeroAmount" };
  const t = { collateral: trader?.collateral ?? 0n, positions: (trader?.positions ?? Array.from({ length: 4 }, () => ({ market: 0, size: 0n, entry: 0n }))).map((p) => ({ ...p })) };
  let slot = t.positions.findIndex((p) => p.size !== 0n && p.market === marketId);
  if (slot < 0) slot = t.positions.findIndex((p) => p.size === 0n);
  if (slot < 0) return { problem: "TooManyPositions" };
  const { size: s0, entry: e0 } = t.positions[slot];
  const s1 = s0 + delta;
  const reduces = s0 !== 0n && s0 > 0n !== delta > 0n;
  let realized = 0n;
  if (reduces) {
    const closed = abs(delta) < abs(s0) ? abs(delta) : abs(s0);
    realized = pnl(s0 > 0n, closed, e0, price);
    if (realized === null) return { problem: "Overflow" };
    if (realized >= 0n) {
      if (pool !== null && pool < realized) return { problem: "PoolExhausted" };
      t.collateral += realized;
    } else {
      t.collateral -= abs(realized) < t.collateral ? abs(realized) : t.collateral;
    }
  }
  const flipped = s0 !== 0n && s1 !== 0n && s0 > 0n !== s1 > 0n;
  let entry;
  let needsMargin;
  if (s1 === 0n) [entry, needsMargin] = [0n, false];
  else if (s0 === 0n || flipped) [entry, needsMargin] = [price, true];
  else if (reduces) [entry, needsMargin] = [e0, false];
  else {
    entry = blendedEntry(s0 > 0n, abs(s0), e0, abs(delta), price);
    if (entry === null) return { problem: "Overflow" };
    needsMargin = true;
  }
  t.positions[slot] = s1 === 0n ? { market: 0, size: 0n, entry: 0n } : { market: marketId, size: s1, entry };
  return { trader: t, needsMargin, realized };
}

/**
 * The price of `marketId` at which the trader becomes liquidatable, the
 * other markets at their prices: the highest such price below the current one
 * for a net long, the lowest above it for a net short; null when there is none
 * (or for an event market, which is never liquidated).
 */
export function liquidationPrice(trader, markets, marketId) {
  const m = markets.get(marketId);
  const pos = trader.positions.find((p) => p.size !== 0n && p.market === marketId);
  if (!m || !pos || m.kind !== KIND.perp) return null;
  const at = (price) => {
    const r = freeCollateral(trader.collateral, positionsOf(trader, markets, { [marketId]: price }));
    return r === null ? null : r.liquidatable;
  };
  const long = pos.size > 0n;
  if (long) {
    // liquidatable at p is monotone: true up to the liquidation price, false above it
    if (!at(1n)) return null;
    let lo = 1n; // liquidatable
    let hi = m.price; // assume not liquidatable now
    if (at(hi)) return hi;
    while (hi - lo > 1n) {
      const mid = (lo + hi) / 2n;
      if (at(mid)) lo = mid;
      else hi = mid;
    }
    return lo;
  }
  let lo = m.price; // not liquidatable now
  if (at(lo)) return lo;
  let hi = lo * 2n;
  for (let i = 0; i < 64 && !at(hi); i++) hi *= 2n;
  if (!at(hi)) return null;
  while (hi - lo > 1n) {
    const mid = (lo + hi) / 2n;
    if (at(mid)) hi = mid;
    else lo = mid;
  }
  return hi;
}

/**
 * A perpetual trade of `size` (base units of the underlying; sign: long +,
 * short −) at the market's price: the margin the position needs, the
 * account's margin after, the liquidation price, and whether the program
 * will accept it (`problem`: its error name, else null).
 */
export function perpQuote({ trader, markets, marketId, size, pool = null }) {
  const m = markets.get(marketId);
  const price = m.price;
  const before = freeCollateral(trader?.collateral ?? 0n, positionsOf(trader, markets));
  const applied = applyTrade(trader, marketId, price, size, pool);
  if (applied.problem) return { price, problem: applied.problem, before };
  const after = freeCollateral(applied.trader.collateral, positionsOf(applied.trader, markets));
  const pos = applied.trader.positions.find((p) => p.size !== 0n && p.market === marketId) ?? null;
  const positionMargin = pos ? initialMargin(KIND.perp, pos.size, price, m.maxLeverage) : 0n;
  const problem = after === null ? "Overflow" : applied.needsMargin && after.equity < after.required ? "InsufficientMargin" : null;
  return {
    price,
    leverage: m.maxLeverage,
    notional: notional(size, price),
    margin: initialMargin(KIND.perp, size, price, m.maxLeverage),
    positionMargin,
    position: pos,
    realized: applied.realized,
    needsMargin: applied.needsMargin,
    before,
    after,
    liquidation: pos && !problem ? liquidationPrice(applied.trader, markets, marketId) : null,
    problem,
  };
}

/**
 * A yes/no purchase spending `spend` (USDC base units) on `side` ("yes" or
 * "no") at the market's price: the shares, what it holds as margin, what it
 * gains if right and loses if wrong, and whether the program will accept it.
 */
export function eventQuote({ trader, markets, marketId, side, spend, pool = null }) {
  const m = markets.get(marketId);
  const price = m.price;
  const unit = side === "yes" ? price : ONE - price;
  if (unit === 0n) return { price, problem: "InvalidPrice" };
  const shares = (spend * ONE) / unit;
  if (shares === 0n) return { price, shares, problem: "ZeroAmount" };
  const delta = side === "yes" ? shares : -shares;
  const cost = initialMargin(KIND.event, delta, price, m.maxLeverage);
  const ifRight = pnl(side === "yes", shares, price, side === "yes" ? ONE : 0n);
  const ifWrong = pnl(side === "yes", shares, price, side === "yes" ? 0n : ONE);
  const applied = applyTrade(trader, marketId, price, delta, pool);
  if (applied.problem) return { price, shares, cost, ifRight, ifWrong, problem: applied.problem };
  const after = freeCollateral(applied.trader.collateral, positionsOf(applied.trader, markets));
  const problem = after === null ? "Overflow" : applied.needsMargin && after.equity < after.required ? "InsufficientMargin" : null;
  return { price, unit, shares, delta, cost, ifRight, ifWrong, after, problem };
}

/** Each open position with its unrealized profit or loss at its market's price now. */
export function positionRows(trader, markets) {
  return positionsOf(trader, markets).map((p) => {
    const m = markets.get(p.market);
    return {
      ...p,
      name: m.name,
      resolved: m.status === 1,
      long: p.size > 0n,
      pnl: pnl(p.size > 0n, abs(p.size), p.entry, p.price),
      liquidation: p.kind === KIND.perp ? liquidationPrice(trader, markets, p.market) : null,
    };
  });
}
