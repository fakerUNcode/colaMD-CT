import { createEditor, focusEditor, getMarkdown, getEditorView, getEditorScroller, onEditorJumpPhase, setMarkdown, setEditorEditable, getEditorState, restoreEditorState, applyMarkdownStyle, runFormatCommand, jumpToLine, jumpToHeading, setCleanExport, setDocumentFileUrl, type FormatCommandId } from './editor/editor'
import { withDiagramZoomPaused } from './editor/mermaid-bridge'
import { jumpToSourceLine, sourcePositionTop } from './editor/source-line'
import { EditorView } from '@codemirror/view'
import type { Text } from '@codemirror/state'
import { undo, redo } from '@codemirror/commands'
import { documentHTMLFrom } from './editor/clean-html'
import { renderOutlineInline } from './editor/cell-inline'
import { enterPaperLayout, exitPaperLayout } from './print-layout'
import { SearchPanel } from './editor/search-panel'
import { applyTheme, loadSavedTheme } from './themes/theme-manager'
import { setUiLanguage, isChinese, type UiLanguage } from './ui-language'
import { applyEditorFont, clearEditorFont, hasAnyEditorFontPref, loadSavedEditorFont, resetEditorFontSize, showFontSettingsModal, stepEditorFontSize } from './editor/font-settings'
import { initCommandKeymap, applyKeybindings } from './editor/keymap-config'
import {
  setImageDocPathProvider,
  setImagePlaceholderHandler,
  replacePlaceholderInEditorView,
  handleTextareaImagePaste,
  handleTextareaImageDrop,
  insertPickedImagesInTextarea,
} from './editor/image-input'
import { commitCellEdit, loadTableWidthsFor, runTableMenuAction, setRememberTableWidths, type TableAction } from './editor/table-ops'
import { applyImageMenuAction } from './editor/image-info'
import { primeDialect, remeasureView, setDialectEffect } from './editor/live-preview'
import { setupAppMenu, bindModuleButtons, refreshCustomThemes, MENU_MODULES } from './app-menu'
import { mergeAccelerators } from '../shared/commands'
import type { AppSettings } from '../shared/settings-types'
import './themes/fonts.css'
import './themes/base.css'
import './themes/premium.css'
import './themes/editor-preview.css'
import './themes/document.css'

type SlideshowModule = typeof import('./slideshow')
let slideshowMod: SlideshowModule | null = null
async function loadSlideshow(): Promise<SlideshowModule> {
  slideshowMod ??= await import('./slideshow')
  return slideshowMod
}
function stopSlideshowIfPresenting(): void {
  if (slideshowMod?.isPresenting()) slideshowMod.stopSlideshow()
}

type SlidesExportModule = typeof import('./slides-export')
let slidesExportMod: SlidesExportModule | null = null
async function loadSlidesExport(): Promise<SlidesExportModule> {
  slidesExportMod ??= await import('./slides-export')
  return slidesExportMod
}

async function openPreferencesModal(): Promise<void> {
  const { showPreferences } = await import('./preferences')
  showPreferences()
}

let sourceModeActive = false
const editorEl = () => document.getElementById('editor') as HTMLElement
// 正文的滚动在 .cm-scroller 上，不在 #editor 上；见 editor.ts 的 getEditorScroller。
const editorScroller = () => getEditorScroller() ?? editorEl()
const sourceEl = () => document.getElementById('source-editor') as HTMLTextAreaElement
const filePanelEl = () => document.getElementById('file-panel') as HTMLElement
const fileListEl = () => document.getElementById('file-list') as HTMLElement
const outlineListEl = () => document.getElementById('outline-list') as HTMLElement
const fileTabEl = () => document.getElementById('file-panel-files') as HTMLButtonElement
const outlineTabEl = () => document.getElementById('file-panel-outline') as HTMLButtonElement
const fileToggleBtnEl = () => document.getElementById('file-toggle-btn') as HTMLButtonElement
const sourceToggleBtnEl = () => document.getElementById('source-toggle-btn') as HTMLButtonElement
const wordCountEl = () => document.getElementById('word-count') as HTMLElement
const saveStatusEl = () => document.getElementById('save-status') as HTMLElement
const updateBannerEl = () => document.getElementById('update-banner') as HTMLElement
const updateBannerTextEl = () => document.getElementById('update-banner-text') as HTMLElement
const updateBannerActionEl = () => document.getElementById('update-banner-action') as HTMLButtonElement
const welcomeEl = () => document.getElementById('welcome-screen') as HTMLElement

// --- Same-directory file panel ---
let currentFilePath: string | null = null
// 当前文档的 file:// URL：图片的相对路径按它解析（文件里存的那串路径不动）。
let currentFileUrl: string | null = null
let fileManagerName: import('../preload/index').FileManagerName = 'file-manager'
let dirty = false
// The active document's YAML frontmatter. It is carried here instead of inside
// the editor: the rich text parser would rewrite it on the way back out, and it
// belongs in the file exactly as it was written (issue #109).
let activeFrontmatter = ''
// The line ending the file on disk uses. The editor hands back `\n` whatever the
// file was written with, and rewriting a Windows file from top to bottom on the
// next save is a change nobody asked for.
let activeLineEnding = '\n'
// Programmatic Markdown replacement dispatches a synchronous ProseMirror
// transaction. Suppress only that transaction, never a time window of input.
let applyingProgrammaticChange = false
// The editor emits updates while it is being built: the initial document plus
// the trailing paragraph it inserts. Those are not user edits, so a document
// must not start out dirty, or closing an untouched new window would ask to
// save it.
let editorReady = false
// Fresh installs start focused on the document. Once changed, the user's
// explicit panel preference is preserved.
let manualHidden = localStorage.getItem('file-panel-hidden') !== '0'
let panelMode: 'files' | 'outline' = 'files'
// The panel has to stay in the DOM for the last part of its closing motion.
// `hidden` still carries the semantic state once that motion finishes, so a
// rapid re-open cancels the pending hide instead of leaving a dead panel.
// `transitionend` is the normal cleanup path; this is only a generous safety
// net for an interrupted or unsupported CSS transition, not a copy of its time.
const PANEL_HIDE_FALLBACK_MS = 500
let panelMotionReady = false
let panelHideCleanup: (() => void) | null = null
let activeSearchPanel: SearchPanel | null = null
let outlineUpdateTimer: ReturnType<typeof setTimeout> | null = null
let outlineUpdateRaf = false
// Outline doubles as a reading-progress view (#64): the entry for the section
// currently at the top of the viewport is highlighted and kept visible.
let outlineItems: OutlineItem[] = []
let outlineButtons: HTMLButtonElement[] = []
let activeOutlineButton: HTMLButtonElement | null = null
let outlineActiveIndex = -1
let outlineSyncQueued = false
let outlineListDelegated = false
// While an outline click drives a smooth scroll, scrollspy updates are paused
// so the in-flight scroll events cannot overwrite the clicked entry; the lock
// is released on `scrollend` or by a fallback timer when no scroll happens.
let outlineJumping = false
let outlineJumpTimer: ReturnType<typeof setTimeout> | null = null
let outlineJumpStartTop = 0

// Resizable file panel: default 220px, drag range 180-420px, persisted
// locally (design.md: light, no permanent handle, hover feedback only).
// Applied at module load so the first paint already uses the saved width.
// The strip's start IS the panel's edge line at every width, so the floor is
// only about the panel's own contents as before.
const FILE_PANEL_MIN_WIDTH = 180
const FILE_PANEL_MAX_WIDTH = 420
const FILE_PANEL_DEFAULT_WIDTH = 220
// The width currently applied. Kept beside the CSS variable so a drag that ends
// without moving the pointer does not write the default over the reader's choice.
let filePanelWidth = FILE_PANEL_DEFAULT_WIDTH

function clampFilePanelWidth(width: number): number {
  return Math.min(FILE_PANEL_MAX_WIDTH, Math.max(FILE_PANEL_MIN_WIDTH, Math.round(width)))
}

function applyFilePanelWidth(width: number): void {
  filePanelWidth = width
  document.documentElement.style.setProperty('--file-panel-width', `${width}px`)
}

applyFilePanelWidth(clampFilePanelWidth(Number.parseInt(localStorage.getItem('file-panel-width') ?? '', 10) || FILE_PANEL_DEFAULT_WIDTH))

// Which side the panel sits on. Only the panel moves: the row keeps its shape and
// its three buttons stay at the right end, which is the smallest version of this
// that answers the people who reach for the left (2026-09-20). The preference
// lives here, beside the panel's width, and main is told about it only so the View
// menu's checkmarks tell the truth.
const PANEL_SIDE_KEY = 'colamd-panel-side'

function applyPanelSide(side: string): void {
  const next = side === 'left' ? 'left' : 'right'
  document.body.classList.toggle('panel-left', next === 'left')
  localStorage.setItem(PANEL_SIDE_KEY, next)
  window.electronAPI?.reportPanelSide?.(next)
}

applyPanelSide(localStorage.getItem(PANEL_SIDE_KEY) ?? 'right')

// The reading column's width, three fixed steps chosen from the View menu. The
// preference is a body class rather than an inline style, so the same class
// travels inside the export snapshot and an exported image keeps the column the
// author was reading. `standard` needs no class: it is what body already carries.
const PAGE_WIDTH_KEY = 'colamd-page-width'

const PAGE_WIDTH_CLASSES: Record<string, string> = {
  narrow: 'page-width-narrow',
  standard: '',
  wide: 'page-width-wide'
}

function applyPageWidth(width: string): void {
  const next = width in PAGE_WIDTH_CLASSES ? width : 'standard'
  for (const className of Object.values(PAGE_WIDTH_CLASSES)) {
    if (className) document.body.classList.toggle(className, className === PAGE_WIDTH_CLASSES[next])
  }
  localStorage.setItem(PAGE_WIDTH_KEY, next)
  window.electronAPI?.reportPageWidth?.(next)
}

applyPageWidth(localStorage.getItem(PAGE_WIDTH_KEY) ?? 'standard')

function setMarkdownProgrammatically(content: string, flushHistory = false): void {
  // Every way a document can be replaced at once ends up here (open, external
  // write, new file). The deck's pages are positions in the document that is
  // going away, so the presentation has to end with it.
  stopSlideshowIfPresenting()
  applyingProgrammaticChange = true
  try {
    setMarkdown(content, flushHistory)
  } finally {
    applyingProgrammaticChange = false
  }
}

// --- Unsaved-state tracking + auto-save ---
let autosaveTimer: ReturnType<typeof setTimeout> | null = null
let documentRevision = 0
let saveQueue: Promise<void> = Promise.resolve()

function reportDirty(): void {
  window.electronAPI.reportDirty(dirty)
}

// --- Save status hint (#49) ---
let saveStatusTimer: ReturnType<typeof setTimeout> | null = null
// True while an external-modification conflict waits for the user's choice;
// autosave stays paused so it cannot silently overwrite the external edit.
let externalConflictPending = false

function showSaveStatus(state: 'dirty' | 'saved'): void {
  const el = saveStatusEl()
  if (!el) return
  if (saveStatusTimer) {
    clearTimeout(saveStatusTimer)
    saveStatusTimer = null
  }
  // The dirty hint is gone: the active tab shows a dot for it, and a label in
  // the row was one signal too many. The element stays for the messages that
  // need words, such as an external edit waiting on the user's choice.
  if (state === 'dirty') {
    el.classList.remove('pending')
    el.textContent = ''
  } else {
    el.classList.remove('pending')
    saveStatusTimer = setTimeout(() => {
      el.textContent = ''
    }, 600)
  }
}

function clearSaveStatus(): void {
  if (saveStatusTimer) {
    clearTimeout(saveStatusTimer)
    saveStatusTimer = null
  }
  const el = saveStatusEl()
  if (el) {
    el.classList.remove('pending', 'saved')
    el.textContent = ''
    // The slot is plain text by default (pointer-events: none in the markup);
    // the recovery hint is the one message that can be clicked.
    el.removeAttribute('title')
    el.style.pointerEvents = ''
    el.style.cursor = ''
    el.onclick = null
  }
}

// After the disk version is loaded, the dropped version still exists in
// ~/.colamd/recovered. Saying so is the entire point of keeping it, so the hint
// takes the save-status slot for a while and opens the folder when clicked.
function showRecoveryHint(recoveryPath: string): void {
  const el = saveStatusEl()
  if (!el) return
  if (saveStatusTimer) {
    clearTimeout(saveStatusTimer)
    saveStatusTimer = null
  }
  el.classList.remove('pending', 'saved')
  el.textContent = isChinese() ? '未保存的内容已存成恢复文件' : 'Unsaved version kept as a recovery file'
  el.title = isChinese() ? '点击在 Finder 中显示' : 'Click to show in the file manager'
  el.style.pointerEvents = 'auto'
  el.style.cursor = 'pointer'
  el.onclick = () => {
    void window.electronAPI?.revealPath?.(recoveryPath)
  }
  saveStatusTimer = setTimeout(() => clearSaveStatus(), 12000)
}

// An external edit landing while the user still has unsaved changes must never
// clobber the editor, and plain autosave would silently overwrite the external
// edit. Pause autosave and let the user choose explicitly.
function raiseExternalConflict(): void {
  if (externalConflictPending) return
  externalConflictPending = true
  if (autosaveTimer) {
    clearTimeout(autosaveTimer)
    autosaveTimer = null
  }
  const el = saveStatusEl()
  if (el) {
    if (saveStatusTimer) {
      clearTimeout(saveStatusTimer)
      saveStatusTimer = null
    }
    el.textContent = isChinese() ? '文件已被外部修改' : 'File changed externally'
    el.classList.remove('saved')
    el.classList.add('pending')
  }
  window.electronAPI.reportExternalConflict?.(getFileContent())
}

// --- Tabs (design.md) ---
// Tabs are created by the user (the + button or ⌘T) and never appear on their own.
// The module-level document state above always describes the ACTIVE tab, so every
// existing path (save, autosave, external conflict, outline, source mode) keeps
// working unchanged. Background tabs keep a snapshot of their own state, which
// makes switching a capture/restore pair instead of a second document machine.
interface DocumentTab {
  id: string
  filePath: string | null
  dirty: boolean
  revision: number
  sourceMode: boolean
  sourceText: string
  content: string
  frontmatter: string
  lineEnding: string
  editorState: import('@codemirror/state').EditorState | null
  diskContent: string | null
  scrollTop: number
  scrollSnapshot: ReturnType<EditorView['scrollSnapshot']> | null
}

const tabs: DocumentTab[] = []
let activeTabId: string | null = null
let nextTabId = 1
let switchingTab = false

