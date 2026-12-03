// A throwaway, in-memory PostgreSQL (PGlite) behind a local socket, for tests that need
// real transactions, row locks and unique constraints. Run as its own process because
// Jest cannot import PGlite's ES modules without experimental flags.
//
//   node tests/helpers/pgliteServer.mjs <port> [--empty]
//
// Applies every prisma/migrations/*/migration.sql in order (unless --empty, which
// leaves a blank database, e.g. to act as `prisma migrate diff`'s shadow database),
// then prints "READY <port>" and serves until killed. Data lives only in memory.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';

const here = path.dirname(fileURLToPath(import.meta.url));
const migrationsDir = path.resolve(here, '../../prisma/migrations');
const port = Number(process.argv[2]);
const empty = process.argv.includes('--empty');

if (!Number.isInteger(port) || port <= 0) {
  console.error('usage: node pgliteServer.mjs <port> [--empty]');
  process.exit(2);
}

const db = await PGlite.create();

if (!empty) {
  const dirs = fs.readdirSync(migrationsDir)
    .filter((d) => fs.statSync(path.join(migrationsDir, d)).isDirectory())
    .sort();
  for (const dir of dirs) {
    await db.exec(fs.readFileSync(path.join(migrationsDir, dir, 'migration.sql'), 'utf8'));
  }
}

const server = new PGLiteSocketServer({ db, port, host: '127.0.0.1' });
await server.start();
console.log(`READY ${port}`);

const shutdown = async () => {
  try { await server.stop(); } catch { /* already stopped */ }
  try { await db.close(); } catch { /* already closed */ }
  process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
// The parent test process going away (crash, Ctrl-C) closes our stdin.
process.stdin.on('end', shutdown);
process.stdin.resume();
