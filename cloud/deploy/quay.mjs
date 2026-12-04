#!/usr/bin/env node
// Takes Quay to a cluster where `market.mjs setup` has already made its
// market under Quay's program id with a placeholder at that id (Harbor's
// binary, which registered the protocol and took the whale's deposit while
// the seal's 72 hours run). Rehearsed on a local validator by
// scripts/quay-dryrun.sh before it runs on devnet.
//
//   node cloud/deploy/quay.mjs <command> <rpc> <market-dir> <deployer.json> <quay.so> [--after-seal]
//
// plan, configs and check send nothing and take the deployer's address in
// place of its keypair file.
//
//   plan       reads everything and says what each step below would do; sends nothing
//   upgrade    checks the Quay binary (sBPF v3, built for this market's Vault,
//              Quay's own, within the allocated programdata) and the seal's
//              clock, prints the exact `solana program deploy` command that
//              replaces the placeholder in place, and once that has run,
//              checks the program's bytes equal the file's
//   init       the Bulkhead venue: custody in the Vault, no venue budget, the
//              whale as the house, its pool the whale's backing in the Vault;
//              new demo admin, oracle and resolver keys (and a demo payer for
//              the service), funded
//   markets    a SOL perpetual (20x) and a yes/no market on each venue
//   twin       the same binary at a second program id, in plain custody, a
//              budget of 2% of the pool refilled over an hour, its pool minted
//              to the house and deposited
//   configs    the demo service's and the guardian's configs (private: they
//              hold the RPC endpoint). QUAY_PRIMARY_RPC is the endpoint both
//              use; QUAY_BACKUP_RPCS adds backups for the guardian after the
//              cluster's public RPC; QUAY_SITE_ORIGIN is the site's address
//   check      read-only: everything as set up, and each forbidden action
//              simulated and refused with its exact error
//
// Every step is resumable, in the manner of market.mjs: keys are saved before
// they are used, each landed step is recorded in quay-progress.json, a step
// whose effect is already on chain is skipped, and nothing a previous run
// recorded is trusted until the chain confirms it. The deployer is the
// programs' upgrade authority and pays for everything; its secret key is
// read to sign and never written or printed. Guardian heartbeats stay with
// `market.mjs heartbeat <rpc> <market-dir> <payer.json>`.
//
// Why the upgrade must come before the seal executes: the placeholder is
// Harbor, whose WITHDRAW pays any user who asks and whose ADMIN_PAYOUT pays
// anyone. Before the seal the Vault refuses every release; from the moment
// the seal executes, until Quay replaces Harbor, the program at that id lets
// anyone withdraw from the vault, bounded only by the Vault's limits.
// Zero dependencies: this repository's cloud/lib and Node's standard library.

import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync } from "node:fs";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Rpc, key, findPda, concat, u32le, u64le, IDS, b58encode, decodeProtocol, decodeVault, GENESIS, Reader, SYSVAR_OWNER } from "../lib/solana.mjs";
import { Keypair, send } from "../lib/signer.mjs";
import { VaultClient } from "../lib/bulkhead.mjs";
import { QuayClient, decodeVenue, decodeMarket, priceWatchEntry, KIND } from "../lib/quay.mjs";
import { harborIx } from "./market.mjs";
import { deployProgram } from "./loader.mjs";

// --- the venue as this script sets it up -----------------------------------------

export const U64_MAX = (1n << 64n) - 1n;
export const USDC = 1_000_000n;
/** Programdata begins with the loader's 45-byte header; the code follows. */
export const PROGRAMDATA_HEADER = 45;
/** The markets of each venue, in id order. A perpetual's price is posted every few
 * seconds by the keeper and judged by the guardian's price watch within its own
 * 120 s: 60 s leaves a minute of keeper outage before trading stops. */
export const MARKETS = [
  { id: 0, kind: KIND.perp, maxLeverage: 20, maxAgeS: 60, name: "SOL/USD perpetual, 20x" },
  { id: 1, kind: KIND.event, maxLeverage: 0, maxAgeS: 60, name: "a yes/no market" },
];
/** SOL each demo key is funded with, and below which it is funded again. */
export const FUNDING = { admin: 200_000_000n, oracle: 2_000_000_000n, resolver: 100_000_000n, payer: 2_000_000_000n };
/** The demo keys' files: the names say they are demo keys. */
export const DEMO_KEYS = { admin: "quay-demo-admin", oracle: "quay-demo-oracle", resolver: "quay-demo-resolver", payer: "quay-demo-payer" };
export const TWIN_KEY = "quay-twin-program";
export const PYTH_SOL_USD = { account: "7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE", feedId: "ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d" };
export const PUBLIC_DEVNET_RPC = "https://api.devnet.solana.com";

/** The plain twin's budget: 2% of its pool, refilled over an hour. */
export function twinBudget(pool) {
  const max = (BigInt(pool) * 200n) / 10_000n;
  return { budgetMax: max, budgetPerS: max / 3_600n };
}

// --- the checks a binary must pass -------------------------------------------------

/** e_machine and e_flags of an ELF64 file, or null for anything that is not one. */
export function elfHeader(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 64) return null;
  if (bytes[0] !== 0x7f || bytes[1] !== 0x45 || bytes[2] !== 0x4c || bytes[3] !== 0x46 || bytes[4] !== 2) return null;
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return { machine: v.getUint16(18, true), flags: v.getUint32(48, true) };
}

/** How many times `needle` occurs in `hay`. */
function occurrences(hay, needle) {
  let n = 0;
  outer: for (let i = 0; i + needle.length <= hay.length; i++) {
    for (let j = 0; j < needle.length; j++) if (hay[i + j] !== needle[j]) continue outer;
    n++;
  }
  return n;
}

/**
 * Why `bytes` must not replace the placeholder, as a list (empty: it may).
 * It must be sBPF v3 (e_machine 0xF7, e_flags 3: the only binaries a cluster
 * with SIMD-0500 deploys), Quay's (its event name and a seed of its own are
 * in it), built
 * for `vaultId` (build.rs bakes the 32 bytes of the Vault id into the binary
 * once; a binary built for another Vault signs for that one and the Vault
 * here would never answer it), and no larger than the programdata already
 * allocated (`capacity` bytes of code: the placeholder's account is not grown).
 */
