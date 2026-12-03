//! Account layouts and the venue's booking rules.
//!
//! Each record is a fixed little-endian layout with an 8-byte discriminator,
//! read and written field by field (no casts), in the order listed. The
//! booking rules below (realize, trade, margins, budget) are pure functions of
//! these records and the market prices, so the host tests at the end of this
//! file exercise exactly the code the program runs.

use crate::error::QuayError;
use crate::math::{self, Kind, ONE};

/// The most positions one trader may hold at once.
pub const MAX_POSITIONS: usize = 4;

// ---------------------------------------------------------------------------
// Codec
// ---------------------------------------------------------------------------

/// Reads a record or instruction data front to back.
pub struct R<'a> {
    d: &'a [u8],
    o: usize,
}

impl<'a> R<'a> {
    /// A record: exactly `len` bytes starting with `disc`.
    pub fn record(d: &'a [u8], disc: &[u8; 8], len: usize) -> Result<R<'a>, QuayError> {
        if d.len() != len || d[..8] != *disc {
            return Err(QuayError::WrongAccountType);
        }
        Ok(R { d, o: 8 })
    }
    /// Instruction data of exactly `len` bytes. A client built against another
    /// layout fails here instead of being read at the wrong offsets.
    pub fn args(d: &'a [u8], len: usize) -> Result<R<'a>, QuayError> {
        if d.len() != len {
            return Err(QuayError::InvalidInstruction);
        }
        Ok(R { d, o: 0 })
    }
    fn take<const N: usize>(&mut self) -> [u8; N] {
        // Every caller checked the length up front, so this never fails.
        let mut b = [0u8; N];
        b.copy_from_slice(&self.d[self.o..self.o + N]);
        self.o += N;
        b
    }
    pub fn skip(&mut self, n: usize) {
        self.o += n;
    }
    pub fn u8(&mut self) -> u8 {
        self.take::<1>()[0]
    }
    pub fn u16(&mut self) -> u16 {
        u16::from_le_bytes(self.take())
    }
    pub fn u32(&mut self) -> u32 {
        u32::from_le_bytes(self.take())
    }
    pub fn u64(&mut self) -> u64 {
        u64::from_le_bytes(self.take())
    }
    pub fn i64(&mut self) -> i64 {
        i64::from_le_bytes(self.take())
    }
    pub fn key(&mut self) -> [u8; 32] {
        self.take()
    }
}

/// Writes a record front to back, discriminator first.
pub struct W<'a> {
    d: &'a mut [u8],
    o: usize,
}

impl<'a> W<'a> {
    pub fn record(d: &'a mut [u8], disc: &[u8; 8], len: usize) -> Result<W<'a>, QuayError> {
        if d.len() != len {
            return Err(QuayError::WrongAccountType);
        }
        d[..8].copy_from_slice(disc);
        Ok(W { d, o: 8 })
    }
    fn put(&mut self, b: &[u8]) {
        self.d[self.o..self.o + b.len()].copy_from_slice(b);
        self.o += b.len();
    }
    pub fn zeros(&mut self, n: usize) {
        for _ in 0..n {
            self.put(&[0]);
        }
    }
    pub fn u8(&mut self, v: u8) {
        self.put(&[v]);
    }
    pub fn u16(&mut self, v: u16) {
        self.put(&v.to_le_bytes());
    }
    pub fn u32(&mut self, v: u32) {
        self.put(&v.to_le_bytes());
    }
    pub fn u64(&mut self, v: u64) {
        self.put(&v.to_le_bytes());
    }
    pub fn i64(&mut self, v: i64) {
        self.put(&v.to_le_bytes());
    }
    pub fn key(&mut self, v: &[u8; 32]) {
        self.put(v);
    }
}

// ---------------------------------------------------------------------------
// Venue: ["venue"]
// ---------------------------------------------------------------------------

pub const CUSTODY_BULKHEAD: u8 = 0;
pub const CUSTODY_PLAIN: u8 = 1;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Venue {
    pub admin: [u8; 32],
    pub oracle: [u8; 32],
    pub resolver: [u8; 32],
    pub house: [u8; 32],
    pub mint: [u8; 32],
    /// 0: every token is in a Bulkhead vault. 1: in the venue's own token account.
    pub custody: u8,
    pub bump: u8,
    /// Of the caller PDA `["bulkhead-caller"]`, found at `init`.
    pub caller_bump: u8,
    pub decimals: u8,
    pub market_count: u16,
    /// The house's equity: what the pool can still pay as profit.
    pub pool: u64,
    /// The sum of every trader's collateral.
    pub collateral_total: u64,
    pub budget_max: u64,
    pub budget_per_s: u64,
    pub budget_left: u64,
    pub budget_at: i64,
}

impl Venue {
    pub const DISC: [u8; 8] = *b"QUAYVEN1";
    pub const LEN: usize = 8 + 32 * 5 + 4 + 2 + 2 + 8 * 6;

