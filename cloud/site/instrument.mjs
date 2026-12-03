// The first screen: three keys, two ships on one sea. Holding a key for
// 700 ms runs the same theft on both exchanges at once: two /api/rob streams,
// or, when the service does not answer, the recorded end-to-end run on the
// same clock. The water, the doors and the verdicts come from the stream.

import { drawShip, KEYS, keyButton } from "./ship.mjs";
import { initial, reduce, recordedRun } from "./timeline.mjs";
import { cells, lostOf, beforeOf, shareOf, SINK, COMPARTMENTS, doorCells, pct1, verdict, doorWords, whole, waterline, bulkheadNote, plainNote, allowanceShort, allowanceState, allowanceReason, caption, burstCapacity } from "./story.mjs";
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
  plain: { head: "One account.", body: () => "It has a withdrawal limit, and its admin key can lift it." },
  bulkhead: { head: "Fifty compartments.", body: (r) => `A key can take ${r.short} of what isn't yours at once; the limits refill at ${r.short} an hour and ${r.long} a day, whatever key asks. Your own deposit is never held.` },
};

export function instrument() {
  const ships = { plain: drawShip($("plain"), false), bulkhead: drawShip($("bulk"), true) };
  const berth = { plain: document.querySelector(".berth--plain"), bulkhead: document.querySelector(".berth--bulkhead") };
  const keysBox = $("keys");
  const hold = $("hold");
  const state = { running: false, key: null, runs: {}, frozenLive: null, capacity: null, shortBps: null, told: false };

  // --- resting ------------------------------------------------------------------------------
  const rates = () => ({ short: state.shortBps ? `${state.shortBps / 100}%` : "2%", long: state.longBps ? `${state.longBps / 100}%` : "5%" });
  const resting = (v) => {
    const r = RESTING[v];
    const extra = v === "bulkhead" ? allowanceWhy() ?? lastRobbed() : null;
    fade($(`v-${v}`), [h("b", { text: r.head }), h("p", {}, r.body(rates()), extra ? ` ${extra}` : "")]);
  };
  /** Minutes since the last robbery of the Bulkhead venue on record, or null. */
  function sinceLast() {
    const t = (live.history ?? []).find((x) => x.venue === "bulkhead" && x.totals);
    return t ? Math.max(1, Math.round((Date.now() - Date.parse(t.endedAt ?? t.startedAt)) / 60_000)) : null;
  }
  /** Why a key can take less than the full burst right now, from the bucket that binds. */
  function allowanceWhy() {
    const b = live.state?.venues?.bulkhead;
    if (live.mode !== "live" || !b || !state.allowanceNow || !allowanceShort(b.unbackedAvailableNow, state.capacity)) return null;
    return allowanceReason(state.allowanceNow, sinceLast(), { shortPct: rates().short, longPct: rates().long });
  }
  /** The vault's two buckets now (read through the proxy). */
  async function readAllowance() {
    try {
      const w = live.world;
      const vault = decodeVault((await rpc.account(w.venues.bulkhead.vault, "confirmed", { owner: w.vaultProgram })).bytes);
      state.allowanceNow = allowanceState(vault, live.state.venues.bulkhead.vaultBalance, live.state.clockS);
    } catch {
      // the reason is left unsaid rather than guessed
    }
    return state.allowanceNow;
  }
  function lastRobbed() {
    const t = (live.history ?? []).find((x) => x.venue === "bulkhead" && x.totals);
    if (!t) return null;
    const ago = Math.max(1, Math.round((Date.now() - Date.parse(t.endedAt ?? t.startedAt)) / 60_000));
    const when = ago < 90 ? `${ago} minute${ago === 1 ? "" : "s"} ago` : ago < 60 * 36 ? `${Math.round(ago / 60)} hours ago` : `${Math.round(ago / 1440)} days ago`;
    const got = BigInt(t.totals.stolen ?? 0);
    return `Last robbed ${when}; the thief got ${got === 0n ? "nothing" : `${whole(got)} USDC`}.`;
  }
  /** Replaces a verdict block's content with a 240 ms fade, never a jump. */
  function fade(el, kids) {
    if (reduced() || !el.childElementCount) {
      el.replaceChildren(...kids);
      return;
    }
    el.classList.add("is-swapping");
    setTimeout(() => {
      el.replaceChildren(...kids);
      el.classList.remove("is-swapping");
    }, 120);
  }
  for (const v of VENUES) resting(v);

  // --- sinking: list bow-down, then go under the sea's hard line; refloat in 900 ms --------------
  function sink(v, on) {
    const b = berth[v];
    const svg = b.querySelector(".ship svg");
    if (on === b.classList.contains("is-sunk")) return;
    if (on) {
      svg.style.transition = "none";
      svg.style.transform = "";
      b.classList.add("is-sunk");
      return;
    }
    // hold the sunk pose inline, drop the animation, then let it rise
    svg.style.transition = "none";
    svg.style.transform = getComputedStyle(svg).transform;
    b.classList.remove("is-sunk");
    requestAnimationFrame(() => requestAnimationFrame(() => {
      svg.style.transition = "";
      svg.style.transform = "none";
      setTimeout(() => (svg.style.transform = ""), 950);
    }));
  }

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
  if (!reduced()) setTimeout(() => {
    if (state.running) return;
    buttons[0].classList.add("is-nudged");
    setTimeout(() => buttons[0].classList.remove("is-nudged"), 700);
  }, 2400);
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
  async function fire(b, { recorded = false } = {}) {
    if (state.running) return;
    const key = b.dataset.key;
    const onChain = live.mode === "live" && !recorded;
    const b0 = live.state?.venues?.bulkhead;
    const a0 = state.allowanceNow;
    const notFull = onChain && !!b0 && allowanceShort(b0.unbackedAvailableNow, state.capacity);
    const allowance = notFull && a0 && (a0.binding === "day" || sinceLast() !== null) ? { minutes: sinceLast(), binding: a0.binding } : null;
    Object.assign(state, { running: true, key, runs: {}, frozenLive: null, told: false, allowance, notFull, onChain, lastCaption: {}, dipped: false });
    // on a phone, bring the second ship into view if it is not
    const r = berth.bulkhead.querySelector(".ship").getBoundingClientRect();
    if (r.bottom > innerHeight) berth.bulkhead.querySelector(".ship").scrollIntoView({ block: "end", behavior: reduced() ? "auto" : "smooth" });
    b.classList.add("is-turned");
    keysBox.classList.add("is-running");
    for (const x of buttons) x.setAttribute("aria-disabled", "true");
    await labelRecording(!onChain); // the mark says "recording" until a live theft replaces its verdicts
    say(h("b", { text: `The ${key} key is turned.` }), onChain ? " Watching both ships." : ` Playing the recorded run${state.recordedOn ? ` of ${state.recordedOn}` : ""} on both ships.`);
    document.querySelector(".hero").classList.add("is-running");
    for (const v of VENUES) {
      state.runs[v] = { st: initial(v), events: [], log: false };
      sink(v, false);
      fade($(`v-${v}`), [h("b", { text: "The key is turning." }), h("p", { text: v === "plain" ? "The thief's first transaction is on its way." : "The same key, the same steps, on Bulkhead." })]);
      draw(v);
    }
    const watch = onChain ? setInterval(watchFreeze, 1000) : null;
    try {
      if (onChain) {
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
        sink(v, false);
        ships[v].set(Array.from({ length: v === "plain" ? 1 : COMPARTMENTS }, () => ({ wet: 0, queued: false })));
        ships[v].doors(null);
        ships.plain.spent(false);
        state.drawnDoors = null;
      }
      if (VENUES.some((v) => state.runs[v]?.st.janitor.length)) say(h("b", { text: "Both thefts are counted above." }), onChain ? " The demo has put both exchanges back for the next visitor. Hold a key to run another." : live.mode === "live" ? " That was a recording. Hold a key to run it live." : " That was a recording.");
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
      ships.plain.set([{ wet: level, queued: false }], { percent: before ? pct1(lost, before) : null });
      sink("plain", level >= SINK);
      // while its own limit is spent, an ember bar sits on its deck
      const last = [...st.steps].reverse().find((x) => x.kind === "payout");
      ships.plain.spent(last?.error?.name === "BudgetExhausted" && !st.janitor.some((j) => j.step === "setBudget"));
      if (st.tally.now !== null) note("plain", `${whole(st.tally.now)} USDC`, `${st.tally.now} base units`);
    } else {
      const d = st.done;
      const pending = d ? (d.queued > (d.cancelled ?? 0n) ? d.queued - d.cancelled : 0n) : st.tally.queued;
      const cs = cells(lost, pending, before ?? 0n);
      ships.bulkhead.set(cs);
      const frozenNow = !!(d?.frozenSeenAt ?? state.frozenLive);
      if (frozenNow && !state.dipped) {
        // the doors drop: the hull dips 3 px and settles
        state.dipped = true;
        const svg = berth.bulkhead.querySelector(".ship svg");
        svg.classList.remove("is-dipping");
        void svg.getBoundingClientRect();
        svg.classList.add("is-dipping");
        navigator.vibrate?.(20);
      }
      if (st.tally.now !== null) note("bulkhead", `${whole(st.tally.now)} USDC`, `${st.tally.now} base units`);
      const frozen = frozenNow;
      drawYou();
      const wetOrQueued = cs.some((c) => c.wet > 0 || c.queued);
      if (wetOrQueued || frozen) {
        const ids = doorCells(cs);
        // on a narrow screen the marker says it short, on one line; the log says it in full
        const narrow = matchMedia("(max-width: 860px)").matches;
        const words = doorWords(d, { short: narrow }) ?? (frozen ? "doors shut" : narrow ? "the breach" : `the ${state.key} key's breach`);
        const sig = `${ids.join(",")}-${frozen}-${words}`;
        if (state.drawnDoors !== sig) {
          state.drawnDoors = sig;
          ships.bulkhead.doors(ids, words, frozen);
        }
      } else ships.bulkhead.doors(null);
    }
    if (st.error) $(`v-${v}`).replaceChildren(h("b", { text: "This theft did not run." }), h("p", { text: st.error }));
    else if (!state.told && !st.done) {
      // while it runs, the caption says what the step in hand did
      const c = caption(v, st.steps.at(-1), lost);
      if (c) {
        const box = $(`v-${v}`);
        if (c.figure !== undefined) {
          let fig = box.querySelector(".fig");
          if (!fig || state.lastCaption[v] !== "taking") {
            fig = h("span", { class: "fig" });
            box.replaceChildren(h("b", {}, `${c.head} `, fig, c.tail), h("p", { text: c.body }));
            roll(fig, 0n, (x) => whole(x));
            state.lastCaption[v] = "taking";
          }
          roll(fig, c.figure, (x) => whole(x));
          box.querySelector("p").textContent = c.body;
        } else if (state.lastCaption[v] !== c.head) {
          state.lastCaption[v] = c.head;
          fade(box, [h("b", { text: c.head }), h("p", { text: c.body })]);
        }
      }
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
    const p = state.runs.plain?.st;
    const nextDoor = p?.done ? { lost: lostOf(p), emptied: p.done.vaultAfter === 0n } : null;
    for (const v of VENUES) {
      const run = state.runs[v];
      if (!run?.st.done) continue;
      const vd = verdict({ venue: v, key: state.key, st: run.st, budgetPerS: perS, allowance: v === "bulkhead" ? state.allowance : null, nextDoor: v === "bulkhead" ? nextDoor : null });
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
        if (open && !list.childElementCount) {
          // what the body had no room for, and the freeze in full, head the log
          const door = v === "bulkhead" ? doorWords(run.st.done) : null;
          const summary = [...(door ? [`${door[0].toUpperCase()}${door.slice(1)}.`] : []), ...vd.more];
          if (summary.length) list.append(h("li", { class: "txlog__summary" }, h("span", { text: summary.join(" ") })));
          fillLog(list, run.st);
        }
      });
      const parts = [head, h("p", { text: vd.body }), more, list];
      if (v === "bulkhead" && state.notFull) {
        // a vault robbed a little earlier shows less than a full one would: the recording shows a full one
        const q = new URLSearchParams(location.search);
        q.set("rob", state.key);
        const a = h("a", { href: `?${q}#instrument`, text: "Watch the robbery of a full vault" });
        a.addEventListener("click", (e) => {
          e.preventDefault();
          const k = buttons.find((x) => x.dataset.key === state.key);
          if (k && !state.running) fire(k, { recorded: true });
        });
        parts.push(h("p", { class: "onward onward--quiet" }, a));
      }
      if (v === "bulkhead" && state.onChain && (run.st.done.frozenSeenAt || live.state?.venues?.bulkhead?.frozen)) {
        const api = new URLSearchParams(location.search).get("api");
        parts.push(h("p", { class: "onward" }, h("a", { href: `trade.html?venue=bulkhead${api ? `&api=${encodeURIComponent(api)}` : ""}`, text: "Now take your own deposit out of the frozen exchange" })));
      }
      fade($(`v-${v}`), parts);
      if (vd.amount > 0n) {
        roll(fig, 0n, (x) => whole(x));
        setTimeout(() => roll(fig, vd.amount, (x) => whole(x), { unit: 1_000_000n }), reduced() ? 0 : 130);
      }
    }
    say(h("b", { text: "Both thefts are counted." }), " The verdicts are under the ships.");
  }

  function run0PerS() {
    if (!state.onChain) {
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
      const c = caption(st.venue, s, 0n);
      const said = c.figure !== undefined ? `Asked for ${whole(s.amount ?? 0n)} USDC; paid at once.` : `${c.head}${c.body ? ` ${c.body}` : ""}`;
      // the service's own words, with exact amounts and times, are the row's title
      list.append(h("li", { class: s.error ? "refused" : null, title: s.label }, h("time", { text: s.at ? `+${((s.at - t0) / 1000).toFixed(1)} s` : "" }), h("span", { text: said }), h("span", { class: "sig" }, sig)));
    }
  }

  /** While a recording plays over a live page, the live mark says so, with the run's date. */
  async function labelRecording(on) {
    const n = $("live-note");
    if (on) {
      const t = await loadTrace();
      const at = t?.startedAt ? new Date(t.startedAt) : null;
      state.recordedOn = at && !Number.isNaN(at.getTime()) ? at.toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" }) : null;
      state.liveLabel = state.liveLabel ?? { cls: n.className, text: n.lastChild.textContent };
      n.className = "live is-recording";
      n.lastChild.textContent = `A recording of a real run${state.recordedOn ? `, ${state.recordedOn}` : ""}`;
    } else if (state.liveLabel) {
      n.className = state.liveLabel.cls;
      n.lastChild.textContent = state.liveLabel.text;
      state.liveLabel = null;
    }
  }

  // ?rob=admin|oracle|resolver plays that key's recorded run once the page is up
  const robParam = new URLSearchParams(location.search).get("rob");
  let robbedOnLoad = false;

  // --- the visitor's own deposit: a brass "you" on the frozen ship's deck ------------------------
  addEventListener("visitor-deposit", (e) => {
    state.visitor = e.detail;
    drawYou();
  });
  function drawYou() {
    const v = state.visitor;
    const frozen = !!live.state?.venues?.bulkhead?.frozen || !!state.frozenLive;
    const show = live.mode === "live" && v && v.backed > 0n && frozen && (!state.running || state.onChain);
    const api = new URLSearchParams(location.search).get("api");
    const href = `trade.html?venue=bulkhead${api ? `&api=${encodeURIComponent(api)}` : ""}#withdraw`;
    ships.bulkhead.you(show ? href : null, show ? `Your deposit here, ${whole(v.backed)} USDC, leaves at once while the exchange is frozen. Press to withdraw it.` : "");
  }

  // --- live labels -------------------------------------------------------------------------------
  async function capacity() {
    if (state.capacity !== null || live.mode !== "live") return;
    try {
      const w = live.world;
      const vault = decodeVault((await rpc.account(w.venues.bulkhead.vault, "confirmed", { owner: w.vaultProgram })).bytes);
      state.capacity = burstCapacity(vault, live.state.venues.bulkhead.vaultBalance, live.state.clockS);
      state.shortBps = vault.limits.shortBps;
      state.longBps = vault.limits.longBps;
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
        const k = buttons.find((x) => x.dataset.key === robParam);
        if (k && !robbedOnLoad && l.mode !== "down") {
          robbedOnLoad = true;
          setTimeout(() => fire(k, { recorded: true }), reduced() ? 0 : 900);
        }
      }
      if (state.running) return;
      const quiet = !Object.keys(state.runs).length; // a theft's verdicts stay until the next one
      if (quiet && (what === "history" || what === "init")) resting("bulkhead");
      if (what === "state") drawYou();
      if (l.state && (what === "state" || what === "init" || what === "history")) {
        const p = l.state.venues.plain;
        const b = l.state.venues.bulkhead;
        note("plain", plainNote(p.custody), `${p.custody} base units in its token account; its admin key can lift its limit and take all of it`);
        await capacity();
        if (l.mode === "live" && what !== "history") await readAllowance();
        // a recording's state is not "right now"
        note("bulkhead", bulkheadNote(b.vaultBalance, b.unbackedAvailableNow, l.mode === "recording"), `${b.vaultBalance} base units in the vault; ${b.unbackedAvailableNow} could leave unbacked at once`);
        if (quiet && what === "state" && allowanceWhy()) resting("bulkhead");
      }
    },
  };
}