export function binaryProblems(bytes, { vaultId, capacity }) {
  const out = [];
  const elf = elfHeader(bytes);
  if (!elf) return ["not an ELF64 file"];
  if (elf.machine !== 0xf7 || elf.flags !== 3) out.push(`not sBPF v3 (e_machine ${elf.machine}, e_flags ${elf.flags}; SIMD-0500 deploys only e_machine 247 with e_flags 3)`);
  // Quay's event name and its plain vault's seed are in Quay's binary and in
  // no other here (its discriminators are compiled into instructions).
  const quayMarks = ["quay:paid", "plain-vault"].filter((m) => occurrences(bytes, new TextEncoder().encode(m)) === 0);
  if (quayMarks.length) out.push(`not Quay: ${quayMarks.join(" and ")} not in it`);
  const id = occurrences(bytes, key(vaultId));
  if (id !== 1) out.push(id === 0 ? `not built for the Vault ${vaultId}: its id is not baked into the binary (scripts/build-quay.sh ${vaultId} <dir>)` : `the Vault id ${vaultId} occurs ${id} times, not once: not a binary build.rs made`);
  if (capacity != null && bytes.length > capacity) out.push(`${bytes.length.toLocaleString("en-US")} bytes, more than the ${capacity.toLocaleString("en-US")} bytes of programdata allocated`);
  return out;
}

/**
 * Why the upgrade must not run now, or null. Until it lands, the program at
 * Quay's id is the placeholder, Harbor, which pays any user who asks once
 * the seal has executed; the Vault refuses every release only before that.
 */
export function sealGate({ nowS, sealed, sealExecutableS }, afterSeal = false) {
  if (afterSeal) return null;
  if (sealed) return "the seal has executed: the placeholder at Quay's id is live and lets any user withdraw; replace it at once, deliberately: run again with --after-seal";
  if (sealExecutableS > 0 && nowS >= sealExecutableS) return `the seal is executable since ${utc(sealExecutableS)}: anyone may execute it, and from then until this upgrade lands the placeholder lets any user withdraw; if that is understood, run again with --after-seal`;
  return null;
}

/**
 * Why the whale's backing cannot seed the pool, or null. The venue's books
 * must start equal to what the vault holds: the pool is the whale's deposit,
 * the vault's whole balance, nothing queued, nothing cancelled.
 */
export function poolSeedProblem({ backing, balance, queued = 0n, cancelled = 0n, pendingTickets = 0 }) {
  const diffs = [];
  if (backing === null) diffs.push("the whale has no backing in the Vault");
  else if (backing !== balance) diffs.push(`the whale's backing is ${backing} but the vault holds ${balance}`);
  if (queued !== 0n || pendingTickets !== 0) diffs.push(`${pendingTickets} ticket(s) queue ${queued}`);
  if (cancelled !== 0n) diffs.push(`the vault holds ${cancelled} cancelled, off any books`);
  return diffs.length ? diffs.join("; ") : null;
}

/** A Vault `Backing` account (programs/vault/src/state.rs): its owner and each (mint, amount). */
export function decodeBacking(d) {
  if (!(d instanceof Uint8Array) || d.length !== 464 || new TextDecoder().decode(d.slice(0, 8)) !== "BHBACKG1") throw new Error("not a Bulkhead backing account");
  const r = new Reader(d, 8);
  const protocol = b58encode(r.key());
  const owner = b58encode(r.key());
  r.u8();
  const positions = [];
  for (let i = 0; i < 8; i++) {
    const mint = b58encode(r.key());
    const amount = r.i128();
    if (amount !== 0n) positions.push({ mint, amount });
  }
  return { protocol, owner, positions };
}

/** A loader-v3 programdata account: its upgrade authority and its code area. */
export function decodeProgramdata(d) {
  if (!(d instanceof Uint8Array) || d.length < PROGRAMDATA_HEADER || new DataView(d.buffer, d.byteOffset).getUint32(0, true) !== 3) return null;
  return { authority: d[12] === 1 ? b58encode(d.slice(13, 45)) : null, code: d.subarray(PROGRAMDATA_HEADER) };
}

/** Whether `code` (a programdata's code area) is `file` followed only by zeros. */
export function codeIs(code, file) {
  if (!code || code.length < file.length) return false;
  for (let i = 0; i < file.length; i++) if (code[i] !== file[i]) return false;
  for (let i = file.length; i < code.length; i++) if (code[i] !== 0) return false;
  return true;
}

/**
 * An RPC URL as it may be printed. A provider's URL carries its API key in
 * the path or the query, and what this prints ends up in logs: such a URL
 * is shown as "$RPC" (set it in the shell), a bare origin as itself.
 */
export function shownUrl(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return '"$RPC"';
  }
  return u.pathname.length > 1 || u.search || u.username || u.password ? '"$RPC"' : url;
}

/**
 * The public key in a keypair file (its last 32 bytes), as `solana-keygen
 * pubkey` reads it: the read-only commands never load a secret key.
 */
export function publicKeyOf(path) {
  const bytes = JSON.parse(readFileSync(path, "utf8"));
  if (!Array.isArray(bytes) || bytes.length !== 64) throw new Error(`${path}: not a keypair file`);
  return b58encode(Uint8Array.from(bytes.slice(32)));
}

const utc = (s) => new Date(s * 1000).toISOString().replace(".000Z", "Z");
const sha256 = (b) => createHash("sha256").update(b).digest("hex");
const usdc = (raw) => {
  const v = BigInt(raw);
  const whole = (v / USDC).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const frac = (v % USDC).toString().padStart(6, "0").replace(/0+$/, "");
  return `${whole}${frac ? `.${frac}` : ""} USDC`;
};
const sol = (lamports) => `${(Number(lamports) / 1e9).toFixed(3)} SOL`;

// --- the configs ----------------------------------------------------------------------

/**
 * The demo service's config (cloud/demo/server.mjs) and the guardian's
 * (cloud/guardian/main.mjs) for this market. Both read their key files
 * relative to the directory they are started in, so every path here is
 * absolute (`dir` is made absolute first). `rpc` is the primary endpoint,
 * `backup` the public one (null: none).
 */
export function buildConfigs({ dir, cluster, rpc, backup = null, moreBackups = [], world, quay, twin, pool, siteOrigin = null }) {
  const abs = resolve(dir);
  const k = (name) => `${abs}/keys/${name}.json`;
  const budget = twinBudget(pool);
  const demo = {
    cluster,
    rpc,
    listen: { host: "127.0.0.1", port: 8787 },
    siteOrigins: siteOrigin ? [siteOrigin] : [],
    // Behind the site's host, which forwards /api/* here: one address for
    // everyone without it (cloud/demo/server.mjs, trustProxy).
    trustProxy: Boolean(siteOrigin),
    vaultProgram: world.vaultProgram,
    mint: world.mint,
    tokenProgram: world.tokenProgram,
    houseTokens: world.whaleTokens,
    venues: {
      plain: { program: twin, pool: String(pool), budgetMax: String(budget.budgetMax), budgetPerS: String(budget.budgetPerS) },
      bulkhead: { program: quay, pool: String(pool), budgetMax: String(U64_MAX), budgetPerS: "0" },
    },
    keys: {
      payer: k(DEMO_KEYS.payer), admin: k(DEMO_KEYS.admin), oracle: k(DEMO_KEYS.oracle), resolver: k(DEMO_KEYS.resolver),
      house: k("whale"), mintAuthority: k("mint-authority"), guardians: [k("guardian1"), k("guardian2")],
    },
    pyth: PYTH_SOL_USD,
    eventPrice: "100000",
    keeper: { everyS: 5, maxPythAgeS: 120 },
    guardianLog: `${abs}/guardian.log`,
    historyFile: `${abs}/history.json`,
  };
  // The guardian's backups, in order: the cluster's public RPC (it has the
  // protocol's transaction history), then any further endpoint. One listed
  // twice, or the primary again, is listed once.
  const rpcs = [...new Set([backup, ...moreBackups].filter((u) => u && u !== rpc))];
  return { demo, guardianBase: { cluster, rpc, ...(rpcs.length ? { rpcs } : {}), vaultProgram: world.vaultProgram, protocolProgram: quay, mints: [world.mint], guardianKey: k("guardian0"), pollMs: 400, stateFile: `${abs}/guardian.state.json`, policy: {}, priceWatchEveryS: 2 } };
}

