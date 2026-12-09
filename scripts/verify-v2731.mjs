// ColaMD CT v2.7.31 专项验收：
//   1. 图片默认缩放大小可在偏好设置中编辑与保存（不改 .md 原文、不覆盖显式宽度图片）
//   2. 大纲内的 LaTeX 公式与行内格式（加粗 / 行内代码 / 高亮 / 上下标 / 链接文字）正常渲染
//   3. 表格内加粗等格式点击进入编辑时暂时显形 Markdown 原文标记，可改标记、未改点走恢复干净渲染
//
// 用法: npm run build && npm run verify:v2731
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { launchApp, reporter, sleep, VIEW } from './ct-harness.mjs'

const report = reporter('v2.7.31 修复专项验收')
const app = await launchApp('ct-v2731')
const { ev, doc, setDoc, select, click, center, type } = app

const zlib = await import('node:zlib')
const pngOf = (w, h, [r, g, b]) => {
  const raw = Buffer.alloc((w * 3 + 1) * h)
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const at = y * (w * 3 + 1) + 1 + x * 3
      raw[at] = r
      raw[at + 1] = g
      raw[at + 2] = b
    }
  }
  const chunk = (kind, data) => {
    const len = Buffer.alloc(4)
    len.writeUInt32BE(data.length)
    const body = Buffer.concat([Buffer.from(kind), data])
    const crc = Buffer.alloc(4)
    crc.writeUInt32BE(zlib.crc32(body) >>> 0)
    return Buffer.concat([len, body, crc])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(w, 0)
  ihdr.writeUInt32BE(h, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))])
}
const PNG = pngOf(200, 120, [60, 120, 200])

mkdirSync(join(app.WORK, 'img'), { recursive: true })
writeFileSync(join(app.WORK, 'img', 'sample.png'), PNG)

