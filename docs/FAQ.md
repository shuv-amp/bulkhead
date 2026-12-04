# FAQ

Short answers to the questions judges, integrators and depositors ask. Each links to the full treatment.

## The idea

**Isn't this just a rate limiter?**
Drift had a rate limiter, and its compromised admin raised it. Bulkhead's limits live outside the protocol's reach:
- tightening is instant;
- loosening waits at least 72 hours, a constant in the program, in public, and any guardian can veto it;
- the limiter tells apart an owner taking back their own deposit, which is never limited, from money nobody's ledger supports, which is limited.

See `03 §2–§5`.

**Why would a protocol limit itself? Who pays?**
The people who want the admin constrained are the ones whose money sits under it: depositors, curators, allocators, insurers. Bulkhead gives them a worst case enforced on-chain (`attest`: "at most $X now, $Y in the next hour, $Z in a day, on top of $Q already queued in public"). Protocols pay for Bulkhead Cloud: a hosted guardian, calibration on their own flows, and the attestation feed. The core stays free and open source. See `11`.

**What exactly does "2% per hour and 5% per day" mean?**
Each rate refills a bucket of the same size. So of the unbacked payouts asked for in any window of length `T`, at most `min(2% × (1 + T/1h), 5% × (1 + T/24h))` of the vault is paid within that window (of the least of its live balance, its 24-hour average and its lowest balance of the last 30 to 60 minutes, `03 §3`):
- of an hour's requests, up to 4% within that hour;
- of a day's, up to 10% within that day;
- half a vault takes 9 days with nobody responding.

This counts payouts when they are asked for, not when they land. Above the limits a payout waits at least 6 hours in a public queue any guardian can cancel, and queued payouts can land together: a single request of up to 40% of the vault is paid in one transfer, and due tickets asked for over many days can be settled at once (`09`, finding 102).

This is guarantee G1, proved in `03 §2.5` and checked by Kani and the exhaustive tests (`09 §5`).

**What happens in a bank run?**
Nothing special. Every depositor who owes nothing gets their own deposit back instantly, without prices, even while the protocol is frozen. Scenario S4 withdraws 100% of a 9.8M USDC vault this way, one depositor a minute, with zero tickets (`08`). Whether the tokens are in the vault is the pool's liquidity: lending moves deposits out, and Bulkhead doesn't change that (`03 §4.6`).

**What happens to an honest large withdrawal that isn't backed?**
It becomes a public ticket with an ETA, at least 6 hours out, and anyone can settle it once it's due. The protocol shows "arriving at ETA" in its own UI. Calibration against a protocol's real flows aims for zero honest requests queueing (`07 §4`).

**Would my users notice?**
Replay your own history and see: `tools/calibrate.py` fetches a token account's transactions and replays every payout through Bulkhead's rules, reporting what would have been backed, what would have queued and for how long, and the limits under which nothing would have (`07 §4`). Run on the whole history of one perpetuals venue's USDC custody account (573,585 transactions to 2 Dec 2026), the default limits would have queued 2 of 349,001 payout transactions, each for 6 hours, and the suggested limits none (`evidence/calibration_2026-12-02.md`). Profit counts as unbacked, so a venue that pays out much profit at once sees more queue; and a replay is not an integration: no freezes, no prices.

**Does this work for a perp venue or a prediction market?**
Yes, if positions live in accounts, not in tokens. Quay, a small margin venue in this repository, shows it on the real runtime:
- a trader's own deposit leaves at once, frozen or not, because the trader signed it in;
- profit, winnings and payouts from the treasury are unbacked, so they go through the limiter;
- a stolen oracle, admin or resolver key gets the burst, 20,000 of a 1,000,000 pool in the tests, and the rest waits in public for a guardian to cancel.

The Vault's ledger is of deposits, not of the venue's books: the venue's own rules still decide who has won or lost, and a payout path that skips them can return a loser's deposit. Profit withdrawals share one unbacked budget, so wash-traded profit can delay honest ones, never anyone's own deposit. Quay has no order book, funding or fees. It has run on devnet since 3 Dec 2026, beside a plain-custody twin (`19 §12`). See `19`.

## Guardians

**Who are the guardians?**
Four to eight keys the protocol names at registration, at least two more than the quorum: for example its operations key, the Bulkhead Cloud bot and two security firms. Only guardians that heartbeat within their interval count. They can freeze, cancel or extend a ticket, veto a change, and (Floor) stop the program. No guardian instruction moves tokens or chooses a recipient (G5).

