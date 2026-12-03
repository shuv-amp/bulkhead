//! Quay, the margin venue, on the real runtime (LiteSVM, mainnet features,
//! the real Vault, the mainnet token program), in both custody modes.
//!
//! The three keys that have been stolen from venues like it, each against
//! the same binary in Bulkhead custody and in plain custody: the oracle key
//! (it mints profit), the admin key (it lifts the venue's own budget and pays
//! out the treasury) and the resolver key (it names the winners). Then
//! liquidation, a seeded random run checking that the books never promise
//! more than custody holds, every refusal by its code, and the compute a
//! withdrawal costs. Vault outcomes are checked against `bulkhead-core`
//! computed in the test from the Vault's own state.

#![allow(clippy::result_large_err)] // LiteSVM's failure type carries full logs

mod common;

use bulkhead_quay::QuayError;
use common::quay::*;
use common::vault::*;
use common::*;
use litesvm::types::{FailedTransactionMetadata, TransactionMetadata};
use solana_address::Address;
use solana_instruction::Instruction;
use solana_instruction_error::InstructionError;
use solana_keypair::Keypair;
use solana_signer::Signer;
use solana_transaction_error::TransactionError;
use std::collections::BTreeMap;

type Sent = Result<TransactionMetadata, FailedTransactionMetadata>;

fn done(r: Sent) -> TransactionMetadata {
    r.unwrap_or_else(|e| panic!("transaction failed: {:?}\n{}", e.err, e.meta.logs.join("\n")))
}

fn code(r: Sent) -> u32 {
    match r {
        Ok(m) => panic!("expected a failure, it succeeded:\n{}", m.logs.join("\n")),
        Err(e) => custom_code(&e).unwrap_or_else(|| panic!("not a custom error: {:?}\n{}", e.err, e.meta.logs.join("\n"))),
    }
}

fn units(n: u64) -> i64 {
    (n * ONE) as i64
}

/// Replaces account `at` of `ix` with `to`, keeping its flags.
fn swap(ix: &Instruction, at: usize, to: Address) -> Instruction {
    let mut ix = ix.clone();
    ix.accounts[at].pubkey = to;
    ix
}

/// A copy of `real`'s account (same owner, same bytes) at a fresh address:
/// a record that is right in every way but where it sits.
fn forged(env: &mut Env, real: &Address) -> Address {
    let copy = Address::new_unique();
    let acct = env.svm.get_account(real).unwrap();
    env.svm.set_account(copy, acct).unwrap();
    copy
}

// ---------------------------------------------------------------------------
// 1. The honest path
// ---------------------------------------------------------------------------

/// A trader's own deposit comes back through the backed lane, its profit
/// through the limited lane, and with a profit well inside the burst nothing
/// waits. The outcome is the Vault's, and the core predicts it exactly.
#[test]
fn a_trader_takes_back_principal_and_profit_and_nothing_queues() {
    let mut w = QuayWorld::new();
    let b = w.b.clone();
    let alice = w.trader(&b, 10_000 * USDC);
    done(w.trade(&b, &alice, PERP, units(10))); // long 10 at 100
    w.env.advance(30);
    w.post(&b, PERP, 120 * ONE);
    done(w.trade(&b, &alice, PERP, -units(10))); // closed at 120: +200
    assert_eq!(read_trader(&w.env, &b, &alice.pk()).collateral, 10_200 * USDC);
    assert_eq!(read_venue(&w.env, &b).pool, POOL - 200 * USDC);

    let ix = w.withdraw_ix(&b, &alice, 10_200 * USDC);
    let predicted = predict(&w.env, &b, &alice.pk(), 10_200 * USDC).unwrap();
    let m = w.env.ok(&[ix], &[&alice.key]);
    let o = outcome(&m);
    assert_eq!(o, Outcome { backed: 10_000 * USDC, instant: 200 * USDC, queued: 0, ticket_id: predicted.ticket_id, eta_s: 0 });
    assert_eq!(o, predicted, "the outcome is what bulkhead-core computes for the same request");
    assert_eq!(w.env.balance(&alice.acc), 10_200 * USDC);
    assert_eq!(read_trader(&w.env, &b, &alice.pk()).collateral, 0);
    assert_books(&w.env, &b, "after the withdrawal");
    // The event names the recipient's owner, the amount and the outcome.
    let logs = m.logs.join("\n");
    assert!(logs.contains("Program data: "), "{logs}");
}

// ---------------------------------------------------------------------------
// 2, 3. A stolen oracle key, and an honest trader during the freeze
// ---------------------------------------------------------------------------

struct Theft {
    w: QuayWorld,
    honest: Who,
    thief: Who,
    /// Instant payouts beyond the thief's own deposit.
    instant: u64,
    /// The burst the Vault had before the thief's first unbacked request.
    burst: u64,
    tickets: Vec<(Address, u64)>,
    vault_before: u64,
}

const STAKE: u64 = 10_000 * USDC;
const HONEST: u64 = 50_000 * USDC;
const FALSE_PROFIT: u64 = 300_000 * USDC;
const CHUNK: u64 = 10_000 * USDC;

/// The thief holds the oracle key. It deposits, opens a long at the true
/// price, posts a false one, closes for a profit the pool pays on the books,
/// and withdraws everything in a loop of equal requests. Then a guardian
/// freezes the protocol. Every outcome is checked against the core.
fn oracle_theft() -> Theft {
    let mut w = QuayWorld::new();
    let b = w.b.clone();
    let honest = w.trader(&b, HONEST);
    let thief = w.trader(&b, STAKE);
    done(w.trade(&b, &thief, PERP, units(1_000))); // notional 100,000 at leverage 10: all of the stake
    w.post(&b, PERP, 400 * ONE);
    done(w.trade(&b, &thief, PERP, -units(1_000)));
    assert_eq!(read_trader(&w.env, &b, &thief.pk()).collateral, STAKE + FALSE_PROFIT);
    assert_eq!(read_venue(&w.env, &b).pool, POOL - FALSE_PROFIT, "the pool paid the false profit on the books");
    let vault_before = w.env.balance(&b.vault_tokens);
    let burst = burst_now(&w.env, &b);
    assert!(burst > 0 && burst <= POOL / 50, "the burst is 2% of the base at most: {burst}");

    let (mut backed, mut instant, mut tickets) = (0, 0, Vec::new());
    let mut left = STAKE + FALSE_PROFIT;
    while left > 0 {
        let ix = w.withdraw_ix(&b, &thief, CHUNK);
        let predicted = predict(&w.env, &b, &thief.pk(), CHUNK).unwrap();
        let o = outcome(&w.env.ok(&[ix], &[&thief.key]));
        assert_eq!(o, predicted, "with {left} left");
        backed += o.backed;
        instant += o.instant;
        if o.queued > 0 {
            tickets.push((w.last_ticket(&b, &thief.pk()), o.queued));
        }
        left -= CHUNK;
        assert_books(&w.env, &b, "during the loop");
    }
    assert_eq!(backed, STAKE, "its own deposit, backed");
    assert_eq!(instant, burst / CHUNK * CHUNK, "every whole request the burst held, nothing more");
    assert_eq!(w.env.balance(&thief.acc), STAKE + instant);
    assert_eq!(tickets.iter().map(|t| t.1).sum::<u64>(), FALSE_PROFIT - instant, "the rest waits in public");

    let g0 = w.m.g[0].insecure_clone();
    let fz = w.m.freeze_ix(&g0.pubkey(), None, 86_400);
    w.env.ok(&[fz], &[&g0]);
    Theft { w, honest, thief, instant, burst, tickets, vault_before }
}

#[test]
fn a_stolen_oracle_key_mints_profit_and_gets_the_burst_then_a_queue() {
    let Theft { mut w, thief, instant, burst, tickets, vault_before, .. } = oracle_theft();
    let b = w.b.clone();
    assert!(instant <= burst && burst <= POOL / 50);
    // Guardians cancel every ticket: the tokens stay in the vault.
    let g0 = w.m.g[0].insecure_clone();
    for (t, _) in &tickets {
        let ix = w.m.cancel_ix(&w.usdc, t, ticket_id(&w.env, t), &g0.pubkey(), &thief.pk());
        w.env.ok(&[ix], &[&g0]);
    }
    assert_eq!(w.env.balance(&thief.acc), STAKE + instant);
    assert_eq!(w.env.balance(&b.vault_tokens), vault_before - STAKE - instant);
    // The pool's loss: on the books, the whole false profit (the venue paid
    // it to the thief's account and booked the payouts); in tokens, only the
    // burst. The cancelled rest is in the vault, off the books, for
    // governance to return (docs/07 §2 step 8).
    let v = read_venue(&w.env, &b);
    assert_eq!(v.pool, POOL - FALSE_PROFIT);
    assert_eq!(read_vault(&w.env, &b.vault).cancelled, (FALSE_PROFIT - instant) as u128);
    assert_eq!(vault_before - w.env.balance(&b.vault_tokens) - STAKE, instant, "tokens the pool lost");
    assert_books(&w.env, &b, "after the cancellations");
}

#[test]
fn an_honest_trader_takes_their_deposit_out_during_the_freeze() {
    let Theft { mut w, honest, .. } = oracle_theft();
    let b = w.b.clone();
    let a = w.m.attest(&mut w.env, &w.usdc);
    assert!(a.frozen_until > w.env.time, "the protocol is frozen");
    let ix = w.withdraw_ix(&b, &honest, HONEST);
    let predicted = predict(&w.env, &b, &honest.pk(), HONEST).unwrap();
    let o = outcome(&w.env.ok(&[ix], &[&honest.key]));
    // The honest trader signed its own deposit, so the Vault credited its own
    // ledger: its own money leaves at once, frozen or not, and no venue
    // budget holds it.
    assert_eq!(o, Outcome { backed: HONEST, instant: 0, queued: 0, ticket_id: predicted.ticket_id, eta_s: 0 });
    assert_eq!(o, predicted);
    assert_eq!(w.env.balance(&honest.acc), HONEST);
    assert_books(&w.env, &b, "after the honest withdrawal");
}

