// The site's modules (cloud/site/*.mjs) in Node: formatting, the event
// stream, the timeline's reduction (on the recorded end-to-end trace), the
// throwaway key, the Wallet Standard signer, the trade arithmetic and the
// error names. Then, if the demo service answers (QUAY_API, default
// http://127.0.0.1:21600/api), the whole trade flow and one robbery through
// it, as the pages do them; skipped with a message when it does not.

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { units, usdc, signed, parseUnits, millis, percent, duration, short, money, usdc2, dollars, sol2, utc } from "../site/format.mjs";
import { parseSse, Api } from "../site/api.mjs";
import { apiBase, explorer } from "../site/config.mjs";
import { nameOf, explain, explainName } from "../site/errors.mjs";
import { initial, reduce, replay, items, freezeFacts, verdict, recordedRun, replayRecorded } from "../site/timeline.mjs";
import { makeThrowaway, loadThrowaway, forgetThrowaway } from "../site/keys.mjs";
import { discoverWallets, walletSigner, firstSignature } from "../site/wallet.mjs";
import { applyTrade, perpQuote, eventQuote, liquidationPrice, positionRows } from "../site/quote.mjs";
import { proxyRpc, venueClient, tokenAccountOf, tokenBalance, readBook, randomNonce, sendTx, simulate } from "../site/chain.mjs";
import { errorName } from "../deploy/errors.mjs";
import { sseFrame } from "../demo/server.mjs";
import { compileMessage, b58encode, key } from "../lib/solana.mjs";
import { KIND, ONE, freeCollateral, initialMargin, traderMargin, openMarketIds } from "../lib/quay.mjs";
import { cells, dryCount, floodOrder, doorCells, drawnLevel, pct1, whole, shareWords, secs, verdict as sayVerdict, doorWords, caption, waterline, lostOf, stillOwed, burstCapacity, allowanceState, allowanceReason, allowanceShort, limitShares, plainNote, bulkheadNote, dots, COMPARTMENTS, COLS, DECKS, BREACH, SINK, shareOf } from "../site/story.mjs";

const TRACE = JSON.parse(readFileSync(new URL("../site/trace.json", import.meta.url), "utf8"));
const U64_MAX = (1n << 64n) - 1n;

// --- format ----------------------------------------------------------------------------

test("amounts are formatted from BigInt with every digit, never through a float", () => {
  assert.equal(units(0n), "0");
  assert.equal(units(1n), "0.000001");
  assert.equal(units(1_234_500_000n), "1,234.5");
  assert.equal(units("309999999889"), "309,999.999889");
  assert.equal(units(U64_MAX), "18,446,744,073,709.551615");
  assert.equal(units(-2_500_000n), "−2.5");
  assert.equal(usdc(20_000_000_000n), "20,000 USDC");
  assert.equal(units(50_000_000n, 9), "0.05");
  assert.equal(signed(900_000_000n), "+900");
  assert.equal(signed(0n), "0");
  assert.equal(signed(-1n), "−0.000001");
  assert.equal(short("6M2ieXxD8tkufn8J7xFu51tPmDfcrFfcJtM1Vg86HLcB"), "6M2i…HLcB");
});

test("on screen, USDC and SOL show two decimals, prices in dollars and cents, times to the minute in UTC", () => {
  assert.equal(money(72_597_195n), "72.60");
  assert.equal(dollars(72_597_195n), "$72.60");
  assert.equal(dollars(290_388_780n), "$290.39");
  assert.equal(usdc2(1_234_567_891n), "1,234.57 USDC");
  assert.equal(usdc2(1_000_000_000n), "1,000 USDC", "whole amounts drop the .00");
  assert.equal(usdc2(4_995_000n), "5 USDC", "rounded half up");
  assert.equal(money(-2_500_000n), "−2.50");
  assert.equal(sol2(50_000_000n), "0.05 SOL");
  assert.equal(utc(1_796_286_225, { seconds: false }), "08:23 UTC");
  assert.equal(utc(1_796_286_225), "08:23:45 UTC");
});

test("typed amounts parse to base units exactly, and anything else is refused", () => {
  assert.deepEqual(parseUnits("12.5"), { value: 12_500_000n });
  assert.deepEqual(parseUnits(" 1000 "), { value: 1_000_000_000n });
  assert.deepEqual(parseUnits(".5"), { value: 500_000n });
  assert.deepEqual(parseUnits("0.000001"), { value: 1n });
  assert.deepEqual(parseUnits("18446744073709.551615"), { value: U64_MAX });
  for (const bad of ["", "abc", "1e3", "-1", "1,000", "1.2.3", "0.0000001", ".", "+5", "Infinity", "0x10"]) assert.ok(parseUnits(bad).error, bad);
});

test("durations, milliseconds and percentages read as a person says them", () => {
  assert.equal(millis(499), "499 ms");
  assert.equal(millis(1832), "1.8 s");
  assert.equal(millis(-320), "-320 ms");
  assert.equal(percent(200), "2%");
  assert.equal(percent(250), "2.5%");
  assert.equal(percent(5), "0.05%");
  assert.equal(duration(45), "45 s");
  assert.equal(duration(21_600), "6 h");
  assert.equal(duration(3 * 86_400 + 3600), "3 d 1 h");
});

test("the API base is one setting: the query, else the meta tag, else /api", () => {
  assert.equal(apiBase(), "/api");
  assert.equal(apiBase({ meta: "https://x.example/api/" }), "https://x.example/api");
  assert.equal(apiBase({ search: "?api=http://127.0.0.1:21600/api", meta: "/api" }), "http://127.0.0.1:21600/api");
  assert.equal(explorer("devnet", "tx", "abc"), "https://explorer.solana.com/tx/abc?cluster=devnet");
  assert.equal(explorer("devnet", "address", "abc"), "https://explorer.solana.com/address/abc?cluster=devnet");
  assert.equal(explorer("localnet", "tx", "abc"), null);
});

// --- the stream --------------------------------------------------------------------------

test("server-sent events are parsed across chunk boundaries, comments skipped", () => {
  const text = sseFrame("theft", { id: "a", venue: "plain" }) + ": keepalive\n\n" + sseFrame("step", { step: "payout 1", amount: 20_000_000_000n });
  const all = parseSse(text);
  assert.deepEqual(all.events.map((e) => e.event), ["theft", "step"]);
  assert.equal(all.events[1].data.amount, "20000000000");
  assert.equal(all.rest, "");
  // the same text in arbitrary pieces gives the same events
  for (const cut of [1, 7, 20, text.length - 3]) {
    const a = parseSse(text.slice(0, cut));
    const b = parseSse(a.rest + text.slice(cut));
    assert.deepEqual([...a.events, ...b.events], all.events, `cut at ${cut}`);
  }
  assert.deepEqual(parseSse("event: x\r\ndata: {\"a\":1}\r\n\r\n").events, [{ event: "x", data: { a: 1 } }]);
});

