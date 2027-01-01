/**
 * 订阅的节点绑定面板（挂在订阅卡片里，与策略组管理器同级）。
 *
 * 为什么必须有：后端早就有 `PUT /api/profiles/:id/nodes`，但界面上从来没有入口 ——
 * 用界面新建的订阅永远没有节点，`/sub/<token>` 直接 404。
 *
 * 交互约定向 subboost 靠拢：
 *   - 折叠卡片，正文按需挂载
 *   - 顶部批量操作：绑定全部 / 清空 / 搜索
 *   - 已绑定节点用 chip 列表呈现（可单个移除）
 *   - 展开后是带搜索的多选列表，勾选即保存（防抖），逐节点可填「覆盖名」
 */
import { el, icon, ICONS } from '../ui/dom'
import { makeSortable } from '../ui/sortable'
import { note, textInput } from '../ui/components'
import { apiErrorMessage, type ApiClient } from '../api'
import { toast } from '../ui/toast'
import type { NodeItem, ProfileBundle, ProfileNodeRow } from '../types'

export interface ProfileNodesPanelOptions {
  api: ApiClient
  profile: ProfileBundle
  nodes: NodeItem[]
  reload: () => Promise<void>
  /** 跨重渲染保留的展开状态（reload() 会整页重渲染） */
  view?: { expandedPanels: Set<number> }
}

/** 每页渲染的候选节点数（500 节点时不能一次铺满 DOM） */
const PICKER_PAGE = 80