// ---------------------------------------------------------------------------
// 4. A stolen admin key
// ---------------------------------------------------------------------------

/// The admin key lifts the venue's own budget in one instruction. The Vault's
/// limit is not the admin's to lift: the burst leaves, a request for the whole
/// vault is refused outright (its wait would pass the Vault's 7-day queue
/// horizon), and what can be queued waits as a public ticket a guardian
/// cancels.
#[test]
fn a_stolen_admin_key_lifts_the_venues_own_budget_and_still_gets_the_burst() {
    let budget = POOL / 50;
    let mut w = QuayWorld::with_budgets((budget, budget / 3_600), NO_BUDGET);
    let b = w.b.clone();
    let honest = w.trader(&b, HONEST);
    let attacker = w.person(0);
    let admin = w.admin.insecure_clone();
    let whole = w.env.balance(&b.vault_tokens);
    assert_eq!(whole, POOL + HONEST);

    let n = w.nonce();
    let all = b.admin_payout_ix(&admin.pubkey(), &attacker.acc, &attacker.pk(), whole, n);
    assert_eq!(w.env.fails(std::slice::from_ref(&all), &[&admin]), qerr::BUDGET_EXHAUSTED, "the venue's own budget holds");
    w.env.ok(&[b.set_budget_ix(&admin.pubkey(), u64::MAX, 0)], &[&admin]);
    assert_eq!(read_venue(&w.env, &b).budget_max, u64::MAX, "lifted at once");
    assert_eq!(predict(&w.env, &b, &attacker.pk(), whole), Err(bulkhead_core::limiter::LimiterError::QueueFull));
    assert_eq!(w.env.fails(&[all], &[&admin]), verr::QUEUE_FULL, "the whole vault is refused, not even queued");

    let burst = burst_now(&w.env, &b);
    let n = w.nonce();
    let ix = b.admin_payout_ix(&admin.pubkey(), &attacker.acc, &attacker.pk(), burst, n);
    let o = outcome(&w.env.ok(&[ix], &[&admin]));
    assert_eq!((o.backed, o.instant, o.queued), (0, burst, 0), "one burst, paid at once");
    assert!(burst <= POOL / 50);

    let rest = whole - burst;
    let n = w.nonce();
    let ix = b.admin_payout_ix(&admin.pubkey(), &attacker.acc, &attacker.pk(), rest, n);
    assert_eq!(w.env.fails(&[ix], &[&admin]), verr::QUEUE_FULL, "the rest is refused too");
    let ask = whole / 4;
    let n = w.nonce();
    let ix = b.admin_payout_ix(&admin.pubkey(), &attacker.acc, &attacker.pk(), ask, n);
    let predicted = predict(&w.env, &b, &attacker.pk(), ask).unwrap();
    let o = outcome(&w.env.ok(&[ix], &[&admin]));
    assert_eq!(o, predicted);
    assert_eq!((o.instant, o.queued), (0, ask), "a quarter of the vault is a ticket");
    assert!(o.eta_s >= w.env.time + 6 * 3_600, "behind the 6-hour minimum delay at least");

    let g0 = w.m.g[0].insecure_clone();
    w.env.ok(&[w.m.freeze_ix(&g0.pubkey(), None, 86_400)], &[&g0]);
    let t = w.last_ticket(&b, &admin.pubkey());
    let ix = w.m.cancel_ix(&w.usdc, &t, ticket_id(&w.env, &t), &g0.pubkey(), &admin.pubkey());
    w.env.ok(&[ix], &[&g0]);
    assert_eq!(w.env.balance(&attacker.acc), burst, "the attacker keeps the burst and nothing else");
    assert_eq!(w.env.balance(&b.vault_tokens), whole - burst);
    // And the honest trader still has its own deposit, instantly.
    let ix = w.withdraw_ix(&b, &honest, HONEST);
    assert_eq!(outcome(&w.env.ok(&[ix], &[&honest.key])).backed, HONEST);
    assert_books(&w.env, &b, "after the attack");
}

// ---------------------------------------------------------------------------
// 5. A stolen resolver key
// ---------------------------------------------------------------------------

#[test]
fn a_wrong_resolution_pays_winners_at_the_limiters_pace() {
    let mut w = QuayWorld::new();
    let b = w.b.clone();
    let thief = w.trader(&b, STAKE);
    w.post(&b, EVENT, ONE / 20); // YES at 5 cents
    done(w.trade(&b, &thief, EVENT, units(200_000))); // 200,000 YES, paid in full: 10,000
    let resolver = w.resolver.insecure_clone();
    w.env.ok(&[b.resolve_ix(&resolver.pubkey(), EVENT, 1)], &[&resolver]);
    w.env.ok(&[b.settle_ix(&thief.pk(), EVENT)], &[]); // anyone settles
    let winnings = 190_000 * USDC;
    assert_eq!(read_trader(&w.env, &b, &thief.pk()).collateral, STAKE + winnings);
    let vault_before = w.env.balance(&b.vault_tokens);

    let ix = w.withdraw_ix(&b, &thief, STAKE + winnings);
    let predicted = predict(&w.env, &b, &thief.pk(), STAKE + winnings).unwrap();
    let o = outcome(&w.env.ok(&[ix], &[&thief.key]));
    assert_eq!(o, predicted);
    assert_eq!((o.backed, o.instant, o.queued), (STAKE, 0, winnings), "the stake at once, the winnings behind the limiter");
    assert!(o.eta_s > w.env.time + 6 * 3_600);
    assert_eq!(w.env.balance(&thief.acc), STAKE);
    assert_eq!(w.env.balance(&b.vault_tokens), vault_before - STAKE, "the vault still holds everything else");
    let t = bulkhead_vault::Ticket::load(&w.env.account(&w.last_ticket(&b, &thief.pk())).data).unwrap();
    assert_eq!((t.amount, t.eta_s), (winnings, o.eta_s));
    assert_books(&w.env, &b, "after the resolution");
}

// ---------------------------------------------------------------------------
// 6, 7. The plain twin
// ---------------------------------------------------------------------------

/// 2% of the pool, refilled over an hour: the budget a venue would ship.
fn plain_budget() -> (u64, u64) {
    (POOL / 50, POOL / 50 / 3_600)
}

#[test]
fn on_the_plain_twin_the_venues_budget_stops_the_oracle_thief_and_the_honest_trader_alike() {
    let mut w = QuayWorld::with_budgets(NO_BUDGET, plain_budget());
    let p = w.p.clone();
    let honest = w.trader(&p, HONEST);
    let thief = w.trader(&p, STAKE);
    done(w.trade(&p, &thief, PERP, units(1_000)));
    w.post(&p, PERP, 400 * ONE);
    done(w.trade(&p, &thief, PERP, -units(1_000)));
    assert_eq!(read_trader(&w.env, &p, &thief.pk()).collateral, STAKE + FALSE_PROFIT);
    let mut got = 0;
    loop {
        match w.withdraw(&p, &thief, CHUNK) {
            Ok(m) => {
                let o = outcome(&m);
                assert_eq!(o, Outcome { backed: 0, instant: CHUNK, queued: 0, ticket_id: 0, eta_s: 0 }, "plain: all at once");
                got += CHUNK;
            }
            Err(e) => {
                assert_eq!(custom_code(&e), Some(qerr::BUDGET_EXHAUSTED));
                break;
            }
        }
    }
    assert_eq!(got, plain_budget().0, "the thief is bounded by the budget");
    assert_eq!(w.env.balance(&thief.acc), got);
    // The honest trader's own deposit is held by the same budget.
    assert_eq!(code(w.withdraw(&p, &honest, HONEST)), qerr::BUDGET_EXHAUSTED);
    assert_eq!(code(w.withdraw(&p, &honest, STAKE)), qerr::BUDGET_EXHAUSTED);
    assert_eq!(w.env.balance(&honest.acc), 0);
    assert_books(&w.env, &p, "after the theft");
}

#[test]
fn on_the_plain_twin_a_stolen_admin_key_takes_everything() {
    let mut w = QuayWorld::with_budgets(NO_BUDGET, plain_budget());
    let p = w.p.clone();
    let honest = w.trader(&p, HONEST);
    let attacker = w.person(0);
    let admin = w.admin.insecure_clone();
    let whole = w.env.balance(&p.plain_vault);
    assert_eq!(whole, POOL + HONEST);
    let n = w.nonce();
    let all = p.admin_payout_ix(&admin.pubkey(), &attacker.acc, &attacker.pk(), whole, n);
    assert_eq!(w.env.fails(std::slice::from_ref(&all), &[&admin]), qerr::BUDGET_EXHAUSTED);
    let lift = p.set_budget_ix(&admin.pubkey(), u64::MAX, 0);
    let o = outcome(&w.env.ok(&[lift, all], &[&admin]));
    assert_eq!(o, Outcome { backed: 0, instant: whole, queued: 0, ticket_id: 0, eta_s: 0 });
    assert_eq!(w.env.balance(&p.plain_vault), 0, "one transaction, everything");
    assert_eq!(w.env.balance(&attacker.acc), whole);
    // The books still owe the honest trader, and nothing is left to pay it:
    // the token program refuses (its InsufficientFunds, 1).
    assert_eq!(read_venue(&w.env, &p).collateral_total, HONEST);
    assert_eq!(code(w.withdraw(&p, &honest, HONEST)), 1);
}

// ---------------------------------------------------------------------------
// 8. Liquidation
// ---------------------------------------------------------------------------

