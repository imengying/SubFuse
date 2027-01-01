/**
 * 订阅链接构造：形如 `https://域名/<随机密钥>`（可选 `?target=` 显式指定客户端格式）。
 */

export function subscriptionUrl(token: string, target?: string): string {
  const url = new URL(`/${encodeURIComponent(token)}`, window.location.origin)
  if (target) url.searchParams.set('target', target)
  return url.toString()
}
