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
  segmented,
  switchField,
  textareaInput,
  textInput,
} from '../ui/components'
import { card } from '../ui/parts'
import { formatDateTime, formatRelative } from '../ui/format'
import { summarizeUsage } from '../ui/usage'
import { usageLine } from '../ui/usage-dom'
import { apiErrorMessage, type ApiClient } from '../api'
import { openNodeImport } from './node-import'
import { toast } from '../ui/toast'
import type { AppState, SourceRow } from '../types'

export function renderSources(api: ApiClient, state: AppState, reload: () => Promise<void>, create = false): HTMLElement {
  const openEditor = (source: SourceRow | null) => {
    let kind: 'remote' | 'manual' = source?.kind ?? 'remote'
    let enabled = source ? source.enabled === 1 : true
    const nameInput = textInput(source?.name ?? '', '源名称')
    const urlInput = textInput(
      source?.url ?? '',
      'https://example.com/api/v1/client/subscribe?token=...',
    )
    urlInput.type = 'url'
    const intervalInput = el('input', {
      class: 'input',
      attrs: { type: 'number', min: 1, max: 10080 },
    }) as HTMLInputElement
    intervalInput.value = String(source?.fetch_interval_minutes ?? 720)
    const uaInput = textInput(source?.user_agent ?? '', '留空默认 FlClash')
    const manualContentInput = textareaInput('', '粘贴节点链接、Base64 或 Clash YAML（可选）')
    const errorHost = el('div')

    const urlField = field({ label: '订阅地址' }, urlInput)
    const remoteMetaGrid = el(
      'div',
      { class: 'form-grid form-grid-2' },
      field({ label: '刷新间隔（分钟）' }, intervalInput),
      field({ label: 'User-Agent' }, uaInput),
    )
    const manualContentField = field(
      { label: '节点内容（可选）' },
      manualContentInput,
    )

    const syncKindVisibility = () => {
      const isRemote = kind === 'remote'
      urlField.style.display = isRemote ? '' : 'none'
      remoteMetaGrid.style.display = isRemote ? '' : 'none'
      manualContentField.style.display = !source && !isRemote ? '' : 'none'
    }
    syncKindVisibility()

    const kindSwitch = segmented<'remote' | 'manual'>(
      [
        { value: 'remote', label: '远端订阅' },
        { value: 'manual', label: '手工导入' },
      ],
      kind,
      (next) => {
        kind = next
        syncKindVisibility()
      },
      '源类型',
    )

    const body = el(
      'div',
      { class: 'stack' },
      field({ label: '源名称' }, nameInput),
      source ? null : field({ label: '类型' }, kindSwitch),
      urlField,
      remoteMetaGrid,
      manualContentField,
      switchField('启用', enabled, (value) => {
        enabled = value
      }),
      errorHost,
    )

    openDialog({
      title: source ? '编辑源' : '添加源',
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
              return false
            }
            if (kind === 'remote' && (!intervalInput.value || !intervalInput.checkValidity())) {
              errorHost.append(note('刷新间隔必须为 1–10080 的整数分钟', 'danger', { alert: true }))
              return false
            }
            const nextUrl = urlInput.value.trim()
            if (kind === 'remote' && !nextUrl && (!source || Boolean(source.url))) {
              errorHost.append(note('远端源必须填写订阅地址', 'danger', { alert: true }))
              return false
            }
            try {
              const payload = {
                name,
                kind,
                url: kind === 'remote' && nextUrl ? nextUrl : undefined,
                enabled,
                fetch_interval_minutes: kind === 'remote' ? Number(intervalInput.value) : undefined,
                user_agent: kind === 'remote' ? uaInput.value.trim() || null : undefined,
              }
              if (source) {
                await api.put(`/api/sources/${source.id}`, payload)
                toast('源已保存', 'success')
              } else {
                const initialContent = manualContentInput.value.trim()
                if (kind === 'manual' && initialContent) {
                  const imp = await api.post<{ stats: { added: number; updated: number } }>('/api/nodes/import', {
                    source_name: name,
                    enabled,
                    content: initialContent,
                  })
                  toast(`源已创建，已导入 ${imp.stats.added} 个节点`, 'success')
                } else {
                  const created = await api.post<{
                    id: number
                    refresh?: { ok: boolean; error?: string; stats?: { added: number; warnings: number } }
                  }>('/api/sources', payload)
                  if (created.refresh) {
                    if (created.refresh.ok) {
                      const added = created.refresh.stats?.added ?? 0
                      const warn = created.refresh.stats?.warnings ? ` · ${created.refresh.stats.warnings} 条解析提示` : ''
                      toast(`源已创建，已拉取 ${added} 个节点${warn}`, warn ? 'warning' : 'success')
                    } else {
                      toast(`源已创建，拉取失败：${created.refresh.error ?? '未知错误'}`, 'warning')
                    }
                  } else {
                    toast('源已创建', 'success')
                  }
                }
              }
              await reload()
            } catch (err) {
              const message = apiErrorMessage(err)
              errorHost.append(note(message, 'danger', { alert: true }))
              return false
            }
          },
        },
      ],
    })
  }

  if (create) openEditor(null)

  const rows = state.sources.map((source) => {
    const primaryAction =
      source.kind === 'remote'
        ? asyncButton({
            label: '刷新',
            variant: 'tonal',
            iconPath: ICONS.refresh,
            size: 'sm',
            pendingLabel: '刷新中…',
            disabled: !source.enabled,
            onClick: async () => {
              try {
                const res = await api.post<{ stats: { added: number; updated: number; staled: number; warnings: number } }>(
                  `/api/sources/${source.id}/refresh`,
                )
                const warning = res.stats.warnings ? ` · ${res.stats.warnings} 条解析提示` : ''
                toast(`新增 ${res.stats.added} · 更新 ${res.stats.updated} · 失效 ${res.stats.staled}${warning}`, warning ? 'warning' : 'success')
                await reload()
              } catch (err) {
                toast(apiErrorMessage(err), 'danger')
                await reload()
              }
            },
          })
        : button({
            label: '导入',
            variant: 'tonal',
            iconPath: ICONS.upload,
            size: 'sm',
            onClick: () => openNodeImport(api, state.sources, reload, source),
          })

    const editBtn = el(
      'button',
      {
        class: 'icon-act',
        attrs: { type: 'button', title: '编辑', 'aria-label': `编辑 ${source.name}` },
        on: { click: () => openEditor(source) },
      },
      icon(ICONS.edit, 18),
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
              description: '将同时删除关联节点与绑定，不可撤销。',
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
      icon(ICONS.trash, 18),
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
        ? `${source.node_count} 个节点 · 刷新时间 ${formatRelative(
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
        source.kind === 'remote' && source.url
          ? el('div', { class: 'source-url mono break-all', text: source.url })
          : null,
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
          el('strong', { text: '暂无源' }),
          el('span', { text: '点击「添加源」开始' }),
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
    { class: 'stack' },
    card('源管理', list, undefined, {
      action: addButton,
    }),
  )
}
