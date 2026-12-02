import { test } from "node:test";
import assert from "node:assert/strict";
import { afterHeartbeat, assess, guardianSetCheck, breach, decode, decisionTime, floorAlerts, floorCheck, checkFloors, guardianStanding, heartbeatEveryAfterAccount, heartbeatEverySeconds, judgeReplayedWindow, newState, observeProtocolFreeze, openIncident, observeFreezeEnd, incidentHold, pendingCancels, pendingChangeVeto, pendingExitVeto, pendingUpgradeVeto, dueApprovedChange, dueApprovedFloor, queueFailedVeto, readChangeVeto, readPendingChange, rememberTicket, changeApproval, floorApproval, checkPolicy, retirePendingFreeze, scaleBy, vetoRetryDisposition, consumeApproval, parseApproval, checkProposedChange, afterCancelFailure, programErrorCode, freezeRefusal, CANCEL_RETRY_MS, DEFAULT_POLICY, HEARTBEAT_RECHECK_MS } from "../guardian/policy.mjs";
import { u64le, i64le, concat, key, b58encode as b58encodeForTest } from "../lib/solana.mjs";

const USDC = 1_000_000n;
const worst1h = 400_000n * USDC; // 10M vault, default limits (golden G-6)
const owner = "5YMKnK8DcuUc5vSagDZTJB8VVGnQ1ZJP9Pxm9BAqUoPh";
const mint = "DmrC7P3uPGQ7zCMhLVkJVAtnWwPn6yzSg6tL9xVEmzzM";
// The Vault appends the protocol it acted for to every event (finding 64).
const PROTOCOL_ID = "8sZ5d3jB3kGqEoTz6eYpNw2bR3aUqv1uJ8sZtLWGd7Vb";
const PROTOCOL = key(PROTOCOL_ID);

function released({ backed = 0n, instant = 0n, queued = 0n, ticketId = 0n, who = owner, mint: which = mint }) {
  const outcome = concat(u64le(backed), u64le(instant), u64le(queued), u64le(ticketId), i64le(0));
  return decode({ name: "vault:released", fields: [key(which), key(who), outcome, new Uint8Array(32), PROTOCOL] });
}

test("the burst alone does not freeze; crossing half of worst_1h does", () => {
  const s = newState();
  let now = 1_000;
  assert.deepEqual(assess(s, released({ instant: 150_000n * USDC }), { worst1h, now }), []);
  now += 60;
  const a = assess(s, released({ instant: 50_000n * USDC }), { worst1h, now });
  assert.equal(a.length, 1);
  assert.equal(a[0].type, "freeze");
});

test("backed payouts and allowlisted owners never count", () => {
  const s = newState();
  assert.deepEqual(assess(s, released({ backed: 9_000_000n * USDC }), { worst1h, now: 1 }), []);
  const policy = { ...DEFAULT_POLICY, allowlistedOwners: [owner] };
  assert.deepEqual(assess(s, released({ instant: 300_000n * USDC }), { worst1h, now: 2 }, policy), []);
});

test("outflow older than an hour drops out of the window", () => {
  const s = newState();
  assess(s, released({ instant: 150_000n * USDC }), { worst1h, now: 0 });
  assert.deepEqual(assess(s, released({ instant: 100_000n * USDC }), { worst1h, now: 3_601 }), []);
});

test("once freezing, tickets to non-allowlisted owners are cancelled, each once", () => {
  const s = newState();
  assess(s, released({ queued: 10_000n * USDC, ticketId: 7n }), { worst1h, now: 0 });
  const a = assess(s, released({ instant: 200_000n * USDC }), { worst1h, now: 10 });
  assert.deepEqual(a.map((x) => x.type), ["freeze", "cancel"]);
  assert.equal(a[1].ticketId, 7n);
  const b = assess(s, released({ queued: 5n, ticketId: 8n }), { worst1h, now: 20 });
  assert.deepEqual(b.map((x) => [x.type, x.ticketId]), [["cancel", 8n]]);
});

test("a cancel names its ticket's own mint, not the mint that triggered the freeze", () => {
  const other = "11111111111111111111111111111111";
  const s = newState();
  assess(s, released({ queued: 10_000n * USDC, ticketId: 7n, mint: other }), { worst1h, now: 0 });
  const a = assess(s, released({ instant: 200_000n * USDC }), { worst1h, now: 10 });
  assert.deepEqual(a.map((x) => [x.type, x.ticketId, x.mint]), [["freeze", undefined, undefined], ["cancel", 7n, other]]);
});

test("thresholds scale in integers past 2^53", () => {
  assert.equal(scaleBy(1n << 60n, 0.5), 1n << 59n);
  assert.equal(scaleBy(1n, 0.5), 1n);
  assert.equal(scaleBy(100n, 1.5), 150n);
});

test("a policy fraction too small for the arithmetic is refused by name, not rounded to a threshold of 0", () => {
  // scaleBy works in millionths: 0.0000001 makes every threshold 0, and the
  // first unbacked payout, however small, freezes the protocol.
  assert.equal(scaleBy(worst1h, 0.0000001), 0n);
  const typo = { ...DEFAULT_POLICY, freezeFractionOfWorst1h: 0.0000001 };
  assert.equal(assess(newState(), released({ instant: 1n }), { worst1h, now: 0 }, typo)[0].type, "freeze");
  for (const name of ["freezeFractionOfWorst1h", "freezeFractionOfWorst24h", "freezeFractionOfWorst72h", "freshRecipientAlertFraction"]) {
    assert.throws(() => checkPolicy({ ...DEFAULT_POLICY, [name]: 0.0000001 }), new RegExp(`^Error: policy\\.${name}: 1e-7 is too small to count: in millionths it rounds to 0, .* The smallest usable value is 0\\.000001`));
    assert.throws(() => checkPolicy({ ...DEFAULT_POLICY, [name]: 4.9e-7 }), new RegExp(`policy\\.${name}: 4\\.9e-7 is too small`));
    // From 5e-7 it rounds to one millionth, as scaleBy does.
    assert.equal(scaleBy(10n ** 6n, 5e-7), 1n);
    assert.doesNotThrow(() => checkPolicy({ ...DEFAULT_POLICY, [name]: 5e-7 }));
    assert.doesNotThrow(() => checkPolicy({ ...DEFAULT_POLICY, [name]: 0.000001 }));
  }
  // The outflow alert compares in thousandths: below 0.0005 it alerted with no outflow at all.
  assert.throws(() => checkPolicy({ ...DEFAULT_POLICY, alertFractionOfThreshold: 0.0004 }), /policy\.alertFractionOfThreshold: 0\.0004 is too small to count: in thousandths .* smallest usable value is 0\.001/);
  assert.doesNotThrow(() => checkPolicy({ ...DEFAULT_POLICY, alertFractionOfThreshold: 0.001 }));
  // A weight's part above 1 goes through scaleBy too: 1.0000001 was 1.
  assert.throws(() => checkPolicy({ ...DEFAULT_POLICY, freshRecipientWeight: 1.0000001 }), /policy\.freshRecipientWeight: 1\.0000001 is too close to 1 to count: in millionths its part above 1 rounds to 0, .* smallest usable value is 1\.000001/);
  assert.doesNotThrow(() => checkPolicy({ ...DEFAULT_POLICY, freshRecipientWeight: 1.000001 }));
  assert.doesNotThrow(() => checkPolicy({ ...DEFAULT_POLICY, freshRecipientWeight: 1 }));
  // 0 keeps its meaning: off where 0 turns a rule off, refused where it was.
  assert.doesNotThrow(() => checkPolicy({ ...DEFAULT_POLICY, freezeFractionOfWorst72h: 0, alertFractionOfThreshold: 0, freshRecipientAlertFraction: 0 }));
  assert.throws(() => checkPolicy({ ...DEFAULT_POLICY, freezeFractionOfWorst1h: 0 }), /fraction in \(0, 1\]/);
  assert.throws(() => checkPolicy({ ...DEFAULT_POLICY, freezeFractionOfWorst24h: 0 }), /fraction in \(0, 1\]/);
});

test("one mint's outflow does not fill another mint's window", () => {
  const other = "11111111111111111111111111111111";
  const s = newState();
  assert.deepEqual(assess(s, released({ instant: 250_000n * USDC, mint: other }), { worst1h, now: 1 }, DEFAULT_POLICY, false), []);
  assert.equal(s.freezing, false);
  assert.equal(breach(s, mint, { worst1h, now: 2 }), null);
  assert.equal(breach(s, other, { worst1h, now: 2 }).type, "freeze");
});

