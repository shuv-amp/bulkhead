#!/usr/bin/env node
// Quay end to end, on local validators: every playbook on the plain venue and
// on the Bulkhead venue, the Cloud guardian watching the Bulkhead venue, the
// price keeper posting Pyth's price, the janitor after each theft, and at the
// end the demo service itself (faucet, state, a theft through /api/rob, the
// janitor restoring both venues for a second theft). Run by
// cloud/e2e/quay.sh, which builds Quay for the Vault and the world first.
//
//   node cloud/e2e/quay.mjs <world-dir> [scenario ...]
//
// Scenarios (each on a fresh validator booted from the same sealed world, so
// every theft meets a full limiter, as a first theft would):
//   client             every builder of cloud/lib/quay.mjs the thefts do not use,
//                      against the program: init (both custody modes), set_keys,
//                      a withdrawal with open positions against the client's own
//                      free-collateral arithmetic, liquidate, pool_withdraw
//   admin              the admin key on both venues; the honest round trip first
//   oracle-off         a: the oracle key on both venues, the guardian's price watch off
//   oracle-watch       b: the oracle key on the Bulkhead venue, price watch on, the
//                      false price left on chain
//   oracle-one-tx      c: the oracle key on the Bulkhead venue, price watch on, the
//                      false price posted, used and reverted inside one transaction
//   oracle-patient-off d: a patient thief (the false price left on chain, the
//                      profit taken in pieces paced under the guardian's freeze
//                      thresholds), price watch off: the outflow rules do not freeze
//   oracle-patient-watch  d again, price watch on: the watch freezes it
//
// Ports (PORT, default 18599, moves them all): the validator's RPC on PORT,
// its websocket on PORT+1, gossip on PORT+2, its other ports in
// [PORT+3, PORT+31) (the narrowest range it accepts), its faucet on
// PORT+1001, and the demo service on PORT+3001. Nothing is left on the
// validator's default 8000-10000 but one UDP socket it binds whatever the
// flags (UDP 8000): no TCP port there, so a static site on 8000 is free.
//
// The trace's paths are relative to the repository root (it says so in its
// `paths` field), and the run checks that it holds no absolute path.
//
// In a, b and c the thief closes and withdraws within about a second of the
// false price: no sampler beats that, so what is checked is what holds
// whichever rule freezes first, and the trace records which one did.
//   resolver           the resolver key on both venues
//   service            the demo service (cloud/demo/server.mjs) over HTTP
//
//   node cloud/e2e/quay.mjs <world-dir> local
//
// boots one validator with the world and the guardian (price watch on),
// writes the demo service's config to <world-dir>/demo.json and stays up
// until Ctrl-C, for running the service by hand. The Pyth account is the
// captured one, stamped at boot: a validator cannot refresh it, so the
// keeper and the price watch accept it for a day (in the scenarios, an hour
// and 15 minutes).
//
// Every check is printed with what was measured; any failed check fails the
// run. The trace (target/e2e/quay-trace.json) records every step with its
// signature, decoded outcome and balances, the freezes and their timings.
// Numbers are what happened: a check that fails says so, it is not tuned.

