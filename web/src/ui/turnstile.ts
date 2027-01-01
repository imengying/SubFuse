/**
 * Cloudflare Turnstile 前端接线（原生 DOM，不依赖任何框架）。
 *
 * 脚本按需注入（仅登录页且配置了站点公钥时才加载），显式渲染模式：
 *   - 没配置 siteKey 时整个区块不渲染（后端也不校验）
 *   - 校验通过后短暂停留确认，随即自动淡出并隐藏；过期/失败/重置时自动重新展示
 *   - 主题切换需要销毁重建组件（Turnstile 只在 render 时读一次主题）
 */
import { el } from './dom'

interface TurnstileApi {
  render: (
    node: HTMLElement,
    options: {
      sitekey: string
      theme?: string
      size?: string
      language?: string
      appearance?: string
      execution?: string
      'refresh-expired'?: string
      callback: (token: string) => void
      'expired-callback'?: () => void
      'error-callback'?: (errorCode?: string) => boolean | void
      'timeout-callback'?: () => void
      'unsupported-callback'?: () => void
    },
  ) => string
  reset?: (widgetId?: string) => void
  remove?: (widgetId?: string) => void
  getResponse?: (widgetId?: string) => string | undefined
}

declare global {
  interface Window {
    turnstile?: TurnstileApi
  }
}

const SCRIPT_URL = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit'
const LOAD_TIMEOUT_MS = 10_000
/** 验证通过后保留极短视觉确认时间再自动隐藏 */
const AUTO_HIDE_DELAY_MS = 400
const AUTO_HIDE_FADE_MS = 180
/** 这些错误码是配置问题，重试也没用，不要自动重置陷入死循环 */
const CONFIG_ERRORS = new Set(['110100', '110110', '110200', '400020'])

export function formatTurnstileError(errorCode?: string): string {
  const code = String(errorCode ?? '').trim()
  if (code === '110200') return '人机验证域名未授权（110200）：请把当前域名加入 Turnstile 白名单'
  if (code === '110100' || code === '110110' || code === '400020') {
    return `人机验证站点公钥无效（${code}）：请检查配置`
  }
  if (code.startsWith('600')) {
    return `当前浏览器环境未通过人机验证（${code}），可关闭拦截插件、切换网络或更换浏览器后重试`
  }
  return code ? `人机验证出错（${code}），请重试` : '人机验证出错，请重试'
}

let scriptPromise: Promise<void> | null = null

function loadScript(): Promise<void> {
  if (window.turnstile) return Promise.resolve()
  if (scriptPromise) return scriptPromise

  scriptPromise = new Promise((resolve, reject) => {
    const script = document.createElement('script')
    let settled = false
    const finish = (error?: Error): void => {
      if (settled) return
      settled = true
      window.clearTimeout(timer)
      if (error) {
        script.remove()
        scriptPromise = null
        reject(error)
      } else {
        resolve()
      }
    }
    const timer = window.setTimeout(() => finish(new Error('人机验证组件加载超时')), LOAD_TIMEOUT_MS)
    script.src = SCRIPT_URL
    script.async = true
    script.defer = true
    script.onload = () => finish()
    script.onerror = () => finish(new Error('人机验证组件加载失败'))
    document.head.append(script)
  })
  return scriptPromise
}

export interface TurnstileWidget {
  element: HTMLElement
  /** 当前令牌；没有则返回空字符串（可能还在校验中或已过期） */
  token(): string
  /** 丢弃当前令牌并重新校验（登录失败后调用） */
  reset(): void
  /** 用户点了登录但还没拿到令牌时，触发一次重新加载 */
  retry(): void
  /** 是否已处于失败态（重置前需要用户在界面上确认） */
  failed(): boolean
  destroy(): void
}

export interface TurnstileOptions {
  siteKey: string
  theme: 'light' | 'dark'
  onError: (message: string) => void
  onVerified?: () => void
}