test("replaying history records the window and does not veto or freeze by itself", () => {
  const s = newState();
  const ev = decode({ name: "vault:change_proposed", fields: [u64le(3), Uint8Array.of(0), key(mint), i64le(0), PROTOCOL] });
  // No veto is sent from a replay; the proposal is read by id once acting
  // starts (finding 71: the account scan alone may be refused for good).
  assert.deepEqual(assess(s, ev, { worst1h, now: 0 }, DEFAULT_POLICY, false), [{ type: "check_change", changeId: 3n }]);
  assert.equal(s.vetoed.size, 0);
  assert.deepEqual(assess(s, ev, { worst1h, now: 0 }, { ...DEFAULT_POLICY, vetoLoosenings: false }, false), []);
  assess(s, released({ instant: 250_000n * USDC }), { worst1h, worst24h: 2_000_000n * USDC, now: 10 }, DEFAULT_POLICY, false);
  assert.equal(s.freezing, false);
  assert.match(breach(s, mint, { worst1h, worst24h: 2_000_000n * USDC, now: 10 }).reason, /last hour/);
});

test("unapproved loosenings are vetoed once; approved ones are not", () => {
  const s = newState();
  const ev = decode({ name: "vault:change_proposed", fields: [u64le(3), Uint8Array.of(0), key(mint), i64le(0), PROTOCOL] });
  assert.equal(assess(s, ev, { worst1h, now: 0 })[0].type, "veto_change");
  assert.deepEqual(assess(s, ev, { worst1h, now: 1 }), []);
  // The event has no payload: an approval of this kind and target has the
  // change account read by its id, which compares the payload.
  const approved = { ...DEFAULT_POLICY, approvedChanges: [changeApproval({ kind: 0, target: mint, payload: Uint8Array.of(1, 2) })] };
  assert.deepEqual(assess(newState(), ev, { worst1h, now: 0 }, approved), [{ type: "check_change", changeId: 3n }]);
  const otherTarget = decode({ name: "vault:change_proposed", fields: [u64le(3), Uint8Array.of(0), key(owner), i64le(0), PROTOCOL] });
  assert.equal(assess(newState(), otherTarget, { worst1h, now: 0 }, approved)[0].type, "veto_change");
});

test("an approval names what a change does, so a thief proposing first gets no approval", () => {
  // The operators agree to rotate the admin to `fresh` and expect it to be
  // change 9. A stolen admin key proposes its own rotation first: it gets id
  // 9, and the operators' change becomes 10. Approving by id would have let
  // the thief's change through and had the keeper execute it.
  const fresh = owner;
  const thief = mint;
  const policy = checkPolicy({ ...DEFAULT_POLICY, approvedChanges: [changeApproval({ kind: 3, target: fresh, payload: new Uint8Array(0) })] });
  const theirs = { id: 9n, kind: 3, target: thief, payload: new Uint8Array(0), vetoed: false, executed: false, executableS: 1_000, expiresS: 2_000 };
  const ours = { ...theirs, id: 10n, target: fresh };
  const live = (c) => decode({ name: "vault:change_proposed", fields: [u64le(c.id), Uint8Array.of(c.kind), key(c.target), i64le(0), PROTOCOL] });
  assert.equal(assess(newState(), live(theirs), { worst1h, now: 0 }, policy)[0].changeId, 9n, "the thief's is vetoed live");
  assert.deepEqual(assess(newState(), live(ours), { worst1h, now: 0 }, policy), [{ type: "check_change", changeId: 10n }]);
  assert.equal(pendingChangeVeto(theirs, policy, 500, new Set()).changeId, 9n);
  assert.equal(pendingChangeVeto(ours, policy, 500, new Set()), null);
  assert.equal(dueApprovedChange(theirs, policy, 1_500, new Set()), null, "never executed");
  assert.equal(dueApprovedChange(ours, policy, 1_500, new Set()).changeId, 10n);
  // Same kind and target, another payload (looser limits for the approved
  // vault): read by id live, vetoed on its payload, never executed.
  const limits = { ...DEFAULT_POLICY, approvedChanges: [changeApproval({ kind: 0, target: mint, payload: Uint8Array.of(1) })] };
  const looser = { ...theirs, kind: 0, target: mint, payload: Uint8Array.of(2) };
  assert.deepEqual(assess(newState(), live(looser), { worst1h, now: 0 }, limits), [{ type: "check_change", changeId: 9n }]);
  assert.equal(pendingChangeVeto(looser, limits, 500, new Set()).type, "veto_change");
  assert.equal(dueApprovedChange(looser, limits, 1_500, new Set()), null);
  assert.equal(dueApprovedChange({ ...looser, payload: Uint8Array.of(1) }, limits, 1_500, new Set()).kind, 0);
});

test("a policy that approves by id is refused at startup, as is a malformed approval", () => {
  assert.throws(() => checkPolicy({ ...DEFAULT_POLICY, approvedChangeIds: [3] }), /approvedChangeIds is no longer read/);
  assert.throws(() => checkPolicy({ ...DEFAULT_POLICY, approvedChanges: ["3"] }), /approvedChanges/);
  assert.throws(() => checkPolicy({ ...DEFAULT_POLICY, approvedChanges: [3] }), /approvedChanges/);
  assert.throws(() => checkPolicy({ ...DEFAULT_POLICY, approvedChanges: [`3:${mint}:abc`] }), /approvedChanges/, "odd hex");
  assert.throws(() => checkPolicy({ ...DEFAULT_POLICY, approvedFloorProposals: [`${mint}:7`] }), /approvals by id were replaced/);
  assert.doesNotThrow(() => checkPolicy({ ...DEFAULT_POLICY, approvedChanges: [`3:${mint}:`, `0:${mint}:00ff`], approvedFloorProposals: [floorApproval({ program: mint, kind: 5, target: owner, payload: new Uint8Array(0) })] }));
  assert.doesNotThrow(() => checkPolicy({ ...DEFAULT_POLICY }));
});

const frozenEvent = (scope, until) =>
  decode({ name: "vault:frozen", fields: [Uint8Array.of(scope), key(owner), i64le(until), PROTOCOL] });
const unfrozenEvent = (scope) => decode({ name: "vault:unfrozen", fields: [Uint8Array.of(scope), Uint8Array.of(3), PROTOCOL] });

test("a vault-scoped freeze is not read as a protocol-wide freeze", () => {
  const s = newState();
  assess(s, frozenEvent(1, 90_000), { now: 1_000 });
  assert.equal(s.frozenUntil, 0, "one vault frozen: the protocol is not");
  // So a breach elsewhere still freezes the protocol.
  assess(s, released({ instant: 150_000n * USDC }), { worst1h, now: 1_010 });
  const a = assess(s, released({ instant: 50_000n * USDC }), { worst1h, now: 1_020 });
  assert.deepEqual(a.map((x) => x.type), ["freeze"]);
  // A protocol-wide freeze and unfreeze still count; a vault-scoped unfreeze doesn't undo it.
  const t = newState();
  assess(t, frozenEvent(0, 90_000), { now: 1_000 });
  assert.equal(t.frozenUntil, 90_000);
  assess(t, unfrozenEvent(1), { now: 1_001 });
  assert.equal(t.frozenUntil, 90_000);
  assess(t, unfrozenEvent(0), { now: 1_002 });
  assert.equal(t.frozenUntil, 0);
});

test("after a late freeze, every recorded ticket is swept up once, with its own mint", () => {
  const s = newState();
  const other = "11111111111111111111111111111112";
  // Replayed history (act = false): tickets recorded, nothing sent.
  assess(s, released({ queued: 10n, ticketId: 3n }), { worst1h, now: 0 }, DEFAULT_POLICY, false);
  assess(s, released({ queued: 20n, ticketId: 4n, mint: other }), { worst1h, now: 5 }, DEFAULT_POLICY, false);
  assess(s, released({ instant: 30n }), { worst1h, now: 6 }, DEFAULT_POLICY, false);
  const sweep = pendingCancels(s);
  assert.deepEqual(sweep.map((x) => [x.ticketId, x.mint]), [[3n, mint], [4n, other]]);
  assert.deepEqual(pendingCancels(s), [], "each ticket once");
  assert.deepEqual(pendingCancels(newState(), { ...DEFAULT_POLICY, cancelTicketsWhenFrozen: false }), []);
});

test("an externally observed chain freeze cancels tracked tickets", () => {
  const s = newState();
  rememberTicket(s, { ticketId: 301n, mint, vault: "vault-address", owner });
  const actions = observeProtocolFreeze(s, 100_000, 90_000);
  assert.deepEqual(actions.map((a) => [a.type, a.ticketId, a.vault]), [["cancel", 301n, "vault-address"]]);
});

test("settlement and cancellation events remove tickets from the cancellation set", () => {
  const s = newState();
  rememberTicket(s, { ticketId: 9n, mint, owner });
  const ev = decode({ name: "vault:settled", fields: [u64le(9), u64le(50), PROTOCOL] });
  assess(s, ev, { now: 1 });
  assert.deepEqual(pendingCancels(s), []);
});

