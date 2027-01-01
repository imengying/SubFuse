# 阶段 1 构建记录

## 产物

- `src/` Rust 2024 WASM 内核（79 个单测 + 1 个集成基准）
- `migrations/0001_init.sql` D1 初始结构
- `worker/wasm/glue.ts` WASM 胶水（`--target web` + 静态 `.wasm` 导入 + `initSync`）
- `scripts/build-wasm.sh` / `build-worker.sh` / `check-config.ts` / `check-bundle.ts`
- 脚手架：`package.json`、`tsconfig.json`、`wrangler.toml`、`web/` 最小可构建前端

## WASM 体积（实测）

| 项 | 数值 | 上限 |
| --- | --- | --- |
| raw | 710.5 KiB (727,507 B) | — |
| gzip | **293.5 KiB** | 600 KiB |

其中 `age`（x25519 + scrypt + armor）约 112 KiB gzip。

## 耗时（实测）

- 原生 `cargo test --release`：500 节点 parse 约 9ms，render 约 2ms。
- workerd（Miniflare，实际 WASM 环境）：500 节点稳定态 **约 21-22ms**（parse 15ms + render 6-7ms）。
  - 首次调用含实例化，约 40ms。
  - ⚠️ 该数值高于 Free 档 10ms CPU 预算；后续优化方向（阶段 2/4 再处理）：
    1. 减少 JSON 双重序列化（现在 parse → JS → render 之间有两次大 JSON 往返）；
    2. 在 prefer-memory 下给 parse 路径做「解析结果缓存」，`/sub` 命中缓存不重算；
    3. 节点池刷新走 Cron 预生成，`/sub` 只在变更后重建。

## 门禁

- `cargo test --locked`：79 passed + 1 passed
- `cargo clippy --target wasm32-unknown-unknown --locked -- -D warnings`：通过
- `tsc --noEmit`：通过
- `bun run check:config`：26 项通过
- `bun run check:bundle`：通过
