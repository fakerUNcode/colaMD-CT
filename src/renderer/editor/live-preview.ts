// Live preview 装饰层：把 markdown 源码画成所见即所得的样子。
//
// 硬规矩（见 docs/editor-architecture.md）：**装饰不许修改文档。**
// 这里只做两件事：
//   1. 给语法加样式（Decoration.mark / Decoration.line）——标记字符照旧在，只是被画得轻一些。
//   2. 把光标不在其内的标记字符藏起来（Decoration.replace）——只是「看不见」，
//      文本还在，保存时一个字节都不变。
//
// 性能优化架构：
//   - 单遍融合遍历：将原本 13 遍树遍历融合为单遍 syntaxTree().iterate() + 预分配常量 Decoration。
//   - O(log N) 索引：zones / extras / tables / searchTargets 均存入 RangeSet，随 tr.changes 增量映射。
//   - 增量局部修补：日常打字、光标跨构造披露、搜索上/下一个、滚动惰性解析推进均只重算受影响的顶层块区间。
//   - Widget DOM 复用：eq() 仅对比内容字段，mounted DOM 的 data-source-from/to 由 ViewPlugin 就地同步。
//   - 按需分页类：cm-md-page-* 仅在幻灯片放映或导出幻灯片 PDF 时启用，日常编辑零逐行遍历。

import { Decoration, EditorView, ViewPlugin, WidgetType, type DecorationSet, type ViewUpdate } from '@codemirror/view'
import { EditorState, RangeSet, RangeSetBuilder, RangeValue, StateEffect, StateField, type Extension, type Range as CmRange, type Transaction } from '@codemirror/state'
import { forceParsing, syntaxTree } from '@codemirror/language'
import type { SyntaxNode, SyntaxNodeRef, Tree } from '@lezer/common'
import { scanMath, excludedRanges, frontmatterRange, type Excluded, type MathRange } from './math-scan'
import { renderMermaid, getCachedMermaid, attachDiagramZoom, detachDiagramZoom, isDiagramZoomed } from './mermaid-bridge'
import { searchStateField, type SearchState } from './search-highlight'
import { sanitizeHTML, cleanStyle } from './html-sanitize'
import { attachImageLoading } from './image-render'
import {
  renderCell, mathElement, decodeEntity, resolveImageSrc, parseHtmlTag, HTML_SEMANTIC, HTML_VOID, noteCellMap,
  type CellSearchSpan,
} from './cell-inline'
import { IMG_TAG_RE, imageSource, parseMarkdownImage, type ImageAlign, type ImageBlend } from '../../shared/image-syntax'
import { footnoteDefinitions, footnoteNumbers, FOOTNOTE_REF_RE } from './footnotes'
import { isChinese } from '../ui-language'
import { attachColumnResize, applyPendingCellFocus } from './table-ops'

// ─── 预分配常量装饰（零重复分配）────────────────────────────────────────────

const MARK = Decoration.mark.bind(Decoration)
const HIDE_DECO = Decoration.replace({})
const MARKER_DECO = Decoration.mark({ class: 'cm-md-marker' })
const STRONG_DECO = Decoration.mark({ class: 'cm-md-strong' })
const EM_DECO = Decoration.mark({ class: 'cm-md-em' })
const STRIKE_DECO = Decoration.mark({ class: 'cm-md-strike' })
const SUP_DECO = Decoration.mark({ class: 'cm-md-html-sup' })
const SUB_DECO = Decoration.mark({ class: 'cm-md-html-sub' })
const INLINECODE_DECO = Decoration.mark({ class: 'cm-md-inlinecode' })
const HIGHLIGHT_DECO = Decoration.mark({ class: 'cm-md-highlight' })
const CODEINFO_DECO = Decoration.mark({ class: 'cm-md-codeinfo' })
const URL_DECO = Decoration.mark({ class: 'cm-md-url' })
const LISTMARK_DECO = Decoration.mark({ class: 'cm-md-listmark' })
const QUOTEMARK_DECO = Decoration.mark({ class: 'cm-md-quotemark' })
const JUMP_FLASH_DECO = Decoration.mark({ class: 'cm-md-jump-flash' })

const lineDecoCache = new Map<string, Decoration>()
const BLOCK = (className: string): Decoration => {
  let deco = lineDecoCache.get(className)
  if (!deco) {
    deco = Decoration.line({ class: className })
    if (lineDecoCache.size < 256) lineDecoCache.set(className, deco)
  }
  return deco
}

const HEADING_CLASSES = [
  '',
  'cm-md-atxheading1',
  'cm-md-atxheading2',
  'cm-md-atxheading3',
  'cm-md-atxheading4',
  'cm-md-atxheading5',
  'cm-md-atxheading6',
] as const

/** 把一个跳行区间展开成逐行的行装饰。 */
function pushBlockLines(
  state: EditorState,
  from: number,
  to: number,
  className: string,
  ranges: DecorationRange[],
): void {
  const deco = BLOCK(className)
  const first = state.doc.lineAt(from).number
  const last = state.doc.lineAt(to).number
  for (let n = first; n <= last; n++) {
    const lineFrom = state.doc.line(n).from
    ranges.push({ from: lineFrom, to: lineFrom, deco })
  }
}

const QUOTE_PREFIX_RE = /^(?:[ \t]*> ?)+/

function hasListSpace(state: EditorState, markTo: number): boolean {
  const ch = markTo < state.doc.length ? state.doc.sliceString(markTo, markTo + 1) : ''
  return ch === ' ' || ch === '\t'
}

function pushListItemLines(state: EditorState, node: SyntaxNode, ranges: DecorationRange[]): void {
  const selfMark = node.getChild('ListMark')
  if (!selfMark || !hasListSpace(state, selfMark.to)) return
  const className = `cm-md-li cm-md-li-${Math.min(listDepth(node), 6)}`
  const tree = syntaxTree(state)
  const path: { list: number; item: number; start?: number }[] = []
  let quoted = false
  for (let ancestor: SyntaxNode | null = node; ancestor; ancestor = ancestor.parent) {
    if (ancestor.name === 'Blockquote') quoted = true
    if (ancestor.name !== 'ListItem') continue
    const list = ancestor.parent!
    const mark = ancestor.getChild('ListMark')
    const start = list.name === 'OrderedList' && mark ? Number.parseInt(state.sliceDoc(mark.from, mark.to), 10) : undefined
    path.unshift({ list: list.from, item: ancestor.from, ...(start === undefined ? {} : { start }) })
  }
  const pathJson = JSON.stringify(path)
  const quotedStr = String(quoted)
  const baseAttributes = { 'data-list-path': pathJson, 'data-list-quoted': quotedStr }
  const baseLineDeco = Decoration.line({ class: className, attributes: baseAttributes })
  const paragraphs = node.getChildren('Paragraph')

  let ownEnd = node.to
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (child.name === 'BulletList' || child.name === 'OrderedList') {
      ownEnd = child.from
      break
    }
  }

  const first = state.doc.lineAt(node.from).number
  const ownLast = state.doc.lineAt(node.to).number
  const last = node.nextSibling?.name === 'ListItem' ? state.doc.lineAt(node.nextSibling.from).number - 1 : ownLast
  for (let n = first; n <= last; n++) {
    const line = state.doc.line(n)
    if (n > first && n <= ownLast && line.to <= ownEnd) {
      const body = line.text.replace(QUOTE_PREFIX_RE, '')
      if (body.trim() !== '' && !/^[ \t]/.test(body)) break
    }
    if (n <= ownLast && line.to > ownEnd) {
      const quoteLen = QUOTE_PREFIX_RE.exec(line.text)?.[0].length ?? 0
      const indent = /^[ \t]*/.exec(line.text.slice(quoteLen))?.[0].length ?? 0
      const at = Math.min(line.from + quoteLen + indent, line.to)
      let owner: SyntaxNode | null = tree.resolveInner(at, 1)
      while (owner && owner.name !== 'ListItem') owner = owner.parent
      if (!owner || owner.from !== node.from) continue
      const body = line.text.slice(quoteLen)
      if (body.trim() !== '' && !/^[ \t]/.test(body)) break
    }
    const paragraph = paragraphs.find(block => block.from <= line.to && block.to > line.from)
    const deco = paragraph
      ? Decoration.line({
        class: className,
        attributes: {
          'data-list-path': pathJson,
          'data-list-quoted': quotedStr,
          'data-list-paragraph': String(paragraph.from),
        },
      })
      : baseLineDeco
    ranges.push({ from: line.from, to: line.from, deco })
  }
}

/** 画一段与源码不同的文字（HTML 实体解码后的字符）。 */
class TextWidget extends WidgetType {
  constructor(readonly text: string) {
    super()
  }

  eq(other: TextWidget): boolean {
    return other.text === this.text
  }

  toDOM(): HTMLElement {
    const span = document.createElement('span')
    span.textContent = this.text
    return span
  }
}

function hideMarker(state: EditorState, from: number, to: number, ranges: DecorationRange[], visible = false): void {
  const next = to < state.doc.length ? state.doc.sliceString(to, to + 1) : ''
  const end = next === ' ' || next === '\t' ? to + 1 : to
  ranges.push({ from, to: end, deco: visible ? MARKER_DECO : HIDE_DECO })
}

interface DecorationRange {
  from: number
  to: number
  deco: Decoration
}

interface Range {
  from: number
  to: number
}

function inRange(range: Range | null, pos: number): boolean {
  return !!range && pos >= range.from && pos < range.to
}

// ─── 编辑器状态字段 ──────────────────────────────────────────────────────────

export const setEditorFocus = StateEffect.define<boolean>()

export const editorFocusField = StateField.define<boolean>({
  create: () => false,
  update(value, tr) {
    for (const effect of tr.effects) {
      if (effect.is(setEditorFocus)) return effect.value
    }
    return value
  },
})

function editorFocused(state: EditorState): boolean {
  return state.field(editorFocusField, false) ?? false
}

let documentFileUrl: string | null = null

export function primeDocumentFileUrl(url: string | null): void {
  documentFileUrl = url
}

let measureHost: EditorView | null = null
let remeasurePending = false

export function setMeasureHost(view: EditorView | null): void {
  measureHost = view
}

export function remeasureView(view: EditorView | null = measureHost): void {
  if (!view || !view.dom.isConnected) return
  try {
    const dom = view.contentDOM
    dom.style.minHeight = '0'
    view.requestMeasure({
      read: () => null,
      write: () => {
        if (view.dom.isConnected) dom.style.minHeight = ''
      },
    })
  } catch {
    // view 已销毁
  }
}

function remeasureAfterDraw(): void {
  if (!measureHost || remeasurePending) return
  remeasurePending = true
  requestAnimationFrame(() => {
    remeasurePending = false
    remeasureView(measureHost)
  })
}

export const setDocumentFileUrlEffect = StateEffect.define<string | null>()

export const documentFileUrlField = StateField.define<string | null>({
  create: () => documentFileUrl,
  update(value, tr) {
    for (const effect of tr.effects) {
      if (effect.is(setDocumentFileUrlEffect)) {
        documentFileUrl = effect.value
        return effect.value
      }
    }
    return value
  },
})

function withSourceRange<T extends HTMLElement>(el: T, from: number, to: number): T {
  el.dataset.sourceFrom = String(from)
  el.dataset.sourceTo = String(to)
  return el
}

class ImageWidget extends WidgetType {
  constructor(
    readonly src: string,
    readonly alt: string,
    readonly source: string,
    readonly from: number,
    readonly to: number,
    /** `<img width>` 里的显式宽度（像素）；0 = 未设。 */
    readonly width = 0,
    /** 源码是 `<img>` 标签，不是 `![]()`。 */
    readonly html = false,
    /** `<img width="XX%">` 里的显式百分比宽度；0 = 未设。 */
    readonly widthPercent = 0,
    readonly align: ImageAlign | null = null,
    readonly opacity: number | null = null,
    readonly blend: ImageBlend | null = null,
    readonly standalone = false,
  ) {
    super()
  }

  eq(other: ImageWidget): boolean {
    return other.src === this.src && other.alt === this.alt
      && other.width === this.width && other.html === this.html && other.widthPercent === this.widthPercent
      && other.align === this.align && other.opacity === this.opacity && other.blend === this.blend
      && other.standalone === this.standalone
  }

  toDOM(): HTMLElement {
    const wrap = document.createElement('span')
    const classes = ['cm-md-image']
    if (this.html) classes.push('cm-md-image-html')
    if (this.standalone) classes.push('cm-md-image-standalone')
    if (this.width > 0 || this.widthPercent > 0) classes.push('cm-md-image-sized')
    if (this.widthPercent > 100) classes.push('cm-md-image-oversize')
    if (this.blend === 'multiply') classes.push('cm-md-image-blend-multiply')
    else if (this.blend === 'normal') classes.push('cm-md-image-blend-normal')
    wrap.className = classes.join(' ')
    withSourceRange(wrap, this.from, this.to)
    if (this.src.startsWith('colamd-ct:uploading-')) {
      wrap.classList.add('cm-md-image-uploading')
      wrap.textContent = isChinese() ? '上传中…' : 'Uploading…'
      return wrap
    }
    const img = document.createElement('img')
    img.alt = this.alt
    if (this.widthPercent > 0) {
      wrap.style.width = `${this.widthPercent}%`
      img.style.width = '100%'
      if (this.widthPercent > 100) {
        wrap.style.maxWidth = 'none'
        img.style.maxWidth = 'none'
      }
    } else if (this.width > 0) {
      img.setAttribute('width', String(this.width))
    }
    if (this.opacity !== null && this.opacity < 1) {
      img.style.opacity = String(this.opacity)
    }
    wrap.appendChild(img)
    attachImageLoading(img, this.src, {
      onLoad: () => {
        remeasureAfterDraw()
      },
      onFinalError: () => {
        wrap.classList.add('cm-md-image-failed')
        wrap.style.width = ''
        wrap.style.maxWidth = ''
        delete wrap.dataset.autoSvgWidth
        wrap.textContent = this.source
        remeasureAfterDraw()
      },
    })
    return wrap
  }
}

export const setCleanExport = StateEffect.define<boolean>()

export const cleanExportField = StateField.define<boolean>({
  create: () => false,
  update(value, tr) {
    for (const effect of tr.effects) {
      if (effect.is(setCleanExport)) return effect.value
    }
    return value
  },
})

/** 按需开关分页类（`cm-md-page-N`）：仅放映与幻灯片导出启用。 */
export const setPageClassesEffect = StateEffect.define<boolean>()

