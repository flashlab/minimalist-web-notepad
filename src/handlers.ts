import type { AuthContext, Env, NoteMeta, NoteRow, RevisionRow, SharePermission } from './types';
import { PayloadTooLargeError, decryptText } from './crypto';
import * as db from './db';
import {
  HttpError,
  baseHeaders,
  htmlResponse,
  isCurlLike,
  isValidNoteName,
  jsonResponse,
  metaHeaders,
  parseBaseValue,
  redirectResponse,
  sameOriginOk,
  textResponse,
  wantsJson,
} from './http';
import * as render from './render';
import { computeDiff } from './diff';

function isRevHash(value: string): boolean {
  return /^[0-9a-f]{7}$/i.test(value);
}

function effectiveRevisionBytes(revision: RevisionRow): number {
  return revision.action === 'delete' ? 0 : revision.bytes;
}

export interface NoteRouteOptions {
  basePath: string;
}

interface ParsedWrite {
  text?: string;
  append?: string;
  base: number | null;
}

function outcomeMeta(outcome: db.WriteSuccess): NoteMeta {
  return {
    version: outcome.version,
    rev: outcome.rev,
    bytes: outcome.bytes,
    updated_at: outcome.updatedAt || null,
    deleted: outcome.deleted,
  };
}

function conflictResponse(meta: NoteMeta, share: boolean): Response {
  return jsonResponse(
    meta,
    409,
    {
      'X-Note-Version': String(meta.version),
      'X-Note-Rev': String(meta.rev),
      'X-Note-Deleted': meta.deleted ? '1' : '0',
    },
    share,
  );
}

function rawResponse(body: string, status: number, meta: NoteMeta, share: boolean): Response {
  return new Response(body, {
    status,
    headers: metaHeaders(meta, { 'Content-Type': 'text/plain; charset=utf-8' }, share),
  });
}

function okWriteResponse(meta: NoteMeta, share: boolean): Response {
  return new Response(null, { status: 200, headers: metaHeaders(meta, {}, share) });
}

async function parseOwnerWrite(request: Request): Promise<ParsedWrite> {
  const contentType = (request.headers.get('Content-Type') || '').toLowerCase();

  if (contentType.includes('multipart/form-data')) {
    let form: FormData;
    try {
      form = await request.formData();
    } catch {
      throw new HttpError(400, 'Bad Request');
    }
    const base = parseBaseValue(form.get('base'));
    if (form.has('append')) return { append: String(form.get('append') ?? ''), base };
    if (form.has('text')) return { text: String(form.get('text') ?? ''), base };
    return { base };
  }

  const raw = await request.text();
  if (contentType.includes('application/x-www-form-urlencoded')) {
    const params = new URLSearchParams(raw);
    const base = parseBaseValue(params.get('base'));
    if (params.has('append')) return { append: params.get('append') ?? '', base };
    if (params.has('text')) return { text: params.get('text') ?? '', base };
    // Match PHP: when neither text nor append fields exist, use the raw body verbatim.
    return { text: raw, base };
  }

  return { text: raw, base: null };
}

function parseShareExpiry(raw: string): number | null {
  const value = (raw || '7').trim();
  if (value === 'never') return null;
  if (!/^\d+$/.test(value)) throw new HttpError(400, 'Bad Request');
  const days = Number(value);
  if (days < 1 || days > 365) throw new HttpError(400, 'Bad Request');
  return db.nowSec() + days * 86400;
}

function shareJson(share: Omit<import('./types').ShareRow, 'token_hash'>, now: number): Record<string, unknown> {
  let status = 'active';
  if (share.revoked_at != null) status = 'revoked';
  else if (share.expires_at != null && share.expires_at <= now) status = 'expired';
  return {
    id: share.id,
    token_tail: share.token_tail,
    permission: share.permission,
    created_at: share.created_at,
    expires_at: share.expires_at,
    revoked_at: share.revoked_at,
    last_used_at: share.last_used_at,
    last_used_ip: share.last_used_ip,
    use_count: share.use_count,
    status,
  };
}

function revisionJson(row: RevisionRow, currentVersion: number): Record<string, unknown> {
  return {
    rev: row.rev_hash,
    action: row.action,
    actor: row.actor,
    bytes: effectiveRevisionBytes(row),
    note_version: row.note_version,
    created_at: row.created_at,
    updated_at: row.updated_at,
    current: row.note_version === currentVersion,
  };
}

