// ColaMD CT：表格编辑。
//
// 官方版把表格「渲染成真表格、光标进去退源码」，但没有给源码任何编辑辅助：
// 加一行要手敲一整行竖线，列宽对不齐，Tab 会跳出表格。这里补齐 Typora 的三件事：
//
//   1. 结构化操作：右键菜单加删行列、对齐、移动、删表——内部把表格源码块解析成
//      网格、改完再序列化回去，一次事务可撤销，竖线与空白按列宽对齐（Typora 同款）。
//   2. 键盘流：Tab/Shift+Tab 在单元格间走，末格 Tab 追加行；Enter 到下一行，
//      末行 Enter 加行（避免裸回车把表格行拆断）；Shift+Enter 写 <br>。
//   3. 列宽拖拽：表头右缘的把手直接拖。宽度存 userData sidecar（按文档路径 +
//      表头内容做键），不往 md 文件里写一个多余的字节。
//
// 光标在表格里时整块退源码，所以这些操作全部作用在源码文本上，与「缓冲区即文件」
// 的纪律一致：表格怎么改，改的都是用户看得见的字。

import { keymap, type EditorView } from '@codemirror/view'
import { syntaxTree } from '@codemirror/language'
import { Prec, type EditorState } from '@codemirror/state'
import {
  commitCellSource,
  editableCellSelectionToSource,
  editableRevealKey,
  placeSelectionAtSourceOffsets,
  renderCell,
  renderCellEditable,
  cellMapOf,
} from './cell-inline'
import { cellSearchMarksAt, dialectField, documentFileUrlField, remeasureView, stripOuterPipes } from './live-preview'
import type { TableAlign, TableDensity, TableLayoutEntry, TableLayoutValue, TableVAlign } from '../../shared/settings-types'

export type ColumnAlign = 'left' | 'center' | 'right' | 'default'

export interface TableModel {
  /** 含表头；rows[0] 是表头，其余是正文行。分隔行不在这里，对齐单独存。 */
  rows: string[][]
  aligns: ColumnAlign[]
}

// ─── 解析与序列化 ─────────────────────────────────────────────────────────────

const QUOTE_PREFIX_RE = /^(?:[ \t]*> ?)+/

function stripTableLinePrefix(line: string): string {
  return line.replace(QUOTE_PREFIX_RE, '')
}

/** 计算表格续行（第 2 行起）需要保留的容器前缀（如引用 `> `、`> > `、列表缩进 `  ` 或 `>   `）。 */
function tableContinuationPrefix(doc: EditorState['doc'], tableFrom: number): string {
  const firstLine = doc.lineAt(tableFrom)
  const raw = firstLine.text.slice(0, tableFrom - firstLine.from)
  if (/^(?:[ \t]*> ?)*[ \t]*$/.test(raw)) return raw
  return QUOTE_PREFIX_RE.exec(raw)?.[0] ?? ''
}

/** 一行源码按未转义 `|` 拆单元格；`\|` 还原成字面量。与 live-preview 的 parseTableCells 同规矩。 */
function splitRow(line: string): string[] {
  const { text: trimmed } = stripOuterPipes(stripTableLinePrefix(line).trim())
  const cells: string[] = []
  let current = ''
  for (let i = 0; i < trimmed.length; i++) {
    const char = trimmed[i]
    if (char === '\\' && trimmed[i + 1] === '|') {
      current += '|'
      i++
      continue
    }
    if (char === '|') {
      cells.push(current.trim())
      current = ''
      continue
    }
    current += char
  }
  cells.push(current.trim())
  return cells
}

function isDelimiterRow(cells: string[]): boolean {
  return cells.length > 0 && cells.every((cell) => /^:?-+:?$/.test(cell.trim()))
}

function alignOfDelimiter(cell: string): ColumnAlign {
  const trimmed = cell.trim()
  const left = trimmed.startsWith(':')
  const right = trimmed.endsWith(':')
  if (left && right) return 'center'
  if (right) return 'right'
  if (left) return 'left'
  return 'default' // 裸 `---`：序列化时原样写回，不添冒号
}

/** 源码块 → 网格。不是合法表格（缺分隔行，或混进了不含管道符的普通文字行）
 * 返回 null。后者是防御：表格后不空一行时语法节点会把下一行吞进来，把它当
 * 表格行重写会改坏用户的正文，宁可拒绝操作。 */
export function parseTableModel(source: string): TableModel | null {
  const lines = source.split('\n').filter((line) => stripTableLinePrefix(line).trim() !== '')
  if (lines.length < 2) return null
  if (lines.some((line) => !stripTableLinePrefix(line).includes('|'))) return null
  const header = splitRow(lines[0])
  const delimiter = splitRow(lines[1])
  if (!isDelimiterRow(delimiter)) return null
  const width = header.length
  const aligns: ColumnAlign[] = []
  for (let c = 0; c < width; c++) aligns.push(alignOfDelimiter(delimiter[c] ?? ''))
  const rows: string[][] = [header]
  for (let i = 2; i < lines.length; i++) {
    const cells = splitRow(lines[i])
    // 多的截掉、少的补空：表头列数就是表格列数
    const row: string[] = []
    for (let c = 0; c < width; c++) row.push(cells[c] ?? '')
    rows.push(row)
  }
  return { rows, aligns }
}

function escapeCell(text: string): string {
  return text.replace(/\r?\n/g, '<br>').replaceAll('|', '\\|')
}

/** 网格 → 源码块：竖线对齐，空行距随最宽单元格走；续行保留所在引用/列表容器前缀。 */
export function serializeTableModel(model: TableModel, continuationPrefix = ''): string {
  const width = model.aligns.length
  const escaped = model.rows.map((row) => row.map(escapeCell))
  const widths: number[] = []
  for (let c = 0; c < width; c++) {
    let longest = 3
    for (const row of escaped) longest = Math.max(longest, row[c].length)
    widths.push(longest)
  }
  const pad = (text: string, target: number, align: ColumnAlign): string => {
    const spaces = Math.max(0, target - text.length)
    if (align === 'center') {
      const left = Math.floor(spaces / 2)
      return ' '.repeat(left) + text + ' '.repeat(spaces - left)
    }
    if (align === 'right') return ' '.repeat(spaces) + text
    return text + ' '.repeat(spaces)
  }
  const delimiter = model.aligns.map((align, c) => {
    const marks = '-'.repeat(Math.max(3, widths[c]))
    if (align === 'center') return `:${marks}:`
    if (align === 'right') return `${marks}:`
    if (align === 'left') return `:${marks}`
    return marks
  })
  const lines: string[] = [
    `| ${escaped[0].map((cell, c) => pad(cell, widths[c], model.aligns[c])).join(' | ')} |`,
    `${continuationPrefix}| ${delimiter.join(' | ')} |`,
  ]
  for (let r = 1; r < escaped.length; r++) {
    lines.push(`${continuationPrefix}| ${escaped[r].map((cell, c) => pad(cell, widths[c], model.aligns[c])).join(' | ')} |`)
  }
  return lines.join('\n')
}

// ─── 定位：光标在哪个表格、哪一格 ────────────────────────────────────────────

export interface TableRange {
  from: number
  to: number
}

/** 光标所在处有没有被一个 Table 节点罩住（两端都算在内，与 isBlockActive 一致）。 */
export function tableRangeAt(state: EditorState, pos: number): TableRange | null {
  const tree = syntaxTree(state)
  const clamped = Math.min(Math.max(pos, 0), state.doc.length)
  for (const side of [1, -1] as const) {
    let node = tree.resolveInner(clamped, side) as ReturnType<typeof tree.resolveInner> | null
    while (node) {
      if (node.name === 'Table' && node.from <= clamped && clamped <= node.to) {
        return { from: node.from, to: node.to }
      }
      node = node.parent
    }
  }
  return null
}

export interface CellLocation {
  /** 渲染行号：0 = 表头，1..n = 正文行。 */
  row: number
  col: number
  rowCount: number
  colCount: number
}

/** 光标落在表格的哪一格。row 是渲染行号（0 = 表头），分隔行会折算到上一行。 */
export function cellAt(state: EditorState, range: TableRange, pos: number): CellLocation | null {
  const model = parseTableModel(state.doc.sliceString(range.from, range.to))
  if (!model) return null
  const firstLine = state.doc.lineAt(range.from)
  const line = state.doc.lineAt(pos)
  let row = line.number - firstLine.number
  if (row < 0 || row > model.rows.length) return null
  if (row >= 1) row -= 1 // 源码行 1 是分隔行
  if (row < 0) row = 0
  const colIndex = cellIndexOfOffset(line.text, pos - line.from)
  return {
    row: Math.min(row, model.rows.length - 1),
    col: Math.min(Math.max(0, colIndex), model.aligns.length - 1),
    rowCount: model.rows.length,
    colCount: model.aligns.length,
  }
}

/** 行内偏移落在第几个单元格里（未转义 `|` 计数；行首引用前缀与开场管道不算分隔）。 */
function cellIndexOfOffset(text: string, offset: number): number {
  const quoteLen = QUOTE_PREFIX_RE.exec(text)?.[0].length ?? 0
  let index = 0
  const limit = Math.min(offset, text.length)
  for (let i = quoteLen; i < limit; i++) {
    if (text[i] === '\\' && text[i + 1] === '|') {
      i++
      continue
    }
    if (text[i] === '|') index++
  }
  // 行首管道符是「表格行的开场」，不是单元格分隔：count 多计了一根
  const startsWithPipe = /^\s*\|/.test(text.slice(quoteLen, Math.max(quoteLen, limit + 1)))
  return startsWithPipe ? Math.max(0, index - 1) : index
}

/** 新文本里第 row 行第 col 格的（块内）偏移，供操作后落光标。row 0 = 表头。 */
function cellOffsetInText(text: string, row: number, col: number): number {
  const lines = text.split('\n')
  // 源码行：0 = 表头，1 = 分隔行，2+ = 正文。渲染行 0 → 行 0；渲染行 r ≥ 1 → 行 r+1。
  const lineIndex = Math.min(row === 0 ? 0 : row + 1, lines.length - 1)
  const target = lines[lineIndex] ?? ''
  const quoteLen = QUOTE_PREFIX_RE.exec(target)?.[0].length ?? 0
  // 落点跳过管道符后面的那个空格，直接站在内容前（Typora 的手感）
  const afterPipe = (i: number): number => i + 1 + (target[i + 1] === ' ' ? 1 : 0)
  const starts: number[] = []
  const firstPipe = target.indexOf('|', quoteLen)
  if (firstPipe >= 0) starts.push(afterPipe(firstPipe))
  for (let i = firstPipe + 1; i < target.length; i++) {
    if (target[i] === '\\' && target[i + 1] === '|') {
      i++
      continue
    }
    if (target[i] === '|') starts.push(afterPipe(i))
  }
  const within = starts[Math.min(col, starts.length - 1)] ?? quoteLen
  let before = 0
  for (let i = 0; i < lineIndex; i++) before += (lines[i]?.length ?? 0) + 1
  return before + within
}

