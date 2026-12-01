import {
  APIError,
  APIException,
  AppStoreServerAPIClient,
  AutoRenewStatus,
  Environment,
  SignedDataVerifier,
  Status,
  Type,
  VerificationException,
  VerificationStatus,
  type JWSRenewalInfoDecodedPayload,
  type JWSTransactionDecodedPayload,
} from '@apple/app-store-server-library';
import { z } from 'zod';
import { AuthenticationError, PermanentError, isPermanentHttpStatus } from '../errors.js';
import type { BillingEvent, SubscriptionReader, SubscriptionSnapshot, SubscriptionStatus } from '../subscription.js';
import { APPLE_ROOT_CA_G3 } from './apple-root-ca.js';

type AppleEnvironment = 'production' | 'sandbox';

export interface AppStoreOptions {
  bundleId: string;
  appAppleId: number;
  issuerId: string;
  keyId: string;
  privateKey: string;
}

/**
 * One verifier per environment: the production app also receives sandbox data (App Review and
 * TestFlight purchases). Each verifier checks the JWS signature, the x5c chain up to Apple's
 * root CA (with OCSP revocation checks), the bundle id and the environment.
 */
export function createVerifiers(o: AppStoreOptions): Record<AppleEnvironment, SignedDataVerifier> {
  const roots = [Buffer.from(APPLE_ROOT_CA_G3)];
  return {
    production: new SignedDataVerifier(roots, true, Environment.PRODUCTION, o.bundleId, o.appAppleId),
    sandbox: new SignedDataVerifier(roots, true, Environment.SANDBOX, o.bundleId),
  };
}

// ─── Webhook: App Store Server Notifications V2 ──────────────────────────────────────────────

const bodySchema = z.object({ signedPayload: z.string().min(1) });

/**
 * Verifies a notification and turns it into a billing event, or null for what this service does
 * not handle (TEST notifications, one-time purchases). Apple keeps the same notificationUUID on
 * every retry: it is the idempotency key.
 */
export function createNotificationParser(verifiers: Record<AppleEnvironment, SignedDataVerifier>) {
  return async (body: unknown): Promise<BillingEvent | null> => {
    const parsed = bodySchema.safeParse(body);
    if (!parsed.success) throw new AuthenticationError('missing signedPayload');

    // The environment is only known once decoded: try production, then sandbox.
    let environment: AppleEnvironment = 'production';
    let notification;
    try {
      notification = await verify(() => verifiers.production.verifyAndDecodeNotification(parsed.data.signedPayload));
    } catch (err) {
      if (!(err instanceof WrongEnvironment)) throw err;
      environment = 'sandbox';
      notification = await verify(() => verifiers.sandbox.verifyAndDecodeNotification(parsed.data.signedPayload));
    }

    const signedTransaction = notification.data?.signedTransactionInfo;
    if (!signedTransaction || !notification.notificationUUID || !notification.notificationType) return null;
    const transaction = await verify(() => verifiers[environment].verifyAndDecodeTransaction(signedTransaction));
    if (transaction.type !== Type.AUTO_RENEWABLE_SUBSCRIPTION || !transaction.originalTransactionId) return null;

    return {
      source: 'app_store',
      eventId: notification.notificationUUID,
      type: [notification.notificationType, notification.subtype].filter(Boolean).join('/'),
      subscriptionId: transaction.originalTransactionId,
    };
  };
}

/**
 * JWS signed for the other environment. An AuthenticationError, so that a payload valid in
 * neither environment ends up as a 401, not as a transient failure the store would retry.
 */
class WrongEnvironment extends AuthenticationError {}

/**
 * Turns the library's verification errors into ours: a failed OCSP check (network) stays
 * transient, any other failure means the data is not genuine.
 */
async function verify<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (!(err instanceof VerificationException)) throw err;
    if (err.status === VerificationStatus.INVALID_ENVIRONMENT) {
      throw new WrongEnvironment('App Store JWS signed for another environment');
    }
    if (err.status === VerificationStatus.RETRYABLE_VERIFICATION_FAILURE) throw err;
    throw new AuthenticationError(`App Store JWS verification failed (status ${err.status})`);
  }
}

// ─── Reader: App Store Server API ────────────────────────────────────────────────────────────

/** One subscription of the customer, with its JWS already verified and decoded. */
export interface DecodedStatus {
  status: Status;
  transaction: JWSTransactionDecodedPayload;
  renewal: JWSRenewalInfoDecodedPayload | undefined;
}

