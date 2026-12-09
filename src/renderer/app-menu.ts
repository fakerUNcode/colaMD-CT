// ColaMD CT：跨平台快速设置栏的 6 模块菜单（Windows/Linux 位于标题栏左侧，macOS 位于红绿灯正下方）。
//
// 官方版在标题栏只有一个汉堡按钮，点开是整张菜单（原生菜单弹出来）——「格式」埋在
// 编辑子菜单里，改个加粗要三次点击。这里换成**按功能拆分的模块按钮**：
//
//   文件  新建/打开/最近/保存/导出/默认应用
//   编辑  撤销、剪切复制粘贴、查找三件套——与 macOS 原生「编辑」菜单一一对应
//   格式  加粗、斜体、标题、列表…——点一下立刻生效，一次点击到位
//   插入  链接、图片、表格、公式…
//   视图  源码模式、文件列表、主题、宽度、语言、字号、全屏
//   更多  偏好设置、语法、新功能、关于
//
// 条目集合与原生菜单（macOS 可见的那份，src/main/index.ts buildMenu）对齐：
// 原生菜单有的，这里也要有——两份菜单各画各的，齐全度靠 verify:menu-parity 看住。
//
// 每个按钮一个极简图标；点一下在按钮正下方展开该模块的面板；面板开着时悬停到
// 另一个模块按钮上直接切换（菜单栏的手感）。二级项（标题 1-6、主题、导出…）
// 悬停时在右侧展开。
//
// 行为路由：菜单项动作经 app-menu-action IPC 转发到既有 channel（menu-save、
// editor:format、open-font-settings…），渲染端已注册的那些监听器原样复用——与原生
// 菜单（快捷键仍由它注册）行为永远一致，不用维护两套。格式命令的名称与快捷键提示
// 取自 src/shared/commands.ts，与偏好设置里的改绑同步。

import { EDITOR_COMMANDS } from '../shared/commands'
import { commandKeyLabel } from './editor/keymap-config'
import { isChinese } from './ui-language'

export type MenuModule = 'file' | 'edit' | 'format' | 'insert' | 'view' | 'more'

export const MENU_MODULES: { id: MenuModule; zh: string; en: string }[] = [
  { id: 'file', zh: '文件', en: 'File' },
  { id: 'edit', zh: '编辑', en: 'Edit' },
  { id: 'format', zh: '格式', en: 'Format' },
  { id: 'insert', zh: '插入', en: 'Insert' },
  { id: 'view', zh: '视图', en: 'View' },
  { id: 'more', zh: '更多', en: 'More' },
]

interface MenuItem {
  label: string
  /** 右侧的快捷键提示 */
  hint?: string
  /** 提示是文件路径（长路径从开头省略） */
  hintIsPath?: boolean
  /** 动作：channel + 参数，经主进程转发到既有监听器 */
  channel?: string
  args?: unknown[]
  /** 本地动作 */
  run?: () => void
  /** 二级面板（悬停展开） */
  items?: () => MenuEntry[] | Promise<MenuEntry[]>
  /** 勾选态（主题 / 宽度 / 语言） */
  checked?: () => boolean
  /** 置灰 */
  disabled?: () => boolean
}
interface MenuSection {
  /** 空字符串 = 只画分隔线，不画小标题（子菜单里的裸分隔线） */
  section: string
}
type MenuEntry = MenuItem | MenuSection

interface Hooks {
  theme: () => string
  /** 应用自定义主题（参数是 userData/themes 下的文件名，含 .css）。外壳接线：
   * loadThemeCSS 拿到样式后走 applyTheme——和原生菜单的 set-theme + set-custom-css 同一条路。 */
  customTheme: (file: string) => void
  language: () => 'zh' | 'en'
  preferences: () => void
}

let hooks: Hooks = { theme: () => 'elegant', customTheme: () => {}, language: () => 'zh', preferences: () => {} }

