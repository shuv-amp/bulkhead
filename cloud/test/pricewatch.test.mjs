// The price watch (config.priceWatch): a venue's on-chain price against a
// Pyth price feed account. The Pyth parser (a port of the Vault's), the
// rule, its config, its reads, and that a read that hangs or fails costs the
// guardian's other rules nothing.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { b58encode, key, concat, u64le, i64le, SYSVAR_OWNER } from "../lib/solana.mjs";
import { VaultClient } from "../lib/bulkhead.mjs";
import { Keypair } from "../lib/signer.mjs";
import { priceWatchEntry, ONE } from "../lib/quay.mjs";
import { readPriceUpdate, parsePriceUpdate, PRICE_UPDATE_DISCRIMINATOR, PYTH_RECEIVER, PYTH_RECEIVER_PRO, PYTH_RECEIVERS } from "../lib/pyth.mjs";
import {
  checkConfig, priceVerdict, priceWatchCheck, watchedPrice, referencePrice, fractionOf, assess, newState, openIncident, incidentHold, observeFreezeEnd,
  DEFAULT_POLICY, PRICE_BLIND_REPEAT_S, GENESIS,
} from "../guardian/policy.mjs";
import { PriceSampler, bounded, priceWatchReads } from "../guardian/pricewatch.mjs";
import { alertFor, actionLine } from "../guardian/alert.mjs";
import { stateJson, restoreState } from "../guardian/statefile.mjs";
import { accountInfo, clockBytes, protocolBytes, rpcServer } from "./chain-fixtures.mjs";

// The sampler's timers are unref'd by design, so a test that waits on one
// alone leaves nothing holding the event loop. Node 20 and 22 then cancel it
// and every test after it ("Promise resolution is still pending but the event
// loop has already resolved"); Node 24 and later wait. The file holds the loop
// itself until its tests are done.
const hold = setInterval(() => {}, 1_000);
after(() => clearInterval(hold));

const k = (n) => b58encode(new Uint8Array(32).fill(n));
const QUAY = k(201);
const OTHER = k(77);
// The Pyth SOL/USD feed and its sponsored price feed account (the same on devnet and mainnet).
const SOL_USD = "0xef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d";
const FEED = SOL_USD.slice(2);
const SOL_USD_ACCOUNT = "7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE";
const NOW = 1_800_000_000;
const KEY = "11111111111111111111111111111112";
const base = { rpc: "https://primary.example", vaultProgram: KEY, protocolProgram: KEY, mints: [KEY], guardianKey: "/etc/bulkhead/keys/g.json" };

// The sim tests' 10M vault and its release (cloud/test/sim.test.mjs).
const MINT = "DmrC7P3uPGQ7zCMhLVkJVAtnWwPn6yzSg6tL9xVEmzzM";
const OWNER = "5YMKnK8DcuUc5vSagDZTJB8VVGnQ1ZJP9Pxm9BAqUoPh";
const FIG = { worst1h: 400_000n, worst24h: 1_000_000n, worst72h: 2_000_000n };
const release = (amount, at) => ({ kind: "released", mint: MINT, owner: OWNER, backed: 0n, instant: amount, queued: 0n, ticketId: 0n, etaS: 0, at });

/** A Quay market account, laid out by hand (40 bytes: price u64 at 24, its time i64 at 32, kind u8 at 10). */
function market({ kind = 0, price = 150_000_000n, at = NOW - 5 } = {}) {
  const d = new Uint8Array(40);
  const v = new DataView(d.buffer);
  d.set(new TextEncoder().encode("QUAYMKT1"), 0);
  d[10] = kind;
  v.setUint16(12, 20, true);
  v.setUint32(16, 120, true);
  v.setBigUint64(24, BigInt(price), true);
  v.setBigInt64(32, BigInt(at), true);
  return d;
}

const hexBytes = (h) => Uint8Array.from(h.match(/../g), (x) => parseInt(x, 16));
const i32le = (v) => { const b = new Uint8Array(4); new DataView(b.buffer).setInt32(0, v, true); return b; };
/**
 * A `PriceUpdateV2`, built as pyth.rs's own test builds one (`update`), plus
 * the byte the receiver allocates for a Partial level: 134 bytes when Full.
 */
function pythBytes({ level = [1], feed = FEED, price = 15_000_000_000n, conf = 0n, expo = -8, t = NOW - 2, ema = price } = {}) {
  return concat(PRICE_UPDATE_DISCRIMINATOR, new Uint8Array(32).fill(9), Uint8Array.from(level), hexBytes(feed),
    i64le(price), u64le(conf), i32le(expo), i64le(t), i64le(BigInt(t) - 1n), i64le(ema), u64le(7n), u64le(123n), new Uint8Array(level.length === 1 ? 1 : 0));
}

const WATCH = await priceWatchEntry({ program: QUAY, marketId: 0, reference: { account: SOL_USD_ACCOUNT, feedId: SOL_USD }, maxDeviation: 0.05, maxAgeS: 120, name: "SOL-PERP" });
const owned = (bytes, owner = QUAY) => ({ owner, bytes });
const pyth = (over = {}, owner = PYTH_RECEIVER) => ({ owner, bytes: pythBytes(over) });

/** A finished sample, as PriceSampler makes them: the market and its reference ($150, conf 0). */
function sample(opts = {}) {
  const venue = "venue" in opts ? opts.venue : owned(market());
  const ref = "ref" in opts ? opts.ref : pyth();
  const errors = new Map();
  if (opts.venueError) errors.set(WATCH.account, opts.venueError);
  if (opts.refError) errors.set(SOL_USD_ACCOUNT, opts.refError);
  return { accounts: new Map([[WATCH.account, venue], [SOL_USD_ACCOUNT, ref]]), errors };
}
const off = (price = 171_000_000n, at = NOW - 5) => sample({ venue: owned(market({ price, at })) });
const check = (state, s, now = NOW, watch = WATCH) => priceWatchCheck(state, [watch], s, now);

// --- the Pyth parser (cloud/lib/pyth.mjs, a port of programs/vault/src/pyth.rs) ---

test("pyth.rs full_updates_parse_and_partial_ones_do_not, on the port", () => {
  const d = pythBytes({ feed: "05".repeat(32), price: 15_000_000_000n, conf: 7_500_000n, expo: -8, t: 1_000, ema: 15_100_000_000n });
  const p = parsePriceUpdate(d);
  assert.deepEqual([p.feedId, p.price, p.conf, p.expo, p.publishTime, p.emaPrice], ["05".repeat(32), 15_000_000_000n, 7_500_000n, -8, 1_000n, 15_100_000_000n]);
  assert.equal(parsePriceUpdate(pythBytes({ level: [0, 13], feed: "05".repeat(32), price: 1n, conf: 1n, t: 1_000, ema: 1n })), null);
  const wrong = d.slice();
  wrong[0] ^= 1;
  assert.equal(parsePriceUpdate(wrong), null);
});

