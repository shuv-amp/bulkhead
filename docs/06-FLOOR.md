# 06 — Floor (Tier 0): a floor under the upgrade key

Floor is a small program (`programs/floor`, Pinocchio, one dependency: `bulkhead-core`). It holds another program's loader-v3 **upgrade authority** and enforces rules the owner cannot lower:

1. **Change is slow.** New code waits at least 72 hours (a compile-time constant), in public, and any live guardian can veto it.
2. **Stopping is fast.** Any single live guardian, or the owner, stops the program in one instruction by swapping in a pre-staged abort binary. The binary logs why it fails and returns `Custom(0x464C4F52)` ("FLOR").
3. **Undoing a stop is cheap and can't smuggle in code.** A live guardian quorum restores the *snapshot*: a buffer verified on-chain, at the moment of the abort, to be byte-identical to the code that was running. New code (a fix) needs a quorum's approval of that exact buffer, or the full delay.
4. **The only fast path to new code goes through a visible stop.**
5. `Close` of the program (which destroys it forever) is never reachable. Floor closes only buffers it holds that nothing refers to, to give their rent back (`close_buffer`).

It is a separate program from the Vault so each has a small audit surface and its own blast radius.

Status: built, tests on the real agave loader (LiteSVM with the mainnet feature set), sBPF v3 (`e_flags = 3`). Deployed on devnet on 28 Sep 2026 (`HARLZqMwqocBnbhbSTWkd5i8EHmjHXLHr1T9su3SR31E`). Devnet runs the build of PR #85 (15 Oct; `SECURITY.md`); this tree adds findings 107, 115 and 116, not deployed yet. The full lifecycle has run there (§7). Unaudited.

## 1. Why it exists

- **Adoption:** one transaction, zero code changes. A protocol adopts Floor before it adopts the Vault.
- **Measured need:**
  - of 54 multisigs governing solgov-tracked protocols, 37 have no timelock and none reaches 72h;
  - 8 of 183 programs are upgradeable by one plain key (`01 §4`).
- **The stop button exists, but nobody wired it in safely.** Dean Little's `sbpf-asm-abort` (136 bytes) showed a program can be stopped by upgrading it to a two-instruction binary. Floor turns that pattern into a control system (§2). The pattern is credited to Dean; his repository has no license, so Floor ships its own binaries, assembled in `bulkhead-core` from source (§5).

What Floor does **not** do: bound a Drift-style drain. Drift was drained with admin instructions inside the existing code, not by an upgrade. Only the Vault's in-path limits bound that. The pitch never blurs this line.

## 2. Floor versus a bare abort binary

| | Bare abort (upgrade to an abort binary) | Floor |
|---|---|---|
| Who can stop | Whoever holds the upgrade key, the same key that can deploy *anything* | Any single live guardian, or the owner; guardians can't deploy code |
| Stop under a timelocked multisig | Waits for the timelock, like any upgrade | Instant: the delay applies to change, not to stopping |
| At the moment of the emergency | Write a buffer, then upgrade, under stress | One 11-account instruction with a pre-staged, verified buffer; a bot can send it |
| Undoing the stop | Re-upload the whole binary (hundreds of transactions), by the same key | One instruction: a quorum restores a snapshot verified byte-identical to the stopped code |
| Installing a fix after a stop | Same key, no checks | Quorum approval of that exact frozen buffer, or the full 72h+ delay with veto |
| What users and integrators see | `Custom(1)`, the same as an ordinary app error | A log line ("stopped by its Bulkhead Floor guardians…") and `Custom(0x464C4F52)` |
| Destroying the program (`Close`) | Available to the key | Unreachable |
| A malicious stopper | Is the key holder | A live quorum ejects the guardian instantly; restore in the same transaction |
| SIMD-0500 | Not considered | The protected binary's sBPF version is recorded at every upgrade and restore, and shown |
| Whether the stop can land | Unchecked | Staging refuses an abort buffer that wouldn't fit the program's data account |

## 3. Loader facts Floor is built on

Each was checked in agave's source (master `f771659`, 26 Sep 2026) or on-chain; `13-SOURCES` lists the paths.