/** 自定义主题文件名（含 .css），打开面板前预热、导入主题后刷新。 */
let customThemeFiles: string[] = []
/** 启动行为三选项（v2.7.25）的当前值：勾选态要在面板里如实显示，IPC 是异步的，
 * 所以在 bindModuleButtons 时先热好缓存，点过之后本地同步。 */
let startupMode: 'blank' | 'restore' | 'welcome' = 'blank'

/** 外壳注册活状态（当前主题/语言）与本地动作。 */
export function setupAppMenu(next: Hooks): void {
  hooks = next
}

/** 刷新自定义主题列表（启动时 + 导入主题后由外壳调用）。 */
export function refreshCustomThemes(): void {
  void window.electronAPI?.listCustomThemes?.().then((files) => {
    if (Array.isArray(files)) customThemeFiles = files
  })
}

async function refreshStartupMode(): Promise<void> {
  try {
    const mode = await window.electronAPI?.getStartupMode()
    if (mode === 'blank' || mode === 'restore' || mode === 'welcome') startupMode = mode
  } catch { /* 读不到就维持现状 */ }
}

// ─── 各模块的条目 ─────────────────────────────────────────────────────────────

const THEME_LABELS: [string, string, string][] = [
  ['light', '浅色', 'Light'], ['elegant', '雅致', 'Elegant'], ['notion', '简白', 'Notion'],
  ['writer', '作家', 'Writer'], ['bear', '熊红', 'Bear'], ['sepia', '羊皮纸', 'Sepia'],
  ['google', 'Google', 'Google'], ['anthropic', 'Anthropic', 'Anthropic'],
  ['latex-wenkai', 'LaTeX 文楷', 'LaTeX (WenKai)'], ['latex-journal', 'LaTeX 中文期刊', 'LaTeX (CJK Journal)'],
  ['dark', '深色', 'Dark'], ['gruvbox', '暖木', 'Gruvbox'], ['midnight', '午夜', 'Midnight'],
  ['solarized-dark', '夜航', 'Solarized Dark'], ['nord', '极地', 'Nord'], ['dracula', '德古拉', 'Dracula'],
]

/** 注册表里的格式命令：名称跟着注册表，快捷键提示跟着用户此刻的改绑走。
 *
 * 提示读的是按键层正在用的那张表（keymap-config 的 commandKeyLabel），不是注册表里的
 * 默认键位。2026-11-24 用户把加粗改绑成 Alt+B 之后，这里还写着 Ctrl+B：照着提示按
 * 没反应，点菜单项才有效（「设置内快捷键和菜单栏快捷键不同步」）。 */
function command(id: string, zh: boolean): MenuItem {
  const spec = EDITOR_COMMANDS.find((entry) => entry.id === id)
  return {
    label: spec ? (zh ? spec.zh : spec.en) : id,
    hint: commandKeyLabel(id),
    channel: 'editor:format',
    args: [id],
  }
}

const IS_MAC = typeof navigator !== 'undefined' && /^Mac/i.test(navigator.platform)
const platformHint = (win: string, mac: string): string => (IS_MAC ? mac : win)

