'use client'

import { useState, useEffect, useRef, Fragment, type ReactNode } from 'react'
import { cn } from '@/lib/utils'
import { formatCurrency } from '@/lib/constants'
import { edgeFetch } from '@/lib/edge'
import { Button } from '@/components/ui/button'
import {
  Dialog, DialogContent, DialogDescription, DialogTitle,
} from '@/components/ui/dialog'
import { Separator } from '@/components/ui/separator'
import { Download, Printer, X, Loader2, Store, Phone, Mail } from 'lucide-react'
import { toast } from 'sonner'

interface BillData {
  refund?: { status: string; refundNumber: string; amount: number } | null
  restaurant: {
    name: string
    tagline: string | null
    logo: string | null
    address: string | null
    phone: string | null
    email: string | null
    currency: string
    currencySymbol: string
    gstin: string | null
    fssai: string | null
  }
  billNumber: string
  orderNumber: number
  invoiceDate: string
  completedAt: string | null
  table: { name: string; seats: number; area: string } | null
  orderType: string
  customerName: string | null
  customerPhone: string | null
  servedBy: string | null
  items: {
    name: string
    portion?: string | null
    quantity: number
    unitPrice: number
    total: number
    notes: string | null
    orderNumber?: number
  }[]
  orders?: {
    id: string
    orderNumber: number
    total: number
    subtotal?: number
    itemsTotal?: number
    items: {
      name: string
      portion?: string | null
      quantity: number
      unitPrice: number
      total: number
      notes: string | null
    }[]
  }[]
  subtotal: number
  discount: number
  promoCode: string | null
  taxableAmount: number
  taxBreakup: { rate: number | null; cgstRate: number | null; sgstRate: number | null; cgstAmount: number; sgstAmount: number; totalTax: number; rates?: {rate: number | null; taxable: number; tax: number}[] }
  serviceCharge: number
  serviceRate?: number
  roundOff?: number
  grandTotal: number
  /** Consolidated table bill only — what has been taken, and what is left. */
  paidTotal?: number
  /** Cash given back on this bill, as its own line. */
  refundedTotal?: number
  outstanding?: number
  invoiceNumber?: string | null
  orderNumbers?: number[]
  paymentMethod: string | null
  paymentDate?: string | null
  paymentStatus: string
  orderStatus: string
  payments?: any[]
  terms: string[]
}

/** Escape a value for the print document — these are real HTML documents, and a
 *  dish name or a customer name is user input. */
