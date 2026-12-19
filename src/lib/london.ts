/** Europe/London calendar helpers (pure; used on the server and in the browser). */

const londonParts = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/London',
  year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});

function parts(ms: number) {
  const p: Record<string, string> = Object.fromEntries(londonParts.formatToParts(ms).map((x) => [x.type, x.value]));
  const n = (k: string) => Number(p[k] ?? 0);
  return { y: n('year'), m: n('month'), d: n('day'), h: n('hour'), min: n('minute'), s: n('second') };
}

/** [year, month (1-12), day] of a YYYY-MM-DD string. */
function ymd(day: string): [number, number, number] {
  const [y = 1970, m = 1, d = 1] = day.split('-').map(Number);
  return [y, m, d];
}

/** London's offset from UTC at an instant, in ms (0 in winter, 3,600,000 in summer). */
function offsetAt(ms: number): number {
  const p = parts(ms);
  return Date.UTC(p.y, p.m - 1, p.d, p.h, p.min, p.s) - Math.floor(ms / 1000) * 1000;
}

/** YYYY-MM-DD of the London day containing ms. */
export function londonDay(ms: number): string {
  const p = parts(ms);
  return `${p.y}-${String(p.m).padStart(2, '0')}-${String(p.d).padStart(2, '0')}`;
}

/** Epoch ms of London midnight for a YYYY-MM-DD day. (UK clocks never change at midnight.) */
export function londonMidnight(day: string): number {
  const [y, m, d] = ymd(day);
  const utcMidnight = Date.UTC(y, m - 1, d);
  return utcMidnight - offsetAt(utcMidnight - offsetAt(utcMidnight));
}

/** The London day after the given one. */
export function nextLondonDay(day: string): string {
  const [y, m, d] = ymd(day);
  return new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
}

/** Epoch ms of a London wall-clock time, e.g. ('2026-12-20', '13:00'). Handles clock changes. */
export function londonTime(day: string, time: string): number {
  const [y, m, d] = ymd(day);
  const [h = 0, mi = 0] = time.split(':').map(Number);
  const utc = Date.UTC(y, m - 1, d, h, mi);
  return utc - offsetAt(utc - offsetAt(utc));
}

/** HH:MM in London for an instant. */
export function londonHHMM(ms: number): string {
  const p = parts(ms);
  return `${String(p.h).padStart(2, '0')}:${String(p.min).padStart(2, '0')}`;
}
