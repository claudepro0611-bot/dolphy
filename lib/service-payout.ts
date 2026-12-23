// "Sotuvda xizmat" module: the executor's payout is booked as an expense in
// this category, equal to the service amount the customer paid on the cheque.
// The service amount is in the sale total (Jami daromad) but not in the goods
// lines, so profit figures leave the payout out: a service nets to 0 and the
// payout still shows in the expense list and the kassa.
export const SERVICE_PAYOUT_CATEGORY = 'Xizmat ijrochisi'

/** Row of expenses selected with `expense_categories(name)`. */
export type ExpenseWithCategory = { expense_categories?: { name: string | null } | { name: string | null }[] | null }

export function isServicePayout(row: ExpenseWithCategory): boolean {
  const c = row.expense_categories
  const name = Array.isArray(c) ? c[0]?.name : c?.name
  return name === SERVICE_PAYOUT_CATEGORY
}
