// Every date in the UI is shown as dd.mm.yyyy in Tashkent time (UTC+5),
// regardless of the browser's time zone.
const TZ = 'Asia/Tashkent'
const DATE_PARTS = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, day: '2-digit', month: '2-digit', year: 'numeric' })
const TIME_PARTS = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })

function parts(fmt: Intl.DateTimeFormat, date: Date): Record<string, string> {
  const out: Record<string, string> = {}
  for (const p of fmt.formatToParts(date)) out[p.type] = p.value
  return out
}

export function formatUZS(amount: number): string {
  return new Intl.NumberFormat('ru-RU').format(amount) + ' UZS'
}

export function formatShortUZS(amount: number): string {
  if (amount >= 1_000_000) return `${(amount / 1_000_000).toFixed(1)}M`
  if (amount >= 1_000) return `${(amount / 1_000).toFixed(0)}K`
  return String(amount)
}

export function formatDate(dateStr: string): string {
  // A bare calendar date (YYYY-MM-DD, a Postgres date column) is already the
  // shop's day: print it as-is instead of shifting it through a time zone.
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr)
  if (m) return `${m[3]}.${m[2]}.${m[1]}`
  const date = new Date(dateStr)
  if (Number.isNaN(date.getTime())) return dateStr
  const d = parts(DATE_PARTS, date)
  return `${d.day}.${d.month}.${d.year}`
}

export function formatDateTime(dateStr: string): string {
  const date = new Date(dateStr)
  if (Number.isNaN(date.getTime())) return dateStr
  const d = parts(DATE_PARTS, date)
  const t = parts(TIME_PARTS, date)
  return `${d.day}.${d.month}.${d.year} ${t.hour}:${t.minute}`
}

export function formatDuration(startIso: string, endIso?: string | null): string {
  const start = new Date(startIso).getTime()
  const end = endIso ? new Date(endIso).getTime() : Date.now()
  const totalSeconds = Math.max(0, Math.floor((end - start) / 1000))
  const hours = Math.floor(totalSeconds / 3600)
  const minutes = Math.floor((totalSeconds % 3600) / 60)
  const seconds = totalSeconds % 60
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
}

/** Formats a requests.ticket_number as "#001", "#002", etc. (zero-padded to
 * at least 3 digits - see 20260806000002_murojat_chat_history.sql). */
export function formatTicketNumber(n: number): string {
  return `#${String(n).padStart(3, '0')}`
}

/**
 * Uzbek numbers saved in one form: "901112233" / "90 111 22 33" /
 * "998901112233" -> "+998901112233". Anything else (foreign, short) is kept
 * as typed.
 */
export function normalizeUzPhone(phone: string): string {
  const raw = phone.trim()
  const d = raw.replace(/\D/g, '')
  if (d.length === 9 && !raw.startsWith('+')) return `+998${d}`
  if (d.length === 12 && d.startsWith('998')) return `+${d}`
  return raw
}

export function formatPhone(phone: string): string {
  let d = phone.replace(/\D/g, '')
  if (d.length === 9 && !phone.trim().startsWith('+')) d = `998${d}`
  if (d.length === 12) {
    return `+${d.slice(0, 3)} ${d.slice(3, 5)} ${d.slice(5, 8)}-${d.slice(8, 10)}-${d.slice(10, 12)}`
  }
  return phone
}

export function getStatusColor(status: string): string {
  switch (status) {
    case 'VIP': return 'bg-purple-100 text-purple-700'
    case 'Regular': return 'bg-blue-100 text-blue-700'
    case 'New': return 'bg-green-100 text-green-700'
    case 'paid': return 'bg-green-100 text-green-700'
    case 'pending': return 'bg-yellow-100 text-yellow-700'
    case 'overdue': return 'bg-red-100 text-red-700'
    case 'active': return 'bg-green-100 text-green-700'
    case 'inactive': return 'bg-gray-100 text-gray-600'
    case 'ended': return 'bg-red-100 text-red-700'
    case 'completed': return 'bg-green-100 text-green-700'
    case 'cancelled': return 'bg-red-100 text-red-700'
    case 'new': return 'bg-blue-100 text-blue-700'
    case 'in-progress': return 'bg-yellow-100 text-yellow-700'
    case 'resolved': return 'bg-green-100 text-green-700'
    case 'expired': return 'bg-red-100 text-red-700'
    default: return 'bg-gray-100 text-gray-600'
  }
}

export function getPriorityColor(priority: string): string {
  switch (priority) {
    case 'high': return 'bg-red-100 text-red-700'
    case 'medium': return 'bg-yellow-100 text-yellow-700'
    case 'low': return 'bg-green-100 text-green-700'
    default: return 'bg-gray-100 text-gray-600'
  }
}

export function getStatusLabel(status: string): string {
  const labels: Record<string, string> = {
    VIP: 'VIP', Regular: 'Regular', New: 'Yangi',
    paid: "To'langan", pending: 'Kutilmoqda', overdue: "Muddati o'tgan",
    active: 'Faol', inactive: 'Nofaol', ended: 'Tugagan',
    completed: 'Bajarildi', cancelled: 'Bekor', new: 'Yangi',
    'in-progress': 'Jarayonda', resolved: 'Hal etildi', expired: 'Muddati o\'tgan',
    in: 'Kirim', out: 'Chiqim',
    complaint: 'Shikoyat', inquiry: "So'rov", return: 'Qaytarish',
    high: 'Yuqori', medium: "O'rta", low: 'Past',
  }
  return labels[status] ?? status
}