function moduleEntries(module: MenuModule, zh: boolean): MenuEntry[] {
  const sep = (section: string): MenuSection => ({ section })
  switch (module) {
    case 'file':
      return [
        { label: zh ? '新建窗口' : 'New Window', hint: platformHint('Ctrl+N', 'Cmd+N'), run: () => void window.electronAPI?.newWindow() },
        { label: zh ? '打开…' : 'Open…', hint: platformHint('Ctrl+O', 'Cmd+O'), channel: 'menu-open' },
        {
          label: zh ? '最近打开' : 'Open Recent',
          items: async () => {
            const files = (await window.electronAPI?.getRecentFiles()) ?? []
            if (files.length === 0) return [{ label: zh ? '没有最近打开的文件' : 'No recent files', disabled: () => true }]
            const entries: MenuEntry[] = files.map((path) => ({
              // 同名文件靠目录区分：名字做标签，所在目录做右侧提示
              label: path.replace(/^.*[\\/]/, ''),
              hint: path.replace(/[\\/][^\\/]*$/, ''),
              hintIsPath: true,
              run: () => void window.electronAPI?.openFilePath(path),
            }))
            // 尾部带上「清除最近记录」——原生 文件 菜单有这一条（macOS 可见），这里对齐
            entries.push({ section: '' })
            entries.push({ label: zh ? '清除最近记录' : 'Clear Recent', run: () => void window.electronAPI?.clearRecentFiles() })
            return entries
          },
        },
        {
          // v2.7.25 三选项：与偏好设置「启动」区、原生 文件→启动时 子菜单同一份
          //（get/set-startup-mode 两条 IPC，住 recent.json）
          label: zh ? '启动时' : 'On Launch',
          items: () => (['blank', 'restore', 'welcome'] as const).map((mode) => ({
            label: mode === 'blank'
              ? (zh ? '新建文件' : 'New Blank File')
              : mode === 'restore'
                ? (zh ? '打开上次会话的所有文件' : 'Reopen Tabs from Last Session')
                : (zh ? '显示欢迎界面' : 'Show Welcome Screen'),
            checked: () => startupMode === mode,
            run: () => {
              startupMode = mode
              void window.electronAPI?.setStartupMode(mode)
            },
          })),
        },
        sep(zh ? '文档' : 'Document'),
        { label: zh ? '保存' : 'Save', hint: platformHint('Ctrl+S', 'Cmd+S'), channel: 'menu-save' },
        { label: zh ? '另存为…' : 'Save As…', hint: platformHint('Ctrl+Shift+S', 'Cmd+Shift+S'), channel: 'menu-save-as' },
        { label: zh ? '新建标签页' : 'New Tab', hint: platformHint('Ctrl+T', 'Cmd+T'), channel: 'menu-new-tab' },
        { label: zh ? '关闭标签页' : 'Close Tab', hint: platformHint('Ctrl+W', 'Cmd+W'), channel: 'menu-close-tab' },
        sep(zh ? '导出' : 'Export'),
        {
          label: zh ? '导出为…' : 'Export As…',
          items: () => [
            { label: zh ? 'PDF' : 'PDF', channel: 'menu-export-pdf' },
            { label: 'HTML', channel: 'menu-export-html' },
            { label: zh ? 'Word' : 'Word', channel: 'menu-export-docx' },
            { label: zh ? '图片（电脑阅读）' : 'Image (Desktop)', channel: 'menu-export-image', args: ['desktop'] },
            { label: zh ? '图片（手机阅读）' : 'Image (Mobile)', channel: 'menu-export-image', args: ['mobile'] },
            // 原生 文件 菜单的第 6 项导出（跑在主进程），此前只藏在那边
            { label: zh ? '导出幻灯片 PDF…' : 'Export Slides PDF…', run: () => void window.electronAPI?.exportSlidesPdf() },
          ],
        },
        sep(zh ? '系统' : 'System'),
        { label: zh ? '设为默认应用…' : 'Set as Default…', run: () => void window.electronAPI?.setDefaultApp() },
        { label: zh ? '关闭窗口' : 'Close Window', run: () => void window.electronAPI?.closeWindow() },
      ]
    case 'edit':
      // 与 macOS 原生「编辑」菜单一一对应：撤销/重做走渲染端的 CodeMirror 命令
      // （editor:undo/redo，与键盘同一份历史）；剪切/复制/粘贴/全选由主进程对
      // 聚焦窗口执行浏览器原生编辑命令；查找三件套走既有 editor:search* 通道。
      return [
        { label: zh ? '撤销' : 'Undo', hint: platformHint('Ctrl+Z', 'Cmd+Z'), channel: 'editor:undo' },
        { label: zh ? '重做' : 'Redo', hint: platformHint('Ctrl+Y', 'Cmd+Shift+Z'), channel: 'editor:redo' },
        sep(zh ? '剪贴板' : 'Clipboard'),
        { label: zh ? '剪切' : 'Cut', hint: platformHint('Ctrl+X', 'Cmd+X'), run: () => void window.electronAPI?.editCommand('cut') },
        { label: zh ? '复制' : 'Copy', hint: platformHint('Ctrl+C', 'Cmd+C'), run: () => void window.electronAPI?.editCommand('copy') },
        { label: zh ? '粘贴' : 'Paste', hint: platformHint('Ctrl+V', 'Cmd+V'), run: () => void window.electronAPI?.editCommand('paste') },
        { label: zh ? '全选' : 'Select All', hint: platformHint('Ctrl+A', 'Cmd+A'), run: () => void window.electronAPI?.editCommand('selectAll') },
        sep(zh ? '查找' : 'Find'),
        { label: zh ? '查找' : 'Find', hint: platformHint('Ctrl+F', 'Cmd+F'), channel: 'editor:search' },
        { label: zh ? '查找下一个' : 'Find Next', hint: platformHint('F3', 'Cmd+G'), channel: 'editor:search-next' },
        { label: zh ? '查找上一个' : 'Find Previous', hint: platformHint('Shift+F3', 'Cmd+Shift+G'), channel: 'editor:search-prev' },
        { label: zh ? '替换' : 'Replace', hint: platformHint('Ctrl+H', 'Cmd+Shift+F'), channel: 'editor:search-replace' },
      ]
    case 'format':
      // 快速设置格式：每一条点下去立刻生效，不用层层进子菜单
      return [
        sep(zh ? '行内' : 'Inline'),
        command('bold', zh), command('italic', zh), command('underline', zh),
        command('inlineCode', zh), command('strikethrough', zh), command('highlight', zh),
        command('mathInline', zh), command('superscript', zh), command('subscript', zh),
        command('footnote', zh),
        {
          label: zh ? '标题' : 'Heading',
          items: () => [
            command('heading1', zh), command('heading2', zh), command('heading3', zh),
            command('heading4', zh), command('heading5', zh), command('heading6', zh),
            command('paragraph', zh),
            { section: '' },
            // 原生「格式→标题」子菜单里的一对，注册表有命令也有默认键（Alt+= / Alt+-）
            command('promoteHeading', zh), command('demoteHeading', zh),
          ],
        },
        sep(zh ? '列表与块' : 'Lists & Blocks'),
        command('bulletList', zh), command('orderedList', zh), command('taskList', zh),
        command('quote', zh), command('codeBlock', zh), command('mathBlock', zh),
      ]
    case 'insert':
      return [
        command('link', zh), command('image', zh), command('table', zh),
        command('mathBlock', zh), command('codeBlock', zh), command('hr', zh),
        command('footnote', zh),
      ]
    case 'view':
      return [
        { label: zh ? 'Markdown 源码' : 'Markdown Source', hint: platformHint('Ctrl+/', 'Cmd+/'), channel: 'toggle-source-mode' },
        { label: zh ? '文件列表' : 'File List', hint: platformHint('Ctrl+\\', 'Cmd+\\'), channel: 'toggle-file-panel' },
        {
          // 原生 视图 菜单有这一组（偏好设置里也有），此前只在 macOS 那边可见
          label: zh ? '文件列表位置' : 'File List Position',
          items: () => (['right', 'left'] as const).map((side) => ({
            label: side === 'left' ? (zh ? '在左侧' : 'On the Left') : (zh ? '在右侧' : 'On the Right'),
            checked: () => (localStorage.getItem('colamd-panel-side') || 'right') === side,
            channel: 'set-panel-side',
            args: [side],
          })),
        },
        sep(zh ? '外观' : 'Appearance'),
        { label: zh ? '编辑器字体…' : 'Editor Font…', channel: 'open-font-settings' },
        {
          label: zh ? '主题' : 'Theme',
          items: () => {
            const entries: MenuEntry[] = THEME_LABELS.map(([id, zhName, enName]) => ({
              label: zh ? zhName : enName,
              checked: () => hooks.theme() === id,
              channel: 'set-theme',
              args: [id],
            }))
            // 自定义主题 + 导入，与原生 主题 菜单对齐（列表在 bindModuleButtons 时预热）
            if (customThemeFiles.length > 0) {
              entries.push({ section: zh ? '自定义' : 'Custom' })
              entries.push(...customThemeFiles.map((file) => ({
                label: file.replace(/\.css$/, ''),
                checked: () => hooks.theme() === `custom:${file}`,
                run: () => hooks.customTheme(file),
              })))
            }
            entries.push({ section: '' })
            entries.push({ label: zh ? '导入主题…' : 'Import Theme…', channel: 'menu-import-theme' })
            return entries
          },
        },
        {
          label: zh ? '正文宽度' : 'Text Width',
          items: () => (['narrow', 'standard', 'wide'] as const).map((width) => ({
            label: width === 'narrow' ? (zh ? '窄' : 'Narrow') : width === 'standard' ? (zh ? '标准' : 'Standard') : (zh ? '宽' : 'Wide'),
            checked: () => (localStorage.getItem('colamd-page-width') || 'standard') === width,
            channel: 'set-page-width',
            args: [width],
          })),
        },
        {
          label: zh ? '界面语言' : 'Language',
          items: () => (['zh', 'en'] as const).map((id) => ({
            label: id === 'zh' ? '中文' : 'English',
            checked: () => hooks.language() === id,
            run: () => void window.electronAPI?.setLanguage(id),
          })),
        },
        sep(zh ? '字号与显示' : 'Size & Display'),
        { label: zh ? '放大字号' : 'Larger Text', hint: platformHint('Ctrl++', 'Cmd++'), channel: 'step-font', args: [1] },
        { label: zh ? '缩小字号' : 'Smaller Text', hint: platformHint('Ctrl+-', 'Cmd+-'), channel: 'step-font', args: [-1] },
        { label: zh ? '恢复默认字号' : 'Reset Text Size', hint: platformHint('Ctrl+0', 'Cmd+0'), channel: 'step-font', args: [0] },
        { label: zh ? '切换全屏' : 'Toggle Full Screen', run: () => void window.electronAPI?.toggleFullscreen() },
        { label: zh ? '放映幻灯片' : 'Play Slides', hint: platformHint('Ctrl+Shift+P', 'Cmd+Shift+P'), channel: 'menu-play-slideshow' },
      ]
    case 'more':
      return [
        { label: zh ? '偏好设置…' : 'Preferences…', hint: platformHint('Ctrl+,', 'Cmd+,'), run: () => hooks.preferences() },
        { label: zh ? 'Markdown 语法' : 'Markdown Syntax', hint: platformHint('Ctrl+Shift+/', 'Cmd+Shift+/'), run: () => void window.electronAPI?.openCheatsheet() },
        { label: zh ? '新功能演示' : "What's New", hint: platformHint('Ctrl+Shift+D', 'Cmd+Shift+D'), run: () => void window.electronAPI?.openWhatsNew() },
        // v2.7.25：与原生 帮助→检查更新… 同一条路（手动检查立即出结果）
        { label: zh ? '检查更新…' : 'Check for Updates…', run: () => void window.electronAPI?.checkForUpdates() },
        sep(zh ? '关于' : 'About'),
        // 原生 帮助→关于 在非 macOS 上原本是 inert 的 role，现在两边都有真弹窗
        { label: zh ? '关于 ColaMD CT…' : 'About ColaMD CT…', run: () => void window.electronAPI?.showAbout() },
        {
          label: zh ? 'ColaMD CT（项目主页）' : 'ColaMD CT (project page)',
          run: () => void window.electronAPI?.openExternal('https://github.com/fakerUNcode/colaMD-CT'),
        },
      ]
  }
}

