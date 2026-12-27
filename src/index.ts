import type { Env } from './types';
import { AccessUnavailableError, getAccessIdentity } from './access';
import * as db from './db';
import { PayloadTooLargeError } from './crypto';
import { handleDir, handleImport, handleNote, handleTokens } from './handlers';
import {
  HttpError,
  isValidNoteName,
  jsonResponse,
  randomNoteName,
  redirectResponse,
  textResponse,
} from './http';

function bearerToken(request: Request): string | null {
  const header = request.headers.get('Authorization') || '';
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return match ? match[1] : null;
}

function clientIp(request: Request): string {
  const cf = (request.headers.get('CF-Connecting-IP') || '').trim();
  if (cf) return cf.slice(0, 64);
  const forwarded = (request.headers.get('X-Forwarded-For') || '').split(',')[0]?.trim() || '';
  return forwarded.slice(0, 64);
}

async function route(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;

  if (path.startsWith('/assets/')) {
    try {
      return await env.ASSETS.fetch(request);
    } catch {
      return textResponse('Not Found', 404);
    }
  }

  // Bearer-authenticated API. These paths bypass Cloudflare Access.
  if (path === '/api' || path.startsWith('/api/')) {
    const token = bearerToken(request);
    const apiToken = token ? await db.findApiTokenByBearer(env, token) : null;
    if (!apiToken) return jsonResponse({ error: 'unauthorized' }, 401);

    if (path === '/api/_/import') return await handleImport(request, env);

    if (path === '/api' || path === '/api/') {
      return await handleDir(request, env, url, true);
    }

    const rest = path.slice('/api/'.length);
    if (rest.includes('/')) return textResponse('Not Found', 404);
    let rawName: string;
    try {
      rawName = decodeURIComponent(rest);
    } catch {
      return textResponse('Bad Request', 400);
    }
    if (!isValidNoteName(rawName)) {
      return redirectResponse(`/api/${randomNoteName()}`, 302);
    }
    const name = rawName;
    return await handleNote(
      request,
      env,
      url,
      name,
      { mode: 'api', actor: 'api', canManage: true },
      { basePath: `/api/${name}` },
    );
  }

  // Share links bypass Cloudflare Access and authenticate with their token.
  if (path === '/s' || path.startsWith('/s/')) {
    if (!path.startsWith('/s/')) return textResponse('Not Found', 404, {}, true);
    const rest = path.slice('/s/'.length);
    if (!rest || rest.includes('/')) return textResponse('Not Found', 404, {}, true);
    let token: string;
    try {
      token = decodeURIComponent(rest);
    } catch {
      return textResponse('Bad Request', 400, {}, true);
    }
    const share = await db.findShareByToken(env, token, clientIp(request));
    if (!share) return textResponse('Not Found', 404, {}, true);
    return await handleNote(
      request,
      env,
      url,
      share.name,
      { mode: 'share', actor: 'share', canManage: false, share },
      { basePath: `/s/${encodeURIComponent(token)}` },
    );
  }

  // Everything else must have passed Cloudflare Access. Verify the Access JWT
  // inside the Worker as well: never trust headers that Access did not sign.
  let identity;
  try {
    identity = await getAccessIdentity(request, env);
  } catch (error) {
    if (error instanceof AccessUnavailableError) {
      return textResponse('Authentication temporarily unavailable', 503);
    }
    throw error;
  }
  if (!identity) return textResponse('Unauthorized', 401);

  if (path === '/_/tokens' || path === '/_/tokens/') {
    return await handleTokens(request, env, url);
  }
  if (path === '/_/import') return await handleImport(request, env);
  if (path.startsWith('/_/')) return textResponse('Not Found', 404);

  if (path === '/' || path === '') {
    const legacyNote = url.searchParams.get('note');
    if (legacyNote !== null && isValidNoteName(legacyNote)) {
      const next = new URL(url);
      next.pathname = `/${legacyNote}`;
      next.searchParams.delete('note');
      return redirectResponse(`${next.pathname}${next.search}`, 302);
    }
    return await handleDir(request, env, url, false);
  }

  const segment = path.slice(1);
  if (segment.includes('/')) return textResponse('Not Found', 404);
  let name: string;
  try {
    name = decodeURIComponent(segment);
  } catch {
    return textResponse('Bad Request', 400);
  }
  if (!isValidNoteName(name)) {
    return redirectResponse(`/${randomNoteName()}`, 302);
  }

  return await handleNote(
    request,
    env,
    url,
    name,
    { mode: 'browser', actor: 'web', canManage: true },
    { basePath: `/${name}` },
  );
}

export default {
  async fetch(request: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
    try {
      return await route(request, env);
    } catch (error) {
      if (error instanceof HttpError) return textResponse(error.message || 'Error', error.status);
      if (error instanceof PayloadTooLargeError) return textResponse('Payload Too Large', 413);
      if (error instanceof AccessUnavailableError) return textResponse('Authentication temporarily unavailable', 503);
      console.error('worker error', error instanceof Error ? `${error.name}: ${error.message}` : 'unknown');
      return textResponse('Internal Server Error', 500);
    }
  },
};
