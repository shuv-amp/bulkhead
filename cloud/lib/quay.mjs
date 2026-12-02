// Quay: instruction builders, account decoders and the venue's arithmetic.
//
// Quay is a reference integration, not an exchange: a small margin venue
// (perpetuals and yes/no event markets priced by the venue's oracle key
// against a house pool, one margin account per trader) whose custody is a
// Bulkhead vault, or, for comparison, a plain token account the venue owns.
// No order book, no funding, no fees, one collateral mint, at most four open
// positions a trader.
//
// Every on-chain fact this file relies on (seeds, discriminators, account
// layouts, instruction tags, account orders and data layouts) is in the
// tables below and nowhere else, following programs/quay/src (state.rs,
// lib.rs, custody.rs). If the program and a table disagree, correct the
// table: the builders, decoders and arithmetic read only from it.
//
// The arithmetic is math.rs's, in BigInt: a client shows a trader the
// figures the program will compute, to the base unit, before they sign.

import { key, findPda, concat, b58encode, IDS } from "./solana.mjs";
import { VaultClient } from "./bulkhead.mjs";

// --- the on-chain facts ------------------------------------------------------

/** Seeds of Quay's PDAs, all under Quay's program id. */
export const SEEDS = { caller: "bulkhead-caller", venue: "venue", market: "market", trader: "trader", plainVault: "plain-vault" };
/** `Venue.custody`, fixed at `init`. */
export const CUSTODY = { bulkhead: 0, plain: 1 };
/** `Market.kind` and `Market.status`. */
export const KIND = { perp: 0, event: 1 };
export const STATUS = { open: 0, resolved: 1 };
/** Open positions a trader can hold. */
export const MAX_POSITIONS = 4;

/**
 * Account layouts: an 8-byte discriminator, then fields in order, little
 * endian. `padN` is N bytes the program keeps zero; a decoder skips them.
 * "time" is an i64 of unix seconds, decoded as a Number.
 */
const POSITION = [["market", "u16"], [null, "pad6"], ["size", "i64"], ["entry", "u64"]];
export const LAYOUTS = {
  venue: {
    disc: "QUAYVEN1",
    fields: [
      ["admin", "key"], ["oracle", "key"], ["resolver", "key"], ["house", "key"], ["mint", "key"],
      ["custody", "u8"], ["bump", "u8"], ["callerBump", "u8"], ["decimals", "u8"],
      ["marketCount", "u16"], [null, "pad2"],
      ["pool", "u64"], ["collateralTotal", "u64"],
      ["budgetMax", "u64"], ["budgetPerS", "u64"], ["budgetLeft", "u64"], ["budgetAt", "time"],
    ],
  },
  market: {
    disc: "QUAYMKT1",
    fields: [
      ["id", "u16"], ["kind", "u8"], ["status", "u8"],
      ["maxLeverage", "u16"], ["bump", "u8"], [null, "pad1"],
      ["maxAgeS", "u32"], [null, "pad4"],
      ["price", "u64"], ["priceAt", "time"],
    ],
  },
  trader: {
    disc: "QUAYTRD1",
    fields: [["owner", "key"], ["collateral", "u64"], ["bump", "u8"], [null, "pad7"], ["positions", [MAX_POSITIONS, POSITION]]],
  },
};

/** Instruction tags (the first data byte). */
export const TAGS = {
  init: 0, createMarket: 1, postPrice: 2, resolve: 3, deposit: 4, withdraw: 5, trade: 6,
  settle: 7, liquidate: 8, setBudget: 9, setKeys: 10, adminPayout: 11, poolDeposit: 12, poolWithdraw: 13,
};

/** Each instruction's data after its tag. */
export const DATA = {
  init: [["admin", "key"], ["oracle", "key"], ["resolver", "key"], ["house", "key"], ["custody", "u8"], ["poolSeed", "u64"], ["budgetMax", "u64"], ["budgetPerS", "u64"]],
  createMarket: [["kind", "u8"], ["maxLeverage", "u16"], ["maxAgeS", "u32"]],
  postPrice: [["price", "u64"], ["at", "i64"]],
  resolve: [["outcome", "u8"]],
  deposit: [["amount", "u64"]],
  withdraw: [["amount", "u64"], ["nonce", "u64"]],
  trade: [["delta", "i64"]],
  settle: [],
  liquidate: [],
  setBudget: [["budgetMax", "u64"], ["budgetPerS", "u64"]],
  setKeys: [["admin", "key"], ["oracle", "key"], ["resolver", "key"]],
  adminPayout: [["amount", "u64"], ["nonce", "u64"]],
  poolDeposit: [["amount", "u64"]],
  poolWithdraw: [["amount", "u64"], ["nonce", "u64"]],
};

