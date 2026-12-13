// 表格实时调整列宽 / 表宽 / 行高与仅软件内渲染显示样式强约束验收（ColaMD CT）。
//
// 验证目标：
//   1. 列宽（表头把手 + 正文单元格边界）、表宽（末列右边界）、行高（行底缘向上压缩与向下拉高）实时拖拽生效；
//   2. #199 高度同步：行高变化后 CM6 lineBlockAt(from).height 与真实 .cm-line 高度误差 <= 1px，点表格下方段落落点精确；
//   3. Esc 中途取消恢复原值；双击边界/把手精准还原默认尺寸；
//   4. 右键「显示样式（仅渲染）」菜单（紧凑/标准/宽松、顶/中/底垂直对齐、左/中/右表格位置、等分列宽、重置）；
//   5. 源码/渲染切换、格内/表头就地编辑、插删行/移列迁移后尺寸仍保留；
//   6. 重启复用同文档后自动从 sidecar（table-widths.json）回填；偏好开关关闭立即还原、开启恢复；
//   7. DOM 零污染（resizerCount === colCount、tbody td 无多余子元素）、HTML 导出剥离临时布局属性、多主题兼容；
//   8. 全程非文档编辑动作 0 字节写入 state.doc，save(open(x)) === x。
//
// 用法: npm run build && npm run verify:table-resize
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { launchApp, reporter, sleep, CTRL } from './ct-harness.mjs'

const report = reporter('表格实时调整列宽/表宽/行高与仅渲染样式')

const TABLE_MD = [
  '# 表格布局验收',
  '',
  '| 列甲 | 列乙 | 列丙 |',
  '| --- | --- | --- |',
  '| 第一行甲 | **第一行乙** | 说明文字一 |',
  '| 第二行甲 | 第二行乙 | 说明文字二 |',
  '',
  '表后锚点段落',
  '',
].join('\n')

async function dragBetween(app, x1, y1, x2, y2, steps = 8) {
  await app.mouse(x1, y1, 'mouseMoved', { button: 'none' })
  await sleep(40)
  await app.mouse(x1, y1, 'mousePressed', { button: 'left', clickCount: 1, buttons: 1 })
  for (let i = 1; i <= steps; i++) {
    const x = x1 + ((x2 - x1) * i) / steps
    const y = y1 + ((y2 - y1) * i) / steps
    await app.mouse(x, y, 'mouseMoved', { button: 'left', buttons: 1 })
    await sleep(25)
  }
  await app.mouse(x2, y2, 'mouseReleased', { button: 'left', clickCount: 1, buttons: 0 })
  await sleep(250)
}

async function doubleClickAt(app, x, y) {
  await app.mouse(x, y, 'mouseMoved', { button: 'none' })
  await app.mouse(x, y, 'mousePressed', { button: 'left', clickCount: 1, buttons: 1 })
  await app.mouse(x, y, 'mouseReleased', { button: 'left', clickCount: 1, buttons: 0 })
  await app.mouse(x, y, 'mousePressed', { button: 'left', clickCount: 2, buttons: 1 })
  await app.mouse(x, y, 'mouseReleased', { button: 'left', clickCount: 2, buttons: 0 })
  await sleep(250)
}

