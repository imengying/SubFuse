/**
 * 定时刷新（Cron `0 * /6 * * *`）：抓取所有到期远端源并刷新节点池。
 * 与手动刷新共用同一逻辑，避免两条路径行为分叉。
 */
import type { Env } from './env'
import { parseMasterKeys } from './crypto'
import { getSourceUrl, listSources, refreshSourceNodes, type SourceRow } from './db'
import { safeFetchText } from './safe-fetch'
import { parseUserinfo } from './subscription/headers'
import { wasmParseSources } from './wasm/glue'
import { pregenerateAll } from './pregenerate'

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
}

export async function refreshOneSource(env: Env, source: SourceRow): Promise<RefreshOneResult> {
  const ring = parseMasterKeys(env.MASTER_KEY)
  if (ring.keys.length === 0) {
    return { source_id: source.id, ok: false, error: 'MASTER_KEY 未配置' }
  }
  if (source.kind === 'manual') {
    return { source_id: source.id, ok: true, skipped: 'manual' }
  }
  const url = await getSourceUrl(env, ring, source)
  if (!url) return { source_id: source.id, ok: false, error: '源缺少 URL' }

  const now = Date.now()
  try {
    const fetched = await safeFetchText(url, {
      userAgent: source.user_agent ?? 'SubFuse/0.1',
      timeoutMs: 15000,
    })
    if (fetched.status < 200 || fetched.status >= 300) throw new Error(`上游返回 ${fetched.status}`)

    const parsed = wasmParseSources({
      sources: [{ source_id: source.id, name: source.name, kind: 'remote', format_hint: null, content: fetched.text }],
    })
    if (!parsed.ok) throw new Error(parsed.error?.message ?? '解析失败')
    const result = parsed.results[0]
    const stats = await refreshSourceNodes(env, ring, source.id, result.nodes as never[], result.warnings.length)
    const userinfo = parseUserinfo(fetched.headers['subscription-userinfo'])

    await env.DB.prepare(
      `UPDATE sources SET userinfo_upload = ?, userinfo_download = ?, userinfo_total = ?, userinfo_expire = ?,
         last_warnings_json = ?, last_error = NULL, last_success_at = ?, updated_at = ? WHERE id = ?`,
    )
      .bind(
        userinfo.upload ?? null,
        userinfo.download ?? null,
        userinfo.total ?? null,
        userinfo.expire ?? null,
        JSON.stringify(result.warnings),
        now,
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

/** 是否到期：从未刷新，或距上次刷新超过 fetch_interval_minutes */
export function isSourceDue(source: SourceRow, now = Date.now()): boolean {
  if (source.enabled !== 1) return false
  if (source.kind === 'manual') return false
  const intervalMs = Math.max(1, source.fetch_interval_minutes ?? 720) * 60_000
  const last = source.last_refresh_at ?? 0
  return now - last >= intervalMs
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

/**
 * 定时刷新 + 变更驱动预生成：刷新完所有到期的源后重建渲染产物，
 * 让 `/sub` 命中预生成产物（只剩一条 SELECT + 解密）。
 */
export async function runScheduledRefresh(env: Env): Promise<RefreshOneResult[]> {
  const sources = await listSources(env)
  const now = Date.now()
  const results: RefreshOneResult[] = []
  for (const source of sources) {
    if (!isSourceDue(source, now)) continue
    results.push(await refreshOneSource(env, source))
  }
  // 即使本次没有源到期，也补齐「从未生成过」的产物
  await pregenerateAll(env)
  return results
}
