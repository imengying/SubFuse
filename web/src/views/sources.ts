/** 源管理：新增/编辑/删除远端源，手工源只看记录；单源刷新与全部刷新。 */
import { el } from '../ui/dom'
import { asyncButton, badge, confirmDialog, field, note, openDialog, switchField, textInput } from '../ui/components'
import { card } from '../ui/parts'
import { formatDateTime, formatRelative } from '../ui/format'
import { summarizeUsage } from '../ui/usage'
import { usageLine } from '../ui/usage-dom'
import { apiErrorMessage, type ApiClient } from '../api'
import { toast } from '../ui/toast'
import type { AppState, SourceRow } from '../types'

export function renderSources(api: ApiClient, state: AppState, reload: () => Promise<void>): HTMLElement {
  const openEditor = (source: SourceRow | null) => {
    let kind: 'remote' | 'manual' = source?.kind ?? 'remote'
    let enabled = source ? source.enabled === 1 : true
    const nameInput = textInput(source?.name ?? '', '例如：机场 A')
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
    const errorHost = el('div')

    const urlField = field({ label: '上游地址', hint: '仅支持公网 http(s)；内网、回环与元数据地址会被拒绝' }, urlInput)
    const syncKindVisibility = () => {
      urlField.style.display = kind === 'remote' ? '' : 'none'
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

    const content = el(
      'div',
      { class: 'stack' },
      field({ label: '名称' }, nameInput),
      source ? null : field({ label: '类型' }, kindSwitch),
      urlField,
      el(
        'div',
        { class: 'form-grid form-grid-2' },
        field({ label: '刷新间隔（分钟）', hint: '默认 720 分钟（12 小时）' }, intervalInput),
        field({ label: 'User-Agent' }, uaInput),
      ),
      switchField('启用', enabled, (value) => {
        enabled = value
      }),
      errorHost,
    )

    openDialog({
      title: source ? '编辑源' : '新增源',
      description: source ? undefined : '远端源会被定时抓取并解析为节点；手工源通过节点池导入内容。',
      content,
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
              const body = {
                name,
                kind,
                url: kind === 'remote' && nextUrl ? nextUrl : undefined,
                enabled,
                fetch_interval_minutes: Number(intervalInput.value) || 720,
                user_agent: uaInput.value.trim() || null,
              }
              if (source) await api.put(`/api/sources/${source.id}`, body)
              else await api.post('/api/sources', body)
              toast(source ? '源已保存' : '源已创建', 'success')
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
    const controls = el(
      'div',
      { class: 'list-item-actions' },
      source.kind === 'remote'
        ? asyncButton({
            label: '刷新',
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
        : null,
      el('button', {
        class: 'btn btn-sm',
        text: '编辑',
        attrs: { type: 'button' },
        on: { click: () => openEditor(source) },
      }),
      el('button', {
        class: 'btn btn-sm btn-danger',
        text: '删除',
        attrs: { type: 'button' },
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
      }),
    )

    const meta = el('div', { class: 'row-wrap' })
    meta.append(
      el('strong', { text: source.name }),
      badge(source.kind === 'remote' ? '远端' : '手工', 'default'),
      source.enabled === 1 ? badge('启用', 'ok') : badge('停用', 'danger'),
      source.last_error ? badge('上次失败', 'danger') : source.last_success_at ? badge('正常', 'ok') : badge('未刷新', 'default'),
    )

    const detail =
      source.kind === 'remote'
        ? `节点 ${source.node_count}（失效 ${source.stale_count}）· 最近刷新 ${formatRelative(
            source.last_refresh_at,
          )} · 每 ${source.fetch_interval_minutes} 分钟`
        : `节点 ${source.node_count} · 创建于 ${formatDateTime(source.created_at)}`

    // 上游在 Subscription-Userinfo 里报的流量/到期：解析后一直存在库里，这里才展示出来
    const usage = summarizeUsage({
      upload: source.userinfo_upload,
      download: source.userinfo_download,
      total: source.userinfo_total,
      expire: source.userinfo_expire,
    })

    const item = el(
      'div',
      { class: 'list-item' },
      el(
        'div',
        { class: 'list-item-main' },
        meta,
        el('span', { class: 'muted text-2xs break-words', text: detail }),
        usage ? usageLine(usage) : null,
        source.last_error ? el('span', { class: 'text-2xs break-words', text: `错误：${source.last_error}` }) : null,
      ),
      controls,
    )
    return item
  })

  const list =
    rows.length === 0
      ? el(
          'div',
          { class: 'empty' },
          el('strong', { text: '还没有源' }),
          el('span', { text: '添加一个远端订阅源，或者在「节点池」里手工导入节点。' }),
        )
      : el('div', { class: 'list' }, ...rows)

  const addButton = el('button', {
    class: 'btn btn-primary btn-sm',
    text: '新增源',
    attrs: { type: 'button' },
    on: { click: () => openEditor(null) },
  })

  return el(
    'div',
    { class: 'stack animate-page-in' },
    el('h1', { class: 'page-title', text: '源管理' }),
    card('上游源', list, '远端源按刷新间隔抓取并解析；手工源由节点导入维护', { action: addButton }),
  )
}
