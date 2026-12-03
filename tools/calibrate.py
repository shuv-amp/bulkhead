#!/usr/bin/env python3
"""calibrate: if this token account had been a Bulkhead vault, what would its users have noticed?

    python3 tools/calibrate.py fetch <token-account> --cache FILE.jsonl [--rpc URL]
                                     [--since YYYY-MM-DD | --max N] [--allow-private-rpc]
    python3 tools/calibrate.py replay --cache FILE.jsonl [--short-bps 200 --short-window 3600
                                     --long-bps 500 --long-window 86400 --short-cap N --long-cap N
                                     --min-delay 21600] [--warmup-days D] [--json]
    python3 tools/calibrate.py --self-test

The calibration of docs/07 §4, run on a token account's real history.

`fetch` pages `getSignaturesForAddress` backwards and reduces each successful
transaction (`getTransaction`, jsonParsed) to one line of the cache: its slot,
position in the block, block time and signature, the account's balance before
and after, and every other token account of the same mint whose balance moved,
with its owner. Lines are appended as they arrive; a re-run lists again from
the newest signature and fetches only what the cache does not hold, so an
interrupted fetch resumes and new history is added. The RPC URL comes from
--rpc or $SOLANA_RPC; one whose host resolves to a non-public address is
refused unless --allow-private-rpc (floor_check's rule), and messages name its
host only: providers put API keys in the query string or the path.

`replay` orders the cache by slot and position, keeps a ledger of each owner's
net deposit, and sends every payout through the reference limiter
(reference/bulkhead_ref.py) as the Vault's `release` does: the part up to the
recipient owner's net deposit is backed, the rest is unbacked and is limited,
with capacities from the account's own balance history (the reference
balance, the live balance and the low-water balance, docs/03 §3). It reports
what queued, the largest unbacked share of the base over the two windows
(docs/07 §4 step 2), the limits that rule suggests, and what would queue under
them. Every assumption is printed with the numbers.

Standard library only.
"""
from __future__ import annotations

import argparse
import collections
import datetime
import http.client
import json
import os
import random
import re
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor, as_completed
from fractions import Fraction
from math import ceil

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.join(HERE, "..", "reference"))
import bulkhead_ref as ref  # noqa: E402
import floor_check as fc  # noqa: E402

DEFAULTS = {"short_bps": 200, "short_window": 3_600, "long_bps": 500, "long_window": 86_400,
            "short_cap": 0, "long_cap": 0, "min_delay": 21_600}
QUEUE_HORIZON_S = 604_800      # the program's constant (docs/03 §1): a ticket further out is refused
CAP_WINDOW_S = 30 * 86_400     # docs/07 §4 step 4: the vault's honest size, its 30-day median balance
DEFAULT_WARMUP_DAYS = 7
PAGE = 1_000                   # getSignaturesForAddress's largest page


def note(msg: str) -> None:
    print(msg, file=sys.stderr, flush=True)


def address(s: str) -> str:
    """An address as given, once it decodes to exactly 32 bytes."""
    try:
        raw = fc.b58decode(s)
    except ValueError as e:
        raise SystemExit(f"calibrate: {e}")
    if len(raw) != 32:
        raise SystemExit(f"calibrate: {s!r} decodes to {len(raw)} bytes, not the 32 of an address")
    return s


# --- RPC ----------------------------------------------------------------------
def host_of(url: str) -> str:
    """scheme://host[:port] and nothing else: no credentials, path or query,
    which is where providers put API keys."""
    parts = urllib.parse.urlsplit(url)
    return f"{parts.scheme}://{parts.netloc.rpartition('@')[2]}"


def check_rpc(url: str, allow_private: bool = False, resolver=fc.resolve) -> str:
    """floor_check's rule (http(s) only, every address the host resolves to
    public unless allowed), judged on the host alone so that its refusals
    cannot quote a key."""
    try:
        fc.rpc_url(host_of(url), allow_private, resolver)
    except SystemExit as e:
        raise SystemExit(str(e).replace("floor_check:", "calibrate:", 1))
    return url


class RpcError(Exception):
    """An error the node answered with, which a retry will not change."""

    def __init__(self, method: str, code, message: str):
        super().__init__(f"{method}: {code} {message}")
        self.code, self.message = code, message


# JSON-RPC errors a node gives when busy or behind: worth another try.
RETRY_CODES = {-32005, -32429, -32603, -32000, -32001, -32002, -32003}


class Client:
    """JSON-RPC over urllib, paced to `rate` calls a second across threads,
    retrying 429s, 5xx and transport failures with backoff. Every attempt is
    counted, since every attempt is billed. `post` and `sleep` are replaceable
    so the self-test runs without a network."""

    def __init__(self, url: str, rate: float = 40.0, tries: int = 8, post=None, sleep=time.sleep):
        self.url, self.host = url, host_of(url)
        self.secrets = [s for s in (urllib.parse.urlsplit(url).query, urllib.parse.urlsplit(url).path.strip("/"),
                                    urllib.parse.urlsplit(url).netloc.rpartition("@")[0]) if len(s) > 3]
        self.post = post or self._post
        self.sleep, self.tries = sleep, tries
        self.interval = 1.0 / rate if rate > 0 else 0.0
        self.lock = threading.Lock()
        self.next_at = 0.0
        self.calls = collections.Counter()
        self.max_version = 0

    def scrub(self, text: str) -> str:
        """A message with the URL's path, query and credentials taken out."""
        text = text.replace(self.url, self.host)
        for s in self.secrets:
            text = text.replace(s, "…")
        return text

    def _post(self, body: bytes):
        req = urllib.request.Request(self.url, body, {"content-type": "application/json", "user-agent": "bulkhead-calibrate"})
        with fc.OPENER.open(req, timeout=60) as r:
            return json.loads(r.read())

    def _pace(self, n: int = 1) -> None:
        with self.lock:
            now = time.monotonic()
            wait = self.next_at - now
            self.next_at = max(now, self.next_at) + self.interval * n
        if wait > 0:
            self.sleep(wait)

    def call(self, method: str, params: list):
        out = self.batch(method, [params], single=True)[0]
        if isinstance(out, RpcError):
            raise out
        return out

    def batch(self, method: str, params_list: list, single: bool = False) -> list:
        """Each call's result, or the RpcError the node answered it with, in
        order. The calls go in one JSON-RPC batch (one request unless
        `single`), and each is still paced and counted as a call: a batch
        saves round trips, not calls. Calls answered as busy are sent again,
        without the rest."""
        results = [None] * len(params_list)
        pending, delay, reason = list(range(len(params_list))), 0.5, ""
        for _ in range(self.tries):
            self._pace(len(pending))
            with self.lock:
                self.calls[method] += len(pending)
            reqs = [{"jsonrpc": "2.0", "id": i, "method": method, "params": params_list[i]} for i in pending]
            wait = None
            try:
                out = self.post(json.dumps(reqs[0] if single else reqs).encode())
            except urllib.error.HTTPError as e:
                # Only the status: a refused redirect's message names its target.
                reason = f"HTTP {e.code}"
                if e.code != 429 and e.code < 500:
                    raise SystemExit(f"calibrate: {method} failed against {self.host}: {reason}")
                after = e.headers.get("retry-after") if e.headers is not None else None
                wait = float(after) if after and after.isdigit() else None
            except (urllib.error.URLError, http.client.HTTPException, OSError, ValueError) as e:
                reason = self.scrub(f"{type(e).__name__}: {e}")
            else:
                answers = [out] if single else out
                if not isinstance(answers, list) or not all(isinstance(x, dict) and ("result" in x or "error" in x) for x in answers):
                    if isinstance(out, dict) and "error" in out:
                        raise SystemExit(f"calibrate: {self.host} refused a batch of {method}: "
                                         f"{self.scrub(str(out['error']))[:200]}; --batch 1 sends calls one at a time")
                    raise SystemExit(f"calibrate: {method}: {self.host} did not answer JSON-RPC")
                by_id = {pending[0]: answers[0]} if single else {x.get("id"): x for x in answers}
                still = []
                for i in pending:
                    x = by_id.get(i)
                    if x is None:
                        still.append(i)
                        reason = "a call missing from the batch's answer"
                    elif "error" not in x:
                        results[i] = x["result"]
                    else:
                        err = x["error"] if isinstance(x["error"], dict) else {"message": str(x["error"])}
                        code, message = err.get("code"), self.scrub(str(err.get("message", "")))
                        if code in RETRY_CODES or "rate limit" in message.lower():
                            still.append(i)
                            reason = f"{code} {message}"
                        else:
                            results[i] = RpcError(method, code, message)
                pending = still
                if not pending:
                    return results
            self.sleep(wait if wait is not None else delay * (1 + random.random() / 2))
            delay = min(delay * 2, 30.0)
        raise SystemExit(f"calibrate: {method} failed against {self.host} after {self.tries} tries: {reason}")

    def transactions(self, sigs: list) -> list:
        """getTransaction (jsonParsed) for each signature, None where the node
        does not have it. A node that refuses a transaction for its version
        names the version it needs; every later call asks for that."""
        out, todo = [None] * len(sigs), list(range(len(sigs)))
        while todo:
            v = self.max_version
            cfg = {"encoding": "jsonParsed", "commitment": "finalized", "maxSupportedTransactionVersion": v}
            answers = self.batch("getTransaction", [[sigs[i], cfg] for i in todo], single=len(todo) == 1)
            again = []
            for i, r in zip(todo, answers):
                if not isinstance(r, RpcError):
                    out[i] = r
                    continue
                m = re.search(r'maxSupportedTransactionVersion"?\s*:\s*(\d+)', r.message)
                if r.code == -32015 and m and int(m.group(1)) > v:
                    with self.lock:
                        self.max_version = max(self.max_version, int(m.group(1)))
                    again.append(i)
                elif r.code not in (-32004, -32007, -32009, -32011):   # those: the node does not have it
                    raise SystemExit(f"calibrate: {sigs[i]}: {r}")
            todo = again
        return out