/**
 * Account orders: Quay's own accounts first, then the custody tail, then (for
 * withdraw, trade and liquidate) market accounts, read-only. "s" signer, "w"
 * writable. A name is looked up in the addresses the builder gathers, so a
 * slot nobody fills is an error, never a default.
 */
export const ACCOUNTS = {
  init: ["payer sw", "upgradeAuthority s", "venue w", "program", "programdata", "mint", "system"],
  createMarket: ["payer sw", "admin s", "venue w", "market w", "system"],
  postPrice: ["oracle s", "venue", "market w"],
  resolve: ["resolver s", "venue", "market w"],
  deposit: ["owner sw", "venue w", "trader w"],
  withdraw: ["owner sw", "venue w", "trader w"],
  trade: ["owner s", "venue w", "trader w", "market"],
  settle: ["venue w", "trader w", "market"],
  liquidate: ["liquidator s", "venue w", "trader w", "liquidatorTrader w"],
  setBudget: ["admin s", "venue w"],
  setKeys: ["admin s", "venue w"],
  adminPayout: ["admin sw", "venue w"],
  poolDeposit: ["house sw", "venue w"],
  poolWithdraw: ["house sw", "venue w"],
};

/**
 * Custody tails, by mode. The depositor or payer is account 0 of the Quay
 * instruction, and the Vault's `payer` (and, for a deposit, its source
 * authority: the trader signs their own deposit, docs/07 §2). With one
 * unpriced mint, `release` reads one (asset PDA, price account) pair, and the
 * price slot is the system program, never read.
 */
export const TAILS = {
  init: { bulkhead: [], plain: ["plainVault w", "tokenProgram"] },
  deposit: {
    bulkhead: ["caller", "vaultProgram", "protocol", "vault w", "vaultTokens w", "mint", "source w", "backing w", "tokenProgram", "system"],
    // The system program last: a trader's first deposit creates its trader
    // account, and the program it calls must be in the transaction.
    plain: ["plainVault w", "mint", "source w", "tokenProgram", "system"],
  },
  payout: {
    bulkhead: ["caller", "vaultProgram", "protocol w", "vault w", "vaultTokens w", "mint", "recipient w", "backing w", "tokenProgram", "ticket w", "system", "asset", "system"],
    // The venue PDA (account 1) is the plain vault's authority.
    plain: ["plainVault w", "mint", "recipient w", "tokenProgram"],
  },
};

/** The payout's return data (`ReleaseOutcome`, programs/vault/src/custody.rs). */
export const OUTCOME_LEN = 40;

// --- byte codec ------------------------------------------------------------------

const U16_MAX = 0xffffn;
const U32_MAX = 0xffff_ffffn;
const U64_MAX = (1n << 64n) - 1n;
const I64_MIN = -(1n << 63n);
const I64_MAX = (1n << 63n) - 1n;
const U128_MAX = (1n << 128n) - 1n;
const I128_MIN = -(1n << 127n);
const I128_MAX = (1n << 127n) - 1n;

const WIDTH = { key: 32, u8: 1, u16: 2, u32: 4, u64: 8, i64: 8, time: 8 };
const RANGE = { u8: [0n, 0xffn], u16: [0n, U16_MAX], u32: [0n, U32_MAX], u64: [0n, U64_MAX], i64: [I64_MIN, I64_MAX] };

function widthOf(type) {
  if (Array.isArray(type)) return type[0] * sizeOf(type[1]);
  if (type.startsWith("pad")) return Number(type.slice(3));
  return WIDTH[type];
}
const sizeOf = (fields) => fields.reduce((n, [, t]) => n + widthOf(t), 0);

/** An account's whole length: its discriminator and every field. */
export const accountSize = (layout) => 8 + sizeOf(layout.fields);

