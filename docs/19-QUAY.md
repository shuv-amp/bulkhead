# 19 — Quay (a margin venue, the second reference integration)

Quay (`programs/quay`) is a small margin venue whose custody is a Bulkhead Vault. A trader has one margin account and trades perpetuals and yes/no event markets against a house pool, at prices the venue's oracle key posts. The same binary also runs with plain custody, a token account the venue owns, as the comparison.

Harbor (`07 §5`) is the worst case: a protocol that pays anyone anything. Quay is a protocol with its own risk rules (margin, free collateral, a withdrawal budget) and the three keys that are stolen from venues like it: the admin key, the oracle key and the resolver key. Quay decides who is owed what. In Bulkhead custody the Vault decides how fast it leaves.

The tests are in `programs/tests/tests/quay.rs` (26 Quay tests, LiteSVM: the real runtime, the mainnet feature set, the mainnet token program, the real Vault), last run 3 Dec 2026. The same keys also run end to end on `solana-test-validator`, both custody modes beside the real Vault, with the Cloud guardian (`cloud/e2e/quay.sh`, 148 checks; §6, §7). Each number below names its test, run or file. On devnet since 3 Dec 2026 (§12). Not audited.

## 1. Limits

- **A reference integration, not an exchange.** No order book, no funding rate, no fees, one collateral mint, at most four open positions per trader. Prices come from one oracle key the venue names, not from Pyth.
- **Account-based positions only.** A position lives in its trader's account and cannot be transferred. A transferable position (a token) would need backing to move with it, and that hook is not built (`07 §7`).
- **The unbacked budget is shared.** Profit, winnings and admin payouts all draw on the Vault's one limiter. Anyone who can make profit, real or wash-traded (two accounts on opposite sides of the same market cost nothing here, with no fees), can use it up and push honest profit withdrawals into the queue for at least 6 hours. Own deposits are not affected: they never touch the limiter.
- **The venue's own budget still applies under Bulkhead.** `withdraw`, `admin_payout` and `pool_withdraw` spend the venue's budget in both custody modes, own deposits included. A Bulkhead venue that sets one holds its traders' own money with it, as the plain venue does (§5). The Bulkhead venue in the tests sets none (`budget_max = u64::MAX`) and relies on the Vault, except in the admin-key test, where the thief lifts it.
- **Devnet, not audited.** Quay runs on devnet (§12) under an upgrade key the team holds. No part of it has been reviewed outside this repository.

## 2. Two custody modes

The mode is chosen once, at `init`, and recorded in the venue (`custody`: 0 Bulkhead, 1 plain).

| | **Bulkhead** (`custody = 0`) | **Plain** (`custody = 1`) |
|---|---|---|
| Where the tokens are | A Bulkhead vault of the venue's mint, under the protocol Quay registered with the Vault | A token account at Quay's PDA `["plain-vault"]`, whose authority is the venue PDA |
| A deposit | A CPI to the Vault's `deposit`, signed by Quay's caller PDA and by the trader as the source's authority, so the Vault credits the trader's own ledger (`07 §2`) | A token transfer into the plain vault |
| A payout | A CPI to the Vault's `release`. The outcome is the Vault's own: backed, instant or queued | A transfer signed by the venue PDA, all at once |
| What bounds a stolen key | The Vault's limiter, which no Quay key can loosen (G1, G4) | The venue's own budget, which the admin key sets at once |

