import { timingSafeEqual } from 'node:crypto';
import express, { type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import { AuthenticationError, errorMessage, isPermanent } from './errors.js';
import { log } from './logger.js';
import { processEvent, replayFailedEvents, syncSubscription, type PipelineDeps } from './pipeline.js';
import { SOURCES, type BillingEvent, type Source } from './subscription.js';

/** Authenticity check and parsing of each store's webhook (see src/sources). */
export interface Webhooks {
  googlePlay(authorization: string | undefined, body: unknown): Promise<BillingEvent | null>;
  appStore(body: unknown): Promise<BillingEvent | null>;
  stripe(rawBody: Buffer, signature: string | undefined): BillingEvent | null;
}

export interface AppDeps extends PipelineDeps {
  webhooks: Webhooks;
  internalApiToken: string;
}

/**
 * HTTP contract with the three stores, identical for all of them:
 *  - 2xx → acknowledged: processed, duplicate, ignored, or failed for a permanent reason
 *    (kept in billing_events for replay);
 *  - 401 → not from the store: rejected, nothing stored;
 *  - 503 → transient failure: the store redelivers later (Pub/Sub with backoff, Apple and
 *    Stripe for several days).
 *
 * Health check path: `/health`, not `/healthz`, which Cloud Run reserves.
 */
export function createApp(deps: AppDeps) {
  const app = express();
  app.disable('x-powered-by');

  app.get('/health', (_req, res) => {
    res.status(200).send('ok');
  });

  function retryLater(res: Response, source: Source, err: unknown) {
    log.warn('transient failure, the store will redeliver', { source, error: errorMessage(err) });
    res.status(503).send('retry');
  }

  // Same steps for every store once the request is verified and parsed.
  async function handle(res: Response, source: Source, verify: () => Promise<BillingEvent | null>) {
    let event: BillingEvent | null;
    try {
      event = await verify();
    } catch (err) {
      // Only the authenticity check can answer 401: an error raised later, while processing a
      // genuine notification, must never tell the store that its request was not genuine.
      if (err instanceof AuthenticationError) {
        log.warn('webhook rejected', { source, error: errorMessage(err) });
        res.status(401).send('unauthorized');
        return;
      }
      retryLater(res, source, err);
      return;
    }
    if (!event) {
      res.status(200).send('ignored');
      return;
    }
    try {
      const outcome = await processEvent(deps, event);
      log.info('event handled', { ...event, outcome });
      res.status(200).send(outcome);
    } catch (err) {
      // processEvent only throws on transient errors: permanent ones come back as 'failed'.
      retryLater(res, source, err);
    }
  }

  app.post('/webhooks/google-play', express.json(), (req, res) =>
    handle(res, 'google_play', () => deps.webhooks.googlePlay(req.get('authorization'), req.body)),
  );

  app.post('/webhooks/app-store', express.json(), (req, res) =>
    handle(res, 'app_store', () => deps.webhooks.appStore(req.body)),
  );

  // Raw body: the signature is computed on the exact bytes Stripe sent, before any JSON parsing.
  app.post('/webhooks/stripe', express.raw({ type: 'application/json' }), (req, res) =>
    handle(res, 'stripe', async () => deps.webhooks.stripe(req.body as Buffer, req.get('stripe-signature'))),
  );

  // ─── Internal routes, for the app's backend and for operations ─────────────────────────────

  const expected = Buffer.from(`Bearer ${deps.internalApiToken}`);
  function internalOnly(req: Request, res: Response, next: NextFunction) {
    const given = Buffer.from(req.get('authorization') ?? '');
    // Constant-time comparison: the response time does not reveal how much of the token matched.
    if (given.length === expected.length && timingSafeEqual(given, expected)) next();
    else res.status(401).send('unauthorized');
  }

  /**
   * Called right after a purchase, with the token the app got from the store (purchase token,
   * transaction id or Stripe subscription id): the app does not have to wait for the
   * notification to unlock access. Returns the stored state.
   */
  const syncBodySchema = z.object({ source: z.enum(SOURCES), subscriptionId: z.string().min(1).max(255) });
  app.post('/subscriptions/sync', internalOnly, express.json(), async (req, res) => {
    const body = syncBodySchema.safeParse(req.body);
    if (!body.success) {
      res.status(400).json({ error: body.error.message });
      return;
    }
    try {
      res.json(await syncSubscription(deps, body.data.source, body.data.subscriptionId));
    } catch (err) {
      const status = isPermanent(err) ? 422 : 503;
      log.warn('sync failed', { ...body.data, error: errorMessage(err) });
      res.status(status).json({ error: errorMessage(err) });
    }
  });

  // Processes the failed events again once their cause is fixed.
  app.post('/events/replay', internalOnly, async (_req, res) => {
    try {
      const summary = await replayFailedEvents(deps);
      log.info('failed events replayed', summary);
      res.json(summary);
    } catch (err) {
      log.error('replay interrupted', { error: errorMessage(err) });
      res.status(503).json({ error: errorMessage(err) });
    }
  });

  /**
   * Last middleware: errors raised before a route handler runs (malformed JSON, body over the
   * 100 kB limit) get a structured log line and a short answer, instead of Express's default
   * HTML page and unstructured stderr output. Its four parameters are what make it an error
   * handler for Express, hence the unused `_next`.
   */
  app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
    const status = typeof err === 'object' && err !== null ? (err as { status?: unknown }).status : undefined;
    const code = typeof status === 'number' && status >= 400 && status < 600 ? status : 500;
    log.warn('request rejected', { path: req.path, status: code, error: errorMessage(err) });
    res.status(code).send(code < 500 ? 'bad request' : 'error');
  });

  return app;
}
