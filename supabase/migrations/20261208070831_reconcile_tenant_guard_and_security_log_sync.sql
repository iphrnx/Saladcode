-- Migration: 20261208070831_reconcile_tenant_guard_and_security_log_sync.sql
--
-- Forward-only reconciliation of two drifts found during isolated Phase-1
-- acceptance, where a database built from scratch did not match production.
--
-- DRIFT 1 — orders tenant-consistency guard
--   production : trg_orders_tenant_consistency -> validate_order_tenant_consistency()
--                body uses `not exists (... and tenant_id = new.tenant_id)`
--   from files : trg_orders_tenant_consistency -> validate_orders_tenant_consistency()
--                body uses a variable and skips the check when the parent row is
--                missing (`v_parent_tenant is not null and ...`)
--
--   Proved on a scratch database: with a dangling table_id the production body
--   raises CROSS_TENANT_VIOLATION, the from-files body lets the row through.
--   A dangling reference is exactly the cross-tenant hole this guard exists to
--   close, so the production semantics are the intended ones.
--
--   Fix: restore the production body under BOTH names (so either vintage of the
--   trigger resolves), point the trigger at the singular name as production
--   does, and retire the weaker plural implementation.
--
-- DRIFT 2 — security_logs staff-id synchronization
--   Several DB functions (settle_check_cash_tx, safe_cancel_order, …) insert
--   security_logs rows with `staff_id`; the Edge Functions insert with
--   `actor_staff_id`. 20261115000000 added a BEFORE trigger that mirrors one
--   column into the other so the audit trail is complete whichever writer ran.
--   Production records that migration as applied but has neither the function
--   nor the trigger, so rows land half-populated (observed: rows with staff_id
--   set but actor_staff_id null are unreadable by the Security page, which
--   resolves actors from actor_staff_id).
--
--   Fix: re-create the function and trigger idempotently. The trigger only
--   fills a NULL from the populated twin; it never overwrites a value.

-- NOTE: no explicit begin/commit. The runner wraps each migration in one
-- transaction; an inner begin would emit 'already a transaction in progress'.

-- ---------------------------------------------------------------------------
-- DRIFT 1: restore the strict (production) tenant-consistency guard
-- ---------------------------------------------------------------------------
create or replace function public.validate_order_tenant_consistency()
returns trigger
language plpgsql
security definer
set search_path to 'public', 'extensions', 'pg_temp'
as $$
begin
  if new.table_id is not null then
    if not exists (
      select 1 from public.tables
      where id = new.table_id and tenant_id = new.tenant_id
    ) then
      raise exception 'CROSS_TENANT_VIOLATION: table % does not belong to tenant %',
        new.table_id, new.tenant_id using errcode = '23503';
    end if;
  end if;

  if new.table_session_id is not null then
    if not exists (
      select 1 from public.table_sessions
      where id = new.table_session_id and tenant_id = new.tenant_id
    ) then
      raise exception 'CROSS_TENANT_VIOLATION: session % does not belong to tenant %',
        new.table_session_id, new.tenant_id using errcode = '23503';
    end if;
  end if;

  if new.check_id is not null then
    if not exists (
      select 1 from public.table_checks
      where id = new.check_id and tenant_id = new.tenant_id
    ) then
      raise exception 'CROSS_TENANT_VIOLATION: check % does not belong to tenant %',
        new.check_id, new.tenant_id using errcode = '23503';
    end if;
  end if;

  return new;
end;
$$;

-- Keep the plural name working for any environment whose trigger still points
-- at it, with the SAME strict semantics (never the weaker variant).
create or replace function public.validate_orders_tenant_consistency()
returns trigger
language plpgsql
security definer
set search_path to 'public', 'extensions', 'pg_temp'
as $$
begin
  return public.validate_order_tenant_consistency();
end;
$$;

revoke execute on function public.validate_order_tenant_consistency() from public, anon, authenticated;
revoke execute on function public.validate_orders_tenant_consistency() from public, anon, authenticated;
grant execute on function public.validate_order_tenant_consistency() to service_role;
grant execute on function public.validate_orders_tenant_consistency() to service_role;

-- Point the trigger at the singular name, matching production.
drop trigger if exists trg_orders_tenant_consistency on public.orders;
create trigger trg_orders_tenant_consistency
  before insert or update of tenant_id, table_id, table_session_id, check_id on public.orders
  for each row execute function public.validate_order_tenant_consistency();

-- ---------------------------------------------------------------------------
-- DRIFT 2: security_logs staff-id synchronization (idempotent re-create)
-- ---------------------------------------------------------------------------
create or replace function public.trg_sync_security_logs_staff_id()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  -- Fill a NULL from the populated twin only; never overwrite a value.
  if new.actor_staff_id is null and new.staff_id is not null then
    new.actor_staff_id := new.staff_id;
  elsif new.staff_id is null and new.actor_staff_id is not null then
    new.staff_id := new.actor_staff_id;
  end if;
  return new;
end;
$$;

revoke execute on function public.trg_sync_security_logs_staff_id() from public, anon, authenticated;
grant execute on function public.trg_sync_security_logs_staff_id() to service_role;

drop trigger if exists trg_sync_security_logs_staff_id on public.security_logs;
create trigger trg_sync_security_logs_staff_id
  before insert or update on public.security_logs
  for each row execute function public.trg_sync_security_logs_staff_id();

