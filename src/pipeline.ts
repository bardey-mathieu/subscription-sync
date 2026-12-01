import type { Executor } from './db.js';
import { errorMessage, isPermanent } from './errors.js';
import { log } from './logger.js';
import { applySnapshot, expireReplaced, listFailedEvents, markEvent, recordEvent } from './store.js';
import type { BillingEvent, Readers, Source, SubscriptionSnapshot } from './subscription.js';

export interface PipelineDeps {
  db: Executor;
  readers: Readers;
}

/**
 * Reads the subscription from its store and stores what it says. This is the only way a state
 * gets written: webhooks, the app's sync call and replays all end up here.
 *
 * Idempotent and order-independent: the state comes from the store, not from the notification,
 * and a snapshot never overwrites a more recent read (see applySnapshot).
 */
export async function syncSubscription(
  deps: PipelineDeps,
  source: Source,
  subscriptionId: string,
): Promise<SubscriptionSnapshot[]> {
  const snapshots = await deps.readers[source].read(subscriptionId);
  for (const snapshot of snapshots) {
    const outcome = await applySnapshot(deps.db, snapshot);
    if (snapshot.replaces) await expireReplaced(deps.db, source, snapshot.replaces, snapshot.version);
    log.info('subscription synced', {
      source,
      subscriptionId: snapshot.subscriptionId,
      status: snapshot.status,
      outcome,
    });
  }
  return snapshots;
}

export type EventOutcome =
  /** Subscription synced, event marked processed. */
  | 'processed'
  /** Already processed (redelivery): nothing done. */
  | 'duplicate'
  /** Permanent error: event marked failed, to replay once the cause is fixed. */
  | 'failed';

/**
 * Handles a verified store notification. Throws on transient errors: the caller answers 503 and
 * the store redelivers. Two deliveries of the same event running at the same time both sync the
 * subscription, which is harmless.
 */
export async function processEvent(deps: PipelineDeps, event: BillingEvent): Promise<EventOutcome> {
  const recorded = await recordEvent(deps.db, event);
  // 'received' (new, or left by a transient failure) and 'failed' (sent again by the store) are
  // both processed: re-reading the subscription is always safe.
  if (recorded.status === 'processed') return 'duplicate';
  return run(deps, recorded.id, event);
}

async function run(deps: PipelineDeps, id: number, event: BillingEvent): Promise<'processed' | 'failed'> {
  try {
    await syncSubscription(deps, event.source, event.subscriptionId);
  } catch (err) {
    if (!isPermanent(err)) throw err;
    await markEvent(deps.db, id, 'failed', errorMessage(err));
    log.error('event failed', { source: event.source, eventId: event.eventId, error: errorMessage(err) });
    return 'failed';
  }
  await markEvent(deps.db, id, 'processed', null);
  return 'processed';
}

/**
 * Processes every failed event again, oldest first, once their cause is fixed. Events that fail
 * again stay failed. Stops at the first transient error (thrown): calling it again is safe.
 */
export async function replayFailedEvents(deps: PipelineDeps) {
  let afterId = 0;
  let replayed = 0;
  let processed = 0;
  for (;;) {
    const events = await listFailedEvents(deps.db, afterId);
    if (events.length === 0) break;
    for (const event of events) {
      if ((await run(deps, event.id, event)) === 'processed') processed++;
      afterId = event.id;
      replayed++;
    }
  }
  return { replayed, processed, failed: replayed - processed };
}