/**
 * The byte offset of a top-level field in an account (`offsetOf(LAYOUTS.market,
 * "price")` is 24): what a guardian's price watch reads.
 */
export function offsetOf(layout, name) {
  let o = 8;
  for (const [n, t] of layout.fields) {
    if (n === name) return o;
    o += widthOf(t);
  }
  throw new Error(`no field ${name}`);
}

/** `v` as an integer of `type`: a value outside it is refused, never wrapped. */
function int(v, type, what) {
  let x;
  try {
    x = BigInt(v);
  } catch {
    throw new RangeError(`${what}: ${String(v)} is not an integer`);
  }
  const [lo, hi] = RANGE[type];
  if (x < lo || x > hi) throw new RangeError(`${what}: ${x} is outside ${type}`);
  return x;
}

function encode(fields, values, what) {
  const parts = fields.map(([name, type]) => {
    const v = values[name];
    if (v === undefined || v === null) throw new Error(`${what}: ${name} is required`);
    if (type === "key") return key(v);
    const x = int(v, type, `${what}.${name}`);
    const b = new Uint8Array(WIDTH[type]);
    const view = new DataView(b.buffer);
    if (type === "u8") b[0] = Number(x);
    else if (type === "u16") view.setUint16(0, Number(x), true);
    else if (type === "u32") view.setUint32(0, Number(x), true);
    else if (type === "u64") view.setBigUint64(0, x, true);
    else view.setBigInt64(0, x, true);
    return b;
  });
  return concat(...parts);
}

function decodeFields(view, bytes, o, fields) {
  const out = {};
  for (const [name, type] of fields) {
    if (Array.isArray(type)) {
      const [count, inner] = type;
      out[name] = [];
      for (let i = 0; i < count; i++) {
        out[name].push(decodeFields(view, bytes, o, inner));
        o += sizeOf(inner);
      }
      continue;
    }
    if (name !== null) {
      if (type === "key") out[name] = b58encode(bytes.slice(o, o + 32));
      else if (type === "u8") out[name] = bytes[o];
      else if (type === "u16") out[name] = view.getUint16(o, true);
      else if (type === "u32") out[name] = view.getUint32(o, true);
      else if (type === "u64") out[name] = view.getBigUint64(o, true);
      else if (type === "i64") out[name] = view.getBigInt64(o, true);
      else if (type === "time") out[name] = Number(view.getBigInt64(o, true));
    }
    o += widthOf(type);
  }
  return out;
}

const text = (b) => new TextDecoder().decode(b);

/** Decodes an account of `layout`, refusing any other length or discriminator. */
function decodeAccount(layout, what, d) {
  const size = accountSize(layout);
  if (!(d instanceof Uint8Array) || d.length !== size) throw new Error(`not a Quay ${what} account: ${d?.length} bytes, not ${size}`);
  if (text(d.slice(0, 8)) !== layout.disc) throw new Error(`not a Quay ${what} account: discriminator is not ${layout.disc}`);
  return decodeFields(new DataView(d.buffer, d.byteOffset, d.byteLength), d, 8, layout.fields);
}

/** A `Venue` account. */
export const decodeVenue = (d) => decodeAccount(LAYOUTS.venue, "venue", d);
/** A `Market` account. */
export const decodeMarket = (d) => decodeAccount(LAYOUTS.market, "market", d);
/** A `Trader` account; `positions` keeps all four slots (size 0: empty). */
export const decodeTrader = (d) => decodeAccount(LAYOUTS.trader, "trader", d);

/** A payout's return data: the Vault's own `ReleaseOutcome` in Bulkhead mode;
 * in plain mode the whole amount is `instant`. */
export function decodeOutcome(d) {
  if (!(d instanceof Uint8Array) || d.length !== OUTCOME_LEN) throw new Error(`not a payout outcome: ${d?.length} bytes, not ${OUTCOME_LEN}`);
  const v = new DataView(d.buffer, d.byteOffset, d.byteLength);
  return { backed: v.getBigUint64(0, true), instant: v.getBigUint64(8, true), queued: v.getBigUint64(16, true), ticketId: v.getBigUint64(24, true), etaS: Number(v.getBigInt64(32, true)) };
}

/**
 * Market ids of the trader's open positions, in slot order; `except` left
 * out. `except` may be a number or a BigInt, as `trade`'s `marketId` may: a
 * BigInt used to match nothing, so the traded market stayed in the list and
 * a trade that needed a margin check failed with WrongMarket.
 */