const tabBarEl = () => document.getElementById('tab-bar') as HTMLElement

function activeTab(): DocumentTab | null {
  return tabs.find((tab) => tab.id === activeTabId) ?? null
}

// The label for a document that has no path yet, in the current UI language.
let untitledName = 'Untitled'

function untitledLabel(): string {
  return untitledName
}

// The tab carries the document's name, not its file name. `.md` on every tab is
// noise in a strip that hugs its label, and it lands right where the ellipsis
// cuts — `解读.…` reads as four dots. Mirrors the panel's markdown filter.
const DOCUMENT_SUFFIX = /\.(md|markdown|mdown|mkd)$/i

function tabLabel(tab: DocumentTab): string {
  if (!tab.filePath) return untitledLabel()
  const name = tab.filePath.split(/[\\/]/).pop() || tab.filePath
  return name.replace(DOCUMENT_SUFFIX, '')
}

// Read the live state back into the active tab's record. Called before every
// switch, close and bar render, so the records and the screen cannot disagree.
function captureActiveTab(): void {
  const tab = activeTab()
  if (!tab) return
  // The path is the tab's identity and only changes where a document is really
  // opened or saved; deriving it here would let a stray render rename a tab.
  tab.dirty = dirty
  tab.revision = documentRevision
  tab.sourceMode = sourceModeActive
  tab.frontmatter = activeFrontmatter
  tab.lineEnding = activeLineEnding
  tab.content = getFileContent()
  if (sourceModeActive) {
    tab.sourceText = sourceEl().value
    tab.scrollTop = sourceEl().scrollTop
  } else {
    tab.editorState = getEditorState()
    tab.scrollTop = editorScroller().scrollTop
    tab.scrollSnapshot = getEditorView()?.scrollSnapshot() ?? null
  }
}

// The bar only carries the unsaved mark that the tab already owns; the title bar
// keeps the primary save hint.
function markActiveTabDirty(): void {
  const tab = activeTab()
  if (!tab) return
  tab.dirty = dirty
  const entry = tabBarEl().querySelector(`.tab-entry[data-tab-id="${tab.id}"]`)
  entry?.classList.toggle('dirty', dirty)
}

// --- The floating label ---
// ONE fixed layer for every name the shell has to shorten: a tab (where it also
// carries ⌘W) and a file-panel row. Neither the strip nor the panel can host it
// — both clip their own overflow — so the renderer positions it.
// A tab waits longer: hovering a tab is usually a prelude to clicking it, and a
// label that jumps out immediately is noise. A row is different — the name is
// what was asked for, so it answers sooner.
const TAB_TIP_DELAY = 1000
const ROW_TIP_DELAY = 450

let tipTimer: ReturnType<typeof setTimeout> | undefined

function showTip(anchor: HTMLElement, text: string, side: 'below' | 'right'): void {
  const tip = document.getElementById('hover-tip') as HTMLElement | null
  if (!tip) return
  tip.textContent = text
  tip.hidden = false
  const rect = anchor.getBoundingClientRect()
  const width = tip.offsetWidth
  if (side === 'right') {
    // Beside the panel and level with the row: the label describes the list, so
    // it must not cover it.
    const height = tip.offsetHeight
    tip.style.left = `${Math.round(Math.min(rect.right + 8, window.innerWidth - width - 8))}px`
    tip.style.top = `${Math.round(Math.min(Math.max(8, rect.top + rect.height / 2 - height / 2), window.innerHeight - height - 8))}px`
    return
  }
  tip.style.left = `${Math.round(Math.min(Math.max(8, rect.left + rect.width / 2 - width / 2), window.innerWidth - width - 8))}px`
  tip.style.top = `${Math.round(rect.bottom + 7)}px`
}

function scheduleTip(anchor: HTMLElement, text: string, side: 'below' | 'right', delay: number): void {
  clearTimeout(tipTimer)
  tipTimer = setTimeout(() => showTip(anchor, text, side), delay)
}

function hideTip(): void {
  clearTimeout(tipTimer)
  const tip = document.getElementById('hover-tip') as HTMLElement | null
  if (tip) tip.hidden = true
}

// A tab whose name fits says nothing but the shortcut; only a truncated name is
// worth spelling out. The full path never appears on hover: it was the system
// tooltip, and it reads as an accident.
function tabTipText(entry: HTMLElement): string {
  const shortcut = '⌘W'
  const name = entry.querySelector('.tab-entry-name') as HTMLElement | null
  const full = entry.dataset.fullName ?? ''
  if (!name || !full) return shortcut
  return name.scrollWidth > name.clientWidth + 1 ? `${full} · ${shortcut}` : shortcut
}

function hideTabTip(): void {
  hideTip()
}
function closeGlyph(): SVGSVGElement {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('width', '9')
  svg.setAttribute('height', '9')
  svg.setAttribute('viewBox', '0 0 9 9')
  svg.setAttribute('fill', 'none')
  svg.setAttribute('stroke', 'currentColor')
  svg.setAttribute('stroke-width', '1.3')
  svg.setAttribute('stroke-linecap', 'round')
  for (const [x1, y1, x2, y2] of [['1.6', '1.6', '7.4', '7.4'], ['7.4', '1.6', '1.6', '7.4']]) {
    const line = document.createElementNS('http://www.w3.org/2000/svg', 'line')
    line.setAttribute('x1', x1); line.setAttribute('y1', y1); line.setAttribute('x2', x2); line.setAttribute('y2', y2)
    svg.append(line)
  }
  return svg
}

// Same plus as the title bar button, at the tab strip's scale.

// The plus at the strip's scale, same shape as the icons in the title bar.
function plusGlyph(): SVGSVGElement {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('width', '14')
  svg.setAttribute('height', '14')
  svg.setAttribute('viewBox', '0 0 16 16')
  svg.setAttribute('fill', 'none')
  svg.setAttribute('stroke', 'currentColor')
  svg.setAttribute('stroke-width', '1.3')
  svg.setAttribute('stroke-linecap', 'round')
  for (const [x1, y1, x2, y2] of [['8', '3.1', '8', '12.9'], ['3.1', '8', '12.9', '8']]) {
    const line = document.createElementNS('http://www.w3.org/2000/svg', 'line')
    line.setAttribute('x1', x1); line.setAttribute('y1', y1); line.setAttribute('x2', x2); line.setAttribute('y2', y2)
    svg.append(line)
  }
  return svg
}

function renderTabBar(): void {
  captureActiveTab()
  const bar = tabBarEl()
  // The strip is always there: with the layout collapsed into the title bar's
  // row it costs no extra height, and one shape for the chrome beats a title bar
  // that changes personality when a second document appears.
  bar.hidden = false
  // The strip lives inside the title bar's row now, so it consumes no height of
  // its own: the editor starts right under the same 40px row either way.
  document.documentElement.style.setProperty('--tab-bar-height', '0px')
  document.documentElement.style.setProperty('--editor-top-gap', '0px')
  bar.innerHTML = ''
  // Hide the hover hint unconditionally, including the path where the whole
  // strip disappears (one tab left): a pending timer would otherwise pop "⌘W"
  // for a tab that no longer exists, and a visible hint would never leave —
  // the strip it belongs to is gone, so no mouseleave can fire (#90).
  hideTabTip()
  for (const tab of tabs) {
    const entry = document.createElement('div')
    entry.className = 'tab-entry'
    entry.dataset.tabId = tab.id
    entry.setAttribute('role', 'tab')
    entry.dataset.fullName = tabLabel(tab)
    if (tab.id === activeTabId) {
      entry.classList.add('active')
      entry.setAttribute('aria-selected', 'true')
    }
    if (tab.dirty) entry.classList.add('dirty')
    const name = document.createElement('span')
    name.className = 'tab-entry-name'
    name.textContent = tabLabel(tab)
    const close = document.createElement('button')
    close.type = 'button'
    close.className = 'tab-entry-close'
    close.setAttribute('aria-label', isChinese() ? '关闭标签页' : 'Close tab')
    close.append(closeGlyph())
    entry.append(name, close)
    bar.append(entry)
  }
  // The plus sits right after the strip, not inside it: inside, a full row of
  // tabs scrolled it out of sight exactly when it was needed. It is one of the
  // row's icon controls, so the shared rule styles it and it keeps its gutter
  // from the last tab.
  bar.parentElement?.querySelector('.tab-new-btn')?.remove()
  const add = document.createElement('button')
  add.type = 'button'
  add.className = 'tab-new-btn'
  add.setAttribute('aria-label', isChinese() ? '新建标签页' : 'New tab')
  add.append(plusGlyph())
  add.addEventListener('click', () => void openNewTab())
  add.addEventListener('mouseenter', () => scheduleTip(add, isChinese() ? '新建标签页 · ⌘T' : 'New tab · ⌘T', 'below', TAB_TIP_DELAY))
  add.addEventListener('mouseleave', hideTip)
  bar.after(add)
  const active = bar.querySelector('.tab-entry.active')
  active?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  // Let the main process know which files this window holds in tabs, so opening
  // an already open document can focus that tab instead of duplicating it.
  window.electronAPI.setTabFiles(tabs.map((tab) => tab.filePath).filter((path): path is string => !!path))
}

function showBlankDocument(): void {
  commitCellEdit(null)
  activeSearchPanel?.resetForDocumentSwitch()
  stopSlideshowIfPresenting()
  exitSourceMode()
  // A blank document carries no properties block from the one before it.
  activeFrontmatter = ''
  activeLineEnding = '\n'
  applyingProgrammaticChange = true
  try {
    setMarkdown('', true)
  } finally {
    applyingProgrammaticChange = false
  }
  updateWordCount('')
  resetDirty()
  updateFileTitle()
  updatePanelVisibility()
  void refreshSiblings()
  scheduleOutlineUpdate()
  editorScroller().scrollTop = 0
  sourceEl().scrollTop = 0
}

// Switching away must not lose work. A tab with a path is flushed through the
// usual queue (same rule the file panel already followed); an untitled tab keeps
// its content in its own record and is only decided on when it would really be
// dropped (closing the tab, or closing the window).
async function saveTabForLeaving(tab: DocumentTab | null): Promise<boolean> {
  if (!tab || !tab.dirty || !tab.filePath) return true
  return await saveCurrent()
}

// The window always holds at least one document, so the strip never shows a
// lone plus next to a welcome screen that belongs to no tab: a launch with no
// file seeds the first tab here, and a file that arrives later adopts it.
function ensureTab(): DocumentTab {
  const existing = activeTab()
  if (existing) return existing
  const tab: DocumentTab = {
    id: `tab-${nextTabId++}`,
    filePath: null,
    dirty: false,
    revision: documentRevision,
    sourceMode: false,
    sourceText: '',
    content: '',
    frontmatter: '',
    lineEnding: '\n',
    editorState: null,
    diskContent: null,
    scrollTop: 0,
    scrollSnapshot: null
  }
  tabs.push(tab)
  activeTabId = tab.id
  return tab
}

async function openNewTab(): Promise<void> {
  commitCellEdit(null)
  const previous = activeTab()
  captureActiveTab()
  if (!await saveTabForLeaving(previous)) return
  activeSearchPanel?.resetForDocumentSwitch()
  const tab: DocumentTab = {
    id: `tab-${nextTabId++}`,
    filePath: null,
    dirty: false,
    revision: ++documentRevision,
    sourceMode: false,
    sourceText: '',
    content: '',
    frontmatter: '',
    lineEnding: '\n',
    editorState: null,
    diskContent: null,
    scrollTop: 0,
    scrollSnapshot: null
  }
  tabs.push(tab)
  activeTabId = tab.id
  currentFilePath = null
  applyDocumentFileUrl(null)
  // Tell the main process the window is now on an untitled document, otherwise
  // its notion of the active file still points at the previous tab's file.
  await window.electronAPI.activateFile(null)
  showBlankDocument()
  renderTabBar()
  // The new tab exists to be typed in, so the caret goes there without a click.
  focusEditor()
}

/**
 * 换文档时告诉编辑器新的图片基准 URL。
 *
 * 文件里写的是相对路径，浏览器要的是绝对地址；解析在画图那一刻做，
 * 这样保存时写回去的还是用户原本写的那串字符。
 */
function applyDocumentFileUrl(url: string | null): void {
  if (url === currentFileUrl) return
  currentFileUrl = url
  setDocumentFileUrl(url)
  // ColaMD CT：文档换了，表格列宽的 sidecar 也跟着换。调用方（activateTab 等）
  // 紧接着才会更新 currentFilePath，所以等一轮微任务再读它。
  queueMicrotask(() => loadTableWidthsFor(currentFilePath))
}

/** 路径刚变过（另存为、自动保存落盘）时，问主进程要一次 URL。 */
async function refreshDocumentFileUrl(): Promise<void> {
  const url = currentFilePath ? await window.electronAPI.fileUrl(currentFilePath) : null
  applyDocumentFileUrl(url)
}

async function activateTab(id: string): Promise<void> {
  if (switchingTab || id === activeTabId) return
  commitCellEdit(null)
  stopSlideshowIfPresenting()
  const target = tabs.find((tab) => tab.id === id)
  if (!target) return
  const previous = activeTab()
  captureActiveTab()
  if (!await saveTabForLeaving(previous)) return
  activeSearchPanel?.resetForDocumentSwitch()
  switchingTab = true
  try {
    // Point the window at the incoming document first: this re-points the file
    // watcher, the title and the recent list, and reports whether the file
    // changed while this tab sat in the background. An untitled tab passes null
    // so the window stops pointing at the tab we are leaving.
    const disk = await window.electronAPI.activateFile(target.filePath)
    applyDocumentFileUrl(disk?.fileUrl ?? null)
    // This document may have been written in a different style than the one we
    // are leaving; its content comes back with it, and the style lives in the
    // content itself, so there is nothing to restore separately.
    activeFrontmatter = target.frontmatter
    activeLineEnding = target.lineEnding
    activeTabId = target.id
    currentFilePath = target.filePath
    documentRevision = target.revision
    dirty = false
    externalConflictPending = false
    const changedOnDisk = !!disk && target.diskContent !== null && disk.content !== target.diskContent
    if (changedOnDisk && !target.dirty) {
      target.diskContent = disk!.content
      setContent(disk!.content, true)
      clearDirty()
      clearSaveStatus()
    } else if (target.sourceMode) {
      enterSourceMode(target.sourceText, 0)
    } else if (target.editorState) {
      exitSourceMode()
      // Swapping in the tab's own editor state is not a user edit. Without this
      // guard the listener fires, the tab flips to 「已编辑」, and an autosave
      // rewrites the file the user never touched.
      applyingProgrammaticChange = true
      try {
        restoreEditorState(target.editorState)
      } finally {
        applyingProgrammaticChange = false
      }
    }
    // The tab's own unsaved state decides, never the swap itself.
    dirty = target.dirty
    reportDirty()
    if (dirty) {
      showSaveStatus('dirty')
      if (!changedOnDisk) scheduleAutosave()
    } else {
      clearSaveStatus()
    }
    updateWordCount()
    updateFileTitle()
    updatePanelVisibility()
    void refreshSiblings()
    scheduleOutlineUpdate()
    const view = getEditorView()
    if (target.sourceMode) sourceEl().scrollTop = target.scrollTop
    else if (target.scrollSnapshot && view && view.state.doc === target.editorState?.doc) {
      view.dispatch({ effects: target.scrollSnapshot })
    } else editorScroller().scrollTop = target.scrollTop
    renderTabBar()
    if (changedOnDisk && target.dirty) raiseExternalConflict()
  } finally {
    switchingTab = false
  }
}