// ─── 结构化操作 ───────────────────────────────────────────────────────────────

export type TableAction =
  | 'insertRowAbove' | 'insertRowBelow' | 'insertColLeft' | 'insertColRight'
  | 'deleteRow' | 'deleteCol' | 'moveRowUp' | 'moveRowDown' | 'moveColLeft' | 'moveColRight'
  | 'alignLeft' | 'alignCenter' | 'alignRight' | 'deleteTable'
  | 'displayDensityCompact' | 'displayDensityNormal' | 'displayDensityRelaxed'
  | 'displayVAlignTop' | 'displayVAlignMiddle' | 'displayVAlignBottom'
  | 'displayTableAlignLeft' | 'displayTableAlignCenter' | 'displayTableAlignRight'
  | 'displayEqualizeCols' | 'displayResetLayout'

export interface TableMenuRequest {
  range: TableRange
  location: CellLocation
  canMoveRowUp: boolean
  canMoveRowDown: boolean
  canMoveColLeft: boolean
  canMoveColRight: boolean
  canDeleteRow: boolean
  canDeleteCol: boolean
  density: TableDensity
  valign: TableVAlign
  tableAlign: TableAlign
  hasCustomLayout: boolean
}

/** 把 model 重写回文档。caretOutside=true（默认，右键菜单/渲染态提交）时光标落在
 * 表格外——表格保持渲染；false（源码态键盘流）时光标落进 (row, col) 格。 */
function applyModel(view: EditorView, range: TableRange, model: TableModel, cursorRow: number, cursorCol: number, caretOutside = true): boolean {
  const continuationPrefix = tableContinuationPrefix(view.state.doc, range.from)
  const text = serializeTableModel(model, continuationPrefix)
  // 新文档长度要自己算：此刻 view.state 还是旧文档（表头表尾一改长度就变了），
  // 拿旧长度当上界会把「出块 +1」吞掉，光标停在表格末端（闭区间的 to 上），
  // isBlockActive 判成「块内」→ 表格退源码。
  const newLength = view.state.doc.length - (range.to - range.from) + text.length
  let cursorAt: number
  if (caretOutside) {
    // 落在表格结束之后（跨过换行才算「出块」：isBlockActive 是两端闭区间）；
    // 若表格紧贴文档末尾且无尾换行，则退回到表格之前一行，保持表格渲染态。
    cursorAt = range.from + text.length
    if (cursorAt < newLength) {
      cursorAt++
    } else {
      const firstLineFrom = view.state.doc.lineAt(range.from).from
      if (firstLineFrom > 0) cursorAt = firstLineFrom - 1
    }
  } else {
    cursorAt = range.from + cellOffsetInText(text, Math.max(0, Math.min(cursorRow, model.rows.length - 1)), Math.max(0, Math.min(cursorCol, model.aligns.length - 1)))
  }
  view.dispatch({
    changes: { from: range.from, to: range.to, insert: text },
    selection: { anchor: cursorAt },
    scrollIntoView: !caretOutside,
    userEvent: 'input',
  })
  return true
}

export function runTableAction(
  view: EditorView,
  range: TableRange,
  location: CellLocation,
  action: TableAction,
  caretOutside = true,
): boolean {
  const rawSource = view.state.doc.sliceString(range.from, range.to)
  const model = parseTableModel(rawSource)
  if (!model) return false
  const { row, col } = location
  const emptyRow = () => model.aligns.map(() => '')

  switch (action) {
    case 'insertRowAbove':
      model.rows.splice(row, 0, emptyRow())
      migrateLayoutOnTableAction(rawSource, model, location, action)
      return applyModel(view, range, model, row, col, caretOutside)
    case 'insertRowBelow':
      model.rows.splice(row + 1, 0, emptyRow())
      migrateLayoutOnTableAction(rawSource, model, location, action)
      return applyModel(view, range, model, row + 1, col, caretOutside)
    case 'insertColLeft':
      for (const tableRow of model.rows) tableRow.splice(col, 0, '')
      model.aligns.splice(col, 0, model.aligns[col] ?? 'left')
      migrateLayoutOnTableAction(rawSource, model, location, action)
      return applyModel(view, range, model, row, col, caretOutside)
    case 'insertColRight':
      for (const tableRow of model.rows) tableRow.splice(col + 1, 0, '')
      model.aligns.splice(col + 1, 0, model.aligns[col] ?? 'left')
      migrateLayoutOnTableAction(rawSource, model, location, action)
      return applyModel(view, range, model, row, col + 1, caretOutside)
    case 'deleteRow':
      if (model.rows.length <= 1) return false // 表头不许删光：那等于删表
      model.rows.splice(row, 1)
      migrateLayoutOnTableAction(rawSource, model, location, action)
      return applyModel(view, range, model, Math.max(0, row - 1), col, caretOutside)
    case 'deleteCol':
      if (model.aligns.length <= 1) return false
      for (const tableRow of model.rows) tableRow.splice(col, 1)
      model.aligns.splice(col, 1)
      migrateLayoutOnTableAction(rawSource, model, location, action)
      return applyModel(view, range, model, row, Math.min(col, model.aligns.length - 1), caretOutside)
    case 'moveRowUp':
      if (row <= 1) return false // 表头(0)不动；正文第一行没有「上」
      ;[model.rows[row - 1], model.rows[row]] = [model.rows[row], model.rows[row - 1]]
      migrateLayoutOnTableAction(rawSource, model, location, action)
      return applyModel(view, range, model, row - 1, col, caretOutside)
    case 'moveRowDown':
      if (row >= model.rows.length - 1) return false
      ;[model.rows[row + 1], model.rows[row]] = [model.rows[row], model.rows[row + 1]]
      migrateLayoutOnTableAction(rawSource, model, location, action)
      return applyModel(view, range, model, row + 1, col, caretOutside)
    case 'moveColLeft':
      if (col <= 0) return false
      for (const tableRow of model.rows) {
        ;[tableRow[col - 1], tableRow[col]] = [tableRow[col], tableRow[col - 1]]
      }
      ;[model.aligns[col - 1], model.aligns[col]] = [model.aligns[col], model.aligns[col - 1]]
      migrateLayoutOnTableAction(rawSource, model, location, action)
      return applyModel(view, range, model, row, col - 1, caretOutside)
    case 'moveColRight':
      if (col >= model.aligns.length - 1) return false
      for (const tableRow of model.rows) {
        ;[tableRow[col + 1], tableRow[col]] = [tableRow[col], tableRow[col + 1]]
      }
      ;[model.aligns[col + 1], model.aligns[col]] = [model.aligns[col], model.aligns[col + 1]]
      migrateLayoutOnTableAction(rawSource, model, location, action)
      return applyModel(view, range, model, row, col + 1, caretOutside)
    case 'alignLeft':
    case 'alignCenter':
    case 'alignRight': {
      const align: ColumnAlign = action === 'alignLeft' ? 'left' : action === 'alignCenter' ? 'center' : 'right'
      model.aligns[col] = align
      return applyModel(view, range, model, row, col, caretOutside)
    }
    case 'deleteTable': {
      migrateLayoutOnTableAction(rawSource, model, location, action)
      // 连同表格首行容器前缀与后面的换行一起清掉，免得留下孤立 `> ` 或空行壳
      const doc = view.state.doc
      const firstLine = doc.lineAt(range.from)
      const lead = firstLine.text.slice(0, range.from - firstLine.from)
      const deleteFrom = /^(?:[ \t]*> ?)*[ \t]*$/.test(lead) ? firstLine.from : range.from
      let to = range.to
      if (to < doc.length && doc.sliceString(to, to + 1) === '\n') to++
      view.dispatch({ changes: { from: deleteFrom, to, insert: '' }, userEvent: 'delete.selection' })
      return true
    }
    default:
      return false
  }
}

/** 末行追加一行空行。源码态（光标已在源码里）光标落进新格，方便接着打字。 */
function appendRow(view: EditorView, range: TableRange, location: CellLocation): void {
  runTableAction(view, range, location, 'insertRowBelow', false)
}

// ─── 右键菜单 ─────────────────────────────────────────────────────────────────

/**
 * 原生菜单是模态的：右键到点菜之间文档不会变，但菜单动作经主进程绕一圈回来，
 * 这期间谁都不敢保证。所以只记目标（右键时的表格区间 + 行列），动作回来时
 * 重新解析验证，对不上就放弃。
 */
interface TableMenuTarget {
  range: TableRange
  location: CellLocation
  source: string
}

let lastMenuTarget: TableMenuTarget | null = null
let tableMenuSink: ((request: TableMenuRequest) => void) | null = null

export function setTableMenuSink(sink: ((request: TableMenuRequest) => void) | null): void {
  tableMenuSink = sink
}

/** editor.ts 的 contextmenu 处理器调用：记下右键目标并请主进程弹菜单。 */
export function openTableContextMenu(range: TableRange, location: CellLocation, source = ''): void {
  lastMenuTarget = { range, location, source }
  const entry = rememberTableWidths && source ? sessionLayouts.get(tableWidthKey(source)) : undefined
  const request: TableMenuRequest = {
    range,
    location,
    canMoveRowUp: location.row > 1,
    canMoveRowDown: location.row < location.rowCount - 1,
    canMoveColLeft: location.col > 0,
    canMoveColRight: location.col < location.colCount - 1,
    canDeleteRow: location.rowCount > 1,
    canDeleteCol: location.colCount > 1,
    density: entry?.density ?? 'normal',
    valign: entry?.valign ?? 'middle',
    tableAlign: entry?.align ?? 'left',
    hasCustomLayout: Boolean(entry),
  }
  if (tableMenuSink) {
    tableMenuSink(request)
    return
  }
  void window.electronAPI?.showTableContextMenu({
    canMoveRowUp: request.canMoveRowUp,
    canMoveRowDown: request.canMoveRowDown,
    canMoveColLeft: request.canMoveColLeft,
    canMoveColRight: request.canMoveColRight,
    canDeleteRow: request.canDeleteRow,
    canDeleteCol: request.canDeleteCol,
    density: request.density,
    valign: request.valign,
    tableAlign: request.tableAlign,
    hasCustomLayout: request.hasCustomLayout,
  })
}

