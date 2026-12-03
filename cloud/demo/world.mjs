// The demo's world: two Quay venues on one cluster, the plain one and the
// Bulkhead one, the keys the demo holds, and the few things every part of the
// demo does with them (read a venue, send a transaction and decode what it
// did, fund an account). The playbooks, the bots, the service and the
// end-to-end run all go through this file, so they see the venues the same
// way.
//
// The demo holds keys no real venue would put on one host: the venue's admin,
// oracle and resolver, a mint authority for a test token, and two guardian
// keys. It is for devnet and local validators only (server.mjs refuses
// mainnet). Keys are read from the file paths the config names and are never
// logged.

import { Rpc, key, findPda, concat, u8, u32le, u64le, b58encode, IDS, SYSVAR_OWNER, TOKEN_PROGRAM_IDS, decodeProtocol, decodeVault } from "../lib/solana.mjs";
import { Keypair, send } from "../lib/signer.mjs";
import { attestLocal } from "../lib/limits.mjs";
import { QuayClient, decodeVenue, decodeMarket, decodeTrader, decodeOutcome, budgetLeft, KIND, STATUS } from "../lib/quay.mjs";
import { errorName as programErrorName } from "../deploy/errors.mjs";

/** The two venues, and how a person is told which one they are looking at. */
export const VENUES = ["plain", "bulkhead"];
export const LABELS = { plain: "the plain venue", bulkhead: "the Bulkhead venue" };
export const U64_MAX = (1n << 64n) - 1n;
export const ATA_PROGRAM = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";

/** SPL Token's own error codes a payout can meet (spl-token `TokenError`). */
const TOKEN_ERRORS = { 0: "NotRentExempt", 1: "InsufficientFunds", 2: "InvalidMint", 3: "MintMismatch", 4: "OwnerMismatch", 17: "AccountFrozen" };

/**
 * A failed transaction's error, named: `{ code, name, program }` for a
 * custom error (Quay 9000+, the Vault 8000+, the token program below 100),
 * else `{ name }` from the runtime's own words.
 */
export function describeError(err) {
  if (!err) return null;
  const ie = err.InstructionError;
  const inner = Array.isArray(ie) ? ie[1] : null;
  const code = inner?.Custom;
  if (code !== undefined) {
    if (code >= 9000 && code < 10000) return { code, name: programErrorName(err), program: "Quay", instruction: ie[0] };
    if (code >= 7000 && code < 9000) return { code, name: programErrorName(err), program: code >= 8000 ? "Vault" : "Floor", instruction: ie[0] };
    if (code < 100) return { code, name: TOKEN_ERRORS[code] ?? `Custom(${code})`, program: "Token", instruction: ie[0] };
    return { code, name: `Custom(${code})`, instruction: ie[0] };
  }
  if (typeof inner === "string") return { name: inner, instruction: ie[0] };
  return { name: typeof err === "string" ? err : JSON.stringify(err) };
}

/**
 * A base-unit amount written out exactly, in BigInt: thousands grouped with
 * commas, the fraction kept to the last non-zero digit (10,043.673437, 1.7,
 * 20,000). No float anywhere: the site shows the same figures, to the unit.
 */
export function exactUnits(raw, decimals = 6) {
  const v = BigInt(raw);
  const neg = v < 0n;
  const a = neg ? -v : v;
  const unit = 10n ** BigInt(decimals);
  const whole = (a / unit).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const frac = decimals > 0 ? (a % unit).toString().padStart(decimals, "0").replace(/0+$/, "") : "";
  return `${neg ? "-" : ""}${whole}${frac ? `.${frac}` : ""}`;
}

/** JSON with BigInt as decimal strings: amounts are u64 and lose digits as numbers. */
export const jsonText = (v) => JSON.stringify(v, (_, x) => (typeof x === "bigint" ? x.toString() : x));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** A random u64 a payer has not used: names the Vault ticket if part of a payout queues. */
export function freshNonce() {
  return new DataView(crypto.getRandomValues(new Uint8Array(8)).buffer).getBigUint64(0, true);
}

/** A token account's amount (SPL layout: bytes 64..72), or 0n when it does not exist. */
export function tokenAmount(account) {
  if (!account) return 0n;
  return new DataView(account.bytes.buffer, account.bytes.byteOffset, account.bytes.byteLength).getBigUint64(64, true);
}

