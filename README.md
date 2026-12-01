# subscription-sync

[![CI](https://github.com/bardey-mathieu/subscription-sync/actions/workflows/ci.yml/badge.svg)](https://github.com/bardey-mathieu/subscription-sync/actions/workflows/ci.yml)

One subscription state for **Google Play, the App Store and Stripe**, stored in MySQL: verified
webhooks in, a single `subscriptions` table and a `user_entitlements` view out.

Each store has its own notifications, its own states, its own way of signing requests and its own
retry rules. The app should not care: it asks one question, _does this user have premium access
right now?_, and gets one answer whatever store the user paid through.

It is a from-scratch rewrite of the pattern behind the billing service I designed and ran in
production for a consumer AI app (2025–2026). No code or data from that product is included.

## The principle: notifications are triggers, the store's API is the truth

A notification only says _something changed for subscription X_. Its content is never stored:
the service reads the subscription back from the store's API (Google Play Developer API, App
Store Server API, Stripe API) and stores what the store says now.

This removes a whole class of bugs. There is no state machine to keep in sync with three
vocabularies of events, and no need to process events in order: whatever the order, the last
read wins. Replaying an event, or calling the sync endpoint by hand, is always safe.

## Guarantees

Every store delivers **at least once** and **in no particular order**.

| Situation                                          | Result                                                          |
| -------------------------------------------------- | --------------------------------------------------------------- |
| Same notification delivered twice                  | Processed once (unique key on the store's event id)             |
| Notifications delivered out of order               | Irrelevant: the state is re-read from the store                 |
| Two deliveries for the same subscription racing    | The state read last wins, whichever write reaches MySQL first   |
| Request not signed by the store                    | `401`, nothing stored                                           |
| Store API or MySQL down, rate limited              | `503`, the store redelivers (Pub/Sub, Apple and Stripe retry)   |
| Subscription unknown to the store, unexpected data | Event kept as `failed` in `billing_events`, replayed once fixed |
| Google Play purchase not acknowledged              | Acknowledged on first sync (Google refunds it after 3 days)     |
| Purchase made during App Review (sandbox)          | Found in the sandbox after a miss in production                 |

## Architecture

```mermaid
flowchart LR
  G[Google Play] -->|RTDN| T[[Pub/Sub topic]]
  T -->|push, OIDC token| W
  A[App Store] -->|Server Notifications V2, JWS| W
  S[Stripe] -->|webhook, signed| W
  W[Cloud Run<br/>/webhooks/*] -->|journal| E[(billing_events)]
  W -->|read state| API[store APIs]
  W -->|versioned upsert| M[(subscriptions)]
  M --> V[/user_entitlements view/]
  App[app backend] -->|POST /subscriptions/sync<br/>right after a purchase| W
```

One service, one route per store; the path tells the source. Every route runs the same steps:

1. **Check that the request comes from the store**: OIDC token of the Pub/Sub push subscription
   (Google), JWS signature with its certificate chain up to Apple's root CA and OCSP checks
   (Apple), HMAC signature of the raw body (Stripe).
2. **Journal the event** in `billing_events`, keyed on the store's own id (Pub/Sub message id,
   `notificationUUID`, Stripe event id). A redelivery of a processed event stops here.
3. **Read the subscription from the store** and store it (see below).
4. **Answer 2xx**, or 503 if anything transient failed.

`POST /subscriptions/sync` runs step 3 directly: the app's backend calls it right after a purchase
with the token the app received, so access is unlocked without waiting for the notification.

## One status vocabulary

| Status         | Access | Google Play (`subscriptionState`)              | App Store (`status`)   | Stripe (`status`)                 |
| -------------- | ------ | ---------------------------------------------- | ---------------------- | --------------------------------- |
| `pending`      | no     | `PENDING`                                      |                        | `incomplete` (3-D Secure waiting) |
| `active`       | yes    | `ACTIVE`, `CANCELED`                           | `ACTIVE`               | `active`, `trialing`              |
| `grace_period` | yes    | `IN_GRACE_PERIOD`                              | `BILLING_GRACE_PERIOD` | `past_due`                        |
| `on_hold`      | no     | `ON_HOLD`                                      | `BILLING_RETRY`        | `unpaid`                          |
| `paused`       | no     | `PAUSED`                                       |                        | `paused`                          |
| `expired`      | no     | `EXPIRED`, `PENDING_PURCHASE_CANCELED`         | `EXPIRED`              | `canceled`, `incomplete_expired`  |
| `revoked`      | no     | (Google reports a revoked purchase as expired) | `REVOKED`              |                                   |

There is no `canceled` status: a user who turns off renewal has still paid for the current period.
The subscription stays `active` with `auto_renewing = 0` until it expires. `expires_at` is the end
of the paid period, or of the grace period while in `grace_period`.

## How it works

### Versioned writes

`version` is the time the state was read from the store, taken just _before_ the API call. A
snapshot is written only if it is newer than the stored one, in a single statement:

```sql
INSERT INTO subscriptions (source, subscription_id, ..., status, ..., version)
VALUES (?, ?, ..., ?, ..., ?) AS new
ON DUPLICATE KEY UPDATE
  status  = IF(new.version > subscriptions.version, new.status, subscriptions.status),
  ...
  version = GREATEST(subscriptions.version, new.version)   -- must stay last
```

No read before write, no transaction, no lock. If two deliveries for the same subscription race,
the slower API call may write last, but it cannot overwrite the more recent state. The affected
rows count tells what happened (1 inserted, 2 updated, 0 stale), which requires a pool created
**without** the `FOUND_ROWS` flag. Every connection runs in **strict SQL mode**, so a value that
does not fit fails instead of being truncated.

### Errors: permanent vs transient

- **Transient** (store API down or rate limited, lost connection, deadlock, OCSP check
  unreachable...): `503`, and the store redelivers: Pub/Sub with exponential backoff, Apple and
  Stripe for several days. A missing table or column is also treated as transient on purpose: the
  events go through on their own once the schema is fixed.
- **Permanent** (the store answers 4xx for this subscription, a state this code does not know):
  retrying the same event cannot succeed. It is acknowledged, kept as `failed` with its error, and
  `POST /events/replay` processes the failed events again once the cause is fixed.

### Linking a purchase to a user

The user id travels with the purchase, inside the store, so that any notification can be linked
to a user without a lookup table:

| Store       | Where the app puts its user id                            |
| ----------- | --------------------------------------------------------- |
| Google Play | `obfuscatedAccountId` in the billing flow parameters      |
| App Store   | `appAccountToken` (a UUID) in the purchase options        |
| Stripe      | `metadata.userId` on the subscription, set by the backend |

### Store-specific details handled

- **Google Play upgrades and resubscriptions** create a new purchase token and silently end the
  old one: no notification is sent for it. The new purchase points to it (`linkedPurchaseToken`),
  and the old row is expired in the same sync.
- **Google Play acknowledgement**: a purchase not acknowledged within 3 days is refunded. The
  first sync of a paid purchase acknowledges it (idempotent on Google's side).
- **App Store environments**: purchases made by App Review and TestFlight are sandbox purchases,
  even for the production app. Notifications are verified against production then sandbox; API
  lookups follow Apple's advice to retry in the sandbox when production does not know the id.
- **Stripe API 2025-03-31+**: the billing period moved from the subscription to its items.

## Repository layout

```
src/
  app.ts              Express routes: /webhooks/{google-play,app-store,stripe}, /subscriptions/sync, /events/replay
  pipeline.ts         event → journal → read from the store → versioned write; replay
  store.ts            SQL: versioned upsert, event journal
  subscription.ts     common model: sources, statuses, snapshot
  sources/            one module per store: webhook check and parsing, API reader, state mapping
schema/001_init.sql   subscriptions, billing_events, user_entitlements view
test/                 unit tests (*.test.ts) and MySQL integration tests (*.int.test.ts)
```

TypeScript (strict), Express 5, zod, mysql2, the stores' official SDKs, Vitest, ESLint, esbuild.
Node.js 22.9+.

## Run it locally

Requires Node.js 22.9+ and a MySQL 8.0.19+ server.

```bash
npm install
cp .env.example .env                    # adjust MYSQL_URL (read by the integration tests)
npm test                                # unit tests, no database, no network
npm run test:integration                # against the MySQL in MYSQL_URL (resets the schema)
```

Running the service itself needs real store credentials (see `.env.example`). The unit tests use
real Stripe signatures, the stores' SDK types and fake API clients.

## Deploying on Google Cloud (outline)

- Cloud Run service with Cloud SQL (Unix socket), secrets from Secret Manager, deployed **with**
  unauthenticated access: Apple and Stripe cannot send an identity token. This is why the Google
  route checks its OIDC token in code, and the internal routes require a bearer token.
- Google Play: Play Console → Monetization setup → RTDN topic; a push subscription on it,
  pointing to `/webhooks/google-play`, with authentication enabled (service account + audience).
  The Cloud Run service account must be invited in Play Console to read and acknowledge orders.
- App Store: App Store Connect → App Information → App Store Server Notifications (V2), production
  and sandbox URLs; an In-App Purchase key for the App Store Server API.
- Stripe: a webhook endpoint for the `customer.subscription.*` events.

## Not included (on purpose)

- **Separate ingestion and processing.** In production I ran one small function per store that
  only verified and queued the event, and a separate service that processed the queue. It isolates
  failures and secrets per store, at the cost of more moving parts. Here the stores' own retries
  play the role of the queue: one service is enough and easier to read.
- **One-time purchases, payment history, revenue and taxes**: this service answers _who has
  access_, not _how much was earned_.
- **User authentication**: `/subscriptions/sync` is meant to be called by the app's backend, which
  authenticates its users; it never trusts a user id sent by the caller.

## License

MIT
