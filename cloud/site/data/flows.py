#!/usr/bin/env python3
"""FIG. 4's data: the daily series of `tools/calibrate.py replay --json`, cut
to what the drawing and its ledger show. Every figure is the replay's own.

    python3 tools/calibrate.py replay --cache usdc-custody.jsonl --json > replay.json
    python3 cloud/site/data/flows.py replay.json > cloud/site/data/flows.json
"""
import json
import sys

r = json.load(open(sys.argv[1]))
strict, loose = r["bounds"]["unknown_unbacked"], r["bounds"]["unknown_backed"]
if len(strict["days"]) != len(loose["days"]):
    raise SystemExit("the two bounds have different day series")
s = lambda v: str(v)  # base units as decimal strings: amounts are u64
out = {
    "source": {
        "account": r["account"], "mint": r["mint"], "decimals": r["decimals"], "owner": r["vault_owner"],
        "first": r["first"], "last": r["last"], "records": r["records"], "history_complete": r["history_complete"],
        "warmup_days": r["warmup_days"], "balance_gaps": r["balance_gaps"], "limits": r["limits"],
        "evidence": "evidence/calibration_2026-12-02.md",
        "commands": [
            "python3 tools/calibrate.py fetch FKcEb4TdPDTRuMnQDpSEPQBcrm15S73xiUD6Qf8ZLUkq --cache usdc-custody.jsonl --rpc \"$RPC\"",
            "python3 tools/calibrate.py replay --cache usdc-custody.jsonl --json > replay.json",
            "python3 cloud/site/data/flows.py replay.json > cloud/site/data/flows.json",
        ],
    },
    "bounds": {
        name: {
            "n_out": b["n_out"], "n_out_req": b["n_out_req"], "v_out": s(b["v_out"]), "v_backed": s(b["v_backed"]),
            "v_unbacked": s(b["v_unbacked"]), "unbacked_req": b["unbacked_req"], "instant": b["instant"],
            "queued": b["queued"], "refused": sum(b["refused"].values()), "n_in": b["n_in"],
        }
        for name, b in (("strict", strict), ("loose", loose))
    },
    # One row a day (the strict bound: unknown owners' payouts unbacked):
    # [date, outflow tx, outflow volume, backed, unbacked, unbacked payouts]
    "days": [[d["date"], d["n_out"], s(d["v_out"]), s(d["v_backed"]), s(d["v_unbacked"]), d["unbacked_req"]] for d in strict["days"]],
    "queued": [dict(q, amount=s(q["amount"]), date=d["date"]) for d in strict["days"] for q in d["queued"]],
}
json.dump(out, sys.stdout, separators=(",", ":"))
sys.stdout.write("\n")
