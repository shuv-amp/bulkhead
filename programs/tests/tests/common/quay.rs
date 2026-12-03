//! Quay harness: instruction builders for every Quay instruction in both
//! custody modes, readers that decode Quay's accounts with Quay's own types,
//! the core's prediction of a Vault release, and `QuayWorld`: a sealed
//! Bulkhead market whose protocol is Quay, plus a plain-mode twin of the same
//! binary at a second program id.
//!
//! The binary is `target/deploy/bulkhead_quay.so`, which
//! `scripts/build-programs.sh` builds for the devnet Vault id; the world loads
//! the Vault at that id, as Harbor's tests do.
#![allow(dead_code)]

use super::vault::*;
use super::*;
use bulkhead_core::ema::ema_update;
use bulkhead_core::ledger::{Ledger, Pricing};
use bulkhead_core::limiter::{capacity_base, params_from_config, request, Decision, LimiterError};
use bulkhead_quay::state::{Market as QuayMarket, Trader, Venue};
use solana_address::Address;
use solana_instruction::{AccountMeta, Instruction};
use solana_keypair::Keypair;
use solana_signer::Signer;

pub const ONE: u64 = bulkhead_quay::math::ONE;
pub const USDC: u64 = 1_000_000;
/// The house's pool in each venue.
pub const POOL: u64 = 1_000_000 * USDC;
pub const PERP: u16 = 0;
pub const EVENT: u16 = 1;
pub const PERP_LEVERAGE: u16 = 10;
pub const MAX_AGE_S: u32 = 60;
/// `budget_max = u64::MAX`: the venue counts nothing.
pub const NO_BUDGET: (u64, u64) = (u64::MAX, 0);
/// The devnet Vault id, which `scripts/build-programs.sh` bakes into Quay.
pub const VAULT_PROGRAM: Address = Address::from_str_const("HK5FbaLtvNSPHj9HYbuStfVxXktkoMejJ9GEjn8WCY1b");

/// Quay error codes (programs/quay/src/error.rs), by number: the numbers are
/// what a client sees. `quay.rs` checks them against the program's enum.
pub mod qerr {
    pub const INVALID_INSTRUCTION: u32 = 9000;
    pub const WRONG_ACCOUNT_TYPE: u32 = 9001;
    pub const WRONG_ADDRESS: u32 = 9002;
    pub const ALREADY_INITIALIZED: u32 = 9003;
    pub const NOT_UPGRADE_AUTHORITY: u32 = 9004;
    pub const MISSING_SIGNATURE: u32 = 9005;
    pub const NOT_ADMIN: u32 = 9006;
    pub const NOT_ORACLE: u32 = 9007;
    pub const NOT_RESOLVER: u32 = 9008;
    pub const NOT_HOUSE: u32 = 9009;
    pub const RECIPIENT_NOT_OWNED: u32 = 9010;
    pub const WRONG_MINT: u32 = 9011;
    pub const WRONG_TOKEN_PROGRAM: u32 = 9012;
    pub const MARKET_RESOLVED: u32 = 9013;
    pub const MARKET_OPEN: u32 = 9014;
    pub const NOT_EVENT_MARKET: u32 = 9015;
    pub const INVALID_PRICE: u32 = 9016;
    pub const PRICE_IN_FUTURE: u32 = 9017;
    pub const PRICE_OUT_OF_ORDER: u32 = 9018;
    pub const STALE_PRICE: u32 = 9019;
    pub const INSUFFICIENT_MARGIN: u32 = 9020;
    pub const INSUFFICIENT_COLLATERAL: u32 = 9021;
    pub const TOO_MANY_POSITIONS: u32 = 9022;
    pub const NO_POSITION: u32 = 9023;
    pub const HEALTHY: u32 = 9024;
    pub const SELF_LIQUIDATION: u32 = 9025;
    pub const BUDGET_EXHAUSTED: u32 = 9026;
    pub const POOL_EXHAUSTED: u32 = 9027;
    pub const ZERO_AMOUNT: u32 = 9028;
    pub const OVERFLOW: u32 = 9029;
    pub const INVALID_MARKET: u32 = 9030;
    pub const WRONG_VAULT_RETURN: u32 = 9031;
    pub const WRONG_MARKET: u32 = 9032;
}

