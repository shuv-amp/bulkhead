//! Custody: tokens in (`deposit`) and out (`payout`), through a Bulkhead Vault
//! or through the venue's own token account.
//!
//! The venue's books are kept by the caller (`lib.rs`); this module only moves
//! tokens and reports what moved. Each mode has its own account tail, which
//! follows the Quay accounts of the instruction:
//!
//! - deposit, Bulkhead (10): caller, vault program, protocol, vault [w], vault
//!   tokens [w], mint, source token account [w], backing PDA of the depositor
//!   [w], token program, system.
//! - deposit, plain (5): plain vault [w], mint, source token account [w],
//!   token program, system. The system program is there for a first
//!   deposit, which creates the trader's account: a CPI can only invoke a
//!   program the instruction lists.
//! - payout, Bulkhead (13): caller, vault program, protocol [w], vault [w],
//!   vault tokens [w], mint, recipient token account [w], backing PDA of the
//!   recipient's owner [w], token program, ticket PDA [w], system, asset PDA of
//!   the mint, a price placeholder (the system program).
//! - payout, plain (4): plain vault [w], mint, recipient token account [w],
//!   token program. The venue PDA signs as the plain vault's authority.
//!
//! In Bulkhead mode the payer of the Vault instruction (rent for a backing or
//! a ticket) is account 0 of the Quay instruction, which also signs a deposit
//! as the source authority: the Vault credits that key's own ledger, so its
//! own money comes back instantly (docs/07 §2).

use crate::error::QuayError;
use crate::state::{Venue, CUSTODY_BULKHEAD};
use crate::{seeds, VAULT_ID};
use pinocchio::cpi::{invoke, invoke_signed, Seed, Signer};
use pinocchio::error::ProgramError;
use pinocchio::instruction::{InstructionAccount, InstructionView};
use pinocchio::sysvars::{rent::Rent, Sysvar};
use pinocchio::{AccountView, Address, ProgramResult};

pub const SYSTEM_PROGRAM: Address = Address::new_from_array([0; 32]);
/// `TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA`
pub const TOKEN_PROGRAM: Address = Address::new_from_array([
    6, 221, 246, 225, 215, 101, 161, 147, 217, 203, 225, 70, 206, 235, 121, 172, 28, 180, 133, 237,
    95, 91, 55, 145, 58, 140, 245, 133, 126, 255, 0, 169,
]);
/// `TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb`
pub const TOKEN_2022: Address = Address::new_from_array([
    6, 221, 246, 225, 238, 117, 143, 222, 24, 66, 93, 188, 228, 108, 205, 218, 182, 26, 252, 77,
    131, 185, 13, 39, 254, 189, 249, 40, 216, 161, 139, 252,
]);

const VAULT_DEPOSIT: u8 = 7;
const VAULT_RELEASE: u8 = 8;

/// The Vault's `ReleaseOutcome`: backed, instant, queued, ticket_id (u64),
/// eta_s (i64).
pub type Outcome = [u8; 40];

/// Accounts in a deposit tail.
pub fn deposit_len(custody: u8) -> usize {
    if custody == CUSTODY_BULKHEAD {
        10
    } else {
        5
    }
}

/// Accounts in a payout tail.
pub fn payout_len(custody: u8) -> usize {
    if custody == CUSTODY_BULKHEAD {
        13
    } else {
        4
    }
}

/// Index of the recipient token account in a payout tail.
fn recipient_index(custody: u8) -> usize {
    if custody == CUSTODY_BULKHEAD {
        6
    } else {
        2
    }
}

pub fn is_token_program(a: &Address) -> bool {
    a == &TOKEN_PROGRAM || a == &TOKEN_2022
}

