// The price watch's reads (config.priceWatch): each watched account and its
// Pyth price feed account, through the guardian's own RPC, each read only as
// the program that must own it owns it. The decisions are in policy.mjs
// (`priceWatchCheck`); this file only fetches.
//
// Nothing here is on the guardian's critical path. A sample (every account)
// runs in the background, each read bounded in time, and the loop takes the
// last finished one when it passes by: a read that hangs or fails costs the
// loop nothing, and every other rule goes on exactly as before. What a
// sample could not get is said in the sample, and the policy reads it as
// blindness, never as a reason to freeze.

import { PYTH_RECEIVERS } from "../lib/pyth.mjs";

/** `priceWatchEveryS` and `priceWatchTimeoutMs` when the config sets none. */
export const PRICE_WATCH_EVERY_S = 5;
export const PRICE_WATCH_TIMEOUT_MS = 5_000;

/** `run()`'s outcome within `ms`: `{ value }` or `{ error }`; it never throws or waits longer. */
export function bounded(run, ms, what) {
  let timer;
  const late = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ error: `${what}: no answer within ${ms} ms` }), ms);
  });
  const work = Promise.resolve()
    .then(run)
    .then((value) => ({ value }), (e) => ({ error: `${what}: ${String(e?.message ?? e).slice(0, 200)}` }));
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

/** Every account the watches read, once each, with the owner it must have. */
export function priceWatchReads(watches) {
  const reads = new Map();
  for (const w of watches) {
    if (!reads.has(w.account)) reads.set(w.account, w.owner);
    if (!reads.has(w.reference.account)) reads.set(w.reference.account, PYTH_RECEIVERS);
  }
  return reads;
}

/**
 * Samples every `everyMs`, one at a time, in the background. `take(nowMs)`
 * returns the newest finished sample not taken yet (or null) and starts the
 * next when it is due: it never waits. A sample is `{ accounts:
 * Map(address -> { owner, bytes } | null | undefined), errors: Map(address
 * -> why) }` (undefined: not read), and never rejects: a failure is in it.
 * `readAccount(address, owner)` resolves to the account or null; the
 * guardian reads with that owner, so a wrong one fails there too.
 */
export class PriceSampler {
  constructor(watches, { readAccount, everyMs = PRICE_WATCH_EVERY_S * 1000, timeoutMs = PRICE_WATCH_TIMEOUT_MS }) {
    this.reads = priceWatchReads(watches);
    this.readAccount = readAccount;
    this.everyMs = everyMs;
    this.timeoutMs = timeoutMs;
    this.nextAtMs = 0;
    this.inflight = null;
    this.done = null;
  }
  take(nowMs = Date.now()) {
    const done = this.done;
    this.done = null;
    if (!this.inflight && nowMs >= this.nextAtMs) {
      this.nextAtMs = nowMs + this.everyMs;
      this.inflight = this.sample()
        .then((s) => { this.done = s; }, (e) => { this.done = { accounts: new Map(), errors: new Map([...this.reads.keys()].map((a) => [a, `the sample failed: ${String(e?.message ?? e).slice(0, 200)}`])) }; })
        .finally(() => { this.inflight = null; });
    }
    return done;
  }
  async sample() {
    const entries = [...this.reads];
    const got = await Promise.all(entries.map(([address, owner]) => bounded(() => this.readAccount(address, owner), this.timeoutMs, "RPC")));
    const accounts = new Map();
    const errors = new Map();
    entries.forEach(([address], i) => {
      accounts.set(address, got[i].error ? undefined : got[i].value ?? null);
      if (got[i].error) errors.set(address, got[i].error);
    });
    return { accounts, errors };
  }
}
