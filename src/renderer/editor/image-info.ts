// ColaMD CT：图片信息卡与右键菜单。
//
// 点一下渲染出来的图片，不再直接退源码，而是浮出一张信息卡：名称、Alt、地址
// （绝对路径 + 文件里写的原始相对路径）、像素尺寸、宽度设置、本地文件大小。「编辑地址」
// 才把光标放进源码那一行（旧点击行为）。卡是单例，点外面 / Esc / 滚动即收。
//
// 右键菜单（2026-11-24 用户报「图片无右键菜单，不能进行大小缩放等功能」）：原生菜单，
// Typora 的那一套——放大 / 缩小 / 恢复原始大小、复制图片、复制图片地址、打开图片、
// 在文件夹中显示、另存为、编辑地址、图片信息。
//
//   - 缩放写回源码：`![图](a.png)` → `<img src="a.png" alt="图" width="300">`（见
//     shared/image-syntax），是一次可撤销的文本改动，重开文件还在；表格格子里的图片同理。
//   - 复制 / 打开 / 定位 / 另存不碰文档，由主进程直接做（菜单在主进程搭）。
//   - 改文档的那几个动作经 image-menu-action 发回渲染端，这里执行。

import type { EditorView } from '@codemirror/view'
import { isChinese } from '../ui-language'
import {
  IMAGE_OPACITY_MAX,
  IMAGE_OPACITY_MIN,
  IMAGE_PERCENT_MAX,
  IMAGE_PERCENT_MIN,
  imageSource,
  writeImageAttrs,
  writeImageWidth,
  type ImageAlign,
  type ImageAttrsPatch,
  type ImageMenuRequest,
} from '../../shared/image-syntax'

let card: HTMLElement | null = null
let dismissOnDocMouseDown: ((e: MouseEvent) => void) | null = null
let dismissOnKey: ((e: KeyboardEvent) => void) | null = null
let dismissOnScroll: (() => void) | null = null
let suppressDismissScrollUntil = 0

function closeCard(): void {
  if (dismissOnDocMouseDown) document.removeEventListener('mousedown', dismissOnDocMouseDown, true)
  if (dismissOnKey) document.removeEventListener('keydown', dismissOnKey, true)
  if (dismissOnScroll) document.removeEventListener('scroll', dismissOnScroll, true)
  dismissOnDocMouseDown = null
  dismissOnKey = null
  dismissOnScroll = null
  card?.remove()
  card = null
}

function humanSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`
}

/** 某个图片 widget 在文档里的源码区间与解析结果；不是图片（或区间已失效）返回 null。 */
function sourceAt(view: EditorView, from: number, to: number) {
  if (!Number.isFinite(from) || !Number.isFinite(to) || from < 0 || to > view.state.doc.length || from >= to) return null
  return imageSource(view.state.doc.sliceString(from, to))
}

function rawName(src: string): string {
  return src.replace(/^.*[/\\]/, '') || 'unknown'
}

function rowOf(label: string, value: string): HTMLElement {
  const row = document.createElement('div')
  row.className = 'colamd-image-info-row'
  const name = document.createElement('span')
  name.className = 'colamd-image-info-name'
  name.textContent = label
  const valueEl = document.createElement('span')
  valueEl.className = 'colamd-image-info-value'
  valueEl.textContent = value
  valueEl.title = value
  row.append(name, valueEl)
  return row
}

function clampPercent(raw: string | number): number {
  const n = typeof raw === 'number' ? raw : Number.parseFloat(raw)
  if (!Number.isFinite(n)) return 100
  return Math.min(IMAGE_PERCENT_MAX, Math.max(IMAGE_PERCENT_MIN, Math.round(n)))
}

function clampOpacity(raw: string | number): number {
  const n = typeof raw === 'number' ? raw : Number.parseFloat(raw)
  if (!Number.isFinite(n)) return 100
  return Math.min(IMAGE_OPACITY_MAX, Math.max(IMAGE_OPACITY_MIN, Math.round(n)))
}

function alignIconSvg(kind: ImageAlign): SVGSVGElement {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('viewBox', '0 0 16 16')
  svg.setAttribute('width', '14')
  svg.setAttribute('height', '14')
  svg.setAttribute('fill', 'none')
  svg.setAttribute('stroke', 'currentColor')
  svg.setAttribute('stroke-width', '1.3')
  svg.setAttribute('stroke-linecap', 'round')
  svg.setAttribute('stroke-linejoin', 'round')
  const lines: Array<[number, number, number, number]> = kind === 'left'
    ? [[2, 3.5, 14, 3.5], [2, 8, 9.5, 8], [2, 12.5, 12, 12.5]]
    : kind === 'center'
      ? [[2, 3.5, 14, 3.5], [4.25, 8, 11.75, 8], [3, 12.5, 13, 12.5]]
      : [[2, 3.5, 14, 3.5], [6.5, 8, 14, 8], [4, 12.5, 14, 12.5]]
  for (const [x1, y1, x2, y2] of lines) {
    const line = document.createElementNS('http://www.w3.org/2000/svg', 'line')
    line.setAttribute('x1', String(x1))
    line.setAttribute('y1', String(y1))
    line.setAttribute('x2', String(x2))
    line.setAttribute('y2', String(y2))
    svg.appendChild(line)
  }
  return svg
}

/** editor.ts 的图片点击处理器调用。wrap 是带 data-source-from 的 .cm-md-image。 */
export function showImageInfoCard(view: EditorView, wrap: HTMLElement): void {
  closeCard()
  const img = wrap.querySelector('img')
  if (!img) return
  let currentFrom = Number(wrap.dataset.sourceFrom)
  let currentTo = Number(wrap.dataset.sourceTo)
  let currentWrap = wrap
  let currentImg = img
  const info = sourceAt(view, currentFrom, currentTo)
  const zh = isChinese()
  const t = {
    title: zh ? '图片信息' : 'Image',
    name: zh ? '名称' : 'Name',
    alt: 'Alt',
    path: zh ? '地址' : 'Path',
    size: zh ? '尺寸' : 'Dimensions',
    width: zh ? '显示宽度' : 'Width',
    auto: zh ? '自动（按图片自身大小）' : 'Auto (natural size)',
    fileSize: zh ? '大小' : 'File size',
    align: zh ? '位置对齐' : 'Alignment',
    alignLeft: zh ? '左对齐' : 'Align Left',
    alignCenter: zh ? '居中' : 'Align Center',
    alignRight: zh ? '右对齐' : 'Align Right',
    alignInlineTip: zh ? '仅独占一行的图片可对齐' : 'Only standalone images can align',
    scale: zh ? '显示大小' : 'Scale',
    opacity: zh ? '透明度' : 'Opacity',
    blend: zh ? '浅色/羊皮纸主题白底融合' : 'Blend white bg on light themes',
    reset: zh ? '还原默认' : 'Reset',
    edit: zh ? '编辑地址' : 'Edit source',
    close: zh ? '关闭' : 'Close',
    unknown: zh ? '未知' : 'unknown',
  }

  const formatWidthText = (srcInfo: ReturnType<typeof sourceAt>): string => {
    if (srcInfo?.widthPercent !== undefined) return `${srcInfo.widthPercent}%`
    if (srcInfo?.width !== undefined) return `${srcInfo.width} px`
    return t.auto
  }

  const absolute = currentImg.dataset.originalSrc || currentImg.src
  let name = t.unknown
  try {
    const rawSrc = info?.src ?? absolute
    name = decodeURIComponent(rawName(rawSrc.replace(/^<|>$/g, ''))) || t.unknown
  } catch { name = rawName(info?.src ?? absolute) }
  const displaySize = currentImg.naturalWidth > 0 ? `${currentImg.naturalWidth} × ${currentImg.naturalHeight} px` : t.unknown

  card = document.createElement('div')
  card.className = 'colamd-image-info'
  const header = document.createElement('div')
  header.className = 'colamd-image-info-header'
  const title = document.createElement('span')
  title.textContent = t.title
  const close = document.createElement('button')
  close.className = 'colamd-image-info-close'
  close.setAttribute('aria-label', t.close)
  close.textContent = '×'
  close.addEventListener('click', closeCard)
  header.append(title, close)

  const columnWidthPx = (): number => {
    const content = view.contentDOM
    const cs = getComputedStyle(content)
    const pad = (Number.parseFloat(cs.paddingLeft) || 0) + (Number.parseFloat(cs.paddingRight) || 0)
    const inner = content.clientWidth - pad
    return inner > 80 ? inner : 640
  }

  const estimatePercent = (srcInfo: ReturnType<typeof sourceAt>): number => {
    if (srcInfo?.widthPercent !== undefined) return clampPercent(srcInfo.widthPercent)
    const colW = columnWidthPx()
    const w = currentImg.getBoundingClientRect().width
    if (w > 0) return clampPercent((w / colW) * 100)
    return 100
  }

  const isStandalone = (): boolean => {
    if (!Number.isFinite(currentFrom) || !Number.isFinite(currentTo)) return false
    if (currentFrom < 0 || currentTo > view.state.doc.length || currentFrom >= currentTo) return false
    const line = view.state.doc.lineAt(currentFrom)
    return line.text.trim() === view.state.doc.sliceString(currentFrom, currentTo).trim()
  }

  // ── 交互调节区：对齐 / 大小（10%-1000%）/ 透明度 / 浅底融合 ───────────────────
  const controls = document.createElement('div')
  controls.className = 'colamd-image-controls'

  const alignRow = document.createElement('div')
  alignRow.className = 'colamd-image-control-row'
  const alignLabel = document.createElement('span')
  alignLabel.className = 'colamd-image-control-label'
  alignLabel.textContent = t.align
  const alignGroup = document.createElement('div')
  alignGroup.className = 'colamd-image-align-group'
  const alignButtons = new Map<ImageAlign, HTMLButtonElement>()
  for (const [kind, label] of [['left', t.alignLeft], ['center', t.alignCenter], ['right', t.alignRight]] as const) {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'colamd-image-align-btn'
    btn.dataset.align = kind
    btn.title = label
    btn.setAttribute('aria-label', label)
    btn.appendChild(alignIconSvg(kind))
    btn.addEventListener('click', () => commitPatch({ align: kind }))
    alignButtons.set(kind, btn)
    alignGroup.appendChild(btn)
  }
  alignRow.append(alignLabel, alignGroup)

  const scaleRow = document.createElement('div')
  scaleRow.className = 'colamd-slider-row'
  const scaleHead = document.createElement('div')
  scaleHead.className = 'colamd-slider-head'
  const scaleLabel = document.createElement('label')
  scaleLabel.textContent = t.scale
  const scaleValueWrap = document.createElement('span')
  scaleValueWrap.className = 'colamd-image-slider-value'
  const scaleNum = document.createElement('input')
  scaleNum.type = 'number'
  scaleNum.className = 'colamd-image-num-input'
  scaleNum.min = String(IMAGE_PERCENT_MIN)
  scaleNum.max = String(IMAGE_PERCENT_MAX)
  scaleNum.step = '1'
  scaleNum.setAttribute('aria-label', t.scale)
  const scalePctUnit = document.createElement('span')
  scalePctUnit.textContent = '%'
  scaleValueWrap.append(scaleNum, scalePctUnit)
  scaleHead.append(scaleLabel, scaleValueWrap)
  const scaleSlider = document.createElement('input')
  scaleSlider.type = 'range'
  scaleSlider.className = 'colamd-slider'
  scaleSlider.min = String(IMAGE_PERCENT_MIN)
  scaleSlider.max = String(IMAGE_PERCENT_MAX)
  scaleSlider.step = '1'
  scaleSlider.setAttribute('aria-label', t.scale)
  scaleRow.append(scaleHead, scaleSlider)

  const opacityRow = document.createElement('div')
  opacityRow.className = 'colamd-slider-row'
  const opacityHead = document.createElement('div')
  opacityHead.className = 'colamd-slider-head'
  const opacityLabel = document.createElement('label')
  opacityLabel.textContent = t.opacity
  const opacityValue = document.createElement('span')
  opacityValue.className = 'colamd-slider-value'
  opacityHead.append(opacityLabel, opacityValue)
  const opacitySlider = document.createElement('input')
  opacitySlider.type = 'range'
  opacitySlider.className = 'colamd-slider'
  opacitySlider.min = String(IMAGE_OPACITY_MIN)
  opacitySlider.max = String(IMAGE_OPACITY_MAX)
  opacitySlider.step = '1'
  opacitySlider.setAttribute('aria-label', t.opacity)
  opacityRow.append(opacityHead, opacitySlider)

  const blendLabel = document.createElement('label')
  blendLabel.className = 'font-modal-checkbox colamd-image-blend-toggle'
  const blendCheckbox = document.createElement('input')
  blendCheckbox.type = 'checkbox'
  const blendText = document.createElement('span')
  blendText.textContent = t.blend
  blendLabel.append(blendCheckbox, blendText)

  controls.append(alignRow, scaleRow, opacityRow, blendLabel)

  const body = document.createElement('div')
  body.className = 'colamd-image-info-body'
  const widthRow = rowOf(t.width, formatWidthText(info))
  const widthValueEl = widthRow.querySelector('.colamd-image-info-value')!
  body.append(
    rowOf(t.name, name),
    rowOf(t.alt, info?.alt || (currentImg.alt || '—')),
    rowOf(t.path, absolute),
    rowOf(t.size, displaySize),
    widthRow,
  )
  if (info && info.src !== absolute) {
    // 文件里写的是相对路径：两条都给，看得出「写的是什么、实际读的是哪个文件」
    body.append(rowOf(zh ? '源码路径' : 'Markdown src', info.src))
  }
  const sizeRow = rowOf(t.fileSize, '…')
  body.append(sizeRow)
  if (absolute.startsWith('file://')) {
    void window.electronAPI?.statImage(absolute).then((stat) => {
      if (!card || !stat) { sizeRow.querySelector('.colamd-image-info-value')!.textContent = '—'; return }
      sizeRow.querySelector('.colamd-image-info-value')!.textContent = humanSize(stat.size)
    })
  } else {
    sizeRow.querySelector('.colamd-image-info-value')!.textContent = '—'
  }

  const syncControls = (): void => {
    const latest = sourceAt(view, currentFrom, currentTo)
    const standalone = isStandalone()
    const globalAlign = (document.documentElement.style.getPropertyValue('--colamd-img-default-align').trim() || 'left') as ImageAlign
    const effectiveAlign = latest?.align ?? (standalone ? globalAlign : undefined)
    for (const [kind, btn] of alignButtons) {
      btn.disabled = !standalone
      btn.classList.toggle('active', standalone && effectiveAlign === kind)
      if (!standalone) btn.title = t.alignInlineTip
      else btn.title = kind === 'left' ? t.alignLeft : kind === 'center' ? t.alignCenter : t.alignRight
    }
    const pct = estimatePercent(latest)
    scaleSlider.value = String(pct)
    scaleNum.value = String(pct)
    const opPct = latest?.opacity !== undefined
      ? clampOpacity(latest.opacity * 100)
      : clampOpacity((Number.parseFloat(document.documentElement.style.getPropertyValue('--colamd-img-default-opacity') || '1') || 1) * 100)
    opacitySlider.value = String(opPct)
    opacityValue.textContent = `${opPct}%`
    const globalBlend = document.body.classList.contains('colamd-img-blend-light')
    blendCheckbox.checked = latest?.blend === 'multiply' || (latest?.blend !== 'normal' && globalBlend)
    widthValueEl.textContent = formatWidthText(latest)
  }

  const rebindLiveWrap = (): void => {
    const selector = `#editor .cm-md-image[data-source-from="${currentFrom}"][data-source-to="${currentTo}"]`
    const nextWrap = document.querySelector<HTMLElement>(selector)
    if (nextWrap) {
      currentWrap = nextWrap
      currentImg = nextWrap.querySelector('img') ?? currentImg
    }
  }

  const commitPatch = (patch: ImageAttrsPatch): void => {
    if (!Number.isFinite(currentFrom) || !Number.isFinite(currentTo)) return
    if (currentFrom < 0 || currentTo > view.state.doc.length || currentFrom >= currentTo) return
    const source = view.state.doc.sliceString(currentFrom, currentTo)
    const next = writeImageAttrs(source, patch)
    if (next !== source) {
      suppressDismissScrollUntil = Date.now() + 250
      view.dispatch({ changes: { from: currentFrom, to: currentTo, insert: next }, userEvent: 'input' })
      currentTo = currentFrom + next.length
      requestAnimationFrame(() => {
        rebindLiveWrap()
        syncControls()
      })
    } else {
      syncControls()
    }
  }

  const previewScale = (pct: number): void => {
    if (!currentWrap.isConnected) rebindLiveWrap()
    delete currentWrap.dataset.autoSvgWidth
    delete currentImg.dataset.autoSvgWidth
    currentWrap.style.width = `${pct}%`
    currentWrap.classList.toggle('cm-md-image-oversize', pct > 100)
    currentWrap.style.maxWidth = pct > 100 ? 'none' : ''
    currentImg.removeAttribute('width')
    currentImg.style.width = '100%'
    currentImg.style.maxWidth = pct > 100 ? 'none' : ''
    currentWrap.closest('.cm-line')?.classList.toggle('cm-md-image-line-overflow', pct > 100)
    scaleNum.value = String(pct)
  }

  scaleSlider.addEventListener('input', () => previewScale(clampPercent(scaleSlider.value)))
  scaleSlider.addEventListener('change', () => commitPatch({ widthPercent: clampPercent(scaleSlider.value), width: null }))
  scaleNum.addEventListener('change', () => {
    const val = clampPercent(scaleNum.value)
    scaleSlider.value = String(val)
    scaleNum.value = String(val)
    commitPatch({ widthPercent: val, width: null })
  })
  scaleNum.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault()
      const val = clampPercent(scaleNum.value)
      scaleSlider.value = String(val)
      scaleNum.value = String(val)
      commitPatch({ widthPercent: val, width: null })
    }
  })

  opacitySlider.addEventListener('input', () => {
    const val = clampOpacity(opacitySlider.value)
    if (!currentImg.isConnected) rebindLiveWrap()
    currentImg.style.opacity = val >= 100 ? '' : String(Number((val / 100).toFixed(2)))
    opacityValue.textContent = `${val}%`
  })
  opacitySlider.addEventListener('change', () => {
    const val = clampOpacity(opacitySlider.value)
    commitPatch({ opacity: val >= 100 ? null : Number((val / 100).toFixed(2)) })
  })

  blendCheckbox.addEventListener('change', () => {
    const globalBlend = document.body.classList.contains('colamd-img-blend-light')
    if (blendCheckbox.checked) commitPatch({ blend: 'multiply' })
    else commitPatch({ blend: globalBlend ? 'normal' : null })
  })

  const footer = document.createElement('div')
  footer.className = 'colamd-image-info-footer'
  const hint = document.createElement('span')
  hint.className = 'colamd-image-info-hint'
  hint.textContent = zh ? '右键图片可缩放' : 'Right-click to resize'
  const actions = document.createElement('div')
  actions.className = 'colamd-image-info-actions'
  const reset = document.createElement('button')
  reset.type = 'button'
  reset.className = 'math-modal-btn cancel'
  reset.textContent = t.reset
  reset.addEventListener('click', () => commitPatch({ width: null, widthPercent: null, align: null, opacity: null, blend: null }))
  const edit = document.createElement('button')
  edit.type = 'button'
  edit.className = 'math-modal-btn cancel'
  edit.textContent = t.edit
  edit.addEventListener('click', () => {
    closeCard()
    if (!Number.isFinite(currentFrom)) return
    view.dispatch({ selection: { anchor: currentFrom }, scrollIntoView: true })
    view.focus()
  })
  actions.append(reset, edit)
  footer.append(hint, actions)

  card.append(header, controls, body, footer)
  document.body.appendChild(card)
  syncControls()

  // 落位：图片可见区域右上角，视口内夹住
  const rect = currentWrap.getBoundingClientRect()
  card.style.visibility = 'hidden'
  card.hidden = false
  requestAnimationFrame(() => {
    if (!card) return
    const cardRect = card.getBoundingClientRect()
    let left = Math.min(rect.right - cardRect.width, window.innerWidth - cardRect.width - 12)
    left = Math.max(12, left)
    let top = rect.top + 8
    if (top + cardRect.height > window.innerHeight - 12) top = Math.max(12, rect.bottom - cardRect.height - 8)
    card.style.left = `${left}px`
    card.style.top = `${top}px`
    card.style.visibility = ''
  })

  dismissOnDocMouseDown = (event: MouseEvent): void => {
    if (card && !card.contains(event.target as Node)) closeCard()
  }
  dismissOnKey = (event: KeyboardEvent): void => {
    if (event.key === 'Escape') closeCard()
  }
  dismissOnScroll = (): void => {
    if (Date.now() < suppressDismissScrollUntil) return
    closeCard()
  }
  document.addEventListener('mousedown', dismissOnDocMouseDown, true)
  document.addEventListener('keydown', dismissOnKey, true)
  document.addEventListener('scroll', dismissOnScroll, true)
}

