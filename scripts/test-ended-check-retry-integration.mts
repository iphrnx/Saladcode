// Run via TEST_ENDED_CHECK_RETRY=1 bash scripts/test-launch-migrations-local.sh upgrade
// Real Bill handler and PostgREST/RPCs on a disposable DB. Only auth, delivery and broadcasts are fixtures.
import assert from 'node:assert/strict'
import { execFile, execFileSync, spawn } from 'node:child_process'
import { createHmac, randomUUID } from 'node:crypto'
import { promisify } from 'node:util'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import { createClient } from '@supabase/supabase-js'
import { createEndedCheckAttempt, sendEndedCheckPayment } from '../src/lib/ended-check-payment'
import { readWorkspaceChecks } from '../supabase/functions/_shared/workspace-checks'
import { readWorkspaceDinerNumbers } from '../supabase/functions/_shared/workspace-diner-numbers'
import { orderEvent } from '../supabase/functions/_shared/realtime-payload'
import { sittingBillAmounts } from '../src/lib/sitting-bill'

const container = process.argv[2]
assert.match(container ?? '', /^saladcode-launch-(fresh|upgrade)-\d+-db$/)
assert.equal(execFileSync('docker', ['inspect', '-f', '{{.HostConfig.NetworkMode}}', container], { encoding: 'utf8' }).trim(), 'none')
const sql = (query: string) => execFileSync('docker', ['exec', container, 'psql', '-U', 'postgres', '-XAtq', '-v', 'ON_ERROR_STOP=1', '-c', query], { encoding: 'utf8' }).trim()
const rest = 'http://127.0.0.1:3000'
const encode = (v: object) => Buffer.from(JSON.stringify(v)).toString('base64url')
const claims = `${encode({ alg: 'HS256' })}.${encode({ role: 'service_role' })}`
const token = `${claims}.${createHmac('sha256', 'ended-check-test-local-only-not-a-production-secret').update(claims).digest('base64url')}`
const run = promisify(execFile)
let failBillRead: string | undefined
let failOrderContinuation = false
let beforeOrderContinuation: (() => void) | undefined
const db = createClient(rest, token, { auth: { persistSession: false, autoRefreshToken: false }, global: { fetch: async (input, init) => {
  const url = new URL(String(input))
  assert.equal(url.origin, rest)
  assert.ok(url.pathname.startsWith('/rest/v1/'))
  url.pathname = url.pathname.slice('/rest/v1'.length)
  if (url.pathname === `/${failBillRead}`) return Response.json({ message: 'isolated query failure' }, { status: 503 })
  if (failOrderContinuation && url.pathname === '/orders' && url.searchParams.get('or')?.includes('updated_at.gt.')) {
    return Response.json({ message: 'isolated order continuation failure' }, { status: 503 })
  }
  if (beforeOrderContinuation && url.pathname === '/orders' && url.searchParams.get('or')?.includes('updated_at.gt.')) {
    const write = beforeOrderContinuation
    beforeOrderContinuation = undefined
    write()
  }
  const args = ['exec', container, 'curl', '-sS', '--max-time', '10', '-w', '\n%{http_code}', '-X', init?.method ?? 'GET']
  new Headers(init?.headers).forEach((value, name) => args.push('-H', `${name}: ${value}`))
  if (init?.body != null) args.push('--data-binary', String(init.body))
  const { stdout } = await run('docker', [...args, String(url)])
  const separator = stdout.lastIndexOf('\n')
  const status = Number(stdout.slice(separator + 1))
  return new Response(status === 204 || status === 304 ? null : stdout.slice(0, separator), { status, headers: { 'content-type': 'application/json' } })
} } })

const tenant = randomUUID(), otherTenant = randomUUID(), table = randomUUID(), actor = randomUUID(), owner = randomUUID()
let actorTenant = tenant, permitted = true, refundPermitted = true
let asOwner = false
let route!: (req: Request) => Promise<Response>
const stubs: Record<string, string> = {
  runtime: '',
  'db.ts': 'export const admin = () => fixture.db',
  'auth.ts': 'export const guard = (_req, opts) => fixture.guard(opts); export const tableSession = () => null;',
  'realtime.ts': 'export const publishToStaff = (tenant, event, payload) => fixture.publish?.(tenant, event, payload); export const publishToDiner = () => {}; export const orderEvent = order => fixture.orderEvent?.(order); export const staffTopic = () => "fixture-staff-topic"; export const securityTopic = () => null;',
}
const fixturePlugin = { name: 'edge-test-transport', setup(b: import('esbuild').PluginBuild) {
  b.onResolve({ filter: /^jsr:/ }, () => ({ path: 'runtime', namespace: 'fixture' }))
  b.onResolve({ filter: /(?:^\.\.\/_shared\/|^\.\/)(auth|db|realtime)\.ts$/ }, a => ({ path: a.path.split('/').at(-1)!, namespace: 'fixture' }))
  b.onLoad({ filter: /.*/, namespace: 'fixture' }, a => ({ contents: stubs[a.path] }))
} }
const baseline = process.env.BILL_BASELINE_REF
const source = baseline ? execFileSync('git', ['show', `${baseline}:supabase/functions/bill/index.ts`], { encoding: 'utf8' }) : undefined
const bundle = await build({
  ...(source ? { stdin: { contents: source, resolveDir: `${process.cwd()}/supabase/functions/bill`, loader: 'ts' as const } }
    : { entryPoints: ['supabase/functions/bill/index.ts'] }),
  bundle: true, write: false, plugins: [fixturePlugin],
})
runInNewContext(bundle.outputFiles[0].text, {
  URL, Request, Response, Headers, console,
  Deno: { serve: (handler: typeof route) => { route = handler }, env: { get: () => undefined } },
  fixture: { db, guard: (opts: { permission: string }) => {
    assert.ok(['payments.collect', 'payments.refund', 'orders.view'].includes(opts.permission))
    return permitted && (opts.permission !== 'payments.refund' || refundPermitted)
      ? { ok: true, session: { tenantId: actorTenant, kind: asOwner ? 'owner' : 'staff', roleName: asOwner ? 'Owner' : 'Cashier', subjectId: opts.permission === 'payments.collect' ? null : asOwner ? owner : actor,
        permissions: refundPermitted ? ['payments.refund', 'orders.view'] : ['orders.view'] } }
      : { ok: false, response: Response.json({}, { status: 403 }) }
  } },
})
const call = (path: string, init: RequestInit) => route(new Request(`${rest}/functions/v1${path.replace(/^\/api/, '')}`, init))
const snapshot = (id: string) => JSON.parse(sql(`select json_build_object('status', c.status, 'invoice', c.invoice_number, 'session', s.status,
  'ledger', (select coalesce(json_agg(json_build_object('id', p.id, 'method', p.method, 'key', p.idempotency_key, 'amount', p.amount)), '[]')
    from public.check_payments p where p.check_id=c.id),
  'sequence', (select last_seq from public.check_invoice_counters where tenant_id=c.tenant_id))
  from public.table_checks c join public.table_sessions s on s.id=c.session_id where c.id='${id}'`))
