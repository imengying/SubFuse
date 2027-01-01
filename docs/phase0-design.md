# SubFuse · 阶段 0 架构设计

> 服务端：Cloudflare Workers + D1 + Static Assets + Cache API
> 计算内核：Rust 2024 (`wasm32-unknown-unknown` + `wasm-bindgen`，纯计算无 I/O)
> 胶水/前端：Bun + TypeScript (`strict: true`)

---

## 1. 本机工具链实测

| 工具 | 实测结果 | 备注 |
| --- | --- | --- |
| `rustc` / `cargo` | 1.100.1 (2026-11-25) | 支持 `edition = "2024"` |
| `rustup target` | `wasm32-unknown-unknown` 已装 | 另装 `wasm32-wasip1`，不使用 |
| `cargo-clippy` | 已装（`~/.cargo/bin/cargo-clippy`） | 门禁 `clippy -- -D warnings` 可直接跑 |
| `wasm-bindgen` | 0.2.131 | CLI 已装（`~/.cargo/bin`） |
| `wasm-opt` | 134 (Binaryen) | 体积优化可用 |
| `bun` | 1.5.0 | CloudFuse 锁 1.4.5；SubFuse 以本机实测 1.5.0 为准 |
| `node` | v26.15.1 | 满足 CloudFuse `engines: >=26.13.0 <27` |
| `wrangler` | 全局命令**未安装** | 使用项目 devDependency；CloudFuse `node_modules` 实装 4.173.1（其 `package.json` 声明 4.176.0），SubFuse 将显式锁定一个版本并在 `bun run check:config` 校验 |
| `tsc` | 7.0.2（经 CloudFuse `node_modules`） | SubFuse 同样安装 `typescript@^7` |

### WASM ↔ Workers 胶水方式实测结论（已验证，非假设）

用最小 crate 做了三组探针：

1. `wasm-bindgen --target web` + 静态 `import wasmModule from './xxx_bg.wasm'` + 顶层 `initSync({ module: wasmModule })`：
   **wrangler 4.173.1 `deploy --dry-run` 打包成功，miniflare 5 下 `fetch` 返回 200，WASM 导出可正常调用。**
2. `wasm-bindgen --target bundler`（`import * as wasm from "./xxx.wasm"`）：
   打包成功但运行时失败：`TypeError: wasm.__wbindgen_start is not a function`。
   原因：workerd 的 wasm 模块导入值是 `WebAssembly.Module`，不是带导出的实例对象。
   **因此固定采用 `--target web` + `initSync({ module })`，不用 bundler 目标。**
3. wrangler 默认已识别 `.wasm` 为 `CompiledWasm` 模块，无需额外 `rules`；显式加 `rules = [{ type="CompiledWasm", globs=["**/*.wasm"] }]` 会触发 fallthrough 警告，**不配置该 rule**。

---

## 2. 从 `CloudFuse` 提取的工程规范清单（只取工程约束，不取业务）

| 项 | 规范 |
| --- | --- |
| Rust | 根 `Cargo.toml`；`edition = "2024"`；`crate-type = ["cdylib", "rlib"]`（rlib 供原生 `cargo test`）；release：`opt-level="z"`, `lto=true`, `codegen-units=1`, `panic="abort"`, `strip="debuginfo"`（不能 `strip=true`，否则 wasm-bindgen 读不到自定义段） |
| 工具链锁定 | `rust-toolchain.toml`：`channel="stable"`, `profile="minimal"`, `components=["clippy"]`, `targets=["wasm32-unknown-unknown"]` |
| 包管理 | `package.json`：`"type": "module"`, `packageManager`, `engines.node/bun`；脚本命名 `build:wasm` / `build:web` / `build:worker` / `dev` / `deploy` / `test` / `check` / `lint` / `db:migrate:local` / `db:migrate:remote` |
| Wrangler | `main` 指向构建产物；`compatibility_date` 有效且 ≤ 今天；`placement.mode = "smart"`；**不写 `database_id`**（按 `database_name` 自动绑定，部署脚本 `d1 create` + `migrations apply`）；`workers_dev = false`、`preview_urls = false`；`observability.logs.enabled = true` 且 `invocation_logs = false`；密钥不进仓库、也不在 `wrangler.toml` 声明 `secrets.required`，避免首次发布被阻断 |
| Static Assets | `[assets] directory = "./web/dist"`, `binding = "ASSETS"`, `not_found_handling = "single-page-application"`, `run_worker_first` 只列 Worker 必须处理的路径 |
| 配置自检 | `scripts/check-config.ts`：校验 package/Cargo/wrangler 三方一致 + 硬约束（edition 2024、绑定名、目录、兼容日期、无禁止依赖） |
| 全部门禁 | `cargo test` + `cargo clippy --target wasm32-unknown-unknown -- -D warnings` + `tsc --noEmit` + `bun test` + `bun run check:config` + `check-bundle.ts` |
| 包体积闸门 | `scripts/check-bundle.ts`：WASM 原始/gzip、首屏 JS gzip、`wrangler deploy --dry-run` 包体，超限直接失败（SubFuse 上限更严，见 §4） |
| 部署脚本 | `scripts/deploy.ts`：幂等 `d1 create`（已存在跳过）→ `d1 migrations apply --remote` → `wrangler deploy`，部署后提示未配置的 Secret |
| Cron | 用 `[triggers] crons` 做上游定时刷新 |
| 部署后密钥 | 通过 Dashboard Secret / `wrangler secret put` 配置，缺失时接口 fail-closed 返回 503 |

---

## 3. 从 `subboost-worker-lite` 的继承与剔除

### 3.1 继承（保留体验与边界逻辑）

**设计令牌（`theme.css`）** — 双主题两套同名令牌，缺一不可：

