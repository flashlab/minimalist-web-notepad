import type { ApiTokenRow, NoteRow, RevisionRow, ShareRow } from './types';
import type { DiffHunk, DiffLine } from './diff';

export interface ShareListItem extends Omit<ShareRow, 'token_hash'> {}

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function escapeAttr(value: string): string {
  return escapeHtml(value);
}

export function humanSize(bytes: number, dec = 2): string {
  const units = ['B', 'kB', 'MB', 'GB', 'TB', 'PB', 'EB', 'ZB', 'YB'];
  let factor = 0;
  if (bytes > 0) factor = Math.min(Math.floor((String(bytes).length - 1) / 3), units.length - 1);
  if (factor === 0) dec = 0;
  return `${(bytes / 1024 ** factor).toFixed(dec)} ${units[factor]}`;
}

export function formatDate(sec: number | null): string {
  if (!sec) return '-';
  try {
    const formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: 'Asia/Shanghai',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    const parts = formatter.formatToParts(new Date(sec * 1000));
    const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
    return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')}:${get('second')}`;
  } catch {
    return new Date(sec * 1000).toISOString();
  }
}

export function actionLabel(action: string): string {
  switch (action) {
    case 'create':
      return '新建';
    case 'update':
      return '编辑';
    case 'append':
      return '追加';
    case 'delete':
      return '删除';
    case 'restore':
      return '恢复';
    case 'import':
      return '导入';
    default:
      return action;
  }
}

export function permissionLabel(permission: string): string {
  switch (permission) {
    case 'read':
      return '只读';
    case 'append':
      return '仅追加（旧）';
    case 'readwrite':
      return '读写';
    default:
      return permission;
  }
}

function headAssets(title: string, withMarkdown = false): string {
  return `<!DOCTYPE html>
<html>
<head>
    <meta charset="utf-8">
    <meta content="IE=edge" http-equiv="X-UA-Compatible">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <meta name="robots" content="noindex, nofollow">
    <title>${escapeHtml(title)}</title>
    <link rel="icon" href="/assets/favicon.ico" sizes="any">
    <link rel="icon" href="/assets/favicon.svg" type="image/svg+xml">
    <link rel="stylesheet" href="/assets/styles.css">
    <link rel="stylesheet" href="https://registry.npmmirror.com/lxgw-wenkai-screen-web/1.321.0/files/lxgwwenkaigbscreen/result.css">
</head>`;
}

export interface NotePageOptions {
  name: string;
  content: string;
  version: number;
  rev: string;
  deleted: boolean;
  canManage: boolean;
  shareMode: boolean;
  canWrite: boolean;
  canRestore: boolean;
  basePath: string;
}

export function notePage(opts: NotePageOptions): string {
  const toolbarLinks: string[] = [
    '<a href="#" id="md-toggle" role="button" aria-pressed="false" title="切换 Markdown 预览">Markdown</a>',
    `<a href="${escapeAttr(opts.basePath)}?raw">原文</a>`,
  ];
  if (opts.canManage) {
    toolbarLinks.push(`<a href="${escapeAttr(opts.basePath)}?history">历史</a>`);
    toolbarLinks.push(`<a href="${escapeAttr(opts.basePath)}?shares">分享</a>`);
  }

  let notice = '<div id="notice" class="notice hide" role="status" aria-live="polite"></div>';
  if (opts.deleted) {
    if (opts.canManage && opts.canRestore) {
      notice = `<div id="notice" class="notice" role="status" aria-live="polite"><span>此便签已删除</span><form method="post" action="${escapeAttr(
        opts.basePath,
      )}?restore=last" class="inline-form"><input type="hidden" name="base" value="${opts.version}"><button type="submit">恢复</button></form></div>`;
    } else {
      notice = '<div id="notice" class="notice" role="status"><span>此便签已删除</span></div>';
    }
  }

  return `${headAssets(opts.name)}
<body data-save-url="${escapeAttr(opts.basePath)}" data-note="${escapeAttr(opts.name)}" data-version="${opts.version}" data-rev="${opts.rev}" data-deleted="${opts.deleted ? '1' : '0'}" data-share="${opts.shareMode ? '1' : '0'}" data-writable="${opts.canWrite ? '1' : '0'}" data-restorable="${opts.canRestore ? '1' : '0'}">
    ${notice}
    <div class="container editor-container">
        <div class="toolbar">${toolbarLinks.join('')}</div>
        <textarea id="content"${opts.canWrite ? '' : ' readonly'}>${escapeHtml(opts.content)}</textarea>
        <div id="printable" class="hide"></div>
    </div>
    <script src="/assets/markdown-it.min.js"></script>
    <script src="/assets/markdown-it-container.min.js"></script>
    <script src="/assets/markdown-it-attrs.browser.min.js"></script>
    <script src="/assets/script.js?v=5"></script>
</body>
</html>`;
}