// ─── 右键菜单 ─────────────────────────────────────────────────────────────────

/** 最近一次右键的图片：放大 / 缩小要按它此刻显示的宽度算。 */
interface Target {
  from: number
  to: number
  displayed: number
  natural: number
  wrap: HTMLElement | null
}

let lastTarget: Target | null = null
/** 每一步缩放的比例（像素模式）。 */
const ZOOM_STEP = 1.25
/** 缩到的下限（像素）。 */
const MIN_WIDTH = 40
/** 百分比模式步长。 */
const PERCENT_STEP = 10

/** 验收脚本用它把菜单请求接走：真实应用里右键照常走到这里，只是不弹原生菜单。 */
let menuSink: ((request: ImageMenuRequest) => void) | null = null

export function setImageMenuSink(sink: ((request: ImageMenuRequest) => void) | null): void {
  menuSink = sink
}

/** editor.ts 的 contextmenu 处理器调用。wrap 是正文里带 data-source-from 的 .cm-md-image；表格格子里的图片没有。 */
export function showImageContextMenu(
  view: EditorView,
  target: { from: number; to: number; img: HTMLImageElement; wrap?: HTMLElement | null },
): void {
  const { from, to, img } = target
  const info = sourceAt(view, from, to)
  if (!info) return
  closeCard()
  const displayed = Math.round(img.getBoundingClientRect().width)
  const natural = img.naturalWidth || displayed
  const current = info.width ?? displayed
  const line = view.state.doc.lineAt(from)
  const standalone = !!target.wrap && line.text.trim() === view.state.doc.sliceString(from, to).trim()
  lastTarget = { from, to, displayed, natural, wrap: target.wrap ?? null }
  const effectiveSrc = img.dataset.originalSrc || img.src
  const request: ImageMenuRequest = {
    from,
    to,
    src: effectiveSrc,
    rawSrc: info.src,
    local: effectiveSrc.startsWith('file:'),
    canZoomIn: info.widthPercent !== undefined
      ? info.widthPercent < IMAGE_PERCENT_MAX
      : (current > 0 && current < natural),
    canZoomOut: info.widthPercent !== undefined
      ? info.widthPercent > IMAGE_PERCENT_MIN
      : current > MIN_WIDTH,
    canActualSize: info.width !== undefined || info.widthPercent !== undefined,
    standalone,
    ...(info.align ? { align: info.align } : {}),
    canResetDisplay: info.width !== undefined || info.widthPercent !== undefined || info.align !== undefined || info.opacity !== undefined || info.blend !== undefined,
    hasInfoCard: !!target.wrap,
  }
  if (menuSink) menuSink(request)
  else void window.electronAPI?.showImageContextMenu(request)
}

