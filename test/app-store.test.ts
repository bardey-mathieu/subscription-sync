import { AutoRenewStatus, Status, Type } from '@apple/app-store-server-library';
import { describe, expect, it, vi } from 'vitest';
import { PermanentError } from '../src/errors.js';
import { createAppStoreReader, toSnapshot, type AppStoreApi, type DecodedStatus } from '../src/sources/app-store.js';

const EXPIRES = Date.parse('2026-12-31T10:00:00Z');
const GRACE_END = Date.parse('2027-01-15T10:00:00Z');

const decoded = (status: Status, autoRenew = AutoRenewStatus.ON): DecodedStatus => ({
  status,
  transaction: {
    originalTransactionId: '2000000123',
    productId: 'premium.monthly',
    expiresDate: EXPIRES,
    appAccountToken: '7b3e7c55-3c5f-4d2a-9d0e-6c1f2b8a9e10',
    type: Type.AUTO_RENEWABLE_SUBSCRIPTION,
  },
  renewal: { autoRenewStatus: autoRenew, gracePeriodExpiresDate: GRACE_END },
});

describe('toSnapshot', () => {
  it.each([
    [Status.ACTIVE, 'active', true],
    [Status.BILLING_RETRY, 'on_hold', true],
    [Status.EXPIRED, 'expired', false],
    [Status.REVOKED, 'revoked', false],
  ])('status %i → %s', (status, expected, autoRenewing) => {
    expect(toSnapshot(decoded(status), 'production', 7)).toMatchObject({ status: expected, autoRenewing });
  });

  it('maps the subscription, user and environment', () => {
    expect(toSnapshot(decoded(Status.ACTIVE, AutoRenewStatus.OFF), 'sandbox', 7)).toEqual({
      source: 'app_store',
      subscriptionId: '2000000123',
      userId: '7b3e7c55-3c5f-4d2a-9d0e-6c1f2b8a9e10',
      productId: 'premium.monthly',
      status: 'active',
      autoRenewing: false,
      expiresAt: new Date(EXPIRES),
      environment: 'sandbox',
      version: 7,
    });
  });

  it('gives access until the end of the grace period, not of the paid period', () => {
    const s = toSnapshot(decoded(Status.BILLING_GRACE_PERIOD), 'production', 7);
    expect(s).toMatchObject({ status: 'grace_period', expiresAt: new Date(GRACE_END) });
  });

  it('rejects an unknown status as a permanent error', () => {
    expect(() => toSnapshot(decoded(9 as Status), 'production', 7)).toThrow(PermanentError);
  });
});

describe('reader', () => {
  it('falls back to the sandbox for an id unknown in production (App Review purchases)', async () => {
    const api: AppStoreApi = {
      getStatuses: vi.fn(async (_id, env) => (env === 'production' ? null : [decoded(Status.ACTIVE)])),
    };
    const [snapshot] = await createAppStoreReader(api).read('2000000456');
    expect(snapshot).toMatchObject({ environment: 'sandbox', status: 'active' });
    expect(api.getStatuses).toHaveBeenCalledTimes(2);
  });

  it('fails permanently when neither environment knows the id', async () => {
    const api: AppStoreApi = { getStatuses: async () => null };
    await expect(createAppStoreReader(api).read('42')).rejects.toBeInstanceOf(PermanentError);
  });
});
