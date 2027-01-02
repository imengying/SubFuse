# SubFuse

多源代理订阅聚合与编排系统。服务端基于 Cloudflare Workers + D1 + Static Assets + Cache API，解析与渲染内核采用 Rust 2024 编译的 WASM，前端为无框架 TypeScript + 手写 CSS。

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

## 使用说明

1. 添加远端订阅源刷新，或在「节点池」直接手工导入节点（支持 VLESS / VMess / Trojan / Shadowsocks / Hysteria2 / TUIC / AnyTLS / Tsubasa / WireGuard / SOCKS5 / HTTP）。
2. 创建订阅后在「节点分组」中为订阅新建分组、勾选并排序节点（不同分组可独立设置覆盖名）。
3. 在「配置预览」检查各客户端输出，随后直接复制或扫码分享通用订阅直链。
4. 停用源或节点会暂停输出但保留分组绑定；定时任务每 12 小时检查到期的启用远端源。

## 常用命令

| 命令 | 作用 |
| --- | --- |
| `bun run dev` | 构建 + 本地 `wrangler dev` |
| `bun run build` | 构建 WASM、前端、Worker 产物 |
| `bun run deploy` | 一键部署（建库 → 迁移 → 构建 → 发布） |
| `bun run test` | Rust 测试 + 构建 + Worker 集成测试 + 前后端类型检查 + 配置自检 |
| `bun run typecheck` | Worker 与前端双 tsconfig 类型检查 |
| `bun run lint` | `cargo clippy --target wasm32-unknown-unknown -D warnings` |
| `bun run check:config` | 配置自检 |
| `bun run check:bundle` | 包体积闸门 |
| `bun run bench:500` | 500 节点性能基准（需先 `bun run build:worker`） |

## 运行时配置

部署到 Cloudflare 后在 Settings → Variables and Secrets 配置：

| 变量 | 说明 |
| --- | --- |
| `MASTER_KEY` | 32 字节主密钥（`openssl rand -hex 32` 生成的 64 位十六进制字符） |
| `ADMIN_USERNAME` | 管理端登录用户名 |
| `ADMIN_PASSWORD` | 管理端登录密码 |

D1 绑定 `DB`，静态资源绑定 `ASSETS`，限流绑定 `RATE_LIMITER` / `RATE_LIMITER_AUTH`（见 `wrangler.toml`）。

站点名称与 Cloudflare Turnstile 人机验证可在管理端「设置」页在线修改，存 D1 的 `settings` 表（私钥加密存储，永不回传）。

## 路由

| 路径 | 说明 |
| --- | --- |
| `/api/*` | 管理 REST API（登录鉴权） |
| `/<随机密钥>` | 通用订阅直链（按客户端 User-Agent 自动适配 Clash / Mihomo、sing-box 1.14+、小火箭 / v2rayN、Surge、Loon、Quantumult X，支持 `?target=` 显式指定） |
| `/import/:token` | 浏览器展示导入落地页，客户端 302 跳转深链 |
| 其余 | 前端静态资源 |

## 目录

```
src/            Rust WASM 内核（parse / render / resolve / edit）
worker/         Cloudflare Worker（API、订阅链路、D1、缓存、预生成）
web/            无框架前端工作台（TS + 手写 CSS，Vite 构建）
migrations/     D1 初始建表脚本（0001_init.sql）
scripts/        构建 / 自检 / 部署 / 基准脚本
tests/          单元测试 + Miniflare 集成测试
```
