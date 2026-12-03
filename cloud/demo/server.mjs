#!/usr/bin/env node
// The demo service: one process, plain node:http, for devnet and local
// validators only. It runs the price keeper, the faucet and the janitor
// (bots.mjs), runs thefts on request (theft.mjs over playbooks.mjs), and
// serves the site's API:
//
//   GET  /api/world     cluster, program ids, both venues' addresses (venue,
//                       markets with kind and name, mint, vault accounts), the
//                       Vault program and protocol, the RPC path for the site
//   GET  /api/state     both venues now (cached 1 s): custody, pool, collateral,
//                       budget, markets; for the Bulkhead venue the status
//                       page's figures; and the thefts so far
//   POST /api/rpc       a JSON-RPC request, proxied to the configured endpoint
//                       if its method is on the allowlist, else 403
//   POST /api/faucet    { owner }: a little SOL and test USDC, once per owner
//                       per `faucet.perOwnerS`
//   POST /api/rob       { venue: "plain"|"bulkhead", key: "admin"|"oracle"|
//                       "resolver", variant?: "left"|"oneTransaction"|"patient"
//                       (the oracle key only) }: a text/event-stream of the
//                       theft; a second request on a venue with a theft
//                       running joins that theft's stream
//   GET  /api/history   the last 50 thefts, with their totals and signatures
//   GET  /api/trace     the recorded end-to-end trace (the site's fallback)
//
// Errors are `{ "error": "..." }` with a 4xx or 5xx. Amounts are base units as
// decimal strings. Every request is one JSON line in the log; keys and
// request bodies never are.
//
//   node cloud/demo/server.mjs <config.json>
//
// The config is one JSON file, checked before anything runs (`loadConfig`):
// an unknown setting, a wrong type or a key given as a value instead of a
// file path refuses the start. Its settings (SHAPE below has every one):
//
//   cluster        "devnet" or "localnet"; the RPC's genesis hash must agree
//   rpc            the endpoint the service reads, sends and proxies to
//   listen         { host (default 127.0.0.1), port }
//   siteOrigins    the site's origins, for CORS (scheme://host[:port])
//   trustProxy     false by default. Behind a reverse proxy (the site's host
//                  forwarding /api/*), every request arrives from the proxy's
//                  address: without trustProxy every visitor shares that one
//                  address and the per-IP limits become one global limit. With
//                  it, the client is the last X-Forwarded-For entry, the one
//                  the proxy appended. Set it only behind a proxy: exposed
//                  directly, a client could name any address it likes there.
//   vaultProgram, mint, tokenProgram, houseTokens, venues { plain, bulkhead:
//                  { program, pool, budgetMax, budgetPerS } }, pyth { account,
//                  feedId }: the venues as deployed
//   keys           file paths of the payer, admin, oracle, resolver, house and
//                  mint authority keys, and of two guardian keys
//   guardianLog    the path of the guardian's log (its JSON lines), optional:
//                  with it, a theft's `done.freeze` says which rule froze the
//                  venue (`rule`: "price watch" or "outflow") and why (`reason`)
//   keeper, faucet, playbook, theft, limits, eventPrice, eventMaxAgeS,
//   thiefLamports, marketNames, traceFile, historyFile: see DEFAULTS Before it reads anything else the service asks
// the RPC for its genesis hash and refuses mainnet (and any cluster other than
// the one configured), as the guardian's cluster check does.
//
// The service holds the demo venues' admin, oracle and resolver keys, a mint
// authority for a test token, and two guardian keys for the janitor's
// unfreeze (see bots.mjs for what it does with those, and why a real venue
// never puts them on one host).

import { createServer } from "node:http";
import { readFileSync, writeFileSync, existsSync, statSync, renameSync } from "node:fs";
import { Rpc, GENESIS, b58encode, b58decode } from "../lib/solana.mjs";
import { offsetOf, LAYOUTS, budgetLeft } from "../lib/quay.mjs";
import { openWorld, jsonText, VENUES, LABELS, U64_MAX } from "./world.mjs";
import { PriceKeeper, Faucet } from "./bots.mjs";
import { runTheft } from "./theft.mjs";
import { THEFTS } from "./playbooks.mjs";

// --- the config --------------------------------------------------------------------

/**
 * How a stolen oracle key is used (playbooks.mjs `stolenOracle`): the false
 * price left on chain and the profit taken at once; posted, used and put back
 * inside one transaction; or left on chain and the profit taken in pieces
 * paced under the guardian's freeze thresholds.
 */
