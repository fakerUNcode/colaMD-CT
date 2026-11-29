// 全方位图片上传与图片 / SVG / Mermaid 渲染验收（ColaMD CT，v2.7.29）。
//
// 覆盖：
//   1. 图片上传与原文链接自动写回（PicGo / Custom FormData / 取消清理 / 切标签页 / 源码模式 / 空 MIME / HTML 实体解码）
//   2. 网络图片加载与主进程兜底（防盗链 no-referrer / CORP same-origin / octet-stream+nosniff / 延迟 404 重试 / 信息卡与导出还原原地址）
//   3. Markdown 与 HTML 全语法图片（平衡括号 URL / 单双引号标题 / 尖括号空格 / 引用式图片 / <figure> / <p align="center"> / Windows 盘符 / 表格内图片）
//   4. SVG 全方位渲染（无宽高原尺寸网络 SVG / 本地 SVG / data:svg / 100% 宽 SVG / 内联有属性与无属性 <svg> / style 保留 / 导出保留）
//   5. Mermaid 全方位渲染（14 种图表 / 大小写 MERMAID / ~~~mermaid / 列表与引用块内 Mermaid / 同长度修改重绘 / 未闭合围栏）
//
// 用法: npm run build && node scripts/verify-image-render.mjs
import http from 'node:http'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { launchApp, reporter, sleep, CTRL, VIEW } from './ct-harness.mjs'

const report = reporter('图片上传与全方位渲染')

// 20x12 红色 PNG
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAABQAAAAMCAYAAABiDJ37AAAAFklEQVR42mP8z8BQz0AIwDiqhsEwMgAAj7wDgQ5T0d4AAAAASUVORK5CYII=',
  'base64',
)
const SVG_NODIM = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 60"><rect width="120" height="60" fill="#10b981"/><text x="12" y="36" fill="#fff">NoDim</text></svg>'
const SVG_PCT = '<svg xmlns="http://www.w3.org/2000/svg" width="100%" height="100%" viewBox="0 0 120 60"><rect width="120" height="60" fill="#f59e0b"/></svg>'

let uploadCount = 0
let lastCustomBodySize = 0
let delayedHits = 0
const refererLog = []

const server = http.createServer((req, res) => {
  const url = req.url ?? '/'
  if (url === '/picgo-upload' && req.method === 'POST') {
    let body = ''
    req.on('data', (chunk) => { body += chunk })
    req.on('end', () => {
      uploadCount++
      const port = server.address().port
      // 模拟第 1 次正常返回，第 2 次返回带 Markdown 包裹和括号的 URL
      const resultUrl = uploadCount === 2
        ? `![alt](http://127.0.0.1:${port}/img/shot_(2).png)`
        : `http://127.0.0.1:${port}/img/uploaded-${uploadCount}.png`
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ success: true, result: [resultUrl] }))
    })
    return
  }
  if (url === '/picgo-slow' && req.method === 'POST') {
    setTimeout(() => {
      const port = server.address().port
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ success: true, result: [`http://127.0.0.1:${port}/img/slow-tab.png`] }))
    }, 900)
    return
  }
  if (url === '/custom-upload' && req.method === 'POST') {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      lastCustomBodySize = Buffer.concat(chunks).length
      const port = server.address().port
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ status: true, data: { links: { url: `http://127.0.0.1:${port}/img/custom.png` } } }))
    })
    return
  }
  if (url.startsWith('/img/no-referer.png')) {
    refererLog.push(req.headers.referer ?? null)
    if (req.headers.referer) { res.writeHead(403); res.end('hotlink blocked'); return }
    res.writeHead(200, { 'Content-Type': 'image/png' })
    res.end(PNG)
    return
  }
  if (url.startsWith('/img/corp-blocked.png')) {
    res.writeHead(200, {
      'Content-Type': 'image/png',
      'Cross-Origin-Resource-Policy': 'same-origin',
    })
    res.end(PNG)
    return
  }
  if (url.startsWith('/img/nosniff.png')) {
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'X-Content-Type-Options': 'nosniff',
    })
    res.end(PNG)
    return
  }
  if (url.startsWith('/img/delayed.png')) {
    delayedHits++
    if (delayedHits === 1) { res.writeHead(404); res.end('propagating'); return }
    res.writeHead(200, { 'Content-Type': 'image/png' })
    res.end(PNG)
    return
  }
  if (url.startsWith('/img/nodim.svg')) {
    res.writeHead(200, { 'Content-Type': 'image/svg+xml' })
    res.end(SVG_NODIM)
    return
  }
  if (url.startsWith('/img/pct.svg')) {
    res.writeHead(200, { 'Content-Type': 'image/svg+xml' })
    res.end(SVG_PCT)
    return
  }
  if (url.startsWith('/img/')) {
    res.writeHead(200, { 'Content-Type': 'image/png' })
    res.end(PNG)
    return
  }
  res.writeHead(404)
  res.end('not found')
})

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const port = server.address().port
const base = `http://127.0.0.1:${port}`

