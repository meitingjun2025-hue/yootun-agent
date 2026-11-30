# xhs-小红书创作者中心接口探测与 fixture 实施单

状态：草案 ｜ 创建：2026-11-30 ｜ 流程依据：[cross-repo-sync.md](../../cross-repo-sync.md)

## 0. 背景与目标

### 0.1 现状

- 小红书工作台的设备端采集只覆盖创作者中心「笔记管理页」的 `posted` 列表接口（[collector.ts](../../../plugins/dsh-xhs-workbench/src/collector.ts)），字段只有笔记 ID / 标题 / 类型 / 发布时间 / 播放 / 点赞 / 收藏 / 评论 / 分享 / 封面 / 置顶，落本地快照，不入库。
- 抖音工作台对齐所需的「账号作品」「账号总览」「AI 报表」三个页面依赖服务端数据，服务端数据来自设备端入库；入库载荷的字段必须来自创作者中心真实接口。
- 小红书创作者中心的「数据中心」（账号整体按日数据、粉丝数据、笔记数据详情）的确切路径、接口与响应结构在本仓库没有任何记录；[p3 基线](../../1110/p3-xhs-workbench-baseline.md)与 12 册只记录了笔记管理页与 `posted` 接口。
- 后续各单（入库、作品、总览、报表）的契约字段若无真实样本，只能凭猜测填写，违反分区「契约增量先于代码、不凭假设补全」的规则。

### 0.2 目标

用系统 Chrome 有头登录创作者中心（用户扫码），自动发现页面并收集四类接口的请求与响应样本，脱敏后落到本仓插件 `tests/fixtures/creator-api/`，产出 `manifest.json` 作为索引；fixture 是后续各单契约与解析器的事实源，也是 `parse.ts` 单测的输入。

### 0.3 探测目标与预期指标

| 探测面 | 页面（待自动发现确认） | 预期指标（待样本确认，不作契约） | 服务的后续功能 |
|---|---|---|---|
| 笔记列表 | `/new/note-manager`（已知） | 笔记 ID / 标题 / 类型 / 发布时间 / 曝光 / 阅读 / 点赞 / 收藏 / 评论 / 分享 | 账号作品列表、总览爆款 |
| 笔记数据详情 | 笔记管理页单篇笔记的数据入口 | 单篇的曝光 / 阅读 / 互动 / 涨粉 / 流量来源 / 按日趋势 | 作品详情、`work.trend` |
| 账号概览（按日） | 数据中心首页或「数据」子页 | 按日：曝光 / 阅读 / 点赞 / 收藏 / 评论 / 分享 / 涨粉 / 主页访问 | 总览 KPI、报表 `coreMetrics` |
| 粉丝数据 | 数据中心「粉丝」子页 | 粉丝总数 / 新增 / 取关 / 净增按日 / 画像分布 | 总览、报表 |

报表不单独探测：报表数据 = 账号日度 + 作品累计 + 粉丝日度，与总览同源。

## 1. 范围

做：

- 新增分区脚本 `yootun/scripts/probe-xhs-creator-api.mjs`：可导入的纯函数 + 入口守卫，对齐 `typecheck-tests.mjs` 的「导入不触发主流程」模式；
- 新增自检 `yootun/scripts/probe-xhs-creator-api.selftest.mjs`（表驱动，`node:assert`），命名不带 `.test.` 以避开测试类型门禁的「游离测试文件」判定（`typecheck-tests.mjs` 的 `strayTestFiles` 扫整个 `yootun/`）；
- 产出 fixture：`yootun/plugins/dsh-xhs-workbench/tests/fixtures/creator-api/<page>/<method>-<path-slug>-<n>.sample.json` + `manifest.json` + `discovered-routes.json` + 每页截图与 HTML；
- 脱敏：请求头只存名不存值；响应递归脱敏（规则见 2.3）；落盘后 grep 二次核对。

不做：

- 不改任何插件源码（`src/`）、不改 Host action、不改页面；
- 不改 tools、docker-helm；不发起任何写业务数据的请求；
- 不主动构造接口请求（只记录页面自然发出的请求）；不绕过验证码，检测到验证码特征即停止；
- 不把 fixture 用于解析器实现（解析器在 `xhs-collect-ingest` 单）；
- 不探测发布、热点、灵感等与三个页面无关的页面；
- 探测用的浏览器 profile 目录独立于生产状态目录（`~/.dofe/dsh-yootun-xhs-operation-probe/profile`），不写入 `accounts.json`，不触发 profile 锁。

