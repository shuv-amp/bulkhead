<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/header-dark.png">
  <img alt="Bulkhead. A ship's hull in section: one compartment is flooded, the bulkhead next to it holds, the rest stay dry." src="docs/assets/header-light.png" width="100%">
</picture>

### The circuit breaker your Solana protocol's own admin can't turn off.

Bulkhead is a small Solana program that holds a protocol's token accounts on the protocol's behalf, and rate-limits every payout from inside the transaction. A stolen admin key, a buggy payout path or malicious new code can still order a drain. Bulkhead decides how fast it is paid.

**[The attack](#what-it-does-to-an-attack)** · **[How it works](#how-it-works)** · **[Verify it](#verify-it-yourself)** · **[Devnet](#live-on-devnet)** · **[FAQ](docs/FAQ.md)** · **[Docs](#documentation)**

[![CI](https://github.com/shuv-amp/bulkhead/actions/workflows/ci.yml/badge.svg)](https://github.com/shuv-amp/bulkhead/actions/workflows/ci.yml) [![devnet](https://img.shields.io/badge/devnet-live-57606A?style=flat-square)](#live-on-devnet) [![Kani](https://img.shields.io/badge/Kani_proofs-21%2F21-57606A?style=flat-square)](docs/09-VERIFICATION.md) [![tests](https://img.shields.io/badge/program_tests-196%2F196-57606A?style=flat-square)](docs/09-VERIFICATION.md) [![audit](https://img.shields.io/badge/audit-not_yet,_not_for_real_funds-E5481B?style=flat-square)](SECURITY.md) [![license](https://img.shields.io/badge/license-Apache--2.0-57606A?style=flat-square)](LICENSE)

<br>

On 1 April 2026, **Drift lost $285M in about twelve minutes.** Drift had withdrawal limits. The attacker, holding admin power, raised them. Drift had removed its own timelock five days earlier.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/drift-dark.png">
  <img alt="Chart. Drift, actual: $285M, 52% of TVL, in about twelve minutes. Modeled behind Bulkhead: $11.4M if a guardian freezes at 2 minutes, $22.0M if nobody acts for an hour, $55.0M for a day; half the vault only after 9 days of nobody acting." src="docs/assets/drift-light.png" width="100%">
</picture>

<sub>A model, not a replay (<code>reference/drift_model.py</code>): Chainalysis per-asset amounts and an <b>assumed</b> $550M TVL, with vaults proportional to what was drained. The 2-minute freeze is an assumption too: the guardian freezes in 5–20 s on a local validator, not yet measured on mainnet. Lines join modeled points.</sub>

> [!WARNING]
> **Not independently audited. Not for real funds.** Bulkhead runs on devnet. Until an audit, its upgrade key is a disclosed team key; after one, it is burned and nobody can change the program. Two internal reviews run the way audits are run, by AI agents, are in [16](docs/16-AUDIT-REPORT.md) and [17](docs/17-EXTERNAL-REVIEW.md). Neither is an audit; see [SECURITY.md](SECURITY.md).
>
> **Who it is for today:** new launches and relaunches that route custody through it (treasuries, vaults, protocols without lending). Lending integrators wait for the decisions in [16 §4](docs/16-AUDIT-REPORT.md#4-decisions-for-the-team-before-a-lending-integration).

<br>

## What it does to an attack

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/attack-dark.gif">
  <img alt="Trace of scenario S1. The admin key orders twelve payouts of 100,000 USDC. The first is paid. The guardian freezes the protocol 6.0 seconds after the first order, and every later payout is cancelled. Ordered 1,200,000; paid out 100,000; cancelled 1,100,000; still in the vault 9,900,000." src="docs/assets/attack-light.gif" width="100%">
</picture>

<sub>One run of <code>cloud/e2e/run.sh</code> on 17 Oct 2026, drawn from its own logs and played at 4× (the still: <a href="docs/assets/attack-light.png">light</a>, <a href="docs/assets/attack-dark.png">dark</a>). Every time and transaction signature is in <a href="docs/assets/src/s1-run.json"><code>s1-run.json</code></a>; timings depend on the machine. A payout's line ends when the attacker's client reports it, one RPC call after it lands, so the guardian sometimes cancels a ticket first.</sub>

**Measured end to end**, and reproducible with one command (`E2E=1 scripts/check-programs.sh`): a local validator, the programs, a 10M USDC vault, the Cloud guardian, and an attacker holding the demo protocol's admin key.

| | |
|---|---|
| **The attacker orders** | 12 payouts of 100,000 USDC, each 800 ms after the last one confirmed |
| **The attacker receives** | **100,000 USDC.** The burst is 2% of what is in the vault at each payout, so after the first 100,000 the second no longer fits. An attacker who sizes each payout exactly gets 199,000 (S8), never more than 2%. |
| **The guardian** | Freezes the protocol on its own, seconds after the second payout, then cancels all 11 queued payouts. With three guardians: 5.4–5.6 s after the first payout with a healthy RPC; 13–20 s with every RPC call delayed 1.5 s ([`09`, finding 82](docs/09-VERIFICATION.md#4-what-this-process-found-every-item-fixed-or-stated)) |
| **Afterwards** | 9,900,000 USDC still in the vault, 0 payouts pending, and the status page's figures equal the program's own `attest` |

With nobody responding at all, half a vault takes **9 days** to leave instead of 12 minutes.

## How it works

> **The protocol still decides who gets paid. Bulkhead decides how fast.**

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/arch-dark.png">
  <img alt="Diagram. Depositors and the protocol pay out through the Bulkhead Vault, which owns the token accounts. Own deposits are paid at once; payouts within 2% per hour and 5% per day are paid; above that they wait at least 6 hours in a public queue. Guardians can freeze and cancel the queue, veto any loosening, and stop or veto through Floor, which holds the protocol program's upgrade key." src="docs/assets/arch-light.png" width="100%">
</picture>

On Solana, the one control an admin or upgrade key can't get around is ownership of the token account. **Bulkhead becomes that owner.** Five rules follow:

1. **Your own money is never held.** Taking back your own deposit is never throttled, frozen or priced. No oracle, no limit, no freeze.
2. **Everything else is rate-limited.** Limits refill at **2% of the vault per hour** and **5% per day**. Of the payouts *asked for* in any hour, at most 4% are paid within that hour, and of a day's, at most 10% within that day. Anything above that waits at least 6 hours in a public queue any guardian can cancel, and is paid later, possibly in one go.
3. **Loosening takes 72 hours.** Tightening is instant. Loosening waits 72 h, a constant no admin can lower, and any guardian can veto it.
4. **Guardians stop, never steal.** Any guardian can freeze, veto or stop. None can move a single token.
5. **The upgrade key is fenced too.** Floor holds the program's upgrade key. New code waits 72 h in public; one guardian can stop the program; a quorum restores it byte for byte.

<details>
<summary><b>What "2% per hour" means exactly</b></summary>

<br>

- **The base.** The percentages apply to the least of the live balance, its 24-hour average and its lowest balance of the last 30 to 60 minutes. A deposit made just before an attack buys almost nothing, capital held for one transaction (a flash loan) buys nothing, and money that has left stops counting at once.
- **Two buckets.** Each rate refills a bucket of the same size, so of the payouts requested from any moment on, at most **4% are paid within the hour and 10% within the day**. Above that, payouts wait at least 6 hours in a public queue that guardians can freeze and cancel.
- **What the queue is not.** The limits count payouts when they are asked for, not when they land. Queued payouts can come due together, so this is no cap on what leaves in a given clock hour: at the defaults one request can be 40% of the vault (due 7 days later) and tickets asked for over several days can settle in the same moment. What every such payout gets is at least 6 hours in public, in which any guardian can cancel it (`docs/09`, finding 102).
- **Caps.** Set absolute caps in tokens too: they bound an attacker who parks their own capital in the vault first ([15](docs/15-ADVERSARIAL-REVIEW.md)).
- **The exception.** A loan against allowlisted, Pyth-priced collateral is bounded by haircuts and Pyth, not by the limiter; a guardian's freeze stops new ones ([threat model](docs/04-THREAT-MODEL.md), T5; [finding 90](docs/09-VERIFICATION.md#4-what-this-process-found-every-item-fixed-or-stated)).

</details>

### Two tiers, two threats

| | **Vault** · Tier 1 | **Floor** · Tier 0 |
|---|---|---|
| **Holds** | The protocol's token accounts | The program's upgrade key |
| **Stops** | Money leaving too fast, whatever the cause: a stolen admin key (the Drift class), a buggy payout path, malicious new code in the protocol, even a one-transaction drain | Malicious *new code*: new binaries wait 72 h in public, any guardian can stop the program at once, and a quorum restores the exact bytes that were stopped |
| **Does not stop** | Outflow within the limits when nobody responds: up to 10% of the vault asked for and paid within a day, plus queued payouts once they are due, which can land together (finding 102). Guardians and alerts cover that. | A drain through the existing code's own admin instructions, which is how Drift was drained. Only Vault bounds that. |
| **Adoption** | The protocol routes deposits and withdrawals through it: easiest for new launches and relaunches | One transaction, zero code changes, for any upgradeable program (shown on a real 1 MB mainnet program: `scripts/floor-demo.sh`) |

### Integrating

A protocol replaces two token transfers with two CPIs, signed by its own PDA `["bulkhead-caller"]`, which only its program can sign for. Everything else (limits, guardians, the queue) is configuration.

```rust
// deposit: the user signs as the source authority; the vault credits what arrived
invoke_signed(&deposit_ix, &accounts, &[Signer::from(&caller_seeds)])?;
// release: Bulkhead pays now, queues the rest as a public ticket, or refuses
invoke_signed(&release_ix, &accounts, &[Signer::from(&caller_seeds)])?;
let outcome = get_return_data(); // backed | instant | queued | ticket_id | eta_s
```

The checklist, the calibration method and the demo protocol that does exactly this (`programs/harbor`, 140 lines) are in [07](docs/07-INTEGRATION.md). `attest` returns the live worst case to any program that asks, so a router or curator can refuse to route into a venue whose bound is too wide. Replayed through the default limits, the whole history of one perpetuals venue's USDC custody account (573,585 transactions over 379.8 days) would have queued 2 of its 349,001 payout transactions, each for 6 hours (measured; profit counts as unbacked; [evidence](evidence/calibration_2026-12-02.md)).

**Who the guardians are.** When a protocol registers, it names 4–8 guardian keys: for example its operations key, the Bulkhead Cloud bot and two security firms. Only guardians that heartbeat count. Any one of them can freeze, veto or stop, and none can move money. A live quorum of the others ejects a rogue guardian instantly (a new set has at least two keys more than its threshold, so after any two lost or rogue keys the others still reach one, unless the rogues are a quorum themselves: two in a 2-of-n set), so a stolen guardian key means denial of service until then, never theft.

**Who pays.** The core is free and open source. Protocols pay for Bulkhead Cloud: a hosted guardian, limit calibration on their own flows, and an attestation feed. They pay because the capital under the admin asks for it. Depositors, curators and allocators want a worst case that is enforced, not promised, and the program publishes it (`attest`): "at most $X now, $Y in the next hour, $Z in a day, on top of $Q already queued in public" through the unbacked lane, with absolute caps set. It excludes oracle risk on backed loans. A patient attacker who paces payouts under the bot's thresholds is bounded by the on-chain limits, not by the bot ([15](docs/15-ADVERSARIAL-REVIEW.md) A2).

<details>
<summary><b>Why not just an abort binary?</b></summary>

<br>

Dean Little's `sbpf-asm-abort` showed that a program can be stopped by upgrading it to a tiny binary that always fails. Floor builds on that pattern (credited in [DISCLOSURE.md](DISCLOSURE.md)). A bare abort, though:

- is pressed by whoever holds the upgrade key, the same key that can deploy anything;
- waits for the timelock under a timelocked multisig;
- is undone only by re-uploading the program.

Floor separates stopping from upgrading. Any guardian stops, new code waits 72 h, and a quorum restores the stopped code, verified byte-identical. No stop button, bare or Floor's, reaches inside a transaction, and none bounds a drain through admin instructions. That is Vault's job. Details: [`06 §2`](docs/06-FLOOR.md#2-floor-versus-a-bare-abort-binary). More questions: [FAQ](docs/FAQ.md).

</details>

### On a margin venue

Quay (`programs/quay`) is a small margin venue, perpetuals and yes/no markets against a house pool, built as the second reference integration. The same binary runs with Bulkhead custody and with plain custody, a token account the venue owns, and both keep the venue's own withdrawal budget. One thief per key, 1,000,000 USDC in the pool, an honest trader with 50,000:

| Stolen key | Plain custody (budget: 2% of the pool an hour) | Bulkhead custody |
|---|---|---|
| **Oracle**: posts a false price, 300,000 of profit on the books | 20,000, its own 10,000 stake included, then as much again each hour; the honest trader's own deposit is refused by the same budget | Its 10,000 stake, then 20,000 (the burst); the other 280,000 waits in public and a guardian cancels it; the honest trader's 50,000 leaves at once, during the freeze |
| **Admin**: lifts the budget, pays itself | All 1,050,000, in one transaction | The lift works and changes nothing: the whole vault is refused, 20,000 is paid |
| **Resolver**: resolves its own bet, 190,000 of winnings | Not on LiteSVM; on a validator, the budget's worth | Its stake at once; the 190,000 waits in public |

A limit the venue sets is one its admin can lift, and it holds honest traders' own money as tightly as a thief's. The Vault's limit is neither. The figures are LiteSVM's (`programs/tests/tests/quay.rs`); the same keys also run on a local validator with the Cloud guardian (`cloud/e2e/quay.sh`, 127 checks). Not on devnet. What Quay is not, and why a venue's books are not the Vault's ledger, are in [19](docs/19-QUAY.md).

## Why the brake has to sit where the money moves

| | |
|---|---|
| **37 of 54** multisigs governing solgov-tracked Solana protocols have no timelock. The longest is **24 h**; **16 of 43** have changed theirs. | [Our census](evidence/solgov_census.py), snapshot 26 Sep 2026, spot-checked on-chain |
| In 183 DeFi hacks, **1 of 87** protocols with a pause used it within the first hour. **44%** of attacks were a single transaction. | Zhou et al., IEEE S&P 2023 |
| Since 15 Sep 2026, one Solana transaction can be **4,096 bytes** (was 1,232). | SIMD-0296 |

Timelocks are settings, not floors. Stop buttons act after the transaction that did the damage. Only a limit enforced inside every payout bounds an atomic attack.

## Verify it yourself

Three levels, by the time they take. **In seconds, with nothing to build** (Node 20+ or Python 3.9+): the live devnet market, as the status page shows it, and who can upgrade any program.

```bash
node cloud/status/snapshot.mjs https://api.devnet.solana.com HK5FbaLtvNSPHj9HYbuStfVxXktkoMejJ9GEjn8WCY1b \
  6w9t76W2w8q38xTvUPuDDzSwrjTKbq4dM8nAckYXScYh CBK36QrH6fzjrDYwkKHF6jeEAEfHcm8iSVN9BZrCxHSB
python3 tools/floor_check.py dRiftyHA39MWEi3m9aunc5MzRF1JYuBsbn6VPcn33UH   # any mainnet program; add --rpc https://api.devnet.solana.com for a devnet one
```

The status page is a static file that needs a local web server (browsers refuse its module imports from `file://`): run `python3 -m http.server -d cloud 8000` and open [this link on localhost](http://localhost:8000/status/?rpc=https%3A%2F%2Fapi.devnet.solana.com&vault=HK5FbaLtvNSPHj9HYbuStfVxXktkoMejJ9GEjn8WCY1b&protocol=6w9t76W2w8q38xTvUPuDDzSwrjTKbq4dM8nAckYXScYh&mints=CBK36QrH6fzjrDYwkKHF6jeEAEfHcm8iSVN9BZrCxHSB&floor=HARLZqMwqocBnbhbSTWkd5i8EHmjHXLHr1T9su3SR31E&protected=CvZEMDwMaD8zDsWjvj8RgR2M2MNyFeoW5b4DYEz6eWbs), which fills in the devnet market and the Floor-protected S10 program.

**In about two minutes each** (the first run downloads Rust 1.92.0, the tests' pinned nightly and Solana's platform-tools):

```bash
scripts/check.sh                  # the core, the reference, the tools, Cloud: needs rustup, Python 3.9+, Node 20+
scripts/check-programs.sh         # the programs on the real runtime: needs the Agave CLI v4.3.0:
                                  #   scripts/fetch-toolchain.sh agave   (checked against a pinned SHA-256)
```

<details>
<summary><b>Deeper, and slower: proofs, fuzzing, mutation testing, deploy checks</b></summary>

<br>

```bash
E2E=1 scripts/check-programs.sh   # ...plus the attacker-vs-guardian run and a deploy rehearsal, on local validators
scripts/prove.sh                  # Kani bounded proofs (~6 min)
scripts/mutants.sh                # mutation testing (~45 min)
scripts/fuzz.sh                   # coverage-guided fuzzing, 9 targets (SECONDS_PER=600 for longer)
scripts/deny.sh                   # supply chain: RustSec advisories, licences, crate sources
python3 tools/floor_check.py <program-id>   # who can upgrade any mainnet program; is it ready for SIMD-0500? (--rpc <url> for another cluster)
python3 tools/calibrate.py fetch <token-account> --cache f.jsonl --rpc <url>   # then: replay --cache f.jsonl (needs an RPC with the account's full history)
scripts/floor-demo.sh <program-id>          # Floor on that program's real bytes, locally: register, stop, restore byte-identical
scripts/deploy-dryrun.sh                    # the devnet deploy, rehearsed on a fresh local validator
cloud/e2e/guardian-scenarios.sh             # the guardian on a validator: hold, restart, dead RPC, approvals, recovery key (cursor: ~10 min more)
scripts/verify-deployed.sh <url> <id>=<name> # a deployed program runs exactly the code built from this checkout
scripts/verify-devnet.sh                    # the three devnet programs == this checkout's canonical build (run it at `3eec968`, PR #85, until 107, 115 and 116 are deployed)
scripts/build-programs-docker.sh            # that canonical (Linux x86_64) build on any machine with Docker
scripts/floor-devnet.sh <url> <team.json> <dir>  # Floor's full lifecycle on a live cluster, forbidden actions simulated
node cloud/deploy/vault-check.mjs <url> <market> # a live market checked without sending anything (needs its keys)
```

</details>

These scripts install nothing. The core has zero dependencies, and Cloud and the Python code use only their standard libraries. Every count stated in this file and in `docs/` is checked against the tree by `tools/claims.py` on every pull request, so a number here is never older than the code.

### What the checks show

| Check | Result (latest run of each) |
|---|---|
| **Programs on the real runtime** <br><sub>LiteSVM, mainnet feature set, mainnet token program</sub> | **196/196**: every scenario (S1 Drift, S4 bank run, S7, S8, S9, S10 Floor), the negative tests, measured compute, and an account-substitution sweep of every instruction (8,072 swaps refused, 19 Oct) |
| **Bounded proofs** <br><sub>Kani, and exhaustive checks</sub> | **21/21 harnesses verified** on 22 Oct (18 for every value of their types), 734 s of verification ([`09 §5`](docs/09-VERIFICATION.md#5-bounded-proofs-kani-and-exhaustive-checks)). 9 exhaustive tests over ~588M inputs |
| **Differential** <br><sub>an independent Python reference vs the Rust core</sub> | **6,943,561 lines identical** (6 seeds × 200k cases, 27 Sep); 33 commands now, 300k cases on every pull request and 3M weekly in CI |
| **Program vs model** | Random steps on-chain, every outcome equal to the core's prediction: 12,000 (Vault), 300,000 with random limits and every brake (Vault), 200,000 (Floor) |
| **Mutation testing** <br><sub><code>cargo-mutants</code>: 797 mutants of the core in the last full run, 15 Oct; in CI on every change to the core</sub> | **Every non-equivalent mutant killed**; 22 equivalent mutants, each with the reason it can't change behavior ([`09 §6`](docs/09-VERIFICATION.md#6-mutation-testing)) |
| **Quay on the real runtime** <br><sub>the margin venue, both custody modes, with the real Vault</sub> | **26/26**: the stolen oracle, admin and resolver keys, an honest trader during a freeze, 2,000 random steps per mode with the venue's books equal to what custody holds ([19](docs/19-QUAY.md)) |
| **Coverage-guided fuzzing** <br><sub>libFuzzer, 9 targets: the byte parsers and the full-width limiter and ledger</sub> | 125M–440M executions per target in the 17 Oct run (30 min each), no crash. Region coverage of that run found two targets that never reached the code they exist for; both fixed ([`09 §2`](docs/09-VERIFICATION.md#2-layers-and-current-results-10-oct-2026), finding 109) |
| **Property tests** <br><sub>G1–G5, fail closed, tightening, the SIMD-0500 gate, snapshot identity, ejection</sub> | 26/26, with coverage counters so a vacuous pass fails |
| **Golden vectors** <br><sub>every worked example in the docs, exact boundaries, the abort binaries' bytes, loader layouts</sub> | 119/119 identical, Rust = Python |
| **End to end** | [Above](#what-it-does-to-an-attack) |
| **On devnet** | All three programs run the build of PR #85 (15 Oct; the on-chain changes merged since are not deployed yet), matched byte for byte against CI's build of that commit, upgrade authority checked. **S1 ran there on 1 Oct**: the admin key ordered 1.2M, 100,000 left, the guardian froze and cancelled the other 11. Floor S10 with real transactions: one guardian stops, two restore byte-identical, 17/17 forbidden actions refused ([below](#live-on-devnet)) |
| **What this process found** <br><sub>in our own code and docs</sub> | **161 findings**: real bugs, two overclaimed guarantees, test gaps, deploy-tooling hazards, and the attacks of adversarial reviews and audits. Each is fixed or stated, with the test that fails without the fix ([`09 §4`](docs/09-VERIFICATION.md#4-what-this-process-found-every-item-fixed-or-stated)); 96–161 were recorded after the submission, 132–145 by the review in [17](docs/17-EXTERNAL-REVIEW.md), 146–155 by the review in [18](docs/18-FULL-TREE-AUDIT.md) and after the Binance theft ([`01 §10`](docs/01-EVIDENCE.md)), 156 the day SIMD-0500 went live on devnet, 157 and 158 reading the client's encoders and the guardian's policy arithmetic, 159 by CI's first run of the Quay work, 160 and 161 by running its rehearsal and the end-to-end run again. The Rust core and the Python reference once shared a bug; only a third, independent statement of the rule caught it, which is why the reference is now written from the mechanism, not from the Rust (finding 142). |

## Live on devnet

Deployed 28 Sep 2026 and upgraded in place since (same ids, market and seal), most recently on 15 Oct (Floor and Vault; Harbor on 6 Oct). Each runs exactly the canonical build of PR #85, `main` at `3eec968`: Linux x86_64, as CI builds it and as the Solana Foundation's verifiable-build image reproduces it on any machine. The on-chain changes merged since (findings 107, 115, 116 and 132–134) are not deployed yet; CI's weekly devnet comparison says so until they are.

| Program | Devnet id | sha256 of the build |
|---|---|---|
| **Floor** | [`HARLZqMwqocBnbhbSTWkd5i8EHmjHXLHr1T9su3SR31E`](https://explorer.solana.com/address/HARLZqMwqocBnbhbSTWkd5i8EHmjHXLHr1T9su3SR31E?cluster=devnet) | `508e5a99…c406c16b` |
| **Vault** | [`HK5FbaLtvNSPHj9HYbuStfVxXktkoMejJ9GEjn8WCY1b`](https://explorer.solana.com/address/HK5FbaLtvNSPHj9HYbuStfVxXktkoMejJ9GEjn8WCY1b?cluster=devnet) | `d2994425…8665544d` |
| **Harbor** <sub>demo protocol</sub> | [`6w9t76W2w8q38xTvUPuDDzSwrjTKbq4dM8nAckYXScYh`](https://explorer.solana.com/address/6w9t76W2w8q38xTvUPuDDzSwrjTKbq4dM8nAckYXScYh?cluster=devnet) | `543be60b…10adeb40` |

```bash
scripts/verify-devnet.sh   # builds natively on Linux x86_64, in Docker elsewhere, then compares with devnet (at `3eec968` until the next deploy)
```

A Mac build orders the Vault's functions differently, so compare with that build, not a local one ([`09`, finding 43](docs/09-VERIFICATION.md#4-what-this-process-found-every-item-fixed-or-stated)). All three programs share one upgrade authority, a team key disclosed with the full hashes in [SECURITY.md](SECURITY.md#devnet-deployment).

- **The demo market.** Harbor over a Vault holding 10,000,000 test USDC (protocol [`26dY2HWr…`](https://explorer.solana.com/address/26dY2HWrczKyPYh8jB4cBgzFsf5gkYo789BfCBQXRvSq?cluster=devnet)). Sealed on 1 Oct, after the 72 h review that follows a seal proposal; until then no payout of any kind was possible.
- **S1 ran there** with `cloud/e2e/s1.sh`, the script of the local end-to-end run. The admin key ordered 12 payouts of 100,000 USDC; the [first paid out](https://explorer.solana.com/tx/2zBFf6Ho6oQLULthoJfHtpqYWGfz3NmJbbxFo3JqbceQFQNeq4d6nnHsfTRYHoPtA7RTmRQAqTTZne4zbg64fUKb?cluster=devnet) (the 2% burst) and 11 queued. The Cloud guardian [froze the protocol](https://explorer.solana.com/tx/3mjsHTaPDCu7q5MdtSZyYgBBUCSAxMDtnH4wPe6RPe49GYJWcE266fHbC51pgpyXMKtQGgeNErL4YGpCngSH5nUR?cluster=devnet) and cancelled all 11, leaving 9,900,000 in the vault. It froze about 13 minutes after the first payout, not seconds as it does locally: a mistyped Compute Budget id made the node refuse every freeze until the id was corrected and the guardian restarted. A queued payout waits at least 6 h, so nothing more could leave. The guardian now drops a refused compute budget and sends the freeze without it ([`09`, finding 47](docs/09-VERIFICATION.md#4-what-this-process-found-every-item-fixed-or-stated)). The devnet Vault names its protocol in every event (finding 64), as this guardian requires.
- **Floor S10.** A target program ([`CvZEMDwM…`](https://explorer.solana.com/address/CvZEMDwMaD8zDsWjvj8RgR2M2MNyFeoW5b4DYEz6eWbs?cluster=devnet)) was registered, [stopped by one guardian](https://explorer.solana.com/tx/VzwPxcMzikf5YRxGvoBhH4qWc8hKteDRKYrHPTEkfZ6BeP3t1xmugaKWNiATmQQaAZp3obrLuSxrPP4CYAQ5jhY?cluster=devnet), [restored byte-identical by two](https://explorer.solana.com/tx/4j61VvmWHfdNSgZnvvuzHsVzBML9NXYcfZLT6SU2AEeRtkD5Wyf39bDq4XvwQy77FmS8C92fPzjAZ2WboDLQR9DY?cluster=devnet), and left armed (`scripts/floor-devnet.sh`).

Every signature: [`08`](docs/08-SCENARIOS.md#devnet-signatures).

## Guarantees

| | |
|---|---|
| **G1** | Unbacked outflow ≤ `min(C_s(W_s+T)/W_s, C_l(W_l+T)/W_l)` within any `T`, even with admin and upgrade keys stolen ([proof](docs/03-MECHANISM.md#25-proof-of-g1)). For a vault with absolute caps set: without them, capital parked in the vault first widens the base (A1b) |
| **G2** | An owner who owes nothing is never throttled, frozen or priced taking back their own deposit. (Whether the tokens are in the pool is the pool's liquidity; [`03 §4.6`](docs/03-MECHANISM.md#46-guarantees-of-the-ledger).) |
| **G3** | Backed payouts never leave an owner's ledger unsound at conservative prices |
| **G4** | Tighten instantly; loosen only after ≥ 72 h, public, vetoable |
| **G5** | Guardians can stop, never steal. Only live (heart-beating) guardians act. Unfreezing needs a live quorum. A live quorum of the other guardians can eject a rogue one, in any set larger than its threshold. A new set needs at least `threshold + 2` keys, so any two faults, lost keys or rogue guardians, leave such a quorum unless the rogues are one themselves (two in a 2-of-n set, T7; [findings 96 and 107](docs/09-VERIFICATION.md#4-what-this-process-found-every-item-fixed-or-stated)). |
| **G6** | Emergency moves go only into a Bulkhead-held lifeboat. Exits wait 72 h, and go only to a destination committed 72 h earlier. |
| **G7** | Missing, stale or wide prices, unknown assets and overflow only ever reduce what is backed |
| **G8** | (Floor) A new binary deploys only after ≥ 72 h without veto. While the program is stopped, a live quorum's approval of that exact frozen buffer can deploy it sooner. Any live guardian stops the program instantly; a live quorum restores the snapshot, verified byte-identical to the stopped code. |
| **G9** | Bulkhead's and Floor's own upgrade authorities are burned after audit (on devnet: a team key, disclosed) |

## Repository

```
crates/bulkhead-core/   the math: dual-bucket GCRA, EMA, value, prices, ledger, classification, governance,
                        Floor checks and abort binaries (zero dependencies, no_std)
crates/bulkhead-diff/   line-protocol worker for the golden tests and the differential runner
programs/floor/         Floor (Tier 0): holds a program's upgrade key; delay, veto, stop, snapshot restore
programs/vault/         Vault (Tier 1): custody, backed ledger, limiter, tickets, governance, lifeboat
programs/harbor/        a deliberately naive demo protocol whose custody is a Bulkhead vault
programs/quay/          a margin venue whose custody is a Bulkhead vault, or a plain token account to compare
programs/tests/         LiteSVM: scenarios, negative tests, compute, the program-vs-model differential
cloud/                  zero-dependency JavaScript: client, guardian bot, status page, end-to-end attack,
                        deployment and live-cluster checks, Quay's demo service and its site
tools/floor_check.py    read-only report on any upgradeable program
tools/calibrate.py      a token account's real history replayed through the limits: what would have queued
tools/claims.py         the counts README and docs/ state, checked against the tree (scripts/check.sh)
tools/mutant_exclusions.py  the mutants .cargo/mutants.toml excludes, checked against cargo-mutants (scripts/mutants.sh)
reference/              independent Python reference, differential runner, golden vectors, fixtures, Drift model
evidence/               governance census (script + committed snapshot), model output
docs/                   the full design (below)
scripts/                check.sh, check-programs.sh, build-programs.sh (+ in Docker), prove.sh, mutants.sh,
                        fuzz.sh, deny.sh, deploy.sh (+ its dry run), verify-deployed.sh, verify-devnet.sh,
                        floor-demo.sh, floor-devnet.sh
fuzz/                   libFuzzer targets (cargo-fuzz) and their committed seeds
.github/workflows/      CI: every pull request, and a deeper run every Monday (docs/09 §8)
```

The programs use [Pinocchio](https://github.com/anza-xyz/pinocchio) and build for **sBPF v3**. `scripts/build-programs.sh` fails unless each binary is still deployable after SIMD-0500.

## Documentation

**Start here:** [FAQ](docs/FAQ.md) · [07 Integration](docs/07-INTEGRATION.md) · [03 Mechanism](docs/03-MECHANISM.md) · [04 Threat model](docs/04-THREAT-MODEL.md) · [17 External review](docs/17-EXTERNAL-REVIEW.md)

<details>
<summary><b>All 21 documents</b></summary>

<br>

| Doc | What it answers |
|---|---|
| [FAQ](docs/FAQ.md) | Short answers: who pays, who the guardians are, stolen guardian keys, why not a bare abort, what the limits mean exactly |
| [00 Decision](docs/00-DECISION.md) | What we build, what we refuse, and why. Kill criteria. |
| [01 Evidence](docs/01-EVIDENCE.md) | Every number, labelled measured / reported / model / assumption |
| [02 Product](docs/02-PRODUCT.md) | Users, Floor and Vault, guarantees, UX, non-goals, glossary |
| [03 Mechanism](docs/03-MECHANISM.md) | The algorithms, proofs, worked examples, defaults |
| [04 Threat model](docs/04-THREAT-MODEL.md) | Adversaries, bounds, residual risk, invariants → tests |
| [05 Program spec](docs/05-PROGRAM-SPEC.md) | Accounts, instructions, errors, measured compute, Token-2022 policy |
| [06 Floor](docs/06-FLOOR.md) | Tier 0: the upgrade-key floor, stop, snapshot restore, SIMD-0500, and why it beats a bare abort binary |
| [07 Integration](docs/07-INTEGRATION.md) | How a protocol integrates; calibration; Harbor and Quay; running a guardian, its price watch included |
| [08 Scenarios](docs/08-SCENARIOS.md) | S1 Drift, S4 bank run, S7 loosen, S8 one-transaction attack, S9 honest borrower, S10 Floor, S11 liquidation cascade, S12–S14 the oracle, admin and resolver keys on Quay: where each runs and what it showed |
| [09 Verification](docs/09-VERIFICATION.md) | The method, every result, every bug it found |
| [10 Build log](docs/10-BUILD-PLAN.md) | What was built when, what was planned and not done, what comes next, risks |
| [11 Business](docs/11-BUSINESS.md) | Market, pricing, go-to-market, competition, moat |
| [12 Submission](docs/12-SUBMISSION.md) | Where to check each claim, go-to-market, prior-code disclosure, team |
| [13 Sources](docs/13-SOURCES.md) | Every URL and source path |
| [14 State of the art](docs/14-STATE-OF-THE-ART.md) | Every mechanism compared with the best shipped systems (Wormhole NTT, CCIP, Kamino, Project 0, MetaMorpho, Lido, Aave, network calculus): what we took, what we rejected, why |
| [15 Adversarial review](docs/15-ADVERSARIAL-REVIEW.md) | An internal red-team pass on the code and the idea: what an attacker who knows every rule gets, what was fixed, what is still open |
| [16 Pre-audit report](docs/16-AUDIT-REPORT.md) | A six-reviewer engagement run like an audit, by AI agents (9 Oct 2026): scope, method, every finding and its status, external assumptions checked, and the design decisions left before a lending integration. Not a substitute for an independent audit |
| [17 External review](docs/17-EXTERNAL-REVIEW.md) | A full-tree review of the programs, the guardian, the verification layer and the build path (22 Oct 2026): findings 132–145, what held, what was fixed with a failing test each, and what is left for the team to decide |
| [18 Full-tree audit](docs/18-FULL-TREE-AUDIT.md) | A full-tree adversarial review of the on-chain and off-chain code, the build surface and the git history (24 Oct 2026), by an AI agent; the findings it led to are in `09 §4` |
| [19 Quay](docs/19-QUAY.md) | The second reference integration, a margin venue: what it is and is not, its two custody modes, the three stolen keys on each, what the Vault sees of a venue's payouts |

</details>

## Team

Built for the Colosseum Crypto World's Fair.

<table>
  <tr>
    <td align="center" width="180">
      <a href="https://github.com/shuv-amp"><img src="https://github.com/shuv-amp.png?size=200" width="88" height="88" alt="Shuvam Pandey"></a>
      <br><b>Shuvam Pandey</b>
      <br><a href="https://github.com/shuv-amp"><code>@shuv-amp</code></a>
    </td>
    <td align="center" width="180">
      <a href="https://github.com/Prafyl"><img src="https://github.com/Prafyl.png?size=200" width="88" height="88" alt="Praful"></a>
      <br><b>Praful</b>
      <br><a href="https://github.com/Prafyl"><code>@Prafyl</code></a>
    </td>
  </tr>
</table>

Found a flaw? Please report it privately, as [SECURITY.md](SECURITY.md#reporting-a-vulnerability) describes.

## Credits and license

The one-transaction abort pattern is Dean Little's (`sbpf-asm-abort`); our binaries are generated by our own code. The verification method comes from [SP-Differ](https://github.com/shuv-amp/sp-differ). See [DISCLOSURE.md](DISCLOSURE.md). 

[Apache-2.0](LICENSE).
