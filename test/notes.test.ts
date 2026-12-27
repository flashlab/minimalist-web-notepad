/// <reference types="@cloudflare/vitest-plugin/types" />
import { beforeEach, describe, expect, it } from 'vitest';
import { env, SELF } from 'cloudflare:test';
import type { Env } from '../src/types';
import { createApiToken } from '../src/db';
import accessKey from './fixtures/access-key.json';

const testEnv = env as unknown as Env;

function b64url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function jsonB64url(value: unknown): string {
  return b64url(new TextEncoder().encode(JSON.stringify(value)));
}

async function accessHeaders(email = 'owner@example.com', overrides: Record<string, unknown> = {}): Promise<Record<string, string>> {
  const now = Math.floor(Date.now() / 1000);
  const header = jsonB64url({ alg: 'RS256', typ: 'JWT', kid: accessKey.kid });
  const payload = jsonB64url({
    iss: 'https://test.cloudflareaccess.com',
    aud: 'test-aud',
    email,
    type: 'app',
    sub: 'owner-id',
    iat: now,
    exp: now + 3600,
    ...overrides,
  });
  const key = await crypto.subtle.importKey(
    'jwk',
    accessKey.privateJwk as JsonWebKey,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signature = await crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5',
    key,
    new TextEncoder().encode(`${header}.${payload}`),
  );
  return { 'Cf-Access-Jwt-Assertion': `${header}.${payload}.${b64url(new Uint8Array(signature))}` };
}

async function bearer(): Promise<Record<string, string>> {
  const created = await createApiToken(testEnv, 'test');
  return { Authorization: `Bearer ${created.token}` };
}

function postForm(url: string, data: Record<string, string>, headers: Record<string, string> = {}): RequestInit {
  return {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
      ...headers,
    },
    body: new URLSearchParams(data),
  };
}

beforeEach(async () => {
  await testEnv.DB.batch([
    testEnv.DB.prepare('DELETE FROM notes'),
    testEnv.DB.prepare('DELETE FROM revisions'),
    testEnv.DB.prepare('DELETE FROM shares'),
    testEnv.DB.prepare('DELETE FROM api_tokens'),
  ]);
});

describe('access authentication', () => {
  it('requires a valid Access JWT for browser routes', async () => {
    const anon = await SELF.fetch('https://example.com/foo');
    expect(anon.status).toBe(401);

    const wrongEmail = await SELF.fetch('https://example.com/foo', {
      headers: await accessHeaders('intruder@example.com'),
    });
    expect(wrongEmail.status).toBe(401);

    const wrongAud = await SELF.fetch('https://example.com/foo', {
      headers: await accessHeaders('owner@example.com', { aud: 'other-aud' }),
    });
    expect(wrongAud.status).toBe(401);

    const expired = await SELF.fetch('https://example.com/foo', {
      headers: await accessHeaders('owner@example.com', { exp: Math.floor(Date.now() / 1000) - 120 }),
    });
    expect(expired.status).toBe(401);

    const ok = await SELF.fetch('https://example.com/foo', {
      headers: await accessHeaders(),
    });
    expect(ok.status).toBe(200);
    expect(await ok.text()).toContain('<textarea id="content"');
  });

  it('allows form edits with Access and serves raw from the editor route', async () => {
    const headers = await accessHeaders();
    const save = await SELF.fetch(
      'https://example.com/mynote',
      postForm('https://example.com/mynote', { text: 'hello', base: '0' }, headers),
    );
    expect(save.status).toBe(200);
    expect(save.headers.get('X-Note-Version')).toBe('1');

    const page = await SELF.fetch('https://example.com/mynote', { headers });
    const pageHtml = await page.text();
    expect(pageHtml).toContain('hello');
    expect(pageHtml).toContain('id="md-toggle"');
    expect(pageHtml).toContain('href="/mynote?raw"');
    expect(pageHtml).not.toContain('data-readonly');

    // The legacy ?readonly query/field is no longer a write guard; permissions do that.
    const legacyPage = await SELF.fetch('https://example.com/mynote?readonly', { headers });
    expect(await legacyPage.text()).not.toContain('data-readonly="1"');
    const legacyWrite = await SELF.fetch(
      'https://example.com/mynote?readonly',
      postForm('https://example.com/mynote?readonly', { text: 'updated', base: '1' }, headers),
    );
    expect(legacyWrite.status).toBe(200);

    const raw = await SELF.fetch('https://example.com/mynote?raw', { headers });
    expect(raw.status).toBe(200);
    expect(raw.headers.get('Content-Type') || '').toContain('text/plain');
    expect(await raw.text()).toBe('updated');

    const tokenPage = await SELF.fetch('https://example.com/_/tokens', { headers });
    expect(tokenPage.status).toBe(200);
    const tokensAnon = await SELF.fetch('https://example.com/_/tokens');
    expect(tokensAnon.status).toBe(401);

    const asset = await SELF.fetch('https://example.com/assets/styles.css');
    expect(asset.status).toBe(200);
    expect(asset.headers.get('Content-Type') || '').toContain('text/css');
  });
});

