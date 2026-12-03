// The demo service and its bots without a validator: the config check, the
// cluster check, the RPC allowlist, the rate limits, one theft at a time per
// venue and the event stream's shape (over HTTP, with a fake theft), the
// janitor's decisions, the price keeper's and the faucet's rules, and the
// pieces the playbooks count with. The end-to-end run (cloud/e2e/quay.sh)
// runs all of it against the programs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, writeFileSync, chmodSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GENESIS, b58encode, b58decode, key } from "../lib/solana.mjs";
import { VaultClient } from "../lib/bulkhead.mjs";
import { readPriceUpdate } from "../lib/pyth.mjs";
import { errorName } from "../deploy/errors.mjs";
import { loadConfig, clusterProblem, refuseMainnet, proxyWarning, RPC_ALLOWLIST, ORACLE_VARIANTS, rpcRequestCheck, RateLimiter, limitRules, TheftDesk, History, historyEntry, cached, sseFrame, createApp, DEFAULTS } from "../demo/server.mjs";
import { janitorPlan, venuePrice, postTime, keeperShouldPost, faucetAllowed, Faucet } from "../demo/bots.mjs";
import { guardianFreeze, freezeRuleOf, repoRelative, absolutePaths } from "../demo/theft.mjs";
import { totals, outcomeWords, usdc, freezeThresholds, stolenOf } from "../demo/playbooks.mjs";
import { describeError, jsonText, U64_MAX, LABELS, exactUnits } from "../demo/world.mjs";

const k = (n) => b58encode(new Uint8Array(32).fill(n));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** A config whose key files exist, owner-only, in a fresh directory. */
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "demo-test-"));
  const keyFile = (name, mode = 0o600) => {
    const p = join(dir, `${name}.json`);
    writeFileSync(p, "[]");
    chmodSync(p, mode);
    return p;
  };
  const cfg = {
    cluster: "devnet",
    rpc: "https://api.devnet.solana.com",
    listen: { port: 8787 },
    siteOrigins: ["https://demo.example"],
    vaultProgram: k(1),
    mint: k(2),
    venues: { plain: { program: k(3), pool: "1000000000000", budgetMax: "20000000000", budgetPerS: "5555555" }, bulkhead: { program: k(4), pool: "1000000000000", budgetMax: "18446744073709551615", budgetPerS: "0" } },
    keys: { payer: keyFile("payer"), admin: keyFile("admin"), oracle: keyFile("oracle"), resolver: keyFile("resolver"), house: keyFile("house"), mintAuthority: keyFile("mint"), guardians: [keyFile("g1"), keyFile("g2")] },
    pyth: { account: k(5), feedId: "0xef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d" },
  };
  return { dir, cfg, keyFile };
}

// --- the config ------------------------------------------------------------------

test("a config is checked before anything runs: defaults filled, amounts as BigInt", () => {
  const { cfg, dir } = fixture();
  const c = loadConfig(cfg);
  assert.equal(c.listen.host, "127.0.0.1", "the service listens on loopback unless told otherwise");
  assert.equal(c.venues.bulkhead.budgetMax, U64_MAX);
  assert.equal(c.venues.plain.budgetPerS, 5_555_555n);
  assert.deepEqual(c.limits, DEFAULTS.limits);
  assert.equal(c.faucet.usdc, 10_000_000_000n, "10,000 test USDC");
  assert.equal(c.faucet.perOwnerS, 3_600, "once per owner per hour");
  rmSync(dir, { recursive: true });
});

test("an unknown setting, top-level or nested, refuses the start, named", () => {
  const { cfg, dir } = fixture();
  assert.throws(() => loadConfig({ ...cfg, keeperEveryS: 5 }), /config\.keeperEveryS is not a setting of the demo service/);
  assert.throws(() => loadConfig({ ...cfg, keeper: { everyS: 5, every: 3 } }), /config\.keeper\.every is not a setting/);
  assert.throws(() => loadConfig({ ...cfg, venues: { ...cfg.venues, plain: { ...cfg.venues.plain, budget: 1 } } }), /config\.venues\.plain\.budget is not a setting/);
  assert.throws(() => loadConfig({ ...cfg, venues: { plain: cfg.venues.plain, bulkhead: cfg.venues.bulkhead, harbor: cfg.venues.plain } }), /config\.venues\.harbor is not a setting/);
  assert.throws(() => loadConfig({ ...cfg, keys: { ...cfg.keys, recovery: cfg.keys.admin } }), /config\.keys\.recovery is not a setting/);
  for (const missing of ["cluster", "rpc", "listen", "vaultProgram", "mint", "venues", "keys", "pyth"]) {
    const c = { ...cfg };
    delete c[missing];
    assert.throws(() => loadConfig(c), new RegExp(`config\\.${missing} is required`));
  }
  const noOracle = { ...cfg.keys };
  delete noOracle.oracle;
  assert.throws(() => loadConfig({ ...cfg, keys: noOracle }), /config\.keys\.oracle is required/);
  rmSync(dir, { recursive: true });
});

test("keys are file paths, owner-only: a key given as a value, a missing file or a readable one refuses the start", () => {
  const { cfg, dir, keyFile } = fixture();
  const bytes = Array.from({ length: 64 }, (_, i) => i);
  assert.throws(() => loadConfig({ ...cfg, keys: { ...cfg.keys, admin: bytes } }), /keys are file paths in the config, never values/);
  assert.throws(() => loadConfig({ ...cfg, keys: { ...cfg.keys, admin: join(dir, "nope.json") } }), /config\.keys\.admin: no such file/);
  assert.throws(() => loadConfig({ ...cfg, keys: { ...cfg.keys, oracle: keyFile("open", 0o644) } }), /open to group or others/);
  assert.throws(() => loadConfig({ ...cfg, keys: { ...cfg.keys, guardians: [cfg.keys.payer] } }), /exactly two guardian keypair files/);
  // And the message never quotes what was given in place of a path.
  try {
    loadConfig({ ...cfg, keys: { ...cfg.keys, admin: bytes } });
  } catch (e) {
    assert.ok(!e.message.includes("62,63"), "the refusal does not echo key bytes");
  }
  rmSync(dir, { recursive: true });
});