/** The guardian config with its price watch (priceWatchEntry derives the market's address). */
export async function guardianConfig(base) {
  const watch = await priceWatchEntry({ program: base.protocolProgram, marketId: 0, reference: PYTH_SOL_USD, maxDeviation: 0.05, maxAgeS: 120, name: "Quay SOL-PERP" });
  return { ...base, priceWatch: [watch] };
}

// --- reading the market ------------------------------------------------------------------

/** Everything the steps decide from, read once. Accounts that do not exist are null. */
export async function survey(rpc, dir, deployerAddress, so) {
  const world = JSON.parse(readFileSync(`${dir}/world.json`, "utf8"));
  const genesis = await rpc.call("getGenesisHash", []);
  // The chain's clock, from the Clock sysvar (a just-confirmed slot's block
  // time is not served by every node).
  const clock = await rpc.account(IDS.clock, "confirmed", { owner: SYSVAR_OWNER });
  const nowS = Number(new DataView(clock.bytes.buffer, clock.bytes.byteOffset).getBigInt64(32, true));
  const quayId = world.harbor; // the id the placeholder holds
  const get = (a) => rpc.account(a);
  const [programdata] = await findPda([key(quayId)], IDS.loaderV3);
  const program = await get(quayId);
  const pd = await get(programdata);
  const pdDecoded = pd ? decodeProgramdata(pd.bytes) : null;
  const protocolAcc = await get(world.protocol);
  const protocol = protocolAcc ? decodeProtocol(protocolAcc.bytes) : null;
  const vaultAcc = await get(world.vault);
  const vault = vaultAcc ? decodeVault(vaultAcc.bytes) : null;
  const balanceAcc = await get(world.vaultTokens);
  const balance = balanceAcc ? new DataView(balanceAcc.bytes.buffer, balanceAcc.bytes.byteOffset).getBigUint64(64, true) : null;
  const whale = publicKeyOf(`${dir}/keys/whale.json`);
  const [backingAddr] = await findPda(["backing", key(world.protocol), key(whale)], world.vaultProgram);
  const backingAcc = await get(backingAddr);
  const backing = backingAcc ? decodeBacking(backingAcc.bytes).positions.find((p) => p.mint === world.mint)?.amount ?? 0n : null;
  const whaleTokensAcc = await get(world.whaleTokens);
  const whaleTokens = whaleTokensAcc ? new DataView(whaleTokensAcc.bytes.buffer, whaleTokensAcc.bytes.byteOffset).getBigUint64(64, true) : null;
  const file = so ? new Uint8Array(readFileSync(so)) : null;
  const venueOf = async (id, custody) => {
    if (!id) return null;
    const c = await new QuayClient(id, { custody, mint: world.mint, vaultProgram: world.vaultProgram }).init();
    const v = await get(c.venue);
    const venue = v && v.owner === id ? decodeVenue(v.bytes) : null;
    const markets = [];
    for (let i = 0; i < (venue?.marketCount ?? 0); i++) {
      const m = await get(await c.market(i));
      markets.push(m ? decodeMarket(m.bytes) : null);
    }
    const plainVault = custody === "plain" ? await get(c.plainVault) : null;
    return { client: c, venue, markets, plainBalance: plainVault ? new DataView(plainVault.bytes.buffer, plainVault.bytes.byteOffset).getBigUint64(64, true) : null };
  };
  const twinPath = `${dir}/keys/${TWIN_KEY}.json`;
  const twinId = existsSync(twinPath) ? publicKeyOf(twinPath) : null;
  let twin = null;
  if (twinId) {
    const [tpd] = await findPda([key(twinId)], IDS.loaderV3);
    const tprog = await get(twinId);
    const tpdAcc = tprog ? await get(tpd) : null;
    const tdec = tpdAcc ? decodeProgramdata(tpdAcc.bytes) : null;
    twin = { id: twinId, deployed: Boolean(tprog && tprog.owner === b58encode(IDS.loaderV3)), authority: tdec?.authority ?? null, codeMatches: Boolean(file && tdec && codeIs(tdec.code, file)), ...(await venueOf(tprog ? twinId : null, "plain")) };
  }
  const demoKeys = {};
  for (const [role, name] of Object.entries(DEMO_KEYS)) {
    const p = `${dir}/keys/${name}.json`;
    if (!existsSync(p)) continue;
    const address = publicKeyOf(p);
    demoKeys[role] = { address, lamports: BigInt((await rpc.call("getBalance", [address, { commitment: "confirmed" }])).value) };
  }
  return {
    dir, genesis, cluster: clusterName(genesis), nowS, world, quayId, deployer: deployerAddress, whale,
    program: { exists: Boolean(program), loader: program?.owner === b58encode(IDS.loaderV3), programdata: b58encode(programdata), authority: pdDecoded?.authority ?? null, capacity: pdDecoded ? pdDecoded.code.length : null, codeMatches: Boolean(file && pdDecoded && codeIs(pdDecoded.code, file)), codeSha: pdDecoded ? sha256(pdDecoded.code.subarray(0, file?.length ?? pdDecoded.code.length)) : null },
    file: file ? { path: so, length: file.length, sha256: sha256(file), problems: binaryProblems(file, { vaultId: world.vaultProgram, capacity: pdDecoded?.code.length ?? null }) } : null,
    protocol, vault, balance, backing, whaleTokens,
    bulkhead: await venueOf(quayId, "bulkhead"),
    twin,
    demoKeys,
    configs: { demo: existsSync(`${dir}/demo.private.json`), guardian: existsSync(`${dir}/guardian.private.json`) },
  };
}

/** devnet, mainnet-beta, testnet, or localnet for anything else. */
export function clusterName(genesis) {
  return Object.entries(GENESIS).find(([, g]) => g === genesis)?.[0] ?? "localnet";
}

