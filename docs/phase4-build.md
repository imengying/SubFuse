# 阶段 4 构建记录（规模化 · 预生成 · 短码）

## 阶段目标

1. 500 节点在 workerd 下从 ~44ms 压进 CPU 预算（此前记录 21–22ms 的 parse+render 路径）
2. 变更驱动预生成：数据一变就把产物算好，`/sub` 热路径只剩「读一行 + 解密」
3. `/s/:code` 短码决策落地（与 `/sub/:token` 等价输出，可单独轮换/吊销）
4. 规模化下的可用性问题（页面上 500 行不分页）

## 先撞上的真实缺陷（不是性能，是正确性）

**D1 单条语句最多 100 个绑定变量**。`loadNodesForSelection` 用 `node_key IN (?,?,...)` 把 500 个 key 一次绑定，直接抛：

```
D1_ERROR: too many SQL variables at offset 239: SQLITE_ERROR
```

即「节点数 > 100 的订阅在线上是 500 报错」，不只是慢。

修法：新增 `worker/sql.ts`（`chunked` / `placeholders`，块宽 90），把全部批量 `IN` 查询改成分块：

| 位置 | 场景 |
| --- | --- |
| `subscription/build.ts` | 按 profile 绑定取节点 IR（订阅与预生成主路径） |
| `subscription/build.ts` | 源 userinfo 聚合 |
| `api.ts` | 预览节点加载 |
| `db.ts` `previewImpact` | 级联清理影响预览（profile/group 两个聚合查询） |
| `db.ts` `executeCleanup` | 级联清理的 DELETE/UPDATE 语句 |

`previewImpact` 的分块要特别处理聚合：`removed` 累加，而 `total`（组总成员数）不能跟着重复算，单独按组分块后的 group id 查一次。

## 产物表与预生成

新迁移 `migrations/0002_rendered_artifacts.sql`：

```sql
CREATE TABLE rendered_artifacts (
  profile_id, revision, variant, entry_enc, bytes, node_count, build_ms, created_at,
  PRIMARY KEY (profile_id, revision, variant)
);
CREATE TABLE profile_short_codes (code PRIMARY KEY, profile_id UNIQUE, created_at);
```

设计要点：

- **key 内嵌 revision**：revision 一变旧产物立即不可达，天然免清理；`pruneArtifacts` 只保留当前 revision，防表增长。
- **产物含凭据**：`seal()` 加密，AAD 绑定 `profile_id:revision:variant`，与节点表同一套密钥体系。
- **体积闸门**：单行 > 1 MiB 不落库（D1 单行 2 MiB 上限），返回 `artifact_too_large` 让调用方回退现场渲染。
- **etag 存进产物**：143 KB 正文的 FNV 循环实测 1.4–3 ms，是命中路径上最大一笔可省 CPU。
- **写入只发生在变更路径**：管理端写操作（节点绑定/策略组/订阅设置/改名/导入/清理）+ Cron 刷新，读路径只读；未命中时用 `ctx.waitUntil` 后台回填「默认变体」。

抽出的共享渲染模块 `worker/subscription/build.ts`：`/sub`、预生成、预览、age 加密输出走同一条链路（否则「预览看到的」和「客户端拿到的」会分叉）。

并行化：500 次节点解密原本逐条 `await`（串行 + promise 调度开销 ~5 ms），改成 `Promise.all`；策略组的成员/引用查询同样并行。

预生成后顺手修掉一个会返回**过期内容**的缺陷：`updateProfile` 从未递增 `revision`，改 `name_template` / `userinfo_strategy` / 默认目标后产物键不变，会命中旧产物。现在 `updateProfile` 递增 revision 并清 `profile_cache_keys`。

## `/s/:code` 短码

`worker/short-code.ts` + `worker/subscription/sub.ts:handleShortCode`：

- 16 字符 base64url（96 bit 熵），一个 profile 最多一个有效短码（`UNIQUE(profile_id)`）
- `POST /api/profiles/:id/short-link` 幂等签发、`.../short-link/rotate` 轮换、`DELETE .../short-link` 吊销
- `/s/:code` 与 `/sub/:token` 输出**逐字节相同**（同一产物），差异只在凭据来源与可吊销性
- 查不到的短码进负缓存（60s），避免枚举打穿 D1

