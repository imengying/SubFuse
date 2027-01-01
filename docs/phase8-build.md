# 阶段 8：设置页 · 人机验证改存 DB · 节点编辑逻辑回 Rust

针对「人机验证配置放设置里」「该 Rust 做的用 Rust 做」两条反馈的改造。

## 1. 配置分流：环境变量 vs 设置页

按「管理员配置放运行环境配置，其它放设置里」重新划线：

| 配置 | 位置 | 为什么 |
| --- | --- | --- |
| `MASTER_KEY` | Worker 环境变量 | 没有它就解不开库里的密文 —— 不可能在界面里改 |
| `ADMIN_USERNAME` / `ADMIN_PASSWORD` | Worker 环境变量 | 登录凭据，改它需要先能登录，且属于自举配置 |
| `APP_NAME` | 环境变量（兜底） | 设置页里填了站点名就用设置，否则用它 |
| 站点名称 | **设置页**（`settings` 表） | 会变的运营配置 |
| Turnstile 公钥 / 私钥 / 启用开关 | **设置页**（`settings` 表） | 换域名就要换 key，改一次不该要求重新部署 |

设置页的「环境变量（只读）」一栏会提示管理员凭据与主密钥的配置状态，但不可编辑。

### settings 表

```sql
CREATE TABLE settings (
  key        TEXT PRIMARY KEY,
  value      TEXT,
  value_enc  TEXT,
  updated_at INTEGER NOT NULL
);
```

- 非敏感值（站点名、site key、启用开关）存 `value` 明文，便于直接读
- 敏感值（Turnstile 私钥）存 `value_enc`，AES-256-GCM，AAD = `settings:value_enc:<key>`
- 写空值等于删行 —— 不留「空字符串行」让人误以为设过了

`settings` 表直接写进 `0001_init.sql`，没有新增迁移（新项目不留迁移历史）。

### 设置接口

`GET /api/settings` → `{ site_name, turnstile: { enabled, site_key, has_secret } }`
**永不回传私钥明文**，只回 `has_secret`。

`PUT /api/settings` 的私钥语义：
- 不传 `secret_key` 或传空 → **保持不变**（否则每次保存都得重填私钥）
- `clear_secret: true` → 删除
- 返回体带 `turnstile_state` / `turnstile_warning`，勾了启用却没填全时前端立刻能看到警告

### 启用条件

| 状态 | 行为 |
| --- | --- |
| 未勾选「启用」 | 登录不做人机验证（即使 key 已填） |
| 勾了但 key 不全 | 503 `CONFIGURATION_ERROR`，**绝不静默跳过** |
| 勾了且配齐 | 登录必须带有效令牌 |

## 2. 该 Rust 做的用 Rust 做

上一轮把节点编辑的字段收敛、校验、身份重算分散在三处：`worker/api.ts`（字段白名单、
端口/地址校验、凭据清空、换行裁剪）、`worker/db.ts`（写回与绑定迁移）、Rust 的
`identify_node`（身份指纹）。这些规则本质是**节点模型的一部分**，和解析器、渲染器共享同一份
语义定义；散在 TS 里迟早与 Rust 分叉 —— 例如解析器认 `hysteria2` 而编辑器只认 `hy2`。

### 新增 `src/edit.rs`（Rust）

- `NodeEditPatch`：所有「传了就改、没传就保持」的字段，用 `Option` 区分「没传」与「传了空值」
  （清空 SNI 和不动 SNI 是两种意图）
- `edit_node(req)`：合并补丁 → 校验 → 规范化 → 重算身份，纯计算无 I/O
- 校验规则：协议白名单、端口 1–65535、服务器非空且 ≤253 字符、只能清凭据字段
- 收敛规则：文本字段去换行再 trim（换行会把渲染出的 YAML 打断）、节点名 ≤120 字符、
  显示名 ≤80 字符且留空 = 恢复上游原名、ALPN 逐项 trim 并丢空项

WASM 导出从 `identify_node` 换成 `edit_node`（**不保留旧导出** —— 新项目无兼容负担）。

### TS 侧只剩三步

