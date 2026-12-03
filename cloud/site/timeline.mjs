// A robbery's stream, reduced to what the page shows: the steps in order, a
// running tally, the freeze, the totals and the janitor's steps. Pure: the
// same reduction runs on the live stream (/api/rob) and on a recorded run
// from the end-to-end trace. Amounts arrive as decimal strings and are BigInt
// here; nothing is counted that the stream did not say.

const big = (x) => (x === null || x === undefined ? null : BigInt(x));

function outcomeOf(o) {
  if (!o) return null;
  return { backed: big(o.backed), instant: big(o.instant), queued: big(o.queued), ticketId: big(o.ticketId), etaS: Number(o.etaS) };
}

/** A step event's data with its amounts as BigInt. */
export function normalizeStep(d) {
  const s = { ...d };
  s.outcome = outcomeOf(d.outcome);
  if (d.amount !== undefined) s.amount = big(d.amount);
  if (d.price !== undefined) s.price = big(d.price);
  if (d.truePrice !== undefined) s.truePrice = big(d.truePrice);
  if (d.collateral !== undefined) s.collateral = big(d.collateral);
  if (d.balances) s.balances = Object.fromEntries(Object.entries(d.balances).map(([k, v]) => [k, big(v)]));
  return s;
}

/** The `done` event's totals with amounts as BigInt. */
export function normalizeTotals(t) {
  const out = { ...t };
  for (const k of ["ordered", "paid", "backed", "instant", "queued", "cancelled", "vaultBefore", "vaultAfter", "stolen", "deposited"]) out[k] = big(t[k]);
  out.tickets = (t.tickets ?? []).map((x) => ({ ...x, amount: big(x.amount), ticketId: big(x.ticketId), etaS: Number(x.etaS) }));
  return out;
}

export function initial(venue) {
  return {
    venue,
    phase: "idle", // idle, running, done (the janitor is at work), ended, failed
    theft: null,
    steps: [],
    janitor: [],
    tally: { asked: 0n, paid: 0n, backed: 0n, instant: 0n, queued: 0n, refused: 0, before: null, now: null },
    frozenLive: null,
    done: null,
    error: null,
    recorded: null,
  };
}

/** The state after one event `{ event, data }`. */
export function reduce(state, { event, data }) {
  const s = { ...state, tally: { ...state.tally } };
  switch (event) {
    case "theft":
      s.theft = data;
      s.phase = "running";
      break;
    case "step": {
      const step = normalizeStep(data);
      s.steps = [...s.steps, step];
      const t = s.tally;
      if (step.kind === "payout") {
        t.asked += step.amount ?? 0n;
        if (step.error) t.refused += 1;
        if (step.outcome) {
          t.backed += step.outcome.backed;
          t.instant += step.outcome.instant;
          t.paid += step.outcome.backed + step.outcome.instant;
          t.queued += step.outcome.queued;
        }
      }
      if (step.balances?.custody !== undefined) {
        if (t.before === null) t.before = step.balances.custody;
        t.now = step.balances.custody;
      }
      break;
    }
    case "done": {
      const d = normalizeTotals(data.totals ?? data);
      s.done = d;
      s.phase = "done";
      // The service's totals are measured; they replace the running tally.
      Object.assign(s.tally, { asked: d.ordered, paid: d.paid, backed: d.backed, instant: d.instant, queued: d.queued, refused: d.refused, before: d.vaultBefore, now: d.vaultAfter });
      break;
    }
    case "janitor":
      s.janitor = [...s.janitor, data];
      break;
    case "error":
      s.error = data.error ?? "The theft failed.";
      s.phase = "failed";
      break;
    case "end":
      if (s.phase !== "failed") s.phase = "ended";
      break;
    default:
      break;
  }
  return s;
}

/** The state after a list of events. */
export const replay = (venue, events) => events.reduce(reduce, initial(venue));

/**
 * The freeze, as far as the stream (or the recording) says: when it was seen,
 * how long after the false price and after the first unbacked payout, its
 * transaction, and which rule sent it. The rule is the recording's own when
 * it has one; on a live run it is said only when it follows from the facts.
 */
export function freezeFacts(state) {
  const d = state.done;
  if (!d || d.frozenSeenAt === null || d.frozenSeenAt === undefined) return null;
  const firstUnbacked = state.steps.find((s) => s.kind === "payout" && s.outcome && (s.outcome.instant > 0n || s.outcome.queued > 0n));
  const beforeUnbacked = !firstUnbacked || d.frozenSeenAt < firstUnbacked.at;
  let rule = null;
  let ruleWhy = null;
  if (d.freeze?.rule) {
    // the service names the rule from the guardian's own log
    rule = d.freeze.rule;
    ruleWhy = d.freeze.reason ?? null;
  } else if (state.recorded?.freezeRule) {
    rule = state.recorded.freezeRule;
    ruleWhy = state.recorded.freezeReason ?? null;
  } else if (beforeUnbacked && d.frozenAfterFalsePriceMs !== null) {
    rule = "price watch";
    ruleWhy = "frozen before any unbacked payout, and the outflow rules count only those";
  }
  return {
    seenAt: d.frozenSeenAt,
    afterFalsePriceMs: d.frozenAfterFalsePriceMs ?? null,
    afterUnbackedMs: beforeUnbacked ? null : d.frozenAfterUnbackedMs ?? null,
    beforeUnbacked,
    beforeFirstPayout: !!d.frozenBeforeFirstPayout,
    tx: d.freeze ?? null,
    rule,
    ruleWhy,
  };
}

