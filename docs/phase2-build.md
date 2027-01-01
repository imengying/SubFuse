# 阶段 2 构建记录（Worker 后端 + 级联清理 + 安全链路）

## 产物

| 文件 | 职责 |
| --- | --- |
| `worker/env.ts` | `Env` 绑定、`ApiError` |
| `worker/http.ts` | JSON/错误响应、安全头、`readJson`、IP/UA 提取 |
| `worker/crypto.ts` | HKDF-SHA256 派生子密钥 + AES-256-GCM（`v1:<kid>:<b64url(nonce‖ct‖tag)>`，AAD=`表名:列名:主键`）、`timingSafeEqual`、`hmacHex`、`sha256Hex` |
| `worker/ssrf.ts` | 私网/回环/元数据/保留段 IPv4+IPv6 CIDR 拦截、数字 IPv4 字面量、`::ffff:` 映射、端口白名单 |
| `worker/safe-fetch.ts` | 逐跳重定向复验 + 整链共享超时/字节预算 + 重试退避 |
| `worker/rate-limit.ts` | 原生 Rate Limiting binding 优先，回退内存固定窗口（`API` 60/60s、`AUTH` 5/60s、`SUB_IP`、`SUB_CREDENTIAL`） |
| `worker/auth.ts` | 登录/登出、会话 Cookie `subfuse_session`（HMAC + D1 `sessions`）、登录失败独立限流 |
| `worker/db.ts` | sources/nodes/profiles/groups 存取、指纹继承刷新、`db.batch` 级联清理、`previewImpact` / `executeCleanup` |
| `worker/cache.ts` | Cache API 读写/失效、`toCacheableResponse`（`s-maxage` 才能进缓存）、负缓存、`shortHash` |
| `worker/subscription/headers.ts` | `Profile-Title`（非 ASCII → `base64:`）、`Profile-Update-Interval`、`Content-Disposition`、`Subscription-Userinfo` 解析/聚合、ETag |
| `worker/subscription/ua.ts` | UA → target 识别、浏览器判定、`mode`/`sb_ver` 解析 |
| `worker/subscription/import-targets.ts` | 7 个导入目标深链（Shadowrocket 用标准 base64、v2rayNG 强制 `format=b64`） |
| `worker/subscription/import-landing.ts` | `?target=` 落地页（无脚本、自包含、防反射 XSS） |
| `worker/subscription/sub.ts` | `/sub/:token` 主链路（限流 → 负缓存 → token/access_key → 渲染 → 缓存 → ETag/304；age 输出） |
| `worker/cron.ts` | 定时/手动共用的远端源刷新（抓取 → 解析 → 合并 → 统计 → `refresh_runs` 审计） |
| `worker/api.ts` | 管理 REST API（auth/session、sources、nodes、profiles、groups、impact/cleanup、preview） |
| `worker/index.ts` | 路由入口：`/api/*`、`/sub/*`、`/s/*`、`/import/*`，其余交 `ASSETS`；`scheduled` 导出 |
| `scripts/deploy.ts` | 幂等建库 + 远程迁移 + 构建 + 发布（支持 `--dry-run/--skip-build/--skip-migrate`） |
| `tests/unit-headers.test.ts` | 响应头/UA/导入深链/落地页（11 项） |
| `tests/unit-security.test.ts` | crypto AAD 篡改/轮换、SSRF 边界、限流（12 项） |
| `tests/miniflare.ts` + `tests/worker.test.ts` | 真实 D1 + 真实打包产物（含 WASM）+ 出站拦截（24 项） |

## 实现要点（实测确认，非假设）

1. **Cache API 可缓存性**：`Cache-Control: no-cache` 的响应 TTL 为 0，`cache.put` 后 `match` 立即返回 `null`（Miniflare `cache.worker` 的 `getExpiration` 走 `http-cache-semantics`）。
   → 写入缓存的副本用 `public, s-maxage=600, max-age=0`，返回给客户端时再改回 `no-cache` + `ETag`。