- 表面：`--page`、`--surface`、`--surface-raised`、`--surface-popover`、`--card-border`、`--card-border-hover`、`--surface-shadow`、`--card-shadow-hover`
- 前景六档：`--fg`、`--fg-80`、`--fg-70`、`--fg-60`、`--fg-45`、`--fg-35`
- 透明前景填充：`--ink` + `bg-ink/5` / `border-ink/10`
- 常驻层：`--header-bg`（不透明实心，深色 `#000`，浅色 `#fff`）、`--overlay`、`--focus-ring`
- 状态成组令牌：`--warning-note-{fg,bg,border}` / `--danger-note-*` / `--success-note-*`（组件用 `InlineNote tone`，页面禁止手拼琥珀/红色）
- 按钮/表单/分段/开关：`--btn-primary-*`、`--btn-danger-*`、`--btn-outline-*`、`--field-*`、`--selected-*`、`--seg-*`、`--tab-*`、`--switch-*`
- 字号刻度：`--text-2xs` = 0.6875rem / 1rem 行高（禁止 `text-[11px]` 这类任意值）
- 品牌主色：深色 `#6366f1`（indigo 系），浅色 `#2563eb`（blue 系），两套两主题块同时定义
- 亮色重映射规则：浅色下 50→900、100/200→800、300/400→700，绿/蓝/紫 500→700；深色块写回原值

**交互组件与动效约束**：

- `ProtocolBadge`：协议标识色（ss 蓝、vmess 紫、vless 绿、trojan 红、anytls teal、hysteria2 橙、tuic 青、socks 灰、http 琥珀、ssh 粉、relay 紫，未知回退 slate）
- `ConfirmDialogHost` + `confirmDialog(options): Promise<boolean>`（全局确认框，不用 `window.confirm`）
- `Toaster` / `useToast`（`z-100` `fixed`，容器 `pointer-events-none`、卡片 `pointer-events-auto`）
- `SortableList`（拖拽+键盘：空格拾起、方向键移动、空格放下、Esc 取消；触摸长按 220ms；手柄在卡片内）
- 可折叠卡片：正文按需挂载（收起不渲染 DOM）、摘要行结构开合不变、`aria-expanded`、`DisclosureChevron`
- 骨架屏 `.skeleton` + `animate-shimmer`；`EmptyState`（虚线框 + 下一步文案）
- 动效红线：承载文字只驱动 `opacity`；`fill-mode: backwards`；常驻层不做位移；`box-shadow` 不进 `transition`；不用 View Transitions；`prefers-reduced-motion` 降级
- 移动端：`sm` 断点为主；卡片头 `flex-col sm:flex-row`；固定底栏 + 主区域 `pb-28`；`env(safe-area-inset-*)`；长串 `break-words`；表单控件 `text-base sm:text-sm`（防 iOS 缩放）；可点区域 ≥44px
- 主题：`theme-init` 外链脚本在 CSS 前同步执行，`localStorage` + `prefers-color-scheme`，写 `data-theme` 与 `colorScheme`，防闪烁

**功能与边界逻辑**：

- 解析容错：缺 padding / URL-safe Base64、未编码 `#` 备注、字符串端口、BOM/异常空格、`vless://uuid@host:port?...#name`、`vmess://base64`、`ss://` 两种形态（SIP002 与 legacy）、hy2 的 `insecure=1`/`obfs`、`tls`/`sni`/`alpn`/`fp` 的规范化；单条畸形记 warning 不中断整份
- 节点身份：稳定主指纹、Reality 轮换字段（`short-id`、`spider-x`、`sni`/`servername`）**不进指纹**（防每次刷新全量换 key），`public-key` 进
- 命名模板变量：`{name}`、`{protocol}`、`{ip}`、`{domain}`、`{server}`、`{port}`、`{sourceName}`、`{flag}`、`{region}`、`{regionCode}`、`{index}`（`{index:2}` 左补零），长度上限 200/120
- `Subscription-Userinfo` 解析与规范化（秒/毫秒 expire 归一、日期型 expire、非法流量快照过滤）
- 安全：`validatePublicHttpUrl`（IPv4/IPv6 CIDR 拦截、私网/回环/元数据/保留段、数字 IPv4 字面量、IPv6 映射）、重定向逐跳复验、整链共享超时与字节预算（默认 3 跳 / 10MB）、限流（API 60/60s、鉴权失败 5/60s、订阅 IP 120/60s + 凭据 30/60s）、404/503 负缓存 60s、恒定时间比较
- 导入：`/import/:token` 无脚本落地页（`escapeHtml` 防反射 XSS，深链转义 `&`）、按 UA 区分浏览器落页/客户端 302、客户端深链（Clash `clash://install-config?url=`、Mihomo `mihomo://install-config?url=&name=`、Shadowrocket `shadowrocket://add/sub://<标准base64>?remark=`、sing-box `sing-box://import-remote-profile?url=#name`、v2rayNG `v2rayng://install-sub?url=`）
- 响应头：`Profile-Title`、`Profile-Update-Interval`（小时，≥1）、`Content-Disposition`（`filename*=UTF-8''...`）、`Subscription-Userinfo`、`X-Robots-Tag: noindex`、`ETag`/`If-None-Match`→304、`cache-control: no-cache`
- 加密订阅：每 Profile 独立 token + 可选口令校验、`age` X25519/口令密文输出、`AGE_ONLY` 等价语义（profile `encrypt_only`）
- 策略组类型：`select` / `url-test` / `fallback` / `load-balance`，`test-url`/`interval`/`lazy`/`strategy`
- UI：概览统计卡、协议分布条、源健康列表、订阅链接行（二维码/复制/编辑/刷新/删除）、移动端底栏导航、二维码分享弹窗（保存二维码/打开链接/复制链接/安全提示）、暗/亮切换

### 3.2 剔除（绝不实现）