**What if a guardian key is stolen?**
The attacker gets denial of service, not money:
- **A Vault freeze** lasts at most 24 hours per call and can be repeated. It stops the unbacked lane, and with it new loans. Own-deposit returns continue; a new loan beyond the owner's own balance waits behind the freeze (`09`, finding 90; tested: S4 and `a_freeze_stops_new_loans_but_never_own_deposits`). The unbacked part of a liquidation, its bonus, waits until the freeze ends.
- **A Floor stop** halts the whole program, liquidations included, like any pause.
- **In both cases** a live quorum of the *other* guardians ejects the rogue guardian at once. Under Floor, the quorum restores the stopped code in the same transaction.

See `04` T7.

**Who is liable for a wrongful freeze by the hosted guardian?**
The Cloud service terms will define it; they aren't written yet. The worst a wrongful freeze can do is delay unbacked payouts, by at most 24 hours per freeze. It can never take funds.

## Floor and the abort pattern

**Why not just upgrade to Dean Little's abort binary?**
It is the fastest stop on Solana, and Floor builds on the pattern (credited in `DISCLOSURE.md`). But a bare abort:
- is pressed by whoever holds the upgrade key, the key that can also deploy anything;
- waits for the timelock under a timelocked multisig;
- fails with an ordinary error code (`Custom(1)`);
- is undone only by re-uploading the whole program.

Floor separates stopping from upgrading:
- any live guardian stops the program with a staged, verified binary that logs why;
- new code waits 72 hours in public;
- a quorum restores the stopped code, verified byte-identical, in one instruction.

See `06 §2`.

**Does Floor stop a Drift-style attack?**
No. Drift was drained through admin instructions in the existing code, not by an upgrade. Floor protects against malicious *new code*. Only Vault's in-path limits bound a drain like Drift's, and no stop button reaches inside a transaction.

**Does registering with Floor change my program?**
No. `register` moves the upgrade authority to Floor's PDA in one instruction, and the program's code is untouched. Your owner key then proposes upgrades, which wait the delay, and you can take the key back through `ReleaseAuthority` after the delay (`06 §6`).

**What about SIMD-0500?**
Once active, it lets loader-v3 deploy only sBPF v3 binaries. Floor's abort binaries are v3, and Floor records whether your live code is v3. A stopped pre-v3 program can only come back with a v3 build. `python3 tools/floor_check.py <program-id>` reports this for any program (`06 §8`).

## Safety of Bulkhead itself

**Can the admin open the backed lane by adding junk collateral or changing a price feed?**
No. Allowlisting a new asset, changing its feed or raising its collateral weight counts as a loosening, so it waits 72 hours and can be vetoed (`03 §5`). The backed lane values collateral at the lower of spot and EMA, minus a confidence margin. A missing, stale or wide price counts as zero (G7). The Drift pattern, 750M CVT of junk collateral, backs 0 USDC (golden E5).

**Is Bulkhead custodial? Can the team move funds?**
No. Tokens sit in accounts owned by the Vault program's PDA. No key can transfer them except through `release`, which the protocol's own program signs and the limits bound. The one emergency move is into a Bulkhead-held lifeboat, and leaving it waits 72 hours and goes only to a destination committed 72 hours earlier (G6). After audit, Bulkhead's own upgrade authorities are burned (G9).

**What if Bulkhead has a bug?**
It is the top risk, so every rule is stated independently more than once and checked:
- a Rust core against a Python reference, over 6.9M differential lines;
- property tests, 21 Kani harnesses, exhaustive tests and mutation testing;
- the programs against a model built from the core;
- every finding listed in `09 §4`.

It is still unaudited. The mainnet path is two audits, a bug bounty, a TVL-capped first partner, then immutability (`SECURITY.md`).

**Receipt tokens (LP shares) sold on a secondary market?**
A buyer who didn't deposit has no backing, so their redemption uses the rate-limited lane. It is a known limitation (`SECURITY.md`).

**What does it cost in compute?**
Measured on the real runtime, through a protocol's CPI:

| Instruction | Compute units |
|---|---|
| `deposit` | ~10.6k |
| `release`, own deposit | ~13.8k |
| `release`, priced borrow | ~18.4k |
| Floor stop of a 200 KB program | ~10.3k |

Measured 8 Oct 2026 on a macOS build. See `05 §10` and `06 §7`.

**Is it live?**
On devnet, since 28 Sep 2026, with test tokens only (ids in the README). Floor, Vault and Harbor there are this tree's canonical builds (Floor and Vault upgraded in place on 23 Nov, to `main` at PR #155), checked byte for byte. Not on mainnet. The programs also pass their tests on the real Solana runtime (LiteSVM) and in an end-to-end run on a local validator. Nothing is audited; don't use it with real funds.
