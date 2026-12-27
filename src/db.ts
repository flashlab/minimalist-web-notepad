import type {
  Actor,
  ApiTokenRow,
  Env,
  NoteMeta,
  NoteRow,
  RevisionAction,
  RevisionRow,
  SharePermission,
  ShareRow,
} from './types';
import { PayloadTooLargeError, byteLength, encryptText, decryptText, randomToken, sha256Hex } from './crypto';

export const MAX_NOTE_BYTES = 512 * 1024;
export const MAX_REVISIONS = 10;
export const COALESCE_WINDOW_SEC = 120;
export const MAX_LABEL_LENGTH = 80;

export function keepsHistory(name: string): boolean {
  return !name.startsWith('temp');
}

export interface WriteSuccess {
  ok: true;
  version: number;
  rev: string;
  deleted: boolean;
  bytes: number;
  updatedAt: number;
}

export interface WriteConflict {
  ok: false;
  conflict: true;
  meta: NoteMeta;
}

export interface WriteNotFound {
  ok: false;
  conflict?: false;
  notFound: true;
}

export type WriteOutcome = WriteSuccess | WriteConflict;
export type RestoreOutcome = WriteOutcome | WriteNotFound;

export interface WriteOptions {
  baseVersion?: number | null;
}

export function nowSec(): number {
  return Math.floor(Date.now() / 1000);
}

export function metaFromRow(row: NoteRow | null): NoteMeta {
  return {
    version: row?.version ?? 0,
    rev: row?.last_rev_hash ?? '',
    bytes: row?.bytes ?? 0,
    updated_at: row?.updated_at ?? null,
    deleted: !!row?.deleted_at,
  };
}

function changesOf(result: D1Result<unknown>): number {
  return Number((result as unknown as { meta?: { changes?: number } }).meta?.changes ?? 0);
}

function conflict(row: NoteRow | null): WriteConflict {
  return { ok: false, conflict: true, meta: metaFromRow(row) };
}

function success(version: number, rev: string, deleted: boolean, bytes: number, updatedAt: number): WriteSuccess {
  return { ok: true, version, rev, deleted, bytes, updatedAt };
}

async function makeRevHash(
  name: string,
  contentCipher: string,
  version: number,
  action: RevisionAction,
  actor: Actor,
  now: number,
): Promise<string> {
  const digest = await sha256Hex(`${name}\0${contentCipher}\0${version}\0${action}\0${actor}\0${now}`);
  return digest.slice(0, 7);
}

export async function getNote(db: D1Database, name: string): Promise<NoteRow | null> {
  return await db.prepare('SELECT * FROM notes WHERE name = ?').bind(name).first<NoteRow>();
}

export async function listNotes(db: D1Database, includeTrash: boolean): Promise<NoteRow[]> {
  const sql = includeTrash
    ? 'SELECT name, bytes, version, created_at, updated_at, deleted_at, last_rev_id, last_rev_hash FROM notes ORDER BY updated_at DESC, name ASC'
    : 'SELECT name, bytes, version, created_at, updated_at, deleted_at, last_rev_id, last_rev_hash FROM notes WHERE deleted_at IS NULL ORDER BY updated_at DESC, name ASC';
  const result = await db.prepare(sql).all<NoteRow>();
  return result.results ?? [];
}

export async function listRevisions(db: D1Database, name: string): Promise<RevisionRow[]> {
  const result = await db
    .prepare('SELECT * FROM revisions WHERE name = ? ORDER BY id DESC LIMIT ?')
    .bind(name, MAX_REVISIONS)
    .all<RevisionRow>();
  return result.results ?? [];
}

export async function getRevisionByHash(db: D1Database, name: string, revHash: string): Promise<RevisionRow | null> {
  return await db
    .prepare('SELECT * FROM revisions WHERE name = ? AND rev_hash = ? ORDER BY id DESC LIMIT 1')
    .bind(name, revHash)
    .first<RevisionRow>();
}

async function latestRevision(db: D1Database, name: string): Promise<RevisionRow | null> {
  return await db
    .prepare('SELECT * FROM revisions WHERE name = ? ORDER BY id DESC LIMIT 1')
    .bind(name)
    .first<RevisionRow>();
}

interface NewNoteResult {
  ok: boolean;
  version: number;
  rev: string;
}

