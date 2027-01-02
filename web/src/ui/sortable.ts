/**
 * 2D 网格/列表拖拽排序（Pointer Events，零依赖）。
 * 支持自动补位（insert）与直接互换（swap）、点击锁定（onTap）、落点高亮（onOverChange）与键盘四向排序。
 */
import { resolveDropWithLocks, resolveEdge, resolveStep, type DragDropMode } from './sortable-order'

const DRAG_THRESHOLD_PX = 6

export interface SortableListOptions {
  container: HTMLElement
  handleSelector?: string
  disabled?: () => boolean
  mode?: () => DragDropMode
  isLocked?: (id: string) => boolean
  onTap?: (id: string) => void
  onOverChange?: (overId: string | null) => void
  onReorder: (nextIds: string[], fromId: string, toId: string) => void
  onDragStateChange?: (dragging: boolean) => void
}

export interface SortableListHandle {
  destroy(): void
}

interface KeyboardDrag {
  item: HTMLElement
  id: string
  originalIds: string[]
}

function stepFor(key: string): { delta: number } | { edge: 'first' | 'last' } | null {
  switch (key) {
    case 'ArrowUp':
    case 'ArrowLeft':
      return { delta: -1 }
    case 'ArrowDown':
    case 'ArrowRight':
      return { delta: 1 }
    case 'Home':
      return { edge: 'first' }
    case 'End':
      return { edge: 'last' }
    default:
      return null
  }
}

