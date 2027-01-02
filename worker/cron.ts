/**
 * 每 12 小时检查一次：抓取所有到期远端源并刷新节点池。
 * 与手动刷新共用同一逻辑，避免两条路径行为分叉。
 */
import type { Env } from './env'
import { parseMasterKey } from './crypto'
import { getSourceUrl, listSources, refreshSourceNodes, type SourceRow } from './db'
import { safeFetchText } from './safe-fetch'
import { parseUserinfo } from './subscription/headers'
import { wasmParseSources } from './wasm/glue'
import { pregenerateProfiles } from './pregenerate'

/** 默认上游抓取 UA，对齐最新版 FlClash，避免机场按默认/未知 UA 返回 403 或隐藏流量头 */
export const DEFAULT_FETCH_UA = 'FlClash/v0.9.7'

function formatUpstreamStatusError(status: number, headers: Record<string, string>, body: string): string {
  if (status === 403) {
    const head = body.slice(0, 4096)
    const isWaf =
      Boolean(headers['cf-mitigated']) ||
      /just a moment|attention required|cf-browser-verification|challenge-platform/i.test(head)
    return isWaf
      ? '上游返回 403（被 Cloudflare / WAF 防护拦截）'
      : '上游返回 403（可尝试在编辑源中自定义 User-Agent）'
  }
  if (status === 401) return '上游返回 401（订阅凭据无效或已过期）'
  if (status === 404) return '上游返回 404（订阅地址不存在或已失效）'
  if (status === 429) return '上游返回 429（请求过于频繁，请稍后重试）'
  return `上游返回 ${status}`
}

export interface RefreshOneResult {
  source_id: number
  ok: boolean
  added?: number
  updated?: number
  staled?: number
  restored?: number
  error?: string
  warnings?: number
  /** 远端源解析出的原始告警明细（手动刷新接口回传） */
  details?: unknown[]
  format?: string
  skipped?: string
  affectedProfileIds?: number[]
}

export async function refreshOneSource(env: Env, source: SourceRow): Promise<RefreshOneResult> {
  const masterKey = parseMasterKey(env.MASTER_KEY)
  if (!masterKey) {
    return { source_id: source.id, ok: false, error: 'MASTER_KEY 未配置' }
  }
  if (source.kind === 'manual') {
    return { source_id: source.id, ok: true, skipped: 'manual' }
  }
  const url = await getSourceUrl(env, masterKey, source)
  if (!url) return { source_id: source.id, ok: false, error: '源缺少 URL' }

  const now = Date.now()
  try {
    const fetched = await safeFetchText(url, {
      userAgent: source.user_agent?.trim() || DEFAULT_FETCH_UA,
      timeoutMs: 15000,
    })
    if (fetched.status < 200 || fetched.status >= 300) {
      throw new Error(formatUpstreamStatusError(fetched.status, fetched.headers, fetched.text))
    }

    const parsed = wasmParseSources({
      sources: [{ source_id: source.id, name: source.name, kind: 'remote', format_hint: null, content: fetched.text }],
    })
    if (!parsed.ok) throw new Error(parsed.error?.message ?? '解析失败')
    const result = parsed.results[0]
    // 只有明确声明的空列表可以清空上游。提示页、空响应、解析全失败保留最近一次可用数据。
    const explicitEmpty = ['clash', 'base64+clash', 'json'].includes(result.format) && !result.warnings.length
    if (!result.nodes.length && !explicitEmpty) {
      throw new Error('上游内容未解析出有效节点，已保留原节点，请检查订阅地址和有效期')
    }
    const stats = await refreshSourceNodes(env, masterKey, source.id, result.nodes, result.warnings, 'replace')
    const userinfo = parseUserinfo(
      fetched.headers['subscription-userinfo'] ?? fetched.headers['x-subscription-userinfo'],
    )

    await env.DB.prepare(
      `UPDATE sources SET userinfo_upload = ?, userinfo_download = ?, userinfo_total = ?, userinfo_expire = ?,
         updated_at = ? WHERE id = ?`,
    )
      .bind(
        userinfo.upload ?? null,
        userinfo.download ?? null,
        userinfo.total ?? null,
        userinfo.expire ?? null,
        now,
        source.id,
      )
      .run()

    await recordRefreshRun(env, source.id, now, true, stats, null)
    return {
      source_id: source.id,
      ok: true,
      added: stats.added,
      updated: stats.updated,
      staled: stats.staled,
      restored: stats.restored,
      warnings: stats.warnings,
      details: result.warnings,
      format: result.format,
      affectedProfileIds: stats.affectedProfileIds,
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : '抓取失败'
    await env.DB.prepare('UPDATE sources SET last_error = ?, last_refresh_at = ?, updated_at = ? WHERE id = ?')
      .bind(message, now, now, source.id)
      .run()
    await recordRefreshRun(env, source.id, now, false, null, message)
    return { source_id: source.id, ok: false, error: message }
  }
}

async function recordRefreshRun(
  env: Env,
  sourceId: number,
  startedAt: number,
  ok: boolean,
  stats: { added: number; updated: number; staled: number; restored: number; warnings: number } | null,
  error: string | null,
): Promise<void> {
  try {
    await env.DB.prepare(
      `INSERT INTO refresh_runs (source_id, started_at, finished_at, ok, added, updated, staled, restored, warnings, error)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        sourceId,
        startedAt,
        Date.now(),
        ok ? 1 : 0,
        stats?.added ?? 0,
        stats?.updated ?? 0,
        stats?.staled ?? 0,
        stats?.restored ?? 0,
        stats?.warnings ?? 0,
        error,
      )
      .run()
  } catch {
    // 审计表写入失败不影响主流程
  }
}

/** 立即刷新全部启用的远端源（不看是否到期），供管理端「全部刷新」按钮调用 */
export async function refreshAllSources(env: Env): Promise<RefreshOneResult[]> {
  const sources = await listSources(env)
  const results: RefreshOneResult[] = []
  for (const source of sources) {
    if (source.enabled !== 1 || source.kind === 'manual') continue
    results.push(await refreshOneSource(env, source))
  }
  return results
}

/* 没有到期源或内容无变化时无需重建。缺失的默认产物由订阅读取路径回填。 */
export async function runScheduledRefresh(env: Env): Promise<RefreshOneResult[]> {
  const now = Date.now()
  const { results: due } = await env.DB.prepare(
    `SELECT * FROM sources WHERE enabled = 1 AND kind = 'remote'
       AND (last_refresh_at IS NULL OR last_refresh_at + fetch_interval_minutes * 60000 <= ?)`,
  ).bind(now).all<SourceRow>()
  const results: RefreshOneResult[] = []
  for (const source of due) results.push(await refreshOneSource(env, source))
  await pregenerateProfiles(env, results.flatMap((r) => r.affectedProfileIds ?? []))
  return results
}
