# Minimalist Web Notepad — Cloudflare Worker 版

[English](README.md) | [简体中文](README.zh-CN.md)

对经典极简便签工具的 Cloudflare Worker 重写：单个 Worker、D1 和 Workers 静态资源，保留原有 URL/CLI 用法，并加入加密存储、版本历史、误删恢复与并发保护。

浏览器访问由 **Cloudflare Access** 保护；脚本使用 **Bearer API Token**；只读或可编辑分享使用可随时撤销的随机链接。

## 功能

| 功能 | 说明 |
| --- | --- |
| 单 Worker、单 D1、一个运行时依赖（历史 diff 使用 `diff`） | `/assets/` 静态资源由 Workers Static Assets 提供 |
| 浏览器鉴权 | Cloudflare Access；Worker 仍验证 JWT 签名、issuer、audience、过期时间和允许邮箱（失败关闭） |
| CLI/API 鉴权 | 在 `/_/tokens` 管理的 `nk_` Bearer Token，D1 只存 SHA-256 哈希 |
| 分享链接 | 256 位随机令牌；权限为 `read`/`readwrite`（兼容旧 `append`），可设过期时间，可立即撤销 |
| 静态加密 | 正文和每个快照使用 AES-256-GCM 加密；密钥为 Worker secrets 中的版本化密钥表 |
| 版本历史 | 每篇保留最近 10 个快照（含当前版本），不自动过期；软删除与恢复不丢正文 |
| 乐观并发 | `base=<version>` 过期时返回 `409`，拒绝覆盖新内容 |
| 自动保存重构 | 串行保存、指数退避重试、轻量 meta 轮询、冲突提示条、关闭页面冲刷、分享只读处理、草稿恢复 |
| 参数兼容 | `?raw`（便签与分享路由）、`?note=`、`/?trash=1`、`append`、空内容删除、curl/wget 自动 raw、`#md`、`#offline` 及原有便签名规则；`temp*` 开头便签不保留历史 |

## 架构

```
浏览器 ──▶ Cloudflare Access（Allow：站长邮箱）
             └─▶ Worker：验证 Cf-Access-Jwt-Assertion（RS256/JWKS）
CLI/API ───▶ /api/*（Access 旁路）─▶ Worker：验证 Authorization: Bearer ***
分享访客 ──▶ /s/<token>（Access 旁路）─▶ Worker：验证分享令牌哈希
静态资源 ──▶ /assets/*（Access 旁路）─▶ Workers Static Assets
Worker ────▶ D1：notes / revisions / shares / api_tokens
```

只有正文是密文；便签名、大小、时间、令牌哈希等元数据保持明文。不需要 R2、Cron Trigger 或导出备份；D1 Time Travel 只是可选的平台安全网。

## 部署

前置条件：Cloudflare 账号及自定义域名、已启用 Workers + D1、Cloudflare Zero Trust（Access）、Bun（推荐）或 npm 及 Node.js 20+。

默认流程：**fork → 把 fork 连接到 Workers Builds → 构建变量填写 `D1_DATABASE_ID`**。数据库 ID 不入库：`scripts/generate-deploy-config.mjs` 读取它并生成临时、被 gitignore 的 `wrangler.deploy.jsonc`。`npm run deploy` 生成配置、**自动执行 D1 迁移**，再部署 Worker 与静态资源，无需手动初始化表结构。

### 1. 创建 D1 并连接 Worker

1. 在 GitHub fork 本仓库，保留 `main` 分支。
2. 在 **Storage & Databases → D1 SQL Database** 创建数据库（名称任意），复制 **Database ID**（UUID）。
3. 在 **Workers & Pages → Create application → Import a repository** 选择你的 fork，并配置：

| 设置 | 值 |
| --- | --- |
| Project name | `minimalist-web-notepad`（或通过 `WORKER_NAME` 修改） |
| Build command | 留空 |
| Deploy command | `npm run deploy`（不要用默认的 `npx wrangler deploy`） |

构建变量（production；若启用预览构建也需在 preview 填写）：

| 变量 | 必填 | 说明 |
| --- | --- | --- |
| `D1_DATABASE_ID` | 是 | D1 数据库 UUID |
| `D1_DATABASE_NAME` | 否 | 生成配置中的可选显示名；识别数据库靠的是 ID |
| `WORKER_NAME` | 否 | 覆盖 `wrangler.jsonc` 中的 Worker `name` |