export function openMarketIds(trader, except = null) {
  const skip = except === null ? null : Number(int(except, "u16", "market id"));
  return trader.positions.filter((p) => p.size !== 0n && p.market !== skip).map((p) => p.market);
}

const u16le = (v) => Uint8Array.of(v & 0xff, (v >> 8) & 0xff);

// --- PDAs and builders ---------------------------------------------------------

/**
 * One Quay venue. `custody` is "bulkhead" or "plain", as the venue was
 * initialised; `mint` its collateral mint. In Bulkhead mode `vaultProgram`
 * is the Vault the venue registered with, and the Vault-side addresses come
 * from VaultClient (protocol, vault, vault tokens, asset, ticket).
 */
export class QuayClient {
  constructor(program, { custody, mint, vaultProgram = null, tokenProgram = IDS.token }) {
    if (!Object.hasOwn(CUSTODY, custody)) throw new Error(`custody must be "bulkhead" or "plain", not ${JSON.stringify(custody)}`);
    if (custody === "bulkhead" && !vaultProgram) throw new Error("a Bulkhead venue needs the Vault program id");
    this.program = key(program);
    this.custody = custody;
    this.mint = key(mint);
    this.tokenProgram = key(tokenProgram);
    this.vaultProgram = vaultProgram ? key(vaultProgram) : null;
  }
  async init() {
    [this.caller] = await findPda([SEEDS.caller], this.program);
    [this.venue] = await findPda([SEEDS.venue], this.program);
    [this.plainVault] = await findPda([SEEDS.plainVault], this.program);
    [this.programdata] = await findPda([this.program], IDS.loaderV3);
    if (this.custody === "bulkhead") {
      this.vc = await new VaultClient(this.vaultProgram, this.program).init();
      this.protocol = this.vc.protocol;
      ({ vault: this.vault, vaultTokens: this.vaultTokens } = await this.vc.vault(this.mint));
      this.asset = await this.vc.asset(this.mint);
    }
    return this;
  }
  /** `["market", id u16 le]`. */
  async market(id) {
    return (await findPda([SEEDS.market, u16le(Number(int(id, "u16", "market id")))], this.program))[0];
  }
  /** `["trader", owner]`. */
  async trader(owner) {
    return (await findPda([SEEDS.trader, key(owner)], this.program))[0];
  }
  /** The Vault's backing ledger of `owner` (`["backing", protocol, owner]`). */
  async backing(owner) {
    return (await findPda(["backing", this.protocol, key(owner)], this.vaultProgram))[0];
  }
  /** The Vault ticket a queued payout of `payer` with `nonce` would open. */
  async ticket(payer, nonce) {
    return this.vc.ticketAddress(key(payer), int(nonce, "u64", "nonce"));
  }

  /** An instruction from the tables: `addresses` names every account slot. */
  build(name, values, addresses, markets = []) {
    const metas = [...ACCOUNTS[name], ...tailFor(name, this.custody)].map((slot) => {
      const [n, flags = ""] = slot.split(" ");
      const a = addresses[n];
      if (a == null) throw new Error(`${name}: no address for ${n}`);
      return { pubkey: key(a), signer: flags.includes("s"), writable: flags.includes("w") };
    });
    for (const m of markets) metas.push({ pubkey: key(m), signer: false, writable: false });
    return { programId: this.program, accounts: metas, data: concat(Uint8Array.of(TAGS[name]), encode(DATA[name], values, name)) };
  }

  base(extra = {}) {
    return { venue: this.venue, program: this.program, programdata: this.programdata, mint: this.mint, system: IDS.system, tokenProgram: this.tokenProgram, plainVault: this.plainVault, ...extra };
  }

