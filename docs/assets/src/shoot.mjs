// Screenshots the pages figures.py wrote, at 2x, each cropped to its card with
// the corners left transparent. Drives a Chromium-based browser over the
// DevTools protocol (its --screenshot flag hangs in some builds) and serves the
// repository over loopback HTTP, so a page can import cloud/site/ship.mjs.
//
//   python3 -I figures.py | node shoot.mjs <browser>     (render.sh does this)
//
// Each stdin line is "<page> <width> <out>": a page in html/, its width in CSS
// px, and the PNG to write. Node 22+, no dependencies.
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, normalize, extname, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "../../..");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const TYPES = { ".html": "text/html", ".css": "text/css", ".mjs": "text/javascript", ".js": "text/javascript", ".json": "application/json", ".woff2": "font/woff2", ".svg": "image/svg+xml" };

// Run in the page before each screenshot; returns what is wrong, as sentences.
// Text is measured line by line (a Range's client rects; an SVG <text>'s box).
// (a) every text line inside the card's padding box; (b) no two text lines of
// unrelated elements overlap; (c) no text line touches an arrow (its head, or a
// point of its shaft), a bar's fill or a mark; and in a framed figure (d) the
// note is at most two lines, at least 32 px below the lowest content and ends on
// the bottom padding; (e) a bar's label sits 12 px inside its track. Nothing sits on a bar or arrow by design, so nothing is exempt.
const CHECK = `(() => {
  const bad = [], E = 0.75;
  const card = document.querySelector(".card");
  const pad = Number(card.dataset.pad);
  const c = card.getBoundingClientRect();
  const inner = { left: c.left + pad, top: c.top + pad, right: c.right - pad, bottom: c.bottom - pad };
  const hit = (a, b, e = E) => a.left < b.right - e && b.left < a.right - e && a.top < b.bottom - e && b.top < a.bottom - e;
  const say = (el) => JSON.stringify((el.textContent || "").trim().replace(/\\s+/g, " ").slice(0, 60));
  const lines = [];
  const walk = document.createTreeWalker(card, NodeFilter.SHOW_TEXT);
  for (let t; (t = walk.nextNode());) {
    if (!t.textContent.trim()) continue;
    const el = t.parentElement;
    if (el instanceof SVGElement) { lines.push({ el, r: el.getBoundingClientRect() }); continue; }
    const range = document.createRange();
    range.selectNodeContents(t);
    // a line's content area is taller than its line box when line-height < ~1.2; the line box is what is laid out
    const lh = parseFloat(getComputedStyle(el).lineHeight);
    for (const r of range.getClientRects()) if (r.width > 1 && r.height > 1) {
      const s = lh > 0 && r.height > lh ? (r.height - lh) / 2 : 0;
      lines.push({ el, r: { left: r.left, right: r.right, top: r.top + s, bottom: r.bottom - s } });
    }
  }
  for (const { el, r } of lines)
    if (r.left < inner.left - E || r.top < inner.top - E || r.right > inner.right + E || r.bottom > inner.bottom + E)
      bad.push("text " + say(el) + " crosses the card's padding");
  for (let i = 0; i < lines.length; i++)
    for (let j = i + 1; j < lines.length; j++) {
      const a = lines[i], b = lines[j];
      if (a.el === b.el || a.el.contains(b.el) || b.el.contains(a.el)) continue;
      if (hit(a.r, b.r)) bad.push("text " + say(a.el) + " overlaps text " + say(b.el));
    }
  for (const o of card.querySelectorAll(".ah, .fill, .mk")) {
    const r = o.getBoundingClientRect();
    for (const { el, r: t } of lines) if (hit(r, t, 0)) bad.push("text " + say(el) + " touches " + (o.classList.contains("ah") ? "an arrow head" : "a bar or mark"));
  }
  for (const w of card.querySelectorAll(".wire")) {
    const m = w.getScreenCTM(), len = w.getTotalLength();
    for (let s = 0; s <= len; s += 3) {
      const p = w.getPointAtLength(s), x = m.a * p.x + m.c * p.y + m.e, y = m.b * p.x + m.d * p.y + m.f;
      const on = lines.find(({ r }) => x > r.left - 2 && x < r.right + 2 && y > r.top - 2 && y < r.bottom + 2);
      if (on) { bad.push("an arrow crosses text " + say(on.el)); break; }
    }
  }
  // a bar's label sits inside its track, at least 12 px from the track's end
  for (const track of card.querySelectorAll(".track")) {
    const t = track.getBoundingClientRect();
    for (const { el, r } of lines) if (track.contains(el) && (r.right > t.right - 12 + E || r.left < t.left)) bad.push("label " + say(el) + " is not 12 px inside its track");
  }
  const note = card.querySelector(".note");
  if (note) {
    const range = document.createRange();
    range.selectNodeContents(note);
    const tops = new Set([...range.getClientRects()].filter((r) => r.width > 1).map((r) => Math.round(r.top)));
    if (tops.size > 2) bad.push("the note runs to " + tops.size + " lines");
    const n = note.getBoundingClientRect();
    const low = Math.max(...[...card.querySelectorAll(".body *")].filter((e) => e instanceof SVGElement || getComputedStyle(e).display !== "inline").map((e) => e.getBoundingClientRect().bottom));
    if (n.top - low < 32 - E) bad.push("the note is " + (n.top - low).toFixed(1) + " px below the content, not 32");
    if (Math.abs(n.bottom - inner.bottom) > 1) bad.push("the note ends " + (inner.bottom - n.bottom).toFixed(1) + " px above the bottom padding");
  }
  return [...new Set(bad)];
})()`;