export const pageClassesField = StateField.define<boolean>({
  create: () => false,
  update(value, tr) {
    for (const effect of tr.effects) {
      if (effect.is(setPageClassesEffect)) return effect.value
    }
    return value
  },
})

export interface DialectOptions {
  looseEmphasis: boolean
  inlineMath: boolean
  highlight: boolean
}

let documentDialect: DialectOptions = { looseEmphasis: true, inlineMath: true, highlight: true }

export function primeDialect(options: Partial<DialectOptions>): void {
  documentDialect = { ...documentDialect, ...options }
}

export const setDialectEffect = StateEffect.define<DialectOptions>()

export const dialectField = StateField.define<DialectOptions>({
  create: () => documentDialect,
  update(value, tr) {
    for (const effect of tr.effects) {
      if (effect.is(setDialectEffect)) {
        documentDialect = effect.value
        return effect.value
      }
    }
    return value
  },
})

function dialectOf(state: EditorState): DialectOptions {
  return state.field(dialectField, false) ?? documentDialect
}

function exportingCleanly(state: EditorState): boolean {
  return state.field(cleanExportField, false) ?? false
}

// ─── 光标处披露标记 & O(log N) 索引结构 ────────────────────────────────────────

const REVEAL_NODES = new Set([
  'Emphasis', 'StrongEmphasis', 'Strikethrough', 'InlineCode', 'Link', 'Image', 'Autolink', 'Escape',
  'HeaderMark', 'ListMark', 'QuoteMark',
])

function revealEnabled(state: EditorState): boolean {
  return editorFocused(state) && !exportingCleanly(state) && state.facet(EditorView.editable) !== false
}

function within(state: EditorState, from: number, to: number): boolean {
  if (!revealEnabled(state)) return false
  const sel = state.selection.main
  return sel.from >= from && sel.to <= to
}

function lineMarkEnd(state: EditorState, markTo: number): number {
  const next = markTo < state.doc.length ? state.doc.sliceString(markTo, markTo + 1) : ''
  return next === ' ' || next === '\t' ? markTo + 1 : markTo
}

function quotePrefixEnd(state: EditorState, pos: number): number {
  const line = state.doc.lineAt(pos)
  const len = QUOTE_PREFIX_RE.exec(line.text)?.[0].length ?? 0
  return line.from + len
}

function constructRevealed(state: EditorState, node: SyntaxNode): boolean {
  if (!REVEAL_NODES.has(node.name)) return false
  switch (node.name) {
    case 'Link':
      return within(state, node.from + 1, node.to - 1)
    case 'Image':
      return within(state, node.from, node.to - 1)
    case 'HeaderMark':
    case 'ListMark': {
      const lineFrom = state.doc.lineAt(node.from).from
      return within(state, lineFrom, lineMarkEnd(state, node.to))
    }
    case 'QuoteMark': {
      // 多级引用（`> > `、`> > > `）整段引用前缀同步显形/收起，避免光标停在正文首字前只露出最后一层 `>`
      const lineFrom = state.doc.lineAt(node.from).from
      return within(state, lineFrom, Math.max(lineMarkEnd(state, node.to), quotePrefixEnd(state, node.from)))
    }
    default:
      return within(state, node.from, node.to)
  }
}

class ZoneValue extends RangeValue {
  constructor(readonly kind: 'frontmatter' | 'block') {
    super()
  }
  eq(other: ZoneValue): boolean {
    return other.kind === this.kind
  }
}
const BLOCK_ZONE = new ZoneValue('block')
const FRONTMATTER_ZONE = new ZoneValue('frontmatter')

class MarkerValue extends RangeValue {
  constructor(readonly exclEnd = false) {
    super()
  }
  eq(other: MarkerValue): boolean {
    return other.exclEnd === this.exclEnd
  }
}
const EXTRA_VAL = new MarkerValue(false)
const EXTRA_EXCL_END_VAL = new MarkerValue(true)
const TABLE_VAL = new MarkerValue(false)
const SEARCH_TARGET_VAL = new MarkerValue(false)

const LOOSE_EMPHASIS_NODES = new Set(['Emphasis', 'StrongEmphasis', 'Strikethrough'])

/** 基于 RangeSet 的 O(log N) 选区披露指纹。 */
function revealKeyOf(state: EditorState, extras: RangeSet<MarkerValue>): string {
  if (!revealEnabled(state)) return ''
  const loose = dialectOf(state).looseEmphasis
  const parts: string[] = []
  const visit = (name: string, from: number, to: number, node: SyntaxNode): void => {
    if (loose && LOOSE_EMPHASIS_NODES.has(name)) return
    if (REVEAL_NODES.has(name) && constructRevealed(state, node)) parts.push(`${name}:${from}:${to}`)
  }
  const sel = state.selection.main
  const tree = syntaxTree(state)
  const firstLine = state.doc.lineAt(sel.from)
  const lastLine = state.doc.lineAt(sel.to)
  if (firstLine.number === lastLine.number) {
    tree.iterate({
      from: firstLine.from,
      to: firstLine.to,
      enter: (node) => {
        visit(node.name, node.from, node.to, node.node)
      },
    })
  } else {
    for (const pos of [sel.from, sel.to]) {
      for (const side of [1, -1] as const) {
        let node: SyntaxNode | null = tree.resolveInner(pos, side)
        while (node) {
          visit(node.name, node.from, node.to, node)
          node = node.parent
        }
      }
    }
  }
  if (extras.size > 0) {
    extras.between(sel.from, sel.to, (from, to, val) => {
      const upper = val.exclEnd ? to - 1 : to
      if (sel.from >= from && sel.to <= upper) parts.push(`x:${from}:${to}`)
    })
  }
  return parts.join('|')
}

function searchCurrentIn(state: EditorState, from: number, to: number): boolean {
  const search = state.field(searchStateField, false)
  if (!search) return false
  const current = search.matches[search.current]
  return current !== undefined && current.from < to && current.to > from
}

export interface SearchSpan {
  from: number
  to: number
  current: boolean
}

/** O(log M + K) 查找落在 [from, to) 内的匹配项。 */
function searchSpansIn(state: EditorState, from: number, to: number): SearchSpan[] {
  const search = state.field(searchStateField, false)
  if (!search || search.matches.length === 0) return []
  const matches = search.matches
  let lo = 0
  let hi = matches.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (matches[mid].to <= from) lo = mid + 1
    else hi = mid
  }
  const spans: SearchSpan[] = []
  for (let index = lo; index < matches.length; index++) {
    const match = matches[index]
    if (match.from >= to) break
    if (match.to > from) spans.push({ from: match.from, to: match.to, current: index === search.current })
  }
  return spans
}

function isBlockActive(state: EditorState, from: number, to: number): boolean {
  const sel = state.selection.main
  return sel.from >= from && sel.to <= to
}

// ─── 各类 Widget ─────────────────────────────────────────────────────────────

class MathWidget extends WidgetType {
  constructor(
    readonly code: string,
    readonly block: boolean,
    readonly from: number,
    readonly to: number,
  ) {
    super()
  }

  eq(other: MathWidget): boolean {
    return other.code === this.code && other.block === this.block
  }

  toDOM(): HTMLElement {
    return withSourceRange(mathElement(this.code, this.block), this.from, this.to)
  }
}

class ListBulletWidget extends WidgetType {
  toDOM(): HTMLElement {
    const span = document.createElement('span')
    span.className = 'cm-md-li-bullet'
    span.textContent = '•'
    return span
  }
}

const BULLET_DECO = Decoration.replace({ widget: new ListBulletWidget() })

function listDepth(node: SyntaxNode): number {
  let depth = 0
  let cur: SyntaxNode | null = node.parent
  while (cur) {
    if (cur.name === 'ListItem') depth++
    cur = cur.parent
  }
  return depth
}

// 高亮定界符不跨空行，也不跨空引用行（`>` 或 `> >`）以免前后两段未闭合 `==` 误配
const HIGHLIGHT_RE = /(?<![=])==(?!=)((?:(?!\n(?:[ \t]*> ?)*[ \t]*(?:\n|$))[^=])+?)==(?!=)/g

class TaskCheckboxWidget extends WidgetType {
  constructor(readonly checked: boolean) {
    super()
  }

  eq(other: TaskCheckboxWidget): boolean {
    return other.checked === this.checked
  }

  toDOM(): HTMLElement {
    const box = document.createElement('span')
    box.className = this.checked ? 'cm-md-task cm-md-task-checked' : 'cm-md-task'
    box.textContent = this.checked ? '☑' : '☐'
    return box
  }
}

const TASK_CHECKED_DECO = Decoration.replace({ widget: new TaskCheckboxWidget(true) })
const TASK_UNCHECKED_DECO = Decoration.replace({ widget: new TaskCheckboxWidget(false) })

class MermaidWidget extends WidgetType {
  constructor(readonly code: string, readonly from: number, readonly to: number) {
    super()
  }

  eq(other: MermaidWidget): boolean {
    return other.code === this.code
  }

  toDOM(): HTMLElement {
    const wrap = document.createElement('div')
    wrap.className = 'cm-md-mermaid'
    withSourceRange(wrap, this.from, this.to)

    const cached = getCachedMermaid(this.code)
    if (cached !== null) {
      wrap.innerHTML = cached
      wrap.classList.add('cm-md-mermaid-ready')
      attachDiagramZoom(wrap)
      return wrap
    }

    wrap.textContent = isChinese() ? '图表渲染中…' : 'Rendering diagram…'
    void renderMermaid(this.code)
      .then((svg) => {
        wrap.innerHTML = svg
        wrap.classList.add('cm-md-mermaid-ready')
        attachDiagramZoom(wrap)
        remeasureAfterDraw()
      })
      .catch(() => {
        wrap.textContent = '```mermaid\n' + this.code + '\n```'
        wrap.classList.add('cm-md-mermaid-failed')
        remeasureAfterDraw()
      })
    return wrap
  }

  destroy(dom: HTMLElement): void {
    detachDiagramZoom(dom)
  }

  ignoreEvent(event: Event): boolean {
    if (!POINTER_EVENTS.has(event.type)) return false
    const target = event.target
    if (!(target instanceof Element)) return false
    if (target.closest('.pele-zoom')) return true
    const host = target.closest<HTMLElement>('.cm-md-mermaid')
    return !!host && isDiagramZoomed(host)
  }
}

const POINTER_EVENTS = new Set([
  'mousedown', 'mouseup', 'click', 'dblclick', 'pointerdown', 'pointerup', 'touchstart', 'touchend',
])

function mermaidSourceShown(state: EditorState, from: number, to: number): boolean {
  return isBlockActive(state, from, to) || searchCurrentIn(state, from, to)
}

