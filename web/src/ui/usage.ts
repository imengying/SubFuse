/**
 * 流量与到期信息的展示逻辑（不碰 DOM，可单测）。
 *
 * 数据来自源刷新时上游返回的 `Subscription-Userinfo`（worker/subscription/headers.ts
 * 解析并归一化后写进 sources 表的 userinfo_* 四列）。这里只负责把它变成人看的文字：
 *   - 单位：字节 → GiB/MiB（复用 formatBytes）
 *   - 已用：upload + download，缺失的一侧按 0 算
 *   - 到期：秒级时间戳 → 本地日期；已过期标出来
 *   - 上游没给任何字段时返回 null（调用方据此不渲染这一行）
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
  total: number | null
  /** 0–100 的百分比；缺 total 或 total ≤ 0 时为 null */
  percent: number | null
  /** 到期时间的本地化文本（如 2026-01-01 08:00）；无 expire 时为 null */
  expireText: string | null
  /** 是否已经过期（expire 早于当前时间） */
  expired: boolean
  /** 一行文字，调用方直接渲染 */
  text: string
}

/** 上游完全没提供流量信息（三列都空）时返回 null */
export function summarizeUsage(input: UsageInput, now = Date.now()): UsageSummary | null {
  const upload = input.upload ?? null
  const download = input.download ?? null
  const total = input.total ?? null
  const expire = input.expire ?? null
  if (upload === null && download === null && total === null && expire === null) return null

  const used = upload !== null || download !== null ? (upload ?? 0) + (download ?? 0) : null
  const percent = used !== null && total !== null ? usagePercent(used, total) : null

  // expire 是秒级时间戳；0 / 负数视为「没设到期时间」
  const expireMs = expire !== null && expire > 0 ? expire * 1000 : null
  const expireText = expireMs !== null ? formatDateTime(expireMs) : null
  const expired = expireMs !== null && expireMs < now

  const parts: string[] = []
  if (used !== null && total !== null) {
    parts.push(`已用 ${formatBytes(used)} / ${formatBytes(total)}${percent !== null ? `（${percent}%）` : ''}`)
  } else if (used !== null) {
    parts.push(`已用 ${formatBytes(used)}`)
  } else if (total !== null) {
    parts.push(`总量 ${formatBytes(total)}`)
  }
  if (expireText !== null) parts.push(`${expired ? '已过期' : '到期'} ${expireText}`)

  return {
    used,
    total,
    percent,
    expireText,
    expired,
    text: parts.join(' · '),
  }
}
