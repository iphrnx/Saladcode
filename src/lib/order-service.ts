export type ServiceBlocker = { id: string; updatedAt: string; status?: string; quantity?: number }
export type SessionService = { orderCount: number; unservedOrders: ServiceBlocker[] }
type ServiceOrder = { id: string; status: string; updatedAt?: string | null }

// Date.parse truncates Postgres' microseconds. Compare the remaining digits
// when both persisted versions fall in the same millisecond.
export function isNewerOrderVersion(incoming: string | null | undefined, current: string | null | undefined) {
  const next = Date.parse(incoming ?? '')
  const prev = Date.parse(current ?? '')
  if (!Number.isFinite(next)) return !Number.isFinite(prev)
  if (!Number.isFinite(prev) || next !== prev) return !Number.isFinite(prev) || next > prev
  const fraction = (ts: string | null | undefined) => (ts?.match(/\.(\d+)(?:Z|[+-])/i)?.[1] ?? '').padEnd(6, '0').slice(3, 6)
  return fraction(incoming) > fraction(current)
}

const inactive = (status: string) => status === 'CANCELLED' || status === 'REJECTED'
const served = (status: string) => status === 'SERVED' || status === 'COMPLETED'

/** Display only: never use this summary to authorize collection. */
export function sessionServiceLabel(summary: SessionService | undefined, orders: readonly (ServiceOrder & { items: readonly { status?: string | null; quantity: number }[] })[], complete: boolean) {
  if (complete) return 'Service Complete'
  const blockers = new Map(summary?.unservedOrders.map(row => [row.id, row]))
  let orderCount = summary?.orderCount ?? orders.filter(o => !inactive(o.status)).length
  for (const order of orders) {
    const previous = blockers.get(order.id)
    if (previous && !isNewerOrderVersion(order.updatedAt, previous.updatedAt) && previous.status) continue
    if (inactive(order.status) || served(order.status)) {
      if (blockers.delete(order.id) && inactive(order.status)) orderCount--
    } else {
      blockers.set(order.id, { id: order.id, updatedAt: order.updatedAt ?? '', status: order.status,
        quantity: order.items.reduce((n, item) => n + (inactive(item.status ?? '') || served(item.status ?? '') ? 0 : item.quantity), 0) })
    }
  }
  const remaining = [...blockers.values()]
  if (remaining.length && remaining.every(o => o.status === 'PENDING_ACTIVATION') && orderCount <= remaining.length) return 'Awaiting Acceptance'
  if (remaining.length && remaining.every(o => o.status === 'PREPARING')) return 'Preparing'
  if (remaining.length && remaining.every(o => o.status === 'READY')) return 'Ready to Serve'
  const quantity = remaining.reduce((n, o) => n + (o.status === 'PENDING_ACTIVATION' ? 0 : o.quantity ?? 0), 0)
  return quantity ? `${quantity} to Serve` : orderCount > 0 || remaining.length ? 'Service Pending' : 'No Items to Serve'
}

/** A confirmed new order blocks immediately; a newer confirmed terminal row may clear a known blocker. */
export function serviceIsComplete(summary: SessionService, orders: readonly ServiceOrder[]) {
  const byId = new Map(orders.map(order => [order.id, order]))
  let remainingOrders = summary.orderCount
  if (orders.some(order => !inactive(order.status) && !served(order.status))) return false
  for (const blocker of summary.unservedOrders) {
    const order = byId.get(blocker.id)
    if (!order?.updatedAt || !Number.isFinite(Date.parse(order.updatedAt)) || !isNewerOrderVersion(order.updatedAt, blocker.updatedAt)) return false
    if (inactive(order.status)) remainingOrders--
  }
  return remainingOrders > 0 || orders.some(order => served(order.status))
}

/** Publish the newest view of each order without dropping older floor-only orders. */
export function mergeFloorOrders<F extends { id: string; updated_at?: string }, W extends { id: string; updatedAt?: string }>(
  floor: readonly F[], workspace: readonly W[],
): (F | W)[] {
  const rows = new Map<string, F | W>(floor.map(order => [order.id, order]))
  for (const order of workspace) {
    const current = rows.get(order.id) as F | undefined
    if (!current || isNewerOrderVersion(order.updatedAt, current.updated_at)) rows.set(order.id, order)
  }
  return [...rows.values()]
}