export const ORACLE_VARIANTS = ["left", "oneTransaction", "patient"];

/** The JSON-RPC methods the site may call through the service. */
export const RPC_ALLOWLIST = new Set(["getAccountInfo", "getMultipleAccounts", "getLatestBlockhash", "getBalance", "getTokenAccountBalance", "getSignatureStatuses", "getTransaction", "simulateTransaction", "sendTransaction"]);

const BASE58_KEY = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const SHAPE = {
  cluster: "cluster", rpc: "url", listen: { host: "string", port: "port" }, siteOrigins: "origins", trustProxy: "boolean",
  vaultProgram: "address", mint: "address", tokenProgram: "address", houseTokens: "address",
  venues: { plain: "venue", bulkhead: "venue" },
  keys: { payer: "path", admin: "path", oracle: "path", resolver: "path", house: "path", mintAuthority: "path", guardians: "paths" },
  pyth: { account: "address", feedId: "feedId" },
  eventPrice: "u64", eventMaxAgeS: "seconds", thiefLamports: "u64", marketNames: { perp: "string", event: "string" },
  keeper: { everyS: "seconds", maxPythAgeS: "seconds" },
  faucet: { usdc: "u64", lamports: "u64", perOwnerS: "seconds" },
  playbook: { stake: "u64", piece: "u64", falsePriceMultiple: "u64", stopAfterUnpaid: "count" },
  theft: { freezeWaitS: "seconds", cancelWaitS: "seconds", janitorWaitS: "seconds" },
  limits: { rpcPerS: "rate", rpcBurst: "count", readPerS: "rate", readBurst: "count", faucetPerHour: "count", robPerHour: "count" },
  traceFile: "string", historyFile: "string", guardianLog: "string",
};
const VENUE_SHAPE = { program: "address", pool: "u64", budgetMax: "u64", budgetPerS: "u64" };
const REQUIRED = ["cluster", "rpc", "listen", "vaultProgram", "mint", "venues", "keys", "pyth"];
const REQUIRED_KEYS = ["payer", "admin", "oracle", "resolver", "house", "mintAuthority", "guardians"];

/** Defaults for what a config may leave out. */
export const DEFAULTS = {
  siteOrigins: [], trustProxy: false, eventPrice: 100_000n, eventMaxAgeS: 60, thiefLamports: 200_000_000n,
  marketNames: { perp: "SOL/USD perpetual", event: "Yes/no event" },
  keeper: { everyS: 5, maxPythAgeS: 120 },
  faucet: { usdc: 10_000_000_000n, lamports: 50_000_000n, perOwnerS: 3_600 },
  playbook: {},
  theft: { freezeWaitS: 30, cancelWaitS: 120, janitorWaitS: 120 },
  limits: { rpcPerS: 10, rpcBurst: 40, readPerS: 5, readBurst: 20, faucetPerHour: 3, robPerHour: 20 },
};

