// Two-digit firm code (10..98) added to the transfer amount so the admin can
// tell which firm paid from the bank notification alone. Stable per firm.
export function billingCode(companyId: string): number {
  const hex = companyId.replace(/-/g, '').slice(0, 8)
  const n = parseInt(hex, 16)
  return Number.isFinite(n) ? (n % 89) + 10 : 0
}
