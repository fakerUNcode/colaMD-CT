import { app, BrowserWindow, ipcMain, dialog, Menu, shell, session, clipboard, screen, nativeTheme, nativeImage, net, ClipboardItem, autoUpdater as electronAutoUpdater } from 'electron'
import { execFile } from 'child_process'
import type { AppUpdater } from 'electron-updater'
import { join, basename, dirname, extname, isAbsolute, resolve, relative, sep } from 'path'
import { fileURLToPath, pathToFileURL } from 'url'
import { appendFile, readFile, writeFile, readdir, copyFile, mkdir, stat } from 'fs/promises'
import { watch, FSWatcher, existsSync, readdirSync, readFileSync, writeFileSync, statSync } from 'fs'
import { resolveMarkdownLink } from './markdown-link'
import { getSettings, updateSettings, getMergedAccelerators, type SettingsPatch } from './settings'
import { ingestImage, pickImageFiles, fetchRemoteImage } from './image-upload'
import {
  checkMacAppInstallability,
  hasMacDeveloperIdSignature,
  launchMacReplaceHelper,
  MacUpdateCanceledError,
  prepareMacZipUpdate,
  resolveMacAppBundlePath,
} from './mac-updater'
import { EDITOR_COMMANDS } from '../shared/commands'
import type { ImageMenuRequest } from '../shared/image-syntax'
import type { TableAlign, TableDensity, TableLayoutValue, TableVAlign } from '../shared/settings-types'

const startupStartedAt = performance.now()
const startupTraceEnabled = process.env.COLAMD_STARTUP_TRACE === '1'
const startupMarks: Record<string, number> = { 'main-loaded': 0 }
let startupTraceWritten = false

function markStartup(name: string): void {
  if (!startupTraceEnabled || startupTraceWritten) return
  startupMarks[name] = Math.round(performance.now() - startupStartedAt)
}

function writeStartupTrace(): void {
  if (!startupTraceEnabled || startupTraceWritten || !('renderer-ready' in startupMarks)) return
  startupTraceWritten = true
  const trace = JSON.stringify({ platform: process.platform, electron: process.versions.electron, ...startupMarks })
  void appendFile(join(app.getPath('userData'), 'startup-trace.jsonl'), `${trace}\n`).catch(() => {})
  console.info(`ColaMD startup trace: ${trace}`)
}


const themesDir = join(app.getPath('home'), '.colamd', 'themes')
const recoveryDir = join(app.getPath('home'), '.colamd', 'recovered')
const releaseNoticePath = join(app.getPath('userData'), 'release-notice.json')

// The shell's top row, in CSS pixels: the window controls overlay on Windows has
// to be told the same height the renderer draws (design.md, one row). Must match
// --chrome-row-height in base.css and the pre-load guard in index.html.
const TITLEBAR_HEIGHT = 36
// What the overlay shows before the renderer reports its theme. The app's theme is
// independent of the system's, so this can only be a guess: follow the system, and
// the renderer corrects it on first paint (a wrong guess would otherwise flash a
// light strip over a dark row).
const lightOverlay = { bg: '#e4e1de', symbol: '#6f6b67' }
const darkOverlay = { bg: '#1a1e24', symbol: '#8b939c' }

const MARKDOWN_EXTENSIONS = ['.md', '.markdown', '.mdown', '.mkd']

// Bundled examples are opened on demand from Help. Browsing the user's
// Documents folder on macOS can trigger a privacy prompt before they have even
// opened a file.
const demoDir = app.isPackaged
  ? join(process.resourcesPath, 'demo')
  : join(__dirname, '../../resources/demo')
const cheatsheetDir = app.isPackaged
  ? join(process.resourcesPath, 'templates')
  : join(__dirname, '../../resources/templates')

interface SiblingFile {
  name: string
  path: string
  kind: 'file' | 'directory' | 'parent'
}

// One directory level: subdirectories first, then Markdown files, each sorted
// by name. Hidden directories stay out of the list.
async function listDirectoryChildren(dir: string): Promise<SiblingFile[]> {
  try {
    const entries = await readdir(dir, { withFileTypes: true })
    const directories = entries
      .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
      .map((e) => ({ name: e.name, path: join(dir, e.name), kind: 'directory' as const }))
      .sort((a, b) => a.name.localeCompare(b.name))
    const files = entries
      .filter((e) => e.isFile() && MARKDOWN_EXTENSIONS.includes(extname(e.name).toLowerCase()))
      .map((e) => ({ name: e.name, path: join(dir, e.name), kind: 'file' as const }))
      .sort((a, b) => a.name.localeCompare(b.name))
    return [...directories, ...files]
  } catch {
    return []
  }
}

// The file panel's root: the open document's directory, with `..` as the one
// way back up. Deeper levels are read one directory at a time as the tree is
// expanded, so nothing walks the whole tree up front.
async function listSiblingFiles(filePath: string | null, browseDir?: string): Promise<SiblingFile[]> {
  const dir = browseDir ?? (filePath ? dirname(filePath) : null)
  if (!dir) return []
  const parent = dirname(dir)
  const children = await listDirectoryChildren(dir)
  return parent === dir ? children : [{ name: '..', path: parent, kind: 'parent' }, ...children]
}

function ensureThemesDir(): void {
  if (!existsSync(themesDir)) {
    mkdir(themesDir, { recursive: true }).catch(() => {})
  }
}

// --- Recent files + session restore (#28, #45) ---
// 验收脚本传入独立的 --user-data-dir 时，recent.json 跟着临时目录走，别污染用户的 ~/.colamd/recent.json。
const hasCustomUserDataDir = process.argv.some((arg) => arg.startsWith('--user-data-dir'))
const recentStorePath = hasCustomUserDataDir
  ? join(app.getPath('userData'), 'recent.json')
  : join(app.getPath('home'), '.colamd', 'recent.json')
// startup = v2.7.25 的三选项（blank 新建 / restore 恢复上次会话 / welcome 欢迎页），
// 住在 recent.json（启动分支在建窗之前要读它，这是主进程的地盘）。老用户迁移：
// 没写 startup 的按旧布尔 restoreOnLaunch 推导（默认 true → restore）。
// lastSessionTabs = 上次关闭的那个窗口打开过的全部文件（win.on('closed') 写入）。
type StartupMode = 'blank' | 'restore' | 'welcome'
let recentStore: { recent: string[]; restoreOnLaunch: boolean; startup?: StartupMode; lastSessionTabs?: string[] }
  = { recent: [], restoreOnLaunch: true }
const languagePreferencePath = join(app.getPath('userData'), 'language.json')

// Window size, position and view zoom survive a restart. Having to resize and
// re-zoom on every launch is a daily annoyance on a large display (#95), and
// these are the same kind of choice the app already remembers for themes, panel
// width and language.
const windowStatePath = join(app.getPath('userData'), 'window-state.json')
interface SavedWindowState {
  bounds?: { x: number; y: number; width: number; height: number }
  zoom?: number
}

function loadWindowState(): SavedWindowState {
  try {
    const parsed = JSON.parse(readFileSync(windowStatePath, 'utf-8')) as SavedWindowState
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

let savedWindowState: SavedWindowState = loadWindowState()

// A saved position can point at a display that is no longer attached, which
// would put the window somewhere the user cannot reach. Keep it only when it
// still overlaps a screen that exists right now.
function usableBounds(): { x: number; y: number; width: number; height: number } | undefined {
  const bounds = savedWindowState.bounds
  if (!bounds) return undefined
  const values = [bounds.x, bounds.y, bounds.width, bounds.height]
  if (!values.every((value) => typeof value === 'number' && Number.isFinite(value))) return undefined
  if (bounds.width < 600 || bounds.height < 400) return undefined
  const onScreen = screen.getAllDisplays().some((display) => {
    const area = display.workArea
    return bounds.x < area.x + area.width && bounds.x + bounds.width > area.x
      && bounds.y < area.y + area.height && bounds.y + bounds.height > area.y
  })
  return onScreen ? bounds : undefined
}

let windowStateSaveTimer: ReturnType<typeof setTimeout> | null = null

function saveWindowState(win: BrowserWindow): void {
  if (win.isDestroyed()) return
  // getNormalBounds keeps a full-screen or maximised window from being stored
  // as the size of the screen.
  const bounds = win.getNormalBounds()
  const zoom = win.webContents.getZoomFactor()
  savedWindowState = { bounds, zoom }
  void mkdir(dirname(windowStatePath), { recursive: true })
    .then(() => writeFile(windowStatePath, JSON.stringify({ bounds, zoom }), 'utf-8'))
    .catch(() => { /* a preference that cannot be written is not worth a dialog */ })
}

function scheduleWindowStateSave(win: BrowserWindow): void {
  if (windowStateSaveTimer) clearTimeout(windowStateSaveTimer)
  windowStateSaveTimer = setTimeout(() => saveWindowState(win), 600)
}
type UiLanguage = 'zh' | 'en'
let preferredLanguage: UiLanguage | null = null
try {
  const parsed = JSON.parse(readFileSync(languagePreferencePath, 'utf-8')) as { language?: unknown }
  if (parsed.language === 'zh' || parsed.language === 'en') preferredLanguage = parsed.language
} catch { /* first run or unreadable preference */ }

function getPreferredLanguage(): UiLanguage {
  return preferredLanguage ?? (app.getLocale().toLowerCase().startsWith('zh') ? 'zh' : 'en')
}

// Dialogs the user sees during normal use follow the UI language too: they were
// hardcoded Chinese, so an English window got Chinese buttons and vice versa
// (2026-09-15).
function uiText(zh: string, en: string): string {
  return getPreferredLanguage() === 'zh' ? zh : en
}

function setPreferredLanguage(language: UiLanguage): void {
  preferredLanguage = language
  try {
    mkdir(dirname(languagePreferencePath), { recursive: true }).catch(() => {})
    writeFileSync(languagePreferencePath, JSON.stringify({ language }), 'utf-8')
  } catch { /* best effort */ }
  setTimeout(() => buildMenu(), 0)
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.webContents.isDestroyed()) win.webContents.send('language-changed', language)
  }
}
try {
  const parsed = JSON.parse(readFileSync(recentStorePath, 'utf-8'))
  if (Array.isArray(parsed.recent)) {
    recentStore.recent = parsed.recent.filter((p: unknown): p is string => typeof p === 'string')
  }
  if (typeof parsed.restoreOnLaunch === 'boolean') recentStore.restoreOnLaunch = parsed.restoreOnLaunch
  if (parsed.startup === 'blank' || parsed.startup === 'restore' || parsed.startup === 'welcome') {
    recentStore.startup = parsed.startup
  }
  if (Array.isArray(parsed.lastSessionTabs)) {
    recentStore.lastSessionTabs = parsed.lastSessionTabs.filter((p: unknown): p is string => typeof p === 'string')
  }
} catch { /* first run or unreadable store */ }
// 迁移：v2.7.24 及以前只有布尔「启动时打开上次文档」——开着的老用户进 restore，
// 关着的进 blank；此后 restoreOnLaunch 字段只剩归档意义，读写都走 startup。
if (!recentStore.startup) recentStore.startup = recentStore.restoreOnLaunch ? 'restore' : 'blank'

let recentPersistQueue: Promise<void> = Promise.resolve()

function persistRecentStore(sync = false): void {
  const payload = JSON.stringify(recentStore, null, 2)
  if (sync) {
    try {
      mkdir(dirname(recentStorePath), { recursive: true }).catch(() => {})
      writeFileSync(recentStorePath, payload, 'utf-8')
    } catch { /* best effort */ }
    return
  }
  recentPersistQueue = recentPersistQueue
    .then(async () => {
      await mkdir(dirname(recentStorePath), { recursive: true })
      await writeFile(recentStorePath, payload, 'utf-8')
    })
    .catch(() => { /* best effort */ })
}

function pushRecentFile(filePath: string, rebuildMenu = false): void {
  const recent = [filePath, ...recentStore.recent.filter((p) => p !== filePath)].slice(0, 10)
  if (recent.length === recentStore.recent.length && recent.every((p, index) => p === recentStore.recent[index])) return
  recentStore.recent = recent
  persistRecentStore()
  // NEVER rebuild the menu from the autosave path: setApplicationMenu during
  // typing cancels the macOS IME composition and loses in-flight characters.
  // The File menu draws from recentStore on every platform now; macOS additionally
  // gets the file in its own recent list, which feeds the Dock menu.
  if (process.platform === 'darwin') {
    app.addRecentDocument(filePath)
  } else if (rebuildMenu) {
    buildMenu()
  }
}

function recentFiles(): string[] {
  return recentStore.recent.filter((p) => existsSync(p)).slice(0, 10)
}

function clearRecentFiles(): void {
  recentStore.recent = []
  persistRecentStore()
  if (process.platform === 'darwin') app.clearRecentDocuments()
  buildMenu()
}

function setStartupMode(mode: StartupMode): void {
  recentStore.startup = mode
  persistRecentStore()
  buildMenu()
}

/** 上次关闭的窗口打开过的全部文件（v2.7.25 会话恢复）。 */
function persistLastSession(tabFiles: string[]): void {
  recentStore.lastSessionTabs = tabFiles.filter((p) => typeof p === 'string' && p.length > 0)
  persistRecentStore(true)
}

async function scanCustomThemes(): Promise<string[]> {
  try {
    const files = await readdir(themesDir)
    return files.filter(f => f.endsWith('.css')).sort()
  } catch {
    return []
  }
}

// Per-window state
interface WindowState {
  filePath: string | null
  browsePath: string | null
  watcher: FSWatcher | null
  isInternalSave: boolean
  internalSaveCount: number
  // mtime of the file as of our last read or write. An autosave refuses to
  // write when the file on disk is newer, so an edit that landed while the
  // save was queued is never silently overwritten.
  lastKnownMtime: number
  // Content of our last internal write/load. Delayed FSEvents echoes of our
  // own writes are skipped when the disk still holds exactly this content.
  lastInternalSaveContent: string | null
  debounceTimer: ReturnType<typeof setTimeout> | null
  siblingsTimer: ReturnType<typeof setTimeout> | null
  dirty: boolean
  closePromise: Promise<boolean> | null
  rendererReady: boolean
  writeQueue: Promise<void>
  closeAuthorized: boolean
  // Every file this window holds open in a tab, reported by the renderer. Used
  // to focus an existing tab instead of opening a duplicate window.
  tabFiles: string[]
  // Files handed to a window whose renderer has not finished loading yet. Sent
  // as tab-open requests once the renderer is ready AND the initial document
  // has been delivered — an early tab-open would otherwise race the first
  // 'file-opened' and both would land in the same tab.
  pendingTabFiles: string[]
  // True once the window's opening document (if any) has been handed to the
  // renderer, i.e. tab-open requests can be processed safely.
  initialDocDelivered: boolean
  onRendererReady: (() => void) | null
}

interface DocumentSnapshot {
  dirty: boolean
  content: string
  // Every tab of the window that still has unsaved content. `path === null`
  // means an untitled tab, which cannot be written without asking the user.
  tabs?: { path: string | null; content: string }[]
}

interface PendingDocumentStateRequest {
  webContentsId: number
  resolve: (snapshot: DocumentSnapshot | null) => void
  timer: ReturnType<typeof setTimeout>
}

const windowStates = new Map<number, WindowState>()
let pendingFilePaths: string[] = []
let isQuitting = false
// v2.7.25 启动模式选「显示欢迎界面」时的启动窗口：renderer-ready 一到就给它发
// show-welcome，随后清空（只有启动窗口弹，之后建的新窗不弹）。
let pendingWelcomeWindow: BrowserWindow | null = null
let nextDocumentStateRequestId = 0
const pendingDocumentStateRequests = new Map<string, PendingDocumentStateRequest>()

function getState(win: BrowserWindow): WindowState {
  let state = windowStates.get(win.id)
  if (!state) {
    state = { filePath: null, browsePath: null, watcher: null, isInternalSave: false, internalSaveCount: 0, lastKnownMtime: 0, lastInternalSaveContent: null, debounceTimer: null, siblingsTimer: null, dirty: false, closePromise: null, rendererReady: false, writeQueue: Promise.resolve(), closeAuthorized: false, tabFiles: [], pendingTabFiles: [], initialDocDelivered: false, onRendererReady: null }
    windowStates.set(win.id, state)
  }
  return state
}

function getWinFromEvent(event: Electron.IpcMainInvokeEvent): BrowserWindow | null {
  return BrowserWindow.fromWebContents(event.sender)
}

// Modification time of the file on disk, or 0 when it cannot be read.
async function fileMtimeMsAsync(filePath: string): Promise<number> {
  try {
    return (await stat(filePath)).mtimeMs
  } catch {
    return 0
  }
}

// True when the file changed after our own last read or write, meaning there is
// an external edit this window has not seen yet. A 1ms tolerance absorbs
// filesystem timestamp rounding.
async function fileChangedExternally(filePath: string, state: WindowState): Promise<boolean> {
  if (!state.lastKnownMtime || filePath !== state.filePath) return false
  const diskMtime = await fileMtimeMsAsync(filePath)
  if (!diskMtime) return false
  return diskMtime > state.lastKnownMtime + 1
}

// Hand the renderer the version now on disk so the existing external-change
// flow can ask the user which side to keep.
function notifyExternalChange(win: BrowserWindow, filePath: string): void {
  void readFile(filePath, 'utf-8')
    .then((data) => {
      if (!win.isDestroyed()) win.webContents.send('file-changed', data)
    })
    .catch(() => { /* the watcher picks it up on the next event */ })
}

