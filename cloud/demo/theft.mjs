// One theft, start to finish, as the demo service streams it and the
// end-to-end run records it: the price keeper leaves the venue alone, the
// playbook runs, the freeze is watched for (Bulkhead venue), the guardian's
// cancels are waited for, the keeper posts the true price again, the totals
// are counted, and the janitor puts the venue back.
//
// Yields `{ type: "step", ...playbookStep }` per playbook step, then
// `{ type: "done", totals }`, then `{ type: "janitor", ...step }` per janitor
// step. The totals are measured, never assumed: what was asked for, what
// arrived, what queued, what the guardian cancelled, and when the venue was
// first seen frozen relative to the first payout and to a false price.

import { b58decode, b58encode, decodeVault } from "../lib/solana.mjs";
import { readFileSync, existsSync } from "node:fs";
import { THEFTS, totals, stolenOf } from "./playbooks.mjs";
import { janitor } from "./bots.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Polls the Bulkhead venue's protocol every `everyMs` from now on and
 * remembers when it is first seen frozen (wall ms) and until when.
 */
export function watchFreeze(venue, { everyMs = 250 } = {}) {
  const w = { seenAt: null, until: null, wasFrozen: null, stopped: false };
  w.done = (async () => {
    while (!w.stopped) {
      try {
        const f = await venue.frozen();
        if (w.wasFrozen === null) w.wasFrozen = f.frozen;
        if (f.frozen && w.seenAt === null) {
          w.seenAt = Date.now();
          w.until = f.until;
        }
      } catch {
        // one failed read is no answer; the next one is
      }
      if (w.seenAt !== null) return;
      await sleep(everyMs);
    }
  })();
  w.stop = async () => {
    w.stopped = true;
    await w.done;
  };
  /** Waits up to `ms` more for the freeze. */
  w.wait = async (ms) => {
    const until = Date.now() + ms;
    while (w.seenAt === null && Date.now() < until) await sleep(100);
    return w.seenAt;
  };
  return w;
}

/**
 * The freeze transaction on the protocol since `sinceSlot`: the Vault's
 * instruction 12, found among the protocol account's recent signatures.
 */
export async function findFreeze(world, sinceSlot) {
  const protocol = world.vc.protocol;
  const sigs = await world.rpc.call("getSignaturesForAddress", [b58encodeKey(protocol), { limit: 100, commitment: "confirmed" }]).catch(() => []);
  const candidates = sigs.filter((s) => !s.err && s.slot >= sinceSlot).reverse();
  for (const s of candidates) {
    const tx = await world.transaction(s.signature);
    const keys = tx?.transaction?.message?.accountKeys ?? [];
    for (const ix of tx?.transaction?.message?.instructions ?? []) {
      if (keys[ix.programIdIndex] !== world.vaultProgram) continue;
      if (b58decode(ix.data)[0] === 12) return { signature: s.signature, slot: s.slot, blockTime: tx.blockTime, signer: keys[0] };
    }
  }
  return null;
}

const b58encodeKey = (k) => (typeof k === "string" ? k : b58encode(k));

/** The guardian rule a freeze reason names: "price watch" or "outflow". */
export const freezeRuleOf = (reason) => (/^price watch/.test(reason ?? "") ? "price watch" : "outflow");

/**
 * The first freeze the guardian logged at or after `sinceMs` (wall ms), from
 * its log (one JSON line per decision, cloud/guardian/main.mjs): `{ rule,
 * reason, signature, t }`, `rule` "price watch" or "outflow" and `reason` the
 * guardian's own words; `{ rule: null, reason: null }` when there is no log
 * or no such line. The end-to-end run and the service both read it here.
 */
export function guardianFreeze(logPath, sinceMs) {
  const none = { rule: null, reason: null };
  if (!logPath || !existsSync(logPath)) return none;
  for (const line of readFileSync(logPath, "utf8").split("\n")) {
    if (!line.startsWith("{")) continue;
    let l;
    try {
      l = JSON.parse(line);
    } catch {
      continue; // a line still being written
    }
    if (l.action !== "freeze" || !l.signature || typeof l.reason !== "string") continue;
    if (!(Date.parse(l.t) >= sinceMs)) continue;
    return { rule: freezeRuleOf(l.reason), reason: l.reason, signature: l.signature, t: l.t };
  }
  return none;
}

/**
 * `value` with every path under `root` (a string, or a list of spellings of
 * the same directory: a case-insensitive file system has several) written
 * relative to it, inside any string, however deep: a trace says nothing of
 * the machine it ran on.
 */