export interface DirPageOptions {
  notes: NoteRow[];
  includeTrash: boolean;
}

export function dirPage(opts: DirPageOptions): string {
  const rows = opts.notes
    .map((note) => {
      const deleted = note.deleted_at != null;
      const suffix = deleted ? ' <span class="muted">（已删除）</span>' : '';
      return `<tr${deleted ? ' class="deleted-row"' : ''}><td><a href="/${encodeURIComponent(note.name)}">${escapeHtml(
        note.name,
      )}</a>${suffix}</td><td>${humanSize(note.bytes)}</td><td>${formatDate(note.updated_at)}</td></tr>`;
    })
    .join('\n');
  const purge = opts.includeTrash
    ? `<form method="post" action="/?purge=1" class="inline-form" onsubmit="return confirm('确认清空已删除的便签？此操作不可恢复。')"><button type="submit">清空已删除</button></form>`
    : '';
  return `${headAssets('目录')}
<body class="page-dir">
    <div class="container page-box">
        <div class="toolbar"><a href="/?trash=${opts.includeTrash ? '0' : '1'}">${opts.includeTrash ? '仅正常便签' : '回收站'}</a>${purge}</div>
        <table class="dir-table">
            <thead>
                <tr><th>Name</th><th>Size</th><th>Modify Time</th></tr>
            </thead>
            <tbody>${rows}</tbody>
        </table>
    </div>
</body>
</html>`;
}

export interface HistoryItem {
  revision: RevisionRow;
  additions: number;
  deletions: number;
  hunks: DiffHunk[];
  decryptError?: boolean;
}

export interface HistoryPageOptions {
  name: string;
  basePath: string;
  currentVersion: number;
  items: HistoryItem[];
}

function renderDiffLine(line: DiffLine): string {
  const kind =
    line.type === 'add' ? 'diff-line-add' : line.type === 'del' ? 'diff-line-del' : 'diff-line-context';
  const sign = line.type === 'add' ? '+' : line.type === 'del' ? '-' : ' ';
  const oldNo = line.type === 'add' ? '' : String(line.oldLine);
  const newNo = line.type === 'del' ? '' : String(line.newLine);
  return `<div class="diff-line ${kind}"><span class="diff-no">${oldNo}</span><span class="diff-no">${newNo}</span><span class="diff-sign">${sign}</span><span class="diff-text">${escapeHtml(line.text)}</span></div>`;
}

function renderDiffPanel(item: HistoryItem): string {
  const revision = item.revision;
  const panelId = `diff-${revision.rev_hash}`;
  let body: string;
  if (item.decryptError) {
    body = '<p class="muted diff-empty">（无法解密）</p>';
  } else if (item.hunks.length === 0) {
    body = '<p class="muted diff-empty">无变化</p>';
  } else {
    const hunks = item.hunks
      .map(
        (hunk) =>
          `<div class="diff-hunk"><div class="diff-hunk-header">${escapeHtml(hunk.header)}</div>${hunk.lines
            .map(renderDiffLine)
            .join('')}</div>`,
      )
      .join('');
    body = `<div class="diff-body">${hunks}</div>`;
  }
  return `<div class="diff-panel" id="${panelId}" hidden>
  <div class="diff-title">${formatDate(revision.updated_at)} · ${actionLabel(revision.action)} · <span class="stat-add">+${item.additions}</span> <span class="stat-del">-${item.deletions}</span></div>
  ${body}
</div>`;
}