#[test]
fn a_position_past_maintenance_is_liquidated_and_never_goes_negative() {
    let mut w = QuayWorld::new();
    let b = w.b.clone();
    let a = w.trader(&b, 1_000 * USDC);
    let liq = w.trader(&b, 100 * USDC);
    done(w.trade(&b, &a, PERP, units(100))); // notional 10,000: initial margin 1,000, all of it
    let liquidate = |w: &mut QuayWorld, who: &Who| {
        let ix = b.liquidate_ix(&liq.pk(), &who.pk(), &open_markets(&w.env, &b, &who.pk()));
        w.env.send(&[ix], &[&liq.key])
    };
    // At 99: equity 900 against a maintenance margin of 495.
    w.post(&b, PERP, 99 * ONE);
    assert_eq!(code(liquidate(&mut w, &a)), qerr::HEALTHY);
    // At 94: equity 400 against 470.
    w.post(&b, PERP, 94 * ONE);
    let pool = read_venue(&w.env, &b).pool;
    done(liquidate(&mut w, &a));
    let t = read_trader(&w.env, &b, &a.pk());
    assert_eq!(t.positions.iter().filter(|p| p.size != 0).count(), 0, "every position closed");
    // The loss of 600 went to the pool; 1% of the 9,400 closed went to the liquidator.
    assert_eq!(t.collateral, 400 * USDC - 94 * USDC);
    assert_eq!(read_trader(&w.env, &b, &liq.pk()).collateral, 100 * USDC + 94 * USDC);
    assert_eq!(read_venue(&w.env, &b).pool, pool + 600 * USDC);
    assert_books(&w.env, &b, "after the first liquidation");

    // A crash past the collateral: the trader ends at zero, never below; the
    // pool books what was there; the bad debt is booked nowhere.
    let c = w.trader(&b, 1_000 * USDC);
    done(w.trade(&b, &c, PERP, units(100))); // at 94: margin 940
    w.post(&b, PERP, 80 * ONE); // a loss of 1,400 on 1,000
    let pool = read_venue(&w.env, &b).pool;
    done(liquidate(&mut w, &c));
    assert_eq!(read_trader(&w.env, &b, &c.pk()).collateral, 0);
    assert_eq!(read_venue(&w.env, &b).pool, pool + 1_000 * USDC);
    assert_eq!(read_trader(&w.env, &b, &liq.pk()).collateral, 194 * USDC, "no fee from nothing");
    assert_books(&w.env, &b, "after the crash");
}

// ---------------------------------------------------------------------------
// 9. The books against custody, at random
// ---------------------------------------------------------------------------

struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0
    }
    fn below(&mut self, n: u64) -> u64 {
        self.next() % n
    }
    fn pick<T: Copy>(&mut self, v: &[T]) -> T {
        v[self.below(v.len() as u64) as usize]
    }
}

/// `steps` random steps on one venue; returns the count of each branch taken.
fn random_run(plain: bool, seed: u64, steps: usize) -> BTreeMap<&'static str, u32> {
    // The plain venue has a budget (5% of the pool an hour) so its refusal is
    // reached; the Bulkhead venue has none and relies on the Vault.
    let mut w = if plain { QuayWorld::with_budgets(NO_BUDGET, (POOL / 20, POOL / 20 / 3_600)) } else { QuayWorld::new() };
    let q = if plain { w.p.clone() } else { w.b.clone() };
    let mut rng = Rng(seed);
    let mut c: BTreeMap<&'static str, u32> = BTreeMap::new();
    let hit = |c: &mut BTreeMap<&'static str, u32>, k: &'static str| *c.entry(k).or_default() += 1;
    let traders: Vec<Who> = (0..6).map(|_| w.person(100_000_000 * USDC)).collect();
    w.env.mint_to(&w.usdc.mint, &w.usdc.mint_authority, &w.house_acc, 100_000_000 * USDC, &w.usdc.token_program);
    let (admin, resolver, house) = (w.admin.insecure_clone(), w.resolver.insecure_clone(), w.house.insecure_clone());
    // Two more perpetuals, one with a looser leverage, so four markets are
    // live besides the resolved ones; event markets are replaced as they resolve.
    let payer = w.env.payer.pubkey();
    w.env.ok(&[q.create_market_ix(&payer, &admin.pubkey(), 2, 0, 20, MAX_AGE_S)], &[&admin]);
    w.env.ok(&[q.create_market_ix(&payer, &admin.pubkey(), 3, 0, 5, MAX_AGE_S)], &[&admin]);
    w.post(&q, 2, 30 * ONE);
    w.post(&q, 3, 2 * ONE);
    let perps = [PERP, 2u16, 3];
    let mut events = vec![EVENT];
    let mut resolved: Vec<u16> = Vec::new();
    let mut next_id = 4u16;
    let mut tickets: Vec<(Address, Address, Address, i64)> = Vec::new();
    let check = |w: &QuayWorld, step: usize, what: &str, traders: &[Who]| {
        assert_books(&w.env, &q, &format!("step {step} ({what})"));
        let sum: u64 = traders
            .iter()
            .filter(|t| w.env.svm.get_account(&q.trader(&t.pk())).is_some_and(|a| !a.data.is_empty()))
            .map(|t| read_trader(&w.env, &q, &t.pk()).collateral)
            .sum();
        assert_eq!(sum, read_venue(&w.env, &q).collateral_total, "step {step} ({what}): the traders' collateral");
    };
    let has_account = |w: &QuayWorld, t: &Who| w.env.svm.get_account(&q.trader(&t.pk())).is_some_and(|a| !a.data.is_empty());
    let mut step = 0;
    while step < steps {
        let r = rng.below(100);
        let ti = rng.below(traders.len() as u64) as usize;
        let who = &traders[ti];
        let what: &str = match r {
            0..=13 => {
                let most = if rng.below(4) == 0 { 100_000 } else { 5_000 };
                let amount = (1 + rng.below(most)) * USDC;
                done(w.env.send(&[q.deposit_ix(&who.pk(), &who.acc, amount)], &[&who.key]));
                hit(&mut c, "deposit");
                "deposit"
            }
            14..=43 => {
                if !has_account(&w, who) {
                    continue;
                }
                let all: Vec<u16> = perps.iter().chain(events.iter()).copied().collect();
                let market = rng.pick(&all);
                let m = read_market(&w.env, &q, market);
                if w.env.time - m.price_at > MAX_AGE_S as i64 {
                    // Most of the time the oracle has refreshed; sometimes not.
                    if rng.below(8) == 0 {
                        let r = w.trade(&q, who, market, 1);
                        assert_eq!(code(r), qerr::STALE_PRICE);
                        hit(&mut c, "stale refused");
                        "stale trade"
                    } else {
                        w.post(&q, market, m.price);
                        continue;
                    }
                } else {
                    // Sized from the trader's collateral: a perpetual up to
                    // 12 times it (past the leverage of 10 or 20 at times),
                    // an event claim up to 1.2 times it at its price.
                    let before = read_trader(&w.env, &q, &who.pk());
                    let reach = before.collateral as u128 * (1 + rng.below(120)) as u128 / 10;
                    let price = m.price.max(ONE / 100) as u128;
                    let size = (reach * ONE as u128 / if m.kind == 0 { price } else { price.max(ONE as u128 / 20) }) as u64;
                    let s_held = before.slot_of(market).map(|i| before.positions[i].size).unwrap_or(0);
                    // A quarter of trades are tiny, so slots fill up as well.
                    let size = if rng.below(4) == 0 { 1 + rng.below(1_000) } else { size };
                    let delta = size.clamp(1, 1 << 50) as i64;
                    let delta = match rng.below(6) {
                        0 if s_held != 0 => -s_held, // close exactly
                        1 | 2 => -delta,
                        _ if rng.below(2) == 0 => delta,
                        _ => -delta,
                    };
                    let s0 = before.slot_of(market).map(|i| before.positions[i].size).unwrap_or(0);
                    match w.trade(&q, who, market, delta) {
                        Ok(_) => {
                            let s1 = s0 + delta;
                            hit(
                                &mut c,
                                if s0 == 0 {
                                    "trade opened"
                                } else if s1 == 0 {
                                    "trade closed"
                                } else if (s0 > 0) != (s1 > 0) {
                                    "trade flipped"
                                } else if s1.abs() > s0.abs() {
                                    "trade grew"
                                } else {
                                    "trade reduced"
                                },
                            );
                        }
                        Err(e) => {
                            let k = match custom_code(&e) {
                                Some(qerr::INSUFFICIENT_MARGIN) => "margin refused",
                                Some(qerr::TOO_MANY_POSITIONS) => "fifth position refused",
                                Some(qerr::POOL_EXHAUSTED) => "pool exhausted",
                                _ => panic!("trade at step {step}: {:?}\n{}", e.err, e.meta.logs.join("\n")),
                            };
                            hit(&mut c, k);
                        }
                    }
                    "trade"
                }
            }
            44..=57 => {
                let all: Vec<u16> = perps.iter().chain(events.iter()).copied().collect();
                let market = rng.pick(&all);
                let m = read_market(&w.env, &q, market);
                let price = if m.kind == 0 {
                    let pct = 90 + rng.below(21); // -10% .. +10%
                    (m.price * pct / 100).clamp(5 * ONE, 1_000 * ONE)
                } else {
                    rng.below(ONE + 1)
                };
                w.post(&q, market, price);
                hit(&mut c, "price");
                "price"
            }
            58..=60 => {
                let market = rng.pick(&events);
                w.env.ok(&[q.resolve_ix(&resolver.pubkey(), market, rng.below(2) as u8)], &[&resolver]);
                events.retain(|e| *e != market);
                resolved.push(market);
                w.env.ok(&[q.create_market_ix(&payer, &admin.pubkey(), next_id, 1, 0, MAX_AGE_S)], &[&admin]);
                w.post(&q, next_id, rng.below(ONE + 1));
                events.push(next_id);
                next_id += 1;
                hit(&mut c, "resolve");
                "resolve"
            }
            61..=66 => {
                if !has_account(&w, who) || resolved.is_empty() {
                    continue;
                }
                // Mostly a position that exists; sometimes any resolved market.
                let held: Vec<u16> =
                    open_markets(&w.env, &q, &who.pk()).into_iter().filter(|m| resolved.contains(m)).collect();
                let market = if !held.is_empty() && rng.below(4) != 0 { rng.pick(&held) } else { rng.pick(&resolved) };
                match w.env.send(&[q.settle_ix(&who.pk(), market)], &[]) {
                    Ok(_) => hit(&mut c, "settle"),
                    Err(e) => {
                        let k = match custom_code(&e) {
                            Some(qerr::NO_POSITION) => "settle without a position",
                            Some(qerr::POOL_EXHAUSTED) => "pool exhausted",
                            _ => panic!("settle at step {step}: {:?}\n{}", e.err, e.meta.logs.join("\n")),
                        };
                        hit(&mut c, k);
                    }
                }
                "settle"
            }
            67..=79 => {
                if !has_account(&w, who) {
                    continue;
                }
                let t = read_trader(&w.env, &q, &who.pk());
                if t.collateral == 0 {
                    continue;
                }
                let amount = match rng.below(4) {
                    0 => t.collateral,
                    1 => 1 + rng.below(t.collateral.min(2_000 * USDC)),
                    _ => 1 + rng.below(t.collateral),
                };
                let ix = w.withdraw_ix(&q, who, amount);
                let ticket = w.last_ticket(&q, &who.pk());
                match w.env.send(&[ix], &[&who.key]) {
                    Ok(m) => {
                        let o = outcome(&m);
                        assert_eq!(o.backed + o.instant + o.queued, amount);
                        hit(&mut c, "withdraw");
                        if o.backed > 0 {
                            hit(&mut c, "withdraw backed");
                        }
                        if o.instant > 0 {
                            hit(&mut c, "withdraw instant");
                        }
                        if o.queued > 0 {
                            hit(&mut c, "withdraw queued");
                            tickets.push((ticket, who.acc, who.pk(), o.eta_s));
                        }
                    }
                    Err(e) => {
                        let k = match custom_code(&e) {
                            Some(qerr::INSUFFICIENT_COLLATERAL) => "withdraw above free collateral",
                            Some(qerr::BUDGET_EXHAUSTED) => "budget refused",
                            Some(verr::QUEUE_FULL) => "vault queue full",
                            _ => panic!("withdraw at step {step}: {:?}\n{}", e.err, e.meta.logs.join("\n")),
                        };
                        hit(&mut c, k);
                    }
                }
                "withdraw"
            }
            80..=87 => {
                let target = &traders[rng.below(traders.len() as u64) as usize];
                if target.pk() == who.pk() || !has_account(&w, who) || !has_account(&w, target) {
                    continue;
                }
                // A liquidator settles what has resolved and, most of the
                // time, has the oracle refresh what has aged; otherwise the
                // liquidation is refused at the stale price.
                for market in open_markets(&w.env, &q, &target.pk()) {
                    let m = read_market(&w.env, &q, market);
                    if m.status != 0 {
                        match w.env.send(&[q.settle_ix(&target.pk(), market)], &[]) {
                            Ok(_) => hit(&mut c, "settle"),
                            Err(e) if custom_code(&e) == Some(qerr::POOL_EXHAUSTED) => hit(&mut c, "pool exhausted"),
                            Err(e) => panic!("settle at step {step}: {:?}\n{}", e.err, e.meta.logs.join("\n")),
                        }
                    } else if w.env.time - m.price_at > MAX_AGE_S as i64 && rng.below(6) != 0 {
                        w.post(&q, market, m.price);
                    }
                }
                let ix = q.liquidate_ix(&who.pk(), &target.pk(), &open_markets(&w.env, &q, &target.pk()));
                match w.env.send(&[ix], &[&who.key]) {
                    Ok(_) => hit(&mut c, "liquidate"),
                    Err(e) => {
                        let k = match custom_code(&e) {
                            Some(qerr::HEALTHY) => "healthy refused",
                            Some(qerr::STALE_PRICE) => "stale liquidation refused",
                            Some(qerr::POOL_EXHAUSTED) => "pool exhausted",
                            _ => panic!("liquidate at step {step}: {:?}\n{}", e.err, e.meta.logs.join("\n")),
                        };
                        hit(&mut c, k);
                    }
                }
                "liquidate"
            }
            88..=94 => {
                let secs = if rng.below(10) == 0 { 7 * 3_600 } else { 1 + rng.below(600) as i64 };
                w.env.advance(secs);
                hit(&mut c, "time");
                "time"
            }
            95..=97 => {
                let now = w.env.time;
                let (due, rest): (Vec<_>, Vec<_>) = tickets.drain(..).partition(|t| t.3 <= now);
                tickets = rest;
                for (ticket, recipient, payer, _) in due {
                    let ix = w.m.settle_ix(&w.usdc, &ticket, &recipient, &payer);
                    w.env.ok(&[ix], &[]);
                    hit(&mut c, "ticket settled");
                }
                "tickets"
            }
            _ => {
                if rng.below(2) == 0 {
                    let amount = (1 + rng.below(50_000)) * USDC;
                    w.env.ok(&[q.pool_deposit_ix(&house.pubkey(), &w.house_acc, amount)], &[&house]);
                    hit(&mut c, "pool deposit");
                } else {
                    let pool = read_venue(&w.env, &q).pool;
                    let amount = 1 + rng.below(pool / 10 + 1);
                    let n = w.nonce();
                    let ix = q.pool_withdraw_ix(&house.pubkey(), &w.house_acc, amount, n);
                    match w.env.send(&[ix], &[&house]) {
                        Ok(m) => {
                            let o = outcome(&m);
                            if o.queued > 0 {
                                tickets.push((q.ticket(&house.pubkey(), n), w.house_acc, house.pubkey(), o.eta_s));
                            }
                            hit(&mut c, "pool withdraw");
                        }
                        Err(e) => {
                            let k = match custom_code(&e) {
                                Some(qerr::BUDGET_EXHAUSTED) => "budget refused",
                                Some(verr::QUEUE_FULL) => "vault queue full",
                                _ => panic!("pool withdraw at step {step}: {:?}\n{}", e.err, e.meta.logs.join("\n")),
                            };
                            hit(&mut c, k);
                        }
                    }
                }
                "pool"
            }
        };
        check(&w, step, what, &traders);
        hit(&mut c, "steps");
        step += 1;
    }
    c
}

