"""The README's figures, written as pages for render.sh to photograph.

Each figure is a card with its own ground, drawn in the site's language
(cloud/site/DESIGN.md): its tokens, its fonts and its ships come from
cloud/site/site.css and cloud/site/ship.mjs, linked, not copied. Light cards
are paper, dark cards are the sea. No figure types a number in:

    header   the two ships after the recorded admin-key theft (cloud/site/trace.json, read as og.html reads it)
    drift    Drift's loss beside the model's (reference/drift_model.py)
    attack   scenario S1 as it ran (s1-run.json, written by s1_timeline.py)
    arch     where Bulkhead sits
    flows    a real exchange's year through the default limits (cloud/site/data/flows.json, as the site draws it)

Figures 2-4 share one frame (FRAME, framed()): the padding, the headline, the
gap to the content and the note are set here once, and a card is as tall as
what it holds. The header keeps its own composition inside the same padding
and corners.

Prints one line per image, "<page> <width> <png>", for shoot.mjs. Standard library only."""
import json, math, pathlib, sys

HERE = pathlib.Path(__file__).resolve().parent
ROOT = HERE.parents[2]
OUT = HERE / "html"
ASSETS = HERE.parent
sys.path.insert(0, str(ROOT / "reference"))
import drift_model as dm  # noqa: E402

W = 1064  # GitHub's README column, at 1x
PAD = 48  # every card's padding, on all sides
INNER = W - 2 * PAD  # the content's width
SITE = "../../../../cloud/site"  # from html/ to the site

# The frame. Type: Fraunces at two sizes (the headline, a figure), Hanken at three (13, 15, 17).
FRAME = f"""
  html, body {{ background: transparent; min-height: 0; overflow: hidden; }}
  body {{ width: {W}px; }}
  .card {{ position: relative; width: {W}px; border-radius: 14px; overflow: hidden; background: var(--ground); color: var(--fg); padding: {PAD}px; }}
  .light {{ --ground: var(--paper); --fg: var(--ink); --fg2: var(--ink-2); --fg3: var(--ink-3); --hot: var(--ember); --hot-ink: var(--ember-ink); --well: var(--sunk); }}
  .dark {{ --ground: var(--sea); --fg: var(--sea-ink); --fg2: var(--sea-ink-2); --fg3: var(--sea-ink-2); --hot: var(--ember-on-sea); --hot-ink: var(--ember-on-sea); --well: rgba(243, 237, 226, 0.11); }}
  .head {{ font-family: var(--speak); font-weight: 480; font-variation-settings: "SOFT" 60, "opsz" 96; font-size: 40px; line-height: 1.08; letter-spacing: -0.028em; word-spacing: 0.04em; font-variant-numeric: lining-nums; }}
  .head em {{ display: block; font-style: italic; letter-spacing: -0.024em; }}
  .body {{ position: relative; margin-top: 32px; }}
  .fig {{ font-family: var(--speak); font-weight: 480; font-variation-settings: "SOFT" 60, "opsz" 36; font-size: 28px; line-height: 1.1; letter-spacing: -0.02em; font-variant-numeric: lining-nums; }}
  .t17 {{ font: 500 17px/1.3 var(--ui); }}
  .t15 {{ font: 400 15px/1.4 var(--ui); color: var(--fg2); }}
  .note {{ margin-top: 32px; font: 400 13px/1.5 var(--ui); color: var(--fg3); }}
  code {{ font: inherit; }}
  svg {{ display: block; overflow: visible; }}
  .water, .door, .ship svg {{ transition: none !important; }} /* the site animates these; a still shows them at rest */"""

BASE = f"""<!doctype html><html lang="en"><head><meta charset="utf-8">
<link rel="stylesheet" href="{SITE}/site.css">
<style>{FRAME}
  %s
</style></head><body>%s
<script type="module">
  %s
  await Promise.all(["480 20px Fraunces", "italic 480 20px Fraunces", "600 20px Fraunces", "400 15px Hanken", "500 15px Hanken", "600 15px Hanken"].map((f) => document.fonts.load(f)));
  await document.fonts.ready;
  // a plan of placed parts is as tall as its lowest part
  for (const s of document.querySelectorAll(".plan")) {{
    const top = s.getBoundingClientRect().top;
    const low = Math.max(...[...s.children].filter((c) => !c.matches(".wires")).map((c) => c.getBoundingClientRect().bottom));
    s.style.height = `${{Math.ceil(low - top)}}px`;
  }}
  const card = document.querySelector(".card");
  card.style.height = `${{Math.ceil(card.getBoundingClientRect().height)}}px`; // whole pixels, so the crop has no half row
  document.body.dataset.ready = "1";
</script></body></html>"""