/** 主进程菜单动作回发后的执行入口（外壳 main.ts 接线）。 */
export function runTableMenuAction(view: EditorView, action: TableAction): boolean {
  const target = lastMenuTarget
  lastMenuTarget = null
  if (!target) return false
  // 重新按起点找表格并验证区间没变：菜单是模态的，通常原样命中；
  // 文档若真的变了（不该发生），宁可不动也别在错的地方下刀。
  const current = tableRangeAt(view.state, target.range.from)
  if (!current || current.from !== target.range.from || current.to !== target.range.to) return false
  const source = view.state.doc.sliceString(current.from, current.to)
  const model = parseTableModel(source)
  if (!model) return false
  if (isDisplayTableAction(action)) {
    return applyDisplayTableAction(view, current, source, model.aligns.length, action)
  }
  return runTableAction(view, current, target.location, action)
}

// ─── 键盘流：Tab / Shift+Tab / Enter / Shift+Enter ────────────────────────────

function moveToCell(view: EditorView, range: TableRange, row: number, col: number): void {
  const text = view.state.doc.sliceString(range.from, range.to)
  const pos = range.from + cellOffsetInText(text, row, col)
  view.dispatch({ selection: { anchor: pos }, scrollIntoView: true })
}

function tabInTable(view: EditorView, direction: 1 | -1): boolean {
  const pos = view.state.selection.main.to
  const range = tableRangeAt(view.state, pos)
  if (!range) return false
  const location = cellAt(view.state, range, pos)
  if (!location) return false
  let { row, col } = location
  col += direction
  if (col >= location.colCount) {
    if (row >= location.rowCount - 1) {
      appendRow(view, range, location) // 末格 Tab：Typora 的「顺手加一行」
      return true
    }
    row++
    col = 0
  } else if (col < 0) {
    if (row <= 0) return true // 表头第一格：留在原地，别把光标甩出表格
    row--
    col = location.colCount - 1
  }
  moveToCell(view, range, row, col)
  return true
}

function enterInTable(view: EditorView): boolean {
  const pos = view.state.selection.main.to
  const range = tableRangeAt(view.state, pos)
  if (!range) return false
  const location = cellAt(view.state, range, pos)
  if (!location) return false
  // Enter：下一行同列（末行则加行）。裸回车会把表格行拆成断行，那是最常见的误伤。
  if (location.row >= location.rowCount - 1) appendRow(view, range, location)
  else moveToCell(view, range, location.row + 1, location.col)
  return true
}

function softBreakInTable(view: EditorView): boolean {
  const pos = view.state.selection.main.to
  const range = tableRangeAt(view.state, pos)
  if (!range) return false
  // 格内换行 = <br>（GFM 表格行里放不下真换行）
  view.dispatch({ changes: { from: pos, insert: '<br>' }, selection: { anchor: pos + 4 }, userEvent: 'input' })
  return true
}

/** 装进编辑器的扩展。Prec.high：列表的 Tab 缩进在表格里必须让路。 */
export const tableInput = Prec.high(keymap.of([
  { key: 'Tab', run: (view) => tabInTable(view, 1) },
  { key: 'Shift-Tab', run: (view) => tabInTable(view, -1) },
  { key: 'Enter', run: (view) => enterInTable(view) },
  { key: 'Shift-Enter', run: (view) => softBreakInTable(view) },
]))

// ─── 渲染态单元格编辑（Typora 手感：点格子就地改，表格不退源码）──────────────
//
// 官方版「光标进表格 → 整块退源码」的判据是 isBlockActive；这里绕开它：点击格子
// 不再给 CodeMirror 落光标（editor.ts 的 mousedown 让路），而是把那个 <td> 变成
// contenteditable 就地编辑。缓冲区在编辑期间不动 → 装饰不重算 → 表格一直渲染。
// Tab/Enter 提交时把格子文本序列化回源码（一次可撤销事务，光标落在表外，
// 表格保持渲染），需要继续编辑下一格时用 pendingCellFocus 在重建后的 widget
// 上接着聚焦。真正的源码编辑还在：源码模式、或键盘把光标移进表格时走旧路。

interface CellEdit {
  view: EditorView
  table: HTMLTableElement
  from: number
  to: number
  row: number
  col: number
  td: HTMLTableCellElement
  base: string | null
  inlineMath: boolean
  looseEmphasis: boolean
  origSource: string
  revealKey: string
  composing: boolean
  updatingReveal: boolean
}

let cellEdit: CellEdit | null = null
let cellSelectionListenerInstalled = false
/** 要接着聚焦的格子（Tab/Enter 重建后 / 点击新格子）。sourceOffset 有值 = 按 mousedown 当场算出的源码偏移。 */
let pendingCellFocus: { view: EditorView; row: number; col: number; click?: { x: number; y: number }; sourceOffset?: number | null } | null = null

function tableCellAt(table: HTMLTableElement, row: number, col: number): HTMLTableCellElement | null {
  const tr = table.querySelectorAll('tr')[row]
  const td = tr?.children[col]
  return td instanceof HTMLTableCellElement ? td : null
}

/** 计算渲染态格子里某 DOM 落点在显示文字中的偏移，用于换算为显形后的源码偏移。 */
function displayOffsetAtPoint(td: HTMLElement, point: Range): number {
  let count = 0
  let done = false
  const walk = (node: Node): void => {
    if (done) return
    if (node === point.startContainer) {
      if (node.nodeType === Node.TEXT_NODE) {
        count += point.startOffset
        done = true
        return
      }
      const limit = Math.min(point.startOffset, node.childNodes.length)
      for (let i = 0; i < limit; i++) {
        walk(node.childNodes[i])
        if (done) return
      }
      done = true
      return
    }
    if (node.nodeType === Node.TEXT_NODE) {
      count += (node as CharacterData).data.length
      return
    }
    if (!(node instanceof Element)) return
    if (node.classList.contains('cm-md-col-resizer')) return
    if (
      node.tagName === 'IMG'
      || node.tagName === 'BR'
      || node.classList.contains('cm-md-math')
      || node.classList.contains('cm-md-html-inline')
    ) {
      if (node.contains(point.startContainer)) {
        done = true
        return
      }
      count += 1
      return
    }
    for (let c = node.firstChild; c; c = c.nextSibling) {
      walk(c)
      if (done) return
    }
  }
  walk(td)
  return count
}

/** 计算渲染态格子里某原子元素（如 `.cm-md-math`）在显示文字中的精确下标，避免 KaTeX 内层嵌套干扰 `caretRangeFromPoint`。 */
function displayOffsetOfElement(td: HTMLElement, target: Element): number {
  let count = 0
  let found = -1
  const walk = (node: Node): boolean => {
    if (node === target) {
      found = count
      return true
    }
    if (node.nodeType === Node.TEXT_NODE) {
      count += (node as CharacterData).data.length
      return false
    }
    if (!(node instanceof Element)) return false
    if (node.classList.contains('cm-md-col-resizer')) return false
    if (
      node.tagName === 'IMG'
      || node.tagName === 'BR'
      || node.classList.contains('cm-md-math')
      || node.classList.contains('cm-md-html-inline')
    ) {
      count += 1
      return false
    }
    for (let c = node.firstChild; c; c = c.nextSibling) {
      if (walk(c)) return true
    }
    return false
  }
  walk(td)
  return found
}

function currentCellMarks(edit: { view: EditorView; from: number; to: number; row: number; col: number }) {
  if (!Number.isFinite(edit.from) || !Number.isFinite(edit.to)) return []
  if (edit.from < 0 || edit.to > edit.view.state.doc.length || edit.from >= edit.to) return []
  const rawTable = edit.view.state.doc.sliceString(edit.from, edit.to)
  return cellSearchMarksAt(edit.view.state, edit.from, rawTable, edit.row, edit.col)
}

function rerenderCellReveal(
  edit: CellEdit,
  source: string,
  anchor: number,
  focus: number,
): void {
  const from = Math.min(anchor, focus)
  const to = Math.max(anchor, focus)
  const marks = source === edit.origSource ? currentCellMarks(edit) : []
  edit.updatingReveal = true
  try {
    const resizer = edit.td.querySelector(':scope > .cm-md-col-resizer')
    edit.revealKey = renderCellEditable(
      edit.td,
      source,
      edit.base,
      edit.inlineMath,
      edit.looseEmphasis,
      { from, to },
      marks,
    )
    if (resizer) edit.td.appendChild(resizer)
    placeSelectionAtSourceOffsets(edit.td, anchor, focus)
  } finally {
    edit.updatingReveal = false
  }
}

function onCellSelectionChange(): void {
  const edit = cellEdit
  if (!edit || edit.composing || edit.updatingReveal) return
  if (document.activeElement !== edit.td) return
  const info = editableCellSelectionToSource(edit.td)
  if (!info) return
  const nextKey = editableRevealKey(info.source, { from: info.from, to: info.to }, edit.inlineMath, edit.looseEmphasis)
  if (nextKey === edit.revealKey) return
  rerenderCellReveal(edit, info.source, info.anchor, info.focus)
}

function ensureCellSelectionListener(): void {
  if (cellSelectionListenerInstalled || typeof document === 'undefined') return
  cellSelectionListenerInstalled = true
  document.addEventListener('selectionchange', onCellSelectionChange)
}

function onCellCompositionStart(this: HTMLTableCellElement): void {
  if (cellEdit && cellEdit.td === this) cellEdit.composing = true
}

function onCellCompositionEnd(this: HTMLTableCellElement): void {
  if (cellEdit && cellEdit.td === this) {
    cellEdit.composing = false
    onCellSelectionChange()
  }
}

function sourceOffsetAtClick(td: HTMLElement, x: number, y: number): number | null {
  const oldMap = cellMapOf(td)
  if (!oldMap || oldMap.spans.length === 0) return null
  const mathEl = (document.elementFromPoint(x, y) as HTMLElement | null)?.closest<HTMLElement>('.cm-md-math')
  if (mathEl && td.contains(mathEl)) {
    const disp = displayOffsetOfElement(td, mathEl)
    const span = disp >= 0 && disp < oldMap.spans.length ? oldMap.spans[disp] : null
    if (span) {
      const rect = mathEl.getBoundingClientRect()
      const frac = rect.width > 0 ? Math.min(1, Math.max(0, (x - rect.left) / rect.width)) : 0
      return span[0] + Math.round(frac * (span[1] - span[0]))
    }
  }
  if (document.caretRangeFromPoint) {
    const point = document.caretRangeFromPoint(x, y)
    if (point && td.contains(point.startContainer)) {
      const disp = displayOffsetAtPoint(td, point)
      if (disp < oldMap.spans.length) return oldMap.spans[disp][0]
      return oldMap.spans[oldMap.spans.length - 1][1]
    }
  }
  return null
}