// --- the plan ----------------------------------------------------------------------------

/** Whether a decoded market is the wanted one: its kind, its age limit, a perpetual's leverage. */
const marketIs = (got, want) => Boolean(got) && got.kind === want.kind && got.maxAgeS === want.maxAgeS && (want.kind === KIND.event || got.maxLeverage === want.maxLeverage);
const marketsMatch = (markets) => MARKETS.every((m, i) => marketIs(markets?.[i], m));

/**
 * Each step's state from a survey: `{ step, done, found, would, blocked? }`.
 * Pure: `plan` prints it, and every command decides from it whether to act.
 */
export function planSteps(s, { afterSeal = false } = {}) {
  const out = [];
  const add = (step, done, found, would, blocked = null) => out.push({ step, done, found, would, ...(blocked ? { blocked } : {}) });
  const p = s.program;
  const gate = s.protocol ? sealGate({ nowS: s.nowS, sealed: s.protocol.sealed, sealExecutableS: s.protocol.sealExecutableS }, afterSeal) : null;
  const authorityOk = p.authority === s.deployer;
  // upgrade
  if (!p.exists || !p.loader) add("upgrade", false, `no upgradeable program at ${s.quayId}`, "nothing: the market's program is missing", "the program at Quay's id is not there");
  // The binary is judged first: the placeholder's own file "matches" the
  // program and is still not the upgrade.
  else if (s.file?.problems.length) add("upgrade", false, `${s.file.path} (${s.file.length.toLocaleString("en-US")} bytes, sha256 ${s.file.sha256.slice(0, 16)}…)`, "nothing with this file", s.file.problems.join("; "));
  else if (p.codeMatches) add("upgrade", true, `the program runs ${s.file.path} (sha256 ${s.file.sha256.slice(0, 16)}…, ${s.file.length.toLocaleString("en-US")} bytes)`, "nothing");
  else {
    const blocked = !authorityOk ? `the upgrade authority is ${p.authority}, not the deployer ${s.deployer}` : s.file?.problems.length ? s.file.problems.join("; ") : gate;
    add("upgrade", false, `the program runs other code (sha256 of its first ${s.file?.length ?? "?"} bytes ${p.codeSha?.slice(0, 16)}…), ${p.capacity?.toLocaleString("en-US")} bytes allocated, authority ${p.authority}`, `replace it with ${s.file?.path} (${s.file?.length.toLocaleString("en-US")} bytes, sha256 ${s.file?.sha256.slice(0, 16)}…)`, blocked);
  }
  // init
  const b = s.bulkhead?.venue;
  const seedProblem = s.vault ? poolSeedProblem({ backing: s.backing, balance: s.balance, queued: s.vault.queuedAmount, cancelled: s.vault.cancelled, pendingTickets: s.vault.pendingTickets }) : "no vault";
  if (b) add("init", true, `the Bulkhead venue exists: custody ${b.custody === 0 ? "Bulkhead" : "PLAIN"}, house ${b.house}, pool ${usdc(b.pool)}, budget ${b.budgetMax === U64_MAX ? "none" : usdc(b.budgetMax)}`, "nothing");
  else add("init", false, `no venue; the whale's backing ${s.backing === null ? "none" : usdc(s.backing)}, the vault holds ${usdc(s.balance ?? 0n)}`, `fund the demo keys and initialise the Bulkhead venue with pool_seed ${s.backing === null ? "?" : usdc(s.backing)}, the whale as the house, no venue budget`, !p.codeMatches ? "the upgrade has not landed" : seedProblem);
  // markets
  const want = MARKETS.map((m) => `${m.id}: ${m.name}, max age ${m.maxAgeS}s`).join("; ");
  for (const [name, v] of [["Bulkhead", s.bulkhead], ["plain", s.twin]]) {
    const has = v?.venue?.marketCount ?? 0;
    if (!v?.venue) {
      add(`markets (${name})`, false, `no ${name} venue yet`, `create ${want}`, `the ${name} venue does not exist`);
      continue;
    }
    // The markets already there must be the first of the wanted ones.
    const prefixOk = v.markets.slice(0, Math.min(has, MARKETS.length)).every((m, i) => marketIs(m, MARKETS[i]));
    if (has >= MARKETS.length && prefixOk) add(`markets (${name})`, true, `${has} markets, the first ${MARKETS.length} as wanted`, "nothing");
    else if (!prefixOk) add(`markets (${name})`, false, `${has} markets, not as wanted`, "nothing it can fix", "an existing market has other parameters");
    else add(`markets (${name})`, false, `${has} of ${MARKETS.length} markets`, `create ${MARKETS.slice(has).map((m) => `${m.id} (${m.name}, max age ${m.maxAgeS}s)`).join(", ")}`);
  }
  // twin
  const t = s.twin;
  const twinPool = s.backing ?? 0n;
  if (t?.venue && t.venue.pool >= twinPool) add("twin", true, `${t.id}: plain venue, pool ${usdc(t.venue.pool)}, budget ${usdc(t.venue.budgetMax)} refilled at ${usdc(t.venue.budgetPerS)}/s`, "nothing");
  else add("twin", false, t ? `${t.id}: ${t.deployed ? (t.codeMatches ? "deployed" : "deployed with OTHER code") : "not deployed"}, ${t.venue ? `pool ${usdc(t.venue.pool)}` : "no venue"}` : "no twin key yet", `${t?.deployed ? "" : "deploy the same binary at a new program id, "}${t?.venue ? "" : "initialise it in plain custody with a budget of 2% of the pool an hour, "}mint ${usdc(twinPool)} to the house and deposit it`, t?.deployed && !t.codeMatches ? "the twin runs other code" : null);
  // configs
  add("configs", s.configs.demo && s.configs.guardian, `demo.private.json ${s.configs.demo ? "written" : "absent"}, guardian.private.json ${s.configs.guardian ? "written" : "absent"}`, "write both (again: a re-run rewrites them from the chain)");
  return out;
}

// --- the deployer ------------------------------------------------------------------------

/** The commands that send nothing: plan, configs (it reads the chain and writes two files) and check. */
export const READ_ONLY = new Set(["plan", "configs", "check"]);

/**
 * The deployer as `cmd` needs it, from its argument: a command that sends
 * nothing takes the deployer's address, or reads the public key from its
 * keypair file, and never loads the secret key (so `configs` runs on a host
 * that has no deployer key); every other command signs and loads the file.
 * An address given to a command that signs is refused. `exists`, `load` and
 * `publicKey` are the file checks (injected in the tests).
 */
export function deployerOf(cmd, arg, { exists = existsSync, load = (p) => Keypair.load(p), publicKey = publicKeyOf } = {}) {
  const isAddress = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(arg) && !exists(arg);
  if (!READ_ONLY.has(cmd)) {
    if (isAddress) throw new Error(`${cmd} signs: give the deployer's keypair file, not its address`);
    return load(arg);
  }
  return { address: isAddress ? arg : publicKey(arg) };
}

