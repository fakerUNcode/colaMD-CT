// ColaMD CT：图片摄取与图床上传（全部在主进程做）。
//
// 为什么不在渲染端发请求：渲染端有 CSP 管着，也不该拿到图床的 token；
// 文件复制、重名去重这些事本来就发生在文件系统里。渲染端只把字节递过来，
// 拿回一段能直接写进 `![](...)` 的地址。
//
// 地址的三种形态，对应 Typora 的三种插入策略：
//   upload    → 图床 URL（http(s)）
//   copy      → 相对路径（文档目录/copyDir/文件名），遵循官方版「保存时不动用户字节」
//               的便携路径不变量——文件里写相对路径，显示靠 file:// 基准解析
//   reference → 原样路径（拖拽已有文件时才有意义；剪贴板字节无路径可引用，退回 copy）
//
// 上传失败一律降级为本地副本而不是丢弃：宁可落一张本地图，不让用户的截图消失。

import { app, dialog, BrowserWindow, net } from 'electron'
import { join, dirname, extname, basename } from 'path'
import { mkdir, writeFile, readFile, rm, stat } from 'fs/promises'
import { createHash } from 'crypto'
import { getSettings, type ImageInsertBehavior } from './settings'
import { parseMarkdownImage, imgAttr } from '../shared/image-syntax'

export interface ImageIngestPayload {
  name: string
  mime: string
  bytes: ArrayBuffer
  /** 当前文档绝对路径；未命名文档为 null。 */
  docPath: string | null
  /** 拖拽已有文件时的原路径；剪贴板粘贴为 null。 */
  sourcePath?: string | null
}

export interface PickedImage {
  name: string
  mime: string
  bytes: ArrayBuffer
  sourcePath: string
}

export type ImageIngestResult =
  | { ok: true; src: string; warning?: string }
  | { ok: false; error: string }

const MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.avif': 'image/avif',
}

const EXT_BY_MIME: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/svg+xml': '.svg',
  'image/bmp': '.bmp',
  'image/x-icon': '.ico',
  'image/avif': '.avif',
}

function hash8(bytes: ArrayBuffer): string {
  return createHash('sha256').update(new Uint8Array(bytes)).digest('hex').slice(0, 8)
}

function today(): string {
  const now = new Date()
  const mm = String(now.getMonth() + 1).padStart(2, '0')
  const dd = String(now.getDate()).padStart(2, '0')
  return `${now.getFullYear()}${mm}${dd}`
}

/** 清成一段能当文件名的文字：去掉路径、非法字符，空了就叫 image。 */
function sanitizeName(name: string, mime: string): string {
  let base = basename(name || '').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').trim()
  if (!base) base = 'image'
  if (!extname(base)) base += EXT_BY_MIME[mime] ?? '.png'
  return base.slice(0, 120)
}

/** 按 settings.namePattern 生成文件名。 */
function applyNamePattern(pattern: string, fileName: string, digest: string): string {
  const ext = extname(fileName)
  const stem = fileName.slice(0, fileName.length - ext.length)
  const mapped = pattern
    .replaceAll('{name}', stem)
    .replaceAll('{hash}', digest)
    .replaceAll('{date}', today())
  const cleaned = mapped.replace(/[\\/:*?"<>|\s]/g, '-')
  return `${cleaned || stem || 'image'}${ext}`
}

/** 已存在就 -2、-3 往后排，别静默覆盖用户磁盘上同名的图。 */
async function dedupedPath(dir: string, fileName: string): Promise<string> {
  const ext = extname(fileName)
  const stem = fileName.slice(0, fileName.length - ext.length)
  let candidate = join(dir, fileName)
  for (let i = 2; ; i++) {
    try {
      await stat(candidate)
      candidate = join(dir, `${stem}-${i}${ext}`)
    } catch {
      return candidate
    }
  }
}

/** 复制到文档目录（或无标题文档时 ~/.colamd/images）。返回应写进 markdown 的地址。 */
async function copyToLocal(payload: ImageIngestPayload): Promise<string> {
  const settings = getSettings().image
  const digest = hash8(payload.bytes)
  const fileName = applyNamePattern(settings.namePattern, sanitizeName(payload.name, payload.mime), digest)

  if (payload.docPath) {
    const dir = join(dirname(payload.docPath), settings.copyDir || 'assets')
    await mkdir(dir, { recursive: true })
    // 拖拽已有文件且就在目标位置：直接返回原相对名，不用写第二份
    const target = await dedupedPath(dir, fileName)
    await writeFile(target, Buffer.from(payload.bytes))
    const relative = `${(settings.copyDir || 'assets').replaceAll('\\', '/')}/${basename(target)}`
    // 源码里的图片地址不能带裸空格（`![](a b.png)` 会被解析器截断），空格转 %20；
    // 渲染端的 file:// 基准解析会把它解回真实文件名。中文等非 ASCII 字符不用动。
    return relative.replaceAll(' ', '%20')
  }

  // 未命名文档没有「文档目录」可相对，落到 ~/.colamd/images/yyyyMM/，先写绝对路径，
  // 用户另存文档后可以再用「复制到本地」重新落一份相对的。
  const now = new Date()
  const monthDir = join(app.getPath('home'), '.colamd', 'images', `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}`)
  await mkdir(monthDir, { recursive: true })
  const target = await dedupedPath(monthDir, fileName)
  await writeFile(target, Buffer.from(payload.bytes))
  return target.replaceAll('\\', '/')
}

// ─── 上传：各家图床 ───────────────────────────────────────────────────────────

async function fetchWithTimeout(url: string, init: RequestInit, timeoutMs = 60000): Promise<Response> {
  return net.fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) })
}