- 服务器监控与流量统计节点：`monitor-traffic-nodes.ts`、`metrics.ts`、监控源类型、改名变量 `monitor*` 及对应接口/UI
- Vercel Demo：`vercel.json`、`scripts/build-vercel-demo.cjs`、`worker/ui/src/demo/*`、演示模式构建常量
- 上游版本检查：`update-check.ts`、`latest-version.ts`、`version-badge` / 更新日志弹窗
- KV 存储与 `packages/server-core` 多运行时抽象（`store.ts`、`repository.ts` 等），全部改为 D1 + 类型化仓储
- TS 手写密码学原语：`age.ts` / `chacha20.ts` / `poly1305.ts` / `x25519.ts` / `hkdf.ts` / `bech32.ts` / `age-armor.ts`；age 输出改 Rust 成熟 crate，D1 静态加密改 WebCrypto AES-256-GCM（HKDF 派生）
- 重型前端依赖：React、Radix、Tailwind、Motion、`@dnd-kit/*`、`lucide-react`（改为无框架 TS + 手写 CSS + 内联 SVG 图标 + 指针事件排序）
- `nodejs_compat` flag（不需要 Node 兼容）
- 规则库/自定义分流规则/链式代理/GeoIP 在线查询/定时刷新状态页等与本次需求无关的扩展面

---

## 4. 目录结构和关键配置规划

```text
SubFuse/
├── Cargo.toml                  # crate "subfuse"，edition 2024，cdylib+rlib
├── rust-toolchain.toml
├── package.json
├── tsconfig.json               # scripts/tests 的 Node 侧（web/ 单独 tsconfig）
├── .node-version
├── .dev.vars.example
├── wrangler.toml
├── migrations/
│   └── 0001_init.sql
├── src/                        # Rust WASM 内核（纯计算，无 I/O）
│   ├── lib.rs                  # #[wasm_bindgen] 导出，仅 4 个入口
│   ├── ir.rs                   # NodeIR 强类型 + serde
│   ├── parse/
│   │   ├── mod.rs              # 格式嗅探 + 整批编排
│   │   ├── preprocess.rs       # BOM/换行/Base64（宽松）/去空白
│   │   ├── yaml.rs             # 手写 Clash YAML 子集解析（无正则、无 serde_yaml）
│   │   ├── uri.rs              # 分享链接解析（vless/vmess/trojan/ss/hy2/anytls/socks/http）
│   │   ├── wireguard.rs
│   │   └── normalize.rs        # 容错清洗 + 告警收集
│   ├── identity.rs             # node_key / content_hash / credential_id / transport_identity
│   ├── resolve.rs              # 合并、确定性消歧、命名模板、能力过滤、策略组解析、空组兜底
│   ├── render/
│   │   ├── mihomo.rs           # 确定性手写 YAML 序列化（full / nodes）
│   │   ├── singbox.rs          # 1.11 / 1.12+ JSON
│   │   ├── uri.rs              # 分享链接 + Base64
│   │   ├── surge.rs
│   │   └── loon.rs
│   └── age.rs                  # age v1 封装（x25519 / scrypt passphrase，随机熵由 JS 注入）
├── src-ts/                     # （放到 src 之外的 TS Worker 层；见下）
│   ├── worker.ts               # fetch 入口：/api /sub /import /s
│   ├── router.ts
│   ├── auth.ts                 # 管理员鉴权 + 登录限流 + 恒定时间比较
│   ├── crypto.ts               # WebCrypto AES-256-GCM + HKDF + 版本前缀 v1:
│   ├── ssrf.ts                 # SSRF 校验（移植边界用例）
│   ├── safe-fetch.ts           # 逐跳复验 + 超时/字节预算
│   ├── rate-limit.ts
│   ├── db/
│   │   ├── schema.ts           # 行类型
│   │   ├── sources.ts
│   │   ├── nodes.ts            # 刷新 upsert、stale 标记、继承
│   │   ├── profiles.ts         # 含 db.batch 级联清理
│   │   └── cache.ts            # Cache API 读写/失效
│   ├── subscription/
│   │   ├── headers.ts
│   │   ├── import-targets.ts
│   │   ├── import-landing.ts
│   │   └── ua.ts               # UA → target 识别
│   └── wasm/
│       ├── glue.ts             # initSync({ module }) 同步初始化 + 4 个调用封装
│       └── pkg/                # build:wasm 产物（subfuse.js/.d.ts/_bg.wasm，gitignored）
├── scripts/
│   ├── build-wasm.sh           # cargo build release → wasm-bindgen --target web → wasm-opt -Oz
│   ├── build-worker.sh         # bun build 或 wrangler dry-run 产物校验
│   ├── check-config.ts
│   ├── check-bundle.ts         # WASM gzip ≤ 600KB、首屏 JS、Worker 总包
│   └── deploy.ts
├── web/                        # 前端（Vite + TS，无框架）
│   ├── index.html
│   ├── package.json
│   ├── tsconfig.json
│   ├── vite.config.ts
│   ├── public/_headers
│   └── src/
│       ├── main.ts
│       ├── theme-init.ts       # 防闪烁首屏主题
│       ├── style/theme.css     # 双主题令牌（移植自 subboost）
│       ├── style/app.css
│       ├── ui/                 # button/card/dialog/confirm/toast/note/badge/sortable/qr…
│       ├── views/              # login/dashboard/sources/nodes/profiles/preview
│       └── api.ts
├── tests/                      # Miniflare + D1 集成测试、SSRF/加密/级联用例
└── docs/
```

> 说明：上图中 TS Worker 放在 `src-ts/` 只是为了和 Rust `src/` 并列；最终落地用 `worker/` 目录更清晰（`main = "build/worker/index.js"` 或直接 `worker/index.ts`，wrangler 自动打包 TS）。**决定：TS Worker 目录为 `worker/`，Rust 为 `src/`（根 crate）。**

### `package.json`（规划）