def page(css, body, js=""):
    return BASE % (css, body, js)


def framed(theme, head, content, note, css="", js=""):
    """Figures 2-4: the headline, the content, the note, in the one frame."""
    body = (f'<div class="card {theme}" data-pad="{PAD}"><div class="head">{head}</div>'
            f'<div class="body">{content}</div><p class="note">{note}</p></div>')
    return page(css, body, js)


def n(x):
    """Whole units with thousands separators."""
    return f"{x:,.0f}"


def arrow(x1, y1, x2, y2, dashed=False, color="var(--fg)"):
    """A 2 px shaft and a plain open head at (x2, y2); dashed for authority."""
    a = math.atan2(y2 - y1, x2 - x1)
    L, s = 11, 0.5
    bx, by = x2 - 2 * math.cos(a), y2 - 2 * math.sin(a)
    da = ' stroke-dasharray="7 6"' if dashed else ""
    head = (f"M{x2 - L * math.cos(a - s):.1f},{y2 - L * math.sin(a - s):.1f} L{x2:.1f},{y2:.1f} "
            f"L{x2 - L * math.cos(a + s):.1f},{y2 - L * math.sin(a + s):.1f}")
    return (f'<path class="wire" d="M{x1:.1f},{y1:.1f} L{bx:.1f},{by:.1f}" stroke="{color}" stroke-width="2" fill="none"{da}/>'
            f'<path class="ah" d="{head}" stroke="{color}" stroke-width="2" fill="none" stroke-linejoin="round" stroke-linecap="round"/>')


MARK = ('<svg viewBox="0 0 30 22" width="32" aria-hidden="true"><path d="M0 2h30c-1.4 7.5-4.6 18-9 18H5.5C2.4 20 0 17.6 0 14.5z" fill="var(--ink)"/>'
        '<rect x="4" y="5.5" width="5" height="11" rx="1" fill="var(--paper)"/><rect x="10.5" y="5.5" width="5" height="11" rx="1" fill="var(--ember)"/>'
        '<path d="M17 5.5h7.6c-.9 4-2.3 8.4-4.1 11H17z" fill="var(--paper)"/></svg>')  # cloud/site/favicon.svg


