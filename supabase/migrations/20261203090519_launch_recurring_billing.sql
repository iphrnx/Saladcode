-- Fence cancellation retries to the mandate selected before contacting Razorpay.
alter table public.tenants add column pending_mandate_cancellation text;

create function public.begin_mandate_cancellation(p_tenant uuid)
returns text language plpgsql set search_path = public, pg_temp as $$
declare v_id text;
begin
  select coalesce(pending_mandate_cancellation, razorpay_subscription_id) into v_id
    from public.tenants where id = p_tenant for update;
  if v_id is not null then
    update public.tenants set pending_mandate_cancellation = v_id where id = p_tenant;
  end if;
  return v_id;
end $$;

create function public.finish_mandate_cancellation(p_tenant uuid, p_mandate text)
returns jsonb language plpgsql set search_path = public, pg_temp as $$
declare v_tenant public.tenants%rowtype;
begin
  select * into v_tenant from public.tenants where id = p_tenant for update;
  if not found then return jsonb_build_object('outcome', 'not_found'); end if;
  if v_tenant.pending_mandate_cancellation is distinct from p_mandate then
    return jsonb_build_object('outcome', case when v_tenant.razorpay_subscription_id = p_mandate
      and v_tenant.cancel_at_period_end then 'already' else 'superseded' end);
  end if;
  if v_tenant.razorpay_subscription_id is distinct from p_mandate then
    update public.tenants set pending_mandate_cancellation = null where id = p_tenant;
    return jsonb_build_object('outcome', 'superseded');
  end if;
  update public.tenants set pending_mandate_cancellation = null, cancel_at_period_end = true,
    subscription_status = case when subscription_status = 'expired' then 'expired' else 'cancelled' end
  where id = p_tenant;
  if not coalesce(v_tenant.cancel_at_period_end, false) then
    insert into public.subscription_audit_logs (tenant_id, old_plan, new_plan, change_type, detail)
    values (p_tenant, coalesce(v_tenant.subscription_plan, v_tenant.plan),
      coalesce(v_tenant.subscription_plan, v_tenant.plan), 'cancelled',
      jsonb_build_object('razorpaySubscriptionId', p_mandate));
  end if;
  return jsonb_build_object('outcome', 'confirmed', 'plan', coalesce(v_tenant.subscription_plan, v_tenant.plan),
    'period_end', v_tenant.current_period_end);
end $$;

-- Only trusted Edge callers supply verified capture facts. The event lease,
-- tenant link, payment identity, checkout, and funded period are rechecked here.
create function public.finalize_recurring_subscription_payment(
  p_tenant uuid, p_mandate text, p_expected_link text, p_plan text,
  p_payment jsonb, p_start timestamptz, p_end timestamptz, p_allow_apply boolean,
  p_event_id text default null, p_attempt integer default null
) returns jsonb language plpgsql set search_path = public, pg_temp as $$
declare
  v_event public.subscription_webhook_events%rowtype;
  v_tenant public.tenants%rowtype;
  v_checkout public.subscription_checkouts%rowtype;
  v_payment public.subscription_payments%rowtype;
  v_id text := nullif(p_payment->>'id', '');
  v_currency text := upper(p_payment->>'currency');
  v_order text := nullif(p_payment->>'order_id', '');
  v_amount numeric := (p_payment->>'amount_minor')::numeric;
  v_interval text := coalesce(p_payment->>'billing_interval','monthly');
  v_now timestamptz := clock_timestamp();
  v_state text := 'superseded';
  v_existing boolean;