/// The section 5 invariant after every step of a seeded random run, in each
/// custody mode: `pool + collateral_total` is exactly what custody holds for
/// the venue, and the traders' collateral sums to `collateral_total`. The
/// counters make a run that never reached a branch fail.
#[test]
fn the_books_never_promise_more_than_the_vault_holds() {
    for (plain, seed) in [(false, 0x5157_4159_0001u64), (true, 0x5157_4159_0002)] {
        let c = random_run(plain, seed, 2_000);
        let mode = if plain { "plain" } else { "Bulkhead" };
        println!("{mode}: {c:?}");
        let mut need = vec![
            "deposit",
            "trade opened",
            "trade grew",
            "trade reduced",
            "trade flipped",
            "trade closed",
            "margin refused",
            "fifth position refused",
            "stale refused",
            "price",
            "resolve",
            "settle",
            "settle without a position",
            "withdraw",
            "withdraw above free collateral",
            "liquidate",
            "stale liquidation refused",
            "healthy refused",
            "time",
            "pool deposit",
            "pool withdraw",
        ];
        if plain {
            need.extend(["withdraw instant", "budget refused"]);
        } else {
            need.extend(["withdraw backed", "withdraw instant", "withdraw queued", "ticket settled"]);
        }
        for k in need {
            assert!(c.get(k).copied().unwrap_or(0) > 0, "{mode}: the run never reached '{k}': {c:?}");
        }
        assert!(c["steps"] >= 2_000, "{mode}: {c:?}");
    }
}

// ---------------------------------------------------------------------------
// 10. Refusals
// ---------------------------------------------------------------------------

#[test]
fn the_error_numbers_are_the_programs_own() {
    for (n, e) in [
        (qerr::INVALID_INSTRUCTION, QuayError::InvalidInstruction),
        (qerr::WRONG_ACCOUNT_TYPE, QuayError::WrongAccountType),
        (qerr::WRONG_ADDRESS, QuayError::WrongAddress),
        (qerr::ALREADY_INITIALIZED, QuayError::AlreadyInitialized),
        (qerr::NOT_UPGRADE_AUTHORITY, QuayError::NotUpgradeAuthority),
        (qerr::MISSING_SIGNATURE, QuayError::MissingSignature),
        (qerr::NOT_ADMIN, QuayError::NotAdmin),
        (qerr::NOT_ORACLE, QuayError::NotOracle),
        (qerr::NOT_RESOLVER, QuayError::NotResolver),
        (qerr::NOT_HOUSE, QuayError::NotHouse),
        (qerr::RECIPIENT_NOT_OWNED, QuayError::RecipientNotOwned),
        (qerr::WRONG_MINT, QuayError::WrongMint),
        (qerr::WRONG_TOKEN_PROGRAM, QuayError::WrongTokenProgram),
        (qerr::MARKET_RESOLVED, QuayError::MarketResolved),
        (qerr::MARKET_OPEN, QuayError::MarketOpen),
        (qerr::NOT_EVENT_MARKET, QuayError::NotEventMarket),
        (qerr::INVALID_PRICE, QuayError::InvalidPrice),
        (qerr::PRICE_IN_FUTURE, QuayError::PriceInFuture),
        (qerr::PRICE_OUT_OF_ORDER, QuayError::PriceOutOfOrder),
        (qerr::STALE_PRICE, QuayError::StalePrice),
        (qerr::INSUFFICIENT_MARGIN, QuayError::InsufficientMargin),
        (qerr::INSUFFICIENT_COLLATERAL, QuayError::InsufficientCollateral),
        (qerr::TOO_MANY_POSITIONS, QuayError::TooManyPositions),
        (qerr::NO_POSITION, QuayError::NoPosition),
        (qerr::HEALTHY, QuayError::Healthy),
        (qerr::SELF_LIQUIDATION, QuayError::SelfLiquidation),
        (qerr::BUDGET_EXHAUSTED, QuayError::BudgetExhausted),
        (qerr::POOL_EXHAUSTED, QuayError::PoolExhausted),
        (qerr::ZERO_AMOUNT, QuayError::ZeroAmount),
        (qerr::OVERFLOW, QuayError::Overflow),
        (qerr::INVALID_MARKET, QuayError::InvalidMarket),
        (qerr::WRONG_VAULT_RETURN, QuayError::WrongVaultReturn),
        (qerr::WRONG_MARKET, QuayError::WrongMarket),
    ] {
        assert_eq!(n, e as u32, "{e:?}");
    }
}

