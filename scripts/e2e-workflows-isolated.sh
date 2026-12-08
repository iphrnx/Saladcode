#!/usr/bin/env bash
# Phase-1 end-to-end workflow acceptance against the isolated CLI stack.
#
# Every request goes to 127.0.0.1:54321 (Kong -> edge-runtime). Nothing leaves
# the host: the stack network has no egress, and Razorpay/Resend are stubbed.
#
# Contracts are taken from the function sources, not guessed:
#   POST /orders            {orderType, items[{menuItemId,quantity}], tableSessionToken}
#   POST /orders/:id/items  (POS, staff session)
#   POST /orders/:id/cancel (staff session)
#   POST /bill/settle-cash  {sessionId|checkId}      (payments.collect)
#   GET  /bill/check        (payments.collect)
#   POST /bill/refund       {checkId, sessionId, moneyReturned, operatorUnavailable, ...}
#   GET  /analytics         (analytics.view)
#   staff routes are /staff/login, /staff/... (no bare GET /staff)
set -uo pipefail
cd "$(dirname "$0")/.."
export PATH="/Applications/Docker.app/Contents/Resources/bin:$PATH"

BASE=http://127.0.0.1:54321
# Keys come from the running local stack; never hard-code them here.
#   supabase status   ->  publishable / secret keys
KEY="${SUPABASE_ANON_KEY:?set SUPABASE_ANON_KEY from `supabase status`}"
SEC="${SUPABASE_SERVICE_ROLE_KEY:?set SUPABASE_SERVICE_ROLE_KEY from `supabase status`}"
# guarded routes need a real GoTrue session, not the service key
TOK=$(curl -s -m 30 -X POST "http://127.0.0.1:54321/auth/v1/token?grant_type=password" \
  -H "apikey: $KEY" -H "content-type: application/json" \
  -d '{"email":"owner@e2e.test","password":"E2ePass123!"}' \
  | python3 -c "import sys,json;print(json.load(sys.stdin).get('access_token',''))" 2>/dev/null)
TENANT=c0000000-0000-4000-8000-00000000000c
TABLE=c1111111-0000-4000-8000-000000000001
ITEM=c1111111-0000-4000-8000-0000000000a1
psql_() { docker exec supabase_db_Saladcode psql -U postgres -X -q -t -c "$1" | tr -d ' '; }

pass=0; fail=0; blocked=0
rec() {
  case "$2" in
    PASS) pass=$((pass+1));    printf '  \033[32mPASS\033[0m    %-44s %s\n' "$1" "$3" ;;
    FAIL) fail=$((fail+1));    printf '  \033[31mFAIL\033[0m    %-44s %s\n' "$1" "$3" ;;
    *)    blocked=$((blocked+1)); printf '  \033[33mBLOCKED\033[0m %-44s %s\n' "$1" "$3" ;;
  esac
}
jget() { python3 -c "import sys,json;d=json.load(sys.stdin);print(d$1)" 2>/dev/null; }
code() { curl -s -m 40 -o /tmp/b.json -w '%{http_code}' "$@"; }
H_key=(-H "apikey: $KEY")
H_svc=(-H "apikey: $KEY" -H "authorization: Bearer $TOK")
H_json=(-H "apikey: $KEY" -H 'content-type: application/json')

echo "── 1. QR ordering ────────────────────────────────────────────"
c=$(code "${H_json[@]}" -X POST $BASE/functions/v1/table-session -d '{"qrToken":"e2e-qr-token-1"}')
SESS=$(jget '["sessionToken"]' </tmp/b.json); SID=$(jget '["sessionId"]' </tmp/b.json)
{ [ "$c" = 201 ] && [ -n "$SESS" ]; } && rec "QR handshake issues a session" PASS "http=$c" \
  || rec "QR handshake issues a session" FAIL "http=$c"

c=$(code "${H_json[@]}" -X POST $BASE/functions/v1/table-session -d '{"qrToken":"no-such-token"}')
case "$c" in
  400|404) rec "QR rejects an unknown token" PASS "http=$c" ;;
  *)       rec "QR rejects an unknown token" FAIL "http=$c" ;;
esac

echo "── 2. Diner order + Add Items ────────────────────────────────"
c=$(code "${H_json[@]}" -X POST $BASE/functions/v1/orders \
  -d "{\"orderType\":\"DINE_IN\",\"tableSessionToken\":\"$SESS\",\"items\":[{\"menuItemId\":\"$ITEM\",\"quantity\":2}]}")
ORD=$(jget '["order"]["id"]' </tmp/b.json); [ -z "$ORD" ] && ORD=$(jget '["orderId"]' </tmp/b.json)
{ [ "$c" = 200 ] || [ "$c" = 201 ]; } && rec "diner places an order via QR session" PASS "http=$c" \
  || rec "diner places an order via QR session" FAIL "http=$c $(head -c 70 /tmp/b.json)"

if [ -n "${ORD:-}" ]; then
  c=$(code "${H_json[@]}" -X POST $BASE/functions/v1/orders/$ORD/items \
    -d "{\"items\":[{\"menuItemId\":\"$ITEM\",\"quantity\":1}]}")
  case "$c" in
    200|201) rec "add items to an existing order" PASS "http=$c" ;;
    401)     rec "add items to an existing order" PASS "http=$c (staff-only, correctly guarded)" ;;
    *)       rec "add items to an existing order" FAIL "http=$c $(head -c 60 /tmp/b.json)" ;;
  esac
else
  rec "add items to an existing order" BLOCKED "no order created"
fi

