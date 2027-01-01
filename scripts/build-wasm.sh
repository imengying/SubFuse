#!/usr/bin/env bash
#
# 构建 Rust WASM 内核 → worker/wasm/pkg
# ============================================================================
# 步骤：cargo build --release --target wasm32-unknown-unknown
#      → wasm-bindgen --target web（必须 web 目标，bundler 目标在 workerd 下不可用）
#      → wasm-opt -Oz（如已安装）
#
# 产物：worker/wasm/pkg/subfuse.js  (glue，含 initSync)
#       worker/wasm/pkg/subfuse_bg.wasm
#       worker/wasm/pkg/subfuse.d.ts
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

OUT_DIR="worker/wasm/pkg"
WASM_NAME="subfuse"

log() { printf '\n\033[1;34m==> %s\033[0m\n' "$*"; }

if ! command -v wasm-bindgen >/dev/null 2>&1; then
  echo "错误：未找到 wasm-bindgen CLI（cargo install wasm-bindgen-cli --version 0.2.131）" >&2
  exit 1
fi

log "cargo build --release --target wasm32-unknown-unknown"
cargo build --release --target wasm32-unknown-unknown --locked

WASM_IN="target/wasm32-unknown-unknown/release/${WASM_NAME}.wasm"
if [ ! -f "$WASM_IN" ]; then
  echo "错误：构建产物不存在：$WASM_IN" >&2
  exit 1
fi

log "wasm-bindgen --target web → $OUT_DIR"
mkdir -p "$OUT_DIR"
rm -f "$OUT_DIR"/*.wasm "$OUT_DIR"/*.js "$OUT_DIR"/*.d.ts
wasm-bindgen --target web --out-dir "$OUT_DIR" --out-name "$WASM_NAME" "$WASM_IN"

WASM_OUT="$OUT_DIR/${WASM_NAME}_bg.wasm"
if command -v wasm-opt >/dev/null 2>&1; then
  log "wasm-opt -Oz"
  wasm-opt -Oz --enable-bulk-memory --enable-sign-ext -o "$WASM_OUT.opt" "$WASM_OUT"
  mv "$WASM_OUT.opt" "$WASM_OUT"
fi

raw_bytes="$(wc -c < "$WASM_OUT" | tr -d ' ')"
gz_bytes="$(gzip -9 -c "$WASM_OUT" | wc -c | tr -d ' ')"
printf '\nWASM raw:  %s bytes (%.1f KiB)\n' "$raw_bytes" "$(echo "$raw_bytes/1024" | bc -l)"
printf 'WASM gzip: %s bytes (%.1f KiB)\n' "$gz_bytes" "$(echo "$gz_bytes/1024" | bc -l)"