function extractMermaidFence(state: EditorState, node: { from: number; to: number }): string | null {
  const doc = state.doc
  const startLine = doc.lineAt(node.from)
  const endLine = doc.lineAt(Math.max(node.from, node.to - 1))
  if (endLine.number - startLine.number < 2) return null

  const openingPrefix = startLine.text.slice(0, node.from - startLine.from)
  const hasQuote = QUOTE_PREFIX_RE.test(openingPrefix)
  const opening = doc.sliceString(node.from, startLine.to).trim()
  const openMatch = /^(`{3,}|~{3,})\s*mermaid\s*$/i.exec(opening)
  if (!openMatch) return null

  const fenceChar = openMatch[1][0]
  const fenceLen = openMatch[1].length
  const closingText = hasQuote ? endLine.text.replace(QUOTE_PREFIX_RE, '') : endLine.text
  const closeMatch = new RegExp(`^\\s*(${fenceChar}{${fenceLen},})\\s*$`).exec(closingText)
  if (!closeMatch) return null

  const rawLines: string[] = []
  for (let n = startLine.number + 1; n < endLine.number; n++) {
    let lineText = doc.line(n).text
    if (hasQuote) lineText = lineText.replace(QUOTE_PREFIX_RE, '')
    rawLines.push(lineText)
  }
  let minIndent = Infinity
  for (const line of rawLines) {
    if (line.trim() === '') continue
    const indent = /^[ ]*/.exec(line)?.[0].length ?? 0
    if (indent < minIndent) minIndent = indent
  }
  const code = (minIndent > 0 && Number.isFinite(minIndent)
    ? rawLines.map((line) => (line.trim() === '' ? '' : line.slice(minIndent)))
    : rawLines
  ).join('\n')
  return code.trim() ? code : null
}

/** 剥除表格行首与行尾未转义的外层管道符（保留行尾 `\|` 字面转义管子）。 */
export function stripOuterPipes(trimmedLine: string): { text: string; strippedLead: boolean } {
  const strippedLead = trimmedLine.startsWith('|')
  let text = strippedLead ? trimmedLine.slice(1) : trimmedLine
  if (text.endsWith('|')) {
    let backslashes = 0
    for (let i = text.length - 2; i >= 0 && text[i] === '\\'; i--) backslashes++
    if ((backslashes & 1) === 0) text = text.slice(0, -1)
  }
  return { text, strippedLead }
}

/** 计算渲染态表格某一行某一列在当前 searchState 下的局部查找高亮区间。 */
export function cellSearchMarksAt(
  state: EditorState,
  tableFrom: number,
  tableSource: string,
  row: number,
  col: number,
): CellSearchSpan[] {
  const marks = searchSpansIn(state, tableFrom, tableFrom + tableSource.length)
  if (marks.length === 0) return []
  const rows = parseTableCells(tableSource)
  if (rows.length < 2) return []
  const srcRow = row === 0 ? 0 : row + 1
  const cell = rows[srcRow]?.[col]
  return cell ? cellMarks(cell, tableFrom, marks) : []
}

class TableWidget extends WidgetType {
  private readonly marksKey: string

  constructor(
    readonly source: string,
    readonly base: string | null,
    readonly from: number,
    readonly to: number,
    readonly inlineMath = true,
    readonly looseEmphasis = true,
    readonly marks: readonly SearchSpan[] = [],
  ) {
    super()
    this.marksKey = marks.length === 0
      ? ''
      : marks.map((mark) => `${mark.from - this.from}:${mark.to - this.from}${mark.current ? '*' : ''}`).join(',')
  }

  eq(other: TableWidget): boolean {
    return other.source === this.source && other.base === this.base
      && other.inlineMath === this.inlineMath && other.looseEmphasis === this.looseEmphasis
      && other.marksKey === this.marksKey
  }

  toDOM(view: EditorView): HTMLElement {
    const rows = parseTableCells(this.source)
    const table = document.createElement('table')
    table.className = 'cm-md-table-widget'
    withSourceRange(table, this.from, this.to)
    if (rows.length === 0) {
      table.textContent = this.source
      return table
    }
    const [head, , ...body] = rows
    const thead = document.createElement('thead')
    const headRow = document.createElement('tr')
    head.forEach((cell, index) => {
      const th = document.createElement('th')
      th.style.textAlign = alignOf(rows[1]?.[index]?.text ?? '')
      renderCell(th, cell.text, this.base, this.inlineMath, this.looseEmphasis, cellMarks(cell, this.from, this.marks))
      noteCellMap(th, cell.map)
      headRow.appendChild(th)
    })
    thead.appendChild(headRow)
    table.appendChild(thead)
    const tbody = document.createElement('tbody')
    for (const row of body) {
      const tr = document.createElement('tr')
      for (let i = 0; i < head.length; i++) {
        const td = document.createElement('td')
        td.style.textAlign = alignOf(rows[1]?.[i]?.text ?? '')
        const cell = row[i]
        if (cell) {
          renderCell(td, cell.text, this.base, this.inlineMath, this.looseEmphasis, cellMarks(cell, this.from, this.marks))
          noteCellMap(td, cell.map)
        }
        tr.appendChild(td)
      }
      tbody.appendChild(tr)
    }
    table.appendChild(tbody)
    attachColumnResize(table, this.source, view)
    applyPendingCellFocus(table)
    return table
  }
}

interface TableCell {
  text: string
  map: number[]
}

function parseTableCells(source: string): TableCell[][] {
  const rows: TableCell[][] = []
  let lineStart = 0
  for (const line of source.split('\n')) {
    const lineOffset = lineStart
    lineStart += line.length + 1
    // 兼容引用块（`> | ... |`、`> > | ... |`）与列表缩进（`>   | ... |`、`  | ... |`）内的表格续行，
    // 剥除行首容器前缀但保持每个字符在 source 中的精确偏移，确保搜索高亮与图片定位不偏移
    const quoteLen = QUOTE_PREFIX_RE.exec(line)?.[0].length ?? 0
    const body = line.slice(quoteLen)
    if (body.trim() === '') continue
    const trimmedLine = body.trim()
    const leadSpaces = body.length - body.trimStart().length
    const { text: trimmed, strippedLead } = stripOuterPipes(trimmedLine)
    const offset = lineOffset + quoteLen + leadSpaces + (strippedLead ? 1 : 0)
    const cells: TableCell[] = []
    let current = ''
    let map: number[] = []
    const flush = (): void => {
      const text = current.trim()
      const lead = current.length - current.trimStart().length
      cells.push({ text, map: map.slice(lead, lead + text.length) })
      current = ''
      map = []
    }
    for (let i = 0; i < trimmed.length; i++) {
      const char = trimmed[i]
      if (char === '\\' && trimmed[i + 1] === '|') {
        current += '|'
        map.push(offset + i + 1)
        i++
        continue
      }
      if (char === '|') {
        flush()
        continue
      }
      current += char
      map.push(offset + i)
    }
    flush()
    rows.push(cells)
  }
  return rows
}

function cellMarks(cell: TableCell, tableFrom: number, marks: readonly SearchSpan[]): SearchSpan[] {
  if (marks.length === 0) return []
  const { map } = cell
  const local: SearchSpan[] = []
  for (const mark of marks) {
    let from = 0
    while (from < map.length && tableFrom + map[from] < mark.from) from++
    let to = from
    while (to < map.length && tableFrom + map[to] < mark.to) to++
    if (to > from) local.push({ from, to, current: mark.current })
  }
  return local
}

function alignOf(delimiter: string): string {
  const cell = delimiter.trim()
  const left = cell.startsWith(':')
  const right = cell.endsWith(':')
  if (left && right) return 'center'
  if (right) return 'right'
  return 'left'
}

function normalizeLinkLabel(label: string): string {
  return label.trim().replace(/\s+/g, ' ').toLowerCase()
}

function linkReferenceDefinitions(state: EditorState, front: Range | null): Map<string, string> {
  const defs = new Map<string, string>()
  syntaxTree(state).iterate({
    enter: (node) => {
      if (front && node.name !== 'Document' && inRange(front, node.from)) return false
      if (node.name !== 'LinkReference') return
      const label = node.node.getChild('LinkLabel')
      const url = node.node.getChild('URL')
      if (!label || !url) return false
      defs.set(normalizeLinkLabel(state.doc.sliceString(label.from + 1, label.to - 1)), state.doc.sliceString(url.from, url.to))
      return false
    },
  })
  return defs
}

class FootnoteRefWidget extends WidgetType {
  constructor(
    readonly label: string,
    readonly index: number,
  ) {
    super()
  }

  eq(other: FootnoteRefWidget): boolean {
    return other.label === this.label && other.index === this.index
  }

  toDOM(): HTMLElement {
    const sup = document.createElement('sup')
    sup.className = 'cm-md-footnote-ref'
    sup.setAttribute('data-footnote', this.label)
    sup.textContent = String(this.index)
    return sup
  }
}

const HTML_WIDGET_TAGS = new Set(['svg', 'picture', 'figure', 'details'])

class HTMLWidget extends WidgetType {
  constructor(
    readonly source: string,
    readonly block: boolean,
    readonly from: number,
    readonly to: number,
    readonly base: string | null = null,
  ) {
    super()
  }

  eq(other: HTMLWidget): boolean {
    return other.source === this.source && other.block === this.block && other.base === this.base
  }

  toDOM(): HTMLElement {
    const wrap = document.createElement(this.block ? 'div' : 'span')
    wrap.className = this.block ? 'cm-md-html cm-md-html-block' : 'cm-md-html cm-md-html-inline'
    withSourceRange(wrap, this.from, this.to)
    wrap.appendChild(sanitizeHTML(this.source))
    for (const img of Array.from(wrap.querySelectorAll('img'))) {
      const rawSrc = img.getAttribute('src') ?? ''
      if (!rawSrc) continue
      const resolved = resolveImageSrc(rawSrc, this.base)
      attachImageLoading(img, resolved, { onLoad: () => remeasureAfterDraw() })
    }
    return wrap
  }
}

function matchingCloseTag(open: SyntaxNode, name: string, state: EditorState): SyntaxNode | null {
  let depth = 1
  for (let sibling = open.nextSibling; sibling; sibling = sibling.nextSibling) {
    if (sibling.name !== 'HTMLTag') continue
    const tag = parseHtmlTag(state.doc.sliceString(sibling.from, sibling.to))
    if (!tag || tag.name !== name) continue
    if (tag.closing) {
      depth--
      if (depth === 0) return sibling
    } else if (!tag.selfClosing) {
      depth++
    }
  }
  return null
}

class CodeCopyWidget extends WidgetType {
  constructor(readonly code: string) {
    super()
  }

  eq(other: CodeCopyWidget): boolean {
    return other.code === this.code
  }

  toDOM(): HTMLElement {
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'code-copy-btn'
    button.textContent = isChinese() ? '复制' : 'Copy'
    button.setAttribute('data-code', this.code)
    button.contentEditable = 'false'
    return button
  }

  ignoreEvent(): boolean {
    return false
  }
}

function codeInsideFence(state: EditorState, node: SyntaxNodeRef): string {
  const firstLine = state.doc.lineAt(node.from)
  const startLine = firstLine.number
  const endLine = state.doc.lineAt(Math.max(node.from, node.to - 1)).number
  if (endLine - startLine < 2) return ''
  const hasQuote = QUOTE_PREFIX_RE.test(firstLine.text.slice(0, node.from - firstLine.from))
  const lines: string[] = []
  for (let n = startLine + 1; n < endLine; n++) {
    const raw = state.doc.line(n).text
    lines.push(hasQuote ? raw.replace(QUOTE_PREFIX_RE, '') : raw)
  }
  return lines.join('\n')
}

// ─── 行内格式 & 宽松强调 ──────────────────────────────────────────────────────

const URL_STOP = /[\u2E80-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\u3000-\u303F\uFF00-\uFFEF]/

function styledRange(node: SyntaxNode, revealed: boolean): { from: number; to: number } {
  const open = node.firstChild
  const close = node.lastChild
  if (revealed && open && close && open !== close && open.name === close.name && open.name.endsWith('Mark')) {
    return { from: open.to, to: close.from }
  }
  return { from: node.from, to: node.to }
}

function rowCellRanges(line: string): { from: number; to: number }[] {
  const cells: { from: number; to: number }[] = []
  const quoteLen = QUOTE_PREFIX_RE.exec(line)?.[0].length ?? 0
  let start = -1
  for (let i = quoteLen; i <= line.length; i++) {
    const char = line[i]
    if (char === '\\' && line[i + 1] === '|') {
      i++
      continue
    }
    if (char === '|' || char === undefined) {
      if (start >= 0) cells.push({ from: start, to: i })
      start = -1
    } else if (start < 0 && char !== ' ' && char !== '\t') {
      start = i
    }
  }
  return cells
}

const isWsCode = (c: number): boolean =>
  c === 32 || c === 9 || c === 10 || c === 13 || c === 12 || c === 11 || c === 160
  || (c >= 0x2000 && c <= 0x200A) || c === 0x2028 || c === 0x2029 || c === 0x202F || c === 0x205F || c === 0x3000

const isAsciiWordCode = (c: number): boolean =>
  (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 95

const SCRIPT_CONTENT = /^[A-Za-z0-9+-]{1,10}$/

interface UnifiedPair {
  from: number
  to: number
  /** 共享同一连续开/闭定界符串（如 `***粗斜***`、`**粗*斜***`）时的联动披露区间。 */
  revealFrom: number
  revealTo: number
  openFrom: number
  closeFrom: number
  d: number
  deco: Decoration
}

interface DelimRun {
  char: string
  /** 在 LogicalPara.text 中的起始下标 */
  from: number
  len: number
  regionKey: string
  openOk: boolean
  closeOk: boolean
  usedClose: number
  usedOpen: number
}

interface LogicalPara {
  from: number
  to: number
  text: string
  /** 为 null 时表示单行零拷贝，逻辑位置 i 即 baseOffset + i。 */
  map: number[] | null
  baseOffset: number
}

function logicalParagraph(state: EditorState, para: { from: number; to: number }): LogicalPara {
  const firstLine = state.doc.lineAt(para.from)
  if (firstLine.to >= para.to) {
    return {
      from: para.from,
      to: para.to,
      text: state.doc.sliceString(para.from, para.to),
      map: null,
      baseOffset: para.from,
    }
  }
  const map: number[] = []
  const parts: string[] = []
  let lineStart = para.from
  while (lineStart <= para.to) {
    const lineEnd = Math.min(state.doc.lineAt(lineStart).to, para.to)
    const line = state.doc.sliceString(lineStart, lineEnd)
    let strip = 0
    if (lineStart > para.from) {
      const quote = QUOTE_PREFIX_RE.exec(line)?.[0].length ?? 0
      const indent = /^[ \t]*/.exec(line.slice(quote))?.[0].length ?? 0
      strip = quote + indent
    }
    if (strip < line.length) {
      parts.push(line.slice(strip))
      for (let j = strip; j < line.length; j++) map.push(lineStart + j)
    }
    if (lineEnd < para.to) {
      parts.push('\n')
      map.push(lineEnd)
      lineStart = lineEnd + 1
    } else {
      break
    }
  }
  return { from: para.from, to: para.to, text: parts.join(''), map, baseOffset: para.from }
}

const LOOSE_TRIGGER_RE = /[*_~^]/

function buildOverlapChecker(spans: readonly { from: number; to: number }[]): (from: number, to: number) => boolean {
  if (spans.length === 0) return () => false
  const sorted = spans.slice().sort((a, b) => a.from - b.from || a.to - b.to)
  const maxTo: number[] = new Array(sorted.length + 1)
  maxTo[0] = 0
  for (let k = 0; k < sorted.length; k++) {
    maxTo[k + 1] = sorted[k].to > maxTo[k] ? sorted[k].to : maxTo[k]
  }
  return (from: number, to: number): boolean => {
    let lo = 0
    let hi = sorted.length
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (sorted[mid].from < to) lo = mid + 1
      else hi = mid
    }
    return maxTo[lo] > from
  }
}

function pairDecoFor(char: string, len: number): Decoration {
  if (char === '*' || char === '_') return len === 2 ? STRONG_DECO : EM_DECO
  if (char === '~') return len === 2 ? STRIKE_DECO : SUB_DECO
  return SUP_DECO
}

/**
 * 统一区域感知栈式定界符匹配器（默认宽松模式唯一强调真相）：
 *   - 与表格单元格行内渲染器（cell-inline.ts）保持一致规则，支持 `*`/`**`/`***`/`_`/`__`/`___`/`~~`/`~`/`^` 任意嵌套；
 *   - 跳过所有不透明区间（行内代码、公式、链接地址、自动链接、HTML 标签、图片、转义、实体、注释）；
 *   - 尊重区域围栏（链接文字、成对 HTML 标签、高亮内部），定界符不跨区配对；
 *   - 结合 CommonMark 3 倍数词内护栏，正确处理 `**粗体里的*“斜体”*文字**`、`*斜体里的**“粗体”**文字*`、`***粗斜（括号）***未加粗***粗斜2（括号）***` 等所有引用块/正文嵌套场景；
 *   - 每对定界符成对原子输出，彻底消除 Lezer 错配导致的未加粗句误亮与孤立标记。
 */
function pairParagraphDelimiters(
  lp: LogicalPara,
  isOpaque: (from: number, to: number) => boolean,
  regionSpans: readonly Range[],
): UnifiedPair[] {
  const { text, map, baseOffset } = lp
  if (!LOOSE_TRIGGER_RE.test(text)) return []
  const n = text.length
  const docPos = (idx: number): number => (map ? map[idx] : baseOffset + idx)
  const escaped = (idx: number): boolean => {
    let backslashes = 0
    for (let k = idx - 1; k >= 0 && text.charCodeAt(k) === 92; k--) backslashes++
    return (backslashes & 1) === 1
  }

  const localRegions = regionSpans.length === 0
    ? []
    : regionSpans.filter((r) => r.to > lp.from && r.from < lp.to)
  const regionKeyAt = (pos: number): string => {
    if (localRegions.length === 0) return ''
    let key = ''
    for (let idx = 0; idx < localRegions.length; idx++) {
      const r = localRegions[idx]
      if (r.from <= pos && pos < r.to) key += key ? `,${idx}` : `${idx}`
    }
    return key
  }

  const matched: { pair: UnifiedPair; open: DelimRun; close: DelimRun }[] = []
  const stack: DelimRun[] = []
  let i = 0
  while (i < n) {
    const ch = text[i]
    if (ch !== '*' && ch !== '_' && ch !== '~' && ch !== '^') {
      i++
      continue
    }
    if (escaped(i)) {
      i++
      continue
    }
    const from = i
    while (i < n && text[i] === ch) i++
    const len = i - from
    if ((ch === '~' && len > 2) || (ch === '^' && len !== 1)) continue
    const runDocFrom = docPos(from)
    if (isOpaque(runDocFrom, runDocFrom + len)) continue

    const beforeWs = from === 0 || isWsCode(text.charCodeAt(from - 1))
    const afterWs = i >= n || isWsCode(text.charCodeAt(i))
    const wordGuard = ch === '_'
    const openOk = !afterWs && !(wordGuard && from > 0 && isAsciiWordCode(text.charCodeAt(from - 1)))
    const closeOk = !beforeWs && !(wordGuard && i < n && isAsciiWordCode(text.charCodeAt(i)))
    const script = ch === '^' || (ch === '~' && len === 1)
    const delim: DelimRun = {
      char: ch,
      from,
      len,
      regionKey: regionKeyAt(runDocFrom),
      openOk,
      closeOk,
      usedClose: 0,
      usedOpen: 0,
    }

    while (delim.closeOk && delim.len - delim.usedClose - delim.usedOpen > 0) {
      const delimRem = delim.len - delim.usedClose - delim.usedOpen
      let at = -1
      for (let k = stack.length - 1; k >= 0; k--) {
        const open = stack[k]
        const openRem = open.len - open.usedOpen - open.usedClose
        if (open.char !== ch || open.regionKey !== delim.regionKey || openRem <= 0) continue
        if (ch === '~' && open.len !== delim.len) continue
        if (delim.from <= open.from + open.len) continue
        if (script) {
          if (delim.from - (open.from + open.len) > 10) break
          if (!SCRIPT_CONTENT.test(text.slice(open.from + open.len, delim.from))) continue
        }
        // CommonMark 3 倍数词内护栏：避免 `*` 截断外层 `**` 或 `**` 截断外层 `*`（保留 `**a****b**`）
        if (
          (ch === '*' || ch === '_')
          && ((open.openOk && open.closeOk) || (delim.openOk && delim.closeOk))
          && (open.len + delim.len) % 3 === 0
          && (open.len % 3 !== 0 || delim.len % 3 !== 0)
          && (openRem === 1 || delimRem === 1)
        ) {
          continue
        }
        at = k
        break
      }
      if (at < 0) break
      const open = stack[at]
      const openRem = open.len - open.usedOpen - open.usedClose
      const take = !script && openRem >= 2 && delimRem >= 2 ? 2 : 1
      open.usedOpen += take
      delim.usedClose += take
      const openIdx = open.from + open.len - open.usedOpen
      const closeIdx = delim.from + delim.usedClose - take
      const openFrom = docPos(openIdx)
      const closeFrom = docPos(closeIdx)
      matched.push({
        open,
        close: delim,
        pair: {
          from: openFrom,
          to: closeFrom + take,
          revealFrom: openFrom,
          revealTo: closeFrom + take,
          openFrom,
          closeFrom,
          d: take,
          deco: pairDecoFor(ch, take),
        },
      })
      stack.length = open.len - open.usedOpen - open.usedClose > 0 ? at + 1 : at
    }

    if (delim.len - delim.usedClose - delim.usedOpen > 0 && delim.openOk) {
      stack.push(delim)
    }
  }

  // 所有定界符配对结束后计算共享连续开/闭串的联动披露边界：
  // 例如 `***粗斜***`、`**粗*斜***`、`***斜*粗**` 在共享端点处全部层同步显形，
  // 同时精确区分 `**“粗”***“斜”*` 中间拆作“前闭 2 + 后开 1”的相邻串，绝不串扰。
  const pairs: UnifiedPair[] = new Array(matched.length)
  for (let idx = 0; idx < matched.length; idx++) {
    const { pair, open, close } = matched[idx]
    const openGroupFrom = docPos(open.from + open.len - open.usedOpen)
    const closeGroupTo = docPos(close.from + close.usedClose - 1) + 1
    pair.revealFrom = Math.min(pair.from, openGroupFrom)
    pair.revealTo = Math.max(pair.to, closeGroupTo)
    pairs[idx] = pair
  }
  return pairs
}

function collectUnifiedLooseEmphasis(
  state: EditorState,
  logicalParas: readonly LogicalPara[],
  isOpaque: (from: number, to: number) => boolean,
  regionSpans: readonly Range[],
  ranges: DecorationRange[],
  extras: CmRange<MarkerValue>[],
  activeRegions: Range[],
): void {
  if (logicalParas.length === 0) return
  for (const lp of logicalParas) {
    if (lp.text.length === 0) continue
    for (const pair of pairParagraphDelimiters(lp, isOpaque, regionSpans)) {
      const shown = within(state, pair.revealFrom, pair.revealTo)
      const delim = shown ? MARKER_DECO : HIDE_DECO
      if (shown) activeRegions.push({ from: pair.revealFrom, to: pair.revealTo })
      extras.push(EXTRA_VAL.range(pair.revealFrom, pair.revealTo))
      ranges.push({ from: pair.openFrom, to: pair.openFrom + pair.d, deco: delim })
      ranges.push({ from: pair.closeFrom, to: pair.closeFrom + pair.d, deco: delim })
      if (pair.closeFrom > pair.openFrom + pair.d) {
        ranges.push({ from: pair.openFrom + pair.d, to: pair.closeFrom, deco: pair.deco })
      }
    }
  }
}

// ─── 分页（按需）──────────────────────────────────────────────────────────────

export const PAGE_CLASS_PREFIX = 'cm-md-page-'
export const PAGE_START_CLASS = 'cm-md-page-start'

function collectPages(state: EditorState, ranges: DecorationRange[], front: Range | null): void {
  const breaks: number[] = []
  syntaxTree(state).iterate({
    enter: (node) => {
      if (front && node.name !== 'Document' && inRange(front, node.from)) return false
      if (node.name === 'HorizontalRule') breaks.push(state.doc.lineAt(node.from).number)
    },
  })

  let page = 0
  let nextBreak = 0
  let startsPage = true
  for (let n = 1; n <= state.doc.lines; n++) {
    const lineFrom = state.doc.line(n).from
    const cls = startsPage ? `${PAGE_CLASS_PREFIX}${page} ${PAGE_START_CLASS}` : `${PAGE_CLASS_PREFIX}${page}`
    ranges.push({ from: lineFrom, to: lineFrom, deco: BLOCK(cls) })
    startsPage = false
    if (nextBreak < breaks.length && breaks[nextBreak] === n) {
      page++
      nextBreak++
      startsPage = true
    }
  }
}

// ─── 大纲跳转的落点高亮 ──────────────────────────────────────────────────────

export const headingFlashEffect = StateEffect.define<{ from: number; to: number } | null>()
let currentFlash: { from: number; to: number } | null = null

// ─── 元数据与单遍范围收集器 ───────────────────────────────────────────────────

interface PreviewMeta {
  zones: RangeSet<ZoneValue>
  extras: RangeSet<MarkerValue>
  tables: RangeSet<MarkerValue>
  searchTargets: RangeSet<MarkerValue>
  front: Range | null
  parsedLength: number
  linkDefs: Map<string, string> | null
  hasLinkDefs: boolean
  hasFootnotes: boolean
  footnoteNums: Map<string, number>
  footnoteDefs: Map<string, string>
  activeRegions: Range[]
}

const metaByDeco = new WeakMap<DecorationSet, PreviewMeta>()

/** 选区当前落进了哪些需要展开源码的块（O(log N) RangeSet 查询）。 */
function activeZonesKey(state: EditorState, zones: RangeSet<ZoneValue>, front: Range | null): string {
  const parts: string[] = []
  if (front) {
    const hit = state.selection.ranges.some((r) => r.empty && r.head >= front.from && r.head <= front.to)
    if (hit) parts.push(`f:${front.from}:${front.to}`)
  }
  if (zones.size > 0) {
    const main = state.selection.main
    zones.between(main.from, main.to, (from, to, val) => {
      if (val.kind === 'block' && main.from >= from && main.to <= to) {
        parts.push(`b:${from}:${to}`)
      }
    })
  }
  return parts.join('|')
}

interface InlineDeferred {
  kind: 'EmphasisMark' | 'StrikethroughMark' | 'CodeMark' | 'StrongEmphasis' | 'Emphasis' | 'Strikethrough'
  from: number
  to: number
  node: SyntaxNode
  parentShown: boolean
}

interface CollectContext {
  front: Range | null
  base: string | null
  dialect: DialectOptions
  exporting: boolean
  getLinkDefs: () => Map<string, string>
  hasFootnotes: boolean
  footnoteNums: Map<string, number>
  footnoteDefs: Map<string, string>
}

interface CollectOutput {
  ranges: DecorationRange[]
  zones: CmRange<ZoneValue>[]
  extras: CmRange<MarkerValue>[]
  tables: CmRange<MarkerValue>[]
  searchTargets: CmRange<MarkerValue>[]
  activeRegions: Range[]
}

const CODE_NODE_NAMES = new Set(['FencedCode', 'CodeBlock', 'IndentedCode', 'InlineCode'])

/**
 * 单遍融合收集 `[rangeFrom, rangeTo]` 范围内的全部装饰与索引。
 * rangeFrom..rangeTo 必须覆盖完整的顶层块（由 expandToTopLevelBlocks 保证），
 * 因此单遍树扫描 + 切片正则扫描的结果与全量构建完全一致。
 */
function collectRange(
  state: EditorState,
  rangeFrom: number,
  rangeTo: number,
  ctx: CollectContext,
  out: CollectOutput,
): void {
  const { front, base, dialect, exporting } = ctx
  const { ranges, zones, extras, tables, searchTargets, activeRegions } = out

  const excluded: Excluded[] = []
  if (front && front.to > rangeFrom && front.from < rangeTo) {
    excluded.push({ from: Math.max(rangeFrom, front.from), to: Math.min(rangeTo, front.to) })
  }
  const opaque: { from: number; to: number }[] = []
  const regionSpans: Range[] = []
  const paragraphs: { from: number; to: number }[] = []
  const inlineDeferred: InlineDeferred[] = []
  const pairedHtml = new Set<number>()
  const tree = syntaxTree(state)

  const pushImage = (
    from: number,
    to: number,
    src: string,
    alt: string,
    opts: {
      width?: number
      widthPercent?: number
      align?: ImageAlign | null
      opacity?: number | null
      blend?: ImageBlend | null
      html: boolean
    },
  ): void => {
    opaque.push({ from, to })
    searchTargets.push(SEARCH_TARGET_VAL.range(from, to))
    if (within(state, from, to - 1) || searchCurrentIn(state, from, to)) {
      activeRegions.push({ from, to })
      return
    }
    const source = state.doc.sliceString(from, to)
    const line = state.doc.lineAt(from)
    const standalone = line.text.trim() === source.trim()
    if (standalone) {
      const lineClasses = ['cm-md-image-line']
      if (opts.align) lineClasses.push(`cm-md-image-align-${opts.align}`)
      if ((opts.widthPercent ?? 0) > 100) lineClasses.push('cm-md-image-line-overflow')
      ranges.push({ from: line.from, to: line.from, deco: BLOCK(lineClasses.join(' ')) })
    }
    ranges.push({
      from,
      to,
      deco: Decoration.replace({
        widget: new ImageWidget(
          resolveImageSrc(src, base),
          alt,
          source,
          from,
          to,
          opts.width ?? 0,
          opts.html,
          opts.widthPercent ?? 0,
          opts.align ?? null,
          opts.opacity ?? null,
          opts.blend ?? null,
          standalone,
        ),
      }),
    })
  }

  const tryPushHtmlImg = (nodeFrom: number, raw: string): boolean => {
    if (!IMG_TAG_RE.test(raw.trim())) return false
    const tag = raw.trim()
    const from = nodeFrom + raw.length - raw.trimStart().length
    const to = from + tag.length
    const parsedImg = imageSource(tag)
    if (!parsedImg) return false
    extras.push(EXTRA_EXCL_END_VAL.range(from, to))
    pushImage(from, to, parsedImg.src, parsedImg.alt, {
      width: parsedImg.width ?? 0,
      widthPercent: parsedImg.widthPercent ?? 0,
      align: parsedImg.align ?? null,
      opacity: parsedImg.opacity ?? null,
      blend: parsedImg.blend ?? null,
      html: true,
    })
    return true
  }

  // 记录某节点上是否已进入“跳过其内部”的特殊区块
  tree.iterate({
    from: rangeFrom,
    to: rangeTo,
    enter: (node) => {
      const name = node.name
      if (name !== 'Document' && front && inRange(front, node.from)) return false
      if (name !== 'Document' && (node.to <= rangeFrom || node.from >= rangeTo)) return false

      if (CODE_NODE_NAMES.has(name)) {
        excluded.push({ from: node.from, to: node.to })
      }

      switch (name) {
        case 'Paragraph': {
          if (dialect.looseEmphasis && node.from >= rangeFrom && node.to <= rangeTo) {
            paragraphs.push({ from: node.from, to: node.to })
          }
          break
        }
        case 'ATXHeading1':
        case 'ATXHeading2':
        case 'ATXHeading3':
        case 'ATXHeading4':
        case 'ATXHeading5':
        case 'ATXHeading6': {
          const head = state.doc.sliceString(node.from, state.doc.lineAt(node.from).to)
          if (!/^#{1,6}[ \t]/.test(head)) return false
          const level = name.charCodeAt(10) - 48
          pushBlockLines(state, node.from, node.to, HEADING_CLASSES[level], ranges)
          if (dialect.looseEmphasis) paragraphs.push({ from: node.from, to: node.to })
          break
        }
        case 'SetextHeading1':
        case 'SetextHeading2': {
          const mark = node.node.getChild('HeaderMark')
          const textTo = mark ? state.doc.lineAt(mark.from - 1).to : node.to
          pushBlockLines(state, node.from, textTo, name === 'SetextHeading1' ? HEADING_CLASSES[1] : HEADING_CLASSES[2], ranges)
          if (mark) {
            const markLine = state.doc.lineAt(mark.from)
            ranges.push({ from: markLine.from, to: markLine.from, deco: BLOCK('cm-md-collapsed') })
            // 引用内 Setext 下划线行（`> ===`）的 `> ` 交由 QuoteMark 自己隐藏，避免两枚 replace 装饰重叠
            const hideFrom = mark.from > markLine.from ? mark.from : markLine.from
            ranges.push({ from: hideFrom, to: markLine.to, deco: HIDE_DECO })
            if (dialect.looseEmphasis) paragraphs.push({ from: node.from, to: mark.from - 1 })
          }
          break
        }
        case 'HeaderMark': {
          const parentName = node.node.parent?.name
          if (parentName && parentName.startsWith('Setext')) break
          const shown = constructRevealed(state, node.node)
          const lineFrom = state.doc.lineAt(node.from).from
          if (shown) activeRegions.push({ from: lineFrom, to: lineMarkEnd(state, node.to) })
          if (!shown && node.from > lineFrom && state.doc.sliceString(lineFrom, node.from).trim() === '') {
            ranges.push({ from: lineFrom, to: node.from, deco: HIDE_DECO })
          }
          hideMarker(state, node.from, node.to, ranges, shown)
          break
        }
        case 'Blockquote': {
          pushBlockLines(state, node.from, node.to, 'cm-md-blockquote', ranges)
          break
        }
        case 'QuoteMark': {
          const line = state.doc.lineAt(node.from)
          const prefixEnd = Math.max(lineMarkEnd(state, node.to), quotePrefixEnd(state, node.from))
          const rest = line.text.slice(prefixEnd - line.from)
          const shown = constructRevealed(state, node.node)
          if (shown) activeRegions.push({ from: line.from, to: prefixEnd })
          if (rest.trim() === '' || shown) {
            ranges.push({ from: node.from, to: node.to, deco: QUOTEMARK_DECO })
          } else {
            hideMarker(state, node.from, node.to, ranges)
          }
          break
        }
        case 'HorizontalRule': {
          const lineFrom = state.doc.lineAt(node.from).from
          ranges.push({ from: lineFrom, to: lineFrom, deco: BLOCK('cm-md-hr') })
          ranges.push({ from: node.from, to: node.to, deco: HIDE_DECO })
          break
        }
        case 'ListItem': {
          if (node.from >= rangeFrom && node.from < rangeTo) {
            pushListItemLines(state, node.node, ranges)
          }
          break
        }
        case 'ListMark': {
          if (!hasListSpace(state, node.to)) break
          const line = state.doc.lineAt(node.from)
          const quoteLen = QUOTE_PREFIX_RE.exec(state.doc.sliceString(line.from, node.from))?.[0].length ?? 0
          const hideFrom = line.from + quoteLen
          const markShown = constructRevealed(state, node.node)
          if (markShown) activeRegions.push({ from: line.from, to: lineMarkEnd(state, node.to) })
          if (node.from > hideFrom) {
            ranges.push({ from: hideFrom, to: node.from, deco: markShown ? MARKER_DECO : HIDE_DECO })
          }
          const raw = state.doc.sliceString(node.from, node.to).trim()
          const after = state.doc.sliceString(node.to, node.to + 4)
          if (/^\s+\[[ xX]\]/.test(after)) {
            hideMarker(state, node.from, node.to, ranges, markShown)
            break
          }
          if (/^[-*+]$/.test(raw) && !markShown) {
            ranges.push({ from: node.from, to: node.to, deco: BULLET_DECO })
          } else {
            ranges.push({ from: node.from, to: node.to, deco: LISTMARK_DECO })
          }
          break
        }
        case 'TaskMarker': {
          const raw = state.doc.sliceString(node.from, node.to)
          const checked = /x/i.test(raw)
          ranges.push({ from: node.from, to: node.to, deco: checked ? TASK_CHECKED_DECO : TASK_UNCHECKED_DECO })
          break
        }
        case 'FencedCode': {
          const mermaidCode = extractMermaidFence(state, node)
          if (mermaidCode) {
            zones.push(BLOCK_ZONE.range(node.from, node.to))
            searchTargets.push(SEARCH_TARGET_VAL.range(node.from, node.to))
            if (!mermaidSourceShown(state, node.from, node.to)) {
              // 渲染成 MermaidWidget 时跳过内部 QuoteMark / CodeMark / 复制按钮，杜绝替换装饰重叠
              ranges.push({
                from: node.from,
                to: node.to,
                deco: Decoration.replace({ widget: new MermaidWidget(mermaidCode, node.from, node.to) }),
              })
              return false
            }
            activeRegions.push({ from: node.from, to: node.to })
          }
          const code = exporting ? '' : codeInsideFence(state, node)
          if (code !== '') {
            const firstLineTo = state.doc.lineAt(node.from).to
            ranges.push({
              from: firstLineTo,
              to: firstLineTo,
              deco: Decoration.widget({ widget: new CodeCopyWidget(code), side: 1 }),
            })
          }
          const startLine = state.doc.lineAt(node.from)
          const endLine = state.doc.lineAt(Math.max(node.from, node.to - 1))
          for (let n = startLine.number; n <= endLine.number; n++) {
            const lineFrom = state.doc.line(n).from
            const isFirst = n === startLine.number
            const isLast = n === endLine.number
            const cls = isFirst && isLast
              ? 'cm-md-codeblock cm-md-codeblock-first cm-md-codeblock-last'
              : isFirst
                ? 'cm-md-codeblock cm-md-codeblock-first'
                : isLast
                  ? 'cm-md-codeblock cm-md-codeblock-last'
                  : 'cm-md-codeblock'
            ranges.push({ from: lineFrom, to: lineFrom, deco: BLOCK(cls) })
          }
          break
        }
        case 'CodeBlock': {
          const firstLine = state.doc.lineAt(node.from)
          const lastLine = state.doc.lineAt(Math.max(node.from, node.to - 1))
          const markerWidth = node.from - firstLine.from
          for (let n = firstLine.number; n <= lastLine.number; n++) {
            const line = state.doc.line(n)
            const isFirst = n === firstLine.number
            const isLast = n === lastLine.number
            const cls = isFirst && isLast
              ? 'cm-md-codeblock cm-md-codeblock-first cm-md-codeblock-last'
              : isFirst
                ? 'cm-md-codeblock cm-md-codeblock-first'
                : isLast
                  ? 'cm-md-codeblock cm-md-codeblock-last'
                  : 'cm-md-codeblock'
            ranges.push({ from: line.from, to: line.from, deco: BLOCK(cls) })
            const indent = /^[ \t]*/.exec(line.text)?.[0].length ?? 0
            const strip = n === firstLine.number ? markerWidth : Math.min(indent, markerWidth)
            if (strip > 0) ranges.push({ from: line.from, to: line.from + strip, deco: HIDE_DECO })
          }
          break
        }
        case 'CodeInfo': {
          ranges.push({ from: node.from, to: node.to, deco: CODEINFO_DECO })
          break
        }
        case 'Table': {
          zones.push(BLOCK_ZONE.range(node.from, node.to))
          tables.push(TABLE_VAL.range(node.from, node.to))
          searchTargets.push(SEARCH_TARGET_VAL.range(node.from, node.to))
          if (isBlockActive(state, node.from, node.to)) {
            activeRegions.push({ from: node.from, to: node.to })
            pushBlockLines(state, node.from, node.to, 'cm-md-table', ranges)
            let at = node.from
            for (const line of state.doc.sliceString(node.from, node.to).split('\n')) {
              const quoteLen = QUOTE_PREFIX_RE.exec(line)?.[0].length ?? 0
              if (quoteLen > 0) {
                ranges.push({ from: at, to: at + quoteLen, deco: QUOTEMARK_DECO })
                excluded.push({ from: at, to: at + quoteLen })
              }
              // 源码态把每个未转义管道符标成不透明/排除边界，杜绝 `$5 | $10` 或 `==a | b==` 跨列误配
              for (let pi = quoteLen; pi < line.length; pi++) {
                if (line[pi] === '\\' && line[pi + 1] === '|') { pi++; continue }
                if (line[pi] === '|') {
                  excluded.push({ from: at + pi, to: at + pi + 1 })
                  opaque.push({ from: at + pi, to: at + pi + 1 })
                }
              }
              if (dialect.looseEmphasis) {
                for (const cell of rowCellRanges(line)) {
                  const cellFrom = at + cell.from
                  const cellTo = at + cell.to
                  paragraphs.push({ from: cellFrom, to: cellTo })
                  // 表格源码态跳过了语法树子节点遍历，单独把格子内的反引号代码区标成不透明
                  const cellStr = line.slice(cell.from, cell.to)
                  let ci = 0
                  while (ci < cellStr.length) {
                    if (cellStr[ci] !== '`') { ci++; continue }
                    let cj = ci
                    while (cj < cellStr.length && cellStr[cj] === '`') cj++
                    const w = cj - ci
                    let ck = cj
                    let close = -1
                    while (ck < cellStr.length) {
                      if (cellStr[ck] === '`') {
                        let cm = ck
                        while (cm < cellStr.length && cellStr[cm] === '`') cm++
                        if (cm - ck === w) { close = ck; break }
                        ck = cm
                      } else ck++
                    }
                    if (close >= 0) {
                      excluded.push({ from: cellFrom + ci, to: cellFrom + close + w })
                      opaque.push({ from: cellFrom + ci, to: cellFrom + close + w })
                      ci = close + w
                    } else {
                      ci = cj
                    }
                  }
                }
              }
              at += line.length + 1
            }
            return false
          }
          // 渲染态整张表由 TableWidget 托管：加入 excluded / opaque，避免文档级公式/高亮/脚注扫描在 TableWidget 内部重复发射重叠装饰
          excluded.push({ from: node.from, to: node.to })
          opaque.push({ from: node.from, to: node.to })
          const marks = searchSpansIn(state, node.from, node.to)
          if (marks.length > 0) activeRegions.push({ from: node.from, to: node.to })
          ranges.push({
            from: node.from,
            to: node.to,
            deco: Decoration.replace({
              widget: new TableWidget(
                state.doc.sliceString(node.from, node.to),
                base,
                node.from,
                node.to,
                dialect.inlineMath,
                dialect.looseEmphasis,
                marks,
              ),
            }),
          })
          return false
        }
        case 'LinkReference': {
          const label = node.node.getChild('LinkLabel')
          const isFootnote = !!label && state.doc.sliceString(label.from, label.from + 2) === '[^'
          if (!isFootnote) pushBlockLines(state, node.from, Math.max(node.from, node.to - 1), 'cm-md-linkdef', ranges)
          return false
        }
        case 'Autolink': {
          const url = node.node.getChild('URL')
          if (!url) return false
          const href = state.doc.sliceString(url.from, url.to)
          const isMail = !/^[a-z][a-z0-9+.-]*:/i.test(href)
          const shown = constructRevealed(state, node.node)
          if (shown) activeRegions.push({ from: node.from, to: node.to })
          for (const mark of node.node.getChildren('LinkMark')) {
            ranges.push({ from: mark.from, to: mark.to, deco: shown ? MARKER_DECO : HIDE_DECO })
          }
          excluded.push({ from: node.from, to: node.to })
          opaque.push({ from: node.from, to: node.to })
          ranges.push({
            from: url.from,
            to: url.to,
            deco: MARK({ class: 'cm-md-link', attributes: { 'data-href': isMail ? `mailto:${href}` : href } }),
          })
          return false
        }
        case 'Link': {
          const url = node.node.getChild('URL')
          const label = node.node.getChild('LinkLabel')
          let href = ''
          let textTo = -1
          let validLink = false
          if (url) {
            const head = state.doc.sliceString(node.from, url.from)
            const cut = head.lastIndexOf('](')
            if (cut >= 1) {
              textTo = node.from + cut
              if (textTo > node.from + 1) {
                href = state.doc.sliceString(url.from, url.to)
                validLink = true
              }
            }
          } else {
            const isFootnote = state.doc.sliceString(node.from + 1, Math.min(node.to, node.from + 2)) === '^'
              || (!!label && state.doc.sliceString(label.from + 1, Math.min(label.to, label.from + 2)) === '^')
            if (!isFootnote) {
              const text = state.doc.sliceString(node.from, label ? label.from : node.to)
              const close = text.lastIndexOf(']')
              if (close >= 1) {
                textTo = node.from + close
                const labelText = label
                  ? state.doc.sliceString(label.from + 1, label.to - 1)
                  : state.doc.sliceString(node.from + 1, textTo)
                const defined = ctx.getLinkDefs().get(normalizeLinkLabel(labelText))
                if (defined !== undefined) {
                  href = defined
                  validLink = true
                }
              }
            }
          }
          // 无论链接是否展开源码，地址区间 `(url)` 都属于不透明区，避免网址中的 `_`/`*`/`$`/`==` 被误解析；
          // 链接文字内部作为独立区域围栏，避免强调定界符跨链接边界错配
          if (validLink && textTo > node.from) {
            excluded.push({ from: textTo, to: node.to })
            opaque.push({ from: textTo, to: node.to })
            if (textTo > node.from + 1) regionSpans.push({ from: node.from + 1, to: textTo })
          }
          if (constructRevealed(state, node.node)) {
            activeRegions.push({ from: node.from, to: node.to })
            break
          }
          if (!validLink) break
          searchTargets.push(SEARCH_TARGET_VAL.range(node.from, node.to))
          if (searchCurrentIn(state, node.from, node.from + 1) || searchCurrentIn(state, textTo, node.to)) {
            activeRegions.push({ from: node.from, to: node.to })
            break
          }
          ranges.push({ from: node.from, to: node.from + 1, deco: HIDE_DECO })
          ranges.push({ from: textTo, to: node.to, deco: HIDE_DECO })
          ranges.push({
            from: node.from + 1,
            to: textTo,
            deco: MARK({ class: 'cm-md-link', attributes: { 'data-href': href } }),
          })
          // 注意：不能 return false，链接文字内部可能有 **加粗** / `code` 等需要继续遍历
          break
        }
        case 'Image': {
          const source = state.doc.sliceString(node.from, node.to)
          const parsed = parseMarkdownImage(source)
          if (parsed) {
            pushImage(node.from, node.to, parsed.src, parsed.alt, { html: false })
            break
          }
          const label = node.node.getChild('LinkLabel')
          const text = state.doc.sliceString(node.from, label ? label.from : node.to)
          const close = text.lastIndexOf(']')
          if (close >= 2) {
            const imgAlt = text.slice(2, close)
            const rawLabel = label ? state.doc.sliceString(label.from + 1, label.to - 1) : ''
            const refKey = normalizeLinkLabel(rawLabel || imgAlt)
            const defined = refKey ? ctx.getLinkDefs().get(refKey) : undefined
            if (defined) pushImage(node.from, node.to, defined, imgAlt, { html: false })
          }
          break
        }
        case 'HTMLBlock':
        case 'CommentBlock': {
          const raw = state.doc.sliceString(node.from, node.to)
          if (name === 'HTMLBlock' && tryPushHtmlImg(node.from, raw)) return false
          // HTML 块与注释块内部绝不参与公式/高亮/脚注扫描（无论展开或渲染态）
          excluded.push({ from: node.from, to: node.to })
          opaque.push({ from: node.from, to: node.to })
          zones.push(BLOCK_ZONE.range(node.from, node.to))
          searchTargets.push(SEARCH_TARGET_VAL.range(node.from, node.to))
          if (isBlockActive(state, node.from, node.to) || searchCurrentIn(state, node.from, node.to)) {
            activeRegions.push({ from: node.from, to: node.to })
            return false
          }
          const firstLine = state.doc.lineAt(node.from)
          const hasQuote = QUOTE_PREFIX_RE.test(firstLine.text.slice(0, node.from - firstLine.from))
          const cleanHtml = hasQuote
            ? raw.split('\n').map((l, idx) => (idx === 0 ? l : l.replace(QUOTE_PREFIX_RE, ''))).join('\n')
            : raw
          ranges.push({
            from: node.from,
            to: node.to,
            deco: Decoration.replace({ widget: new HTMLWidget(cleanHtml, true, node.from, node.to, base) }),
          })
          return false
        }
        case 'HTMLTag': {
          const raw = state.doc.sliceString(node.from, node.to)
          if (tryPushHtmlImg(node.from, raw)) return false
          if (pairedHtml.has(node.from)) return false
          const tag = parseHtmlTag(raw)
          const close = tag && !tag.closing && !tag.selfClosing && !HTML_VOID.has(tag.name)
            ? matchingCloseTag(node.node, tag.name, state)
            : null
          if (tag && close) {
            pairedHtml.add(close.from)
            const styleAttr = /\sstyle\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tag.attrs)
            const style = styleAttr ? cleanStyle(styleAttr[1] ?? styleAttr[2] ?? '') : ''
            const otherAttrs = tag.attrs.replace(/\sstyle\s*=\s*(?:"[^"]*"|'[^']*')/i, '').trim()
            const semantic = HTML_SEMANTIC[tag.name]
            const shown = within(state, node.from, close.to)
            if (shown) activeRegions.push({ from: node.from, to: close.to })
            extras.push(EXTRA_VAL.range(node.from, close.to))
            const tagDeco = shown ? MARKER_DECO : null
            if (!semantic && (otherAttrs || HTML_WIDGET_TAGS.has(tag.name))) {
              opaque.push({ from: node.from, to: close.to })
              if (tagDeco) {
                ranges.push({ from: node.from, to: node.to, deco: tagDeco })
                ranges.push({ from: close.from, to: close.to, deco: tagDeco })
              } else {
                ranges.push({
                  from: node.from,
                  to: close.to,
                  deco: Decoration.replace({ widget: new HTMLWidget(state.doc.sliceString(node.from, close.to), false, node.from, close.to, base) }),
                })
              }
              return false
            }
            opaque.push({ from: node.from, to: node.to })
            opaque.push({ from: close.from, to: close.to })
            ranges.push({ from: node.from, to: node.to, deco: tagDeco ?? HIDE_DECO })
            ranges.push({ from: close.from, to: close.to, deco: tagDeco ?? HIDE_DECO })
            if (close.from > node.to) {
              regionSpans.push({ from: node.to, to: close.from })
              if (semantic || style) {
                ranges.push({
                  from: node.to,
                  to: close.from,
                  deco: MARK(semantic
                    ? { class: `cm-md-html-${semantic}`, ...(style ? { attributes: { style } } : {}) }
                    : { attributes: { style } }),
                })
              }
            }
            return false
          }
          opaque.push({ from: node.from, to: node.to })
          ranges.push({
            from: node.from,
            to: node.to,
            deco: Decoration.replace({ widget: new HTMLWidget(raw, false, node.from, node.to, base) }),
          })
          return false
        }
        case 'Escape': {
          opaque.push({ from: node.from, to: node.to })
          const shown = constructRevealed(state, node.node)
          if (shown) activeRegions.push({ from: node.from, to: node.to })
          ranges.push({ from: node.from, to: node.from + 1, deco: shown ? MARKER_DECO : HIDE_DECO })
          break
        }
        case 'HardBreak': {
          const lineTo = state.doc.lineAt(node.from).to
          const end = Math.min(node.to, lineTo)
          if (end > node.from) ranges.push({ from: node.from, to: end, deco: HIDE_DECO })
          break
        }
        case 'Entity': {
          const decoded = decodeEntity(state.doc.sliceString(node.from, node.to))
          if (decoded !== null) {
            opaque.push({ from: node.from, to: node.to })
            ranges.push({ from: node.from, to: node.to, deco: Decoration.replace({ widget: new TextWidget(decoded) }) })
          }
          break
        }
        case 'Comment': {
          opaque.push({ from: node.from, to: node.to })
          ranges.push({ from: node.from, to: node.to, deco: HIDE_DECO })
          break
        }
        case 'InlineCode': {
          opaque.push({ from: node.from, to: node.to })
          const shown = constructRevealed(state, node.node)
          if (shown) activeRegions.push({ from: node.from, to: node.to })
          const inner = styledRange(node.node, shown)
          ranges.push({ from: inner.from, to: inner.to, deco: INLINECODE_DECO })
          if (!shown) {
            const firstMark = node.node.firstChild
            const lastMark = node.node.lastChild
            if (firstMark && lastMark && firstMark.name === 'CodeMark' && lastMark.name === 'CodeMark' && lastMark.from > firstMark.to) {
              const content = state.doc.sliceString(firstMark.to, lastMark.from)
              if (content.length >= 2 && /^\s/.test(content[0]) && /\s$/.test(content[content.length - 1]) && content.trim() !== '') {
                const last = lastMark.from - 1
                ranges.push({ from: firstMark.to, to: firstMark.to + 1, deco: HIDE_DECO })
                ranges.push({ from: last, to: last + 1, deco: HIDE_DECO })
              }
            }
          }
          break
        }
        case 'URL': {
          const raw = state.doc.sliceString(node.from, node.to)
          const stop = raw.search(URL_STOP)
          const end = stop < 0 ? node.to : node.from + stop
          if (end > node.from) {
            excluded.push({ from: node.from, to: end })
            opaque.push({ from: node.from, to: end })
            ranges.push({ from: node.from, to: end, deco: URL_DECO })
          }
          break
        }
        case 'EmphasisMark':
        case 'StrikethroughMark':
        case 'CodeMark': {
          const parent = node.node.parent!
          if (name === 'CodeMark' && parent.name === 'FencedCode' &&
              !mermaidSourceShown(state, parent.from, parent.to) &&
              extractMermaidFence(state, parent)) {
            break
          }
          const parentShown = constructRevealed(state, parent)
          if (dialect.looseEmphasis && name !== 'CodeMark') {
            inlineDeferred.push({ kind: name, from: node.from, to: node.to, node: node.node, parentShown })
          } else {
            if (parentShown) activeRegions.push({ from: parent.from, to: parent.to })
            ranges.push({ from: node.from, to: node.to, deco: parentShown ? MARKER_DECO : HIDE_DECO })
          }
          break
        }
        case 'StrongEmphasis':
        case 'Emphasis':
        case 'Strikethrough': {
          const shown = constructRevealed(state, node.node)
          if (dialect.looseEmphasis) {
            inlineDeferred.push({ kind: name, from: node.from, to: node.to, node: node.node, parentShown: shown })
          } else {
            if (shown) activeRegions.push({ from: node.from, to: node.to })
            const inner = styledRange(node.node, shown)
            const deco = name === 'StrongEmphasis' ? STRONG_DECO : name === 'Emphasis' ? EM_DECO : STRIKE_DECO
            ranges.push({ from: inner.from, to: inner.to, deco })
          }
          break
        }
      }
    },
  })

  // 2. 切片文本正则扫描（公式、高亮、脚注）——先于宽松强调运行，确保公式与不透明区完整
  const slice = state.doc.sliceString(rangeFrom, rangeTo)

  // 2a. 公式（传入相对 rangeFrom 的 excluded）
  const relExcluded: Excluded[] = excluded.map((e) => ({ from: e.from - rangeFrom, to: e.to - rangeFrom }))
  const widgetMath: { from: number; to: number }[] = []
  if (slice.indexOf('$') !== -1 || slice.indexOf('\\') !== -1) {
    for (const mr of scanMath(slice, relExcluded)) {
      if (!mr.block && !dialect.inlineMath) continue
      const from = rangeFrom + mr.from
      const to = rangeFrom + mr.to
      opaque.push({ from, to })
      zones.push(BLOCK_ZONE.range(from, to))
      searchTargets.push(SEARCH_TARGET_VAL.range(from, to))
      if (isBlockActive(state, from, to) || searchCurrentIn(state, from, to)) {
        activeRegions.push({ from, to })
        const head = slice.slice(mr.from, mr.from + 2)
        const delim = mr.block || head === '\\(' || head === '\\[' ? 2 : 1
        ranges.push({ from, to: from + delim, deco: MARKER_DECO })
        ranges.push({ from: to - delim, to, deco: MARKER_DECO })
        continue
      }
      widgetMath.push({ from, to })
      ranges.push({
        from,
        to,
        deco: Decoration.replace({ widget: new MathWidget(mr.code, mr.block, from, to) }),
      })
    }
  }

  const isExcluded = buildOverlapChecker(excluded)
  const isOpaque = buildOverlapChecker(opaque)

  // 2b. 高亮 `==...==`
  if (dialect.highlight && slice.indexOf('==') !== -1) {
    HIGHLIGHT_RE.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = HIGHLIGHT_RE.exec(slice)) !== null) {
      const start = rangeFrom + match.index
      const end = start + match[0].length
      if (isExcluded(start, start + 2) || isExcluded(end - 2, end)) {
        HIGHLIGHT_RE.lastIndex = match.index + 2
        continue
      }
      if (isOpaque(start, start + 2) || isOpaque(end - 2, end)) {
        HIGHLIGHT_RE.lastIndex = match.index + 2
        continue
      }
      const active = within(state, start, end)
      if (active) activeRegions.push({ from: start, to: end })
      const delimDeco = active ? MARKER_DECO : HIDE_DECO
      if (end - 2 > start + 2) regionSpans.push({ from: start + 2, to: end - 2 })
      extras.push(EXTRA_VAL.range(start, end))
      ranges.push({ from: start, to: start + 2, deco: delimDeco })
      ranges.push({ from: end - 2, to: end, deco: delimDeco })
      ranges.push({ from: start + 2, to: end - 2, deco: HIGHLIGHT_DECO })
    }
  }

  // 2c. 脚注（仅当文档包含 `[^`）
  if (ctx.hasFootnotes && slice.indexOf('[^') !== -1) {
    FOOTNOTE_REF_RE.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = FOOTNOTE_REF_RE.exec(slice)) !== null) {
      const from = rangeFrom + match.index
      const to = from + match[0].length
      if (front && inRange(front, from)) continue
      if (isExcluded(from, to)) continue
      if (!ctx.footnoteDefs.has(match[1]) && !ctx.footnoteNums.has(match[1])) continue
      const line = state.doc.lineAt(from)
      const afterChar = slice[match.index + match[0].length]
      if (afterChar === ':' && from - line.from <= 3 && /^\s*$/.test(line.text.slice(0, from - line.from))) continue
      opaque.push({ from, to })
      extras.push(EXTRA_VAL.range(from, to))
      searchTargets.push(SEARCH_TARGET_VAL.range(from, to))
      if (within(state, from, to) || searchCurrentIn(state, from, to)) {
        activeRegions.push({ from, to })
        continue
      }
      ranges.push({
        from,
        to,
        deco: Decoration.replace({ widget: new FootnoteRefWidget(match[1], ctx.footnoteNums.get(match[1]) ?? 1) }),
      })
    }

    const firstLine = state.doc.lineAt(rangeFrom).number
    const lastLine = state.doc.lineAt(rangeTo).number
    for (let n = firstLine; n <= lastLine; n++) {
      const line = state.doc.line(n)
      if (!/^ {0,3}\[\^[^\]\s]+\]:/.test(line.text)) continue
      if (front && inRange(front, line.from)) continue
      ranges.push({ from: line.from, to: line.from, deco: BLOCK('cm-md-footnote-def') })
    }
  }

  // 3. 默认宽松模式：所有已收集段落由统一区域感知栈式匹配器作为唯一强调真相，
  // 避免 Lezer 严格规则与宽松层双轨冲突导致未加粗句误亮或孤立标记；
  // 极少数未落入任何已收集段落的语法树强调节点保留回退输出。
  if (dialect.looseEmphasis) {
    const isLooseOpaque = buildOverlapChecker([...excluded, ...opaque])
    const logicalParas = paragraphs.map((p) => logicalParagraph(state, p))
    const inAnyPara = (from: number, to: number): boolean =>
      paragraphs.some((p) => from >= p.from && to <= p.to)
    for (const item of inlineDeferred) {
      if (item.kind === 'EmphasisMark' || item.kind === 'StrikethroughMark' || item.kind === 'CodeMark') {
        const parent = item.node.parent
        if (item.kind !== 'CodeMark' && (!parent || inAnyPara(parent.from, parent.to))) continue
        if (item.parentShown && parent) activeRegions.push({ from: parent.from, to: parent.to })
        ranges.push({ from: item.from, to: item.to, deco: item.parentShown ? MARKER_DECO : HIDE_DECO })
      } else {
        if (inAnyPara(item.from, item.to)) continue
        extras.push(EXTRA_VAL.range(item.from, item.to))
        if (item.parentShown) activeRegions.push({ from: item.from, to: item.to })
        const inner = styledRange(item.node, item.parentShown)
        const deco = item.kind === 'StrongEmphasis' ? STRONG_DECO : item.kind === 'Emphasis' ? EM_DECO : STRIKE_DECO
        ranges.push({ from: inner.from, to: inner.to, deco })
      }
    }
    collectUnifiedLooseEmphasis(
      state,
      logicalParas,
      isLooseOpaque,
      regionSpans,
      ranges,
      extras,
      activeRegions,
    )
  }

  // 4. 过滤掉完全落在公式 widget 区间内部的 HIDE_DECO / QUOTEMARK_DECO（O(R)）
  if (widgetMath.length > 0) {
    widgetMath.sort((a, b) => a.from - b.from || a.to - b.to)
    let writeIdx = 0
    for (let i = 0; i < ranges.length; i++) {
      const entry = ranges[i]
      if ((entry.deco === HIDE_DECO || entry.deco === QUOTEMARK_DECO) && insideAnySpan(widgetMath, entry.from, entry.to)) continue
      ranges[writeIdx++] = entry
    }
    ranges.length = writeIdx
  }
}