```jsonc
{
  "name": "subfuse",
  "private": true,
  "type": "module",
  "packageManager": "bun@1.5.0",
  "engines": { "node": ">=26.13.0 <27", "bun": ">=1.5" },
  "scripts": {
    "build:wasm": "bash scripts/build-wasm.sh",
    "build:web": "bun run --cwd web build",
    "build:worker": "bun run build:wasm && bash scripts/build-worker.sh",
    "build": "bun run build:wasm && bun run build:web && bun run build:worker",
    "dev": "bun run build:web && bun run build:worker && bunx wrangler dev",
    "dev:web": "bun run --cwd web dev",
    "deploy": "bun run scripts/deploy.ts",
    "db:migrate:local": "bunx wrangler d1 migrations apply DB --local",
    "db:migrate:remote": "bunx wrangler d1 migrations apply DB --remote",
    "check": "cargo check --target wasm32-unknown-unknown",
    "lint": "cargo clippy --target wasm32-unknown-unknown --locked -- -D warnings",
    "typecheck": "tsc --noEmit -p tsconfig.json && bun run --cwd web typecheck",
    "test:rust": "cargo test --locked",
    "test:worker": "bun test tests/",
    "test": "bun run test:rust && bun run typecheck && bun run test:worker && bun run check:config",
    "check:config": "bun run scripts/check-config.ts",
    "check:bundle": "bun run scripts/check-bundle.ts"
  },
  "devDependencies": {
    "@cloudflare/workers-types": "^5",
    "@types/bun": "^1.5",
    "miniflare": "^5",
    "typescript": "^7",
    "wrangler": "4.173.1"
  }
}
```

### `wrangler.toml`（规划）

```toml
name = "subfuse"
main = "build/worker/index.js"          # build:worker 产物（TS 已由 wrangler/esbuild 打包）
compatibility_date = "2026-10-01"
compatibility_flags = ["global_fetch_strictly_public", "no_nodejs_global_timers"]
workers_dev = false
preview_urls = false

[placement]
mode = "smart"

[[d1_databases]]
binding = "DB"
database_name = "subfuse"
migrations_dir = "migrations"

[assets]
directory = "./web/dist"
binding = "ASSETS"
not_found_handling = "single-page-application"
run_worker_first = ["/api/*", "/sub/*", "/import/*", "/s/*"]

[[ratelimits]]
name = "RATE_LIMITER"
namespace_id = "2001"
simple = { limit = 60, period = 60 }

[[ratelimits]]
name = "RATE_LIMITER_AUTH"
namespace_id = "2002"
simple = { limit = 5, period = 60 }

[triggers]
crons = ["0 */6 * * *"]

[observability.logs]
enabled = true
invocation_logs = false
head_sampling_rate = 1
```

- 不写 `database_id`；`scripts/deploy.ts` 幂等 `d1 create subfuse` + `migrations apply --remote`。
- 不写 `rules`（默认识别 `.wasm`）；不写 `vars`/`secrets.required`。
- 运行时 Secret：`MASTER_KEY`（32B）、`ADMIN_PASSWORD`、`ADMIN_TOKEN`（管理 API Bearer，可后续改为仅密码登录）。
- 包体积闸门：WASM gzip ≤ **600 KB**（红线，目标 < 400 KB）；Worker 总包 gzip ≤ 2 MiB（平台 3 MiB 红线留余量）；首屏 JS gzip ≤ 120 KB。

---

## 5. D1 DDL（`migrations/0001_init.sql`）