test("floor readiness: an unarmed stop button and an unpinned snapshot are reported (A5)", () => {
  const ready = { status: "live", abortStaged: true, snapshotPinned: true };
  assert.deepEqual(floorAlerts(ready), []);
  assert.deepEqual(floorAlerts({ ...ready, abortStaged: false }).map((a) => a.code), ["unarmed"]);
  assert.deepEqual(floorAlerts({ ...ready, snapshotPinned: false }).map((a) => a.code), ["no_snapshot"]);
  assert.deepEqual(floorAlerts({ ...ready, abortStaged: false, snapshotPinned: false }).map((a) => a.code), ["unarmed", "no_snapshot"]);
  // Stopped: arming is moot until it is restored; that is the one thing to say.
  assert.deepEqual(floorAlerts({ status: "aborted", abortStaged: false, snapshotPinned: false }).map((a) => a.code), ["stopped"]);
});

test("floor readiness is logged once per change, names what is missing, and each change alerts (A5)", async () => {
  const { alertFor } = await import("../guardian/alert.mjs");
  const [P, P2] = [PROTOCOL_ID, owner];
  const ready = { status: "live", abortStaged: true, snapshotPinned: true };
  const reported = new Map(), seen = new Map();
  assert.deepEqual(floorCheck(reported, P, ready), { msg: "floor ready", program: P });
  assert.equal(floorCheck(reported, P, ready), null, "said once");
  const unarmed = floorCheck(reported, P, { ...ready, abortStaged: false });
  assert.equal(unarmed.level, "warn");
  assert.equal(unarmed.msg, "floor not ready (unarmed): no abort buffer staged: no guardian can stop the program until one is");
  assert.deepEqual(unarmed.alerts.map((a) => a.code), ["unarmed"]);
  assert.equal(floorCheck(reported, P, { ...ready, abortStaged: false }), null, "said once per change");
  assert.equal(floorCheck(reported, P2, { ...ready, abortStaged: false })?.msg, unarmed.msg, "each program is remembered on its own");
  // The alert says what is missing; it used to be "floor not ready | program P".
  assert.equal(alertFor(unarmed, seen, 0).detail, `${unarmed.msg} | program ${P}`);
  // A second piece missing a minute later is news: it used to be muted for
  // 10 minutes as the same "floor not ready".
  const both = floorCheck(reported, P, { ...ready, abortStaged: false, snapshotPinned: false });
  assert.equal(both.msg, "floor not ready (unarmed, no_snapshot): no abort buffer staged: no guardian can stop the program until one is; no snapshot pinned: after a stop, restoring needs a new frozen buffer and a quorum");
  assert.notEqual(alertFor(both, seen, 60_000), null);
  const gone = floorCheck(reported, P, null);
  assert.equal(gone.msg, "floor not ready (missing): no Floor config for this program");
  assert.notEqual(alertFor(gone, seen, 120_000), null);
  const stopped = floorCheck(reported, P, { status: "aborted", abortStaged: false, snapshotPinned: false });
  assert.match(stopped.msg, /^floor not ready \(stopped\): the program is stopped: /);
  assert.notEqual(alertFor(stopped, seen, 180_000), null);
  // Ready again is logged, and is not an alert.
  const back = floorCheck(reported, P, ready);
  assert.deepEqual(back, { msg: "floor ready", program: P });
  assert.equal(alertFor(back, seen, 240_000), null);
});

test("a Floor program whose config can't be read skips none of the programs after it, and fails the check", async () => {
  const [P, P2, P3] = [PROTOCOL_ID, owner, mint];
  const ready = { status: "live", abortStaged: true, snapshotPinned: true, guardians: [], threshold: 0 };
  const unarmed = { ...ready, abortStaged: false };
  const reported = new Map(), sets = [], lines = [];
  let broken = true, broken2 = false;
  const programs = [
    [P, async () => { if (broken) throw new Error("account too short"); return ready; }],
    [P2, async () => { if (broken2) throw new Error("timed out"); return unarmed; }],
    [P3, async () => null],
  ];
  const check = () => checkFloors(programs, reported, (program, fl) => sets.push([program, fl]), (line) => lines.push(line));
  // The step fails, so a read that keeps failing raises the stall alert.
  await assert.rejects(check(), { message: `${P}: account too short` });
  // The programs after it were checked: they used to wait until P read again.
  assert.deepEqual(sets, [[P2, unarmed]]);
  assert.deepEqual(lines.map((l) => [l.program, l.msg.slice(0, 26)]), [[P2, "floor not ready (unarmed):"], [P3, "floor not ready (missing):"]]);
  // P is checked once it reads again; the others are said once.
  broken = false;
  await check();
  assert.deepEqual(sets.slice(1), [[P, ready], [P2, unarmed]]);
  assert.deepEqual(lines.slice(2), [{ msg: "floor ready", program: P }]);
  // A failed read keeps P2's last answer, so reading unarmed again after
  // it says nothing: a flaky RPC must not page the same alert each time.
  broken2 = true;
  await assert.rejects(check(), { message: `${P2}: timed out` });
  assert.deepEqual(sets.slice(3), [[P, ready]], "P2's set is not checked while it can't be read");
  broken2 = false;
  await check();
  assert.equal(lines.length, 3);
  assert.deepEqual(sets.slice(4), [[P, ready], [P2, unarmed]]);
  // A read that throws before it returns a promise is a failed read too.
  const seen = [];
  const sync = [[P, () => { throw new Error("decode"); }], [P2, async () => unarmed]];
  await assert.rejects(checkFloors(sync, new Map(), (program) => seen.push(program), () => {}), { message: `${P}: decode` });
  assert.deepEqual(seen, [P2]);
});

test("the Floor configs are read together, so an RPC outage costs one timeout, not one per program", async () => {
  const programs = [PROTOCOL_ID, owner, mint];
  let started = 0;
  const read = async () => {
    started += 1;
    await null;
    // Read one at a time, the first would see itself alone here.
    if (started < programs.length) throw new Error("read one at a time");
    throw new Error("timed out");
  };
  await assert.rejects(checkFloors(programs.map((p) => [p, read]), new Map(), () => {}, () => {}),
    { message: programs.map((p) => `${p}: timed out`).join("; ") });
});

test("a guardian set without two keys beyond its threshold is warned about once per shape, alerting on mainnet only (finding 107)", async () => {
  const { alertFor } = await import("../guardian/alert.mjs");
  const set = (threshold, n) => ({ threshold, guardians: Array.from({ length: n }, (_, i) => `g${i}`) });
  // Real program ids are 43-44 characters, which is what the alert key has to survive.
  const [P1, P2, P3] = [PROTOCOL_ID, owner, mint];
  const shapes = new Map();
  assert.equal(guardianSetCheck(shapes, "protocol", set(2, 4), false), null);
  // 2-of-3, registered before the rule: one lost key and one rogue lock it.
  const vault = guardianSetCheck(shapes, "protocol", set(2, 3), false);
  assert.equal(vault.level, "warn");
  assert.equal(vault.program, undefined);
  assert.equal(vault.msg, "the Vault protocol's guardians are 2-of-3: one lost key and one rogue guardian lock governance; run at least 2-of-4 with independent operators (docs/07 §6)");
  assert.equal(guardianSetCheck(shapes, "protocol", set(2, 3), false), null, "said once per shape");
  // Each set is remembered on its own: a Floor set of the same shape is news.
  const floor = guardianSetCheck(shapes, P1, set(2, 3), false);
  assert.equal(floor.program, P1);
  assert.equal(floor.msg, `the Floor guardians are 2-of-3 for ${P1}: one lost key and one rogue guardian lock governance; run at least 2-of-4 with independent operators (docs/07 §6)`);
  assert.match(guardianSetCheck(shapes, P2, set(3, 4), false).msg, /are 3-of-4 for \w+: .* at least 3-of-5/);
  // n-of-n (finding 96's case): one rogue alone locks it. A lost key alone
  // does not, as it cannot veto the owner's new set, but it leaves no quorum.
  assert.match(guardianSetCheck(shapes, P1, set(2, 2), false).msg, /are 2-of-2 for \w+: one rogue guardian alone locks governance, and one lost key leaves no quorum until a new set executes; run at least 2-of-4 with/);
  assert.equal(guardianSetCheck(shapes, P3, set(3, 5), true), null);
  // 6-of-8 is the highest threshold a full set can keep the margin at.
  assert.match(guardianSetCheck(shapes, P3, set(6, 7), false).msg, /are 6-of-7 for \w+: .*; run at least 6-of-8 with/);
  assert.match(guardianSetCheck(shapes, P3, set(7, 8), false).msg, /are 7-of-8 for \w+: .*; lower the threshold to at most 6-of-8 with/);
  // Following that advice changes only the threshold, and is news too.
  assert.deepEqual(guardianSetCheck(shapes, P3, set(6, 8), false), { notify: false, program: P3, msg: `the Floor guardians are now 6-of-8 for ${P3}, with the margin` });
  // The owner's new set: said once.
  const fixed = guardianSetCheck(shapes, P1, set(2, 4), false);
  assert.deepEqual(fixed, { notify: false, program: P1, msg: `the Floor guardians are now 2-of-4 for ${P1}, with the margin` });
  assert.equal(guardianSetCheck(shapes, P1, set(3, 5), false), null, "no news after the fix");
  assert.equal(alertFor(vault, new Map(), 0), null, "off mainnet it is a log line");
  assert.equal(alertFor(fixed, new Map(), 0), null);
  // On mainnet each step alerts, even within alertFor's repeat window, and
  // the alert names the Floor program.
  const main = new Map(), seen = new Map();
  for (const [t, n] of [[2, 3], [2, 2], [2, 4]]) {
    const alert = alertFor(guardianSetCheck(main, P1, set(t, n), true), seen, 1_000);
    assert.notEqual(alert, null, `${t}-of-${n} alerts`);
    assert.match(alert.detail, new RegExp(`${t}-of-${n} for ${P1}`));
  }
  assert.notEqual(alertFor(guardianSetCheck(main, "protocol", set(2, 3), true), seen, 1_000), null);
});

