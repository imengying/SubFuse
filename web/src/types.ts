/** 与 Worker API 返回结构对应的前端类型。 */

export interface SourceRow {
  id: number
  name: string
  kind: 'remote' | 'manual'
  enabled: number
  sort_order: number
  fetch_interval_minutes: number
  user_agent: string | null
  last_refresh_at: number | null
  last_success_at: number | null
  last_error: string | null
  last_warnings_json: string
  userinfo_upload: number | null
  userinfo_download: number | null
  userinfo_total: number | null
  userinfo_expire: number | null
  node_count: number
  stale_count: number
  created_at: number
  updated_at: number
  has_url?: boolean
}

export interface NodeItem {
  node_key: string
  ir: Record<string, unknown>
  cred?: Record<string, unknown>
  name: string
  display_name: string | null
  protocol: string
  server: string
  port: number
  status: string
  refresh_state: string
  source_id: number
  source_name?: string
  parse_warning: string | null
}

export interface ProfileBundle {
  id: number
  name: string
  token: string
  enabled: boolean
  template_mode: 'full' | 'nodes'
  default_target: string
  name_template: string | null
  revision: number
  sort_order: number
  created_at: number
  updated_at: number
}

export interface ProfileNodeRow {
  profile_id: number
  node_key: string
  position: number
  name_override: string | null
  enabled: number
}

export interface GroupRow {
  id: number
  profile_id: number
  name: string
  type: string
  position: number
  test_url: string | null
  interval_seconds: number | null
  strategy: string | null
  lazy: number
  filter_json: string
  created_at: number
  updated_at: number
  members?: { node_key: string; position: number }[]
  refs?: number[]
}

export interface AppState {
  sources: SourceRow[]
  profiles: ProfileBundle[]
  appName: string
  turnstileSiteKey?: string
  masterKeyConfigured: boolean
  authenticated: boolean
  ip: string
}

export interface ImpactPreview {
  profiles: { id: number; name: string; removed_nodes: number; emptied_groups: string[] }[]
  groups: { id: number; name: string; profile_id: number; removed_members: number; remaining_members: number }[]
  removed_bindings: number
  will_delete_nodes: number
  affected_profile_ids?: number[]
}

export interface PreviewResult {
  ok: boolean
  content_type: string
  content: string
  stats: { nodes: number; groups: number }
  filtered: { node_key: string; name: string; protocol: string; reason: string }[]
  warnings: string[]
}
