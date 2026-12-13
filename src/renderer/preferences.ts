// ColaMD CT：偏好设置弹窗。
//
// 完整版：左侧分栏导航（编辑器 / Markdown / 图片 / 表格 / 快捷键），
// 右侧是当前分区的表单。两类保存语义——
//   即时生效：Markdown 方言、表格、编辑器里的视图项（改一下立刻看得见，
//             经 settings:update → 主进程广播 settings:changed → 应用）
//   显式保存：图床凭据与快捷键改绑（敲到一半不能半截生效），底部 保存/取消。
// 骨架沿用编辑器字体弹窗（font-settings.ts）的 math-modal 体系，配色全部走主题变量。

import {
  EDITOR_COMMANDS, acceleratorFromEvent, canonicalKey, displayAccelerator, isValidAccelerator, mergeAccelerators,
  type EditorCommandSpec,
} from '../shared/commands'
import type { AppSettings, ImageSettings, MarkdownDialectSettings, TableSettings } from '../shared/settings-types'
import {
  EDITOR_FONT_CHANGE_EVENT,
  FONT_SIZE_MAX,
  FONT_SIZE_MIN,
  FONT_SIZE_STEP,
  VALID_FONT_WEIGHTS,
  formatFontWeightLabel,
  getEffectiveEditorFontSize,
  loadSavedEditorFont,
  resetEditorTypography,
  showFontSettingsModal,
  updateEditorFontPrefs,
} from './editor/font-settings'
import { applyKeybindings } from './editor/keymap-config'
import { isChinese } from './ui-language'

type Section = 'editor' | 'markdown' | 'image' | 'table' | 'keys'

