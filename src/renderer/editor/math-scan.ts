// 公式定界符的扫描：决定「哪一段算公式，哪一段是普通文字」。
//
// 这里只做判定，不画任何东西，也不改任何字节。规则照 Obsidian，保守优先：
// 只有当一对 `$` 能无歧义配对时才认成公式，否则一律当普通字符。
// 保守的代价只是「这段没渲染成公式」，而文本永远安全，所以宁可严。
//
// 为什么不用 `looksLikeLatex()` 那种启发式（旧 math-guard.ts 的做法）：
// 那种做法是先解析成公式、再判定它不像公式、再退回文本。退回的对象是解析后的语法
// 节点，原文里的 `**` 在这条路上已经不存在了，于是用户的加粗标记会丢。而且在树优先
// 架构里，退回还得重新序列化整篇文档，又引出转义和偏移量取字符两个新问题。
// 判定前移到扫描阶段就没有「退回」这回事了。

export interface Excluded {
  from: number
  to: number
}

export interface MathRange {
  from: number
  to: number
  /** 定界符之间的源码。 */
  code: string
  /** 是否独占整行（决定用块级还是行内方式渲染）。 */
  block: boolean
}

const isSpaceCode = (code: number): boolean =>
  code === 32 || code === 9 || code === 10 || code === 13 || code === 12 || code === 11 || code === 160 || code === 0xFEFF
  || (code >= 0x2000 && code <= 0x200A) || code === 0x2028 || code === 0x2029 || code === 0x202F || code === 0x205F || code === 0x3000

const isSpace = (ch: string | undefined): boolean => ch === undefined || isSpaceCode(ch.charCodeAt(0))
// 结尾 `$` 后面跟着数字，说明这更可能是「美元 5 元」而不是公式定界符。
// 这一条是拦住 `$349`、`$1,299.99`、`$5 和 $6` 的关键。
const isDigitAt = (src: string, pos: number): boolean => {
  if (pos < 0 || pos >= src.length) return false
  const c = src.charCodeAt(pos)
  return (c >= 48 && c <= 57) || (c >= 0xFF10 && c <= 0xFF19)
}

/** 规范化排除区间：按起点排序并合并重叠区间，供零分配二分/指针查询。 */
function normalizeExcluded(excluded: Excluded[]): Excluded[] {
  if (excluded.length <= 1) return excluded
  let sorted = true
  for (let i = 1; i < excluded.length; i++) {
    if (excluded[i].from < excluded[i - 1].from || excluded[i].from < excluded[i - 1].to) {
      sorted = false
      break
    }
  }
  const list = sorted ? excluded : excluded.slice().sort((a, b) => a.from - b.from || a.to - b.to)
  const merged: Excluded[] = []
  for (const item of list) {
    if (item.to <= item.from) continue
    const last = merged[merged.length - 1]
    if (last && item.from <= last.to) {
      if (item.to > last.to) last.to = item.to
    } else {
      merged.push({ from: item.from, to: item.to })
    }
  }
  return merged
}

/** 二分查询 pos 是否落在某个排除区间内（且原字符非换行）。 */
function isPosExcluded(excluded: Excluded[], pos: number): boolean {
  let lo = 0
  let hi = excluded.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    const e = excluded[mid]
    if (pos < e.from) hi = mid - 1
    else if (pos >= e.to) lo = mid + 1
    else return true
  }
  return false
}

/** 查找第一个 e.to > pos 的排除区间索引。 */
function firstExcludedAfter(excluded: Excluded[], pos: number): number {
  let lo = 0
  let hi = excluded.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (excluded[mid].to <= pos) lo = mid + 1
    else hi = mid
  }
  return lo
}

/** 读取带排除遮罩逻辑的字符码：排除区间内非 `\n` 一律视作空格(32)，与原 mask() 语义完全一致。 */
function maskedCodeAt(src: string, excluded: Excluded[], pos: number): number {
  const c = src.charCodeAt(pos)
  if (c === 10 || excluded.length === 0) return c
  return isPosExcluded(excluded, pos) ? 32 : c
}

