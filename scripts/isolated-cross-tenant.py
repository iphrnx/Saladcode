#!/usr/bin/env python3
"""Authenticated cross-tenant isolation test against the isolated stack.

Logs in as owner A and owner B through real GoTrue, then queries PostgREST with
each user's own JWT. Asserts neither user can read the other tenant's rows.

Run from a container sharing the stack's network namespace:
  docker run --rm --network container:saladcode-acceptance-db \
    -v "$PWD:/w" -v <out>:/out python:3.12-slim python /w/cross-tenant.py
"""
import json
import os
import sys
import urllib.error
import urllib.request

BASE = "http://127.0.0.1:3000"
KONG = "http://127.0.0.1:3000"
AUTH = "http://127.0.0.1:9999"
ANON = "isolated-anon-key"

A = {"email": "owner-a@iso.test", "password": "IsoPass123!",
     "tenant": "a0000000-0000-4000-8000-00000000000a", "label": "A"}
B = {"email": "owner-b@iso.test", "password": "IsoPass123!",
     "tenant": "b0000000-0000-4000-8000-00000000000b", "label": "B"}

results = []


def check(name, ok, detail=""):
    results.append({"test": name, "passed": bool(ok), "detail": detail})
    print(("  PASS  " if ok else "  FAIL  ") + name + (f"   [{detail}]" if detail else ""))


def login(user):
    body = json.dumps({"email": user["email"], "password": user["password"]}).encode()
    req = urllib.request.Request(
        f"{AUTH}/token?grant_type=password", data=body,
        headers={"apikey": ANON, "content-type": "application/json"})
    with urllib.request.urlopen(req, timeout=20) as r:
        return json.load(r)["access_token"]


def rest(path, token):
    req = urllib.request.Request(
        f"{BASE}/{path}",
        headers={"apikey": ANON, "authorization": f"Bearer {token}"})
    try:
        with urllib.request.urlopen(req, timeout=20) as r:
            return r.status, json.load(r)
    except urllib.error.HTTPError as e:
        return e.code, None


def main():
    ta = login(A)
    tb = login(B)
    check("A authenticates", bool(ta))
    check("B authenticates", bool(tb))

    # `tenants` is RLS-enabled with NO policies => default deny for every client.
    # Tenant metadata is served by the bootstrap Edge Function as service_role.
    # So the correct expectation is: an authenticated user sees zero tenant rows.
    for user, tok in ((A, ta), (B, tb)):
        st, rows = rest("tenants?select=id,slug", tok)
        check(f"{user['label']} cannot read tenants directly (default-deny RLS)",
              st == 200 and not rows, f"status={st} rows={len(rows or [])}")

    # A cannot read B's tables/menu by direct id filter
    for user, tok, other in ((A, ta, B), (B, tb, A)):
        st, rows = rest(f"tables?select=id&tenant_id=eq.{other['tenant']}", tok)
        check(f"{user['label']} cannot read {other['label']}'s tables",
              st == 200 and not rows, f"status={st} rows={len(rows or [])}")

        st2, rows2 = rest(f"menu_items?select=id&tenant_id=eq.{other['tenant']}", tok)
        check(f"{user['label']} cannot read {other['label']}'s menu",
              st2 == 200 and not rows2, f"status={st2} rows={len(rows2 or [])}")

    # A cannot read B's orders or payments
    for user, tok, other in ((A, ta, B), (B, tb, A)):
        st, rows = rest(f"orders?select=id&tenant_id=eq.{other['tenant']}", tok)
        check(f"{user['label']} cannot read {other['label']}'s orders",
              st == 200 and not rows, f"status={st} rows={len(rows or [])}")
        st2, rows2 = rest(f"check_payments?select=id&tenant_id=eq.{other['tenant']}", tok)
        check(f"{user['label']} cannot read {other['label']}'s payments",
              st2 == 200 and not rows2, f"status={st2} rows={len(rows2 or [])}")

    # anon sees nothing at all
    req = urllib.request.Request(f"{BASE}/orders?select=id",
                                 headers={"apikey": ANON})
    try:
        with urllib.request.urlopen(req, timeout=20) as r:
            st, body = r.status, json.load(r)
    except urllib.error.HTTPError as e:
        st, body = e.code, None
    check("anon sees no orders", st == 200 and not body, f"status={st}")

    passed = sum(1 for r in results if r["passed"])
    print(f"\nCROSS-TENANT: {len(results)} checks  PASS={passed}  FAIL={len(results)-passed}")
    out = os.environ.get("OUT", "/out/cross-tenant.json")
    try:
        json.dump(results, open(out, "w"), indent=1)
    except OSError:
        pass
    return 0 if passed == len(results) else 1


if __name__ == "__main__":
    sys.exit(main())