// --- error names ---------------------------------------------------------------------------

test("the site's error names are the programs' own (cloud/deploy/errors.mjs)", () => {
  for (let code = 8000; code < 8100; code++) {
    const want = errorName({ InstructionError: [0, { Custom: code }] });
    assert.equal(nameOf(code).name, want, `code ${code}`);
  }
  for (let code = 9000; code < 9100; code++) {
    const want = errorName({ InstructionError: [0, { Custom: code }] });
    assert.equal(nameOf(code).name, want, `code ${code}`);
  }
  const e = explain({ InstructionError: [1, { Custom: 9026 }] });
  assert.equal(e.name, "BudgetExhausted");
  assert.equal(e.program, "Quay");
  assert.match(e.todo, /budget/);
  assert.equal(explain({ InstructionError: [0, { Custom: 1 }] }).name, "InsufficientFunds");
  assert.match(explain("AccountNotFound").todo, /faucet/);
  assert.match(explainName("InsufficientMargin").todo, /Deposit more/);
});

// --- the timeline, on the recorded run --------------------------------------------------------

const RUNS = [];
for (const sc of TRACE.scenarios) for (const r of sc.runs) if (r.totals) RUNS.push({ sc: sc.name, venue: r.venue, key: r.key, variant: r.variant ?? null });

test("every recorded theft replays into a timeline whose running tally equals the service's totals", () => {
  assert.ok(RUNS.length >= 8, `the trace has ${RUNS.length} thefts`);
  for (const r of RUNS) {
    const rec = recordedRun(TRACE, r);
    assert.ok(rec, `${r.sc} ${r.venue} ${r.key}`);
    // the tally as the steps arrive, before the totals replace it
    const before = replay(r.venue, rec.events.filter((e) => e.event !== "done"));
    const t = TRACE.scenarios.find((s) => s.name === rec.scenario).runs.find((x) => x.venue === r.venue && x.key === r.key && (x.variant ?? null) === r.variant).totals;
    assert.equal(before.tally.asked, BigInt(t.ordered), `${rec.scenario} ${r.venue} asked`);
    assert.equal(before.tally.paid, BigInt(t.paid), `${rec.scenario} ${r.venue} paid`);
    assert.equal(before.tally.queued, BigInt(t.queued), `${rec.scenario} ${r.venue} queued`);
    assert.equal(before.tally.backed, BigInt(t.backed));
    assert.equal(before.tally.instant, BigInt(t.instant));
    const s = replayRecorded(rec, r.venue);
    assert.equal(s.phase, "ended");
    assert.equal(s.tally.before, BigInt(t.vaultBefore));
    assert.equal(s.tally.now, BigInt(t.vaultAfter));
    // the freeze sits after every step that landed before it was seen
    const list = items(s);
    const fi = list.findIndex((x) => x.type === "freeze");
    if (r.venue === "plain") assert.equal(fi, -1);
    if (fi >= 0) {
      for (const x of list.slice(0, fi)) assert.ok(x.step.at === undefined || x.step.at <= t.frozenSeenAt);
      for (const x of list.slice(fi + 1)) if (x.type === "step") assert.ok(x.step.at > t.frozenSeenAt);
      assert.equal(list[fi].freeze.rule, s.recorded.freezeRule, "the recording names the rule");
    }
  }
});

test("a recorded oracle theft ends with the thief holding the burst on the Bulkhead venue and the budget on the plain one", () => {
  const b = replayRecorded(recordedRun(TRACE, { venue: "bulkhead", key: "oracle", variant: "left" }), "bulkhead");
  const vb = verdict(b);
  // the price watch may freeze before any profit is paid (kept 0); never more than the burst
  assert.ok(vb.kept >= 0n && vb.kept <= 20_000_000_000n, `kept ${vb.kept}`);
  assert.equal(vb.ownBack, 10_000_000_000n);
  assert.equal(vb.cancelled, vb.queued);
  assert.equal(vb.pendingAfter, 0);
  const p = replayRecorded(recordedRun(TRACE, { venue: "plain", key: "oracle", variant: "left" }), "plain");
  const vp = verdict(p, { budgetPerHour: 19_999_998_000n });
  assert.equal(vp.stake, 10_000_000_000n);
  assert.equal(vp.taken, 20_000_000_000n);
  assert.equal(vp.honestKnown, true);
  assert.equal(vp.honest.works, false);
  assert.equal(vp.honest.why, "BudgetExhausted");
  const admin = verdict(replayRecorded(recordedRun(TRACE, { venue: "plain", key: "admin" }), "plain"));
  assert.equal(admin.left, 0n, "the stolen admin key empties the plain venue");
  assert.equal(recordedRun(TRACE, { venue: "plain", key: "oracle", variant: "patient" }), null, "no plain patient run was recorded");
});

test("a live freeze is attributed to a rule only when the facts say which", () => {
  const steps = [
    { event: "theft", data: { venue: "bulkhead", key: "oracle" } },
    { event: "step", data: { step: "false price", kind: "price", price: "400", at: 1000, signature: "s1" } },
    { event: "step", data: { step: "payout 1", kind: "payout", amount: "10", outcome: { backed: "10", instant: "0", queued: "0", ticketId: "0", etaS: 0 }, at: 3000 } },
  ];
  const totals = (seen) => ({ event: "done", data: { totals: { ordered: "10", paid: "10", backed: "10", instant: "0", queued: "0", refused: 0, cancelled: "0", pendingAfter: 0, tickets: [], vaultBefore: "100", vaultAfter: "90", frozenSeenAt: seen, frozenAfterFalsePriceMs: seen - 1000, frozenAfterUnbackedMs: null, frozenBeforeFirstPayout: seen < 3000, freeze: { signature: "f", slot: 9 } } } });
  // frozen before any unbacked payout (the only payout was its own deposit): the price watch
  let f = freezeFacts(replay("bulkhead", [...steps, totals(2000)]));
  assert.equal(f.rule, "price watch");
  assert.equal(f.beforeUnbacked, true);
  // after an unbacked payout: not said
  const unbacked = [...steps.slice(0, 2), { event: "step", data: { ...steps[2].data, outcome: { backed: "0", instant: "10", queued: "0", ticketId: "0", etaS: 0 } } }];
  f = freezeFacts(replay("bulkhead", [...unbacked, totals(3500)]));
  assert.equal(f.rule, null);
  assert.equal(f.beforeUnbacked, false);
  // no freeze, no row
  assert.equal(freezeFacts(replay("bulkhead", [...steps, { event: "done", data: { totals: { ...totals(0).data.totals, frozenSeenAt: null } } }])), null);
  // an error ends the run as failed
  const failed = reduce(initial("plain"), { event: "error", data: { error: "boom" } });
  assert.equal(reduce(failed, { event: "end", data: {} }).phase, "failed");
});