fn data(tag: u8, parts: &[&[u8]]) -> Vec<u8> {
    let mut d = vec![tag];
    for p in parts {
        d.extend_from_slice(p);
    }
    d
}

// ---------------------------------------------------------------------------
// One Quay deployment and its instruction builders
// ---------------------------------------------------------------------------

/// A Quay program, its venue, and every account its custody tails name.
#[derive(Clone)]
pub struct QuayRef {
    pub program: Address,
    pub programdata: Address,
    pub plain: bool,
    pub venue: Address,
    pub caller: Address,
    pub plain_vault: Address,
    pub vault_program: Address,
    pub protocol: Address,
    pub vault: Address,
    pub vault_tokens: Address,
    pub asset: Address,
    pub mint: Address,
    pub token_program: Address,
}

impl QuayRef {
    /// `m` is the Vault-side market whose protocol is the Bulkhead venue; a
    /// plain venue never names it, but its tails are built from the same mint.
    pub fn new(program: Address, plain: bool, m: &Market, v: &VaultRef) -> QuayRef {
        QuayRef {
            program,
            programdata: solana_loader_v3_interface::get_program_data_address(&program),
            plain,
            venue: pda(&[b"venue"], &program),
            caller: pda(&[b"bulkhead-caller"], &program),
            plain_vault: pda(&[b"plain-vault"], &program),
            vault_program: m.vault_program,
            protocol: m.protocol,
            vault: v.vault,
            vault_tokens: v.vault_tokens,
            asset: v.asset,
            mint: v.mint,
            token_program: v.token_program,
        }
    }

    pub fn market(&self, id: u16) -> Address {
        pda(&[b"market", &id.to_le_bytes()], &self.program)
    }
    pub fn trader(&self, owner: &Address) -> Address {
        pda(&[b"trader", owner.as_ref()], &self.program)
    }
    /// The Vault's backing PDA of `owner` under this venue's protocol.
    pub fn backing(&self, owner: &Address) -> Address {
        pda(&[b"backing", self.protocol.as_ref(), owner.as_ref()], &self.vault_program)
    }
    pub fn ticket(&self, payer: &Address, nonce: u64) -> Address {
        pda(&[b"ticket", self.protocol.as_ref(), payer.as_ref(), &nonce.to_le_bytes()], &self.vault_program)
    }

    fn ix(&self, data: Vec<u8>, accounts: Vec<AccountMeta>) -> Instruction {
        Instruction { program_id: self.program, accounts, data }
    }

    /// The deposit tail: `owner` signs as the source's authority.
    pub fn deposit_tail(&self, owner: &Address, source: &Address) -> Vec<AccountMeta> {
        if self.plain {
            return vec![
                AccountMeta::new(self.plain_vault, false),
                AccountMeta::new_readonly(self.mint, false),
                AccountMeta::new(*source, false),
                AccountMeta::new_readonly(self.token_program, false),
                AccountMeta::new_readonly(SYSTEM, false),
            ];
        }
        vec![
            AccountMeta::new_readonly(self.caller, false),
            AccountMeta::new_readonly(self.vault_program, false),
            AccountMeta::new_readonly(self.protocol, false),
            AccountMeta::new(self.vault, false),
            AccountMeta::new(self.vault_tokens, false),
            AccountMeta::new_readonly(self.mint, false),
            AccountMeta::new(*source, false),
            AccountMeta::new(self.backing(owner), false),
            AccountMeta::new_readonly(self.token_program, false),
            AccountMeta::new_readonly(SYSTEM, false),
        ]
    }

    /// The payout tail. `payer` is account 0 of the Quay instruction, which
    /// names the Vault ticket with `nonce`.
    pub fn payout_tail(&self, payer: &Address, recipient: &Address, recipient_owner: &Address, nonce: u64) -> Vec<AccountMeta> {
        if self.plain {
            return vec![
                AccountMeta::new(self.plain_vault, false),
                AccountMeta::new_readonly(self.mint, false),
                AccountMeta::new(*recipient, false),
                AccountMeta::new_readonly(self.token_program, false),
            ];
        }
        vec![
            AccountMeta::new_readonly(self.caller, false),
            AccountMeta::new_readonly(self.vault_program, false),
            AccountMeta::new(self.protocol, false),
            AccountMeta::new(self.vault, false),
            AccountMeta::new(self.vault_tokens, false),
            AccountMeta::new_readonly(self.mint, false),
            AccountMeta::new(*recipient, false),
            AccountMeta::new(self.backing(recipient_owner), false),
            AccountMeta::new_readonly(self.token_program, false),
            AccountMeta::new(self.ticket(payer, nonce), false),
            AccountMeta::new_readonly(SYSTEM, false),
            AccountMeta::new_readonly(self.asset, false),
            AccountMeta::new_readonly(SYSTEM, false), // the price placeholder: no price is read
        ]
    }