const newCheck = (ended: boolean, amount: number, tax = 0, withItems = false) => {
  const session = randomUUID(), check = randomUUID()
  sql(`insert into public.table_sessions (id,tenant_id,table_id,status) values ('${session}','${tenant}','${table}','ACTIVE');
    insert into public.table_checks (id,tenant_id,table_id,session_id,anchor_session_id,total) values ('${check}','${tenant}','${table}','${session}','${session}',${amount});
    insert into public.orders(tenant_id,table_id,table_session_id,check_id,status,total,items_total,tax) values ('${tenant}','${table}','${session}','${check}','${withItems ? 'READY' : 'SERVED'}',${amount},${amount - tax},${tax});
    ${withItems ? `insert into public.order_items(order_id,name,portion,price,quantity,status,kot_number)
      select id,'Original','Full',${amount - tax},1,'READY',1 from public.orders where check_id='${check}';
      update public.orders set status='SERVED' where check_id='${check}';` : ''}
    ${ended ? `update public.table_sessions set status='ENDED', ended_at=now() where id='${session}';` : ''}`)
  return { session, check }
}
sql(`insert into public.tenants (id,name,slug) values ('${tenant}','Retry Cafe','retry-cafe'),('${otherTenant}','Other Cafe','other-retry-cafe');
  insert into public.tables (id,tenant_id,name,qr_token) values ('${table}','${tenant}','Fixture table','retry-fixture');`)
const sibling = newCheck(false, 77)
const { sequence: _sequence, ...siblingBefore } = snapshot(sibling.check)

// Exercise the active-check handoff using the production read projection and
// Bill handler against real PostgREST, ledger and settlement RPCs.
const active = newCheck(false, 110, 5, true)
sql(`update public.table_sessions set created_at=now()-interval '10 days' where id='${sibling.session}';
  update public.table_sessions set created_at=now()-interval '9 days' where id='${active.session}'`)
assert.deepEqual(await readWorkspaceDinerNumbers(db, tenant, [table]), { [sibling.session]: 1, [active.session]: 2 })
assert.deepEqual(await readWorkspaceDinerNumbers(db, otherTenant, [table]), {})
let ordersRoute!: typeof route
const orderBundle = await build({ entryPoints: ['supabase/functions/orders/index.ts'], bundle: true, write: false, plugins: [fixturePlugin] })
const staffEvents: { tenant: string; event: string; payload: { order: ReturnType<typeof orderEvent> } }[] = []
const ordersFixture = { db, orderEvent, publish: (tenant: string, event: string, payload: { order: ReturnType<typeof orderEvent> }) => staffEvents.push({ tenant, event, payload }),
  guard: () => ({ ok: true, session: { tenantId: actorTenant, kind: 'staff', subjectId: null,
    permissions: ['orders.view', 'orders.create', 'orders.prepare', 'orders.ready', 'orders.serve'] } }) }
runInNewContext(orderBundle.outputFiles[0].text, {
  URL, Request, Response, Headers, console, crypto, TextEncoder,
  Deno: { serve: (handler: typeof route) => { ordersRoute = handler }, env: { get: () => undefined } },
  fixture: ordersFixture,
})

const qrTable = randomUUID(), category = randomUUID(), dish = randomUUID()
sql(`insert into public.tables(id,tenant_id,name,area,seats,qr_token) values ('${qrTable}','${tenant}','Table 42','Terrace',7,'qr-metadata-fixture');
  insert into public.categories(id,tenant_id,name) values ('${category}','${tenant}','Fixture QR menu');
  insert into public.menu_items(id,tenant_id,category_id,name,price) values ('${dish}','${tenant}','${category}','Fixture dish',100);
  insert into public.settings(tenant_id,key,value) values ('${tenant}','auto_accept_orders','true') on conflict (tenant_id,key) do update set value=excluded.value;`)
let bootstrapRoute!: typeof route
const bootstrapBundle = await build({ entryPoints: ['supabase/functions/bootstrap/index.ts'], bundle: true, write: false, plugins: [fixturePlugin] })
runInNewContext(bootstrapBundle.outputFiles[0].text, {
  URL, Request, Response, Headers, console, crypto, TextEncoder,
  Deno: { serve: (handler: typeof route) => { bootstrapRoute = handler }, env: { get: () => undefined } }, fixture: ordersFixture,
})
const snapshotBeforeOrders = await bootstrapRoute(new Request(`${rest}/functions/v1/bootstrap`))
assert.ok(snapshotBeforeOrders.ok, await snapshotBeforeOrders.clone().text())
const { serverTime: qrSince } = await snapshotBeforeOrders.json()
assert.ok(Number.isFinite(Date.parse(qrSince)))
const place = async (input: object) => {
  const res = await ordersRoute(new Request(`${rest}/functions/v1/orders`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ idempotencyKey: randomUUID(), items: [{menuItemId: dish, quantity: 1}], ...input }) }))
  assert.equal(res.status, 201, await res.clone().text()); return res.json()
}
const qr = await place({ qrToken: 'qr-metadata-fixture' })
const scanOnly = randomUUID()
sql(`insert into public.table_sessions(id,tenant_id,table_id,status) values ('${scanOnly}','${tenant}','${qrTable}','ACTIVE')`)
const single = await (await bootstrapRoute(new Request(`${rest}/functions/v1/bootstrap`))).json()
assert.equal(single.tableSessions[qr.tableSessionId].dinerNumber, null)
sql(`update public.settings set value='false' where tenant_id='${tenant}' and key='auto_accept_orders'`)
const qrSibling = await place({ qrToken: 'qr-metadata-fixture' })
const pos = await place({ orderType: 'DINE_IN', tableId: qrTable })
const qrNext = await place({ tableSessionToken: qr.sessionToken, orderType: 'TAKEAWAY' })
assert.equal(qrNext.tableSessionId, qr.tableSessionId)
assert.equal(qrNext.checkId, qr.checkId)
assert.equal(new Set([qr, qrSibling, pos].map(o => o.tableSessionId)).size, 3)
assert.equal(new Set([qr, qrSibling, pos].map(o => o.checkId)).size, 3)
assert.equal(staffEvents.find(e => e.payload.order.id === qr.id)?.event, 'ORDER_CREATED')
assert.equal(staffEvents.find(e => e.payload.order.id === qrSibling.id)?.event, 'ACTIVATION_REQUESTED')
const syncQr = (since = qrSince) => ordersRoute(new Request(`${rest}/functions/v1/orders/sync?since=${encodeURIComponent(since)}`))
const assertWorkspace = async (res: Response) => {
  assert.ok(res.ok, await res.clone().text())
  const snapshot = await res.json()
  for (const [order, dinerNumber] of [[qr, 1], [qrSibling, 2], [pos, 3], [qrNext, 1]] as const) {
    const row = snapshot.orders.find((o: {id: string}) => o.id === order.id)
    for (const o of [order, row]) {
      assert.equal(o.tableId, qrTable)
      assert.equal(o.tableSessionId, order.tableSessionId)
      assert.equal(o.orderType, 'DINE_IN')
      assert.deepEqual([o.table.name, o.table.area, o.table.seats], ['Table 42', 'Terrace', 7])
    }
    assert.equal(row.table.qrToken, undefined)
    assert.equal(snapshot.tableSessions[row.tableSessionId].dinerNumber, dinerNumber)
    const s = snapshot.tableSessions[row.tableSessionId]
    if (s.status === 'ACTIVE') {
      assert.ok(s.service.orderCount >= 1)
      assert.equal(s.service.unservedOrders.filter((o: {id:string}) => o.id === row.id).length, 1)
    }
  }
}
await assertWorkspace(await syncQr())
await assertWorkspace(await bootstrapRoute(new Request(`${rest}/functions/v1/bootstrap`)))
actorTenant = otherTenant
assert.equal((await (await syncQr()).json()).orders.some((o: {tableId: string}) => o.tableId === qrTable), false)
actorTenant = tenant
console.log('PASS QR/POS metadata: first, held and repeat orders, bootstrap/delta parity, per-session checks, tenant and capability isolation')