async function insertNewNote(
  env: Env,
  name: string,
  contentCipher: string,
  bytes: number,
  action: RevisionAction,
  actor: Actor,
  now: number,
): Promise<NewNoteResult> {
  const db = env.DB;
  const rev = await makeRevHash(name, contentCipher, 1, action, actor, now);
  const statements = keepsHistory(name)
    ? [
        db
          .prepare(
            'INSERT INTO notes (name, content, bytes, version, created_at, updated_at, deleted_at, last_rev_id) VALUES (?, ?, ?, 1, ?, ?, NULL, NULL)',
          )
          .bind(name, contentCipher, bytes, now, now),
        db
          .prepare(
            'INSERT INTO revisions (name, content, bytes, note_version, action, actor, created_at, updated_at, rev_hash) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?)',
          )
          .bind(name, contentCipher, bytes, action, actor, now, now, rev),
        db
          .prepare(
            'UPDATE notes SET last_rev_id = (SELECT MAX(id) FROM revisions WHERE name = ?), last_rev_hash = ? WHERE name = ?',
          )
          .bind(name, rev, name),
      ]
    : [
        db
          .prepare(
            'INSERT INTO notes (name, content, bytes, version, created_at, updated_at, deleted_at, last_rev_id, last_rev_hash) VALUES (?, ?, ?, 1, ?, ?, NULL, NULL, ?)',
          )
          .bind(name, contentCipher, bytes, now, now, rev),
      ];

  try {
    const results = await db.batch(statements);
    if (changesOf(results[0]) !== 1) return { ok: false, version: 1, rev: '' };
  } catch (error) {
    const existing = await getNote(db, name);
    if (existing) return { ok: false, version: 1, rev: '' };
    throw error;
  }

  return { ok: true, version: 1, rev };
}

async function coalesceTarget(
  db: D1Database,
  row: NoteRow,
  action: RevisionAction,
  actor: Actor,
  now: number,
): Promise<number | null> {
  if (!keepsHistory(row.name)) return null;
  if (row.deleted_at != null) return null;
  if (action !== 'update' && action !== 'append') return null;
  const latest = await latestRevision(db, row.name);
  if (!latest) return null;
  if (row.last_rev_id == null || latest.id !== row.last_rev_id) return null;
  if (latest.action !== 'update' && latest.action !== 'append') return null;
  if (latest.actor !== actor) return null;
  if (now - latest.updated_at >= COALESCE_WINDOW_SEC) return null;
  return latest.id;
}

interface UpdateState {
  contentCipher: string;
  bytes: number;
  deletedAt: number | null;
  action: RevisionAction;
  actor: Actor;
}

