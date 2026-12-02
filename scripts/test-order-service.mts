import assert from 'node:assert/strict'
import { isNewerOrderVersion, mergeFloorOrders, serviceIsComplete } from '../src/lib/order-service'

const early = '2026-12-01T12:00:00.000001+00:00'
const late = '2026-12-01T12:00:00.000002+00:00'
const served = { id: 'shown', status: 'SERVED', updatedAt: late }
const waiting = { orderCount: 2, unservedOrders: [{ id: 'hidden', updatedAt: early }] }
assert.equal(isNewerOrderVersion(late, early), true)
assert.equal(isNewerOrderVersion(early, late), false)
assert.equal(isNewerOrderVersion(undefined, late), false)
assert.equal(serviceIsComplete(waiting, [served]), false)
assert.equal(serviceIsComplete(waiting, [served, { id: 'hidden', status: 'SERVED', updatedAt: early }]), false)
assert.equal(serviceIsComplete(waiting, [served, { id: 'hidden', status: 'SERVED', updatedAt: late }]), true)
assert.equal(serviceIsComplete(waiting, [served, { id: 'hidden', status: 'CANCELLED', updatedAt: late }]), true)
assert.equal(serviceIsComplete({ orderCount: 0, unservedOrders: [] }, []), false)
assert.equal(serviceIsComplete({ orderCount: 2, unservedOrders: [] }, [served, { id: 'new', status: 'PENDING' }]), false)
assert.equal(serviceIsComplete({ orderCount: 2, unservedOrders: [] }, [served]), true)
const floor = [{ id: 'shown', status: 'READY', updated_at: early }, { id: 'older-floor-order', status: 'PENDING', updated_at: early }]
assert.deepEqual(mergeFloorOrders(floor, [served, served]).map(o => [o.id, o.status]), [['shown', 'SERVED'], ['older-floor-order', 'PENDING']])
assert.equal(mergeFloorOrders([{ id: 'shown', status: 'CANCELLED', updated_at: late }], [{ ...served, updatedAt: early }])[0].status, 'CANCELLED')
console.log('PASS complete-session service, cutoff/versions, newly added orders and de-duplicated POS reconciliation')