```sql
-- SubFuse · D1 初始结构
-- 约定：时间戳为 Unix 毫秒 INTEGER；布尔为 INTEGER 0/1；敏感字段一律 `*_enc`（WebCrypto AES-256-GCM，格式 v1:<kid>:<b64url>）
PRAGMA foreign_keys = ON;

-- ---------------------------------------------------------------------------
CREATE TABLE settings (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

-- ---------------------------------------------------------------------------
-- sources：上游订阅源（remote）或手工节点源（manual）
CREATE TABLE sources (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  name      TEXT NOT NULL,
  kind      TEXT NOT NULL CHECK (kind IN ('remote', 'manual')),
  url_enc   TEXT,                                  -- remote：加密的上游 URL；manual：NULL
  enabled   INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  sort_order INTEGER NOT NULL DEFAULT 0,
  fetch_interval_minutes INTEGER NOT NULL DEFAULT 720,
  user_agent TEXT,
  last_refresh_at  INTEGER,
  last_success_at  INTEGER,
  last_error       TEXT,
  last_warnings_json TEXT NOT NULL DEFAULT '[]',   -- 最近一次解析告警 [{line, code, message}]
  userinfo_upload   INTEGER,
  userinfo_download INTEGER,
  userinfo_total    INTEGER,
  userinfo_expire   INTEGER,                       -- 秒
  node_count  INTEGER NOT NULL DEFAULT 0,
  stale_count INTEGER NOT NULL DEFAULT 0,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);
CREATE INDEX idx_sources_order ON sources (sort_order, id);

-- ---------------------------------------------------------------------------
-- nodes：节点池（单源内按 node_key 唯一）
-- 非敏感字段落列供筛选；完整 NodeIR 与凭据分别加密存储。
CREATE TABLE nodes (
  node_key           TEXT PRIMARY KEY,             -- n_<sha256 16B hex>
  source_id          INTEGER NOT NULL REFERENCES sources (id) ON DELETE CASCADE,
  protocol           TEXT NOT NULL,
  server             TEXT NOT NULL,
  port               INTEGER NOT NULL,
  credential_id      TEXT NOT NULL,                -- 凭据指纹（不可逆）
  transport_identity TEXT NOT NULL,                -- 传输身份指纹
  content_hash       TEXT NOT NULL,                -- 规范化内容哈希
  name               TEXT NOT NULL,                -- 上游原始名
  display_name       TEXT,                         -- 源内显示名（可改名，不参与身份）
  status             TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'stale', 'disabled')),
  refresh_state      TEXT NOT NULL DEFAULT 'stable'
    CHECK (refresh_state IN ('stable', 'updated')), -- updated = 主指纹变动但原名继承
  ir_enc             TEXT NOT NULL,                -- 加密的 NodeIR JSON（不含凭据字段）
  cred_enc           TEXT NOT NULL,                -- 加密的凭据 JSON
  parse_warning      TEXT,
  first_seen_at      INTEGER NOT NULL,
  last_seen_at       INTEGER NOT NULL,
  updated_at         INTEGER NOT NULL
);
CREATE INDEX idx_nodes_source      ON nodes (source_id, status);
CREATE INDEX idx_nodes_content     ON nodes (source_id, content_hash);
CREATE INDEX idx_nodes_status      ON nodes (status);
CREATE INDEX idx_nodes_server      ON nodes (server);

-- ---------------------------------------------------------------------------
-- source_node_aliases：单源内 原始名 → 最近已知 node_key
-- 用于「主指纹变化但原名精确一致」时继承订阅与策略组绑定
CREATE TABLE source_node_aliases (
  source_id   INTEGER NOT NULL REFERENCES sources (id) ON DELETE CASCADE,
  origin_name TEXT    NOT NULL,
  node_key    TEXT    NOT NULL,
  updated_at  INTEGER NOT NULL,
  PRIMARY KEY (source_id, origin_name)
);
CREATE INDEX idx_aliases_node ON source_node_aliases (node_key);

-- ---------------------------------------------------------------------------
-- profiles：输出订阅（多输出，各自独立 Token）
CREATE TABLE profiles (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  name          TEXT NOT NULL,
  token_hash    TEXT NOT NULL UNIQUE,              -- sha256(token)，用于查询
  token_enc     TEXT NOT NULL,                     -- 加密保存 Token 供管理端展示
  enabled       INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  template_mode TEXT NOT NULL DEFAULT 'full'
    CHECK (template_mode IN ('full', 'nodes')),
  default_target TEXT NOT NULL DEFAULT 'mihomo'
    CHECK (default_target IN ('mihomo', 'singbox', 'uri', 'surge', 'loon')),
  name_template TEXT,                              -- 可选命名模板
  encrypt_mode  TEXT NOT NULL DEFAULT 'none'
    CHECK (encrypt_mode IN ('none', 'age_x25519', 'age_passphrase')),
  encrypt_only  INTEGER NOT NULL DEFAULT 0 CHECK (encrypt_only IN (0, 1)),
  age_recipient TEXT,                              -- age1… 公钥（非秘密）
  passphrase_enc TEXT,                             -- 加密保存的 age 口令或访问口令
  access_key_hash TEXT,                            -- 可选访问口令 sha256（查询 ?key= 校验）
  userinfo_strategy TEXT NOT NULL DEFAULT 'passthrough'
    CHECK (userinfo_strategy IN ('none', 'aggregate', 'passthrough')),
  revision      INTEGER NOT NULL DEFAULT 1,        -- 任何节点/分组变化 +1，用于 Cache key
  sort_order    INTEGER NOT NULL DEFAULT 0,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
);
CREATE INDEX idx_profiles_enabled ON profiles (enabled);

-- ---------------------------------------------------------------------------
-- profile_nodes：单选合并结果（有序、可改名）
CREATE TABLE profile_nodes (
  profile_id    INTEGER NOT NULL REFERENCES profiles (id) ON DELETE CASCADE,
  node_key      TEXT    NOT NULL REFERENCES nodes (node_key) ON DELETE CASCADE,
  position      INTEGER NOT NULL,
  name_override TEXT,
  enabled       INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  added_at      INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  PRIMARY KEY (profile_id, node_key)
);
CREATE INDEX idx_profile_nodes_node ON profile_nodes (node_key, profile_id);

-- ---------------------------------------------------------------------------
-- proxy_groups：Profile 内策略组
CREATE TABLE proxy_groups (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  profile_id  INTEGER NOT NULL REFERENCES profiles (id) ON DELETE CASCADE,
  name        TEXT    NOT NULL,
  type        TEXT    NOT NULL
    CHECK (type IN ('select', 'url-test', 'fallback', 'load-balance')),
  position    INTEGER NOT NULL,
  test_url    TEXT,
  interval_seconds INTEGER,
  strategy    TEXT CHECK (strategy IS NULL OR strategy IN ('consistent-hashing', 'round-robin')),
  lazy        INTEGER NOT NULL DEFAULT 0 CHECK (lazy IN (0, 1)),
  filter_json TEXT    NOT NULL DEFAULT '{}',       -- {"sources":[], "regions":[], "include":[], "exclude":[]}
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  UNIQUE (profile_id, name)
);
CREATE INDEX idx_proxy_groups_profile ON proxy_groups (profile_id, position);

-- 显式绑定节点（级联清理的关键表）
CREATE TABLE proxy_group_nodes (
  group_id INTEGER NOT NULL REFERENCES proxy_groups (id) ON DELETE CASCADE,
  node_key TEXT    NOT NULL REFERENCES nodes (node_key) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  PRIMARY KEY (group_id, node_key)
);
CREATE INDEX idx_group_nodes_node ON proxy_group_nodes (node_key, group_id);

-- 组间引用（顺序编排）
CREATE TABLE proxy_group_refs (
  group_id        INTEGER NOT NULL REFERENCES proxy_groups (id) ON DELETE CASCADE,
  target_group_id INTEGER NOT NULL REFERENCES proxy_groups (id) ON DELETE CASCADE,
  position        INTEGER NOT NULL,
  PRIMARY KEY (group_id, target_group_id),
  CHECK (group_id <> target_group_id)
);
CREATE INDEX idx_group_refs_target ON proxy_group_refs (target_group_id);

-- ---------------------------------------------------------------------------
-- refresh_runs：每次源刷新记录
CREATE TABLE refresh_runs (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  source_id   INTEGER REFERENCES sources (id) ON DELETE SET NULL,
  started_at  INTEGER NOT NULL,
  finished_at INTEGER,
  ok          INTEGER NOT NULL DEFAULT 0 CHECK (ok IN (0, 1)),
  added       INTEGER NOT NULL DEFAULT 0,
  updated     INTEGER NOT NULL DEFAULT 0,
  staled      INTEGER NOT NULL DEFAULT 0,
  restored    INTEGER NOT NULL DEFAULT 0,
  warnings    INTEGER NOT NULL DEFAULT 0,
  error       TEXT
);
CREATE INDEX idx_refresh_runs_source ON refresh_runs (source_id, started_at DESC);

-- ---------------------------------------------------------------------------
-- profile_cache_keys：已写入 Cache API 的 key（用于精确失效；Cache API 无通配删除）
CREATE TABLE profile_cache_keys (
  cache_key  TEXT PRIMARY KEY,
  profile_id INTEGER NOT NULL REFERENCES profiles (id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_profile_cache_keys_profile ON profile_cache_keys (profile_id);

-- ---------------------------------------------------------------------------
-- sessions / login_attempts
CREATE TABLE sessions (
  sid          TEXT PRIMARY KEY,
  ip           TEXT NOT NULL DEFAULT '',
  ua           TEXT NOT NULL DEFAULT '',
  created_at   INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  expires_at   INTEGER NOT NULL
);
CREATE INDEX idx_sessions_expires ON sessions (expires_at);

CREATE TABLE login_attempts (
  bucket     TEXT PRIMARY KEY,                     -- 例：ip:1.2.3.4
  attempts   INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX idx_login_attempts_expires ON login_attempts (expires_at);

INSERT INTO settings (key, value, updated_at) VALUES
  ('version', '1', CAST(strftime('%s','now') AS INTEGER) * 1000);
```

