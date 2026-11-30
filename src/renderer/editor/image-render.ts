// ColaMD CT：渲染端图片加载增强（防盗链 no-referrer、远程兜底、SVG 零宽保护）。
//
// 正文 ImageWidget、HTML 块里的 <img> 以及表格单元格里的图片共用这一份逻辑。

const CACHE_LIMIT = 100
const remoteBlobCache = new Map<string, { blobUrl: string; mime: string }>()
const inFlightRemote = new Map<string, Promise<{ blobUrl: string; mime: string } | null>>()

function cacheBlobUrl(url: string, entry: { blobUrl: string; mime: string }): void {
  if (remoteBlobCache.has(url)) {
    const existing = remoteBlobCache.get(url)!
    remoteBlobCache.delete(url)
    if (existing.blobUrl !== entry.blobUrl) URL.revokeObjectURL(existing.blobUrl)
  } else if (remoteBlobCache.size >= CACHE_LIMIT) {
    const oldest = remoteBlobCache.keys().next().value
    if (oldest) {
      const oldEntry = remoteBlobCache.get(oldest)
      remoteBlobCache.delete(oldest)
      if (oldEntry) URL.revokeObjectURL(oldEntry.blobUrl)
    }
  }
  remoteBlobCache.set(url, entry)
}

async function fetchRemoteBlobUrl(url: string): Promise<{ blobUrl: string; mime: string } | null> {
  const cached = remoteBlobCache.get(url)
  if (cached) return cached
  let pending = inFlightRemote.get(url)
  if (!pending) {
    pending = (async () => {
      try {
        const res = await window.electronAPI?.fetchRemoteImage?.(url)
        if (!res || !res.ok || !res.bytes) return null
        const mime = res.mime || 'image/png'
        const blobUrl = URL.createObjectURL(new Blob([res.bytes], { type: mime }))
        const entry = { blobUrl, mime }
        cacheBlobUrl(url, entry)
        return entry
      } catch {
        return null
      } finally {
        inFlightRemote.delete(url)
      }
    })()
    inFlightRemote.set(url, pending)
  }
  return pending
}

function hasExplicitImageWidth(img: HTMLImageElement): boolean {
  const attrW = img.getAttribute('width')
  if (attrW && !attrW.trim().endsWith('%')) return true
  const wrap = img.closest<HTMLElement>('.cm-md-image')
  if (img.dataset.autoSvgWidth === '1' || wrap?.dataset.autoSvgWidth === '1') return false
  if (img.style.width) return true
  return Boolean(wrap?.style.width)
}

