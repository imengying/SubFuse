/**
 * 流量/到期展示逻辑单测（summarizeUsage）。
 *
 * 上游在 Subscription-Userinfo 里报的流量与到期时间，解析后一直存在 sources 表里
 * 却从来没有展示过 —— 这里的测试同时守住「缺失字段不瞎编」和「过期要标出来」两条。
 */
import { describe, expect, test } from 'bun:test'
import { summarizeUsage } from '../web/src/ui/usage'

const GiB = 1024 ** 3
const MB = 1024 ** 2

describe('流量与到期汇总', () => {
  test('四个字段都空 → null（调用方据此不渲染）', () => {
    expect(summarizeUsage({})).toBeNull()
    expect(summarizeUsage({ upload: null, download: null, total: null, expire: null })).toBeNull()
  })

  test('已用 = upload + download，计算剩余流量与百分比', () => {
    const s = summarizeUsage({ upload: 1 * GiB, download: 3 * GiB, total: 10 * GiB })
    expect(s?.used).toBe(4 * GiB)
    expect(s?.remaining).toBe(6 * GiB)
    expect(s?.percent).toBe(40)
    expect(s?.text).toContain('剩余 6.00 GiB')
    expect(s?.text).toContain('已用 4.00 GiB / 10.00 GiB')
    expect(s?.text).toContain('40%')
    expect(s?.expireText).toBeNull()
    expect(s?.expired).toBe(false)
  })

  test('只有一侧用量时另一侧按 0 算，不出现 NaN', () => {
    const s = summarizeUsage({ download: 512 * MB })
    expect(s?.used).toBe(512 * MB)
    expect(s?.percent).toBeNull()
    expect(s?.text).toBe('已用 512.00 MiB')
  })

  test('只有 total 没有用量 → 不编造成「已用 0」', () => {
    const s = summarizeUsage({ total: 100 * GiB })
    expect(s?.used).toBeNull()
    expect(s?.percent).toBeNull()
    expect(s?.text).toBe('总量 100.00 GiB')
  })

  test('到期时间：秒级时间戳转本地时间，过期要标出', () => {
    const future = Math.floor(Date.UTC(2027, 0, 1, 0, 0, 0) / 1000)
    const ok = summarizeUsage({ total: GiB, expire: future }, Date.UTC(2026, 0, 1))
    expect(ok?.expired).toBe(false)
    expect(ok?.expireText).toMatch(/^2027-01-01 /)
    expect(ok?.text).toContain('到期 2027-01-01')

    const past = summarizeUsage({ total: GiB, expire: future }, Date.UTC(2028, 0, 1))
    expect(past?.expired).toBe(true)
    expect(past?.text).toContain('已过期 2027-01-01')
  })

  test('expire 为 0 视为没设到期时间（不是 1970 年）', () => {
    const s = summarizeUsage({ download: MB, expire: 0 })
    expect(s?.expireText).toBeNull()
    expect(s?.expired).toBe(false)
    expect(s?.text).toBe('已用 1.00 MiB')
  })

  test('超流量时百分比封顶 100', () => {
    const s = summarizeUsage({ download: 20 * GiB, total: 10 * GiB })
    expect(s?.percent).toBe(100)
    expect(s?.remaining).toBe(0)
  })
})