test("the cluster is devnet or a local validator, and the values are checked", () => {
  const { cfg, dir } = fixture();
  assert.throws(() => loadConfig({ ...cfg, cluster: "mainnet-beta" }), /runs on "devnet" or "localnet" only/);
  assert.throws(() => loadConfig({ ...cfg, cluster: "testnet" }), /devnet" or "localnet" only/);
  assert.throws(() => loadConfig({ ...cfg, rpc: "wss://x" }), /config\.rpc: must be an http\(s\) URL/);
  assert.throws(() => loadConfig({ ...cfg, mint: "not-a-key" }), /config\.mint: must be a base58 address/);
  assert.throws(() => loadConfig({ ...cfg, siteOrigins: ["https://demo.example/path"] }), /list of origins/);
  assert.throws(() => loadConfig({ ...cfg, venues: { ...cfg.venues, plain: { ...cfg.venues.plain, pool: "18446744073709551616" } } }), /from 0 to 2\^64 - 1/);
  assert.throws(() => loadConfig({ ...cfg, venues: { ...cfg.venues, plain: { ...cfg.venues.plain, pool: 1.5 } } }), /whole number/);
  assert.throws(() => loadConfig({ ...cfg, keeper: { everyS: 0 } }), /config\.keeper\.everyS: must be a whole number of seconds/);
  assert.throws(() => loadConfig({ ...cfg, venues: { plain: cfg.venues.plain, bulkhead: { ...cfg.venues.bulkhead, program: cfg.venues.plain.program } } }), /the same program/);
  rmSync(dir, { recursive: true });
});

test("never mainnet: the genesis hash decides, whatever the config says", async () => {
  assert.match(clusterProblem("devnet", GENESIS["mainnet-beta"]), /mainnet-beta/);
  assert.match(clusterProblem("localnet", GENESIS["mainnet-beta"]), /mainnet-beta/);
  assert.equal(clusterProblem("devnet", GENESIS.devnet), null);
  assert.match(clusterProblem("devnet", "8e82fvcYb6FAgqKXWWAkd6kPzZbHqPB9wqxHHHSPNQ4p"), /config\.cluster is devnet, but/);
  assert.equal(clusterProblem("localnet", "8e82fvcYb6FAgqKXWWAkd6kPzZbHqPB9wqxHHHSPNQ4p"), null, "a local validator's own genesis");
  assert.match(clusterProblem("localnet", GENESIS.devnet), /serves a public cluster/);
  assert.match(clusterProblem("localnet", GENESIS.testnet), /serves a public cluster/);
  const rpc = (genesis) => ({ call: async (m) => (m === "getGenesisHash" ? genesis : assert.fail(`asked ${m} before the cluster check`)) });
  await assert.rejects(refuseMainnet(rpc(GENESIS["mainnet-beta"]), "devnet"), /refusing to start: the RPC serves mainnet-beta/);
  assert.equal(await refuseMainnet(rpc(GENESIS.devnet), "devnet"), GENESIS.devnet);
});

// --- the RPC proxy, rate limits ---------------------------------------------------------

test("the RPC allowlist is the spec's, and nothing else passes", () => {
  assert.deepEqual([...RPC_ALLOWLIST].sort(), ["getAccountInfo", "getBalance", "getLatestBlockhash", "getMultipleAccounts", "getSignatureStatuses", "getTokenAccountBalance", "getTransaction", "sendTransaction", "simulateTransaction"]);
  for (const m of RPC_ALLOWLIST) assert.deepEqual(rpcRequestCheck({ jsonrpc: "2.0", id: 1, method: m, params: [] }), { ok: true });
  for (const m of ["getProgramAccounts", "requestAirdrop", "getSignaturesForAddress", "getaccountinfo", "getAccountInfo "]) assert.equal(rpcRequestCheck({ method: m }).status, 403, m);
  assert.equal(rpcRequestCheck([{ method: "getBalance" }]).status, 400, "no batches");
  assert.equal(rpcRequestCheck("getBalance").status, 400);
  assert.equal(rpcRequestCheck({ params: [] }).status, 400);
  assert.equal(rpcRequestCheck({ method: "getBalance", params: { a: 1 } }).status, 400);
});

test("rate limits: a burst, then the refill, per client and per class", () => {
  const l = new RateLimiter({ rpc: { capacity: 3, perMs: 1 / 1000 }, faucet: { capacity: 1, perMs: 1 / 3_600_000 } });
  const t0 = 1_000_000;
  for (let i = 0; i < 3; i++) assert.equal(l.take("a", "rpc", t0).ok, true);
  const no = l.take("a", "rpc", t0);
  assert.deepEqual(no, { ok: false, retryAfterS: 1 });
  assert.equal(l.take("b", "rpc", t0).ok, true, "another client has its own bucket");
  assert.equal(l.take("a", "faucet", t0).ok, true, "another class has its own bucket");
  assert.equal(l.take("a", "faucet", t0 + 60_000).ok, false);
  assert.equal(l.take("a", "rpc", t0 + 1_000).ok, true, "one token a second");
  assert.equal(l.take("a", "rpc", t0 + 1_000).ok, false);
  assert.equal(l.take("a", "other", t0).ok, true, "an unlimited class");
  l.prune(t0 + 10 * 3_600_000);
  assert.equal(l.buckets.size, 0, "full buckets are forgotten");
  const r = limitRules(DEFAULTS.limits);
  assert.equal(r.faucet.capacity, 3);
  assert.equal(r.rpc.perMs, 10 / 1000);
});

// --- one theft at a time, and the stream ------------------------------------------------

/** A fake theft: a step, then waits for `gate`, then done and a janitor step. */
function fakeRun(gate, calls) {
  return async function* (venue, key, opts = {}) {
    calls.push(opts.variant ? [venue, key, opts.variant] : [venue, key]);
    yield { type: "step", step: "thief", label: `a thief on ${LABELS[venue]}`, signature: "sig1" };
    await gate.promise;
    yield { type: "step", step: "payout 1", label: "paid", signature: "sig2", kind: "payout", amount: 5n, outcome: { backed: 0n, instant: 5n, queued: 0n, ticketId: 0n, etaS: 0 } };
    yield { type: "done", totals: { ordered: 5n, paid: 5n, queued: 0n, cancelled: 0n, frozenAfterMs: 1200, vaultBefore: 100n, vaultAfter: 95n } };
    yield { type: "janitor", step: "sweep", label: "swept", signature: "sig3" };
  };
}
const deferred = () => {
  let resolve;
  const promise = new Promise((r) => (resolve = r));
  return { promise, resolve };
};

test("one theft at a time per venue: a second request joins the running one, and sees what it missed", async () => {
  const gate = deferred();
  const calls = [];
  const finished = [];
  const desk = new TheftDesk(fakeRun(gate, calls), { onFinish: (t) => finished.push(t) });
  const a = desk.open("bulkhead", "oracle");
  await sleep(10);
  const b = desk.open("bulkhead", "admin");
  const c = desk.open("plain", "admin");
  assert.equal(a.joined, false);
  assert.equal(b.joined, true);
  assert.equal(b.theft, a.theft, "the same theft");
  assert.equal(c.joined, false, "the other venue runs its own");
  const seen = [];
  desk.listen(b.theft, (e) => seen.push(e.type));
  assert.deepEqual(seen, ["step"], "what happened before joining is replayed");
  gate.resolve();
  await a.theft.finished;
  await c.theft.finished;
  assert.deepEqual(seen, ["step", "step", "done", "janitor", "end"]);
  assert.deepEqual(calls, [["bulkhead", "oracle"], ["plain", "admin"]], "the joining request started nothing");
  assert.equal(finished.length, 2);
  const d = desk.open("bulkhead", "resolver");
  assert.equal(d.joined, false, "once it ended, the next request starts a new one");
  assert.notEqual(d.theft.id, a.theft.id);
  await d.theft.finished;
  const late = [];
  desk.listen(a.theft, (e) => late.push(e.type));
  assert.deepEqual(late, ["step", "step", "done", "janitor", "end"], "a finished theft replays whole");
});

test("a theft that throws ends with an error event, and the venue is free again", async () => {
  const desk = new TheftDesk(async function* () {
    yield { type: "step", step: "thief", label: "x" };
    throw new Error("the RPC went away");
  });
  const { theft } = desk.open("plain", "admin");
  await theft.finished;
  assert.deepEqual(theft.events.map((e) => e.type), ["step", "error", "end"]);
  assert.match(theft.events[1].error, /the RPC went away/);
  assert.equal(desk.running.size, 0);
  assert.equal(historyEntry(theft).error, "the RPC went away");
});

test("an event is one server-sent frame, BigInt as decimal strings", () => {
  assert.equal(sseFrame("done", { paid: 5n, at: 1 }), 'event: done\ndata: {"paid":"5","at":1}\n\n');
  assert.equal(jsonText({ v: U64_MAX }), '{"v":"18446744073709551615"}');
});

/** The API over fake parts, on a free port. */
async function serve(t, parts = {}) {
  const gate = parts.gate ?? deferred();
  const calls = [];
  const history = new History(null);
  const desk = new TheftDesk(fakeRun(gate, calls), { onFinish: (t) => history.add(historyEntry(t)) });
  const forwarded = [];
  const cfg = { siteOrigins: ["https://demo.example"], limits: { ...DEFAULTS.limits, ...(parts.limits ?? {}) }, trustProxy: parts.trustProxy ?? false };
  const lines = [];
  const app = createApp({
    cfg,
    world: async () => ({ cluster: "devnet", rpcPath: "/api/rpc" }),
    state: async () => ({ venues: { plain: { pool: 7n } } }),
    faucet: parts.faucet ?? (async (owner) => ({ signature: "fsig", usdc: 10_000_000_000n, sol: 0.05, owner })),
    desk,
    history,
    forwardRpc: async (text) => {
      forwarded.push(JSON.parse(text));
      return { status: 200, body: JSON.stringify({ jsonrpc: "2.0", id: 1, result: { value: 42 } }) };
    },
    traceFile: parts.traceFile ?? null,
    log: (l) => lines.push(l),
  });
  const server = createServer(app);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const close = () => new Promise((r) => {
    server.closeAllConnections();
    server.close(r);
  });
  t.after(close);
  return { base, server, gate, calls, forwarded, lines, history, desk, close: async () => {} };
}

async function readStream(res) {
  const out = [];
  let buf = "";
  const dec = new TextDecoder();
  for await (const chunk of res.body) {
    buf += dec.decode(chunk, { stream: true });
    for (let i = buf.indexOf("\n\n"); i >= 0; i = buf.indexOf("\n\n")) {
      const frame = buf.slice(0, i);
      buf = buf.slice(i + 2);
      if (frame.startsWith(":")) continue;
      out.push({ event: /^event: (.*)$/m.exec(frame)[1], data: JSON.parse(/^data: (.*)$/m.exec(frame)[1]) });
    }
  }
  return out;
}

test("POST /api/rob streams theft, the playbook's steps, done with its totals, the janitor's steps, end; a second request joins", async (t) => {
  const s = await serve(t);
  const post = (body) => fetch(`${s.base}/api/rob`, { method: "POST", headers: { "content-type": "application/json", origin: "https://demo.example" }, body: JSON.stringify(body) });
  const r1 = await post({ venue: "bulkhead", key: "oracle" });
  assert.equal(r1.headers.get("content-type"), "text/event-stream");
  assert.equal(r1.headers.get("access-control-allow-origin"), "https://demo.example");
  const first = readStream(r1);
  await sleep(20);
  const r2 = await post({ venue: "bulkhead", key: "resolver" });
  const second = readStream(r2);
  await sleep(20);
  s.gate.resolve();
  const [a, b] = await Promise.all([first, second]);
  assert.deepEqual(a.map((e) => e.event), ["theft", "step", "step", "done", "janitor", "end"]);
  assert.equal(a[0].data.joined, false);
  assert.equal(a[0].data.venue, "bulkhead");
  assert.equal(a[0].data.key, "oracle");
  assert.equal(b[0].data.joined, true, "the second request joined");
  assert.equal(b[0].data.id, a[0].data.id);
  assert.equal(b[0].data.key, "oracle", "it watches the theft already running, whatever key it asked for");
  assert.deepEqual(b.slice(1), a.slice(1), "and sees every event, the ones before it joined too");
  assert.deepEqual(Object.keys(a[3].data.totals).sort(), ["cancelled", "frozenAfterMs", "ordered", "paid", "queued", "vaultAfter", "vaultBefore"]);
  assert.equal(a[3].data.totals.paid, "5", "amounts as decimal strings");
  assert.deepEqual(a[1].data, { step: "thief", label: "a thief on the Bulkhead venue", signature: "sig1" }, "a step is the playbook's object, without its type");
  assert.deepEqual(s.calls, [["bulkhead", "oracle"]]);
  const h = await (await fetch(`${s.base}/api/history`)).json();
  assert.equal(h.thefts.length, 1);
  assert.deepEqual(h.thefts[0].signatures, ["sig1", "sig2"]);
  assert.deepEqual(h.thefts[0].janitor, ["sig3"]);
  assert.equal(h.thefts[0].totals.paid, "5");
  await s.close();
});

test("POST /api/rob: a watcher who leaves mid-theft is dropped from it; one who stays still gets end", async (t) => {
  const s = await serve(t);
  t.after(() => s.gate.resolve());
  const post = (body, signal) => fetch(`${s.base}/api/rob`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal });
  const leaving = new AbortController();
  const r1 = await post({ venue: "bulkhead", key: "oracle" }, leaving.signal);
  const reader = r1.body.getReader();
  const { value } = await reader.read();
  assert.match(new TextDecoder().decode(value), /^event: theft\n/, "the leaver read the first event");
  const second = readStream(await post({ venue: "bulkhead", key: "oracle" }));
  await sleep(20);
  const theft = s.desk.running.get("bulkhead");
  assert.equal(theft.listeners.size, 2, "both watchers listen");
  leaving.abort();
  await reader.read().catch(() => {});
  for (let i = 0; i < 50 && theft.listeners.size > 1; i++) await sleep(10);
  assert.equal(theft.listeners.size, 1, "the leaver's listener is gone while the theft still runs");
  s.gate.resolve();
  const b = await second;
  assert.deepEqual(b.map((e) => e.event), ["theft", "step", "step", "done", "janitor", "end"]);
  await theft.finished;
});