// --- sending -----------------------------------------------------------------------------

function progressOf(dir) {
  const path = `${dir}/quay-progress.json`;
  const progress = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
  return { progress, save: (name, value) => { progress[name] = value; writeFileSync(path, JSON.stringify(progress, null, 2) + "\n"); } };
}

function keyIn(dir, name) {
  mkdirSync(`${dir}/keys`, { recursive: true, mode: 0o700 });
  const p = `${dir}/keys/${name}.json`;
  if (existsSync(p)) return Keypair.load(p);
  const kp = Keypair.generate();
  kp.save(p); // saved before it is used: a failed step leaves it for the next run
  return kp;
}

const solTransfer = (from, to, lamports) => ({ programId: IDS.system, accounts: [{ pubkey: key(from), signer: true, writable: true }, { pubkey: key(to), writable: true }], data: concat(u32le(2), u64le(lamports)) });
const mintTo = (mint, to, authority, amount) => ({ programId: IDS.token, accounts: [{ pubkey: key(mint), writable: true }, { pubkey: key(to), writable: true }, { pubkey: key(authority), signer: true }], data: concat(Uint8Array.of(7), u64le(amount)) });

async function fundDemoKeys(rpc, deployer, dir, step) {
  for (const [role, name] of Object.entries(DEMO_KEYS)) {
    const k = keyIn(dir, name);
    const have = BigInt((await rpc.call("getBalance", [k.address, { commitment: "confirmed" }])).value);
    if (have >= FUNDING[role] / 2n) {
      console.log(`   ${name}: ${k.address} holds ${sol(have)}`);
      continue;
    }
    const sig = await send(rpc, deployer, [solTransfer(deployer.publicKey, k.publicKey, FUNDING[role] - have)]);
    step(`fund ${name}`, sig);
    console.log(`   ${name}: ${k.address} funded to ${sol(FUNDING[role])}: ${sig}`);
  }
}

async function createMarkets(rpc, deployer, dir, client, venue, step, label) {
  const admin = keyIn(dir, DEMO_KEYS.admin);
  if (venue.admin !== admin.address) throw new Error(`the ${label} venue's admin is ${venue.admin}, not keys/${DEMO_KEYS.admin}.json`);
  for (const m of MARKETS.slice(venue.marketCount)) {
    const ix = await client.createMarket({ payer: deployer.publicKey, admin: admin.publicKey, id: m.id, kind: m.kind, maxLeverage: m.maxLeverage, maxAgeS: m.maxAgeS });
    const sig = await send(rpc, deployer, [ix], [admin]);
    step(`${label} market ${m.id}`, sig);
    console.log(`   ${label} market ${m.id} (${m.name}): ${sig}`);
  }
}

// --- the commands --------------------------------------------------------------------------