function insideAnySpan(sortedSpans: readonly Range[], from: number, to: number): boolean {
  let lo = 0
  let hi = sortedSpans.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    const s = sortedSpans[mid]
    if (s.to <= from) lo = mid + 1
    else if (s.from > from) hi = mid - 1
    else return to <= s.to
  }
  return false
}

function collectFrontmatter(
  state: EditorState,
  ranges: DecorationRange[],
  front: Range | null,
  zones: CmRange<ZoneValue>[],
  searchTargets: CmRange<MarkerValue>[],
  activeRegions: Range[],
): void {
  if (!front) return
  zones.push(FRONTMATTER_ZONE.range(front.from, front.to))
  searchTargets.push(SEARCH_TARGET_VAL.range(front.from, front.to))
  const editing = state.selection.ranges.some(
    (range) => range.empty && range.head >= front.from && range.head <= front.to,
  )
  if (editing || searchCurrentIn(state, front.from, front.to)) {
    activeRegions.push({ from: front.from, to: front.to })
    pushBlockLines(state, front.from, front.to, 'cm-md-frontmatter', ranges)
    return
  }
  ranges.push({ from: front.from, to: front.to, deco: HIDE_DECO })
  const firstLine = state.doc.lineAt(front.from)
  ranges.push({ from: firstLine.from, to: firstLine.from, deco: BLOCK('cm-md-frontmatter-folded') })
}

