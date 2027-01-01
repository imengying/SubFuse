/**
 * D1 参数上限规避：单条语句最多 100 个绑定变量。
 * 超过上限会抛 `D1_ERROR: too many SQL variables`，节点数 > 100 时订阅直接 500。
 *
 * 所有 `IN (?,?,...)` 批量查询必须走这里分块，块宽 90 给额外参数（如 now、source_id）留余量。
 */
export const SQL_IN_CHUNK = 90

export function chunked<T>(items: readonly T[], size = SQL_IN_CHUNK): T[][] {
  if (items.length === 0) return []
  const out: T[][] = []
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size))
  return out
}

export function placeholders(count: number): string {
  return new Array(count).fill('?').join(',')
}