test("POST /api/rob refuses what is not a venue, a key or an oracle variant", async (t) => {
  const s = await serve(t);
  const post = async (body) => {
    const r = await fetch(`${s.base}/api/rob`, { method: "POST", headers: { "content-type": "application/json" }, body: typeof body === "string" ? body : JSON.stringify(body) });
    return { status: r.status, body: await r.json() };
  };
  assert.deepEqual(await post({ venue: "harbor", key: "admin" }), { status: 400, body: { error: "venue must be one of plain, bulkhead" } });
  assert.deepEqual(await post({ venue: "plain", key: "mint" }), { status: 400, body: { error: "key must be one of admin, oracle, resolver" } });
  assert.equal((await post({ venue: "plain", key: "admin", variant: "oneTransaction" })).status, 400);
  assert.equal((await post({ venue: "plain", key: "oracle", variant: "later" })).status, 400);
  assert.equal((await post({ venue: "plain", key: "resolver", variant: "patient" })).status, 400, "patience is an oracle thief's");
  assert.equal((await post("{not json")).status, 400);
  assert.deepEqual(s.calls, [], "no theft started");
  await s.close();
});

test("POST /api/rob takes the oracle's variants, the patient thief among them, and hands it to the theft", async (t) => {
  const s = await serve(t);
  s.gate.resolve();
  for (const variant of ORACLE_VARIANTS) {
    const r = await fetch(`${s.base}/api/rob`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ venue: "bulkhead", key: "oracle", variant }) });
    const events = await readStream(r);
    assert.equal(events[0].data.variant, variant);
  }
  assert.deepEqual(ORACLE_VARIANTS, ["left", "oneTransaction", "patient"]);
  assert.deepEqual(s.calls, ORACLE_VARIANTS.map((v) => ["bulkhead", "oracle", v]));
});