// ─── 全量构建与局部修补辅助 ───────────────────────────────────────────────────

function docHasSubstring(doc: EditorState['doc'], needle: string): boolean {
  const iter = doc.iter()
  let prev = ''
  while (!iter.next().done) {
    const chunk = prev + iter.value
    if (chunk.indexOf(needle) !== -1) return true
    prev = chunk.slice(Math.max(0, chunk.length - needle.length + 1))
  }
  return false
}

function buildDecorationsFull(state: EditorState, flash: { from: number; to: number } | null): DecorationSet {
  const headText = state.doc.sliceString(0, Math.min(state.doc.length, 4096))
  const front = headText.startsWith('---')
    ? frontmatterRange(state.doc.length <= 4096 ? headText : state.doc.toString())
    : null
  const dialect = dialectOf(state)
  const exporting = exportingCleanly(state)
  const base = state.field(documentFileUrlField, false) ?? documentFileUrl

  const hasFootnotes = docHasSubstring(state.doc, '[^')
  let footnoteNums = new Map<string, number>()
  let footnoteDefs = new Map<string, string>()
  if (hasFootnotes) {
    const fullText = state.doc.toString()
    footnoteNums = footnoteNumbers(fullText)
    footnoteDefs = footnoteDefinitions(fullText)
  }

  const hasLinkDefs = docHasSubstring(state.doc, ']:')
  let linkDefsCache: Map<string, string> | null = hasLinkDefs ? null : new Map()
  const getLinkDefs = (): Map<string, string> => (linkDefsCache ??= linkReferenceDefinitions(state, front))

  const out: CollectOutput = {
    ranges: [],
    zones: [],
    extras: [],
    tables: [],
    searchTargets: [],
    activeRegions: [],
  }

  if (flash && flash.to <= state.doc.length) {
    out.ranges.push({ from: flash.from, to: flash.to, deco: JUMP_FLASH_DECO })
    out.activeRegions.push({ from: flash.from, to: flash.to })
  }

  collectFrontmatter(state, out.ranges, front, out.zones, out.searchTargets, out.activeRegions)
  if (state.field(pageClassesField, false)) collectPages(state, out.ranges, front)

  collectRange(
    state,
    0,
    state.doc.length,
    { front, base, dialect, exporting, getLinkDefs, hasFootnotes, footnoteNums, footnoteDefs },
    out,
  )

  out.ranges.sort((a, b) => a.from - b.from || a.deco.startSide - b.deco.startSide || a.to - b.to)
  const builder = new RangeSetBuilder<Decoration>()
  for (const r of out.ranges) builder.add(r.from, r.to, r.deco)
  const deco = builder.finish()

  metaByDeco.set(deco, {
    zones: RangeSet.of(out.zones, true),
    extras: RangeSet.of(out.extras, true),
    tables: RangeSet.of(out.tables, true),
    searchTargets: RangeSet.of(out.searchTargets, true),
    front,
    parsedLength: syntaxTree(state).length,
    linkDefs: linkDefsCache,
    hasLinkDefs,
    hasFootnotes,
    footnoteNums,
    footnoteDefs,
    activeRegions: out.activeRegions,
  })
  return deco
}

