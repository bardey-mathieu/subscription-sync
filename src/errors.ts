/**
 * Every failure falls into one of two classes, which decides the HTTP answer to the store:
 *
 *  - permanent: retrying cannot succeed (subscription unknown to the store, unexpected data).
 *    The event is marked `failed` in the journal and acknowledged; it is replayed by hand
 *    (POST /events/replay) once the cause is fixed;
 *  - transient: anything else (store API down or rate limiting, lost MySQL connection,
 *    deadlock...). The service answers 503 and the store redelivers later: Pub/Sub with
 *    backoff, Apple and Stripe for several days.
 */
export class PermanentError extends Error {
  override name = 'PermanentError';
}

/** The notification is not from the store (bad signature, bad token): answered 4xx, not stored. */
export class AuthenticationError extends Error {
  override name = 'AuthenticationError';
}

// MySQL errors caused by the value itself (strict mode): the same write fails on every retry.
// Schema errors (missing table or column) are left transient on purpose: the stores keep
// redelivering, and the events go through on their own once the schema is fixed.
const PERMANENT_MYSQL_CODES = new Set([
  'ER_DATA_TOO_LONG', // 1406, string longer than its column
  'WARN_DATA_TRUNCATED', // 1265, e.g. a value outside an ENUM
  'ER_WARN_DATA_OUT_OF_RANGE', // 1264, number outside its column's range
  'ER_TRUNCATED_WRONG_VALUE', // 1292, e.g. a date outside DATETIME's range
  'ER_TRUNCATED_WRONG_VALUE_FOR_FIELD', // 1366, e.g. a string that is not valid in the column's charset
]);

export function isPermanent(err: unknown): boolean {
  if (err instanceof PermanentError) return true;
  const code = typeof err === 'object' && err !== null ? (err as { code?: unknown }).code : undefined;
  return typeof code === 'string' && PERMANENT_MYSQL_CODES.has(code);
}

/**
 * Store API answers that will not change on retry: 4xx except 408 (timeout) and 429 (rate
 * limited). Used by the source modules to turn their client's errors into PermanentError.
 */
export function isPermanentHttpStatus(status: number | undefined): boolean {
  return status !== undefined && status >= 400 && status < 500 && status !== 408 && status !== 429;
}

export function errorMessage(err: unknown): string {
  if (err instanceof Error) return `${err.name}: ${err.message}`;
  return String(err);
}
