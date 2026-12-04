// Taking Quay to devnet (cloud/deploy/quay.mjs) without a validator: the
// refusals (a binary that is not sBPF v3, not Quay, built for another Vault,
// too large; an upgrade after the seal became executable; a pool seed the
// vault does not hold), the plan each command decides from, the configs it
// writes (checked by the service's and the guardian's own config checks), and
// the account decoders. scripts/quay-dryrun.sh runs all of it on a validator.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, chmodSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { key, b58encode, GENESIS } from "../lib/solana.mjs";
import { Keypair } from "../lib/signer.mjs";
import { KIND } from "../lib/quay.mjs";
import { checkConfig } from "../guardian/policy.mjs";
import { loadConfig } from "../demo/server.mjs";
import {
  binaryProblems, elfHeader, sealGate, shownUrl, poolSeedProblem, twinBudget, decodeBacking, decodeProgramdata, codeIs, planSteps, buildConfigs, guardianConfig,
  publicKeyOf, clusterName, deployerOf, MARKETS, U64_MAX, USDC, PUBLIC_DEVNET_RPC, DEMO_KEYS,
} from "../deploy/quay.mjs";
import { callableAfter } from "../deploy/loader.mjs";

const k = (n) => b58encode(new Uint8Array(32).fill(n));
const VAULT = "HK5FbaLtvNSPHj9HYbuStfVxXktkoMejJ9GEjn8WCY1b";

/** An ELF64 header with `machine` and `flags`, then whatever `parts` say. */
function elf({ machine = 0xf7, flags = 3, parts = ["quay:paid", "plain-vault", key(VAULT)], size = 0 } = {}) {
  const h = new Uint8Array(64);
  h.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]);
  const v = new DataView(h.buffer);
  v.setUint16(18, machine, true);
  v.setUint32(48, flags, true);
  const body = parts.map((p) => (typeof p === "string" ? new TextEncoder().encode(p) : p));
  const out = new Uint8Array(Math.max(size, 64 + body.reduce((n, b) => n + b.length + 1, 0)));
  out.set(h);
  let o = 64;
  for (const b of body) {
    out.set(b, o);
    o += b.length + 1;
  }
  return out;
}

// --- the binary -------------------------------------------------------------------