async function commitUpdate(
  env: Env,
  row: NoteRow,
  next: UpdateState,
  now: number,
  coalesceId: number | null,
): Promise<NewNoteResult> {
  const db = env.DB;
  const newVersion = row.version + 1;
  const rev = await makeRevHash(row.name, next.contentCipher, newVersion, next.action, next.actor, now);
  const hasHistory = keepsHistory(row.name);
  const statements: D1PreparedStatement[] = [];

  if (next.action === 'delete' && next.deletedAt != null) {
    const sql = hasHistory
      ? 'UPDATE notes SET deleted_at = ?, version = ?, updated_at = ? WHERE name = ? AND version = ?'
      : 'UPDATE notes SET deleted_at = ?, version = ?, updated_at = ?, last_rev_id = NULL, last_rev_hash = ? WHERE name = ? AND version = ?';
    const statement = db.prepare(sql);
    statements.push(
      hasHistory
        ? statement.bind(next.deletedAt, newVersion, now, row.name, row.version)
        : statement.bind(next.deletedAt, newVersion, now, rev, row.name, row.version),
    );
  } else {
    const sql = hasHistory
      ? 'UPDATE notes SET content = ?, bytes = ?, version = ?, updated_at = ?, deleted_at = NULL WHERE name = ? AND version = ?'
      : 'UPDATE notes SET content = ?, bytes = ?, version = ?, updated_at = ?, deleted_at = NULL, last_rev_id = NULL, last_rev_hash = ? WHERE name = ? AND version = ?';
    const statement = db.prepare(sql);
    statements.push(
      hasHistory
        ? statement.bind(next.contentCipher, next.bytes, newVersion, now, row.name, row.version)
        : statement.bind(next.contentCipher, next.bytes, newVersion, now, rev, row.name, row.version),
    );
  }

  if (!hasHistory) {
    const results = await db.batch(statements);
    if (changesOf(results[0]) !== 1) return { ok: false, version: newVersion, rev: '' };
    return { ok: true, version: newVersion, rev };
  }

  if (coalesceId != null) {
    statements.push(
      db
        .prepare(
          'UPDATE revisions SET content = ?, bytes = ?, note_version = ?, updated_at = ?, rev_hash = ? WHERE id = ? AND EXISTS (SELECT 1 FROM notes WHERE name = ? AND version = ?)',
        )
        .bind(next.contentCipher, next.bytes, newVersion, now, rev, coalesceId, row.name, newVersion),
    );
    statements.push(
      db
        .prepare('UPDATE notes SET last_rev_hash = ? WHERE name = ? AND version = ?')
        .bind(rev, row.name, newVersion),
    );
  } else {
    statements.push(
      db
        .prepare(
          'INSERT INTO revisions (name, content, bytes, note_version, action, actor, created_at, updated_at, rev_hash) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM notes WHERE name = ? AND version = ?)',
        )
        .bind(row.name, next.contentCipher, next.bytes, newVersion, next.action, next.actor, now, now, rev, row.name, newVersion),
    );
    statements.push(
      db
        .prepare(
          'UPDATE notes SET last_rev_id = (SELECT MAX(id) FROM revisions WHERE name = ?), last_rev_hash = ? WHERE name = ? AND version = ?',
        )
        .bind(row.name, rev, row.name, newVersion),
    );
    statements.push(
      db
        .prepare(
          'DELETE FROM revisions WHERE name = ? AND id NOT IN (SELECT id FROM revisions WHERE name = ? ORDER BY id DESC LIMIT ?)',
        )
        .bind(row.name, row.name, MAX_REVISIONS),
    );
  }

  const results = await db.batch(statements);
  if (changesOf(results[0]) !== 1) return { ok: false, version: newVersion, rev: '' };

  return { ok: true, version: newVersion, rev };
}

export async function writeReplace(
  env: Env,
  name: string,
  text: string,
  actor: Actor,
  options: WriteOptions = {},
): Promise<WriteOutcome> {
  const bytes = byteLength(text);
  if (bytes > MAX_NOTE_BYTES) throw new PayloadTooLargeError();
  const cipher = await encryptText(env, name, text);

  for (let attempt = 0; attempt < 5; attempt++) {
    const row = await getNote(env.DB, name);
    const currentVersion = row?.version ?? 0;
    if (options.baseVersion != null && options.baseVersion !== currentVersion) return conflict(row);
    const now = nowSec();

    if (!row) {
      const result = await insertNewNote(env, name, cipher, bytes, 'create', actor, now);
      if (result.ok) return success(result.version, result.rev, false, bytes, now);
      if (options.baseVersion != null) return conflict(await getNote(env.DB, name));
      continue;
    }

    const live = row.deleted_at == null;
    const action: RevisionAction = live ? 'update' : 'create';
    const coalesceId = live ? await coalesceTarget(env.DB, row, action, actor, now) : null;
    const result = await commitUpdate(
      env,
      row,
      { contentCipher: cipher, bytes, deletedAt: null, action, actor },
      now,
      coalesceId,
    );
    if (result.ok) return success(result.version, result.rev, false, bytes, now);
    if (options.baseVersion != null) return conflict(await getNote(env.DB, name));
  }

  return conflict(await getNote(env.DB, name));
}

