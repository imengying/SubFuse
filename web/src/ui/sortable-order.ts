/**
 * 拖拽排序与节点排序画布的纯逻辑（不碰 DOM，供集成测试直接断言）。
 */

export type DragDropMode = 'insert' | 'swap'

/** 补位语义：把项插到落点，沿途顺延 */
export function resolveReorder(ids: readonly string[], fromId: string, toId: string, disabled = false): string[] | null {
  if (disabled) return null
  if (fromId === toId) return null
  const from = ids.indexOf(fromId)
  const to = ids.indexOf(toId)
  if (from < 0 || to < 0) return null
  const next = [...ids]
  const [moved] = next.splice(from, 1)
  if (moved === undefined) return null
  next.splice(to, 0, moved)
  return next
}

/** 交换语义：只互换两项，其余不动 */
export function resolveSwap(ids: readonly string[], fromId: string, toId: string, disabled = false): string[] | null {
  if (disabled) return null
  if (fromId === toId) return null
  const from = ids.indexOf(fromId)
  const to = ids.indexOf(toId)
  if (from < 0 || to < 0) return null
  const next = [...ids]
  const a = next[from]
  const b = next[to]
  if (a === undefined || b === undefined) return null
  next[from] = b
  next[to] = a
  return next
}

/** 键盘排序：把某项上移/下移 delta 位（负数为前移） */
export function resolveStep(ids: readonly string[], id: string, delta: number): string[] | null {
  if (!Number.isFinite(delta) || delta === 0) return null
  const from = ids.indexOf(id)
  if (from < 0) return null
  const to = from + Math.trunc(delta)
  if (to < 0 || to >= ids.length) return null
  const next = [...ids]
  const [moved] = next.splice(from, 1)
  if (moved === undefined) return null
  next.splice(to, 0, moved)
  return next
}

/** 键盘排序：把某项直接移到首/尾 */
export function resolveEdge(ids: readonly string[], id: string, edge: 'first' | 'last'): string[] | null {
  const from = ids.indexOf(id)
  if (from < 0) return null
  const to = edge === 'first' ? 0 : ids.length - 1
  if (from === to) return null
  return resolveReorder(ids, id, ids[to] ?? '')
}

export function resolveDrop(
  ids: readonly string[],
  fromId: string,
  toId: string,
  disabled = false,
  mode: DragDropMode = 'insert',
): string[] | null {
  return mode === 'swap' ? resolveSwap(ids, fromId, toId, disabled) : resolveReorder(ids, fromId, toId, disabled)
}

/**
 * 带锁定保护的落点重排：
 * - 任一端被锁定时拒绝重排
 * - insert 模式下，已锁定的卡片始终原地不动，只有未锁定槽位参与让位
 * - swap 模式下，仅互换两张未锁定卡片
 */
export function resolveDropWithLocks(
  ids: readonly string[],
  fromId: string,
  toId: string,
  locked: ReadonlySet<string>,
  mode: DragDropMode = 'insert',
  disabled = false,
): string[] | null {
  if (disabled || fromId === toId) return null
  if (locked.has(fromId) || locked.has(toId)) return null
  if (mode === 'swap') return resolveSwap(ids, fromId, toId, false)

  const unlockedSlots: number[] = []
  const unlockedIds: string[] = []
  ids.forEach((id, idx) => {
    if (!locked.has(id)) {
      unlockedSlots.push(idx)
      unlockedIds.push(id)
    }
  })
  const reorderedUnlocked = resolveReorder(unlockedIds, fromId, toId, false)
  if (!reorderedUnlocked) return null
  const next = [...ids]
  unlockedSlots.forEach((slot, i) => {
    const id = reorderedUnlocked[i]
    if (id !== undefined) next[slot] = id
  })
  return next
}

/** 搜索过滤态下重排：只替换可见项占据的槽位，隐藏项留在原地 */
export function applyVisibleOrder(
  fullOrder: readonly string[],
  visibleIds: readonly string[],
  nextVisible: readonly string[],
): string[] {
  if (visibleIds.length !== nextVisible.length) return [...fullOrder]
  const visibleSet = new Set(visibleIds)
  const out = [...fullOrder]
  let cursor = 0
  for (let i = 0; i < out.length; i += 1) {
    if (visibleSet.has(out[i] ?? '')) {
      const replacement = nextVisible[cursor++]
      if (replacement !== undefined) out[i] = replacement
    }
  }
  return out
}

const REGION_RULES: readonly { bucket: number; pattern: RegExp }[] = [
  { bucket: 0, pattern: /(?:香港|🇭🇰|\bhk\b|hong\s*kong)/i },
  { bucket: 1, pattern: /(?:台湾|台灣|🇹🇼|\btw\b|taiwan|taipei)/i },
  { bucket: 2, pattern: /(?:日本|东京|大阪|🇯🇵|\bjp\b|japan|tokyo|osaka)/i },
  { bucket: 3, pattern: /(?:新加坡|狮城|🇸🇬|\bsg\b|singapore)/i },
  { bucket: 4, pattern: /(?:韩国|首尔|🇰🇷|\bkr\b|korea|seoul)/i },
  { bucket: 5, pattern: /(?:美国|美西|美东|洛杉矶|硅谷|西雅图|纽约|🇺🇸|\bus\b|usa|united\s*states|los\s*angeles|san\s*jose|seattle)/i },
  { bucket: 6, pattern: /(?:加拿大|多伦多|温哥华|蒙特利尔|🇨🇦|\bca\b|canada|toronto|vancouver)/i },
  { bucket: 7, pattern: /(?:英国|伦敦|🇬🇧|\buk\b|\bgb\b|united\s*kingdom|london)/i },
  { bucket: 8, pattern: /(?:德国|法兰克福|🇩🇪|\bde\b|germany|frankfurt)/i },
  { bucket: 9, pattern: /(?:法国|巴黎|🇫🇷|\bfr\b|france|paris)/i },
  { bucket: 10, pattern: /(?:荷兰|阿姆斯特丹|🇳🇱|\bnl\b|netherlands|amsterdam)/i },
  { bucket: 11, pattern: /(?:俄罗斯|莫斯科|🇷🇺|\bru\b|russia|moscow)/i },
  { bucket: 12, pattern: /(?:印度|孟买|🇮🇳|\bin\b|india|mumbai)/i },
  { bucket: 13, pattern: /(?:澳洲|澳大利亚|悉尼|🇦🇺|\bau\b|australia|sydney)/i },
]

export function detectRegionBucket(name: string): number {
  for (const rule of REGION_RULES) {
    if (rule.pattern.test(name)) return rule.bucket
  }
  return REGION_RULES.length
}

/** 按地区一键排序：保留同地区内原顺序与锁定项原位 */
export function autoOrderByRegion(
  items: readonly { id: string; name: string }[],
  locked: ReadonlySet<string> = new Set(),
): string[] {
  const unlockedSlots: number[] = []
  const unlocked: { id: string; name: string; bucket: number; index: number }[] = []
  items.forEach((item, index) => {
    if (!locked.has(item.id)) {
      unlockedSlots.push(index)
      unlocked.push({ ...item, bucket: detectRegionBucket(item.name), index })
    }
  })
  unlocked.sort((a, b) => a.bucket - b.bucket || a.name.localeCompare(b.name, 'zh-CN') || a.index - b.index)
  const out = items.map((item) => item.id)
  unlockedSlots.forEach((slot, i) => {
    const picked = unlocked[i]
    if (picked) out[slot] = picked.id
  })
  return out
}
