/** 节点池：筛选/搜索、节点编辑、手工导入、级联清理预览与执行。 */
import { el } from '../ui/dom'
import { badge, field, note, openDialog, protocolBadge, textareaInput, textInput } from '../ui/components'
import { card } from '../ui/parts'
import { statusLabel } from '../ui/format'
import { apiErrorMessage, type ApiClient } from '../api'
import { toast } from '../ui/toast'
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
): HTMLElement {
  const sourceName = (id: number) => state.sources.find((s) => s.id === id)?.name ?? `源 #${id}`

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

    const lines: Node[] = []
    if (preview.profiles.length === 0) {
      lines.push(el('div', { class: 'muted text-sm', text: '这些节点当前没有被任何订阅或策略组引用。' }))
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
              text: `移除 ${profile.removed_nodes} 个节点${
                profile.emptied_groups.length > 0 ? ` · 策略组将被兜底：${profile.emptied_groups.join('、')}` : ''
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
          : `将停用 ${preview.will_delete_nodes} 个节点，并清理 ${preview.removed_bindings} 处绑定。`,
        'warning',
        { alert: true },
      ),
      el('div', { class: 'list' }, ...lines),
    )

    openDialog({
      title: action === 'delete' ? '确认级联清理' : '确认停用节点',
      description: '以下影响面已按当前数据计算。执行不可撤销。',
      content: body,
      actions: [
        { label: '取消', onClick: () => undefined },
        {
          label: action === 'delete' ? '删除并清理' : '停用并清理',
          variant: 'danger',
          onClick: async () => {
            try {
              const res = await api.post<ImpactPreview>('/api/cleanup', { action, node_keys: nodeKeys })
              toast(`已处理 ${res.affected_profile_ids?.length ?? 0} 个订阅`, 'success')
              view.selected.clear()
              await reload()
            } catch (err) {
              toast(apiErrorMessage(err), 'danger')
            }
          },
        },
      ],
    })
  }

  const rerenderList = () => {
    const rows = filtered()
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
      })

      const status = statusLabel(node.status)
      const meta = el('div', { class: 'row-wrap' })
      meta.append(
        el('strong', { text: node.display_name ?? node.name }),
        protocolBadge(node.protocol),
        badge(status.text, status.tone),
      )
      if (node.refresh_state === 'updated') meta.append(badge('已更新', 'warn'))
      if (node.display_name && node.display_name !== node.name) meta.append(badge('已改名', 'default'))

      return el(
        'div',
        { class: 'list-item' },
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
        el(
          'div',
          { class: 'list-item-actions' },
          el('button', {
            class: 'btn btn-sm',
            text: '编辑',
            attrs: { type: 'button' },
            on: { click: () => openEditNode(api, node, () => reload()) },
          }),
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

  const openImport = () => {
    const sourceSelectInline = el(
      'select',
      { class: 'select' },
      ...state.sources.map((s) => el('option', { text: s.name, attrs: { value: String(s.id) } })),
    ) as HTMLSelectElement
    const content = textareaInput('', '粘贴分享链接或 Clash YAML 片段…')
    const errorHost = el('div')

    openDialog({
      title: '导入节点',
      description: '支持分享链接（vless/vmess/trojan/ss/hy2 等）与 Clash YAML。会合并进所选源。',
      content: el(
        'div',
        { class: 'stack' },
        state.sources.length > 0
          ? field({ label: '导入到源' }, sourceSelectInline)
          : note('当前没有源，将自动创建一个手工源。', 'info'),
        field({ label: '节点内容' }, content),
        errorHost,
      ),
      actions: [
        { label: '取消', onClick: () => undefined },
        {
          label: '导入',
          variant: 'primary',
          onClick: async () => {
            errorHost.replaceChildren()
            if (!content.value.trim()) {
              errorHost.append(note('内容不能为空', 'danger', { alert: true }))
              throw new Error('validation')
            }
            try {
              const res = await api.post<{ stats: { added: number; updated: number } }>('/api/nodes/import', {
                source_id: state.sources.length > 0 ? Number(sourceSelectInline.value) : undefined,
                content: content.value,
              })
              toast(`导入完成：新增 ${res.stats.added} · 更新 ${res.stats.updated}`, 'success')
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

  const importButton = el('button', {
    class: 'btn btn-primary btn-sm',
    text: '导入节点',
    attrs: { type: 'button' },
    on: { click: openImport },
  })

  const selectedButton = (label: string, action: 'delete' | 'disable') =>
    el('button', {
      class: `btn btn-sm${action === 'delete' ? ' btn-danger' : ''}`,
      text: label,
      attrs: { type: 'button' },
      on: { click: () => runCleanup(action, [...view.selected]) },
    })

  const toolbar = el(
    'div',
    { class: 'toolbar' },
    el('div', { class: 'toolbar-search' }, searchInput),
    statusSelect,
    sourceSelect,
    el('span', { class: 'spacer' }),
    el('button', {
      class: 'btn btn-sm',
      text: '停用所选',
      attrs: { type: 'button' },
      on: { click: () => runCleanup('disable', [...view.selected]) },
    }),
    selectedButton('删除所选', 'delete'),
  )

  rerenderList()
  return el(
    'div',
    { class: 'stack animate-page-in' },
    el('div', { class: 'row-wrap' }, el('h1', { class: 'page-title', text: '节点池' }), importButton),
    card('节点列表', el('div', { class: 'stack' }, toolbar, listHost), '按源与状态筛选；批量操作会先展示级联影响面'),
  )
}