## 实测（真实 workerd / Miniflare + 真实打包产物）

`bun run bench:500`：

```
导入 500 节点 + 绑定 + 预生成：56.5ms
预生成产物：revision=2 variant=mihomo:full:auto nodes=500 bytes=149999 生成耗时=35.0ms
产物命中路径 5 次均值：3.9ms（首次 11.9ms）
singbox 现场渲染（未预生成）：32.3ms
singbox 二次命中 Cache API：2.3ms
短链首次（产物命中）：6.7ms
=== 通过 ===
```

真实 `wrangler dev`（workerd，含 HTTP 往返）：

| 请求 | 耗时 | 响应头 |
| --- | --- | --- |
| `/sub/<token>`（500 节点，产物命中） | 13.8–17.6ms | `x-subfuse-artifact: HIT` / `x-subfuse-cache: HIT` |
| `/sub/<token>`（首次，Cache MISS） | 38.8ms | `artifact: HIT` / `cache: MISS` |
| `/sub/<token>?target=singbox` 首次 | 68.7ms | `artifact: MISS` |
| 同上第二次 | 21.3ms | `x-subfuse-cache: HIT` |

输出校验：`proxies:` 段 500 个节点，`proxy-groups:` 与 `rules:` 齐全，148,843 B。

浏览器实测（Chromium 无头 + 真实 dev，500 节点数据）：

- 5 个页面渲染无控制台错误
- 节点池 505 行 → 分页后只渲染 100 行（23 KB → 5 KB 文本），「显示更多」每次 +100，搜索重置分页
- 短链 UI 全流程：生成 → 复制 → 轮换（旧码 404）→ 吊销确认弹窗（弹窗文案明确「/sub/<token> 不受影响」）

## 对 500 行页面做的适配

节点列表原本把全部节点铺进 DOM（505 个 `.list-item`），滚动与筛选都卡。加 `NODE_PAGE_SIZE = 100` 分页 + 「已显示 N / M 个节点 · 显示更多」；筛选条件变化时重置展开量。

## 门禁（本次实测输出）

```
$ bun run typecheck
$ tsc --noEmit -p tsconfig.json && bun run --cwd web typecheck      # 无输出

$ bun test
80 pass / 0 fail / 363 expect() calls（6 个文件，6.52s）

$ cargo test --locked
79 passed + 1 passed

$ bun run check:config
配置自检通过（28 项）

$ bun run check:bundle
✔ WASM gzip 体积：293.5 KiB / 上限 600.0 KiB
  /assets/index-*.js  15.1 KiB
✔ 首屏 JS gzip：15.1 KiB / 上限 120.0 KiB
✔ Worker 包体（未压缩）：843.2 KiB / 上限 2048.0 KiB

$ bunx wrangler deploy --dry-run
env.DB / env.RATE_LIMITER / env.RATE_LIMITER_AUTH / env.ASSETS
```

新增/变更产物：

| 文件 | 说明 |
| --- | --- |
| `worker/sql.ts` | D1 100 绑定变量上限的分块工具 |
| `worker/artifact.ts` | 产物读写（加密、1 MiB 闸门、按 revision 清理） |
| `worker/pregenerate.ts` | 变更驱动预生成（单个/批量/全部） |
| `worker/short-code.ts` | 短码签发/轮换/吊销/解析 |
| `worker/subscription/build.ts` | 共享渲染链路（分块取节点 + 并行解密 + 并行组查询） |
| `migrations/0002_rendered_artifacts.sql` | 产物表 + 短码表 |
| `scripts/bench-500.ts` | `bun run bench:500` 性能基准（含门槛断言） |
| `tests/scale.test.ts` | 8 项规模化/预生成/短码集成测试 |
| `tests/unit-sql.test.ts` | 5 项分块单测 |

## 遗留

- 非默认变体（`?target=singbox` 等）首次仍要现场渲染（约 27–32 ms），之后靠 Cache API（2.3 ms）。按需预生成全部变体会让表按变体数×revision 膨胀，代价更大；如需要可按 `default_target` + 实际命中统计再决定。
- `age` 加密输出每请求随机（不进产物），500 节点时是「现场渲染 + age 加密」；
- 产物解码后仍要 `JSON.parse`（143 KB 约 0.1 ms），未做流式透传；
- 短码暂无「一次性」或过期时间。