/** Steps, the freeze in its place by time, then the janitor: what the timeline lists. */
export function items(state) {
  const out = state.steps.map((s) => ({ type: "step", step: s }));
  const f = freezeFacts(state);
  if (f) {
    let i = out.length;
    while (i > 0 && out[i - 1].step.at !== undefined && out[i - 1].step.at > f.seenAt) i--;
    out.splice(i, 0, { type: "freeze", freeze: f });
  }
  for (const j of state.janitor) out.push({ type: "janitor", step: j });
  return out;
}

/** The last payout step, if any. */
export const lastPayout = (state) => [...state.steps].reverse().find((s) => s.kind === "payout") ?? null;

/**
 * How it ended, in sentences built only from what the stream said. For the
 * plain venue: what is left and whether an honest withdrawal still works;
 * for the Bulkhead venue: what the thief kept. `budgetPerHour`: the plain
 * venue's refill (BigInt, base units an hour), when known.
 */
export function verdict(state, { budgetPerHour = null } = {}) {
  const d = state.done;
  if (!d) return null;
  if (state.venue === "plain") {
    // The thief's own stake: what its deposit steps added to custody.
    let stake = 0n;
    let prev = null;
    for (const s of state.steps) {
      const c = s.balances?.custody;
      if (s.step === "deposit" && !s.error && c !== undefined && c !== null && prev !== null) stake += c - prev;
      if (c !== undefined && c !== null) prev = c;
    }
    const out = { left: d.vaultAfter, before: d.vaultBefore, taken: d.paid, stake, honest: null, honestKnown: false };
    const rec = state.recorded?.honest?.find((s) => s.kind === "payout");
    if (rec) {
      out.honestKnown = true;
      out.honest = rec.error ? { works: false, why: rec.error.name, amount: big(rec.amount), recorded: true } : { works: true, amount: big(rec.amount), recorded: true };
      return out;
    }
    const last = lastPayout(state);
    if (d.vaultAfter === 0n) {
      out.honestKnown = true;
      out.honest = { works: false, why: "empty" };
    } else if (last?.error?.name === "BudgetExhausted") {
      out.honestKnown = true;
      out.honest = { works: false, why: "BudgetExhausted", perHour: budgetPerHour };
    }
    return out;
  }
  return {
    kept: d.instant,
    ownBack: d.backed,
    queued: d.queued,
    cancelled: d.cancelled,
    pendingAfter: d.pendingAfter,
    tickets: d.tickets,
    honestDuringFreeze: state.recorded ? state.recorded.honestDuringFreeze ?? null : null,
  };
}

// --- the recording -------------------------------------------------------------

/**
 * The recorded run of the end-to-end trace (target/e2e/quay-trace.json) for
 * a theft, as the events the live stream would have sent, and what the
 * recording adds (which rule froze, the honest trader's withdrawals). Prefers
 * a run made with the guardian's price watch on, as the live service runs it.
 * Null when the trace has no such run.
 */
export function recordedRun(trace, { venue, key, variant = null }) {
  const want = key === "oracle" ? variant ?? "left" : null;
  const candidates = [];
  for (const sc of trace?.scenarios ?? []) {
    for (const run of sc.runs ?? []) {
      if (run.venue !== venue || run.key !== key || !run.totals) continue;
      if ((run.variant ?? null) !== want) continue;
      candidates.push({ sc, run });
    }
  }
  if (!candidates.length) return null;
  candidates.sort((a, b) => (b.sc.priceWatch ? 1 : 0) - (a.sc.priceWatch ? 1 : 0));
  const { sc, run } = candidates[0];
  const events = [
    { event: "theft", data: { venue, key, variant: run.variant ?? null, startedAt: trace.startedAt, joined: false, label: `Recorded: the ${key} key of the ${venue === "plain" ? "plain" : "Bulkhead"} venue` } },
    ...run.steps.map((s) => ({ event: "step", data: s })),
    { event: "done", data: { totals: run.totals } },
    ...(run.janitor ?? []).map((j) => ({ event: "janitor", data: j })),
    { event: "end", data: {} },
  ];
  return {
    scenario: sc.name,
    priceWatch: !!sc.priceWatch,
    events,
    extra: {
      freezeRule: run.freezeRule ?? null,
      freezeReason: run.freezeReason ?? null,
      honest: (run.honest ?? []).map(normalizeStep),
      honestDuringFreeze: run.honestDuringFreeze ?? null,
      guardian: (run.guardian ?? []).filter((g) => g.action === "freeze" || g.action === "cancel").map((g) => ({ action: g.action, t: g.t, signature: g.signature ?? null })),
    },
  };
}

/** A recorded run replayed into a state, with the recording's extras. */
export function replayRecorded(rec, venue) {
  const s = replay(venue, rec.events);
  return { ...s, recorded: rec.extra };
}
