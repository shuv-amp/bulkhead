//! # Quay: a margin venue whose custody is a Bulkhead Vault
//!
//! A reference integration, not an exchange: one margin account per trader,
//! perpetuals and yes/no event markets priced by the venue's oracle key
//! against a house pool. No order book, no funding rate, no fees, one
//! collateral mint, at most four open positions per trader.
//!
//! Harbor shows the worst case, a protocol that pays anyone anything. Quay is
//! a realistic one: it has its own risk checks (margin, free collateral) and
//! its own withdrawal budget, and the three keys that have been stolen from
//! venues like it. The admin key changes the venue's limits and pays out the
//! treasury (Drift). The oracle key sets prices and so mints profit (a stolen
//! oracle key). The resolver key settles event markets and so names the
//! winners. Quay decides *who* is owed what; in Bulkhead mode, the Vault
//! decides *how fast* it leaves.
//!
//! The same binary runs in one of two custody modes, chosen once at `init`:
//! Bulkhead (`custody = 0`), where every token is in a Bulkhead vault and
//! deposits and payouts are CPIs signed by Quay's caller PDA, as in Harbor;
//! and plain (`custody = 1`), where tokens sit in a token account the venue
//! PDA owns, the ordinary design, kept for comparison. Both run the venue's
//! own budget, if it sets one. A budget bounds an oracle thief but also holds
//! honest traders' own money, and it does not bound the admin, who can lift
//! it at once. Under Bulkhead a venue needs none: the Vault never holds a
//! trader's own deposit, and the limit that matters is the Vault's, which no
//! Quay key can loosen.
//!
//! Instruction tags, account orders and data layouts are in `ix` and above
//! each handler; records are in `state.rs`, the token movements in
//! `custody.rs`, the arithmetic in `math.rs`.

#![cfg_attr(target_os = "solana", no_std)]
#![deny(unsafe_code)]

pub mod custody;
pub mod error;
pub mod math;
pub mod state;

pub use error::QuayError;
pub use state::{Market, Position, Trader, Venue};

use bulkhead_core::floor::{program_programdata, programdata_header};
use custody::SYSTEM_PROGRAM;
use pinocchio::cpi::Seed;
use pinocchio::error::ProgramError;
use pinocchio::sysvars::{clock::Clock, Sysvar};
use pinocchio::{AccountView, Address, ProgramResult};
use state::{Quotes, CUSTODY_PLAIN, KIND_EVENT, KIND_PERP, MAX_POSITIONS, R, STATUS_OPEN};

include!(concat!(env!("OUT_DIR"), "/vault_id.rs"));

/// The Vault program this binary signs for. Set at build time
/// (`BULKHEAD_VAULT_ID`, default the devnet Vault), exactly as Harbor's is.
pub const VAULT_ID: Address = Address::new_from_array(VAULT_ID_BYTES);

/// `BPFLoaderUpgradeab1e11111111111111111111111`
const LOADER_V3: Address = Address::new_from_array([
    2, 168, 246, 145, 78, 136, 161, 176, 226, 16, 21, 62, 247, 99, 174, 43, 0, 194, 185, 61, 22,
    193, 36, 210, 192, 83, 122, 16, 4, 128, 0, 0,
]);

/// PDA seeds, all under Quay's program id.
pub mod seeds {
    /// Signs Vault CPIs; the Vault derives the same address as "this protocol".
    pub const CALLER: &[u8] = b"bulkhead-caller";
    pub const VENUE: &[u8] = b"venue";
    /// Then the market id, u16 little-endian.
    pub const MARKET: &[u8] = b"market";
    /// Then the owner's key.
    pub const TRADER: &[u8] = b"trader";
    /// Plain mode only: the token account whose authority is the venue PDA.
    pub const PLAIN_VAULT: &[u8] = b"plain-vault";
}

/// Instruction tags (the first data byte).
pub mod ix {
    pub const INIT: u8 = 0;
    pub const CREATE_MARKET: u8 = 1;
    pub const POST_PRICE: u8 = 2;
    pub const RESOLVE: u8 = 3;
    pub const DEPOSIT: u8 = 4;
    pub const WITHDRAW: u8 = 5;
    pub const TRADE: u8 = 6;
    pub const SETTLE: u8 = 7;
    pub const LIQUIDATE: u8 = 8;
    pub const SET_BUDGET: u8 = 9;
    pub const SET_KEYS: u8 = 10;
    pub const ADMIN_PAYOUT: u8 = 11;
    pub const POOL_DEPOSIT: u8 = 12;
    pub const POOL_WITHDRAW: u8 = 13;
}

