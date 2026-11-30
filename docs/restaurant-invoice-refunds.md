# Restaurant invoice identity and full refunds

## Baseline and rollout order

The read-only Saladcode audit found 54 of 56 repository migrations on production. The deployed Orders, Bill and Bootstrap bundles differed from the intended repository versions, including entrypoint changes. This patch changes Bill and Analytics only. Orders and Bootstrap still need a separate deployment-parity review. The MVP readiness fixes (`08b960b`, merged via PR #19 into `cff969a`) are inherited; they did not implement either of these two features.

1. `20261128000003_refund_reconciliation_resolution.sql` extends existing SaaS refund reconciliation for unmatched provider refund records. It depends on the reconciliation table and atomic audit in `20261128000001`. It is a missing baseline migration, not a SaaS change in this patch.
2. `20261128112043_launch_event_and_reversal_integrity.sql` fences stale subscription webhook attempts, stamps actual restaurant reversal times and adds independent-sitting ordering/closure guards. It builds on the existing webhook ledger, payment and order ledgers, and independent sessions. The new restaurant refund RPC uses its `check_payments.reversed_at` column.
3. `20261129093219_immutable_restaurant_invoice_identity.sql` captures the seller identity when a check first receives a paid invoice. The configured tenant address is the existing Bill identity source; a location's operating address is not assumed to be its registered address. Unset GSTIN or FSSAI stays unset. Older invoices retain null snapshots and their existing reprint path.
4. `20261129093222_confirmed_restaurant_check_refunds.sql` adds the restaurant refund ledger and its service-only RPC. Each eligible check/payment permits one full refund. Original invoices, payments, orders and sessions are not rewritten.

After separate approval, recheck hosted migration and bundle parity and rehearse against an approved staging baseline. Apply migrations before deploying the compatible Bill and Analytics bundles; the updated handlers expect the refund table. Verify rollback procedures without discarding confirmed refunds or receipts. No hosted work was performed by this patch.

## Bill contract

- `GET /bill/check?checkId=…&format=document` returns the original invoice. New invoices use the saved identity, including via order-ID print links. Bill view, browser PDF and thermal print use the same data. `invoiceIdentitySource` distinguishes issued snapshots from legacy fallback.
- `POST /bill/refund` with `step: "reserve"`, `checkId`, `sessionId`, `attemptKey` (a stable UUID), and `reason` claims the refund on an eligible ended check. The backend derives the full amount and method from the original invoice and its one unreversed payment. A reservation is not a refund and has no receipt or financial impact.
- `step: "confirm"` with the same IDs/key and `moneyReturned: true` records a completed return. Cash requires the authorized operator's confirmation of handback. UPI/Card also require a reference and time from confirmed external settlement. Saladcode records staff reconciliation; it neither moves money nor independently verifies a provider transaction. A pending terminal reversal is insufficient.
- Retry the same attempt with the same actor; never return money again after an uncertain response. Pending reservations are deliberately not expired. Define how finance reconciles a stranded reservation before enabling the workflow; a different operator must not start a second payout.
- `GET /bill/check?checkId=…&format=refund-document` returns a separate numbered refund receipt linked to the invoice, amount, method, return time and tax. The receipt is not a certified statutory GST credit note. Before rollout, finance must approve the document and specify the applicable statutory credit-note process.

Bill uses the existing effective permissions. The RPC verifies tenant, named session and eligible payment. This patch does not add a per-location authority policy: location is taken from the original sale for reporting. Analytics preserves gross sales and payment history and counts confirmed refunds once, in the return period, with separate net-revenue and tax adjustments. SaaS refunds are unchanged.

## Verification

```sh
TEST_ENDED_CHECK_RETRY=1 bash scripts/test-launch-migrations-local.sh fresh
TEST_ENDED_CHECK_RETRY=1 bash scripts/test-launch-migrations-local.sh upgrade
node_modules/.bin/tsx scripts/test-analytics-range-offline.mts
```

The Bill integration uses the repository handler, real isolated PostgREST and RPCs, and fixture authentication and broadcasts. Verify real staff/diner authentication, a cash handback, settled UPI/Card terminal evidence, browser PDF and physical 58/80 mm receipts on approved staging before enabling the feature.
