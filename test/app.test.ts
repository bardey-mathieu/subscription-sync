import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp, type Webhooks } from '../src/app.js';
import type { Executor } from '../src/db.js';
import { AuthenticationError } from '../src/errors.js';
import type { BillingEvent, Readers } from '../src/subscription.js';

// HTTP layer only: every path tested here stops before MySQL, or fails on it on purpose.
const TOKEN = 'x'.repeat(32);
const event: BillingEvent = { source: 'stripe', eventId: 'evt_1', type: 't', subscriptionId: 'sub_1' };
const unreachableDb: Executor = {
  execute: (async () => {
    throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
  }) as unknown as Executor['execute'],
};

function app(webhooks: Partial<Webhooks>) {
  const none = async () => null;
  return createApp({
    db: unreachableDb,
    readers: {} as Readers,
    webhooks: { googlePlay: none, appStore: none, stripe: () => null, ...webhooks },
    internalApiToken: TOKEN,
  });
}

describe('webhooks', () => {
  it('answers 401 to a request that fails the authenticity check', async () => {
    const res = await request(
      app({
        appStore: async () => {
          throw new AuthenticationError('bad JWS');
        },
      }),
    )
      .post('/webhooks/app-store')
      .send({ signedPayload: 'x' });
    expect(res.status).toBe(401);
  });

  it('acknowledges a notification this service does not handle', async () => {
    const res = await request(app({})).post('/webhooks/google-play').send({});
    expect(res.status).toBe(200);
    expect(res.text).toBe('ignored');
  });

  it('answers 503 on a transient failure, so that the store redelivers', async () => {
    const res = await request(app({ stripe: () => event }))
      .post('/webhooks/stripe')
      .set('content-type', 'application/json')
      .send('{}');
    expect(res.status).toBe(503);
  });

  it('answers a short 400 to a malformed JSON body', async () => {
    const res = await request(app({}))
      .post('/webhooks/app-store')
      .set('content-type', 'application/json')
      .send('{"signedPayload":');
    expect(res.status).toBe(400);
    expect(res.text).toBe('bad request');
  });

  it('passes the raw body to the Stripe check, byte for byte', async () => {
    let received: Buffer | undefined;
    const body = '{"id": "evt_1",  "spacing": "kept"}';
    await request(
      app({
        stripe: (raw) => {
          received = raw;
          return null;
        },
      }),
    )
      .post('/webhooks/stripe')
      .set('content-type', 'application/json')
      .send(body);
    expect(received?.toString()).toBe(body);
  });
});

describe('internal routes', () => {
  it('require the bearer token', async () => {
    expect((await request(app({})).post('/events/replay')).status).toBe(401);
    expect((await request(app({})).post('/events/replay').set('authorization', 'Bearer wrong')).status).toBe(401);
  });

  it('validate the sync request', async () => {
    const res = await request(app({}))
      .post('/subscriptions/sync')
      .set('authorization', `Bearer ${TOKEN}`)
      .send({ source: 'paypal', subscriptionId: 'x' });
    expect(res.status).toBe(400);
  });
});
