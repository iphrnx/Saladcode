# Inventory Management — Phase 1 Architecture

Branch: `Inventory` · baseline commit `2be0add` · Status: planning only · Approval required before Phase 2

## 1. Verified repository and branch baseline

| Item | Value |
|---|---|
| Repository | `iphrnx/Saladcode` (public), local checkout at `~/Documents/Safe/Saladcode-phase2` |
| Branch | `Inventory` (local only, not pushed) |
| Baseline commit | `2be0add` Merge pull request #36 from iphrnx/test/isolated-e2e-acceptance |
| Working tree | Uncommitted: `docs/inventory-management-architecture.md`, `scripts/test-inventory-foundation.sql`, 11 migration files |
| Migrations | 83 total (72 baseline + 11 inventory foundation) |
| Edge functions | 22, including `orders`, `qr`, `table-session`, `menu`, `analytics`, `razorpay-webhook`, `settings` |
| Local Supabase CLI | 3.1.0, Edge Runtime v1.78.1, isolated local stack verified |
| Production | Untouched; local stack is localhost-only, no egress to Razorpay/Resend/prod |

## Phase 2 — Database Foundation: Complete

11 additive migrations. Verified two ways on the isolated local stack: applied on top of the 72-migration baseline (upgrade path) **and** via `supabase db reset`, which drops the database and replays all 83 migrations from empty (clean-install path). Both produce the same schema.

**Results: 92/92 acceptance checks**, run repeatedly to prove the suite self-cleans and re-runs. Existing regressions unchanged: billing 82/82, subscription-guard 79/79, billing-manage 70/70, billing-view 100/100, security 72/72, DB concurrency 23/23. Typecheck, lint (0 errors), and production build all pass. Security advisors: no issues. Performance advisors: one pre-existing warning on `public.table_checks` from the baseline migrations, unrelated to inventory. No frontend screens, no API endpoints, no order-engine changes.

### Two ordering invariants worth knowing

- **Migrations 10 and 11 must run in order.** 10 grants `service_role` DELETE on the ledger, 11 revokes it. Re-applying 10 alone to a database that already ran 11 silently removes append-only protection — this was caught by the suite, which flipped "app cannot delete stock ledger rows" to a failure. Never apply an individual migration file as a shortcut; run the sequence or reset.
- **`CREATE TABLE IF NOT EXISTS` does not revise an existing table.** The ledger sign rule and the recipe-mapping uniqueness fix are therefore added as a separate `DO` block / index statements, so a database that applied an earlier revision of the same file still converges.

### Phase 2 deliverables

| Deliverable | File |
|---|---|
| Inventory settings (opt-in, warn/block) | `supabase/migrations/20261210070001_inventory_settings.sql` |
| Ingredient categories | `supabase/migrations/20261210070002_inventory_categories.sql` |
| Ingredients (authoritative balance) | `supabase/migrations/20261210070003_inventory_ingredients.sql` |
| Unit conversions | `supabase/migrations/20261210070004_inventory_unit_conversions.sql` |
| Suppliers | `supabase/migrations/20261210070005_inventory_suppliers.sql` |
| Recipes + portion-wise items | `supabase/migrations/20261210070006_inventory_recipes.sql` |
| Immutable consumption snapshots | `supabase/migrations/20261210070007_inventory_recipe_snapshots.sql` |
| Purchases + purchase items | `supabase/migrations/20261210070008_inventory_purchases.sql` |
| Stock reservations | `supabase/migrations/20261210070009_inventory_stock_reservations.sql` |
| Stock movement ledger | `supabase/migrations/20261210070010_inventory_stock_movements.sql` |
| Security, grants, transaction primitives | `supabase/migrations/20261210070011_inventory_security_and_primitives.sql` |
| Acceptance tests (84 checks, self-cleaning) | `scripts/test-inventory-foundation.sql` |

### Table count reconciliation

Section 4 describes **12 tables**. There is no separate stock-balance table: `inventory_ingredients.stock_qty` is the single authoritative physical balance, and `inventory_stock_movements.balance_after` is its audit trail, not a second source of truth. An earlier draft's "13" was a counting error.

### Functions created

| Function | Purpose |
|---|---|
| `inventory_settings_enabled(uuid)` | Whether inventory is on for a tenant; defaults false |
| `inventory_convert_units(uuid, text, text, numeric)` | Compatible conversion; returns NULL when no path exists |
| `inventory_apply_movement(...)` | The only write path for stock: locks the ingredient row, appends the ledger entry, moves the balance, idempotent by key |
| `inventory_reserve_stock(...)` | Idempotent reservation per order line + KOT; never touches physical stock |
| `inventory_release_reservation(uuid, uuid)` | Releases a reservation; no movement needed since stock was never deducted |
| `inventory_consume_reservation(...)` | Converts a reservation to consumption exactly once; retries are a no-op |
| `inventory_available_stock(uuid, uuid)` | Derived physical − reserved; never stored |
| `inventory_receive_purchase(...)` | Receives a purchase once and revalues at moving weighted average |
| `inventory_reverse_purchase(...)` | Compensating reversal; original rows untouched |

### Trigger and the immutability design

Two earlier approaches were tried, tested, and rejected:

