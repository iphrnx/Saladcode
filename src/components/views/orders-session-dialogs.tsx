'use client'

import { useRef, useState, type ReactNode } from 'react'
import { Check, ClipboardList, ReceiptText, RotateCcw, Trash2 } from 'lucide-react'
import type { Order } from '@/components/app/data-context'
import { StatusBadge } from '@/components/shared/badges'
import { CANCEL_PRESETS } from '@/components/shared/order-detail-drawer'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog'
import { edgeFetch } from '@/lib/edge'
import { cn } from '@/lib/utils'
import type { ConfirmedRefund, IssuedCheck, PendingRefund } from './orders-session-state'

const cash = (symbol: string, value: number | null) => value === null ? '—' : `${symbol}${value.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
const when = (date: string, timeZone: string) => new Date(date).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short', timeZone })
const banner = 'rounded-xl border border-destructive/20 bg-destructive/8 p-3 text-sm text-destructive'

type SessionInfo = {
  title: string; area: string | null; startedAt: string; typeLabel: string; status?: string;
  counts: { orders: number; items: number }; orders: Order[]; symbol: string; timeZone: string
}

function SessionDialog({ title, caption, icon: Icon, close, blocked, children }: {
  title: string; caption: string; icon: typeof ClipboardList; close: () => void; blocked?: boolean; children: ReactNode
}) {
  return <Dialog open onOpenChange={open => { if (!open && !blocked) close() }}>
    <DialogContent className="flex max-h-[94dvh] flex-col gap-0 overflow-hidden rounded-t-3xl p-0 max-sm:inset-x-0 max-sm:top-auto max-sm:bottom-0 max-sm:max-w-none max-sm:translate-x-0 max-sm:translate-y-0 max-sm:rounded-b-none max-sm:data-[state=open]:slide-in-from-bottom sm:max-w-xl" showCloseButton={!blocked}>
      <div className="flex items-center gap-3 border-b px-4 py-4 pr-11 sm:px-6">
        <span className="grid size-11 shrink-0 place-items-center rounded-xl bg-primary/10 text-primary"><Icon className="size-5" aria-hidden /></span>
        <div className="min-w-0"><DialogTitle className="text-xl font-bold">{title}</DialogTitle><DialogDescription className="[overflow-wrap:anywhere]">{caption}</DialogDescription></div>
      </div>
      <div className="min-h-0 space-y-3 overflow-y-auto px-4 py-4 sm:px-6">{children}</div>
    </DialogContent>
  </Dialog>
}

function Fact({ label, children, className }: { label: string; children: ReactNode; className?: string }) {
  return <div className={cn('flex items-baseline justify-between gap-3 border-b border-border/50 px-3 py-2 last:border-b-0', className)}>
    <dt className="text-muted-foreground">{label}</dt><dd className="min-w-0 text-right font-semibold tabular-nums [overflow-wrap:anywhere]">{children}</dd>
  </div>
}

function Ticket({ order, info, showSubtotal = true }: { order: Order; info: SessionInfo; showSubtotal?: boolean }) {
  return <section className="overflow-hidden rounded-xl border">
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 bg-primary/7 px-3 py-2">
      <span className="font-extrabold">#{order.orderNumber}</span>
      <time className="text-xs text-muted-foreground" dateTime={order.createdAt}>{when(order.createdAt, info.timeZone)}</time>
      <span className="ml-auto"><StatusBadge status={order.status} /></span>
    </div>
    <ul aria-label={`Items in order ${order.orderNumber}`} className="divide-y divide-border/50 px-3">
      {order.items.map(item => <li key={item.id} className="grid grid-cols-[minmax(0,1fr)_auto_auto] items-baseline gap-2 py-2 text-sm">
        <span className={cn('min-w-0 font-semibold [overflow-wrap:anywhere]', (order.status === 'CANCELLED' || item.status === 'CANCELLED') && 'line-through text-muted-foreground')}>{item.name}{item.portion && <span className="font-normal text-muted-foreground"> · {item.portion}</span>}</span>
        <span className="whitespace-nowrap text-muted-foreground">×{item.quantity}</span>
        <span className={cn('whitespace-nowrap text-right font-semibold tabular-nums', (order.status === 'CANCELLED' || item.status === 'CANCELLED') && 'line-through text-muted-foreground')}>{cash(info.symbol, item.price * item.quantity)}</span>
      </li>)}
    </ul>
    {showSubtotal && <dl className="border-t text-sm"><Fact label="Subtotal">{cash(info.symbol, order.itemsTotal)}</Fact></dl>}
  </section>
}

export function SessionDetailsDialog({ info, financial, amounts, close, refundReceipt, goToPayment }: {
  info: SessionInfo; financial: { badge: string; label: string; amount: number | null; total: number };
  amounts: { subtotal: number; discount: number; tax: number; service: number }; close: () => void; refundReceipt?: () => void
  goToPayment?: () => void
}) {
  return <SessionDialog title="Order Details" caption={info.title} icon={ClipboardList} close={close}>
    <section className="rounded-xl border text-sm">
      <h3 className="flex items-center justify-between gap-2 rounded-t-xl bg-primary/7 px-3 py-2 font-bold">Session Information
        {info.status === 'ENDED' ? <span className="text-destructive">Session ended</span> : info.status === 'ACTIVE' ? <span className="text-emerald-700 dark:text-emerald-300">Active</span> : null}
      </h3>
      <dl><Fact label="Location">{info.area || '—'}</Fact><Fact label="Order Type">{info.typeLabel}</Fact><Fact label="Started At">{when(info.startedAt, info.timeZone)}</Fact><Fact label="Orders / Items">{info.counts.orders} Orders / {info.counts.items} Items</Fact></dl>
    </section>
    {info.orders.map(order => <Ticket key={order.id} info={info} order={order} />)}
    <section className="rounded-xl border text-sm"><h3 className="rounded-t-xl bg-primary/7 px-3 py-2 font-bold">Billing Summary</h3>
      <dl><Fact label="Item Subtotal">{cash(info.symbol, amounts.subtotal)}</Fact>{amounts.discount > 0 && <Fact label="Discount">−{cash(info.symbol, amounts.discount)}</Fact>}<Fact label="Taxes">{cash(info.symbol, amounts.tax)}</Fact>{amounts.service > 0 && <Fact label="Service Charge">{cash(info.symbol, amounts.service)}</Fact>}
        <Fact label="Grand Total" className={cn('bg-primary/8 font-bold', financial.badge === 'Cancelled' && 'line-through')}>{cash(info.symbol, financial.total)}</Fact>
        <Fact label={financial.label}>{cash(info.symbol, financial.amount)}{financial.badge === 'Cancelled' && <span className="ml-2 text-destructive">Cancelled</span>}</Fact>
      </dl>
    </section>
    {refundReceipt && <Button type="button" variant="outline" className="w-full" onClick={refundReceipt}><ReceiptText /> Refund Receipt</Button>}
    {goToPayment && <Button type="button" className="w-full" onClick={goToPayment}>Go to Payment</Button>}
    <Button type="button" className="w-full" onClick={close}>Close</Button>
  </SessionDialog>
}

export function SessionCancelDialog({ info, eligible, close, confirm }: {
  info: SessionInfo; eligible: Order[]; close: () => void; confirm: (orders: readonly Order[], reason: string) => Promise<void>
}) {
  const [targets, setTargets] = useState<string[]>(eligible.length === 1 ? [eligible[0].id] : [])
  const selected = eligible.filter(o => targets.includes(o.id))
  const order = selected.length === 1 ? selected[0] : undefined
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState(false)
  const lock = useRef(false)
  return <SessionDialog title="Cancel Order" caption={[info.title, info.area].filter(Boolean).join(' · ')} icon={Trash2} close={close} blocked={busy}>
    <p className={banner}>Only selected orders will be removed from the active check. Each cancellation is confirmed separately.</p>
    {(eligible.length > 1 || (eligible.length === 1 && !selected.length)) && <fieldset className="space-y-2 text-sm" disabled={busy}>
      <legend className="mb-1 font-medium">Orders to cancel</legend>
      {eligible.map(o => <label key={o.id} className={cn('relative flex min-h-11 cursor-pointer items-center justify-between gap-3 rounded-lg border px-3 py-2 has-focus-visible:ring-2 has-focus-visible:ring-ring has-disabled:cursor-not-allowed', targets.includes(o.id) ? 'border-primary bg-primary/10 font-semibold' : 'hover:bg-muted')}>
        <input type="checkbox" className="sr-only" checked={targets.includes(o.id)} onChange={e => {
          const checked = e.target.checked
          setTargets(prev => checked ? [...prev, o.id] : prev.filter(id => id !== o.id))
        }} /><span>Order #{o.orderNumber} · {cash(info.symbol, o.total)}</span>
        <span className="grid size-5 shrink-0 place-items-center rounded-full border" aria-hidden>{targets.includes(o.id) && <Check className="size-4" />}</span>
      </label>)}
    </fieldset>}
    {order && <><Ticket order={order} info={info} showSubtotal={false} /><dl className="rounded-xl bg-primary/8 text-sm"><Fact label="Order Total (to be cancelled)">{cash(info.symbol, order.total)}</Fact></dl></>}
    {selected.length > 1 && <dl className="rounded-xl bg-primary/8 text-sm"><Fact label="Selected Order Total">{cash(info.symbol, selected.reduce((total, o) => total + o.total, 0))}</Fact></dl>}
    <fieldset className="space-y-2 text-sm" disabled={busy}><legend className="mb-1 font-medium">Cancellation Reason</legend>
      <div className="flex flex-wrap gap-1.5">{CANCEL_PRESETS.map(preset => <Button size="sm" type="button" key={preset} aria-pressed={reason === preset} variant={reason === preset ? 'default' : 'outline'} onClick={() => setReason(preset)}>{preset}</Button>)}</div>
      <input aria-label="Cancellation reason" className="w-full rounded-lg border bg-background p-2" placeholder="Or specify a custom reason…" value={reason} maxLength={200} onChange={e => setReason(e.target.value)} />
    </fieldset>
    <div className="flex flex-wrap gap-2"><Button variant="outline" className="flex-1" disabled={busy} onClick={close}>Go Back</Button>
      <Button variant="destructive" className="flex-1" disabled={!selected.length || !reason.trim() || busy} onClick={async () => {
        if (!selected.length || lock.current) return
        lock.current = true; setBusy(true)
        try { await confirm(selected, reason.trim()); close() } catch { /* existing mutation reports the error */ }
        finally { lock.current = false; setBusy(false) }
      }}>Confirm Cancellation</Button></div>
  </SessionDialog>
}

export function SessionRefundDialog({ info, restaurant, issued, sessionId, close, reconcile, onState }: {
  info: SessionInfo; restaurant: string; issued: IssuedCheck; sessionId: string; close: () => void;
  reconcile: () => Promise<IssuedCheck['refund']>;
  onState: (refund: PendingRefund | ConfirmedRefund) => void
}) {
  const [newAttempt] = useState(() => crypto.randomUUID())
  const pending = issued.refund?.status === 'PENDING_CONFIRMATION' ? issued.refund : null
  const attempt = pending ? pending.attemptKey : issued.refund === null ? newAttempt : undefined
  const ownerRecovery = Boolean(pending?.canReconcile && !attempt)
  const phase = ownerRecovery ? 'reconcile' : pending ? 'confirm' : 'reserve'
  const [reason, setReason] = useState('')
  const [attested, setAttested] = useState(false)
  const [reference, setReference] = useState('')
  const [returnedAt, setReturnedAt] = useState('')
  const [busy, setBusy] = useState(false)
  const lock = useRef(false)
  const [error, setError] = useState('')
  const payment = issued.payments[0]
  const external = payment.method !== 'CASH'
  const amount = cash(info.symbol, payment.amount)
  async function submit() {
    if (lock.current || (!attempt && !ownerRecovery)) return
    setError(''); lock.current = true; setBusy(true)
    try {
      const res = await edgeFetch('/api/bill/refund', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({
        step: phase, checkId: issued.checkId, sessionId, attemptKey: attempt,
        ...(phase === 'reserve' ? { reason: reason.trim() } : {
          moneyReturned: attested,
          ...(ownerRecovery ? { operatorUnavailable: attested, evidence: reason.trim() } : {}),
          ...(external ? { externalReference: reference.trim() } : {}),
          ...(external || ownerRecovery ? { returnedAt: new Date(returnedAt).toISOString() } : {}),
        }),
      }) })
      const result = await res.json().catch(() => null)
      if (!res.ok) {
        throw new Error(result?.error || 'Could not confirm the refund attempt.')
      }
      if (result?.status === 'CONFIRMED' && typeof result.refundNumber === 'string' && result.amount === payment.amount) {
        onState(result); close()
      } else if (result?.status === 'PENDING_CONFIRMATION' && result.attemptKey === attempt && result.amount === payment.amount) {
        onState(result)
      } else throw new Error('The refund could not be verified.')
    } catch (err) {
      const actual = await reconcile().catch(() => undefined)
      if (actual) {
        onState(actual)
        if (actual.status === 'CONFIRMED') { close(); return }
      }
      setError(`${err instanceof Error ? err.message : 'The result is uncertain.'} Do not return the money again. Retry this same attempt or reconcile the original payment record.`)
    } finally { lock.current = false; setBusy(false) }
  }
  return <SessionDialog title={ownerRecovery ? 'Reconcile Refund' : 'Refund Full Invoice'} caption={`${restaurant} · ${info.title}`} icon={RotateCcw} close={close} blocked={busy}>
    <p className={banner}><strong>Full refund only</strong><br />{phase === 'reserve' ? 'Reserve this refund before returning the money. Saladcode does not transfer funds.' : 'Confirm only after the full amount has actually been returned. Do not refund the customer a second time.'}</p>
    <dl className="rounded-xl border text-sm"><Fact label="Original Bill">{issued.invoiceNumber}</Fact><Fact label="Paid at">{when(payment.createdAt, info.timeZone)}</Fact><Fact label="Payment Method">{payment.method === 'CASH' ? 'Cash' : payment.method === 'CARD' ? 'Card' : payment.method}</Fact></dl>
    {info.orders.filter(o => !['CANCELLED', 'REJECTED'].includes(o.status)).map(order => <Ticket key={order.id} order={order} info={info} />)}
    <dl className="rounded-xl border text-sm"><Fact label="Taxes">{cash(info.symbol, issued.totals.tax)}</Fact>{issued.totals.discount > 0 && <Fact label="Discount">{cash(info.symbol, issued.totals.discount)}</Fact>}{issued.totals.serviceCharge > 0 && <Fact label="Service Charge">{cash(info.symbol, issued.totals.serviceCharge)}</Fact>}<Fact label="Full refundable amount" className="bg-primary/8">{amount}</Fact></dl>
    {!attempt && !ownerRecovery ? <p role="status" className={banner}>{issued.refund?.status === 'CONFIRMED' ? 'This refund is already confirmed.' : 'This refund cannot be resumed here. Reconcile the original payment with the staff member who reserved it. Do not return the money again.'}</p> : phase === 'reserve' ? <label className="block text-sm font-medium">Refund Reason<textarea className="mt-1 w-full rounded-lg border bg-background p-2" value={reason} disabled={busy} maxLength={200} onChange={e => setReason(e.target.value)} /></label> : <div className="space-y-2 text-sm">
      {ownerRecovery && <label className="block">Evidence of the original return and why the operator cannot confirm<textarea className="mt-1 w-full rounded-lg border bg-background p-2" value={reason} disabled={busy} maxLength={500} onChange={e => setReason(e.target.value)} /></label>}
      {external && <label className="block">Confirmed settlement reference<input className="mt-1 w-full rounded-lg border bg-background p-2" value={reference} disabled={busy} maxLength={120} onChange={e => setReference(e.target.value)} /></label>}
      {(external || ownerRecovery) && <label className="block">Return time (device local time)<input className="mt-1 block max-w-full rounded-lg border bg-background p-2" type="datetime-local" step={1} value={returnedAt} disabled={busy} onChange={e => setReturnedAt(e.target.value)} /></label>}
      <label className="flex items-start gap-2"><input type="checkbox" className="mt-1" checked={attested} disabled={busy} onChange={e => setAttested(e.target.checked)} />{ownerRecovery ? 'The original operator is unavailable or no longer authorized. I verified the full amount was already returned.' : external ? 'I verified that the external refund has settled in full.' : 'I handed the full cash amount back to the customer.'}</label>
    </div>}
    {error && <p role="alert" className={banner}>{error}</p>}
    <div className="flex flex-wrap gap-2"><Button variant="outline" className="flex-1" disabled={busy} onClick={close}>Go Back</Button>
      {(attempt || ownerRecovery) && <Button variant="destructive" className="flex-1 whitespace-normal" onClick={() => void submit()} disabled={busy || (phase === 'reserve' ? !reason.trim() : !attested || (external && !reference.trim()) || ((external || ownerRecovery) && !returnedAt) || (ownerRecovery && reason.trim().length < 12))}>{phase === 'reserve' ? 'Reserve Full Refund' : `Confirm Full Refund · ${amount}`}</Button>}
    </div>
  </SessionDialog>
}