4. 点击 Save and Deploy。首次构建会通过 `wrangler d1 migrations apply` 执行 `migrations/` 下的所有迁移文件，自动建表并升级结构。

修改已有 Worker 时，在 **Settings → Build** 填同样的值。若 Workers Builds 的 token 没有 D1 权限，可先用本机 Wrangler 登录执行一次 `D1_DATABASE_ID=<uuid> bun run db:migrate:remote`（或在 D1 Console 执行 `migrations/` 下的 SQL），再把 Deploy command 改为 `npm run deploy:worker`。

本机 CLI 部署：导出 `D1_DATABASE_ID=<uuid>`，执行 `bun install`，用 `bunx wrangler secret put <NAME>` 设置密钥，再运行 `bun run deploy`。

### 2. 添加运行时变量与密钥

在 Worker 的 **Settings → Variables and Secrets** 配置。`keep_vars: true` 会在部署时保留这些变量。生成 key：

```bash
openssl rand -base64 32 | tr '+/' '-_' | tr -d '=\n'
```

| 变量 | 必填 | 值 |
| --- | --- | --- |
| `NOTE_DATA_KEYS` | 是（Secret） | JSON 密钥表，例 `{"k1":"<43 个字符的 key>"}` |
| `NOTE_ACTIVE_KEY` | 是 | 当前 key id，例 `k1` |
| `ACCESS_TEAM_DOMAIN` | 是 | `https://<team>.cloudflareaccess.com` |
| `ACCESS_AUD` | 是 | Access 应用的 Application Audience (AUD) Tag |
| `ACCESS_ALLOWED_EMAIL` | 是 | 允许的邮箱，逗号分隔 |
| `ACCESS_JWKS_JSON` | 否 | 固定 Access 公钥 JWKS（`{"keys":[...]}`），不设置则从 certs 端点拉取 |
| `ENABLE_IMPORT` | 否 | 仅迁移期设为 `1` |

> **请把 `NOTE_DATA_KEYS` 离线备份。** 丢失后正文无法解密。轮换时加入 `k2`、设置 `NOTE_ACTIVE_KEY=k2`，并在所有便签重新保存前保留旧 key；解密按密文前缀选择 key。

保存后若 Dashboard 没有自动触发部署，请手动启动一次部署。

### 3. 自定义域名与 Cloudflare Access

1. 在 **Settings → Domains & Routes** 绑定自定义域名。`workers_dev` 与 `preview_urls` 保持关闭（`wrangler.jsonc` 已设为 `false`）。
2. 在 **Zero Trust → Access → Applications** 为该域名创建 Self-hosted **Allow** 应用，只允许站长邮箱，IdP 选 One-time PIN 或 GitHub。把 AUD Tag 填入 `ACCESS_AUD`，团队域名填入 `ACCESS_TEAM_DOMAIN`。
3. 在同一域名下添加更具体的 **Bypass** 路径应用：

| 路径 | 用途 |
| --- | --- |
| `/api/*` | Bearer 认证 API |
| `/s/*` | 分享令牌 |
| `/assets/*` | 分享页所需 CSS/JS/字体/favicon |

父级 Allow 应用仍保护 `/`、`/{note}`、`/_/tokens`、`/_/import`。Worker 在浏览器路由上还会验证 Access JWT，旁路配错也会失败关闭。

### 4. 验证

```bash
# 预期 302 跳转到 Access 登录域名
curl -sI https://notes.example.com/some-note | grep -iE '^(HTTP|location)'

# 无 Bearer 时预期 401 JSON，不跳 Access
curl -s -o /dev/null -w '%{http_code}\n' https://notes.example.com/api/some-note

# 预期 Worker 返回 404 或 403，不跳 Access
curl -s -o /dev/null -w '%{http_code}\n' https://notes.example.com/s/test

# 预期 200 且 Content-Type 为 text/css
curl -sI https://notes.example.com/assets/styles.css | head -1
```

浏览器打开 `https://notes.example.com/` 完成 Access 登录后会进入便签目录页。打开 `/_/tokens` 创建 API Token（只显示一次）。

## 用法

### 浏览器