### 级联清理事务设计（`db.batch`）

1. **预览接口** `POST /api/impact`（只读）：入参 `{ action: 'delete'|'disable'|'purge_stale'|'source_disable'|'source_delete', node_keys?, source_id? }`。三条查询：
   - 受影响 Profile：`SELECT DISTINCT p.id, p.name FROM profile_nodes pn JOIN profiles p ... WHERE pn.node_key IN (...)`
   - 受影响策略组与成员数：`SELECT g.id, g.name, g.profile_id, COUNT(gn.node_key) ...`
   - 清理后变空的组：`SELECT group_id FROM proxy_group_nodes WHERE node_key IN (...) GROUP BY group_id HAVING COUNT(*) <= ?`（按每节点计实际剩余）
   返回 `{ profiles:[{id,name,removed_nodes,emptied_groups}], groups:[...], removed_bindings, will_delete_nodes }`。
2. **执行**：先用同一组查询拿到 `affected_profile_ids`、`affected_cache_keys`，然后在**单个 `db.batch([...])`**（D1 以事务执行）中：
   1. `DELETE FROM proxy_group_nodes WHERE node_key IN (...)`
   2. `DELETE FROM profile_nodes WHERE node_key IN (...)`
   3. 按动作写节点：delete → `DELETE FROM nodes WHERE node_key IN (...)`；disable → `UPDATE nodes SET status='disabled', updated_at=? WHERE node_key IN (...)`；purge_stale → `DELETE FROM nodes WHERE status='stale' AND node_key IN (...)`；source_disable → `UPDATE nodes SET status='disabled' WHERE source_id=? AND ...`（source_delete 走 `DELETE FROM sources` 由 FK 级联，但仍显式清理绑定以计数）
   4. `DELETE FROM source_node_aliases WHERE node_key IN (...)`（仅 delete）
   5. `UPDATE profiles SET revision = revision + 1, updated_at = ? WHERE id IN (...)`
   6. `DELETE FROM profile_cache_keys WHERE profile_id IN (...)`
   7. `UPDATE sources SET node_count=?, stale_count=?, updated_at=? WHERE id=?`（如涉及）
3. **事务后**：遍历拿到的 `cache_keys` 调 `caches.default.delete(key)`；同时新请求的 Cache key 含 `r<revision>`，旧 key 即使删失败也立即不可达。
4. **新 key 立刻失效**：同一请求内 `cache.put` 前先 `cache.delete` 对应新 key。
5. **空组兜底**（生成期，WASM `resolve`）：解析后某组 `proxies` 为空 → 若被其它组引用，从引用方移除；若是顶层组，自动写入 `DIRECT`（或 `REJECT` 按组类型），并返回 `warnings`；全组为空时退化为单组 `select [DIRECT]`，保证客户端零报错。
6. **刷新时的指纹继承**（同一 `db.batch`）：新节点 `(source_id, origin_name)` 命中 `source_node_aliases` 但 `node_key` 变化：
   - `UPDATE profile_nodes SET node_key = new WHERE node_key = old`（先判重，冲突则删旧行）
   - `UPDATE proxy_group_nodes SET node_key = new WHERE node_key = old`
   - `UPDATE nodes SET status='stale' WHERE node_key = old`；新节点 `refresh_state='updated'`
   - 同样递增受影响 Profile `revision` 并清缓存。

---

## 6. JS ↔ Rust WASM 边界契约

只暴露 4 个入口，全部「一进一出」紧凑 JSON，禁止逐节点调用：