# ------------------------------------------------------------------ header
# og.html widened: paper sky, the sea, the two ships after the stolen admin key.
def header():
    H, SEA, SHIP = 488, 284, 470  # card height, where the sea starts, a ship's width
    sh = SHIP * 166 / 648  # the ship's drawn height (ship.mjs's viewBox)
    top = SEA - sh * 0.62  # the sea meets each hull at 62% of its height (story.mjs, WATERLINE)
    css = f"""
  .card {{ height: {H}px; padding: 0; background: var(--paper); }}
  .mark {{ position: absolute; left: {PAD}px; top: {PAD}px; font-size: 25px; line-height: 1; }}
  h1 {{ position: absolute; left: {PAD}px; top: {PAD + 38}px; margin: 0; padding: 0; font-weight: 480; font-size: 82px; }}
  h1 em {{ color: var(--ember); }}
  .sea {{ position: absolute; left: 0; right: 0; bottom: 0; height: {H - SEA}px; background: var(--sea); z-index: 2; }}
  .boat {{ position: absolute; top: {top:.1f}px; width: {SHIP}px; z-index: 3; }}
  .boat svg {{ width: 100%; height: auto; }}
  .boat--plain {{ left: {PAD - 8}px; z-index: 1; }}
  .boat--plain svg {{ transform-origin: 0% 62%; transform: translateY(15%) rotate(7deg); }}
  .boat--bulk {{ right: {PAD}px; }}
  .tell {{ position: absolute; bottom: {PAD}px; width: 440px; z-index: 4; color: var(--sea-ink); }}
  .tell small {{ display: block; font: 500 17px var(--ui); color: var(--sea-ink-2); margin-bottom: 8px; }}
  .tell b {{ display: block; font-family: var(--speak); font-weight: 480; font-variation-settings: "SOFT" 60, "opsz" 36; font-size: 36px; line-height: 1.06; letter-spacing: -0.022em; font-variant-numeric: lining-nums; }}
  .tell em {{ display: block; font-style: italic; color: var(--ember-on-sea); }}
  .tell--bulk em {{ color: var(--sea-ink); }}
  .tell--plain {{ left: {PAD}px; }}
  .tell--bulk {{ left: {W - PAD - SHIP + 16}px; }}"""
    body = f"""<div class="card" data-pad="{PAD}">
  <span class="mark">{MARK}Bulkhead</span>
  <h1>Steal the keys. <em>You get&nbsp;2%.</em></h1>
  <div class="boat boat--plain"><svg id="plain" viewBox="-4 -12 648 166" aria-hidden="true"></svg></div>
  <div class="boat boat--bulk"><svg id="bulk" viewBox="-4 -12 648 166" aria-hidden="true"></svg></div>
  <div class="sea"></div>
  <p class="tell tell--plain" id="say-plain"></p>
  <p class="tell tell--bulk" id="say-bulk"></p>
</div>"""
    # og.html's own reading of the recording
    js = f"""
  import {{ drawShip }} from "{SITE}/ship.mjs";
  import {{ recordedRun, replay }} from "{SITE}/timeline.mjs";
  import {{ cells, lostOf, beforeOf, shareOf, doorCells, dryCount, whole }} from "{SITE}/story.mjs";
  const trace = await (await fetch("{SITE}/trace.json")).json();
  const run = (venue) => replay(venue, recordedRun(trace, {{ venue, key: "admin" }}).events);
  const plain = run("plain"), bulk = run("bulkhead");
  const lp = lostOf(plain), lb = lostOf(bulk);
  drawShip(document.getElementById("plain"), false).set([{{ wet: shareOf(lp, beforeOf(plain)), queued: false }}]);
  const cs = cells(lb, 0n, beforeOf(bulk));
  const b = drawShip(document.getElementById("bulk"), true);
  b.set(cs);
  b.doors(doorCells(cs), null, true);
  const say = (id, who, lost, em) => {{
    const p = document.getElementById(id);
    const s = document.createElement("small"); s.textContent = who;
    const t = document.createElement("b"); t.textContent = `Lost ${{whole(lost)}} USDC. `;
    const e = document.createElement("em"); e.textContent = em; t.append(e);
    p.append(s, t);
  }};
  say("say-plain", "An ordinary exchange, admin key stolen", lp, lp >= beforeOf(plain) ? "All of it." : "");
  say("say-bulk", "The same exchange on Bulkhead, the same key", lb, `${{dryCount(cs)}} compartments dry.`);"""
    return page(css, body, js)