describe('API', () => {
  it('supports CRUD, append, soft delete, restore and conflicts', async () => {
    const auth = await bearer();
    const noAuth = await SELF.fetch('https://example.com/api/foo');
    expect(noAuth.status).toBe(401);

    const create = await SELF.fetch('https://example.com/api/foo', postForm('https://example.com/api/foo', { text: 'hello', base: '0' }, auth));
    expect(create.status).toBe(200);
    expect(create.headers.get('X-Note-Version')).toBe('1');
    const createRev = create.headers.get('X-Note-Rev');
    expect(createRev).toMatch(/^[0-9a-f]{7}$/);

    const raw = await SELF.fetch('https://example.com/api/foo', { headers: auth });
    expect(raw.status).toBe(200);
    expect(await raw.text()).toBe('hello');

    const meta = await SELF.fetch('https://example.com/api/foo?meta', { headers: auth });
    expect(await meta.json()).toMatchObject({ version: 1, bytes: 5, deleted: false });

    const append = await SELF.fetch('https://example.com/api/foo', postForm('https://example.com/api/foo', { append: 'world', base: '1' }, auth));
    expect(append.status).toBe(200);
    expect(append.headers.get('X-Note-Version')).toBe('2');
    expect(await (await SELF.fetch('https://example.com/api/foo', { headers: auth })).text()).toBe('helloworld\n');

    // The create revision is kept; the following append is a separate revision
    // (only consecutive update/append writes are coalesced).
    let history = await (await SELF.fetch('https://example.com/api/foo?history', { headers: auth })).json() as { revisions: Array<{ rev: string; action: string }> };
    expect(history.revisions.length).toBe(2);
    expect(history.revisions.map((r) => r.action)).toEqual(['append', 'create']);
    for (const revision of history.revisions) expect(revision.rev).toMatch(/^[0-9a-f]{7}$/);
    expect(history.revisions[1].rev).toBe(createRev);

    const stale = await SELF.fetch('https://example.com/api/foo', postForm('https://example.com/api/foo', { text: 'stale', base: '1' }, auth));
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ version: 2 });
    expect(await (await SELF.fetch('https://example.com/api/foo', { headers: auth })).text()).toBe('helloworld\n');

    const deleted = await SELF.fetch('https://example.com/api/foo', postForm('https://example.com/api/foo', { text: '', base: '2' }, auth));
    expect(deleted.status).toBe(200);
    expect(deleted.headers.get('X-Note-Deleted')).toBe('1');
    expect(deleted.headers.get('X-Note-Version')).toBe('3');

    const rawDeleted = await SELF.fetch('https://example.com/api/foo', { headers: auth });
    expect(rawDeleted.status).toBe(404);
    const metaDeleted = await SELF.fetch('https://example.com/api/foo?meta', { headers: auth });
    expect(await metaDeleted.json()).toMatchObject({ version: 3, deleted: true });

    const dirTrash = await SELF.fetch('https://example.com/api/?trash=1', { headers: auth });
    expect(await dirTrash.text()).toContain('foo');

    const restore = await SELF.fetch('https://example.com/api/foo?restore=last', postForm('https://example.com/api/foo?restore=last', { base: '3' }, auth));
    expect(restore.status).toBe(200);
    expect(restore.headers.get('X-Note-Deleted')).toBe('0');
    expect(restore.headers.get('X-Note-Version')).toBe('4');
    expect(await (await SELF.fetch('https://example.com/api/foo', { headers: auth })).text()).toBe('helloworld\n');

    const historyAfter = await (await SELF.fetch('https://example.com/api/foo?history', { headers: auth })).json() as {
      revisions: Array<{ rev: string; action: string; bytes: number }>;
    };
    expect(historyAfter.revisions.some((r) => r.action === 'delete')).toBe(true);
    expect(historyAfter.revisions.some((r) => r.action === 'restore')).toBe(true);
    expect(historyAfter.revisions.find((r) => r.action === 'delete')?.bytes).toBe(0);

    const oldCreate = historyAfter.revisions.find((r) => r.action === 'create');
    expect(oldCreate).toBeTruthy();
    expect(oldCreate!.rev).toMatch(/^[0-9a-f]{7}$/);
    const revRaw = await SELF.fetch(`https://example.com/api/foo?rev=${oldCreate!.rev}&raw`, { headers: auth });
    expect(await revRaw.text()).toBe('hello');
  });

  it('keeps at most 10 revisions per note and supports restoring an older version', async () => {
    const auth = await bearer();
    for (let i = 0; i < 12; i++) {
      const resp = await SELF.fetch(
        'https://example.com/api/cap',
        postForm('https://example.com/api/cap', { text: `content-${i}`, base: String(i) }, auth),
      );
      expect(resp.status).toBe(200);
      expect(resp.headers.get('X-Note-Version')).toBe(String(i + 1));
      // Defeat the coalescing window so every write creates a revision.
      await testEnv.DB.prepare('UPDATE revisions SET updated_at = updated_at - 1000 WHERE name = ?').bind('cap').run();
    }
    const history = await (await SELF.fetch('https://example.com/api/cap?history', { headers: auth })).json() as {
      current_version: number;
      revisions: Array<{ rev: string; note_version: number; current: boolean }>;
    };
    expect(history.current_version).toBe(12);
    expect(history.revisions.length).toBe(10);
    expect(history.revisions[0].current).toBe(true);
    expect(Math.min(...history.revisions.map((r) => r.note_version))).toBe(3);
    for (const revision of history.revisions) expect(revision.rev).toMatch(/^[0-9a-f]{7}$/);
    expect(new Set(history.revisions.map((revision) => revision.rev)).size).toBe(10);

    const old = history.revisions[history.revisions.length - 1];
    const oldRawBefore = await (await SELF.fetch(`https://example.com/api/cap?rev=${old.rev}&raw`, { headers: auth })).text();
    expect(oldRawBefore).toBe('content-2');
    const restored = await SELF.fetch(
      `https://example.com/api/cap?restore=${old.rev}`,
      postForm(`https://example.com/api/cap?restore=${old.rev}`, { base: '12' }, auth),
    );
    expect(restored.status).toBe(200);
    expect(restored.headers.get('X-Note-Version')).toBe('13');
    const raw = await SELF.fetch('https://example.com/api/cap', { headers: auth });
    expect(await raw.text()).toBe(oldRawBefore);
  });

  it('coalesces consecutive update writes inside the 120s window', async () => {
    const auth = await bearer();
    await SELF.fetch('https://example.com/api/coal', postForm('https://example.com/api/coal', { text: 'one', base: '0' }, auth));
    await SELF.fetch('https://example.com/api/coal', postForm('https://example.com/api/coal', { text: 'two', base: '1' }, auth));
    const third = await SELF.fetch('https://example.com/api/coal', postForm('https://example.com/api/coal', { text: 'three', base: '2' }, auth));
    expect(third.status).toBe(200);
    expect(third.headers.get('X-Note-Version')).toBe('3');
    const history = await (await SELF.fetch('https://example.com/api/coal?history', { headers: auth })).json() as {
      revisions: Array<{ action: string; note_version: number }>;
    };
    expect(history.revisions.length).toBe(2);
    expect(history.revisions[0]).toMatchObject({ action: 'update', note_version: 3 });
    expect(history.revisions[1]).toMatchObject({ action: 'create', note_version: 1 });
    expect(await (await SELF.fetch('https://example.com/api/coal', { headers: auth })).text()).toBe('three');
  });

  it('rejects oversized payloads and handles invalid base values', async () => {
    const auth = await bearer();
    const huge = 'x'.repeat(512 * 1024 + 1);
    const resp = await SELF.fetch('https://example.com/api/big', postForm('https://example.com/api/big', { text: huge }, auth));
    expect(resp.status).toBe(413);

    const badBase = await SELF.fetch('https://example.com/api/big', postForm('https://example.com/api/big', { text: 'x', base: 'abc' }, auth));
    expect(badBase.status).toBe(400);
  });
});

