//! The venue's arithmetic: notional, margin and profit and loss. Pure, checked,
//! and rounded against the trader every time, so a rounding error can never be
//! harvested from the pool.
//!
//! Units. Collateral and every amount of money are USDC base units (6
//! decimals). A price is USDC base units per one unit of the underlying, so
//! 150_000_000 is $150. A position size is millionths of a unit, signed: long
//! above zero, short below. An event market's price runs from 0 to `ONE`: the
//! value of a claim that pays one USDC if the event happens.

/// One unit of the underlying, and one USDC, in their own base units.
pub const ONE: u64 = 1_000_000;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    /// A perpetual: any price, leverage up to the market's maximum.
    Perp,
    /// A yes/no event: the price stays within 0..=ONE and settles at 0 or ONE.
    Event,
}

/// `|size| * price / ONE`, rounded up: what the position controls.
pub fn notional(size: i64, price: u64) -> Option<u64> {
    let n = (size.unsigned_abs() as u128).checked_mul(price as u128)?;
    u64::try_from(n.div_ceil(ONE as u128)).ok()
}

/// Profit (or loss, below zero) of closing `closed` of a position entered at
/// `entry`, at `price`. `long` is the side being closed. Rounded down: a
/// profit loses the fraction, a loss gains it.
pub fn pnl(long: bool, closed: u64, entry: u64, price: u64) -> Option<i64> {
    let diff = price as i128 - entry as i128;
    let signed = if long { diff } else { -diff };
    let raw = (closed as i128).checked_mul(signed)?;
    i64::try_from(raw.div_euclid(ONE as i128)).ok()
}

/// Collateral a position must have behind it when it is opened or enlarged.
///
/// A perpetual needs `notional / max_leverage`. An event position is paid for
/// in full, so it can never owe more than it holds: a long can lose its price,
/// a short can lose the rest of the way to `ONE`.
pub fn initial_margin(kind: Kind, size: i64, price: u64, max_leverage: u16) -> Option<u64> {
    match kind {
        Kind::Perp => {
            let n = notional(size, price)?;
            Some(n.div_ceil(max_leverage.max(1) as u64))
        }
        Kind::Event => {
            let at_risk = if size >= 0 {
                price
            } else {
                ONE.checked_sub(price)?
            };
            notional(size, at_risk)
        }
    }
}

/// Below this much equity a position may be liquidated: half the initial
/// margin for a perpetual. An event position is fully paid and never is.
pub fn maintenance_margin(kind: Kind, size: i64, price: u64, max_leverage: u16) -> Option<u64> {
    match kind {
        Kind::Perp => Some(initial_margin(kind, size, price, max_leverage)?.div_ceil(2)),
        Kind::Event => Some(0),
    }
}

/// The entry price of a position after `add` more is bought (or sold) at
/// `price`: the size-weighted average, rounded against the trader (up for a
/// long, down for a short).
pub fn blended_entry(long: bool, held: u64, entry: u64, add: u64, price: u64) -> Option<u64> {
    let total = (held as u128).checked_add(add as u128)?;
    if total == 0 {
        return None;
    }
    let cost = (held as u128)
        .checked_mul(entry as u128)?
        .checked_add((add as u128).checked_mul(price as u128)?)?;
    let avg = if long {
        cost.div_ceil(total)
    } else {
        cost / total
    };
    u64::try_from(avg).ok()
}