test("the patient thief paces against the guardian's own thresholds: its fractions of the program's figures, rounded as the guardian rounds", async () => {
  const attest = { worst1h: 40_000_000_001n, worst24h: 100_000_000_000n, worst72h: 200_000_000_000n };
  const world = { clockS: async () => 1_000, venues: { bulkhead: { vaultState: async (now) => (now === 1_000 ? { attest } : assert.fail("not the chain's clock")) } } };
  const t = await freezeThresholds(world);
  assert.deepEqual([t.hour, t.day, t.h72], [20_000_000_001n, 50_000_000_000n, 110_000_000_000n], "0.5, 0.5 and 0.55 of worst_1h, worst_24h, worst_72h");
  assert.deepEqual(t.fractions, { hour: 0.5, day: 0.5, h72: 0.55 });
  const tight = await freezeThresholds(world, { freezeFractionOfWorst1h: 0.25, freezeFractionOfWorst24h: 0, freezeFractionOfWorst72h: 0.55 });
  assert.deepEqual([tight.hour, tight.day], [10_000_000_000n, 0n], "a rule turned off is 0, which the pacing skips");
});

test("POST /api/rpc forwards an allowed request, refuses the rest, and is rate limited per IP", async (t) => {
  const s = await serve(t, { limits: { rpcBurst: 3, rpcPerS: 0.001 } });
  const rpc = (body) => fetch(`${s.base}/api/rpc`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  let r = await rpc({ jsonrpc: "2.0", id: 1, method: "getBalance", params: [k(9)] });
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { jsonrpc: "2.0", id: 1, result: { value: 42 } });
  r = await rpc({ jsonrpc: "2.0", id: 1, method: "getProgramAccounts", params: [k(9)] });
  assert.equal(r.status, 403);
  assert.match((await r.json()).error, /getProgramAccounts is not on this proxy's allowlist/);
  r = await rpc({ jsonrpc: "2.0", id: 1, method: "getBalance", params: [k(9)] });
  assert.equal(r.status, 200, "the third of a burst of three (a refused request counts too)");
  r = await rpc({ jsonrpc: "2.0", id: 1, method: "getBalance", params: [k(9)] });
  assert.equal(r.status, 429, "the fourth");
  assert.ok(Number(r.headers.get("retry-after")) > 0);
  assert.deepEqual(s.forwarded.map((f) => f.method), ["getBalance", "getBalance"], "only allowed requests reached the endpoint");
  const big = await fetch(`${s.base}/api/faucet`, { method: "POST", body: "x".repeat(70_000) });
  assert.equal(big.status, 413, "a body over 64 KiB");
  await s.close();
});

test("the faucet takes a base58 owner; its refusal is a 429 with the wait; GET routes, CORS, unknown paths, the log", async (t) => {
  const given = [];
  const s = await serve(t, {
    limits: { faucetPerHour: 100 },
    faucet: async (owner) => {
      given.push(owner);
      return given.length > 1 ? { refused: "this owner had the faucet less than 60 minutes ago", retryAfterS: 3000 } : { signature: "fsig", usdc: 10_000_000_000n, sol: 0.05 };
    },
  });
  const faucet = (body) => fetch(`${s.base}/api/faucet`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  let r = await faucet({ owner: k(7) });
  assert.deepEqual(await r.json(), { signature: "fsig", usdc: "10000000000", sol: 0.05 });
  r = await faucet({ owner: k(7) });
  assert.equal(r.status, 429);
  assert.equal(r.headers.get("retry-after"), "3000");
  assert.equal((await faucet({ owner: "0OIl" })).status, 400);
  assert.equal((await faucet({})).status, 400);
  assert.deepEqual(given, [k(7), k(7)]);
  assert.deepEqual(await (await fetch(`${s.base}/api/state`)).json(), { venues: { plain: { pool: "7" } } });
  assert.deepEqual(await (await fetch(`${s.base}/api/world`)).json(), { cluster: "devnet", rpcPath: "/api/rpc" });
  const trace = await fetch(`${s.base}/api/trace`);
  assert.equal(trace.status, 404);
  const pre = await fetch(`${s.base}/api/rob`, { method: "OPTIONS", headers: { origin: "https://demo.example" } });
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get("access-control-allow-origin"), "https://demo.example");
  const other = await fetch(`${s.base}/api/state`, { headers: { origin: "https://evil.example" } });
  assert.equal(other.headers.get("access-control-allow-origin"), null, "no other origin");
  assert.equal((await fetch(`${s.base}/api/nothing`)).status, 404);
  assert.equal((await fetch(`${s.base}/api/state`, { method: "DELETE" })).status, 405);
  assert.equal((await fetch(`${s.base}/`)).status, 404);
  for (const l of s.lines) {
    assert.deepEqual(Object.keys(l).sort().filter((x) => !["rpc", "venue", "key", "joined", "theft"].includes(x)), ["ip", "method", "ms", "path", "status"]);
    assert.ok(!JSON.stringify(l).includes(k(7)), "the request's body is not logged");
  }
  await s.close();
});

test("behind the site's proxy, the client is the last X-Forwarded-For entry; otherwise the socket's", async (t) => {
  const s = await serve(t, { trustProxy: true, limits: { readBurst: 1, readPerS: 0.001 } });
  const get = (xff) => fetch(`${s.base}/api/state`, { headers: { "x-forwarded-for": xff } });
  assert.equal((await get("6.6.6.6, 1.1.1.1")).status, 200);
  assert.equal((await get("7.7.7.7, 2.2.2.2")).status, 200, "another client, whatever it claims first");
  assert.equal((await get("9.9.9.9, 1.1.1.1")).status, 429, "the proxy's entry decides, not the client's own claim");
  await s.close();
  const u = await serve(t, { limits: { readBurst: 1, readPerS: 0.001 } });
  assert.equal((await fetch(`${u.base}/api/state`, { headers: { "x-forwarded-for": "1.1.1.1" } })).status, 200);
  assert.equal((await fetch(`${u.base}/api/state`, { headers: { "x-forwarded-for": "2.2.2.2" } })).status, 429, "without trustProxy the header means nothing");
});

test("GET /api/trace serves the recorded trace file", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "demo-trace-"));
  writeFileSync(join(dir, "t.json"), '{"scenarios":[]}');
  const s = await serve(t, { traceFile: join(dir, "t.json") });
  assert.deepEqual(await (await fetch(`${s.base}/api/trace`)).json(), { scenarios: [] });
  await s.close();
  rmSync(dir, { recursive: true });
});

