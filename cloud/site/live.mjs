// The page's one source of live data: the world, the venues' state every
// 2 s, the history every 10 s, and the chain's clock and slot every second
// for the masthead lamp. When the service does not answer, the recording of
// the end-to-end run (`/api/trace`, else `trace.json`) stands in, and says so.

import { Api } from "./api.mjs";
import { pageApiBase } from "./config.mjs";
import { proxyRpc } from "./chain.mjs";
import { IDS, SYSVAR_OWNER } from "../lib/solana.mjs";

export const api = new Api(pageApiBase());
export const rpc = proxyRpc(pageApiBase());

const subs = new Set();
export const live = {
  mode: null, // "live" | "recording" | "down"
  world: null,
  state: null,
  history: null,
  clock: null, // { slot, unixS, readAt }
  trace: null,
  error: null,
};
export const on = (fn) => {
  subs.add(fn);
  if (live.mode) fn(live, "init");
  return () => subs.delete(fn);
};
const emit = (what) => {
  for (const fn of subs) {
    try {
      fn(live, what);
    } catch (e) {
      console.error(e);
    }
  }
};

/** The recorded trace: from the service, else the copy bundled with the site. */
export async function loadTrace() {
  if (live.trace) return live.trace;
  try {
    live.trace = await api.trace();
    return live.trace;
  } catch {
    // the bundled copy
  }
  try {
    const r = await fetch(new URL("./trace.json", import.meta.url));
    if (r.ok) live.trace = await r.json();
  } catch {
    // none
  }
  return live.trace;
}

/** The world as the trace records it, shaped like /api/world's answer where the plates need it. */
export function worldFromTrace(t) {
  const w = t.world ?? {};
  return {
    cluster: "localnet",
    recorded: true,
    vaultProgram: w.vaultProgram,
    protocol: w.protocol,
    mint: w.mint,
    venues: {
      plain: { program: w.plain?.program, venue: w.plain?.venue, plainVault: w.plain?.plainVault, custody: w.plain?.plainVault, markets: [] },
      bulkhead: { program: w.bulkhead?.program, venue: w.bulkhead?.venue, vault: w.vault, vaultTokens: w.vaultTokens, custody: w.vaultTokens, markets: [] },
    },
  };
}

async function readClock() {
  try {
    const a = await rpc.account(IDS.clock, "confirmed", { owner: SYSVAR_OWNER });
    const v = new DataView(a.bytes.buffer, a.bytes.byteOffset);
    live.clock = { slot: v.getBigUint64(0, true), unixS: Number(v.getBigInt64(32, true)), readAt: Date.now() };
    emit("clock");
  } catch {
    // the lamp says when its last read was
  }
}

async function readState() {
  try {
    live.state = await api.state();
    live.error = null;
    emit("state");
  } catch (e) {
    live.error = e;
    emit("error");
  }
}

async function readHistory() {
  try {
    live.history = (await api.history()).thefts ?? [];
    emit("history");
  } catch {
    // the next read
  }
}

export const refreshState = readState;
export const refreshHistory = readHistory;

export async function start() {
  try {
    live.world = await api.world();
    live.mode = "live";
  } catch (e) {
    live.error = e;
    const t = await loadTrace();
    if (t) {
      live.mode = "recording";
      live.world = worldFromTrace(t);
      live.state = t.scenarios?.find((s) => s.name === "service")?.runs?.[0]?.stateBefore ?? null;
      live.history = [];
    } else live.mode = "down";
    emit("init");
    return;
  }
  emit("init");
  await Promise.all([readState(), readHistory(), readClock()]);
  setInterval(readClock, 1_000);
  setInterval(readState, 2_000);
  setInterval(readHistory, 10_000);
  setInterval(async () => {
    try {
      live.world = await api.world();
      emit("world");
    } catch {
      // the state read reports the service down
    }
  }, 30_000);
}