`worker/api.ts` 的 `editNodeApi` 现在：解密现有 IR → 交给 `wasmEditNode` → 写回库并重建产物。
`EDIT_PATCH_FIELDS` 白名单也在 TS 留了一份（作为请求体过滤，防止把任意字段塞进 IR），
这是 I/O 边界上的过滤，不是规则重复。

### 前端

新增 `web/src/views/settings.ts` + 导航项「设置」。表单包含站点名、人机验证开关、
站点公钥、私钥（留空不变 + 清除按钮）、以及只读的环境变量说明。

## 实测

```
$ bun test                  123 pass / 0 fail / 539 expect() calls（13 个文件）
$ cargo test --locked       93 passed + 1 passed
$ cargo clippy             干净（仅第三方 crate 的 future-incompat 提示）
$ bun run typecheck         通过
$ bun run check:config      28 项通过
$ bun run check:bundle
  首屏 JS gzip：30.3 KiB / 上限 120.0 KiB
  WASM gzip：319.2 KiB / 上限 600.0 KiB
  Worker 包体：915.0 KiB / 上限 2048.0 KiB
$ bunx wrangler deploy --dry-run
  Total Upload: 915.00 KiB / gzip: 356.40 KiB
$ bun run bench:500         === 通过 ===
```

浏览器实测（Chromium 无头 + 真实 `wrangler dev`，控制台错误 0）：

- 设置页渲染正常，导航有「设置」项，字段：站点名称 / 启用登录人机验证 / 站点公钥 / 私钥
- 填 Turnstile 测试 key + 勾启用 → 保存 → toast「设置已保存」，退出登录后登录页出现
  Turnstile 组件（「登录前需要完成人机验证」）
- 重载后设置页正确回显：site key 有值、私钥 placeholder「留空不变」、徽标「已配置」
- 启用状态下以错误密码直接 POST 登录 → 403（人机验证先于口令校验生效）

## 测试变化

- `tests/turnstile.test.ts` 从 9 项扩到 12 项，全部改为通过 `PUT /api/settings` 配置；
  新增：设置接口永不回传私钥、不传 secret_key 保持不变、clear_secret、站点名生效
- Rust 侧新增 `edit.rs` 的 12 项单测（`no_patch_keeps_identity_stable`、
  `switching_protocol_can_clear_old_credential`、`newlines_are_stripped_from_text_fields` 等）
- `src/lib.rs` 增加 `edit_node` 端点级测试

## 顺带移除

- `/healthz` 与 `/api/health` 两个存活探针删除：本项目不需要对外暴露探针端点，
  自测用 `bun run test` 就够了。原先那条「静态资源不抢占 Worker 路由」的测试改用
  未登录访问 `/api/auth/session` 来断言（必须拿到 JSON 而不是 SPA 的 index.html）。

## 收尾审计（阶段 8 结束前补齐的 4 项）

整体审计发现「能跑能用」已经达标，但有 4 处半成品：

### 1. 流量/到期数据解析了却从未展示

`sources.userinfo_upload/download/total/expire` 四列一直有数据（上游 `Subscription-Userinfo`
解析后写库），`formatBytes`/`usagePercent`/`formatExpire`/`formatNumber` 也早就写好，
但**零调用** —— 侧栏、仪表板、源卡片都不显示。

- 新增 `web/src/ui/usage.ts`（纯逻辑，不碰 DOM）：`summarizeUsage()` 把四列变成
  已用/总量/百分比/到期文本/是否过期；四列全空返回 `null`，调用方据此不渲染
- 新增 `web/src/ui/usage-dom.ts`：文字 + 4px 用量条（`role=progressbar` + aria 值），
  已过期文字转 danger 色
- 接进「源管理」卡片与仪表板「最近刷新」列表
- 删掉仍然没人用的 `formatNumber`/`formatExpire`（数据展示用 `formatBytes` + 日期）
- 测试：`tests/unit-usage.test.ts` 7 项（全空返回 null、只有一侧用量、只有 total
  不编造「已用 0」、过期标记、`expire=0` 不当 1970、超流量封顶 100%）

### 2. `/api/nodes/rename` 与 `/api/nodes/edit` 功能重复

rename 端点有 4 条测试但前端零调用 —— 节点编辑对话框的 `display_name` 已经覆盖改名，
两处各自维护「改名 → 清缓存 → 递增 revision → 重建产物」，规则下沉 Rust 时漏了它。

