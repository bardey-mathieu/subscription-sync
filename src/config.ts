import { z } from 'zod';

/** Environment of the service, validated once at startup (see .env.example). */
const schema = z.object({
  PORT: z.coerce.number().int().positive().default(8080),

  MYSQL_URL: z.url(),
  /** Cloud SQL Unix socket mounted by Cloud Run (/cloudsql/PROJECT:REGION:INSTANCE); overrides the URL's host. */
  MYSQL_SOCKET_PATH: z.string().optional(),
  /** Keep it small: max Cloud Run instances × pool size must stay below MySQL's max_connections. */
  MYSQL_POOL_SIZE: z.coerce.number().int().min(1).max(50).default(5),

  /** Bearer token of the internal routes (/subscriptions/sync, /events/replay). */
  INTERNAL_API_TOKEN: z.string().min(32),

  GOOGLE_PLAY_PACKAGE_NAME: z.string().min(1),
  /** Audience set on the Pub/Sub push subscription (usually the full URL of /webhooks/google-play). */
  GOOGLE_PUSH_AUDIENCE: z.string().min(1),
  /** Service account the push subscription signs its requests with. */
  GOOGLE_PUSH_SERVICE_ACCOUNT: z.email(),

  APPLE_BUNDLE_ID: z.string().min(1),
  /** Numeric Apple ID of the app (App Store Connect > App Information). */
  APPLE_APP_ID: z.coerce.number().int().positive(),
  /** In-App Purchase key for the App Store Server API (App Store Connect > Users and Access > Integrations). */
  APPLE_ISSUER_ID: z.string().min(1),
  APPLE_KEY_ID: z.string().min(1),
  /** Content of the .p8 file. */
  APPLE_PRIVATE_KEY: z.string().min(1),

  /** Secret key, or a restricted key with read access to subscriptions. */
  STRIPE_SECRET_KEY: z.string().regex(/^(sk|rk)_/),
  STRIPE_WEBHOOK_SECRET: z.string().startsWith('whsec_'),
});

export type Config = z.infer<typeof schema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  return schema.parse(env);
}