test("a Quay binary built for this Vault passes; every other is refused, and says why", () => {
  assert.deepEqual(binaryProblems(elf(), { vaultId: VAULT, capacity: 100_000 }), []);
  assert.deepEqual(elfHeader(elf()), { machine: 247, flags: 3 });
  assert.deepEqual(binaryProblems(new Uint8Array(100), { vaultId: VAULT, capacity: 100_000 }), ["not an ELF64 file"]);
  assert.match(binaryProblems(elf({ flags: 0 }), { vaultId: VAULT, capacity: 100_000 }).join(), /not sBPF v3 \(e_machine 247, e_flags 0/);
  assert.match(binaryProblems(elf({ machine: 0x107 }), { vaultId: VAULT, capacity: 100_000 }).join(), /not sBPF v3/);
  // Harbor's binary (the placeholder) carries neither Quay's event nor its seed.
  assert.match(binaryProblems(elf({ parts: [key(VAULT)] }), { vaultId: VAULT, capacity: 100_000 }).join(), /not Quay: quay:paid and plain-vault not in it/);
  // Built for the local Vault: the devnet id is not in it.
  const local = binaryProblems(elf({ parts: ["quay:paid", "plain-vault", key(k(9))] }), { vaultId: VAULT, capacity: 100_000 });
  assert.deepEqual(local, [`not built for the Vault ${VAULT}: its id is not baked into the binary (scripts/build-quay.sh ${VAULT} <dir>)`]);
  assert.match(binaryProblems(elf({ parts: ["quay:paid", "plain-vault", key(VAULT), key(VAULT)] }), { vaultId: VAULT, capacity: 100_000 }).join(), /occurs 2 times/);
  assert.deepEqual(binaryProblems(elf({ size: 100_001 }), { vaultId: VAULT, capacity: 100_000 }), ["100,001 bytes, more than the 100,000 bytes of programdata allocated"]);
  assert.deepEqual(binaryProblems(elf({ size: 100_000 }), { vaultId: VAULT, capacity: 100_000 }), [], "exactly the allocation fits");
});

test("the upgrade waits for nobody but refuses once the seal is executable, unless told --after-seal", () => {
  const before = { nowS: 1_000, sealed: false, sealExecutableS: 2_000 };
  assert.equal(sealGate(before), null);
  assert.match(sealGate({ ...before, nowS: 2_000 }), /executable since .*the placeholder lets any user withdraw.*--after-seal/);
  assert.match(sealGate({ ...before, nowS: 2_000, sealed: true }), /the seal has executed: the placeholder at Quay's id is live and lets any user withdraw/);
  assert.equal(sealGate({ ...before, nowS: 9_999 }, true), null, "--after-seal");
  assert.equal(sealGate({ ...before, sealExecutableS: 0 }), null, "no seal proposed");
});

test("the pool is seeded only with the whale's backing, and only when the vault holds exactly that", () => {
  const T = 10_000_000n * USDC;
  assert.equal(poolSeedProblem({ backing: T, balance: T }), null);
  assert.equal(poolSeedProblem({ backing: null, balance: T }), "the whale has no backing in the Vault");
  assert.equal(poolSeedProblem({ backing: T, balance: T + 5n }), `the whale's backing is ${T} but the vault holds ${T + 5n}`);
  assert.match(poolSeedProblem({ backing: T, balance: T, queued: 3n, pendingTickets: 1 }), /1 ticket\(s\) queue 3/);
  assert.match(poolSeedProblem({ backing: T, balance: T, cancelled: 2n }), /cancelled, off any books/);
});

test("the plain twin's budget: 2% of the pool, refilled over an hour", () => {
  assert.deepEqual(twinBudget(10_000_000n * USDC), { budgetMax: 200_000n * USDC, budgetPerS: 55_555_555n });
});

test("a Vault backing account and a programdata account decode; the code comparison allows only zeros after the file", () => {
  const d = new Uint8Array(464);
  d.set(new TextEncoder().encode("BHBACKG1"));
  d.set(key(k(1)), 8);
  d.set(key(k(2)), 40);
  d.set(key(k(3)), 73); // slot 0: mint
  new DataView(d.buffer).setBigUint64(105, 10_000_000n * USDC, true); // its amount (i128, low half)
  assert.deepEqual(decodeBacking(d), { protocol: k(1), owner: k(2), positions: [{ mint: k(3), amount: 10_000_000n * USDC }] });
  assert.throws(() => decodeBacking(d.slice(0, 463)), /not a Bulkhead backing/);
  const pd = new Uint8Array(45 + 10);
  new DataView(pd.buffer).setUint32(0, 3, true);
  pd[12] = 1;
  pd.set(key(k(4)), 13);
  pd.set([1, 2, 3], 45);
  const got = decodeProgramdata(pd);
  assert.equal(got.authority, k(4));
  assert.equal(codeIs(got.code, Uint8Array.of(1, 2, 3)), true);
  assert.equal(codeIs(got.code, Uint8Array.of(1, 2)), false, "a 3 where zeros must be");
  pd[50] = 9;
  assert.equal(codeIs(decodeProgramdata(pd).code, Uint8Array.of(1, 2, 3)), false, "padding that is not zero");
  assert.equal(decodeProgramdata(new Uint8Array(45)), null, "not tag 3");
});

test("the read-only commands read a key file's public key, never its secret", () => {
  const dir = mkdtempSync(join(tmpdir(), "quay-deploy-"));
  const kp = Keypair.generate();
  kp.save(join(dir, "a.json"));
  assert.equal(publicKeyOf(join(dir, "a.json")), kp.address);
  writeFileSync(join(dir, "b.json"), "[1,2,3]");
  assert.throws(() => publicKeyOf(join(dir, "b.json")), /not a keypair file/);
  assert.equal(clusterName(GENESIS.devnet), "devnet");
  assert.equal(clusterName(GENESIS["mainnet-beta"]), "mainnet-beta");
  assert.equal(clusterName("8e82fvcYb6FAgqKXWWAkd6kPzZbHqPB9wqxHHHSPNQ4p"), "localnet");
  rmSync(dir, { recursive: true });
});

test("plan, configs and check take the deployer's address and never load its secret; the commands that sign refuse an address", () => {
  const dir = mkdtempSync(join(tmpdir(), "quay-deploy-"));
  const kp = Keypair.generate();
  const file = join(dir, "deployer.json");
  kp.save(file);
  const loaded = [];
  const load = (p) => {
    loaded.push(p);
    return Keypair.load(p);
  };
  for (const cmd of ["plan", "configs", "check"]) {
    assert.deepEqual(deployerOf(cmd, kp.address, { load }), { address: kp.address }, `${cmd} with the address`);
    assert.deepEqual(deployerOf(cmd, file, { load }), { address: kp.address }, `${cmd} with the file: its public key`);
  }
  assert.deepEqual(loaded, [], "no read-only command loaded the secret key");
  // A host with no deployer key: configs never touches a file.
  assert.deepEqual(deployerOf("configs", kp.address, { exists: () => false, load: () => assert.fail("loaded"), publicKey: () => assert.fail("read a file") }), { address: kp.address });
  for (const cmd of ["upgrade", "init", "markets", "twin", "rehearse-preseal"]) {
    assert.throws(() => deployerOf(cmd, kp.address, { load }), new RegExp(`^Error: ${cmd} signs: give the deployer's keypair file, not its address$`));
    assert.equal(deployerOf(cmd, file, { load }).address, kp.address, `${cmd} loads the keypair`);
  }
  assert.equal(loaded.length, 5, "each command that signs loaded the file once");
  rmSync(dir, { recursive: true });
});

// --- the plan --------------------------------------------------------------------------

const POOL = 10_000_000n * USDC;
const market = (m) => ({ id: m.id, kind: m.kind, status: 0, maxLeverage: m.maxLeverage, maxAgeS: m.maxAgeS, price: 0n, priceAt: 0 });
const venue = (o = {}) => ({ admin: k(20), oracle: k(21), resolver: k(22), house: k(30), custody: 0, marketCount: 2, pool: POOL, collateralTotal: 0n, budgetMax: U64_MAX, budgetPerS: 0n, ...o });

/** A survey of the state devnet is in: the placeholder at Quay's id, the market set up, nothing of Quay's yet. */
function fresh(o = {}) {
  return {
    nowS: 1_000, deployer: k(10), quayId: k(11), whale: k(30),
    program: { exists: true, loader: true, authority: k(10), capacity: 100_000, codeMatches: false, codeSha: "53279" },
    file: { path: "quay.so", length: 72_648, sha256: "699772", problems: [] },
    protocol: { sealed: false, sealExecutableS: 9_000 },
    vault: { queuedAmount: 0n, cancelled: 0n, pendingTickets: 0 },
    balance: POOL, backing: POOL,
    bulkhead: { venue: null, markets: [] },
    twin: null,
    configs: { demo: false, guardian: false },
    ...o,
  };
}
const byStep = (s, opts) => Object.fromEntries(planSteps(s, opts).map((x) => [x.step, x]));

test("plan, from devnet's state today: the upgrade to do, everything after it waiting on it", () => {
  const p = byStep(fresh());
  assert.equal(p.upgrade.done, false);
  assert.equal(p.upgrade.blocked, undefined);
  assert.match(p.upgrade.would, /replace it with quay.so/);
  assert.equal(p.init.blocked, "the upgrade has not landed");
  assert.match(p.init.would, /pool_seed 10,000,000 USDC/);
  assert.equal(p["markets (Bulkhead)"].blocked, "the Bulkhead venue does not exist");
  assert.equal(p.twin.done, false);
  assert.equal(p.configs.done, false);
});

test("plan: the upgrade is blocked by a wrong binary, another authority, or the seal's clock", () => {
  assert.match(byStep(fresh({ file: { path: "harbor.so", length: 8_960, sha256: "543be6", problems: ["not Quay"] }, program: { ...fresh().program, codeMatches: true } })).upgrade.blocked, /not Quay/, "the placeholder's own file matches the program and is still refused");
  assert.match(byStep(fresh({ program: { ...fresh().program, authority: k(99) } })).upgrade.blocked, /the upgrade authority is .*, not the deployer/);
  assert.match(byStep(fresh({ nowS: 9_000 })).upgrade.blocked, /--after-seal/);
  assert.equal(byStep(fresh({ nowS: 9_000 }), { afterSeal: true }).upgrade.blocked, undefined);
  assert.match(byStep(fresh({ program: { exists: false } })).upgrade.blocked, /not there/);
});

test("plan: init is blocked when the vault holds other than the whale's backing", () => {
  const up = { program: { ...fresh().program, codeMatches: true } };
  assert.equal(byStep(fresh(up)).init.blocked, undefined, "the vault holds exactly the whale's backing");
  assert.equal(byStep(fresh(up)).upgrade.done, true);
  assert.match(byStep(fresh({ ...up, balance: POOL + 1n })).init.blocked, /the whale's backing is .* but the vault holds/);
});

test("plan: everything set up is done, and a market with other parameters blocks rather than being made again", () => {
  const markets = MARKETS.map(market);
  const done = fresh({
    program: { ...fresh().program, codeMatches: true },
    bulkhead: { venue: venue(), markets },
    twin: { id: k(12), deployed: true, codeMatches: true, authority: k(10), venue: venue({ custody: 1, budgetMax: 200_000n * USDC, budgetPerS: 55_555_555n }), markets },
    configs: { demo: true, guardian: true },
  });
  for (const x of planSteps(done)) assert.equal(x.done, true, x.step);
  const odd = { ...done, bulkhead: { venue: venue({ marketCount: 1 }), markets: [{ ...markets[0], maxLeverage: 10 }] } };
  assert.match(byStep(odd)["markets (Bulkhead)"].blocked, /other parameters/);
  const half = { ...done, bulkhead: { venue: venue({ marketCount: 1 }), markets: [markets[0]] } };
  assert.equal(byStep(half)["markets (Bulkhead)"].blocked, undefined);
  assert.match(byStep(half)["markets (Bulkhead)"].would, /create 1 \(a yes\/no market/);
  // Markets the janitor opened later (a resolved event market replaced) are not a change.
  const more = { ...done, bulkhead: { venue: venue({ marketCount: 3 }), markets: [...markets, market({ id: 2, kind: KIND.event, maxLeverage: 0, maxAgeS: 60 })] } };
  assert.equal(byStep(more)["markets (Bulkhead)"].done, true);
  const halfTwin = { ...done, twin: { ...done.twin, venue: venue({ custody: 1, pool: 0n }) } };
  assert.match(byStep(halfTwin).twin.would, /mint 10,000,000 USDC to the house and deposit it/);
  assert.equal(byStep({ ...done, twin: { ...done.twin, codeMatches: false, venue: null } }).twin.blocked, "the twin runs other code");
});

// --- the configs -------------------------------------------------------------------------

const WORLD = { vaultProgram: VAULT, mint: k(40), tokenProgram: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", whaleTokens: k(41) };

test("the configs: the service's and the guardian's, accepted by their own checks, every path absolute", async () => {
  const dir = mkdtempSync(join(tmpdir(), "quay-configs-"));
  const { mkdirSync } = await import("node:fs");
  mkdirSync(join(dir, "keys"));
  for (const n of [...Object.values(DEMO_KEYS), "whale", "mint-authority", "guardian0", "guardian1", "guardian2"]) {
    writeFileSync(join(dir, "keys", `${n}.json`), "[]");
    chmodSync(join(dir, "keys", `${n}.json`), 0o600);
  }
  const relative = dir.replace(process.cwd() + "/", "");
  const { demo, guardianBase } = buildConfigs({ dir: relative, cluster: "devnet", rpc: "https://private.example/key", backup: PUBLIC_DEVNET_RPC, world: WORLD, quay: k(11), twin: k(12), pool: POOL, siteOrigin: "https://quay.example" });
  const c = loadConfig(demo);
  assert.equal(c.cluster, "devnet");
  assert.ok(Object.values(c.keys).flat().every((p) => p.startsWith("/")), "absolute: both programs read paths from where they are started");
  assert.ok(c.guardianLog.startsWith("/") && c.historyFile.startsWith("/"));
  assert.equal(c.trustProxy, true, "behind the site's host");
  assert.deepEqual(c.siteOrigins, ["https://quay.example"]);
  assert.equal(c.venues.bulkhead.budgetMax, U64_MAX);
  assert.equal(c.venues.plain.budgetMax, 200_000n * USDC);
  assert.equal(c.houseTokens, WORLD.whaleTokens);
  const g = await guardianConfig(guardianBase);
  assert.deepEqual(checkConfig(g), ["no config.alert: actions, errors and urgent warnings go to this log only, and page nobody"]);
  assert.equal(g.rpc, "https://private.example/key");
  assert.deepEqual(g.rpcs, [PUBLIC_DEVNET_RPC], "the public RPC as the backup");
  assert.equal(g.protocolProgram, k(11));
  assert.ok(g.guardianKey.endsWith("/keys/guardian0.json") && g.guardianKey.startsWith("/"));
  assert.equal(g.priceWatch[0].owner, k(11));
  assert.equal(g.priceWatch[0].reference.account, "7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE");
  // Without a backup, or when the backup is the primary itself: no rpcs.
  assert.equal(buildConfigs({ dir, cluster: "localnet", rpc: "http://127.0.0.1:8899", world: WORLD, quay: k(11), twin: k(12), pool: POOL }).guardianBase.rpcs, undefined);
  assert.equal(buildConfigs({ dir, cluster: "devnet", rpc: PUBLIC_DEVNET_RPC, backup: PUBLIC_DEVNET_RPC, world: WORLD, quay: k(11), twin: k(12), pool: POOL }).guardianBase.rpcs, undefined);
  // Further backups follow the public RPC, which has the protocol's history; the primary and a repeat are listed once.
  const more = buildConfigs({ dir, cluster: "devnet", rpc: "https://private.example/key", backup: PUBLIC_DEVNET_RPC, moreBackups: ["https://second.example/?api_key=K", PUBLIC_DEVNET_RPC, "https://private.example/key", "https://second.example/?api_key=K"], world: WORLD, quay: k(11), twin: k(12), pool: POOL }).guardianBase;
  assert.deepEqual(more.rpcs, [PUBLIC_DEVNET_RPC, "https://second.example/?api_key=K"]);
  assert.deepEqual(checkConfig(await guardianConfig(more)), ["no config.alert: actions, errors and urgent warnings go to this log only, and page nobody"], "and the guardian's own check takes them");
  const local = buildConfigs({ dir, cluster: "localnet", rpc: "http://127.0.0.1:8899", world: WORLD, quay: k(11), twin: k(12), pool: POOL }).demo;
  assert.equal(local.trustProxy, false, "no site origin: no proxy");
  rmSync(dir, { recursive: true });
});

test("a printed RPC URL never carries a provider's key", () => {
  assert.equal(shownUrl("http://127.0.0.1:8899"), "http://127.0.0.1:8899");
  assert.equal(shownUrl("https://api.devnet.solana.com"), "https://api.devnet.solana.com");
  for (const keyed of ["https://rpc.example/?api-key=SECRET", "https://rpc.example/v2/SECRET", "https://user:SECRET@rpc.example", "not a url SECRET"]) {
    assert.equal(shownUrl(keyed), '"$RPC"');
  }
});

test("a program is not called in the slot it was deployed in: the loader waits for the next confirmed slot, or says none came", async () => {
  const status = (slot, err = null) => ({ value: [{ slot, err, confirmationStatus: "confirmed" }] });
  const slots = [700, 700, 700, 701];
  const rpc = {
    call: async (method, params) => {
      if (method === "getSignatureStatuses") return status(700);
      assert.equal(method, "getSlot");
      assert.deepEqual(params, [{ commitment: "confirmed" }], "the commitment a send is simulated at");
      return slots.shift();
    },
  };
  let pauses = 0;
  assert.equal(await callableAfter(rpc, "sig", { pause: async () => { pauses++; } }), 701);
  assert.equal(pauses, 3, "one pause for each read still in the deployment's slot");
  assert.equal(slots.length, 0, "and no read after the slot passed");

  // A chain that does not advance: bounded, and the error names both slots.
  let t = 0;
  const stuck = { call: async (method) => (method === "getSlot" ? 700 : status(700)) };
  await assert.rejects(
    callableAfter(stuck, "sig", { timeoutMs: 1_000, pause: async () => { t += 400; }, now: () => t }),
    /the confirmed slot is still 700 after 1000 ms: the program deployed in slot 700 is not callable yet/,
  );
  // A deployment the node does not know, or one that failed, is not waited on.
  await assert.rejects(callableAfter({ call: async () => ({ value: [null] }) }, "sig"), /has no status on this node/);
  await assert.rejects(callableAfter({ call: async () => status(5, { InstructionError: [1, "InvalidAccountData"] }) }, "sig"), /failed: \{"InstructionError"/);
});
