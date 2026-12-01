import { readFileSync } from 'node:fs';
import mysql from 'mysql2/promise';
import { enforceStrictMode } from '../src/db.js';
import type { SubscriptionReader, SubscriptionSnapshot } from '../src/subscription.js';

export const MYSQL_URL = process.env.MYSQL_URL ?? 'mysql://billing:billing@127.0.0.1:3306/billing_test';

/**
 * Same flags and SQL mode as the service pool (see src/db.ts).
 * `allowPublicKeyRetrieval`: MySQL 8 authenticates with caching_sha2_password, which needs the
 * server's RSA key on a plain TCP connection. Acceptable for a throwaway test database only.
 * `multipleStatements`: only to load schema/001_init.sql in one call.
 */
export function testPool() {
  return enforceStrictMode(
    mysql.createPool({
      uri: MYSQL_URL,
      flags: ['-FOUND_ROWS'],
      timezone: 'Z',
      multipleStatements: true,
      allowPublicKeyRetrieval: true,
    }),
  );
}

/** Drops and recreates the schema: every test starts from empty tables. */
export async function resetSchema(pool: mysql.Pool) {
  await pool.query('DROP VIEW IF EXISTS user_entitlements');
  await pool.query('DROP TABLE IF EXISTS subscriptions, billing_events');
  await pool.query(readFileSync(new URL('../schema/001_init.sql', import.meta.url), 'utf8'));
}

export const snapshot = (overrides: Partial<SubscriptionSnapshot> = {}): SubscriptionSnapshot => ({
  source: 'stripe',
  subscriptionId: 'sub_1',
  userId: 'user-1',
  productId: 'price_monthly',
  status: 'active',
  autoRenewing: true,
  expiresAt: new Date(Date.now() + 86_400_000),
  environment: 'production',
  version: 1000,
  ...overrides,
});

/** A store whose answer the test controls: a snapshot, or an error to throw. */
export function fakeReader(answer: () => SubscriptionSnapshot[]): SubscriptionReader {
  return { read: async () => answer() };
}
