// Pyth `PriceUpdateV2` accounts: a port of the Vault's own parser
// (programs/vault/src/pyth.rs `parse`, fuzzed against the documented layout
// in fuzz/fuzz_targets/price_update.rs), so the guardian reads a price the
// way the program does:
//
//   [8]  discriminator  sha256("account:PriceUpdateV2")[..8]
//   [32] write_authority
//   [1|2] verification_level   Borsh enum: 0 = Partial { num_signatures: u8 }, 1 = Full
//   price_message:
//     [32] feed_id  [8] price i64  [8] conf u64  [4] exponent i32
//     [8] publish_time i64  [8] prev_publish_time i64  [8] ema_price i64  [8] ema_conf u64
//   [8]  posted_slot
//
// Only Full verification is accepted. The owner is checked by whoever reads
// the account: the Pyth receiver or its Pyth Pro-compatible deployment, the
// two pyth.rs accepts (`PYTH_RECEIVERS`).

/** The Pyth receiver (pyth.rs `RECEIVER`) and its Pyth Pro-compatible deployment (`RECEIVER_PRO`). */
export const PYTH_RECEIVER = "rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ";
export const PYTH_RECEIVER_PRO = "rec2HHDDnjLfj4kE7VyEtFA1HPGQLK33259532cRyHp";
export const PYTH_RECEIVERS = [PYTH_RECEIVER, PYTH_RECEIVER_PRO];
/** sha256("account:PriceUpdateV2")[..8]. */
export const PRICE_UPDATE_DISCRIMINATOR = Uint8Array.of(34, 241, 35, 99, 157, 126, 244, 205);
/** The price message: from the feed id to the EMA confidence. */
const MESSAGE_LEN = 84;
const FULL = 1;

const hex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

/**
 * A fully verified price update, `{ update }`, or `{ problem }` saying why
 * not: what pyth.rs `parse` returns None for, in its order. `update`:
 * `{ feedId (64 hex), price, conf, emaPrice, publishTime (BigInt), expo }`.
 */
export function readPriceUpdate(d) {
  if (!(d instanceof Uint8Array) || d.length < 8 + 32 + 1) return { problem: `is ${d?.length ?? 0} bytes, too short for a price update` };
  if (!PRICE_UPDATE_DISCRIMINATOR.every((b, i) => d[i] === b)) return { problem: "is not a PriceUpdateV2 (discriminator)" };
  if (d[40] !== FULL) return { problem: d[40] === 0 ? "is only partially verified (verification level Partial)" : `has verification level ${d[40]}, not Full` };
  const o = 41;
  if (d.length < o + MESSAGE_LEN) return { problem: `is ${d.length} bytes, too short for its price message` };
  const v = new DataView(d.buffer, d.byteOffset, d.byteLength);
  return {
    update: {
      feedId: hex(d.subarray(o, o + 32)),
      price: v.getBigInt64(o + 32, true),
      conf: v.getBigUint64(o + 40, true),
      expo: v.getInt32(o + 48, true),
      publishTime: v.getBigInt64(o + 52, true),
      emaPrice: v.getBigInt64(o + 68, true),
    },
  };
}

/** pyth.rs `parse`: the update, or null for anything it would not accept. */
export function parsePriceUpdate(d) {
  return readPriceUpdate(d).update ?? null;
}