    fn markets(&self, ids: &[u16]) -> Vec<AccountMeta> {
        ids.iter().map(|id| AccountMeta::new_readonly(self.market(*id), false)).collect()
    }

    #[allow(clippy::too_many_arguments)]
    pub fn init_ix(&self, payer: &Address, authority: &Address, keys: [&Address; 4], pool_seed: u64, budget: (u64, u64)) -> Instruction {
        let custody = [self.plain as u8];
        let d = data(
            0,
            &[
                keys[0].as_ref(),
                keys[1].as_ref(),
                keys[2].as_ref(),
                keys[3].as_ref(),
                &custody,
                &pool_seed.to_le_bytes(),
                &budget.0.to_le_bytes(),
                &budget.1.to_le_bytes(),
            ],
        );
        let mut a = vec![
            AccountMeta::new(*payer, true),
            AccountMeta::new_readonly(*authority, true),
            AccountMeta::new(self.venue, false),
            AccountMeta::new_readonly(self.program, false),
            AccountMeta::new_readonly(self.programdata, false),
            AccountMeta::new_readonly(self.mint, false),
            AccountMeta::new_readonly(SYSTEM, false),
        ];
        if self.plain {
            a.push(AccountMeta::new(self.plain_vault, false));
            a.push(AccountMeta::new_readonly(self.token_program, false));
        }
        self.ix(d, a)
    }

    pub fn create_market_ix(&self, payer: &Address, admin: &Address, id: u16, kind: u8, max_leverage: u16, max_age_s: u32) -> Instruction {
        self.ix(
            data(1, &[&[kind], &max_leverage.to_le_bytes(), &max_age_s.to_le_bytes()]),
            vec![
                AccountMeta::new(*payer, true),
                AccountMeta::new_readonly(*admin, true),
                AccountMeta::new(self.venue, false),
                AccountMeta::new(self.market(id), false),
                AccountMeta::new_readonly(SYSTEM, false),
            ],
        )
    }

    pub fn post_price_ix(&self, oracle: &Address, id: u16, price: u64, at: i64) -> Instruction {
        self.ix(
            data(2, &[&price.to_le_bytes(), &at.to_le_bytes()]),
            vec![
                AccountMeta::new_readonly(*oracle, true),
                AccountMeta::new_readonly(self.venue, false),
                AccountMeta::new(self.market(id), false),
            ],
        )
    }

    pub fn resolve_ix(&self, resolver: &Address, id: u16, outcome: u8) -> Instruction {
        self.ix(
            data(3, &[&[outcome]]),
            vec![
                AccountMeta::new_readonly(*resolver, true),
                AccountMeta::new_readonly(self.venue, false),
                AccountMeta::new(self.market(id), false),
            ],
        )
    }

    pub fn deposit_ix(&self, owner: &Address, source: &Address, amount: u64) -> Instruction {
        let mut a = vec![
            AccountMeta::new(*owner, true),
            AccountMeta::new(self.venue, false),
            AccountMeta::new(self.trader(owner), false),
        ];
        a.extend(self.deposit_tail(owner, source));
        self.ix(data(4, &[&amount.to_le_bytes()]), a)
    }

    /// `markets`: the market of each open position, in slot order.
    pub fn withdraw_ix(&self, owner: &Address, recipient: &Address, amount: u64, nonce: u64, markets: &[u16]) -> Instruction {
        let mut a = vec![
            AccountMeta::new(*owner, true),
            AccountMeta::new(self.venue, false),
            AccountMeta::new(self.trader(owner), false),
        ];
        a.extend(self.payout_tail(owner, recipient, owner, nonce));
        a.extend(self.markets(markets));
        self.ix(data(5, &[&amount.to_le_bytes(), &nonce.to_le_bytes()]), a)
    }