export async function writeAppend(
  env: Env,
  name: string,
  value: string,
  actor: Actor,
  options: WriteOptions = {},
): Promise<WriteOutcome> {
  for (let attempt = 0; attempt < 6; attempt++) {
    const row = await getNote(env.DB, name);
    const currentVersion = row?.version ?? 0;
    if (options.baseVersion != null && options.baseVersion !== currentVersion) return conflict(row);

    const live = !!row && row.deleted_at == null;
    const oldText = live && row.content ? await decryptText(env, name, row.content) : '';
    const nextText = oldText + value + '\n';
    const bytes = byteLength(nextText);
    if (bytes > MAX_NOTE_BYTES) throw new PayloadTooLargeError();
    const cipher = await encryptText(env, name, nextText);
    const now = nowSec();

    if (!row) {
      const result = await insertNewNote(env, name, cipher, bytes, 'create', actor, now);
      if (result.ok) return success(result.version, result.rev, false, bytes, now);
      if (options.baseVersion != null) return conflict(await getNote(env.DB, name));
      continue;
    }

    const action: RevisionAction = live ? 'append' : 'create';
    const coalesceId = live ? await coalesceTarget(env.DB, row, action, actor, now) : null;
    const result = await commitUpdate(
      env,
      row,
      { contentCipher: cipher, bytes, deletedAt: null, action, actor },
      now,
      coalesceId,
    );
    if (result.ok) return success(result.version, result.rev, false, bytes, now);
    if (options.baseVersion != null) return conflict(await getNote(env.DB, name));
  }

  return conflict(await getNote(env.DB, name));
}

export async function softDelete(
  env: Env,
  name: string,
  actor: Actor,
  options: WriteOptions = {},
): Promise<WriteOutcome> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const row = await getNote(env.DB, name);
    const currentVersion = row?.version ?? 0;
    if (options.baseVersion != null && options.baseVersion !== currentVersion) return conflict(row);
    if (!row) return success(0, '', false, 0, 0);
    if (row.deleted_at != null) {
      return success(row.version, row.last_rev_hash ?? '', true, row.bytes, row.updated_at);
    }
    const now = nowSec();
    const result = await commitUpdate(
      env,
      row,
      { contentCipher: row.content, bytes: row.bytes, deletedAt: now, action: 'delete', actor },
      now,
      null,
    );
    if (result.ok) return success(result.version, result.rev, true, row.bytes, now);
    if (options.baseVersion != null) return conflict(await getNote(env.DB, name));
  }
  return conflict(await getNote(env.DB, name));
}

export async function restoreRevision(
  env: Env,
  name: string,
  target: string | 'last',
  actor: Actor,
  options: WriteOptions = {},
): Promise<RestoreOutcome> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const row = await getNote(env.DB, name);
    if (!row) return { ok: false, notFound: true };
    if (options.baseVersion != null && options.baseVersion !== row.version) return conflict(row);

    const revision = target === 'last' ? await latestRevision(env.DB, name) : await getRevisionByHash(env.DB, name, target);
    if (!revision) return { ok: false, notFound: true };

    const now = nowSec();
    const result = await commitUpdate(
      env,
      row,
      { contentCipher: revision.content, bytes: revision.bytes, deletedAt: null, action: 'restore', actor },
      now,
      null,
    );
    if (result.ok) return success(result.version, result.rev, false, revision.bytes, now);
    if (options.baseVersion != null) return conflict(await getNote(env.DB, name));
  }
  return conflict(await getNote(env.DB, name));
}

export async function importNote(env: Env, name: string, text: string): Promise<{ imported: boolean; exists: boolean }> {
  const existing = await getNote(env.DB, name);
  if (existing) return { imported: false, exists: true };
  const bytes = byteLength(text);
  if (bytes > MAX_NOTE_BYTES) throw new PayloadTooLargeError();
  const cipher = await encryptText(env, name, text);
  const now = nowSec();
  const result = await insertNewNote(env, name, cipher, bytes, 'import', 'import', now);
  if (result.ok) return { imported: true, exists: false };
  return { imported: false, exists: true };
}

export async function readNoteText(env: Env, name: string, row: NoteRow | null): Promise<string> {
  if (!row || row.deleted_at != null || !row.content) return '';
  return await decryptText(env, name, row.content);
}

export async function purgeDeleted(db: D1Database): Promise<number> {
  const results = await db.batch([
    db.prepare('DELETE FROM shares WHERE name IN (SELECT name FROM notes WHERE deleted_at IS NOT NULL)'),
    db.prepare('DELETE FROM revisions WHERE name IN (SELECT name FROM notes WHERE deleted_at IS NOT NULL)'),
    db.prepare('DELETE FROM notes WHERE deleted_at IS NOT NULL'),
  ]);
  return changesOf(results[2]);
}

/* ----------------------------- shares ----------------------------- */