## 2. 契约增量

MCP 工具：无。本单不触碰 tools 契约。

本单的「契约」是产出物的格式约定，后续单的解析器与测试按此消费。

### 2.1 样本文件格式

每个接口样本一个 JSON 文件，UTF-8，两空格缩进，末尾一个换行：

```json
{
  "_note": "笔记管理页 posted 列表第 0 页；2026-11-30 探测；请求头值与敏感字段已脱敏",
  "capturedAt": "2026-11-30T10:00:00.000+08:00",
  "kind": "note-list",
  "page": { "name": "note-manager", "url": "https://creator.xiaohongshu.com/new/note-manager", "title": "…", "screenshot": "note-manager.png", "html": "note-manager.html" },
  "request": {
    "url": "https://creator.xiaohongshu.com/api/galaxy/v2/creator/note/user/posted?tab=0&page=0",
    "method": "GET",
    "searchParams": { "tab": "0", "page": "0" },
    "postData": null,
    "headerNames": ["accept", "content-type", "x-s", "x-t"]
  },
  "response": { "status": 200, "contentType": "application/json; charset=utf-8", "json": { } }
}
```

| 字段 | 类型 | 说明 |
|---|---|---|
| `_note` | string | 页面、用途、探测日期、脱敏说明；对齐抖音 fixture 的 `_note` 惯例 |
| `capturedAt` | string | ISO 8601 带时区 |
| `kind` | `'note-list' \| 'note-detail' \| 'account-dashboard' \| 'fans' \| 'other'` | 由 `classifyEndpoint(path)` 按 path 关键词判定（2.5）；`other` 保留但不计入四类验收 |
| `page` | object | 来源页面；`screenshot` / `html` 为相对 `out` 目录的路径，未截到时省略 |
| `request.url` | string | query 中的签名参数（`x-s` / `x-t` / `xsec_*` 等）值已替换为 `<redacted>` |
| `request.searchParams` | object | 从脱敏后的 URL 解析 |
| `request.postData` | `unknown \| null` | JSON 可解析则脱敏后存对象，否则存原文（≤ 64 KB，超出截断并标 `__truncated`） |
| `request.headerNames` | string[] | 小写、去重、升序；**不含值** |
| `response.status` | number | HTTP 状态 |
| `response.contentType` | string | 响应 `content-type` 原值 |
| `response.json` | unknown | 脱敏后的响应体 |

### 2.2 文件命名

`<page>/<method>-<path-slug>-<n>.sample.json`：`method` 大写；`path-slug` = URL pathname 的每个分段经 `pathSlug` 处理后用 `-` 连接，截 80 字符；`n` 为同页同 path 的出现序号（从 0 起）。`page` 目录名 = 来源页面的短名（`note-manager` / `data-center` / `note-detail` 等，由页面名参数给定）。

### 2.3 脱敏规则

| 对象 | 规则 |
|---|---|
| 请求头 | 只记录名；值一律不落盘 |
| URL query | 键名匹配 `/(x-s|x-t|xsec.+|signature|sign|token|access_?token|session|cookie)/i` 的值替换为 `<redacted>` |
| JSON（响应体与可解析的 postData） | 递归遍历；对象的键名匹配 `isSensitiveKey` 时，字符串值替换为 `<redacted>`（非字符串值保留）；数组逐项递归 |
| `isSensitiveKey(key)` | 小写后匹配 `/phone|mobile|tel|email|token|session|cookie|passwd|password|secret|id_?card|identity|address|real_?name|union_?id|openid/i` |
| 保留 | 账号 ID、昵称、头像 URL、笔记 ID、笔记标题与正文、指标数值、时间 |

账号 ID 与昵称保留的理由：入库需要账号标识，页面展示需要昵称；它们是创作者中心对外可见的信息，不是凭证。

### 2.4 `manifest.json`

```json
{
  "capturedAt": "…",
  "probe": { "script": "yootun/scripts/probe-xhs-creator-api.mjs", "chrome": "/usr/bin/google-chrome", "profileDir": "…（仅记录是否独立目录，不记录家目录路径时写 <redacted-home>）" },
  "pages": [{ "name": "note-manager", "url": "…", "title": "…", "screenshot": "…", "html": "…" }],
  "endpoints": [
    { "kind": "note-list", "method": "GET", "path": "/api/galaxy/v2/creator/note/user/posted", "count": 2, "sampleFiles": ["note-manager/GET-api-galaxy-v2-…-0.sample.json"], "topLevelKeys": ["code", "data", "msg"], "businessOk": true }
  ],
  "redaction": { "sensitiveKeyPattern": "…", "redactedQueryPattern": "…", "headerValuesStored": false }
}
```