function focusCell(
  view: EditorView,
  table: HTMLTableElement,
  row: number,
  col: number,
  click?: { x: number; y: number },
  precomputedSourceOffset?: number | null,
): void {
  const td = tableCellAt(table, row, col)
  if (!td) return
  ensureCellSelectionListener()
  const from = Number(table.dataset.sourceFrom)
  const to = Number(table.dataset.sourceTo)
  const base = view.state.field(documentFileUrlField, false) ?? null
  const dialect = view.state.field(dialectField, false)
  const inlineMath = dialect?.inlineMath ?? true
  const looseEmphasis = dialect?.looseEmphasis ?? true

  let sourceOffset: number | null = precomputedSourceOffset !== undefined ? precomputedSourceOffset : null
  if (sourceOffset === null && click) {
    sourceOffset = sourceOffsetAtClick(td, click.x, click.y)
  }

  const validRange = Number.isFinite(from) && Number.isFinite(to) && from >= 0 && to <= view.state.doc.length && from < to
  const rawTableSource = validRange ? view.state.doc.sliceString(from, to) : ''
  const model = validRange ? parseTableModel(rawTableSource) : null
  const cellSource = model?.rows[row]?.[col]
  const effectiveOffset = sourceOffset !== null ? sourceOffset : (cellSource?.length ?? 0)
  const marks = validRange ? cellSearchMarksAt(view.state, from, rawTableSource, row, col) : []

  let revealKey = ''
  if (cellSource !== undefined) {
    const resizer = td.querySelector(':scope > .cm-md-col-resizer')
    revealKey = renderCellEditable(
      td,
      cellSource,
      base,
      inlineMath,
      looseEmphasis,
      { from: effectiveOffset, to: effectiveOffset },
      marks,
    )
    if (resizer) td.appendChild(resizer)
  }

  cellEdit = {
    view,
    table,
    from,
    to,
    row,
    col,
    td,
    base,
    inlineMath,
    looseEmphasis,
    origSource: cellSource ?? '',
    revealKey,
    composing: false,
    updatingReveal: true,
  }
  try {
    td.setAttribute('contenteditable', 'plaintext-only')
    td.classList.add('cm-md-cell-editing')
    if (!td.dataset.ctWired) {
      td.dataset.ctWired = '1'
      td.addEventListener('keydown', onCellKeydown)
      td.addEventListener('blur', onCellBlur)
      td.addEventListener('compositionstart', onCellCompositionStart)
      td.addEventListener('compositionend', onCellCompositionEnd)
    }
    td.focus()
    if (cellSource !== undefined && placeSelectionAtSourceOffsets(td, effectiveOffset, effectiveOffset)) {
      return
    }
    const sel = window.getSelection()
    if (click && document.caretRangeFromPoint) {
      const point = document.caretRangeFromPoint(click.x, click.y)
      if (point && td.contains(point.startContainer) && sel) {
        sel.removeAllRanges()
        sel.addRange(point)
        return
      }
    }
    // 默认光标放末尾（Tab/Enter 顺延的手感；表头格需落在列宽拖拽把手之前）
    const range = document.createRange()
    const resizerTail = td.querySelector(':scope > .cm-md-col-resizer')
    if (resizerTail) {
      range.setStartBefore(resizerTail)
      range.collapse(true)
    } else {
      range.selectNodeContents(td)
      range.collapse(false)
    }
    sel?.removeAllRanges()
    sel?.addRange(range)
  } finally {
    if (cellEdit && cellEdit.td === td) cellEdit.updatingReveal = false
  }
}

function onCellBlur(this: HTMLTableCellElement): void {
  // 只有「正在编辑的这格」失焦才结算；Tab 换格时旧的 blur 晚于 cellEdit 切换，跳过
  if (cellEdit && cellEdit.td === this) commitCellEdit(null)
}

export function commitCellEdit(next: { row: number; col: number } | null): void {
  const edit = cellEdit
  if (!edit) return
  cellEdit = null
  edit.td.removeAttribute('contenteditable')
  edit.td.classList.remove('cm-md-cell-editing')
  const wasRevealed = edit.td.dataset.ctRevealed === '1'
  const validRange = Number.isFinite(edit.from) && Number.isFinite(edit.to)
    && edit.from >= 0 && edit.to <= edit.view.state.doc.length && edit.from < edit.to
  const rawSource = validRange ? edit.view.state.doc.sliceString(edit.from, edit.to) : ''
  const model = validRange ? parseTableModel(rawSource) : null
  if (model && model.rows[edit.row]) {
    const before = model.rows[edit.row][edit.col]
    const text = commitCellSource(edit.td, before)
    delete edit.td.dataset.ctRevealed
    if (text !== null && text !== before) {
      model.rows[edit.row][edit.col] = text
      if (edit.row === 0) {
        const oldKey = tableWidthKey(rawSource)
        const nextHeader = serializeTableModel({ rows: [model.rows[0]], aligns: model.aligns })
        const newKey = tableWidthKey(nextHeader)
        migrateLayoutKey(oldKey, newKey)
      }
      if (next) pendingCellFocus = { view: edit.view, row: next.row, col: next.col }
      applyModel(edit.view, { from: edit.from, to: edit.to }, model, edit.row, edit.col)
      return // 重建后的 toDOM → applyPendingCellFocus（下一帧）接手
    }
    if (wasRevealed) {
      // 未改动任何字符：原地恢复干净的渲染态 DOM（收起显形的 Markdown 标记并保留查找高亮），不派发任何事务
      const resizer = edit.td.querySelector(':scope > .cm-md-col-resizer')
      const marks = cellSearchMarksAt(edit.view.state, edit.from, rawSource, edit.row, edit.col)
      edit.td.replaceChildren()
      renderCell(edit.td, before, edit.base, edit.inlineMath, edit.looseEmphasis, marks)
      if (resizer) edit.td.appendChild(resizer)
    }
  } else {
    delete edit.td.dataset.ctRevealed
  }
  // 文本没变：不重建，直接在现有 DOM 上跳（此刻不在 CM 更新里，同步聚焦是安全的）
  if (next) focusCell(edit.view, edit.table, next.row, next.col)
}

/** TableWidget.toDOM 重建完调用：接住 Tab/Enter 链上的下一格焦点。
 *
 * toDOM 发生在 CodeMirror 的更新事务**内部**，此刻绝不能动焦点——td.focus()
 * 会触发 focus 事件，处理器里的 view.dispatch 重入未完成的更新，CodeMirror
 * 直接抛「update is in progress」，整个绘制作废、表格消失。所以只记下位置，
 * 等下一帧在**已挂载**的表上聚焦。 */
let pendingFocusScheduled = false
export function applyPendingCellFocus(table: HTMLTableElement): void {
  const pending = pendingCellFocus
  if (!pending) return
  pendingCellFocus = null
  const from = Number(table.dataset.sourceFrom)
  if (!Number.isFinite(from) || pendingFocusScheduled) return
  pendingFocusScheduled = true
  requestAnimationFrame(() => {
    pendingFocusScheduled = false
    const mounted = document.querySelector(`.cm-md-table-widget[data-source-from="${from}"]`)
    if (mounted instanceof HTMLTableElement && mounted.isConnected) {
      focusCell(pending.view, mounted, pending.row, pending.col, pending.click, pending.sourceOffset)
    }
  })
}

function onCellKeydown(this: HTMLTableCellElement, event: KeyboardEvent): void {
  const edit = cellEdit
  if (!edit || edit.td !== this) return
  const rowCount = edit.table.querySelectorAll('tr').length
  const colCount = edit.table.querySelectorAll('tr')[0]?.children.length ?? edit.col + 1

  if (event.key === 'Escape') {
    event.preventDefault()
    event.stopPropagation()
    commitCellEdit(null)
    this.blur()
    return
  }
  if (event.key === 'Enter' && event.shiftKey) {
    // 格内换行写 <br>（GFM 表格行放不下真换行）
    event.preventDefault()
    event.stopPropagation()
    document.execCommand('insertText', false, '<br>')
    return
  }
  if (event.key === 'Tab' || (event.key === 'Enter' && !event.shiftKey)) {
    event.preventDefault()
    event.stopPropagation()
    const forward = event.key === 'Tab' && event.shiftKey ? -1 : 1
    if (forward === -1) {
      // Shift+Tab：上一格；表头第一格原地不动
      if (edit.col > 0) commitCellEdit({ row: edit.row, col: edit.col - 1 })
      else if (edit.row > 0) {
        const prevRowCols = edit.table.querySelectorAll('tr')[edit.row - 1]?.children.length ?? colCount
        commitCellEdit({ row: edit.row - 1, col: prevRowCols - 1 })
      }
      return
    }
    const nextCell =
      edit.col + 1 < colCount ? { row: edit.row, col: edit.col + 1 }
      : edit.row + 1 < rowCount ? { row: edit.row + 1, col: 0 }
      : null
    if (nextCell) {
      commitCellEdit(nextCell)
      return
    }
    // 末格 Tab/Enter：追加一行，焦点进新行同列（表格保持渲染）
    const appendCol = event.key === 'Enter' ? edit.col : 0
    commitCellEdit(null)
    const range = tableRangeAt(edit.view.state, edit.from)
    if (range) {
      pendingCellFocus = { view: edit.view, row: edit.row + 1, col: appendCol }
      runTableAction(edit.view, range, { row: edit.row, col: edit.col, rowCount, colCount }, 'insertRowBelow')
    }
  }
}

/**
 * editor.ts 的表格 mousedown 调用：点到的格子就地进入编辑。
 * 返回 'new' = 进入了新格子（调用方需 preventDefault，焦点由这里接管）；
 * 'same' = 点的正是编辑中的格子（**不要** preventDefault，浏览器原生光标
 *          放置正是我们要的——之前的 bug 就是无条件 preventDefault 把
 *          同格二次点击挡死了，光标永远停在下第一次的位置）；
 * false = 不是格子（比如拖列宽的把手），调用方走旧逻辑。
 */
