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
import { THEFTS, totals } from "./playbooks.mjs";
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
export async function* runTheft(world, name, key, { keeper = null, opts = {}, freezeWaitS = 30, cancelWaitS = 120, clean = true, janitorWaitS = 120 } = {}) {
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
    freeze: freezeTx ? { ...freezeTx, slotsAfterFirstPayout: firstPayoutSlot !== null ? freezeTx.slot - firstPayoutSlot : null, slotsAfterFalsePrice: falsePrice ? freezeTx.slot - falsePrice.slot : null } : null,
    frozenSeenAt,
    vaultBefore,
    vaultAfter: await v.custody(),
    signatures: steps.filter((s) => s.signature).map((s) => s.signature),
  };
  yield { type: "done", totals: done };
  if (!clean) return;
  for await (const s of janitor(world, name, { afterTheft: true, waitS: janitorWaitS })) yield { type: "janitor", ...s };
}
