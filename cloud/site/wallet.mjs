// Wallets through the Wallet Standard (Phantom, Solflare, Backpack and any
// other that registers): discovery by the standard's two window events, and
// a signer that asks the wallet for `solana:signTransaction` only. The page
// builds the transaction itself and sends it through /api/rpc.

import { b58encode, serializeTransaction } from "../lib/solana.mjs";

/**
 * Finds wallets that can sign Solana transactions. `onChange(wallets)` is
 * called each time one registers. `target` is the window.
 */
export function discoverWallets(target, onChange) {
  const found = new Map();
  const register = (...wallets) => {
    for (const w of wallets) {
      if (!w?.features?.["solana:signTransaction"] || !w.features["standard:connect"]) continue;
      found.set(w.name, w);
    }
    onChange([...found.values()]);
    return () => {};
  };
  const api = Object.freeze({ register });
  target.addEventListener("wallet-standard:register-wallet", (e) => {
    try {
      e.detail(api);
    } catch {
      // a wallet whose callback throws is not listed
    }
  });
  target.dispatchEvent(new CustomEvent("wallet-standard:app-ready", { detail: api }));
  return () => [...found.values()];
}

/** The signature a signed wire transaction carries first: its id. */
export function firstSignature(wire) {
  // shortvec count (one byte for fewer than 128 signatures), then 64-byte signatures
  return wire.slice(1, 65);
}

/**
 * Connects to `wallet` and returns a signer for its first account that
 * supports `chain` ("solana:devnet", "solana:localnet").
 */
export async function walletSigner(wallet, chain) {
  const { accounts } = await wallet.features["standard:connect"].connect();
  const account = (accounts ?? wallet.accounts ?? []).find((a) => !a.chains?.length || a.chains.includes(chain)) ?? null;
  if (!account) throw new Error(`${wallet.name} has no account for ${chain}`);
  const publicKey = new Uint8Array(account.publicKey);
  const address = b58encode(publicKey);
  const feature = wallet.features["solana:signTransaction"];
  return {
    kind: "wallet",
    name: wallet.name,
    address,
    publicKey,
    async signTransaction(message, signerKeys) {
      if (signerKeys.length !== 1 || b58encode(signerKeys[0]) !== address) throw new Error("this transaction needs signatures the wallet cannot give");
      const unsigned = serializeTransaction(message, [new Uint8Array(64)]);
      const [out] = await feature.signTransaction({ account, transaction: unsigned, chain });
      if (!out?.signedTransaction) throw new Error(`${wallet.name} returned no signed transaction`);
      return new Uint8Array(out.signedTransaction);
    },
  };
}