/** 合并并按顶层块与行边界对齐脏区间，保证 collectRange 边界完整无截断。 */
function expandAndMergeRanges(
  state: EditorState,
  raw: Range[],
  zones: RangeSet<ZoneValue>,
  extras: RangeSet<MarkerValue>,
): Range[] {
  if (raw.length === 0) return []
  const docLen = state.doc.length
  const tree = syntaxTree(state)
  const expanded: Range[] = []

  const expandOne = (rawFrom: number, rawTo: number): void => {
    let from = Math.max(0, Math.min(rawFrom, docLen))
    let to = Math.max(from, Math.min(rawTo, docLen))
    // 循环外扩到不动点：避免 zones / extras 或行边界外扩后切进相邻顶层块只重算一半
    for (let pass = 0; pass < 8; pass++) {
      const prevFrom = from
      const prevTo = to
      // 1. 对齐到相交的顶层语法树块
      tree.iterate({
        from,
        to,
        enter: (node) => {
          if (node.name === 'Document') return
          if (node.from < from) from = node.from
          if (node.to > to) to = node.to
          return false // 只看 Document 的直接子节点（顶层块）
        },
      })
      // 2. 与已知 zones / extras 相交时同步外扩（覆盖跨越语法树块的 $$...$$ 等）
      if (zones.size > 0) {
        zones.between(from, to, (zFrom, zTo) => {
          if (zFrom < from) from = zFrom
          if (zTo > to) to = zTo
        })
      }
      if (extras.size > 0) {
        extras.between(from, to, (eFrom, eTo) => {
          if (eFrom < from) from = eFrom
          if (eTo > to) to = eTo
        })
      }
      // 3. 对齐到行首和行尾
      const startLine = state.doc.lineAt(from)
      const endLine = state.doc.lineAt(to)
      from = startLine.from
      to = endLine.to
      if (from === prevFrom && to === prevTo) break
    }
    expanded.push({ from, to })
  }

  for (const r of raw) expandOne(r.from, r.to)

  expanded.sort((a, b) => a.from - b.from || a.to - b.to)
  const merged: Range[] = []
  for (const r of expanded) {
    const prev = merged[merged.length - 1]
    // 相邻两行中间只有一个 \n 时若紧邻（r.from <= prev.to + 1），直接合并减少遍历次数
    if (prev && r.from <= prev.to + 1) {
      if (r.to > prev.to) prev.to = r.to
    } else {
      merged.push({ from: r.from, to: r.to })
    }
  }
  return merged
}