  /** The custody accounts of a deposit by `depositor` from `source`. */
  async depositTail(depositor, source) {
    const a = { source };
    if (this.custody === "bulkhead") Object.assign(a, this.vaultSide(), { backing: await this.backing(depositor) });
    return a;
  }
  /** The custody accounts of a payout by `payer` to `recipient`, a token account of `recipientOwner`. */
  async payoutTail(payer, recipient, recipientOwner, nonce) {
    const a = { recipient };
    if (this.custody === "bulkhead") Object.assign(a, this.vaultSide(), { backing: await this.backing(recipientOwner), ticket: await this.ticket(payer, nonce), asset: this.asset });
    return a;
  }
  vaultSide() {
    return { caller: this.caller, vaultProgram: this.vaultProgram, protocol: this.protocol, vault: this.vault, vaultTokens: this.vaultTokens };
  }
  /** In plain mode a nonce names no ticket; 0 unless given. */
  nonceOf(nonce) {
    if (nonce == null && this.custody === "bulkhead") throw new Error("a Bulkhead payout needs a nonce: it names the ticket if part is queued");
    return nonce ?? 0n;
  }

  /** The `init` instruction (`init()` above only derives addresses). */
  initVenue({ payer, upgradeAuthority, admin, oracle, resolver, house, poolSeed = 0n, budgetMax, budgetPerS }) {
    return this.build("init", { admin, oracle, resolver, house, custody: CUSTODY[this.custody], poolSeed, budgetMax, budgetPerS }, this.base({ payer, upgradeAuthority }));
  }
  /** `id` must be the venue's `marketCount`: the program gives the market that id. */
  async createMarket({ payer, admin, id, kind, maxLeverage, maxAgeS }) {
    return this.build("createMarket", { kind, maxLeverage, maxAgeS }, this.base({ payer, admin, market: await this.market(id) }));
  }
  async postPrice({ oracle, marketId, price, at }) {
    return this.build("postPrice", { price, at }, this.base({ oracle, market: await this.market(marketId) }));
  }
  async resolve({ resolver, marketId, outcome }) {
    return this.build("resolve", { outcome }, this.base({ resolver, market: await this.market(marketId) }));
  }
  /** `source`: the owner's token account; the owner signs as its authority. */
  async deposit({ owner, amount, source }) {
    return this.build("deposit", { amount }, this.base({ owner, trader: await this.trader(owner), ...(await this.depositTail(owner, source)) }));
  }
  /** `positions`: market ids of every open position (`openMarketIds`). */
  async withdraw({ owner, amount, nonce, recipient, positions = [] }) {
    const n = this.nonceOf(nonce);
    return this.build("withdraw", { amount, nonce: n }, this.base({ owner, trader: await this.trader(owner), ...(await this.payoutTail(owner, recipient, owner, n)) }), await this.markets(positions));
  }
  /** `others`: market ids of the trader's other open positions (`openMarketIds(trader, marketId)`). */
  async trade({ owner, marketId, delta, others = [] }) {
    return this.build("trade", { delta }, this.base({ owner, trader: await this.trader(owner), market: await this.market(marketId) }), await this.markets(others));
  }
  /** Anyone may settle `owner`'s position in a resolved market. */
  async settle({ owner, marketId }) {
    return this.build("settle", {}, this.base({ trader: await this.trader(owner), market: await this.market(marketId) }));
  }
  /** `positions`: market ids of every open position of the trader liquidated. */
  async liquidate({ liquidator, owner, positions }) {
    return this.build("liquidate", {}, this.base({ liquidator, trader: await this.trader(owner), liquidatorTrader: await this.trader(liquidator) }), await this.markets(positions));
  }
  setBudget({ admin, budgetMax, budgetPerS }) {
    return this.build("setBudget", { budgetMax, budgetPerS }, this.base({ admin }));
  }
  /** `newAdmin`, `oracle`, `resolver`: the keys from now on. */
  setKeys({ admin, newAdmin, oracle, resolver }) {
    return this.build("setKeys", { admin: newAdmin, oracle, resolver }, this.base({ admin }));
  }
  /** `recipient`: any token account, of `recipientOwner`. */
  async adminPayout({ admin, amount, nonce, recipient, recipientOwner }) {
    const n = this.nonceOf(nonce);
    if (this.custody === "bulkhead" && !recipientOwner) throw new Error("adminPayout needs the recipient's owner: its backing ledger is part of the release");
    return this.build("adminPayout", { amount, nonce: n }, this.base({ admin, ...(await this.payoutTail(admin, recipient, recipientOwner, n)) }));
  }
  async poolDeposit({ house, amount, source }) {
    return this.build("poolDeposit", { amount }, this.base({ house, ...(await this.depositTail(house, source)) }));
  }
  /** `recipient`: a token account the house owns. */
  async poolWithdraw({ house, amount, nonce, recipient }) {
    const n = this.nonceOf(nonce);
    return this.build("poolWithdraw", { amount, nonce: n }, this.base({ house, ...(await this.payoutTail(house, recipient, house, n)) }));
  }
  async markets(ids) {
    return Promise.all(ids.map((id) => this.market(id)));
  }
}