`businessOk` 是启发式：响应为对象且 `code === 0 || success === true || 'data' in json` 为 `true`，对象但三者都不满足为 `false`，非对象为 `null`。它只用于 manifest 的可读性与验收计数，不作业务判定。

### 2.5 接口分类 `classifyEndpoint(path)`

按 pathname 小写匹配，顺序判定，首个命中为准：

| kind | 命中条件 |
|---|---|
| `note-list` | 含 `/note/user/posted` 或（含 `note` 且含 `list`） |
| `note-detail` | 含 `note` 且（含 `detail` 或 `analysis` 或 `statistic` 或 `data`） |
| `fans` | 含 `fans` 或 `follower` |
| `account-dashboard` | 含 `dashboard` 或 `overview` 或 `data_center` 或 `datacenter` 或（含 `creator/` 且含 `data`） |
| `other` | 以上都不命中 |

分类是启发式，目的是让验收能按四类计数、让后续建单时能快速定位样本；真实用途以样本内容与页面截图为准，后续单建单时人工复核。

### 2.6 CLI

```
node yootun/scripts/probe-xhs-creator-api.mjs [--out <dir>] [--profile <dir>] [--pages <json>] [--login-timeout-ms <n>] [--keep-open]
```

| 参数 | 缺省 | 说明 |
|---|---|---|
| `--out` | `yootun/plugins/dsh-xhs-workbench/tests/fixtures/creator-api` | 产出目录；不存在则创建 |
| `--profile` | `~/.dofe/dsh-yootun-xhs-operation-probe/profile` | 独立浏览器 profile；**不得**指向生产目录 `~/.dofe/dsh-yootun-xhs-operation`（脚本校验，命中即拒绝） |
| `--pages` | 自动发现 | JSON 数组 `[{ "name": "data-center", "url": "…", "subTabs": ["笔记", "粉丝"] }]`，覆盖默认候选页 |
| `--login-timeout-ms` | `600000` | 扫码等待上限（与生产 `LOGIN_TIMEOUT_MS` 同为 10 分钟） |
| `--keep-open` | 关 | 落盘后不等待 Enter 直接退出并关闭浏览器 |
| `--help` | — | 用法 |

### 2.7 词典与文档

无 UI 文案。本单不新增 locale 键。

## 3. 影响面

| 仓 | 位置 | 改动 | 必改 | 依据 |
|---|---|---|---|---|
| tools.dofe.ai | — | 无 | 否 | 无工具变化 |
| docker-helm.dofe.ai | — | 无 | 否 | 无路由变化 |
| yootun-agent | `yootun/scripts/probe-xhs-creator-api.mjs` | 新增：探测脚本（纯函数 + 入口） | 是 | 本单主体 |
| yootun-agent | `yootun/scripts/probe-xhs-creator-api.selftest.mjs` | 新增：表驱动自检 | 是 | 纯函数行为锁定 |
| yootun-agent | `yootun/plugins/dsh-xhs-workbench/tests/fixtures/creator-api/**` | 新增：样本、manifest、discovered-routes、截图、HTML | 是 | 产出物 |
| yootun-agent | `yootun/docs/1130/00-overview.md` | 索引行状态随第 4 节回填 | 是 | 目录索引 |

运行时依赖（不新增包）：`playwright-core` 经 `createRequire` 从 `plugins/dsh-xhs-workbench/package.json` 解析（它是该插件的既有依赖）；系统 Chrome 探测直接 import `packages/dsh-workbench-host-kit/src/chrome.ts`（Node 26 默认剥离类型，该文件只依赖 `node:` 内建模块）。两者都失败时脚本在启动浏览器前退出并给出原因。

## 4. 状态回填

| 节点 | 日期 | 分支 | 备注 |
|---|---|---|---|
| 文档（本文 + 1130 索引） | 2026-11-30 | `main` | 草案 |
| tools 合入 `dev` | — | — | 不涉及 |
| docker-helm 部署测试环境 | — | — | 不涉及 |
| 开发完成（自动验收通过） | | `feat/xhs-creator-api-probe` | 待填 |
| 探测执行（fixture 落盘） | | — | 待填：扫码账号、四类样本计数、脱敏复核结果 |
| yootun-agent 合入 `main` | | `main` | 待填 |
| 发版 | | | 不涉及（测试资产不发版） |

