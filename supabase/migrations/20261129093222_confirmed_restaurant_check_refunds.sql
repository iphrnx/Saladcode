-- Separate from both the original restaurant payment ledger and SaaS refunds.
-- A reservation is durable: an uncertain external payout must not be retried
-- as a second payout by a different terminal. NULL returned_at is not money out.
create table public.restaurant_check_refunds (
  check_id uuid primary key references public.table_checks(id) on delete cascade,
  payment_id uuid not null unique references public.check_payments(id) on delete cascade,
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  session_id uuid not null,
  location_id uuid,
  attempt_key uuid not null,
  actor_id uuid not null,
  actor_kind text not null check (actor_kind in ('owner', 'staff')),
  method text not null check (method in ('CASH', 'UPI', 'CARD')),
  invoice_number text not null,
  invoice_date timestamptz not null,
  receipt_number text not null,
  amount numeric(12,2) not null check (amount > 0),
  tax numeric(12,2) not null check (tax >= 0 and tax <= amount),
  reason text not null check (char_length(reason) between 1 and 200),
  requested_at timestamptz not null default clock_timestamp(),
  returned_at timestamptz,
  confirmed_at timestamptz,
  external_reference text,
  unique (tenant_id, attempt_key),
  unique (tenant_id, receipt_number),
  check ((returned_at is null and confirmed_at is null and external_reference is null)
    or (returned_at is not null and confirmed_at is not null
        and returned_at >= date_trunc('second', requested_at) and returned_at <= confirmed_at
        and (method = 'CASH' or external_reference is not null)))
);
create index restaurant_check_refunds_report_idx on public.restaurant_check_refunds (tenant_id, returned_at, check_id)
  where returned_at is not null;
create unique index restaurant_check_refunds_external_ref_idx on public.restaurant_check_refunds (tenant_id, method, lower(external_reference))
  where external_reference is not null;
alter table public.restaurant_check_refunds enable row level security;
revoke all on public.restaurant_check_refunds from public, anon, authenticated, service_role;
grant select, insert on public.restaurant_check_refunds to service_role;
grant update (returned_at, confirmed_at, external_reference) on public.restaurant_check_refunds to service_role;

create function public.record_restaurant_check_refund(
  p_tenant uuid, p_check uuid, p_session uuid, p_attempt uuid,
  p_actor uuid, p_actor_kind text, p_step text, p_reason text default null,
  p_returned_at timestamptz default null, p_external_reference text default null
)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  v_check public.table_checks%rowtype;
  v_payment public.check_payments%rowtype;
  v_refund public.restaurant_check_refunds%rowtype;
  v_now timestamptz;
  v_returned_at timestamptz;
  v_ref text := nullif(btrim(p_external_reference), '');
  v_reason text := nullif(btrim(p_reason), '');
  v_action text;