function tailFor(name, custody) {
  if (name === "init") return TAILS.init[custody];
  if (name === "deposit" || name === "poolDeposit") return TAILS.deposit[custody];
  if (name === "withdraw" || name === "adminPayout" || name === "poolWithdraw") return TAILS.payout[custody];
  return [];
}

/**
 * A guardian price-watch entry (cloud/guardian, `priceWatch`) for perpetual
 * market `marketId`: its account, owned by Quay, read as a perp market, its
 * price in USDC base units (exponent -6) and its time from the layout above,
 * against `reference`, a Pyth price feed account and its feed id
 * (`{ account, feedId }`).
 */
export async function priceWatchEntry({ program, marketId, reference, maxDeviation, maxAgeS, confirmations = 2, name = `market ${marketId}` }) {
  const [account] = await findPda([SEEDS.market, u16le(Number(int(marketId, "u16", "market id")))], program);
  const m = LAYOUTS.market;
  const hex = (bytes) => Array.from(bytes, (x) => x.toString(16).padStart(2, "0")).join("");
  return {
    name,
    account: b58encode(account),
    owner: b58encode(key(program)),
    length: accountSize(m),
    expect: [{ offset: 0, hex: hex(new TextEncoder().encode(m.disc)) }, { offset: offsetOf(m, "kind"), hex: "00" }],
    price: { offset: offsetOf(m, "price"), type: "u64", exponent: -6 },
    timestamp: { offset: offsetOf(m, "priceAt"), type: "i64" },
    reference: { account: reference.account, feedId: reference.feedId },
    maxDeviation,
    maxAgeS,
    confirmations,
  };
}

// --- the venue's arithmetic (programs/quay/src/math.rs) ----------------------
// Every function takes and returns BigInt and gives null where math.rs gives
// None (an overflow: the program fails with QuayError::Overflow). An input
// outside its Rust type is refused (RangeError), never wrapped.

/** One unit of the underlying, and one USDC, in their own base units. */
export const ONE = 1_000_000n;

const divCeil = (a, b) => (a + b - 1n) / b; // a >= 0, b > 0
const divEuclid = (a, b) => (a % b < 0n ? a / b - 1n : a / b); // b > 0: floor

/** `|size| * price / ONE`, rounded up: what the position controls. */
export function notional(size, price) {
  const s = int(size, "i64", "size");
  const p = int(price, "u64", "price");
  const n = (s < 0n ? -s : s) * p; // below 2^127: never over u128
  const r = divCeil(n, ONE);
  return r > U64_MAX ? null : r;
}

/** Profit (below zero, loss) of closing `closed` of a `long` (or short)
 * position entered at `entry`, at `price`; rounded down, against the trader. */
export function pnl(long, closed, entry, price) {
  const c = int(closed, "u64", "closed");
  const diff = int(price, "u64", "price") - int(entry, "u64", "entry");
  const raw = c * (long ? diff : -diff);
  if (raw < I128_MIN || raw > I128_MAX) return null;
  const q = divEuclid(raw, ONE);
  return q < I64_MIN || q > I64_MAX ? null : q;
}

/** Collateral a position needs when opened or enlarged: a perp's notional
 * over its leverage (0 read as 1), an event position's whole risk. */
export function initialMargin(kind, size, price, maxLeverage) {
  const lev = int(maxLeverage, "u16", "maxLeverage");
  if (kind === KIND.perp) {
    const n = notional(size, price);
    return n === null ? null : divCeil(n, lev > 1n ? lev : 1n);
  }
  if (kind === KIND.event) {
    const s = int(size, "i64", "size");
    const p = int(price, "u64", "price");
    if (s >= 0n) return notional(s, p);
    return p > ONE ? null : notional(s, ONE - p);
  }
  throw new RangeError(`kind ${kind} is neither perp (0) nor event (1)`);
}

/** Below this much equity a position may be liquidated: half the initial
 * margin, rounded up, for a perp; an event position never is. */