export function createProfileNodesPanel(options: ProfileNodesPanelOptions): HTMLElement {
  const { api, profile, nodes, reload } = options
  const { view } = options
  const host = el('div', { class: 'group-card' })
  const listHost = el('div')
  const bodyId = `profile-nodes-body-${profile.id}`

  let expanded = view ? view.expandedPanels.has(profile.id) : false
  let loading = true
  let loadError: string | null = null
  /** 已绑定节点：node_key → { position, name_override } */
  let bindings = new Map<string, { position: number; name_override: string | null; enabled: boolean }>()
  let search = ''
  let visible = PICKER_PAGE
  let saving = false
  let saveError: string | null = null

  const nodeName = (key: string): string => {
    const node = nodes.find((n) => n.node_key === key)
    return node?.display_name ?? node?.name ?? key.slice(0, 8)
  }

  /** 保存当前绑定（按 position 排序，未出现的节点放最后） */
  const save = async (): Promise<void> => {
    if (saving) return
    saving = true
    saveError = null
    render()
    try {
      const selections = [...bindings.entries()]
        .sort((a, b) => a[1].position - b[1].position || a[0].localeCompare(b[0]))
        .map(([node_key, meta], index) => ({
          node_key,
          position: index,
          name_override: meta.name_override,
          enabled: meta.enabled,
        }))
      await api.put(`/api/profiles/${profile.id}/nodes`, { selections })
      renderSummary()
      await reload()
    } catch (err) {
      saveError = apiErrorMessage(err)
      toast(saveError, 'danger')
    } finally {
      saving = false
      renderSummary()
      render()
    }
  }

  const bind = (key: string): void => {
    if (bindings.has(key)) return
    const nextPosition = Math.max(-1, ...[...bindings.values()].map((b) => b.position)) + 1
    bindings.set(key, { position: nextPosition, name_override: null, enabled: true })
    void save()
  }

  const unbind = (key: string): void => {
    if (!bindings.delete(key)) return
    void save()
  }

  const activeNodes = (): NodeItem[] =>
    nodes.filter((n) => n.status === 'active').filter((n) => {
      if (!search) return true
      const needle = search.toLowerCase()
      const haystack = `${n.display_name ?? ''} ${n.name} ${n.server} ${n.protocol}`.toLowerCase()
      return haystack.includes(needle)
    })

  const summary = () => {
    const bound = bindings.size
    const enabledCount = [...bindings.values()].filter((b) => b.enabled).length
    const total = nodes.filter((n) => n.status === 'active').length
    if (bound === 0) return `未绑定节点（共 ${total} 个可用节点）`
    return bound === enabledCount
      ? `${bound} / ${total} 个节点参与输出`
      : `${bound} 个已绑定，其中 ${enabledCount} 个参与输出（共 ${total} 个可用）`
  }

  const renderBody = (): HTMLElement => {
    const body = el('div', { class: 'profile-nodes-body', attrs: { id: bodyId } })
    if (loading) {
      body.append(el('div', { class: 'muted text-2xs', text: '加载已绑定节点…' }))
      return body
    }
    if (loadError) {
      body.append(note(loadError, 'danger', { alert: true }))
      return body
    }

    const active = nodes.filter((n) => n.status === 'active')
    const boundChips = el('div', { class: 'chip-list' })
    // 按 position 排序展示（Map 是插入顺序，和保存下去的 position 不一定一致）
    const ordered = [...bindings.entries()].sort((a, b) => a[1].position - b[1].position)
    ordered.forEach(([key, meta], index) => {
      const label = meta.name_override ? `${nodeName(key)} → ${meta.name_override}` : nodeName(key)
      const chip = el('span', {
        class: meta.enabled ? 'chip chip-drag' : 'chip chip-off chip-drag',
        dataset: { sortableId: key },
        attrs: {
          title: '可拖动调整顺序',
          // 键盘排序入口：空格拾起后方向键移动（见 ui/sortable.ts）
          tabindex: ordered.length > 1 ? '0' : undefined,
          'aria-label': `${label}，第 ${index + 1} 项，共 ${ordered.length} 项`,
        },
      })
      if (ordered.length > 1) chip.append(el('span', { class: 'chip-grip', text: '⋮⋮', attrs: { 'aria-hidden': 'true' } }))
      if (!meta.enabled) chip.append(el('span', { class: 'chip-off-tag', text: '已停用' }))
      chip.append(el('span', { class: meta.enabled ? undefined : 'pn-disabled-name', text: label }))

      // 顺序调整：上下各一个，键盘可达；首尾分别禁用
      const move = (delta: number) => {
        const target = ordered[index + delta]
        if (!target) return
        const current = bindings.get(key)
        const other = bindings.get(target[0])
        if (!current || !other) return
        const tmp = current.position
        current.position = other.position
        other.position = tmp
        void save()
      }
      if (ordered.length > 1) {
        chip.append(
          el('button', {
            text: '↑',
            attrs: {
              type: 'button',
              'aria-label': `前移 ${nodeName(key)}`,
              disabled: index === 0 || saving,
            },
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
      const toggle = el('button', {
        text: meta.enabled ? '停用' : '启用',
        attrs: { type: 'button', 'aria-label': `${meta.enabled ? '停用' : '启用'} ${nodeName(key)}` },
        on: {
          click: () => {
            const current = bindings.get(key)
            if (!current) return
            current.enabled = !current.enabled
            void save()
          },
        },
      })
      const remove = el('button', {
        text: '×',
        attrs: { type: 'button', 'aria-label': `解除绑定 ${nodeName(key)}` },
        on: { click: () => unbind(key) },
      })
      chip.append(toggle, remove)
      boundChips.append(chip)
    })
    if (bindings.size === 0) {
      boundChips.append(el('span', { class: 'muted text-2xs', text: '还没有绑定任何节点' }))
    }
    // 拖拽调整顺序：松手后把新顺序写回 position 再保存
    if (ordered.length > 1) {
      const handle = makeSortable({
        container: boundChips,
        disabled: () => saving,
        onReorder: (nextIds) => {
          nextIds.forEach((nodeKey, position) => {
            const current = bindings.get(nodeKey)
            if (current) current.position = position
          })
          void save()
        },
      })
      sortableHandles.push(handle)
    }

    const searchBox = el('div', { class: 'toolbar-search' })
    const searchInput = textInput(search, '搜索节点名 / 服务器 / 协议')
    searchInput.addEventListener('input', () => {
      search = searchInput.value.trim()
      visible = PICKER_PAGE
      render()
    })
    searchBox.append(searchInput)

    const bulk = el('div', { class: 'row-wrap' })
    bulk.append(
      el('button', {
        class: 'btn btn-sm',
        text: '绑定全部可用节点',
        attrs: { type: 'button', disabled: saving || active.length === 0 },
        on: {
          click: () => {
            let next = Math.max(-1, ...[...bindings.values()].map((b) => b.position)) + 1
            for (const n of active) {
              if (!bindings.has(n.node_key)) bindings.set(n.node_key, { position: next++, name_override: null, enabled: true })
            }
            void save()
          },
        },
      }),
      el('button', {
        class: 'btn btn-sm',
        text: '清空绑定',
        attrs: { type: 'button', disabled: saving || bindings.size === 0 },
        on: {
          click: () => {
            bindings = new Map()
            void save()
          },
        },
      }),
      el('span', { class: 'spacer' }),
      el('span', { class: 'muted text-2xs', text: saving ? '保存中…' : summary() }),
    )

    const rows = activeNodes()
    const picker = el('div', { class: 'member-picker' })
    if (rows.length === 0) {
      picker.append(el('div', { class: 'muted text-xs', text: active.length === 0 ? '节点池为空' : '没有匹配的节点' }))
    }
    for (const node of rows.slice(0, visible)) {
      const id = `pn-${profile.id}-${node.node_key.slice(0, 10)}`
      const checkbox = el('input', { attrs: { type: 'checkbox', id } }) as HTMLInputElement
      checkbox.checked = bindings.has(node.node_key)
      checkbox.addEventListener('change', () => {
        if (checkbox.checked) bind(node.node_key)
        else unbind(node.node_key)
      })
      const override = bindings.get(node.node_key)?.name_override ?? ''
      const overrideInput = el('input', {
        class: 'pn-override',
        attrs: { type: 'text', 'aria-label': `${node.display_name ?? node.name} 覆盖名`, placeholder: '覆盖名' },
      }) as HTMLInputElement
      overrideInput.value = override
      overrideInput.addEventListener('change', () => {
        const current = bindings.get(node.node_key)
        if (!current) return
        current.name_override = overrideInput.value.trim() || null
        void save()
      })
      // label 里只包复选框和名字；覆盖名输入框放在 label 外，避免点输入框就触发勾选
      const bound = bindings.get(node.node_key)
      const row = el(
        'div',
        { class: bound && !bound.enabled ? 'pn-row pn-row-off' : 'pn-row' },
        el(
          'label',
          { attrs: { for: id } },
          checkbox,
          el('span', { class: 'pn-name', text: node.display_name ?? node.name }),
          el('span', { class: 'muted text-2xs', text: node.protocol }),
        ),
        overrideInput,
      )
      picker.append(row)
    }

    body.append(el('div', { class: 'label-text', text: '已绑定节点' }), boundChips, bulk, searchBox, picker)
    if (rows.length > visible) {
      body.append(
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
                render()
              },
            },
          }),
        ),
      )
    }
    if (saveError) body.append(note(saveError, 'danger', { alert: true }))
    return body
  }

  /** 上一轮挂载的拖拽把手：重渲染前必须销毁，否则旧容器上的监听会泄漏 */
  const sortableHandles: { destroy(): void }[] = []
  const disposeSortables = (): void => {
    for (const handle of sortableHandles) handle.destroy()
    sortableHandles.length = 0
  }

  const render = (): void => {
    const prevPickerScroll = listHost.querySelector('.member-picker')?.scrollTop ?? 0
    disposeSortables()
    if (!expanded) {
      listHost.replaceChildren()
      return
    }
    listHost.replaceChildren(renderBody())
    const nextPicker = listHost.querySelector('.member-picker')
    if (nextPicker && prevPickerScroll > 0) nextPicker.scrollTop = prevPickerScroll
  }

  const toggle = (): void => {
    expanded = !expanded
    if (view) {
      if (expanded) view.expandedPanels.add(profile.id)
      else view.expandedPanels.delete(profile.id)
    }
    render()
    renderSummary()
  }

  const summaryHost = el('div')

  const renderSummary = (): void => {
    summaryHost.replaceChildren(
      el(
        'div',
        {
          class: 'group-summary profile-nodes-summary',
          attrs: {
            role: 'button',
            tabindex: '0',
            'aria-expanded': expanded ? 'true' : 'false',
            'aria-controls': expanded ? bodyId : undefined,
          },
        },
        el('span', { class: 'chevron' }, icon(ICONS.chevron, 16)),
        el(
          'span',
          { class: 'summary-text pn-summary-text' },
          el('strong', { text: '节点绑定' }),
          el('span', { class: 'muted text-2xs', text: summary() }),
        ),
      ),
    )
    const summaryEl = summaryHost.firstElementChild as HTMLElement
    summaryEl.addEventListener('click', toggle)
    summaryEl.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault()
        toggle()
      }
    })
  }

  host.append(summaryHost, listHost)
  renderSummary()
  render()

  // 首次加载已绑定节点
  void api
    .get<{ nodes: ProfileNodeRow[] }>(`/api/profiles/${profile.id}/nodes`)
    .then((res) => {
      bindings = new Map(
        res.nodes.map((row) => [
          row.node_key,
          { position: row.position, name_override: row.name_override, enabled: row.enabled !== 0 },
        ]),
      )
      loading = false
      renderSummary()
      render()
    })
    .catch((err) => {
      loading = false
      loadError = apiErrorMessage(err)
      renderSummary()
      render()
    })

  return host
}