/** 规范化图床返回的地址：剥离可能包裹的 Markdown / <img>，并验证必须是合法网络或根路径 URL。 */
export function normalizeUploadedUrl(raw: string): string {
  let value = raw.trim().replace(/^<|>$/g, '')
  const md = parseMarkdownImage(value)
  if (md) {
    value = md.src
  } else if (/^<\s*img\b/i.test(value)) {
    value = imgAttr(value, 'src') ?? ''
  }
  value = value.trim()
  if (/^https?:\/\/\S/i.test(value) || value.startsWith('/')) {
    return value
  }
  throw new Error(`图床返回的不是有效图片链接：${raw.slice(0, 120)}`)
}

function normalizePicGoServerUrl(raw: string): string {
  const trimmed = (raw || 'http://127.0.0.1:36677/upload').trim()
  try {
    const parsed = new URL(trimmed)
    if (parsed.pathname === '/' || parsed.pathname === '') {
      parsed.pathname = '/upload'
    }
    return parsed.href
  } catch {
    return trimmed
  }
}

function extractPicGoResultUrl(body: unknown): string | undefined {
  if (!body || typeof body !== 'object') return undefined
  const record = body as { result?: unknown; fullResult?: unknown }
  const tryPick = (item: unknown): string | undefined => {
    if (typeof item === 'string' && item.trim()) return item
    if (item && typeof item === 'object') {
      const obj = item as Record<string, unknown>
      for (const key of ['imgUrl', 'url', 'src', 'link']) {
        if (typeof obj[key] === 'string' && (obj[key] as string).trim()) return obj[key] as string
      }
    }
    return undefined
  }
  if (Array.isArray(record.result)) {
    for (const item of record.result) {
      const picked = tryPick(item)
      if (picked) return picked
    }
  } else {
    const picked = tryPick(record.result)
    if (picked) return picked
  }
  if (Array.isArray(record.fullResult)) {
    for (const item of record.fullResult) {
      const picked = tryPick(item)
      if (picked) return picked
    }
  }
  return undefined
}

/** PicGo 桌面版自带的 HTTP 服务：POST {list:[本地临时文件路径]} → result:[url]。 */
async function uploadViaPicGo(bytes: ArrayBuffer, fileName: string, url: string): Promise<string> {
  const endpoint = normalizePicGoServerUrl(url)
  const tempDir = join(app.getPath('temp'), 'colamd-ct-upload')
  await mkdir(tempDir, { recursive: true })
  const tempPath = join(tempDir, `${Date.now()}-${fileName}`)
  await writeFile(tempPath, Buffer.from(bytes))
  try {
    const response = await fetchWithTimeout(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ list: [tempPath] }),
    })
    const body = (await response.json()) as { success?: boolean; result?: unknown; fullResult?: unknown; message?: string }
    const url_out = extractPicGoResultUrl(body)
    if (!response.ok || body.success === false || !url_out) {
      throw new Error(body.message || `PicGo 响应异常（HTTP ${response.status}）。确认 PicGo 正在运行、Server 已开启。`)
    }
    return normalizeUploadedUrl(url_out)
  } finally {
    void rm(tempPath, { force: true }).catch(() => {})
  }
}

