/** 节点池：筛选/搜索、节点编辑、手工导入、级联清理预览与执行。 */
import { el, icon, ICONS } from '../ui/dom'
import { badge, button, note, openDialog, protocolBadge, textInput } from '../ui/components'
import { card } from '../ui/parts'
import { statusLabel } from '../ui/format'
import { apiErrorMessage, type ApiClient } from '../api'
import { toast } from '../ui/toast'
import { openNodeImport } from './node-import'
import { openEditNode } from './node-edit'
import type { AppState, ImpactPreview, NodeItem } from '../types'

/** 一次渲染的最大行数：500 节点全量铺进 DOM 会让滚动与筛选都变卡 */
const NODE_PAGE_SIZE = 100

export interface NodesViewState {
  nodes: NodeItem[]
  search: string
  status: string
  sourceId: number | 'all'
  selected: Set<string>
  /** 当前已展开的行数（「显示更多」每次 +NODE_PAGE_SIZE） */
  visible: number
}

export function renderNodes(
  api: ApiClient,
  state: AppState,
  view: NodesViewState,
  reload: () => Promise<void>,
  create = false,
): HTMLElement {
  const sourceById = new Map(state.sources.map((s) => [s.id, s]))
  const sourceName = (id: number) => sourceById.get(id)?.name ?? `源 #${id}`

  const searchInput = textInput(view.search, '搜索节点名')
  searchInput.addEventListener('input', () => {
    view.search = searchInput.value.trim()
    view.visible = NODE_PAGE_SIZE
    rerenderList()
  })

  const statusSelect = el(
    'select',
    { class: 'select' },
    ...[
      { value: '', label: '全部状态' },
      { value: 'active', label: '活跃' },
      { value: 'stale', label: '已失效' },
      { value: 'disabled', label: '已停用' },
    ].map((opt) => el('option', { text: opt.label, attrs: { value: opt.value } })),
  ) as HTMLSelectElement
  statusSelect.value = view.status
  statusSelect.addEventListener('change', () => {
    view.status = statusSelect.value
    view.visible = NODE_PAGE_SIZE
    rerenderList()
  })

  const sourceSelect = el(
    'select',
    { class: 'select' },
    el('option', { text: '全部源', attrs: { value: 'all' } }),
    ...state.sources.map((s) => el('option', { text: s.name, attrs: { value: String(s.id) } })),
  ) as HTMLSelectElement
  sourceSelect.value = String(view.sourceId)
  sourceSelect.addEventListener('change', () => {
    view.sourceId = sourceSelect.value === 'all' ? 'all' : Number(sourceSelect.value)
    view.visible = NODE_PAGE_SIZE
    rerenderList()
  })

  const listHost = el('div')

  const filtered = () =>
    view.nodes.filter((node) => {
      if (view.status && node.status !== view.status) return false
      if (view.sourceId !== 'all' && node.source_id !== view.sourceId) return false
      if (view.search) {
        const needle = view.search.toLowerCase()
        const haystack = `${node.name} ${node.display_name ?? ''} ${node.server}`.toLowerCase()
        if (!haystack.includes(needle)) return false
      }
      return true
    })

  const runCleanup = async (action: 'delete' | 'disable', nodeKeys: string[]) => {
    if (nodeKeys.length === 0) {
      toast('请先选择节点', 'warning')
      return
    }
    let preview: ImpactPreview
    try {
      preview = await api.post<ImpactPreview>('/api/impact', { action, node_keys: nodeKeys })
    } catch (err) {
      toast(apiErrorMessage(err), 'danger')
      return
    }

    const wanted = new Set(nodeKeys)
    const targets = view.nodes.filter((n) => wanted.has(n.node_key))
    const lines: Node[] = [
      el('div', { class: 'cleanup-targets muted text-xs' },
        ...targets.map((n) => el('div', { text: `${n.display_name ?? n.name} · ${sourceName(n.source_id)} · ${n.server}:${n.port}` })),
      ),
    ]
    if (preview.profiles.length === 0) {
      lines.push(el('div', { class: 'muted text-sm', text: '这些节点当前没有被任何订阅或节点分组引用。' }))
    }
    for (const profile of preview.profiles) {
      lines.push(
        el(
          'div',
          { class: 'list-item' },
          el(
            'div',
            { class: 'list-item-main' },
            el('strong', { text: profile.name }),
            el('span', {
              class: 'muted text-xs',
              text: action === 'disable' ? '引用这些节点的分组将保留绑定' : `移除 ${profile.removed_nodes} 个节点${
                profile.emptied_groups.length > 0 ? ` · 分组将变空：${profile.emptied_groups.join('、')}` : ''
              }`,
            }),
          ),
        ),
      )
    }

    const body = el(
      'div',
      { class: 'stack' },
      note(
        action === 'delete'
          ? `将删除 ${preview.will_delete_nodes} 个节点，并清理 ${preview.removed_bindings} 处绑定。`
          : `将停用 ${targets.length} 个节点。重新启用后，原有分组将恢复使用这些节点。`,
        'warning',
        { alert: true },
      ),
      el('div', { class: 'list' }, ...lines),
    )

    openDialog({
      title: action === 'delete' ? '确认级联清理' : '确认停用节点',
      description: action === 'delete' ? '请核对下列节点，删除操作无法撤销。' : undefined,
      content: body,
      actions: [
        { label: '取消', onClick: () => undefined },
        {
          label: action === 'delete' ? '删除并清理' : '确认停用',
          variant: 'danger',
          onClick: async () => {
            try {
              const res = await api.post<ImpactPreview>('/api/cleanup', { action, node_keys: nodeKeys })
              toast(`已处理 ${res.affected_profile_ids?.length ?? 0} 个订阅`, 'success')
              view.selected.clear()
              await reload()
            } catch (err) {
              toast(apiErrorMessage(err), 'danger')
              return false
            }
          },
        },
      ],
    })
  }

  const selectionSummary = el('span', { class: 'text-xs muted', attrs: { role: 'status' } })
  const clearChoice = button({
    label: '清空选择', variant: 'quiet', size: 'sm',
    onClick: () => {
      view.selected.clear()
      rerenderList()
    },
  })
  const selectionBar = el('div', { class: 'row-wrap selection-bar', attrs: { hidden: true } }, selectionSummary, clearChoice)
  const updateSelection = (rows: NodeItem[]) => {
    const count = view.selected.size
    selectionBar.hidden = count === 0
    if (count > 0) {
      const hidden = count - rows.slice(0, view.visible).filter((n) => view.selected.has(n.node_key)).length
      selectionSummary.textContent = `已选 ${count} 个${hidden ? `（含当前筛选外 ${hidden} 个）` : ''}`
    }
    for (const btn of toolbar.querySelectorAll('button')) btn.disabled = !count
  }

  const rerenderList = () => {
    const rows = filtered()
    updateSelection(rows)
    if (rows.length === 0) {
      listHost.replaceChildren(
        el(
          'div',
          { class: 'empty' },
          el('strong', { text: view.nodes.length === 0 ? '节点池为空' : '没有符合条件的节点' }),
          el('span', {
            text: view.nodes.length === 0 ? '在「源管理」添加远端源并刷新，或用上面的「导入节点」粘贴节点内容。' : '换一个筛选条件或关键词试试。',
          }),
        ),
      )
      return
    }

    const shown = rows.slice(0, view.visible)
    const items = shown.map((node) => {
      const checkbox = el('input', {
        attrs: {
          type: 'checkbox',
          'aria-label': `选择节点 ${node.display_name ?? node.name}`,
          checked: view.selected.has(node.node_key),
        },
      }) as HTMLInputElement
      checkbox.checked = view.selected.has(node.node_key)
      checkbox.addEventListener('change', () => {
        if (checkbox.checked) view.selected.add(node.node_key)
        else view.selected.delete(node.node_key)
        updateSelection(rows)
      })

      const status = statusLabel(node.status)
      const meta = el('div', { class: 'row-wrap' })
      meta.append(
        el('strong', { text: node.display_name ?? node.name }),
        protocolBadge(node.protocol),
        badge(status.text, status.tone),
      )
      if (!sourceById.get(node.source_id)?.enabled) meta.append(badge('源已停用', 'warn'))
      if (node.refresh_state === 'updated') meta.append(badge('已更新', 'warn'))
      if (node.display_name && node.display_name !== node.name) meta.append(badge('已改名', 'default'))

      return el(
        'div',
        { class: 'list-item list-item-node' },
        el(
          'div',
          { class: 'node-item-lead' },
          checkbox,
          el(
            'div',
            { class: 'list-item-main' },
            meta,
            el('span', {
              class: 'muted text-2xs break-words mono',
              text: `${node.server}:${node.port} · ${sourceName(node.source_id)}${node.parse_warning ? ` · 警告：${node.parse_warning}` : ''}`,
            }),
          ),
        ),
        el(
          'div',
          { class: 'list-item-actions' },
          el(
            'button',
            {
              class: 'icon-act',
              attrs: { type: 'button', title: '编辑节点', 'aria-label': `编辑 ${node.display_name ?? node.name}` },
              on: { click: () => openEditNode(api, node, () => reload()) },
            },
            icon(ICONS.edit, 18),
          ),
          el(
            'button',
            {
              class: 'icon-act icon-act-danger',
              attrs: { type: 'button', title: '删除节点', 'aria-label': `删除 ${node.display_name ?? node.name}` },
              on: { click: () => void runCleanup('delete', [node.node_key]) },
            },
            icon(ICONS.trash, 18),
          ),
        ),
      )
    })
    const host = el('div', { class: 'stack' }, el('div', { class: 'list' }, ...items))
    if (rows.length > shown.length) {
      host.append(
        el(
          'div',
          { class: 'row-wrap' },
          el('span', {
            class: 'muted text-2xs',
            text: `已显示 ${shown.length} / ${rows.length} 个节点`,
          }),
          el('span', { class: 'spacer' }),
          el('button', {
            class: 'btn btn-sm',
            text: `显示更多（再 ${Math.min(NODE_PAGE_SIZE, rows.length - shown.length)} 个）`,
            attrs: { type: 'button' },
            on: {
              click: () => {
                view.visible += NODE_PAGE_SIZE
                rerenderList()
              },
            },
          }),
        ),
      )
    }
    listHost.replaceChildren(host)
  }

  const openImport = () => openNodeImport(api, state.sources, reload)
  if (create) openImport()

  const importButton = button({
    label: '导入节点',
    variant: 'primary',
    iconPath: ICONS.upload,
    onClick: openImport,
  })

  const toolbar = el(
    'div',
    { class: 'toolbar' },
    el('div', { class: 'toolbar-search' }, searchInput),
    statusSelect,
    sourceSelect,
    el(
      'div',
      { class: 'toolbar-actions' },
      el('button', {
        class: 'btn',
        text: '停用所选',
        attrs: { type: 'button' },
        on: { click: () => runCleanup('disable', [...view.selected]) },
      }),
      el('button', {
        class: 'btn btn-danger',
        text: '删除所选',
        attrs: { type: 'button' },
        on: { click: () => runCleanup('delete', [...view.selected]) },
      }),
    ),
  )

  rerenderList()
  return el(
    'div',
    { class: 'stack' },
    card('节点池', el('div', { class: 'stack' }, toolbar, selectionBar, listHost), '筛选、编辑与批量清理', {
      action: importButton,
    }),
  )
}
