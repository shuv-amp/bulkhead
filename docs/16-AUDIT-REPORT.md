# 16. Pre-audit engagement report (9 Oct 2026)

**What this is.** This is an internal engagement run the way an audit firm runs one. Six reviewers each took one scope; none had worked on the code before. Each one researched public vulnerability checklists and real post-mortems first, then reviewed line by line, and proved each finding with a test against the real runtime (LiteSVM, the Agave loader, the mainnet feature set). The audited commit is `9aae0c4`; the fixes follow in the commit that adds this file.

**What this is not.** It is not an independent audit. The reviewers are AI agents, they share blind spots with the people who wrote the code, and they cannot vouch for anything. Mainnet funds need at least one audit by a named, independent firm. This report is meant to make that audit faster and its findings fewer: it lists what was checked, what was found, what changed, and what is left to decide.

## 1. Scope and method

| Reviewer | Scope | Method |
|---|---|---|
| Vault custody | `custody.rs`, `brakes.rs`, `token.rs`, `state.rs`, the core ledger, limiter and EMA | Invariants (solvency, G1, G2, ticket accounting, ledger soundness), then account substitution, aliasing, ordering within a transaction, arithmetic edges, Token-2022 behaviour |
| Vault governance | `governance.rs`, `genesis.rs`, `lifeboat.rs`; the core governance and classification | Every role, every way a role's power can change, every state machine (change, seal, exit, recovery), attacked with a stolen admin, a stolen recovery key, a rogue minority and a lost key |
| Floor | `programs/floor`, the core floor rules | Checked against the current Agave loader source (4.2.2 as LiteSVM bundles it, 4.3.0, master) and the feature-gate state read from mainnet, devnet and testnet |
| Oracle, tokens, math | `pyth.rs`, `token.rs`, the core math, the Python reference | Checked against Pyth's and Token-2022's current documentation and sources; adversarial math (`diff_runner.py`, `extreme_diff.py`) |
| Vulnerability classes | All on-chain code (Vault tags 0–29, Floor 0–13, Harbor 0–3) | 39 classes from Sealevel attacks, Neodyme, Sec3, Helius, Trail of Bits and Pinocchio guidance, swept across all 48 handlers; clippy with cast and indexing lints |
| Economics and design | The guarantees, against real incidents | Mango, Cashio, Wormhole, Crema, Nirvana, Solend, Loopscale, Cetus, Euler, Bybit and Drift (April 2026): would Bulkhead have stopped each one, bounded it, or not helped? |

## 2. Results

No finding allows a theft without a key. Every proven issue needed a key compromise, an admin mistake, a runtime change or an integration mistake. Each one is fixed, or stated with the reason it is not.

| Severity | Found | Fixed | Stated / to decide |
|---|---|---|---|
| High | 1 code + 3 design | 1 | 3 (§4) |
| Medium | 7 | 6 | 1 |
| Low | 9 | 6 | 3 |
| Informational | 12 | 2 | 10 |

| ID | Severity | Finding | Status |
|---|---|---|---|
| 88a | High | Before the seal, a stolen admin key swaps the guardians, proposes the seal (which locks the recovery key out), then seals and parks the vault in one transaction | Fixed: the lifeboat opens a loosen delay after the seal; the recovery key's `SetAdmin` applies during a seal review and ends it |
| 88b | Medium | A stolen admin key closes a vault for good by tightening an abdicated kind to the extreme | Fixed: tightening an abdicated kind takes a live guardian quorum |
| 88c | Low | Oracle settings unbounded (price of any age, no margin, confidence as wide as the price, zero feed) | Fixed: bounded in `consts.rs` |
| 88d | Medium | Floor: a snapshot shorter than its ELF passes identity but is not redeployable; pinned by anyone, it takes the quorum's restore away (pre-v3 programs; the fix then left some v3 code with no extent, and so no snapshot that could be pinned: `09` finding 116) | Fixed: `elf_extent` (completed by `09` findings 115 and 116, on devnet since 23 Nov) |
| 88e | Low/Medium | Floor: the staged abort binary cannot be replaced, so a runtime change breaking it breaks every stop | Fixed: a live quorum replaces it |
| 88f | Low (Medium after SIMD-0433) | Floor: the stop's spill is chosen by whoever stops; with SIMD-0433 it would receive the programdata's excess rent | Fixed: the spill is the config |
| 87a | Low | A replaced admin's queued loosenings still execute | Fixed: only the current admin's or recovery key's changes execute |
| 87b | Low | More than 10 vaults can never seal | Fixed: at most 10 before the seal |
| 87c | Low | Harbor's REGISTER is first-come | Stated, with the remedy (`07` §2) |
| 89 | Low | A payout to an account the protocol PDA owns | Fixed; an account another Vault PDA owns is stated |
| AUD-2 | Medium | A lost guardian key plus a rogue guardian lock a 2-of-3 set's governance; in an n-of-n set one rogue guardian alone does (`09`, finding 96) | Decided (§4.4): a new set needs two keys beyond its threshold (`09`, finding 107; on devnet since 23 Nov, PR #155); n-of-n refused since finding 96 (on devnet since 15 Oct, PR #85) |
| E1–E3 | High (design) | The backed lane has no brake; loan consent is any signature in the transaction; liquidations queue in a crash | To decide (§4) |
| E4–E8 | Medium–Low | Patient drain and the bot's allowlist; queue griefing; optional caps; instant lifeboat move after the window | Stated (`09`, finding 89); §4 |
| Others | Info | Freezes do not stop `execute_change` or `execute_exit` (vetoes do); role overlaps the destination may have; re-proposals clear vetoes; delegate deposits; the second Pyth receiver; SIMD-0500 and release to none | Stated in `09` 87–89 |