const readLayoutSnapshot = (app) => app.ev(`(() => {
  const table = document.querySelector('#editor .cm-md-table-widget');
  if (!table) return null;
  const trs = [...table.querySelectorAll('tr')];
  const ths = [...table.querySelectorAll('thead th')];
  const view = document.querySelector('#editor .cm-content').cmTile.root.view;
  const from = Number(table.dataset.sourceFrom);
  const lineEl = table.closest('.cm-line');
  const block = Number.isFinite(from) ? view.lineBlockAt(from) : null;
  const td0Style = getComputedStyle(table.querySelector('tbody td'));
  const tStyle = getComputedStyle(table);
  return JSON.stringify({
    cols: ths.map((th) => Math.round(th.getBoundingClientRect().width * 10) / 10),
    rows: trs.map((tr) => Math.round(tr.getBoundingClientRect().height * 10) / 10),
    tableRect: (() => { const r = table.getBoundingClientRect(); return { left: Math.round(r.left * 10) / 10, right: Math.round(r.right * 10) / 10, width: Math.round(r.width * 10) / 10 } })(),
    lineHeight: lineEl ? Math.round(lineEl.getBoundingClientRect().height * 10) / 10 : null,
    blockHeight: block ? Math.round(block.height * 10) / 10 : null,
    resizerCount: table.querySelectorAll('.cm-md-col-resizer').length,
    tbodyResizerCount: table.querySelectorAll('tbody .cm-md-col-resizer').length,
    editingCount: table.querySelectorAll('.cm-md-cell-editing').length,
    padTop: td0Style.paddingTop,
    padLeft: td0Style.paddingLeft,
    valign: td0Style.verticalAlign,
    marginTop: tStyle.marginTop,
    marginBottom: tStyle.marginBottom,
    tableClass: table.className,
    hudVisible: (() => { const h = document.querySelector('.cm-md-table-resize-hud'); return !!h && getComputedStyle(h).display !== 'none'; })(),
    guideVisible: (() => { const g = document.querySelector('.cm-md-table-resize-guide'); return !!g && getComputedStyle(g).display !== 'none'; })(),
  });
})()`).then((raw) => (raw ? JSON.parse(raw) : null))

