// Motion is the water, the door and the figures (site-design.md §4). Every
// animation runs on requestAnimationFrame, stops off-screen, and with
// prefers-reduced-motion every state appears at once.

export const reduced = () => globalThis.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
export const easeOut = (k) => 1 - (1 - k) ** 3;
export const easeInOut = (k) => (k < 0.5 ? 4 * k * k * k : 1 - (-2 * k + 2) ** 3 / 2);

/** Runs `frame(k)` with k from 0 to 1 over `ms`; resolves at the end. Reduced motion: one frame at 1. */
export function tween(ms, frame, ease = easeOut) {
  return new Promise((resolve) => {
    if (reduced() || ms <= 0) {
      frame(1);
      resolve();
      return;
    }
    const t0 = performance.now();
    const step = (now) => {
      const k = Math.min(1, (now - t0) / ms);
      frame(ease(k));
      if (k < 1) requestAnimationFrame(step);
      else resolve();
    };
    requestAnimationFrame(step);
  });
}

const rolling = new WeakMap();

/**
 * Rolls the figure in `el` to `value` (a BigInt) over 400 ms: intermediate
 * values are whole units, the last frame is `format(value)` exactly. The
 * first value appears at once (no roll from a dash).
 */
export function roll(el, value, format, { ms = 400, unit = 1_000_000n } = {}) {
  if (!el) return;
  const to = BigInt(value);
  const prev = rolling.get(el);
  const from = prev?.to;
  rolling.set(el, { to });
  if (from === undefined || from === to || reduced()) {
    el.textContent = format(to);
    return;
  }
  const token = {};
  rolling.get(el).token = token;
  tween(ms, (k) => {
    if (rolling.get(el)?.token !== token) return;
    if (k >= 1) {
      el.textContent = format(to);
      return;
    }
    const v = from + ((to - from) * BigInt(Math.round(k * 1000))) / 1000n;
    el.textContent = format((v / unit) * unit);
  });
}

/** Calls `fn(dtMs)` every frame while `el` is on screen and `active()` holds. */
export function whileVisible(el, active, fn) {
  let on = false;
  let raf = 0;
  let last = 0;
  const loop = (now) => {
    if (!on || !active()) {
      raf = 0;
      return;
    }
    fn(last ? now - last : 16);
    last = now;
    raf = requestAnimationFrame(loop);
  };
  const io = new IntersectionObserver((es) => {
    on = es.some((e) => e.isIntersecting);
    if (on && !raf && !reduced()) {
      last = 0;
      raf = requestAnimationFrame(loop);
    }
  });
  io.observe(el);
  return { kick: () => { if (on && !raf && !reduced()) { last = 0; raf = requestAnimationFrame(loop); } } };
}

/** Captions and headlines rise 12px and fade in once, when their plate enters. */
export function riseOnEnter(root = document) {
  const els = [...root.querySelectorAll(".rise")];
  if (reduced() || !globalThis.IntersectionObserver) {
    for (const e of els) e.classList.add("in");
    return;
  }
  const io = new IntersectionObserver((es) => {
    for (const e of es) if (e.isIntersecting) {
      e.target.classList.add("in");
      io.unobserve(e.target);
    }
  }, { threshold: 0.15 });
  for (const e of els) io.observe(e);
}

/** Types `str` into `el` (the freeze's label), 22 ms a character. */
export function typeIn(el, str, msPerChar = 22) {
  if (reduced()) {
    el.textContent = str;
    return Promise.resolve();
  }
  return tween(str.length * msPerChar, (k) => {
    el.textContent = str.slice(0, Math.round(k * str.length));
  }, (k) => k);
}