async function main() {
  const argv = process.argv.slice(2);
  const afterSeal = argv.includes("--after-seal");
  const [cmd, url, dir, deployerPath, so] = argv.filter((a) => a !== "--after-seal");
  if (!["plan", "upgrade", "init", "markets", "twin", "configs", "check", "rehearse-preseal"].includes(cmd) || !so) {
    console.error("usage: quay.mjs plan|upgrade|init|markets|twin|configs|check <rpc> <market-dir> <deployer.json> <quay.so> [--after-seal]");
    return 2;
  }
  const rpc = new Rpc(url);
  // `plan`, `configs` and `check` send nothing: they take the deployer's
  // address (or read it from its file) and never load a secret key.
  const deployer = deployerOf(cmd, deployerPath);
  const s = await survey(rpc, dir, deployer.address, so);
  if (s.cluster === "mainnet-beta") throw new Error("refusing: this RPC serves mainnet-beta; Quay's demo venues are for devnet and local validators");
  const steps = planSteps(s, { afterSeal });
  const stepOf = (name) => steps.find((x) => x.step === name);
  const { save } = progressOf(dir);
  const say = (x) => console.log(`${x.done ? "done   " : x.blocked ? "BLOCKED" : "to do  "}  ${x.step}: ${x.found}${x.done ? "" : `\n           would: ${x.would}`}${x.blocked ? `\n           blocked: ${x.blocked}` : ""}`);
  console.log(`${cmd} on ${s.cluster} (genesis ${s.genesis.slice(0, 8)}…), chain clock ${utc(s.nowS)}; Quay's id ${s.quayId}, market ${s.world.protocol}`);
  if (s.protocol) console.log(`seal: ${s.protocol.sealed ? "EXECUTED" : `proposed, executable ${utc(s.protocol.sealExecutableS)} to ${utc(s.protocol.sealExpiresS)}${s.protocol.sealVetoed ? ", VETOED" : ""} (${((s.protocol.sealExecutableS - s.nowS) / 3_600).toFixed(1)}h from now)`}`);

  if (cmd === "plan") {
    for (const x of steps) say(x);
    return 0;
  }

  if (cmd === "upgrade") {
    const x = stepOf("upgrade");
    say(x);
    if (x.done) {
      console.log(`UPGRADED: the program's code equals ${so} byte for byte (then zeros)`);
      return 0;
    }
    if (x.blocked) {
      console.log(`refusing: ${x.blocked}`);
      return 1;
    }
    // cloud/deploy/loader.mjs deploys a new program but cannot upgrade one in
    // place, so the upgrade is the Solana CLI's: it writes a buffer and
    // replaces the code under the same id and authority. Run this, then this
    // command again to verify the bytes.
    console.log("\nrun, with the deployer as fee payer and upgrade authority:\n");
    console.log(`solana program deploy --url ${shownUrl(url)} --keypair ${resolve(deployerPath)} --upgrade-authority ${resolve(deployerPath)} --program-id ${s.quayId} ${resolve(so)}\n`);
    console.log(`then: node cloud/deploy/quay.mjs upgrade ${shownUrl(url)} ${dir} ${deployerPath} ${so}   (it checks the bytes)`);
    return 3;
  }

  if (cmd === "init") {
    const x = stepOf("init");
    say(x);
    if (x.done) return verifyVenue(s, dir) ? 0 : 1;
    if (x.blocked) {
      console.log(`refusing: ${x.blocked}`);
      return 1;
    }
    await fundDemoKeys(rpc, deployer, dir, save);
    const k = (role) => keyIn(dir, DEMO_KEYS[role]);
    const ix = s.bulkhead.client.initVenue({ payer: deployer.publicKey, upgradeAuthority: deployer.publicKey, admin: k("admin").publicKey, oracle: k("oracle").publicKey, resolver: k("resolver").publicKey, house: s.whale, poolSeed: s.backing, budgetMax: U64_MAX, budgetPerS: 0n });
    const sig = await send(rpc, deployer, [ix]);
    save("init", sig);
    console.log(`   the Bulkhead venue: ${sig}`);
    return verifyVenue(await survey(rpc, dir, deployer.address, so), dir) ? 0 : 1;
  }

  if (cmd === "markets") {
    for (const [name, v] of [["Bulkhead", s.bulkhead], ["plain", s.twin]]) {
      const x = stepOf(`markets (${name})`);
      say(x);
      if (x.done || (!v?.venue && name === "plain")) continue;
      if (x.blocked) {
        console.log(`refusing: ${x.blocked}`);
        return 1;
      }
      await createMarkets(rpc, deployer, dir, v.client, v.venue, save, name);
    }
    return 0;
  }

  if (cmd === "twin") {
    const x = stepOf("twin");
    say(x);
    if (x.done) return twinMarkets(rpc, deployer, dir, so, save);
    if (x.blocked) {
      console.log(`refusing: ${x.blocked}`);
      return 1;
    }
    if (!s.bulkhead?.venue) {
      console.log("refusing: the Bulkhead venue does not exist yet (init first): the twin's pool equals its pool");
      return 1;
    }
    const twinKey = keyIn(dir, TWIN_KEY);
    const bytes = new Uint8Array(readFileSync(so));
    if (s.file.problems.length) throw new Error(`refusing ${so}: ${s.file.problems.join("; ")}`);
    if (!s.twin?.deployed) {
      console.log(`   deploying ${so} as ${twinKey.address} (cloud/deploy/loader.mjs)`);
      save("twin deploy", await deployProgram(rpc, deployer, twinKey, bytes));
    }
    let t = (await survey(rpc, dir, deployer.address, so)).twin;
    if (!t.codeMatches || t.authority !== deployer.address) throw new Error(`the twin ${t.id} does not run ${so} under the deployer's authority`);
    const k = (role) => keyIn(dir, DEMO_KEYS[role]);
    const pool = s.bulkhead.venue.pool;
    if (!t.venue) {
      const budget = twinBudget(pool);
      const sig = await send(rpc, deployer, [t.client.initVenue({ payer: deployer.publicKey, upgradeAuthority: deployer.publicKey, admin: k("admin").publicKey, oracle: k("oracle").publicKey, resolver: k("resolver").publicKey, house: s.whale, poolSeed: 0n, budgetMax: budget.budgetMax, budgetPerS: budget.budgetPerS })]);
      save("twin init", sig);
      console.log(`   the plain venue, budget ${usdc(budget.budgetMax)} refilled over an hour: ${sig}`);
      t = (await survey(rpc, dir, deployer.address, so)).twin;
    }
    const need = pool - t.venue.pool;
    if (need > 0n) {
      const whale = Keypair.load(`${dir}/keys/whale.json`);
      const authority = Keypair.load(`${dir}/keys/mint-authority.json`);
      const tokens = BigInt((await survey(rpc, dir, deployer.address, so)).whaleTokens ?? 0n);
      const ixs = [];
      if (tokens < need) ixs.push(mintTo(s.world.mint, s.world.whaleTokens, authority.publicKey, need - tokens));
      ixs.push(await t.client.poolDeposit({ house: whale.publicKey, amount: need, source: s.world.whaleTokens }));
      const sig = await send(rpc, deployer, ixs, tokens < need ? [whale, authority] : [whale]);
      save("twin pool", sig);
      console.log(`   the house deposits ${usdc(need)} into the plain venue's pool${tokens < need ? ` (${usdc(need - tokens)} newly minted)` : ""}: ${sig}`);
    }
    return twinMarkets(rpc, deployer, dir, so, save);
  }

  if (cmd === "configs") {
    if (!s.bulkhead?.venue || !s.twin?.venue) {
      console.log("refusing: both venues must exist first (init, twin)");
      return 1;
    }
    // The primary endpoint from the environment (a provider's URL carries its
    // key), else the RPC this command was given; devnet's public RPC is the
    // guardian's backup.
    const primary = process.env.QUAY_PRIMARY_RPC || url;
    const backup = s.cluster === "devnet" ? PUBLIC_DEVNET_RPC : null;
    // Further backups for the guardian, comma-separated (a second provider's
    // URL, with its key): a freeze is sent to every endpoint it has.
    const moreBackups = (process.env.QUAY_BACKUP_RPCS ?? "").split(",").map((u) => u.trim()).filter(Boolean);
    const { demo, guardianBase } = buildConfigs({ dir, cluster: s.cluster === "devnet" ? "devnet" : "localnet", rpc: primary, backup, moreBackups, world: s.world, quay: s.quayId, twin: s.twin.id, pool: s.bulkhead.venue.pool, siteOrigin: process.env.QUAY_SITE_ORIGIN || null });
    const guardian = await guardianConfig(guardianBase);
    for (const [name, body] of [["demo.private.json", demo], ["guardian.private.json", guardian]]) {
      const path = `${dir}/${name}`;
      writeFileSync(path, JSON.stringify(body, null, 2) + "\n", { mode: 0o600 });
      chmodSync(path, 0o600);
      console.log(`   wrote ${path} (0600)`);
    }
    console.log("   Both hold the RPC endpoint (a provider's URL carries its API key): keep them private, never in the repository or a published directory. JSON has no comments and both programs refuse unknown settings, so the warning is the files' names and modes. Every path in them is absolute: the service and the guardian read key files relative to where they are started.");
    if (!process.env.QUAY_PRIMARY_RPC) console.log(`   (QUAY_PRIMARY_RPC was not set: the primary is ${shownUrl(url)})`);
    console.log(`   the guardian's endpoints: the primary and ${(guardian.rpcs ?? []).length} backup(s)${moreBackups.length ? "" : " (QUAY_BACKUP_RPCS adds more, comma-separated)"}`);
    return 0;
  }

  if (cmd === "check") return (await check(rpc, s, dir)) ? 0 : 1;

  if (cmd === "rehearse-preseal") return rehearsePreseal(rpc, s, deployer, dir);
  return 2;
}

/** The venue's keys and books, against the directory and the Vault. */
function verifyVenue(s, dir) {
  const v = s.bulkhead.venue;
  const k = (name) => publicKeyOf(`${dir}/keys/${name}.json`);
  const problems = [];
  if (v.admin !== k(DEMO_KEYS.admin) || v.oracle !== k(DEMO_KEYS.oracle) || v.resolver !== k(DEMO_KEYS.resolver)) problems.push("the venue's keys are not the demo keys in the directory");
  if (v.house !== s.whale) problems.push(`the house is ${v.house}, not the whale`);
  if (v.custody !== 0) problems.push("custody is not the Vault");
  if (v.budgetMax !== U64_MAX) problems.push("the venue has a budget of its own");
  if (v.pool + v.collateralTotal !== s.balance - s.vault.queuedAmount - s.vault.cancelled) problems.push(`the books (${usdc(v.pool)} + ${usdc(v.collateralTotal)}) are not what the vault holds for them (${usdc(s.balance)})`);
  for (const p of problems) console.log(`   WRONG    ${p}`);
  if (!problems.length) console.log("   the venue is as set up: demo keys, the whale as the house, custody in the Vault, no budget, its books equal to the vault");
  return problems.length === 0;
}

