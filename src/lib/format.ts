export function fmtW(w: number): string {
  const a = Math.abs(w);
  if (a >= 1000) return `${(w / 1000).toFixed(2)} kW`;
  return `${Math.round(w)} W`;
}

export function fmtKwh(v: number): string {
  return `${v.toFixed(1)} kWh`;
}

export function fmtAgo(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h} h ago`;
  return `${Math.round(h / 24)} days ago`;
}

const timeFmt = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', hour: '2-digit', minute: '2-digit' });
const dayFmt = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', day: 'numeric', month: 'short' });

/** HH:MM in UK time. */
export function fmtTime(ms: number): string {
  return timeFmt.format(ms);
}

/** "14:30" today, "Yesterday 14:30", else "18 Dec 14:30" (UK time). */
export function fmtWhen(ms: number, now = Date.now()): string {
  const d = dayFmt.format(ms);
  if (d === dayFmt.format(now)) return fmtTime(ms);
  if (d === dayFmt.format(now - 86_400_000)) return `Yesterday ${fmtTime(ms)}`;
  return `${d} ${fmtTime(ms)}`;
}
