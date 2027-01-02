/**
 * 订阅管理：
 * - 「节点管理」模式：直接新建/管理订阅与节点选择，载入时已选节点置顶；勾选/取消时原地不动，刷新或重新载入后再置顶
 * - 「排序画布」模式：MD3 卡片网格画布，支持 3/4/5 列切换、自动补位/直接互换、点击锁定、按地区排序与按源高亮
 */
import { el, icon, ICONS } from '../ui/dom'
import { makeSortable } from '../ui/sortable'
import { applyVisibleOrder, autoOrderByRegion, type DragDropMode } from '../ui/sortable-order'
import {
  badge,
  button,
  confirmDialog,
  field,
  note,
  openDialog,
  protocolBadge,
  segmented,
  switchField,
  textInput,
} from '../ui/components'
import { card } from '../ui/parts'
import { apiErrorMessage, type ApiClient } from '../api'
import { toast } from '../ui/toast'
import type { AppState, NodeItem, ProfileBundle } from '../types'

export interface ProfilesViewState {
  expandedProfiles: Set<number>
  pending: Set<Promise<unknown>>
  mode: 'manage' | 'sort'
  sortProfileId: number | null
}

type BindingMeta = { position: number; name_override: string | null; enabled: boolean }
type GridColumns = 3 | 4 | 5

const PICKER_PAGE = 80
const GRID_COLUMNS_KEY = 'subfuse-canvas-columns'
const AUTO_FILL_KEY = 'subfuse-canvas-autofill'
const COLUMN_PRESETS: readonly GridColumns[] = [3, 4, 5]

function readGridColumns(): GridColumns {
  try {
    const raw = Number.parseInt(window.localStorage.getItem(GRID_COLUMNS_KEY) ?? '', 10)
    if (raw === 3 || raw === 4 || raw === 5) return raw
  } catch {}
  return 4
}

function saveGridColumns(cols: GridColumns): void {
  try {
    window.localStorage.setItem(GRID_COLUMNS_KEY, String(cols))
  } catch {}
}

function readAutoFill(): boolean {
  try {
    const raw = (window.localStorage.getItem(AUTO_FILL_KEY) ?? '').trim().toLowerCase()
    if (!raw) return true
    return raw !== '0' && raw !== 'false' && raw !== 'off'
  } catch {}
  return true
}

function saveAutoFill(on: boolean): void {
  try {
    window.localStorage.setItem(AUTO_FILL_KEY, on ? '1' : '0')
  } catch {}
}