In both modes Quay pins the program it signs for. In Bulkhead mode the Vault id is compiled in (`BULKHEAD_VAULT_ID`, as Harbor's is), and another program at any address is refused before the CPI with `IncorrectProgramId` (`quay_will_not_sign_for_a_different_vault_program`). In plain mode the token program must be the mint's own, or the venue PDA's signature would reach whatever program the transaction named (`every_custody_tail_account_quay_reads_is_checked`).

## 3. Instructions

Account orders and data layouts are above each handler in `programs/quay/src/lib.rs`; the custody tails are in `custody.rs`. Errors are Quay's own, from 9000 (`error.rs`); a refusal inside the Vault keeps the Vault's code.

| Tag | Instruction | Who signs | What it does | The rule that matters |
|---|---|---|---|---|
| 0 | `INIT` | The program's upgrade authority | Creates the venue: its admin, oracle, resolver and house keys, the custody mode, the budget; in plain mode the plain vault too | Only the current upgrade authority, once (`NotUpgradeAuthority`, `AlreadyInitialized`), so whoever calls first cannot pick the keys |
| 1 | `CREATE_MARKET` | Admin | A perpetual (a leverage of at least 1) or a yes/no market, with its `max_age_s` | The next id only |
| 2 | `POST_PRICE` | Oracle | Sets a market's price and its time | Strictly newer than the last (`PriceOutOfOrder`), not in the future (`PriceInFuture`), no older than `max_age_s` when posted (`StalePrice`); an event price within 0 to 1 USDC; never on a resolved market |
| 3 | `RESOLVE` | Resolver | Settles a yes/no market at 1 USDC (yes) or 0 (no) | Once; event markets only; no price or trade on it after |
| 4 | `DEPOSIT` | The trader, as the source's authority | Tokens in; credits what arrived | In Bulkhead mode the trader's own signature, so the Vault backs it to the trader |
| 5 | `WITHDRAW` | The trader | Pays collateral to a token account the trader owns | At most the free collateral, `min(collateral, equity − initial margins)` at the markets' last prices: unrealized profit is never paid. The whole amount leaves the books before the payout, so a part the Vault queues is the trader's ticket, not the venue's |
| 6 | `TRADE` | The trader | Opens, grows, reduces, flips or closes a position at the market's price | The price fresh; the initial margin checked when a position opens, grows or flips, never when it only shrinks; a profit only if the pool holds it (`PoolExhausted`) |
| 7 | `SETTLE` | Anyone | Closes a position on a resolved market at its resolution | The market resolved (`MarketOpen`) |
| 8 | `LIQUIDATE` | Another trader with a trader account | Closes every position of a trader below its maintenance margin; 1% of the closed notional moves to the liquidator | Every price fresh; never oneself (`SelfLiquidation`) or a healthy trader (`Healthy`); a trader ends at zero at worst, and bad debt is booked nowhere |
| 9 | `SET_BUDGET` | Admin | Sets the venue's budget | At once: lifting it is one instruction |
| 10 | `SET_KEYS` | Admin | Replaces the admin, oracle and resolver keys | At once |
| 11 | `ADMIN_PAYOUT` | Admin | Pays any token account from the treasury | The venue's budget only. No free-collateral rule (§4) |
| 12 | `POOL_DEPOSIT` | House | Tokens into the pool | — |
| 13 | `POOL_WITHDRAW` | House | Pool to a token account the house owns | At most the pool (`PoolExhausted`) |

Every decoded account is checked for its owner, its record type and its address, and the market account of an open position must be that position's market (`every_decoded_slot_refuses_another_programs_account_and_another_pda`: another program's record, a forged copy at another address, and another trader's or market's real PDA, each refused with its own code). Each role's key is checked against the one stored for it and must sign (`only_each_roles_own_key_acts_for_it`, `a_roles_key_that_did_not_sign_is_refused`).

**Prices and liquidation** (`prices_are_fresh_in_order_and_in_range`, `a_liquidation_at_a_stale_price_is_refused_until_a_fresh_one_is_posted`). A price must be strictly newer than the last and recent when posted, so a false price cannot replace a true one under the same or an older time, nor arrive already aged. A trade needs its market's price no older than `max_age_s`. A liquidation needs every price it closes at to be that fresh: nobody is liquidated at a stale price. A resolved market takes no new price, and its resolution counts as its last price: within `max_age_s` of it a liquidation closes that position at its resolution, as `SETTLE` would, and after that a trader with a position on it cannot be liquidated (`StalePrice`) until anyone settles the position. This is read from the code (`lib.rs`, `liquidate` and `resolve`); the random run (§7) settles before it liquidates, so no test reaches the refusal.

## 4. What the Vault sees

The Vault knows deposits and who signed them. It does not know Quay's books.