describe('shares', () => {
  it('creates read/append links, works without Access, and revokes them', async () => {
    const auth = await bearer();
    await SELF.fetch('https://example.com/api/shareme', postForm('https://example.com/api/shareme', { text: 'secret body' }, auth));

    const readCreate = await SELF.fetch(
      'https://example.com/api/shareme?shares',
      postForm('https://example.com/api/shareme?shares', { permission: 'read', expires: '7' }, auth),
    );
    expect(readCreate.status).toBe(201);
    const readShare = await readCreate.json() as { id: number; url: string };
    const readToken = readShare.url.split('/s/')[1];

    const sharePage = await SELF.fetch(`https://example.com/s/${readToken}`);
    expect(sharePage.status).toBe(200);
    expect(sharePage.headers.get('Referrer-Policy')).toBe('no-referrer');
    const html = await sharePage.text();
    expect(html).toContain('secret body');
    expect(html).toContain('id="md-toggle"');
    expect(html).toContain(`href="/s/${readToken}?raw"`);
    expect(html).toContain('<textarea id="content" readonly>');

    const shareRaw = await SELF.fetch(`https://example.com/s/${readToken}?raw`);
    expect(shareRaw.status).toBe(200);
    expect(await shareRaw.text()).toBe('secret body');

    const sharePost = await SELF.fetch(`https://example.com/s/${readToken}`, { method: 'POST', body: 'nope' });
    expect(sharePost.status).toBe(403);

    const shareHistory = await SELF.fetch(`https://example.com/s/${readToken}?history`);
    expect(shareHistory.status).toBe(403);

    const appendCreate = await SELF.fetch(
      'https://example.com/api/shareme?shares',
      postForm('https://example.com/api/shareme?shares', { permission: 'append', expires: 'never' }, auth),
    );
    const appendShare = await appendCreate.json() as { id: number; url: string };
    const appendToken = appendShare.url.split('/s/')[1];
    const appendResp = await SELF.fetch(`https://example.com/s/${appendToken}`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: 'from share',
    });
    expect(appendResp.status).toBe(200);
    expect(await (await SELF.fetch('https://example.com/api/shareme', { headers: auth })).text()).toBe('secret bodyfrom share\n');

    const revoke = await SELF.fetch(
      `https://example.com/api/shareme?shares&revoke=${readShare.id}`,
      { method: 'POST', headers: auth },
    );
    expect(revoke.status).toBe(200);
    expect((await SELF.fetch(`https://example.com/s/${readToken}`)).status).toBe(404);

    const list = await (await SELF.fetch('https://example.com/api/shareme?shares', { headers: auth })).json() as {
      shares: Array<{ id: number; status: string }>;
    };
    expect(list.shares.find((s) => s.id === readShare.id)?.status).toBe('revoked');
  });
});