export function beginCellEdit(view: EditorView, widget: HTMLElement, e: MouseEvent): 'new' | 'same' | false {
  const target = e.target as HTMLElement
  if (target.closest('.cm-md-col-resizer')) return false
  const rowEl = target.closest('tr')
  const cellEl = target.closest('th, td')
  if (!rowEl || !cellEl) return false
  const from = Number(widget.dataset.sourceFrom)
  const to = Number(widget.dataset.sourceTo)
  if (!Number.isFinite(from) || !Number.isFinite(to)) return false
  if (!parseTableModel(view.state.doc.sliceString(from, to))) return false
  const rowIndex = [...widget.querySelectorAll('tr')].indexOf(rowEl)
  const colIndex = [...rowEl.children].indexOf(cellEl)
  if (rowIndex < 0 || colIndex < 0) return false
  const table = widget as HTMLTableElement

  // 已在编辑这一格：若点击的是未显形的行内公式，按横向比例落位并立即显形；否则交给浏览器原生摆光标
  if (cellEdit && cellEdit.td === cellEl && cellEl instanceof HTMLElement) {
    const mathEl = target.closest<HTMLElement>('.cm-md-math[data-src-from]')
    if (mathEl && cellEl.contains(mathEl)) {
      const mFrom = Number(mathEl.dataset.srcFrom)
      const mTo = Number(mathEl.dataset.srcTo)
      if (Number.isFinite(mFrom) && Number.isFinite(mTo) && mTo > mFrom) {
        const rect = mathEl.getBoundingClientRect()
        const frac = rect.width > 0 ? Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width)) : 0.5
        const targetOffset = Math.min(mTo, mFrom + Math.round(frac * (mTo - mFrom)))
        const info = editableCellSelectionToSource(cellEl)
        const source = info?.source ?? cellEdit.origSource
        rerenderCellReveal(cellEdit, source, targetOffset, targetOffset)
        return 'new'
      }
    }
    return 'same'
  }

  // 先在 mousedown 当场算出目标格内的源码偏移（前格收起标记可能改变列宽，下一帧再查 coordinates 会偏移！）
  const targetTd = cellEl instanceof HTMLTableCellElement ? cellEl : null
  const precomputedOffset = targetTd ? sourceOffsetAtClick(targetTd, e.clientX, e.clientY) : null
  pendingCellFocus = { view, row: rowIndex, col: colIndex, click: { x: e.clientX, y: e.clientY }, sourceOffset: precomputedOffset }
  commitCellEdit(null)
  if (!cellEdit) applyPendingCellFocus(table)
  return 'new'
}

// ─── 插入表格（网格选择器）───────────────────────────────────────────────────

/** 生成 r 行（含表头）c 列的空表源码。 */
function tableSource(rows: number, cols: number): string {
  const model: TableModel = {
    rows: Array.from({ length: Math.max(2, rows) }, () => Array.from({ length: Math.max(1, cols) }, () => '')),
    aligns: Array.from({ length: Math.max(1, cols) }, () => 'default' as ColumnAlign),
  }
  return serializeTableModel(model)
}

/**
 * 在光标处插一张空表。表格必须是独立块：光标在段落中间时先起新块，
 * 前一行非空时补一个空行（否则表格行会被当成段落的续行吃掉）。
 */
export function insertTable(view: EditorView, rows: number, cols: number): void {
  const cursor = view.state.selection.main.to
  const line = view.state.doc.lineAt(cursor)
  const prev = line.number > 1 ? view.state.doc.line(line.number - 1) : null
  let prefix = ''
  if (line.text.trim() !== '') prefix = '\n\n'
  else if (prev && prev.text.trim() !== '') prefix = '\n'
  const text = prefix + tableSource(rows, cols) + '\n'
  const insertAt = line.to
  // 光标放进表头第一格
  const cursorAt = insertAt + prefix.length + 2
  view.dispatch({
    changes: { from: insertAt, to: insertAt, insert: text },
    selection: { anchor: cursorAt },
    scrollIntoView: true,
    userEvent: 'input',
  })
  view.focus()
}

let pickerEscHandler: ((event: KeyboardEvent) => void) | null = null

function closeTablePicker(): void {
  const existing = document.getElementById('colamd-table-picker')
  if (!existing) return
  if (pickerEscHandler) {
    document.removeEventListener('keydown', pickerEscHandler, true)
    pickerEscHandler = null
  }
  existing.remove()
}

/** Typora 式悬浮网格：拖选 行×列，点击落表。Esc / 点外面取消。 */
export function openTablePicker(view: EditorView): void {
  closeTablePicker()
  const zh = isChineseRenderer()
  const MAX_ROWS = 10
  const MAX_COLS = 8

  const overlay = document.createElement('div')
  overlay.className = 'math-modal-overlay colamd-table-picker-overlay'
  overlay.id = 'colamd-table-picker'
  const modal = document.createElement('div')
  modal.className = 'math-modal colamd-table-picker'
  const label = document.createElement('div')
  label.className = 'colamd-table-picker-label'
  label.textContent = zh ? '插入表格' : 'Insert table'
  const grid = document.createElement('div')
  grid.className = 'colamd-table-picker-grid'
  const cells: HTMLElement[] = []
  for (let r = 1; r <= MAX_ROWS; r++) {
    for (let c = 1; c <= MAX_COLS; c++) {
      const cell = document.createElement('div')
      cell.className = 'colamd-table-picker-cell'
      cell.dataset.row = String(r)
      cell.dataset.col = String(c)
      cell.addEventListener('mouseenter', () => highlight(r, c))
      cell.addEventListener('click', () => {
        closeTablePicker()
        insertTable(view, r, c)
      })
      grid.appendChild(cell)
      cells.push(cell)
    }
  }
  const hint = document.createElement('div')
  hint.className = 'colamd-table-picker-hint'
  hint.textContent = zh ? '拖选行 × 列（第一行为表头）' : 'Drag over rows × cols (first row is the header)'

  function highlight(row: number, col: number): void {
    for (const cell of cells) {
      cell.classList.toggle('active', Number(cell.dataset.row) <= row && Number(cell.dataset.col) <= col)
    }
    label.textContent = zh ? `${row} 行 × ${col} 列` : `${row} × ${col}`
  }

  const close = (event?: MouseEvent): void => {
    if (event && event.target !== overlay) return
    closeTablePicker()
  }
  overlay.addEventListener('mousedown', close)
  pickerEscHandler = (event: KeyboardEvent): void => {
    if (event.key !== 'Escape') return
    event.stopPropagation()
    closeTablePicker()
  }
  document.addEventListener('keydown', pickerEscHandler, true)

  modal.append(label, grid, hint)
  overlay.appendChild(modal)
  document.body.appendChild(overlay)
  highlight(2, 2)
}

function isChineseRenderer(): boolean {
  return navigator.language.toLowerCase().startsWith('zh')
}

// ─── 表格渲染尺寸与样式（仅软件内渲染 + session/sidecar 持久化）──────────────

const MIN_COL_PCT = 5
const MIN_COL_PX = 48
const MIN_ROW_PX = 24
const MAX_ROW_PX = 480
const MIN_TABLE_PCT = 25
const BORDER_HIT_PX = 4
const EDITING_BORDER_HIT_PX = 3

/** contentKey → 表格渲染态布局（列宽 / 行高 / 表宽 / 密度 / 对齐）。不触碰 md 文件。 */
const sessionLayouts = new Map<string, TableLayoutEntry>()
let widthsDirty = false
/** 布局属于哪个文档。换文档前先按**旧**路径落盘，避免记到新文档头上。 */
let widthsDocPath: string | null = null
/** 偏好设置 → 表格 → 记住表格列宽与样式。关掉后不再加载/套用/落盘 sidecar。 */
let rememberTableWidths = true
/** 最近挂载过 TableWidget 的视图：用于异步读盘或切换设置后回填已渲染表格并 requestMeasure。 */
let lastAttachedView: EditorView | null = null

export function setRememberTableWidths(on: boolean): void {
  const prev = rememberTableWidths
  rememberTableWidths = on
  if (!on) {
    sessionLayouts.clear()
    reapplyMountedTableLayouts()
    return
  }
  if (!prev && widthsDocPath) {
    loadTableWidthsFor(widthsDocPath)
  }
}

/** 表格的稳定键：按未对齐的纯表头格内容 + 列数算哈希。
 * 改单元格正文导致整表重对齐空格时，key 依然稳定不丢列宽/行高。 */
export function tableWidthKey(source: string): string {
  const firstLine = stripTableLinePrefix(source.split('\n', 1)[0] ?? '').trim()
  const cells = splitRow(firstLine)
  const normalized = cells.join('\u0000')
  let hash = 5381
  for (let i = 0; i < normalized.length; i++) hash = ((hash << 5) + hash + normalized.charCodeAt(i)) | 0
  return `${(hash >>> 0).toString(36)}:${cells.length}`
}

function normalizeColPercents(values: number[]): number[] {
  const clamped = values.map((v) => (Number.isFinite(v) ? Math.max(MIN_COL_PCT, v) : 100 / Math.max(1, values.length)))
  const total = clamped.reduce((sum, v) => sum + v, 0) || 1
  return clamped.map((v) => Math.round((v / total) * 1000) / 10)
}

function sanitizeLayoutEntry(raw: unknown): TableLayoutEntry | null {
  if (Array.isArray(raw)) {
    if (raw.length === 0 || !raw.every((v) => typeof v === 'number' && Number.isFinite(v))) return null
    return { cols: normalizeColPercents(raw) }
  }
  if (!raw || typeof raw !== 'object') return null
  const src = raw as Record<string, unknown>
  const out: TableLayoutEntry = {}

  if (Array.isArray(src.cols) && src.cols.length > 0 && src.cols.every((v) => typeof v === 'number' && Number.isFinite(v))) {
    out.cols = normalizeColPercents(src.cols as number[])
  }
  if (src.rows && typeof src.rows === 'object' && !Array.isArray(src.rows)) {
    const rows: Record<string, number> = {}
    for (const [k, v] of Object.entries(src.rows as Record<string, unknown>)) {
      if (/^\d+$/.test(k) && typeof v === 'number' && Number.isFinite(v)) {
        rows[k] = Math.round(Math.min(MAX_ROW_PX, Math.max(MIN_ROW_PX, v)))
      }
    }
    if (Object.keys(rows).length > 0) out.rows = rows
  }
  if (typeof src.tableWidth === 'number' && Number.isFinite(src.tableWidth)) {
    const clamped = Math.round(Math.min(100, Math.max(MIN_TABLE_PCT, src.tableWidth)) * 10) / 10
    if (clamped < 99.5) out.tableWidth = clamped
  }
  if (src.density === 'compact' || src.density === 'normal' || src.density === 'relaxed') {
    if (src.density !== 'normal') out.density = src.density
  }
  if (src.valign === 'top' || src.valign === 'middle' || src.valign === 'bottom') {
    if (src.valign !== 'middle') out.valign = src.valign
  }
  if (src.align === 'left' || src.align === 'center' || src.align === 'right') {
    if (src.align !== 'left') out.align = src.align
  }

  return Object.keys(out).length > 0 ? out : null
}