The prior fixes in each scope were re-checked and hold: findings 56, 63, 65, 66, 67, 68, 72, 74, 75, 78 and 85. Two did not hold: 79 and 85 covered `execute_exit` but not `release` and `settle` (finding 89), and 86 was incomplete (finding 88a).

## 3. External assumptions, checked against current reality

| Assumption | Current reality | Status |
|---|---|---|
| Loader-v3: CPI only for Upgrade, SetAuthority(Checked), Close; one upgrade per slot; `ExtendProgram` needs no authority | Agave `program-runtime/src/cpi.rs` and `bpf_loader`; SIMD-0431 active on mainnet (slot 432,864,000) | OK; finding 77 stands |
| `Upgrade` keeps the programdata size | SIMD-0433 (`loader_v3_set_program_data_to_elf_length`) is in Agave master and absent on every cluster as of 9 Oct; it shrinks programdata on every upgrade | At risk: a pre-extension must be redone after each install; 88f fixed the spill |
| SIMD-0500 | Expected with Agave 4.4 (November 2026); refuses pre-v3 deploys and `SetAuthority` to none for them | Disclosed (`06` §5, `09` 88) |
| Runtime-enforced frozen buffers | SIMD discussion #588 would let programs CPI `Write`; then only Floor's own code keeps buffers frozen (it never writes) | Watch |
| PriceUpdateV2 layout, Full verification only, receiver `rec5EKMG…` | Pyth's sources and published address list | OK |
| Receiver `rec2HHDD…` | Not on Pyth's published list; same upgrade authority as `rec5EKMG…` on-chain | Watch (finding 89) |
| Token-2022 extensions 0–28; only metadata and group extensions can be added after creation; PermissionedBurn is a co-signer | The token-2022 interface source and Solana's documentation | OK |

## 4. Decisions for the team (before a lending integration)