async function handleSharesPost(
  request: Request,
  env: Env,
  url: URL,
  name: string,
  auth: AuthContext,
  share: boolean,
  basePath: string,
): Promise<Response> {
  if (url.searchParams.has('revoke')) {
    const raw = url.searchParams.get('revoke') || '';
    if (!/^\d+$/.test(raw)) return textResponse('Bad Request', 400, {}, share);
    const ok = await db.revokeShare(env, name, Number(raw));
    if (wantsJson(request, auth.mode)) return jsonResponse({ ok }, ok ? 200 : 404, {}, share);
    if (!ok) return textResponse('Not Found', 404, {}, share);
    return redirectResponse(`${basePath}?shares`, 303, {}, share);
  }

  let permissionRaw = url.searchParams.get('permission') ?? 'read';
  let expiresRaw = url.searchParams.get('expires') ?? '7';
  const contentType = (request.headers.get('Content-Type') || '').toLowerCase();
  if (contentType.includes('application/json')) {
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    if (body) {
      if (typeof body.permission === 'string') permissionRaw = body.permission;
      if (typeof body.expires === 'string' || typeof body.expires === 'number') expiresRaw = String(body.expires);
    }
  } else if (contentType.includes('application/x-www-form-urlencoded') || contentType.includes('multipart/form-data')) {
    const form = await request.formData().catch(() => null);
    if (form) {
      if (form.has('permission')) permissionRaw = String(form.get('permission') ?? 'read');
      if (form.has('expires')) expiresRaw = String(form.get('expires') ?? '7');
    }
  }

  const permission =
    permissionRaw === 'read' || permissionRaw === 'readwrite' || permissionRaw === 'append'
      ? (permissionRaw as SharePermission)
      : null;
  if (!permission) return textResponse('Bad Request', 400, {}, share);
  const expiresAt = parseShareExpiry(expiresRaw);
  const created = await db.createShare(env, name, permission, expiresAt);
  const shareUrl = `${url.origin}/s/${created.token}`;

  if (wantsJson(request, auth.mode)) {
    return jsonResponse(
      { id: created.id, permission, expires_at: expiresAt, url: shareUrl },
      201,
      {},
      share,
    );
  }
  const shares = await db.listShares(env.DB, name);
  return htmlResponse(
    render.sharesPage({ name, basePath, shares, newShareUrl: shareUrl }),
    200,
    {},
    share,
  );
}

export async function handleDir(request: Request, env: Env, url: URL, jsonOnly = false): Promise<Response> {
  const method = request.method.toUpperCase();
  if (method !== 'GET' && method !== 'HEAD' && method !== 'POST') {
    return textResponse('Method Not Allowed', 405);
  }
  const wantsJsonDir = jsonOnly || url.searchParams.get('format') === 'json' || wantsJson(request, jsonOnly ? 'api' : 'browser');

  if (method === 'POST') {
    if (!url.searchParams.has('purge')) return textResponse('Method Not Allowed', 405);
    if (!sameOriginOk(request)) return textResponse('Forbidden', 403);
    const purged = await db.purgeDeleted(env.DB);
    if (wantsJsonDir) return jsonResponse({ purged }, 200);
    return redirectResponse('/?trash=1', 303);
  }

  const includeTrash = url.searchParams.get('trash') === '1';
  const notes = await db.listNotes(env.DB, includeTrash);
  if (wantsJsonDir) {
    return jsonResponse(
      {
        notes: notes.map((note) => ({
          name: note.name,
          bytes: note.bytes,
          version: note.version,
          updated_at: note.updated_at,
          deleted: note.deleted_at != null,
        })),
      },
      200,
    );
  }
  return htmlResponse(render.dirPage({ notes, includeTrash }), 200);
}