test("floor readiness reads the real account layout", async () => {
  const { decodeFloor } = await import("../lib/solana.mjs");
  const d = new Uint8Array(916);
  d.set(new TextEncoder().encode("FLOORv01"), 0);
  new DataView(d.buffer).setBigUint64(528, 4n, true);
  assert.equal(decodeFloor(d).pendingId, 4n);
  assert.deepEqual(floorAlerts(decodeFloor(d)).map((a) => a.code), ["unarmed", "no_snapshot"]);
  d[448] = 6; // abort buffer (programs/floor/src/state.rs O_ABORT_BUF)
  d[480] = 7; // snapshot buffer (O_SNAP_BUF)
  assert.deepEqual(floorAlerts(decodeFloor(d)), []);
  d[426] = 1; // STATUS_ABORTED
  assert.deepEqual(floorAlerts(decodeFloor(d)).map((a) => a.code), ["stopped"]);
});

test("a later outflow is not treated as already inside an earlier window", () => {
  const s = newState();
  assess(s, released({ instant: 250_000n * USDC }), { worst1h, now: 20_000 }, DEFAULT_POLICY, false);
  const actions = assess(s, released({ instant: 1n }), { worst1h, now: 10_000 });
  assert.deepEqual(actions, []);
  assert.equal(s.outflows.length, 2);
});

test("an empty window does not freeze when the worst case is zero", () => {
  const s = newState();
  const future = released({ queued: 400n, ticketId: 1n });
  future.at = 5_000;
  assert.deepEqual(assess(s, future, { worst1h: 0n, worst24h: 0n, now: 1_000 }), []);
  assert.equal(breach(s, mint, { worst1h: 0n, worst24h: 0n, now: 1_000 }), null);
  assert.equal(breach(s, mint, { worst1h: 0n, worst24h: 0n, now: 5_000 }).type, "freeze");
  const live = newState();
  assert.equal(assess(live, released({ instant: 1n }), { worst1h: 0n, worst24h: 0n, now: 1 })[0].type, "freeze");
});

test("a recovered ticket is stamped when it was created and judged now", () => {
  const s = newState();
  const e = released({ queued: 250_000n * USDC, ticketId: 4n });
  e.at = 1_000;
  const actions = assess(s, e, { worst1h, now: 20_000 });
  assert.deepEqual(actions, []);
  assert.equal(s.outflows[0].t, 1_000);
});

test("a freeze already on chain retires a failed local freeze", () => {
  const pending = { action: { type: "freeze" } };
  assert.equal(retirePendingFreeze(pending, 90_000, 1_000), null);
  assert.equal(retirePendingFreeze(pending, 0, 1_000), pending);
  assert.equal(retirePendingFreeze(null, 90_000, 1_000), null);
});

test("a failed freeze that landed after all opens the incident", () => {
  // The send timed out ("not confirmed") but the freeze landed: the hold must
  // renew it like any confirmed breach freeze.
  const s = newState();
  retirePendingFreeze({ action: { type: "freeze" } }, 90_000, 1_000, s);
  assert.equal(s.incidentSince, 1_000);
  assert.ok(incidentHold(s, 1_000 + 3_000, 87_000, { ...DEFAULT_POLICY, holdIncidentS: 7 * 86_400 }));
  // Nothing pending, nothing opened.
  const quiet = newState();
  retirePendingFreeze(null, 90_000, 1_000, quiet);
  assert.equal(quiet.incidentSince ?? null, null);
});

test("startup judges a breach at the chain time when the wall clock is behind", () => {
  const s = newState();
  assess(s, released({ instant: 250_000n * USDC }), { worst1h, now: 9_800 }, DEFAULT_POLICY, false);
  assert.equal(breach(s, mint, { worst1h, now: 9_000 }), null);
  const now = decisionTime(9_000, s.outflows);
  assert.equal(now, 9_800);
  assert.match(breach(s, mint, { worst1h, now }).reason, /last hour/);
});

test("a missing ticket account stays cancellable", () => {
  const s = newState();
  rememberTicket(s, { ticketId: 7n, mint, vault: "vault-address", owner });
  assert.equal(pendingCancels(s).length, 1);
  // A failed cancel (here: the account read came back empty) is returned to the sweep.
  s.cancelled.delete(7n);
  assert.equal(pendingCancels(s).length, 1);
  assert.equal(pendingCancels(s).length, 0);
});

test("a failed veto is queued once and can be sent again", () => {
  const action = { type: "veto_change", changeId: 3n, reason: "loosening 3" };
  const queued = queueFailedVeto([], action);
  assert.deepEqual(queueFailedVeto(queued, action), queued);
  assert.equal(queued[0].changeId, 3n);
  const floor = { type: "floor_veto", program: "prog", proposalId: 4n };
  assert.equal(queueFailedVeto(queued, floor).length, 2);
});

test("a failed heartbeat backs off, stays inside the time left, and a success waits out the interval", () => {
  const day = 86_400_000;
  assert.deepEqual(afterHeartbeat({ outcome: "sent", failures: 3, nowMs: 1_000, everyMs: day }), { nextAt: 1_000 + day, failures: 0 });
  assert.deepEqual(afterHeartbeat({ outcome: "failed", nowMs: 0, everyMs: day }), { nextAt: 15_000, failures: 1 });
  assert.equal(afterHeartbeat({ outcome: "failed", failures: 1, nowMs: 0, everyMs: day }).nextAt, 30_000);
  assert.equal(afterHeartbeat({ outcome: "failed", failures: 20, nowMs: 0, everyMs: day }).nextAt, 600_000);
  // Twenty minutes left: never wait more than a quarter of it.
  assert.equal(afterHeartbeat({ outcome: "failed", failures: 20, nowMs: 0, everyMs: day, deadlineMs: 1_200_000 }).nextAt, 300_000);
  assert.equal(afterHeartbeat({ outcome: "failed", failures: 20, nowMs: 0, everyMs: day, deadlineMs: 10_000 }).nextAt, 15_000);
  // A stale or absent key is looked at again later, with nothing sent.
  assert.deepEqual(afterHeartbeat({ outcome: "dead", failures: 4, nowMs: 0, everyMs: day }), { nextAt: HEARTBEAT_RECHECK_MS, failures: 0 });
  assert.equal(afterHeartbeat({ outcome: "absent", nowMs: 0, everyMs: day }).nextAt, HEARTBEAT_RECHECK_MS);
});

test("only a live guardian heartbeats: a stale key cannot revive itself on chain", () => {
  const account = { guardians: ["g0", "g1"], lastHeartbeat: [1_000, 0], heartbeatIntervalS: 86_400 };
  assert.deepEqual(guardianStanding(account, "g0", 1_000 + 86_400), { standing: "live", deadlineS: 1_000 + 86_400 });
  // A clock behind the chain still sees a fresh heartbeat as live, and a key
  // is written off only ten minutes past its deadline.
  assert.equal(guardianStanding(account, "g0", 900).standing, "live");
  assert.equal(guardianStanding(account, "g0", 1_000 + 86_400 + 600).standing, "live");
  assert.equal(guardianStanding(account, "g0", 1_000 + 86_400 + 601).standing, "dead");
  assert.equal(guardianStanding(account, "g1", 100_000).standing, "dead");
  assert.equal(guardianStanding(account, "nobody", 1_000).standing, "absent");
  assert.equal(guardianStanding(null, "g0", 1_000).standing, "absent");
  assert.equal(guardianStanding(undefined, "g0", 1_000).standing, "unknown");
  // An interval outside bulkhead-core's 1..30 day range keeps nobody live.
  assert.equal(guardianStanding({ ...account, heartbeatIntervalS: 3_600 }, "g0", 1_000).standing, "dead");
});

