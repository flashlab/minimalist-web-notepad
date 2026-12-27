import type { Env } from './types';
import { b64urlToBytes } from './crypto';

export interface AccessIdentity {
  email: string;
  sub?: string;
  claims: Record<string, unknown>;
}

interface Jwk extends JsonWebKey {
  kid?: string;
}

interface JwksCacheEntry {
  keys: Jwk[];
  fetchedAt: number;
}

const JWKS_TTL_MS = 10 * 60 * 1000;
const JWKS_RETRY_MS = 30 * 1000;
const CLOCK_SKEW_SEC = 30;
const cache = new Map<string, JwksCacheEntry>();

export class AccessUnavailableError extends Error {
  constructor(message = 'access verification unavailable') {
    super(message);
    this.name = 'AccessUnavailableError';
  }
}

function normalizeTeamDomain(raw: string): string {
  const trimmed = (raw || '').trim().replace(/\/+$/, '');
  if (!trimmed) throw new AccessUnavailableError('ACCESS_TEAM_DOMAIN is not configured');
  return trimmed;
}

function cacheKey(env: Env): string {
  return `${normalizeTeamDomain(env.ACCESS_TEAM_DOMAIN)}|${env.ACCESS_JWKS_JSON ? 'inline' : 'remote'}`;
}

async function loadJwks(env: Env, forceRefresh: boolean): Promise<Jwk[]> {
  const key = cacheKey(env);
  const now = Date.now();
  const cached = cache.get(key);
  if (cached) {
    const age = now - cached.fetchedAt;
    if (!forceRefresh && age < JWKS_TTL_MS) return cached.keys;
    if (forceRefresh && age < JWKS_RETRY_MS) return cached.keys;
  }

  let text: string;
  if (env.ACCESS_JWKS_JSON) {
    text = env.ACCESS_JWKS_JSON;
  } else {
    const url = `${normalizeTeamDomain(env.ACCESS_TEAM_DOMAIN)}/cdn-cgi/access/certs`;
    let response: Response;
    try {
      response = await fetch(url, { headers: { 'User-Agent': 'minimalist-notepad-worker' } });
    } catch {
      throw new AccessUnavailableError('failed to fetch Access signing keys');
    }
    if (!response.ok) throw new AccessUnavailableError('failed to fetch Access signing keys');
    text = await response.text();
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new AccessUnavailableError('invalid Access signing keys');
  }
  const keys = (parsed as { keys?: unknown }).keys;
  if (!Array.isArray(keys) || keys.length === 0) {
    throw new AccessUnavailableError('invalid Access signing keys');
  }
  cache.set(key, { keys: keys as Jwk[], fetchedAt: now });
  return keys as Jwk[];
}

function decodeSegment(segment: string): Uint8Array {
  try {
    return b64urlToBytes(segment);
  } catch {
    throw new Error('invalid jwt encoding');
  }
}

function decodeJsonSegment(segment: string): Record<string, unknown> {
  const text = new TextDecoder().decode(decodeSegment(segment));
  const value: unknown = JSON.parse(text);
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid jwt');
  return value as Record<string, unknown>;
}

function allowedEmails(env: Env): string[] {
  return (env.ACCESS_ALLOWED_EMAIL || '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

function audienceMatches(aud: unknown, expected: string): boolean {
  if (!expected) return false;
  if (typeof aud === 'string') return aud === expected;
  if (Array.isArray(aud)) return aud.some((value) => value === expected);
  return false;
}

export async function verifyAccessJwt(token: string, env: Env): Promise<AccessIdentity | null> {
  if (!token) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;

  let header: Record<string, unknown>;
  let payload: Record<string, unknown>;
  let signature: Uint8Array;
  try {
    header = decodeJsonSegment(parts[0]);
    payload = decodeJsonSegment(parts[1]);
    signature = decodeSegment(parts[2]);
  } catch {
    return null;
  }

  if (header.alg !== 'RS256') return null;

  const nowSec = Math.floor(Date.now() / 1000);
  const exp = payload.exp;
  const nbf = payload.nbf;
  if (typeof exp !== 'number' || exp < nowSec - CLOCK_SKEW_SEC) return null;
  if (typeof nbf === 'number' && nbf > nowSec + CLOCK_SKEW_SEC) return null;

  const teamDomain = normalizeTeamDomain(env.ACCESS_TEAM_DOMAIN);
  if (payload.iss !== teamDomain) return null;
  if (!audienceMatches(payload.aud, (env.ACCESS_AUD || '').trim())) return null;
  if (payload.type !== 'app') return null;

  const email = typeof payload.email === 'string' ? payload.email.toLowerCase() : '';
  if (!email || !allowedEmails(env).includes(email)) return null;

  const kid = typeof header.kid === 'string' ? header.kid : '';
  let keys = await loadJwks(env, false);
  let jwk = kid ? keys.find((k) => k.kid === kid) : keys[0];
  if (!jwk && kid) {
    keys = await loadJwks(env, true);
    jwk = keys.find((k) => k.kid === kid);
  }
  if (!jwk) return null;

  try {
    const publicKey = await crypto.subtle.importKey(
      'jwk',
      jwk,
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
      false,
      ['verify'],
    );
    const data = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);
    const valid = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', publicKey, signature, data);
    if (!valid) return null;
  } catch {
    return null;
  }

  return { email, sub: typeof payload.sub === 'string' ? payload.sub : undefined, claims: payload };
}

function tokenFromCookie(request: Request): string | null {
  const cookie = request.headers.get('Cookie');
  if (!cookie) return null;
  for (const part of cookie.split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    const name = part.slice(0, index).trim();
    if (name !== 'CF_Authorization') continue;
    const value = part.slice(index + 1).trim();
    try {
      return decodeURIComponent(value);
    } catch {
      return value;
    }
  }
  return null;
}

export async function getAccessIdentity(request: Request, env: Env): Promise<AccessIdentity | null> {
  const headerToken = request.headers.get('Cf-Access-Jwt-Assertion');
  const token = headerToken || tokenFromCookie(request);
  if (!token) return null;
  return verifyAccessJwt(token, env);
}

export function clearJwksCacheForTests(): void {
  cache.clear();
}