try {
  // ═══════════════════════════════════════════════════════════════════════════
  // 一、Bug 6：图片默认缩放大小在设置中编辑并保存
  // ═══════════════════════════════════════════════════════════════════════════
  console.log('一、图片默认缩放大小设置')
  const imgDoc = [
    '![默认缩放图](img/sample.png)',
    '',
    '<img src="img/sample.png" alt="固定像素" width="120">',
    '',
    '<img src="img/sample.png" alt="固定比例" width="50%">',
    '',
    '尾行',
  ].join('\n')
  await setDoc(imgDoc)
  await select(imgDoc.length - 1)
  await sleep(600)

  const beforeWidths = JSON.parse(await ev(`JSON.stringify([...document.querySelectorAll('#editor .cm-md-image img')].map((img) => Math.round(img.getBoundingClientRect().width)))`))

  // 打开偏好设置 → 切换到「图片」标签
  const openPrefs = async () => {
    await ev(`document.querySelector('#app-menu-btn-more')?.click(); true`)
    await sleep(150)
    await ev(`(() => {
      const row = [...document.querySelectorAll('.colamd-menu-panel .colamd-menu-item')].find((item) => /偏好设置|Preferences/.test(item.textContent || ''));
      row?.click();
      return !!row;
    })()`)
    await sleep(350)
    await ev(`(() => {
      const btn = [...document.querySelectorAll('.colamd-pref-nav-item')].find((b) => /图片|Images/.test(b.textContent || ''));
      btn?.click();
    })()`)
    await sleep(200)
  }
  await openPrefs()

  const hasScaleControls = await ev(`(() => {
    const slider = document.querySelector('input[data-role="default-image-scale-slider"]');
    const input = document.querySelector('input[data-role="default-image-scale-input"]');
    const reset = document.querySelector('button[data-role="default-image-scale-reset"]');
    return Boolean(slider && input && reset && input.value === '100');
  })()`)
  report.check('偏好设置→图片 包含默认缩放大小滑块、数字框与恢复默认按钮（初始 100%）', hasScaleControls)

  // 修改默认缩放为 40% 并保存
  await ev(`(() => {
    const input = document.querySelector('input[data-role="default-image-scale-input"]');
    input.value = '40';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  })()`)
  await sleep(300)
  await ev(`document.querySelector('.colamd-pref-footer .math-modal-btn.save')?.click()`)
  await sleep(350)

  const after40 = await ev(`(async () => {
    const settings = await window.electronAPI.getSettings();
    const content = document.querySelector('#editor .cm-content');
    const cs = getComputedStyle(content);
    const colW = content.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
    const imgs = [...document.querySelectorAll('#editor .cm-md-image img')].map((img) => Math.round(img.getBoundingClientRect().width));
    return { defaultScale: settings.image.defaultScale, colW: Math.round(colW), imgs };
  })()`)
  report.check('设置 defaultScale=40 已持久化保存到 settings.json', after40.defaultScale === 40, JSON.stringify(after40))
  report.check('未指定宽度的图片按 40% 列宽缩放，显式 120px 与 50% 图片保持自身宽度',
    Math.abs(after40.imgs[0] - Math.round(after40.colW * 0.4)) <= 6
    && after40.imgs[1] === 120
    && Math.abs(after40.imgs[2] - Math.round(after40.colW * 0.5)) <= 6,
    JSON.stringify({ beforeWidths, after40 }))
  report.check('修改图片默认缩放不改变 Markdown 源码字节', (await doc()) === imgDoc)

  // 再次打开偏好设置：验证输入框保留 40%，然后点恢复默认回到 100%
  await openPrefs()
  const reopenedVal = await ev(`document.querySelector('input[data-role="default-image-scale-input"]')?.value`)
  report.check('重开偏好设置回显已保存的默认缩放值 40', reopenedVal === '40', `got=${reopenedVal}`)

  await ev(`document.querySelector('button[data-role="default-image-scale-reset"]')?.click()`)
  await sleep(250)
  await ev(`document.querySelector('.colamd-pref-footer .math-modal-btn.save')?.click()`)
  await sleep(300)
  const resetSettings = await ev(`window.electronAPI.getSettings()`)
  report.check('恢复默认后 defaultScale 回到 100 并持久化', resetSettings.image.defaultScale === 100, JSON.stringify(resetSettings.image))

  // ═══════════════════════════════════════════════════════════════════════════
  // 二、Bug 7：大纲内 LaTeX 公式与行内格式渲染
  // ═══════════════════════════════════════════════════════════════════════════
  console.log('二、大纲内 LaTeX 公式与行内格式渲染')
  const outlineDoc = [
    '# 爱因斯坦方程 $E = mc^2$ 与 **重要结论**',
    '',
    '## 勾股定理 \\(a^2 + b^2 = c^2\\) 与 `inlineCode`',
    '',
    '### ==高亮标题== 与 H~2~O 和 [说明文档](https://example.com)',
    '',
    '正文占位。'.repeat(20),
  ].join('\n')
  await setDoc(outlineDoc)
  await select(0)
  await sleep(400)
  if (await ev(`document.getElementById('file-panel').hidden`)) await ev(`document.getElementById('file-toggle-btn').click()`)
  await sleep(250)
  await ev(`document.getElementById('file-panel-outline').click()`)
  await sleep(400)

  const outlineState = JSON.parse(await ev(`(() => {
    const btns = [...document.querySelectorAll('#outline-list button')];
    return JSON.stringify(btns.map((b) => ({
      katex: b.querySelectorAll('.katex').length,
      strong: b.querySelectorAll('strong').length,
      code: b.querySelectorAll('code').length,
      mark: b.querySelectorAll('mark').length,
      sub: b.querySelectorAll('.cm-md-html-sub').length,
      nestedAnchor: b.querySelectorAll('a').length,
      rawDollar: (b.textContent || '').includes('$E = mc^2$'),
      text: b.textContent,
    })));
  })()`))
  report.check('大纲第 1 条渲染 $E = mc^2$（含 .katex 且无原始 $...$）与 **重要结论**（strong）',
    outlineState[0]?.katex === 1 && outlineState[0]?.strong === 1 && !outlineState[0]?.rawDollar,
    JSON.stringify(outlineState[0]))
  report.check('大纲第 2 条渲染 \\(a^2 + b^2 = c^2\\)（含 .katex）与 `inlineCode`（code）',
    outlineState[1]?.katex === 1 && outlineState[1]?.code === 1,
    JSON.stringify(outlineState[1]))
  report.check('大纲第 3 条渲染 ==高亮==（mark）、H~2~O（下标）且无非法嵌套 <a>',
    outlineState[2]?.mark === 1 && outlineState[2]?.sub === 1 && outlineState[2]?.nestedAnchor === 0,
    JSON.stringify(outlineState[2]))

  // ═══════════════════════════════════════════════════════════════════════════
  // 三、Bug 8：表格内加粗等格式点击后 Markdown 原文暂时显形
  // ═══════════════════════════════════════════════════════════════════════════
  console.log('三、表格单元格点击显形 Markdown 原文')
  const tableDoc = [
    '| 语法 | 混合公式与链接 |',
    '| --- | --- |',
    '| **加粗**和*斜体* | `代码` 与 $x^2$ 与 [链接](https://a.b) |',
    '| 普通格 | 保留 |',
    '',
  ].join('\n')
  await setDoc(tableDoc)
  await select(tableDoc.length)
  await sleep(500)

  const cell0Pt = await center(`document.querySelectorAll('.cm-md-table-widget tbody tr')[0].children[0]`)
  await click(cell0Pt.x, cell0Pt.y)
  await sleep(250)

  const revealed0 = JSON.parse(await ev(`(() => {
    const td = document.querySelectorAll('.cm-md-table-widget tbody tr')[0].children[0];
    const markers = [...td.querySelectorAll('.cm-md-marker')].map((el) => el.textContent);
    return JSON.stringify({
      editable: td.getAttribute('contenteditable'),
      revealed: td.dataset.ctRevealed,
      text: td.textContent,
      markers,
      hasStrong: !!td.querySelector('strong'),
      hasEm: !!td.querySelector('em'),
    });
  })()`))
  report.check('点击含 **加粗**和*斜体* 的格子后，Markdown 标记暂时显形并保留格式样式',
    revealed0.revealed === '1'
    && revealed0.text === '**加粗**和*斜体*'
    && revealed0.markers.join('|') === '**|**|*|*'
    && revealed0.hasStrong
    && revealed0.hasEm,
    JSON.stringify(revealed0))

  // 未改动直接点另一格（第 1 格 → 第 2 格），第 1 格恢复干净渲染、源码不动
  const cell1Pt = await center(`document.querySelectorAll('.cm-md-table-widget tbody tr')[0].children[1]`)
  await click(cell1Pt.x, cell1Pt.y)
  await sleep(300)

  const afterLeave0 = JSON.parse(await ev(`(() => {
    const row = document.querySelectorAll('.cm-md-table-widget tbody tr')[0];
    const td0 = row.children[0];
    const td1 = row.children[1];
    return JSON.stringify({
      td0Markers: td0.querySelectorAll('.cm-md-marker').length,
      td0Text: td0.textContent,
      td1Markers: [...td1.querySelectorAll('.cm-md-marker')].map((el) => el.textContent),
      td1Text: td1.textContent,
    });
  })()`))
  report.check('未修改点走后，第 1 格显形标记收起恢复干净渲染，源码字节不变',
    afterLeave0.td0Markers === 0 && afterLeave0.td0Text === '加粗和斜体' && (await doc()) === tableDoc,
    JSON.stringify(afterLeave0))
  report.check('第 2 格点击后同时显形 `代码`、$x^2$ 与 [链接](https://a.b) 的完整标记',
    afterLeave0.td1Text === '`代码` 与 $x^2$ 与 [链接](https://a.b)'
    && afterLeave0.td1Markers.includes('`')
    && afterLeave0.td1Markers.includes('$')
    && afterLeave0.td1Markers.includes('[')
    && afterLeave0.td1Markers.includes('](https://a.b)'),
    JSON.stringify(afterLeave0))

  // 在显形状态下直接把公式里的 $x^2$ 改为 $x^3$ 并点走结算
  await ev(`(() => {
    const td1 = document.querySelectorAll('.cm-md-table-widget tbody tr')[0].children[1];
    const mathWrap = td1.querySelector('.cm-md-math-source');
    for (const node of mathWrap.childNodes) {
      if (node.nodeType === 3 && node.data === 'x^2') node.data = 'x^3';
    }
  })()`)
  const cellOtherPt = await center(`document.querySelectorAll('.cm-md-table-widget tbody tr')[1].children[0]`)
  await click(cellOtherPt.x, cellOtherPt.y)
  await sleep(350)
  report.check('在显形态直接修改公式源码 x^2 → x^3 后失焦写回 Markdown 源码并重渲染',
    (await doc()).includes('$x^3$') && !(await doc()).includes('$x^2$'),
    JSON.stringify(await doc()))

  // 在显形态直接输入新字并按 Esc 退出编辑：验证普通打字不破坏原有标记
  await ev(`(() => {
    const td = document.querySelectorAll('.cm-md-table-widget tbody tr')[1].children[0];
    const r = document.createRange();
    r.selectNodeContents(td);
    r.collapse(false);
    const s = window.getSelection();
    s.removeAllRanges();
    s.addRange(r);
  })()`)
  await type('格')
  await app.press('Escape', 'Escape', 27)
  await sleep(300)
  report.check('显形编辑结束后，表格保持渲染且新增文字落回源码',
    (await doc()).includes('普通格格'),
    JSON.stringify(await doc()))

  // ═══════════════════════════════════════════════════════════════════════════
  // 四、内置中文字体 LXGW WenKai 真加粗墨量校验（防止 500 900 虚假区间屏蔽粗体合成）
  // ═══════════════════════════════════════════════════════════════════════════
  console.log('四、内置 LXGW WenKai 中文加粗渲染墨量校验')
  const ink = JSON.parse(await ev(`(async () => {
    await document.fonts.ready;
    await document.fonts.load('400 24px "LXGW WenKai"', '可见的部件内部工作寄存器');
    await document.fonts.load('500 24px "LXGW WenKai"', '可见的部件内部工作寄存器');
    await document.fonts.load('700 24px "LXGW WenKai"', '可见的部件内部工作寄存器');
    await document.fonts.load('800 24px "LXGW WenKai"', '可见的部件内部工作寄存器');
    const measure = (w) => {
      const cv = document.createElement('canvas');
      cv.width = 420; cv.height = 80;
      const ctx = cv.getContext('2d');
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, cv.width, cv.height);
      ctx.fillStyle = '#000';
      ctx.font = w + ' 24px "LXGW WenKai"';
      ctx.fillText('内部工作寄存器', 10, 52);
      const data = ctx.getImageData(0, 0, cv.width, cv.height).data;
      let sum = 0;
      for (let i = 0; i < data.length; i += 4) sum += (255 - data[i]) / 255;
      return Math.round(sum * 10) / 10;
    };
    const w400 = measure(400);
    const w500 = measure(500);
    const w700 = measure(700);
    const w800 = measure(800);
    return JSON.stringify({
      w400, w500, w700, w800,
      ratio700vs400: Number((w700 / Math.max(1, w400)).toFixed(3)),
      ratio800vs500: Number((w800 / Math.max(1, w500)).toFixed(3)),
    });
  })()`))
  report.check('LXGW WenKai 默认字重加粗（400 → 700）中文墨量显著增粗（>= 1.40x）',
    ink.ratio700vs400 >= 1.4,
    JSON.stringify(ink))
  report.check('LXGW WenKai 中等字重加粗（500 → 800）中文墨量显著增粗（>= 1.35x）',
    ink.ratio800vs500 >= 1.35,
    JSON.stringify(ink))

  // ═══════════════════════════════════════════════════════════════════════════
  // 五、v2.8.0 全 12 主题霞鹜文楷统一 + 表格内代码/链接/高亮/加粗渲染一致 + 合法字重控件
  // ═══════════════════════════════════════════════════════════════════════════
  console.log('五、v2.8.0 全主题渲染一致性与合法字重设置校验')
  const parityDoc = [
    '正文：**粗体** `inlineCode` [链接](https://a.b) ==高亮== <code>htmlCode</code>',
    '',
    '| 格式 | 示例 |',
    '| --- | --- |',
    '| 全语法 | **表粗体** `tableCode` [表链接](https://a.b) ==表高亮== <code>表HTML代码</code> |',
    '',
    '结尾',
  ].join('\n')
  await setDoc(parityDoc)
  await select(parityDoc.length)
  await sleep(400)

  const themeAudit = JSON.parse(await ev(`(() => {
    const themes = ['light', 'dark', 'elegant', 'sepia', 'notion', 'bear', 'writer', 'google', 'anthropic', 'latex-wenkai', 'latex-journal', 'solarized-dark', 'nord', 'gruvbox', 'dracula', 'midnight']
    const snap = (sel) => {
      const el = document.querySelector(sel)
      if (!el) return null
      const s = getComputedStyle(el)
      return { font: s.fontFamily, color: s.color, bg: s.backgroundColor, pad: s.padding, deco: s.textDecorationLine, weight: s.fontWeight }
    }
    const keep = document.body.className
    const failedThemes = []
    for (const th of themes) {
      document.body.className = keep.replace(/theme-[a-z-]+/g, '').trim() + ' theme-' + th
      const body = snap('#editor .cm-content')
      const bodyCode = snap('#editor .cm-content .cm-md-inlinecode')
      const tblCode = snap('#editor .cm-md-table-widget code')
      const htmlCode = snap('#editor .cm-content .cm-md-html-code')
      const bodyLink = snap('#editor .cm-content .cm-md-link')
      const tblLink = snap('#editor .cm-md-table-widget a')
      const tblMark = snap('#editor .cm-md-table-widget mark')
      const bodyStrong = snap('#editor .cm-content .cm-md-strong')
      const tblStrong = snap('#editor .cm-md-table-widget strong')
      const errs = []
      if (!body?.font.includes('LXGW WenKai')) errs.push('bodyFont=' + body?.font)
      if (th === 'latex-journal' && (!body?.font.includes('Literata') || !/Source Han Serif SC|Noto Serif SC|Songti SC/.test(body?.font || ''))) {
        errs.push('journalFont=' + body?.font)
      }
      if (!bodyCode?.font.includes('JetBrains Mono')) errs.push('bodyCodeFont=' + bodyCode?.font)
      if (tblCode?.font !== bodyCode?.font) errs.push('tblCodeFont')
      if (tblCode?.bg !== bodyCode?.bg) errs.push('tblCodeBg')
      if (tblCode?.color !== bodyCode?.color) errs.push('tblCodeColor')
      if (tblCode?.pad !== bodyCode?.pad) errs.push('tblCodePad')
      if (htmlCode?.color !== bodyCode?.color) errs.push('htmlCodeColor')
      if (tblLink?.color !== bodyLink?.color || tblLink?.deco !== bodyLink?.deco) errs.push('tblLink')
      if (tblMark?.color !== body?.color) errs.push('tblMarkColor=' + tblMark?.color)
      if (tblStrong?.weight !== bodyStrong?.weight) errs.push('tblStrongWeight')
      if (errs.length > 0) failedThemes.push(th + ':' + errs.join(','))
    }
    document.body.className = keep
    return JSON.stringify(failedThemes)
  })()`))
  report.check('全部 16 套内置主题均符合字体栈与表格内代码/链接/高亮/粗体渲染一致性',
    themeAudit.length === 0,
    JSON.stringify(themeAudit))

  // 打开偏好设置 → 编辑器，确认字体粗细仅包含合法选项 ['0', '300', '400', '500']，且选 500 时表格 strong 同步升至 800
  await openPrefs()
  await ev(`(() => {
    const btn = [...document.querySelectorAll('.colamd-pref-nav-item')].find((b) => /编辑器|Editor/.test(b.textContent || ''))
    btn?.click()
  })()`)
  await sleep(200)
  const weightUi = JSON.parse(await ev(`(() => {
    const selects = [...document.querySelectorAll('.colamd-pref-pane select.colamd-pref-select')]
    const weightSel = selects.find((s) => [...s.options].some((o) => o.value === '300') && [...s.options].some((o) => o.value === '500'))
    if (!weightSel) return JSON.stringify({ found: false })
    const values = [...weightSel.options].map((o) => o.value)
    weightSel.value = '500'
    weightSel.dispatchEvent(new Event('change', { bubbles: true }))
    const strongW = getComputedStyle(document.querySelector('#editor .cm-md-table-widget strong')).fontWeight
    weightSel.value = '0'
    weightSel.dispatchEvent(new Event('change', { bubbles: true }))
    return JSON.stringify({ found: true, values, strongW })
  })()`))
  await ev(`document.querySelector('.colamd-pref-modal .math-modal-btn.cancel')?.click(); true`)
  await sleep(150)
  report.check('偏好设置中字体粗细仅提供合法档位（默认 / 300 / 400 / 500）且选 500 时表格加粗同步抬升至 800',
    weightUi.found && weightUi.values.join(',') === '0,300,400,500' && weightUi.strongW === '800',
    JSON.stringify(weightUi))

  // 验证新增 4 套预设主题（google / anthropic / latex-wenkai / latex-journal）的专属视觉与排版规则
  await setDoc([
    '# 论文标题',
    '',
    '## 一级章节',
    '',
    '> 学术引文段落',
    '',
    '| 列甲 | 列乙 |',
    '| --- | --- |',
    '| 值甲 | 值乙 |',
    '',
  ].join('\n'))
  await select(0)
  await sleep(300)
  const newThemeChecks = JSON.parse(await ev(`(() => {
    const keep = document.body.className
    const read = (th) => {
      document.body.className = keep.replace(/theme-[a-z-]+/g, '').trim() + ' theme-' + th
      const bs = getComputedStyle(document.body)
      const h1 = getComputedStyle(document.querySelector('#editor .cm-md-atxheading1'))
      const q = getComputedStyle(document.querySelector('#editor .cm-md-blockquote'))
      const thEl = getComputedStyle(document.querySelector('#editor .cm-md-table-widget th'))
      const tdEl = getComputedStyle(document.querySelector('#editor .cm-md-table-widget tbody tr:last-child td'))
      return {
        bg: bs.backgroundColor,
        h1Align: h1.textAlign,
        h1BorderBottom: parseFloat(h1.borderBottomWidth),
        qFont: q.fontFamily,
        thTop: parseFloat(thEl.borderTopWidth),
        thBottom: parseFloat(thEl.borderBottomWidth),
        thLeft: parseFloat(thEl.borderLeftWidth),
        tdBottom: parseFloat(tdEl.borderBottomWidth),
      }
    }
    const out = {
      google: read('google'),
      anthropic: read('anthropic'),
      latexWenkai: read('latex-wenkai'),
      latexJournal: read('latex-journal'),
    }
    document.body.className = keep
    return JSON.stringify(out)
  })()`))
  report.check('新增 4 套主题画布底色、居中无底线标题、期刊引文楷体与 LaTeX 三线表样式全部生效',
    newThemeChecks.google.bg === 'rgb(250, 249, 246)'
      && newThemeChecks.anthropic.bg === 'rgb(250, 249, 245)'
      && newThemeChecks.latexWenkai.bg === 'rgb(255, 255, 255)'
      && newThemeChecks.latexJournal.bg === 'rgb(255, 255, 255)'
      && newThemeChecks.latexWenkai.h1Align === 'center'
      && newThemeChecks.latexWenkai.h1BorderBottom === 0
      && newThemeChecks.latexJournal.h1Align === 'center'
      && /Kaiti|KaiTi|LXGW WenKai/.test(newThemeChecks.latexJournal.qFont)
      && newThemeChecks.latexWenkai.thTop >= 1.5
      && newThemeChecks.latexWenkai.thBottom > 0 && newThemeChecks.latexWenkai.thBottom <= 1.1
      && newThemeChecks.latexWenkai.thTop > newThemeChecks.latexWenkai.thBottom * 1.5
      && newThemeChecks.latexWenkai.thLeft === 0
      && newThemeChecks.latexWenkai.tdBottom >= 1.5
      && newThemeChecks.latexJournal.thTop >= 1.5
      && newThemeChecks.latexJournal.tdBottom >= 1.5,
    JSON.stringify(newThemeChecks))

  const errors = JSON.parse(await ev(`JSON.stringify(window.__verifyErrors ?? [])`))
  report.check('整轮运行没有渲染进程报错', errors.length === 0, JSON.stringify(errors))
} finally {
  app.stop()
}
report.summary()
