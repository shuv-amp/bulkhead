//! Builds the world for `cloud/e2e/quay.sh`: a sealed Bulkhead market whose
//! protocol is Quay, and Quay twice (the Bulkhead venue and its plain twin,
//! the same binary at two program ids), each initialised with a house pool,
//! a perpetual market and an event market. Created on LiteSVM with a
//! back-dated clock, then every account and key is dumped so
//! `solana-test-validator` can boot with the same state, exactly as
//! `e2e_world.rs` does for Harbor: a real validator cannot skip the 72h seal.
//!
//!     BULKHEAD_E2E_DIR=<dir> BULKHEAD_VAULT_ID=<vault id> QUAY_SO=<quay.so> \
//!       cargo test --release --test quay_world -- --ignored
//!
//! `QUAY_SO` is a Quay built for that Vault id (`scripts/build-quay.sh <vault
//! id> <dir>`): the binary pins the Vault it signs for, and the validator
//! loads the Vault at that id. Without them, the devnet Vault id and
//! `target/deploy/bulkhead_quay.so`.

mod common;

use common::quay::*;
use common::vault::*;
use common::*;
use solana_address::Address;
use solana_instruction::AccountMeta;
use solana_keypair::Keypair;
use solana_signer::Signer;
use std::fs;

const DEVNET_VAULT: &str = "HK5FbaLtvNSPHj9HYbuStfVxXktkoMejJ9GEjn8WCY1b";

fn b64(data: &[u8]) -> String {
    const T: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::new();
    for c in data.chunks(3) {
        let n = (c[0] as u32) << 16 | (*c.get(1).unwrap_or(&0) as u32) << 8 | *c.get(2).unwrap_or(&0) as u32;
        for i in 0..4 {
            if i <= c.len() {
                out.push(T[(n >> (18 - 6 * i) & 63) as usize] as char);
            } else {
                out.push('=');
            }
        }
    }
    out
}

/// The account in the JSON form `solana-test-validator --account` reads.
fn dump_account(env: &Env, dir: &str, name: &str, address: &Address) {
    let a = env.account(address);
    let json = format!(
        "{{\"pubkey\":\"{}\",\"account\":{{\"lamports\":{},\"data\":[\"{}\",\"base64\"],\"owner\":\"{}\",\"executable\":false,\"rentEpoch\":0,\"space\":{}}}}}\n",
        address,
        a.lamports,
        b64(&a.data),
        a.owner,
        a.data.len()
    );
    fs::write(format!("{dir}/accounts/{name}.json"), json).unwrap();
}

fn save_key(dir: &str, name: &str, k: &Keypair) {
    let list: Vec<String> = k.to_bytes().iter().map(|b| b.to_string()).collect();
    fs::write(format!("{dir}/keys/{name}.json"), format!("[{}]", list.join(","))).unwrap();
}

