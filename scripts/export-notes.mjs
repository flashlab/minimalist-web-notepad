#!/usr/bin/env node
// Export active notes from the Worker API into a local directory.
// Useful for backups or rolling back to a file-based deployment.
//
// Usage:
//   NOTEPAD_URL=https://notes.example.com NOTEPAD_TOKEN=nk_... \
//     node scripts/export-notes.mjs --out ./exported-notes [--force]
//
// Prints counts only; never prints note contents or the token.

import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

function parseArgs(argv) {
  const args = { out: null, force: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--force') args.force = true;
    else if (arg === '--out') args.out = argv[++i];
    else if (arg === '--help' || arg === '-h') args.help = true;
    else throw new Error(`unknown argument: ${arg}`);
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));
if (args.help || !args.out) {
  console.log('Usage: NOTEPAD_URL=... NOTEPAD_TOKEN=... node scripts/export-notes.mjs --out <folder> [--force]');
  process.exit(args.help ? 0 : 1);
}

const baseUrl = (process.env.NOTEPAD_URL || '').replace(/\/+$/, '');
const token = process.env.NOTEPAD_TOKEN || '';
if (!baseUrl || !token) {
  console.error('NOTEPAD_URL and NOTEPAD_TOKEN must be set');
  process.exit(1);
}

const outDir = resolve(args.out);
mkdirSync(outDir, { recursive: true });
const headers = { Authorization: `Bearer ${token}` };

const listResp = await fetch(`${baseUrl}/api/`, { headers });
if (!listResp.ok) {
  console.error(`listing failed: HTTP ${listResp.status}`);
  process.exit(1);
}
const list = await listResp.json();
const notes = Array.isArray(list.notes) ? list.notes : [];

let exported = 0;
let skipped = 0;
let missing = 0;
let mismatched = 0;

for (const note of notes) {
  const name = typeof note?.name === 'string' ? note.name : '';
  if (!name || name.includes('/') || name.includes('\\') || name === '.' || name === '..') {
    skipped++;
    continue;
  }
  const target = resolve(join(outDir, name));
  if (!target.startsWith(outDir + '/') && target !== outDir) {
    skipped++;
    continue;
  }
  if (existsSync(target) && !args.force) {
    skipped++;
    continue;
  }
  const resp = await fetch(`${baseUrl}/api/${encodeURIComponent(name)}`, { headers });
  if (resp.status === 404) {
    missing++;
    continue;
  }
  if (!resp.ok) {
    console.error(`export failed for ${name}: HTTP ${resp.status}`);
    process.exit(1);
  }
  const text = await resp.text();
  writeFileSync(target, text, 'utf8');
  exported++;
  if (typeof note.bytes === 'number' && Buffer.byteLength(text, 'utf8') !== note.bytes) {
    mismatched++;
    console.error(`size mismatch for ${name}`);
  }
}

console.log(`exported ${exported}, skipped ${skipped}, missing ${missing}, mismatched ${mismatched}`);
if (mismatched > 0) process.exit(1);
