# 阶段 7：节点编辑 · 订阅节点拖拽排序 · 登录人机验证

三件事一起做：**节点可以编辑**、**订阅里节点顺序可拖拽调整**、**登录加人机验证**。
另外按「新项目不要旧版本兼容」清掉了上一轮留下的迁移历史。

## 1. 节点编辑

### 为什么之前没有

节点来自上游解析，之前只能改 `display_name`（改名）。但用户真正会改的是**地址、端口、凭据** ——
换了服务器、端口变了、密码轮换了，只能重新导入整份订阅。

### 可编辑字段

常用：显示名、协议、服务器、端口、凭据（懒加载之一：UUID / 密码 / 用户名）、状态。
折叠在「高级」里的：TLS（开关 / SNI / 指纹 / ALPN / 跳过校验 / Reality 公钥与 Short ID）、
传输层（网络 / WS 路径 / WS Host / gRPC Service）。

**刻意不做整包 IR 覆盖**：客户端少传一个字段就会把节点改坏。改为**逐字段合并** ——
`/api/nodes/edit` 只接受白名单字段，没传的沿用库里原值，前端也只发「用户改过的字段」。

### 关键设计：node_key 会变，绑定必须跟着迁

`node_key` = hash(源 + 协议 + 服务器 + 端口 + 凭据 + 传输身份)。改上述任何一个，key 就变了。
如果只在原行上 UPDATE，下次刷新会把绑定对到旧 key 上，订阅里节点就**凭空消失**。

因此 `editNode` 在 key 变化时，**同一个 db.batch** 里：

1. 插入新 key 的节点
2. 把 `profile_nodes` / `proxy_group_nodes` / `source_node_aliases` 三张表达绑定搬到新 key
3. 删旧绑定、删旧节点

顺序受外键约束：先插新节点才能插新绑定，先删绑定才能删节点（否则 `ON DELETE CASCADE`
会把刚插进去的新绑定一起带走）。这一点在实现时踩过 —— 第一次就是先插绑定再插节点，D1 报
`FOREIGN KEY constraint failed`。

key 没变（只改显示名/状态/SNI 等非身份字段）时原地 UPDATE，不碰绑定。

### 身份重算交给 Rust

新增 WASM 导出 **`identify_node(source_id, ir)`**，内部调用现有的
`parse::enrich` → `identity::node_key / credential_id / transport_identity / content_hash`。

**不在 TS 侧重写一份指纹逻辑** —— 两份必然分叉，而且协议白名单也一并由 Rust 的
`is_known_protocol` 判定：前端下拉列表与后端校验因此只有一份真相。

### 人工编辑不会被源刷新覆盖

`nodes` 表新增 `edited` 列（直接写进 `0001_init.sql`，不留后续迁移）：

- 置位条件：**编辑后的 content_hash 与库里不同**（即 IR 真被改了）
- 只改显示名/状态不置位 —— 这种改动 IR 内容没变，源刷新仍可正常更新该节点
- 刷新链路遇到 `edited = 1`：只更新 `last_seen_at`，**不覆盖 ir/名字/状态**
- 刷新链路判断「上游消失 → 标 stale」时也跳过 `edited = 1`（用户可能就是为保留它才改的）

### 其他

- 改到与同源已有节点完全相同时返回 **409**，原节点不动
- 编辑后立刻重算受影响 Profile 的预生成产物（与改名同一路径）
- 前端节点池原本的「改名」按钮换成「编辑」；`openRename` 已无调用方，删除

## 2. 订阅内节点拖拽排序

节点绑定面板的 chip 列表：
- 之前只能靠 ↑/↓ 按钮（阶段 6 加的）—— 可用但别扭
- 现在**支持鼠标/触摸拖拽**，↑/↓ 保留（键盘可达，读屏用户依赖它）

实现选型：**不引 dnd-kit**。它连 react 适配层会把首屏 JS 从 29 KiB 推到 60 KiB+，
而这里只要「拖一项、松手得到新顺序」。手写 Pointer Events 版约 170 行。

要点：
- 位移 ≤ 6px 视为点击 → chip 里的按钮（停用/×）照常可点
- 落在 `button/input/select/textarea/a` 上时不启动拖拽（那些控件要自己用指针事件）
- 落点按「指针 vs 各项矩形」判定，不依赖 `elementFromPoint`（ghost 会挡住自己）
- 拖动中 `touch-action: none` + 阻止 `touchmove` 默认行为，手机上不会被页面滚动抢走
- 列表每次重渲染会换容器 → 重渲染前 `destroy()` 旧把手（否则监听泄漏）

纯逻辑（`resolveReorder` / `resolveSwap` / `resolveDrop`）拆到 `sortable-order.ts`，
根 tsconfig 无 DOM lib，这样集成测试能直接 import 断言。与阶段 6 二维码的
`qr.ts` / `qr-dom.ts` 同一套拆法。

实测：拖第一项到第三项 → 顺序 `[JP, SG, HK, US]`，`/sub/<token>` 输出顺序与
`profile_nodes.position` 完全一致。

## 3. 登录人机验证（Cloudflare Turnstile）

### 配置

