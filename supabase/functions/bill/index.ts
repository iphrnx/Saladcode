// deno-lint-ignore-file no-explicit-any
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { guard, tableSession } from "../_shared/auth.ts";
import { publishToDiner, publishToStaff } from "../_shared/realtime.ts";
import { admin } from "../_shared/db.ts";
import { json, preflight, subPath } from "../_shared/http.ts";
import { hasEffectivePermission } from "../_shared/permissions.ts";

/**
 * /functions/v1/bill/:orderId
 *   GET   finalized bill data for an order
 *
 * Ported from src/app/api/bill/[orderId]/route.ts. The Next version looked the
 * order up by `id` alone — every read here is scoped to the caller's tenant.
 *
 * Two callers are legitimate:
 *   * an owner or staff member with `orders.view` — the POS Bill button
 *   * the diner whose table session produced the order — the "View Bill" link
 *     on the session-ended screen. `window.open` cannot attach an auth header,
 *     so that path passes `?sessionToken=` instead, and the lookup is pinned to
 *     that session so a diner can only ever read their own bill.
 */

Deno.serve(async (req: Request) => {
  const pf = preflight(req);
  if (pf) return pf;

  const url = new URL(req.url);
  const segments = subPath(req, "bill");
  const orderId = segments[0] ?? url.searchParams.get("orderId") ?? url.searchParams.get("id");

  try {
    // The consolidated check lives beside the single-order bill. Same function
    // because they are the same subject — money owed for food — and splitting
    // them would mean two places that must agree about tax and totalling.
    if (segments[0] === "settle-cash") {
      if (req.method !== "POST") return json(req, { error: "Method not allowed" }, 405);
      return await settleCash(req);
    }
    if (segments[0] === "check") {
      if (req.method !== "GET") return json(req, { error: "Method not allowed" }, 405);
      return await getCheck(req);
    }
    if (segments[0] === "payment") {
      if (req.method !== "POST") return json(req, { error: "Method not allowed" }, 405);
      return await recordPayment(req);
    }
    if (segments[0] === "refund") {
      if (req.method !== "POST") return json(req, { error: "Method not allowed" }, 405);
      return await refund(req);
    }
    if (segments[0] === "finalize") {
      if (req.method !== "POST") return json(req, { error: "Method not allowed" }, 405);
      return await finalize(req);
    }

    if (req.method !== "GET") return json(req, { error: "Method not allowed" }, 405);
    return await get(req, orderId);
  } catch (err) {
    if (req.method === "GET") {
      console.error("Bill read failed", (err as Error).message);
      return json(req, { error: "Could not load the complete bill. Please try again." }, 503);
    }
    return json(req, { error: (err as Error).message ?? "Unexpected error" }, 500);
  }
});

/**
 * The table's open check, with everything the bill needs.
 *
 * Resolved from a session id or a table id, always inside the caller's tenant.
 * The totals are the orders that are actually on the bill: held orders are
 * excluded, cancelled ones too, so a check can never quote food that was not
 * accepted or was called off.
 */