## 5. 验收

### 5.1 自动验收（开发侧执行）

- [ ] `node yootun/scripts/probe-xhs-creator-api.selftest.mjs` 通过（附录 B 全部用例）；
- [ ] `node yootun/scripts/probe-xhs-creator-api.mjs --help` 输出用法且退出码 0；
- [ ] `pnpm run lint` 通过（oxlint 全仓扫描本分区）；
- [ ] `node yootun/scripts/typecheck-tests.mjs` 通过（fixture 目录下无 `.ts` 测试文件，门禁应零新增；`strayTestFiles` 不命中自检文件名）；
- [ ] `node yootun/scripts/self-test.mjs` 通过（CI 步骤与护栏文档清单不受影响）。

### 5.2 探测验收（开发侧执行，用户在场扫码）

| # | 步骤 | 预期 |
|---|---|---|
| P1 | `DISPLAY=:0 node yootun/scripts/probe-xhs-creator-api.mjs`（WSLg；其他环境按实际 `DISPLAY`） | 系统 Chrome 有头弹出，打开 `creator.xiaohongshu.com/login`；终端打印「请用小红书 App 扫码」 |
| P2 | 用户扫码并确认登录 | 脚本在 10 分钟内检测到登录（Cookie `web_session` / `id_token` 或 `user/info` 可读），继续执行，终端打印发现的 `/new/*` 路径清单 |
| P3 | 脚本逐页采集（笔记管理 → 数据中心各子页 → 粉丝） | 每页停留数秒并滚动；子 tab 被依次点击；终端逐页打印「页面名：收集 N 个 JSON 响应」 |
| P4 | 笔记管理页交互：脚本点击第一篇笔记的数据入口 | 进入详情页或弹层，收集到详情接口 |
| P5 | 落盘 | `manifest.json` 中 `note-list` / `note-detail` / `account-dashboard` / `fans` 四类各 ≥ 1 个 `businessOk: true` 的样本；每页有 `.png` 截图 |
| P6 | 脱敏复核 | `grep -rniE "phone|mobile|id_token|web_session|customerClientId|x-s=|xsec_token=" <out>` 只命中 `<redacted>` 占位或键名，无真实值；`headerNames` 无值 |
| P7 | 探测期间出现验证码 | 脚本打印「检测到验证码，已停止」并以非零退出；已收集样本仍落盘 |

任一条不符：记录到 5.3，修订脚本后重跑 P1–P6；不手工编辑样本内容（只允许删除文件）。

### 5.3 本地联调记录

- 开发完成：待填。
- 探测执行：待填。

## 附录 A：逐文件规格

### A1 `yootun/scripts/probe-xhs-creator-api.mjs`

模块头 JSDoc 说明用途、前置条件（Node ≥ 24、系统 Chrome、`DISPLAY`、`playwright-core` 已安装）、运行方式、退出码，以及「可被导入：纯函数供自检；只有作为入口直接运行才执行主流程」——对齐 `typecheck-tests.mjs` 的写法。

**导出的纯函数**（全部无 I/O，自检覆盖）：

| 函数 | 签名 | 要点 |
|---|---|---|
| `isSensitiveKey` | `(key: string) => boolean` | 2.3 正则，小写匹配 |
| `redactUrl` | `(url: string) => string` | 解析 URL；query 键命中签名正则的值替换；解析失败返回 `'<unparseable-url>'` |
| `redactJson` | `<T>(value: T) => T` | 递归；对象敏感键的字符串值替换、非字符串值保留；数组逐项；循环引用用 `WeakSet` 防护（命中原样返回） |
| `redactPostData` | `(text: string \| null) => { value: unknown; truncated: boolean }` | JSON 可解析则 `redactJson`；否则原文截 64 KB |
| `safeHeaderNames` | `(headers: Record<string, unknown>) => string[]` | 小写、去重、升序；名全部保留（含 `cookie` / `authorization`，供后续判断签名与鉴权方式），值不进入本函数 |
| `pathSlug` | `(url: string) => string` | pathname 去首斜杠、分段内非 `[A-Za-z0-9._-]` 替换为 `_`、分段时间 `-` 连接、截 80；空 pathname 为 `root` |
| `classifyEndpoint` | `(path: string) => Kind` | 2.5 顺序判定 |
| `businessOkOf` | `(json: unknown) => boolean \| null` | 2.4 启发式 |
| `topLevelKeysOf` | `(json: unknown) => string[]` | 对象取顶层键（截 32 个），否则 `[]` |
| `contentTypeIsJson` | `(contentType: string \| undefined) => boolean` | 含 `json` 或 `+json` |
| `buildSample` | `(input) => Sample` | 组装 2.1 结构；`capturedAt` 由调用方传入（便于测试） |
| `buildManifest` | `(samples: Sample[], meta) => Manifest` | 按 `kind + method + path` 聚合；`count`、`sampleFiles`、`topLevelKeys`（取首个样本）、`businessOk`（任一为 true 即 true） |
| `writeFixtureSet` | `(outDir: string, samples: Sample[], meta) => Promise<Manifest>` | 建目录；写样本（同 path 第 n 个）；写 manifest；返回 manifest |
| `parseCli` | `(argv: string[]) => Options \| string` | 2.6；未知参数或非 JSON 的 `--pages` 返回错误文本 |
| `isForbiddenProfileDir` | `(profileDir: string) => boolean` | 解析后等于生产目录 `~/.dofe/dsh-yootun-xhs-operation` 或其子目录即为禁止 |