/// Each venue key is checked against the key stored for its role: another
/// signer is refused with that role's code, in both custody modes.
#[test]
fn only_each_roles_own_key_acts_for_it() {
    let mut w = QuayWorld::new();
    let impostor = w.person(1_000 * USDC);
    let k = impostor.key.insecure_clone();
    let me = k.pubkey();
    let payer = w.env.payer.pubkey();
    for q in [w.b.clone(), w.p.clone()] {
        let n = w.nonce();
        for (ix, want) in [
            (q.set_budget_ix(&me, u64::MAX, 0), qerr::NOT_ADMIN),
            (q.set_keys_ix(&me, &me, &me, &me), qerr::NOT_ADMIN),
            (q.create_market_ix(&payer, &me, 2, 0, 5, 60), qerr::NOT_ADMIN),
            (q.admin_payout_ix(&me, &impostor.acc, &me, USDC, n), qerr::NOT_ADMIN),
            (q.post_price_ix(&me, PERP, 500 * ONE, w.env.time), qerr::NOT_ORACLE),
            (q.resolve_ix(&me, EVENT, 1), qerr::NOT_RESOLVER),
            (q.pool_deposit_ix(&me, &impostor.acc, USDC), qerr::NOT_HOUSE),
            (q.pool_withdraw_ix(&me, &impostor.acc, USDC, n), qerr::NOT_HOUSE),
        ] {
            assert_eq!(w.env.fails(&[ix], &[&k]), want, "plain: {}", q.plain);
        }
        // Each role's own key passes the same check.
        let admin = w.admin.insecure_clone();
        w.env.ok(&[q.set_budget_ix(&admin.pubkey(), u64::MAX, 0)], &[&admin]);
    }
}

/// A role's own key without its signature is refused: the key alone, which
/// anyone can name, is not the role.
#[test]
fn a_roles_key_that_did_not_sign_is_refused() {
    let mut w = QuayWorld::new();
    let b = w.b.clone();
    let unsigned = |mut ix: Instruction, key: &Address| {
        for a in ix.accounts.iter_mut().filter(|a| a.pubkey == *key) {
            a.is_signer = false;
        }
        ix
    };
    let (admin, oracle, resolver, house) = (w.admin.pubkey(), w.oracle.pubkey(), w.resolver.pubkey(), w.house.pubkey());
    let attacker = w.person(0);
    for ix in [
        unsigned(b.set_budget_ix(&admin, u64::MAX, 0), &admin),
        unsigned(b.set_keys_ix(&admin, &attacker.pk(), &attacker.pk(), &attacker.pk()), &admin),
        unsigned(b.post_price_ix(&oracle, PERP, 500 * ONE, w.env.time), &oracle),
        unsigned(b.resolve_ix(&resolver, EVENT, 1), &resolver),
        unsigned(b.pool_withdraw_ix(&house, &w.house_acc, USDC, 1), &house),
    ] {
        assert_eq!(w.env.fails(&[ix], &[]), qerr::MISSING_SIGNATURE);
    }
    // A trader's withdrawal and trade need the trader's signature too.
    let alice = w.trader(&b, 1_000 * USDC);
    let n = w.nonce();
    let ix = unsigned(b.withdraw_ix(&alice.pk(), &alice.acc, USDC, n, &[]), &alice.pk());
    assert_eq!(w.env.fails(&[ix], &[]), qerr::MISSING_SIGNATURE);
    let ix = unsigned(b.trade_ix(&alice.pk(), PERP, &[], units(1)), &alice.pk());
    assert_eq!(w.env.fails(&[ix], &[]), qerr::MISSING_SIGNATURE);
    assert_eq!(read_venue(&w.env, &b).budget_max, u64::MAX);
    assert_eq!(read_market(&w.env, &b, PERP).price, 100 * ONE);
}

#[test]
fn init_is_once_and_only_by_the_upgrade_authority() {
    let mut w = QuayWorld::new();
    let keys = [&w.admin.pubkey(), &w.oracle.pubkey(), &w.resolver.pubkey(), &w.house.pubkey()];
    let auth = w.authority.insecure_clone();
    for q in [w.b.clone(), w.p.clone()] {
        let ix = q.init_ix(&w.env.payer.pubkey(), &auth.pubkey(), keys, 0, NO_BUDGET);
        assert_eq!(w.env.fails(&[ix], &[&auth]), qerr::ALREADY_INITIALIZED);
    }
    // A fresh deployment: whoever calls first is not the venue's owner.
    let elf = so("bulkhead_quay");
    let (id, _) = w.env.deploy(&elf, &auth, elf.len() * 2);
    let fresh = QuayRef::new(id, false, &w.m, &w.usdc);
    let stranger = w.person(0);
    let ix = fresh.init_ix(&w.env.payer.pubkey(), &stranger.pk(), keys, 0, NO_BUDGET);
    assert_eq!(w.env.fails(&[ix], &[&stranger.key]), qerr::NOT_UPGRADE_AUTHORITY);
    // Another program's programdata (the Bulkhead twin's), with its real authority.
    let mut ix = fresh.init_ix(&w.env.payer.pubkey(), &auth.pubkey(), keys, 0, NO_BUDGET);
    ix.accounts[4].pubkey = w.b.programdata;
    assert_eq!(w.env.fails(&[ix], &[&auth]), qerr::NOT_UPGRADE_AUTHORITY);
    // Another program's account in the program slot.
    let mut ix = fresh.init_ix(&w.env.payer.pubkey(), &auth.pubkey(), keys, 0, NO_BUDGET);
    ix.accounts[3].pubkey = w.b.program;
    assert_eq!(w.env.fails(&[ix], &[&auth]), qerr::WRONG_ADDRESS);
    // A custody mode that does not exist.
    let mut ix = fresh.init_ix(&w.env.payer.pubkey(), &auth.pubkey(), keys, 0, NO_BUDGET);
    ix.data[1 + 128] = 2;
    assert_eq!(w.env.fails(&[ix], &[&auth]), qerr::INVALID_INSTRUCTION);
    // The authority itself, once.
    let ix = fresh.init_ix(&w.env.payer.pubkey(), &auth.pubkey(), keys, 7, (5, 1));
    w.env.ok(&[ix], &[&auth]);
    let v = read_venue(&w.env, &fresh);
    assert_eq!((v.pool, v.budget_max, v.budget_per_s, v.budget_left, v.custody, v.decimals), (7, 5, 1, 5, 0, 6));
    assert_eq!(v.admin, w.admin.pubkey().to_bytes());
    assert_eq!(v.mint, w.usdc.mint.to_bytes());
}

/// Quay signs only for the Vault it was built for. A Vault binary at another
/// address, named by the transaction, is refused before any CPI.
#[test]
fn quay_will_not_sign_for_a_different_vault_program() {
    let mut w = QuayWorld::new();
    let b = w.b.clone();
    let wrong = Address::new_unique();
    w.env.svm.add_program(wrong, &so("bulkhead_vault")).unwrap();
    let alice = w.person(1_000 * USDC);
    let deposit = swap(&b.deposit_ix(&alice.pk(), &alice.acc, 1_000 * USDC), 3 + 1, wrong);
    let bob = w.trader(&b, 1_000 * USDC);
    let n = w.nonce();
    let withdraw = swap(&b.withdraw_ix(&bob.pk(), &bob.acc, USDC, n, &[]), 3 + 1, wrong);
    let admin = w.admin.insecure_clone();
    let n = w.nonce();
    let payout = swap(&b.admin_payout_ix(&admin.pubkey(), &bob.acc, &bob.pk(), USDC, n), 2 + 1, wrong);
    for (ix, k) in [(deposit, &alice.key), (withdraw, &bob.key), (payout, &admin)] {
        match w.env.send(&[ix], &[k]) {
            Ok(m) => panic!("expected IncorrectProgramId, succeeded\n{}", m.logs.join("\n")),
            Err(e) => {
                let logs = e.meta.logs.join("\n");
                assert_eq!(e.err, TransactionError::InstructionError(0, InstructionError::IncorrectProgramId), "{logs}");
                assert!(!logs.contains(&format!("Program {wrong} invoke")), "{logs}");
            }
        }
    }
    assert_eq!(w.env.balance(&alice.acc), 1_000 * USDC);
    assert_eq!(read_trader(&w.env, &b, &bob.pk()).collateral, 1_000 * USDC);
}

