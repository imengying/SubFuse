/**
 * 拖拽排序（Pointer Events，零依赖）。
 *
 * 为什么不引 dnd-kit：它连同 react 适配层会把首屏 JS 从 25 KiB 推到 60 KiB+，
 * 而这里只需要「拖动一行、松手后给出新顺序」这一件事。
 *
 * 设计要点：
 *   - 用 Pointer Events 而不是 HTML5 拖放：触摸设备原生支持，也不必处理 dragstart 的数据传输
 *   - 位移超过阈值（6px）才开始拖，否则视为点击（chip 里的按钮还能正常点）
 *   - 拖动中给原项加半透明样式，并用 transform 跟随指针，避免触发重排抖动
 *   - 落点用「指针位置 vs 各项中点」判定，而不是依赖浏览器给的 elementFromPoint
 *   - 松手后用 resolveDrop 计算新顺序（纯函数在 sortable-order.ts，可单测）
 *   - 键盘排序：焦点在可排序项上时，空格/回车拾起，↑↓（或 Home/End 跳到首尾）移动，再按空格放下，
 *     Esc 取消；拾起与移动都会通过 aria-live 区域播报位置，不必依赖拖拽
 */
import { resolveDrop, resolveEdge, resolveStep } from './sortable-order'

/** 超过这个位移才认为是拖动，避免把点击误判成拖拽 */
const DRAG_THRESHOLD_PX = 6

export interface SortableListOptions {
  /** 列表容器；其直接子元素的 data-sortable-id 参与排序 */
  container: HTMLElement
  /** 允许作为拖拽把手的元素选择器；不传则整项可拖 */
  handleSelector?: string
  /** 排序被禁止（例如正在保存） */
  disabled?: () => boolean
  /** 顺序变化时回调（新顺序的 id 数组） */
  onReorder: (nextIds: string[], fromId: string, toId: string) => void
  /** 拖动开始/结束（可用来加样式类） */
  onDragStateChange?: (dragging: boolean) => void
}

export interface SortableListHandle {
  destroy(): void
}

/** 键盘拾起状态（与指针拖拽互斥，避免两者同时生效） */
interface KeyboardDrag {
  item: HTMLElement
  id: string
  originalIds: string[]
}

/** 按键名取移动步长；不是移动键时返回 null */
function stepFor(key: string): { delta: number } | { edge: 'first' | 'last' } | null {
  switch (key) {
    case 'ArrowUp':
      return { delta: -1 }
    case 'ArrowDown':
      return { delta: 1 }
    case 'Home':
      return { edge: 'first' }
    case 'End':
      return { edge: 'last' }
    default:
      return null
  }
}

/**
 * 在容器上挂载拖拽排序。列表内容可以随时被替换（每次重渲染），
 * 监听挂在容器上（事件委托），不需要每项单独绑定。
 */
