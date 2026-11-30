/**
 * Calendar-month pro-rata for recurring services.
 *
 * Same rule Veyla uses for group billing (GB9): split the stub period into
 * month segments; a segment covering the whole month is the full monthly
 * price, a partial month is days / days-in-month × price. Yearly services are
 * never pro-rated — they bill in full on the first regular invoice.
 *
 * Pure module (no server-only): the plan page previews the amount with it
 * before staff confirm.
 */

export interface ProRataSegment {
  from: string;
  to: string;
  days: number;
  daysInMonth: number;
  amount: number;
}

export interface ProRataResult {
  /** Rounded to cents. */
  amount: number;
  /** Inclusive day count of the whole stub. */
  days: number;
  segments: ProRataSegment[];
}

const ISO = /^\d{4}-\d{2}-\d{2}$/;

export function isISODate(v: unknown): v is string {
  return typeof v === "string" && ISO.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`));
}

function parts(iso: string): { y: number; m: number; d: number } {
  const [y, m, d] = iso.split("-").map(Number);
  return { y, m, d };
}

function toISO(y: number, m: number, d: number): string {
  return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

/** m is 1–12. */
export function daysInMonth(y: number, m: number): number {
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

export function addDaysISO(iso: string, n: number): string {
  const { y, m, d } = parts(iso);
  const t = new Date(Date.UTC(y, m - 1, d + n));
  return toISO(t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate());
}

export function daysInclusive(from: string, to: string): number {
  const a = parts(from);
  const b = parts(to);
  return Math.round((Date.UTC(b.y, b.m - 1, b.d) - Date.UTC(a.y, a.m - 1, a.d)) / 86_400_000) + 1;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Pro-rata a monthly amount over [from, to] inclusive. Returns zero for an
 * empty or inverted range so callers can skip the stub without special-casing.
 */
export function proRataMonthly(monthlyAmount: number, from: string, to: string): ProRataResult {
  if (!isISODate(from) || !isISODate(to) || from > to || !(monthlyAmount > 0)) {
    return { amount: 0, days: 0, segments: [] };
  }
  const end = parts(to);
  let cur = parts(from);
  const segments: ProRataSegment[] = [];
  let total = 0;
  for (let guard = 0; guard < 240; guard++) {
    const dim = daysInMonth(cur.y, cur.m);
    const last = cur.y === end.y && cur.m === end.m;
    const endDay = last ? end.d : dim;
    const days = endDay - cur.d + 1;
    const amount = days >= dim ? monthlyAmount : (monthlyAmount * days) / dim;
    segments.push({ from: toISO(cur.y, cur.m, cur.d), to: toISO(cur.y, cur.m, endDay), days, daysInMonth: dim, amount: round2(amount) });
    total += amount;
    if (last) break;
    cur = cur.m === 12 ? { y: cur.y + 1, m: 1, d: 1 } : { y: cur.y, m: cur.m + 1, d: 1 };
  }
  return { amount: round2(total), days: daysInclusive(from, to), segments };
}

/** "19 Sep 2026" — date-only, no timezone drift. */
export function fmtAUDate(iso: string): string {
  const { y, m, d } = parts(iso);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString("en-AU", {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  });
}