/** GitHub 仓库图床：PUT contents API。 */
async function uploadViaGitHub(bytes: ArrayBuffer, fileName: string): Promise<string> {
  const cfg = getSettings().image.github
  const token = cfg.token.trim()
  const owner = cfg.owner.trim()
  const repo = cfg.repo.trim()
  const branch = cfg.branch.trim() || 'main'
  const basePath = cfg.path.trim().replace(/^\/+|\/+$/g, '')
  if (!token || !owner || !repo) {
    throw new Error('GitHub 图床缺少 token / owner / repo，请在偏好设置里补全。')
  }
  const digest = hash8(bytes)
  const repoPath = [basePath, today(), `${digest}${extname(fileName)}`].filter(Boolean).join('/')
  const api = `https://api.github.com/repos/${owner}/${repo}/contents/${encodeURI(repoPath)}`
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'Content-Type': 'application/json',
    'User-Agent': 'ColaMD-CT',
  }
  const body = JSON.stringify({
    message: `ColaMD CT: upload ${fileName}`,
    content: Buffer.from(bytes).toString('base64'),
    branch,
  })
  const response = await fetchWithTimeout(api, {
    method: 'PUT',
    headers,
    body,
  })
  const formatGitHubUrl = (downloadUrl?: string): string => {
    if (cfg.useJsDelivr) {
      return `https://cdn.jsdelivr.net/gh/${owner}/${repo}@${branch}/${encodeURI(repoPath)}`
    }
    if (!downloadUrl) throw new Error('GitHub 响应里没有 download_url。')
    return normalizeUploadedUrl(downloadUrl)
  }
  if (response.status === 422) {
    // 同一天重复上传同内容文件时 sha 冲突：先查询文件是否已存在，若已存在则直接复用网络链接
    const existing = await fetchWithTimeout(`${api}?ref=${encodeURIComponent(branch)}`, {
      method: 'GET',
      headers,
    }).catch(() => null)
    if (existing?.ok) {
      const existingData = (await existing.json().catch(() => ({}))) as { download_url?: string }
      if (cfg.useJsDelivr || existingData.download_url) {
        return formatGitHubUrl(existingData.download_url)
      }
    }
    throw new Error('GitHub：同名文件已存在（或分支不对）。可把文件名模板加上 {hash} 重试。')
  }
  if (!response.ok) {
    const text = await response.text().catch(() => '')
    throw new Error(`GitHub 上传失败（HTTP ${response.status}）：${text.slice(0, 200)}`)
  }
  const data = (await response.json()) as { content?: { download_url?: string } }
  return formatGitHubUrl(data.content?.download_url)
}

/** SM.MS：multipart 字段 smfile + Authorization。重复图会回 images 字段。 */
async function uploadViaSmms(bytes: ArrayBuffer, fileName: string, mime: string): Promise<string> {
  const cfg = getSettings().image.smms
  const token = cfg.token.trim()
  if (!token) throw new Error('SM.MS 缺少 API Token，请在偏好设置里填写。')
  const postTo = async (endpoint: string): Promise<Response> => {
    const form = new FormData()
    form.append('smfile', new Blob([bytes], { type: mime }), fileName)
    return fetchWithTimeout(endpoint, {
      method: 'POST',
      headers: {
        Authorization: token,
        'User-Agent': 'Mozilla/5.0 ColaMD-CT',
      },
      body: form,
    })
  }
  let response: Response
  try {
    response = await postTo('https://sm.ms/api/v2/upload')
  } catch {
    response = await postTo('https://smms.app/api/v2/upload')
  }
  const body = (await response.json().catch(() => ({}))) as {
    success?: boolean
    code?: string
    images?: string
    data?: { url?: string }
    message?: string
  }
  if (body.success && body.data?.url) return normalizeUploadedUrl(body.data.url)
  // 同内容重复上传：接口不再给 data.url，把现成地址放在 images 里
  if (body.code === 'image_repeated' && body.images) return normalizeUploadedUrl(body.images)
  throw new Error(`SM.MS 上传失败：${body.message ?? `HTTP ${response.status}`}`)
}

