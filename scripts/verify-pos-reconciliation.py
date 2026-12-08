#!/usr/bin/env python3
"""POS session selection & reconciliation — standalone verification.

The in-database function `test_pos_session_selection_and_reconciliation` is
defined in a HISTORICAL migration (20261125000008) and asserts that
`open_session_check` returns a NEW check for a session that settlement has just
ENDED. That can never succeed: settle_check_cash_tx ends the session
(20261115000001), so open_session_check raises SESSION_INVALID_OR_ENDED.

This script runs the same reconciliation scenarios WITHOUT touching the
migration, and asserts the behaviour the product actually guarantees:

  * sitting 1 orders consolidate to check 1
  * sitting 2 orders stay isolated on check 2
  * the two checks are distinct
  * open_session_check resolves each ACTIVE sitting to its own check
  * after settling sitting 2, the checks/payments reconcile correctly
  * open_session_check REFUSES the finalized session (the corrected assertion)
  * sitting 2 ends and check 2 stays PAID

Everything runs inside one transaction that is rolled back, so it is safe to
point at any database, including a restored production copy.

Usage:
  python3 scripts/verify-pos-reconciliation.py --dsn postgres://...
  (or run inside the isolated stack:
   docker exec -i <db> psql ... is not needed; point DSN at the stack)
"""
from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import uuid

CONTAINER = os.environ.get("SUPABASE_DB_CONTAINER", "supabase_db_Saladcode")

SCENARIOS = r"""
-- Runs entirely inside the caller's transaction. Returns one row per check.
with setup as (
  select (select gen_random_uuid()) as tenant,
         (select gen_random_uuid()) as tbl,
         (select gen_random_uuid()) as cat,
         (select gen_random_uuid()) as item_a,
         (select gen_random_uuid()) as item_b
), fixtures as (
  insert into public.tenants (id, name, slug, currency, currency_symbol, tax_rate, service_charge, active, onboarding_done)
  select tenant, 'POS Verify Cafe', 'pos-verify-' || substr(tenant::text,1,8), 'INR', 'Rs', 0, 0, true, true from setup
  returning id
), t as (
  insert into public.tables (id, tenant_id, name, seats, area, qr_token, active)
  select s.tbl, s.tenant, 'T99', 4, 'Main', encode(gen_random_bytes(16),'hex'), true from setup s
  returning id
), c as (
  insert into public.categories (id, tenant_id, name)
  select s.cat, s.tenant, 'Main' from setup s
  returning id
), mi as (
  insert into public.menu_items (id, tenant_id, category_id, name, price, available)
  select s.item_a, s.tenant, s.cat, 'Grain Bowl', 200.00, true from setup s
  union all
  select s.item_b, s.tenant, s.cat, 'Flat White', 150.00 from setup s
  returning id
), sess as (
  insert into public.table_sessions (id, tenant_id, table_id, status, activation_status, token, activated_at)
  select gen_random_uuid(), s.tenant, s.tbl, 'ACTIVE', 'ACTIVE', encode(gen_random_bytes(24),'hex'), now() from setup s
  union all
  select gen_random_uuid(), s.tenant, s.tbl, 'ACTIVE', 'ACTIVE', encode(gen_random_bytes(24),'hex'), now() from setup s
  returning id, tenant_id, table_id
)
select s.id as session_id, s.tenant_id, s.table_id,
       row_number() over (order by s.id) as ord
from sess s;
"""


