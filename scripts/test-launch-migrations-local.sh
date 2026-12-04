#!/usr/bin/env bash
# Disposable, network-isolated migration rehearsal. Requires Docker and the
# pinned local Supabase images; never accepts an external database URL.
set -euo pipefail
cd "$(dirname "$0")/.."
mode=${1:-fresh}
[[ "$mode" == fresh || "$mode" == upgrade ]] || { echo 'Usage: bash scripts/test-launch-migrations-local.sh [fresh|upgrade]' >&2; exit 2; }
prefix="saladcode-launch-$mode-$$"
db="$prefix-db"; auth="$prefix-auth"; storage="$prefix-storage"; rest="$prefix-rest"
trap 'docker rm -fv "$rest" "$storage" "$auth" "$db" >/dev/null 2>&1 || true' EXIT
for image in postgres:17.11.0.018 gotrue:v2.198.0 storage-api:v1.98.0; do
  docker image inspect "public.ecr.aws/supabase/$image" >/dev/null
done
docker run --pull never -d --rm --name "$db" --network none \
  -e POSTGRES_PASSWORD=isolated-local-only public.ecr.aws/supabase/postgres:17.11.0.018 >/dev/null
sql() { docker exec -i "$db" psql -U postgres -X -v ON_ERROR_STOP=1 "$@"; }
wait_for() {
  for ((i=0;i<45;i++)); do
    if sql -Atc "$1" 2>/dev/null | grep -qx t; then return 0; fi
    sleep 1
  done
  docker logs --tail 8 "$auth" 2>&1 || true
  docker logs --tail 8 "$storage" 2>&1 || true
  return 1
}
for ((i=0;i<45;i++)); do
  if docker exec "$db" pg_isready -h 127.0.0.1 -U postgres >/dev/null 2>&1; then break; fi
  sleep 1
done
docker exec "$db" pg_isready -h 127.0.0.1 -U postgres
wait_for "select exists (select 1 from pg_roles where rolname='supabase_storage_admin')"
docker run --pull never -d --name "$auth" --network "container:$db" \
  -e GOTRUE_DB_DRIVER=postgres -e GOTRUE_DB_DATABASE_URL=postgres://supabase_auth_admin:isolated-local-only@127.0.0.1:5432/postgres \
  -e GOTRUE_SITE_URL=http://localhost -e API_EXTERNAL_URL=http://localhost \
  -e GOTRUE_JWT_SECRET=isolated-local-only-jwt-not-for-production -e GOTRUE_API_HOST=127.0.0.1 -e GOTRUE_API_PORT=9999 \
  public.ecr.aws/supabase/gotrue:v2.198.0 >/dev/null
docker run --pull never -d --rm --name "$storage" --network "container:$db" \
  -e DATABASE_URL=postgres://supabase_storage_admin:isolated-local-only@127.0.0.1:5432/postgres \
  -e PGRST_JWT_SECRET=isolated-local-only-jwt-not-for-production -e ANON_KEY=isolated-anon -e SERVICE_KEY=isolated-service \
  -e POSTGREST_URL=http://localhost:3000 -e STORAGE_BACKEND=file -e FILE_STORAGE_BACKEND_PATH=/tmp/isolated-data \
  -e TENANT_ID=stub -e REGION=local -e GLOBAL_S3_BUCKET=stub -e FILE_SIZE_LIMIT=52428800 \
  public.ecr.aws/supabase/storage-api:v1.98.0 >/dev/null
wait_for "select to_regclass('auth.sessions') is not null and to_regclass('storage.buckets') is not null"
sql -qc 'create schema if not exists supabase_migrations; create table if not exists supabase_migrations.schema_migrations (version text primary key, statements text[], name text);'
dupes=$(find supabase/migrations -name '*.sql' -exec basename '{}' \; | cut -d_ -f1 | sort | uniq -d)
[[ -z "$dupes" ]] || { echo "Duplicate migration versions: $dupes" >&2; exit 1; }
for migration in supabase/migrations/*.sql; do
  if [[ "$mode" == upgrade && "${migration##*/}" == 20261128000003_* ]]; then
    sql -qc "insert into public.tenants (id,name,slug) values ('00000000-0000-4000-8000-000000000031','Upgrade sentinel','upgrade-sentinel'); insert into public.subscription_payments (tenant_id,amount,status,razorpay_payment_id) values ('00000000-0000-4000-8000-000000000031',100,'succeeded','pay_upgrade_sentinel');"
    sql -q <<'SQL'