| Payout | Lane in the Vault | Test |
|---|---|---|
| A trader's withdrawal, up to what that trader deposited and has not taken out | **Backed**: at once, frozen or not, without a price or a limit | `a_trader_takes_back_principal_and_profit_and_nothing_queues` (10,000 backed); `an_honest_trader_takes_their_deposit_out_during_the_freeze` (50,000 backed, protocol frozen) |
| A trader's profit beyond that | **Unbacked**: the limiter | The same first test: 200 of profit, instant |
| Winnings on an event market | **Unbacked** | `a_wrong_resolution_pays_winners_at_the_limiters_pace` |
| An admin payout | **Unbacked**, unless the recipient has its own deposit in the Vault: then backed up to it (below) | `a_stolen_admin_key_lifts_the_venues_own_budget_and_still_gets_the_burst` |
| The house's pool withdrawal | Backed up to what the house deposited; beyond it, unbacked | `the_pool_pays_only_what_it_holds` (backed) |

**The Vault's ledger is of deposits, not of the venue's books.** After a trader loses collateral to the pool, the Vault still counts that trader's whole deposit as the trader's own. Quay's free-collateral rule is what stops the loser taking it out (`a_withdrawal_above_the_free_collateral_is_refused`). `admin_payout` does not pass through that rule, so a stolen admin key can pay a losing trader's own deposit back to that trader at once, through the backed lane, frozen or not; the pool loses what it had won. This is read from the code (`lib.rs`, `admin_payout`); no test in `quay.rs` pins it. It is not a route to other people's money: the backed lane pays an owner no more, in total, than that owner put in, so any net gain, real profit or theft, leaves through the limiter. For the same reason a trader who lost earlier and wins later takes the later profit through the backed lane, up to what they deposited. An integrator must not treat the Vault's ledger as its own books.

**The limiter answers each unbacked request whole**: the unbacked part of a payout is paid at once in full or queued in full as one ticket (`03 §2.2`). So a thief asks in pieces: one request for all of the oracle thief's 300,000 profit is larger than the burst and would queue whole, while pieces of 10,000 take what the burst holds at once (`oracle_theft` in `quay.rs`). A request whose ticket would come due later than the 7-day queue horizon is refused (`QueueFull`, state unchanged; `03 §2.2`). From an idle limiter at the default limits that is any request above 40% of the capacity base, where the daily bucket binds (`03 §2.5`). The admin-key test asks for the whole vault and is refused, then asks for a quarter, which queues.

## 5. Three stolen keys

The Bulkhead venue's vault holds the house's 1,000,000 USDC pool, deposited before the seal, and the traders' deposits; its limits are the defaults (2% per hour, 5% per day). The burst the tests read from the core (`burst_now`) is 20,000 at the start of each theft, 2% of the capacity base (`03 §3`); the tests assert at most 2% of the pool and compare each outcome with the core. The plain venue's budget is 20,000 refilled over an hour (`plain_budget`). Incident class: `01 §11`.

| Stolen key | What the thief does | **Bulkhead custody** | **Plain custody** |
|---|---|---|---|
| **Oracle** | Deposits 10,000, goes long 1,000 units at 100, posts 400, closes: 300,000 of profit on the books | Its own 10,000 back at once (backed); then 20,000, every whole 10,000 request the burst holds; the other 280,000 queued in public, at least 6 h out. A guardian freezes and cancels every ticket: the thief keeps 20,000 of the pool, and the cancelled 280,000 stays in the vault (`a_stolen_oracle_key_mints_profit_and_gets_the_burst_then_a_queue`) | 20,000 in all, its own stake included, then `BudgetExhausted`. The budget refills at 20,000 an hour for whoever asks first (`on_the_plain_twin_the_venues_budget_stops_the_oracle_thief_and_the_honest_trader_alike`) |
| **Admin** | Lifts the venue's budget (`SET_BUDGET`), then pays itself | The lift works; the Vault's limit is not Quay's to lift. A payout of the whole vault (1,050,000) is refused (`QueueFull`); the burst, 20,000, is paid at once; a quarter (262,500) queues at least 6 h out and is cancelled. The thief keeps 20,000 (`a_stolen_admin_key_lifts_the_venues_own_budget_and_still_gets_the_burst`) | Lift and payout in one transaction: all 1,050,000. The books still owe the honest trader 50,000, and the token program refuses its withdrawal (`on_the_plain_twin_a_stolen_admin_key_takes_everything`) |
| **Resolver** | Buys 200,000 YES at 5 cents for 10,000, resolves YES, settles: 190,000 of winnings | Its 10,000 at once (backed); the 190,000 queued as one ticket, more than 6 h out; everything else stays in the vault (`a_wrong_resolution_pays_winners_at_the_limiters_pace`) | Not on LiteSVM; on a validator, the budget's worth (below) |
| **An honest trader, meanwhile** | Withdraws its own 50,000 | Paid at once, backed, while the protocol is frozen (`an_honest_trader_takes_their_deposit_out_during_the_freeze`); after the admin theft, also at once | `BudgetExhausted` after the oracle theft, for the whole deposit and for 10,000 of it; after the admin theft, nothing is left to pay it |