/**
 * The world from a demo config (server.mjs `checkConfig` describes it):
 * the RPC, the mint, both venues and the keys. `keys` are paths.
 */
export async function openWorld(cfg, { rpc = null } = {}) {
  const w = new World(cfg, rpc ?? new Rpc(cfg.rpc));
  await w.init();
  return w;
}

export class World {
  constructor(cfg, rpc) {
    this.cfg = cfg;
    this.rpc = rpc;
    this.mint = cfg.mint;
    this.tokenProgram = cfg.tokenProgram ?? b58encode(IDS.token);
    this.vaultProgram = cfg.vaultProgram;
    const load = (p) => Keypair.load(p);
    const k = cfg.keys;
    this.keys = {
      payer: load(k.payer),
      admin: load(k.admin),
      oracle: load(k.oracle),
      resolver: load(k.resolver),
      house: load(k.house),
      mintAuthority: load(k.mintAuthority),
      guardians: (k.guardians ?? []).map(load),
    };
    /** Keys the demo made for its thieves, by address: the janitor sweeps them. */
    this.thieves = new Map();
  }
  async init() {
    const mintAccount = await this.rpc.account(this.mint, "confirmed", { owner: TOKEN_PROGRAM_IDS });
    if (!mintAccount) throw new Error(`no mint at ${this.mint}: check the config and the cluster`);
    this.decimals = mintAccount.bytes[44];
    this.venues = {};
    for (const name of VENUES) {
      const v = this.cfg.venues[name];
      const client = await new QuayClient(v.program, { custody: name, mint: this.mint, vaultProgram: name === "bulkhead" ? this.vaultProgram : null, tokenProgram: this.tokenProgram }).init();
      this.venues[name] = new Venue(this, name, client, v);
    }
    this.vc = this.venues.bulkhead.client.vc;
    this.houseTokens = this.cfg.houseTokens ?? b58encode(await this.ata(this.keys.house.publicKey));
    return this;
  }

  /** The cluster's clock (the Clock sysvar), in unix seconds. */
  async clockS() {
    const c = await this.rpc.account(IDS.clock, "confirmed", { owner: SYSVAR_OWNER });
    return Number(new DataView(c.bytes.buffer, c.bytes.byteOffset).getBigInt64(32, true));
  }
  async tokenBalance(account) {
    return tokenAmount(await this.rpc.account(account, "confirmed", { owner: TOKEN_PROGRAM_IDS }));
  }
  async lamports(owner) {
    return BigInt((await this.rpc.call("getBalance", [b58encode(key(owner)), { commitment: "confirmed" }])).value);
  }
  /** The associated token account of `owner` for the demo's mint. */
  async ata(owner) {
    return (await findPda([key(owner), key(this.tokenProgram), key(this.mint)], ATA_PROGRAM))[0];
  }

  // --- instructions the demo needs besides Quay's and the Vault's ---------
  createAtaIx(payer, owner, ata) {
    return {
      programId: key(ATA_PROGRAM),
      data: u8(1), // CreateIdempotent: a second faucet visit is not an error
      accounts: [
        { pubkey: key(payer), signer: true, writable: true }, { pubkey: key(ata), writable: true }, { pubkey: key(owner) },
        { pubkey: key(this.mint) }, { pubkey: IDS.system }, { pubkey: key(this.tokenProgram) },
      ],
    };
  }
  mintToIx(to, amount) {
    return {
      programId: key(this.tokenProgram),
      data: concat(u8(7), u64le(amount)), // MintTo
      accounts: [{ pubkey: key(this.mint), writable: true }, { pubkey: key(to), writable: true }, { pubkey: this.keys.mintAuthority.publicKey, signer: true }],
    };
  }
  transferIx(from, to, owner, amount) {
    return {
      programId: key(this.tokenProgram),
      data: concat(u8(12), u64le(amount), u8(this.decimals)), // TransferChecked
      accounts: [{ pubkey: key(from), writable: true }, { pubkey: key(this.mint) }, { pubkey: key(to), writable: true }, { pubkey: key(owner), signer: true }],
    };
  }
  solTransferIx(from, to, lamports) {
    // System program Transfer (2): a u32 tag, then the lamports.
    return { programId: IDS.system, data: concat(u32le(2), u64le(lamports)), accounts: [{ pubkey: key(from), signer: true, writable: true }, { pubkey: key(to), writable: true }] };
  }

