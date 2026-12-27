/*! Minimalist Web Notepad | Cloudflare Worker edition */

// polyfill
AbortSignal.timeout ??= function timeout(ms) {
  const ctrl = new AbortController()
  setTimeout(() => ctrl.abort(), ms)
  return ctrl.signal
}

const textarea = document.getElementById('content');
const printable = document.getElementById('printable');
const noticeEl = document.getElementById('notice');
const body = document.body;

const saveUrl = body.dataset.saveUrl || window.location.pathname;
const noteName = body.dataset.note || '';
const shareMode = body.dataset.share === '1';
const readonly = body.dataset.writable !== '1';
const canRestore = body.dataset.restorable !== '0';
const draftKey = 'note-draft:' + noteName;
const mdToggle = document.getElementById('md-toggle');

let serverVersion = Number(body.dataset.version || 0);
let serverRev = body.dataset.rev || '';
let serverDeleted = body.dataset.deleted === '1';
let serverText = textarea.value;

let saving = false;
let pending = false;
let conflict = false;
let conflictMeta = null;
let saveError = false;
let authMessage = '';
let draft = null;
let saveTimer = null;
let retryTimer = null;
let retryDelay = 2000;
let syncing = false;
let lastPoll = 0;
var md = null;

const isDirty = () => textarea.value !== serverText;
const clearRetry = () => {
  if (retryTimer) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
};
const addNoticeButton = (label, handler) => {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.textContent = label;
  btn.addEventListener('click', handler);
  return btn;
};
const noticeSpan = (text) => {
  const span = document.createElement('span');
  span.textContent = text;
  return span;
};
const flash = () => {
  body.classList.remove('flash');
  void body.offsetWidth;
  body.classList.add('flash');
};

function renderNotice() {
  noticeEl.replaceChildren();
  let visible = true;
  if (conflict) {
    noticeEl.append(noticeSpan('远端已更新'));
    noticeEl.append(addNoticeButton('载入远端', () => { void loadRemote(); }));
    noticeEl.append(addNoticeButton('用本地覆盖', () => { overwriteRemote(); }));
  } else if (draft !== null) {
    noticeEl.append(noticeSpan('发现未保存草稿'));
    noticeEl.append(addNoticeButton('恢复草稿', () => { restoreDraft(); }));
    noticeEl.append(addNoticeButton('忽略', () => { discardDraft(); }));
  } else if (serverDeleted) {
    noticeEl.append(noticeSpan('此便签已删除'));
    if (!readonly && !shareMode && canRestore) noticeEl.append(addNoticeButton('恢复', () => { void restoreRevision('last'); }));
  } else if (authMessage) {
    noticeEl.append(noticeSpan(authMessage));
  } else if (saveError) {
    noticeEl.append(noticeSpan('保存失败'));
  } else {
    visible = false;
  }
  noticeEl.classList.toggle('hide', !visible);
}

function restoreDraft() {
  if (draft === null) return;
  textarea.value = draft;
  draft = null;
  try { localStorage.removeItem(draftKey); } catch (e) { /* ignore */ }
  renderNotice();
  scheduleSave(0);
}

function discardDraft() {
  draft = null;
  try { localStorage.removeItem(draftKey); } catch (e) { /* ignore */ }
  renderNotice();
}

function scheduleSave(delay = 2000) {
  if (readonly || conflict) return;
  clearTimeout(saveTimer);
  clearRetry();
  saveTimer = setTimeout(() => {
    saveTimer = null;
    void runSave();
  }, delay);
}

function scheduleRetry() {
  if (retryTimer || readonly || conflict) return;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    if (readonly || conflict || !isDirty()) return;
    retryDelay = Math.min(retryDelay * 2, 30000);
    void runSave();
  }, retryDelay);
}