function serializeLayoutsForDisk(): Record<string, TableLayoutValue> {
  const result: Record<string, TableLayoutValue> = {}
  for (const [key, entry] of sessionLayouts.entries()) {
    const clean = sanitizeLayoutEntry(entry)
    if (clean) result[key] = clean
  }
  return result
}

export function widthsForKey(key: string): number[] | undefined {
  return sessionLayouts.get(key)?.cols
}

function getLayout(key: string): TableLayoutEntry | undefined {
  return sessionLayouts.get(key)
}

function saveLayout(key: string, entry: TableLayoutEntry | null): void {
  const clean = entry ? sanitizeLayoutEntry(entry) : null
  if (clean) sessionLayouts.set(key, clean)
  else sessionLayouts.delete(key)
  if (!rememberTableWidths) return
  widthsDirty = true
  scheduleWidthsPersist()
}

function updateLayout(key: string, mutator: (draft: TableLayoutEntry) => void): TableLayoutEntry | null {
  const current = sessionLayouts.get(key)
  const draft: TableLayoutEntry = {
    ...(current ?? {}),
    ...(current?.cols ? { cols: [...current.cols] } : {}),
    ...(current?.rows ? { rows: { ...current.rows } } : {}),
  }
  mutator(draft)
  const clean = sanitizeLayoutEntry(draft)
  saveLayout(key, clean)
  return clean
}

function migrateLayoutKey(oldKey: string, newKey: string): void {
  if (!oldKey || !newKey || oldKey === newKey) return
  const existing = sessionLayouts.get(oldKey)
  if (!existing) return
  sessionLayouts.delete(oldKey)
  sessionLayouts.set(newKey, existing)
  if (rememberTableWidths) {
    widthsDirty = true
    scheduleWidthsPersist()
  }
}

function migrateLayoutOnTableAction(
  oldSource: string,
  newModel: TableModel,
  location: CellLocation,
  action: TableAction,
): void {
  const oldKey = tableWidthKey(oldSource)
  const existing = sessionLayouts.get(oldKey)
  if (!existing) return

  if (action === 'deleteTable') {
    saveLayout(oldKey, null)
    return
  }

  const nextEntry: TableLayoutEntry = {
    ...existing,
    ...(existing.cols ? { cols: [...existing.cols] } : {}),
    ...(existing.rows ? { rows: { ...existing.rows } } : {}),
  }

  if (nextEntry.rows) {
    const shifted: Record<string, number> = {}
    if (action === 'insertRowAbove' || action === 'insertRowBelow') {
      const insertAt = action === 'insertRowAbove' ? location.row : location.row + 1
      for (const [k, h] of Object.entries(nextEntry.rows)) {
        const idx = Number(k)
        shifted[String(idx >= insertAt ? idx + 1 : idx)] = h
      }
      nextEntry.rows = shifted
    } else if (action === 'deleteRow') {
      for (const [k, h] of Object.entries(nextEntry.rows)) {
        const idx = Number(k)
        if (idx === location.row) continue
        shifted[String(idx > location.row ? idx - 1 : idx)] = h
      }
      nextEntry.rows = shifted
    } else if (action === 'moveRowUp' && location.row > 1) {
      const a = nextEntry.rows[String(location.row)]
      const b = nextEntry.rows[String(location.row - 1)]
      if (b !== undefined) nextEntry.rows[String(location.row)] = b
      else delete nextEntry.rows[String(location.row)]
      if (a !== undefined) nextEntry.rows[String(location.row - 1)] = a
      else delete nextEntry.rows[String(location.row - 1)]
    } else if (action === 'moveRowDown' && location.row < location.rowCount - 1) {
      const a = nextEntry.rows[String(location.row)]
      const b = nextEntry.rows[String(location.row + 1)]
      if (b !== undefined) nextEntry.rows[String(location.row)] = b
      else delete nextEntry.rows[String(location.row)]
      if (a !== undefined) nextEntry.rows[String(location.row + 1)] = a
      else delete nextEntry.rows[String(location.row + 1)]
    }
  }

  if (nextEntry.cols) {
    if (action === 'insertColLeft' || action === 'insertColRight') {
      const insertAt = action === 'insertColLeft' ? location.col : location.col + 1
      const fresh = 100 / Math.max(1, newModel.aligns.length)
      nextEntry.cols.splice(insertAt, 0, fresh)
      nextEntry.cols = normalizeColPercents(nextEntry.cols)
    } else if (action === 'deleteCol') {
      if (location.col >= 0 && location.col < nextEntry.cols.length) {
        nextEntry.cols.splice(location.col, 1)
        nextEntry.cols = nextEntry.cols.length > 0 ? normalizeColPercents(nextEntry.cols) : undefined
      }
    } else if (action === 'moveColLeft' && location.col > 0 && location.col < nextEntry.cols.length) {
      ;[nextEntry.cols[location.col - 1], nextEntry.cols[location.col]] = [
        nextEntry.cols[location.col],
        nextEntry.cols[location.col - 1],
      ]
    } else if (action === 'moveColRight' && location.col < nextEntry.cols.length - 1) {
      ;[nextEntry.cols[location.col + 1], nextEntry.cols[location.col]] = [
        nextEntry.cols[location.col],
        nextEntry.cols[location.col + 1],
      ]
    }
  }

  const nextHeader = serializeTableModel({ rows: [newModel.rows[0]], aligns: newModel.aligns })
  const newKey = tableWidthKey(nextHeader)
  if (newKey !== oldKey) sessionLayouts.delete(oldKey)
  saveLayout(newKey, nextEntry)
}

let persistTimer: ReturnType<typeof setTimeout> | null = null
function scheduleWidthsPersist(): void {
  if (persistTimer) clearTimeout(persistTimer)
  persistTimer = setTimeout(() => {
    persistTimer = null
    if (!widthsDirty) return
    widthsDirty = false
    void window.electronAPI?.saveTableWidths(widthsDocPath, serializeLayoutsForDisk())
  }, 800)
}

/** 换文档时由外壳调用：先把旧文档的宽度落盘，再装载新文档的存档。 */
export function loadTableWidthsFor(path: string | null): void {
  flushWidths()
  widthsDocPath = path
  if (!rememberTableWidths || !path || !window.electronAPI?.getTableWidths) {
    sessionLayouts.clear()
    reapplyMountedTableLayouts()
    return
  }
  void window.electronAPI.getTableWidths(path).then((stored) => {
    // 装载期间用户可能又切了文档：只认还停在同一个文档时的结果
    if (widthsDocPath !== path) return
    sessionLayouts.clear()
    for (const [key, raw] of Object.entries(stored ?? {})) {
      const clean = sanitizeLayoutEntry(raw)
      if (clean) sessionLayouts.set(key, clean)
    }
    reapplyMountedTableLayouts()
  })
}

function flushWidths(): void {
  if (persistTimer) {
    clearTimeout(persistTimer)
    persistTimer = null
  }
  if (!widthsDirty) return
  widthsDirty = false
  void window.electronAPI?.saveTableWidths(widthsDocPath, serializeLayoutsForDisk())
}

function applyRowHeight(tr: HTMLTableRowElement, heightPx: number | null): void {
  if (heightPx === null || !Number.isFinite(heightPx)) {
    tr.style.removeProperty('height')
    tr.style.removeProperty('--cm-row-pad-y')
    tr.style.removeProperty('--cm-row-line-height')
    delete tr.dataset.ctRowHeight
    return
  }
  const clamped = Math.round(Math.min(MAX_ROW_PX, Math.max(MIN_ROW_PX, heightPx)))
  tr.style.height = `${clamped}px`
  tr.dataset.ctRowHeight = String(clamped)
  // 当目标行高小于默认行高（~42px）时，同步收紧单元格上下内边距与行高，使其可真实压矮至 24px
  if (clamped < 42) {
    const lineH = Math.max(16, Math.min(26, clamped - 6))
    const padY = Math.max(1, Math.floor((clamped - lineH - 2) / 2))
    tr.style.setProperty('--cm-row-pad-y', `${padY}px`)
    tr.style.setProperty('--cm-row-line-height', `${lineH}px`)
  } else {
    tr.style.removeProperty('--cm-row-pad-y')
    tr.style.removeProperty('--cm-row-line-height')
  }
}

function ensureColgroup(table: HTMLTableElement, colCount: number): HTMLTableColElement[] {
  let colgroup = table.querySelector('colgroup')
  if (!colgroup) {
    colgroup = document.createElement('colgroup')
    table.insertBefore(colgroup, table.firstChild)
  }
  while (colgroup.children.length < colCount) colgroup.appendChild(document.createElement('col'))
  while (colgroup.children.length > colCount) colgroup.lastElementChild?.remove()
  return Array.from(colgroup.children) as HTMLTableColElement[]
}

function applyTableLayout(table: HTMLTableElement, colCount: number, entry?: TableLayoutEntry | null): void {
  const cols = ensureColgroup(table, colCount)
  const hasCols = Boolean(entry?.cols && entry.cols.length === colCount)
  table.classList.toggle('cm-md-table-cols-sized', hasCols)
  if (hasCols && entry?.cols) {
    entry.cols.forEach((pct, c) => { cols[c].style.width = `${pct}%` })
  } else {
    cols.forEach((col) => { col.style.removeProperty('width') })
  }

  if (entry?.tableWidth && entry.tableWidth < 99.5) {
    table.style.width = `${entry.tableWidth}%`
  } else {
    table.style.removeProperty('width')
  }

  const trs = Array.from(table.querySelectorAll('tr'))
  trs.forEach((tr, rowIndex) => {
    const h = entry?.rows?.[String(rowIndex)]
    applyRowHeight(tr, typeof h === 'number' ? h : null)
  })

  table.classList.toggle('cm-md-table-density-compact', entry?.density === 'compact')
  table.classList.toggle('cm-md-table-density-normal', entry?.density === 'normal')
  table.classList.toggle('cm-md-table-density-relaxed', entry?.density === 'relaxed')

  table.classList.toggle('cm-md-table-valign-top', entry?.valign === 'top')
  table.classList.toggle('cm-md-table-valign-middle', entry?.valign === 'middle')
  table.classList.toggle('cm-md-table-valign-bottom', entry?.valign === 'bottom')

  table.classList.toggle('cm-md-table-align-left', entry?.align === 'left')
  table.classList.toggle('cm-md-table-align-center', entry?.align === 'center')
  table.classList.toggle('cm-md-table-align-right', entry?.align === 'right')
}

