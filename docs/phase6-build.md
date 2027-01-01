# 阶段 6：单管理员定位确认 · 清理死代码 · 补齐 UI 缺口

## 对三个问题的回答

### 1. 「只用做管理员就行，不是多用户」——现状符合

- 鉴权只有一条路径：Worker Secret 里的 `ADMIN_USERNAME` / `ADMIN_PASSWORD` + 会话 Cookie（HMAC 签名 + D1 `sessions` 表，7 天 TTL）
- 没有 `user_id` / `owner` / `tenant` / 角色表；D1 各表也没有归属字段
- 管理 API 全部 `requireAdmin`，订阅输出走 `token` / 短码 / 可选 `access_key`（这是订阅凭据，不是用户账号）
- 全站唯一的「多凭据」概念是 **一个订阅可以有 token + 短码 + 访问口令**，属于订阅级别的访问控制，不是多用户

没有需要改的地方。

### 2. 「新项目，不需要旧版本兼容」——清理了三处

| 清理 | 原因 |
| --- | --- |
| 删除 `settings` 表 | 从未被任何代码读写（原计划存全局配置，实际用 Worker vars/secrets）。空表会让人误以为功能已经实现 |
| 删除 `login_attempts` 表 | 登录限流改用 Workers 的 Rate Limiting 绑定（`RATE_LIMITER_AUTH`），该表从未被引用 |
| 删除 4 个从未被调用的导出 | `profileCacheKey`、`tokenHash`、`listProfileCaches`、`getGroup` |
| 删除 `Env` 上的 `[key: string]: unknown` | 只为早期「测试注入」留的宽松索引签名，掩盖类型错误 |

新增迁移 `0003_drop_unused.sql` 去掉两张空表；并加了 `tests/unit-migrations.test.ts` 守住这条线：
**迁移里建的表必须有代码引用（除非已被 DROP），且新迁移不能重建已 DROP 的表**。

注：`MASTER_KEY` 支持逗号分隔多把密钥是**运行期轮换能力**，不是版本兼容，保留。

### 3. 「功能和 UI 风格都做好了吗」——对照设计文档 3.1 继承清单逐项核对

逐项核对后，**有两项承诺了但没实现**，已补齐；其余都已落地。

| 继承清单项 | 状态 |
| --- | --- |
| 双主题两套同名令牌 | ✅ 已有（守护测试校验对等性） |
| 前景六档 / 状态成组 / 按钮表单分段开关令牌 | ✅ |
| `ProtocolBadge` 协议标识色（10 组色相） | ❌ → ✅ **本阶段补齐** |
| ConfirmDialog / Toaster | ✅ |
| `SortableList`（顺序可调） | 部分 → ✅ **本阶段补上下移**（见下） |
| 可折叠卡片（正文按需挂载、aria） | ✅ |
| 骨架屏 / EmptyState | ✅ |
| 动效红线（只驱动 opacity 等） | ✅ 守护测试约束 |
| 移动端（底栏、safe-area、16px 控件） | ✅ |
| 首屏主题脚本防闪烁 | ✅ |
| 解析容错 / 节点身份 / 命名模板 / userinfo | ✅（Rust 侧） |
| 安全（SSRF、重定向、限流、负缓存、恒定时间） | ✅ |
| 导入落地页 + 客户端深链 | ✅ |
| 响应头（Profile-Title / ETag / 304 等） | ✅ |
| 加密订阅（age / 口令 / encrypt_only） | ✅ |
| 策略组四类 + 参数 | ✅ |
| UI：概览卡、协议分布、源健康、订阅链接行 | ✅ |
| 二维码分享弹窗（保存二维码 / 打开链接 / 复制链接 / 安全提示） | ❌ → ✅ **本阶段补齐** |
| 移动端底栏、暗/亮切换 | ✅ |

## 本阶段新增

### 协议徽标配色（移植 subboost ProtocolBadge）

之前只有「primary / default」两档，所有协议一个颜色。现在按协议分配 11 组色相：

`ss/ssr` 蓝、`vmess` 紫、`vless` 绿、`trojan` 红、`anytls` 青绿、`hysteria2/hy2` 橙、`tuic` 蓝绿、
`socks4/5` 灰、`http/https` 琥珀、`ssh` 粉、`relay` 紫罗兰，未知回退灰。

颜色走两套主题令牌（`--proto-<tone>` / `--proto-<tone>-fg`），深浅主题各自定义；
组件侧 `protocolBadge(protocol)` 统一出口，节点池与仪表板的协议分布都改用它。

### 二维码分享弹窗

点订阅卡片的「分享」打开：二维码 + 链接 + 目标客户端下拉 + 「复制链接 / 打开链接 / 保存二维码」+ 安全提示。

- 二维码用 `qrcode-generator`（MIT，gzip 后约 11 KB）。**不自研 QR 编码器** —— Reed-Solomon 纠错、
  掩码选择、版本容量表细节极多，写错就是「看起来有码但扫不出来」
- 有短码时二维码指向短链（更短、码更稀疏、更好扫），没短码时指向订阅链接
- 二维码模块拆成 `qr.ts`（纯逻辑：矩阵 / SVG 字符串，无 DOM）与 `qr-dom.ts`（PNG data URL / `<svg>` 元素），
  因为根 `tsconfig.json` 不含 DOM lib，纯逻辑要能被集成测试直接引用
- 首屏 JS 从 16.6 KiB 增到 25.5 KiB gzip（上限 120 KiB）

### 节点绑定顺序可调

面板里已绑定节点的 chip 列表之前按 Map 插入顺序展示，而保存下去的是 `position`，两者可能不一致。
现在按 `position` 排序展示，并给每个 chip 加了「↑ / ↓」两个按钮（首尾禁用，键盘可达）。

## 实测

```
$ bun run typecheck        无输出
$ bun test                 96 pass / 0 fail / 424 expect() calls（9 个文件）
$ cargo test --locked      79 passed + 1 passed
$ bun run check:config     28 项通过
$ bun run check:bundle
  首屏 JS gzip：25.5 KiB / 上限 120.0 KiB
  WASM gzip：293.5 KiB / 上限 600.0 KiB
  Worker 包体：843.4 KiB / 上限 2048.0 KiB
$ bun run bench:500
  产物命中路径 5 次均值：3.9ms（首次 10.9ms）
  === 通过 ===
$ bunx wrangler deploy --dry-run
  Total Upload: 843.39 KiB / gzip: 332.43 KiB
```

浏览器实测（Chromium 无头 + 真实 `wrangler dev`）：

- 5 个页面全部正常，控制台错误 0
- 节点池 100 个协议徽标全部带 `proto-*` class，深浅主题配色均可读
- 分享弹窗：二维码可渲染（37×37 模块）、链接正确、4 个按钮齐全
- 绑定顺序 ↑/↓ 生效（HK 与 JP 互换后重新拉取仍是新顺序）
- 移动端 390×844 无横向溢出

新增测试：`tests/unit-qr.test.ts`（5 项，二维码结构/容量/留白）、
`tests/unit-migrations.test.ts`（3 项，迁移序号/空表/重建守卫）。

## 遗留

- 拖拽排序（Pointer Events）没做，用 ↑/↓ 按钮代替；`SortableList` 的触摸长按手势和键盘「空格拾起」未实现
- 二维码弹窗没做「age 加密链接」区块（订阅是 age 加密时，二维码仍指向明文 URL，客户端拿不到密文）
- 自定义分流规则 / 链式代理 / GeoIP 查询是设计文档 3.2 明确剔除的范围，不做