export async function createShare(
  env: Env,
  name: string,
  permission: SharePermission,
  expiresAt: number | null,
): Promise<{ id: number; token: string }> {
  const token = randomToken();
  const hash = await sha256Hex(token);
  const tokenTail = token.slice(-7);
  const now = nowSec();
  const result = await env.DB
    .prepare('INSERT INTO shares (name, token_hash, token_tail, permission, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)')
    .bind(name, hash, tokenTail, permission, now, expiresAt)
    .run();
  const id = Number((result as unknown as { meta?: { last_row_id?: number } }).meta?.last_row_id ?? 0);
  return { id, token };
}

export async function listShares(
  db: D1Database,
  name: string,
): Promise<Array<Omit<ShareRow, 'token_hash'>>> {
  const result = await db
    .prepare(
      'SELECT id, name, token_tail, permission, created_at, expires_at, revoked_at, last_used_at, last_used_ip, use_count FROM shares WHERE name = ? ORDER BY id DESC LIMIT 50',
    )
    .bind(name)
    .all<Omit<ShareRow, 'token_hash'>>();
  return result.results ?? [];
}

export async function findShareByToken(env: Env, token: string, ip = ''): Promise<ShareRow | null> {
  if (!token || token.length > 200) return null;
  const hash = await sha256Hex(token);
  const row = await env.DB.prepare('SELECT * FROM shares WHERE token_hash = ?').bind(hash).first<ShareRow>();
  if (!row) return null;
  const now = nowSec();
  if (row.revoked_at != null) return null;
  if (row.expires_at != null && row.expires_at <= now) return null;
  if (row.last_used_at == null || now - row.last_used_at >= 60) {
    await env.DB
      .prepare('UPDATE shares SET use_count = use_count + 1, last_used_at = ?, last_used_ip = ? WHERE id = ?')
      .bind(now, ip || row.last_used_ip || '', row.id)
      .run();
  } else if (ip && ip !== row.last_used_ip) {
    await env.DB.prepare('UPDATE shares SET last_used_ip = ? WHERE id = ?').bind(ip, row.id).run();
  }
  return row;
}

export async function revokeShare(env: Env, name: string, id: number): Promise<boolean> {
  const result = await env.DB
    .prepare('UPDATE shares SET revoked_at = ? WHERE id = ? AND name = ? AND revoked_at IS NULL')
    .bind(nowSec(), id, name)
    .run();
  return changesOf(result) > 0;
}

/* ----------------------------- api tokens ----------------------------- */

export async function createApiToken(
  env: Env,
  label: string,
): Promise<{ id: number; token: string; createdAt: number }> {
  const token = randomToken('nk_');
  const hash = await sha256Hex(token);
  const now = nowSec();
  const result = await env.DB
    .prepare('INSERT INTO api_tokens (label, token_hash, created_at) VALUES (?, ?, ?)')
    .bind(label, hash, now)
    .run();
  const id = Number((result as unknown as { meta?: { last_row_id?: number } }).meta?.last_row_id ?? 0);
  return { id, token, createdAt: now };
}

export async function listApiTokens(db: D1Database): Promise<ApiTokenRow[]> {
  const result = await db
    .prepare('SELECT id, label, token_hash, created_at, last_used_at, revoked_at FROM api_tokens ORDER BY id DESC')
    .all<ApiTokenRow>();
  return result.results ?? [];
}

export async function revokeApiToken(env: Env, id: number): Promise<boolean> {
  const result = await env.DB
    .prepare('UPDATE api_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL')
    .bind(nowSec(), id)
    .run();
  return changesOf(result) > 0;
}

export async function findApiTokenByBearer(env: Env, token: string): Promise<ApiTokenRow | null> {
  if (!token || token.length > 200 || !token.startsWith('nk_')) return null;
  const hash = await sha256Hex(token);
  const row = await env.DB
    .prepare('SELECT * FROM api_tokens WHERE token_hash = ?')
    .bind(hash)
    .first<ApiTokenRow>();
  if (!row || row.revoked_at != null) return null;
  const now = nowSec();
  if (row.last_used_at == null || now - row.last_used_at >= 60) {
    await env.DB.prepare('UPDATE api_tokens SET last_used_at = ? WHERE id = ?').bind(now, row.id).run();
  }
  return row;
}
