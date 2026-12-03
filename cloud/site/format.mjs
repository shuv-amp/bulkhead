// Amounts, prices, times and addresses as a person reads them. Money is a
// BigInt of base units from the chain to here; this file is the only place it
// becomes text, and it never goes through a float. Runs in Node and browsers.

export const DECIMALS = 6;

/** A BigInt (or a decimal string of one) as base units of `decimals`, every digit kept: 1234500000n -> "1,234.5". */
export function units(raw, decimals = DECIMALS) {
  const v = typeof raw === "bigint" ? raw : BigInt(raw);
  const neg = v < 0n;
  const a = neg ? -v : v;
  const unit = 10n ** BigInt(decimals);
  const whole = (a / unit).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const frac = decimals ? (a % unit).toString().padStart(decimals, "0").replace(/0+$/, "") : "";
  return `${neg ? "−" : ""}${whole}${frac ? `.${frac}` : ""}`;
}

/** USDC base units, with the unit: "1,234.5 USDC". */
export const usdc = (raw) => `${units(raw)} USDC`;

/** A signed amount with its sign always shown: "+12.5", "−3", "0". */
export function signed(raw, decimals = DECIMALS) {
  const v = BigInt(raw);
  return v > 0n ? `+${units(v, decimals)}` : units(v, decimals);
}

/** A price in USDC base units per unit: "$72.597195". */
export const price = (raw) => `$${units(raw)}`;

/** Lamports as SOL, every digit kept. */
export const sol = (lamports) => `${units(lamports, 9)} SOL`;

/**
 * A decimal a person typed, as base units of `decimals`: "12.5" -> 12500000n.
 * Refuses anything that is not a plain non-negative decimal with at most
 * `decimals` places (no exponent, no sign, no grouping): `{ value }` or `{ error }`.
 */
export function parseUnits(text, decimals = DECIMALS) {
  const s = String(text ?? "").trim();
  if (s === "") return { error: "Enter an amount." };
  const m = /^(\d*)(?:\.(\d*))?$/.exec(s);
  if (!m || (m[1] === "" && (m[2] ?? "") === "")) return { error: "Enter a number, like 250 or 12.5." };
  const frac = m[2] ?? "";
  if (frac.length > decimals) return { error: `At most ${decimals} digits after the point.` };
  const value = BigInt(m[1] || "0") * 10n ** BigInt(decimals) + BigInt(frac.padEnd(decimals, "0") || "0");
  return { value };
}

/** "6M2i…LcHB". */
export const short = (address) => (address && address.length > 12 ? `${address.slice(0, 4)}…${address.slice(-4)}` : String(address ?? ""));

/** Seconds as "45 s", "3 min", "6 h 2 min", "2 d 3 h". */
export function duration(seconds) {
  const s = Math.max(0, Math.round(Number(seconds)));
  if (s < 60) return `${s} s`;
  if (s < 3600) return `${Math.round(s / 60)} min`;
  if (s < 86_400) {
    const h = Math.floor(s / 3600);
    const m = Math.round((s % 3600) / 60);
    return m ? `${h} h ${m} min` : `${h} h`;
  }
  const d = Math.floor(s / 86_400);
  const h = Math.round((s % 86_400) / 3600);
  return h ? `${d} d ${h} h` : `${d} d`;
}

/** Milliseconds as "320 ms" or "1.8 s" (one decimal, from integers). */
export function millis(ms) {
  const v = Math.round(Number(ms));
  if (Math.abs(v) < 1000) return `${v} ms`;
  const tenths = Math.round(v / 100);
  return `${Math.trunc(tenths / 10)}.${Math.abs(tenths % 10)} s`;
}

/** A unix time as a local clock time, with the date when it is not today: "14:02:11" or "4 Dec, 14:02". */
export function clock(unixS, nowMs = Date.now()) {
  const d = new Date(Number(unixS) * 1000);
  const today = new Date(nowMs);
  const sameDay = d.toDateString() === today.toDateString();
  const hm = d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", second: sameDay ? "2-digit" : undefined, hour12: false });
  return sameDay ? hm : `${d.toLocaleDateString(undefined, { day: "numeric", month: "short" })}, ${hm}`;
}

/** Basis points as a percentage: 200 -> "2%", 250 -> "2.5%". */
export function percent(bps) {
  const b = Number(bps);
  return `${Math.trunc(b / 100)}${b % 100 ? `.${String(b % 100).padStart(2, "0").replace(/0+$/, "")}` : ""}%`;
}

/** A unix time as UTC, the way the drawings caption it: "14:02:31 UTC" (with `seconds` false, "14:02 UTC"). */
export function utc(unixS, { seconds = true } = {}) {
  const d = new Date(Number(unixS) * 1000);
  const p = (n) => String(n).padStart(2, "0");
  return `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}${seconds ? `:${p(d.getUTCSeconds())}` : ""} UTC`;
}

/** A unix time as a UTC date in capitals: "3 DEC 2026". */
export function utcDate(unixS) {
  const d = new Date(Number(unixS) * 1000);
  return `${d.getUTCDate()} ${["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"][d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

/** An amount split for a ledger figure: the whole units, and the fraction (".173106", or "" when whole). */
export function splitUnits(raw, decimals = DECIMALS) {
  const t = units(raw, decimals);
  const i = t.indexOf(".");
  return i < 0 ? [t, ""] : [t.slice(0, i), t.slice(i)];
}

/** A whole number with thousands separators: 528779116n -> "528,779,116". */
export const grouped = (n) => BigInt(n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");

/**
 * An amount as a person reads it: at most `places` decimals, rounded half up,
 * no trailing ".00": 462985975n -> "462.99", 1000000000n -> "1,000".
 */
export function money(raw, decimals = DECIMALS, places = 2) {
  const v = typeof raw === "bigint" ? raw : BigInt(raw);
  const neg = v < 0n;
  const a = neg ? -v : v;
  const unit = 10n ** BigInt(decimals - places);
  const r = (a + unit / 2n) / unit; // in hundredths
  const p = 10n ** BigInt(places);
  const whole = (r / p).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const frac = (r % p).toString().padStart(places, "0");
  return `${neg && r > 0n ? "−" : ""}${whole}${/^0+$/.test(frac) ? "" : `.${frac}`}`;
}

/** USDC with two decimals at most: "462.99 USDC". */
export const usdc2 = (raw) => `${money(raw)} USDC`;

/** A price in dollars, always two decimals: "$72.60". */
export function dollars(raw) {
  const v = BigInt(raw);
  const c = (v + 5_000n) / 10_000n; // cents
  return `$${(c / 100n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",")}.${(c % 100n).toString().padStart(2, "0")}`;
}

/** Lamports as SOL with two decimals: "0.04 SOL". */
export const sol2 = (lamports) => `${money(lamports, 9)} SOL`;