function createWindow(
  filePath?: string,
  initialContent?: string,
  initialBrowsePath?: string,
  // 没有路径的文档（语法速查）也要有一个「所在位置」：文件里的相对图片地址要相对它
  // 解析。传的是那份文档**本该在**的地址，所以文档直接打开和从菜单打开，图片都能出来。
  initialFileUrl?: string,
): BrowserWindow {
  // Windows gets ONE row for its shell. A normal Windows frame stacks three
  // bars: the system title bar, the in-window menu bar, and our own row, which
  // is what made the app read as heavy there (2026-09-15). So: no system
  // title bar, no menu bar, and the OS draws the window controls as an overlay
  // inside our row instead (Chrome's arrangement). macOS keeps its traffic
  // lights inside the same row, and Linux keeps its frame and its menu bar.
  const isWindows = process.platform === 'win32'
  const win = new BrowserWindow({
    ...(usableBounds() ?? { width: 960, height: 720 }),
    minWidth: 600,
    minHeight: 400,
    titleBarStyle: isWindows ? 'hidden' : 'hiddenInset',
    ...(isWindows
      ? { titleBarOverlay: { ...(nativeTheme.shouldUseDarkColors ? { color: darkOverlay.bg, symbolColor: darkOverlay.symbol } : { color: lightOverlay.bg, symbolColor: lightOverlay.symbol }), height: TITLEBAR_HEIGHT } }
      : {}),
    // macOS centres the traffic lights in the row: the button frame is 14px tall
    // with the 12px circle inside it, so the circle's centre sits at y + 8. For a
    // 36px row that is 18 = half the row, i.e. y = 10 (measured against Finder:
    // its 52px toolbar puts them at 26, exactly half).
    trafficLightPosition: { x: 16, y: TITLEBAR_HEIGHT / 2 - 8 },
    // Windows only: the menu bar is the second of the three bars, so it starts
    // hidden and Alt still reveals it the way Windows users expect. The row gets
    // its own menu button, which pops the same menu.
    ...(isWindows ? { autoHideMenuBar: true } : {}),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      // No spellcheck UI in ColaMD — avoid red squiggles in the editor (issue #7)
      spellcheck: false
    }
  })
  markStartup('window-created')

  // The renderer owns the shell's layout, so it needs to know when the window
  // enters or leaves macOS full screen: full screen takes the traffic lights
  // away, and the 96px they occupy has to go with them.
  const sendFullscreen = (isFullscreen: boolean): void => {
    if (!win.isDestroyed()) win.webContents.send('fullscreen-changed', isFullscreen)
  }
  win.on('enter-full-screen', () => sendFullscreen(true))
  win.on('leave-full-screen', () => sendFullscreen(false))

  const state = getState(win)
  if (initialBrowsePath) state.browsePath = initialBrowsePath

  if (process.env.ELECTRON_RENDERER_URL) {
    win.loadURL(process.env.ELECTRON_RENDERER_URL)
  } else {
    win.loadFile(join(__dirname, '../renderer/index.html'))
  }

  win.webContents.on('did-finish-load', () => {
    markStartup('renderer-loaded')
    // The zoom level lives on the webContents, so a new window has to be told.
    if (typeof savedWindowState.zoom === 'number' && savedWindowState.zoom > 0) {
      win.webContents.setZoomFactor(savedWindowState.zoom)
    }
    const deliver = (): void => {
      if (filePath) {
        // The queued tab-opens must go out only after this document's
        // 'file-opened', otherwise both land in the same tab.
        void loadFileInWindow(win, filePath).then(() => {
          getState(win).initialDocDelivered = true
          flushPendingTabFiles(win)
        })
      } else if (initialContent) {
        // In-memory content (e.g. the Markdown cheatsheet) — no file, no watcher
        win.webContents.send('file-opened', { path: null, content: initialContent, fileUrl: initialFileUrl })
        getState(win).initialDocDelivered = true
        flushPendingTabFiles(win)
      } else {
        getState(win).initialDocDelivered = true
        flushPendingTabFiles(win)
      }
    }
    // Wait for the renderer to be listening: a 'file-opened' that arrives
    // before init registers its handlers is dropped, and the window opens
    // empty. Polling here is bounded by the renderer's own init time.
    if (getState(win).rendererReady) {
      deliver()
    } else {
      const st = getState(win)
      const fallback = setTimeout(() => {
        st.onRendererReady = null
        if (!win.isDestroyed() && !st.initialDocDelivered) deliver()
      }, 10_000)
      st.onRendererReady = () => {
        clearTimeout(fallback)
        st.onRendererReady = null
        if (!win.isDestroyed() && !st.initialDocDelivered) deliver()
      }
    }
  })

  // Remember the window's own geometry, so the next launch opens where this one
  // was left instead of at the default size (#95).
  win.on('resize', () => scheduleWindowStateSave(win))
  win.on('move', () => scheduleWindowStateSave(win))
  win.on('close', () => saveWindowState(win))

  // Intercept window close: confirm unsaved changes before the window dies.
  // cmd+w (role: 'close') and quit both funnel through here.
  win.on('close', (e) => {
    const st = getState(win)
    if (isQuitting || st.closeAuthorized || (!st.rendererReady && !st.dirty)) return
    e.preventDefault()
    void confirmWindowClose(win, st).then((ok) => {
      if (ok && !win.isDestroyed()) {
        st.closeAuthorized = true
        win.close()
      }
    })
  })

  win.on('closed', () => {
    // 会话恢复（v2.7.25）：记下这个窗口关掉时开着哪些文件。tabFiles 由渲染端
    // renderTabBar 实时上报（set-tab-files），含活动标签。多窗口时最后关的窗口
    // 生效；全是未命名标签 → 空列表 → restore 模式退回空白文档。state 删除前取。
    persistLastSession(state.tabFiles)
    stopWatching(state)
    windowStates.delete(win.id)
    fullScreenBeforeSlideshow.delete(win.id)
  })

  updateTitle(win)
  return win
}

function updateTitle(win: BrowserWindow): void {
  const state = getState(win)
  const fileName = state.filePath ? basename(state.filePath) : 'Untitled'
  win.setTitle(`${fileName} — ColaMD`)
}