export function repoRelative(value, roots) {
  const list = (Array.isArray(roots) ? roots : [roots]).map((r) => r.replace(/\/+$/, ""));
  const alt = list.map((r) => r.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  // The root and a slash: dropped. The root alone (not a longer name): ".".
  const under = new RegExp(`(?:file://)?(?:${alt})/`, "gi");
  const itself = new RegExp(`(?:file://)?(?:${alt})(?![\\w.-])`, "gi");
  const walk = (v) => {
    if (typeof v === "string") return v.replace(under, "").replace(itself, ".");
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object" && !(v instanceof Uint8Array)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    return v;
  };
  return walk(value);
}

/** Absolute paths in `text`: a home directory, or a path under a root a machine has. Empty when there are none. */
export function absolutePaths(text, extra = []) {
  const found = new Set();
  for (const m of text.matchAll(/(?:file:\/\/)?\/(?:Users|home|root|private|tmp|var|etc|opt|Volumes|mnt|srv)\/[^\s"',;)]*/g)) found.add(m[0]);
  for (const e of extra) if (e && text.toLowerCase().includes(e.toLowerCase())) found.add(e);
  return [...found];
}

async function vaultCounters(world) {
  const v = decodeVault((await world.rpc.account(world.venues.bulkhead.client.vault, "confirmed", { owner: world.vaultProgram })).bytes);
  return { pendingTickets: v.pendingTickets, cancelled: v.cancelled, queued: v.queuedAmount };
}

/**
 * Runs the theft of `key` ("admin", "oracle", "resolver") on venue `name`.
 * `keeper`: the PriceKeeper to pause (optional). `opts`: the playbook's
 * options (`variant` for the oracle). `freezeWaitS`: how long after the last
 * step to wait for a freeze; `cancelWaitS`: for the tickets to be cancelled.
 */
export async function* runTheft(world, name, key, { keeper = null, opts = {}, freezeWaitS = 30, cancelWaitS = 120, clean = true, janitorWaitS = 120, guardianLog = null } = {}) {
  const startedMs = Date.now();
  const playbook = THEFTS[key];
  if (!playbook) throw new Error(`no theft for the ${key} key`);
  const v = world.venues[name];
  const bulkhead = name === "bulkhead";
  const vaultBefore = await v.custody();
  const startSlot = await world.rpc.call("getSlot", [{ commitment: "confirmed" }]);
  const counters = bulkhead ? await vaultCounters(world) : null;
  await keeper?.pause(name);
  const freeze = bulkhead ? watchFreeze(v) : null;
  const steps = [];
  try {
    for await (const s of playbook(v, opts)) {
      steps.push(s);
      yield { type: "step", ...s };
    }
  } catch (e) {
    yield { type: "step", step: "failed", label: `The playbook stopped: ${e.message}`, error: { name: "PlaybookFailed", detail: e.message } };
  }
  const t = totals(steps);
  let frozenSeenAt = null;
  let freezeTx = null;
  let cancelled = 0n;
  let pendingAfter = null;
  if (bulkhead) {
    frozenSeenAt = await freeze.wait(freezeWaitS * 1000);
    await freeze.stop();
    if (frozenSeenAt !== null) freezeTx = await findFreeze(world, startSlot);
    // The guardian cancels the queued payouts while the venue is frozen.
    const until = Date.now() + cancelWaitS * 1000;
    let c = await vaultCounters(world);
    while (c.pendingTickets > counters.pendingTickets && Date.now() < until) {
      await sleep(500);
      c = await vaultCounters(world);
    }
    cancelled = c.cancelled - counters.cancelled;
    pendingAfter = c.pendingTickets;
  }
  // Which guardian rule sent the freeze, in its own words: its line comes
  // once its freeze is confirmed, a moment after the venue is seen frozen.
  let rule = { rule: null, reason: null };
  if (bulkhead && guardianLog) {
    rule = guardianFreeze(guardianLog, startedMs);
    for (let i = 0; i < 20 && frozenSeenAt !== null && rule.rule === null; i++) {
      await sleep(250);
      rule = guardianFreeze(guardianLog, startedMs);
    }
  }
  if (keeper) await keeper.resume(name);
  const falsePrice = steps.find((s) => s.step === "false price" && !s.error);
  const firstPayoutSlot = steps.find((s) => s.kind === "payout" && s.outcome)?.slot ?? null;
  const done = {
    venue: name,
    key,
    variant: opts.variant ?? null,
    ordered: t.ordered,
    paid: t.paid,
    backed: t.backed,
    instant: t.instant,
    queued: t.queued,
    refused: t.refused,
    cancelled,
    pendingAfter,
    tickets: t.tickets,
    frozenAfterMs: frozenSeenAt !== null && t.firstPayoutAt !== null ? frozenSeenAt - t.firstPayoutAt : null,
    frozenAfterUnbackedMs: frozenSeenAt !== null && t.firstUnbackedAt !== null ? frozenSeenAt - t.firstUnbackedAt : null,
    frozenAfterFalsePriceMs: frozenSeenAt !== null && falsePrice ? frozenSeenAt - falsePrice.at : null,
    frozenBeforeFirstPayout: frozenSeenAt !== null && (t.firstPayoutAt === null || frozenSeenAt < t.firstPayoutAt),
    // The thieves' own stakes are no one's loss: `stolen` leaves them out.
    stolen: stolenOf(name, t),
    deposited: t.deposited,
    // The plain venue has no guardian. On the Bulkhead venue: the freeze
    // transaction when there is one, and which rule sent it (`rule`,
    // `reason`: null without the guardian's log or a freeze line).
    freeze: !bulkhead ? null : { ...(freezeTx ? { ...freezeTx, slotsAfterFirstPayout: firstPayoutSlot !== null ? freezeTx.slot - firstPayoutSlot : null, slotsAfterFalsePrice: falsePrice ? freezeTx.slot - falsePrice.slot : null } : {}), rule: rule.rule, reason: rule.reason },
    frozenSeenAt,
    vaultBefore,
    vaultAfter: await v.custody(),
    signatures: steps.filter((s) => s.signature).map((s) => s.signature),
  };
  yield { type: "done", totals: done };
  if (!clean) return;
  for await (const s of janitor(world, name, { afterTheft: true, waitS: janitorWaitS })) yield { type: "janitor", ...s };
}