export function renderProfiles(
  api: ApiClient,
  state: AppState,
  nodes: NodeItem[],
  view: ProfilesViewState,
  reload: () => Promise<void>,
  syncStateSilent: () => Promise<void>,
  create = false,
): HTMLElement {
  const profiles = state.profiles ?? []
  const hasProfiles = profiles.length > 0
  const enabledSources = new Map(state.sources.filter((s) => s.enabled === 1).map((s) => [String(s.id), s.name]))
  const allSources = new Map(state.sources.map((s) => [s.id, s.name]))
  const activePool = nodes.filter((n) => n.status === 'active' && enabledSources.has(String(n.source_id)))
  const nodeByKey = new Map(nodes.map((n) => [n.node_key, n]))
  const activeKeys = new Set(activePool.map((n) => n.node_key))

  const nodeName = (key: string): string => {
    const n = nodeByKey.get(key)
    return n ? (n.display_name ?? n.name) : `${key.slice(0, 10)}…`
  }

  const contentHost = el('div', { class: 'stack' })
  const toolbarCount = el('span', { class: 'muted text-xs' })
  let canvasSortable: { destroy(): void } | null = null

  const disposeCanvasSortable = (): void => {
    canvasSortable?.destroy()
    canvasSortable = null
  }

  const trackSave = <T,>(promise: Promise<T>): Promise<T> => {
    view.pending.add(promise)
    void promise.finally(() => view.pending.delete(promise))
    return promise
  }

  const saveProfileSelections = async (
    profile: ProfileBundle,
    bindings: Map<string, BindingMeta>,
  ): Promise<void> => {
    const ordered = [...bindings.entries()].sort((a, b) => a[1].position - b[1].position)
    const selections = ordered.map(([node_key, meta], position) => ({
      node_key,
      position,
      name_override: meta.name_override,
      enabled: meta.enabled,
    }))
    await api.put(`/api/profiles/${profile.id}`, { selections })
    profile.nodes = selections.map((s) => ({
      profile_id: profile.id,
      node_key: s.node_key,
      position: s.position,
      name_override: s.name_override,
      enabled: s.enabled ? 1 : 0,
    }))
    profile.node_count = selections.filter((s) => s.enabled && activeKeys.has(s.node_key)).length
    void syncStateSilent()
  }

  const openProfileEditor = (profile: ProfileBundle | null) => {
    let enabled = profile ? profile.enabled : true
    const nameInput = textInput(profile?.name ?? '', '订阅名称')
    const errorHost = el('div')

    openDialog({
      title: profile ? '编辑订阅' : '新建订阅',
      content: el(
        'div',
        { class: 'stack-sm' },
        field({ label: '名称' }, nameInput),
        switchField('启用', enabled, (value) => {
          enabled = value
        }),
        errorHost,
      ),
      actions: [
        { label: '取消', onClick: () => undefined },
        {
          label: profile ? '保存' : '创建',
          variant: 'primary',
          onClick: async () => {
            errorHost.replaceChildren()
            const name = nameInput.value.trim()
            if (!name) {
              errorHost.append(note('订阅名称不能为空', 'danger', { alert: true }))
              return false
            }
            try {
              if (profile) {
                await api.put(`/api/profiles/${profile.id}`, { name, enabled })
                toast('订阅已保存', 'success')
              } else {
                const res = await api.post<{ id: number }>('/api/profiles', { name, enabled })
                if (res?.id) {
                  view.expandedProfiles.add(res.id)
                  view.mode = 'manage'
                }
                toast('订阅已创建', 'success')
              }
              await reload()
            } catch (err) {
              errorHost.append(note(apiErrorMessage(err), 'danger', { alert: true }))
              return false
            }
          },
        },
      ],
    })
  }

  if (create) openProfileEditor(null)

  // -------------------------------------------------------------------------
  // 模式一：节点管理（载入时已选置顶，勾选/取消原地不动，刷新或重新载入后再置顶）
  // -------------------------------------------------------------------------
  const createProfileCard = (profile: ProfileBundle): HTMLElement => {
    const cardHost = el('div', { class: 'group-card' })
    const summaryHost = el('div', { class: 'group-head-row' })
    const bodyHost = el('div')
    const bodyId = `pm-body-${profile.id}`

    let expanded = view.expandedProfiles.has(profile.id)
    let search = ''
    let sourceFilter = 'all'
    let visible = PICKER_PAGE
    let saving = false
    let dirty = false
    let cleared: Map<string, BindingMeta> | null = null
    let saveError = ''
    let bindings = new Map<string, BindingMeta>(
      (profile.nodes ?? []).map((n, i) => [
        n.node_key,
        { position: n.position ?? i, name_override: n.name_override, enabled: n.enabled !== 0 },
      ]),
    )
    // 展开/载入时的顺序快照：操作期间勾选与取消不跳动，重新载入或再次展开时再置顶
    let pinnedOrder: string[] = []
    let pinnedSet = new Set<string>()

    let mountedBody: HTMLElement | null = null
    let bulkMetaEl: HTMLElement | null = null
    let bindAllBtn: HTMLButtonElement | null = null
    let invertBtn: HTMLButtonElement | null = null
    let clearBtn: HTMLButtonElement | null = null
    let undoBtn: HTMLButtonElement | null = null
    let pickerHost: HTMLElement | null = null
    let moreHost: HTMLElement | null = null
    let errorSlot: HTMLElement | null = null

    type PickerRowRefs = {
      rowEl: HTMLElement
      cb: HTMLInputElement
      input: HTMLInputElement
      offBadge: HTMLElement
      rightWrap: HTMLElement
      toggleBtn: HTMLButtonElement | null
      displayName: string
    }
    const pickerRows = new Map<string, PickerRowRefs>()

    const activeBoundCount = (): number => {
      let count = 0
      for (const [k, meta] of bindings) {
        if (meta.enabled && activeKeys.has(k)) count += 1
      }
      return count
    }

    const detailSummaryText = (): string => {
      const total = bindings.size
      const usable = activeBoundCount()
      if (saving) return '保存中…'
      if (total === 0) return '已选 0'
      return usable === total ? `已选 ${total}` : `已选 ${total}（可用 ${usable}）`
    }

    const syncRowState = (nodeKey: string): void => {
      const refs = pickerRows.get(nodeKey)
      if (!refs) return
      const bound = bindings.get(nodeKey)
      refs.cb.checked = Boolean(bound)
      refs.rowEl.className = bound
        ? bound.enabled
          ? 'pn-row pn-row-bound'
          : 'pn-row pn-row-bound pn-row-off'
        : 'pn-row'
      refs.input.disabled = !bound
      refs.input.placeholder = bound ? '别名' : '勾选后设别名'
      if (!bound) refs.input.value = ''
      else if (document.activeElement !== refs.input) refs.input.value = bound.name_override ?? ''
      refs.offBadge.hidden = !(bound && !bound.enabled)

      if (bound && !refs.toggleBtn) {
        const btn = el(
          'button',
          {
            class: 'icon-act pn-toggle-btn',
            attrs: { type: 'button' },
            on: {
              click: () => {
                const current = bindings.get(nodeKey)
                if (!current) return
                current.enabled = !current.enabled
                syncRowState(nodeKey)
                saveBindings()
              },
            },
          },
        ) as HTMLButtonElement
        refs.toggleBtn = btn
        refs.rightWrap.append(btn)
      }
      if (bound && refs.toggleBtn) {
        refs.toggleBtn.title = bound.enabled ? '停用' : '启用'
        refs.toggleBtn.setAttribute('aria-label', `${bound.enabled ? '停用' : '启用'} ${refs.displayName}`)
        refs.toggleBtn.replaceChildren(icon(bound.enabled ? ICONS.pause : ICONS.play, 18))
      } else if (!bound && refs.toggleBtn) {
        refs.toggleBtn.remove()
        refs.toggleBtn = null
      }
    }

    const syncControls = (): void => {
      if (bulkMetaEl) bulkMetaEl.textContent = detailSummaryText()
      if (bindings.size && !saving) cleared = null
      if (clearBtn) clearBtn.disabled = saving || bindings.size === 0
      if (undoBtn) undoBtn.style.display = cleared && !bindings.size && !saving ? '' : 'none'
      if (bindAllBtn) bindAllBtn.disabled = filteredActivePool().length === 0
      if (invertBtn) invertBtn.disabled = filteredActivePool().length === 0
      if (errorSlot) {
        if (saveError) errorSlot.replaceChildren(note(saveError, 'danger', { alert: true }))
        else errorSlot.replaceChildren()
      }
    }

    const flush = async (): Promise<void> => {
      if (saving) return
      saving = true
      saveError = ''
      syncControls()
      renderHead()
      try {
        while (dirty) {
          dirty = false
          await saveProfileSelections(profile, bindings)
        }
      } catch (err) {
        saveError = apiErrorMessage(err)
        toast(saveError, 'danger')
      } finally {
        saving = false
        renderHead()
        syncControls()
      }
    }

    const saveBindings = (): void => {
      dirty = true
      syncControls()
      renderHead()
      if (!saving) void trackSave(flush())
    }

    const bind = (key: string): void => {
      if (bindings.has(key)) return
      const nextPos = Math.max(-1, ...[...bindings.values()].map((b) => b.position)) + 1
      bindings.set(key, { position: nextPos, name_override: null, enabled: true })
      syncRowState(key)
      saveBindings()
    }

    const unbind = (key: string): void => {
      if (!bindings.delete(key)) return
      syncRowState(key)
      saveBindings()
    }

    const matchesFilter = (n: NodeItem): boolean => {
      if (sourceFilter !== 'all' && String(n.source_id) !== sourceFilter) return false
      if (!search) return true
      const needle = search.toLowerCase()
      const override = bindings.get(n.node_key)?.name_override ?? ''
      const haystack = `${n.display_name ?? ''} ${n.name} ${override} ${n.server} ${n.protocol}`.toLowerCase()
      return haystack.includes(needle)
    }

    /** 活跃可勾选节点池（供批量全选/反选） */
    const filteredActivePool = (): NodeItem[] => activePool.filter(matchesFilter)

    /** 稳定列表顺序：展开/载入时已选节点置顶，操作过程中位置固定不变 */
    const orderedPickerRows = (): { nodeKey: string; node: NodeItem | null; active: boolean }[] => {
      const top: { nodeKey: string; node: NodeItem | null; active: boolean }[] = []
      for (const key of pinnedOrder) {
        const item = nodeByKey.get(key) ?? null
        if (item) {
          if (!matchesFilter(item)) continue
        } else if (sourceFilter !== 'all' || (search && !key.toLowerCase().includes(search.toLowerCase()))) {
          continue
        }
        top.push({ nodeKey: key, node: item, active: activeKeys.has(key) })
      }
      const rest: { nodeKey: string; node: NodeItem | null; active: boolean }[] = []
      for (const n of activePool) {
        if (pinnedSet.has(n.node_key)) continue
        if (!matchesFilter(n)) continue
        rest.push({ nodeKey: n.node_key, node: n, active: true })
      }
      return [...top, ...rest]
    }

    const rebuildPicker = (): void => {
      if (!mountedBody || !pickerHost || !moreHost) return
      const prevScroll = pickerHost.scrollTop
      syncControls()

      const rows = orderedPickerRows()
      pickerRows.clear()
      const pickerNodes: Node[] = []
      if (rows.length === 0) {
        pickerNodes.push(
          el('div', {
            class: 'muted text-xs',
            style: 'padding: 16px; text-align: center;',
            text: activePool.length === 0 ? '暂无可用节点' : '无匹配节点',
          }),
        )
      }

      let shownCount = 0
      for (const entry of rows) {
        if (shownCount >= visible) break
        shownCount += 1
        const { nodeKey, node, active } = entry
        const bound = bindings.get(nodeKey)
        const displayName = node ? (node.display_name ?? node.name) : `${nodeKey.slice(0, 10)}…`
        const srcName = node ? (allSources.get(node.source_id) ?? '') : ''

        const cb = el('input', {
          attrs: { type: 'checkbox', checked: Boolean(bound) },
        }) as HTMLInputElement
        cb.checked = Boolean(bound)
        cb.addEventListener('change', () => {
          if (cb.checked) bind(nodeKey)
          else unbind(nodeKey)
        })

        const overrideInput = el('input', {
          class: 'pn-override',
          attrs: {
            type: 'text',
            placeholder: bound ? '别名' : '勾选后设别名',
            disabled: !bound,
            'aria-label': `${displayName} 的订阅别名`,
          },
        }) as HTMLInputElement
        overrideInput.value = bound?.name_override ?? ''
        overrideInput.addEventListener('change', () => {
          const current = bindings.get(nodeKey)
          if (!current) return
          const next = overrideInput.value.trim() || null
          if (next === current.name_override) return
          current.name_override = next
          saveBindings()
        })

        const offBadge = badge('已停用', 'default')
        offBadge.hidden = !(bound && !bound.enabled)

        const rightWrap = el('div', { class: 'pn-row-right' }, overrideInput)
        const rowEl = el(
          'div',
          { class: 'pn-row' },
          el(
            'label',
            {},
            cb,
            el('span', { class: 'pn-name', text: displayName }),
            node ? protocolBadge(node.protocol) : null,
            !active ? badge('不可用', 'warn') : null,
            offBadge,
            srcName ? el('span', { class: 'pn-source muted text-2xs', text: srcName }) : null,
          ),
          rightWrap,
        )

        pickerRows.set(nodeKey, {
          rowEl,
          cb,
          input: overrideInput,
          offBadge,
          rightWrap,
          toggleBtn: null,
          displayName,
        })
        syncRowState(nodeKey)
        pickerNodes.push(rowEl)
      }
      pickerHost.replaceChildren(...pickerNodes)
      if (prevScroll > 0) pickerHost.scrollTop = prevScroll

      const footerChildren: (Node | null)[] = [
        bulkMetaEl,
        rows.length > visible
          ? el('span', { class: 'muted-45 text-2xs', text: `· 显示 ${visible} / ${rows.length}` })
          : null,
        el('span', { class: 'spacer' }),
        rows.length > visible
          ? el('button', {
              class: 'btn btn-sm',
              text: '加载更多',
              attrs: { type: 'button' },
              on: {
                click: () => {
                  visible += PICKER_PAGE
                  rebuildPicker()
                },
              },
            })
          : null,
      ]
      moreHost.replaceChildren(el('div', { class: 'row-wrap' }, ...footerChildren))
    }

    const mountOrUnmountBody = (): void => {
      if (!expanded) {
        mountedBody = null
        bulkMetaEl = null
        bindAllBtn = null
        invertBtn = null
        clearBtn = null
        undoBtn = null
        pickerHost = null
        pickerRows.clear()
        moreHost = null
        errorSlot = null
        bodyHost.replaceChildren()
        return
      }
      if (!mountedBody) {
        pinnedOrder = [...bindings.entries()].sort((a, b) => a[1].position - b[1].position).map(([k]) => k)
        pinnedSet = new Set(pinnedOrder)

        bulkMetaEl = el('span', { class: 'muted text-xs', attrs: { role: 'status' } })
        const changeSelection = (invert: boolean) => {
          let next = Math.max(-1, ...[...bindings.values()].map((b) => b.position)) + 1
          for (const n of filteredActivePool()) {
            if (!bindings.has(n.node_key)) {
              bindings.set(n.node_key, { position: next++, name_override: null, enabled: true })
              syncRowState(n.node_key)
            } else if (invert) {
              bindings.delete(n.node_key)
              syncRowState(n.node_key)
            }
          }
          saveBindings()
        }
        bindAllBtn = button({ label: '全选', variant: 'tonal', size: 'sm', onClick: () => changeSelection(false) })
        invertBtn = button({ label: '反选', size: 'sm', onClick: () => changeSelection(true) })
        clearBtn = button({
          label: '清空',
          size: 'sm',
          onClick: async () => {
            const ok = await confirmDialog({
              title: `清空「${profile.name}」的节点？`,
              description: `移除全部 ${bindings.size} 个绑定，不影响节点池。`,
              confirmLabel: '清空',
              danger: true,
            })
            if (!ok) return
            cleared = bindings
            const prevKeys = [...bindings.keys()]
            bindings = new Map()
            for (const k of prevKeys) syncRowState(k)
            saveBindings()
          },
        })
        undoBtn = button({
          label: '撤销',
          size: 'sm',
          onClick: () => {
            if (!cleared || saving) return
            bindings = cleared
            for (const k of bindings.keys()) syncRowState(k)
            saveBindings()
          },
        })

        const sources = el(
          'select',
          { class: 'select', attrs: { 'aria-label': '按来源筛选节点' } },
          el('option', { text: '全部来源', attrs: { value: 'all' } }),
          ...[...enabledSources].map(([id, name]) => el('option', { text: name, attrs: { value: id } })),
        ) as HTMLSelectElement
        sources.value = sourceFilter
        sources.addEventListener('change', () => {
          sourceFilter = sources.value
          visible = PICKER_PAGE
          rebuildPicker()
        })
        const searchInput = textInput(search, '搜索节点')
        searchInput.addEventListener('input', () => {
          search = searchInput.value.trim()
          visible = PICKER_PAGE
          rebuildPicker()
        })
        const searchBox = el('div', { class: 'toolbar-search' }, searchInput)

        const pickerToolbar = el(
          'div',
          { class: 'toolbar' },
          searchBox,
          sources,
          el('div', { class: 'toolbar-actions' }, bindAllBtn, invertBtn, clearBtn, undoBtn),
        )

        pickerHost = el('div', { class: 'member-picker' })
        moreHost = el('div')
        errorSlot = el('div')

        mountedBody = el(
          'div',
          { class: 'profile-nodes-body', attrs: { id: bodyId } },
          pickerToolbar,
          pickerHost,
          moreHost,
          errorSlot,
        )
        bodyHost.replaceChildren(mountedBody)
      }
      rebuildPicker()
    }

    const toggle = (): void => {
      expanded = !expanded
      if (expanded) view.expandedProfiles.add(profile.id)
      else view.expandedProfiles.delete(profile.id)
      renderHead()
      mountOrUnmountBody()
    }

    const renderHead = (): void => {
      const count = activeBoundCount()
      const summaryTrigger = el(
        'div',
        {
          class: 'group-summary',
          attrs: {
            role: 'button',
            tabindex: '0',
            'aria-expanded': expanded ? 'true' : 'false',
            'aria-controls': bodyId,
          },
          on: {
            click: toggle,
            keydown: (event) => {
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault()
                toggle()
              }
            },
          },
        },
        el('span', { class: 'chevron' }, icon(ICONS.chevron, 20)),
        el(
          'div',
          { class: 'row-wrap group-summary-main' },
          el('strong', { text: profile.name }),
          !profile.enabled ? badge('停用', 'danger') : null,
          badge(`${count} 节点`, count > 0 ? 'ok' : 'warn'),
        ),
      )

      const actions = el(
        'div',
        { class: 'group-head-actions' },
        el(
          'button',
          {
            class: 'icon-act',
            attrs: { type: 'button', title: '编辑订阅', 'aria-label': `编辑 ${profile.name}` },
            on: { click: () => openProfileEditor(profile) },
          },
          icon(ICONS.edit, 18),
        ),
        el(
          'button',
          {
            class: 'icon-act icon-act-danger',
            attrs: { type: 'button', title: '删除订阅', 'aria-label': `删除 ${profile.name}` },
            on: {
              click: async () => {
                const confirmed = await confirmDialog({
                  title: `删除订阅「${profile.name}」？`,
                  description: '关联的节点绑定将一并删除。',
                  confirmLabel: '删除',
                  danger: true,
                })
                if (!confirmed) return
                try {
                  await api.del(`/api/profiles/${profile.id}`)
                  view.expandedProfiles.delete(profile.id)
                  if (view.sortProfileId === profile.id) view.sortProfileId = null
                  toast('订阅已删除', 'success')
                  await reload()
                } catch (err) {
                  toast(apiErrorMessage(err), 'danger')
                }
              },
            },
          },
          icon(ICONS.trash, 18),
        ),
      )

      summaryHost.replaceChildren(summaryTrigger, actions)
    }

    renderHead()
    mountOrUnmountBody()
    cardHost.append(summaryHost, bodyHost)
    return cardHost
  }

  const renderManageMode = (): void => {
    disposeCanvasSortable()
    toolbarCount.textContent = `共 ${profiles.length} 个订阅`
    if (!hasProfiles) {
      contentHost.replaceChildren(
        el(
          'div',
          { class: 'empty' },
          el('strong', { text: '暂无订阅' }),
          el('span', { text: '点击「新建订阅」开始' }),
        ),
      )
      return
    }
    contentHost.replaceChildren(...profiles.map((p) => createProfileCard(p)))
  }

  // -------------------------------------------------------------------------
  // 模式二：MD3 节点排序画布
  // -------------------------------------------------------------------------
  const renderSortCanvasMode = (): void => {
    disposeCanvasSortable()
    if (!hasProfiles) {
      renderManageMode()
      return
    }
    toolbarCount.textContent = `共 ${profiles.length} 个订阅`

    let selectedProfile = profiles.find((p) => p.id === view.sortProfileId) ?? profiles[0]
    view.sortProfileId = selectedProfile.id

    let columns: GridColumns = readGridColumns()
    let autoFill = readAutoFill()
    let query = ''
    let highlightSourceId: number | null = null
    let lockedKeys = new Set<string>()
    let saving = false
    let dirty = false
    let overKey: string | null = null

    let bindings = new Map<string, BindingMeta>(
      (selectedProfile.nodes ?? []).map((n, i) => [
        n.node_key,
        { position: n.position ?? i, name_override: n.name_override, enabled: n.enabled !== 0 },
      ]),
    )

    const statusEl = el('span', { class: 'muted text-xs', attrs: { role: 'status' } })
    const modeHintEl = el('span', { class: 'muted-45 text-xs' })
    const sourceChipsHost = el('div', { class: 'row-wrap canvas-source-chips' })
    const gridHost = el('div', { class: 'canvas-grid-wrap' })
    const errorHost = el('div')

    const orderedKeys = (): string[] =>
      [...bindings.entries()].sort((a, b) => a[1].position - b[1].position).map(([k]) => k)

    const cardLabel = (key: string): string => {
      const meta = bindings.get(key)
      return meta?.name_override || nodeName(key)
    }

    const flushCanvas = async (): Promise<void> => {
      if (saving) return
      saving = true
      statusEl.textContent = '正在保存排序…'
      try {
        while (dirty) {
          dirty = false
          await saveProfileSelections(selectedProfile, bindings)
        }
        errorHost.replaceChildren()
        syncStatus()
      } catch (err) {
        const msg = apiErrorMessage(err)
        errorHost.replaceChildren(note(msg, 'danger', { alert: true }))
        toast(msg, 'danger')
      } finally {
        saving = false
        syncStatus()
      }
    }

    const commitOrder = (nextFullOrder: string[]): void => {
      nextFullOrder.forEach((key, idx) => {
        const meta = bindings.get(key)
        if (meta) meta.position = idx
      })
      dirty = true
      renderGrid()
      if (!saving) void trackSave(flushCanvas())
    }

    const syncStatus = (): void => {
      const total = bindings.size
      const lockedCount = lockedKeys.size
      if (saving) {
        statusEl.textContent = '正在保存排序…'
      } else {
        const lockNote = lockedCount > 0 ? ` · 已锁定 ${lockedCount} 个` : ''
        statusEl.textContent = `共 ${total} 个节点${lockNote}`
      }
      modeHintEl.textContent = autoFill ? '拖动让位 · 轻点锁定' : '拖动互换 · 轻点锁定'
    }

    const syncOverHighlight = (nextOver: string | null): void => {
      overKey = nextOver
      for (const node of gridHost.querySelectorAll<HTMLElement>('.canvas-card')) {
        node.classList.toggle('canvas-card-over', Boolean(overKey && node.dataset.sortableId === overKey))
      }
    }

    const renderSourceChips = (): void => {
      const counts = new Map<number, number>()
      for (const key of bindings.keys()) {
        const item = nodeByKey.get(key)
        if (!item) continue
        counts.set(item.source_id, (counts.get(item.source_id) ?? 0) + 1)
      }
      if (counts.size < 2) {
        highlightSourceId = null
        sourceChipsHost.replaceChildren()
        sourceChipsHost.hidden = true
        return
      }
      sourceChipsHost.hidden = false
      const chips: Node[] = [el('span', { class: 'muted-45 text-xs', text: '按源高亮' })]
      for (const [sid, count] of counts) {
        const name = allSources.get(sid) ?? `源 #${sid}`
        const active = highlightSourceId === sid
        const chipBtn = el(
          'button',
          {
            class: active ? 'btn btn-tonal btn-sm' : 'btn btn-sm',
            attrs: { type: 'button', 'aria-pressed': active ? 'true' : 'false' },
            on: {
              click: () => {
                highlightSourceId = active ? null : sid
                renderSourceChips()
                renderGrid()
              },
            },
          },
          el('span', { text: `${name} (${count})` }),
        )
        chips.push(chipBtn)
      }
      sourceChipsHost.replaceChildren(...chips)
    }

    const renderGrid = (): void => {
      disposeCanvasSortable()
      syncStatus()
      const fullOrder = orderedKeys()
      if (fullOrder.length === 0) {
        gridHost.replaceChildren(
          el(
            'div',
            { class: 'empty' },
            el('strong', { text: '订阅暂无节点' }),
            el('span', { text: '先在「节点管理」勾选节点' }),
            el('button', {
              class: 'btn btn-tonal btn-sm',
              text: '去选择',
              attrs: { type: 'button' },
              on: {
                click: () => {
                  view.expandedProfiles.add(selectedProfile.id)
                  view.mode = 'manage'
                  syncModeSegmented()
                  renderActiveMode()
                },
              },
            }),
          ),
        )
        return
      }

      const needle = query.trim().toLowerCase()
      const visibleKeys = fullOrder.filter((key) => {
        if (!needle) return true
        const item = nodeByKey.get(key)
        const meta = bindings.get(key)
        const hay = `${meta?.name_override ?? ''} ${item?.display_name ?? ''} ${item?.name ?? key} ${item?.protocol ?? ''} ${item?.server ?? ''}`.toLowerCase()
        return hay.includes(needle)
      })

      if (visibleKeys.length === 0) {
        gridHost.replaceChildren(
          el('div', { class: 'empty' }, el('strong', { text: `没有匹配「${query}」的节点` })),
        )
        return
      }

      const orderIndex = new Map(fullOrder.map((k, i) => [k, i]))
      const grid = el('div', {
        class: `canvas-grid canvas-cols-${columns}`,
        attrs: { role: 'list', 'aria-label': `${selectedProfile.name} 节点排序画布` },
      })

      for (const key of visibleKeys) {
        const meta = bindings.get(key)!
        const item = nodeByKey.get(key)
        const idx = orderIndex.get(key) ?? 0
        const locked = lockedKeys.has(key)
        const active = activeKeys.has(key)
        const display = cardLabel(key)
        const origin = nodeName(key)
        const renamed = Boolean(meta.name_override && meta.name_override !== origin)
        const highlighted = highlightSourceId !== null && item?.source_id === highlightSourceId
        const srcName = item ? (allSources.get(item.source_id) ?? '') : ''

        const classes = ['canvas-card']
        if (locked) classes.push('canvas-card-locked')
        if (highlighted) classes.push('canvas-card-highlighted')
        if (!meta.enabled || !active) classes.push('canvas-card-muted')

        const cardEl = el(
          'div',
          {
            class: classes.join(' '),
            dataset: { sortableId: key },
            attrs: {
              role: 'listitem',
              tabindex: '0',
              title: locked
                ? '已锁定位置：轻点解锁'
                : renamed
                  ? `${display}（原名：${origin}）· 轻点锁定，拖动排序`
                  : `${display} · 轻点锁定，拖动排序`,
              'aria-label': `${display}，第 ${idx + 1} 项，共 ${fullOrder.length} 项${locked ? '，已锁定' : ''}`,
            },
          },
          el(
            'div',
            { class: 'canvas-card-top' },
            el('span', { class: 'canvas-card-name', text: display }),
            locked ? el('span', { class: 'canvas-lock-icon' }, icon(ICONS.lock, 15)) : null,
            el('span', { class: 'canvas-card-index mono', text: String(idx + 1) }),
          ),
          el(
            'div',
            { class: 'canvas-card-bottom' },
            item ? protocolBadge(item.protocol) : null,
            srcName ? el('span', { class: 'canvas-card-source', text: srcName }) : null,
            locked ? badge('锁定', 'primary') : null,
            renamed ? badge('改名', 'default') : null,
            !active ? badge('不可用', 'warn') : null,
            !meta.enabled ? badge('停用', 'default') : null,
          ),
        )

        grid.append(cardEl)
      }

      gridHost.replaceChildren(grid)

      canvasSortable = makeSortable({
        container: grid,
        disabled: () => saving,
        mode: (): DragDropMode => (autoFill ? 'insert' : 'swap'),
        isLocked: (id) => lockedKeys.has(id),
        onTap: (id) => {
          if (lockedKeys.has(id)) lockedKeys.delete(id)
          else lockedKeys.add(id)
          renderGrid()
        },
        onOverChange: (overId) => syncOverHighlight(overId),
        onReorder: (nextVisible) => {
          const nextFull = applyVisibleOrder(fullOrder, visibleKeys, nextVisible)
          commitOrder(nextFull)
        },
      })
    }

    const profileSelector =
      profiles.length <= 5
        ? segmented(
            profiles.map((p) => ({
              value: String(p.id),
              label: p.name,
            })),
            String(selectedProfile.id),
            (val) => {
              view.sortProfileId = Number(val)
              renderSortCanvasMode()
            },
            '选择要排序的订阅',
          )
        : (() => {
            const sel = el(
              'select',
              { class: 'select', attrs: { 'aria-label': '选择要排序的订阅' } },
              ...profiles.map((p) =>
                el('option', {
                  text: p.name,
                  attrs: { value: String(p.id) },
                }),
              ),
            ) as HTMLSelectElement
            sel.value = String(selectedProfile.id)
            sel.addEventListener('change', () => {
              view.sortProfileId = Number(sel.value)
              renderSortCanvasMode()
            })
            return sel
          })()

    const colSegmented = segmented(
      COLUMN_PRESETS.map((c) => ({ value: String(c), label: `${c} 列` })),
      String(columns),
      (val) => {
        const next = Number(val) as GridColumns
        columns = next
        saveGridColumns(next)
        renderGrid()
      },
      '画布列数',
    )
    colSegmented.classList.add('canvas-cols-seg')

    const searchInput = textInput('', '搜索节点')
    searchInput.addEventListener('input', () => {
      query = searchInput.value
      renderGrid()
    })

    const regionSortBtn = button({
      label: '按地区',
      variant: 'tonal',
      iconPath: ICONS.globe,
      size: 'sm',
      onClick: () => {
        const items = orderedKeys().map((id) => ({ id, name: cardLabel(id) }))
        const next = autoOrderByRegion(items, lockedKeys)
        commitOrder(next)
        toast('已按地区重排未锁定节点', 'success')
      },
    })

    const resetBtn = button({
      label: '重置',
      iconPath: ICONS.reset,
      size: 'sm',
      onClick: async () => {
        const confirmed = await confirmDialog({
          title: `重置「${selectedProfile.name}」顺序？`,
          description: '未锁定节点恢复默认顺序。',
          confirmLabel: '重置',
        })
        if (!confirmed) return
        const poolOrder = new Map(nodes.map((n, i) => [n.node_key, i]))
        const current = orderedKeys()
        const unlockedSlots: number[] = []
        const unlockedKeys: string[] = []
        current.forEach((k, idx) => {
          if (!lockedKeys.has(k)) {
            unlockedSlots.push(idx)
            unlockedKeys.push(k)
          }
        })
        unlockedKeys.sort((a, b) => (poolOrder.get(a) ?? 99999) - (poolOrder.get(b) ?? 99999))
        const next = [...current]
        unlockedSlots.forEach((slot, i) => {
          const picked = unlockedKeys[i]
          if (picked !== undefined) next[slot] = picked
        })
        commitOrder(next)
        toast('已重置为默认顺序', 'success')
      },
    })

    const autoFillBtn = button({
      label: '自动补位',
      variant: autoFill ? 'tonal' : 'outline',
      iconPath: ICONS.swap,
      size: 'sm',
      onClick: () => {
        autoFill = !autoFill
        saveAutoFill(autoFill)
        autoFillBtn.classList.toggle('btn-tonal', autoFill)
        autoFillBtn.setAttribute('aria-pressed', autoFill ? 'true' : 'false')
        syncOverHighlight(null)
        syncStatus()
      },
    })
    autoFillBtn.setAttribute('aria-pressed', autoFill ? 'true' : 'false')

    const canvasControls = el(
      'div',
      { class: 'canvas-panel' },
      el('div', { class: 'toolbar' }, profileSelector, el('span', { class: 'spacer' }), colSegmented),
      el(
        'div',
        { class: 'toolbar' },
        el('div', { class: 'toolbar-search' }, searchInput),
        el('div', { class: 'row-wrap' }, regionSortBtn, resetBtn, autoFillBtn),
      ),
      sourceChipsHost,
      el('div', { class: 'row-wrap canvas-status-bar' }, statusEl, el('span', { class: 'spacer' }), modeHintEl),
      errorHost,
    )

    renderSourceChips()
    renderGrid()
    contentHost.replaceChildren(canvasControls, gridHost)
  }

  const renderActiveMode = (): void => {
    if (view.mode === 'sort') renderSortCanvasMode()
    else renderManageMode()
  }

  const modeSeg = segmented<'manage' | 'sort'>(
    [
      { value: 'manage', label: '节点管理' },
      { value: 'sort', label: '排序画布' },
    ],
    view.mode,
    (next) => {
      view.mode = next
      renderActiveMode()
    },
    '订阅管理工作模式',
  )

  const syncModeSegmented = (): void => {
    const tabs = modeSeg.querySelectorAll<HTMLButtonElement>('button[role="tab"]')
    tabs[0]?.setAttribute('aria-selected', view.mode === 'manage' ? 'true' : 'false')
    tabs[1]?.setAttribute('aria-selected', view.mode === 'sort' ? 'true' : 'false')
  }

  const addButton = button({
    label: '新建订阅',
    variant: 'primary',
    iconPath: ICONS.plus,
    onClick: () => openProfileEditor(null),
  })

  const toolbar = el(
    'div',
    { class: 'toolbar' },
    modeSeg,
    el('span', { class: 'spacer' }),
    toolbarCount,
  )

  renderActiveMode()
  return el(
    'div',
    { class: 'stack' },
    card('订阅管理', el('div', { class: 'stack' }, hasProfiles ? toolbar : null, contentHost), undefined, {
      action: addButton,
    }),
  )
}
