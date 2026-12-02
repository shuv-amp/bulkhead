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
//
// Samples run on their own timer (`start`), every `priceWatchEveryS`, not
// when the loop passes: a loop slowed by a freeze, cancels or a slow
// endpoint used to set the watch's pace, and on a local validator a second
// confirming sample came 5 s after the first with `priceWatchEveryS` 1. One
// sample at a time, never overlapping; the timer never keeps the process
// alive on its own, and `stop` clears it.

import { PYTH_RECEIVERS } from "../lib/pyth.mjs";

/** `priceWatchEveryS` and `priceWatchTimeoutMs` when the config sets none. */
export const PRICE_WATCH_EVERY_S = 5;
export const PRICE_WATCH_TIMEOUT_MS = 5_000;

/** `run()`'s outcome within `ms`: `{ value }` or `{ error }`; it never throws or waits longer. */
export function bounded(run, ms, what) {
  let timer;
  const late = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ error: `${what}: no answer within ${ms} ms` }), ms);
    timer.unref?.();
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
 * Samples every `everyMs`, one at a time, in the background. `start()` runs
 * them on a timer; `take(nowMs)` returns the newest finished sample not taken
 * yet (or null), and never waits. Without `start()` (and as a backstop with
 * it) `take` starts the next sample when one is due. A sample is `{ accounts:
 * Map(address -> { owner, bytes } | null | undefined), errors: Map(address
 * -> why), startedMs, finishedMs }` (undefined: not read), and never rejects:
 * a failure is in it. `readAccount(address, owner)` resolves to the account
 * or null; the guardian reads with that owner, so a wrong one fails there too.
 */
export class PriceSampler {
  /** `timers`: { setTimeout, clearTimeout } (the tests count them). */
  constructor(watches, { readAccount, everyMs = PRICE_WATCH_EVERY_S * 1000, timeoutMs = PRICE_WATCH_TIMEOUT_MS, timers = globalThis }) {
    this.timers = timers;
    this.reads = priceWatchReads(watches);
    this.readAccount = readAccount;
    this.everyMs = everyMs;
    this.timeoutMs = timeoutMs;
    this.nextAtMs = 0;
    this.inflight = null;
    this.done = null;
    this.running = false;
    this.timer = null;
    this.samples = 0;
  }
  take(nowMs = Date.now()) {
    const done = this.done;
    this.done = null;
    this.kick(nowMs);
    return done;
  }
  /** Starts a sample if one is due and none is running; returns the one running, if any. */
  kick(nowMs = Date.now()) {
    if (!this.inflight && nowMs >= this.nextAtMs) {
      this.nextAtMs = nowMs + this.everyMs;
      const startedMs = Date.now();
      this.samples += 1;
      this.inflight = this.sample()
        .then((s) => { this.done = { ...s, startedMs, finishedMs: Date.now() }; }, (e) => { this.done = { accounts: new Map(), errors: new Map([...this.reads.keys()].map((a) => [a, `the sample failed: ${String(e?.message ?? e).slice(0, 200)}`])), startedMs, finishedMs: Date.now() }; })
        .finally(() => { this.inflight = null; });
    }
    return this.inflight;
  }
  /**
   * Samples on a timer from now on: one when due, the next `everyMs` after
   * it started, or as soon as it finishes if it took longer. The timer is
   * unref'd: it never keeps the process alive on its own.
   */
  start() {
    if (this.running) return this;
    this.running = true;
    const arm = () => {
      if (!this.running || this.timer) return;
      this.timer = this.timers.setTimeout(() => {
        this.timer = null;
        if (!this.running) return;
        this.kick(Date.now());
        // The next one is armed once this one is over: never two at once.
        Promise.resolve(this.inflight).then(arm, arm);
      }, Math.max(0, this.nextAtMs - Date.now()));
      this.timer.unref?.();
    };
    arm();
    return this;
  }
  /** Stops the timer; resolves once a sample still running has finished. */
  async stop() {
    this.running = false;
    if (this.timer) this.timers.clearTimeout(this.timer);
    this.timer = null;
    await this.inflight;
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