    /// `others`: the market of every other open position, in slot order.
    pub fn trade_ix(&self, owner: &Address, market: u16, others: &[u16], delta: i64) -> Instruction {
        let mut a = vec![
            AccountMeta::new_readonly(*owner, true),
            AccountMeta::new(self.venue, false),
            AccountMeta::new(self.trader(owner), false),
            AccountMeta::new_readonly(self.market(market), false),
        ];
        a.extend(self.markets(others));
        self.ix(data(6, &[&delta.to_le_bytes()]), a)
    }

    pub fn settle_ix(&self, trader_owner: &Address, market: u16) -> Instruction {
        self.ix(
            vec![7],
            vec![
                AccountMeta::new(self.venue, false),
                AccountMeta::new(self.trader(trader_owner), false),
                AccountMeta::new_readonly(self.market(market), false),
            ],
        )
    }

    pub fn liquidate_ix(&self, liquidator: &Address, trader_owner: &Address, markets: &[u16]) -> Instruction {
        let mut a = vec![
            AccountMeta::new_readonly(*liquidator, true),
            AccountMeta::new(self.venue, false),
            AccountMeta::new(self.trader(trader_owner), false),
            AccountMeta::new(self.trader(liquidator), false),
        ];
        a.extend(self.markets(markets));
        self.ix(vec![8], a)
    }

    pub fn set_budget_ix(&self, admin: &Address, budget_max: u64, budget_per_s: u64) -> Instruction {
        self.ix(
            data(9, &[&budget_max.to_le_bytes(), &budget_per_s.to_le_bytes()]),
            vec![AccountMeta::new_readonly(*admin, true), AccountMeta::new(self.venue, false)],
        )
    }

    pub fn set_keys_ix(&self, admin: &Address, new_admin: &Address, oracle: &Address, resolver: &Address) -> Instruction {
        self.ix(
            data(10, &[new_admin.as_ref(), oracle.as_ref(), resolver.as_ref()]),
            vec![AccountMeta::new_readonly(*admin, true), AccountMeta::new(self.venue, false)],
        )
    }

    pub fn admin_payout_ix(&self, admin: &Address, recipient: &Address, recipient_owner: &Address, amount: u64, nonce: u64) -> Instruction {
        let mut a = vec![AccountMeta::new(*admin, true), AccountMeta::new(self.venue, false)];
        a.extend(self.payout_tail(admin, recipient, recipient_owner, nonce));
        self.ix(data(11, &[&amount.to_le_bytes(), &nonce.to_le_bytes()]), a)
    }

    pub fn pool_deposit_ix(&self, house: &Address, source: &Address, amount: u64) -> Instruction {
        let mut a = vec![AccountMeta::new(*house, true), AccountMeta::new(self.venue, false)];
        a.extend(self.deposit_tail(house, source));
        self.ix(data(12, &[&amount.to_le_bytes()]), a)
    }

    pub fn pool_withdraw_ix(&self, house: &Address, recipient: &Address, amount: u64, nonce: u64) -> Instruction {
        let mut a = vec![AccountMeta::new(*house, true), AccountMeta::new(self.venue, false)];
        a.extend(self.payout_tail(house, recipient, house, nonce));
        self.ix(data(13, &[&amount.to_le_bytes(), &nonce.to_le_bytes()]), a)
    }
}

// ---------------------------------------------------------------------------
// Readers: Quay's accounts, decoded by Quay's own types
// ---------------------------------------------------------------------------

pub fn read_venue(env: &Env, q: &QuayRef) -> Venue {
    Venue::load(&env.account(&q.venue).data).expect("a Quay venue")
}
pub fn read_market(env: &Env, q: &QuayRef, id: u16) -> QuayMarket {
    QuayMarket::load(&env.account(&q.market(id)).data).expect("a Quay market")
}
pub fn read_trader(env: &Env, q: &QuayRef, owner: &Address) -> Trader {
    Trader::load(&env.account(&q.trader(owner)).data).expect("a Quay trader")
}
/// The market of each of `owner`'s open positions, in slot order.
pub fn open_markets(env: &Env, q: &QuayRef, owner: &Address) -> Vec<u16> {
    match env.svm.get_account(&q.trader(owner)) {
        Some(a) if !a.data.is_empty() => Trader::load(&a.data)
            .expect("a Quay trader")
            .positions
            .iter()
            .filter(|p| p.size != 0)
            .map(|p| p.market)
            .collect(),
        _ => vec![],
    }
}

