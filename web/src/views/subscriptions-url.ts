/**
 * 订阅链接构造（`/sub/<token>` 与 `/s/<code>`）。
 * 单独一个模块：subscriptions.ts 与 subscriptions-share.ts 都要用，
 * 放在视图文件里会形成循环依赖。
 */

export function subscriptionUrl(token: string, target?: string): string {
  const url = new URL(`/sub/${encodeURIComponent(token)}`, window.location.origin)
  if (target) url.searchParams.set('target', target)
  return url.toString()
}

/** 短链与 token 链接同义，只是凭据换成可单独吊销的短码 */
export function shortSubscriptionUrl(code: string, target?: string): string {
  const url = new URL(`/s/${encodeURIComponent(code)}`, window.location.origin)
  if (target) url.searchParams.set('target', target)
  return url.toString()
}