# ------------------------------------------------------------------ drift
# Each bar is a share of the vault the model assumes ($550M): what left, as solid water.
def drift(theme):
    tvl, hour, day = dm.TVL, dm.HOUR, dm.DAY
    half = int(dm.time_to_lose(50, True) * hour)  # the silence before half the vault can leave
    freeze = 120  # the model's assumed guardian freeze, in seconds
    rows = [(f"A guardian freezes at {freeze // 60} minutes", dm.loss(freeze, **dm.DUAL)),
            ("Nobody acts for an hour", dm.loss(hour, **dm.DUAL)),
            ("Nobody acts for a day", dm.loss(day, **dm.DUAL)),
            (f"Nobody acts for {half // day} days", dm.loss(half, **dm.DUAL))]
    m = lambda x: f"${float(x):,.0f}M" if x == int(x) else f"${float(x):,.1f}M"  # whole millions without a decimal
    share = lambda x: f"{float(x / tvl * 100):.1f}% of the vault"
    LABEL, GAP = 290, 8
    LANE = INNER - LABEL - GAP
    BAR = LANE  # the whole vault: the track runs to the right padding
    css = f"""
  .rows {{ display: grid; grid-template-columns: {LABEL}px {LANE}px; column-gap: {GAP}px; row-gap: 14px; align-items: center; }}
  .group {{ grid-column: 1 / -1; margin-top: 18px; font-weight: 600; }}
  .track {{ position: relative; height: 34px; }}
  .well {{ position: absolute; inset: 0; border-radius: 7px; background: var(--well); }}
  .fill {{ position: absolute; left: 0; top: 0; bottom: 0; border-radius: 7px; background: var(--water); }}
  .fill.hot {{ background: var(--hot); }}
  .say {{ position: absolute; top: 50%; transform: translateY(-50%); white-space: nowrap; display: flex; align-items: baseline; gap: 10px; }}"""

    def row(what, sub, x, label, tail, hot=False):
        w = max(4, float(x / tvl) * BAR)
        return (f'<div class="t17">{what}{f"<span class=t15 style=display:block>{sub}</span>" if sub else ""}</div>'
                f'<div class="track"><div class="well"></div><div class="fill{" hot" if hot else ""}" style="width:{w:.1f}px"></div>'
                f'<div class="say" style="left:{w + 14:.1f}px"><b class="fig">{label}</b><span class="t15">{tail}</span></div></div>')

    first, by_day = rows[0][1], rows[2][1]
    head = (f'Drift lost ${float(dm.TOTAL):.0f}M in about twelve minutes. '
            f'<em>Behind Bulkhead, {m(first)}. Unwatched for a&nbsp;day, {m(by_day)}.</em>')
    content = ['<div class="rows">',
               row("Drift, 1 April 2026", "the admin key, as it happened", dm.TOTAL, m(dm.TOTAL),
                   f"{float(dm.TOTAL / tvl * 100):.0f}% of the vault", hot=True),
               '<div class="group t15">The same theft behind Bulkhead, modeled</div>']
    for what, x in rows:
        content.append(row(what, None, x, m(x), "half the vault" if x * 2 == tvl else share(x)))
    content.append('</div>')
    note = (f'Modeled, not replayed (<code>reference/drift_model.py</code>): Chainalysis\'s amounts per asset in an assumed ${float(tvl):.0f}M vault; '
            f'each bar is a share of it. The {freeze // 60}-minute freeze is an assumption (5 to 20 s on a local validator, not measured on mainnet). '
            'Default limits: 2% an hour, 5% a day.')
    return framed(theme, head, "".join(content), note, css)


# ------------------------------------------------------------------ attack
S1 = json.loads((HERE / "s1-run.json").read_text())
MONTHS = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split()