pub fn process_instruction(
    program_id: &Address,
    accounts: &mut [AccountView],
    data: &[u8],
) -> ProgramResult {
    let (&tag, args) = data.split_first().ok_or(QuayError::InvalidInstruction)?;
    match tag {
        ix::INIT => init(program_id, accounts, args),
        ix::CREATE_MARKET => create_market(program_id, accounts, args),
        ix::POST_PRICE => post_price(program_id, accounts, args),
        ix::RESOLVE => resolve(program_id, accounts, args),
        ix::DEPOSIT => deposit(program_id, accounts, args),
        ix::WITHDRAW => withdraw(program_id, accounts, args),
        ix::TRADE => trade(program_id, accounts, args),
        ix::SETTLE => settle(program_id, accounts, args),
        ix::LIQUIDATE => liquidate(program_id, accounts, args),
        ix::SET_BUDGET => set_budget(program_id, accounts, args),
        ix::SET_KEYS => set_keys(program_id, accounts, args),
        ix::ADMIN_PAYOUT => admin_payout(program_id, accounts, args),
        ix::POOL_DEPOSIT => pool_deposit(program_id, accounts, args),
        ix::POOL_WITHDRAW => pool_withdraw(program_id, accounts, args),
        _ => Err(QuayError::InvalidInstruction.into()),
    }
}

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

fn acc(accounts: &[AccountView], i: usize) -> Result<&AccountView, ProgramError> {
    accounts.get(i).ok_or(ProgramError::NotEnoughAccountKeys)
}

fn key(a: &AccountView) -> [u8; 32] {
    a.address().to_bytes()
}

fn now() -> Result<i64, ProgramError> {
    Ok(Clock::get()?.unix_timestamp)
}

fn require_signer(a: &AccountView) -> ProgramResult {
    if !a.is_signer() {
        return Err(QuayError::MissingSignature.into());
    }
    Ok(())
}

/// A signer holding the venue key `expected`; anyone else gets `wrong`.
fn require_key(a: &AccountView, expected: &[u8; 32], wrong: QuayError) -> ProgramResult {
    require_signer(a)?;
    if key(a) != *expected {
        return Err(wrong.into());
    }
    Ok(())
}

/// The accounts after `from`, or none.
fn rest(accounts: &[AccountView], from: usize) -> &[AccountView] {
    accounts.get(from..).unwrap_or(&[])
}

/// The `n` accounts starting at `from`.
fn tail(accounts: &[AccountView], from: usize, n: usize) -> Result<&[AccountView], ProgramError> {
    accounts
        .get(from..from + n)
        .ok_or(ProgramError::NotEnoughAccountKeys)
}

/// A record this program owns, decoded by `load`. Another program's account,
/// or this program's account of another kind, is `WrongAccountType`.
fn load<T>(
    program_id: &Address,
    a: &AccountView,
    load: fn(&[u8]) -> Result<T, QuayError>,
) -> Result<T, ProgramError> {
    if !a.owned_by(program_id) {
        return Err(QuayError::WrongAccountType.into());
    }
    let d = a.try_borrow()?;
    Ok(load(&d)?)
}

fn save(
    a: &mut AccountView,
    store: impl FnOnce(&mut [u8]) -> Result<(), QuayError>,
) -> ProgramResult {
    let mut d = a.try_borrow_mut()?;
    Ok(store(&mut d)?)
}

/// The venue, at its PDA re-derived with its stored bump.
fn load_venue(program_id: &Address, a: &AccountView) -> Result<Venue, ProgramError> {
    let v = load(program_id, a, Venue::load)?;
    if a.address() != &Address::derive_address(&[seeds::VENUE], Some(v.bump), program_id) {
        return Err(QuayError::WrongAddress.into());
    }
    Ok(v)
}

/// A market, at the PDA of its own id.
fn load_market(program_id: &Address, a: &AccountView) -> Result<Market, ProgramError> {
    let m = load(program_id, a, Market::load)?;
    let id = m.id.to_le_bytes();
    if a.address() != &Address::derive_address(&[seeds::MARKET, &id], Some(m.bump), program_id) {
        return Err(QuayError::WrongAddress.into());
    }
    Ok(m)
}