/** 局部修补一个或多个不重叠的已对齐区间。 */
function patchDecorations(
  state: EditorState,
  baseDeco: DecorationSet,
  meta: PreviewMeta,
  dirtyList: Range[],
  flash: { from: number; to: number } | null,
  newParsedLength: number,
  zonesMapped: RangeSet<ZoneValue>,
  extrasMapped: RangeSet<MarkerValue>,
  tablesMapped: RangeSet<MarkerValue>,
  targetsMapped: RangeSet<MarkerValue>,
  activeRegionsKept: Range[],
): DecorationSet {
  const spans = expandAndMergeRanges(state, dirtyList, zonesMapped, extrasMapped)
  if (spans.length === 0) {
    metaByDeco.set(baseDeco, {
      ...meta,
      zones: zonesMapped,
      extras: extrasMapped,
      tables: tablesMapped,
      searchTargets: targetsMapped,
      parsedLength: newParsedLength,
      activeRegions: activeRegionsKept,
    })
    return baseDeco
  }

  const dialect = dialectOf(state)
  const exporting = exportingCleanly(state)
  const base = state.field(documentFileUrlField, false) ?? documentFileUrl
  const getLinkDefs = (): Map<string, string> => (meta.linkDefs ??= linkReferenceDefinitions(state, meta.front))

  const ctx: CollectContext = {
    front: meta.front,
    base,
    dialect,
    exporting,
    getLinkDefs,
    hasFootnotes: meta.hasFootnotes,
    footnoteNums: meta.footnoteNums,
    footnoteDefs: meta.footnoteDefs,
  }

  let nextDeco = baseDeco
  let nextZones = zonesMapped
  let nextExtras = extrasMapped
  let nextTables = tablesMapped
  let nextTargets = targetsMapped
  // 先丢掉落入本次重算区间的旧 activeRegions，再把新产生的加进去
  const nextActive: Range[] = activeRegionsKept.filter(
    (ar) => !spans.some((sp) => ar.to >= sp.from && ar.from <= sp.to),
  )

  for (const span of spans) {
    const out: CollectOutput = {
      ranges: [],
      zones: [],
      extras: [],
      tables: [],
      searchTargets: [],
      activeRegions: [],
    }
    if (meta.front && meta.front.to >= span.from && meta.front.from <= span.to) {
      collectFrontmatter(state, out.ranges, meta.front, out.zones, out.searchTargets, out.activeRegions)
    }
    if (flash && flash.to <= state.doc.length && flash.to >= span.from && flash.from <= span.to) {
      out.ranges.push({ from: flash.from, to: flash.to, deco: JUMP_FLASH_DECO })
      out.activeRegions.push({ from: flash.from, to: flash.to })
    }
    collectRange(state, span.from, span.to, ctx, out)

    // 清理落入或与本次重算区间内部重叠的旧装饰，防止边界位移后留下陈旧/重复装饰
    const filterInSpan = (from: number, to: number): boolean =>
      from === to
        ? !(from >= span.from && from <= span.to)
        : !(from < span.to && to > span.from)
    nextDeco = nextDeco.update({
      filter: filterInSpan,
      filterFrom: span.from,
      filterTo: span.to,
      add: out.ranges.map((r) => r.deco.range(r.from, r.to)),
      sort: true,
    })
    nextZones = nextZones.update({
      filter: filterInSpan,
      filterFrom: span.from,
      filterTo: span.to,
      add: out.zones,
      sort: true,
    })
    nextExtras = nextExtras.update({
      filter: filterInSpan,
      filterFrom: span.from,
      filterTo: span.to,
      add: out.extras,
      sort: true,
    })
    nextTables = nextTables.update({
      filter: filterInSpan,
      filterFrom: span.from,
      filterTo: span.to,
      add: out.tables,
      sort: true,
    })
    nextTargets = nextTargets.update({
      filter: filterInSpan,
      filterFrom: span.from,
      filterTo: span.to,
      add: out.searchTargets,
      sort: true,
    })
    for (const ar of out.activeRegions) nextActive.push(ar)
  }

  metaByDeco.set(nextDeco, {
    ...meta,
    zones: nextZones,
    extras: nextExtras,
    tables: nextTables,
    searchTargets: nextTargets,
    parsedLength: newParsedLength,
    activeRegions: nextActive,
  })
  return nextDeco
}

// ─── 全局失效快速检测 ─────────────────────────────────────────────────────────

