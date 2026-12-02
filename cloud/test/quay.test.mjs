// The Quay client (cloud/lib/quay.mjs) against the venue's own layouts:
// every builder's accounts and data, the account decoders, and the venue's
// arithmetic against math.rs's own unit tests.
import { test } from "node:test";
import assert from "node:assert/strict";
import { key, findPda, concat, u64le, i64le, b58encode, IDS, compileMessage } from "../lib/solana.mjs";
import {
  QuayClient, decodeVenue, decodeMarket, decodeTrader, decodeOutcome, openMarketIds, accountSize, offsetOf, LAYOUTS,
  notional, pnl, initialMargin, maintenanceMargin, blendedEntry, refill, freeCollateral, traderMargin, budgetLeft, ONE, KIND,
} from "../lib/quay.mjs";

const k = (n) => b58encode(new Uint8Array(32).fill(n));
const QUAY = k(201);
const VAULT = k(202);
const MINT = k(203);
const PEOPLE = { payer: k(1), upgradeAuthority: k(2), admin: k(3), oracle: k(4), resolver: k(5), house: k(6), owner: k(7), liquidator: k(8), recipientOwner: k(9), newAdmin: k(10), source: k(11), recipient: k(12) };
const NONCE = 0x0102030405060708n;
const u16 = (v) => Uint8Array.of(v & 0xff, v >> 8);
const u32 = (v) => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, v, true); return b; };

/** Every address an account list can name, derived here from the seeds as written in the spec, not from quay.mjs. */
async function addressBook() {
  const pda = async (seeds, program) => b58encode((await findPda(seeds, program))[0]);
  const [protocol] = await findPda(["protocol", key(QUAY)], VAULT);
  const book = {
    ...Object.fromEntries(Object.entries(PEOPLE).map(([n, a]) => [n, a])),
    "upgrade authority": PEOPLE.upgradeAuthority,
    program: QUAY,
    programdata: await pda([key(QUAY)], IDS.loaderV3),
    mint: MINT,
    system: b58encode(IDS.system),
    "token program": b58encode(IDS.token),
    venue: await pda(["venue"], QUAY),
    caller: await pda(["bulkhead-caller"], QUAY),
    "plain vault": await pda(["plain-vault"], QUAY),
    trader: await pda(["trader", key(PEOPLE.owner)], QUAY),
    "liquidator's trader": await pda(["trader", key(PEOPLE.liquidator)], QUAY),
    "vault program": VAULT,
    protocol: b58encode(protocol),
    vault: await pda(["vault", protocol, key(MINT)], VAULT),
    "vault tokens": await pda(["vault-tokens", protocol, key(MINT)], VAULT),
    asset: await pda(["asset", protocol, key(MINT)], VAULT),
  };
  for (const who of ["owner", "house", "recipientOwner"]) book[`backing of ${who}`] = await pda(["backing", protocol, key(PEOPLE[who])], VAULT);
  for (const who of ["owner", "admin", "house"]) book[`ticket of ${who}`] = await pda(["ticket", protocol, key(PEOPLE[who]), u64le(NONCE)], VAULT);
  for (const id of [0, 1, 2, 3]) book[`market ${id}`] = await pda(["market", u16(id)], QUAY);
  return book;
}

// What each builder is called with: market 1 is traded, the trader also holds
// markets 0 and 2, a new market gets id 3.
const ARGS = {
  ...PEOPLE, poolSeed: 7n, budgetMax: 200_000_000_000n, budgetPerS: 55_555n, id: 3, kind: 0, maxLeverage: 20, maxAgeS: 120,
  marketId: 1, price: 150_000_000n, at: 1_700_000_000, outcome: 1, amount: 1_234_567_890n, nonce: NONCE,
  positions: [0, 2], others: [0, 2], delta: -1_500_000n,
};

