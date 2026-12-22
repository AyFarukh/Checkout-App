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

## Legacy request with confirmed inventory delays

The December 22 operator read showed unchanged complete history and successful billing count, but a billing-date shift from 1796361012 (December 4) to 1798089012 (December 24). The operator supplied Loop UI screenshots showing four inventory delays and authorized product changes on the test subscription. Current products are Citrus Sunshine (variant 39387852046397, line 101645853) and Herb Garden (variant 14921940697133, line 108005146); both are shown out of stock. The earlier Ruby Grapefruit variant is no longer present. Do not mistake its reused line ID for the old product.

The standard recovery still refuses a changed billing date. An explicit operator-reviewed exception is available ONLY for request `1f1bdd59-5d83-4ab5-8360-5022c7a13817` on subscription 42347174, with the original December 4 snapshot and scheduled Loop order 460284930. It requires `--confirm-inventory-delays`, an exact expected current billing epoch, scheduled order ID and full line-ID/variant/quantity snapshot. The current schedule must be UNPROCESSED at that exact epoch, journey automation must explicitly be false, and the usual provider confirmations, complete unchanged history, unchanged successful billing count, partial-billing exclusion and atomic ledger checks still apply.

This exception records the reviewed before/current date and products in `operatorResolution.scheduleReview`; it never edits the original request context or sends a Loop mutation. It does not infer delay provenance from dates alone: the operator must review the external evidence and must ensure no worker or manual action is resubmitting this request. A later inventory delay or product change makes the supplied expected snapshot stale and the command refuses it.

After stopping any actor working on this request and confirming the support evidence, use this command **only if the just-read snapshot still matches**:

```bash
LOOP_OPERATOR_RECOVERY_ENABLED=true node scripts/inspect-loop-inventory.js --subscription-id=42347174 --request-key=1f1bdd59-5d83-4ab5-8360-5022c7a13817 --resolve-confirmed-inventory-failure --operator=farukh.5937 --evidence-url=https://freetherootsworkspace.slack.com/archives/C0AV9QQ7EP6/p1797600708491079 --confirm-worker-stopped --confirm-loop-no-order --confirm-no-billing-attempt --confirm-no-queued-order --confirm-inventory-delays --expected-next-billing-date=1798089012 --expected-loop-order-id=460284930 --expected-line-items='[{"id":"101645853","variantShopifyId":"39387852046397","quantity":1},{"id":"108005146","variantShopifyId":"14921940697133","quantity":1}]'
```

Expected outcome: `ORDER_NOT_PLACED_INVENTORY_CONFIRMED`, applied false, verified false, retrySafe true. Replay of the old key remains that resolved failure. Do not place another order automatically. Once recovery is verified, select genuinely available replacement variants under the operator's existing test-subscription approval, preview each change, execute once and verify. Keep the current schedule and discounts unless separately approved. No live recovery or product change has yet been performed by the source update.

## Support confirmations received on December 22, 2026

The operator supplied Loop's replies confirming that nothing is queued for the failed request; `preponeFutureOrder` preserves the Loop order ID while it may change `nextBillingDate`; unsuccessful place-order calls are separate attempts and emit `paymentFailed` or `outOfStock` according to the outcome; inventory actions are captured by the inventory API. Earlier replies identified variant 56487377174900 as unavailable and confirmed that no order or billing attempt was created.

These are support statements supplied by the operator, not fresh production observations. Preserve the actual support permalink in the recovery audit. No recovery has been performed. A stable order ID still cannot identify one attempt among multiple calls. Do not assume `order.billingDate` is unchanged merely because the Loop order ID is stable, or replace exact date matching with an order-ID-only match.

Loop also suggested Flows for rewards, but did not confirm the full five-order specification. The custom reward implementation remains disabled pending real acceptance. Do not enable both a native Flow and the custom reward worker for the same cohort.

## Remaining consolidated questions for Loop

Thanks, this clarifies the failed request. For point 5, yes: we mean a read-only inventory check **before** calling Place Order, using the same inventory locations and fulfillment rules as API billing. Is this supported, and which endpoint should we use?

Please also send these details together:

1. Sanitized signed `outOfStock` and `paymentFailed` webhook examples, signature verification instructions, and the available order/attempt references. How can repeated attempts against the same Loop order be distinguished?
2. One real inventoryAction entry for this failed request. Please confirm how `order.billingDate` maps before and after `preponeFutureOrder`, event visibility delay and retention, and whether partial billing uses PARTIAL_BILLED or PARTIALLY_BILLED.
3. The Flow configuration for an additional 10% on order 2 and 20% on order 5, each for that order only, carrying over historical paid orders, resetting unfinished progress on a skip and permanently ending after order 5. Please confirm stacking with the existing subscription discount and removal/expiry after the rewarded order. No gifts or retroactive rewards are required.

We will retain pending-operation locks for ambiguous and partially billed outcomes and will not automatically repeat a payment request.

## Ordered acceptance and release steps

1. Keep journey automation and inventory diagnostics disabled until their real acceptance checks pass. Keep the existing display allowlist restricted to subscription 42347174.
2. Review backend PR #23 and theme PR #11 together. Deploy the backend code to the existing Fly app and copy the companion theme assets to an unpublished review theme. A Shopify extension deployment does not deploy the Fly backend. Do not publish the theme as part of preview testing.
3. Run the read-only inventory inspection above against the existing production database. Obtain fresh complete order history, current schedule and the support evidence permalink. Scheduled orders may have changed since November 20; the recovery command deliberately refuses changed state.
4. After the facts and worker state are verified, run the audited recovery command. Check the original request key again: it must show the confirmed failure, never ACTION_APPLIED. If recovery refuses, keep the lock and investigate the changed state; do not bypass it.
5. With merchant approval, remove or replace the unavailable one-time item. Do not change subscription contents or submit a new immediate order as an automatic recovery step.
6. Use the authorized test subscription for real acceptance: inventory-event mapping, signed callback authentication, skip reset, carried-over history, one-order reward stacking and expiry, terminal completion and pending/partial outcome handling. Use a test order with a nonzero merchandise subtotal to verify the additional discount; the current 100% test benefit cannot demonstrate stacking. Any immediate order requires explicit payment confirmation.
7. Choose one reward execution owner. If native Flows meet all rules, first plan the handoff and disable the custom reward writer. Otherwise retain the custom implementation and complete its acceptance gates. Never run both writers for the same subscription.
8. After acceptance, review the existing-subscriber cohort, enable the approved automation gates, monitor the worker before scheduled billing, and publish the approved theme. The portal readiness guard does not intercept Loop's own scheduled billing.

## Tests and rollout limits

From `rewards/`:

```bash
npm ci
npx playwright install chromium
MONGOMS_VERSION=7.0.24 npm run test:subscriptions:all
```

Tests cover foreign events, changed dates/IDs, missing data, throttling, pagination, partial billing, concurrent/replayed recovery, rejection of unsafe recovery, customer status messages, reloads, and manual-discount response shapes. These use disposable Mongo and fixture HTTP, not real Loop mutations.

Source preparation and automated validation do not complete live acceptance. The ordered steps above remain pending until their actual results are recorded. This documentation update does not merge, deploy, recover a request, enable automation or place a live order.
