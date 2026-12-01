/**
 * The stores this service accepts subscriptions from. The list is the single source of truth for
 * the `Source` type and for request validation; schema/001_init.sql repeats it in its ENUMs.
 */
export const SOURCES = ['google_play', 'app_store', 'stripe'] as const;

export type Source = (typeof SOURCES)[number];

/**
 * One status vocabulary for the three stores. Each source module maps its own states onto it
 * (see the table in the README).
 *
 * There is no `canceled` status on purpose: a subscription whose user turned off renewal is
 * still paid for until the end of the period. It stays `active` with `autoRenewing: false`,
 * then becomes `expired`.
 */
export type SubscriptionStatus =
  /** Bought, payment not confirmed yet (Google pending purchase, Stripe waiting for 3-D Secure). */
  | 'pending'
  /** Paid for the current period. */
  | 'active'
  /** Renewal payment failed, the store retries and the user keeps access meanwhile. */
  | 'grace_period'
  /** Renewal payment failed, the store retries and access is suspended meanwhile. */
  | 'on_hold'
  /** Paused by the user (Google Play, Stripe). */
  | 'paused'
  /** Ended: not renewed, canceled at period end, or payment never recovered. */
  | 'expired'
  /** Refunded or revoked by the store: access removed before the end of the period. */
  | 'revoked';

/**
 * The state of one subscription, as read from its store's API at a given time. Notifications
 * only say "something changed": this snapshot is what gets stored.
 */
export interface SubscriptionSnapshot {
  source: Source;
  /** Google Play purchase token, App Store original transaction id or Stripe subscription id. */
  subscriptionId: string;
  /** The app's user id, as attached to the purchase in the store. Null if none was attached. */
  userId: string | null;
  productId: string;
  status: SubscriptionStatus;
  autoRenewing: boolean;
  /** End of the paid period, or of the grace period while in `grace_period`. */
  expiresAt: Date | null;
  environment: 'production' | 'sandbox';
  /**
   * When the state was read, in milliseconds since the epoch, taken *before* the API call. A
   * snapshot only replaces a strictly older one: of two concurrent reads, the later one wins.
   */
  version: number;
  /** Google Play only: purchase token this one replaces (upgrade, downgrade, resubscription). */
  replaces?: string;
}

/** A store notification that passed its authenticity check, reduced to what processing needs. */
export interface BillingEvent {
  source: Source;
  /** The store's own id for this notification, used as idempotency key. */
  eventId: string;
  /** The store's event type, kept in the journal for diagnosis only. */
  type: string;
  subscriptionId: string;
}

/** Per source: reads a subscription from the store and returns its current state. */
export interface SubscriptionReader {
  /**
   * Throws a PermanentError when the store does not know the subscription. May return several
   * snapshots: the App Store answers with every subscription of the same customer.
   */
  read(subscriptionId: string): Promise<SubscriptionSnapshot[]>;
}

export type Readers = Record<Source, SubscriptionReader>;
