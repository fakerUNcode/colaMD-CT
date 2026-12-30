// 检索面板：编辑器侧的高亮与滚动。
//
// 核心换成 CodeMirror 之后，这里的两件事跟着换：
//   1. 高亮从 ProseMirror 的 DecorationSet 换成 CM6 的 Decoration
//   2. 改写从 transaction 换成 changes
// 源码模式那条路仍走 textarea，不受影响。
//
// 高亮的 StateField 在 search-highlight.ts：它要装进编辑器扩展，从这里定义会绕成
// core → search-panel → editor → core 的循环依赖。

import { Decoration, EditorView, type DecorationSet } from '@codemirror/view'
import { RangeSetBuilder, type StateEffect } from '@codemirror/state'
import { forceParsing, syntaxTree } from '@codemirror/language'
import { getEditorView } from './editor'
import { setSearchHighlight, moveSearchCurrent, setSearchState, SEARCH_MATCH_DECO, SEARCH_CURRENT_DECO, type SearchMatch } from './search-highlight'
import { getUiLanguage, type UiLanguage } from '../ui-language'

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * 不区分大小写地找出全部匹配（互不重叠），位置以 UTF-16 码元计（与 CodeMirror 一致）。
 *
 * 直接在原文上找。以前是「整篇 toLowerCase() 再数下标」——个别字符小写之后长度会变
 * （İ → i̇，两个码元），从那一处往后所有匹配的位置都偏了，替换就替到错的地方。
 * 不重叠：重叠的匹配（在 aaa 里找 aa）画高亮没问题，但「全部替换」会生成互相
 * 重叠的改动，CodeMirror 直接报错。
 */
export function findSearchMatches(text: string, query: string): SearchMatch[] {
  const matches: SearchMatch[] = []
  const pattern = new RegExp(escapeRegExp(query), 'gi')
  let match: RegExpExecArray | null
  while ((match = pattern.exec(text)) !== null) {
    matches.push({ from: match.index, to: match.index + match[0].length })
    if (match[0].length === 0) pattern.lastIndex++
  }
  return matches
}

export class SearchPanel {
  private container: HTMLDivElement
  private input: HTMLInputElement
  private replaceInput: HTMLInputElement
  private countEl: HTMLSpanElement
  private replaceRow: HTMLDivElement
  private replaceButton: HTMLButtonElement
  private replaceAllButton: HTMLButtonElement
  private prevButton: HTMLButtonElement
  private nextButton: HTMLButtonElement
  private closeButton: HTMLButtonElement
  private matches: SearchMatch[] = []
  private currentIndex = -1
  private visible = false
  private replacing = false
  private refreshTimer: ReturnType<typeof setTimeout> | null = null