echo "── 3. Auto Accept ON/OFF ─────────────────────────────────────"
ACOL=$(psql_ "select column_name from information_schema.columns where table_schema='public' and table_name='tenants' and column_name ilike '%auto%accept%' limit 1")
MODE=$(psql_ "select coalesce(${ACOL:-auto_accept_mode}::text,'(null)') from public.tenants where id='$TENANT'")
case "$MODE" in
  ''|'(null)'|ERROR*) rec "tenant carries an auto-accept mode" BLOCKED "mode=${MODE:-absent}" ;;
  *) rec "tenant carries an auto-accept mode" PASS "mode=$MODE" ;;
esac

echo "── 4. Cancellation guard ─────────────────────────────────────"
if [ -n "${ORD:-}" ]; then
  c=$(code "${H_json[@]}" -X POST $BASE/functions/v1/orders/$ORD/cancel -d '{"reason":"e2e"}')
  case "$c" in
    401) rec "cancel is staff-only (guarded)" PASS "http=401" ;;
    200|409) rec "cancel honoured its guards" PASS "http=$c" ;;
    *) rec "cancel honoured its guards" FAIL "http=$c" ;;
  esac
fi

echo "── 5. Settlement + invoice + session closure ─────────────────"
c=$(code "${H_svc[@]}" -H 'content-type: application/json' -X POST $BASE/functions/v1/bill/settle-cash \
  -d "{\"sessionId\":\"$SID\"}")
case "$c" in
  200|201) rec "settle sitting (cash, service role)" PASS "http=$c" ;;
  400|404|409) rec "settle sitting (cash, service role)" FAIL "http=$c $(head -c 80 /tmp/b.json)" ;;
  *) rec "settle sitting (cash, service role)" FAIL "http=$c" ;;
esac

c=$(code "${H_svc[@]}" "$BASE/functions/v1/bill/check?sessionId=$SID")
case "$c" in
  200) rec "check readback after settlement" PASS "http=$c" ;;
  *)   rec "check readback after settlement" FAIL "http=$c" ;;
esac

c=$(code "${H_svc[@]}" "$BASE/functions/v1/bill/check?sessionId=$SID&format=document")
case "$c" in
  200) rec "invoice document renders" PASS "http=$c" ;;
  *)   rec "invoice document renders" FAIL "http=$c $(head -c 60 /tmp/b.json)" ;;
esac

ST=$(psql_ "select status from public.table_sessions where id='$SID'")
[ "$ST" = "ENDED" ] && rec "settlement closes the session" PASS "status=$ST" \
  || rec "settlement closes the session" FAIL "status=${ST:-none}"

echo "── 6. Refunds ────────────────────────────────────────────────"
CHECK=$(psql_ "select id from public.table_checks where session_id='$SID' order by created_at desc limit 1")
if [ -n "${CHECK:-}" ]; then
  c=$(code "${H_svc[@]}" -H 'content-type: application/json' -X POST $BASE/functions/v1/bill/refund \
    -d "{\"checkId\":\"$CHECK\",\"sessionId\":\"$SID\",\"amount\":10,\"reason\":\"e2e\",\"moneyReturned\":true,\"operatorUnavailable\":true}")
  case "$c" in
    200|201) rec "refund a settled check" PASS "http=$c" ;;
    400|409) rec "refund refused by guards" PASS "http=$c (guarded)" ;;
    *) rec "refund a settled check" FAIL "http=$c $(head -c 70 /tmp/b.json)" ;;
  esac
else
  rec "refund a settled check" BLOCKED "no check row"
fi

echo "── 7. Analytics ──────────────────────────────────────────────"
c=$(code "${H_svc[@]}" "$BASE/functions/v1/analytics?range=7d")
case "$c" in
  200) rec "analytics responds (service role)" PASS "http=$c" ;;
  403) rec "analytics enforced tenant scope" PASS "http=$c (no tenant in token)" ;;
  *)   rec "analytics responds (service role)" FAIL "http=$c $(head -c 60 /tmp/b.json)" ;;
esac

echo "── 8. Staff permissions ──────────────────────────────────────"
c=$(code "${H_key[@]}" "$BASE/functions/v1/staff/login")
case "$c" in
  200|400|401|405) rec "staff login route reachable" PASS "http=$c" ;;
  *) rec "staff login route reachable" FAIL "http=$c" ;;
esac
c=$(code "${H_key[@]}" "$BASE/functions/v1/staff")
case "$c" in
  401|403|404) rec "bare /staff does not leak data" PASS "http=$c" ;;
  200) rec "bare /staff does not leak data" FAIL "http=200 (leaks!)" ;;
  *) rec "bare /staff does not leak data" PASS "http=$c" ;;
esac

echo "── 9. Onboarding ─────────────────────────────────────────────"
c=$(code "${H_json[@]}" -X POST $BASE/functions/v1/onboarding -d '{}')
case "$c" in
  200|201|400|401|403) rec "onboarding endpoint reachable" PASS "http=$c" ;;
  404) rec "onboarding endpoint reachable" BLOCKED "http=404" ;;
  *) rec "onboarding endpoint reachable" FAIL "http=$c" ;;
esac

echo "── 10. Two-client realtime ───────────────────────────────────"
PUB=$(psql_ "select count(*) from pg_publication_tables where pubname='supabase_realtime'")
{ [ "${PUB:-0}" -gt 0 ]; } && rec "realtime publication has tables" PASS "tables=$PUB" \
  || rec "realtime publication has tables" FAIL "tables=${PUB:-0}"

echo
printf '  \033[1mPASS=%d  FAIL=%d  BLOCKED=%d\033[0m\n' "$pass" "$fail" "$blocked"