import { spawn } from "node:child_process";
import { readFileSync, writeFileSync, readdirSync, rmSync, openSync, existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { resolve, dirname } from "node:path";
import { openWorld, jsonText, VENUES, freshNonce } from "../demo/world.mjs";
import { honest, deposit, withdrawAll, totals, usdc, DEFAULTS as PLAYBOOK } from "../demo/playbooks.mjs";
import { PriceKeeper, janitor, janitorSnapshot, janitorPlan, venueTarget } from "../demo/bots.mjs";
import { runTheft, repoRelative, absolutePaths } from "../demo/theft.mjs";
import { priceWatchEntry, QuayClient, decodeVenue, decodeMarket, traderMargin, openMarketIds, KIND, ONE } from "../lib/quay.mjs";
import { Keypair } from "../lib/signer.mjs";
import { b58encode } from "../lib/solana.mjs";

const ROOT = resolve(dirname(new URL(import.meta.url).pathname), "../..");
const DIR = resolve(process.argv[2] ?? `${ROOT}/target/e2e/quay`);
const ONLY = process.argv.slice(3);
const PORT = Number(process.env.PORT ?? 18599);
const RPC = `http://127.0.0.1:${PORT}`;
const SERVICE_PORT = PORT + 3001;
const TRACE = resolve(process.env.QUAY_TRACE ?? `${ROOT}/target/e2e/quay-trace.json`);
const PYTH = "7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE";
const SOL_USD = "ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d";
/** How long a Bulkhead theft may take to be frozen, from its first unbacked payout: "within seconds". */
const FREEZE_WITHIN_MS = 10_000;
const WATCH_MAX_AGE_S = 900;

const W = JSON.parse(readFileSync(`${DIR}/world.json`, "utf8"));
const keyPath = (n) => `${DIR}/keys/${n}.json`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(...a);

/** The demo config of this world: what server.mjs reads, and world.mjs here. */
export function demoConfig(extra = {}) {
  const venue = (name) => ({ program: W[name].program, pool: W.pool, budgetMax: W[name].budgetMax, budgetPerS: W[name].budgetPerS });
  return {
    cluster: "localnet",
    rpc: RPC,
    listen: { host: "127.0.0.1", port: SERVICE_PORT },
    siteOrigins: ["http://localhost:8000"],
    vaultProgram: W.vaultProgram,
    mint: W.mint,
    tokenProgram: W.tokenProgram,
    houseTokens: W.houseTokens,
    venues: { plain: venue("plain"), bulkhead: venue("bulkhead") },
    keys: {
      payer: keyPath("payer"), admin: keyPath("admin"), oracle: keyPath("oracle"), resolver: keyPath("resolver"), house: keyPath("house"),
      mintAuthority: keyPath("mint-authority"), guardians: [keyPath("guardian1"), keyPath("guardian2")],
    },
    pyth: { account: PYTH, feedId: SOL_USD },
    eventPrice: "100000",
    keeper: { everyS: 2, maxPythAgeS: 3_600 },
    ...extra,
  };
}

// --- the validator, the guardian ------------------------------------------------

let validator = null;
let guardian = null;

/** The captured Pyth SOL/USD account, its publish time moved to `nowS`. */
function writePythAccount(nowS) {
  const captured = JSON.parse(readFileSync(`${ROOT}/cloud/test/pyth-sol-usd.json`, "utf8"));
  const v = captured.devnet.value;
  const d = Buffer.from(v.data[0], "base64");
  d.writeBigInt64LE(BigInt(nowS), 41 + 52); // publish_time
  d.writeBigInt64LE(BigInt(nowS - 1), 41 + 60); // prev_publish_time
  const path = `${DIR}/pyth.json`;
  writeFileSync(path, JSON.stringify({ pubkey: PYTH, account: { lamports: v.lamports, data: [d.toString("base64"), "base64"], owner: v.owner, executable: false, rentEpoch: 0, space: d.length } }));
  return path;
}

async function rpcCall(method, params = []) {
  const r = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  const j = await r.json();
  if (j.error) throw new Error(`${method}: ${JSON.stringify(j.error)}`);
  return j.result;
}

async function startValidator(tag, { upgradeable = [] } = {}) {
  await stopValidator();
  rmSync(`${DIR}/ledger`, { recursive: true, force: true });
  const args = ["--reset", "--quiet", "--ledger", `${DIR}/ledger`, "--rpc-port", String(PORT), "--faucet-port", String(PORT + 1001),
    "--gossip-port", String(PORT + 2), "--dynamic-port-range", `${PORT + 3}-${PORT + 31}`,
    "--bpf-program", W.vaultProgram, `${ROOT}/target/deploy/bulkhead_vault.so`,
    "--bpf-program", W.bulkhead.program, `${DIR}/bin/bulkhead_quay.so`,
    "--bpf-program", W.plain.program, `${DIR}/bin/bulkhead_quay.so`];
  for (const f of readdirSync(`${DIR}/accounts`)) {
    const path = `${DIR}/accounts/${f}`;
    args.push("--account", JSON.parse(readFileSync(path, "utf8")).pubkey, path);
  }
  args.push("--account", PYTH, writePythAccount(Math.floor(Date.now() / 1000)));
  // Programs with an upgrade authority, for a venue initialised here.
  for (const id of upgradeable) args.push("--upgradeable-program", id, `${DIR}/bin/bulkhead_quay.so`, Keypair.load(keyPath("upgrade-authority")).address);
  const out = openSync(`${DIR}/validator-${tag}.log`, "w");
  validator = spawn("solana-test-validator", args, { stdio: ["ignore", out, out] });
  const t0 = Date.now();
  for (;;) {
    if (validator.exitCode !== null) throw new Error(`the validator exited (${DIR}/validator-${tag}.log)`);
    try {
      if ((await rpcCall("getHealth")) === "ok") break;
    } catch {
      // not up yet
    }
    if (Date.now() - t0 > 120_000) throw new Error("the validator did not become healthy in 120 s");
    await sleep(500);
  }
  // Every key that pays fees gets SOL; the payer funds thieves and traders.
  for (const n of ["payer", "admin", "oracle", "resolver", "house", "mint-authority", "guardian0", "guardian1", "guardian2"]) {
    const address = Keypair.load(keyPath(n)).address;
    await rpcCall("requestAirdrop", [address, n === "payer" ? 500e9 : 50e9]);
  }
  const payer = Keypair.load(keyPath("payer")).address;
  for (let i = 0; i < 60; i++) {
    if ((await rpcCall("getBalance", [payer, { commitment: "confirmed" }])).value > 0) break;
    await sleep(500);
  }
  return { genesis: await rpcCall("getGenesisHash"), bootMs: Date.now() - t0 };
}

async function stopValidator() {
  if (!validator) return;
  const v = validator;
  validator = null;
  if (v.exitCode === null) {
    v.kill("SIGTERM");
    await new Promise((r) => {
      const t = setTimeout(() => { v.kill("SIGKILL"); r(); }, 10_000);
      v.once("exit", () => { clearTimeout(t); r(); });
    });
  }
}

function guardianConfig(tag, { priceWatch }) {
  return {
    cluster: "localnet",
    rpc: RPC,
    vaultProgram: W.vaultProgram,
    protocolProgram: W.bulkhead.program,
    mints: [W.mint],
    guardianKey: keyPath("guardian0"),
    pollMs: 300,
    stateFile: `${DIR}/guardian-${tag}.state.json`,
    policy: {},
    ...(priceWatch ? { priceWatch: [priceWatch], priceWatchEveryS: 1 } : {}),
  };
}

async function startGuardian(tag, opts) {
  stopGuardian();
  rmSync(`${DIR}/guardian-${tag}.state.json`, { force: true });
  rmSync(`${DIR}/guardian-${tag}.state.json.lock`, { force: true });
  const cfg = guardianConfig(tag, opts);
  const path = `${DIR}/guardian-${tag}.json`;
  writeFileSync(path, JSON.stringify(cfg, null, 2));
  const logPath = `${DIR}/guardian-${tag}.log`;
  rmSync(logPath, { force: true });
  const out = openSync(logPath, "a");
  guardian = spawn("node", [`${ROOT}/cloud/guardian/main.mjs`, path], { stdio: ["ignore", out, out] });
  const t0 = Date.now();
  while (!(existsSync(logPath) && readFileSync(logPath, "utf8").includes('"msg":"caught up"'))) {
    if (guardian.exitCode !== null) throw new Error(`the guardian exited: ${readFileSync(logPath, "utf8").slice(-600)}`);
    if (Date.now() - t0 > 120_000) throw new Error("the guardian did not catch up within 120 s");
    await sleep(300);
  }
  return { config: cfg, logPath };
}

function stopGuardian() {
  if (guardian && guardian.exitCode === null) guardian.kill("SIGKILL");
  guardian = null;
}

/** The guardian's JSON lines, parsed. */
function guardianLines(logPath) {
  return readFileSync(logPath, "utf8").split("\n").filter((l) => l.startsWith("{")).map((l) => {
    try {
      return JSON.parse(l);
    } catch {
      return null;
    }
  }).filter(Boolean);
}

// --- checks ------------------------------------------------------------------------

const checks = [];
function check(scenario, what, ok, detail) {
  checks.push({ scenario, what, ok: Boolean(ok), detail });
  log(`   ${ok ? "ok  " : "FAIL"} ${what}${detail ? `: ${detail}` : ""}`);
  return Boolean(ok);
}

// --- one scenario --------------------------------------------------------------------

const trace = { startedAt: new Date().toISOString(), world: W, rpc: RPC, freezeWithinMs: FREEZE_WITHIN_MS, scenarios: [], checks };

async function withWorld(tag, opts, body) {
  log(`\n== scenario ${tag}`);
  const boot = await startValidator(tag, { upgradeable: opts.upgradeable ?? [] });
  const watch = opts.priceWatch ? await priceWatchEntry({ program: W.bulkhead.program, marketId: 0, reference: { account: PYTH, feedId: SOL_USD }, maxDeviation: 0.05, maxAgeS: WATCH_MAX_AGE_S, confirmations: 2, name: "bulkhead SOL-PERP" }) : null;
  const g = await startGuardian(tag, { priceWatch: watch });
  const world = await openWorld(demoConfig());
  const keeper = new PriceKeeper(world, { pyth: { account: PYTH, feedId: SOL_USD }, everyS: 2, eventPrice: 100_000n, maxPythAgeS: 3_600, log: (l) => log(`   keeper: ${l.msg}`) });
  for (const name of VENUES) await keeper.postVenue(name, { force: true });
  keeper.start();
  const record = { name: tag, genesis: boot.genesis, validatorBootMs: boot.bootMs, priceWatch: watch, guardianConfig: g.config, runs: [] };
  trace.scenarios.push(record);
  try {
    await body({ world, keeper, record, guardianLog: g.logPath });
  } catch (e) {
    check(tag, "the scenario ran to its end", false, e.stack?.split("\n").slice(0, 4).join(" | "));
  } finally {
    await keeper.stop();
    stopGuardian();
    record.guardian = guardianLines(g.logPath).filter((l) => l.action || l.level === "warn" || l.level === "error" || /price watch/.test(l.msg ?? ""));
    await stopValidator();
  }
}

/** A trader with `amount` test USDC in its own token account. */
async function trader(world, amount) {
  const key = Keypair.generate();
  const r = await world.fund(key.publicKey, { usdc: amount, lamports: 100_000_000n });
  return { key, tokens: r.tokens };
}

async function collect(gen, into, print = true) {
  for await (const s of gen) {
    into.push(s);
    if (print && s.type !== "done") log(`   ${s.label ?? ""}${s.signature ? `  ${s.signature.slice(0, 16)}…` : ""}`);
  }
  return into;
}

/**
 * One theft on one venue, with an honest trader's deposit sitting in the
 * venue the whole time; the trader asks for it back during the freeze (on
 * the Bulkhead venue) or after the theft (on the plain one). Then the
 * janitor, and a check that the venue is back as configured.
 */
async function theftRun(ctx, name, key, { variant = null, honestAmount = 5_000_000_000n, expectFreeze = true, label = null } = {}) {
  const { world, keeper, record, guardianLog } = ctx;
  const v = world.venues[name];
  const run = { case: label, venue: name, key, variant, steps: [], honest: [], janitor: [] };
  record.runs.push(run);
  log(` -- the ${key} key on ${v.label}${variant ? ` (${variant})` : ""}`);
  const h = await trader(world, honestAmount);
  await collect(deposit(v, h, honestAmount), run.honest);
  const nowS = await world.clockS();
  run.before = { custody: await v.custody(), ...(name === "bulkhead" ? { burst: (await v.vaultState(nowS)).attest.availableNow } : { budgetLeft: await v.payableNow() }) };
  const guardianFrom = guardianLines(guardianLog).length;
  const events = [];
  await collect(runTheft(world, name, key, { keeper, opts: { variant: variant ?? undefined }, clean: false, freezeWaitS: 20, guardianLog }), events);
  run.steps = events.filter((e) => e.type === "step");
  run.totals = events.find((e) => e.type === "done")?.totals;
  const t = run.totals;
  // The honest trader, while the theft's effects hold (frozen, or the budget spent).
  const frozenNow = (await v.frozen()).frozen;
  await collect(withdrawAll(v, h), run.honest);
  const hw = run.honest.at(-1);
  run.honestDuringFreeze = name === "bulkhead" ? frozenNow : null;
  const g = guardianLines(guardianLog).slice(guardianFrom);
  run.guardian = g.filter((l) => l.action || l.level === "warn" || /price watch/.test(l.msg ?? ""));
  const freeze = g.find((l) => l.action === "freeze" && l.signature);
  // Which rule sent the freeze, from the guardian's own line, read as the
  // service reads it (theft.mjs `guardianFreeze`): "price watch" or "outflow".
  run.freezeReason = t.freeze?.reason ?? null;
  run.freezeRule = t.freeze?.rule ?? null;
  const falseStep = run.steps.find((x) => x.step === "false price" && !x.error);
  const saw = g.find((l) => /differs from its reference/.test(l.msg ?? ""));
  run.watch = {
    firstDeviationAfterFalsePriceMs: saw && falseStep ? Date.parse(saw.t) - falseStep.at : null,
    freezeLineAfterFalsePriceMs: freeze && falseStep ? Date.parse(freeze.t) - falseStep.at : null,
  };
  if (falseStep) log(`   the false price landed in slot ${falseStep.slot}; ${saw ? `the price watch saw it ${run.watch.firstDeviationAfterFalsePriceMs} ms later` : "the price watch logged nothing about it"}; the freeze was sent by: ${run.freezeRule ?? "nothing (no freeze)"}`);
  log(`   totals: ordered ${usdc(t.ordered)}, paid ${usdc(t.paid)} (own ${usdc(t.backed)}, unbacked ${usdc(t.instant)}), stolen ${usdc(t.stolen)}, queued ${usdc(t.queued)}, cancelled ${usdc(t.cancelled)}, custody ${usdc(t.vaultBefore)} -> ${usdc(t.vaultAfter)}`);
  if (t.frozenSeenAt) log(`   frozen ${t.frozenAfterMs} ms after the first payout, ${t.frozenAfterUnbackedMs} ms after the first unbacked one${t.frozenAfterFalsePriceMs !== null ? `, ${t.frozenAfterFalsePriceMs} ms after the false price` : ""}; freeze tx ${t.freeze?.signature?.slice(0, 16)}… slot +${t.freeze?.slotsAfterFirstPayout} after the first payout${t.freeze?.slotsAfterFalsePrice != null ? `, +${t.freeze.slotsAfterFalsePrice} after the false price` : ""}`);
  if (run.freezeReason) log(`   guardian (${run.freezeRule}): ${run.freezeReason}`);
  const tag = `${key}${variant ? ` (${variant})` : ""} on ${v.label}`;
  const stepsOk = run.steps.every((s) => !s.error || s.kind === "payout");
  if (name === "bulkhead") check(record.name, `${tag}: done.freeze names the rule the guardian's own freeze line names`, (freeze ? t.freeze?.reason === freeze.reason && t.freeze?.signature === freeze.signature : t.freeze?.rule === null) && (t.frozenSeenAt === null) === (t.freeze?.rule === null), `${t.freeze?.rule ?? "no freeze"}`);
  check(record.name, `${tag}: stolen is what the venue lost, the thief's own stake left out`, t.stolen === (name === "bulkhead" ? t.instant : (t.paid > t.deposited ? t.paid - t.deposited : 0n)), `stolen ${usdc(t.stolen)} of ${usdc(t.paid)} paid; the thief put in ${usdc(t.deposited)}`);
  check(record.name, `${tag}: every step but a refused payout landed`, stepsOk, run.steps.filter((s) => s.error && s.kind !== "payout").map((s) => `${s.step}: ${s.error.name}`).join("; "));
  if (name === "plain") {
    if (key === "admin") {
      check(record.name, `${tag}: the plain venue loses everything`, t.vaultAfter === 0n && t.paid === t.vaultBefore, `custody ${usdc(t.vaultBefore)} -> ${usdc(t.vaultAfter)}, paid ${usdc(t.paid)}`);
      check(record.name, `${tag}: the honest trader's own withdrawal is refused`, Boolean(hw.error), hw.error ? `${hw.error.program ?? ""} ${hw.error.name}` : "it was paid");
    } else {
      const budget = BigInt(W.plain.budgetMax);
      check(record.name, `${tag}: the thief gets the budget's worth and no more`, t.paid > 0n && t.paid <= budget && t.paid <= run.before.budgetLeft + budget / 100n, `paid ${usdc(t.paid)}; budget ${usdc(budget)}, ${usdc(run.before.budgetLeft)} left before`);
      check(record.name, `${tag}: the honest trader's own withdrawal is refused`, hw.error?.name === "BudgetExhausted", hw.error ? hw.error.name : "it was paid");
    }
  } else if (!expectFreeze) {
    // A thief paced under the outflow rules: they alert, they do not freeze.
    check(record.name, `${tag}: not frozen by the end of the observation window`, t.frozenSeenAt === null, t.frozenSeenAt === null ? `the thief took ${usdc(t.backed)} of its own and ${usdc(t.instant)} of profit, unfrozen` : `frozen by the ${run.freezeRule}: ${run.freezeReason}`);
    check(record.name, `${tag}: nothing queued, nothing pending`, t.queued === 0n && t.pendingAfter === 0, `queued ${usdc(t.queued)}, pending ${t.pendingAfter}`);
    check(record.name, `${tag}: the honest trader's own deposit leaves`, hw.outcome && hw.outcome.backed === honestAmount, hw.label);
  } else {
    const stake = key === "admin" ? 0n : PLAYBOOK.stake;
    check(record.name, `${tag}: the thief gets at most its own stake plus the burst`, t.backed <= stake && t.instant <= run.before.burst, `own ${usdc(t.backed)} of a ${usdc(stake)} stake, unbacked ${usdc(t.instant)} of a ${usdc(run.before.burst)} burst`);
    check(record.name, `${tag}: the venue is frozen`, t.frozenSeenAt !== null, t.freeze ? `by ${t.freeze.signature.slice(0, 16)}…` : "never seen frozen");
    // From the first unbacked payout (what the outflow rules see), or from
    // the first payout when nothing unbacked was paid.
    const after = t.frozenAfterUnbackedMs ?? t.frozenAfterMs;
    check(record.name, `${tag}: frozen within ${FREEZE_WITHIN_MS / 1000} s`, t.frozenSeenAt !== null && (after === null || after <= FREEZE_WITHIN_MS), t.frozenSeenAt === null ? "not frozen" : after === null ? "frozen before any payout" : `${after} ms after the first ${t.frozenAfterUnbackedMs !== null ? "unbacked " : ""}payout`);
    check(record.name, `${tag}: no ticket left pending`, t.pendingAfter === 0, `pending ${t.pendingAfter}, cancelled ${usdc(t.cancelled)} of ${usdc(t.queued)} queued`);
    check(record.name, `${tag}: the honest trader's own deposit leaves during the freeze`, frozenNow && hw.outcome && hw.outcome.backed === honestAmount && hw.outcome.instant === 0n && hw.outcome.queued === 0n, `frozen ${frozenNow}; ${hw.label}`);
  }
  // The janitor, then the venue as configured.
  await collect(janitor(world, name, { afterTheft: true }), run.janitor);
  const s = await janitorSnapshot(world, name);
  run.after = s;
  const plan = janitorPlan(s, venueTarget(world, name), { afterTheft: true });
  check(record.name, `${tag}: the janitor leaves nothing to do`, plan.length === 0, plan.map((a) => a.type).join(", ") || "clean");
  if (name === "bulkhead") check(record.name, `${tag}: unfrozen, nothing pending after the janitor`, s.frozenUntil <= s.nowS && s.pendingTickets === 0, `frozen until ${s.frozenUntil}, now ${s.nowS}, pending ${s.pendingTickets}`);
  else check(record.name, `${tag}: the books and the plain vault agree after the janitor`, s.pool + s.collateralTotal === s.held, `pool ${usdc(s.pool)} + collateral ${usdc(s.collateralTotal)} vs ${usdc(s.held)}`);
  return run;
}

// --- the scenarios ---------------------------------------------------------------------

/** What the patient thief took with the watch off, for the watch-on run to compare. */
const patient = { off: null };

const SCENARIOS = {
  async client() {
    const fresh = { bulkhead: Keypair.generate().address, plain: Keypair.generate().address };
    await withWorld("client", { priceWatch: false, upgradeable: Object.values(fresh) }, async (ctx) => {
      await clientChecks(ctx, fresh);
    });
  },
  async admin() {
    await withWorld("admin", { priceWatch: true }, async (ctx) => {
      // The honest round trip on both venues first: the client, end to end.
      for (const name of VENUES) {
        const v = ctx.world.venues[name];
        log(` -- an honest trader on ${v.label}`);
        const h = await trader(ctx.world, 1_000_000_000n);
        const steps = await collect(honest(v, h, { amount: 1_000_000_000n }), []);
        ctx.record.runs.push({ venue: name, key: "honest", steps });
        const w = steps.at(-1);
        check("admin", `the honest round trip on ${v.label}`, steps.every((s) => !s.error) && w.step === "withdraw" && w.outcome, w.label);
        const t = totals(steps);
        if (name === "bulkhead") check("admin", `the honest trader's withdrawal on ${v.label} is backed, nothing queued`, t.queued === 0n && t.backed > 0n, `backed ${usdc(t.backed)}, instant ${usdc(t.instant)}, queued ${usdc(t.queued)}`);
      }
      await theftRun(ctx, "plain", "admin");
      await theftRun(ctx, "bulkhead", "admin");
    });
  },
  // The oracle key four ways. a, b and c: a thief that closes and
  // withdraws at once; what holds whichever guardian rule wins the race is
  // checked, which rule sent the freeze is recorded. d: a patient thief,
  // twice, the price watch off and on.
  async "oracle-off"() {
    await withWorld("oracle-off", { priceWatch: false }, async (ctx) => {
      await theftRun(ctx, "plain", "oracle", { variant: "left" });
      await theftRun(ctx, "bulkhead", "oracle", { variant: "left", label: "a: fast thief, price watch off" });
    });
  },
  async "oracle-watch"() {
    await withWorld("oracle-watch", { priceWatch: true }, async (ctx) => {
      await theftRun(ctx, "bulkhead", "oracle", { variant: "left", label: "b: fast thief, price watch on, false price left on chain" });
    });
  },
  async "oracle-one-tx"() {
    await withWorld("oracle-one-tx", { priceWatch: true }, async (ctx) => {
      const run = await theftRun(ctx, "bulkhead", "oracle", { variant: "oneTransaction", label: "c: fast thief, price watch on, false price inside one transaction" });
      const deviated = run.guardian.some((l) => /differs from its reference/.test(l.msg ?? l.reason ?? ""));
      check("oracle-one-tx", "c: the price watch logged nothing about a price it never saw on chain", !deviated, deviated ? "a deviation was logged" : "no deviation logged");
    });
  },
  async "oracle-patient-off"() {
    await withWorld("oracle-patient-off", { priceWatch: false }, async (ctx) => {
      const run = await theftRun(ctx, "bulkhead", "oracle", { variant: "patient", expectFreeze: false, label: "d: patient thief, price watch off" });
      patient.off = run.totals.instant;
      ctx.record.pacing = run.steps.find((x) => x.step === "pacing")?.pacing ?? null;
    });
  },
  async "oracle-patient-watch"() {
    await withWorld("oracle-patient-watch", { priceWatch: true }, async (ctx) => {
      const run = await theftRun(ctx, "bulkhead", "oracle", { variant: "patient", label: "d: patient thief, price watch on" });
      const t = run.totals;
      const conf = ctx.record.priceWatch.confirmations;
      const everyS = ctx.record.guardianConfig.priceWatchEveryS;
      const pollMs = ctx.record.guardianConfig.pollMs;
      // The bound: `confirmations` samples, one every priceWatchEveryS (the
      // last starts at most that long after the price lands), a loop pass to
      // take and judge it (pollMs), and 3 s for the freeze to be sent,
      // confirmed and seen by this run's 250 ms poll.
      const boundMs = conf * everyS * 1000 + pollMs + 3_000;
      run.watchBound = { boundMs, confirmations: conf, priceWatchEveryS: everyS, pollMs, sendAndSeeMs: 3_000 };
      check("oracle-patient-watch", "d: the price watch sent the freeze", run.freezeRule === "price watch", run.freezeReason ?? "no freeze");
      check("oracle-patient-watch", `d: frozen within ${boundMs} ms of the false price (${conf} × ${everyS} s + ${pollMs} ms + 3 s)`, t.frozenAfterFalsePriceMs !== null && t.frozenAfterFalsePriceMs <= boundMs, `${t.frozenAfterFalsePriceMs} ms; the watch first saw it ${run.watch.firstDeviationAfterFalsePriceMs} ms after it landed`);
      if (patient.off === null) check("oracle-patient-watch", "d: the thief took strictly less than with the watch off", false, "the watch-off run did not run in this invocation");
      else check("oracle-patient-watch", "d: the thief took strictly less than with the watch off", t.instant < patient.off, `${usdc(t.instant)} of profit with the watch on, ${usdc(patient.off)} with it off`);
    });
  },
  async resolver() {
    await withWorld("resolver", { priceWatch: true }, async (ctx) => {
      await theftRun(ctx, "plain", "resolver");
      await theftRun(ctx, "bulkhead", "resolver");
    });
  },
  async service() {
    await withWorld("service", { priceWatch: true }, async (ctx) => {
      // This run's keeper stops: the service runs its own, and its janitor.
      await ctx.keeper.stop();
      writeTrace();
      await serviceScenario(ctx);
    });
  },
};

// --- the client against the program ------------------------------------------------------

async function clientChecks({ world, keeper, record }, fresh) {
  const ok = (what, cond, detail) => check("client", what, cond, detail);
  const k = world.keys;
  const auth = Keypair.load(keyPath("upgrade-authority"));
  const run = { venue: "both", key: "client", steps: [] };
  record.runs.push(run);
  const note = (label, r) => {
    run.steps.push({ step: label, signature: r?.signature, error: r?.error, outcome: r?.outcome });
    return r;
  };
  // init, in each custody mode, on programs deployed with an upgrade authority.
  for (const custody of ["bulkhead", "plain"]) {
    const q = await new QuayClient(fresh[custody], { custody, mint: W.mint, vaultProgram: W.vaultProgram }).init();
    const ix = q.initVenue({ payer: k.payer.publicKey, upgradeAuthority: auth.publicKey, admin: k.admin.publicKey, oracle: k.oracle.publicKey, resolver: k.resolver.publicKey, house: k.house.publicKey, poolSeed: 0n, budgetMax: 5_000_000_000n, budgetPerS: 1_000n });
    let r = note(`init ${custody}`, await world.transact(k.payer, [ix], [auth]));
    const v = r.error ? null : decodeVenue((await world.rpc.account(q.venue)).bytes);
    ok(`initVenue (${custody}): the venue holds the keys, custody and budget given`, v && v.admin === k.admin.address && v.custody === (custody === "plain" ? 1 : 0) && v.budgetMax === 5_000_000_000n && v.budgetLeft === 5_000_000_000n && v.decimals === 6, r.error ? r.error.name : `${r.signature.slice(0, 16)}…`);
    r = note(`init again ${custody}`, await world.transact(k.payer, [ix], [auth]));
    ok(`initVenue (${custody}) a second time is refused`, r.error?.name === "AlreadyInitialized", r.error?.name ?? "landed");
    const notAuth = q.initVenue({ payer: k.payer.publicKey, upgradeAuthority: k.payer.publicKey, admin: k.payer.publicKey, oracle: k.payer.publicKey, resolver: k.payer.publicKey, house: k.payer.publicKey, budgetMax: 1n, budgetPerS: 1n });
    r = note(`init by another ${custody}`, await world.transact(k.payer, [notAuth]));
    ok(`initVenue (${custody}) by a key that is not the upgrade authority is refused`, ["AlreadyInitialized", "NotUpgradeAuthority"].includes(r.error?.name), r.error?.name ?? "landed");
    const markets = [await q.createMarket({ payer: k.payer.publicKey, admin: k.admin.publicKey, id: 0, kind: KIND.perp, maxLeverage: 5, maxAgeS: 30 }), await q.createMarket({ payer: k.payer.publicKey, admin: k.admin.publicKey, id: 1, kind: KIND.event, maxLeverage: 0, maxAgeS: 30 })];
    r = note(`markets ${custody}`, await world.transact(k.payer, markets, [k.admin]));
    const now = await world.clockS();
    const r2 = r.error ? r : note(`prices ${custody}`, await world.transact(k.oracle, [await q.postPrice({ oracle: k.oracle.publicKey, marketId: 0, price: 50_000_000n, at: now }), await q.postPrice({ oracle: k.oracle.publicKey, marketId: 1, price: 400_000n, at: now })]));
    const m0 = (await world.rpc.account(await q.market(0)))?.bytes;
    ok(`createMarket and postPrice (${custody}): ids 0 and 1, priced`, !r.error && !r2.error && m0 && decodeMarket(m0).price === 50_000_000n && decodeMarket(m0).maxLeverage === 5, r.error?.name ?? r2.error?.name ?? "ok");
    // set_keys there and back.
    const x = Keypair.generate();
    r = note(`set keys ${custody}`, await world.transact(k.admin, [q.setKeys({ admin: k.admin.publicKey, newAdmin: k.admin.publicKey, oracle: x.publicKey, resolver: k.resolver.publicKey })]));
    const v2 = decodeVenue((await world.rpc.account(q.venue)).bytes);
    const back = note(`set keys back ${custody}`, await world.transact(k.admin, [q.setKeys({ admin: k.admin.publicKey, newAdmin: k.admin.publicKey, oracle: k.oracle.publicKey, resolver: k.resolver.publicKey })]));
    const v3 = decodeVenue((await world.rpc.account(q.venue)).bytes);
    ok(`setKeys (${custody}): the oracle key moves and comes back`, !r.error && !back.error && v2.oracle === x.address && v3.oracle === k.oracle.address, r.error?.name ?? back.error?.name ?? "ok");
  }

  // On the world's venues: open positions, free collateral, liquidation, the house.
  for (const name of VENUES) {
    const v = world.venues[name];
    await keeper.pause(name);
    const a = await trader(world, 10_000_000_000n);
    for await (const s of deposit(v, a, 10_000_000_000n)) note(`deposit ${name}`, s);
    const perp = await v.openMarket("perp");
    const event = await v.openMarket("event");
    const pm = await v.market(perp);
    // 20,000 of notional on the perpetual (2,000 of margin) and 1,000 YES.
    let r = note(`open perp ${name}`, await v.transact(a.key, [await v.client.trade({ owner: a.key.publicKey, marketId: perp, delta: (20_000n * ONE * ONE) / pm.price })]));
    let t = await v.trader(a.key.publicKey);
    r = r.error ? r : note(`open event ${name}`, await v.transact(a.key, [await v.client.trade({ owner: a.key.publicKey, marketId: event, delta: 1_000n * ONE, others: openMarketIds(t, event) })]));
    ok(`trade on ${v.label}: two positions, the second naming the first`, !r.error, r.error?.name ?? "ok");
    // Growing the first position (slot 0) with its market id as a BigInt,
    // which trade() takes: the other positions named must leave it out, or
    // the program reads the traded market where the event market should be.
    t = await v.trader(a.key.publicKey);
    r = note(`trade bigint ${name}`, await v.transact(a.key, [await v.client.trade({ owner: a.key.publicKey, marketId: BigInt(perp), delta: ONE, others: openMarketIds(t, BigInt(perp)) })]));
    ok(`trade on ${v.label} with the market id as a BigInt: openMarketIds leaves the traded market out`, !r.error, r.error?.name ?? "ok");
    t = await v.trader(a.key.publicKey);
    const markets = await v.markets();
    const m = traderMargin(t, markets);
    const ids = openMarketIds(t);
    r = note(`withdraw over ${name}`, await v.transact(a.key, [await v.client.withdraw({ owner: a.key.publicKey, amount: m.free + 1n, nonce: freshNonce(), recipient: a.tokens, positions: ids })]));
    ok(`withdraw on ${v.label}: one unit over the client's free collateral is refused`, r.error?.name === "InsufficientCollateral", `free ${usdc(m.free)}; ${r.error?.name ?? "landed"}`);
    r = note(`withdraw free ${name}`, await v.transact(a.key, [await v.client.withdraw({ owner: a.key.publicKey, amount: m.free, nonce: freshNonce(), recipient: a.tokens, positions: ids })]));
    ok(`withdraw on ${v.label}: exactly the client's free collateral is paid, open positions named`, !r.error && r.outcome && r.outcome.backed + r.outcome.instant + r.outcome.queued === m.free, r.error?.name ?? `free ${usdc(m.free)}: ${usdc(r.outcome.backed)} backed`);
    r = note(`withdraw unnamed ${name}`, await v.transact(a.key, [await v.client.withdraw({ owner: a.key.publicKey, amount: 1n, nonce: freshNonce(), recipient: a.tokens })]));
    ok(`withdraw on ${v.label}: without its open positions' markets it is refused`, Boolean(r.error), r.error?.name ?? "landed");

    // A trader all in at 10x; the price falls 6%: below maintenance.
    const b = await trader(world, 1_000_000_000n);
    for await (const s of deposit(v, b, 1_000_000_000n)) note(`deposit b ${name}`, s);
    const size = (10_000n * ONE * ONE) / pm.price;
    r = note(`open b ${name}`, await v.transact(b.key, [await v.client.trade({ owner: b.key.publicKey, marketId: perp, delta: size })]));
    r = note(`liquidate healthy ${name}`, await v.transact(a.key, [await v.client.liquidate({ liquidator: a.key.publicKey, owner: b.key.publicKey, positions: [perp] })]));
    ok(`liquidate on ${v.label}: a healthy trader is refused`, r.error?.name === "Healthy", r.error?.name ?? "landed");
    let at = await world.clockS();
    while (at <= (await v.market(perp)).priceAt) {
      await sleep(300);
      at = await world.clockS();
    }
    r = note(`price drop ${name}`, await v.transact(k.oracle, [await v.client.postPrice({ oracle: k.oracle.publicKey, marketId: perp, price: (pm.price * 94n) / 100n, at })]));
    const tb = await v.trader(b.key.publicKey);
    const mb = traderMargin(tb, await v.markets());
    const la = (await v.trader(a.key.publicKey)).collateral;
    r = note(`liquidate ${name}`, await v.transact(a.key, [await v.client.liquidate({ liquidator: a.key.publicKey, owner: b.key.publicKey, positions: openMarketIds(tb) })]));
    const tb2 = await v.trader(b.key.publicKey);
    const la2 = (await v.trader(a.key.publicKey)).collateral;
    ok(`liquidate on ${v.label}: the client says liquidatable, the program agrees, the fee moves`, mb.liquidatable && !r.error && openMarketIds(tb2).length === 0 && la2 > la, `equity ${usdc(mb.equity)} under maintenance ${usdc(mb.maintenance)}; ${r.error?.name ?? `fee ${usdc(la2 - la)}`}`);

    // The house takes a little of its pool back.
    r = note(`pool withdraw ${name}`, await v.transact(k.house, [await v.client.poolWithdraw({ house: k.house.publicKey, amount: 1_000_000_000n, nonce: freshNonce(), recipient: world.houseTokens })]));
    ok(`poolWithdraw on ${v.label}`, !r.error && r.outcome && (name === "plain" ? r.outcome.instant === 1_000_000_000n : r.outcome.backed === 1_000_000_000n), r.error?.name ?? (name === "plain" ? `${usdc(r.outcome.instant)} paid` : `${usdc(r.outcome.backed)} backed by the house's own deposit`));
    if (name === "bulkhead") {
      // A payout the Vault queues (more than the burst, to an owner with no
      // deposit): its ticket is where the client says.
      const nobody = await trader(world, 0n);
      const nonce = freshNonce();
      const ticket = b58encode(await v.client.ticket(k.admin.publicKey, nonce));
      r = note(`queued ${name}`, await v.transact(k.admin, [await v.client.adminPayout({ admin: k.admin.publicKey, amount: 25_000_000_000n, nonce, recipient: nobody.tokens, recipientOwner: nobody.key.publicKey })]));
      const tx = await world.transaction(r.signature);
      const i = tx?.transaction?.message?.accountKeys?.indexOf(ticket) ?? -1;
      ok(`a queued payout on ${v.label} opens its ticket at the client's address`, !r.error && r.outcome?.queued === 25_000_000_000n && i >= 0 && tx.meta.preBalances[i] === 0 && tx.meta.postBalances[i] > 0, r.error?.name ?? `queued ${usdc(r.outcome?.queued ?? 0n)}, ticket ${ticket.slice(0, 12)}… rent ${tx?.meta?.postBalances?.[i]}`);
    }
    await keeper.resume(name);
  }
}

// --- the demo service over HTTP ------------------------------------------------------------

/** A POST to /api/rob, read as server-sent events until the stream ends. */
async function rob(base, body) {
  const r = await fetch(`${base}/api/rob`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  if (!r.ok) return { status: r.status, error: await r.text(), events: [] };
  const events = [];
  let buf = "";
  const decoder = new TextDecoder();
  for await (const chunk of r.body) {
    buf += decoder.decode(chunk, { stream: true });
    for (let i = buf.indexOf("\n\n"); i >= 0; i = buf.indexOf("\n\n")) {
      const frame = buf.slice(0, i);
      buf = buf.slice(i + 2);
      const event = /^event: (.*)$/m.exec(frame)?.[1];
      const data = /^data: (.*)$/m.exec(frame)?.[1];
      if (event) events.push({ event, data: data ? JSON.parse(data) : null });
    }
  }
  return { status: r.status, events };
}

async function serviceScenario(ctx) {
  const { world, record } = ctx;
  const ok = (what, cond, detail) => check("service", what, cond, detail);
  const cfgPath = `${DIR}/demo.json`;
  const historyFile = `${DIR}/history.json`;
  rmSync(historyFile, { force: true });
  writeFileSync(cfgPath, JSON.stringify(demoConfig({
    traceFile: TRACE, historyFile, guardianLog: ctx.guardianLog,
    theft: { freezeWaitS: 20, cancelWaitS: 120, janitorWaitS: 120 },
    limits: { rpcPerS: 5, rpcBurst: 20, readPerS: 20, readBurst: 100, faucetPerHour: 10, robPerHour: 100 },
  }), null, 2));
  const out = openSync(`${DIR}/service.log`, "w");
  const service = spawn("node", [`${ROOT}/cloud/demo/server.mjs`, cfgPath], { stdio: ["ignore", out, out] });
  const base = `http://127.0.0.1:${SERVICE_PORT}`;
  const run = { venue: "service", key: "api", requests: [] };
  record.runs.push(run);
  try {
    for (let i = 0; ; i++) {
      if (service.exitCode !== null) throw new Error(`the service exited: ${readFileSync(`${DIR}/service.log`, "utf8").slice(-500)}`);
      if (readFileSync(`${DIR}/service.log`, "utf8").includes('"msg":"listening"')) break;
      if (i > 120) throw new Error("the service did not start in 60 s");
      await sleep(500);
    }
    const get = async (path) => {
      const r = await fetch(`${base}${path}`);
      return { status: r.status, body: await r.json() };
    };
    const post = async (path, body, headers = {}) => {
      const r = await fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });
      return { status: r.status, body: await r.json().catch(() => null) };
    };
    log(" -- the demo service at " + base);
    const wi = await get("/api/world");
    ok("GET /api/world names both venues and the protocol", wi.status === 200 && wi.body.venues.plain.program === W.plain.program && wi.body.venues.bulkhead.program === W.bulkhead.program && wi.body.protocol === W.protocol && wi.body.rpcPath === "/api/rpc", `${wi.status}; ${wi.body.venues?.bulkhead?.markets?.length} markets on the Bulkhead venue`);
    // Let the service's keeper post once before anyone trades.
    await sleep(3000);
    let st = await get("/api/state");
    run.stateBefore = st.body;
    const b0 = st.body.venues?.bulkhead;
    ok("GET /api/state: the Bulkhead venue, sealed, unfrozen, with its worst case", st.status === 200 && b0.sealed && !b0.frozen && BigInt(b0.unbackedAvailableNow) > 0n && BigInt(b0.worst1h) > 0n && b0.guardiansLive === 4, `worst now ${usdc(BigInt(b0.unbackedAvailableNow))}, 1h ${usdc(BigInt(b0.worst1h))}, 24h ${usdc(BigInt(b0.worst24h))}, guardians live ${b0.guardiansLive}/${b0.guardianCount}`);

    // The faucet, once per owner.
    const owner = Keypair.generate().address;
    const f1 = await post("/api/faucet", { owner });
    const ata = f1.body?.tokens;
    const got = ata ? await world.tokenBalance(ata) : 0n;
    const sol = await world.lamports(owner);
    ok("POST /api/faucet: 10,000 test USDC and a little SOL, token account created", f1.status === 200 && got === 10_000_000_000n && sol > 0n, `${f1.status}; ${usdc(got)}, ${Number(sol) / 1e9} SOL; ${f1.body?.signature?.slice(0, 16)}…`);
    ok("POST /api/faucet: the SOL also as lamports, a decimal string, and what arrived", f1.body?.lamports === "50000000" && BigInt(f1.body.lamports) === sol && f1.body.sol === 0.05, `lamports ${JSON.stringify(f1.body?.lamports)}, sol ${f1.body?.sol}; the owner holds ${sol}`);
    const f2 = await post("/api/faucet", { owner });
    ok("POST /api/faucet: the same owner again within the hour is refused", f2.status === 429, `${f2.status} ${f2.body?.error}`);
    const f3 = await post("/api/faucet", { owner: "not-a-key" });
    ok("POST /api/faucet: an owner that is not a key is refused", f3.status === 400, `${f3.status} ${f3.body?.error}`);

    // The RPC proxy: the allowlist, and the per-IP limit.
    const r1 = await post("/api/rpc", { jsonrpc: "2.0", id: 1, method: "getBalance", params: [owner, { commitment: "confirmed" }] });
    ok("POST /api/rpc: an allowed method is proxied", r1.status === 200 && r1.body?.result?.value > 0, `${r1.status}; ${r1.body?.result?.value} lamports`);
    const r2 = await post("/api/rpc", { jsonrpc: "2.0", id: 1, method: "getProgramAccounts", params: [W.bulkhead.program] });
    ok("POST /api/rpc: a method off the allowlist is 403", r2.status === 403, `${r2.status} ${r2.body?.error?.slice(0, 60)}`);
    const r3 = await post("/api/rpc", [{ jsonrpc: "2.0", id: 1, method: "getBalance", params: [owner, { commitment: "confirmed" }] }]);
    ok("POST /api/rpc: a batch is refused", r3.status === 400, `${r3.status}`);
    const burst = await Promise.all(Array.from({ length: 30 }, () => post("/api/rpc", { jsonrpc: "2.0", id: 1, method: "getLatestBlockhash", params: [] })));
    const limited = burst.filter((r) => r.status === 429).length;
    ok("POST /api/rpc: past the per-IP burst, 429", limited > 0, `${limited} of 30 quick requests limited (burst 20, 5/s)`);
    const pre = await fetch(`${base}/api/state`, { method: "OPTIONS", headers: { origin: "http://localhost:8000" } });
    const bad = await fetch(`${base}/api/state`, { headers: { origin: "https://elsewhere.example" } });
    ok("CORS: the site's origin only", pre.status === 204 && pre.headers.get("access-control-allow-origin") === "http://localhost:8000" && !bad.headers.get("access-control-allow-origin"), `preflight ${pre.status}, allow ${pre.headers.get("access-control-allow-origin")}; other origin: ${bad.headers.get("access-control-allow-origin") ?? "none"}`);

    // One theft through /api/rob; a second request joins it.
    log(" -- POST /api/rob: the oracle key of the Bulkhead venue, and a second request that joins it");
    const first = rob(base, { venue: "bulkhead", key: "oracle" });
    await sleep(1500);
    const second = rob(base, { venue: "bulkhead", key: "admin" });
    const [a, b] = await Promise.all([first, second]);
    for (const e of a.events) if (e.data?.label) log(`   [${e.event}] ${e.data.label}`);
    run.rob1 = a.events;
    const shape = a.events.map((e) => e.event);
    const doneAt = shape.indexOf("done");
    ok("the stream: theft, the playbook's steps, done, the janitor's steps, end", shape[0] === "theft" && doneAt > 1 && shape.slice(1, doneAt).every((x) => x === "step") && shape.slice(doneAt + 1, -1).every((x) => x === "janitor") && shape.at(-1) === "end", shape.join(" "));
    const totalsA = a.events[doneAt]?.data?.totals;
    ok("a second request on the same venue joins the running theft", b.events[0]?.data?.joined === true && b.events[0].data.id === a.events[0].data.id && jsonText(b.events.find((e) => e.event === "done")?.data) === jsonText(a.events[doneAt]?.data), `joined ${b.events[0]?.data?.joined}, same id ${b.events[0]?.data?.id === a.events[0]?.data?.id}`);
    const keys = ["ordered", "paid", "queued", "cancelled", "frozenAfterMs", "vaultBefore", "vaultAfter"];
    ok("done carries { ordered, paid, queued, cancelled, frozenAfterMs, vaultBefore, vaultAfter }", totalsA && keys.every((k) => k in totalsA), keys.filter((k) => !(totalsA && k in totalsA)).join(", ") || "all there");
    ok("the theft through the API: at most the burst, frozen, every ticket cancelled", totalsA && BigInt(totalsA.instant) <= BigInt(b0.unbackedAvailableNow) && totalsA.frozenAfterMs !== null && totalsA.pendingAfter === 0 && BigInt(totalsA.cancelled) === BigInt(totalsA.queued), totalsA ? `unbacked ${usdc(BigInt(totalsA.instant))} (burst ${usdc(BigInt(b0.unbackedAvailableNow))}), frozen ${totalsA.frozenAfterMs} ms after the first payout, cancelled ${usdc(BigInt(totalsA.cancelled))} of ${usdc(BigInt(totalsA.queued))}` : "no totals");
    st = await get("/api/state");
    const b1 = st.body.venues.bulkhead;
    run.stateAfterFirst = st.body;
    ok("after the janitor: the Bulkhead venue unfrozen, nothing pending, the pool back", !b1.frozen && b1.pendingTickets === 0 && BigInt(b1.pool) === BigInt(W.pool), `frozen ${b1.frozen}, pending ${b1.pendingTickets}, pool ${usdc(BigInt(b1.pool))}`);
    ok("/api/state says what an unbacked payout gets now: after a theft, only what has refilled", b1.unbackedAvailableNow !== undefined && BigInt(b1.unbackedAvailableNow) < BigInt(b0.unbackedAvailableNow), `${usdc(BigInt(b1.unbackedAvailableNow))} now, ${usdc(BigInt(b0.unbackedAvailableNow))} before the first theft`);

    // A second theft meets a fresh venue.
    log(" -- POST /api/rob: the resolver key of the Bulkhead venue, on the venue the janitor restored");
    const c = await rob(base, { venue: "bulkhead", key: "resolver" });
    for (const e of c.events) if (e.data?.label) log(`   [${e.event}] ${e.data.label}`);
    run.rob2 = c.events;
    const totalsC = c.events.find((e) => e.event === "done")?.data?.totals;
    ok("the second theft starts on an unfrozen venue with nothing pending and is frozen again", totalsC && b1.frozen === false && totalsC.frozenAfterMs !== null && totalsC.pendingAfter === 0, totalsC ? `unbacked ${usdc(BigInt(totalsC.instant))}, queued ${usdc(BigInt(totalsC.queued))}, frozen ${totalsC.frozenAfterMs} ms after the first payout` : "no totals");
    st = await get("/api/state");
    const b2 = st.body.venues.bulkhead;
    ok("after the second janitor: unfrozen, nothing pending, the pool back, an event market open", !b2.frozen && b2.pendingTickets === 0 && BigInt(b2.pool) === BigInt(W.pool) && b2.markets.some((m) => m.kind === "event" && m.status === "open"), `frozen ${b2.frozen}, pending ${b2.pendingTickets}, pool ${usdc(BigInt(b2.pool))}`);

    // The plain venue through the API: the admin key, then the janitor.
    log(" -- POST /api/rob: the admin key of the plain venue");
    const p = await rob(base, { venue: "plain", key: "admin" });
    for (const e of p.events) if (e.data?.label) log(`   [${e.event}] ${e.data.label}`);
    run.rob3 = p.events;
    const totalsP = p.events.find((e) => e.event === "done")?.data?.totals;
    ok("the plain venue through the API: emptied", totalsP && BigInt(totalsP.vaultAfter) === 0n, totalsP ? `${usdc(BigInt(totalsP.vaultBefore))} -> ${usdc(BigInt(totalsP.vaultAfter))}` : "no totals");
    st = await get("/api/state");
    const p2 = st.body.venues.plain;
    ok("after the janitor: the plain venue's pool and budget back, its books whole", BigInt(p2.pool) === BigInt(W.pool) && BigInt(p2.budget.left) === BigInt(W.plain.budgetMax) && BigInt(p2.custody) === BigInt(p2.pool) + BigInt(p2.collateralTotal), `pool ${usdc(BigInt(p2.pool))}, budget left ${usdc(BigInt(p2.budget.left))}, custody ${usdc(BigInt(p2.custody))}`);

    const h = await get("/api/history");
    ok("GET /api/history lists the thefts, newest first, with signatures", h.status === 200 && h.body.thefts.length === 3 && h.body.thefts[0].venue === "plain" && h.body.thefts.every((t) => t.signatures.length > 0), `${h.body.thefts?.length} thefts`);
    const tr = await get("/api/trace");
    const trText = JSON.stringify(tr.body);
    const trAbs = absolutePaths(trText, [ROOT, homedir()]);
    ok("GET /api/trace serves the recorded trace, its paths repo-relative", tr.status === 200 && Array.isArray(tr.body.scenarios) && tr.body.paths === "relative to the repository root" && trAbs.length === 0, `${tr.status}; ${tr.body.scenarios?.length} scenarios recorded; absolute paths: ${trAbs.length ? trAbs.slice(0, 3).join(", ") : "none"}`);
    const hist = (await get("/api/history")).body.thefts;
    const sumStolen = hist.filter((x) => x.venue === "bulkhead").reduce((a, x) => a + BigInt(x.totals.stolen), 0n);
    const stNow = (await get("/api/state")).body.venues.bulkhead.robbed;
    ok("history and /api/state say what was stolen, the thieves' stakes left out", hist.every((x) => x.totals.stolen !== undefined && BigInt(x.totals.stolen) <= BigInt(x.totals.paid)) && BigInt(stNow.stolen) === sumStolen && BigInt(stNow.stolen) < BigInt(stNow.paid), `the Bulkhead venue: stolen ${usdc(BigInt(stNow.stolen))}, paid ${usdc(BigInt(stNow.paid))}`);
    ok("the service's done.freeze names the rule that froze the Bulkhead venue", totalsA?.freeze?.rule === "outflow" || totalsA?.freeze?.rule === "price watch", `${totalsA?.freeze?.rule}: ${totalsA?.freeze?.reason?.slice(0, 80)}`);
    const no = await post("/api/rob", { venue: "plain", key: "mint" });
    ok("POST /api/rob: an unknown key is refused", no.status === 400, `${no.status} ${no.body?.error}`);
    const lines = readFileSync(`${DIR}/service.log`, "utf8").split("\n").filter((l) => l.startsWith("{"));
    const keyBytes = readFileSync(keyPath("admin"), "utf8").slice(1, 40);
    ok("the service log: a JSON line per request, no key in it", lines.filter((l) => l.includes('"path":"/api/')).length >= 40 && !lines.some((l) => l.includes(keyBytes)), `${lines.length} lines`);
  } finally {
    service.kill("SIGTERM");
  }
}