// ─── 面板 ─────────────────────────────────────────────────────────────────────

let panel: HTMLElement | null = null
/** 展开中的二级/三级面板（悬停切换时只保留到当前深度） */
let flyouts: HTMLElement[] = []
let openModule: MenuModule | null = null
let dismissOnDocDown: ((event: MouseEvent) => void) | null = null
let keepFocus: ((event: MouseEvent) => void) | null = null
let dismissOnKey: ((event: KeyboardEvent) => void) | null = null
let dismissOnBlur: (() => void) | null = null

function moduleButton(module: MenuModule): HTMLElement | null {
  return document.getElementById(`app-menu-btn-${module}`)
}

function closeMenu(): void {
  if (dismissOnDocDown) document.removeEventListener('mousedown', dismissOnDocDown, true)
  if (keepFocus) document.removeEventListener('mousedown', keepFocus, true)
  if (dismissOnKey) document.removeEventListener('keydown', dismissOnKey, true)
  if (dismissOnBlur) window.removeEventListener('blur', dismissOnBlur)
  dismissOnDocDown = null
  keepFocus = null
  dismissOnKey = null
  dismissOnBlur = null
  for (const flyout of flyouts) flyout.remove()
  flyouts = []
  panel?.remove()
  panel = null
  if (openModule) moduleButton(openModule)?.classList.remove('active')
  openModule = null
}