def attack(theme):
    rows, fz = S1["orders"], S1["freeze"]["at"]
    ordered = sum(r["amount"] for r in rows)
    paid = sum(r["instant"] for r in rows)
    queued = [r for r in rows if r["queued"]]
    assert all(r["queued"] == r["amount"] and not r["instant"] for r in queued), "a payout was split: say so in the figure"
    assert all(r["cancelled"] is not None for r in queued), "a queued payout was not cancelled: say so in the figure"
    cancelled = sum(r["queued"] for r in queued)
    left = S1["tvl"] - paid
    end = max(max(r["cancelled"] or r["confirmed"] for r in rows), fz)
    span = 5 * (int(end) // 5 + 1)
    y, mo, d = S1["recorded"].split("-")
    day = f"{int(d)} {MONTHS[int(mo) - 1]} {y}"
    mw, mh = 22, 60  # a mark's size
    x0, x1 = mw / 2, INNER - 16  # where the axis's first and last second sit
    X = lambda s: x0 + s / span * (x1 - x0)
    top = 14  # the freeze label's baseline
    base = top + 28 + 36 + mh  # the axis: under the two labels and the marks
    g = []
    for r in rows:
        x = X(r["sent"]) - mw / 2
        if r["instant"]:
            g.append(f'<rect class="mk" x="{x:.1f}" y="{base - mh}" width="{mw}" height="{mh}" rx="4" fill="var(--hot)"/>')
        else:
            g.append(f'<rect class="mk" x="{x + 1:.1f}" y="{base - mh + 1}" width="{mw - 2}" height="{mh - 2}" rx="3.5" fill="none" stroke="var(--fg2)" stroke-width="2"/>')
    g.append(f'<line x1="0" y1="{base + 1}" x2="{INNER}" y2="{base + 1}" stroke="var(--fg)" stroke-width="2"/>')
    for s in range(0, span + 1, 10):
        g.append(f'<line x1="{X(s):.1f}" y1="{base}" x2="{X(s):.1f}" y2="{base + 8}" stroke="var(--fg)" stroke-width="2"/>')
        anchor = ' text-anchor="middle"' if s else ""
        g.append(f'<text x="{X(s) if s else 0:.1f}" y="{base + 30}" class="tick"{anchor}>{s} s</text>')
    fx = X(fz)
    g.append(f'<line x1="{fx:.1f}" y1="0" x2="{fx:.1f}" y2="{base}" stroke="var(--fg)" stroke-width="2"/>')
    g.append(f'<text x="{fx + 12:.1f}" y="{top + 2}" class="lab">The guardian froze the protocol at {fz:.1f}&nbsp;s.</text>')
    g.append(f'<text x="{fx + 12:.1f}" y="{base - mh - 16}" class="sub">The other {len(queued)} were queued, and the guardian cancelled every&nbsp;one.</text>')
    g.append(f'<text x="0" y="{base - mh - 16}" class="lab hot">Paid</text>')
    css = """
  svg text { font-family: var(--ui); }
  .tick { font-size: 15px; fill: var(--fg2); }
  .lab { font-size: 17px; font-weight: 500; fill: var(--fg); }
  .sub { font-size: 15px; fill: var(--fg2); }
  .lab.hot { fill: var(--hot-ink); font-weight: 600; }
  .head em { color: var(--hot); }
  .tally { margin-top: 28px; }
  .tally em { font-style: normal; color: var(--hot); }"""
    head = f'The admin key ordered {n(ordered)} USDC. <em>It got&nbsp;{n(paid)}.</em>'
    content = (f'<svg width="{INNER}" height="{base + 36}" viewBox="0 0 {INNER} {base + 36}" aria-hidden="true">{"".join(g)}</svg>'
               f'<p class="fig tally"><em>Paid {n(paid)}.</em> Cancelled {n(cancelled)}. Still in the vault {n(left)}.</p>')
    note = (f'One run of <code>cloud/e2e/run.sh</code> on a local validator, {day}: a {n(S1["tvl"])} USDC vault, the Cloud guardian, and a thief with the admin key '
            f'ordering {len(rows)} payouts of {n(rows[0]["amount"])}. Each mark is a payout at the second it was ordered. '
            'Times and signatures: <code>docs/assets/src/s1-run.json</code>.')
    return framed(theme, head, content, note, css)


# ------------------------------------------------------------------ arch
def arch(theme):
    # One grid, in the content's own pixels. The ship is ship.mjs's drawing,
    # viewBox -4 -12 648 166; P maps a point of it onto the grid. The Vault is
    # named above its ship, as the site names its ships; guardians sit under the
    # keel and Floor under the protocol, on one last row.
    SX, SY, SHIP = 222, 66, 486
    S = SHIP / 648
    P = lambda vx, vy: (SX + (vx + 4) * S, SY + (vy + 12) * S)
    keel = P(0, 150)[1]
    stern = P(0, 0)[0]  # the hull's flat stern, from the deck down to y 100
    LX, RX = 176, 742  # where the left labels end; where the ways out begin
    NAME, SUB1, SUB2, T17 = 31, 25, 46, 24  # a Fraunces name; a Hanken 15 line under it, one or two; a Hanken 17 line
    dep, pro = 46, 122  # the depositor's and the protocol's tops
    gy = round(keel) + 54  # the last row: guardians under the keel, Floor under the protocol
    # the three ways out, evenly spaced and centred on the hull
    hs = [T17 + 21, T17 + 21, T17 + 42]
    gap = 12
    mid = (P(0, 40)[1] + keel) / 2
    top0 = mid - (sum(hs) + 2 * gap) / 2
    outs = [round(top0 + sum(hs[:k]) + k * gap) for k in range(3)]
    def bow(vy):  # the hull's outer bow edge at depth vy (ship.mjs HULL: from (640,40) via (622,78), (598,150) to (540,150))
        b = lambda t, a, c, d, e: (1 - t) ** 3 * a + 3 * (1 - t) ** 2 * t * c + 3 * (1 - t) * t * t * d + t ** 3 * e
        lo, hi = 0.0, 1.0
        for _ in range(50):
            m = (lo + hi) / 2
            lo, hi = (m, hi) if b(m, 40, 78, 150, 150) < vy else (lo, m)
        return P(b(lo, 640, 622, 598, 540) + 12, vy)  # 12 units (about 9 px) clear of the hull
    hot = "var(--hot)"
    wires = [
        arrow(LX, dep + 18, stern - 4, P(0, 58)[1]),                              # a depositor: tokens in
        arrow(LX, pro + 18, stern - 4, P(0, 92)[1], dashed=True),                 # the protocol: orders payouts
        arrow(*bow(44), RX - 12, outs[0] + hs[0] / 2),                            # own deposit: out at once
        arrow(*bow(84), RX - 12, outs[1] + hs[1] / 2),                            # within the limits
        arrow(*bow(128), RX - 12, outs[2] + hs[2] / 2, color=hot),                # above them: the queue
        arrow(500, gy - 6, 500, keel + 6, dashed=True),                           # guardians: the vault
        arrow(622, gy + 14, RX - 12, outs[2] + hs[2] - 6, dashed=True),           # guardians: the queue
        arrow(20, gy - 6, 20, pro + NAME + SUB2 + 8, dashed=True),                # Floor: the protocol's program
    ]
    css = f"""
  .plan > div {{ position: absolute; }}
  .who b {{ display: block; }}
  .who span {{ display: block; margin-top: 4px; }}
  .out {{ width: {INNER - RX}px; }}
  .out span {{ display: block; margin-top: 2px; }}
  .out.hot, .out.hot span {{ color: var(--hot-ink); }}
  .ship {{ left: {SX}px; top: {SY}px; width: {SHIP}px; padding: 0; animation: none; }}
  .ship svg {{ width: 100%; height: auto; }}
  .dark .hull, .dark .house {{ fill: var(--sea-ink); }}
  .dark .cell, .dark .port {{ fill: var(--sea); }}"""
    vault_x = round(P(236, 0)[0])  # over the open deck, clear of the deckhouse and the funnel
    content = f"""<div class="plan">
    <svg class="wires" width="{INNER}" height="1" style="position:absolute;left:0;top:0" aria-hidden="true">{"".join(wires)}</svg>
    <div class="who" style="left:{vault_x}px;top:0;width:260px"><b class="fig">The Vault</b><span class="t15">owns the token accounts</span></div>
    <div class="who" style="left:0;top:{dep}px;width:{LX - 12}px"><b class="fig">A depositor</b><span class="t15">puts money in</span></div>
    <div class="who" style="left:0;top:{pro}px;width:{LX - 12}px"><b class="fig">The protocol</b><span class="t15">its admin key orders payouts</span></div>
    <div class="ship"><svg id="vault" viewBox="-4 -12 648 166" aria-hidden="true"></svg></div>
    <div class="out t17" style="left:{RX}px;top:{outs[0]}px">Your own deposit<span class="t15">paid at once</span></div>
    <div class="out t17" style="left:{RX}px;top:{outs[1]}px">Within the limits<span class="t15">paid</span></div>
    <div class="out t17 hot" style="left:{RX}px;top:{outs[2]}px">Above that<span class="t15">waits at least six hours in public; a guardian can cancel it</span></div>
    <div class="who" style="left:486px;top:{gy}px;width:300px"><b class="fig">Guardians</b><span class="t15">can freeze, cancel and veto; can never pay</span></div>
    <div class="who" style="left:0;top:{gy}px;width:430px"><b class="fig">Floor</b><span class="t15">holds the protocol's upgrade key; new code waits 72&nbsp;hours</span></div>
  </div>"""
    note = ('Solid arrows move tokens. Dashed arrows carry authority (an order, a freeze, a cancel, a veto), never a payment. '
            'Loosening any limit waits 72 hours in public; tightening is instant.')
    js = f"""
  import {{ drawShip }} from "{SITE}/ship.mjs";
  drawShip(document.getElementById("vault"), true).set(Array.from({{ length: 50 }}, () => ({{ wet: 0, queued: false }})));"""
    head = 'The protocol decides who is paid. <em>Bulkhead decides how&nbsp;fast.</em>'
    return framed(theme, head, content, note, css, js)


# ------------------------------------------------------------------ flows
# The site's 380 days (cloud/site/data/flows.json, as below.mjs draws them): one dot a day,
# a day on which a payout would have waited in ember at twice the size.
NUM = {0: "No", 1: "One", 2: "Two", 3: "Three", 4: "Four", 5: "Five"}


def flows(theme):
    f = json.loads((ROOT / "cloud/site/data/flows.json").read_text())
    strict, loose = f["bounds"]["strict"], f["bounds"]["loose"]
    days, queued = f["days"], f["queued"]
    assert strict["queued"] == loose["queued"] == len(queued) and strict["refused"] == loose["refused"], "the two bounds differ: say both"
    delays = {q["delay_s"] for q in queued}
    assert len(delays) == 1, "the waits differ: say each"
    hours = int(next(iter(delays)) // 3600)
    waited = {q["date"] for q in queued}
    COLS = 38  # as the site's grid
    rows = -(-len(days) // COLS)
    cell = INNER / COLS
    r = cell * 0.31  # a day; a waited day is twice the size, as on the site
    g = []
    for i, d in enumerate(days):
        cx, cy = (i % COLS + 0.5) * cell, (i // COLS + 0.5) * cell
        if d[0] in waited:
            g.append(f'<circle class="mk" cx="{cx:.1f}" cy="{cy:.1f}" r="{2 * r:.1f}" fill="var(--hot)"/>')
        else:
            g.append(f'<circle cx="{cx:.1f}" cy="{cy:.1f}" r="{r:.1f}" fill="var(--dot)"/>')
    H = rows * cell
    day = lambda iso: f"{int(iso[8:10])} {MONTHS[int(iso[5:7]) - 1]} {iso[:4]}"
    short = lambda iso: f"{int(iso[8:10])} {MONTHS[int(iso[5:7]) - 1]}"
    wd = sorted(waited)
    word = {6: "six"}.get(hours, str(hours))
    refused = "None" if strict["refused"] == 0 else f"{strict['refused']:,}"
    css = """
  .light { --dot: var(--line); }
  .dark { --dot: rgba(243, 237, 226, 0.2); }
  .cap { margin-top: 14px; }
  .tally { margin-top: 22px; }"""
    head = f'{len(days)} days of a real exchange. <em>{NUM.get(len(queued), len(queued))} payouts&nbsp;waited.</em>'
    content = (f'<svg width="{INNER}" height="{H:.0f}" viewBox="0 0 {INNER} {H:.1f}" aria-hidden="true">{"".join(g)}</svg>'
               f'<p class="t15 cap">One dot a day, {day(days[0][0])} to {day(days[-1][0])}. In ember, the days a payout would have waited: '
               f'{" and ".join(short(x) for x in wd[:-1])}{" and " if len(wd) > 1 else ""}{day(wd[-1])}.</p>'
               f'<p class="fig tally">{strict["n_out"]:,} outflows. {len(queued)} would have waited {word}&nbsp;hours. '
               f'{refused} refused.</p>')
    note = (f'Replayed with <code>tools/calibrate.py</code> at the default limits: {f["source"]["records"]:,} transactions of one mainnet USDC custody account '
            f'(<code>{f["source"]["evidence"]}</code>), owned by an account of the program Phoenix\'s documentation gives as its Ember program id (reported).')
    return framed(theme, head, content, note, css)


FIGS = {"drift": drift, "attack": attack, "arch": arch, "flows": flows}

if __name__ == "__main__":
    OUT.mkdir(exist_ok=True)
    (OUT / "header.html").write_text(header())
    print("header.html", W, ASSETS / "header.png")
    for name, fn in FIGS.items():
        for theme in ("light", "dark"):
            (OUT / f"{name}-{theme}.html").write_text(fn(theme))
            print(f"{name}-{theme}.html", W, ASSETS / f"{name}-{theme}.png")