1. **A brake on the backed lane (E1). Done (finding 90):** a guardian's freeze now stops new loans; own deposits still leave. What remains: a loan against allowlisted collateral is bounded by haircuts and Pyth until the first freeze. Options: a rate limit on new backed liabilities per mint, using the same dual bucket; a guardian freeze of new backed liabilities (own-deposit returns stay free, so G2 is unchanged); bot alerts on backed-borrow spikes. Recommended: the second, plus the alerts.
2. **Loan consent (E2).** Today any signature of the owner in the transaction consents. A compromised protocol program gets that signature in any ordinary transaction. Options: Floor required alongside the Vault (cheap; it does not cover a bug in honest code); an explicit consent the program cannot forge, such as an Ed25519-signed intent with amount and nonce, or a top-level Vault instruction checked by introspection. Recommended: require Floor now, and design the explicit consent before a lending integration.
3. **Liquidations in a crash (E3).** The unbacked part of a liquidation queues behind the limiter (6h by default), and liquidators paid late stop liquidating. Options: a liquidation lane valued at spot, or its own bucket; and a replay of real Pyth history at program level as a launch gate.
4. **Guardian liveness (AUD-2). Decided 16 Oct: `count ≥ threshold + 2`, on-chain (finding 107).** With 2 of 3 guardians, one lost key plus one rogue guardian lock governance for good. A set stays live while its honest live guardians reach the threshold: they eject every rogue in turn, and dead guardians cannot veto the owner's new set. So the spare keys beyond the threshold are the number of faults a set survives, short of a rogue quorum (two rogues in a 2-of-n set are one). Both programs now refuse a new set (registration, and every SetGuardians when proposed and when executed) with fewer than two; ejection is unchanged. Rejected: refusing an ejection that leaves `count ≤ threshold + 1` (a 2-of-3 could then never eject even one rogue); lowering the threshold on ejection (it lowers the bar for a rogue quorum); ignoring a single veto of a set that only replaces dead or ejected guardians, or letting the owner with the recovery key override one (on-chain, an honest owner with one honest guardian looks the same as a stolen owner key with one rogue guardian, so either rule hands the latter the set); a freeze or veto budget per guardian (a stolen owner key spends it with proposals). What it costs: at least 4 independent keys (3-of-4 and 7-of-8 are refused). Three faults including a rogue still lock a 2-of-4 or a 3-of-5. Each ejection uses up a spare key until the owner's new set executes (72h, vetoable). Sets registered before the rule keep their exposure until their owner replaces them; the programs do not re-check a stored set. A Vault that abdicated SetGuardians can never refill its set (`07` §2). Not addressed: a rogue quorum, and a stolen owner key while every guardian is dead. A rogue's veto also blocks the recovery key's rotation of a stolen owner key (`06` §6, `15` A4), until the honest guardians eject it. A future option, not planned: a veto that lapses after a bounded time (Lido's dual governance).
5. **Caps (E6) and the bot's allowlist (E4).** Caps should be required at the seal, or `attest` and the status page should show "uncapped". **Done for the display:** the status page shows UNCAPPED, the guardian alerts once for each uncapped vault it watches, and `vault-check` requires devnet's caps; requiring them at the seal is still to decide. The bot's allowlist should be a budget per owner, not an exemption.
6. **Queue share (E5).** A limit per owner on reserved queue capacity, so one owner's tickets cannot fill the queue.

## 5. Launch recommendation

The reviewers' verdict matches `README`'s caution. The unbacked-lane mathematics is well verified, and the custody, pricing and Floor code held up against every class checked. The economic perimeter around it (§4) is not finished. A guarded mainnet launch is reasonable with all of these:
- an independent audit;
- Floor alongside every Vault;
- caps set;
- independent guardians, 3-of-5 or more (the programs require at least two keys beyond the threshold), with the operations checklist (`07` §6);
- the pre-seal checklist (`07` §2);
- staged TVL caps;
- integrators that do not lend first (treasuries, vaults with non-transferable shares).

Lending integrators wait for §4.1 to §4.3.

## 6. For the independent audit: on-chain changes since this engagement

The engagement reviewed `9aae0c4`. Every on-chain change since then is new code no reviewer has seen, and belongs in the independent audit's scope. Each fix's tests and evidence are in its `09` §4 row. The last row is meant to change no rule; its evidence is in PRs #82 and #84.

| Finding | Program | What changed | Where |
|---|---|---|---|
| 87–89 | Vault, Floor, core | The fixes from this engagement (§2), made after the reviewed commit | `09` §4 |
| 90 | Vault | A freeze caps what is backed at the owner's own balance: new loans wait behind it | `custody.rs` `release` |
| 91 | Vault | A lifeboat exit records its proposer in the vault's reserved tail, and executes only while that key is still the admin (`ChangeStale`) | `lifeboat.rs` `propose_exit` / `execute_exit`, `state.rs` `Vault`, `genesis.rs` `create_vault` |
| 92 | Vault | Abdications bind genesis: `upsert_asset` is refused once `UpsertAsset` is abdicated, and `create_vault` must keep a new vault's lane closed once `SetLimits` is | `genesis.rs` |
| 93 | Floor | A release closes any further frozen buffer it is passed, rent to the owner | `proposals.rs` `execute_release` |
| 95 | Floor | A release to none needs the owner's signature | `proposals.rs` `execute_release` |
| 96, 107 | Floor, Vault | A new guardian set needs a threshold of at least 2 and two keys beyond it, at most 8 keys: 96 refused n-of-n sets, 107 raised the margin from 1 to 2. Both programs check every new set, at registration and when a SetGuardians is proposed and again when it executes; a stored set is never checked again, and an ejection may still shrink a set below the margin. 107 has been on devnet since 23 Nov | core `governance.rs` `guardian_set_ok`, `GuardianSet::parse`, through each program's `parse_guardian_set` (Floor `guardians.rs`, Vault `lib.rs`); called from Floor `register.rs`, `proposals.rs` and Vault `genesis.rs`, `governance.rs` |
| 97 | Vault | The lifeboat refuses a mint that charges or can charge a transfer fee (`FeeBearingMint`); the return is unchanged | `token.rs` `may_charge_transfer_fee`, `transfer_fee_possible`; `lifeboat.rs` `move_in`; `error.rs` |
| 98 | Vault | The caller PDA's signature is never a borrower's consent: a release to a recipient it owns is backed only up to the ledger's own balance of the mint | `custody.rs` `release` |
| 99 | Floor | While the program is live, a release takes a frozen buffer byte-identical to the live code in place of the pinned snapshot | `proposals.rs` `execute_release` |
| 101 | Vault | A backlog reset clamps at the latest time seen, `max(now, ref_updated_s)` | `brakes.rs` `reset_backlog` |
| 103 | Floor, Vault | Both programs use one guardian-set module in the core (PR #83), and guardian liveness counts a gap that overflows as not alive | core `governance.rs` `GuardianSet`, `guardian_alive`, `alive_mask`, `guardian_index`, `signer_bits`; Floor `guardians.rs` `parse_guardian_set`, `guardian_signers`, `replace_recovery`, `register.rs`, `proposals.rs`, `state.rs`; Vault `state.rs`, `lib.rs`, `genesis.rs`, `governance.rs` |
| 115, 116 | Floor (core) | A snapshot's length rule follows the loader's parser. Below sBPF v3 every section counts, NOBITS included (115); from v3 only the file header, the program header table and the one or two segments the strict parser reads count, so section headers and later program headers can no longer leave live code with no extent (116). On devnet since 23 Nov | core `floor.rs` `elf_extent`, through Floor `loader.rs` `snapshot_identical` (called from `stop.rs` `pin_snapshot`, `abort`, `close_buffer` and `proposals.rs` `execute_release`) |
| — | Floor, Vault | PR #82 moved each program's entrypoint behind the `no-entrypoint` feature; PR #84 split Floor into modules and its `execute` into `execute_code`, `execute_release` and `execute_config`, which refuses a kind it does not handle (`WrongProposalKind`) | Floor `guardians.rs`, `loader.rs`, `proposals.rs`, `register.rs`, `stop.rs`; both `lib.rs` and `Cargo.toml` |

Questions worth the auditors' time: whether any other state that a role holder sets up outlives that holder's replacement, as the exit did before 91; whether any other genesis path ignores an abdication, as `upsert_asset` and `create_vault` did before 92; whether the accounts a release accepts after the fixed ones can do anything but close a buffer Floor holds or, since 99, stand in for the pin; whether any other signature the Vault sees can pass as a borrower's consent, as the caller PDA's did before 98; whether any path but registration and SetGuardians can install or keep a guardian set that fails 107's check, as a stored set and an ejection can; and whether `elf_extent` below v3 matches what the lenient loader reads, beyond the class 116 states (live code with a segment that is not PT_LOAD past its end has no extent; the parser reads a PT_DYNAMIC header only when it fits, and the dynamic section when not), and why 6 of SPL Memo's 244 mutants the loader takes whole have no extent and 1 is taken one byte short (116, not analysed).

## 7. Sources

- Solana and loader: github.com/anza-xyz/agave (`programs/bpf_loader`, `program-runtime/src/cpi.rs`, `feature-set`), the v4.3.0 release notes, solana.com/upgrades/sbpfv3-programs, SIMD discussion #588.
- Pyth: docs.pyth.network (contract addresses, best practices, EMA aggregation), pyth-crosschain `price_update.rs`.
- Token-2022: github.com/solana-program/token-2022 (`interface/src/extension/mod.rs`), the Solana token extension documentation (permissioned burn).
- Vulnerability classes: coral-xyz/sealevel-attacks, Neodyme "Solana smart contracts: common pitfalls", Sec3 X-ray, Helius program security guide, trailofbits/solana-lints, anza-xyz/pinocchio.
- Incidents: Halborn, Hypernative, BleepingComputer and QuillAudits on Drift (April 2026); Halborn, Blockworks and The Block on Loopscale (April 2025); CertiK and Ackee on Mango; Ackee on Crema and Solend; Dedaub on Cetus; Decrypt and Fortune on the Solend whale (June 2022); The Block on the 10 Oct 2025 crash.
- Governance: L2BEAT Stages and the Stage 1 Security Council requirements; Optimism's Stage 1 spec; the Beanstalk post-mortems.