begin
  if p_tenant is null or p_check is null or p_session is null or p_attempt is null or p_actor is null
     or p_actor_kind is null or p_actor_kind not in ('owner', 'staff')
     or p_step is null or p_step not in ('reserve', 'confirm') then
    raise exception 'REFUND_INVALID';
  end if;

  -- Serialize every refund decision on the original check. Do not modify it,
  -- the payment, any order, or the session after issuing a refund.
  select * into v_check from public.table_checks where id = p_check and tenant_id = p_tenant for update;
  if not found or v_check.session_id is distinct from p_session then raise exception 'REFUND_CHECK_NOT_FOUND'; end if;

  select * into v_refund from public.restaurant_check_refunds where check_id = p_check and tenant_id = p_tenant;
  if found then
    if v_refund.attempt_key <> p_attempt or v_refund.actor_id <> p_actor or v_refund.actor_kind <> p_actor_kind then
      raise exception 'REFUND_ALREADY_RESERVED';
    end if;
    if p_step = 'reserve' or v_refund.confirmed_at is not null then return to_jsonb(v_refund); end if;
  elsif p_step = 'confirm' then
    raise exception 'REFUND_NOT_RESERVED';
  end if;

  if v_check.status <> 'PAID' or nullif(btrim(v_check.invoice_number), '') is null
     or v_check.invoice_date is null or v_check.closed_at is null or v_check.total <= 0
     or v_check.paid_total <> v_check.total
     or (v_check.anchor_session_id is not null and v_check.anchor_session_id <> p_session)
     or not exists (select 1 from public.table_sessions where id = p_session and tenant_id = p_tenant and status = 'ENDED')
     or not exists (select 1 from public.orders where check_id = p_check and tenant_id = p_tenant and status in ('SERVED', 'COMPLETED'))
     or exists (select 1 from public.orders where check_id = p_check and
       (tenant_id <> p_tenant or table_session_id is distinct from p_session
         or status not in ('COMPLETED', 'SERVED', 'CANCELLED', 'REJECTED')
         or upper(coalesce(payment_status, '')) = 'REFUNDED')) then
    raise exception 'REFUND_CHECK_INELIGIBLE';
  end if;

  -- Only one real payment that equals the full invoice is eligible. Historical
  -- split, reversed and payment-less checks need reconciliation elsewhere.
  select * into v_payment from public.check_payments where tenant_id = p_tenant and check_id = p_check;
  if not found or v_payment.status <> 'SUCCEEDED' or v_payment.reversed_at is not null
     or v_payment.amount <> v_check.total or exists (
       select 1 from public.check_payments where check_id = p_check and id <> v_payment.id
     ) then raise exception 'REFUND_PAYMENT_INELIGIBLE'; end if;

  if p_step = 'reserve' then
    if v_reason is null or char_length(v_reason) > 200 then raise exception 'REFUND_INVALID_REASON'; end if;
    insert into public.restaurant_check_refunds (
      check_id, payment_id, tenant_id, session_id, location_id, attempt_key, actor_id, actor_kind,
      method, invoice_number, invoice_date, receipt_number, amount, tax, reason
    ) values (
      p_check, v_payment.id, p_tenant, p_session, coalesce(v_payment.location_id, v_check.location_id), p_attempt, p_actor, p_actor_kind,
      v_payment.method, v_check.invoice_number, v_check.invoice_date, 'RF-' || v_check.invoice_number, v_check.total, v_check.tax, v_reason
    ) returning * into v_refund;
    v_action := 'RESTAURANT_REFUND_RESERVED';
  else
    if v_payment.id <> v_refund.payment_id then raise exception 'REFUND_PAYMENT_INELIGIBLE'; end if;
    v_now := clock_timestamp();
    if v_refund.method = 'CASH' then
      if v_ref is not null then raise exception 'REFUND_INVALID_CONFIRMATION'; end if;
      v_returned_at := coalesce(p_returned_at, v_now);
    else
      if v_ref is null or char_length(v_ref) > 120 or p_returned_at is null then
        raise exception 'REFUND_CONFIRMATION_REQUIRED';
      end if;
      v_returned_at := p_returned_at;
    end if;
    if not isfinite(v_returned_at) or v_returned_at < date_trunc('second', v_refund.requested_at) or v_returned_at > v_now then
      raise exception 'REFUND_INVALID_CONFIRMATION';
    end if;
    update public.restaurant_check_refunds
      set returned_at = v_returned_at, confirmed_at = v_now, external_reference = v_ref
      where check_id = p_check and tenant_id = p_tenant and confirmed_at is null
      returning * into strict v_refund;
    v_action := 'RESTAURANT_REFUND_CONFIRMED';
  end if;

  insert into public.security_logs (tenant_id, user_id, actor_staff_id, action, meta)
  values (p_tenant, case when p_actor_kind = 'owner' then p_actor end,
    case when p_actor_kind = 'staff' then p_actor end, v_action,
    format('%s %s %s on invoice %s', v_refund.receipt_number, v_refund.method, v_refund.amount, v_refund.invoice_number));
  return to_jsonb(v_refund);
end;
$$;

revoke all on function public.record_restaurant_check_refund(uuid,uuid,uuid,uuid,uuid,text,text,text,timestamptz,text) from public, anon, authenticated;
grant execute on function public.record_restaurant_check_refund(uuid,uuid,uuid,uuid,uuid,text,text,text,timestamptz,text) to service_role;