function checkValue(v, type, at) {
  const fail = (what) => {
    throw new Error(`${at}: ${what}`);
  };
  switch (type) {
    case "cluster":
      if (v !== "devnet" && v !== "localnet") fail(`${JSON.stringify(v)}: the demo service runs on "devnet" or "localnet" only`);
      return v;
    case "url":
      if (typeof v !== "string" || !/^https?:\/\/[^\s]+$/.test(v)) fail("must be an http(s) URL");
      return v;
    case "string":
      if (typeof v !== "string" || !v) fail("must be a non-empty string");
      return v;
    case "boolean":
      if (typeof v !== "boolean") fail("must be true or false");
      return v;
    case "port":
      if (!Number.isInteger(v) || v < 0 || v > 65_535) fail("must be a port number");
      return v;
    case "origins":
      if (!Array.isArray(v) || !v.every((o) => typeof o === "string" && /^https?:\/\/[^/\s]+$/.test(o))) fail("must be a list of origins (scheme://host[:port], no path)");
      return v;
    case "address":
      if (typeof v !== "string" || !BASE58_KEY.test(v) || b58decode(v).length !== 32) fail("must be a base58 address");
      return v;
    case "feedId":
      if (typeof v !== "string" || !/^(0x)?[0-9a-fA-F]{64}$/.test(v)) fail("must be a Pyth feed id (64 hex digits)");
      return v;
    case "path":
      // Keys are file paths, never values: a key in a config is a key in
      // every copy of the config, every backup and every paste of it.
      if (typeof v !== "string" || !v) fail("must be the path of a keypair file (keys are file paths in the config, never values)");
      if (!existsSync(v)) fail("no such file");
      if (process.platform !== "win32" && (statSync(v).mode & 0o077) !== 0) fail("the key file is open to group or others: chmod 600 it");
      return v;
    case "paths":
      if (!Array.isArray(v) || v.length !== 2) fail("must be the paths of exactly two guardian keypair files");
      return v.map((p, i) => checkValue(p, "path", `${at}[${i}]`));
    case "u64": {
      let x;
      try {
        x = BigInt(v);
      } catch {
        fail("must be a whole number (a string for large values)");
      }
      if ((typeof v !== "string" && !Number.isSafeInteger(v)) || x < 0n || x > U64_MAX) fail("must be a whole number from 0 to 2^64 - 1");
      return x;
    }
    case "seconds":
      if (!Number.isInteger(v) || v < 1 || v > 86_400) fail("must be a whole number of seconds from 1 to 86400");
      return v;
    case "count":
      if (!Number.isInteger(v) || v < 1 || v > 100_000) fail("must be a whole number from 1 to 100000");
      return v;
    case "rate":
      if (typeof v !== "number" || !(v > 0 && v <= 10_000)) fail("must be a number above 0, at most 10000");
      return v;
    case "venue":
      return checkObject(v, VENUE_SHAPE, at, Object.keys(VENUE_SHAPE));
    default:
      throw new Error(`${at}: unknown type ${type}`);
  }
}

function checkObject(o, shape, at, required = []) {
  if (o === null || typeof o !== "object" || Array.isArray(o)) throw new Error(`${at} must be an object (${Object.keys(shape).join(", ")})`);
  const out = {};
  for (const k of Object.keys(o)) {
    if (!Object.hasOwn(shape, k)) throw new Error(`${at}.${k} is not a setting${at === "config" ? " of the demo service" : ` of ${at}`} (${Object.keys(shape).join(", ")})`);
    const t = shape[k];
    out[k] = typeof t === "string" ? checkValue(o[k], t, `${at}.${k}`) : checkObject(o[k], t, `${at}.${k}`);
  }
  for (const k of required) if (o[k] === undefined) throw new Error(`${at}.${k} is required`);
  return out;
}

/**
 * The config, checked and with its defaults: an unknown setting, a wrong
 * type, a missing one or a key given as a value refuses the start. Amounts
 * come back as BigInt.
 */
export function loadConfig(raw) {
  const c = checkObject(raw, SHAPE, "config", REQUIRED);
  checkObject(raw.listen, SHAPE.listen, "config.listen", ["port"]);
  checkObject(raw.keys, SHAPE.keys, "config.keys", REQUIRED_KEYS);
  checkObject(raw.venues, SHAPE.venues, "config.venues", VENUES);
  checkObject(raw.pyth, SHAPE.pyth, "config.pyth", ["account", "feedId"]);
  if (c.venues.plain.program === c.venues.bulkhead.program) throw new Error("config.venues: the plain and the Bulkhead venue are the same program");
  const merged = { ...DEFAULTS, ...c };
  for (const k of ["keeper", "faucet", "theft", "limits", "marketNames", "playbook"]) merged[k] = { ...DEFAULTS[k], ...(c[k] ?? {}) };
  merged.listen = { host: "127.0.0.1", ...c.listen };
  return merged;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);
const localOrigin = (o) => {
  try {
    return LOOPBACK_HOSTS.has(new URL(o).hostname.replace(/^\[|\]$/g, ""));
  } catch {
    return false;
  }
};

/**
 * A warning for the start, or null: a service on a loopback address serving
 * a site that is not on this machine sits behind a proxy, and with
 * `trustProxy` off every visitor is the proxy's one address to the limits.
 */
export function proxyWarning(cfg) {
  const host = cfg.listen?.host ?? "127.0.0.1";
  if (!LOOPBACK_HOSTS.has(host) || cfg.trustProxy) return null;
  const remote = (cfg.siteOrigins ?? []).filter((o) => !localOrigin(o));
  if (!remote.length) return null;
  return `listening on ${host} for ${remote.join(", ")} with trustProxy off: behind a reverse proxy every visitor arrives from the proxy's address, so the per-IP limits act as one limit for everyone. Set trustProxy to true if a proxy forwards /api/* here`;
}