export function historyPage(opts: HistoryPageOptions): string {
  const rows = opts.items
    .map((item) => {
      const revision = item.revision;
      const current = revision.note_version === opts.currentVersion;
      const revHash = revision.rev_hash;
      const bytes = revision.action === 'delete' ? 0 : revision.bytes;
      const changes = item.decryptError
        ? '<span class="muted">—</span>'
        : `<a href="#diff-${revHash}" class="diff-stat" data-diff-target="diff-${revHash}" aria-controls="diff-${revHash}" aria-expanded="false"><span class="stat-add">+${item.additions}</span> <span class="stat-del">-${item.deletions}</span></a>`;
      let action = '';
      if (current) {
        action = '<span class="muted">当前版本</span>';
      } else if (revision.action !== 'delete') {
        action = `<form method="post" action="${escapeAttr(opts.basePath)}?restore=${revHash}" class="inline-form"><input type="hidden" name="base" value="${opts.currentVersion}"><button type="submit">恢复</button></form>`;
      }
      return `<tr><td><a href="${escapeAttr(opts.basePath)}?rev=${revHash}">${formatDate(
        revision.updated_at,
      )}</a></td><td>${actionLabel(revision.action)}</td><td>${humanSize(bytes)}</td><td>${changes}</td><td class="actions-cell">${action}</td></tr>`;
    })
    .join('\n');
  const empty = opts.items.length === 0 ? '<p class="muted">暂无历史版本。</p>' : '';
  const panels = opts.items.map(renderDiffPanel).join('\n');
  return `${headAssets(opts.name)}
<body class="page-history">
    <div class="container page-box">
        <div class="toolbar"><a href="${escapeAttr(opts.basePath)}">返回便签</a></div>
        <h1 class="page-title">${escapeHtml(opts.name)} · 历史版本</h1>
        ${empty}
        <table class="history-table">
            <thead><tr><th>时间</th><th>动作</th><th>大小</th><th>改变行</th><th>操作</th></tr></thead>
            <tbody>${rows}</tbody>
        </table>
        <div id="diff-view" class="diff-view" hidden>${panels}</div>
        <p class="muted small">每篇便签最多保留 10 个版本（含当前版本），不自动过期；点击「改变行」查看与上一版本的差异。</p>
    </div>
    <script>
      (function () {
        var links = document.querySelectorAll('[data-diff-target]');
        var panels = document.querySelectorAll('.diff-panel');
        var view = document.getElementById('diff-view');
        links.forEach(function (link) {
          link.addEventListener('click', function (event) {
            event.preventDefault();
            var target = document.getElementById(link.getAttribute('data-diff-target'));
            if (!target) return;
            var opening = target.hidden;
            panels.forEach(function (panel) { panel.hidden = true; });
            links.forEach(function (item) { item.setAttribute('aria-expanded', 'false'); });
            if (opening) {
              target.hidden = false;
              if (view) view.hidden = false;
              link.setAttribute('aria-expanded', 'true');
            } else if (view) {
              view.hidden = true;
            }
          });
        });
      })();
    </script>
</body>
</html>`;
}

export interface RevisionPageOptions {
  name: string;
  basePath: string;
  revision: RevisionRow;
  content: string;
}

export function revisionPage(opts: RevisionPageOptions): string {
  const bytes = opts.revision.action === 'delete' ? 0 : opts.revision.bytes;
  return `${headAssets(`${opts.name} @ ${formatDate(opts.revision.updated_at)}`)}
<body class="page-revision">
    <div class="container editor-container">
        <div class="toolbar">
            <a href="${escapeAttr(opts.basePath)}">返回便签</a>
            <a href="${escapeAttr(opts.basePath)}?history">历史版本</a>
            <a href="${escapeAttr(opts.basePath)}?rev=${opts.revision.rev_hash}&amp;raw">原文</a>
        </div>
        <div class="revision-meta">${formatDate(opts.revision.updated_at)} · ${actionLabel(
          opts.revision.action,
        )} · ${humanSize(bytes)} · v${opts.revision.note_version} · ${opts.revision.rev_hash}</div>
        <textarea id="content" readonly>${escapeHtml(opts.content)}</textarea>
    </div>
</body>
</html>`;
}

export interface SharesPageOptions {
  name: string;
  basePath: string;
  shares: ShareListItem[];
  newShareUrl?: string;
}