  /**
   * Sends and decodes: `{ signature, slot, blockTime, landedMs, outcome,
   * error, logs }`. Sent without a preflight, so a refusal lands on chain
   * with a signature a person can look up; `error` names it. Any other
   * failure (no blockhash, an endpoint down) is thrown.
   */
  async transact(payer, ixs, extraSigners = [], { venueProgram = null } = {}) {
    const started = Date.now();
    let signature;
    let err = null;
    try {
      signature = await send(this.rpc, payer, ixs, extraSigners, { skipPreflight: true });
    } catch (e) {
      if (!e.onChainErr) throw e;
      signature = e.signature;
      err = e.onChainErr;
    }
    const landedMs = Date.now();
    const tx = await this.transaction(signature);
    const out = { signature, slot: tx?.slot ?? null, blockTime: tx?.blockTime ?? null, landedMs, ms: landedMs - started, error: describeError(err ?? tx?.meta?.err ?? null) };
    const rd = tx?.meta?.returnData;
    if (!out.error && rd && (!venueProgram || rd.programId === venueProgram)) {
      try {
        out.outcome = decodeOutcome(Uint8Array.from(atob(rd.data[0]), (c) => c.charCodeAt(0)));
      } catch {
        // Not a payout's return data (a deposit's, say): no outcome.
      }
    }
    out.logs = tx?.meta?.logMessages ?? null;
    return out;
  }
  /** A landed transaction, waiting briefly for the node to serve it. */
  async transaction(signature) {
    for (let i = 0; i < 20; i++) {
      const tx = await this.rpc.call("getTransaction", [signature, { commitment: "confirmed", maxSupportedTransactionVersion: 0, encoding: "json" }]).catch(() => null);
      if (tx) return tx;
      await sleep(250);
    }
    return null;
  }

  /**
   * SOL and test tokens to `owner`, creating its token account: the
   * faucet, and how a thief or an honest trader of the end-to-end run is
   * set up. Returns the landed transaction and the token account.
   */
  async fund(owner, { usdc = 0n, lamports = 0n } = {}) {
    const ata = await this.ata(owner);
    const payer = this.keys.payer;
    const ixs = [];
    if (BigInt(lamports) > 0n) ixs.push(this.solTransferIx(payer.publicKey, owner, lamports));
    ixs.push(this.createAtaIx(payer.publicKey, owner, ata));
    if (BigInt(usdc) > 0n) ixs.push(this.mintToIx(ata, BigInt(usdc)));
    const r = await this.transact(payer, ixs, [this.keys.mintAuthority]);
    if (r.error) throw new Error(`funding ${b58encode(key(owner))} failed: ${r.error.name}`);
    return { ...r, tokens: b58encode(ata) };
  }

  /**
   * A fresh key holding `usdc` and enough SOL for its fees and ticket rent,
   * remembered for the janitor of `venue` (and only that venue's: a theft
   * may be running on the other one).
   */
  async newThief(usdc, venue) {
    const k = Keypair.generate();
    const r = await this.fund(k.publicKey, { usdc, lamports: this.cfg.thiefLamports ?? 200_000_000n });
    this.thieves.set(k.address, { key: k, tokens: r.tokens, venue });
    return { key: k, tokens: r.tokens, funded: r };
  }
}