// --- the first screen: water, verdicts, labels (story.mjs) ---------------------------------

test("whole USDC rounds half up and groups; the share is said in words to a tenth of a percent", () => {
  assert.equal(whole(0n), "0");
  assert.equal(whole(499_999n), "0");
  assert.equal(whole(500_000n), "1");
  assert.equal(whole(1_005_000_000_000n), "1,005,000");
  assert.equal(whole(36_600_000n), "37");
  assert.equal(shareWords(20_000n, 1_005_000n, 985_000n), "Two percent.");
  assert.equal(shareWords(18_000n, 1_005_000n, 987_000n), "1.8 percent.");
  assert.equal(shareWords(1_005_000n, 1_005_000n, 0n), "All of it.");
  assert.equal(shareWords(37n, 1_000_000n, 999_963n), "Less than a tenth of a percent.");
  assert.equal(shareWords(150_000n, 1_000_000n, 850_000n), "15.0 percent.");
  assert.equal(secs(509), "0.5 s");
  assert.equal(secs(2_249), "2.2 s");
});

test("the hold is 10 columns by 5 decks; water floods from the breach along the bottom deck, then the deck above", () => {
  assert.equal(COLS * DECKS, COMPARTMENTS);
  const order = floodOrder();
  assert.equal(order.length, 50);
  assert.equal(new Set(order).size, 50, "every compartment once");
  // the bottom deck first, outward from the breach column, nearer side first on a tie
  assert.deepEqual(order.slice(0, 10), [4, 3, 5, 2, 6, 1, 7, 0, 8, 9].map((c) => 40 + c));
  assert.deepEqual(order.slice(10, 12), [34, 33]);
  const before = 1_000_000_000_000n; // 1,000,000 USDC: a compartment is 20,000
  let cs = cells(0n, 0n, before);
  assert.equal(cs.length, COMPARTMENTS);
  assert.equal(dryCount(cs), 50);
  assert.deepEqual(doorCells(cs), [(DECKS - 1) * COLS + BREACH], "nothing wet: the doors are drawn at the breach");
  assert.deepEqual([cs[44].col, cs[44].deck], [BREACH, DECKS - 1], "a cell's index is deck × 10 + column");
  cs = cells(20_000_000_000n, 0n, before);
  assert.equal(cs[44].wet, 1);
  assert.equal(dryCount(cs), 49);
  assert.deepEqual(doorCells(cs), [44]);
  // a part fills to its share; the queued amount outlines the next compartments in the flood order
  cs = cells(30_000_000_000n, 30_000_000_000n, before);
  assert.deepEqual([44, 43, 45, 42, 46].map((i) => [cs[i].wet, cs[i].queued]), [[1, false], [0.5, false], [0, true], [0, true], [0, false]]);
  assert.deepEqual(doorCells(cs), [43, 44]);
  // 27 compartments: the two bottom decks, then seven of the third from the breach outward
  cs = cells((before * 27n) / 50n, 0n, before);
  assert.equal(dryCount(cs), 23);
  for (let i = 30; i < 50; i++) assert.equal(cs[i].wet, 1, `cell ${i}`);
  assert.deepEqual([20, 21, 27, 28].map((i) => cs[i].wet), [0, 1, 1, 0]);
  assert.equal(dryCount(cells(before, 0n, before)), 0);
  assert.equal(dryCount(cells(1n, 0n, 0n)), 50, "no vault, no water");
  // the plain hold: one compartment to the share lost; it sinks at 99%
  assert.equal(shareOf(990_000n, 1_000_000n) >= SINK, true);
  assert.equal(shareOf(10_000n, 1_000_000n) >= SINK, false);
  // a small loss is drawn at least 3 units deep, with its true percentage beside it
  assert.equal(drawnLevel(0.008, 3 / 90), 3 / 90);
  assert.equal(drawnLevel(0, 3 / 90), 0);
  assert.equal(drawnLevel(0.5, 3 / 90), 0.5);
  assert.equal(pct1(8n, 1_000n), "0.8%");
  assert.equal(pct1(10_000_000_000n, 1_005_000_000_000n), "1.0%");
  assert.equal(pct1(0n, 1_000n), "0.0%");
  assert.equal(pct1(1n, 0n), "");
});

test("the sea meets each berth at 62% of its own ship's layout box, so a sunk ship keeps the line it had afloat", () => {
  assert.equal(waterline(120, 100), 182);
  assert.equal(waterline(0, 150), 93);
  // the ship's transform is not part of its layout box: the same inputs before and after it sinks
  assert.equal(waterline(120, 100), waterline(120, 100));
});

/** Sentences in a verdict body: full stops that end one (not a decimal point). */
const sentences = (t) => (t.match(/\.(\s|$)/g) ?? []).length;

const KEYS3 = [["admin", null], ["oracle", "left"], ["oracle", "oneTransaction"], ["oracle", "patient"], ["resolver", null]];