function pickByPath(value: unknown, dottedPath: string): string | undefined {
  let node: unknown = value
  for (const key of dottedPath.split('.').filter(Boolean)) {
    if (node && typeof node === 'object' && key in (node as Record<string, unknown>)) {
      node = (node as Record<string, unknown>)[key]
    } else {
      return undefined
    }
  }
  return typeof node === 'string' && node ? node : undefined
}

/** 自定义 HTTP 上传：multipart + 可配字段名/请求头/响应取值路径。 */
async function uploadViaCustom(bytes: ArrayBuffer, fileName: string, mime: string): Promise<string> {
  const cfg = getSettings().image.custom
  const endpoint = cfg.url.trim()
  if (!endpoint) throw new Error('自定义图床没有配置上传地址。')
  const form = new FormData()
  form.append(cfg.fieldName || 'image', new Blob([bytes], { type: mime }), fileName)
  const headers: Record<string, string> = {}
  for (const [key, value] of Object.entries(cfg.headers ?? {})) {
    if (key.toLowerCase() !== 'content-type' && typeof value === 'string') headers[key] = value
  }
  const response = await fetchWithTimeout(endpoint, { method: 'POST', headers, body: form })
  const text = await response.text()
  if (!response.ok) throw new Error(`自定义图床返回 HTTP ${response.status}：${text.slice(0, 200)}`)
  let json: unknown = null
  try {
    json = JSON.parse(text)
  } catch {
    // 整个响应体就是 URL 的裸文本服务也存在，认下来
    if (/^https?:\/\/\S+$/i.test(text.trim())) return normalizeUploadedUrl(text)
    throw new Error('自定义图床的响应不是 JSON，也不是纯 URL。')
  }
  if (cfg.responsePath) {
    const url = pickByPath(json, cfg.responsePath.trim())
    if (url) return normalizeUploadedUrl(url)
    throw new Error(`按路径 ${cfg.responsePath} 没能在响应里取到 URL。`)
  }
  // 没配路径就试常见形状
  for (const guess of [
    'url', 'data.url', 'data.link', 'data.links.url', 'data.imgUrl', 'data.src',
    'data.images.url', 'imgUrl', 'link', 'src',
    'result.0', 'result.0.url', 'result.0.imgUrl', 'fullResult.0.imgUrl',
    'data.0.url', 'files.0.url',
  ]) {
    const url = pickByPath(json, guess)
    if (url) return normalizeUploadedUrl(url)
  }
  throw new Error('无法从自定义图床的响应里识别 URL；请在「响应路径」里写明，如 data.url。')
}

async function uploadImage(bytes: ArrayBuffer, fileName: string, mime: string): Promise<string> {
  const provider = getSettings().image.uploadProvider
  if (provider === 'picgo') return uploadViaPicGo(bytes, fileName, getSettings().image.picgo.url || 'http://127.0.0.1:36677/upload')
  if (provider === 'github') return uploadViaGitHub(bytes, fileName)
  if (provider === 'smms') return uploadViaSmms(bytes, fileName, mime)
  return uploadViaCustom(bytes, fileName, mime)
}

/**
 * 摄取一张图。behavior 为空时按设置里的 insertBehavior（ask 已在渲染端问过、
 * 选完才带行为进来，所以主进程只认三种实际行为）。
 */