1. **A program may CPI loader-v3 only for `Upgrade`, `SetAuthority`, `SetAuthorityChecked` and `Close`** (`program-runtime/src/cpi.rs`, `check_authorized_program`).
   - So Floor can never *write* a buffer. Anyone writes one and hands its authority to Floor's PDA; Floor then *verifies* the bytes.
   - Once Floor is a buffer's authority, nobody can write to it again (`Write` needs the authority's signature, and Floor can't CPI `Write`). Its bytes are frozen.
2. **`Upgrade` copies the buffer to the front of programdata and zero-fills the rest** (`programs/bpf_loader/src/lib.rs`). So "restores the exact bytes" means: the buffer equals the programdata prefix, and everything after it is zero. That is `bulkhead_core::floor::snapshot_matches`, proved against a model of `Upgrade` by Kani (`09 §5`).
3. **A program is upgraded at most once per slot**, and new code is visible from the next slot.
4. **Loader-v4 was abandoned.** Its feature id is `LoaderV4WasAbandoned11111111111111111111111`. Swapping in an abort binary through loader-v3 is the only way to stop a program.
5. **SIMD-0500** (`disable_sbpf_v0_v1_v2_deployment`, feature `B8JJXCy5amZyWG9r7EnUYLwzXSXTxG7GZ1qZ1qggo83g`) makes `Upgrade` accept only sBPF v3.
   - v3 means `e_flags == 3`. agave's `max_sbpf_version` is V3; `e_flags = 4` decodes to an unenabled V4.
   - Active on devnet since slot 528,768,000 (2 Dec 2026); not active on mainnet as of that day (`01 §5`). `tools/floor_check.py` reports it for the cluster it queries. sBPF v3 deployment is active on both (mainnet since slot 428,976,000).

## 4. State

`FloorConfig`, PDA `["floor", program]`, 916 bytes, a fixed little-endian layout (`programs/floor/src/state.rs`):