function isMaskedSpaceAt(src: string, excluded: Excluded[], pos: number): boolean {
  if (pos < 0 || pos >= src.length) return true
  return isSpaceCode(maskedCodeAt(src, excluded, pos))
}

/** 从 from 起找下一个未被反斜杠转义且未被排除的出现位置，找不到返回 -1。 */
function findUnescaped(src: string, excluded: Excluded[], needle: string, from: number): number {
  let i = from
  let exIdx = excluded.length > 0 ? firstExcludedAfter(excluded, i) : 0
  const len = src.length
  while (i < len) {
    while (exIdx < excluded.length && excluded[exIdx].to <= i) exIdx++
    if (exIdx < excluded.length && i >= excluded[exIdx].from) {
      i = excluded[exIdx].to
      continue
    }
    const ch = src.charCodeAt(i)
    if (ch === 92 /* '\\' */) {
      i += 2
      continue
    }
    if (src.startsWith(needle, i)) {
      // 确保 needle 的后续字符（如第二个 `$`）也没落进 excluded
      let ok = true
      for (let k = 1; k < needle.length; k++) {
        if (isPosExcluded(excluded, i + k)) {
          ok = false
          break
        }
      }
      if (ok) return i
    }
    i++
  }
  return -1
}

const lineEndAt = (src: string, pos: number): number => {
  const nl = src.indexOf('\n', pos)
  return nl === -1 ? src.length : nl
}

/** 构造公式代码：若区间内包含排除范围则按原 mask() 规则将其中的非换行字符替换为空格。 */
function sliceMasked(src: string, excluded: Excluded[], from: number, to: number): string {
  if (excluded.length === 0) return src.slice(from, to)
  let exIdx = firstExcludedAfter(excluded, from)
  if (exIdx >= excluded.length || excluded[exIdx].from >= to) return src.slice(from, to)
  let out = ''
  let cursor = from
  while (exIdx < excluded.length && excluded[exIdx].from < to) {
    const e = excluded[exIdx]
    const s = Math.max(from, e.from)
    const end = Math.min(to, e.to)
    if (s > cursor) out += src.slice(cursor, s)
    for (let k = s; k < end; k++) out += src.charCodeAt(k) === 10 ? '\n' : ' '
    cursor = end
    exIdx++
  }
  if (cursor < to) out += src.slice(cursor, to)
  return out
}

/**
 * 扫描一整篇文本，返回所有公式区间。
 * excluded 里的区间会被当成空白，用于排除代码块与属性区。
 */
