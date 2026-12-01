import type { ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import type { Executor } from './db.js';
import type { BillingEvent, Source, SubscriptionSnapshot } from './subscription.js';

export type ApplyOutcome =
  /** First time this subscription is seen. */
  | 'inserted'
  /** Stored state replaced by a newer one. */
  | 'updated'
  /** The stored state was read later than this one (or at the same time): nothing changed. */
  | 'stale';

/**
 * Stores a snapshot unless a newer one is already there, in a single statement: no read before
 * write, no transaction, no lock held across round trips.
 *
 * MySQL evaluates the assignments left to right, each one seeing the previous ones: `version`
 * is updated last so that every IF compares against the version currently stored.
 */
export async function applySnapshot(db: Executor, s: SubscriptionSnapshot): Promise<ApplyOutcome> {
  const [result] = await db.execute<ResultSetHeader>(
    `INSERT INTO subscriptions
       (source, subscription_id, user_id, product_id, status, auto_renewing, expires_at, environment, version)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) AS new
     ON DUPLICATE KEY UPDATE
       -- A store can stop returning the user id (Stripe metadata edited, for instance): keep the known link.
       user_id       = IF(new.version > subscriptions.version, COALESCE(new.user_id, subscriptions.user_id), subscriptions.user_id),
       product_id    = IF(new.version > subscriptions.version, new.product_id, subscriptions.product_id),
       status        = IF(new.version > subscriptions.version, new.status, subscriptions.status),
       auto_renewing = IF(new.version > subscriptions.version, new.auto_renewing, subscriptions.auto_renewing),
       expires_at    = IF(new.version > subscriptions.version, new.expires_at, subscriptions.expires_at),
       environment   = IF(new.version > subscriptions.version, new.environment, subscriptions.environment),
       version       = GREATEST(subscriptions.version, new.version)  -- must stay last`,
    [
      s.source,
      s.subscriptionId,
      s.userId,
      s.productId,
      s.status,
      s.autoRenewing,
      s.expiresAt,
      s.environment,
      s.version,
    ],
  );
  // ON DUPLICATE KEY UPDATE: 1 = inserted, 2 = existing row changed, 0 = existing row unchanged.
  return result.affectedRows === 1 ? 'inserted' : result.affectedRows === 2 ? 'updated' : 'stale';
}

/**
 * Google Play only: an upgrade, downgrade or resubscription creates a new purchase token and
 * silently ends the old one (no notification is sent for it). Expires the old row, unless it was
 * read after the new one.
 */
export async function expireReplaced(db: Executor, source: Source, subscriptionId: string, version: number) {
  await db.execute(
    `UPDATE subscriptions SET status = 'expired', auto_renewing = 0, version = ?
     WHERE source = ? AND subscription_id = ? AND version < ?`,
    [version, source, subscriptionId, version],
  );
}

/** Size of billing_events.type in schema/001_init.sql. */
const EVENT_TYPE_MAX_LENGTH = 64;

export interface RecordedEvent {
  id: number;
  status: 'received' | 'processed' | 'failed';
}

/**
 * Journals a notification and returns its current state. A redelivery hits the unique key
 * (source, event_id): the row is kept and its attempt counter incremented, so the caller can see
 * that it was already processed.
 */
export async function recordEvent(db: Executor, e: BillingEvent): Promise<RecordedEvent> {
  await db.execute(
    `INSERT INTO billing_events (source, event_id, type, subscription_id) VALUES (?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE attempts = attempts + 1`,
    // `type` is for diagnosis only: truncated rather than letting a new, longer event type fail
    // the insert (strict mode) and block the event before it is even journaled.
    [e.source, e.eventId, e.type.slice(0, EVENT_TYPE_MAX_LENGTH), e.subscriptionId],
  );
  const [rows] = await db.execute<(RowDataPacket & RecordedEvent)[]>(
    'SELECT id, status FROM billing_events WHERE source = ? AND event_id = ?',
    [e.source, e.eventId],
  );
  const row = rows[0];
  if (!row) throw new Error(`billing event ${e.source}/${e.eventId} not found right after insert`);
  return { id: row.id, status: row.status };
}

export async function markEvent(db: Executor, id: number, status: 'processed' | 'failed', error: string | null) {
  await db.execute('UPDATE billing_events SET status = ?, error = ?, processed_at = ? WHERE id = ?', [
    status,
    error,
    status === 'processed' ? new Date() : null,
    id,
  ]);
}

export type FailedEvent = BillingEvent & { id: number };

/** Next 100 failed events with an id above `afterId`, oldest first (keyset pagination). */
export async function listFailedEvents(db: Executor, afterId: number): Promise<FailedEvent[]> {
  const [rows] = await db.execute<(RowDataPacket & FailedEvent)[]>(
    `SELECT id, source, event_id AS eventId, type, subscription_id AS subscriptionId
     FROM billing_events WHERE status = 'failed' AND id > ? ORDER BY id LIMIT 100`,
    [afterId],
  );
  return rows.map(({ id, source, eventId, type, subscriptionId }) => ({ id, source, eventId, type, subscriptionId }));
}
