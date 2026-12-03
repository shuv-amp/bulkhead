// The first screen: three keys, two ships on one sea. Holding a key for
// 700 ms runs the same theft on both exchanges at once: two /api/rob streams,
// or, when the service does not answer, the recorded end-to-end run on the
// same clock. The water, the doors and the verdicts come from the stream.

import { drawShip, KEYS, keyButton } from "./ship.mjs";
import { initial, reduce, recordedRun } from "./timeline.mjs";
import { cells, lostOf, beforeOf, shareOf, SINK, COMPARTMENTS, BREACH, wetSpan, verdict, doorWords, whole, waterline, bulkheadNote, burstCapacity } from "./story.mjs";
import { api, live, rpc, loadTrace, refreshHistory, refreshState } from "./live.mjs";
import { explorer } from "./config.mjs";
import { roll, reduced } from "./motion.mjs";
import { short, duration } from "./format.mjs";
import { decodeVault } from "../lib/solana.mjs";

const VENUES = ["plain", "bulkhead"];
const HOLD_MS = 700;
const $ = (id) => document.getElementById(id);
const h = (tag, attrs = {}, ...kids) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === null || v === undefined || v === false) continue;
    if (k === "class") e.className = v;
    else if (k === "text") e.textContent = v;
    else if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
    else e.setAttribute(k, v);
  }
  for (const c of kids.flat()) if (c !== null && c !== undefined && c !== false) e.append(c instanceof Node ? c : String(c));
  return e;
};

const RESTING = {
  plain: { head: "One account.", body: "Whoever holds the admin key can lift the withdrawal limit and take everything in it." },
  bulkhead: { head: "Fifty compartments.", body: "At most 2% of what isn't yours leaves in an hour, whatever key asks. Your own deposit is never held." },
};

