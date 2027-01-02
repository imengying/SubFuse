# SubFuse

基于 Cloudflare Workers（Rust/Wasm + D1 + Assets + Cron）的多源代理订阅聚合与编排面板。

## 支持能力

| 维度 | 说明 |
| --- | --- |
| 协议（11 种） | `VLESS`（REALITY / Vision / WS / gRPC / H2 / HTTP / XHTTP）、`VMess`、`Trojan`、`Shadowsocks`、`Hysteria2`、`TUIC`、`AnyTLS`、`Tsubasa`（v2）、`WireGuard`、`SOCKS5`、`HTTP / HTTPS` |
| 客户端（6 类） | Clash / Mihomo、sing-box 1.14+、小火箭 / v2rayN、Surge、Loon、Quantumult X（按 User-Agent 自动适配，支持 `?target=` 显式指定） |

## 部署

1. 在 Cloudflare **Workers & Pages → Create → Workers → Connect to Git** 连接仓库：
   - Build command：`bun run build`
   - Deploy command：`bun run deploy`
2. 部署完成后，在 Worker 的 **Settings → Variables and Secrets** 添加三个 **Secret**：

| 名称 | 说明 |
| --- | --- |
| `MASTER_KEY` | `openssl rand -hex 32`（加密凭据并签名会话，请妥善备份） |
| `ADMIN_USERNAME` | 登录用户名 |
| `ADMIN_PASSWORD` | 登录密码 |

3. 在 **Settings → Domains & Routes** 添加自定义域名，打开后登录使用；站点名称与 Cloudflare Turnstile 人机验证可在「设置」页在线配置。

## 路由

| 路径 | 说明 |
| --- | --- |
| `/api/*` | 管理接口（登录鉴权） |
| `/<随机密钥>` | 通用订阅直链（按客户端自动适配格式） |
| `/import/:token` | 浏览器导入落地页 / 客户端深链跳转 |
| 其余 | 前端静态资源 |
