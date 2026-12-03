// Reading the venues and sending a trader's transactions, through the demo
// service's RPC proxy (/api/rpc), with the repository's own client
// (cloud/lib/quay.mjs). Runs in Node and browsers.

import { Rpc, key, findPda, b58encode, compileMessage, IDS, SYSVAR_OWNER, TOKEN_PROGRAM_IDS } from "../lib/solana.mjs";
import { QuayClient, decodeTrader, decodeMarket, decodeOutcome } from "../lib/quay.mjs";
import { firstSignature } from "./wallet.mjs";
import { explain } from "./errors.mjs";

export const ATA_PROGRAM = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
const PREFLIGHT_REFUSED = -32002;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const b64 = (bytes) => {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
};
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

/** The RPC behind the service's proxy. */
export const proxyRpc = (apiBase) => new Rpc(`${apiBase}/rpc`, { retries: 4, timeoutMs: 20_000 });

/** A client for venue `name` ("plain" or "bulkhead") from `/api/world`. */
export async function venueClient(world, name) {
  const v = world.venues[name];
  return new QuayClient(v.program, { custody: name, mint: world.mint, vaultProgram: name === "bulkhead" ? world.vaultProgram : null, tokenProgram: world.tokenProgram }).init();
}

/** `owner`'s associated token account for the world's mint. */
export async function tokenAccountOf(world, owner) {
  return b58encode((await findPda([key(owner), key(world.tokenProgram), key(world.mint)], ATA_PROGRAM))[0]);
}

/** The cluster's clock, unix seconds (the Clock sysvar). */
export async function chainClock(rpc) {
  const c = await rpc.account(IDS.clock, "confirmed", { owner: SYSVAR_OWNER });
  return Number(new DataView(c.bytes.buffer, c.bytes.byteOffset).getBigInt64(32, true));
}

/** A token account's amount, or null when it does not exist yet. */
export async function tokenBalance(rpc, address) {
  const a = await rpc.account(address, "confirmed", { owner: TOKEN_PROGRAM_IDS });
  if (!a) return null;
  return new DataView(a.bytes.buffer, a.bytes.byteOffset, a.bytes.byteLength).getBigUint64(64, true);
}

/** Lamports held by `address`. */
export async function lamports(rpc, address) {
  return BigInt((await rpc.call("getBalance", [address, { commitment: "confirmed" }])).value);
}

/**
 * The trader account of `owner` on a venue and every market of the venue, in
 * one round trip: `{ trader (null if none), markets: Map(id -> market) }`.
 */
export async function readBook(rpc, client, worldVenue, owner) {
  const traderAddress = b58encode(await client.trader(owner));
  const addresses = [traderAddress, ...worldVenue.markets.map((m) => m.address)];
  const r = await rpc.call("getMultipleAccounts", [addresses, { encoding: "base64", commitment: "confirmed" }]);
  const program = b58encode(client.program);
  const decode = (v, fn) => (v && v.owner === program ? fn(unb64(v.data[0])) : null);
  const markets = new Map();
  worldVenue.markets.forEach((m, i) => {
    const d = decode(r.value[i + 1], decodeMarket);
    if (d) markets.set(m.id, { ...d, name: m.name, address: m.address });
  });
  return { trader: decode(r.value[0], decodeTrader), traderAddress, markets, slot: r.context?.slot ?? null };
}

/** A random u64: names the Vault ticket if part of a payout is queued. */
export function randomNonce() {
  return new DataView(crypto.getRandomValues(new Uint8Array(8)).buffer).getBigUint64(0, true);
}

/** A payout's outcome from a transaction's return data, when `program` set it. */
export function outcomeFrom(returnData, program) {
  if (!returnData || returnData.programId !== program) return null;
  try {
    return decodeOutcome(unb64(returnData.data[0]));
  } catch {
    return null;
  }
}

/**
 * Runs `ixs` without a signature: what the program would do now. `{ error,
 * logs, outcome }` (`outcome` for a payout of `program`).
 */
export async function simulate(rpc, feePayer, ixs, program = null) {
  const v = await rpc.simulate(feePayer, ixs);
  return { error: v.err ? explain(v.err, { logs: v.logs }) : null, logs: v.logs ?? [], outcome: program ? outcomeFrom(v.returnData, program) : null };
}

/**
 * Signs (with `signer`: keys.mjs or wallet.mjs), sends and confirms `ixs`.
 * `onStatus(text)` hears each stage. Returns `{ signature, error, logs,
 * outcome, slot, refusedInPreflight }`: a refusal the node's preflight caught
 * has no signature and cost nothing. Throws only when the RPC fails.
 */
export async function sendTx(rpc, signer, ixs, { program = null, onStatus = () => {}, confirmMs = 60_000 } = {}) {
  const { blockhash } = await rpc.latestBlockhash();
  const { message, signers } = compileMessage(signer.publicKey, ixs, blockhash);
  onStatus("signing");
  const wire = await signer.signTransaction(message, signers);
  const signature = b58encode(firstSignature(wire));
  onStatus("sending");
  try {
    await rpc.call("sendTransaction", [b64(wire), { encoding: "base64", preflightCommitment: "confirmed" }]);
  } catch (e) {
    if (e.rpcError?.code === PREFLIGHT_REFUSED) {
      const data = e.rpcError.data ?? {};
      return { signature: null, refusedInPreflight: true, error: explain(data.err ?? e.rpcError.message, { logs: data.logs }), logs: data.logs ?? [], outcome: null };
    }
    throw e;
  }
  onStatus("confirming");
  const until = Date.now() + confirmMs;
  let status = null;
  while (Date.now() < until) {
    const r = await rpc.call("getSignatureStatuses", [[signature]]).catch(() => null);
    status = r?.value?.[0] ?? null;
    if (status && (status.err || status.confirmationStatus === "confirmed" || status.confirmationStatus === "finalized")) break;
    await sleep(800);
  }
  if (!status || !(status.err || status.confirmationStatus === "confirmed" || status.confirmationStatus === "finalized")) {
    return { signature, error: { name: "NotConfirmed", program: null, todo: `Not confirmed within ${confirmMs / 1000} s. It may still land: look it up by its signature before trying again.` }, logs: [], outcome: null };
  }
  let tx = null;
  for (let i = 0; i < 12 && !tx; i++) {
    tx = await rpc.call("getTransaction", [signature, { commitment: "confirmed", encoding: "json", maxSupportedTransactionVersion: 0 }]).catch(() => null);
    if (!tx) await sleep(500);
  }
  const err = status.err ?? tx?.meta?.err ?? null;
  return {
    signature,
    slot: tx?.slot ?? status.slot ?? null,
    error: err ? explain(err, { logs: tx?.meta?.logMessages }) : null,
    logs: tx?.meta?.logMessages ?? [],
    outcome: !err && program ? outcomeFrom(tx?.meta?.returnData, program) : null,
  };
}