export function scanMath(text: string, excluded: Excluded[] = []): MathRange[] {
  if (text.indexOf('$') === -1 && text.indexOf('\\') === -1) return []
  const normExcluded = normalizeExcluded(excluded)
  const out: MathRange[] = []
  const len = text.length
  let i = 0
  let exIdx = 0

  while (i < len) {
    while (exIdx < normExcluded.length && normExcluded[exIdx].to <= i) exIdx++
    if (exIdx < normExcluded.length && i >= normExcluded[exIdx].from) {
      i = normExcluded[exIdx].to
      continue
    }

    const code = text.charCodeAt(i)

    // LaTeX 定界符 `\[...\]`（块）与 `\(...\)`（行内）：GPT 等模型默认这样输出
    if (code === 92 /* '\\' */) {
      const nextCode = maskedCodeAt(text, normExcluded, i + 1)
      if (nextCode === 91 /* '[' */ || nextCode === 40 /* '(' */) {
        const hit = scanLatexDelim(text, normExcluded, i)
        if (hit) {
          out.push(hit)
          i = hit.to
          continue
        }
      }
      // 反斜杠转义：`\$` 永远只是字面的美元符号，跳过它和它后面的那个字符
      i += 2
      continue
    }

    if (code !== 36 /* '$' */) {
      i++
      continue
    }

    // 块公式 `$$...$$`：跨行合法；若位于引用块内则剥除续行 `> ` 前缀供 KaTeX 渲染，不改动源码区间
    if (maskedCodeAt(text, normExcluded, i + 1) === 36) {
      const close = findUnescaped(text, normExcluded, '$$', i + 2)
      if (close !== -1 && close > i + 2) {
        let code = sliceMasked(text, normExcluded, i + 2, close)
        if (code.includes('\n') && hasQuoteLinePrefix(text, normExcluded, i)) {
          code = stripQuotePrefixesFromMath(code)
        }
        out.push({
          from: i,
          to: close + 2,
          code,
          block: isLineStart(text, normExcluded, i) && isLineEnd(text, normExcluded, close + 1),
        })
        i = close + 2
        continue
      }
      i += 2
      continue
    }

    // 行内公式 `$...$`。开头的 `$` 后面必须紧跟非空白字符
    if (isMaskedSpaceAt(text, normExcluded, i + 1)) {
      i++
      continue
    }

    const lineEnd = lineEndAt(text, i)
    let close = -1
    let j = i + 1
    let innerExIdx = normExcluded.length > 0 ? firstExcludedAfter(normExcluded, j) : 0
    while (j < lineEnd) {
      while (innerExIdx < normExcluded.length && normExcluded[innerExIdx].to <= j) innerExIdx++
      if (innerExIdx < normExcluded.length && j >= normExcluded[innerExIdx].from) {
        j = Math.min(lineEnd, normExcluded[innerExIdx].to)
        continue
      }
      const jc = text.charCodeAt(j)
      if (jc === 92 /* '\\' */) {
        j += 2
        continue
      }
      if (jc === 36 /* '$' */) {
        // 结尾的 `$` 前面必须紧邻非空白，后面不能是数字
        const okPrev = !isMaskedSpaceAt(text, normExcluded, j - 1)
        const okNext = !(normExcluded.length > 0 && isPosExcluded(normExcluded, j + 1) ? false : isDigitAt(text, j + 1))
        // 区间里若还夹着未转义的 `$`，说明配对不可靠，放弃这一次开头
        // 由于前面循环是逐字从 i+1 推进且跳过转义与 excluded，若有未转义 `$` 会更早遇到并停下；
        // 但若之前因 okPrev/okNext 不合法继续往下，则区间内仍可能包含未转义 `$`，与原版 slice().includes('$') 对齐
        let ambiguous = false
        const dollarPos = text.indexOf('$', i + 1)
        if (dollarPos !== -1 && dollarPos < j) {
          // 与旧版 mask() 后 slice(i + 1, j).includes('$') 精确一致：排除掉被 excluded 遮掉的 `$`
          let k = dollarPos
          while (k !== -1 && k < j) {
            if (!isPosExcluded(normExcluded, k)) {
              ambiguous = true
              break
            }
            k = text.indexOf('$', k + 1)
          }
        }
        if (okPrev && okNext && !ambiguous) {
          close = j
          break
        }
      }
      j++
    }

    if (close === -1) {
      i++
      continue
    }
    out.push({
      from: i,
      to: close + 1,
      code: sliceMasked(text, normExcluded, i + 1, close),
      block: isLineStart(text, normExcluded, i) && isLineEnd(text, normExcluded, close),
    })
    i = close + 1
  }

  return out
}

/**
 * 这段看起来真是公式吗。
 * `\[1\]`、`\(a\)` 这类转义括号在学术笔记和 CSV 里很常见，单纯的字母和数字
 * 不能判成公式，否则会误伤普通文字。只认有 LaTeX 命令、上下标、等号、比较号、
 * 花括号或四则运算的内容。
 */