| Field | Meaning |
|---|---|
| `program`, `programdata` | The protected program and its loader-v3 data account |
| `owner` | Proposes upgrades, restores and configuration changes (e.g. a Squads vault) |
| `guardians[≤8]`, `last_heartbeat[≤8]`, `threshold` (≥ 2, at most the guardian count − 2, finding 107), `heartbeat_interval_s` (1–30 days) | Only guardians that heart-beat within the interval can act (Lido pattern) |
| `upgrade_delay_s` | ≥ 72h (constant floor), ≤ 30 days (same cap as the Vault's loosen delay); **7 days recommended** (L2BEAT Stage-1 exit window) |
| `status` | Live or Aborted |
| `elf_is_v3` | Whether the protected code is deployable after SIMD-0500 (set at registration, upgrade and restore; a stop leaves it describing the stopped code, which a restore puts back) |
| `abort_buffer` | The staged canonical abort binary (frozen buffer) |
| `snapshot_buffer`, `snapshot_valid` | A frozen buffer pinned as a copy of the live code; "valid" is decided at the moment of an abort, which must name the pinned buffer or another frozen buffer byte-identical to the live code (otherwise whoever stops could leave it out and deny the quorum its restore; `09`, finding 53) |
| `pending_*` | At most one proposal: kind, target, payload, ETA, expiry, veto flag, approval bitmap, id |

The upgrade authority is a second PDA, `["authority", program]`, with no data: it only signs. Buffers pinned by Floor have that PDA as authority.

## 5. The abort binaries

Assembled at compile time in `bulkhead-core/src/floor.rs` by a small encoder (the file shows the assembly). Built independently in Python; both builders produce identical bytes (golden `FA`).

```
rodata (vaddr 0):  "Program stopped by its Bulkhead Floor guardians. The stop moves no funds. Restart needs a guardian quorum."
text (vaddr 2^32): mov64 r1, 0 ; mov64 r2, len ; syscall sol_log_ ; mov64 r0, 0x464C4F52 ; exit
```

- **`ABORT_ELF`** (328 bytes) logs the line and fails with `Custom(0x464C4F52)`. The syscall id is `murmur3_32("sol_log_") = 0x207559bd`; the murmur3 implementation is checked against published vectors.
- **`ABORT_ELF_MINIMAL`** (136 bytes, no syscall) only fails with the code. It exists for very small programs and as a fallback if logging ever changed.
- Both satisfy the sBPF v3 strict ELF rules (SIMD-0189), restated in `crates/bulkhead-core/tests/floor.rs`. Both deploy through a real loader `Upgrade` in the program tests.
- The error code is outside every range programs use for their own errors.

## 6. Instructions

Account lists and data layouts are documented above each handler in `programs/floor/src/`: `register.rs`, `stop.rs` (stage, pin, abort, restore, close a buffer), `proposals.rs` (propose, veto, approve, execute, cancel) and `guardians.rs` (heartbeat, eject, replace the recovery key); the instruction and event ids are in `lib.rs`.

| # | Instruction | Signer | Effect |
|---|---|---|---|
| 0 | `register(owner, guardians, threshold, interval, delay, recovery?)` | the **current** upgrade authority | Refuses a recovery key that is also a guardian or the owner. Creates the config and moves the authority to Floor's PDA **in the same instruction** (CPI `SetAuthority`). There is no window in which Floor holds a key but someone else chose the guardians. Survives a pre-funded config address. |
| 1 | `stage_abort` | anyone; a live guardian quorum to replace a staged one (finding 88) | Accepts a frozen buffer holding exactly a canonical abort binary that fits the programdata account. Replacing it lets the quorum swap in the minimal fallback if a runtime change ever made the staged binary undeployable; one key alone cannot, so it cannot pull the buffer from under a stop in flight |
| 2 | `pin_snapshot` | anyone | Accepts a frozen buffer byte-identical to the live code (`sol_memcmp_`), and at least as long as the live ELF declares (`elf_extent`: its headers, segments and sections; for sBPF v3 only what its loader reads, the program header table and one or two segments, finding 116). A copy cut before its trailing zeros matched but could not be redeployed, and pinned by anyone it took the quorum's restore away (finding 88) |
| 3 | `abort` | a live guardian; the owner only while fewer than a quorum of guardians are live | The spill is the config itself (`WrongAccount` otherwise): with SIMD-0433 an upgrade refunds programdata beyond the binary to the spill, which would reward whoever stops (finding 88). Re-checks the snapshot against the live bytes, then CPIs `Upgrade(abort buffer)`. Account 10 is the pinned buffer, or any other frozen buffer byte-identical to the live code, which then becomes the pin. An honest stop naming the pin it read cannot fail because of the snapshot, even after a re-pin. A stop that omits account 10 while a snapshot is pinned, or names the abort buffer or a buffer not byte-identical to the live code (other than the current pin), is refused (`SnapshotMismatch`). Cancels a pending owner proposal; a recovery-key proposal survives the stop. Loader-v3 refuses an `Upgrade` in a slot where the program was extended, and anyone may extend it: an attacker can hold a stop off, slot by slot, until the program reaches 10 MiB (~7 minutes and ~53 SOL for 200 KB; `09`, finding 77). Pre-extending the protected program to the maximum removes that. |
| 4 | `propose(kind, target, payload)` | owner; the recovery key for SetOwner/SetRecovery only | Upgrade (while live), Restore (while aborted), ReleaseAuthority, SetGuardians, SetOwner, SetDelay, SetRecovery. The recovery key is never a guardian: SetGuardians and SetRecovery refuse a set where one key holds both roles. Raising the delay is instant, even while a recovery proposal holds the slot (which stays); everything else waits the delay and expires 7 days after it becomes executable. A recovery proposal takes the place of a pending owner proposal and is not cleared by a stop; once vetoed or expired it no longer holds the slot. |
| 5 | `veto` | any live guardian | Blocks the pending proposal. Data may be empty, or the proposal id (u64). A named id that is not the one pending is refused, so a retried veto cannot hit a proposal that replaced it. |
| 6 | `approve` | live guardians | Approves the pending Restore (its exact buffer) |
| 7 | `execute` | anyone (a release to a key: that key signs too; a release to none: the owner signs, `09` finding 95) | Runs the pending proposal once allowed. A Restore runs at once with a quorum's approval. A ReleaseAuthority to a key uses `SetAuthorityChecked`, so the new authority must sign: a mistyped key nobody holds fails here, while the config and the stop still exist (`09`, finding 80). A release also closes the staged abort buffer and the pin, returning their rent to the owner, and any other buffer Floor holds that the caller passes after them (a spare identical to the live code, which `close_buffer` refuses while the program is live; anything else passed is skipped, so a buffer frozen at the last moment cannot block the release; `09`, finding 93). While the program is live, a passed frozen copy of the live code stands in for the pin, so a stranger's re-pin just before the release cannot make it fail; the stranger's copy keeps its own rent (`09`, finding 99). |
| 8 | `restore_snapshot` | a live guardian quorum | Reinstalls the verified snapshot |
| 9 | `heartbeat` | a live guardian | Keeps it alive; a dead guardian can't revive itself |
| 10 | `eject(target)` | a live quorum of the *other* guardians | Removes a guardian at once; never below the threshold |
| 11 | `cancel` | whoever proposed it (owner or recovery key) | Withdraws the pending proposal |
| 12 | `replace_recovery(key)` | the owner + a live guardian quorum | Replaces the recovery key at once (all zero: none; never the owner or a guardian) and voids its pending proposal (`09`, finding 62). No key is both a guardian and the recovery key, at registration, in a guardian set, or through SetRecovery |
| 13 | `close_buffer` | the owner | Closes a buffer whose authority is Floor's PDA and returns its rent to the owner: a replaced or cleared pin, or a proposal's buffer after a cancel or a stop. Never the staged abort buffer, the pin or the pending proposal's buffer (`BufferInUse`), and only a loader-v3 buffer, never the program (`09`, finding 78). While the program is live, never a buffer byte-identical to the live code either: a stop accepts any such buffer as the snapshot, so a replaced pin is a spare a stop in flight may name (`09`, finding 85). |

## 7. Measured

Real agave loader, LiteSVM with the mainnet feature set (`programs/tests/tests/floor.rs`), measured 14 Oct 2026 on a macOS (arm64) build of this tree:

| Operation | Compute units |
|---|---|
| Stop a ~200 KB program, including byte-for-byte snapshot verification | 10,461 |
| Restore the ~200 KB snapshot (guardian quorum) | 8,225 |

A snapshot buffer costs rent for a copy of the program (about 5,080 lamports per byte at current rent, the same on mainnet and devnet on 28 Sep 2026; about 1.04 SOL for 200 KB). The rent is returned when a restore consumes the buffer. A pin that is replaced or cleared by an upgrade, and a proposal's buffer after a cancel or a stop, return theirs through `close_buffer` (the owner), and a release closes the abort buffer and the pin. That is the price of a one-instruction, trustless undo.

**Re-arm with no gap.** `abort` consumes the staged abort buffer, and nothing stops a stage while the program is stopped: `stage_abort` checks no status and needs no quorum while none is staged. So stage the next abort buffer *before* the restore, or in the same transaction, and the program is never live without a stop button; pin a new snapshot after it. Stage the binary the stop used: with SIMD-0433 a stop shrinks programdata to the abort binary, so a larger one is refused until the restore (`AbortDoesNotFit`). Freeze each buffer and stage or pin it in one transaction (`FloorClient.freezeAndStage`, `freezeAndPin`): frozen one transaction and staged the next, the buffer is Floor's but not yet staged, and the owner can `close_buffer` it in between and keep the rent. A stolen owner key could repeat that to hold off re-arming (`17 §3` item 6; `09`, finding 153). The deploy rehearsal re-arms this way. Doing it inside `restore_snapshot` was rejected: restore is the path that must not fail, and a second buffer would make it depend on one (`09`, finding 153).

**On a real program** (`scripts/floor-demo.sh <program-id>`, 27 Sep 2026): the script runs a mainnet program's actual bytes on a local validator, with mainnet's feature set and a local team key as the upgrade authority. Run on SPL Stake Pool (`SPoo1Ku8…`, 1,080,464 bytes of sBPF v0 code), it went like this:
1. `register` moved the upgrade key to Floor in one transaction, and the code was unchanged.
2. The abort buffer and a snapshot were staged and pinned.
3. **One** guardian stopped the program (confirmed in ~1.5 s). The same call then failed with `Custom(0x464C4F52)` and Floor's log line.
4. **Two** guardians restored it. The code's sha256 was identical to before, and so was the program's behaviour.

The run took 17 s, with zero code changes. The program is v0, so once SIMD-0500 is active, this restore would need a v3 build (§8).

**On devnet** (`scripts/floor-devnet.sh`, 28 Sep 2026), against the deployed Floor with real transactions, on a target program (a copy of Harbor's binary under its own id):
1. `register`, then the stop staged and a snapshot pinned.
2. The owner proposed an upgrade. It could not execute before 72h, one guardian vetoed it, and the owner withdrew it.
3. **One** guardian stopped the program (confirmed in 4.9 s); every call then failed with `FLOR`.
4. **Two** guardians restored it: byte-identical code, identical behaviour. Then it was re-armed with a new abort and a new snapshot.

Between the steps, 17 forbidden actions were simulated, and each failed with its exact error. The signatures are in `08`, under "Devnet signatures".

## 8. SIMD-0500: the one-way door

Where SIMD-0500 is active (devnet since 2 Dec 2026, `01 §5`), `Upgrade` accepts only sBPF v3. So:
- **The abort binaries must be v3.** They are, and CI checks them.
- **A pre-v3 program can still be stopped, but can't come back** until it ships a v3 build. Its snapshot is pre-v3 too.
- Floor records `elf_is_v3` at registration, upgrade and restore (a stop leaves it unchanged: it still describes the stopped code, the one a restore brings back), and the status page flags a pre-v3 program ("build and test a v3 binary"). A stop of such a program after SIMD-0500 can only be undone with a v3 build.
- About 17,279 upgradeable programs were pre-v3 when SIMD-0500 was written. The same check runs, free, on any program: `python3 tools/floor_check.py <program-id>`, which also reports who holds the upgrade key (a single plain key, or a program-controlled address).

## 9. Threats specific to Floor

| Threat | Answer |
|---|---|
| Stolen owner key proposes a malicious binary | Waits ≥ 72h in public; any live guardian vetoes |
| Stolen owner key proposes releasing the upgrade authority, a new owner, new guardians or a shorter delay | Each waits the delay in public and any live guardian vetoes it; the Cloud guardian vetoes every proposal not pre-approved |
| Stolen owner key stops the program | Denial of service only; a quorum restores the snapshot in one instruction |
| Malicious guardian stops the program, or vetoes everything | A live quorum of the other guardians ejects it and restores, in one transaction ; an ejection also withdraws a pending guardian set, so an older proposal cannot bring it back |
| A guardian quorum is malicious | Out of scope: it holds Security Council power (fast restore). The status page checks the set against the on-chain parts of L2BEAT's bar (≥ 8 members, ≥ 75% threshold); the third part (≥ 50% outside the team) must be published by the team (§10). |
| Bug in Floor | Every protected program at once. Mitigations: small instruction set, no arbitrary CPI, one dependency, verified core, devnet only until audited. |
| Pre-signed (durable-nonce) proposals | Proposals expire 7 days after becoming executable, and are public for ≥ 72h |
| The stop lands one slot late | New code is visible from the next slot, and a program can be upgraded once per slot. Guardians send stops with a priority fee, to several RPCs. One runtime-level interaction is under responsible disclosure; see `SECURITY.md`. |
| Snapshot made stale by an upgrade | Decided at the moment of the abort against the live bytes; a stale snapshot only removes the fast undo, never blocks the stop |
| Abort buffer too large for the program | Refused at staging (`AbortDoesNotFit`); the 136-byte minimal binary fits almost any program |

## 10. Exit window and the guardian bar (L2BEAT lens)

- **Exit window.** With the Vault, own-deposit withdrawals are never throttled or frozen by Bulkhead, so a protocol's exit window equals Floor's upgrade delay. The status page labels ≥ 7 days a "Stage-1-grade exit window", matching L2BEAT's Stage 1 rule ("at least a 7 days exit window").
- **Guardian bar.** The fast-restore path lets a guardian quorum act without the delay, which is Security-Council power. Floor requires a threshold of at least 2 live guardians. The status page (`cloud/status`) checks the two parts of L2BEAT's bar visible on-chain: ≥ 8 members and a ≥ 75% threshold. The third part, ≥ 50% of members outside the team, must be published by the team.