/// The tokens the venue is answerable for. Plain: the plain vault's balance.
/// Bulkhead: the vault token account's balance less what the Vault holds for
/// tickets (queued payouts already left the books) and what guardians
/// cancelled (it stays in the vault, off the books: docs/07 §2 step 8).
pub fn held(env: &Env, q: &QuayRef) -> u64 {
    if q.plain {
        return env.balance(&q.plain_vault);
    }
    let v = read_vault(env, &q.vault);
    let cancelled = u64::try_from(v.cancelled).unwrap();
    env.balance(&q.vault_tokens) - v.queued_amount - cancelled
}

/// The section 5 invariant: the books promise exactly what custody holds.
pub fn assert_books(env: &Env, q: &QuayRef, what: &str) {
    let v = read_venue(env, q);
    assert_eq!(v.pool + v.collateral_total, held(env, q), "{what}: pool {} + collateral {}", v.pool, v.collateral_total);
}

/// A payout's outcome as the transaction returned it (both modes).
pub fn quay_outcome(m: &litesvm::types::TransactionMetadata) -> Outcome {
    outcome(m)
}

/// What `bulkhead-core` says the Vault will do with a release of `amount` to
/// `owner` now, from the Vault's own state: the same touch of the reference
/// and low-water balances, the same backed-lane search over the owner's
/// ledger (the venue's mint has no asset record, so it is never priced), the
/// same limiter request.
pub fn predict(env: &Env, q: &QuayRef, owner: &Address, amount: u64) -> Result<Outcome, LimiterError> {
    let v = read_vault(env, &q.vault);
    let p = read_protocol(env, &q.protocol);
    let balance = env.balance(&q.vault_tokens);
    let t = env.time;
    let low = v.low.touch(balance, t, v.ref_initialized);
    let reference = ema_update(v.ref_balance, v.ref_updated_s, balance, t, v.ref_initialized);
    let params = params_from_config(&v.limits, capacity_base(reference, balance.min(low.low())));
    let ledger = match env.svm.get_account(&q.backing(owner)) {
        Some(a) if !a.data.is_empty() => {
            let b = bulkhead_vault::Backing::load(&a.data).unwrap();
            let list: Vec<_> = b.positions.into_iter().filter(|(_, n)| *n != 0).collect();
            Ledger::from_positions(&list).unwrap()
        }
        _ => Ledger::default(),
    };
    let mint = q.mint.to_bytes();
    let lookup = |_: &[u8; 32]| Pricing::NotAllowlisted;
    let backed = ledger.backed_amount(&mint, amount, &lookup);
    let unbacked = amount - backed;
    let frozen_ms = p.frozen_until.max(v.frozen_until).saturating_mul(1_000);
    let mut state = v.limiter_state();
    let (mut instant, mut queued, mut eta_s) = (0, 0, 0);
    if unbacked > 0 {
        match request(&mut state, &params, t * 1_000, unbacked, frozen_ms)? {
            Decision::Instant => instant = unbacked,
            Decision::Queued { eta_ms } => {
                queued = unbacked;
                eta_s = (eta_ms + 999).div_euclid(1_000);
            }
        }
    }
    Ok(Outcome { backed, instant, queued, ticket_id: p.next_ticket_id, eta_s })
}

/// The largest unbacked amount the Vault pays at once right now (the burst
/// left in its short bucket), by the core's own decision.
pub fn burst_now(env: &Env, q: &QuayRef) -> u64 {
    let nobody = Address::new_unique();
    let (mut lo, mut hi) = (0u64, env.balance(&q.vault_tokens));
    while lo < hi {
        let mid = lo + (hi - lo).div_ceil(2);
        match predict(env, q, &nobody, mid) {
            Ok(o) if o.instant == mid => lo = mid,
            _ => hi = mid - 1,
        }
    }
    lo
}

// ---------------------------------------------------------------------------
// QuayWorld
// ---------------------------------------------------------------------------

/// A trader of a venue: their key and their token account.
pub struct Who {
    pub key: Keypair,
    pub acc: Address,
}

