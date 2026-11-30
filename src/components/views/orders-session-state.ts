export type ConfirmedRefund = { status: 'CONFIRMED'; amount: number; refundNumber: string }
export type PendingRefund = { status: 'PENDING_CONFIRMATION'; amount: number; attemptKey?: string }
export type IssuedCheck = {
  checkId: string
  status: string
  invoiceNumber: string | null
  invoiceDate?: string
  closedAt?: string
  refund?: ConfirmedRefund | PendingRefund | null
  totals: { total: number; paid: number; subtotal: number; tax: number; serviceCharge: number; discount: number }
  payments: { status: string; amount: number; method: string; createdAt: string }[]
}

export function sessionFinancialState(sitting: {
  orders: readonly { status: string }[]; paidOff: boolean; paid: number | null;
  total: number; due: number | null; historicalTotal: number
}, issued?: IssuedCheck) {
  if (issued?.refund?.status === 'CONFIRMED') return { badge: 'Refunded', label: 'Refunded', amount: issued.refund.amount, total: issued.totals.total } as const
  if (sitting.paidOff) return { badge: 'Paid', label: 'Paid', amount: issued?.totals.paid ?? sitting.paid, total: issued?.totals.total ?? sitting.total } as const
  if (sitting.orders.length > 0 && sitting.orders.every(order => order.status === 'CANCELLED')) {
    return { badge: 'Cancelled', label: 'Due', amount: 0, total: sitting.historicalTotal } as const
  }
  return { badge: 'Due', label: 'Due', amount: sitting.due, total: sitting.total } as const
}

export function canStartSessionRefund(issued: IssuedCheck | undefined, independentEnded: boolean) {
  if (!independentEnded || !issued || issued.status !== 'PAID' || !issued.invoiceNumber || !issued.invoiceDate || !issued.closedAt ||
    issued.refund !== null || issued.payments.length !== 1) return false
  const payment = issued.payments[0]
  return payment.status === 'SUCCEEDED' && ['CASH', 'UPI', 'CARD'].includes(payment.method) &&
    payment.amount > 0 && payment.amount === issued.totals.total && issued.totals.paid === issued.totals.total
}
