import { androidpublisher, type androidpublisher_v3 } from '@googleapis/androidpublisher';
import { GoogleAuth, OAuth2Client } from 'google-auth-library';
import { z } from 'zod';
import { AuthenticationError, PermanentError, isPermanentHttpStatus } from '../errors.js';
import type { BillingEvent, SubscriptionReader, SubscriptionSnapshot, SubscriptionStatus } from '../subscription.js';

type Purchase = androidpublisher_v3.Schema$SubscriptionPurchaseV2;

// ─── Webhook: Real-time developer notifications, pushed by a Pub/Sub subscription ───────────

/**
 * Checks that the request comes from our Pub/Sub push subscription: Google signs it with an
 * OIDC token for the configured service account and audience. Needed because the service also
 * receives the App Store and Stripe webhooks, so it cannot be closed with Cloud Run IAM.
 */
export function createPushVerifier(options: { audience: string; serviceAccount: string }) {
  const client = new OAuth2Client();
  return async (authorization: string | undefined): Promise<void> => {
    const token = authorization?.match(/^Bearer (.+)$/)?.[1];
    if (!token) throw new AuthenticationError('missing bearer token');
    let payload;
    try {
      // Checks the signature against Google's public keys, the expiry and the audience.
      payload = (await client.verifyIdToken({ idToken: token, audience: options.audience })).getPayload();
    } catch (err) {
      throw new AuthenticationError(`invalid OIDC token: ${(err as Error).message}`);
    }
    if (payload?.email !== options.serviceAccount || payload.email_verified !== true) {
      throw new AuthenticationError('OIDC token issued for another service account');
    }
  };
}

const pushBodySchema = z.object({
  message: z.object({ messageId: z.string().min(1), data: z.string() }),
});

/** Payload published by Google Play (only the fields used here). */
const rtdnSchema = z.object({
  packageName: z.string(),
  subscriptionNotification: z.object({ notificationType: z.number(), purchaseToken: z.string().min(1) }).optional(),
  voidedPurchaseNotification: z
    .object({ purchaseToken: z.string().min(1), productType: z.number() }) // productType 1 = subscription
    .optional(),
});

/**
 * Turns a push request into a billing event, or null for what this service does not handle
 * (test notifications, one-time products, another app). Pub/Sub keeps the same messageId on
 * every redelivery: it is the idempotency key.
 */
export function parseNotification(body: unknown, packageName: string): BillingEvent | null {
  const push = pushBodySchema.safeParse(body);
  if (!push.success) return null;
  let data: unknown;
  try {
    data = JSON.parse(Buffer.from(push.data.message.data, 'base64').toString('utf8'));
  } catch {
    return null;
  }
  const rtdn = rtdnSchema.safeParse(data);
  if (!rtdn.success || rtdn.data.packageName !== packageName) return null;

  const { subscriptionNotification: sub, voidedPurchaseNotification: voided } = rtdn.data;
  const eventId = push.data.message.messageId;
  if (sub) {
    return {
      source: 'google_play',
      eventId,
      type: `subscription:${sub.notificationType}`,
      subscriptionId: sub.purchaseToken,
    };
  }
  if (voided?.productType === 1) {
    return { source: 'google_play', eventId, type: 'voided', subscriptionId: voided.purchaseToken };
  }
  return null;
}

// ─── Reader: Google Play Developer API ───────────────────────────────────────────────────────

/** The two calls used, so that tests can replace them. */
export interface GooglePlayApi {
  get(purchaseToken: string): Promise<Purchase>;
  acknowledge(purchaseToken: string, productId: string): Promise<void>;
}

/**
 * Real API client. Credentials come from the environment (Application Default Credentials):
 * on Cloud Run, the service account, which must be invited in Play Console with the
 * "View financial data" and "Manage orders and subscriptions" permissions.
 */
export function createGooglePlayApi(packageName: string): GooglePlayApi {
  const api = androidpublisher({
    version: 'v3',
    auth: new GoogleAuth({ scopes: ['https://www.googleapis.com/auth/androidpublisher'] }),
  });
  return {
    async get(token) {
      return (await api.purchases.subscriptionsv2.get({ packageName, token })).data;
    },
    // subscriptionsv2 has no acknowledge call: this is the v1 endpoint, whose URL includes the
    // product id (`subscriptionId`). Without it the client throws before sending anything.
    async acknowledge(token, productId) {
      await api.purchases.subscriptions.acknowledge({ packageName, subscriptionId: productId, token });
    },
  };
}

const STATUSES: Record<string, SubscriptionStatus> = {
  SUBSCRIPTION_STATE_PENDING: 'pending',
  SUBSCRIPTION_STATE_ACTIVE: 'active',
  // Renewal turned off by the user: still paid until expiryTime, then EXPIRED.
  SUBSCRIPTION_STATE_CANCELED: 'active',
  SUBSCRIPTION_STATE_IN_GRACE_PERIOD: 'grace_period',
  SUBSCRIPTION_STATE_ON_HOLD: 'on_hold',
  SUBSCRIPTION_STATE_PAUSED: 'paused',
  SUBSCRIPTION_STATE_EXPIRED: 'expired',
  SUBSCRIPTION_STATE_PENDING_PURCHASE_CANCELED: 'expired',
};

/** Maps a subscriptionsv2 resource onto the common model. Pure function. */
export function toSnapshot(purchaseToken: string, purchase: Purchase, version: number): SubscriptionSnapshot {
  const status = STATUSES[purchase.subscriptionState ?? ''];
  const item = purchase.lineItems?.[0];
  if (!status || !item?.productId) {
    throw new PermanentError(`unexpected Google Play subscription (state ${purchase.subscriptionState})`);
  }
  // A purchase can have several line items (add-ons): it lasts as long as the last one.
  const expiries = (purchase.lineItems ?? []).flatMap((i) => (i.expiryTime ? [Date.parse(i.expiryTime)] : []));
  return {
    source: 'google_play',
    subscriptionId: purchaseToken,
    userId: purchase.externalAccountIdentifiers?.obfuscatedExternalAccountId ?? null,
    productId: item.productId,
    status,
    autoRenewing: status !== 'expired' && item.autoRenewingPlan?.autoRenewEnabled === true,
    expiresAt: expiries.length > 0 ? new Date(Math.max(...expiries)) : null,
    environment: purchase.testPurchase ? 'sandbox' : 'production',
    version,
    ...(purchase.linkedPurchaseToken ? { replaces: purchase.linkedPurchaseToken } : {}),
  };
}

export function createGooglePlayReader(api: GooglePlayApi): SubscriptionReader {
  return {
    async read(purchaseToken) {
      const version = Date.now();
      const purchase = await call(() => api.get(purchaseToken));
      const snapshot = toSnapshot(purchaseToken, purchase, version);
      // Google refunds a purchase that is not acknowledged within 3 days. Acknowledging is
      // idempotent on Google's side, so a redelivered notification can safely do it again.
      if (
        purchase.acknowledgementState === 'ACKNOWLEDGEMENT_STATE_PENDING' &&
        (snapshot.status === 'active' || snapshot.status === 'grace_period')
      ) {
        await call(() => api.acknowledge(purchaseToken, snapshot.productId));
      }
      return [snapshot];
    },
  };
}

/** Turns the API's final 4xx answers (unknown token, purchase older than 60 days: 410) into permanent errors. */
async function call<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    const status = (err as { status?: number }).status;
    if (isPermanentHttpStatus(status)) throw new PermanentError(`Google Play API: ${(err as Error).message}`);
    throw err;
  }
}