test("the SOL/USD accounts read from devnet and mainnet parse: Full, the SOL/USD feed, owned by the receiver", () => {
  const captured = JSON.parse(readFileSync(new URL("./pyth-sol-usd.json", import.meta.url), "utf8"));
  for (const cluster of ["devnet", "mainnet-beta"]) {
    const v = captured[cluster].value;
    const bytes = Uint8Array.from(Buffer.from(v.data[0], "base64"));
    assert.equal(v.owner, PYTH_RECEIVER, cluster);
    assert.equal(bytes.length, 134, cluster);
    const u = parsePriceUpdate(bytes);
    assert.equal(u.feedId, FEED, cluster);
    assert.equal(u.expo, -8, cluster);
    assert.ok(u.price > 0n && u.conf > 0n, cluster);
    assert.ok(Number(u.publishTime) <= captured.capturedAtS && captured.capturedAtS - Number(u.publishTime) < 60, `${cluster}: published within the minute before the read`);
    // As the guardian reads it at the moment it was read.
    const ref = referencePrice({ owner: v.owner, bytes }, WATCH);
    assert.deepEqual(ref, { price: u.price, conf: u.conf, exponent: -8, publishTimeS: u.publishTime });
    assert.equal(priceVerdict(WATCH, { price: u.price / 100n, exponent: -6, timeS: BigInt(captured.capturedAtS) }, ref, captured.capturedAtS).status, "within", "the venue at Pyth's own price");
  }
  assert.equal(parsePriceUpdate(Uint8Array.from(Buffer.from(captured.devnet.value.data[0], "base64"))).price, 7_259_719_506n);
});

test("the parser refuses what pyth.rs refuses: short data, another discriminator, a Partial or unknown level", () => {
  const full = pythBytes();
  assert.match(readPriceUpdate(full.slice(0, 40)).problem, /40 bytes, too short for a price update/);
  assert.match(readPriceUpdate(full.slice(0, 124)).problem, /124 bytes, too short for its price message/);
  assert.ok(readPriceUpdate(full.slice(0, 125)).update, "the message is all pyth.rs reads; posted_slot may be missing");
  const disc = full.slice();
  disc[7] ^= 0x80;
  assert.match(readPriceUpdate(disc).problem, /not a PriceUpdateV2/);
  assert.match(readPriceUpdate(pythBytes({ level: [0, 13] })).problem, /only partially verified/);
  assert.match(readPriceUpdate(pythBytes({ level: [2] })).problem, /verification level 2, not Full/);
  assert.match(readPriceUpdate(undefined).problem, /too short/);
});

test("the port agrees with the fuzz target's own reference on every seed committed for it", () => {
  // fuzz/fuzz_targets/price_update.rs: the first byte's low bit says whether
  // the discriminator is written over the rest, which is the account data.
  const DISC = [34, 241, 35, 99, 157, 126, 244, 205];
  const reference = (d) => {
    if (d.length < 41 || !DISC.every((b, i) => d[i] === b) || d[40] !== 1 || d.length < 41 + 84) return null;
    const m = new DataView(d.buffer, d.byteOffset + 41);
    return { feedId: Buffer.from(d.subarray(41, 73)).toString("hex"), price: m.getBigInt64(32, true), conf: m.getBigUint64(40, true), expo: m.getInt32(48, true), publishTime: m.getBigInt64(52, true), emaPrice: m.getBigInt64(68, true) };
  };
  // fuzz/seeds is committed; fuzz/corpus is not, and a test that reads it
  // passes only where the fuzzer has run.
  const dir = new URL("../../fuzz/seeds/price_update/", import.meta.url);
  const files = readdirSync(dir);
  assert.ok(files.length >= 40, `${files.length} seeds`);
  let parsed = 0;
  for (const f of files) {
    const data = Uint8Array.from(readFileSync(new URL(f, dir)));
    if (!data.length) continue;
    const d = data.slice(1);
    if ((data[0] & 1) === 1 && d.length >= 8) d.set(DISC, 0);
    const want = reference(d);
    assert.deepEqual(parsePriceUpdate(d), want, f);
    if (want) parsed++;
  }
  assert.ok(parsed > 0, "some inputs are whole updates");
});

// --- config -------------------------------------------------------------------

test("a Quay perp market's watch entry is a valid setting and reads the price where the layout puts it", () => {
  assert.deepEqual(WATCH, {
    name: "SOL-PERP", account: WATCH.account, owner: QUAY, length: 40,
    expect: [{ offset: 0, hex: "515541594d4b5431" }, { offset: 10, hex: "00" }],
    price: { offset: 24, type: "u64", exponent: -6 }, timestamp: { offset: 32, type: "i64" },
    reference: { account: SOL_USD_ACCOUNT, feedId: SOL_USD }, maxDeviation: 0.05, maxAgeS: 120, confirmations: 2,
  });
  assert.match(checkConfig({ ...base, priceWatch: [WATCH], priceWatchEveryS: 5, priceWatchTimeoutMs: 2_000 }).join(" "), /cluster is not set/);
  assert.deepEqual(watchedPrice(owned(market({ price: 151_250_000n })), WATCH), { price: 151_250_000n, exponent: -6, timeS: BigInt(NOW - 5) });
});