/**
 * 主进程菜单动作回发后的执行入口（外壳 main.ts 接线）。
 * 菜单是模态的，但文档在这期间理论上可能变过：重新按区间读源码，不是图片就不动。
 */
export function applyImageMenuAction(view: EditorView, from: number, to: number, action: string): boolean {
  const info = sourceAt(view, from, to)
  if (!info) return false
  if (action === 'editSource') {
    view.dispatch({ selection: { anchor: from }, scrollIntoView: true })
    view.focus()
    return true
  }
  if (action === 'imageInfo') {
    if (lastTarget && lastTarget.from === from && lastTarget.to === to && lastTarget.wrap?.isConnected) {
      showImageInfoCard(view, lastTarget.wrap)
      return true
    }
    return false
  }
  const source = view.state.doc.sliceString(from, to)
  let next = source
  if (action === 'alignLeft' || action === 'alignCenter' || action === 'alignRight') {
    const align: ImageAlign = action === 'alignLeft' ? 'left' : action === 'alignCenter' ? 'center' : 'right'
    next = writeImageAttrs(source, { align })
  } else if (action === 'resetDisplay') {
    next = writeImageAttrs(source, { width: null, widthPercent: null, align: null, opacity: null, blend: null })
  } else if (action === 'actualSize') {
    next = writeImageWidth(source, null)
  } else if (action === 'zoomIn' || action === 'zoomOut') {
    if (info.widthPercent !== undefined) {
      const nextPct = action === 'zoomIn'
        ? Math.min(IMAGE_PERCENT_MAX, info.widthPercent + PERCENT_STEP)
        : Math.max(IMAGE_PERCENT_MIN, info.widthPercent - PERCENT_STEP)
      if (nextPct === info.widthPercent) return false
      next = writeImageAttrs(source, { widthPercent: nextPct, width: null })
    } else {
      const measured = lastTarget && lastTarget.from === from && lastTarget.to === to ? lastTarget : null
      const current = info.width ?? measured?.displayed ?? 0
      let width: number
      if (action === 'zoomIn') {
        if (!current || !measured?.natural) return false
        width = Math.min(Math.round(current * ZOOM_STEP), measured.natural)
        if (width <= current) return false
      } else {
        if (!current) return false
        width = Math.max(MIN_WIDTH, Math.round(current / ZOOM_STEP))
        if (width >= current) return false
      }
      next = writeImageWidth(source, width)
    }
  } else {
    return false
  }
  if (next === source) return false
  view.dispatch({ changes: { from, to, insert: next }, userEvent: 'input' })
  return true
}