  constructor() {
    this.container = document.createElement('div')
    this.container.className = 'search-panel'
    this.container.style.display = 'none'

    this.input = document.createElement('input')
    this.input.type = 'text'
    this.input.placeholder = 'Search...'
    this.input.className = 'search-input'

    this.countEl = document.createElement('span')
    this.countEl.className = 'search-count'

    this.replaceRow = document.createElement('div')
    this.replaceRow.className = 'search-replace-row'
    this.replaceInput = document.createElement('input')
    this.replaceInput.type = 'text'
    this.replaceInput.placeholder = 'Replace...'
    this.replaceInput.className = 'search-input search-replace-input'
    const replaceBtn = this.btn('替换', 'search-action', () => this.replaceCurrent())
    const replaceAllBtn = this.btn('全部替换', 'search-action', () => this.replaceAll())
    this.replaceButton = replaceBtn
    this.replaceAllButton = replaceAllBtn
    this.replaceRow.append(this.replaceInput, replaceBtn, replaceAllBtn)

    const prevBtn = this.btn('\u2039', 'search-btn', () => this.prev())
    const nextBtn = this.btn('\u203A', 'search-btn', () => this.next())
    const closeBtn = this.btn('\u00D7', 'search-btn search-close', () => this.hide())
    this.prevButton = prevBtn
    this.nextButton = nextBtn
    this.closeButton = closeBtn

    this.container.append(this.input, this.countEl, prevBtn, nextBtn, closeBtn, this.replaceRow)

    this.input.addEventListener('input', () => this.search())
    this.input.addEventListener('keydown', (e) => {
      // F3 / Ctrl+G（±Shift）在面板里也要能跳：容器的 keydown 会把非 Escape 键
      // stopPropagation，document 层那套兜底（main.ts）到不了这里
      if (e.key === 'F3' && !e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault()
        if (e.shiftKey) this.prev()
        else this.next()
        return
      }
      if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === 'g') {
        e.preventDefault()
        if (e.shiftKey) this.prev()
        else this.next()
        return
      }
      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
        e.preventDefault()
        this.replaceAll()
      } else if (e.key === 'Enter') {
        e.preventDefault()
        if (e.shiftKey) this.prev()
        else this.next()
      }
    })

    this.replaceInput.addEventListener('keydown', (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
        e.preventDefault()
        this.replaceAll()
      } else if (e.key === 'Enter') {
        e.preventDefault()
        this.replaceCurrent()
      }
    })

    this.container.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        this.hide()
      } else {
        e.stopPropagation()
      }
    })

    document.addEventListener(
      'keydown',
      (e) => {
        if (this.visible && e.key === 'Escape') {
          e.preventDefault()
          e.stopPropagation()
          this.hide()
        }
      },
      true
    )

    document.body.appendChild(this.container)
    this.setLanguage(getUiLanguage())
  }

  setLanguage(language: UiLanguage): void {
    const zh = language === 'zh'
    this.input.placeholder = zh ? '查找' : 'Find'
    this.replaceInput.placeholder = zh ? '替换为' : 'Replace with'
    this.replaceButton.textContent = zh ? '替换' : 'Replace'
    this.replaceAllButton.textContent = zh ? '全部替换' : 'Replace All'
    this.prevButton.title = zh ? '上一个' : 'Previous'
    this.nextButton.title = zh ? '下一个' : 'Next'
    this.closeButton.title = zh ? '关闭' : 'Close'
  }

  show(): void {
    this.container.style.display = 'grid'
    this.visible = true
    this.input.focus()
    this.input.select()
    if (this.input.value) this.search()
  }

  /** 菜单 / F3 / Ctrl+G 的入口：面板没开就先开（有查询词时定位首个匹配），开着就跳下一个。 */
  findNext(): void {
    if (!this.visible) this.show()
    else this.next()
  }

  /** 同上，跳上一个。 */
  findPrev(): void {
    if (!this.visible) this.show()
    else this.prev()
  }

  /** 替换入口（Ctrl+H / 菜单）：打开面板并聚焦替换框。 */
  showReplace(): void {
    this.show()
    this.replaceInput.focus()
    this.replaceInput.select()
  }

  isVisible(): boolean {
    return this.visible
  }

  /** 文档改动或切换源码/渲染模式后重新计算匹配与高亮，不夺焦点、默认不滚动。 */
  refresh(scroll = false): void {
    if (!this.visible || this.replacing) return
    if (this.refreshTimer) {
      clearTimeout(this.refreshTimer)
      this.refreshTimer = null
    }
    const query = this.input.value
    const sourceEditor = this.getSourceEditor()
    if (sourceEditor) {
      this.clearDecorations()
      this.matches = query ? findSearchMatches(sourceEditor.value, query) : []
      this.currentIndex = this.matches.length > 0
        ? Math.min(Math.max(0, this.currentIndex), this.matches.length - 1)
        : -1
      this.updateCount()
      return
    }
    const view = getEditorView()
    if (!view) return
    const prevFrom = this.matches[this.currentIndex]?.from ?? -1
    if (!query) {
      this.matches = []
      this.currentIndex = -1
      this.clearDecorations()
      this.updateCount()
      return
    }
    this.matches = findSearchMatches(view.state.doc.toString(), query)
    if (this.matches.length === 0) {
      this.currentIndex = -1
      this.clearDecorations()
      this.updateCount()
      return
    }
    if (prevFrom >= 0) {
      let best = 0
      let bestDist = Infinity
      for (let i = 0; i < this.matches.length; i++) {
        const dist = Math.abs(this.matches[i].from - prevFrom)
        if (dist < bestDist) {
          bestDist = dist
          best = i
        }
      }
      this.currentIndex = best
    } else {
      this.currentIndex = 0
    }
    this.highlight(view, scroll)
    this.updateCount()
  }

  scheduleRefresh(): void {
    if (!this.visible || this.replacing) return
    if (this.refreshTimer) clearTimeout(this.refreshTimer)
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = null
      this.refresh(false)
    }, 30)
  }

  /** 切换文档/标签页时清空搜索状态与高亮并隐藏面板，不主动抢焦点。 */
  resetForDocumentSwitch(): void {
    if (this.refreshTimer) {
      clearTimeout(this.refreshTimer)
      this.refreshTimer = null
    }
    this.container.style.display = 'none'
    this.visible = false
    this.clearDecorations()
    this.matches = []
    this.currentIndex = -1
    this.countEl.textContent = ''
  }

  hide(): void {
    if (this.refreshTimer) {
      clearTimeout(this.refreshTimer)
      this.refreshTimer = null
    }
    this.container.style.display = 'none'
    this.visible = false
    this.clearDecorations()
    this.matches = []
    this.currentIndex = -1
    this.countEl.textContent = ''
    const sourceEditor = this.getSourceEditor()
    if (sourceEditor) {
      sourceEditor.focus()
      return
    }
    const view = getEditorView()
    if (view) view.focus()
  }

  private replaceCurrent(): void {
    if (this.currentIndex < 0 || this.currentIndex >= this.matches.length) return
    const sourceEditor = this.getSourceEditor()
    const replacement = this.replaceInput.value
    this.replacing = true
    try {
      if (sourceEditor) {
        const match = this.matches[this.currentIndex]
        sourceEditor.setRangeText(replacement, match.from, match.to, 'select')
        sourceEditor.dispatchEvent(new Event('input', { bubbles: true }))
        this.searchSourceEditor(this.input.value, sourceEditor)
        return
      }
      const view = getEditorView()
      if (!view) return
      const match = this.matches[this.currentIndex]
      view.dispatch({ changes: { from: match.from, to: match.to, insert: replacement } })
      this.search()
    } finally {
      this.replacing = false
    }
  }

  private replaceAll(): void {
    const query = this.input.value
    if (!query || this.matches.length === 0) return
    const sourceEditor = this.getSourceEditor()
    const replacement = this.replaceInput.value
    this.replacing = true
    try {
      if (sourceEditor) {
        sourceEditor.value = sourceEditor.value.replace(new RegExp(escapeRegExp(query), 'gi'), () => replacement)
        sourceEditor.dispatchEvent(new Event('input', { bubbles: true }))
        this.searchSourceEditor(query, sourceEditor)
        return
      }
      const view = getEditorView()
      if (!view) return
      // 从后往前替，前面的改动就不会挪动后面匹配项的偏移量
      const changes = this.matches
        .slice()
        .sort((a, b) => b.from - a.from)
        .map((match) => ({ from: match.from, to: match.to, insert: replacement }))
      view.dispatch({ changes })
      this.search()
    } finally {
      this.replacing = false
    }
  }
  private btn(text: string, className: string, onClick: () => void): HTMLButtonElement {
    const button = document.createElement('button')
    button.textContent = text
    button.className = className
    button.addEventListener('click', onClick)
    return button
  }

  private search(): void {
    const query = this.input.value
    const sourceEditor = this.getSourceEditor()
    if (sourceEditor) {
      this.searchSourceEditor(query, sourceEditor)
      return
    }

    const view = getEditorView()
    if (!view) return

    this.matches = []
    this.currentIndex = -1

    if (!query) {
      this.clearDecorations()
      this.updateCount()
      return
    }

    this.matches = findSearchMatches(view.state.doc.toString(), query)

    if (this.matches.length > 0) {
      this.currentIndex = 0
      this.highlight(view, true)
    } else {
      this.clearDecorations()
    }
    this.updateCount()
  }

  private getSourceEditor(): HTMLTextAreaElement | null {
    const sourceEditor = document.getElementById('source-editor') as HTMLTextAreaElement | null
    return sourceEditor?.classList.contains('visible') ? sourceEditor : null
  }

  private searchSourceEditor(query: string, sourceEditor: HTMLTextAreaElement): void {
    this.clearDecorations()
    this.matches = []
    this.currentIndex = -1

    if (!query) {
      this.updateCount()
      return
    }

    this.matches = findSearchMatches(sourceEditor.value, query)

    if (this.matches.length > 0) {
      this.currentIndex = 0
      this.selectSourceMatch(sourceEditor)
    }
    this.updateCount()
  }

  /**
   * 画高亮，顺便把当前匹配项滚进视野。
   *
   * 滚动交给 CM6 自己的 scrollIntoView，不要自己算：正文滚在 `.cm-scroller` 上，
   * 而 `#editor` 早就不动了（换内核时漏改，2026-10-03 报的「按下一个不跳」）。
   * 另外远处的匹配项还没渲染进 DOM，`coordsAtPos()` 会返回 null，自己算等于直接放弃；
   * CM6 这条路会先把目标行纳入视口再滚，因此不受渲染范围限制。
   *
   * 匹配的位置同时交给渲染层（setSearchState）：表格 widget 在单元格里自己画高亮，
   * 公式 / 图 / HTML 块命中时退回源码——标记装饰只对页面上真实存在的文字有用，
   * 而这些块里的文字是被 widget 换掉了的。
   */
  private highlight(view: NonNullable<ReturnType<typeof getEditorView>>, scroll = false): void {
    const current = this.matches[this.currentIndex]
    const treeLen = syntaxTree(view.state).length
    const targetTo = current ? current.to : 0
    if (targetTo > treeLen || view.viewport.to > treeLen) {
      forceParsing(view, Math.min(view.state.doc.length, Math.max(view.viewport.to, targetTo + 4096)), 120)
    }
    const builder = new RangeSetBuilder<Decoration>()
    for (let index = 0; index < this.matches.length; index++) {
      const match = this.matches[index]
      builder.add(match.from, match.to, index === this.currentIndex ? SEARCH_CURRENT_DECO : SEARCH_MATCH_DECO)
    }
    const effects: StateEffect<unknown>[] = [
      setSearchHighlight.of(builder.finish()),
      setSearchState.of({ matches: this.matches, current: this.currentIndex }),
    ]
    if (scroll && current) effects.push(EditorView.scrollIntoView(current.from, { y: 'center' }))
    view.dispatch({ effects })
  }

  private stepHighlight(
    view: NonNullable<ReturnType<typeof getEditorView>>,
    prevMatch: SearchMatch | null,
    nextMatch: SearchMatch | null,
  ): void {
    const treeLen = syntaxTree(view.state).length
    const targetTo = nextMatch ? nextMatch.to : 0
    if (targetTo > treeLen || view.viewport.to > treeLen) {
      forceParsing(view, Math.min(view.state.doc.length, Math.max(view.viewport.to, targetTo + 4096)), 120)
    }
    const effects: StateEffect<unknown>[] = [
      moveSearchCurrent.of({ prev: prevMatch, next: nextMatch }),
      setSearchState.of({ matches: this.matches, current: this.currentIndex }),
    ]
    if (nextMatch) effects.push(EditorView.scrollIntoView(nextMatch.from, { y: 'center' }))
    view.dispatch({ effects })
  }

  private clearDecorations(): void {
    const view = getEditorView()
    if (!view) return
    view.dispatch({ effects: [setSearchHighlight.of(Decoration.none), setSearchState.of(null)] })
  }

  private next(): void {
    if (this.matches.length === 0) return
    const prevMatch = this.matches[this.currentIndex] ?? null
    this.currentIndex = (this.currentIndex + 1) % this.matches.length
    const nextMatch = this.matches[this.currentIndex] ?? null
    const sourceEditor = this.getSourceEditor()
    if (sourceEditor) {
      this.selectSourceMatch(sourceEditor)
      this.updateCount()
      return
    }

    const view = getEditorView()
    if (view) this.stepHighlight(view, prevMatch, nextMatch)
    this.updateCount()
  }

  private prev(): void {
    if (this.matches.length === 0) return
    const prevMatch = this.matches[this.currentIndex] ?? null
    this.currentIndex = (this.currentIndex - 1 + this.matches.length) % this.matches.length
    const nextMatch = this.matches[this.currentIndex] ?? null
    const sourceEditor = this.getSourceEditor()
    if (sourceEditor) {
      this.selectSourceMatch(sourceEditor)
      this.updateCount()
      return
    }

    const view = getEditorView()
    if (view) this.stepHighlight(view, prevMatch, nextMatch)
    this.updateCount()
  }

  private updateCount(): void {
    if (this.matches.length === 0) {
      this.countEl.textContent = this.input.value ? '0/0' : ''
    } else {
      this.countEl.textContent = `${this.currentIndex + 1}/${this.matches.length}`
    }
  }

  private selectSourceMatch(sourceEditor: HTMLTextAreaElement): void {
    if (this.currentIndex < 0 || this.currentIndex >= this.matches.length) return
    const match = this.matches[this.currentIndex]
    sourceEditor.focus()
    sourceEditor.setSelectionRange(match.from, match.to)
    this.input.focus()
  }
}
