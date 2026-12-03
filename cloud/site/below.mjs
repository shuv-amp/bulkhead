// The three sections under the first screen, each fed with true numbers:
// the slip (the visitor's own split when this tab has a key with a deposit,
// else an example, labelled), 380 days of real flows (data/flows.json, the
// replay's own output), and the three numbers (read from the vault).

import { live, rpc } from "./live.mjs";
import { whole, dots, limitShares } from "./story.mjs";
import { venueClient, tokenAccountOf, readBook, randomNonce, simulate } from "./chain.mjs";
import { loadThrowaway } from "./keys.mjs";
import { traderMargin, openMarketIds } from "../lib/quay.mjs";
import { decodeVault, decodeProtocol } from "../lib/solana.mjs";
import { VaultClient } from "../lib/bulkhead.mjs";
import { utc } from "./format.mjs";

const $ = (id) => document.getElementById(id);
const h = (tag, attrs = {}, ...kids) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === null || v === undefined || v === false) continue;
    if (k === "class") e.className = v;
    else if (k === "text") e.textContent = v;
    else e.setAttribute(k, v);
  }
  for (const c of kids.flat()) if (c !== null && c !== undefined && c !== false) e.append(c instanceof Node ? c : String(c));
  return e;
};
const REPO = "https://github.com/shuv-amp/bulkhead/blob/main/";
const NUM = ["no", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine", "Ten"];
const MONTH = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const day = (iso) => `${Number(iso.slice(8, 10))} ${MONTH[Number(iso.slice(5, 7)) - 1]} ${iso.slice(0, 4)}`;

// --- the slip ---------------------------------------------------------------------------------

const lane = (kind, disc, title, sub, value, exact) => h("div", { class: `lane lane--${kind}` }, h("div", { class: "disc", text: disc }), h("div", {}, h("b", { text: title }), h("span", { text: sub })), h("output", { text: value, title: exact }));

function queuedWords(frozen, frozenUntil, etaS) {
  // during a freeze an unbacked request queues until at least 6 h on and past
  // the freeze's end; anyone can settle it once due; a guardian can cancel it
  if (etaS) return `Waits in the public queue until ${utc(etaS, { seconds: false })}; a guardian can cancel it`;
  return frozen ? `Waits in the public queue at least 6 hours and past the freeze${frozenUntil ? ` (${utc(frozenUntil, { seconds: false })})` : ""}; a guardian can cancel it` : "Paid now, within the vault's limit";
}

async function slip() {
  const b = live.state?.venues?.bulkhead;
  const frozen = !!b?.frozen;
  const state = $("slip-state");
  state.className = `slip__state${frozen ? " is-frozen" : ""}`;
  state.lastChild.textContent = !b ? "The exchange's state is not available" : frozen ? `The exchange is frozen until ${utc(b.frozenUntil, { seconds: false })}.` : "The exchange is open.";
  // the visitor's own split, when this tab has a key with a deposit
  if (live.mode === "live") {
    try {
      const signer = await loadThrowaway(sessionStorage);
      if (signer) {
        const client = await venueClient(live.world, "bulkhead");
        const book = await readBook(rpc, client, live.world.venues.bulkhead, signer.address);
        const free = book.trader ? traderMargin(book.trader, book.markets).free : 0n;
        if (free > 0n) {
          const tokens = await tokenAccountOf(live.world, signer.address);
          const ix = await client.withdraw({ owner: signer.address, amount: free, nonce: randomNonce(), recipient: tokens, positions: openMarketIds(book.trader) });
          const sim = await simulate(rpc, signer.publicKey, [ix], live.world.venues.bulkhead.program);
          if (sim.outcome) {
            const o = sim.outcome;
            dispatchEvent(new CustomEvent("visitor-deposit", { detail: { backed: o.backed, address: signer.address } }));
            $("slip-ask").textContent = `You ask for ${whole(free)} USDC.`;
            $("slip-ask").title = `${free} base units`;
            $("slip-lanes").replaceChildren(
              lane("yours", "you", "Your deposit", "Paid now, in this transaction", whole(o.backed), `${o.backed}`),
              ...(o.instant > 0n ? [lane("rest", "2%", "Your profit", "Paid now, within the vault's limit", whole(o.instant), `${o.instant}`)] : []),
              ...(o.queued > 0n ? [lane("wait", "6h", "Your profit", queuedWords(frozen, b?.frozenUntil, o.etaS), whole(o.queued), `${o.queued}`)] : []),
            );
            $("slip-note").textContent = "Your own account, asked of the program just now: nothing has been sent.";
            return;
          }
        }
      }
    } catch {
      // the example below
    }
  }
  $("slip-ask").textContent = "You ask for 1,240 USDC.";
  $("slip-lanes").replaceChildren(
    lane("yours", "you", "Your deposit", "Paid now, in this transaction", "1,000", "an example"),
    frozen ? lane("wait", "6h", "Your profit", queuedWords(true, b?.frozenUntil), "240", "an example") : lane("rest", "2%", "Your profit", queuedWords(false), "240", "an example"),
  );
  $("slip-note").textContent = "An example. Make a key and deposit on the trade page, and this slip shows your own account.";
}

// --- 380 days ---------------------------------------------------------------------------------

async function flows() {
  let f;
  try {
    f = await (await fetch(new URL("./data/flows.json", import.meta.url))).json();
  } catch {
    $("flows-lede").textContent = "The replay's data did not load. It is data/flows.json beside this page.";
    return;
  }
  const ds = dots(f);
  const s = f.bounds.strict;
  const l = f.bounds.loose;
  const pct = (a, b) => Number((BigInt(a) * 10000n) / BigInt(b)) / 100;
  $("flows-days").textContent = String(ds.length);
  $("flows-waited").textContent = `${NUM[s.queued] ?? s.queued} payout${s.queued === 1 ? "" : "s"}\u00a0waited.`;
  const g = (n) => n.toLocaleString("en-US");
  $("flows-lede").replaceChildren(
    "We replayed every USDC movement of the mainnet account behind Ember, which Phoenix's documentation calls its proxy between USDC and Phoenix collateral, through Bulkhead's default limits. Of ",
    g(s.n_out),
    ` outflows, ${s.queued === 2 ? "two" : g(s.queued)} would have waited six hours and ${s.refused === 0 ? "none" : g(s.refused)} would have been refused.`,
  );
  const lo = Math.min(pct(s.v_backed, s.v_out), pct(l.v_backed, l.v_out));
  $("flows-lede2").textContent = lo > 80 ? "More than four fifths of what left was people taking back their own deposits, which is never limited." : `${Math.floor(lo)}% or more of what left was people taking back their own deposits, which is never limited.`;
  $("days-note").replaceChildren(`One dot a day, ${day(ds[0].date)} to ${day(ds.at(-1).date)}. `, h("a", { href: `${REPO}evidence/calibration_2026-12-02.md`, text: "The evidence" }), ". Run it yourself: ", h("a", { href: `${REPO}tools/calibrate.py`, text: "tools/calibrate.py" }));
  const box = $("days");
  const tip = h("div", { class: "tip", hidden: true, role: "tooltip", id: "days-tip" });
  let current = ds.findIndex((d) => d.queued.length);
  const show = (i, btn) => {
    const d = ds[i];
    tip.replaceChildren(h("b", { text: day(d.date) }), `${g(d.n)} payouts, ${whole(d.out)} USDC: ${whole(d.backed)} people's own, ${whole(d.unbacked)} beyond it.`, ...d.queued.map((q) => h("span", { class: "waited" }, ` ${whole(q.amount)} USDC would have waited ${q.delay_s / 3600} hours.`)));
    tip.hidden = false;
    const r = btn.getBoundingClientRect();
    const p = box.getBoundingClientRect();
    tip.style.left = `${Math.max(0, Math.min(p.width - 240, r.left - p.left - 110))}px`;
    tip.style.top = `${r.bottom - p.top + 10}px`;
  };
  ds.forEach((d, i) => {
    const btn = h("button", { type: "button", class: d.queued.length ? "waited" : null, "aria-label": `${day(d.date)}${d.queued.length ? ", a payout waited" : ""}`, tabindex: i === current ? "0" : "-1", "aria-describedby": "days-tip" });
    btn.addEventListener("pointerenter", () => show(i, btn));
    btn.addEventListener("focus", () => show(i, btn));
    btn.addEventListener("pointerleave", () => (tip.hidden = true));
    btn.addEventListener("blur", () => (tip.hidden = true));
    btn.addEventListener("keydown", (e) => {
      const step = { ArrowRight: 1, ArrowLeft: -1, ArrowDown: 38, ArrowUp: -38 }[e.key];
      if (!step) return;
      e.preventDefault();
      const next = Math.max(0, Math.min(ds.length - 1, i + step));
      btn.tabIndex = -1;
      box.children[next].tabIndex = 0;
      box.children[next].focus();
      current = next;
    });
    box.append(btn);
  });
  box.append(tip);
}

// --- three numbers ------------------------------------------------------------------------------

const HOURS = { 1: "One", 2: "Two", 3: "Three", 4: "Four", 5: "Five", 6: "Six", 12: "Twelve", 24: "Twenty-four", 48: "Forty-eight", 72: "Seventy-two", 96: "Ninety-six", 168: "A hundred and sixty-eight" };
const word = (n) => HOURS[n] ?? String(n);

/** The statement and its notes, from the vault's limits and the protocol's loosen delay. */
function sayRules(L, loosenS) {
  const per = (sec) => (sec === 3600 ? "an hour" : sec === 86400 ? "a day" : `every ${sec / 3600} hours`);
  const q = L.minQueueDelayS / 3600;
  const lo = loosenS / 3600;
  // each phrase kept whole: no break inside "Seventy-two" or between a number and its unit
  const nb = (t) => t.replace(/ /g, "\u00a0").replace(/-/g, "\u2011");
  $("statement").textContent = [`${L.shortBps / 100}% ${per(L.shortWindowS)}.`, `${L.longBps / 100}% ${per(L.longWindowS)}.`, `${word(q)} hours in public.`, `${word(lo)} to change any of it.`].map((p, i) => (i < 3 ? nb(p) : p.replace(word(lo), nb(word(lo))))).join(" ");
  // what those limits let a stolen key take, in the first screen's sentence and the limit's note
  const s = limitShares(L);
  for (const [id, v] of [["share-now", s.now], ["share-hour", s.hour], ["share-day", s.day], ["rule-hour", s.hour], ["rule-day", s.day]]) {
    const e = document.getElementById(id);
    if (e) e.textContent = v;
  }
}

async function rules() {
  if (live.mode !== "live") return;
  try {
    const w = live.world;
    const vault = decodeVault((await rpc.account(w.venues.bulkhead.vault, "confirmed", { owner: w.vaultProgram })).bytes);
    const vc = await new VaultClient(w.vaultProgram, w.venues.bulkhead.program).init();
    const protocol = decodeProtocol((await rpc.account(vc.protocol, "confirmed", { owner: w.vaultProgram })).bytes);
    sayRules(vault.limits, protocol.loosenDelayS);
    $("rules-source").textContent = "Read just now from the vault and its protocol on chain.";
  } catch {
    $("rules-source").textContent = "The defaults. The vault could not be read just now.";
  }
}

export function below() {
  flows();
  let started = false;
  return {
    update(l, what) {
      if (what === "init") {
        rules();
        if (l.world && !l.world.recorded) for (const id of ["status-link2"]) $(id).href = document.getElementById("status-link").href;
        if (l.mode !== "live") $("rules-source").textContent = l.mode === "recording" ? "The defaults: the live vault cannot be read while the service is down." : "";
      }
      if (l.state?.venues?.bulkhead?.guardianCount) {
        const b = l.state.venues.bulkhead;
        const w = (n) => ["no", "one", "two", "three", "four", "five", "six", "seven", "eight"][n] ?? String(n);
        $("quorum").textContent = `${w(b.threshold)} of ${w(b.guardianCount)}`;
      }
      if ((what === "init" || what === "state") && l.state && !started) {
        started = true;
        slip();
      }
      if (what === "state" && l.state) {
        const b = l.state.venues.bulkhead;
        const st = $("slip-state");
        const was = st.classList.contains("is-frozen");
        if (was !== !!b.frozen) slip();
      }
    },
  };
}