function reapplyMountedTableLayouts(): void {
  const tables = document.querySelectorAll<HTMLTableElement>('#editor .cm-md-table-widget[data-ct-table-key]')
  for (const table of tables) {
    const key = table.dataset.ctTableKey
    const colCount = Number(table.dataset.ctColCount)
    if (!key || !Number.isFinite(colCount) || colCount <= 0) continue
    const entry = rememberTableWidths ? getLayout(key) : undefined
    applyTableLayout(table, colCount, entry)
  }
  lastAttachedView && remeasureView(lastAttachedView)
}

function isDisplayTableAction(action: TableAction): boolean {
  return action.startsWith('display')
}

function applyDisplayTableAction(
  view: EditorView,
  range: TableRange,
  source: string,
  colCount: number,
  action: TableAction,
): boolean {
  const key = tableWidthKey(source)
  let nextEntry: TableLayoutEntry | null = null
  if (action === 'displayResetLayout') {
    saveLayout(key, null)
    nextEntry = null
  } else {
    nextEntry = updateLayout(key, (draft) => {
      switch (action) {
        case 'displayDensityCompact': draft.density = 'compact'; break
        case 'displayDensityNormal': delete draft.density; break
        case 'displayDensityRelaxed': draft.density = 'relaxed'; break
        case 'displayVAlignTop': draft.valign = 'top'; break
        case 'displayVAlignMiddle': delete draft.valign; break
        case 'displayVAlignBottom': draft.valign = 'bottom'; break
        case 'displayTableAlignLeft': delete draft.align; break
        case 'displayTableAlignCenter': draft.align = 'center'; break
        case 'displayTableAlignRight': draft.align = 'right'; break
        case 'displayEqualizeCols':
          draft.cols = normalizeColPercents(Array.from({ length: colCount }, () => 100 / Math.max(1, colCount)))
          break
      }
    })
  }
  const mounted = document.querySelector<HTMLTableElement>(`.cm-md-table-widget[data-source-from="${range.from}"]`)
  if (mounted) applyTableLayout(mounted, colCount, nextEntry)
  remeasureView(view)
  return true
}

// ─── 实时拖拽辅助线与 HUD（外部浮层，不进表格 DOM）────────────────────────

let guideEl: HTMLDivElement | null = null
let hudEl: HTMLDivElement | null = null
let activeDragStop: (() => void) | null = null
const scrollHooked = new WeakSet<Element>()

function ensureOverlayNodes(): { guide: HTMLDivElement; hud: HTMLDivElement } {
  if (!guideEl || !guideEl.isConnected) {
    guideEl = document.createElement('div')
    guideEl.className = 'cm-md-table-resize-guide'
    guideEl.style.display = 'none'
    document.body.appendChild(guideEl)
  }
  if (!hudEl || !hudEl.isConnected) {
    hudEl = document.createElement('div')
    hudEl.className = 'cm-md-table-resize-hud'
    hudEl.style.display = 'none'
    document.body.appendChild(hudEl)
  }
  return { guide: guideEl, hud: hudEl }
}

function showVerticalGuide(x: number, top: number, height: number, active: boolean): void {
  const { guide } = ensureOverlayNodes()
  guide.classList.toggle('active', active)
  guide.classList.remove('horizontal')
  guide.style.display = 'block'
  guide.style.left = `${Math.round(x) - 1}px`
  guide.style.top = `${Math.round(top)}px`
  guide.style.width = '2px'
  guide.style.height = `${Math.max(12, Math.round(height))}px`
}

function showHorizontalGuide(y: number, left: number, width: number, active: boolean): void {
  const { guide } = ensureOverlayNodes()
  guide.classList.toggle('active', active)
  guide.classList.add('horizontal')
  guide.style.display = 'block'
  guide.style.left = `${Math.round(left)}px`
  guide.style.top = `${Math.round(y) - 1}px`
  guide.style.width = `${Math.max(12, Math.round(width))}px`
  guide.style.height = '2px'
}

function showHud(text: string, clientX: number, clientY: number): void {
  const { hud } = ensureOverlayNodes()
  hud.textContent = text
  hud.style.display = 'block'
  const left = Math.min(window.innerWidth - 110, Math.max(8, clientX + 14))
  const top = Math.max(8, clientY - 30)
  hud.style.left = `${Math.round(left)}px`
  hud.style.top = `${Math.round(top)}px`
}

function hideOverlays(): void {
  if (guideEl) {
    guideEl.style.display = 'none'
    guideEl.classList.remove('active', 'horizontal')
  }
  if (hudEl) {
    hudEl.style.display = 'none'
  }
}

type BorderHit =
  | { kind: 'col'; colIndex: number; lineX: number }
  | { kind: 'table-width'; colIndex: number; lineX: number }
  | { kind: 'row'; rowIndex: number; lineY: number }

function hitTestTableBorder(table: HTMLTableElement, event: MouseEvent): BorderHit | null {
  const target = event.target as HTMLElement | null
  if (!target) return null
  const colCount = Number(table.dataset.ctColCount) || table.querySelectorAll('thead th').length
  if (colCount <= 0) return null

  const resizer = target.closest('.cm-md-col-resizer') as HTMLElement | null
  if (resizer && table.contains(resizer)) {
    const colIndex = Number(resizer.dataset.col)
    if (!Number.isFinite(colIndex) || colIndex < 0 || colIndex >= colCount) return null
    const th = resizer.closest('th')
    const lineX = th ? th.getBoundingClientRect().right : event.clientX
    return colIndex === colCount - 1
      ? { kind: 'table-width', colIndex, lineX }
      : { kind: 'col', colIndex, lineX }
  }

  const cell = target.closest('th, td') as HTMLTableCellElement | null
  const tr = cell?.closest('tr') as HTMLTableRowElement | null
  const trs = Array.from(table.querySelectorAll('tr'))
  if (cell && tr && table.contains(cell)) {
    const rowIndex = trs.indexOf(tr)
    const colIndex = Array.from(tr.children).indexOf(cell)
    if (rowIndex >= 0 && colIndex >= 0) {
      const isEditing = cell.getAttribute('contenteditable') !== null
      const tol = isEditing ? EDITING_BORDER_HIT_PX : BORDER_HIT_PX
      const cellRect = cell.getBoundingClientRect()
      const rowRect = tr.getBoundingClientRect()

      // 优先检测列分隔与末列右缘，再检测行底缘/上缘（禁止首列左缘与首行上缘误触格内点击）
      if (Math.abs(event.clientX - cellRect.right) <= tol) {
        return colIndex === colCount - 1
          ? { kind: 'table-width', colIndex, lineX: cellRect.right }
          : { kind: 'col', colIndex, lineX: cellRect.right }
      }
      if (!isEditing && colIndex > 0 && Math.abs(event.clientX - cellRect.left) <= tol) {
        return { kind: 'col', colIndex: colIndex - 1, lineX: cellRect.left }
      }
      if (Math.abs(event.clientY - rowRect.bottom) <= tol) {
        return { kind: 'row', rowIndex, lineY: rowRect.bottom }
      }
      if (!isEditing && rowIndex > 0 && Math.abs(event.clientY - rowRect.top) <= tol) {
        const prevRow = trs[rowIndex - 1]
        return { kind: 'row', rowIndex: rowIndex - 1, lineY: prevRow.getBoundingClientRect().bottom }
      }
      return null
    }
  }

  // 兜底：点到 <table> 自身外框/padding 边缘（例如最后一行底边框下沿或末列右外缘）时按几何坐标命中
  const tableRect = table.getBoundingClientRect()
  if (event.clientY >= tableRect.top - BORDER_HIT_PX && event.clientY <= tableRect.bottom + BORDER_HIT_PX) {
    const ths = Array.from(table.querySelectorAll<HTMLTableCellElement>('thead th'))
    for (let c = 0; c < ths.length; c++) {
      const rx = ths[c].getBoundingClientRect().right
      if (Math.abs(event.clientX - rx) <= BORDER_HIT_PX) {
        return c === colCount - 1
          ? { kind: 'table-width', colIndex: c, lineX: rx }
          : { kind: 'col', colIndex: c, lineX: rx }
      }
    }
  }
  if (event.clientX >= tableRect.left - BORDER_HIT_PX && event.clientX <= tableRect.right + BORDER_HIT_PX) {
    for (let r = 0; r < trs.length; r++) {
      const by = trs[r].getBoundingClientRect().bottom
      if (Math.abs(event.clientY - by) <= BORDER_HIT_PX) {
        return { kind: 'row', rowIndex: r, lineY: by }
      }
    }
  }
  return null
}

/**
 * editor.ts 捕获阶段 mousedown 入口：命中表格把手或单元格边框时接管双击重置 / 实时拖拽。
 * 返回 true 表示事件已消费（不进格内编辑也不退回表格源码）。
 */
