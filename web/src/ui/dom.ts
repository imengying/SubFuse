/** 轻量 DOM 构造工具：无框架，避免手写 innerHTML 造成的 XSS 面。 */

type Child = Node | string | null | undefined | false
type AttrValue = string | number | boolean | null | undefined

export interface ElProps {
  class?: string
  text?: string
  html?: never
  style?: string
  attrs?: Record<string, AttrValue>
  dataset?: Record<string, string>
  on?: Partial<{
    [K in keyof HTMLElementEventMap]: (event: HTMLElementEventMap[K]) => void
  }>
  children?: Child[]
}

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: ElProps = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  if (props.class) node.className = props.class
  if (props.text !== undefined) node.textContent = props.text
  if (props.style !== undefined) node.setAttribute('style', props.style)
  if (props.attrs) {
    for (const [name, value] of Object.entries(props.attrs)) {
      if (value === false || value === null || value === undefined) continue
      node.setAttribute(name, value === true ? '' : String(value))
    }
  }
  if (props.dataset) {
    for (const [key, value] of Object.entries(props.dataset)) node.dataset[key] = value
  }
  if (props.on) {
    for (const [event, handler] of Object.entries(props.on)) {
      node.addEventListener(event, handler as EventListener)
    }
  }
  for (const child of [...(props.children ?? []), ...children]) {
    if (child === null || child === undefined || child === false) continue
    node.append(child)
  }
  return node
}

export function clear(node: HTMLElement): void {
  while (node.firstChild) node.removeChild(node.firstChild)
}

export function mount(parent: HTMLElement, ...children: Child[]): void {
  clear(parent)
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue
    parent.append(child)
  }
}

export function icon(path: string, size = 16): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(ns, 'svg')
  svg.setAttribute('width', String(size))
  svg.setAttribute('height', String(size))
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('fill', 'none')
  svg.setAttribute('stroke', 'currentColor')
  svg.setAttribute('stroke-width', '2')
  svg.setAttribute('stroke-linecap', 'round')
  svg.setAttribute('stroke-linejoin', 'round')
  svg.setAttribute('aria-hidden', 'true')
  const p = document.createElementNS(ns, 'path')
  p.setAttribute('d', path)
  svg.append(p)
  return svg
}

let logoUid = 0

/** 品牌矢量 Logo（与 favicon.svg 一致；纯 DOM 创建，不碰 innerHTML） */
export function brandLogo(size = 28): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg'
  const id = `sf-g-${++logoUid}`
  const svg = document.createElementNS(ns, 'svg')
  svg.setAttribute('width', String(size))
  svg.setAttribute('height', String(size))
  svg.setAttribute('viewBox', '0 0 64 64')
  svg.setAttribute('fill', 'none')
  svg.setAttribute('aria-hidden', 'true')
  svg.classList.add('brand-svg')

  const defs = document.createElementNS(ns, 'defs')
  const grad = document.createElementNS(ns, 'linearGradient')
  grad.setAttribute('id', id)
  grad.setAttribute('x1', '6')
  grad.setAttribute('y1', '4')
  grad.setAttribute('x2', '58')
  grad.setAttribute('y2', '60')
  grad.setAttribute('gradientUnits', 'userSpaceOnUse')
  for (const [offset, color] of [
    ['0%', '#6366f1'],
    ['55%', '#3b82f6'],
    ['100%', '#0ea5e9'],
  ]) {
    const stop = document.createElementNS(ns, 'stop')
    stop.setAttribute('offset', offset)
    stop.setAttribute('stop-color', color)
    grad.append(stop)
  }
  defs.append(grad)
  svg.append(defs)

  const rect = document.createElementNS(ns, 'rect')
  rect.setAttribute('x', '2')
  rect.setAttribute('y', '2')
  rect.setAttribute('width', '60')
  rect.setAttribute('height', '60')
  rect.setAttribute('rx', '16')
  rect.setAttribute('fill', `url(#${id})`)
  svg.append(rect)

  const paths: [string, string][] = [
    ['M16 20H24C29.5 20 31.5 32 37 32H48', '1'],
    ['M16 44H24C29.5 44 31.5 32 37 32H48', '0.72'],
    ['M42 25L49 32L42 39', '1'],
  ]
  for (const [d, opacity] of paths) {
    const p = document.createElementNS(ns, 'path')
    p.setAttribute('d', d)
    p.setAttribute('stroke', '#ffffff')
    p.setAttribute('stroke-width', '5')
    p.setAttribute('stroke-linecap', 'round')
    p.setAttribute('stroke-linejoin', 'round')
    if (opacity !== '1') p.setAttribute('stroke-opacity', opacity)
    svg.append(p)
  }
  for (const [cy, opacity] of [
    ['20', '1'],
    ['44', '0.82'],
  ]) {
    const c = document.createElementNS(ns, 'circle')
    c.setAttribute('cx', '16')
    c.setAttribute('cy', cy)
    c.setAttribute('r', '3.5')
    c.setAttribute('fill', '#ffffff')
    if (opacity !== '1') c.setAttribute('fill-opacity', opacity)
    svg.append(c)
  }
  return svg
}

