/**
 * 节点分组管理：
 * - 「节点绑定」模式：按订阅新建/排序分组，已勾选节点始终置顶显示，支持搜索、按源筛选、组内覆盖名与启停
 * - 「排序画布」模式：参考 SubBoost-Worker-Lite 卡片网格画布，支持 3/4/5 列切换、自动补位/直接互换、点击锁定、按地区排序与按源高亮
 */
import { el, icon, ICONS } from '../ui/dom'
import { makeSortable } from '../ui/sortable'
import { applyVisibleOrder, autoOrderByRegion, type DragDropMode } from '../ui/sortable-order'
import { badge, button, confirmDialog, field, note, openDialog, protocolBadge, segmented, textInput } from '../ui/components'
import { card } from '../ui/parts'
import { apiErrorMessage, type ApiClient } from '../api'
import { toast } from '../ui/toast'
import type { AppState, NodeGroupBundle, NodeItem } from '../types'

export interface NodeGroupsViewState {
  profileId: number | 'all'
  expandedGroups: Set<number>
  pending: Set<Promise<unknown>>
  mode: 'bind' | 'sort'
  sortGroupId: number | null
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

export function renderNodeGroups(
  api: ApiClient,
  state: AppState,
  nodes: NodeItem[],
  view: NodeGroupsViewState,
  reload: () => Promise<void>,
  syncStateSilent: () => Promise<void>,
  navigate: (page: string) => void,
): HTMLElement {
  const hasProfiles = state.profiles.length > 0
  const groups = state.nodeGroups ?? []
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

  const saveGroupSelections = async (
    group: NodeGroupBundle,
    bindings: Map<string, BindingMeta>,
  ): Promise<void> => {
    const ordered = [...bindings.entries()].sort((a, b) => a[1].position - b[1].position)
    const selections = ordered.map(([node_key, meta], position) => ({
      node_key,
      position,
      name_override: meta.name_override,
      enabled: meta.enabled,
    }))
    await api.put(`/api/node-groups/${group.id}`, { selections })
    group.nodes = selections.map((s) => ({
      group_id: group.id,
      node_key: s.node_key,
      position: s.position,
      name_override: s.name_override,
      enabled: s.enabled ? 1 : 0,
    }))
    void syncStateSilent()
  }

  const openGroupEditor = (group: NodeGroupBundle | null) => {
    const defaultProfileId =
      group?.profile_id ??
      (typeof view.profileId === 'number' ? view.profileId : state.profiles[0]?.id ?? 0)
    let selectedProfileId = defaultProfileId

    const nameInput = textInput(group?.name ?? '', '例如：香港高速 / 自动选择 / 流媒体')
    const profileSelect = el(
      'select',
      { class: 'select', attrs: { 'aria-label': '所属订阅' } },
      ...state.profiles.map((p) => el('option', { text: p.name, attrs: { value: String(p.id) } })),
    ) as HTMLSelectElement
    profileSelect.value = String(selectedProfileId)
    profileSelect.addEventListener('change', () => {
      selectedProfileId = Number(profileSelect.value)
    })

    const errorHost = el('div')

    openDialog({
      title: group ? '编辑节点分组' : '新建节点分组',
      content: el(
        'div',
        { class: 'stack-sm' },
        field({ label: '所属订阅' }, profileSelect),
        field({ label: '分组名称' }, nameInput),
        errorHost,
      ),
      actions: [
        { label: '取消', onClick: () => undefined },
        {
          label: group ? '保存' : '创建',
          variant: 'primary',
          onClick: async () => {
            errorHost.replaceChildren()
            const name = nameInput.value.trim()
            if (!selectedProfileId) {
              errorHost.append(note('请先选择所属订阅', 'danger', { alert: true }))
              return false
            }
            if (!name) {
              errorHost.append(note('分组名称不能为空', 'danger', { alert: true }))
              return false
            }
            try {
              if (group) {
                await api.put(`/api/node-groups/${group.id}`, { name, profile_id: selectedProfileId })
                toast('分组已保存', 'success')
              } else {
                const res = await api.post<{ id: number }>('/api/node-groups', {
                  profile_id: selectedProfileId,
                  name,
                })
                if (res?.id) view.expandedGroups.add(res.id)
                toast('分组已创建', 'success')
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

  const openCanvasForGroup = (groupId: number): void => {
    view.mode = 'sort'
    view.sortGroupId = groupId
    syncModeSegmented()
    renderActiveMode()
  }

  // -------------------------------------------------------------------------
  // 模式一：节点绑定（无「已绑定节点」胶囊区；已勾选节点自动置顶）
  // -------------------------------------------------------------------------
  const createGroupCard = (
    group: NodeGroupBundle,
    indexInProfile: number,
    siblings: NodeGroupBundle[],
  ): HTMLElement => {
    const cardHost = el('div', { class: 'group-card' })
    const summaryHost = el('div', { class: 'group-head-row' })
    const bodyHost = el('div')
    const bodyId = `ng-body-${group.id}`

    let expanded = view.expandedGroups.has(group.id)
    let search = ''
    let sourceFilter = 'all'
    let visible = PICKER_PAGE
    let saving = false
    let dirty = false
    let cleared: Map<string, BindingMeta> | null = null
    let saveError = ''
    let bindings = new Map<string, BindingMeta>(
      group.nodes.map((n, i) => [
        n.node_key,
        { position: n.position ?? i, name_override: n.name_override, enabled: n.enabled !== 0 },
      ]),
    )

    let mountedBody: HTMLElement | null = null
    let bulkMetaEl: HTMLElement | null = null
    let bindAllBtn: HTMLButtonElement | null = null
    let invertBtn: HTMLButtonElement | null = null
    let clearBtn: HTMLButtonElement | null = null
    let undoBtn: HTMLButtonElement | null = null
    let sortBtn: HTMLButtonElement | null = null
    let pickerHost: HTMLElement | null = null
    const pickerFields = new Map<string, { cb: HTMLInputElement; input: HTMLInputElement }>()
    let moreHost: HTMLElement | null = null
    let errorSlot: HTMLElement | null = null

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
      if (saving) return '正在保存…'
      if (total === 0) return '暂无绑定节点'
      return usable === total ? `已绑定 ${total} 个` : `已绑定 ${total} 个，${usable} 个参与输出`
    }

    const flush = async (): Promise<void> => {
      if (saving) return
      saving = true
      saveError = ''
      updateBodyParts(false)
      renderHead()
      try {
        while (dirty) {
          dirty = false
          await saveGroupSelections(group, bindings)
        }
      } catch (err) {
        saveError = apiErrorMessage(err)
        toast(saveError, 'danger')
      } finally {
        saving = false
        renderHead()
        updateBodyParts(false)
      }
    }

    const saveBindings = (rebuildPicker = true): void => {
      dirty = true
      if (rebuildPicker) updateBodyParts(true)
      else updateBodyParts(false)
      renderHead()
      if (!saving) void trackSave(flush())
    }

    const bind = (key: string): void => {
      if (bindings.has(key)) return
      const nextPos = Math.max(-1, ...[...bindings.values()].map((b) => b.position)) + 1
      bindings.set(key, { position: nextPos, name_override: null, enabled: true })
      saveBindings(true)
    }

    const unbind = (key: string): void => {
      if (!bindings.delete(key)) return
      saveBindings(true)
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

    /** 列表展示顺序：已勾选节点始终置顶（按绑定 position 升序），其余活跃节点排在下方 */
    const orderedPickerRows = (): { nodeKey: string; node: NodeItem | null; active: boolean }[] => {
      const boundEntries = [...bindings.entries()].sort((a, b) => a[1].position - b[1].position)
      const top: { nodeKey: string; node: NodeItem | null; active: boolean }[] = []
      for (const [key] of boundEntries) {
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
        if (bindings.has(n.node_key)) continue
        if (!matchesFilter(n)) continue
        rest.push({ nodeKey: n.node_key, node: n, active: true })
      }
      return [...top, ...rest]
    }

    const updateBodyParts = (rebuildPicker = true): void => {
      if (!mountedBody || !pickerHost || !moreHost || !errorSlot) return
      const prevScroll = pickerHost.scrollTop

      if (bulkMetaEl) bulkMetaEl.textContent = detailSummaryText()
      if (bindings.size && !saving) cleared = null
      if (clearBtn) clearBtn.disabled = saving || bindings.size === 0
      if (sortBtn) {
        sortBtn.disabled = bindings.size === 0
        const labelSpan = sortBtn.querySelector('span')
        if (labelSpan) labelSpan.textContent = bindings.size > 0 ? `排序画布 (${bindings.size})` : '排序画布'
      }
      if (undoBtn) undoBtn.style.display = cleared && !bindings.size && !saving ? '' : 'none'

      if (saveError) errorSlot.replaceChildren(note(saveError, 'danger', { alert: true }))
      else errorSlot.replaceChildren()

      const rows = orderedPickerRows()
      if (bindAllBtn) bindAllBtn.disabled = saving || filteredActivePool().length === 0
      if (invertBtn) invertBtn.disabled = saving || filteredActivePool().length === 0

      if (!rebuildPicker) {
        for (const [key, fieldRefs] of pickerFields) {
          fieldRefs.cb.disabled = saving
          fieldRefs.input.disabled = saving || !bindings.has(key)
        }
        return
      }

      pickerFields.clear()
      const pickerNodes: Node[] = []
      if (rows.length === 0) {
        pickerNodes.push(
          el('div', {
            class: 'muted text-xs',
            style: 'padding: 16px; text-align: center;',
            text: activePool.length === 0 ? '节点池里还没有可用节点，先在「源管理」或「节点池」添加。' : '没有符合条件的节点。',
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
          attrs: { type: 'checkbox', checked: Boolean(bound), disabled: saving },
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
            placeholder: bound ? '组内覆盖名' : '勾选后可改名',
            disabled: !bound || saving,
            'aria-label': `${displayName} 的组内覆盖名`,
          },
        }) as HTMLInputElement
        overrideInput.value = bound?.name_override ?? ''
        overrideInput.addEventListener('change', () => {
          const current = bindings.get(nodeKey)
          if (!current) return
          const next = overrideInput.value.trim() || null
          if (next === current.name_override) return
          current.name_override = next
          saveBindings(false)
        })

        pickerFields.set(nodeKey, { cb, input: overrideInput })

        const toggleEnabledBtn = bound
          ? el(
              'button',
              {
                class: 'icon-act pn-toggle-btn',
                attrs: {
                  type: 'button',
                  title: bound.enabled ? '暂停在当前分组输出' : '恢复在当前分组输出',
                  'aria-label': `${bound.enabled ? '停用' : '启用'} ${displayName}`,
                  disabled: saving,
                },
                on: {
                  click: () => {
                    const current = bindings.get(nodeKey)
                    if (!current) return
                    current.enabled = !current.enabled
                    saveBindings(true)
                  },
                },
              },
              icon(bound.enabled ? ICONS.pause : ICONS.play, 18),
            )
          : null

        const rowClass = bound
          ? bound.enabled
            ? 'pn-row pn-row-bound'
            : 'pn-row pn-row-bound pn-row-off'
          : 'pn-row'

        pickerNodes.push(
          el(
            'div',
            { class: rowClass },
            el(
              'label',
              {},
              cb,
              el('span', { class: 'pn-name', text: displayName }),
              node ? protocolBadge(node.protocol) : null,
              !active ? badge('不可用', 'warn') : null,
              bound && !bound.enabled ? badge('已停用', 'default') : null,
              srcName ? el('span', { class: 'pn-source muted text-2xs', text: srcName }) : null,
            ),
            el('div', { class: 'pn-row-right' }, overrideInput, toggleEnabledBtn),
          ),
        )
      }
      pickerHost.replaceChildren(...pickerNodes)
      if (prevScroll > 0) pickerHost.scrollTop = prevScroll

      if (rows.length > visible) {
        moreHost.replaceChildren(
          el(
            'div',
            { class: 'row-wrap' },
            el('span', { class: 'muted text-2xs', text: `已显示 ${visible} / ${rows.length}` }),
            el('span', { class: 'spacer' }),
            el('button', {
              class: 'btn btn-sm',
              text: '显示更多',
              attrs: { type: 'button' },
              on: {
                click: () => {
                  visible += PICKER_PAGE
                  updateBodyParts(true)
                },
              },
            }),
          ),
        )
      } else {
        moreHost.replaceChildren()
      }
    }

    const mountOrUnmountBody = (): void => {
      if (!expanded) {
        mountedBody = null
        bulkMetaEl = null
        bindAllBtn = null
        invertBtn = null
        clearBtn = null
        undoBtn = null
        sortBtn = null
        pickerHost = null
        pickerFields.clear()
        moreHost = null
        errorSlot = null
        bodyHost.replaceChildren()
        return
      }
      if (!mountedBody) {
        bulkMetaEl = el('span', { class: 'muted text-xs', attrs: { role: 'status' } })
        const changeSelection = (invert: boolean) => {
          let next = Math.max(-1, ...[...bindings.values()].map((b) => b.position)) + 1
          for (const n of filteredActivePool()) {
            if (!bindings.has(n.node_key)) {
              bindings.set(n.node_key, { position: next++, name_override: null, enabled: true })
            } else if (invert) {
              bindings.delete(n.node_key)
            }
          }
          saveBindings(true)
        }
        bindAllBtn = button({ label: '绑定全部可用节点', variant: 'tonal', size: 'sm', onClick: () => changeSelection(false) })
        invertBtn = button({ label: '反选结果', size: 'sm', onClick: () => changeSelection(true) })
        clearBtn = button({
          label: '清空分组',
          size: 'sm',
          onClick: async () => {
            const ok = await confirmDialog({
              title: `清空「${group.name}」？`,
              description: `将移除全部 ${bindings.size} 处绑定及组内覆盖名，节点池保留。`,
              confirmLabel: '确认清空',
              danger: true,
            })
            if (!ok) return
            cleared = bindings
            bindings = new Map()
            saveBindings(true)
          },
        })
        undoBtn = button({
          label: '撤销清空',
          size: 'sm',
          onClick: () => {
            if (!cleared || saving) return
            bindings = cleared
            saveBindings(true)
          },
        })
        sortBtn = button({
          label: '排序画布',
          variant: 'tonal',
          iconPath: ICONS.gridSort,
          size: 'sm',
          onClick: () => openCanvasForGroup(group.id),
        })

        const bulk = el(
          'div',
          { class: 'row-wrap' },
          bindAllBtn,
          invertBtn,
          clearBtn,
          undoBtn,
          sortBtn,
          el('span', { class: 'spacer' }),
          bulkMetaEl,
        )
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
          updateBodyParts(true)
        })
        const searchInput = textInput(search, '搜索节点名 / 服务器 / 协议')
        searchInput.addEventListener('input', () => {
          search = searchInput.value.trim()
          visible = PICKER_PAGE
          updateBodyParts(true)
        })
        const searchBox = el('div', { class: 'toolbar-search' }, searchInput)

        pickerHost = el('div', { class: 'member-picker' })
        moreHost = el('div')
        errorSlot = el('div')

        mountedBody = el(
          'div',
          { class: 'profile-nodes-body', attrs: { id: bodyId } },
          el('div', { class: 'toolbar' }, searchBox, sources),
          bulk,
          pickerHost,
          moreHost,
          errorSlot,
        )
        bodyHost.replaceChildren(mountedBody)
      }
      updateBodyParts(true)
    }

    const toggle = (): void => {
      expanded = !expanded
      if (expanded) view.expandedGroups.add(group.id)
      else view.expandedGroups.delete(group.id)
      renderHead()
      mountOrUnmountBody()
    }

    const moveGroup = async (delta: number): Promise<void> => {
      const targetIdx = indexInProfile + delta
      if (targetIdx < 0 || targetIdx >= siblings.length) return
      const orderedIds = siblings.map((g) => g.id)
      const [moved] = orderedIds.splice(indexInProfile, 1)
      orderedIds.splice(targetIdx, 0, moved)
      try {
        await api.put('/api/node-groups/reorder', { profile_id: group.profile_id, group_ids: orderedIds })
        await reload()
      } catch (err) {
        toast(apiErrorMessage(err), 'danger')
      }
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
          el('strong', { text: group.name }),
          el('span', { class: 'badge badge-primary' }, icon(ICONS.link, 13), el('span', { text: group.profile_name })),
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
            attrs: {
              type: 'button',
              title: '节点排序画布',
              'aria-label': `排序 ${group.name} 内的节点`,
              disabled: bindings.size === 0,
            },
            on: { click: () => openCanvasForGroup(group.id) },
          },
          icon(ICONS.gridSort, 18),
        ),
        siblings.length > 1
          ? el(
              'button',
              {
                class: 'icon-act',
                attrs: {
                  type: 'button',
                  title: '上移分组',
                  'aria-label': `上移 ${group.name}`,
                  disabled: indexInProfile === 0,
                },
                on: { click: () => void moveGroup(-1) },
              },
              icon(ICONS.arrowUp, 18),
            )
          : null,
        siblings.length > 1
          ? el(
              'button',
              {
                class: 'icon-act',
                attrs: {
                  type: 'button',
                  title: '下移分组',
                  'aria-label': `下移 ${group.name}`,
                  disabled: indexInProfile === siblings.length - 1,
                },
                on: { click: () => void moveGroup(1) },
              },
              icon(ICONS.arrowDown, 18),
            )
          : null,
        el(
          'button',
          {
            class: 'icon-act',
            attrs: { type: 'button', title: '编辑分组', 'aria-label': `编辑 ${group.name}` },
            on: { click: () => openGroupEditor(group) },
          },
          icon(ICONS.edit, 18),
        ),
        el(
          'button',
          {
            class: 'icon-act icon-act-danger',
            attrs: { type: 'button', title: '删除分组', 'aria-label': `删除 ${group.name}` },
            on: {
              click: async () => {
                const confirmed = await confirmDialog({
                  title: `删除分组「${group.name}」？`,
                  description: '会解除该分组内的节点与订阅绑定，节点池中的节点本身不受影响。',
                  confirmLabel: '删除',
                  danger: true,
                })
                if (!confirmed) return
                try {
                  await api.del(`/api/node-groups/${group.id}`)
                  view.expandedGroups.delete(group.id)
                  if (view.sortGroupId === group.id) view.sortGroupId = null
                  toast('分组已删除', 'success')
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

    cardHost.append(summaryHost, bodyHost)
    renderHead()
    mountOrUnmountBody()
    return cardHost
  }

  const getVisibleGroups = (): NodeGroupBundle[] =>
    groups
      .filter((g) => view.profileId === 'all' || g.profile_id === view.profileId)
      .sort((a, b) => {
        const order = state.profiles.map((p) => p.id)
        const pa = order.indexOf(a.profile_id)
        const pb = order.indexOf(b.profile_id)
        if (pa !== pb) return (pa < 0 ? 9999 : pa) - (pb < 0 ? 9999 : pb)
        return a.position - b.position || a.id - b.id
      })

  const renderBindMode = (): void => {
    disposeCanvasSortable()
    if (!hasProfiles) {
      toolbarCount.textContent = ''
      contentHost.replaceChildren(
        el(
          'div',
          { class: 'empty' },
          el('strong', { text: '还没有订阅链接' }),
          el('span', { text: '先创建订阅，再新建节点分组将节点绑定到对应订阅。' }),
          el('button', {
            class: 'btn btn-primary btn-sm',
            text: '前往订阅链接',
            attrs: { type: 'button' },
            on: { click: () => navigate('subscriptions') },
          }),
        ),
      )
      return
    }

    const visibleGroups = getVisibleGroups()
    toolbarCount.textContent = `共 ${visibleGroups.length} 个分组`

    if (visibleGroups.length === 0) {
      contentHost.replaceChildren(
        el(
          'div',
          { class: 'empty' },
          el('strong', { text: '还没有节点分组' }),
          el('span', { text: '点击右上角「新建分组」，选择所属订阅后即可添加并排序节点。' }),
        ),
      )
      return
    }

    const byProfile = new Map<number, NodeGroupBundle[]>()
    for (const g of visibleGroups) {
      const arr = byProfile.get(g.profile_id) ?? []
      arr.push(g)
      byProfile.set(g.profile_id, arr)
    }

    const sections: Node[] = []
    const showSectionHeader = view.profileId === 'all' && byProfile.size > 1
    for (const [pid, siblings] of byProfile) {
      const profileName = state.profiles.find((p) => p.id === pid)?.name ?? siblings[0]?.profile_name ?? `订阅 #${pid}`
      const cards = siblings.map((g, idx) => createGroupCard(g, idx, siblings))
      if (showSectionHeader) {
        sections.push(
          el(
            'div',
            { class: 'ng-profile-section' },
            el(
              'div',
              { class: 'ng-profile-heading' },
              el('span', { class: 'label-text', text: profileName }),
              el('span', { class: 'muted-45 text-2xs', text: `${siblings.length} 个分组` }),
            ),
            el('div', { class: 'stack' }, ...cards),
          ),
        )
      } else {
        sections.push(...cards)
      }
    }
    contentHost.replaceChildren(...sections)
  }

  // -------------------------------------------------------------------------
  // 模式二：MD3 节点排序画布（参考 SubBoost-Worker-Lite）
  // -------------------------------------------------------------------------
  const renderSortCanvasMode = (): void => {
    disposeCanvasSortable()
    if (!hasProfiles) {
      renderBindMode()
      return
    }
    const visibleGroups = getVisibleGroups()
    toolbarCount.textContent = `共 ${visibleGroups.length} 个分组`
    if (visibleGroups.length === 0) {
      contentHost.replaceChildren(
        el(
          'div',
          { class: 'empty' },
          el('strong', { text: '还没有节点分组' }),
          el('span', { text: '请先新建分组并勾选节点，再进入画布排序。' }),
        ),
      )
      return
    }

    let selectedGroup = visibleGroups.find((g) => g.id === view.sortGroupId) ?? visibleGroups[0]
    view.sortGroupId = selectedGroup.id

    let columns: GridColumns = readGridColumns()
    let autoFill = readAutoFill()
    let query = ''
    let highlightSourceId: number | null = null
    let lockedKeys = new Set<string>()
    let saving = false
    let dirty = false
    let overKey: string | null = null

    let bindings = new Map<string, BindingMeta>(
      selectedGroup.nodes.map((n, i) => [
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
          await saveGroupSelections(selectedGroup, bindings)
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
      modeHintEl.textContent = autoFill
        ? '自动补位：拖动时沿途卡片依次让位；轻点卡片锁定位置'
        : '互换模式：拖到目标卡片直接互换；轻点卡片锁定位置'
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
            el('strong', { text: '该分组还没有绑定节点' }),
            el('span', { text: '切回「节点绑定」勾选节点后，即可在画布中自由拖拽排序。' }),
            el('button', {
              class: 'btn btn-tonal btn-sm',
              text: '前往绑定节点',
              attrs: { type: 'button' },
              on: {
                click: () => {
                  view.expandedGroups.add(selectedGroup.id)
                  view.mode = 'bind'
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
        attrs: { role: 'list', 'aria-label': `${selectedGroup.name} 节点排序画布` },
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

    // 分组选择器
    const groupSelector =
      visibleGroups.length <= 5
        ? segmented(
            visibleGroups.map((g) => ({
              value: String(g.id),
              label: view.profileId === 'all' && state.profiles.length > 1 ? `${g.profile_name} · ${g.name}` : g.name,
            })),
            String(selectedGroup.id),
            (val) => {
              view.sortGroupId = Number(val)
              renderSortCanvasMode()
            },
            '选择要排序的节点分组',
          )
        : (() => {
            const sel = el(
              'select',
              { class: 'select', attrs: { 'aria-label': '选择要排序的节点分组' } },
              ...visibleGroups.map((g) =>
                el('option', {
                  text: view.profileId === 'all' && state.profiles.length > 1 ? `${g.profile_name} · ${g.name}` : g.name,
                  attrs: { value: String(g.id) },
                }),
              ),
            ) as HTMLSelectElement
            sel.value = String(selectedGroup.id)
            sel.addEventListener('change', () => {
              view.sortGroupId = Number(sel.value)
              renderSortCanvasMode()
            })
            return sel
          })()

    // 列数分段器（3/4/5 列）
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

    const searchInput = textInput('', '搜索画布中的节点名或协议')
    searchInput.addEventListener('input', () => {
      query = searchInput.value
      renderGrid()
    })

    const regionSortBtn = button({
      label: '按地区排序',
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
      label: '重置顺序',
      iconPath: ICONS.reset,
      size: 'sm',
      onClick: async () => {
        const confirmed = await confirmDialog({
          title: `重置「${selectedGroup.name}」的节点顺序？`,
          description: '未锁定的节点将恢复为节点池默认顺序。',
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
      el('div', { class: 'toolbar' }, groupSelector, el('span', { class: 'spacer' }), colSegmented),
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
    else renderBindMode()
  }

  const profileFilter = el(
    'select',
    { class: 'select', attrs: { 'aria-label': '按订阅筛选', disabled: !hasProfiles } },
    el('option', { text: '全部订阅', attrs: { value: 'all' } }),
    ...state.profiles.map((p) => el('option', { text: p.name, attrs: { value: String(p.id) } })),
  ) as HTMLSelectElement
  profileFilter.value = String(view.profileId)
  profileFilter.addEventListener('change', () => {
    view.profileId = profileFilter.value === 'all' ? 'all' : Number(profileFilter.value)
    renderActiveMode()
  })

  const modeSeg = segmented<'bind' | 'sort'>(
    [
      { value: 'bind', label: '节点绑定' },
      { value: 'sort', label: '排序画布' },
    ],
    view.mode,
    (next) => {
      view.mode = next
      renderActiveMode()
    },
    '节点分组工作模式',
  )

  const syncModeSegmented = (): void => {
    const tabs = modeSeg.querySelectorAll<HTMLButtonElement>('button[role="tab"]')
    tabs[0]?.setAttribute('aria-selected', view.mode === 'bind' ? 'true' : 'false')
    tabs[1]?.setAttribute('aria-selected', view.mode === 'sort' ? 'true' : 'false')
  }

  const addButton = button({
    label: '新建分组',
    variant: 'primary',
    iconPath: ICONS.plus,
    disabled: !hasProfiles,
    onClick: () => openGroupEditor(null),
  })

  const toolbar = el(
    'div',
    { class: 'toolbar' },
    profileFilter,
    modeSeg,
    el('span', { class: 'spacer' }),
    toolbarCount,
  )

  renderActiveMode()
  return el(
    'div',
    { class: 'stack' },
    card('节点分组', el('div', { class: 'stack' }, hasProfiles ? toolbar : null, contentHost), '按订阅分组绑定节点，或在画布中拖拽排序', {
      action: addButton,
    }),
  )
}
