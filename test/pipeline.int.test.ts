import type { RowDataPacket } from 'mysql2/promise';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { PermanentError } from '../src/errors.js';
import { processEvent, replayFailedEvents, syncSubscription, type PipelineDeps } from '../src/pipeline.js';
import { applySnapshot } from '../src/store.js';
import type { BillingEvent, SubscriptionSnapshot } from '../src/subscription.js';
import { fakeReader, resetSchema, snapshot, testPool } from './helpers.js';

const pool = testPool();

/** What the fake store answers; tests change it between calls. */
let storeAnswer: () => SubscriptionSnapshot[] = () => [snapshot()];

afterAll(() => pool.end());
beforeEach(async () => {
  // Every test starts from empty tables and a store that answers with the default snapshot.
  storeAnswer = () => [snapshot()];
  await resetSchema(pool);
});
const reader = fakeReader(() => storeAnswer());
const deps: PipelineDeps = { db: pool, readers: { google_play: reader, app_store: reader, stripe: reader } };

const event = (eventId = 'evt_1'): BillingEvent => ({
  source: 'stripe',
  eventId,
  type: 'customer.subscription.updated',
  subscriptionId: 'sub_1',
});

async function rows(sql: string) {
  return (await pool.query<RowDataPacket[]>(sql))[0];
}

describe('applySnapshot', () => {
  it('keeps the most recent read, whatever the order of the writes', async () => {
    expect(await applySnapshot(pool, snapshot({ version: 2000, status: 'grace_period' }))).toBe('inserted');
    expect(await applySnapshot(pool, snapshot({ version: 1000, status: 'active' }))).toBe('stale');
    expect(await applySnapshot(pool, snapshot({ version: 2000, status: 'active' }))).toBe('stale');
    expect(await applySnapshot(pool, snapshot({ version: 3000, status: 'expired' }))).toBe('updated');
    expect(await rows('SELECT status, version FROM subscriptions')).toEqual([{ status: 'expired', version: 3000 }]);
  });

  it('keeps the known user when a newer read has none', async () => {
    await applySnapshot(pool, snapshot({ version: 1000, userId: 'user-1' }));
    await applySnapshot(pool, snapshot({ version: 2000, userId: null }));
    expect(await rows('SELECT user_id FROM subscriptions')).toEqual([{ user_id: 'user-1' }]);
  });
});

describe('syncSubscription', () => {
  it('expires the Google Play purchase token replaced by an upgrade', async () => {
    const old = { source: 'google_play' as const, subscriptionId: 'old-tok' };
    await applySnapshot(pool, snapshot({ ...old, version: 1000 }));
    storeAnswer = () => [
      snapshot({ source: 'google_play', subscriptionId: 'new-tok', version: 2000, replaces: 'old-tok' }),
    ];
    await syncSubscription(deps, 'google_play', 'new-tok');
    expect(await rows('SELECT subscription_id, status FROM subscriptions ORDER BY subscription_id')).toEqual([
      { subscription_id: 'new-tok', status: 'active' },
      { subscription_id: 'old-tok', status: 'expired' },
    ]);
  });
});

describe('processEvent', () => {
  it('processes an event once, then reports redeliveries as duplicates', async () => {
    storeAnswer = () => [snapshot()];
    expect(await processEvent(deps, event())).toBe('processed');
    expect(await processEvent(deps, event())).toBe('duplicate');
    expect(await rows('SELECT status, attempts FROM billing_events')).toEqual([{ status: 'processed', attempts: 2 }]);
  });

  it('leaves the event to the next delivery on a transient error', async () => {
    storeAnswer = () => {
      throw new Error('store API unavailable');
    };
    await expect(processEvent(deps, event())).rejects.toThrow('store API unavailable');
    expect(await rows('SELECT status FROM billing_events')).toEqual([{ status: 'received' }]);

    storeAnswer = () => [snapshot()];
    expect(await processEvent(deps, event())).toBe('processed');
  });

  it('marks a permanent error as failed, and replays it once fixed', async () => {
    storeAnswer = () => {
      throw new PermanentError('unknown subscription');
    };
    expect(await processEvent(deps, event('evt_1'))).toBe('failed');
    expect(await processEvent(deps, event('evt_2'))).toBe('failed');
    expect(await rows('SELECT status, error FROM billing_events ORDER BY id')).toEqual([
      { status: 'failed', error: 'PermanentError: unknown subscription' },
      { status: 'failed', error: 'PermanentError: unknown subscription' },
    ]);

    storeAnswer = () => [snapshot()];
    expect(await replayFailedEvents(deps)).toEqual({ replayed: 2, processed: 2, failed: 0 });
    expect(await rows('SELECT DISTINCT status FROM billing_events')).toEqual([{ status: 'processed' }]);
  });
});

describe('user_entitlements', () => {
  it('lists users with an active or grace-period subscription that has not expired', async () => {
    const day = 86_400_000;
    await applySnapshot(pool, snapshot({ subscriptionId: 'a', userId: 'active' }));
    await applySnapshot(pool, snapshot({ subscriptionId: 'b', userId: 'grace', status: 'grace_period' }));
    await applySnapshot(pool, snapshot({ subscriptionId: 'c', userId: 'on-hold', status: 'on_hold' }));
    await applySnapshot(
      pool,
      snapshot({ subscriptionId: 'd', userId: 'lapsed', expiresAt: new Date(Date.now() - day) }),
    );
    expect(await rows('SELECT user_id FROM user_entitlements ORDER BY user_id')).toEqual([
      { user_id: 'active' },
      { user_id: 'grace' },
    ]);
  });
});
