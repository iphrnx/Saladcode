import type { admin } from './db.ts';

export type WorkspaceService = { orderCount: number; unservedOrders: { id: string; updatedAt: string; status: string; quantity: number }[] };

/** Unlike a bill, service belongs to a session, including orders not on its current check. */
export async function readWorkspaceService(db: ReturnType<typeof admin>, tenantId: string, sessionIds: string[]) {
  const service: Record<string, WorkspaceService> = {};
  for (const id of sessionIds) service[id] = { orderCount: 0, unservedOrders: [] };
  const pageSize = 500;
  for (let i = 0; i < sessionIds.length; i += 80) {
    const batch = sessionIds.slice(i, i + 80);
    let after: string | undefined;
    for (;;) {
      let query = db.from('orders').select('id,table_session_id,status,updated_at,items:order_items(status,quantity)')
        .eq('tenant_id', tenantId).in('table_session_id', batch).not('status', 'in', '(CANCELLED,REJECTED)')
        .order('id').limit(pageSize);
      if (after) query = query.gt('id', after);
      const { data, error } = await query;
      if (error) throw error;
      const rows = data ?? [];
      for (const row of rows) {
        const summary = service[row.table_session_id];
        summary.orderCount++;
        if (!['SERVED', 'COMPLETED'].includes(row.status)) summary.unservedOrders.push({ id: row.id, updatedAt: row.updated_at,
          status: row.status, quantity: (row.items ?? []).reduce((n, item) => n + (['CANCELLED', 'SERVED', 'COMPLETED'].includes(item.status) ? 0 : item.quantity), 0) });
      }
      if (rows.length < pageSize) break;
      after = rows[rows.length - 1].id;
    }
  }
  return service;
}

type WorkspaceCheck = {
  sessionId: string | null;
  anchorSessionId: string | null;
  orderSessionIds: (string | null)[];
  orderCount: number;
  allServed: boolean;
  unservedOrders: { id: string; updatedAt: string }[];
  viewBillScopeValid?: boolean;
  status: string;
  invoiceNumber: string | null;
  closedAt: string | null;
  subtotal: number;
  tax: number;
  serviceCharge: number;
  total: number;
  paid: number;
  outstanding: number;
};

/** Staff-only projection of the same priced orders and succeeded ledger payments as Bill. */
export async function readWorkspaceChecks(db: ReturnType<typeof admin>, tenantId: string, ids: string[]) {
  const checks: Record<string, WorkspaceCheck> = {};
  // Page check membership and ledger rows independently of the Orders board window.
  const pageSize = 500;
  for (let i = 0; i < ids.length; i += 80) {
    const batch = ids.slice(i, i + 80);
    const result = await db.from('table_checks')
      .select('id,session_id,anchor_session_id,status,invoice_number,closed_at,subtotal,discount,tax,service_charge,total,paid_total')
      .eq('tenant_id', tenantId).in('id', batch);
    if (result.error) throw result.error;
    for (const c of result.data ?? []) {
      const paid = c.status === 'PAID';
      checks[c.id] = {
        sessionId: c.session_id, anchorSessionId: c.anchor_session_id, orderSessionIds: [],
        orderCount: 0, allServed: true, unservedOrders: [], status: c.status, invoiceNumber: c.invoice_number, closedAt: c.closed_at,
        subtotal: paid ? Number(c.subtotal ?? 0) - Number(c.discount ?? 0) : 0,
        tax: paid ? Number(c.tax ?? 0) : 0, serviceCharge: paid ? Number(c.service_charge ?? 0) : 0,
        total: paid ? Number(c.total ?? 0) : 0, paid: paid ? Number(c.paid_total ?? 0) : 0, outstanding: 0,
      };
    }
    // Check all session membership, not just orders on the check or on the board.
    // A legacy unlinked order or a second check must not be silently omitted.
    const sessionChecks = new Map<string, string[]>();
    for (const c of result.data ?? []) {
      const session = c.session_id ?? c.anchor_session_id;
      if (!session || (c.anchor_session_id && c.anchor_session_id !== session)) continue;
      const ids = sessionChecks.get(session) ?? [];
      ids.push(c.id);
      sessionChecks.set(session, ids);
      checks[c.id].viewBillScopeValid = true;
    }
    for (let after = ''; sessionChecks.size;) {
      let query = db.from('orders').select('id,table_session_id,check_id')
        .eq('tenant_id', tenantId).in('table_session_id', [...sessionChecks.keys()])
        .not('status', 'in', '(CANCELLED,REJECTED)').order('id').limit(pageSize);
      if (after) query = query.gt('id', after);
      const { data, error } = await query;
      if (error) throw error;
      for (const row of data ?? []) {
        for (const id of sessionChecks.get(row.table_session_id) ?? []) {
          if (id !== row.check_id) checks[id].viewBillScopeValid = false;
        }
      }
      if (!data || data.length < pageSize) break;
      after = data[data.length - 1].id;
    }
    let ordersDone = false, paymentsDone = false;
    for (let offset = 0; !ordersDone || !paymentsDone; offset += pageSize) {
      const [orders, payments] = await Promise.all([
        ordersDone ? null : db.from('orders')
          .select('id,check_id,table_session_id,status,updated_at,total,items_total,discount,tax,service_charge')
          .eq('tenant_id', tenantId).in('check_id', batch).not('status', 'in', '(CANCELLED,REJECTED)')
          .order('id').range(offset, offset + pageSize - 1),
        paymentsDone ? null : db.from('check_payments').select('check_id,amount')
          .eq('tenant_id', tenantId).in('check_id', batch).eq('status', 'SUCCEEDED')
          .order('id').range(offset, offset + pageSize - 1),
      ]);
      if (orders?.error || payments?.error) throw orders?.error ?? payments?.error;
      ordersDone = (orders?.data?.length ?? 0) < pageSize;
      paymentsDone = (payments?.data?.length ?? 0) < pageSize;
      for (const o of orders?.data ?? []) {
        const c = checks[o.check_id];
        if (!c) continue;
        if (!c.orderSessionIds.includes(o.table_session_id)) c.orderSessionIds.push(o.table_session_id);
        if (!['SERVED', 'COMPLETED'].includes(o.status)) {
          c.allServed = false;
          c.unservedOrders.push({ id: o.id, updatedAt: o.updated_at });
        }
        if (o.status === 'PENDING_ACTIVATION') continue;
        c.orderCount++;
        if (c.status === 'PAID') continue;
        c.subtotal += Number(o.items_total ?? 0) - Number(o.discount ?? 0);
        c.tax += Number(o.tax ?? 0);
        c.serviceCharge += Number(o.service_charge ?? 0);
        c.total += Number(o.total ?? 0);
      }
      for (const p of payments?.data ?? []) {
        const c = checks[p.check_id];
        if (c && c.status !== 'PAID') c.paid += Number(p.amount ?? 0);
      }
    }
  }
  for (const c of Object.values(checks)) {
    if (c.orderSessionIds.some(id => id !== (c.sessionId ?? c.anchorSessionId))) c.viewBillScopeValid = false;
    c.subtotal = +c.subtotal.toFixed(2);
    c.tax = +c.tax.toFixed(2);
    c.serviceCharge = +c.serviceCharge.toFixed(2);
    c.total = +c.total.toFixed(2);
    c.paid = +c.paid.toFixed(2);
    c.outstanding = +Math.max(0, c.total - c.paid).toFixed(2);
  }
  return checks;
}