| 导出函数 | 作用 | 调用频次 |
| --- | --- | --- |
| `parse_sources(req: &str) -> String` | 整批源的格式嗅探、容错解析、清洗、计算身份 | 每次刷新一次 |
| `plan_profile(req: &str) -> String` | 合并、消歧、命名、能力过滤、策略组解析、空组兜底（结构化预览） | 管理端预览一次 |
| `render_profile(req: &str) -> String` | 同 `plan_profile` 后按客户端序列化输出 + 诊断 | `/sub` 命中 MISS 一次 |
| `age_encrypt(req: &str) -> String` | age v1 密文（x25519 多收件人 / passphrase），随机熵由 JS 传入 | 加密输出请求一次 |

所有入口均 `#[wasm_bindgen] pub fn ... (req: &str) -> String`，内部 `serde_json` 反序列化；致命错误返回 `{"ok":false,"error":{"code":…,"message":…}}`，单节点畸形只进 `warnings`。

### 6.1 `NodeIR`（强类型，serde 字段蛇形）

公共：`name, protocol, server, port` + 协议字段 + `transport{network, sni, alpn, fingerprint, skip_cert_verify, reality{public_key, short_id}, ech{...}, ws{path, headers, early_data}, grpc{service_name}, h2{host, path}, http{method, path, headers}, xhttp{path, host, mode, ...}}` + `udp, tfo, extra`。协议专有：`uuid`（vless/vmess）、`password`（trojan/ss/hy2/anytls/tuic）、`cipher`、`alter_id`、`flow`、`obfs`、`obfs_password`、`up/down`、`congestion`、`udp_relay_mode`、`plugin/plugin_opts`、`username`、`wireguard{private_key, public_key, preshared_key, addresses, mtu, peers}`。

### 6.2 请求/响应结构

- `parse_sources`：
  - 入：`{ "sources":[ {"source_id":1, "name":"机场A", "kind":"remote", "format_hint":null, "content":"…"} ] }`
  - 出：`{ "results":[ {"source_id":1, "nodes":[NodeIR + {node_key, content_hash, credential_id, transport_identity, origin_name}], "warnings":[{"line":0,"code":"…","message":"…"}], "stats":{"total":n,"parsed":n,"failed":n}, "userinfo"? } ] }`
- `plan_profile` / `render_profile`：
  - 入：
    ```json
    {
      "profile": {"name":"…","mode":"full","target":"mihomo","sb_ver":"1.12","name_template":null,"userinfo_strategy":"passthrough"},
      "nodes": [{"node_key":"…","ir":{…},"name":"…"}, …],
      "selections": [{"node_key":"…","position":0,"name_override":"…"}],
      "groups": [{"id":1,"name":"🚀 节点选择","type":"select","position":0,"test_url":"…","interval":300,"strategy":null,"lazy":false,"filters":{"sources":[],"regions":[],"include":[],"exclude":[]},"members":["node_key"],"refs":[2]}]
    }
    ```
  - 出（render）：`{ "ok":true, "content_type":"text/yaml; charset=utf-8", "content":"…", "stats":{"nodes":n,"groups":m}, "filtered":[{"node_key":"…","reason":"unsupported_reality"}], "warnings":[…] }`
  - 出（plan）：同上但不含 `content`，含 `groups_resolved:[{name,type,proxies:[…]}], diagnostics`。
- `age_encrypt`：
  - 入：`{ "mode":"x25519"|"passphrase", "recipients":["age1…"], "passphrase":"…", "data":"<utf8 或 base64>", "encoding":"utf8"|"base64", "armor":false, "entropy":"<base64 32+ bytes from WebCrypto>" }`
  - 出：`{ "ok":true, "ciphertext":"<base64 或 armored 文本>" }`

### 6.3 节点指纹算法

```text
credential_id = sha256hex(
    protocol ∈ {vless,vmess}          → uuid
    protocol ∈ {trojan,ss,hy2,anytls} → password (+ cipher for ss)
    protocol == tuic                   → uuid + ":" + password
    protocol == wireguard             → private_key
    protocol ∈ {socks5,http}          → username + ":" + password
)[..16]

transport_identity = sha256hex(canonical(
    network | path | host | grpc.service_name | h2.host | http.path
    | flow | reality.public_key | client_fingerprint
))[..16]
    # 剔除 Reality 轮换字段：reality.short_id、spider-x、以及 Reality 节点的 sni/servername

node_key = "n_" + sha256hex(
    source_id | protocol | lowercase(server) | port | credential_id | transport_identity
)[..32]

content_hash = sha256hex(canonical_json(NodeIR 去掉 name、_meta、下划线键、
    Reality 轮换字段(short_id/spider-x/sni/servername 当 reality 身份)))
```

- 规范化：对象键排序、无空白 JSON、字符串统一 trim。
- 刷新策略：先按 `node_key` 命中 → `content_hash` 相同则**不写 D1**；不同则更新 `ir_enc/cred_enc/content_hash`。未命中但 `(source_id, origin_name)` 命中别名表 → 继承绑定并标 `refresh_state='updated'`。本次未出现 → `status='stale'`（不物理删除）。

### 6.4 客户端能力矩阵

| 能力 | mihomo | sing-box 1.11 | sing-box 1.12+ | URI/Base64 | Surge | Loon |
| --- | :-: | :-: | :-: | :-: | :-: | :-: |
| ss | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| vmess | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| vless | ✅ | ✅ | ✅ | ✅ | ❌ | ✅ |
| trojan | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| hysteria2 | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| tuic | ✅ | ✅ | ✅ | ❌ | ✅ | ✅ |
| anytls | ✅ | ❌ | ✅ | ❌ | ❌ | ✅ |
| wireguard | ✅ | ✅ | ✅ | ❌ | ✅ | ✅ |
| socks5 | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| http | ✅ | ✅ | ✅ | ❌ | ✅ | ✅ |
| reality | ✅ | ✅ | ✅ | ✅ | ❌ | ✅ |
| vision flow | ✅ | ✅ | ✅ | ✅ | — | ✅ |
| xhttp | ✅ | ❌ | ❌ | ⚠️ 仅保留查询参数 | ❌ | ❌ |
| ws/http(h2)/grpc | ✅ | ✅ | ✅ | ✅ | grpc ❌ | ✅ |
| ech | ✅ | ❌ | ❌ | ❌ | ❌ | ❌ |
| ss-plugin | ✅ | ✅ | ✅ | ✅ | ❌ | ⚠️ |