export async function ingestImage(
  payload: ImageIngestPayload,
  behavior?: Exclude<ImageInsertBehavior, 'ask'>,
): Promise<ImageIngestResult> {
  const action = behavior ?? (getSettings().image.insertBehavior === 'ask' ? 'upload' : getSettings().image.insertBehavior)
  try {
    if (action === 'reference' && payload.sourcePath) {
      return { ok: true, src: payload.sourcePath.replaceAll('\\', '/').replaceAll(' ', '%20') }
    }
    if (action === 'upload') {
      // 上传临时文件名去掉空白，避免截图带空格文件名导致部分图床回传含裸空格 URL
      const fileName = sanitizeName(payload.name, payload.mime).replace(/\s+/g, '-')
      try {
        return { ok: true, src: await uploadImage(payload.bytes, fileName, payload.mime) }
      } catch (error) {
        // 上传失败不丢图：降级落一份本地副本，并把原因带回给渲染端提一句
        // （Typora 的失败路径是弹错不插图，我们宁可先落本地图。）
        const src = await copyToLocal(payload)
        const warning = error instanceof Error ? error.message : String(error)
        return { ok: true, src, warning: `${warning}（已改存本地副本）` }
      }
    }
    return { ok: true, src: await copyToLocal(payload) }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

/** 按文件头魔数识别真实图片 MIME，拒绝 HTML 错误页等非图片响应。 */
function sniffImageMime(bytes: Uint8Array, headerType: string): string | null {
  const ct = headerType.split(';')[0]?.trim().toLowerCase() ?? ''
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png'
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  if (bytes.length >= 6 && (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38)) return 'image/gif'
  if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return 'image/webp'
  if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) return 'image/bmp'
  if (bytes.length >= 4 && bytes[0] === 0x00 && bytes[1] === 0x00 && bytes[2] === 0x01 && bytes[3] === 0x00) return 'image/x-icon'
  if (bytes.length >= 12 && bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) {
    const brand = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11])
    if (brand === 'avif' || brand === 'avis') return 'image/avif'
  }
  const headText = Buffer.from(bytes.subarray(0, Math.min(bytes.length, 512))).toString('utf8').trimStart()
  if (/^(?:<\?xml\b[^>]*>\s*)?(?:<!--[\s\S]*?-->\s*)*(?:<!DOCTYPE\s+svg\b[^>]*>\s*)?<svg[\s>]/i.test(headText)) {
    return 'image/svg+xml'
  }
  if (/^<!doctype\s+html|^<html\b/i.test(headText)) return null
  if (ct.startsWith('image/')) return ct
  return null
}

const TRANSIENT_STATUS = new Set([404, 408, 429, 500, 502, 503, 504])
const MAX_REMOTE_IMAGE_BYTES = 25 * 1024 * 1024

/**
 * 渲染端 `<img>` 加载远程图失败时的主进程兜底：走系统代理、无 Referer、支持刚上传后的瞬态 404/5xx 重试。
 */
export async function fetchRemoteImage(rawUrl: string): Promise<{ ok: true; mime: string; bytes: ArrayBuffer } | { ok: false }> {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    return { ok: false }
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return { ok: false }

  const delays = [0, 700, 1600]
  for (let attempt = 0; attempt < delays.length; attempt++) {
    if (delays[attempt] > 0) {
      await new Promise((resolve) => setTimeout(resolve, delays[attempt]))
    }
    try {
      const response = await net.fetch(parsed.href, {
        cache: 'no-store',
        headers: {
          Accept: 'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8',
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
        },
        signal: AbortSignal.timeout(15000),
      })
      if (!response.ok) {
        if (TRANSIENT_STATUS.has(response.status) && attempt < delays.length - 1) continue
        return { ok: false }
      }
      const lengthHeader = Number.parseInt(response.headers.get('content-length') ?? '', 10)
      if (Number.isFinite(lengthHeader) && lengthHeader > MAX_REMOTE_IMAGE_BYTES) return { ok: false }
      const raw = await response.arrayBuffer()
      if (raw.byteLength === 0 || raw.byteLength > MAX_REMOTE_IMAGE_BYTES) return { ok: false }
      const mime = sniffImageMime(new Uint8Array(raw), response.headers.get('content-type') ?? '')
      if (!mime) return { ok: false }
      return { ok: true, mime, bytes: raw }
    } catch {
      if (attempt === delays.length - 1) return { ok: false }
    }
  }
  return { ok: false }
}

/** 「插入图片…」菜单：文件对话框多选，读出字节走同一条摄取管线。 */
export async function pickImageFiles(win: BrowserWindow | null): Promise<PickedImage[] | null> {
  const result = await dialog.showOpenDialog(win!, {
    title: '插入图片',
    properties: ['openFile', 'multiSelections'],
    filters: [
      { name: 'Images', extensions: Object.keys(MIME_BY_EXT).map((ext) => ext.slice(1)) },
    ],
  })
  if (result.canceled || result.filePaths.length === 0) return null
  const picked: PickedImage[] = []
  for (const filePath of result.filePaths) {
    try {
      const bytes = await readFile(filePath)
      const ext = extname(filePath).toLowerCase()
      picked.push({
        name: basename(filePath),
        mime: MIME_BY_EXT[ext] ?? 'image/png',
        bytes: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
        sourcePath: filePath,
      })
    } catch {
      // 读不了的单个文件跳过，别拦住其余的
    }
  }
  return picked.length ? picked : null
}
