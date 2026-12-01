/**
 * Structured logs, one JSON object per line: Cloud Logging reads `severity` and `message`
 * and indexes the other fields, so logs can be filtered by path, outcome, eventId...
 */
type Severity = 'DEBUG' | 'INFO' | 'WARNING' | 'ERROR';

function write(severity: Severity, message: string, fields: Record<string, unknown> = {}) {
  // The fields come first so that none of them can overwrite severity, message or time.
  const line = JSON.stringify({ ...fields, severity, message, time: new Date().toISOString() });
  if (severity === 'ERROR' || severity === 'WARNING') process.stderr.write(line + '\n');
  else process.stdout.write(line + '\n');
}

export const log = {
  debug: (m: string, f?: Record<string, unknown>) => write('DEBUG', m, f),
  info: (m: string, f?: Record<string, unknown>) => write('INFO', m, f),
  warn: (m: string, f?: Record<string, unknown>) => write('WARNING', m, f),
  error: (m: string, f?: Record<string, unknown>) => write('ERROR', m, f),
};
