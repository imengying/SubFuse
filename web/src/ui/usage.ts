/**
 * 源管理流量与到期信息的展示逻辑（不碰 DOM，可单测）。
 */
import { formatBytes, formatDate, usagePercent } from './format'

export interface UsageInput {
  upload?: number | null
  download?: number | null
  total?: number | null
  expire?: number | null
}

export interface UsageSummary {
  /** 已用字节（upload + download）；两者都没给时为 null */
  used: number | null
  total: number | null
  /** 0–100 的已用百分比；缺 total 或 total ≤ 0 时为 null */
  percent: number | null
  /** 到期日期（YYYY-MM-DD）；无 expire 时为 null */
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
  const percent = used !== null && total !== null ? usagePercent(used, total) : null

  const expireMs = expire !== null && expire > 0 ? expire * 1000 : null
  const expireText = expireMs !== null ? formatDate(expireMs) : null
  const expired = expireMs !== null && expireMs < now

  const parts: string[] = []
  if (used !== null && total !== null) {
    parts.push(`已用 ${formatBytes(used)} / ${formatBytes(total)}`)
  } else if (used !== null) {
    parts.push(`已用 ${formatBytes(used)}`)
  } else if (total !== null) {
    parts.push(`总量 ${formatBytes(total)}`)
  }
  if (expireText !== null) parts.push(`${expireText} ${expired ? '已过期' : '到期'}`)

  return {
    used,
    total,
    percent,
    expireText,
    expired,
    text: parts.join(' · '),
  }
}