/// A token account's (mint, owner, amount). Only an initialized account a
/// token program owns is read; a multisig, or a Token-2022 mint, which pass a
/// length check, are refused (the Vault's `token_account_fields`).
pub fn token_account(a: &AccountView) -> Result<([u8; 32], [u8; 32], u64), ProgramError> {
    if !is_token_program(a.owner()) {
        return Err(QuayError::WrongTokenProgram.into());
    }
    let d = a.try_borrow()?;
    if d.len() < 165 || d.len() == 355 || d[108] == 0 {
        return Err(QuayError::WrongAccountType.into());
    }
    if d.len() > 165 && (a.owner() != &TOKEN_2022 || d[165] != 2) {
        return Err(QuayError::WrongAccountType.into());
    }
    let mut mint = [0u8; 32];
    let mut owner = [0u8; 32];
    let mut amount = [0u8; 8];
    mint.copy_from_slice(&d[0..32]);
    owner.copy_from_slice(&d[32..64]);
    amount.copy_from_slice(&d[64..72]);
    Ok((mint, owner, u64::from_le_bytes(amount)))
}

/// The decimals of an initialized mint a token program owns.
pub fn mint_decimals(mint: &AccountView) -> Result<u8, ProgramError> {
    if !is_token_program(mint.owner()) {
        return Err(QuayError::WrongTokenProgram.into());
    }
    let d = mint.try_borrow()?;
    if d.len() < 82 || d[45] != 1 {
        return Err(QuayError::WrongMint.into());
    }
    // Longer than a classic mint: a Token-2022 mint (account type 1 after the
    // padding to 165), never a token account or a multisig read as one.
    if d.len() > 82 && (mint.owner() != &TOKEN_2022 || d.len() <= 165 || d[165] != 1) {
        return Err(QuayError::WrongMint.into());
    }
    Ok(d[44])
}

/// The owner of the token account a payout goes to (its tail's recipient).
/// Withdrawals check it against the paid party; every payout's event names it.
pub fn recipient_owner(custody: u8, tail: &[AccountView]) -> Result<[u8; 32], ProgramError> {
    let r = tail
        .get(recipient_index(custody))
        .ok_or(ProgramError::NotEnoughAccountKeys)?;
    Ok(token_account(r)?.1)
}

/// Tokens from `payer`'s token account into custody. Returns what arrived,
/// which is what the books credit: a fee-charging mint delivers less.
pub fn deposit(
    program_id: &Address,
    venue: &Venue,
    payer: &AccountView,
    tail: &[AccountView],
    amount: u64,
) -> Result<u64, ProgramError> {
    if tail.len() < deposit_len(venue.custody) {
        return Err(ProgramError::NotEnoughAccountKeys);
    }
    if venue.custody == CUSTODY_BULKHEAD {
        let caller = check_vault_tail(program_id, venue, tail, 5)?;
        let mut data = [0u8; 9];
        data[0] = VAULT_DEPOSIT;
        data[1..9].copy_from_slice(&amount.to_le_bytes());
        // Vault accounts: caller [s], protocol, vault [w], vault tokens [w],
        // mint, source [w], source authority [s], backing [w], payer [s,w],
        // token program, system. The depositor is both the authority and
        // the payer, and its signature is its own, never a Quay PDA's.
        let views = [
            caller, &tail[2], &tail[3], &tail[4], &tail[5], &tail[6], payer, &tail[7], payer,
            &tail[8], &tail[9],
        ];
        let metas = [
            InstructionAccount::readonly_signer(caller.address()),
            forward(&tail[2]),
            forward(&tail[3]),
            forward(&tail[4]),
            forward(&tail[5]),
            forward(&tail[6]),
            InstructionAccount::readonly_signer(payer.address()),
            forward(&tail[7]),
            InstructionAccount::new(payer.address(), payer.is_writable(), true),
            forward(&tail[8]),
            forward(&tail[9]),
        ];
        let (rd, n) = vault_call(venue, &metas, &views, &data)?;
        if n != 8 {
            return Err(QuayError::WrongVaultReturn.into());
        }
        let mut received = [0u8; 8];
        received.copy_from_slice(&rd[..8]);
        return Ok(u64::from_le_bytes(received));
    }
    let (plain, mint, source, token_program) = (&tail[0], &tail[1], &tail[2], &tail[3]);
    check_plain_tail(program_id, venue, plain, mint, token_program)?;
    let before = token_account(plain)?.2;
    transfer_checked(
        token_program,
        source,
        mint,
        plain,
        payer,
        amount,
        venue.decimals,
        &[],
    )?;
    let after = token_account(plain)?.2;
    Ok(after.checked_sub(before).ok_or(QuayError::Overflow)?)
}

