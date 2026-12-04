alter table public.subscription_payments
  add column billing_period_start timestamptz, add column billing_period_end timestamptz;

-- Preserve the existing annual transaction, persisting the funded period when it is decided.
create or replace function public.finalize_annual_order_payment(
  p_tenant_id            uuid,
  p_razorpay_order_id    text,
  p_razorpay_payment_id  text,
  p_payment_order_id     text,
  p_amount_minor         bigint,
  p_currency             text,
  p_payment_status       text,
  p_payment_method       text default 'razorpay',
  p_razorpay_signature   text default null,
  p_webhook_event_id     text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_tenant          record;
  v_checkout        record;
  v_exponent        integer;
  v_expected_minor  bigint;
  v_amount_paid     numeric(10, 2);
  v_now             timestamptz := now();
  v_period_base     timestamptz;
  v_period_end      timestamptz;
  v_payment_uuid    uuid;
begin
  if p_tenant_id is null or length(btrim(coalesce(p_razorpay_order_id, ''))) = 0 or length(btrim(coalesce(p_razorpay_payment_id, ''))) = 0 then
    return jsonb_build_object(
      'outcome', 'reject',
      'code', 'mismatch',
      'reason', 'Missing tenant, order, or payment identifier.'
    );
  end if;

  -- Lock tenant first to serialize any concurrent payments/activations for the
  -- same restaurant in a consistent lock order.
  select id, plan, subscription_plan, current_period_end, razorpay_subscription_id
    into v_tenant
    from public.tenants
   where id = p_tenant_id
     for update;

  if not found then
    return jsonb_build_object(
      'outcome', 'reject',
      'code', 'not_found',
      'reason', 'The restaurant no longer exists.'
    );
  end if;

  -- Lock the checkout row so /verify, order.paid, and payment.captured serialize cleanly.
  select *
    into v_checkout
    from public.subscription_checkouts
   where razorpay_order_id = p_razorpay_order_id
     for update;

  if not found then
    return jsonb_build_object(
      'outcome', 'ignore',
      'code', 'not_found',
      'reason', 'That order is not one of ours. Start the checkout again from this restaurant''s billing page.'
    );
  end if;

  if v_checkout.tenant_id <> p_tenant_id then
    return jsonb_build_object(
      'outcome', 'reject',
      'code', 'mismatch',
      'reason', 'That order belongs to another restaurant.'
    );
  end if;

  if coalesce(v_checkout.payment_mode, 'pay_once') <> 'pay_once' then
    return jsonb_build_object(
      'outcome', 'ignore',
      'code', 'mismatch',
      'reason', 'non-pay_once checkout handled by subscription events'
    );
  end if;

  -- Authoritative idempotency check: only checkout status = 'paid' with matching
  -- payment id (committed atomically with tenant activation) proves completion.
  if v_checkout.status = 'paid' and v_checkout.razorpay_payment_id = p_razorpay_payment_id then
    return jsonb_build_object(
      'outcome', 'already',
      'tenant_id', p_tenant_id,
      'plan_id', v_checkout.plan_id,
      'period_end', v_tenant.current_period_end,
      'previous_subscription_id', v_tenant.razorpay_subscription_id
    );
  end if;

  if v_checkout.status = 'paid' and coalesce(v_checkout.razorpay_payment_id, '') <> p_razorpay_payment_id then
    return jsonb_build_object(
      'outcome', 'reject',
      'code', 'mismatch',
      'reason', 'That order was already settled by a different payment.'
    );
  end if;

  -- Strict order, currency, amount, and captured-status verification.
  if length(btrim(coalesce(p_payment_order_id, ''))) = 0 or p_payment_order_id <> v_checkout.razorpay_order_id then
    return jsonb_build_object(
      'outcome', 'reject',
      'code', 'mismatch',
      'reason', 'That payment is for a different order.'
    );
  end if;

  if upper(coalesce(p_currency, '')) <> upper(v_checkout.currency) then
    return jsonb_build_object(
      'outcome', 'reject',
      'code', 'mismatch',
      'reason', 'That payment is in a different currency.'
    );
  end if;

  v_exponent := case when upper(v_checkout.currency) in ('JPY', 'KRW') then 0 else 2 end;
  v_expected_minor := round(v_checkout.amount::numeric * power(10::numeric, v_exponent))::bigint;
  if p_amount_minor is null or p_amount_minor <> v_expected_minor then
    return jsonb_build_object(
      'outcome', 'reject',
      'code', 'mismatch',
      'reason', 'The amount paid does not match this plan.'
    );
  end if;

  if coalesce(p_payment_status, '') <> 'captured' then
    return jsonb_build_object(
      'outcome', 'reject',
      'code', 'unverified',
      'reason', 'The payment is ' || coalesce(p_payment_status, 'unknown') || ', not captured.'
    );
  end if;

  if v_checkout.status = 'failed' then
    return jsonb_build_object(
      'outcome', 'reject',
      'code', 'mismatch',
      'reason', 'That checkout order has failed.'
    );
  end if;

  v_amount_paid := round((p_amount_minor::numeric / power(10::numeric, v_exponent)), v_exponent);
  v_period_base := greatest(v_now, coalesce(v_tenant.current_period_end, v_now));
  v_period_end := v_period_base + interval '365 days';

  insert into public.subscription_payments (
    tenant_id,
    amount,
    currency,
    status,
    payment_method,
    transaction_id,
    plan_id,
    billing_period,
    payment_mode,
    mandate_id,
    mandate_expires_at,
    renewal_status,
    razorpay_payment_id,
    razorpay_order_id,
    razorpay_subscription_id,
    razorpay_signature,
    webhook_event_id,
    billing_period_start, billing_period_end,
    created_at,
    updated_at
  ) values (
    p_tenant_id,
    v_amount_paid,
    upper(p_currency),
    'succeeded',
    coalesce(nullif(btrim(p_payment_method), ''), 'razorpay'),
    p_razorpay_payment_id,
    v_checkout.plan_id,
    'annual',
    'pay_once',
    null,
    null,
    'not_applicable',
    p_razorpay_payment_id,
    v_checkout.razorpay_order_id,
    null,
    p_razorpay_signature,
    p_webhook_event_id,
    v_period_base, v_period_end,
    v_now,
    v_now
  )
  on conflict (razorpay_payment_id) do update
    set tenant_id = excluded.tenant_id,
        amount = excluded.amount,
        currency = excluded.currency,
        status = case
          when public.subscription_payments.status = 'refunded' then 'refunded'
          else 'succeeded'
        end,
        payment_method = coalesce(excluded.payment_method, public.subscription_payments.payment_method),
        plan_id = excluded.plan_id,
        billing_period = 'annual',
        billing_period_start = excluded.billing_period_start,
        billing_period_end = excluded.billing_period_end,
        payment_mode = 'pay_once',
        renewal_status = 'not_applicable',
        razorpay_order_id = excluded.razorpay_order_id,
        razorpay_signature = coalesce(excluded.razorpay_signature, public.subscription_payments.razorpay_signature),
        webhook_event_id = coalesce(excluded.webhook_event_id, public.subscription_payments.webhook_event_id),
        updated_at = v_now
  returning id into v_payment_uuid;

  update public.tenants
     set plan = v_checkout.plan_id,
         subscription_plan = v_checkout.plan_id,
         subscription_status = 'active',
         subscription_started_at = v_now,
         current_period_end = v_period_end,
         cancel_at_period_end = false,
         razorpay_subscription_id = null,
         subscription_razorpay_payment_id = p_razorpay_payment_id,
         billing_interval = 'annual',
         payment_mode = 'pay_once'
   where id = p_tenant_id;

  update public.subscription_checkouts
     set status = 'paid',
         razorpay_payment_id = p_razorpay_payment_id,
         verified_amount = v_amount_paid,
         verified_at = v_now,
         updated_at = v_now
   where id = v_checkout.id
     and status in ('pending', 'expired');

  if not found then
    raise exception 'checkout state changed concurrently for order %', p_razorpay_order_id;
  end if;

  update public.subscription_checkouts
     set status = 'expired',
         updated_at = v_now
   where tenant_id = p_tenant_id
     and status = 'pending'
     and razorpay_subscription_id is null
     and razorpay_order_id <> p_razorpay_order_id;

  return jsonb_build_object(
    'outcome', 'activated',
    'tenant_id', p_tenant_id,
    'plan_id', v_checkout.plan_id,
    'payment_uuid', v_payment_uuid,
    'amount_paid', v_amount_paid,
    'currency', upper(p_currency),
    'period_base', v_period_base,
    'period_end', v_period_end,
    'previous_subscription_id', v_tenant.razorpay_subscription_id,
    'previous_plan', coalesce(v_tenant.subscription_plan, v_tenant.plan)
  );
end;
$$;
