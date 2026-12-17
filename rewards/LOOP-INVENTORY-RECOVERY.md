# Order now: inventory diagnosis and operator recovery

## What this change does

- New immediate-order requests save the next scheduled Loop order ID and billing date before dispatch. The review token covers schedule changes too.
- A successful API response is only an acknowledgement. Its HTTP status, boolean success and receipt time are retained privately; raw bodies, credentials, provider messages and headers are not stored or exposed.
- Optional inventory scans use GET `/inventoryAction`, date filters and cursor pagination. A merchant-wide Mongo gate spaces calls at least 300 ms apart, and each request has a 60-second polling cooldown. Incomplete scans remain inconclusive.
- Diagnostics match the subscription, scheduled order and billing date, then retain only known unavailable variant IDs. Legacy requests can only have weaker date-based evidence. No event is treated as a unique billing attempt.
- Inventory matches remain UNKNOWN with an actionable customer message. Neither SKIPPED nor DELAYED proves there is no outstanding charge or queued retry. With diagnostics enabled, a paid history row must also contain all expected billed variant quantities before it can prove success. Partial billing always keeps the lock; it cannot be treated as a full verified order by the checked path.
- The isolated recovery command can resolve a provider-confirmed, unbilled inventory failure. It preserves the original request, never reports ACTION_APPLIED and never places an order. It is not exposed through HTTP.
- Journey discount verification also accepts the actual Admin `MANUAL` / `value.percentage` representation for LINE_ITEM discounts, while retaining exact amount, active, unused, one-cycle and subtotal checks.

Inventory events describe past inventory actions. This implementation does not pretend they are a current-stock preflight check. Do not enable a preflight based on stale events or aggregate stock that cannot represent Loop's fulfillment rules.

## Disabled by default

`LOOP_INVENTORY_EVENTS_ENABLED` defaults false. Enable only after testing the real event envelope and correlation behavior for subscription 42347174. This is separate from the journey enablement and automation flags. No new backend or theme deployment is performed by this change.

`LOOP_OPERATOR_RECOVERY_ENABLED` defaults false. Set it for the recovery CLI process only; do not add a public recovery endpoint or leave it enabled on the running server.

## Read-only provider inspection

The deployed app must first contain this script. Inside a Fly SSH console at `/app`:

```bash
node scripts/inspect-loop-inventory.js --subscription-id=42347174 --request-key=1f1bdd59-5d83-4ab5-8360-5022c7a13817
```

Local use is from `rewards/` with the existing private `.env.loop-test` and local database running. The script checks installation and customer ownership and prints only allowlisted diagnostics. It does not alter a request's status or remove its lock; it writes only the merchant inventory-read throttle. No events found is not proof of rejection. Old records may be outside Loop's retention window.

## Provider-confirmed recovery

Before recovery, the operator must obtain a support permalink confirming for this exact attempt: no order, no billing attempt, no queued attempt or retry. Stop any worker acting on this request and verify the current order history and billing schedule. Do not remove products, reschedule, create another order, clear browser state or delete ledgers to bypass an unknown outcome.

The CLI accepts a support link under `https://freetherootsworkspace.slack.com/archives/...` or `https://help.loopwork.co/...`, without URL credentials, query strings or fragments. Do not paste tokens or raw provider responses into arguments or evidence.

After these facts are confirmed, replace the operator and evidence placeholders with the actual values:

```bash
LOOP_OPERATOR_RECOVERY_ENABLED=true node scripts/inspect-loop-inventory.js --subscription-id=42347174 --request-key=1f1bdd59-5d83-4ab5-8360-5022c7a13817 --resolve-confirmed-inventory-failure --operator=YOUR_OPERATOR_ID --evidence-url=https://freetherootsworkspace.slack.com/archives/CHANNEL/pMESSAGE --confirm-worker-stopped --confirm-loop-no-order --confirm-no-billing-attempt --confirm-no-queued-order
```

This is the only mutating command in this runbook: it changes the Mongo request state atomically to rejected / ORDER_NOT_PLACED_INVENTORY_CONFIRMED and records the evidence and operator. It is restricted to subscription 42347174. It requires an unknown request at least two minutes old, no verified success or known partial billing, unchanged complete order IDs, unchanged next billing date/success count and no processing order. It releases only that request's lock. Replaying the original key still returns the original resolved failure; it cannot place an order.

If any of those checks fail, STOP. Later scheduled orders or independent changes may make the old attempt unsafe to resolve automatically. Collect targeted provider evidence and review a dedicated recovery; do not weaken the guards or clear the database. Subsequent fresh order attempts require a new review and explicit payment confirmation, with inventory fixed first.

## One consolidated message for Loop

Thanks for confirming that variant 56487377174900 prevented order creation and that no billing attempt was created. To finish this integration without repeated follow-ups, could you confirm the following together?

1. For the November 20, 2026 request around 11:29:59–11:30:05 UTC on Loop subscription 42347174, please confirm there is no queued order or automatic retry remaining, and share its inventoryAction entry (Loop order ID, billingDate, action and unavailable line IDs).
2. With `preponeFutureOrder: true`, do the Loop order ID or billingDate change between the scheduled order and the resulting inventory event? Which values should we compare?
3. When several attempts target the same Loop order, does the inventory endpoint return multiple rows, overwrite a previous row, or retain a creation/update time? How can the latest attempt be distinguished without a unique event ID?
4. Does inventoryAction cover every inventory-blocked Place Order call, including failures before a billing attempt exists? What are its visibility delay and retention period? Are partial-billing responses named PARTIAL_BILLED or PARTIALLY_BILLED (the documentation currently uses both)?
5. Is there a supported current-inventory/preflight API using the same location and inventory rules as subscription billing? What response should our portal show when a request is acknowledged but inventory prevents order creation?
6. For the journey rewards, please confirm that contract-bound manual percentage discounts can add 10% on journey order 2 and 20% on journey order 5 on top of the existing subscription benefit for one order only, and expose MANUAL / value.percentage, orderLimit, usageCount and isActive in the subscription response. Please flag any combination or expiry limitations.

We will retain pending-operation locks for ambiguous and partially billed outcomes and will not automatically repeat a payment request.

## Tests and rollout limits

From `rewards/`:

```bash
npm ci
npx playwright install chromium
MONGOMS_VERSION=7.0.24 npm run test:subscriptions:all
```

Tests cover foreign events, changed dates/IDs, missing data, throttling, pagination, partial billing, concurrent/replayed recovery, rejection of unsafe recovery, customer status messages, reloads, and manual-discount response shapes. These use disposable Mongo and fixture HTTP, not real Loop mutations.

Remaining live acceptance: inspect the historical event, verify date/order mapping and repeated attempts with Loop, resolve the original record using confirmed evidence, fix the test product with merchant approval, and test discount stacking/expiry and signed skip callbacks. Do not report production completion until those checks pass. Do not merge, deploy, enable reward automation or place another live order under this source-only change.