export function maintenanceMargin(kind, size, price, maxLeverage) {
  if (kind === KIND.event) {
    int(size, "i64", "size");
    int(price, "u64", "price");
    int(maxLeverage, "u16", "maxLeverage");
    return 0n;
  }
  const m = initialMargin(kind, size, price, maxLeverage);
  return m === null ? null : divCeil(m, 2n);
}

/** The entry after `add` more at `price` on `held` at `entry`: the
 * size-weighted average, up for a long, down for a short. */
export function blendedEntry(long, held, entry, add, price) {
  const h = int(held, "u64", "held");
  const a = int(add, "u64", "add");
  const total = h + a;
  if (total === 0n) return null;
  const cost = h * int(entry, "u64", "entry") + a * int(price, "u64", "price");
  if (cost > U128_MAX) return null;
  const avg = long ? divCeil(cost, total) : cost / total;
  return avg > U64_MAX ? null : avg;
}

/** A refilling budget: `remaining` plus `perSecond` a second since
 * `updatedS`, at most `max`; a clock that stepped back adds nothing. */
export function refill(remaining, max, perSecond, updatedS, nowS) {
  let dt = int(nowS, "i64", "nowS") - int(updatedS, "i64", "updatedS");
  if (dt > I64_MAX) dt = I64_MAX; // i64 saturating_sub
  if (dt < 0n) dt = 0n;
  let add = dt * int(perSecond, "u64", "perSecond");
  if (add > U128_MAX) add = U128_MAX;
  let sum = int(remaining, "u64", "remaining") + add;
  if (sum > U128_MAX) sum = U128_MAX;
  const m = int(max, "u64", "max");
  return sum < m ? sum : m;
}

/** What a payout may take from the venue's budget at `nowS` (`venue`
 * decoded). A maximum of u64::MAX is no budget: the program counts nothing. */
export function budgetLeft(venue, nowS) {
  if (BigInt(venue.budgetMax) === U64_MAX) return U64_MAX;
  return refill(venue.budgetLeft, venue.budgetMax, venue.budgetPerS, venue.budgetAt, nowS);
}

/**
 * The trader's margin at their markets' last prices, whatever their age, as
 * `withdraw` judges free collateral. `liquidatable` is the margin test alone:
 * `liquidate` also needs every one of those prices fresh, and `trade` its
 * own market's, which the program checks against the clock:
 *   equity      = collateral + the unrealized pnl of every open position
 *   required    = the sum of their initial margins
 *   maintenance = the sum of their maintenance margins (liquidatable below)
 *   free        = min(collateral, equity - required), or 0 when equity < required:
 *                 unrealized profit supports margin but cannot be withdrawn.
 * `positions`: `[{ kind, size, entry, price, maxLeverage }]`, size 0 skipped.
 * Null where math.rs overflows.
 */
export function freeCollateral(collateral, positions) {
  const c = int(collateral, "u64", "collateral");
  let equity = c;
  let required = 0n;
  let maintenance = 0n;
  for (const p of positions) {
    const size = int(p.size, "i64", "size");
    if (size === 0n) continue;
    const r = pnl(size > 0n, size < 0n ? -size : size, p.entry, p.price);
    const im = initialMargin(p.kind, size, p.price, p.maxLeverage);
    const mm = maintenanceMargin(p.kind, size, p.price, p.maxLeverage);
    if (r === null || im === null || mm === null) return null;
    equity += r;
    required += im;
    maintenance += mm;
  }
  const free = equity < required ? 0n : equity - required < c ? equity - required : c;
  return { equity, required, maintenance, free, liquidatable: equity < maintenance };
}

/** `freeCollateral` of a decoded trader, with its markets decoded by id
 * (`Map` or object). A position whose market is missing is an error. */
export function traderMargin(trader, markets) {
  const get = (id) => (markets instanceof Map ? markets.get(id) : markets[id]);
  const positions = trader.positions.filter((p) => p.size !== 0n).map((p) => {
    const m = get(p.market);
    if (!m) throw new Error(`no market ${p.market} for an open position`);
    return { kind: m.kind, size: p.size, entry: p.entry, price: m.price, maxLeverage: m.maxLeverage };
  });
  return freeCollateral(trader.collateral, positions);
}