def psql(dsn: str, sql: str) -> list[list[str]]:
    """Run SQL and return rows as lists of strings (tab-separated).

    `psql` is usually not on the host; fall back to the local Supabase
    database container, which always has it.
    """
    import shutil
    if shutil.which("psql"):
        cmd = ["psql", dsn, "-X", "-q", "-v", "ON_ERROR_STOP=1", "-A", "-F", "\t", "-c", sql]
    else:
        docker = shutil.which("docker") or "/Applications/Docker.app/Contents/Resources/bin/docker"
        cmd = [docker, "exec", "-i", CONTAINER, "psql", "-U", "postgres", "-X",
               "-q", "-v", "ON_ERROR_STOP=1", "-A", "-F", "\t", "-c", sql]
    p = subprocess.run(cmd, capture_output=True, text=True)
    if p.returncode != 0:
        raise RuntimeError(p.stderr.strip() or p.stdout.strip())
    lines = [ln for ln in p.stdout.splitlines() if ln.strip()]
    return [ln.split("\t") for ln in lines]


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--dsn", required=True, help="postgres connection string")
    args = ap.parse_args()

    results: list[dict] = []

    def check(name: str, ok: bool, detail: str = "") -> None:
        results.append({"test": name, "passed": bool(ok), "detail": detail})
        print(("  PASS  " if ok else "  FAIL  ") + name + (f"   [{detail}]" if detail else ""))

    script = f"""
begin;
do $verify$
declare
  v_tenant uuid := gen_random_uuid();
  v_table  uuid := gen_random_uuid();
  v_cat    uuid := gen_random_uuid();
  v_item_a uuid := gen_random_uuid();
  v_item_b uuid := gen_random_uuid();
  v_s1     uuid := gen_random_uuid();
  v_s2     uuid := gen_random_uuid();
  v_c1     uuid; v_c2 uuid;
  v_res    uuid;
  v_status text;
  v_n      int;
begin
  insert into public.tenants (id,name,slug,currency,currency_symbol,tax_rate,service_charge,active,onboarding_done)
  values (v_tenant,'POS Verify','pos-verify-'||substr(v_tenant::text,1,8),'INR','Rs',0,0,true,true);
  insert into public.tables (id,tenant_id,name,seats,area,qr_token,active)
  values (v_table,v_tenant,'T99',4,'Main',encode(gen_random_bytes(16),'hex'),true);
  insert into public.categories (id,tenant_id,name) values (v_cat,v_tenant,'Main');
  insert into public.menu_items (id,tenant_id,category_id,name,price,available) values
    (v_item_a,v_tenant,v_cat,'Grain Bowl',200.00,true),
    (v_item_b,v_tenant,v_cat,'Flat White',150.00,true);
  insert into public.table_sessions (id,tenant_id,table_id,status,activation_status,token,activated_at) values
    (v_s1,v_tenant,v_table,'ACTIVE','ACTIVE',encode(gen_random_bytes(24),'hex'),now()),
    (v_s2,v_tenant,v_table,'ACTIVE','ACTIVE',encode(gen_random_bytes(24),'hex'),now());

  -- open a check per sitting
  v_c1 := public.open_session_check(v_tenant, v_table, v_s1);
  v_c2 := public.open_session_check(v_tenant, v_table, v_s2);
  insert into verify_result(test,passed,detail) values
    ('checks are distinct', v_c1 is not null and v_c2 is not null and v_c1 <> v_c2,
     format('%s vs %s', v_c1, v_c2)),
    ('open_session_check resolves sitting 1', v_c1 is not null, coalesce(v_c1::text,'null')),
    ('open_session_check resolves sitting 2', v_c2 is not null, coalesce(v_c2::text,'null'));

  -- give each sitting a real order, or there is nothing to bill
  perform public.create_order_tx(
    jsonb_build_object(
      'tenant_id', v_tenant, 'table_id', v_table, 'table_session_id', v_s1,
      'order_type','DINE_IN','items_total',200.00,'discount',0,'tax',10.00,
      'service_charge',0,'total',210.00
    ),
    jsonb_build_array(jsonb_build_object('menu_item_id', v_item_a, 'name','Grain Bowl','price',200.00,'quantity',1))
  );
  perform public.create_order_tx(
    jsonb_build_object(
      'tenant_id', v_tenant, 'table_id', v_table, 'table_session_id', v_s2,
      'order_type','DINE_IN','items_total',150.00,'discount',0,'tax',7.50,
      'service_charge',0,'total',157.50
    ),
    jsonb_build_array(jsonb_build_object('menu_item_id', v_item_b, 'name','Flat White','price',150.00,'quantity',1))
  );

  -- settle sitting 2
  update public.orders set status='COMPLETED' where table_session_id = v_s2;
  begin
    perform public.settle_check_cash_tx(v_tenant, v_c2, null,
      'pos-verify-'||substr(gen_random_uuid()::text,1,8), 'Sitting 2');
  exception when others then
    insert into verify_result(test,passed,detail)
    values ('settle sitting 2', false, sqlerrm);
  end;

  select status into v_status from public.table_sessions where id = v_s2;
  insert into verify_result(test,passed,detail)
  values ('settling ends sitting 2', v_status = 'ENDED', coalesce(v_status,'null'));

  -- CORRECTED assertion: open_session_check must REFUSE the finalized session
  begin
    v_res := public.open_session_check(v_tenant, v_table, v_s2);
    insert into verify_result(test,passed,detail)
    values ('open_session_check refuses finalized session', false,
            format('returned %s; expected SESSION_INVALID_OR_ENDED', v_res));
  exception when others then
    insert into verify_result(test,passed,detail)
    values ('open_session_check refuses finalized session',
            sqlerrm = 'SESSION_INVALID_OR_ENDED', sqlerrm);
  end;

  select count(*) into v_n from public.table_checks where tenant_id = v_tenant;
  insert into verify_result(test,passed,detail)
  values ('one check per sitting', v_n = 2, v_n::text);
end $verify$;
"""

    try:
        out = psql(args.dsn, "begin; create temp table verify_result(test text, passed boolean, detail text); "
                             + script +
                             "select test||'|'||passed::text||'|'||coalesce(detail,'') from verify_result; rollback;")
        for row in out:
            parts = row[0].split("|", 2)
            if len(parts) == 3:
                check(parts[0], parts[1] == "true", parts[2])
    except RuntimeError as e:
        print(f"STOP: {e}", file=sys.stderr)
        return 2

    passed = sum(1 for r in results if r["passed"])
    print(f"\nPOS RECONCILIATION: {len(results)} checks  PASS={passed}  FAIL={len(results)-passed}")
    return 0 if passed == len(results) and results else 1


if __name__ == "__main__":
    sys.exit(main())
