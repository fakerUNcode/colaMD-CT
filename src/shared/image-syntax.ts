// 图片的两种源码写法：Markdown 的 `![alt](src)`，和 HTML 的 `<img src alt width>`。
//
// 图片缩放、对齐、透明度或白底融合后属性要有地方存。Markdown 写法带不了这些信息，
// 所以设置过显示属性的图片改写成单行 `<img>` 标签
// （Typora 缩放图片后也是把图片改写成 HTML 标签；GitHub、Pandoc、Obsidian 都认这个写法）。
// 解析与改写只有这一份：渲染层（正文与表格格子）、右键菜单、信息卡、Word 导出都认它。

export type ImageAlign = 'left' | 'center' | 'right'
export type ImageBlend = 'normal' | 'multiply'

export const IMAGE_PERCENT_MIN = 10
export const IMAGE_PERCENT_MAX = 1000
export const IMAGE_OPACITY_MIN = 20
export const IMAGE_OPACITY_MAX = 100

/** 整段源码就是一个 `<img …>` 标签。 */
export const IMG_TAG_RE = /^<\s*img\b[^>]*>$/i

/** 解码 HTML 属性里的常见字符实体（尤其是 URL 查询参数中的 &amp;）。 */
export function decodeHtmlEntities(value: string): string {
  return value
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#0*39;|&#x0*27;/gi, "'")
}

/** `<img>` 标签里一个属性的值（双引号 / 单引号 / 不加引号都认）。 */
export function imgAttr(tag: string, name: string): string | undefined {
  const match = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(tag)
  if (!match) return undefined
  return decodeHtmlEntities(match[1] ?? match[2] ?? match[3] ?? '')
}

export interface ImageSource {
  form: 'markdown' | 'html'
  /** 文件里写的地址，原样（相对路径就是相对路径）。 */
  src: string
  alt: string
  title?: string
  /** `<img width>` 或 `style="width: Npx"` 里的显式像素宽度；百分比写法不落在这里。 */
  width?: number
  /** `<img width="75%">` / `style="width: 75%"` / `style="zoom: 75%"` 的百分比宽度。 */
  widthPercent?: number
  /** 独立行图片的对齐方式。 */
  align?: ImageAlign
  /** 显式透明度（0.2–1，未设置或为 1 时省略）。 */
  opacity?: number
  /** 浅色主题混合模式覆盖。 */
  blend?: ImageBlend
  /** 保留的非受管 inline style 属性（若有）。 */
  style?: string
}

export interface ImageAttrsPatch {
  width?: number | null
  widthPercent?: number | null
  align?: ImageAlign | null
  opacity?: number | null
  blend?: ImageBlend | null
}

/**
 * 扫描一段带平衡圆括号、尖括号及三种标题写法（"…" / '…' / (…)）的 Markdown 图片语法：
 * `![alt](src)` / `![alt](<src> "title")` / `![alt](https://a.com/x_(1).png 'title')`。
 */
export function matchMarkdownImageAt(input: string, from = 0): { end: number; alt: string; src: string; title?: string } | null {
  if (input[from] !== '!' || input[from + 1] !== '[') return null
  let i = from + 2
  while (i < input.length) {
    if (input[i] === '\\' && i + 1 < input.length) {
      i += 2
      continue
    }
    if (input[i] === ']') break
    if (input[i] === '\n') return null
    i++
  }
  if (i >= input.length || input[i + 1] !== '(') return null
  const alt = input.slice(from + 2, i)
  let j = i + 2
  while (j < input.length && (input[j] === ' ' || input[j] === '\t')) j++
  if (j >= input.length) return null

  let src = ''
  if (input[j] === '<') {
    j++
    const start = j
    while (j < input.length && input[j] !== '>' && input[j] !== '\n') {
      if (input[j] === '\\' && j + 1 < input.length) j += 2
      else j++
    }
    if (input[j] !== '>') return null
    src = input.slice(start, j)
    j++
  } else {
    const start = j
    let depth = 0
    while (j < input.length) {
      const ch = input[j]
      if (ch === '\\' && j + 1 < input.length) {
        j += 2
        continue
      }
      if (/\s/.test(ch)) break
      if (ch === '(') {
        depth++
      } else if (ch === ')') {
        if (depth === 0) break
        depth--
      }
      j++
    }
    src = input.slice(start, j)
    if (!src || depth !== 0) return null
  }

  while (j < input.length && (input[j] === ' ' || input[j] === '\t')) j++
  let title: string | undefined
  if (j < input.length && (input[j] === '"' || input[j] === "'" || input[j] === '(')) {
    const closeQuote = input[j] === '(' ? ')' : input[j]
    j++
    const tStart = j
    while (j < input.length && input[j] !== closeQuote && input[j] !== '\n') {
      if (input[j] === '\\' && j + 1 < input.length) j += 2
      else j++
    }
    if (input[j] !== closeQuote) return null
    title = input.slice(tStart, j)
    j++
    while (j < input.length && (input[j] === ' ' || input[j] === '\t')) j++
  }

  if (input[j] !== ')') return null
  return { end: j + 1, alt, src, ...(title !== undefined && title !== '' ? { title } : {}) }
}

