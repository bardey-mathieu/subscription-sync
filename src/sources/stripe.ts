import Stripe from 'stripe';
import { AuthenticationError, PermanentError, isPermanentHttpStatus } from '../errors.js';
import type { BillingEvent, SubscriptionReader, SubscriptionSnapshot, SubscriptionStatus } from '../subscription.js';

// ─── Webhook ─────────────────────────────────────────────────────────────────────────────────

/**
 * Verifies the Stripe-Signature header (HMAC of the raw body with the endpoint secret, with a
 * 5-minute tolerance against replays) and turns the event into a billing event, or null for
 * event types that do not concern a subscription. Stripe keeps the same event id on every
 * retry: it is the idempotency key.
 *
 * Only `customer.subscription.*` events are needed: every change that matters here, including
 * a renewal payment that fails or waits for 3-D Secure, moves the subscription's status and
 * fires `customer.subscription.updated`.
 */
export function parseWebhook(
  stripe: Stripe,
  rawBody: Buffer,
  signature: string | undefined,
  endpointSecret: string,
): BillingEvent | null {
  if (!signature) throw new AuthenticationError('missing Stripe-Signature header');
  let event: Stripe.Event;
  try {
    event = stripe.webhooks.constructEvent(rawBody, signature, endpointSecret);
  } catch (err) {
    throw new AuthenticationError(`invalid Stripe signature: ${(err as Error).message}`);
  }
  if (!event.type.startsWith('customer.subscription.')) return null;
  return {
    source: 'stripe',
    eventId: event.id,
    type: event.type,
    subscriptionId: (event.data.object as Stripe.Subscription).id,
  };
}

// ─── Reader: Stripe API ──────────────────────────────────────────────────────────────────────

const STATUSES: Record<string, SubscriptionStatus> = {
  trialing: 'active',
  active: 'active',
  // First payment not completed, typically waiting for 3-D Secure (expires after 23 hours).
  incomplete: 'pending',
  incomplete_expired: 'expired',
  // Renewal failed, Stripe retries (Smart Retries); access kept meanwhile.
  past_due: 'grace_period',
  // Retries exhausted, subscription kept open: access suspended until an invoice is paid.
  unpaid: 'on_hold',
  paused: 'paused',
  canceled: 'expired',
};

/** Maps a Stripe subscription onto the common model. Pure function. */
export function toSnapshot(sub: Stripe.Subscription, version: number): SubscriptionSnapshot {
  const status = STATUSES[sub.status];
  const item = sub.items.data[0];
  if (!status || !item) throw new PermanentError(`unexpected Stripe subscription (status ${sub.status})`);
  // Since API version 2025-03-31, the billing period is on each item, not on the subscription.
  const periodEnd = Math.max(...sub.items.data.map((i) => i.current_period_end));
  return {
    source: 'stripe',
    subscriptionId: sub.id,
    // Set by the app's backend when it creates the subscription (or the Checkout Session).
    userId: sub.metadata.userId ?? null,
    productId: item.price.id,
    status,
    autoRenewing: status !== 'expired' && !sub.cancel_at_period_end && sub.cancel_at === null,
    expiresAt: new Date(periodEnd * 1000),
    environment: sub.livemode ? 'production' : 'sandbox',
    version,
  };
}

export function createStripeReader(stripe: Stripe): SubscriptionReader {
  return {
    async read(subscriptionId) {
      const version = Date.now();
      try {
        return [toSnapshot(await stripe.subscriptions.retrieve(subscriptionId), version)];
      } catch (err) {
        if (err instanceof Stripe.errors.StripeError && isPermanentHttpStatus(err.statusCode)) {
          throw new PermanentError(`Stripe API: ${err.message}`);
        }
        throw err;
      }
    },
  };
}