/// A trader account at the PDA of `owner`, recording `owner`. Another
/// trader's account in this slot is refused even though it is a valid PDA.
fn load_trader(
    program_id: &Address,
    a: &AccountView,
    owner: &[u8; 32],
) -> Result<Trader, ProgramError> {
    let t = load(program_id, a, Trader::load)?;
    let expected = Address::derive_address(&[seeds::TRADER, owner], Some(t.bump), program_id);
    if t.owner != *owner || a.address() != &expected {
        return Err(QuayError::WrongAddress.into());
    }
    Ok(t)
}

/// A trader account at the PDA of the owner it records (for instructions the
/// owner does not sign: settle, and the liquidated side of liquidate).
fn load_any_trader(program_id: &Address, a: &AccountView) -> Result<Trader, ProgramError> {
    let t = load(program_id, a, Trader::load)?;
    load_trader(program_id, a, &t.owner)
}

/// The quote of every open position, from one market account per open
/// position in slot order. The position on `known` (the market of a trade)
/// takes that quote and has no account in the list. A market account that is
/// not the market of its slot is `WrongMarket`. With `fresh_at`, every
/// market read must have a fresh price at that time (`StalePrice`).
fn quotes(
    program_id: &Address,
    t: &Trader,
    known: Option<(u16, state::Quote)>,
    markets: &[AccountView],
    fresh_at: Option<i64>,
) -> Result<Quotes, ProgramError> {
    let mut q: Quotes = [None; MAX_POSITIONS];
    let mut next = 0;
    for (i, p) in t.positions.iter().enumerate() {
        if p.size == 0 {
            continue;
        }
        if let Some((id, k)) = known {
            if p.market == id {
                q[i] = Some(k);
                continue;
            }
        }
        let a = markets
            .get(next)
            .ok_or(ProgramError::NotEnoughAccountKeys)?;
        next += 1;
        let m = load_market(program_id, a)?;
        if m.id != p.market {
            return Err(QuayError::WrongMarket.into());
        }
        if let Some(now_s) = fresh_at {
            if !fresh(&m, now_s) {
                return Err(QuayError::StalePrice.into());
            }
        }
        q[i] = Some(m.quote());
    }
    Ok(q)
}

/// Whether a market's price may be acted on now: `0 <= now - price_at <=
/// max_age_s`, the rule a trade and a liquidation share.
fn fresh(m: &Market, now_s: i64) -> bool {
    let age = now_s.saturating_sub(m.price_at);
    age >= 0 && age <= m.max_age_s as i64
}

/// Reports a payout: the outcome as return data (set last, as every CPI
/// clears it) and one `quay:paid` event naming the recipient's owner.
fn paid(owner: &[u8; 32], amount: u64, outcome: &custody::Outcome) -> ProgramResult {
    pinocchio::cpi::set_return_data(outcome);
    sys::event(&[b"quay:paid", owner, &amount.to_le_bytes(), outcome]);
    Ok(())
}

/// Amount and ticket nonce of a payout instruction.
fn amount_and_nonce(args: &[u8]) -> Result<(u64, u64), ProgramError> {
    let mut r = R::args(args, 16)?;
    let (amount, nonce) = (r.u64(), r.u64());
    if amount == 0 {
        return Err(QuayError::ZeroAmount.into());
    }
    Ok((amount, nonce))
}

fn amount_only(args: &[u8]) -> Result<u64, ProgramError> {
    let amount = R::args(args, 8)?.u64();
    if amount == 0 {
        return Err(QuayError::ZeroAmount.into());
    }
    Ok(amount)
}

