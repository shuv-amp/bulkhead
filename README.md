<img alt="Bulkhead. Steal the keys: you get 2%. Two ships on one sea after the same stolen admin key, drawn from a recorded run. An ordinary exchange lost 1,005,000 USDC, all of it, and is sinking. The same exchange on Bulkhead lost 20,000 USDC: one compartment of fifty is flooded and 49 are dry." src="docs/assets/header.png" width="100%">

<sub>A recorded run of the demo (<code>cloud/site/trace.json</code>, 3 Dec 2026): the same stolen admin key against two copies of one exchange. The other two keys are <a href="#three-keys-against-an-exchange">below</a>.</sub>

**A circuit breaker that a protocol's own admin key cannot turn off.**

Bulkhead is a Solana program that owns a protocol's token accounts and rate-limits every payout from inside the transaction that makes it. A stolen admin key, a buggy payout path or malicious new code can still order a drain. Bulkhead decides how fast it is paid.

Depositors take back their own deposits at once. Of everything else, 2% of the vault can leave at once, and the limits refill at 2% an hour and 5% a day. What is above them waits at least six hours in public, where any guardian can cancel it.

[How it works](#how-it-works) · [Verify it](#verify-it-yourself) · [Devnet](#live-on-devnet) · [FAQ](docs/FAQ.md) · [Documentation](#documentation) · [![CI](https://github.com/shuv-amp/bulkhead/actions/workflows/ci.yml/badge.svg)](https://github.com/shuv-amp/bulkhead/actions/workflows/ci.yml)

> [!WARNING]
> Not audited, and not for real funds. Bulkhead runs on devnet with test tokens, and until an audit its upgrade key is a disclosed team key. The two internal reviews by AI agents, [16](docs/16-AUDIT-REPORT.md) and [17](docs/17-EXTERNAL-REVIEW.md), are not audits; see [SECURITY.md](SECURITY.md).

## Why it exists

Drift had withdrawal limits when it was drained on 1 April 2026. The attacker held admin power and raised them. Drift had removed its own timelock five days earlier.

<p><picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/drift-dark.png">
  <img alt="Bar chart, modeled. Drift lost $285M, 52% of an assumed $550M vault, in about twelve minutes on 1 April 2026. The same theft behind Bulkhead: $11.4M (2.1% of the vault) if a guardian freezes at 2 minutes, $22M (4.0%) if nobody acts for an hour, $55M (10.0%) if nobody acts for a day, and half the vault, $275M, only if nobody acts for 9 days. Modeled with reference/drift_model.py from Chainalysis's per-asset amounts; the 2-minute freeze is an assumption." src="docs/assets/drift-light.png" width="100%">
</picture></p>

Drift is not an outlier. 37 of 54 multisigs governing solgov-tracked Solana protocols have no timelock ([our census](evidence/solgov_census.py), snapshot of 26 Sep 2026). In 183 DeFi hacks, 1 of 87 protocols with a pause used it within the first hour, and 44% of the attacks were a single transaction (Zhou et al., IEEE S&P 2023, mostly Ethereum and BSC). A timelock is a setting its admin can remove, and a stop button acts after the transaction that did the damage. Only a limit enforced inside every payout bounds an attack that is one transaction.

## How it works

<p><picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/arch-dark.png">
  <img alt="Diagram. The Vault, drawn as a ship, owns the token accounts. A depositor puts money in, and the protocol's admin key orders payouts. Three ways out: your own deposit is paid at once; payouts within the limits are paid; above that they wait at least six hours in public, where a guardian can cancel them. Guardians can freeze, cancel and veto, and can never pay. Floor holds the protocol's upgrade key, and new code waits 72 hours." src="docs/assets/arch-light.png" width="100%">
</picture></p>

On Solana the one control an admin or upgrade key cannot get around is ownership of the token account. Bulkhead becomes that owner.

1. Your own deposit is never held: taking it back is never throttled, frozen or priced.
2. Everything else is rate-limited, and what is above the limits waits at least six hours in a public queue that any guardian can cancel.
3. Tightening a limit is instant. Loosening one waits 72 hours, a constant no admin can lower, and any guardian can veto it.
4. Guardians can freeze, cancel, veto and stop. None can move a token.
5. Floor holds the protocol program's upgrade key. New code waits 72 hours in public, one guardian can stop the program, and a quorum restores it byte for byte.

<details>
<summary>What the limits mean exactly</summary>

<br>

The percentages apply to the least of the live balance, its 24-hour average and its lowest balance of the last 30 to 60 minutes. A deposit made just before an attack buys almost nothing, capital held for one transaction (a flash loan) buys nothing, and money that has left stops counting at once.

Each rate refills a bucket of its own size. So of the payouts asked for from any moment on, at most 4% of the vault is paid within the hour and 10% within the day.

The limits count payouts when they are asked for, not when they land. Queued payouts can come due together, so this is no cap on what leaves in a given clock hour: at the defaults one request can be 40% of the vault, due 7 days later, and tickets asked for over several days can settle in the same moment. What every such payout gets is at least six hours in public, in which any guardian can cancel it ([finding 102](docs/09-VERIFICATION.md#4-what-this-process-found-every-item-fixed-or-stated)).

</details>

### What it does not stop

- Outflow within the limits when nobody responds: up to 10% of the vault asked for and paid within a day, plus queued payouts once they are due ([03 §2.6](docs/03-MECHANISM.md#26-what-g1-does-not-say)).
- A drain through the existing code's own admin instructions, if only Floor is in place. That is how Drift was drained, and only the Vault bounds it ([06 §2](docs/06-FLOOR.md#2-floor-versus-a-bare-abort-binary)).
- Capital an attacker parks in the vault first, unless absolute caps in tokens are set: it widens the base the limits are measured against ([15](docs/15-ADVERSARIAL-REVIEW.md)).
- A loan against allowlisted, Pyth-priced collateral, which haircuts and Pyth bound instead of the limiter. A guardian's freeze stops new ones ([threat model](docs/04-THREAT-MODEL.md), T5; [finding 90](docs/09-VERIFICATION.md#4-what-this-process-found-every-item-fixed-or-stated)).

### Integrating

A protocol replaces two token transfers with two CPIs, signed by its own PDA `["bulkhead-caller"]`, which only its program can sign for. The limits, the guardians and the queue are configuration.

```rust
// deposit: the user signs as the source authority; the vault credits what arrived
invoke_signed(&deposit_ix, &accounts, &[Signer::from(&caller_seeds)])?;
// release: Bulkhead pays now, queues the rest as a public ticket, or refuses
invoke_signed(&release_ix, &accounts, &[Signer::from(&caller_seeds)])?;
let outcome = get_return_data(); // backed | instant | queued | ticket_id | eta_s
```

Harbor (`programs/harbor`, 140 lines) is the demo protocol that does exactly this. The checklist and the calibration method are in [07](docs/07-INTEGRATION.md). `attest` gives any program the live worst case, so a router or curator can refuse a venue whose bound is too wide ([02 §5](docs/02-PRODUCT.md#5-the-worst-case-attestation)).

A protocol names 4 to 8 guardian keys. Who they are, who pays and what a stolen guardian key can do are in the [FAQ](docs/FAQ.md). Today Bulkhead suits launches and relaunches that route custody through it. Lending integrations wait for the decisions in [16 §4](docs/16-AUDIT-REPORT.md#4-decisions-for-the-team-before-a-lending-integration).

## What a stolen key gets

### One key against a vault, measured

Scenario S1, run end to end on a local validator.

<p><picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/attack-dark.png">
  <img alt="Timeline of scenario S1, measured on a local validator on 17 Oct 2026. The admin key orders twelve payouts of 100,000 USDC over about 40 seconds. The first is paid. The guardian freezes the protocol 6.0 seconds after the first order; the other eleven were queued, and the guardian cancelled every one. Paid 100,000; cancelled 1,100,000; still in the vault 9,900,000." src="docs/assets/attack-light.png" width="100%">
</picture></p>

- One command reproduces it: `E2E=1 scripts/check-programs.sh`.
- The burst is 2% of what the vault holds at each payout. After the first 100,000, under 100,000 of it was left, so the second did not fit. An attacker who packs ten payouts sized to the burst into one transaction gets 199,000 inside it, and the rest waits in public ([S8](docs/08-SCENARIOS.md#s8-one-transaction-beats-any-stop-button)).
- With three guardians the freeze came 5.4 to 5.6 s after the first payout with a healthy RPC, and 13 to 20 s with every RPC call delayed 1.5 s ([finding 82](docs/09-VERIFICATION.md#4-what-this-process-found-every-item-fixed-or-stated)).
- Afterwards nothing was pending, and the status page's figures equalled the program's own `attest`. The same script ran on devnet on 1 Oct ([below](#live-on-devnet)).

### Three keys against an exchange

Quay (`programs/quay`) is a small margin venue: perpetuals and yes/no markets against a house pool. One binary runs with either custody, a Bulkhead vault or a plain token account the venue owns. The plain venue has its own withdrawal budget of 2% of the pool an hour. In the tests below each key has its own thief, the pool holds 1,000,000 USDC and an honest trader holds 50,000 (`programs/tests/tests/quay.rs`).

| Stolen key | Plain custody | Bulkhead custody |
|---|---|---|
| Oracle: posts a false price, 300,000 of profit on the books | 20,000, its stake included; the budget then refuses the honest trader's own deposit too | Its 10,000 stake, then 20,000; the other 280,000 waits in public and a guardian cancels it |
| Admin: lifts the budget, pays itself | All 1,050,000, in one transaction | The lift changes nothing: 20,000 is paid, the rest refused or queued and cancelled |
| Resolver: resolves its own bet, 190,000 of winnings | The budget's worth (measured on a validator) | Its stake at once; the 190,000 waits in public |

Against the oracle and resolver keys the venue's own budget holds too, and the thief gets about the same either way. What differs is that the venue's admin can lift that budget at once, and that it holds the honest trader's deposit as tightly as the thief's. The Vault's limit can't be lifted by the venue and never holds a depositor's own money: under Bulkhead the honest trader's 50,000 leaves at once, even during the freeze.

The header's figures come from another run of the admin key: the demo on a local validator, recorded in `cloud/site/trace.json` on 3 Dec 2026. There the honest trader holds 5,000, so the plain venue lost 1,005,000: its 1,000,000 pool and that deposit. In the table the honest trader holds 50,000, hence 1,050,000. The Bulkhead venue lost 20,000 in both.

The same keys run on a local validator with the Cloud guardian (`cloud/e2e/quay.sh`, 148 checks), and both venues are [on devnet](#live-on-devnet). The demo site in `cloud/site/` plays these thefts against the demo service, and `node cloud/site/serve.mjs` runs it locally ([19 §11](docs/19-QUAY.md#11-the-demo-service)). What Quay is not, and why a venue's books are not the Vault's ledger: [19](docs/19-QUAY.md).

## A year of a real exchange's flows

`tools/calibrate.py` replays a token account's real history through the limits. Here it replayed the whole history of one Solana perpetuals venue's USDC custody account at the defaults.

<p><picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/flows-dark.png">
  <img alt="Dot grid, one dot for each of 380 days from 18 Nov 2025 to 2 Dec 2026, of one mainnet USDC custody account replayed through Bulkhead's default limits. Two days are in ember, 17 Mar and 21 Sep 2026, when a payout would have waited six hours. 349,001 outflows; 2 would have waited six hours; none refused. The account is owned by an account of the program Phoenix's documentation gives as its Ember program id (reported)." src="docs/assets/flows-light.png" width="100%">
</picture></p>

The account's 573,585 transactions span 379.8 days, which fall on 380 calendar days: one dot each. Between 81.40% and 86.31% of the outflow volume was backed: paid to owners out of their own deposits, which the limiter never touches. The two figures are the tool's two bounds for owners it first sees being paid.

The account is `FKcEb4TdPDTRuMnQDpSEPQBcrm15S73xiUD6Qf8ZLUkq`. The replay is measured from public chain data. It describes Bulkhead's rules on real flows, not the venue, and no venue has been calibrated as an integrator ([evidence](evidence/calibration_2026-12-02.md)).

## Verify it yourself

In seconds, with nothing to build (Node 20+ or Python 3.9+): the live devnet market as the status page shows it, and who can upgrade any program.

```bash
node cloud/status/snapshot.mjs https://api.devnet.solana.com HK5FbaLtvNSPHj9HYbuStfVxXktkoMejJ9GEjn8WCY1b \
  6w9t76W2w8q38xTvUPuDDzSwrjTKbq4dM8nAckYXScYh CBK36QrH6fzjrDYwkKHF6jeEAEfHcm8iSVN9BZrCxHSB
python3 tools/floor_check.py dRiftyHA39MWEi3m9aunc5MzRF1JYuBsbn6VPcn33UH   # who can upgrade this program
```

The status page is a static file that needs a local web server: run `python3 -m http.server -d cloud 8000` and open [this link on localhost](http://localhost:8000/status/?rpc=https%3A%2F%2Fapi.devnet.solana.com&vault=HK5FbaLtvNSPHj9HYbuStfVxXktkoMejJ9GEjn8WCY1b&protocol=6w9t76W2w8q38xTvUPuDDzSwrjTKbq4dM8nAckYXScYh&mints=CBK36QrH6fzjrDYwkKHF6jeEAEfHcm8iSVN9BZrCxHSB&floor=HARLZqMwqocBnbhbSTWkd5i8EHmjHXLHr1T9su3SR31E&protected=CvZEMDwMaD8zDsWjvj8RgR2M2MNyFeoW5b4DYEz6eWbs), which fills in the devnet market and the Floor-protected S10 program.

In about two minutes each (the first run downloads Rust 1.92.0, the tests' pinned nightly and Solana's platform-tools):

```bash
scripts/check.sh            # the core, the reference, the tools, Cloud: needs rustup, Python 3.9+, Node 20+
scripts/check-programs.sh   # the programs on the real runtime: 196 tests; needs the Agave CLI v4.3.0
                            #   (scripts/fetch-toolchain.sh agave, checked against a pinned SHA-256)
```

<details>
<summary>Deeper and slower: proofs, fuzzing, mutation testing, deploy checks</summary>

<br>

```bash
E2E=1 scripts/check-programs.sh   # plus the attacker-vs-guardian runs and the deploy rehearsals, on local validators
scripts/prove.sh                  # Kani bounded proofs, 21 harnesses (about 6 min)
scripts/mutants.sh                # mutation testing (about 45 min)
scripts/fuzz.sh                   # coverage-guided fuzzing, 9 targets (SECONDS_PER=600 for longer)
scripts/deny.sh                   # supply chain: RustSec advisories, licences, crate sources
cloud/e2e/quay.sh                 # Quay's three stolen keys on local validators, with the guardian
python3 tools/calibrate.py fetch <token-account> --cache f.jsonl --rpc <url>   # then: replay --cache f.jsonl
scripts/floor-demo.sh <program-id>          # Floor on that program's real bytes, locally: register, stop, restore
scripts/deploy-dryrun.sh                    # the devnet deploy, rehearsed on a fresh local validator
cloud/e2e/guardian-scenarios.sh             # the guardian: hold, restart, dead RPC, approvals, recovery key
scripts/verify-deployed.sh <url> <id>=<name> # a deployed program runs exactly the code built from this checkout
scripts/verify-devnet.sh                    # Floor, Vault and Harbor on devnet == this checkout's canonical build
scripts/build-programs-docker.sh            # that canonical (Linux x86_64) build on any machine with Docker
scripts/floor-devnet.sh <url> <team.json> <dir>  # Floor's full lifecycle on a live cluster
node cloud/deploy/vault-check.mjs <url> <market> # a live market checked without sending anything
```

</details>

These scripts install nothing. The core has zero dependencies, and Cloud and the Python code use only their standard libraries. Every count in this file and in `docs/` is checked against the tree by `tools/claims.py` on every pull request.

### What the checks show

| Check | Result (latest run of each) |
|---|---|
| Programs on the real runtime (LiteSVM, mainnet features and token program) | 196/196: every scenario, the negative tests, measured compute, an account-substitution sweep (8,072 swaps refused) |
| Quay on the real runtime | 26/26: three stolen keys, an honest trader during a freeze, 2,000 random steps per custody mode |
| Bounded proofs (Kani) | 21/21 harnesses verified (18 for every value of their types), 734 s ([09 §5](docs/09-VERIFICATION.md#5-bounded-proofs-kani-and-exhaustive-checks)) |
| Exhaustive checks | 9 exhaustive tests over about 588M inputs |
| Differential, Python reference against the Rust core | 6,943,561 lines identical (27 Sep); 300k cases on every pull request, 3M weekly |
| Program against model | Every on-chain outcome equals the core's prediction: 12,000 and 300,000 random steps (Vault, the second with random limits and every brake), 200,000 (Floor) |
| Mutation testing (`cargo-mutants`) | Every non-equivalent mutant killed; 22 equivalent mutants, each with its reason ([09 §6](docs/09-VERIFICATION.md#6-mutation-testing)) |
| Fuzzing (libFuzzer, 9 targets) | 125M to 440M executions per target (17 Oct), no crash |
| Property tests | 26/26, with coverage counters so a vacuous pass fails |
| Golden vectors | 119/119 identical, Rust and Python |
| End to end | S1 on a local validator ([above](#one-key-against-a-vault-measured)); Quay's keys on validators, 148 checks |
| On devnet | Floor, Vault and Harbor match `main`'s build byte for byte (CI, 30 Nov); S1 and Floor S10 ran there ([below](#live-on-devnet)) |
| Findings | 164 findings in our own code and docs, each fixed or stated ([09 §4](docs/09-VERIFICATION.md#4-what-this-process-found-every-item-fixed-or-stated)); 96–164 recorded since 13 Oct |

## Live on devnet

Floor, Vault and Harbor were deployed on 28 Sep 2026 and upgraded in place since (same ids, market and seal), most recently on 23 Nov, when Floor and Vault moved to `main` at PR #155 (`f6369f8`, findings 107, 115, 116, 132–134 and 154). Each runs exactly the canonical build of `main`, where none of the three has changed since: Linux x86_64, as CI builds it and as the Solana Foundation's verifiable-build image reproduces it. CI's weekly devnet comparison checks this; its run of 30 Nov passed.

| Program | Devnet id | Build |
|---|---|---|
| Floor | [`HARLZqMwqocBnbhbSTWkd5i8EHmjHXLHr1T9su3SR31E`](https://explorer.solana.com/address/HARLZqMwqocBnbhbSTWkd5i8EHmjHXLHr1T9su3SR31E?cluster=devnet) | `383ceac1…4d3b8517` |
| Vault | [`HK5FbaLtvNSPHj9HYbuStfVxXktkoMejJ9GEjn8WCY1b`](https://explorer.solana.com/address/HK5FbaLtvNSPHj9HYbuStfVxXktkoMejJ9GEjn8WCY1b?cluster=devnet) | `ed66122d…f3cdc43f` |
| Harbor, the demo protocol | [`6w9t76W2w8q38xTvUPuDDzSwrjTKbq4dM8nAckYXScYh`](https://explorer.solana.com/address/6w9t76W2w8q38xTvUPuDDzSwrjTKbq4dM8nAckYXScYh?cluster=devnet) | `543be60b…10adeb40` |
| Quay, custody in the Vault | [`439Hg1MBsqiRWTcvbw4mHkxoFcJSfJzWyY6pweBDv3AW`](https://explorer.solana.com/address/439Hg1MBsqiRWTcvbw4mHkxoFcJSfJzWyY6pweBDv3AW?cluster=devnet) | A macOS build, `699772f0…a71cb518`, until the canonical one replaces it |
| Quay's twin, plain custody | [`FyrWuY5CgnmVf3Z1kWL4ZRhFfz9Qkk3aFXGnVPhgbiDw`](https://explorer.solana.com/address/FyrWuY5CgnmVf3Z1kWL4ZRhFfz9Qkk3aFXGnVPhgbiDw?cluster=devnet) | The same binary |

```bash
scripts/verify-devnet.sh   # builds Floor, Vault and Harbor as CI does and compares them with devnet
```

A Mac build orders the Vault's functions differently, so compare with the canonical build, not a local one ([finding 43](docs/09-VERIFICATION.md#4-what-this-process-found-every-item-fixed-or-stated)). Floor, Vault and Harbor share one upgrade authority, a team key disclosed with the full hashes in [SECURITY.md](SECURITY.md#devnet-deployment). Quay's upgrade key is the team's too.

<details>
<summary>What ran there: the demo market, S1, Floor S10 and Quay's seal</summary>

<br>

- The demo market is Harbor over a Vault holding 10,000,000 test USDC (protocol [`26dY2HWr…`](https://explorer.solana.com/address/26dY2HWrczKyPYh8jB4cBgzFsf5gkYo789BfCBQXRvSq?cluster=devnet)). It was sealed on 1 Oct, after the 72-hour review that follows a seal proposal; until then no payout of any kind was possible.
- S1 ran there with `cloud/e2e/s1.sh`, the script of the local run. The admin key ordered 12 payouts of 100,000 USDC; the [first was paid](https://explorer.solana.com/tx/2zBFf6Ho6oQLULthoJfHtpqYWGfz3NmJbbxFo3JqbceQFQNeq4d6nnHsfTRYHoPtA7RTmRQAqTTZne4zbg64fUKb?cluster=devnet) (the 2% burst) and 11 queued. The Cloud guardian [froze the protocol](https://explorer.solana.com/tx/3mjsHTaPDCu7q5MdtSZyYgBBUCSAxMDtnH4wPe6RPe49GYJWcE266fHbC51pgpyXMKtQGgeNErL4YGpCngSH5nUR?cluster=devnet) and cancelled all 11, leaving 9,900,000 in the vault.
- It froze about 13 minutes after the first payout, not seconds as it does locally: a mistyped Compute Budget id made the node refuse every freeze until the id was corrected and the guardian restarted. A queued payout waits at least six hours, so nothing more could leave. The guardian now drops a refused compute budget and sends the freeze without it ([finding 47](docs/09-VERIFICATION.md#4-what-this-process-found-every-item-fixed-or-stated)).
- Floor S10: a target program ([`CvZEMDwM…`](https://explorer.solana.com/address/CvZEMDwMaD8zDsWjvj8RgR2M2MNyFeoW5b4DYEz6eWbs?cluster=devnet)) was registered, [stopped by one guardian](https://explorer.solana.com/tx/VzwPxcMzikf5YRxGvoBhH4qWc8hKteDRKYrHPTEkfZ6BeP3t1xmugaKWNiATmQQaAZp3obrLuSxrPP4CYAQ5jhY?cluster=devnet), [restored byte-identical by two](https://explorer.solana.com/tx/4j61VvmWHfdNSgZnvvuzHsVzBML9NXYcfZLT6SU2AEeRtkD5Wyf39bDq4XvwQy77FmS8C92fPzjAZ2WboDLQR9DY?cluster=devnet), and left armed (`scripts/floor-devnet.sh`), with 17 of 17 forbidden actions refused.
- Quay and its plain twin were set up on 3 Dec 2026, each with a house pool of 10,000,000 test USDC. The Quay venue's protocol was registered with the Vault on 2 Dec, and its seal becomes executable on 5 Dec 2026 at 20:08:30 UTC; until then the Vault refuses every release from it ([19 §12](docs/19-QUAY.md#12-on-devnet)).

</details>

Every signature: [08](docs/08-SCENARIOS.md#devnet-signatures).

## Guarantees

Each in one line; the precise statements are in [02 §3](docs/02-PRODUCT.md#3-guarantees).

| | Guarantee |
|---|---|
| G1 | Unbacked outflow within any time `T` is at most `min(C_s(W_s+T)/W_s, C_l(W_l+T)/W_l)`, even with admin and upgrade keys stolen ([proof](docs/03-MECHANISM.md#25-proof-of-g1)) |
| G2 | An owner who owes nothing takes back their own deposit without throttle, freeze or price ([03 §4.6](docs/03-MECHANISM.md#46-guarantees-of-the-ledger)) |
| G3 | Backed payouts never leave an owner's ledger unsound at conservative prices ([03 §4.6](docs/03-MECHANISM.md#46-guarantees-of-the-ledger)) |
| G4 | Tightening is instant; loosening waits at least 72 hours, in public, and any guardian can veto it ([03 §9](docs/03-MECHANISM.md#9-governance-timing-bulkhead-coregovernance)) |
| G5 | Guardians can stop, never steal; unfreezing needs a live quorum, which can also eject a rogue guardian ([findings 96, 107](docs/09-VERIFICATION.md#4-what-this-process-found-every-item-fixed-or-stated)) |
| G6 | Emergency moves go only into a Bulkhead-held lifeboat, whose exits wait 72 hours for a destination committed 72 hours earlier ([03 §6](docs/03-MECHANISM.md#6-tickets-freezes-lifeboat)) |
| G7 | Missing, stale or wide prices, unknown assets and overflow only ever reduce what is backed ([03 §4.2](docs/03-MECHANISM.md#42-pricing)) |
| G8 | Floor deploys new code only after 72 hours without a veto; any guardian stops the program, and a quorum restores it byte for byte ([06](docs/06-FLOOR.md)) |
| G9 | Bulkhead's and Floor's own upgrade authorities are burned after an audit; on devnet they are a disclosed team key ([SECURITY.md](SECURITY.md#devnet-deployment)) |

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
evidence/               governance census (script + committed snapshot), calibration replay, model output
docs/                   the full design (below); docs/assets/src/ draws this file's figures (render.sh)
scripts/                check.sh, check-programs.sh, build-programs.sh (+ in Docker), prove.sh, mutants.sh,
                        fuzz.sh, deny.sh, deploy.sh (+ its dry run), verify-deployed.sh, verify-devnet.sh,
                        floor-demo.sh, floor-devnet.sh
fuzz/                   libFuzzer targets (cargo-fuzz) and their committed seeds
.github/workflows/      CI: every pull request, and a deeper run every Monday (docs/09 §8)
```

The programs use [Pinocchio](https://github.com/anza-xyz/pinocchio) and build for sBPF v3. `scripts/build-programs.sh` fails unless each binary is still deployable after SIMD-0500.

## Documentation

Start with the [FAQ](docs/FAQ.md), [07 Integration](docs/07-INTEGRATION.md), [03 Mechanism](docs/03-MECHANISM.md), [04 Threat model](docs/04-THREAT-MODEL.md) and [17 External review](docs/17-EXTERNAL-REVIEW.md). Why the limit has to sit inside the payout (timelocks unused, pauses pressed too late, one-transaction attacks) is in [01 Evidence](docs/01-EVIDENCE.md).

<details>
<summary>All 21 documents</summary>

<br>

| Doc | What it answers |
|---|---|
| [FAQ](docs/FAQ.md) | Who pays, who the guardians are, stolen guardian keys, why not a bare abort, what the limits mean |
| [00 Decision](docs/00-DECISION.md) | What we build, what we refuse and why; kill criteria |
| [01 Evidence](docs/01-EVIDENCE.md) | Every number, labelled measured, reported, model or assumption |
| [02 Product](docs/02-PRODUCT.md) | Users, Floor and Vault, guarantees, UX, non-goals, glossary |
| [03 Mechanism](docs/03-MECHANISM.md) | The algorithms, proofs, worked examples, defaults |
| [04 Threat model](docs/04-THREAT-MODEL.md) | Adversaries, bounds, residual risk, invariants and their tests |
| [05 Program spec](docs/05-PROGRAM-SPEC.md) | Accounts, instructions, errors, measured compute, Token-2022 policy |
| [06 Floor](docs/06-FLOOR.md) | The upgrade-key floor: stop, snapshot restore, SIMD-0500, and why not a bare abort binary |
| [07 Integration](docs/07-INTEGRATION.md) | How a protocol integrates; calibration; Harbor and Quay; running a guardian |
| [08 Scenarios](docs/08-SCENARIOS.md) | S1 to S14: where each runs and what it showed; every devnet signature |
| [09 Verification](docs/09-VERIFICATION.md) | The method, every result, every finding |
| [10 Build log](docs/10-BUILD-PLAN.md) | What was built when, what was not, what comes next, risks |
| [11 Business](docs/11-BUSINESS.md) | Market, pricing, go-to-market, competition |
| [12 Submission](docs/12-SUBMISSION.md) | Where to check each claim, prior-code disclosure, team |
| [13 Sources](docs/13-SOURCES.md) | Every URL and source path |
| [14 State of the art](docs/14-STATE-OF-THE-ART.md) | Each mechanism against the best shipped systems: what we took, what we rejected, why |
| [15 Adversarial review](docs/15-ADVERSARIAL-REVIEW.md) | An internal red-team pass: what an attacker who knows every rule gets |
| [16 Pre-audit report](docs/16-AUDIT-REPORT.md) | A six-reviewer engagement by AI agents (9 Oct 2026); decisions left before a lending integration. Not an audit |
| [17 External review](docs/17-EXTERNAL-REVIEW.md) | A full-tree review (22 Oct 2026): findings 132–145, what held, what was fixed |
| [18 Full-tree audit](docs/18-FULL-TREE-AUDIT.md) | An adversarial review of code, build and history by an AI agent (24 Oct 2026) |
| [19 Quay](docs/19-QUAY.md) | The margin venue: its two custody modes, the three stolen keys, what the Vault sees |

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