impl Who {
    pub fn pk(&self) -> Address {
        self.key.pubkey()
    }
}

pub struct QuayWorld {
    pub env: Env,
    /// The Vault side: the protocol registered for the Bulkhead venue, its
    /// admin and guardians (Vault keys, not Quay keys).
    pub m: Market,
    pub usdc: VaultRef,
    /// The Bulkhead venue, and its plain twin (same binary, another id).
    pub b: QuayRef,
    pub p: QuayRef,
    /// Upgrade authority of both deployments.
    pub authority: Keypair,
    pub admin: Keypair,
    pub oracle: Keypair,
    pub resolver: Keypair,
    pub house: Keypair,
    pub house_acc: Address,
    nonce: u64,
}

impl QuayWorld {
    /// Neither venue has a budget of its own.
    pub fn new() -> QuayWorld {
        QuayWorld::with_budgets(NO_BUDGET, NO_BUDGET)
    }

    /// Budgets `(budget_max, budget_per_s)` for the Bulkhead and plain venues.
    /// Each venue: a perpetual (id 0, leverage 10) and an event market (id 1),
    /// both priced (100 USDC, 50 cents), a pool of `POOL` from the house.
    pub fn with_budgets(bulkhead: (u64, u64), plain: (u64, u64)) -> QuayWorld {
        let mut env = Env::new();
        env.svm.add_program(VAULT_PROGRAM, &so("bulkhead_vault")).unwrap();
        let authority = Keypair::new();
        env.fund(&authority);
        let elf = so("bulkhead_quay");
        let (b_id, b_data) = env.deploy(&elf, &authority, elf.len() * 2);
        let (p_id, _) = env.deploy(&elf, &authority, elf.len() * 2);

        // The Vault side, registered by Quay's upgrade authority (docs/07 §2
        // step 2: the authority, not a CPI anyone could call first).
        let m = Market {
            vault_program: VAULT_PROGRAM,
            harbor: b_id,
            caller: pda(&[b"bulkhead-caller"], &b_id),
            protocol: pda(&[b"protocol", b_id.as_ref()], &VAULT_PROGRAM),
            admin: Keypair::new(),
            g: [Keypair::new(), Keypair::new(), Keypair::new(), Keypair::new()],
            destination: Keypair::new(),
        };
        env.fund(&m.admin);
        for k in &m.g {
            env.fund(k);
        }
        let mut args = m.admin.pubkey().as_ref().to_vec();
        args.push(4);
        for k in &m.g {
            args.extend_from_slice(k.pubkey().as_ref());
        }
        args.push(2);
        args.extend_from_slice(&(7 * DAY).to_le_bytes());
        args.extend_from_slice(&(3 * DAY).to_le_bytes());
        args.extend_from_slice(m.destination.pubkey().as_ref());
        let reg = m.vault_ix(
            0,
            &args,
            vec![
                AccountMeta::new(env.payer.pubkey(), true),
                AccountMeta::new(m.protocol, false),
                AccountMeta::new_readonly(b_id, false),
                AccountMeta::new_readonly(b_data, false),
                AccountMeta::new_readonly(authority.pubkey(), true),
                AccountMeta::new_readonly(SYSTEM, false),
            ],
        );
        env.ok(&[reg], &[&authority]);
        let usdc = m.create_vault(&mut env, 6, Limits::default_limits(), [1; 32], None);
        let b = QuayRef::new(b_id, false, &m, &usdc);
        let p = QuayRef::new(p_id, true, &m, &usdc);

        let (admin, oracle, resolver, house) = (Keypair::new(), Keypair::new(), Keypair::new(), Keypair::new());
        for k in [&admin, &oracle, &resolver, &house] {
            env.fund(k);
        }
        let house_acc = env.token_account(&usdc.mint, &house.pubkey(), &usdc.token_program);
        env.mint_to(&usdc.mint, &usdc.mint_authority, &house_acc, 2 * POOL, &usdc.token_program);
        let mut w = QuayWorld { env, m, usdc, b, p, authority, admin, oracle, resolver, house, house_acc, nonce: 0 };
        for (q, budget) in [(w.b.clone(), bulkhead), (w.p.clone(), plain)] {
            let keys = [&w.admin.pubkey(), &w.oracle.pubkey(), &w.resolver.pubkey(), &w.house.pubkey()];
            let ix = q.init_ix(&w.env.payer.pubkey(), &w.authority.pubkey(), keys, 0, budget);
            w.env.ok(&[ix], &[&w.authority]);
            let payer = w.env.payer.pubkey();
            let perp = q.create_market_ix(&payer, &w.admin.pubkey(), PERP, 0, PERP_LEVERAGE, MAX_AGE_S);
            let event = q.create_market_ix(&payer, &w.admin.pubkey(), EVENT, 1, 0, MAX_AGE_S);
            w.env.ok(&[perp, event], &[&w.admin]);
            let ix = q.pool_deposit_ix(&w.house.pubkey(), &w.house_acc, POOL);
            w.env.ok(&[ix], &[&w.house]);
        }
        // Seal: nothing leaves a Bulkhead vault before it. The pool arrived
        // before the seal, so it counts toward the reference balance.
        w.env.ok(&[w.m.propose_seal_ix()], &[&w.m.admin]);
        w.env.advance(3 * DAY);
        let ix = w.m.execute_seal_ix(&[&w.usdc]);
        w.env.ok(&[ix], &[]);
        for q in [w.b.clone(), w.p.clone()] {
            w.post(&q, PERP, 100 * ONE);
            w.post(&q, EVENT, ONE / 2);
        }
        w
    }

