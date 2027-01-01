# 阶段 3 构建记录（无框架前端工作台）

## 产物

| 文件 | 职责 |
| --- | --- |
| `web/index.html` | 首屏同步主题脚本（防闪白/闪黑）+ `#app` 挂载点 |
| `web/src/theme.ts` | 主题读写、`THEME_INIT_SCRIPT`、meta theme-color |
| `web/src/api.ts` | 统一 API 客户端（`credentials: same-origin`、`cache: no-store`、401 统一登出、错误体解析、超时） |
| `web/src/app.ts` | 外壳：会话探测、页头、导航（桌面顶部 / 移动底栏互斥）、主题切换、hash 路由 |
| `web/src/types.ts` | 与 Worker API 对齐的前端类型 |
| `web/src/ui/dom.ts` | DOM 构造器 `el()`、内联 SVG 图标（无 innerHTML） |
| `web/src/ui/components.ts` | 按钮 / 异步按钮 / 图标按钮 / 提示条 / 徽标 / 空状态 / 开关 / 分段控件 / 对话框 / 字段 |
| `web/src/ui/toast.ts` | 全局 Toast（视口 `pointer-events: none`，卡片 `auto`） |
| `web/src/ui/format.ts` | 字节 / 时间 / 相对时间 / 流量占比 / 协议色 / 状态标签 |
| `web/src/ui/clipboard.ts` | 剪贴板（Clipboard API + 选区降级） |
| `web/src/views/login.ts` | 登录（内联 `role=alert` 报错） |
| `web/src/views/dashboard.ts` | 概览、协议/来源分布、订阅摘要、最近刷新、全部刷新 |
| `web/src/views/sources.ts` | 源 CRUD、单源刷新、删除级联确认 |
| `web/src/views/nodes.ts` | 搜索/状态/来源筛选、改名、手工导入、级联清理影响预览 |
| `web/src/views/subscriptions.ts` | 订阅 CRUD、加密设置、重置 Token、一键复制 5 种客户端链接 |
| `web/src/views/groups.ts` | 策略组折叠卡片、显式成员 / 过滤器 / 组间引用 |
| `web/src/views/preview.ts` | 生成配置预览（目标客户端 + 模板模式切换、复制、下载） |
| `web/src/style/theme.css` | 深浅双主题令牌（移植 subboost 设计令牌） |
| `web/src/style/app.css` | 全局样式与组件样式（含防回归约定） |
| `tests/unit-web.test.ts` | 前端守护测试（18 项） |

同时补齐的后端接口：

- `POST /api/nodes/rename` → 节点显示名（不影响身份与绑定），递增受影响 Profile 的 revision 并清缓存
- `POST /api/sources/refresh` → 立即刷新全部启用远端源（与 Cron 共用 `refreshOneSource`）
- 预览接口透传策略组的 `filter_json` → `filters`（此前硬编码 `{}`，过滤器不生效）

## 设计规范落地（对齐 subboost frontend-guidelines）

- **只用主题令牌**：颜色全部走 `var(--*)`，两套主题块同名令牌一一对应（守护测试校验对等性）。
- **前景刻度 6 档**：`fg / fg-80 / fg-70 / fg-60 / fg-45 / fg-35`，不出现 `fg-40` 这类中间值。
- **状态色成组**：`warning/danger/success` 各有 fg + bg + border 三件套，页面不手拼调色板。
- **承载文字只驱动 `opacity`**：所有入场动画都是 `fadeIn`，`fill-mode: backwards`（不用 `both`）。
- **hover 只过渡颜色**：`.card` 的 `transition` 不含 `box-shadow`。
- **常驻覆盖层**：页头与移动底栏用不透明 `--header-bg`，不做位移过渡。
- **移动端**：表单控件字号 `16px` 起步（`sm` 降回 13px）；主区域 `padding-bottom: 96px` 给底栏留位；`env(safe-area-inset-bottom)` 安全区；导航两套互斥（`top-nav` + `bottom-nav` 断点互斥）。
- **窄屏卡片**：列表项 `column → sm:row`，操作换行贴右；按钮 `white-space: nowrap`（防止被挤成竖排文字）。
- **可折叠策略组**：正文按需挂载、摘要行 `role=button + tabindex + aria-expanded + Enter/空格`、`aria-controls` 仅在展开时指向正文 id、状态徽标常驻折叠区外。
- **可访问性**：图标 `aria-hidden`，图标按钮带 `aria-label/title`，弹窗 `role=dialog aria-modal`、Escape 关闭、带标题。