async function closeTab(id: string): Promise<void> {
  const index = tabs.findIndex((tab) => tab.id === id)
  if (index < 0) return
  const tab = tabs[index]
  if (tab.id === activeTabId) {
    commitCellEdit(null)
    captureActiveTab()
    if (!await saveTabForLeaving(tab)) return
    if (tab.dirty && !tab.filePath && !confirmDiscardUntitled()) return
  } else if (tab.dirty) {
    // A background tab is not the active document, so it is written straight to
    // its own path; an untitled one cannot be written without a dialog.
    if (tab.filePath) {
      const saved = await window.electronAPI.saveFile(tab.content, tab.filePath, false, false)
      if (!saved) return
      tab.dirty = false
    } else if (!confirmDiscardUntitled()) {
      return
    }
  }
  tabs.splice(index, 1)
  if (tabs.length === 0) {
    // The last tab closed: the window falls back to a single blank document and
    // the bar disappears with it — then asks to close (#132). A clean blank
    // window is not a state the user can reach any other way, and ⌘W used to
    // loop here forever: close the blank, get a fresh blank. If the close is
    // denied (the guard never does for a clean window), the fallback remains.
    activeTabId = null
    await openNewTab()
    void window.electronAPI.closeWindow()
    return
  }
  if (tab.id === activeTabId) {
    activeTabId = null
    await activateTab(tabs[Math.min(index, tabs.length - 1)].id)
  }
  renderTabBar()
}

// An untitled tab has nowhere to go on disk, so closing it asks first.
function confirmDiscardUntitled(): boolean {
  return window.confirm(isChinese()
    ? '这个标签页还没有保存，关闭会丢掉里面的内容。'
    : 'This tab has unsaved content. Close it anyway?')
}

// Open a file in a tab of its own. Reuses a blank current tab, and never opens
// the same file twice: an already open document just gets focused.
async function openFileInNewTab(path: string): Promise<void> {
  const existing = tabs.find((tab) => tab.filePath === path)
  if (existing) {
    await activateTab(existing.id)
    return
  }
  const current = activeTab()
  if (current && !current.filePath && !current.dirty) {
    await window.electronAPI.openSibling(path)
    return
  }
  await openNewTab()
  // Claim the path before the 'file-opened' round-trip lands: a burst of
  // queued tab-opens would otherwise see this tab as still blank and reuse it
  // for the next file, overwriting the one just opened (#99).
  const claimed = activeTab()
  // A failed save can prevent openNewTab from creating a tab. Keep the source.
  if (!claimed || claimed === current) return
  claimed.filePath = path
  await window.electronAPI.openSibling(path)
}

// Closing several tabs runs one at a time: each close may need its own unsaved
// confirmation, and a cancelled one stops the rest.
async function closeTabsMatching(keep: (index: number) => boolean): Promise<void> {
  for (;;) {
    const index = tabs.findIndex((_tab, i) => keep(i))
    if (index < 0) return
    const before = tabs.length
    await closeTab(tabs[index].id)
    if (tabs.length === before) return
  }
}

function bindTabBar(api: import('../preload/index').ElectronAPI): void {
  // Tab-opens are serialized: each request awaits main (activateFile,
  // file-opened) before the next runs. Without this, a burst of queued opens
  // (multi-file launch, fast second-instance) interleaves and two documents
  // land in one tab (#99).
  let tabOpenQueue: Promise<void> = Promise.resolve()
  const enqueueTabOpen = (path: string, fragment?: string, line?: number): void => {
    tabOpenQueue = tabOpenQueue.then(async () => {
      await openFileInNewTab(path)
      if ((!fragment && line === undefined) || currentFilePath !== path) return
      // Run after the tab's scroll restoration. Hidden windows suspend frames,
      // so visual work must not block subsequent requests in the open queue.
      requestAnimationFrame(() => requestAnimationFrame(() => {
        if (currentFilePath !== path) return
        if (line !== undefined) {
          if (sourceModeActive) jumpToSourceLine(sourceEl(), line)
          else jumpToLine(Math.min(line, getMarkdown().split('\n').length) - 1)
          return
        }
        if (sourceModeActive) exitSourceMode()
        jumpToHeading(fragment!)
      }))
    }).catch(() => { /* next file still opens */ })
  }
  // Tabs are also created from the File menu / ⌘T and from the file list; the
  // strip's own plus is bound above, in renderTabBar.
  api.onMenuNewTab(() => { void openNewTab() })
  api.onMenuCloseTab(() => { if (activeTabId) void closeTab(activeTabId) })
  api.onOpenInNewTab(enqueueTabOpen)
  const handleTabMenuAction = ({ action, tabId }: { action: string; tabId: string }) => {
    if (action === 'close') { void closeTab(tabId); return }
    if (action === 'close-others') { void closeTabsMatching((i) => tabs[i].id !== tabId); return }
    if (action === 'close-right') {
      void closeTabsMatching((i) => i > tabs.findIndex((tab) => tab.id === tabId))
    }
  }
  api.onTabMenuAction(handleTabMenuAction)
  // Chromium re-dispatches hover events after the DOM under the pointer changes,
  // with the same coordinates. Closing a tab rebuilds the strip, so the hint used
  // to re-arm itself under a pointer that never moved and looked like it refused
  // to go away (#90). A real hover always comes with new coordinates.
  let lastHoverPoint = ''
  tabBarEl().addEventListener('mouseover', (e) => {
    const point = `${e.clientX},${e.clientY}`
    if (point === lastHoverPoint) return
    lastHoverPoint = point
    const target = e.target as HTMLElement
    const entry = target.closest('.tab-entry') as HTMLElement | null
    if (entry) scheduleTip(entry, tabTipText(entry), 'below', TAB_TIP_DELAY)
    else hideTabTip()
  })
  tabBarEl().addEventListener('mouseleave', () => {
    // Leaving clears the gate: coming back to the same pixel is a real hover.
    lastHoverPoint = ''
    hideTabTip()
  })
  tabBarEl().addEventListener('contextmenu', (e) => {
    const entry = (e.target as HTMLElement).closest('.tab-entry') as HTMLElement | null
    const id = entry?.dataset.tabId
    if (!id) return
    const index = tabs.findIndex((tab) => tab.id === id)
    if (index < 0) return
    e.preventDefault()
    void api.showTabContextMenu({
      tabId: id,
      filePath: tabs[index].filePath,
      canCloseOthers: tabs.length > 1,
      canCloseRight: index < tabs.length - 1
    })
  })
  api.onFocusFile((path) => {
    const tab = tabs.find((candidate) => candidate.filePath === path)
    if (tab) void activateTab(tab.id)
  })
  tabBarEl().addEventListener('click', (e) => {
    const target = e.target as HTMLElement
    const entry = target.closest('.tab-entry') as HTMLElement | null
    const id = entry?.dataset.tabId
    if (!id) return
    if (target.closest('.tab-entry-close')) {
      void closeTab(id)
      return
    }
    void activateTab(id)
  })
  // Middle click closes, the browser convention; the bar stays free of a
  // permanent close affordance (design.md).
  tabBarEl().addEventListener('auxclick', (e) => {
    if (e.button !== 1) return
    const entry = (e.target as HTMLElement).closest('.tab-entry') as HTMLElement | null
    const id = entry?.dataset.tabId
    if (!id) return
    e.preventDefault()
    void closeTab(id)
  })
}

// Keep the active tab's record in step with a successful write, so switching
// back to it later can tell whether the file changed underneath us.
function noteTabSaved(content: string): void {
  const tab = activeTab()
  if (!tab) return
  tab.diskContent = content
  tab.filePath = currentFilePath
  tab.dirty = dirty
}

function setDirty(): void {
  documentRevision += 1
  dirty = true
  reportDirty()
  showSaveStatus('dirty')
  markActiveTabDirty()
  scheduleAutosave()
}

function clearDirty(): void {
  dirty = false
  if (autosaveTimer) {
    clearTimeout(autosaveTimer)
    autosaveTimer = null
  }
  reportDirty()
  markActiveTabDirty()
}

// Invalidate any in-flight save captured from the previous document before
// replacing editor content from disk.
function resetDirty(): void {
  documentRevision += 1
  clearDirty()
  clearSaveStatus()
}

function enqueueSave(operation: () => Promise<string | null>): Promise<string | null> {
  const next = saveQueue.then(operation, operation)
  saveQueue = next.then(() => undefined, () => undefined)
  return next
}

function scheduleAutosave(): void {
  if (!currentFilePath) return
  // Paused while an external-modification conflict is unresolved: the user
  // must decide between their version and the disk version first.
  if (externalConflictPending) return
  if (autosaveTimer) clearTimeout(autosaveTimer)
  autosaveTimer = setTimeout(() => {
    autosaveTimer = null
    void runAutosave()
  }, 1000)
}

async function runAutosave(): Promise<void> {
  if (!dirty || !currentFilePath) return
  const revision = documentRevision
  const filePath = currentFilePath
  const content = getFileContent()
  // rebuildMenu=false: autosave must never rebuild the app menu (macOS IME)
  // autosave=true: the main process may refuse the write when the file changed
  // on disk since our last read or write, and ask the user instead.
  const path = await enqueueSave(() => window.electronAPI.saveFile(content, filePath, false, true))
  if (path && revision === documentRevision && currentFilePath === filePath) {
    if (path !== filePath) void refreshDocumentFileUrl()
    currentFilePath = path
    clearDirty()
    noteTabSaved(content)
    showSaveStatus('saved')
  }
}

async function saveCurrent(saveAs = false): Promise<boolean> {
  commitCellEdit(null)
  const revision = documentRevision
  const content = getFileContent()
  const expectedPath = currentFilePath
  // '' states plainly that the active document is untitled, so a save can never
  // be written into a file the window happens to have open in another tab.
  const path = await enqueueSave(() => saveAs
    ? window.electronAPI.saveFileAs(content, expectedPath ?? '')
    : window.electronAPI.saveFile(content, expectedPath ?? '', true))
  if (!path || currentFilePath !== expectedPath) return false

  if (path !== expectedPath) void refreshDocumentFileUrl()
  currentFilePath = path
  updateFileTitle()
  refreshSiblings()
  noteTabSaved(content)
  if (path !== expectedPath) renderTabBar()
  if (revision === documentRevision) {
    clearDirty()
    showSaveStatus('saved')
    return true
  }
  if (dirty) scheduleAutosave()
  return false
}

function applyContent(content: string): void {
  // Reached only when the document identity changes (New file, loading a disk
  // version after an external conflict), so the undo stack must not survive.
  setContent(content, true)
}