2. **缓存 key 内嵌 revision**：`/sub/v1/p{id}/r{rev}/{target}:{mode}:{sbVer}/{credHash}`，刷新/清理递增 revision 后旧 key 立刻不可达；`profile_cache_keys` 仅作辅助清理记录。
3. **`Vary: user-agent`**：同一 URL 因 UA/查询参数输出不同内容，必须声明。
4. **`async` 异常边界**：`handleApi` 的 `return await xxx()` 必须带 `await`，否则 `try/catch` 捕不到 promise 拒绝，`ApiError` 会退化成 500。
5. **接口脱敏**：`GET /api/sources` 不返回 `url_enc` 密文列，只回 `has_url` 布尔。
6. **`encrypt_only` 覆盖全链路**：明文 `/sub`、`/import` 落地页与深链一律 403；`?format=age|age-armor` 每次随机、`Cache-Control: no-store`、不发 ETag。
7. **Miniflare 5 + Bun**：`mf.dispatchFetch` 依赖 undici dispatcher，Bun 的 fetch 不认，会走真实 DNS（`ENOTFOUND`）。改用 `mf.getWorker()` → `worker.fetch()`；302 需 `redirect: 'manual'`。

## 安全链路实测

| 场景 | 结果 |
| --- | --- |
| 未登录 `/api/*` | 401 |
| 错误密码登录 | 401（独立限流 5/60s） |
| 私网/回环/元数据 URL 作为源 | 400（SSRF 拦截） |
| 缺失/错误 `access_key` | 401；正确 → 200 |
| 未知 token | 404（第二次命中负缓存仍 404） |
| 停用订阅 | 403 |
| `encrypt_only` 明文访问 | 403 |
| age 输出 | armor 含 `BEGIN/END AGE ENCRYPTED FILE`；二进制以 `age-encryption.org/v1` 开头 |
| 同 ETag 复验 | 304 |
| 同 URL 二次请求 | `x-subfuse-cache: HIT` |

## 级联清理实测

- `POST /api/impact`：`will_delete_nodes=1`、命中 1 个 Profile、空组兜底列表含 `选择`。
- `POST /api/cleanup`：`affected_profile_ids` 含目标 Profile，`revision` 递增，节点数 3 → 2。
- `DELETE /api/sources/:id`：节点归零，随后 `/sub/:token` 返回 404。

## 门禁（本次实测输出）

```
$ bun run typecheck
$ tsc --noEmit -p tsconfig.json        # 无输出

$ timeout 300 bun test
 47 pass
 0 fail
 204 expect() calls
Ran 47 tests across 3 files. [5.75s]

$ bun run check:config
配置自检通过（26 项）

$ bun run check:bundle
✔ WASM gzip 体积：293.5 KiB / 上限 600.0 KiB
  /assets/index-kMWt3fqe.js  0.4 KiB
✔ 首屏 JS gzip：0.4 KiB / 上限 120.0 KiB
✔ Worker 包体（未压缩）：826.6 KiB / 上限 2048.0 KiB
包体积校验通过

$ bunx wrangler deploy --dry-run
Total Upload: 826.60 KiB / gzip: 329.08 KiB
env.DB (subfuse) D1 Database / env.RATE_LIMITER 60/60s / env.RATE_LIMITER_AUTH 5/60s / env.ASSETS Assets

$ cargo test --locked
79 passed + 1 passed
```

## 已知待办（进入阶段 3/4）

- 500 节点在 workerd 的 parse+render 仍约 21–22ms，高于 Free 档 10ms CPU 预算；阶段 4 做 JSON 往返合并与变更驱动预生成。
- `/s/:code` 目前与 `/sub/:token` 等价，短码表未启用（阶段 3 管理端再决定是否保留）。
- 尚未接入 `subboost-worker-lite` 式的完整管理端 UI（阶段 3）。