# --- One transaction, reduced ---------------------------------------------------
def reduce(tx, account: str, mint: str | None = None):
    """The cache line for one transaction, or None for a failed one (it moved
    nothing). The account's balance before and after, and every other token
    account of the same mint whose balance moved: [owner, delta, account]."""
    meta = tx.get("meta") or {}
    if meta.get("err") is not None:
        return None
    keys = [k["pubkey"] if isinstance(k, dict) else k for k in tx["transaction"]["message"]["accountKeys"]]
    raw = tx["transaction"]["message"]["accountKeys"]
    if not any(isinstance(k, dict) and "source" in k for k in raw):
        # Without jsonParsed's `source`, keys loaded from lookup tables are listed apart.
        loaded = meta.get("loadedAddresses") or {}
        keys += loaded.get("writable", []) + loaded.get("readonly", [])
    side = {}
    for name in ("preTokenBalances", "postTokenBalances"):
        side[name] = {}
        for b in meta.get(name) or []:
            side[name][keys[b["accountIndex"]]] = (b["mint"], b.get("owner"), int(b["uiTokenAmount"]["amount"]))
    pre_b, post_b = side["preTokenBalances"], side["postTokenBalances"]
    mine = pre_b.get(account) or post_b.get(account)
    rec = {"slot": tx["slot"], "time": tx.get("blockTime"), "sig": tx["transaction"]["signatures"][0]}
    if tx.get("transactionIndex") is not None:
        rec["index"] = tx["transactionIndex"]
    if mine is None:
        rec["pre"] = rec["post"] = None          # listed, but not as a token account: nothing moved
        return rec
    if mint is not None and mine[0] != mint:
        raise SystemExit(f"calibrate: {rec['sig']}: {account} holds {mine[0]} here, not {mint}")
    rec["pre"] = pre_b[account][2] if account in pre_b else 0     # created in this transaction
    rec["post"] = post_b[account][2] if account in post_b else 0  # closed in this transaction
    cp = []
    for acct in sorted(set(pre_b) | set(post_b)):
        if acct == account:
            continue
        entry = pre_b.get(acct) or post_b.get(acct)
        if entry[0] != mine[0]:
            continue
        delta = (post_b[acct][2] if acct in post_b else 0) - (pre_b[acct][2] if acct in pre_b else 0)
        if delta:
            owner = (post_b.get(acct) or pre_b.get(acct))[1]
            cp.append([owner or acct, delta, acct])
    if cp:
        rec["cp"] = cp
    return rec


# --- The cache ------------------------------------------------------------------
def read_cache(path: str):
    """(header, entries). A last line cut short by an interrupted write is
    skipped; a bad line anywhere else is an error."""
    header, entries = None, []
    if not os.path.exists(path):
        return header, entries
    with open(path) as f:
        lines = f.read().split("\n")
    for i, line in enumerate(lines):
        if not line.strip():
            continue
        try:
            e = json.loads(line)
        except ValueError:
            if i >= len(lines) - 2:
                note(f"calibrate: {path}: the last line is incomplete (an interrupted write); it is ignored")
                continue
            raise SystemExit(f"calibrate: {path}:{i + 1}: not a JSON line")
        if "header" in e:
            header = e
            continue
        if e.get("cp"):
            # Owners and accounts recur across thousands of lines: one copy each.
            e["cp"] = [(sys.intern(o), d, sys.intern(a)) for o, d, a in e["cp"]]
        entries.append(e)
    return header, entries


class Cache:
    def __init__(self, path: str):
        self.path = path
        self.lock = threading.Lock()
        if os.path.exists(path) and os.path.getsize(path):
            # An interrupted write leaves part of a line at the end: it is cut
            # off, so every line of the cache stays whole.
            with open(path, "rb+") as f:
                data = f.read()
                if not data.endswith(b"\n"):
                    f.truncate(data.rfind(b"\n") + 1)

    def append(self, entry: dict) -> None:
        with self.lock, open(self.path, "a") as f:
            f.write(json.dumps(entry, separators=(",", ":")) + "\n")


def token_account(client: Client, account: str):
    """(mint, owner, decimals) of a token account, or None when it no longer exists."""
    v = client.call("getAccountInfo", [account, {"encoding": "jsonParsed"}])["value"]
    if v is None:
        return None
    data = v.get("data")
    if not isinstance(data, dict) or data.get("parsed", {}).get("type") != "account":
        raise SystemExit(f"calibrate: {account} is not a token account (owner program {v.get('owner')})")
    info = data["parsed"]["info"]
    return info["mint"], info["owner"], info["tokenAmount"]["decimals"]


def fetch(account: str, path: str, client: Client, since: int | None = None, max_n: int | None = None,
          workers: int = 4, page: int = PAGE, batch: int = 20, log=note) -> dict:
    """Fill the cache with every successful transaction of `account` back to
    `since` (unix seconds) or the newest `max_n`, or to the start of what the
    endpoint keeps. Returns counts."""
    header, entries = read_cache(path)
    known = {e["sig"] for e in entries}
    cache = Cache(path)
    if header is None:
        info = token_account(client, account)
        header = {"header": 1, "account": account, "mint": info and info[0], "owner": info and info[1],
                  "decimals": info and info[2]}
        cache.append(header)
    elif header["account"] != account:
        raise SystemExit(f"calibrate: {path} holds the history of {header['account']}, not {account}")
    counts = collections.Counter(cached=len(known))
    before, oldest, cut = None, None, False
    pool = ThreadPoolExecutor(max_workers=workers)
    try:
        while not cut:
            params = {"limit": page}
            if before:
                params["before"] = before
            listed = client.call("getSignaturesForAddress", [account, params])
            if not listed:
                break
            todo = []
            for e in listed:
                if since is not None and e.get("blockTime") is not None and e["blockTime"] < since:
                    cut = True
                    break
                if e.get("err") is not None:
                    counts["failed"] += 1    # a failed transaction moves no tokens: not fetched
                    continue
                if max_n is not None and counts["considered"] >= max_n:
                    cut = True
                    break
                counts["considered"] += 1
                if e["signature"] not in known:
                    todo.append(e)
            chunks = [todo[i:i + batch] for i in range(0, len(todo), batch)]
            futures = {pool.submit(client.transactions, [e["signature"] for e in c]): c for c in chunks}
            done = (pair for f in as_completed(futures) for pair in zip(futures[f], f.result()))
            for e, tx in done:
                if tx is None:
                    rec = {"sig": e["signature"], "slot": e["slot"], "missing": True}
                    counts["missing"] += 1
                else:
                    rec = reduce(tx, account, header.get("mint"))
                    if rec is None:      # failed after all (the listing said otherwise)
                        rec = {"sig": e["signature"], "slot": e["slot"], "failed": True}
                    elif rec.get("index") is None and e.get("transactionIndex") is not None:
                        rec["index"] = e["transactionIndex"]
                    counts["fetched"] += 1
                cache.append(rec)
                known.add(rec["sig"])
            before, oldest = listed[-1]["signature"], listed[-1]
            when = oldest.get("blockTime")
            log(f"listed back to slot {oldest['slot']:,}"
                f"{' (' + utc(when) + ')' if when else ''}: {counts['considered']:,} successful, "
                f"{counts['fetched']:,} fetched this run, {sum(client.calls.values()):,} RPC calls")
    except BaseException:
        pool.shutdown(wait=False, cancel_futures=True)
        log(f"calibrate: stopped; {path} keeps every transaction fetched so far, and a re-run resumes from it")
        raise
    pool.shutdown()
    if not cut:
        # An empty page: the endpoint has nothing older. Recorded, so a replay
        # knows whether the cache starts where the account's history does.
        where = f"slot {oldest['slot']:,}" if oldest else "the newest signature"
        log(f"the endpoint has no history of {account} before {where}: that is the start of its history, "
            "or of what this endpoint keeps")
        if oldest is not None:
            cache.append({"sig": oldest["signature"], "slot": oldest["slot"], "end": True})
        counts["reached_end"] = 1
    counts["calls"] = sum(client.calls.values())
    return dict(counts)


