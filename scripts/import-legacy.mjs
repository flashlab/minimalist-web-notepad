#!/usr/bin/env node
// Import plain-text note files into a deployed Worker via POST /api/_/import.
// Requires ENABLE_IMPORT=1 on the Worker and an API token with normal rights.
//
// Usage:
//   NOTEPAD_URL=https://notes.example.com NOTEPAD_TOKEN=nk_... \
//     node scripts/import-legacy.mjs --dir ./legacy-notes [--dry-run]
//
// Prints counts only; never prints note contents or the token.

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

function parseArgs(argv) {
  const args = { dir: null, dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--dry-run') args.dryRun = true;
    else if (arg === '--dir') args.dir = argv[++i];
    else if (arg === '--help' || arg === '-h') args.help = true;
    else throw new Error(`unknown argument: ${arg}`);
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));
if (args.help || !args.dir) {
  console.log('Usage: NOTEPAD_URL=... NOTEPAD_TOKEN=... node scripts/import-legacy.mjs --dir <folder> [--dry-run]');
  process.exit(args.help ? 0 : 1);
}

const baseUrl = (process.env.NOTEPAD_URL || '').replace(/\/+$/, '');
const token = process.env.NOTEPAD_TOKEN || '';
if (!baseUrl || !token) {
  console.error('NOTEPAD_URL and NOTEPAD_TOKEN must be set');
  process.exit(1);
}

const NAME_RE = /^[\w~-]+(\.\w+)?$/;
const RESERVED = new Set([
  'api', 's', 'assets', 'favicon.ico', 'favicon.svg',
  'styles.css', 'script.js', 'markdown-it.min.js',
  'markdown-it-container.min.js', 'markdown-it-attrs.browser.min.js',
]);
const MAX_BYTES = 512 * 1024;

const entries = readdirSync(args.dir, { withFileTypes: true });
const notes = [];
let skipped = 0;
let tooLarge = 0;

for (const entry of entries) {
  if (!entry.isFile()) continue;
  const name = entry.name;
  if (name.startsWith('.')) continue;
  if (!NAME_RE.test(name) || name.length > 64 || RESERVED.has(name)) {
    skipped++;
    continue;
  }
  const content = readFileSync(join(args.dir, name), 'utf8');
  if (Buffer.byteLength(content, 'utf8') > MAX_BYTES) {
    tooLarge++;
    continue;
  }
  notes.push({ name, content });
}

console.log(`found ${notes.length} importable notes, skipped ${skipped} invalid names, ${tooLarge} too large`);
if (args.dryRun) process.exit(0);

const batchSize = 50;
let imported = 0;
let existing = 0;
let invalid = 0;
let tooLargeRemote = 0;

for (let i = 0; i < notes.length; i += batchSize) {
  const batch = notes.slice(i, i + batchSize);
  const resp = await fetch(`${baseUrl}/api/_/import`, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ notes: batch }),
  });
  if (!resp.ok) {
    const text = await resp.text().catch(() => '');
    console.error(`import batch failed: HTTP ${resp.status} ${text.slice(0, 200)}`);
    process.exit(1);
  }
  const result = await resp.json();
  imported += Number(result.imported || 0);
  existing += Number(result.existing || 0);
  invalid += Number(result.invalid || 0);
  tooLargeRemote += Number(result.too_large || 0);
}

console.log(`imported ${imported}, existing ${existing}, invalid ${invalid}, too_large ${tooLargeRemote}`);
