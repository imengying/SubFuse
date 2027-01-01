/**
 * 拖拽排序的纯逻辑（不碰 DOM）。
 *
 * 抽出来的原因：根 tsconfig 不含 DOM lib，纯逻辑放这里才能被集成测试直接引入；
 * 判定分支（拖到自己、id 不在列表、列表禁用）也都能脱离 DOM 断言。
 */

export type DragDropMode = 'insert' | 'swap'

/**
 * 纯逻辑：算出拖拽结束后的新顺序。
 * 返回 null 表示不该重排（自己拖到自己、id 不在列表里、列表禁用）。
 */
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

/**
 * 键盘排序：把某项上移/下移 delta 位（负数为上移）。
 * 越界时返回 null（不重排），这样调用方不必自己判断首尾。
 */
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
