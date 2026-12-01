-- Cover the reported referencing-side FK lookups. Composite tenant-first
-- indexes do not cover an FK whose parent operation filters only by its ID.
-- Skip equivalently covered keys, not just previously used index names.
set local lock_timeout = '5s';
do $$
declare fk record;
begin
  for fk in
    select t.relname as table_name, a.attname as column_name, c.conrelid, a.attnum
    from pg_catalog.pg_constraint c
    join pg_catalog.pg_class t on t.oid=c.conrelid
    join pg_catalog.pg_namespace n on n.oid=t.relnamespace
    join pg_catalog.pg_attribute a on a.attrelid=t.oid and a.attnum=c.conkey[1]
    where n.nspname='public' and c.contype='f' and cardinality(c.conkey)=1
      and c.conname in ('ai_provider_settings_updated_by_fkey','check_payments_location_id_fkey',
        'feature_usage_user_id_fkey','orders_location_id_fkey','subscription_refund_reconciliations_payment_id_fkey',
        'super_admin_audit_logs_admin_id_fkey','support_issues_opened_by_fkey','support_issues_tenant_id_fkey',
        'table_checks_location_id_fkey','tenant_notes_admin_id_fkey')
    order by t.relname, a.attname
  loop
    if not exists (
      select 1 from pg_catalog.pg_index i
      join pg_catalog.pg_class ic on ic.oid=i.indexrelid
      join pg_catalog.pg_am am on am.oid=ic.relam
      where i.indrelid=fk.conrelid and i.indisvalid and i.indisready
        and i.indpred is null and i.indkey[0]=fk.attnum and am.amname='btree'
    ) then
      execute format('create index %I on public.%I (%I)',
        fk.table_name || '_' || fk.column_name || '_fk_idx',fk.table_name,fk.column_name);
    end if;
  end loop;
end;
$$;