On the plain venue the venue's own budget stops the oracle thief and the honest trader alike, and it does not stop the admin, who lifts it. Under Bulkhead the thief's take beyond its own deposit is the burst, if a guardian acts. If nobody does, each ticket settles once due, the first 6 h after it was asked for: the bound is then G1, not the burst. The Bulkhead outcomes these tests compare with the core equal its prediction from the Vault's state at that moment (`predict` in `programs/tests/tests/common/quay.rs`).

**On a validator.** `cloud/e2e/quay.sh` runs the same keys on `solana-test-validator`: the real Vault and Quay twice, Bulkhead custody and plain custody, a world built on LiteSVM with the clock 80 h back so the seal's 72 h are real (`programs/tests/tests/quay_world.rs`), the Cloud guardian watching the Bulkhead venue, and a price keeper posting Pyth's SOL/USD price. Each scenario boots a fresh validator from that world, so every theft meets a full limiter. The world differs from the LiteSVM one: an honest trader holds 5,000 in each venue, the plain venue's budget is 20,000 refilled over an hour, and the prices are Pyth's (SOL at $72.6). The figures below are one run's, committed as `docs/assets/src/quay-run.json` (the run's own trace, which it writes to `target/e2e/quay-trace.json`; 22:26–22:34 UTC on 2 Dec 2026, 127 of 127 checks); what `cloud/e2e/quay.mjs` asserts is said with each.

| Stolen key | Plain custody | Bulkhead custody |
|---|---|---|
| **Admin**: lifts the venue's budget, then pays a fresh account | All 1,005,000 in one payout; the honest trader's 5,000 is then refused by the token program (`InsufficientFunds`). Asserted: custody empty, the honest withdrawal refused | 20,000 at once (the burst), then three payouts of 10,000 queued; the outflow rule freezes and the guardian cancels the 30,000. Asserted: at most the burst, frozen within 10 s of the first unbacked payout, no ticket pending |
| **Oracle**: a 10,000 stake, a long at $72.6, a false price of $290, closed: about 300,000 of profit on the books | 20,000, its stake included, then `BudgetExhausted`; the honest trader's 5,000 is refused with `BudgetExhausted`. Asserted: the budget's worth and no more | Its 10,000 and the 20,000 burst; 30,000 queued and cancelled (§6) |
| **Resolver**: buys 100,000 YES at $0.10 for 10,000, resolves YES: 90,000 of winnings | 20,000, then `BudgetExhausted`; the honest trader's 5,000 is refused with `BudgetExhausted` | Its 10,000 and the 20,000 burst; 30,000 queued and cancelled |

On the Bulkhead venue every theft above ends frozen with no ticket pending, and the honest trader's own 5,000 is paid at once, backed, while the venue is frozen (asserted in each). The run's `client` scenario sends the client's builders to the program (§9).

## 6. The guardian's price watch

A stolen oracle key can show before any outflow: the venue's price leaves the market's. The Cloud guardian can watch a Quay perpetual market against a Pyth price feed account and freeze when they part (`priceWatch`, `07 §6`; `priceWatchEntry` in `cloud/lib/quay.mjs` writes the entry for a Quay market).

It is a signal, not a bound. It sees a false price only if that price is on chain when a sample is taken (every 5 s by default). A thief who closes and withdraws before the watch has confirmed the false price (two samples in a row by default) meets the outflow rules instead, which freeze after at most the burst (`08` S1, and case b below), and one who posts, uses and restores a price inside one transaction is not seen by the watch at all. Where it adds something is a false price left in place while profit is taken slowly, under the outflow rules' thresholds (`15` A2).