const GLOBAL_FENCE_RE = /```|~~~|\$\$|\\\[|\\\]|<!--|-->|\]:|\[\^/
const PAGE_RULE_RE = /^[ \t]*(?:-{3,}|\*{3,}|_{3,})[ \t]*$/

function needsFullRebuildOnEdit(tr: Transaction, meta: PreviewMeta, pagesEnabled: boolean): boolean {
  let changedSize = 0
  let touchesFront = false
  const frontEnd = meta.front ? meta.front.to + 4 : 4

  tr.changes.iterChangedRanges((fromA, toA, fromB, toB) => {
    changedSize += (toA - fromA) + (toB - fromB)
    if (fromA <= frontEnd || fromB <= 4) touchesFront = true
  })

  if (changedSize > 20_000 || (tr.newDoc.length > 2000 && changedSize > tr.newDoc.length * 0.25)) {
    return true
  }
  if (touchesFront) {
    // 只有文档开头原本有 frontmatter 或改动行出现 `---` / `...` 才可能改变属性区边界
    if (meta.front !== null) return true
    const head = tr.newDoc.sliceString(0, Math.min(tr.newDoc.length, 16))
    if (head.startsWith('---')) return true
  }

  let structural = false
  tr.changes.iterChangedRanges((fromA, toA, fromB, toB) => {
    if (structural) return
    const oldStartLine = tr.startState.doc.lineAt(fromA).number
    const oldEndLine = tr.startState.doc.lineAt(toA).number
    for (let n = oldStartLine; n <= oldEndLine; n++) {
      const text = tr.startState.doc.line(n).text
      if (GLOBAL_FENCE_RE.test(text) || (pagesEnabled && PAGE_RULE_RE.test(text))) {
        structural = true
        return
      }
    }
    const newStartLine = tr.newDoc.lineAt(fromB).number
    const newEndLine = tr.newDoc.lineAt(toB).number
    for (let n = newStartLine; n <= newEndLine; n++) {
      const text = tr.newDoc.line(n).text
      if (GLOBAL_FENCE_RE.test(text) || (pagesEnabled && PAGE_RULE_RE.test(text))) {
        structural = true
        return
      }
    }
  })

  return structural
}

/** 收集某状态下当前选区所在行、以及命中的 zones/extras 区间。 */
function collectSelectionHitRegions(
  state: EditorState,
  zones: RangeSet<ZoneValue>,
  extras: RangeSet<MarkerValue>,
  front: Range | null,
  out: Range[],
): void {
  const sel = state.selection.main
  const l1 = state.doc.lineAt(sel.from)
  const l2 = state.doc.lineAt(sel.to)
  out.push({ from: l1.from, to: l2.to })
  if (front && state.selection.ranges.some((r) => r.empty && r.head >= front.from && r.head <= front.to)) {
    out.push({ from: front.from, to: front.to })
  }
  if (zones.size > 0) {
    zones.between(sel.from, sel.to, (from, to) => {
      out.push({ from, to })
    })
  }
  if (extras.size > 0) {
    extras.between(sel.from, sel.to, (from, to) => {
      out.push({ from, to })
    })
  }
}

/** 查找某个搜索状态是否命中了 searchTargets。 */
function collectSearchHitRegions(
  search: SearchState | null,
  targets: RangeSet<MarkerValue>,
  out: Range[],
): boolean {
  if (!search) return false
  const cur = search.matches[search.current]
  if (!cur) return false
  let hit = false
  targets.between(cur.from, cur.to, (from, to) => {
    if (cur.from < to && cur.to > from) {
      out.push({ from, to })
      hit = true
    }
  })
  return hit
}

// ─── StateField 与 ViewPlugin ─────────────────────────────────────────────────

export const livePreviewField = StateField.define<DecorationSet>({
  create: (state) => buildDecorationsFull(state, null),
  update(deco, tr) {
    const flash = tr.effects.find((effect) => effect.is(headingFlashEffect))
    const prevFlash = currentFlash
    const flashValue = flash ? (flash.value as { from: number; to: number } | null) : currentFlash
    if (flash) currentFlash = flashValue

    const parsed = tr.effects.some((effect) => effect.is(decorationsRefreshEffect))
    const rebased = tr.effects.some((effect) => effect.is(setDocumentFileUrlEffect))
    const dialectChanged = tr.effects.some((effect) => effect.is(setDialectEffect))
    const clean = tr.state.field(cleanExportField, false) ?? false
    const wasClean = tr.startState.field(cleanExportField, false) ?? false
    const pagesNow = tr.state.field(pageClassesField, false) ?? false
    const pagesBefore = tr.startState.field(pageClassesField, false) ?? false
    const prevSearch = tr.startState.field(searchStateField, false) ?? null
    const nextSearch = tr.state.field(searchStateField, false) ?? null
    const searchChanged = nextSearch !== prevSearch
    const editableNow = tr.state.facet(EditorView.editable) !== false
    const editableBefore = tr.startState.facet(EditorView.editable) !== false
    const focusChanged = tr.effects.some((effect) => effect.is(setEditorFocus))

    const meta = metaByDeco.get(deco)

    // 必须全量重建的全局配置开关
    if (!meta || rebased || dialectChanged || clean !== wasClean || pagesNow !== pagesBefore || editableNow !== editableBefore) {
      return buildDecorationsFull(tr.state, flashValue)
    }

    // 1. 文档未变化且非解析推进（或伴随选区 / 焦点 / 搜索 / 闪烁）
    const liveTreeLen = syntaxTree(tr.state).length
    if (!tr.docChanged && liveTreeLen <= meta.parsedLength) {
      if (!flash && !searchChanged && !focusChanged) {
        if (!tr.selection) return deco
        if (activeZonesKey(tr.state, meta.zones, meta.front) === activeZonesKey(tr.startState, meta.zones, meta.front)) {
          if (revealKeyOf(tr.state, meta.extras) === revealKeyOf(tr.startState, meta.extras)) return deco
        }
      }

      const dirty: Range[] = []
      if (flash) {
        if (prevFlash && prevFlash.to <= tr.state.doc.length) dirty.push(prevFlash)
        if (flashValue && flashValue.to <= tr.state.doc.length) dirty.push(flashValue)
      }

      if (focusChanged || tr.selection) {
        for (const r of meta.activeRegions) dirty.push(r)
        collectSelectionHitRegions(tr.state, meta.zones, meta.extras, meta.front, dirty)
      }

      if (searchChanged) {
        for (const r of meta.activeRegions) dirty.push(r)
        const matchesReplaced = (nextSearch?.matches ?? null) !== (prevSearch?.matches ?? null)
        if (matchesReplaced && meta.tables.size > 0) {
          // 查找词变化或关闭查找：只把实际有匹配或原有高亮的表格加入脏区
          meta.tables.between(0, tr.state.doc.length, (from, to) => {
            if (searchSpansIn(tr.state, from, to).length > 0 || searchSpansIn(tr.startState, from, to).length > 0) {
              dirty.push({ from, to })
            }
          })
        }
        collectSearchHitRegions(prevSearch, meta.tables, dirty)
        collectSearchHitRegions(nextSearch, meta.tables, dirty)
        collectSearchHitRegions(prevSearch, meta.searchTargets, dirty)
        collectSearchHitRegions(nextSearch, meta.searchTargets, dirty)
      }

      if (dirty.length === 0) return deco
      return patchDecorations(
        tr.state,
        deco,
        meta,
        dirty,
        flashValue,
        meta.parsedLength,
        meta.zones,
        meta.extras,
        meta.tables,
        meta.searchTargets,
        meta.activeRegions,
      )
    }

    // 2. 惰性语法解析往前推进（!tr.docChanged && liveTreeLen > meta.parsedLength）
    if (!tr.docChanged && (parsed || searchChanged || focusChanged || Boolean(tr.selection))) {
      const newlyParsed = tr.state.doc.sliceString(meta.parsedLength, liveTreeLen)
      if (newlyParsed.includes(']:')) {
        return buildDecorationsFull(tr.state, flashValue)
      }
      const dirty: Range[] = [{ from: Math.max(0, meta.parsedLength - 1), to: liveTreeLen }]
      if (flash) {
        if (prevFlash && prevFlash.to <= tr.state.doc.length) dirty.push(prevFlash)
        if (flashValue && flashValue.to <= tr.state.doc.length) dirty.push(flashValue)
      }
      if (focusChanged || tr.selection) {
        for (const r of meta.activeRegions) dirty.push(r)
        collectSelectionHitRegions(tr.state, meta.zones, meta.extras, meta.front, dirty)
      }
      if (searchChanged) {
        for (const r of meta.activeRegions) dirty.push(r)
        const matchesReplaced = (nextSearch?.matches ?? null) !== (prevSearch?.matches ?? null)
        if (matchesReplaced && meta.tables.size > 0) {
          meta.tables.between(0, tr.state.doc.length, (from, to) => {
            if (searchSpansIn(tr.state, from, to).length > 0 || searchSpansIn(tr.startState, from, to).length > 0) {
              dirty.push({ from, to })
            }
          })
        }
        collectSearchHitRegions(prevSearch, meta.tables, dirty)
        collectSearchHitRegions(nextSearch, meta.tables, dirty)
        collectSearchHitRegions(prevSearch, meta.searchTargets, dirty)
        collectSearchHitRegions(nextSearch, meta.searchTargets, dirty)
      }
      return patchDecorations(
        tr.state,
        deco,
        meta,
        dirty,
        flashValue,
        liveTreeLen,
        meta.zones,
        meta.extras,
        meta.tables,
        meta.searchTargets,
        meta.activeRegions,
      )
    }

    // 文档未变化但语法树刚推进且无显式触发（等待 parseRefresh 或下一次交互一并修补）
    if (!tr.docChanged) return deco

    // 3. 文档发生编辑（tr.docChanged）
    if (needsFullRebuildOnEdit(tr, meta, pagesNow)) {
      return buildDecorationsFull(tr.state, flashValue)
    }

    const mappedDeco = deco.map(tr.changes)
    const mappedZones = meta.zones.map(tr.changes)
    const mappedExtras = meta.extras.map(tr.changes)
    const mappedTables = meta.tables.map(tr.changes)
    const mappedTargets = meta.searchTargets.map(tr.changes)
    const mappedParsedLength = Math.min(tr.newDoc.length, tr.changes.mapPos(meta.parsedLength, 1))

    if (liveTreeLen > mappedParsedLength) {
      const newlyParsed = tr.newDoc.sliceString(mappedParsedLength, liveTreeLen)
      if (newlyParsed.includes(']:')) {
        return buildDecorationsFull(tr.state, flashValue)
      }
    }

    const mappedActive: Range[] = []
    for (const r of meta.activeRegions) {
      const mf = tr.changes.mapPos(r.from, 1)
      const mt = tr.changes.mapPos(r.to, -1)
      if (mt >= mf) mappedActive.push({ from: mf, to: mt })
    }

    const dirty: Range[] = [...mappedActive]
    if (liveTreeLen > mappedParsedLength) {
      dirty.push({ from: Math.max(0, mappedParsedLength - 1), to: liveTreeLen })
    }
    const oldTree = syntaxTree(tr.startState)
    tr.changes.iterChangedRanges((fromA, toA, fromB, toB) => {
      // 映射旧树上的顶层块，避免删掉空行或拆开块时遗漏旧装饰
      let oldBlockFrom = fromA
      let oldBlockTo = toA
      oldTree.iterate({
        from: fromA,
        to: toA,
        enter: (node) => {
          if (node.name === 'Document') return
          if (node.from < oldBlockFrom) oldBlockFrom = node.from
          if (node.to > oldBlockTo) oldBlockTo = node.to
          return false
        },
      })
      const mf = Math.min(fromB, tr.changes.mapPos(oldBlockFrom, -1))
      const mt = Math.max(toB, tr.changes.mapPos(oldBlockTo, 1))
      const l1 = tr.newDoc.lineAt(Math.max(0, mf))
      const l2 = tr.newDoc.lineAt(Math.min(tr.newDoc.length, mt))
      const crossesLine = l1.number !== l2.number
        || tr.startState.doc.lineAt(fromA).number !== tr.startState.doc.lineAt(toA).number
        || tr.newDoc.sliceString(fromB, toB).includes('\n')
        || tr.startState.doc.sliceString(fromA, toA).includes('\n')
      // 仅在跨行编辑或行首/空行/表格管道符边界时才向前后多扩 1 行，普通行内打字只重算自身顶层块
      const expandNeighbor = crossesLine || l1.text.trim() === '' || /^[-=+*`~#>|\s:]*$/.test(l1.text) || l1.text.includes('|')
      const rangeFrom = expandNeighbor && l1.number > 1 ? tr.newDoc.line(l1.number - 1).from : l1.from
      const rangeTo = expandNeighbor && l2.number < tr.newDoc.lines ? tr.newDoc.line(l2.number + 1).to : l2.to
      dirty.push({ from: rangeFrom, to: rangeTo })
    })

    collectSelectionHitRegions(tr.state, mappedZones, mappedExtras, meta.front, dirty)

    if (flash && prevFlash) {
      dirty.push({
        from: tr.changes.mapPos(prevFlash.from, -1),
        to: tr.changes.mapPos(prevFlash.to, 1),
      })
    }
    if (flashValue && flashValue.to <= tr.newDoc.length) dirty.push(flashValue)

    if (searchChanged) {
      if ((nextSearch?.matches ?? null) !== (prevSearch?.matches ?? null) && mappedTables.size > 0) {
        mappedTables.between(0, tr.newDoc.length, (from, to) => {
          if (searchSpansIn(tr.state, from, to).length > 0 || searchSpansIn(tr.startState, from, to).length > 0) {
            dirty.push({ from, to })
          }
        })
      }
      collectSearchHitRegions(nextSearch, mappedTables, dirty)
      collectSearchHitRegions(nextSearch, mappedTargets, dirty)
    }

    return patchDecorations(
      tr.state,
      mappedDeco,
      meta,
      dirty,
      flashValue,
      liveTreeLen,
      mappedZones,
      mappedExtras,
      mappedTables,
      mappedTargets,
      mappedActive,
    )
  },
  provide: (field) => EditorView.decorations.from(field),
})

/** 解析往前推进之后，请重算一次装饰。 */
export const decorationsRefreshEffect = StateEffect.define<null>()

/** 同步视口中因上方编辑而复用的 Widget DOM 上的 data-source-from / data-source-to。 */
function syncMountedWidgetRanges(view: EditorView): void {
  const decos = view.state.field(livePreviewField, false)
  if (!decos || !view.contentDOM.isConnected) return
  const mounted = view.contentDOM.querySelectorAll<HTMLElement>('[data-source-from]')
  if (mounted.length === 0) return
  for (const el of Array.from(mounted)) {
    let pos: number
    try {
      pos = view.posAtDOM(el, 0)
    } catch {
      continue
    }
    let foundFrom = -1
    let foundTo = -1
    decos.between(pos, pos, (from, to, deco) => {
      if (from === pos && deco.spec.widget) {
        foundFrom = from
        foundTo = to
        return false
      }
    })
    if (foundFrom < 0) {
      decos.between(pos, pos, (from, to, deco) => {
        if (to === pos && deco.spec.widget) {
          foundFrom = from
          foundTo = to
          return false
        }
      })
    }
    if (foundFrom >= 0) {
      const sf = String(foundFrom)
      const st = String(foundTo)
      if (el.dataset.sourceFrom !== sf) el.dataset.sourceFrom = sf
      if (el.dataset.sourceTo !== st) el.dataset.sourceTo = st
    }
  }
}

const syncWidgetRangesListener = EditorView.updateListener.of((update) => {
  if (update.docChanged || update.viewportChanged || update.transactions.some((tr) => tr.effects.some((e) => e.is(decorationsRefreshEffect)))) {
    syncMountedWidgetRanges(update.view)
  }
})

const parseRefresh = ViewPlugin.fromClass(class {
  private parsed = 0
  private lastRefreshed = 0
  private pending = false
  private attempts = 0
  update(update: ViewUpdate) {
    const tree = syntaxTree(update.state)
    if (tree.length < this.lastRefreshed) this.lastRefreshed = tree.length
    if (tree.length < this.parsed) this.parsed = tree.length
    const grew = tree.length > this.parsed
    this.parsed = tree.length
    const viewportEnd = update.view.viewport.to
    if (tree.length >= viewportEnd) {
      this.attempts = 0
      if (grew && tree.length > this.lastRefreshed) this.later(update.view, null)
      return
    }
    this.later(update.view, viewportEnd)
  }
  private later(view: EditorView, parseTo: number | null, delay = 0) {
    if (this.pending) return
    this.pending = true
    setTimeout(() => {
      this.pending = false
      if (!view.dom.isConnected) return
      if (view.composing) {
        this.later(view, parseTo, 120)
        return
      }
      if (parseTo !== null) forceParsing(view, parseTo)
      const lenNow = syntaxTree(view.state).length
      this.lastRefreshed = lenNow
      view.dispatch({ effects: decorationsRefreshEffect.of(null) })
      if (lenNow < view.viewport.to && this.attempts < 40) {
        this.attempts += 1
        this.later(view, view.viewport.to, delay)
      }
    }, delay)
  }
})

export const livePreview: Extension = [
  editorFocusField,
  cleanExportField,
  pageClassesField,
  documentFileUrlField,
  dialectField,
  livePreviewField,
  syncWidgetRangesListener,
  parseRefresh,
]