export function parseMarkdownImage(source: string): { alt: string; src: string; title?: string } | null {
  const trimmed = source.trim()
  const match = matchMarkdownImageAt(trimmed, 0)
  if (!match || match.end !== trimmed.length) return null
  return { alt: match.alt, src: match.src, ...(match.title !== undefined ? { title: match.title } : {}) }
}

const MANAGED_STYLE_PROPS = new Set([
  'display',
  'margin',
  'margin-left',
  'margin-right',
  'width',
  'max-width',
  'opacity',
  'mix-blend-mode',
  'zoom',
])

function parseWidthToken(raw: string | undefined): { width?: number; widthPercent?: number } {
  if (!raw) return {}
  const pct = /^\s*(\d+(?:\.\d+)?)\s*%\s*$/i.exec(raw)
  if (pct) {
    const val = Math.round(Number.parseFloat(pct[1]))
    return val > 0 ? { widthPercent: val } : {}
  }
  const px = /^\s*(\d+(?:\.\d+)?)\s*(?:px)?\s*$/i.exec(raw)
  if (px) {
    const val = Math.round(Number.parseFloat(px[1]))
    return val > 0 ? { width: val } : {}
  }
  return {}
}

function parseStyleEntries(raw: string | undefined): Array<[string, string]> {
  if (!raw) return []
  const entries: Array<[string, string]> = []
  for (const part of raw.split(';')) {
    const colon = part.indexOf(':')
    if (colon <= 0) continue
    const prop = part.slice(0, colon).trim().toLowerCase()
    const val = part.slice(colon + 1).trim()
    if (prop && val) entries.push([prop, val])
  }
  return entries
}

function parseAlignFromStyle(styleMap: Map<string, string>): ImageAlign | undefined {
  const margin = styleMap.get('margin')?.toLowerCase().replace(/\s+/g, ' ')
  const ml = styleMap.get('margin-left')?.toLowerCase()
  const mr = styleMap.get('margin-right')?.toLowerCase()
  const display = styleMap.get('display')?.toLowerCase()
  if (margin === '0 auto' || margin === '0px auto' || (ml === 'auto' && mr === 'auto')) return 'center'
  if (ml === 'auto' && (mr === undefined || mr === '0' || mr === '0px')) return 'right'
  if (mr === 'auto' && display === 'block' && (ml === undefined || ml === '0' || ml === '0px')) return 'left'
  return undefined
}

function parseOpacityValue(raw: string | undefined): number | undefined {
  if (!raw) return undefined
  const num = Number.parseFloat(raw)
  if (!Number.isFinite(num) || num <= 0 || num >= 1) return undefined
  const clamped = Math.min(1, Math.max(IMAGE_OPACITY_MIN / 100, Math.round(num * 100) / 100))
  return clamped < 1 ? clamped : undefined
}