**Measured on a validator.** The oracle theft runs four ways in `cloud/e2e/quay.mjs` (the price watch on SOL-PERP of the Bulkhead venue: `maxDeviation` 0.05, `confirmations` 2, `priceWatchEveryS` 1, `maxAgeS` 900; the guardian's loop every 300 ms). The figures are the run in `docs/assets/src/quay-run.json` (2 Dec 2026, 22:26 UTC); timings vary by run and machine.

| Case | What the thief did | What it got | What froze it, and when |
|---|---|---|---|
| **a**: watch off, false price left on chain | Closed 1.7 s after the false price, first payout 0.5 s later | Its 10,000 and the 20,000 burst; 30,000 queued, cancelled | The outflow rule, 501 ms after the first unbacked payout (2,673 ms after the false price) |
| **b**: watch on, false price left on chain | Closed 0.7 s after it, first payout 0.5 s later | Its 10,000 and the 20,000 burst; 30,000 queued, cancelled | The outflow rule, 831 ms after the first unbacked payout. The watch first logged the false price 957 ms after it landed; one sample is not a confirmation, and the burst was paid 1,171 ms after it |
| **c**: watch on, false price posted, used and put back in one transaction | First payout 1.0 s after that transaction | Its 10,000 and the 20,000 burst; 30,000 queued, cancelled | The outflow rule, 1,000 ms after the first unbacked payout. The watch logged nothing about the price (asserted) |
| **d**: patient, watch off | Its 10,000, then pieces of 2,000, one every 3 s and the time each took, at most 18,000 in all, for 60 s after the false price | Its 10,000 and 18,000 of profit; nothing queued | Not frozen within the 60 s (asserted) |
| **d**: patient, watch on | The same pacing | Its 10,000 and 2,000 of profit; the next three pieces (6,000) queued behind the freeze and were cancelled | The price watch, 2,194 ms after the false price, on two samples in a row (asserted: the watch sent the freeze, within 5,300 ms, and the thief took strictly less than with the watch off) |

The patient thief's pacing is computed from the guardian's freeze thresholds, as the trace records them: unbacked outflow over 1 h of 20,000 (0.5 × `worst_1h` of 40,000), over 24 h of 50,000, over 72 h of 110,000; it asks for at most 0.9 of the smallest, 18,000, in nine pieces. In a, b and c the run asserts what holds whichever rule freezes first (at most the stake plus the burst, frozen within 10 s, no ticket pending) and records which rule did; in this run the outflow rule did all three times.

So the Vault's limit is what bounds a fast theft, with the watch or without it: in this run the burst had left before the watch could confirm the false price, and in case c there was nothing on chain to confirm. The watch matters for a false price left in place while profit is taken slowly under the outflow rules' thresholds, where it froze the thief after 2,000 of profit instead of 18,000.

Pyth's sponsored SOL/USD price feed account `7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE`, owned by the Pyth receiver `rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ`, is live on devnet as on mainnet (measured: read once from each cluster's public RPC at 20:41 UTC on 2 Dec 2026, a Full `PriceUpdateV2` of the SOL/USD feed on both, published 24 s and 55 s before the read; `cloud/test/pyth-sol-usd.json`, checked by `the SOL/USD accounts read from devnet and mainnet parse` in `cloud/test/pricewatch.test.mjs`).

## 7. The books against custody