/// What is left of a refilling budget: `remaining` plus `per_second` for every
/// second since `updated_s`, never above `max`. A clock that stepped back adds
/// nothing.
pub fn refill(remaining: u64, max: u64, per_second: u64, updated_s: i64, now_s: i64) -> u64 {
    let dt = now_s.saturating_sub(updated_s).max(0) as u128;
    let add = dt.saturating_mul(per_second as u128);
    (remaining as u128).saturating_add(add).min(max as u128) as u64
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn notional_rounds_up() {
        assert_eq!(notional(2 * ONE as i64, 150 * ONE), Some(300 * ONE));
        assert_eq!(notional(-(2 * ONE as i64), 150 * ONE), Some(300 * ONE));
        assert_eq!(notional(1, 1), Some(1)); // a millionth of a millionth still counts
        assert_eq!(notional(0, 150 * ONE), Some(0));
        assert_eq!(notional(i64::MIN, u64::MAX), None);
    }

    #[test]
    fn pnl_is_signed_by_side_and_rounds_against_the_trader() {
        let (entry, up, down) = (100 * ONE, 110 * ONE, 90 * ONE);
        assert_eq!(pnl(true, ONE, entry, up), Some(10 * ONE as i64));
        assert_eq!(pnl(true, ONE, entry, down), Some(-(10 * ONE as i64)));
        assert_eq!(pnl(false, ONE, entry, up), Some(-(10 * ONE as i64)));
        assert_eq!(pnl(false, ONE, entry, down), Some(10 * ONE as i64));
        // 1 millionth of a unit moving 1.5 base units: +1.5e-6 is 1, -1.5e-6 is -2.
        assert_eq!(pnl(true, 1, 0, 1_500_000), Some(1));
        assert_eq!(pnl(false, 1, 0, 1_500_000), Some(-2));
        assert_eq!(pnl(true, u64::MAX, 0, u64::MAX), None);
    }

    #[test]
    fn opening_and_closing_at_one_price_never_pays() {
        // Whatever the size, a round trip at the entry price is worth nothing,
        // and one tick against the trader costs at least a base unit.
        for size in [1u64, 7, 999_999, ONE, 123_456_789] {
            for price in [1u64, 3, 150 * ONE, 99_999_999_999] {
                assert_eq!(pnl(true, size, price, price), Some(0));
                assert_eq!(pnl(false, size, price, price), Some(0));
                assert!(pnl(true, size, price, price - 1).unwrap() < 0);
                assert!(pnl(false, size, price - 1, price).unwrap() < 0);
            }
        }
    }

    #[test]
    fn a_perp_needs_its_notional_over_the_leverage() {
        let size = 10 * ONE as i64;
        assert_eq!(
            initial_margin(Kind::Perp, size, 150 * ONE, 20),
            Some(75 * ONE)
        );
        assert_eq!(
            initial_margin(Kind::Perp, -size, 150 * ONE, 20),
            Some(75 * ONE)
        );
        assert_eq!(
            maintenance_margin(Kind::Perp, size, 150 * ONE, 20),
            Some(37_500_000)
        );
        // A leverage of 0 is read as 1: the whole notional.
        assert_eq!(
            initial_margin(Kind::Perp, size, 150 * ONE, 0),
            Some(1_500 * ONE)
        );
        assert_eq!(initial_margin(Kind::Perp, 1, 1, 20), Some(1)); // rounds up
    }

    #[test]
    fn an_event_position_is_paid_in_full() {
        let size = 1_000 * ONE as i64;
        // YES at 30 cents: a long risks 300, a short risks 700.
        assert_eq!(
            initial_margin(Kind::Event, size, 300_000, 20),
            Some(300 * ONE)
        );
        assert_eq!(
            initial_margin(Kind::Event, -size, 300_000, 20),
            Some(700 * ONE)
        );
        assert_eq!(maintenance_margin(Kind::Event, size, 300_000, 20), Some(0));
        // The margin is the most the position can lose.
        assert_eq!(
            pnl(true, size as u64, 300_000, 0),
            Some(-(300 * ONE as i64))
        );
        assert_eq!(
            pnl(false, size as u64, 300_000, ONE),
            Some(-(700 * ONE as i64))
        );
        // A price above one dollar is no event price.
        assert_eq!(initial_margin(Kind::Event, -size, ONE + 1, 20), None);
    }

    #[test]
    fn a_blended_entry_never_favours_the_trader() {
        // 1 at 100 and 1 at 101: 100.5 exactly.
        assert_eq!(
            blended_entry(true, ONE, 100 * ONE, ONE, 101 * ONE),
            Some(100_500_000)
        );
        // 2 at 1 and 1 at 2: 4/3. A long's entry rounds up, a short's down.
        assert_eq!(blended_entry(true, 2, 1, 1, 2), Some(2));
        assert_eq!(blended_entry(false, 2, 1, 1, 2), Some(1));
        assert_eq!(blended_entry(true, 0, 0, 0, 5), None);
        // Closing the blend never pays more than the two legs were worth,
        // counted exactly (before any rounding).
        for (held, entry, add, price) in [
            (3u64, 7u64, 5u64, 11u64),
            (ONE, 150 * ONE, 3, 151 * ONE),
            (9, 2, 1, 1),
        ] {
            for long in [true, false] {
                let e = blended_entry(long, held, entry, add, price).unwrap();
                for exit in [entry, price, entry + price] {
                    let whole = pnl(long, held + add, e, exit).unwrap() as i128 * ONE as i128;
                    let side = if long { 1 } else { -1 };
                    let legs = side
                        * (held as i128 * (exit as i128 - entry as i128)
                            + add as i128 * (exit as i128 - price as i128));
                    assert!(
                        whole <= legs,
                        "{long} {held}@{entry} + {add}@{price} at {exit}"
                    );
                }
            }
        }
    }

    #[test]
    fn a_budget_refills_by_the_second_up_to_its_maximum() {
        assert_eq!(refill(0, 1_000, 10, 100, 130), 300);
        assert_eq!(refill(900, 1_000, 10, 100, 130), 1_000);
        assert_eq!(refill(500, 1_000, 10, 100, 100), 500);
        assert_eq!(refill(500, 1_000, 10, 100, 90), 500); // the clock stepped back
        assert_eq!(
            refill(u64::MAX, u64::MAX, u64::MAX, i64::MIN, i64::MAX),
            u64::MAX
        );
        assert_eq!(refill(2_000, 1_000, 10, 100, 100), 1_000); // a lowered maximum applies at once
    }
}