/** 一段图片源码（两种写法都认）；不是图片返回 null。 */
export function imageSource(source: string): ImageSource | null {
  const trimmed = source.trim()
  const markdown = parseMarkdownImage(trimmed)
  if (markdown) {
    return {
      form: 'markdown',
      src: markdown.src,
      alt: markdown.alt,
      ...(markdown.title !== undefined ? { title: markdown.title } : {}),
    }
  }
  if (IMG_TAG_RE.test(trimmed)) {
    const styleEntries = parseStyleEntries(imgAttr(trimmed, 'style'))
    const styleMap = new Map(styleEntries)

    const widthFromAttr = parseWidthToken(imgAttr(trimmed, 'width'))
    const widthFromStyle = parseWidthToken(styleMap.get('width') ?? styleMap.get('zoom'))
    const width = widthFromAttr.width ?? widthFromStyle.width
    const widthPercent = widthFromAttr.widthPercent ?? widthFromStyle.widthPercent

    const rawAlign = (imgAttr(trimmed, 'data-align') ?? imgAttr(trimmed, 'align') ?? '').toLowerCase()
    const align: ImageAlign | undefined =
      rawAlign === 'left' || rawAlign === 'center' || rawAlign === 'right'
        ? rawAlign
        : parseAlignFromStyle(styleMap)

    const opacity = parseOpacityValue(styleMap.get('opacity') ?? imgAttr(trimmed, 'data-opacity'))

    const rawBlend = (imgAttr(trimmed, 'data-blend') ?? styleMap.get('mix-blend-mode') ?? '').toLowerCase()
    const blend: ImageBlend | undefined = rawBlend === 'multiply' || rawBlend === 'normal' ? rawBlend : undefined

    const extraStyle = styleEntries
      .filter(([prop]) => !MANAGED_STYLE_PROPS.has(prop))
      .map(([prop, val]) => `${prop}: ${val}`)
      .join('; ')

    const title = imgAttr(trimmed, 'title')
    return {
      form: 'html',
      src: imgAttr(trimmed, 'src') ?? '',
      alt: imgAttr(trimmed, 'alt') ?? '',
      ...(title !== undefined ? { title } : {}),
      ...(width !== undefined ? { width } : {}),
      ...(widthPercent !== undefined ? { widthPercent } : {}),
      ...(align !== undefined ? { align } : {}),
      ...(opacity !== undefined ? { opacity } : {}),
      ...(blend !== undefined ? { blend } : {}),
      ...(extraStyle ? { style: extraStyle } : {}),
    }
  }
  return null
}

const escapeAttr = (value: string): string => value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;')

const MANAGED_ATTR_RE = /\s(?:width|height|data-align|align|data-blend|data-opacity|style)\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi

/**
 * 更新图片源码的显示属性（像素宽度、百分比宽度、对齐、透明度、浅底融合）。
 * 当所有显示覆盖均被清除、且地址与替代文字可由标准 Markdown 表达时，还原为 `![alt](src)`。
 */