/** One venue as the playbooks see it: its client, its keys and its custody. */
export class Venue {
  constructor(world, name, client, cfg) {
    this.world = world;
    this.name = name;
    this.label = LABELS[name];
    this.client = client;
    this.cfg = cfg;
    this.program = b58encode(client.program);
  }
  get rpc() {
    return this.world.rpc;
  }
  get keys() {
    return this.world.keys;
  }
  /** Where this venue's tokens sit: the plain vault, or the Vault's token account. */
  get custodyAccount() {
    return b58encode(this.name === "plain" ? this.client.plainVault : this.client.vaultTokens);
  }
  async venue() {
    return decodeVenue((await this.rpc.account(this.client.venue, "confirmed", { owner: this.program })).bytes);
  }
  async market(id) {
    const a = await this.rpc.account(await this.client.market(id), "confirmed", { owner: this.program });
    return a ? decodeMarket(a.bytes) : null;
  }
  async trader(owner) {
    const a = await this.rpc.account(await this.client.trader(owner), "confirmed", { owner: this.program });
    return a ? decodeTrader(a.bytes) : null;
  }
  async custody() {
    return this.world.tokenBalance(this.custodyAccount);
  }
  /** Every market, by id, decoded (`getMultipleAccounts`, one round trip). */
  async markets(count = null) {
    const n = count ?? (await this.venue()).marketCount;
    const addresses = await Promise.all(Array.from({ length: n }, (_, i) => this.client.market(i)));
    const out = new Map();
    for (let i = 0; i < addresses.length; i += 100) {
      const page = addresses.slice(i, i + 100).map((a) => b58encode(a));
      const r = await this.rpc.call("getMultipleAccounts", [page, { encoding: "base64", commitment: "confirmed" }]);
      r.value.forEach((v, j) => {
        if (v && v.owner === this.program) out.set(i + j, decodeMarket(Uint8Array.from(atob(v.data[0]), (c) => c.charCodeAt(0))));
      });
    }
    return out;
  }
  /** The newest open market of `kind` ("perp" or "event"): a resolved event market is replaced by a new one. */
  async openMarket(kind, markets = null) {
    const all = markets ?? (await this.markets());
    let found = null;
    for (const [id, m] of all) if (m.kind === KIND[kind] && m.status === STATUS.open) found = id;
    return found;
  }
  /** The Vault's protocol and vault for the Bulkhead venue, with `attest`'s figures computed locally at `nowS`. */
  async vaultState(nowS) {
    const vc = this.client.vc;
    const [p, v, t] = await Promise.all([
      this.rpc.account(vc.protocol, "confirmed", { owner: this.world.vaultProgram }),
      this.rpc.account(this.client.vault, "confirmed", { owner: this.world.vaultProgram }),
      this.rpc.account(this.client.vaultTokens, "confirmed", { owner: TOKEN_PROGRAM_IDS }),
    ]);
    const protocol = decodeProtocol(p.bytes);
    const vault = decodeVault(v.bytes);
    const balance = tokenAmount(t);
    return { protocol, vault, balance, attest: attestLocal(vault, protocol, balance, nowS) };
  }
  /** Whether the Bulkhead venue's protocol is frozen now (the plain venue never is). */
  async frozen() {
    if (this.name !== "bulkhead") return { frozen: false, until: 0 };
    const [p, nowS] = await Promise.all([this.rpc.account(this.client.vc.protocol, "confirmed", { owner: this.world.vaultProgram }), this.world.clockS()]);
    const until = decodeProtocol(p.bytes).frozenUntil;
    return { frozen: until > nowS, until, nowS };
  }
  /**
   * What a payout of `own` of the recipient's own deposit and the rest
   * unbacked could take at once right now, as anyone can read it: on the
   * plain venue the budget left (and the vault's balance); on the Bulkhead
   * venue `own` plus the burst the Vault's limiter has left.
   */
  async payableNow(own = 0n) {
    const nowS = await this.world.clockS();
    const v = await this.venue();
    const custody = await this.custody();
    if (this.name === "plain") {
      const left = budgetLeft(v, nowS);
      return left < custody ? left : custody;
    }
    const s = await this.vaultState(nowS);
    return BigInt(own) + s.attest.availableNow;
  }
  /** A short picture of the venue for a step: what custody holds, the pool, the books. */
  async balances(extra = {}) {
    const [v, custody] = await Promise.all([this.venue(), this.custody()]);
    const out = { custody, pool: v.pool, collateralTotal: v.collateralTotal };
    for (const [name, account] of Object.entries(extra)) out[name] = await this.world.tokenBalance(account);
    return out;
  }
  /** `World.transact` with this venue's program as the expected source of a payout's outcome. */
  transact(payer, ixs, extraSigners = []) {
    return this.world.transact(payer, ixs, extraSigners, { venueProgram: this.program });
  }
}