/// Tokens out of custody to the tail's recipient. Returns the outcome: in
/// Bulkhead mode the Vault's own (`backed`, `instant`, `queued`, ...); in plain
/// mode everything is paid at once and reported as `instant`.
#[allow(clippy::too_many_arguments)]
pub fn payout(
    program_id: &Address,
    venue: &Venue,
    venue_account: &AccountView,
    payer: &AccountView,
    tail: &[AccountView],
    amount: u64,
    nonce: u64,
) -> Result<Outcome, ProgramError> {
    if tail.len() < payout_len(venue.custody) {
        return Err(ProgramError::NotEnoughAccountKeys);
    }
    if venue.custody == CUSTODY_BULKHEAD {
        let caller = check_vault_tail(program_id, venue, tail, 5)?;
        let mut data = [0u8; 17];
        data[0] = VAULT_RELEASE;
        data[1..9].copy_from_slice(&amount.to_le_bytes());
        data[9..17].copy_from_slice(&nonce.to_le_bytes());
        // Vault accounts: caller [s], protocol [w], vault [w], vault tokens
        // [w], mint, recipient [w], backing [w], token program, payer [s,w],
        // ticket [w], system, then the mint's (asset PDA, price) pair.
        let views = [
            caller, &tail[2], &tail[3], &tail[4], &tail[5], &tail[6], &tail[7], &tail[8], payer,
            &tail[9], &tail[10], &tail[11], &tail[12],
        ];
        let metas = [
            InstructionAccount::readonly_signer(caller.address()),
            forward(&tail[2]),
            forward(&tail[3]),
            forward(&tail[4]),
            forward(&tail[5]),
            forward(&tail[6]),
            forward(&tail[7]),
            forward(&tail[8]),
            InstructionAccount::new(payer.address(), payer.is_writable(), true),
            forward(&tail[9]),
            forward(&tail[10]),
            forward(&tail[11]),
            forward(&tail[12]),
        ];
        let (outcome, n) = vault_call(venue, &metas, &views, &data)?;
        if n != 40 {
            return Err(QuayError::WrongVaultReturn.into());
        }
        return Ok(outcome);
    }
    let (plain, mint, recipient, token_program) = (&tail[0], &tail[1], &tail[2], &tail[3]);
    check_plain_tail(program_id, venue, plain, mint, token_program)?;
    let bump = [venue.bump];
    let signer_seeds = [Seed::from(seeds::VENUE), Seed::from(&bump)];
    transfer_checked(
        token_program,
        plain,
        mint,
        recipient,
        venue_account,
        amount,
        venue.decimals,
        &[Signer::from(&signer_seeds)],
    )?;
    let mut outcome = [0u8; 40];
    outcome[8..16].copy_from_slice(&amount.to_le_bytes());
    Ok(outcome)
}

/// Forwards an account to the Vault with the writability the transaction
/// gave it, and never with a signature Quay did not check.
fn forward(a: &AccountView) -> InstructionAccount<'_> {
    InstructionAccount::new(a.address(), a.is_writable(), false)
}

/// Checks the Quay-side accounts of a Bulkhead tail and returns the caller.
///
/// The Vault program is compared with the id this binary was built for, never
/// with one the transaction names: the caller PDA's signature is what the
/// Vault trusts as "this protocol", and it carries into whatever program is
/// invoked. The mint must be the venue's: the same protocol may hold a vault
/// for another mint, and a deposit of that mint would otherwise be booked as
/// this venue's collateral.
fn check_vault_tail<'a>(
    program_id: &Address,
    venue: &Venue,
    tail: &'a [AccountView],
    mint_index: usize,
) -> Result<&'a AccountView, ProgramError> {
    if tail[1].address() != &VAULT_ID {
        return Err(ProgramError::IncorrectProgramId);
    }
    let caller = &tail[0];
    let expected = Address::derive_address(&[seeds::CALLER], Some(venue.caller_bump), program_id);
    if caller.address() != &expected {
        return Err(QuayError::WrongAddress.into());
    }
    if tail[mint_index].address().as_ref() != venue.mint {
        return Err(QuayError::WrongMint.into());
    }
    Ok(caller)
}

