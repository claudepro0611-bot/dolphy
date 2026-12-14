// Calendar-date helpers. Every business date in this app (sale date, stock
// movement date, expense date, "today" filters) means the shop's local day.
// Never derive one with toISOString().slice(0, 10): that is the UTC day, which
// in Tashkent (UTC+5) is still yesterday until 05:00.

export const APP_TIME_ZONE = 'Asia/Tashkent'

// YYYY-MM-DD in the browser's local time zone. Use on the client.
export function localYmd(date: Date = new Date()): string {
  const y = date.getFullYear()
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

// YYYY-MM-DD in Tashkent time. Use on the server, where the process runs in UTC.
export function tashkentYmd(date: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: APP_TIME_ZONE }).format(date)
}

/**
 * The shop's calendar day (YYYY-MM-DD) of a DB value: a bare `date` column is
 * returned as-is, a timestamptz (created_at, started_at...) is converted to its
 * Tashkent day. Use instead of value.slice(0, 10), which is the UTC day.
 */
export function businessDay(value: string): string {
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return value
  const d = new Date(value)
  if (Number.isNaN(d.getTime())) return value.slice(0, 10)
  return tashkentYmd(d)
}

const TIME_FMT = new Intl.DateTimeFormat('en-GB', {
  timeZone: APP_TIME_ZONE, hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
})

/** HH:MM:SS of a timestamptz in Tashkent time ('' when not a timestamp). */
export function tashkentTime(value: string): string {
  if (!value || /^\d{4}-\d{2}-\d{2}$/.test(value)) return ''
  const d = new Date(value)
  return Number.isNaN(d.getTime()) ? '' : TIME_FMT.format(d)
}

/**
 * [start, endExclusive) timestamps covering the Tashkent calendar days
 * from..to (YYYY-MM-DD), for filtering timestamptz columns in the query
 * instead of downloading every row and filtering in the browser.
 */
export function tashkentDayBounds(from: string, to: string): [string, string] {
  const [y, m, d] = to.split('-').map(Number)
  const next = new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10)
  return [`${from}T00:00:00+05:00`, `${next}T00:00:00+05:00`]
}

/** Applies tashkentDayBounds to a query on `column` (no-op when range is null). */
export function inDayRange<Q extends { gte: (c: string, v: string) => Q; lt: (c: string, v: string) => Q }>(
  query: Q, column: string, range: { from: string; to: string } | null,
): Q {
  if (!range) return query
  const [start, end] = tashkentDayBounds(range.from, range.to)
  return query.gte(column, start).lt(column, end)
}
