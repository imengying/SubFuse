# SubFuse

基于 Cloudflare Workers（Rust/Wasm + D1 + Assets + Cache API + Cron）的多源代理订阅聚合与编排面板。

## 支持能力

| 维度 | 说明 |
| --- | --- |
| 节点协议（11 种） | `VLESS`（REALITY / Vision / WS / gRPC / H2 / HTTP / XHTTP）、`VMess`、`Trojan`、`Shadowsocks`、`Hysteria2`、`TUIC`、`AnyTLS`、`Tsubasa`（v2）、`WireGuard`、`SOCKS5`、`HTTP / HTTPS` |
| 输出客户端（6 类） | **Clash / Mihomo**、**sing-box 1.14+**、**小火箭 / v2rayN**（Base64 URI）、**Surge**、**Loon**、**Quantumult X**（按请求 User-Agent 自动识别，也支持 `?target=` 显式覆盖） |
| 编排与安全 | 远端源定时刷新（每 12 小时）与手工导入、节点池筛选与在线编辑、多列画布排序分组、高熵加密订阅直链、AES-256-GCM 凭据加密、Cloudflare Turnstile 登录人机验证 |

## Cloudflare 部署

1. 在 Cloudflare **Workers & Pages → Create → Workers → Connect to Git** 连接本仓库：
   - **Build command**：`bun run build`
   - **Deploy command**：`bun run deploy`
   - API Token 需具备 **D1**、**Workers Scripts** 编辑权限（首次部署自动创建名为 `subfuse` 的 D1 数据库并执行 `migrations/` 迁移；`wrangler.toml` 不写死 `database_id`，由 Wrangler 按 `database_name` 自动绑定）。
2. 部署完成后，在 Worker 的 **Settings → Variables and Secrets** 添加以下三个 **Secret**：

| 名称 | 说明 |
| --- | --- |
| `MASTER_KEY` | `openssl rand -hex 32` 生成的 64 位十六进制密钥（用于加密节点与凭据并签名会话，请妥善备份） |
| `ADMIN_USERNAME` | 管理端登录用户名 |
| `ADMIN_PASSWORD` | 管理端登录密码 |

3. 在 Worker 的 **Settings → Domains & Routes** 绑定自定义域名（`wrangler.toml` 默认已关闭 `*.workers.dev` 与 Preview URLs）。访问自定义域名登录后，可在网页「设置」中在线修改站点名称与配置 **Cloudflare Turnstile** 登录人机验证（私钥加密存入 D1，永不回传）。
4. 定时任务已默认配置为每 12 小时执行一次（`0 */12 * * *`），自动刷新到期的启用远端源并预生成订阅产物；限流绑定 `RATE_LIMITER` / `RATE_LIMITER_AUTH`、静态资源绑定 `ASSETS` 与智能调度均已在 `wrangler.toml` 声明。

## 路由

| 路径 | 说明 |
| --- | --- |
| `/api/*` | 管理 REST API（登录鉴权） |
| `/<随机密钥>` | 通用订阅直链（按客户端 User-Agent 自动适配 Clash / Mihomo、sing-box 1.14+、小火箭 / v2rayN、Surge、Loon、Quantumult X，支持 `?target=` 显式指定） |
| `/import/:token` | 浏览器展示导入落地页，客户端 302 跳转对应深链 |
| 其余 | 前端静态资源（`web/dist`） |

## 目录

```
src/            Rust WASM 内核（parse / render / resolve / edit）
worker/         Cloudflare Worker（API、订阅链路、D1、缓存、预生成）
web/            无框架前端工作台（TS + 手写 CSS，Vite 构建）
migrations/     D1 初始建表脚本（0001_init.sql）
scripts/        CI 构建 / 自检 / 部署 / 体积校验脚本
tests/          单元测试 + Miniflare 集成测试
```
