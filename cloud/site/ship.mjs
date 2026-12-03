// The two ships and the three keys, drawn as solid shapes. A ship's hold is
// one compartment (the plain exchange) or a cutaway grid of 10 columns by
// 5 decks (the exchange on Bulkhead), each compartment 2% of the vault;
// water fills them to the share lost.

import { COLS, DECKS } from "./story.mjs";

const NS = "http://www.w3.org/2000/svg";
const el = (name, attrs = {}, parent) => {
  const e = document.createElementNS(NS, name);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  parent?.append(e);
  return e;
};

// One hull for both ships: a flat deck, a raked bow, a rounded stern.
const HULL = "M0 40 H640 C622 78 598 150 540 150 H46 C18 150 0 130 0 100 Z";
const HOLD = "M12 52 H618 C603 86 582 138 538 138 H48 C26 138 12 122 12 100 Z";
const X0 = 12;
const X1 = 618;
const TOP = 52;
const DEPTH = 90;
const WALL = 3; // the ink between compartments, in viewBox units
const FLOOR = 138; // the plain hold's floor, where its curve is whole
const PLAIN_DEPTH = FLOOR - TOP;
export const MIN_LEVEL = 3 / PLAIN_DEPTH; // a small loss in the plain hold is drawn at least 3 px deep (in units at 1 px a unit)

/** Draws a ship into `svg`: one hold, or the grid; returns the handles that set its water, outlines and doors. */
export function drawShip(svg, grid) {
  const defs = el("defs", {}, svg);
  el("path", { d: HOLD }, el("clipPath", { id: `${svg.id}-hold` }, defs));
  el("rect", { class: "house", x: 64, y: 12, width: 96, height: 30, rx: 3 }, svg);
  el("rect", { class: "house", x: 82, y: -8, width: 46, height: 22, rx: 3 }, svg);
  for (const x of [76, 96, 116, 136]) el("rect", { class: "port", x, y: 21, width: 10, height: 8, rx: 2 }, svg);
  el("rect", { class: "house funnel", x: 196, y: 8, width: 22, height: 34, rx: 3 }, svg);
  const hatchCover = el("rect", { class: "house", x: 420, y: 30, width: 150, height: 12, rx: 3 }, svg);
  el("path", { class: "hull", d: HULL }, svg);
  const g = el("g", { "clip-path": `url(#${svg.id}-hold)` }, svg);
  const cells = [];
  if (!grid) {
    el("rect", { class: "cell", x: X0, y: TOP, width: X1 - X0, height: DEPTH }, g);
    // the water stands on the floor where the hold is whole, so a thin band is seen end to end
    const water = el("rect", { class: "water", x: X0, y: FLOOR, width: X1 - X0, height: 0 }, g);
    cells.push({ water, h: PLAIN_DEPTH, y: TOP });
  } else {
    // the grid ends where the hold's floor is whole, so the bottom deck (which floods first) is seen
    const pw = (X1 - X0) / COLS;
    const ph = 82 / DECKS;
    for (let d = 0; d < DECKS; d++) {
      for (let c = 0; c < COLS; c++) {
        const x = X0 + c * pw + WALL / 2;
        const y = TOP + d * ph + WALL / 2;
        const w = pw - WALL;
        const h = ph - WALL;
        const door = el("rect", { class: "door", x: x - WALL / 2, y: y - WALL / 2, width: pw, height: ph }, g);
        el("rect", { class: "cell", x, y, width: w, height: h, rx: 1 }, g);
        const water = el("rect", { class: "water", x, y: y + h, width: w, height: 0 }, g);
        const q = el("rect", { class: "cell-q", x: x + 1, y: y + 1, width: w - 2, height: h - 2, rx: 1, opacity: 0 }, g);
        cells.push({ water, q, door, h, y, cx: x + w / 2 });
      }
    }
  }
  const level = el("g", { class: "level", opacity: 0 }, svg);
  // inboard, clear of the curved stern: a tick down to the water and its true share beside it
  const tick = el("line", { x1: 90, x2: 90, y1: 0, y2: 0 }, level);
  const levelText = el("text", { class: "level-t", x: 98, y: 0 }, level);
  const marks = el("g", {}, svg);
  const you = el("g", {}, svg);
  return {
    /** Each cell `{ wet: 0..1, queued }`: water from the bottom to its share, an ember outline while queued. */
    set(list, { percent = null } = {}) {
      // at least 3 px of water on screen whatever the ship's drawn size, with its true share beside it
      const scale = (svg.getBoundingClientRect?.().width || 648) / 648;
      const minWet = Math.min(0.2, 3 / Math.max(0.2, scale) / PLAIN_DEPTH);
      list.forEach((c, i) => {
        const k = cells[i];
        let wet = Math.max(0, Math.min(1, c.wet));
        if (!grid && wet > 0 && wet < minWet) wet = minWet;
        const h = k.h * wet;
        k.water.style.y = `${k.y + k.h - h}px`;
        k.water.style.height = `${h}px`;
        if (k.q) k.q.setAttribute("opacity", c.queued && c.wet < 1 ? 1 : 0);
      });
      if (!grid) {
        const show = percent !== null && list[0].wet > 0 && list[0].wet < 0.12;
        level.setAttribute("opacity", show ? 1 : 0);
        if (show) {
          const top = FLOOR - Math.max(list[0].wet, minWet) * PLAIN_DEPTH;
          tick.setAttribute("y1", top - 22);
          tick.setAttribute("y2", top);
          levelText.setAttribute("y", top - 8);
          levelText.textContent = percent;
        }
      }
    },
    /** The marker over compartments `ids` with `label`; when `shut`, their walls turn ember: the doors. */
    doors(ids, label, shut = false) {
      if (!grid) return;
      cells.forEach((k, i) => k.door.classList.toggle("is-shut", !!(shut && ids && ids.includes(i))));
      marks.replaceChildren();
      if (!ids || !ids.length || !label) return;
      const mid = cells[ids[0]].cx;
      el("path", { class: "breach", d: `M${mid - 9} 12 h18 l-9 14 z` }, marks);
      const t = el("text", { class: "breach-t", x: mid + 16, y: 25 }, marks);
      t.textContent = label;
      // keep the label on the drawing: measure it as set (it is larger on a phone)
      const len = t.getComputedTextLength?.() ?? label.length * 7.4;
      if (mid + 16 + len > 640) {
        if (mid - 16 - len >= (you.childElementCount ? 60 : 0)) { // clear of the visitor's disc on the aft deck
          t.setAttribute("x", mid - 16);
          t.setAttribute("text-anchor", "end");
        } else {
          // neither side has room: two lines beside the marker
          const words = label.split(" ");
          const half = Math.ceil(words.length / 2);
          t.textContent = "";
          const a = el("tspan", { x: mid + 16, y: -6 }, t); // both lines above the deck and the hatch
          a.textContent = words.slice(0, half).join(" ");
          const b = el("tspan", { x: mid + 16, dy: "1.05em" }, t);
          b.textContent = words.slice(half).join(" ");
          const wide = Math.max(a.getComputedTextLength?.() ?? 0, b.getComputedTextLength?.() ?? 0);
          if (mid + 16 + wide > 640) for (const sp of [a, b]) sp.setAttribute("x", Math.max(0, 640 - wide));
        }
      }
    },
    /** The visitor's own deposit, a brass disc on the aft deck that links to its withdrawal; null hides it. */
    you(href, title) {
      you.replaceChildren();
      if (!href) return;
      const a = el("a", { href, class: "you" }, you);
      el("title", {}, a).textContent = title;
      el("circle", { cx: 34, cy: 22, r: 34, fill: "transparent" }, a); // a finger-sized target on a phone
      el("circle", { class: "you__disc", cx: 34, cy: 22, r: 17 }, a);
      el("text", { class: "you__t", x: 34, y: 27, "text-anchor": "middle" }, a).textContent = "you";
    },
    /** An ember bar on the deck hatch while the exchange's own limit is spent. */
    spent(on) {
      hatchCover.classList.toggle("is-spent", !!on);
    },
  };
}

