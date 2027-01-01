# 阶段 5 构建记录（端到端断链修复）

## 阶段目标

阶段 4 完成后做了一轮端到端审计（真实 D1 + 真实打包产物，模拟「用户在界面上点出来」的操作序列），
结果发现几处**功能根本走不通**的断链。本阶段修完这些并补上回归测试。

## 审计方法

不是看代码，而是照着「一个新用户会怎么用」跑一遍：

1. 建源 → 导入节点 → **用界面新建订阅** → 打开 `/sub/<token>`
2. 在节点池给节点改名 → 看 `/sub` 输出有没有变
3. 停用某条绑定 → 看 `/sub` 与**预览**是否一致
4. 访问口令 / age 加密 / 导入落地页 / 策略组过滤 → 逐项确认

## 修掉的断链

### 1. 新建订阅永远是空的，`/sub` 直接 404

`PUT /api/profiles/:id/nodes` 后端一直有，但**前端从来没有调用过** ——
界面上没有任何入口能把节点绑到订阅上。实测：

```
新建订阅后 /sub 状态: 404
profile_nodes 行数: 0
```

修法：

- **新建订阅默认绑定节点池里全部 active 节点**（`POST /api/profiles` 里调 `setProfileNodes` + 预生成）。
  请求体显式给 `node_keys` 时按给定的来，`[]` 表示「先不绑」，响应里回 `node_count`。
- **新增「节点绑定」面板**（`web/src/views/profile-nodes.ts`），挂在订阅卡片里、策略组管理器上方：
  - 折叠摘要行显示「N 个已绑定，其中 M 个参与输出（共 X 个可用）」
  - chip 列表可单个「停用 / 启用 / 解除绑定」，停用项虚线边框 + 删除线
  - 批量「绑定全部可用节点 / 清空绑定」
  - 搜索 + 分页（每页 80 行，500 节点不会一次铺满 DOM）
  - 每行带「覆盖名」输入（写 `profile_nodes.name_override`）

### 2. 节点改名 `display_name` 从来没进过渲染输出

`POST /api/nodes/rename` 会写 `nodes.display_name`、递增 revision、清缓存、重建产物 ——
但渲染链路读节点时根本不看这个列，改名完全无效：

```
before 含 原名A: true
after 含 新名: false
preview 含 新名: false
```

修法：`loadNodesByKeys` 的 SELECT 加上 `display_name`，解密后用 `display_name` 覆盖 `ir.name`。
覆盖放在 `ir.name` 这一层（不是后置改输出），所以**默认名、`{name}` 模板、地区过滤**都能看到改名后的名字。
命名优先级保持 `name_override > name_template > display_name > 原名`。

顺带把 `/sub` 与预览里**两份重复的节点加载逻辑**合并成 `loadNodesByKeys`（`worker/subscription/build.ts`）：
两份实现必然分叉，这是本次审计里「预览与 /sub 不一致」类问题的根因。

### 3. `profile_nodes.enabled` 写了但渲染不认

DDL 里 `profile_nodes` 有 `enabled` 列，但渲染链路从不读它，也无法写入。

修法：`setProfileNodes` 接受 `enabled`（默认 true），`buildRender` 与预览都过滤 `enabled !== 0` 的绑定，
`PUT /api/profiles/:id/nodes` 透传。前端 chip 上给了「停用 / 启用」切换。

### 4. 可折叠面板一点保存就收起（前端交互缺陷）

`reload()` 是整页重渲染，视图内部的展开状态会被重建。现象是点「停用」后 1.5 秒面板自己收起来。

修法：把「已展开面板 / 已展开策略组」提升到 App 层的 `SubscriptionsViewState`（`Set<number>`），跨重渲染保留。
策略组卡片有同样的问题，一并改掉。

### 5. `render()` 里的 DOM 摘除顺序错误

面板的 `render()` 先 `listHost.replaceChildren()` 把旧正文摘掉，再对已摘除的节点调 `replaceWith()` —— 不生效，
于是把**旧的 loading 态**又 append 回去。实测现象是保存后永远停在「加载已绑定节点…」。

修法：每次直接 `listHost.replaceChildren(renderBody())`。

### 6. `package.json` 里悬空的 `version:set` 脚本

指向不存在的 `scripts/check-version.ts`，删掉。

## 实测

### 集成测试（`tests/profile-nodes.test.ts`，6 项）

```
✔ 新建订阅默认绑定全部可用节点，/sub 立刻可用
✔ 显式传空数组可以先不绑节点
✔ 节点改名 display_name 立即进入输出（并推进 revision）
✔ 命名优先级：name_override > 模板 > display_name > 原名
✔ profile_nodes.enabled=false 的绑定不参与输出，预览同源
✔ 读回的绑定里 enabled 字段与写入一致
```

### 浏览器实测（Chromium 无头 + 真实 wrangler dev）

- 面板折叠/展开、chip 停用/启用、保存后保持展开（不再回到 loading）
- 移动端 390×844：无横向溢出（`scrollWidth === clientWidth === 390`），行内布局在窄屏降为单列
- 控制台错误 0

### 门禁

```
$ bun run typecheck
$ tsc --noEmit -p tsconfig.json && bun run --cwd web typecheck      # 无输出

$ bun test
86 pass / 0 fail / 395 expect() calls（7 个文件，7.08s）

$ cargo test --locked
79 passed + 1 passed

$ bun run check:config
配置自检通过（28 项）

$ bun run check:bundle
✔ WASM gzip 体积：293.5 KiB / 上限 600.0 KiB
  /assets/index-*.js  16.6 KiB
✔ 首屏 JS gzip：16.6 KiB / 上限 120.0 KiB
✔ Worker 包体（未压缩）：843.4 KiB / 上限 2048.0 KiB

$ bun run bench:500
产物命中路径 5 次均值：3.7ms（首次 10.8ms）
singbox 二次命中 Cache API：2.4ms
=== 通过 ===

$ bunx wrangler deploy --dry-run
Total Upload: 843.39 KiB / gzip: 332.43 KiB
```

## 产物

| 文件 | 说明 |
| --- | --- |
| `web/src/views/profile-nodes.ts` | 订阅节点绑定面板（折叠、chip、批量、搜索分页、覆盖名、启用开关） |
| `web/src/views/subscriptions.ts` | `SubscriptionsViewState`（跨重渲染保留展开状态）+ 接入面板 |
| `web/src/views/groups.ts` | 展开状态改用「已展开集合」，跨重渲染保留 |
| `web/src/app.ts` | 持有 `subscriptionsView` 并传给订阅页 |
| `worker/subscription/build.ts` | `loadNodesByKeys`（共享、含 display_name、分块、并行解密）+ `enabled` 过滤 |
| `worker/api.ts` | 新建订阅默认绑节点、`enabled` 透传、预览与 `/sub` 同源 |
| `worker/db.ts` | `setProfileNodes` 支持 `enabled` |
| `tests/profile-nodes.test.ts` | 6 项断链回归测试 |
| `tests/unit-web.test.ts` | +2 项面板可访问性与展开状态归属的守护测试 |

## 遗留

- 「节点绑定」面板的覆盖名是行内输入，没有批量编辑（subboost 的做法是弹窗里统一编辑）。
- 排序仍然按 `position` 自动生成（绑定时追加），没有拖拽调整顺序。
- 新建订阅默认绑定「全部 active 节点」，如果节点池很大（500+），新建订阅会立刻触发一次预生成（约 25–35ms）后返回。