const decide = (order: string, action: 'accept' | 'reject') => ordersRoute(new Request(`${rest}/functions/v1/orders/${order}/${action}`, { method: 'POST', body: '{}' }))
const orderState = (id: string) => sql(`select status from public.orders where id='${id}'`)
assert.equal(orderState(qrNext.id), 'PENDING_ACTIVATION')
const approvedRepeat = await decide(qrNext.id, 'accept')
assert.equal(approvedRepeat.status, 200, await approvedRepeat.clone().text())
assert.equal((await approvedRepeat.json()).order.status, 'PENDING')
assert.equal(orderState(qrSibling.id), 'PENDING_ACTIVATION')
assert.equal((await decide(qrNext.id, 'accept')).status, 200)
const more = await place({tableSessionToken: qr.sessionToken})
const another = await place({tableSessionToken: qr.sessionToken})
assert.equal((await decide(more.id, 'reject')).status, 200)
assert.equal(orderState(more.id), 'CANCELLED')
assert.equal(orderState(another.id), 'PENDING_ACTIVATION')
assert.equal(orderState(qrSibling.id), 'PENDING_ACTIVATION')
assert.equal((await decide(another.id, 'accept')).status, 200)
// Keep the original bill fixture limited to its two original tickets.
sql(`delete from public.orders where tenant_id='${tenant}' and table_session_id='${qr.tableSessionId}' and id in ('${more.id}','${another.id}')`)
console.log('PASS explicit acceptance and rejection affect only the selected order; active-session repeat is accepted and retries are safe')


// Simulate a disconnected workspace whose backlog contains more than one page
// at an identical Postgres timestamp, including fractional seconds.
const backlog = sql(`with inserted as (
  insert into public.orders (tenant_id,table_id,table_session_id,check_id,order_type,status,created_at,updated_at)
  select '${tenant}','${qrTable}','${qr.tableSessionId}','${qr.checkId}','DINE_IN','PENDING',now()-interval '1 day',now()-interval '1 millisecond'
  from generate_series(1,205) returning id, updated_at
) select json_agg(id order by updated_at,id) from inserted`)
failOrderContinuation = true
const interrupted = await syncQr()
assert.equal(interrupted.status, 500)
assert.equal((await interrupted.json()).serverTime, undefined)
failOrderContinuation = false
const lateOrder = randomUUID()
beforeOrderContinuation = () => {
  // The write becomes visible after page one at a timestamp behind its keyset.
  sql(`insert into public.orders (id,tenant_id,table_id,table_session_id,check_id,order_type,status,updated_at)
    values ('${lateOrder}','${tenant}','${qrTable}','${qr.tableSessionId}','${qr.checkId}','DINE_IN','PENDING',now()-interval '10 seconds')`)
}
const retried = await syncQr()
assert.ok(retried.ok, await retried.clone().text())
const expectedIds = JSON.parse(backlog) as string[]
const expectedSet = new Set(expectedIds)
const drained = await retried.json()
assert.deepEqual(drained.orders.filter((o: {id:string}) => expectedSet.has(o.id)).map((o: {id:string}) => o.id), expectedIds)
assert.equal(drained.orders.some((o: {id:string}) => o.id === lateOrder), false)
const replayed = await syncQr(drained.serverTime)
assert.ok(replayed.ok, await replayed.clone().text())
assert.equal((await replayed.json()).orders.some((o: {id:string}) => o.id === lateOrder), true)
console.log('PASS delta keyset: 205 tied versions, failed continuation leaves cursor intact, retry drains all pages and replay picks up a concurrent write behind the keyset')

sql(`update public.table_sessions set status='ENDED',ended_at=now() where id in ('${qr.tableSessionId}','${qrSibling.tableSessionId}','${pos.tableSessionId}')`)
await assertWorkspace(await syncQr())
await assertWorkspace(await bootstrapRoute(new Request(`${rest}/functions/v1/bootstrap`)))
const nextVisit = await place({ qrToken: 'qr-metadata-fixture' })
const afterClosure = await (await syncQr()).json()
assert.equal(afterClosure.tableSessions[qr.tableSessionId].dinerNumber, 1)
assert.equal(afterClosure.tableSessions[qrSibling.tableSessionId].dinerNumber, 2)
assert.equal(afterClosure.tableSessions[pos.tableSessionId].dinerNumber, 3)
assert.equal(afterClosure.tableSessions[nextVisit.tableSessionId].dinerNumber, null)
const concurrent = await Promise.all([place({qrToken:'qr-metadata-fixture'}), place({orderType:'DINE_IN',tableId:qrTable})])
const numbered = await (await syncQr()).json()
assert.equal(numbered.tableSessions[nextVisit.tableSessionId].dinerNumber, 1)
assert.deepEqual(concurrent.map(o => numbered.tableSessions[o.tableSessionId].dinerNumber).sort(), [2, 3])
assert.equal(numbered.tableSessions[scanOnly]?.dinerNumber ?? null, null)
sql(`update public.table_sessions set status='ENDED',ended_at=now() where id='${concurrent[0].tableSessionId}'`)
const fourth = await place({orderType:'DINE_IN',tableId:qrTable})
const afterPartialClosure = await (await syncQr()).json()
assert.equal(afterPartialClosure.tableSessions[fourth.tableSessionId].dinerNumber, 4)
assert.equal(afterPartialClosure.tableSessions[concurrent[1].tableSessionId].dinerNumber,
  numbered.tableSessions[concurrent[1].tableSessionId].dinerNumber)
