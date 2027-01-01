/**
 * 策略组管理（挂在订阅卡片里）：可折叠卡片、显式成员、过滤器、组间引用。
 * 结构遵循可折叠列表约定：
 *   - 正文按需挂载（收起时 DOM 里不留十几个输入框）
 *   - 摘要行结构不变，开关状态常驻在折叠区之外
 *   - 摘要行 role=button + tabIndex + Enter/空格 + aria-expanded
 *   - 箭头用统一 chevron 旋转，时长与正文展开对齐
 */
import { el, icon, ICONS } from '../ui/dom'
import { badge, confirmDialog, field, note, openDialog, textInput } from '../ui/components'
import { apiErrorMessage, type ApiClient } from '../api'
import { toast } from '../ui/toast'
import type { GroupRow, NodeItem, ProfileBundle } from '../types'

const GROUP_TYPES = [
  { value: 'select', label: '手动选择' },
  { value: 'url-test', label: '自动测速' },
  { value: 'fallback', label: '故障转移' },
  { value: 'load-balance', label: '负载均衡' },
] as const

const STRATEGIES = [
  { value: '', label: '无' },
  { value: 'consistent-hashing', label: 'consistent-hashing' },
  { value: 'round-robin', label: 'round-robin' },
] as const

export interface GroupManagerOptions {
  api: ApiClient
  profile: ProfileBundle
  nodes: NodeItem[]
  reload: () => Promise<void>
  /** 跨重渲染保留的展开状态（reload() 会整页重渲染） */
  view?: { expandedGroups: Set<number> }
}