insert into public.tables(id,tenant_id,name,qr_token) values
  ('00000000-0000-4000-8000-000000000032','00000000-0000-4000-8000-000000000031','Legacy table','legacy-invoice-fixture');
insert into public.table_sessions (id,tenant_id,table_id,status) values
  ('00000000-0000-4000-8000-000000000033','00000000-0000-4000-8000-000000000031','00000000-0000-4000-8000-000000000032','ENDED');
insert into public.table_checks (id,tenant_id,table_id,session_id,status,invoice_number,invoice_date,closed_at,subtotal,tax,total,paid_total) values
  ('00000000-0000-4000-8000-000000000034','00000000-0000-4000-8000-000000000031','00000000-0000-4000-8000-000000000032','00000000-0000-4000-8000-000000000033','PAID','LEGACY-INVOICE-01','2026-11-28T00:00:00Z','2026-11-28T00:00:00Z',95,5,100,100);
insert into public.check_payments (tenant_id,check_id,amount,method,idempotency_key) values
  ('00000000-0000-4000-8000-000000000031','00000000-0000-4000-8000-000000000034',100,'CASH','legacy-invoice-fixture');
SQL
  fi
  echo "APPLY ${migration##*/}"
  sql -q -1 < "$migration"
done
echo 'SEED'
sql -q -1 < supabase/seed.sql
sql -Atc "select (select count(*) from public.tables where tenant_id='a0000000-0000-0000-0000-000000000001') = 4 and (select count(*) from public.menu_items where tenant_id='a0000000-0000-0000-0000-000000000001') = 4 and to_regclass('public.reservations') is null" | grep -qx t
if [[ "$mode" == upgrade ]]; then
  sql -Atc "select (select amount from public.subscription_payments where razorpay_payment_id='pay_upgrade_sentinel') = 100" | grep -qx t
  sql -Atc "select invoice_identity is null and invoice_number='LEGACY-INVOICE-01' and invoice_date='2026-11-28T00:00:00Z' and subtotal=95 and tax=5 and total=100 and paid_total=100 from public.table_checks where id='00000000-0000-4000-8000-000000000034'" | grep -qx t
  sql -Atc "select count(*)=1 and sum(amount)=100 from public.check_payments where check_id='00000000-0000-4000-8000-000000000034' and status='SUCCEEDED'" | grep -qx t
  echo 'PASS legacy issued invoice and original payment preserved; no historical snapshot backfill'
fi
sql -Atc "select not has_table_privilege('anon','public.restaurant_check_refunds','SELECT') and not has_table_privilege('authenticated','public.restaurant_check_refunds','SELECT') and not has_function_privilege('authenticated','public.record_restaurant_check_refund(uuid,uuid,uuid,uuid,uuid,text,text,text,timestamptz,text)','EXECUTE') and not has_function_privilege('anon','public.record_restaurant_check_refund(uuid,uuid,uuid,uuid,uuid,text,text,text,timestamptz,text)','EXECUTE')" | grep -qx t
sql < scripts/test-launch-integrity.sql
sql < scripts/test-local-ordering.sql
sql < scripts/test-local-lifecycle.sql
sql < scripts/test-mvp-access-control.sql
sql < scripts/test-kot-service.sql
sql < scripts/test-launch-transitions.sql
if [[ "${TEST_ENDED_CHECK_RETRY:-0}" == 1 ]]; then
  docker run --pull never -d --rm --name "$rest" --network "container:$db" \
    -e PGRST_DB_URI=postgres://postgres:isolated-local-only@127.0.0.1:5432/postgres \
    -e PGRST_DB_SCHEMAS=public -e PGRST_DB_ANON_ROLE=anon \
    -e PGRST_JWT_SECRET=ended-check-test-local-only-not-a-production-secret \
    -e PGRST_SERVER_HOST=127.0.0.1 \
    public.ecr.aws/supabase/postgrest:v14.18 >/dev/null
  for ((i=0;i<30;i++)); do
    if docker exec "$db" curl -fs -o /dev/null http://127.0.0.1:3000/; then break; fi
    sleep 1
  done
  ./node_modules/.bin/tsx scripts/test-ended-check-retry-integration.mts "$db"
fi
echo "PASS $mode migration and seed rehearsal"