// --- Document statistics (top-right hover indicator) ---
const TOKEN_RE = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\u3040-\u30FF\uAC00-\uD7AF]|[A-Za-z]+(?:['’\\-][A-Za-z]+)*|\d+(?:[.,]\d+)*/g

function isWhitespaceCode(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13 || code === 12 || code === 11 || code === 160
    || code === 0xFEFF || (code >= 0x2000 && code <= 0x200A) || code === 0x2028 || code === 0x2029
    || code === 0x202F || code === 0x205F || code === 0x3000
}

function countDocumentStats(source: string | Text): { chars: number; tokens: number; paragraphs: number } {
  let chars = 0
  let tokens = 0
  let paragraphs = 0
  let inBlock = false

  const scanLine = (line: string): void => {
    let hasNonSpace = false
    for (let i = 0; i < line.length; i++) {
      if (!isWhitespaceCode(line.charCodeAt(i))) {
        chars++
        hasNonSpace = true
      }
    }
    if (hasNonSpace) {
      if (!inBlock) {
        paragraphs++
        inBlock = true
      }
      TOKEN_RE.lastIndex = 0
      while (TOKEN_RE.exec(line) !== null) tokens++
    } else {
      inBlock = false
    }
  }

  if (typeof source === 'string') {
    let start = 0
    const len = source.length
    while (start <= len) {
      const nl = source.indexOf('\n', start)
      const end = nl === -1 ? len : nl
      const lineEnd = end > start && source.charCodeAt(end - 1) === 13 ? end - 1 : end
      scanLine(source.slice(start, lineEnd))
      if (nl === -1) break
      start = nl + 1
    }
  } else {
    const iter = source.iterLines()
    while (!iter.next().done) scanLine(iter.value)
  }
  return { chars, tokens, paragraphs }
}

let wordCountTimer: ReturnType<typeof setTimeout> | null = null
let wordCountDirty = false

function setToolbarTip(el: HTMLElement, label: string): void {
  el.setAttribute('aria-label', label)
  const tip = el.querySelector('.toolbar-tip')
  if (tip) tip.textContent = label
}

function updateWordCount(content?: string): void {
  if (wordCountTimer) {
    clearTimeout(wordCountTimer)
    wordCountTimer = null
  }
  wordCountDirty = false
  const source: string | Text = content !== undefined
    ? content
    : sourceModeActive
      ? sourceEl().value
      : (getEditorView()?.state.doc ?? '')
  const { chars, tokens, paragraphs } = countDocumentStats(source)
  setToolbarTip(wordCountEl(), isChinese()
    ? `${chars} 字 · ${tokens} 词 · ${paragraphs} 段`
    : `${chars} chars · ${tokens} words · ${paragraphs} paragraphs`)
}

function scheduleWordCountUpdate(): void {
  wordCountDirty = true
  if (wordCountTimer) clearTimeout(wordCountTimer)
  wordCountTimer = setTimeout(() => {
    wordCountTimer = null
    if (wordCountDirty) updateWordCount()
  }, 250)
}

// --- Reveal the current file in the OS file manager ---
function fileLocationLabel(): string {
  if (isChinese()) {
    return fileManagerName === 'finder'
      ? '在 Finder 中显示'
      : fileManagerName === 'explorer'
        ? '在资源管理器中显示'
        : '打开所在文件夹'
  }
  return fileManagerName === 'finder'
    ? 'Reveal in Finder'
    : fileManagerName === 'explorer'
      ? 'Reveal in File Explorer'
      : 'Open Containing Folder'
}

// The titlebar is a window drag region, so the button cannot rely on
// `#titlebar:hover`. Its gate lives on the file title instead; this keeps the
// label and the disabled state in sync with the loaded document.
// --- Markdown source / WYSIWYG toggle ---
function updateSourceToggle(): void {
  const btn = sourceToggleBtnEl()
  btn.classList.toggle('active', sourceModeActive)
  const label = sourceModeActive
    ? (isChinese() ? '切换回所见即所得' : 'Switch to WYSIWYG')
    : (isChinese() ? '切换 Markdown 源码' : 'Switch to Markdown source')
  setToolbarTip(btn, label)
}

function updateUiLanguage(): void {
  const zh = isChinese()
  document.documentElement.lang = zh ? 'zh-CN' : 'en'
  document.title = 'ColaMD CT'
  untitledName = zh ? '未命名' : 'Untitled'
  fileTabEl().textContent = zh ? '文件' : 'Files'
  outlineTabEl().textContent = zh ? '大纲' : 'Outline'
  setToolbarTip(fileToggleBtnEl(), zh ? '显示 / 隐藏文件列表 (⌘\\)' : 'Show / Hide File List (⌘\\)')
  // ColaMD CT：快速设置栏的六个模块按钮，提示语跟着界面语言走
  const quickBar = document.getElementById('quick-bar')
  if (quickBar) quickBar.setAttribute('aria-label', zh ? '快速设置栏' : 'Quick Toolbar')
  for (const module of MENU_MODULES) {
    const button = document.getElementById(`app-menu-btn-${module.id}`)
    if (button) setToolbarTip(button, zh ? module.zh : module.en)
  }
  updateSourceToggle()
  updateWordCount()
}
function scrollRatio(el: HTMLElement): number {
  const range = el.scrollHeight - el.clientHeight
  return range > 0 ? el.scrollTop / range : 0
}

function restoreScrollRatio(el: HTMLElement, ratio: number): void {
  const range = el.scrollHeight - el.clientHeight
  el.scrollTop = Math.max(0, Math.min(range, range * ratio))
}

function caretViewportFraction(top: number | null, height: number): number {
  return top !== null && top >= 0 && top < height ? top / height : 1 / 3
}

function caretViewportOffset(fraction: number, height: number, lineHeight: number): number {
  const margin = Math.min(lineHeight * 2, height / 3)
  return Math.max(margin, Math.min(height - margin, fraction * height))
}

function toggleSourceMode(): void {
  commitCellEdit(null)
  if (sourceModeActive) {
    const ta = sourceEl()
    const { selectionStart, selectionEnd, selectionDirection } = ta
    const backward = selectionDirection === 'backward'
    const head = backward ? selectionStart : selectionEnd
    const fraction = caretViewportFraction(sourcePositionTop(ta, head) - ta.scrollTop, ta.clientHeight)
    exitSourceMode()
    setMarkdownProgrammatically(ta.value)
    // 源码与编辑器缓冲区是同一份字节，偏移直接对得上：光标回到源码里停的位置
    const view = getEditorView()
    if (view) {
      view.dispatch({
        selection: { anchor: backward ? selectionEnd : selectionStart, head },
        effects: EditorView.scrollIntoView(head, {
          y: 'start',
          yMargin: caretViewportOffset(fraction, view.scrollDOM.clientHeight, view.defaultLineHeight),
        }),
      })
      const { doc, selection } = view.state
      const tabId = activeTabId
      // Let the newly visible viewport finish drawing before focus creates its
      // native selection. Focus handlers dispatch, so leave CM's write phase.
      view.requestMeasure({
        key: toggleSourceMode,
        read: () => null,
        write: () => queueMicrotask(() => {
          if (!sourceModeActive && activeTabId === tabId && view.state.doc === doc && view.state.selection.eq(selection)) view.focus()
        }),
      })
    }
  } else {
    const view = getEditorView()
    const main = view?.state.selection.main
    const rect = main && view?.coordsAtPos(main.head, main.assoc || 1)
    const scroller = editorScroller()
    const fraction = caretViewportFraction(rect ? rect.top - scroller.getBoundingClientRect().top - scroller.clientTop : null, scroller.clientHeight)
    enterSourceMode(getMarkdown())
    // 写入 value 会把光标挪到文末，焦点给了却停在那儿，一打字就跳到底
    const ta = sourceEl()
    if (main) ta.setSelectionRange(main.from, main.to, main.head < main.anchor ? 'backward' : 'forward')
    ta.focus({ preventScroll: true })
    const head = main?.head ?? ta.selectionEnd
    const style = getComputedStyle(ta)
    const lineHeight = Number.parseFloat(style.lineHeight) || Number.parseFloat(style.fontSize)
    ta.scrollTop = Math.max(0, sourcePositionTop(ta, head) - caretViewportOffset(fraction, ta.clientHeight, lineHeight))
  }
  updateWordCount()
  scheduleOutlineUpdate()
  if (activeSearchPanel?.isVisible()) activeSearchPanel.refresh(false)
}

function cancelPendingPanelHide(): void {
  panelHideCleanup?.()
  panelHideCleanup = null
}

function hidePanelAfterTransition(panel: HTMLElement): void {
  const finish = () => {
    cleanup()
    // A second toggle may have re-opened the panel while the close transition
    // was still in flight. Only the state that is still closed may hide it.
    if (!document.body.classList.contains('show-file-panel')) panel.hidden = true
  }
  const onTransitionEnd = (event: TransitionEvent) => {
    if (event.target === panel && event.propertyName === 'transform') finish()
  }
  const timeout = window.setTimeout(finish, PANEL_HIDE_FALLBACK_MS)
  const cleanup = () => {
    window.clearTimeout(timeout)
    panel.removeEventListener('transitionend', onTransitionEnd)
    if (panelHideCleanup === cleanup) panelHideCleanup = null
  }
  panel.addEventListener('transitionend', onTransitionEnd)
  panelHideCleanup = cleanup
}

function updatePanelVisibility(): void {
  const show = !manualHidden
  const panel = filePanelEl()
  cancelPendingPanelHide()

  if (show) {
    // Start from the off-canvas CSS state, then enter it on the next style
    // change. Reading offsetWidth deliberately commits that start position,
    // otherwise display:none → visible would skip the opening transition.
    panel.hidden = false
    panel.setAttribute('aria-hidden', 'false')
    if (!document.body.classList.contains('show-file-panel')) {
      if (panelMotionReady) void panel.offsetWidth
      document.body.classList.add('show-file-panel')
    }
  } else {
    // A delayed `hidden` keeps the exit motion visible. If a file-row button
    // owned focus, move it out before exposing an aria-hidden subtree.
    if (panel.contains(document.activeElement)) fileToggleBtnEl().focus()
    panel.setAttribute('aria-hidden', 'true')
    document.body.classList.remove('show-file-panel')
    if (panelMotionReady && !panel.hidden && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      hidePanelAfterTransition(panel)
    } else {
      panel.hidden = true
    }
  }

  fileToggleBtnEl().classList.toggle('active', show)
  fileListEl().hidden = panelMode !== 'files'
  outlineListEl().hidden = panelMode !== 'outline'
  fileTabEl().classList.toggle('active', panelMode === 'files')
  fileTabEl().setAttribute('aria-selected', String(panelMode === 'files'))
  outlineTabEl().classList.toggle('active', panelMode === 'outline')
  outlineTabEl().setAttribute('aria-selected', String(panelMode === 'outline'))

  // Avoid animating a restored visible panel on the initial paint. Every later
  // keyboard/menu/button toggle uses the same motion.
  if (!panelMotionReady) {
    requestAnimationFrame(() => {
      panelMotionReady = true
      document.body.classList.add('panel-motion-ready')
    })
  }
}

function setPanelMode(mode: 'files' | 'outline'): void {
  panelMode = mode
  updatePanelVisibility()
  if (mode === 'outline') renderOutline()
}

interface OutlineItem {
  level: number
  title: string
  raw: string
  line?: number
}

let outlineDialect = { inlineMath: true, looseEmphasis: true }
let renderedOutlineDialectKey = ''

function outlineFromLines(lines: Iterable<string>): OutlineItem[] {
  const items: OutlineItem[] = []
  let fence: { char: string; length: number } | null = null
  let index = 0
  for (const line of lines) {
    // 兼容引用块内的围栏代码块（`> ```python`），避免其中的 `# 注释` 被误判为标题
    const fenceMatch = /^(?:[ \t]*>[ \t]*)*[ \t]{0,3}(`{3,}|~{3,})/.exec(line)
    if (fenceMatch) {
      const marker = fenceMatch[1]
      if (!fence) {
        fence = { char: marker[0], length: marker.length }
      } else if (marker[0] === fence.char && marker.length >= fence.length) {
        fence = null
      }
      index++
      continue
    }
    if (!fence) {
      // 兼容普通标题以及列表/引用容器内嵌的 ATX 标题（如 `1. ## 标题`、`- ### 标题`、`> ## 标题`）
      const body = line
        .replace(/^(?:[ \t]*>[ \t]*)+/, '')
        .replace(/^[ \t]{0,3}(?:[-*+]|\d{1,9}[.)])[ \t]+/, '')
      const match = /^[ \t]{0,3}(#{1,6})[ \t]+(.+?)(?:\s+#+)?\s*$/.exec(body)
      if (match) {
        const raw = match[2].trim()
        const title = raw.replace(/!?(?:\[([^\]]*)\])\([^)]*\)/g, '$1').replace(/[*_`]/g, '').trim()
        if (title) items.push({ level: match[1].length, title, raw, line: index })
      }
    }
    index++
  }
  return items
}

function sourceOutline(content: string): OutlineItem[] {
  return outlineFromLines(content.split(/\r?\n/))
}

function visualOutline(): OutlineItem[] {
  const view = getEditorView()
  if (!view) return []
  return outlineFromLines(view.state.doc.iterLines())
}

function outlineVisible(): boolean {
  return !manualHidden && panelMode === 'outline'
}

function ensureOutlineDelegation(list: HTMLElement): void {
  if (outlineListDelegated) return
  outlineListDelegated = true
  list.addEventListener('click', (event) => {
    const button = (event.target as HTMLElement).closest('button[data-heading-index]') as HTMLButtonElement | null
    if (!button) return
    const index = Number(button.dataset.headingIndex)
    if (!Number.isFinite(index)) return
    const current = (sourceModeActive ? sourceOutline(sourceEl().value) : visualOutline())[index]
    if (!current) return
    if (sourceModeActive) {
      beginOutlineJump()
      const source = sourceEl()
      const lineHeight = Number.parseFloat(getComputedStyle(source).lineHeight) || 24
      source.scrollTop = Math.max(0, (current.line ?? 0) * lineHeight - lineHeight)
      source.focus()
      revealSourceHeading(source, current.line ?? 0)
    } else if (current.line !== undefined) {
      beginOutlineJump()
      jumpToLine(current.line)
    }
    setActiveOutlineIndex(index)
  })
}

function sameOutlineStructure(a: readonly OutlineItem[], b: readonly OutlineItem[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i].level !== b[i].level || a[i].raw !== b[i].raw) return false
  }
  return true
}

function renderOutline(): void {
  if (!outlineVisible()) return
  const list = outlineListEl()
  ensureOutlineDelegation(list)
  const nextItems = sourceModeActive ? sourceOutline(sourceEl().value) : visualOutline()
  const dialectKey = `${outlineDialect.inlineMath ? 1 : 0}:${outlineDialect.looseEmphasis ? 1 : 0}`

  // 标题文本、层级与方言未变（正文打字）：跳过全量 DOM 重建，仅更新行号
  if (
    dialectKey === renderedOutlineDialectKey
    && outlineButtons.length === nextItems.length
    && sameOutlineStructure(outlineItems, nextItems)
  ) {
    outlineItems = nextItems
    applyOutlineActive()
    scheduleOutlineActiveSync()
    return
  }

  renderedOutlineDialectKey = dialectKey
  outlineItems = nextItems
  outlineButtons = []
  activeOutlineButton = null
  list.innerHTML = ''
  if (outlineItems.length === 0) {
    outlineActiveIndex = -1
    return
  }
  const frag = document.createDocumentFragment()
  outlineItems.forEach((item, index) => {
    const entry = document.createElement('li')
    const button = document.createElement('button')
    button.dataset.headingIndex = String(index)
    button.type = 'button'
    const label = document.createElement('span')
    label.className = 'outline-entry-label'
    renderOutlineInline(label, item.raw, outlineDialect.inlineMath, outlineDialect.looseEmphasis)
    button.appendChild(label)
    button.title = item.title
    button.style.paddingLeft = `${8 + (item.level - 1) * 12}px`
    entry.appendChild(button)
    frag.appendChild(entry)
    outlineButtons.push(button)
  })
  list.appendChild(frag)
  applyOutlineActive()
  scheduleOutlineActiveSync()
}

function applyOutlineActive(): void {
  const next = outlineActiveIndex >= 0 && outlineActiveIndex < outlineButtons.length
    ? outlineButtons[outlineActiveIndex]
    : null
  if (activeOutlineButton && activeOutlineButton !== next) {
    activeOutlineButton.classList.remove('active')
  }
  if (next) {
    next.classList.add('active')
    revealOutlineEntry(next)
  }
  activeOutlineButton = next
}

// Manual reveal of the active entry inside the panel. scrollIntoView() must
// not be used here: it would also interrupt the smooth scroll of the content
// pane started by an outline click, so only the panel's own scroller moves.
function revealOutlineEntry(button: HTMLButtonElement): void {
  const panel = filePanelEl()
  const panelTop = panel.getBoundingClientRect().top
  const top = button.getBoundingClientRect().top - panelTop + panel.scrollTop
  const bottom = top + button.offsetHeight
  if (top < panel.scrollTop) {
    panel.scrollTop = top
  } else if (bottom > panel.scrollTop + panel.clientHeight) {
    panel.scrollTop = bottom - panel.clientHeight
  }
}

function beginOutlineJump(): void {
  outlineJumping = true
  if (outlineJumpTimer) clearTimeout(outlineJumpTimer)
  outlineJumpStartTop = (sourceModeActive ? sourceEl() : editorScroller()).scrollTop
  // scrollend releases the lock earlier; this fallback exists for the
  // no-scroll case. Re-arming while the position keeps changing keeps long
  // smooth jumps locked for their whole duration (review on #68).
  outlineJumpTimer = setTimeout(releaseOutlineJumpIfSettled, 1500)
}

function releaseOutlineJumpIfSettled(): void {
  if (!outlineJumping) return
  const top = (sourceModeActive ? sourceEl() : editorScroller()).scrollTop
  if (top !== outlineJumpStartTop) {
    outlineJumpStartTop = top
    outlineJumpTimer = setTimeout(releaseOutlineJumpIfSettled, 400)
    return
  }
  endOutlineJump()
}

function endOutlineJump(): void {
  if (!outlineJumping) return
  outlineJumping = false
  if (outlineJumpTimer) {
    clearTimeout(outlineJumpTimer)
    outlineJumpTimer = null
  }
  scheduleOutlineActiveSync()
}

function setActiveOutlineIndex(index: number): void {
  if (index === outlineActiveIndex) return
  outlineActiveIndex = index
  applyOutlineActive()
}

function scheduleOutlineActiveSync(): void {
  if (!outlineVisible()) return
  if (outlineJumping) return
  if (outlineSyncQueued) return
  outlineSyncQueued = true
  requestAnimationFrame(() => {
    outlineSyncQueued = false
    const view = getEditorView()
    const viewport = view?.viewport
    syncOutlineActive()
    // CodeMirror 在同一帧里按新的滚动位置重排，排完才修正它自己记的视口。视口在这一帧
    // 里变了，说明量的时候它还没跟上，再等一帧补量一次（见 visualActiveIndex）。
    if (!sourceModeActive && view && view.viewport !== viewport) scheduleOutlineActiveSync()
  })
}

// Scrollspy: highlight the outline entry for the section at the top of the
// viewport so the outline tracks reading progress (#64).
function syncOutlineActive(): void {
  if (outlineItems.length === 0) return
  setActiveOutlineIndex(sourceModeActive ? sourceActiveIndex() : visualActiveIndex())
}

// 视觉模式下的阅读进度：视口顶部的阅读线落在哪一节，就高亮哪一条。
//
// 旧实现找的是 DOM 里的 <h1>…<h6> 元素（ProseMirror 会把标题渲成真标签）。CodeMirror 不产
// 生这些元素，标题只是带装饰的一行文字，所以按标题那一行的位置来算。
//
// 位置必须量真实 DOM（coordsAtPos），不能用 lineBlockAt 的正文坐标（2026-11-24 用户第三次
// 报「高亮不跟随」才查出来）：lineBlockAt 的 top 是 CodeMirror 的高度表累加出来的，而高度表
// 只量过**滚到过的地方**，没滚到的块按「一行文字」估。表格、代码块、图片、公式都比一行
// 文字高得多，于是文档前半段只要有一块没量过的，后面每条标题的估算位置都偏——实测带
// 表格和代码块的笔记，高亮差一到两节（真实在第 3 节，高亮停在第 4 节）。纯文字的文档
// 估得准，所以离屏验收一直是绿的。
//
// 现在只信三样东西：
//   - 视口上方的标题（起点在 view.viewport.from 之前）：一定在阅读线上方，不用量；
//   - 视口里的标题：coordsAtPos 量它在滚动容器里的真实纵向位置，与阅读线比；
//   - 视口下方的标题：一定在阅读线下面，到此为止。
// 视口里的位置偶尔量不到（那一帧还没排出来）才退回估算值，下一帧再补量。
function visualActiveIndex(): number {
  const view = getEditorView()
  if (!view || outlineItems.length === 0) return -1
  const container = editorScroller()
  const atBottom = container.scrollTop + container.clientHeight >= container.scrollHeight - 2
  if (atBottom) return outlineItems.length - 1
  const threshold = Math.min(96, container.clientHeight * 0.2)
  const viewport = view.viewport
  const doc = view.state.doc
  const scrollerTop = container.getBoundingClientRect().top + container.clientTop

  // 二分定位首个 pos >= viewport.from 的标题，视口上方之前的最后一条直接作为基线
  let lo = 0
  let hi = outlineItems.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    const line = outlineItems[mid].line
    if (line === undefined || line >= doc.lines) {
      lo = mid + 1
      continue
    }
    const pos = doc.line(line + 1).from
    if (pos < viewport.from) lo = mid + 1
    else hi = mid
  }
  let index = lo > 0 ? lo - 1 : -1
  for (let i = lo; i < outlineItems.length; i += 1) {
    const line = outlineItems[i].line
    if (line === undefined || line >= doc.lines) continue
    const pos = doc.line(line + 1).from
    if (pos >= viewport.to) break
    const rect = view.coordsAtPos(pos)
    const top = rect ? rect.top - scrollerTop : view.lineBlockAt(pos).top - container.scrollTop
    if (top > threshold) break
    index = i
  }
  return index
}

function sourceActiveIndex(): number {
  const source = sourceEl()
  const lineHeight = Number.parseFloat(getComputedStyle(source).lineHeight) || 24
  const firstLine = Math.round(source.scrollTop / lineHeight)
  let index = -1
  for (let i = 0; i < outlineItems.length; i += 1) {
    if ((outlineItems[i].line ?? 0) > firstLine + 1) break
    index = i
  }
  return index
}

// Source mode cannot render a heading band; selecting the heading line gives
// the same "you have arrived" feedback as the visual flash (#64).
function revealSourceHeading(source: HTMLTextAreaElement, line: number): void {
  let start = 0
  for (let i = 0; i < line; i += 1) {
    const next = source.value.indexOf('\n', start)
    if (next === -1) {
      start = source.value.length
      break
    }
    start = next + 1
  }
  const end = source.value.indexOf('\n', start)
  source.setSelectionRange(start, end === -1 ? source.value.length : end)
}

function scheduleOutlineUpdate(immediate = false): void {
  if (!outlineVisible()) return
  if (immediate) {
    if (outlineUpdateTimer) {
      clearTimeout(outlineUpdateTimer)
      outlineUpdateTimer = null
    }
    if (outlineUpdateRaf) return
    outlineUpdateRaf = true
    requestAnimationFrame(() => {
      outlineUpdateRaf = false
      renderOutline()
    })
    return
  }
  if (outlineUpdateTimer) clearTimeout(outlineUpdateTimer)
  outlineUpdateTimer = setTimeout(() => {
    outlineUpdateTimer = null
    renderOutline()
  }, 100)
}

function togglePanel(): void {
  manualHidden = !manualHidden
  localStorage.setItem('file-panel-hidden', manualHidden ? '1' : '0')
  updatePanelVisibility()
}

// Drag the panel's inner edge to resize it; the width clamps to the
// FILE_PANEL_* range and persists on release. Pointer capture keeps the drag
// alive over iframes and selected text.
function initPanelResize(): void {
  const resizer = document.getElementById('panel-resizer') as HTMLDivElement | null
  if (!resizer) return
  resizer.addEventListener('pointerdown', (event) => {
    event.preventDefault()
    resizer.setPointerCapture(event.pointerId)
    resizer.classList.add('dragging')
    document.body.classList.add('panel-resizing')
    // The width is the pointer's distance from the edge the panel hangs off, and
    // that edge is not always the right one (#118): measuring the left side from
    // the window's right edge pinned the panel to the maximum on the first move.
    const onLeft = document.body.classList.contains('panel-left')
    let width = filePanelWidth
    const move = (moveEvent: PointerEvent) => {
      width = clampFilePanelWidth(onLeft ? moveEvent.clientX : window.innerWidth - moveEvent.clientX)
      applyFilePanelWidth(width)
    }
    const finish = () => {
      resizer.removeEventListener('pointermove', move)
      resizer.removeEventListener('pointerup', finish)
      resizer.removeEventListener('pointercancel', finish)
      resizer.classList.remove('dragging')
      document.body.classList.remove('panel-resizing')
      localStorage.setItem('file-panel-width', String(width))
    }
    resizer.addEventListener('pointermove', move)
    resizer.addEventListener('pointerup', finish)
    resizer.addEventListener('pointercancel', finish)
  })
}

function updateFileTitle(): void {
  // The filename is shown by the tab; the window title is the only place left
  // that needs it spelled out (there is no centred title in the title bar).
  const name = currentFilePath ? (currentFilePath.split(/[\\/]/).pop() || currentFilePath) : (isChinese() ? '未命名' : 'Untitled')
  document.title = name
}

// --- File panel: one root, expanded downward ---
// The root is the open document's directory and `..` stays the one way back
// up; a directory is read only when it is expanded, so a deep tree costs
// nothing until the reader asks for it. Expansion lives in memory only — no
// workspace, nothing restored on the next launch.
const PANEL_INDENT = 12
let panelRoot: import('../preload/index').SiblingFile[] = []
const panelChildren = new Map<string, import('../preload/index').SiblingFile[]>()
const panelExpanded = new Set<string>()
const panelLoading = new Set<string>()

type PanelRow = {
  file: import('../preload/index').SiblingFile
  depth: number
  expandable: boolean
  expanded: boolean
  empty: boolean
}

// Flatten the expanded tree into visible rows. Rendering stays a flat list, so
// hover, active state and hit-testing keep working the way they always have.
function panelRows(): PanelRow[] {
  const rows: PanelRow[] = []
  const walk = (entries: import('../preload/index').SiblingFile[], depth: number): void => {
    for (const file of entries) {
      const expanded = file.kind === 'directory' && panelExpanded.has(file.path)
      rows.push({ file, depth, expandable: file.kind === 'directory', expanded, empty: false })
      if (!expanded) continue
      const children = panelChildren.get(file.path)
      if (!children) {
        void loadPanelDirectory(file.path)
        continue
      }
      if (children.length === 0) rows.push({ file, depth: depth + 1, expandable: false, expanded: false, empty: true })
      else walk(children, depth + 1)
    }
  }
  walk(panelRoot, 0)
  return rows
}

function loadPanelDirectory(dir: string): void {
  if (panelLoading.has(dir)) return
  panelLoading.add(dir)
  void window.electronAPI.listDirectory(dir).then((children) => {
    panelLoading.delete(dir)
    if (!children) return
    panelChildren.set(dir, children)
    renderFileList(panelRoot)
  })
}

function togglePanelDirectory(dir: string): void {
  if (panelExpanded.has(dir)) panelExpanded.delete(dir)
  else {
    panelExpanded.add(dir)
    loadPanelDirectory(dir)
  }
  renderFileList(panelRoot)
}

function renderFileList(files: import('../preload/index').SiblingFile[]): void {
  panelRoot = files
  hideTip()
  const list = fileListEl()
  list.innerHTML = ''
  for (const row of panelRows()) {
    const li = document.createElement('li')
    const indent = 8 + row.depth * PANEL_INDENT
    if (row.empty) {
      const empty = document.createElement('div')
      empty.className = 'file-empty'
      empty.style.paddingLeft = `${indent}px`
      empty.textContent = isChinese() ? '这个文件夹是空的' : 'This folder is empty'
      li.appendChild(empty)
      list.appendChild(li)
      continue
    }
    const f = row.file
    const btn = document.createElement('button')
    btn.style.paddingLeft = `${indent}px`
    const chevron = document.createElement('span')
    chevron.className = `file-entry-chevron${row.expanded ? ' expanded' : ''}${f.kind === 'parent' ? ' back' : ''}`
    chevron.setAttribute('aria-hidden', 'true')
    // Same 10-unit box and stroke as the expander chevrons: drawing the way back
    // in a 16-unit box scaled into the same 10px slot made it smaller and its
    // stroke lighter, so the two arrows read as different controls (2026-09-15).
    if (f.kind === 'parent') chevron.innerHTML = '<svg viewBox="0 0 10 10"><path d="M8.5 5H2M4.5 2.5 2 5l2.5 2.5"/></svg>'
    else if (row.expandable) chevron.innerHTML = '<svg viewBox="0 0 10 10"><path d="M3.5 1.5 7 5l-3.5 3.5"/></svg>'
    const icon = document.createElement('span')
    icon.className = `file-entry-icon ${f.kind}`
    icon.setAttribute('aria-hidden', 'true')
    icon.innerHTML = f.kind === 'directory'
      ? '<svg viewBox="0 0 16 16"><path d="M2.5 4.5h4l1.5 1.5h6v6.5h-11.5z"/><path d="M2.5 4.5v-1h4l1.5 1.5"/></svg>'
      : '<svg viewBox="0 0 16 16"><path d="M4 2.5h5l3 3v8H4z"/><path d="M9 2.5v3h3"/></svg>'
    const label = document.createElement('span')
    label.className = 'file-entry-name'
    // Words, not two dots: the row has the space and ".." never said where it goes.
    label.textContent = f.kind === 'parent' ? (isChinese() ? '返回' : 'Back') : f.name
    btn.addEventListener('mouseenter', () => {
      // Only a name that is actually cut off is worth a label; one that fits
      // says itself. No marquee: sliding the name under the icon to read it
      // covers the row it belongs to.
      if (label.scrollWidth <= label.clientWidth + 1) return
      scheduleTip(btn, label.textContent ?? '', 'right', ROW_TIP_DELAY)
    })
    btn.addEventListener('mouseleave', hideTip)
    btn.title = f.kind === 'directory'
      ? (isChinese()
          ? `${row.expanded ? '收起' : '展开'} ${f.name}`
          : `${row.expanded ? 'Collapse' : 'Expand'} ${f.name}`)
      : f.kind === 'parent' ? (isChinese() ? '返回上级目录' : 'Go to parent directory') : f.name
    btn.dataset.path = f.path
    btn.dataset.kind = f.kind
    btn.classList.toggle('directory', f.kind === 'directory')
    btn.classList.toggle('parent', f.kind === 'parent')
    if (f.path === currentFilePath) btn.classList.add('active')
    // The way back sits in the expander's column and its name takes the icon's,
    // so the row reads left to right like every other one instead of hanging a
    // column in. It has no icon of its own, which is why no slot is skipped.
    if (f.kind === 'parent') btn.append(chevron, label)
    else btn.append(chevron, icon, label)
    li.appendChild(btn)
    list.appendChild(li)
  }
  // ColaMD CT（2026-11-23 修「文件栏不跟随」）：当前文件的那一行滚进面板视野，
  // 长目录里打开深层文件时才看得见它被标出来。与大纲的 revealOutlineEntry 同一套
  // 手动滚动（不用 scrollIntoView，避免牵动正文滚动）。
  const activeRow = list.querySelector('button.active')
  if (activeRow instanceof HTMLButtonElement) {
    const panel = filePanelEl()
    const top = activeRow.getBoundingClientRect().top - panel.getBoundingClientRect().top + panel.scrollTop
    const bottom = top + activeRow.offsetHeight
    if (top < panel.scrollTop) panel.scrollTop = top
    else if (bottom > panel.scrollTop + panel.clientHeight) panel.scrollTop = bottom - panel.clientHeight
  }
}

async function refreshSiblings(): Promise<void> {
  const files = await window.electronAPI.listSiblings()
  if (files) renderFileList(files)
}

function enterSourceMode(content: string, ratio = 0): void {
  sourceModeActive = true
  editorEl().classList.add('hidden')
  const ta = sourceEl()
  ta.classList.add('visible')
  ta.value = content
  restoreScrollRatio(ta, ratio)
  updateSourceToggle()
}

function exitSourceMode(): void {
  sourceModeActive = false
  editorEl().classList.remove('hidden')
  sourceEl().classList.remove('visible')
  updateSourceToggle()
}

const LARGE_DOCUMENT_SOURCE_THRESHOLD = 512 * 1024

// 一份完整的文件从磁盘到达：打开，或外部改写之后的重载。
//
// 文本优先之后属性区不再需要拆出来单独保管：它本来就是正文开头的几行，编辑器原样
// 拿着它，保存时原样写回去。这个函数现在只做一件事：记下行尾。
function takeFrontmatter(fileText: string): string {
  activeFrontmatter = ''
  activeLineEnding = fileText.includes('\r\n') ? '\r\n' : '\n'
  return fileText
}

function setContent(content: string, flushHistory = false): void {
  const body = takeFrontmatter(content)
  if (body.length >= LARGE_DOCUMENT_SOURCE_THRESHOLD) {
    // 装饰层是**整篇**重算的（live-preview 的 StateField），半兆以上的文档每次敲键都要
    // 重算一遍全篇，打字会卡。所以超大文件仍然进源码模式——渲染不参与，编辑就快。
    // （旧核心的理由是「ProseMirror 会把整篇渲染出来」，那条早就不成立了。）
    enterSourceMode(body)
    updateWordCount(body)
    return
  }
  exitSourceMode()
  setMarkdownProgrammatically(body, flushHistory)
  updateWordCount(body)
}

function getContent(): string {
  if (sourceModeActive) return sourceEl().value
  return getMarkdown()
}

// What belongs in the file: the properties block untouched, then the document
// in the line endings the file already used.
function getFileContent(): string {
  const body = getContent()
  return activeFrontmatter + (activeLineEnding === '\r\n' ? body.replace(/\r?\n/g, '\r\n') : body)
}

/**
 * 导出前把编辑器的痕迹收起来，导出后放回去。
 *
 * 「痕迹」有两样：光标所在那一行会显形源码（光标停在标题上，导出的就是 `# 标题`），
 * 以及光标与选区本身。两样都不是文档的内容。
 */
async function withCleanExport<T>(run: () => Promise<T>): Promise<T> {
  setCleanExport(true)
  document.body.classList.add('exporting')
  try {
    return await run()
  } finally {
    setCleanExport(false)
    document.body.classList.remove('exporting')
  }
}

/**
 * 导出前把窗口摆成「纸」，导完收回去。
 *
 * 两件事：
 * ① 藏起编辑器的痕迹：当前行不再显形源码（状态层开关），光标、选区、属性区由
 *    `body.exporting` 交给 CSS。导出的是一篇文档，不是编辑器此刻的样子。
 * ② 摊平成块流，等 CodeMirror 把整篇渲染出来。不做这一步，快照里只有当前视口那一屏。
 */
async function withExportLayout<T>(run: () => Promise<T>): Promise<T> {
  setCleanExport(true)
  document.body.classList.add('exporting')
  try {
    await enterPaperLayout()
    return await run()
  } finally {
    exitPaperLayout()
    setCleanExport(false)
    document.body.classList.remove('exporting')
  }
}

function getExportSnapshot(content: string): {
  content: string
  html: string
  document: string
  styles: string
  bodyClass: string
  background: string
} {
  let styles = ''
  for (const sheet of Array.from(document.styleSheets)) {
    try {
      styles += Array.from(sheet.cssRules).map((rule) => rule.cssText).join('\n') + '\n'
    } catch {
      // Ignore stylesheets that the browser marks as inaccessible.
    }
  }
  const editorRoot = document.querySelector<HTMLElement>('#editor .cm-content')
  // 导出交出去的是屏幕上这份 DOM：放大状态会跟着出去（纸上只剩图的一角），那排缩放按钮
  // 也会被一起画上去。序列化的这会儿还原视口、藏掉控件，完事立刻恢复（见 withDiagramZoomPaused）。
  return withDiagramZoomPaused(() => ({
    content,
    // 图片与 PDF 导出要的是「和屏幕上一模一样」，所以仍旧交编辑器那份 DOM；
    // HTML 导出交的是**一篇文档**：语义标签，没有编辑器自己的类名和行结构。
    html: editorRoot?.innerHTML ?? '',
    document: editorRoot ? documentHTMLFrom(editorRoot) : '',
    styles,
    bodyClass: Array.from(document.body.classList)
      .filter((name) => name !== 'show-file-panel' && name !== 'paper')
      .join(' '),
    background: getComputedStyle(document.body).backgroundColor,
  }))
}

async function exportCurrentHTML(): Promise<void> {
  commitCellEdit(null)
  const wasSourceMode = sourceModeActive
  const sourceScrollRatio = wasSourceMode ? scrollRatio(sourceEl()) : 0
  const content = getContent()

  // Render the latest source text before taking the DOM snapshot, then restore
  // source mode so exporting does not change the user's editing context.
  if (wasSourceMode) {
    exitSourceMode()
    setMarkdownProgrammatically(content)
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => {
        requestAnimationFrame(() => resolve())
      })
    })
  }

  await withExportLayout(() => window.electronAPI.exportHTML(getExportSnapshot(content)))

  if (wasSourceMode) {
    enterSourceMode(content, sourceScrollRatio)
  }
}

async function exportCurrentImage(preset: 'desktop' | 'mobile'): Promise<void> {
  commitCellEdit(null)
  const wasSourceMode = sourceModeActive
  const sourceScrollRatio = wasSourceMode ? scrollRatio(sourceEl()) : 0
  const content = getContent()

  if (wasSourceMode) {
    exitSourceMode()
    setMarkdownProgrammatically(content)
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
    })
  }

  await withExportLayout(() => window.electronAPI.exportImage(getExportSnapshot(content), preset))

  if (wasSourceMode) enterSourceMode(content, sourceScrollRatio)
}

// 导出幻灯片 PDF: the file and the dialog belong to the main process, so it
// asks the window to become paper through this hook. The deck's rule holds here
// too — pages come from the RENDERED document — so source mode is rendered
// first, or the export would print whatever was on screen before it was typed.
window.__colamdSlidesExport = {
  enter: async () => {
    commitCellEdit(null)
    if (sourceModeActive) {
      const content = getContent()
      exitSourceMode()
      setMarkdownProgrammatically(content)
      await new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
      })
    }
    const mod = await loadSlidesExport()
    return mod.enterPrintLayout()
  },
  exit: () => { slidesExportMod?.exitPrintLayout() }
}