function isSvgImage(img: HTMLImageElement, url: string): boolean {
  if ((img.dataset.mime ?? '').toLowerCase().includes('svg')) return true
  const target = url || img.dataset.originalSrc || img.src
  if (/^data:image\/svg\+xml/i.test(target)) return true
  const clean = target.split(/[?#]/)[0] ?? target
  return /\.svg$/i.test(clean)
}

function parseSvgIntrinsicWidth(svgText: string): { kind: 'px'; px: number } | { kind: 'percent' } | null {
  const tagMatch = /<svg\b([^>]*)>/i.exec(svgText)
  if (!tagMatch) return null
  const attrs = tagMatch[1]
  const wAttr = /\bwidth\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attrs)
  const wVal = (wAttr?.[1] ?? wAttr?.[2] ?? wAttr?.[3] ?? '').trim()
  if (wVal) {
    if (wVal.endsWith('%')) return { kind: 'percent' }
    const num = Number.parseFloat(wVal)
    if (Number.isFinite(num) && num > 0) return { kind: 'px', px: Math.round(num) }
  }
  const vbAttr = /\bviewBox\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(attrs)
  const vbVal = (vbAttr?.[1] ?? vbAttr?.[2] ?? '').trim()
  if (vbVal) {
    const parts = vbVal.split(/[\s,]+/).map(Number)
    if (parts.length === 4 && Number.isFinite(parts[2]) && parts[2] > 0) {
      return { kind: 'px', px: Math.round(parts[2]) }
    }
  }
  return null
}

async function resolveSvgWidthAsync(img: HTMLImageElement, url: string, onResolved?: () => void): Promise<void> {
  if (!img.isConnected || hasExplicitImageWidth(img)) return
  const standalone = Boolean(img.closest('.cm-md-image-standalone'))
  const collapsed = img.getBoundingClientRect().width < 1
  if (!collapsed && !(standalone && (img.naturalWidth === 300 || img.naturalWidth <= 0))) return

  let resolvedWidth: string | null = null
  try {
    const srcToFetch = img.currentSrc || img.src || url
    const res = await fetch(srcToFetch)
    if (res.ok) {
      const text = await res.text()
      const parsed = parseSvgIntrinsicWidth(text)
      if (parsed?.kind === 'px') resolvedWidth = `${parsed.px}px`
      else if (parsed?.kind === 'percent' && standalone) resolvedWidth = '100%'
    }
  } catch {
    // 跨域远程 SVG 无法读取源码时走下方兜底
  }

  if (!resolvedWidth && standalone && (collapsed || img.naturalWidth === 300)) {
    resolvedWidth = '100%'
  }
  if (!resolvedWidth || !img.isConnected || hasExplicitImageWidth(img)) return
  const wrap = img.closest<HTMLElement>('.cm-md-image-standalone')
  if (wrap) {
    wrap.style.width = resolvedWidth
    wrap.style.maxWidth = '100%'
    wrap.dataset.autoSvgWidth = '1'
    img.dataset.autoSvgWidth = '1'
    img.style.width = '100%'
  } else {
    img.dataset.autoSvgWidth = '1'
    img.style.width = resolvedWidth
  }
  onResolved?.()
}

/**
 * 无 width/height 属性或 width="100%" 的 SVG 作为 <img> 放进 inline-block 容器时，
 * Chromium 常将其布局宽度塌缩为 0px（或被压成默认 300px）。
 * 图片加载完成后若检测宽度 < 1 或独立行 SVG 被压成 300px，按自然宽度 / viewBox 自动修正。
 */
export function fixZeroWidthSvgImg(img: HTMLImageElement, onAsyncResize?: () => void): boolean {
  if (hasExplicitImageWidth(img)) return false
  const url = img.dataset.originalSrc || img.src
  const svg = isSvgImage(img, url)

  const applyIfCollapsed = (): boolean => {
    if (!img.isConnected || hasExplicitImageWidth(img)) return false
    if (img.getBoundingClientRect().width >= 1) return false
    if (img.naturalWidth > 0) {
      if (svg) img.dataset.autoSvgWidth = '1'
      img.style.width = `${img.naturalWidth}px`
      return true
    }
    return false
  }

  let applied = false
  if (img.naturalWidth > 0) {
    applied = applyIfCollapsed()
    if (!applied) {
      requestAnimationFrame(() => {
        if (applyIfCollapsed()) onAsyncResize?.()
      })
    }
  }
  if (svg) {
    if (img.isConnected) {
      void resolveSvgWidthAsync(img, url, onAsyncResize)
    } else {
      requestAnimationFrame(() => {
        void resolveSvgWidthAsync(img, url, onAsyncResize)
      })
    }
  }
  return applied
}

export interface ImageLoadCallbacks {
  onLoad?: () => void
  onFinalError?: () => void
}

/** 给 <img> 挂载 no-referrer、SVG 零宽保护以及 http(s) 远程兜底抓取。 */
export function attachImageLoading(img: HTMLImageElement, url: string, callbacks: ImageLoadCallbacks = {}): void {
  img.referrerPolicy = 'no-referrer'
  img.dataset.originalSrc = url
  let fallbackAttempted = false

  img.addEventListener('load', () => {
    fixZeroWidthSvgImg(img, callbacks.onLoad)
    callbacks.onLoad?.()
  })

  img.addEventListener('error', () => {
    if (!fallbackAttempted && /^https?:\/\//i.test(url) && typeof window !== 'undefined' && typeof window.electronAPI?.fetchRemoteImage === 'function') {
      fallbackAttempted = true
      void fetchRemoteBlobUrl(url).then((entry) => {
        if (!entry) {
          callbacks.onFinalError?.()
          return
        }
        img.dataset.mime = entry.mime
        img.src = entry.blobUrl
      })
      return
    }
    callbacks.onFinalError?.()
  })

  const cached = remoteBlobCache.get(url)
  if (cached) {
    img.dataset.mime = cached.mime
    img.src = cached.blobUrl
  } else {
    img.src = url
  }
}