export function writeImageAttrs(source: string, patch: ImageAttrsPatch): string {
  const info = imageSource(source)
  if (!info) return source

  let width = info.width
  let widthPercent = info.widthPercent
  let align = info.align
  let opacity = info.opacity
  let blend = info.blend

  if (patch.width !== undefined) {
    width = patch.width !== null && patch.width > 0 ? Math.round(patch.width) : undefined
    if (width !== undefined) widthPercent = undefined
  }
  if (patch.widthPercent !== undefined) {
    widthPercent = patch.widthPercent !== null && patch.widthPercent > 0
      ? Math.min(IMAGE_PERCENT_MAX, Math.max(IMAGE_PERCENT_MIN, Math.round(patch.widthPercent)))
      : undefined
    if (widthPercent !== undefined) width = undefined
  }
  if (patch.align !== undefined) {
    align = patch.align ?? undefined
  }
  if (patch.opacity !== undefined) {
    opacity = patch.opacity !== null && patch.opacity > 0 && patch.opacity < 1
      ? Math.min(1, Math.max(IMAGE_OPACITY_MIN / 100, Math.round(patch.opacity * 100) / 100))
      : undefined
    if (opacity !== undefined && opacity >= 1) opacity = undefined
  }
  if (patch.blend !== undefined) {
    blend = patch.blend ?? undefined
  }

  const hasOverrides = width !== undefined || widthPercent !== undefined || align !== undefined || opacity !== undefined || blend !== undefined || !!info.style
  if (info.form === 'markdown' && !hasOverrides) return source

  const bare = info.form === 'html'
    ? source.trim().replace(MANAGED_ATTR_RE, '').replace(/\s*\/?>$/, '')
    : `<img src="${escapeAttr(info.src)}" alt="${escapeAttr(info.alt)}"${info.title !== undefined ? ` title="${escapeAttr(info.title)}"` : ''}`

  if (!hasOverrides) {
    const restWithoutCore = bare
      .replace(/^<\s*img\b/i, '')
      .replace(/\s(?:src|alt)\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
      .trim()
    const plain = !restWithoutCore && info.title === undefined && !/[()\s<>\\]/.test(info.src) && !/[\[\]\\]/.test(info.alt)
    return plain ? `![${info.alt}](${info.src})` : `${bare}>`
  }

  const attrs: string[] = []
  if (width !== undefined) attrs.push(`width="${width}"`)
  else if (widthPercent !== undefined) attrs.push(`width="${widthPercent}%"`)
  if (align !== undefined) attrs.push(`data-align="${align}"`)
  if (blend !== undefined) attrs.push(`data-blend="${blend}"`)

  const styleParts: string[] = []
  if (align === 'center') {
    styleParts.push('display: block', 'margin: 0 auto')
  } else if (align === 'right') {
    styleParts.push('display: block', 'margin-left: auto', 'margin-right: 0')
  } else if (align === 'left') {
    styleParts.push('display: block', 'margin-right: auto', 'margin-left: 0')
  }
  if (widthPercent !== undefined && widthPercent > 100) {
    styleParts.push('max-width: none')
  }
  if (opacity !== undefined && opacity < 1) {
    styleParts.push(`opacity: ${opacity}`)
  }
  if (blend === 'multiply') {
    styleParts.push('mix-blend-mode: multiply')
  }
  if (info.style) {
    styleParts.push(info.style)
  }
  if (styleParts.length > 0) {
    attrs.push(`style="${escapeAttr(`${styleParts.join('; ')};`)}"`)
  }

  return `${bare}${attrs.length > 0 ? ' ' + attrs.join(' ') : ''}>`
}

/**
 * 给图片源码写上显式宽度（width 为 null = 去掉，回到按图片自身大小显示）。
 *
 *   `![图](a.png)`                        + 300 → `<img src="a.png" alt="图" width="300">`
 *   `<img src="a.png" alt="图" width="300">` + 150 → `<img src="a.png" alt="图" width="150">`
 *   同上                                   + null → `![图](a.png)`
 *
 * 去掉宽度时如果地址或替代文字里有 Markdown 写法放不下的字符（空格、括号…），就留着标签。
 */
export function writeImageWidth(source: string, width: number | null): string {
  return writeImageAttrs(source, { width, widthPercent: null })
}

/** 图片右键菜单里由渲染端执行的动作（改文档的那几个）。其余的（复制 / 打开 / 定位 / 另存）在主进程直接做。 */
export type ImageMenuAction =
  | 'zoomIn'
  | 'zoomOut'
  | 'actualSize'
  | 'alignLeft'
  | 'alignCenter'
  | 'alignRight'
  | 'resetDisplay'
  | 'editSource'
  | 'imageInfo'

/** 右键时图片的现场（渲染端 → 主进程）：主进程据此决定菜单里哪些项可用。 */
export interface ImageMenuRequest {
  /** 图片源码在文档里的区间。 */
  from: number
  to: number
  /** 绝对地址（复制图片、打开、在文件夹中显示用）。 */
  src: string
  /** 文件里写的地址，原样（复制图片地址用）。 */
  rawSrc: string
  local: boolean
  canZoomIn: boolean
  canZoomOut: boolean
  canActualSize: boolean
  /** 是否独占一行（行内图片不提供对齐选项）。 */
  standalone: boolean
  /** 当前显式对齐方式（若有）。 */
  align?: ImageAlign
  /** 是否有任何显式外观覆盖（宽度/对齐/透明度/融合）。 */
  canResetDisplay: boolean
  /** 是正文里的图片（点一下有信息卡）。表格格子里的图片没有卡，就不给「图片信息」这一项。 */
  hasInfoCard: boolean
}
