// The two ships and the three keys, drawn as solid shapes (the mock's
// geometry). A ship's hold is one compartment (the plain exchange) or fifty
// (the exchange on Bulkhead); water fills them to the share lost.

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
const GAP = 2.6;
const TOP = 52;
const DEPTH = 90;

/** Draws a ship into `svg` with `n` compartments; returns the handles that set its water, outlines and doors. */
export function drawShip(svg, n) {
  const defs = el("defs", {}, svg);
  el("path", { d: HOLD }, el("clipPath", { id: `${svg.id}-hold` }, defs));
  el("rect", { class: "house", x: 64, y: 12, width: 96, height: 30, rx: 3 }, svg);
  el("rect", { class: "house", x: 82, y: -8, width: 46, height: 22, rx: 3 }, svg);
  for (const x of [76, 96, 116, 136]) el("rect", { class: "port", x, y: 21, width: 10, height: 8, rx: 2 }, svg);
  el("rect", { class: "house", x: 196, y: 8, width: 22, height: 34, rx: 3 }, svg);
  el("rect", { class: "house", x: 420, y: 30, width: 150, height: 12, rx: 3 }, svg);
  el("path", { class: "hull", d: HULL }, svg);
  const g = el("g", { "clip-path": `url(#${svg.id}-hold)` }, svg);
  const gap = n === 1 ? 0 : GAP;
  const pitch = (X1 - X0 + gap) / n;
  const cells = [];
  for (let i = 0; i < n; i++) {
    const x = X0 + i * pitch;
    const w = pitch - gap;
    const c = el("g", {}, g);
    el("rect", { class: "cell", x, y: TOP, width: w, height: DEPTH, rx: n === 1 ? 0 : 1.6 }, c);
    const water = el("rect", { class: "water", x, y: TOP + DEPTH, width: w, height: 0 }, c);
    const q = el("rect", { class: "cell-q", x: x + 1, y: TOP + 1, width: Math.max(0, w - 2), height: DEPTH - 2, rx: 1.4, opacity: 0 }, c);
    cells.push({ water, q });
  }
  const marks = el("g", {}, svg);
  return {
    /** Each cell `{ wet: 0..1, queued }`: water from the bottom to its share, an ember outline while queued. */
    set(list) {
      list.forEach((c, i) => {
        const h = DEPTH * Math.max(0, Math.min(1, c.wet));
        cells[i].water.style.y = `${TOP + DEPTH - h}px`;
        cells[i].water.style.height = `${h}px`;
        cells[i].q.setAttribute("opacity", c.queued && c.wet < 1 ? 1 : 0);
      });
    },
    /**
     * The breach marker over compartments a..b, with `label`, and, once
     * frozen, the two doors either side, dropped in 180 ms.
     */
    mark(a, b, label, doors) {
      marks.replaceChildren();
      if (a === null) return;
      const left = X0 + a * pitch - gap;
      const right = X0 + (b + 1) * pitch - gap;
      const mid = (left + right) / 2;
      el("path", { class: "breach", d: `M${mid - 9} 12 h18 l-9 14 z` }, marks);
      const t = el("text", { class: "breach-t", x: mid + 16, y: 25 }, marks);
      t.textContent = label;
      // keep the label on the drawing: measure it as set (it is larger on a phone)
      const len = t.getComputedTextLength?.() ?? label.length * 7.4;
      if (mid + 16 + len > 640) {
        if (mid - 16 - len >= 0) {
          t.setAttribute("x", mid - 16);
          t.setAttribute("text-anchor", "end");
        } else t.setAttribute("x", Math.max(0, 640 - len));
      }
      if (!doors) return;
      for (const x of [left - 1.3, right - 1.3]) {
        const d = el("rect", { class: "door", x, y: TOP, width: 2.6, height: DEPTH - 4 }, marks);
        d.style.transform = "translateY(-64px)";
        requestAnimationFrame(() => requestAnimationFrame(() => (d.style.transform = "none")));
      }
    },
  };
}

// Three keys, each cut differently.
export const KEYS = [
  { key: "admin", name: "Admin key", as: "as at Drift", bits: "M4 50 h13 v10 h-13 z M4 66 h18 v9 h-18 z M4 80 h10 v8 h-10 z" },
  { key: "oracle", name: "Oracle key", as: "as at Ostium", bits: "M4 48 h18 v9 h-18 z M4 63 h10 v9 h-10 z M4 78 h16 v10 h-16 z" },
  { key: "resolver", name: "Resolver key", as: "names the winner", bits: "M4 52 h10 v8 h-10 z M4 65 h15 v8 h-15 z M4 78 h20 v10 h-20 z" },
];

/** A key as a button: the drawing, its name and where it was stolen. */
export function keyButton(k) {
  const b = document.createElement("button");
  b.type = "button";
  b.className = "key";
  b.dataset.key = k.key;
  b.setAttribute("aria-label", `Hold to turn the ${k.name.toLowerCase()}`);
  const svg = el("svg", { viewBox: "-30 -30 60 122", "aria-hidden": "true" });
  el("circle", { class: "ring", cx: 0, cy: 0, r: 27, pathLength: 1 }, svg);
  el("rect", { class: "metal", x: -6, y: 14, width: 12, height: 76, rx: 6 }, svg);
  el("path", { class: "metal", d: k.bits }, svg);
  el("circle", { class: "metal", cx: 0, cy: 0, r: 21 }, svg);
  el("circle", { cx: 0, cy: -5, r: 6.5, fill: "var(--paper)" }, svg);
  b.append(svg);
  const name = document.createElement("b");
  name.textContent = k.name;
  const as = document.createElement("span");
  as.textContent = k.as;
  b.append(name, as);
  return b;
}