export function sharesPage(opts: SharesPageOptions): string {
  const now = Math.floor(Date.now() / 1000);
  const validity = (createdAt: number, expiresAt: number | null): string => {
    if (expiresAt == null) return '永不过期';
    const days = Math.round((expiresAt - createdAt) / 86400);
    return days >= 1 ? `${days} 天` : formatDate(expiresAt);
  };
  const rows = opts.shares
    .map((share) => {
      let status = '有效';
      let canRevoke = true;
      if (share.revoked_at != null) {
        status = '已撤销';
        canRevoke = false;
      } else if (share.expires_at != null && share.expires_at <= now) {
        status = '已过期';
        canRevoke = false;
      }
      const revoke = canRevoke
        ? `<form method="post" action="${escapeAttr(opts.basePath)}?shares&amp;revoke=${share.id}" class="inline-form"><button type="submit">撤销</button></form>`
        : '';
      const lastUsed =
        share.last_used_at == null
          ? '<span class="muted">-</span>'
          : `<span title="${escapeAttr(formatDate(share.last_used_at))}">${escapeHtml(share.last_used_ip || '-')}</span>`;
      const expiry = share.expires_at == null
        ? '永不过期'
        : `<span title="${escapeAttr(formatDate(share.expires_at))}">${escapeHtml(validity(share.created_at, share.expires_at))}</span>`;
      return `<tr><td><span title="分享 token 后 7 位">${escapeHtml(share.token_tail || '-')}</span></td><td>${permissionLabel(
        share.permission,
      )}</td><td>${formatDate(share.created_at)}</td><td>${expiry}</td><td>${status}</td><td>${lastUsed}</td><td>${share.use_count}</td><td class="actions-cell">${revoke}</td></tr>`;
    })
    .join('\n');

  const newBox = opts.newShareUrl
    ? `<div class="new-secret"><p>新分享链接（只显示一次，可随时撤销）：</p><input class="secret-input" readonly value="${escapeAttr(
        opts.newShareUrl,
      )}"></div>`
    : '';

  return `${headAssets(`${opts.name} · 分享`)}
<body class="page-shares">
    <div class="container page-box">
        <div class="toolbar"><a href="${escapeAttr(opts.basePath)}">返回便签</a></div>
        <h1 class="page-title">${escapeHtml(opts.name)} · 分享链接</h1>
        ${newBox}
        <form method="post" action="${escapeAttr(opts.basePath)}?shares" class="panel-form">
            <label>权限
                <select name="permission">
                    <option value="read" selected>只读</option>
                    <option value="readwrite">读写</option>
                </select>
            </label>
            <label>有效期
                <select name="expires">
                    <option value="1">1 天</option>
                    <option value="7" selected>7 天</option>
                    <option value="30">30 天</option>
                    <option value="never">永不过期</option>
                </select>
            </label>
            <button type="submit">创建分享链接</button>
        </form>
        <table class="share-table">
            <thead><tr><th>ID</th><th>权限</th><th>创建时间</th><th>有效期</th><th>状态</th><th>最近使用</th><th>次数</th><th>操作</th></tr></thead>
            <tbody>${rows}</tbody>
        </table>
        <p class="muted small">链接只存哈希，创建时仅显示一次；无需登录即可访问，请妥善保管。</p>
    </div>
</body>
</html>`;
}

export interface TokensPageOptions {
  tokens: Array<Omit<ApiTokenRow, 'token_hash'>>;
  newToken?: string;
}

export function tokensPage(opts: TokensPageOptions): string {
  const rows = opts.tokens
    .map((token) => {
      const revoked = token.revoked_at != null;
      const revoke = revoked
        ? '<span class="muted">已撤销</span>'
        : `<form method="post" action="/_/tokens?revoke=${token.id}" class="inline-form"><button type="submit">撤销</button></form>`;
      return `<tr><td>${escapeHtml(token.label)}</td><td>${formatDate(token.created_at)}</td><td>${formatDate(
        token.last_used_at,
      )}</td><td>${revoked ? '已撤销' : '有效'}</td><td class="actions-cell">${revoke}</td></tr>`;
    })
    .join('\n');

  const newBox = opts.newToken
    ? `<div class="new-secret"><p>新 API Token（只显示一次）：</p><input class="secret-input" readonly value="${escapeAttr(
        opts.newToken,
      )}"></div>`
    : '';

  return `${headAssets('API Tokens')}
<body class="page-tokens">
    <div class="container page-box">
        <div class="toolbar"><a href="/">返回</a><a href="/cdn-cgi/access/logout">退出登录</a></div>
        <h1 class="page-title">API Tokens</h1>
        <p class="muted small">用于 CLI：<code>Authorization: Bearer &lt;token&gt;</code>，请求 <code>/api/&lt;note&gt;</code>。令牌可随时撤销。</p>
        ${newBox}
        <form method="post" action="/_/tokens" class="panel-form">
            <label>名称 <input type="text" name="label" maxlength="80" placeholder="cli" required></label>
            <button type="submit">创建 Token</button>
        </form>
        <table class="token-table">
            <thead><tr><th>名称</th><th>创建时间</th><th>最近使用</th><th>状态</th><th>操作</th></tr></thead>
            <tbody>${rows}</tbody>
        </table>
    </div>
</body>
</html>`;
}