export async function handleNote(
  request: Request,
  env: Env,
  url: URL,
  name: string,
  auth: AuthContext,
  options: NoteRouteOptions,
): Promise<Response> {
  const share = auth.mode === 'share';
  const method = request.method.toUpperCase();
  const basePath = options.basePath;

  if (method !== 'GET' && method !== 'HEAD' && method !== 'POST') {
    return textResponse('Method Not Allowed', 405, {}, share);
  }

  if (method === 'POST') {
    if (!sameOriginOk(request)) return textResponse('Forbidden', 403, {}, share);

    if (url.searchParams.has('shares')) {
      if (!auth.canManage) return textResponse('Forbidden', 403, {}, share);
      return await handleSharesPost(request, env, url, name, auth, share, basePath);
    }

    if (share) {
      const permission = auth.share?.permission;
      if (permission !== 'append' && permission !== 'readwrite') {
        return textResponse('Forbidden', 403, {}, share);
      }
      if (url.searchParams.has('restore')) return textResponse('Forbidden', 403, {}, share);

      if (permission === 'append') {
        let value = await request.text();
        const contentType = (request.headers.get('Content-Type') || '').toLowerCase();
        if (contentType.includes('application/x-www-form-urlencoded')) {
          const params = new URLSearchParams(value);
          if (params.has('append')) value = params.get('append') ?? '';
        }
        const outcome = await db.writeAppend(env, name, value, 'share', {});
        if (!outcome.ok) return conflictResponse(outcome.meta, share);
        return okWriteResponse(outcomeMeta(outcome), share);
      }

      const parsed = await parseOwnerWrite(request);
      const queryBase = url.searchParams.has('base') ? parseBaseValue(url.searchParams.get('base')) : null;
      const baseVersion = queryBase ?? parsed.base ?? null;
      const outcome =
        parsed.append !== undefined
          ? await db.writeAppend(env, name, parsed.append, 'share', { baseVersion })
          : await db.writeReplace(env, name, parsed.text ?? '', 'share', { baseVersion });
      if (!outcome.ok) return conflictResponse(outcome.meta, share);
      return okWriteResponse(outcomeMeta(outcome), share);
    }

    const parsed = await parseOwnerWrite(request);

    const queryBase = url.searchParams.has('base') ? parseBaseValue(url.searchParams.get('base')) : null;
    const baseVersion = queryBase ?? parsed.base ?? null;

    if (url.searchParams.has('restore')) {
      const restoreRaw = url.searchParams.get('restore') || '';
      let target: string | 'last';
      if (restoreRaw === 'last') target = 'last';
      else if (isRevHash(restoreRaw)) target = restoreRaw.toLowerCase();
      else return textResponse('Bad Request', 400, {}, share);

      const outcome = await db.restoreRevision(env, name, target, auth.actor, { baseVersion });
      if (!outcome.ok) {
        if ('notFound' in outcome) return textResponse('Not Found', 404, {}, share);
        return conflictResponse(outcome.meta, share);
      }
      const meta = outcomeMeta(outcome);
      if (wantsJson(request, auth.mode)) {
        return jsonResponse(meta, 200, {
          'X-Note-Version': String(meta.version),
          'X-Note-Rev': String(meta.rev),
          'X-Note-Deleted': '0',
        }, share);
      }
      return redirectResponse(basePath, 303, {}, share);
    }

    let outcome: db.WriteOutcome;
    if (parsed.append !== undefined) {
      outcome = await db.writeAppend(env, name, parsed.append, auth.actor, { baseVersion });
    } else {
      const text = parsed.text ?? '';
      outcome = text === ''
        ? await db.softDelete(env, name, auth.actor, { baseVersion })
        : await db.writeReplace(env, name, text, auth.actor, { baseVersion });
    }
    if (!outcome.ok) return conflictResponse(outcome.meta, share);
    return okWriteResponse(outcomeMeta(outcome), share);
  }

  // GET / HEAD
  if (url.searchParams.has('shares')) {
    if (!auth.canManage) return textResponse('Forbidden', 403, {}, share);
    const shares = await db.listShares(env.DB, name);
    const now = db.nowSec();
    if (wantsJson(request, auth.mode)) {
      return jsonResponse({ shares: shares.map((s) => shareJson(s, now)) }, 200, {}, share);
    }
    return htmlResponse(render.sharesPage({ name, basePath, shares }), 200, {}, share);
  }

  if (url.searchParams.has('history')) {
    if (!auth.canManage) return textResponse('Forbidden', 403, {}, share);
    const row = await db.getNote(env.DB, name);
    const revisions = db.keepsHistory(name) ? await db.listRevisions(env.DB, name) : [];
    const currentVersion = row?.version ?? 0;
    if (wantsJson(request, auth.mode)) {
      return jsonResponse(
        {
          name,
          current_version: currentVersion,
          revisions: revisions.map((revision) => revisionJson(revision, currentVersion)),
        },
        200,
        {},
        share,
      );
    }
    const ordered = [...revisions].reverse();
    const texts = new Map<number, string | null>();
    for (const revision of ordered) {
      if (revision.action === 'delete') {
        texts.set(revision.id, '');
        continue;
      }
      try {
        texts.set(revision.id, await decryptText(env, name, revision.content));
      } catch {
        texts.set(revision.id, null);
      }
    }
    const items: render.HistoryItem[] = [];
    let previous = '';
    for (const revision of ordered) {
      const text = texts.get(revision.id) ?? null;
      if (text === null) {
        items.push({ revision, additions: 0, deletions: 0, hunks: [], decryptError: true });
        continue;
      }
      const diff = computeDiff(previous, text);
      items.push({ revision, additions: diff.additions, deletions: diff.deletions, hunks: diff.hunks });
      previous = text;
    }
    items.reverse();
    return htmlResponse(
      render.historyPage({ name, basePath, currentVersion, items }),
      200,
      {},
      share,
    );
  }

  if (url.searchParams.has('rev')) {
    if (!auth.canManage) return textResponse('Forbidden', 403, {}, share);
    if (!db.keepsHistory(name)) return textResponse('Not Found', 404, {}, share);
    const rawRev = url.searchParams.get('rev') || '';
    if (!isRevHash(rawRev)) return textResponse('Bad Request', 400, {}, share);
    const revision = await db.getRevisionByHash(env.DB, name, rawRev.toLowerCase());
    if (!revision) return textResponse('Not Found', 404, {}, share);
    const content = revision.action === 'delete' ? '' : await decryptText(env, name, revision.content);
    if (url.searchParams.has('raw') || isCurlLike(request)) {
      const meta: NoteMeta = {
        version: revision.note_version,
        rev: revision.rev_hash,
        bytes: effectiveRevisionBytes(revision),
        updated_at: revision.updated_at,
        deleted: false,
      };
      return rawResponse(content, 200, meta, share);
    }
    return htmlResponse(render.revisionPage({ name, basePath, revision, content }), 200, {}, share);
  }

  if (url.searchParams.has('meta')) {
    const row = await db.getNote(env.DB, name);
    return jsonResponse(db.metaFromRow(row), 200, {}, share);
  }

  const row = await db.getNote(env.DB, name);
  const meta = db.metaFromRow(row);

  if (url.searchParams.has('raw') || isCurlLike(request) || auth.mode === 'api') {
    if (!row || row.deleted_at != null) return rawResponse('', 404, meta, share);
    const content = await db.readNoteText(env, name, row);
    return rawResponse(content, 200, meta, share);
  }

  const content = await db.readNoteText(env, name, row);
  return htmlResponse(
    render.notePage({
      name,
      content,
      version: meta.version,
      rev: meta.rev,
      deleted: meta.deleted,
      canManage: auth.canManage,
      shareMode: share,
      canWrite: !share || auth.share?.permission === 'readwrite',
      canRestore: db.keepsHistory(name),
      basePath,
    }),
    200,
    {
      'X-Note-Version': String(meta.version),
      'X-Note-Rev': String(meta.rev),
      'X-Note-Deleted': meta.deleted ? '1' : '0',
    },
    share,
  );
}