/** 收起第 depth 层及更深的二级面板。 */
function closeFlyoutsFrom(depth: number): void {
  while (flyouts.length > depth) flyouts.pop()!.remove()
}

function fire(item: MenuItem): void {
  closeMenu()
  if (item.run) {
    item.run()
    return
  }
  if (item.channel) void window.electronAPI?.appMenuAction(item.channel, ...(item.args ?? []))
}

function checkMark(): HTMLElement {
  const mark = document.createElement('span')
  mark.className = 'colamd-menu-check'
  mark.textContent = '✓'
  return mark
}

/** 把条目列表画进一个面板容器；返回容器。 */
function renderEntries(container: HTMLElement, entries: MenuEntry[], depth: number): void {
  for (const entry of entries) {
    if ('section' in entry) {
      if (container.childElementCount > 0) {
        const divider = document.createElement('div')
        divider.className = 'colamd-menu-divider'
        container.appendChild(divider)
      }
      // 空标题 = 只要那条分隔线（子菜单里的裸分隔线），不画小标题
      if (entry.section) {
        const head = document.createElement('div')
        head.className = 'colamd-menu-section'
        head.textContent = entry.section
        container.appendChild(head)
      }
      continue
    }
    const row = document.createElement('button')
    row.type = 'button'
    row.className = 'colamd-menu-item'
    row.setAttribute('role', 'menuitem')
    if (entry.items && entry.disabled?.() !== true) row.classList.add('colamd-menu-has-flyout')
    const label = document.createElement('span')
    label.className = 'colamd-menu-label'
    label.textContent = entry.label
    row.appendChild(label)
    if (entry.checked?.()) row.appendChild(checkMark())
    const disabled = entry.disabled?.() === true
    if (disabled) {
      row.disabled = true
      row.classList.add('colamd-menu-item-disabled')
      container.appendChild(row)
      continue
    }
    if (entry.items) {
      const arrow = document.createElement('span')
      arrow.className = 'colamd-menu-arrow'
      arrow.textContent = '›'
      row.appendChild(arrow)
      // 二级条目可能是异步取的（最近打开）：取到后缓存，再次悬停即时展开
      let cached: MenuEntry[] | null = null
      row.addEventListener('mouseenter', () => {
        closeFlyoutsFrom(depth)
        const flyout = document.createElement('div')
        flyout.className = 'colamd-menu colamd-menu-flyout'
        document.body.appendChild(flyout)
        const place = (items: MenuEntry[]): void => {
          renderEntries(flyout, items, depth + 1)
          placeFlyout(flyout, row)
        }
        if (cached) place(cached)
        else {
          const resolved = entry.items!()
          if (Array.isArray(resolved)) place((cached = resolved))
          else void resolved.then((items) => place((cached = items)), () => flyout.remove())
        }
        flyouts.push(flyout)
      })
    } else {
      if (entry.hint) {
        const hint = document.createElement('span')
        hint.className = entry.hintIsPath ? 'colamd-menu-hint colamd-menu-hint-path' : 'colamd-menu-hint'
        hint.textContent = entry.hint
        row.appendChild(hint)
      }
      row.addEventListener('click', () => fire(entry))
      row.addEventListener('mouseenter', () => closeFlyoutsFrom(depth))
    }
    container.appendChild(row)
  }
}