function esc(value: unknown): string {
  if (value === null || value === undefined) return ''
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/**
 * The bill as a standalone document for printing and "Save as PDF".
 *
 * The dialog is styled with Tailwind, but a stylesheet does not travel into a
 * `window.open` document — only the markup does. The previous version copied the
 * dialog's DOM into a fresh window whose CSS used class names the markup never
 * carried (`.header`, `.meta-row`, `.totals`), so `flex justify-between` had no
 * rule behind it and every label printed straight into its value: "Bill
 * NoBILL-000085", "TableTable 2", "Subtotal₹515.00". This builds the page from
 * the bill data with its own CSS instead, so alignment is structural.
 */
function taxRows(tax: BillData['taxBreakup']): [string, number][] {
  if (!tax || tax.totalTax <= 0) return []
  const group = (type: string, rate: number | null) => rate == null ? type : `${type} (${rate}%)`
  return [
    ...((tax.rates?.length ?? 0) > 1 || tax.rates?.[0]?.rate === null
      ? tax.rates!.map(({ rate, tax }): [string, number] => [rate == null ? 'GST (historical rate unavailable)' : `GST at ${rate}%`, tax]) : []),
    [group('CGST', tax.cgstRate), tax.cgstAmount], [group('SGST', tax.sgstRate), tax.sgstAmount],
  ]
}

function buildPrintHtml(bill: BillData, thermal = false): string {
  const money = (n: number) => `${esc(bill.restaurant.currencySymbol)}${n.toFixed(2)}`
  const orderTypeLabel =
    bill.orderType === 'DINE_IN' ? 'Dine In' : bill.orderType === 'TAKEAWAY' ? 'Takeaway' : 'Delivery'

  // Group items by orderNumber
  const orderGroups = new Map<number, typeof bill.items>()
  for (const it of bill.items) {
    const oNum = it.orderNumber ?? bill.orderNumber ?? 1001
    if (!orderGroups.has(oNum)) orderGroups.set(oNum, [])
    orderGroups.get(oNum)!.push(it)
  }
  const isMultiOrder = orderGroups.size > 1

  const orderNoLabel = bill.orderNumbers && bill.orderNumbers.length > 1
    ? bill.orderNumbers.map((n) => `#${n}`).join(', ')
    : `#${bill.orderNumber}`

  const meta: [string, string][] = [
    ['Bill No', bill.invoiceNumber ?? bill.billNumber],
    [isMultiOrder ? 'Order Nos' : 'Order No', orderNoLabel],
    ['Date', new Date(bill.invoiceDate).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' })],
  ]
  if (bill.paymentDate) meta.push(['Payment date', new Date(bill.paymentDate).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' })])
  if (bill.table && bill.table.name?.trim()) {
    const tableLabel = bill.table.area?.trim()
      ? `${bill.table.name.trim()} · ${bill.table.area.trim()}`
      : bill.table.name.trim()
    meta.push(['Table', tableLabel])
  }
  meta.push(['Type', orderTypeLabel])
  if (bill.customerName) meta.push(['Customer', bill.customerName])
  if (bill.customerPhone) meta.push(['Phone', bill.customerPhone])
  if (bill.servedBy) meta.push(['Served by', bill.servedBy])

  const itemsHtml = Array.from(orderGroups.entries())
    .map(([orderNum, groupItems]) => {
      const groupSubtotal = bill.orders?.find(o => o.orderNumber === orderNum)?.subtotal ?? groupItems.reduce((acc, it) => acc + (it.total || 0), 0)
      const headerRow = isMultiOrder
        ? `<tr class="order-head">
            <td colspan="4" style="padding:10px 0 3px;font-weight:700;font-size:11px;color:#111827;border-bottom:1px solid #111827;text-transform:uppercase;letter-spacing:0.04em;">
              ORDER #${orderNum}
            </td>
          </tr>`
        : ''
      const rows = groupItems
        .map(
          (it) => `
            <tr>
              <td class="item">${esc(it.name)}${it.portion ? ` <span style="font-size:10px;color:#6b7280;font-weight:600">(${esc(it.portion)})</span>` : ''}${it.notes ? `<div class="note">↳ ${esc(it.notes)}</div>` : ''}</td>
              <td class="qty">${it.quantity}</td>
              <td class="num">${money(it.unitPrice)}</td>
              <td class="num strong">${money(it.total)}</td>
            </tr>`,
        )
        .join('')
      const subtotalRow = isMultiOrder
        ? `<tr class="order-subtotal">
            <td colspan="3" style="text-align:right;font-size:10px;color:#6b7280;padding:3px 0 7px;font-weight:600;">
              Order #${orderNum} Subtotal:
            </td>
            <td class="num" style="font-size:10.5px;font-weight:700;padding:3px 0 7px;">
              ${money(groupSubtotal)}
            </td>
          </tr>`
        : ''
      return headerRow + rows + subtotalRow
    })
    .join('')

  const totalRows: string[] = [
    `<div class="row"><span>Subtotal</span><span class="num val">${money(bill.subtotal)}</span></div>`,
  ]
  if (bill.discount > 0) {
    totalRows.push(
      `<div class="row accent"><span>Discount${bill.promoCode ? ` (${esc(bill.promoCode)})` : ''}</span><span class="num val">−${money(bill.discount)}</span></div>`,
    )
  }
  totalRows.push(
    `<div class="row"><span>Taxable amount</span><span class="num val">${money(bill.taxableAmount)}</span></div>`,
  )
  if (bill.taxBreakup.totalTax > 0) {
    totalRows.push(...taxRows(bill.taxBreakup).map(([label, amount]) => `<div class="row muted"><span>${esc(label)}</span><span class="num val">${money(amount)}</span></div>`))
  }
  if (bill.serviceCharge > 0) {
    const sRate = bill.serviceRate ? ` (${bill.serviceRate}%)` : ''
    totalRows.push(
      `<div class="row"><span>Service Charge${sRate}</span><span class="num val">${money(bill.serviceCharge)}</span></div>`,
    )
  }
  if (bill.roundOff && bill.roundOff !== 0) {
    totalRows.push(
      `<div class="row muted"><span>Round Off</span><span class="num val">${bill.roundOff > 0 ? '+' : ''}${money(bill.roundOff)}</span></div>`,
    )
  }

  const contact = [bill.restaurant.phone, bill.restaurant.email].filter(Boolean).map(esc).join(' &nbsp;·&nbsp; ')
  const ids = [
    bill.restaurant.gstin ? `<span>GSTIN ${esc(bill.restaurant.gstin)}</span>` : '',
    bill.restaurant.fssai ? `<span>FSSAI ${esc(bill.restaurant.fssai)}</span>` : '',
  ].join('')
  const paid = bill.paymentStatus === 'PAID'

  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
<title>Bill ${esc(bill.billNumber)}</title>
<style>
  * { box-sizing: border-box; }
  body {
    margin: 0;
    background: #f3f4f6;
    color: #111827;
    font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;
    -webkit-print-color-adjust: exact;
    print-color-adjust: exact;
  }
  .sheet { max-width: 720px; margin: 24px auto; background: #fff; padding: 36px 40px; box-shadow: 0 1px 4px rgba(0,0,0,.12); }
  .head { text-align: center; }
  .logo { display: block; width: 52px; height: 52px; border-radius: 14px; object-fit: cover; margin: 0 auto 10px; }
  .monogram { width: 52px; height: 52px; border-radius: 14px; background: #f97316; color: #fff; font-size: 22px; font-weight: 700; display: flex; align-items: center; justify-content: center; margin: 0 auto 10px; }
  .brand { margin: 0; font-size: 20px; font-weight: 700; letter-spacing: -0.01em; }
  .tagline, .addr, .contact { margin: 4px 0 0; font-size: 12px; color: #6b7280; }
  .ids { margin-top: 10px; font-size: 10px; color: #6b7280; letter-spacing: .02em; }
  .ids span { display: inline-block; border: 1px solid #e5e7eb; border-radius: 6px; padding: 3px 8px; margin: 0 3px; background: #fafafa; }
  .rule { border: 0; border-top: 1px dashed #d1d5db; margin: 18px 0; }
  .meta { font-size: 12px; }
  .row { display: flex; justify-content: space-between; gap: 16px; padding: 3px 0; }
  .row > span:first-child { color: #6b7280; }
  .num { font-variant-numeric: tabular-nums; }
  .meta .val { font-weight: 600; text-align: right; }
  table { width: 100%; border-collapse: collapse; table-layout: fixed; }
  th { padding: 0 0 8px; border-bottom: 1px solid #e5e7eb; font-size: 10px; font-weight: 600; text-transform: uppercase; letter-spacing: .06em; color: #9ca3af; text-align: left; }
  td { padding: 9px 0; border-bottom: 1px dotted #e5e7eb; font-size: 12px; vertical-align: top; }
  th.num, td.num { text-align: right; }
  th.qty, td.qty { text-align: center; }
  td.item { padding-right: 12px; word-break: break-word; }
  td.strong { font-weight: 600; }
  .note { margin-top: 2px; font-size: 10px; font-style: italic; color: #9ca3af; }
  .totals { width: 100%; max-width: 320px; margin: 14px 0 0 auto; font-size: 12px; }
  .totals .val { text-align: right; font-weight: 500; }
  .totals .muted > span { color: #9ca3af; }
  .totals .accent > span { color: #ea580c; }
  .grand { margin-top: 8px; padding-top: 9px; border-top: 1px solid #111827; font-size: 15px; font-weight: 700; }
  .grand > span:first-child { color: #111827; }
  .pay { display: flex; align-items: center; justify-content: space-between; margin-top: 16px; font-size: 12px; }
  .pay .label { color: #6b7280; }
  .pay .status { font-weight: 700; letter-spacing: .04em; text-transform: uppercase; }
  .pay .paid { color: #15803d; }
  .pay .unpaid { color: #b91c1c; }
  .foot { margin-top: 18px; text-align: center; font-size: 10px; line-height: 1.6; color: #9ca3af; }
  /* 80mm & 58mm POS thermal receipt & standard A4 paper formatting */
  @page { size: auto; margin: 4mm 6mm; }
  @media print {
    body { background: #fff; width: 100%; margin: 0; }
    .sheet { max-width: 100%; width: 100%; margin: 0; padding: 6px 8px; box-shadow: none; }
  }
  ${thermal ? `.sheet { color:#000; width:100%; max-width:78mm; background:#fff; padding:6px; } .sheet * { color:#000 !important; background:transparent !important; } .sheet .logo { filter:grayscale(1); } .sheet col { width:auto !important; } th, td { font-size:10px; } .sheet .num { white-space:nowrap; } @page { margin:2mm; }` : ''}
</style></head><body>
  <div class="sheet">
    <div class="head">
      ${bill.restaurant.logo
        ? `<img class="logo" src="${esc(bill.restaurant.logo)}" alt="">`
        : `<div class="monogram">${esc((bill.restaurant.name || 'R').trim().charAt(0).toUpperCase())}</div>`}
      <h1 class="brand">${esc(bill.restaurant.name)}</h1>
      ${bill.restaurant.tagline ? `<p class="tagline">${esc(bill.restaurant.tagline)}</p>` : ''}
      ${bill.restaurant.address ? `<p class="addr">${esc(bill.restaurant.address)}</p>` : ''}
      ${contact ? `<p class="contact">${contact}</p>` : ''}
      ${ids ? `<div class="ids">${ids}</div>` : ''}
    </div>

    <hr class="rule">

    <div class="meta">
      ${meta.map(([k, v]) => `<div class="row"><span>${esc(k)}</span><span class="val">${esc(v)}</span></div>`).join('')}
    </div>

    <hr class="rule">

    <table>
      <colgroup><col><col style="width:52px"><col style="width:88px"><col style="width:96px"></colgroup>
      <thead>
        <tr><th>Item</th><th class="qty">Qty</th><th class="num">Price</th><th class="num">Total</th></tr>
      </thead>
      <tbody>${itemsHtml}</tbody>
    </table>

    <div class="totals">
      ${totalRows.join('')}
      <div class="row grand"><span>Grand Total</span><span class="num">${money(bill.grandTotal)}</span></div>
    </div>

    <div class="pay">
      <span class="label">Payment</span>
      <span class="status ${paid ? 'paid' : 'unpaid'}">${esc(bill.paymentStatus)}${bill.paymentMethod ? ` · ${esc(bill.paymentMethod)}` : ''}</span>
    </div>

    <hr class="rule">
    <div class="foot">${bill.refund?.status === 'CONFIRMED' ? `<p>Refunded separately · ${esc(bill.refund.refundNumber)}</p>` : ''}${bill.terms.map((t) => `<p>${esc(t)}</p>`).join('')}${thermal ? '<p>Powered by <strong>Restrofi</strong><br>restrofi.in</p>' : ''}</div>
  </div>
</body></html>`
}

function parseBillPayload(doc: any, tableHint?: { name: string; seats?: number; area?: string } | null): BillData | null {
  if (!doc) return null

  const resolvedTable = (doc.table && doc.table.name?.trim())
    ? {
        name: doc.table.name.trim(),
        seats: Number(doc.table.seats ?? 0),
        area: doc.table.area?.trim() ?? '',
      }
    : (tableHint && tableHint.name?.trim())
      ? {
          name: tableHint.name.trim(),
          seats: Number(tableHint.seats ?? 0),
          area: tableHint.area?.trim() ?? '',
        }
      : null

  if (doc.restaurant) {
    return {
      ...doc,
      table: resolvedTable,
    }
  }
  const tenant = doc.tenant || {}
  const orders = Array.isArray(doc.orders) && doc.orders.length > 0
    ? doc.orders
    : (doc.order ? [doc.order] : [])
  const chk = doc.check || null
  const primary = orders[0] || null
  if (!tenant.name && !primary && !chk) return null

  const live = orders.filter((o: any) => o.status !== 'CANCELLED')
  const activeOrders = live.length > 0 ? live : orders

  const items = activeOrders.flatMap((o: any) =>
    (o.items || []).map((it: any) => ({
      name: it.name,
      portion: it.portion ?? null,
      quantity: Number(it.quantity || 1),
      unitPrice: Number(it.unitPrice ?? it.price ?? 0),
      total: +(Number(it.unitPrice ?? it.price ?? 0) * Number(it.quantity || 1)).toFixed(2),
      notes: it.notes ?? null,
      orderNumber: it.orderNumber ?? o.orderNumber ?? o.order_number,
    }))
  )

  const subtotal = chk?.subtotal ?? doc.totals?.subtotal ?? +activeOrders.reduce((s: number, o: any) => s + Number(o.itemsTotal || 0), 0).toFixed(2)
  const discount = chk?.discount ?? doc.totals?.discount ?? +activeOrders.reduce((s: number, o: any) => s + Number(o.discount || 0), 0).toFixed(2)
  const tax = chk?.tax ?? doc.totals?.tax ?? +activeOrders.reduce((s: number, o: any) => s + Number(o.tax || 0), 0).toFixed(2)
  const serviceCharge = chk?.serviceCharge ?? doc.totals?.serviceCharge ?? +activeOrders.reduce((s: number, o: any) => s + Number(o.serviceCharge || 0), 0).toFixed(2)
  const grandTotal = chk?.total ?? doc.totals?.total ?? +activeOrders.reduce((s: number, o: any) => s + Number(o.total || 0), 0).toFixed(2)
  const paid = chk?.paid ?? doc.totals?.paid ?? (primary?.paymentStatus === 'PAID' ? grandTotal : 0)

  const taxRate = doc.taxBreakup?.rate == null ? null : Number(doc.taxBreakup.rate)
  const gstTotalPaise = Math.round(tax * 100)
  const cgstPaise = Math.ceil(gstTotalPaise / 2)
  const sgstPaise = gstTotalPaise - cgstPaise
  const cgstRate = doc.taxBreakup?.cgstRate == null ? null : Number(doc.taxBreakup.cgstRate)
  const sgstRate = doc.taxBreakup?.sgstRate == null ? null : Number(doc.taxBreakup.sgstRate)
  const cgstAmount = Number(doc.taxBreakup?.cgstAmount ?? +(cgstPaise / 100).toFixed(2))
  const sgstAmount = Number(doc.taxBreakup?.sgstAmount ?? +(sgstPaise / 100).toFixed(2))
  const serviceRate = Number(doc.serviceRate ?? doc.totals?.serviceRate ?? tenant.serviceCharge ?? 0)
  const roundOff = Number(doc.roundOff ?? doc.totals?.roundOff ?? 0)

  const billNumber = chk?.invoiceNumber ?? doc.invoiceNumber ?? `BILL-${String(primary?.orderNumber || '000001').padStart(6, '0')}`

  return {
    restaurant: {
      name: tenant.name || doc.restaurantName || 'Restaurant',
      tagline: tenant.tagline || null,
      logo: tenant.logo || null,
      address: tenant.address || doc.address || null,
      phone: tenant.phone || doc.phone || null,
      email: tenant.email || doc.email || null,
      currency: tenant.currency || 'INR',
      currencySymbol: tenant.currencySymbol || '₹',
      gstin: tenant.gstin || doc.gstin || null,
      fssai: tenant.fssai || doc.fssai || null,
    },
    billNumber,
    orderNumber: primary?.orderNumber ?? 1001,
    orderNumbers: activeOrders.map((o: any) => o.orderNumber),
    invoiceDate: chk?.invoiceDate ?? primary?.createdAt ?? new Date().toISOString(),
    completedAt: chk?.closedAt ?? primary?.completedAt ?? null,
    table: resolvedTable ?? (primary?.table && primary.table.name?.trim() ? { name: primary.table.name.trim(), seats: Number(primary.table.seats ?? 0), area: primary.table.area?.trim() ?? '' } : null),
    orderType: primary?.orderType || 'DINE_IN',
    customerName: primary?.customerName || null,
    customerPhone: primary?.customerPhone || null,
    servedBy: doc.servedBy || primary?.servedBy || primary?.serverName || primary?.staffName || null,
    items,
    subtotal,
    discount,
    promoCode: primary?.promoCode || null,
    taxableAmount: +(subtotal - discount).toFixed(2),
    taxBreakup: {
      rate: taxRate,
      cgstRate,
      sgstRate,
      cgstAmount,
      sgstAmount,
      totalTax: tax,
      rates: doc.taxBreakup?.rates,
    },
    serviceCharge,
    serviceRate,
    roundOff,
    grandTotal,
    paidTotal: paid,
    refundedTotal: 0,
    outstanding: +Math.max(0, grandTotal - paid).toFixed(2),
    payments: chk?.payments ?? (primary?.paymentStatus === 'PAID' ? [{
      amount: grandTotal,
      method: primary?.paymentMethod || 'CASH',
      status: 'SUCCEEDED',
      createdAt: primary?.updatedAt || new Date().toISOString(),
    }] : []),
    paymentMethod: primary?.paymentMethod || chk?.payments?.[0]?.method || 'CASH',
    paymentStatus: grandTotal - paid <= 0.005 ? 'PAID' : 'UNPAID',
    orderStatus: primary?.status || 'COMPLETED',
    terms: [
      'Thank you for dining with us at The Salad Bistro!',
      'All prices are inclusive of applicable taxes.',
      'For feedback, write to us or speak with the manager.',
    ],
  }
}

export function BillDialog({
  orderId,
  open,
  onOpenChange,
  sessionToken,
  refreshKey,
  checkId,
  tableHint,
  autoPrint,
  variant,
  sessionTitle,
  ordersViewSessionId,
  staffActions,
}: {
  orderId: string | null
  open: boolean
  onOpenChange: (v: boolean) => void
  /**
   * Diner path only. Owners and staff authenticate with their session cookie /
   * bearer token; a diner has neither, so they pass their table-session token
   * and the API pins the lookup to that session.
   */
  sessionToken?: string | null
  /**
   * Bump to reload while the dialog is open. The diner's bill is a live
   * document: when the cashier records the payment, the UNPAID pill on the
   * phone has to turn PAID without the diner closing and reopening anything.
   */
  refreshKey?: number | string
  /**
   * Open a named sitting's bill instead of a single order's.
   *
   * A table can host two sittings in a day, and the table-keyed lookup answers
   * with the newest one — the wrong bill when the board is showing the earlier
   * sitting. The Orders board knows which check its card belongs to, so it says
   * so. Staff only.
   */
  checkId?: string | null
  /** The sitting's table, for documents that only carry the check. */
  tableHint?: { name: string; seats: number; area: string } | null
  /** Open the print dialog as soon as the document is loaded. */
  autoPrint?: boolean
  variant?: 'bill' | 'receipt' | 'refund'
  sessionTitle?: string
  /** The staff-only, read-only Orders preview must match both IDs. */
  ordersViewSessionId?: string
  staffActions?: ReactNode
}) {
  const [loadedBill, setBill] = useState<BillData | null>(null)
  const [loadedRevision, setLoadedRevision] = useState<typeof refreshKey>()
  const bill = !ordersViewSessionId || refreshKey === loadedRevision ? loadedBill : null
  const [loading, setLoading] = useState(false)
  const [retry, setRetry] = useState(0)
  const [refundDocument, setRefundDocument] = useState<{
    refundNumber: string; invoiceNumber: string; returnedAt: string; method: string; amount: number; tax: number;
    restaurant: BillData['restaurant'] | null; taxBreakup?: BillData['taxBreakup']
  } | null>(null)

  const loadBill = async (id: string, signal: AbortSignal) => {
    setLoading(true)
    const headers = sessionToken ? { 'x-session-token': sessionToken } : undefined
    try {
      // A named sitting: one request, and the table it belongs to comes back
      // empty by design, so the caller's hint fills it in for the printed
      // document.
      if (checkId) {
        const scope = ordersViewSessionId ? `&view=orders&sessionId=${encodeURIComponent(ordersViewSessionId)}` : ''
        const res = await edgeFetch(
          `/api/bill/check?checkId=${encodeURIComponent(checkId)}&format=${variant === 'refund' ? 'refund-document' : 'document'}${scope}`,
          { headers, signal, cache: 'no-store' },
        )
        if (signal.aborted) return
        if (!res.ok) {
          const body = await res.json().catch(() => null)
          if (!signal.aborted) toast.error(body?.error ?? 'Failed to load bill')
          if (ordersViewSessionId && !signal.aborted) setBill(null)
          return
        }
        const doc = await res.json()
        if (signal.aborted) return
        if (ordersViewSessionId && (doc?.sessionId !== ordersViewSessionId || doc?.checkId !== checkId || !doc?.restaurant)) {
          setBill(null)
          toast.error('Could not verify the selected session’s bill.')
          return
        }
        if (variant === 'refund') {
          if (doc.type === 'restaurant_refund_receipt' && doc.status === 'CONFIRMED') setRefundDocument(doc)
          else toast.error('No confirmed refund receipt is available')
          return
        }
        const parsed = parseBillPayload(doc, tableHint)
        if (parsed) {
          setBill(parsed)
          setLoadedRevision(refreshKey)
        }
        return
      }
      // A diner must see the whole check or an error, never a partial bill.
      if (sessionToken) {
        setBill(null)
        const checkRes = await edgeFetch('/api/bill/check?format=document', { headers, signal, cache: 'no-store' })
        if (checkRes.ok) {
          const doc = await checkRes.json()
          if (signal.aborted) return
          const parsed = parseBillPayload(doc, tableHint)
          if (parsed) {
            setBill(parsed)
            return
          }
        }
        if (!signal.aborted) toast.error('Could not load the complete bill. Please try again.')
        return
      }
      const res = await edgeFetch(`/api/bill/${id}`, { headers, signal })
      const data = await res.json()
      if (signal.aborted) return
      const parsed = parseBillPayload(data, tableHint)
      if (parsed) {
        setBill(parsed)
      }
    } catch {
      if (!signal.aborted) toast.error('Failed to load bill')
    } finally {
      if (!signal.aborted) setLoading(false)
    }
  }

  useEffect(() => {
    if (!open || (!orderId && !checkId)) return
    const controller = new AbortController()
    void loadBill(orderId ?? '', controller.signal)
    return () => controller.abort()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, orderId, sessionToken, refreshKey, checkId, variant, ordersViewSessionId, retry])

  // Printing means printing: the caller asked for the paper, not for the
  // preview. One shot per open — a second effect pass would print twice.
  const printed = useRef(false)
  useEffect(() => {
    if (!open) { printed.current = false; return }
    if (!autoPrint || !bill || printed.current) return
    printed.current = true
    handlePrint()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, autoPrint, bill])

  // A fresh open starts empty; a refreshKey bump while open does not blank
  // the bill the diner is reading.
  useEffect(() => {
    if (!open) { setBill(null); setRefundDocument(null) }
  }, [open])

  const handlePrint = () => {
    if (!bill) return
    const w = window.open('', '_blank', 'width=900,height=1000')
    if (!w) { toast.error('Please allow popups to print'); return }
    w.document.open()
    w.document.write(buildPrintHtml(bill, variant === 'receipt'))
    w.document.close()
    w.focus()
    // The window is left open rather than closed after printing: closing it can
    // tear down the print dialog before the browser has finished with it.
    setTimeout(() => { w.print() }, 350)
  }

  const handleDownloadPDF = () => {
    handlePrint()
    toast.success('Choose "Save as PDF" in the print dialog')
  }

  const fmtDate = (d: string) => new Date(d).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' })

  if (variant === 'receipt' || variant === 'refund') return <Dialog open={open} onOpenChange={onOpenChange}>
    <DialogContent className="flex max-h-[94dvh] flex-col p-4 sm:max-w-lg">
      <div><DialogTitle>{variant === 'receipt' ? 'Print Receipt' : 'Refund Receipt'}</DialogTitle>
        <DialogDescription>{sessionTitle}</DialogDescription></div>
      {loading && <p role="status" className="text-sm text-muted-foreground">Loading document…</p>}
      {!loading && variant === 'receipt' && bill && <iframe title="Thermal receipt preview" sandbox="" className="h-[62dvh] w-full rounded-xl border bg-white" srcDoc={buildPrintHtml(bill, true)} />}
      {!loading && variant === 'refund' && refundDocument && <dl className="space-y-2 rounded-xl border p-4 text-sm tabular-nums">
        {refundDocument.restaurant?.name && <div><dt>Restaurant</dt><dd className="font-bold">{refundDocument.restaurant.name}</dd></div>}
        <div><dt>Refund Receipt</dt><dd className="font-bold">{refundDocument.refundNumber}</dd></div>
        <div><dt>Original Invoice</dt><dd>{refundDocument.invoiceNumber}</dd></div>
        <div><dt>Returned At</dt><dd>{fmtDate(refundDocument.returnedAt)}</dd></div>
        <div><dt>Payment Method</dt><dd>{refundDocument.method}</dd></div>
        <div><dt>Refunded Amount</dt><dd className="font-bold">{refundDocument.restaurant?.currencySymbol ?? ''}{refundDocument.amount.toFixed(2)}</dd></div>
        <div><dt>Tax Included</dt><dd>{refundDocument.restaurant?.currencySymbol ?? ''}{refundDocument.tax.toFixed(2)}</dd></div>
        {refundDocument.taxBreakup && taxRows(refundDocument.taxBreakup).map(([label, amount]) => <div key={label}><dt>{label}</dt><dd>{refundDocument.restaurant?.currencySymbol ?? ''}{amount.toFixed(2)}</dd></div>)}
      </dl>}
      {!loading && (variant === 'receipt' ? !bill : !refundDocument) && <p className="text-sm text-muted-foreground">This document is not available.</p>}
      <div className="flex justify-end gap-2"><Button variant="outline" onClick={() => onOpenChange(false)}>Close</Button>
        {variant === 'receipt' && <Button onClick={handlePrint} disabled={!bill || loading}><Printer /> Print Now</Button>}</div>
    </DialogContent>
  </Dialog>

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md max-h-[90vh] overflow-y-auto scrollbar-thin bg-white text-[#1a1d29] p-0">
        <DialogTitle className="sr-only">{variant === 'bill' ? 'View Bill' : 'Bill / Invoice'}</DialogTitle>
        <div className="sticky top-0 z-10 flex items-center justify-between bg-white border-b border-gray-200 px-4 py-2.5">
          <div><span className="text-sm font-bold">{variant === 'bill' ? 'View Bill' : 'Bill / Invoice'}</span>{variant === 'bill' && <p className="text-xs text-gray-600">{sessionTitle}</p>}</div>
          <div className="flex flex-wrap items-center justify-end gap-1.5">
            <Button variant="outline" size="sm" onClick={handleDownloadPDF} disabled={!bill || loading} className="h-8 text-xs">
              <Download className="h-3.5 w-3.5 mr-1" /> {variant === 'bill' ? 'Download PDF' : 'PDF'}
            </Button>
            <Button variant="outline" size="sm" onClick={handlePrint} disabled={!bill || loading} className="h-8 text-xs">
              <Printer className="h-3.5 w-3.5 mr-1" /> {variant === 'bill' ? 'Print Receipt' : 'Print'}
            </Button>
            <Button variant="ghost" size="sm" aria-label="Close" onClick={() => onOpenChange(false)} className="h-8 w-8 p-0">
              <X className="h-4 w-4" />
            </Button>
          </div>
        </div>

        {!sessionToken && !autoPrint && !loading && bill && staffActions && (
          <div className="flex flex-wrap justify-end gap-2 border-b border-gray-200 px-4 py-2.5">
            {staffActions}
          </div>
        )}

        {loading && (
          <div className="flex items-center justify-center py-16">
            <Loader2 className="h-6 w-6 animate-spin text-[#f97316]" />
          </div>
        )}

        {!sessionToken && bill && (!bill.restaurant.gstin || !bill.restaurant.fssai) && (
          <div className="print:hidden mx-5 mt-3 text-[10px] leading-relaxed text-amber-700 bg-amber-50 border border-amber-200 rounded-md px-2.5 py-1.5">
            {!bill.restaurant.gstin && !bill.restaurant.fssai
              ? 'GSTIN and FSSAI are not set for this restaurant.'
              : `${!bill.restaurant.gstin ? 'GSTIN' : 'FSSAI'} is not set for this restaurant.`}{' '}
            Add {!bill.restaurant.gstin && !bill.restaurant.fssai ? 'them' : 'it'} under{' '}
            <span className="font-medium">Settings → Restaurant Profile</span> so {!bill.restaurant.gstin && !bill.restaurant.fssai ? 'they appear' : 'it appears'} on bills.
          </div>
        )}

        {sessionToken && !loading && !bill && <div className="p-4 text-sm" role="status">
          <p>Could not load the complete bill.</p>
          <Button variant="outline" size="sm" className="mt-2" onClick={() => setRetry(n => n + 1)}>Try again</Button>
        </div>}
        {bill?.refund?.status === 'CONFIRMED' && <p className="mx-4 text-xs text-amber-800">Refunded separately · {bill.refund.refundNumber}</p>}
        {bill && (
          <div className="px-5 py-4">
            {/* Header */}
            <div className="text-center mb-4">
              {bill.restaurant.logo ? (
                <img src={bill.restaurant.logo} alt="" className="w-14 h-14 rounded-xl object-cover mx-auto mb-2" />
              ) : (
                <div className="w-14 h-14 rounded-xl bg-[#f97316] flex items-center justify-center mx-auto mb-2">
                  <Store className="h-7 w-7 text-white" />
                </div>
              )}
              <h1 className="text-lg font-bold">{bill.restaurant.name}</h1>
              {bill.restaurant.tagline && <p className="text-xs text-gray-500 mt-0.5">{bill.restaurant.tagline}</p>}
              {bill.restaurant.address && <p className="text-[10px] text-gray-500 mt-1">{bill.restaurant.address}</p>}
              <div className="flex items-center justify-center gap-3 mt-1 text-[10px] text-gray-500">
                {bill.restaurant.phone && <span className="flex items-center gap-1"><Phone className="h-2.5 w-2.5" />{bill.restaurant.phone}</span>}
                {bill.restaurant.email && <span className="flex items-center gap-1"><Mail className="h-2.5 w-2.5" />{bill.restaurant.email}</span>}
              </div>
            </div>

            {/* GSTIN / FSSAI */}
            <div className="text-center text-[10px] text-gray-600 mb-3">
              {bill.restaurant.gstin && <span className="inline-block bg-gray-100 px-2 py-0.5 rounded mr-1">GSTIN: {bill.restaurant.gstin}</span>}
              {bill.restaurant.fssai && <span className="inline-block bg-gray-100 px-2 py-0.5 rounded">FSSAI: {bill.restaurant.fssai}</span>}
            </div>

            <div className="border-t border-dashed border-gray-300 my-3" />

            {/* Bill meta */}
            <div className="text-xs space-y-1 mb-3">
              <div className="flex justify-between"><span className="text-gray-500">{ordersViewSessionId ? bill.invoiceNumber ? 'Invoice No' : 'Bill reference' : 'Bill No'}</span><span className="font-medium">{bill.invoiceNumber ?? bill.billNumber}</span></div>
              <div className="flex justify-between">
                <span className="text-gray-500">
                  {bill.orderNumbers && bill.orderNumbers.length > 1 ? 'Order Nos' : 'Order No'}
                </span>
                <span className="font-semibold">
                  {bill.orderNumbers && bill.orderNumbers.length > 1
                    ? bill.orderNumbers.map((n) => `#${n}`).join(', ')
                    : `#${bill.orderNumber}`}
                </span>
              </div>
              <div className="flex justify-between"><span className="text-gray-500">Date</span><span>{fmtDate(bill.invoiceDate)}</span></div>
              {bill.paymentDate && <div className="flex justify-between"><span className="text-gray-500">Payment date</span><span>{fmtDate(bill.paymentDate)}</span></div>}
              {bill.table && bill.table.name?.trim() && (
                <div className="flex justify-between">
                  <span className="text-gray-500">Table</span>
                  <span>
                    {bill.table.name.trim()}
                    {bill.table.area?.trim() ? ` (${bill.table.area.trim()})` : ''}
                  </span>
                </div>
              )}
              <div className="flex justify-between"><span className="text-gray-500">Type</span><span>{bill.orderType === 'DINE_IN' ? 'Dine In' : bill.orderType === 'TAKEAWAY' ? 'Takeaway' : 'Delivery'}</span></div>
              {bill.customerName && <div className="flex justify-between"><span className="text-gray-500">Customer</span><span>{bill.customerName}</span></div>}
              {bill.servedBy && <div className="flex justify-between"><span className="text-gray-500">Served by</span><span>{bill.servedBy}</span></div>}
            </div>

            <div className="border-t border-dashed border-gray-300 my-3" />

            {/* Items grouped by order number */}
            {(() => {
              const orderGroups = new Map<number, typeof bill.items>()
              for (const it of bill.items) {
                const oNum = it.orderNumber ?? bill.orderNumber ?? 1001
                if (!orderGroups.has(oNum)) orderGroups.set(oNum, [])
                orderGroups.get(oNum)!.push(it)
              }
              const isMultiOrder = orderGroups.size > 1

              return (
                <table className="w-full text-xs">
                  <thead>
                    <tr className="text-[10px] text-gray-400 uppercase border-b border-gray-200">
                      <th className="text-left py-1.5">Item</th>
                      <th className="text-center py-1.5">Qty</th>
                      <th className="text-right py-1.5">Price</th>
                      <th className="text-right py-1.5">Total</th>
                    </tr>
                  </thead>
                  <tbody>
                    {Array.from(orderGroups.entries()).map(([orderNum, groupItems]) => {
                      const groupSubtotal = bill.orders?.find(o => o.orderNumber === orderNum)?.subtotal ?? groupItems.reduce((acc, it) => acc + (it.total || 0), 0)
                      return (
                        <Fragment key={orderNum}>
                          {isMultiOrder && (
                            <tr className="bg-gray-50 border-y border-gray-200">
                              <td colSpan={4} className="py-1 px-1.5 font-bold text-[11px] text-gray-800">
                                Order #{orderNum}
                              </td>
                            </tr>
                          )}
                          {groupItems.map((it, i) => (
                            <tr key={i} className="border-b border-dotted border-gray-100">
                              <td className="py-1.5">
                                <span>{it.name}</span>
                                {it.portion && (
                                  <span className="ml-1 text-[10px] text-gray-500 font-medium">({it.portion})</span>
                                )}
                                {it.notes && <p className="text-[9px] text-gray-400 italic">↳ {it.notes}</p>}
                              </td>
                              <td className="text-center py-1.5">{it.quantity}</td>
                              <td className="text-right py-1.5">{bill.restaurant.currencySymbol}{it.unitPrice.toFixed(2)}</td>
                              <td className="text-right py-1.5 font-medium">{bill.restaurant.currencySymbol}{it.total.toFixed(2)}</td>
                            </tr>
                          ))}
                          {isMultiOrder && (
                            <tr className="border-b border-gray-200 bg-gray-50/50">
                              <td colSpan={3} className="py-1 px-1.5 text-right text-[10px] font-semibold text-gray-500">
                                Order #{orderNum} Subtotal:
                              </td>
                              <td className="py-1 text-right text-[10.5px] font-bold tabular-nums">
                                {bill.restaurant.currencySymbol}{groupSubtotal.toFixed(2)}
                              </td>
                            </tr>
                          )}
                        </Fragment>
                      )
                    })}
                  </tbody>
                </table>
              )
            })()}

            <div className="border-t border-dashed border-gray-300 my-3" />

            {/* Totals */}
            <div className="text-xs space-y-1">
              <div className="flex justify-between"><span className="text-gray-500">Subtotal</span><span>{formatCurrency(bill.subtotal, bill.restaurant.currencySymbol)}</span></div>
              {bill.discount > 0 && (
                <div className="flex justify-between text-[#f97316]"><span>Discount {bill.promoCode ? `(${bill.promoCode})` : ''}</span><span>-{formatCurrency(bill.discount, bill.restaurant.currencySymbol)}</span></div>
              )}
              <div className="flex justify-between"><span className="text-gray-500">Taxable Amount</span><span>{formatCurrency(bill.taxableAmount, bill.restaurant.currencySymbol)}</span></div>
              {/* GST breakup */}
              {bill.taxBreakup.totalTax > 0 && (
                <>
                  {taxRows(bill.taxBreakup).map(([label, amount]) => <div key={label} className="flex justify-between text-[11px] text-gray-400"><span>{label}</span><span>{formatCurrency(amount, bill.restaurant.currencySymbol)}</span></div>)}
                </>
              )}
              {bill.serviceCharge > 0 && (
                <div className="flex justify-between"><span className="text-gray-500">Service Charge{bill.serviceRate ? ` (${bill.serviceRate}%)` : ''}</span><span>{formatCurrency(bill.serviceCharge, bill.restaurant.currencySymbol)}</span></div>
              )}
              {bill.roundOff !== undefined && bill.roundOff !== 0 && (
                <div className="flex justify-between text-[11px] text-gray-400"><span>Round Off</span><span>{bill.roundOff > 0 ? '+' : ''}{formatCurrency(bill.roundOff, bill.restaurant.currencySymbol)}</span></div>
              )}
            </div>

            <div className="border-t border-gray-400 mt-2 pt-2">
              <div className="flex justify-between items-center">
                <span className="font-bold text-sm">Grand Total</span>
                <span className="font-bold text-lg text-[#f97316]">{formatCurrency(bill.grandTotal, bill.restaurant.currencySymbol)}</span>
              </div>
            </div>

            {(bill.paidTotal !== undefined || bill.outstanding !== undefined) && (
              <div className="mt-2 space-y-1 text-xs">
                {(ordersViewSessionId || (bill.paidTotal ?? 0) > 0) && (
                  <div className="flex justify-between text-gray-500">
                    <span>{ordersViewSessionId ? 'Paid' : 'Paid (cash)'}</span>
                    <span>{bill.restaurant.currencySymbol}{(bill.paidTotal ?? 0).toFixed(2)}</span>
                  </div>
                )}
                {(bill.refundedTotal ?? 0) > 0 && (
                  <div className="flex justify-between text-gray-500">
                    <span>Refunded</span>
                    <span>− {bill.restaurant.currencySymbol}{(bill.refundedTotal ?? 0).toFixed(2)}</span>
                  </div>
                )}
                {(ordersViewSessionId || (bill.outstanding ?? 0) > 0) && (
                  <div className="flex justify-between font-semibold text-[#ea580c]">
                    <span>Balance due</span>
                    <span>{bill.restaurant.currencySymbol}{(bill.outstanding ?? 0).toFixed(2)}</span>
                  </div>
                )}
              </div>
            )}

            {/* Payment status */}
            <div className="mt-3 flex items-center justify-between text-xs">
              <span className="text-gray-500">Payment:</span>
              <span className={cn('px-2 py-0.5 rounded text-[10px] font-bold',
                bill.paymentStatus === 'PAID' ? 'bg-green-100 text-green-700' : 'bg-red-100 text-red-700')}>
                {bill.paymentStatus}
                {bill.paymentMethod ? ` · ${bill.paymentMethod}` : ''}
              </span>
            </div>

            {/* Footer */}
            <div className="border-t border-dashed border-gray-300 my-3" />
            <div className="text-center text-[10px] text-gray-400">
              {bill.terms.map((t, i) => <p key={i} className="mt-1">{t}</p>)}
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}