test("the history keeps the last 50, newest first, survives a restart, and sums what each venue lost", () => {
  const dir = mkdtempSync(join(tmpdir(), "demo-history-"));
  const file = join(dir, "h.json");
  const h = new History(file, 50);
  for (let i = 0; i < 55; i++) h.add({ id: String(i), venue: i % 2 ? "plain" : "bulkhead", totals: { paid: String(i) } });
  assert.equal(h.items.length, 50);
  assert.equal(h.items[0].id, "54");
  const again = new History(file, 50);
  assert.deepEqual(again.items, JSON.parse(readFileSync(file, "utf8")));
  const sum = again.summary();
  assert.equal(sum.plain.thefts + sum.bulkhead.thefts, 50);
  assert.equal(sum.plain.paid, [...Array(55).keys()].filter((i) => i >= 5 && i % 2).reduce((a, b) => a + BigInt(b), 0n));
  rmSync(dir, { recursive: true });
});

test("state is cached: callers within the window share one read", async () => {
  let reads = 0;
  let now = 0;
  const f = cached(async () => ++reads, 1_000, () => now);
  assert.deepEqual(await Promise.all([f(), f(), f()]), [1, 1, 1]);
  now = 999;
  assert.equal(await f(), 1);
  now = 1_000;
  assert.equal(await f(), 2);
});

// --- the janitor's decisions --------------------------------------------------------

const TARGET = { keys: { admin: k(11), oracle: k(12), resolver: k(13) }, pool: 1_000_000n, budgetMax: 20_000n, budgetPerS: 5n };
const BULK_TARGET = { ...TARGET, budgetMax: U64_MAX, budgetPerS: 0n };
const plainSnap = (o = {}) => ({ custody: "plain", nowS: 1_000, keys: { ...TARGET.keys }, pool: 1_000_000n, collateralTotal: 5_000n, held: 1_005_000n, budgetMax: 20_000n, budgetPerS: 5n, budgetLeft: 20_000n, eventOpen: true, marketCount: 2, houseTokens: 0n, loot: [], ...o });
const bulkSnap = (o = {}) => ({ ...plainSnap(), custody: "bulkhead", budgetMax: U64_MAX, budgetPerS: 0n, budgetLeft: U64_MAX, frozenUntil: 0, pendingTickets: 0, tatShortMs: 0n, tatLongMs: 0n, shortWindowS: 3_600, longWindowS: 86_400, ...o });

test("janitor: a clean venue needs nothing", () => {
  assert.deepEqual(janitorPlan(plainSnap(), TARGET, { afterTheft: true }), []);
  assert.deepEqual(janitorPlan(bulkSnap(), BULK_TARGET, { afterTheft: true }), []);
});

test("janitor: the plain venue after a stolen admin key: sweep, refill the pool, cover what the books owe, restore the budget", () => {
  // The admin key took the whole vault (pool and the traders' 5,000) and
  // lifted the budget; the thief holds 1,005,000.
  const s = plainSnap({ pool: 0n, held: 0n, budgetMax: U64_MAX, budgetPerS: 0n, budgetLeft: U64_MAX, loot: [{ owner: k(20), tokens: k(21), amount: 1_005_000n }] });
  assert.deepEqual(janitorPlan(s, TARGET, { afterTheft: true }), [
    { type: "sweep", owner: k(20), from: k(21), amount: 1_005_000n },
    { type: "poolDeposit", amount: 1_000_000n, mint: 0n },
    { type: "coverDeficit", amount: 5_000n },
    { type: "setBudget", budgetMax: 20_000n, budgetPerS: 5n },
  ]);
});