| 路由 | 行为 |
| --- | --- |
| `/` | 便签目录；`?trash=1` 包含已删除便签并显示「清空已删除」按钮 |
| `/{note}` | 便签编辑器；首次保存时创建。`dir` 现在是普通便签名 |
| `?raw` | 返回纯文本，`/<note>` 与 `/s/<token>` 均可用（无需指定版本）；curl/wget 自动 raw |
| 工具栏 Markdown | 切换 Markdown 预览与编辑；`#md` 可在载入时直接进入预览（已取消 `Esc` 切换） |
| `?history` | 最近 10 个快照；点击时间打开版本，点击「改变行」（相对上一版本的增减行数）在表格下方显示 diff；删除行大小为 0 B 且不显示恢复按钮；`temp*` 便签历史始终为空 |
| `?rev=<hash>` | 按 7 位版本 hash 预览只读快照；加 `&raw` 返回纯文本 |
| `?shares` | 创建、查看、撤销分享链接 |
| `#offline` | 停止元数据轮询与页面隐藏冲刷（输入自动保存仍生效） |
| `?note=<name>` | 旧查询参数，兼容重定向到 `/<name>` |
| `/_/tokens` | API Token 管理（Access 保护） |
| `/_/import` | 导入入口，仅在 `ENABLE_IMPORT=1` 时可用 |

停止输入 2 秒后自动保存，失败按指数退避重试。若另一设备更新或删除便签而本地有修改，保存停止并显示 **载入远端**／**用本地覆盖** 提示条。页面隐藏或关闭时，小体量待保存内容通过 `keepalive` 冲刷。页面载入后在浏览器 console 打印一段简短参数说明。

### 编辑器同步逻辑

编辑器是单个静态脚本，不使用 WebSocket 或 SSE。

- **自动保存**：最后一次输入后 2 秒发送 `POST <saveUrl>`（`application/x-www-form-urlencoded`），字段为 `text` 与 `base=<serverVersion>`，超时 10 秒。保存是串行的：保存进行中产生的新修改会排队，完成后立即再次保存。成功后从 `X-Note-*` 响应头更新 `serverVersion`、`serverRev`、`serverDeleted`，移除本地草稿并闪烁提示。网络或 HTTP 失败按指数退避重试（2 秒、4 秒……上限 30 秒）；成功后重置间隔。
- **远端检查**：每 **20 秒** 发送轻量 `GET <saveUrl>?meta&_=<时间戳>`（`Accept: application/json`、`cache: no-store`，超时 6 秒），返回 `{version, rev, bytes, updated_at, deleted}`。标签页重新可见和窗口获得焦点时也会立即检查，但 5 秒内最多一次。文档隐藏、正在同步、处于冲突状态或 URL 带 `#offline` 时跳过轮询。meta 不含正文，只有决定采用远端版本时才用 `?raw` 拉取全文。
- **自动采用远端**：若 `meta.version > serverVersion` 且本地没有未保存修改、也没有保存请求在途，脚本静默请求 `?raw` 并替换编辑框内容；版本相同但 `deleted` 标志变化且本地干净时也会采用。
- **出现冲突的条件**：(a) 保存返回 **409**——请求携带的 `base=<version>` 已不等于服务端版本，说明上次同步后另一个标签页、设备或 API 已修改/删除便签；(b) meta 轮询发现更新的 `version`，而本页存在未保存修改（`textarea.value !== serverText`）或保存请求在途。冲突期间停止自动保存与轮询，提示条提供 **载入远端**（拉取最新 meta 和 `?raw`）或 **用本地覆盖**（先把本地内容备份到 `localStorage`，采用冲突元数据中的版本作为新 `base` 再保存；若远端再次变化会再次触发 409）。
- **页面隐藏与草稿**：`pagehide` 时若未保存内容编码后不超过 60,000 字符，会用 `fetch(..., {keepalive: true})` 冲刷；`#offline` 会禁用该监听。冲突中选择「用本地覆盖」前，本地内容会写入 `localStorage['note-draft:<name>']`；若之后载入页面时发现不同的草稿，提示条提供 **恢复草稿**／**忽略**。

### CLI / API

在 `/_/tokens` 创建 Token。所有 `/api/*` 请求都需带 `Authorization: Bearer nk_...`。

```bash
export NOTEPAD_URL=https://notes.example.com
export NOTEPAD_TOKEN=nk_...
AUTH="Authorization: Bearer $NOTEPAD_TOKEN"

curl -H "$AUTH" "$NOTEPAD_URL/api/foo"
curl -H "$AUTH" --data-urlencode 'text=hello' --data 'base=0' "$NOTEPAD_URL/api/foo"
curl -H "$AUTH" -d 'append=one more line' "$NOTEPAD_URL/api/foo"
```