/**
 * Why the service must not run against an RPC with this genesis hash, or
 * null: never mainnet; devnet only when configured for devnet; a local
 * validator is any cluster that is none of the public ones.
 */
export function clusterProblem(cluster, genesis) {
  if (genesis === GENESIS["mainnet-beta"]) return "the RPC serves mainnet-beta: the demo service holds venue keys and a mint authority and runs on devnet or a local validator only";
  if (cluster === "devnet" && genesis !== GENESIS.devnet) return `config.cluster is devnet, but the RPC's genesis is ${genesis}`;
  if (cluster === "localnet" && Object.values(GENESIS).includes(genesis)) return `config.cluster is localnet, but the RPC serves a public cluster (genesis ${genesis})`;
  if (cluster !== "devnet" && cluster !== "localnet") return `config.cluster ${cluster} is neither devnet nor localnet`;
  return null;
}

/** Asks the RPC for its genesis hash and throws on `clusterProblem`. */
export async function refuseMainnet(rpc, cluster) {
  const genesis = await rpc.call("getGenesisHash", []);
  const why = clusterProblem(cluster, genesis);
  if (why) throw new Error(`refusing to start: ${why}`);
  return genesis;
}

// --- what the HTTP layer needs, testable without a validator --------------------------

/**
 * Token buckets per client and class: `rules` maps a class to
 * `{ capacity, perMs }` (tokens refilled per millisecond).
 */
export class RateLimiter {
  constructor(rules) {
    this.rules = rules;
    this.buckets = new Map();
  }
  take(ip, cls, nowMs = Date.now()) {
    const rule = this.rules[cls];
    if (!rule) return { ok: true };
    const k = `${cls} ${ip}`;
    const b = this.buckets.get(k) ?? { tokens: rule.capacity, at: nowMs };
    b.tokens = Math.min(rule.capacity, b.tokens + (nowMs - b.at) * rule.perMs);
    b.at = nowMs;
    this.buckets.set(k, b);
    if (b.tokens >= 1) {
      b.tokens -= 1;
      return { ok: true };
    }
    return { ok: false, retryAfterS: Math.ceil((1 - b.tokens) / rule.perMs / 1000) };
  }
  /** Forgets clients whose buckets are full again. */
  prune(nowMs = Date.now()) {
    for (const [k, b] of this.buckets) {
      const rule = this.rules[k.slice(0, k.indexOf(" "))];
      if (b.tokens + (nowMs - b.at) * rule.perMs >= rule.capacity) this.buckets.delete(k);
    }
  }
}

/** The rate limiter's rules from `config.limits`. */
export function limitRules(l) {
  return {
    rpc: { capacity: l.rpcBurst, perMs: l.rpcPerS / 1000 },
    read: { capacity: l.readBurst, perMs: l.readPerS / 1000 },
    faucet: { capacity: l.faucetPerHour, perMs: l.faucetPerHour / 3_600_000 },
    rob: { capacity: l.robPerHour, perMs: l.robPerHour / 3_600_000 },
  };
}

/**
 * Whether a body is a JSON-RPC request the proxy forwards: one request (no
 * batch), a method on the allowlist. `{ ok }` or `{ status, error }`.
 */
export function rpcRequestCheck(body) {
  if (Array.isArray(body)) return { status: 400, error: "batch requests are not proxied: send one request at a time" };
  if (!body || typeof body !== "object") return { status: 400, error: "not a JSON-RPC request" };
  if (typeof body.method !== "string") return { status: 400, error: "a JSON-RPC request needs a method" };
  if (!RPC_ALLOWLIST.has(body.method)) return { status: 403, error: `${body.method} is not on this proxy's allowlist (${[...RPC_ALLOWLIST].join(", ")})` };
  if (body.params !== undefined && !Array.isArray(body.params)) return { status: 400, error: "params must be a list" };
  return { ok: true };
}

/** One server-sent event. */
export function sseFrame(event, data) {
  return `event: ${event}\ndata: ${jsonText(data)}\n\n`;
}

/**
 * Thefts, one at a time per venue. `run(venue, key, opts)` returns the
 * theft's events (theft.mjs `runTheft`). `open` starts one, or, when one is
 * already running on that venue, returns it to be joined: its events so far
 * are replayed to the new listener, then the live ones. `onFinish(theft)` is
 * told when one ends.
 */
