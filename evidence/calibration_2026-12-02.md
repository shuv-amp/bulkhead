## Calibration replay of a perpetuals venue's USDC custody account (2 Dec 2026)

What `tools/calibrate.py` reports when one real token account's whole history is replayed through Bulkhead's rules: which of its payouts would have been backed, which would have gone through the limiter, and what would have queued. **Label: measured** (public chain data, replayed by the tool). It is a statement about Bulkhead's rules on real flows, not about the venue. No venue has been calibrated as an integrator.

### The account

- Token account `FKcEb4TdPDTRuMnQDpSEPQBcrm15S73xiUD6Qf8ZLUkq`, USDC (mint `EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v`, 6 decimals).
- Its owner (the token authority) is `6ur7v6AXNpnHeEb6xuk7PyezvZ1i5GrgYyWZkNCpzbRz`, an address off the ed25519 curve (a program-derived address) that is itself a 136-byte account owned by the program `EMBERpYNE6ehWmXymZZS2skiFmCa9V5dp14e1iduM5qy` (measured: `getAccountInfo` on the public mainnet RPC and `floor_check.on_curve`, 3 Dec 2026).
- What that program is (reported): the documentation of Phoenix, a Solana perpetuals venue, gives `EMBERpYNE6ehWmXymZZS2skiFmCa9V5dp14e1iduM5qy` as its "Ember program id", says "Ember is the proxy contract between standard Solana USDC and Phoenix collateral" and, of a deposit, "USDC moves from your wallet token account into Ember" (https://docs.phoenix.trade/phoenix/collateral-and-accounts/collateral.md, read 3 Dec 2026). Below, "the account".

### How it was run

```bash
# Fill the cache: every successful transaction of the account, newest first; an interrupted run resumes.
python3 tools/calibrate.py fetch FKcEb4TdPDTRuMnQDpSEPQBcrm15S73xiUD6Qf8ZLUkq --cache usdc-custody.jsonl --rpc "$RPC"
# Replay at the defaults (2% per 1 h, 5% per 24 h, no caps, 6 h minimum delay); the whole history is reported.
python3 tools/calibrate.py replay --cache usdc-custody.jsonl
# Replay at the limits and caps that run suggests (caps in base units).
python3 tools/calibrate.py replay --cache usdc-custody.jsonl --short-bps 419 --long-bps 500 --short-cap 940069406809 --long-cap 1121801201443
# The last 60 days reported, everything before them a warm-up (ledgers and balances only).
python3 tools/calibrate.py replay --cache usdc-custody.jsonl --warmup-days 319.7689
```

- **Period and counts.** 573,585 successful transactions, 2025-11-18 02:08 UTC to 2026-12-02 20:36 UTC (379.8 days); 88,919 failed transactions were listed and skipped. The listing reached the end of the account's history (the endpoint had nothing before slot 380,798,299, and the first transaction starts from a balance of 0), so the tool reports the whole history with no warm-up. The balance chain has 0 gaps: each transaction's balance before equals the previous one's after.
- **To reproduce.** An RPC endpoint that serves the account's full transaction history (this run used a Helius endpoint) and about 574,100 calls: the tool counted 574,095 (`getSignaturesForAddress` and `getTransaction`) over three runs, the last resuming the two before it. A replay takes about 18 s. The cache (177 MB) is not committed; a fetch rebuilds it, with any history after 2 Dec added.
- **Checked.** The three replays above were run again from the same cache on 3 Dec 2026 and printed the same output, byte for byte.

### At the default limits

The two columns are the tool's two bounds: the 1,578 owners first seen being paid, counted unbacked and then backed in full. Below, "the first bound" and "the second".

```text
account          FKcEb4TdPDTRuMnQDpSEPQBcrm15S73xiUD6Qf8ZLUkq (mint EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v, 6 decimals)
cache            573,585 transactions, 2025-11-18 02:08 UTC to 2026-12-02 20:36 UTC (379.8 days); it starts where the account's history does
warm-up          0 days: ledgers and balances only, not reported
reported period  2025-11-18 02:08 UTC to 2026-12-02 20:36 UTC (379.8 days)
balance chain    0 gaps (a transaction's balance before is not the last one's after)
limits           short 200 bps / 3600 s, long 500 bps / 86400 s, caps none, minimum delay 21600 s
unknown owners   1,578 first seen being paid

                                unknown owners unbacked                                             unknown owners backed
inflows                         208,836 tx, 100,454,264.58406                                       208,836 tx, 100,454,264.58406
  with no counterparty          0, 0                                                                0, 0
outflows                        349,001 tx (377,199 payouts), 77,498,770.076                        349,001 tx (377,199 payouts), 77,498,770.076
  with no counterparty          0, 0                                                                0, 0
backed share of outflow volume  81.40%                                                              86.31%
outflow tx fully backed         304,511 (87.25%)                                                    334,817 (95.94%)
unbacked volume                 14,411,800.128197                                                   10,608,000.329363
unbacked payouts                49,313                                                              14,188
  instant                       49,311                                                              14,186
  queued                        2 (to 2 owners)                                                     2 (to 2 owners)
  refused                       0                                                                   0
  largest queue delay           6.00 h                                                              6.00 h
  99th percentile delay         6.00 h                                                              6.00 h
largest unbacked in 3600 s      2.788% (614,440.184162 of 22,036,193.621694, 2026-09-21 21:53 UTC)  2.788% (614,440.184162 of 22,036,193.621694, 2026-09-21 21:53 UTC)
largest unbacked in 86400 s     3.248% (427,229.268195 of 13,153,114.921834, 2026-06-23 13:41 UTC)  3.086% (678,108.765373 of 21,976,668.442868, 2026-09-21 22:39 UTC)
suggested short / long bps      419 / 500                                                           419 / 500
suggested caps                  940,069.406809 / 1,121,801.201443                                   940,069.406809 / 1,121,801.201443
queued under suggested          0                                                                   0
unbacked to PDA owners          3,293,413.297674 (22.85%)                                           1,598,506.413133 (15.07%)

median balance, last 30 days: 22,436,024.028866
largest unbacked recipients (unknown owners unbacked):
  wGR8UcQEBPa5R9UddArsvekxjrZLFeLV3qE3Q41Vx1d        1,382,064.05363  PDA: a multisig or a program's account
  7V3khWndkx94NKJGn4YcEi8VJGufes8sjKvCmMX5VK9h      1,245,230.200543  PDA: a multisig or a program's account
  7yHDgr7PZA1hJy95xBS7nH52qjWM21oeGjTcPNCMCE8F            614,297.32  wallet
  DPBHJibsud64tJk4HiBPyRKXBGh8Ls4MmZjtqeosLzvb        324,122.943138  wallet
  6MVp3kQxafXU1ACktPDtnSM52e4PaSvnZGie9bg9Dr6g        273,951.217177  wallet

assumptions
  - Every payout of the account is one Vault release and every receipt one deposit; the account's balance before each is its real pre-balance.
  - A transaction is one net flow of the account. A payout goes to the owners whose balances of the mint rose in that transaction, largest first, each up to its rise; a receipt is credited to the owners whose balances fell. Whatever no such owner accounts for has no owner: a payout of it is unbacked, a receipt of it credits nobody.
  - An owner is the owner of the counterparty token account as the transaction records it. Funds that pass through an account the owner does not hold (an intermediate account, a router, an exchange's wallet) are credited or paid to that account's owner, not to the person behind it.
  - Backed = min(payout, the owner's net deposit of this mint); only the backed part is debited (docs/03 §4.1). No loans against other collateral, no prices, no imported backing: a single-mint ledger.
  - The unbacked part goes through the reference limiter (reference/bulkhead_ref.py) at the block time, with capacities from min(reference, live balance, low-water balance) as the Vault computes them, floors 0, the queue horizon 7 days, no freezes and no cancellations.
  - A queued payout's delay is its ETA minus its request time. The 99th percentile is by nearest rank.
  - The largest unbacked sum in a window is over (t - W, t], as a share of the capacity base at the window's last payout.
  - Suggested limits: 1.5 times those shares, rounded up to whole bps, never below 200 and 500 bps (docs/07 §4 step 3); caps at the same bps of the time-weighted median balance of the cache's last 30 days (step 4).
  - Owners first seen being paid are 'unknown'. The two bounds count their payouts unbacked, then backed in full.
  - The cache holds the account's whole history, so no deposit is missing: an unknown owner deposited from another owner (another wallet, an exchange, a router) or not at all. The second bound treats each as if it had deposited, from the owner it is paid to, everything it is paid.
```

### At the suggested limits and caps

Nothing queues in either bound; every other line is as at the defaults.

```text
account          FKcEb4TdPDTRuMnQDpSEPQBcrm15S73xiUD6Qf8ZLUkq (mint EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v, 6 decimals)
cache            573,585 transactions, 2025-11-18 02:08 UTC to 2026-12-02 20:36 UTC (379.8 days); it starts where the account's history does
warm-up          0 days: ledgers and balances only, not reported
reported period  2025-11-18 02:08 UTC to 2026-12-02 20:36 UTC (379.8 days)
balance chain    0 gaps (a transaction's balance before is not the last one's after)
limits           short 419 bps / 3600 s, long 500 bps / 86400 s, caps 940,069.406809 / 1,121,801.201443, minimum delay 21600 s
unknown owners   1,578 first seen being paid

                                unknown owners unbacked                                             unknown owners backed
inflows                         208,836 tx, 100,454,264.58406                                       208,836 tx, 100,454,264.58406
  with no counterparty          0, 0                                                                0, 0
outflows                        349,001 tx (377,199 payouts), 77,498,770.076                        349,001 tx (377,199 payouts), 77,498,770.076
  with no counterparty          0, 0                                                                0, 0
backed share of outflow volume  81.40%                                                              86.31%
outflow tx fully backed         304,511 (87.25%)                                                    334,817 (95.94%)
unbacked volume                 14,411,800.128197                                                   10,608,000.329363
unbacked payouts                49,313                                                              14,188
  instant                       49,313                                                              14,188
  queued                        0 (to 0 owners)                                                     0 (to 0 owners)
  refused                       0                                                                   0
  largest queue delay           -                                                                   -
  99th percentile delay         -                                                                   -
largest unbacked in 3600 s      2.788% (614,440.184162 of 22,036,193.621694, 2026-09-21 21:53 UTC)  2.788% (614,440.184162 of 22,036,193.621694, 2026-09-21 21:53 UTC)
largest unbacked in 86400 s     3.248% (427,229.268195 of 13,153,114.921834, 2026-06-23 13:41 UTC)  3.086% (678,108.765373 of 21,976,668.442868, 2026-09-21 22:39 UTC)
suggested short / long bps      419 / 500                                                           419 / 500
suggested caps                  940,069.406809 / 1,121,801.201443                                   940,069.406809 / 1,121,801.201443
queued under suggested          0                                                                   0
unbacked to PDA owners          3,293,413.297674 (22.85%)                                           1,598,506.413133 (15.07%)

median balance, last 30 days: 22,436,024.028866
largest unbacked recipients (unknown owners unbacked):
  wGR8UcQEBPa5R9UddArsvekxjrZLFeLV3qE3Q41Vx1d        1,382,064.05363  PDA: a multisig or a program's account
  7V3khWndkx94NKJGn4YcEi8VJGufes8sjKvCmMX5VK9h      1,245,230.200543  PDA: a multisig or a program's account
  7yHDgr7PZA1hJy95xBS7nH52qjWM21oeGjTcPNCMCE8F            614,297.32  wallet
  DPBHJibsud64tJk4HiBPyRKXBGh8Ls4MmZjtqeosLzvb        324,122.943138  wallet
  6MVp3kQxafXU1ACktPDtnSM52e4PaSvnZGie9bg9Dr6g        273,951.217177  wallet

assumptions
  - Every payout of the account is one Vault release and every receipt one deposit; the account's balance before each is its real pre-balance.
  - A transaction is one net flow of the account. A payout goes to the owners whose balances of the mint rose in that transaction, largest first, each up to its rise; a receipt is credited to the owners whose balances fell. Whatever no such owner accounts for has no owner: a payout of it is unbacked, a receipt of it credits nobody.
  - An owner is the owner of the counterparty token account as the transaction records it. Funds that pass through an account the owner does not hold (an intermediate account, a router, an exchange's wallet) are credited or paid to that account's owner, not to the person behind it.
  - Backed = min(payout, the owner's net deposit of this mint); only the backed part is debited (docs/03 §4.1). No loans against other collateral, no prices, no imported backing: a single-mint ledger.
  - The unbacked part goes through the reference limiter (reference/bulkhead_ref.py) at the block time, with capacities from min(reference, live balance, low-water balance) as the Vault computes them, floors 0, the queue horizon 7 days, no freezes and no cancellations.
  - A queued payout's delay is its ETA minus its request time. The 99th percentile is by nearest rank.
  - The largest unbacked sum in a window is over (t - W, t], as a share of the capacity base at the window's last payout.
  - Suggested limits: 1.5 times those shares, rounded up to whole bps, never below 200 and 500 bps (docs/07 §4 step 3); caps at the same bps of the time-weighted median balance of the cache's last 30 days (step 4).
  - Owners first seen being paid are 'unknown'. The two bounds count their payouts unbacked, then backed in full.
  - The cache holds the account's whole history, so no deposit is missing: an unknown owner deposited from another owner (another wallet, an exchange, a router) or not at all. The second bound treats each as if it had deposited, from the owner it is paid to, everything it is paid.
```

### The two payouts that queue at the defaults

Listed by a separate pass over the cache (the tool counts them but does not list them); the same two in both bounds:

```text
unknown owners unbacked
  2026-03-17 16:47 UTC  unbacked 20,281.40 USDC, burst C_s 17,278.74, C_l 43,196.85, delay 6.00 h, payout 40,326.34, to ['NMnh1gSaTYLhZjadfJ5haaj4wGSVRnTGk1gXjTgMpfe'], sig 3gpLfFnwYaCkyuC99gc9rKnJecDvxFQ1cHVTdrq3yemCXGrP5iHKLowHZ45BEAoCey5wW6ZJskvrm2kYDs4STMUT
  2026-09-21 20:53 UTC  unbacked 614,297.32 USDC, burst C_s 446,563.65, C_l 1,116,409.13, delay 6.00 h, payout 812,297.32, to ['7yHDgr7PZA1hJy95xBS7nH52qjWM21oeGjTcPNCMCE8F'], sig 3bDDRDNQJNZMrxsSnAfZ8AUutKaYDmPWufMFWiceSGGdA18LYtFePjnV6oGho39w5kwD5Svt9SLyphTX7k35UJhP
unknown owners backed
  2026-03-17 16:47 UTC  unbacked 20,281.40 USDC, burst C_s 17,278.74, C_l 43,196.85, delay 6.00 h, payout 40,326.34, to ['NMnh1gSaTYLhZjadfJ5haaj4wGSVRnTGk1gXjTgMpfe'], sig 3gpLfFnwYaCkyuC99gc9rKnJecDvxFQ1cHVTdrq3yemCXGrP5iHKLowHZ45BEAoCey5wW6ZJskvrm2kYDs4STMUT
  2026-09-21 20:53 UTC  unbacked 614,297.32 USDC, burst C_s 446,563.65, C_l 1,116,409.13, delay 6.00 h, payout 812,297.32, to ['7yHDgr7PZA1hJy95xBS7nH52qjWM21oeGjTcPNCMCE8F'], sig 3bDDRDNQJNZMrxsSnAfZ8AUutKaYDmPWufMFWiceSGGdA18LYtFePjnV6oGho39w5kwD5Svt9SLyphTX7k35UJhP
```

Both wait the 6-hour minimum delay; neither is refused. Of 349,001 outflow transactions, these 2 would have waited.

### The last 60 days, with the earlier history as warm-up

```text
account          FKcEb4TdPDTRuMnQDpSEPQBcrm15S73xiUD6Qf8ZLUkq (mint EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v, 6 decimals)
cache            573,585 transactions, 2025-11-18 02:08 UTC to 2026-12-02 20:36 UTC (379.8 days); it starts where the account's history does
warm-up          319.7689 days: ledgers and balances only, not reported
reported period  2026-10-03 20:36 UTC to 2026-12-02 20:36 UTC (60.0 days)
balance chain    0 gaps (a transaction's balance before is not the last one's after)
limits           short 200 bps / 3600 s, long 500 bps / 86400 s, caps none, minimum delay 21600 s
unknown owners   1,578 first seen being paid

                                unknown owners unbacked                                             unknown owners backed
inflows                         54,101 tx, 27,618,017.270431                                        54,101 tx, 27,618,017.270431
  with no counterparty          0, 0                                                                0, 0
outflows                        37,662 tx (42,485 payouts), 26,479,082.429297                       37,662 tx (42,485 payouts), 26,479,082.429297
  with no counterparty          0, 0                                                                0, 0
backed share of outflow volume  84.83%                                                              88.61%
outflow tx fully backed         31,631 (83.99%)                                                     34,264 (90.98%)
unbacked volume                 4,015,878.47758                                                     3,015,411.394244
unbacked payouts                6,456                                                               3,398
  instant                       6,456                                                               3,398
  queued                        0 (to 0 owners)                                                     0 (to 0 owners)
  refused                       0                                                                   0
  largest queue delay           -                                                                   -
  99th percentile delay         -                                                                   -
largest unbacked in 3600 s      1.281% (285,456.049894 of 22,284,124.655616, 2026-10-30 21:28 UTC)  1.098% (250,307.709594 of 22,800,425.986165, 2026-10-30 17:34 UTC)
largest unbacked in 86400 s     3.006% (678,229.87784 of 22,564,092.891706, 2026-10-30 20:47 UTC)   1.780% (401,418.24118 of 22,557,427.526875, 2026-10-30 19:31 UTC)
suggested short / long bps      200 / 500                                                           200 / 500
suggested caps                  448,720.480577 / 1,121,801.201443                                   448,720.480577 / 1,121,801.201443
queued under suggested          0                                                                   0
unbacked to PDA owners          527,791.917018 (13.14%)                                             13,867.36996 (0.46%)
```

Nothing queues at the defaults, and the limits the `docs/07 §4` rule suggests are the defaults themselves (200 / 500 bps).

### The same 60 days without the earlier history

A cache cut to the transactions from 2026-10-03 20:36 UTC on (95,368 of them), replayed with no warm-up, so that every owner who deposited before that date and is paid after it is unknown (3 Dec 2026):

```bash
python3 -c "import json,sys; cut=1796243760-60*86400; [sys.stdout.write(l) for l in open('usdc-custody.jsonl') if (lambda d: d.get('header') or (d.get('time') is not None and d['time']>=cut))(json.loads(l))]" > last60.jsonl
python3 tools/calibrate.py replay --cache last60.jsonl --warmup-days 0
```

| | Whole history, last 60 days reported | The last 60 days alone |
|---|---|---|
| Unknown owners | 1,578 | 1,866 |
| Backed share of outflow volume (the two bounds) | 84.83% to 88.61% | 69.07% to 90.18% |
| Queued at the defaults (the two bounds) | 0 and 0 | 2 and 0 |
| Suggested short / long bps (first bound) | 200 / 500 | 425 / 579 |

On partial history the bounds are far apart, and the first counts as unbacked the own deposits of everyone who deposited before the cut. That is why the tool prints both bounds, and why, on a cache that does not reach the account's first transaction, it uses a 7-day warm-up by default.

### Assumptions and caveats

The tool prints its assumptions with every run (above). In addition:

- **Profit is unbacked by design.** A payout beyond what its owner deposited from the same address is unbacked, whatever it is. The replay cannot tell realised profit from funds deposited from another wallet, an exchange or a router: both are unbacked. From the same separate pass over the cache: 1,270 owners were paid who never deposited from the address they were paid to (2,696,547 USDC, 3.48% of payout volume), and payouts beyond each owner's lifetime deposits sum to 12,723,497 USDC (16.42%).
- **A share of the unbacked volume went to program-owned addresses**: 3,293,413 USDC (22.85%) in the first bound, 1,598,506 (15.07%) in the second. The two largest unbacked recipients, `wGR8UcQEBPa5R9UddArsvekxjrZLFeLV3qE3Q41Vx1d` and `7V3khWndkx94NKJGn4YcEi8VJGufes8sjKvCmMX5VK9h`, are such addresses ("PDA: a multisig or a program's account", as the tool prints).
- **One transaction is one net flow.** A transaction that pays and receives is counted by its net change; 20,078 payout transactions had more than one recipient (6,918,998 USDC), divided among them as the tool's assumptions say.
- **A payment path that pays later, from another transaction, would be misread.** The 200 largest payouts (2026-03-24 to 2026-12-01, each 50,000 USDC or more) were read again (201 RPC calls): in 191 (25,608,560 USDC) the recipient signed the payout transaction itself; in 9 (1,595,458 USDC) it did not. This is a sample of 200, not a proof about the rest.
- **Small payouts.** Of the first bound's 49,313 unbacked payouts, 16,387 were of at most 0.01 USDC (42.41 USDC in all); 273 of 10,000 USDC or more carry 8,930,833 of its 14,411,800.
- **A replay is not an integration.** No freezes, no cancellations, no prices, no loans: a single-mint ledger in which each owner's backing is its net deposit of USDC. An integration would also change how funds move (each deposit signed by its owner, `docs/07 §2`).
