export interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
  NOTE_DATA_KEYS: string;
  NOTE_ACTIVE_KEY: string;
  ACCESS_TEAM_DOMAIN: string;
  ACCESS_AUD: string;
  ACCESS_ALLOWED_EMAIL: string;
  ACCESS_JWKS_JSON?: string;
  ENABLE_IMPORT?: string;
}

export interface NoteRow {
  name: string;
  content: string;
  bytes: number;
  version: number;
  created_at: number;
  updated_at: number;
  deleted_at: number | null;
  last_rev_id: number | null;
  last_rev_hash: string | null;
}

export interface RevisionRow {
  id: number;
  name: string;
  content: string;
  bytes: number;
  note_version: number;
  action: string;
  actor: string;
  created_at: number;
  updated_at: number;
  rev_hash: string;
}

export type SharePermission = 'read' | 'append' | 'readwrite';

export interface ShareRow {
  id: number;
  name: string;
  token_hash: string;
  token_tail: string | null;
  permission: SharePermission;
  created_at: number;
  expires_at: number | null;
  revoked_at: number | null;
  last_used_at: number | null;
  last_used_ip: string | null;
  use_count: number;
}

export interface ApiTokenRow {
  id: number;
  label: string;
  token_hash: string;
  created_at: number;
  last_used_at: number | null;
  revoked_at: number | null;
}

export type Actor = 'web' | 'api' | 'share' | 'import';
export type RevisionAction = 'create' | 'update' | 'append' | 'delete' | 'restore' | 'import';
export type AuthMode = 'browser' | 'api' | 'share';

export interface AuthContext {
  mode: AuthMode;
  actor: Actor;
  canManage: boolean;
  share?: ShareRow;
}

export interface NoteMeta {
  version: number;
  rev: string;
  bytes: number;
  updated_at: number | null;
  deleted: boolean;
}