| 请求 | 行为 |
| --- | --- |
| `GET /api/{note}` | 返回原文（API GET 默认 raw） |
| `POST /api/{note}`，`text=...` | 创建或覆盖；可带 `base=<version>` |
| `POST /api/{note}`，`append=...` | 追加值并补换行 |
| `POST /api/{note}`，原始请求体 | 用整个请求体覆盖 |
| `POST /api/{note}`，空 `text=` 或空请求体 | 软删除便签 |
| `GET /api/{note}?meta` | JSON 元数据 |
| `GET /api/{note}?history` | 版本列表，含 7 位 `rev` hash |
| `GET /api/{note}?rev=<hash>&raw` | 纯文本快照 |
| `GET /api/` | JSON 便签列表（`?trash=1` 含墓碑） |
| `POST /api/?purge=1` | 永久清空所有已删除便签 |
| `POST /api/{note}?restore=<last|hash>` | 恢复 `last` 或指定 7 位 hash 快照（可带 `base`） |

写响应头包含 `X-Note-Version`（作为下一次写入的 `base`）、`X-Note-Rev`（7 位版本 hash）、`X-Note-Deleted`（软删除后为 `1`）。

`base` 可选。不带时保持最后写入生效；带时若版本过期返回 `409` 和 JSON 元数据 `{version, rev, bytes, updated_at, deleted}`，不修改数据。`append` 即使不带 `base` 也走「读-解密-拼接-加密-CAS 重试」，并发追加不丢行。

表单语义沿用原版：`text` 优先；否则 `append` 追加 `值 + 换行`；其他 Content-Type 把请求体当 text；空 `text` 或空 body 软删除便签。旧版 `readonly` 参数不再使用，写权限由 Access、Bearer Token 和分享权限控制。

### 分享链接

在 `/{note}?shares` 或 `POST /api/{note}?shares` 创建，字段为 `permission=read|readwrite`（兼容旧 `append`，已有旧记录会迁移为 `readwrite`）、`expires=1|7|30|never`（默认 `read` + 7 天）。分享列表的 ID 显示 token 后 7 位（早于该字段创建的旧分享显示 `-`），过期列显示有效期，最近使用列显示 IP，时间放在 `title` 属性中。

| 请求 | 行为 |
| --- | --- |
| `GET /s/<token>` | `read` 与旧 `append` 为只读页面；`readwrite` 为可编辑编辑器页面；`?meta` 可用 |
| `GET /s/<token>?raw` | 返回纯文本（免 Access；站长的 `/{note}?raw` 同理） |
| `POST /s/<token>`（`readwrite` 链接） | 与站长相同的表单或原始请求体写入（`text`、`append`、可选 `base`）；空 `text` 保存为空便签而非软删除 |
| `POST /s/<token>`（旧 `append` 链接） | 追加请求体并补换行；`read` 链接返回 `403` |

分享令牌不能访问历史、分享管理、恢复、回收站或管理页。令牌只存 SHA-256，创建时仅显示一次，可立即撤销；过期/撤销记录保留在列表中便于审计。响应带 `Referrer-Policy: no-referrer`、`X-Robots-Tag: noindex, nofollow`、`Cache-Control: no-store`。

### 兼容性说明

- 便签名匹配 `^[\w~-]+(\.\w+)?$`，最多 64 字节。保留名：`api`、`s`、`assets` 及静态资源文件名；`dir` 不再是保留名。
- `?raw` 或 `curl`/`wget` User-Agent 返回 `text/plain`；不存在或已删除返回 `404`。
- 所有 HTML/API 响应带 `Cache-Control: no-store`、`X-Robots-Tag: noindex, nofollow`、`X-Content-Type-Options: nosniff`。
- `/`（不再是 `/dir`）按最后修改时间倒序列出正常便签，大小用二进制单位，时间用 `Asia/Shanghai`。静态资源位于 `/assets/`，免 Access 加载以便分享页正常渲染。
- 便签名以 `temp` 开头时不保留任何版本历史；历史列表始终为空，API 也会拒绝其 `?rev=` 快照请求。

## 数据、加密与历史