const DATA = {
  init: (custody) => concat(Uint8Array.of(0), key(PEOPLE.admin), key(PEOPLE.oracle), key(PEOPLE.resolver), key(PEOPLE.house), Uint8Array.of(custody), u64le(7n), u64le(200_000_000_000n), u64le(55_555n)),
  createMarket: () => concat(Uint8Array.of(1, 0), u16(20), u32(120)),
  postPrice: () => concat(Uint8Array.of(2), u64le(150_000_000n), i64le(1_700_000_000)),
  resolve: () => Uint8Array.of(3, 1),
  deposit: () => concat(Uint8Array.of(4), u64le(1_234_567_890n)),
  withdraw: () => concat(Uint8Array.of(5), u64le(1_234_567_890n), u64le(NONCE)),
  trade: () => concat(Uint8Array.of(6), i64le(-1_500_000n)),
  settle: () => Uint8Array.of(7),
  liquidate: () => Uint8Array.of(8),
  setBudget: () => concat(Uint8Array.of(9), u64le(200_000_000_000n), u64le(55_555n)),
  setKeys: () => concat(Uint8Array.of(10), key(PEOPLE.newAdmin), key(PEOPLE.oracle), key(PEOPLE.resolver)),
  adminPayout: () => concat(Uint8Array.of(11), u64le(1_234_567_890n), u64le(NONCE)),
  poolDeposit: () => concat(Uint8Array.of(12), u64le(1_234_567_890n)),
  poolWithdraw: () => concat(Uint8Array.of(13), u64le(1_234_567_890n), u64le(NONCE)),
};

// Section 6 of the venue's specification, one row per instruction and custody
// mode ("B" Bulkhead, "P" plain, "BP" both): the Quay accounts, then the
// custody tail, then market accounts, as the spec lists them.
const DEPOSIT_B = (who) => `caller, vault program, protocol, vault [w], vault tokens [w], mint, source [w], backing of ${who} [w], token program, system`;
const DEPOSIT_P = "plain vault [w], mint, source [w], token program, system";
const PAYOUT_B = (backing, payer) => `caller, vault program, protocol [w], vault [w], vault tokens [w], mint, recipient [w], backing of ${backing} [w], token program, ticket of ${payer} [w], system, asset, system`;
const PAYOUT_P = "plain vault [w], mint, recipient [w], token program";
const SPEC = [
  ["init", "B", "payer [s,w], upgrade authority [s], venue [w], program, programdata, mint, system"],
  ["init", "P", "payer [s,w], upgrade authority [s], venue [w], program, programdata, mint, system, plain vault [w], token program"],
  ["createMarket", "BP", "payer [s,w], admin [s], venue [w], market 3 [w], system"],
  ["postPrice", "BP", "oracle [s], venue, market 1 [w]"],
  ["resolve", "BP", "resolver [s], venue, market 1 [w]"],
  ["deposit", "B", `owner [s,w], venue [w], trader [w], ${DEPOSIT_B("owner")}`],
  ["deposit", "P", `owner [s,w], venue [w], trader [w], ${DEPOSIT_P}`],
  ["withdraw", "B", `owner [s,w], venue [w], trader [w], ${PAYOUT_B("owner", "owner")}, market 0, market 2`],
  ["withdraw", "P", `owner [s,w], venue [w], trader [w], ${PAYOUT_P}, market 0, market 2`],
  ["trade", "BP", "owner [s], venue [w], trader [w], market 1, market 0, market 2"],
  ["settle", "BP", "venue [w], trader [w], market 1"],
  ["liquidate", "BP", "liquidator [s], venue [w], trader [w], liquidator's trader [w], market 0, market 2"],
  ["setBudget", "BP", "admin [s], venue [w]"],
  ["setKeys", "BP", "admin [s], venue [w]"],
  ["adminPayout", "B", `admin [s,w], venue [w], ${PAYOUT_B("recipientOwner", "admin")}`],
  ["adminPayout", "P", `admin [s,w], venue [w], ${PAYOUT_P}`],
  ["poolDeposit", "B", `house [s,w], venue [w], ${DEPOSIT_B("house")}`],
  ["poolDeposit", "P", `house [s,w], venue [w], ${DEPOSIT_P}`],
  ["poolWithdraw", "B", `house [s,w], venue [w], ${PAYOUT_B("house", "house")}`],
  ["poolWithdraw", "P", `house [s,w], venue [w], ${PAYOUT_P}`],
];

const clients = async () => ({
  B: await new QuayClient(QUAY, { custody: "bulkhead", mint: MINT, vaultProgram: VAULT }).init(),
  P: await new QuayClient(QUAY, { custody: "plain", mint: MINT }).init(),
});

