'use client'

import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { useApp, type CheckSummary, type Order, type OrderItem } from '@/components/app/data-context'
import { reconcileOrderExpansion, toggleOrderExpansion, type OrderExpansion } from './order-expansion'
import { canStartSessionRefund, hasCancelledLines, mergeIssuedCheck, sessionFinancialState, type IssuedCheck } from './orders-session-state'

import { SessionDetailsDialog, SessionCancelDialog, SessionRefundDialog } from './orders-session-dialogs'
import { cn } from '@/lib/utils'
import { useT } from '@/lib/i18n'
import { canCollectEndedCheck, completedOrderForSettlementRetry, sittingBillAmounts } from '@/lib/sitting-bill'
import { serviceIsComplete, sessionServiceLabel } from '@/lib/order-service'
import { Toaster } from '@/components/ui/sonner'
import { SessionPaymentDialog } from '@/components/shared/session-payment-dialog'
import { SessionOrdersDrawer } from '@/components/shared/session-orders-drawer'
import { OrderDetailDrawer } from '@/components/shared/order-detail-drawer'
import { BillDialog } from '@/components/shared/bill-dialog'
import { AddItemsModal } from '@/components/shared/add-items-modal'
import { edgeFetch } from '@/lib/edge'
import { describeFailure, failIfNotOk } from '@/lib/api-error'
import { useAccessDenied } from '@/lib/use-access-denied'
import { hasEffectivePermission } from '@/lib/permissions'
import { ORDER_STATUS, ORDER_STATUS_KEYS } from '@/lib/constants'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Separator } from '@/components/ui/separator'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { StatusBadge, OrderTypeBadge } from '@/components/shared/badges'
import { formatOrderRelativeTime, msUntilMidnight, safeTimeZone } from '@/lib/order-time'
import {
  Search,
  Clock,
  TrendingUp,
  ShoppingBag,
  ChefHat,
  CheckCircle2,
  Utensils,
  CreditCard,
  Wallet,
  Banknote,
  Eye,
  Loader2,
  Inbox,
  ChevronDown,
  ChevronRight,
  ArrowRight,
  FileText,
  Trash2,
  XCircle,
  Check,
  Receipt,
  HandPlatter,
  Users,
  Hourglass,
  ShoppingBasket,
  Layers,
  Coins,
  Printer,
  MoreHorizontal,
  PlusCircle,
  ClipboardCheck,
  ConciergeBell,
  SlidersHorizontal,
  Table2,
  Clock3,
  ReceiptText,
  LayoutGrid,
  CircleStop,
  CircleAlert,
  CircleCheck,
  Timer,
  Bell,
  CalendarDays,
  Flag,
  Power,
  Truck,
  X,
} from 'lucide-react'
import { toast } from 'sonner'

const STATUS_TABS = [
  { key: 'all', label: 'All' },
  { key: 'PENDING', label: 'Pending' },
  { key: 'PREPARING', label: 'Preparing' },
  { key: 'READY', label: 'Ready' },
  { key: 'SERVED', label: 'Served' },
  { key: 'COMPLETED', label: 'Completed' },
  { key: 'CANCELLED', label: 'Cancelled' },
] as const

const filterStatus = (status: string) => status === 'PENDING_ACTIVATION' ? 'PENDING' : status

const TYPE_OPTIONS = [
  { value: 'all', label: 'All Types' },
  { value: 'DINE_IN', label: 'Dine In' },
  { value: 'TAKEAWAY', label: 'Takeaway' },
  { value: 'DELIVERY', label: 'Delivery' },
] as const

const PAYMENT_METHODS = [
  { value: 'CASH', label: 'Cash', icon: Banknote },
  { value: 'CARD', label: 'Card', icon: CreditCard },
  { value: 'WALLET', label: 'Wallet', icon: Wallet },
] as const

/**
 * When an order was placed, in the terms someone reading the board uses:
 * "Today", "Yesterday", then a date.
 *
 * The cards showed a bare time, so 07:31 AM today and 09:44 PM three days ago
 * looked identical — you could not tell how old a ticket was without opening
 * it. Anything older than yesterday gets its date; today and yesterday are
 * named, which is what the person scanning the list is actually asking.
 */
/**
 * Authoritative relative date and time label for orders:
 * - Today: "Today, 02:23 PM"
 * - Yesterday: "Yesterday, 02:23 PM"
 * - Older: "13 Nov 2026, 02:23 PM"
 */
function orderWhen(
  iso: string,
  opts: { weekday?: boolean; timeZone?: string; now?: number } = {},
): string {
  return formatOrderRelativeTime(iso, opts.timeZone, opts.now)
}

/** One sitting — every order a table wrote before it got up. */
type Sitting = {
  key: string
  sessionId: string | null
  orders: Order[]
  latest: Order
  tableId: string | null
  tableName: string | null
  area: string | null
  seats: number | null
  orderType: string
  startedAt: string
  endedAt: string | null
  state: 'Active' | 'Ended'
  sessionStatus?: string
  historicalTotal: number
  discount: number
  /**
   * Orders still to be served: Pending, Preparing or Ready.
   *
   * Scoped to this sitting, and to the states that mean "the kitchen still owes
   * this table food". A served or completed order is not pending; a cancelled
   * one is not owed; a held one was never accepted, so nobody is cooking it.
   */
  pendingToServe: number
  /** Orders this sitting actually served: Served or Completed. */
  served: number
  checkId: string | null
  /** Before tax: item prices less discount. */
  subtotal: number
  tax: number
  /** Service charge: whatever the total carries beyond food and tax. */
  service: number
  /** After tax and service charge. */
  total: number
  paid: number | null
  due: number | null
  /** True when a historical check spans orders from multiple sessions. */
  sharedBill: boolean
  /** Nothing is owed because nothing has been accepted yet. */
  awaiting: boolean
  /**
   * Every order that is not cancelled has been served.
   *
   * This is what makes a sitting billable: the kitchen owes the table nothing,
   * so the bill can be settled. Held and cancelled orders do not block it —
   * nothing was cooked and nothing is owed for them.
   */
  allServed: boolean
  /** The sitting's bill is settled: nothing left to collect. */
  paidOff: boolean
  /** Label for concurrent diner sessions on the same table (e.g. Diner 1, Diner 2). */
  sessionLabel?: string | null
}

/**
 * How long a table has been sitting, in the smallest units that are still true.
 *
 * Ticks with the page clock rather than being frozen at render: a card that
 * says "28 min" ten minutes after it loaded is worse than no duration at all.
 */
function sittingDuration(startedAt: string, endedAt: string | null, now: number): string {
  const start = new Date(startedAt).getTime()
  const end = endedAt ? new Date(endedAt).getTime() : now
  const mins = Math.max(0, Math.floor((end - start) / 60000))
  if (mins < 1) return '<1m'
  if (mins < 60) return `${mins}m`
  const hours = Math.floor(mins / 60)
  const rest = mins % 60
  return rest ? `${hours}h ${rest}m` : `${hours}h`
}

/** Compact elapsed label for the 4-cell session strip ("12m", "25m", "1h 5m"). */
function shortDuration(startedAt: string, endedAt: string | null, now: number): string {
  const start = new Date(startedAt).getTime()
  const end = endedAt ? new Date(endedAt).getTime() : now
  const mins = Math.max(0, Math.floor((end - start) / 60000))
  if (mins < 1) return '<1m'
  if (mins < 60) return `${mins}m`
  const hours = Math.floor(mins / 60)
  const rest = mins % 60
  return rest ? `${hours}h ${rest}m` : `${hours}h`
}