test("janitor: the plain venue after an oracle theft: the pool from the house and new tokens, a spent budget set again only after a theft", () => {
  const s = plainSnap({ pool: 700_000n, held: 985_000n, collateralTotal: 285_000n, budgetLeft: 3n, loot: [{ owner: k(20), tokens: k(21), amount: 20_000n }], houseTokens: 5_000n });
  assert.deepEqual(janitorPlan(s, TARGET, { afterTheft: true }), [
    { type: "sweep", owner: k(20), from: k(21), amount: 20_000n },
    { type: "poolDeposit", amount: 300_000n, mint: 275_000n },
    { type: "setBudget", budgetMax: 20_000n, budgetPerS: 5n },
  ]);
  assert.deepEqual(janitorPlan(s, TARGET).map((a) => a.type), ["sweep", "poolDeposit"], "an honest withdrawal's spent budget is not the janitor's to refill");
});

test("janitor: while the guardian has tickets to cancel it waits and does nothing else", () => {
  const frozen = bulkSnap({ frozenUntil: 90_000, pendingTickets: 3, loot: [{ owner: k(20), tokens: k(21), amount: 20_000n }], pool: 700_000n });
  assert.deepEqual(janitorPlan(frozen, BULK_TARGET, { afterTheft: true }), [{ type: "wait", why: "3 ticket(s) still pending: the guardian cancels them while the venue is frozen" }]);
  const unfrozen = bulkSnap({ pendingTickets: 1 });
  assert.match(janitorPlan(unfrozen, BULK_TARGET, { afterTheft: true })[0].why, /the guardian has not acted/);
});

test("janitor: the Bulkhead venue after a theft: sweep, refill, a new event market, then unfreeze and reset the backlog", () => {
  const s = bulkSnap({ frozenUntil: 90_000, pool: 990_000n, eventOpen: false, marketCount: 2, tatShortMs: 1_000n * 1000n + 7_000_000n, loot: [{ owner: k(20), tokens: k(21), amount: 30_000n }] });
  assert.deepEqual(janitorPlan(s, BULK_TARGET, { afterTheft: true }).map((a) => a.type), ["sweep", "poolDeposit", "newEventMarket", "unfreeze", "resetBacklog"]);
  assert.deepEqual(janitorPlan(s, BULK_TARGET).map((a) => a.type), ["sweep", "poolDeposit", "newEventMarket"], "a freeze the service did not cause is left for people");
  // A backlog at "just emptied" or less is no backlog to reset.
  const emptied = bulkSnap({ tatShortMs: 1_000n * 1000n + 3_600_000n, tatLongMs: 1_000n * 1000n + 86_400_000n });
  assert.deepEqual(janitorPlan(emptied, BULK_TARGET, { afterTheft: true }), []);
  assert.deepEqual(janitorPlan(bulkSnap({ tatLongMs: 1_000n * 1000n + 86_400_001n }), BULK_TARGET, { afterTheft: true }), [{ type: "resetBacklog" }]);
  // No budget is the Bulkhead venue's configuration: a lifted budget there is no change.
  assert.deepEqual(janitorPlan(bulkSnap({ budgetLeft: 0n }), BULK_TARGET, { afterTheft: true }), []);
});

test("janitor: keys a playbook rotated are put back, by the admin key on the venue", () => {
  const s = plainSnap({ keys: { admin: k(30), oracle: k(31), resolver: k(13) } });
  assert.deepEqual(janitorPlan(s, TARGET), [{ type: "setKeys", admin: k(30) }]);
});

// --- the keeper, the faucet -------------------------------------------------------------

test("the keeper posts Pyth's price in USDC base units, rounded down", () => {
  const captured = JSON.parse(readFileSync(new URL("./pyth-sol-usd.json", import.meta.url), "utf8"));
  const { update } = readPriceUpdate(Uint8Array.from(Buffer.from(captured.devnet.value.data[0], "base64")));
  assert.equal(venuePrice(update), 72_597_195n, "$72.59719506 at exponent -8 is 72,597,195 base units");
  assert.equal(venuePrice({ price: 15_000n, expo: -2 }), 150_000_000n);
  assert.equal(venuePrice({ price: 7n, expo: -7 }), 0n);
  assert.equal(venuePrice({ price: 0n, expo: -8 }), null);
  assert.equal(venuePrice({ price: -5n, expo: -8 }), null);
});

test("the keeper stamps a price with the chain's clock, only when it is newer than the last", () => {
  assert.equal(postTime(100, 101), 101);
  assert.equal(postTime(101, 101), null, "two prices in one second are refused");
  assert.equal(postTime(105, 101), null);
  const perp = { status: 0, priceAt: 100, price: 5n, maxAgeS: 60 };
  assert.equal(keeperShouldPost(perp, 101, { kind: "perp", price: 5n }), true, "a perpetual follows Pyth every tick");
  assert.equal(keeperShouldPost(perp, 100, { kind: "perp", price: 5n }), false);
  const event = { status: 0, priceAt: 100, price: 100_000n, maxAgeS: 60 };
  assert.equal(keeperShouldPost(event, 129, { kind: "event", price: 100_000n }), false);
  assert.equal(keeperShouldPost(event, 130, { kind: "event", price: 100_000n }), true, "at half its age");
  assert.equal(keeperShouldPost(event, 101, { kind: "event", price: 200_000n }), true, "a price that is not the configured one");
  assert.equal(keeperShouldPost({ ...event, status: 1 }, 500, { kind: "event", price: 100_000n }), false, "never on a resolved market");
  assert.equal(keeperShouldPost(null, 500, { kind: "perp", price: 1n }), false);
});

test("the faucet: once per owner per hour", () => {
  const last = new Map();
  assert.deepEqual(faucetAllowed(last, "a", 0, 3_600), { ok: true });
  last.set("a", 1_000_000);
  assert.deepEqual(faucetAllowed(last, "a", 1_000_000 + 600_000, 3_600), { ok: false, retryAfterS: 3_000 });
  assert.deepEqual(faucetAllowed(last, "a", 1_000_000 + 3_600_000, 3_600), { ok: true });
  assert.deepEqual(faucetAllowed(last, "b", 1_000_000, 3_600), { ok: true });
});

// --- what the playbooks count with --------------------------------------------------------

