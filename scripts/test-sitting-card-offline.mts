/** Regression checks for the session card's existing actions and role permissions. */
import fs from "node:fs";
import path from "node:path";
import { DEFAULT_ROLES, expandPermissions } from "../supabase/functions/_shared/permissions.ts";
import { hasEffectivePermission, ORDER_STATUS_KEYS } from "../src/lib/constants.ts";

let pass = 0;
let fail = 0;
const check = (label: string, ok: boolean, detail?: string) => {
  if (ok) pass++;
  else fail++;
  console.log(`  ${ok ? "ok  " : "FAIL"}  ${label}${detail && !ok ? `\n        ${detail}` : ""}`);
};

const src = fs.readFileSync(path.join(process.cwd(), "src/components/views/orders.tsx"), "utf8");

console.log("SittingCard regression checks:");

// 1. Takeaway/Delivery payment & ended viewability
check(
  "Checkout opens the named session when present, otherwise the individual order",
  src.includes("if (canPay) onCompletePay(sitting)") &&
    src.includes("if (s.checkId || s.sessionId) setPaySitting(s)") &&
    src.includes("else { setPayOrder(s.latest); setPaymentMethod('CASH') }"),
);
check(
  "Primary CTA is not disabled solely for missing tableId on ended sittings",
  src.includes("disabled={active && !canPay}") && !src.includes("disabled={!sitting.tableId || (active && !canPay)}"),
);
check(
  "OrderCard onViewBill passes checkId and orderId to setBillDoc even when table is null",
  src.includes("checkId: ticket.order.checkId ?? null,") &&
    src.includes("orderId: ticket.order.id,"),
);

// 2. Inline Accept / Reject for PENDING_ACTIVATION
const drawerSrc = fs.readFileSync(
  path.join(process.cwd(), "src/components/shared/order-detail-drawer.tsx"),
  "utf8",
);
check(
  "OrderDetailDrawer renders Accept & Reject for PENDING_ACTIVATION gated by canAccept",
  drawerSrc.includes("const isHeld = order.status === 'PENDING_ACTIVATION'") &&
    drawerSrc.includes("canAccept ? (") &&
    drawerSrc.includes("Accept Order"),
);
check(
  "OrderRow toggles from its preview and the session menu retains View Order Details",
  src.includes("aria-expanded={expanded}") && src.includes("onClick={onToggle}") &&
    src.includes("onSelect={onView}><Eye /> View Order Details"),
);

// 3. Inline Prepare / Ready / Serve & 4. RBAC permission matrix
const rolePerms = (name: string) => {
  const role = DEFAULT_ROLES.find((r) => r.name === name)!;
  return expandPermissions(role.permissions.split(","));
};
const owner = rolePerms("Owner");
const manager = rolePerms("Manager");
const cashier = rolePerms("Cashier");

check("Owner has prepare/ready/serve + accept + complete + collect",
  hasEffectivePermission(owner, ORDER_STATUS_KEYS.PREPARING) &&
  hasEffectivePermission(owner, ORDER_STATUS_KEYS.READY) &&
  hasEffectivePermission(owner, ORDER_STATUS_KEYS.SERVED) &&
  hasEffectivePermission(owner, "table-sessions.manage") &&
  hasEffectivePermission(owner, "orders.complete") &&
  hasEffectivePermission(owner, "payments.collect"),
);
check("Manager has prepare/ready/serve + accept + complete + collect",
  hasEffectivePermission(manager, ORDER_STATUS_KEYS.PREPARING) &&
  hasEffectivePermission(manager, ORDER_STATUS_KEYS.READY) &&
  hasEffectivePermission(manager, ORDER_STATUS_KEYS.SERVED) &&
  hasEffectivePermission(manager, "table-sessions.manage") &&
  hasEffectivePermission(manager, "orders.complete") &&
  hasEffectivePermission(manager, "payments.collect"),
);
check("Cashier has accept + complete + collect, but NOT prepare/ready/serve",
  !hasEffectivePermission(cashier, ORDER_STATUS_KEYS.PREPARING) &&
  !hasEffectivePermission(cashier, ORDER_STATUS_KEYS.READY) &&
  !hasEffectivePermission(cashier, ORDER_STATUS_KEYS.SERVED) &&
  hasEffectivePermission(cashier, "table-sessions.manage") &&
  hasEffectivePermission(cashier, "orders.complete") &&
  hasEffectivePermission(cashier, "payments.collect"),
);

// 5. canPay enforces both canComplete and canCollectPay
check(
  "SittingCard canPay requires both canComplete and canCollectPay",
  src.includes("const hasPayPerm = canComplete && canCollectPay"),
);

// 6. Accurate Awaiting / No bill yet states
check(
  "SittingCard detects onlyPendingActivation and renders Awaiting + No bill yet",
  src.includes("onlyPendingActivation ? 'Awaiting' : 'Status unavailable'") &&
  src.includes("No bill yet"),
);

// 7. Menu actions and scroll bounds
check(
  "The session menu gates View Bill on scoped bill eligibility and Print Receipt on an issued bill",
  /disabled=\{!canViewBill\}[^\n]+View Bill/.test(src) && /disabled=\{!issued\}[^\n]+Print Receipt/.test(src),
);
check(
  "The session order list has bounded vertical scrolling",
  /data-sitting-orders[\s\S]*?max-h-\[min\(56vh,30rem\)\][^"\n]*overflow-y-auto/.test(src),
);

// 10. Dead helpers removed
check(
  "Dead helpers and unused openOrders state removed from orders.tsx",
  !src.includes("function SessionCell") &&
  !src.includes("function ServeBadge") &&
  !src.includes("function Money(") &&
  !src.includes("function BillStatePill") &&
  !src.includes("function CardAction") &&
  !src.includes("setOpenOrders"),
);

// 12. Reference UI elements (4-cell strip, serving status labels, +N overflow)
check(
  "SittingCard renders 4-cell session strip and smart serving status labels",
  src.includes("All Items Preparing") &&
  src.includes("to Serve") &&
  src.includes("Service Complete") &&
  src.includes("shortDuration("),
);

// 13. Active vs Ended card footer actions and complete service indicator
check(
  "Active or payable sessions render Complete & Pay and replace with Session Details when ended & paid",
  src.includes("{active || canPay ? 'Complete & Pay' : 'Session Details'}") &&
  src.includes("disabled={active && !canPay}"),
);
check(
  "Service Complete indicator uses the same session-level rule and turns emerald green",
  src.includes("serviceComplete={sittingServiceComplete(sitting)}") &&
  src.includes("border-emerald-300 bg-emerald-50 text-emerald-800") &&
  src.includes("text-emerald-600 dark:text-emerald-400"),
);

// 14. Financial totals strip renders Total | dynamic amount | status badge
check(
  "SittingCard renders Total, one dynamic amount, and a status-only badge",
  /Figure\s+label="Total"[^\n]+\s+<Figure label=\{financial.label\}[^\n]+\s+<div[^\n]+Payment status/.test(src) &&
    !/Figure\s+label="(?:Due|Paid)"/.test(src),
);

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);

