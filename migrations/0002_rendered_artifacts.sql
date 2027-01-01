-- ---------------------------------------------------------------------------
-- 0002：渲染产物表与 /s/ 短码
--
-- 目标：`/sub` 在变更驱动预生成后只剩「一条 SELECT + 解密 + 返回」，
-- 不再重复走「查节点 → 解密 500 行 → JSON 往返 → WASM 渲染」。
--
-- 约束：
--   * 产物按 (profile_id, revision, variant) 唯一，revision 一变旧产物立即不可达
--   * 产物含凭据，落库前加密（AAD 绑定 profile_id:revision:variant）
--   * 单行超过 1 MiB 时不落库（D1 单行上限 2 MiB，留给其他列与索引余量）
--   * 写入只发生在「数据变更」路径（管理 API 与 Cron 刷新），读路径只读
-- ---------------------------------------------------------------------------
CREATE TABLE rendered_artifacts (
  profile_id INTEGER NOT NULL REFERENCES profiles (id) ON DELETE CASCADE,
  revision   INTEGER NOT NULL,
  variant    TEXT    NOT NULL,          -- "<target>:<mode>:<sb_ver|auto>"
  entry_enc  TEXT    NOT NULL,          -- 加密 JSON：{content_type, content, filtered, warnings, userinfo}
  bytes      INTEGER NOT NULL DEFAULT 0,
  node_count INTEGER NOT NULL DEFAULT 0,
  build_ms   REAL    NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (profile_id, revision, variant)
);
CREATE INDEX idx_rendered_artifacts_profile ON rendered_artifacts (profile_id);

-- /s/:code 短码：与 /sub/:token 同义，可单独轮换或吊销；一个 profile 最多一个有效短码
CREATE TABLE profile_short_codes (
  code       TEXT    PRIMARY KEY,
  profile_id INTEGER NOT NULL REFERENCES profiles (id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX idx_short_code_profile ON profile_short_codes (profile_id);