`the_books_never_promise_more_than_the_vault_holds`: 2,000 seeded random steps in each custody mode (deposits, trades of every kind, prices, resolutions, settlements, withdrawals, liquidations, time, ticket settlements, the house's pool). After every step, the pool plus every trader's collateral equals what custody holds for the venue (in Bulkhead mode: the vault's balance less queued and cancelled tickets), and the traders' collateral sums to the venue's total. The run fails if it never reached one of 25 branches in Bulkhead mode or 23 in plain mode, each refusal among them by its code.

## 8. Compute and size

`the_compute_a_withdrawal_costs`, Quay and the Vault together, a withdrawal of a trader's own deposit in Bulkhead mode: **15,515 CU with one open position, 18,125 with four** in six of seven runs on 3 Dec 2026 (macOS build); 17,015 and 19,625 in the seventh. The 1,500 CU is one step of a PDA bump search, and the addresses a run draws decide it (`07 §2`, compute). Each open position adds the read of its market account. The test fails at 200,000.

The binary is 72,648 bytes (`scripts/build-quay.sh`; CI's Linux x86_64 build and a macOS build have the same size and differ in their bytes, `09` finding 43), sBPF v3, checked for SIMD-0500 by `scripts/build-programs.sh` with the other programs.

## 9. The client

`cloud/lib/quay.mjs`, zero dependencies: Quay's seeds, account layouts, tags and account orders in one table at the top; a builder for each of the 14 instructions in both custody modes; strict decoders of the venue, market and trader accounts and of the payout outcome; the venue's arithmetic (`math.rs`) in BigInt, rounded as the program rounds, so a client can show a trader the program's figures before they sign. `cloud/test/quay.test.mjs` checks each builder's accounts, flags and data bytes against a table written from the program's account orders, the decoders against hand-laid bytes, and the arithmetic against every case of the Rust unit tests. The end-to-end run's `client` scenario sends the builders the thefts do not use to the program on a validator, in both custody modes: `init` (and a second `init` and one by another key, refused), markets and prices, `set_keys`, trades, a withdrawal of exactly the client's free collateral with open positions (one unit more is refused with `InsufficientCollateral`), a liquidation the client's arithmetic calls liquidatable, the house's withdrawal, and a queued payout whose ticket is at the address the client derives.

## 10. Running the tests

```bash
scripts/build-programs.sh                                       # builds Quay with the others (scripts/build-quay.sh)
(cd programs/tests && cargo test --release --test quay)         # the 26 Quay tests
(cd programs/tests && cargo test --release --test quay -- --nocapture the_compute)   # prints the compute
cargo test -p bulkhead-quay                                     # the booking rules and math.rs, on the host
node --test cloud/test/quay.test.mjs cloud/test/pricewatch.test.mjs cloud/test/demo.test.mjs
cloud/e2e/quay.sh                                               # on local validators, with the guardian (needs the Agave CLI)
cloud/e2e/quay.sh oracle-patient-off oracle-patient-watch       # some scenarios by name
```

`scripts/check-programs.sh` runs the Quay tests with every other LiteSVM test, and with `E2E=1` the end-to-end run too.

## 11. The demo service

`cloud/demo/` runs the thefts above as playbooks (`playbooks.mjs`) against a pair of demo venues, and `server.mjs` serves them to a web page: a faucet of test USDC, a price keeper that posts Pyth's on-chain SOL/USD price, a theft on request streamed step by step, and a janitor that puts a venue back afterwards. Tests: `cloud/test/demo.test.mjs`; the end-to-end run's `service` scenario runs it over HTTP. It is a demonstration, not part of Bulkhead.

- It refuses to start against mainnet: before it reads anything else it asks the RPC for its genesis hash (devnet and local validators only).
- It holds keys no real venue would put on one host: the venues' admin, oracle and resolver keys, a test mint's authority, and two guardian keys, with which its janitor unfreezes the Bulkhead venue once the guardian has frozen it and cancelled every ticket. A venue holding its own guardian quorum is not how a real venue is run: each guardian key belongs on its own host, under its own operator, and an unfreeze is a quorum of people deciding an incident is over (`07 §6`).
- A theft spends the unbacked budget, which refills at its rate: in the run above, the service's second theft on the Bulkhead venue got 2.84 USDC unbacked, what had refilled since the first.

`cloud/site/` is that web page: static files, no build step, no dependencies. On its first page a visitor holds one of the three keys and watches the same theft on both venues as the service streams it; on the second (`trade.html`) they deposit, trade both markets and withdraw on either venue, with a wallet or a throwaway key made in the browser. When the service does not answer, the first page plays a recorded run (`trace.json`) and says that it is a recording. `node cloud/site/serve.mjs` serves it locally and passes `/api/*` to the service. What the page concludes from the stream (the theft's reducer, each ship's sentence, the withdrawal preview) is tested in `cloud/test/site.test.mjs`; `cloud/site/DESIGN.md` describes how it is drawn.

## 12. On devnet

Two copies of one binary, set up on 3 Dec 2026 by `cloud/deploy/quay.mjs`:

| | Address |
|---|---|
| Quay, custody in the Vault | [`439Hg1MBsqiRWTcvbw4mHkxoFcJSfJzWyY6pweBDv3AW`](https://explorer.solana.com/address/439Hg1MBsqiRWTcvbw4mHkxoFcJSfJzWyY6pweBDv3AW?cluster=devnet) |
| Its protocol in the Vault `HK5FbaLt…WCY1b` | [`3147dXwzBBQxwBdgmv4iTMjYydeFHe8jGTjqNZcKCPvj`](https://explorer.solana.com/address/3147dXwzBBQxwBdgmv4iTMjYydeFHe8jGTjqNZcKCPvj?cluster=devnet) |
| The twin, plain custody, a budget of 200,000 USDC refilled over an hour | [`FyrWuY5CgnmVf3Z1kWL4ZRhFfz9Qkk3aFXGnVPhgbiDw`](https://explorer.solana.com/address/FyrWuY5CgnmVf3Z1kWL4ZRhFfz9Qkk3aFXGnVPhgbiDw?cluster=devnet) |
| The test USDC both hold | [`B4ZfWV8rPxq9UfLyyGkkxCedjMxxfhmyXACzoS6UUJhM`](https://explorer.solana.com/address/B4ZfWV8rPxq9UfLyyGkkxCedjMxxfhmyXACzoS6UUJhM?cluster=devnet) |

Each venue has a house pool of 10,000,000 test USDC and two markets: 0, a SOL/USD perpetual at up to 20x, and 1, a yes/no market. The Vault's limits on the first are the defaults, 2% an hour and 5% a day, capped at 200,000 and 500,000 USDC; four guardians, quorum two.

- **The seal.** The protocol was registered on 2 Dec 2026 and its seal becomes executable on 5 Dec 2026 at 20:08:30 UTC. Until it executes the Vault refuses every release from this venue (`NotSealed`, 8016): deposits land, nothing leaves. The plain twin has no such wait.
- **The program changed during the review.** The id was created on 2 Dec holding Harbor's binary so that the 72 hours could start, and Quay replaced it on 3 Dec ([`4shsZdnB…`](https://explorer.solana.com/tx/4shsZdnBqfRSbrcKDKRorR3oGsnhyMNws4TorRq9G7iXVEm3YMzdkZabwyQ7NMqSmMScgtEjiJCNVnmRZYDCUfsz?cluster=devnet)). Someone reviewing a real venue's seal should treat that as a reason to veto: the review is of the program that will be paid through. Here the upgrade key is the team's and can change the program again at any time; a venue that means it gives that key to Floor (`06`).
- **The binary is CI's.** Both ids were upgraded in place on 4 Dec 2026, before the seal became executable, to the Linux x86_64 build CI made of this source (sha256 `7d3f237686fa09f37afa0253c26b5f83e52f67c8c2a3a4315134790000c31321`, 72,648 bytes, from [run 347](https://github.com/shuv-amp/bulkhead/actions/runs/47121617574)'s `programs` artifact: Quay [`56pGJ32a…`](https://explorer.solana.com/tx/56pGJ32aQVB91hYe3poLeQYrZtiNcNj2FesFsRw6BjaJJCGVEbcBsogAJbsphkJ1S1i31M8DrEVqsDYZVNFVrShD?cluster=devnet), the twin [`5gVQgToX…`](https://explorer.solana.com/tx/5gVQgToXJcCNXyTqrg2aYqWhpLQ811TJFLZvG9Dqc4Ri8GjscyAyi6mSrXDb7sB4KeBszM9W5BL5b2mM2eq5JSNZ?cluster=devnet)). Until then they ran a macOS build of 3 Dec (`699772f0…a71cb518`). `quay.mjs check` compares the program's code with a file byte for byte and passed in full after the upgrade, and `scripts/verify-devnet.sh` now includes both ids, so CI's weekly comparison covers them.

`quay.mjs` reads the market and does one step at a time: `plan` (sends nothing), `upgrade`, `init`, `markets`, `twin`, `configs`, `check`. It refuses a binary that is not sBPF v3, is not Quay, was built for another Vault or is larger than the programdata; it refuses the upgrade once the seal is executable unless told `--after-seal`; and it refuses a mainnet RPC. `check` reads both venues' books against what custody holds and simulates eleven forbidden actions, each of which must fail with its own error. `scripts/quay-dryrun.sh` rehearses all of it on a local validator from the state devnet was in, every step twice, with a deposit and a refused withdrawal before the seal; `E2E=1 scripts/check-programs.sh` runs it.

## 13. Not built

- Funding, fees, an order book, more than one collateral mint, more than four positions.
- Transferable positions (`07 §7`, backing transfer).
- A Pyth price inside Quay itself: its prices are its oracle key's. The guardian's watch compares them with Pyth from outside (§6).
