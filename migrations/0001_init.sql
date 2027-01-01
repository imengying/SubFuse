-- ============================================================================
-- SubFuse · D1 初始结构
--
-- 约定
--   * 时间戳统一为 Unix 毫秒 INTEGER
--   * 布尔以 INTEGER 0/1 存储
--   * 敏感字段一律 `*_enc`：WebCrypto AES-256-GCM，格式 `v1:<kid>:<b64url(nonce||ct||tag)>`
--     AAD = `表名:列名:主键`，防跨行挪用密文
--   * 节点身份：主键 node_key = hash(source_id|protocol|server|port|credential_id|transport_identity)
-- ============================================================================

PRAGMA foreign_keys = ON;

-- ---------------------------------------------------------------------------
-- settings：可在线修改的系统设置（KV 形式）
--
-- 只放「管理员在界面里改、改完立即生效」的东西：人机验证、站点名称等。
-- 引导期用到的凭据（MASTER_KEY / ADMIN_USERNAME / ADMIN_PASSWORD）留在
-- Worker 环境变量里 —— 没有它们就读不了库里的密文，也不可能在界面里改。
--
-- value_enc 用于敏感值（如 Turnstile secret），AAD = settings:value_enc:<key>；
-- 非敏感的放 value 明文，便于直接读。
CREATE TABLE settings (
  key        TEXT PRIMARY KEY,
  value      TEXT,
  value_enc  TEXT,
  updated_at INTEGER NOT NULL
);

-- ---------------------------------------------------------------------------
-- sources：上游订阅源（remote）或手工节点源（manual）
CREATE TABLE sources (
  id                   INTEGER PRIMARY KEY AUTOINCREMENT,
  name                 TEXT    NOT NULL,
  kind                 TEXT    NOT NULL CHECK (kind IN ('remote', 'manual')),
  url_enc              TEXT,                       -- remote：加密的上游 URL；manual：NULL
  enabled              INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  sort_order           INTEGER NOT NULL DEFAULT 0,
  fetch_interval_minutes INTEGER NOT NULL DEFAULT 720,
  user_agent           TEXT,
  last_refresh_at      INTEGER,
  last_success_at      INTEGER,
  last_error           TEXT,
  last_warnings_json   TEXT    NOT NULL DEFAULT '[]',
  userinfo_upload      INTEGER,
  userinfo_download    INTEGER,
  userinfo_total       INTEGER,
  userinfo_expire      INTEGER,
  node_count           INTEGER NOT NULL DEFAULT 0,
  stale_count          INTEGER NOT NULL DEFAULT 0,
  created_at           INTEGER NOT NULL,
  updated_at           INTEGER NOT NULL
);
CREATE INDEX idx_sources_order ON sources (sort_order, id);

-- ---------------------------------------------------------------------------
-- nodes：节点池（单源内按 node_key 唯一）
CREATE TABLE nodes (
  node_key           TEXT PRIMARY KEY,
  source_id          INTEGER NOT NULL REFERENCES sources (id) ON DELETE CASCADE,
  protocol           TEXT    NOT NULL,
  server             TEXT    NOT NULL,
  port               INTEGER NOT NULL,
  credential_id      TEXT    NOT NULL,
  transport_identity TEXT    NOT NULL,
  content_hash       TEXT    NOT NULL,
  name               TEXT    NOT NULL,              -- 上游原始名
  display_name       TEXT,                          -- 源内显示名（改名，不参与身份）
  status             TEXT    NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'stale', 'disabled')),
  refresh_state      TEXT    NOT NULL DEFAULT 'stable'
    CHECK (refresh_state IN ('stable', 'updated')),
  ir_enc             TEXT    NOT NULL,              -- 加密的 NodeIR JSON
  cred_enc           TEXT    NOT NULL,              -- 加密的凭据 JSON
  parse_warning      TEXT,
  -- 人工编辑过的节点：刷新链路跳过，保留用户修改
  edited             INTEGER NOT NULL DEFAULT 0 CHECK (edited IN (0, 1)),
  first_seen_at      INTEGER NOT NULL,
  last_seen_at       INTEGER NOT NULL,
  updated_at         INTEGER NOT NULL
);
CREATE INDEX idx_nodes_source  ON nodes (source_id, status);
CREATE INDEX idx_nodes_content ON nodes (source_id, content_hash);
CREATE INDEX idx_nodes_status  ON nodes (status);
CREATE INDEX idx_nodes_server  ON nodes (server);