- 删除 `worker/api.ts` 的 `renameNode` 与 `/api/nodes/rename` 路由
- `tests/profile-nodes.test.ts` 的 4 处调用改走 `/api/nodes/edit`

### 3. 8 个零引用导出

`formatNumber`、`formatExpire`、`readStoredTheme`、`getSystemTheme`、`withNoIndex`
（与 `headers.ts` 内联的 `x-robots-tag` 重复）、`SettingRow`、`SHORT_CODE_LENGTH`、
`ResolvedCredentials`、`AuthSession` 全部删除。

### 4. 拖拽排序缺键盘路径与读屏播报

设计文档 3.1 要求「空格拾起、方向键移动、空格放下、Esc 取消」，实际只有 Pointer Events。

- `web/src/ui/sortable-order.ts` 新增纯函数 `resolveStep(ids, id, delta)` 与
  `resolveEdge(ids, id, 'first'|'last')`，越界返回 `null`
- `web/src/ui/sortable.ts` 新增键盘路径：焦点在 `[data-sortable-id]` 上按空格/回车拾起，
  ↑↓ 单步、Home/End 首尾，再按空格放下并回调 `onReorder`，Esc 还原原顺序；
  拾起期间设 `aria-grabbed`/`aria-dropeffect` 与 `.sortable-picked` 边框
- 键盘拾起后重排 DOM 会把焦点甩到 `<body>`，所以每次重排后显式 `.focus()` 回被移动的项，
  并就地更新 aria-label 里的「第 N 项」；播报文本取 aria-label 首段，不念出按钮文字
- 落在 `button/input/select/textarea/a/label` 上的按键不接管（与 pointerdown 一致）
- 容器内挂 `.sr-only` 的 `role=status aria-live=polite` 播报区，`destroy()` 一并移除
- 测试：`tests/unit-sortable.test.ts` 增 2 项（上移下移与越界、Home/End）

### 收尾实测

```
$ bun test                  132 pass / 0 fail / 576 expect() calls（14 个文件）
$ cargo test --locked       93 passed + 1 passed
$ npm run lint (clippy -D warnings)  通过
$ bun run typecheck         通过
$ bun run check:config      28 项通过
$ bun run check:bundle
  首屏 JS gzip：31.6 KiB / 上限 120.0 KiB
  Worker 包体：913.4 KiB / 上限 2048.0 KiB
$ bunx wrangler deploy --dry-run     Total Upload: 913.41 KiB / gzip: 356.11 KiB
$ bun run bench:500         === 通过 ===
```

浏览器实测（Chromium 无头 + 真实 `wrangler dev`，控制台错误 0）：

- 仪表板与源卡片都出现 `流量：已用 4.00 GiB / 10.00 GiB（40%） · 到期 2028-07-15 19:46`，
  进度条 `style="width:40%"`
- 节点绑定面板 4 个 chip 都带 `tabindex=0` 与 `aria-label="新加坡 03，第 1 项，共 4 项"`
- 键盘排序：聚焦第 1 项 → 空格（`aria-grabbed=true`、播报「已拾起 新加坡 03，第 1 项，共 4 项…」）
  → ↓↓（顺序变为 `["日本 02","美国 04","新加坡 03","香港 01"]`、播报「已移动到第 3 项」）
  → 空格放下 → 重载后顺序保持不变（真的存库了）
- Esc 取消：移动一步后按 Esc，顺序回到原位、`.sortable-picked` 残留 0
- Home/End：End 把首项移到末尾，Esc 复原

## 遗留

- Turnstile 只有「登录」一处使用；后续若要保护其它入口需要复用 `turnstileGate`
- 设置页没有「测试连接」按钮（保存后只能靠 `turnstile_state` 判断配置是否完整）
- `APP_NAME` 环境变量仍保留作为站点名的兜底（设置页填了就用设置）
- 拖拽没有自动滚屏（长列表拖到边缘不滚动）
- 节点编辑不覆盖协议专属字段（`plugin_opts`、`xhttp_extra` 等）
- 流量信息只展示「上游报的总量/到期」；单个源的上传/下载分项没有单独展开
- 拖拽触摸长按 220ms 未实现（移动端现在是直接拖）