async function runSave(force = false) {
  if (readonly || conflict) return;
  if (saving) {
    pending = true;
    return;
  }
  if (!isDirty() && !force) return;

  saving = true;
  pending = false;
  const snapshot = textarea.value;
  const base = serverVersion;
  try {
    const resp = await fetch(saveUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        'Accept': 'application/json'
      },
      body: new URLSearchParams({ 'text': snapshot, 'base': String(base) }),
      signal: AbortSignal.timeout(10000)
    });
    if (resp.status === 409) {
      let meta;
      try { meta = await resp.json(); } catch (e) { meta = { version: base + 1, rev: serverRev, deleted: false }; }
      saving = false;
      enterConflict(meta);
      return;
    }
    if (!resp.ok) throw new Error(`${resp.status} ${resp.statusText}`);

    const version = Number(resp.headers.get('X-Note-Version'));
    if (Number.isFinite(version)) serverVersion = version;
    const rev = resp.headers.get('X-Note-Rev');
    if (rev) serverRev = rev;
    serverDeleted = resp.headers.get('X-Note-Deleted') === '1';
    serverText = snapshot;
    saveError = false;
    authMessage = '';
    retryDelay = 2000;
    clearRetry();
    try { localStorage.removeItem(draftKey); } catch (e) { /* ignore */ }
    flash();
    saving = false;
    renderNotice();
    if (pending || isDirty()) {
      pending = false;
      scheduleSave(0);
    }
  } catch (error) {
    saving = false;
    saveError = true;
    console.error('save failed:', error);
    renderNotice();
    scheduleRetry();
  }
}

async function fetchMeta() {
  const resp = await fetch(`${saveUrl}?meta&_=${Date.now()}`, {
    method: 'GET',
    headers: { 'Accept': 'application/json' },
    signal: AbortSignal.timeout(6000),
    cache: 'no-store'
  });
  if (resp.status === 401 || resp.status === 403 || resp.status === 404) {
    const err = new Error(`meta ${resp.status}`);
    err.httpStatus = resp.status;
    throw err;
  }
  if (!resp.ok) throw new Error(`${resp.status} ${resp.statusText}`);
  return await resp.json();
}

async function adoptFromServer(meta) {
  serverVersion = Number(meta.version ?? serverVersion);
  serverRev = meta.rev ?? serverRev;
  serverDeleted = !!meta.deleted;
  if (serverDeleted) {
    textarea.value = '';
    serverText = '';
  } else {
    const resp = await fetch(`${saveUrl}?raw&_=${Date.now()}`, {
      method: 'GET',
      signal: AbortSignal.timeout(6000),
      cache: 'no-store'
    });
    if (resp.status === 401 || resp.status === 403 || resp.status === 404) {
      authMessage = shareMode ? '分享链接已失效' : '会话已失效，请刷新页面重新登录';
      renderNotice();
      return;
    }
    if (!resp.ok) throw new Error(`${resp.status} ${resp.statusText}`);
    const text = await resp.text();
    const scroll = textarea.scrollTop;
    textarea.value = text;
    serverText = text;
    textarea.scrollTop = scroll;
  }
  conflict = false;
  conflictMeta = null;
  saveError = false;
  authMessage = '';
  retryDelay = 2000;
  clearRetry();
  renderNotice();
}

function enterConflict(meta) {
  conflict = true;
  conflictMeta = {
    version: Number(meta.version ?? (serverVersion + 1)),
    rev: meta.rev ?? serverRev,
    deleted: !!meta.deleted
  };
  clearTimeout(saveTimer);
  saveTimer = null;
  clearRetry();
  renderNotice();
}

async function loadRemote() {
  try {
    const meta = await fetchMeta();
    await adoptFromServer(meta);
  } catch (error) {
    console.error('load remote failed:', error);
    authMessage = '读取远端失败';
    renderNotice();
  }
}

function overwriteRemote() {
  if (!conflict) return;
  try { localStorage.setItem(draftKey, textarea.value); } catch (e) { /* ignore */ }
  if (conflictMeta) {
    serverVersion = conflictMeta.version;
    serverRev = conflictMeta.rev;
    serverDeleted = conflictMeta.deleted;
  }
  conflict = false;
  conflictMeta = null;
  authMessage = '';
  saveError = false;
  renderNotice();
  void runSave(true);
}