export function createTurnstileWidget(options: TurnstileOptions): TurnstileWidget {
  const key = options.siteKey.trim()
  const host = el('div', { class: 'cf-turnstile' })
  const section = el('div', { class: 'turnstile-section' }, host)
  let widgetId: string | undefined
  let token = ''
  let failed = false
  let mounted = false
  let disposed = false
  let hideDelayTimer: number | undefined
  let hideDoneTimer: number | undefined

  const cancelHideTimers = (): void => {
    if (hideDelayTimer !== undefined) {
      window.clearTimeout(hideDelayTimer)
      hideDelayTimer = undefined
    }
    if (hideDoneTimer !== undefined) {
      window.clearTimeout(hideDoneTimer)
      hideDoneTimer = undefined
    }
  }

  const showSection = (): void => {
    cancelHideTimers()
    section.classList.remove('turnstile-hiding')
    section.hidden = false
  }

  const scheduleAutoHide = (): void => {
    cancelHideTimers()
    if (section.hidden) return
    hideDelayTimer = window.setTimeout(() => {
      hideDelayTimer = undefined
      if (disposed || !token) return
      section.classList.add('turnstile-hiding')
      hideDoneTimer = window.setTimeout(() => {
        hideDoneTimer = undefined
        if (disposed || !token) return
        section.hidden = true
        section.classList.remove('turnstile-hiding')
      }, AUTO_HIDE_FADE_MS)
    }, AUTO_HIDE_DELAY_MS)
  }

  const removeWidget = (): void => {
    cancelHideTimers()
    if (widgetId !== undefined && window.turnstile) {
      try {
        window.turnstile.remove?.(widgetId)
      } catch {
        // 节点可能已被替换，忽略
      }
    }
    widgetId = undefined
    host.replaceChildren()
  }

  const mount = async (): Promise<void> => {
    if (mounted || disposed || !key) return
    mounted = true
    try {
      await loadScript()
    } catch {
      mounted = false
      showSection()
      options.onError('人机验证组件加载失败，请检查网络后重试')
      return
    }
    if (disposed || !window.turnstile || widgetId !== undefined) return
    widgetId = window.turnstile.render(host, {
      sitekey: key,
      theme: options.theme,
      size: 'flexible',
      language: 'zh-cn',
      appearance: 'always',
      execution: 'render',
      'refresh-expired': 'auto',
      callback: (value: string) => {
        token = value
        failed = false
        options.onVerified?.()
        scheduleAutoHide()
      },
      'expired-callback': () => {
        token = ''
        showSection()
      },
      'timeout-callback': () => {
        token = ''
        failed = true
        showSection()
        options.onError('人机验证超时，请点击登录重试')
      },
      'error-callback': (errorCode?: string) => {
        token = ''
        failed = true
        showSection()
        options.onError(formatTurnstileError(errorCode))
        return CONFIG_ERRORS.has(String(errorCode ?? '').trim())
      },
      'unsupported-callback': () => {
        token = ''
        failed = true
        showSection()
        options.onError('当前浏览器不支持人机验证组件，请更换浏览器')
      },
    })
  }

  if (key) void mount()

  return {
    element: section,
    token: () => {
      if (token) return token
      if (widgetId !== undefined && window.turnstile?.getResponse) {
        try {
          const value = window.turnstile.getResponse(widgetId)
          if (value) {
            token = value
            options.onVerified?.()
            scheduleAutoHide()
          }
          return value ?? ''
        } catch {
          return ''
        }
      }
      return ''
    },
    reset: () => {
      if (disposed || !key) return
      token = ''
      failed = false
      showSection()
      if (widgetId !== undefined && window.turnstile) window.turnstile.reset?.(widgetId)
      else void mount()
    },
    retry: () => {
      if (disposed || !key) return
      mounted = false
      removeWidget()
      token = ''
      failed = false
      showSection()
      void mount()
    },
    failed: () => failed,
    destroy: () => {
      disposed = true
      removeWidget()
    },
  }
}
