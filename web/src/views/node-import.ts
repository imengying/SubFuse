import { apiErrorMessage, type ApiClient } from '../api'
import { field, note, openDialog, textareaInput, textInput } from '../ui/components'
import { el } from '../ui/dom'
import { toast } from '../ui/toast'
import type { SourceRow } from '../types'

export function openNodeImport(
  api: ApiClient,
  sources: SourceRow[],
  reload: () => Promise<void>,
  fixedSource?: SourceRow,
) {
  const manual = sources.filter((s) => s.kind === 'manual')
  const destination = el(
    'select',
    { class: 'select' },
    ...manual.map((s) => el('option', { text: s.name, attrs: { value: s.id } })),
    el('option', { text: '+ 新建手工源', attrs: { value: 'new' } }),
    ...sources.filter((s) => s.kind === 'remote')
      .map((s) => el('option', { text: `${s.name}（远端）`, attrs: { value: s.id } })),
  ) as HTMLSelectElement
  destination.value = String(fixedSource?.id ?? manual.find((s) => s.enabled)?.id ?? 'new')
  const sourceName = textInput('', '例如：自建节点')
  const nameField = field({ label: '源名称' }, sourceName)
  const policy = el(
    'select',
    { class: 'select' },
    el('option', { text: '保留原节点，新增不同地址', attrs: { value: 'keep' } }),
    el('option', { text: '替换原节点并迁移绑定', attrs: { value: 'replace' } }),
  ) as HTMLSelectElement
  const policyField = field({ label: '同名节点处理' }, policy)
  const warning = el('div')
  const syncDestination = () => {
    const source = sources.find((s) => s.id === Number(destination.value))
    policy.value = 'keep'
    policyField.style.display = source?.kind === 'manual' ? '' : 'none'
    nameField.style.display = source ? 'none' : ''
    warning.replaceChildren()
    if (source?.kind === 'remote') warning.append(note('远端刷新时会将上游没有的节点标为失效。长期保留请选手工源。', 'warning'))
    if (source && !source.enabled) warning.append(note('该源已停用，启用后才能使用导入的节点。', 'warning'))
    warning.hidden = !warning.childElementCount
  }
  syncDestination()
  destination.addEventListener('change', syncDestination)

  const content = textareaInput('', '粘贴分享链接、Base64 或 Clash YAML…')
  const errorHost = el('div')
  openDialog({
    title: fixedSource ? `导入节点到「${fixedSource.name}」` : '导入节点',
    content: el(
      'div',
      { class: 'stack-sm' },
      !fixedSource && sources.length ? field({ label: '导入到源' }, destination) : null,
      nameField,
      warning,
      field({ label: '节点内容' }, content),
      policyField,
      errorHost,
    ),
    actions: [
      { label: '取消', onClick: () => undefined },
      {
        label: '导入',
        variant: 'primary',
        onClick: async () => {
          errorHost.replaceChildren()
          const creating = destination.value === 'new'
          if (creating && !sourceName.value.trim()) {
            errorHost.append(note('请输入源名称', 'danger', { alert: true }))
            return false
          }
          if (!content.value.trim()) {
            errorHost.append(note('内容不能为空', 'danger', { alert: true }))
            return false
          }
          try {
            const { stats } = await api.post<{ stats: { added: number; updated: number; restored: number; warnings: number } }>(
              '/api/nodes/import', {
                source_id: creating ? undefined : Number(destination.value),
                source_name: creating ? sourceName.value.trim() : undefined,
                replace_same_name: policy.value === 'replace',
                content: content.value,
              },
            )
            const restored = stats.restored ? ` · 恢复 ${stats.restored}` : ''
            const warnings = stats.warnings ? ` · ${stats.warnings} 条解析提示` : ''
            toast(`导入完成：新增 ${stats.added} · 更新 ${stats.updated}${restored}${warnings}`, warnings ? 'warning' : 'success')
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