1. **GUC-flagged guards.** `set <ns>.<name>` in a function header fails with "permission denied to set parameter" (Supabase's `postgres` is not superuser), and reading an unset GUC returns NULL — so `if not v_moving` evaluated to NULL, which PL/pgSQL treats as false. The guard passed everything while appearing to enforce something. The tests that seemed to prove it worked were **vacuous**, because stock only ever changed through a path that never touched the blocked column.
2. **BEFORE DELETE immutability triggers.** These fire during FK CASCADE. Since `auth/index.ts` deletes a tenant row to compensate a failed account deletion, such a guard would break live account deletion.

Final design uses privilege revocation, which the application cannot bypass:

- `service_role` gets UPDATE on `inventory_ingredients` for every column **except `stock_qty`**, and INSERT for every column except `stock_qty` — so the app can neither rewrite a balance nor seed one with no ledger entry.
- `service_role` gets no UPDATE, DELETE or TRUNCATE on `inventory_stock_movements` — append-only to the application.
- Same DELETE/TRUNCATE revocation on reservations, purchase items, recipe items and snapshots.
- One `BEFORE UPDATE` trigger remains on the ledger as defence in depth against a future `SECURITY DEFINER` function. UPDATE never occurs during FK cascade, so it is safe on the teardown path.

Privilege checks do not apply to FK cascade, which was verified directly. A `BEFORE DELETE` trigger on `tenants` removes inventory children explicitly in dependency order, because `ON DELETE RESTRICT` on `ingredient_id` otherwise aborts tenant deletion once purchases exist — a real bug caught by the suite, since PostgreSQL does not guarantee sibling cascades run first.

### Stock accounting and valuation

- Moving weighted average cost: `new_cost = (stock*cost + received*purchase_cost) / (stock + received)`, entirely in `numeric`. A receipt into a non-positive balance takes the purchase cost instead of blending it, since a negative or zero base has no meaningful average — warn-mode shortages can legitimately drive stock negative.
- Purchase lines keep their own historical cost; the ledger records `historical_unit_cost`, and snapshots record `unit_cost_at_consumption`, so later price changes never rewrite past consumption.
- Insufficient stock, warn mode (default): the reservation is recorded in full and the shortage returned. It is never clamped to zero and never silently absorbed — clamping would understate consumption and make the ledger irreconcilable against actual kitchen output. Stock may go negative, which is the visible shortage.
- Insufficient stock, block mode: the reservation raises `INSUFFICIENT_STOCK` before anything is written.
- Reservation lifecycle verified: reserve leaves physical stock unchanged; consume deducts once; a retried consume is a no-op; `balance_after` in the ledger equals `stock_qty` after each operation.
- Concurrency: 10 movements on one ingredient converge to the exact expected balance under row locking.
- Idempotency verified for purchases, reservations and movements; duplicate confirmations never double-count.
- RLS enabled on all 12 tables. Enforcement tested **as `service_role`** and as `anon`/`authenticated`, not as the table owner — the owner bypasses both grants and RLS, so owner-privileged tests prove nothing.

### Rollback and recovery

Migrations are additive and idempotent (`IF NOT EXISTS`, `CREATE OR REPLACE`, drop-before-create on triggers/policies). Runtime rollback is `update inventory_settings set inventory_enabled = false`, which stops all inventory behavior immediately without touching order state, financial records, or ledger history. A schema rollback would drop the 12 tables and their functions; no baseline object is altered, so no restore of pre-existing structures is required.

## Phase 3 GO/NO-GO verdict

**Phase 2: PASS.** Clean install (all 83 migrations replayed from empty) and upgrade (11 applied over the 72-migration baseline) both verified; 92/92 acceptance checks, re-run to confirm the suite self-cleans; all regression suites at baseline; typecheck, lint and build clean; security advisors report no issues; production untouched.

**Phase 3: GO — pending explicit approval.**

## Phase 3 Implementation Plan (pending approval)

1. Add `inventory.view` / `inventory.manage` / `inventory.stock_adjust` keys to `PERMISSION_KEYS`; assign to Owner/Manager (Kitchen view-only quantities).
2. Create Edge Functions under `supabase/functions/inventory/` for: reserve, consume, release, purchase-receipt, adjust, movements query, settings toggle.
3. Wire order acceptance / add-item / prepare / cancel hooks into `supabase/functions/orders/index.ts` (Phase 6 order integration per requirements).
4. Build four React screens under `src/components/views/inventory/`.
5. Wire inventory reports into Analytics Dashboard.
6. Run full regression + new inventory acceptance tests.
7. Enable on one synthetic tenant; verify end-to-end.

No Phase 3 code has been written.

## 2. Existing system findings (read-only audit)

Relevant existing tables (baseline schema `20261113000000`):

| Table | Key columns | Relevance to Inventory |
|---|---|---|
| `tenants` | id, name, slug, currency, tax_rate, service_charge, plan, subscription_status | Tenant scope for all inventory rows |
| `locations` | id, tenant_id, name, slug, is_primary | Existing multi-location; reuse, do not redesign |
| `categories` | id, tenant_id, name, sort_order, active | Menu categories only — inventory categories are separate |
| `menu_items` | id, tenant_id, category_id, name, price numeric(10,2), portions jsonb, available, prep_time, tags | Existing dishes; inventory references these, never duplicates them |
| `tables` | id, tenant_id, location_id, name, qr_token, active | Floor context |
| `table_sessions` | id, tenant_id, table_id, token, status, activation_status | Diner sittings; orders are bound to a session |
| `table_checks` | id, tenant_id, table_id, session_id, status (OPEN/PAID/VOID/UNSETTLED), total | Consolidated billing container per table visit |
| `orders` | id, tenant_id, table_id, table_session_id, check_id, order_number, order_type (DINE_IN/TAKEAWAY/DELIVERY), status (PENDING_ACTIVATION/PENDING/PREPARING/READY/SERVED/COMPLETED/CANCELLED/REJECTED), items_total, payment_status, idempotency_key | Order engine — do not redesign |
| `order_items` | id, order_id, menu_item_id, name, portion_id, portion, price numeric(10,2), quantity, status (PENDING/PREPARING/READY/SERVED/CANCELLED), kot_number | Order lines with portion granularity |
| `settings` | id, tenant_id, key, value | Key/value; `auto_accept_orders` is stored here |
| `security_logs` | id, tenant_id, user_id, staff_id, action, ip, user_agent, meta | Audit trail — inventory mutations should log here |
| `subscriptions` | id, tenant_id, plan_id, status, current_period_end | Entitlement gating — do not change Starter/Pro limits |

Relevant edge functions:

| Function | Responsibility | Inventory touchpoint |
|---|---|---|
| `supabase/functions/orders/index.ts` | Order CRUD, add items (`add_items_to_order_tx`), accept/reject held orders, cancel, complete, sync | Integration points: order creation, acceptance, status transitions, item addition, cancellation |
| `supabase/functions/menu/index.ts` | Menu items with portions (max 8, canonical names Quarter/Half/Full) | Recipe mapping reads from this; ingredient `menu_item_id` references this |
| `supabase/functions/qr/index.ts` | QR codes per table (public menu URL) | Entry point for diner orders; no inventory change |
| `supabase/functions/table-session/index.ts` | Session handshake (token via QR), activation_status | Session scoping for reservations/consumption |
| `supabase/functions/analytics/index.ts` | Revenue, orders today, active orders | Inventory reports surface inside this dashboard |
| `supabase/functions/subscriptions/index.ts` | Razorpay test-mode plans (Starter ₹999/mo, Pro ₹2499/mo), annual one-time orders | Feature gating — do not change plan limits |
| `supabase/functions/_shared/permissions.ts` | `PERMISSION_KEYS`, `DEFAULT_ROLES` (Owner/Manager/Cashier/Kitchen/Waiter), `ORDER_STATUS_KEYS` | Permission matrix extends this catalogue |
| `supabase/functions/_shared/portions.ts` | `resolveOrderUnitPrice`, portion validation (max 8, dedup) | Recipe quantities reuse portion granularity |

Order state machine (verified):

```
PENDING_ACTIVATION --(acceptHeldOrder / auto_accept ON)--> PENDING
PENDING --(orders.prepare)--> PREPARING --(orders.ready)--> READY --(orders.serve)--> SERVED --(orders.complete)--> COMPLETED
PENDING/PREPARING/READY/SERVED/COMPLETED --(orders.cancel)--> CANCELLED  (served/completed cannot be cancelled)
```

Key guards confirmed by code and regression:
- Settle refuses with `ORDERS_OPEN` when non-cancelled orders are in PENDING_ACTIVATION/PENDING/PREPARING/READY.
- Cannot add items to a completed/cancelled/paid order (`ORDER_LIFECYCLE_CLOSED`, `ORDER_ALREADY_PAID`).
- Cancelling a served order returns `409` ("already served").
- `add_items_to_order_tx` uses `pg_advisory_xact_lock` on the session + idempotency key; deduplicated replays return without rebroadcast.
- `ORDER_STATUS_KEYS`: PREPARING→`orders.prepare`, READY→`orders.ready`, SERVED→`orders.serve`, COMPLETED→`orders.complete`, CANCELLED→`orders.cancel`.

Frontend architecture (verified):

| File | Responsibility |
|---|---|
| `src/lib/constants.ts` | `ORDER_STATUS` (Held/Pending/Preparing/Ready/Served/Completed/Cancelled with color/step), `ORDER_TYPE`, re-exports permission catalogue |
| `src/lib/portions.ts` | `MenuPortion` (id, name, price), `PORTION_PRESETS` ['Quarter','Half','Full'], canonical/dedup logic (max 8) |
| `src/lib/pos-cart.ts` | POS cart persisted to localStorage scoped to tenant+user, recovery locks |
| `src/lib/order-service.ts` | Session service label, order version merge, `isNewerOrderVersion` (microsecond-safe) |
| `src/components/shared/add-items-modal.tsx` | Only existing inventory-reference file: Add Items dialog with session-scoped retry storage |
| `src/components/views/settings.tsx` | `auto_accept_orders` setting key |

Existing inventory references: exactly one — `src/components/shared/add-items-modal.tsx` (mentions CartItem/MenuPortion). No `inventory`, `ingredient`, `stock`, `wastage`, `recipe`, or `supplier` tables, functions, or screens exist.

## 3. Proposed Inventory architecture

Guiding principles (all derived from the existing codebase's own patterns):

1. **Additive only.** New tables, new edge functions under `supabase/functions/inventory/`, new React routes/components. No existing table, function, or state machine is altered.
2. **Tenant-scoped.** Every inventory row carries `tenant_id`; RLS + `service_role`-only execute grants follow the existing pattern (`permissions.ts`, `settle_check_cash_tx`).
3. **Server-side authoritative.** Stock balances and reservations are computed in PostgreSQL, never frontend-only (mirrors `recalcOrderTotals` / `settle_check_cash_tx` server-side totals).
4. **Append-only ledger.** Stock movements are insert-only, never edited/deleted (mirrors `security_logs`, `check_payments` idempotency).
5. **Idempotent by idempotency key.** Reservations and consumptions keyed on order-line + KOT scope (mirrors `orders.idempotency_key`, `check_payments.idempotency_key`).
6. **Opt-in activation.** A tenant-level setting (`inventory_enabled`) gates all inventory behavior. Disabled = zero behavior change for existing restaurants.

### 3.1 Feature gating

Inventory is disabled by default for every existing tenant. A new setting `settings` row `inventory_enabled = 'true'` (owned by Owner/Manager via settings.manage) switches it on. When disabled:
- Order creation, acceptance, settlement, cancellation behave exactly as today — no reservation, no consumption, no stock movement.
- No historical order is backfilled.
- The four Inventory screens are not shown (or shown read-only with an enable prompt).

### 3.2 Approved Phase 2 decisions

| Decision | Value |
|---|---|
| Default insufficient-stock behavior | `warn` — allows sale, never blocks existing restaurant operations. `'block'` requires explicit owner opt-in. |
| Inventory default state | Disabled for every tenant (`inventory_enabled = false`). |
| Stock isolation | Tenant-scoped only, using existing `tenants.id`. No per-location stock boundary redesign. |
| Owner access | Full inventory access (view, manage, stock_adjust). |
| Manager access | Full inventory access (view, manage, stock_adjust). |
| Kitchen access | Read-only stock quantities and availability only. **No** supplier pricing, unit cost, or confidential financial information. |
| Cashier / Waiter access | No inventory access by default. |
| Custom roles | Preserve existing custom-role architecture; permissions granted via `roles.manage`. |
| Inventory valuation | Moving weighted average cost, with historical cost snapshots in `inventory_recipe_snapshots.unit_cost_at_consumption` and purchase-line `unit_cost`. |
| Table count | 12 authoritative inventory tables (sections 4.1–4.12). The earlier "13 tables" reference was a counting error; there is no separate `balance` table — physical stock lives on `inventory_ingredients.stock_qty`. |
| Stock balance authority | `inventory_ingredients.stock_qty` is the single authoritative physical stock. `balance_after` on `inventory_stock_movements` is the running ledger balance, never a separate source of truth. |
| Ledger immutability | Historical stock movements are never editable/deletable through normal operations. Corrections use auditable compensating transactions (movement_type `purchase_reversal`, `stock_recovery`, `adjustment`). |
| Shortage accounting (warning mode) | Never silently clamp insufficient stock to zero, invent stock, or lose consumption records. When `warn`, reservation proceeds and the shortage is logged; when `block`, reservation RPC raises `INSUFFICIENT_STOCK`. |

## 4. Proposed database entities and relationships

All new tables are `public.*`, tenant-scoped, RLS-enabled, `service_role`-only execute for any RPCs.

### 4.1 `inventory_categories`
| Column | Type | Notes |
|---|---|---|
| id | uuid PK | |
| tenant_id | uuid → tenants | not null |
| name | text | e.g. Produce, Dairy, Bakery |
| sort_order | int default 0 | |
| active | bool default true | |
| created_at / updated_at | timestamptz | |

Unique (tenant_id, name). Categories group ingredients; archiving an ingredient never deletes it (soft delete via `active = false`), preserving history.

### 4.2 `inventory_ingredients`
| Column | Type | Notes |
|---|---|---|
| id | uuid PK | |
| tenant_id | uuid → tenants | not null |
| category_id | uuid → inventory_categories | nullable, set null |
| name | text | not null |
| unit | text | canonical unit, e.g. 'kg', 'g', 'L', 'ml', 'pcs', 'cup' |
| unit_cost | numeric(12,4) | default 0; cost per canonical unit |
| min_stock | numeric(12,4) | default 0; low-stock threshold |
| stock_qty | numeric(12,4) | default 0; physical stock |
| active | bool default true | soft delete; false hides from screens but preserves history |
| created_at / updated_at | timestamptz | |

Unique (tenant_id, name). `stock_qty` is the authoritative physical stock, updated only by stock movements (append-only), never directly.

### 4.3 `unit_conversions`
| Column | Type | Notes |
|---|---|---|
| id | uuid PK | |
| tenant_id | uuid → tenants | not null |
| from_unit | text | e.g. 'kg' |
| to_unit | text | e.g. 'g' |
| factor | numeric(12,6) | e.g. 1000 |
| active | bool default true | |

Unique (tenant_id, from_unit, to_unit). Enables compatible automatic conversion when a recipe uses a different unit than stock.

### 4.4 `inventory_suppliers`
| Column | Type | Notes |
|---|---|---|
| id | uuid PK | |
| tenant_id | uuid → tenants | not null |
| name | text | not null |
| contact_phone / email | text | nullable |
| active | bool default true | |

Unique (tenant_id, name). Inline Add Supplier from the Purchases screen — no separate supplier page.

### 4.5 `inventory_recipes` (recipe definitions)
| Column | Type | Notes |
|---|---|---|
| id | uuid PK | |
| tenant_id | uuid → tenants | not null |
| menu_item_id | uuid → menu_items | not null, unique |
| version | int not null default 1 | increments on each save |
| active | bool default true | the version currently in use for new orders |
| created_at / updated_at | timestamptz | |

Unique (tenant_id, menu_item_id). One active recipe per menu item. Editing creates a new version; historical order lines keep their consumed snapshot.

### 4.6 `inventory_recipe_items` (ingredient mapping per portion)
| Column | Type | Notes |
|---|---|---|
| id | uuid PK | |
| recipe_id | uuid → inventory_recipes | not null |
| ingredient_id | uuid → inventory_ingredients | not null |
| portion_id | text | e.g. 'quarter', 'half', 'full', null = all portions |
| quantity | numeric(12,4) not null | ingredient qty per portion |
| ingredient_unit | text | unit of this quantity |
| created_at | timestamptz | |

Unique (recipe_id, ingredient_id, portion_id). Maps ingredient quantities independently for Quarter/Half/Full and other configured portions.

### 4.7 `inventory_recipe_snapshots` (immutable consumption snapshots)
| Column | Type | Notes |
|---|---|---|
| id | uuid PK | |
| order_item_id | uuid → order_items | not null |
| recipe_version | int | recipe version at consumption time |
| ingredient_id | uuid → inventory_ingredients | not null |
| quantity_consumed | numeric(12,4) not null | in ingredient_unit |
| unit_cost_at_consumption | numeric(12,4) | food-cost basis |
| created_at | timestamptz | |

One row per ingredient consumed per order line. Preserves recipe and quantity for historical order lines even if the recipe changes later. Append-only.

### 4.8 `inventory_settings`
| Column | Type | Notes |
|---|---|---|
| id | uuid PK | |
| tenant_id | uuid → tenants | not null unique |
| inventory_enabled | bool default false | opt-in switch |
| insufficient_stock_behavior | text default 'warn' | 'warn' (default, allows sale) or 'block' (prevents confirmation) |
| created_at / updated_at | timestamptz | |

Unique tenant_id. `warn` is the recommended safe default: it never blocks existing restaurant operations; 'block' is opt-in.

### 4.9 `inventory_purchases`
| Column | Type | Notes |
|---|---|---|
| id | uuid PK | |
| tenant_id | uuid → tenants | not null |
| supplier_id | uuid → inventory_suppliers | nullable |
| reference | text not null | auto-generated unique, e.g. PUR-000001 |
| status | text default 'draft' check (draft, received) | draft = not yet received |
| purchase_date | timestamptz not null default now() | |
| received_at | timestamptz nullable | set when received |
| received_by | uuid → profiles/staff | nullable |
| notes | text | |
| created_at / updated_at | timestamptz | |

Unique (tenant_id, reference). Draft purchases do not affect stock. Only `received` increases stock, exactly once.

### 4.10 `inventory_purchase_items`
| Column | Type | Notes |
|---|---|---|
| id | uuid PK | |
| purchase_id | uuid → inventory_purchases | not null |
| ingredient_id | uuid → inventory_ingredients | not null |
| quantity | numeric(12,4) not null | |
| unit | text | purchase unit |
| unit_cost | numeric(12,4) | cost per unit at purchase |
| received_quantity | numeric(12,4) default 0 | qty actually received |
| received | bool default false | per-line received flag |

### 4.11 `inventory_stock_reservations` (reserved but not yet consumed)
| Column | Type | Notes |
|---|---|---|
| id | uuid PK | |
| tenant_id | uuid → tenants | not null |
| order_id | uuid → orders | not null |
| order_item_id | uuid → order_items | not null |
| ingredient_id | uuid → inventory_ingredients | not null |
| quantity | numeric(12,4) not null | reserved qty |
| status | text default 'reserved' check (reserved, consumed, released) | |
| reserved_at | timestamptz not null default now() | |
| released_at / consumed_at | timestamptz nullable | |
| idempotency_key | text | order-line + KOT scope, unique |

Unique (tenant_id, idempotency_key). Prevents duplicate reservation for the same order line/KOT across retries.

### 4.12 `inventory_stock_movements` (append-only ledger)
| Column | Type | Notes |
|---|---|---|
| id | uuid PK | |
| tenant_id | uuid → tenants | not null |
| ingredient_id | uuid → inventory_ingredients | not null |
| movement_type | text check (purchase, opening_stock, consumption, wastage, adjustment, purchase_reversal, stock_recovery) | |
| quantity | numeric(12,4) not null | positive for in, negative for out |
| balance_after | numeric(12,4) not null | running balance after this movement |
| reference_type | text (order, purchase, adjustment, manual) | |
| reference_id | uuid | order_id / purchase_id / adjustment id |
| reference_line_id | uuid | order_item_id when applicable |
| reason | text | notes |
| created_at | timestamptz not null default now() | |
| created_by | uuid → profiles/staff | nullable |

Append-only. No update/delete on historical rows. `balance_after` enables reconciliation without recomputing from history.

### 4.13 Relationships summary
- `inventory_ingredients.tenant_id` → `tenants.id`
- `inventory_recipes.menu_item_id` → `menu_items.id` (references existing dishes)
- `inventory_recipe_items.recipe_id` → `inventory_recipes.id`
- `inventory_recipe_snapshots.order_item_id` → `order_items.id` (ties consumption to existing order lines)
- `inventory_stock_reservations.order_id` → `orders.id`, `order_item_id` → `order_items.id`
- `inventory_stock_movements.reference_id` → orders/purchases depending on `reference_type`
- All tenant-scoped; isolation is per-tenant, not per-location (locations remain optional context, not a stock boundary redesign).

## 5. Order-to-inventory lifecycle diagram

```
Diner scans QR → table-session opened → order created (PENDING_ACTIVATION/PENDING)
                                              │
                                              │ auto_accept OFF
                                              ▼
                                        Staff accepts (orders.prepare not required yet)
                                              │
                                              ▼
                                        Order status PENDING
                                              │
                                              └─► [Inventory ON] Reservation created
                                                          (order_line × KOT, idempotent)
                                                          physical unchanged, available ↓
                                              │
                                              ▼
                                        Staff marks PREPARING (orders.prepare)
                                              │
                                              └─► [Inventory ON] Reservation → Consumption
                                                          atomic: reservation removed,
                                                          movement ledger append-only,
                                                          balance_after updated
                                              │
                                              ▼
                                        Staff marks READY / SERVED / COMPLETED
                                              │  (no further stock deduction)
                                              ▼
                                        Order CANCELLED before preparing
                                              └─► Reservation released (no deduction)
                                              │
                                              ▼
                                        Order CANCELLED after preparing
                                              └─► No auto-restore (consumed stands)
                                                          Wastage recorded OR authorized
                                                          stock recovery movement
                                              │
                                              ▼
                                        Refunded
                                              └─► Financial only; stock never restored
```

### 5.1 Transaction boundaries (mapped to existing boundaries)

| Moment | Existing boundary | Inventory action | Atomic scope |
|---|---|---|---|
| Order created | `create_order_tx` (existing RPC) | None (no stock yet) | Existing |
| Order accepted | `acceptHeldOrder` → status PENDING_ACTIVATION→PENDING | Create `inventory_stock_reservations` (reserved) for each recipe ingredient × portion qty | Same transaction as acceptance, session lock held |
| Add Items | `add_items_to_order_tx` (session lock + idempotency key) | Create additional reservations for new lines | Same RPC transaction |
| Start Preparing | `orders` PATCH status→PREPARING (`orders.prepare`) | Convert reservations→consumptions; append `inventory_stock_movements` (consumption) | Same status-update transaction |
| Serve/Complete | status→SERVED/COMPLETED | None (no further deduction) | Existing |
| Cancel before preparing | `cancel_order_and_close_sitting` (CANCELLED) | Release reservations (status→released), movement (release) | Same cancellation transaction |
| Cancel after preparing | CANCELLED (already served/completed cannot be cancelled) | No auto-restore; wastage movement OR authorized recovery movement | Separate explicit movement |
| Refund | `settle_check_cash_tx` / `record_check_payment` | None (financial only) | Existing |
| Purchase received | New `receive_purchase_tx` (new RPC) | Increase stock; movement (purchase); complete_purchase_items | New atomic RPC |

## 6. Stock accounting and transaction rules

### 6.1 Balance model
- **Physical stock** = `inventory_ingredients.stock_qty` (updated only via `inventory_stock_movements.balance_after` chain).
- **Reserved stock** = SUM of `inventory_stock_reservations.quantity` where status='reserved' for the ingredient.
- **Available stock** = physical stock − reserved stock. Computed server-side in the reservation RPC; never trusted from frontend.

### 6.2 Exact decimal arithmetic
All quantities and costs are `numeric(12,4)` / `numeric(12,2)` — Postgres exact decimal. No floating point. Conversion factors stored as `numeric(12,6)`.

### 6.3 Compatible unit conversion
`unit_conversions` maps canonical units (kg↔g, L↔ml). Recipes may specify ingredient_unit different from stock unit; conversion applied server-side at reservation/consumption time. Ingredients with no conversion path cannot be auto-converted; recipe mapping blocks such mismatches.

### 6.4 Idempotency
- Reservations keyed by `idempotency_key` = `order_id + ':' + order_item_id + ':' + kot_number` (or checkout idempotency key for diner orders).
- Retries of the same checkout return the existing reservation without creating a second one (mirrors `orders.idempotency_key` and `check_payments.idempotency_key`).
- Purchase receipt keyed by purchase reference + supplier invoice; duplicate receipt rejected.

### 6.5 Concurrency protection
- All stock mutations run inside a single Postgres transaction with `SELECT ... FOR UPDATE` on the ingredient row and advisory lock on the session/table (mirrors `open_session_check`, `add_items_to_order_tx`).
- Two concurrent orders for the same ingredient serialize on the ingredient row lock; the second sees the updated available stock and can be rejected with `insufficient_stock` when behavior = 'block'.

### 6.6 Reconciliation
Periodic (and on-demand admin) reconciliation compares:
`SUM(movements.quantity grouped by ingredient)` = `stock_qty`
`SUM(reservations.quantity where status='reserved')` ≤ `stock_qty`
Mismatches are logged to `security_logs` and surfaced in the reconciliation screen (inside Analytics), never auto-corrected by the system.

### 6.7 Low-stock & insufficient-stock behavior
- `inventory_settings.insufficient_stock_behavior`: `'warn'` (default) or `'block'`.
- `'warn'`: reservation allowed; low-stock indicator shown on Stock & Ingredients screen; order proceeds.
- `'block'`: reservation RPC raises `INSUFFICIENT_STOCK`; order cannot be accepted/added until stock is adjusted. Opt-in only; never silently blocks existing operations.

### 6.8 Restaurants without Inventory enabled
When `inventory_enabled = false` (default for all existing tenants):
- No reservations, consumptions, or movements are created.
- Order state machine, settlement, cancellation behave exactly as today.
- No historical order is backfilled.
- The four Inventory screens are not surfaced (or show an enable prompt).
- Recipe mapping is optional; unmapped dishes are never treated as inventory-tracked.

## 7. Security and permission matrix

New permission keys added to `PERMISSION_KEYS` (in `supabase/functions/_shared/permissions.ts`):

| Key | Module | Description |
|---|---|---|
| `inventory.view` | Inventory | View Stock & Ingredients, Stock Movements |
| `inventory.manage` | Inventory | Add/edit ingredients, recipes, purchases, adjustments |
| `inventory.stock_adjust` | Inventory | Manual stock adjustments and purchase reversals |

Implications: `inventory.manage` → `inventory.view` (same pattern as `menu.manage`→`menu.view`).

**Kitchen read restriction:** Kitchen holds `inventory.view` only for stock quantities and availability (readiness). It must **not** see `unit_cost`, supplier pricing, or confidential financial information. Enforcement is at the query/API layer: Kitchen-scoped inventory reads select only `name`, `category`, `stock_qty`, `unit`, `min_stock`, `low_stock` indicator — never `unit_cost` or supplier-related fields.

Permission matrix:

| Role | inventory.view | inventory.manage | inventory.stock_adjust | Notes |
|---|---|---|---|---|
| Owner | ✅ | ✅ | ✅ | Full access including unit cost & supplier pricing |
| Manager | ✅ | ✅ | ✅ | Operational control including unit cost & supplier pricing |
| Cashier | ❌ | ❌ | ❌ | No inventory access |
| Kitchen | ✅ (quantities/availability only) | ❌ | ❌ | Stock levels & low-stock indicators only; no unit cost or supplier pricing |
| Waiter | ❌ | ❌ | ❌ | No inventory access |
| Custom role | configurable | configurable | configurable | Via roles.manage |

### 7.1 Enforcement
- All inventory edge functions call `guard({ permission: 'inventory.view' })` or `('inventory.manage')` / `('inventory.stock_adjust')` — same pattern as `orders`/`menu`.
- Every RPC scopes by `tenant_id = g.session.tenantId`.
- RLS enabled on all new tables; `service_role` is the only role with direct table access (Edge Functions run as service_role).
- RPCs are `SECURITY DEFINER` with explicit `set search_path = public, pg_temp`, execute revoked from `public, anon, authenticated`, granted to `service_role` only.
- Diners (public QR path) have no inventory access; diner JWT never reaches inventory functions.

## 8. Four-screen frontend implementation plan

All screens live under a new `/inventory` route group, reusing existing UI kit (`@/components/ui/*`), orange theme (`#ff7e6b` Owner color already in DEFAULT_ROLES), light/dark theme (`src/lib/theme.ts`), and `src/lib/portions.ts` canonical portion logic.

### Screen A — Stock & Ingredients (default Inventory home)
- Table of ingredients: name, category, current physical stock, unit, unit cost (Owner/Manager only), min threshold, low-stock indicator (stock ≤ min).
- Kitchen view shows name, category, stock quantity, unit, min threshold, low-stock indicator only — never unit cost or supplier pricing.
- Search + category filter.
- Dialogs (no new page): Add/Edit Ingredient, Opening Stock, Physical Stock Count & Adjustment, Wastage Recording, Archive (soft delete).
- Unit conversion shown when stock unit ≠ recipe unit.

### Screen B — Recipe Mapping
- Lists existing menu items (reads `menu_items` + portions) — no duplicate dish creation.
- For each dish: map ingredients from `inventory_ingredients`, quantity per portion (Quarter/Half/Full and other configured portions), displayed in a table.
- Copy Recipe dialog; edit recipe (creates new version).
- Auto food-cost calculation: Σ(ingredient qty × unit_cost) per portion.
- Preserves recipe snapshots for existing order lines; editing does not change historical consumption.

### Screen C — Purchases
- Purchase list: reference, supplier, date, status (draft/received), total.
- New purchase dialog: supplier selection + inline Add Supplier, items (ingredient, quantity, unit, unit cost, total), auto-generated unique reference `PUR-#####`.
- Draft vs received: draft saves without stock impact; received increases stock exactly once (server-side RPC).
- Purchase history & details; controlled reversal via auditable compensating transaction (new `inventory_stock_movements` of type `purchase_reversal`, not deletion).

### Screen D — Stock Movements
- Immutable ledger table: date/time, ingredient, movement type, qty (+/−), balance after, reference (order/purchase/adjustment), reason/notes.
- Search + filters (movement type, ingredient, date range).
- Types supported: purchase, opening_stock, consumption, wastage, adjustment, purchase_reversal, stock_recovery.
- No direct edit/delete of historical rows.

Reports: Inventory consumption/cost data surfaces inside the existing Analytics Dashboard (`supabase/functions/analytics/`, `src/lib/billing-view.ts`) — no separate reports page.

## 9. Exact integration points and affected files

### 9.1 New files (Phase 2 implementation)
```
supabase/functions/inventory/
  index.ts            — RPC dispatcher (reserve, consume, release, purchase, adjust, movements)
  _shared/            — inventory-specific helpers (unit conversion, reservation math)
src/components/views/inventory/   — four screens (StockIngredients, RecipeMapping, Purchases, StockMovements)
src/components/inventory/         — shared dialogs (AddIngredient, OpeningStock, Wastage, ReceivePurchase, ReversePurchase)
src/lib/inventory.ts              — client helpers (available stock calc, low-stock check)
```
*Note: File creation happens in Phase 2 only, with approval.*

### 9.2 Existing files referenced (read-only in Phase 1)
| File | Role |
|---|---|
| `supabase/functions/_shared/permissions.ts` | Permission catalogue — add `inventory.*` keys |
| `supabase/functions/_shared/portions.ts` | Portion granularity for recipe mapping |
| `supabase/functions/orders/index.ts` | Order state machine; integration hooks at accept/add-item/prepare/cancel |
| `supabase/functions/menu/index.ts` | Menu items + portions — recipe source |
| `supabase/functions/_shared/settings-keys.ts` | Settings key pattern — add `inventory_enabled`, `insufficient_stock_behavior` |
| `supabase/functions/_shared/realtime.ts` | `publishToStaff` — low-stock alerts |
| `supabase/functions/_shared/db.ts` | `admin()` client pattern |
| `src/lib/constants.ts` | `ORDER_STATUS` — reference for lifecycle mapping |
| `src/lib/portions.ts` | Frontend portion normalization |
| `src/components/shared/add-items-modal.tsx` | Existing Add Items — integration example for session-scoped retries |
| `src/lib/billing-view.ts` | Analytics date/money formatting — where inventory reports surface |

### 9.3 Integration hooks (server-side, Phase 2)
- **Order acceptance** (`acceptHeldOrder`): after status→PENDING, call reservation RPC within same transaction.
- **Add Items** (`add_items_to_order_tx`): after item insert, call reservation RPC for new lines.
- **Start Preparing** (orders PATCH→PREPARING): after status update, call consume RPC; on failure, revert status (rollback).
- **Cancel** (`cancel_order_and_close_sitting`): before/after CANCELLED, release reservations; if consumed, record wastage/recovery movement.
- **Refund** (`settle_check_cash_tx` / `record_check_payment`): no inventory change — explicitly verified as financial-only.

## 10. Proposed migration sequence (Phase 2, not yet applied)

All additive, no `DROP`, no `DELETE` on existing tables:

1. `inventory_categories`, `inventory_ingredients`, `unit_conversions`, `inventory_suppliers` — reference data.
2. `inventory_recipes`, `inventory_recipe_items`, `inventory_recipe_snapshots` — recipe mapping.
3. `inventory_settings` — opt-in switch (default false).
4. `inventory_purchases`, `inventory_purchase_items` — purchasing.
5. `inventory_stock_reservations`, `inventory_stock_movements` — ledger + reservations.
6. RLS enable + `service_role` grants on all new tables.
7. New edge functions under `supabase/functions/inventory/` (SECURITY DEFINER, execute→service_role only).
8. Permission keys added to `PERMISSION_KEYS` + DEFAULT_ROLES (Owner/Manager get inventory keys; others don't).

Each migration is idempotent (`CREATE TABLE IF NOT EXISTS`, `CREATE OR REPLACE FUNCTION`), consistent with the codebase's migration style.

## 11. Testing and regression strategy

All tests use dedicated synthetic tenants and credentials on the **isolated local Supabase stack only** (never production QR tokens, never production data).

| Test | Covers |
|---|---|
| Ingredient creation + opening stock | `inventory_ingredients`, `stock_movements` (opening_stock) |
| Unit conversion | kg↔g, L↔ml at reservation/consumption |
| Purchase confirmation + duplicate prevention | `inventory_purchases`, idempotency key, stock increase exactly once |
| Recipe mapping per portion | Quarter/Half/Full quantities |
| Auto Accept ON/OFF | reservation only when accepted; PENDING_ACTIVATION holds stock |
| Reservation & consumption | accept→PREPARING flow; physical unchanged until PREPARING |
| Concurrent orders same ingredient | row-level lock serialization; second order sees updated available |
| Repeated requests / network retries | idempotency key → single reservation/consumption |
| Multiple KOTs + Add Items | separate reservations per order line + kot_number |
| Cancellation before preparing | reservation released, no consumption |
| Cancellation after preparing | no auto-restore; wastage/recovery movement |
| Refund without stock restoration | financial only; `stock_qty` unchanged |
| Purchase reversal & stock adjustment | compensating movement, balance_after correct |
| Low-stock conditions | 'warn' allows sale; 'block' raises INSUFFICIENT_STOCK |
| Recipe change during active orders | snapshot preserved for in-flight lines |
| Inventory-disabled restaurants | zero inventory behavior change |
| Cross-tenant / staff permission enforcement | RLS + execute grants; Cashier/Kitchen/Waiter denied |
| Ledger reconciliation | `SUM(movements)` = `stock_qty` |
| Existing QR/POS/Kitchen/billing/analytics regression | full Phase 1 suites (16/16 diner billing, 14/14 takeaway-delivery, 8/8 POS, 13/13 cross-tenant isolation, 16/16 + 14/14 SQL suites) |

Mandatory gate: all existing regression suites must pass before Phase 2 is considered complete.

## 12. Rollback and activation strategy

### Activation
1. Deploy inventory tables + functions to a tenant (local stack first).
2. Set `inventory_settings.inventory_enabled = 'true'` for that tenant (Owner/Manager via settings).
3. Create at least one recipe for a menu item.
4. Place a test order through the full lifecycle (accept → prepare → serve → complete).
5. Verify stock movements and available stock.

### Rollback (safe, additive-only)
1. Set `inventory_enabled = 'false'` → all inventory behavior stops immediately; no existing order state changes.
2. Do **not** delete tables/rows — historical movements and snapshots retained for audit.
3. Existing orders that already consumed stock keep their consumption (no restoration — matches "cancelled after preparation" rule).
4. New orders skip reservations/consumptions entirely.

Rollback never touches financial records, existing order statuses, or historical movements.

## 13. Dependencies, risks, unresolved product decisions

| Item | Status |
|---|---|
| Razorpay/Resend | Explicitly out of scope — not touched in Phase 1 or 2 |
| Inventory-enabled restaurants only | Feature gating is `inventory_enabled`; default false |
| Unit conversion factor source | `unit_conversions` table — needs owner setup; no default factors provided |
| Low-stock default | `'warn'` recommended; `'block'` requires explicit owner opt-in |
| Recipe cost snapshot | `unit_cost_at_consumption` captured at consumption; price changes later don't alter history |
| Multi-location | `locations` table exists but inventory is tenant-scoped, not location-scoped (no redesign) |
| Realtime low-stock alerts | `publishToStaff` available; alert rule not yet defined |
| Analytics integration | Inventory reports inside Analytics Dashboard — exact metrics TBD in Phase 2 |

## 14. Detailed Phase 2 implementation plan

Phase 2 (requires explicit approval):
1. Add `inventory.*` keys to `permissions.ts` + update `DEFAULT_ROLES` (Owner/Manager).
2. Create migrations 73–80 (tables 4.1–4.13, RLS, grants).
3. Create `supabase/functions/inventory/` edge functions (reserve, consume, release, purchase, adjust, movements, settings).
4. Wire order acceptance / add-item / prepare / cancel hooks into `supabase/functions/orders/index.ts`.
5. Build four React screens + dialogs under `src/components/views/inventory/`.
6. Wire inventory reports into Analytics Dashboard.
7. Run full regression (all suites) + new inventory acceptance tests.
8. Enable on one synthetic tenant; verify end-to-end.

## 15. Phase 1 deliverables status

| Deliverable | Status |
|---|---|
| Architecture document (`docs/inventory-management-architecture.md`) | This document — complete |
| Verified baseline | ✅ `Inventory` branch, `2be0add`, clean tree |
| Existing system findings | ✅ Completed (orders, menu, sessions, settings, permissions, analytics, subscriptions) |
| Proposed database entities | ✅ Section 4 |
| Order-to-inventory lifecycle | ✅ Section 5 |
| Stock accounting rules | ✅ Section 6 |
| Permission matrix | ✅ Section 7 |
| Four-screen frontend plan | ✅ Section 8 |
| Integration points & affected files | ✅ Section 9 |
| Migration sequence | ✅ Section 10 |
| Testing & regression strategy | ✅ Section 11 |
| Rollback & activation | ✅ Section 12 |
| Risks & decisions needing approval | ✅ Section 13 |
| Phase 2 plan | ✅ Section 14 |

## 16. Phase 1 GO/NO-GO verdict

**Phase 1: GO (complete).** All deliverables above are complete. No application code, migrations, or production changes were made. The working tree is clean; nothing was committed or pushed.

**Phase 2: NO-GO (not yet).** Phase 2 requires explicit approval before any code, migration, or deployment. Decisions pending your approval:
1. Approve `'warn'` as the default insufficient-stock behavior (vs `'block'`).
2. Approve adding `inventory.view` / `inventory.manage` / `inventory.stock_adjust` permission keys and assigning to Owner/Manager only.
3. Approve tenant-scoped (not location-scoped) stock isolation.
4. Approve enabling Inventory on a synthetic tenant for end-to-end verification before any production consideration.

No commit, push, merge, deploy, or production write has been made in this phase.