export class TheftDesk {
  constructor(run, { onFinish = () => {} } = {}) {
    this.run = run;
    this.onFinish = onFinish;
    this.running = new Map();
    this.count = 0;
  }
  open(venue, key, opts = {}) {
    const current = this.running.get(venue);
    if (current) return { theft: current, joined: true };
    const theft = { id: `${Date.now().toString(36)}-${++this.count}`, venue, key, variant: opts.variant ?? null, startedAt: new Date().toISOString(), events: [], listeners: new Set(), done: false };
    this.running.set(venue, theft);
    theft.finished = (async () => {
      try {
        for await (const e of this.run(venue, key, opts)) this.emit(theft, e);
      } catch (e) {
        this.emit(theft, { type: "error", error: String(e?.message ?? e).slice(0, 300) });
      } finally {
        theft.done = true;
        theft.endedAt = new Date().toISOString();
        this.running.delete(venue);
        this.emit(theft, { type: "end", id: theft.id });
        try {
          this.onFinish(theft);
        } catch {
          // a history write that fails costs the history, not the theft
        }
      }
    })();
    return { theft, joined: false };
  }
  emit(theft, e) {
    theft.events.push(e);
    for (const l of theft.listeners) l(e);
  }
  /** Replays the theft's events to `listener`, then the live ones; returns the unsubscribe. */
  listen(theft, listener) {
    for (const e of theft.events) listener(e);
    if (theft.done) return () => {};
    theft.listeners.add(listener);
    return () => theft.listeners.delete(listener);
  }
}

/** A theft as the history keeps it. */
export function historyEntry(theft) {
  const done = theft.events.find((e) => e.type === "done")?.totals ?? null;
  return {
    id: theft.id, venue: theft.venue, key: theft.key, variant: theft.variant, startedAt: theft.startedAt, endedAt: theft.endedAt,
    totals: done && { ordered: done.ordered, paid: done.paid, stolen: done.stolen ?? null, backed: done.backed, instant: done.instant, queued: done.queued, cancelled: done.cancelled, frozenAfterMs: done.frozenAfterMs, vaultBefore: done.vaultBefore, vaultAfter: done.vaultAfter, rule: done.freeze?.rule ?? null },
    signatures: theft.events.filter((e) => e.type === "step" && e.signature).map((e) => e.signature),
    janitor: theft.events.filter((e) => e.type === "janitor" && e.signature).map((e) => e.signature),
    error: theft.events.find((e) => e.type === "error")?.error ?? null,
  };
}

/** The last `keep` thefts, newest first, kept in `file` if one is given. */
export class History {
  constructor(file = null, keep = 50) {
    this.file = file;
    this.keep = keep;
    this.items = [];
    if (file && existsSync(file)) {
      try {
        const saved = JSON.parse(readFileSync(file, "utf8"));
        if (Array.isArray(saved)) this.items = saved.slice(0, keep);
      } catch {
        // an unreadable history starts empty
      }
    }
  }
  add(entry) {
    this.items.unshift(entry);
    this.items.length = Math.min(this.items.length, this.keep);
    if (this.file) {
      writeFileSync(`${this.file}.tmp`, jsonText(this.items));
      renameSync(`${this.file}.tmp`, this.file);
    }
  }
  /**
   * Per venue: how many thefts, what they paid out (`paid`, the thieves'
   * own stakes included) and what was taken from the venue (`stolen`, the
   * stakes left out). A theft recorded before `stolen` existed counts 0 there.
   */
  summary() {
    const out = {};
    for (const v of VENUES) out[v] = { thefts: 0, paid: 0n, stolen: 0n };
    for (const h of this.items) {
      if (!out[h.venue]) continue;
      out[h.venue].thefts += 1;
      out[h.venue].paid += BigInt(h.totals?.paid ?? 0);
      out[h.venue].stolen += BigInt(h.totals?.stolen ?? 0);
    }
    return out;
  }
}

/** `fn`'s answer, kept for `ms`; callers within it share one call. */
export function cached(fn, ms, now = () => Date.now()) {
  let at = -Infinity;
  let value = null;
  let inflight = null;
  return async () => {
    if (now() - at < ms) return value;
    if (inflight) return inflight;
    inflight = Promise.resolve()
      .then(fn)
      .then((v) => {
        value = v;
        at = now();
        return v;
      })
      .finally(() => {
        inflight = null;
      });
    return inflight;
  };
}

const MAX_BODY = 64 * 1024;

