#!/usr/bin/env bash
#
# 构建 Worker → build/worker/
# ============================================================================
# 使用 wrangler 的 dry-run 打包能力把 TS Worker + WASM 内核打成单文件产物。
# 之所以不手写 esbuild：wrangler 已内置 esbuild 与 `.wasm`（CompiledWasm 模块）
# 支持，产物格式与真实部署完全一致，避免「本地能跑线上不行」。
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

log() { printf '\n\033[1;34m==> %s\033[0m\n' "$*"; }

if [ ! -f "worker/wasm/pkg/subfuse_bg.wasm" ]; then
  log "WASM 内核产物缺失，先执行 build:wasm"
  bash scripts/build-wasm.sh
fi

if [ ! -f "web/dist/index.html" ]; then
  echo "提示：web/dist 尚未构建（bun run build:web），跳过静态资源检查" >&2
fi

OUT_DIR="build/worker"
rm -rf "$OUT_DIR"
mkdir -p "$OUT_DIR"

log "wrangler deploy --dry-run → $OUT_DIR"
bunx wrangler deploy --dry-run --outdir "$OUT_DIR" >/dev/null

if [ ! -f "$OUT_DIR/index.js" ]; then
  echo "错误：Worker 构建失败，$OUT_DIR/index.js 不存在" >&2
  exit 1
fi
echo "Worker 产物：$OUT_DIR/index.js（配 $(ls "$OUT_DIR"/*.wasm 2>/dev/null | wc -l | tr -d ' ') 个 wasm）"