    pub fn load(d: &[u8]) -> Result<Venue, QuayError> {
        let mut r = R::record(d, &Self::DISC, Self::LEN)?;
        let v = Venue {
            admin: r.key(),
            oracle: r.key(),
            resolver: r.key(),
            house: r.key(),
            mint: r.key(),
            custody: r.u8(),
            bump: r.u8(),
            caller_bump: r.u8(),
            decimals: r.u8(),
            market_count: r.u16(),
            pool: {
                r.skip(2);
                r.u64()
            },
            collateral_total: r.u64(),
            budget_max: r.u64(),
            budget_per_s: r.u64(),
            budget_left: r.u64(),
            budget_at: r.i64(),
        };
        Ok(v)
    }

    pub fn store(&self, d: &mut [u8]) -> Result<(), QuayError> {
        let mut w = W::record(d, &Self::DISC, Self::LEN)?;
        w.key(&self.admin);
        w.key(&self.oracle);
        w.key(&self.resolver);
        w.key(&self.house);
        w.key(&self.mint);
        w.u8(self.custody);
        w.u8(self.bump);
        w.u8(self.caller_bump);
        w.u8(self.decimals);
        w.u16(self.market_count);
        w.zeros(2);
        w.u64(self.pool);
        w.u64(self.collateral_total);
        w.u64(self.budget_max);
        w.u64(self.budget_per_s);
        w.u64(self.budget_left);
        w.i64(self.budget_at);
        Ok(())
    }

    /// The venue's own withdrawal budget, applied to every payout in both
    /// custody modes. `budget_max = u64::MAX` is "no budget": nothing is
    /// counted, so lowering it later starts from a full budget.
    pub fn spend_budget(&mut self, amount: u64, now_s: i64) -> Result<(), QuayError> {
        if self.budget_max == u64::MAX {
            return Ok(());
        }
        let left = math::refill(
            self.budget_left,
            self.budget_max,
            self.budget_per_s,
            self.budget_at,
            now_s,
        );
        if amount > left {
            return Err(QuayError::BudgetExhausted);
        }
        self.budget_left = left - amount;
        self.budget_at = now_s;
        Ok(())
    }

    /// Adds tokens that arrived for a trader to the books.
    pub fn credit_collateral(&mut self, t: &mut Trader, received: u64) -> Result<(), QuayError> {
        t.collateral = t
            .collateral
            .checked_add(received)
            .ok_or(QuayError::Overflow)?;
        self.collateral_total = self
            .collateral_total
            .checked_add(received)
            .ok_or(QuayError::Overflow)?;
        Ok(())
    }