-- ---------------------------------------------------------------------------
-- source_node_aliases：单源内 原始名 → 最近已知 node_key
-- 主指纹变化但原始名精确一致时继承订阅与策略组绑定
CREATE TABLE source_node_aliases (
  source_id   INTEGER NOT NULL REFERENCES sources (id) ON DELETE CASCADE,
  origin_name TEXT    NOT NULL,
  node_key    TEXT    NOT NULL,
  updated_at  INTEGER NOT NULL,
  PRIMARY KEY (source_id, origin_name)
);
CREATE INDEX idx_aliases_node ON source_node_aliases (node_key);

-- ---------------------------------------------------------------------------
-- profiles：输出订阅（多输出，各自独立 Token）
CREATE TABLE profiles (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  name              TEXT    NOT NULL,
  token_hash        TEXT    NOT NULL UNIQUE,       -- sha256(token)
  token_enc         TEXT    NOT NULL,              -- 加密保存 Token 供管理端展示
  enabled           INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  template_mode     TEXT    NOT NULL DEFAULT 'full'
    CHECK (template_mode IN ('full', 'nodes')),
  default_target    TEXT    NOT NULL DEFAULT 'mihomo'
    CHECK (default_target IN ('mihomo', 'singbox', 'uri', 'surge', 'loon')),
  name_template     TEXT,
  encrypt_mode      TEXT    NOT NULL DEFAULT 'none'
    CHECK (encrypt_mode IN ('none', 'age_x25519', 'age_passphrase')),
  encrypt_only      INTEGER NOT NULL DEFAULT 0 CHECK (encrypt_only IN (0, 1)),
  age_recipient     TEXT,                          -- 公钥不是秘密
  passphrase_enc    TEXT,                          -- 加密保存的 age 口令
  access_key_hash   TEXT,                          -- 可选访问口令 sha256
  userinfo_strategy TEXT    NOT NULL DEFAULT 'passthrough'
    CHECK (userinfo_strategy IN ('none', 'aggregate', 'passthrough')),
  revision          INTEGER NOT NULL DEFAULT 1,
  sort_order        INTEGER NOT NULL DEFAULT 0,
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL
);
CREATE INDEX idx_profiles_enabled ON profiles (enabled);

-- ---------------------------------------------------------------------------
-- profile_nodes：单选合并结果（有序、可改名）
CREATE TABLE profile_nodes (
  profile_id    INTEGER NOT NULL REFERENCES profiles (id) ON DELETE CASCADE,
  node_key      TEXT    NOT NULL REFERENCES nodes (node_key) ON DELETE CASCADE,
  position      INTEGER NOT NULL,
  name_override TEXT,
  enabled       INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  added_at      INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  PRIMARY KEY (profile_id, node_key)
);
CREATE INDEX idx_profile_nodes_node ON profile_nodes (node_key, profile_id);

-- ---------------------------------------------------------------------------
-- proxy_groups：Profile 内策略组
CREATE TABLE proxy_groups (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  profile_id       INTEGER NOT NULL REFERENCES profiles (id) ON DELETE CASCADE,
  name             TEXT    NOT NULL,
  type             TEXT    NOT NULL
    CHECK (type IN ('select', 'url-test', 'fallback', 'load-balance')),
  position         INTEGER NOT NULL,
  test_url         TEXT,
  interval_seconds INTEGER,
  strategy         TEXT CHECK (strategy IS NULL OR strategy IN ('consistent-hashing', 'round-robin')),
  lazy             INTEGER NOT NULL DEFAULT 0 CHECK (lazy IN (0, 1)),
  filter_json      TEXT    NOT NULL DEFAULT '{}',
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL,
  UNIQUE (profile_id, name)
);
CREATE INDEX idx_proxy_groups_profile ON proxy_groups (profile_id, position);