test("a heartbeat period equal to the chain interval is pulled inside the window", () => {
  assert.equal(heartbeatEverySeconds(86_400, 86_400), 77_760);
  assert.equal(heartbeatEverySeconds(86_400, 604_800), 86_400);
  assert.equal(heartbeatEverySeconds(1_000, 86_400), 1_000);
  assert.equal(heartbeatEveryAfterAccount(86_400, null), 77_760);
  assert.equal(heartbeatEveryAfterAccount(86_400, 604_800), 86_400);
});

test("the replayed window is judged once per mint, so a quorum's unfreeze sticks", () => {
  const s = newState();
  const policy = { ...DEFAULT_POLICY, allowlistedOwners: [] };
  assess(s, released({ instant: 250_000n * USDC }), { worst1h, now: 1_000 }, policy, false);
  const figure = () => ({ worst1h, worst24h: 1_000_000n * USDC });
  // No attest yet: the mint waits, nothing is sent.
  let judged = judgeReplayedWindow(s, new Set([mint]), () => null, 1_100, policy);
  assert.equal(judged.action, null);
  assert.deepEqual([...judged.unjudged], [mint]);
  judged = judgeReplayedWindow(s, judged.unjudged, figure, 1_100, policy);
  assert.equal(judged.action.type, "freeze");
  assert.equal(judged.unjudged.size, 0);
  // The freeze lands; ten minutes later a guardian quorum unfreezes.
  s.frozenUntil = 1_100 + 86_400;
  assess(s, { kind: "unfrozen", scope: 0 }, { now: 1_700 }, policy);
  assert.equal(s.frozenUntil, 0);
  // The quorum weighed the window: it no longer counts, so nothing freezes
  // again, neither here nor in a restart that replays it.
  assert.equal(breach(s, mint, { ...figure(), now: 1_710 }, policy), null);
  assert.equal(judgeReplayedWindow(s, judged.unjudged, figure, 1_710, policy).action, null);
  // A protocol already frozen at startup settles every mint.
  const frozen = newState();
  frozen.frozenUntil = 5_000;
  assert.equal(judgeReplayedWindow(frozen, new Set([mint]), figure, 1_000, policy).unjudged.size, 0);
});

test("a restart vetoes a loosening that is still pending and leaves a closed one", () => {
  const bytes = new Uint8Array(448) /* Change::LEN */;
  bytes.set(new TextEncoder().encode("BHCHNG01"));
  new DataView(bytes.buffer).setBigUint64(40, 9n, true);
  bytes[48] = 4;
  new DataView(bytes.buffer).setBigInt64(132, 5_000n, true);
  const open = readPendingChange(bytes);
  assert.equal(open.id, 9n);
  assert.equal(open.kind, 4);
  const policy = { ...DEFAULT_POLICY, approvedChanges: [] };
  const veto = pendingChangeVeto(open, policy, 1_000, new Set());
  assert.equal(veto.type, "veto_change");
  assert.equal(veto.changeId, 9n);
  assert.equal(pendingChangeVeto(open, policy, 1_000, new Set(["c9"])), null);
  assert.equal(pendingChangeVeto({ ...open, vetoed: true }, policy, 1_000, new Set()), null);
  assert.equal(pendingChangeVeto(open, policy, 5_000, new Set()), null);
  assert.equal(pendingChangeVeto(open, { ...policy, approvedChanges: [changeApproval(open)] }, 1_000, new Set()), null);
  assert.equal(open.payload.length, 0);
  const floor = { program: "prog", pendingKind: 1, pendingId: 4n, pendingVetoed: false, pendingTarget: "buf" };
  assert.equal(pendingUpgradeVeto(floor, DEFAULT_POLICY, new Set()).proposalId, 4n);
  assert.equal(pendingUpgradeVeto(floor, { ...DEFAULT_POLICY, approvedUpgradeBuffers: ["buf"] }, new Set()), null);
  assert.equal(pendingUpgradeVeto({ ...floor, pendingKind: 0 }, DEFAULT_POLICY, new Set()), null);
});

test("a retried floor veto is dropped when a different proposal is pending", () => {
  const action = { type: "floor_veto", program: "p", proposalId: 4n };
  const open = { pendingKind: 1, pendingId: 4n, pendingVetoed: false };
  assert.equal(vetoRetryDisposition(action, open), "send");
  assert.equal(vetoRetryDisposition(action, { ...open, pendingId: 5n }), "drop");
  assert.equal(vetoRetryDisposition(action, { ...open, pendingKind: 0 }), "drop");
  // Any kind is worth a retried veto while the same proposal waits.
  assert.equal(vetoRetryDisposition(action, { ...open, pendingKind: 3 }), "send");
  assert.equal(vetoRetryDisposition(action, { ...open, pendingVetoed: true }), "drop");
  assert.equal(vetoRetryDisposition(action, null), "keep");
});

test("a retried vault veto stops once the change is closed", () => {
  const action = { type: "veto_change", changeId: 3n };
  assert.equal(vetoRetryDisposition(action, { vetoed: false, executed: false }), "send");
  assert.equal(vetoRetryDisposition(action, { vetoed: true, executed: false }), "drop");
  assert.equal(vetoRetryDisposition(action, { vetoed: false, executed: true }), "drop");
  assert.equal(vetoRetryDisposition(action, null), "keep");
  const bytes = new Uint8Array(448); // Change::LEN
  bytes.set(new TextEncoder().encode("BHCHNG01"));
  bytes[50] = 1;
  assert.deepEqual(readChangeVeto(bytes), { vetoed: false, executed: true });
  assert.equal(readChangeVeto(new Uint8Array(448)), null, "not a change account");
  assert.equal(readChangeVeto(bytes.subarray(0, 447)), null, "too short");
});

test("a lifeboat exit is vetoed unless pre-approved, once per proposal", () => {
  const mintKey = new Uint8Array(32).fill(7);
  const exit = (amount, executableS) => decode({ name: "vault:exit_proposed", fields: [mintKey, u64le(amount), i64le(executableS), PROTOCOL] });
  const e = exit(4_000_000n, 900_000);
  assert.equal(e.kind, "exit_proposed");
  assert.equal(e.amount, 4_000_000n);
  assert.equal(e.executableS, 900_000);
  const s = newState();
  const policy = { ...DEFAULT_POLICY };
  const actions = assess(s, e, { now: 1 }, policy);
  assert.deepEqual(actions.map((a) => [a.type, a.mint, a.executableS]), [["veto_exit", e.mint, 900_000]]);
  assert.deepEqual(assess(s, e, { now: 2 }, policy), [], "the same proposal is vetoed once");
  // A new proposal (the admin proposed again) is a new veto.
  assert.equal(assess(s, exit(4_000_000n, 950_000), { now: 3 }, policy).length, 1);
  // Pre-approved by mint and exact amount; anything else is still vetoed.
  const approved = { ...policy, approvedExits: [`${e.mint}:4000000`] };
  assert.deepEqual(assess(newState(), e, { now: 1 }, approved), []);
  assert.equal(assess(newState(), exit(4_000_001n, 900_000), { now: 1 }, approved).length, 1);
  assert.deepEqual(assess(newState(), e, { now: 1 }, { ...policy, vetoLifeboatExits: false }), []);
  // Replayed history decides nothing; the restart scan does.
  assert.deepEqual(assess(newState(), e, { now: 1 }, policy, false), []);
  const lifeboatIn = decode({ name: "vault:lifeboat_in", fields: [mintKey, u64le(5n), PROTOCOL] });
  assert.deepEqual([lifeboatIn.kind, lifeboatIn.amount], ["lifeboat_in", 5n]);
});

test("a retried exit veto stops once that exit is gone, vetoed or replaced", () => {
  const action = { type: "veto_exit", mint: "m", executableS: 900_000 };
  const open = { exitAmount: 10n, exitVetoed: false, exitExecutableS: 900_000 };
  assert.equal(vetoRetryDisposition(action, open), "send");
  assert.equal(vetoRetryDisposition(action, { ...open, exitAmount: 0n }), "drop");
  assert.equal(vetoRetryDisposition(action, { ...open, exitVetoed: true }), "drop");
  assert.equal(vetoRetryDisposition(action, { ...open, exitExecutableS: 950_000 }), "drop");
  assert.equal(vetoRetryDisposition(action, null), "keep");
  assert.deepEqual(queueFailedVeto(queueFailedVeto([], action), action), [action]);
});

