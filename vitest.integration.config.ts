import { existsSync } from 'node:fs';
import { defineConfig } from 'vitest/config';

// Integration tests: need a real MySQL 8 (see MYSQL_URL in .env.example, or the CI service).
// The optional .env file is loaded here; variables already set in the environment (CI) win.
if (existsSync('.env')) process.loadEnvFile('.env');

export default defineConfig({
  test: {
    include: ['test/**/*.int.test.ts'],
    // The tests share one database and reset its schema: run the files one after the other.
    fileParallelism: false,
    testTimeout: 30_000,
  },
});