test("every builder lists the accounts the spec does, in its order, with its signer and writable flags, and its data bytes", async () => {
  const book = await addressBook();
  const q = await clients();
  const tags = new Set();
  for (const [name, modes, accounts] of SPEC) {
    for (const mode of modes) {
      const ix = await q[mode][name === "init" ? "initVenue" : name](ARGS);
      const want = accounts.split(", ").map((slot) => {
        const m = /^(.+?)(?: \[(s|w|s,w)\])?$/.exec(slot);
        assert.ok(book[m[1]], `${name}: no address for ${m[1]}`);
        return { pubkey: book[m[1]], signer: (m[2] ?? "").includes("s"), writable: (m[2] ?? "").includes("w") };
      });
      const got = ix.accounts.map((a) => ({ pubkey: b58encode(a.pubkey), signer: a.signer, writable: a.writable }));
      assert.deepEqual(got, want, `${name} (${mode}): ${accounts}`);
      assert.equal(b58encode(ix.programId), QUAY);
      assert.deepEqual(ix.data, DATA[name](mode === "B" ? 0 : 1), `${name} (${mode}) data`);
      tags.add(ix.data[0]);
      // The shape signer.mjs `send` takes: it compiles.
      assert.doesNotThrow(() => compileMessage(key(PEOPLE.payer), [ix], key(k(99))));
    }
  }
  assert.deepEqual([...tags].sort((a, b) => a - b), [...Array(14).keys()], "all 14 instructions");
});

