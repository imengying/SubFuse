/**
 * 拖拽排序的纯逻辑单测（resolveReorder / resolveSwap / resolveDrop）。
 * 边界都在这里断言：组件文件只负责接线，不该为了覆盖率去模拟指针事件。
 */
import { describe, expect, test } from 'bun:test'
import { applyVisibleOrder, autoOrderByRegion, resolveDrop, resolveDropWithLocks, resolveEdge, resolveReorder, resolveStep, resolveSwap } from '../web/src/ui/sortable-order'

const IDS = ['a', 'b', 'c', 'd']

describe('拖拽排序纯逻辑', () => {
  test('补位语义：把项插到落点，沿途顺延', () => {
    expect(resolveReorder(IDS, 'a', 'c')).toEqual(['b', 'c', 'a', 'd'])
    expect(resolveReorder(IDS, 'd', 'a')).toEqual(['d', 'a', 'b', 'c'])
    expect(resolveReorder(IDS, 'b', 'd')).toEqual(['a', 'c', 'd', 'b'])
  })

  test('交换语义：只互换两项，中间不动', () => {
    expect(resolveSwap(IDS, 'a', 'c')).toEqual(['c', 'b', 'a', 'd'])
    expect(resolveSwap(IDS, 'b', 'd')).toEqual(['a', 'd', 'c', 'b'])
  })

  test('不该重排时返回 null', () => {
    expect(resolveReorder(IDS, 'a', 'a')).toBeNull()
    expect(resolveReorder(IDS, 'a', 'zzz')).toBeNull()
    expect(resolveReorder(IDS, 'zzz', 'a')).toBeNull()
    expect(resolveReorder(IDS, 'a', 'c', true)).toBeNull()
    expect(resolveSwap(IDS, 'a', 'a')).toBeNull()
    expect(resolveDrop(IDS, 'a', 'b', true)).toBeNull()
  })

  test('不改动入参数组（纯函数，调用方拿到的必须是新数组）', () => {
    const input = [...IDS]
    const next = resolveReorder(input, 'a', 'c')
    expect(next).not.toBe(input)
    expect(input).toEqual(IDS)
  })

  test('按 mode 分派到两种语义', () => {
    expect(resolveDrop(IDS, 'a', 'c', false, 'insert')).toEqual(resolveReorder(IDS, 'a', 'c'))
    expect(resolveDrop(IDS, 'a', 'c', false, 'swap')).toEqual(resolveSwap(IDS, 'a', 'c'))
    expect(resolveDrop(IDS, 'a', 'c')).toEqual(resolveReorder(IDS, 'a', 'c'))
  })

  test('键盘上移/下移一位，越界返回 null', () => {
    expect(resolveStep(IDS, 'b', -1)).toEqual(['b', 'a', 'c', 'd'])
    expect(resolveStep(IDS, 'c', 1)).toEqual(['a', 'b', 'd', 'c'])
    expect(resolveStep(IDS, 'a', -1)).toBeNull()
    expect(resolveStep(IDS, 'd', 1)).toBeNull()
    expect(resolveStep(IDS, 'zzz', 1)).toBeNull()
    expect(resolveStep(IDS, 'b', 0)).toBeNull()
    expect(resolveStep(IDS, 'b', Number.NaN)).toBeNull()
  })

  test('键盘 Home/End 把项移到首/尾，已在首尾返回 null', () => {
    expect(resolveEdge(IDS, 'c', 'first')).toEqual(['c', 'a', 'b', 'd'])
    expect(resolveEdge(IDS, 'b', 'last')).toEqual(['a', 'c', 'd', 'b'])
    expect(resolveEdge(IDS, 'a', 'first')).toBeNull()
    expect(resolveEdge(IDS, 'd', 'last')).toBeNull()
    expect(resolveEdge(IDS, 'zzz', 'first')).toBeNull()
  })

  test('带锁定的插入与互换：锁定项原地不动，其余顺延', () => {
    const locked = new Set(['b'])
    expect(resolveDropWithLocks(IDS, 'a', 'd', locked, 'insert')).toEqual(['c', 'b', 'd', 'a'])
    expect(resolveDropWithLocks(IDS, 'd', 'a', locked, 'swap')).toEqual(['d', 'b', 'c', 'a'])
    expect(resolveDropWithLocks(IDS, 'b', 'c', locked, 'insert')).toBeNull()
    expect(resolveDropWithLocks(IDS, 'a', 'b', locked, 'swap')).toBeNull()
  })

  test('过滤态重排只动可见项槽位，隐藏项留在原地', () => {
    expect(applyVisibleOrder(['a', 'b', 'c', 'd'], ['a', 'c'], ['c', 'a'])).toEqual(['c', 'b', 'a', 'd'])
  })

  test('按地区一键排序并保护锁定项位置', () => {
    const list = [
      { id: '1', name: '美国-01' },
      { id: '2', name: '日本-东京' },
      { id: '3', name: '香港-01' },
      { id: '4', name: '新加坡-01' },
    ]
    expect(autoOrderByRegion(list)).toEqual(['3', '2', '4', '1'])
    expect(autoOrderByRegion(list, new Set(['1']))).toEqual(['1', '3', '2', '4'])
  })
})