// Three keys, each cut differently: three bows, three bittings.
export const KEYS = [
  { key: "admin", name: "Admin key", as: "as at Drift, April 2026", bow: "round", bits: "M4 50 h13 v10 h-13 z M4 66 h18 v9 h-18 z M4 80 h10 v8 h-10 z" },
  { key: "oracle", name: "Oracle key", as: "as at Ostium, July 2026", bow: "square", bits: "M4 48 h18 v9 h-18 z M4 63 h10 v9 h-10 z M4 78 h16 v10 h-16 z" },
  { key: "resolver", name: "Resolver key", as: "names the winner", bow: "trefoil", bits: "M4 52 h10 v8 h-10 z M4 65 h15 v8 h-15 z M4 78 h20 v10 h-20 z" },
];

function bow(svg, kind) {
  if (kind === "square") el("rect", { class: "metal", x: -20, y: -20, width: 40, height: 40, rx: 11 }, svg);
  else if (kind === "trefoil") {
    for (const [x, y] of [[0, -9], [-10, 7], [10, 7]]) el("circle", { class: "metal", cx: x, cy: y, r: 12.5 }, svg);
    el("circle", { class: "metal", cx: 0, cy: 2, r: 9 }, svg);
  } else el("circle", { class: "metal", cx: 0, cy: 0, r: 21 }, svg);
  el("circle", { cx: 0, cy: kind === "trefoil" ? 1 : -5, r: 6.5, fill: "var(--paper)" }, svg);
}

/** A key as a button: the drawing (it turns in depth about its shaft), the ring that fills while held, its name and where it was stolen. */
export function keyButton(k) {
  const b = document.createElement("button");
  b.type = "button";
  b.className = "key";
  b.dataset.key = k.key;
  b.setAttribute("aria-label", `Hold to turn the ${k.name.toLowerCase()}`);
  const art = document.createElement("span");
  art.className = "keyart";
  const metal = el("svg", { class: "metal-svg", viewBox: "-30 -30 60 122", "aria-hidden": "true" });
  el("rect", { class: "metal", x: -6, y: 14, width: 12, height: 76, rx: 6 }, metal);
  el("path", { class: "metal", d: k.bits }, metal);
  bow(metal, k.bow);
  const ring = el("svg", { class: "ring-svg", viewBox: "-30 -30 60 122", "aria-hidden": "true" });
  el("circle", { class: "ring", cx: 0, cy: 0, r: 27, pathLength: 1 }, ring);
  art.append(metal, ring);
  b.append(art);
  const name = document.createElement("b");
  name.textContent = k.name;
  const as = document.createElement("span");
  as.className = "key__as";
  as.textContent = k.as;
  b.append(name, as);
  return b;
}
