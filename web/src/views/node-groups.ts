/**
 * 节点分组：创建并排序归属订阅的节点分组，将节点绑定到分组即绑定到对应订阅。
 *
 * 交互约定：
 *   - 新建/编辑分组需选定所属订阅
 *   - 支持分组排序（同一订阅内上移/下移）与组内节点拖拽/按键排序、覆盖名与单独停用
 *   - 折叠摘要行使用 role=button + tabindex=0 + Enter/Space + aria-expanded + aria-controls
 *   - 所有组内操作原地保存并静默同步计数，不拆页面、不屏闪、不丢搜索焦点与滚动位置
 */
import { el, icon, ICONS } from '../ui/dom'
import { makeSortable } from '../ui/sortable'
import { badge, button, confirmDialog, field, note, openDialog, protocolBadge, textInput } from '../ui/components'
import { card } from '../ui/parts'
import { apiErrorMessage, type ApiClient } from '../api'
import { toast } from '../ui/toast'
import type { AppState, NodeGroupBundle, NodeItem } from '../types'

export interface NodeGroupsViewState {
  profileId: number | 'all'
  expandedGroups: Set<number>
}

interface BindingMeta {
  position: number
  name_override: string | null
  enabled: boolean
}

const PICKER_PAGE = 80

export function renderNodeGroups(
  api: ApiClient,
  state: AppState,
  nodes: NodeItem[],
  view: NodeGroupsViewState,
  reload: () => Promise<void>,
  syncSilent: () => Promise<void>,
  navigate: (page: string) => void,
): HTMLElement {
  const hasProfiles = state.profiles.length > 0
  if (view.profileId !== 'all' && !state.profiles.some((p) => p.id === view.profileId)) {
    view.profileId = 'all'
  }

  let groups: NodeGroupBundle[] = state.nodeGroups.map((g) => ({
    ...g,
    nodes: g.nodes.map((n) => ({ ...n })),
  }))
  let reordering = false

  const activePool = nodes.filter((n) => n.status === 'active')
  const nodeByKey = new Map(nodes.map((n) => [n.node_key, n]))
  const nodeName = (key: string): string => {
    const n = nodeByKey.get(key)
    return n?.display_name ?? n?.name ?? key.slice(0, 8)
  }

  const listHost = el('div', { class: 'stack' })
  const toolbarCount = el('span', { class: 'muted text-2xs' })

  const openGroupEditor = (group: NodeGroupBundle | null) => {
    if (!hasProfiles) {
      toast('请先在「订阅链接」创建订阅', 'warning')
      return
    }
    const defaultProfileId =
      group?.profile_id ??
      (view.profileId !== 'all' ? view.profileId : state.profiles[0].id)

    const profileSelect = el(
      'select',
      { class: 'select', attrs: { 'aria-label': '所属订阅' } },
      ...state.profiles.map((p) => el('option', { text: p.name, attrs: { value: String(p.id) } })),
    ) as HTMLSelectElement
    profileSelect.value = String(defaultProfileId)

    const nameInput = textInput(group?.name ?? '', '如：香港节点 / 主力线路')
    const errorHost = el('div')

    openDialog({
      title: group ? '编辑节点分组' : '新建节点分组',
      content: el(
        'div',
        { class: 'stack' },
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
            const profileId = Number(profileSelect.value)
            if (!profileId) {
              errorHost.append(note('请选择所属订阅', 'danger', { alert: true }))
              throw new Error('validation')
            }
            if (!name) {
              errorHost.append(note('分组名称不能为空', 'danger', { alert: true }))
              throw new Error('validation')
            }
            try {
              if (group) {
                await api.put(`/api/node-groups/${group.id}`, { name, profile_id: profileId })
                toast('分组已保存', 'success')
              } else {
                const res = await api.post<{ ok: boolean; id: number }>('/api/node-groups', {
                  profile_id: profileId,
                  name,
                })
                if (res?.id) view.expandedGroups.add(res.id)
                toast('分组已创建', 'success')
              }
              await reload()
            } catch (err) {
              const message = apiErrorMessage(err)
              errorHost.append(note(message, 'danger', { alert: true }))
              throw new Error(message)
            }
          },
        },
      ],
    })
  }

  /** 构建单个可折叠分组卡片（支持原地节点增删/排序/改名/启停，无屏闪） */
  const createGroupCard = (
    group: NodeGroupBundle,
    indexInProfile: number,
    siblings: NodeGroupBundle[],
  ): HTMLElement => {
    const bodyId = `node-group-body-${group.id}`
    const cardHost = el('div', { class: 'group-card' })
    const summaryHost = el('div', { class: 'group-head-row' })
    const bodyHost = el('div')

    let bindings = new Map<string, BindingMeta>(
      group.nodes.map((row) => [
        row.node_key,
        { position: row.position, name_override: row.name_override, enabled: row.enabled !== 0 },
      ]),
    )
    let expanded = view.expandedGroups.has(group.id)
    let search = ''
    let visible = PICKER_PAGE
    let saving = false
    let saveError: string | null = null

    // 已挂载的正文子节点引用（原地更新，输入搜索时不丢焦点）
    let mountedBody: HTMLElement | null = null
    let boundChipsHost: HTMLElement | null = null
    let bulkMetaEl: HTMLElement | null = null
    let bindAllBtn: HTMLButtonElement | null = null
    let clearBtn: HTMLButtonElement | null = null
    let pickerHost: HTMLElement | null = null
    let moreHost: HTMLElement | null = null
    let errorSlot: HTMLElement | null = null
    const sortableHandles: { destroy(): void }[] = []

    const disposeSortables = (): void => {
      for (const h of sortableHandles) h.destroy()
      sortableHandles.length = 0
    }

    const summaryCountText = (): string => {
      const bound = bindings.size
      const enabledCount = [...bindings.values()].filter((b) => b.enabled).length
      if (bound === 0) return '未绑节点'
      return bound === enabledCount ? `${bound} 节点` : `${enabledCount}/${bound} 启用`
    }

    const detailSummaryText = (): string => {
      const bound = bindings.size
      const enabledCount = [...bindings.values()].filter((b) => b.enabled).length
      if (saving) return '保存中…'
      if (bound === 0) return `未绑定节点（节点池共 ${activePool.length} 个可用）`
      return bound === enabledCount
        ? `${bound} / ${activePool.length} 个节点参与输出`
        : `${bound} 个已绑定，其中 ${enabledCount} 个参与输出`
    }

    const syncGroupNodesCache = (): void => {
      group.nodes = [...bindings.entries()]
        .sort((a, b) => a[1].position - b[1].position || a[0].localeCompare(b[0]))
        .map(([node_key, meta], index) => ({
          group_id: group.id,
          node_key,
          position: index,
          name_override: meta.name_override,
          enabled: meta.enabled ? 1 : 0,
        }))
    }

    const saveBindings = async (): Promise<void> => {
      if (saving) return
      saving = true
      saveError = null
      updateBodyParts()
      try {
        const selections = [...bindings.entries()]
          .sort((a, b) => a[1].position - b[1].position || a[0].localeCompare(b[0]))
          .map(([node_key, meta], index) => ({
            node_key,
            position: index,
            name_override: meta.name_override,
            enabled: meta.enabled,
          }))
        await api.put(`/api/node-groups/${group.id}`, { selections })
        syncGroupNodesCache()
        renderHead()
        await syncSilent()
      } catch (err) {
        saveError = apiErrorMessage(err)
        toast(saveError, 'danger')
      } finally {
        saving = false
        renderHead()
        updateBodyParts()
      }
    }

    const bind = (key: string): void => {
      if (bindings.has(key)) return
      const nextPos = Math.max(-1, ...[...bindings.values()].map((b) => b.position)) + 1
      bindings.set(key, { position: nextPos, name_override: null, enabled: true })
      void saveBindings()
    }

    const unbind = (key: string): void => {
      if (!bindings.delete(key)) return
      void saveBindings()
    }

    const filteredPool = (): NodeItem[] =>
      activePool.filter((n) => {
        if (!search) return true
        const needle = search.toLowerCase()
        const haystack = `${n.display_name ?? ''} ${n.name} ${n.server} ${n.protocol}`.toLowerCase()
        return haystack.includes(needle)
      })

    const updateBodyParts = (): void => {
      if (!mountedBody || !boundChipsHost || !pickerHost || !moreHost || !errorSlot) return
      const prevScroll = pickerHost.scrollTop
      disposeSortables()

      const ordered = [...bindings.entries()].sort((a, b) => a[1].position - b[1].position)
      const chips: Node[] = []
      ordered.forEach(([key, meta], index) => {
        const label = meta.name_override ? `${nodeName(key)} → ${meta.name_override}` : nodeName(key)
        const chip = el('span', {
          class: meta.enabled ? 'chip chip-drag' : 'chip chip-off chip-drag',
          dataset: { sortableId: key },
          attrs: {
            title: '可拖动调整顺序',
            tabindex: ordered.length > 1 ? '0' : undefined,
            'aria-label': `${label}，第 ${index + 1} 项，共 ${ordered.length} 项`,
          },
        })
        if (ordered.length > 1) {
          chip.append(el('span', { class: 'chip-grip', text: '⋮⋮', attrs: { 'aria-hidden': 'true' } }))
        }
        if (!meta.enabled) chip.append(el('span', { class: 'chip-off-tag', text: '已停用' }))
        chip.append(el('span', { class: meta.enabled ? undefined : 'pn-disabled-name', text: label }))

        const move = (delta: number) => {
          const target = ordered[index + delta]
          if (!target) return
          const current = bindings.get(key)
          const other = bindings.get(target[0])
          if (!current || !other) return
          const tmp = current.position
          current.position = other.position
          other.position = tmp
          void saveBindings()
        }
        if (ordered.length > 1) {
          chip.append(
            el('button', {
              text: '↑',
              attrs: { type: 'button', 'aria-label': `前移 ${nodeName(key)}`, disabled: index === 0 || saving },
              on: { click: () => move(-1) },
            }),
            el('button', {
              text: '↓',
              attrs: {
                type: 'button',
                'aria-label': `后移 ${nodeName(key)}`,
                disabled: index === ordered.length - 1 || saving,
              },
              on: { click: () => move(1) },
            }),
          )
        }
        chip.append(
          el('button', {
            text: meta.enabled ? '停用' : '启用',
            attrs: { type: 'button', 'aria-label': `${meta.enabled ? '停用' : '启用'} ${nodeName(key)}` },
            on: {
              click: () => {
                const current = bindings.get(key)
                if (!current) return
                current.enabled = !current.enabled
                void saveBindings()
              },
            },
          }),
          el('button', {
            text: '×',
            attrs: { type: 'button', 'aria-label': `移出分组 ${nodeName(key)}` },
            on: { click: () => unbind(key) },
          }),
        )
        chips.push(chip)
      })
      if (chips.length === 0) {
        chips.push(el('span', { class: 'muted text-2xs', text: '还没有绑定节点，请在下方勾选' }))
      }
      boundChipsHost.replaceChildren(...chips)

      if (ordered.length > 1) {
        const handle = makeSortable({
          container: boundChipsHost,
          disabled: () => saving,
          onReorder: (nextIds) => {
            nextIds.forEach((nodeKey, position) => {
              const current = bindings.get(nodeKey)
              if (current) current.position = position
            })
            void saveBindings()
          },
        })
        sortableHandles.push(handle)
      }

      if (bulkMetaEl) bulkMetaEl.textContent = detailSummaryText()
      if (bindAllBtn) bindAllBtn.disabled = saving || activePool.length === 0
      if (clearBtn) clearBtn.disabled = saving || bindings.size === 0

      const rows = filteredPool()
      const pickerNodes: Node[] = []
      if (rows.length === 0) {
        pickerNodes.push(
          el('div', {
            class: 'muted text-xs',
            text: activePool.length === 0 ? '节点池为空' : '没有匹配的节点',
          }),
        )
      }
      for (const node of rows.slice(0, visible)) {
        const inputId = `ng-${group.id}-${node.node_key.slice(0, 10)}`
        const checkbox = el('input', { attrs: { type: 'checkbox', id: inputId } }) as HTMLInputElement
        checkbox.checked = bindings.has(node.node_key)
        checkbox.addEventListener('change', () => {
          if (checkbox.checked) bind(node.node_key)
          else unbind(node.node_key)
        })
        const bound = bindings.get(node.node_key)
        const overrideInput = el('input', {
          class: 'pn-override',
          attrs: {
            type: 'text',
            'aria-label': `${node.display_name ?? node.name} 覆盖名`,
            placeholder: '覆盖名',
          },
        }) as HTMLInputElement
        overrideInput.value = bound?.name_override ?? ''
        overrideInput.addEventListener('change', () => {
          const current = bindings.get(node.node_key)
          if (!current) return
          current.name_override = overrideInput.value.trim() || null
          void saveBindings()
        })
        pickerNodes.push(
          el(
            'div',
            { class: bound && !bound.enabled ? 'pn-row pn-row-off' : 'pn-row' },
            el(
              'label',
              { attrs: { for: inputId } },
              checkbox,
              el('span', { class: 'pn-name', text: node.display_name ?? node.name }),
              protocolBadge(node.protocol),
            ),
            overrideInput,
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
                  updateBodyParts()
                },
              },
            }),
          ),
        )
      } else {
        moreHost.replaceChildren()
      }

      if (saveError) errorSlot.replaceChildren(note(saveError, 'danger', { alert: true }))
      else errorSlot.replaceChildren()
    }

    const mountOrUnmountBody = (): void => {
      if (!expanded) {
        disposeSortables()
        mountedBody = null
        boundChipsHost = null
        bulkMetaEl = null
        bindAllBtn = null
        clearBtn = null
        pickerHost = null
        moreHost = null
        errorSlot = null
        bodyHost.replaceChildren()
        return
      }
      if (!mountedBody) {
        boundChipsHost = el('div', { class: 'chip-list' })
        bulkMetaEl = el('span', { class: 'muted text-2xs' })
        bindAllBtn = el('button', {
          class: 'btn btn-sm',
          text: '绑定全部可用节点',
          attrs: { type: 'button' },
          on: {
            click: () => {
              let next = Math.max(-1, ...[...bindings.values()].map((b) => b.position)) + 1
              for (const n of activePool) {
                if (!bindings.has(n.node_key)) {
                  bindings.set(n.node_key, { position: next++, name_override: null, enabled: true })
                }
              }
              void saveBindings()
            },
          },
        }) as HTMLButtonElement
        clearBtn = el('button', {
          class: 'btn btn-sm',
          text: '清空分组',
          attrs: { type: 'button' },
          on: {
            click: () => {
              bindings = new Map()
              void saveBindings()
            },
          },
        }) as HTMLButtonElement
        const bulk = el('div', { class: 'row-wrap' }, bindAllBtn, clearBtn, el('span', { class: 'spacer' }), bulkMetaEl)

        const searchInput = textInput(search, '搜索节点名 / 服务器 / 协议')
        searchInput.addEventListener('input', () => {
          search = searchInput.value.trim()
          visible = PICKER_PAGE
          updateBodyParts()
        })
        const searchBox = el('div', { class: 'toolbar-search' }, searchInput)

        pickerHost = el('div', { class: 'member-picker' })
        moreHost = el('div')
        errorSlot = el('div')

        mountedBody = el(
          'div',
          { class: 'profile-nodes-body', attrs: { id: bodyId } },
          el('div', { class: 'label-text', text: '已绑定节点' }),
          boundChipsHost,
          bulk,
          searchBox,
          pickerHost,
          moreHost,
          errorSlot,
        )
        bodyHost.replaceChildren(mountedBody)
      }
      updateBodyParts()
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
      if (reordering || targetIdx < 0 || targetIdx >= siblings.length) return
      reordering = true
      const reorderedIds = siblings.map((g) => g.id)
      const [moved] = reorderedIds.splice(indexInProfile, 1)
      reorderedIds.splice(targetIdx, 0, moved)
      try {
        await api.put('/api/node-groups/reorder', {
          profile_id: group.profile_id,
          group_ids: reorderedIds,
        })
        const posById = new Map(reorderedIds.map((id, pos) => [id, pos]))
        groups = groups.map((g) =>
          g.profile_id === group.profile_id && posById.has(g.id)
            ? { ...g, position: posById.get(g.id)! }
            : g,
        )
        renderGroupsList()
        await syncSilent()
      } catch (err) {
        toast(apiErrorMessage(err), 'danger')
      } finally {
        reordering = false
      }
    }

    const renderHead = (): void => {
      const activeCount = [...bindings.values()].filter((b) => b.enabled).length
      const summaryTrigger = el(
        'div',
        {
          class: 'group-summary',
          attrs: {
            role: 'button',
            tabindex: '0',
            'aria-expanded': expanded ? 'true' : 'false',
            'aria-controls': expanded ? bodyId : undefined,
          },
        },
        el('span', { class: 'chevron' }, icon(ICONS.chevron, 16)),
        el(
          'div',
          { class: 'row-wrap group-summary-main' },
          el('strong', { text: group.name }),
          el('span', { class: 'badge badge-primary' }, icon(ICONS.link, 11), el('span', { text: group.profile_name })),
          badge(summaryCountText(), activeCount > 0 ? 'ok' : 'default'),
        ),
      )
      summaryTrigger.addEventListener('click', toggle)
      summaryTrigger.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          toggle()
        }
      })

      const actions = el(
        'div',
        { class: 'group-head-actions' },
        siblings.length > 1
          ? el(
              'button',
              {
                class: 'icon-act',
                attrs: {
                  type: 'button',
                  title: '上移分组',
                  'aria-label': `上移分组 ${group.name}`,
                  disabled: indexInProfile === 0 || reordering,
                },
                on: { click: () => void moveGroup(-1) },
              },
              icon(ICONS.arrowUp, 15),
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
                  'aria-label': `下移分组 ${group.name}`,
                  disabled: indexInProfile === siblings.length - 1 || reordering,
                },
                on: { click: () => void moveGroup(1) },
              },
              icon(ICONS.arrowDown, 15),
            )
          : null,
        el(
          'button',
          {
            class: 'icon-act',
            attrs: { type: 'button', title: '编辑分组', 'aria-label': `编辑分组 ${group.name}` },
            on: { click: () => openGroupEditor(group) },
          },
          icon(ICONS.edit, 15),
        ),
        el(
          'button',
          {
            class: 'icon-act icon-act-danger',
            attrs: { type: 'button', title: '删除分组', 'aria-label': `删除分组 ${group.name}` },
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
                  toast('分组已删除', 'success')
                  await reload()
                } catch (err) {
                  toast(apiErrorMessage(err), 'danger')
                }
              },
            },
          },
          icon(ICONS.trash, 15),
        ),
      )

      summaryHost.replaceChildren(summaryTrigger, actions)
    }

    cardHost.append(summaryHost, bodyHost)
    renderHead()
    mountOrUnmountBody()
    return cardHost
  }

  const renderGroupsList = (): void => {
    if (!hasProfiles) {
      toolbarCount.textContent = ''
      listHost.replaceChildren(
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

    const visibleGroups = groups.filter((g) => view.profileId === 'all' || g.profile_id === view.profileId)
    toolbarCount.textContent = `共 ${visibleGroups.length} 个分组`

    if (visibleGroups.length === 0) {
      listHost.replaceChildren(
        el(
          'div',
          { class: 'empty' },
          el('strong', { text: '还没有节点分组' }),
          el('span', { text: '点击右上角「新建分组」，选择所属订阅后即可添加并排序节点。' }),
        ),
      )
      return
    }

    // 按订阅顺序归类，确保排序按钮清晰对应同一订阅下的分组顺序
    const byProfile = new Map<number, NodeGroupBundle[]>()
    for (const g of visibleGroups) {
      const arr = byProfile.get(g.profile_id) ?? []
      arr.push(g)
      byProfile.set(g.profile_id, arr)
    }

    const profileOrder = state.profiles.map((p) => p.id)
    const orderedProfileIds = [...byProfile.keys()].sort((a, b) => {
      const ia = profileOrder.indexOf(a)
      const ib = profileOrder.indexOf(b)
      return (ia < 0 ? 9999 : ia) - (ib < 0 ? 9999 : ib)
    })

    const sections: Node[] = []
    const showSectionHeader = view.profileId === 'all' && orderedProfileIds.length > 1
    for (const pid of orderedProfileIds) {
      const siblings = (byProfile.get(pid) ?? []).sort((a, b) => a.position - b.position || a.id - b.id)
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
    listHost.replaceChildren(...sections)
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
    renderGroupsList()
  })

  const addButton = button({
    label: '新建分组',
    variant: 'primary',
    iconPath: ICONS.plus,
    disabled: !hasProfiles,
    onClick: () => openGroupEditor(null),
  })

  const toolbar = el('div', { class: 'toolbar' }, profileFilter, el('span', { class: 'spacer' }), toolbarCount)

  renderGroupsList()
  return el(
    'div',
    { class: 'stack' },
    card('节点分组', el('div', { class: 'stack' }, hasProfiles ? toolbar : null, listHost), '按订阅分组绑定节点并调整排序', {
      action: addButton,
    }),
  )
}
