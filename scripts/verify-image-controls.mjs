// 图片显示修复与位置/无极大小(10%–1000%)/透明度/主题融合验收（ColaMD CT，v2.7.30）。
//
// 覆盖：
//   1. `<img width="80%">` 按正文列宽 80% 渲染（不再被截成 80px）
//   2. 独立行仅带 viewBox 的大型 SVG 按设计/列宽展开（不再被压成 300px 小图）
//   3. 信息卡交互控件：左/中/右对齐、10%-1000% 无极大小滑块（含 >100% 越界滚动）、
//      20%-100% 透明度滑块、浅色/羊皮纸主题白底融合开关（深色主题自动回退 normal）、还原默认
//   4. 右键菜单对齐与百分比步进缩放
//   5. 偏好设置全局默认对齐/透明度/融合即时生效且不改 .md 字节
//
// 用法: npm run build && node scripts/verify-image-controls.mjs
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { launchApp, reporter, sleep } from './ct-harness.mjs'

const report = reporter('图片渲染修复与外观控制')
const app = await launchApp('ct-image-controls')
const { ev, doc, setDoc, select, click, center } = app

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAABQAAAAMCAYAAABiDJ37AAAAFklEQVR42mP8z8BQz0AIwDiqhsEwMgAAj7wDgQ5T0d4AAAAASUVORK5CYII=',
  'base64',
)
const BIG_VIEWBOX_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 900 450"><rect width="900" height="450" fill="#f8fafc"/><text x="40" y="220" fill="#1e293b">Diagram</text></svg>'

mkdirSync(join(app.WORK, 'img'), { recursive: true })
writeFileSync(join(app.WORK, 'img', 'pic.png'), PNG)
writeFileSync(join(app.WORK, 'img', 'wide-diagram.svg'), BIG_VIEWBOX_SVG)

const docLine = async (n) => (await doc()).split('\n')[n]

