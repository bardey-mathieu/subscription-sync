import { describe, expect, it, vi } from 'vitest';
import { PermanentError } from '../src/errors.js';
import {
  createGooglePlayReader,
  parseNotification,
  toSnapshot,
  type GooglePlayApi,
} from '../src/sources/google-play.js';

const PACKAGE = 'com.example.app';

const purchase = (state: string, extra: object = {}) => ({
  subscriptionState: state,
  acknowledgementState: 'ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED',
  externalAccountIdentifiers: { obfuscatedExternalAccountId: 'user-1' },
  lineItems: [
    { productId: 'premium', expiryTime: '2026-12-31T10:00:00Z', autoRenewingPlan: { autoRenewEnabled: true } },
  ],
  ...extra,
});

const push = (data: object, messageId = 'm1') => ({
  message: { messageId, data: Buffer.from(JSON.stringify({ packageName: PACKAGE, ...data })).toString('base64') },
});

describe('parseNotification', () => {
  it('keys a subscription notification on the Pub/Sub message id', () => {
    const body = push({ subscriptionNotification: { notificationType: 4, purchaseToken: 'tok' } }, 'msg-42');
    expect(parseNotification(body, PACKAGE)).toEqual({
      source: 'google_play',
      eventId: 'msg-42',
      type: 'subscription:4',
      subscriptionId: 'tok',
    });
  });

  it('handles voided subscriptions, ignores voided one-time products', () => {
    expect(
      parseNotification(push({ voidedPurchaseNotification: { purchaseToken: 't', productType: 1 } }), PACKAGE),
    ).toMatchObject({ type: 'voided', subscriptionId: 't' });
    expect(
      parseNotification(push({ voidedPurchaseNotification: { purchaseToken: 't', productType: 2 } }), PACKAGE),
    ).toBeNull();
  });

  it('ignores test notifications, other apps and malformed bodies', () => {
    expect(parseNotification(push({ testNotification: { version: '1.0' } }), PACKAGE)).toBeNull();
    expect(
      parseNotification(push({ subscriptionNotification: { notificationType: 4, purchaseToken: 't' } }), 'other.app'),
    ).toBeNull();
    expect(parseNotification({ message: { messageId: 'm', data: 'not base64 json' } }, PACKAGE)).toBeNull();
    expect(parseNotification({}, PACKAGE)).toBeNull();
  });
});

describe('toSnapshot', () => {
  it.each([
    ['SUBSCRIPTION_STATE_ACTIVE', 'active', true],
    ['SUBSCRIPTION_STATE_CANCELED', 'active', true],
    ['SUBSCRIPTION_STATE_IN_GRACE_PERIOD', 'grace_period', true],
    ['SUBSCRIPTION_STATE_ON_HOLD', 'on_hold', true],
    ['SUBSCRIPTION_STATE_PAUSED', 'paused', true],
    ['SUBSCRIPTION_STATE_PENDING', 'pending', true],
    ['SUBSCRIPTION_STATE_EXPIRED', 'expired', false],
  ])('%s → %s', (state, status, autoRenewing) => {
    expect(toSnapshot('tok', purchase(state), 7)).toMatchObject({ status, autoRenewing });
  });

  it('reads the user, the product, the end of the period and the environment', () => {
    expect(toSnapshot('tok', purchase('SUBSCRIPTION_STATE_ACTIVE', { testPurchase: {} }), 7)).toEqual({
      source: 'google_play',
      subscriptionId: 'tok',
      userId: 'user-1',
      productId: 'premium',
      status: 'active',
      autoRenewing: true,
      expiresAt: new Date('2026-12-31T10:00:00Z'),
      environment: 'sandbox',
      version: 7,
    });
  });

  it('keeps the purchase token it replaces', () => {
    const p = purchase('SUBSCRIPTION_STATE_ACTIVE', { linkedPurchaseToken: 'old-tok' });
    expect(toSnapshot('tok', p, 7).replaces).toBe('old-tok');
  });

  it('rejects an unknown state as a permanent error', () => {
    expect(() => toSnapshot('tok', purchase('SOMETHING_NEW'), 7)).toThrow(PermanentError);
  });
});

describe('reader', () => {
  const api = (p: object): GooglePlayApi => ({
    get: vi.fn(async () => p),
    acknowledge: vi.fn(async () => {}),
  });

  it('acknowledges a paid purchase that is not acknowledged yet', async () => {
    const fake = api(purchase('SUBSCRIPTION_STATE_ACTIVE', { acknowledgementState: 'ACKNOWLEDGEMENT_STATE_PENDING' }));
    await createGooglePlayReader(fake).read('tok');
    // The v1 acknowledge endpoint needs the product id in its URL.
    expect(fake.acknowledge).toHaveBeenCalledWith('tok', 'premium');
  });

  it('does not acknowledge a pending payment', async () => {
    const fake = api(purchase('SUBSCRIPTION_STATE_PENDING', { acknowledgementState: 'ACKNOWLEDGEMENT_STATE_PENDING' }));
    await createGooglePlayReader(fake).read('tok');
    expect(fake.acknowledge).not.toHaveBeenCalled();
  });

  it('turns a final 4xx (purchase too old: 410) into a permanent error, keeps 5xx transient', async () => {
    const failing = (status: number): GooglePlayApi => ({
      get: async () => {
        throw Object.assign(new Error(`HTTP ${status}`), { status });
      },
      acknowledge: async () => {},
    });
    await expect(createGooglePlayReader(failing(410)).read('tok')).rejects.toBeInstanceOf(PermanentError);
    await expect(createGooglePlayReader(failing(503)).read('tok')).rejects.not.toBeInstanceOf(PermanentError);
  });
});