/** The call used, so that tests can replace it. Returns null when the id is unknown in this environment. */
export interface AppStoreApi {
  getStatuses(transactionId: string, environment: AppleEnvironment): Promise<DecodedStatus[] | null>;
}

/** Real client: Get All Subscription Statuses, authenticated with the In-App Purchase key. */
export function createAppStoreApi(
  o: AppStoreOptions,
  verifiers: Record<AppleEnvironment, SignedDataVerifier>,
): AppStoreApi {
  const clients = {
    production: new AppStoreServerAPIClient(o.privateKey, o.keyId, o.issuerId, o.bundleId, Environment.PRODUCTION),
    sandbox: new AppStoreServerAPIClient(o.privateKey, o.keyId, o.issuerId, o.bundleId, Environment.SANDBOX),
  };
  return {
    async getStatuses(transactionId, environment) {
      let response;
      try {
        response = await clients[environment].getAllSubscriptionStatuses(transactionId);
      } catch (err) {
        if (!(err instanceof APIException)) throw err;
        if (err.apiError === APIError.TRANSACTION_ID_NOT_FOUND) return null;
        if (isPermanentHttpStatus(err.httpStatusCode)) {
          throw new PermanentError(`App Store Server API: ${err.httpStatusCode} ${err.apiError}`);
        }
        throw err;
      }
      const verifier = verifiers[environment];
      const items = (response.data ?? []).flatMap((group) => group.lastTransactions ?? []);
      return Promise.all(
        items.map(async (item) => ({
          status: item.status as Status,
          transaction: await verifyApiData(() => verifier.verifyAndDecodeTransaction(item.signedTransactionInfo ?? '')),
          renewal: item.signedRenewalInfo
            ? await verifyApiData(() => verifier.verifyAndDecodeRenewalInfo(item.signedRenewalInfo ?? ''))
            : undefined,
        })),
      );
    },
  };
}

/**
 * Same checks as `verify`, for data that came back from Apple's API over TLS rather than from an
 * incoming request. A failure here does not mean the caller is an impostor (an AuthenticationError
 * would be answered 401 to the store): it means data this code cannot accept, typically a
 * misconfigured bundle id. Permanent, so the event is kept as failed and replayed once fixed.
 */
async function verifyApiData<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await verify(fn);
  } catch (err) {
    if (err instanceof AuthenticationError) throw new PermanentError(err.message);
    throw err;
  }
}

const STATUSES: Record<Status, SubscriptionStatus> = {
  [Status.ACTIVE]: 'active',
  [Status.EXPIRED]: 'expired',
  [Status.BILLING_RETRY]: 'on_hold',
  [Status.BILLING_GRACE_PERIOD]: 'grace_period',
  [Status.REVOKED]: 'revoked',
};

/** Maps one decoded status onto the common model. Pure function. */
export function toSnapshot(s: DecodedStatus, environment: AppleEnvironment, version: number): SubscriptionSnapshot {
  const status = STATUSES[s.status];
  const { originalTransactionId, productId, expiresDate, appAccountToken } = s.transaction;
  if (!status || !originalTransactionId || !productId) {
    throw new PermanentError(`unexpected App Store subscription (status ${s.status})`);
  }
  // During the grace period the paid period is over: access lasts until the grace period ends.
  const end = status === 'grace_period' ? (s.renewal?.gracePeriodExpiresDate ?? expiresDate) : expiresDate;
  return {
    source: 'app_store',
    subscriptionId: originalTransactionId,
    // appAccountToken is a UUID chosen by the app at purchase time: the app's user id, or a
    // UUID it maps to one.
    userId: appAccountToken ?? null,
    productId,
    status,
    autoRenewing: status !== 'expired' && status !== 'revoked' && s.renewal?.autoRenewStatus === AutoRenewStatus.ON,
    expiresAt: end ? new Date(end) : null,
    environment,
    version,
  };
}

/**
 * Accepts any transaction id of the subscription (the app sends the one it just got). Returns
 * every subscription of the same customer: they are all fresh, so all of them are stored.
 */
export function createAppStoreReader(api: AppStoreApi): SubscriptionReader {
  return {
    async read(transactionId) {
      const version = Date.now();
      let environment: AppleEnvironment = 'production';
      let statuses = await api.getStatuses(transactionId, environment);
      if (statuses === null) {
        // Apple's recommendation: an id unknown in production may be a sandbox one (App Review).
        environment = 'sandbox';
        statuses = await api.getStatuses(transactionId, environment);
      }
      if (statuses === null) throw new PermanentError(`unknown App Store transaction ${transactionId}`);
      return statuses.map((s) => toSnapshot(s, environment, version));
    },
  };
}