`TURNSTILE_SITE_KEY` + `TURNSTILE_SECRET_KEY`（Worker vars/secrets）：

| 配置 | 行为 |
| --- | --- |
| 都没配 | 登录不做人机验证（本地开发 / 自托管） |
| 只配一个 | **503 CONFIGURATION_ERROR** —— 绝不静默跳过，静默跳过会让人以为校验开着 |
| 都配了 | 登录必须带有效 `turnstile_token` |

### 顺序：人机验证先于口令校验

先验 Turnstile 再比口令。反过来的话，攻击者可以拿成功/失败响应当「口令对不对」的免费试探口。
错误口令 + 缺令牌 → 返回 403 `TURNSTILE_FAILED` 而不是 401。

### 失败语义

| 情况 | 返回 |
| --- | --- |
| 缺令牌 | 403 `TURNSTILE_FAILED`（**不打上游**，省一次外部请求） |
| 令牌被拒 | 403 `TURNSTILE_FAILED` |
| siteverify 非 2xx / 超时 | 503 `TURNSTILE_UNAVAILABLE`（**不当作通过**） |
| 配置只填一半 | 503 `CONFIGURATION_ERROR` |

`remoteip` 随令牌一起上报，让 Turnstile 做 IP 绑定校验。

### 前端

`web/src/ui/turnstile.ts` 封装：脚本按需注入（只有登录页且配了 site key 才加载）、
显式渲染、校验通过后区块收起、主题随当前主题传、配置类错误码（110100/110110/110200/400020）
不自动重置（否则陷入无限重置死循环）。

**令牌是一次性的**：登录失败后必须 `reset()`，否则重试一定还是同一个错。

`/api/auth/session` 与登录响应都带 `turnstileSiteKey`，前端据此决定是否渲染组件。

## 4. 按「无旧版本兼容」清理

上一轮留了 `migrations/0003_drop_unused.sql`（建了表又删），这本身就是迁移历史兼容层。本轮：

- 把 `settings` / `login_attempts` 从 `0001_init.sql` 里**直接去掉**，删除 0003
- `nodes.edited` 也直接写进 `0001_init.sql`（而不是再加一个 0004
- 本地 D1 重建（`rm -rf .wrangler/state/v3/d1` 后重新 apply）

同时修掉一个既有 bug：`web/src/api.ts` 在错误路径上 `await readErrorMessage(response)`
之后又 `await readErrorCode(response.clone())` —— body 已被消费，clone 会抛
`Response body is already used`，把真正的错误信息盖成「未知错误」。合并为一次读取。

## 测试

| 文件 | 覆盖 |
| --- | --- |
| `tests/node-edit.test.ts`（8 项） | 改名不换 key；改端口换 key 且绑定迁移；源刷新不覆盖 edited；改传输层重算；换协议清旧凭据；参数校验；冲突 409；停用生效 |
| `tests/turnstile.test.ts`（9 项） | 未启用 / 半配置 503 / 启用后缺令牌、被拒、通过；先于人机验证；remoteip；上游异常 |
| `tests/unit-sortable.test.ts`（5 项） | 补位语义、交换语义、判空分支、纯函数不改入参 |
| `tests/unit-protocols.test.ts`（2 项） | TS `PROTOCOLS` 与 Rust `KNOWN_PROTOCOLS` 一致、无重复 |

## 实测

```
$ bun test                  120 pass / 0 fail / 520 expect() calls（13 个文件）
$ cargo test --locked       81 passed + 1 passed
$ bun run typecheck         通过
$ bun run check:config      28 项通过
$ bun run check:bundle
  首屏 JS gzip：29.1 KiB / 上限 120.0 KiB
  WASM gzip：312.4 KiB / 上限 600.0 KiB
  Worker 包体：896.2 KiB / 上限 2048.0 KiB
$ bunx wrangler deploy --dry-run
  Total Upload: 896.21 KiB / gzip: 349.71 KiB
```

浏览器实测（Chromium 无头 + 真实 `wrangler dev`，控制台错误 0）：

- 节点编辑弹窗：18 个字段（含折叠的高级项），改显示名 + 端口保存成功，
  toast「已保存：节点身份已更新，订阅绑定已自动迁移」，列表显示 `hk.example.com:9443`
  与「已改名」徽标
- 拖拽：把第一个 chip 拖到第三个 → 顺序变为 `[JP, SG, HK, US]`，`/sub/<token>` 输出同序
- 登录页：未配 Turnstile 时无多余区块；配上测试 key 后 Turnstile 组件正常渲染

## 遗留

- 节点编辑不覆盖协议专属字段（`plugin_opts`、`xhttp_extra`、`obfs_password` 等）—— 高级用例
- 编辑对话框的协议下拉改变时，凭据栏的字段名会切换，已填的值不会自动搬到新字段（只在空值时补）；换协议时会清掉旧协议的凭据字段
- 拖拽没有自动滚屏（长列表拖到边缘不滚动）；也没有读屏播报的拖拽文案
- Turnstile 与本项目的 `RATE_LIMITER_AUTH` 限流是两道独立防线，没有联动（例如上游 503 时不退避）
