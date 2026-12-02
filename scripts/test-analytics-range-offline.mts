/** Exercise date validation on the actual Analytics handler without a network. */
import assert from 'node:assert/strict'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import { restaurantRefundReportRows } from '../src/components/views/analytics/types'

const mocks: Record<string, string> = {
  serve: 'export const serve = handler => fixture.route = handler',
  auth: 'export const guard = () => ({ ok: true, session: { tenantId: "fixture" } })',
  db: 'export const admin = () => fixture.db',
  plans: 'export const resolvePlan = () => ({ isPaid: true }); export const checkFeature = () => ({ ok: true })',
}
const bundle = await build({
  entryPoints: ['supabase/functions/analytics/index.ts'],
  bundle: true,
  write: false,
  plugins: [{ name: 'analytics-test-fixtures', setup(plugin) {
    plugin.onResolve({ filter: /^https:\/\/deno\.land\// }, () => ({ path: 'serve', namespace: 'fixture' }))
    plugin.onResolve({ filter: /^\.\.\/_shared\/(auth|db|plans)\.ts$/ }, ({ path }) => ({ path: path.split('/').at(-1)!.slice(0, -3), namespace: 'fixture' }))
    plugin.onLoad({ filter: /.*/, namespace: 'fixture' }, ({ path }) => ({ contents: mocks[path] }))
  } }],
})
type Row = Record<string, unknown>
const order = (id: string, at: string, total: number, payment_method: string, location_id = 'east'): Row => ({
  id, tenant_id: 'fixture', order_type: 'DELIVERY', status: 'COMPLETED', payment_status: 'PAID',
  paid_at: at, completed_at: '2026-11-26T21:00:00Z', created_at: '2026-11-26T19:00:00Z',
  total, items_total: total, payment_method, location_id, items: [],
})
const orders = [
  order('previous', '2026-11-27T18:29:59.999Z', 30, 'CARD'),
  order('midnight', '2026-11-27T18:30:00.000Z', 100, 'CASH'),
  order('same-day', '2026-11-28T18:29:59.999Z', 50, 'UPI'),
  order('other-location', '2026-11-28T00:30:00.000Z', 80, 'CARD', 'west'),
  order('next-midnight', '2026-11-28T18:30:00.000Z', 98, 'CARD'),
  { ...order('cancelled', '2026-11-28T12:00:00.000Z', 99, 'UPI'), status: 'CANCELLED' },
  { ...order('refund', '2026-11-27T12:00:00.000Z', 20, 'UPI'), payment_status: 'REFUNDED', reversed_at: '2026-11-28T10:00:00.000Z' },
  { ...order('unknown-refund', '2026-11-27T12:00:00.000Z', 99, 'UPI'), payment_status: 'REFUNDED' },
]
const refundRows = [
  { tenant_id: 'fixture', check_id: 'cash-check', method: 'CASH', amount: 100, tax: 5, location_id: 'east', returned_at: '2026-11-29T08:00:00.000Z' },
  { tenant_id: 'fixture', check_id: 'card-check', method: 'CARD', amount: 80, tax: 4, location_id: 'west', returned_at: '2026-11-28T10:00:00.000Z' },
  { tenant_id: 'fixture', check_id: 'pending-check', method: 'UPI', amount: 50, tax: 2, location_id: 'east', returned_at: null },
  { tenant_id: 'other-tenant', check_id: 'other-check', method: 'CASH', amount: 222, tax: 20, location_id: 'east', returned_at: '2026-11-28T11:00:00.000Z' },
]
const checks: Row[] = []
const payments: Row[] = []
let reporting = false
const fixture = {
  route: null as null | ((req: Request) => Promise<Response>),
  db: { from(table: string) {
    if (!reporting) assert.equal(table, 'settings', 'invalid dates should be rejected before loading analytics')
    let rows: Row[] = table === 'orders' ? orders.slice() : table === 'restaurant_check_refunds' ? refundRows.slice()
      : table === 'table_checks' ? checks.slice() : table === 'check_payments' ? payments.slice() : []
    const q = {
      select: () => q, order: () => q, limit: () => q,
      eq: (key: string, value: unknown) => { rows = rows.filter(row => row[key] === value); return q },
      neq: (key: string, value: unknown) => { rows = rows.filter(row => row[key] !== value); return q },
      is: (key: string, value: unknown) => { rows = rows.filter(row => (row[key] ?? null) === value); return q },
      in: (key: string, values: unknown[]) => { rows = rows.filter(row => values.includes(row[key])); return q },
      gte: (key: string, value: string) => { rows = rows.filter(row => typeof row[key] === 'string' && new Date(String(row[key])) >= new Date(value)); return q },
      lt: (key: string, value: string) => { rows = rows.filter(row => typeof row[key] === 'string' && new Date(String(row[key])) < new Date(value)); return q },
      range: async (from: number, to: number) => ({ data: rows.slice(from, to + 1) }),
      maybeSingle: async () => ({ data: { value: 'Asia/Kolkata' } }),
      then: (resolve: (result: { data: Row[] }) => unknown) => resolve({ data: rows }),
    }
    return q
  } },
}
runInNewContext(bundle.outputFiles[0].text, { fixture, Request, Response, Headers, URL, console, Deno: { env: { get: () => undefined } } })
assert.ok(fixture.route)
for (const query of ['days=invalid', 'days=7extra', 'from=2026-02-30&to=2026-03-02', 'from=2024-01-01&to=2026-01-01']) {
  const result = await fixture.route(new Request(`http://127.0.0.1/analytics?${query}`))
  assert.equal(result.status, 400, query)
  assert.match((await result.json()).error, /valid date range/)
  console.log(`PASS controlled date validation: ${query}`)
}

reporting = true
const range = '/analytics?from=2026-11-28&to=2026-11-28'
const response = await fixture.route(new Request(`http://127.0.0.1${range}`))
assert.equal(response.status, 200)
const data = await response.json()
assert.equal(data.totalRevenue, 230)
assert.equal(data.totalOrders, 3)
assert.equal(data.previousPeriod.totalRevenue, 30)
assert.equal(data.paymentMethods.cash.amount, 100)
assert.equal(data.paymentMethods.upi.amount, 50)
assert.equal(data.paymentMethods.card.amount, 80)
assert.equal(data.paymentMethods.upi.refunds, 20)
assert.equal(data.paymentMethods.card.refunds, 80)
assert.equal(data.paymentMethods.totalNet, 130)
assert.equal(data.restaurantRefundTotal, 80)
assert.equal(data.netRevenueAfterRestaurantRefunds, 150)
assert.equal(data.restaurantRefundTax, 4)
assert.equal(data.taxAfterRestaurantRefunds, -4)
assert.equal(data.discountsAndRefunds.refundCount, 2)
assert.deepEqual(restaurantRefundReportRows(data).map(([, amount]) => amount), [80, 150, 4, -4])
const filtered = await (await fixture.route(new Request(`http://127.0.0.1${range}&location_id=east&compare=0`))).json()
assert.equal(filtered.totalRevenue, 150)
assert.equal(filtered.totalOrders, 2)
assert.equal(filtered.paymentMethods.card.amount, 0)
assert.equal(filtered.paymentMethods.card.refunds, 0)
assert.equal(filtered.paymentMethods.upi.refunds, 20)
assert.equal(filtered.restaurantRefundTax, 0)
assert.deepEqual(restaurantRefundReportRows(filtered), [])
assert.equal(filtered.previousPeriod, null)
console.log('PASS Asia/Kolkata midnight, paid_at, comparison, cancelled orders, dated reversals, method breakdown and location filter')

const following = await (await fixture.route(new Request('http://127.0.0.1/analytics?from=2026-11-29&to=2026-11-29&compare=0'))).json()
assert.equal(following.paymentMethods.cash.amount, 0)
assert.equal(following.paymentMethods.cash.refunds, 100)
assert.equal(following.totalRevenue, 98)
assert.equal(following.netRevenueAfterRestaurantRefunds, -2)
assert.equal(following.restaurantRefundTax, 5)
assert.equal(following.discountsAndRefunds.trend[0].refunds, 100)
console.log('PASS confirmed refunds are separate adjustments in the return period; pending and other-tenant refunds never affect totals')

// The first partial payment is recorded before local midnight, the balance
// exactly at midnight. Every ticket belongs to the check's settlement day.
checks.push({ id: 'multi-ticket-check', tenant_id: 'fixture', status: 'PAID', total: 150, paid_total: 150,
  location_id: 'east', closed_at: '2026-12-01T18:30:00Z' })
payments.push(
  { id: 'partial', tenant_id: 'fixture', check_id: 'multi-ticket-check', status: 'SUCCEEDED', amount: 60, method: 'CASH', created_at: '2026-12-01T18:29:59.999Z' },
  { id: 'balance', tenant_id: 'fixture', check_id: 'multi-ticket-check', status: 'SUCCEEDED', amount: 90, method: 'UPI', created_at: '2026-12-01T18:30:00Z' },
)
orders.push(
  { ...order('partial-day-ticket', '2026-12-01T18:29:59.999Z', 60, 'CASH'), check_id: 'multi-ticket-check', tax: 5, items_total: 55 },
  { ...order('settlement-day-ticket', '2026-12-01T18:30:00Z', 90, 'UPI'), check_id: 'multi-ticket-check', tax: 5, items_total: 85 },
  { ...order('held-ticket', '2026-12-01T18:30:00Z', 999, 'UPI'), check_id: 'multi-ticket-check', status: 'PENDING_ACTIVATION' },
  { ...order('other-tenant-ticket', '2026-12-01T18:30:00Z', 999, 'UPI'), check_id: 'multi-ticket-check', tenant_id: 'other-tenant' },
)
const settled = await (await fixture.route(new Request('http://127.0.0.1/analytics?from=2026-12-02&to=2026-12-02&location_id=east'))).json()
assert.equal(settled.totalRevenue, 150)
assert.equal(settled.totalOrders, 2)
assert.equal(settled.netSales, 140)
assert.equal(settled.taxCollected, 10)
assert.equal(settled.paymentMethods.upi.amount, 150)
assert.equal(settled.previousPeriod.totalRevenue, 0)
assert.equal(settled.previousPeriod.totalOrders, 0)
console.log('PASS all tickets share the check settlement day, excluding held and out-of-tenant rows without double counting')