async function restoreRevision(param) {
  try {
    const resp = await fetch(`${saveUrl}?restore=${encodeURIComponent(param)}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        'Accept': 'application/json'
      },
      body: new URLSearchParams({ 'base': String(serverVersion) }),
      signal: AbortSignal.timeout(10000)
    });
    if (!resp.ok) throw new Error(`${resp.status} ${resp.statusText}`);
    window.location.reload();
  } catch (error) {
    console.error('restore failed:', error);
    saveError = true;
    renderNotice();
    setTimeout(() => {
      saveError = false;
      renderNotice();
    }, 3000);
  }
}

async function pollMeta() {
  if (syncing || conflict || document.hidden) return;
  if (window.location.hash.includes('offline', 1)) return;
  const now = Date.now();
  if (now - lastPoll < 5000) return;
  lastPoll = now;
  syncing = true;
  try {
    const meta = await fetchMeta();
    const version = Number(meta.version ?? 0);
    if (version > serverVersion) {
      if (!isDirty() && !saving) {
        await adoptFromServer(meta);
      } else {
        enterConflict(meta);
      }
    } else if (version === serverVersion && !!meta.deleted !== serverDeleted) {
      if (!isDirty() && !saving) await adoptFromServer(meta);
    } else if (authMessage) {
      authMessage = '';
      renderNotice();
    }
  } catch (error) {
    if (error && error.httpStatus === 401) {
      authMessage = '会话已失效，请刷新页面重新登录';
      renderNotice();
    } else if (error && error.httpStatus === 404 && shareMode) {
      authMessage = '分享链接已失效';
      renderNotice();
    } else if (error && error.httpStatus === 404) {
      authMessage = '便签不存在或已失效';
      renderNotice();
    } else {
      console.error('meta poll failed:', error);
    }
  } finally {
    syncing = false;
  }
}

function flushSave() {
  if (readonly || conflict || saving || !isDirty()) return;
  const params = new URLSearchParams({ 'text': textarea.value, 'base': String(serverVersion) });
  if (params.toString().length > 60000) return;
  try {
    fetch(saveUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' },
      body: params,
      keepalive: true
    });
  } catch (e) { /* ignore */ }
}

function syncMdToggle() {
  if (!mdToggle) return;
  const previewing = textarea.classList.contains('hide');
  mdToggle.textContent = previewing ? '编辑' : 'Markdown';
  mdToggle.setAttribute('aria-pressed', previewing ? 'true' : 'false');
}

function toggleView() {
  if (!window.markdownit) return;
  if (!md) {
    md = window.markdownit();
    md.use(window.markdownitContainer, 'default', {
      validate: function (params) {
        return params.trim().match(/^notion-.*$/);
      },
      render: function (tokens, idx) {
        const token = tokens[idx];
        return token.nesting === 1
          ? '<div class="' + token.info.trim() + '">'
          : '</div>';
      }
    }).use(window.markdownitContainer, 'spoiler', {
      validate: function (params) {
        return params.trim().match(/^spoiler(\sopen)?>\s+(.*)$/);
      },
      render: function (tokens, idx) {
        var m = tokens[idx].info.trim().match(/^spoiler(\sopen)?>\s+(.*)$/);
        if (tokens[idx].nesting === 1) {
          return `<details${m[1] ?? ''}><summary>${md.utils.escapeHtml(m[2])}</summary>\n`;
        } else {
          return '</details>\n';
        }
      }
    }).use(window.markdownItAttrs, { allowedAttributes: ['id', 'class', 'align', /^regex.*$/] });
  }
  const maxScroll = Math.max(1, textarea.scrollHeight - textarea.clientHeight);
  const pos = textarea.scrollTop / maxScroll;
  if (textarea.classList.toggle('hide')) printable.innerHTML = md.render(textarea.value);
  if (!printable.classList.toggle('hide')) {
    document.documentElement.scrollTop = (document.documentElement.scrollHeight - window.innerHeight) * pos;
  }
  syncMdToggle();
}

try {
  const storedDraft = localStorage.getItem(draftKey);
  if (storedDraft !== null && !readonly) {
    if (storedDraft === textarea.value) localStorage.removeItem(draftKey);
    else draft = storedDraft;
  }
} catch (e) { /* localStorage unavailable */ }

if (!readonly) {
  textarea.addEventListener('input', () => {
    if (conflict) return;
    scheduleSave(2000);
  });
}

if (mdToggle) {
  mdToggle.addEventListener('click', function (e) {
    e.preventDefault();
    toggleView();
  });
}

if (window.location.hash.includes('md', 1)) toggleView();
syncMdToggle();
if (!window.location.hash.includes('offline', 1)) {
  setInterval(() => { void pollMeta(); }, 20000);
  window.addEventListener('pagehide', flushSave);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) void pollMeta(); });
  window.addEventListener('focus', () => { void pollMeta(); });
}

renderNotice();
if (!readonly) textarea.focus();

console.info(`链接参数说明：
[GET]  /<note> 便签 · / 目录 · ?history 历史 · ?shares 分享 · ?raw 原文（/<note> 与 /s/<token> 均可用）
       #md 或工具栏「Markdown」：Markdown 预览 · #offline：离线模式
[POST] text=更新 · append=追加 · restore=<hash|last> 恢复 · base=<version> 乐观锁
[API]  Authorization: Bearer <token> · GET/POST /api/<note>
`);