// ---------------------------------------------------------------------------
// 0. init
// ---------------------------------------------------------------------------
// Accounts: 0 payer [s,w], 1 upgrade authority [s], 2 venue [w], 3 this
//           program's account, 4 its programdata, 5 mint, 6 system; plain
//           mode adds 7 plain vault [w], 8 token program.
// Data: admin, oracle, resolver, house (4 x 32), custody u8, pool_seed u64,
//       budget_max u64, budget_per_s u64.
fn init(program_id: &Address, accounts: &mut [AccountView], args: &[u8]) -> ProgramResult {
    let mut r = R::args(args, 32 * 4 + 1 + 8 * 3)?;
    let (admin, oracle, resolver, house) = (r.key(), r.key(), r.key(), r.key());
    let custody = r.u8();
    let (pool_seed, budget_max, budget_per_s) = (r.u64(), r.u64(), r.u64());
    if custody > CUSTODY_PLAIN {
        return Err(QuayError::InvalidInstruction.into());
    }
    let (payer, authority, venue, program, programdata, mint) = (
        acc(accounts, 0)?,
        acc(accounts, 1)?,
        acc(accounts, 2)?,
        acc(accounts, 3)?,
        acc(accounts, 4)?,
        acc(accounts, 5)?,
    );
    require_signer(payer)?;
    require_signer(authority)?;
    if acc(accounts, 6)?.address() != &SYSTEM_PROGRAM {
        return Err(QuayError::WrongAddress.into());
    }
    // Only the program's current upgrade authority picks the venue's keys
    // (as the Vault's `register_protocol` reads it). Whoever called first
    // would otherwise be the admin, oracle and resolver of the venue.
    if program.address() != program_id {
        return Err(QuayError::WrongAddress.into());
    }
    let mut authorized = false;
    if program.owned_by(&LOADER_V3) && programdata.owned_by(&LOADER_V3) {
        let p = program.try_borrow()?;
        let d = programdata.try_borrow()?;
        authorized = program_programdata(&p) == Some(key(programdata))
            && programdata_header(&d).and_then(|h| h.upgrade_authority) == Some(key(authority));
    }
    if !authorized {
        return Err(QuayError::NotUpgradeAuthority.into());
    }
    if !venue.is_data_empty() {
        return Err(QuayError::AlreadyInitialized.into());
    }
    let (venue_addr, bump) = Address::find_program_address(&[seeds::VENUE], program_id);
    if venue.address() != &venue_addr {
        return Err(QuayError::WrongAddress.into());
    }
    let decimals = custody::mint_decimals(mint)?;
    let (_, caller_bump) = Address::find_program_address(&[seeds::CALLER], program_id);
    let b = [bump];
    custody::create_pda(
        payer,
        venue,
        &[Seed::from(seeds::VENUE), Seed::from(&b)],
        Venue::LEN,
        program_id,
    )?;
    if custody == CUSTODY_PLAIN {
        custody::create_plain_vault(
            program_id,
            payer,
            acc(accounts, 7)?,
            mint,
            acc(accounts, 8)?,
            &venue_addr,
        )?;
    }
    let v = Venue {
        admin,
        oracle,
        resolver,
        house,
        mint: key(mint),
        custody,
        bump,
        caller_bump,
        decimals,
        market_count: 0,
        pool: pool_seed,
        collateral_total: 0,
        budget_max,
        budget_per_s,
        budget_left: budget_max,
        budget_at: now()?,
    };
    save(&mut accounts[2], |d| v.store(d))
}

// ---------------------------------------------------------------------------
// 1. create_market
// ---------------------------------------------------------------------------
// Accounts: 0 payer [s,w], 1 admin [s], 2 venue [w], 3 market [w], 4 system.
// Data: kind u8 (0 perp, 1 event), max_leverage u16, max_age_s u32.
fn create_market(program_id: &Address, accounts: &mut [AccountView], args: &[u8]) -> ProgramResult {
    let mut r = R::args(args, 1 + 2 + 4)?;
    let (kind, max_leverage, max_age_s) = (r.u8(), r.u16(), r.u32());
    let payer = acc(accounts, 0)?;
    require_signer(payer)?;
    let mut v = load_venue(program_id, acc(accounts, 2)?)?;
    require_key(acc(accounts, 1)?, &v.admin, QuayError::NotAdmin)?;
    if acc(accounts, 4)?.address() != &SYSTEM_PROGRAM {
        return Err(QuayError::WrongAddress.into());
    }
    // An event position is paid in full, so its leverage is never read.
    if kind > KIND_EVENT || (kind == KIND_PERP && max_leverage == 0) {
        return Err(QuayError::InvalidMarket.into());
    }
    let id = v.market_count;
    v.market_count = id.checked_add(1).ok_or(QuayError::Overflow)?;
    let idb = id.to_le_bytes();
    let market = acc(accounts, 3)?;
    let (addr, bump) = Address::find_program_address(&[seeds::MARKET, &idb], program_id);
    if market.address() != &addr {
        return Err(QuayError::WrongAddress.into());
    }
    let b = [bump];
    custody::create_pda(
        payer,
        market,
        &[Seed::from(seeds::MARKET), Seed::from(&idb), Seed::from(&b)],
        Market::LEN,
        program_id,
    )?;
    let m = Market {
        id,
        kind,
        status: STATUS_OPEN,
        max_leverage,
        bump,
        max_age_s,
        price: 0,
        price_at: 0,
    };
    save(&mut accounts[3], |d| m.store(d))?;
    save(&mut accounts[2], |d| v.store(d))
}