CREATE TABLE proxy_group_nodes (
  group_id INTEGER NOT NULL REFERENCES proxy_groups (id) ON DELETE CASCADE,
  node_key TEXT    NOT NULL REFERENCES nodes (node_key) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  PRIMARY KEY (group_id, node_key)
);
CREATE INDEX idx_group_nodes_node ON proxy_group_nodes (node_key, group_id);

CREATE TABLE proxy_group_refs (
  group_id        INTEGER NOT NULL REFERENCES proxy_groups (id) ON DELETE CASCADE,
  target_group_id INTEGER NOT NULL REFERENCES proxy_groups (id) ON DELETE CASCADE,
  position        INTEGER NOT NULL,
  PRIMARY KEY (group_id, target_group_id),
  CHECK (group_id <> target_group_id)
);
CREATE INDEX idx_group_refs_target ON proxy_group_refs (target_group_id);

-- ---------------------------------------------------------------------------
CREATE TABLE refresh_runs (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  source_id   INTEGER REFERENCES sources (id) ON DELETE SET NULL,
  started_at  INTEGER NOT NULL,
  finished_at INTEGER,
  ok          INTEGER NOT NULL DEFAULT 0 CHECK (ok IN (0, 1)),
  added       INTEGER NOT NULL DEFAULT 0,
  updated     INTEGER NOT NULL DEFAULT 0,
  staled      INTEGER NOT NULL DEFAULT 0,
  restored    INTEGER NOT NULL DEFAULT 0,
  warnings    INTEGER NOT NULL DEFAULT 0,
  error       TEXT
);
CREATE INDEX idx_refresh_runs_source ON refresh_runs (source_id, started_at DESC);

-- ---------------------------------------------------------------------------
CREATE TABLE sessions (
  sid          TEXT PRIMARY KEY,
  ip           TEXT NOT NULL DEFAULT '',
  ua           TEXT NOT NULL DEFAULT '',
  created_at   INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  expires_at   INTEGER NOT NULL
);
CREATE INDEX idx_sessions_expires ON sessions (expires_at);

-- ---------------------------------------------------------------------------
-- rendered_artifacts：变更驱动预生成产物表（/sub 直取）
--   * 按 (profile_id, revision, variant) 唯一，revision 推进后旧产物自然不可达
--   * 含凭据，落库前 AES-256-GCM 加密（AAD 绑定 profile_id:revision:variant）
--   * 单行超 1 MiB 不落库，回退现场渲染
CREATE TABLE rendered_artifacts (
  profile_id INTEGER NOT NULL REFERENCES profiles (id) ON DELETE CASCADE,
  revision   INTEGER NOT NULL,
  variant    TEXT    NOT NULL,          -- "<target>:<mode>"
  entry_enc  TEXT    NOT NULL,          -- 加密 JSON：{content_type, content, filtered, warnings, userinfo, etag}
  bytes      INTEGER NOT NULL DEFAULT 0,
  node_count INTEGER NOT NULL DEFAULT 0,
  build_ms   REAL    NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (profile_id, revision, variant)
);
CREATE INDEX idx_rendered_artifacts_profile ON rendered_artifacts (profile_id);

-- ---------------------------------------------------------------------------
-- profile_short_codes：/s/:code 短码（可单独轮换/吊销，一个 profile 最多一个有效短码）
CREATE TABLE profile_short_codes (
  code       TEXT    PRIMARY KEY,
  profile_id INTEGER NOT NULL REFERENCES profiles (id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX idx_short_code_profile ON profile_short_codes (profile_id);
