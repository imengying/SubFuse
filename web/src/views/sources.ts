/** 源管理：新增/编辑/删除远端与手工源，支持手工建源直导与单源增量导入。 */
import { el, icon, ICONS } from '../ui/dom'
import {
  asyncButton,
  badge,
  button,
  confirmDialog,
  field,
  note,
  openDialog,
  switchField,
  textareaInput,
  textInput,
} from '../ui/components'
import { card } from '../ui/parts'
import { formatDateTime, formatRelative } from '../ui/format'
import { summarizeUsage } from '../ui/usage'
import { usageLine } from '../ui/usage-dom'
import { apiErrorMessage, type ApiClient } from '../api'
import { toast } from '../ui/toast'
import type { AppState, SourceRow } from '../types'

export function renderSources(api: ApiClient, state: AppState, reload: () => Promise<void>): HTMLElement {
  const openManualImport = (source: SourceRow) => {
    const contentInput = textareaInput('', '粘贴分享链接（vless/vmess/trojan/ss/hy2…）、Base64 订阅或 Clash YAML…')
    const errorHost = el('div')
    openDialog({
      title: `导入节点到「${source.name}」`,
      description: '支持明文分享链接、Base64 订阅与 Clash YAML，增量合并到当前源，不会覆盖已有节点。',
      content: el('div', { class: 'stack' }, field({ label: '节点内容' }, contentInput), errorHost),
      actions: [
        { label: '取消', onClick: () => undefined },
        {
          label: '导入',
          variant: 'primary',
          onClick: async () => {
            errorHost.replaceChildren()
            if (!contentInput.value.trim()) {
              errorHost.append(note('内容不能为空', 'danger', { alert: true }))
              throw new Error('validation')
            }
            try {
              const res = await api.post<{ stats: { added: number; updated: number } }>('/api/nodes/import', {
                source_id: source.id,
                content: contentInput.value,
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

  const openEditor = (source: SourceRow | null) => {
    let kind: 'remote' | 'manual' = source?.kind ?? 'remote'
    let enabled = source ? source.enabled === 1 : true
    const nameInput = textInput(source?.name ?? '', '例如：机场 A / 自建节点')
    const urlInput = textInput(
      '',
      source?.has_url ? '留空表示不修改现有地址' : 'https://example.com/api/v1/client/subscribe?token=...',
    )
    urlInput.type = 'url'
    const intervalInput = el('input', {
      class: 'input',
      attrs: { type: 'number', min: 1, max: 10080 },
    }) as HTMLInputElement
    intervalInput.value = String(source?.fetch_interval_minutes ?? 720)
    const uaInput = textInput(source?.user_agent ?? '', '可选，自定义 User-Agent')
    const manualContentInput = textareaInput('', '粘贴分享链接、Base64 订阅或 Clash YAML（也可创建后再导入）…')
    const errorHost = el('div')

    const urlField = field({ label: '上游地址', hint: '仅支持公网 http(s)；内网、回环与元数据地址会被拒绝' }, urlInput)
    const remoteMetaGrid = el(
      'div',
      { class: 'form-grid form-grid-2' },
      field({ label: '刷新间隔（分钟）', hint: '默认 720 分钟（12 小时）' }, intervalInput),
      field({ label: 'User-Agent', hint: '留空使用默认标识' }, uaInput),
    )
    const manualContentField = field(
      { label: '节点内容（可选）', hint: '填写后将在创建源时立即解析并导入节点' },
      manualContentInput,
    )

    const syncKindVisibility = () => {
      const isRemote = kind === 'remote'
      urlField.style.display = isRemote ? '' : 'none'
      remoteMetaGrid.style.display = isRemote ? '' : 'none'
      manualContentField.style.display = !source && !isRemote ? '' : 'none'
    }
    syncKindVisibility()

    const kindSwitch = el(
      'div',
      { class: 'segmented', attrs: { role: 'tablist', 'aria-label': '源类型' } },
      ...[
        { value: 'remote', label: '远端订阅' },
        { value: 'manual', label: '手工导入' },
      ].map((opt) => {
        const btn = el('button', {
          text: opt.label,
          attrs: { type: 'button', role: 'tab', 'aria-selected': kind === opt.value ? 'true' : 'false' },
        })
        btn.addEventListener('click', () => {
          kind = opt.value as 'remote' | 'manual'
          kindSwitch.querySelectorAll('button').forEach((b) => b.setAttribute('aria-selected', String(b === btn)))
          syncKindVisibility()
        })
        return btn
      }),
    )

    const body = el(
      'div',
      { class: 'stack' },
      field({ label: '源名称' }, nameInput),
      source ? null : field({ label: '类型' }, kindSwitch),
      urlField,
      remoteMetaGrid,
      manualContentField,
      switchField('启用该源', enabled, (value) => {
        enabled = value
      }),
      errorHost,
    )

    openDialog({
      title: source ? '编辑源' : '添加源',
      description: source ? undefined : '远端源按刷新间隔抓取并解析；手工源支持直接粘贴导入节点。',
      content: body,
      actions: [
        { label: '取消', onClick: () => undefined },
        {
          label: source ? '保存' : '创建',
          variant: 'primary',
          onClick: async () => {
            errorHost.replaceChildren()
            const name = nameInput.value.trim()
            if (!name) {
              errorHost.append(note('名称不能为空', 'danger', { alert: true }))
              throw new Error('validation')
            }
            const nextUrl = urlInput.value.trim()
            if (!source && kind === 'remote' && !nextUrl) {
              errorHost.append(note('远端源必须填写上游地址', 'danger', { alert: true }))
              throw new Error('validation')
            }
            try {
              const payload = {
                name,
                kind,
                url: kind === 'remote' && nextUrl ? nextUrl : undefined,
                enabled,
                fetch_interval_minutes: Number(intervalInput.value) || 720,
                user_agent: uaInput.value.trim() || null,
              }
              if (source) {
                await api.put(`/api/sources/${source.id}`, payload)
                toast('源已保存', 'success')
              } else {
                const created = await api.post<{ ok: boolean; id: number }>('/api/sources', payload)
                const initialContent = manualContentInput.value.trim()
                if (kind === 'manual' && initialContent && created.id) {
                  const imp = await api.post<{ stats: { added: number; updated: number } }>('/api/nodes/import', {
                    source_id: created.id,
                    content: initialContent,
                  })
                  toast(`源已创建，已导入 ${imp.stats.added} 个节点`, 'success')
                } else {
                  toast('源已创建', 'success')
                }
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

  const rows = state.sources.map((source) => {
    const primaryAction =
      source.kind === 'remote'
        ? asyncButton({
            label: '刷新',
            iconPath: ICONS.refresh,
            size: 'sm',
            pendingLabel: '刷新中…',
            onClick: async () => {
              try {
                const res = await api.post<{ stats: { added: number; updated: number; staled: number } }>(
                  `/api/sources/${source.id}/refresh`,
                )
                toast(`新增 ${res.stats.added} · 更新 ${res.stats.updated} · 失效 ${res.stats.staled}`, 'success')
                await reload()
              } catch (err) {
                toast(apiErrorMessage(err), 'danger')
              }
            },
          })
        : button({
            label: '导入节点',
            variant: 'primary',
            iconPath: ICONS.upload,
            size: 'sm',
            onClick: () => openManualImport(source),
          })

    const editBtn = el(
      'button',
      {
        class: 'icon-act',
        attrs: { type: 'button', title: '编辑', 'aria-label': `编辑 ${source.name}` },
        on: { click: () => openEditor(source) },
      },
      icon(ICONS.edit, 15),
    )

    const delBtn = el(
      'button',
      {
        class: 'icon-act icon-act-danger',
        attrs: { type: 'button', title: '删除', 'aria-label': `删除 ${source.name}` },
        on: {
          click: async () => {
            const confirmed = await confirmDialog({
              title: `删除源「${source.name}」？`,
              description: '该源的节点与它们在订阅、策略组里的绑定会一并被级联清理，且不可恢复。',
              confirmLabel: '删除',
              danger: true,
            })
            if (!confirmed) return
            try {
              await api.del(`/api/sources/${source.id}`)
              toast('源已删除', 'success')
              await reload()
            } catch (err) {
              toast(apiErrorMessage(err), 'danger')
            }
          },
        },
      },
      icon(ICONS.trash, 15),
    )

    const meta = el(
      'div',
      { class: 'row-wrap' },
      el('strong', { text: source.name }),
      badge(source.kind === 'remote' ? '远端' : '手工', 'default'),
      source.enabled === 1 ? badge('启用', 'ok') : badge('停用', 'danger'),
      source.last_error ? badge('上次失败', 'danger') : null,
    )

    const detail =
      source.kind === 'remote'
        ? `${source.node_count} 个节点（失效 ${source.stale_count}）· 最近刷新 ${formatRelative(
            source.last_refresh_at,
          )} · 每 ${source.fetch_interval_minutes} 分钟`
        : `${source.node_count} 个节点 · 创建于 ${formatDateTime(source.created_at)}`

    const usage = summarizeUsage({
      upload: source.userinfo_upload,
      download: source.userinfo_download,
      total: source.userinfo_total,
      expire: source.userinfo_expire,
    })

    return el(
      'div',
      { class: 'list-item' },
      el(
        'div',
        { class: 'list-item-main' },
        meta,
        el('span', { class: 'muted-45 text-xs break-words', text: detail }),
        usage ? usageLine(usage) : null,
        source.last_error ? el('span', { class: 'health-err break-words', text: `错误：${source.last_error}` }) : null,
      ),
      el('div', { class: 'list-item-actions' }, primaryAction, editBtn, delBtn),
    )
  })

  const list =
    rows.length === 0
      ? el(
          'div',
          { class: 'empty' },
          el('strong', { text: '还没有源' }),
          el('span', { text: '点击右上角「添加源」导入远端订阅或手工节点。' }),
        )
      : el('div', { class: 'list' }, ...rows)

  const addButton = button({
    label: '添加源',
    variant: 'primary',
    iconPath: ICONS.plus,
    onClick: () => openEditor(null),
  })

  return el(
    'div',
    { class: 'stack animate-page-in' },
    card('源管理', list, '导入上游订阅或手工节点，远端源按刷新间隔自动同步。', {
      action: addButton,
    }),
  )
}