**入口流程**（`if (import.meta.url === pathToFileURL(resolve(process.argv[1])).href)` 守卫）：

1. `parseCli`；失败打印用法退出 1。
2. 前置检查（任一失败即退出 1，不启动浏览器）：`process.platform` 为 `linux` 且 `process.env.DISPLAY` / `WAYLAND_DISPLAY` 都未设置 → 提示「请设置 DISPLAY（WSLg 通常为 :0）」；`isForbiddenProfileDir` 命中 → 拒绝；`resolveSystemChrome()` 抛 `ChromeMissingError` → 提示安装；`createRequire(插件 package.json).resolve('playwright-core')` 失败 → 提示 `pnpm install`。
3. `chromium.launchPersistentContext(profileDir, { headless: false, executablePath, channel: 'chrome', args: LAUNCH_ARGS, locale: 'zh-CN', timezoneId: 'Asia/Shanghai', viewport: null })`；打印「请扫码」。
4. 登录：`page.goto(LOGIN_URL, { waitUntil: 'domcontentloaded', timeout: 60_000 })`；每 2 s 检查：`context.cookies()` 含 `web_session` 或 `id_token`，且 `page.evaluate` 同源 fetch `/api/galaxy/user/info` 返回可解析 JSON——两者同时成立才算登录（避免死 Cookie 假成功，对齐生产 `session.ts` 口径）；每次检查前 `detectCaptcha`（选择器同生产）命中 → 打印并退出 2。超 `loginTimeoutMs` → 退出 3。
5. 发现：`page.goto(HOME_URL)`，`waitForLoadState('networkidle')` 容错；收集 `a[href]` 的 href 中路径以 `/new/` 开头的项与文本；写 `discovered-routes.json`；打印清单。默认候选页 = `note-manager` + 发现结果中路径含 `data` / `dashboard` / `analysis` / `fans` 的页面（去重、按文本排序）；`--pages` 给定时以给定为准。
6. 采集 `capturePage(context, { name, url, subTabs, outDir })`：
   - 新建 page；`collected = []`；`page.on('response', handler)`：`contentTypeIsJson` 且 `response.status() < 400` 时 `response.text()` → `JSON.parse` 失败则跳过 → `buildSample`；`response.text()` 抛错（流已关闭）跳过；
   - `goto(url)`；`waitForLoadState('networkidle', { timeout: 30_000 })` 超时继续；`sleep(3000)`；`evaluate(scrollToBottom)`；`sleep(2000)`；
   - 子 tab：`page.$$('[role="tab"], [class*="tab"], [class*="segment"]')` 中 `innerText` 匹配 `subTabs` 正则（默认 `笔记|粉丝|数据|流量|互动|主页`）的可点击项，逐个 `click` → 等待同上；每个 tab 记录 `page.name + '#' + tabText`；
   - 截图（`fullPage: false`）与 `innerHTML` 落 `outDir/<name>.png` / `.html`；
   - `page.off('response', handler)`；`page.close()`；返回 `collected`。