function suggestFileName(win: BrowserWindow, content?: string): string | undefined {
  const state = getState(win)
  if (state.filePath) return basename(state.filePath, '.md')
  if (!content) return undefined
  // Extract first heading or first non-empty line
  const match = content.match(/^#\s+(.+)/m) || content.match(/^(.+)/m)
  if (!match) return undefined
  return match[1].trim().replace(/[/\\:*?"<>|]/g, '').slice(0, 60) || undefined
}

// Save dialogs should open beside the currently edited Markdown file. When
// the document is still untitled there is no meaningful sibling directory, so
// Electron keeps its normal platform-specific default (typically Documents).
function suggestSavePath(win: BrowserWindow, fileName?: string): string | undefined {
  const state = getState(win)
  const name = fileName ?? suggestFileName(win)
  if (!name) return undefined
  return state.filePath ? join(dirname(state.filePath), name) : name
}

function stopWatching(state: WindowState): void {
  if (state.watcher) {
    state.watcher.close()
    state.watcher = null
  }
}

function watchFile(win: BrowserWindow, state: WindowState): void {
  if (!state.filePath) return
  if (state.watcher) {
    state.watcher.close()
    state.watcher = null
  }

  const filePath = state.filePath
  const dir = dirname(filePath)
  const fileName = basename(filePath)
  // macOS FSEvents replays recent history when a watcher starts; drop events
  // fired within this window so opening a file doesn't trigger a spurious reload.
  let suppressUntil = 0

  const scheduleReload = (): void => {
    if (state.debounceTimer) clearTimeout(state.debounceTimer)
    state.debounceTimer = setTimeout(() => {
      readFile(filePath, 'utf-8')
        .then(async (data) => {
          // Our own writes echo back through FSEvents long after the internal
          // save window closes; reloading them would revert the editor and
          // wipe anything typed since the save. Skip self-echoes.
          if (state.lastInternalSaveContent !== null && data === state.lastInternalSaveContent) return
          state.lastInternalSaveContent = null
          state.lastKnownMtime = await fileMtimeMsAsync(filePath)
          if (!win.isDestroyed()) win.webContents.send('file-changed', data)
        })
        .catch(() => { /* file mid-replace; a follow-up event will re-trigger */ })
    }, 100)
  }

  const onExternalChange = (): void => {
    if (state.isInternalSave) return
    if (Date.now() < suppressUntil) return

    scheduleReload()
  }

  // Agent created/renamed/deleted a sibling file — refresh the file panel list
  const scheduleSiblingsRefresh = (): void => {
    if (state.siblingsTimer) clearTimeout(state.siblingsTimer)
    state.siblingsTimer = setTimeout(() => {
      state.siblingsTimer = null
      if (state.filePath !== filePath) return // file switched meanwhile; new watcher handles it
      listSiblingFiles(filePath, state.browsePath ?? dirname(filePath)).then((files) => {
        if (!win.isDestroyed()) win.webContents.send('siblings-changed', files)
      })
    }, 300)
  }

  const establish = (): void => {
    if (state.filePath !== filePath) return
    suppressUntil = Date.now() + 300
    if (state.watcher) {
      state.watcher.close()
      state.watcher = null
    }
    try {
      // Watch the parent directory instead of the file: agents often save
      // atomically (write temp + rename over), which replaces the file's
      // inode and silently kills a watcher bound to the old file. A
      // directory watcher survives those and keeps reporting our filename.
      const watcher = watch(dir, (eventType, filename) => {
        if (state.isInternalSave) return
        // filename may be null on some platforms — treat as our file
        if (filename !== null && filename !== fileName) {
          // A sibling file changed (agent created / renamed / deleted it)
          if (MARKDOWN_EXTENSIONS.includes(extname(filename).toLowerCase())) {
            scheduleSiblingsRefresh()
          }
          return
        }

        if (eventType === 'rename') {
          // Atomic save / file replacement. The dir watcher itself stays
          // valid, but re-establish anyway to cover platform quirks.
          onExternalChange()
          if (filename === fileName && existsSync(filePath)) establish()
        } else if (eventType === 'change') {
          onExternalChange()
        }
      })
      watcher.on('error', () => {
        // Watcher died (directory removed, permissions…). Retry so we
        // recover automatically when the file comes back.
        establish()
      })
      state.watcher = watcher
    } catch {
      // Fallback: watch the file directly if the directory isn't watchable
      try {
        const watcher = watch(filePath, (eventType) => {
          if (eventType !== 'change' || state.isInternalSave) return
          onExternalChange()
        })
        watcher.on('error', () => establish())
        state.watcher = watcher
      } catch { /* file not watchable; nothing to do */ }
    }
  }

  establish()
}

// 图片路径不在主进程改写。
//
// 曾经的做法是：打开时把 `![](img/a.png)` 改写成 `file:///...` 交给编辑器显示，保存时再改回
// 相对路径。文本优先之后这条路走不通了——缓冲区里存的就是文件的字节，任何改写都等于让
// 「打开一份文件、一个字都不改、保存」把文件改掉（`./img/a.png` 会被写成 `img/a.png`）。
// 现在渲染层拿着文档自己的 file:// URL 在画图时解析，文件里始终是用户写的那串路径。

function loadFileInWindow(win: BrowserWindow, filePath: string): Promise<void> {
  const state = getState(win)
  const operation = async (): Promise<void> => {
    try {
      const data = await readFile(filePath, 'utf-8')
      if (win.isDestroyed()) return
      state.filePath = filePath
      state.browsePath = dirname(filePath)
      watchFile(win, state)
      updateTitle(win)
      pushRecentFile(filePath, true)
      state.lastInternalSaveContent = data
      state.lastKnownMtime = await fileMtimeMsAsync(filePath)
      win.webContents.send('file-opened', { path: filePath, content: data, fileUrl: pathToFileURL(filePath).href })
    } catch {
      // Keep the current document when the selected file cannot be read.
    }
  }
  const next = state.writeQueue.then(operation, operation)
  state.writeQueue = next.then(() => undefined, () => undefined)
  return next
}

// Find window that already has this file open, either as its active document or
// in one of its tabs.
function findWindowForFile(filePath: string, focusTab = true): BrowserWindow | null {
  for (const [id, state] of windowStates) {
    if (state.filePath === filePath || state.tabFiles.includes(filePath)) {
      const win = BrowserWindow.fromId(id)
      if (win && focusTab && state.filePath !== filePath) win.webContents.send('focus-file', filePath)
      return win
    }
  }
  return null
}

// The focused window, or the most recently created one when nothing is
// focused (e.g. the user clicked a dock icon). Used to decide where documents
// arriving from outside the window land.
function focusedOrLastWindow(): BrowserWindow | null {
  const focused = BrowserWindow.getFocusedWindow()
  if (focused && !focused.isDestroyed()) return focused
  const windows = BrowserWindow.getAllWindows()
  for (let i = windows.length - 1; i >= 0; i--) {
    if (!windows[i].isDestroyed()) return windows[i]
  }
  return null
}

// Hand a file to a window as a new tab. Until the renderer is up AND its
// opening document has been delivered it cannot process the request, so park
// it and flush later.
function openFileAsTab(target: BrowserWindow, filePath: string): void {
  const state = getState(target)
  if (!state.rendererReady || !state.initialDocDelivered) {
    state.pendingTabFiles.push(filePath)
    return
  }
  target.webContents.send('open-in-new-tab', filePath)
}

function flushPendingTabFiles(win: BrowserWindow): void {
  const state = getState(win)
  if (!state.rendererReady || !state.initialDocDelivered) return
  const queued = state.pendingTabFiles.splice(0)
  for (const fp of queued) win.webContents.send('open-in-new-tab', fp)
}

// Open file: reuse existing window, else land as a tab in the current window
// (design.md: files open into the current window, not a new one each time).
function openFile(filePath: string): void {
  // If already open, focus that window
  const existing = findWindowForFile(filePath)
  if (existing) {
    existing.focus()
    return
  }

  // Find an untitled empty window to reuse
  const emptyWin = findEmptyWindow()
  if (emptyWin) {
    loadFileInWindow(emptyWin, filePath)
    emptyWin.focus()
    return
  }

  // The document is open nowhere: it becomes a new tab of the window the user
  // is in, instead of one more window on the pile (#99).
  const target = focusedOrLastWindow()
  if (target) {
    openFileAsTab(target, filePath)
    if (target.isMinimized()) target.restore()
    target.focus()
    return
  }

  // Create new window
  const win = createWindow(filePath)
  win.focus()
}

// An untitled window is the natural place for a document that arrives from
// outside the app, but not any untitled window: on macOS it is easy to leave one
// behind another app or on another Space, and delivering the file there looks
// exactly like the file never arrived, because the window that came to the front
// is the one the user was already in (issue #105). Prefer the window the user is
// actually looking at, then fall back to the first one.
function findEmptyWindow(): BrowserWindow | null {
  const isEmpty = (win: BrowserWindow | null): boolean => {
    if (!win || win.isDestroyed()) return false
    const state = windowStates.get(win.id)
    return !!state && !state.filePath
  }

  const focused = BrowserWindow.getFocusedWindow()
  if (isEmpty(focused)) return focused

  for (const [id, state] of windowStates) {
    if (!state.filePath) {
      return BrowserWindow.fromId(id) || null
    }
  }
  return null
}

// Serialize writes per window. A save is valid only while its source document
// remains active; stale queued work must neither overwrite window state nor
// make a later document appear saved.
function saveToPath(win: BrowserWindow, filePath: string, content: string, sourcePath: string | null, rebuildMenu = false): Promise<boolean> {
  const state = getState(win)
  const operation = async (): Promise<boolean> => {
    if (win.isDestroyed() || state.filePath !== sourcePath) return false
    try {
      state.internalSaveCount += 1
      state.isInternalSave = true
      await writeFile(filePath, content, 'utf-8')
      state.lastInternalSaveContent = content
      state.lastKnownMtime = await fileMtimeMsAsync(filePath)
      if (win.isDestroyed() || state.filePath !== sourcePath) return false
      state.filePath = filePath
      state.browsePath = dirname(filePath)
      watchFile(win, state)
      updateTitle(win)
      pushRecentFile(filePath, rebuildMenu)
      return true
    } catch {
      return false
    } finally {
      setTimeout(() => {
        state.internalSaveCount = Math.max(0, state.internalSaveCount - 1)
        state.isInternalSave = state.internalSaveCount > 0
      }, 100)
    }
  }
  const next = state.writeQueue.then(operation, operation)
  state.writeQueue = next.then(() => undefined, () => undefined)
  return next
}

// IPC Handlers

ipcMain.on('open-external', async (event, url: string) => {
  if (typeof url !== 'string') return
  const sourceWindow = getWinFromEvent(event)
  try {
    if (/^https?:\/\//i.test(url)) {
      await shell.openExternal(url)
      return
    }
    if (!sourceWindow || sourceWindow.isDestroyed()) return
    const link = resolveMarkdownLink(url, getState(sourceWindow).filePath)
    if (!link) return
    if (!(await stat(link.path)).isFile()) throw new Error('Not a file')
    // Check readability before creating a tab, so a failed read keeps the source.
    await readFile(link.path, 'utf-8')
    if (sourceWindow.isDestroyed()) return
    // Let the same queue activate existing tabs, including in another window.
    // Sending focus-file separately would race that activation with the anchor.
    const target = findWindowForFile(link.path, false) ?? sourceWindow
    if (target.isDestroyed()) return
    target.webContents.send('open-in-new-tab', link.path, link.fragment, link.line)
    if (target.isMinimized()) target.restore()
    target.focus()
  } catch {
    if (!sourceWindow || sourceWindow.isDestroyed()) return
    void dialog.showMessageBox(sourceWindow, {
      type: 'error',
      message: uiText('无法打开链接指向的文件', 'Could not open the linked file'),
      detail: url,
    })
  }
})

ipcMain.handle('get-file-manager-name', () => fileManagerName())

// Renderer clipboard reads have no transient user activation when the request
// comes from a menu accelerator, so the link command reads it in the main
// process (review on #87).
ipcMain.handle('read-clipboard-text', () => clipboard.readText())

// 渲染层没有 path/url 模块，图片相对路径的基准由这里给：文档自己的 file:// URL。
ipcMain.handle('file-url', (_event, filePath: unknown) => {
  return typeof filePath === 'string' && filePath ? pathToFileURL(filePath).href : null
})

// 放映幻灯片 takes the whole screen. Which window was full screen before a deck
// started is the main process's to remember: leaving the deck must give back a
// full screen the user had chosen for their own reasons, and must not leave one
// behind that the deck switched on.
const fullScreenBeforeSlideshow = new Map<number, boolean>()

ipcMain.handle('slideshow-fullscreen', (event, on: unknown) => {
  const win = getWinFromEvent(event)
  if (!win) return false
  if (on) {
    if (!fullScreenBeforeSlideshow.has(win.id)) fullScreenBeforeSlideshow.set(win.id, win.isFullScreen())
    if (!win.isFullScreen()) win.setFullScreen(true)
  } else {
    const before = fullScreenBeforeSlideshow.get(win.id) ?? false
    fullScreenBeforeSlideshow.delete(win.id)
    if (!before && win.isFullScreen()) win.setFullScreen(false)
  }
  return true
})

// Electron 44 rebuilt the clipboard on the W3C API, so writes return a promise
// at runtime, while the shipped types still declare void. A rejected write must
// not surface as an unhandled rejection: node terminates the process on those.
function copyToClipboard(text: string): void {
  const write = clipboard.writeText(text) as unknown as Promise<void> | undefined
  void write?.catch((err: unknown) => { console.error('clipboard write failed:', err) })
}

function fileManagerName(): 'finder' | 'explorer' | 'file-manager' {
  if (process.platform === 'darwin') return 'finder'
  if (process.platform === 'win32') return 'explorer'
  return 'file-manager'
}

function revealLabel(zh: boolean): string {
  return fileManagerName() === 'explorer'
    ? (zh ? '在资源管理器中显示' : 'Reveal in File Explorer')
    : (zh ? '在 Finder 中显示' : 'Reveal in Finder')
}

// Right-click menu for a tab: the closing actions, plus the path actions that
// make sense for the document in it. Same native menu as the file list.
ipcMain.handle('tab-context-menu', (event, payload: unknown) => {
  const win = getWinFromEvent(event)
  if (!win || typeof payload !== 'object' || payload === null) return
  const { tabId, filePath, canCloseOthers, canCloseRight } = payload as Record<string, unknown>
  if (typeof tabId !== 'string' || tabId.length === 0) return
  const zh = getPreferredLanguage() === 'zh'
  const send = (action: string) => win.webContents.send('tab-menu-action', { action, tabId })
  const items: Electron.MenuItemConstructorOptions[] = [
    { label: zh ? '关闭' : 'Close', click: () => send('close') }
  ]
  if (canCloseOthers === true) {
    items.push({ label: zh ? '关闭其他标签页' : 'Close Other Tabs', click: () => send('close-others') })
  }
  if (canCloseRight === true) {
    items.push({ label: zh ? '关闭右侧标签页' : 'Close Tabs to the Right', click: () => send('close-right') })
  }
  if (typeof filePath === 'string' && filePath.length > 0) {
    items.push({ type: 'separator' })
    // The rest of the menu sends actions back to the renderer; this one is a
    // main-process job, so it runs here and needs no round trip.
    items.push({
      label: zh ? '在新窗口打开' : 'Open in New Window',
      click: () => {
        const opened = createWindow(filePath)
        opened.focus()
      }
    })
    items.push({ label: zh ? '复制路径' : 'Copy path', click: () => copyToClipboard(filePath) })
    items.push({ label: revealLabel(zh), click: () => shell.showItemInFolder(filePath) })
  }
  Menu.buildFromTemplate(items).popup({ window: win })
})

// Right-click menu for a file panel entry. Native menu on purpose: no custom
// popup to theme, keep it accessible and platform familiar.
ipcMain.handle('entry-context-menu', (event, targetPath: unknown, kind: unknown) => {
  const win = getWinFromEvent(event)
  if (!win || typeof targetPath !== 'string' || targetPath.length === 0) return
  const zh = getPreferredLanguage() === 'zh'
  const items: Electron.MenuItemConstructorOptions[] = []
  if (kind !== 'directory') {
    // First item: opening a document in its own tab is the reason this menu is
    // reached for (design.md).
    items.push({
      label: zh ? '在新标签页打开' : 'Open in New Tab',
      click: () => {
        const state = getState(win)
        // Tabs live in the renderer, so the menu only reports the intent.
        if (state.filePath === targetPath) return
        win.webContents.send('open-in-new-tab', targetPath)
      }
    })
    items.push({ type: 'separator' })
  }
  items.push({ label: zh ? '复制路径' : 'Copy path', click: () => copyToClipboard(targetPath) })
  if (kind !== 'directory') {
    items.push({ label: zh ? '用默认应用打开' : 'Open in default app', click: () => { void shell.openPath(targetPath) } })
  }
  items.push({
    label: revealLabel(zh),
    click: () => shell.showItemInFolder(targetPath)
  })
  Menu.buildFromTemplate(items).popup({ window: win })
})

ipcMain.handle('reveal-file', (event) => {
  const win = getWinFromEvent(event)
  if (!win) return false
  const filePath = getState(win).filePath
  if (!filePath) return false
  try {
    shell.showItemInFolder(filePath)
    return true
  } catch {
    return false
  }
})

ipcMain.handle('open-file', async (event) => {
  const win = getWinFromEvent(event)
  if (!win) return null
  const result = await dialog.showOpenDialog(win, {
    filters: [
      { name: 'Markdown', extensions: ['md', 'markdown', 'mdown', 'mkd'] },
      { name: 'Text', extensions: ['txt'] },
      { name: 'All Files', extensions: ['*'] }
    ],
    properties: ['openFile']
  })
  if (result.canceled || result.filePaths.length === 0) return null

  const filePath = result.filePaths[0]

  // If this window has no file, load here; otherwise open in new window
  const state = getState(win)
  if (!state.filePath) {
    try {
      const content = await readFile(filePath, 'utf-8')
      state.filePath = filePath
      state.browsePath = dirname(filePath)
      watchFile(win, state)
      updateTitle(win)
      pushRecentFile(filePath, true)
      state.lastInternalSaveContent = content
      win.webContents.send('file-opened', { path: filePath, content, fileUrl: pathToFileURL(filePath).href })
      return { path: filePath, content }
    } catch {
      return null
    }
  } else {
    openFile(filePath)
    return null
  }
})

ipcMain.handle('open-file-path', async (event, filePath: string) => {
  const win = getWinFromEvent(event)
  if (!win) return null
  const state = getState(win)

  // If this window has no file, load here
  if (!state.filePath) {
    try {
      const content = await readFile(filePath, 'utf-8')
      state.filePath = filePath
      state.browsePath = dirname(filePath)
      watchFile(win, state)
      updateTitle(win)
      pushRecentFile(filePath, true)
      state.lastInternalSaveContent = content
      win.webContents.send('file-opened', { path: filePath, content, fileUrl: pathToFileURL(filePath).href })
      return { path: filePath, content }
    } catch {
      return null
    }
  } else {
    openFile(filePath)
    return null
  }
})

// Switch the window's active document without touching the renderer's content.
// Tabs keep their own editor state in the renderer, so this only re-points what
// belongs to the window: watcher, title, recent list and file panel. The disk
// version is returned so the caller can tell whether it changed while this tab
// was in the background. Passing null (or an empty string) means the active
// document is untitled, which must clear the window's file binding: otherwise a
// save of that untitled document would be written into the previous file.
ipcMain.handle('activate-file', async (event, filePath: unknown) => {
  const win = getWinFromEvent(event)
  if (!win) return null
  if (filePath !== null && filePath !== '' && typeof filePath !== 'string') return null
  const target = typeof filePath === 'string' && filePath.length > 0 ? filePath : null
  const state = getState(win)
  const operation = async (): Promise<{ content: string; fileUrl: string; mtime: number } | null> => {
    if (!target) {
      stopWatching(state)
      state.filePath = null
      state.lastInternalSaveContent = null
      state.lastKnownMtime = 0
      updateTitle(win)
      return null
    }
    try {
      const data = await readFile(target, 'utf-8')
      if (win.isDestroyed()) return null
      state.filePath = target
      state.browsePath = dirname(target)
      state.lastInternalSaveContent = data
      state.lastKnownMtime = await fileMtimeMsAsync(target)
      watchFile(win, state)
      updateTitle(win)
      pushRecentFile(target, true)
      return { content: data, fileUrl: pathToFileURL(target).href, mtime: state.lastKnownMtime }
    } catch {
      return null
    }
  }
  const next = state.writeQueue.then(operation, operation)
  state.writeQueue = next.then(() => undefined, () => undefined)
  return next
})

// Same-directory file panel: list markdown files next to the open file
ipcMain.handle('list-siblings', async (event) => {
  const win = getWinFromEvent(event)
  if (!win) return null
  const state = getState(win)
  return listSiblingFiles(state.filePath, state.browsePath ?? undefined)
})

// Expanding a directory in the file panel reads that one directory.
ipcMain.handle('list-directory', async (_event, dirPath: unknown) => {
  if (typeof dirPath !== 'string' || !dirPath) return null
  return listDirectoryChildren(dirPath)
})

// Open a Markdown file, or walk the panel's root back up, from the file panel.
ipcMain.handle('open-sibling', async (event, filePath: string) => {
  const win = getWinFromEvent(event)
  if (!win || typeof filePath !== 'string') return false
  try {
    const info = await stat(filePath)
    const state = getState(win)
    if (info.isDirectory()) {
      state.browsePath = filePath
      const files = await listSiblingFiles(state.filePath, filePath)
      if (!win.isDestroyed()) win.webContents.send('siblings-changed', files)
      return true
    }
    // Already open in another tab of this window: focus that tab instead of
    // loading the same file twice.
    if (state.tabFiles.includes(filePath) && state.filePath !== filePath) {
      win.webContents.send('focus-file', filePath)
      return true
    }
  } catch {
    return false
  }
  await loadFileInWindow(win, filePath)
  return true
})

ipcMain.on('set-tab-files', (event, paths: unknown) => {
  const win = BrowserWindow.fromWebContents(event.sender)
  if (!win) return
  const state = getState(win)
  state.tabFiles = Array.isArray(paths) ? paths.filter((path): path is string => typeof path === 'string') : []
})

ipcMain.handle('save-file', async (event, content: string, expectedPath?: string, rebuildMenu?: boolean, autosave?: boolean) => {
  const win = getWinFromEvent(event)
  if (!win) return null
  const state = getState(win)
  const sourcePath = state.filePath
  // The caller states which document this content belongs to; '' means untitled.
  // Comparing strictly (rather than only when a path is given) is what stops a
  // save from landing in whatever file the window happened to open last.
  if (typeof expectedPath === 'string' && sourcePath !== (expectedPath.length > 0 ? expectedPath : null)) return null
  let filePath = sourcePath
  if (!filePath) {
    const result = await dialog.showSaveDialog(win, {
      title: uiText('保存 Markdown 文档', 'Save Markdown document'),
      buttonLabel: uiText('保存', 'Save'),
      nameFieldLabel: uiText('文件名：', 'File name:'),
      defaultPath: suggestSavePath(win, suggestFileName(win, content)),
      filters: [
        { name: 'Markdown', extensions: ['md'] },
        { name: 'All Files', extensions: ['*'] }
      ]
    })
    if (result.canceled || !result.filePath) return null
    filePath = result.filePath
  }
  // Auto-save never overwrites an edit that landed after our last read or
  // write: the watcher can miss it (an event during our own write is dropped as
  // a self-echo), so probe the mtime and let the user decide instead. A manual
  // save keeps the old behavior, because the user asked for it explicitly.
  if (autosave && await fileChangedExternally(filePath, state)) {
    notifyExternalChange(win, filePath)
    return null
  }
  const ok = await saveToPath(win, filePath, content, sourcePath, rebuildMenu ?? false)
  return ok ? filePath : null
})

ipcMain.handle('save-file-as', async (event, content: string, expectedPath?: string) => {
  const win = getWinFromEvent(event)
  if (!win) return null
  const sourcePath = getState(win).filePath
  if (typeof expectedPath === 'string' && sourcePath !== (expectedPath.length > 0 ? expectedPath : null)) return null
  const result = await dialog.showSaveDialog(win, {
    title: uiText('另存为', 'Save As'),
    buttonLabel: uiText('保存', 'Save'),
    nameFieldLabel: uiText('文件名：', 'File name:'),
    defaultPath: suggestSavePath(win, suggestFileName(win, content)),
    filters: [
      { name: 'Markdown', extensions: ['md'] },
      { name: 'All Files', extensions: ['*'] }
    ]
  })
  if (result.canceled || !result.filePath) return null
  const ok = await saveToPath(win, result.filePath, content, sourcePath, true)
  return ok ? result.filePath : null
})

ipcMain.handle('export-docx', async (event, payload: unknown) => {
  const win = getWinFromEvent(event)
  const content = typeof payload === 'object' && payload !== null ? (payload as { content?: unknown }).content : payload
  const images = typeof payload === 'object' && payload !== null ? (payload as { images?: unknown }).images : undefined
  if (!win || typeof content !== 'string') return false
  win.show()
  win.focus()
  const diagramImages = images && typeof images === 'object' && !Array.isArray(images)
    ? Object.fromEntries(Object.entries(images as Record<string, unknown>).filter(([, value]) => typeof value === 'string') as Array<[string, string]>)
    : undefined
  const baseName = suggestFileName(win, content) ?? 'untitled'
  const result = await dialog.showSaveDialog(win, {
    title: uiText('导出 Word 文档', 'Export Word document'),
    buttonLabel: uiText('导出', 'Export'),
    nameFieldLabel: uiText('文件名：', 'File name:'),
    defaultPath: suggestSavePath(win, `${baseName}.docx`),
    filters: [{ name: 'Word Document', extensions: ['docx'] }]
  })
  if (result.canceled || !result.filePath) return false
  try {
    const { markdownToDocx } = await import('./docx-export')
    await writeFile(result.filePath, await markdownToDocx({ content, sourcePath: getState(win).filePath, images: diagramImages }))
    shell.showItemInFolder(result.filePath)
    return true
  } catch (error) {
    console.error('Word export failed', error)
    await dialog.showMessageBox(win, {
      type: 'error',
      buttons: [uiText('好', 'OK')],
      message: uiText('无法导出 Word 文档', 'Could not export the Word document'),
      detail: error instanceof Error ? error.message : String(error),
    })
    return false
  }
})

ipcMain.handle('export-image', async (event, snapshot: unknown, preset: unknown) => {
  const win = getWinFromEvent(event)
  if (!win || (preset !== 'desktop' && preset !== 'mobile') || !snapshot || typeof snapshot !== 'object') return false
  win.show()
  win.focus()
  const { html, styles, bodyClass, background } = snapshot as { html?: unknown; styles?: unknown; bodyClass?: unknown; background?: unknown }
  if (typeof html !== 'string' || typeof styles !== 'string' || typeof bodyClass !== 'string' || typeof background !== 'string') return false
  const baseName = suggestFileName(win) ?? 'untitled'
  const suffix = preset === 'desktop' ? 'desktop' : 'mobile'
  const result = await dialog.showSaveDialog(win, {
    title: uiText('导出 PNG 图片', 'Export PNG images'),
    buttonLabel: uiText('导出', 'Export'),
    nameFieldLabel: uiText('文件名：', 'File name:'),
    defaultPath: suggestSavePath(win, `${baseName}-${suffix}.png`),
    filters: [{ name: 'PNG Image', extensions: ['png'] }]
  })
  if (result.canceled || !result.filePath) return false
  try {
    const { renderDocumentImages } = await import('./image-export')
    const pages = await renderDocumentImages({ html, styles, bodyClass, background }, preset)
    if (pages.length === 0) throw new Error('没有可导出的内容')

    const extension = extname(result.filePath)
    const basePath = extension ? result.filePath.slice(0, -extension.length) : result.filePath
    const digits = String(pages.length).length
    const outputPaths = pages.map((_, index) => index === 0
      ? result.filePath
      : `${basePath}-${String(index + 1).padStart(digits, '0')}${extension}`)
    const conflicts = outputPaths.slice(1).filter((path) => existsSync(path))
    if (conflicts.length > 0) {
      const response = await dialog.showMessageBox(win, {
        type: 'warning',
        buttons: [uiText('取消', 'Cancel'), uiText('替换', 'Replace')],
        defaultId: 0,
        cancelId: 0,
        message: uiText('部分图片已存在', 'Some images already exist'),
        detail: uiText(`将替换 ${conflicts.length} 张同名图片。`, `${conflicts.length} image${conflicts.length === 1 ? '' : 's'} with the same name will be replaced.`),
      })
      if (response.response !== 1) return false
    }

    await Promise.all(pages.map((page, index) => writeFile(outputPaths[index], page)))
    shell.showItemInFolder(outputPaths[0])
    return true
  } catch (error) {
    console.error('Image export failed', error)
    await dialog.showMessageBox(win, {
      type: 'error',
      buttons: [uiText('好', 'OK')],
      message: uiText('无法导出图片', 'Could not export the images'),
      detail: error instanceof Error ? error.message : String(error),
    })
    return false
  }
})

ipcMain.handle('export-pdf', async (event) => {
  const win = getWinFromEvent(event)
  if (!win) return false
  const result = await dialog.showSaveDialog(win, {
    title: uiText('导出 PDF', 'Export PDF'),
    buttonLabel: uiText('导出', 'Export'),
    nameFieldLabel: uiText('文件名：', 'File name:'),
    defaultPath: suggestSavePath(win, suggestFileName(win)),
    filters: [{ name: 'PDF', extensions: ['pdf'] }]
  })
  if (result.canceled || !result.filePath) return false

  try {
    const background = await win.webContents.executeJavaScript('getComputedStyle(document.body).backgroundColor') as string
    // 打印的是这个窗口本身，所以先把编辑器的痕迹收起来：光标、选区、以及当前行
    // 因为「正在编辑」而显形的源码都不该上纸。
    await win.webContents.executeJavaScript('window.__colamdPrintExport?.enter()').catch(() => {})
    const cssKey = await win.webContents.insertCSS(
      `@media print {
        /* The margins are the page's, so they repeat, and the page carries the
           theme background: without it the margin area stays paper white and a
           warm or dark theme ends up with a bright frame around every page. */
        @page { margin: 20mm 18mm; background: ${background}; }
        html, body, #editor { height: auto !important; overflow: visible !important; background: ${background} !important; }
        #editor { margin: 0 !important; padding: 0 !important; }
        /* 光标与选区是编辑器的东西，不是文档的内容。 */
        .cm-cursor, .cm-cursorLayer, .cm-selectionLayer, .cm-selectionBackground { display: none !important; }
        /* A cell has to break a long token (JSON, a URL) instead of forcing the
           table wider than the page: one unbreakable string sets a minimum width
           the table cannot go below, and the last column ends up cut off at the
           paper's edge (#108). The table already carries width: 100% in the
           theme; this is what lets it actually shrink to that width. */
        #editor .cm-content th, #editor .cm-content td { overflow-wrap: anywhere !important; word-break: break-word !important; }
      }`
    )
    try {
      const pdfData = await win.webContents.printToPDF({
        margins: { top: 0, bottom: 0, left: 0, right: 0 },
        printBackground: true,
        pageSize: 'A4'
      })
      await writeFile(result.filePath, pdfData)
      return true
    } finally {
      await win.webContents.removeInsertedCSS(cssKey)
    }
  } catch {
    return false
  } finally {
    await win.webContents.executeJavaScript('window.__colamdPrintExport?.exit()').catch(() => {})
  }
})

// 导出幻灯片 PDF (File → Export Slides PDF). One `---` is one sheet, 16:9, on the
// theme's own paper: the deck, as something you can carry anywhere. The renderer
// owns the page — it has the stylesheet and the measurement — and this side owns
// the file and the dialog. The renderer is asked to become paper only once the
// destination is chosen: a document laid out as sheets behind a save dialog
// reads as the app having come apart.
async function exportSlidesPDF(win: BrowserWindow | null): Promise<boolean> {
  if (!win || win.isDestroyed()) return false
  const base = suggestFileName(win)
  const result = await dialog.showSaveDialog(win, {
    title: uiText('导出幻灯片 PDF', 'Export Slides PDF'),
    buttonLabel: uiText('导出', 'Export'),
    nameFieldLabel: uiText('文件名：', 'File name:'),
    defaultPath: suggestSavePath(win, base ? `${base}-slides` : 'slides'),
    filters: [{ name: 'PDF', extensions: ['pdf'] }]
  })
  if (result.canceled || !result.filePath) return false

  const sheet = await win.webContents
    .executeJavaScript('window.__colamdSlidesExport ? window.__colamdSlidesExport.enter() : false')
    .catch(() => false) as { width: number; height: number } | false
  if (!sheet) return false

  // 幻灯片也是文档：光标、选区、当前行显形的源码都不该上纸。
  await win.webContents.executeJavaScript('window.__colamdPrintExport?.enter()').catch(() => {})

  try {
    const pdfData = await win.webContents.printToPDF({
      margins: { top: 0, bottom: 0, left: 0, right: 0 },
      printBackground: true,
      preferCSSPageSize: true,
      pageSize: { width: sheet.width, height: sheet.height }
    })
    await writeFile(result.filePath, pdfData)
    return true
  } catch {
    return false
  } finally {
    await win.webContents.executeJavaScript('window.__colamdPrintExport?.exit()').catch(() => {})
    await win.webContents.executeJavaScript('window.__colamdSlidesExport?.exit()').catch(() => {})
  }
}

// 导出 HTML 与图片走的是另一条路：渲染进程把当前文档的快照（内容 + 样式）交给主进程，
// 主进程在隐藏窗口里重新排版，不碰用户眼前的这个窗口。

function escapeHTML(value: string): string {
  return value.replace(/[&<>"']/g, (char) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  })[char] ?? char)
}

ipcMain.handle('export-html', async (event, snapshot: {
  content: string
  html: string
  document: string
  styles: string
  bodyClass: string
}) => {
  const win = getWinFromEvent(event)
  if (!win) return false
  const baseName = suggestFileName(win, snapshot.content) ?? 'untitled'
  const result = await dialog.showSaveDialog(win, {
    title: uiText('导出 HTML', 'Export HTML'),
    buttonLabel: uiText('导出', 'Export'),
    nameFieldLabel: uiText('文件名：', 'File name:'),
    defaultPath: suggestSavePath(win, `${baseName}.html`),
    filters: [{ name: 'HTML', extensions: ['html'] }]
  })
  if (result.canceled || !result.filePath) return false

  const title = escapeHTML(baseName)
  const bodyClass = escapeHTML(snapshot.bodyClass)
  // 优先用语义化那一份：导出的是**一篇文档**，不该带上编辑器自己的行结构和类名
  const renderedContent = snapshot.document || snapshot.html || `<pre>${escapeHTML(snapshot.content)}</pre>`
  const exportStyles = snapshot.styles || ''
  const documentHTML = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${title}</title>
  <style>${exportStyles}
    html, body { height: auto; overflow: visible; }
    body { min-width: 320px; }
    #titlebar, #file-panel, #source-editor { display: none !important; }
    #editor { height: auto !important; min-height: 100vh; overflow: visible !important; padding: 0 !important; }
  </style>
</head>
<body class="${bodyClass}">
  <article class="colamd-document">${renderedContent}</article>
</body>
</html>
`

  try {
    await writeFile(result.filePath, documentHTML, 'utf-8')
    shell.showItemInFolder(result.filePath)
    return true
  } catch {
    return false
  }
})

// Bundled Markdown documents open in an in-memory window. This keeps Help
// useful even in a signed/read-only app bundle and avoids starting a watcher.
async function openBundledDocument(fileName: string): Promise<void> {
  try {
    const content = await readFile(join(demoDir, fileName), 'utf-8')
    createWindow(undefined, content, demoDir)
  } catch {
    createWindow(undefined, undefined, demoDir)
  }
}

async function openChangelogOnceForVersion(): Promise<void> {
  if (!app.isPackaged) return
  const version = app.getVersion()
  try {
    const saved = JSON.parse(await readFile(releaseNoticePath, 'utf-8')) as { changelogVersion?: unknown }
    if (saved.changelogVersion === version) return
  } catch {
    // First launch or an invalid marker: show the changelog and rewrite it.
  }

  try {
    const content = await readFile(join(demoDir, 'changelog.md'), 'utf-8')
    createWindow(undefined, content, demoDir)
    await writeFile(releaseNoticePath, JSON.stringify({ changelogVersion: version }), 'utf-8')
  } catch {
    // Do not mark the version as seen if the bundled changelog could not open.
  }
}

async function openCheatsheet(language: 'zh' | 'en' = 'zh'): Promise<void> {
  try {
    const fileName = language === 'en' ? 'cheatsheet-en.md' : 'cheatsheet.md'
    const content = await readFile(join(cheatsheetDir, fileName), 'utf-8')
    createWindow(undefined, content, demoDir, pathToFileURL(join(cheatsheetDir, fileName)).href)
  } catch {
    createWindow(undefined, undefined, demoDir)
  }
}

ipcMain.handle('load-custom-theme', async (event) => {
  const win = getWinFromEvent(event)
  if (!win) return null
  const result = await dialog.showOpenDialog(win, {
    filters: [{ name: 'CSS', extensions: ['css'] }],
    properties: ['openFile']
  })
  if (result.canceled || result.filePaths.length === 0) return null

  try {
    const srcPath = result.filePaths[0]
    const fileName = basename(srcPath)
    const destPath = join(themesDir, fileName)
    await copyFile(srcPath, destPath)
    const css = await readFile(destPath, 'utf-8')
    buildMenu() // rebuild menu to include new theme
    return { name: fileName, css }
  } catch {
    return null
  }
})

ipcMain.handle('load-theme-css', async (_event, fileName: string) => {
  try {
    return await readFile(join(themesDir, fileName), 'utf-8')
  } catch {
    return null
  }
})

// Renderer reports the applied theme; the Theme menu checkmarks are updated
// in place (never rebuild the menu from an IPC callback — setApplicationMenu
// inside a menu-triggered path hangs the main process).
let currentTheme = 'elegant'
// Which side of the window the file panel occupies. The renderer owns the
// preference (localStorage, beside the panel's width) and reports it here so the
// View menu's checkmarks tell the truth; main keeps no copy of it on disk.
let currentPanelSide: 'left' | 'right' = 'right'
let currentPageWidth: 'narrow' | 'standard' | 'wide' = 'standard'
let themeMenuItems: Array<{ id: string; theme: string }> = []
// Enumerate installed system font families for the font settings dialog (#7752855).
//   macOS   NSFontManager via JXA — the same source as the macOS font panel — so the
//           list matches what the system and other apps (e.g. Typora) show, with
//           localized family names.
//   Windows WPF's SystemFontFamilies via PowerShell — the registry's installed
//           families with their proper names (the same list the system font pickers
//           show). v2.7.23 及之前这里只有 macOS 有实现，Windows 的字体下拉一直是空的。
//   Linux   fc-list. Result is cached after the first load on every platform.
let systemFontFamilies: string[] | null = null
let systemFontFamiliesPromise: Promise<string[]> | null = null

function loadSystemFontFamilies(): Promise<string[]> {
  if (systemFontFamilies) return Promise.resolve(systemFontFamilies)
  if (systemFontFamiliesPromise) return systemFontFamiliesPromise
  systemFontFamiliesPromise = new Promise((resolve) => {
    // Windows/Linux 的列举输出一行可能带多个名字（WPF 的复合族、fc-list 的别名表），
    // 按逗号再拆一层；macOS 的 NSFontManager 每行一个族名，不拆。
    const finish = (stdout: string, splitCommas: boolean): void => {
      try {
        const collator = new Intl.Collator(app.getLocale().startsWith('zh') ? 'zh-Hans' : 'en', { sensitivity: 'base', numeric: true })
        const names = stdout.split('\n').flatMap((line) => (splitCommas ? line.split(',') : [line])).map((s) => s.trim()).filter(Boolean)
        systemFontFamilies = [...new Set(names)].sort(collator.compare)
      } catch {
        systemFontFamilies = []
      }
      resolve(systemFontFamilies)
    }
    if (process.platform === 'darwin') {
      const script = [
        'ObjC.import("AppKit")',
        'const nm = $.NSFontManager.sharedFontManager',
        'const out = []',
        'const fams = nm.availableFontFamilies.js',
        'for (const f of fams) { out.push(nm.localizedNameForFamilyFace($(f), $()).js) }',
        'out.join("\\n")'
      ].join('; ')
      execFile('osascript', ['-l', 'JavaScript', '-e', script], { maxBuffer: 4 * 1024 * 1024, timeout: 15000 }, (err, stdout) => {
        if (err) console.error('[font-list] osascript failed:', (err as NodeJS.ErrnoException).message)
        finish(err ? '' : stdout, false)
      })
      return
    }
    if (process.platform === 'win32') {
      // 输出强制走 UTF-8：中文 Windows 的控制台代码页是 GBK，不设这个，
      // 中文字体名会按 GBK 字节回来，execFile 再按 UTF-8 解就成了乱码
      const script = '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; Add-Type -AssemblyName PresentationCore; [System.Windows.Media.Fonts]::SystemFontFamilies | ForEach-Object { $_.Source }'
      execFile('powershell.exe', ['-NoProfile', '-Command', script], { maxBuffer: 4 * 1024 * 1024, timeout: 20000 }, (err, stdout) => {
        if (err) console.error('[font-list] powershell failed:', (err as NodeJS.ErrnoException).message)
        finish(err ? '' : stdout, true)
      })
      return
    }
    if (process.platform === 'linux') {
      execFile('fc-list', [':', 'family'], { maxBuffer: 4 * 1024 * 1024, timeout: 15000 }, (err, stdout) => {
        if (err) console.error('[font-list] fc-list failed:', (err as NodeJS.ErrnoException).message)
        finish(err ? '' : stdout, true)
      })
      return
    }
    resolve([])
  })
  return systemFontFamiliesPromise
}

ipcMain.handle('list-system-fonts', () => loadSystemFontFamilies())

// Broadcast editor font changes from one window to the others (#7752855)
ipcMain.handle('set-editor-font', (_event, prefs: unknown) => {
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.webContents === _event.sender) continue
    if (!win.webContents.isDestroyed()) win.webContents.send('editor-font-changed', prefs)
  }
})

// External edit collided with unsaved local changes. Pause the editor's
// autosave (renderer side) and ask the user which version survives.
ipcMain.handle('report-external-conflict', async (event, localContent: unknown) => {
  const win = getWinFromEvent(event)
  if (!win) {
    event.sender.send('external-conflict-result', { action: 'keep' })
    return
  }
  const state = getState(win)
  const filePath = state.filePath
  const choice = await dialog.showMessageBox(win, {
    type: 'warning',
    buttons: [
      uiText('保留我的版本（继续编辑）', 'Keep my version (keep editing)'),
      uiText('加载磁盘上的版本（我的内容会存成恢复文件）', 'Load the version on disk (my version is kept as a recovery file)')
    ],
    defaultId: 0,
    cancelId: 0,
    message: uiText('文件已被其他程序修改', 'The file was changed by another program'),
    detail: uiText(
      '你正在编辑的内容尚未保存，同时磁盘上的文件已被外部修改。请选择保留哪个版本。',
      'Your edits are not saved yet, and the file on disk changed. Choose which version to keep.'
    )
  })
  if (win.isDestroyed()) return
  if (choice.response === 1 && filePath) {
    try {
      const data = await readFile(filePath, 'utf-8')
      // Loading the disk version is the one move in this app that throws unsaved
      // input away for good (the editor flushes its undo history at the same
      // time), so the version being dropped is written down first. If that write
      // fails we do NOT discard anything: the fall-through keeps the user's
      // version in the editor instead.
      const recoveryPath = await keepRecoveredCopy(filePath, localContent)
      if (!recoveryPath) throw new Error('未保留恢复副本')
      state.lastInternalSaveContent = data
      event.sender.send('external-conflict-result', {
        action: 'load',
        content: data,
        recoveryPath
      })
      return
    } catch (error) {
      console.error('Could not keep the unsaved version, keeping the editor version instead', error)
    }
  }
  event.sender.send('external-conflict-result', { action: 'keep' })
})

// The copy that makes discarding safe. Named after the document so the folder
// stays readable years later, with a local timestamp to the second.
async function keepRecoveredCopy(filePath: string, content: unknown): Promise<string | null> {
  if (typeof content !== 'string' || content.trim() === '') return null
  const now = new Date()
  const pad = (value: number) => String(value).padStart(2, '0')
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
  const target = join(recoveryDir, `${basename(filePath, extname(filePath))}-${stamp}.md`)
  try {
    await mkdir(recoveryDir, { recursive: true })
    await writeFile(target, content, 'utf-8')
    return target
  } catch (error) {
    console.error('Could not write the recovery copy', error)
    return null
  }
}

// The renderer names the recovery file it was just told about; nothing outside
// our own recovery folder is allowed through.
ipcMain.handle('reveal-path', (_event, target: unknown) => {
  if (typeof target !== 'string' || !target) return false
  const root = resolve(recoveryDir)
  const path = resolve(target)
  if (path !== root && !path.startsWith(root + sep)) return false
  shell.showItemInFolder(path)
  return true
})

ipcMain.handle('report-theme', (_event, theme: unknown) => {
  const next = typeof theme === 'string' && theme ? theme : 'elegant'
  if (next === currentTheme) return
  currentTheme = next
  updateThemeMenuChecks()
})

ipcMain.handle('report-panel-side', (_event, side: unknown) => {
  const next: 'left' | 'right' = side === 'left' ? 'left' : 'right'
  if (next === currentPanelSide) return
  currentPanelSide = next
  updatePanelSideMenuChecks()
})

ipcMain.handle('report-page-width', (_event, width: unknown) => {
  const next: 'narrow' | 'standard' | 'wide' =
    width === 'narrow' || width === 'wide' ? width : 'standard'
  if (next === currentPageWidth) return
  currentPageWidth = next
  updatePageWidthMenuChecks()
})

// The Windows window controls are painted by the OS inside our own row, so their
// strip has to carry the theme's chrome colour. The renderer resolves the live
// computed colours and reports them on every theme change; the overlay only
// exists on Windows, and older runtimes without the API simply keep the default.
ipcMain.handle('report-titlebar-colors', (event, colors: unknown) => {
  if (process.platform !== 'win32') return
  const win = BrowserWindow.fromWebContents(event.sender)
  if (!win || win.isDestroyed()) return
  const payload = colors as { background?: unknown; symbol?: unknown } | null
  // Plain #rrggbb only: the platform parses no CSS Color 4, and a value it cannot
  // read fails the whole call, leaving the buttons on whatever they were created
  // with (2026-09-15, a light strip over a black row shipped to a Windows tester
  // because the renderer handed over `color(srgb …)`).
  const hex = (value: unknown): string | null =>
    typeof value === 'string' && /^#[0-9a-fA-F]{6}$/.test(value) ? value : null
  const background = hex(payload?.background)
  if (!background) return
  const symbol = hex(payload?.symbol)
  try {
    win.setTitleBarOverlay({ color: background, ...(symbol ? { symbolColor: symbol } : {}), height: TITLEBAR_HEIGHT })
  } catch (error) {
    // Not silent: a swallowed failure here is invisible in the UI, and that is
    // exactly how the colours above went unnoticed until a Windows screenshot.
    console.error('title bar overlay update failed:', error)
  }
})

// The row's own menu button (Windows, where the menu bar is hidden). It pops the
// application menu in place, so the menu stays the same native menu everywhere.
ipcMain.handle('popup-app-menu', (event) => {
  const win = BrowserWindow.fromWebContents(event.sender)
  if (!win || win.isDestroyed()) return
  Menu.getApplicationMenu()?.popup({ window: win })
})

// ColaMD CT：主题化的应用菜单（渲染端 app-menu.ts）不走原生菜单，动作经这里
// 转发到既有 channel（menu-save / toggle-source-mode / set-theme / open-font-settings …），
// 渲染端已有的 onMenuX 监听器原样复用，一套行为两条入口。open- 前缀是 v2.7.24 加的
// （编辑器字体 / 偏好设置两条 channel 原本只能从原生菜单触达）。
ipcMain.handle('app-menu-action', (event, channel: unknown, ...args: unknown[]) => {
  if (typeof channel !== 'string' || !/^(?:menu-|editor:|open-|toggle-|set-|step-)/.test(channel)) return
  const win = BrowserWindow.fromWebContents(event.sender)
  if (win && !win.isDestroyed()) {
    win.webContents.send(channel, ...args)
    return
  }
  sendToFocused(channel, ...args)
})

// ColaMD CT：模块菜单要触达、但活儿只能干在主进程的几件事（此前只有原生菜单能碰）。
// 「清除最近记录」顺带重建菜单（clearRecentFiles 自己做），与原生菜单同一条路。
ipcMain.handle('clear-recent-files', () => {
  clearRecentFiles()
})

ipcMain.handle('export-slides-pdf', () => {
  void exportSlidesPDF(getFocusedWindow() ?? BrowserWindow.getAllWindows().find((candidate) => !candidate.isDestroyed()) ?? null)
})

ipcMain.handle('show-about', () => {
  void showAboutDialog()
})

// 编辑模块的剪贴板四件套：对发起的窗口执行浏览器原生编辑命令——和原生菜单里
// role: cut/copy/paste/selectAll 走的是同一条底层路，焦点与选区不动（模块菜单不夺焦）。
ipcMain.handle('edit-command', (event, command: unknown) => {
  if (command !== 'cut' && command !== 'copy' && command !== 'paste' && command !== 'selectAll') return
  const win = BrowserWindow.fromWebContents(event.sender)
  if (!win || win.isDestroyed()) return
  if (command === 'selectAll') win.webContents.selectAll()
  else if (command === 'cut') win.webContents.cut()
  else if (command === 'copy') win.webContents.copy()
  else win.webContents.paste()
})

ipcMain.handle('list-custom-themes', () => {
  try {
    return readdirSync(themesDir).filter((file: string) => file.endsWith('.css')).sort()
  } catch {
    return [] // themes 目录可能还不存在
  }
})

ipcMain.handle('set-language', (_event, language: unknown) => {
  if (language === 'zh' || language === 'en') setPreferredLanguage(language)
})

ipcMain.handle('set-default-app', () => {
  setAsDefaultApp()
})

ipcMain.handle('open-whats-new', () => {
  void openBundledDocument('changelog.md')
})

ipcMain.handle('open-cheatsheet', () => {
  void openCheatsheet(getPreferredLanguage())
})

ipcMain.handle('get-language', () => getPreferredLanguage())

// Menu — targets the focused window

// 设为默认应用：三个平台各干各的。
//
//   macOS   LaunchServices 一条 JXA 脚本直接接管扩展名（bundleId 必须是本应用的：
//           CT 用 ai.marswave.colamdct——官方版写死的是官方 id，对 CT 无效）。
//   Windows Win8 起不允许应用静默改「默认应用」，标准做法（VSCode 同款）是：把
//           ProgId + Capabilities 写进 HKCU，注册进 RegisteredApplications，让
//           ColaMD CT 出现在系统的候选列表里，再替用户打开默认应用设置页选一下。
//   Linux   xdg-mime default <desktop> text/markdown。
const FILE_EXTENSIONS = ['md', 'markdown', 'mdown', 'mkd', 'txt']

function setAsDefaultApp(): void {
  if (process.platform === 'darwin') {
    setAsDefaultAppMacOS()
    return
  }
  if (process.platform === 'win32') {
    void setAsDefaultAppWindows()
    return
  }
  void setAsDefaultAppLinux()
}

function setAsDefaultAppMacOS(): void {
  const script = `
    ObjC.import('CoreServices');
    var bundleID = 'ai.marswave.colamdct';
    var exts = ['md', 'markdown', 'mdown', 'mkd', 'txt'];
    var results = [];
    for (var i = 0; i < exts.length; i++) {
      var ext = exts[i];
      try {
        var uti = $.UTTypeCreatePreferredIdentifierForTag(
          $.kUTTagClassFilenameExtension,
          $(ext),
          null
        );
        if (!uti) throw new Error('Could not resolve file type');
        var status = String($.LSSetDefaultRoleHandlerForContentType(uti, $.kLSRolesAll, $(bundleID)));
        results.push(ext + ': ' + (status === '0' ? 'OK' : 'error ' + status));
      } catch (e) {
        results.push(ext + ': ' + e.message);
      }
    }
    JSON.stringify(results);
  `

  execFile('osascript', ['-l', 'JavaScript', '-e', script], (error, stdout, stderr) => {
    if (error) {
      dialog.showMessageBox({
        type: 'error',
        message: uiText('无法把 ColaMD CT 设为默认应用。', 'Could not set ColaMD CT as the default app.'),
        detail: stderr || error.message
      })
      return
    }
    try {
      const results: string[] = JSON.parse(stdout.trim())
      const allOk = results.every((r) => r.endsWith(': OK'))
      dialog.showMessageBox({
        type: 'info',
        message: allOk
          ? uiText('ColaMD CT 已设为 Markdown 文件的默认应用。', 'ColaMD CT is now the default app for Markdown files.')
          : uiText('部分扩展名未能关联，可能需要在系统设置里手动确认。', 'Some file types could not be associated. System Settings may need manual adjustment.'),
        detail: results.join('\n')
      })
    } catch {
      dialog.showMessageBox({
        type: 'info',
        message: uiText('已请求设为默认应用，可能需要在系统对话框里确认。', 'Default app request sent. You may need to confirm in the system dialog.')
      })
    }
  })
}

/** reg.exe 逐条写值；任一条失败都如实汇报，不静默吞掉。 */
function reg(args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile('reg', args, { windowsHide: true }, (error, _stdout, stderr) => {
      if (error) reject(new Error(stderr || error.message))
      else resolve()
    })
  })
}

async function setAsDefaultAppWindows(): Promise<void> {
  const exe = process.execPath
  const progId = 'ColaMDCT.Document'
  const label = uiText('Markdown 文档', 'Markdown Document')
  try {
    // 1) ProgId：这一类文件用什么命令打开、什么图标
    await reg(['add', `HKCU\\Software\\Classes\\${progId}`, '/ve', '/d', label, '/f'])
    await reg(['add', `HKCU\\Software\\Classes\\${progId}\\DefaultIcon`, '/ve', '/d', `${exe},0`, '/f'])
    await reg(['add', `HKCU\\Software\\Classes\\${progId}\\shell\\open\\command`, '/ve', '/d', `"${exe}" "%1"`, '/f'])
    // 2) 每个扩展名的 OpenWithProgids 挂上它
    for (const ext of FILE_EXTENSIONS) {
      await reg(['add', `HKCU\\Software\\Classes\\.${ext}\\OpenWithProgids`, '/v', progId, '/t', 'REG_NONE', '/d', '', '/f'])
    }
    // 3) Capabilities + RegisteredApplications：进系统的候选列表
    const cap = 'HKCU\\Software\\ColaMDCT\\Capabilities'
    await reg(['add', cap, '/v', 'ApplicationName', '/d', 'ColaMD CT', '/f'])
    await reg(['add', cap, '/v', 'ApplicationDescription', '/d', 'ColaMD CT — Markdown editor', '/f'])
    for (const ext of FILE_EXTENSIONS) {
      await reg(['add', `${cap}\\FileAssociations`, '/v', `.${ext}`, '/d', progId, '/f'])
    }
    await reg(['add', 'HKCU\\Software\\RegisteredApplications', '/v', 'ColaMD CT', '/d', 'Software\\ColaMDCT\\Capabilities', '/f'])
    // Win8+ 不许应用替用户改默认：注册完成后把设置页带到眼前，一步点选
    shell.openExternal('ms-settings:defaultapps')
    await dialog.showMessageBox({
      type: 'info',
      message: uiText('ColaMD CT 已注册为 Markdown 的候选应用', 'ColaMD CT registered as a candidate for Markdown'),
      detail: uiText(
        'Windows 不允许应用直接修改默认应用。已为你打开系统设置，请在「按文件类型选择默认应用」里把 .md 指向 ColaMD CT。',
        'Windows does not let apps change defaults directly. Settings is now open — pick ColaMD CT for .md under "Choose defaults by file type".'
      ),
    })
  } catch (error) {
    await dialog.showMessageBox({
      type: 'error',
      message: uiText('注册文件关联失败。', 'Could not register the file association.'),
      detail: error instanceof Error ? error.message : String(error)
    })
  }
}

async function setAsDefaultAppLinux(): Promise<void> {
  const run = (cmd: string, args: string[]): Promise<string> =>
    new Promise((resolve, reject) => {
      execFile(cmd, args, { windowsHide: true }, (error, stdout, stderr) => {
        if (error) reject(new Error(stderr || error.message))
        else resolve(stdout)
      })
    })
  // electron-builder 用包名生成 desktop 文件；CT 是 colamd-ct.desktop，留 colamd.desktop 兜底
  const candidates = ['colamd-ct.desktop', 'colamd.desktop']
  let applied = ''
  const errors: string[] = []
  for (const desktop of candidates) {
    try {
      await run('xdg-mime', ['default', desktop, 'text/markdown'])
      await run('xdg-mime', ['default', desktop, 'text/x-markdown'])
      applied = desktop
      break
    } catch (error) {
      errors.push(`${desktop}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  await dialog.showMessageBox({
    type: applied ? 'info' : 'error',
    message: applied
      ? uiText(`已把 ${applied} 设为 text/markdown 的默认应用。`, `${applied} is now the default for text/markdown.`)
      : uiText('无法设置默认应用（需要 xdg-mime）。', 'Could not set the default app (xdg-mime required).'),
    detail: errors.length ? errors.join('\n') : undefined,
  })
}

function getFocusedWindow(): BrowserWindow | null {
  return BrowserWindow.getFocusedWindow()
}

function getPreferredCheatsheetLanguage(): 'zh' | 'en' {
  return getPreferredLanguage()
}

let latestVersion: string | null = null

function sendToFocused(channel: string, ...args: unknown[]): void {
  const win = getFocusedWindow() ?? BrowserWindow.getAllWindows().find((candidate) => !candidate.isDestroyed())
  if (win) win.webContents.send(channel, ...args)
}

// ColaMD CT：格式子菜单按命令注册表生成。快捷键取合并表（默认 + 用户改绑）。
function formatSubmenu(zh: boolean): Electron.MenuItemConstructorOptions[] {
  const accelerators = getMergedAccelerators()
  const commandsOf = (group: string) => EDITOR_COMMANDS.filter((command) => command.group === group)
  const item = (id: string): Electron.MenuItemConstructorOptions => {
    const spec = EDITOR_COMMANDS.find((command) => command.id === id)
    const accelerator = accelerators[id]
    return {
      label: spec ? (zh ? spec.zh : spec.en) : id,
      ...(accelerator ? { accelerator } : {}),
      click: () => sendToFocused('editor:format', id),
    }
  }
  const headingSubmenu: Electron.MenuItemConstructorOptions[] = [
    item('heading1'), item('heading2'), item('heading3'),
    item('heading4'), item('heading5'), item('heading6'),
    { type: 'separator' },
    item('paragraph'), item('promoteHeading'), item('demoteHeading'),
  ]
  const inline = commandsOf('inline').map((command) => item(command.id))
  const list = commandsOf('list').map((command) => item(command.id))
  const block = commandsOf('block').map((command) => item(command.id))
  const insert = commandsOf('insert').map((command) => item(command.id))
  return [
    ...inline,
    { type: 'separator' },
    { label: zh ? '标题' : 'Heading', submenu: headingSubmenu },
    { type: 'separator' },
    ...list,
    { type: 'separator' },
    ...block,
    { type: 'separator' },
    ...insert,
  ]
}

// ColaMD CT：非 macOS 的「关于」弹窗。Electron 的 role:'about' 只在 macOS 有实际行为，
// Windows/Linux 上那个菜单项按下去什么也不发生（v2.7.23 及之前一直是哑的）。
async function showAboutDialog(): Promise<void> {
  const choice = await dialog.showMessageBox({
    type: 'info',
    title: uiText('关于 ColaMD CT', 'About ColaMD CT'),
    message: 'ColaMD CT',
    detail: `${uiText('版本', 'Version')} ${app.getVersion()}\n\n${uiText('Typora 手感增强版 ColaMD。', 'A Typora-parity enhancement of ColaMD.')}`,
    buttons: [uiText('项目主页', 'Project Page'), uiText('关闭', 'Close')],
    defaultId: 1,
    cancelId: 1,
  })
  if (choice.response === 0) void shell.openExternal('https://github.com/fakerUNcode/colaMD-CT')
}

// ColaMD CT：验收用的菜单快照——把 buildMenu 搭出的模板序列化成 label/accelerator/
// role/是否有 click 的两层列表（只读、不带走行为）。verify:menu-parity 拿它对齐
// 「原生菜单有的，Windows 模块菜单也要有」。
export interface MenuSpecItem {
  label: string
  accelerator: string | null
  role: string | null
  hasClick: boolean
  hasSubmenu: boolean
}
export interface MenuSpecEntry {
  label: string
  items: MenuSpecItem[]
}
let currentMenuSpec: MenuSpecEntry[] = []

ipcMain.handle('ct-debug:menu-spec', () => currentMenuSpec)

function buildMenu(): void {
  const isMac = process.platform === 'darwin'

  // Scan custom themes synchronously for menu building
  const customThemeItems: Electron.MenuItemConstructorOptions[] = []
  try {
    const files = readdirSync(themesDir).filter((f: string) => f.endsWith('.css')).sort()
    for (const file of files) {
      customThemeItems.push({
        label: file.replace(/\.css$/, ''),
        id: `theme-custom-${file}`,
        checked: currentTheme === `custom:${file}`,
        type: 'checkbox' as const,
        click: async () => {
          try {
            const css = await readFile(join(themesDir, file), 'utf-8')
            sendToFocused('set-theme', `custom:${file}`)
            sendToFocused('set-custom-css', css)
          } catch { /* ignore */ }
        }
      })
    }
  } catch { /* themes dir may not exist yet */ }

  const preferredCheatsheetLanguage = getPreferredCheatsheetLanguage()
  const labels = preferredCheatsheetLanguage === 'zh'
    ? {
        file: '文件', edit: '编辑', view: '视图', theme: '主题', window: '窗口', help: '帮助',
        newFile: '新建', open: '打开...', save: '保存', saveAs: '另存为...',
        newTab: '新建标签页', closeTab: '关闭标签页',
        recentOpen: '最近打开', clearRecent: '清除最近记录', noRecent: '没有最近打开的文件',
        startup: '启动时', startupBlank: '新建文件', startupRestore: '打开上次会话的所有文件', startupWelcome: '显示欢迎界面',
        exportPDF: '导出 PDF...', exportSlidesPDF: '导出幻灯片 PDF...', exportHTML: '导出 HTML...', exportWord: '导出 Word...', exportImageDesktop: '导出图片（电脑阅读）...', exportImageMobile: '导出图片（手机阅读）...', find: '查找', findNext: '查找下一个', findPrev: '查找上一个', replace: '替换',
        setDefault: '设置为默认应用...',
        filePanel: '显示 / 隐藏文件列表', sourceMode: '切换 Markdown 源码',
        panelSide: '文件列表位置', panelSideLeft: '在左侧', panelSideRight: '在右侧',
        pageWidth: '正文宽度', pageWidthNarrow: '窄', pageWidthStandard: '标准', pageWidthWide: '宽',
        light: '浅色', dark: '深色', elegant: '雅致',
        sepia: '羊皮纸', notion: '简白', bear: '熊红', writer: '作家',
        google: 'Google', anthropic: 'Anthropic', latexWenkai: 'LaTeX 文楷', latexJournal: 'LaTeX 中文期刊',
        solarizedDark: '夜航', nord: '极地', gruvbox: '暖木', dracula: '德古拉', midnight: '午夜',
        importTheme: '导入主题...', whatsNew: '新功能演示',
        cheatsheet: 'Markdown 语法', about: '关于 ColaMD CT', checkForUpdates: '检查更新...', updateAvailable: '发现新版本', close: '关闭窗口',
        undo: '撤销', redo: '重做', cut: '剪切', copy: '复制', paste: '粘贴', selectAll: '全选',
        actualSize: '恢复默认字号', zoomIn: '放大字号', zoomOut: '缩小字号', fullscreen: '切换全屏', playSlideshow: '放映幻灯片',
        fontSettings: '编辑器字体…', preferences: '偏好设置…',
        language: '界面语言', chinese: '中文', english: 'English',
        hide: '隐藏 ColaMD CT', hideOthers: '隐藏其他应用', showAll: '显示全部', quit: '退出 ColaMD CT',
        minimize: '最小化', zoom: '缩放', front: '前置全部窗口',
      }
    : {
        file: 'File', edit: 'Edit', view: 'View', theme: 'Theme', window: 'Window', help: 'Help',
        newFile: 'New', open: 'Open...', save: 'Save', saveAs: 'Save As...',
        newTab: 'New Tab', closeTab: 'Close Tab',
        recentOpen: 'Open Recent', clearRecent: 'Clear Recent', noRecent: 'No recent files',
        startup: 'On Launch', startupBlank: 'New Blank File', startupRestore: 'Reopen Tabs from Last Session', startupWelcome: 'Show Welcome Screen',
        exportPDF: 'Export PDF...', exportSlidesPDF: 'Export Slides PDF...', exportHTML: 'Export HTML...', exportWord: 'Export Word...', exportImageDesktop: 'Export Image (Desktop)...', exportImageMobile: 'Export Image (Mobile)...', find: 'Find', findNext: 'Find Next', findPrev: 'Find Previous', replace: 'Replace',
        setDefault: 'Set as Default...',
        filePanel: 'Show / Hide File List', sourceMode: 'Toggle Markdown Source',
        panelSide: 'File List Position', panelSideLeft: 'On the Left', panelSideRight: 'On the Right',
        pageWidth: 'Text Width', pageWidthNarrow: 'Narrow', pageWidthStandard: 'Standard', pageWidthWide: 'Wide',
        light: 'Light', dark: 'Dark', elegant: 'Elegant',
        sepia: 'Sepia', notion: 'Notion', bear: 'Bear', writer: 'Writer',
        google: 'Google', anthropic: 'Anthropic', latexWenkai: 'LaTeX (WenKai)', latexJournal: 'LaTeX (CJK Journal)',
        solarizedDark: 'Solarized Dark', nord: 'Nord', gruvbox: 'Gruvbox', dracula: 'Dracula', midnight: 'Midnight',
        importTheme: 'Import Theme...', whatsNew: "What's New",
        cheatsheet: 'Markdown Syntax', about: 'About ColaMD CT', checkForUpdates: 'Check for Updates...', updateAvailable: 'Update Available', close: 'Close Window',
        undo: 'Undo', redo: 'Redo', cut: 'Cut', copy: 'Copy', paste: 'Paste', selectAll: 'Select All',
        actualSize: 'Reset Font Size', zoomIn: 'Larger Text', zoomOut: 'Smaller Text', fullscreen: 'Toggle Full Screen', playSlideshow: 'Play Slideshow',
        fontSettings: 'Editor Font…', preferences: 'Preferences…',
        language: 'Language', chinese: '中文', english: 'English',
        hide: 'Hide ColaMD CT', hideOthers: 'Hide Others', showAll: 'Show All', quit: 'Quit ColaMD CT',
        minimize: 'Minimize', zoom: 'Zoom', front: 'Bring All to Front',
      }

  const themeIdByLabel = new Map<string, string>([
    [labels.light, 'light'],
    [labels.elegant, 'elegant'],
    [labels.notion, 'notion'],
    [labels.writer, 'writer'],
    [labels.bear, 'bear'],
    [labels.sepia, 'sepia'],
    [labels.google, 'google'],
    [labels.anthropic, 'anthropic'],
    [labels.latexWenkai, 'latex-wenkai'],
    [labels.latexJournal, 'latex-journal'],
    [labels.dark, 'dark'],
    [labels.gruvbox, 'gruvbox'],
    [labels.midnight, 'midnight'],
    [labels.solarizedDark, 'solarized-dark'],
    [labels.nord, 'nord'],
    [labels.dracula, 'dracula'],
  ])
  const themeSubmenu: Electron.MenuItemConstructorOptions[] = [
    { label: labels.light, id: 'theme-light', type: 'checkbox' as const, checked: currentTheme === 'light', click: () => sendToFocused('set-theme', 'light') },
    { label: labels.elegant, id: 'theme-elegant', type: 'checkbox' as const, checked: currentTheme === 'elegant', click: () => sendToFocused('set-theme', 'elegant') },
    { label: labels.notion, id: 'theme-notion', type: 'checkbox' as const, checked: currentTheme === 'notion', click: () => sendToFocused('set-theme', 'notion') },
    { label: labels.writer, id: 'theme-writer', type: 'checkbox' as const, checked: currentTheme === 'writer', click: () => sendToFocused('set-theme', 'writer') },
    { label: labels.bear, id: 'theme-bear', type: 'checkbox' as const, checked: currentTheme === 'bear', click: () => sendToFocused('set-theme', 'bear') },
    { label: labels.sepia, id: 'theme-sepia', type: 'checkbox' as const, checked: currentTheme === 'sepia', click: () => sendToFocused('set-theme', 'sepia') },
    { label: labels.google, id: 'theme-google', type: 'checkbox' as const, checked: currentTheme === 'google', click: () => sendToFocused('set-theme', 'google') },
    { label: labels.anthropic, id: 'theme-anthropic', type: 'checkbox' as const, checked: currentTheme === 'anthropic', click: () => sendToFocused('set-theme', 'anthropic') },
    { label: labels.latexWenkai, id: 'theme-latex-wenkai', type: 'checkbox' as const, checked: currentTheme === 'latex-wenkai', click: () => sendToFocused('set-theme', 'latex-wenkai') },
    { label: labels.latexJournal, id: 'theme-latex-journal', type: 'checkbox' as const, checked: currentTheme === 'latex-journal', click: () => sendToFocused('set-theme', 'latex-journal') },
    { type: 'separator' },
    { label: labels.dark, id: 'theme-dark', type: 'checkbox' as const, checked: currentTheme === 'dark', click: () => sendToFocused('set-theme', 'dark') },
    { label: labels.gruvbox, id: 'theme-gruvbox', type: 'checkbox' as const, checked: currentTheme === 'gruvbox', click: () => sendToFocused('set-theme', 'gruvbox') },
    { label: labels.midnight, id: 'theme-midnight', type: 'checkbox' as const, checked: currentTheme === 'midnight', click: () => sendToFocused('set-theme', 'midnight') },
    { label: labels.solarizedDark, id: 'theme-solarized-dark', type: 'checkbox' as const, checked: currentTheme === 'solarized-dark', click: () => sendToFocused('set-theme', 'solarized-dark') },
    { label: labels.nord, id: 'theme-nord', type: 'checkbox' as const, checked: currentTheme === 'nord', click: () => sendToFocused('set-theme', 'nord') },
    { label: labels.dracula, id: 'theme-dracula', type: 'checkbox' as const, checked: currentTheme === 'dracula', click: () => sendToFocused('set-theme', 'dracula') },
  ]
  if (customThemeItems.length > 0) {
    themeSubmenu.push({ type: 'separator' }, ...customThemeItems)
  }
  themeSubmenu.push({ type: 'separator' }, {
    label: labels.importTheme,
    click: () => sendToFocused('menu-import-theme')
  })

  const template: Electron.MenuItemConstructorOptions[] = [
    ...(isMac ? [{
      label: 'ColaMD CT',
      submenu: [
        { label: labels.about, role: 'about' as const },
        { type: 'separator' as const },
        { label: labels.hide, role: 'hide' as const },
        { label: labels.hideOthers, role: 'hideOthers' as const },
        { label: labels.showAll, role: 'unhide' as const },
        { type: 'separator' as const },
        { label: labels.quit, role: 'quit' as const }
      ]
    }] : []),
    {
      label: labels.file,
      submenu: [
        {
          label: labels.newFile,
          accelerator: 'CmdOrCtrl+N',
          click: () => createWindow()
        },
        {
          label: labels.open,
          accelerator: 'CmdOrCtrl+O',
          click: () => sendToFocused('menu-open')
        },
        {
          label: labels.recentOpen,
          // Our own label and submenu on every platform: the recentDocuments role
          // draws a clock icon and an English label, which no other menu item has.
          submenu: recentFiles().length
            ? recentFiles().map((p, index) => ({
                label: `${index + 1}. ${basename(p)}`,
                click: () => openFile(p)
              }))
            : [{ label: labels.noRecent, enabled: false }]
        },
        {
          // v2.7.25 三选项：替换原来的布尔勾选（老配置载入时已迁移进 startup）
          label: labels.startup,
          submenu: (['blank', 'restore', 'welcome'] as const).map((mode) => ({
            label: mode === 'blank' ? labels.startupBlank : mode === 'restore' ? labels.startupRestore : labels.startupWelcome,
            type: 'checkbox' as const,
            checked: (recentStore.startup ?? 'blank') === mode,
            click: () => setStartupMode(mode),
          })),
        },
        {
          label: labels.clearRecent,
          click: () => clearRecentFiles()
        },
        { type: 'separator' },
        {
          label: labels.newTab,
          accelerator: 'CmdOrCtrl+T',
          click: () => sendToFocused('menu-new-tab')
        },
        {
          label: labels.closeTab,
          accelerator: 'CmdOrCtrl+W',
          click: () => sendToFocused('menu-close-tab')
        },
        { type: 'separator' },
        {
          label: labels.save,
          accelerator: 'CmdOrCtrl+S',
          click: () => sendToFocused('menu-save')
        },
        {
          label: labels.saveAs,
          accelerator: 'CmdOrCtrl+Shift+S',
          click: () => sendToFocused('menu-save-as')
        },
        { type: 'separator' },
        {
          label: labels.exportPDF,
          click: () => sendToFocused('menu-export-pdf')
        },
        {
          // The same pages the deck shows, one per sheet: a deck that leaves the
          // app with you.
          label: labels.exportSlidesPDF,
          click: () => {
            void exportSlidesPDF(getFocusedWindow() ?? BrowserWindow.getAllWindows().find((candidate) => !candidate.isDestroyed()) ?? null)
          }
        },
        {
          label: labels.exportHTML,
          click: () => sendToFocused('menu-export-html')
        },
        {
          label: labels.exportWord,
          click: () => sendToFocused('menu-export-docx')
        },
        {
          label: labels.exportImageDesktop,
          click: () => sendToFocused('menu-export-image', 'desktop')
        },
        {
          label: labels.exportImageMobile,
          click: () => sendToFocused('menu-export-image', 'mobile')
        },
        { type: 'separator' },
        {
          label: labels.setDefault,
          click: () => setAsDefaultApp()
        },
        { type: 'separator' },
        {
          // ColaMD CT：图片（图床）与快捷键改绑都住在这里。
          label: labels.preferences,
          accelerator: 'CmdOrCtrl+,',
          click: () => sendToFocused('open-preferences')
        },
        { type: 'separator' },
        isMac ? { label: labels.close, accelerator: 'CmdOrCtrl+Shift+W', role: 'close' } : { label: labels.quit, role: 'quit' }
      ]
    },
    {
      label: labels.edit,
      submenu: [
        { label: labels.undo, role: 'undo' },
        { label: labels.redo, role: 'redo' },
        { type: 'separator' },
        { label: labels.cut, role: 'cut' },
        { label: labels.copy, role: 'copy' },
        { label: labels.paste, role: 'paste' },
        { label: labels.selectAll, role: 'selectAll' },
        { type: 'separator' },
        {
          label: labels.find,
          accelerator: 'CmdOrCtrl+F',
          click: () => sendToFocused('editor:search')
        },
        // ColaMD CT：查找家族补全（Typora 同款）。macOS 用系统惯例（⌘G / ⇧⌘G / ⇧⌘F——
        // ⌥⌘F 被「脚注」占着，⌘H 撞「隐藏窗口」）；Windows/Linux 用 F3 与 Ctrl+H。
        // 渲染端 DOM 层有同键兜底并 preventDefault，菜单 accelerator 不双发。
        {
          label: labels.findNext,
          accelerator: isMac ? 'Cmd+G' : 'F3',
          click: () => sendToFocused('editor:search-next')
        },
        {
          label: labels.findPrev,
          accelerator: isMac ? 'Cmd+Shift+G' : 'Shift+F3',
          click: () => sendToFocused('editor:search-prev')
        },
        {
          label: labels.replace,
          accelerator: isMac ? 'Cmd+Shift+F' : 'Ctrl+H',
          click: () => sendToFocused('editor:search-replace')
        },
        {
          // #58: discoverable format shortcuts; the menu is the documentation.
          // ColaMD CT：条目与快捷键都来自 src/shared/commands.ts + settings 的
          // 改绑表——菜单、键盘、偏好设置三处永远是同一份真相。
          label: preferredCheatsheetLanguage === 'zh' ? '格式' : 'Format',
          submenu: formatSubmenu(preferredCheatsheetLanguage === 'zh'),
        }
      ]
    },
    {
      label: labels.view,
      submenu: [
        // 整页缩放会把顶栏连同 macOS 的红绿灯一起弄歪（红绿灯是系统画的，尺寸不跟）。
        // 所以这三项调的是正文字号，界面尺寸不动（2026-10-06）。
        { label: labels.actualSize, accelerator: 'CmdOrCtrl+0', click: () => sendToFocused('step-font', 0) },
        { label: labels.zoomIn, accelerator: 'CmdOrCtrl+Plus', click: () => sendToFocused('step-font', 1) },
        { label: labels.zoomOut, accelerator: 'CmdOrCtrl+-', click: () => sendToFocused('step-font', -1) },
        { type: 'separator' },
        {
          label: labels.filePanel,
          accelerator: 'CmdOrCtrl+\\',
          click: () => sendToFocused('toggle-file-panel')
        },
        {
          // Which side the panel sits on is the renderer's preference, next to
          // the panel's own width; this menu only asks for the change and shows
          // the answer (the renderer reports back, like the theme does).
          label: labels.panelSide,
          submenu: [
            { id: 'panel-side-right', label: labels.panelSideRight, type: 'checkbox' as const, checked: currentPanelSide === 'right', click: () => sendToFocused('set-panel-side', 'right') },
            { id: 'panel-side-left', label: labels.panelSideLeft, type: 'checkbox' as const, checked: currentPanelSide === 'left', click: () => sendToFocused('set-panel-side', 'left') }
          ]
        },
        {
          label: labels.sourceMode,
          accelerator: 'CmdOrCtrl+/',
          click: () => sendToFocused('toggle-source-mode')
        },
        { type: 'separator' },
        { label: labels.fontSettings, click: () => sendToFocused('open-font-settings') },
        {
          // The column's width is the renderer's preference, next to the panel's
          // side and its width; this menu only asks for the change and then shows
          // the answer (the renderer reports back, like the theme does).
          label: labels.pageWidth,
          submenu: [
            { id: 'page-width-narrow', label: labels.pageWidthNarrow, type: 'checkbox' as const, checked: currentPageWidth === 'narrow', click: () => sendToFocused('set-page-width', 'narrow') },
            { id: 'page-width-standard', label: labels.pageWidthStandard, type: 'checkbox' as const, checked: currentPageWidth === 'standard', click: () => sendToFocused('set-page-width', 'standard') },
            { id: 'page-width-wide', label: labels.pageWidthWide, type: 'checkbox' as const, checked: currentPageWidth === 'wide', click: () => sendToFocused('set-page-width', 'wide') }
          ]
        },
        {
          label: labels.language,
          submenu: [
            { label: labels.chinese, type: 'checkbox' as const, checked: getPreferredLanguage() === 'zh', click: () => setPreferredLanguage('zh') },
            { label: labels.english, type: 'checkbox' as const, checked: getPreferredLanguage() === 'en', click: () => setPreferredLanguage('en') }
          ]
        },
        { type: 'separator' },
        // A deck is the document itself cut at its `---`, so this belongs with the
        // ways of looking at the document, beside full screen.
        {
          label: labels.playSlideshow,
          accelerator: 'CmdOrCtrl+Shift+P',
          click: () => sendToFocused('menu-play-slideshow')
        },
        { label: labels.fullscreen, role: 'togglefullscreen' }
      ]
    },
    {
      label: labels.theme,
      submenu: themeSubmenu
    },
    // The Window menu is not cosmetic: macOS injects the system window-tiling
    // commands (System Settings → Keyboard → Keyboard Shortcuts → Windows, e.g.
    // ⌃⌥⌘←) into whichever menu is registered via setWindowsMenu. Electron does
    // that only for role 'windowMenu' — without it every tiling shortcut is
    // dead in the app (#97). The role supplies the items; the label is ours, so
    // the menu speaks the interface language like every other one (an English
    // "Window" sat between 主题 and 帮助 until 2026-09-15).
    ...(isMac ? [{ role: 'windowMenu' as const, label: labels.window }] : []),
    {
      label: labels.help,
      submenu: [
        {
          label: labels.whatsNew,
          accelerator: 'CmdOrCtrl+Shift+D',
          click: () => { void openBundledDocument('changelog.md') }
        },
        {
          label: labels.cheatsheet,
          accelerator: 'CmdOrCtrl+Shift+/',
          click: () => { void openCheatsheet(preferredCheatsheetLanguage) }
        },
        // ColaMD CT：v2.7.25 起恢复检查更新（feed 指向本仓库自己的 Releases）。
        // 手动检查立即出结果；后台另有每日一次的自动检查（update-check.json 节流）。
        {
          label: labels.checkForUpdates,
          click: () => void checkForUpdates(true)
        },
        { type: 'separator' },
        // role:'about' 在非 macOS 是哑的；那里换成自己的弹窗（showAboutDialog）
        isMac ? { label: labels.about, role: 'about' } : { label: labels.about, click: () => void showAboutDialog() }
      ]
    }
  ]

  const menu = Menu.buildFromTemplate(template)
  Menu.setApplicationMenu(menu)
  currentMenuSpec = template.map((top) => ({
    label: top.label ?? '',
    items: (Array.isArray((top as { submenu?: Electron.MenuItemConstructorOptions[] }).submenu)
      ? (top as { submenu: Electron.MenuItemConstructorOptions[] }).submenu
      : []
    ).map((item) => ({
      label: item.label ?? '',
      accelerator: item.accelerator ?? null,
      role: (item as { role?: Electron.MenuItemConstructorOptions['role'] }).role ?? null,
      hasClick: typeof (item as { click?: unknown }).click === 'function',
      hasSubmenu: Array.isArray((item as { submenu?: unknown }).submenu),
    })),
  }))
  localizeWindowMenu(menu, labels)
  themeMenuItems = [
    ...themeSubmenu.filter((item): item is Electron.MenuItemConstructorOptions & { id: string } => typeof item.id === 'string')
      .map((item) => ({ id: item.id, theme: themeIdByLabel.get(item.label ?? '') ?? (item.id.startsWith('theme-custom-') ? `custom:${String(item.label)}.css` : '') })),
  ]
}

// The Window menu's three standard items come from the 'windowMenu' role, and
// Electron leaves their labels to the system language. In an app whose interface
// is Chinese on an English system that left "Minimize / Zoom / Bring All to
// Front" sitting in an otherwise Chinese menu (2026-09-15), so the labels are
// rewritten to the interface language. The role stays: it is what registers the
// menu with macOS and keeps the system window-tiling shortcuts alive (#97).
function localizeWindowMenu(menu: Menu, labels: { minimize: string; zoom: string; front: string }): void {
  // Compared lowercased because Electron reports the role as 'windowmenu' while
  // its own types spell the constructor option 'windowMenu'.
  const windowMenu = menu.items.find((item) => String(item.role).toLowerCase() === 'windowmenu')
  if (!windowMenu?.submenu) return
  const byRole: Record<string, string> = {
    minimize: labels.minimize,
    zoom: labels.zoom,
    front: labels.front
  }
  for (const item of windowMenu.submenu.items) {
    const label = item.role ? byRole[item.role] : undefined
    if (label) item.label = label
  }
}

function updateThemeMenuChecks(): void {
  const menu = Menu.getApplicationMenu()
  if (!menu) return
  for (const entry of themeMenuItems) {
    const item = menu.getMenuItemById(entry.id)
    if (item) item.checked = entry.theme === currentTheme
  }
}

function updatePanelSideMenuChecks(): void {
  const menu = Menu.getApplicationMenu()
  if (!menu) return
  for (const side of ['left', 'right'] as const) {
    const item = menu.getMenuItemById(`panel-side-${side}`)
    if (item) item.checked = side === currentPanelSide
  }
}

function updatePageWidthMenuChecks(): void {
  const menu = Menu.getApplicationMenu()
  if (!menu) return
  for (const width of ['narrow', 'standard', 'wide'] as const) {
    const item = menu.getMenuItemById(`page-width-${width}`)
    if (item) item.checked = width === currentPageWidth
  }
}

// --- Auto update (weak, non-blocking) ---

// ColaMD CT：v2.7.25 起更新器指向**本仓库**的 GitHub Releases（electron-builder.yml
// 的 publish 块生成 app-update.yml，仓库是 PUBLIC 的，release workflow 一直在发
// latest.yml / blockmap）。早先禁用它是因为上游的 feed 指向官方仓库、会拿官方
// 版本盖掉 CT——现在源是自己的，放心开。行为：发现新版本即后台自动下载
// （autoDownload），下载进度打到窗口横幅；下完一键「重启安装」走 NSIS 静默装
// （quitAndInstall(true, true)）；平时退出时 autoInstallOnAppQuit 也会把已下载的
// 更新装上。更新检查每天一次（手动检查不受限），外加 30 分钟的常开窗口轮询。

let manualUpdateCheck = false
let updateDownloadRequested = false
let downloadedUpdateFile: string | null = null
let macSquirrelReady = false
let macUseNativeZipUpdater = false
let macSignatureCheck: Promise<void> | null = null

// Update checks run once a day. The stamp lives beside the other preferences so
// a restart does not buy a second check, and a window left open gets its check
// from the timer in setupAutoUpdater.
const updateCheckStampPath = join(app.getPath('userData'), 'update-check.json')
const UPDATE_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000
const UPDATE_CHECK_TICK_MS = 30 * 60 * 1000

function lastUpdateCheckAt(): number {
  try {
    const parsed = JSON.parse(readFileSync(updateCheckStampPath, 'utf-8')) as { at?: unknown }
    return typeof parsed.at === 'number' && Number.isFinite(parsed.at) ? parsed.at : 0
  } catch {
    return 0
  }
}

function markUpdateChecked(): void {
  const at = Date.now()
  void mkdir(dirname(updateCheckStampPath), { recursive: true })
    .then(() => writeFile(updateCheckStampPath, JSON.stringify({ at }), 'utf-8'))
    .catch(() => { /* a stamp that cannot be written costs one extra check */ })
}

function showUpdateMessage(options: Electron.MessageBoxOptions): Promise<Electron.MessageBoxReturnValue> {
  const win = getFocusedWindow()
  return win ? dialog.showMessageBox(win, options) : dialog.showMessageBox(options)
}

let cachedAutoUpdater: AppUpdater | null = null
async function getAutoUpdater(): Promise<AppUpdater> {
  if (cachedAutoUpdater) return cachedAutoUpdater
  const mod = await import('electron-updater')
  cachedAutoUpdater = mod.autoUpdater
  return cachedAutoUpdater
}

async function checkForUpdates(manual = false): Promise<void> {
  if (!app.isPackaged) return
  if (macSignatureCheck) await macSignatureCheck
  // Once a day, not once a launch: the check is a request for a small manifest,
  // and five launches in a day meant five identical requests for the same answer
  // (2026-09-21). A manual check is the user asking now, and it restarts the day.
  if (!manual && Date.now() - lastUpdateCheckAt() < UPDATE_CHECK_INTERVAL_MS) return
  manualUpdateCheck = manual
  try {
    await (await getAutoUpdater()).checkForUpdates()
    markUpdateChecked()
  } catch (error) {
    // The day is not spent when the check could not happen at all: a launch
    // without a network should not cost the next one its chance to see a
    // release. Nothing is shown for a background check.
    if (!manualUpdateCheck) return
    manualUpdateCheck = false
    const chinese = getPreferredCheatsheetLanguage() === 'zh'
    await showUpdateMessage({
      type: 'error',
      buttons: [chinese ? '好' : 'OK'],
      message: chinese ? '无法检查更新' : 'Unable to check for updates',
      detail: error instanceof Error ? error.message : String(error)
    })
  }
}

async function setupAutoUpdater(): Promise<void> {
  if (!app.isPackaged) return
  const autoUpdater = await getAutoUpdater()

  // 发现新版本就开始下（傻瓜式：不用等用户再点一次「更新」）；平时退出时若已
  // 下完则顺手装上。手动横幅上的「重试」按钮仍走 download-update。
  autoUpdater.autoDownload = true
  if (process.platform === 'darwin') {
    // macOS 无正式 Developer ID 签名时，Squirrel.Mac 会在验签环节静默失败；
    // 先设为 false，确认有 Developer ID 签名再交给 Squirrel，否则走原生 zip 替换重启。
    autoUpdater.autoInstallOnAppQuit = false
    const appPath = resolveMacAppBundlePath(process.execPath)
    macSignatureCheck = hasMacDeveloperIdSignature(appPath)
      .then((signed) => {
        if (signed) {
          autoUpdater.autoInstallOnAppQuit = true
          electronAutoUpdater.on('update-downloaded', () => {
            macSquirrelReady = true
          })
        } else {
          macUseNativeZipUpdater = true
        }
      })
      .catch(() => {
        macUseNativeZipUpdater = true
      })
  } else {
    autoUpdater.autoInstallOnAppQuit = true
  }

  const broadcast = broadcastToWindows

  autoUpdater.on('update-available', (info) => {
    manualUpdateCheck = false
    latestVersion = info.version
    // 自动下载随即开始：把「有下载在途」立起来，进度与失败才会广播到横幅
    // （这两个事件只认这个标志，原本只覆盖手动下载）。
    updateDownloadRequested = true
    buildMenu()
    broadcast('update-available', info.version)
  })
  autoUpdater.on('update-not-available', () => {
    if (!manualUpdateCheck) return
    manualUpdateCheck = false
    const chinese = getPreferredCheatsheetLanguage() === 'zh'
    void showUpdateMessage({
      type: 'info',
      buttons: [chinese ? '好' : 'OK'],
      message: chinese ? 'ColaMD CT 已是最新版本' : 'ColaMD CT is up to date',
      detail: chinese ? `当前版本：v${app.getVersion()}` : `Current version: v${app.getVersion()}`
    })
  })
  autoUpdater.on('update-downloaded', (info) => {
    updateDownloadRequested = false
    const file = (info as { downloadedFile?: unknown }).downloadedFile
    downloadedUpdateFile = typeof file === 'string' && file.length > 0 ? file : null
    broadcast('update-downloaded', info.version)
  })
  autoUpdater.on('download-progress', (progress) => {
    if (!updateDownloadRequested) return
    broadcast('update-progress', String(Math.min(100, Math.round(progress.percent))))
  })
  autoUpdater.on('error', (err) => {
    console.error('autoUpdater:', err.message)
    // Only surface failures for a user-initiated download; background
    // update checks fail silently (weak, non-blocking philosophy).
    if (!updateDownloadRequested) return
    updateDownloadRequested = false
    broadcast('update-error', '')
  })

  // Defer the first check so it never delays startup.
  setTimeout(() => {
    void checkForUpdates()
  }, 8000)

  // A window that stays open for days still hears about the next release the day
  // it lands; the gate inside checkForUpdates keeps these ticks from turning into
  // requests of their own.
  const dailyTick = setInterval(() => {
    void checkForUpdates()
  }, UPDATE_CHECK_TICK_MS)
  dailyTick.unref()
}

// 手动「检查更新…」（帮助菜单 / Windows 模块菜单）。未打包的开发环境里直接
// 静默返回——本地没有 app-update.yml，检查只会报错。
ipcMain.handle('update-check', () => {
  void checkForUpdates(true)
})

/** 把更新事件发给每个活着的窗口（setupAutoUpdater 的事件与验收调试钩子共用）。 */
function broadcastToWindows(channel: string, value: string): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send(channel, value)
  }
}

ipcMain.handle('download-update', async () => {
  if (!app.isPackaged) return
  if (macSignatureCheck) await macSignatureCheck
  updateDownloadRequested = true
  await (await getAutoUpdater()).downloadUpdate()
})

ipcMain.handle('install-update', async () => {
  if (!app.isPackaged) return { ok: false, error: 'Not packaged' }
  if (macSignatureCheck) await macSignatureCheck

  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue
    const ok = await confirmWindowClose(win, getState(win))
    if (!ok) return { ok: false, canceled: true }
  }
  const focused = getFocusedWindow() ?? BrowserWindow.getAllWindows().find((w) => !w.isDestroyed())
  if (focused) persistLastSession(getState(focused).tabFiles)

  if (process.platform === 'darwin' && (!macSquirrelReady || macUseNativeZipUpdater)) {
    const chinese = getPreferredCheatsheetLanguage() === 'zh'
    if (!downloadedUpdateFile || !existsSync(downloadedUpdateFile)) {
      const msg = chinese
        ? '未找到已下载的更新安装包，请重新检查更新。'
        : 'Downloaded update package was not found. Please check for updates again.'
      await showUpdateMessage({
        type: 'error',
        buttons: [chinese ? '好' : 'OK'],
        message: chinese ? '无法重启安装' : 'Cannot Install Update',
        detail: msg,
      })
      return { ok: false, error: msg }
    }
    const appPath = resolveMacAppBundlePath(process.execPath)
    const check = checkMacAppInstallability(appPath)
    if (!check.ok || !appPath) {
      const reason = !check.ok ? check.reason : 'invalid'
      const detail = reason === 'translocated'
        ? (chinese
            ? '当前应用正运行在 macOS 安全隔离路径（App Translocation）下，无法直接原地更新。请先将「ColaMD CT.app」拖入「应用程序」文件夹后再运行，或点击下方按钮在访达中查看已下载的更新包。'
            : 'ColaMD CT is running under macOS App Translocation and cannot update in place. Move ColaMD CT.app to Applications first, or reveal the downloaded update package in Finder.')
        : (chinese
            ? '当前应用位于只读磁盘映像或不可写位置，无法原地替换更新。请先将「ColaMD CT.app」拖入「应用程序」文件夹，或在访达中手动打开已下载的更新包。'
            : 'ColaMD CT is running from a read-only volume and cannot be replaced in place. Move ColaMD CT.app to Applications, or open the downloaded update package in Finder.')
      const { response } = await showUpdateMessage({
        type: 'warning',
        buttons: [chinese ? '在访达中显示安装包' : 'Reveal Update in Finder', chinese ? '取消' : 'Cancel'],
        defaultId: 0,
        cancelId: 1,
        message: chinese ? '无法自动替换当前应用' : 'Cannot Replace App Automatically',
        detail,
      })
      if (response === 0) shell.showItemInFolder(downloadedUpdateFile)
      return { ok: false, canceled: true }
    }
    try {
      const prepared = await prepareMacZipUpdate(downloadedUpdateFile, appPath)
      await launchMacReplaceHelper({
        pid: process.pid,
        appPath,
        newAppPath: prepared.newAppPath,
        stagingDir: prepared.stagingDir,
        needsAdmin: check.needsAdmin,
      })
      ;((await getAutoUpdater()) as unknown as { closeServerIfExists?: () => void }).closeServerIfExists?.()
      isQuitting = true
      app.quit()
      return { ok: true }
    } catch (err) {
      if (err instanceof MacUpdateCanceledError) {
        return { ok: false, canceled: true }
      }
      const detail = err instanceof Error ? err.message : String(err)
      await showUpdateMessage({
        type: 'error',
        buttons: [chinese ? '好' : 'OK'],
        message: chinese ? '安装更新失败' : 'Failed to Install Update',
        detail,
      })
      return { ok: false, error: detail }
    }
  }

  // Windows / Linux / 已正式签名的 macOS：先放行退出守卫，再交给 electron-updater 重启安装
  isQuitting = true
  ;(await getAutoUpdater()).quitAndInstall(true, true)
  return { ok: true }
})

// 验收专用：把 autoUpdater 的事件用同样的 channel 广播出去（无头环境没有真
// feed，横幅 UI 的状态机靠这个驱动）。只发事件，不碰更新器本体。
ipcMain.handle('ct-debug:update-event', (_event, kind: unknown, value: unknown) => {
  const version = typeof value === 'string' ? value : ''
  if (kind === 'available') broadcastToWindows('update-available', version || '9.9.9')
  else if (kind === 'progress') broadcastToWindows('update-progress', String(Math.min(100, Math.max(0, Number(value) || 0))))
  else if (kind === 'downloaded') broadcastToWindows('update-downloaded', version || '9.9.9')
  else if (kind === 'error') broadcastToWindows('update-error', '')
})

// App lifecycle

// --- Single instance (#99, #100) ---
// A second launch while ColaMD runs must not become a second process: it
// doubles memory, shows two menu bars, and its renderer stalls ~4 seconds on
// the first instance's LevelDB lock for Local Storage before giving up on
// writing theme/state preferences. The second launch's files arrive in
// 'second-instance' and open as tabs of the existing window instead.
const hasSingleInstanceLock = app.requestSingleInstanceLock()
if (!hasSingleInstanceLock) {
  app.quit()
} else {
  app.on('second-instance', (_event, argv) => {
    // Keep files only: the app-path argument (".") and stray directories are
    // not documents.
    const fileArgs = argv.slice(app.isPackaged ? 1 : 2)
      .filter((arg) => !arg.startsWith('-'))
      .filter((arg) => {
        try { return !statSync(arg).isDirectory() } catch { return true }
      })
    if (fileArgs.length === 0) {
      // Plain re-launch: bring the app the user already has back to front.
      const target = focusedOrLastWindow()
      if (target) {
        if (target.isMinimized()) target.restore()
        target.show()
        target.focus()
      } else {
        createWindow()
      }
      return
    }
    for (const fp of fileArgs) openFile(fp)
  })
}

app.whenReady().then(() => {
  if (!hasSingleInstanceLock) return
  markStartup('app-ready')

  // Check command line args for file paths
  const args = process.argv.slice(app.isPackaged ? 1 : 2)
  const fileArgs = args.filter((arg) => !arg.startsWith('-'))
  if (fileArgs.length > 0) {
    pendingFilePaths = fileArgs
  }

  if (pendingFilePaths.length > 0) {
    // The first argument becomes the window; the rest open as its tabs (#99)
    // instead of one window per file.
    const [first, ...rest] = pendingFilePaths
    const firstWindow = createWindow(first)
    for (const fp of rest) openFileAsTab(firstWindow, fp)
    pendingFilePaths = []
  } else if (recentStore.startup === 'restore' && (recentStore.lastSessionTabs ?? []).some((p) => existsSync(p))) {
    // v2.7.25 会话恢复：上次关闭的那个窗口开着哪些文件，这次全开回来——形状与
    // 多文件命令行启动相同（首个文件建窗，其余排成它的标签页）。
    const files = (recentStore.lastSessionTabs ?? []).filter((p) => existsSync(p))
    const [first, ...rest] = files
    const sessionWindow = createWindow(first)
    for (const fp of rest) openFileAsTab(sessionWindow, fp)
  } else if (recentStore.startup === 'welcome') {
    // 欢迎界面：先建空白窗，等渲染端就绪再让它弹欢迎层（只有启动窗口弹；
    // activate / second-instance 建的新窗不弹）。
    pendingWelcomeWindow = createWindow()
  } else {
    // Start with an empty editor and no directory scan. Bundled examples stay
    // available from Help and are loaded only when explicitly requested.
    createWindow()
  }

  ensureThemesDir()
  buildMenu()
  const updaterTimer = setTimeout(() => { void setupAutoUpdater() }, 1500)
  updaterTimer.unref()
  void openChangelogOnceForVersion()

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

// --- Unsaved-changes guard (auto-save is the primary defense; this is the backstop) ---

// Ask one specific renderer for an atomic dirty/content snapshot. A timeout is
// a failed request, never a signal that the document is clean.
function requestDocumentState(win: BrowserWindow): Promise<DocumentSnapshot | null> {
  const requestId = `${win.webContents.id}:${++nextDocumentStateRequestId}`
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      const pending = pendingDocumentStateRequests.get(requestId)
      if (!pending) return
      pendingDocumentStateRequests.delete(requestId)
      pending.resolve(null)
    }, 3000)
    pendingDocumentStateRequests.set(requestId, { webContentsId: win.webContents.id, resolve, timer })
    win.webContents.send('request-document-state', requestId)
  })
}

ipcMain.on('document-state-response', (event, requestId: unknown, snapshot: unknown) => {
  if (typeof requestId !== 'string' || !snapshot || typeof snapshot !== 'object') return
  const { dirty, content, tabs } = snapshot as DocumentSnapshot
  if (typeof dirty !== 'boolean' || typeof content !== 'string') return
  const pending = pendingDocumentStateRequests.get(requestId)
  if (!pending || pending.webContentsId !== event.sender.id) return
  pendingDocumentStateRequests.delete(requestId)
  clearTimeout(pending.timer)
  pending.resolve({
    dirty,
    content,
    tabs: Array.isArray(tabs)
      ? tabs.filter((tab) => tab && typeof tab.content === 'string' && (tab.path === null || typeof tab.path === 'string'))
      : undefined
  })
})

ipcMain.on('renderer-ready', (event) => {
  const win = BrowserWindow.fromWebContents(event.sender)
  if (win) {
    const st = getState(win)
    st.rendererReady = true
    st.onRendererReady?.()
    // The renderer is listening now, so it can be told the state it cannot read
    // for itself: a window restored into full screen must not keep the traffic
    // light clearance.
    win.webContents.send('fullscreen-changed', win.isFullScreen())
    // Files queued before the renderer could listen (multi-file launch, early
    // second-instance) go out now.
    flushPendingTabFiles(win)
    // 启动模式选了「显示欢迎界面」的那个启动窗口：现在渲染端能收了，让它弹。
    if (pendingWelcomeWindow && win === pendingWelcomeWindow) {
      pendingWelcomeWindow = null
      if (!win.isDestroyed()) win.webContents.send('show-welcome')
    }
  }
  markStartup('renderer-ready')
  writeStartupTrace()
})

// Renderer reports its unsaved state as a fast path for quit coordination.
ipcMain.on('set-dirty', (event, isDirty: boolean) => {
  const win = BrowserWindow.fromWebContents(event.sender)
  if (win) getState(win).dirty = !!isDirty
})

// ⌘W on a window whose last tab is a clean blank document closes the window
// instead of looping blank documents (#132). Goes through the ordinary close
// guard, so a dirty window still gets its save prompt.
ipcMain.handle('request-close-window', (event) => {
  BrowserWindow.fromWebContents(event.sender)?.close()
})

// The one trace a white window leaves behind (#126): the renderer's init threw
// and the packaged app has no console to show it. Append-only, few lines a
// failure, and it lives with the other user data.
ipcMain.handle('log-renderer-error', (_event, message: string) => {
  const line = `[${new Date().toISOString()}] ${String(message).slice(0, 8000)}\n`
  return appendFile(join(app.getPath('userData'), 'renderer-errors.log'), line, 'utf-8').catch(() => { /* nowhere to write it */ })
})

// ─── ColaMD CT：设置 / 图片 / 表格 的 IPC ────────────────────────────────────

ipcMain.handle('settings:get', () => getSettings())

// 启动行为三选项（v2.7.25）住 recent.json（主进程的地盘——启动分支在建窗之前
// 就要读），偏好设置和两边菜单要能读能写。老的 get/set-restore-on-launch 至此退役。
ipcMain.handle('get-startup-mode', (): StartupMode => recentStore.startup ?? 'blank')
ipcMain.handle('set-startup-mode', (_event, mode: unknown) => {
  if (mode === 'blank' || mode === 'restore' || mode === 'welcome') setStartupMode(mode)
})

// 标题栏模块菜单（渲染端 app-menu.ts）需要的三个主进程动作
ipcMain.handle('get-recent-files', () => recentFiles())
ipcMain.handle('new-window', () => {
  createWindow()
})
ipcMain.handle('toggle-fullscreen', (event) => {
  const win = BrowserWindow.fromWebContents(event.sender)
  if (win && !win.isDestroyed()) win.setFullScreen(!win.isFullScreen())
})

ipcMain.handle('settings:update', (_event, patch: SettingsPatch) => {
  const before = getMergedAccelerators()
  const next = updateSettings(patch ?? {})
  const after = getMergedAccelerators()
  // 菜单重建只发生在这里：用户在偏好设置里点了「保存」，此刻不会有人在打字
  // （输入中 setApplicationMenu 会打断 macOS IME，见 pushRecentFile 的注释）。
  const keybindingsChanged = Object.keys(after).some((id) => after[id] !== before[id])
  if (keybindingsChanged) buildMenu()
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.webContents.isDestroyed()) win.webContents.send('settings:changed', next)
  }
  return next
})