// ---------------------------------------------------------------------------
// 2. post_price
// ---------------------------------------------------------------------------
// Accounts: 0 oracle [s], 1 venue, 2 market [w].
// Data: price u64, at i64.
fn post_price(program_id: &Address, accounts: &mut [AccountView], args: &[u8]) -> ProgramResult {
    let mut r = R::args(args, 16)?;
    let (price, at) = (r.u64(), r.i64());
    let v = load_venue(program_id, acc(accounts, 1)?)?;
    require_key(acc(accounts, 0)?, &v.oracle, QuayError::NotOracle)?;
    let mut m = load_market(program_id, acc(accounts, 2)?)?;
    if m.status != STATUS_OPEN {
        return Err(QuayError::MarketResolved.into());
    }
    // Never a price from the future (it would stay fresh for longer than
    // `max_age_s`); always strictly newer than the last, so a false price
    // cannot replace a true one under the same or an older timestamp; and
    // recent when posted, so it cannot arrive already past its age and be
    // judged by a timestamp nobody saw at the time.
    let now_s = now()?;
    if at > now_s {
        return Err(QuayError::PriceInFuture.into());
    }
    if at <= m.price_at {
        return Err(QuayError::PriceOutOfOrder.into());
    }
    if now_s - at > m.max_age_s as i64 {
        return Err(QuayError::StalePrice.into());
    }
    if !state::valid_price(m.kind, price) {
        return Err(QuayError::InvalidPrice.into());
    }
    m.price = price;
    m.price_at = at;
    save(&mut accounts[2], |d| m.store(d))
}

// ---------------------------------------------------------------------------
// 3. resolve
// ---------------------------------------------------------------------------
// Accounts: 0 resolver [s], 1 venue, 2 market [w].
// Data: outcome u8 (0 no, 1 yes).
fn resolve(program_id: &Address, accounts: &mut [AccountView], args: &[u8]) -> ProgramResult {
    let outcome = R::args(args, 1)?.u8();
    if outcome > 1 {
        return Err(QuayError::InvalidInstruction.into());
    }
    let v = load_venue(program_id, acc(accounts, 1)?)?;
    require_key(acc(accounts, 0)?, &v.resolver, QuayError::NotResolver)?;
    let mut m = load_market(program_id, acc(accounts, 2)?)?;
    if m.kind != KIND_EVENT {
        return Err(QuayError::NotEventMarket.into());
    }
    if m.status != STATUS_OPEN {
        return Err(QuayError::MarketResolved.into());
    }
    m.status = state::STATUS_RESOLVED;
    m.price = if outcome == 1 { math::ONE } else { 0 };
    m.price_at = now()?;
    save(&mut accounts[2], |d| m.store(d))
}

// ---------------------------------------------------------------------------
// 4. deposit
// ---------------------------------------------------------------------------
// Accounts: 0 owner [s,w], 1 venue [w], 2 trader [w], then the deposit tail
//           (custody.rs). The owner signs as the source token account's
//           authority and pays for its trader account on first use.
// Data: amount u64.
fn deposit(program_id: &Address, accounts: &mut [AccountView], args: &[u8]) -> ProgramResult {
    let amount = amount_only(args)?;
    let owner = acc(accounts, 0)?;
    require_signer(owner)?;
    let owner_key = key(owner);
    let mut v = load_venue(program_id, acc(accounts, 1)?)?;
    let trader = acc(accounts, 2)?;
    let mut t = if trader.is_data_empty() {
        let (addr, bump) = Address::find_program_address(&[seeds::TRADER, &owner_key], program_id);
        if trader.address() != &addr {
            return Err(QuayError::WrongAddress.into());
        }
        let b = [bump];
        custody::create_pda(
            owner,
            trader,
            &[
                Seed::from(seeds::TRADER),
                Seed::from(&owner_key),
                Seed::from(&b),
            ],
            Trader::LEN,
            program_id,
        )?;
        Trader::new(owner_key, bump)
    } else {
        load_trader(program_id, trader, &owner_key)?
    };
    let tl = custody::deposit_len(v.custody);
    let received = custody::deposit(program_id, &v, owner, tail(accounts, 3, tl)?, amount)?;
    v.credit_collateral(&mut t, received)?;
    save(&mut accounts[2], |d| t.store(d))?;
    save(&mut accounts[1], |d| v.store(d))
}