/// Calls the pinned Vault signed by the caller PDA and returns its return
/// data (and its length), accepted only if the Vault set it.
fn vault_call<const N: usize>(
    venue: &Venue,
    metas: &[InstructionAccount; N],
    views: &[&AccountView; N],
    data: &[u8],
) -> Result<([u8; 40], usize), ProgramError> {
    let ix = InstructionView {
        program_id: &VAULT_ID,
        data,
        accounts: metas,
    };
    let bump = [venue.caller_bump];
    let signer_seeds = [Seed::from(seeds::CALLER), Seed::from(&bump)];
    invoke_signed(&ix, views, &[Signer::from(&signer_seeds)])?;
    let rd = pinocchio::cpi::get_return_data().ok_or(QuayError::WrongVaultReturn)?;
    let s = rd.as_slice();
    if rd.program_id() != &VAULT_ID || s.len() > 40 {
        return Err(QuayError::WrongVaultReturn.into());
    }
    let mut d = [0u8; 40];
    d[..s.len()].copy_from_slice(s);
    Ok((d, s.len()))
}

/// Checks a plain tail: the venue's own token account at its PDA, the venue's
/// mint, and that mint's own token program. Quay signs for the plain vault
/// with the venue PDA, and that signature carries into the program invoked:
/// a token program the transaction named could move the whole plain vault.
fn check_plain_tail(
    program_id: &Address,
    venue: &Venue,
    plain: &AccountView,
    mint: &AccountView,
    token_program: &AccountView,
) -> ProgramResult {
    let (expected, _) = Address::find_program_address(&[seeds::PLAIN_VAULT], program_id);
    if plain.address() != &expected {
        return Err(QuayError::WrongAddress.into());
    }
    if mint.address().as_ref() != venue.mint {
        return Err(QuayError::WrongMint.into());
    }
    if !is_token_program(token_program.address()) || mint.owner() != token_program.address() {
        return Err(QuayError::WrongTokenProgram.into());
    }
    Ok(())
}

/// `TransferChecked` (token instruction 12).
#[allow(clippy::too_many_arguments)]
fn transfer_checked(
    token_program: &AccountView,
    from: &AccountView,
    mint: &AccountView,
    to: &AccountView,
    authority: &AccountView,
    amount: u64,
    decimals: u8,
    signer: &[Signer],
) -> ProgramResult {
    let mut data = [0u8; 10];
    data[0] = 12;
    data[1..9].copy_from_slice(&amount.to_le_bytes());
    data[9] = decimals;
    let metas = [
        InstructionAccount::writable(from.address()),
        InstructionAccount::readonly(mint.address()),
        InstructionAccount::writable(to.address()),
        InstructionAccount::readonly_signer(authority.address()),
    ];
    let ix = InstructionView {
        program_id: token_program.address(),
        data: &data,
        accounts: &metas,
    };
    invoke_signed(&ix, &[from, mint, to, authority], signer)
}