/// The Quay-side accounts of each custody tail: the caller PDA, the venue's
/// mint (a vault of another mint in the same protocol would otherwise be
/// booked as collateral), the plain vault's address and its token program.
#[test]
fn every_custody_tail_account_quay_reads_is_checked() {
    let mut w = QuayWorld::new();
    let (b, p) = (w.b.clone(), w.p.clone());
    let alice = w.person(10_000 * USDC);
    // Bulkhead deposit tail: caller (3 + 0), mint (3 + 5).
    let ix = b.deposit_ix(&alice.pk(), &alice.acc, USDC);
    assert_eq!(w.env.fails(&[swap(&ix, 3, Address::new_unique())], &[&alice.key]), qerr::WRONG_ADDRESS);
    let (other_mint, _) = w.env.create_mint(6, &w.usdc.token_program);
    // After the seal a new vault starts with its unbacked lane closed.
    let closed = Limits { short_bps: 0, ..Limits::default_limits() };
    let other = w.m.create_vault_for(&mut w.env, other_mint, Keypair::new(), 6, closed, [3; 32], w.usdc.token_program);
    let other_acc = w.env.token_account(&other_mint, &alice.pk(), &w.usdc.token_program);
    let mut ix = b.deposit_ix(&alice.pk(), &other_acc, USDC);
    ix.accounts[3 + 3].pubkey = other.vault;
    ix.accounts[3 + 4].pubkey = other.vault_tokens;
    ix.accounts[3 + 5].pubkey = other_mint;
    assert_eq!(w.env.fails(&[ix], &[&alice.key]), qerr::WRONG_MINT, "another mint's vault of the same protocol");
    // Plain deposit tail: plain vault (3 + 0), mint (3 + 1), token program (3 + 3).
    let ix = p.deposit_ix(&alice.pk(), &alice.acc, USDC);
    let decoy = w.env.token_account(&w.usdc.mint, &p.venue, &w.usdc.token_program);
    assert_eq!(w.env.fails(&[swap(&ix, 3, decoy)], &[&alice.key]), qerr::WRONG_ADDRESS, "a token account the venue PDA owns, not the plain vault");
    assert_eq!(w.env.fails(&[swap(&ix, 4, other_mint)], &[&alice.key]), qerr::WRONG_MINT);
    let fake = Address::new_unique();
    w.env.svm.add_program(fake, &so("bulkhead_harbor")).unwrap();
    assert_eq!(w.env.fails(&[swap(&ix, 6, fake)], &[&alice.key]), qerr::WRONG_TOKEN_PROGRAM);
    // Plain payout tail: a token program the transaction names would get the
    // venue PDA's signature over the whole plain vault.
    let bob = w.trader(&p, 1_000 * USDC);
    let n = w.nonce();
    let ix = p.withdraw_ix(&bob.pk(), &bob.acc, USDC, n, &[]);
    assert_eq!(w.env.fails(&[swap(&ix, 3 + 3, fake)], &[&bob.key]), qerr::WRONG_TOKEN_PROGRAM);
    assert_eq!(w.env.fails(&[swap(&ix, 3, decoy)], &[&bob.key]), qerr::WRONG_ADDRESS);
    // Bulkhead payout tail: the caller.
    let carol = w.trader(&b, 1_000 * USDC);
    let n = w.nonce();
    let ix = b.withdraw_ix(&carol.pk(), &carol.acc, USDC, n, &[]);
    assert_eq!(w.env.fails(&[swap(&ix, 3, Address::new_unique())], &[&carol.key]), qerr::WRONG_ADDRESS);
    w.env.ok(&[ix], &[&carol.key]);
    assert_eq!(w.env.balance(&carol.acc), USDC, "the real tail pays");
}

/// A trader is paid only into a token account it owns; the house too.
#[test]
fn a_payout_goes_only_to_an_account_the_paid_party_owns() {
    let mut w = QuayWorld::new();
    let house = w.house.insecure_clone();
    for q in [w.b.clone(), w.p.clone()] {
        let alice = w.trader(&q, 1_000 * USDC);
        let bob = w.person(0);
        let n = w.nonce();
        let ix = q.withdraw_ix(&alice.pk(), &bob.acc, 1_000 * USDC, n, &[]);
        assert_eq!(w.env.fails(&[ix], &[&alice.key]), qerr::RECIPIENT_NOT_OWNED, "plain: {}", q.plain);
        let ix = q.pool_withdraw_ix(&house.pubkey(), &bob.acc, USDC, n);
        assert_eq!(w.env.fails(&[ix], &[&house]), qerr::RECIPIENT_NOT_OWNED);
        // Not a token account at all.
        let ix = q.withdraw_ix(&alice.pk(), &alice.pk(), 1_000 * USDC, n, &[]);
        assert_eq!(w.env.fails(&[ix], &[&alice.key]), qerr::WRONG_TOKEN_PROGRAM);
        assert_eq!(w.env.balance(&bob.acc), 0);
        w.env.ok(&[q.withdraw_ix(&alice.pk(), &alice.acc, 1_000 * USDC, n, &[])], &[&alice.key]);
        assert_eq!(w.env.balance(&alice.acc), 1_000 * USDC);
    }
}

#[test]
fn a_withdrawal_above_the_free_collateral_is_refused() {
    let mut w = QuayWorld::new();
    let b = w.b.clone();
    let alice = w.trader(&b, 1_000 * USDC);
    done(w.trade(&b, &alice, PERP, units(50))); // margin 500
    assert_eq!(code(w.withdraw(&b, &alice, 501 * USDC)), qerr::INSUFFICIENT_COLLATERAL);
    // Unrealized profit is never free: at 150 the equity is 3,500 and the
    // margin 750, and still only the 1,000 deposited can leave.
    w.post(&b, PERP, 150 * ONE);
    assert_eq!(code(w.withdraw(&b, &alice, 1_000 * USDC + 1)), qerr::INSUFFICIENT_COLLATERAL);
    assert_eq!(code(w.withdraw(&b, &alice, 0)), qerr::ZERO_AMOUNT);
    // Leaving out the market of an open position cannot hide it.
    let n = w.nonce();
    let ix = b.withdraw_ix(&alice.pk(), &alice.acc, USDC, n, &[]);
    match w.env.send(&[ix], &[&alice.key]) {
        // The program's NotEnoughAccountKeys, as the runtime reports it.
        #[allow(deprecated)]
        Err(e) => assert_eq!(e.err, TransactionError::InstructionError(0, InstructionError::NotEnoughAccountKeys)),
        Ok(m) => panic!("{}", m.logs.join("\n")),
    }
    done(w.withdraw(&b, &alice, 1_000 * USDC));
    assert_eq!(w.env.balance(&alice.acc), 1_000 * USDC);
}

/// A price is posted strictly newer than the market's last, never from the
/// future, and recent when posted (spec, amended 2 Dec): a false price cannot
/// take the place of a true one under the same or an older timestamp, nor
/// arrive already aged. Within range for its kind. A trade needs it fresh.
#[test]
fn prices_are_fresh_in_order_and_in_range() {
    let mut w = QuayWorld::new();
    let b = w.b.clone();
    let oracle = w.oracle.insecure_clone();
    let admin = w.admin.insecure_clone();
    let alice = w.trader(&b, 1_000 * USDC);
    let last = read_market(&w.env, &b, PERP).price_at;
    assert_eq!(last, w.env.time, "the world priced it this second");
    let post = |w: &mut QuayWorld, id: u16, price: u64, at: i64| w.env.send(&[b.post_price_ix(&oracle.pubkey(), id, price, at)], &[&oracle]);
    let at = w.env.time;
    assert_eq!(code(post(&mut w, PERP, 100 * ONE, at + 1)), qerr::PRICE_IN_FUTURE);
    assert_eq!(code(post(&mut w, PERP, 500 * ONE, at)), qerr::PRICE_OUT_OF_ORDER, "the same timestamp as the last");
    assert_eq!(code(post(&mut w, PERP, 500 * ONE, at - 1)), qerr::PRICE_OUT_OF_ORDER, "older than the last");
    // 100 seconds on: a timestamp newer than the last but 61 seconds old is
    // refused, one 60 seconds old is the oldest accepted.
    w.env.advance(100);
    let now = w.env.time;
    assert_eq!(code(post(&mut w, PERP, 500 * ONE, now - MAX_AGE_S as i64 - 1)), qerr::STALE_PRICE);
    done(post(&mut w, PERP, 100 * ONE, now - MAX_AGE_S as i64));
    assert_eq!(code(post(&mut w, EVENT, ONE + 1, now)), qerr::INVALID_PRICE);
    assert_eq!(code(post(&mut w, PERP, 0, now)), qerr::INVALID_PRICE);
    done(post(&mut w, EVENT, ONE, now));
    assert_eq!(read_market(&w.env, &b, EVENT).price, ONE);
    // A new market has never been priced (price_at 0): its first price is accepted.
    let payer = w.env.payer.pubkey();
    w.env.ok(&[b.create_market_ix(&payer, &admin.pubkey(), 2, 0, 5, MAX_AGE_S)], &[&admin]);
    assert_eq!(read_market(&w.env, &b, 2).price_at, 0);
    done(post(&mut w, 2, 7 * ONE, now));
    assert_eq!((read_market(&w.env, &b, 2).price, read_market(&w.env, &b, 2).price_at), (7 * ONE, now));
    // Trading: fresh up to the market's 60 seconds, stale one second after.
    // The perpetual's price is stamped 60 seconds ago: it is at its limit now.
    done(w.trade(&b, &alice, PERP, units(1)));
    w.env.advance(1);
    assert_eq!(code(w.trade(&b, &alice, PERP, units(1))), qerr::STALE_PRICE);
}