describe('temp history and readwrite shares', () => {
  it('keeps no history for temp-prefixed notes', async () => {
    const auth = await bearer();
    const access = await accessHeaders();
    for (const name of ['temp', 'tempfoo']) {
      const create = await SELF.fetch(`https://example.com/api/${name}`, postForm(`https://example.com/api/${name}`, { text: 'one', base: '0' }, auth));
      expect(create.status).toBe(200);
      const update = await SELF.fetch(`https://example.com/api/${name}`, postForm(`https://example.com/api/${name}`, { text: 'two', base: '1' }, auth));
      expect(update.status).toBe(200);
      const history = await (await SELF.fetch(`https://example.com/api/${name}?history`, { headers: auth })).json() as { revisions: unknown[] };
      expect(history.revisions).toEqual([]);
      const html = await (await SELF.fetch(`https://example.com/${name}?history`, { headers: access })).text();
      expect(html).toContain('暂无历史版本');
      expect(html).not.toContain('class="diff-stat"');
      const count = await testEnv.DB.prepare('SELECT COUNT(*) AS count FROM revisions WHERE name = ?').bind(name).first<{ count: number }>();
      expect(count?.count).toBe(0);
    }
  });

  it('allows readwrite share editing and displays IP/token-tail/validity metadata', async () => {
    const access = await accessHeaders();
    const auth = await bearer();
    await SELF.fetch('https://example.com/api/rw', postForm('https://example.com/api/rw', { text: 'original', base: '0' }, auth));

    const createdResp = await SELF.fetch('https://example.com/api/rw?shares', {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ permission: 'readwrite', expires: '7' }),
    });
    expect(createdResp.status).toBe(201);
    const created = await createdResp.json() as { url: string; permission: string };
    expect(created.permission).toBe('readwrite');
    const token = created.url.split('/s/')[1];

    const page = await SELF.fetch(`https://example.com/s/${token}`, {
      headers: { 'CF-Connecting-IP': '203.0.113.7' },
    });
    const pageHtml = await page.text();
    expect(pageHtml).toContain('data-writable="1"');
    expect(pageHtml).toContain('<textarea id="content">');
    expect(pageHtml).not.toContain('<textarea id="content" readonly>');

    const edit = await SELF.fetch(
      `https://example.com/s/${token}`,
      postForm(`https://example.com/s/${token}`, { text: 'edited via share', base: '1' }),
    );
    expect(edit.status).toBe(200);
    expect(edit.headers.get('X-Note-Version')).toBe('2');
    expect(await (await SELF.fetch(`https://example.com/s/${token}?raw`)).text()).toBe('edited via share');

    const append = await SELF.fetch(
      `https://example.com/s/${token}`,
      postForm(`https://example.com/s/${token}`, { append: 'more', base: '2' }),
    );
    expect(append.status).toBe(200);
    expect(await (await SELF.fetch(`https://example.com/s/${token}?raw`)).text()).toBe('edited via sharemore\n');

    const stale = await SELF.fetch(
      `https://example.com/s/${token}`,
      postForm(`https://example.com/s/${token}`, { text: 'stale', base: '1' }),
    );
    expect(stale.status).toBe(409);

    const sharesHtml = await (await SELF.fetch('https://example.com/rw?shares', { headers: access })).text();
    expect(sharesHtml).toContain('<option value="readwrite">读写</option>');
    expect(sharesHtml).not.toContain('仅追加（适合脚本）');
    expect(sharesHtml).toContain('<th>有效期</th>');
    expect(sharesHtml).toContain('<th>最近使用</th>');
    expect(sharesHtml).toContain(token.slice(-7));
    expect(sharesHtml).toContain('203.0.113.7');
    expect(sharesHtml).toContain('title="');
    expect(sharesHtml).toContain('7 天');
  });
});

