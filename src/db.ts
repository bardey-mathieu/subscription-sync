import type { PoolConnection as CallbackConnection } from 'mysql2';
import mysql, { type Pool } from 'mysql2/promise';
import type { Config } from './config.js';

/**
 * The subset of a mysql2 pool used by the code. `pool.execute()` borrows a connection and
 * always gives it back, even when the query throws: no manual getConnection()/release() pairs,
 * which is where connection leaks (and pool exhaustion under load) usually come from.
 */
export type Executor = Pick<Pool, 'execute'>;

/**
 * Without strict mode MySQL silently truncates a value that does not fit (or an unknown ENUM
 * value) and only raises a warning: the subscription would be stored wrong. In strict mode the
 * write fails with a permanent error and the event is marked failed.
 */
const STRICT_SQL_MODE =
  'STRICT_ALL_TABLES,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';

export function createPool(config: Config): Pool {
  const pool = mysql.createPool({
    uri: config.MYSQL_URL,
    ...(config.MYSQL_SOCKET_PATH ? { socketPath: config.MYSQL_SOCKET_PATH } : {}),
    connectionLimit: config.MYSQL_POOL_SIZE,
    // Bounded queue: a saturated pool turns into a 503 (redelivered by the store) rather than
    // unbounded memory growth.
    waitForConnections: true,
    queueLimit: 100,
    connectTimeout: 10_000,
    enableKeepAlive: true,
    // Without FOUND_ROWS, a no-op ON DUPLICATE KEY UPDATE reports 0 affected rows: that is how
    // applySnapshot() tells a stale snapshot from an applied one.
    flags: ['-FOUND_ROWS'],
    // DATETIME columns are written and read as UTC, whatever the server time zone.
    timezone: 'Z',
  });
  return enforceStrictMode(pool);
}

/** Applies STRICT_SQL_MODE to each new connection; a connection that fails to get it is destroyed. */
export function enforceStrictMode(pool: Pool): Pool {
  pool.on('connection', (connection) => {
    // The promise pool forwards the event of the underlying pool unchanged: the argument is the
    // callback-style connection, although mysql2's promise typings declare the promise one.
    const conn = connection as unknown as CallbackConnection;
    conn.query(`SET SESSION sql_mode = '${STRICT_SQL_MODE}'`, (err) => {
      if (err) conn.destroy();
    });
  });
  return pool;
}
