# PR #21: backend rollout and MVP acceptance gates

**NO-GO.** This plan is not approval to merge, migrate or deploy. The only production target is Saladcode (`jeuixphibaasbxgaexfg`); the separate The Salad project is not a staging environment. Hosted staging verification is outstanding.

## Verified baseline (2026-11-30)

- Audited PR #21 starting at `b42a9be` (includes invoice/refund backend `7a12831`). Do not assume the separate launch-blockers branch is part of this PR.
- Saladcode reports `ACTIVE_HEALTHY`. The live frontend returned HTTP 200; this is not authenticated compatibility evidence. No Saladcode Supabase branch was present. A usable backup/PITR window and authorized operator restore access remain unverified.
- 54 of 58 migration versions are recorded. No production-only migration IDs were observed. Apply only these versions, in order, **after explicit approval and all gates below**:
  1. `20261128000003_refund_reconciliation_resolution.sql`
  2. `20261128112043_launch_event_and_reversal_integrity.sql`
  3. `20261129093219_immutable_restaurant_invoice_identity.sql`
  4. `20261129093222_confirmed_restaurant_check_refunds.sql`
- All 26 deployed Edge bundles were retrieved and checked against repository files, including bundled shared modules. All have gateway `verify_jwt=false`; keep the existing setting and test app-level authorization. Fifteen differ: `analytics`, `auth`, `bill`, `bootstrap`, `menu`, `onboarding`, `orders`, `qr`, `razorpay-webhook`, `security`, `settings`, `staff`, `subscriptions`, `super-admin`, `table-session`. This is an inventory, not approval to redeploy all 15.
- Candidate release scope: `bill` (production v12) and `analytics` (v6), each with the exact transitive source from the approved revision. Compared with production, Bill also differs in `_shared/realtime.ts` and `_shared/realtime-payload.ts`; Analytics differs in `_shared/billing.ts`. Do not spread those changes to other functions implicitly. Before approving scope, validate the mixed deployment against live counterparts (`orders` v13, `bootstrap` v8, `table-session` v13 and billing/webhook paths); if incompatible, stop for explicit approval of the corrected scope.

## Rollout and recovery

1. Pin the reviewed commit and record current function versions/source hashes, gateway settings, current Worker version, migration IDs, database health and baseline totals/invariants. Confirm a recent usable recovery point with acceptable recovery-point and downtime targets, and record who can restore. On isolated staging, rehearse restoration, confirm invoice and refund integrity, and exercise the exact mixed deployment with the **currently deployed frontend version** before testing the new frontend. HTTP reachability and additive response fields alone do not prove compatibility.
2. Following separate approval, apply the four migrations in sequence using the versioned deployment mechanism. Recheck recorded versions and live objects after each; stop at any error or drift. Verify RLS, service-only refund grants, unique check/payment/attempt/external reference constraints, invoice snapshots on new invoices and preservation of legacy invoices. Confirm existing order/payment/session counts and financial integrity without mutating genuine records; use bounded comparisons and account for concurrent legitimate writes.
3. Deploy only signed-off function bundles after schema verification. Keep secrets and JWT settings unchanged, then compare served versions, schemas, source hashes and auth/tenant behavior with the expected release. Do not release the frontend until compatibility is verified. Production smoke tests must be read-only or use an explicitly approved isolated synthetic tenant, with no transfers or changes to genuine restaurant data. Run the full matrix below on staging, not on production.
4. If schema, compatibility, financial invariants or error rates fail, stop immediately. Use the last verified compatible function artifacts for a code rollback where approved and safe; do not drop ledger objects or reset production. Before any database recovery, preserve subsequent confirmed invoices/refunds and reconcile provider activity and concurrent writes. Restore to an isolated target first where possible; a production restore requires separate approval and a downtime/data-loss decision.

## Hosted acceptance checklist — not yet run

Use a dedicated staging project, two synthetic restaurants with distinguishable data, separate role/device sessions, test inboxes and Razorpay test credentials only. Record revision, staging refs, timestamps, expected/actual outcomes, and sanitized evidence.

| Area | Required evidence |
| --- | --- |
| Registration and access | Register, verify and onboard; owner invites staff; manager, cashier, kitchen and waiter see only authorized modules. Direct requests are also denied where appropriate; tenant B cannot see or mutate A's orders, checks, invoices, analytics or refund state. |
| Menu and QR | Publish changes and scan a table QR on another device; prices, portions and availability match. A second party on the same table has a separate named session/check; verify Takeaway and Delivery separately. |
| Kitchen | Add Items to one active sitting, assert a separate order/KOT and unchanged sibling; prepare, mark ready and serve; verify status and counts on both devices. Cancelling one ticket removes it from the active amount without changing siblings. |
| Checkout | Verify Complete & Pay remains unavailable while unserved. For Cash, UPI and Card with synthetic settlement, cover drops before and after commit, retry the original attempt and verify one payment, invoice and closed session. Verify the old frontend still opens the correct check after the backend rollout. |
| Documents | Compare issued invoice, reprint and PDF after changing seller settings; verify physical 58/80 mm printers, long item names, currency, tax, paper width and legibility. Keep refund receipt separate from the original invoice; do not represent reporting adjustments as a GST credit note. |
| Refunds | Drop reserve/confirm responses, close/reload, then resume as the original authorized operator. Confirm one ledger entry and receipt; another actor never receives the attempt key. Confirm both devices converge. If the original operator cannot resume, reconcile the original tender with an operator; never automatically retry money movement, expire a reservation or transfer ownership. |
| Analytics and CSV | Reconcile gross sale, the confirmed refund in its return period, refund GST adjustment, tender collections/refunds/net and CSV with the underlying ledger. Test both date boundaries, locations and pending/external returns; pending and cross-tenant data must not be counted. |
| SaaS | Test trial, subscription purchase, failure/retry, duplicate/out-of-order verified webhooks, cancellation and refund reconciliation using Razorpay test mode and known test tenants. Distinguish SaaS refunds from restaurant refunds. |