test("a theft's totals: asked, arrived, queued, refused, and when the first payouts landed", () => {
  const o = (backed, instant, queued) => ({ backed, instant, queued, ticketId: 7n, etaS: 99 });
  const steps = [
    { step: "thief", at: 1 },
    { step: "payout 1", kind: "payout", amount: 30n, outcome: o(10n, 20n, 0n), at: 10 },
    { step: "payout 2", kind: "payout", amount: 10n, outcome: o(0n, 0n, 10n), ticket: k(40), at: 20 },
    { step: "payout 3", kind: "payout", amount: 10n, error: { name: "QueueFull", code: 8026 }, at: 30 },
  ];
  assert.deepEqual(totals(steps), {
    ordered: 50n, paid: 30n, backed: 10n, instant: 20n, queued: 10n, refused: 1, deposited: 0n,
    tickets: [{ ticket: k(40), ticketId: 7n, amount: 10n, etaS: 99 }], firstPayoutAt: 10, firstUnbackedAt: 10,
  });
  const ownFirst = totals([{ kind: "payout", amount: 5n, outcome: o(5n, 0n, 0n), at: 3 }, { kind: "payout", amount: 5n, outcome: o(0n, 5n, 0n), at: 8 }]);
  assert.deepEqual([ownFirst.firstPayoutAt, ownFirst.firstUnbackedAt], [3, 8], "a backed payout is not an unbacked one");
});

test("a payout's outcome in words, and amounts as a person reads them", () => {
  assert.equal(outcomeWords({ backed: 10_000_000_000n, instant: 20_000_000_000n, queued: 0n, etaS: 0 }, "bulkhead"), "10,000 USDC of its own deposit paid now, 20,000 USDC paid now from the limited lane");
  assert.equal(outcomeWords({ backed: 0n, instant: 0n, queued: 10_000_000_000n, etaS: 1_796_268_000 }, "bulkhead"), "10,000 USDC queued until 2026-12-03T03:20:00Z");
  assert.equal(outcomeWords({ backed: 0n, instant: 5n, queued: 0n, etaS: 0 }, "plain"), "0 USDC paid now".replace("0 USDC", usdc(5n)));
  assert.equal(usdc(1_700_000n), "1.7 USDC");
});

test("a refusal is named by the program that refused it", () => {
  assert.deepEqual(describeError({ InstructionError: [0, { Custom: 9026 }] }), { code: 9026, name: "BudgetExhausted", program: "Quay", instruction: 0 });
  assert.deepEqual(describeError({ InstructionError: [0, { Custom: 8026 }] }), { code: 8026, name: "QueueFull", program: "Vault", instruction: 0 });
  assert.deepEqual(describeError({ InstructionError: [1, { Custom: 1 }] }), { code: 1, name: "InsufficientFunds", program: "Token", instruction: 1 });
  assert.deepEqual(describeError({ InstructionError: [0, "NotEnoughAccountKeys"] }), { name: "NotEnoughAccountKeys", instruction: 0 });
  assert.equal(describeError(null), null);
});

test("every Quay error code has its own name, read from the program's source", () => {
  const src = readFileSync(new URL("../../programs/quay/src/error.rs", import.meta.url), "utf8");
  const pairs = [...src.matchAll(/^\s*([A-Z]\w*) = (\d+),/gm)].map((m) => [m[1], Number(m[2])]);
  assert.equal(pairs.length, 33);
  for (const [name, code] of pairs) assert.equal(errorName({ InstructionError: [0, { Custom: code }] }), name, `${code}`);
});

test("reset_backlog: the Vault's instruction 16, protocol, vault (writable), a signing guardian", async () => {
  const vc = await new VaultClient(k(50), k(51)).init();
  const ix = vc.resetBacklog(k(52), k(53));
  assert.deepEqual(Array.from(ix.data), [16]);
  assert.deepEqual(ix.accounts.map((a) => [b58encode(a.pubkey), !!a.writable, !!a.signer]), [[b58encode(vc.protocol), false, false], [k(52), true, false], [k(53), false, true]]);
  assert.deepEqual(b58decode(k(50)), key(k(50)));
});

// --- what the site reads: paths, the freeze's rule, stolen, exact amounts, the faucet, the proxy

test("the trace names no machine: paths under the repository become relative, in any string, however deep", () => {
  const root = "/Users/someone/Downloads/bulkhead";
  const trace = {
    guardianConfig: { guardianKey: `${root}/target/e2e/quay/keys/guardian0.json`, stateFile: `${root}/target/e2e/quay/guardian-a.state.json` },
    guardian: [{ msg: `config ${root}/target/e2e/quay/guardian-a.json read`, t: "2026-12-03T00:00:00Z" }],
    // A case-insensitive file system spells the same directory two ways.
    detail: "at file:///users/someone/downloads/bulkhead/cloud/demo/theft.mjs:12",
    root,
    sibling: "/Users/someone/Downloads/bulkhead-old/x",
    amounts: [5n, 7],
    plain: "/api/rpc and 1h/24h",
  };
  const r = repoRelative(trace, [root]);
  assert.equal(r.guardianConfig.guardianKey, "target/e2e/quay/keys/guardian0.json");
  assert.equal(r.guardian[0].msg, "config target/e2e/quay/guardian-a.json read");
  assert.equal(r.detail, "at cloud/demo/theft.mjs:12");
  assert.equal(r.root, ".");
  assert.equal(r.sibling, trace.sibling, "another directory sharing the prefix is not under the root");
  assert.deepEqual(r.amounts, [5n, 7]);
  assert.equal(r.plain, trace.plain);
  // What is left absolute is found, so the run can refuse it.
  assert.deepEqual(absolutePaths(jsonText(r), ["/Users/someone"]), ["/Users/someone/Downloads/bulkhead-old/x", "/Users/someone"]);
  assert.deepEqual(absolutePaths(jsonText(repoRelative({ ...trace, sibling: null }, [root])), ["/Users/someone"]), []);
  assert.deepEqual(absolutePaths('{"x":"/home/ci/work/a.json","y":"/tmp/z"}'), ["/home/ci/work/a.json", "/tmp/z"]);
});