def utc(t) -> str:
    return datetime.datetime.fromtimestamp(t, datetime.timezone.utc).strftime("%Y-%m-%d %H:%M UTC")


# --- Replay ---------------------------------------------------------------------
def ordered(records: list) -> list:
    """Records in chain order: by slot, then by position in the block. Where
    the position is unknown, the records of a slot are chained by balance
    (each one's balance before is the last one's after), then by signature."""
    by_slot = collections.defaultdict(list)
    for r in records:
        by_slot[r["slot"]].append(r)
    out, last = [], None
    for slot in sorted(by_slot):
        group = by_slot[slot]
        if all(r.get("index") is not None for r in group):
            group = sorted(group, key=lambda r: (r["index"], r["sig"]))
        else:
            rest, group = sorted(group, key=lambda r: r["sig"]), []
            while rest:
                nxt = next((r for r in rest if r["pre"] is not None and r["pre"] == last), rest[0])
                rest.remove(nxt)
                group.append(nxt)
                last = nxt["post"] if nxt["post"] is not None else last
        out += group
        for r in group:
            if r["post"] is not None:
                last = r["post"]
    return out


def flows(rec: dict) -> list:
    """The transaction as payments: (kind, owner, amount). One transaction is
    one net flow of the account. An outflow is shared among the owners whose
    balances rose, largest first, each up to its own rise; an inflow among the
    owners whose balances fell. What no counterparty accounts for has owner None."""
    pre, post = rec.get("pre"), rec.get("post")
    if pre is None or post is None or pre == post:
        return []
    kind, need = ("in", post - pre) if post > pre else ("out", pre - post)
    sign = -1 if kind == "in" else 1
    by_owner = collections.Counter()
    for owner, delta, _acct in rec.get("cp", []):
        by_owner[owner] += delta
    parts = []
    for owner, d in sorted(by_owner.items(), key=lambda kv: (-sign * kv[1], kv[0])):
        if need == 0 or sign * d <= 0:
            continue
        take = min(sign * d, need)
        parts.append((kind, owner, take))
        need -= take
    if need:
        parts.append((kind, None, need))
    return parts


def unknown_owners(recs: list) -> set:
    """Owners first seen being paid: what they deposited, if anything, was
    deposited before the cache begins."""
    first = {}
    for r in recs:
        for kind, owner, _ in flows(r):
            if owner is not None:
                first.setdefault(owner, kind)
    return {o for o, k in first.items() if k == "out"}


class Touch:
    """The Vault's reference and low-water balances, updated by the reference
    model's own functions on every deposit and release (`touch_reference`)."""

    def __init__(self):
        self.ref, self.last, self.init = 0, 0, False
        self.low = (0, 0, 0)

    def touch(self, balance: int, t: int) -> int:
        """Touch with the balance before the operation; returns the capacity base."""
        self.low = ref.window_low_touch(*self.low, balance, t, self.init)
        self.ref = ref.ema_update(self.ref, self.last, balance, t, self.init)
        self.last = max(self.last, t) if self.init else t
        self.init = True
        return min(self.ref, balance, self.low[0], self.low[1])