async function checkForTenant(
  tenantId: string,
  sessionId: string | null,
  checkId: string | null = null,
): Promise<{ check: any; orders: any[]; payments: any[]; gstin: string | null; fssai: string | null; tenant: any; table: any } | null> {
  const db = admin();

  // A named check wins.
  if (checkId) {
    const { data: named, error } = await db
      .from("table_checks")
      .select("*")
      .eq("tenant_id", tenantId)
      .eq("id", checkId)
      .maybeSingle();
    if (error) throw new Error("Check lookup failed");
    if (!named) return null;
    return await loadCheck(tenantId, named);
  }

  // Strictly session-scoped: each diner session has its own independent bill.
  // Never fall back to table_id alone, which would merge or leak another sitting's check.
  if (sessionId) {
    const { data: sessionCheck, error: sessionError } = await db
      .from("table_checks")
      .select("*")
      .eq("tenant_id", tenantId)
      .eq("session_id", sessionId)
      .order("opened_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (sessionError) throw new Error("Session check lookup failed");
    if (sessionCheck) {
      return await loadCheck(tenantId, sessionCheck);
    }

    const { data: anchoredCheck, error: anchorError } = await db
      .from("table_checks")
      .select("*")
      .eq("tenant_id", tenantId)
      .eq("anchor_session_id", sessionId)
      .order("opened_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (anchorError) throw new Error("Anchored check lookup failed");
    if (anchoredCheck) {
      return await loadCheck(tenantId, anchoredCheck);
    }
  }

  return null;
}

/**
 * Controlled backfill: attach unassigned legacy orders for this session to the check.
 * Surfaces any failure so that bills and settlements are never computed with missing orders.
 */
async function backfillSessionOrders(
  db: any,
  tenantId: string,
  checkId: string,
  sessionId: string,
): Promise<void> {
  const { data: unassigned, error: checkErr } = await db
    .from("orders")
    .select("id")
    .eq("tenant_id", tenantId)
    .eq("table_session_id", sessionId)
    .is("check_id", null)
    .neq("status", "CANCELLED");

  if (checkErr) {
    throw new Error(`Failed to verify unassigned session orders: ${checkErr.message}`);
  }

  if (unassigned && unassigned.length > 0) {
    const { error: updateErr } = await db
      .from("orders")
      .update({ check_id: checkId })
      .eq("tenant_id", tenantId)
      .eq("table_session_id", sessionId)
      .is("check_id", null);

    if (updateErr) {
      throw new Error(`Failed to attach unassigned orders to bill: ${updateErr.message}`);
    }
  }
}

/** Everything a bill needs, for one check that has already been resolved. */
async function loadCheck(tenantId: string, open: any, scopedOrders?: any[]) {
  const db = admin();
  // Controlled backfill: if unassigned legacy orders exist in this session,
  // attach them to the open check and strictly surface any failure before computing totals.
  if (!scopedOrders && open.id && open.session_id && open.status === "OPEN") {
    await backfillSessionOrders(db, tenantId, open.id, open.session_id);
  }

  let orderQuery = db
    .from("orders")
    .select("*, items:order_items(*)")
    .eq("tenant_id", tenantId)
    .neq("status", "PENDING_ACTIVATION")
    .neq("status", "CANCELLED");

  if (open.id) {
    orderQuery = orderQuery.eq("check_id", open.id);
  } else if (open.session_id) {
    orderQuery = orderQuery.eq("table_session_id", open.session_id);
  }

  const [ordersResult, paymentsResult, settingsResult, tenantResult] = await Promise.all([
    scopedOrders ? { data: scopedOrders, error: null } : orderQuery.order("created_at", { ascending: true }),
    // Every payment, including reversed ones: a refund is a line on the bill,
    // not a number that quietly disappeared from it.
    db
      .from("check_payments")
      .select("id, amount, method, status, created_at, note")
      .eq("tenant_id", tenantId)
      .eq("check_id", open.id)
      .order("created_at", { ascending: true }),
    db.from("settings").select("key, value").eq("tenant_id", tenantId),
    db.from("tenants").select("*").eq("id", tenantId).maybeSingle(),
  ]);
  const { data: orders } = ordersResult, { data: payments } = paymentsResult, { data: settings } = settingsResult, { data: tenant } = tenantResult;
  if (ordersResult.error || paymentsResult.error || settingsResult.error || tenantResult.error ||
      !Array.isArray(orders) || !Array.isArray(payments) || !Array.isArray(settings) || !tenant?.name ||
      orders.some((o: any) => !Array.isArray(o.items)) ||
      (open.status === "PAID" && (!orders.length || (Number(open.paid_total) > 0 && !payments.length)))) {
    throw new Error("Required bill orders, payments or seller information could not be verified");
  }
  if (open.invoice_identity && !open.invoice_identity.restaurant?.name) throw new Error("Invalid issued seller snapshot");

  const settingsMap: Record<string, string> = {};
  for (const row of settings ?? []) settingsMap[row.key] = row.value;

  // Resolve table information:
  // 1. check.table_id directly
  // 2. check.session_id -> table_sessions(table_id)
  // 3. check's orders -> order.table_id or order.table_session_id -> table_sessions(table_id)
  let resolvedTableId = open.table_id ?? null;
  if (!resolvedTableId && open.session_id) {
    const { data: sess } = await db
      .from("table_sessions")
      .select("table_id")
      .eq("id", open.session_id)
      .eq("tenant_id", tenantId)
      .maybeSingle();
    resolvedTableId = sess?.table_id ?? null;
  }
  if (!resolvedTableId && orders && orders.length > 0) {
    for (const ord of orders) {
      if (ord.table_id) {
        resolvedTableId = ord.table_id;
        break;
      }
      if (ord.table_session_id) {
        const { data: sess } = await db
          .from("table_sessions")
          .select("table_id")
          .eq("id", ord.table_session_id)
          .eq("tenant_id", tenantId)
          .maybeSingle();
        if (sess?.table_id) {
          resolvedTableId = sess.table_id;
          break;
        }
      }
    }
  }

  let tableRecord: { id: string; name: string; seats: number; area: string } | null = null;
  if (resolvedTableId) {
    const { data: t } = await db
      .from("tables")
      .select("id, name, seats, area")
      .eq("id", resolvedTableId)
      .eq("tenant_id", tenantId)
      .maybeSingle();
    if (t) {
      tableRecord = t;
    }
  }

  return {
    check: open,
    orders: orders ?? [],
    payments: payments ?? [],
    gstin: settingsMap.gstin || null,
    fssai: settingsMap.fssai || null,
    tenant,
    table: tableRecord,
  };
}

/** The Orders menu is a read-only document, not a repair or settlement path. */
async function ordersViewCheck(req: Request, tenantId: string, sessionId: string | null, checkId: string | null) {
  const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
  if (!sessionId || !checkId || !uuid.test(sessionId) || !uuid.test(checkId)) {
    return json(req, { error: "Select an exact session and check." }, 400);
  }
  const db = admin();
  const ignored = "(CANCELLED,REJECTED)";
  const [checkResult, sessionResult, foreignOrders] = await Promise.all([
    db.from("table_checks").select("*").eq("tenant_id", tenantId).eq("id", checkId).maybeSingle(),
    db.from("table_sessions").select("status").eq("tenant_id", tenantId).eq("id", sessionId).maybeSingle(),
    db.from("orders").select("id").eq("tenant_id", tenantId).eq("check_id", checkId)
      .not("status", "in", ignored).or(`table_session_id.neq.${sessionId},table_session_id.is.null`).limit(1),
  ]);
  if (checkResult.error || sessionResult.error || foreignOrders.error) throw new Error("Could not verify the selected bill");
  const check = checkResult.data;
  if (!check || !sessionResult.data || (check.session_id ?? check.anchor_session_id) !== sessionId ||
      (check.anchor_session_id && check.anchor_session_id !== sessionId)) {
    return json(req, { error: "No bill for that session." }, 404);
  }
  if (foreignOrders.data?.length) return json(req, { error: "This check is not exclusive to the selected session." }, 409);
  const issued = check.status === "PAID" && Boolean(check.invoice_number);
  if (!issued && (!['ACTIVE', 'ENDED'].includes(sessionResult.data.status) || !['OPEN', 'UNSETTLED'].includes(check.status) || check.invoice_number)) {
    return json(req, { error: "No payable bill for that session." }, 409);
  }
  const orders: any[] = [];
  const pageSize = 250;
  let after: string | undefined;
  for (;;) {
    let query = db.from("orders").select("*, items:order_items(*)").eq("tenant_id", tenantId)
      .eq("table_session_id", sessionId).not("status", "in", ignored).order("id").limit(pageSize);
    if (after) query = query.gt("id", after);
    const { data, error } = await query;
    if (error || !data) throw new Error("Could not read all session orders");
    for (const order of data) {
      if (order.check_id !== checkId || !["SERVED", "COMPLETED"].includes(order.status)) {
        return json(req, { error: "All orders must be served and belong to this session's check before it can be viewed." }, 409);
      }
      if (!Array.isArray(order.items)) throw new Error("Could not verify bill items");
      const items = order.items.filter((item: any) => item.status !== "CANCELLED");
      // Use stored charged amounts. Do not invent a new tax or discount when
      // historical records disagree about what was charged for a voided line.
      if (!issued && items.length !== order.items.length && Math.round(Number(order.items_total) * 100) !==
          items.reduce((n: number, item: any) => n + Math.round(Number(item.price) * 100) * Number(item.quantity), 0)) {
        return json(req, { error: "Cancelled items have not been reconciled with this bill." }, 409);
      }
      if (items.length) orders.push({ ...order, items });
    }
    if (data.length < pageSize) break;
    after = data[data.length - 1].id;
  }
  if (!orders.length) return json(req, { error: "No items to bill for this session." }, 404);
  orders.sort((a, b) => a.order_number - b.order_number);
  return loadCheck(tenantId, check, orders);
}

/**
 * The consolidated check, rendered in the same shape as the single-order bill.
 *
 * The diner's bill has always been one document; the only thing that changes
 * here is what it is about — the whole sitting, not the last order placed.
 * Keeping the shape identical means the same dialog draws it, the same print
 * template prints it, and nothing has to be maintained twice.
 */
function appliedGst(orders: any[], totalTax: number) {
  const buckets = new Map<number | null, { rate: number | null; taxable: number; tax: number }>();
  for (const order of orders) {
    const rate = order.applied_tax_rate == null ? null : Number(order.applied_tax_rate);
    const row = buckets.get(rate) ?? { rate, taxable: 0, tax: 0 };
    row.taxable += Math.round((Number(order.items_total) - Number(order.discount)) * 100);
    row.tax += Math.round(Number(order.tax) * 100);
    buckets.set(rate, row);
  }
  const gstTotalPaise = Math.round(totalTax * 100);
  const cgstPaise = Math.ceil(gstTotalPaise / 2);
  const rows = [...buckets.values()].reduce((sum, row) => sum + row.tax, 0) === gstTotalPaise
    ? [...buckets.values()].map(row => ({ ...row, taxable: row.taxable / 100, tax: row.tax / 100 })) : [];
  const rate = rows.length === 1 ? rows[0].rate : null;
  return { rate, cgstRate: rate == null ? null : rate / 2, sgstRate: rate == null ? null : rate / 2,
    cgstAmount: cgstPaise / 100, sgstAmount: (gstTotalPaise - cgstPaise) / 100, totalTax, rates: rows };
}

function dinerDocument(
  check: any,
  orders: any[],
  payments: any[],
  gstin: string | null,
  tenant: any,
  table: { name: string; seats?: number; area?: string } | null = null,
  fssai: string | null = null,
  preserveIssued = false,
) {
  const isPaidCheck = check.status === "PAID" && check.total != null && (preserveIssued || Number(check.total) > 0);
  const total = isPaidCheck ? Number(check.total) : +orders.reduce((s: number, o: any) => s + Number(o.total), 0).toFixed(2);
  const tax = isPaidCheck && check.tax != null ? Number(check.tax) : +orders.reduce((s: number, o: any) => s + Number(o.tax), 0).toFixed(2);
  const subtotal = isPaidCheck && check.subtotal != null ? Number(check.subtotal) : +orders.reduce((s: number, o: any) => s + Number(o.items_total), 0).toFixed(2);
  const discount = isPaidCheck && check.discount != null ? Number(check.discount) : +orders.reduce((s: number, o: any) => s + Number(o.discount), 0).toFixed(2);
  const serviceCharge = isPaidCheck && check.service_charge != null ? Number(check.service_charge) : +orders.reduce((s: number, o: any) => s + Number(o.service_charge), 0).toFixed(2);
  // Only succeeded money counts as paid; a voided payment is money that went
  // back, and it is reported separately rather than silently netted off.
  const paid = isPaidCheck && check.paid_total != null
    ? Number(check.paid_total)
    : +payments
        .filter((p: any) => p.status === "SUCCEEDED")
        .reduce((s: number, p: any) => s + Number(p.amount), 0)
        .toFixed(2);
  const refundedTotal = +payments
    .filter((p: any) => p.status === "VOID")
    .reduce((s: number, p: any) => s + Number(p.amount), 0)
    .toFixed(2);

  const identity = check.invoice_identity;

  const items = orders.flatMap((o: any) =>
    (o.items ?? []).map((it: any) => ({
      name: it.name,
      portionId: it.portion_id ?? null,
      portion: it.portion ?? null,
      quantity: it.quantity,
      unitPrice: Number(it.price),
      total: +(Number(it.price) * Number(it.quantity)).toFixed(2),
      notes: it.notes,
      // Which order this line came from, so a diner can reconcile their own.
      orderNumber: o.order_number,
    })),
  );

  return {
    restaurant: identity ? identity.restaurant : {
      name: tenant?.name ?? "Restaurant",
      tagline: tenant?.tagline ?? null,
      logo: tenant?.logo ?? null,
      address: tenant?.address ?? null,
      phone: tenant?.phone ?? null,
      email: tenant?.email ?? null,
      currency: tenant?.currency ?? "INR",
      currencySymbol: tenant?.currency_symbol ?? "₹",
      gstin,
      fssai: fssai ?? null,
    },
    billNumber: check.invoice_number ?? `TABLE-${String(check.id).slice(0, 6).toUpperCase()}`,
    orderNumber: orders.length === 1 ? orders[0].order_number : null,
    orderNumbers: orders.map((o: any) => o.order_number),
    orders: orders.map((o: any) => ({
      id: o.id,
      orderNumber: o.order_number,
      total: Number(o.total),
      subtotal: Number(o.items_total),
      tax: Number(o.tax),
      discount: Number(o.discount),
      createdAt: o.created_at,
      status: o.status,
      items: (o.items ?? []).map((it: any) => ({
        name: it.name,
        portion: it.portion ?? null,
        quantity: it.quantity,
        unitPrice: Number(it.price),
        total: +(Number(it.price) * Number(it.quantity)).toFixed(2),
        notes: it.notes,
        orderNumber: o.order_number,
      })),
    })),
    invoiceDate: check.invoice_date ?? check.opened_at,
    completedAt: check.closed_at,
    invoiceIdentitySource: identity ? "issued_snapshot" : "current_settings",
    table: identity ? identity.table : table && table.name?.trim()
      ? { name: table.name.trim(), seats: Number(table.seats ?? 0), area: table.area?.trim() ?? "" }
      : null,
    orderType: orders[0]?.order_type ?? (table ? "DINE_IN" : "TAKEAWAY"),
    // No customer identity on a session bill.
    customerName: null,
    customerPhone: null,
    servedBy: null,
    items,
    subtotal,
    discount,
    promoCode: null,
    taxableAmount: +(subtotal - discount).toFixed(2),
    taxBreakup: appliedGst(orders, tax),
    serviceCharge,
    grandTotal: total,
    paidTotal: paid,
    refundedTotal: +payments.filter((p: any) => p.status === "VOID")
      .reduce((s: number, p: any) => s + Number(p.amount), 0).toFixed(2),
    outstanding: +Math.max(0, total - paid).toFixed(2),
    payments: payments.map((p: any) => ({
      amount: Number(p.amount),
      method: p.method,
      status: p.status,
      createdAt: p.created_at,
    })),
    paymentMethod: payments.length ? payments[payments.length - 1].method : null,
    paymentStatus: total - paid <= 0.005 ? "PAID" : "UNPAID",
    orderStatus: check.status,
    checkStatus: check.status,
    invoiceNumber: check.invoice_number,
    terms: [
      "This is a session bill, covering every accepted order for this session.",
      "Tax is charged as it was applied to each order at the time it was placed.",
    ],
  };
}

async function getCheck(req: Request): Promise<Response> {
  const url = new URL(req.url);

  // Two callers, one document. Staff authenticate; a diner presents the
  // session token they were given at the table, and the lookup is pinned to
  // that session's table — so a diner can only ever read the bill for the
  // table they are sitting at, never another one and never another tenant.
  const g = await guard(req, { permission: "orders.view" });
  const ordersView = url.searchParams.get("view") === "orders" && url.searchParams.get("format") === "document";
  if (ordersView && !g.ok) return g.response;
  let tenantId: string;
  let sessionId: string | null = url.searchParams.get("sessionId");
  // A sitting, named outright. Staff only — the diner path below pins the
  // lookup to their own session and never reads this.
  let checkId: string | null = url.searchParams.get("checkId");

  if (g.ok) {
    tenantId = g.session.tenantId;
  } else {
    const token = req.headers.get("x-session-token") ?? url.searchParams.get("sessionToken");
    const session = token ? await tableSession(token) : null;
    if (!session) return g.response;
    tenantId = session.tenantId;
    sessionId = session.id;
    checkId = null;
  }

  let data;
  try {
    data = ordersView ? await ordersViewCheck(req, tenantId, sessionId, checkId) : await checkForTenant(tenantId, sessionId, checkId);
  } catch {
    return json(req, { error: "Could not load the complete bill. Please try again." }, 503);
  }
  if (data instanceof Response) return data;
  if (!data) return json(req, { error: "No bill for that table yet." }, 404);

  const { check, orders, payments, gstin } = data;
  const live = orders.filter((o: any) => o.status !== "CANCELLED");
  let fullRefund: any = null;
  if (check.status === "PAID" && check.invoice_number) {
    const canResume = g.ok && hasEffectivePermission(g.session.permissions ?? [], "payments.refund");
    const { data: row, error } = await admin().from("restaurant_check_refunds")
      .select("receipt_number, invoice_number, invoice_date, method, amount, tax, returned_at, confirmed_at, requested_at, attempt_key, actor_id, actor_kind")
      .eq("tenant_id", tenantId).eq("check_id", check.id).maybeSingle();
    if (error) return json(req, { error: "Could not load refund status." }, 503);
    if (row?.confirmed_at) fullRefund = publicRestaurantRefund(row);
    else if (row && g.ok) {
      fullRefund = {
        status: "PENDING_CONFIRMATION", method: row.method, amount: Number(row.amount), requestedAt: row.requested_at,
        ...(canResume && row.actor_id === g.session.subjectId && row.actor_kind === g.session.kind
          ? { attemptKey: row.attempt_key }
          : canResume && g.session.kind === "owner" && g.session.roleName === "Owner" ? { canReconcile: true } : {}),
      };
    }
  }
  const isPaidCheck = check.status === "PAID" && check.total != null && Number(check.total) > 0;
  const total = isPaidCheck ? Number(check.total) : +live.reduce((s: number, o: any) => s + Number(o.total), 0).toFixed(2);
  const tax = isPaidCheck && check.tax != null ? Number(check.tax) : +live.reduce((s: number, o: any) => s + Number(o.tax), 0).toFixed(2);
  const subtotal = isPaidCheck && check.subtotal != null ? Number(check.subtotal) : +live.reduce((s: number, o: any) => s + Number(o.items_total), 0).toFixed(2);
  const discount = isPaidCheck && check.discount != null ? Number(check.discount) : +live.reduce((s: number, o: any) => s + Number(o.discount), 0).toFixed(2);
  const serviceCharge = isPaidCheck && check.service_charge != null ? Number(check.service_charge) : +live.reduce((s: number, o: any) => s + Number(o.service_charge), 0).toFixed(2);
  // Only succeeded money is paid; a voided payment is money that went back,
  // and it is reported separately rather than silently netted off.
  const paid = isPaidCheck && check.paid_total != null
    ? Number(check.paid_total)
    : +payments
        .filter((p: any) => p.status === "SUCCEEDED")
        .reduce((s: number, p: any) => s + Number(p.amount), 0)
        .toFixed(2);
  const refundedTotal = +payments
    .filter((p: any) => p.status === "VOID")
    .reduce((s: number, p: any) => s + Number(p.amount), 0)
    .toFixed(2);

  const format = url.searchParams.get("format");
  if (format === "document" || format === "refund-document") {
    const document = dinerDocument(check, live, payments, gstin, data.tenant, data.table, data.fssai, ordersView);
    if (format === "refund-document") {
      if (fullRefund?.status !== "CONFIRMED") return json(req, { error: "No confirmed refund receipt." }, 404);
      return json(req, {
        type: "restaurant_refund_receipt", ...fullRefund,
        // No seller identity can be attributed to issuance on pre-snapshot bills.
        restaurant: check.invoice_identity ? document.restaurant : null,
        orderNumbers: document.orderNumbers, items: document.items,
        subtotal: document.subtotal, taxableAmount: document.taxableAmount,
        discount: document.discount, serviceCharge: document.serviceCharge,
        taxBreakup: document.taxBreakup,
      });
    }
    // The invoice still records the original payment. Refund evidence sits alongside it.
    const lastPayment = ordersView ? [...payments].reverse().find((p: any) => p.status === "SUCCEEDED") : null;
    const response = json(req, {
      ...document,
      ...(ordersView ? {
        checkId: check.id, sessionId,
        paymentStatus: check.status === "PAID" ? "PAID" : "UNPAID",
        paymentMethod: lastPayment?.method ?? null,
        paymentDate: check.status === "PAID" ? lastPayment?.created_at ?? check.invoice_date ?? check.closed_at : null,
      } : {}),
      refund: fullRefund?.status === "CONFIRMED" ? fullRefund : null,
    });
    if (ordersView) response.headers.set('Cache-Control', 'private, no-store');
    return response;
  }

  // Tax is the sum of what each order was charged at the time it was
  // placed — never re-derived here, because a second calculation is a
  // second opinion about money. Split deterministically in integer paise.
  const gstTotalPaise = Math.round(tax * 100);
  const cgstPaise = Math.ceil(gstTotalPaise / 2);
  const sgstPaise = gstTotalPaise - cgstPaise;
  const cgstAmount = +(cgstPaise / 100).toFixed(2);
  const sgstAmount = +(sgstPaise / 100).toFixed(2);
  const taxRate = appliedGst(live, tax).rate;
  const serviceRate = Number(data.tenant?.service_charge ?? 0);

  return json(req, {
    checkId: check.id,
    status: check.status,
    tableId: check.table_id ?? data.table?.id ?? null,
    tableName: data.table?.name ?? null,
    tableArea: data.table?.area ?? null,
    table: data.table && data.table.name?.trim()
      ? { name: data.table.name.trim(), seats: Number(data.table.seats ?? 0), area: data.table.area?.trim() ?? "" }
      : null,
    openedAt: check.opened_at,
    closedAt: check.closed_at,
    invoiceNumber: check.invoice_number,
    invoiceDate: check.invoice_date,
    refund: fullRefund,
    gstin,
    taxRate,
    serviceRate,
    totals: {
      subtotal,
      discount,
      tax,
      serviceCharge,
      total,
      paid,
      refunded: refundedTotal,
      outstanding: +Math.max(0, total - paid).toFixed(2),
      cgst: cgstAmount,
      sgst: sgstAmount,
      taxRate,
      serviceRate,
      roundOff: 0,
    },
    orderCount: live.length,
    orders: live.map((o: any) => ({
      id: o.id,
      orderNumber: o.order_number,
      status: o.status,
      total: Number(o.total),
      createdAt: o.created_at,
      items: (o.items ?? []).map((i: any) => ({
        id: i.id,
        name: i.name,
        portion: i.portion ?? null,
        quantity: i.quantity,
        price: Number(i.price),
        total: +(Number(i.price) * Number(i.quantity)).toFixed(2),
        notes: i.notes,
      })),
    })),
    payments: payments.map((p: any) => ({
      id: p.id,
      amount: Number(p.amount),
      method: p.method,
      status: p.status,
      createdAt: p.created_at,
      note: p.note,
    })),
  });
}

/** Ended-card collection has no table/session fallback and must not close any
 * other sitting, including through a historical shared check. */
async function validateEndedCollection(req: Request, tenantId: string, body: any, replayMethod?: string): Promise<Response | null> {
  if (body.endedSessionId === undefined) return null;
  if (typeof body.checkId !== "string" || !body.checkId || typeof body.endedSessionId !== "string" ||
      !body.endedSessionId || body.sessionId !== body.endedSessionId) {
    return json(req, { error: "Select the ended session's check." }, 400);
  }
  const db = admin();
  const [check, session, orders] = await Promise.all([
    db.from("table_checks").select("status, invoice_number, session_id, anchor_session_id, closed_at, total, paid_total, subtotal, discount, tax, service_charge")
      .eq("tenant_id", tenantId).eq("id", body.checkId).maybeSingle(),
    db.from("table_sessions").select("status").eq("tenant_id", tenantId).eq("id", body.endedSessionId).maybeSingle(),
    db.from("orders").select("status, table_session_id").eq("tenant_id", tenantId).eq("check_id", body.checkId),
  ]);
  if (check.error || session.error || orders.error) return json(req, { error: "Could not verify the selected check." }, 500);
  const row = check.data;
  const linkedSessions = new Set([row?.session_id, row?.anchor_session_id, ...(orders.data ?? []).map((o) => o.table_session_id)].filter(Boolean));
  if (!row || session.data?.status !== "ENDED" || linkedSessions.size !== 1 || !linkedSessions.has(body.endedSessionId)) {
    return json(req, { error: "This check does not belong exclusively to the selected ended session." }, 409);
  }
  if (!["OPEN", "UNSETTLED"].includes(row.status) || row.invoice_number) {
    // An already-invoiced check is never charged here. Only replay the receipt
    // for the original succeeded attempt on this tenant, check and method.
    const key = body.idempotencyKey;
    if (row.status === "PAID" && row.invoice_number && row.closed_at && row.paid_total != null &&
        replayMethod && typeof key === "string" && key.length > 0) {
      const { data: payment, error } = await db.from("check_payments").select("id, amount, method")
        .eq("tenant_id", tenantId).eq("check_id", body.checkId).eq("idempotency_key", key)
        .eq("status", "SUCCEEDED").eq("method", replayMethod).maybeSingle();
      if (error) return json(req, { error: "Could not confirm the original payment. Retry with the same attempt." }, 503);
      if (payment) {
        const tax = Number(row.tax);
        const cgstPaise = Math.ceil(Math.round(tax * 100) / 2);
        return json(req, {
          ok: true, status: "PAID", checkId: body.checkId, sessionId: body.endedSessionId,
          invoiceNumber: row.invoice_number, closedAt: row.closed_at,
          paymentId: payment.id, paymentAmount: Number(payment.amount), paymentMethod: payment.method,
          total: Number(row.total), paid: Number(row.paid_total), outstanding: 0,
          subtotal: Number(row.subtotal), discount: Number(row.discount), tax,
          serviceCharge: Number(row.service_charge), cgst: cgstPaise / 100,
          sgst: (Math.round(tax * 100) - cgstPaise) / 100,
        });
      }
    }
    return json(req, { error: "This check is no longer open for payment." }, 409);
  }
  const billable = (orders.data ?? []).filter((o) => o.status !== "CANCELLED");
  if (!billable.length || !billable.every((o) => ["SERVED", "COMPLETED"].includes(o.status))) {
    return json(req, { error: "Serve all orders on the selected check before collecting payment.", code: "orders_open" }, 409);
  }
  return null;
}

async function confirmEndedCollection(req: Request, tenantId: string, body: any, method: string): Promise<Response> {
  return await validateEndedCollection(req, tenantId, body, method) ??
    json(req, { error: "The payment is not yet confirmed. Retry with the same attempt." }, 503);
}

/** Cash against the table's check. Idempotent on the client's key. */
async function recordPayment(req: Request): Promise<Response> {
  const g = await guard(req, { permission: "payments.collect" });
  if (!g.ok) return g.response;

  const b = await req.json().catch(() => ({} as any));
  const method = ({ CASH: "CASH", UPI: "UPI", CARD: "CARD", WALLET: "UPI" } as Record<string, string>)[
    String(b.method ?? "CASH").toUpperCase()
  ] ?? "CASH";
  const scopeResponse = await validateEndedCollection(req, g.session.tenantId, b, method);
  if (scopeResponse) return scopeResponse;
  let data;
  try {
    data = await checkForTenant(
      g.session.tenantId,
      b.sessionId ? String(b.sessionId) : null,
      b.checkId ? String(b.checkId) : null,
    );
  } catch (err) {
    return json(req, { error: `Could not prepare payment: ${(err as Error).message}` }, 500);
  }
  if (!data) return json(req, { error: "No open bill for that table." }, 404);

  // Block any payment (Cash, UPI, or Card) if any active order on the full check is still unserved.
  const hasUnservedOrder = (data.orders ?? []).some((o: any) =>
    ["PENDING_ACTIVATION", "PENDING", "PREPARING", "READY"].includes(String(o.status ?? "").toUpperCase()),
  );
  if (hasUnservedOrder) {
    return json(
      req,
      { error: "Something is still being prepared on this table.", code: "orders_open" },
      409,
    );
  }

  const amount = b.amount !== undefined && b.amount !== null ? Number(b.amount) : null;
  if (amount !== null && (!Number.isFinite(amount) || amount <= 0)) {
    return json(req, { error: "Enter an amount greater than zero." }, 400);
  }

  // Use the RPC as the atomic authority for row lock, balance validation, and settlement
  const { data: result, error } = await admin().rpc("record_check_payment", {
    p_tenant: g.session.tenantId,
    p_check: data.check.id,
    p_amount: amount,
    p_method: method,
    p_idempotency_key: b.idempotencyKey ? String(b.idempotencyKey) : null,
    p_actor: g.session.subjectId ?? null,
    p_note: b.note ? String(b.note).slice(0, 200) : null,
  });

  if (error) {
    const message = String(error.message ?? "");
    if (message.includes("UNDERPAYMENT:")) {
      const parts = message.split("UNDERPAYMENT:")[1]?.split(":") ?? [];
      const outstandingDue = parts[1] ?? parts[0] ?? "";
      return json(
        req,
        {
          error: "Partial payment is not supported. Full settlement is required.",
          code: "partial_payment_not_supported",
          outstanding: Number(outstandingDue) || undefined,
        },
        400,
      );
    }
    if (message.includes("OVERPAYMENT:")) {
      const parts = message.split("OVERPAYMENT:")[1]?.split(":") ?? [];
      const outstandingDue = parts[1] ?? parts[0] ?? "";
      return json(
        req,
        { error: `${outstandingDue} is still due on this table — check the amount.`, code: "overpayment" },
        409,
      );
    }
    if (message.includes("ORDERS_OPEN:")) {
      return json(
        req,
        { error: "Something is still being prepared on this table.", code: "orders_open" },
        409,
      );
    }
    if (message.includes("CHECK_PAID") || message.includes("ALREADY_SETTLED")) {
      return json(req, { ok: true, already: true, deduplicated: true, message: "This bill is already settled." }, 200);
    }
    return json(req, { error: message || "Could not record the payment." }, 500);
  }

  if ((result as any)?.already) {
    if (b.endedSessionId !== undefined) return await confirmEndedCollection(req, g.session.tenantId, b, method);
    return json(req, { ok: true, already: true, deduplicated: true, ...(result as any) }, 200);
  }

  await auditMoney(req, g.session, "CHECK_PAYMENT", g.session.tenantId, `${amount} ${method} on check ${data.check.id}`);
  await broadcastCheck(g.session.tenantId, data.check.id, "PAYMENT");
  if (b.endedSessionId !== undefined) return await confirmEndedCollection(req, g.session.tenantId, b, method);
  return json(req, result, 201);
}

/**
 * Tell the floor and the diner that the bill changed.
 *
 * The diner's own bill is a live document — a payment taken at the counter has
 * to appear on their phone — and the POS card shows the same balance.
 */
/**
 * Money movements are audited. Taking cash, reversing it and invoicing a bill
 * are the three records that answer "who settled this, and when" — the same
 * standard the table-accept and table-close paths already hold themselves to.
 */
async function auditMoney(
  req: Request,
  session: any,
  action: string,
  tenantId: string,
  meta: string,
) {
  try {
    await admin()
      .from("security_logs")
      .insert({
        tenant_id: tenantId,
        user_id: session?.kind === "owner" ? session.subjectId : null,
        actor_staff_id: session?.kind === "staff" ? session.subjectId : null,
        action,
        user_agent: req.headers.get("user-agent") || "unknown",
        meta,
      });
  } catch {}
}

async function broadcastCheck(tenantId: string, checkId: string, reason: string, announceEnded = true) {
  const { data: check } = await admin()
    .from("table_checks")
    .select("table_id, session_id, anchor_session_id, status, invoice_number")
    .eq("id", checkId)
    .eq("tenant_id", tenantId)
    .maybeSingle();
  if (!check) return;

  const targetSessionId = check.session_id || check.anchor_session_id;
  const isPaid = reason === "FINALISED" || check.status === "PAID";

  await publishToStaff(tenantId, "CHECK_UPDATED", {
    checkId,
    tableId: check.table_id,
    sessionId: targetSessionId,
    status: isPaid ? "PAID" : check.status,
    reason,
    invoiceNumber: check.invoice_number ?? null,
  });

  if (check.session_id) {
    if (announceEnded && reason === "FINALISED") {
      await publishToStaff(tenantId, "SESSION_ENDED", {
        tableId: check.table_id,
        sessionId: check.session_id,
        status: "ENDED",
        endedAt: new Date().toISOString(),
        invoiceNumber: check.invoice_number ?? null,
        order: { sessionId: check.session_id, status: "ENDED" },
      });
      await publishToStaff(tenantId, "SESSION_UPDATED", {
        tableId: check.table_id,
        sessionId: check.session_id,
        status: "ENDED",
      });
    }
    const { data: s } = await admin()
      .from("table_sessions")
      .select("token")
      .eq("id", check.session_id)
      .maybeSingle();
    if (s?.token) {
      publishToDiner(s.token, "CHECK_UPDATED", { checkId, reason, status: isPaid ? "PAID" : check.status });
      if (announceEnded && reason === "FINALISED") {
        publishToDiner(s.token, "SESSION_ENDED", {
          tableId: check.table_id,
          sessionId: check.session_id,
          status: "ENDED",
        });
      }
    }
  } else if (targetSessionId) {
    if (announceEnded && reason === "FINALISED") {
      await publishToStaff(tenantId, "SESSION_ENDED", {
        tableId: check.table_id,
        sessionId: targetSessionId,
        status: "ENDED",
        endedAt: new Date().toISOString(),
        invoiceNumber: check.invoice_number ?? null,
        order: { sessionId: targetSessionId, status: "ENDED" },
      });
      await publishToStaff(tenantId, "SESSION_UPDATED", {
        tableId: check.table_id,
        sessionId: targetSessionId,
        status: "ENDED",
      });
    }
    const { data: s } = await admin()
      .from("table_sessions")
      .select("token")
      .eq("id", targetSessionId)
      .maybeSingle();
    if (s?.token) {
      publishToDiner(s.token, "CHECK_UPDATED", { checkId, reason, status: isPaid ? "PAID" : check.status });
      if (announceEnded && reason === "FINALISED") {
        publishToDiner(s.token, "SESSION_ENDED", {
          tableId: check.table_id,
          sessionId: targetSessionId,
          status: "ENDED",
        });
      }
    }
  }
}

function publicRestaurantRefund(row: any) {
  return {
    status: "CONFIRMED", refundNumber: row.receipt_number, invoiceNumber: row.invoice_number,
    invoiceDate: row.invoice_date, method: row.method, amount: Number(row.amount), tax: Number(row.tax),
    returnedAt: row.returned_at, confirmedAt: row.confirmed_at,
    confirmationSource: row.method === "CASH" ? "STAFF_CONFIRMED_CASH" : "STAFF_RECONCILED_EXTERNAL",
  };
}

const isUuid = (value: unknown): value is string => typeof value === "string" &&
  /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(value);

async function recordFullRefund(req: Request, session: any, b: any): Promise<Response> {
  if (!isUuid(b.checkId) || !isUuid(b.sessionId) || !isUuid(b.attemptKey) ||
      !["reserve", "confirm"].includes(b.step) || "amount" in b || "paymentId" in b || "items" in b) {
    return json(req, { error: "Select a valid check, session and full refund attempt." }, 400);
  }

  // This endpoint records a return, never moves money. Cash must already
  // have been handed back; UPI/Card must already have settled externally.
  if (b.step === "confirm" && b.moneyReturned !== true) {
    return json(req, { error: "Confirm that the full amount was actually returned." }, 400);
  }
  const returnedAt = b.returnedAt ?? null;
  if (returnedAt !== null && (typeof returnedAt !== "string" ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(returnedAt) ||
      !Number.isFinite(Date.parse(returnedAt)))) {
    return json(req, { error: "Provide the confirmed refund time with a timezone." }, 400);
  }
  if ((b.externalReference != null && (typeof b.externalReference !== "string" || b.externalReference.length > 120)) ||
      (b.reason != null && (typeof b.reason !== "string" || b.reason.length > 200))) {
    return json(req, { error: "Invalid refund reason or external reference." }, 400);
  }

  const { data, error } = await admin().rpc("record_restaurant_check_refund", {
    p_tenant: session.tenantId, p_check: b.checkId, p_session: b.sessionId, p_attempt: b.attemptKey,
    p_actor: session.subjectId, p_actor_kind: session.kind, p_step: b.step, p_reason: b.reason ?? null,
    p_returned_at: returnedAt, p_external_reference: b.externalReference ?? null,
  });
  if (error) {
    const message = String(error.message);
    if (message.includes("REFUND_CHECK_NOT_FOUND")) return json(req, { error: "Check not found for that session." }, 404);
    if (message.includes("REFUND_INVALID") || message.includes("REFUND_CONFIRMATION_REQUIRED")) {
      return json(req, { error: "A valid reason, or the confirmed return time and any required external reference, is needed." }, 400);
    }
    if (message.includes("REFUND_") || error.code === "23505") {
      return json(req, { error: "The payment is ineligible, already reserved or refunded, or the reference has already been recorded." }, 409);
    }
    console.error("Restaurant refund could not be recorded", error.code);
    return json(req, { error: "Could not confirm the refund. Reconcile the original attempt before retrying; do not return the money again." }, 503);
  }
  return json(req, data.confirmed_at ? publicRestaurantRefund(data) : {
    status: "PENDING_CONFIRMATION", attemptKey: data.attempt_key, invoiceNumber: data.invoice_number,
    amount: Number(data.amount), method: data.method, requestedAt: data.requested_at,
  });
}

/**
 * Preserve the legacy reversal path before the bill is invoiced.
 *
 * The row is kept and marked VOID — the money going back out is a fact worth
 * recording — and the balance goes back up. Once an invoice exists this is a
 * credit note, which this system does not issue, so it refuses rather than
 * pretending.
 */
async function refund(req: Request): Promise<Response> {
  const g = await guard(req, { permission: "payments.refund" });
  if (!g.ok) return g.response;

  const b = await req.json().catch(() => ({} as any));
  // Check payments are not allocated to orders or item lines. Never treat an
  // order-scoped request as a request to reverse or refund the entire check.
  if (b && typeof b === "object" && ["orderId", "orderIds", "itemId", "itemIds", "items"].some(key => key in b)) {
    return json(req, { error: "No verified payment allocation is available for an order or item refund.", code: "REFUND_ALLOCATION_UNAVAILABLE" }, 409);
  }
  if (b?.step === "reconcile") {
    if (g.session.kind !== "owner" || g.session.roleName !== "Owner") return json(req, { error: "Owner access is required." }, 403);
    if (!isUuid(b.checkId) || !isUuid(b.sessionId) || b.moneyReturned !== true || b.operatorUnavailable !== true ||
        typeof b.evidence !== "string" || b.evidence.trim().length < 12 || b.evidence.length > 500 ||
        typeof b.returnedAt !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(b.returnedAt) ||
        !Number.isFinite(Date.parse(b.returnedAt)) ||
        (b.externalReference != null && (typeof b.externalReference !== "string" || b.externalReference.length > 120))) {
      return json(req, { error: "Provide evidence, return time and unavailable-operator attestation." }, 400);
    }
    const { data, error } = await admin().rpc("reconcile_restaurant_check_refund", {
      p_tenant: g.session.tenantId, p_actor: g.session.subjectId, p_check: b.checkId, p_session: b.sessionId,
      p_evidence: b.evidence.trim(), p_returned_at: b.returnedAt, p_external_reference: b.externalReference ?? null,
    });
    if (error || !data?.confirmed_at) {
      if (error?.message?.includes("REFUND_OWNER_REQUIRED")) return json(req, { error: "Owner access is required." }, 403);
      if (error?.code === "23505" || error?.message?.includes("REFUND_")) return json(req, { error: "The reservation or evidence could not be reconciled. Verify the original return." }, 409);
      return json(req, { error: "Could not confirm reconciliation. Check the original attempt before retrying." }, 503);
    }
    return json(req, publicRestaurantRefund(data));
  }
  if (b?.step !== undefined) return await recordFullRefund(req, g.session, b);
  const paymentId = b.paymentId ? String(b.paymentId) : "";
  if (!paymentId) return json(req, { error: "paymentId is required" }, 400);

  const { data: payment } = await admin()
    .from("check_payments")
    .select("id, check_id")
    .eq("id", paymentId)
    .eq("tenant_id", g.session.tenantId)
    .maybeSingle();
  if (!payment) return json(req, { error: "That payment is not yours." }, 404);

  const { data: result, error } = await admin().rpc("void_check_payment", {
    p_tenant: g.session.tenantId,
    p_payment: paymentId,
    p_reason: b.reason ? String(b.reason).slice(0, 200) : null,
  });

  if (error) {
    const message = String(error.message ?? "");
    if (message.includes("INVOICED")) {
      return json(req, { error: "This bill is already invoiced — a refund needs a credit note." }, 409);
    }
    return json(req, { error: message || "Could not reverse the payment." }, 500);
  }

  await auditMoney(req, g.session, "CHECK_PAYMENT_REVERSED", g.session.tenantId, `payment ${paymentId} voided`);
  await broadcastCheck(g.session.tenantId, payment.check_id, "REFUND");
  return json(req, result);
}

/** Allocate the invoice number and close the check. Idempotent. */
async function finalize(req: Request): Promise<Response> {
  const g = await guard(req, { permission: "payments.collect" });
  if (!g.ok) return g.response;

  const b = await req.json().catch(() => ({} as any));
  const scopeError = await validateEndedCollection(req, g.session.tenantId, b);
  if (scopeError) return scopeError;
  let data;
  try {
    data = await checkForTenant(
      g.session.tenantId,
      b.sessionId ? String(b.sessionId) : null,
      b.checkId ? String(b.checkId) : null,
    );
  } catch (err) {
    return json(req, { error: `Could not prepare payment: ${(err as Error).message}` }, 500);
  }
  if (!data) return json(req, { error: "No open bill for that table." }, 404);

  // Block any payment (Cash, UPI, or Card) if any active order on the full check is still unserved.
  const hasUnservedOrder = (data.orders ?? []).some((o: any) =>
    ["PENDING_ACTIVATION", "PENDING", "PREPARING", "READY"].includes(String(o.status ?? "").toUpperCase()),
  );
  if (hasUnservedOrder) {
    return json(
      req,
      { error: "Something is still being prepared on this table.", code: "orders_open" },
      409,
    );
  }

  const { data: result, error } = await admin().rpc("finalize_table_check", {
    p_tenant: g.session.tenantId,
    p_check: data.check.id,
    p_actor: g.session.subjectId ?? null,
  });

  if (error) {
    const message = String(error.message ?? "");
    if (message.includes("ORDERS_OPEN:")) {
      return json(
        req,
        { error: "Something is still being prepared on this table.", code: "orders_open" },
        409,
      );
    }
    if (message.includes("NOTHING_TO_BILL")) return json(req, { error: "There is nothing to bill." }, 409);
    if (message.includes("UNPAID:")) {
      const due = message.split("UNPAID:")[1];
      return json(
        req,
        { error: `${due} is still to be collected on this table.`, code: "unpaid" },
        409,
      );
    }
    return json(req, { error: message || "Could not close the bill." }, 500);
  }

  const live = data.orders.filter((o: any) => o.status !== "CANCELLED");
  const subtotal = +live.reduce((s: number, o: any) => s + Number(o.items_total), 0).toFixed(2);
  const discount = +live.reduce((s: number, o: any) => s + Number(o.discount), 0).toFixed(2);
  const tax = +live.reduce((s: number, o: any) => s + Number(o.tax), 0).toFixed(2);
  const serviceCharge = +live.reduce((s: number, o: any) => s + Number(o.service_charge), 0).toFixed(2);
  const total = Number((result as any)?.total ?? +live.reduce((s: number, o: any) => s + Number(o.total), 0).toFixed(2));
  const paid = Number((result as any)?.paid ?? total);
  const gstTotalPaise = Math.round(tax * 100);
  const cgstPaise = Math.ceil(gstTotalPaise / 2);
  const sgstPaise = gstTotalPaise - cgstPaise;
  const cgst = +(cgstPaise / 100).toFixed(2);
  const sgst = +(sgstPaise / 100).toFixed(2);
  const lastPayment = data.payments.length ? data.payments[data.payments.length - 1] : null;
  const paymentMethod = lastPayment?.method ?? "CASH";

  await auditMoney(
    req,
    g.session,
    "CHECK_FINALISED",
    g.session.tenantId,
    `check ${data.check.id} invoiced ${(result as any)?.invoiceNumber ?? ""}`,
  );
  await broadcastCheck(g.session.tenantId, data.check.id, "FINALISED", b.endedSessionId === undefined);
  return json(req, {
    ...(result as any),
    subtotal,
    discount,
    tax,
    cgst,
    sgst,
    serviceCharge,
    total,
    paid,
    outstanding: 0,
    paymentMethod,
  });
}

/**
 * Atomic Cash settlement for a check:
 * 1. Takes cash for remaining due (if any)
 * 2. Settles the check
 * 3. Allocates sequential invoice
 * 4. Completes all paid check orders
 * 5. Ends ONLY that session
 * 6. Broadcasts CHECK_UPDATED and SESSION_ENDED in Realtime
 * 7. Idempotently returns existing invoice if already settled
 */
async function settleCash(req: Request): Promise<Response> {
  const g = await guard(req, { permission: "payments.collect" });
  if (!g.ok) return g.response;

  const b = await req.json().catch(() => ({} as any));
  const scopeResponse = await validateEndedCollection(req, g.session.tenantId, b, "CASH");
  if (scopeResponse) return scopeResponse;
  let data;
  try {
    data = await checkForTenant(
      g.session.tenantId,
      b.sessionId ? String(b.sessionId) : null,
      b.checkId ? String(b.checkId) : null,
    );
  } catch (err) {
    return json(req, { error: `Could not prepare payment: ${(err as Error).message}` }, 500);
  }
  if (!data) return json(req, { error: "No open bill for that table." }, 404);

  // Block any payment (Cash, UPI, or Card) if any active order on the full check is still unserved.
  const hasUnservedOrder = (data.orders ?? []).some((o: any) =>
    ["PENDING_ACTIVATION", "PENDING", "PREPARING", "READY"].includes(String(o.status ?? "").toUpperCase()),
  );
  if (hasUnservedOrder) {
    return json(
      req,
      { error: "Something is still being prepared on this table.", code: "orders_open" },
      409,
    );
  }

  const { data: result, error } = await admin().rpc("settle_check_cash_tx", {
    p_tenant: g.session.tenantId,
    p_check: data.check.id,
    p_actor: g.session.subjectId ?? null,
    p_idempotency_key: b.idempotencyKey ? String(b.idempotencyKey) : null,
    p_note: b.note ? String(b.note).slice(0, 200) : null,
  });

  if (error) {
    const message = String(error.message ?? "");
    if (message.includes("ORDERS_OPEN:")) {
      return json(
        req,
        { error: "Something is still being prepared on this table.", code: "orders_open" },
        409,
      );
    }
    if (message.includes("NOTHING_TO_BILL")) return json(req, { error: "There is nothing to bill." }, 409);
    return json(req, { error: message || "Could not settle the bill." }, 500);
  }

  const tid = g.session.tenantId;
  if (b.endedSessionId !== undefined && result?.already) return await confirmEndedCollection(req, tid, b, "CASH");
  const chkId = data.check.id;
  const tblId = data.check.table_id;
  const sessId = data.check.session_id ?? (result as any)?.endedSessionId ?? null;
  const invNum = (result as any)?.invoiceNumber ?? "";

  const live = data.orders.filter((o: any) => o.status !== "CANCELLED");
  const subtotal = +live.reduce((s: number, o: any) => s + Number(o.items_total), 0).toFixed(2);
  const discount = +live.reduce((s: number, o: any) => s + Number(o.discount), 0).toFixed(2);
  const tax = +live.reduce((s: number, o: any) => s + Number(o.tax), 0).toFixed(2);
  const serviceCharge = +live.reduce((s: number, o: any) => s + Number(o.service_charge), 0).toFixed(2);
  const total = Number((result as any)?.total ?? +live.reduce((s: number, o: any) => s + Number(o.total), 0).toFixed(2));
  const paid = Number((result as any)?.paid ?? total);
  const gstTotalPaise = Math.round(tax * 100);
  const cgstPaise = Math.ceil(gstTotalPaise / 2);
  const sgstPaise = gstTotalPaise - cgstPaise;
  const cgst = +(cgstPaise / 100).toFixed(2);
  const sgst = +(sgstPaise / 100).toFixed(2);

  await auditMoney(req, g.session, "CHECK_SETTLED_CASH", tid, `Check ${chkId} settled in cash: ${invNum}`);

  // Broadcast to Staff (Owner, Manager, Cashier dashboards)
  await publishToStaff(tid, "CHECK_UPDATED", {
    tableId: tblId,
    checkId: chkId,
    sessionId: sessId,
    status: "PAID",
    reason: "FINALISED",
    invoiceNumber: invNum,
    total,
    paid,
    subtotal,
    tax,
    serviceCharge,
    orderCount: live.length,
  });
  if (sessId && b.endedSessionId === undefined) {
    await publishToStaff(tid, "SESSION_UPDATED", {
      tableId: tblId,
      sessionId: sessId,
      status: "ENDED",
      endedAt: new Date().toISOString(),
      invoiceNumber: invNum,
    });
    await publishToStaff(tid, "SESSION_ENDED", {
      tableId: tblId,
      sessionId: sessId,
      status: "ENDED",
      endedAt: new Date().toISOString(),
      invoiceNumber: invNum,
      order: { sessionId: sessId, status: "ENDED" },
    });
  }

  // Broadcast to Diner
  await broadcastCheck(tid, chkId, "FINALISED", b.endedSessionId === undefined);

  if (b.endedSessionId !== undefined) return await confirmEndedCollection(req, tid, b, "CASH");

  return json(req, {
    ...(result as any),
    subtotal,
    discount,
    tax,
    cgst,
    sgst,
    serviceCharge,
    total,
    paid,
    outstanding: 0,
    paymentMethod: "CASH",
  }, 200);
}

async function get(req: Request, orderId: string | null): Promise<Response> {
  if (!orderId) return json(req, { error: "Order not found" }, 404);

  const db = admin();

  const g = await guard(req, { permission: "orders.view" });
  let tenantId: string;
  let sessionId: string | null = null;

  if (g.ok) {
    tenantId = g.session.tenantId;
  } else {
    const token = req.headers.get("x-session-token") ?? new URL(req.url).searchParams.get("sessionToken");
    const session = token ? await tableSession(token) : null;
    if (!session) return g.response; // 401 — neither an owner nor a live session
    tenantId = session.tenantId;
    sessionId = session.id;
  }

  let query = db
    .from("orders")
    .select("*, items:order_items(*), table:tables(*), tenant:tenants(*), servedBy:profiles(id,name)")
    .eq("id", orderId)
    .eq("tenant_id", tenantId); // tenant scoping — see header

  // A diner may only read the order their own session created.
  if (sessionId) query = query.eq("table_session_id", sessionId);

  const { data: order, error } = await query.maybeSingle();

  if (error) return json(req, { error: "Could not load the complete bill. Please try again." }, 503);
  if (!order) return json(req, { error: "Order not found" }, 404);

  // A held order is not a bill. It has a price, but nobody has accepted the
  // table and nothing is owed — showing it would be a bill for food the
  // kitchen was never told to cook.
  if (order.status === "PENDING_ACTIVATION") {
    return json(req, { error: "This order is waiting for the restaurant to accept the table." }, 409);
  }

  // Older print links pass an order ID. For newly issued invoices resolve the
  // same independent check document, not a second BILL number/live identity.
  if (order.check_id && order.table_session_id) {
    const { data: issued, error: issuedError } = await db.from("table_checks")
      .select("*").eq("tenant_id", tenantId).eq("id", order.check_id)
      .eq("session_id", order.table_session_id).eq("status", "PAID").maybeSingle();
    if (issuedError) return json(req, { error: "Could not load issued invoice." }, 503);
    if (issued?.invoice_identity) {
      const data = await loadCheck(tenantId, issued);
      return json(req, dinerDocument(issued, data.orders.filter((o: any) => o.status !== "CANCELLED"),
        data.payments, data.gstin, data.tenant, data.table, data.fssai));
    }
  }

  const tenant = Array.isArray(order.tenant) ? order.tenant[0] : order.tenant;
  if (!tenant?.name || !Array.isArray(order.items) || !order.items.length) throw new Error("Required order lines or seller information are missing");
  let table = Array.isArray(order.table) ? order.table[0] : order.table;

  // If table wasn't directly joined on order, trace via table_session_id or check_id
  if (!table && order.table_session_id) {
    const { data: sess } = await db
      .from("table_sessions")
      .select("table:tables(*)")
      .eq("id", order.table_session_id)
      .eq("tenant_id", tenant.id)
      .maybeSingle();
    table = Array.isArray(sess?.table) ? sess.table[0] : sess?.table;
  }
  if (!table && order.check_id) {
    const { data: chk } = await db
      .from("table_checks")
      .select("table:tables(*)")
      .eq("id", order.check_id)
      .eq("tenant_id", tenant.id)
      .maybeSingle();
    table = Array.isArray(chk?.table) ? chk.table[0] : chk?.table;
  }

  const servedBy = Array.isArray(order.servedBy) ? order.servedBy[0] : order.servedBy;
  const items = Array.isArray(order.items) ? order.items : [];

  // Fetch GSTIN/FSSAI from settings (never fake these)
  const { data: settings, error: settingsError } = await db
    .from("settings")
    .select("key, value")
    .eq("tenant_id", tenant.id);
  if (settingsError || !Array.isArray(settings)) throw new Error("Seller identity lookup failed");
  const settingsMap: Record<string, string> = {};
  for (const s of settings || []) settingsMap[s.key] = s.value;

  const gstin = settingsMap.gstin || null;
  const fssai = settingsMap.fssai || null;

  // Calculate GST breakup (CGST + SGST = half each of total tax, for intra-state)

  // Generate bill number (order number with prefix)
  const billNumber = `BILL-${String(order.order_number).padStart(6, "0")}`;

  const bill = {
    // Restaurant info
    restaurant: {
      name: tenant.name,
      tagline: tenant.tagline,
      logo: tenant.logo,
      address: tenant.address,
      phone: tenant.phone,
      email: tenant.email,
      currency: tenant.currency,
      currencySymbol: tenant.currency_symbol,
      gstin,
      fssai,
    },
    // Bill metadata
    billNumber,
    orderNumber: order.order_number,
    invoiceDate: order.created_at,
    completedAt: order.completed_at,
    // Table/session info
    table: table && table.name?.trim()
      ? { name: table.name.trim(), seats: Number(table.seats ?? 0), area: table.area?.trim() ?? "" }
      : null,
    orderType: order.order_type,
    customerName: order.customer_name,
    customerPhone: order.customer_phone,
    servedBy: servedBy?.name || null,
    // Itemized items
    items: items.map((it: any) => ({
      name: it.name,
      portionId: it.portion_id ?? null,
      portion: it.portion ?? null,
      quantity: it.quantity,
      unitPrice: it.price,
      total: +(it.price * it.quantity).toFixed(2),
      notes: it.notes,
    })),
    // Totals
    subtotal: order.items_total,
    discount: order.discount,
    promoCode: order.promo_code,
    taxableAmount: +(order.items_total - order.discount).toFixed(2),
    // Tax breakup
    taxBreakup: appliedGst([order], Number(order.tax)),
    serviceCharge: order.service_charge,
    grandTotal: order.total,
    // Payment
    paymentMethod: order.payment_method,
    paymentStatus: order.payment_status ? String(order.payment_status).toUpperCase() : "UNPAID",
    orderStatus: order.status,
    // Footer terms
    terms: [
      "Thank you for dining with us!",
      "This is a computer-generated bill and does not require a signature.",
    ],
  };

  return json(req, bill);
}