export function createGroupManager(options: GroupManagerOptions): HTMLElement {
  const { api, profile, nodes, reload, view } = options
  const host = el('div', { class: 'stack' })
  const listHost = el('div', { class: 'stack' })
  let groups: GroupRow[] = []
  // 收起状态用「已展开集合」表达，这样整页重渲染后还能保持展开
  const expandedSet = view ? view.expandedGroups : new Set<number>()

  const nodeName = (key: string): string => {
    const node = nodes.find((n) => n.node_key === key)
    return node?.display_name ?? node?.name ?? key.slice(0, 8)
  }

  const openEditor = (group: GroupRow | null) => {
    let type: string = group?.type ?? 'select'
    let strategy: string = group?.strategy ?? ''
    let members: string[] = (group?.members ?? []).map((m) => m.node_key)
    let refs: number[] = [...(group?.refs ?? [])]
    let lazy = group?.lazy === 1

    const filters = (() => {
      try {
        return JSON.parse(group?.filter_json ?? '{}') as Record<string, unknown>
      } catch {
        return {}
      }
    })()

    const nameInput = textInput(group?.name ?? '', '例如：全部节点')
    const testUrlInput = textInput(group?.test_url ?? '', 'https://www.gstatic.com/generate_204')
    const intervalInput = el('input', {
      class: 'input',
      attrs: { type: 'number', min: 1, max: 86400 },
    }) as HTMLInputElement
    intervalInput.value = String(group?.interval_seconds ?? 300)

    const filterSources = textInput(((filters.sources as string[] | undefined) ?? []).join(', '), '按来源名，逗号分隔')
    const filterRegions = textInput(((filters.regions as string[] | undefined) ?? []).join(', '), '按地区码，如 HK, JP')
    const filterInclude = textInput(((filters.include as string[] | undefined) ?? []).join(', '), '名称包含关键词')
    const filterExclude = textInput(((filters.exclude as string[] | undefined) ?? []).join(', '), '名称排除关键词')

    const typeSegment = el(
      'div',
      { class: 'segmented', attrs: { role: 'tablist', 'aria-label': '策略组类型' } },
      ...GROUP_TYPES.map((t) => {
        const btn = el('button', {
          text: t.label,
          attrs: { type: 'button', role: 'tab', 'aria-selected': type === t.value ? 'true' : 'false' },
        })
        btn.addEventListener('click', () => {
          type = t.value
          typeSegment.querySelectorAll('button').forEach((b) => b.setAttribute('aria-selected', String(b === btn)))
        })
        return btn
      }),
    )

    // 显式成员选择器（多选）
    const picker = el('div', { class: 'member-picker' })
    for (const node of nodes) {
      const id = `member-${group?.id ?? 'new'}-${node.node_key.slice(0, 8)}`
      const checkbox = el('input', { attrs: { type: 'checkbox', id } }) as HTMLInputElement
      checkbox.checked = members.includes(node.node_key)
      checkbox.addEventListener('change', () => {
        if (checkbox.checked) {
          if (!members.includes(node.node_key)) members.push(node.node_key)
        } else {
          members = members.filter((k) => k !== node.node_key)
        }
      })
      picker.append(
        el(
          'label',
          { attrs: { for: id } },
          checkbox,
          el('span', { text: node.display_name ?? node.name }),
          el('span', { class: 'muted text-2xs', text: node.protocol }),
        ),
      )
    }
    if (nodes.length === 0) picker.append(el('div', { class: 'muted text-xs', text: '节点池为空' }))

    // 引用策略组（除自身外）
    const refPicker = el('div', { class: 'member-picker' })
    for (const other of groups) {
      if (group && other.id === group.id) continue
      const id = `ref-${group?.id ?? 'new'}-${other.id}`
      const checkbox = el('input', { attrs: { type: 'checkbox', id } }) as HTMLInputElement
      checkbox.checked = refs.includes(other.id)
      checkbox.addEventListener('change', () => {
        if (checkbox.checked) {
          if (!refs.includes(other.id)) refs.push(other.id)
        } else {
          refs = refs.filter((r) => r !== other.id)
        }
      })
      refPicker.append(el('label', { attrs: { for: id } }, checkbox, el('span', { text: other.name })))
    }
    if (groups.length <= 1) refPicker.append(el('div', { class: 'muted text-xs', text: '没有其他策略组可引用' }))

    const errorHost = el('div')
    const strategySelect = el(
      'select',
      { class: 'select' },
      ...STRATEGIES.map((s) => el('option', { text: s.label, attrs: { value: s.value } })),
    ) as HTMLSelectElement
    strategySelect.value = strategy
    strategySelect.addEventListener('change', () => {
      strategy = strategySelect.value
    })

    openDialog({
      title: group ? '编辑策略组' : '新建策略组',
      description: '成员可以是显式勾选的节点，也可以是按来源/地区/关键词自动过滤出的节点。',
      content: el(
        'div',
        { class: 'stack' },
        field({ label: '名称' }, nameInput),
        field({ label: '类型' }, typeSegment),
        field({ label: '测速地址', hint: '仅 url-test / fallback / load-balance 使用' }, testUrlInput),
        el(
          'div',
          { class: 'form-grid form-grid-2' },
          field({ label: '测速间隔（秒）' }, intervalInput),
          field({ label: '负载均衡策略', hint: '仅 load-balance 使用' }, strategySelect),
        ),
        field({ label: '按来源过滤', hint: '留空表示不限制来源' }, filterSources),
        field({ label: '按地区过滤', hint: '地区码取自节点名，如 HK / JP / US' }, filterRegions),
        field({ label: '名称包含', hint: '任意一个关键词命中即纳入' }, filterInclude),
        field({ label: '名称排除', hint: '任意一个关键词命中即排除' }, filterExclude),
        field({ label: '显式成员', hint: '与过滤结果合并并去重' }, picker),
        field({ label: '引用其他策略组' }, refPicker),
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
            if (!name) {
              errorHost.append(note('策略组名不能为空', 'danger', { alert: true }))
              throw new Error('validation')
            }
            const splitList = (value: string) =>
              value
                .split(/[,，\s]+/)
                .map((s) => s.trim())
                .filter(Boolean)
            const filtersBody = {
              sources: splitList(filterSources.value),
              regions: splitList(filterRegions.value),
              include: splitList(filterInclude.value),
              exclude: splitList(filterExclude.value),
            }
            const body = {
              name,
              type,
              position: group?.position ?? groups.length,
              test_url: testUrlInput.value.trim() || null,
              interval_seconds: Number(intervalInput.value) || 300,
              strategy: strategy || null,
              lazy,
              filters: filtersBody,
              members: members.map((node_key, index) => ({ node_key, position: index })),
              refs,
            }
            try {
              if (group) {
                const res = await api.put<{ ok: boolean }>(`/api/groups/${group.id}`, body)
                void res
              } else {
                await api.post(`/api/profiles/${profile.id}/groups`, body)
              }
              toast(group ? '策略组已保存' : '策略组已创建', 'success')
              await refreshGroups()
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

  const renderList = () => {
    listHost.replaceChildren()
    if (groups.length === 0) {
      listHost.append(
        el(
          'div',
          { class: 'empty' },
          el('strong', { text: '还没有策略组' }),
          el('span', { text: '策略组决定客户端里每个分组能看到哪些节点；不建策略组也可以直接拉取节点。' }),
        ),
      )
      return
    }

    for (const group of groups) {
      const expanded = expandedSet.has(group.id)
      const bodyId = `group-body-${group.id}`

      const summaryText = el('div', { class: 'list-item-main' })
      const titleRow = el('div', { class: 'row-wrap' })
      titleRow.append(
        el('strong', { text: group.name }),
        badge(GROUP_TYPES.find((t) => t.value === group.type)?.label ?? group.type, 'primary'),
        badge(`${group.members?.length ?? 0} 个节点`, 'default'),
      )
      if ((group.refs ?? []).length > 0) titleRow.append(badge(`引用 ${(group.refs ?? []).length} 组`, 'default'))
      summaryText.append(titleRow)
      const filtered = (() => {
        try {
          const f = JSON.parse(group.filter_json ?? '{}') as Record<string, string[]>
          const parts: string[] = []
          if (f.sources?.length) parts.push(`来源 ${f.sources.join('/')}`)
          if (f.regions?.length) parts.push(`地区 ${f.regions.join('/')}`)
          if (f.include?.length) parts.push(`含 ${f.include.join('/')}`)
          if (f.exclude?.length) parts.push(`排除 ${f.exclude.join('/')}`)
          return parts.join(' · ')
        } catch {
          return ''
        }
      })()
      summaryText.append(
        el('span', {
          class: 'muted text-2xs',
          text: [group.test_url, group.interval_seconds ? `每 ${group.interval_seconds}s` : null, filtered || null]
            .filter(Boolean)
            .join(' · ') || '无过滤条件',
        }),
      )

      // 摘要行用 div[role=button]：里面是块级摘要结构（<strong>/<span>），
      // 塞进 <button> 会违反内容模型；同时补上键盘入口（Enter / 空格）。
      const toggle = () => {
        if (expandedSet.has(group.id)) expandedSet.delete(group.id)
        else expandedSet.add(group.id)
        renderList()
      }
      const summary = el(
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
        summaryText,
      )
      summary.addEventListener('click', toggle)
      summary.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          toggle()
        }
      })

      const wrapper = el('div', { class: 'group-card' }, summary)
      if (expanded) {
        const body = el('div', { class: 'group-body' })
        body.id = bodyId

        const memberChips = el('div', { class: 'chip-list' })
        for (const member of group.members ?? []) {
          memberChips.append(el('span', { class: 'chip', text: nodeName(member.node_key) }))
        }
        if ((group.members ?? []).length === 0) {
          memberChips.append(el('span', { class: 'muted text-xs', text: '未显式指定成员（可只用过滤器）' }))
        }

        const actions = el(
          'div',
          { class: 'row-wrap' },
          el('button', {
            class: 'btn btn-sm',
            text: '编辑',
            attrs: { type: 'button' },
            on: { click: () => openEditor(group) },
          }),
          el('button', {
            class: 'btn btn-sm btn-danger',
            text: '删除',
            attrs: { type: 'button' },
            on: {
              click: async () => {
                const confirmed = await confirmDialog({
                  title: `删除策略组「${group.name}」？`,
                  description: '引用它的其他策略组会失去这个引用；节点本身不受影响。',
                  confirmLabel: '删除',
                  danger: true,
                })
                if (!confirmed) return
                try {
                  await api.del(`/api/groups/${group.id}`)
                  toast('策略组已删除', 'success')
                  await refreshGroups()
                  await reload()
                } catch (err) {
                  toast(apiErrorMessage(err), 'danger')
                }
              },
            },
          }),
        )

        body.append(field({ label: '显式成员' }, memberChips), actions)
        wrapper.append(body)
      }
      listHost.append(wrapper)
    }
  }

  const addButton = el('button', {
    class: 'btn btn-sm',
    text: '新建策略组',
    attrs: { type: 'button' },
    on: { click: () => openEditor(null) },
  })
  const header = el(
    'div',
    { class: 'row-wrap' },
    el('span', { class: 'label-text', text: '策略组' }),
    el('span', { class: 'spacer' }),
    addButton,
  )
  host.append(header, listHost)
  // 首次加载：占位骨架，拿到数据后替换（不能清掉 header）
  listHost.append(el('div', { class: 'skeleton skeleton-line' }))

  const refreshGroups = async (): Promise<void> => {
    try {
      const res = await api.get<{ groups: GroupRow[] }>(`/api/profiles/${profile.id}/groups`)
      groups = res.groups
      renderList()
    } catch (err) {
      listHost.replaceChildren(note(apiErrorMessage(err), 'danger', { alert: true }))
    }
  }
  void refreshGroups()

  return host
}