const app = await launchApp('ct-image-render', {
  settings: {
    image: {
      insertBehavior: 'upload',
      uploadProvider: 'picgo',
      picgo: { url: `${base}/picgo-upload` },
      custom: { url: `${base}/custom-upload`, fieldName: 'file', headers: {}, responsePath: '' },
    },
  },
})

const { ev, doc, setDoc, select, press } = app

try {
  mkdirSync(join(app.WORK, 'img'), { recursive: true })
  const localPng = join(app.WORK, 'img', 'local.png')
  const localSvg = join(app.WORK, 'img', 'local-nodim.svg')
  writeFileSync(localPng, PNG)
  writeFileSync(localSvg, SVG_NODIM, 'utf8')

  // ── 一、图片上传与链接自动写回 ─────────────────────────────────────────────
  console.log('一、图片上传与原文链接自动写回')

  const ipcCheck = await ev(`(async () => {
    const u8 = new Uint8Array(${JSON.stringify([...PNG])});
    const r1 = await window.electronAPI.ingestImage({ name: 'u8 shot.png', mime: 'image/png', bytes: u8, docPath: null }, 'upload');
    const r2 = await window.electronAPI.ingestImage({ name: 'ab.png', mime: 'image/png', bytes: u8.buffer, docPath: null }, 'upload');
    return { r1, r2 };
  })()`)
  report.check('image:ingest 同时接受 Uint8Array 与 ArrayBuffer 并上传成功',
    ipcCheck.r1.ok && ipcCheck.r1.src === `${base}/img/uploaded-1.png`
    && ipcCheck.r2.ok && ipcCheck.r2.src === `${base}/img/shot_(2).png`,
    JSON.stringify(ipcCheck))

  // 真实粘贴截图事件 → 占位符落位 → 自动替换为网络链接且直接渲染
  await setDoc('正文 ')
  await select(3)
  await sleep(150)
  await ev(`(() => {
    const content = document.querySelector('#editor .cm-content');
    const file = new File([new Uint8Array(${JSON.stringify([...PNG])})], 'cap 1.png', { type: 'image/png' });
    const dt = new DataTransfer();
    dt.items.add(file);
    content.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    return true;
  })()`)
  await sleep(1000)
  const pastedDoc = await doc()
  const pastedImg = await ev(`(() => {
    const img = document.querySelector('#editor .cm-md-image img');
    return img ? { src: img.getAttribute('src'), complete: img.complete, natW: img.naturalWidth, w: Math.round(img.getBoundingClientRect().width) } : null;
  })()`)
  report.check('粘贴截图后自动把网络链接写回原文',
    pastedDoc === `正文 ![cap 1](${base}/img/uploaded-3.png) `,
    JSON.stringify(pastedDoc))
  report.check('写回网络链接后光标不在占位符内且网络图立即渲染成功',
    !!pastedImg && pastedImg.complete && pastedImg.natW === 20 && pastedImg.w === 20,
    JSON.stringify(pastedImg))

  // 即使在上传期间光标点入占位符内部，回写后也会把光标推出图片之外并正常渲染
  await ev(`window.electronAPI.updateSettings({ image: { picgo: { url: ${JSON.stringify(`${base}/picgo-slow`)} } } })`)
  await setDoc('前 ')
  await select(2)
  await sleep(150)
  await ev(`(() => {
    const content = document.querySelector('#editor .cm-content');
    const file = new File([new Uint8Array(${JSON.stringify([...PNG])})], 'slow.png', { type: 'image/png' });
    const dt = new DataTransfer();
    dt.items.add(file);
    content.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    return true;
  })()`)
  await sleep(150)
  // 把光标故意移到占位符内部，然后切去新建标签页再切回来
  await ev(`(() => { const v = ${VIEW}; v.dispatch({ selection: { anchor: 5 } }); return true; })()`)
  await ev(`document.querySelector('.tab-new-btn').click()`)
  await sleep(1200)
  await ev(`document.querySelector('.tab-entry').click()`)
  await sleep(450)
  const afterTabDoc = await doc()
  const afterTabImg = await ev(`(() => {
    const img = document.querySelector('#editor .cm-md-image img');
    return img ? { complete: img.complete, natW: img.naturalWidth } : null;
  })()`)
  report.check('慢上传期间切走标签页，占位符仍在后台标签页自动替换为网络链接',
    afterTabDoc === `前 ![slow](${base}/img/slow-tab.png) `,
    JSON.stringify(afterTabDoc))
  report.check('切回原标签页后图片已正常渲染',
    !!afterTabImg && afterTabImg.complete && afterTabImg.natW === 20,
    JSON.stringify(afterTabImg))

  // 关闭多余标签页，回到第一个文档继续测
  await ev(`(() => {
    const tabs = [...document.querySelectorAll('.tab-entry')];
    if (tabs.length > 1) tabs[1].querySelector('.tab-entry-close').click();
    return true;
  })()`)
  await sleep(300)

  // Custom multipart (net.fetch + FormData) 与 Lsky data.links.url 自动识别
  await ev(`window.electronAPI.updateSettings({ image: { uploadProvider: 'custom', picgo: { url: ${JSON.stringify(`${base}/picgo-upload`)} } } })`)
  const customRes = await ev(`window.electronAPI.ingestImage({ name: 'custom.png', mime: 'image/png', bytes: new Uint8Array(${JSON.stringify([...PNG])}).buffer, docPath: null }, 'upload')`)
  report.check('Custom 图床 FormData + net.fetch 上传且识别 data.links.url',
    customRes.ok && customRes.src === `${base}/img/custom.png` && lastCustomBodySize > PNG.length,
    JSON.stringify({ customRes, lastCustomBodySize }))

  // ask 模式点击取消：占位符应自动清理
  await ev(`window.electronAPI.updateSettings({ image: { insertBehavior: 'ask', uploadProvider: 'picgo' } })`)
  await setDoc('保留文字')
  await select(4)
  await sleep(150)
  await ev(`(() => {
    const content = document.querySelector('#editor .cm-content');
    const file = new File([new Uint8Array(${JSON.stringify([...PNG])})], 'cancel.svg', { type: '' });
    const dt = new DataTransfer();
    dt.items.add(file);
    content.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    return true;
  })()`)
  await sleep(250)
  const askShown = await ev(`!!document.querySelector('.colamd-ask-modal')`)
  await ev(`document.querySelector('.colamd-ask-cancel')?.click()`)
  await sleep(250)
  report.check('空 MIME 的 .svg 文件触发图片询问弹窗且取消后自动清理占位符',
    askShown && (await doc()) === '保留文字',
    JSON.stringify({ askShown, doc: await doc() }))

  // 源码模式粘贴截图自动上传写回
  await ev(`window.electronAPI.updateSettings({ image: { insertBehavior: 'upload' } })`)
  await setDoc('源码 ')
  await select(3)
  await press('Slash', '/', 191, CTRL)
  await sleep(200)
  await ev(`(() => {
    const ta = document.getElementById('source-editor');
    ta.selectionStart = ta.selectionEnd = ta.value.length;
    const file = new File([new Uint8Array(${JSON.stringify([...PNG])})], 'src shot.png', { type: 'image/png' });
    const dt = new DataTransfer();
    dt.items.add(file);
    ta.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    return true;
  })()`)
  await sleep(800)
  const sourceValue = await ev(`document.getElementById('source-editor').value`)
  await press('Slash', '/', 191, CTRL)
  await sleep(300)
  const renderedAfterSource = await ev(`document.querySelectorAll('#editor .cm-md-image img').length`)
  report.check('源码模式粘贴图片自动写回网络链接，切回渲染模式直接显示',
    sourceValue.startsWith(`源码 ![src shot](${base}/img/uploaded-`) && renderedAfterSource === 1,
    JSON.stringify({ sourceValue, renderedAfterSource }))

  // 网页 HTML 粘贴带 &amp; 实体解码
  await setDoc('')
  await select(0)
  await sleep(150)
  await ev(`(() => {
    const content = document.querySelector('#editor .cm-content');
    const dt = new DataTransfer();
    dt.setData('text/html', '<img src="${base}/img/ent.png?a=1&amp;b=2">');
    content.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    return true;
  })()`)
  await sleep(200)
  report.check('粘贴含 &amp; 的 HTML <img> 自动解码为真实 URL',
    (await doc()) === `![](${base}/img/ent.png?a=1&b=2) `,
    JSON.stringify(await doc()))

  // ── 二、网络图片容错渲染（防盗链 / CORP / nosniff / 延迟重试）────────────
  console.log('二、网络图片容错渲染')
  const netMd = [
    `![noref](${base}/img/no-referer.png)`,
    '',
    `![corp](${base}/img/corp-blocked.png)`,
    '',
    `![nosniff](${base}/img/nosniff.png)`,
    '',
    `![delayed](${base}/img/delayed.png)`,
    '',
    '尾行',
  ].join('\n')
  await setDoc(netMd)
  await select(netMd.length)
  await sleep(2200)
  const netState = await ev(`(() => {
    const imgs = [...document.querySelectorAll('#editor .cm-md-image img')].map((img) => ({
      alt: img.alt,
      src: img.getAttribute('src'),
      original: img.dataset.originalSrc ?? null,
      complete: img.complete,
      natW: img.naturalWidth,
      w: Math.round(img.getBoundingClientRect().width),
    }));
    const failed = document.querySelectorAll('#editor .cm-md-image-failed').length;
    const html = window.__colamdExportDocumentHTML ? window.__colamdExportDocumentHTML() : '';
    return { imgs, failed, html };
  })()`)
  report.check('防盗链图片不发送 Referer 且正常渲染',
    refererLog.length > 0 && refererLog.every((r) => r === null)
    && netState.imgs[0]?.natW === 20,
    JSON.stringify({ refererLog, img0: netState.imgs[0] }))
  report.check('CORP same-origin、nosniff 与瞬态 404 网络图通过主进程兜底渲染成功',
    netState.failed === 0 && netState.imgs.length === 4 && netState.imgs.every((i) => i.complete && i.natW === 20 && i.w === 20),
    JSON.stringify(netState.imgs))
  report.check('兜底渲染后导出 HTML 还原原始 https/http 链接而不泄露 blob:',
    !netState.html.includes('blob:') && netState.html.includes(`${base}/img/corp-blocked.png`),
    netState.html.slice(0, 300))

  // ── 三、全语法图片与 Windows 路径 ───────────────────────────────────────────
  console.log('三、全语法图片与 Windows 路径')
  const winLocal = localPng.replaceAll('\\', '/')
  const syntaxMd = [
    `![paren](${base}/img/shot_(1).png)`,
    '',
    `![angle](<${base}/img/with space.png>)`,
    '',
    `![sq](${base}/img/a.png 'single title')`,
    '',
    `![ref][r1]`,
    '',
    `[r1]: ${base}/img/ref.png`,
    '',
    `[![linked](${base}/img/link.png)](https://example.com)`,
    '',
    `<img src="${base}/img/q.png?a=1&amp;b=2" alt="ent" width="40">`,
    '',
    `<figure><img src="img/local.png" alt="fig"><figcaption>图注</figcaption></figure>`,
    '',
    `<p align="center"><img src="img/local.png" alt="center"></p>`,
    '',
    `![win](${winLocal})`,
    '',
    `| 列 |`,
    `| --- |`,
    `| ![cell](${base}/img/cell_(1).png) |`,
    '',
    '尾行',
  ].join('\n')
  await setDoc(syntaxMd)
  await select(syntaxMd.length)
  await sleep(1200)
  const syntaxState = await ev(`(() => {
    const imgs = [...document.querySelectorAll('#editor .cm-content img:not(.cm-widgetBuffer)')].map((img) => ({
      alt: img.alt,
      src: (img.getAttribute('src') ?? '').slice(0, 80),
      complete: img.complete,
      natW: img.naturalWidth,
      w: Math.round(img.getBoundingClientRect().width),
    }));
    const failed = document.querySelectorAll('#editor .cm-md-image-failed').length;
    return { imgs, failed };
  })()`)
  report.check('括号 URL、尖括号空格、单引号标题、引用式、HTML包装图、Windows 绝对路径、表格图片全部加载成功',
    syntaxState.failed === 0 && syntaxState.imgs.length === 10
    && syntaxState.imgs.every((i) => i.complete && i.natW === 20 && i.w > 0),
    JSON.stringify(syntaxState))

  // ── 四、SVG 全方位渲染 ──────────────────────────────────────────────────────
  console.log('四、SVG 全方位渲染')
  const svgB64 = Buffer.from(SVG_NODIM).toString('base64')
  const svgMd = [
    `![net-nodim](${base}/img/nodim.svg)`,
    '',
    `![net-pct](${base}/img/pct.svg)`,
    '',
    `![local-nodim](img/local-nodim.svg)`,
    '',
    `![data-svg](data:image/svg+xml;base64,${svgB64})`,
    '',
    `<svg width="80" height="40" viewBox="0 0 80 40"><rect width="80" height="40" fill="blue"/></svg>`,
    '',
    `<svg><circle cx="20" cy="20" r="15" fill="green"/></svg>`,
    '',
    `<svg width="90" height="45" viewBox="0 0 90 45">\n  <rect width="90" height="45" style="fill:#e11d48;stroke:#000;stroke-width:2"/>\n</svg>`,
    '',
    `| svg表 |`,
    `| --- |`,
    `| ![cell-svg](${base}/img/nodim.svg) |`,
    '',
    '尾行',
  ].join('\n')
  await setDoc(svgMd)
  await select(svgMd.length)
  await sleep(1000)
  const svgState = await ev(`(() => {
    const imgs = [...document.querySelectorAll('#editor .cm-content img:not(.cm-widgetBuffer)')].map((img) => ({
      alt: img.alt,
      natW: img.naturalWidth,
      w: Math.round(img.getBoundingClientRect().width),
      h: Math.round(img.getBoundingClientRect().height),
    }));
    const inlineSvgs = [...document.querySelectorAll('#editor .cm-content svg')].map((s) => ({
      w: Math.round(s.getBoundingClientRect().width),
      h: Math.round(s.getBoundingClientRect().height),
      rectStyle: s.querySelector('rect')?.getAttribute('style') ?? '',
    }));
    const exported = window.__colamdExportDocumentHTML ? window.__colamdExportDocumentHTML() : '';
    return { imgs, inlineSvgs, exported };
  })()`)
  report.check('无 width/height、100% 宽、本地、data URI、表格内共 5 处 SVG <img> 全部非零宽渲染',
    svgState.imgs.length === 5 && svgState.imgs.every((i) => i.w > 0 && i.h > 0),
    JSON.stringify(svgState.imgs))
  report.check('3 处内联 <svg>（含无属性与带 style 块级）全部非零宽渲染且保留 SVG 样式',
    svgState.inlineSvgs.length === 3
    && svgState.inlineSvgs.every((s) => s.w > 0 && s.h > 0)
    && svgState.inlineSvgs[2].rectStyle.includes('fill:#e11d48'),
    JSON.stringify(svgState.inlineSvgs))
  report.check('导出 HTML 完整保留内联 <svg> 标签',
    (svgState.exported.match(/<svg\b/g) ?? []).length >= 3,
    svgState.exported.slice(0, 300))

  // ── 五、Mermaid 全方位渲染 ──────────────────────────────────────────────────
  console.log('五、Mermaid 全方位渲染')
  const mmdBlocks = [
    '```mermaid\ngraph TD\n  A[开始] --> B[结束]\n```',
    '```MERMAID\nflowchart LR\n  X --> Y\n```',
    '~~~mermaid\nsequenceDiagram\n  Alice->>Bob: 你好\n~~~',
    '- 列表内图表：\n\n  ```mermaid\n  classDiagram\n    Animal <|-- Duck\n  ```',
    '> ```mermaid\n> stateDiagram-v2\n>   [*] --> Idle\n> ```',
    '```mermaid\nerDiagram\n  USER ||--o{ ORDER : places\n```',
    '```mermaid\npie title 占比\n  "A" : 40\n  "B" : 60\n```',
    '```mermaid\ngantt\n  title 计划\n  section 一\n  任务 :a1, 2026-01-01, 3d\n```',
    '```mermaid\nmindmap\n  root((中心))\n    枝1\n```',
    '```mermaid\ngitGraph\n  commit\n  branch dev\n  commit\n```',
    '```mermaid\ntimeline\n  title 路线\n  2026 : 发布\n```',
    '```mermaid\njourney\n  title 体验\n  section 用\n    试: 5: 人\n```',
    '```mermaid\nquadrantChart\n  title 象限\n  x-axis 低 --> 高\n  y-axis 慢 --> 快\n  A: [0.3, 0.7]\n```',
    '```mermaid\nxychart-beta\n  title "销量"\n  x-axis ["一月", "二月"]\n  y-axis "单" 0 --> 30\n  bar [10, 20]\n```',
    '```mermaid\nflowchart TD\n  A["第一行<br/>第二行"] --> B["结束"]\n```',
  ]
  const mmdDoc = mmdBlocks.join('\n\n') + '\n\n尾行'
  await setDoc(mmdDoc)
  await select(mmdDoc.length)
  await sleep(1000)
  // 15 张图表总高度超过视口，借导出 HTML 检查全篇，同时滚动检查所有可见图表均已渲染成功
  await ev(`${VIEW}.scrollDOM.scrollTop = 0`)
  await sleep(1200)
  const mmdTop = await ev(`[...document.querySelectorAll('#editor .cm-md-mermaid')].map(m => ({ ready: m.classList.contains('cm-md-mermaid-ready'), failed: m.classList.contains('cm-md-mermaid-failed'), hasSvg: !!m.querySelector('svg'), w: Math.round(m.querySelector('svg')?.getBoundingClientRect().width ?? 0) }))`)
  await ev(`${VIEW}.scrollDOM.scrollTop = ${VIEW}.scrollDOM.scrollHeight`)
  await sleep(1200)
  const mmdBot = await ev(`[...document.querySelectorAll('#editor .cm-md-mermaid')].map(m => ({ ready: m.classList.contains('cm-md-mermaid-ready'), failed: m.classList.contains('cm-md-mermaid-failed'), hasSvg: !!m.querySelector('svg'), w: Math.round(m.querySelector('svg')?.getBoundingClientRect().width ?? 0) }))`)
  // 逐一验证每一种图表写法（含大小写、~~~、列表、引用、14种图）在单独窗口/视口内均渲染出非零宽 SVG
  const perKindResults = []
  for (let idx = 0; idx < mmdBlocks.length; idx++) {
    const single = mmdBlocks[idx] + '\n\n尾行'
    await setDoc(single)
    await select(single.length)
    await sleep(350)
    const one = await ev(`(() => {
      const m = document.querySelector('#editor .cm-md-mermaid');
      return { idx: ${idx}, ready: !!m?.classList.contains('cm-md-mermaid-ready'), failed: !!m?.classList.contains('cm-md-mermaid-failed'), hasSvg: !!m?.querySelector('svg'), w: Math.round(m?.querySelector('svg')?.getBoundingClientRect().width ?? 0), h: Math.round(m?.querySelector('svg')?.getBoundingClientRect().height ?? 0) };
    })()`)
    perKindResults.push(one)
  }
  report.check('15 种 Mermaid 图表（含大小写 MERMAID、~~~、列表、引用、全图表类型）全部渲染为 SVG',
    perKindResults.every((m) => m.ready && !m.failed && m.hasSvg && m.w > 0 && m.h > 0)
    && mmdTop.length > 0 && mmdTop.every((m) => m.hasSvg && !m.failed)
    && mmdBot.length > 0 && mmdBot.every((m) => m.hasSvg && !m.failed),
    JSON.stringify({ bad: perKindResults.filter((m) => !m.hasSvg || m.failed), mmdTopCount: mmdTop.length, mmdBotCount: mmdBot.length }))

  // 同长度修改 Mermaid 源码触发重绘 + 未闭合围栏不吞末行
  const mmdA = '```mermaid\nflowchart LR\n  Alpha --> Bravo\n```\n\n尾行'
  const mmdB = '```mermaid\nflowchart LR\n  Alpha --> ZZZZZ\n```\n\n尾行'
  await setDoc(mmdA)
  await select(mmdA.length)
  await sleep(600)
  const textA = await ev(`document.querySelector('#editor .cm-md-mermaid')?.textContent`)
  await setDoc(mmdB)
  await select(mmdB.length)
  await sleep(600)
  const textB = await ev(`document.querySelector('#editor .cm-md-mermaid')?.textContent`)
  report.check('同长度修改 Mermaid 图表代码后 SVG 同步重绘',
    textA?.includes('Bravo') && textB?.includes('ZZZZZ'),
    JSON.stringify({ textA, textB }))

  const unclosed = '```mermaid\nflowchart LR\n  A --> B'
  await setDoc(unclosed)
  await select(unclosed.length)
  await sleep(300)
  const unclosedState = await ev(`({
    mermaids: document.querySelectorAll('#editor .cm-md-mermaid').length,
    text: document.querySelector('#editor .cm-content')?.textContent,
  })`)
  report.check('未闭合的 mermaid 围栏保持代码块且不吞掉最后一行',
    unclosedState.mermaids === 0 && unclosedState.text?.includes('A --> B'),
    JSON.stringify(unclosedState))

  const errors = JSON.parse(await ev(`JSON.stringify(window.__verifyErrors ?? [])`))
  report.check('整轮运行没有渲染进程报错', errors.length === 0, JSON.stringify(errors))
} finally {
  app.stop()
  server.close()
}

report.summary()