let floorRoute!: typeof route
const floorBundle = await build({entryPoints:['supabase/functions/table-session/index.ts'],bundle:true,write:false,plugins:[fixturePlugin]})
runInNewContext(floorBundle.outputFiles[0].text, {
  URL, Request, Response, Headers, console, crypto, TextEncoder,
  Deno: { serve: (handler: typeof route) => { floorRoute = handler }, env: { get: () => undefined } }, fixture: ordersFixture,
})
const floorResponse = await floorRoute(new Request(`${rest}/functions/v1/table-session/active`))
assert.ok(floorResponse.ok, await floorResponse.clone().text())
const floor = (await floorResponse.json()).sessions.find((group: {tableId:string}) => group.tableId === qrTable)
assert.equal(floor.sessions.find((s: {id:string}) => s.id === fourth.tableSessionId)?.dinerNumber, 4)
assert.equal(floor.sessions.find((s: {id:string}) => s.id === concurrent[1].tableSessionId)?.dinerNumber,
  afterPartialClosure.tableSessions[concurrent[1].tableSessionId].dinerNumber)
console.log('PASS concurrent POS/QR first orders receive unique labels; scan-only and historical sessions do not consume ordinals')
console.log('PASS ended diner labels after final closure, bootstrap and a new independent visit')

const expiring = await place({qrToken:'qr-metadata-fixture'})
sql(`update public.table_sessions set activation_requested_at=now()-interval '16 minutes' where id='${expiring.tableSessionId}';
     update public.orders set created_at=now()-interval '16 minutes' where id='${expiring.id}'`)
const expiryLock = spawn('docker', ['exec', '-i', container, 'psql', '-U', 'postgres', '-XAtq', '-v', 'ON_ERROR_STOP=1'])
const expiryLockDone = new Promise<number | null>(resolve => expiryLock.once('close', resolve))
const expiryLocked = new Promise<void>((resolve, reject) => {
  let output = ''
  expiryLock.stdout.on('data', chunk => { output += chunk; if (output.includes('expiry_lock_ready\n')) resolve() })
  expiryLock.once('error', reject)
  expiryLock.once('close', () => reject(new Error('Sitting-lock fixture exited before obtaining the lock')))
})
expiryLock.stdin.write(`begin; set local idle_in_transaction_session_timeout='8s'; select pg_advisory_xact_lock(hashtext('${expiring.tableSessionId}'));\n\\echo expiry_lock_ready\n`)
try {
  await expiryLocked
  assert.equal(sql(`select public.expire_qr_sitting('${expiring.tableSessionId}',interval '15 minutes',true)`), 'f')
  assert.equal(orderState(expiring.id), 'PENDING_ACTIVATION')
} finally {
  expiryLock.stdin.end('rollback;\n')
  assert.equal(await expiryLockDone, 0)
}
assert.equal(sql(`select public.expire_qr_sitting('${expiring.tableSessionId}',interval '15 minutes',true)`), 't')
assert.equal(orderState(expiring.id), 'CANCELLED')
assert.equal(sql(`select status from public.table_checks where id='${expiring.checkId}'`), 'VOID')
assert.equal(sql(`select status from public.table_sessions where id='${expiring.tableSessionId}'`), 'ENDED')
assert.equal(sql(`select status from public.table_sessions where id='${fourth.tableSessionId}'`), 'ACTIVE')
const otherHeld = await place({qrToken:'qr-metadata-fixture'})
const posApprove = await floorRoute(new Request(`${rest}/functions/v1/table-session/approve`, {method:'POST',body:JSON.stringify({sessionId: nextVisit.tableSessionId})}))
assert.equal(posApprove.status, 200, await posApprove.clone().text())
assert.equal(orderState(nextVisit.id), 'PENDING')
assert.equal(orderState(otherHeld.id), 'PENDING_ACTIVATION')
console.log('PASS expiry skips a busy sitting, then closes and voids only the expired sitting; POS approval is session-scoped')

const secondOrder = randomUUID()
sql(`insert into public.orders (id,tenant_id,table_id,table_session_id,check_id,status,items_total,discount,tax,service_charge,total)
  values ('${secondOrder}','${tenant}','${table}','${active.session}','${active.check}','PENDING',100,15,5,10,100);
  insert into public.check_payments(tenant_id,check_id,amount,method,idempotency_key)
    values ('${tenant}','${active.check}',35,'CASH','existing-partial-fixture')`)
const activeQs = new URLSearchParams({ checkId: active.check, sessionId: active.session })
const bill = () => call(`/api/bill/check?${activeQs}`, {})
const viewBill = (checkId = active.check, sessionId = active.session) => call(`/api/bill/check?${new URLSearchParams({ checkId, sessionId, view: 'orders', format: 'document' })}`, {})
sql(`insert into public.order_items (order_id,name,portion,price,quantity,status,kot_number) values
    ('${secondOrder}','Added portion','Half',25,2,'PENDING',2),
    ('${secondOrder}','Another KOT',null,50,1,'PENDING',3),
    ('${secondOrder}','Cancelled side',null,50,1,'CANCELLED',3);`)
const pay = () => call('/api/bill/settle-cash', { method: 'POST', body: JSON.stringify({ ...Object.fromEntries(activeQs), idempotencyKey: 'active-cash-fixture' }) })
const checksBefore = await readWorkspaceChecks(db, tenant, [active.check, sibling.check]);
const activeBefore = checksBefore[active.check]
assert.equal(activeBefore.sessionId, active.session)
assert.deepEqual(activeBefore.orderSessionIds, [active.session])
assert.equal(activeBefore.orderCount, 2)
assert.equal(activeBefore.allServed, false)
assert.equal(activeBefore.viewBillScopeValid, true)
assert.equal((await viewBill()).status, 409)
assert.equal((await viewBill(active.check, sibling.session)).status, 404)
assert.deepEqual(sittingBillAmounts(activeBefore, active.session, [{ total: 110 }]),
  { sharedBill: false, isSettledCheck: false, total: 210, paid: 35, due: 175 })