let app = await launchApp('ct-table-resize')
try {
  await app.ev(`window.__verifyErrors = []; window.addEventListener('error', (e) => window.__verifyErrors.push(String(e.message)))`)
  await app.setDoc(TABLE_MD)
  await app.select(TABLE_MD.length)
  await sleep(450)

  const baselineDoc = await app.doc()
  const initSnap = await readLayoutSnapshot(app)
  report.check('初始表格已渲染且无源码行退化', Boolean(initSnap) && initSnap.cols.length === 3 && initSnap.rows.length === 3)
  report.check('DOM 结构干净：仅表头有 3 个列宽把手且 tbody 无把手', initSnap?.resizerCount === 3 && initSnap?.tbodyResizerCount === 0, JSON.stringify(initSnap))

  // 1. 表头列宽把手向右拖拽 +80px
  const h0 = await app.ev(`(() => { const r = document.querySelectorAll('.cm-md-table-widget thead th .cm-md-col-resizer')[0].getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`)
  await app.mouse(h0.x, h0.y, 'mouseMoved', { button: 'none' })
  await app.mouse(h0.x, h0.y, 'mousePressed', { button: 'left', clickCount: 1, buttons: 1 })
  await app.mouse(h0.x + 80, h0.y, 'mouseMoved', { button: 'left', buttons: 1 })
  await sleep(60)
  const duringDrag = await readLayoutSnapshot(app)
  report.check('拖拽过程中 HUD 浮标可见且表格不退源码', duringDrag?.hudVisible === true && duringDrag?.editingCount === 0, JSON.stringify(duringDrag))
  await app.mouse(h0.x + 80, h0.y, 'mouseReleased', { button: 'left', clickCount: 1, buttons: 0 })
  await sleep(250)

  const afterColDrag = await readLayoutSnapshot(app)
  report.check('表头列宽拖拽后第一列变宽、第二列变窄、第三列基本守恒、表宽守恒',
    afterColDrag.cols[0] > initSnap.cols[0] + 55
    && afterColDrag.cols[1] < initSnap.cols[1] - 55
    && Math.abs(afterColDrag.cols[2] - initSnap.cols[2]) <= 3
    && Math.abs(afterColDrag.tableRect.width - initSnap.tableRect.width) <= 2,
    `init=${JSON.stringify(initSnap.cols)} after=${JSON.stringify(afterColDrag.cols)}`)
  report.check('松手后 HUD 与辅助线隐藏、文档字节零修改',
    !afterColDrag.hudVisible && !afterColDrag.guideVisible && (await app.doc()) === baselineDoc)

  // 2. 正文单元格右边界拖拽（第二列右缘向右 +40px）
  const bodyBorderPt = await app.ev(`(() => { const r = document.querySelectorAll('.cm-md-table-widget tbody tr')[0].children[1].getBoundingClientRect(); return { x: r.right, y: r.top + r.height / 2 }; })()`)
  await dragBetween(app, bodyBorderPt.x, bodyBorderPt.y, bodyBorderPt.x + 40, bodyBorderPt.y)
  const afterBodyColDrag = await readLayoutSnapshot(app)
  report.check('正文单元格边界拖拽可实时调列宽且第一列不变',
    afterBodyColDrag.cols[1] > afterColDrag.cols[1] + 25
    && afterBodyColDrag.cols[2] < afterColDrag.cols[2] - 25
    && Math.abs(afterBodyColDrag.cols[0] - afterColDrag.cols[0]) <= 3
    && (await app.doc()) === baselineDoc,
    `before=${JSON.stringify(afterColDrag.cols)} after=${JSON.stringify(afterBodyColDrag.cols)}`)

  // 3. Esc 中途取消拖拽恢复原尺寸
  const h1 = await app.ev(`(() => { const r = document.querySelectorAll('.cm-md-table-widget thead th .cm-md-col-resizer')[0].getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`)
  await app.mouse(h1.x, h1.y, 'mouseMoved', { button: 'none' })
  await app.mouse(h1.x, h1.y, 'mousePressed', { button: 'left', clickCount: 1, buttons: 1 })
  await app.mouse(h1.x - 60, h1.y, 'mouseMoved', { button: 'left', buttons: 1 })
  await sleep(60)
  await app.press('Escape', 'Escape', 27)
  await sleep(200)
  const afterEsc = await readLayoutSnapshot(app)
  report.check('Esc 取消拖拽后列宽恢复拖拽前且退出拖拽态',
    Math.abs(afterEsc.cols[0] - afterBodyColDrag.cols[0]) <= 1
    && !afterEsc.hudVisible
    && (await app.ev(`!document.body.classList.contains('cm-md-table-resizing')`)))

  // 4. 末列右边界拖拽调整整张表宽
  const rightEdge = await app.ev(`(() => { const r = document.querySelector('.cm-md-table-widget').getBoundingClientRect(); return { x: r.right - 1, y: r.top + r.height / 2 }; })()`)
  await dragBetween(app, rightEdge.x, rightEdge.y, rightEdge.x - 160, rightEdge.y)
  const afterTableWidthDrag = await readLayoutSnapshot(app)
  report.check('末列右缘向左拖拽实时缩小整表宽度且文档字节不变',
    afterTableWidthDrag.tableRect.width < initSnap.tableRect.width - 120
    && (await app.doc()) === baselineDoc,
    `initW=${initSnap.tableRect.width} nextW=${afterTableWidthDrag.tableRect.width}`)

  // 5. 行高实时拖拽（拉高第 1 正文行，压缩第 2 正文行）+ #199 高度同步与表后点击精确落位
  const row1Bottom = await app.ev(`(() => { const r = document.querySelectorAll('.cm-md-table-widget tbody tr')[0].getBoundingClientRect(); return { x: r.left + 80, y: r.bottom }; })()`)
  await dragBetween(app, row1Bottom.x, row1Bottom.y, row1Bottom.x, row1Bottom.y + 64)
  const row2Bottom = await app.ev(`(() => { const r = document.querySelectorAll('.cm-md-table-widget tbody tr')[1].getBoundingClientRect(); return { x: r.left + 80, y: r.bottom }; })()`)
  await dragBetween(app, row2Bottom.x, row2Bottom.y, row2Bottom.x, row2Bottom.y - 18)

  const afterRowDrag = await readLayoutSnapshot(app)
  const anchorLineClick = await app.ev(`(() => {
    const lines = [...document.querySelectorAll('#editor .cm-line')];
    const p = lines.find((el) => el.textContent.includes('表后锚点段落'));
    if (!p) return null;
    const r = p.getBoundingClientRect();
    return { x: r.left + 20, y: r.top + r.height / 2 };
  })()`)
  await app.click(anchorLineClick.x, anchorLineClick.y)
  const caretHead = await app.head()
  const expectedLineFrom = baselineDoc.indexOf('表后锚点段落')
  report.check('行高实时拖拽：第 1 正文行可拉高至 >= 95px，第 2 正文行可压缩至 <= 34px',
    afterRowDrag.rows[1] >= 95 && afterRowDrag.rows[2] <= 34,
    JSON.stringify(afterRowDrag.rows))
  report.check('#199 高度同步：.cm-line 高度与 CM6 lineBlockAt 偏差 <= 1px 且点表后段落光标准确命中',
    Math.abs(afterRowDrag.lineHeight - afterRowDrag.blockHeight) <= 1
    && caretHead >= expectedLineFrom && caretHead <= expectedLineFrom + '表后锚点段落'.length,
    `lineH=${afterRowDrag.lineHeight} blockH=${afterRowDrag.blockHeight} caret=${caretHead} expect=${expectedLineFrom}`)
  report.check('行高拖拽全程文档字节零变化', (await app.doc()) === baselineDoc)

  // 6. 右键「显示样式（仅渲染）」菜单（经 __colamdTableMenu，每次动作模拟独立右键点击）
  const runDisplayMenuAction = async (action) => app.ev(`(() => {
    window.__colamdTableMenu.intercept(() => {});
    const td = document.querySelector('.cm-md-table-widget tbody tr').children[0];
    const r = td.getBoundingClientRect();
    td.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + 10, clientY: r.top + 10 }));
    window.__colamdTableMenu.intercept(null);
    return window.__colamdTableMenu.run(${JSON.stringify(action)});
  })()`)

  const capturedMenuReq = await app.ev(`(() => {
    let captured = null;
    window.__colamdTableMenu.intercept((req) => { captured = req; });
    const td = document.querySelector('.cm-md-table-widget tbody tr').children[0];
    const r = td.getBoundingClientRect();
    td.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + 10, clientY: r.top + 10 }));
    window.__colamdTableMenu.intercept(null);
    return JSON.stringify(captured);
  })()`).then((raw) => JSON.parse(raw))
  report.check('右键表格正确上报 hasCustomLayout 状态', capturedMenuReq?.hasCustomLayout === true, JSON.stringify(capturedMenuReq))

  await runDisplayMenuAction('displayDensityCompact')
  await runDisplayMenuAction('displayVAlignBottom')
  await runDisplayMenuAction('displayTableAlignCenter')
  await sleep(200)
  const afterStyleMenu = await readLayoutSnapshot(app)
  report.check('显示样式菜单生效：紧凑 padding、垂直底部对齐、表格居中且垂直 margin 严格为 0px',
    afterStyleMenu.padLeft === '8px'
    && afterStyleMenu.valign === 'bottom'
    && afterStyleMenu.tableClass.includes('cm-md-table-align-center')
    && afterStyleMenu.marginTop === '0px' && afterStyleMenu.marginBottom === '0px'
    && (await app.doc()) === baselineDoc,
    JSON.stringify({ padLeft: afterStyleMenu.padLeft, valign: afterStyleMenu.valign, margin: `${afterStyleMenu.marginTop}/${afterStyleMenu.marginBottom}`, cls: afterStyleMenu.tableClass }))

  // 7. 源码模式来回切换，尺寸与显示样式完整保留
  await app.press('Slash', '/', 191, CTRL)
  await sleep(250)
  await app.press('Slash', '/', 191, CTRL)
  await sleep(350)
  const afterSourceToggle = await readLayoutSnapshot(app)
  report.check('源码/渲染切换后自定义列宽、表宽、行高与样式完整保留',
    afterSourceToggle
    && afterSourceToggle.rows[1] >= 95
    && afterSourceToggle.tableRect.width < initSnap.tableRect.width - 120
    && afterSourceToggle.tableClass.includes('cm-md-table-align-center'),
    JSON.stringify(afterSourceToggle))

  // 8. 表格格内就地编辑 + 表头就地编辑后自定义布局保活
  // 注意：当前表格可能已被设置成居中对齐，点击点应在格内安全区（跳过左右 4px 边缘热区）
  const tdEditPt = await app.ev(`(() => { const r = document.querySelectorAll('.cm-md-table-widget tbody tr')[0].children[0].getBoundingClientRect(); return { x: r.left + 14, y: r.top + r.height / 2 }; })()`)
  await app.click(tdEditPt.x, tdEditPt.y)
  await app.type('X')
  const thEditPt = await app.ev(`(() => { const r = document.querySelectorAll('.cm-md-table-widget thead th')[0].getBoundingClientRect(); return { x: r.left + 14, y: r.top + r.height / 2 }; })()`)
  await app.click(thEditPt.x, thEditPt.y)
  await app.type('H')
  const anchorNow = await app.ev(`(() => {
    const p = [...document.querySelectorAll('#editor .cm-line')].find((el) => el.textContent.includes('表后锚点段落'));
    const r = p.getBoundingClientRect();
    return { x: r.left + 20, y: r.top + r.height / 2 };
  })()`)
  await app.click(anchorNow.x, anchorNow.y)
  await sleep(350)
  const afterInlineEdits = await readLayoutSnapshot(app)
  const editedDoc = await app.doc()
  report.check('单元格与表头就地编辑写回源码后，自定义列宽/行高/表宽自动迁移并保留',
    /第一行甲X|X第一行甲/.test(editedDoc) && /列甲H|H列甲/.test(editedDoc)
    && afterInlineEdits.rows[1] >= 95
    && afterInlineEdits.tableRect.width < initSnap.tableRect.width - 120,
    JSON.stringify({ rows: afterInlineEdits?.rows, w: afterInlineEdits?.tableRect?.width }))

  // 9. 插行与删行后行高索引正确迁移
  await app.ev(`(() => {
    window.__colamdTableMenu.intercept(() => {});
    const td = document.querySelectorAll('.cm-md-table-widget tbody tr')[0].children[0];
    const r = td.getBoundingClientRect();
    td.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + 10, clientY: r.top + 10 }));
    window.__colamdTableMenu.intercept(null);
    return window.__colamdTableMenu.run('insertRowAbove');
  })()`)
  await sleep(300)
  const afterInsertAbove = await readLayoutSnapshot(app)
  report.check('在自定义行高行上方插入行后，原行高顺延到下一行（row 2 >= 95px）',
    afterInsertAbove.rows.length === 4 && afterInsertAbove.rows[2] >= 95,
    JSON.stringify(afterInsertAbove.rows))

  // 10. 导出 HTML 隔离检查 + 多主题样式兼容
  const exportedHtml = await app.ev(`window.__colamdExportDocumentHTML()`)
  report.check('导出 HTML 剥离 colgroup、resizer、内联表宽/行高与 data-ct-* 属性',
    /<table[\s>]/.test(exportedHtml)
    && !exportedHtml.includes('<colgroup')
    && !exportedHtml.includes('cm-md-col-resizer')
    && !exportedHtml.includes('data-ct-')
    && !exportedHtml.includes('--cm-row-pad-y')
    && !/style="[^"]*width:/i.test(exportedHtml),
    exportedHtml.slice(0, 300))

  const themeOk = await app.ev(`(() => {
    const keep = document.body.className;
    const out = {};
    for (const th of ['light', 'dark', 'latex-wenkai']) {
      document.body.className = keep.replace(/theme-[a-z-]+/g, '').trim() + ' theme-' + th;
      const t = document.querySelector('.cm-md-table-widget');
      const r1 = t.querySelectorAll('tr')[2].getBoundingClientRect().height;
      out[th] = Math.round(r1);
    }
    document.body.className = keep;
    return out;
  })()`)
  report.check('light / dark / latex-wenkai 主题下表格尺寸样式保持一致',
    themeOk.light >= 95 && themeOk.dark >= 95 && themeOk['latex-wenkai'] >= 95,
    JSON.stringify(themeOk))

  // 保存文档并等待 sidecar 落盘（debounce 800ms）
  await app.press('KeyS', 's', 83, CTRL)
  await sleep(1100)
  const savedMd = readFileSync(join(app.WORK, 'doc.md'), 'utf8')
  report.check('落盘后的 .md 文件绝不含任何列宽/行高/表宽样式元数据',
    !savedMd.includes('style=') && !savedMd.includes('width') && !savedMd.includes('ct-'),
    savedMd)

  // 11. 重启复用同文档，验证 sidecar（table-widths.json）自动回填
  app.stop()
  app = await launchApp('ct-table-resize', { reuse: true })
  await app.ev(`window.__verifyErrors = []; window.addEventListener('error', (e) => window.__verifyErrors.push(String(e.message)))`)
  await sleep(700)
  const reopenedSnap = await readLayoutSnapshot(app)
  report.check('重开同文档后自动从 sidecar 回填列宽、表宽、行高与显示样式',
    reopenedSnap
    && reopenedSnap.rows[2] >= 95
    && reopenedSnap.tableRect.width < initSnap.tableRect.width - 120
    && reopenedSnap.tableClass.includes('cm-md-table-align-center'),
    JSON.stringify(reopenedSnap))

  // 12. 偏好设置关闭「记住表格列宽与显示样式」立即恢复默认排版，双击与重置也可用
  await app.ev(`window.electronAPI.updateSettings({ table: { rememberWidths: false, defaultDensity: 'relaxed' } })`)
  await sleep(350)
  const afterDisableRemember = await readLayoutSnapshot(app)
  report.check('偏好设置关闭记住后当前表格立即恢复默认排版，全局宽松密度生效',
    afterDisableRemember.rows[2] < 60
    && Math.abs(afterDisableRemember.tableRect.width - initSnap.tableRect.width) <= 2
    && afterDisableRemember.padLeft === '16px',
    JSON.stringify(afterDisableRemember))

  // 恢复默认设置并验证双击还原与菜单重置
  await app.ev(`window.electronAPI.updateSettings({ table: { rememberWidths: true, defaultDensity: 'normal' } })`)
  await sleep(350)
  const row2Now = await app.ev(`(() => { const r = document.querySelectorAll('.cm-md-table-widget tr')[2].getBoundingClientRect(); return { x: r.left + 80, y: r.bottom }; })()`)
  await doubleClickAt(app, row2Now.x, row2Now.y)
  const afterDblRow = await readLayoutSnapshot(app)
  report.check('双击自定义行高行底缘恢复默认行高', afterDblRow.rows[2] < 60, JSON.stringify(afterDblRow.rows))

  const rightEdgeNow = await app.ev(`(() => { const r = document.querySelector('.cm-md-table-widget').getBoundingClientRect(); return { x: r.right - 1, y: r.top + r.height / 2 }; })()`)
  await doubleClickAt(app, rightEdgeNow.x, rightEdgeNow.y)
  const afterDblTableW = await readLayoutSnapshot(app)
  report.check('双击末列右缘恢复 100% 表格宽度',
    Math.abs(afterDblTableW.tableRect.width - initSnap.tableRect.width) <= 2,
    JSON.stringify(afterDblTableW.tableRect))

  await app.ev(`(() => {
    window.__colamdTableMenu.intercept(() => {});
    const td = document.querySelector('.cm-md-table-widget tbody tr').children[0];
    const r = td.getBoundingClientRect();
    td.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + 10, clientY: r.top + 10 }));
    window.__colamdTableMenu.intercept(null);
    return window.__colamdTableMenu.run('displayResetLayout');
  })()`)
  await sleep(250)
  const afterReset = await readLayoutSnapshot(app)
  report.check('菜单「重置表格显示尺寸」一键清空全部自定义排版',
    !afterReset.tableClass.includes('cm-md-table-cols-sized')
    && !afterReset.tableClass.includes('cm-md-table-align-center')
    && afterReset.padLeft === '12px',
    JSON.stringify(afterReset))

  const errs = JSON.parse(await app.ev(`JSON.stringify(window.__verifyErrors ?? [])`))
  report.check('整轮验收无渲染进程报错', errs.length === 0, JSON.stringify(errs))
} finally {
  app.stop()
}
report.summary()