function placeFlyout(flyout: HTMLElement, row: HTMLElement): void {
  const rowRect = row.getBoundingClientRect()
  const flyRect = flyout.getBoundingClientRect()
  const left = rowRect.right + 4 + flyRect.width > window.innerWidth - 8
    ? Math.max(8, rowRect.left - flyRect.width - 4)
    : rowRect.right + 4
  flyout.style.left = `${left}px`
  flyout.style.top = `${Math.max(8, Math.min(rowRect.top - 6, window.innerHeight - flyRect.height - 8))}px`
}

/** 打开某个模块的面板（已开着就收起）。 */
export function toggleAppMenu(module?: MenuModule): void {
  const target = module ?? 'file'
  if (openModule === target) {
    closeMenu()
    return
  }
  closeMenu()
  const button = moduleButton(target)
  if (!button) return
  const zh = isChinese()
  const next = document.createElement('div')
  next.className = 'colamd-menu colamd-menu-panel'
  next.setAttribute('role', 'menu')
  renderEntries(next, moduleEntries(target, zh), 0)
  document.body.appendChild(next)
  const buttonRect = button.getBoundingClientRect()
  const panelRect = next.getBoundingClientRect()
  next.style.left = `${Math.max(8, Math.min(buttonRect.left, window.innerWidth - panelRect.width - 8))}px`
  next.style.top = `${buttonRect.bottom + 6}px`
  panel = next
  openModule = target
  button.classList.add('active')

  dismissOnDocDown = (event: MouseEvent): void => {
    const point = event.target as Node
    if (panel?.contains(point) || flyouts.some((flyout) => flyout.contains(point))) return
    if (MENU_MODULES.some((entry) => moduleButton(entry.id)?.contains(point))) return
    closeMenu()
  }
  // 菜单与原生菜单一样不夺焦点：按钮被按下时拦掉默认的聚焦行为，编辑器保持焦点，
  // 选区不丢，「选中一段 → 点加粗」才成立（格式命令带 hasFocus 守卫）
  keepFocus = (event: MouseEvent): void => {
    const point = event.target as Node
    if (panel?.contains(point) || flyouts.some((flyout) => flyout.contains(point))
      || MENU_MODULES.some((entry) => moduleButton(entry.id)?.contains(point))) {
      event.preventDefault()
    }
  }
  dismissOnKey = (event: KeyboardEvent): void => {
    if (event.key !== 'Escape') return
    event.stopPropagation()
    closeMenu()
  }
  dismissOnBlur = (): void => closeMenu()
  document.addEventListener('mousedown', dismissOnDocDown, true)
  document.addEventListener('mousedown', keepFocus, true)
  document.addEventListener('keydown', dismissOnKey, true)
  window.addEventListener('blur', dismissOnBlur)
}

/** 外壳接线：给每个模块按钮挂点击与悬停切换。 */
export function bindModuleButtons(): void {
  // 先热好两份异步缓存（自定义主题列表、启动三选项的勾选态），
  // 用户第一次点开面板时同步渲染的就是真值
  refreshCustomThemes()
  void refreshStartupMode()
  for (const entry of MENU_MODULES) {
    const button = moduleButton(entry.id)
    if (!button) continue
    button.addEventListener('click', () => toggleAppMenu(entry.id))
    button.addEventListener('mouseenter', () => {
      // 菜单栏手感：面板开着时划过另一个模块按钮，直接换到那一栏
      if (openModule && openModule !== entry.id) toggleAppMenu(entry.id)
    })
  }
}
