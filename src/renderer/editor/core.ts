// 编辑器核心：源码缓冲区是唯一真相。
//
// 这个文件取代了原来的 milkdown/ProseMirror 核心。设计原则见
// docs/editor-architecture.md，一句话：**缓冲区里存的就是文件的字节，渲染是叠在
// 它上面的一层装饰。** 保存时把缓冲区原样写回，不做任何序列化。
//
// 由此得到一条可以在 CI 里断言的纪律：用户没改过的字节，保存时不变。
//
// 这一层需要 DOM（EditorView 要做布局测量）。不依赖 DOM 的那一半在 state.ts 里，
// 验收脚本直接消费那一半，所以保真的证明不需要真实浏览器。

import { EditorState, RangeSet } from '@codemirror/state'
import { EditorView, drawSelection, dropCursor, highlightSpecialChars, rectangularSelection, crosshairCursor, Decoration } from '@codemirror/view'
import { syntaxTree } from '@codemirror/language'
import { undo, redo } from '@codemirror/commands'
import { livePreview, setEditorFocus, setMeasureHost } from './live-preview'
import { listInput } from './list-input'
import { searchHighlightField, searchStateField } from './search-highlight'
import { stateExtensions, editableCompartment, bodyStart } from './state'
import { imageInputHandlers, setImageViewHost } from './image-input'
import { tableInput } from './table-ops'
import { editorTheme } from './source-theme'
import { cursorColors } from './cursor-colors'

export interface EditorOptions {
  /** 初始文本。就是文件的字节。 */
  doc?: string
  /** 文档变化时回调，参数是当前完整文本（按需提供，避免每次按键触发全篇 doc.toString()）。 */
  onChange?: (markdown: string) => void
  /** 文档变化时轻量回调，不提前生成整篇字符串。 */
  onDocChanged?: () => void
  /** 是否可编辑（放映幻灯片时会锁住）。 */
  editable?: boolean
}

/** 编辑器对外句柄。外壳只认这个，不认 CodeMirror。 */export interface EditorHandle {
  /** 当前缓冲区内容，即文件应有的字节。 */
  getText(): string
  /** 用新文本替换整个文档（换文件、外部改动）。会清空撤销栈。 */
  setText(text: string, clearHistory?: boolean): void
  /** 把光标放到文档末尾的下一行（追加内容用）。 */
  appendText(text: string): void
  /** 聚焦。 */
  focus(): void
  /** 设置是否可编辑。 */
  setEditable(editable: boolean): void
  /** 撤销 / 重做。 */
  undo(): void
  redo(): void
  /** 拿到底层 view（装饰层、搜索面板需要）。 */
  getView(): EditorView
  /** 销毁。 */
  destroy(): void
}

let handle: EditorHandle | null = null

export function getEditorHandle(): EditorHandle | null {
  return handle
}

/**
 * 任务项的方框（`[ ]` / `[x]`）当作原子区间。
 *
 * 它被换成了一个 checkbox widget，但替换本身不拦光标：不声明的话光标能停在两个方框
 * 之间那一格里，看不见自己在哪，按左右键要一格一格试（#164）。声明成原子区间后，
 * 左右键一次跨过整个复选框。
 *
 * 范围从语法树上取，所以只覆盖眼下已经解析过的那一段；远处的任务项滚过去、被解析
 * 之后才变成原子，而光标本来也去不了没解析的地方，这个精度够用。
 */
let lastAtomicTree: unknown = null
let lastAtomicVpFrom = -1
let lastAtomicVpTo = -1
let lastAtomicSelFrom = -1
let lastAtomicSelTo = -1
let lastAtomicResult: RangeSet<Decoration> = Decoration.none

const taskMarkerAtomicRanges = EditorView.atomicRanges.of((view) => {
  const state = view.state
  const tree = syntaxTree(state)
  const vp = view.viewport
  const sel = state.selection.main
  if (
    tree === lastAtomicTree
    && vp.from === lastAtomicVpFrom
    && vp.to === lastAtomicVpTo
    && sel.from === lastAtomicSelFrom
    && sel.to === lastAtomicSelTo
  ) {
    return lastAtomicResult
  }
  const doc = state.doc
  const ranges: { from: number; to: number }[] = []
  const collectIn = (from: number, to: number): void => {
    tree.iterate({
      from,
      to,
      enter: (node) => {
        if (node.name !== 'TaskMarker') return
        const line = doc.lineAt(node.from)
        const prefix = doc.sliceString(line.from, node.from)
        const quoteLen = /^(?:[ \t]*> ?)+/.exec(prefix)?.[0].length ?? 0
        const listPart = prefix.slice(quoteLen)
        const markFrom = /^[ \t]*(?:[-*+]|\d+[.)])[ \t]+$/.test(listPart) ? line.from + quoteLen : node.from
        const trailing = doc.sliceString(node.to, Math.min(node.to + 1, line.to)) === ' ' ? node.to + 1 : node.to
        ranges.push({ from: markFrom, to: trailing })
      },
    })
  }
  collectIn(vp.from, vp.to)
  if (sel.from < vp.from || sel.to > vp.to) {
    const l1 = doc.lineAt(sel.from).from
    const l2 = doc.lineAt(sel.to).to
    collectIn(l1, l2)
  }
  lastAtomicTree = tree
  lastAtomicVpFrom = vp.from
  lastAtomicVpTo = vp.to
  lastAtomicSelFrom = sel.from
  lastAtomicSelTo = sel.to
  lastAtomicResult = ranges.length === 0
    ? Decoration.none
    : RangeSet.of(ranges.map((r) => ATOMIC_MARK.range(r.from, r.to)), true)
  return lastAtomicResult
})