/** The request's body as text, at most MAX_BODY bytes: past it, a 413 (the rest is read and dropped). */
function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const parts = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(Object.assign(new Error(`body over ${MAX_BODY} bytes`), { status: 413 }));
        return;
      }
      parts.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(parts).toString("utf8")));
    req.on("error", reject);
  });
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    throw Object.assign(new Error("the body is not JSON"), { status: 400 });
  }
}

/**
 * The HTTP API over injected parts, so it runs without a validator in the
 * tests: `world()`, `state()` (both async, cached by the caller), `faucet(owner)`,
 * `desk` (a TheftDesk), `history` (a History), `forwardRpc(text)` ->
 * `{ status, body }`, `traceFile`, `log(line)`.
 */
export function createApp({ cfg, world, state, faucet, desk, history, forwardRpc, traceFile = null, log = () => {}, limiter = new RateLimiter(limitRules(cfg.limits ?? DEFAULTS.limits)) }) {
  const origins = new Set(cfg.siteOrigins ?? []);
  const clientIp = (req) => {
    if (cfg.trustProxy) {
      // The site's host proxies /api/* here and appends the client it saw:
      // the last entry is the one this side can trust.
      const xff = String(req.headers["x-forwarded-for"] ?? "").split(",").map((s) => s.trim()).filter(Boolean);
      if (xff.length) return xff.at(-1);
    }
    return req.socket.remoteAddress ?? "unknown";
  };
  return async (req, res) => {
    const t0 = Date.now();
    const ip = clientIp(req);
    const url = new URL(req.url, "http://service");
    const line = { ip, method: req.method, path: url.pathname };
    const origin = req.headers.origin;
    const cors = origin && origins.has(origin) ? { "access-control-allow-origin": origin, vary: "Origin" } : {};
    const reply = (status, body, headers = {}) => {
      res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...cors, ...headers });
      res.end(typeof body === "string" ? body : jsonText(body));
      line.status = status;
    };
    const fail = (status, error, extra = {}) => reply(status, { error, ...extra }, extra.retryAfterS ? { "retry-after": String(extra.retryAfterS) } : {});
    const limited = (cls) => {
      const r = limiter.take(ip, cls);
      if (r.ok) return false;
      fail(429, `too many requests: try again in ${r.retryAfterS}s`, { retryAfterS: r.retryAfterS });
      return true;
    };
    try {
      if (req.method === "OPTIONS") {
        res.writeHead(204, { ...cors, "access-control-allow-methods": "GET, POST, OPTIONS", "access-control-allow-headers": "content-type", "access-control-max-age": "600" });
        res.end();
        line.status = 204;
        return;
      }
      const route = `${req.method} ${url.pathname}`;
      switch (route) {
        case "GET /api/world":
          if (!limited("read")) reply(200, await world());
          break;
        case "GET /api/state":
          if (!limited("read")) reply(200, await state());
          break;
        case "GET /api/history":
          if (!limited("read")) reply(200, { thefts: history.items });
          break;
        case "GET /api/trace":
          if (limited("read")) break;
          if (!traceFile || !existsSync(traceFile)) fail(404, "no recorded trace on this service");
          else reply(200, readFileSync(traceFile, "utf8"));
          break;
        case "POST /api/rpc": {
          if (limited("rpc")) break;
          const text = await readBody(req);
          const body = parseJson(text);
          const ok = rpcRequestCheck(body);
          line.rpc = typeof body?.method === "string" ? body.method.slice(0, 40) : undefined;
          if (!ok.ok) {
            fail(ok.status, ok.error);
            break;
          }
          const r = await forwardRpc(JSON.stringify(body));
          reply(r.status, r.body);
          break;
        }
        case "POST /api/faucet": {
          if (limited("faucet")) break;
          const body = parseJson(await readBody(req));
          const owner = body?.owner;
          if (typeof owner !== "string" || !BASE58_KEY.test(owner) || b58decode(owner).length !== 32) {
            fail(400, "owner must be a base58 public key");
            break;
          }
          const r = await faucet(owner);
          if (r.refused) fail(429, r.refused, { retryAfterS: r.retryAfterS });
          else reply(200, r);
          break;
        }
        case "POST /api/rob": {
          const body = parseJson(await readBody(req));
          const { venue, key } = body ?? {};
          if (!VENUES.includes(venue)) {
            fail(400, `venue must be one of ${VENUES.join(", ")}`);
            break;
          }
          if (!Object.hasOwn(THEFTS, key)) {
            fail(400, `key must be one of ${Object.keys(THEFTS).join(", ")}`);
            break;
          }
          if (body.variant !== undefined && !(key === "oracle" && ORACLE_VARIANTS.includes(body.variant))) {
            fail(400, `variant is only for the oracle key: ${ORACLE_VARIANTS.map((v) => `"${v}"`).join(", ")}`);
            break;
          }
          if (limited("rob")) break;
          const { theft, joined } = desk.open(venue, key, body.variant ? { variant: body.variant } : {});
          Object.assign(line, { venue, key, joined, theft: theft.id });
          res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive", "x-accel-buffering": "no", ...cors });
          line.status = 200;
          res.write(sseFrame("theft", { id: theft.id, venue: theft.venue, key: theft.key, variant: theft.variant, startedAt: theft.startedAt, joined, label: joined ? `A theft is already running on ${LABELS[venue]}: you are watching it` : `The ${key} key of ${LABELS[venue]} is stolen` }));
          const keepalive = setInterval(() => res.write(": keepalive\n\n"), 15_000);
          let stop = () => {};
          const close = () => {
            clearInterval(keepalive);
            stop();
          };
          stop = desk.listen(theft, (e) => {
            const { type, ...data } = e;
            res.write(sseFrame(type, data));
            if (type === "end") {
              close();
              res.end();
            }
          });
          req.on("close", close);
          break;
        }
        default:
          if (url.pathname.startsWith("/api/")) fail(["GET", "POST"].includes(req.method) ? 404 : 405, `no ${req.method} ${url.pathname}`);
          else fail(404, "not found: the site is served elsewhere; this service answers /api/*");
      }
    } catch (e) {
      if (!res.headersSent) {
        if (e.status === 413) res.setHeader("connection", "close");
        fail(e.status ?? 500, e.status ? e.message : `the service failed: ${String(e.message).slice(0, 200)}`);
      } else res.end();
    } finally {
      line.ms = Date.now() - t0;
      log(line);
    }
  };
}