export async function showPreferences(): Promise<void> {
  const settings = await window.electronAPI?.getSettings()
  if (!settings) return

  // 显式保存的工作副本：图床 + 快捷键（改绑）
  const image: ImageSettings = structuredClone(settings.image)
  const overrides = new Map<string, string>(Object.entries(structuredClone(settings.keybindings)))
  // 即时生效工作副本：方言 + 表格（toggle 一下就 settings:update）
  const markdown: MarkdownDialectSettings = { ...settings.markdown }
  const table: TableSettings = { ...settings.table }
  let active: Section = 'editor'

  const zh = isChinese()
  const t = {
    title: zh ? '偏好设置' : 'Preferences',
    sections: {
      editor: zh ? '编辑器' : 'Editor',
      markdown: 'Markdown',
      image: zh ? '图片' : 'Images',
      table: zh ? '表格' : 'Tables',
      keys: zh ? '快捷键' : 'Shortcuts',
    },
    // 编辑器
    language: zh ? '界面语言' : 'Language',
    panelSide: zh ? '文件面板位置' : 'File panel position',
    left: zh ? '左侧' : 'Left',
    right: zh ? '右侧' : 'Right',
    pageWidth: zh ? '正文宽度' : 'Text width',
    narrow: zh ? '窄' : 'Narrow',
    standard: zh ? '标准' : 'Standard',
    wide: zh ? '宽' : 'Wide',
    // 字体排版
    typography: zh ? '字体大小与粗细' : 'Font size & weight',
    typographyHint: zh ? '拖动即时生效，默认仅作用于编辑器正文与源码区' : 'Applies instantly; by default affects editor prose & source view only',
    fontSize: zh ? '字体大小' : 'Font size',
    fontWeight: zh ? '字体粗细' : 'Font weight',
    fontWeightHint: zh
      ? '仅保留 300 细体 / 400 常规 / 500 中等三档合法正文字重，确保标题与加粗始终清晰醒目。'
      : 'Restricted to valid body weights (300 Light / 400 Regular / 500 Medium) so headings and bold stay distinct.',
    applyFontToUi: zh ? '同步应用到界面文字' : 'Also apply to UI text',
    applyFontToUiHint: zh
      ? '勾选后连带顶栏标签、文件面板、大纲等界面文字一起调整；不勾选则只调编辑器正文与源码区。'
      : 'When enabled, also adjusts titlebar tabs, file panel, outline, and other UI text.',
    defaultTag: zh ? '默认' : 'Default',
    resetTypography: zh ? '恢复默认字号与字重' : 'Reset size & weight',
    chooseFontFamily: zh ? '选择字体族…' : 'Choose font family…',
    // 启动行为（v2.7.25 三选项）
    startupMode: zh ? '启动时' : 'On launch',
    startupBlank: zh ? '新建文件' : 'New blank file',
    startupRestore: zh ? '打开上次会话的所有文件' : 'Reopen tabs from last session',
    startupWelcome: zh ? '显示欢迎界面' : 'Show welcome screen',
    viewHint: zh ? '视图类设置即时生效' : 'View settings apply instantly',
    // Markdown
    looseEmphasis: zh ? '宽松强调（中文标点友好）' : 'Loose emphasis (CJK punctuation)',
    looseHint: zh ? '严格 CommonMark 会把 `**加粗**。`、`（**粗**）` 判成普通文字（全角标点挡住闭合）。开启后补画这类被拒掉的加粗、斜体、删除线；空格侧仍从严。' : 'Strict CommonMark rejects emphasis adjacent to punctuation. On = render it anyway.',
    inlineMath: zh ? '行内公式 $…$' : 'Inline math $…$',
    inlineMathHint: zh ? '关闭后 `$` 是普通字符；块级 `$$…$$` 不受影响。' : 'Off = literal `$`; block `$$…$$` unaffected.',
    highlight: zh ? '高亮 ==文字==' : 'Highlight ==text==',
    markdownHint: zh ? '改动即时生效并写入本机设置' : 'Applies instantly and is saved locally',
    // 图片（沿用原文案）
    behavior: zh ? '插入图片时（粘贴 / 拖拽）' : 'When inserting images (paste / drop)',
    ask: zh ? '每次询问' : 'Ask every time',
    upload: zh ? '上传到图床' : 'Upload to image host',
    copy: zh ? '复制到文档目录' : 'Copy to document folder',
    reference: zh ? '保留原路径' : 'Keep original path',
    provider: zh ? '图床服务' : 'Image host',
    copyDir: zh ? '复制目录（相对文档）' : 'Copy folder (relative to doc)',
    namePattern: zh ? '文件名模板' : 'File name pattern',
    patternHint: zh ? '可用变量：{name} 原名 · {hash} 内容哈希 · {date} 日期' : 'Variables: {name} · {hash} · {date}',
    picgoUrl: 'PicGo Server URL',
    githubToken: 'GitHub Token',
    githubOwner: 'GitHub Owner',
    githubRepo: 'GitHub Repo',
    githubBranch: zh ? '分支' : 'Branch',
    githubPath: zh ? '仓库内目录' : 'Repo folder',
    jsDelivr: zh ? '改用 jsDelivr CDN（仓库须公开）' : 'Use jsDelivr CDN (public repo)',
    smmsToken: 'SM.MS API Token',
    customUrl: zh ? '上传地址' : 'Upload URL',
    customField: zh ? '文件字段名' : 'File field name',
    customHeaders: zh ? '额外请求头（JSON）' : 'Extra headers (JSON)',
    customRespPath: zh ? '响应 URL 路径（如 data.url，留空自动猜）' : 'Response URL path (e.g. data.url; empty = auto)',
    imageHint: zh ? '「上传」用到的服务；凭据只存本机' : 'Used by Upload; credentials stay local',
    // 表格
    rememberWidths: zh ? '记住表格列宽与显示样式' : 'Remember table column widths & display',
    widthsHint: zh ? '列宽、行高、表宽与显示样式按文档存放在本机，不写入 md 文件。关闭后恢复默认排版。' : 'Widths, row heights, and display styles are stored locally per document, never inside the .md file.',
    defaultDensity: zh ? '默认表格显示密度' : 'Default table density',
    densityCompact: zh ? '紧凑' : 'Compact',
    densityNormal: zh ? '标准' : 'Normal',
    densityRelaxed: zh ? '宽松' : 'Relaxed',
    tableHint: zh ? '改动即时生效（仅软件内渲染，不改变源码）' : 'Applies instantly (view-only, does not change Markdown)',
    // 快捷键
    keysHint: zh ? '点击按键重新绑定；Backspace 解绑；Esc 取消' : 'Click a binding to rebind; Backspace unbinds; Esc cancels',
    unbound: zh ? '未绑定' : 'none',
    resetAll: zh ? '全部恢复默认' : 'Reset all',
    cancel: zh ? '取消' : 'Cancel',
    save: zh ? '保存图片与快捷键' : 'Save images & shortcuts',
  }

  const overlay = document.createElement('div')
  overlay.className = 'math-modal-overlay'
  const modal = document.createElement('div')
  modal.className = 'math-modal colamd-pref-modal colamd-pref-full'

  const header = document.createElement('h3')
  header.textContent = t.title

  // ── 布局：侧边导航 + 内容区 ──
  const layout = document.createElement('div')
  layout.className = 'colamd-pref-layout'
  const nav = document.createElement('nav')
  nav.className = 'colamd-pref-nav'
  const content = document.createElement('div')
  content.className = 'colamd-pref-content'

  const panes: Record<Section, HTMLDivElement> = {
    editor: document.createElement('div'),
    markdown: document.createElement('div'),
    image: document.createElement('div'),
    table: document.createElement('div'),
    keys: document.createElement('div'),
  }
  for (const [key, pane] of Object.entries(panes)) {
    pane.className = 'colamd-pref-pane'
    content.appendChild(pane)
  }

  const navButtons = new Map<Section, HTMLButtonElement>()
  for (const key of ['editor', 'markdown', 'image', 'table', 'keys'] as Section[]) {
    const item = document.createElement('button')
    item.type = 'button'
    item.className = 'colamd-pref-nav-item'
    item.textContent = t.sections[key]
    item.addEventListener('click', () => activate(key))
    nav.appendChild(item)
    navButtons.set(key, item)
  }
  function activate(section: Section): void {
    active = section
    for (const [key, pane] of Object.entries(panes)) {
      pane.style.display = key === section ? 'flex' : 'none'
    }
    navButtons.forEach((button, key) => button.classList.toggle('active', key === section))
  }

  layout.append(nav, content)

  // ── 通用小部件 ──
  const sectionCard = (parent: HTMLElement, title: string, hint?: string): HTMLDivElement => {
    const card = document.createElement('div')
    card.className = 'colamd-pref-section'
    const head = document.createElement('div')
    head.className = 'colamd-pref-section-title'
    head.textContent = title
    card.appendChild(head)
    if (hint) {
      const hintEl = document.createElement('div')
      hintEl.className = 'colamd-pref-hint'
      hintEl.textContent = hint
      card.appendChild(hintEl)
    }
    const body = document.createElement('div')
    body.className = 'colamd-pref-section-body'
    card.appendChild(body)
    parent.appendChild(card)
    return body
  }
  const rowOf = (parent: HTMLElement, label: string): HTMLDivElement => {
    const wrap = document.createElement('div')
    wrap.className = 'colamd-pref-row'
    const lab = document.createElement('label')
    lab.textContent = label
    wrap.append(lab)
    parent.appendChild(wrap)
    return wrap
  }
  const inputOf = (value: string, placeholder = '', type = 'text'): HTMLInputElement => {
    const el = document.createElement('input')
    el.className = 'colamd-pref-input'
    el.type = type
    el.value = value
    el.placeholder = placeholder
    el.autocomplete = 'off'
    return el
  }
  const selectOf = (options: [string, string][], value: string): HTMLSelectElement => {
    const el = document.createElement('select')
    el.className = 'colamd-pref-select'
    for (const [v, label] of options) {
      const option = document.createElement('option')
      option.value = v
      option.textContent = label
      el.appendChild(option)
    }
    el.value = value
    return el
  }
  /** 开关行：点击即刻 settings:update（主进程广播回来由外壳应用）。 */
  const toggleOf = (parent: HTMLElement, label: string, hint: string, value: boolean, onChange: (next: boolean) => void): void => {
    const row = document.createElement('div')
    row.className = 'colamd-pref-toggle'
    const text = document.createElement('div')
    text.className = 'colamd-pref-toggle-text'
    const name = document.createElement('div')
    name.className = 'colamd-pref-toggle-name'
    name.textContent = label
    const hintEl = document.createElement('div')
    hintEl.className = 'colamd-pref-hint'
    hintEl.textContent = hint
    text.append(name, hintEl)
    const box = document.createElement('input')
    box.type = 'checkbox'
    box.checked = value
    box.className = 'colamd-pref-switch'
    box.addEventListener('change', () => onChange(box.checked))
    row.append(text, box)
    parent.appendChild(row)
  }

  // ════════ 分区一：编辑器（视图类，即时生效） ════════
  {
    const body = sectionCard(panes.editor, t.sections.editor, t.viewHint)
    const langRow = rowOf(body, t.language)
    const langSel = selectOf([['zh', '中文'], ['en', 'English']], isChinese() ? 'zh' : 'en')
    langSel.addEventListener('change', () => void window.electronAPI?.setLanguage(langSel.value as 'zh' | 'en'))
    langRow.appendChild(langSel)

    const sideRow = rowOf(body, t.panelSide)
    const sideSel = selectOf([['right', t.right], ['left', t.left]], localStorage.getItem('colamd-panel-side') || 'right')
    sideSel.addEventListener('change', () => void window.electronAPI?.appMenuAction('set-panel-side', sideSel.value))
    sideRow.appendChild(sideSel)

    const widthRow = rowOf(body, t.pageWidth)
    const widthSel = selectOf([['narrow', t.narrow], ['standard', t.standard], ['wide', t.wide]], localStorage.getItem('colamd-page-width') || 'standard')
    widthSel.addEventListener('change', () => void window.electronAPI?.appMenuAction('set-page-width', widthSel.value))
    widthRow.appendChild(widthSel)

    // 字体大小与粗细（即时生效，默认仅作用于正文与源码区，可选同步界面文字）
    const typoBody = sectionCard(panes.editor, t.typography, t.typographyHint)

    const sizeRow = document.createElement('div')
    sizeRow.className = 'colamd-slider-row'
    const sizeHead = document.createElement('div')
    sizeHead.className = 'colamd-slider-head'
    const sizeLabel = document.createElement('label')
    sizeLabel.textContent = t.fontSize
    const sizeValue = document.createElement('span')
    sizeValue.className = 'colamd-slider-value'
    const sizeSlider = document.createElement('input')
    sizeSlider.type = 'range'
    sizeSlider.className = 'colamd-slider'
    sizeSlider.min = String(FONT_SIZE_MIN)
    sizeSlider.max = String(FONT_SIZE_MAX)
    sizeSlider.step = String(FONT_SIZE_STEP)
    sizeHead.append(sizeLabel, sizeValue)
    sizeRow.append(sizeHead, sizeSlider)
    typoBody.appendChild(sizeRow)

    const weightRow = rowOf(typoBody, t.fontWeight)
    const weightSel = selectOf(
      [
        ['0', `${t.defaultTag} (${formatFontWeightLabel(400, zh)})`],
        ...VALID_FONT_WEIGHTS.map((w): [string, string] => [String(w), formatFontWeightLabel(w, zh)]),
      ],
      '0',
    )
    weightRow.appendChild(weightSel)
    const weightHint = document.createElement('div')
    weightHint.className = 'colamd-pref-hint'
    weightHint.textContent = t.fontWeightHint
    typoBody.appendChild(weightHint)

    const uiScopeRow = document.createElement('label')
    uiScopeRow.className = 'colamd-pref-toggle'
    const uiScopeText = document.createElement('div')
    uiScopeText.className = 'colamd-pref-toggle-text'
    const uiScopeName = document.createElement('div')
    uiScopeName.className = 'colamd-pref-toggle-name'
    uiScopeName.textContent = t.applyFontToUi
    const uiScopeHint = document.createElement('div')
    uiScopeHint.className = 'colamd-pref-hint'
    uiScopeHint.textContent = t.applyFontToUiHint
    uiScopeText.append(uiScopeName, uiScopeHint)
    const uiScopeBox = document.createElement('input')
    uiScopeBox.type = 'checkbox'
    uiScopeBox.className = 'colamd-pref-switch'
    uiScopeRow.append(uiScopeText, uiScopeBox)
    typoBody.appendChild(uiScopeRow)

    const typoActions = document.createElement('div')
    typoActions.className = 'colamd-pref-inline-actions'
    const resetTypoBtn = document.createElement('button')
    resetTypoBtn.type = 'button'
    resetTypoBtn.className = 'colamd-pref-inline-btn'
    resetTypoBtn.textContent = t.resetTypography
    const openFontBtn = document.createElement('button')
    openFontBtn.type = 'button'
    openFontBtn.className = 'colamd-pref-inline-btn'
    openFontBtn.textContent = t.chooseFontFamily
    typoActions.append(resetTypoBtn, openFontBtn)
    typoBody.appendChild(typoActions)

    const syncTypographyControls = (): void => {
      const saved = loadSavedEditorFont()
      const effSize = getEffectiveEditorFontSize()
      const hasCustomSize = Boolean(saved?.size)
      const savedWeight = saved?.weight ?? 0
      const hasCustomWeight = Boolean(savedWeight)
      const hasApplyToUi = Boolean(saved?.applyToUi)

      sizeSlider.value = String(effSize)
      sizeValue.textContent = hasCustomSize ? `${effSize}px` : `${t.defaultTag} (${effSize}px)`
      weightSel.value = String(savedWeight)
      uiScopeBox.checked = hasApplyToUi
      resetTypoBtn.disabled = !hasCustomSize && !hasCustomWeight && !hasApplyToUi
    }
    syncTypographyControls()

    sizeSlider.addEventListener('input', () => {
      updateEditorFontPrefs({ size: Number(sizeSlider.value) })
    })
    weightSel.addEventListener('change', () => {
      updateEditorFontPrefs({ weight: Number(weightSel.value) })
    })
    uiScopeBox.addEventListener('change', () => {
      updateEditorFontPrefs({ applyToUi: uiScopeBox.checked })
    })
    resetTypoBtn.addEventListener('click', () => {
      resetEditorTypography()
    })
    openFontBtn.addEventListener('click', () => {
      showFontSettingsModal()
    })

    const onFontChange = (): void => {
      if (!overlay.isConnected) {
        window.removeEventListener(EDITOR_FONT_CHANGE_EVENT, onFontChange)
        return
      }
      syncTypographyControls()
    }
    window.addEventListener(EDITOR_FONT_CHANGE_EVENT, onFontChange)

    // 启动行为三选项（v2.7.25）：新建文件 / 打开上次会话的所有文件 / 显示欢迎界面，
    // 即时生效（走 set-startup-mode，住 recent.json）。老的布尔开关就此退役。
    const startupBody = sectionCard(panes.editor, zh ? '启动' : 'Startup')
    const startupRow = rowOf(startupBody, t.startupMode)
    const mountStartupSelect = (mode: string): void => {
      const startupSel = selectOf([
        ['blank', t.startupBlank],
        ['restore', t.startupRestore],
        ['welcome', t.startupWelcome],
      ], mode)
      startupSel.addEventListener('change', () => {
        void window.electronAPI?.setStartupMode(startupSel.value as 'blank' | 'restore' | 'welcome')
      })
      startupRow.appendChild(startupSel)
    }
    const mode = await window.electronAPI?.getStartupMode()
    mountStartupSelect(mode ?? 'blank')
  }

  // ════════ 分区二：Markdown 方言（即时生效） ════════
  {
    const body = sectionCard(panes.markdown, t.sections.markdown, t.markdownHint)
    const persist = () => void window.electronAPI?.updateSettings({ markdown: { ...markdown } })
    toggleOf(body, t.looseEmphasis, t.looseHint, markdown.looseEmphasis, (next) => { markdown.looseEmphasis = next; persist() })
    toggleOf(body, t.inlineMath, t.inlineMathHint, markdown.inlineMath, (next) => { markdown.inlineMath = next; persist() })
    toggleOf(body, t.highlight, '', markdown.highlight, (next) => { markdown.highlight = next; persist() })
  }

  // ════════ 分区三：图片（显式保存） ════════
  const providerFields = document.createElement('div')
  {
    const behaviorBody = sectionCard(panes.image, t.behavior)
    const behaviorRow = rowOf(behaviorBody, t.behavior)
    const behaviorSel = selectOf(
      [['ask', t.ask], ['upload', t.upload], ['copy', t.copy], ['reference', t.reference]] as [string, string][],
      image.insertBehavior,
    )
    behaviorSel.addEventListener('change', () => { image.insertBehavior = behaviorSel.value as ImageSettings['insertBehavior'] })
    behaviorRow.appendChild(behaviorSel)

    const providerBody = sectionCard(panes.image, t.sections.image, t.imageHint)
    const providerRow = rowOf(providerBody, t.provider)
    const providerSel = selectOf(
      [['picgo', 'PicGo'], ['github', 'GitHub'], ['smms', 'SM.MS'], ['custom', zh ? '自定义' : 'Custom']] as [string, string][],
      image.uploadProvider,
    )
    providerSel.addEventListener('change', () => { image.uploadProvider = providerSel.value as ImageSettings['uploadProvider']; renderProviderFields() })
    providerRow.appendChild(providerSel)
    providerFields.style.display = 'flex'
    providerFields.style.flexDirection = 'column'
    providerFields.style.gap = '12px'
    providerBody.appendChild(providerFields)

    function renderProviderFields(): void {
      providerFields.replaceChildren()
      const provider = image.uploadProvider
      if (provider === 'picgo') {
        const r = rowOf(providerFields, t.picgoUrl)
        const el = inputOf(image.picgo.url, 'http://127.0.0.1:36677/upload')
        el.addEventListener('input', () => { image.picgo.url = el.value })
        r.appendChild(el)
      } else if (provider === 'github') {
        const token = inputOf(image.github.token, 'ghp_… / github_pat_…', 'password')
        token.addEventListener('input', () => { image.github.token = token.value })
        const owner = inputOf(image.github.owner)
        owner.addEventListener('input', () => { image.github.owner = owner.value })
        const repo = inputOf(image.github.repo)
        repo.addEventListener('input', () => { image.github.repo = repo.value })
        const branch = inputOf(image.github.branch, 'main')
        branch.addEventListener('input', () => { image.github.branch = branch.value })
        const path = inputOf(image.github.path, 'images')
        path.addEventListener('input', () => { image.github.path = path.value })
        const cdnRow = document.createElement('label')
        cdnRow.className = 'colamd-pref-toggle'
        const cdnText = document.createElement('div')
        cdnText.className = 'colamd-pref-toggle-name'
        cdnText.textContent = t.jsDelivr
        const cdn = document.createElement('input')
        cdn.type = 'checkbox'
        cdn.className = 'colamd-pref-switch'
        cdn.checked = image.github.useJsDelivr
        cdn.addEventListener('change', () => { image.github.useJsDelivr = cdn.checked })
        cdnRow.append(cdnText, cdn)
        for (const [label, el] of [[t.githubToken, token], [t.githubOwner, owner], [t.githubRepo, repo], [t.githubBranch, branch], [t.githubPath, path]] as const) {
          rowOf(providerFields, label).appendChild(el)
        }
        providerFields.appendChild(cdnRow)
      } else if (provider === 'smms') {
        const r = rowOf(providerFields, t.smmsToken)
        const el = inputOf(image.smms.token, '', 'password')
        el.addEventListener('input', () => { image.smms.token = el.value })
        r.appendChild(el)
      } else {
        const url = inputOf(image.custom.url, 'https://…')
        url.addEventListener('input', () => { image.custom.url = url.value })
        const field = inputOf(image.custom.fieldName, 'image')
        field.addEventListener('input', () => { image.custom.fieldName = field.value })
        const headers = inputOf(JSON.stringify(image.custom.headers ?? {}), '{"Authorization": "…"}')
        headers.dataset.role = 'headers'
        const respPath = inputOf(image.custom.responsePath, 'data.url')
        respPath.addEventListener('input', () => { image.custom.responsePath = respPath.value })
        for (const [label, el] of [[t.customUrl, url], [t.customField, field], [t.customHeaders, headers], [t.customRespPath, respPath]] as const) {
          rowOf(providerFields, label).appendChild(el)
        }
      }
    }
    renderProviderFields()

    const localBody = sectionCard(panes.image, zh ? '本地副本与命名' : 'Local copies & naming')
    const copyDirRow = rowOf(localBody, t.copyDir)
    const copyDirInput = inputOf(image.copyDir, 'assets')
    copyDirInput.addEventListener('input', () => { image.copyDir = copyDirInput.value })
    copyDirRow.appendChild(copyDirInput)
    const patternRow = rowOf(localBody, t.namePattern)
    const patternInput = inputOf(image.namePattern, '{name}-{hash}')
    patternInput.addEventListener('input', () => { image.namePattern = patternInput.value })
    const patternHint = document.createElement('div')
    patternHint.className = 'colamd-pref-hint'
    patternHint.textContent = t.patternHint
    patternRow.append(patternInput, patternHint)

    const displayBody = sectionCard(
      panes.image,
      zh ? '显示与主题适配（默认）' : 'Display & Theme Adaptation (Default)',
      zh ? '仅影响渲染显示，不改动 Markdown 文件内容；单张图片可点击单独设置。' : 'Affects rendering only without modifying .md bytes; click any image to override.',
    )
    const applyDisplayPatch = (patch: Partial<ImageSettings>): void => {
      Object.assign(image, patch)
      void window.electronAPI?.updateSettings({ image: { ...patch } })
    }
    const defaultAlignRow = rowOf(displayBody, zh ? '默认对齐方式' : 'Default alignment')
    const defaultAlignSel = selectOf(
      [['left', zh ? '左对齐' : 'Left'], ['center', zh ? '居中' : 'Center'], ['right', zh ? '右对齐' : 'Right']],
      image.defaultAlign ?? 'left',
    )
    defaultAlignSel.addEventListener('change', () => {
      applyDisplayPatch({ defaultAlign: defaultAlignSel.value as ImageSettings['defaultAlign'] })
    })
    defaultAlignRow.appendChild(defaultAlignSel)

    // 默认缩放大小（10%–1000%，滑块与可编辑数字框双向联动，即时预览并写入设置）
    const defaultScaleRow = document.createElement('div')
    defaultScaleRow.className = 'colamd-slider-row'
    const defaultScaleHead = document.createElement('div')
    defaultScaleHead.className = 'colamd-slider-head'
    const defaultScaleLabel = document.createElement('label')
    defaultScaleLabel.textContent = zh ? '默认缩放大小' : 'Default scale'
    const initialScale = typeof image.defaultScale === 'number' && Number.isFinite(image.defaultScale)
      ? Math.min(1000, Math.max(10, Math.round(image.defaultScale)))
      : 100
    const scaleInputWrap = document.createElement('span')
    scaleInputWrap.className = 'colamd-pref-scale-input-wrap'
    const defaultScaleInput = document.createElement('input')
    defaultScaleInput.type = 'number'
    defaultScaleInput.min = '10'
    defaultScaleInput.max = '1000'
    defaultScaleInput.step = '1'
    defaultScaleInput.className = 'colamd-pref-input colamd-pref-scale-input'
    defaultScaleInput.dataset.role = 'default-image-scale-input'
    defaultScaleInput.setAttribute('aria-label', zh ? '默认缩放大小百分比' : 'Default image scale percent')
    defaultScaleInput.value = String(initialScale)
    const scaleUnit = document.createElement('span')
    scaleUnit.textContent = '%'
    const defaultScaleReset = document.createElement('button')
    defaultScaleReset.type = 'button'
    defaultScaleReset.className = 'colamd-pref-inline-btn'
    defaultScaleReset.dataset.role = 'default-image-scale-reset'
    defaultScaleReset.textContent = zh ? '恢复默认' : 'Reset'
    defaultScaleReset.disabled = initialScale === 100
    scaleInputWrap.append(defaultScaleInput, scaleUnit, defaultScaleReset)
    defaultScaleHead.append(defaultScaleLabel, scaleInputWrap)

    const defaultScaleControls = document.createElement('div')
    defaultScaleControls.className = 'colamd-pref-scale-controls'
    const defaultScaleSlider = document.createElement('input')
    defaultScaleSlider.type = 'range'
    defaultScaleSlider.className = 'colamd-slider'
    defaultScaleSlider.dataset.role = 'default-image-scale-slider'
    defaultScaleSlider.min = '10'
    defaultScaleSlider.max = '200'
    defaultScaleSlider.step = '1'
    defaultScaleSlider.value = String(Math.min(200, initialScale))
    defaultScaleSlider.setAttribute('aria-label', zh ? '默认缩放大小滑块' : 'Default image scale slider')
    defaultScaleControls.appendChild(defaultScaleSlider)
    const defaultScaleHint = document.createElement('div')
    defaultScaleHint.className = 'colamd-pref-hint'
    defaultScaleHint.textContent = zh
      ? '仅作用于未单独设置宽度的图片（100% 为原始/自动大小，支持输入 10–1000%）。'
      : 'Applies only to images without explicit width (100% = auto/original, accepts 10–1000%).'
    defaultScaleRow.append(defaultScaleHead, defaultScaleControls, defaultScaleHint)
    displayBody.appendChild(defaultScaleRow)

    const previewDefaultScale = (val: number): void => {
      if (val === 100) {
        document.documentElement.style.removeProperty('--colamd-img-default-scale')
        document.body.classList.remove('colamd-img-has-default-scale', 'colamd-img-default-oversize')
      } else {
        document.documentElement.style.setProperty('--colamd-img-default-scale', `${val}%`)
        document.body.classList.add('colamd-img-has-default-scale')
        document.body.classList.toggle('colamd-img-default-oversize', val > 100)
      }
      defaultScaleReset.disabled = val === 100
    }
    const commitDefaultScale = (raw: number): void => {
      const val = Number.isFinite(raw) ? Math.min(1000, Math.max(10, Math.round(raw))) : 100
      defaultScaleInput.value = String(val)
      defaultScaleSlider.value = String(Math.min(200, val))
      previewDefaultScale(val)
      applyDisplayPatch({ defaultScale: val })
    }
    defaultScaleSlider.addEventListener('input', () => {
      const val = Math.min(1000, Math.max(10, Math.round(Number(defaultScaleSlider.value))))
      defaultScaleInput.value = String(val)
      previewDefaultScale(val)
    })
    defaultScaleSlider.addEventListener('change', () => {
      commitDefaultScale(Number(defaultScaleSlider.value))
    })
    defaultScaleInput.addEventListener('input', () => {
      const parsed = Number.parseFloat(defaultScaleInput.value)
      if (!Number.isFinite(parsed) || parsed < 10 || parsed > 1000) return
      const val = Math.round(parsed)
      defaultScaleSlider.value = String(Math.min(200, val))
      previewDefaultScale(val)
    })
    defaultScaleInput.addEventListener('change', () => {
      commitDefaultScale(Number.parseFloat(defaultScaleInput.value))
    })
    defaultScaleInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault()
        commitDefaultScale(Number.parseFloat(defaultScaleInput.value))
      }
    })
    defaultScaleReset.addEventListener('click', () => commitDefaultScale(100))

    const defaultOpacityRow = document.createElement('div')
    defaultOpacityRow.className = 'colamd-slider-row'
    const defaultOpacityHead = document.createElement('div')
    defaultOpacityHead.className = 'colamd-slider-head'
    const defaultOpacityLabel = document.createElement('label')
    defaultOpacityLabel.textContent = zh ? '默认透明度' : 'Default opacity'
    const defaultOpacityValue = document.createElement('span')
    defaultOpacityValue.className = 'colamd-slider-value'
    const initialOpacity = Math.min(100, Math.max(40, Math.round(image.defaultOpacity ?? 100)))
    defaultOpacityValue.textContent = `${initialOpacity}%`
    defaultOpacityHead.append(defaultOpacityLabel, defaultOpacityValue)
    const defaultOpacitySlider = document.createElement('input')
    defaultOpacitySlider.type = 'range'
    defaultOpacitySlider.className = 'colamd-slider'
    defaultOpacitySlider.min = '40'
    defaultOpacitySlider.max = '100'
    defaultOpacitySlider.step = '1'
    defaultOpacitySlider.value = String(initialOpacity)
    defaultOpacitySlider.addEventListener('input', () => {
      const val = Math.min(100, Math.max(40, Math.round(Number(defaultOpacitySlider.value))))
      defaultOpacityValue.textContent = `${val}%`
      document.documentElement.style.setProperty('--colamd-img-default-opacity', String(val >= 100 ? 1 : Number((val / 100).toFixed(2))))
    })
    defaultOpacitySlider.addEventListener('change', () => {
      const val = Math.min(100, Math.max(40, Math.round(Number(defaultOpacitySlider.value))))
      applyDisplayPatch({ defaultOpacity: val })
    })
    defaultOpacityRow.append(defaultOpacityHead, defaultOpacitySlider)
    displayBody.appendChild(defaultOpacityRow)

    toggleOf(
      displayBody,
      zh ? '浅色/羊皮纸主题自动白底融合' : 'Blend white background on light themes',
      zh ? '启用正片叠底（multiply）使白底示意图融入纸色背景；切到深色主题时自动停用。' : 'Uses multiply blend on light/sepia themes; automatically disabled in dark themes.',
      Boolean(image.blendLightBackground),
      (next) => applyDisplayPatch({ blendLightBackground: next }),
    )
  }

  // ════════ 分区四：表格（即时生效） ════════
  {
    const body = sectionCard(panes.table, t.sections.table, t.tableHint)
    const persist = () => void window.electronAPI?.updateSettings({ table: { ...table } })
    toggleOf(body, t.rememberWidths, t.widthsHint, table.rememberWidths, (next) => { table.rememberWidths = next; persist() })
    const densityRow = rowOf(body, t.defaultDensity)
    const densitySel = selectOf(
      [
        ['compact', t.densityCompact],
        ['normal', t.densityNormal],
        ['relaxed', t.densityRelaxed],
      ],
      table.defaultDensity ?? 'normal',
    )
    densitySel.addEventListener('change', () => {
      const val = densitySel.value
      table.defaultDensity = val === 'compact' || val === 'relaxed' ? val : 'normal'
      persist()
    })
    densityRow.appendChild(densitySel)
  }

  // ════════ 分区五：快捷键（显式保存） ════════
  {
    const body = sectionCard(panes.keys, t.sections.keys === 'Markdown' ? 'Shortcuts' : t.sections.keys, t.keysHint)
    const keysList = document.createElement('div')
    keysList.className = 'colamd-pref-keys'
    body.appendChild(keysList)

    const GROUP_LABELS: Record<string, string> = {
      inline: zh ? '行内格式' : 'Inline',
      heading: zh ? '标题' : 'Headings',
      list: zh ? '列表' : 'Lists',
      block: zh ? '块级' : 'Blocks',
      insert: zh ? '插入' : 'Insert',
    }
    const GROUP_ORDER = ['inline', 'heading', 'list', 'block', 'insert'] as const

    const bindingButtons = new Map<string, HTMLButtonElement>()
    let capturingId: string | null = null
    /** 「需含修饰键」提示的复原计时器。 */
    let captureHintTimer: ReturnType<typeof setTimeout> | null = null

    const effective = (): Record<string, string> => {
      const merged: Record<string, string> = {}
      for (const command of EDITOR_COMMANDS) merged[command.id] = command.accelerator
      for (const [id, value] of overrides) if (value !== undefined) merged[id] = value
      return merged
    }
    // 写给人看的写法与标题栏模块菜单同源（displayAccelerator）：两处看到的永远是同一个键；
    // macOS 上 CmdOrCtrl 写成 Cmd（darwin 位此前没人传，mac 一直显示 Ctrl）
    const isDarwin = /^Mac/i.test(navigator.platform)
    const displayOf = (command: EditorCommandSpec): string => {
      const value = overrides.has(command.id) ? overrides.get(command.id) as string : command.accelerator
      return value === '' ? t.unbound : displayAccelerator(value, isDarwin)
    }
    const markConflicts = (): void => {
      const current = effective()
      const seen = new Map<string, number>()
      for (const value of Object.values(current)) {
        if (!value) continue
        // 按归一后的键比（`Shift+Alt+C` 与 `Alt+Shift+C`、`Ctrl+Shift+^` 与 `Ctrl+Shift+6` 是同一个键）
        const key = canonicalKey(value)
        seen.set(key, (seen.get(key) ?? 0) + 1)
      }
      for (const [id, button] of bindingButtons) {
        button.classList.toggle('conflict', !!current[id] && (seen.get(canonicalKey(current[id])) ?? 0) > 1)
        button.classList.toggle('capturing', capturingId === id)
      }
    }

    const renderKeys = (): void => {
      keysList.replaceChildren()
      bindingButtons.clear()
      for (const group of GROUP_ORDER) {
        const groupLabel = document.createElement('div')
        groupLabel.className = 'colamd-pref-key-group'
        groupLabel.textContent = GROUP_LABELS[group]
        keysList.appendChild(groupLabel)
        for (const command of EDITOR_COMMANDS) {
          if (command.group !== group) continue
          const keyRow = document.createElement('div')
          keyRow.className = 'colamd-pref-key-row'
          const name = document.createElement('span')
          name.className = 'colamd-pref-key-name'
          name.textContent = zh ? command.zh : command.en
          const binding = document.createElement('button')
          binding.className = 'colamd-pref-key-binding'
          binding.textContent = displayOf(command)
          binding.addEventListener('click', () => {
            capturingId = command.id
            binding.textContent = zh ? '按下新组合…' : 'Press keys…'
            markConflicts()
          })
          bindingButtons.set(command.id, binding)
          const reset = document.createElement('button')
          reset.className = 'colamd-pref-key-reset'
          reset.textContent = '↺'
          reset.title = zh ? '恢复默认' : 'Reset'
          reset.addEventListener('click', () => {
            overrides.delete(command.id)
            binding.textContent = displayOf(command)
            markConflicts()
          })
          keyRow.append(name, binding, reset)
          keysList.appendChild(keyRow)
        }
      }
      markConflicts()
    }

    // 捕获键在 modal 上监听；先按下的修饰键不是组合本身，等真正的键位到达再判定
    modal.addEventListener('keydown', (event) => {
      if (!capturingId) return
      if (['Alt', 'Control', 'Shift', 'Meta', 'AltGraph'].includes(event.key)) {
        event.preventDefault()
        event.stopPropagation()
        return
      }
      const button = bindingButtons.get(capturingId)
      const id = capturingId
      capturingId = null
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
      } else if (event.key === 'Backspace' || event.key === 'Delete') {
        event.preventDefault()
        event.stopPropagation()
        overrides.set(id, '')
      } else {
        // 完整的组合键（修饰键 + 物理键），与按键层匹配用的形式同源（shared/commands）
        const accelerator = acceleratorFromEvent(event)
        if (!accelerator || !isValidAccelerator(accelerator)) {
          event.preventDefault()
          event.stopPropagation()
          // 这次没按对：提示一下，继续等下一个组合。以前这里直接结束捕获，按钮上就一直
          // 留着那句提示，原来的键位也看不见了。
          capturingId = id
          if (button) {
            button.textContent = zh ? '需含 Ctrl/Cmd 或 Alt 修饰' : 'Needs Ctrl/Cmd or Alt'
            if (captureHintTimer) clearTimeout(captureHintTimer)
            captureHintTimer = setTimeout(() => {
              captureHintTimer = null
              if (capturingId === id && button.isConnected) button.textContent = zh ? '按下新组合…' : 'Press keys…'
            }, 1200)
          }
          markConflicts()
          return
        }
        event.preventDefault()
        event.stopPropagation()
        overrides.set(id, accelerator)
      }
      if (button) button.textContent = displayOf(EDITOR_COMMANDS.find((command) => command.id === id) as EditorCommandSpec)
      markConflicts()
    })
    renderKeys()

    const resetAll = document.createElement('button')
    resetAll.type = 'button'
    resetAll.className = 'math-modal-btn cancel'
    resetAll.textContent = t.resetAll
    resetAll.style.alignSelf = 'flex-start'
    resetAll.addEventListener('click', () => {
      overrides.clear()
      renderKeys()
    })
    panes.keys.appendChild(resetAll)
  }

  // ── 底部：保存（图床字段 + 快捷键）与取消 ──
  const footer = document.createElement('div')
  footer.className = 'colamd-pref-footer'
  const note = document.createElement('span')
  note.className = 'colamd-pref-hint'
  note.textContent = zh ? '方言 / 表格 / 视图项已即时保存；此处保存图床与快捷键' : 'Dialect & view applied instantly; this saves images & shortcuts'
  const footerRight = document.createElement('div')
  footerRight.className = 'math-modal-footer'
  const cancel = document.createElement('button')
  cancel.className = 'math-modal-btn cancel'
  cancel.textContent = t.cancel
  cancel.addEventListener('click', () => overlay.remove())
  const save = document.createElement('button')
  save.className = 'math-modal-btn save'
  save.textContent = t.save
  save.addEventListener('click', () => {
    const scaleEl = panes.image.querySelector<HTMLInputElement>('input[data-role="default-image-scale-input"]')
    if (scaleEl) {
      const parsed = Number.parseFloat(scaleEl.value)
      if (Number.isFinite(parsed)) {
        image.defaultScale = Math.min(1000, Math.max(10, Math.round(parsed)))
      }
    }
    const headersInput = providerFields.querySelector<HTMLInputElement>('input[data-role="headers"]')
    if (headersInput) {
      try {
        image.custom.headers = JSON.parse(headersInput.value || '{}')
      } catch {
        image.custom.headers = settings.image.custom.headers
      }
    }
    const keybindings: Record<string, string> = {}
    for (const command of EDITOR_COMMANDS) {
      if (!overrides.has(command.id)) continue
      const value = overrides.get(command.id) as string
      if (value === command.accelerator) continue
      keybindings[command.id] = value
    }
    overlay.remove()
    void window.electronAPI?.updateSettings({ image, keybindings }).then((next) => {
      // 与按键层的启动路径同一个合并函数（带合法性校验），主进程重搭原生菜单用的也是这一份
      applyKeybindings(mergeAccelerators(next.keybindings))
    })
  })
  footerRight.append(cancel, save)
  footer.append(note, footerRight)

  overlay.addEventListener('mousedown', (event) => {
    if (event.target === overlay) overlay.remove()
  })

  activate('editor')
  modal.append(header, layout, footer)
  overlay.appendChild(modal)
  document.body.appendChild(overlay)
}