test("a restart vetoes a lifeboat exit that is still pending", () => {
  const vault = { mint: "m", exitAmount: 10n, exitVetoed: false, exitExecutableS: 900_000, exitExpiresS: 1_500_000 };
  const policy = { ...DEFAULT_POLICY };
  assert.equal(pendingExitVeto(vault, policy, 1_000, new Set()).type, "veto_exit");
  assert.equal(pendingExitVeto(vault, policy, 1_000, new Set(["xm:900000"])), null);
  assert.equal(pendingExitVeto({ ...vault, exitAmount: 0n }, policy, 1_000, new Set()), null);
  assert.equal(pendingExitVeto({ ...vault, exitVetoed: true }, policy, 1_000, new Set()), null);
  assert.equal(pendingExitVeto(vault, policy, 1_500_000, new Set()), null, "expired");
  assert.equal(pendingExitVeto(vault, { ...policy, approvedExits: ["m:10"] }, 1_000, new Set()), null);
});

test("every Floor proposal a stolen owner key could make is vetoed unless pre-approved", () => {
  const program = "prog";
  // A Floor proposed event: program, kind, id, target.
  const proposed = (kind, id, target = new Uint8Array(32).fill(9)) =>
    decode({ name: "floor:proposed", fields: [new Uint8Array(32).fill(1), Uint8Array.of(kind), u64le(id), target] });
  for (const kind of [1, 2, 3, 4, 5, 6]) {
    const e = proposed(kind, 10n + BigInt(kind));
    const actions = assess(newState(), e, { now: 1 }, DEFAULT_POLICY);
    assert.equal(actions.length, 1, `kind ${kind} is vetoed`);
    assert.equal(actions[0].proposalId, e.id);
  }
  // Code is approved by buffer, everything else by what it does (never by id:
  // the next id goes to whoever proposes first).
  const code = proposed(2, 12n);
  assert.deepEqual(assess(newState(), code, { now: 1 }, { ...DEFAULT_POLICY, approvedUpgradeBuffers: [code.target] }), []);
  const release = proposed(3, 13n);
  const approveRelease = (target) => ({ ...DEFAULT_POLICY, approvedFloorProposals: [floorApproval({ program: release.program, kind: 3, target, payload: new Uint8Array(0) })] });
  assert.deepEqual(assess(newState(), release, { now: 1 }, approveRelease(release.target)), []);
  assert.equal(assess(newState(), release, { now: 1 }, approveRelease(owner)).length, 1, "another target");
  // After a restart, the same rule from the account, payload included.
  const pending = { program, pendingKind: 3, pendingId: 7n, pendingVetoed: false, pendingTarget: "attacker", pendingPayload: new Uint8Array(0) };
  assert.match(pendingUpgradeVeto(pending, DEFAULT_POLICY, new Set()).reason, /release of the upgrade authority/);
  const approved = { ...DEFAULT_POLICY, approvedFloorProposals: [floorApproval({ program, kind: 3, target: "attacker", payload: new Uint8Array(0) })] };
  assert.equal(pendingUpgradeVeto(pending, approved, new Set()), null);
  assert.equal(pendingUpgradeVeto({ ...pending, pendingPayload: Uint8Array.of(1) }, approved, new Set()).proposalId, 7n, "another payload");
});

test("a queued release's ticket address travels from the event to the cancel", () => {
  const addr = new Uint8Array(32).fill(5);
  const outcome = concat(u64le(0n), u64le(0n), u64le(400n), u64le(7n), i64le(99));
  const e = decode({ name: "vault:released", fields: [new Uint8Array(32).fill(1), new Uint8Array(32).fill(2), outcome, addr, PROTOCOL] });
  assert.equal(e.ticketId, 7n);
  assert.equal(e.ticket, decode({ name: "vault:released", fields: [new Uint8Array(32).fill(1), new Uint8Array(32).fill(2), outcome, addr, PROTOCOL] }).ticket);
  assert.notEqual(e.ticket, null);
  // An all-zero address (nothing queued), or an event from an older build without it, is no address.
  assert.equal(decode({ name: "vault:released", fields: [new Uint8Array(32), new Uint8Array(32), outcome, new Uint8Array(32), PROTOCOL] }).ticket, null);
  assert.equal(decode({ name: "vault:released", fields: [new Uint8Array(32), new Uint8Array(32), outcome] }).ticket, null);
  const s = newState();
  assess(s, e, { worst1h: 1_000_000n, worst24h: 2_000_000n, now: 1 }, DEFAULT_POLICY, false);
  assert.equal(s.pendingTickets.get(7n).address, e.ticket);
  // A later chain scan without an address does not erase it.
  rememberTicket(s, { ticketId: 7n });
  assert.equal(s.pendingTickets.get(7n).address, e.ticket);
  const [cancel] = pendingCancels(s);
  assert.deepEqual([cancel.ticketId, cancel.address], [7n, e.ticket]);
});

test("the keeper executes exactly the approved changes, only while they are due", () => {
  const target = "11111111111111111111111111111111";
  const change = { id: 3n, kind: 2, target, payload: new Uint8Array(0), vetoed: false, executed: false, executableS: 1_000, expiresS: 2_000 };
  const policy = { ...DEFAULT_POLICY, approvedChanges: [changeApproval(change)] };
  assert.equal(dueApprovedChange(change, policy, 1_000, new Set()).changeId, 3n);
  assert.equal(dueApprovedChange(change, policy, 999, new Set()), null, "not yet due");
  assert.equal(dueApprovedChange(change, policy, 2_000, new Set()), null, "expired");
  assert.equal(dueApprovedChange(change, DEFAULT_POLICY, 1_500, new Set()), null, "not approved: vetoed instead, never executed");
  assert.equal(dueApprovedChange({ ...change, vetoed: true }, policy, 1_500, new Set()), null);
  assert.equal(dueApprovedChange({ ...change, executed: true }, policy, 1_500, new Set()), null);
  assert.equal(dueApprovedChange(change, policy, 1_500, new Set(["c3"])), null, "sent once");
  assert.equal(dueApprovedChange(change, { ...policy, executeApproved: false }, 1_500, new Set()), null);
  // Readable straight from a change account.
  const bytes = new Uint8Array(448) /* Change::LEN */;
  bytes.set(new TextEncoder().encode("BHCHNG01"));
  const v = new DataView(bytes.buffer);
  v.setBigUint64(40, 3n, true);
  bytes[48] = 2;
  v.setBigInt64(124, 1_000n, true);
  v.setBigInt64(132, 2_000n, true);
  const read = readPendingChange(bytes);
  assert.deepEqual([read.executableS, read.expiresS], [1_000, 2_000]);
  assert.equal(dueApprovedChange(read, policy, 1_500, new Set()).kind, 2);
});

test("the keeper executes approved Floor proposals when due, but never releases the authority", () => {
  const floor = { program: "prog", pendingKind: 4, pendingId: 7n, pendingVetoed: false, pendingTarget: "x", pendingPayload: Uint8Array.of(2, 1), pendingEta: 1_000, pendingExpires: 2_000 };
  const policy = { ...DEFAULT_POLICY, approvedFloorProposals: [floorApproval({ program: "prog", kind: 4, target: "x", payload: Uint8Array.of(2, 1) })], approvedUpgradeBuffers: ["buf"] };
  assert.equal(dueApprovedFloor(floor, policy, 1_000, new Set()).kind, 4);
  assert.equal(dueApprovedFloor(floor, policy, 999, new Set()), null);
  assert.equal(dueApprovedFloor(floor, policy, 2_000, new Set()), null);
  assert.equal(dueApprovedFloor(floor, DEFAULT_POLICY, 1_500, new Set()), null, "not approved");
  assert.equal(dueApprovedFloor({ ...floor, pendingVetoed: true }, policy, 1_500, new Set()), null);
  assert.equal(dueApprovedFloor(floor, policy, 1_500, new Set(["eprog:7"])), null);
  assert.equal(dueApprovedFloor({ ...floor, pendingPayload: Uint8Array.of(2, 2) }, policy, 1_500, new Set()), null, "another guardian set");
  // Code by buffer.
  assert.equal(dueApprovedFloor({ ...floor, pendingKind: 1, pendingTarget: "buf" }, policy, 1_500, new Set()).kind, 1);
  assert.equal(dueApprovedFloor({ ...floor, pendingKind: 1, pendingTarget: "other" }, policy, 1_500, new Set()), null);
  // Releasing the upgrade authority closes Floor's config: always a person's call.
  assert.equal(dueApprovedFloor({ ...floor, pendingKind: 3 }, { ...policy, approvedFloorProposals: [floorApproval({ program: "prog", kind: 3, target: "x", payload: Uint8Array.of(2, 1) })] }, 1_500, new Set()), null);
});