// 导出 PDF 打印的是**这个窗口本身**（主进程直接 printToPDF），所以两件事都得在
// 打印前做完：当前行的源码、光标、选区不该上纸；而且必须先把整篇渲染出来，
// 否则纸上只有当前视口那一屏（长文档导出截断的根因）。主进程 await 这个钩子。
/**
 * 导出 HTML 的那份内容。
 *
 * 导出要弹系统保存框，无头环境点不了，所以把「会被写进文件的那段 HTML」单独露出来：
 * 验收脚本（scripts/verify-features.mjs）拿它检查语义标签。只读，不改任何状态。
 */
window.__colamdExportDocumentHTML = (): string => {
  const root = document.querySelector<HTMLElement>('#editor .cm-content')
  return root ? documentHTMLFrom(root) : ''
}

window.__colamdPrintExport = {
  enter: async () => {
    commitCellEdit(null)
    setCleanExport(true)
    await enterPaperLayout()
  },
  exit: () => {
    exitPaperLayout()
    setCleanExport(false)
  }
}

// 放映幻灯片: the pages are the editor's own blocks, so the document has to be
// rendered before the deck starts. In source mode the rich text tree still holds
// whatever was there before the textarea was touched, and presenting that would
// be presenting the wrong document.
async function toggleSlideshow(): Promise<void> {
  const mod = await loadSlideshow()
  if (mod.isPresenting()) {
    mod.stopSlideshow()
    return
  }
  const wasSourceMode = sourceModeActive
  const sourceScrollRatio = wasSourceMode ? scrollRatio(sourceEl()) : 0
  const content = getContent()

  if (wasSourceMode) {
    exitSourceMode()
    setMarkdownProgrammatically(content)
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
    })
  }

  const started = mod.startSlideshow({
    onStart: () => {
      setEditorEditable(false)
      void window.electronAPI.setSlideshowFullscreen(true)
    },
    onExit: () => {
      setEditorEditable(true)
      void window.electronAPI.setSlideshowFullscreen(false)
      if (wasSourceMode) enterSourceMode(content, sourceScrollRatio)
    }
  })
  // Nothing to present (an empty document has no page): put the user back where
  // they were instead of leaving them in a mode that did not open.
  if (!started && wasSourceMode) enterSourceMode(content, sourceScrollRatio)
}

