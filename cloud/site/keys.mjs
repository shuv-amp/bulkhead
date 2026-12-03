// Signers the trade page can use, both with one interface:
//   { kind, address, publicKey: Uint8Array, signTransaction(message, signerKeys) -> wire bytes }
//
// A throwaway key: Ed25519 made with WebCrypto in this tab and kept in
// sessionStorage, so it is gone when the tab closes. It is the visitor's own
// key for devnet test tokens, never sent anywhere. A wallet: the Wallet
// Standard's `solana:signTransaction` (wallet.mjs).

import { b58encode, serializeTransaction } from "../lib/solana.mjs";

const STORE = "quay-throwaway-key";
const b64 = (bytes) => btoa(String.fromCharCode(...bytes));
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

async function fromPkcs8(pkcs8, publicKey) {
  const privateKey = await crypto.subtle.importKey("pkcs8", pkcs8, { name: "Ed25519" }, false, ["sign"]);
  return throwawaySigner(privateKey, publicKey);
}

function throwawaySigner(privateKey, publicKey) {
  const address = b58encode(publicKey);
  return {
    kind: "throwaway",
    address,
    publicKey,
    async sign(message) {
      return new Uint8Array(await crypto.subtle.sign({ name: "Ed25519" }, privateKey, message));
    },
    /** Signs `message` (a compiled legacy message) as its only signer. */
    async signTransaction(message, signerKeys) {
      if (signerKeys.length !== 1 || b58encode(signerKeys[0]) !== address) throw new Error("this transaction needs signatures this key cannot give");
      return serializeTransaction(message, [await this.sign(message)]);
    },
  };
}

/** Whether this browser can make an Ed25519 key with WebCrypto. */
export async function canMakeKey() {
  try {
    await crypto.subtle.generateKey({ name: "Ed25519" }, false, ["sign", "verify"]);
    return true;
  } catch {
    return false;
  }
}

/** A new throwaway key, saved in `storage` (sessionStorage in a page). */
export async function makeThrowaway(storage) {
  const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const publicKey = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey));
  try {
    storage?.setItem(STORE, JSON.stringify({ pkcs8: b64(pkcs8), publicKey: b64(publicKey) }));
  } catch {
    // storage refused (a private window): the key lives as long as the page
  }
  return fromPkcs8(pkcs8, publicKey);
}

/** The throwaway key kept in `storage`, or null. */
export async function loadThrowaway(storage) {
  let saved;
  try {
    saved = JSON.parse(storage?.getItem(STORE) ?? "null");
  } catch {
    return null;
  }
  if (!saved?.pkcs8 || !saved?.publicKey) return null;
  try {
    return await fromPkcs8(unb64(saved.pkcs8), unb64(saved.publicKey));
  } catch {
    return null;
  }
}

/** Forgets the throwaway key. */
export function forgetThrowaway(storage) {
  try {
    storage?.removeItem(STORE);
  } catch {
    // nothing kept
  }
}