// --- reading the chain for /api/world and /api/state ------------------------------------

const marketName = (cfg, kind, id) => (kind === 0 ? cfg.marketNames.perp : `${cfg.marketNames.event} #${id}`);

/** `/api/world`: what does not change between thefts but the markets. */
export async function worldInfo(world, cluster) {
  const cfg = world.cfg;
  const venues = {};
  for (const name of VENUES) {
    const v = world.venues[name];
    const markets = await v.markets();
    venues[name] = {
      label: v.label,
      program: v.program,
      venue: b58encode(v.client.venue),
      custody: v.custodyAccount,
      markets: [...markets].map(([id, m]) => ({ id, kind: m.kind === 0 ? "perp" : "event", name: marketName(cfg, m.kind, id), address: null, status: m.status === 0 ? "open" : "resolved", maxLeverage: m.maxLeverage, maxAgeS: m.maxAgeS })),
      ...(name === "plain" ? { plainVault: b58encode(v.client.plainVault) } : { protocol: b58encode(v.client.protocol), vault: b58encode(v.client.vault), vaultTokens: b58encode(v.client.vaultTokens), asset: b58encode(v.client.asset), caller: b58encode(v.client.caller) }),
    };
    for (const m of venues[name].markets) m.address = b58encode(await v.client.market(m.id));
  }
  return {
    cluster,
    rpcPath: "/api/rpc",
    vaultProgram: world.vaultProgram,
    protocol: b58encode(world.vc.protocol),
    mint: world.mint,
    decimals: world.decimals,
    tokenProgram: world.tokenProgram,
    pyth: cfg.pyth,
    priceOffsets: { price: offsetOf(LAYOUTS.market, "price"), priceAt: offsetOf(LAYOUTS.market, "priceAt") },
    venues,
  };
}

