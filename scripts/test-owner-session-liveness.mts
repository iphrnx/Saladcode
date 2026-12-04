import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

// Exercise the real Edge guard. Only GoTrue and PostgREST transports are
// fixtures; the separate SQL rehearsal verifies the liveness RPC itself.
const user = randomUUID(), session = randomUUID(), tenant = randomUUID(), other = randomUUID()
let verified = true, status: 'active' | 'revoked' | 'unavailable' = 'active', checks = 0
let tenantActive = true
const token = (sessionId: string | undefined = session) => `fixture.${Buffer.from(JSON.stringify({ sub: user, session_id: sessionId })).toString('base64url')}.fixture`
const app = await build({ entryPoints: ['supabase/functions/_shared/auth.ts'], bundle: true, write: false, format: 'iife', globalName: 'underTest', plugins: [{
  name: 'isolated-auth', setup(b) {
    b.onResolve({ filter: /^\.\/db\.ts$/ }, () => ({ path: 'db', namespace: 'fixture' }))
    b.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents: 'export const admin = () => fixture.db; export const asUser = () => fixture.user;' }))
  },
}] })
const guard = runInNewContext(`${app.outputFiles[0].text}\nunderTest.guard`, {
  URL, Response, atob, console, Deno: { env: { get: () => undefined } },
  fixture: {
    user: { auth: { getUser: async () => verified ? { data: { user: { id: user } } } : { error: true } } },
    db: {
      from: (table: string) => {
        assert.equal(table, 'profiles')
        return { select: () => ({ eq: (_key: string, id: string) => {
          assert.equal(id, user)
          return { maybeSingle: async () => ({ data: { id: user, tenant_id: tenant, active: true, tenant: { active: tenantActive }, role: 'Owner', role_id: null } }) }
        } }) }
      },
      rpc: async (name: string, input: {p_user: string, p_session: string}) => {
        assert.equal(name, 'is_live_auth_session'); assert.equal(input.p_user, user); assert.equal(input.p_session, session)
        checks++
        if (status === 'unavailable') throw new Error('fixture unavailable')
        return { data: status === 'active' }
      },
    },
  },
})
const req = (jwt = token(), tenantId = tenant) => new Request('http://127.0.0.1/fixture', {
  headers: { authorization: `Bearer ${jwt}`, 'x-tenant-id': tenantId },
})
assert.equal((await guard(req(), { permission: 'orders.view' })).ok, true)
assert.equal((await guard(req(token(), other), { permission: 'orders.view' })).response.status, 403)
tenantActive = false
assert.equal((await guard(req(), { permission: 'orders.view' })).response.status, 401)
tenantActive = true
status = 'revoked'
assert.equal((await guard(req(), { permission: 'orders.view' })).response.status, 401)
status = 'unavailable'
assert.equal((await guard(req(), { permission: 'orders.view' })).response.status, 401)
const previousChecks = checks
assert.equal((await guard(req(token('not-a-session-id')), { permission: 'orders.view' })).response.status, 401)
verified = false
assert.equal((await guard(req(), { permission: 'orders.view' })).response.status, 401)
assert.equal(checks, previousChecks, 'Do not check malformed claims or unverified bearers against privileged data')
console.log('PASS real Edge guard: active owner, cross-tenant denial, revoked and unavailable sessions, verified-user binding')