/** 常用图标路径（lucide 风格，内联避免额外依赖） */
export const ICONS = {
  plus: 'M5 12h14M12 5v14',
  refresh: 'M21 12a9 9 0 1 1-2.64-6.36M21 3v6h-6',
  trash: 'M3 6h18M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6',
  copy: 'M9 9h10v10H9zM5 15V5a2 2 0 0 1 2-2h10',
  edit: 'M12 20h9M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4Z',
  check: 'M20 6 9 17l-5-5',
  x: 'M18 6 6 18M6 6l12 12',
  moon: 'M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z',
  sun: 'M12 17a5 5 0 1 0 0-10 5 5 0 0 0 0 10ZM12 1v2M12 21v2M4.2 4.2l1.4 1.4M18.4 18.4l1.4 1.4M1 12h2M21 12h2M4.2 19.8l1.4-1.4M18.4 5.6l1.4-1.4',
  logout: 'M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9',
  dashboard: 'M3 13h8V3H3v10ZM13 21h8V3h-8v18ZM3 21h8v-6H3v6Z',
  layers: 'M12 2 2 7l10 5 10-5-10-5ZM2 17l10 5 10-5M2 12l10 5 10-5',
  link: 'M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71',
  nodes: 'M12 2v6M12 16v6M4.9 4.9l4.2 4.2M14.9 14.9l4.2 4.2M2 12h6M16 12h6M4.9 19.1l4.2-4.2M14.9 9.1l4.2-4.2',
  settings: 'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6ZM19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z',
  chevron: 'm6 9 6 6 6-6',
  upload: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M17 8l-5-5-5 5M12 3v12',
  gear: 'M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3M2 14h4M10 8h4M18 16h4',
  qr: 'M3 3h6v6H3V3ZM15 3h6v6h-6V3ZM3 15h6v6H3v-6ZM15 15h2v2h-2v-2ZM19 15h2v2h-2v-2ZM15 19h2v2h-2v-2ZM19 19h2v2h-2v-2ZM17 17h2v2h-2v-2Z',
  eye: 'M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7ZM12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6Z',
  external: 'M15 3h6v6M10 14 21 3M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6',
  download: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M7 10l5 5 5-5M12 15V3',
  arrowRight: 'M5 12h14M13 5l7 7-7 7',
  clock: 'M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20ZM12 6v6l4 2',
  checkCircle: 'M22 11.08V12a10 10 0 1 1-5.93-9.14M22 4 12 14.01l-3-3',
  alertCircle: 'M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20ZM12 8v4M12 16h.01',
  gauge: 'm12 14 4-4M3.34 19a10 10 0 1 1 17.32 0',
  server: 'M2 5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v4a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5ZM2 15a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v4a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2v-4ZM6 7h.01M6 17h.01',
  activity: 'M22 12h-4l-3 9L9 3l-3 9H2',
  waypoints: 'M12 4.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5ZM6.5 14.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5ZM17.5 14.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5ZM10.2 9.1l-2.4 5.8M13.8 9.1l2.4 5.8M9 17h6',
  sparkles: 'M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9L12 3ZM19 3v4M21 5h-4M5 17v4M7 19H3',
  folder: 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z',
  code: 'm16 18 6-6-6-6M8 6l-6 6 6 6',
  arrowUp: 'm18 15-6-6-6 6',
  arrowDown: 'm6 9 6 6 6-6',
} as const