/// Creates the plain vault: a token account for the venue's mint at
/// `["plain-vault"]`, whose authority is the venue PDA.
pub fn create_plain_vault(
    program_id: &Address,
    payer: &AccountView,
    plain: &AccountView,
    mint: &AccountView,
    token_program: &AccountView,
    venue_address: &Address,
) -> ProgramResult {
    if !is_token_program(token_program.address()) || mint.owner() != token_program.address() {
        return Err(QuayError::WrongTokenProgram.into());
    }
    let (expected, bump) = Address::find_program_address(&[seeds::PLAIN_VAULT], program_id);
    if plain.address() != &expected {
        return Err(QuayError::WrongAddress.into());
    }
    // GetAccountDataSize (21): the size covers a Token-2022 mint's extensions.
    let size_ix = InstructionView {
        program_id: token_program.address(),
        data: &[21u8],
        accounts: &[InstructionAccount::readonly(mint.address())],
    };
    invoke(&size_ix, &[mint])?;
    let rd = pinocchio::cpi::get_return_data().ok_or(QuayError::WrongTokenProgram)?;
    if rd.program_id() != token_program.address() || rd.as_slice().len() != 8 {
        return Err(QuayError::WrongTokenProgram.into());
    }
    let mut size = [0u8; 8];
    size.copy_from_slice(rd.as_slice());
    let size = u64::from_le_bytes(size) as usize;
    let b = [bump];
    create_pda(
        payer,
        plain,
        &[Seed::from(seeds::PLAIN_VAULT), Seed::from(&b)],
        size,
        token_program.address(),
    )?;
    // InitializeAccount3 (18): owner = the venue PDA.
    let mut data = [0u8; 33];
    data[0] = 18;
    data[1..33].copy_from_slice(venue_address.as_ref());
    let metas = [
        InstructionAccount::writable(plain.address()),
        InstructionAccount::readonly(mint.address()),
    ];
    let ix = InstructionView {
        program_id: token_program.address(),
        data: &data,
        accounts: &metas,
    };
    invoke(&ix, &[plain, mint])
}

/// Creates a PDA account owned by `owner` (the Vault's `create_pda`). Survives
/// a griefer who pre-funds the address, which makes `CreateAccount` fail: tops
/// it up, allocates, assigns.
pub fn create_pda(
    payer: &AccountView,
    target: &AccountView,
    signer_seeds: &[Seed],
    space: usize,
    owner: &Address,
) -> ProgramResult {
    if !target.is_data_empty() || !target.owned_by(&SYSTEM_PROGRAM) {
        return Err(QuayError::AlreadyInitialized.into());
    }
    let rent = Rent::get()?.try_minimum_balance(space)?;
    let signer = [Signer::from(signer_seeds)];
    let have = target.lamports();
    if have == 0 {
        let mut d = [0u8; 52];
        d[4..12].copy_from_slice(&rent.to_le_bytes());
        d[12..20].copy_from_slice(&(space as u64).to_le_bytes());
        d[20..52].copy_from_slice(owner.as_ref());
        let metas = [
            InstructionAccount::writable_signer(payer.address()),
            InstructionAccount::writable_signer(target.address()),
        ];
        let ix = InstructionView {
            program_id: &SYSTEM_PROGRAM,
            data: &d,
            accounts: &metas,
        };
        return invoke_signed(&ix, &[payer, target], &signer);
    }
    if have < rent {
        let mut d = [0u8; 12];
        d[0..4].copy_from_slice(&2u32.to_le_bytes());
        d[4..12].copy_from_slice(&(rent - have).to_le_bytes());
        let metas = [
            InstructionAccount::writable_signer(payer.address()),
            InstructionAccount::writable(target.address()),
        ];
        let ix = InstructionView {
            program_id: &SYSTEM_PROGRAM,
            data: &d,
            accounts: &metas,
        };
        invoke(&ix, &[payer, target])?;
    }
    let metas = [InstructionAccount::writable_signer(target.address())];
    let mut d = [0u8; 12];
    d[0..4].copy_from_slice(&8u32.to_le_bytes());
    d[4..12].copy_from_slice(&(space as u64).to_le_bytes());
    let ix = InstructionView {
        program_id: &SYSTEM_PROGRAM,
        data: &d,
        accounts: &metas,
    };
    invoke_signed(&ix, &[target], &signer)?;
    let mut d = [0u8; 36];
    d[0..4].copy_from_slice(&1u32.to_le_bytes());
    d[4..36].copy_from_slice(owner.as_ref());
    let ix = InstructionView {
        program_id: &SYSTEM_PROGRAM,
        data: &d,
        accounts: &metas,
    };
    invoke_signed(&ix, &[target], &signer)
}
