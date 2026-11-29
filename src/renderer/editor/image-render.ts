// ColaMD CT：渲染端图片加载增强（防盗链 no-referrer、远程兜底、SVG 零宽保护）。
//
// 正文 ImageWidget、HTML 块里的 <img> 以及表格单元格里的图片共用这一份逻辑。

const CACHE_LIMIT = 100
const remoteBlobCache = new Map<string, string>()
const inFlightRemote = new Map<string, Promise<string | null>>()

function cacheBlobUrl(url: string, blobUrl: string): void {
  if (remoteBlobCache.has(url)) {
    const existing = remoteBlobCache.get(url)!
    remoteBlobCache.delete(url)
    if (existing !== blobUrl) URL.revokeObjectURL(existing)
  } else if (remoteBlobCache.size >= CACHE_LIMIT) {
    const oldest = remoteBlobCache.keys().next().value
    if (oldest) {
      const oldBlob = remoteBlobCache.get(oldest)
      remoteBlobCache.delete(oldest)
      if (oldBlob) URL.revokeObjectURL(oldBlob)
    }
  }
  remoteBlobCache.set(url, blobUrl)
}

async function fetchRemoteBlobUrl(url: string): Promise<string | null> {
  const cached = remoteBlobCache.get(url)
  if (cached) return cached
  let pending = inFlightRemote.get(url)
  if (!pending) {
    pending = (async () => {
      try {
        const res = await window.electronAPI?.fetchRemoteImage?.(url)
        if (!res || !res.ok || !res.bytes) return null
        const blobUrl = URL.createObjectURL(new Blob([res.bytes], { type: res.mime || 'image/png' }))
        cacheBlobUrl(url, blobUrl)
        return blobUrl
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

/**
 * 无 width/height 属性或 width="100%" 的 SVG 作为 <img> 放进 inline-block 容器时，
 * Chromium 常将其布局宽度塌缩为 0px。图片加载完成后若检测宽度 < 1 且有自然宽度，补上像素宽度。
 */
export function fixZeroWidthSvgImg(img: HTMLImageElement): boolean {
  if (img.hasAttribute('width') || img.style.width) return false
  if (img.naturalWidth <= 0) return false
  const applyIfCollapsed = (): boolean => {
    if (!img.isConnected || img.hasAttribute('width') || img.style.width) return false
    if (img.getBoundingClientRect().width >= 1) return false
    img.style.width = `${img.naturalWidth}px`
    return true
  }
  if (applyIfCollapsed()) return true
  requestAnimationFrame(() => {
    void applyIfCollapsed()
  })
  return false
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
    fixZeroWidthSvgImg(img)
    callbacks.onLoad?.()
  })

  img.addEventListener('error', () => {
    if (!fallbackAttempted && /^https?:\/\//i.test(url) && typeof window !== 'undefined' && typeof window.electronAPI?.fetchRemoteImage === 'function') {
      fallbackAttempted = true
      void fetchRemoteBlobUrl(url).then((blobUrl) => {
        if (!blobUrl) {
          callbacks.onFinalError?.()
          return
        }
        img.src = blobUrl
      })
      return
    }
    callbacks.onFinalError?.()
  })

  const cached = remoteBlobCache.get(url)
  img.src = cached ?? url
}
