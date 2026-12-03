// A refused transaction, named, with a sentence that says what to do. The
// names are the programs' own (programs/{vault,quay}/src/error.rs; the test
// checks this table against cloud/deploy/errors.mjs, which reads them from
// the source). Quay's are 9000+, the Vault's 8000+, the token program's
// below 100.

const VAULT = ["InvalidInstruction", "WrongAccountType", "WrongAddress", "AlreadyInitialized", "NotRegistrar", "NotAdmin", "NotGuardian", "NoQuorum", "MissingSignature", "WrongCaller", "WrongVault", "WrongMint", "WrongTokenProgram", "ExtensionNotAllowed", "RecipientOwnerMismatch", "BadPriceAccount", "NotSealed", "AlreadySealed", "SealNotExecutable", "ImportExceedsBalance", "VaultCountMismatch", "InvalidLimits", "InvalidAsset", "InvalidGuardians", "DelayBelowMinimum", "LaneClosed", "QueueFull", "Frozen", "FreezeTooLong", "TicketNotDue", "TicketNotPending", "ExtensionTooLong", "TicketsPending", "ChangeNotExecutable", "ChangeVetoed", "ChangeExpired", "ChangeExecuted", "Abdicated", "LedgerUnsound", "LedgerCorrupt", "NoSlot", "DuplicateAccount", "CannotEject", "GenesisOnly", "DestinationNotSettled", "NothingToExit", "ZeroAmount", "Overflow", "DelayAboveMaximum", "InsufficientBalance", "SealUnderReview", "ChangeStale", "WrongTicket", "StrandedDestination", "TooManyVaults", "FeeBearingMint"];
const QUAY = ["InvalidInstruction", "WrongAccountType", "WrongAddress", "AlreadyInitialized", "NotUpgradeAuthority", "MissingSignature", "NotAdmin", "NotOracle", "NotResolver", "NotHouse", "RecipientNotOwned", "WrongMint", "WrongTokenProgram", "MarketResolved", "MarketOpen", "NotEventMarket", "InvalidPrice", "PriceInFuture", "PriceOutOfOrder", "StalePrice", "InsufficientMargin", "InsufficientCollateral", "TooManyPositions", "NoPosition", "Healthy", "SelfLiquidation", "BudgetExhausted", "PoolExhausted", "ZeroAmount", "Overflow", "InvalidMarket", "WrongVaultReturn", "WrongMarket"];
const TOKEN = { 0: "NotRentExempt", 1: "InsufficientFunds", 2: "InvalidMint", 3: "MintMismatch", 4: "OwnerMismatch", 17: "AccountFrozen" };

/** A custom error code's `{ name, program }`. */
export function nameOf(code) {
  if (code >= 9000 && code < 9000 + QUAY.length) return { name: QUAY[code - 9000], program: "Quay" };
  if (code >= 8000 && code < 8000 + VAULT.length) return { name: VAULT[code - 8000], program: "Vault" };
  if (code < 100 && TOKEN[code]) return { name: TOKEN[code], program: "Token" };
  return { name: `Custom(${code})`, program: null };
}

/** What a trader can do about each refusal they can meet. */
const WHAT_TO_DO = {
  "Quay:InsufficientMargin": "Your free collateral does not cover the margin this position needs. Deposit more, or trade a smaller size.",
  "Quay:InsufficientCollateral": "That is more than your free collateral: open positions hold some of it as margin, and unrealized profit cannot be withdrawn. Withdraw less, or close a position first.",
  "Quay:StalePrice": "The market's last price is older than the market allows. The price keeper posts every few seconds, but it pauses on a venue while a robbery runs there. Try again in a minute.",
  "Quay:BudgetExhausted": "The venue's own withdrawal budget is spent for now. It refills over the hour, for whoever asks first. Ask for less, or wait.",
  "Quay:PoolExhausted": "The house pool cannot pay this profit right now. Close a smaller part, or wait for the pool to be refilled.",
  "Quay:TooManyPositions": "You hold four positions, the most a trader can. Close one first.",
  "Quay:NoPosition": "There is no position to close or settle on that market. Reload the page to see your positions.",
  "Quay:MarketResolved": "This market is resolved: it takes no more trades. Settle your position on it instead.",
  "Quay:MarketOpen": "This market is not resolved yet, so there is nothing to settle.",
  "Quay:ZeroAmount": "Enter an amount above zero.",
  "Quay:InvalidPrice": "The market has no usable price yet. Wait for the price keeper's next post.",
  "Quay:WrongMarket": "Your positions changed since the page last read them. Reload, then try again.",
  "Quay:Overflow": "The amount is too large for the venue's arithmetic. Use a smaller one.",
  "Vault:QueueFull": "The Vault would have to queue this payout for longer than its 7-day horizon. Ask for less.",
  "Vault:InsufficientBalance": "The vault holds less than this payout right now. Ask for less.",
  "Vault:NotSealed": "The vault is not sealed yet, so it pays nothing. Try again later.",
  "Vault:ZeroAmount": "Enter an amount above zero.",
  "Token:InsufficientFunds": "Your token account holds less than that. Get test tokens from the faucet, or use a smaller amount.",
  "Token:OwnerMismatch": "The token account is not yours. Reload the page and use your own key.",
};

/** What to do about the error `name` of `program`, predicted before sending (a quote's `problem`). */
export function explainName(name, program = "Quay") {
  return { name, program, todo: WHAT_TO_DO[`${program}:${name}`] ?? `${program} would refuse it (${name}).` };
}

/**
 * A failed transaction or a refused preflight, as `{ name, program, code,
 * todo }`. `err` is the runtime's error (`InstructionError`, ...), or a
 * JSON-RPC error object from sendTransaction.
 */
export function explain(err, { logs = null } = {}) {
  const ie = err?.InstructionError;
  if (Array.isArray(ie)) {
    const inner = ie[1];
    if (inner && typeof inner === "object" && "Custom" in inner) {
      const { name, program } = nameOf(inner.Custom);
      return { name, program, code: inner.Custom, todo: WHAT_TO_DO[`${program}:${name}`] ?? `${program ?? "A program"} refused it. The transaction's logs say where; nothing was moved.` };
    }
    if (typeof inner === "string") {
      if (inner === "InsufficientFunds") return { name: inner, program: null, todo: "Your key has too little SOL for this. Use the faucet." };
      return { name: inner, program: null, todo: "The runtime refused the transaction; nothing was moved. Reload the page and try again." };
    }
  }
  if (err === "InsufficientFundsForFee" || err === "AccountNotFound") {
    return { name: err, program: null, todo: "Your key has no SOL for the network fee. Use the faucet first." };
  }
  if (err === "BlockhashNotFound") return { name: err, program: null, todo: "The transaction took too long to sign and expired. Try again." };
  const text = typeof err === "string" ? err : JSON.stringify(err);
  return { name: text.slice(0, 80), program: null, todo: logs?.length ? "The transaction failed; its logs say why. Nothing was moved." : "The transaction failed. Nothing was moved." };
}