    /// Takes a payout off the books in full, before it is paid: a part the
    /// Vault queues is already the recipient's, not the venue's.
    pub fn debit_collateral(&mut self, t: &mut Trader, amount: u64) -> Result<(), QuayError> {
        t.collateral = t
            .collateral
            .checked_sub(amount)
            .ok_or(QuayError::InsufficientCollateral)?;
        self.collateral_total = self
            .collateral_total
            .checked_sub(amount)
            .ok_or(QuayError::Overflow)?;
        Ok(())
    }
}

// ---------------------------------------------------------------------------
// Market: ["market", id u16 le]
// ---------------------------------------------------------------------------

pub const KIND_PERP: u8 = 0;
pub const KIND_EVENT: u8 = 1;
pub const STATUS_OPEN: u8 = 0;
pub const STATUS_RESOLVED: u8 = 1;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Market {
    pub id: u16,
    pub kind: u8,
    pub status: u8,
    pub max_leverage: u16,
    pub bump: u8,
    pub max_age_s: u32,
    pub price: u64,
    pub price_at: i64,
}

impl Market {
    pub const DISC: [u8; 8] = *b"QUAYMKT1";
    pub const LEN: usize = 8 + 2 + 1 + 1 + 2 + 1 + 1 + 4 + 4 + 8 + 8;

    pub fn load(d: &[u8]) -> Result<Market, QuayError> {
        let mut r = R::record(d, &Self::DISC, Self::LEN)?;
        let id = r.u16();
        let kind = r.u8();
        let status = r.u8();
        let max_leverage = r.u16();
        let bump = r.u8();
        r.skip(1);
        let max_age_s = r.u32();
        r.skip(4);
        Ok(Market {
            id,
            kind,
            status,
            max_leverage,
            bump,
            max_age_s,
            price: r.u64(),
            price_at: r.i64(),
        })
    }

    pub fn store(&self, d: &mut [u8]) -> Result<(), QuayError> {
        let mut w = W::record(d, &Self::DISC, Self::LEN)?;
        w.u16(self.id);
        w.u8(self.kind);
        w.u8(self.status);
        w.u16(self.max_leverage);
        w.u8(self.bump);
        w.zeros(1);
        w.u32(self.max_age_s);
        w.zeros(4);
        w.u64(self.price);
        w.i64(self.price_at);
        Ok(())
    }

    pub fn math_kind(&self) -> Kind {
        if self.kind == KIND_EVENT {
            Kind::Event
        } else {
            Kind::Perp
        }
    }