// ---------------------------------------------------------------------------
// 5. withdraw
// ---------------------------------------------------------------------------
// Accounts: 0 owner [s,w], 1 venue [w], 2 trader [w], then the payout tail
//           (custody.rs), then one market account per open position, in
//           slot order.
// Data: amount u64, nonce u64 (the Vault ticket's, if part is queued).
fn withdraw(program_id: &Address, accounts: &mut [AccountView], args: &[u8]) -> ProgramResult {
    let (amount, nonce) = amount_and_nonce(args)?;
    let owner = acc(accounts, 0)?;
    require_signer(owner)?;
    let owner_key = key(owner);
    let mut v = load_venue(program_id, acc(accounts, 1)?)?;
    let mut t = load_trader(program_id, acc(accounts, 2)?, &owner_key)?;
    let tl = custody::payout_len(v.custody);
    let pay_tail = tail(accounts, 3, tl)?;
    // A trader is paid only into an account the trader controls.
    if custody::recipient_owner(v.custody, pay_tail)? != owner_key {
        return Err(QuayError::RecipientNotOwned.into());
    }
    let q = quotes(program_id, &t, None, rest(accounts, 3 + tl), None)?;
    if amount > state::free_collateral(&t, &q)? {
        return Err(QuayError::InsufficientCollateral.into());
    }
    v.spend_budget(amount, now()?)?;
    // The full amount leaves the books before anything is paid: a part the
    // Vault queues belongs to the trader's ticket, not to the venue.
    v.debit_collateral(&mut t, amount)?;
    save(&mut accounts[2], |d| t.store(d))?;
    save(&mut accounts[1], |d| v.store(d))?;
    let outcome = custody::payout(
        program_id,
        &v,
        &accounts[1],
        &accounts[0],
        tail(accounts, 3, tl)?,
        amount,
        nonce,
    )?;
    paid(&owner_key, amount, &outcome)
}

// ---------------------------------------------------------------------------
// 6. trade
// ---------------------------------------------------------------------------
// Accounts: 0 owner [s], 1 venue [w], 2 trader [w], 3 market, then a market
//           account for every other open position, in slot order.
// Data: delta i64 (non-zero; long above zero).
fn trade(program_id: &Address, accounts: &mut [AccountView], args: &[u8]) -> ProgramResult {
    let delta = R::args(args, 8)?.i64();
    if delta == 0 {
        return Err(QuayError::InvalidInstruction.into());
    }
    let owner = acc(accounts, 0)?;
    require_signer(owner)?;
    let mut v = load_venue(program_id, acc(accounts, 1)?)?;
    let mut t = load_trader(program_id, acc(accounts, 2)?, &key(owner))?;
    let m = load_market(program_id, acc(accounts, 3)?)?;
    if m.status != STATUS_OPEN {
        return Err(QuayError::MarketResolved.into());
    }
    // A trade happens at the market's price only while it is fresh. A price
    // stamped in the future cannot be stored, so the age is never negative.
    if !fresh(&m, now()?) {
        return Err(QuayError::StalePrice.into());
    }
    let needs_margin = state::trade(&mut v, &mut t, m.id, m.price, delta)?;
    if needs_margin {
        let q = quotes(
            program_id,
            &t,
            Some((m.id, m.quote())),
            rest(accounts, 4),
            None,
        )?;
        if !state::margin_ok(&t, &q)? {
            return Err(QuayError::InsufficientMargin.into());
        }
    }
    save(&mut accounts[2], |d| t.store(d))?;
    save(&mut accounts[1], |d| v.store(d))
}

