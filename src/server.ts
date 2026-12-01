// Entry point of the Cloud Run service (bundled into dist/server.mjs by `npm run build`).
import Stripe from 'stripe';
import { createApp } from './app.js';
import { loadConfig } from './config.js';
import { createPool } from './db.js';
import { log } from './logger.js';
import {
  createAppStoreApi,
  createAppStoreReader,
  createNotificationParser,
  createVerifiers,
} from './sources/app-store.js';
import {
  createGooglePlayApi,
  createGooglePlayReader,
  createPushVerifier,
  parseNotification,
} from './sources/google-play.js';
import { createStripeReader, parseWebhook } from './sources/stripe.js';

// Fail fast at startup on a bad configuration, rather than on the first notification.
const config = loadConfig();
const pool = createPool(config);

const verifyPush = createPushVerifier({
  audience: config.GOOGLE_PUSH_AUDIENCE,
  serviceAccount: config.GOOGLE_PUSH_SERVICE_ACCOUNT,
});
const apple = {
  bundleId: config.APPLE_BUNDLE_ID,
  appAppleId: config.APPLE_APP_ID,
  issuerId: config.APPLE_ISSUER_ID,
  keyId: config.APPLE_KEY_ID,
  privateKey: config.APPLE_PRIVATE_KEY,
};
const appleVerifiers = createVerifiers(apple);
const stripe = new Stripe(config.STRIPE_SECRET_KEY);

const app = createApp({
  db: pool,
  readers: {
    google_play: createGooglePlayReader(createGooglePlayApi(config.GOOGLE_PLAY_PACKAGE_NAME)),
    app_store: createAppStoreReader(createAppStoreApi(apple, appleVerifiers)),
    stripe: createStripeReader(stripe),
  },
  webhooks: {
    async googlePlay(authorization, body) {
      await verifyPush(authorization);
      return parseNotification(body, config.GOOGLE_PLAY_PACKAGE_NAME);
    },
    appStore: createNotificationParser(appleVerifiers),
    stripe: (rawBody, signature) => parseWebhook(stripe, rawBody, signature, config.STRIPE_WEBHOOK_SECRET),
  },
  internalApiToken: config.INTERNAL_API_TOKEN,
});

const server = app.listen(config.PORT, () => {
  log.info('subscription-sync listening', { port: config.PORT });
});

/**
 * Cloud Run sends SIGTERM and kills the instance 10 s later: stop accepting requests, let the
 * ones in flight finish, then close the pool. Whatever the timer cuts short is not acknowledged
 * and the store redelivers it.
 */
function shutdown(signal: string) {
  log.info(`${signal} received, shutting down`);
  setTimeout(() => process.exit(1), 8_000).unref();
  server.close(() => {
    pool.end().finally(() => process.exit(0));
  });
}
process.once('SIGTERM', () => shutdown('SIGTERM'));
process.once('SIGINT', () => shutdown('SIGINT'));