export function instrument() {
  const ships = { plain: drawShip($("plain"), 1), bulkhead: drawShip($("bulk"), COMPARTMENTS) };
  const berth = { plain: document.querySelector(".berth--plain"), bulkhead: document.querySelector(".berth--bulkhead") };
  const keysBox = $("keys");
  const hold = $("hold");
  const state = { running: false, key: null, runs: {}, frozenLive: null, capacity: null, shortBps: null, told: false };

  // --- resting ------------------------------------------------------------------------------
  const resting = (v) => {
    const r = RESTING[v];
    const extra = v === "bulkhead" ? lastRobbed() : null;
    $(`v-${v}`).replaceChildren(h("b", { text: r.head }), h("p", {}, r.body, extra ? ` ${extra}` : ""));
  };
  function lastRobbed() {
    const t = (live.history ?? []).find((x) => x.venue === "bulkhead" && x.totals);
    if (!t) return null;
    const ago = Math.max(1, Math.round((Date.now() - Date.parse(t.endedAt ?? t.startedAt)) / 60_000));
    const when = ago < 90 ? `${ago} minute${ago === 1 ? "" : "s"} ago` : ago < 60 * 36 ? `${Math.round(ago / 60)} hours ago` : `${Math.round(ago / 1440)} days ago`;
    const got = BigInt(t.totals.stolen ?? 0);
    return `Last robbed ${when}; the thief got ${got === 0n ? "nothing" : `${whole(got)} USDC`}.`;
  }
  for (const v of VENUES) resting(v);

  // --- the waterline: each berth keeps the line its ship had afloat ----------------------------
  const placeSea = () => {
    for (const v of VENUES) {
      const ship = berth[v].querySelector(".ship");
      berth[v].style.setProperty("--waterline", `${waterline(ship.offsetTop, ship.offsetHeight)}px`);
    }
  };
  placeSea();
  addEventListener("resize", placeSea);
  document.fonts?.ready.then(placeSea);

  // --- the keys -------------------------------------------------------------------------------
  const buttons = KEYS.map((k, i) => {
    const b = keyButton(k);
    b.style.setProperty("--d", `${260 + i * 90}ms`);
    keysBox.append(b);
    return b;
  });
  requestAnimationFrame(() => requestAnimationFrame(() => keysBox.classList.add("is-in")));
  const say = (...parts) => hold.replaceChildren(...parts);
  const sayIdle = () => say(h("b", { text: "Hold a key to turn it." }), live.mode === "recording" ? " This plays a recording of a real run." : " Real transactions, test money.");
  sayIdle();

  for (const b of buttons) {
    let timer = null;
    let downAt = 0;
    const start = () => {
      if (state.running || timer || b.disabled) return;
      if (reduced()) {
        fire(b);
        return;
      }
      downAt = performance.now();
      b.classList.add("is-turning");
      timer = setTimeout(() => {
        timer = null;
        b.classList.remove("is-turning");
        fire(b);
      }, HOLD_MS);
    };
    const stop = () => {
      if (!timer) return;
      clearTimeout(timer);
      timer = null;
      b.classList.remove("is-turning"); // springs back on --ease-settle
      if (performance.now() - downAt < 250) {
        // a tap: answer it, never nothing
        b.classList.remove("is-nudged");
        void b.offsetWidth;
        b.classList.add("is-nudged");
        say(h("b", { text: "Hold it." }), " The key turns while you hold it, for under a second.");
      }
    };
    b.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      b.setPointerCapture?.(e.pointerId);
      start();
    });
    b.addEventListener("pointerup", stop);
    b.addEventListener("pointercancel", stop);
    b.addEventListener("keydown", (e) => {
      if ((e.key === " " || e.key === "Enter") && !e.repeat) {
        e.preventDefault();
        start();
      }
    });
    b.addEventListener("keyup", (e) => {
      if (e.key === " " || e.key === "Enter") stop();
    });
    b.addEventListener("click", (e) => {
      if (reduced() && e.detail === 0) fire(b); // Enter with reduced motion
    });
  }

  // --- a theft ---------------------------------------------------------------------------------
  async function fire(b) {
    if (state.running) return;
    const key = b.dataset.key;
    Object.assign(state, { running: true, key, runs: {}, frozenLive: null, told: false });
    b.classList.add("is-turned");
    keysBox.classList.add("is-running");
    for (const x of buttons) x.setAttribute("aria-disabled", "true");
    say(h("b", { text: `The ${key} key is turned.` }), live.mode === "recording" ? " Playing the recorded run on both ships." : " Watching both ships.");
    document.querySelector(".hero").classList.add("is-running");
    for (const v of VENUES) {
      state.runs[v] = { st: initial(v), events: [], log: false };
      berth[v].classList.remove("is-sunk");
      $(`v-${v}`).replaceChildren(h("b", { text: v === "plain" ? "Waiting for the first transaction." : "Waiting for the first transaction." }), h("p", { text: v === "plain" ? "The thief's first steps: a fresh account, then the key." : "Same key, same steps, on Bulkhead." }));
      draw(v);
    }
    const watch = live.mode === "live" ? setInterval(watchFreeze, 1000) : null;
    try {
      if (live.mode === "live") {
        await Promise.all(VENUES.map((v) => api.rob({ venue: v, key }, (e) => take(v, e)).catch((err) => take(v, { event: "error", data: { error: `${err.message}${err.retryAfterS ? ` Try again in ${duration(err.retryAfterS)}.` : ""}` } }))));
      } else await playRecording(key);
    } finally {
      clearInterval(watch);
      state.running = false;
      b.classList.remove("is-turned");
      keysBox.classList.remove("is-running");
      document.querySelector(".hero").classList.remove("is-running");
      for (const x of buttons) x.removeAttribute("aria-disabled");
      if (!state.told) tell();
      // the demo's janitor has put both exchanges back: the ships rest dry again
      for (const v of VENUES) if (state.runs[v]?.st.janitor.length) {
        berth[v].classList.remove("is-sunk");
        ships[v].set(Array.from({ length: v === "plain" ? 1 : COMPARTMENTS }, () => ({ wet: 0, queued: false })));
        ships[v].mark(null);
        state.drawnDoors = null;
      }
      if (VENUES.some((v) => state.runs[v]?.st.janitor.length)) say(h("b", { text: "Both thefts are counted above." }), " The demo has put both exchanges back for the next visitor. Hold a key to run another.");
      refreshHistory().then(refreshState);
    }
  }

  function take(v, e) {
    const run = state.runs[v];
    run.events.push(e);
    run.st = reduce(run.st, e);
    if (e.event === "theft" && e.data.joined) say(h("b", { text: "A theft was already running." }), ` ${e.data.label}.`);
    draw(v);
    if (!state.told && VENUES.every((x) => state.runs[x]?.st.done || state.runs[x]?.st.error)) tell();
  }

  async function watchFreeze() {
    if (state.frozenLive) return;
    try {
      const st = await api.state();
      if (st.venues.bulkhead.frozen) {
        state.frozenLive = { at: Date.now() };
        draw("bulkhead");
      }
    } catch {
      // the stream says the rest
    }
  }

  /** The recorded run of this key on both exchanges, on its own clock. */
  async function playRecording(key) {
    const trace = await loadTrace();
    const queue = [];
    for (const v of VENUES) {
      const rec = trace && recordedRun(trace, { venue: v, key, variant: key === "oracle" ? "left" : null });
      if (!rec) {
        take(v, { event: "error", data: { error: "The recording has no run of this key here." } });
        continue;
      }
      state.runs[v].recorded = rec.extra;
      const first = rec.events.find((e) => e.event === "step")?.data.at ?? 0;
      let last = 0;
      for (const e of rec.events) {
        const at = e.event === "step" ? e.data.at - first : e.event === "theft" ? -1 : e.event === "done" ? last + 600 : e.event === "janitor" || e.event === "end" ? last + 2400 : last;
        if (e.event === "step") last = at;
        queue.push({ v, at, e });
      }
    }
    queue.sort((a, b) => a.at - b.at);
    const t0 = performance.now();
    for (const q of queue) {
      const wait = q.at - (performance.now() - t0);
      if (wait > 0 && !reduced()) await new Promise((r) => setTimeout(r, wait));
      take(q.v, q.e);
    }
  }

  // --- drawing a run -----------------------------------------------------------------------------
  function draw(v) {
    const st = state.runs[v]?.st;
    if (!st) return;
    const before = beforeOf(st);
    const lost = lostOf(st);
    if (v === "plain") {
      const level = before ? shareOf(lost, before) : 0;
      ships.plain.set([{ wet: level, queued: false }]);
      berth.plain.classList.toggle("is-sunk", level >= SINK);
      if (st.tally.now !== null) note("plain", `${whole(st.tally.now)} USDC, one hold`, `${st.tally.now} base units`);
    } else {
      const d = st.done;
      const pending = d ? (d.queued > (d.cancelled ?? 0n) ? d.queued - d.cancelled : 0n) : st.tally.queued;
      const cs = cells(lost, pending, before ?? 0n);
      ships.bulkhead.set(cs);
      const frozen = !!(d?.frozenSeenAt ?? state.frozenLive);
      const wetOrQueued = cs.some((c) => c.wet > 0 || c.queued);
      if (wetOrQueued || frozen) {
        const [a, b] = wetSpan(cs, BREACH);
        const words = doorWords(d) ?? (frozen ? "doors shut" : `the ${state.key} key's breach`);
        if (state.drawnDoors !== `${a}-${b}-${frozen}-${words}`) {
          state.drawnDoors = `${a}-${b}-${frozen}-${words}`;
          ships.bulkhead.mark(a, b, words, frozen);
        }
      } else ships.bulkhead.mark(null);
    }
    if (st.error) $(`v-${v}`).replaceChildren(h("b", { text: "This theft did not run." }), h("p", { text: st.error }));
    else if (!state.told && !st.done) {
      // while it runs, the caption narrates what the stream says, step by step
      const landed = st.steps.filter((x) => x.signature).length;
      const last = st.steps.at(-1);
      if (last) $(`v-${v}`).replaceChildren(h("b", { text: `${landed} transaction${landed === 1 ? "" : "s"} landed.` }), h("p", { text: last.label }));
    }
  }

  function note(v, text, title) {
    const span = berth[v].querySelector(".berth__label span");
    span.textContent = text;
    if (title) span.title = title;
  }

  // --- the verdicts ----------------------------------------------------------------------------
  function tell() {
    state.told = true;
    // the plain venue's refill: from its live state, or from the recording's own world
    const perS = run0PerS();
    for (const v of VENUES) {
      const run = state.runs[v];
      if (!run?.st.done) continue;
      const vd = verdict({ venue: v, key: state.key, st: run.st, budgetPerS: perS });
      if (!vd) continue;
      const fig = h("span", { class: "fig", title: `${vd.exact}` });
      const head = vd.amount === 0n ? h("b", {}, vd.head, vd.em ? [" ", h("em", { text: vd.em })] : null) : h("b", {}, "Lost ", fig, " USDC.", vd.em ? [" ", h("em", { text: vd.em })] : null);
      const txs = run.st.steps.filter((s) => s.signature).length;
      const list = h("ol", { class: "txlog", hidden: true });
      const more = h("button", { type: "button", class: "more-link", "aria-expanded": "false", text: `See the ${txs} transaction${txs === 1 ? "" : "s"}` });
      more.addEventListener("click", () => {
        const open = list.hidden;
        list.hidden = !open;
        more.setAttribute("aria-expanded", String(open));
        more.textContent = open ? "Hide the transactions" : `See the ${txs} transaction${txs === 1 ? "" : "s"}`;
        if (open && !list.childElementCount) fillLog(list, run.st);
      });
      const parts = [head, h("p", { text: vd.body }), more, list];
      if (v === "bulkhead" && (run.st.done.frozenSeenAt || live.state?.venues?.bulkhead?.frozen)) {
        const api = new URLSearchParams(location.search).get("api");
        parts.push(h("p", { class: "onward" }, h("a", { href: `trade.html?venue=bulkhead${api ? `&api=${encodeURIComponent(api)}` : ""}`, text: "Now take your own deposit out of the frozen exchange" })));
      }
      $(`v-${v}`).replaceChildren(...parts);
      if (vd.amount > 0n) {
        roll(fig, 0n, (x) => whole(x));
        roll(fig, vd.amount, (x) => whole(x), { unit: 1_000_000n });
      }
    }
    say(h("b", { text: "Both thefts are counted." }), " The verdicts are under the ships.");
  }

  function run0PerS() {
    if (live.mode === "recording") {
      const r = live.trace?.world?.plain?.budgetPerS;
      return r ? BigInt(r) : null;
    }
    const b = live.state?.venues?.plain?.budget;
    return b && !b.none ? BigInt(b.perS) : null;
  }

  function fillLog(list, st) {
    const t0 = st.steps.find((s) => s.at)?.at ?? 0;
    for (const s of st.steps) {
      const href = s.signature ? explorer(live.world?.cluster, "tx", s.signature) : null;
      const sig = s.signature ? (href ? h("a", { href, rel: "noopener", text: short(s.signature) }) : h("span", { title: s.signature, text: short(s.signature) })) : "";
      list.append(h("li", { class: s.error ? "refused" : null }, h("time", { text: s.at ? `+${((s.at - t0) / 1000).toFixed(1)} s` : "" }), h("span", { text: s.label }), h("span", { class: "sig" }, sig)));
    }
  }

  // --- live labels -------------------------------------------------------------------------------
  async function capacity() {
    if (state.capacity !== null || live.mode !== "live") return;
    try {
      const w = live.world;
      const vault = decodeVault((await rpc.account(w.venues.bulkhead.vault, "confirmed", { owner: w.vaultProgram })).bytes);
      state.capacity = burstCapacity(vault, live.state.venues.bulkhead.vaultBalance, live.state.clockS);
      state.shortBps = vault.limits.shortBps;
    } catch {
      // the note says what a thief could take, without the share
    }
  }

  return {
    async update(l, what) {
      if (what === "init") {
        const n = $("live-note");
        n.className = `live${l.mode === "recording" ? " is-recording" : l.mode === "down" ? " is-down" : ""}`;
        n.lastChild.textContent = l.mode === "recording" ? "A recording of a real run" : l.mode === "down" ? "The service is not answering" : l.world?.cluster === "devnet" ? "Solana devnet, live" : "A local validator, live";
        if (l.mode === "down") {
          for (const b of buttons) b.disabled = true;
          say(h("b", { text: "The service is not answering," }), " and no recording could be loaded. The ships below are drawn without figures.");
        } else sayIdle();
      }
      if (state.running) return;
      const quiet = !Object.keys(state.runs).length; // a theft's verdicts stay until the next one
      if (quiet && (what === "history" || what === "init")) resting("bulkhead");
      if (l.state && (what === "state" || what === "init" || what === "history")) {
        const p = l.state.venues.plain;
        const b = l.state.venues.bulkhead;
        note("plain", `${whole(p.custody)} USDC, one hold`, `${p.custody} base units in its token account`);
        await capacity();
        // a recording's state is not "right now"
        if (l.mode === "recording") note("bulkhead", `${whole(b.unbackedAvailableNow)} USDC could leave at once`, `${b.unbackedAvailableNow} base units, in the recorded run`);
        else note("bulkhead", bulkheadNote(b.unbackedAvailableNow, state.capacity, state.shortBps), `${b.unbackedAvailableNow} base units could leave unbacked at once, of ${b.vaultBalance} in the vault`);
      }
    },
  };
}