7. 交互探测：`capturePage(note-manager)` 时 `subTabs` 阶段之后，若 `--pages` 未禁用交互：定位第一篇笔记行的「数据」/「详情」入口（文本匹配 `[class*="note"] button, a` 中含 `数据|详情|分析`），`click`；等待新 page（`context.waitForEvent('page', { timeout: 15_000 })`）或 URL 变化；对目标 page 复用步骤 6 的收集逻辑（不 goto），`name = 'note-detail'`。
8. 落盘：`writeFixtureSet`；打印 manifest 摘要（按 kind 计数、每类 businessOk 数）。
9. 收尾：非 `--keep-open` 时打印「按 Enter 关闭浏览器」并等待一行输入；`context.close()`。
10. 任何未捕获异常：打印原因；若已有样本则先落盘（部分结果）；`exitCode = 1`。

**健壮性约束**：

- 每个网络等待都有显式超时；`networkidle` 超时与子 tab 缺失不视为失败；
- 验证码检测在登录轮询与每页采集后各做一次；命中即停，不再访问后续页面；
- 不写入生产状态目录；不调用 `accounts.json`；不触发 profile 锁；
- 样本写入只追加新文件（同 path 同 n 覆盖同名文件），不删除目录内其他文件；
- 终端输出不含任何 cookie 值、token、手机号；错误消息只含步骤名与原因类别。

### A2 `yootun/scripts/probe-xhs-creator-api.selftest.mjs`

表驱动：`const cases = [{ name, run }]`，逐个 `await run()`，失败打印并以非零退出；全过打印「通过 N 例」。用例清单见附录 B。`writeFixtureSet` 用例在 `mkdtempSync` 目录内执行并在结束时 `rmSync`。

### A3 fixture 目录

```
tests/fixtures/creator-api/
├── manifest.json
├── discovered-routes.json
├── note-manager.png / .html
├── note-manager/GET-api-galaxy-v2-creator-note-user-posted-0.sample.json
├── note-detail.png / .html
├── note-detail/…
├── data-center.png / .html
├── data-center/…
└── fans/…
```

页面目录名以实际发现为准，上表为示意。`.html` 是页面 `innerHTML`（含内联脚本引用，不含外部资源），只作写解析器时的 DOM 对照，体积超过 2 MB 时不落盘并在 manifest 标注。

## 附录 B：自检矩阵

| ID | 断言 |
|---|---|
| S1 | `isSensitiveKey`：`phone` / `phoneNumber` / `ACCESS_TOKEN` / `web_session` 为真；`accountId` / `nickname` / `likeCount` / `impression_count` 为假 |
| S2 | `redactUrl`：`x-s` / `x-t` / `xsec_token` 值替换为 `<redacted>`；`page` / `tab` 保留；无 query 原样返回；非法 URL 返回 `<unparseable-url>` |
| S3 | `redactJson`：嵌套对象与数组内敏感键的字符串值替换；数字 / 布尔 / null 保留；非敏感键保留；循环引用不抛错 |
| S4 | `redactPostData`：JSON 字符串脱敏后为对象；非 JSON 原文保留；超 64 KB 截断且 `truncated === true` |
| S5 | `safeHeaderNames`：大小写混合去重、升序；`Cookie` 与 `cookie` 只留一个 |
| S6 | `pathSlug`：`/api/galaxy/v2/creator/note/user/posted` → `api-galaxy-v2-creator-note-user-posted`；含 `?query` 时剥离；空 pathname → `root`；超长截 80 |
| S7 | `classifyEndpoint`：`posted` → `note-list`；`/note/detail` → `note-detail`；`/fans/…` → `fans`；`/dashboard` → `account-dashboard`；`/user/info` → `other` |
| S8 | `businessOkOf`：`{ code: 0 }` 真；`{ success: true }` 真；`{ data: {} }` 真；`{ code: 1, msg: 'x' }` 假；数组与非对象为 `null` |
| S9 | `contentTypeIsJson`：`application/json`、`application/json; charset=utf-8`、`application/merge-patch+json` 真；`text/html`、`undefined` 假 |
| S10 | `buildManifest`：同 kind+method+path 的两样本聚合为一条、`count === 2`、`sampleFiles` 两条、`businessOk` 任一真即真；不同 path 不合并 |
| S11 | `writeFixtureSet`：临时目录内写出 manifest 与样本文件；文件名符合 2.2；manifest 可 `JSON.parse` 且 `endpoints.length` 等于聚合条数 |
| S12 | `parseCli`：无参返回缺省 `out` / `profile` / `loginTimeoutMs`；`--pages` 非法 JSON 返回错误字符串；`--help` 返回 `{ help: true }` |
| S13 | `isForbiddenProfileDir`：生产目录与其子目录为真；探测专用目录与临时目录为假 |
