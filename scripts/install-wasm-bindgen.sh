#!/usr/bin/env bash
# 安装与 Cargo.lock 精确对齐的 wasm-bindgen CLI 到 .tools/wasm-bindgen/bin。
# Linux x86_64（Cloudflare Workers Builds 与常见 CI）直接下载并校验官方预编译包（<1s）；
# 其他架构自动回退到 `cargo install --locked`。
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

tool_version="0.2.132"
linux_x64_sha256="b541dbefbab6f8aa68dd86bc0f52a3877bd5ef042bc851639616536ead9bc630"
tool_root="$ROOT/.tools/wasm-bindgen"
bin_path="$tool_root/bin/wasm-bindgen"
stamp="$tool_version:$linux_x64_sha256"

if [ -f "$tool_root/lock-stamp" ] && [ "$(cat "$tool_root/lock-stamp")" = "$stamp" ] &&
   [ "$("$bin_path" --version 2>/dev/null || true)" = "wasm-bindgen $tool_version" ]; then
  exit 0
fi

mkdir -p "$tool_root/bin"

os="$(uname -s)"
arch="$(uname -m)"
if [ "$os" = "Linux" ] && [ "$arch" = "x86_64" ]; then
  echo "安装 wasm-bindgen $tool_version（官方 Linux x86_64 预编译包）"
  tmp_dir="$(mktemp -d)"
  trap 'rm -rf "$tmp_dir"' EXIT
  archive="wasm-bindgen-${tool_version}-x86_64-unknown-linux-musl.tar.gz"
  curl --fail --location --silent --show-error --retry 3 --connect-timeout 15 --max-time 120     "https://github.com/wasm-bindgen/wasm-bindgen/releases/download/${tool_version}/${archive}"     -o "$tmp_dir/pkg.tar.gz"
  if [ "$(node scripts/hash-file.ts "$tmp_dir/pkg.tar.gz")" != "$linux_x64_sha256" ]; then
    echo "wasm-bindgen 预编译包 SHA-256 校验失败，停止安装" >&2
    exit 1
  fi
  tar -xzf "$tmp_dir/pkg.tar.gz" -C "$tmp_dir"
  install -m 0755 "$tmp_dir/wasm-bindgen-${tool_version}-x86_64-unknown-linux-musl/wasm-bindgen" "$bin_path"
else
  echo "安装 wasm-bindgen $tool_version（cargo install --locked）"
  export CARGO_TARGET_DIR="$ROOT/target/wasm-bindgen-cli"
  CARGO_PROFILE_RELEASE_OPT_LEVEL=0   CARGO_PROFILE_RELEASE_DEBUG=0   cargo install wasm-bindgen-cli --version "$tool_version" --locked --root "$tool_root" --force
fi

if [ "$("$bin_path" --version 2>/dev/null || true)" != "wasm-bindgen $tool_version" ]; then
  echo "错误：wasm-bindgen 版本校验失败，期望 $tool_version" >&2
  exit 1
fi

printf '%s\n' "$stamp" > "$tool_root/lock-stamp"
