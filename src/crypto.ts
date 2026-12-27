import type { Env } from './types';

const KEY_CACHE = new Map<string, Promise<CryptoKey>>();
const encoder = new TextEncoder();
const decoder = new TextDecoder();

export class PayloadTooLargeError extends Error {
  constructor() {
    super('note is too large');
    this.name = 'PayloadTooLargeError';
  }
}

export function bytesToB64url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function b64urlToBytes(input: string): Uint8Array {
  const normalized = input.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

export function randomBytes(length: number): Uint8Array {
  const out = new Uint8Array(length);
  crypto.getRandomValues(out);
  return out;
}

export function randomToken(prefix = ''): string {
  return prefix + bytesToB64url(randomBytes(32));
}

export async function sha256Hex(input: string | Uint8Array): Promise<string> {
  const data = typeof input === 'string' ? encoder.encode(input) : input;
  const digest = await crypto.subtle.digest('SHA-256', data);
  const bytes = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < bytes.length; i++) hex += bytes[i].toString(16).padStart(2, '0');
  return hex;
}

export function byteLength(text: string): number {
  return encoder.encode(text).length;
}

interface KeyMaterial {
  id: string;
  raw: string;
}

function parseKeys(env: Env): Record<string, string> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(env.NOTE_DATA_KEYS || '');
  } catch {
    throw new Error('NOTE_DATA_KEYS is not valid JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('NOTE_DATA_KEYS must be a JSON object');
  }
  const keys: Record<string, string> = {};
  for (const [id, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new Error('invalid key id in NOTE_DATA_KEYS');
    if (typeof value !== 'string' || value.length === 0) throw new Error('invalid key material');
    const raw = b64urlToBytes(value);
    if (raw.length !== 32) throw new Error('note data keys must be 32 bytes');
    keys[id] = value;
  }
  return keys;
}

function materialFor(env: Env, keyId: string): KeyMaterial {
  if (!env.NOTE_ACTIVE_KEY) throw new Error('NOTE_ACTIVE_KEY is not configured');
  const keys = parseKeys(env);
  const raw = keys[keyId];
  if (!raw) throw new Error('unknown note data key id');
  return { id: keyId, raw };
}

function importAesKey(rawB64url: string): Promise<CryptoKey> {
  const cached = KEY_CACHE.get(rawB64url);
  if (cached) return cached;
  const promise = crypto.subtle.importKey(
    'raw',
    b64urlToBytes(rawB64url),
    { name: 'AES-GCM' },
    false,
    ['encrypt', 'decrypt'],
  );
  KEY_CACHE.set(rawB64url, promise);
  return promise;
}

export async function encryptText(env: Env, noteName: string, plaintext: string): Promise<string> {
  const keyId = env.NOTE_ACTIVE_KEY;
  if (!keyId || !/^[A-Za-z0-9_-]+$/.test(keyId)) throw new Error('NOTE_ACTIVE_KEY is not configured');
  const material = materialFor(env, keyId);
  const key = await importAesKey(material.raw);
  const iv = randomBytes(12);
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: encoder.encode(noteName) },
    key,
    encoder.encode(plaintext),
  );
  return `${material.id}.${bytesToB64url(iv)}.${bytesToB64url(new Uint8Array(ciphertext))}`;
}

export async function decryptText(env: Env, noteName: string, blob: string): Promise<string> {
  if (!blob) return '';
  const parts = blob.split('.');
  if (parts.length !== 3) throw new Error('invalid ciphertext format');
  const [keyId, ivB64, ctB64] = parts;
  const material = materialFor(env, keyId);
  const key = await importAesKey(material.raw);
  const plaintext = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: b64urlToBytes(ivB64), additionalData: encoder.encode(noteName) },
    key,
    b64urlToBytes(ctB64),
  );
  return decoder.decode(plaintext);
}