async function twinMarkets(rpc, deployer, dir, so, save) {
  const t = (await survey(rpc, dir, deployer.address, so)).twin;
  if (t.venue.marketCount < MARKETS.length) await createMarkets(rpc, deployer, dir, t.client, t.venue, save, "plain");
  return 0;
}

// --- check ---------------------------------------------------------------------------------

async function check(rpc, s, dir) {
  let failures = 0;
  const ok = (what, cond, detail = "") => {
    failures += cond ? 0 : 1;
    console.log(`   ${cond ? "ok     " : "WRONG  "}  ${what}${detail ? `: ${detail}` : ""}`);
  };
  const stranger = Keypair.generate(); // only ever in simulations
  const simulateCode = async (ixs) => {
    for (let i = 0; i < 4; i++) {
      const r = await rpc.simulate(key(s.deployer), ixs);
      const ie = r.err?.InstructionError;
      const got = !r.err ? "ok" : ie?.[1]?.Custom !== undefined ? ie[1].Custom : typeof ie?.[1] === "string" ? ie[1] : JSON.stringify(r.err);
      if (got !== "retry") return got;
    }
    return null;
  };
  const expect = async (what, ixs, want, name) => {
    const got = await simulateCode(ixs);
    failures += got === want ? 0 : 1;
    console.log(`   ${got !== want ? "WRONG  " : want === "ok" ? "allowed" : "refused"}  ${what}: ${name ?? got}${got === want ? "" : ` (got ${got}, expected ${want})`}`);
  };
  const k = (name) => ({ address: publicKeyOf(`${dir}/keys/${name}.json`), get publicKey() { return key(this.address); } });
  const p = s.protocol;
  const b = s.bulkhead;
  console.log("\n1. the programs");
  ok("Quay's id runs the given binary, byte for byte", s.program.codeMatches, `${s.file.path}, sha256 ${s.file.sha256}`);
  ok("its upgrade authority is the deployer", s.program.authority === s.deployer, s.program.authority);
  ok("the binary: sBPF v3, Quay's, built for this market's Vault", s.file.problems.length === 0, s.file.problems.join("; "));
  if (s.twin) {
    ok("the twin runs the same binary", s.twin.codeMatches, s.twin.id);
    ok("the twin's upgrade authority is the deployer", s.twin.authority === s.deployer, s.twin.authority);
  }
  console.log("\n2. the market and the venues");
  ok("the protocol is Quay's id", p.protocolProgram === s.quayId);
  ok("the admin is keys/admin", p.admin === k("admin").address);
  const guardians = [0, 1, 2, 3, 4, 5, 6, 7].filter((i) => existsSync(`${dir}/keys/guardian${i}.json`)).map((i) => k(`guardian${i}`));
  ok(`guardians are keys/guardian0..${p.guardians.length - 1}, quorum ${p.threshold}`, JSON.stringify(p.guardians) === JSON.stringify(guardians.slice(0, p.guardians.length).map((g) => g.address)));
  for (const [i, g] of p.guardians.entries()) {
    const deadline = p.lastHeartbeat[i] + p.heartbeatIntervalS;
    ok(`guardian${i} live`, s.nowS <= deadline, `last heartbeat ${utc(p.lastHeartbeat[i])}, live until ${utc(deadline)} (${((deadline - s.nowS) / 86_400).toFixed(1)} days)`);
  }
  console.log(`   info     seal: ${p.sealed ? "executed" : `proposed, executable ${utc(p.sealExecutableS)} until ${utc(p.sealExpiresS)}${p.sealVetoed ? " (VETOED)" : ""}`}`);
  ok("the seal is not vetoed", !p.sealVetoed);
  ok("the Bulkhead venue exists", Boolean(b?.venue));
  if (b?.venue) {
    const v = b.venue;
    ok("its keys are the demo keys in the directory", v.admin === k(DEMO_KEYS.admin).address && v.oracle === k(DEMO_KEYS.oracle).address && v.resolver === k(DEMO_KEYS.resolver).address);
    ok("custody in the Vault, no venue budget, the whale as the house", v.custody === 0 && v.budgetMax === U64_MAX && v.house === s.whale);
    ok("the pool plus the traders' collateral is what the vault holds for them", v.pool + v.collateralTotal === s.balance - s.vault.queuedAmount - s.vault.cancelled, `${usdc(v.pool)} + ${usdc(v.collateralTotal)} vs ${usdc(s.balance)} held`);
    ok("the pool is the whale's backing in the Vault", v.pool === s.backing, `${usdc(v.pool)} vs ${usdc(s.backing ?? 0n)}`);
    ok("markets as set up", marketsMatch(b.markets), b.markets.map((m, i) => `${i}: kind ${m?.kind}, ${m?.maxLeverage}x, max age ${m?.maxAgeS}s`).join("; "));
  }
  if (s.twin?.venue) {
    const t = s.twin.venue;
    const budget = twinBudget(b.venue.pool);
    ok("the plain twin: plain custody, 2% of the pool an hour, the whale as the house", t.custody === 1 && t.budgetMax === budget.budgetMax && t.budgetPerS === budget.budgetPerS && t.house === s.whale, `budget ${usdc(t.budgetMax)} at ${usdc(t.budgetPerS)}/s`);
    ok("its pool equals the Bulkhead venue's, and its vault holds its books", t.pool >= b.venue.pool && s.twin.plainBalance === t.pool + t.collateralTotal, `pool ${usdc(t.pool)}, vault ${usdc(s.twin.plainBalance ?? 0n)}`);
    ok("its markets as set up", marketsMatch(s.twin.markets));
  }
  for (const [role] of Object.entries(DEMO_KEYS)) {
    const d = s.demoKeys[role];
    ok(`keys/${DEMO_KEYS[role]}.json is funded`, d && d.lamports >= FUNDING[role] / 4n, d ? sol(d.lamports) : "missing");
  }

  console.log("\n3. forbidden actions (simulated; nothing is sent)");
  const m = { vaultProgram: key(s.world.vaultProgram), harbor: key(s.quayId), caller: key(s.world.caller), protocol: key(s.world.protocol) };
  const w = (a) => ({ pubkey: key(a), writable: true });
  const r = (a) => ({ pubkey: key(a) });
  const sg = (a, writable = false) => ({ pubkey: key(a), signer: true, writable });
  // The placeholder's own instructions, as vault-check.mjs sends them to Harbor.
  const nonce = 7n;
  const [backing] = await findPda(["backing", m.protocol, key(s.whale)], m.vaultProgram);
  const [ticket] = await findPda(["ticket", m.protocol, key(s.whale), u64le(nonce)], m.vaultProgram);
  const [asset] = await findPda(["asset", m.protocol, key(s.world.mint)], m.vaultProgram);
  const harborRelease = (tag) => harborIx(m, tag, concat(u64le(1_000_000n), u64le(nonce)), [sg(s.whale)], [
    w(m.protocol), w(s.world.vault), w(s.world.vaultTokens), r(s.world.mint), w(s.world.whaleTokens), w(backing), r(s.world.tokenProgram),
    sg(s.whale, true), w(ticket), r(IDS.system), r(asset), r(IDS.system),
  ]);
  await expect("Harbor's WITHDRAW (the placeholder's): Quay reads it as post_price and refuses its accounts", [harborRelease(2)], 9001, "WrongAccountType (9001), from Quay");
  await expect("Harbor's ADMIN_PAYOUT: Quay reads it as resolve and refuses its data", [harborRelease(3)], 9000, "InvalidInstruction (9000), from Quay");
  if (b?.venue) {
    const c = b.client;
    const whale = k("whale");
    await expect("init again, by the upgrade authority", [c.initVenue({ payer: key(s.deployer), upgradeAuthority: key(s.deployer), admin: stranger.publicKey, oracle: stranger.publicKey, resolver: stranger.publicKey, house: stranger.publicKey, budgetMax: 1n, budgetPerS: 1n })], 9003, "AlreadyInitialized (9003)");
    await expect("a stranger posting a price", [await c.postPrice({ oracle: stranger.publicKey, marketId: 0, price: 1n, at: s.nowS })], 9007, "NotOracle (9007)");
    await expect("a stranger lifting the venue's budget", [c.setBudget({ admin: stranger.publicKey, budgetMax: U64_MAX, budgetPerS: 0n })], 9006, "NotAdmin (9006)");
    await expect("a stranger paying itself from the treasury", [await c.adminPayout({ admin: stranger.publicKey, amount: 1n, nonce: 1n, recipient: s.world.attackerTokens, recipientOwner: s.world.attacker })], 9006, "NotAdmin (9006)");
    await expect("a stranger resolving a market", [await c.resolve({ resolver: stranger.publicKey, marketId: 1, outcome: 1 })], 9008, "NotResolver (9008)");
    // The house's own withdrawal, naming another program as the Vault: Quay signs only for the Vault it was built for.
    const fake = Keypair.generate().address;
    const ix = await c.poolWithdraw({ house: whale.publicKey, amount: USDC, nonce: 9n, recipient: s.world.whaleTokens });
    ix.accounts[3] = { ...ix.accounts[3], pubkey: key(fake) };
    await expect("a payout naming another program as the Vault", [ix], "IncorrectProgramId", "IncorrectProgramId (the Vault id is pinned)");
    const own = await c.poolWithdraw({ house: whale.publicKey, amount: USDC, nonce: 9n, recipient: s.world.whaleTokens });
    if (!p.sealed) await expect("the house taking 1 USDC of its own pool back before the seal", [own], 8016, "NotSealed (8016), from the Vault");
    else await expect("the house taking 1 USDC of its own pool back (backed by its deposit)", [own], "ok");
  }
  if (s.twin?.venue) {
    await expect("a stranger lifting the plain venue's budget", [s.twin.client.setBudget({ admin: stranger.publicKey, budgetMax: U64_MAX, budgetPerS: 0n })], 9006, "NotAdmin (9006)");
  }
  const vc = await new VaultClient(s.world.vaultProgram, s.quayId).init();
  await expect("a stranger freezing the protocol", [vc.freeze(stranger.publicKey, 3_600)], 8006, "NotGuardian (8006)");
  await expect("guardian0 freezing it for 1h (allowed)", [vc.freeze(guardians[0].publicKey, 3_600)], "ok");
  console.log(failures ? `\nQUAY CHECK FAILED (${failures})` : "\nQUAY CHECK PASSED");
  return failures === 0;
}