ipcMain.handle('image:ingest', (_event, payload: unknown, behavior?: 'upload' | 'copy' | 'reference') => {
  if (!payload || typeof payload !== 'object') return { ok: false, error: 'bad payload' }
  const data = payload as { name?: unknown; mime?: unknown; bytes?: unknown; docPath?: unknown; sourcePath?: unknown }
  if (typeof data.name !== 'string' || typeof data.mime !== 'string') {
    return { ok: false, error: 'bad payload' }
  }
  let bytes: ArrayBuffer | null = null
  if (data.bytes instanceof ArrayBuffer) {
    bytes = data.bytes
  } else if (ArrayBuffer.isView(data.bytes)) {
    bytes = data.bytes.buffer.slice(data.bytes.byteOffset, data.bytes.byteOffset + data.bytes.byteLength) as ArrayBuffer
  }
  if (!bytes) {
    return { ok: false, error: 'bad payload' }
  }
  return ingestImage({
    name: data.name,
    mime: data.mime,
    bytes,
    docPath: typeof data.docPath === 'string' ? data.docPath : null,
    sourcePath: typeof data.sourcePath === 'string' ? data.sourcePath : null,
  }, behavior)
})

ipcMain.handle('image:fetch-remote', (_event, rawUrl: unknown) => {
  if (typeof rawUrl !== 'string' || !rawUrl) return { ok: false as const }
  return fetchRemoteImage(rawUrl)
})