## 实测（真实浏览器，Chromium 156 无头 + 真实 `wrangler dev` + D1）

用 puppeteer-core 驱动本地 `wrangler dev`（真实 workerd + WASM + D1 本地库），逐页截图并做交互冒烟：

| 项 | 结果 |
| --- | --- |
| 控制台错误 | **0**（深/浅两套主题 × 5 个页面 × 桌面/移动） |
| 登录 → 会话保持 | 通过（Cookie + 刷新后仍在） |
| 主题切换 | `light → dark` 立即生效并持久化 |
| 新增源弹窗 | `role=dialog aria-modal=true`，标题/按钮正确，Escape 关闭 |
| 复制订阅链接 | Toast「已复制 mihomo / Clash 链接」 |
| 级联清理预览 | 「将删除 1 个节点，并清理 2 处绑定」+ 受影响订阅 |
| 策略组折叠 | `aria-expanded` 切换、`aria-controls` 展开才出现、正文按需挂载 |
| 策略组弹窗 | 新建弹窗正常打开（修复前 header 被 `replaceChildren` 清掉） |
| 端到端订阅 | `/sub/<token>?target=mihomo` 输出正确 YAML（含 5 节点 + 策略组 + rules） |

截图实测发现并修复的 3 个真实缺陷：

1. **窄屏 badge 被拉伸成整行**（浅色移动端协议分布）：`.list-item` 在 `column` 下 `align-items: stretch`，badge 作为 flex item 被拉满 → 给 `.badge` 加 `align-self: flex-start; flex: 0 0 auto`，并把「badge + 计数」包进 `.row-wrap`。
2. **订阅卡片移动端按钮被挤成竖排 / 链接被裁切**：列表项改为 `column → sm:row`，按钮 `flex-wrap` + `nowrap`，链接块换 `.link-panel`（`word-break: break-all` + `max-height`）。
3. **策略组「新建」按钮消失**：`renderList()` 用 `host.replaceChildren()` 把 header 一起清了 → 拆出 `listHost`，header 常驻。

## 包体积

| 项 | 数值 | 上限 |
| --- | --- | --- |
| 首屏 JS gzip | **15.0 KiB** | 120 KiB |
| CSS gzip | 6.2 KiB | — |
| WASM gzip | 293.5 KiB | 600 KiB |
| Worker 包（未压缩） | 828.9 KiB | 2048 KiB |

## 门禁（本次实测输出）

```
$ bun run typecheck
$ tsc --noEmit -p tsconfig.json && bun run --cwd web typecheck   # 无输出

$ bun test              # 67 pass / 0 fail / 302 expect() calls
$ cargo test --locked   # 79 passed + 1 passed

$ bun run check:config
配置自检通过（26 项）

$ bun run check:bundle
✔ WASM gzip 体积：293.5 KiB / 上限 600.0 KiB
  /assets/index-*.js  15.0 KiB
✔ 首屏 JS gzip：15.0 KiB / 上限 120.0 KiB
✔ Worker 包体（未压缩）：828.9 KiB / 上限 2048.0 KiB
包体积校验通过
```

## 已知限制与后续

- 策略组拖拽排序未做（当前用 `position` 字段按创建顺序排列）；subboost 用 `@dnd-kit`，无框架版需要自己实现 Pointer Events 排序。
- 订阅卡片的「节点选择」目前是「订阅绑定全部节点」的形态（`PUT /api/profiles/:id/nodes` 接口已就绪，UI 只提供批量绑定/策略组管理，未做逐节点勾选面板）。
- `/s/:code` 短链仍未启用（当前等价 `/sub/:token`）。
- 500 节点在 workerd 的 parse+render 仍约 21–22ms，高于 Free 档 10ms CPU 预算（阶段 4 再做预生成优化）。