test("every malformed price watch setting stops the start, named (as checkConfig does for the rest)", () => {
  const bad = (over, message) => assert.throws(() => checkConfig({ ...base, priceWatch: [{ ...WATCH, ...over }] }), message, JSON.stringify(over));
  bad({ maxDeviation: 5 }, /config\.priceWatch\[0\]\.maxDeviation: 5 is not a fraction in \(0, 1\]/);
  bad({ maxDeviation: 0 }, /maxDeviation: 0 is not a fraction/);
  bad({ maxDeviation: "0.05" }, /maxDeviation: "0\.05"/);
  bad({ maxAgeS: 0 }, /config\.priceWatch\[0\]\.maxAgeS: 0 is not a whole number from 1 to 86400/);
  bad({ maxAgeS: 1.5 }, /maxAgeS: 1\.5/);
  bad({ maxAgeS: undefined }, /maxAgeS is required/);
  bad({ confirmations: 0 }, /config\.priceWatch\[0\]\.confirmations: 0 is not a whole number from 1 to 10/);
  bad({ confirmations: 11 }, /confirmations: 11/);
  bad({ confirmations: 1.5 }, /confirmations: 1\.5/);
  bad({ owner: "quay" }, /config\.priceWatch\[0\]\.owner must be a base58 address/);
  bad({ account: undefined }, /\.account must be a base58 address/);
  bad({ reference: undefined }, /config\.priceWatch\[0\]\.reference must be \{ account, feedId \}/);
  bad({ reference: { account: SOL_USD_ACCOUNT } }, /reference\.feedId must be a Pyth price feed id/);
  bad({ reference: { account: SOL_USD_ACCOUNT, feedId: "0x1234" } }, /reference\.feedId must be a Pyth price feed id/);
  bad({ reference: { account: "pyth", feedId: SOL_USD } }, /reference\.account must be the base58 address/);
  bad({ reference: { account: SOL_USD_ACCOUNT, feedId: SOL_USD, owner: PYTH_RECEIVER } }, /config\.priceWatch\[0\]\.reference\.owner is not a setting/);
  bad({ reference: { account: WATCH.account, feedId: SOL_USD } }, /reference\.account is the watched account itself/);
  bad({ pythFeedId: SOL_USD }, /config\.priceWatch\[0\]\.pythFeedId is not a setting/);
  bad({ maxDeviaton: 0.05 }, /config\.priceWatch\[0\]\.maxDeviaton is not a setting/);
  bad({ price: { offset: 24, type: "u64" } }, /config\.priceWatch\[0\]\.price\.exponent is required/);
  bad({ price: { offset: 24, type: "u128", exponent: -6 } }, /price\.type: "u128" is not one of u64, i64, u32, i32/);
  bad({ price: { offset: 24, type: "u64", exponent: -6, scale: 2 } }, /price\.scale is not a setting/);
  bad({ price: { offset: 33, type: "u64", exponent: -6 } }, /price reads past config\.priceWatch\[0\]\.length \(40 bytes\)/);
  bad({ price: { offset: 24, type: "u64", exponent: -31 } }, /price\.exponent: -31 is not a whole number from -30 to 30/);
  bad({ timestamp: { offset: 32, type: "f64" } }, /timestamp\.type: "f64"/);
  bad({ timestamp: { type: "i64" } }, /timestamp\.offset is required/);
  bad({ expect: [{ offset: 0, hex: "abc" }] }, /expect\[0\]\.hex: "abc" is not whole bytes of hex/);
  bad({ expect: [{ offset: 39, hex: "0000" }] }, /expect\[0\] reads past/);
  bad({ expect: { offset: 0, hex: "00" } }, /expect must be a list/);
  bad({ name: "" }, /name: "" is not a name/);
  bad({ length: 0 }, /length: 0 is not a whole number/);
  assert.throws(() => checkConfig({ ...base, priceWatch: WATCH }), /config\.priceWatch must be a list/);
  assert.throws(() => checkConfig({ ...base, priceWatch: [WATCH, WATCH] }), /config\.priceWatch\[1\]: a second watch named SOL-PERP/);
  assert.throws(() => checkConfig({ ...base, priceWatch: ["x"] }), /config\.priceWatch\[0\] must be an object/);
  assert.throws(() => checkConfig({ ...base, priceWatchEveryS: 0 }), { message: "config.priceWatchEveryS: 0 is not a whole number from 1 to 3600" });
  assert.throws(() => checkConfig({ ...base, priceWatchEveryS: "5" }), /config\.priceWatchEveryS: "5"/);
  assert.throws(() => checkConfig({ ...base, priceWatchTimeoutMs: 100 }), { message: "config.priceWatchTimeoutMs: 100 is not a whole number from 200 to 30000" });
  assert.throws(() => checkConfig({ ...base, hermes: { url: "https://hermes.pyth.network" } }), /config\.hermes is not a guardian setting/);
  assert.throws(() => checkConfig({ ...base, priceWatchh: [] }), /config\.priceWatchh is not a guardian setting/);
});

// --- reading the accounts -----------------------------------------------------