/** `/api/state`: both venues now. */
export async function stateInfo(world, history) {
  const nowS = await world.clockS();
  const out = { clockS: nowS, venues: {} };
  const robbed = history.summary();
  for (const name of VENUES) {
    const v = world.venues[name];
    const [venue, markets, custody] = await Promise.all([v.venue(), v.markets(), v.custody()]);
    const s = {
      label: v.label,
      custody,
      pool: venue.pool,
      collateralTotal: venue.collateralTotal,
      budget: venue.budgetMax === U64_MAX ? { none: true } : { max: venue.budgetMax, perS: venue.budgetPerS, left: budgetLeft(venue, nowS) },
      markets: [...markets].map(([id, m]) => ({ id, kind: m.kind === 0 ? "perp" : "event", name: marketName(world.cfg, m.kind, id), status: m.status === 0 ? "open" : "resolved", price: m.price, priceAt: m.priceAt })),
      robbed: robbed[name],
    };
    if (name === "bulkhead") {
      const { protocol, vault, balance, attest } = await v.vaultState(nowS);
      const live = protocol.guardians.filter((_, i) => nowS - protocol.lastHeartbeat[i] <= protocol.heartbeatIntervalS).length;
      Object.assign(s, {
        vaultBalance: balance,
        // What an unbacked payout could take at once right now: the burst the
        // limiter has left (0 while frozen). After a theft it is only what
        // has refilled since, not a full burst: the next thief gets that.
        unbackedAvailableNow: attest.availableNow,
        worstNow: attest.availableNow,
        worst1h: attest.worst1h,
        worst24h: attest.worst24h,
        frozenUntil: attest.frozenUntil,
        frozen: attest.frozenUntil > nowS,
        pendingTickets: attest.pendingTickets,
        queued: attest.queued,
        cancelled: vault.cancelled,
        guardiansLive: live,
        guardianCount: protocol.guardians.length,
        threshold: protocol.threshold,
        sealed: protocol.sealed,
      });
    }
    out.venues[name] = s;
  }
  return out;
}

// --- the process ---------------------------------------------------------------------

if (import.meta.url === `file://${process.argv[1]}`) {
  const log = (o) => console.log(jsonText({ t: new Date().toISOString(), ...o }));
  const path = process.argv[2];
  if (!path) {
    console.error("usage: node cloud/demo/server.mjs <config.json>");
    process.exit(2);
  }
  let cfg;
  try {
    cfg = loadConfig(JSON.parse(readFileSync(path, "utf8")));
  } catch (e) {
    log({ level: "error", msg: `config refused: ${e.message}` });
    process.exit(1);
  }
  const rpc = new Rpc(cfg.rpc);
  try {
    // Before any key is used or any account read: never mainnet.
    await refuseMainnet(rpc, cfg.cluster);
  } catch (e) {
    log({ level: "error", msg: e.message });
    process.exit(1);
  }
  const world = await openWorld(cfg, { rpc });
  const keeper = new PriceKeeper(world, { pyth: cfg.pyth, everyS: cfg.keeper.everyS, eventPrice: cfg.eventPrice, maxPythAgeS: cfg.keeper.maxPythAgeS, log }).start();
  const faucet = new Faucet(world, cfg.faucet);
  const history = new History(cfg.historyFile ?? null);
  const desk = new TheftDesk((venue, key, opts) => runTheft(world, venue, key, { keeper, opts: { ...cfg.playbook, ...opts }, ...cfg.theft, guardianLog: cfg.guardianLog ?? null }), { onFinish: (t) => history.add(historyEntry(t)) });
  const worldCached = cached(() => worldInfo(world, cfg.cluster), 5_000);
  const stateCached = cached(() => stateInfo(world, history), 1_000);
  const forwardRpc = async (text) => {
    const r = await fetch(cfg.rpc, { method: "POST", headers: { "content-type": "application/json" }, body: text, signal: AbortSignal.timeout(15_000) });
    return { status: r.status, body: await r.text() };
  };
  const limiter = new RateLimiter(limitRules(cfg.limits));
  setInterval(() => limiter.prune(), 60_000).unref();
  const app = createApp({ cfg, world: worldCached, state: stateCached, faucet: (o) => faucet.give(o), desk, history, forwardRpc, traceFile: cfg.traceFile ?? null, log, limiter });
  const server = createServer(app);
  const proxy = proxyWarning(cfg);
  if (proxy) log({ level: "warn", msg: proxy });
  if (cfg.guardianLog && !existsSync(cfg.guardianLog)) log({ level: "warn", msg: "config.guardianLog names no file yet: a theft's done.freeze says which rule froze it only once the guardian writes there" });
  server.listen(cfg.listen.port, cfg.listen.host, () => {
    log({ msg: "listening", cluster: cfg.cluster, at: `http://${cfg.listen.host}:${server.address().port}/api/`, plain: world.venues.plain.program, bulkhead: world.venues.bulkhead.program, protocol: b58encode(world.vc.protocol) });
  });
  const shutdown = async () => {
    // A keeper post stuck on a dead endpoint must not hold the exit.
    setTimeout(() => process.exit(0), 3_000).unref();
    server.close();
    await keeper.stop();
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}
