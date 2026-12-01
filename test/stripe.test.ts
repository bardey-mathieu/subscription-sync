import Stripe from 'stripe';
import { describe, expect, it } from 'vitest';
import { AuthenticationError, PermanentError } from '../src/errors.js';
import { createStripeReader, parseWebhook, toSnapshot } from '../src/sources/stripe.js';

const stripe = new Stripe('sk_test_unused');
const SECRET = 'whsec_test_secret';
const PERIOD_END = Date.parse('2026-12-31T10:00:00Z') / 1000;

const subscription = (status: string, extra: object = {}) =>
  ({
    id: 'sub_123',
    status,
    livemode: false,
    cancel_at_period_end: false,
    cancel_at: null,
    metadata: { userId: 'user-1' },
    items: { data: [{ price: { id: 'price_monthly' }, current_period_end: PERIOD_END }] },
    ...extra,
  }) as unknown as Stripe.Subscription;

/** A webhook body signed the way Stripe signs it. */
function signed(type: string, object: object) {
  const payload = JSON.stringify({ id: 'evt_1', type, data: { object } });
  const signature = stripe.webhooks.generateTestHeaderString({ payload, secret: SECRET });
  return { body: Buffer.from(payload), signature };
}

describe('parseWebhook', () => {
  it('accepts a correctly signed subscription event, keyed on the event id', () => {
    const { body, signature } = signed('customer.subscription.updated', { id: 'sub_123' });
    expect(parseWebhook(stripe, body, signature, SECRET)).toEqual({
      source: 'stripe',
      eventId: 'evt_1',
      type: 'customer.subscription.updated',
      subscriptionId: 'sub_123',
    });
  });

  it('rejects a tampered body or a missing signature', () => {
    const { signature } = signed('customer.subscription.updated', { id: 'sub_123' });
    const tampered = Buffer.from(JSON.stringify({ id: 'evt_1', type: 'customer.subscription.updated' }));
    expect(() => parseWebhook(stripe, tampered, signature, SECRET)).toThrow(AuthenticationError);
    expect(() => parseWebhook(stripe, tampered, undefined, SECRET)).toThrow(AuthenticationError);
  });

  it('ignores events that are not about a subscription', () => {
    const { body, signature } = signed('charge.succeeded', { id: 'ch_1' });
    expect(parseWebhook(stripe, body, signature, SECRET)).toBeNull();
  });
});

describe('toSnapshot', () => {
  it.each([
    ['trialing', 'active'],
    ['active', 'active'],
    ['incomplete', 'pending'],
    ['past_due', 'grace_period'],
    ['unpaid', 'on_hold'],
    ['paused', 'paused'],
    ['canceled', 'expired'],
    ['incomplete_expired', 'expired'],
  ])('%s → %s', (status, expected) => {
    expect(toSnapshot(subscription(status), 7).status).toBe(expected);
  });

  it('maps the subscription, with the period end taken from its items', () => {
    expect(toSnapshot(subscription('active'), 7)).toEqual({
      source: 'stripe',
      subscriptionId: 'sub_123',
      userId: 'user-1',
      productId: 'price_monthly',
      status: 'active',
      autoRenewing: true,
      expiresAt: new Date(PERIOD_END * 1000),
      environment: 'sandbox',
      version: 7,
    });
  });

  it('stops auto-renewal when the subscription is set to cancel', () => {
    expect(toSnapshot(subscription('active', { cancel_at_period_end: true }), 7).autoRenewing).toBe(false);
  });

  it('turns "no such subscription" (404) into a permanent error', async () => {
    const fake = {
      subscriptions: {
        retrieve: async () => {
          throw new Stripe.errors.StripeInvalidRequestError({ message: 'No such subscription', statusCode: 404 });
        },
      },
    } as unknown as Stripe;
    await expect(createStripeReader(fake).read('sub_x')).rejects.toBeInstanceOf(PermanentError);
  });
});