assert.deepEqual(await readWorkspaceChecks(db, otherTenant, [active.check]), {})
assert.equal((await pay()).status, 409)
let previousVersion = Date.parse(sql(`select updated_at from public.orders where id='${secondOrder}'`));
for (const status of ['PREPARING', 'READY', 'SERVED']) {
  const moved = await ordersRoute(new Request(`${rest}/functions/v1/orders/${secondOrder}`, {
    method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ status }),
  }))
  assert.ok(moved.ok, await moved.clone().text())
  const order = await moved.json()
  assert.equal(order.status, status)
  assert.ok(Date.parse(order.updatedAt) > previousVersion)
  const sync = await ordersRoute(new Request(`${rest}/functions/v1/orders/sync?since=${encodeURIComponent(new Date(previousVersion).toISOString())}`))
  assert.ok(sync.ok, await sync.clone().text())
  const delta = await sync.json()
  assert.equal(delta.orders.find((o: {id: string}) => o.id === secondOrder).status, status)
  assert.equal(delta.checks[active.check].allServed, status === 'SERVED')
  assert.equal(delta.checks[active.check].unservedOrders.length, status === 'SERVED' ? 0 : 1)
  assert.equal(delta.tableSessions[active.session].service.orderCount, 2)
  assert.equal(delta.tableSessions[active.session].service.unservedOrders.length, status === 'SERVED' ? 0 : 1)
  assert.equal(delta.tableSessions[sibling.session].service.unservedOrders.length, 0)
  assert.equal(delta.tableSessions[active.session].dinerNumber, 2)
  previousVersion = Date.parse(order.updatedAt)
}
const due = await (await bill()).json()
assert.equal(due.totals.outstanding, activeBefore.outstanding)
assert.equal(due.totals.total, activeBefore.total)
const snapshotBeforeView = snapshot(active.check)
const preview = await viewBill()
assert.equal(preview.status, 200, await preview.clone().text())
const document = await preview.json()
assert.equal(preview.headers.get('cache-control'), 'private, no-store')
assert.equal(document.invoiceNumber, null)
assert.equal(document.paymentStatus, 'UNPAID')
assert.equal(document.grandTotal, 210)
assert.equal(document.paidTotal, 35)
assert.equal(document.outstanding, 175)
assert.equal(document.orderNumbers.length, 2)
assert.deepEqual(document.items.map((i: {name:string; quantity:number; portion:string}) => [i.name,i.quantity,i.portion]).sort(),
  [['Added portion',2,'Half'],['Another KOT',1,null],['Original',1,'Full']])
assert.deepEqual(snapshot(active.check), snapshotBeforeView)
const stray = randomUUID()
sql(`insert into public.orders (id,tenant_id,table_id,table_session_id,status,items_total,total) values
  ('${stray}','${tenant}','${table}','${active.session}','PENDING',50,50);`)
assert.equal((await readWorkspaceChecks(db, tenant, [active.check]))[active.check].viewBillScopeValid, false)
assert.equal((await viewBill()).status, 409)
assert.equal(sql(`select check_id is null from public.orders where id='${stray}'`), 't')
sql(`delete from public.orders where id='${stray}'`)
permitted = false
assert.equal((await viewBill()).status, 403)
assert.equal((await pay()).status, 403)
permitted = true
actorTenant = otherTenant
assert.equal((await viewBill()).status, 404)
actorTenant = tenant
const paidActive = await pay(); assert.ok(paidActive.ok, await paidActive.clone().text())
const activeAfter = snapshot(active.check)
assert.equal(activeAfter.session, 'ENDED')
assert.equal(activeAfter.status, 'PAID')
assert.ok(activeAfter.invoice)
assert.equal(activeAfter.ledger.filter((p: { amount: number }) => p.amount === 175).length, 1)
const issuedView = await viewBill()
assert.equal(issuedView.status, 200, await issuedView.clone().text())
const issuedDocument = await issuedView.json()
assert.equal(issuedDocument.invoiceNumber, activeAfter.invoice)
assert.equal(issuedDocument.paymentStatus, 'PAID')
assert.equal(issuedDocument.paymentMethod, 'CASH')
assert.ok(issuedDocument.paymentDate)
assert.equal(issuedDocument.grandTotal, document.grandTotal)
assert.deepEqual(snapshot(active.check), activeAfter)
sql(`update public.orders set status='SERVED' where id in ('${qr.id}','${qrNext.id}','${pos.id}')`)
// The pagination fixture put its backlog on this exact QR check. It must
// block preview even though the original and additional tickets are served.
assert.equal((await viewBill(qr.checkId, qr.tableSessionId)).status, 409)
const backlogIds = [...expectedIds, lateOrder]
assert.ok(backlogIds.every(id => /^[0-9a-f-]{36}$/i.test(id)))
sql(`delete from public.orders where tenant_id='${tenant}' and table_session_id='${qr.tableSessionId}'
  and id in (${backlogIds.map(id => `'${id}'`).join(',')})`)
for (const [ticket, count] of [[qr,2],[pos,1]] as const) {
  const actual = await viewBill(ticket.checkId, ticket.tableSessionId)
  assert.equal(actual.status, 200, await actual.clone().text())
  const doc = await actual.json()
  assert.equal(doc.orderType, 'DINE_IN')
  assert.equal(doc.orderNumbers.length, count)
  assert.ok(doc.orderNumbers.includes(ticket.orderNumber))
  assert.ok(!doc.orderNumbers.includes(ticket.id === qr.id ? pos.orderNumber : qr.orderNumber))
}
for (const orderType of ['TAKEAWAY', 'DELIVERY']) {
  const ticket = await place({ orderType });
  sql(`update public.orders set status='SERVED' where id='${ticket.id}'`)
  const actual = await viewBill(ticket.checkId, ticket.tableSessionId)
  assert.equal(actual.status, 200, await actual.clone().text())
  assert.equal((await actual.json()).orderType, orderType)
}
const cancelledBill = await place({ orderType: 'TAKEAWAY' })
sql(`update public.orders set status='CANCELLED' where id='${cancelledBill.id}'`)
const cancelledView = await viewBill(cancelledBill.checkId, cancelledBill.tableSessionId)
assert.ok([404,409].includes(cancelledView.status), await cancelledView.clone().text())
console.log('PASS scoped View Bill: read-only consolidated amounts/KOTs, invalid membership, tenant and role refusal, cancelled checks, non-table sessions and issued invoices')
const paidSummary = (await readWorkspaceChecks(db, tenant, [active.check]))[active.check]
assert.equal(paidSummary.outstanding, 0)
assert.equal(paidSummary.paid, 210)
assert.equal(snapshot(sibling.check).session, 'ACTIVE')
const stillNumbered = await readWorkspaceDinerNumbers(db, tenant, [table]);
assert.equal(stillNumbered[sibling.session], 1)
assert.equal(stillNumbered[active.session], 2)
const newcomer = newCheck(false, 23)
assert.equal((await readWorkspaceDinerNumbers(db, tenant, [table]))[newcomer.session], 3)
// Keep subsequent pre-existing fixtures and their invoice/sibling assertions unchanged.
sql(`update public.table_sessions set status='ENDED',ended_at=now() where id='${newcomer.session}'`)
console.log('PASS active check: real Orders transitions and sync, authoritative partial balance, served/permission gates, cash settlement and independent sibling')

if (process.env.TEST_ACTIVE_CHECK_ONLY === '1') process.exit(0)

