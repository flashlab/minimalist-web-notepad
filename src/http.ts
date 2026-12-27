import type { NoteMeta } from './types';

export class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
    this.name = 'HttpError';
  }
}

export const RESERVED_NOTE_NAMES = new Set([
  'api',
  's',
  'assets',
  'favicon.ico',
  'favicon.svg',
  'styles.css',
  'script.js',
  'markdown-it.min.js',
  'markdown-it-container.min.js',
  'markdown-it-attrs.browser.min.js',
]);

const NOTE_NAME_RE = /^[\w~-]+(\.\w+)?$/;

export function isValidNoteName(name: string): boolean {
  if (!name || name.length > 64) return false;
  if (!NOTE_NAME_RE.test(name)) return false;
  if (RESERVED_NOTE_NAMES.has(name)) return false;
  return true;
}

export function randomNoteName(): string {
  const alphabet = '234579abcdefghjkmnpqrstwxyz';
  const limit = 256 - (256 % alphabet.length);
  const out: string[] = [];
  while (out.length < 5) {
    const bytes = new Uint8Array(8);
    crypto.getRandomValues(bytes);
    for (const value of bytes) {
      if (value >= limit) continue;
      out.push(alphabet[value % alphabet.length]);
      if (out.length === 5) break;
    }
  }
  return out.join('');
}

export function isCurlLike(request: Request): boolean {
  const ua = request.headers.get('User-Agent') || '';
  return /^(curl|wget)/i.test(ua);
}

export function sameOriginOk(request: Request): boolean {
  const origin = request.headers.get('Origin');
  if (!origin) return true;
  try {
    return origin === new URL(request.url).origin;
  } catch {
    return false;
  }
}

export function wantsJson(request: Request, mode: string): boolean {
  if (mode === 'api') return true;
  const accept = request.headers.get('Accept') || '';
  return accept.toLowerCase().includes('application/json');
}

export function baseHeaders(extra: Record<string, string> = {}, share = false): Headers {
  const headers = new Headers();
  headers.set('Cache-Control', 'no-store');
  headers.set('X-Robots-Tag', 'noindex, nofollow');
  headers.set('X-Content-Type-Options', 'nosniff');
  if (share) headers.set('Referrer-Policy', 'no-referrer');
  for (const [key, value] of Object.entries(extra)) headers.set(key, value);
  return headers;
}

export function metaHeaders(meta: NoteMeta, extra: Record<string, string> = {}, share = false): Headers {
  return baseHeaders(
    {
      ...extra,
      'X-Note-Version': String(meta.version),
      'X-Note-Rev': String(meta.rev),
      'X-Note-Deleted': meta.deleted ? '1' : '0',
    },
    share,
  );
}

export function textResponse(
  body: string,
  status = 200,
  extra: Record<string, string> = {},
  share = false,
): Response {
  return new Response(body, {
    status,
    headers: baseHeaders({ 'Content-Type': 'text/plain; charset=utf-8', ...extra }, share),
  });
}

export function htmlResponse(html: string, status = 200, extra: Record<string, string> = {}, share = false): Response {
  return new Response(html, {
    status,
    headers: baseHeaders({ 'Content-Type': 'text/html; charset=UTF-8', ...extra }, share),
  });
}

export function jsonResponse(
  value: unknown,
  status = 200,
  extra: Record<string, string> = {},
  share = false,
): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: baseHeaders({ 'Content-Type': 'application/json; charset=utf-8', ...extra }, share),
  });
}

export function redirectResponse(location: string, status = 302, extra: Record<string, string> = {}, share = false): Response {
  return new Response(null, {
    status,
    headers: baseHeaders({ Location: location, ...extra }, share),
  });
}

export function parseBaseValue(raw: unknown): number | null {
  if (raw == null) return null;
  const text = String(raw);
  if (text === '') return null;
  if (!/^\d+$/.test(text)) throw new HttpError(400, 'Bad Request');
  const value = Number(text);
  if (!Number.isSafeInteger(value) || value < 0) throw new HttpError(400, 'Bad Request');
  return value;
}

export function metaFromOutcome(meta: NoteMeta): Record<string, unknown> {
  return { ...meta };
}