// --- the rehearsal's own step ----------------------------------------------------------------

/**
 * Local validators only: what can be shown before a seal. A fresh trader
 * deposits into the Bulkhead venue (it lands), then asks for it back (the
 * Vault refuses: NotSealed).
 */
async function rehearsePreseal(rpc, s, deployer, dir) {
  if (s.cluster !== "localnet") throw new Error("rehearse-preseal runs on a local validator only");
  const trader = Keypair.generate();
  const authority = Keypair.load(`${dir}/keys/mint-authority.json`);
  const c = s.bulkhead.client;
  const tokens = Keypair.generate();
  const rent = await rpc.call("getMinimumBalanceForRentExemption", [165]);
  await send(rpc, deployer, [
    solTransfer(deployer.publicKey, trader.publicKey, 100_000_000n),
    { programId: IDS.system, accounts: [{ pubkey: deployer.publicKey, signer: true, writable: true }, { pubkey: tokens.publicKey, signer: true, writable: true }], data: concat(u32le(0), u64le(rent), u64le(165), IDS.token) },
    { programId: IDS.token, accounts: [{ pubkey: tokens.publicKey, writable: true }, { pubkey: key(s.world.mint) }], data: concat(Uint8Array.of(18), trader.publicKey) },
    mintTo(s.world.mint, tokens.publicKey, authority.publicKey, 1_000n * USDC),
  ], [tokens, authority]);
  const dep = await send(rpc, trader, [await c.deposit({ owner: trader.publicKey, amount: 1_000n * USDC, source: tokens.publicKey })]);
  console.log(`   a trader deposits 1,000 USDC into the Bulkhead venue before the seal: landed ${dep}`);
  let refused = null;
  try {
    await send(rpc, trader, [await c.withdraw({ owner: trader.publicKey, amount: 1_000n * USDC, nonce: 1n, recipient: tokens.publicKey })], [], { skipPreflight: true });
  } catch (e) {
    refused = e.onChainErr?.InstructionError?.[1]?.Custom ?? null;
    console.log(`   it asks for it back: refused on chain with ${refused === 8016 ? "NotSealed (8016), from the Vault" : JSON.stringify(e.onChainErr ?? e.message)} (${e.signature})`);
  }
  if (refused !== 8016) {
    console.log("PRESEAL REHEARSAL FAILED: the withdrawal was not refused with NotSealed");
    return 1;
  }
  console.log("PRESEAL REHEARSAL PASSED");
  return 0;
}

if (import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    process.exit(await main());
  } catch (e) {
    console.error(`quay.mjs: ${e.message}`);
    process.exit(1);
  }
}