test("every verdict sentence is supported by the recorded totals, for each key and venue", () => {
  const seen = [];
  for (const [key, variant] of KEYS3) for (const venue of ["plain", "bulkhead"]) {
    const rec = recordedRun(TRACE, { venue, key, variant });
    if (!rec) continue;
    const st = replayRecorded(rec, venue);
    const d = st.done;
    const perS = BigInt(TRACE.world.plain.budgetPerS);
    const v = sayVerdict({ venue, key, st, budgetPerS: perS });
    seen.push(`${venue}/${key}/${variant}`);
    // the figure is what the venue lost: the service's own count of other people's money
    assert.equal(v.amount, d.stolen, `${venue} ${key}`);
    assert.equal(v.amount, lostOf(st), `${venue} ${key}: the water and the figure agree`);
    assert.equal(v.exact, `${d.stolen} base units`);
    if (d.stolen === 0n) assert.equal(v.head, "Lost nothing.");
    else assert.equal(v.head, `Lost ${whole(d.stolen)} USDC.`);
    if (d.vaultAfter === 0n) assert.equal(v.em, "All of it.");
    if (venue === "plain") {
      const last = [...st.steps].reverse().find((s) => s.kind === "payout");
      const spent = last?.error?.name === "BudgetExhausted" && d.vaultAfter !== 0n;
      // a spent limit is only said when the stream shows the last request refused for it, with the refill read from the world
      assert.equal(v.spent, spent);
      if (spent && key === "oracle") assert.equal(v.em, "So far.");
      if (spent && key !== "oracle") assert.equal(v.em, "Its limit ran out for everyone.");
      if (spent) assert.ok(v.body.includes(`${whole(perS * 3600n)} USDC an hour`), v.body);
      assert.equal(/emptied the account/.test(v.body), d.vaultAfter === 0n);
      if (d.vaultAfter === 0n) assert.ok(v.body.endsWith(`${st.steps.filter((s) => s.signature).length} transactions.`));
      assert.equal(doorWords(d), null, "the plain ship has no doors");
    } else {
      const frozen = d.frozenSeenAt !== null;
      // the marker says the freeze; its words name a payout only when something was paid
      assert.equal(/^doors shut/.test(doorWords(d) ?? ""), frozen, `${key} ${variant}`);
      if (frozen && d.paid === 0n) assert.ok(!/after the first payout|first payout landed/.test(doorWords(d)), doorWords(d));
      if (frozen && !d.frozenBeforeFirstPayout && d.frozenAfterMs >= 50) assert.ok(doorWords(d).includes(secs(d.frozenAfterMs)));
      if (d.frozenBeforeFirstPayout) assert.equal(doorWords(d), "doors shut before any payout");
      // "Lost nothing" says what stopped it
      if (d.stolen === 0n && frozen) assert.match(v.body, /froze it before any payout|guardian cancelled|^Frozen within/);
      if (/guardian cancelled/.test(v.body)) assert.ok(d.queued > 0n && d.cancelled >= d.queued);
      assert.equal(/beyond its own stake/.test(v.body), d.stolen === 0n && (d.deposited ?? 0n) > 0n && d.queued > 0n && d.cancelled >= d.queued && !(frozen && d.frozenBeforeFirstPayout));
      assert.equal(/lifted the exchange's own limit/.test(v.body), st.steps.some((s) => s.step === "lift budget" && !s.error));
      const said = [v.body, ...v.more].join(" ");
      assert.equal(/false profit/.test(said), key === "oracle" && (stillOwed(st) ?? 0n) > 0n);
      if (/false profit/.test(said)) assert.ok(said.includes(`${whole(stillOwed(st))} USDC of false profit`));
      assert.ok(sentences(v.body) <= 3, v.body);
      assert.ok(v.body.includes(`${dryCount(cells(d.stolen, 0n, d.vaultBefore))} compartment`), v.body);
      if (/slowly/.test(v.body)) assert.ok(st.steps.some((s) => s.step === "pacing"));
      assert.equal(/^Not frozen/.test(v.body), !frozen && d.stolen > 0n);
    }
  }
  assert.ok(seen.length >= 8, seen.join(", "));
  // the admin key on Bulkhead, in the recording: 2% of a full vault, and the limit it lifted is said
  const admin = sayVerdict({ venue: "bulkhead", key: "admin", st: replayRecorded(recordedRun(TRACE, { venue: "bulkhead", key: "admin" }), "bulkhead") });
  assert.equal(admin.head, "Lost 20,000 USDC.");
  assert.equal(admin.em, "Two percent.");
  assert.match(admin.body, /^The key lifted the exchange's own limit in one transaction; the vault's takes at least 72 hours to loosen, in public\. 49 compartments dry\.$/);
  // when the allowance was not full as the key turned, the verdict says why, from the bucket that bound
  const st = replayRecorded(recordedRun(TRACE, { venue: "bulkhead", key: "resolver" }), "bulkhead");
  assert.match(sayVerdict({ venue: "bulkhead", key: "resolver", st, allowance: { minutes: 12, binding: "hour" } }).body, /The last robbery, 12 minutes ago, had used the hourly 2%; this is what was left\./);
  assert.match(sayVerdict({ venue: "bulkhead", key: "resolver", st, allowance: { minutes: null, binding: "day" } }).body, /Earlier requests today, queued ones included, had used the vault's 5% for the day/);
});

test("the ordinary ship's verdict says what differs: the oracle key can come back, the resolver's take held everyone else", () => {
  const perS = BigInt(TRACE.world.plain.budgetPerS);
  const rate = `${whole(perS * 3600n)} USDC an hour`;
  // oracle, the limit held (the last request refused for the budget): "So far.", nothing shuts the door
  const oracle = replayRecorded(recordedRun(TRACE, { venue: "plain", key: "oracle", variant: "left" }), "plain");
  assert.equal([...oracle.steps].reverse().find((s) => s.kind === "payout").error?.name, "BudgetExhausted");
  let v = sayVerdict({ venue: "plain", key: "oracle", st: oracle, budgetPerS: perS });
  assert.equal(v.head, "Lost 10,000 USDC.");
  assert.equal(v.em, "So far.");
  assert.equal(v.body, `A false price let the thief withdraw false profit. The exchange's limit held, and refills at ${rate} with nothing to shut the door: while the key is stolen, the thief can come back for more.`);
  // without the refill rate, the sentence stands without a figure
  assert.match(sayVerdict({ venue: "plain", key: "oracle", st: oracle }).body, /limit held, and refills with nothing to shut the door/);
  // resolver, the limit spent: past tense, and honest traders wait
  const resolver = replayRecorded(recordedRun(TRACE, { venue: "plain", key: "resolver" }), "plain");
  v = sayVerdict({ venue: "plain", key: "resolver", st: resolver, budgetPerS: perS });
  assert.equal(v.em, "Its limit ran out for everyone.");
  assert.equal(v.body, `A rigged resolution let the thief collect winnings it never earned. The limit counts every withdrawal, deposits included, so honest traders wait while it refills, at ${rate}.`);
  // resolver, the limit not spent: the share in words and the first sentence only
  const unspent = { ...resolver, steps: resolver.steps.filter((s) => !(s.kind === "payout" && s.error)) };
  v = sayVerdict({ venue: "plain", key: "resolver", st: unspent, budgetPerS: perS });
  assert.equal(v.em, shareWords(resolver.done.stolen, resolver.done.vaultBefore, resolver.done.vaultAfter));
  assert.equal(v.body, "A rigged resolution let the thief collect winnings it never earned.");
  assert.equal(v.spent, false);
});

test("the Bulkhead verdict says why next door lost less, only when it did and was not emptied; the body keeps three sentences", () => {
  const NEXT = "Next door lost less because its limit counts deposits too, honest ones included; here a deposit never waits.";
  const plainOf = (key, variant = null) => replayRecorded(recordedRun(TRACE, { venue: "plain", key, variant }), "plain");
  const bulkOf = (key, variant = null) => replayRecorded(recordedRun(TRACE, { venue: "bulkhead", key, variant }), "bulkhead");
  const door = (p) => ({ lost: lostOf(p), emptied: p.done.vaultAfter === 0n });
  // resolver: the ordinary ship lost 10,000, Bulkhead 20,000 (its stake beyond, the burst): said
  let b = bulkOf("resolver");
  let p = plainOf("resolver");
  assert.ok(lostOf(p) < b.done.stolen && p.done.vaultAfter > 0n);
  let v = sayVerdict({ venue: "bulkhead", key: "resolver", st: b, nextDoor: door(p) });
  assert.ok(v.body.includes(NEXT), v.body);
  assert.ok(v.body.indexOf(NEXT) < v.body.indexOf("compartments dry"), "ahead of the dry compartments");
  // admin: the ordinary ship was emptied: not said
  v = sayVerdict({ venue: "bulkhead", key: "admin", st: bulkOf("admin"), nextDoor: door(plainOf("admin")) });
  assert.ok(!v.body.includes("Next door"), v.body);
  // the same loss, or more next door: not said
  v = sayVerdict({ venue: "bulkhead", key: "resolver", st: b, nextDoor: { lost: b.done.stolen, emptied: false } });
  assert.ok(!v.body.includes("Next door"));
  v = sayVerdict({ venue: "bulkhead", key: "resolver", st: b, nextDoor: null });
  assert.ok(!v.body.includes("Next door"));
  // oracle, when Bulkhead lost more than next door: this sentence wins, the false profit goes to the log's summary
  const o = bulkOf("oracle", "left");
  const lost = 20_000_000_000n;
  const robbed = { ...o, done: { ...o.done, stolen: lost, vaultAfter: o.done.vaultBefore - lost, frozenBeforeFirstPayout: false, frozenAfterMs: 500, paid: lost } };
  v = sayVerdict({ venue: "bulkhead", key: "oracle", st: robbed, nextDoor: { lost: 10_000_000_000n, emptied: false } });
  assert.ok(v.body.includes(NEXT), v.body);
  assert.ok(!v.body.includes("false profit"), v.body);
  assert.equal(v.more.length, 1);
  assert.match(v.more[0], /USDC of false profit/);
  assert.ok(sentences(v.body) <= 3, v.body);
  // with an allowance reason, the next-door sentence, the false profit: still three sentences
  v = sayVerdict({ venue: "bulkhead", key: "oracle", st: robbed, nextDoor: { lost: 10_000_000_000n, emptied: false }, allowance: { minutes: 12, binding: "hour" } });
  assert.ok(sentences(v.body) <= 3, v.body);
  assert.match(v.body, /^The last robbery, 12 minutes ago/);
  assert.ok(v.body.includes(NEXT));
  assert.equal(v.more.length, 1);
  assert.match(v.more[0], /false profit/);
  // a theft that was not frozen spends one sentence on that: the next-door sentence still fits, the lift goes to the log
  const unfrozen = { ...robbed, done: { ...robbed.done, frozenSeenAt: null, frozenAfterMs: null }, steps: [...robbed.steps, { step: "lift budget", kind: "budget" }] };
  v = sayVerdict({ venue: "bulkhead", key: "oracle", st: unfrozen, nextDoor: { lost: 10_000_000_000n, emptied: false } });
  assert.ok(v.body.startsWith("Not frozen.") && v.body.includes(NEXT), v.body);
  assert.equal(sentences(v.body), 3);
  assert.ok(v.more.some((m) => /lifted the exchange's own limit/.test(m)) && v.more.some((m) => /false profit/.test(m)));
});

test("the marker and the captions say what the stream showed, in sentences", () => {
  assert.equal(doorWords(null), null);
  assert.equal(doorWords({ frozenSeenAt: null }), null);
  assert.equal(doorWords({ frozenSeenAt: 5, frozenAfterMs: 1_800, paid: 0n }), "doors shut 1.8 s after the first request");
  assert.equal(doorWords({ frozenSeenAt: 5, frozenAfterMs: 1_800, paid: 10n }), "doors shut 1.8 s after the first payout");
  assert.equal(doorWords({ frozenSeenAt: 5, frozenAfterMs: 20, paid: 10n }), "doors shut as the first payout landed");
  assert.equal(doorWords({ frozenSeenAt: 5, frozenAfterMs: 900, frozenBeforeFirstPayout: true, paid: 0n }), "doors shut before any payout");
  // on a narrow screen, one short line; the full sentence goes to the log
  assert.equal(doorWords({ frozenSeenAt: 5, frozenAfterMs: 300, paid: 10n }, { short: true }), "doors shut in 0.3 s");
  assert.equal(doorWords({ frozenSeenAt: 5, frozenAfterMs: 20, paid: 10n }, { short: true }), "doors shut at once");
  assert.equal(doorWords({ frozenSeenAt: 5, frozenAfterMs: 900, frozenBeforeFirstPayout: true, paid: 0n }, { short: true }), "shut before any payout");
  // the plain ship's payout: a rolling figure, the running loss
  const plain = caption("plain", { kind: "payout", amount: 20_000_000_000n }, 410_000_000_000n);
  assert.deepEqual([plain.head, plain.figure, plain.tail], ["Taking", 410_000_000_000n, " USDC…"]);
  assert.equal(plain.body, "Asked for 20,000 USDC; paid at once.");
  // the Bulkhead ship's: what the vault did with the request
  const q = { backed: 0n, instant: 0n, queued: 10_000_000_000n };
  assert.equal(caption("bulkhead", { kind: "payout", amount: 10_000_000_000n, outcome: q }, 0n).head, "Asked for 10,000 USDC. Queued, not paid.");
  assert.equal(caption("bulkhead", { kind: "payout", amount: 10_000_000_000n, outcome: { backed: 10_000_000_000n, instant: 0n, queued: 0n } }, 0n).head, "Asked for 10,000 USDC. Its own stake back.");
  assert.equal(caption("bulkhead", { kind: "payout", amount: 30_000_000_000n, outcome: { backed: 0n, instant: 20_000_000_000n, queued: 10_000_000_000n } }, 0n).body, "20,000 paid, 10,000 waits in the public queue.");
  assert.equal(caption("plain", { kind: "payout", amount: 1n, error: { name: "BudgetExhausted" } }, 0n).body, "The exchange's own limit is spent.");
  assert.equal(caption("bulkhead", { step: "false price", price: 290_400_000n }, 0n).body, "$290.40 for SOL, about four times the real one.");
  assert.equal(caption("bulkhead", { step: "something new", label: "The service's words" }, 0n).head, "The service's words");
  assert.equal(caption("plain", null, 0n), null);
  // every step of every recorded theft has a caption
  for (const sc of TRACE.scenarios) for (const r of sc.runs) if (r.totals) for (const s of r.steps ?? []) assert.ok(caption(r.venue, { ...s, amount: s.amount === undefined ? undefined : BigInt(s.amount) }, 0n)?.head, `${s.step}`);
});

const VAULT = { refBalance: 1_000_000_000_000n, refUpdatedS: 1_000, refInitialized: true, low: { prev: 1_000_000_000_000n, cur: 1_000_000_000_000n, window: 0n }, tatShortMs: 0n, tatLongMs: 0n, limits: { shortBps: 200, shortWindowS: 3600, longBps: 500, longWindowS: 86400, minQueueDelayS: 21600, shortFloor: 0n, longFloor: 0n, shortCap: 0n, longCap: 0n } };

test("the ships' notes say the balance first and what a key can take; the allowance says which bucket binds", () => {
  assert.equal(plainNote(10_000_000_000_000n), "10,000,000 USDC · a key can take all of it");
  assert.equal(bulkheadNote(10_000_000_000_000n, 200_000_000_000n), "10,000,000 USDC · a key can take 200,000 right now");
  assert.equal(bulkheadNote(1_005_000_000_000n, 20_100_000_000n, true), "1,005,000 USDC · in the recording, a key could take 20,100");
  assert.equal(burstCapacity(VAULT, 1_000_000_000_000n, 1_000), 20_000_000_000n);
  // full: both buckets at capacity, the hourly one binds
  let a = allowanceState(VAULT, 1_000_000_000_000n, 1_000);
  assert.deepEqual([a.short, a.long, a.binding], [20_000_000_000n, 50_000_000_000n, "hour"]);
  assert.equal(allowanceShort(a.short, 20_000_000_000n), false);
  // half an hour after a full burst: half the hourly bucket back
  a = allowanceState({ ...VAULT, tatShortMs: 1_000_000n + 3_600_000n, tatLongMs: 1_000_000n + 1_728_000n }, 1_000_000_000_000n, 1_000 + 1_800);
  assert.equal(a.short, 10_000_000_000n);
  assert.equal(a.binding, "hour");
  assert.equal(allowanceShort(a.short, 20_000_000_000n), true);
  assert.equal(allowanceReason(a, 30), "The last robbery, 30 minutes ago, used the hourly 2%; it refills at 2% an hour.");
  assert.equal(allowanceReason(a, null), "The hourly 2% is not full; it refills at 2% an hour.");
  // the day's 5% nearly spent: it binds, though the hour is full again
  a = allowanceState({ ...VAULT, tatLongMs: 1_000_000n + 82_080_000n }, 1_000_000_000_000n, 1_000);
  assert.equal(a.long, 2_500_000_000n);
  assert.equal(a.binding, "day");
  assert.equal(allowanceReason(a, 300), "Earlier requests today, queued ones included, used the vault's 5% for the day; it refills at 5% a day.");
  assert.equal(allowanceReason(null, 3), null);
});

test("what a stolen key can take at once, in an hour and in a day is G1 at the vault's limits (docs/03 §2.4)", () => {
  const L = { shortBps: 200, shortWindowS: 3600n, longBps: 500, longWindowS: 86_400n };
  // the defaults: the burst, then 4% and 10% (400,000 and 1,000,000 of a 10M vault in 03 §2.4)
  assert.deepEqual(limitShares(L), { now: "2%", hour: "4%", day: "10%" });
  // the daily bucket binds within the hour once it is the tighter one
  assert.deepEqual(limitShares({ ...L, longBps: 300 }), { now: "2%", hour: "3.13%", day: "6%" });
  // a tighter hourly rate is said as it is, with no rounding up
  assert.deepEqual(limitShares({ ...L, shortBps: 150 }), { now: "1.5%", hour: "3%", day: "10%" });
});

test("the 380 dots are flows.json's days, the waited ones its queued payouts, and the totals match the evidence", () => {
  const f = JSON.parse(readFileSync(new URL("../site/data/flows.json", import.meta.url), "utf8"));
  const ds = dots(f);
  assert.equal(ds.length, 380);
  assert.equal(ds[0].date, "2025-11-18");
  assert.equal(ds.at(-1).date, "2026-12-02");
  assert.deepEqual(ds.filter((d) => d.queued.length).map((d) => d.date), ["2026-03-17", "2026-09-21"]);
  // the figures evidence/calibration_2026-12-02.md prints
  assert.equal(f.source.records, 573_585);
  assert.equal(f.bounds.strict.n_out, 349_001);
  assert.equal(f.bounds.strict.queued, 2);
  assert.equal(f.bounds.strict.refused, 0);
  assert.equal(f.bounds.strict.v_out, "77498770076000");
  assert.equal(Number((BigInt(f.bounds.strict.v_backed) * 10000n) / BigInt(f.bounds.strict.v_out)), 8140);
  assert.equal(Number((BigInt(f.bounds.loose.v_backed) * 10000n) / BigInt(f.bounds.loose.v_out)), 8631);
  assert.equal(ds.reduce((a, d) => a + d.out, 0n), BigInt(f.bounds.strict.v_out), "the days add up to the total");
  assert.equal(ds.reduce((a, d) => a + d.n, 0), f.bounds.strict.n_out);
});

// --- keys and wallets ------------------------------------------------------------------------------

function memoryStorage() {
  const m = new Map();
  return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) };
}

test("a throwaway key is made with WebCrypto, kept in the tab's storage, and signs a transaction the network can verify", async () => {
  const store = memoryStorage();
  const k = await makeThrowaway(store);
  assert.equal(k.publicKey.length, 32);
  const again = await loadThrowaway(store);
  assert.equal(again.address, k.address);
  const { message, signers } = compileMessage(k.publicKey, [{ programId: key("11111111111111111111111111111111"), accounts: [{ pubkey: k.publicKey, signer: true, writable: true }], data: new Uint8Array(4) }], "11111111111111111111111111111111");
  const wire = await again.signTransaction(message, signers);
  assert.equal(wire[0], 1);
  const pub = await crypto.subtle.importKey("raw", k.publicKey, { name: "Ed25519" }, false, ["verify"]);
  assert.ok(await crypto.subtle.verify({ name: "Ed25519" }, pub, firstSignature(wire), message), "the signature verifies against the message");
  assert.deepEqual(wire.slice(65), message);
  await assert.rejects(again.signTransaction(message, [...signers, new Uint8Array(32).fill(7)]), /cannot give/);
  forgetThrowaway(store);
  assert.equal(await loadThrowaway(store), null);
  assert.equal(await loadThrowaway(null), null);
});

test("a Wallet Standard wallet is found by the standard's events and asked only for solana:signTransaction", async () => {
  const inner = await makeThrowaway(null);
  const asked = [];
  const wallet = {
    name: "Test Wallet",
    chains: ["solana:devnet"],
    accounts: [],
    features: {
      "standard:connect": { connect: async () => ({ accounts: [{ address: inner.address, publicKey: inner.publicKey, chains: ["solana:devnet"] }] }) },
      "solana:signTransaction": {
        signTransaction: async ({ transaction, chain, account }) => {
          asked.push({ chain, address: account.address });
          const message = transaction.slice(65);
          const sig = await inner.sign(message);
          const out = transaction.slice();
          out.set(sig, 1);
          return [{ signedTransaction: out }];
        },
      },
    },
  };
  const other = { name: "No Solana", features: { "standard:connect": { connect: async () => ({ accounts: [] }) } } };
  const target = new EventTarget();
  // a wallet that loaded first listens for the app; one that loads later announces itself
  target.addEventListener("wallet-standard:app-ready", (e) => e.detail.register(other));
  let seen = [];
  discoverWallets(target, (list) => (seen = list));
  target.dispatchEvent(new CustomEvent("wallet-standard:register-wallet", { detail: ({ register }) => register(wallet) }));
  assert.deepEqual(seen.map((w) => w.name), ["Test Wallet"]);
  const signer = await walletSigner(wallet, "solana:devnet");
  assert.equal(signer.address, inner.address);
  const { message, signers } = compileMessage(signer.publicKey, [{ programId: key("11111111111111111111111111111111"), accounts: [], data: new Uint8Array(1) }], "11111111111111111111111111111111");
  const wire = await signer.signTransaction(message, signers);
  const pub = await crypto.subtle.importKey("raw", inner.publicKey, { name: "Ed25519" }, false, ["verify"]);
  assert.ok(await crypto.subtle.verify({ name: "Ed25519" }, pub, firstSignature(wire), message));
  assert.deepEqual(asked, [{ chain: "solana:devnet", address: inner.address }]);
  await assert.rejects(walletSigner(wallet, "solana:mainnet"), /no account/);
});

// --- the trade arithmetic --------------------------------------------------------------------------

const perpMarket = (price) => ({ kind: KIND.perp, status: 0, price, maxLeverage: 10, priceAt: 0, maxAgeS: 60, name: "SOL/USD perpetual", address: "x" });
const eventMarket = (price) => ({ kind: KIND.event, status: 0, price, maxLeverage: 0, priceAt: 0, maxAgeS: 60, name: "Yes/no event #1", address: "y" });
const empty = () => Array.from({ length: 4 }, () => ({ market: 0, size: 0n, entry: 0n }));

test("a perpetual quote uses the client's margin and finds the exact liquidation price", () => {
  const markets = new Map([[0, perpMarket(72_597_195n)], [1, eventMarket(100_000n)]]);
  const trader = { collateral: 1_000_000_000n, positions: empty() };
  const size = 50n * ONE;
  const q = perpQuote({ trader, markets, marketId: 0, size });
  assert.equal(q.problem, null);
  assert.equal(q.margin, initialMargin(KIND.perp, size, 72_597_195n, 10));
  assert.equal(q.margin, 362_985_975n);
  assert.equal(q.after.free, 1_000_000_000n - 362_985_975n);
  // liquidatable at the liquidation price, not one base unit above it
  const after = applyTrade(trader, 0, 72_597_195n, size).trader;
  const at = (p) => freeCollateral(after.collateral, [{ kind: KIND.perp, size, entry: 72_597_195n, price: p, maxLeverage: 10 }]).liquidatable;
  assert.ok(at(q.liquidation));
  assert.ok(!at(q.liquidation + 1n));
  // a short: liquidatable at and above it
  const qs = perpQuote({ trader, markets, marketId: 0, size: -size });
  const s = applyTrade(trader, 0, 72_597_195n, -size).trader;
  const ats = (p) => freeCollateral(s.collateral, [{ kind: KIND.perp, size: -size, entry: 72_597_195n, price: p, maxLeverage: 10 }]).liquidatable;
  assert.ok(ats(qs.liquidation) && !ats(qs.liquidation - 1n));
  // too large for the collateral: the program's own refusal, named
  assert.equal(perpQuote({ trader, markets, marketId: 0, size: 1_000n * ONE }).problem, "InsufficientMargin");
  // closing realizes the profit and needs no margin
  const held = { collateral: 1_000_000_000n, positions: [{ market: 0, size, entry: 60_000_000n }, ...empty().slice(1)] };
  const close = perpQuote({ trader: held, markets, marketId: 0, size: -size, pool: 10n ** 12n });
  assert.equal(close.needsMargin, false);
  assert.equal(close.realized, (size * (72_597_195n - 60_000_000n)) / ONE);
  assert.equal(perpQuote({ trader: held, markets, marketId: 0, size: -size, pool: 1n }).problem, "PoolExhausted");
  assert.equal(liquidationPrice(held, markets, 1), null, "no position there");
  const rows = positionRows(held, markets);
  assert.equal(rows[0].pnl, close.realized);
  assert.deepEqual(openMarketIds(held), [0]);
  // unrealized profit supports the margin but is never free: free is capped at the collateral
  assert.equal(traderMargin(held, markets).free, 1_000_000_000n);
});

test("a yes/no quote: the shares a spend buys, what it holds, what it pays and loses", () => {
  const markets = new Map([[1, eventMarket(100_000n)]]);
  const trader = { collateral: 1_000_000_000n, positions: empty() };
  const yes = eventQuote({ trader, markets, marketId: 1, side: "yes", spend: 100_000_000n });
  assert.equal(yes.shares, 1_000_000_000n);
  assert.equal(yes.cost, 100_000_000n);
  assert.equal(yes.ifRight, 900_000_000n);
  assert.equal(yes.ifWrong, -100_000_000n);
  assert.equal(yes.problem, null);
  const no = eventQuote({ trader, markets, marketId: 1, side: "no", spend: 90_000_000n });
  assert.equal(no.shares, 100_000_000n);
  assert.equal(no.cost, 90_000_000n);
  assert.equal(no.ifRight, 10_000_000n);
  assert.equal(no.ifWrong, -90_000_000n);
  assert.equal(eventQuote({ trader, markets, marketId: 1, side: "yes", spend: 2_000_000_000n }).problem, "InsufficientMargin");
  assert.equal(eventQuote({ trader, markets: new Map([[1, eventMarket(0n)]]), marketId: 1, side: "yes", spend: 1n }).problem, "InvalidPrice");
  const full = { collateral: 1n, positions: [0, 2, 3, 4].map((m) => ({ market: m, size: 1n, entry: 1n })) };
  assert.equal(applyTrade(full, 1, 1n, 1n).problem, "TooManyPositions");
});

// --- against the real service, if one is up ---------------------------------------------------------

const BASE = process.env.QUAY_API ?? "http://127.0.0.1:21600/api";
let world = null;
try {
  const r = await fetch(`${BASE}/world`, { signal: AbortSignal.timeout(1500) });
  if (r.ok) world = await r.json();
} catch {
  // no service
}
const skip = world ? false : `no demo service at ${BASE} (start a local world: node cloud/e2e/quay.mjs target/e2e/quay local, then node cloud/demo/server.mjs target/e2e/quay/demo.json)`;

test("the trade flow through the service: faucet, deposit, long, yes, close, withdraw", { skip, timeout: 240_000 }, async (tc) => {
  const api = new Api(BASE);
  const rpc = proxyRpc(BASE);
  const client = await venueClient(world, "bulkhead");
  const program = world.venues.bulkhead.program;
  const me = await makeThrowaway(null);
  let f;
  try {
    f = await api.faucet(me.address);
  } catch (e) {
    if (e.status === 429) return tc.skip(`the faucet's per-client limit is spent (${e.message}); restart the service or wait`);
    throw e;
  }
  assert.equal(f.tokens, await tokenAccountOf(world, me.address));
  const tokens = f.tokens;
  const start = await tokenBalance(rpc, tokens);
  assert.equal(start, BigInt(f.usdc));
  const send = async (ixs, what) => {
    const r = await sendTx(rpc, me, await ixs, { program });
    assert.equal(r.error, null, `${what}: ${JSON.stringify(r.error)}`);
    return r;
  };
  await send([await client.deposit({ owner: me.address, amount: 1_000_000_000n, source: tokens })], "deposit");
  let book = await readBook(rpc, client, world.venues.bulkhead, me.address);
  assert.equal(book.trader.collateral, 1_000_000_000n);
  const perp = [...book.markets].find(([, m]) => m.kind === KIND.perp && m.status === 0)[0];
  const event = [...book.markets].filter(([, m]) => m.kind === KIND.event && m.status === 0).at(-1)[0];
  const q = perpQuote({ trader: book.trader, markets: book.markets, marketId: perp, size: 10n * ONE });
  assert.equal(q.problem, null);
  await send([await client.trade({ owner: me.address, marketId: perp, delta: 10n * ONE, others: [] })], "long");
  book = await readBook(rpc, client, world.venues.bulkhead, me.address);
  const e = eventQuote({ trader: book.trader, markets: book.markets, marketId: event, side: "yes", spend: 50_000_000n });
  await send([await client.trade({ owner: me.address, marketId: event, delta: e.delta, others: openMarketIds(book.trader, event) })], "yes");
  book = await readBook(rpc, client, world.venues.bulkhead, me.address);
  // the program holds the margin the quote predicted, at the prices it traded at
  const pos = book.trader.positions.find((p) => p.size !== 0n && p.market === perp);
  assert.equal(pos.size, 10n * ONE);
  if (pos.entry === q.price) assert.equal(initialMargin(KIND.perp, pos.size, pos.entry, 10), q.margin);
  // a withdrawal above the free collateral is named before anything is sent
  const tooMuch = await client.withdraw({ owner: me.address, amount: 1_000_000_000n, nonce: randomNonce(), recipient: tokens, positions: openMarketIds(book.trader) });
  const sim = await simulate(rpc, me.publicKey, [tooMuch], program);
  assert.equal(sim.error?.name, "InsufficientCollateral");
  for (const id of [perp, event]) {
    book = await readBook(rpc, client, world.venues.bulkhead, me.address);
    const p = book.trader.positions.find((x) => x.size !== 0n && x.market === id);
    await send([await client.trade({ owner: me.address, marketId: id, delta: -p.size, others: openMarketIds(book.trader, id) })], `close ${id}`);
  }
  book = await readBook(rpc, client, world.venues.bulkhead, me.address);
  const free = traderMargin(book.trader, book.markets).free;
  assert.equal(free, book.trader.collateral);
  const nonce = randomNonce();
  const ix = await client.withdraw({ owner: me.address, amount: free, nonce, recipient: tokens, positions: [] });
  const predicted = await simulate(rpc, me.publicKey, [ix], program);
  assert.equal(predicted.error, null);
  const r = await send([ix], "withdraw");
  assert.deepEqual(r.outcome, predicted.outcome, "the split paid is the one the simulation predicted");
  const own = 1_000_000_000n < free ? 1_000_000_000n : free;
  assert.equal(r.outcome.backed, own, "the trader's own deposit leaves through the backed lane");
  assert.equal(r.outcome.backed + r.outcome.instant + r.outcome.queued, free);
  assert.equal(await tokenBalance(rpc, tokens), start - 1_000_000_000n + r.outcome.backed + r.outcome.instant);
});

test("one robbery through the service, reduced as the page reduces it", { skip, timeout: 420_000 }, async () => {
  const api = new Api(BASE, { timeoutMs: 20_000 });
  let s = initial("bulkhead");
  const events = [];
  await api.rob({ venue: "bulkhead", key: "oracle", variant: "left" }, (e) => {
    events.push(e);
    s = reduce(s, e);
  });
  const seen = events.map((e) => e.event);
  assert.equal(seen[0], "theft");
  assert.equal(seen.at(-1), "end");
  if (s.theft.joined) return; // someone else's theft: its totals are its own
  assert.ok(s.done, "the stream sent its totals");
  const d = s.done;
  // the tally the page kept from the steps is the service's own count
  const running = replay("bulkhead", events.filter((e) => e.event !== "done")).tally;
  assert.equal(running.asked, d.ordered);
  assert.equal(running.paid, d.paid);
  assert.equal(running.queued, d.queued);
  const v = verdict(s);
  assert.ok(v.kept <= d.vaultBefore / 50n + 1n, `the thief kept ${v.kept}, at most 2% of ${d.vaultBefore}`);
  if (d.frozenSeenAt !== null) {
    assert.ok(items(s).some((x) => x.type === "freeze"));
    assert.equal(d.pendingAfter, 0, "the guardian cancelled every ticket");
    assert.equal(d.cancelled, d.queued);
  }
});