test("a builder refuses a value outside its type and a slot it cannot fill, never wraps or guesses", async () => {
  const q = await clients();
  await assert.rejects(q.B.deposit({ ...ARGS, amount: -1n }), /amount: -1 is outside u64/);
  await assert.rejects(q.B.deposit({ ...ARGS, amount: 1n << 64n }), /outside u64/);
  await assert.rejects(q.B.trade({ ...ARGS, delta: 1n << 63n }), /outside i64/);
  await assert.rejects(q.B.createMarket({ ...ARGS, maxLeverage: 65_536 }), /outside u16/);
  await assert.rejects(q.B.trade({ ...ARGS, delta: 1.5 }), /not an integer/);
  await assert.rejects(q.B.withdraw({ ...ARGS, nonce: undefined }), /needs a nonce/);
  await assert.rejects(q.B.adminPayout({ ...ARGS, recipientOwner: undefined }), /recipient's owner/);
  await assert.rejects(q.B.deposit({ ...ARGS, source: undefined }), /no address for source/);
  assert.throws(() => new QuayClient(QUAY, { custody: "bulkhead", mint: MINT }), /Vault program/);
  assert.throws(() => new QuayClient(QUAY, { custody: "Plain", mint: MINT }), /custody/);
  // Plain mode names no ticket: a nonce is optional there, and 0 when left out.
  const ix = await q.P.withdraw({ ...ARGS, nonce: undefined });
  assert.deepEqual(ix.data.slice(9), u64le(0n));
});

// --- decoders ----------------------------------------------------------------

/** Bytes laid out by hand from the spec's section 5, offset by offset. */
function venueBytes() {
  const d = new Uint8Array(224);
  const v = new DataView(d.buffer);
  d.set(new TextEncoder().encode("QUAYVEN1"), 0);
  [3, 4, 5, 6, 203].forEach((n, i) => d.set(key(k(n)), 8 + 32 * i)); // admin, oracle, resolver, house, mint
  d[168] = 1; // custody: plain
  d[169] = 254; // bump
  d[170] = 253; // caller bump
  d[171] = 6; // decimals
  v.setUint16(172, 3, true); // market count; 174..176 zero
  v.setBigUint64(176, 9_000_000_000n, true); // pool
  v.setBigUint64(184, 1_500_000_000n, true); // collateral total
  v.setBigUint64(192, 200_000_000_000n, true); // budget max
  v.setBigUint64(200, 55_555n, true); // per second
  v.setBigUint64(208, 1_000n, true); // left
  v.setBigInt64(216, 1_700_000_000n, true); // at
  return d;
}
function marketBytes({ id = 2, kind = 0, status = 0, maxLeverage = 20, maxAgeS = 120, price = 150_000_000n, priceAt = 1_700_000_000 } = {}) {
  const d = new Uint8Array(40);
  const v = new DataView(d.buffer);
  d.set(new TextEncoder().encode("QUAYMKT1"), 0);
  v.setUint16(8, id, true);
  d[10] = kind;
  d[11] = status;
  v.setUint16(12, maxLeverage, true);
  d[14] = 251; // bump; 15 zero
  v.setUint32(16, maxAgeS, true); // 20..24 zero
  v.setBigUint64(24, price, true);
  v.setBigInt64(32, BigInt(priceAt), true);
  return d;
}
function traderBytes(positions, collateral = 100_000_000n) {
  const d = new Uint8Array(152);
  const v = new DataView(d.buffer);
  d.set(new TextEncoder().encode("QUAYTRD1"), 0);
  d.set(key(PEOPLE.owner), 8);
  v.setBigUint64(40, collateral, true);
  d[48] = 250; // bump; 49..56 zero
  positions.forEach(([market, size, entry], i) => {
    const o = 56 + 24 * i;
    v.setUint16(o, market, true); // o+2..o+8 zero
    v.setBigInt64(o + 8, BigInt(size), true);
    v.setBigUint64(o + 16, BigInt(entry), true);
  });
  return d;
}

test("the layouts are the spec's: sizes and the offsets a price watch reads", () => {
  assert.deepEqual([accountSize(LAYOUTS.venue), accountSize(LAYOUTS.market), accountSize(LAYOUTS.trader)], [224, 40, 152]);
  assert.deepEqual([offsetOf(LAYOUTS.market, "kind"), offsetOf(LAYOUTS.market, "price"), offsetOf(LAYOUTS.market, "priceAt")], [10, 24, 32]);
  assert.equal(offsetOf(LAYOUTS.venue, "pool"), 176);
});

test("Venue, Market and Trader decode from bytes laid out by hand", () => {
  assert.deepEqual(decodeVenue(venueBytes()), {
    admin: k(3), oracle: k(4), resolver: k(5), house: k(6), mint: k(203),
    custody: 1, bump: 254, callerBump: 253, decimals: 6, marketCount: 3,
    pool: 9_000_000_000n, collateralTotal: 1_500_000_000n,
    budgetMax: 200_000_000_000n, budgetPerS: 55_555n, budgetLeft: 1_000n, budgetAt: 1_700_000_000,
  });
  assert.deepEqual(decodeMarket(marketBytes({ kind: 1, status: 1, price: ONE, priceAt: -5 })), {
    id: 2, kind: 1, status: 1, maxLeverage: 20, bump: 251, maxAgeS: 120, price: ONE, priceAt: -5,
  });
  const t = decodeTrader(traderBytes([[0, 10_000_000n, 150_000_000n], [0, 0n, 0n], [2, -(1n << 63n), (1n << 64n) - 1n]]));
  assert.equal(t.owner, PEOPLE.owner);
  assert.equal(t.collateral, 100_000_000n);
  assert.equal(t.bump, 250);
  assert.deepEqual(t.positions, [
    { market: 0, size: 10_000_000n, entry: 150_000_000n },
    { market: 0, size: 0n, entry: 0n },
    { market: 2, size: -(1n << 63n), entry: (1n << 64n) - 1n },
    { market: 0, size: 0n, entry: 0n },
  ]);
  assert.deepEqual(openMarketIds(t), [0, 2], "slot order, empty slots skipped");
  assert.deepEqual(openMarketIds(t, 0), [2]);
});

test("openMarketIds leaves the traded market out whether its id is a number or a BigInt, as trade() takes either", async () => {
  // Found on a validator: trading the position in slot 0 with marketId 0n
  // named market 0 again among the others, where the program reads the next
  // position's market, and the trade failed with WrongMarket (9032).
  const t = decodeTrader(traderBytes([[0, 10_000_000n, 150_000_000n], [2, -100_000_000n, 600_000n]]));
  assert.deepEqual(openMarketIds(t, 0n), [2]);
  assert.deepEqual(openMarketIds(t, 2n), [0]);
  assert.throws(() => openMarketIds(t, 70_000), /outside u16/);
  const q = await new QuayClient(QUAY, { custody: "plain", mint: MINT }).init();
  const ix = await q.trade({ owner: PEOPLE.owner, marketId: 0n, delta: 1n, others: openMarketIds(t, 0n) });
  const book = await addressBook();
  assert.deepEqual(ix.accounts.slice(3).map((a) => b58encode(a.pubkey)), [book["market 0"], book["market 2"]], "the traded market, then the other position's");
});

test("a decoder refuses a wrong length or discriminator", () => {
  for (const [decode, bytes, name] of [[decodeVenue, venueBytes(), "venue"], [decodeMarket, marketBytes(), "market"], [decodeTrader, traderBytes([]), "trader"]]) {
    assert.throws(() => decode(bytes.slice(0, -1)), new RegExp(`not a Quay ${name} account: ${bytes.length - 1} bytes`));
    assert.throws(() => decode(concat(bytes, Uint8Array.of(0))), new RegExp(`not a Quay ${name} account`));
    const wrong = bytes.slice();
    wrong[7] ^= 1;
    assert.throws(() => decode(wrong), /discriminator/);
    assert.throws(() => decode(undefined), /not a Quay/);
  }
  // A market's bytes are no venue, even padded to a venue's length.
  const padded = new Uint8Array(224);
  padded.set(marketBytes());
  assert.throws(() => decodeVenue(padded), /discriminator is not QUAYVEN1/);
});

test("the 40-byte payout outcome decodes, and nothing else does", () => {
  const b = concat(u64le(100n), u64le(20n), u64le(30n), u64le(7n), i64le(21_600));
  assert.deepEqual(decodeOutcome(b), { backed: 100n, instant: 20n, queued: 30n, ticketId: 7n, etaS: 21_600 });
  assert.throws(() => decodeOutcome(b.slice(0, 39)), /39 bytes, not 40/);
  assert.throws(() => decodeOutcome(concat(b, Uint8Array.of(0))), /41 bytes/);
});

// --- math.rs, every assertion of its unit tests -----------------------------

const I64_MIN = -(1n << 63n);
const U64_MAX = (1n << 64n) - 1n;
const I64_MAX = (1n << 63n) - 1n;

test("math.rs notional_rounds_up", () => {
  assert.equal(notional(2n * ONE, 150n * ONE), 300n * ONE);
  assert.equal(notional(-(2n * ONE), 150n * ONE), 300n * ONE);
  assert.equal(notional(1n, 1n), 1n);
  assert.equal(notional(0n, 150n * ONE), 0n);
  assert.equal(notional(I64_MIN, U64_MAX), null);
});

test("math.rs pnl_is_signed_by_side_and_rounds_against_the_trader", () => {
  const [entry, up, down] = [100n * ONE, 110n * ONE, 90n * ONE];
  assert.equal(pnl(true, ONE, entry, up), 10n * ONE);
  assert.equal(pnl(true, ONE, entry, down), -(10n * ONE));
  assert.equal(pnl(false, ONE, entry, up), -(10n * ONE));
  assert.equal(pnl(false, ONE, entry, down), 10n * ONE);
  assert.equal(pnl(true, 1n, 0n, 1_500_000n), 1n);
  assert.equal(pnl(false, 1n, 0n, 1_500_000n), -2n);
  assert.equal(pnl(true, U64_MAX, 0n, U64_MAX), null);
});

test("math.rs opening_and_closing_at_one_price_never_pays", () => {
  for (const size of [1n, 7n, 999_999n, ONE, 123_456_789n]) {
    for (const price of [1n, 3n, 150n * ONE, 99_999_999_999n]) {
      assert.equal(pnl(true, size, price, price), 0n);
      assert.equal(pnl(false, size, price, price), 0n);
      assert.ok(pnl(true, size, price, price - 1n) < 0n);
      assert.ok(pnl(false, size, price - 1n, price) < 0n);
    }
  }
});

test("math.rs a_perp_needs_its_notional_over_the_leverage", () => {
  const size = 10n * ONE;
  assert.equal(initialMargin(KIND.perp, size, 150n * ONE, 20), 75n * ONE);
  assert.equal(initialMargin(KIND.perp, -size, 150n * ONE, 20), 75n * ONE);
  assert.equal(maintenanceMargin(KIND.perp, size, 150n * ONE, 20), 37_500_000n);
  assert.equal(initialMargin(KIND.perp, size, 150n * ONE, 0), 1_500n * ONE);
  assert.equal(initialMargin(KIND.perp, 1n, 1n, 20), 1n);
});

test("math.rs an_event_position_is_paid_in_full", () => {
  const size = 1_000n * ONE;
  assert.equal(initialMargin(KIND.event, size, 300_000n, 20), 300n * ONE);
  assert.equal(initialMargin(KIND.event, -size, 300_000n, 20), 700n * ONE);
  assert.equal(maintenanceMargin(KIND.event, size, 300_000n, 20), 0n);
  assert.equal(pnl(true, size, 300_000n, 0n), -(300n * ONE));
  assert.equal(pnl(false, size, 300_000n, ONE), -(700n * ONE));
  assert.equal(initialMargin(KIND.event, -size, ONE + 1n, 20), null);
});

test("math.rs a_blended_entry_never_favours_the_trader", () => {
  assert.equal(blendedEntry(true, ONE, 100n * ONE, ONE, 101n * ONE), 100_500_000n);
  assert.equal(blendedEntry(true, 2n, 1n, 1n, 2n), 2n);
  assert.equal(blendedEntry(false, 2n, 1n, 1n, 2n), 1n);
  assert.equal(blendedEntry(true, 0n, 0n, 0n, 5n), null);
  for (const [held, entry, add, price] of [[3n, 7n, 5n, 11n], [ONE, 150n * ONE, 3n, 151n * ONE], [9n, 2n, 1n, 1n]]) {
    for (const long of [true, false]) {
      const e = blendedEntry(long, held, entry, add, price);
      for (const exit of [entry, price, entry + price]) {
        const whole = pnl(long, held + add, e, exit) * ONE;
        const side = long ? 1n : -1n;
        const legs = side * (held * (exit - entry) + add * (exit - price));
        assert.ok(whole <= legs, `${long} ${held}@${entry} + ${add}@${price} at ${exit}`);
      }
    }
  }
});

test("math.rs a_budget_refills_by_the_second_up_to_its_maximum", () => {
  assert.equal(refill(0n, 1_000n, 10n, 100, 130), 300n);
  assert.equal(refill(900n, 1_000n, 10n, 100, 130), 1_000n);
  assert.equal(refill(500n, 1_000n, 10n, 100, 100), 500n);
  assert.equal(refill(500n, 1_000n, 10n, 100, 90), 500n);
  assert.equal(refill(U64_MAX, U64_MAX, U64_MAX, I64_MIN, I64_MAX), U64_MAX);
  assert.equal(refill(2_000n, 1_000n, 10n, 100, 100), 1_000n);
  // The venue's own budget, from a decoded venue.
  assert.equal(budgetLeft(decodeVenue(venueBytes()), 1_700_000_001), 1_000n + 55_555n);
  // u64::MAX is no budget: nothing is counted, whatever is left.
  assert.equal(budgetLeft({ ...decodeVenue(venueBytes()), budgetMax: U64_MAX, budgetLeft: 0n }, 1_700_000_000), U64_MAX);
});

test("arguments outside their Rust types are refused, never wrapped", () => {
  assert.throws(() => notional(I64_MAX + 1n, 1n), RangeError);
  assert.throws(() => pnl(true, -1n, 0n, 0n), RangeError);
  assert.throws(() => initialMargin(2, 1n, 1n, 1), /neither perp/);
  assert.throws(() => initialMargin(KIND.perp, 1n, 1n, 70_000), RangeError);
});

// --- free collateral: the spec's rule, cases worked by hand -----------------

const perp = (size, entry, price, maxLeverage = 20) => ({ kind: KIND.perp, size, entry, price, maxLeverage });
const event = (size, entry, price) => ({ kind: KIND.event, size, entry, price, maxLeverage: 0 });

test("free collateral: min(collateral, equity - required), unrealized profit never withdrawable", () => {
  const C = 100_000_000n; // 100 USDC
  // No position: all of it.
  assert.deepEqual(freeCollateral(C, []), { equity: C, required: 0n, maintenance: 0n, free: C, liquidatable: false });
  // Long 10 at $150, now $148: pnl -20, equity 80; notional 1,480 / 20 = 74 required; free 6.
  assert.deepEqual(freeCollateral(C, [perp(10_000_000n, 150_000_000n, 148_000_000n)]), { equity: 80_000_000n, required: 74_000_000n, maintenance: 37_000_000n, free: 6_000_000n, liquidatable: false });
  // Now $160: pnl +100, equity 200, required 80: 120 above margin, but only the 100 deposited is free.
  assert.deepEqual(freeCollateral(C, [perp(10_000_000n, 150_000_000n, 160_000_000n)]), { equity: 200_000_000n, required: 80_000_000n, maintenance: 40_000_000n, free: C, liquidatable: false });
  // Now $140: pnl -100, equity 0 under 70 required: nothing free, and under the 35 maintenance.
  assert.deepEqual(freeCollateral(C, [perp(10_000_000n, 150_000_000n, 140_000_000n)]), { equity: 0n, required: 70_000_000n, maintenance: 35_000_000n, free: 0n, liquidatable: true });
  // 1,000 YES at 30 cents, now 40: +100, equity 600 of 500 deposited; paid in full: 400 required; free 200.
  assert.deepEqual(freeCollateral(500_000_000n, [event(1_000_000_000n, 300_000n, 400_000n)]), { equity: 600_000_000n, required: 400_000_000n, maintenance: 0n, free: 200_000_000n, liquidatable: false });
  // Both kinds: the perp above at $148 (-20, 74) and 100 NO at 60 cents, now 55 (+5; risks 45 cents a unit: 45).
  // Equity 85 under 119 required: nothing free; above the 37 maintenance.
  assert.deepEqual(freeCollateral(C, [perp(10_000_000n, 150_000_000n, 148_000_000n), event(-100_000_000n, 600_000n, 550_000n)]), { equity: 85_000_000n, required: 119_000_000n, maintenance: 37_000_000n, free: 0n, liquidatable: false });
});

test("free collateral agrees with the program's own test (state.rs free_collateral_never_includes_unrealized_profit)", () => {
  // Long 10 at 100, leverage 10, 100 deposited.
  const at = (price) => freeCollateral(100n * ONE, [perp(10n * ONE, 100n * ONE, price, 10)]);
  assert.equal(at(100n * ONE).free, 0n);
  assert.equal(at(150n * ONE).free, 100n * ONE, "equity 600, margin 150, only the 100 deposited");
  assert.deepEqual([at(95n * ONE).free, at(95n * ONE).equity < at(95n * ONE).required, at(95n * ONE).liquidatable], [0n, true, false], "equity 50, maintenance 47.5");
  assert.equal(at(94_700_000n).liquidatable, true, "equity 47, maintenance 47.35");
});

test("free collateral rounds as the program does, against the trader", () => {
  // A millionth of a unit short at $1, now $2.50, with 10 base units: the
  // loss of 1.5 is 2, the notional of 2.5 is 3, its margin at 20x is 1
  // (0.125 rounded up): 10 - 2 - 1 = 7 free. Floating point would say 8.375.
  assert.deepEqual(freeCollateral(10n, [perp(-1n, ONE, 2_500_000n)]), { equity: 8n, required: 1n, maintenance: 1n, free: 7n, liquidatable: false });
  // An empty slot (size 0) is no position; an overflow is the program's error, null.
  assert.equal(freeCollateral(10n, [perp(0n, ONE, ONE)]).free, 10n);
  assert.equal(freeCollateral(10n, [perp(I64_MAX, ONE, U64_MAX)]), null);
});

test("a decoded trader's margin at its decoded markets' prices", () => {
  const t = decodeTrader(traderBytes([[0, 10_000_000n, 150_000_000n], [0, 0n, 0n], [2, -100_000_000n, 600_000n]]));
  const markets = new Map([[0, decodeMarket(marketBytes({ id: 0, price: 148_000_000n }))], [2, decodeMarket(marketBytes({ id: 2, kind: 1, price: 550_000n }))]]);
  assert.equal(traderMargin(t, markets).equity, 85_000_000n);
  assert.equal(traderMargin(t, markets).required, 119_000_000n);
  assert.throws(() => traderMargin(t, new Map([[0, markets.get(0)]])), /no market 2/);
});
