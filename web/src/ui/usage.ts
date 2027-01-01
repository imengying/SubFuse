/**
 * 源管理流量与到期信息的展示逻辑（不碰 DOM，可单测）。
 *
 * 重点突出「剩余流量」，方便在源管理里一眼看到剩余配额与到期时间。
 */
import { formatBytes, formatDateTime, usagePercent } from './format'

export interface UsageInput {
  upload?: number | null
  download?: number | null
  total?: number | null
  expire?: number | null
}

export interface UsageSummary {
  /** 已用字节（upload + download）；两者都没给时为 null */
  used: number | null
  /** 剩余字节（max(0, total - used)）；缺 total 或 used 时为 null */
  remaining: number | null
  total: number | null
  /** 0–100 的已用百分比；缺 total 或 total ≤ 0 时为 null */
  percent: number | null
  /** 到期时间的本地化文本（如 2026-01-01 08:00）；无 expire 时为 null */
  expireText: string | null
  /** 是否已经过期（expire 早于当前时间） */
  expired: boolean
  /** 一行文字，调用方直接渲染 */
  text: string
}

/** 上游完全没提供流量信息（四列都空）时返回 null */
export function summarizeUsage(input: UsageInput, now = Date.now()): UsageSummary | null {
  const upload = input.upload ?? null
  const download = input.download ?? null
  const total = input.total ?? null
  const expire = input.expire ?? null
  if (upload === null && download === null && total === null && expire === null) return null

  const used = upload !== null || download !== null ? (upload ?? 0) + (download ?? 0) : null
  const remaining = used !== null && total !== null ? Math.max(0, total - used) : null
  const percent = used !== null && total !== null ? usagePercent(used, total) : null

  const expireMs = expire !== null && expire > 0 ? expire * 1000 : null
  const expireText = expireMs !== null ? formatDateTime(expireMs) : null
  const expired = expireMs !== null && expireMs < now

  const parts: string[] = []
  if (remaining !== null && used !== null && total !== null) {
    parts.push(
      `剩余 ${formatBytes(remaining)}（已用 ${formatBytes(used)} / ${formatBytes(total)}${percent !== null ? ` · ${percent}%` : ''}）`,
    )
  } else if (used !== null) {
    parts.push(`已用 ${formatBytes(used)}`)
  } else if (total !== null) {
    parts.push(`总量 ${formatBytes(total)}`)
  }
  if (expireText !== null) parts.push(`${expired ? '已过期' : '到期'} ${expireText}`)

  return {
    used,
    remaining,
    total,
    percent,
    expireText,
    expired,
    text: parts.join(' · '),
  }
}