begin
  if v_id is null or nullif(p_mandate, '') is null or v_amount is null or v_amount <= 0
    or v_amount <> trunc(v_amount) or v_currency is distinct from 'INR'
    or p_payment->>'status' is distinct from 'captured' then
    return jsonb_build_object('outcome', 'invalid_payment');
  end if;
  if p_event_id is not null then
    select * into v_event from public.subscription_webhook_events
      where event_id = p_event_id and attempts = p_attempt and status = 'processing' for update;
    if not found or v_event.received_at <= clock_timestamp() - interval '5 minutes' then
      return jsonb_build_object('outcome', 'lost_claim');
    end if;
    if v_event.event_type is distinct from 'subscription.charged'
      or v_event.razorpay_subscription_id is distinct from p_mandate then
      return jsonb_build_object('outcome', 'invalid_payment');
    end if;
  end if;

  select * into v_tenant from public.tenants where id = p_tenant for update;
  if not found then return jsonb_build_object('outcome', 'not_found'); end if;
  if v_tenant.razorpay_subscription_id is distinct from p_expected_link then
    -- The caller's provider link decision may no longer be valid. Retry on
    -- the new snapshot instead of deciding against the replacement blindly.
    return jsonb_build_object('outcome', 'link_changed');
  end if;
  perform pg_advisory_xact_lock(hashtextextended('recurring-payment:' || v_id, 0));
  select * into v_payment from public.subscription_payments where razorpay_payment_id = v_id for update;
  v_existing := found;
  if v_existing and (v_payment.tenant_id is distinct from p_tenant
    or v_payment.razorpay_subscription_id is distinct from p_mandate
    or (v_payment.status <> 'failed' and (v_payment.amount::numeric <> v_amount / 100
      or upper(v_payment.currency) is distinct from v_currency))) then
    return jsonb_build_object('outcome', 'invalid_payment');
  end if;

  select * into v_checkout from public.subscription_checkouts
  where tenant_id = p_tenant and razorpay_subscription_id = p_mandate
    and (status = 'pending' or razorpay_payment_id = v_id)
  order by (razorpay_payment_id is not distinct from v_id) desc, created_at desc, id desc
  limit 1 for update;
  if p_event_id is null and (v_checkout.id is null or v_checkout.payment_mode is distinct from 'autopay'
    or v_order is null or v_checkout.razorpay_order_id is distinct from v_order
    or v_amount is distinct from round(v_checkout.amount::numeric * 100)
    or v_currency is distinct from upper(v_checkout.currency)) then
    return jsonb_build_object('outcome', 'invalid_payment');
  end if;

  if v_existing and v_payment.status <> 'failed' then
    -- An issued payment is never overwritten or re-extended. A legacy split
    -- write may have left its checkout pending; repair only that exact checkout.
    if v_checkout.id is not null and v_checkout.status = 'pending'
      and v_tenant.subscription_razorpay_payment_id = v_id then
      update public.subscription_checkouts set status = 'paid', razorpay_payment_id = v_id,
        verified_amount = v_amount / 100, verified_at = v_now, updated_at = v_now where id = v_checkout.id;
    end if;
    return jsonb_build_object('outcome', 'already', 'activated',
      v_tenant.razorpay_subscription_id = p_mandate);
  end if;

  if p_start is not null and p_end is not null and p_start >= p_end then
    return jsonb_build_object('outcome', 'invalid_period');
  end if;
  if p_allow_apply and (p_start is null or p_end is null) then
    return jsonb_build_object('outcome', 'invalid_period');
  end if;

  -- When another subscription or a pay-once renewal already covers this
  -- cycle, retain the verified charge but do not move the tenant backwards.
  if p_allow_apply and (v_tenant.current_period_end is null or p_end > v_tenant.current_period_end
    or (p_end = v_tenant.current_period_end and v_tenant.razorpay_subscription_id = p_mandate
      and v_tenant.subscription_razorpay_payment_id is null)) then
    if p_event_id is not null then
      v_state := public.apply_subscription_delivery_state(p_event_id, p_attempt, p_tenant,
        p_expected_link, p_plan, v_interval, p_start, p_end);
      if v_state not in ('applied', 'superseded') then
        return jsonb_build_object('outcome', v_state);
      end if;
    elsif not coalesce(v_tenant.cancel_at_period_end, false)
      and not exists (select 1 from public.subscription_webhook_events e
        where e.subscription_state_applied and e.subscription_state_tenant_id = p_tenant
          and e.razorpay_subscription_id = p_mandate and e.event_created_at >= p_start
          and public.subscription_delivery_state_rank(e.event_type) > 2) then
      v_state := 'applied';
    end if;
  end if;

  insert into public.subscription_payments (
    tenant_id, amount, currency, status, payment_method, transaction_id, plan_id, billing_period,
    payment_mode, mandate_id, mandate_expires_at, renewal_status, razorpay_payment_id,
    razorpay_order_id, razorpay_invoice_id, razorpay_subscription_id, razorpay_signature,
    webhook_event_id, billing_period_start, billing_period_end, created_at, updated_at
  ) values (
    p_tenant, v_amount / 100, v_currency, 'succeeded', coalesce(p_payment->>'method', 'razorpay'),
    v_id, p_plan, v_interval, 'autopay', p_mandate, (p_payment->>'mandate_end')::timestamptz,
    case when not p_allow_apply then 'not_applicable' when p_event_id is null then 'scheduled' else 'succeeded' end,
    v_id, v_order, p_payment->>'invoice_id', p_mandate, p_payment->>'signature', p_event_id,
    p_start, p_end, v_now, v_now
  ) on conflict (razorpay_payment_id) do update set
    status = 'succeeded', amount = excluded.amount, currency = excluded.currency,
    plan_id = excluded.plan_id, payment_method = excluded.payment_method,
    razorpay_invoice_id = excluded.razorpay_invoice_id, renewal_status = excluded.renewal_status,
    webhook_event_id = excluded.webhook_event_id, billing_period_start = excluded.billing_period_start,
    billing_period_end = excluded.billing_period_end, failure_reason = null, updated_at = v_now
  where subscription_payments.tenant_id = p_tenant and subscription_payments.razorpay_subscription_id = p_mandate
    and subscription_payments.status = 'failed';
  if not found then raise exception 'RECURRING_PAYMENT_CHANGED'; end if;

  if p_allow_apply and v_checkout.id is not null and v_checkout.status = 'pending' then
    update public.subscription_checkouts set status = 'paid', razorpay_payment_id = v_id,
      verified_amount = v_amount / 100, verified_at = v_now, updated_at = v_now where id = v_checkout.id;
  end if;
  if v_state = 'applied' then
    update public.tenants set plan = p_plan, subscription_plan = p_plan,
      subscription_status = case when v_tenant.cancel_at_period_end and v_tenant.razorpay_subscription_id = p_mandate
        then v_tenant.subscription_status else 'active' end,
      subscription_started_at = p_start, current_period_end = p_end, payment_mode = 'autopay',
      billing_interval = v_interval, razorpay_subscription_id = p_mandate, subscription_razorpay_payment_id = v_id,
      cancel_at_period_end = case when v_tenant.razorpay_subscription_id = p_mandate
        then coalesce(v_tenant.cancel_at_period_end, false) else false end where id = p_tenant;
  end if;
  return jsonb_build_object('outcome', case when v_state = 'applied' then 'applied' else 'recorded' end,
    'previous_mandate', v_tenant.razorpay_subscription_id, 'previous_plan', coalesce(v_tenant.subscription_plan, v_tenant.plan),
    'amount_paid', v_amount / 100, 'period_end', p_end);
end $$;

revoke all on function public.begin_mandate_cancellation(uuid) from public, anon, authenticated;
revoke all on function public.finish_mandate_cancellation(uuid,text) from public, anon, authenticated;
revoke all on function public.finalize_recurring_subscription_payment(uuid,text,text,text,jsonb,timestamptz,timestamptz,boolean,text,integer) from public, anon, authenticated;
grant execute on function public.begin_mandate_cancellation(uuid) to service_role;
grant execute on function public.finish_mandate_cancellation(uuid,text) to service_role;
grant execute on function public.finalize_recurring_subscription_payment(uuid,text,text,text,jsonb,timestamptz,timestamptz,boolean,text,integer) to service_role;
