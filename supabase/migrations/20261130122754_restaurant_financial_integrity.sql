-- Null is deliberate for historical rows: a rounded tax amount does not
-- identify the original rate. Only the server pricing path supplies the rate.
alter table public.orders add column applied_tax_rate numeric(5,2)
  check (applied_tax_rate between 0 and 100);

-- Preserve every existing ordering rule and grant; fail on unexpected drift.
do $$
declare
  source text := pg_get_functiondef('public.create_order_tx(jsonb,jsonb,uuid,text,text)'::regprocedure);
  patched text;
begin
  patched := replace(source, 'items_total, discount, tax, service_charge, total,', 'items_total, discount, tax, applied_tax_rate, service_charge, total,');
  if patched = source then raise exception 'create_order_tx column list drift'; end if;
  source := patched;
  patched := replace(source, 'coalesce((p_order->>''tax'')::numeric, 0),',
    'coalesce((p_order->>''tax'')::numeric, 0), (p_order->>''applied_tax_rate'')::numeric,');
  if patched = source then raise exception 'create_order_tx values list drift'; end if;
  execute patched;
end $$;

-- Reconcile a prior claim only. No release, new reservation, or transfer.
-- Serialize on the same check row as the original reserve/confirm function.
create function public.reconcile_restaurant_check_refund(
  p_tenant uuid, p_check uuid, p_session uuid, p_actor uuid,
  p_evidence text, p_returned_at timestamptz, p_external_reference text default null
)
returns jsonb language plpgsql set search_path = '' as $$
declare
  c public.table_checks%rowtype;
  r public.restaurant_check_refunds%rowtype;
  x text := nullif(btrim(p_external_reference), '');
  evidence text := nullif(btrim(p_evidence), '');
  confirmed timestamptz;
begin
  if not exists (
    select 1 from public.profiles p left join public.roles ro on ro.id = p.role_id and ro.tenant_id = p.tenant_id
    where p.id = p_actor and p.tenant_id = p_tenant and p.active
      and (case when p.role_id is null then p.role = 'Owner' else ro.name = 'Owner' and ro.is_system end)
  ) then raise exception 'REFUND_OWNER_REQUIRED'; end if;
  if evidence is null or char_length(evidence) not between 12 and 500 then raise exception 'REFUND_INVALID_EVIDENCE'; end if;

  select * into c from public.table_checks where id = p_check and tenant_id = p_tenant for update;
  if not found or c.session_id is distinct from p_session then raise exception 'REFUND_CHECK_NOT_FOUND'; end if;
  select * into r from public.restaurant_check_refunds where check_id = p_check and tenant_id = p_tenant and session_id = p_session;
  if not found then raise exception 'REFUND_NOT_RESERVED'; end if;
  if r.confirmed_at is not null then return to_jsonb(r); end if;
  if r.actor_kind = 'owner' and r.actor_id = p_actor then raise exception 'REFUND_USE_ORIGINAL_ATTEMPT'; end if;

  if c.status <> 'PAID' or c.invoice_number is distinct from r.invoice_number
    or c.invoice_date is distinct from r.invoice_date or c.total is distinct from r.amount
    or c.paid_total is distinct from r.amount
    or not exists (select 1 from public.table_sessions s where s.id = p_session and s.tenant_id = p_tenant and s.status = 'ENDED')
    or not exists (select 1 from public.check_payments p where p.id = r.payment_id and p.check_id = p_check
      and p.tenant_id = p_tenant and p.status = 'SUCCEEDED' and p.reversed_at is null and p.amount = r.amount and p.method = r.method)
    or exists (select 1 from public.check_payments p where p.check_id = p_check and p.id <> r.payment_id)
  then raise exception 'REFUND_CHECK_INELIGIBLE'; end if;

  confirmed := clock_timestamp();
  if p_returned_at is null or not isfinite(p_returned_at) or p_returned_at < date_trunc('second', r.requested_at)
    or p_returned_at > confirmed or (r.method = 'CASH' and x is not null)
    or (r.method <> 'CASH' and (x is null or char_length(x) > 120))
  then raise exception 'REFUND_INVALID_CONFIRMATION'; end if;

  update public.restaurant_check_refunds set returned_at = p_returned_at, confirmed_at = confirmed, external_reference = x
    where check_id = p_check and tenant_id = p_tenant and confirmed_at is null returning * into strict r;
  insert into public.security_logs (tenant_id, user_id, action, meta)
    values (p_tenant, p_actor, 'RESTAURANT_REFUND_RECONCILED',
      jsonb_build_object('receipt',r.receipt_number,'invoice',r.invoice_number,'originalActor',r.actor_id,
        'originalActorKind',r.actor_kind,'evidence',evidence,'returnedAt',p_returned_at)::text);
  return to_jsonb(r);
end $$;

revoke all on function public.reconcile_restaurant_check_refund(uuid,uuid,uuid,uuid,text,timestamptz,text) from public, anon, authenticated;
grant execute on function public.reconcile_restaurant_check_refund(uuid,uuid,uuid,uuid,text,timestamptz,text) to service_role;