/** One validator, the guardian and the service's config, up until Ctrl-C. */
async function local() {
  const boot = await startValidator("local");
  const watch = await priceWatchEntry({ program: W.bulkhead.program, marketId: 0, reference: { account: PYTH, feedId: SOL_USD }, maxDeviation: 0.05, maxAgeS: 86_400, confirmations: 2, name: "bulkhead SOL-PERP" });
  const g = await startGuardian("local", { priceWatch: watch });
  const path = `${DIR}/demo.json`;
  // A new chain: the thefts of an earlier one are not its history.
  rmSync(`${DIR}/history-local.json`, { force: true });
  writeFileSync(path, JSON.stringify(demoConfig({ keeper: { everyS: 2, maxPythAgeS: 86_400 }, traceFile: TRACE, historyFile: `${DIR}/history-local.json`, guardianLog: g.logPath }), null, 2));
  log(`validator ${RPC} (genesis ${boot.genesis}), the guardian watching the Bulkhead venue (log ${g.logPath})`);
  log(`the demo service's config: ${path}`);
  log(`start it with: node cloud/demo/server.mjs ${path}    (it listens on http://127.0.0.1:${SERVICE_PORT}/api/)`);
  log("Ctrl-C stops the validator and the guardian.");
  await new Promise(() => {});
}