test("the keeper's execute instruction names the right target for each kind of change", async () => {
  const { executeChangeIx } = await import("../guardian/keeper.mjs");
  const { b58encode: enc, findPda, key: k, u64le: le, IDS } = await import("../lib/solana.mjs");
  const vaultProgram = "HK5FbaLtvNSPHj9HYbuStfVxXktkoMejJ9GEjn8WCY1b";
  const protocol = "26dY2HWrczKyPYh8jB4cBgzFsf5gkYo789BfCBQXRvSq";
  const payer = "E3VZyofZZJLJWt6kjzEPUWedMTFUdkpoogGDbR6RF7xC";
  const mint = "CBK36QrH6fzjrDYwkKHF6jeEAEfHcm8iSVN9BZrCxHSB";
  const vault = "7qrrXwX5uYeCDTfdQbbRNJC7tdLYRFCLfq6sswKuZqZw";
  const build = (kind, target, mintOwner) => executeChangeIx({ vaultProgram, protocol, payer, defaultMint: mint, changeId: 5n, kind, target, mintOwner });
  const names = (ix) => ix.accounts.map((a) => enc(a.pubkey));
  const [change] = await findPda(["change", k(protocol), le(5n)], k(vaultProgram));
  // A protocol-level change (guardians): the protocol stands in as the target.
  const guardians = await build(2, "11111111111111111111111111111111");
  assert.deepEqual(names(guardians).slice(0, 4), [protocol, enc(change), protocol, payer]);
  assert.equal(guardians.data[0], 20);
  assert.deepEqual(guardians.accounts.map((a) => [!!a.writable, !!a.signer]), [[true, false], [true, false], [true, false], [true, true], [false, false], [false, false], [false, false]]);
  // SetLimits: the vault.
  assert.equal(names(await build(0, vault))[2], vault);
  // UpsertAsset: the asset record, the mint, and the mint's token program.
  const token2022 = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
  const asset = await build(1, mint, token2022);
  const [assetPda] = await findPda(["asset", k(protocol), k(mint)], k(vaultProgram));
  assert.deepEqual(names(asset).slice(2), [enc(assetPda), payer, mint, token2022, enc(IDS.system)]);
});

// --- incident hold ------------------------------------------------------------
// A stolen admin key stays stolen when a 24h freeze ends. Without the hold a
// patient attacker waits each freeze out and takes one more burst a day.

test("incident hold: renews a guardian freeze near its end, never past the hold", () => {
  const H = DEFAULT_POLICY.holdIncidentS, F = DEFAULT_POLICY.freezeSecs;
  const s = newState();
  assert.equal(incidentHold(s, 0, 1_000), null, "no incident, no hold");
  openIncident(s, 1_000);
  openIncident(s, 5_000); // a renewal landing keeps the incident's start
  assert.equal(s.incidentSince, 1_000);
  assert.equal(incidentHold(s, 1_000 + F, 2_000), null, "plenty of freeze left");
  const r = incidentHold(s, 1_000 + F, 1_000 + F - 3_600);
  assert.equal(r.type, "freeze");
  assert.equal(r.secs, F);
  // Already thawed (the guardian was down): freeze again at once.
  assert.equal(incidentHold(s, 1_000 + F, 1_000 + F + 10).secs, F);
  // The last renewal is cut to the hold's end.
  assert.equal(incidentHold(s, 0, 1_000 + H - 600).secs, 600);
  // At the end the incident closes.
  assert.equal(incidentHold(s, 0, 1_000 + H), null);
  assert.equal(s.incidentSince, null);
});

test("incident hold: a freeze in flight is not doubled; 0 turns the hold off", () => {
  const s = newState();
  openIncident(s, 0);
  s.freezing = true;
  assert.equal(incidentHold(s, 0, 100), null);
  s.freezing = false;
  assert.equal(incidentHold(s, 0, 100, { ...DEFAULT_POLICY, holdIncidentS: 0 }), null);
  assert.ok(incidentHold(s, 0, 100));
});

test("incident hold: a quorum unfreeze ends it; a freeze that runs out does not", () => {
  const s = newState();
  openIncident(s, 0);
  // Ran out: the end stays where it was. Renewed: the end moves later.
  observeFreezeEnd(s, 86_400, 86_400);
  observeFreezeEnd(s, 86_400, 172_800);
  assert.equal(s.incidentSince, 0);
  // Lifted early by a quorum: the end moved earlier (to the moment it ran).
  observeFreezeEnd(s, 86_400, 50_000);
  assert.equal(s.incidentSince, null);
  // A guardian restarted long after, having missed that unfreeze, still sees
  // it from the saved end: comparing ends, not clocks (a restart at 200,000
  // with the old rule froze again against the quorum's decision).
  const restarted = newState();
  openIncident(restarted, 0);
  observeFreezeEnd(restarted, 86_400, 50_000);
  assert.equal(restarted.incidentSince, null);
  assert.equal(incidentHold(restarted, 50_000, 200_000), null);
  assert.equal(incidentHold(s, 50_000, 50_010), null);
  // The unfrozen event closes it the same way.
  openIncident(s, 60_000);
  assess(s, { kind: "unfrozen", scope: 0 }, { now: 60_100 });
  assert.equal(s.incidentSince, null);
  // One vault unfrozen is not the protocol.
  openIncident(s, 70_000);
  assess(s, { kind: "unfrozen", scope: 1 }, { now: 70_100 });
  assert.equal(s.incidentSince, 70_000);
});

test("a replaced recovery key is decoded from both programs", () => {
  const k = new Uint8Array(32).fill(7);
  assert.deepEqual(decode({ name: "vault:recovery_replaced", fields: [k, Uint8Array.of(3), PROTOCOL] }), { kind: "recovery_replaced", recovery: b58encodeForTest(k), protocol: PROTOCOL_ID });
  const prog = new Uint8Array(32).fill(1);
  assert.deepEqual(decode({ name: "floor:recovery_replaced", fields: [prog, k, Uint8Array.of(3)] }), { kind: "recovery_replaced", program: b58encodeForTest(prog), recovery: b58encodeForTest(k) });
  // All zero is a removed key, not the key 1111….
  assert.equal(decode({ name: "vault:recovery_replaced", fields: [new Uint8Array(32), Uint8Array.of(3), PROTOCOL] }).recovery, null);
  assert.equal(decode({ name: "floor:recovery_replaced", fields: [prog, new Uint8Array(32), Uint8Array.of(3)] }).recovery, null);
});

test("a Vault event names its protocol last; one that names none, or too few fields, names none", () => {
  assert.equal(released({ instant: 1n }).protocol, PROTOCOL_ID);
  assert.equal(unfrozenEvent(0).protocol, PROTOCOL_ID);
  // An older build appended nothing: its last field (a ticket, a recovery
  // key) must not pass for the protocol.
  const outcome = concat(u64le(0), u64le(1), u64le(0), u64le(0), i64le(0));
  assert.equal(decode({ name: "vault:released", fields: [key(mint), key(owner), outcome, PROTOCOL] }).protocol, null);
  assert.equal(decode({ name: "vault:recovery_replaced", fields: [PROTOCOL, Uint8Array.of(3)] }).protocol, null);
  assert.equal(decode({ name: "vault:unfrozen", fields: [Uint8Array.of(0), Uint8Array.of(3)] }).protocol, null);
});

test("an approval is spent once its change has executed; a thief's copy is then vetoed and never executed", () => {
  // The operators approved rotating the admin to `fresh`; it ran as change 4.
  // A thief still holding an admin key proposes the same content again.
  const fresh = owner;
  const content = changeApproval({ kind: 3, target: fresh, payload: new Uint8Array(0) });
  const policy = checkPolicy({ ...DEFAULT_POLICY, approvedChanges: [content] });
  const ran = { id: 4n, kind: 3, target: fresh, payload: new Uint8Array(0), vetoed: false, executed: true, executableS: 1_000, expiresS: 2_000 };
  const again = { ...ran, id: 11n, executed: false, executableS: 5_000, expiresS: 6_000 };
  const s = newState();
  assert.equal(consumeApproval(s.consumed, policy.approvedChanges, changeApproval(ran), "c4", 2_000), content);
  assert.equal(consumeApproval(s.consumed, policy.approvedChanges, changeApproval(ran), "c4", 2_000), null, "the same execution spends nothing more");
  assert.equal(pendingChangeVeto(again, policy, 4_000, s.vetoed, s.consumed).changeId, 11n);
  assert.equal(dueApprovedChange(again, policy, 5_500, new Set(), s.consumed), null);
  const live = decode({ name: "vault:change_proposed", fields: [u64le(11), Uint8Array.of(3), key(fresh), i64le(5_000), PROTOCOL] });
  assert.equal(assess(s, live, { worst1h, now: 4_000 }, policy)[0].type, "veto_change", "vetoed live, not even read");
  // Before it ran, the approval held; approving the content again takes a
  // second approval (with an expiry, so the two differ).
  assert.equal(pendingChangeVeto(again, policy, 4_000, new Set(), new Map()), null);
  const twice = checkPolicy({ ...DEFAULT_POLICY, approvedChanges: [content, `${content}@9000`] });
  assert.equal(pendingChangeVeto(again, twice, 4_000, new Set(), s.consumed), null);
  assert.equal(dueApprovedChange(again, twice, 5_500, new Set(), s.consumed).approval, content);
  // The keeper spends exactly one of them per execution.
  consumeApproval(s.consumed, twice.approvedChanges, content, "c11", 5_500);
  assert.equal(pendingChangeVeto({ ...again, id: 12n }, twice, 4_000, new Set(), s.consumed).changeId, 12n);
});