describe('history UI and trash', () => {
  it('uses 7-char revision hashes, shows line stats and diffs, and hides delete restore', async () => {
    const headers = await accessHeaders();
    const post = (url: string, data: Record<string, string>) =>
      SELF.fetch(url, { ...postForm(url, data, headers), redirect: 'manual' });
    const backdate = () =>
      testEnv.DB.prepare('UPDATE revisions SET updated_at = updated_at - 1000 WHERE name = ?').bind('ui').run();

    const first = await post('https://example.com/ui', { text: 'one\ntwo', base: '0' });
    expect(first.status).toBe(200);
    await backdate();
    const second = await post('https://example.com/ui', { text: 'one\nchanged', base: '1' });
    expect(second.status).toBe(200);
    const secondRev = second.headers.get('X-Note-Rev');
    expect(secondRev).toMatch(/^[0-9a-f]{7}$/);
    await backdate();
    const deleted = await post('https://example.com/ui', { text: '', base: '2' });
    expect(deleted.status).toBe(200);

    const historyJson = await (await SELF.fetch('https://example.com/ui?history', {
      headers: { ...headers, Accept: 'application/json' },
    })).json() as {
      revisions: Array<{ rev: string; action: string; bytes: number; current: boolean }>;
    };
    expect(historyJson.revisions.map((revision) => revision.action)).toEqual(['delete', 'update', 'create']);
    for (const revision of historyJson.revisions) expect(revision.rev).toMatch(/^[0-9a-f]{7}$/);
    const deleteRev = historyJson.revisions.find((revision) => revision.action === 'delete')!.rev;

    let html = await (await SELF.fetch('https://example.com/ui?history', { headers })).text();
    expect(html).toContain('<th>改变行</th>');
    expect(html).not.toContain('内容摘要');
    expect(html).not.toContain('>查看<');
    expect(html).toContain(`href="/ui?rev=${secondRev}"`);
    expect(html).toContain(`href="#diff-${secondRev}"`);
    expect(html).toContain(`id="diff-${secondRev}"`);
    expect(html).toContain('+1</span> <span class="stat-del">-1');
    expect(html).toContain('diff-line-add');
    expect(html).toContain('diff-line-del');

    const rowFor = (markup: string, action: string): string | undefined =>
      markup.match(/<tr>[\s\S]*?<\/tr>/g)?.find((row) => row.includes(`>${action}<`));
    const deleteRow = rowFor(html, '删除');
    expect(deleteRow).toBeTruthy();
    expect(deleteRow).toContain('0 B');
    expect(deleteRow).not.toContain('>恢复<');
    expect(deleteRow).not.toContain(`?restore=${deleteRev}`);

    const restore = await post('https://example.com/ui?restore=last', { base: '3' });
    expect(restore.status).toBe(303);
    html = await (await SELF.fetch('https://example.com/ui?history', { headers })).text();
    const deleteRowAfter = rowFor(html, '删除');
    expect(deleteRowAfter).toBeTruthy();
    expect(deleteRowAfter).toContain('0 B');
    expect(deleteRowAfter).not.toContain(`?restore=${deleteRev}`);
    expect(html).toContain('two');
    expect(html).toContain('changed');
    expect(html).toContain('@@');
  });

  it('shows a purge button in trash and permanently deletes soft-deleted notes', async () => {
    const headers = await accessHeaders();
    const post = (url: string, data: Record<string, string>) =>
      SELF.fetch(url, { ...postForm(url, data, headers), redirect: 'manual' });
    await post('https://example.com/keep', { text: 'keep', base: '0' });
    await post('https://example.com/trashme', { text: 'trash', base: '0' });
    const deleted = await post('https://example.com/trashme', { text: '', base: '1' });
    expect(deleted.status).toBe(200);

    const normal = await (await SELF.fetch('https://example.com/', { headers })).text();
    expect(normal).not.toContain('清空已删除');
    const trash = await (await SELF.fetch('https://example.com/?trash=1', { headers })).text();
    expect(trash).toContain('清空已删除');
    expect(trash).toContain('action="/?purge=1"');
    expect(trash).toContain('trashme');

    const purge = await SELF.fetch('https://example.com/?purge=1', {
      ...postForm('https://example.com/?purge=1', {}, headers),
      redirect: 'manual',
    });
    expect(purge.status).toBe(303);
    expect(purge.headers.get('Location')).toBe('/?trash=1');
    const trashAfter = await (await SELF.fetch('https://example.com/?trash=1', { headers })).text();
    expect(trashAfter).toContain('keep');
    expect(trashAfter).not.toContain('trashme');
    const remaining = await testEnv.DB.prepare('SELECT COUNT(*) AS count FROM notes WHERE name = ?').bind('trashme').first<{ count: number }>();
    expect(remaining?.count).toBe(0);
    const revisions = await testEnv.DB.prepare('SELECT COUNT(*) AS count FROM revisions WHERE name = ?').bind('trashme').first<{ count: number }>();
    expect(revisions?.count).toBe(0);
  });
});