ipcMain.handle('image:pick-files', (event) => {
  const win = BrowserWindow.fromWebContents(event.sender)
  return pickImageFiles(win)
})

// 图片信息卡要显示本地文件大小：file:// URL → 路径 → stat。远程/无效路径给 null。
ipcMain.handle('image:stat', async (_event, url: unknown): Promise<{ size: number; mtime: number } | null> => {
  if (typeof url !== 'string' || !url.startsWith('file://')) return null
  try {
    const target = fileURLToPath(url)
    const info = await stat(target)
    return { size: info.size, mtime: info.mtimeMs }
  } catch {
    return null
  }
})

// 表格右键：原生菜单（与标签页/文件面板的右键同一模式：菜单在主进程搭，
// 动作经 table-menu-action 发回渲染端，由 table-ops 执行）。
ipcMain.handle('table-context-menu', (event, payload: {
  canMoveRowUp: boolean; canMoveRowDown: boolean; canMoveColLeft: boolean; canMoveColRight: boolean
  canDeleteRow: boolean; canDeleteCol: boolean
  density?: TableDensity; valign?: TableVAlign; tableAlign?: TableAlign; hasCustomLayout?: boolean
}) => {
  const win = BrowserWindow.fromWebContents(event.sender)
  if (!win) return
  const zh = getPreferredLanguage() === 'zh'
  const L = zh
    ? {
      row: '行', col: '列', insertRowAbove: '在上方插入行', insertRowBelow: '在下方插入行',
      deleteRow: '删除行', moveRowUp: '上移一行', moveRowDown: '下移一行',
      insertColLeft: '在左侧插入列', insertColRight: '在右侧插入列',
      deleteCol: '删除列', moveColLeft: '左移一列', moveColRight: '右移一列',
      align: '对齐', alignLeft: '左对齐', alignCenter: '居中', alignRight: '右对齐',
      display: '显示样式（仅渲染）',
      densityCompact: '紧凑', densityNormal: '标准', densityRelaxed: '宽松',
      valignTop: '顶部对齐', valignMiddle: '居中对齐', valignBottom: '底部对齐',
      tableAlignLeft: '表格靠左', tableAlignCenter: '表格居中', tableAlignRight: '表格靠右',
      equalizeCols: '等分列宽', resetLayout: '重置表格显示尺寸',
      deleteTable: '删除表格',
    }
    : {
      row: 'Row', col: 'Column', insertRowAbove: 'Insert Row Above', insertRowBelow: 'Insert Row Below',
      deleteRow: 'Delete Row', moveRowUp: 'Move Row Up', moveRowDown: 'Move Row Down',
      insertColLeft: 'Insert Column Left', insertColRight: 'Insert Column Right',
      deleteCol: 'Delete Column', moveColLeft: 'Move Column Left', moveColRight: 'Move Column Right',
      align: 'Align', alignLeft: 'Left', alignCenter: 'Center', alignRight: 'Right',
      display: 'Display (View Only)',
      densityCompact: 'Compact', densityNormal: 'Normal', densityRelaxed: 'Relaxed',
      valignTop: 'Align Top', valignMiddle: 'Align Middle', valignBottom: 'Align Bottom',
      tableAlignLeft: 'Table Left', tableAlignCenter: 'Table Center', tableAlignRight: 'Table Right',
      equalizeCols: 'Distribute Columns Evenly', resetLayout: 'Reset Table Display Size',
      deleteTable: 'Delete Table',
    }
  const action = (id: string): Electron.MenuItemConstructorOptions => ({
    click: () => { if (!win.isDestroyed()) win.webContents.send('table-menu-action', id) },
  })
  const curDensity: TableDensity = payload.density ?? 'normal'
  const curVAlign: TableVAlign = payload.valign ?? 'middle'
  const curTableAlign: TableAlign = payload.tableAlign ?? 'left'
  const menu = Menu.buildFromTemplate([
    { label: `${L.row} / ${L.col}`, enabled: false },
    { type: 'separator' },
    { ...action('insertRowAbove'), label: L.insertRowAbove },
    { ...action('insertRowBelow'), label: L.insertRowBelow },
    { ...action('deleteRow'), label: L.deleteRow, enabled: payload.canDeleteRow },
    { ...action('moveRowUp'), label: L.moveRowUp, enabled: payload.canMoveRowUp },
    { ...action('moveRowDown'), label: L.moveRowDown, enabled: payload.canMoveRowDown },
    { type: 'separator' },
    { ...action('insertColLeft'), label: L.insertColLeft },
    { ...action('insertColRight'), label: L.insertColRight },
    { ...action('deleteCol'), label: L.deleteCol, enabled: payload.canDeleteCol },
    { ...action('moveColLeft'), label: L.moveColLeft, enabled: payload.canMoveColLeft },
    { ...action('moveColRight'), label: L.moveColRight, enabled: payload.canMoveColRight },
    { type: 'separator' },
    {
      label: L.align,
      submenu: [
        { ...action('alignLeft'), label: L.alignLeft },
        { ...action('alignCenter'), label: L.alignCenter },
        { ...action('alignRight'), label: L.alignRight },
      ],
    },
    {
      label: L.display,
      submenu: [
        { ...action('displayDensityCompact'), label: L.densityCompact, type: 'radio', checked: curDensity === 'compact' },
        { ...action('displayDensityNormal'), label: L.densityNormal, type: 'radio', checked: curDensity === 'normal' },
        { ...action('displayDensityRelaxed'), label: L.densityRelaxed, type: 'radio', checked: curDensity === 'relaxed' },
        { type: 'separator' },
        { ...action('displayVAlignTop'), label: L.valignTop, type: 'radio', checked: curVAlign === 'top' },
        { ...action('displayVAlignMiddle'), label: L.valignMiddle, type: 'radio', checked: curVAlign === 'middle' },
        { ...action('displayVAlignBottom'), label: L.valignBottom, type: 'radio', checked: curVAlign === 'bottom' },
        { type: 'separator' },
        { ...action('displayTableAlignLeft'), label: L.tableAlignLeft, type: 'radio', checked: curTableAlign === 'left' },
        { ...action('displayTableAlignCenter'), label: L.tableAlignCenter, type: 'radio', checked: curTableAlign === 'center' },
        { ...action('displayTableAlignRight'), label: L.tableAlignRight, type: 'radio', checked: curTableAlign === 'right' },
        { type: 'separator' },
        { ...action('displayEqualizeCols'), label: L.equalizeCols },
        { ...action('displayResetLayout'), label: L.resetLayout, enabled: payload.hasCustomLayout !== false },
      ],
    },
    { type: 'separator' },
    { ...action('deleteTable'), label: L.deleteTable },
  ])
  menu.popup({ window: win })
})