const LATEX_SIGNAL = /\\[A-Za-z]|[\^_=<>{}]|\d\s*[+\-*/]\s*\d/

/**
 * 从 pos（一个反斜杠）起尝试识别 `\[...\]` 或 `\(...\)`，失败返回 null。
 * 块形式的 `\[` 可以跨行，但不跨空行；行内形式只能在一行内。内容必须有公式信号。
 */
function scanLatexDelim(src: string, excluded: Excluded[], pos: number): MathRange | null {
  const open = src[pos + 1]
  const closeChar = open === '[' ? ']' : ')'
  const bodyStart = pos + 2
  let end = -1
  let j = bodyStart
  let exIdx = excluded.length > 0 ? firstExcludedAfter(excluded, j) : 0
  const len = src.length
  while (j < len) {
    while (exIdx < excluded.length && excluded[exIdx].to <= j) exIdx++
    if (exIdx < excluded.length && j >= excluded[exIdx].from) {
      if (open === '(' && src.indexOf('\n', j) !== -1 && src.indexOf('\n', j) < excluded[exIdx].to) return null
      if (open === '[') {
        const nl = src.indexOf('\n', j)
        if (nl !== -1 && nl < excluded[exIdx].to && /^\n[ \t]*\n/.test(sliceMasked(src, excluded, nl, Math.min(len, nl + 256)))) {
          return null
        }
      }
      j = excluded[exIdx].to
      continue
    }
    const ch = src.charCodeAt(j)
    if (ch === 92 /* '\\' */) {
      if (maskedCodeAt(src, excluded, j + 1) === closeChar.charCodeAt(0)) {
        end = j
        break
      }
      j += 2
      continue
    }
    if (open === '(' && ch === 10) return null
    if (open === '[' && ch === 10 && /^\n[ \t]*\n/.test(sliceMasked(src, excluded, j, Math.min(len, j + 256)))) return null
    j++
  }
  if (end === -1) return null

  let code = sliceMasked(src, excluded, bodyStart, end)
  if (open === '[' && code.includes('\n') && hasQuoteLinePrefix(src, excluded, pos)) {
    code = stripQuotePrefixesFromMath(code)
  }
  if (!code.trim()) return null
  // 行内形式：开头后不能紧跟空白，结尾前不能紧贴空白（与 `$...$` 的规则一致）
  if (open === '(' && (isSpace(code[0]) || isSpace(code[code.length - 1]))) return null
  // 信号判定。块形式 `\[...\]` 保持严格：`\[1\]` 这类学术引用长得一模一样，没信号不算公式。
  // 行内形式 `\(...\)`（GPT 等模型爱用）放宽：内容是短短一截「数学味」字符（字母数字、
  // 运算符、括号、点，没有逗号引号分号这些 CSV/散文分隔符）也算——`\(x\)`、`\(a+b\)`
  // 没有信号，但写 `\(` 的人几乎不会是在写散文（2026-11-23 用户报「行内公式不能渲染」）。
  const plainMath = open === '(' && code.length <= 40 && !/["',;:，。；：]/.test(code)
  if (!LATEX_SIGNAL.test(code) && !plainMath) return null

  return {
    from: pos,
    to: end + 2,
    code,
    block: open === '[' && isLineStart(src, excluded, pos) && isLineEnd(src, excluded, end + 1),
  }
}

/** pos 之前到行首之间是否只有空白与可选引用前缀 `> `（含 pos 位于行首的情形）。 */
function isLineStart(src: string, excluded: Excluded[], pos: number): boolean {
  let i = pos - 1
  while (i >= 0) {
    const c = src.charCodeAt(i)
    if (c === 10) break
    const mc = excluded.length > 0 && isPosExcluded(excluded, i) ? 32 : c
    if (mc !== 32 && mc !== 9 && mc !== 62 /* '>' */) return false
    i--
  }
  return true
}

/** pos 所在行在 pos 之前是否只有空白与引用前缀且至少包含一个 `>`。 */
function hasQuoteLinePrefix(src: string, excluded: Excluded[], pos: number): boolean {
  let seenQuote = false
  let i = pos - 1
  while (i >= 0) {
    const c = src.charCodeAt(i)
    if (c === 10) break
    const mc = excluded.length > 0 && isPosExcluded(excluded, i) ? 32 : c
    if (mc === 62 /* '>' */) seenQuote = true
    else if (mc !== 32 && mc !== 9) return false
    i--
  }
  return seenQuote
}

/** 剥除引用块内多行公式续行行首的 `> ` 前缀，避免 KaTeX 把引用符渲染进公式或报错。 */
function stripQuotePrefixesFromMath(code: string): string {
  const lines = code.split('\n')
  for (let k = 1; k < lines.length; k++) {
    lines[k] = lines[k].replace(/^(?:[ \t]*> ?)+/, '')
  }
  return lines.join('\n')
}

/** pos 之后到行尾之间是否只有空白（含 pos 位于行尾的情形）。 */
function isLineEnd(src: string, excluded: Excluded[], pos: number): boolean {
  let i = pos + 1
  while (i < src.length) {
    const c = src.charCodeAt(i)
    if (c === 10) break
    const mc = excluded.length > 0 && isPosExcluded(excluded, i) ? 32 : c
    if (mc !== 32 && mc !== 9) return false
    i++
  }
  return true
}

/** 代码区间：围栏代码块、缩进代码块、行内代码。
 * 名字以实际语法树为准（node_modules/.cache/domcheck 验过）：CM6 的 markdown
 * 解析器不产出 HTMLBlock / HTMLTag 节点，所以不列它们。
 */
const CODE_NODES = new Set(['FencedCode', 'CodeBlock', 'IndentedCode', 'InlineCode'])

/**
 * 从语法树上收出「不是正文」的区间，供 scanMath 排除。
 * tree 传 null 时只排除属性区（没有语法树可用时的降级）。
 */
export function excludedRanges(
  text: string,
  tree: { iterate(spec: { enter: (node: { name: string; from: number; to: number }) => void }): void } | null,
): Excluded[] {
  const out: Excluded[] = []
  const fm = frontmatterRange(text)
  if (fm) out.push(fm)
  tree?.iterate({
    enter: (node) => {
      if (CODE_NODES.has(node.name)) out.push({ from: node.from, to: node.to })
    },
  })
  return out
}

/**
 * 像 `key: value` 的一行。键按 YAML 1.2 认：Unicode 合法（中文键很常见），
 * 引号包起来也合法。值那侧故意放宽：空值、块标量、行内值都算，因为这里只决定
 * 这块要不要当成属性区收起来，不判断 YAML 本身写得对不对。
 */
const MAPPING_ENTRY =
  /^[ \t]*(?:[\p{L}\p{N}_][\p{L}\p{N}_.-]*|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*')[ \t]*:([ \t]|$)/mu

/**
 * 文件开头的属性区（frontmatter）区间。
 * 它不是正文，里面的 `$`、`*`、`=` 都只是 YAML 的普通字符，不该被渲染。
 */
export function frontmatterRange(text: string): Excluded | null {
  if (!text.startsWith('---')) return null
  const firstLineEnd = text.indexOf('\n')
  if (firstLineEnd === -1) return null
  if (text.slice(0, firstLineEnd).trim() !== '---') return null

  const rest = text.slice(firstLineEnd + 1)
  const closeRe = /^(?:---|\.\.\.)[ \t]*$/m
  const match = closeRe.exec(rest)
  if (!match) return null
  // 属性区若没有一行像 `key:` 的映射项，说明开头那行 `---` 更可能是分隔线
  const body = rest.slice(0, match.index)
  if (!MAPPING_ENTRY.test(body)) return null

  return { from: 0, to: firstLineEnd + 1 + match.index + match[0].length }
}