- 密文格式：`<key-id>.<iv>.<ciphertext>`（base64url），AES-256-GCM，每次写入随机 12 字节 IV，`additionalData = 便签名`，防止跨便签搬运密文。
- 单篇上限 **512 KiB** 明文；超出返回 `413`。
- 每个版本带一个 7 位小写十六进制 `rev` hash（仿 git 短 hash）；URL、`X-Note-Rev` 和 API 历史都使用它，不再暴露数据库序号。
- 每次 create/update/append/delete/restore/import 保存完整密文快照；每篇最多 **10 个快照（含当前版本）**。同一 actor 在 **120 秒** 内连续的 `update`/`append` 原地合并；`delete`/`restore` 永不合并。`temp*` 开头便签完全不存快照（已有 `temp*` 版本已由 `migrations/0003_shares_and_temp.sql` 清除）。
- 历史页将每个快照与上一版本比较并显示 `+新增 -删除` 行数；点击后在表格下方显示 diff。`delete` 行显示 `0 B` 且不渲染恢复按钮。
- 删除是软删除：置墓碑并清空可见内容，但内部保留正文和 `delete` 快照。`?restore=last`（或按版本 hash 恢复）写入 `restore` 快照并清墓碑。向已删除便签写入非空内容也会清墓碑。
- `/?trash=1` / `/api/?trash=1` 可列出墓碑。`POST /?purge=1`（回收站「清空已删除」按钮，或 `POST /api/?purge=1`）会永久删除所有已删除便签及其版本、分享记录；否则不会自动清理。
- API Token 与分享令牌只存 SHA-256 哈希；`last_used_at` 每个 token/分享最多每分钟更新一次。分享还会保存最近访问 IP（优先 `CF-Connecting-IP`，回退 `X-Forwarded-For` 首项）为 `last_used_ip`，并在使用时受限更新；另存 token 后 7 位用于列表显示。

## 迁移与回滚

导入/导出辅助脚本只打印计数，不打印正文或令牌。

### 导入旧版便签

1. 冻结旧站写入，把便签目录复制到本机（例如 `legacy-notes/`）；割接确认前保留旧站。
2. 在 `/_/tokens` 创建 API Token。
3. 在 **Settings → Variables and Secrets** 临时添加 `ENABLE_IMPORT=1`，并触发一次新部署。
4. 导入（不覆盖已有同名便签；非法或超大文件只计数跳过；导入版本标记为 `import`）：

```bash
NOTEPAD_URL=https://notes.example.com NOTEPAD_TOKEN=nk_... \
  node scripts/import-legacy.mjs --dir ./legacy-notes
```

5. 逐篇核对 SHA-256（不要把正文打印到共享日志），然后移除 `ENABLE_IMPORT` 并重新部署。未设置 `ENABLE_IMPORT=1` 时，`POST /_/import` 与 `POST /api/_/import` 都返回 `404`。

### 回滚

导出正常便签，复制到旧站便签目录，恢复旧部署和 DNS/Access 配置。导出脚本会按 API 列表校验字节数，不一致时以非零状态退出：

```bash
NOTEPAD_URL=https://notes.example.com NOTEPAD_TOKEN=nk_... \
  node scripts/export-notes.mjs --out ./rollback-notes
```

导出之后在 Worker 上新建或修改的便签不会自动包含；切换前如有需要请重新导出。

## 开发

```bash
bun install
bun run typecheck
bun run test
bun run db:migrate:local
bun run dev
```

- `bun run test` 在 Workers 运行时 + 本地 D1 中跑集成测试，使用测试 RSA 密钥/JWKS 和测试专用 AES key。`test/fixtures/access-key.json` 与 `vitest.config.ts` 中的 key **仅用于测试**，绝不能用于生产。
- 复制 `.dev.vars.example` 为 `.dev.vars` 进行本地开发；不要提交。本地开发与测试不需要 `D1_DATABASE_ID`，因为 `wrangler.jsonc` 声明的 `DB` 绑定没有远端 id。
- `bun run build`、`bun run deploy`、`bun run db:migrate:remote` 需要 `D1_DATABASE_ID`；`bun run deploy` 先执行远端迁移再部署，`bun run deploy:worker` 只部署不迁移。
- Worker 绑定与密钥（`DB`、`ASSETS`、`NOTE_*`、`ACCESS_*`、`ENABLE_IMPORT`）见[部署](#部署)一节；构建期变量为 `D1_DATABASE_ID`、`D1_DATABASE_NAME`、`WORKER_NAME`。

```
src/            Worker 源码（路由、Access、加密、D1、处理器、HTML、HTTP 工具）
migrations/     D1 表结构
public/assets/  前端静态资源
scripts/        部署配置生成、旧版导入与回滚导出脚本
test/           集成测试与测试专用 fixture
```

## 许可与致谢

原始理念与前端风格基于开源 minimalist-web-notepad 项目。本版本是 Cloudflare Worker 重写；旧 PHP 实现见归档分支。