/// A plain venue's first deposit creates the trader's account, which needs
/// the system program: the plain deposit tail ends with it (spec, amended
/// 2 Dec). Without it the first deposit cannot be made.
#[test]
fn a_first_plain_deposit_needs_the_system_program_at_the_end_of_its_tail() {
    let mut w = QuayWorld::new();
    let p = w.p.clone();
    let alice = w.person(1_000 * USDC);
    let ix = p.deposit_ix(&alice.pk(), &alice.acc, 1_000 * USDC);
    assert_eq!(ix.accounts.len(), 3 + 5);
    assert_eq!(ix.accounts[3 + 4].pubkey, SYSTEM, "the tail's last account");
    let mut short = ix.clone();
    short.accounts.pop();
    match w.env.send(&[short], &[&alice.key]) {
        Ok(m) => panic!("a first deposit without the system program went through\n{}", m.logs.join("\n")),
        // The runtime cannot find the program Quay invokes to create the account.
        Err(e) => assert_eq!(e.err, TransactionError::InstructionError(0, InstructionError::MissingAccount)),
    }
    w.env.ok(&[ix], &[&alice.key]);
    assert_eq!(read_trader(&w.env, &p, &alice.pk()).collateral, 1_000 * USDC);
    assert_eq!(w.env.balance(&p.plain_vault), POOL + 1_000 * USDC);
    assert_books(&w.env, &p, "after the first plain deposit");
}

/// Nobody is liquidated at a stale price (spec, amended 2 Dec): every
/// market whose position would close must be fresh, as for a trade.
#[test]
fn a_liquidation_at_a_stale_price_is_refused_until_a_fresh_one_is_posted() {
    let mut w = QuayWorld::new();
    let b = w.b.clone();
    let a = w.trader(&b, 1_000 * USDC);
    let liq = w.trader(&b, 100 * USDC);
    done(w.trade(&b, &a, PERP, units(100)));
    w.post(&b, PERP, 94 * ONE); // below maintenance, as in the liquidation test
    w.env.advance(MAX_AGE_S as i64 + 1);
    let ix = b.liquidate_ix(&liq.pk(), &a.pk(), &[PERP]);
    assert_eq!(w.env.fails(std::slice::from_ref(&ix), &[&liq.key]), qerr::STALE_PRICE);
    assert_eq!(read_trader(&w.env, &b, &a.pk()).collateral, 1_000 * USDC, "nothing closed");
    // The same price, posted again now: the liquidation goes through.
    w.post(&b, PERP, 94 * ONE);
    w.env.ok(&[ix], &[&liq.key]);
    assert_eq!(read_trader(&w.env, &b, &a.pk()).collateral, 400 * USDC - 94 * USDC);
    assert_eq!(read_trader(&w.env, &b, &liq.pk()).collateral, 194 * USDC);
    assert_books(&w.env, &b, "after the liquidation");
}

#[test]
fn markets_resolve_once_and_settle_only_after() {
    let mut w = QuayWorld::new();
    let b = w.b.clone();
    let resolver = w.resolver.insecure_clone();
    let alice = w.trader(&b, 1_000 * USDC);
    done(w.trade(&b, &alice, EVENT, units(100))); // 100 YES at 50 cents
    assert_eq!(code(w.env.send(&[b.settle_ix(&alice.pk(), EVENT)], &[])), qerr::MARKET_OPEN);
    assert_eq!(code(w.env.send(&[b.resolve_ix(&resolver.pubkey(), PERP, 1)], &[&resolver])), qerr::NOT_EVENT_MARKET);
    assert_eq!(code(w.env.send(&[b.resolve_ix(&resolver.pubkey(), EVENT, 2)], &[&resolver])), qerr::INVALID_INSTRUCTION);
    w.env.ok(&[b.resolve_ix(&resolver.pubkey(), EVENT, 0)], &[&resolver]);
    assert_eq!(code(w.env.send(&[b.resolve_ix(&resolver.pubkey(), EVENT, 1)], &[&resolver])), qerr::MARKET_RESOLVED);
    let oracle = w.oracle.insecure_clone();
    let ix = b.post_price_ix(&oracle.pubkey(), EVENT, ONE, w.env.time);
    assert_eq!(code(w.env.send(&[ix], &[&oracle])), qerr::MARKET_RESOLVED);
    assert_eq!(code(w.trade(&b, &alice, EVENT, -units(100))), qerr::MARKET_RESOLVED);
    let bob = w.trader(&b, 10 * USDC);
    assert_eq!(code(w.env.send(&[b.settle_ix(&bob.pk(), EVENT)], &[])), qerr::NO_POSITION);
    done(w.env.send(&[b.settle_ix(&alice.pk(), EVENT)], &[]));
    assert_eq!(read_trader(&w.env, &b, &alice.pk()).collateral, 950 * USDC, "NO: the 50 paid is lost");
    assert_books(&w.env, &b, "after the settlement");
}

#[test]
fn margin_slots_and_markets_are_checked_on_every_trade() {
    let mut w = QuayWorld::new();
    let b = w.b.clone();
    let admin = w.admin.insecure_clone();
    let payer = w.env.payer.pubkey();
    let alice = w.trader(&b, 1_000 * USDC);
    // Leverage 10 at 100: 100 units need 1,000; one millionth more does not fit.
    assert_eq!(code(w.trade(&b, &alice, PERP, units(100) + 1)), qerr::INSUFFICIENT_MARGIN);
    assert_eq!(code(w.trade(&b, &alice, PERP, 0)), qerr::INVALID_INSTRUCTION);
    done(w.trade(&b, &alice, PERP, units(50)));
    // Reducing is always allowed, even when the margin is short.
    w.post(&b, PERP, 85 * ONE); // equity 250, margin 425
    done(w.trade(&b, &alice, PERP, -units(1)));
    // Four markets held, a fifth refused.
    for (id, kind, lev) in [(2u16, 0u8, 10u16), (3, 1, 0), (4, 1, 0)] {
        w.env.ok(&[b.create_market_ix(&payer, &admin.pubkey(), id, kind, lev, MAX_AGE_S)], &[&admin]);
        w.post(&b, id, if kind == 0 { 10 * ONE } else { ONE / 10 });
    }
    w.post(&b, PERP, 100 * ONE);
    w.post(&b, EVENT, ONE / 2);
    for id in [EVENT, 2, 3] {
        done(w.trade(&b, &alice, id, units(1)));
    }
    assert_eq!(code(w.trade(&b, &alice, 4, units(1))), qerr::TOO_MANY_POSITIONS);
    // A perpetual with leverage 0, and a kind that does not exist.
    assert_eq!(code(w.env.send(&[b.create_market_ix(&payer, &admin.pubkey(), 5, 0, 0, 60)], &[&admin])), qerr::INVALID_MARKET);
    assert_eq!(code(w.env.send(&[b.create_market_ix(&payer, &admin.pubkey(), 5, 2, 5, 60)], &[&admin])), qerr::INVALID_MARKET);
    // The next id only: a market account for any other id is not its PDA.
    assert_eq!(code(w.env.send(&[b.create_market_ix(&payer, &admin.pubkey(), 6, 0, 5, 60)], &[&admin])), qerr::WRONG_ADDRESS);
}

#[test]
fn the_pool_pays_only_what_it_holds() {
    let mut w = QuayWorld::new();
    let b = w.b.clone();
    let house = w.house.insecure_clone();
    let n = w.nonce();
    let ix = b.pool_withdraw_ix(&house.pubkey(), &w.house_acc, POOL + 1, n);
    assert_eq!(w.env.fails(&[ix], &[&house]), qerr::POOL_EXHAUSTED);
    // The house takes the pool out but for 100; a profit of 200 cannot be paid.
    let ix = b.pool_withdraw_ix(&house.pubkey(), &w.house_acc, POOL - 100 * USDC, n);
    let o = outcome(&w.env.ok(&[ix], &[&house]));
    assert_eq!(o.backed, POOL - 100 * USDC, "the house's own deposit, backed");
    let alice = w.trader(&b, 1_000 * USDC);
    done(w.trade(&b, &alice, PERP, units(10)));
    w.post(&b, PERP, 120 * ONE);
    assert_eq!(code(w.trade(&b, &alice, PERP, -units(10))), qerr::POOL_EXHAUSTED);
    assert_eq!(code(w.env.send(&[b.deposit_ix(&alice.pk(), &alice.acc, 0)], &[&alice.key])), qerr::ZERO_AMOUNT);
    assert_books(&w.env, &b, "after the house withdrew");
}

#[test]
fn liquidation_is_never_of_a_healthy_trader_or_by_itself() {
    let mut w = QuayWorld::new();
    let b = w.b.clone();
    let alice = w.trader(&b, 1_000 * USDC);
    let bob = w.trader(&b, 1_000 * USDC);
    done(w.trade(&b, &alice, PERP, units(100)));
    let ix = b.liquidate_ix(&bob.pk(), &alice.pk(), &[PERP]);
    assert_eq!(w.env.fails(&[ix], &[&bob.key]), qerr::HEALTHY);
    w.post(&b, PERP, 90 * ONE);
    let ix = b.liquidate_ix(&alice.pk(), &alice.pk(), &[PERP]);
    assert_eq!(w.env.fails(&[ix], &[&alice.key]), qerr::SELF_LIQUIDATION);
    let ix = b.liquidate_ix(&bob.pk(), &alice.pk(), &[PERP]);
    w.env.ok(&[ix], &[&bob.key]);
}