// ---------------------------------------------------------------------------
// 7. settle (anyone)
// ---------------------------------------------------------------------------
// Accounts: 0 venue [w], 1 trader [w], 2 market.
// Data: none.
fn settle(program_id: &Address, accounts: &mut [AccountView], args: &[u8]) -> ProgramResult {
    R::args(args, 0)?;
    let mut v = load_venue(program_id, acc(accounts, 0)?)?;
    let mut t = load_any_trader(program_id, acc(accounts, 1)?)?;
    let m = load_market(program_id, acc(accounts, 2)?)?;
    if m.status == STATUS_OPEN {
        return Err(QuayError::MarketOpen.into());
    }
    let slot = t.slot_of(m.id).ok_or(QuayError::NoPosition)?;
    state::close_slot(&mut v, &mut t, slot, m.price)?;
    save(&mut accounts[1], |d| t.store(d))?;
    save(&mut accounts[0], |d| v.store(d))
}

// ---------------------------------------------------------------------------
// 8. liquidate
// ---------------------------------------------------------------------------
// Accounts: 0 liquidator [s], 1 venue [w], 2 trader [w], 3 the liquidator's
//           trader account [w], then a market account for each of the
//           trader's open positions, in slot order.
// Data: none.
fn liquidate(program_id: &Address, accounts: &mut [AccountView], args: &[u8]) -> ProgramResult {
    R::args(args, 0)?;
    let liquidator = acc(accounts, 0)?;
    require_signer(liquidator)?;
    let liquidator_key = key(liquidator);
    let mut v = load_venue(program_id, acc(accounts, 1)?)?;
    let mut t = load_any_trader(program_id, acc(accounts, 2)?)?;
    // A trader who could liquidate itself would collect its own fee from the
    // closing of positions it chose to let fall.
    if t.owner == liquidator_key {
        return Err(QuayError::SelfLiquidation.into());
    }
    let mut l = load_trader(program_id, acc(accounts, 3)?, &liquidator_key)?;
    // Nobody is liquidated at a stale price: every position closes at its
    // market's price, and that price decides whether it may.
    let q = quotes(program_id, &t, None, rest(accounts, 4), Some(now()?))?;
    if !state::liquidatable(&t, &q)? {
        return Err(QuayError::Healthy.into());
    }
    let mut closed = 0u64;
    for (i, quote) in q.iter().enumerate() {
        if let Some(quote) = quote {
            let n = state::close_slot(&mut v, &mut t, i, quote.price)?;
            closed = closed.checked_add(n).ok_or(QuayError::Overflow)?;
        }
    }
    // The fee moves between two traders' collateral: the total is unchanged.
    let fee = state::liquidation_fee(closed, t.collateral);
    t.collateral -= fee;
    l.collateral = l.collateral.checked_add(fee).ok_or(QuayError::Overflow)?;
    save(&mut accounts[2], |d| t.store(d))?;
    save(&mut accounts[3], |d| l.store(d))?;
    save(&mut accounts[1], |d| v.store(d))
}

// ---------------------------------------------------------------------------
// 9. set_budget, 10. set_keys
// ---------------------------------------------------------------------------
// Accounts: 0 admin [s], 1 venue [w].
// Data: set_budget: budget_max u64, budget_per_s u64. set_keys: admin,
//       oracle, resolver (3 x 32).
//
// Both apply at once: this is the venue's own, admin-set limit, and the
// admin's own keys. A stolen admin key changes them in the same transaction
// as its payout. That is what the venues that were drained could do too.
fn set_budget(program_id: &Address, accounts: &mut [AccountView], args: &[u8]) -> ProgramResult {
    let mut r = R::args(args, 16)?;
    let (budget_max, budget_per_s) = (r.u64(), r.u64());
    let mut v = load_venue(program_id, acc(accounts, 1)?)?;
    require_key(acc(accounts, 0)?, &v.admin, QuayError::NotAdmin)?;
    v.budget_max = budget_max;
    v.budget_per_s = budget_per_s;
    v.budget_left = budget_max;
    v.budget_at = now()?;
    save(&mut accounts[1], |d| v.store(d))
}

fn set_keys(program_id: &Address, accounts: &mut [AccountView], args: &[u8]) -> ProgramResult {
    let mut r = R::args(args, 32 * 3)?;
    let (admin, oracle, resolver) = (r.key(), r.key(), r.key());
    let mut v = load_venue(program_id, acc(accounts, 1)?)?;
    require_key(acc(accounts, 0)?, &v.admin, QuayError::NotAdmin)?;
    v.admin = admin;
    v.oracle = oracle;
    v.resolver = resolver;
    save(&mut accounts[1], |d| v.store(d))
}