export function makeSortable(options: SortableListOptions): SortableListHandle {
  const { container, handleSelector, disabled, onReorder, onDragStateChange } = options

  interface Active {
    pointerId: number
    item: HTMLElement
    id: string
    startX: number
    startY: number
    started: boolean
    originRect: DOMRect
    ghost: HTMLElement | null
  }

  let active: Active | null = null
  let keyboardDrag: KeyboardDrag | null = null

  // 读屏播报：键盘排序的每一步都写进这个 aria-live 区域
  const live = document.createElement('div')
  live.className = 'sr-only'
  live.setAttribute('role', 'status')
  live.setAttribute('aria-live', 'polite')
  live.setAttribute('aria-atomic', 'true')
  container.append(live)
  const announce = (text: string): void => {
    live.textContent = text
  }
  /** 播报用的项名：有 aria-label 取第一段，否则退化为文本 */
  const itemLabel = (item: HTMLElement): string => {
    const label = item.getAttribute('aria-label')
    if (label) return label.split('，')[0] ?? label
    return (item.textContent ?? '').replace(/\s+/g, ' ').trim()
  }

  const items = (): HTMLElement[] =>
    [...container.children].filter((node): node is HTMLElement => node instanceof HTMLElement && node.dataset.sortableId !== undefined)

  const idOf = (node: HTMLElement): string => node.dataset.sortableId ?? ''

  /** 指针落在哪一项上：按各条中点判断（比 elementFromPoint 稳定，不受 ghost 遮挡影响） */
  const itemAt = (clientY: number, clientX: number): HTMLElement | null => {
    let best: HTMLElement | null = null
    let bestDistance = Number.POSITIVE_INFINITY
    for (const item of items()) {
      if (item === active?.item) continue
      const rect = item.getBoundingClientRect()
      const insideY = clientY >= rect.top && clientY <= rect.bottom
      const insideX = clientX >= rect.left && clientX <= rect.right
      if (insideY && insideX) return item
      const distance = Math.abs(clientY - (rect.top + rect.bottom) / 2)
      if (distance < bestDistance) {
        bestDistance = distance
        best = item
      }
    }
    return best
  }

  /** 拖动中的视觉反馈：原项半透明，跟进指针的是同一个元素（改动 transform） */
  const startDrag = (state: Active): void => {
    state.started = true
    state.item.classList.add('sortable-dragging')
    state.item.style.zIndex = '2'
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
    if (state.started) onDragStateChange?.(false)
  }

  const onPointerDown = (event: PointerEvent): void => {
    // 只接主键/触摸；右键不拖
    if (event.button !== 0) return
    if (disabled?.()) return
    if (active) return

    const target = event.target instanceof Element ? event.target : null
    if (!target) return
    // 落在按钮/输入框上时不启动拖拽：那些控件自己要用指针事件
    if (target.closest('button, input, select, textarea, a, label')) return

    const item = target.closest<HTMLElement>('[data-sortable-id]')
    if (!item || !container.contains(item)) return
    if (handleSelector && !target.closest(handleSelector)) return

    active = {
      pointerId: event.pointerId,
      item,
      id: idOf(item),
      startX: event.clientX,
      startY: event.clientY,
      started: false,
      originRect: item.getBoundingClientRect(),
      ghost: null,
    }
  }

  const onPointerMove = (event: PointerEvent): void => {
    if (!active || event.pointerId !== active.pointerId) return
    const dx = event.clientX - active.startX
    const dy = event.clientY - active.startY
    if (!active.started) {
      if (Math.hypot(dx, dy) < DRAG_THRESHOLD_PX) return
      // 拖动开始前就捕获指针：离开容器也能收到 pointerup
      try {
        active.item.setPointerCapture(event.pointerId)
      } catch {
        // 某些环境不支持捕获，退化为普通事件即可
      }
      startDrag(active)
    }
    event.preventDefault()
    active.item.style.transform = `translate(${dx}px, ${dy}px)`
  }

  const onPointerUp = (event: PointerEvent): void => {
    if (!active || event.pointerId !== active.pointerId) return
    const state = active
    active = null
    try {
      state.item.releasePointerCapture(event.pointerId)
    } catch {
      // 忽略未捕获的情况
    }
    endDrag(state)
    if (!state.started) return

    const over = itemAt(event.clientY, event.clientX)
    if (!over) return
    const toId = idOf(over)
    const currentIds = items().map(idOf)
    const next = resolveDrop(currentIds, state.id, toId, disabled?.() ?? false, 'insert')
    if (next) onReorder(next, state.id, toId)
  }

  const onPointerCancel = (event: PointerEvent): void => {
    if (!active || event.pointerId !== active.pointerId) return
    const state = active
    active = null
    endDrag(state)
  }

  // 拖拽期间浏览器可能尝试滚动/选中文本：禁止掉，避免手机上手势被抢走
  const onTouchMove = (event: TouchEvent): void => {
    if (active?.started) event.preventDefault()
  }

  /** 键盘拾起时给項目的视觉与语义标记（与拖拽的样式一致，靠 CSS 区分） */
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

  /** 键盘顺序变化：重排 DOM、更新 aria 状态、回调 onReorder */
  const applyKeyboardOrder = (next: string[], focusId: string): void => {
    const byId = new Map<string, HTMLElement>()
    for (const item of items()) byId.set(idOf(item), item)
    for (const id of next) {
      const item = byId.get(id)
      if (item) container.append(item)
    }
    // append 会把元素在 DOM 里挪位，焦点会掉到 body —— 不还原的话后续按键都收不到
    byId.get(focusId)?.focus()
  }

  const onKeyDown = (event: KeyboardEvent): void => {
    if (disabled?.()) return
    const target = event.target instanceof Element ? event.target : null
    if (!target) return
    const item = target.closest<HTMLElement>('[data-sortable-id]')
    if (!item || !container.contains(item)) return
    // 只处理焦点就在可排序项本身上的按键；项内输入框/按钮自己要用键盘
    // （顺序与 pointerdown 保持一致：落在交互控件上就不接管）
    if (target.closest('button, input, select, textarea, a, label')) return

    const isPickKey = event.key === ' ' || event.key === 'Spacebar' || event.key === 'Enter'
    if (!keyboardDrag) {
      if (!isPickKey) return
      event.preventDefault()
      const ids = items().map(idOf)
      keyboardDrag = { item, id: idOf(item), originalIds: ids }
      setKeyboardPicked(item, true)
      announce(`已拾起 ${itemLabel(item)}，第 ${ids.indexOf(idOf(item)) + 1} 项，共 ${ids.length} 项。方向键移动，空格放下，Esc 取消`)
      return
    }

    if (event.key === 'Escape') {
      event.preventDefault()
      // 取消：回到拾起前的顺序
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
      // 只有顺序真的变了才回调：避免单纯「拾起又放下」也触发一次保存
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
    const moved = keyboardDrag.item
    const currentLabel = moved.getAttribute('aria-label')
    if (currentLabel) {
      moved.setAttribute('aria-label', currentLabel.replace(/第 \d+ 项/, `第 ${index + 1} 项`))
    }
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