export function beginTableResize(view: EditorView, widget: HTMLElement, event: MouseEvent): boolean {
  if (!(widget instanceof HTMLTableElement)) return false
  const hit = hitTestTableBorder(widget, event)
  if (!hit) return false
  event.preventDefault()
  event.stopPropagation()

  const key = widget.dataset.ctTableKey
  const colCount = Number(widget.dataset.ctColCount) || widget.querySelectorAll('thead th').length
  if (!key || colCount <= 0) return false

  // 双击边框 / 把手：还原对应维度的默认排版（列宽 / 表宽 / 该行行高）
  if (event.detail === 2) {
    const nextEntry = updateLayout(key, (draft) => {
      if (hit.kind === 'col') delete draft.cols
      else if (hit.kind === 'table-width') delete draft.tableWidth
      else if (draft.rows) {
        delete draft.rows[String(hit.rowIndex)]
        if (Object.keys(draft.rows).length === 0) delete draft.rows
      }
    })
    applyTableLayout(widget, colCount, nextEntry)
    hideOverlays()
    remeasureView(view)
    return true
  }

  activeDragStop?.()
  const cols = ensureColgroup(widget, colCount)
  const snapshot = sanitizeLayoutEntry(getLayout(key) ?? {})
  const tableRect = widget.getBoundingClientRect()

  if (hit.kind === 'col') {
    const ths = Array.from(widget.querySelectorAll<HTMLTableCellElement>('thead th'))
    const measured = ths.map((th) => th.getBoundingClientRect().width)
    const tableW = Math.max(1, tableRect.width)
    const startCols = (snapshot?.cols && snapshot.cols.length === colCount)
      ? [...snapshot.cols]
      : normalizeColPercents(measured.map((w) => (w / tableW) * 100))

    // 锁定实时精确百分比
    widget.classList.add('cm-md-table-cols-sized')
    startCols.forEach((pct, i) => { cols[i].style.width = `${pct}%` })

    const minPct = Math.max(MIN_COL_PCT, (MIN_COL_PX / tableW) * 100)
    const idx = hit.colIndex
    const pairSum = startCols[idx] + startCols[idx + 1]
    document.body.classList.add('cm-md-table-resizing', 'cm-md-table-resizing-col')
    showVerticalGuide(hit.lineX, tableRect.top, tableRect.height, true)

    let latestCols = [...startCols]
    const onMove = (ev: MouseEvent): void => {
      const deltaPct = ((ev.clientX - event.clientX) / tableW) * 100
      const maxLeft = Math.max(minPct, pairSum - minPct)
      const leftPct = Math.min(maxLeft, Math.max(minPct, startCols[idx] + deltaPct))
      const rightPct = Math.max(minPct, pairSum - leftPct)
      latestCols = [...startCols]
      latestCols[idx] = Math.round(leftPct * 10) / 10
      latestCols[idx + 1] = Math.round(rightPct * 10) / 10
      latestCols.forEach((pct, i) => { cols[i].style.width = `${pct}%` })

      const curTh = ths[idx]
      const curRect = curTh ? curTh.getBoundingClientRect() : widget.getBoundingClientRect()
      showVerticalGuide(curRect.right, curRect.top, widget.getBoundingClientRect().height, true)
      showHud(`${Math.round(curRect.width)}px (${latestCols[idx].toFixed(1)}%)`, ev.clientX, ev.clientY)
    }

    const cleanup = (commit: boolean): void => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
      window.removeEventListener('keydown', onKey, true)
      window.removeEventListener('blur', onBlur)
      activeDragStop = null
      document.body.classList.remove('cm-md-table-resizing', 'cm-md-table-resizing-col')
      hideOverlays()
      if (commit) {
        const finalCols = normalizeColPercents(latestCols)
        const nextEntry = updateLayout(key, (draft) => { draft.cols = finalCols })
        applyTableLayout(widget, colCount, nextEntry)
      } else {
        applyTableLayout(widget, colCount, snapshot)
      }
      remeasureView(view)
    }
    const onUp = (): void => cleanup(true)
    const onBlur = (): void => cleanup(true)
    const onKey = (ev: KeyboardEvent): void => {
      if (ev.key !== 'Escape') return
      ev.preventDefault()
      ev.stopPropagation()
      cleanup(false)
    }
    activeDragStop = () => cleanup(false)
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
    window.addEventListener('keydown', onKey, true)
    window.addEventListener('blur', onBlur)
    return true
  }

  if (hit.kind === 'table-width') {
    const parent = widget.parentElement
    const parentStyle = parent ? getComputedStyle(parent) : null
    const padX = parentStyle
      ? (Number.parseFloat(parentStyle.paddingLeft) || 0) + (Number.parseFloat(parentStyle.paddingRight) || 0)
      : 0
    const containerW = Math.max(1, (parent?.clientWidth || tableRect.width) - padX)
    const startPct = snapshot?.tableWidth ?? Math.min(100, (tableRect.width / containerW) * 100)
    const alignFactor = snapshot?.align === 'center' ? 2 : 1
    const minPct = Math.min(95, Math.max(MIN_TABLE_PCT, ((colCount * MIN_COL_PX) / containerW) * 100))
    document.body.classList.add('cm-md-table-resizing', 'cm-md-table-resizing-col')
    showVerticalGuide(tableRect.right, tableRect.top, tableRect.height, true)

    let latestPct = startPct
    const onMove = (ev: MouseEvent): void => {
      const deltaPct = (((ev.clientX - event.clientX) * alignFactor) / containerW) * 100
      let nextPct = Math.min(100, Math.max(minPct, startPct + deltaPct))
      if (nextPct >= 99.5) nextPct = 100
      latestPct = Math.round(nextPct * 10) / 10
      if (latestPct >= 99.5) widget.style.removeProperty('width')
      else widget.style.width = `${latestPct}%`

      const curRect = widget.getBoundingClientRect()
      showVerticalGuide(curRect.right, curRect.top, curRect.height, true)
      showHud(`${Math.round(curRect.width)}px (${Math.round(latestPct)}%)`, ev.clientX, ev.clientY)
    }

    const cleanup = (commit: boolean): void => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
      window.removeEventListener('keydown', onKey, true)
      window.removeEventListener('blur', onBlur)
      activeDragStop = null
      document.body.classList.remove('cm-md-table-resizing', 'cm-md-table-resizing-col')
      hideOverlays()
      if (commit) {
        const nextEntry = updateLayout(key, (draft) => {
          if (latestPct >= 99.5) delete draft.tableWidth
          else draft.tableWidth = latestPct
        })
        applyTableLayout(widget, colCount, nextEntry)
      } else {
        applyTableLayout(widget, colCount, snapshot)
      }
      remeasureView(view)
    }
    const onUp = (): void => cleanup(true)
    const onBlur = (): void => cleanup(true)
    const onKey = (ev: KeyboardEvent): void => {
      if (ev.key !== 'Escape') return
      ev.preventDefault()
      ev.stopPropagation()
      cleanup(false)
    }
    activeDragStop = () => cleanup(false)
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
    window.addEventListener('keydown', onKey, true)
    window.addEventListener('blur', onBlur)
    return true
  }

  // 行高实时拖拽
  const trs = Array.from(widget.querySelectorAll('tr'))
  const targetTr = trs[hit.rowIndex]
  if (!targetTr) return false
  const startHeight = Math.round(targetTr.getBoundingClientRect().height)
  document.body.classList.add('cm-md-table-resizing', 'cm-md-table-resizing-row')
  showHorizontalGuide(targetTr.getBoundingClientRect().bottom, tableRect.left, tableRect.width, true)

  let latestHeight = startHeight
  let measureRaf = 0
  const scheduleMeasure = (): void => {
    if (measureRaf) return
    measureRaf = requestAnimationFrame(() => {
      measureRaf = 0
      remeasureView(view)
    })
  }
  const onMove = (ev: MouseEvent): void => {
    const nextH = Math.round(Math.min(MAX_ROW_PX, Math.max(MIN_ROW_PX, startHeight + (ev.clientY - event.clientY))))
    latestHeight = nextH
    applyRowHeight(targetTr, nextH)
    const r = targetTr.getBoundingClientRect()
    const tRect = widget.getBoundingClientRect()
    showHorizontalGuide(r.bottom, tRect.left, tRect.width, true)
    showHud(`${Math.round(r.height)}px`, ev.clientX, ev.clientY)
    scheduleMeasure()
  }

  const cleanup = (commit: boolean): void => {
    window.removeEventListener('mousemove', onMove)
    window.removeEventListener('mouseup', onUp)
    window.removeEventListener('keydown', onKey, true)
    window.removeEventListener('blur', onBlur)
    if (measureRaf) {
      cancelAnimationFrame(measureRaf)
      measureRaf = 0
    }
    activeDragStop = null
    document.body.classList.remove('cm-md-table-resizing', 'cm-md-table-resizing-row')
    hideOverlays()
    if (commit) {
      const nextEntry = updateLayout(key, (draft) => {
        draft.rows = { ...(draft.rows ?? {}), [String(hit.rowIndex)]: latestHeight }
      })
      applyTableLayout(widget, colCount, nextEntry)
    } else {
      applyTableLayout(widget, colCount, snapshot)
    }
    view.requestMeasure()
  }
  const onUp = (): void => cleanup(true)
  const onBlur = (): void => cleanup(true)
  const onKey = (ev: KeyboardEvent): void => {
    if (ev.key !== 'Escape') return
    ev.preventDefault()
    ev.stopPropagation()
    cleanup(false)
  }
  activeDragStop = () => cleanup(false)
  window.addEventListener('mousemove', onMove)
  window.addEventListener('mouseup', onUp)
  window.addEventListener('keydown', onKey, true)
  window.addEventListener('blur', onBlur)
  return true
}

/**
 * 给渲染好的表格装上列宽/行高/表宽与外观样式，并在表头挂拖拽把手与边框 hover 反馈。
 * 由 live-preview 的 TableWidget.toDOM 调用。
 */
export function attachColumnResize(table: HTMLTableElement, source: string, view?: EditorView): void {
  if (view) {
    lastAttachedView = view
    if (!scrollHooked.has(view.scrollDOM)) {
      scrollHooked.add(view.scrollDOM)
      view.scrollDOM.addEventListener('scroll', () => {
        if (!activeDragStop) hideOverlays()
      }, { passive: true })
    }
  }

  const key = tableWidthKey(source)
  const model = parseTableModel(source)
  const colCount = model?.aligns.length ?? 0
  if (colCount === 0) return

  table.dataset.ctTableKey = key
  table.dataset.ctColCount = String(colCount)

  const headerCells = Array.from(table.querySelectorAll('thead th'))
  headerCells.forEach((th, index) => {
    const handle = document.createElement('div')
    handle.className = 'cm-md-col-resizer'
    handle.contentEditable = 'false'
    handle.dataset.col = String(index)
    th.appendChild(handle)
  })

  const saved = rememberTableWidths ? getLayout(key) : undefined
  applyTableLayout(table, colCount, saved)

  table.addEventListener('mousemove', (event) => {
    if (activeDragStop) return
    const hit = hitTestTableBorder(table, event)
    if (!hit) {
      table.style.removeProperty('cursor')
      hideOverlays()
      return
    }
    const tableRect = table.getBoundingClientRect()
    if (hit.kind === 'row') {
      table.style.cursor = 'row-resize'
      showHorizontalGuide(hit.lineY, tableRect.left, tableRect.width, false)
    } else {
      table.style.cursor = 'col-resize'
      showVerticalGuide(hit.lineX, tableRect.top, tableRect.height, false)
    }
  })

  table.addEventListener('mouseleave', () => {
    if (activeDragStop) return
    table.style.removeProperty('cursor')
    hideOverlays()
  })
}