for (const method of ['CASH', 'UPI', 'CARD'] as const) {
  for (const fault of ['after-commit', 'before-commit'] as const) {
    const { session, check } = newCheck(true, 125)
    const attempt = createEndedCheckAttempt(check, session, method, 125)
    const previousSequence = snapshot(check).sequence ?? 0
    let originalInvoice: string | null = null
    const wireKeys: string[] = []
    const observe = (init: RequestInit) => wireKeys.push(JSON.parse(String(init.body)).idempotencyKey)
    await assert.rejects(sendEndedCheckPayment(async (path, init) => {
      observe(init)
      if (fault === 'after-commit') {
        const completed = await call(path, init)
        assert.equal(completed.ok, true, await completed.clone().text())
        originalInvoice = snapshot(check).invoice
        assert.ok(originalInvoice, 'the invoice committed before the response was dropped')
      }
      throw new Error('simulated transport drop')
    }, attempt), /simulated transport drop/)
    const afterDrop = snapshot(check)
    assert.equal(afterDrop.ledger.length, fault === 'after-commit' ? 1 : 0)
    if (fault === 'before-commit') assert.equal(afterDrop.invoice, null)
    if (fault === 'after-commit') {
      // A second, ambiguous gateway response must not be treated as a receipt.
      await assert.rejects(sendEndedCheckPayment(async () => new Response('', { status: 502 }), attempt), /could not be confirmed/)
      assert.deepEqual(snapshot(check), afterDrop)
    }
    const receipt = await sendEndedCheckPayment(async (path, init) => {
      observe(init)
      return call(path, init)
    }, attempt)
    const saved = snapshot(check)
    assert.equal(receipt.invoiceNumber, originalInvoice ?? saved.invoice)
    assert.ok(receipt.invoiceNumber)
    assert.equal(receipt.paymentMethod, method)
    assert.equal(receipt.paid, 125)
    assert.deepEqual(saved.ledger, [{ id: receipt.paymentId, method, key: attempt.idempotencyKey, amount: 125 }])
    assert.equal(saved.sequence, previousSequence + 1, 'only one invoice sequence was allocated')
    assert.deepEqual(wireKeys, [attempt.idempotencyKey, attempt.idempotencyKey])
    const { sequence: _seq, ...siblingAfter } = snapshot(sibling.check)
    assert.deepEqual(siblingAfter, siblingBefore)
    console.log(`PASS ${method}: ${fault}, same key, original invoice, one ledger row, sibling unchanged`)

    // Reopening the bill after losing all in-memory attempt state is read-only.
    const reopened = await call(`/api/bill/check?checkId=${check}&sessionId=${session}`, { method: 'GET' })
    assert.equal(reopened.status, 200, await reopened.clone().text())
    const reloaded = await reopened.json()
    assert.equal(reloaded.status, 'PAID')
    assert.equal(reloaded.invoiceNumber, receipt.invoiceNumber)
    assert.equal(reloaded.totals.outstanding, 0)
    assert.deepEqual(snapshot(check), saved)

    const post = (body: object) => call(method === 'CASH' ? '/api/bill/settle-cash' : '/api/bill/payment', { method: 'POST', body: JSON.stringify(body) })
    assert.equal((await post({ ...attempt, idempotencyKey: randomUUID() })).status, 409)
    assert.equal((await post({ ...attempt, checkId: sibling.check })).status, 409)
    assert.equal((await post({ ...attempt, sessionId: sibling.session, endedSessionId: sibling.session })).status, 409)
    permitted = false
    assert.equal((await post(attempt)).status, 403)
    permitted = true
    actorTenant = otherTenant
    assert.equal((await post(attempt)).status, 409)
    actorTenant = tenant
    assert.deepEqual(snapshot(check), saved)
  }

  for (const sameKey of [true, false]) {
    const { session, check } = newCheck(true, 125)
    const first = createEndedCheckAttempt(check, session, method, 125)
    const second = sameKey ? first : createEndedCheckAttempt(check, session, method, 125)
    const previousSequence = snapshot(check).sequence
    const results = await Promise.allSettled([sendEndedCheckPayment(call, first), sendEndedCheckPayment(call, second)])
    const saved = snapshot(check)
    const successes = results.flatMap(result => result.status === 'fulfilled' ? [result.value] : [])
    assert.equal(successes.length, sameKey ? 2 : 1, JSON.stringify(results))
    assert.equal(saved.status, 'PAID')
    assert.equal(saved.session, 'ENDED')
    assert.equal(saved.sequence, previousSequence + 1)
    assert.equal(saved.ledger.length, 1)
    assert.ok([first.idempotencyKey, second.idempotencyKey].includes(saved.ledger[0].key))
    assert.equal(saved.ledger[0].amount, 125)
    assert.equal(saved.ledger[0].method, method)
    for (const receipt of successes) {
      assert.equal(receipt.invoiceNumber, saved.invoice)
      assert.equal(receipt.paymentId, saved.ledger[0].id)
    }
    const { sequence: _seq, ...siblingAfter } = snapshot(sibling.check)
    assert.deepEqual(siblingAfter, siblingBefore)
    console.log(`PASS ${method}: concurrent ${sameKey ? 'same' : 'distinct'} keys, one payment and invoice`)
  }
}

for (const state of ['void', 'cancelled', 'shared'] as const) {
  const { session, check } = newCheck(true, 125)
  if (state === 'void') sql(`update public.table_checks set status='VOID' where id='${check}'`)
  if (state === 'cancelled') sql(`update public.orders set status='CANCELLED' where check_id='${check}'`)
  if (state === 'shared') sql(`update public.table_checks set anchor_session_id='${sibling.session}' where id='${check}'`)
  const before = snapshot(check)
  for (const method of ['CASH', 'UPI', 'CARD'] as const) {
    await assert.rejects(sendEndedCheckPayment(async (path, init) => {
      const response = await call(path, init)
      assert.equal(response.status, 409)
      return response
    }, createEndedCheckAttempt(check, session, method, 125)))
  }
  assert.deepEqual(snapshot(check), before)
  console.log(`PASS ${state} check still refuses new payment for all methods`)
}