test("the watched account must be owned by the program the watch names, and be the account it describes", () => {
  assert.match(watchedPrice(owned(market(), OTHER), WATCH).problem, new RegExp(`owned by ${OTHER}, not ${QUAY}`));
  assert.match(watchedPrice(null, WATCH).problem, /does not exist/);
  assert.match(watchedPrice(undefined, WATCH, "RPC: no answer within 5000 ms").problem, /could not be read \(RPC: no answer/);
  assert.match(watchedPrice(owned(market({ kind: 1 })), WATCH).problem, /has 01 at byte 10, not 00/, "an event market is no perp");
  const wrong = market();
  wrong[0] = 0x58;
  assert.match(watchedPrice(owned(wrong), WATCH).problem, /at byte 0/);
  assert.match(watchedPrice(owned(new Uint8Array(41)), WATCH).problem, /41 bytes, not 40/);
  assert.match(watchedPrice(owned(market().slice(0, 36)), { ...WATCH, length: undefined, expect: [] }).problem, /too short/);
});

test("the reference must be the Pyth receiver's, Full, of the configured feed", () => {
  assert.deepEqual(referencePrice(pyth({ conf: 5n }), WATCH), { price: 15_000_000_000n, conf: 5n, exponent: -8, publishTimeS: BigInt(NOW - 2) });
  assert.ok(referencePrice(pyth({}, PYTH_RECEIVER_PRO), WATCH).price, "the Pyth Pro-compatible receiver too, as pyth.rs");
  assert.match(referencePrice(pyth({}, OTHER), WATCH).problem, new RegExp(`owned by ${OTHER}, not ${PYTH_RECEIVERS.join(" or ")}`));
  assert.match(referencePrice(pyth({}, QUAY), WATCH).problem, /owned by/, "the venue cannot vouch for its own price");
  assert.match(referencePrice(pyth({ level: [0, 13] }), WATCH).problem, /only partially verified/);
  assert.match(referencePrice(pyth({ feed: "ab".repeat(32) }), WATCH).problem, new RegExp(`is feed ${"ab".repeat(32)}, not ${FEED}`));
  assert.match(referencePrice({ owner: PYTH_RECEIVER, bytes: pythBytes().slice(0, 100) }, WATCH).problem, /too short/);
  const disc = pythBytes();
  disc[0] = 0;
  assert.match(referencePrice({ owner: PYTH_RECEIVER, bytes: disc }, WATCH).problem, /not a PriceUpdateV2/);
  assert.match(referencePrice(pyth({ expo: -2_000_000_000 }), WATCH).problem, /exponent -2000000000/);
  assert.match(referencePrice(null, WATCH).problem, /does not exist/);
  assert.match(referencePrice(undefined, WATCH, "RPC: boom").problem, /could not be read \(RPC: boom\)/);
  // A feed id given with or without 0x, in either case, is the same feed.
  assert.ok(referencePrice(pyth(), { ...WATCH, reference: { ...WATCH.reference, feedId: FEED.toUpperCase() } }).price);
  // Any of these is blind: none freezes, whatever the venue's price.
  for (const ref of [pyth({}, OTHER), pyth({ level: [0, 13] }), pyth({ feed: "ab".repeat(32) })]) {
    const r = priceWatchCheck(newState(), [{ ...WATCH, confirmations: 1 }], sample({ venue: owned(market({ price: 1n })), ref }), NOW);
    assert.deepEqual(r.actions, []);
    assert.match(r.lines[0].msg, /is blind: the reference account/);
  }
});

// --- the band ---------------------------------------------------------------------

const verdict = (venuePrice, ref, { maxDeviation = 0.05, venueExp = -6, refExp = -8, conf = 0n, at = NOW - 5, published = NOW - 2 } = {}) =>
  priceVerdict({ ...WATCH, maxDeviation }, { price: venuePrice, exponent: venueExp, timeS: BigInt(at) }, { price: ref, conf, exponent: refExp, publishTimeS: BigInt(published) }, NOW).status;

test("the band is maxDeviation × reference + conf, exact in integers on both sides, and symmetric", () => {
  // Reference $150.00000000 (Pyth's exponent -8), venue in USDC base units (-6), 5%.
  const ref = 15_000_000_000n;
  assert.equal(verdict(157_500_000n, ref), "within", "exactly 5% above");
  assert.equal(verdict(157_500_001n, ref), "deviates", "one base unit more");
  assert.equal(verdict(142_500_000n, ref), "within", "exactly 5% below");
  assert.equal(verdict(142_499_999n, ref), "deviates", "one base unit less");
  // With a confidence of $1.50 the band is $7.50 + $1.50: $9 either side.
  const conf = 150_000_000n;
  assert.equal(verdict(159_000_000n, ref, { conf }), "within", "exactly at the band, above");
  assert.equal(verdict(159_000_001n, ref, { conf }), "deviates");
  assert.equal(verdict(141_000_000n, ref, { conf }), "within", "exactly at the band, below");
  assert.equal(verdict(140_999_999n, ref, { conf }), "deviates");
  // A wide interval widens the band; it never narrows it.
  for (const venue of [140_000_000n, 157_500_001n, 160_000_000n, 1n]) {
    let was = verdict(venue, ref);
    for (const c of [1n, 100n, 150_000_000n, 10n ** 12n]) {
      const now = verdict(venue, ref, { conf: c });
      assert.ok(!(was === "within" && now === "deviates"), `${venue} with conf ${c}`);
      was = now;
    }
  }
  assert.equal(verdict(1n, ref, { conf: ref }), "within", "an interval as wide as the price judges nothing");
  // Where floating point is wrong at the boundary: 107 against 100 is 7%
  // exactly, but 107 / 100 - 1 is 0.07000000000000006.
  assert.ok(107 / 100 - 1 > 0.07, "the case a float comparison gets wrong");
  assert.equal(verdict(107n, 100n, { maxDeviation: 0.07, venueExp: 0, refExp: 0 }), "within");
  assert.equal(verdict(93n, 100n, { maxDeviation: 0.07, venueExp: 0, refExp: 0 }), "within");
  assert.equal(verdict(108n, 100n, { maxDeviation: 0.07, venueExp: 0, refExp: 0 }), "deviates");
  // Past 2^53, where a Number cannot even hold the prices.
  const big = (1n << 62n) * 100n;
  assert.equal(verdict(big + big / 20n + 7n, big, { venueExp: -8, conf: 7n }), "within");
  assert.equal(verdict(big + big / 20n + 8n, big, { venueExp: -8, conf: 7n }), "deviates");
  assert.equal(verdict(big - big / 20n - 7n, big, { venueExp: -8, conf: 7n }), "within");
  assert.equal(verdict(big - big / 20n - 8n, big, { venueExp: -8, conf: 7n }), "deviates");
  assert.deepEqual(fractionOf(0.05), { num: 5n, den: 100n });
  assert.deepEqual(fractionOf(1e-7), { num: 1n, den: 10_000_000n });
  assert.deepEqual(fractionOf(1), { num: 1n, den: 1n });
  // A fresh venue price of 0 is as far from the market as a price can be.
  assert.equal(verdict(0n, ref), "deviates");
});

test("a reference stale, from the future, zero or negative is not judged; a stale venue price is not either", () => {
  const ref = 15_000_000_000n;
  assert.equal(verdict(1n, ref, { published: NOW - 121 }), "blind", "reference older than maxAgeS");
  assert.equal(verdict(1n, ref, { published: NOW - 120 }), "deviates", "at maxAgeS it is still fresh");
  assert.equal(verdict(1n, ref, { published: NOW + 121 }), "blind", "a reference from the future");
  assert.equal(verdict(1n, 0n), "blind");
  assert.equal(verdict(1n, -ref), "blind");
  assert.equal(verdict(1n, ref, { at: NOW - 121 }), "stale", "venue older than maxAgeS");
  assert.equal(verdict(1n, ref, { at: NOW - 120 }), "deviates");
  assert.equal(verdict(1n, ref, { at: NOW + 121 }), "stale");
  assert.equal(verdict(1n, ref, { at: NOW - 999, published: NOW - 999 }), "blind", "a reference not judged wins: the watch is blind");
});

// --- the rule -------------------------------------------------------------------

test("confirmations: one deviating sample does not freeze at the default, two do", () => {
  // A watch that sets no count: the default applies.
  const { confirmations, ...unset } = WATCH;
  assert.equal(confirmations, 2);
  const check = (state, s, now) => priceWatchCheck(state, [unset], s, now);
  assert.doesNotThrow(() => checkConfig({ ...base, priceWatch: [unset] }));
  const s = newState();
  const first = check(s, off(), NOW);
  assert.deepEqual(first.actions, []);
  assert.match(first.lines[0].msg, /on 1 sample\(s\) in a row.*; 1 more in a row before it freezes$/);
  assert.equal(alertFor({ t: "x", ...first.lines[0] }, new Map(), 0), null, "a first sight is an info line");
  const second = check(s, off(), NOW + 5);
  assert.equal(second.actions.length, 1);
  assert.equal(second.actions[0].type, "freeze");
  assert.match(second.actions[0].reason, /on 2 sample\(s\) in a row/);
});

test("confirmations: a sample that cannot be judged, or is within the band, starts the count again", () => {
  for (const [what, between] of [
    ["blind", sample({ refError: "RPC: no answer within 5000 ms", ref: undefined })],
    ["reference stale", sample({ venue: owned(market({ price: 171_000_000n })), ref: pyth({ t: NOW - 500 }) })],
    ["venue stale", sample({ venue: owned(market({ price: 171_000_000n, at: NOW - 500 })) })],
    ["venue unreadable", sample({ venue: undefined, venueError: "RPC: boom" })],
    ["within", sample()],
  ]) {
    const s = newState();
    assert.deepEqual(check(s, off(), NOW).actions, [], what);
    assert.deepEqual(check(s, between, NOW + 5).actions, [], what);
    assert.deepEqual(check(s, off(), NOW + 10).actions, [], `${what}: counted from 1 again`);
    assert.equal(check(s, off(), NOW + 15).actions.length, 1, `${what}: then two in a row freeze`);
  }
});

test("confirmations: 1 freezes at once, 3 waits for a third", () => {
  assert.equal(check(newState(), off(), NOW, { ...WATCH, confirmations: 1 }).actions.length, 1);
  const s = newState();
  const three = { ...WATCH, confirmations: 3 };
  assert.deepEqual(check(s, off(), NOW, three).actions, []);
  assert.deepEqual(check(s, off(), NOW + 5, three).actions, []);
  assert.equal(check(s, off(), NOW + 10, three).actions.length, 1);
});

test("a confirmed deviation freezes once, through the freeze action, with its own reason; never while frozen or freezing", () => {
  const s = newState();
  check(s, off(), NOW - 5);
  const { actions } = check(s, off(), NOW);
  assert.equal(actions.length, 1);
  assert.deepEqual({ type: actions[0].type, secs: actions[0].secs }, { type: "freeze", secs: DEFAULT_POLICY.freezeSecs });
  assert.match(actions[0].reason, /^price watch SOL-PERP: the venue's price 171\.00000000 differs from its reference 150\.00000000 \(± 0\.00000000, Pyth ef0d8b6f…\) by 14\.0000%, past maxDeviation 0\.05 plus the confidence/);
  assert.equal(s.freezing, true);
  // The freeze is on its way: no second one.
  assert.deepEqual(check(s, off(), NOW + 1).actions, []);
  // Frozen (the freeze landed): still none, and a new price is said once, urgently.
  s.freezing = false;
  s.frozenUntil = NOW + 86_400;
  const frozen = check(s, off(180_000_000n, NOW - 1), NOW + 2);
  assert.deepEqual(frozen.actions, []);
  assert.equal(frozen.lines.length, 1);
  assert.match(frozen.lines[0].msg, /differs from its reference .* the protocol is already frozen/);
  assert.ok(alertFor({ t: "x", ...frozen.lines[0] }, new Map(), 0), "an alert");
  assert.deepEqual(check(s, off(180_000_000n, NOW - 1), NOW + 3).lines, []);
  // Within the band: nothing.
  assert.deepEqual(check(newState(), sample()), { actions: [], lines: [] });
  // The freeze's own log line alerts, critical, with its reason.
  const alert = alertFor(actionLine(actions[0], { signature: "sig" }), new Map(), 0);
  assert.equal(alert.severity, "critical");
  assert.match(alert.detail, /price watch SOL-PERP/);
});

test("a price watch freeze takes the incident hold, and a restart keeps it", () => {
  const s = newState();
  const { actions } = check(s, off(1_000_000n), NOW, { ...WATCH, confirmations: 1 });
  assert.equal(actions[0].type, "freeze");
  // What main.mjs does once the freeze lands (execute): the incident opens.
  s.freezing = false;
  openIncident(s, NOW);
  const back = newState();
  const r = restoreState(stateJson({ protocol: "P", incidentSince: s.incidentSince, frozenUntil: NOW + 86_400, state: s }), "P", back);
  assert.equal(r.incidentSince, NOW);
  back.incidentSince = r.incidentSince;
  const hold = incidentHold(back, NOW + 86_400, NOW + 86_400 - 600);
  assert.equal(hold.type, "freeze");
  assert.match(hold.reason, /incident hold/);
});

test("a guardian quorum's unfreeze sticks for the price it weighed, across a restart; a new price freezes again", () => {
  const s = newState();
  const weighed = off(171_000_000n, NOW - 5);
  check(s, weighed, NOW - 5);
  assert.equal(check(s, weighed, NOW).actions.length, 1);
  s.freezing = false;
  s.frozenUntil = NOW + 86_400;
  // A quorum unfreezes at NOW + 30: the freeze end moved earlier.
  observeFreezeEnd(s, NOW + 86_400, NOW + 30);
  s.frozenUntil = NOW + 30;
  const after = check(s, weighed, NOW + 40);
  assert.deepEqual(after.actions, [], "the same price, still fresh, does not freeze again");
  assert.match(after.lines.at(-1).msg, /a guardian quorum has unfrozen/);
  // A restart: the state file keeps the quorum's unfreeze and the price it weighed.
  const text = stateJson({ protocol: "P", incidentSince: null, frozenUntil: NOW + 30, state: s });
  const back = newState();
  restoreState(text, "P", back);
  assert.equal(back.unfrozenAt, NOW + 30);
  assert.deepEqual(check(back, weighed, NOW + 45).actions, []);
  assert.deepEqual(check(back, weighed, NOW + 50).actions, [], "however many samples");
  assert.equal(stateJson({ protocol: "P", incidentSince: null, frozenUntil: NOW + 30, state: back }), text, "saved again unchanged");
  // Without that memory the restarted guardian freezes again on the same price.
  const forgot = newState();
  check(forgot, weighed, NOW + 45);
  assert.equal(check(forgot, weighed, NOW + 50).actions.length, 1);
  // The oracle posts again, still far off: that is new, and the samples
  // in a row before it count, so it freezes at once.
  assert.equal(check(back, off(172_000_000n, NOW + 35), NOW + 55).actions.length, 1);
  // The unfrozen event, read from the chain or replayed, does the same.
  const t = newState();
  check(t, weighed, NOW - 5);
  check(t, weighed, NOW);
  t.freezing = false;
  assess(t, { kind: "unfrozen", scope: 0 }, { now: NOW + 10 });
  assert.deepEqual(check(t, weighed, NOW + 20).actions, []);
  // A malformed record restores nothing.
  const junk = newState();
  restoreState(JSON.stringify({ protocol: "P", price: { unfrozenAt: "x", deviating: { "SOL-PERP": { pair: "1@x", sinceS: 1 } } } }), "P", junk);
  assert.deepEqual([junk.unfrozenAt, junk.priceWatch.size], [null, 0]);
});

test("a blind watch alerts once, again only every PRICE_BLIND_REPEAT_S, says when it sees again, and never freezes", () => {
  const venue = owned(market({ price: 1_000_000n })); // $1 against $150
  for (const c of [
    sample({ venue, ref: null }),
    sample({ venue, ref: undefined, refError: "RPC: no answer within 5000 ms" }),
    sample({ venue, ref: pyth({ t: NOW - 500 }) }),
    sample({ venue, ref: pyth({ price: 0n }) }),
    sample({ venue, ref: pyth({ price: -1n }) }),
    sample({ venue: undefined, venueError: "RPC: no answer within 5000 ms" }),
  ]) {
    const fresh = newState();
    for (const t of [NOW, NOW + 5, NOW + 10]) {
      const r = check(fresh, c, t, { ...WATCH, confirmations: 1 });
      assert.deepEqual(r.actions, []);
    }
    assert.equal(fresh.freezing, false);
    assert.match(check(newState(), c).lines[0].msg, /^price watch SOL-PERP is blind: .*It never freezes on what it cannot see/);
  }
  const s = newState();
  const blind = sample({ ref: undefined, refError: "RPC: getAccountInfo: answer not believed" });
  assert.equal(check(s, blind, NOW).lines.length, 1);
  assert.equal(check(s, blind, NOW + 1).lines.length, 0, "once");
  assert.equal(check(s, blind, NOW + PRICE_BLIND_REPEAT_S - 1).lines.length, 0);
  assert.equal(check(s, blind, NOW + PRICE_BLIND_REPEAT_S).lines.length, 1, "and again after the window");
  const seen = new Map();
  assert.equal(alertFor({ t: "x", ...check(newState(), blind).lines[0] }, seen, 0).severity, "warning");
  const back = check(s, sample({ ref: pyth({ t: NOW + 700 }) }), NOW + 700);
  assert.deepEqual(back.lines.map((l) => l.msg), ["price watch SOL-PERP sees again (the venue's price is stale)", "price watch SOL-PERP: the venue's price was posted at 1799999995, 705s before now, past maxAgeS 120; not judged until a new one"]);
  assert.equal(alertFor({ t: "x", ...back.lines[0] }, seen, 0), null, "an info line");
});

test("a blind price watch raises no threshold: the outflow rules decide exactly as without it", () => {
  const run = (withBlindWatch) => {
    const s = newState();
    const out = [];
    for (const [t, amount] of [[0, 150_000n], [60, 49_999n], [120, 1n]]) {
      if (withBlindWatch) check(s, sample({ ref: undefined, refError: "RPC: boom" }), t);
      out.push(assess(s, release(amount, t), { ...FIG, now: t }).map((a) => a.type));
    }
    return out;
  };
  assert.deepEqual(run(true), run(false));
  assert.deepEqual(run(true), [[], [], ["freeze"]], "200,000 is half of worst_1h");
});

// --- not on the critical path ----------------------------------------------

test("each account is read once a sample, with the owner it must have", async () => {
  const asked = [];
  const second = { ...WATCH, name: "SOL-PERP-2", account: k(55) };
  assert.deepEqual([...priceWatchReads([WATCH, second])], [[WATCH.account, QUAY], [SOL_USD_ACCOUNT, PYTH_RECEIVERS], [k(55), QUAY]]);
  const sampler = new PriceSampler([WATCH, second], { readAccount: async (a, owner) => { asked.push([a, owner]); return a === SOL_USD_ACCOUNT ? pyth() : owned(market()); }, everyMs: 1_000 });
  sampler.take(0);
  await sampler.inflight;
  assert.equal(asked.length, 3, "the shared reference once");
  const r = priceWatchCheck(newState(), [WATCH, second], sampler.take(1), NOW);
  assert.deepEqual(r, { actions: [], lines: [] });
});

/** Reads that never answer, throw at once, or reject. */
const READERS = {
  hanging: () => new Promise(() => {}),
  throwing: () => { throw new Error("boom"); },
  rejecting: async () => { throw new Error("socket hang up"); },
};

/** A reference read that fails this way costs the loop nothing: the watch goes blind and the outflow rules freeze as before. */
async function failedReadCostsNothing(what) {
  const failing = READERS[what];
  let unhandled = null;
  const onUnhandled = (e) => { unhandled = e; };
  process.on("unhandledRejection", onUnhandled);
  try {
    const readAccount = (address) => (address === SOL_USD_ACCOUNT ? failing() : Promise.resolve(owned(market({ price: 1_000_000n }))));
    const sampler = new PriceSampler([WATCH], { readAccount, everyMs: 1_000, timeoutMs: 50 });
    const t0 = performance.now();
    assert.equal(sampler.take(0), null, "nothing finished yet; a sample started");
    assert.ok(performance.now() - t0 < 20, `take() waited ${performance.now() - t0} ms`);
    assert.ok(sampler.inflight);
    assert.equal(sampler.take(10), null, "one sample at a time");
    const waited = performance.now();
    await sampler.inflight;
    assert.ok(performance.now() - waited < 500, "bounded by timeoutMs");
    const got = sampler.take(20);
    assert.equal(got.accounts.get(SOL_USD_ACCOUNT), undefined);
    assert.match(got.errors.get(SOL_USD_ACCOUNT), what === "hanging" ? /^RPC: no answer within 50 ms$/ : /^RPC: (boom|socket hang up)$/);
    const s = newState();
    const r = priceWatchCheck(s, [{ ...WATCH, confirmations: 1 }], got, NOW);
    assert.deepEqual(r.actions, []);
    assert.match(r.lines[0].msg, /is blind: the reference account could not be read \(RPC: /);
    assert.equal(s.freezing, false);
    // The outflow rules, on the same state: as the burst test in policy.test.mjs.
    assert.deepEqual(assess(s, release(150_000n, NOW), { ...FIG, now: NOW }), []);
    assert.deepEqual(assess(s, release(50_000n, NOW + 60), { ...FIG, now: NOW + 60 }).map((a) => a.type), ["freeze"]);
    await new Promise((r) => setTimeout(r, 20));
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
  assert.equal(unhandled, null);
}

test("a hanging reference read costs the loop nothing: the watch goes blind and the outflow rules freeze as before", () => failedReadCostsNothing("hanging"));
test("a throwing reference read costs the loop nothing: the watch goes blind and the outflow rules freeze as before", () => failedReadCostsNothing("throwing"));
test("a rejecting reference read costs the loop nothing: the watch goes blind and the outflow rules freeze as before", () => failedReadCostsNothing("rejecting"));

test("a sample starts only every everyMs, and a hanging watched account is bounded like the reference", async () => {
  const sampler = new PriceSampler([WATCH], { readAccount: (a) => (a === SOL_USD_ACCOUNT ? Promise.resolve(pyth()) : new Promise(() => {})), everyMs: 1_000, timeoutMs: 50 });
  sampler.take(0);
  await sampler.inflight;
  const r = priceWatchCheck(newState(), [WATCH], sampler.take(1), NOW);
  assert.match(r.lines[0].msg, /the watched account could not be read \(RPC: no answer within 50 ms\)/);
  assert.equal(sampler.inflight, null);
  sampler.take(500);
  assert.equal(sampler.inflight, null, "not due yet");
  sampler.take(1_000);
  assert.ok(sampler.inflight, "due");
  await sampler.inflight;
});

/** Real timers, counted: how many are set and not yet fired or cleared, and whether each was unref'd. */
function countedTimers() {
  const live = new Set();
  const all = [];
  return {
    live,
    all,
    setTimeout(fn, ms) {
      const t = setTimeout(() => {
        live.delete(t);
        fn();
      }, ms);
      live.add(t);
      all.push(t);
      return t;
    },
    clearTimeout(t) {
      live.delete(t);
      clearTimeout(t);
    },
  };
}

test("started, the sampler keeps its own cadence while the loop is slow: a late take() finds a recent sample", async () => {
  // A loop that does not pass for ten intervals (a freeze, cancels, a slow
  // endpoint): samples go on every everyMs, and the one taken is recent.
  // Driven by take() alone, this was one sample, ten intervals old.
  let reads = 0;
  const sampler = new PriceSampler([WATCH], { readAccount: async (a) => { reads += 1; return a === SOL_USD_ACCOUNT ? pyth() : owned(market()); }, everyMs: 30, timeoutMs: 20 });
  sampler.start();
  await new Promise((r) => setTimeout(r, 320));
  const got = sampler.take();
  await sampler.stop();
  assert.ok(sampler.samples >= 6, `${sampler.samples} samples in 10 intervals with no take()`);
  assert.equal(reads, sampler.samples * 2, "every account of every sample read");
  assert.ok(got && Date.now() - got.finishedMs < 120, `the sample taken finished ${Date.now() - got?.finishedMs} ms ago`);
  assert.equal(sampler.take(), null, "taken once");
});

test("started, two samples never run at once: a slow sample delays the next, it does not overlap it", async () => {
  let running = 0;
  let most = 0;
  const readAccount = async (a) => {
    running += 1;
    most = Math.max(most, running);
    await new Promise((r) => setTimeout(r, 40));
    running -= 1;
    return a === SOL_USD_ACCOUNT ? pyth() : owned(market());
  };
  // Two accounts a sample, read together: two reads at once is one sample.
  const timers = countedTimers();
  const sampler = new PriceSampler([WATCH], { readAccount, everyMs: 10, timeoutMs: 200, timers });
  sampler.start();
  for (let i = 0; i < 20; i++) {
    sampler.take(); // a loop passing as fast as it can changes nothing
    await new Promise((r) => setTimeout(r, 7));
  }
  await sampler.stop();
  assert.equal(most, 2, "the two reads of one sample, never those of a second");
  assert.ok(sampler.samples >= 2 && sampler.samples <= 5, `${sampler.samples} samples of 40 ms in 140 ms`);
  assert.ok(timers.all.length <= sampler.samples + 1, `${timers.all.length} timers for ${sampler.samples} samples: the next is armed once the running one is over, not polled for`);
});

test("stopping the sampler leaves no timer, and its timer never holds the process", async () => {
  const timers = countedTimers();
  const sampler = new PriceSampler([WATCH], { readAccount: async (a) => (a === SOL_USD_ACCOUNT ? pyth() : owned(market())), everyMs: 60_000, timeoutMs: 20, timers });
  sampler.start();
  try {
    await sampler.inflight;
    await new Promise((r) => setImmediate(r));
    assert.equal(timers.live.size, 1, "armed for the next sample");
    assert.ok(timers.all.every((t) => !t.hasRef()), "unref'd: it never keeps the process alive on its own");
    assert.equal(sampler.start(), sampler, "a second start arms nothing more");
    assert.equal(timers.live.size, 1);
  } finally {
    await sampler.stop();
    for (const t of timers.live) clearTimeout(t); // a failed assertion must not leave the file hanging
  }
  assert.equal(sampler.timer, null);
  assert.equal(timers.live.size, 0, "no timer left behind");
  const n = sampler.samples;
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(sampler.samples, n, "and no sample after it");
});

test("bounded() resolves to the value, the error, or the timeout, and never throws", async () => {
  assert.deepEqual(await bounded(() => 5, 50, "x"), { value: 5 });
  assert.deepEqual(await bounded(() => { throw new Error("no"); }, 50, "x"), { error: "x: no" });
  assert.deepEqual(await bounded(() => new Promise(() => {}), 10, "x"), { error: "x: no answer within 10 ms" });
});

// --- the guardian end to end -----------------------------------------------
// main.mjs against a local JSON-RPC node (chain-fixtures.mjs, as the fresh
// recipient runs) serving the market and its Pyth account: nothing leaves
// this machine.

const VAULT_PROGRAM = "US517G5965aydkZ46HS38QLi7UQiSojurfbQfKCELFx";
const PROTOCOL_PROGRAM = "8sZ5d3jB3kGqEoTz6eYpNw2bR3aUqv1uJ8sZtLWGd7Vb";

/**
 * The guardian watching a Quay perp market at `venuePrice` (USDC base units)
 * against SOL/USD at $150 (`pythAnswer` "hang": that read never answers);
 * with `payout`, one unbacked release of that much in its first transaction
 * (worst_1h 1,000,000: the 1-hour threshold is 500,000). Stops once
 * `done(out)` or after `killMs`.
 */
async function runGuardian({ venuePrice, pythAnswer = "price", payout = 0n, done, killMs = 40_000 }) {
  const vc = await new VaultClient(VAULT_PROGRAM, PROTOCOL_PROGRAM).init();
  const protocol = b58encode(vc.protocol);
  const now = Math.floor(Date.now() / 1000);
  const b64 = (b) => Buffer.from(b).toString("base64");
  const amounts = new Uint8Array(40);
  new DataView(amounts.buffer).setBigUint64(8, payout, true); // instant
  const event = [new TextEncoder().encode("vault:released"), key(MINT), key(OWNER), amounts, new Uint8Array(32), vc.protocol].map(b64).join(" ");
  const ret = new Uint8Array(64);
  new DataView(ret.buffer).setBigUint64(8, 1_000_000n, true); // worst_1h
  new DataView(ret.buffer).setBigUint64(16, 2_500_000n, true); // worst_24h
  const SIG = "4".repeat(87);
  let frozenUntil = 0;
  let listed = 0;
  const node = await rpcServer((method, params) => {
    const nowS = Math.floor(Date.now() / 1000);
    switch (method) {
      case "getGenesisHash": return GENESIS.devnet;
      case "getBalance": return { value: 1e9 };
      case "getLatestBlockhash": return { value: { blockhash: PROTOCOL_PROGRAM, lastValidBlockHeight: 1e9 } };
      case "getBlockHeight": return 1;
      case "getRecentPrioritizationFees": return [];
      case "getProgramAccounts": return [];
      case "simulateTransaction": return { value: { err: null, logs: [], returnData: { programId: VAULT_PROGRAM, data: [b64(ret), "base64"] }, accounts: [{ owner: SYSVAR_OWNER, data: [b64(clockBytes(now)), "base64"] }] } };
      case "getAccountInfo":
        if (params[0] === protocol) return accountInfo(protocolBytes({ frozenUntil }), VAULT_PROGRAM, 5);
        if (params[0] === WATCH.account) return accountInfo(market({ price: venuePrice, at: nowS - 5 }), QUAY, 5);
        if (params[0] === SOL_USD_ACCOUNT) return pythAnswer === "hang" ? new Promise(() => {}) : accountInfo(pythBytes({ t: nowS - 1, conf: 10_000_000n }), PYTH_RECEIVER, 5);
        return accountInfo(null);
      case "sendTransaction":
        frozenUntil = now + 86_400; // the freeze lands
        return SIG;
      case "getSignatureStatuses": return { value: params[0].map(() => ({ confirmationStatus: "confirmed", err: null })) };
      case "getSignaturesForAddress":
        if (!payout || params[0] !== protocol || params[1]?.until === SIG || listed++ === 0) return [];
        return [{ signature: SIG, slot: 10, blockTime: now, err: null }];
      case "getTransaction":
        return { slot: 10, blockTime: now, meta: { err: null, logMessages: [`Program ${VAULT_PROGRAM} invoke [1]`, `Program data: ${event}`, `Program ${VAULT_PROGRAM} success`], preTokenBalances: [], postTokenBalances: [], innerInstructions: [] }, transaction: { message: { accountKeys: [], instructions: [] } } };
      default: return null;
    }
  });
  const dir = mkdtempSync(`${tmpdir()}/bh-price-`);
  const keyPath = `${dir}/guardian.json`;
  Keypair.generate().save(keyPath);
  const cfgPath = `${dir}/g.json`;
  writeFileSync(cfgPath, JSON.stringify({
    rpc: node.url, cluster: "devnet", vaultProgram: VAULT_PROGRAM, protocolProgram: PROTOCOL_PROGRAM, mints: [MINT], guardianKey: keyPath, stateFile: `${dir}/state.json`,
    policy: { freezeDeadlineS: 10 }, priceWatch: [WATCH], priceWatchEveryS: 1, priceWatchTimeoutMs: 500,
  }), { mode: 0o600 });
  const main = fileURLToPath(new URL("../guardian/main.mjs", import.meta.url));
  const child = spawn(process.execPath, [main, cfgPath], { stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  const timer = setTimeout(() => child.kill(), killMs);
  for (const s of [child.stdout, child.stderr]) s.on("data", (c) => { out += c; if (done(out)) child.kill(); });
  await new Promise((r) => child.on("exit", r));
  clearTimeout(timer);
  node.close();
  const lines = out.split("\n").filter((l) => l.startsWith("{")).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } });
  let saved = null;
  try { saved = JSON.parse(readFileSync(`${dir}/state.json`, "utf8")); } catch { /* none written */ }
  return { out, lines, saved };
}

test("the guardian freezes on a venue price far from its Pyth account, after two samples, through the freeze path, and holds the incident", async () => {
  const { out, lines, saved } = await runGuardian({ venuePrice: 171_000_000n, done: (o) => /"action":"freeze".*"signature"/.test(o) });
  const freeze = lines.find((l) => l.action === "freeze");
  assert.ok(freeze?.signature, out);
  assert.match(freeze.reason, /^price watch SOL-PERP: the venue's price 171\.00000000 differs from its reference 150\.00000000 \(± 0\.10000000, .*on 2 sample\(s\) in a row/);
  assert.ok(lines.findIndex((l) => /1 more in a row before it freezes/.test(l.msg ?? "")) < lines.indexOf(freeze), "one sample first, then the second");
  assert.equal(typeof saved?.incidentSince, "number", "the incident hold is open and saved for a restart");
  assert.ok(lines.some((l) => /price watch: 1 account\(s\) against their Pyth price feed accounts, every 1s; it sees only prices on chain when it samples/.test(l.msg ?? "")), out);
});

test("with the Pyth read hanging, the guardian says the watch is blind and the outflow rule still freezes", async () => {
  const { out, lines } = await runGuardian({
    venuePrice: 1_000_000n, pythAnswer: "hang", payout: 600_000n, // $1 on chain, and a payout past the 1-hour threshold
    done: (o) => /"action":"freeze".*"signature"/.test(o) && /is blind/.test(o),
  });
  const freeze = lines.find((l) => l.action === "freeze");
  assert.ok(freeze?.signature, out);
  assert.match(freeze.reason, /in the last hour: 600000 ≥ 500000/, "the outflow rule froze, not the price watch");
  const blind = lines.find((l) => l.alert === "price_blind");
  assert.match(blind?.msg ?? "", /^price watch SOL-PERP is blind: the reference account could not be read \(RPC: no answer within 500 ms\)\./, out);
  assert.equal(lines.filter((l) => l.action === "freeze").length, 1);
});