/** 把一个图片地址读成可以进剪贴板的位图（本地文件 / 网络图片 / data URL）。读不了返回 null。 */
async function imageForClipboard(src: string): Promise<Electron.NativeImage | null> {
  try {
    if (src.startsWith('file:')) {
      const path = fileURLToPath(src)
      if (/\.svg$/i.test(path)) {
        const data = await readFile(path)
        return nativeImage.createFromDataURL(`data:image/svg+xml;base64,${data.toString('base64')}`)
      }
      return nativeImage.createFromPath(path)
    }
    if (/^https?:/i.test(src)) {
      const response = await net.fetch(src)
      if (!response.ok) return null
      const type = response.headers.get('content-type') ?? 'application/octet-stream'
      const buffer = Buffer.from(await response.arrayBuffer())
      if (/svg/i.test(type)) return nativeImage.createFromDataURL(`data:${type};base64,${buffer.toString('base64')}`)
      return nativeImage.createFromBuffer(buffer)
    }
    if (/^data:/i.test(src)) return nativeImage.createFromDataURL(src)
    return null
  } catch {
    return null
  }
}

// ColaMD CT：图片右键。原生菜单（与表格右键同一模式）。
// 复制 / 打开 / 在文件夹中显示 / 另存不碰文档，在主进程直接做；缩放、编辑地址、图片信息
// 经 image-menu-action 发回渲染端（image-info.ts 执行）。
ipcMain.handle('image-context-menu', (event, payload: ImageMenuRequest) => {
  const win = BrowserWindow.fromWebContents(event.sender)
  if (!win || !payload || typeof payload !== 'object') return
  const zh = getPreferredLanguage() === 'zh'
  const L = zh
    ? {
      zoomIn: '放大', zoomOut: '缩小', actualSize: '恢复原始大小',
      align: '对齐方式', alignLeft: '左对齐', alignCenter: '居中', alignRight: '右对齐', resetDisplay: '还原图片默认样式',
      copyImage: '复制图片', copyPath: '复制图片地址', open: '打开图片', reveal: '在资源管理器中显示',
      saveAs: '图片另存为…', editSource: '编辑地址', info: '图片信息',
      copyFailed: '复制失败', copyFailedDetail: '这张图片读不出来，没法复制到剪贴板。', saveFailed: '另存失败',
    }
    : {
      zoomIn: 'Zoom In', zoomOut: 'Zoom Out', actualSize: 'Actual Size',
      align: 'Alignment', alignLeft: 'Align Left', alignCenter: 'Align Center', alignRight: 'Align Right', resetDisplay: 'Reset Image Style',
      copyImage: 'Copy Image', copyPath: 'Copy Image Address', open: 'Open Image', reveal: 'Reveal in File Manager',
      saveAs: 'Save Image As…', editSource: 'Edit source', info: 'Image Info',
      copyFailed: 'Could not copy', copyFailedDetail: 'The image could not be read.', saveFailed: 'Could not save',
    }
  const localPath = (src: string): string | null => {
    try {
      return src.startsWith('file:') ? fileURLToPath(src) : null
    } catch {
      return null
    }
  }
  const warn = (message: string, detail: string): void => {
    if (!win.isDestroyed()) void dialog.showMessageBox(win, { type: 'warning', message, detail })
  }
  const send = (action: string) => (): void => {
    if (!win.isDestroyed()) win.webContents.send('image-menu-action', { action, from: payload.from, to: payload.to })
  }
  const copyImage = (): void => {
    // 这个 Electron 版本的剪贴板是 Web 式接口：clipboard.write([new ClipboardItem({ MIME: Blob })])
    // （旧的 writeImage 已经没有了，实测 typeof === 'undefined'）
    void imageForClipboard(payload.src).then(async (image) => {
      if (!image || image.isEmpty()) {
        warn(L.copyFailed, L.copyFailedDetail)
        return
      }
      // 拷一份再交给 Blob：Node 的 Buffer 可能落在共享池上，类型与 Blob 要的不一致
      await clipboard.write([new ClipboardItem({ 'image/png': new Blob([Uint8Array.from(image.toPNG())], { type: 'image/png' }) })])
    }).catch(() => warn(L.copyFailed, L.copyFailedDetail))
  }
  const openImage = (): void => {
    const path = localPath(payload.src)
    if (path) void shell.openPath(path)
    else if (/^https?:/i.test(payload.src)) void shell.openExternal(payload.src)
  }
  const saveAs = (): void => {
    const path = localPath(payload.src)
    const remoteName = payload.src.split('/').pop()?.split(/[?#]/)[0] ?? ''
    const suggested = path ? basename(path) : (remoteName || 'image')
    void dialog.showSaveDialog(win, { defaultPath: join(app.getPath('downloads'), suggested) }).then(async ({ canceled, filePath }) => {
      if (canceled || !filePath) return
      try {
        if (path) await copyFile(path, filePath)
        else {
          const response = await net.fetch(payload.src)
          if (!response.ok) throw new Error(`HTTP ${response.status}`)
          await writeFile(filePath, Buffer.from(await response.arrayBuffer()))
        }
      } catch {
        warn(L.saveFailed, filePath)
      }
    })
  }
  const menu = Menu.buildFromTemplate([
    { label: L.zoomIn, enabled: payload.canZoomIn === true, click: send('zoomIn') },
    { label: L.zoomOut, enabled: payload.canZoomOut === true, click: send('zoomOut') },
    { label: L.actualSize, enabled: payload.canActualSize === true, click: send('actualSize') },
    ...(payload.standalone ? [{
      label: L.align,
      submenu: [
        { label: L.alignLeft, type: 'radio' as const, checked: payload.align === 'left', click: send('alignLeft') },
        { label: L.alignCenter, type: 'radio' as const, checked: payload.align === 'center', click: send('alignCenter') },
        { label: L.alignRight, type: 'radio' as const, checked: payload.align === 'right', click: send('alignRight') },
      ],
    }] : []),
    ...(payload.canResetDisplay ? [{ label: L.resetDisplay, click: send('resetDisplay') }] : []),
    { type: 'separator' },
    { label: L.copyImage, click: copyImage },
    { label: L.copyPath, click: () => { void clipboard.writeText(payload.rawSrc) } },
    { type: 'separator' },
    { label: L.open, click: openImage },
    ...(payload.local ? [{
      label: L.reveal,
      click: () => {
        const path = localPath(payload.src)
        if (path) shell.showItemInFolder(path)
      },
    }] : []),
    { label: L.saveAs, click: saveAs },
    { type: 'separator' },
    { label: L.editSource, click: send('editSource') },
    ...(payload.hasInfoCard ? [{ label: L.info, click: send('imageInfo') }] : []),
  ])
  menu.popup({ window: win })
})

// 表格列宽 sidecar：按文档路径分档。列宽是「看的感觉」，不是文档内容，
// 所以绝不写进 md 文件（那会破坏「文件即所见」的字节纪律），单独存一份。
const tableWidthsPath = join(app.getPath('userData'), 'table-widths.json')
let tableWidthsCache: Record<string, Record<string, TableLayoutValue>> | null = null
let tableWidthsWriteQueue: Promise<void> = Promise.resolve()

function readTableWidths(): Record<string, Record<string, TableLayoutValue>> {
  if (tableWidthsCache) return tableWidthsCache
  try {
    const parsed = JSON.parse(readFileSync(tableWidthsPath, 'utf-8')) as Record<string, Record<string, TableLayoutValue>>
    tableWidthsCache = parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    tableWidthsCache = {}
  }
  return tableWidthsCache
}

ipcMain.handle('table:get-widths', (_event, docPath: unknown) => {
  if (typeof docPath !== 'string') return null
  return readTableWidths()[docPath] ?? null
})

ipcMain.handle('table:save-widths', (_event, docPath: unknown, widths: unknown) => {
  if (typeof docPath !== 'string' || !widths || typeof widths !== 'object') return
  const store = readTableWidths()
  store[docPath] = widths as Record<string, TableLayoutValue>
  // 上限 50 份文档：防着一个长期使用者的 sidecar 无限长
  const keys = Object.keys(store)
  if (keys.length > 50) {
    for (const key of keys.slice(0, keys.length - 50)) delete store[key]
  }
  const payload = JSON.stringify(store)
  tableWidthsWriteQueue = tableWidthsWriteQueue
    .then(() => writeFile(tableWidthsPath, payload, 'utf-8'))
    .catch(() => { /* 列宽存不下不值得一提 */ })
})

// Concurrent close events for the same window must share one prompt and save.
function confirmWindowClose(win: BrowserWindow, state: WindowState): Promise<boolean> {
  if (!state.closePromise) {
    state.closePromise = handleWindowClose(win, state).finally(() => {
      state.closePromise = null
    })
  }
  return state.closePromise
}

// Confirm before losing unsaved edits. Returns true only after a verified save
// or an explicit discard; every failure leaves the window open and dirty.
async function handleWindowClose(win: BrowserWindow, state: WindowState): Promise<boolean> {
  if (!state.rendererReady && !state.dirty) return true

  const snapshot = await requestDocumentState(win)
  if (!snapshot) {
    // Renderer is unresponsive: it cannot report state or save anything, so
    // blocking forever would trap the user. Offer an explicit escape instead.
    if (!state.dirty) return true
    const { response } = await dialog.showMessageBox(win, {
      type: 'warning',
      buttons: [uiText('仍要关闭', 'Close anyway'), uiText('取消', 'Cancel')],
      defaultId: 1,
      cancelId: 1,
      message: uiText('无法与编辑窗口通信', 'Cannot reach the editor window'),
      detail: uiText(
        '窗口可能已停止响应，无法确认是否有未保存的修改。强行关闭可能丢失内容。',
        'The window is not responding, so unsaved changes cannot be checked. Closing it may lose content.'
      )
    })
    return response === 0
  }
  state.dirty = snapshot.dirty
  if (!snapshot.dirty) return true

  const detail = state.filePath
    ? uiText(`“${basename(state.filePath)}” 有未保存的修改。`, `“${basename(state.filePath)}” has unsaved changes.`)
    : uiText('当前未命名文档有未保存的修改。', 'The current untitled document has unsaved changes.')
  const { response } = await dialog.showMessageBox(win, {
    type: 'warning',
    buttons: [uiText('保存', 'Save'), uiText('不保存', "Don't Save"), uiText('取消', 'Cancel')],
    defaultId: 0,
    cancelId: 2,
    message: uiText('未保存的修改', 'Unsaved changes'),
    detail
  })
  if (response === 2) return false
  if (response === 1) {
    state.dirty = false
    return true
  }

  const sourcePath = state.filePath
  let filePath = sourcePath
  if (!filePath) {
    const saveAs = await dialog.showSaveDialog(win, {
      title: uiText('保存 Markdown 文档', 'Save Markdown document'),
      buttonLabel: uiText('保存', 'Save'),
      nameFieldLabel: uiText('文件名：', 'File name:'),
      defaultPath: suggestSavePath(win, suggestFileName(win, snapshot.content)),
      filters: [
        { name: 'Markdown', extensions: ['md'] },
        { name: 'All Files', extensions: ['*'] }
      ]
    })
    if (saveAs.canceled || !saveAs.filePath) return false
    filePath = saveAs.filePath
  }

  // Background tabs are not the window's active document, so they bypass the
  // active-file guards and are written straight to their own paths. An untitled
  // background tab cannot be written without a dialog, so it is reported
  // instead of being dropped silently.
  const backgroundTabs = (snapshot.tabs ?? []).filter((tab) => tab.path && tab.path !== sourcePath)
  const untitledTabs = (snapshot.tabs ?? []).filter((tab) => !tab.path)
  for (const tab of backgroundTabs) {
    try {
      await writeFile(tab.path as string, tab.content, 'utf-8')
    } catch {
      await dialog.showMessageBox(win, {
        type: 'error',
        buttons: [uiText('好', 'OK')],
        message: uiText('无法保存标签页', 'Could not save the tab'),
        detail: uiText(
          `“${basename(tab.path as string)}” 写入失败，为保护内容已取消关闭。`,
          `Writing “${basename(tab.path as string)}” failed, so closing was cancelled to protect the content.`
        )
      })
      return false
    }
  }
  if (untitledTabs.length > 0) {
    const untitled = await dialog.showMessageBox(win, {
      type: 'warning',
      buttons: [uiText('取消', 'Cancel'), uiText('丢弃未命名标签页', 'Discard untitled tabs')],
      defaultId: 0,
      cancelId: 0,
      message: uiText('还有未命名的标签页没有保存', 'Some untitled tabs are still unsaved'),
      detail: uiText(
        '关闭窗口会丢掉它们里的内容。请先切到那些标签页保存。',
        'Closing the window would lose their content. Switch to those tabs and save them first.'
      )
    })
    if (untitled.response === 0) return false
  }

  const saved = await saveToPath(win, filePath, snapshot.content, sourcePath, true)
  if (!saved) {
    await dialog.showMessageBox(win, {
      type: 'error',
      buttons: [uiText('好', 'OK')],
      message: uiText('无法保存文档', 'Could not save the document'),
      detail: uiText(
        '为保护未保存的内容，已取消关闭。请检查文件权限和可用磁盘空间。',
        'Closing was cancelled to protect the unsaved content. Check file permissions and free disk space.'
      )
    })
    return false
  }
  state.dirty = false
  return true
}

app.on('before-quit', (e) => {
  if (isQuitting) return
  e.preventDefault()
  void (async () => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (win.isDestroyed()) continue
      const ok = await confirmWindowClose(win, getState(win))
      if (!ok) return // user cancelled or saving failed; abort the quit entirely
    }
    isQuitting = true
    app.quit()
  })()
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

app.on('open-file', (event, filePath) => {
  event.preventDefault()
  if (app.isReady()) {
    openFile(filePath)
  } else {
    pendingFilePaths.push(filePath)
  }
})