describe('import and misc', () => {
  it('imports notes without overwriting and redirects legacy/invalid names', async () => {
    const auth = await bearer();
    await SELF.fetch('https://example.com/api/existing', postForm('https://example.com/api/existing', { text: 'keep' }, auth));

    const imported = await SELF.fetch('https://example.com/api/_/import', {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        notes: [
          { name: 'legacy', content: 'from php' },
          { name: 'existing', content: 'overwrite?' },
          { name: 'dir', content: 'dir note' },
          { name: 'bad name', content: 'bad' },
        ],
      }),
    });
    expect(imported.status).toBe(200);
    expect(await imported.json()).toEqual({ imported: 2, existing: 1, invalid: 1, too_large: 0 });
    expect(await (await SELF.fetch('https://example.com/api/legacy', { headers: auth })).text()).toBe('from php');
    expect(await (await SELF.fetch('https://example.com/api/existing', { headers: auth })).text()).toBe('keep');
    expect(await (await SELF.fetch('https://example.com/api/dir', { headers: auth })).text()).toBe('dir note');

    const access = await accessHeaders();
    const root = await SELF.fetch('https://example.com/', { headers: access, redirect: 'manual' });
    expect(root.status).toBe(200);
    const rootHtml = await root.text();
    expect(rootHtml).toContain('<body class="page-dir">');
    expect(rootHtml).toContain('legacy');
    expect(rootHtml).toContain('dir');

    const dirPage = await SELF.fetch('https://example.com/dir', { headers: access });
    expect(dirPage.status).toBe(200);
    expect(await dirPage.text()).toContain('data-note="dir"');

    const legacy = await SELF.fetch('https://example.com/?note=hello&raw=1', { headers: access, redirect: 'manual' });
    expect(legacy.status).toBe(302);
    expect(legacy.headers.get('Location')).toBe('/hello?raw=1');

    const legacyDir = await SELF.fetch('https://example.com/?note=dir', { headers: access, redirect: 'manual' });
    expect(legacyDir.status).toBe(302);
    expect(legacyDir.headers.get('Location')).toBe('/dir');

    const invalid = await SELF.fetch('https://example.com/bad%20name', { headers: access, redirect: 'manual' });
    expect(invalid.status).toBe(302);
    expect(invalid.headers.get('Location')).toMatch(/^\/[a-z0-9]{5}$/);
  });
});
