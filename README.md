# SubFuse

多源代理订阅聚合与编排系统。服务端只用 Cloudflare Workers + D1 + Static Assets + Cache API，
解析/渲染内核是 Rust 2024 编译的 WASM（纯计算、无 I/O），前端是无框架 TypeScript + 手写 CSS。

## 快速开始

```bash
# 1. 安装依赖
bun install

# 2. 配置本地密钥（.dev.vars 已被 .gitignore 忽略）
cp .dev.vars.example .dev.vars
#   MASTER_KEY      openssl rand -hex 32
#   ADMIN_USERNAME  admin
#   ADMIN_PASSWORD  自己设

# 3. 建库并应用迁移（本地 SQLite）
bun run db:migrate:local

# 4. 起开发服务器（构建 WASM + Worker + 前端后启动 wrangler dev）
bun run dev
```

打开 http://localhost:8787 ，用 `.dev.vars` 里的账号登录。

## 常用命令

| 命令 | 作用 |
| --- | --- |
| `bun run dev` | 构建 + 本地 `wrangler dev` |
| `bun run build` | 构建 WASM、前端、Worker 产物 |
| `bun run deploy` | 一键部署（建库 → 迁移 → 构建 → 发布） |
| `bun run test` | Rust 测试 + 类型检查 + Worker 集成测试 + 配置自检 |
| `bun run typecheck` | Worker 与前端双 tsconfig 类型检查 |
| `bun run lint` | `cargo clippy --target wasm32-unknown-unknown -D warnings` |
| `bun run check:config` | 配置自检（三方一致性与硬性约束） |
| `bun run check:bundle` | 包体积闸门 |
| `bun run bench:500` | 500 节点性能基准（需先 `bun run build:worker`） |

## 运行时配置

部署到 Cloudflare 后在 Settings → Variables and Secrets 配置：

| 变量 | 说明 |
| --- | --- |
| `MASTER_KEY` | 32 字节主密钥（64 hex 或 32B base64），支持逗号分隔多把轮换 |
| `ADMIN_USERNAME` | 管理端登录用户名 |
| `ADMIN_PASSWORD` | 管理端登录密码 |

D1 绑定 `DB`，静态资源绑定 `ASSETS`，限流绑定 `RATE_LIMITER` / `RATE_LIMITER_AUTH`（见 `wrangler.toml`）。

站点名称与登录人机验证（Cloudflare Turnstile）不在环境变量里 —— 它们会变，改一次不该要求重新部署；
在管理界面的「设置」页修改，存 D1 的 `settings` 表（私钥加密存储，永不回传）。

## 路由

| 路径 | 说明 |
| --- | --- |
| `/api/*` | 管理 REST API（登录鉴权） |
| `/sub/:token` | 订阅输出（UA 自适应，支持 `?target=` `?mode=` `?format=` `?key=`；sing-box 面向 1.14+） |
| `/s/:code` | 短码入口，与 `/sub/:token` 输出同一份配置，可单独轮换/吊销 |
| `/import/:token` | 浏览器给落地页，客户端直接 302 到深链 |
| 其余 | 静态资源（SPA 回退） |

## 目录

```
src/            Rust WASM 内核（parse / render / resolve / age）
worker/         Cloudflare Worker（API、订阅链路、D1、缓存、预生成、短码）
web/            无框架前端（TS + 手写 CSS，Vite 构建）
migrations/     D1 初始建表脚本（0001_init.sql）
scripts/        构建 / 自检 / 部署 / 基准脚本
tests/          单元测试 + Miniflare 集成测试
docs/           各阶段设计文档与构建记录
```

## 文档

- [`docs/phase0-design.md`](docs/phase0-design.md) — 架构设计
- [`docs/phase1-build.md`](docs/phase1-build.md) — Rust WASM 内核
- [`docs/phase2-build.md`](docs/phase2-build.md) — Worker 链路（鉴权、存储、缓存、订阅输出）
- [`docs/phase3-build.md`](docs/phase3-build.md) — 无框架前端工作台
- [`docs/phase4-build.md`](docs/phase4-build.md) — 规模化、预生成产物、短码
- [`docs/phase5-build.md`](docs/phase5-build.md) — 端到端断链修复
- [`docs/phase6-build.md`](docs/phase6-build.md) — 单管理员定位确认、清理死代码、补齐 UI 缺口
- [`docs/phase7-build.md`](docs/phase7-build.md) — 节点编辑、订阅节点拖拽排序、登录人机验证
- [`docs/phase8-build.md`](docs/phase8-build.md) — 设置页、人机验证改存 D1、节点编辑逻辑回 Rust
