-- MySQL 8.0.19+ (row alias syntax in INSERT ... ON DUPLICATE KEY UPDATE).
--
-- Both tables use the binary collation utf8mb4_bin: their text columns hold identifiers (purchase
-- tokens, Stripe ids, the app's user ids), which are case-sensitive. With the default
-- utf8mb4_0900_ai_ci, two ids differing only by case or accent would hit the same unique key.

-- Current state of every subscription, whatever the store that sold it.
-- One row per subscription at its source: Google Play purchase token, App Store original
-- transaction id, Stripe subscription id.
--
-- `version` = when the state was read from the store's API, in milliseconds since the epoch.
-- A write is applied only if its version is strictly greater: when two deliveries for the same
-- subscription race, the state read last wins, whichever write reaches MySQL first.
CREATE TABLE IF NOT EXISTS subscriptions (
  source          ENUM('google_play', 'app_store', 'stripe')                                       NOT NULL,
  subscription_id VARCHAR(255)                                                                     NOT NULL,
  -- The app's user id, carried by the store itself (obfuscatedExternalAccountId,
  -- appAccountToken, Stripe metadata.userId). NULL when the purchase was not linked to a user.
  user_id         VARCHAR(128)                                                                     NULL,
  product_id      VARCHAR(255)                                                                     NOT NULL,
  status          ENUM('pending', 'active', 'grace_period', 'on_hold', 'paused', 'expired', 'revoked') NOT NULL,
  auto_renewing   TINYINT(1)                                                                       NOT NULL,
  expires_at      DATETIME(3)                                                                      NULL,
  environment     ENUM('production', 'sandbox')                                                    NOT NULL,
  version         BIGINT UNSIGNED                                                                  NOT NULL,
  updated_at      TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (source, subscription_id),
  KEY idx_subscriptions_user (user_id, status, expires_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

-- Journal of the notifications received from the stores.
--   * (source, event_id) is the idempotency key: Pub/Sub message id, App Store notificationUUID,
--     Stripe event id. A redelivered notification hits the unique key instead of being processed twice;
--   * `subscription_id` is all it takes to process (or replay) an event: the state itself is
--     always re-read from the store;
--   * status: received → processed, or failed (permanent error, kept for POST /events/replay).
CREATE TABLE IF NOT EXISTS billing_events (
  id              BIGINT UNSIGNED                              NOT NULL AUTO_INCREMENT,
  source          ENUM('google_play', 'app_store', 'stripe')   NOT NULL,
  event_id        VARCHAR(255)                                 NOT NULL,
  type            VARCHAR(64)                                  NOT NULL,
  subscription_id VARCHAR(255)                                 NOT NULL,
  status          ENUM('received', 'processed', 'failed')      NOT NULL DEFAULT 'received',
  error           TEXT                                         NULL,
  attempts        INT UNSIGNED                                 NOT NULL DEFAULT 1,
  received_at     TIMESTAMP(3)                                 NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  processed_at    TIMESTAMP(3)                                 NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_billing_events_source_event (source, event_id),
  KEY idx_billing_events_status (status, id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

-- What the app actually asks: does this user have premium access right now?
-- A user can hold several subscriptions (one per store, or a replaced one): any of them is enough.
-- `canceled` is not a status: a canceled subscription stays active with auto_renewing = 0
-- until it expires.
-- entitled_until is NULL when the only qualifying subscriptions have no known end date.
CREATE OR REPLACE VIEW user_entitlements AS
SELECT user_id, MAX(expires_at) AS entitled_until
FROM subscriptions
WHERE user_id IS NOT NULL
  AND status IN ('active', 'grace_period')
  AND (expires_at IS NULL OR expires_at > CURRENT_TIMESTAMP(3))
GROUP BY user_id;