    /// A ticket nonce no payer in this world has used.
    pub fn nonce(&mut self) -> u64 {
        self.nonce += 1;
        self.nonce
    }

    /// The oracle posts `price` for `market`, stamped now. A price must be
    /// strictly newer than the market's last, so when one was already posted
    /// this second the clock moves on by one.
    pub fn post(&mut self, q: &QuayRef, market: u16, price: u64) {
        if read_market(&self.env, q, market).price_at >= self.env.time {
            self.env.advance(1);
        }
        let ix = q.post_price_ix(&self.oracle.pubkey(), market, price, self.env.time);
        self.env.ok(&[ix], &[&self.oracle]);
    }

    /// A funded key with a token account holding `tokens`.
    pub fn person(&mut self, tokens: u64) -> Who {
        let key = Keypair::new();
        self.env.fund(&key);
        let acc = self.env.token_account(&self.usdc.mint, &key.pubkey(), &self.usdc.token_program);
        if tokens > 0 {
            self.env.mint_to(&self.usdc.mint, &self.usdc.mint_authority, &acc, tokens, &self.usdc.token_program);
        }
        Who { key, acc }
    }

    /// A trader who deposited `amount` into `q`.
    pub fn trader(&mut self, q: &QuayRef, amount: u64) -> Who {
        let who = self.person(amount);
        let ix = q.deposit_ix(&who.pk(), &who.acc, amount);
        self.env.ok(&[ix], &[&who.key]);
        who
    }

    /// `who` trades `delta` on `market`, naming its other open markets.
    pub fn trade(&mut self, q: &QuayRef, who: &Who, market: u16, delta: i64) -> Result<TransactionMetadata, FailedTransactionMetadata> {
        let others: Vec<u16> = open_markets(&self.env, q, &who.pk()).into_iter().filter(|m| *m != market).collect();
        let ix = q.trade_ix(&who.pk(), market, &others, delta);
        self.env.send(&[ix], &[&who.key])
    }

    /// `who` withdraws `amount` to its own token account; returns the
    /// instruction (so a test can predict before sending it).
    pub fn withdraw_ix(&mut self, q: &QuayRef, who: &Who, amount: u64) -> Instruction {
        let nonce = self.nonce();
        let markets = open_markets(&self.env, q, &who.pk());
        q.withdraw_ix(&who.pk(), &who.acc, amount, nonce, &markets)
    }

    pub fn withdraw(&mut self, q: &QuayRef, who: &Who, amount: u64) -> Result<TransactionMetadata, FailedTransactionMetadata> {
        let ix = self.withdraw_ix(q, who, amount);
        self.env.send(&[ix], &[&who.key])
    }

    /// The ticket a payout from `payer` with the last nonce handed out names.
    pub fn last_ticket(&self, q: &QuayRef, payer: &Address) -> Address {
        q.ticket(payer, self.nonce)
    }
}