const browser = process.argv[2];
const jobs = readFileSync(0, "utf8").trim().split("\n").filter(Boolean).map((l) => {
  const [page, width, out] = l.split(" ");
  return { page, width: Number(width), out };
});

// The repository, read-only, on loopback.
const server = createServer((req, res) => {
  const path = normalize(decodeURIComponent(new URL(req.url, "http://x").pathname));
  const file = join(ROOT, path);
  if (!file.startsWith(ROOT) || !existsSync(file) || !statSync(file).isFile()) { res.writeHead(404).end(); return; }
  res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream" }).end(readFileSync(file));
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const origin = `http://127.0.0.1:${server.address().port}`;

const profile = mkdtempSync(join(tmpdir(), "bulkhead-figures-"));
const proc = spawn(browser, ["--headless=new", "--hide-scrollbars", "--no-first-run", "--no-default-browser-check",
  `--user-data-dir=${profile}`, "--remote-debugging-port=0", "about:blank"], { stdio: "ignore" });

try {
  let port = null;
  for (let i = 0; i < 150 && !port; i++) {
    try { port = readFileSync(join(profile, "DevToolsActivePort"), "utf8").split("\n")[0]; } catch { await sleep(100); }
  }
  if (!port) throw new Error("the browser did not open its DevTools port");
  let target = null;
  for (let i = 0; i < 50 && !target; i++) {
    try { target = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find((t) => t.type === "page"); } catch { await sleep(100); }
  }
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  let id = 0;
  const pending = new Map();
  ws.onmessage = (m) => {
    const j = JSON.parse(m.data);
    if (j.id && pending.has(j.id)) { const p = pending.get(j.id); pending.delete(j.id); j.error ? p.rej(new Error(JSON.stringify(j.error))) : p.res(j.result); }
    if (j.method === "Runtime.exceptionThrown") console.error("page error:", j.params.exceptionDetails.exception?.description ?? j.params.exceptionDetails.text);
  };
  const send = (method, params = {}) => new Promise((res, rej) => { const i = ++id; pending.set(i, { res, rej }); ws.send(JSON.stringify({ id: i, method, params })); });
  const evaluate = async (expression) => (await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })).result.value;

  let failed = 0;
  await send("Page.enable");
  await send("Runtime.enable");
  await send("Emulation.setDefaultBackgroundColorOverride", { color: { r: 0, g: 0, b: 0, a: 0 } });
  for (const { page, width, out } of jobs) {
    await send("Emulation.setDeviceMetricsOverride", { width, height: 1400, deviceScaleFactor: 2, mobile: false });
    await send("Page.navigate", { url: `${origin}/docs/assets/src/html/${page}` });
    let ready = false;
    for (let i = 0; i < 200 && !ready; i++) {
      await sleep(50);
      ready = await evaluate("document.body?.dataset.ready === '1'").catch(() => false);
    }
    if (!ready) throw new Error(`${page} never said it was ready`);
    // two painted frames at this size first: a capture taken sooner can come back tiled from stale tiles
    await evaluate("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 150))))");
    const problems = await evaluate(CHECK);
    if (problems.length) {
      failed++;
      console.error(`${page}: not rendered\n  ${problems.join("\n  ")}`);
      continue;
    }
    const r = await evaluate("(()=>{const b=document.querySelector('.card').getBoundingClientRect();return [b.x,b.y,b.width,b.height]})()");
    const [x, y, w, h] = r;
    const shot = await send("Page.captureScreenshot", { format: "png", clip: { x, y, width: w, height: h, scale: 1 } });
    writeFileSync(out, Buffer.from(shot.data, "base64"));
    console.log(`${out.replace(ROOT + "/", "")}  ${w}x${h} at 2x`);
  }
  ws.close();
  if (failed) { console.error(`${failed} of ${jobs.length} images failed the layout check`); process.exitCode = 1; }
} finally {
  proc.kill();
  server.close();
  await sleep(300);
  rmSync(profile, { recursive: true, force: true });
}