export function makeSortable(options: SortableListOptions): SortableListHandle {
  const { container, handleSelector, disabled, mode, isLocked, onTap, onOverChange, onReorder, onDragStateChange } = options

  interface Active {
    pointerId: number
    item: HTMLElement
    id: string
    locked: boolean
    startX: number
    startY: number
    started: boolean
    overId: string | null
  }

  let active: Active | null = null
  let keyboardDrag: KeyboardDrag | null = null

  const live = document.createElement('div')
  live.className = 'sr-only'
  live.setAttribute('role', 'status')
  live.setAttribute('aria-live', 'polite')
  live.setAttribute('aria-atomic', 'true')
  container.append(live)
  const announce = (text: string): void => {
    live.textContent = text
  }
  const itemLabel = (item: HTMLElement): string => {
    const label = item.getAttribute('aria-label')
    if (label) return label.split('，')[0] ?? label
    return (item.textContent ?? '').replace(/\s+/g, ' ').trim()
  }

  const items = (): HTMLElement[] =>
    [...container.children].filter((node): node is HTMLElement => node instanceof HTMLElement && node.dataset.sortableId !== undefined)

  const idOf = (node: HTMLElement): string => node.dataset.sortableId ?? ''

  const lockedSet = (): Set<string> => {
    const set = new Set<string>()
    if (!isLocked) return set
    for (const item of items()) {
      const id = idOf(item)
      if (isLocked(id)) set.add(id)
    }
    return set
  }

  /** 2D 网格落点判定：优先命中包围盒，否则取欧氏距离最近的卡片中心 */
  const itemAt = (clientY: number, clientX: number): HTMLElement | null => {
    let best: HTMLElement | null = null
    let bestDist = Number.POSITIVE_INFINITY
    for (const item of items()) {
      if (item === active?.item) continue
      const rect = item.getBoundingClientRect()
      if (clientX >= rect.left && clientX <= rect.right && clientY >= rect.top && clientY <= rect.bottom) {
        return item
      }
      const cx = rect.left + rect.width / 2
      const cy = rect.top + rect.height / 2
      const dist = Math.hypot(clientX - cx, clientY - cy)
      if (dist < bestDist) {
        bestDist = dist
        best = item
      }
    }
    return best
  }

  const setOver = (state: Active, nextOver: string | null): void => {
    const filtered = nextOver && isLocked?.(nextOver) ? null : nextOver
    if (state.overId === filtered) return
    state.overId = filtered
    onOverChange?.(filtered)
  }

  const startDrag = (state: Active): void => {
    state.started = true
    state.item.classList.add('sortable-dragging')
    state.item.style.zIndex = '5'
    state.item.style.position = 'relative'
    container.classList.add('sortable-active')
    onDragStateChange?.(true)
  }

  const endDrag = (state: Active): void => {
    state.item.classList.remove('sortable-dragging')
    state.item.style.zIndex = ''
    state.item.style.position = ''
    state.item.style.transform = ''
    container.classList.remove('sortable-active')
    if (state.overId !== null) {
      state.overId = null
      onOverChange?.(null)
    }
    if (state.started) onDragStateChange?.(false)
  }

  const onPointerDown = (event: PointerEvent): void => {
    if (event.button !== 0) return
    if (disabled?.()) return
    if (active) return

    const target = event.target instanceof Element ? event.target : null
    if (!target) return
    if (target.closest('button, input, select, textarea, a, label')) return
    const item = target.closest<HTMLElement>('[data-sortable-id]')
    if (!item || !container.contains(item)) return
    if (handleSelector && !target.closest(handleSelector)) return

    const id = idOf(item)
    const locked = Boolean(isLocked?.(id))
    active = {
      pointerId: event.pointerId,
      item,
      id,
      locked,
      startX: event.clientX,
      startY: event.clientY,
      started: false,
      overId: null,
    }
    try {
      item.setPointerCapture(event.pointerId)
    } catch {
      // 某些合成事件不支持 pointer capture
    }
  }

  const onPointerMove = (event: PointerEvent): void => {
    if (!active || event.pointerId !== active.pointerId) return
    const dx = event.clientX - active.startX
    const dy = event.clientY - active.startY
    if (active.locked) return
    if (!active.started) {
      if (Math.hypot(dx, dy) < DRAG_THRESHOLD_PX) return
      startDrag(active)
    }
    active.item.style.transform = `translate3d(${dx}px, ${dy}px, 0)`
    const over = itemAt(event.clientY, event.clientX)
    setOver(active, over ? idOf(over) : null)
  }

  const onPointerUp = (event: PointerEvent): void => {
    if (!active || event.pointerId !== active.pointerId) return
    const state = active
    active = null
    const wasStarted = state.started
    const over = wasStarted ? itemAt(event.clientY, event.clientX) : null
    const toId = over ? idOf(over) : state.overId
    endDrag(state)

    if (!wasStarted) {
      if (onTap && Math.hypot(event.clientX - state.startX, event.clientY - state.startY) < DRAG_THRESHOLD_PX) {
        onTap(state.id)
      }
      return
    }
    if (!toId) return
    const ids = items().map(idOf)
    const next = resolveDropWithLocks(ids, state.id, toId, lockedSet(), mode?.() ?? 'insert', disabled?.() ?? false)
    if (next) onReorder(next, state.id, toId)
  }

  const onPointerCancel = (event: PointerEvent): void => {
    if (!active || event.pointerId !== active.pointerId) return
    const state = active
    active = null
    endDrag(state)
  }

  const onTouchMove = (event: TouchEvent): void => {
    if (active?.started) event.preventDefault()
  }

  const setKeyboardPicked = (item: HTMLElement, picked: boolean): void => {
    item.classList.toggle('sortable-picked', picked)
    item.setAttribute('aria-grabbed', picked ? 'true' : 'false')
    if (picked) {
      item.setAttribute('aria-dropeffect', 'move')
      item.focus()
    } else {
      item.removeAttribute('aria-dropeffect')
    }
  }

  const applyKeyboardOrder = (next: string[], focusId: string): void => {
    const byId = new Map<string, HTMLElement>()
    for (const item of items()) byId.set(idOf(item), item)
    for (const id of next) {
      const item = byId.get(id)
      if (item) container.append(item)
    }
    byId.get(focusId)?.focus()
  }

  const onKeyDown = (event: KeyboardEvent): void => {
    if (disabled?.()) return
    const target = event.target instanceof Element ? event.target : null
    if (!target) return
    const item = target.closest<HTMLElement>('[data-sortable-id]')
    if (!item || !container.contains(item)) return
    if (target.closest('button, input, select, textarea, a, label')) return

    const id = idOf(item)
    const isPickKey = event.key === ' ' || event.key === 'Spacebar' || event.key === 'Enter'
    if (!keyboardDrag) {
      if (!isPickKey) return
      if (isLocked?.(id)) return
      event.preventDefault()
      const ids = items().map(idOf)
      keyboardDrag = { item, id, originalIds: ids }
      setKeyboardPicked(item, true)
      announce(`已拾起 ${itemLabel(item)}，第 ${ids.indexOf(id) + 1} 项，共 ${ids.length} 项。方向键移动，空格放下，Esc 取消`)
      return
    }

    if (event.key === 'Escape') {
      event.preventDefault()
      applyKeyboardOrder(keyboardDrag.originalIds, keyboardDrag.id)
      setKeyboardPicked(keyboardDrag.item, false)
      announce('已取消排序，顺序恢复原状')
      keyboardDrag = null
      return
    }
    if (isPickKey) {
      event.preventDefault()
      const dropped = keyboardDrag
      keyboardDrag = null
      setKeyboardPicked(dropped.item, false)
      const nextIds = items().map(idOf)
      const index = nextIds.indexOf(dropped.id)
      announce(`已放下，新位置第 ${index + 1} 项`)
      if (nextIds.join(',') !== dropped.originalIds.join(',')) {
        const toId = nextIds[index + 1] ?? nextIds[index - 1] ?? dropped.id
        onReorder(nextIds, dropped.id, toId)
      }
      return
    }

    const step = stepFor(event.key)
    if (!step) return
    event.preventDefault()
    const currentIds = items().map(idOf)
    const next = 'delta' in step ? resolveStep(currentIds, keyboardDrag.id, step.delta) : resolveEdge(currentIds, keyboardDrag.id, step.edge)
    if (!next) return
    applyKeyboardOrder(next, keyboardDrag.id)
    const index = next.indexOf(keyboardDrag.id)
    announce(`已移动到第 ${index + 1} 项，共 ${next.length} 项`)
  }

  container.addEventListener('pointerdown', onPointerDown)
  container.addEventListener('keydown', onKeyDown)
  container.addEventListener('pointermove', onPointerMove)
  container.addEventListener('pointerup', onPointerUp)
  container.addEventListener('pointercancel', onPointerCancel)
  container.addEventListener('touchmove', onTouchMove, { passive: false })

  return {
    destroy: () => {
      container.removeEventListener('pointerdown', onPointerDown)
      container.removeEventListener('keydown', onKeyDown)
      live.remove()
      container.removeEventListener('pointermove', onPointerMove)
      container.removeEventListener('pointerup', onPointerUp)
      container.removeEventListener('pointercancel', onPointerCancel)
      container.removeEventListener('touchmove', onTouchMove)
      if (active) endDrag(active)
      active = null
      keyboardDrag = null
    },
  }
}