export async function handleTokens(request: Request, env: Env, url: URL): Promise<Response> {
  const method = request.method.toUpperCase();
  if (method !== 'GET' && method !== 'HEAD' && method !== 'POST') {
    return textResponse('Method Not Allowed', 405);
  }

  if (method === 'POST') {
    if (!sameOriginOk(request)) return textResponse('Forbidden', 403);
    if (url.searchParams.has('revoke')) {
      const raw = url.searchParams.get('revoke') || '';
      if (!/^\d+$/.test(raw)) return textResponse('Bad Request', 400);
      const ok = await db.revokeApiToken(env, Number(raw));
      if (!ok) return textResponse('Not Found', 404);
      return redirectResponse('/_/tokens', 303);
    }
    let label = 'cli';
    try {
      const form = await request.formData();
      const raw = form.get('label');
      if (typeof raw === 'string' && raw.trim()) label = raw.trim().slice(0, db.MAX_LABEL_LENGTH);
    } catch {
      // empty or non-form POST: fall back to default label
    }
    const created = await db.createApiToken(env, label);
    const tokens = await db.listApiTokens(env.DB);
    return htmlResponse(render.tokensPage({ tokens, newToken: created.token }));
  }

  const tokens = await db.listApiTokens(env.DB);
  return htmlResponse(render.tokensPage({ tokens }));
}

export async function handleImport(request: Request, env: Env): Promise<Response> {
  if (env.ENABLE_IMPORT !== '1') return textResponse('Not Found', 404);
  if (request.method.toUpperCase() !== 'POST') return textResponse('Method Not Allowed', 405);
  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return jsonResponse({ error: 'invalid json' }, 400);
  }
  const notes = (payload as { notes?: unknown })?.notes;
  if (!Array.isArray(notes)) return jsonResponse({ error: 'notes array required' }, 400);

  let imported = 0;
  let existing = 0;
  let invalid = 0;
  let tooLarge = 0;
  const limit = 5000;
  for (const item of notes.slice(0, limit)) {
    const entry = item as { name?: unknown; content?: unknown };
    const name = typeof entry?.name === 'string' ? entry.name : '';
    const content = typeof entry?.content === 'string' ? entry.content : '';
    if (!name || !isValidNoteName(name)) {
      invalid++;
      continue;
    }
    if (new TextEncoder().encode(content).length > db.MAX_NOTE_BYTES) {
      tooLarge++;
      continue;
    }
    try {
      const result = await db.importNote(env, name, content);
      if (result.imported) imported++;
      else existing++;
    } catch (error) {
      if (error instanceof PayloadTooLargeError) tooLarge++;
      else throw error;
    }
  }
  return jsonResponse({ imported, existing, invalid, too_large: tooLarge });
}