// ---------------------------------------------------------------------------
// 11. admin_payout
// ---------------------------------------------------------------------------
// Accounts: 0 admin [s,w], 1 venue [w], then the payout tail (custody.rs).
// Data: amount u64, nonce u64.
//
// Pays any recipient from the treasury. This is the power a stolen admin key
// has; the venue's own budget applies, and the admin can lift it.
fn admin_payout(program_id: &Address, accounts: &mut [AccountView], args: &[u8]) -> ProgramResult {
    let (amount, nonce) = amount_and_nonce(args)?;
    let mut v = load_venue(program_id, acc(accounts, 1)?)?;
    require_key(acc(accounts, 0)?, &v.admin, QuayError::NotAdmin)?;
    let tl = custody::payout_len(v.custody);
    let recipient = custody::recipient_owner(v.custody, tail(accounts, 2, tl)?)?;
    v.spend_budget(amount, now()?)?;
    v.pool = v.pool.saturating_sub(amount);
    save(&mut accounts[1], |d| v.store(d))?;
    let outcome = custody::payout(
        program_id,
        &v,
        &accounts[1],
        &accounts[0],
        tail(accounts, 2, tl)?,
        amount,
        nonce,
    )?;
    paid(&recipient, amount, &outcome)
}

// ---------------------------------------------------------------------------
// 12. pool_deposit, 13. pool_withdraw (the house)
// ---------------------------------------------------------------------------
// Accounts: 0 house [s,w], 1 venue [w], then the deposit (12) or payout (13)
//           tail (custody.rs).
// Data: pool_deposit: amount u64. pool_withdraw: amount u64, nonce u64.
fn pool_deposit(program_id: &Address, accounts: &mut [AccountView], args: &[u8]) -> ProgramResult {
    let amount = amount_only(args)?;
    let mut v = load_venue(program_id, acc(accounts, 1)?)?;
    require_key(acc(accounts, 0)?, &v.house, QuayError::NotHouse)?;
    let tl = custody::deposit_len(v.custody);
    let received = custody::deposit(program_id, &v, &accounts[0], tail(accounts, 2, tl)?, amount)?;
    v.pool = v.pool.checked_add(received).ok_or(QuayError::Overflow)?;
    save(&mut accounts[1], |d| v.store(d))
}

fn pool_withdraw(program_id: &Address, accounts: &mut [AccountView], args: &[u8]) -> ProgramResult {
    let (amount, nonce) = amount_and_nonce(args)?;
    let mut v = load_venue(program_id, acc(accounts, 1)?)?;
    let house = v.house;
    require_key(acc(accounts, 0)?, &house, QuayError::NotHouse)?;
    let tl = custody::payout_len(v.custody);
    if custody::recipient_owner(v.custody, tail(accounts, 2, tl)?)? != house {
        return Err(QuayError::RecipientNotOwned.into());
    }
    if amount > v.pool {
        return Err(QuayError::PoolExhausted.into());
    }
    v.spend_budget(amount, now()?)?;
    v.pool -= amount;
    save(&mut accounts[1], |d| v.store(d))?;
    let outcome = custody::payout(
        program_id,
        &v,
        &accounts[1],
        &accounts[0],
        tail(accounts, 2, tl)?,
        amount,
        nonce,
    )?;
    paid(&house, amount, &outcome)
}

/// The one runtime syscall Quay calls directly: structured events ("Program
/// data: <base64>"), as the Vault emits them. The only `unsafe` in Quay.
mod sys {
    #![allow(unsafe_code)]

    pub fn event(fields: &[&[u8]; 4]) {
        #[cfg(target_os = "solana")]
        unsafe {
            pinocchio::syscalls::sol_log_data(fields.as_ptr() as *const u8, fields.len() as u64);
        }
        #[cfg(not(target_os = "solana"))]
        let _ = fields;
    }
}

#[cfg(not(feature = "no-entrypoint"))]
pinocchio::program_entrypoint!(process_instruction);
#[cfg(not(feature = "no-entrypoint"))]
pinocchio::no_allocator!();
#[cfg(not(feature = "no-entrypoint"))]
pinocchio::nostd_panic_handler!();