/// Every account slot an instruction decodes refuses another program's
/// account (the plain twin's record of the same kind), a forged copy of the
/// right record at another address, and, where one exists, another trader's
/// or market's genuine PDA.
#[test]
fn every_decoded_slot_refuses_another_programs_account_and_another_pda() {
    let mut w = QuayWorld::new();
    let (b, p) = (w.b.clone(), w.p.clone());
    let admin = w.admin.insecure_clone();
    let oracle = w.oracle.insecure_clone();
    let resolver = w.resolver.insecure_clone();
    let house = w.house.insecure_clone();
    let payer = w.env.payer.pubkey();
    let alice = w.trader(&b, 10_000 * USDC);
    let bob = w.trader(&b, 10_000 * USDC);
    // Alice in the plain twin too, so its trader account exists there.
    w.env.mint_to(&w.usdc.mint, &w.usdc.mint_authority, &alice.acc, USDC, &w.usdc.token_program);
    let ix = p.deposit_ix(&alice.pk(), &alice.acc, USDC);
    w.env.ok(&[ix], &[&alice.key]);
    done(w.trade(&b, &alice, PERP, units(10)));
    done(w.trade(&b, &bob, PERP, units(10)));
    let fake_venue = forged(&mut w.env, &b.venue);
    let fake_alice = forged(&mut w.env, &b.trader(&alice.pk()));
    let fake_perp = forged(&mut w.env, &b.market(PERP));
    let fake_event = forged(&mut w.env, &b.market(EVENT));
    let n = w.nonce();
    let tl = 13;

    type Case = (&'static str, Instruction, Vec<Keypair>, usize, Address, u32);
    let ak = || vec![alice.key.insecure_clone()];
    let mut cases: Vec<Case> = Vec::new();
    // The venue, in every instruction that reads it.
    let venue_slots: Vec<(&'static str, Instruction, Vec<Keypair>, usize)> = vec![
        ("create_market", b.create_market_ix(&payer, &admin.pubkey(), 2, 0, 5, 60), vec![admin.insecure_clone()], 2),
        ("post_price", b.post_price_ix(&oracle.pubkey(), PERP, 100 * ONE, w.env.time), vec![oracle.insecure_clone()], 1),
        ("resolve", b.resolve_ix(&resolver.pubkey(), EVENT, 1), vec![resolver.insecure_clone()], 1),
        ("deposit", b.deposit_ix(&alice.pk(), &alice.acc, USDC), ak(), 1),
        ("withdraw", b.withdraw_ix(&alice.pk(), &alice.acc, USDC, n, &[PERP]), ak(), 1),
        ("trade", b.trade_ix(&alice.pk(), PERP, &[], units(1)), ak(), 1),
        ("settle", b.settle_ix(&alice.pk(), PERP), vec![], 0),
        ("liquidate", b.liquidate_ix(&bob.pk(), &alice.pk(), &[PERP]), vec![bob.key.insecure_clone()], 1),
        ("set_budget", b.set_budget_ix(&admin.pubkey(), 1, 1), vec![admin.insecure_clone()], 1),
        ("set_keys", b.set_keys_ix(&admin.pubkey(), &payer, &payer, &payer), vec![admin.insecure_clone()], 1),
        ("admin_payout", b.admin_payout_ix(&admin.pubkey(), &alice.acc, &alice.pk(), USDC, n), vec![admin.insecure_clone()], 1),
        ("pool_deposit", b.pool_deposit_ix(&house.pubkey(), &w.house_acc, USDC), vec![house.insecure_clone()], 1),
        ("pool_withdraw", b.pool_withdraw_ix(&house.pubkey(), &w.house_acc, USDC, n), vec![house.insecure_clone()], 1),
    ];
    for (name, ix, k, at) in venue_slots {
        cases.push((name, ix.clone(), k.iter().map(|x| x.insecure_clone()).collect(), at, p.venue, qerr::WRONG_ACCOUNT_TYPE));
        cases.push((name, ix, k, at, fake_venue, qerr::WRONG_ADDRESS));
    }
    // Alice's trader account, where Alice signs.
    for (name, ix, at) in [
        ("deposit", b.deposit_ix(&alice.pk(), &alice.acc, USDC), 2),
        ("withdraw", b.withdraw_ix(&alice.pk(), &alice.acc, USDC, n, &[PERP]), 2),
        ("trade", b.trade_ix(&alice.pk(), PERP, &[], units(1)), 2),
    ] {
        cases.push((name, ix.clone(), ak(), at, p.trader(&alice.pk()), qerr::WRONG_ACCOUNT_TYPE));
        cases.push((name, ix.clone(), ak(), at, b.trader(&bob.pk()), qerr::WRONG_ADDRESS));
        cases.push((name, ix, ak(), at, fake_alice, qerr::WRONG_ADDRESS));
    }
    // The trader accounts nobody signs for (settle, the liquidated side), and
    // the liquidator's own, where another trader's PDA is refused.
    let settle = b.settle_ix(&alice.pk(), PERP);
    let liq = b.liquidate_ix(&bob.pk(), &alice.pk(), &[PERP]);
    let bk = || vec![bob.key.insecure_clone()];
    cases.push(("settle trader", settle.clone(), vec![], 1, p.trader(&alice.pk()), qerr::WRONG_ACCOUNT_TYPE));
    cases.push(("settle trader", settle.clone(), vec![], 1, fake_alice, qerr::WRONG_ADDRESS));
    cases.push(("liquidated", liq.clone(), bk(), 2, p.trader(&alice.pk()), qerr::WRONG_ACCOUNT_TYPE));
    cases.push(("liquidated", liq.clone(), bk(), 2, fake_alice, qerr::WRONG_ADDRESS));
    cases.push(("liquidator", liq.clone(), bk(), 3, p.trader(&alice.pk()), qerr::WRONG_ACCOUNT_TYPE));
    cases.push(("liquidator", liq.clone(), bk(), 3, b.trader(&alice.pk()), qerr::WRONG_ADDRESS));
    // Markets an instruction acts on.
    for (name, ix, k, at, fake) in [
        ("post_price market", b.post_price_ix(&oracle.pubkey(), PERP, 100 * ONE, w.env.time), vec![oracle.insecure_clone()], 2, fake_perp),
        ("resolve market", b.resolve_ix(&resolver.pubkey(), EVENT, 1), vec![resolver.insecure_clone()], 2, fake_event),
        ("trade market", b.trade_ix(&alice.pk(), PERP, &[], units(1)), ak(), 3, fake_perp),
        ("settle market", settle.clone(), vec![], 2, fake_perp),
    ] {
        let real = ix.accounts[at].pubkey;
        let twin = if real == b.market(PERP) { p.market(PERP) } else { p.market(EVENT) };
        cases.push((name, ix.clone(), k.iter().map(|x| x.insecure_clone()).collect(), at, twin, qerr::WRONG_ACCOUNT_TYPE));
        cases.push((name, ix, k, at, fake, qerr::WRONG_ADDRESS));
    }
    // Markets that price an open position: another market's genuine PDA is
    // not the market of that position.
    for (name, ix, k, at) in [
        ("withdraw position market", b.withdraw_ix(&alice.pk(), &alice.acc, USDC, n, &[PERP]), ak(), 3 + tl),
        ("trade other market", b.trade_ix(&alice.pk(), EVENT, &[PERP], units(1)), ak(), 4),
        ("liquidate position market", liq.clone(), bk(), 4),
    ] {
        cases.push((name, ix.clone(), k.iter().map(|x| x.insecure_clone()).collect(), at, p.market(PERP), qerr::WRONG_ACCOUNT_TYPE));
        cases.push((name, ix.clone(), k.iter().map(|x| x.insecure_clone()).collect(), at, fake_perp, qerr::WRONG_ADDRESS));
        cases.push((name, ix, k, at, b.market(EVENT), qerr::WRONG_MARKET));
    }
    assert!(cases.len() >= 50, "{}", cases.len());
    for (name, ix, k, at, to, want) in cases {
        let signers: Vec<&Keypair> = k.iter().collect();
        assert_eq!(w.env.fails(&[swap(&ix, at, to)], &signers), want, "{name}: account {at} replaced by {to}");
    }
    // Controls: each instruction gets past its decoded accounts unswapped.
    assert_eq!(w.env.fails(&[liq], &[&bob.key]), qerr::HEALTHY);
    assert_eq!(w.env.fails(&[settle], &[]), qerr::MARKET_OPEN);
    w.env.ok(&[b.trade_ix(&alice.pk(), EVENT, &[PERP], units(1))], &[&alice.key]);
    let ix = b.withdraw_ix(&alice.pk(), &alice.acc, USDC, n, &[PERP, EVENT]);
    w.env.ok(&[ix], &[&alice.key]);
}

// ---------------------------------------------------------------------------
// 11. Compute
// ---------------------------------------------------------------------------

/// What a withdrawal through Quay costs in Bulkhead mode, Quay and the Vault
/// together, with one open position and with four. Printed for the record
/// (`--nocapture`); bounded so a regression shows.
#[test]
fn the_compute_a_withdrawal_costs() {
    let mut w = QuayWorld::new();
    let b = w.b.clone();
    let admin = w.admin.insecure_clone();
    let payer = w.env.payer.pubkey();
    for (id, kind, lev) in [(2u16, 0u8, 10u16), (3, 1, 0)] {
        w.env.ok(&[b.create_market_ix(&payer, &admin.pubkey(), id, kind, lev, MAX_AGE_S)], &[&admin]);
        w.post(&b, id, if kind == 0 { 10 * ONE } else { ONE / 10 });
    }
    let one = w.trader(&b, 10_000 * USDC);
    done(w.trade(&b, &one, PERP, units(10)));
    let four = w.trader(&b, 10_000 * USDC);
    for id in [PERP, EVENT, 2, 3] {
        done(w.trade(&b, &four, id, units(10)));
    }
    assert_eq!(open_markets(&w.env, &b, &four.pk()).len(), 4);
    let mut cu = Vec::new();
    for who in [&one, &four] {
        let m = done(w.withdraw(&b, who, 1_000 * USDC));
        assert_eq!(outcome(&m).backed, 1_000 * USDC);
        cu.push(m.compute_units_consumed);
    }
    println!("withdraw through Quay (Bulkhead): one position {} CU, four positions {} CU", cu[0], cu[1]);
    assert!(cu[0] < cu[1], "{cu:?}");
    assert!(cu[1] < 200_000, "within one instruction's default budget: {cu:?}");
}