test("which rule froze: the first freeze the guardian logged after the theft began, in its own words", () => {
  const dir = mkdtempSync(join(tmpdir(), "demo-guardian-"));
  const log = join(dir, "guardian.log");
  const line = (o) => JSON.stringify(o);
  writeFileSync(log, [
    line({ t: "2026-12-03T00:00:00.000Z", action: "freeze", reason: "unbacked outflow to non-allowlisted owners in the last hour: 2 ≥ 1 (0.5 × worst_1h)", signature: "old" }),
    "not json",
    line({ t: "2026-12-03T00:01:00.000Z", msg: "price watch x: the venue's price 290 differs from its reference 72" }),
    line({ t: "2026-12-03T00:01:01.000Z", action: "freeze", reason: "price watch bulkhead SOL-PERP: the venue's price 290 differs from its reference 72", signature: "new" }),
    line({ t: "2026-12-03T00:01:02.000Z", action: "freeze", reason: "unbacked outflow ...", signature: "later" }),
    line({ t: "2026-12-03T00:01:03.000Z", action: "freeze", reason: "sent without landing" }),
    '{"t":"2026-12-03T00:01:04.000Z","action":"freeze","re',
  ].join("\n"));
  const since = Date.parse("2026-12-03T00:00:30Z");
  assert.deepEqual(guardianFreeze(log, since), { rule: "price watch", reason: "price watch bulkhead SOL-PERP: the venue's price 290 differs from its reference 72", signature: "new", t: "2026-12-03T00:01:01.000Z" });
  assert.equal(guardianFreeze(log, 0).rule, "outflow", "an earlier one, when the theft began earlier");
  assert.deepEqual(guardianFreeze(log, Date.parse("2026-12-03T00:01:02.500Z")), { rule: null, reason: null }, "a freeze line without a signature never landed");
  assert.deepEqual(guardianFreeze(join(dir, "none.log"), 0), { rule: null, reason: null });
  assert.deepEqual(guardianFreeze(null, 0), { rule: null, reason: null });
  assert.equal(freezeRuleOf("price watch a: ..."), "price watch");
  assert.equal(freezeRuleOf("unbacked outflow to non-allowlisted owners in the last 72 hours: ..."), "outflow");
  rmSync(dir, { recursive: true });
});

test("stolen leaves the thieves' own stakes out: unbacked on the Bulkhead venue, beyond the deposit on the plain one", () => {
  assert.equal(stolenOf("bulkhead", { paid: 30n, instant: 20n, deposited: 10n }), 20n);
  assert.equal(stolenOf("plain", { paid: 20n, instant: 20n, deposited: 10n }), 10n, "the plain venue pays the stake back out of the same lane");
  assert.equal(stolenOf("plain", { paid: 1_005n, instant: 1_005n, deposited: 0n }), 1_005n, "a stolen admin key put nothing in");
  assert.equal(stolenOf("plain", { paid: 5n, instant: 5n, deposited: 10n }), 0n, "never below zero");
  const t = totals([{ kind: "deposit", amount: 10n }, { kind: "deposit", amount: 3n, error: { name: "x" } }, { kind: "payout", amount: 30n, outcome: { backed: 10n, instant: 20n, queued: 0n, ticketId: 0n, etaS: 0 }, at: 1 }]);
  assert.equal(t.deposited, 10n, "a refused deposit put nothing in");
  const theft = { id: "x", venue: "bulkhead", key: "oracle", variant: "left", startedAt: "s", endedAt: "e", events: [{ type: "done", totals: { ordered: 60n, paid: 30n, stolen: 20n, backed: 10n, instant: 20n, queued: 30n, cancelled: 30n, frozenAfterMs: 5, vaultBefore: 1n, vaultAfter: 0n, freeze: { rule: "outflow", reason: "r" } } }] };
  const e = historyEntry(theft);
  assert.equal(e.totals.stolen, 20n);
  assert.equal(e.totals.paid, 30n, "paid kept as it was");
  assert.equal(e.totals.rule, "outflow");
  const h = new History(null);
  h.add(e);
  h.add({ ...e, totals: { ...e.totals, paid: "20", stolen: "10" }, venue: "plain" });
  h.add({ venue: "plain", totals: { paid: "7" } }); // recorded before stolen existed
  assert.deepEqual(h.summary(), { plain: { thefts: 2, paid: 27n, stolen: 10n }, bulkhead: { thefts: 1, paid: 30n, stolen: 20n } });
});

test("amounts are written exactly, in BigInt: grouped, the fraction to its last digit", () => {
  assert.equal(exactUnits(10_043_673_437n), "10,043.673437", "not 10,044");
  assert.equal(exactUnits(20_000_000_000n), "20,000");
  assert.equal(exactUnits(1_700_000n), "1.7");
  assert.equal(exactUnits(5n), "0.000005");
  assert.equal(exactUnits(0n), "0");
  assert.equal(exactUnits(U64_MAX), "18,446,744,073,709.551615", "past 2^53, to the unit");
  assert.equal(exactUnits(-1_500_000n), "-1.5");
  assert.equal(exactUnits(72_597_195n, 6), "72.597195");
  assert.equal(exactUnits(1_234n, 0), "1,234");
  assert.equal(usdc(10_043_673_437n), "10,043.673437 USDC");
  assert.equal(outcomeWords({ backed: 10_000_000_000n, instant: 43_673_437n, queued: 0n, etaS: 0 }, "bulkhead"), "10,000 USDC of its own deposit paid now, 43.673437 USDC paid now from the limited lane");
});

test("the faucet's answer has the SOL as lamports, a decimal string, beside the number", async () => {
  const sent = [];
  const world = { fund: async (owner, a) => (sent.push([owner, a]), { signature: "sig", tokens: k(60) }) };
  const f = new Faucet(world, { usdc: 10_000_000_000n, lamports: 50_000_000n, perOwnerS: 3_600 });
  const r = await f.give(k(61), 1_000);
  assert.deepEqual(JSON.parse(jsonText(r)), { signature: "sig", usdc: "10000000000", sol: 0.05, lamports: "50000000", tokens: k(60) });
  assert.deepEqual(sent, [[k(61), { usdc: 10_000_000_000n, lamports: 50_000_000n }]]);
  assert.match((await f.give(k(61), 2_000)).refused, /less than 60 minutes ago/);
});

test("a service on loopback for a site elsewhere, with trustProxy off, warns at start: behind a proxy every visitor is one address", () => {
  const base = { listen: { port: 1 }, siteOrigins: ["https://demo.example"], trustProxy: false };
  assert.match(proxyWarning(base), /per-IP limits act as one limit for everyone/);
  assert.equal(proxyWarning({ ...base, trustProxy: true }), null);
  assert.equal(proxyWarning({ ...base, siteOrigins: ["http://localhost:8000", "http://127.0.0.1:8000", "http://[::1]:8000"] }), null, "a site on this machine needs no proxy");
  assert.equal(proxyWarning({ ...base, listen: { host: "0.0.0.0", port: 1 } }), null, "not on loopback: visitors arrive themselves");
  assert.match(proxyWarning({ ...base, listen: { host: "::1", port: 1 } }), /::1/);
  assert.equal(proxyWarning({ ...base, siteOrigins: [] }), null);
  const { cfg, dir } = fixture();
  assert.equal(loadConfig({ ...cfg, guardianLog: "/var/log/guardian.log" }).guardianLog, "/var/log/guardian.log", "guardianLog is a setting");
  assert.throws(() => loadConfig({ ...cfg, guardianLog: 5 }), /config\.guardianLog: must be a non-empty string/);
  rmSync(dir, { recursive: true });
});
