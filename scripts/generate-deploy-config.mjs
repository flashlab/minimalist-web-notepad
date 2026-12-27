#!/usr/bin/env node
// Build a temporary Wrangler config that injects the D1 database id from the
// Cloudflare Workers Builds build variable (or a local shell env var).
//
// Required env:
//   D1_DATABASE_ID   UUID of the D1 database (Cloudflare dashboard → D1)
// Optional env:
//   D1_DATABASE_NAME optional display name in the generated config
//   WORKER_NAME      default: name from wrangler.jsonc
//
// The generated file (wrangler.deploy.jsonc) is gitignored and should only
// exist in the build workspace, never in the repository.

import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const basePath = join(root, 'wrangler.jsonc');
const outPath = join(root, 'wrangler.deploy.jsonc');

const databaseId = (process.env.D1_DATABASE_ID || '').trim();
if (!databaseId) {
  console.error('D1_DATABASE_ID is required. Set it as a Workers Builds build variable, or export it locally.');
  process.exit(1);
}
if (!/^[A-Za-z0-9_-]+$/.test(databaseId)) {
  console.error('D1_DATABASE_ID contains unexpected characters; copy the database UUID from the D1 dashboard.');
  process.exit(1);
}

let config;
try {
  config = JSON.parse(readFileSync(basePath, 'utf8'));
} catch (error) {
  console.error(`Could not parse ${basePath} as JSON: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}

const databaseName = (process.env.D1_DATABASE_NAME || '').trim();
const workerName = (process.env.WORKER_NAME || '').trim();

const existing = Array.isArray(config.d1_databases) ? config.d1_databases[0] : {};
const d1 = {
  ...existing,
  binding: 'DB',
  database_id: databaseId,
  migrations_dir: 'migrations',
};
if (databaseName) d1.database_name = databaseName;
config.d1_databases = [d1];
if (workerName) {
  if (!/^[a-zA-Z0-9_-]+$/.test(workerName)) {
    console.error('WORKER_NAME must contain only letters, digits, hyphens and underscores.');
    process.exit(1);
  }
  config.name = workerName;
}

writeFileSync(outPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
console.log(`Generated wrangler.deploy.jsonc for Worker "${config.name}" (binding DB → D1 ${databaseName || 'configured database'}).`);
