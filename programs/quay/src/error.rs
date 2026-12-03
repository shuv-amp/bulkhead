//! Quay errors. Codes start at 9000: disjoint from Floor (7000+), the Vault
//! (8000+) and Anchor (6000+), so a failed transaction says which program
//! refused it. A refusal by the Vault inside a CPI keeps the Vault's own code.

use pinocchio::error::ProgramError;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u32)]
pub enum QuayError {
    /// Unknown tag, or instruction data of the wrong length or value.
    InvalidInstruction = 9000,
    /// Not owned by this program, or not the record its slot expects.
    WrongAccountType = 9001,
    /// Not the PDA the record claims to be, or not the one this slot needs.
    WrongAddress = 9002,
    AlreadyInitialized = 9003,
    /// `init` not signed by the program's current upgrade authority.
    NotUpgradeAuthority = 9004,
    MissingSignature = 9005,
    NotAdmin = 9006,
    NotOracle = 9007,
    NotResolver = 9008,
    NotHouse = 9009,
    /// A payout to a token account the paid party does not own.
    RecipientNotOwned = 9010,
    WrongMint = 9011,
    WrongTokenProgram = 9012,
    /// The market is resolved: no prices, no trades, no second resolution.
    MarketResolved = 9013,
    /// `settle` on a market that has not been resolved.
    MarketOpen = 9014,
    NotEventMarket = 9015,
    /// A perpetual priced at 0, or an event priced above `ONE`.
    InvalidPrice = 9016,
    /// A price stamped later than the clock.
    PriceInFuture = 9017,
    /// A price stamped no later than the market's last one.
    PriceOutOfOrder = 9018,
    /// A price older than the market's `max_age_s`: posted that way, or
    /// acted on (a trade, a liquidation) after it aged.
    StalePrice = 9019,
    InsufficientMargin = 9020,
    /// A withdrawal above the free collateral.
    InsufficientCollateral = 9021,
    TooManyPositions = 9022,
    NoPosition = 9023,
    /// A liquidation of a trader whose equity covers its maintenance margin.
    Healthy = 9024,
    SelfLiquidation = 9025,
    /// The venue's own withdrawal budget is spent for now.
    BudgetExhausted = 9026,
    /// The pool cannot pay this profit, or the house asked for more than it has.
    PoolExhausted = 9027,
    ZeroAmount = 9028,
    Overflow = 9029,
    /// A perpetual with leverage 0, or a kind that is neither perp nor event.
    InvalidMarket = 9030,
    /// Return data that did not come from the pinned Vault, or of the wrong size.
    WrongVaultReturn = 9031,
    /// A market account that is not the market of the position in its slot.
    WrongMarket = 9032,
}

impl From<QuayError> for ProgramError {
    fn from(e: QuayError) -> Self {
        ProgramError::Custom(e as u32)
    }
}