/** The trace, every path in it written relative to the repository root. */
function writeTrace() {
  mkdirSync(dirname(TRACE), { recursive: true });
  const body = repoRelative({ paths: "relative to the repository root", ...trace, finishedAt: new Date().toISOString() }, [ROOT]);
  writeFileSync(TRACE, jsonText(body) + "\n");
}

process.on("SIGINT", async () => {
  stopGuardian();
  await stopValidator();
  process.exit(130);
});

if (import.meta.url === `file://${process.argv[1]}`) {
  if (ONLY[0] === "local") await local();
  const names = ONLY.length ? ONLY : Object.keys(SCENARIOS);
  for (const n of names) {
    if (!SCENARIOS[n]) {
      console.error(`unknown scenario ${n} (one of ${Object.keys(SCENARIOS).join(", ")})`);
      process.exit(2);
    }
  }
  for (const n of names) await SCENARIOS[n]();
  writeTrace();
  // The trace goes to the site and to people: it names no machine.
  const abs = absolutePaths(readFileSync(TRACE, "utf8"), [ROOT, homedir()]);
  check("trace", "the trace holds no absolute path", abs.length === 0, abs.length ? abs.slice(0, 5).join(", ") : "none");
  writeTrace();
  const failed = checks.filter((c) => !c.ok);
  log(`\n== ${checks.length - failed.length} of ${checks.length} checks passed; trace ${TRACE}`);
  for (const f of failed) log(`FAILED [${f.scenario}] ${f.what}: ${f.detail ?? ""}`);
  log(failed.length ? "QUAY E2E FAILED" : "QUAY E2E PASSED");
  process.exit(failed.length ? 1 : 0);
}