test("an approval with an expiry approves nothing from then on; the old format still works", () => {
  const content = changeApproval({ kind: 0, target: mint, payload: Uint8Array.of(1) });
  const policy = checkPolicy({ ...DEFAULT_POLICY, approvedChanges: [`${content}@3000`] });
  const change = { id: 5n, kind: 0, target: mint, payload: Uint8Array.of(1), vetoed: false, executed: false, executableS: 2_000, expiresS: 4_000 };
  assert.equal(pendingChangeVeto(change, policy, 2_999, new Set()), null);
  assert.equal(dueApprovedChange(change, policy, 2_500, new Set()).changeId, 5n);
  assert.equal(pendingChangeVeto(change, policy, 3_000, new Set()).changeId, 5n, "expired: vetoed");
  assert.equal(dueApprovedChange(change, policy, 3_500, new Set()), null, "expired: not executed");
  const live = decode({ name: "vault:change_proposed", fields: [u64le(5), Uint8Array.of(0), key(mint), i64le(2_000), PROTOCOL] });
  assert.equal(assess(newState(), live, { worst1h, now: 3_000 }, policy)[0].type, "veto_change");
  assert.deepEqual(parseApproval(`${content}@3000`), { content, version: null, expiresS: 3_000 });
  assert.deepEqual(parseApproval(content), { content, version: null, expiresS: null });
  assert.deepEqual(parseApproval(`${content}#7@3000`), { content, version: 7, expiresS: 3_000 });
  assert.throws(() => checkPolicy({ ...DEFAULT_POLICY, approvedChanges: [`${content}@soon`] }), /approvedChanges/);
  // Floor approvals too, by content, spent once.
  const floor = { program: owner, pendingKind: 5, pendingId: 2n, pendingVetoed: false, pendingTarget: mint, pendingPayload: new Uint8Array(0), pendingEta: 1_000, pendingExpires: 9_000 };
  const fcontent = floorApproval({ program: owner, kind: 5, target: mint, payload: new Uint8Array(0) });
  const fpolicy = checkPolicy({ ...DEFAULT_POLICY, approvedFloorProposals: [`${fcontent}@5000`] });
  assert.equal(dueApprovedFloor(floor, fpolicy, 1_500, new Set(), new Map()).approval, fcontent);
  assert.equal(pendingUpgradeVeto(floor, fpolicy, new Set(), { now: 5_000 }).proposalId, 2n, "expired");
  const spent = new Map([[`${fcontent}@5000`, `e${owner}:1`]]);
  assert.equal(pendingUpgradeVeto(floor, fpolicy, new Set(), { now: 1_500, consumed: spent }).proposalId, 2n, "spent");
  assert.equal(dueApprovedFloor(floor, fpolicy, 1_500, new Set(), spent), null);
});

test("a live proposal that may be approved is read by id: approved, vetoed on payload, or vetoed when unreadable too long", () => {
  const content = changeApproval({ kind: 0, target: mint, payload: Uint8Array.of(1) });
  const policy = { ...DEFAULT_POLICY, approvedChanges: [content], approvalCheckGiveUpS: 600 };
  const change = { id: 7n, kind: 0, target: mint, payload: Uint8Array.of(1), vetoed: false, executed: false, executableS: 2_000, expiresS: 9_000 };
  assert.equal(checkProposedChange(7n, change, policy, 100, 100, new Set(), new Map()), "ok");
  assert.equal(checkProposedChange(7n, { ...change, payload: Uint8Array.of(2) }, policy, 100, 100, new Set(), new Map()).type, "veto_change");
  // The program-account scan may be failing: the change's own account decides.
  assert.equal(checkProposedChange(7n, undefined, policy, 699, 100, new Set(), new Map()), "wait");
  const veto = checkProposedChange(7n, undefined, policy, 700, 100, new Set(), new Map());
  assert.deepEqual([veto.type, veto.changeId], ["veto_change", 7n], "unread is not approved");
  assert.equal(checkProposedChange(7n, undefined, policy, 700, 100, new Set(["c7"]), new Map()), "ok", "already vetoed");
});

test("a failed cancel backs off; a refusal no retry changes stops it", () => {
  const refused = (code) => Object.assign(new Error("sendTransaction: simulation failed"), { rpcError: { code: -32002, data: { err: { InstructionError: [2, { Custom: code }] } } } });
  let r = afterCancelFailure(undefined, new Error("connection reset"), 0);
  assert.deepEqual([r.final, r.failures, r.at], [null, 1, CANCEL_RETRY_MS]);
  r = afterCancelFailure(r, new Error("connection reset"), 0);
  assert.equal(r.at, 2 * CANCEL_RETRY_MS);
  for (let i = 0; i < 20; i++) r = afterCancelFailure(r, new Error("x"), 0);
  assert.equal(r.at, 600_000, "capped at 10 minutes");
  assert.equal(afterCancelFailure(undefined, refused(8010), 0).final, "WrongVault");
  // NotGuardian is not for good: the key can be a live guardian again. The
  // cancel waits the longest backoff instead of never (finding 71).
  const notGuardian = afterCancelFailure(undefined, refused(8006), 0);
  assert.deepEqual([notGuardian.final, notGuardian.at], [null, 600_000]);
  assert.equal(afterCancelFailure(undefined, refused(8052), 0).final, "WrongTicket");
  // A confirmed failure carries the error in its message.
  assert.equal(afterCancelFailure(undefined, new Error('transaction x failed: {"InstructionError":[2,{"Custom":8052}]}'), 0).final, "WrongTicket");
  assert.equal(afterCancelFailure(undefined, refused(8049), 0).final, null, "anything else is retried");
  assert.equal(programErrorCode(new Error("no code")), null);
});

test("a stale ticket scan after a close does not count the ticket again; ids go after 72h (finding 84)", () => {
  const s = newState();
  const now = 10_000;
  assess(s, released({ queued: 150_000n * USDC, ticketId: 7n }), { worst1h, now }, DEFAULT_POLICY, false);
  assess(s, { kind: "ticket_closed", ticketId: 7n }, { now: now + 60 }, DEFAULT_POLICY, false);
  // A node that has not seen the close lists the ticket again in its scan.
  assess(s, released({ queued: 150_000n * USDC, ticketId: 7n }), { worst1h, now: now + 120 }, DEFAULT_POLICY, false);
  assert.equal(s.outflows.reduce((t, o) => t + o.amount, 0n), 150_000n * USDC, "counted once");
  // 72h later, another close prunes it.
  assess(s, { kind: "ticket_closed", ticketId: 8n }, { now: now + 3 * 86_400 + 61 }, DEFAULT_POLICY, false);
  assert.equal(s.tickets.has(7n), false);
});

test("a simulated freeze ends its retries only on the refusals it names", () => {
  // A non-null result ends sendEscalating's loop at its next check.
  for (const err of [null, undefined, "BlockhashNotFound", { InstructionError: [0, "ProgramFailedToComplete"] }]) {
    assert.equal(freezeRefusal(err), null, JSON.stringify(err));
  }
  for (const err of ["InsufficientFundsForFee", "AccountNotFound", { InsufficientFundsForRent: { account_index: 0 } }]) {
    const e = freezeRefusal(err);
    assert.ok(e.message.includes(`cannot be paid for (${JSON.stringify(err)})`), e.message);
    assert.equal(e.simulatedErr, err);
  }
  // Custom 0 is a code too.
  for (const code of [8006, 0]) {
    const vault = { InstructionError: [0, { Custom: code }] };
    assert.match(freezeRefusal(vault).message, new RegExp(`the Vault refuses this freeze \\(custom error ${code};`));
    assert.equal(freezeRefusal(vault).simulatedErr, vault);
  }
});