#[test]
#[ignore]
fn build_quay_world() {
    let dir = std::env::var("BULKHEAD_E2E_DIR")
        .unwrap_or_else(|_| format!("{}/../../target/e2e/quay", env!("CARGO_MANIFEST_DIR")));
    let _ = fs::remove_dir_all(format!("{dir}/accounts"));
    let _ = fs::remove_dir_all(format!("{dir}/keys"));
    fs::create_dir_all(format!("{dir}/accounts")).unwrap();
    fs::create_dir_all(format!("{dir}/keys")).unwrap();
    let vault_program: Address = std::env::var("BULKHEAD_VAULT_ID")
        .unwrap_or_else(|_| DEVNET_VAULT.to_string())
        .parse()
        .expect("BULKHEAD_VAULT_ID is a base58 address");
    let elf = match std::env::var("QUAY_SO") {
        Ok(path) => fs::read(&path).unwrap_or_else(|_| panic!("no Quay binary at {path}")),
        Err(_) => so("bulkhead_quay"),
    };
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_secs() as i64;

    let mut env = Env::new();
    env.time = now - 80 * 3_600; // genesis 80h ago; the seal executes 8h ago
    env.sync_clock();
    env.svm.add_program(vault_program, &so("bulkhead_vault")).unwrap();
    let authority = Keypair::new();
    env.fund(&authority);
    let (b_id, b_data) = env.deploy(&elf, &authority, elf.len() * 2);
    let (p_id, _) = env.deploy(&elf, &authority, elf.len() * 2);

    // The Vault side, registered by Quay's upgrade authority (docs/07 §2
    // step 2), with four guardians and a quorum of two.
    let m = Market {
        vault_program,
        harbor: b_id,
        caller: pda(&[b"bulkhead-caller"], &b_id),
        protocol: pda(&[b"protocol", b_id.as_ref()], &vault_program),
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

    // The venues' keys. The Bulkhead venue has no budget of its own (the
    // Vault bounds it); the plain venue ships the usual one: 2% of the pool,
    // refilled over an hour.
    let (admin, oracle, resolver, house) = (Keypair::new(), Keypair::new(), Keypair::new(), Keypair::new());
    for k in [&admin, &oracle, &resolver, &house] {
        env.fund(k);
    }
    let house_acc = env.token_account(&usdc.mint, &house.pubkey(), &usdc.token_program);
    env.mint_to(&usdc.mint, &usdc.mint_authority, &house_acc, 2 * POOL, &usdc.token_program);
    let plain_budget = (POOL / 50, POOL / 50 / 3_600);
    for (q, budget) in [(&b, NO_BUDGET), (&p, plain_budget)] {
        let keys = [&admin.pubkey(), &oracle.pubkey(), &resolver.pubkey(), &house.pubkey()];
        env.ok(&[q.init_ix(&env.payer.pubkey(), &authority.pubkey(), keys, 0, budget)], &[&authority]);
        let payer = env.payer.pubkey();
        let perp = q.create_market_ix(&payer, &admin.pubkey(), PERP, 0, PERP_LEVERAGE, MAX_AGE_S);
        let event = q.create_market_ix(&payer, &admin.pubkey(), EVENT, 1, 0, MAX_AGE_S);
        env.ok(&[perp, event], &[&admin]);
        env.ok(&[q.pool_deposit_ix(&house.pubkey(), &house_acc, POOL)], &[&house]);
        // A first price, hours old by the time the validator runs: the price
        // keeper replaces it with a fresh one before anyone trades.
        env.ok(&[q.post_price_ix(&oracle.pubkey(), PERP, 100 * ONE, env.time)], &[&oracle]);
        env.ok(&[q.post_price_ix(&oracle.pubkey(), EVENT, ONE / 10, env.time)], &[&oracle]);
    }

    // Seal: nothing leaves a Bulkhead vault before it. The pool arrived
    // before the seal, so it counts toward the reference balance.
    env.ok(&[m.propose_seal_ix()], &[&m.admin]);
    env.advance(72 * 3_600);
    env.ok(&[m.execute_seal_ix(&[&usdc])], &[]);
    for g in &m.g {
        let hb = m.vault_ix(14, &[], vec![AccountMeta::new(m.protocol, false), AccountMeta::new_readonly(g.pubkey(), true)]);
        env.ok(&[hb], &[g]);
    }
    assert_books(&env, &b, "the Bulkhead venue, sealed");
    assert_books(&env, &p, "the plain venue");

    dump_account(&env, &dir, "protocol", &m.protocol);
    dump_account(&env, &dir, "vault", &usdc.vault);
    dump_account(&env, &dir, "vault_tokens", &usdc.vault_tokens);
    dump_account(&env, &dir, "mint", &usdc.mint);
    dump_account(&env, &dir, "house_tokens", &house_acc);
    dump_account(&env, &dir, "house_backing", &b.backing(&house.pubkey()));
    for (name, q) in [("bulkhead", &b), ("plain", &p)] {
        dump_account(&env, &dir, &format!("{name}_venue"), &q.venue);
        dump_account(&env, &dir, &format!("{name}_market0"), &q.market(PERP));
        dump_account(&env, &dir, &format!("{name}_market1"), &q.market(EVENT));
    }
    dump_account(&env, &dir, "plain_vault", &p.plain_vault);
    save_key(&dir, "vault-admin", &m.admin);
    for (i, g) in m.g.iter().enumerate() {
        save_key(&dir, &format!("guardian{i}"), g);
    }
    for (name, k) in [("admin", &admin), ("oracle", &oracle), ("resolver", &resolver), ("house", &house)] {
        save_key(&dir, name, k);
    }
    save_key(&dir, "mint-authority", &usdc.mint_authority);
    save_key(&dir, "upgrade-authority", &authority);
    save_key(&dir, "payer", &Keypair::new());

    let world = format!(
        "{{\n  \"vaultProgram\": \"{vault_program}\",\n  \"protocol\": \"{}\",\n  \"mint\": \"{}\",\n  \"tokenProgram\": \"{}\",\n  \"vault\": \"{}\",\n  \"vaultTokens\": \"{}\",\n  \"houseTokens\": \"{house_acc}\",\n  \"pool\": \"{POOL}\",\n  \"bulkhead\": {{ \"program\": \"{b_id}\", \"venue\": \"{}\", \"budgetMax\": \"{}\", \"budgetPerS\": \"{}\" }},\n  \"plain\": {{ \"program\": \"{p_id}\", \"venue\": \"{}\", \"plainVault\": \"{}\", \"budgetMax\": \"{}\", \"budgetPerS\": \"{}\" }},\n  \"markets\": {{ \"perp\": {PERP}, \"event\": {EVENT}, \"maxLeverage\": {PERP_LEVERAGE}, \"maxAgeS\": {MAX_AGE_S} }},\n  \"builtAtS\": {now}\n}}\n",
        m.protocol,
        usdc.mint,
        usdc.token_program,
        usdc.vault,
        usdc.vault_tokens,
        b.venue,
        NO_BUDGET.0,
        NO_BUDGET.1,
        p.venue,
        p.plain_vault,
        plain_budget.0,
        plain_budget.1,
    );
    fs::write(format!("{dir}/world.json"), world).unwrap();
    println!("Quay world written to {dir}");
}