def run(recs: list, limits: dict, report_from: int, optimistic: bool, unknown: set) -> dict:
    """One pass over the ordered records. Before `report_from` (the warm-up)
    only the ledger and the balances move. With `optimistic`, payouts to
    `unknown` owners are counted backed in full."""
    lim = ref.Limiter(1, limits["short_window"] * 1000, 1, limits["long_window"] * 1000,
                      limits["min_delay"] * 1000, QUEUE_HORIZON_S * 1000)
    bal = Touch()
    ledger = collections.Counter()
    s = collections.Counter()
    events, delays, refused = [], [], collections.Counter()
    by_owner, queued_owners = collections.Counter(), set()
    days = {}  # UTC day number -> that day's reported flows (`day_record`)
    for r in recs:
        t, parts = r.get("time"), flows(r)
        if not parts:
            continue
        if t is None:
            s["undated"] += 1
            continue
        reported = t >= report_from
        balance = r["pre"]
        tx_unbacked = 0
        day = days.setdefault(t // 86_400, day_record(t // 86_400)) if reported else None
        for kind, owner, amount in parts:
            base = bal.touch(balance, t)
            if kind == "in":
                if owner is not None:
                    ledger[owner] += amount
                balance += amount
                if reported:
                    s["v_in"] += amount
                    day["v_in"] += amount
                    if owner is None:
                        s["n_in_unattributed"], s["v_in_unattributed"] = s["n_in_unattributed"] + 1, s["v_in_unattributed"] + amount
                continue
            held = max(ledger[owner], 0) if owner is not None else 0
            backed = min(amount, held)
            if optimistic and owner in unknown:
                backed = amount          # as if they had deposited it before the cache began
            # Only the backed part is debited: unbacked payouts never touch the
            # ledger (docs/03 §4.1).
            if owner is not None:
                ledger[owner] -= min(backed, held)
            unbacked = amount - backed
            balance -= amount
            if not reported:
                continue
            s["n_out_req"] += 1
            s["v_out"] += amount
            s["v_backed"] += backed
            s["v_unbacked"] += unbacked
            day["v_out"] += amount
            day["v_backed"] += backed
            day["v_unbacked"] += unbacked
            if owner is None:
                s["n_out_unattributed"], s["v_out_unattributed"] = s["n_out_unattributed"] + 1, s["v_out_unattributed"] + amount
            tx_unbacked += unbacked
            if unbacked == 0:
                continue
            by_owner[owner] += unbacked
            events.append((t, unbacked, base))
            day["unbacked_req"] += 1
            lim.c1 = ref.capacity_from_ref(base, limits["short_bps"], 0, limits["short_cap"])
            lim.c2 = ref.capacity_from_ref(base, limits["long_bps"], 0, limits["long_cap"])
            out = lim.request(t * 1000, unbacked, 0)
            if out[0] == "I":
                s["instant"] += 1
            elif out[0] == "Q":
                s["queued"] += 1
                delays.append(out[1] - t * 1000)
                queued_owners.add(owner)
                day["queued"].append({"t": t, "amount": unbacked, "delay_s": (out[1] - t * 1000) / 1000, "sig": r["sig"]})
            else:
                refused[out[1]] += 1
                day["refused"] += 1
        if reported:
            if parts[0][0] == "in":
                s["n_in"] += 1
                day["n_in"] += 1
            else:
                s["n_out"] += 1
                s["n_out_fully_backed"] += tx_unbacked == 0
                day["n_out"] += 1
    s["unbacked_req"] = len(events)
    s["queued_owners"] = len(queued_owners)
    return {"s": s, "events": events, "delays": sorted(delays), "refused": refused, "by_owner": by_owner, "days": days}


def day_record(n: int) -> dict:
    """One UTC day of the report: transactions in and out, the volumes (out:
    backed and unbacked), the unbacked payouts and the queued ones, each with
    its time, amount, delay and transaction."""
    date = datetime.datetime.fromtimestamp(n * 86_400, datetime.timezone.utc).strftime("%Y-%m-%d")
    return {"date": date, "n_in": 0, "v_in": 0, "n_out": 0, "v_out": 0, "v_backed": 0, "v_unbacked": 0,
            "unbacked_req": 0, "queued": [], "refused": 0}


def day_series(days: dict, report_from: int, last: int) -> list:
    """Every UTC day from the report's first to the cache's last, in order; a
    day with no flow is all zeros."""
    return [days.get(n) or day_record(n) for n in range(report_from // 86_400, last // 86_400 + 1)]


def window_max(events: list, window_s: int):
    """The window (t − W, t] whose unbacked sum is the largest share of the
    capacity base at its last payout: (share, sum, base, t), or None. Windows
    whose base was 0 are skipped (the lane was shut)."""
    ev = sorted(events, key=lambda e: e[0])
    best, lo, total, i = None, 0, 0, 0
    while i < len(ev):
        t, j = ev[i][0], i
        while j < len(ev) and ev[j][0] == t:
            total += ev[j][1]
            j += 1
        while ev[lo][0] <= t - window_s:
            total -= ev[lo][1]
            lo += 1
        base = ev[j - 1][2]
        if base > 0 and (best is None or Fraction(total, base) > best[0]):
            best = (Fraction(total, base), total, base, t)
        i = j
    return best


def nearest_rank(sorted_values: list, p: int):
    """The p-th percentile by nearest rank: the smallest value at least p% of
    the values do not exceed."""
    if not sorted_values:
        return None
    return sorted_values[max(1, ceil(len(sorted_values) * p / 100)) - 1]


def median_balance(recs: list, until: int, span: int = CAP_WINDOW_S):
    """The time-weighted median balance over (until − span, until]: each
    balance weighted by how long it was held."""
    held = collections.Counter()
    moves = [r for r in recs if r.get("time") is not None and r["post"] is not None]
    start = until - span
    for a, b in zip(moves, moves[1:]):
        lo, hi = max(a["time"], start), min(b["time"], until)
        if hi > lo:
            held[a["post"]] += hi - lo
    if not held:
        return moves[-1]["post"] if moves else 0
    half, acc = Fraction(sum(held.values()), 2), 0
    for balance in sorted(held):
        acc += held[balance]
        if acc >= half:
            return balance


def suggest(share, default_bps: int) -> int:
    """docs/07 §4 step 3: 1.5 times the largest share, in whole bps rounded
    up, never below the default and never above 10 000."""
    if share is None:
        return default_bps
    return min(ref.BPS, max(default_bps, ceil(Fraction(3, 2) * share * ref.BPS)))


def replay(header: dict, entries: list, limits: dict, warmup_days=None) -> dict:
    seen = set()
    recs = ordered([e for e in entries if "pre" in e and not (e["sig"] in seen or seen.add(e["sig"]))])
    if not recs:
        raise SystemExit("calibrate: the cache holds no transactions")
    dated = [r for r in recs if r.get("time") is not None]
    first, last = dated[0]["time"], dated[-1]["time"]
    # The cache starts where the account's history does when the listing
    # reached its end and the first record starts from nothing.
    complete = any(e.get("end") for e in entries) and recs[0]["pre"] == 0
    if warmup_days is None:
        warmup_days = 0 if complete else DEFAULT_WARMUP_DAYS
    report_from = first + int(warmup_days * 86_400)
    if report_from > last:
        raise SystemExit(f"calibrate: the warm-up ({warmup_days} days) covers the whole cache ({(last - first) / 86_400:.1f} days)")
    gaps, prev = 0, None
    for r in recs:
        if r["pre"] is None:
            continue
        if prev is not None and r["pre"] != prev:
            gaps += 1
        prev = r["post"]
    unknown = unknown_owners(recs)
    median = median_balance(recs, last)
    out = {"account": header.get("account"), "mint": header.get("mint"), "decimals": header.get("decimals"),
           "vault_owner": header.get("owner"), "records": len(recs), "first": first, "last": last,
           "history_complete": complete, "warmup_days": warmup_days, "report_from": report_from,
           "balance_gaps": gaps, "missing": sum(1 for e in entries if e.get("missing")),
           "unknown_owners": len(unknown), "limits": limits, "median_balance_30d": median, "bounds": {}}
    for name, optimistic in (("unknown_unbacked", False), ("unknown_backed", True)):
        res = run(recs, limits, report_from, optimistic, unknown)
        short = window_max(res["events"], limits["short_window"])
        long_ = window_max(res["events"], limits["long_window"])
        sug = dict(limits, short_bps=suggest(short and short[0], DEFAULTS["short_bps"]),
                   long_bps=suggest(long_ and long_[0], DEFAULTS["long_bps"]))
        sug["short_cap"] = ref.capacity_from_ref(median, sug["short_bps"], 0, 0)
        sug["long_cap"] = ref.capacity_from_ref(median, sug["long_bps"], 0, 0)
        again = run(recs, sug, report_from, optimistic, unknown)
        s = res["s"]
        to_owner = [o for o in res["by_owner"] if o is not None]
        off_curve = sum(v for o, v in res["by_owner"].items() if o is not None and not on_curve(o))
        out["bounds"][name] = {
            **{k: s[k] for k in ("n_in", "v_in", "n_in_unattributed", "v_in_unattributed", "n_out", "n_out_req",
                                 "v_out", "n_out_unattributed", "v_out_unattributed", "v_backed", "v_unbacked",
                                 "n_out_fully_backed", "unbacked_req", "instant", "queued", "queued_owners", "undated")},
            "refused": dict(res["refused"]),
            "max_delay_s": res["delays"][-1] / 1000 if res["delays"] else None,
            "p99_delay_s": nearest_rank(res["delays"], 99) / 1000 if res["delays"] else None,
            "short_max": window_view(short), "long_max": window_view(long_),
            "suggested": {k: sug[k] for k in ("short_bps", "long_bps", "short_cap", "long_cap")},
            "suggested_queued": again["s"]["queued"], "suggested_refused": dict(again["refused"]),
            "suggested_max_delay_s": again["delays"][-1] / 1000 if again["delays"] else None,
            "unbacked_owners": len(to_owner),
            "unbacked_to_pda": off_curve,
            "top_unbacked": [[o, v] for o, v in res["by_owner"].most_common(5)],
            "days": day_series(res["days"], report_from, last),
        }
    return out


def window_view(w):
    return None if w is None else {"share": float(w[0]), "share_exact": f"{w[0].numerator}/{w[0].denominator}",
                                   "sum": w[1], "base": w[2], "at": w[3]}


def on_curve(owner: str) -> bool:
    """A wallet (an ed25519 key) rather than a program-controlled address (a
    PDA: a multisig vault, a program's pool or escrow)."""
    try:
        raw = fc.b58decode(owner)
    except ValueError:
        return False
    return len(raw) == 32 and fc.on_curve(raw)


# --- Report ---------------------------------------------------------------------
def tokens(x, decimals) -> str:
    if x is None:
        return "-"
    if not decimals:
        return f"{x:,}"
    whole, frac = divmod(abs(x), 10 ** decimals)
    return f"{'-' if x < 0 else ''}{whole:,}.{frac:0{decimals}d}".rstrip("0").rstrip(".")


def hours(s) -> str:
    return "-" if s is None else f"{s / 3600:,.2f} h"


def share(a, b) -> str:
    return "-" if not b else f"{100 * a / b:.2f}%"


ASSUMPTIONS = [
    "Every payout of the account is one Vault release and every receipt one deposit; the account's balance before each is its real pre-balance.",
    "A transaction is one net flow of the account. A payout goes to the owners whose balances of the mint rose in that transaction, largest first, each up to its rise; a receipt is credited to the owners whose balances fell. Whatever no such owner accounts for has no owner: a payout of it is unbacked, a receipt of it credits nobody.",
    "An owner is the owner of the counterparty token account as the transaction records it. Funds that pass through an account the owner does not hold (an intermediate account, a router, an exchange's wallet) are credited or paid to that account's owner, not to the person behind it.",
    "Backed = min(payout, the owner's net deposit of this mint); only the backed part is debited (docs/03 §4.1). No loans against other collateral, no prices, no imported backing: a single-mint ledger.",
    "The unbacked part goes through the reference limiter (reference/bulkhead_ref.py) at the block time, with capacities from min(reference, live balance, low-water balance) as the Vault computes them, floors 0, the queue horizon 7 days, no freezes and no cancellations.",
    "A queued payout's delay is its ETA minus its request time. The 99th percentile is by nearest rank.",
    "The largest unbacked sum in a window is over (t - W, t], as a share of the capacity base at the window's last payout.",
    "Suggested limits: 1.5 times those shares, rounded up to whole bps, never below 200 and 500 bps (docs/07 §4 step 3); caps at the same bps of the time-weighted median balance of the cache's last 30 days (step 4).",
    "Owners first seen being paid are 'unknown'. The two bounds count their payouts unbacked, then backed in full.",
]
UNKNOWN_PARTIAL = ("History before the cache is not in it: an unknown owner may have deposited before it began, and an owner "
                   "first seen depositing may hold older deposits too, which neither bound credits.")
UNKNOWN_COMPLETE = ("The cache holds the account's whole history, so no deposit is missing: an unknown owner deposited from "
                    "another owner (another wallet, an exchange, a router) or not at all. The second bound treats each as "
                    "if it had deposited, from the owner it is paid to, everything it is paid.")


def render(r: dict) -> str:
    d = r["decimals"]
    lim = r["limits"]
    days = lambda a, b: f"{(b - a) / 86_400:.1f} days"
    caps = "none" if not lim["short_cap"] and not lim["long_cap"] else f"{tokens(lim['short_cap'], d)} / {tokens(lim['long_cap'], d)}"
    lines = [
        f"account          {r['account']} (mint {r['mint']}, {d} decimals)",
        f"cache            {r['records']:,} transactions, {utc(r['first'])} to {utc(r['last'])} ({days(r['first'], r['last'])}); "
        + ("it starts where the account's history does" if r["history_complete"] else "history before it is unknown"),
        f"warm-up          {r['warmup_days']} days: ledgers and balances only, not reported",
        f"reported period  {utc(r['report_from'])} to {utc(r['last'])} ({days(r['report_from'], r['last'])})",
        f"balance chain    {r['balance_gaps']} gaps (a transaction's balance before is not the last one's after)"
        + (f"; {r['missing']} transactions the endpoint did not return" if r["missing"] else ""),
        f"limits           short {lim['short_bps']} bps / {lim['short_window']} s, long {lim['long_bps']} bps / {lim['long_window']} s, "
        f"caps {caps}, minimum delay {lim['min_delay']} s",
        f"unknown owners   {r['unknown_owners']:,} first seen being paid",
        "",
    ]
    a, b = r["bounds"]["unknown_unbacked"], r["bounds"]["unknown_backed"]
    rows = [
        ("inflows", lambda x: f"{x['n_in']:,} tx, {tokens(x['v_in'], d)}"),
        ("  with no counterparty", lambda x: f"{x['n_in_unattributed']:,}, {tokens(x['v_in_unattributed'], d)}"),
        ("outflows", lambda x: f"{x['n_out']:,} tx ({x['n_out_req']:,} payouts), {tokens(x['v_out'], d)}"),
        ("  with no counterparty", lambda x: f"{x['n_out_unattributed']:,}, {tokens(x['v_out_unattributed'], d)}"),
        ("backed share of outflow volume", lambda x: share(x["v_backed"], x["v_out"])),
        ("outflow tx fully backed", lambda x: f"{x['n_out_fully_backed']:,} ({share(x['n_out_fully_backed'], x['n_out'])})"),
        ("unbacked volume", lambda x: tokens(x["v_unbacked"], d)),
        ("unbacked payouts", lambda x: f"{x['unbacked_req']:,}"),
        ("  instant", lambda x: f"{x['instant']:,}"),
        ("  queued", lambda x: f"{x['queued']:,} (to {x['queued_owners']:,} owners)"),
        ("  refused", lambda x: ", ".join(f"{k} {v}" for k, v in x["refused"].items()) or "0"),
        ("  largest queue delay", lambda x: hours(x["max_delay_s"])),
        ("  99th percentile delay", lambda x: hours(x["p99_delay_s"])),
        (f"largest unbacked in {lim['short_window']} s", lambda x: wv(x["short_max"], d)),
        (f"largest unbacked in {lim['long_window']} s", lambda x: wv(x["long_max"], d)),
        ("suggested short / long bps", lambda x: f"{x['suggested']['short_bps']} / {x['suggested']['long_bps']}"),
        ("suggested caps", lambda x: f"{tokens(x['suggested']['short_cap'], d)} / {tokens(x['suggested']['long_cap'], d)}"),
        ("queued under suggested", lambda x: f"{x['suggested_queued']:,}"
         + (f" (largest {hours(x['suggested_max_delay_s'])})" if x["suggested_queued"] else "")
         + "".join(f", refused {k} {v}" for k, v in x["suggested_refused"].items())),
        ("unbacked to PDA owners", lambda x: f"{tokens(x['unbacked_to_pda'], d)} ({share(x['unbacked_to_pda'], x['v_unbacked'])})"),
    ]
    w = max(len(k) for k, _ in rows) + 2
    cw = max(36, max(len(f(a)) for _, f in rows) + 2)
    lines.append(f"{'':{w}}{'unknown owners unbacked':{cw}}unknown owners backed")
    for k, f in rows:
        lines.append(f"{k:{w}}{f(a):{cw}}{f(b)}")
    lines.append("")
    lines.append(f"median balance, last 30 days: {tokens(r['median_balance_30d'], d)}")
    lines.append("largest unbacked recipients (unknown owners unbacked):")
    for o, v in a["top_unbacked"]:
        kind = "no counterparty" if o is None else ("wallet" if on_curve(o) else "PDA: a multisig or a program's account")
        lines.append(f"  {o or '-':44}  {tokens(v, d):>20}  {kind}")
    lines.append("")
    lines.append("assumptions")
    lines += [f"  - {x}" for x in ASSUMPTIONS + [UNKNOWN_COMPLETE if r["history_complete"] else UNKNOWN_PARTIAL]]
    return "\n".join(lines)


def wv(w, d) -> str:
    if w is None:
        return "-"
    return f"{100 * w['share']:.3f}% ({tokens(w['sum'], d)} of {tokens(w['base'], d)}, {utc(w['at'])})"


# --- Self-test ------------------------------------------------------------------
def addr(n: int) -> str:
    return fc.b58encode(bytes([n]) * 32)


def self_test_reduce() -> list:
    """The parser on hand-built getTransaction answers."""
    V, MINT, OTHER = addr(1), addr(2), addr(3)
    M1, M2, X, Y, VO = addr(11), addr(12), addr(13), addr(14), addr(15)
    aM1, aM2, aX, aY, aZ, aO = addr(21), addr(22), addr(23), addr(24), addr(25), addr(26)

    def bal(i, mint, owner, amount):
        e = {"accountIndex": i, "mint": mint, "uiTokenAmount": {"amount": str(amount), "decimals": 6}}
        if owner is not None:
            e["owner"] = owner
        return e

    def tx(keys, pre, post, err=None, sig="S1", loaded=None, index=None, slot=7):
        t = {"slot": slot, "blockTime": 1_000, "transaction": {"signatures": [sig], "message": {"accountKeys": keys}},
             "meta": {"err": err, "preTokenBalances": pre, "postTokenBalances": post}}
        if loaded:
            t["meta"]["loadedAddresses"] = loaded
        if index is not None:
            t["transactionIndex"] = index
        return t

    parsed = lambda ks: [{"pubkey": k, "source": "transaction"} for k in ks]
    failed = []
    # One payout shared by two recipients beside an unrelated transfer of the
    # same mint (X to Y), another mint that moved, and an account that did not.
    keys = parsed(["P", V, aM1, aM2, aX, aY, aO, aZ])
    multi = tx(keys,
               [bal(1, MINT, VO, 875_000), bal(2, MINT, M1, 0), bal(4, MINT, X, 1_000), bal(6, OTHER, M1, 50), bal(7, MINT, Y, 9)],
               [bal(1, MINT, VO, 870_000), bal(2, MINT, M1, 3_000), bal(3, MINT, M2, 2_000), bal(5, MINT, Y, 1_000),
                bal(6, OTHER, M1, 0), bal(7, MINT, Y, 9)], index=4)
    want = {"slot": 7, "time": 1_000, "sig": "S1", "index": 4, "pre": 875_000, "post": 870_000,
            "cp": [[M1, 3_000, aM1], [M2, 2_000, aM2], [X, -1_000, aX], [Y, 1_000, aY]]}
    want["cp"].sort(key=lambda c: c[2])
    cases = [("multi-counterparty payout", multi, want)]
    cases.append(("failed transaction", tx(keys, [bal(1, MINT, VO, 10)], [bal(1, MINT, VO, 5), bal(2, MINT, M1, 5)],
                                           err={"InstructionError": [0, "Custom"]}), None))
    cases.append(("no counterparty", tx(parsed(["P", V]), [bal(1, MINT, VO, 870_000)], [bal(1, MINT, VO, 869_000)], sig="S2"),
                  {"slot": 7, "time": 1_000, "sig": "S2", "pre": 870_000, "post": 869_000}))
    # Keys from a lookup table, listed apart (no `source`); the account created
    # in this transaction (no balance before); a balance with no owner recorded.
    legacy = tx(["P", "Q"], [bal(3, MINT, None, 500)], [bal(2, MINT, VO, 400), bal(3, MINT, None, 100)], sig="S3",
                loaded={"writable": [V, aX], "readonly": []})
    cases.append(("lookup-table keys, a new account, no owner", legacy,
                  {"slot": 7, "time": 1_000, "sig": "S3", "pre": 0, "post": 400, "cp": [[aX, -400, aX]]}))
    cases.append(("account not among the token balances", tx(parsed(["P", V]), [], [], sig="S4"),
                  {"slot": 7, "time": 1_000, "sig": "S4", "pre": None, "post": None}))
    for name, t, w in cases:
        got = reduce(t, V, MINT)
        if got != w:
            failed.append((name, got, w))
    try:
        reduce(tx(parsed(["P", V]), [bal(1, OTHER, VO, 1)], [bal(1, OTHER, VO, 2)]), V, MINT)
        failed.append(("another mint", "accepted"))
    except SystemExit:
        pass
    if not failed:
        print(f"self-test OK: parser: {len(cases) + 1} transactions (a multi-counterparty payout, a failed one, "
              "no counterparty, lookup-table keys, another mint)")
    return failed


def self_test_fetch() -> list:
    """Paging, resuming, failed and missing transactions, retries and the
    URL's secrets, against a scripted endpoint."""
    import tempfile
    V, MINT, VO, U = addr(1), addr(2), addr(15), addr(16)
    secret = "api-key=SECRET123"
    url = f"https://rpc.example/v1/PATHKEY99?{secret}"
    # 7 signatures, newest first; s4 failed; s2 the endpoint no longer has.
    sigs = [{"signature": f"s{i}", "slot": 100 + i, "err": {"x": 1} if i == 4 else None, "blockTime": 1_000 + 10 * i,
             "transactionIndex": i} for i in range(7, 0, -1)]
    asked = collections.Counter()
    hiccups = {"n": 0}

    def post(body):
        q = json.loads(body)
        if isinstance(q, list):     # a batch: answered in a shuffled order, by id
            return [dict(one(x), id=x["id"]) for x in q[::-1]]
        return one(q)

    def one(q):
        m, p = q["method"], q["params"]
        if m == "getAccountInfo":
            return {"result": {"value": {"owner": "Tok", "data": {"parsed": {"type": "account", "info": {
                "mint": MINT, "owner": VO, "tokenAmount": {"decimals": 6}}}}}}}
        if m == "getSignaturesForAddress":
            hiccups["n"] += 1
            if hiccups["n"] == 2:    # one rate limit, then the same request again
                raise urllib.error.HTTPError(url, 429, f"Too Many Requests {url}", None, None)
            start = 0 if "before" not in p[1] else next(i for i, s in enumerate(sigs) if s["signature"] == p[1]["before"]) + 1
            return {"result": sigs[start:start + p[1]["limit"]]}
        if m == "getTransaction":
            sig = p[0]
            asked[sig] += 1
            if sig == "s3" and asked[sig] == 1:    # one call of a batch is refused as busy: only it is sent again
                return {"error": {"code": -32429, "message": "rate limited"}}
            if p[1]["maxSupportedTransactionVersion"] < 1 and sig == "s6":
                return {"error": {"code": -32015, "message": 'Transaction version (1) is not supported by the requesting '
                                  'client. Please try the request again with the following configuration parameter: '
                                  '"maxSupportedTransactionVersion": 1'}}
            if sig == "s2":
                return {"result": None}
            i = int(sig[1:])
            return {"result": {"slot": 100 + i, "blockTime": 1_000 + 10 * i, "transaction": {
                "signatures": [sig], "message": {"accountKeys": [{"pubkey": V, "source": "transaction"},
                                                                 {"pubkey": addr(30), "source": "transaction"}]}},
                "meta": {"err": None,
                         "preTokenBalances": [{"accountIndex": 0, "mint": MINT, "owner": VO, "uiTokenAmount": {"amount": str(i * 10)}}],
                         "postTokenBalances": [{"accountIndex": 0, "mint": MINT, "owner": VO, "uiTokenAmount": {"amount": str(i * 10 + 10)}},
                                               {"accountIndex": 1, "mint": MINT, "owner": U, "uiTokenAmount": {"amount": "0"}}]}}}
        raise AssertionError(m)

    failed = []
    quiet = lambda msg: None
    with tempfile.TemporaryDirectory() as d:
        path = os.path.join(d, "c.jsonl")
        c = Client(url, rate=0, post=post, sleep=lambda s: None)
        r1 = fetch(V, path, c, max_n=3, workers=2, page=2, batch=2, log=quiet)
        if (sorted(asked), r1.get("reached_end")) != (["s5", "s6", "s7"], None):
            failed.append(("first run: the newest three", sorted(asked), r1))
        if c.calls["getTransaction"] != 4 or c.max_version != 1:   # s6 once at version 0, once at 1
            failed.append(("version upgrade", dict(c.calls), c.max_version))
        # Resume to the end: nothing fetched twice, the failed one never, the
        # one the endpoint lacks recorded as missing, the end recorded.
        r2 = fetch(V, path, Client(url, rate=0, post=post, sleep=lambda s: None), workers=3, page=3, batch=2, log=quiet)
        if any(v > 1 for k, v in asked.items() if k not in ("s6", "s3")) or asked["s3"] != 2 or "s4" in asked or sorted(asked) != ["s1", "s2", "s3", "s5", "s6", "s7"]:
            failed.append(("resume", dict(asked)))
        if (r2.get("reached_end"), r2.get("missing"), r2.get("failed")) != (1, 1, 1):
            failed.append(("resume counts", r2))
        header, entries = read_cache(path)
        if header["mint"] != MINT or header["owner"] != VO or len(entries) != 7 or not entries[-1].get("end"):
            failed.append(("cache", header, entries))
        # An interrupted write leaves half a line: it is ignored, and the next
        # append starts on a line of its own.
        with open(path, "a") as f:
            f.write('{"sig":"half')
        Cache(path).append({"sig": "z", "slot": 1, "missing": True})
        if len(read_cache(path)[1]) != 8:
            failed.append(("half a line", read_cache(path)[1][-2:]))
        # --since stops at the first older signature.
        asked.clear()
        p2 = os.path.join(d, "since.jsonl")
        fetch(V, p2, Client(url, rate=0, post=post, sleep=lambda s: None), since=1_050, page=3, batch=1, log=quiet)
        if sorted(asked) != ["s5", "s6", "s7"]:
            failed.append(("since", sorted(asked)))
        try:
            fetch(addr(9), path, Client(url, rate=0, post=post, sleep=lambda s: None), log=quiet)
            failed.append(("another account's cache", "accepted"))
        except SystemExit:
            pass

    # Errors name the host only, never the path or the query.
    def down(body):
        raise urllib.error.URLError(f"connection refused for {url}")

    def denied(body):
        raise urllib.error.HTTPError(url, 401, f"Unauthorized {url}", None, None)

    def bad(body):
        return {"error": {"code": -32602, "message": f"invalid param from {url}"}}

    for name, transport, kind in (("down", down, SystemExit), ("401", denied, SystemExit), ("bad params", bad, RpcError)):
        try:
            Client(url, rate=0, post=transport, sleep=lambda s: None, tries=3).call("getSlot", [])
            failed.append((name, "no error"))
        except kind as e:
            if "SECRET123" in str(e) or "PATHKEY99" in str(e) or (kind is SystemExit and "rpc.example" not in str(e)):
                failed.append((name, str(e)))

    def resolver(host, port):
        return {"rpc.example": ["10.0.0.7"], "public.example": ["203.0.114.7"]}[host]

    try:
        check_rpc(url, False, resolver)
        failed.append(("private address", "accepted"))
    except SystemExit as e:
        if "SECRET123" in str(e) or "PATHKEY99" in str(e) or "10.0.0.7 (private)" not in str(e):
            failed.append(("private address", str(e)))
    for u, allow, ok in ((f"https://public.example/?{secret}", False, True), (url, True, True), (f"ftp://public.example/?{secret}", False, False)):
        try:
            ok_now = check_rpc(u, allow, resolver) == u
        except SystemExit as e:
            ok_now = False
            if "SECRET123" in str(e):
                failed.append((u, str(e)))
        if ok_now != ok:
            failed.append((u, allow, ok_now))
    if not failed:
        print("self-test OK: fetch: paging, --max and --since, batches, a resumed run that fetches nothing twice, failed "
              "and missing transactions, a 429 and a busy call retried, a version upgrade, half a line, errors that name "
              "the host only")
    return failed


T0 = 1_700_001_000      # a multiple of 1800: the low-water windows line up with the days below
DAY = 86_400


def scenario():
    """A history with hand-computed answers (worked in self_test_replay's
    docstring). Owners: A, C, K, M1 deposit in the warm-up; B deposits and
    leaves; E, M2 and D are first seen being paid."""
    A, B, C, D, E, K, M1, M2, X, Y, W = (addr(n) for n in range(40, 51))
    S, S2, S3, S4, S5 = T0 + 2 * DAY, T0 + 4 * DAY, T0 + 6 * DAY, T0 + 8 * DAY, T0 + 9 * DAY + 600

    def r(slot, t, pre, post, cp=(), index=None, sig=None):
        e = {"slot": slot, "time": t, "sig": sig or f"t{slot}-{index}", "pre": pre, "post": post}
        if index is not None:
            e["index"] = index
        if cp:
            e["cp"] = [[o, d, "acct-" + o[:6]] for o, d in cp]
        return e

    recs = [
        # warm-up (2 days)
        r(10, T0, 0, 950_000, [(A, -950_000)], 5),
        r(11, T0 + 600, 1_050_000, 1_053_000, [(M1, -3_000)], sig="b"),          # same slot, no position: chained
        r(11, T0 + 600, 950_000, 1_050_000, [(C, -100_000)], sig="c"),
        r(12, T0 + 3_600, 1_053_000, 999_000, [(E, 54_000)], 0),                  # E is paid first: unknown
        r(13, T0 + 3_700, 999_000, 1_000_000, [(K, -1_000)], 0),
        # day 1 of the report
        r(20, S + 60, 1_000_000, 1_200_000, [(B, -200_000)], 3, sig="z"),         # B deposits ...
        r(20, S + 60, 1_200_000, 1_000_000, [(B, 200_000)], 9, sig="a"),          # ... and leaves, same slot
        r(22, S + 180, 1_000_000, 890_000, [(C, 110_000)], 0),                    # 100,000 backed, 10,000 instant
        r(23, S + 240, 890_000, 875_000, [(C, 15_000)], 0),                       # profit over the burst: queued
        r(24, S + 300, 875_000, 870_000, [(M1, 3_000), (M2, 2_000), (X, -1_000), (Y, 1_000)], 0),
        r(25, S + 360, 870_000, 869_000, [], 0),                                  # no counterparty
        # day 2: a burst
        r(40, S2, 869_000, 860_000, [(D, 9_000)], 0),
        r(41, S2 + 60, 860_000, 852_000, [(K, 8_000)], 0),
        r(42, S2 + 120, 852_000, 844_000, [(K, 8_000)], 0),
        r(43, S2 + 180, 844_000, 836_000, [(K, 8_000)], 0),
        r(44, S2 + 240, 836_000, 776_000, [(C, 60_000)], 0),                      # the long bucket decides
        r(45, S2 + 3_840, 776_000, 775_000, [], 0),
        # day 3: a whale arrives; the reference rises slowly
        r(60, S3, 775_000, 1_275_000, [(W, -500_000)], 0),
        r(61, S3 + 7_200, 1_275_000, 1_255_000, [(C, 20_000)], 0),
        r(62, S3 + 7_260, 1_255_000, 755_000, [(W, 500_000)], 0),
        r(63, S3 + 7_320, 755_000, 785_000, [(C, -30_000)], 0),                   # C, after its profits, deposits ...
        r(64, S3 + 7_380, 785_000, 755_000, [(C, 30_000)], 0),                    # ... and takes it back: backed
        # days 4 and 5: the low-water balance decides
        r(80, S4, 755_000, 1_055_000, [(B, -300_000)], 0),
        r(81, S5, 1_055_000, 755_000, [(B, 300_000)], 0),                         # the reference is now 1,055,000
        r(82, S5 + 60, 755_000, 1_055_000, [(K, -300_000)], 0),
        r(83, S5 + 120, 1_055_000, 1_035_000, [(C, 20_000)], 0),
        r(84, S5 + 180, 1_035_000, 735_000, [(K, 300_000)], 0),
    ]
    # Out of order, as an interrupted, resumed fetch leaves it.
    shuffled = recs[::2][::-1] + recs[1::2]
    return shuffled, {"end": True, "sig": "t10-5", "slot": 10}


def self_test_replay() -> list:
    """The replay against numbers worked by hand. Capacities are 2% and 5% of
    the base; costs are ⌈u·W/C⌉ ms (docs/03 §2.1).

    Day 1 (S = T0 + 2 days). r22: the reference is 1,000,000 (a touch a day
    or more after the last takes the balance), the base 1,000,000, C_s 20,000,
    C_l 50,000; C's 110,000 is 100,000 backed and 10,000 instant (costs
    1,800,000 and 17,280,000 ms). r23: base min(999,924, 890,000, 890,000) =
    890,000, C_s 17,800, C_l 44,500; 15,000 costs 3,033,708 ms, finishing
    4,773,708 ms ahead: queued, ETA now + 6 h. r24: M1's 3,000 is backed (its
    warm-up deposit), M2's 2,000 (base 872,000 after M1's part) queues 6 h;
    Y gets nothing: the 5,000 is spent on M1 and M2 first. r25: 1,000 with
    no counterparty queues 6 h.

    Day 2 (S2 = T0 + 4 days, buckets full again). r40: D's 9,000 at base
    869,000 is instant (1,864,212 ms of 3,600,000). r41: K's 8,000 is 1,000
    backed, 7,000 instant (finish 3,269,329 ms ahead). r42 and r43: queued
    6 h. r44: C's 60,000 at base 836,000 (C_l 41,800) costs 124,019,139 ms
    of the long bucket: ETA when the long bucket allows it, 101,945.189 s.
    r45: 1,000 at base 776,000: 100,571.994 s. With unknown owners backed
    (D, M2), r42 is instant and r44 and r45 wait 84,108.756 s and
    82,735.561 s.

    Day 3 (S3 = T0 + 6 days). W deposits 500,000 into 775,000. Two hours
    later the reference has moved 7,200/86,400 of the way: 816,666, which is
    the base (balance 1,275,000), so C_s is 16,333 and C's 20,000 queues; at
    the live balance it would have been instant. W's exit is backed. C, whose
    ledger its profits never touched, deposits 30,000 and takes it back: backed.

    Days 4 and 5. B's 300,000 stays a day, so the reference is 1,055,000 when
    B leaves (S5). K deposits 300,000 a minute later; at r83 the balance is
    1,055,000 and the reference 1,054,792, but the low-water balance is
    755,000: C_s 15,100, and C's 20,000 queues 6 h (at 1,054,792 it would
    have been instant). K's exit is backed.

    Windows: the largest 1 h sum is r40..r44, 92,000 of 836,000; the largest
    24 h sum adds r45, 93,000 of 776,000. Suggested: ⌈1.5 · 92,000 · 10,000 /
    836,000⌉ = 1,651 bps and ⌈1.5 · 93,000 · 10,000 / 776,000⌉ = 1,798 bps;
    unknown owners backed: 83,000/836,000 and 84,000/776,000, so 1,490 and
    1,624. The time-weighted median balance is 869,000 (below it 338,400 s
    of 778,380, with it 510,840), so the caps are 143,471 and 156,246
    (strict). Nothing queues under them."""
    recs, end = scenario()
    lim = dict(DEFAULTS)
    r = replay({"account": "V", "mint": "M", "decimals": 0}, recs + [end], lim, warmup_days=2)
    a, b = r["bounds"]["unknown_unbacked"], r["bounds"]["unknown_backed"]
    S2 = T0 + 4 * DAY
    want_common = {"n_in": 5, "v_in": 1_330_000, "n_out": 17, "n_out_req": 18, "v_out": 1_595_000,
                   "n_out_unattributed": 2, "v_out_unattributed": 2_000}
    want = {
        "unknown_unbacked": dict(want_common, v_backed=1_434_000, v_unbacked=161_000, n_out_fully_backed=5,
                                 unbacked_req=12, instant=3, queued=9, max_delay_s=101_945.189, p99_delay_s=101_945.189,
                                 short_max={"share_exact": "23/209", "sum": 92_000, "base": 836_000, "at": S2 + 240},
                                 long_max={"share_exact": "93/776", "sum": 93_000, "base": 776_000, "at": S2 + 3_840},
                                 suggested={"short_bps": 1_651, "long_bps": 1_798, "short_cap": 143_471, "long_cap": 156_246},
                                 suggested_queued=0),
        "unknown_backed": dict(want_common, v_backed=1_445_000, v_unbacked=150_000, n_out_fully_backed=7,
                               unbacked_req=10, instant=3, queued=7, max_delay_s=84_108.756, p99_delay_s=84_108.756,
                               short_max={"share_exact": "83/836", "sum": 83_000, "base": 836_000, "at": S2 + 240},
                               long_max={"share_exact": "21/194", "sum": 84_000, "base": 776_000, "at": S2 + 3_840},
                               suggested={"short_bps": 1_490, "long_bps": 1_624, "short_cap": 129_481, "long_cap": 141_125},
                               suggested_queued=0),
    }
    failed = []
    for name, got in (("unknown_unbacked", a), ("unknown_backed", b)):
        for k, v in want[name].items():
            g = got[k]
            if isinstance(v, dict) and isinstance(g, dict):
                g = {kk: g.get(kk) for kk in v}
            if g != v:
                failed.append((name, k, g, v))
    if (r["balance_gaps"], r["unknown_owners"], r["median_balance_30d"], r["history_complete"]) != (0, 3, 869_000, True):
        failed.append(("cache facts", r["balance_gaps"], r["unknown_owners"], r["median_balance_30d"], r["history_complete"]))
    # Each queued delay, in order, with unknown owners unbacked.
    res = run(ordered(recs), lim, T0 + 2 * DAY, False, unknown_owners(ordered(recs)))
    if res["delays"] != sorted([21_600_000] * 7 + [101_945_189, 100_571_994]):
        failed.append(("delays", res["delays"]))
    # The base of each of day 1's unbacked payouts: M2's part is charged after
    # M1's has left (875,000 - 3,000).
    if [e[2] for e in res["events"][:4]] != [1_000_000, 890_000, 872_000, 870_000]:
        failed.append(("bases", res["events"][:4]))
    # The window boundary: a payout exactly W before another is outside its window.
    ev = [(0, 50, 1_000), (3_600, 10, 1_000), (3_601, 1, 1_000)]
    if window_max(ev, 3_600)[:2] != (Fraction(50, 1_000), 50) or window_max(ev[1:], 3_600)[1] != 11 \
            or window_max([(0, 5, 100), (10, 5, 50)], 3_600)[:3] != (Fraction(10, 50), 10, 50) \
            or window_max([(0, 30, 1_000), (7_200, 20, 100)], 3_600)[:2] != (Fraction(1, 5), 20):
        failed.append(("window", window_max(ev, 3_600), window_max(ev[1:], 3_600)))
    # The daily series (UTC days): worked by hand from the scenario above. Day 3's
    # later records fall after midnight (T0 is 22:30 UTC), so they are a day of
    # their own; the days between are zeros.
    #             n_in  v_in     n_out v_out    v_backed v_unbacked req queued amounts
    want_days = [(1, 200_000, 5, 331_000, 303_000, 28_000, 4, [15_000, 2_000, 1_000]),
                 (0, 0, 0, 0, 0, 0, 0, []),
                 (0, 0, 6, 94_000, 1_000, 93_000, 6, [8_000, 8_000, 60_000, 1_000]),
                 (0, 0, 0, 0, 0, 0, 0, []),
                 (1, 500_000, 0, 0, 0, 0, 0, []),
                 (1, 30_000, 3, 550_000, 530_000, 20_000, 1, [20_000]),
                 (1, 300_000, 0, 0, 0, 0, 0, []),
                 (1, 300_000, 3, 620_000, 600_000, 20_000, 1, [20_000])]
    got_days = [(d["n_in"], d["v_in"], d["n_out"], d["v_out"], d["v_backed"], d["v_unbacked"], d["unbacked_req"],
                 [q["amount"] for q in d["queued"]]) for d in a["days"]]
    if got_days != want_days or a["days"][0]["date"] != "2023-11-16" or len({d["date"] for d in a["days"]}) != 8:
        failed.append(("days", got_days, [d["date"] for d in a["days"]]))
    if [q["delay_s"] for q in a["days"][2]["queued"]] != [21_600.0, 21_600.0, 101_945.189, 100_571.994]:
        failed.append(("day delays", a["days"][2]["queued"]))
    # In both bounds the days add up to the totals.
    for name, got in (("unknown_unbacked", a), ("unknown_backed", b)):
        sums = {k: sum(d[k] for d in got["days"]) for k in ("n_in", "v_in", "n_out", "v_out", "v_backed", "v_unbacked", "unbacked_req")}
        sums["queued"] = sum(len(d["queued"]) for d in got["days"])
        if any(sums[k] != got[k] for k in sums):
            failed.append(("days sum", name, sums))
    # The text report names the assumptions and both bounds.
    text = render(r)
    for must in ("unknown owners unbacked", "unknown owners backed", "assumptions", "1651 / 1798", "28.32 h"):
        if must not in text:
            failed.append(("report", must))
    if not failed:
        print(f"self-test OK: replay: {len(recs)} transactions over 9 days (own-deposit exits, profit under and over "
              "the burst, a burst that queues, a multi-counterparty payout, payouts with no counterparty, a whale "
              "the reference ignores, a deposit the low-water balance ignores, an out-of-order cache), both bounds, "
              "the windows, the suggested limits and the daily series")
    return failed


def self_test() -> int:
    for name, test in (("parser", self_test_reduce), ("fetch", self_test_fetch), ("replay", self_test_replay)):
        failed = test()
        if failed:
            print(f"self-test FAILED: {name}: {failed}")
            return 1
    return 0


# --- CLI ------------------------------------------------------------------------
def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--self-test", action="store_true", help="the parser, the fetch and the replay on built histories, no network")
    sub = ap.add_subparsers(dest="cmd")
    f = sub.add_parser("fetch", help="fill a cache with a token account's history")
    f.add_argument("account", help="the token account (base58)")
    f.add_argument("--cache", required=True)
    f.add_argument("--rpc", default=os.environ.get("SOLANA_RPC"), help="JSON-RPC endpoint (default: $SOLANA_RPC)")
    f.add_argument("--allow-private-rpc", action="store_true", help="query an --rpc on this machine or a private network")
    g = f.add_mutually_exclusive_group()
    g.add_argument("--since", help="stop at transactions before this UTC date (YYYY-MM-DD)")
    g.add_argument("--max", type=int, help="the newest N successful transactions only")
    f.add_argument("--workers", type=int, default=4, help="batches in flight at once (default 4)")
    f.add_argument("--batch", type=int, default=20,
                   help="getTransaction calls per JSON-RPC batch (default 20; 1 for an endpoint that refuses batches)")
    f.add_argument("--rate", type=float, default=40.0, help="RPC calls per second, across workers (default 40)")
    r = sub.add_parser("replay", help="replay a cache through the limiter and report")
    r.add_argument("--cache", required=True)
    for k, v in DEFAULTS.items():
        r.add_argument("--" + k.replace("_", "-"), type=int, default=v)
    r.add_argument("--warmup-days", type=float, default=None,
                   help=f"days that build ledgers but are not reported (default {DEFAULT_WARMUP_DAYS}, or 0 when the cache "
                   "holds the account's whole history)")
    r.add_argument("--json", action="store_true")
    a = ap.parse_args()
    if a.self_test:
        return self_test()
    if a.cmd == "fetch":
        if not a.rpc:
            ap.error("fetch needs --rpc or $SOLANA_RPC")
        since = None
        if a.since:
            try:
                since = int(datetime.datetime.strptime(a.since, "%Y-%m-%d").replace(tzinfo=datetime.timezone.utc).timestamp())
            except ValueError:
                ap.error("--since is a date, YYYY-MM-DD")
        client = Client(check_rpc(a.rpc, a.allow_private_rpc), rate=a.rate)
        try:
            counts = fetch(address(a.account), a.cache, client, since, a.max, a.workers, batch=max(1, a.batch))
        except KeyboardInterrupt:
            return 130
        except RpcError as e:
            raise SystemExit(f"calibrate: {e}")
        finally:
            note(f"RPC calls this run: {sum(client.calls.values()):,} ({', '.join(f'{k} {v:,}' for k, v in sorted(client.calls.items()))})")
        print(json.dumps(counts))
        return 0
    if a.cmd == "replay":
        header, entries = read_cache(a.cache)
        if header is None:
            raise SystemExit(f"calibrate: {a.cache} has no header line: not a cache this tool wrote")
        limits = {k: getattr(a, k) for k in DEFAULTS}
        if not all(0 < limits[k] <= ref.BPS for k in ("short_bps", "long_bps")) or min(limits["short_window"], limits["long_window"]) <= 0:
            ap.error("bps must be 1 to 10000 and windows positive")
        out = replay(header, entries, limits, a.warmup_days)
        print(json.dumps(out, indent=1) if a.json else render(out))
        return 0
    ap.print_help()
    return 2


if __name__ == "__main__":
    sys.exit(main())
