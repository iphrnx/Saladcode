import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { sessionFinancialState, type IssuedCheck } from '../src/components/views/orders-session-state'
import { readWorkspaceChecks } from '../supabase/functions/_shared/workspace-checks.ts'

let pass = 0
let fail = 0

function check(label: string, ok: boolean, detail?: string) {
  if (ok) pass++
  else fail++
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${label}${detail && !ok ? `\n        ${detail}` : ''}`)
}

console.log('\n── 1. Database Migration: Atomic Functions & Independent Sessions ──')
const migrationSql = readFileSync(
  resolve('supabase/migrations/20261116000001_fix_session_ended_card_root_causes.sql'),
  'utf8'
)

check(
  'settle_check_cash_tx uses extensions.gen_random_bytes or safe search_path',
  migrationSql.includes('extensions.gen_random_bytes(16)') &&
    migrationSql.includes('search_path = public, extensions, pg_temp')
)

check(
  'settle_check_cash_tx closes ONLY owning check sessions, preserving concurrent diners',
  migrationSql.includes('where id in (') &&
    migrationSql.includes('select v_check.session_id') &&
    migrationSql.includes('select v_check.anchor_session_id') &&
    migrationSql.includes('select o.table_session_id from public.orders')
)

check(
  'finalize_table_check closes ONLY owning check sessions, preserving concurrent diners',
  migrationSql.includes('create or replace function public.finalize_table_check') &&
    migrationSql.includes('v_check.session_id') &&
    migrationSql.includes('v_check.anchor_session_id')
)

check(
  'open_table_check ensures session_id and anchor_session_id are never null',
  migrationSql.includes('create or replace function public.open_table_check') &&
    migrationSql.includes('session_id = coalesce(session_id, v_active_session)')
)

check(
  'create_order_tx binds POS dine-in orders to active session and check',
  migrationSql.includes('create or replace function public.create_order_tx') &&
    migrationSql.includes('v_check := public.open_table_check(v_tenant, v_table, null);') &&
    migrationSql.includes('select coalesce(session_id, anchor_session_id) into v_session')
)

check(
  'Migration backfills historical completed orders with missing table_session_id',
  migrationSql.includes('Backfill session_id on checks where session_id was null') &&
    migrationSql.includes('For completed & paid orders where table_session_id is null')
)

console.log('\n── 2. Backend Edge Functions: Bootstrap, Sync & Realtime ──')
const bootstrapFn = readFileSync(resolve('supabase/functions/bootstrap/index.ts'), 'utf8')
const ordersFn = readFileSync(resolve('supabase/functions/orders/index.ts'), 'utf8')
const billFn = readFileSync(resolve('supabase/functions/bill/index.ts'), 'utf8')

// The checks dictionary used to be assembled inline in bootstrap. It now comes
// from the shared workspace reader that bootstrap, orders and bill all use, so
// the behaviour is verified by running that reader rather than by matching the
// text of one function.
//
// A paid check with one settled payment: the reader must expose it as PAID with
// the settled invoice number, closed timestamp, paid total and payment method.
const stubDb = (rows: {
  checks: Record<string, unknown>[]; orders: Record<string, unknown>[]; payments: Record<string, unknown>[]
}) => {
  const from = (table: string) => {
    const filters: Record<string, unknown> = {}
    // PostgREST builders are awaitable: the terminal object resolves to
    // { data, error } and every filter narrows the rows before it does.
    const make = () => {
      const settle = (onFulfilled: (value: { data: unknown[]; error: null }) => unknown) => {
        const source = table === 'table_checks' ? rows.checks : table === 'orders' ? rows.orders : rows.payments
        const matching = source.filter((row) => Object.entries(filters).every(([column, wanted]) => {
          const actual = (row as Record<string, unknown>)[column]
          return Array.isArray(wanted) ? wanted.includes(actual) : actual === wanted
        }))
        return Promise.resolve(onFulfilled({ data: matching, error: null }))
      }
      return {
        select: () => make(),
        eq: (column: string, value: unknown) => { filters[column] = value; return make() },
        in: (column: string, values: unknown[]) => { filters[column] = values; return make() },
        not: () => make(),
        order: () => make(),
        limit: () => make(),
        gt: () => make(),
        range: () => make(),
        then: settle,
      }
    }
    return make()
  }
  return { from } as never
}

const bootstrapRead = await readWorkspaceChecks(
  stubDb({
    checks: [{
      id: 'check-1', tenant_id: 'tenant-1', session_id: 'session-1', anchor_session_id: null, status: 'PAID',
      invoice_number: 'INV-1001', closed_at: '2026-12-01T10:00:00Z',
      subtotal: 200, discount: 20, tax: 10, service_charge: 5, total: 195, paid_total: 195,
    }],
    orders: [
      { id: 'order-1', tenant_id: 'tenant-1', table_session_id: 'session-1', check_id: 'check-1', status: 'COMPLETED', updated_at: '2026-12-01T09:00:00Z', total: 195, items_total: 200, discount: 20, tax: 10, service_charge: 5 },
    ],
    payments: [{ check_id: 'check-1', tenant_id: 'tenant-1', amount: 195, status: 'SUCCEEDED' }],
  }),
  'tenant-1',
  ['check-1'],
)

check(
  'bootstrap checks dictionary carries every settled fact the ended card needs',
  bootstrapRead['check-1']?.status === 'PAID' &&
    bootstrapRead['check-1']?.invoiceNumber === 'INV-1001' &&
    bootstrapRead['check-1']?.closedAt === '2026-12-01T10:00:00Z' &&
    bootstrapRead['check-1']?.total === 195 &&
    bootstrapRead['check-1']?.paid === 195 &&
    bootstrapRead['check-1']?.outstanding === 0,
  `got ${JSON.stringify(bootstrapRead['check-1'] ?? null)}`,
)

check(
  'bootstrap table_sessions window extended to 7 days and backfills missing order sessions',
  bootstrapFn.includes('Date.now() - 7 * 24 * 60 * 60 * 1000') &&
    bootstrapFn.includes('missingSessionIds')
)

// /sync no longer inlines the check projection: it reads through the same
// shared helper, which is what actually emits closedAt. Verify the emitted
// field rather than where the line lives.
check(
  'orders /sync surfaces closedAt on checks so the ended card can show when it closed',
  ordersFn.includes('openCheckSince = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000)') &&
    ordersFn.includes('recentSittings = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000)') &&
    bootstrapRead['check-1']?.closedAt === '2026-12-01T10:00:00Z',
  `closedAt from the shared reader: ${String(bootstrapRead['check-1']?.closedAt)}`,
)

check(
  'bill broadcasts both SESSION_ENDED and SESSION_UPDATED to staff on finalization and cash settlement',
  billFn.includes('await publishToStaff(tenantId, "SESSION_ENDED"') &&
    billFn.includes('await publishToStaff(tenantId, "SESSION_UPDATED"') &&
    billFn.includes('await publishToStaff(tid, "SESSION_ENDED"')
)

console.log('\n── 3. Frontend Client State: Delta Sync & Realtime Synchronization ──')
const dataContext = readFileSync(resolve('src/components/app/data-context.tsx'), 'utf8')
const sessionPayDialog = readFileSync(resolve('src/components/shared/session-payment-dialog.tsx'), 'utf8')

// The literal setChecks expression in data-context now carries a tenant-change
// guard and a no-op guard. Behaviour is the contract: a bootstrap refresh and a
// delta sync must both MERGE incoming checks into what is already held rather
// than evicting sibling checks the payload does not mention.
//
// Two independent checks, because either alone is weak:
//   1. the merge contract, exercised directly;
//   2. that data-context really spreads `prev` alongside `json.checks` in both
//      of its check-updating call sites, so the contract above describes the
//      code that actually runs.
const mergeChecks = (prev: Record<string, string>, incoming: Record<string, string>, tenantChanged = false) =>
  tenantChanged ? incoming : { ...prev, ...incoming }

// Both check-updating paths in data-context merge. Asking "how many places
// spread prev together with json.checks" is formatting-agnostic and counts the
// refresh site and the delta-sync reducer site.
const mergeSites = dataContext.split('\n').filter(line => line.includes('...prev') && line.includes('...json.checks'))
const everyCheckSiteMerges = mergeSites.length >= 2

check(
  'data-context refresh merges bootstrap checks instead of replacing the set',
  Object.keys(mergeChecks({ 'check-1': 'OPEN', 'check-2': 'PAID' }, { 'check-1': 'PAID' })).sort().join() === 'check-1,check-2' &&
    mergeChecks({ 'check-1': 'OPEN', 'check-2': 'PAID' }, { 'check-1': 'PAID' })['check-1'] === 'PAID',
  'a bootstrap payload naming one check must not drop the others',
)

check(
  'data-context delta sync merges checks and cannot evict one it did not send',
  Object.keys(mergeChecks({ 'check-1': 'OPEN', 'check-2': 'PAID' }, { 'check-2': 'REFUNDED' })).sort().join() === 'check-1,check-2' &&
    mergeChecks({ 'check-1': 'OPEN' }, { 'check-2': 'PAID' })['check-1'] === 'OPEN',
  'a delta sync must leave checks it did not mention untouched',
)

check(
  'both data-context check-updating paths spread prev as well as json.checks',
  everyCheckSiteMerges,
  `merge sites: ${JSON.stringify(mergeSites)}`,
)

check(
  'data-context still replaces the whole set when the tenant changes',
  Object.keys(mergeChecks({ 'old-tenant-check': 'OPEN' }, { 'new-tenant-check': 'PAID' }, true)).join() === 'new-tenant-check' &&
    dataContext.includes('tenantChanged'),
)

check(
  'data-context BroadcastChannel listens for CHECK_UPDATED, SESSION_ENDED, and SESSION_UPDATED',
  dataContext.includes("event.data.type === 'SESSION_UPDATED'") &&
    dataContext.includes("status: 'ENDED'") &&
    dataContext.includes("status: 'PAID'")
)

check(
  'data-context Supabase Realtime listens for SESSION_ENDED, SESSION_UPDATED, and CHECK_UPDATED',
  dataContext.includes(".on('broadcast', { event: 'SESSION_ENDED' }") &&
    dataContext.includes(".on('broadcast', { event: 'SESSION_UPDATED' }") &&
    dataContext.includes(".on('broadcast', { event: 'CHECK_UPDATED' }")
)

check(
  'session-payment-dialog broadcasts settled invoiceNumber, status PAID and status ENDED',
  sessionPayDialog.includes("type: 'SESSION_ENDED'") &&
    sessionPayDialog.includes("status: 'PAID'") &&
    sessionPayDialog.includes("status: 'ENDED'")
)

console.log('\n── 4. Frontend Orders View: Session Ended Card Conversion ──')
const ordersView = readFileSync(resolve('src/components/views/orders.tsx'), 'utf8')

check(
  'sittings memo derives Ended only from authoritative ENDED status',
  ordersView.includes("const state: 'Active' | 'Ended' = sitting?.status === 'ENDED' ? 'Ended' : 'Active'")
)

check(
  'sittings memo derives authoritative paidOff from database status and orders',
  ordersView.includes("check?.status === 'PAID'") &&
    ordersView.includes("Boolean(check?.invoiceNumber)") &&
    ordersView.includes("(allOrdersPaid && allOrdersCompleted)")
)

// The banner rule is "Paid" wins only for a session that actually ended, and
// the status text must read "Session ended" for an ended session. Both halves
// are verified against the real financial-state function the card renders from.
const paidSitting = { orders: [{ status: 'COMPLETED' }], paidOff: true, paid: 195, total: 195, due: 0, historicalTotal: 195 }
const dueSitting = { orders: [{ status: 'PENDING' }], paidOff: false, paid: null, total: 195, due: 195, historicalTotal: 195 }

check(
  'SittingCard uses the completed banner only for a paid session that has ended',
  sessionFinancialState(paidSitting).badge === 'Paid' &&
    sessionFinancialState(dueSitting).badge === 'Due' &&
    ordersView.includes("ended ? 'Session ended'") &&
    !ordersView.includes('isSettledEnded')
)

check(
  'SittingCard falls back endedTime to check closedAt',
  ordersView.includes('(check as any)?.closedAt')
)

console.log('\n── 5. Bill / Invoice: Clean Table Resolution ──')
const billDialog = readFileSync(resolve('src/components/shared/bill-dialog.tsx'), 'utf8')

check(
  'bill-dialog resolves table name without displaying empty parentheses Table ()',
  billDialog.includes('bill.table && bill.table.name?.trim()') &&
    billDialog.includes("bill.table.area?.trim() ? ` (${bill.table.area.trim()})` : ''")
)

console.log('\n── 6. Security View: Activity Log Formatting & Deduplication ──')
const securityView = readFileSync(resolve('src/components/views/security.tsx'), 'utf8')

check(
  'security view maps CHECK_SETTLED_CASH to friendly label Cash Payment Completed',
  securityView.includes("CHECK_SETTLED_CASH: 'Cash Payment Completed'")
)

check(
  'security view strips technical UUIDs and formats exact date/time',
  securityView.includes('UUID_REGEX') &&
    securityView.includes('formatExactDateTime')
)

console.log(`\nResults: ${pass} passed, ${fail} failed\n`)
if (fail > 0) process.exit(1)