async function init(): Promise<void> {
  const api = window.electronAPI
  const isMac = /^Mac/i.test(navigator.platform)
  // macOS keeps its own overlay scrollbars (drawn while you scroll, no layout
  // space, never in the way). The thin custom scrollbar is only for Windows and
  // Linux, where the platform default is a chunky always-on bar.
  if (!isMac) document.body.classList.add('platform-non-mac')
  // Windows has no traffic lights on the left and draws its window controls inside
  // the row on the right (titleBarOverlay), so it needs both ends of the row told
  // apart from macOS.
  if (/Windows/i.test(navigator.userAgent)) {
    document.body.classList.add('platform-win')
  }
  const quickBar = document.getElementById('quick-bar')
  if (isMac && quickBar) {
    // ColaMD CT：macOS 在红绿灯正下方提供与 Windows 一致的 6 模块快速设置栏
    // （文件 / 编辑 / 格式 / 插入 / 视图 / 更多），离鼠标更近且多端操作逻辑统一
    document.body.classList.add('has-quick-bar')
    quickBar.hidden = false
    for (const module of MENU_MODULES) {
      const btn = document.getElementById(`app-menu-btn-${module.id}`)
      if (btn) {
        btn.removeAttribute('hidden')
        quickBar.appendChild(btn)
      }
    }
  } else {
    // Windows / Linux：6 个模块按钮留在标题栏左侧
    for (const module of MENU_MODULES) document.getElementById(`app-menu-btn-${module.id}`)?.removeAttribute('hidden')
  }
  const savedTheme = loadSavedTheme()
  const [language, fmName, bootSettings, customThemeCss] = await Promise.all([
    api.getLanguage(),
    api.getFileManagerName(),
    api.getSettings().catch(() => null),
    savedTheme.startsWith('custom:') ? api.loadThemeCSS(savedTheme.slice(7)) : Promise.resolve(null),
  ])
  fileManagerName = fmName
  setUiLanguage(language)
  if (savedTheme.startsWith('custom:')) {
    applyTheme(customThemeCss ? savedTheme : 'elegant', customThemeCss ?? undefined)
  } else {
    applyTheme(savedTheme)
  }
  applyEditorFont(loadSavedEditorFont())

  const searchPanel = new SearchPanel()
  activeSearchPanel = searchPanel
  searchPanel.setLanguage(language)
  api.onSearch(() => searchPanel.show())
  // 查找三件套：菜单（编辑→查找下一个/上一个/替换）经这三条 channel 进来
  api.onSearchNext(() => searchPanel.findNext())
  api.onSearchPrev(() => searchPanel.findPrev())
  api.onSearchReplace(() => searchPanel.showReplace())

  // --- 欢迎界面（启动模式 startup = 'welcome'，v2.7.25） ---
  // 主进程在 renderer-ready 后发 show-welcome（只有启动窗口）。任何文件落进
  // 窗口、点「新建文档」「打开文档…」或按 Esc 都收起；欢迎层压在空白文档上，
  // 收起即直接编辑。
  let welcomeVisible = false
  const hideWelcomeScreen = (): void => {
    if (!welcomeVisible) return
    welcomeVisible = false
    welcomeEl().hidden = true
  }
  const showWelcomeScreen = (): void => {
    welcomeVisible = true
    welcomeEl().hidden = false
    const zh = isChinese()
    const card = welcomeEl().querySelector('.welcome-card') as HTMLElement
    card.querySelector('.welcome-title')!.textContent = zh ? '欢迎使用 ColaMD CT' : 'Welcome to ColaMD CT'
    card.querySelector('.welcome-subtitle')!.textContent = zh ? 'Typora 手感增强版 Markdown 编辑器' : 'A Typora-parity Markdown editor'
    card.querySelector('.welcome-recent-title')!.textContent = zh ? '最近的文档' : 'Recent Documents'
    const newBtn = document.getElementById('welcome-new-btn') as HTMLButtonElement
    const openBtn = document.getElementById('welcome-open-btn') as HTMLButtonElement
    newBtn.textContent = zh ? '新建文档' : 'New Document'
    openBtn.textContent = zh ? '打开文档…' : 'Open Document…'
    newBtn.focus()
    // 最近文档：名字做主文字，所在目录做暗色提示（与模块菜单「最近打开」同款）
    void api.getRecentFiles().then((files) => {
      const list = document.getElementById('welcome-recent-list') as HTMLUListElement
      list.replaceChildren()
      if (files.length === 0) {
        const li = document.createElement('li')
        li.className = 'welcome-recent-empty'
        li.textContent = zh ? '还没有最近的文档' : 'No recent documents yet'
        list.appendChild(li)
        return
      }
      for (const path of files.slice(0, 8)) {
        const li = document.createElement('li')
        li.className = 'welcome-recent-item'
        li.tabIndex = 0
        const name = document.createElement('span')
        name.textContent = path.replace(/^.*[\\/]/, '')
        const dir = document.createElement('span')
        dir.className = 'welcome-recent-dir'
        dir.textContent = path.replace(/[\\/][^\\/]*$/, '')
        li.append(name, dir)
        li.addEventListener('click', () => {
          hideWelcomeScreen()
          void api.openFilePath(path)
        })
        li.addEventListener('keydown', (event) => {
          if (event.key !== 'Enter') return
          event.preventDefault()
          hideWelcomeScreen()
          void api.openFilePath(path)
        })
        list.appendChild(li)
      }
    })
  }
  api.onShowWelcome(() => showWelcomeScreen())
  document.getElementById('welcome-new-btn')!.addEventListener('click', () => {
    hideWelcomeScreen()
    focusEditor()
  })
  document.getElementById('welcome-open-btn')!.addEventListener('click', () => {
    hideWelcomeScreen()
    void api.appMenuAction('menu-open')
  })
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || !welcomeVisible) return
    event.preventDefault()
    hideWelcomeScreen()
    focusEditor()
  }, true)
  // Cmd/Ctrl+F 在页面这一层也接一次：菜单的快捷键是主路径（macOS 上由菜单先接走），
  // 但菜单被隐藏或平台不转发快捷键时，这个兜底能保证打开的仍是**我们自己的**面板，
  // 而不是 CodeMirror 自带那块只有英文的（它已经从编辑器扩展里摘掉了）。
  // Cmd/Ctrl+/ 同理接源码切换（CodeMirror 的注释绑定已摘掉）。页面 preventDefault 之后
  // 菜单的同名快捷键不会再触发；切换不是幂等的，两边都触发就等于没按。
  // 查找家族的其余键位（2026-11-25，两平台齐全度对齐）：
  //   F3 / Shift+F3        下一个 / 上一个（无修饰键，两平台一致）
  //   Ctrl/Cmd+G（+Shift） 下一个 / 上一个（macOS 系统惯例；Windows 的 Ctrl+G 同义）
  //   Ctrl+H               替换（Windows / Linux 惯例）
  //   Cmd+Shift+F          替换（macOS：Cmd+Option+F 被「脚注」占用、Cmd+H 撞「隐藏窗口」）
  const isMacPlatform = /^Mac/i.test(navigator.platform)
  document.addEventListener('keydown', (event) => {
    // F3 不带修饰键：输入类控件里不拦（改绑捕获层也不收裸键，这里同样放过）
    if (event.key === 'F3' && !event.metaKey && !event.ctrlKey && !event.altKey) {
      const target = event.target as HTMLElement | null
      const inTextField = target instanceof HTMLElement
        && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT'
          || (target.isContentEditable && !target.closest('.cm-content')))
      if (!inTextField) {
        event.preventDefault()
        if (event.shiftKey) searchPanel.findPrev()
        else searchPanel.findNext()
        return
      }
    }
    if (!(event.metaKey || event.ctrlKey) || event.altKey) return
    if (event.key === '/' && !event.shiftKey) {
      event.preventDefault()
      toggleSourceMode()
      return
    }
    const key = event.key.toLowerCase()
    if (key === 'g') {
      event.preventDefault()
      if (event.shiftKey) searchPanel.findPrev()
      else searchPanel.findNext()
      return
    }
    if (key === 'f') {
      if (event.shiftKey && isMacPlatform) {
        // macOS 的替换键位（带 Shift 的 F）要在查找之前判
        event.preventDefault()
        searchPanel.showReplace()
        return
      }
      if (event.shiftKey) return
      event.preventDefault()
      searchPanel.show()
      return
    }
    if (key === 'h' && !event.shiftKey && !isMacPlatform) {
      event.preventDefault()
      searchPanel.showReplace()
    }
  })
  api.onStepFont((delta) => {
    if (delta === 0) resetEditorFontSize()
    else stepEditorFontSize(delta)
  })
  // ⌘+ / ⌘- / ⌘0 在页面这一层也接一次，理由和 ⌘F 那条一样：菜单是主路径，菜单被隐藏或
  // 平台不转发快捷键时，这一层能接住。这三项调的是正文字号，界面尺寸不动（见 font-settings）。
  document.addEventListener('keydown', (event) => {
    if (!(event.metaKey || event.ctrlKey) || event.altKey) return
    const key = event.key
    const delta = key === '+' || key === '=' ? 1 : key === '-' || key === '_' ? -1 : key === '0' ? 0 : null
    if (delta === null) return
    event.preventDefault()
    if (delta === 0) resetEditorFontSize()
    else stepEditorFontSize(delta)
  })
  api.onFormatCommand((id) => {
    if (id === 'image' && sourceModeActive) {
      void api.pickImageFiles().then((picked) => {
        if (!picked || picked.length === 0) return
        insertPickedImagesInTextarea(sourceEl(), picked, () => {
          setDirty()
          updateWordCount()
          scheduleOutlineUpdate()
        })
      })
      return
    }
    runFormatCommand(id as FormatCommandId)
  })
  // 编辑模块的撤销/重做（editor:undo / editor:redo）：走 CodeMirror 的命令，与键盘
  // （Ctrl+Z / Ctrl+Y）同一份历史；源码模式下退回 textarea 的原生撤销。
  const runEditorHistory = (kind: 'undo' | 'redo'): void => {
    const source = sourceEl()
    if (source?.classList.contains('visible')) {
      source.focus()
      document.execCommand(kind)
      return
    }
    const view = getEditorView()
    if (view) void (kind === 'undo' ? undo(view) : redo(view))
  }
  api.onUndo(() => runEditorHistory('undo'))
  api.onRedo(() => runEditorHistory('redo'))
  // --- ColaMD CT：快捷键 / 偏好设置 / 表格菜单 / 图片文档路径 / 方言 ---
  setImageDocPathProvider(() => currentFilePath)
  setImagePlaceholderHandler((placeholder, replacement) => {
    const replaceInText = (text: string): string | null => {
      const at = text.indexOf(placeholder)
      if (at < 0) return null
      const removeEnd = replacement === '' && text[at + placeholder.length] === ' '
        ? at + placeholder.length + 1
        : at + placeholder.length
      return text.slice(0, at) + replacement + text.slice(removeEnd)
    }

    if (sourceModeActive) {
      const ta = sourceEl()
      const at = ta.value.indexOf(placeholder)
      if (at >= 0) {
        const removeEnd = replacement === '' && ta.value[at + placeholder.length] === ' '
          ? at + placeholder.length + 1
          : at + placeholder.length
        const oldStart = ta.selectionStart ?? 0
        const oldEnd = ta.selectionEnd ?? oldStart
        const delta = replacement.length - (removeEnd - at)
        const scrollTop = ta.scrollTop
        ta.value = ta.value.slice(0, at) + replacement + ta.value.slice(removeEnd)
        if (oldStart >= at && oldEnd <= removeEnd) {
          ta.selectionStart = ta.selectionEnd = at + replacement.length
        } else {
          ta.selectionStart = oldStart > removeEnd ? oldStart + delta : oldStart
          ta.selectionEnd = oldEnd > removeEnd ? oldEnd + delta : oldEnd
        }
        ta.scrollTop = scrollTop
        setDirty()
        updateWordCount()
        scheduleOutlineUpdate()
        return true
      }
    }

    const activeView = getEditorView()
    if (!sourceModeActive && activeView && replacePlaceholderInEditorView(activeView, placeholder, replacement)) {
      return true
    }

    // 上传期间用户切到了别的标签页：去后台标签页的状态或文本里把占位符换掉
    for (const tab of tabs) {
      if (tab.id === activeTabId) continue
      if (tab.sourceMode) {
        const nextText = replaceInText(tab.sourceText)
        if (nextText !== null) {
          tab.sourceText = nextText
          tab.content = tab.frontmatter + (tab.lineEnding === '\r\n' ? nextText.replace(/\r?\n/g, '\r\n') : nextText)
          tab.dirty = true
          renderTabBar()
          return true
        }
      }
      if (tab.editorState) {
        const full = tab.editorState.doc.toString()
        const at = full.indexOf(placeholder)
        if (at >= 0) {
          const removeEnd = replacement === '' && full[at + placeholder.length] === ' '
            ? at + placeholder.length + 1
            : at + placeholder.length
          const sel = tab.editorState.selection.main
          const cursorInside = sel.from >= at && sel.to <= removeEnd
          tab.editorState = tab.editorState.update({
            changes: { from: at, to: removeEnd, insert: replacement },
            ...(cursorInside ? { selection: { anchor: at + replacement.length } } : {}),
          }).state
          const body = tab.editorState.doc.toString()
          tab.content = tab.frontmatter + (tab.lineEnding === '\r\n' ? body.replace(/\r?\n/g, '\r\n') : body)
          tab.dirty = true
          renderTabBar()
          return true
        }
      }
      const nextContent = replaceInText(tab.content)
      if (nextContent !== null) {
        tab.content = nextContent
        tab.dirty = true
        renderTabBar()
        return true
      }
    }
    return false
  })
  void initCommandKeymap()
  api.onOpenPreferences(() => { void openPreferencesModal() })
  /** 方言与表格设置落到编辑器（启动一次 + settings:changed 热切换共用）。 */
  const applyDialectSettings = (settings: AppSettings): void => {
    primeDialect(settings.markdown)
    setRememberTableWidths(settings.table?.rememberWidths ?? true)
    const density = settings.table?.defaultDensity ?? 'normal'
    document.body.classList.toggle('colamd-table-density-compact', density === 'compact')
    document.body.classList.toggle('colamd-table-density-relaxed', density === 'relaxed')
    const nextInlineMath = settings.markdown?.inlineMath ?? true
    const nextLoose = settings.markdown?.looseEmphasis ?? true
    const outlineDialectChanged =
      outlineDialect.inlineMath !== nextInlineMath || outlineDialect.looseEmphasis !== nextLoose
    outlineDialect = { inlineMath: nextInlineMath, looseEmphasis: nextLoose }
    const view = getEditorView()
    if (view) {
      view.dispatch({ effects: setDialectEffect.of({
        looseEmphasis: nextLoose,
        inlineMath: nextInlineMath,
        highlight: settings.markdown?.highlight ?? true,
      }) })
      remeasureView(view)
    }
    if (outlineDialectChanged && outlineVisible()) renderOutline()
  }
  const applyImageDisplaySettings = (settings: AppSettings): void => {
    const img = settings.image
    const align = img?.defaultAlign === 'center' || img?.defaultAlign === 'right' ? img.defaultAlign : 'left'
    const rawScale = typeof img?.defaultScale === 'number' && Number.isFinite(img.defaultScale)
      ? Math.min(1000, Math.max(10, Math.round(img.defaultScale)))
      : 100
    const opacityPct = typeof img?.defaultOpacity === 'number' && Number.isFinite(img.defaultOpacity)
      ? Math.min(100, Math.max(40, Math.round(img.defaultOpacity)))
      : 100
    document.documentElement.style.setProperty('--colamd-img-default-align', align)
    if (rawScale === 100) {
      document.documentElement.style.removeProperty('--colamd-img-default-scale')
      document.body.classList.remove('colamd-img-has-default-scale', 'colamd-img-default-oversize')
    } else {
      document.documentElement.style.setProperty('--colamd-img-default-scale', `${rawScale}%`)
      document.body.classList.add('colamd-img-has-default-scale')
      document.body.classList.toggle('colamd-img-default-oversize', rawScale > 100)
    }
    document.documentElement.style.setProperty('--colamd-img-default-opacity', opacityPct >= 100 ? '1' : String(Number((opacityPct / 100).toFixed(2))))
    document.body.classList.toggle('colamd-img-blend-light', Boolean(img?.blendLightBackground))
    getEditorView()?.requestMeasure()
  }
  if (bootSettings) {
    applyDialectSettings(bootSettings)
    applyImageDisplaySettings(bootSettings)
  }
  api.onSettingsChanged((settings) => {
    applyKeybindings(mergeAccelerators(settings.keybindings))
    applyDialectSettings(settings)
    applyImageDisplaySettings(settings)
  })
  api.onTableMenuAction((action) => {
    const view = getEditorView()
    if (view) runTableMenuAction(view, action as TableAction)
  })
  // ColaMD CT：图片右键菜单里改文档的那几个动作（缩放 / 编辑地址 / 图片信息）
  api.onImageMenuAction(({ action, from, to }) => {
    const view = getEditorView()
    if (view) applyImageMenuAction(view, from, to, action)
  })
  updateUiLanguage()

  await createEditor('editor', undefined, () => {
    if (!editorReady) return
    if (!applyingProgrammaticChange) setDirty()
    scheduleWordCountUpdate()
    scheduleOutlineUpdate()
    if (!applyingProgrammaticChange && activeSearchPanel?.isVisible()) activeSearchPanel.scheduleRefresh()
  })
  const wcBtn = wordCountEl()
  wcBtn.addEventListener('mouseenter', () => { if (wordCountDirty) updateWordCount() })
  wcBtn.addEventListener('focus', () => { if (wordCountDirty) updateWordCount() })
  updateWordCount()
  editorReady = true
  resetDirty()

  // Main asks for an authoritative snapshot before any close or quit.
  api.onRequestDocumentState(async (requestId) => {
    captureActiveTab()
    // Report every tab that still has unsaved content. The main process writes
    // the ones with a path and refuses to close on the untitled ones, so a
    // background tab can never be dropped silently.
    window.electronAPI.respondDocumentState(requestId, {
      dirty,
      content: getFileContent(),
      tabs: tabs.filter((tab) => tab.dirty).map((tab) => ({ path: tab.filePath, content: tab.content }))
    })
  })
  // Report readiness only after every listener is registered — the main process
  // reacts to this signal by flushing queued tab-opens and by trusting the
  // window with close/quit flows. It sat mid-init once and the flush raced
  // bindTabBar: files handed over at launch were dropped silently.
  api.reportRendererReady()

  // Save before switching files. If saving is cancelled or fails, preserve the
  // current document rather than opening another file over it.
  fileListEl().addEventListener('click', async (e) => {
    const btn = (e.target as HTMLElement).closest('button[data-path]') as HTMLButtonElement | null
    if (!btn || !btn.dataset.path) return
    // A directory expands in place; the tree only ever grows downward.
    if (btn.dataset.kind === 'directory') {
      togglePanelDirectory(btn.dataset.path)
      return
    }
    if (btn.dataset.path === currentFilePath) return
    // ⌘/Ctrl click opens the file in a tab of its own (design.md).
    if (btn.dataset.kind === 'file' && (e.metaKey || e.ctrlKey)) {
      await openFileInNewTab(btn.dataset.path)
      return
    }
    if (btn.dataset.kind === 'file' && dirty && !await saveCurrent()) return
    await api.openSibling(btn.dataset.path)
  })

  fileToggleBtnEl().addEventListener('click', togglePanel)
  // Right-click on a file panel entry opens the native context menu. The
  // parent entry has no target worth acting on, so it keeps the default.
  fileListEl().addEventListener('contextmenu', (e) => {
    const btn = (e.target as HTMLElement).closest('button[data-path]') as HTMLButtonElement | null
    const path = btn?.dataset.path
    const kind = btn?.dataset.kind
    if (!path || kind === 'parent') return
    e.preventDefault()
    void api.showEntryContextMenu(path, kind === 'directory' ? 'directory' : 'file')
  })
  initPanelResize()
  bindTabBar(api)
  // The launch document (the welcome screen or a restored file) is a tab from
  // the first frame, so the strip never renders without one.
  ensureTab()
  renderTabBar()
  fileTabEl().addEventListener('click', () => setPanelMode('files'))
  outlineTabEl().addEventListener('click', () => setPanelMode('outline'))
  api.onToggleFilePanel(() => togglePanel())

  sourceToggleBtnEl().addEventListener('click', toggleSourceMode)
  api.onToggleSourceMode(() => toggleSourceMode())
  // Source-mode edits update the word count and mark the doc dirty in real time
  const onSourceMutate = (): void => {
    setDirty()
    updateWordCount()
    scheduleOutlineUpdate()
  }
  sourceEl().addEventListener('input', onSourceMutate)
  sourceEl().addEventListener('paste', (e) => {
    handleTextareaImagePaste(e, sourceEl(), onSourceMutate)
  })
  sourceEl().addEventListener('drop', (e) => {
    handleTextareaImageDrop(e, sourceEl(), onSourceMutate)
  })
  // The outline tracks scrolling in both modes so it doubles as a progress
  // view (#64); rAF keeps the rect reads to one batch per frame. `scrollend`
  // also releases the outline jump lock as soon as a jump scroll settles.
  // ColaMD CT（2026-11-23 修「大纲高亮不跟随」）：正文实际滚在 CodeMirror 的
  // `.cm-scroller` 上，`#editor` 自己不动，而 scroll / scrollend 都不冒泡——
  // 只挂在 #editor 上等于永远收不到，高亮停在点击处不跟手。两个元素都挂
  // （重复触发无害：sync 有 rAF 合并，endOutlineJump 幂等）。
  const onScrollEnd = (): void => {
    endOutlineJump()
    // 滚停之后再量一次：滚动过程中 CodeMirror 还在按新位置重排，最后一帧的位置最准
    scheduleOutlineActiveSync()
  }
  for (const target of [editorEl(), editorScroller()]) {
    target.addEventListener('scroll', scheduleOutlineActiveSync, { passive: true })
    target.addEventListener('scrollend', onScrollEnd)
  }
  sourceEl().addEventListener('scroll', scheduleOutlineActiveSync, { passive: true })
  sourceEl().addEventListener('scrollend', onScrollEnd)
  // Anchor-link jumps start inside the editor; the phase signal engages the
  // same jump lock the outline clicks use, so the highlight cannot be stolen
  // by sections passed along the way (review on #68).
  onEditorJumpPhase((phase) => (phase === 'start' ? beginOutlineJump() : endOutlineJump()))

  api.onSiblingsChanged((files) => {
    // A watcher refresh can change any directory that is open, so drop the
    // cached levels and let the expanded ones read themselves again.
    panelChildren.clear()
    renderFileList(files)
  })
  updatePanelVisibility()
  void refreshSiblings()

  api.onMenuOpen(async () => {
    // 'file-opened' event drives the content load (and file-panel refresh)
    await api.openFile()
  })

  api.onMenuSave(() => { void saveCurrent() })
  api.onMenuSaveAs(() => { void saveCurrent(true) })
  api.onMenuExportPDF(() => {
    commitCellEdit(null)
    api.exportPDF()
  })
  api.onMenuExportHTML(() => { void exportCurrentHTML() })
  api.onMenuExportDOCX(async () => {
    commitCellEdit(null)
    // Diagrams are drawn again for the page rather than reused from the screen
    // (src/renderer/editor/mermaid-export.ts), so this awaits a render per
    // diagram before the save dialog opens.
    const { markdownForWord } = await import('./editor/mermaid-export')
    const payload = await markdownForWord(getContent(), isChinese())
    await api.exportDOCX(payload)
  })
  api.onMenuExportImage((preset) => { void exportCurrentImage(preset) })
  api.onMenuPlaySlideshow(() => { void toggleSlideshow() })

  api.onNewFile(() => {
    hideWelcomeScreen()
    exitSourceMode()
    ensureTab()
    applyContent('')
    scheduleOutlineUpdate()
    renderTabBar()
  })
  api.onFileOpened((data) => {
    // A document opened into a window that has none yet (a launch with a file)
    // lands in the first tab rather than creating a second one.
    hideWelcomeScreen()
    ensureTab()
    currentFilePath = data.path
    applyDocumentFileUrl(data.fileUrl ?? null)
    dirty = false
    const tab = activeTab()
    if (tab) {
      tab.filePath = data.path
      tab.dirty = false
      tab.revision = documentRevision
      tab.diskContent = data.content
    }
    resetDirty()
    setContent(data.content, true)
    const resetScroll = () => {
      editorScroller().scrollTop = 0
      sourceEl().scrollTop = 0
    }
    resetScroll()
    requestAnimationFrame(resetScroll)
    updateFileTitle()
    updatePanelVisibility()
    refreshSiblings()
    scheduleOutlineUpdate()
    renderTabBar()
  })
  api.onFileChanged((content) => {
    if (dirty) {
      raiseExternalConflict()
      return
    }
    const body = takeFrontmatter(content)
    if (sourceModeActive) {
      sourceEl().value = body
    } else {
      // An external write is not something the reader can undo into; making it
      // one undo step would also let a stray undo write stale content back.
      setMarkdownProgrammatically(body, true)
    }
    updateSourceToggle()
    updateWordCount()
    resetDirty()
    scheduleOutlineUpdate()
  })

  api.onSetTheme((theme) => applyTheme(theme))

  // The View menu's two choices land here. Nothing else follows the panel: the
  // side is a preference of the renderer's, like the panel's width.
  api.onSetPanelSide((side) => applyPanelSide(side))
  api.onSetPageWidth((width) => applyPageWidth(width))

  // macOS takes the traffic lights away in full screen, so the row drops the 96px
  // they sit in. The main process owns the window state and reports it here, both
  // on the transitions and once at startup for a window restored into full screen.
  api.onFullscreenChange((isFullscreen) => {
    document.body.classList.toggle('fullscreen', isFullscreen)
  })

  // The row's own menu button. Windows hides the menu bar (autoHideMenuBar) so the
  // shell is one row. ColaMD CT：不再弹原生灰菜单（跟不了主题），改用 app-menu.ts
  // 的主题化面板；原生菜单仍注册着，快捷键照旧由它生效。
  setupAppMenu({
    theme: loadSavedTheme,
    // 自定义主题：loadThemeCSS 拿样式后走 applyTheme——与原生菜单
    // set-theme + set-custom-css 那一对同一条落点
    customTheme: (file) => {
      void api.loadThemeCSS(file).then((css) => applyTheme(`custom:${file}`, css ?? undefined))
    },
    language: () => (isChinese() ? 'zh' : 'en'),
    preferences: () => { void openPreferencesModal() },
  })
  // 每个模块按钮：点一下展开/收起自己的面板；面板开着时划过别的按钮直接切换
  bindModuleButtons()
  api.onLanguageChanged((language: UiLanguage) => {
    setUiLanguage(language)
    searchPanel.setLanguage(language)
    updateUiLanguage()
    // Tab labels and the close tooltip are built in the current language.
    renderTabBar()
  })
  api.onExternalConflictResult((result) => {
    if (result.action === 'load' && typeof result.content === 'string') {
      applyContent(result.content)
      resetDirty()
      updateWordCount()
      scheduleOutlineUpdate()
      if (typeof result.recoveryPath === 'string') showRecoveryHint(result.recoveryPath)
    } else {
      // Keep mine: resume autosave; the next save overwrites the external edit.
      showSaveStatus('dirty')
      if (dirty) scheduleAutosave()
    }
    externalConflictPending = false
  })
  api.onOpenFontSettings(() => showFontSettingsModal())
  api.onEditorFontChanged((prefs) => applyEditorFont(hasAnyEditorFontPref(prefs) ? prefs : null))
  api.onSetCustomCSS((css) => {
    const theme = loadSavedTheme()
    applyTheme(theme, css)
  })

  api.onMenuImportTheme(async () => {
    const result = await api.loadCustomTheme()
    if (result) applyTheme(`custom:${result.name}`, result.css)
    // 模块菜单的「主题」子菜单要能看到新导入的主题
    refreshCustomThemes()
  })

  // --- Auto update banner (weak, non-blocking) ---
  // 2.7.0 换了编辑器内核，用户点「更新」之前就该知道这次不是普通修复。
  // 只给需要提前打招呼的版本写一句，没登记的版本保持原样。
  const UPDATE_NOTES: Record<string, { zh: string; en: string }> = {
    '2.7.0': { zh: '这次换了编辑器内核', en: 'new editor core' },
    '2.7.1-beta.1': { zh: '选中一段不再翻成源码', en: 'selections stay rendered' },
    '2.7.3': { zh: '本地链接能跳了', en: 'local links navigate' },
    '2.7.25': { zh: '菜单里能检查更新了，启动行为可选', en: 'in-app updates + startup modes' },
    '2.7.26': { zh: '支持滑块调节字体大小与粗细', en: 'font size & weight sliders' },
    '2.7.27': { zh: '优化羊皮纸主题中英与代码字体', en: 'improved Sepia theme fonts' },
    '2.7.28': { zh: '内置霞鹜文楷等开源字体，羊皮纸界面同步', en: 'bundled LXGW WenKai/Literata/JetBrains Mono fonts' },
    '2.7.29': { zh: '修复图片上传链接写回与图片、SVG、Mermaid 渲染', en: 'fixed image upload link insertion & image/SVG/Mermaid rendering' },
    '2.7.30': { zh: '图片位置/无极大小(10%–1000%)/透明度与主题融合调节，修复 macOS 重启更新', en: 'image align/stepless scale(10%–1000%)/opacity/blend & macOS restart-to-update fix' },
    '2.7.31': { zh: '全链路性能优化 + 图片默认缩放设置、大纲公式渲染与表格点击显形', en: 'major performance optimization + default image scale setting, outline LaTeX rendering & table marker reveal' }
  }
  let updateDownloaded = false
  function showUpdateBanner(version: string): void {
    const zh = isChinese()
    const note = UPDATE_NOTES[version]
    const suffix = note ? ` · ${zh ? note.zh : note.en}` : ''
    updateBannerTextEl().textContent = updateDownloaded
      ? (zh ? `新版本 v${version} 已就绪${suffix}` : `Update v${version} is ready${suffix}`)
      : (zh ? `发现新版本 v${version}${suffix}` : `Update v${version} available${suffix}`)
    updateBannerActionEl().textContent = updateDownloaded ? (zh ? '重启安装' : 'Restart') : (zh ? '更新' : 'Update')
    updateBannerActionEl().disabled = false
    updateBannerEl().hidden = false
  }

  api.onUpdateAvailable((version) => {
    updateDownloaded = false
    // v2.7.25：autoDownload 已开——发现新版本即开始后台下载，按钮先置灰显示进度，
    // 下完自动变「重启安装」。关掉横幅不打断下载（退出时也会自动装上）。
    showUpdateBanner(version)
    updateBannerActionEl().textContent = isChinese() ? '下载中…' : 'Downloading…'
    updateBannerActionEl().disabled = true
  })
  api.onUpdateDownloaded((version) => {
    updateDownloaded = true
    showUpdateBanner(version)
  })
  api.onUpdateProgress((percent) => {
    if (updateDownloaded) return
    updateBannerActionEl().textContent = isChinese() ? `下载中 ${percent}%` : `Downloading ${percent}%`
    updateBannerActionEl().disabled = true
  })
  api.onUpdateError(() => {
    if (updateDownloaded) return
    updateBannerActionEl().textContent = isChinese() ? '下载失败，点击重试' : 'Failed, retry'
    updateBannerActionEl().disabled = false
  })

  updateBannerActionEl().addEventListener('click', async () => {
    const zh = isChinese()
    if (updateDownloaded) {
      updateBannerActionEl().textContent = zh ? '正在准备更新…' : 'Preparing…'
      updateBannerActionEl().disabled = true
      try {
        const res = await api.installUpdate()
        if (!res?.ok) {
          updateBannerActionEl().textContent = zh ? '重启安装' : 'Restart'
          updateBannerActionEl().disabled = false
        }
      } catch {
        updateBannerActionEl().textContent = zh ? '重启安装' : 'Restart'
        updateBannerActionEl().disabled = false
      }
    } else {
      updateBannerActionEl().textContent = zh ? '下载中…' : 'Downloading…'
      updateBannerActionEl().disabled = true
      try {
        await api.downloadUpdate()
      } catch {
        // The 'update-error' event may already have reset the label; this
        // catch covers the path where the IPC call itself rejects.
        updateBannerActionEl().textContent = zh ? '下载失败，点击重试' : 'Failed, retry'
        updateBannerActionEl().disabled = false
      }
    }
  })
  document.getElementById('update-banner-dismiss')!.addEventListener('click', () => {
    updateBannerEl().hidden = true
  })

  document.addEventListener('dragover', (e) => e.preventDefault())
  document.addEventListener('drop', async (e) => {
    // ColaMD CT：图片拖进正文时，编辑器层的 drop 处理器（image-input.ts）已经
    // preventDefault 并插入占位符——那种拖放不是「打开文档」，别再接管。
    if (e.defaultPrevented) return
    e.preventDefault()
    const file = e.dataTransfer?.files[0]
    if (!file) return
    const filePath = api.getPathForFile(file)
    if (!filePath) return
    const result = await api.openFilePath(filePath)
    // 'file-opened' event drives the content load when opened into this window
    void result
  })
}

// Errors after init leave no trace in a packaged app either. Same log, and the
// same error is written once per session so a render loop cannot fill the disk.
const reportedErrors = new Set<string>()
function reportRuntimeError(where: string, err: unknown): void {
  const text = err instanceof Error ? (err.stack ?? err.message) : String(err)
  const key = text.slice(0, 300)
  if (reportedErrors.has(key) || reportedErrors.size >= 50) return
  reportedErrors.add(key)
  console.error(`ColaMD ${where}:`, err)
  void window.electronAPI.logRendererError(`[${where}] ${text}`)
}
window.addEventListener('error', (event) => reportRuntimeError('error', event.error ?? event.message))
window.addEventListener('unhandledrejection', (event) => reportRuntimeError('unhandledrejection', event.reason))

// A packaged app has no console: without the IPC copy of this, a renderer that
// dies during init leaves nothing behind but a white window (#126).
init().catch((e) => {
  console.error('ColaMD init failed:', e)
  void window.electronAPI.logRendererError(e instanceof Error ? (e.stack ?? e.message) : String(e))
})