const ATOMIC_MARK = Decoration.replace({})

export function createEditorCore(parent: HTMLElement, options: EditorOptions = {}): EditorHandle {
  const changeListener = options.onChange
  const docChangedListener = options.onDocChanged

  const extension = [
    // 状态层：语言、高亮、撤销栈、缩进、快捷键（无 DOM，可进 harness）
    stateExtensions(),
    // 以下是 view 层：选区绘制、拖放光标、特殊字符、主题
    drawSelection(),
    cursorColors,
    // 自动换行。CodeMirror 默认**不换行**，长行会横向滚动；markdown 正文必须换行。
    EditorView.lineWrapping,
    dropCursor(),
    highlightSpecialChars(),
    rectangularSelection(),
    crosshairCursor(),
    editorTheme,
    // 装饰层：把源码画成所见即所得。它只画不写，所以装在这里不会影响
    // 「没改过的字节不许变」这条纪律。
    livePreview,
    // 焦点变化要重算装饰：光标处的标记只在编辑器有焦点时披露（见 live-preview 的 revealEnabled）。
    // 用 DOM 事件而不是 EditorView.focusChangeEffect，是因为后者在创建时就已带焦点的编辑器上
    // 不会触发；下面创建完 view 之后补了一次初始值。
    EditorView.domEventHandlers({
      focus: (_event, view) => {
        if (view.dom.isConnected) view.dispatch({ effects: setEditorFocus.of(true) })
        return false
      },
      blur: (_event, view) => {
        if (view.dom.isConnected) view.dispatch({ effects: setEditorFocus.of(false) })
        return false
      },
      // ColaMD CT：粘贴 / 拖拽图片在编辑器这一层接管（见 image-input.ts）
      paste: imageInputHandlers.paste,
      drop: imageInputHandlers.drop,
    }),
    // 回车续列表。这是编辑器的输入手感，与渲染无关，所以单独一个模块。
    listInput,
    // ColaMD CT：表格里的 Tab/Enter/Shift+Enter（见 table-ops.ts）
    tableInput,
    // 检索高亮。面板靠 effect 改它，而 effect 得有 StateField 接住；
    // 不装这一条，检索面板会以为高亮画上了，实际什么也没发生。
    searchHighlightField,
    // ColaMD CT：匹配的位置本身（表格 widget / 公式块据此在自己的 DOM 里画高亮、
    // 或退回源码）。不装这一条，面板派发的 setSearchState 没人接，静默什么都不做。
    searchStateField,
    // 任务项的复选框是一个 replace widget，但没声明成原子区间时，光标能停在
    // `[ ]` 两个方框之间那一格里：左右键要一格一格挪过去，停在里面打字又把
    // `- [ ]` 敲成 `- [x]` 之类的残骸（#164）。声明成原子区间后，光标一次跨过它。
    taskMarkerAtomicRanges,
    editableCompartment.of(EditorView.editable.of(options.editable ?? true)),
    // 文档变化的唯一出口：把变更通知外壳
    EditorView.updateListener.of((update) => {
      if (update.docChanged) {
        if (changeListener) changeListener(update.state.doc.toString())
        if (docChangedListener) docChangedListener()
      }
    }),
  ]

  const view = new EditorView({
    state: EditorState.create({ doc: options.doc ?? '', extensions: extension }),
    parent,
  })
  // 异步画完的图会改块高，widget 拿不到 view，由这里记一份（见 live-preview 的 remeasureAfterDraw）
  setMeasureHost(view)
  // ColaMD CT：图片上传完成后要替换占位符，同样需要一份 view
  setImageViewHost(view)

  // 创建时就已经带焦点的编辑器不会触发 focus 事件（它一直是焦点），这里补一次初始值。
  // 不做这一步，用户一打开文件就打字，标记却不会显形。
  if (view.hasFocus) view.dispatch({ effects: setEditorFocus.of(true) })

  const api: EditorHandle = {
    getText: () => view.state.doc.toString(),

    setText(text: string, clearHistory = false): void {
      if (view.state.doc.toString() === text) return
      // 换文件时必须把撤销栈清掉，否则撤销会跨文档串味。光标也要落到正文开头：
      // 属性区是收起来的，停在它里面敲出来的字会看不见（见 state.ts 的 bodyStart）。
      const next = clearHistory
        ? EditorState.create({ doc: text, selection: { anchor: bodyStart(text) }, extensions: extension })
        : view.state.update({ changes: { from: 0, to: view.state.doc.length, insert: text } }).state
      view.setState(next)
      // 重建 state 会重置 editorFocusField，若编辑器当前已有焦点必须立即同步回去，否则光标披露失效
      if (clearHistory && view.hasFocus) view.dispatch({ effects: setEditorFocus.of(true) })
    },

    appendText(text: string): void {
      const end = view.state.doc.length
      const needsBreak = end > 0 && view.state.doc.sliceString(end - 1, end) !== '\n'
      view.dispatch({
        changes: { from: end, insert: (needsBreak ? '\n' : '') + text },
        selection: { anchor: end + (needsBreak ? 1 : 0) + text.length },
      })
      view.focus()
    },

    focus: () => view.focus(),
    setEditable(editable: boolean): void {
      view.dispatch({ effects: editableCompartment.reconfigure(EditorView.editable.of(editable)) })
    },
    undo: () => { undo(view) },
    redo: () => { redo(view) },
    getView: () => view,
    destroy(): void {
      setMeasureHost(null)
      setImageViewHost(null)
      view.destroy()
      handle = null
    },
  }

  handle = api
  return api
}