if (!baseline) {
  sql(`insert into public.staff (id,tenant_id,name,employee_id,pin_hash,pin_salt) values ('${actor}','${tenant}','Fixture Cashier','refund-actor','fixture','fixture')`)
  const refundRequest = (body: object) => call('/api/bill/refund', { method: 'POST', body: JSON.stringify(body) })
  for (const method of ['CASH', 'UPI', 'CARD'] as const) {
    sql(`update public.tenants set name='Issued Cafe',address='10 Issued Street',tax_rate=5 where id='${tenant}';
      update public.tables set name='Issued table' where id='${table}';
      insert into public.settings(tenant_id,key,value) values ('${tenant}','gstin','TEST-GSTIN'),('${tenant}','fssai','TEST-FSSAI')
      on conflict (tenant_id,key) do update set value=excluded.value;`)
    const { session, check } = newCheck(true, 105.01, 5.01)
    const base = { checkId: check, sessionId: session, attemptKey: randomUUID() }
    const reserve = { ...base, step: 'reserve', reason: 'Fixture confirmed full return' }
    const doc = (format = 'document') => call(`/api/bill/check?checkId=${check}&format=${format}`, { method: 'GET' })
    assert.equal((await refundRequest(reserve)).status, 409, 'unpaid check')
    const paid = await sendEndedCheckPayment(call, createEndedCheckAttempt(check, session, method, 105.01))
    const before = snapshot(check)
    const beforeOrders = sql(`select jsonb_agg(to_jsonb(o) order by o.id) from public.orders o where check_id='${check}'`)
    const original = await (await doc()).json()
    assert.equal(original.invoiceNumber, paid.invoiceNumber)
    assert.equal(original.invoiceIdentitySource, 'issued_snapshot')
    assert.equal(original.restaurant.gstin, 'TEST-GSTIN')
    assert.equal(original.restaurant.fssai, 'TEST-FSSAI')
    assert.equal(original.restaurant.address, '10 Issued Street')
    assert.equal(original.taxBreakup.totalTax, 5.01)
    sql(`update public.tenants set name='Changed Cafe',address='Changed address',tax_rate=20 where id='${tenant}';
      update public.settings set value='Changed' where tenant_id='${tenant}' and key in ('gstin','fssai');
      update public.tables set name='Changed table' where id='${table}'`)
    assert.deepEqual(await (await doc()).json(), original)
    const orderId = sql(`select id from public.orders where check_id='${check}'`)
    const orderDoc = await call(`/api/bill/${orderId}`, { method: 'GET' })
    assert.equal(orderDoc.status, 200, await orderDoc.clone().text())
    const { refund: _originalRefund, ...originalDocument } = original
    assert.deepEqual(await orderDoc.json(), originalDocument, 'order-ID print links use the issued check')
    assert.equal((await refundRequest({ ...reserve, amount: 106 })).status, 400, 'no amount override or excess')
    const scoped = await refundRequest({ ...reserve, orderId })
    assert.equal(scoped.status, 409, 'never translate a ticket refund into a full-check refund')
    assert.equal((await scoped.json()).code, 'REFUND_ALLOCATION_UNAVAILABLE')
    assert.equal((await refundRequest({ ...reserve, sessionId: sibling.session })).status, 404, 'different independent sitting')
    actorTenant = otherTenant
    assert.equal((await refundRequest(reserve)).status, 404)
    assert.equal((await doc()).status, 404)
    actorTenant = tenant
    refundPermitted = false
    assert.equal((await refundRequest(reserve)).status, 403)
    refundPermitted = true

    const rival = { ...reserve, attemptKey: randomUUID() }
    const contenders = await Promise.all([refundRequest(reserve), refundRequest(rival)])
    assert.deepEqual(contenders.map(res => res.status).sort(), [200, 409])
    const winnerIndex = contenders.findIndex(res => res.ok)
    const pending = await contenders[winnerIndex].json()
    const winningReservation = [reserve, rival][winnerIndex]
    assert.equal(pending.status, 'PENDING_CONFIRMATION')
    assert.equal(pending.amount, 105.01)
    assert.equal((await doc('refund-document')).status, 404, 'reservation does not create a receipt')
    assert.deepEqual(await (await refundRequest(winningReservation)).json(), pending, 'lost reserve response replays the reservation')
    const resumed = await (await call(`/api/bill/check?checkId=${check}`, { method: 'GET' })).json()
    assert.equal(resumed.refund.attemptKey, pending.attemptKey)
    const confirm = { ...winningReservation, step: 'confirm', moneyReturned: true }
    assert.equal((await refundRequest({ ...confirm, moneyReturned: false })).status, 400)
    if (method !== 'CASH') assert.equal((await refundRequest(confirm)).status, 400, 'external evidence is required')
    const evidence = method === 'CASH' ? confirm : { ...confirm, externalReference: `fixture-${randomUUID()}`, returnedAt: pending.requestedAt.slice(0, 19) + 'Z' }
    const confirmations = await Promise.all([refundRequest(evidence), refundRequest(evidence)])
    for (const res of confirmations) assert.equal(res.status, 200, await res.clone().text())
    const [refund, replay] = await Promise.all(confirmations.map(res => res.json()))
    assert.deepEqual(replay, refund)
    assert.equal(refund.status, 'CONFIRMED')
    assert.equal(refund.confirmationSource, method === 'CASH' ? 'STAFF_CONFIRMED_CASH' : 'STAFF_RECONCILED_EXTERNAL')
    assert.equal(refund.invoiceNumber, paid.invoiceNumber)
    assert.equal(refund.amount, 105.01)
    assert.equal(refund.tax, 5.01)
    assert.equal(refund.refundNumber, `RF-${paid.invoiceNumber}`)
    assert.equal((await refundRequest(rival.attemptKey === pending.attemptKey ? reserve : rival)).status, 409)
    const receipt = await (await doc('refund-document')).json()
    assert.equal(receipt.type, 'restaurant_refund_receipt')
    assert.equal(receipt.refundNumber, refund.refundNumber)
    assert.equal(receipt.restaurant.gstin, 'TEST-GSTIN')
    assert.equal(receipt.restaurant.fssai, 'TEST-FSSAI')
    assert.equal(receipt.taxBreakup.cgstAmount + receipt.taxBreakup.sgstAmount, 5.01)
    assert.equal(receipt.taxBreakup.rate, null, 'historical rates must not be fabricated')
    const { refund: invoiceRefund, ...unchangedInvoice } = await (await doc()).json()
    assert.deepEqual(unchangedInvoice, Object.fromEntries(Object.entries(original).filter(([key]) => key !== 'refund')))
    assert.deepEqual(invoiceRefund, refund)
    assert.deepEqual(snapshot(check), before)
    assert.equal(sql(`select jsonb_agg(to_jsonb(o) order by o.id) from public.orders o where check_id='${check}'`), beforeOrders)
    assert.equal(sql(`select count(*) from public.security_logs where tenant_id='${tenant}' and action='RESTAURANT_REFUND_CONFIRMED' and meta like '%${refund.refundNumber} %'`), '1')
    console.log(`PASS ${method}: immutable seller/tax data, isolated full return, evidence, concurrent claim and confirmation, original invoice and ledger, one receipt/audit event`)
  }
  sql(`insert into auth.users(id, email) values ('${owner}','refund-owner@invalid.test');
    insert into public.profiles(id, tenant_id, name, email, role) values ('${owner}','${tenant}','Fixture owner','refund-owner@invalid.test','Owner')
    on conflict(id) do update set tenant_id=excluded.tenant_id, role='Owner', role_id=null, active=true;`)
  const { session, check } = newCheck(false, 105, 5)
  sql(`update public.orders set applied_tax_rate=5 where check_id='${check}';
    insert into public.orders(tenant_id,table_id,table_session_id,check_id,status,total,items_total,tax,applied_tax_rate)
      values ('${tenant}','${table}','${session}','${check}','SERVED',118,100,18,18);
    update public.table_checks set total=223 where id='${check}';
    update public.tenants set tax_rate=28 where id='${tenant}';
    update public.table_sessions set status='ENDED', ended_at=now() where id='${session}';`)
  await sendEndedCheckPayment(call, createEndedCheckAttempt(check, session, 'CASH', 223))
  const doc = (format = 'document') => call(`/api/bill/check?checkId=${check}&format=${format}`, { method: 'GET' })
  const mixed = await (await doc()).json()
  assert.equal(mixed.grandTotal, 223)
  assert.equal(mixed.taxBreakup.rate, null)
  assert.equal(mixed.taxBreakup.totalTax, 23)
  assert.deepEqual(mixed.taxBreakup.rates.sort((a: { rate: number }, b: { rate: number }) => a.rate - b.rate),
    [{rate: 5, taxable: 100, tax: 5}, {rate: 18, taxable: 100, tax: 18}])
  const pending = await (await refundRequest({ checkId: check, sessionId: session, attemptKey: randomUUID(), step: 'reserve', reason: 'Fixture return' })).json()
  assert.equal(pending.status, 'PENDING_CONFIRMATION')
  sql(`update public.staff set active=false where id='${actor}'`)
  const recovery = { checkId: check, sessionId: session, step: 'reconcile', moneyReturned: true, operatorUnavailable: true,
    evidence: 'Verified original till record; cashier disabled', returnedAt: pending.requestedAt.slice(0, 19) + 'Z' }
  assert.equal((await refundRequest(recovery)).status, 403, 'non-owner cannot reconcile')
  asOwner = true
  actorTenant = otherTenant
  assert.equal((await refundRequest(recovery)).status, 403, 'cross-tenant owner is denied')
  actorTenant = tenant
  assert.equal((await refundRequest({...recovery, evidence: ''})).status, 400)
  const reconciled = await Promise.all([refundRequest(recovery), refundRequest(recovery)])
  for (const res of reconciled) assert.equal(res.status, 200, await res.clone().text())
  assert.deepEqual(await reconciled[0].json(), await reconciled[1].json())
  assert.equal(sql(`select count(*) from public.security_logs where user_id='${owner}' and action='RESTAURANT_REFUND_RECONCILED'`), '1')
  assert.deepEqual((await (await doc('refund-document')).json()).taxBreakup.rates.sort((a: { rate: number }, b: { rate: number }) => a.rate - b.rate), mixed.taxBreakup.rates)
  for (const tableName of ['table_checks', 'orders', 'check_payments', 'tenants', 'settings', 'restaurant_check_refunds']) {
    failBillRead = tableName
    for (const format of ['document', 'refund-document']) {
      const failing = await doc(format)
      assert.equal(failing.status, 503, `${tableName} failed for ${format}`)
      assert.equal('grandTotal' in await failing.json(), false)
    }
  }
  console.log('PASS applied mixed rates despite settings change, owner-only concurrent recovery, and retryable required-query failures')
}