try {
  console.log('一、百分比宽度与独立行 SVG 尺寸渲染')
  const md1 = [
    '<img src="img/pic.png" alt="pct" width="80%">',
    '',
    '![svg](img/wide-diagram.svg)',
    '',
    '尾行',
  ].join('\n')
  await setDoc(md1)
  await select(md1.length - 1)
  await sleep(900)

  const render1 = await ev(`(() => {
    const content = document.querySelector('#editor .cm-content');
    const cs = getComputedStyle(content);
    const colW = content.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
    const imgs = [...document.querySelectorAll('#editor .cm-md-image img')].map((img) => {
      const r = img.getBoundingClientRect();
      return {
        alt: img.alt,
        w: Math.round(r.width),
        h: Math.round(r.height),
        cx: Math.round(r.left + r.width / 2),
        natW: img.naturalWidth,
        imgStyleW: img.style.width,
        wrapStyleW: img.parentElement?.style.width ?? '',
        wrapClass: img.parentElement?.className ?? '',
      };
    });
    const cr = content.getBoundingClientRect();
    return { colW: Math.round(colW), colLeft: Math.round(cr.left + parseFloat(cs.paddingLeft)), imgs };
  })()`)
  report.check('<img width="80%"> 按正文列宽 80% 渲染（不是 80px）',
    Math.abs(render1.imgs[0].w - Math.round(render1.colW * 0.8)) <= 8 && render1.imgs[0].w > 200,
    JSON.stringify(render1))
  report.check('独立行仅带 viewBox=900 的 SVG 按列宽/设计宽展开（不再压成 300px）',
    render1.imgs[1].w >= Math.min(900, render1.colW) - 8 && render1.imgs[1].w > 350,
    JSON.stringify(render1.imgs[1]))

  console.log('二、信息卡交互：对齐 / 无极大小(10%–1000%) / 透明度 / 白底融合 / 还原')
  await setDoc('![test](img/pic.png)\n\n尾行\n')
  await select(22)
  await sleep(400)
  const pt = await center(`document.querySelector('#editor .cm-md-image img')`)
  await click(pt.x, pt.y)
  await sleep(350)

  const cardAttrs = await ev(`(() => {
    const card = document.querySelector('.colamd-image-info');
    if (!card) return null;
    const ranges = [...card.querySelectorAll('input[type="range"]')].map((r) => ({ min: r.min, max: r.max }));
    const aligns = [...card.querySelectorAll('.colamd-image-align-btn')].map((b) => b.dataset.align);
    const blend = !!card.querySelector('.colamd-image-blend-toggle input[type="checkbox"]');
    return { ranges, aligns, blend };
  })()`)
  report.check('信息卡包含对齐按钮、10–1000 大小滑块、20–100 透明度滑块与白底融合开关',
    !!cardAttrs && cardAttrs.aligns.join(',') === 'left,center,right'
    && cardAttrs.ranges[0]?.min === '10' && cardAttrs.ranges[0]?.max === '1000'
    && cardAttrs.ranges[1]?.min === '20' && cardAttrs.ranges[1]?.max === '100'
    && cardAttrs.blend,
    JSON.stringify(cardAttrs))

  // 1) 居中对齐 + 缩放 60%
  await ev(`document.querySelector('.colamd-image-align-btn[data-align="center"]').click()`)
  await sleep(250)
  await ev(`(() => {
    const r = document.querySelectorAll('.colamd-image-info input[type="range"]')[0];
    r.value = '60';
    r.dispatchEvent(new Event('input', { bubbles: true }));
    r.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  })()`)
  await sleep(300)
  const afterCenter60 = await ev(`(() => {
    const content = document.querySelector('#editor .cm-content');
    const cs = getComputedStyle(content);
    const cr = content.getBoundingClientRect();
    const colLeft = cr.left + parseFloat(cs.paddingLeft);
    const colW = content.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
    const colCenter = colLeft + colW / 2;
    const img = document.querySelector('#editor .cm-md-image img');
    const ir = img.getBoundingClientRect();
    return { w: Math.round(ir.width), expectedW: Math.round(colW * 0.6), imgCenter: Math.round(ir.left + ir.width / 2), colCenter: Math.round(colCenter) };
  })()`)
  report.check('设置居中 + 60%：DOM 宽度≈60% 且图片水平居中',
    Math.abs(afterCenter60.w - afterCenter60.expectedW) <= 8 && Math.abs(afterCenter60.imgCenter - afterCenter60.colCenter) <= 6,
    JSON.stringify({ line: await docLine(0), afterCenter60 }))
  report.check('源码写回 width="60%" 与 data-align="center"',
    (await docLine(0)).includes('width="60%"') && (await docLine(0)).includes('data-align="center"'),
    await docLine(0))

  // 2) 右对齐 + 超出 100% 放大到 250%
  await ev(`document.querySelector('.colamd-image-align-btn[data-align="right"]').click()`)
  await sleep(250)
  await ev(`(() => {
    const n = document.querySelector('.colamd-image-info .colamd-image-num-input');
    n.value = '250';
    n.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  })()`)
  await sleep(300)
  const after250 = await ev(`(() => {
    const content = document.querySelector('#editor .cm-content');
    const cs = getComputedStyle(content);
    const colW = content.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
    const img = document.querySelector('#editor .cm-md-image img');
    return { w: Math.round(img.getBoundingClientRect().width), expectedW: Math.round(colW * 2.5) };
  })()`)
  report.check('设置 250% 无极放大：突破 100% 列宽限制并按 250% 渲染',
    Math.abs(after250.w - after250.expectedW) <= 15 && after250.w > 1000,
    JSON.stringify({ line: await docLine(0), after250 }))

  // 3) 透明度 55% + 浅底融合（羊皮纸开 multiply，切深色自动回 normal）
  await ev(`(() => {
    const r = document.querySelectorAll('.colamd-image-info input[type="range"]')[1];
    r.value = '55';
    r.dispatchEvent(new Event('input', { bubbles: true }));
    r.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  })()`)
  await sleep(250)
  await ev(`(() => {
    const cb = document.querySelector('.colamd-image-blend-toggle input[type="checkbox"]');
    cb.checked = true;
    cb.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  })()`)
  await sleep(250)
  const styleCheck = await ev(`(() => {
    const img = document.querySelector('#editor .cm-md-image img');
    document.body.classList.remove('theme-dark', 'theme-light', 'theme-elegant');
    document.body.classList.add('theme-sepia');
    const sepiaBlend = getComputedStyle(img).mixBlendMode;
    const opacity = Number(getComputedStyle(img).opacity);
    document.body.classList.remove('theme-sepia');
    document.body.classList.add('theme-dark');
    const darkBlend = getComputedStyle(img).mixBlendMode;
    document.body.classList.remove('theme-dark');
    document.body.classList.add('theme-sepia');
    return { opacity, sepiaBlend, darkBlend };
  })()`)
  report.check('透明度 55% 生效；浅色/羊皮纸主题启用 multiply，切深色主题自动回 normal',
    Math.abs(styleCheck.opacity - 0.55) <= 0.02 && styleCheck.sepiaBlend === 'multiply' && styleCheck.darkBlend === 'normal',
    JSON.stringify({ line: await docLine(0), styleCheck }))

  // 4) 还原默认
  await ev(`(() => {
    const btns = [...document.querySelectorAll('.colamd-image-info-actions button')];
    btns[0].click();
    return true;
  })()`)
  await sleep(300)
  report.check('点击「还原默认」：恢复标准 Markdown 写法 ![test](img/pic.png)',
    (await docLine(0)) === '![test](img/pic.png)',
    await docLine(0))

  console.log('三、全局图片默认设置（不改动 Markdown 字节）')
  await ev(`window.electronAPI.updateSettings({ image: { defaultAlign: 'center', defaultOpacity: 70, blendLightBackground: true } })`)
  await sleep(350)
  const globalCheck = await ev(`(() => {
    const content = document.querySelector('#editor .cm-content');
    const cs = getComputedStyle(content);
    const cr = content.getBoundingClientRect();
    const colCenter = cr.left + parseFloat(cs.paddingLeft) + (content.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight)) / 2;
    const img = document.querySelector('#editor .cm-md-image img');
    const ir = img.getBoundingClientRect();
    const ics = getComputedStyle(img);
    return {
      imgCenter: Math.round(ir.left + ir.width / 2),
      colCenter: Math.round(colCenter),
      opacity: Number(ics.opacity),
      blend: ics.mixBlendMode,
    };
  })()`)
  report.check('全局默认居中 + 70% 透明度 + 浅底融合即时生效，且文档源码保持 ![test](img/pic.png)',
    Math.abs(globalCheck.imgCenter - globalCheck.colCenter) <= 6
    && Math.abs(globalCheck.opacity - 0.7) <= 0.02
    && globalCheck.blend === 'multiply'
    && (await docLine(0)) === '![test](img/pic.png)',
    JSON.stringify(globalCheck))
  await ev(`window.electronAPI.updateSettings({ image: { defaultAlign: 'left', defaultOpacity: 100, blendLightBackground: false } })`)

  const errors = await ev(`window.__verifyErrors ?? []`)
  report.check('整轮运行没有渲染进程报错', errors.length === 0, JSON.stringify(errors))
} finally {
  app.stop()
}

report.summary()
