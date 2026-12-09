/** Helpers for Telegram HTML messages (parse_mode: HTML). */

export const esc = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** 50790 → "50,790.0";  null → "—" */
export function num(v: number | null | undefined, digits = 1): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  return v.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

/** Signed dollars: +$1.23 / -$0.40 */
export const money = (v: number): string => `${v < 0 ? '-' : '+'}$${Math.abs(v).toFixed(2)}`;

/** "10 Dec, 17:30 IST" */
export function ist(d: Date | number | string): string {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(new Date(d));
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  return `${get('day')} ${get('month')}, ${get('hour')}:${get('minute')} IST`;
}

/** "3h 20m", "2d 4h", "15m" */
export function duration(fromIso: string, toIso: string): string {
  const min = Math.max(0, Math.round((Date.parse(toIso) - Date.parse(fromIso)) / 60_000));
  const d = Math.floor(min / 1440);
  const h = Math.floor((min % 1440) / 60);
  const m = min % 60;
  if (d) return `${d}d ${h}h`;
  if (h) return `${h}h ${m}m`;
  return `${m}m`;
}

/** Aligned "label  value" rows in a monospace block. An empty label continues the row above. */
export function rows(items: [string, string][]): string {
  const w = Math.max(...items.map(([k]) => k.length));
  return `<pre>${items.map(([k, v]) => `${esc(k.padEnd(w))}  ${esc(v)}`).join('\n')}</pre>`;
}