// This additional sitting must not affect the earlier fixed diner numbering.
actorTenant = tenant
const kotSitting = newCheck(false, 20)
const kotOrder = sql(`select id from public.orders where check_id='${kotSitting.check}'`)
sql(`update public.orders set status='READY' where id='${kotOrder}';
  insert into public.order_items(order_id,name,price,quantity,status,kot_number) values
    ('${kotOrder}','First KOT',10,1,'SERVED',1),('${kotOrder}','Second KOT',10,1,'READY',2),('${kotOrder}','Cancelled line',0,1,'CANCELLED',2);
  alter table public.orders add constraint reject_kot_parent_for_test check(id <> '${kotOrder}' or status <> 'SERVED') not valid`)
const serveKot = (kotNumber: number) => ordersRoute(new Request(`${rest}/functions/v1/orders/${kotOrder}`, {
  method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ status: 'SERVED', kotNumber }),
}))
assert.equal((await serveKot(2)).status, 500)
assert.equal(sql(`select status from public.order_items where order_id='${kotOrder}' and name='Second KOT'`), 'READY')
sql(`alter table public.orders drop constraint reject_kot_parent_for_test;
  update public.order_items set status='READY' where order_id='${kotOrder}' and kot_number=1`)
const servedTickets = await Promise.all([serveKot(1), serveKot(2)])
for (const res of servedTickets) assert.equal(res.status, 200, await res.clone().text())
assert.equal(sql(`select status from public.orders where id='${kotOrder}'`), 'SERVED')
assert.equal((await readWorkspaceChecks(db, tenant, [kotSitting.check]))[kotSitting.check].allServed, true)
const versionAfterServing = sql(`select updated_at from public.orders where id='${kotOrder}'`)
assert.equal((await serveKot(2)).status, 200)
assert.equal(sql(`select updated_at from public.orders where id='${kotOrder}'`), versionAfterServing)
assert.equal(sql(`select status from public.order_items where order_id='${kotOrder}' and name='Cancelled line'`), 'CANCELLED')
console.log('PASS KOT Edge/PostgREST: parent failure rolls back items, concurrent service derives the parent, and retry is idempotent')

// Hold the row at the point where checkout has updated the order but not yet
// ended the session. A KOT retry must not wait on it while holding the session.
const checkout = spawn('docker', ['exec', '-i', container, 'psql', '-U', 'postgres', '-XqAt', '-v', 'ON_ERROR_STOP=1'], { stdio: ['pipe', 'pipe', 'inherit'] })
const checkoutClosed = new Promise<number | null>(resolve => checkout.once('close', resolve))
try {
  const locked = new Promise<void>((resolve, reject) => {
    let output = ''
    checkout.stdout.on('data', chunk => {
      output += chunk.toString()
      if (output.includes('checkout_order_locked\n')) resolve()
    })
    checkout.once('error', reject)
    checkout.once('close', () => reject(new Error('Checkout lock fixture exited before locking the order')))
  })
  checkout.stdin.write(`begin; set local idle_in_transaction_session_timeout='12s'; select 1 from public.orders where id='${kotOrder}' for update;\n\\echo checkout_order_locked\n`)
  await locked
  const busy = await serveKot(2)
  assert.equal(busy.status, 409, await busy.clone().text())
  assert.equal((await busy.json()).code, 'order_busy')
  checkout.stdin.end(`select public.settle_check_cash_tx('${tenant}','${kotSitting.check}',null,'kot-checkout-lock-test',null);\ncommit;\n`)
  assert.equal(await checkoutClosed, 0)
} finally {
  if (!checkout.stdin.destroyed && !checkout.stdin.writableEnded) checkout.stdin.end('rollback;\n')
  await checkoutClosed
}
assert.equal(snapshot(kotSitting.check).status, 'PAID')
assert.equal(snapshot(kotSitting.check).session, 'ENDED')
assert.equal(snapshot(kotSitting.check).ledger.length, 1)
console.log('PASS KOT/checkout lock conflict returns 409 without deadlocking payment or duplicating settlement')
