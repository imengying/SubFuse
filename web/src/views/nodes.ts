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
  protocol: string
  status: string
  sourceId: number | 'all'
  selected: Set<string>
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

  const searchInput = textInput(view.search, '搜索节点')
  searchInput.addEventListener('input', () => {
    view.search = searchInput.value.trim()
    view.visible = NODE_PAGE_SIZE
    rerenderList()
  })

  const protocols = [...new Set(view.nodes.map((n) => n.protocol).filter(Boolean))].sort((a, b) => a.localeCompare(b))
  const protocolSelect = el(
    'select',
    { class: 'select', attrs: { 'aria-label': '按协议筛选' } },
    el('option', { text: '全部协议', attrs: { value: '' } }),
    ...protocols.map((p) => el('option', { text: p.toUpperCase(), attrs: { value: p } })),
  ) as HTMLSelectElement
  protocolSelect.value = protocols.includes(view.protocol) ? view.protocol : ''
  if (protocolSelect.value !== view.protocol) view.protocol = ''
  protocolSelect.addEventListener('change', () => {
    view.protocol = protocolSelect.value
    view.visible = NODE_PAGE_SIZE
    rerenderList()
  })

  const statusSelect = el(
    'select',
    { class: 'select', attrs: { 'aria-label': '按状态筛选' } },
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
    { class: 'select', attrs: { 'aria-label': '按来源筛选' } },
    el('option', { text: '全部来源', attrs: { value: 'all' } }),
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
      if (view.protocol && node.protocol !== view.protocol) return false
      if (view.status && node.status !== view.status) return false
      if (view.sourceId !== 'all' && node.source_id !== view.sourceId) return false
      if (view.search) {
        const needle = view.search.toLowerCase()
        const haystack = `${node.name} ${node.display_name ?? ''} ${node.server} ${node.protocol}`.toLowerCase()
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
    const targetList = el(
      'div',
      { class: 'list cleanup-targets' },
      ...targets.map((n) =>
        el(
          'div',
          { class: 'cleanup-target-row' },
          el('div', { class: 'cleanup-target-name', text: n.display_name ?? n.name }),
          el('div', {
            class: 'cleanup-target-meta muted text-2xs mono',
            text: `${n.server}:${n.port} · ${sourceName(n.source_id)}`,
          }),
        ),
      ),
    )

    const affectedSection =
      preview.profiles.length > 0
        ? el(
            'div',
            { class: 'stack-sm' },
            el('div', { class: 'text-xs muted', text: `受影响的订阅（${preview.profiles.length}）` }),
            el(
              'div',
              { class: 'list' },
              ...preview.profiles.map((profile) =>
                el(
                  'div',
                  { class: 'list-item' },
                  el(
                    'div',
                    { class: 'list-item-main' },
                    el('strong', { text: profile.name }),
                    el('span', {
                      class: 'muted text-xs',
                      text:
                        action === 'disable'
                          ? '将保留订阅绑定，停用期间不输出这些节点'
                          : `移除 ${profile.removed_nodes} 个节点${profile.remaining_nodes === 0 ? ' · 该订阅将变为空订阅' : ''}`,
                    }),
                  ),
                ),
              ),
            ),
          )
        : null

    const summaryText =
      action === 'delete'
        ? preview.removed_bindings > 0
          ? `将删除 ${preview.will_delete_nodes} 个节点，并移除 ${preview.removed_bindings} 处订阅绑定。`
          : `将删除 ${preview.will_delete_nodes} 个节点，当前未被任何订阅引用。`
        : preview.profiles.length > 0
          ? `将停用 ${targets.length} 个节点，重新启用后原订阅会自动恢复。`
          : `将停用 ${targets.length} 个节点，当前未被任何订阅引用。`

    const body = el(
      'div',
      { class: 'stack' },
      note(summaryText, 'warning', { alert: true }),
      targetList,
      affectedSection,
    )

    openDialog({
      title: action === 'delete' ? '确认删除节点' : '确认停用节点',
      description: action === 'delete' ? '删除操作不可撤销。' : undefined,
      content: body,
      actions: [
        { label: '取消', onClick: () => undefined },
        {
          label: action === 'delete' ? '删除' : '停用',
          variant: 'danger',
          onClick: async () => {
            try {
              const res = await api.post<ImpactPreview>('/api/cleanup', { action, node_keys: nodeKeys })
              const count = action === 'delete' ? (res.will_delete_nodes || targets.length) : targets.length
              const affected = res.affected_profile_ids?.length ?? 0
              const verb = action === 'delete' ? '已删除' : '已停用'
              toast(
                affected > 0 ? `${verb} ${count} 个节点，并更新 ${affected} 个订阅` : `${verb} ${count} 个节点`,
                'success',
              )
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
  const selectAllBtn = button({
    label: '全选',
    variant: 'tonal',
    size: 'sm',
    onClick: () => {
      for (const n of filtered()) view.selected.add(n.node_key)
      rerenderList()
    },
  })
  const invertBtn = button({
    label: '反选',
    size: 'sm',
    onClick: () => {
      for (const n of filtered()) {
        if (view.selected.has(n.node_key)) view.selected.delete(n.node_key)
        else view.selected.add(n.node_key)
      }
      rerenderList()
    },
  })
  const clearBtn = button({
    label: '清空',
    size: 'sm',
    onClick: () => {
      view.selected.clear()
      rerenderList()
    },
  })
  const disableBtn = button({
    label: '停用',
    size: 'sm',
    onClick: () => void runCleanup('disable', [...view.selected]),
  })
  const deleteBtn = button({
    label: '删除',
    variant: 'danger',
    size: 'sm',
    onClick: () => void runCleanup('delete', [...view.selected]),
  })

  const updateSelection = (rows: NodeItem[]) => {
    const count = view.selected.size
    if (count > 0) {
      const hidden = count - rows.slice(0, view.visible).filter((n) => view.selected.has(n.node_key)).length
      selectionSummary.textContent = `已选 ${count} 个${hidden ? `（含当前筛选外 ${hidden} 个）` : ''}`
    } else {
      selectionSummary.textContent = ''
    }
    selectAllBtn.disabled = rows.length === 0
    invertBtn.disabled = rows.length === 0
    clearBtn.disabled = count === 0
    disableBtn.disabled = count === 0
    deleteBtn.disabled = count === 0
  }

  const rerenderList = () => {
    const rows = filtered()
    updateSelection(rows)
    if (rows.length === 0) {
      listHost.replaceChildren(
        el(
          'div',
          { class: 'empty' },
          el('strong', { text: view.nodes.length === 0 ? '暂无节点' : '无匹配节点' }),
          view.nodes.length === 0 ? el('span', { text: '添加源或点击「导入」添加节点' }) : null,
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
            text: `${shown.length} / ${rows.length}`,
          }),
          el('span', { class: 'spacer' }),
          el('button', {
            class: 'btn btn-sm',
            text: '加载更多',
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
    label: '导入',
    variant: 'primary',
    iconPath: ICONS.upload,
    onClick: openImport,
  })

  const filterToolbar = el(
    'div',
    { class: 'toolbar' },
    el('div', { class: 'toolbar-search' }, searchInput),
    protocolSelect,
    statusSelect,
    sourceSelect,
  )

  const actionToolbar = el(
    'div',
    { class: 'toolbar nodes-action-bar' },
    el('div', { class: 'nodes-action-buttons' }, selectAllBtn, invertBtn, clearBtn, disableBtn, deleteBtn),
    el('span', { class: 'spacer' }),
    selectionSummary,
  )

  rerenderList()
  return el(
    'div',
    { class: 'stack' },
    card('节点池', el('div', { class: 'stack' }, filterToolbar, actionToolbar, listHost), undefined, {
      action: importButton,
    }),
  )
}