    /// What the margin rules need from this market: its last price, whatever
    /// its age.
    pub fn quote(&self) -> Quote {
        Quote {
            kind: self.math_kind(),
            max_leverage: self.max_leverage,
            price: self.price,
        }
    }
}

// ---------------------------------------------------------------------------
// Trader: ["trader", owner]
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Position {
    pub market: u16,
    /// Millionths of a unit; long above zero. 0 is an empty slot.
    pub size: i64,
    pub entry: u64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Trader {
    pub owner: [u8; 32],
    pub collateral: u64,
    pub bump: u8,
    pub positions: [Position; MAX_POSITIONS],
}

impl Trader {
    pub const DISC: [u8; 8] = *b"QUAYTRD1";
    pub const LEN: usize = 8 + 32 + 8 + 1 + 7 + 24 * MAX_POSITIONS;

    pub fn new(owner: [u8; 32], bump: u8) -> Trader {
        Trader {
            owner,
            collateral: 0,
            bump,
            positions: [Position::default(); MAX_POSITIONS],
        }
    }

    pub fn load(d: &[u8]) -> Result<Trader, QuayError> {
        let mut r = R::record(d, &Self::DISC, Self::LEN)?;
        let owner = r.key();
        let collateral = r.u64();
        let bump = r.u8();
        r.skip(7);
        let mut positions = [Position::default(); MAX_POSITIONS];
        for p in positions.iter_mut() {
            let market = r.u16();
            r.skip(6);
            *p = Position {
                market,
                size: r.i64(),
                entry: r.u64(),
            };
        }
        Ok(Trader {
            owner,
            collateral,
            bump,
            positions,
        })
    }

    pub fn store(&self, d: &mut [u8]) -> Result<(), QuayError> {
        let mut w = W::record(d, &Self::DISC, Self::LEN)?;
        w.key(&self.owner);
        w.u64(self.collateral);
        w.u8(self.bump);
        w.zeros(7);
        for p in &self.positions {
            w.u16(p.market);
            w.zeros(6);
            w.i64(p.size);
            w.u64(p.entry);
        }
        Ok(())
    }

    /// The slot holding an open position on `market`.
    pub fn slot_of(&self, market: u16) -> Option<usize> {
        self.positions
            .iter()
            .position(|p| p.size != 0 && p.market == market)
    }

    pub fn open_count(&self) -> usize {
        self.positions.iter().filter(|p| p.size != 0).count()
    }
}

// ---------------------------------------------------------------------------
// Booking rules (spec §7), shared by trade, settle, liquidate and withdraw
// ---------------------------------------------------------------------------

/// A market's terms and last price, as the margin rules read them.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Quote {
    pub kind: Kind,
    pub max_leverage: u16,
    pub price: u64,
}

/// One quote per position slot, `None` for an empty slot.
pub type Quotes = [Option<Quote>; MAX_POSITIONS];

/// Moves a realized profit or loss between the pool and the trader.
///
/// A profit needs the pool to hold it: the pool is the only thing that pays.
/// A loss is taken from the trader's collateral as far as it goes; what the
/// trader cannot cover is the pool's bad debt and is not booked anywhere else,
/// so no account ever goes below zero.
pub fn realize(venue: &mut Venue, t: &mut Trader, r: i64) -> Result<(), QuayError> {
    if r >= 0 {
        let r = r as u64;
        if venue.pool < r {
            return Err(QuayError::PoolExhausted);
        }
        venue.pool -= r;
        venue.credit_collateral(t, r)
    } else {
        let loss = r.unsigned_abs().min(t.collateral);
        t.collateral -= loss;
        venue.collateral_total = venue
            .collateral_total
            .checked_sub(loss)
            .ok_or(QuayError::Overflow)?;
        venue.pool = venue.pool.checked_add(loss).ok_or(QuayError::Overflow)?;
        Ok(())
    }
}

/// Closes the whole position in `slot` at `price`, realizing its profit or
/// loss. Returns its notional at that price (what a liquidation fee is on).
pub fn close_slot(
    venue: &mut Venue,
    t: &mut Trader,
    slot: usize,
    price: u64,
) -> Result<u64, QuayError> {
    let p = t.positions[slot];
    let r =
        math::pnl(p.size > 0, p.size.unsigned_abs(), p.entry, price).ok_or(QuayError::Overflow)?;
    realize(venue, t, r)?;
    t.positions[slot] = Position::default();
    math::notional(p.size, price).ok_or(QuayError::Overflow)
}

/// Applies `delta` on `market` at `price` (spec §7 steps 1 to 3). Returns
/// whether the trade opened, grew or flipped a position, which is when the
/// margin check of step 4 applies; a trade that only reduces never needs it.
pub fn trade(
    venue: &mut Venue,
    t: &mut Trader,
    market: u16,
    price: u64,
    delta: i64,
) -> Result<bool, QuayError> {
    if delta == 0 {
        return Err(QuayError::InvalidInstruction);
    }
    let slot = match t.slot_of(market) {
        Some(i) => i,
        None => t
            .positions
            .iter()
            .position(|p| p.size == 0)
            .ok_or(QuayError::TooManyPositions)?,
    };
    let Position {
        size: s0,
        entry: e0,
        ..
    } = t.positions[slot];
    let s1 = s0.checked_add(delta).ok_or(QuayError::Overflow)?;
    let reduces = s0 != 0 && (s0 > 0) != (delta > 0);
    if reduces {
        let closed = delta.unsigned_abs().min(s0.unsigned_abs());
        let r = math::pnl(s0 > 0, closed, e0, price).ok_or(QuayError::Overflow)?;
        realize(venue, t, r)?;
    }
    let flipped = s0 != 0 && s1 != 0 && (s0 > 0) != (s1 > 0);
    let (entry, needs_margin) = if s1 == 0 {
        (0, false)
    } else if s0 == 0 || flipped {
        (price, true)
    } else if reduces {
        (e0, false)
    } else {
        let e = math::blended_entry(s0 > 0, s0.unsigned_abs(), e0, delta.unsigned_abs(), price)
            .ok_or(QuayError::Overflow)?;
        (e, true)
    };
    t.positions[slot] = if s1 == 0 {
        Position::default()
    } else {
        Position {
            market,
            size: s1,
            entry,
        }
    };
    Ok(needs_margin)
}

fn quote_of(quotes: &Quotes, slot: usize) -> Result<Quote, QuayError> {
    quotes[slot].ok_or(QuayError::WrongMarket)
}

/// Collateral plus the unrealized profit and loss of every open position at
/// its market's last price. Negative when losses exceed the collateral.
pub fn equity(t: &Trader, quotes: &Quotes) -> Result<i128, QuayError> {
    let mut e = t.collateral as i128;
    for (i, p) in t.positions.iter().enumerate() {
        if p.size == 0 {
            continue;
        }
        let q = quote_of(quotes, i)?;
        let r = math::pnl(p.size > 0, p.size.unsigned_abs(), p.entry, q.price)
            .ok_or(QuayError::Overflow)?;
        e = e.checked_add(r as i128).ok_or(QuayError::Overflow)?;
    }
    Ok(e)
}

/// The sum of the open positions' initial (or maintenance) margins.
pub fn required(t: &Trader, quotes: &Quotes, maintenance: bool) -> Result<u128, QuayError> {
    let mut sum = 0u128;
    for (i, p) in t.positions.iter().enumerate() {
        if p.size == 0 {
            continue;
        }
        let q = quote_of(quotes, i)?;
        let m = if maintenance {
            math::maintenance_margin(q.kind, p.size, q.price, q.max_leverage)
        } else {
            math::initial_margin(q.kind, p.size, q.price, q.max_leverage)
        }
        .ok_or(QuayError::Overflow)?;
        sum = sum.checked_add(m as u128).ok_or(QuayError::Overflow)?;
    }
    Ok(sum)
}

/// Whether equity covers the initial margin of every open position.
pub fn margin_ok(t: &Trader, quotes: &Quotes) -> Result<bool, QuayError> {
    Ok(equity(t, quotes)? >= required(t, quotes, false)? as i128)
}

/// What a trader may withdraw: `min(collateral, equity - initial margins)`,
/// or 0 when equity is short. Unrealized profit supports margin but is never
/// paid out before it is realized.
pub fn free_collateral(t: &Trader, quotes: &Quotes) -> Result<u64, QuayError> {
    let surplus = equity(t, quotes)? - required(t, quotes, false)? as i128;
    if surplus <= 0 {
        return Ok(0);
    }
    Ok((surplus.min(t.collateral as i128)) as u64)
}

/// Below its maintenance margin a trader may be liquidated.
pub fn liquidatable(t: &Trader, quotes: &Quotes) -> Result<bool, QuayError> {
    Ok(equity(t, quotes)? < required(t, quotes, true)? as i128)
}

/// The liquidator's fee: 1% of the closed notional, rounded down, at most
/// what the trader has left.
pub fn liquidation_fee(closed_notional: u64, collateral_left: u64) -> u64 {
    (closed_notional / 100).min(collateral_left)
}

/// An event price is a probability: within `0..=ONE`.
pub fn valid_price(kind: u8, price: u64) -> bool {
    if kind == KIND_EVENT {
        price <= ONE
    } else {
        price > 0
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn venue(pool: u64) -> Venue {
        Venue {
            admin: [1; 32],
            oracle: [2; 32],
            resolver: [3; 32],
            house: [4; 32],
            mint: [5; 32],
            custody: 0,
            bump: 254,
            caller_bump: 253,
            decimals: 6,
            market_count: 2,
            pool,
            collateral_total: 0,
            budget_max: u64::MAX,
            budget_per_s: 0,
            budget_left: u64::MAX,
            budget_at: 0,
        }
    }

    fn funded(v: &mut Venue, collateral: u64) -> Trader {
        let mut t = Trader::new([9; 32], 250);
        v.credit_collateral(&mut t, collateral).unwrap();
        t
    }

    fn perp(price: u64) -> Option<Quote> {
        Some(Quote {
            kind: Kind::Perp,
            max_leverage: 10,
            price,
        })
    }

    /// The pattern a layout test writes: no field-sized window repeats nearby,
    /// so a field read one byte off decodes to another value.
    fn patterned(len: usize, disc: &[u8; 8]) -> Vec<u8> {
        let mut d: Vec<u8> = (0..len).map(|i| (i % 251) as u8 + 1).collect();
        d[..8].copy_from_slice(disc);
        d
    }

    fn le<const N: usize>(d: &[u8], at: usize) -> [u8; N] {
        d[at..at + N].try_into().unwrap()
    }

    /// The offsets a client reads (spec §5), checked against `load`, and a
    /// store of what was loaded writes back the same bytes except padding,
    /// which it zeroes.
    #[test]
    fn the_layouts_sit_at_the_offsets_the_spec_publishes() {
        assert_eq!((Venue::LEN, Market::LEN, Trader::LEN), (224, 40, 152));
        let d = patterned(Venue::LEN, &Venue::DISC);
        let v = Venue::load(&d).unwrap();
        assert_eq!(v.admin, le::<32>(&d, 8));
        assert_eq!(v.oracle, le::<32>(&d, 40));
        assert_eq!(v.resolver, le::<32>(&d, 72));
        assert_eq!(v.house, le::<32>(&d, 104));
        assert_eq!(v.mint, le::<32>(&d, 136));
        assert_eq!(
            (v.custody, v.bump, v.caller_bump, v.decimals),
            (d[168], d[169], d[170], d[171])
        );
        assert_eq!(v.market_count, u16::from_le_bytes(le(&d, 172)));
        assert_eq!(v.pool, u64::from_le_bytes(le(&d, 176)));
        assert_eq!(v.collateral_total, u64::from_le_bytes(le(&d, 184)));
        assert_eq!(v.budget_max, u64::from_le_bytes(le(&d, 192)));
        assert_eq!(v.budget_per_s, u64::from_le_bytes(le(&d, 200)));
        assert_eq!(v.budget_left, u64::from_le_bytes(le(&d, 208)));
        assert_eq!(v.budget_at, i64::from_le_bytes(le(&d, 216)));
        let mut back = vec![0u8; Venue::LEN];
        v.store(&mut back).unwrap();
        let mut want = d.clone();
        want[174..176].fill(0);
        assert_eq!(back, want);

        let d = patterned(Market::LEN, &Market::DISC);
        let m = Market::load(&d).unwrap();
        assert_eq!(m.id, u16::from_le_bytes(le(&d, 8)));
        assert_eq!((m.kind, m.status), (d[10], d[11]));
        assert_eq!(m.max_leverage, u16::from_le_bytes(le(&d, 12)));
        assert_eq!(m.bump, d[14]);
        assert_eq!(m.max_age_s, u32::from_le_bytes(le(&d, 16)));
        assert_eq!(m.price, u64::from_le_bytes(le(&d, 24)));
        assert_eq!(m.price_at, i64::from_le_bytes(le(&d, 32)));
        let mut back = vec![0u8; Market::LEN];
        m.store(&mut back).unwrap();
        let mut want = d.clone();
        want[15] = 0;
        want[20..24].fill(0);
        assert_eq!(back, want);

        let d = patterned(Trader::LEN, &Trader::DISC);
        let t = Trader::load(&d).unwrap();
        assert_eq!(t.owner, le::<32>(&d, 8));
        assert_eq!(t.collateral, u64::from_le_bytes(le(&d, 40)));
        assert_eq!(t.bump, d[48]);
        for (i, p) in t.positions.iter().enumerate() {
            let at = 56 + 24 * i;
            assert_eq!(p.market, u16::from_le_bytes(le(&d, at)));
            assert_eq!(p.size, i64::from_le_bytes(le(&d, at + 8)));
            assert_eq!(p.entry, u64::from_le_bytes(le(&d, at + 16)));
        }
        let mut back = vec![0u8; Trader::LEN];
        t.store(&mut back).unwrap();
        let mut want = d.clone();
        want[49..56].fill(0);
        for i in 0..MAX_POSITIONS {
            want[56 + 24 * i + 2..56 + 24 * i + 8].fill(0);
        }
        assert_eq!(back, want);
    }

    #[test]
    fn a_record_of_another_kind_or_length_is_refused() {
        let d = patterned(Venue::LEN, &Market::DISC);
        assert_eq!(Venue::load(&d), Err(QuayError::WrongAccountType));
        let d = patterned(Venue::LEN + 1, &Venue::DISC);
        assert_eq!(Venue::load(&d), Err(QuayError::WrongAccountType));
        let d = patterned(Trader::LEN, &Trader::DISC);
        assert_eq!(
            Market::load(&d[..Market::LEN]),
            Err(QuayError::WrongAccountType)
        );
    }

    #[test]
    fn a_profit_needs_the_pool_and_a_loss_never_takes_more_than_the_collateral() {
        let mut v = venue(100);
        let mut t = funded(&mut v, 50);
        assert_eq!(realize(&mut v, &mut t, 101), Err(QuayError::PoolExhausted));
        realize(&mut v, &mut t, 100).unwrap();
        assert_eq!((v.pool, t.collateral, v.collateral_total), (0, 150, 150));
        // A loss larger than the collateral: the trader ends at zero, the pool
        // gets only what was there, the rest is bad debt booked nowhere.
        realize(&mut v, &mut t, -400).unwrap();
        assert_eq!((v.pool, t.collateral, v.collateral_total), (150, 0, 0));
    }

    #[test]
    fn a_trade_sets_the_entry_by_what_it_did_to_the_position() {
        let mut v = venue(1_000 * ONE);
        let mut t = funded(&mut v, 1_000 * ONE);
        let s = ONE as i64;
        // New: entry at the price, margin checked.
        assert_eq!(trade(&mut v, &mut t, 7, 100 * ONE, 2 * s), Ok(true));
        assert_eq!(
            t.positions[0],
            Position {
                market: 7,
                size: 2 * s,
                entry: 100 * ONE
            }
        );
        // Grew: blended, margin checked. 2 at 100 and 2 at 110: 105.
        assert_eq!(trade(&mut v, &mut t, 7, 110 * ONE, 2 * s), Ok(true));
        assert_eq!(t.positions[0].entry, 105 * ONE);
        // Shrank: entry unchanged, 1 realized at +15, no margin check.
        assert_eq!(trade(&mut v, &mut t, 7, 120 * ONE, -s), Ok(false));
        assert_eq!(
            t.positions[0],
            Position {
                market: 7,
                size: 3 * s,
                entry: 105 * ONE
            }
        );
        assert_eq!((t.collateral, v.pool), (1_015 * ONE, 985 * ONE));
        // Flipped: 3 closed at -5 each, a short of 2 entered at 100.
        assert_eq!(trade(&mut v, &mut t, 7, 100 * ONE, -5 * s), Ok(true));
        assert_eq!(
            t.positions[0],
            Position {
                market: 7,
                size: -2 * s,
                entry: 100 * ONE
            }
        );
        assert_eq!((t.collateral, v.pool), (1_000 * ONE, 1_000 * ONE));
        // Closed: the slot is cleared, no margin check.
        assert_eq!(trade(&mut v, &mut t, 7, 90 * ONE, 2 * s), Ok(false));
        assert_eq!(t.positions[0], Position::default());
        assert_eq!(
            (t.collateral, v.pool, v.collateral_total),
            (1_020 * ONE, 980 * ONE, 1_020 * ONE)
        );
        assert_eq!(
            trade(&mut v, &mut t, 7, 90 * ONE, 0),
            Err(QuayError::InvalidInstruction)
        );
    }

    #[test]
    fn a_fifth_position_has_no_slot() {
        let mut v = venue(0);
        let mut t = funded(&mut v, ONE);
        for m in 0..4u16 {
            trade(&mut v, &mut t, m, ONE, 1).unwrap();
        }
        assert_eq!(
            trade(&mut v, &mut t, 4, ONE, 1),
            Err(QuayError::TooManyPositions)
        );
        // Adding to a held market needs no new slot.
        assert_eq!(trade(&mut v, &mut t, 2, ONE, 1), Ok(true));
        assert_eq!(t.open_count(), 4);
    }

    #[test]
    fn free_collateral_never_includes_unrealized_profit() {
        let mut v = venue(0);
        let mut t = funded(&mut v, 100 * ONE);
        // Long 10 at 100, leverage 10: initial margin 100.
        trade(&mut v, &mut t, 0, 100 * ONE, 10 * ONE as i64).unwrap();
        let mut q: Quotes = [perp(100 * ONE), None, None, None];
        assert_eq!(free_collateral(&t, &q), Ok(0));
        assert_eq!(margin_ok(&t, &q), Ok(true));
        // At 150: equity 600, margin 150, but only the 100 deposited is free.
        q[0] = perp(150 * ONE);
        assert_eq!(free_collateral(&t, &q), Ok(100 * ONE));
        // At 95: equity 50, margin 95: nothing is free, margin short, but
        // above the maintenance margin of 47.5.
        q[0] = perp(95 * ONE);
        assert_eq!(free_collateral(&t, &q), Ok(0));
        assert_eq!(margin_ok(&t, &q), Ok(false));
        assert_eq!(liquidatable(&t, &q), Ok(false));
        // At 94.7: equity 47, maintenance 47.35.
        q[0] = perp(94_700_000);
        assert_eq!(liquidatable(&t, &q), Ok(true));
        // A position without its market's quote is refused, never skipped.
        assert_eq!(equity(&t, &[None; 4]), Err(QuayError::WrongMarket));
    }

    #[test]
    fn the_budget_refills_and_no_budget_counts_nothing() {
        let mut v = venue(0);
        v.budget_max = 1_000;
        v.budget_per_s = 10;
        v.budget_left = 1_000;
        v.budget_at = 100;
        v.spend_budget(1_000, 100).unwrap();
        assert_eq!(v.spend_budget(1, 100), Err(QuayError::BudgetExhausted));
        v.spend_budget(300, 130).unwrap();
        assert_eq!((v.budget_left, v.budget_at), (0, 130));
        v.budget_max = u64::MAX;
        v.spend_budget(u64::MAX, 130).unwrap();
        assert_eq!((v.budget_left, v.budget_at), (0, 130), "nothing counted");
    }

    #[test]
    fn the_fee_is_one_percent_at_most_what_is_left() {
        assert_eq!(liquidation_fee(1_000 * ONE, 50 * ONE), 10 * ONE);
        assert_eq!(liquidation_fee(1_000 * ONE, 3 * ONE), 3 * ONE);
        assert_eq!(liquidation_fee(199, 50), 1);
        assert!(valid_price(KIND_EVENT, ONE) && !valid_price(KIND_EVENT, ONE + 1));
        assert!(valid_price(KIND_PERP, 1) && !valid_price(KIND_PERP, 0));
    }
}