- 被过滤节点必须返回 `reason`：`unsupported_protocol` / `unsupported_transport` / `unsupported_reality` / `unsupported_flow` / `unsupported_ech` / `unsupported_plugin` / `unsupported_cipher`；管理端预览逐个展示。
- `sb_ver=1.11` vs `1.12`：1.12 起允许 `anytls` outbound，并输出 `route.default_domain_resolver` + 新版 DNS 结构；1.11 输出旧字段（不含 anytls、不写 `default_domain_resolver`）。
- UA 识别（`/sub/:token` 默认，可被 `?target=` 覆盖）：`clash/mihomo/stash` → mihomo；`sing-box` → singbox；`surge` → surge；`loon` → loon；`shadowrocket/v2rayng/hiddify` → uri；其余 → profile 默认。
- 输出形态：`mihomo` 完整 YAML（模板注入）或 `proxies` 片段；`singbox` 完整 JSON 或 `outbounds` 数组；`uri` 分享链接或 Base64；`surge`/`loon` 完整配置/节点段。

### 6.5 加密订阅落地方案

1. **D1 静态加密（TS WebCrypto）**
   - `MASTER_KEY` Secret → `importKey` → `HKDF-SHA256` 派生子密钥：`static`（数据列）、`session`（会话 HMAC）、`token`（token 生成/校验）。
   - AES-256-GCM：12B 随机 nonce + 16B tag；存储格式 `v1:<kid>:<base64url(nonce||ct||tag)>`；AAD = `表名:列名:主键`（防跨行挪用密文）。
   - 多密钥轮换：`MASTER_KEY` 允许 `,` 分隔多把，`kid` 为密钥指纹前 8 位；第一把加密、全部尝试解密。
   - 敏感列：`sources.url_enc`、`nodes.ir_enc`/`cred_enc`、`profiles.token_enc`/`passphrase_enc`。API 返回永不包含明文 URL/凭据；日志脱敏。
2. **Profile 级加密输出（Rust + 成熟 crate）**
   - `encrypt_mode = none | age_x25519 | age_passphrase`。
   - X25519：`age1…` 收件公钥经 bech32 解码（`bech32` crate），`x25519-dalek` 生成 file key 包裹，`chacha20poly1305` STREAM 加密 payload（`hkdf` + `sha2` 派生）；输出 age v1 二进制，`?format=age-armor` 用 `age-armor` 规则做 ASCII armor。
   - passphrase：`scrypt`（age 标准参数）派生 + 同样 STREAM 封装。
   - 随机源：Worker 用 `crypto.getRandomValues` 生成 32B 熵随请求传入（不依赖 `getrandom` wasm_js），保证 WASM 侧无系统调用。
   - 体积控制：优先评估官方 `age` crate（仅 `x25519`/`scrypt` feature）；实测超 600KB 则退为 `x25519-dalek + chacha20poly1305 + hkdf + sha2 + scrypt + bech32` 最小组合。**禁止手写密码学原语。**
   - 开关：`encrypt_only=1` 时明文 `/sub/:token` 与 `/import/:token` 返回 403；`?format=age|age-armor` 每次随机（不发 ETag、不缓存）。
3. **访问校验与限流**
   - 可选 `access_key`：`?key=` 与 `access_key_hash` 做恒定时间比较（先 SHA-256 归一长度再异或，遍历全部候选不短路）；失败 401（不计入负缓存枚举计数，走限流）。
   - 响应头：`X-Robots-Tag: noindex`、`Cache-Control: no-cache`、`ETag`（仅明文）、`Profile-Title`、`Profile-Update-Interval`、`Content-Disposition`、可选聚合/透传 `Subscription-Userinfo`。
   - 限流：`/sub`、`/s` IP 120/60s + 凭据 30/60s；登录失败 5/60s；管理 API 60/60s；404/503 负缓存 60s（Cache API，key 含凭据哈希）。
4. **网络与鉴权**
   - `safeFetch`：协议仅 http/https；端口限制常见端口或任意公网端口；DNS 解析后在每跳重定向复验 IP 段；私网/回环/元数据/保留段（含 `169.254.169.254`、`::ffff:` 映射）拦截；整链共享超时（默认 15s）与字节预算（10MB）、最多 3 跳、重试退避从预算扣除。
   - 管理员鉴权：会话 sid（HttpOnly + SameSite=Strict + Secure），HMAC 签名；登录密码做恒定时间比较；`global_fetch_strictly_public` 作为平台层二道防线。

---

## 7. 阶段 1 验收计划（预告）

1. 脚手架、`migrations/0001_init.sql`、`scripts/build-wasm.sh`（`cargo build --release` → `wasm-bindgen --target web` → `wasm-opt -Oz`）与 `scripts/check-config.ts`。
2. Rust 内核：`NodeIR`、格式嗅探/预处理（宽松 Base64、BOM、未编码 `#`）、Clash YAML 子集手写解析、URI 解析（vless/vmess/trojan/ss/hy2/anytls/wireguard/socks5/http）、规范化、指纹、消歧、命名模板、能力矩阵、5 个 Producer、age 封装。
3. 单测覆盖 `subboost-worker-lite` 关键边界（protocol-edge-matrix / parser-link-edge-cases 中的主力形态）。
4. 门禁：`cargo test`、`cargo clippy --target wasm32-unknown-unknown --locked -- -D warnings`、`bun run build:wasm` 并汇报 raw/gzip 体积（目标 gzip < 600KB）。