export function OrdersView() {
  const t = useT()
  const { data, addOrUpdateOrder, removeOrder, checks, tableSessions, refresh, syncOrders, updateCheck, sessionRevision } = useApp()
  /**
   * Dish photos, by menu item id.
   *
   * Order lines carry the menu item's id but not its picture, and the picture is
   * the menu's, not the order's — a dish renamed or re-photographed should not
   * change history, so the id is the join. Absent art falls back to a plate
   * tile rather than a broken image.
   */
  const dishImages = useMemo(() => {
    const map: Record<string, string> = {}
    for (const item of data?.menuItems ?? []) {
      if (item.image) map[item.id] = item.image
    }
    return map
  }, [data?.menuItems])
  const { handleAction } = useAccessDenied()
  const [statusFilter, setStatusFilter] = useState<string>('all')
  const [typeFilter, setTypeFilter] = useState<string>('all')
  const [search, setSearch] = useState('')
  const [payOrder, setPayOrder] = useState<Order | null>(null)
  const [viewOrder, setViewOrder] = useState<Order | null>(null)
  const [addItemsOrder, setAddItemsOrder] = useState<Order | null>(null)
  const [addItemsSittingKey, setAddItemsSittingKey] = useState<string | null>(null)
  const [readSittingKey, setReadSittingKey] = useState<string | null>(null)
  const [cancelSittingKey, setCancelSittingKey] = useState<string | null>(null)
  const [refundSittingKey, setRefundSittingKey] = useState<string | null>(null)
  const [issuedBills, setIssuedBills] = useState<Record<string, IssuedCheck>>({})
  /**
   * The payment modal, opened by Complete & Pay.
   */
  const [paySitting, setPaySitting] = useState<Sitting | null>(null)
  /** The drawer: the whole sitting, opened from its card or any of its rows. */
  const [ordersSittingKey, setOrdersSittingKey] = useState<string | null>(null)
  const [fallbackSitting, setFallbackSitting] = useState<Sitting | null>(null)
  /** Which order was pressed, so the drawer can open that one. */
  const [focusOrderId, setFocusOrderId] = useState<string | null>(null)
  /** The single-order drawer opened by pressing an order row. */
  const [detailOrderId, setDetailOrderId] = useState<string | null>(null)
  const [fallbackDetailOrder, setFallbackDetailOrder] = useState<Order | null>(null)
  /**
   * The printable bill.
   *
   * `checkId` is the sitting's own check — the server resolves it by id, so the
   * document can never be another sitting's bill on the same table. An order
   * with no check behind it (a takeaway, or a sitting older than checks) falls
   * back to the single-order bill, which is all that exists for it.
   */
  const [billDoc, setBillDoc] = useState<{
    checkId: string | null
    orderId: string | null
    table: { name: string; seats: number; area: string } | null
    autoPrint: boolean
    variant?: 'bill' | 'receipt' | 'refund'
    sessionTitle?: string
    ordersViewSessionId?: string
  } | null>(null)
  /**
   * The clock the durations and relative date labels read.
   *
   * One timer for the whole board, every 30s plus an exact midnight trigger
   * in the restaurant's declared timezone — no re-fetch needed: relative dates
   * (Today -> Yesterday -> DD MMM YYYY) update automatically at midnight without reloading.
   */
  const restaurantTimeZone = safeTimeZone(data?.settings?.timezone)
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000)

    let midnightTimeout: ReturnType<typeof setTimeout> | null = null
    const scheduleMidnight = () => {
      const ms = msUntilMidnight(restaurantTimeZone, Date.now())
      midnightTimeout = setTimeout(() => {
        setNow(Date.now())
        scheduleMidnight()
      }, ms)
    }
    scheduleMidnight()

    return () => {
      clearInterval(timer)
      if (midnightTimeout) clearTimeout(midnightTimeout)
    }
  }, [restaurantTimeZone])

  // Order actions are granular now — each status transition has its own key,
  // plus payments and cancellation. The server enforces the same rule
  // independently; these booleans only keep the controls off screens where
  // the call would be refused anyway. The legacy `orders.manage` catch-all is
  // honoured here exactly as the server honours it, so a pre-migration custom
  // role keeps every button it had.
  const perms = data?.permissions ?? []
  const userRole = data?.currentStaff ? data.currentStaff.role : (data?.currentUser?.role ?? 'Owner')
  const isOwnerManagerOrCashier = ['Owner', 'Manager', 'Cashier'].some(
    (r) => r.toLowerCase() === userRole?.toLowerCase()
  )
  const canEditOrders = hasEffectivePermission(perms, 'orders.edit')
  const canPrepare = hasEffectivePermission(perms, 'orders.prepare')
  const canReady = hasEffectivePermission(perms, 'orders.ready')
  const canServe = hasEffectivePermission(perms, 'orders.serve')
  const canComplete = hasEffectivePermission(perms, 'orders.complete')
  const canCollectPay = hasEffectivePermission(perms, 'payments.collect')
  const canCancel = hasEffectivePermission(perms, 'orders.cancel')
  const canCancelSittingOrder = canCancel || canEditOrders
  const canReadOrders = hasEffectivePermission(perms, 'orders.view')
  const canCreateSessionOrder = hasEffectivePermission(perms, 'orders.create')
  const canRefund = hasEffectivePermission(perms, 'payments.refund')
  // Accepting or refusing a held order is a floor decision: nothing was cooked
  // and nothing was charged, so it needs the floor key, not `orders.cancel`.
  const canAcceptHeld = hasEffectivePermission(perms, 'table-sessions.manage')
  const [cancellingId, setCancellingId] = useState<string | null>(null)
  const [paymentMethod, setPaymentMethod] = useState<string>('CASH')
  const [busy, setBusy] = useState<string | null>(null)
  const workLocks = useRef(new Set<string>())
  const [workingOrders, setWorkingOrders] = useState<ReadonlySet<string>>(new Set())
  // `busy` is React state, so two clicks in the same tick both read null and
  // both fire. The ref is checked and set synchronously — it is the real
  // guard; the state only drives the spinner.
  const busyRef = useRef<string | null>(null)
  // The whole view is the scroll container. The title, the status tabs, the
  // search row and the cards move together, so the tabs scroll up and away with
  // the content instead of sitting above it — and because there is no second
  // scrolling pane, a card can never be painted under the chrome: there is no
  // boundary left for it to cross.
  const scrollRef = useRef<HTMLDivElement>(null)

  // `PENDING_ACTIVATION` orders are shown here now: "Start Preparing" on one
  // accepts the table first (agent), which is the same decision the POS Accept
  // button makes. They are labelled "Waiting for table" so nobody mistakes one
  // for work that has been accepted, and the status tabs keep them under
  // All/Pending rather than inventing a sixth tab.
  const orders = data?.orders ?? []
  const tenant = data?.tenant
  const summary = data?.summary
  // A check can cover several sessions. Its order count confirms the board has the full check.
  const checkServing = useMemo(() => {
    const byCheck = new Map<string, { orderCount: number; allServed: boolean }>()
    for (const order of data?.orders ?? []) {
      if (!order.checkId || ['CANCELLED', 'REJECTED'].includes(order.status)) continue
      const progress = byCheck.get(order.checkId) ?? { orderCount: 0, allServed: true }
      if (order.status !== 'PENDING_ACTIVATION') progress.orderCount++
      progress.allServed &&= ['SERVED', 'COMPLETED'].includes(order.status)
      byCheck.set(order.checkId, progress)
    }
    return byCheck
  }, [data?.orders])
  const cs = tenant?.currencySymbol ?? '$'

  /**
   * One card per sitting.
   *
   * Grouped by `tableSessionId` and never by table: two parties at the same
   * table are two bills, and merging them would put one table's food on the
   * other's card. An order with no session — a takeaway, a delivery, an order
   * written before sessions existed — is a sitting of one, keyed by its own id,
   * so it keeps a card and never gets folded into a table's bill.
   *
   * The money is the server's: `checks[checkId]` is the sitting's own check,
   * summed by the backend from the orders that are actually on it. The local
   * sum below is only the fallback for a sitting the server has no check row
   * for — the same fallback that was here before, not a second opinion.
   */
  const sittings = useMemo<Sitting[]>(() => {
    const buckets = new Map<string, Order[]>()
    for (const o of orders) {
      const key = o.tableSessionId
        ? `session:${o.tableSessionId}`
        : o.checkId
          ? `check:${o.checkId}`
          : `order:${o.id}`
      const list = buckets.get(key)
      if (list) list.push(o)
      else buckets.set(key, [o])
    }

    const out: Sitting[] = []
    for (const [key, list] of buckets) {
      const rows = [...list].sort(
        (a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime(),
      )
      const latest = rows[rows.length - 1]
      const sessionId = latest.tableSessionId ?? null
      const sitting = sessionId ? tableSessions[sessionId] : undefined
      const linkedChecks = new Set(rows.filter(o => !['CANCELLED', 'REJECTED'].includes(o.status)).map(o => o.checkId).filter(Boolean))
      const checkId = linkedChecks.values().next().value ?? rows.find(o => o.checkId)?.checkId ?? null
      const check = checkId ? checks[checkId] : undefined
      const onTheBill = rows.filter(
        (o) => !['CANCELLED', 'PENDING_ACTIVATION', 'REJECTED'].includes(o.status),
      )
      /**
       * Whether the server's check for this sitting is only this sitting.
       *
       * A table's bill stays open while anyone is still seated at it, so a
       * sequel sitting that landed on the same table can share the earlier
       * one's check (and its payments). When the counts disagree, the check
       * quotes food that is not on this card: the card must show this sitting's
       * own total, and must not claim to know how much of the shared money was
       * paid for it.
       */
      const { sharedBill, total, paid, due } = sittingBillAmounts(check, sessionId, onTheBill)
      // Pre-tax and tax, from the same source as the total.
      const localSubtotal = +onTheBill
        .reduce((n, o) => n + o.itemsTotal - o.discount, 0)
        .toFixed(2)
      const localTax = +onTheBill.reduce((n, o) => n + o.tax, 0).toFixed(2)
      const localService = +onTheBill.reduce((n, o) => n + (o.serviceCharge ?? 0), 0).toFixed(2)
      const subtotal = !check || sharedBill ? localSubtotal : (check.subtotal ?? localSubtotal)
      const tax = !check || sharedBill ? localTax : (check.tax ?? localTax)
      // Whatever the total carries beyond food and tax is service charge. Shown
      // separately so the three figures on the card add up to the fourth, which
      // is the whole point of labelling them.
      const service = !check || sharedBill
        ? localService
        : (check.serviceCharge !== undefined
          ? check.serviceCharge
          : (localService > 0 ? localService : +Math.max(0, total - subtotal - tax).toFixed(2)))
      const allOrdersCompleted = rows.every((o) => ['COMPLETED', 'CANCELLED'].includes(o.status))
      const allOrdersPaid = rows.every((o) => o.paymentStatus === 'PAID')

      // Neither a paid check nor a completed order establishes session closure.
      const state: 'Active' | 'Ended' = sitting?.status === 'ENDED' ? 'Ended' : 'Active'
      // When it ended. The server's `ended_at` is the truth; without it the last
      // order's own timestamps are the closest honest answer, and a live sitting
      // has no end at all. Without this an ended card kept counting up.
      const endedAt = sitting?.endedAt
        ?? (state === 'Ended'
          ? (check as any)?.closedAt ?? latest.completedAt ?? latest.updatedAt ?? latest.createdAt
          : null)

      const tableFromRows = rows.find((o) => o.table?.name)?.table
      const resolvedTableId = latest.tableId
        ?? rows.find((o) => o.tableId)?.tableId
        ?? sitting?.tableId
        ?? (checkId && checks[checkId] ? (checks[checkId] as any).tableId : null)
        ?? null
      const tableFromData = resolvedTableId
        ? (data?.tables ?? []).find((t) => t.id === resolvedTableId)
        : null

      const resolvedTableName = latest.table?.name
        ?? tableFromRows?.name
        ?? tableFromData?.name
        ?? null
      const resolvedArea = latest.table?.area
        ?? tableFromRows?.area
        ?? tableFromData?.area
        ?? null
      const resolvedSeats = latest.table?.seats
        ?? tableFromRows?.seats
        ?? tableFromData?.seats
        ?? null

      out.push({
        key,
        sessionId,
        orders: rows,
        latest,
        tableId: resolvedTableId,
        tableName: resolvedTableName,
        area: resolvedArea,
        seats: resolvedSeats,
        orderType: latest.orderType,
        startedAt: sitting?.startedAt ?? rows[0].createdAt,
        endedAt,
        state,
        sessionStatus: sitting?.status,
        historicalTotal: rows.reduce((n, o) => n + o.total, 0),
        discount: onTheBill.reduce((n, o) => n + o.discount, 0),
        pendingToServe: rows.filter((o) =>
          ['PENDING', 'PREPARING', 'READY'].includes(o.status),
        ).length,
        served: rows.filter((o) => ['SERVED', 'COMPLETED'].includes(o.status)).length,
        checkId,
        subtotal,
        tax,
        service,
        total,
        paid,
        due,
        sharedBill: sharedBill || linkedChecks.size > 1,
        awaiting: total <= 0,
        // The server's own rule (finalize_table_check refuses while any order is
        // PENDING_ACTIVATION, PENDING, PREPARING or READY), stated once here so
        // the button and the till cannot disagree.
        allServed: rows.every((o) =>
          ['SERVED', 'COMPLETED', 'CANCELLED', 'REJECTED'].includes(o.status),
        ),
        paidOff: Boolean(
          check?.status === 'PAID'
          || Boolean(check?.invoiceNumber)
          || (!checkId && ((allOrdersPaid && allOrdersCompleted) || latest.paymentStatus === 'PAID'))
        ),
      })
    }

    for (const s of out) if (s.orderType === 'DINE_IN' && s.sessionId) {
      const n = tableSessions[s.sessionId]?.dinerNumber
      s.sessionLabel = n ? `Diner ${n}` : null
    }

    return out
  }, [orders, checks, tableSessions, data?.tables])

  const checkAllowsSettlement = (s: Sitting) => {
    if (!s.checkId) return s.allServed
    const check = checks[s.checkId]
    const visible = checkServing.get(s.checkId)
    if (visible && !visible.allServed) return false
    if (check?.allServed === true) return true
    // A confirmed newer row may clear a known blocker before the next delta.
    // Unseen orders and unversioned/legacy summaries cannot be overridden.
    return Boolean(check?.unservedOrders?.length && serviceIsComplete(
      { orderCount: check.orderCount, unservedOrders: check.unservedOrders },
      s.orders.filter(o => o.checkId === s.checkId),
    ))
  }
  const sittingServiceComplete = (s: Sitting) => {
    const service = s.sessionId ? tableSessions[s.sessionId]?.service : undefined
    if (service) return serviceIsComplete(service, s.orders)
    // Compatibility with older workspace bundles: do not infer whole-session
    // completion from a partial board window when the check is unknown.
    return s.orders.some(o => o.status === 'SERVED' || o.status === 'COMPLETED') && s.allServed && checkAllowsSettlement(s)
  }
  const paymentEligibility = (s: Sitting) => getSittingPaymentEligibility(s, {
    check: s.checkId ? checks[s.checkId] : undefined,
    checkAllServed: sittingServiceComplete(s) && checkAllowsSettlement(s), hasPayPerm: canComplete && canCollectPay,
  })
  const openPayment = (s: Sitting) => {
    const { eligible, reason } = paymentEligibility(s)
    if (!eligible) { if (reason) toast.error(reason); return }
    if (s.checkId || s.sessionId) setPaySitting(s)
    else { setPayOrder(s.latest); setPaymentMethod('CASH') }
  }

  const ordersSitting = useMemo(() => {
    if (!ordersSittingKey) return null
    return sittings.find((s) => s.key === ordersSittingKey) ?? fallbackSitting
  }, [sittings, ordersSittingKey, fallbackSitting])

  const detailOrder = useMemo(() => {
    if (!detailOrderId) return null
    return orders.find((o) => o.id === detailOrderId) ?? fallbackDetailOrder
  }, [orders, detailOrderId, fallbackDetailOrder])

  const openOrderDetail = useCallback((order: Order | null) => {
    if (!order) {
      setDetailOrderId(null)
      setFallbackDetailOrder(null)
    } else {
      setFallbackDetailOrder(order)
      setDetailOrderId(order.id)
    }
  }, [])

  const [drawerTab, setDrawerTab] = useState<'orders' | 'bill' | 'activity'>('orders')

  const openSitting = useCallback((sitting: Sitting | null, initialTab: 'orders' | 'bill' | 'activity' = 'orders') => {
    setDrawerTab(initialTab)
    if (!sitting) {
      setOrdersSittingKey(null)
      setFallbackSitting(null)
    } else {
      setFallbackSitting(sitting)
      setOrdersSittingKey(sitting.key)
    }
  }, [])

  const handlePaid = useCallback(
    (settled?: any) => {
      if (settled?.checkId) {
        updateCheck(settled.checkId, {
          status: 'PAID',
          total: settled.total,
          paid: settled.paid,
          outstanding: 0,
          subtotal: settled.subtotal,
          tax: settled.tax,
          serviceCharge: settled.serviceCharge,
          invoiceNumber: settled.invoiceNumber,
          orderCount: settled.orderCount,
        })
      }
      void refresh()
    },
    [updateCheck, refresh],
  )

  /**
   * Which cards the filters leave on screen.
   *
   * A sitting matches when any of its orders does — and then the whole sitting
   * is shown. Hiding the order that did not match would print a card whose
   * rows do not add up to the total it quotes from the server, which is the
   * one thing this page must never do.
   */
  const matchingSittings = useMemo(() => {
    const q = search.trim().toLowerCase()
    return sittings
      .filter((s) => {
        if (typeFilter !== 'all' && s.orderType !== typeFilter) return false
        if (
          q &&
          !s.orders.some(
            (o) =>
              String(o.orderNumber).includes(q) ||
              (o.customerName || '').toLowerCase().includes(q),
          )
        ) {
          return false
        }
        return true
      })
      .sort(
        (a, b) => new Date(b.latest.createdAt).getTime() - new Date(a.latest.createdAt).getTime(),
      )
  }, [sittings, typeFilter, search])
  const matchesSittingStatus = (s: Sitting, status: string) => status === 'all' || s.orders.some(o => filterStatus(o.status) === status)
  const filtered = matchingSittings.filter(s => matchesSittingStatus(s, statusFilter))

  const issuedIds = filtered.filter(s => s.checkId && !s.sharedBill && checks[s.checkId]?.status === 'PAID' && checks[s.checkId]?.invoiceNumber)
    .map(s => s.checkId).join(',')
  const readIssued = useCallback(async (checkId: string, signal?: AbortSignal) => {
    const res = await edgeFetch(`/api/bill/check?checkId=${encodeURIComponent(checkId)}`, { signal, cache: 'no-store' })
    if (!res.ok) return null
    const bill = await res.json() as IssuedCheck
    if (bill.checkId !== checkId || bill.status !== 'PAID' || !bill.invoiceNumber) return null
    return bill
  }, [])
  useEffect(() => {
    if (!issuedIds || !canReadOrders) return
    const cancellation = new AbortController()
    const ids = issuedIds.split(',')
    let loading = false
    const load = async () => {
      if (loading) return
      loading = true
      try { for (let i = 0; i < ids.length && !cancellation.signal.aborted; i += 4) {
        const batch = await Promise.all(ids.slice(i, i + 4).map(async id => [id, await readIssued(id, cancellation.signal).catch(() => null)] as const))
        if (cancellation.signal.aborted) break
        setIssuedBills(prev => {
          const next = { ...prev }
          for (const [id, bill] of batch) if (bill) next[id] = mergeIssuedCheck(prev[id], bill)
          return next
        })
      } } finally { loading = false }
    }
    const refreshIssued = () => { if (!document.hidden) void load() }
    refreshIssued()
    window.addEventListener('focus', refreshIssued)
    document.addEventListener('visibilitychange', refreshIssued)
    const timer = window.setInterval(refreshIssued, 20_000)
    return () => { cancellation.abort(); window.clearInterval(timer); window.removeEventListener('focus', refreshIssued); document.removeEventListener('visibilitychange', refreshIssued) }
  }, [issuedIds, canReadOrders, readIssued, tenant?.id])

  const sessionFor = (key: string | null) => sittings.find(s => s.key === key)
  const readSitting = sessionFor(readSittingKey)
  const cancelSitting = sessionFor(cancelSittingKey)
  const refundSitting = sessionFor(refundSittingKey)
  const addSitting = sessionFor(addItemsSittingKey)
  const targetFor = (s: Sitting) => sessionOrderTarget(s, s.checkId ? checks[s.checkId] : undefined,
    s.sessionId ? tableSessions[s.sessionId]?.tableId : undefined)
  const addTarget = addSitting && targetFor(addSitting)
  const issuedFor = (s: Sitting) => !s.sharedBill && s.checkId ? issuedBills[s.checkId] : undefined
  const canViewSessionBill = (s: Sitting) => {
    if (!canReadOrders || !s.sessionId || !s.checkId || s.sharedBill) return false
    const check = checks[s.checkId]
    if (check?.status === 'PAID' && check.invoiceNumber) return check.viewBillScopeValid !== false && check.orderCount > 0
    return Boolean(check?.viewBillScopeValid && ['OPEN', 'UNSETTLED'].includes(check.status) &&
      ['ACTIVE', 'ENDED'].includes(s.sessionStatus ?? '') && check.orderCount > 0 && s.allServed && checkAllowsSettlement(s) &&
      s.orders.every(o => ['CANCELLED', 'REJECTED'].includes(o.status) || o.checkId === s.checkId))
  }
  const openSessionBill = (s: Sitting) => {
    if (!canViewSessionBill(s) || !s.sessionId) return
    setBillDoc({ checkId: s.checkId, orderId: s.latest.id, table: null, autoPrint: false, variant: 'bill',
      sessionTitle: sittingTitle(s), ordersViewSessionId: s.sessionId })
  }
  const openIssuedDoc = (s: Sitting, variant: 'bill' | 'receipt' | 'refund') => {
    if (!canReadOrders || !issuedFor(s)) return
    setBillDoc({ checkId: s.checkId, orderId: s.latest.id, table: null, autoPrint: false, variant, sessionTitle: sittingTitle(s) })
  }
  const sessionInfo = (s: Sitting) => ({ title: sittingTitle(s), area: s.area,
    startedAt: s.startedAt, typeLabel: ORDER_TYPE_LABEL[s.orderType] ?? s.orderType, status: s.sessionStatus,
    counts: sittingCounts(s), orders: s.orders, symbol: cs, timeZone: restaurantTimeZone })

  /**
   * The board a role gets.
   *
   * The sitting card is a **billing** view: one table, one bill, one place to
   * settle. That belongs to the roles that can settle — Owner, Manager,
   * Cashier — and it is decided by that capability rather than by the role's
   * name, so a custom role lands on the board its keys can actually work.
   *
   * Everybody else works the pass: a waiter carries one tray and a cook reads
   * one ticket, and both need every line of that order in front of them. They
   * keep the per-order card, which never hides an item behind an expander.
   */
  const sittingBoard = isOwnerManagerOrCashier || canComplete || canCollectPay || canRefund
  const isEndedOrder = (id?: string) => Boolean(id && sittings.some((sitting) =>
    sitting.state === 'Ended' && sitting.orders.some((order) => order.id === id),
  ))
  const detailReadOnly = sittingBoard && isEndedOrder(detailOrder?.id)
  const viewedCheckId = billDoc?.checkId
  const viewedSessionId = billDoc?.ordersViewSessionId
  const viewedBillSitting = viewedSessionId && sittings.find(s => s.sessionId === viewedSessionId && s.checkId === viewedCheckId)
  const billPreviewOpen = Boolean(billDoc && canReadOrders && (!viewedSessionId || (viewedBillSitting && canViewSessionBill(viewedBillSitting))))
  // An invalidated preview stays closed even when service later completes.
  if (viewedSessionId && !billPreviewOpen) setBillDoc(null)
  const viewedCheck = viewedCheckId ? checks[viewedCheckId] : undefined
  const billRevision = viewedBillSitting ? JSON.stringify([
    sessionRevision, viewedCheck?.status, viewedCheck?.invoiceNumber, viewedCheck?.paid, viewedCheck?.total,
    viewedBillSitting.orders.map(o => [o.id, o.updatedAt, o.status]),
  ]) : undefined
  const collectingEndedCheck = paySitting?.state === 'Ended' && Boolean(paySitting.checkId && paySitting.sessionId)
  const livePaySitting = paySitting && sessionFor(paySitting.key)
  const activeServiceBlocked = Boolean(paySitting && !collectingEndedCheck &&
    (!livePaySitting || !sittingServiceComplete(livePaySitting) || !checkAllowsSettlement(livePaySitting)))
  const billSitting = billDoc ? sittings.find((s) => s.state === 'Ended' && s.checkId === billDoc.checkId &&
    s.orders.some((o) => o.id === billDoc.orderId)) : undefined
  const billCheck = billSitting?.checkId ? checks[billSitting.checkId] : undefined
  const canCollectBill = Boolean(billSitting?.checkId && billSitting.sessionId && !billSitting.sharedBill &&
    tableSessions[billSitting.sessionId]?.status === 'ENDED' && canCollectEndedCheck(
    billCheck, canComplete && canCollectPay,
    billSitting.allServed && (checkServing.get(billSitting.checkId)?.allServed ?? false),
    billSitting.orders.some((o) => o.status === 'SERVED' || o.status === 'COMPLETED'),
  ))
  const billRecoveryOrder = canComplete && billSitting
    ? completedOrderForSettlementRetry(billSitting.sessionId, billSitting.sessionId ? tableSessions[billSitting.sessionId]?.status : undefined, billCheck?.status, billSitting.orders)
    : undefined

  interface KotTicket {
    key: string
    order: Order
    kotNumber?: number
    items?: OrderItem[]
    status?: string
    total?: number
    isMultiKot: boolean
  }

  /** Per-ticket filtering, for the kitchen/waiter pass board with KOT separation. */
  const matchingTickets = useMemo(() => {
    const q = search.trim().toLowerCase()
    const tickets: KotTicket[] = []

    for (const o of orders) {
      if (typeFilter !== 'all' && o.orderType !== typeFilter) continue
      if (q) {
        const matchNum = String(o.orderNumber).includes(q)
        const matchCust = (o.customerName || '').toLowerCase().includes(q)
        const matchItem = o.items.some((i) => i.name.toLowerCase().includes(q))
        if (!matchNum && !matchCust && !matchItem) continue
      }

      // Group items by kotNumber
      const kotMap = new Map<number, OrderItem[]>()
      for (const item of o.items) {
        const kot = item.kotNumber ?? 1
        const list = kotMap.get(kot) ?? []
        list.push(item)
        kotMap.set(kot, list)
      }

      if (kotMap.size <= 1) {
        tickets.push({
          key: o.id,
          order: o,
          kotNumber: o.items[0]?.kotNumber,
          isMultiKot: false,
        })
      } else {
        const sortedKots = Array.from(kotMap.keys()).sort((a, b) => a - b)
        for (const kot of sortedKots) {
          const items = kotMap.get(kot)!
          const serviceItems = items.filter((item) => item.status !== 'CANCELLED')
          let ticketStatus = o.status
          if (!serviceItems.length) ticketStatus = 'CANCELLED'
          else if (serviceItems.some((i) => i.status === 'PENDING')) ticketStatus = 'PENDING'
          else if (serviceItems.some((i) => i.status === 'PREPARING')) ticketStatus = 'PREPARING'
          else if (serviceItems.some((i) => i.status === 'READY')) ticketStatus = 'READY'
          else if (serviceItems.every((i) => i.status === 'COMPLETED')) ticketStatus = 'COMPLETED'
          else if (serviceItems.every((i) => i.status === 'SERVED' || i.status === 'COMPLETED')) ticketStatus = 'SERVED'

          const kotTotal = items.reduce((s, it) => s + it.price * it.quantity, 0)
          tickets.push({
            key: `${o.id}-kot-${kot}`,
            order: o,
            kotNumber: kot,
            items,
            status: ticketStatus,
            total: kotTotal,
            isMultiKot: true,
          })
        }
      }
    }

    return tickets.sort((a, b) => new Date(b.order.createdAt).getTime() - new Date(a.order.createdAt).getTime())
  }, [orders, typeFilter, search])
  const matchesTicketStatus = (ticket: KotTicket, status: string) => status === 'all' || filterStatus(ticket.status ?? ticket.order.status) === status
  const visibleTickets = matchingTickets.filter(ticket => matchesTicketStatus(ticket, statusFilter))

  // (scrollRef is the whole-view scroll container, declared above)
  if (!data || !tenant) return <p role="status" className="px-4 py-6 text-sm text-muted-foreground">Loading orders…</p>

  /**
   * Accept or refuse one held order.
   *
   * Accepting leaves this order Pending — cooking is a separate press.
   *
   * Lock the targeted order until its decision is confirmed.
   */
  const decideHeld = async (order: Order, decision: 'accept' | 'reject') => {
    if (workLocks.current.has(order.id) || busyRef.current) return
    workLocks.current.add(order.id)
    setWorkingOrders(new Set(workLocks.current))
    try {
      const res = await edgeFetch(`/api/orders/${order.id}/${decision}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-tenant-id': tenant.id },
        body: JSON.stringify({}),
      })
      if (!res.ok) {
        const body = await res.json().catch(() => null)
        toast.error(body?.error ?? `The order could not be ${decision === 'accept' ? 'accepted' : 'rejected'}.`)
        return
      }
      const body = await res.json().catch(() => null)
      const updatedOrder = body?.order ?? (body?.id ? body : null)
      if (updatedOrder?.id === order.id && updatedOrder.status !== 'PENDING_ACTIVATION') {
        addOrUpdateOrder(updatedOrder, false)
        if (detailOrderId === order.id) setFallbackDetailOrder(updatedOrder)
      } else {
        syncOrders()
        toast.error('Could not confirm the order decision. Please try again.')
        return
      }
      toast.success(
        decision === 'accept'
          ? `Order #${order.orderNumber} accepted`
          : `Order #${order.orderNumber} rejected`,
      )
    } catch (err) {
      toast.error(describeFailure(err, 'the order').message)
    } finally {
      workLocks.current.delete(order.id)
      setWorkingOrders(new Set(workLocks.current))
    }
  }

  const handleCancelOrder = async (order: Order, reason: string) => {
    if (cancellingId) return
    setCancellingId(order.id)
    try {
      const res = await edgeFetch(`/api/orders/${order.id}/cancel`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-tenant-id': tenant?.id ?? '',
        },
        body: JSON.stringify({ reason }),
      })
      if (!res.ok) {
        const err = await res.json().catch(() => ({}))
        throw new Error(err?.error || 'Failed to cancel order')
      }
      const data = await res.json()
      const confirmed = data.order
      if (confirmed?.id === order.id && confirmed.status === 'CANCELLED') {
        addOrUpdateOrder(confirmed)
        if (detailOrderId === order.id) setFallbackDetailOrder(confirmed)
      }
      syncOrders()
      toast.success(`Order #${order.orderNumber} cancelled`)
    } catch (err: any) {
      toast.error(err?.message || 'Could not cancel order')
      throw err
    } finally {
      setCancellingId(null)
    }
  }

  const updateStatus = async (order: Order, status: string, kotNumber?: number) => {
    // One transition at a time per screen — a second tap while the first is in
    // flight would race the server's status machine.
    const busyKey = order.id + (kotNumber ? `-kot-${kotNumber}` : '') + status
    const retrySettlement = order.status === 'COMPLETED' && status === 'COMPLETED' && !kotNumber
    const confirmFirst = ['PREPARING', 'READY', 'SERVED'].includes(status)
    if (busyRef.current || workLocks.current.has(order.id)) return false
    if (confirmFirst) {
      workLocks.current.add(order.id)
      setWorkingOrders(new Set(workLocks.current))
    } else {
      busyRef.current = busyKey
      setBusy(busyKey)
    }
    // Optimistic: the card moves now and the button stops spinning as soon as
    // the server confirms — not after a whole-app reload, which is what the
    // old `await refresh()` made the cashier watch. Payments are collected
    // separately against the check, never by an order status update.
    const optimisticUpdatedOrder: Order = {
      ...order,
      status: kotNumber ? order.status : status,
      items: order.items.map((it) =>
        !kotNumber || it.kotNumber === kotNumber ? { ...it, status } : it
      ),
      updatedAt: new Date().toISOString(),
    }
    if (!retrySettlement && !confirmFirst) addOrUpdateOrder(optimisticUpdatedOrder, false, { force: true })
    if (!retrySettlement && !confirmFirst && detailOrderId === order.id) {
      setFallbackDetailOrder(optimisticUpdatedOrder)
    }
    try {
      const res = await edgeFetch(`/api/orders/${order.id}`, {
        method: 'PATCH',
        headers: {
          'content-type': 'application/json',
          'x-tenant-id': tenant.id,
        },
        body: JSON.stringify({
          status,
          ...(kotNumber ? { kotNumber } : {}),
        }),
      })
      if (res.status === 503 && (await res.clone().json().catch(() => null))?.code === 'SITTING_SETTLEMENT_RETRY') {
        // The order write committed. Do not put the older served status back.
        // Refresh reads the actual order and shows the same recovery after a reload.
        await refresh().catch(() => {})
        toast.error('The order is completed, but the session could not be settled. Choose Retry settlement.')
        return false
      }
      await failIfNotOk(res, 'the order')
      const confirmed = await res.json()
      // The authoritative row replaces the optimistic one.
      addOrUpdateOrder(confirmed, false, { force: !confirmFirst })
      if (confirmFirst) syncOrders()
      if (detailOrderId === order.id) {
        setFallbackDetailOrder(confirmed)
      }
      if (retrySettlement) {
        await refresh().catch(() => {})
      } else toast.success(
        kotNumber
          ? `Order #${order.orderNumber} (KOT ${kotNumber}) → ${capitalize(status.toLowerCase())}`
          : `Order #${order.orderNumber} → ${capitalize(status.toLowerCase())}`,
        { toasterId: 'orders-status', id: 'orders-status-success', duration: 2200 },
      )
      return true
    } catch (e) {
      handleAction(e, 'the order')
      if (confirmFirst) {
        // The write might have succeeded, or another client may have advanced it.
        // Keep the last confirmed status if the scoped read is also unavailable.
        try {
          const fresh = await edgeFetch(`/api/orders/${order.id}`, {
            headers: { 'x-tenant-id': tenant.id }, cache: 'no-store',
          })
          if (fresh.ok) addOrUpdateOrder(await fresh.json())
        } catch { /* Realtime/delta sync will reconcile on reconnect. */ }
        syncOrders()
      } else {
        addOrUpdateOrder(order, false, { force: true })
        if (detailOrderId === order.id) setFallbackDetailOrder(order)
      }
      return false
    } finally {
      if (confirmFirst) {
        workLocks.current.delete(order.id)
        setWorkingOrders(new Set(workLocks.current))
      } else {
        busyRef.current = null
        setBusy(null)
      }
    }
  }

  const handlePay = async () => {
    if (!payOrder || busyRef.current) return
    if (!payOrder.checkId || !payOrder.tableSessionId) {
      toast.error('This order has no sitting bill to settle.')
      return
    }
    const key = payOrder.id + 'COMPLETED'
    busyRef.current = key
    setBusy(key)
    try {
      const res = await edgeFetch(paymentMethod === 'CASH' ? '/api/bill/settle-cash' : '/api/bill/payment', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ checkId: payOrder.checkId, sessionId: payOrder.tableSessionId,
          method: paymentMethod, idempotencyKey: `orders-${payOrder.checkId}-${paymentMethod}` }),
      })
      await failIfNotOk(res, 'the bill')
      setPayOrder(null)
      setPaymentMethod('CASH')
      syncOrders()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not settle the bill.')
    } finally {
      busyRef.current = null
      setBusy(null)
    }
  }

  const activeCount = orders.filter((o) =>
    ['PENDING', 'PREPARING', 'READY', 'SERVED'].includes(o.status)
  ).length

  return (
    <div
      ref={scrollRef}
      data-orders-scroll
      className="h-full overflow-y-auto scrollbar-thin pb-4 md:pb-6"
    >
      <Toaster id="orders-status" position="top-left" visibleToasts={1} containerAriaLabel="Order status updates"
        className="!static !w-auto !transform-none mx-[max(1rem,env(safe-area-inset-left),env(safe-area-inset-right))]"
        toastOptions={{ className: '!relative !w-fit !max-w-full !translate-y-0 !px-3 !py-1.5 my-2' }} />
      {/* Header. It scrolls with everything else now, so the shrink-on-scroll
          is gone: it saved no space once the header itself leaves the screen,
          and it moved the cards every time it toggled. */}
      <div className="px-3.5 pt-3 pb-2 md:px-6 md:pt-6 md:pb-2.5">
        <div className="flex items-start justify-between gap-3 flex-wrap">
          <div className="min-w-0">
            <h2 className="flex items-center gap-1.5 text-lg font-bold tracking-tight md:text-2xl">
              {sittingBoard && <ChefHat aria-hidden className="size-5 text-orange-600 md:size-6" />}
              Orders
            </h2>
            <p className="text-sm text-muted-foreground">
              {sittingBoard ? 'Live orders from your restaurant' : t('orders.title')}
            </p>
          </div>
          <div className={cn("flex flex-wrap gap-2", sittingBoard && "hidden md:flex")}>
            <StatChip icon={ShoppingBag} label="Active" value={String(activeCount)} accent />
            <StatChip
              icon={TrendingUp}
              label="Revenue"
              value={`${cs}${(summary?.revenue ?? 0).toFixed(2)}`}
            />
            <StatChip
              icon={Inbox}
              label="Today"
              value={String(summary?.ordersToday ?? 0)}
            />
          </div>
        </div>
      </div>

      {/* Filters — sticky at top on mobile, tablet & desktop */}
      <div
        data-orders-filters
        className="sticky top-0 z-30 bg-background/95 backdrop-blur-sm border-b border-border/40 shadow-xs px-3.5 pt-2 pb-2.5 md:px-6 md:pt-2 md:pb-3 transition-shadow"
      >
        <div className={sittingBoard ? "space-y-2 md:space-y-3" : "space-y-2.5"}>
          <div
            data-orders-tabs
            className={cn("-mx-0.5 flex items-center overflow-x-auto overscroll-x-contain scrollbar-thin px-0.5 py-0.5", sittingBoard ? "gap-0.5 sm:gap-1" : "gap-1.5")}
          >
            {STATUS_TABS.map((tab) => {
              const active = statusFilter === tab.key
              const count = sittingBoard
                ? matchingSittings.filter(s => matchesSittingStatus(s, tab.key)).length
                : matchingTickets.filter(ticket => matchesTicketStatus(ticket, tab.key)).length
              return (
                <button
                  key={tab.key}
                  data-active={active}
                  onClick={() => setStatusFilter(tab.key)}
                  className={cn(
                    'flex shrink-0 items-center rounded-full border border-border/70 py-1.5 font-semibold whitespace-nowrap transition-colors md:px-3.5 md:text-xs',
                    sittingBoard ? 'gap-0.5 px-1.5 text-[11px] sm:gap-1 sm:px-2' : 'gap-1.5 px-3 text-[11.5px]',
                    active
                      ? 'border-transparent bg-primary text-primary-foreground shadow-sm'
                      : 'bg-card text-foreground/85 shadow-xs hover:bg-secondary/60',
                  )}
                >
                  {tab.label}
                  <span
                    className={cn(
                      'rounded-full px-1.5 py-px text-center tabular-nums',
                      sittingBoard ? 'min-w-[1.1rem] text-[9.5px] font-semibold md:text-[10px]' : 'min-w-5 text-[10px] font-bold',
                      active ? 'bg-white/20 text-white' : 'bg-orange-500/10 text-orange-700 dark:text-orange-300'
                    )}
                  >
                    {count}
                  </span>
                </button>
              )
            })}
          </div>
          <div className="flex items-center gap-2">
            <div className="flex min-w-0 flex-1 items-center gap-2 rounded-full border border-border/70 bg-card px-3.5 py-1.5 shadow-xs md:py-2">
              <Search className="h-3.5 w-3.5 shrink-0 text-muted-foreground md:h-4 md:w-4" />
              <input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder={t('orders.search')}
                aria-label={t('orders.search')}
                className="h-6 min-w-0 flex-1 bg-transparent text-[12px] outline-none placeholder:text-muted-foreground md:h-7 md:text-sm"
              />
              {search && (
                <button onClick={() => setSearch('')} className="shrink-0">
                  <span className="text-[10.5px] text-muted-foreground hover:text-foreground md:text-xs">Clear</span>
                </button>
              )}
            </div>
            <Select value={typeFilter} onValueChange={setTypeFilter}>
              <SelectTrigger className={cn("h-9.5 shrink-0 rounded-full border border-border/70 bg-card shadow-xs md:h-11 md:text-sm", sittingBoard ? "px-2.5 text-[11px] md:px-3" : "w-[112px] px-3 text-[11.5px] font-medium md:w-[156px] md:px-3.5")}>
                {sittingBoard && <SlidersHorizontal aria-hidden className="size-3.5 shrink-0" />}
                <SelectValue placeholder="Order type" />
              </SelectTrigger>
              <SelectContent>
                {TYPE_OPTIONS.map((o) => (
                  <SelectItem key={o.value} value={o.value}>
                    {o.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        </div>
      </div>

      {/* Cards grid — one card per sitting for the billing roles, one per order
          for the pass. Three across once there is room for three readable
          cards, two on a tablet, one on a phone; the breakpoints are the widths
          a card can hold its own contents at, not round numbers. */}
      <div data-orders-list className="px-3.5 md:px-6 pt-3 md:pt-4">
        {(sittingBoard ? filtered.length : visibleTickets.length) === 0 ? (
          <EmptyState
            icon={Inbox}
            title={t('orders.noOrders')}
            description="Adjust your filters or check back later."
          />
        ) : sittingBoard ? (
          <div
            data-sitting-board
            className="grid grid-cols-1 items-start gap-4 sm:grid-cols-2 lg:grid-cols-3 md:gap-5"
          >
            {filtered.map((sitting) => (
              <SittingCard
                key={sitting.key}
                sitting={sitting}
                currencySymbol={cs}
                eligibility={paymentEligibility(sitting)}
                serviceComplete={sittingServiceComplete(sitting)}
                service={sitting.sessionId ? tableSessions[sitting.sessionId]?.service : undefined}
                dishImages={dishImages}
                timeZone={restaurantTimeZone}
                now={now}
                canComplete={canComplete}
                canCollectPay={canCollectPay}
                issued={canReadOrders ? issuedFor(sitting) : undefined}
                canRead={canReadOrders}
                canViewBill={canViewSessionBill(sitting)}
                canAddItems={canCreateSessionOrder}
                addTarget={targetFor(sitting)}
                canCancel={canCancelSittingOrder}
                canRefund={canRefund && canReadOrders}
                paymentBusy={sitting.orders.some(o => workingOrders.has(o.id) || busy?.startsWith(o.id) || payOrder?.id === o.id || cancellingId === o.id) || paySitting?.key === sitting.key || refundSittingKey === sitting.key}
                onAddItems={() => {
                  if (!canCreateSessionOrder || !targetFor(sitting)) return
                  setAddItemsSittingKey(sitting.key); setAddItemsOrder(sitting.latest)
                }}
                onView={() => setReadSittingKey(sitting.key)}
                onCancel={() => setCancelSittingKey(sitting.key)}
                onRefund={async () => {
                  if (!canRefund || !sitting.checkId) return
                  const bill = await readIssued(sitting.checkId).catch(() => null)
                  const checkId = sitting.checkId
                  if (bill) setIssuedBills(prev => ({ ...prev, [checkId]: mergeIssuedCheck(prev[checkId], bill) }))
                  if (bill && canStartSessionRefund(bill, independentEnded(sitting), hasCancelledLines(sitting.orders))) setRefundSittingKey(sitting.key)
                  else toast.error('No verified refundable payment is available for this selection.')
                }}
                onWorkOrder={(order) => {
                  if (order.status === 'PENDING_ACTIVATION') return void decideHeld(order, 'accept')
                  const next = actionForStatus(order.status)?.nextStatus
                  if (next && next !== 'COMPLETED') void updateStatus(order, next)
                }}
                onRejectHeld={(order) => void decideHeld(order, 'reject')}
                orderActionBusy={(order) => workingOrders.has(order.id) || Boolean(busy?.startsWith(order.id))}
                canWorkOrder={(order) => order.status === 'PENDING_ACTIVATION' ? canAcceptHeld :
                  order.status === 'PENDING' ? canPrepare : order.status === 'PREPARING' ? canReady : order.status === 'READY' && canServe}
                onOpenOrders={openSitting}
                onCompletePay={openPayment}
                onBill={(target, variant) => openIssuedDoc(target, variant)}
                onViewBill={() => openSessionBill(sitting)}
                settlementRetryOrder={canComplete
                  ? completedOrderForSettlementRetry(
                    sitting.sessionId, sitting.sessionId ? tableSessions[sitting.sessionId]?.status : undefined,
                    sitting.checkId ? checks[sitting.checkId]?.status : undefined, sitting.orders,
                  ) : undefined}
                onRetrySettlement={(order) => void updateStatus(order, 'COMPLETED')}
                retryingSettlement={sitting.orders.some(o => busy?.startsWith(o.id))}
              />
            ))}
          </div>
        ) : (
          <div data-order-board className="grid grid-cols-1 items-start gap-3 md:grid-cols-2 md:gap-4 xl:grid-cols-3">
            {visibleTickets.map((ticket) => (
              <OrderCard
                key={ticket.key}
                order={ticket.order}
                kotNumber={ticket.kotNumber}
                itemsOverride={ticket.isMultiKot ? ticket.items : undefined}
                statusOverride={ticket.isMultiKot ? ticket.status : undefined}
                totalOverride={ticket.isMultiKot ? ticket.total : undefined}
                currencySymbol={cs}
                onView={() => setViewOrder(ticket.order)}
                onViewBill={() => {
                  const ordTable = ticket.order.table ?? (ticket.order.tableId ? (data?.tables ?? []).find((t) => t.id === ticket.order.tableId) : null)
                  return setBillDoc({
                    checkId: ticket.order.checkId ?? null,
                    orderId: ticket.order.id,
                    table: ordTable
                      ? { name: ordTable.name, seats: ordTable.seats ?? 0, area: ordTable.area ?? '' }
                      : null,
                    autoPrint: false,
                  })
                }}
                canPrepare={canPrepare}
                canReady={canReady}
                canServe={canServe}
                canComplete={canComplete}
                canCollectPay={canCollectPay}
                canCancel={canCancel}
                busy={workingOrders.has(ticket.order.id) || Boolean(busy?.startsWith(ticket.order.id))}
                onUpdate={(next) => void updateStatus(ticket.order, next, ticket.isMultiKot ? ticket.kotNumber : undefined)}
                onPay={() => {
                  setPayOrder(ticket.order)
                  setPaymentMethod('CASH')
                }}
                canAccept={canAcceptHeld}
                accepting={ticket.order.status === 'PENDING_ACTIVATION' && workingOrders.has(ticket.order.id)}
                onAccept={() => void decideHeld(ticket.order, 'accept')}
                onReject={() => void decideHeld(ticket.order, 'reject')}
              />
            ))}
          </div>
        )}
      </div>

      {/* Payment dialog (single-order / Takeaway / Delivery fallback) */}
      <Dialog open={!!payOrder} onOpenChange={(o) => !o && setPayOrder(null)}>
        <DialogContent
          showCloseButton={false}
          className="w-[calc(100%-1.25rem)] max-w-[420px] gap-0 overflow-hidden rounded-[28px] border border-border/60 bg-card p-0 shadow-2xl sm:max-w-[440px]"
        >
          <DialogTitle className="sr-only">{t('orders.complete')}</DialogTitle>
          <DialogDescription className="sr-only">
            {payOrder ? `Order #${payOrder.orderNumber} · ${cs}${payOrder.total.toFixed(2)}` : ''}
          </DialogDescription>

          {payOrder && (
            <div className="relative max-h-[88dvh] overflow-y-auto px-4 pb-5 pt-5 sm:px-6 sm:pb-6 sm:pt-6">
              <button
                type="button"
                onClick={() => setPayOrder(null)}
                aria-label="Close"
                className="absolute right-4 top-4 z-10 grid size-9 place-items-center rounded-full border border-border/80 bg-card text-foreground shadow-sm transition-colors hover:bg-secondary"
              >
                <X className="size-4.5" strokeWidth={2.4} />
              </button>

              {/* Header */}
              <div className="flex items-start gap-3 pr-11">
                <span className="grid size-11 shrink-0 place-items-center rounded-2xl bg-primary/10 text-primary ring-1 ring-primary/20 sm:size-12">
                  <Wallet className="size-5.5 sm:size-6 text-primary" />
                </span>
                <div className="min-w-0 flex-1">
                  <h2 className="text-[20px] font-extrabold leading-tight tracking-tight text-foreground sm:text-[22px]">
                    Complete &amp; Pay
                  </h2>
                  <p className="mt-0.5 truncate text-[12.5px] text-muted-foreground sm:text-[13px]">
                    Settle the bill for Order #{payOrder.orderNumber}
                  </p>
                </div>
              </div>

              {/* Order context banner */}
              <div className="mt-3.5 flex items-center gap-2.5 rounded-2xl bg-primary/[0.04] px-3.5 py-3 border border-primary/20">
                <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-primary/10 text-primary border border-primary/20">
                  {payOrder.orderType === 'DELIVERY' ? (
                    <Truck className="size-5" />
                  ) : payOrder.orderType === 'TAKEAWAY' ? (
                    <ShoppingBag className="size-5" />
                  ) : (
                    <Table2 className="size-5" />
                  )}
                </span>
                <div className="min-w-0 flex-1">
                  <p className="truncate text-[16px] font-bold leading-tight text-foreground sm:text-[17px]">
                    {payOrder.customerName || `Order #${payOrder.orderNumber}`}
                  </p>
                  <p className="truncate text-[11.5px] text-muted-foreground sm:text-[12px]">
                    #{payOrder.orderNumber}
                    {payOrder.customerPhone ? ` · ${payOrder.customerPhone}` : ''}
                    {payOrder.table?.name ? ` · ${payOrder.table.name}` : ''}
                  </p>
                </div>
                <span className="shrink-0 rounded-full bg-primary/10 px-3 py-1 text-xs font-semibold text-primary">
                  {payOrder.orderType === 'DELIVERY'
                    ? 'Delivery'
                    : payOrder.orderType === 'TAKEAWAY'
                      ? 'Takeaway'
                      : 'Single Order'}
                </span>
              </div>

              {/* Bill Summary card */}
              <div className="mt-3.5 rounded-2xl border border-border/70 bg-card p-3.5 shadow-xs sm:p-4">
                <div className="flex items-center justify-between gap-2 border-b border-border/50 pb-2.5">
                  <p className="flex items-center gap-1.5 text-[14.5px] font-bold text-foreground sm:text-[15px]">
                    <Layers className="size-4 text-primary" />
                    Bill Summary
                  </p>
                  <span className="shrink-0 text-[11.5px] font-medium text-muted-foreground sm:text-[12px]">
                    (1 Order · {payOrder.items.reduce((q, it) => q + it.quantity, 0)} Items)
                  </span>
                </div>

                {payOrder.items.length > 0 && (
                  <div className="mt-2.5 max-h-36 space-y-1.5 overflow-y-auto border-b border-border/40 pb-2.5 scrollbar-thin">
                    {payOrder.items.map((it) => (
                      <div key={it.id} className="space-y-0.5">
                        <div className="flex items-baseline justify-between gap-2 text-[12.5px]">
                          <span className="min-w-0 truncate text-foreground">
                            <span className="font-semibold text-muted-foreground">{it.quantity}× </span>
                            {it.name}
                            {it.portion && (
                              <span className="ml-1.5 rounded border border-primary/20 bg-primary/10 px-1.5 py-0.5 align-middle text-[10px] font-semibold text-primary">
                                {it.portion}
                              </span>
                            )}
                          </span>
                          <span className="shrink-0 font-bold tabular-nums text-foreground">
                            {cs}
                            {(it.price * it.quantity).toFixed(2)}
                          </span>
                        </div>
                        {it.notes && (
                          <p className="text-[11px] text-muted-foreground pl-4 italic">
                            {it.notes}
                          </p>
                        )}
                      </div>
                    ))}
                  </div>
                )}

                <div className="mt-2.5 space-y-2 text-[13px]">
                  <div className="flex items-baseline justify-between gap-2">
                    <span className="text-muted-foreground">Subtotal</span>
                    <span className="font-semibold tabular-nums text-foreground">
                      {cs}
                      {payOrder.itemsTotal.toFixed(2)}
                    </span>
                  </div>
                  {payOrder.discount > 0 && (
                    <div className="flex items-baseline justify-between gap-2">
                      <span className="text-muted-foreground">Discount</span>
                      <span className="font-semibold tabular-nums text-foreground">
                        −{cs}
                        {payOrder.discount.toFixed(2)}
                      </span>
                    </div>
                  )}
                  <div className="flex items-baseline justify-between gap-2">
                    <span className="text-muted-foreground">Tax</span>
                    <span className="font-semibold tabular-nums text-foreground">
                      {cs}
                      {payOrder.tax.toFixed(2)}
                    </span>
                  </div>
                  {payOrder.serviceCharge > 0 && (
                    <div className="flex items-baseline justify-between gap-2">
                      <span className="text-muted-foreground">Service</span>
                      <span className="font-semibold tabular-nums text-foreground">
                        {cs}
                        {payOrder.serviceCharge.toFixed(2)}
                      </span>
                    </div>
                  )}
                </div>

                <div className="mt-3 flex items-center justify-between rounded-xl bg-primary/10 px-3.5 py-2.5 border border-primary/20">
                  <span className="text-[14.5px] font-bold text-foreground sm:text-[15px]">Total Amount</span>
                  <span className="text-[18px] font-extrabold tabular-nums text-foreground sm:text-[19px]">
                    {cs}
                    {payOrder.total.toFixed(2)}
                  </span>
                </div>
              </div>

              {/* Payment method */}
              <p className="mt-4 flex items-center gap-1.5 text-[14.5px] font-bold text-foreground sm:text-[15px]">
                <CreditCard className="size-4 text-primary" />
                Select Payment Method
              </p>
              <div className="mt-2.5 grid grid-cols-3 gap-2 sm:gap-2.5">
                {PAYMENT_METHODS.map((m) => {
                  const active = paymentMethod === m.value
                  const Icon = m.icon
                  return (
                    <button
                      type="button"
                      key={m.value}
                      onClick={() => setPaymentMethod(m.value)}
                      aria-pressed={active}
                      className={cn(
                        'relative flex flex-col items-center justify-center gap-1.5 rounded-2xl border-[1.5px] px-2 py-3.5 transition-all cursor-pointer',
                        active
                          ? 'border-primary bg-primary/[0.06] shadow-xs'
                          : 'border-border/80 bg-card hover:border-border hover:bg-secondary/40',
                      )}
                    >
                      <span
                        className={cn(
                          'absolute right-2.5 top-2.5 grid size-5 place-items-center rounded-full transition-colors',
                          active ? 'bg-primary text-primary-foreground shadow-xs' : 'border-[1.5px] border-border/80 bg-transparent',
                        )}
                      >
                        {active && <Check className="size-3" strokeWidth={3.5} />}
                      </span>
                      <Icon className={cn('size-6 sm:size-7', active ? 'text-primary' : 'text-muted-foreground')} />
                      <span className={cn('text-[13.5px]', active ? 'font-bold text-foreground' : 'font-medium text-foreground')}>{m.label}</span>
                    </button>
                  )
                })}
              </div>

              <Button
                onClick={handlePay}
                disabled={busy === payOrder.id + 'COMPLETED'}
                className="mt-4 h-12 w-full rounded-2xl bg-primary hover:bg-primary/90 text-[15px] font-bold text-primary-foreground shadow-md shadow-primary/25 transition-all cursor-pointer flex items-center justify-center gap-2"
              >
                {busy === payOrder.id + 'COMPLETED' ? (
                  <>
                    <Loader2 className="mr-2 size-5 animate-spin" /> Processing…
                  </>
                ) : (
                  <>
                    <span className="grid size-5.5 place-items-center rounded-full bg-white/20 text-white">
                      <Check className="size-3.5" strokeWidth={3.5} />
                    </span>
                    Complete Payment
                    <span className="ml-2 font-extrabold tabular-nums">
                      {cs}
                      {payOrder.total.toFixed(2)}
                    </span>
                  </>
                )}
              </Button>
            </div>
          )}
        </DialogContent>
      </Dialog>

      {/* Order details dialog */}
      <Dialog open={!!viewOrder} onOpenChange={(o) => !o && setViewOrder(null)}>
        <DialogContent className="sm:max-w-lg max-h-[85vh] overflow-y-auto scrollbar-thin">
          {viewOrder && (
            <>
              <DialogHeader>
                <DialogTitle className="flex items-center justify-between gap-2 pr-6">
                  <span>Order #{viewOrder.orderNumber}</span>
                  <div className="flex items-center gap-1.5">
                    <StatusBadge status={viewOrder.status} />
                    <OrderTypeBadge type={viewOrder.orderType} />
                  </div>
                </DialogTitle>
                <DialogDescription>
                  {orderWhen(viewOrder.createdAt, { weekday: true })}
                  {viewOrder.completedAt && (
                    <span className="text-muted-foreground"> · Completed {new Date(viewOrder.completedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
                  )}
                </DialogDescription>
              </DialogHeader>

              {/* Customer / table info */}
              <div className="grid grid-cols-2 gap-3 text-sm">
                <div className="rounded-xl bg-secondary/40 px-3 py-2">
                  <p className="text-[10px] uppercase tracking-wide text-muted-foreground">Type</p>
                  <p className="font-medium">
                    {viewOrder.orderType === 'DINE_IN' ? '🍽️ Dine In' : viewOrder.orderType === 'TAKEAWAY' ? '🥡 Takeaway' : '🛵 Delivery'}
                  </p>
                </div>
                <div className="rounded-xl bg-secondary/40 px-3 py-2">
                  <p className="text-[10px] uppercase tracking-wide text-muted-foreground">
                    {viewOrder.orderType === 'DINE_IN' ? 'Table' : 'Customer'}
                  </p>
                  <p className="font-medium truncate">
                    {viewOrder.orderType === 'DINE_IN'
                      ? (viewOrder.table?.name || '—')
                      : (viewOrder.customerName || viewOrder.customerPhone || '—')}
                  </p>
                </div>
                {viewOrder.customerPhone && viewOrder.orderType !== 'DINE_IN' && (
                  <div className="rounded-xl bg-secondary/40 px-3 py-2">
                    <p className="text-[10px] uppercase tracking-wide text-muted-foreground">Phone</p>
                    <p className="font-medium truncate">{viewOrder.customerPhone}</p>
                  </div>
                )}
                {viewOrder.servedBy && (
                  <div className="rounded-xl bg-secondary/40 px-3 py-2">
                    <p className="text-[10px] uppercase tracking-wide text-muted-foreground">Served by</p>
                    <p className="font-medium truncate">{viewOrder.servedBy.name}</p>
                  </div>
                )}
              </div>

              {/* Items */}
              <div className="space-y-1.5">
                <p className="text-xs font-semibold text-muted-foreground uppercase tracking-wide">Items ({viewOrder.items.length})</p>
                <Separator />
                {viewOrder.items.map((it) => (
                  <div key={it.id} className="flex justify-between text-sm py-1">
                    <span className="min-w-0">
                      <span className="text-muted-foreground font-medium">{it.quantity}× </span>
                      {it.name}
                      {it.portion && (
                        <span className="ml-1.5 rounded bg-primary/10 border border-primary/20 px-1 py-px text-[10px] font-semibold text-primary align-middle">
                          {it.portion}
                        </span>
                      )}
                      {it.notes && <span className="block text-xs text-muted-foreground italic pl-5">“{it.notes}”</span>}
                    </span>
                    <span className="text-muted-foreground whitespace-nowrap ml-2">{cs}{(it.price * it.quantity).toFixed(2)}</span>
                  </div>
                ))}
              </div>

              {viewOrder.notes && (
                <div className="rounded-xl bg-secondary/30 px-3 py-2">
                  <p className="text-[10px] uppercase tracking-wide text-muted-foreground mb-0.5">Order Note</p>
                  <p className="text-sm italic">“{viewOrder.notes}”</p>
                </div>
              )}

              {/* Totals */}
              <Separator />
              <div className="space-y-1.5 text-sm">
                <div className="flex justify-between"><span className="text-muted-foreground">Subtotal</span><span>{cs}{viewOrder.itemsTotal.toFixed(2)}</span></div>
                {viewOrder.discount > 0 && (
                  <div className="flex justify-between text-primary"><span>Discount {viewOrder.promoCode ? `(${viewOrder.promoCode})` : ''}</span><span>−{cs}{viewOrder.discount.toFixed(2)}</span></div>
                )}
                <div className="flex justify-between"><span className="text-muted-foreground">Tax</span><span>{cs}{viewOrder.tax.toFixed(2)}</span></div>
                <div className="flex justify-between"><span className="text-muted-foreground">Service</span><span>{cs}{viewOrder.serviceCharge.toFixed(2)}</span></div>
                <Separator />
                <div className="flex justify-between text-base font-bold"><span>Order Total</span><span className="text-gradient-primary">{cs}{viewOrder.total.toFixed(2)}</span></div>
              </div>

              {/* Payment */}
              <div className="flex items-center justify-between rounded-xl bg-secondary/30 px-3 py-2 text-sm">
                <span className="text-muted-foreground">Payment</span>
                <div className="flex items-center gap-2">
                  <PaymentPill status={viewOrder.paymentStatus} method={viewOrder.paymentMethod} />
                </div>
              </div>

              {viewOrder.promoCode && (
                <p className="text-xs text-muted-foreground text-center">Promo code <span className="font-mono font-semibold text-primary">{viewOrder.promoCode}</span> applied</p>
              )}

              <DialogFooter>
                <Button variant="secondary" onClick={() => setViewOrder(null)} className="w-full">Close</Button>
              </DialogFooter>
            </>
          )}
        </DialogContent>
      </Dialog>

      {readSitting && canReadOrders && <SessionDetailsDialog
        info={sessionInfo(readSitting)} financial={sessionFinancialState(readSitting, issuedFor(readSitting))}
        amounts={{ subtotal: issuedFor(readSitting)?.totals.subtotal ?? readSitting.subtotal + readSitting.discount,
          discount: issuedFor(readSitting)?.totals.discount ?? readSitting.discount, tax: readSitting.tax, service: readSitting.service }}
        close={() => setReadSittingKey(null)}
        goToPayment={!busy && !paySitting && readSitting.sessionStatus === 'ACTIVE' && paymentEligibility(readSitting).eligible ? () => {
          setReadSittingKey(null); openPayment(readSitting)
        } : undefined}
        refundReceipt={issuedFor(readSitting)?.refund?.status === 'CONFIRMED' ? () => {
          setReadSittingKey(null); openIssuedDoc(readSitting, 'refund')
        } : undefined}
      />}
      {cancelSitting && canCancelSittingOrder && <SessionCancelDialog key={cancelSitting.key} info={sessionInfo(cancelSitting)} eligible={cancellableSessionOrders(cancelSitting)}
        close={() => setCancelSittingKey(null)} confirm={async (selected, reason) => {
          const eligible = new Set(cancellableSessionOrders(cancelSitting).map(order => order.id))
          if (!selected.every(order => eligible.has(order.id))) throw new Error('An order is no longer eligible')
          // Keep the existing transaction per ticket: do not issue concurrent
          // recalculations or retry a batch blindly after a partial success.
          try { for (const order of selected) await handleCancelOrder(order, reason) }
          finally { syncOrders() }
        }} />}
      {refundSitting?.sessionId && canRefund && canReadOrders && issuedFor(refundSitting) && <SessionRefundDialog key={refundSitting.sessionId}
        info={sessionInfo(refundSitting)} restaurant={tenant.name} sessionId={refundSitting.sessionId} issued={issuedFor(refundSitting)!}
        close={() => setRefundSittingKey(null)} reconcile={async () => {
          const bill = await readIssued(refundSitting.checkId!).catch(() => null)
          return bill?.refund
        }} onState={refund => {
          const id = refundSitting.checkId!
          setIssuedBills(prev => prev[id] ? { ...prev, [id]: mergeIssuedCheck(prev[id], { ...prev[id], refund }) } : prev)
        }} />}
      <AddItemsModal
        open={Boolean(addItemsOrder) && (addItemsSittingKey ? Boolean(canCreateSessionOrder && addTarget) : !isEndedOrder(addItemsOrder?.id))}
        onOpenChange={(open) => { if (!open) { setAddItemsOrder(null); setAddItemsSittingKey(null) } }}
        order={addItemsOrder}
        session={addTarget && addSitting ? { ...addTarget, title: sittingTitle(addSitting), context: addSitting.area ?? undefined } : undefined}
        actorId={data?.currentStaff?.id ?? data?.currentUser?.id}
        currencySymbol={cs}
        menuItems={data?.menuItems ?? []}
        categories={data?.categories ?? []}
        tenantId={tenant.id}
        onSuccess={(updatedOrder) => {
          addOrUpdateOrder(updatedOrder)
          syncOrders()
        }}
      />

      <OrderDetailDrawer
        order={detailOrder}
        open={detailOrder !== null}
        onOpenChange={(v) => !v && openOrderDetail(null)}
        currencySymbol={cs}
        dishImages={dishImages}
        canPrepare={!detailReadOnly && canPrepare}
        canReady={!detailReadOnly && canReady}
        canServe={!detailReadOnly && canServe}
        canAccept={!detailReadOnly && canAcceptHeld}
        accepting={detailOrder?.status === 'PENDING_ACTIVATION' && workingOrders.has(detailOrder.id)}
        canCancel={!detailReadOnly && isOwnerManagerOrCashier && (canCancel || canEditOrders)}
        cancelling={detailOrder ? cancellingId === detailOrder.id : false}
        busy={detailOrder ? workingOrders.has(detailOrder.id) || Boolean(busy?.startsWith(detailOrder.id)) : false}
        onAccept={() => !detailReadOnly && detailOrder && void decideHeld(detailOrder, 'accept')}
        onReject={() => !detailReadOnly && detailOrder && void decideHeld(detailOrder, 'reject')}
        onUpdate={(next) => !detailReadOnly && detailOrder && void updateStatus(detailOrder, next)}
        onCancel={(reason) => {
          if (!detailReadOnly && detailOrder) void handleCancelOrder(detailOrder, reason)
        }}
        onBack={() => {
          const sitting = sittings.find((x) => x.orders.some((o) => o.id === detailOrder?.id))
          const id = detailOrder?.id
          openOrderDetail(null)
          if (sitting) {
            setFocusOrderId(id ?? null)
            openSitting(sitting)
          }
        }}
        canGoToPayment={(() => {
          if (detailReadOnly || !detailOrder) return false
          const sitting = sittings.find((x) => x.orders.some((o) => o.id === detailOrder.id))
          if (!sitting) return false
          return !busy && paymentEligibility(sitting).eligible
        })()}
        paymentBlockedReason={(() => {
          if (detailReadOnly || !detailOrder) return undefined
          const sitting = sittings.find((x) => x.orders.some((o) => o.id === detailOrder.id))
          if (!sitting) return undefined
          return paymentEligibility(sitting).reason
        })()}
        onGoToPayment={() => {
          if (detailReadOnly || !detailOrder) return
          const sitting = sittings.find((x) => x.orders.some((o) => o.id === detailOrder.id))
          if (!sitting) return
          if (busy || !paymentEligibility(sitting).eligible) return
          openOrderDetail(null)
          openPayment(sitting)
        }}
      />

      {/* The sitting's order book. Opened from its card, or from any of its
          order rows, which is where the per-order buttons used to live. */}
      {ordersSitting && (
        <SessionOrdersDrawer
          open
          initialTab={drawerTab}
          onOpenChange={(v) => {
            if (!v) openSitting(null)
          }}
          tableName={
            ordersSitting.tableName
              ? (ordersSitting.sessionLabel ? `${ordersSitting.tableName} · ${ordersSitting.sessionLabel}` : ordersSitting.tableName)
              : `Order #${ordersSitting.latest.orderNumber}`
          }
          area={ordersSitting.area}
          seats={ordersSitting.seats}
          orderType={ordersSitting.orderType}
          startedAt={ordersSitting.startedAt}
          endedAt={ordersSitting.endedAt}
          state={ordersSitting.state}
          orders={ordersSitting.orders}
          currencySymbol={cs}
          dishImages={dishImages}
          timeZone={restaurantTimeZone}
          bill={{
            subtotal: ordersSitting.subtotal,
            tax: ordersSitting.tax,
            service: ordersSitting.service,
            total: ordersSitting.total,
            paid: ordersSitting.paid,
            due: ordersSitting.due,
            awaiting: ordersSitting.awaiting,
          }}
          invoiceNumber={
            ordersSitting.checkId ? (checks[ordersSitting.checkId]?.invoiceNumber || null) : null
          }
          paymentMethod={ordersSitting.latest.paymentMethod}
          paidAt={ordersSitting.endedAt || ordersSitting.latest.completedAt || ordersSitting.latest.createdAt}
          canPay={
            ordersSitting.state === 'Active' && !busy && paymentEligibility(ordersSitting).eligible
          }
          onCompletePay={() => {
            const target = ordersSitting
            if (target.state === 'Ended' || busy || !paymentEligibility(target).eligible) return
            openSitting(null)
            openPayment(target)
          }}
          onPrintBill={() => {
            const target = ordersSitting
            setBillDoc({
              checkId: target.checkId,
              orderId: target.latest.id,
              table: target.tableName
                ? {
                  name: target.tableName,
                  seats: target.seats ?? 0,
                  area: target.area ?? '',
                }
                : target.tableId
                  ? {
                    name: 'Table',
                    seats: target.seats ?? 0,
                    area: target.area ?? '',
                  }
                  : null,
              autoPrint: true,
            })
          }}
          onDownloadBill={() => {
            const target = ordersSitting
            setBillDoc({
              checkId: target.checkId,
              orderId: target.latest.id,
              table: target.tableName
                ? {
                  name: target.tableName,
                  seats: target.seats ?? 0,
                  area: target.area ?? '',
                }
                : target.tableId
                  ? {
                    name: 'Table',
                    seats: target.seats ?? 0,
                    area: target.area ?? '',
                  }
                  : null,
              autoPrint: false,
            })
          }}
          focusOrderId={focusOrderId}
          activity={ordersSitting.orders.flatMap((o) => [
            { id: `${o.id}-placed`, label: `Order #${o.orderNumber} placed`, at: o.createdAt },
            ...(o.completedAt
              ? [{ id: `${o.id}-done`, label: `Order #${o.orderNumber} completed`, at: o.completedAt }]
              : []),
          ]).sort((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime())}
        />
      )}

      {/* The same till handles active settlement and a named ended check. */}
      <SessionPaymentDialog
        tableId={paySitting?.tableId ?? null}
        checkId={paySitting?.checkId ?? null}
        sessionId={paySitting?.sessionId ?? null}
        sittingKey={paySitting?.key ?? null}
        tableName={
          paySitting ? sittingTitle(paySitting) : null
        }
        tableHint={
          paySitting
            ? [paySitting.area, ORDER_TYPE_LABEL[paySitting.orderType] ?? paySitting.orderType]
              .filter(Boolean)
              .join(' · ')
            : undefined
        }
        currencySymbol={cs}
        startedAt={paySitting?.startedAt ?? null}
        canCollectPayment={canCollectPay}
        activeServiceBlocked={activeServiceBlocked}
        endedCheckOnly={collectingEndedCheck}
        open={canCollectPay && paySitting !== null}
        onOpenChange={(v) => !v && setPaySitting(null)}
        onPaid={handlePaid}
        sessionClosureConfirmed={!paySitting?.sessionId || tableSessions[paySitting.sessionId]?.status === 'ENDED'}
        onViewBill={canReadOrders ? async (originKey) => {
          const target = paySitting
          if (!target && !originKey) return
          const keyToFind = originKey ?? target?.key
          const fresh = sittings.find((s) => s.key === keyToFind)
          const chosen = fresh ?? target
          if (!chosen?.checkId || chosen.sharedBill) return
          const issued = await readIssued(chosen.checkId).catch(() => null)
          if (!issued) { toast.error('The issued invoice is not available yet.'); return }
          setPaySitting(null)
          setBillDoc({ checkId: chosen.checkId, orderId: chosen.latest.id, table: null, autoPrint: false, variant: 'bill', sessionTitle: sittingTitle(chosen) })
        } : undefined}
        onViewSession={(originKey) => {
          // "Session Details" is the sitting's own order book, the one its card
          // opens — not the printable bill. The fresher copy from the board is
          // preferred, because settling just moved its orders to Completed; the
          // snapshot this sheet was opened with is the fallback if the sitting
          // has already left the filtered board.
          const target = paySitting
          if (!target && !originKey) return
          setPaySitting(null)
          const keyToFind = originKey ?? target?.key
          const fresh = sittings.find((s) => s.key === keyToFind)
          const chosen = fresh ?? target
          if (!chosen) return
          if (canReadOrders) setReadSittingKey(chosen.key)
        }}
      />

      {/* The printable bill for one sitting — by check id, so it can only ever
          be the bill of the card that was pressed. */}
      <BillDialog
        key={billPreviewOpen && billDoc ? `${billDoc.checkId ?? billDoc.orderId}:${billDoc.variant ?? 'legacy'}:${viewedSessionId ?? ''}` : 'closed'}
        orderId={billDoc?.orderId ?? null}
        checkId={billDoc?.checkId ?? null}
        tableHint={billDoc?.table ?? null}
        autoPrint={billDoc?.autoPrint ?? false}
        variant={billDoc?.variant}
        sessionTitle={billDoc?.sessionTitle}
        ordersViewSessionId={viewedSessionId}
        refreshKey={billRevision}
        staffActions={!viewedSessionId && (canCollectBill || billRecoveryOrder) ? <>
          {billRecoveryOrder && <Button type="button" size="sm" variant="outline" disabled={Boolean(busy)} onClick={() => void updateStatus(billRecoveryOrder, 'COMPLETED')}>
            Retry settlement
          </Button>}
          {canCollectBill && billSitting?.checkId && <Button type="button" size="sm" onClick={() => {
            setBillDoc(null)
            setPaySitting(billSitting)
          }}>
            Collect payment
          </Button>}
        </> : undefined}
        open={billPreviewOpen}
        onOpenChange={(v) => !v && setBillDoc(null)}
      />

    </div>
  )
}

/**
 * Single source of truth for session-wide payment eligibility, shared across
 * SittingCard ("Complete & Pay"), OrderDetailDrawer ("Go to Payment"), and
 * SessionOrdersDrawer. Scoped strictly to orders in the selected sitting.
 */
function getSittingPaymentEligibility(
  sitting: Sitting,
  opts: {
    check?: { status: string; invoiceNumber?: string | null; orderCount: number }
    checkAllServed?: boolean
    hasPayPerm: boolean
  },
): { eligible: boolean; reason?: string; paidOff: boolean; awaiting: boolean } {
  const active = sitting.state === 'Active'
  const { check, checkAllServed = true, hasPayPerm } = opts
  const hasBill = check ? check.orderCount > 0 : !sitting.awaiting
  const awaiting = !hasBill
  const checkStatus = check?.status?.toUpperCase()
  const isVoidedCheck = checkStatus === 'VOID' || checkStatus === 'VOIDED' || checkStatus === 'CANCELLED'
  const isSettledCheck = checkStatus === 'PAID' || Boolean(check?.invoiceNumber)
  const paidOff = sitting.paidOff || isSettledCheck
  const unservedInSession = sitting.orders.some((o) =>
    ['PENDING_ACTIVATION', 'PENDING', 'PREPARING', 'READY'].includes(o.status),
  )
  const allSessionOrdersServed = !unservedInSession && sitting.allServed && checkAllServed
  const hasTarget = sitting.sessionId || sitting.checkId
    ? Boolean(sitting.sessionId && sitting.checkId && check)
    : sitting.latest.status !== 'COMPLETED'
  const hasBalance = sitting.due !== null && sitting.due > 0
  const eligible =
    active && sitting.sessionStatus === 'ACTIVE' &&
    hasPayPerm &&
    allSessionOrdersServed &&
    !paidOff && !sitting.sharedBill &&
    !isVoidedCheck &&
    hasBill && hasBalance &&
    (!sitting.checkId || checkStatus === 'OPEN' || checkStatus === 'UNSETTLED') &&
    hasTarget

  const reason = !hasPayPerm
    ? 'Payment permission is required'
    : isVoidedCheck
      ? 'This bill is voided'
      : !allSessionOrdersServed
        ? 'Serve all orders in this session before settling the bill'
        : paidOff
          ? 'This bill is paid'
          : sitting.sharedBill
            ? 'This bill could not be verified for this diner'
          : awaiting || !hasBalance
            ? 'No bill yet'
            : undefined

  return { eligible, reason, paidOff, awaiting }
}

const ORDER_TYPE_LABEL: Record<string, string> = {
  DINE_IN: 'Dine In',
  TAKEAWAY: 'Takeaway',
  DELIVERY: 'Delivery',
}

function formatPaymentMethod(m?: string | null): string {
  if (!m) return 'Unknown'
  const upper = m.toUpperCase()
  if (upper === 'CASH') return 'Cash'
  if (upper === 'CARD') return 'Card'
  if (upper === 'UPI') return 'UPI'
  if (upper === 'WALLET') return 'Wallet'
  return m
}

/** Money, in the restaurant's currency, grouped the Indian way. */
function money(symbol: string, amount: number): string {
  return `${symbol}${Number(amount ?? 0).toLocaleString('en-IN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`
}

function timeOf(iso: string): string {
  return new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
}


/**
 * Cell borders for the information strip.
 *
 * Two columns on a phone, four or five on a wide screen, so the edges cannot be
 * written once: an element that starts a row on a phone but sits mid-row on a
 * desktop needs its top border only below `md`.
 */
function cellEdge(index: number): string {
  return cn(
    'border-border',
    index % 2 === 1 && 'border-l',
    index >= 2 && 'border-t md:border-t-0',
    index > 0 && 'md:border-l',
  )
}

/**
 * The per-order card, for the roles that work one order at a time.
 *
 * A waiter carries plates and needs to see every line of the order in front of
 * them; a kitchen needs the whole ticket, not a summary of a table's evening.
 * So these roles keep the order-per-card board, and this card shows **all** of
 * it without asking for a click: number, table, time, status, and every item
 * with its quantity and portion. Nothing is behind an expander, because the
 * expander was exactly what a cook had no time for.
 *
 * The actions are the order's own forward transitions, gated by the same keys
 * the server checks: Kitchen holds prepare/ready, Waiter holds serve, and a
 * role without the key sees the control disabled rather than a dead 403.
 */
function OrderCard({
  order,
  kotNumber,
  itemsOverride,
  statusOverride,
  totalOverride,
  currencySymbol,
  onView,
  onViewBill,
  canPrepare,
  canReady,
  canServe,
  canComplete,
  canCollectPay,
  canCancel,
  busy,
  onUpdate,
  onPay,
  canAccept,
  accepting,
  onAccept,
  onReject,
}: {
  order: Order
  kotNumber?: number
  itemsOverride?: OrderItem[]
  statusOverride?: string
  totalOverride?: number
  currencySymbol: string
  onView: () => void
  onViewBill: () => void
  canPrepare: boolean
  canReady: boolean
  canServe: boolean
  canComplete: boolean
  canCollectPay: boolean
  canCancel: boolean
  busy: boolean
  onUpdate: (next: string) => void
  onPay: () => void
  canAccept: boolean
  accepting: boolean
  onAccept: () => void
  onReject: () => void
}) {
  const t = useT()
  const displayStatus = statusOverride ?? order.status
  const displayItems = itemsOverride ?? order.items
  const displayTotal = totalOverride ?? order.total
  const action = actionForStatus(displayStatus)
  const next = action?.nextStatus
  const keyPerms: Record<string, boolean> = {
    'orders.prepare': canPrepare,
    'orders.ready': canReady,
    'orders.serve': canServe,
    'orders.complete': canComplete,
  }
  const canRun =
    next === 'COMPLETED'
      ? canComplete && canCollectPay
      : next
        ? (keyPerms[ORDER_STATUS_KEYS[next]] ?? false)
        : false
  const isPaid = order.paymentStatus === 'PAID'
  const canCancelOrder =
    canCancel &&
    !isPaid &&
    !['SERVED', 'COMPLETED', 'CANCELLED'].includes(displayStatus)
  const billReady = displayStatus === 'COMPLETED'

  const where =
    order.orderType === 'DINE_IN'
      ? order.table?.name || '—'
      : order.orderType === 'TAKEAWAY'
        ? 'Takeaway'
        : 'Delivery'
  const who = order.customerName || order.customerPhone || null
  const accent = ORDER_STATUS[displayStatus as keyof typeof ORDER_STATUS]?.color ?? '#94a3b8'
  const isRecent = displayStatus === 'PENDING' && Date.now() - new Date(order.createdAt).getTime() < 60000

  return (
    <Card
      data-order-card
      className={cn(
        'flex min-h-[550px] w-full flex-col overflow-hidden rounded-2xl border border-border bg-card p-0',
        'shadow-[0_1px_2px_rgba(15,23,42,0.04)] transition-[box-shadow,border-color] duration-300',
        isRecent && 'border-primary/40 shadow-[0_0_0_2px_rgba(249,115,22,0.18)]',
      )}
    >
      {/* Header: the number, where it is, and what state it is in. */}
      <div className="flex items-start justify-between gap-2 p-3.5 pb-2.5">
        <div className="flex min-w-0 items-center gap-2">
          <span aria-hidden className="h-6 w-[3px] shrink-0 rounded-full" style={{ backgroundColor: accent }} />
          <span className="truncate text-[15px] font-bold tracking-tight">
            #{order.orderNumber}
            {kotNumber && (
              <span className="ml-1 rounded-md bg-secondary px-1.5 py-0.5 text-xs font-semibold text-muted-foreground">
                KOT {kotNumber}
              </span>
            )}
          </span>
          {isRecent && (
            <span className="shrink-0 rounded-full bg-primary px-1.5 py-0.5 text-[10px] font-bold text-primary-foreground">
              NEW
            </span>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <StatusBadge status={displayStatus} />
          <OrderTypeBadge type={order.orderType} />
        </div>
      </div>

      {/* Where and when — the two things a floor lead asks first. */}
      <div className="flex items-center justify-between gap-2 px-3.5 pb-2.5 text-[11.5px] text-muted-foreground">
        <span className="inline-flex min-w-0 items-center gap-1.5">
          <Utensils className="size-3.5 shrink-0" />
          <span className="truncate font-medium text-foreground/80">{where}</span>
          {who && <span className="truncate text-muted-foreground/80">· {who}</span>}
        </span>
        <span className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap">
          <Clock className="size-3" />
          {orderWhen(order.createdAt)}
        </span>
      </div>

      <Separator />

      {/* Every line, always. A cook reads the whole ticket; a waiter carries the
          whole tray. Nothing here is collapsed, capped or scrolled. */}
      <div className="space-y-1.5 px-3.5 py-3">
        {displayItems.map((it) => (
          <div key={it.id} className="flex items-baseline justify-between gap-3 text-[13px]">
            <span className="min-w-0">
              <span className="font-semibold text-muted-foreground">{it.quantity}× </span>
              <span className="font-medium text-foreground">{it.name}</span>
              {it.portion && (
                <span className="ml-1.5 rounded border border-border bg-secondary px-1 py-px align-middle text-[10px] font-semibold text-muted-foreground">
                  {it.portion}
                </span>
              )}
              {it.notes && (
                <span className="mt-0.5 block truncate text-[11px] italic text-muted-foreground/90">
                  “{it.notes}”
                </span>
              )}
            </span>
            <span className="shrink-0 tabular-nums text-muted-foreground">
              {currencySymbol}
              {(it.price * it.quantity).toFixed(2)}
            </span>
          </div>
        ))}
        {displayItems.length === 0 && <p className="text-xs text-muted-foreground">No items</p>}
        {order.notes && (
          <p className="pt-0.5 text-[11.5px] italic text-muted-foreground">“{order.notes}”</p>
        )}
      </div>

      <Separator />

      {/* Money and the next move. */}
      <div className="mt-auto space-y-2.5 p-3.5">
        <div className="flex items-center justify-between">
          <div className="flex flex-col leading-tight">
            <span className="text-[9.5px] font-medium uppercase tracking-[0.08em] text-muted-foreground">
              Total
            </span>
            <span className="text-[17px] font-bold tabular-nums">
              {currencySymbol}
              {displayTotal.toFixed(2)}
            </span>
          </div>
          <PaymentPill status={order.paymentStatus} method={order.paymentMethod} />
        </div>

        {order.status === 'PENDING_ACTIVATION' ? (
          <div className="flex flex-wrap gap-1.5">
            <Button
              onClick={onAccept}
              disabled={accepting || !canAccept}
              title={!canAccept ? "You don't have permission to accept orders" : undefined}
              className="h-9 flex-1"
            >
              {accepting ? <Loader2 className="mr-1.5 size-4 animate-spin" /> : <Check className="mr-1.5 size-4" />}
              Accept
            </Button>
            <Button
              variant="outline"
              onClick={onReject}
              disabled={accepting || !canAccept}
              title={!canAccept ? "You don't have permission to reject orders" : undefined}
              className="h-9 flex-1"
            >
              <XCircle className="mr-1.5 size-4" />
              Reject
            </Button>
            <Button variant="outline" size="sm" onClick={onView} className="h-9 px-2.5" aria-label="View order">
              <Eye className="size-4" />
            </Button>
          </div>
        ) : action && canRun ? (
          <div className="flex flex-wrap gap-1.5">
            <Button
              onClick={() => (action.nextStatus === 'COMPLETED' ? onPay() : onUpdate(action.nextStatus!))}
              disabled={busy}
              className="h-9 flex-1"
              variant={action.variant}
            >
              {busy && action.icon ? (
                <Loader2 className="mr-1.5 size-4 animate-spin" />
              ) : (
                action.icon && <action.icon className="mr-1.5 size-4" />
              )}
              {t(action.label)}
            </Button>
            <Button variant="outline" size="sm" onClick={onView} className="h-9 px-2.5" aria-label="View order">
              <Eye className="size-4" />
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={onViewBill}
              disabled={!billReady}
              title="The bill becomes available once the order is completed"
              aria-label={`Bill for order ${order.orderNumber} (available once the order is completed)`}
              className="h-9 px-2.5"
            >
              <FileText className="size-4" />
            </Button>
            {canCancelOrder && (
              <Button
                variant="outline"
                size="sm"
                onClick={() => onUpdate('CANCELLED')}
                title="Cancel order (kept in history)"
                aria-label={`Cancel order ${order.orderNumber}`}
                className="h-9 px-2.5 text-muted-foreground hover:border-destructive/50 hover:text-destructive"
              >
                <XCircle className="size-4" />
              </Button>
            )}
          </div>
        ) : (
          <div className="flex flex-wrap gap-1.5">
            {/* Either the order is finished, or the next move belongs to a key
                this role does not hold. A waiter has no business seeing a
                disabled "Complete & Pay"; they see where it stands. */}
            <div className="inline-flex flex-1 items-center gap-1.5 rounded-lg bg-secondary/50 px-3 py-2 text-xs text-muted-foreground">
              {action ? <Clock className="size-3.5" /> : <CheckCircle2 className="size-3.5" />}
              {action
                ? waitingOn(action.nextStatus)
                : order.status === 'COMPLETED'
                  ? 'Completed'
                  : 'Cancelled'}
            </div>
            <Button variant="outline" size="sm" onClick={onView} className="h-9 px-2.5" aria-label="View order">
              <Eye className="size-4" />
            </Button>
            <Button
              variant={billReady ? 'default' : 'outline'}
              size="sm"
              onClick={onViewBill}
              disabled={!billReady}
              title={billReady ? 'View, print or download the bill' : 'No bill for a cancelled order'}
              className="h-9 px-2.5"
              aria-label="Bill"
            >
              <FileText className="size-4" />
            </Button>
            {canCancelOrder && (
              <Button
                variant="outline"
                size="sm"
                onClick={() => onUpdate('CANCELLED')}
                title="Cancel order (kept in history)"
                aria-label={`Cancel order ${order.orderNumber}`}
                className="h-9 px-2.5 text-muted-foreground hover:border-destructive/50 hover:text-destructive"
              >
                <XCircle className="size-4" />
              </Button>
            )}
          </div>
        )}
      </div>
    </Card>
  )
}

/**
 * One sitting, as one card.
 *
 * A card is a bill, so it is grouped by session and never by table: two parties
 * at the same table are two cards, two totals, two bills. Every order the table
 * wrote sits inside it as a row, in the order they were written, each keeping
 * its own status — a sitting with one dish cooking and one served is normal and
 * has to look normal.
 *
 * Money comes from the server's check (`sitting.total/paid/due`), never from
 * adding the rows up here. Collapsing the card hides the detail, not the bill:
 * the totals and the actions stay, because a cashier who has collapsed a card
 * still needs to take its money.
 */
function sittingTitle(s: Sitting) {
  if (s.orderType === 'DINE_IN' && s.tableName) return [s.tableName, s.sessionLabel].filter(Boolean).join(' · ')
  return s.latest.customerName ? `${ORDER_TYPE_LABEL[s.orderType] ?? s.orderType} · ${s.latest.customerName}` : `Order #${s.latest.orderNumber}`
}

function sittingCounts(s: Sitting) {
  const history = s.state === 'Ended' || s.orders.every(o => o.status === 'CANCELLED')
  const shown = history ? s.orders : s.orders.filter(o => !['CANCELLED', 'REJECTED'].includes(o.status))
  return {
    orders: shown.length,
    items: shown.reduce((n, o) => n + o.items.reduce((q, i) => q + (history || i.status !== 'CANCELLED' ? i.quantity : 0), 0), 0),
  }
}

function sessionOrderTarget(s: Sitting, check: CheckSummary | undefined, sessionTableId?: string | null) {
  if (s.sessionStatus !== 'ACTIVE' || !s.sessionId || !s.checkId || s.sharedBill || s.paidOff ||
    !check || !['OPEN', 'UNSETTLED'].includes(check.status) || check.invoiceNumber || !check.orderCount ||
    (check.sessionId !== undefined && check.sessionId !== s.sessionId)) return null
  // Historical orders need not carry a table ID. The active session owns the
  // table and check, so the same target drives the menu and the actual write.
  if (s.orderType === 'DINE_IN' && !sessionTableId) return null
  if (!['DINE_IN', 'TAKEAWAY', 'DELIVERY'].includes(s.orderType)) return null
  return { id: s.sessionId, tableId: s.orderType === 'DINE_IN' ? sessionTableId : undefined, checkId: s.checkId, orderType: s.orderType }
}

function cancellableSessionOrders(s: Sitting) {
  if (s.sessionStatus !== 'ACTIVE' || s.paidOff) return []
  return s.orders.filter(o => ['PENDING', 'PREPARING', 'READY'].includes(o.status) && o.paymentStatus?.toUpperCase() !== 'PAID')
}

function independentEnded(s: Sitting) {
  return s.sessionStatus === 'ENDED' && Boolean(s.sessionId) && !s.sharedBill && s.served > 0 &&
    s.orders.every(o => ['SERVED', 'COMPLETED', 'CANCELLED', 'REJECTED'].includes(o.status) && o.paymentStatus?.toUpperCase() !== 'REFUNDED')
}

function SittingCard({
  sitting,
  eligibility,
  serviceComplete,
  service,
  currencySymbol,
  dishImages,
  timeZone = 'Asia/Kolkata',
  now,
  canComplete,
  canCollectPay,
  issued,
  canRead,
  canAddItems,
  addTarget,
  canCancel,
  canRefund,
  paymentBusy,
  onView,
  onCancel,
  onRefund,
  onOpenOrders,
  onWorkOrder,
  onRejectHeld,
  orderActionBusy,
  canWorkOrder,
  onCompletePay,
  onBill,
  onViewBill,
  canViewBill,
  onAddItems,
  settlementRetryOrder,
  onRetrySettlement,
  retryingSettlement,
}: {
  sitting: Sitting
  eligibility: ReturnType<typeof getSittingPaymentEligibility>
  serviceComplete: boolean
  service?: import('@/lib/order-service').SessionService
  currencySymbol: string
  dishImages: Record<string, string>
  timeZone?: string
  now: number
  canComplete: boolean
  canCollectPay: boolean
  issued?: IssuedCheck
  canRead: boolean
  canAddItems: boolean
  addTarget: ReturnType<typeof sessionOrderTarget>
  canCancel: boolean
  canRefund: boolean
  paymentBusy: boolean
  onView: () => void
  onCancel: () => void
  onRefund: () => void
  onOpenOrders: (sitting: Sitting) => void
  onWorkOrder: (order: Order) => void
  onRejectHeld: (order: Order) => void
  orderActionBusy: (order: Order) => boolean
  canWorkOrder: (order: Order) => boolean
  onCompletePay: (sitting: Sitting) => void
  onBill: (sitting: Sitting, variant: 'bill' | 'receipt') => void
  onViewBill: () => void
  canViewBill: boolean
  onAddItems: () => void
  settlementRetryOrder?: Order
  onRetrySettlement: (order: Order) => void
  retryingSettlement?: boolean
}) {
  const active = sitting.sessionStatus === 'ACTIVE'
  const ended = sitting.sessionStatus === 'ENDED'
  const hasPayPerm = canComplete && canCollectPay
  const onlyPendingActivation = sitting.orders.every((order) => order.status === 'PENDING_ACTIVATION')
  const canPay = active && eligibility.eligible && !paymentBusy
  const showAddItems = active && canAddItems
  const showCancel = canCancel && cancellableSessionOrders(sitting).length > 0

  // The parent keys each card by session ID, so another sitting cannot reuse this state.
  const [expansion, setExpansion] = useState<OrderExpansion | null>(null)
  const currentExpansion = reconcileOrderExpansion(expansion, sitting.orders)
  if (currentExpansion !== expansion) setExpansion(currentExpansion)

  const billTotal = sitting.total
  const financial = sessionFinancialState({ ...sitting, total: billTotal }, issued)
  const servingLabel = sessionServiceLabel(service, sitting.orders, serviceComplete)
  const paymentReason = eligibility.reason
  const { orders: shownOrderCount, items: shownItemCount } = sittingCounts(sitting)
  const cardName = sittingTitle(sitting)
  const sessionStats = [
    {
      icon: ClipboardCheck,
      full: `${shownOrderCount} Order${shownOrderCount === 1 ? '' : 's'}`,
      count: String(shownOrderCount),
      suffix: shownOrderCount === 1 ? 'Order' : 'Orders',
      title: `${shownOrderCount} Order${shownOrderCount === 1 ? '' : 's'}`,
    },
    {
      icon: Layers,
      full: `${shownItemCount} Item${shownItemCount === 1 ? '' : 's'}`,
      count: String(shownItemCount),
      suffix: shownItemCount === 1 ? 'Item' : 'Items',
      title: `${shownItemCount} Item${shownItemCount === 1 ? '' : 's'}`,
    },
    {
      icon: ConciergeBell,
      full: ORDER_TYPE_LABEL[sitting.orderType] ?? sitting.orderType,
      title: `Order Type: ${ORDER_TYPE_LABEL[sitting.orderType] ?? sitting.orderType}`,
    },
    {
      icon: Clock,
      full: shortDuration(sitting.startedAt, sitting.endedAt, now),
      title: `Duration: ${sittingDuration(sitting.startedAt, sitting.endedAt, now)}`,
    },
  ]

  return (
    <Card
      data-order-card
      data-session-card={sitting.sessionId ?? undefined}
      className={cn(
        '@container/session relative w-full min-w-0 self-start gap-1.5 rounded-[20px] border p-2.5 sm:p-3 transition-colors motion-reduce:transition-none',
        'bg-gradient-to-b from-card via-card to-orange-50/55 dark:to-orange-950/20 shadow-[0_2px_10px_-2px_rgba(15,23,42,0.08)] dark:shadow-[0_4px_14px_-4px_rgba(0,0,0,0.45)]',
        'border-primary/35 hover:border-primary/50',
      )}
    >
      {/* Session header */}
      <div className="flex min-h-11 items-start justify-between gap-1.5">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <span className="grid size-9 shrink-0 place-items-center rounded-xl bg-orange-100/85 text-orange-800 dark:bg-orange-400/15 dark:text-orange-300 @[20rem]/session:size-10">
            {sitting.orderType === 'DINE_IN' && sitting.tableName ? (
              <Table2 aria-hidden className="size-[18px] stroke-[2.2]" />
            ) : sitting.orderType === 'DELIVERY' ? (
              <Truck aria-hidden className="size-5 stroke-[2.2]" />
            ) : (
              <ShoppingBag aria-hidden className="size-5 stroke-[2.2]" />
            )}
          </span>
          <div className="min-w-0 flex-1">
            <h3 className="text-[15px] @[20rem]/session:text-[17px] font-extrabold leading-[1.14] tracking-tight text-foreground [overflow-wrap:anywhere]">
              {cardName}
            </h3>
            <p className="mt-1 text-[11px] font-medium leading-snug text-muted-foreground [overflow-wrap:anywhere]">
              {sitting.orderType === 'DINE_IN' && sitting.tableName
                ? [sitting.area, sitting.seats ? `${sitting.seats} Seats` : null].filter(Boolean).join(' · ')
                : ORDER_TYPE_LABEL[sitting.orderType] ?? sitting.orderType}
            </p>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-0.5">
          <span
            className={cn(
              'inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-1 text-[11px] font-bold leading-none',
              onlyPendingActivation
                ? 'bg-amber-100 text-amber-950 dark:bg-amber-400/15 dark:text-amber-200'
                : active
                  ? 'bg-emerald-100 text-emerald-900 dark:bg-emerald-400/15 dark:text-emerald-200'
                  : 'bg-secondary text-muted-foreground',
            )}
          >
            <span
              className={cn(
                'size-1.5 rounded-full',
                onlyPendingActivation
                  ? 'bg-amber-500'
                  : active
                    ? 'bg-emerald-500'
                    : 'bg-muted-foreground',
              )}
            />
            <span>{ended ? 'Session ended' : active ? 'Active' : onlyPendingActivation ? 'Awaiting' : 'Status unavailable'}</span>
          </span>

          {(canRead || showAddItems || showCancel || canRefund) && <DropdownMenu modal={false}>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="icon"
                aria-label="More session actions"
                className="size-11 shrink-0 rounded-xl text-muted-foreground hover:bg-orange-500/10 hover:text-foreground cursor-pointer"
              >
                <MoreHorizontal aria-hidden className="size-5" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-52">
              {canRead && <DropdownMenuItem onSelect={onView}><Eye /> View Order Details</DropdownMenuItem>}
              {showAddItems && <DropdownMenuItem disabled={!addTarget || paymentBusy} onSelect={onAddItems} className={addTarget && !paymentBusy ? 'font-semibold text-primary focus:text-primary' : undefined}><PlusCircle /> Add Items</DropdownMenuItem>}
              {canRead && <DropdownMenuItem disabled={!canViewBill} onSelect={onViewBill}><FileText /> View Bill</DropdownMenuItem>}
              {canRead && <DropdownMenuItem disabled={!issued} onSelect={() => onBill(sitting, 'receipt')}><Printer /> Print Receipt</DropdownMenuItem>}
              {(showCancel || canRefund) && (canRead || showAddItems) && <DropdownMenuSeparator />}
              {showCancel && <DropdownMenuItem disabled={paymentBusy} onSelect={onCancel} className="text-destructive"><Trash2 /> Cancel Order</DropdownMenuItem>}
              {canRefund && <DropdownMenuItem disabled={paymentBusy || !canStartSessionRefund(issued, independentEnded(sitting), hasCancelledLines(sitting.orders))} onSelect={onRefund}><ReceiptText /> {issued?.refund?.status === 'PENDING_CONFIRMATION' && issued.refund.attemptKey ? 'Resume Refund' : issued?.refund?.status === 'PENDING_CONFIRMATION' && issued.refund.canReconcile ? 'Reconcile Refund' : hasCancelledLines(sitting.orders) ? 'No verified refund for cancelled items' : 'Refund Full Invoice'}</DropdownMenuItem>}
            </DropdownMenuContent>
          </DropdownMenu>}
        </div>
      </div>

      {/* Session metadata strip */}
      <div className="grid grid-cols-4 divide-x divide-orange-800/12 rounded-xl bg-orange-100/55 px-0.5 py-1.5 dark:divide-white/12 dark:bg-orange-300/[0.08]">
        {sessionStats.map(({ icon: Icon, full, count, suffix, title }) => (
          <div
            key={title}
            title={title}
            className="flex min-w-0 flex-wrap content-center items-center justify-center gap-x-1 gap-y-0.5 px-0.5 text-center"
          >
            <Icon aria-hidden className="size-3.5 shrink-0 text-orange-700 dark:text-orange-300 stroke-[2.2]" />
            <span className="min-w-0 text-[11px] font-semibold leading-tight text-foreground tabular-nums [overflow-wrap:anywhere]">
              {count ? (
                <>
                  <span>{count}</span>
                  <span> {suffix}</span>
                </>
              ) : (
                full
              )}
            </span>
          </div>
        ))}
      </div>

      {/* Orders container */}
      <div
        data-sitting-orders
        role="region"
        aria-label={`Orders for ${cardName}`}
        tabIndex={0}
        className="min-h-0 space-y-1.5 max-h-[min(56vh,30rem)] overflow-y-auto scrollbar-thin focus-visible:rounded-[14px] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/60"
      >
        {sitting.orders.map((order) => (
          <OrderRow
            key={order.id}
            order={order}
            currencySymbol={currencySymbol}
            dishImages={dishImages}
            timeZone={timeZone}
            now={now}
            expanded={currentExpansion.openId === order.id}
            onToggle={() => setExpansion(toggleOrderExpansion(currentExpansion, order.id))}
            onWork={(active || onlyPendingActivation) && !sitting.paidOff && canWorkOrder(order) ? () => onWorkOrder(order) : undefined}
            onReject={order.status === 'PENDING_ACTIVATION' && (active || onlyPendingActivation) && !sitting.paidOff && canWorkOrder(order) ? () => onRejectHeld(order) : undefined}
            workBusy={orderActionBusy(order)}
          />
        ))}
      </div>

      {/* Payment summary and bottom actions */}
      <div className="grid min-w-0 gap-1.5">
        <div className="rounded-[14px] border border-orange-900/12 bg-orange-100/45 px-0.5 py-1 dark:border-white/12 dark:bg-orange-300/[0.07]">
          <dl aria-label="Bill totals" className="grid grid-cols-3 items-stretch divide-x divide-orange-900/12 dark:divide-white/12">
            <Figure label="Total" icon={Layers} amount={financial.total} currencySymbol={currencySymbol} struck={financial.badge === 'Cancelled'} />
            <Figure label={financial.label} icon={Wallet} amount={financial.amount} currencySymbol={currencySymbol} tone={financial.badge === 'Due' ? 'due' : undefined} />
            <div className="flex min-w-0 flex-col items-center gap-0.5 px-1 py-0.5 text-center"><dt className="text-xs font-medium leading-tight text-neutral-600 dark:text-muted-foreground">Payment status</dt><dd className={cn('max-w-full rounded-full px-1.5 py-0.5 text-[length:clamp(0.58rem,3.6cqw,0.75rem)] font-bold leading-tight [overflow-wrap:anywhere]',
              financial.badge === 'Paid' ? 'bg-emerald-100 text-emerald-900 dark:bg-emerald-400/15 dark:text-emerald-200'
              : financial.badge === 'Refunded' ? 'bg-amber-100 text-amber-900 dark:bg-amber-400/15 dark:text-amber-200'
              : 'bg-red-100 text-red-800 dark:bg-red-400/15 dark:text-red-300')}>{financial.badge}</dd></div>
          </dl>
        </div>

        {financial.badge === 'Cancelled' || financial.badge === 'Refunded' ? (
          <div className="flex min-h-11 items-center justify-center gap-2 rounded-xl border border-red-200 bg-red-50 px-2 text-sm font-bold text-red-800 dark:border-red-400/20 dark:bg-red-400/10 dark:text-red-200">
            <XCircle className="size-4" aria-hidden />
            {financial.badge === 'Cancelled' ? 'Order Cancelled' : 'Refund Completed'}
          </div>
        ) : financial.badge === 'Due' && <div className={cn(
          'grid min-w-0 items-center gap-1.5',
          active
            ? '@[16.5rem]/session:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]'
            : 'grid-cols-[minmax(0,1fr)_auto] @[21rem]/session:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)]',
        )}>
          {active ? <div
            data-serve-chip
            className={cn(
              'flex min-h-11 min-w-0 items-center justify-center gap-1 rounded-lg border px-1.5 py-1 text-center text-[11px] font-bold leading-tight',
              serviceComplete
                ? 'border-emerald-300 bg-emerald-50 text-emerald-800 dark:border-emerald-400/30 dark:bg-emerald-400/10 dark:text-emerald-200'
                : 'border-orange-300/80 bg-orange-50 text-orange-900 dark:border-orange-400/35 dark:bg-orange-400/10 dark:text-orange-200',
            )}
          >
            <ConciergeBell
              aria-hidden
              className={cn(
                'size-3.5 shrink-0 transition-colors duration-200 stroke-[2.2]',
                serviceComplete
                  ? 'text-emerald-600 dark:text-emerald-400'
                  : 'text-orange-700 dark:text-orange-300',
              )}
            />
            <span>{servingLabel}</span>
          </div> : null}
          {settlementRetryOrder && !eligibility.eligible ? <Button type="button" variant="outline" disabled={retryingSettlement} onClick={() => onRetrySettlement(settlementRetryOrder)} className="h-auto min-h-11 min-w-0 whitespace-normal rounded-xl px-2.5 py-1.5">
            Retry settlement
          </Button> : (active ? hasPayPerm : ended && canRead && canCollectPay) && <Button
            disabled={active && !canPay}
            title={active && !canPay ? paymentReason : undefined}
            onClick={() => {
              if (canPay) onCompletePay(sitting)
              else if (!active) onOpenOrders(sitting)
            }}
            className={cn(
              'h-auto min-h-11 min-w-0 gap-1 rounded-xl px-2.5 py-1.5 text-center text-xs font-bold leading-tight whitespace-normal transition-colors motion-reduce:transition-none',
              !active && 'col-span-full @[21rem]/session:col-span-1',
              canPay
                ? 'border border-primary bg-primary text-orange-950 hover:bg-primary/85 cursor-pointer'
                : active
                  ? 'border border-border bg-muted text-muted-foreground dark:border-white/15 dark:bg-secondary shadow-none disabled:opacity-100 disabled:cursor-not-allowed'
                  : 'border border-border bg-card text-foreground hover:bg-secondary cursor-pointer shadow-xs',
            )}
          >
            <span>{active || canPay ? 'Complete & Pay' : 'Session Details'}</span>
            <ChevronRight aria-hidden className="size-4 stroke-[2.5] shrink-0" />
          </Button>}
        </div>}
      </div>
    </Card>
  )
}

function compactMoney(symbol: string, amount: number) {
  return Number.isInteger(amount) ? `${symbol}${amount.toLocaleString('en-IN')}` : money(symbol, amount)
}

function Figure({ icon: Icon, label, amount, currencySymbol, tone, struck }: {
  icon?: typeof Layers
  label: string
  amount: number | null
  currencySymbol: string
  tone?: 'paid' | 'due'
  struck?: boolean
}) {
  return (
    <div className="flex min-w-0 flex-col items-center gap-0.5 px-1 py-0.5 text-center">
      <div className="flex items-center gap-1">
        {Icon && (
          <Icon
            aria-hidden
            className="size-3.5 sm:size-4 shrink-0 text-orange-500 dark:text-orange-400 stroke-[2.2]"
          />
        )}
        <dt className="text-xs font-medium text-neutral-600 dark:text-muted-foreground">
          {label}
        </dt>
      </div>
      <dd
        aria-label={amount === null ? 'Unknown' : undefined}
        className={cn(
          'max-w-full whitespace-nowrap text-[length:clamp(0.7rem,5cqw,1.3rem)] font-extrabold tabular-nums leading-tight tracking-tight',
          (amount !== null && Math.abs(amount) >= 100000) && 'text-[length:clamp(0.58rem,3.7cqw,1rem)]',
          struck && 'line-through opacity-65',
          tone === 'paid' && 'text-emerald-700 dark:text-emerald-300',
          tone === 'due' && 'text-red-800 dark:text-red-300',
          !tone && 'text-foreground',
        )}
      >
        {amount === null ? '—' : money(currencySymbol, amount)}
      </dd>
    </div>
  )
}

function DishThumb({ src, className }: { src?: string; className?: string }) {
  const [failedSrc, setFailedSrc] = useState<string>()
  return (
    <span
      className={cn(
        'relative grid size-8 shrink-0 place-items-center overflow-hidden rounded-lg border border-orange-900/10 bg-orange-50 text-orange-700 dark:border-white/10 dark:bg-secondary dark:text-orange-300',
        className,
      )}
    >
      <Utensils aria-hidden className="size-3.5" />
      {src && failedSrc !== src && (
        // Menu image URLs are already supplied by the existing menu data.
        <img
          src={src}
          alt=""
          loading="lazy"
          onError={() => setFailedSrc(src)}
          className="absolute inset-0 size-full object-cover"
        />
      )}
    </span>
  )
}

function OrderRow({
  order,
  currencySymbol,
  dishImages,
  timeZone = 'Asia/Kolkata',
  now = Date.now(),
  expanded,
  onToggle,
  onWork,
  onReject,
  workBusy,
}: {
  order: Order
  currencySymbol: string
  dishImages: Record<string, string>
  timeZone?: string
  now?: number
  expanded: boolean
  onToggle: () => void
  onWork?: () => void
  onReject?: () => void
  workBusy: boolean
}) {
  const t = useT()
  const id = useId()
  const [showAllItems, setShowAllItems] = useState(false)
  const [prevExpanded, setPrevExpanded] = useState(expanded)
  if (prevExpanded !== expanded) {
    setPrevExpanded(expanded)
    if (!expanded) setShowAllItems(false)
  }

  const state = ORDER_STATUS[order.status as keyof typeof ORDER_STATUS]
  const StatusIcon = order.status === 'PREPARING' ? ChefHat
    : ['PENDING', 'PENDING_ACTIVATION'].includes(order.status) ? Hourglass
      : order.status === 'CANCELLED' ? XCircle : CircleCheck
  const statusLabel = order.status === 'PENDING_ACTIVATION' ? 'Awaiting Acceptance' : state?.label ?? order.status
  const previewNames = order.items.slice(0, 2).map(item => `${item.name}${item.portion ? ` (${item.portion})` : ''}`).join(' · ')
  const overflowItemCount = order.items.length - 2

  return (
    <div
      data-order-row={order.id}
      className={cn(
        'min-w-0 overflow-hidden rounded-[14px] border bg-card transition-colors duration-[250ms] ease-in-out motion-reduce:transition-none',
        order.status === 'CANCELLED' ? 'border-red-300/75 dark:border-red-500/35' : expanded
          ? 'border-orange-400/40 dark:border-primary/35 shadow-xs'
          : 'border-stone-300/75 dark:border-white/14 hover:border-orange-300/75 dark:hover:border-white/20',
      )}
    >
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={expanded}
        aria-controls={id}
        aria-label={`Order #${order.orderNumber}, ${statusLabel}`}
        className={cn(
          'group block min-h-11 w-full border-b px-2 py-1 @[20rem]/session:px-2.5 text-left cursor-pointer transition-colors duration-[250ms] ease-in-out motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/60',
          order.status === 'CANCELLED' ? 'border-red-500/15 bg-red-500/6' : expanded
            ? 'border-orange-500/15 bg-orange-500/[0.06] dark:border-white/10 dark:bg-orange-500/[0.08]'
            : 'border-transparent bg-transparent hover:bg-orange-500/[0.03] dark:hover:bg-white/[0.02]',
        )}
      >
        <span className="flex flex-wrap items-center justify-between gap-x-1.5 gap-y-1">
          <span className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5">
            <span
              aria-hidden
              className="h-4 w-[3px] rounded-full bg-orange-500 shrink-0"
            />
            <span className="shrink-0 text-[14px] sm:text-[15px] font-bold tabular-nums text-foreground tracking-tight">#{order.orderNumber}</span>
            <span aria-hidden className="shrink-0 text-neutral-300 dark:text-neutral-600 text-xs select-none">·</span>
            <time
              dateTime={order.createdAt}
              title={orderWhen(order.createdAt, { timeZone, now })}
              className="flex min-w-0 items-center gap-1 text-[11px] leading-tight text-muted-foreground font-medium"
            >
              <Clock aria-hidden className="size-3 text-muted-foreground/70 shrink-0" />
              <span className="[overflow-wrap:anywhere]">{formatOrderRelativeTime(order.createdAt, timeZone, now)}</span>
            </time>
          </span>

          <span
            className={cn(
              'ml-auto flex min-h-6 max-w-full items-center gap-1 rounded-full border px-1.5 py-0.5 text-[11px] font-semibold leading-tight',
              order.status === 'PREPARING'
                ? 'bg-blue-500/12 text-blue-700 border-blue-500/25 dark:bg-blue-500/15 dark:text-blue-300 dark:border-blue-500/30'
                : ['PENDING', 'PENDING_ACTIVATION'].includes(order.status)
                  ? 'bg-amber-500/12 text-amber-800 border-amber-500/25 dark:bg-amber-500/15 dark:text-amber-300 dark:border-amber-500/30'
                  : ['READY', 'SERVED', 'COMPLETED'].includes(order.status)
                    ? 'bg-emerald-500/12 text-emerald-800 border-emerald-500/25 dark:bg-emerald-500/15 dark:text-emerald-300 dark:border-emerald-500/30'
                    : order.status === 'CANCELLED' ? 'bg-red-500/12 text-red-800 border-red-500/25 dark:text-red-300' : 'bg-secondary text-muted-foreground border-border/50',
            )}
          >
            <StatusIcon aria-hidden className="size-3 shrink-0" />
            <span className="min-w-0 [overflow-wrap:anywhere]">{statusLabel}</span>
            <ChevronRight
              aria-hidden
              className={cn(
                'size-3.5 shrink-0 stroke-[2.2] transition-transform duration-[250ms] ease-in-out motion-reduce:transition-none',
                expanded ? 'rotate-90' : 'rotate-0',
              )}
            />
          </span>
        </span>

        <span
          inert={expanded}
          aria-hidden={expanded}
          className={cn(
            'grid transition-[grid-template-rows,opacity] duration-[250ms] ease-in-out motion-reduce:transition-none',
            expanded ? 'grid-rows-[0fr] opacity-0' : 'grid-rows-[1fr] opacity-100',
          )}
        >
          <span className="min-h-0 overflow-hidden">
            {order.items.length > 0 && (
              <span className="flex min-w-0 items-center gap-1.5 pt-1.5">
                {/* 1st thumbnail: always visible */}
                <DishThumb src={dishImages[order.items[0]?.menuItemId]} />

                {/* 2nd thumbnail: visible if >= 2 items */}
                {order.items.length >= 2 && (
                  <DishThumb src={dishImages[order.items[1]?.menuItemId]} />
                )}

                {overflowItemCount > 0 && (
                  <span className="grid h-8 min-w-8 shrink-0 place-items-center rounded-lg border border-orange-900/10 bg-orange-100/65 px-1 text-[11px] font-bold tabular-nums text-orange-800 dark:border-white/10 dark:bg-orange-400/15 dark:text-orange-300">
                    +{overflowItemCount}
                  </span>
                )}

                <span className="min-w-0 flex-1 pl-0.5">
                  <span className={cn('line-clamp-2 text-xs leading-tight font-medium text-foreground/85 [overflow-wrap:anywhere]', order.status === 'CANCELLED' && 'line-through')}>
                    {previewNames}
                  </span>
                </span>
              </span>
            )}
          </span>
        </span>
      </button>

      <div
        id={id}
        inert={!expanded}
        aria-hidden={!expanded}
        className={cn(
          'grid transition-[grid-template-rows,opacity] duration-[250ms] ease-in-out motion-reduce:transition-none',
          expanded ? 'grid-rows-[1fr] opacity-100' : 'grid-rows-[0fr] opacity-0',
        )}
      >
        <div className="min-h-0 overflow-hidden">
          <div className="px-2.5 pb-1.5 @[20rem]/session:px-3">
            {order.items.length > 0 ? (
              <>
                <ul>
                  {order.items.map((item, index) => (
                    <li
                      key={item.id}
                      aria-hidden={index > 1 && !showAllItems ? true : undefined}
                      className={cn(
                        // Keep overflow rows in the height transition when Show more resets.
                        index > 1 && 'grid transition-[grid-template-rows,opacity] duration-[250ms] ease-in-out motion-reduce:transition-none',
                        index > 1 && (showAllItems ? 'grid-rows-[1fr] opacity-100' : 'grid-rows-[0fr] opacity-0'),
                      )}
                    >
                      <div className={index > 1 ? 'min-h-0 overflow-hidden' : undefined}>
                        <div className={cn(
                          'grid min-w-0 grid-cols-[auto_minmax(0,1fr)_auto_auto] items-center gap-1.5 py-1',
                          index > 0 && 'border-t border-border/50',
                        )}>
                          <DishThumb src={dishImages[item.menuItemId]} />
                          <div className="min-w-0 [overflow-wrap:anywhere]">
                            <p className={cn('font-bold text-xs sm:text-[13.5px] text-foreground leading-tight', (item.status === 'CANCELLED' || order.status === 'CANCELLED') && 'line-through opacity-65')}>
                              {item.name}
                            </p>
                            {(item.portion || item.notes || item.kotNumber) ? (
                              <p className="mt-0.5 text-[11px] leading-tight text-muted-foreground">
                                {[
                                  item.kotNumber ? `KOT ${item.kotNumber}` : null,
                                  item.portion,
                                  item.notes,
                                ]
                                  .filter(Boolean)
                                  .join(' · ')}
                              </p>
                            ) : null}
                          </div>
                          <span className="font-semibold tabular-nums text-muted-foreground text-xs sm:text-[13px]">
                            ×{item.quantity}
                          </span>
                          <span className={cn('whitespace-nowrap text-right text-xs font-bold tabular-nums text-foreground', (item.status === 'CANCELLED' || order.status === 'CANCELLED') && 'line-through opacity-65')}>
                            {compactMoney(currencySymbol, item.price * item.quantity)}
                          </span>
                        </div>
                      </div>
                    </li>
                  ))}
                </ul>
                {order.items.length > 2 && (
                  <div className="flex items-center justify-center border-t border-border/40">
                    <button
                      type="button"
                      onClick={() => setShowAllItems((prev) => !prev)}
                      className="inline-flex min-h-11 max-w-full items-center gap-1 rounded-lg px-2 text-xs font-semibold text-orange-700 hover:bg-orange-500/[0.07] dark:text-orange-300 dark:hover:bg-orange-400/10 transition-colors cursor-pointer"
                    >
                      <span>
                        {showAllItems
                          ? 'Show fewer items'
                          : `+${overflowItemCount} more item${overflowItemCount === 1 ? '' : 's'}`}
                      </span>
                      <ChevronRight
                        aria-hidden
                        className={cn(
                          'size-3.5 stroke-[2.2] transition-transform duration-[250ms] ease-in-out motion-reduce:transition-none',
                          showAllItems ? '-rotate-90' : 'rotate-90',
                        )}
                      />
                    </button>
                  </div>
                )}
              </>
            ) : (
              <p className="px-2 py-3 text-xs text-muted-foreground text-center">No items</p>
            )}
            {order.notes && (
              <p className="px-2 py-1.5 text-xs text-muted-foreground italic border-t border-border/40">
                Note: {order.notes}
              </p>
            )}
            <div className="flex min-h-11 flex-wrap items-center justify-end border-t border-border/50 [@media(pointer:fine)]:min-h-8" data-order-action-slot>
              {onReject && <Button type="button" variant="ghost" size="sm" className="min-h-11 px-2 text-xs [@media(pointer:fine)]:min-h-8" disabled={workBusy} onClick={onReject}>Reject</Button>}
              {onWork && <Button type="button" variant="ghost" size="sm" className="min-h-11 max-w-full px-1 py-0 hover:bg-transparent [@media(pointer:fine)]:min-h-8" disabled={workBusy} onClick={onWork}>
                <span className="rounded-md border border-primary/25 bg-primary/8 px-2 py-0.5 text-xs font-semibold text-orange-800 dark:text-orange-200">
                  {order.status === 'PENDING_ACTIVATION' ? 'Accept' : t(actionForStatus(order.status)?.label ?? 'orders.title')}
                </span>
              </Button>}
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}

function PaymentPill({
  status,
  method,
}: {
  status: string
  method: string | null
}) {
  const paid = status === 'PAID'
  return (
    <span
      className={cn(
        'inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium',
        paid ? 'bg-primary/15 text-primary' : 'bg-secondary text-muted-foreground'
      )}
    >
      {paid ? (
        <CheckCircle2 className="h-3 w-3" />
      ) : (
        <Clock className="h-3 w-3" />
      )}
      {paid ? method || 'Paid' : 'Unpaid'}
    </span>
  )
}

function StatChip({
  icon: Icon,
  label,
  value,
  accent,
}: {
  icon: any
  label: string
  value: string
  accent?: boolean
}) {
  return (
    <div
      className={cn(
        'inline-flex items-center gap-2 rounded-xl border px-3 py-1.5',
        accent
          ? 'border-primary/30 bg-primary/10'
          : 'border-border bg-secondary/40'
      )}
    >
      <Icon className={cn('h-4 w-4', accent ? 'text-primary' : 'text-muted-foreground')} />
      <div className="leading-none">
        <p className="text-[10px] uppercase tracking-wide text-muted-foreground">{label}</p>
        <p className={cn('text-sm font-semibold', accent && 'text-primary')}>{value}</p>
      </div>
    </div>
  )
}

function EmptyState({
  icon: Icon,
  title,
  description,
}: {
  icon: any
  title: string
  description: string
}) {
  return (
    <div className="flex flex-col items-center justify-center py-20 text-center">
      <div className="w-16 h-16 rounded-full bg-secondary flex items-center justify-center mb-3">
        <Icon className="h-7 w-7 text-muted-foreground" />
      </div>
      <p className="text-sm font-medium">{title}</p>
      <p className="text-xs text-muted-foreground mt-1 max-w-xs">{description}</p>
    </div>
  )
}

// `label` is a dictionary key, not prose, so the caller resolves it in the
// language the restaurant has chosen.
function actionForStatus(status: string): {
  label: string
  nextStatus?: string
  icon?: any
  variant?: 'default' | 'secondary'
} | null {
  switch (status) {
    // A held order has no forward transition. Accepting it is a decision, and
    // it happens through its own Accept/Reject pair — after which "Start
    // Preparing" appears, as a separate, deliberate press.
    case 'PENDING_ACTIVATION':
      return null
    case 'PENDING':
      return { label: 'orders.start', nextStatus: 'PREPARING', icon: ChefHat }
    case 'PREPARING':
      return { label: 'orders.ready', nextStatus: 'READY', icon: CheckCircle2 }
    case 'READY':
      return { label: 'orders.served', nextStatus: 'SERVED', icon: Utensils }
    case 'SERVED':
      return { label: 'orders.complete', nextStatus: 'COMPLETED', icon: CreditCard }
    case 'COMPLETED':
    case 'CANCELLED':
    default:
      return null
  }
}

/**
 * What a role is waiting for, when the next step is not theirs to take.
 *
 * A waiter with a Pending order is waiting on the kitchen; the kitchen with a
 * Served order is waiting on the floor. Naming the wait is more use than a
 * greyed-out button for an action the server would refuse anyway.
 */
function waitingOn(nextStatus?: string | null): string {
  switch (nextStatus) {
    case 'PREPARING':
      return 'Waiting on the kitchen'
    case 'READY':
      return 'In the kitchen'
    case 'SERVED':
      return 'Ready — waiting to be served'
    case 'COMPLETED':
      return 'Waiting on billing'
    default:
      return 'In progress'
  }
}

function capitalize(s: string) {
  return s.charAt(0).toUpperCase() + s.slice(1)
}
