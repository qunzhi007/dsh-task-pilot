/* v0.4.99（docs/19 T-67）：进度文档分卷与经验教训收集。
 *
 * 为什么要有这个文件：固定指令规定进度文档只许在末尾追加（prompt.js），所以它只会变大——
 * 实测《整改进度.md》276 KB、`docs/插件实施记录.md` 429 KB。分卷只能由插件做（任务模型不许改历史）。
 *
 * 规则出处：docs/20 第 4–6 节。纯函数 planRotation 与参考工具 `split_record.py` 的默认搬法
 * 逐条对齐（分界行只认单独成行、按整节搬、校验值按 LF 归一后算、大小按 UTF-8 字节算），
 * 验收时两边对拍。applyRotation 先写归档并读回比对、再原子替换主文档，全程不删除任何文件。
 *
 * 两条保守选择（与参考工具不同处都是「多留」方向，不是「多搬」）：
 *  - 没有分界行一律不分（ok:false, 'no-marker'）：真实文档的状态表常放在 `## ` 节里，
 *    自动搬会把状态表当成正文搬走，而运行时没有人看着（docs/20 第 12 节第 3 条）。
 *  - 未关闭的阻塞点按结构判断（T-65 openBlocksOf 的行号），不按「阻塞/待人工」关键词——
 *    旧记录里这些词到处都是，照关键词做永远分不了卷（docs/20 第 10 节最后一条）。
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { openBlocksOf } from './human-items.js'

const MARKER = '<!-- 归档分界 -->'
const INDEX_HEAD = '## 归档索引'
const LESSON_HEAD = '## 经验教训'
const LESSON_TAG = '【教训】'
const LESSON_LIMIT = 60
/** 代码块围栏的回看上限：超过这么多行还没找到结束标记，就把开头当普通文字（docs/20 第 5 节第 9 条）。 */
const MAX_FENCE_LINES = 400
/** 一节的开头：行首严格的 `## `（与参考工具 `^## ` 一致；`### ` 不算）。 */
const SECTION_RE = /^## /
const ARCHIVE_RE = /\.归档-(\d{3})\.md$/
const ENDASH = '\u2013'

/* ---------------------------------------------------------------- 基础工具 */

/** 按 `\n` 切行，每行保留自己的行尾（最后一行可能没有）。切完 join('') 能还原原文。 */
function splitLines(text) {
  const parts = String(text ?? '').split('\n')
  const out = []
  for (let i = 0; i < parts.length - 1; i++) out.push(parts[i] + '\n')
  if (parts[parts.length - 1]) out.push(parts[parts.length - 1])
  return out
}

function stripEol(line) { return String(line ?? '').replace(/[\r\n]+$/, '') }

function byteLen(s) { return Buffer.byteLength(String(s ?? ''), 'utf8') }

/** 校验值：换行统一成 LF 后算 sha256，取前 8 位（docs/20 第 5 节第 11 条）。 */
function sha8(s) {
  return crypto.createHash('sha256').update(String(s ?? '').replace(/\r\n/g, '\n'), 'utf8').digest('hex').slice(0, 8)
}

/**
 * 代码块围栏记号。返回 null 表示不是围栏行。
 * 行首最多 3 个空格，后面是三个以上同符号反引号或波浪号；info 为真表示开头行后面还有别的字
 * （带 info 的开头行不能当结束标记，这是参考工具 `not other[2]` 的口径）。
 */
function fenceToken(line) {
  const body = stripEol(line)
  const text = body.replace(/^ +/, '')
  if (body.length - text.length > 3) return null
  for (const ch of ['`', '~']) {
    if (text.startsWith(ch.repeat(3))) {
      let count = 0
      while (count < text.length && text[count] === ch) count++
      return { ch, count, info: text.slice(count).trim() !== '' }
    }
  }
  return null
}

/**
 * 返回「不在代码块里、以 `## ` 开头」的行下标。
 * 找不到结束标记的代码块开头按普通文字处理——真实文档里有忘了写结束标记的块，
 * 不能让它把后面几百行节标题全吞掉（docs/20 第 5 节第 9 条）。
 */
function findSectionHeads(lines) {
  const found = []
  const total = lines.length
  let i = 0
  while (i < total) {
    const tok = fenceToken(lines[i])
    if (tok) {
      let close = -1
      const stop = Math.min(total, i + 1 + MAX_FENCE_LINES)
      for (let j = i + 1; j < stop; j++) {
        const other = fenceToken(lines[j])
        if (other && other.ch === tok.ch && other.count >= tok.count && !other.info) { close = j; break }
      }
      if (close >= 0) { i = close + 1; continue }
    }
    if (SECTION_RE.test(lines[i])) found.push(i)
    i += 1
  }
  return found
}

/**
 * 抄进索引行的标题：去掉 `#`、反引号换成直引号、方括号引号换成书名号引号，再截到 40 字。
 * 【】必须换成〔〕——parseSignals/parseCollabLines 是看「新出现的行里有没有【请求人工】/【协同】」，
 * 旧标题原样抄进索引行，会在基线没重设好时被当成新的请求（docs/20 第 5 节第 16 条）。
 */
function titleOf(line) {
  let t = stripEol(line).trim().replace(/^#+/, '').trim()
  t = t.replace(/`/g, "'").replace(/」/g, '》').replace(/「/g, '《')
  t = t.replace(/【/g, '〔').replace(/】/g, '〕')
  const chars = Array.from(t)
  return chars.length <= 40 ? t : chars.slice(0, 40).join('') + '…'
}

/* ------------------------------------------------------------ 分卷方案（纯） */

/**
 * 算一份分卷方案。不读盘、不写盘，入参是文档全文。
 *
 * @param {string} text 文档全文
 * @param {{keepKb?: number, volumeKb?: number, maxLessons?: number, keepFromLine?: number}} opts
 * @returns {{ok: boolean, reason: string, head: string, archived: string, tail: string,
 *            volumes: Array<object>, lessons: string[], cutLine: number}}
 *
 * 必须成立：head + archived + tail === 原文；各 volumes 按顺序接起来 === archived。
 */
export function planRotation(text, opts = {}) {
  const keepKb = Number(opts.keepKb ?? 64)
  const volumeKb = Number(opts.volumeKb ?? 300)
  const maxLessons = Number(opts.maxLessons ?? LESSON_LIMIT)
  const keepFromLine = Number(opts.keepFromLine ?? 0)
  const src = String(text ?? '')
  const lines = splitLines(src)
  const total = lines.length
  const eol = src.includes('\r\n') ? '\r\n' : '\n'
  /* 不成立时也把 head 填成原文：调用方可以无条件用 head+archived+tail 还原，
   * 不用先判断 ok（这个不变量在测试里每条样本都验一遍）。 */
  const empty = (reason) => ({
    ok: false, reason, head: src, archived: '', tail: '', volumes: [], lessons: [], lessonVols: [], cutLine: 0,
    eol, sourceSha: sha8(src), total, headBytes: byteLen(src), archivedBytes: 0, tailBytes: 0, maxLessons,
  })
  /* 分界行只认单独成行的：去掉首尾空白后正好等于这串字。有几行时以第一行为准。
   * 文件头的说明文字里提到这串字的行不算（docs/20 第 5 节第 17 条）——DLL 那份的记录规则里
   * 就有一句「单独成行的 <!-- 归档分界 --> 以上是文件头」，按「包含」找会认错行。 */
  const marker = lines.findIndex(ln => stripEol(ln).trim() === MARKER)
  if (marker < 0) return empty('no-marker')
  const units = findSectionHeads(lines).filter(i => i > marker)
  if (!units.length) return empty('no-section')
  const bounds = [...units, total]
  const every = units.map((a, i) => [a, bounds[i + 1]])
  const sizes = every.map(([a, b]) => byteLen(lines.slice(a, b).join('')))

  /* 切点：从最后一节起往前一节一节地加，加到留下的字节数达到 keepKb×1024 为止。
   * 所以实际留下会略多于一节——与参考工具一致（按整节搬，切不进节中间）。 */
  let k = every.length
  let kept = 0
  while (k > 0 && kept < keepKb * 1024) { k -= 1; kept += sizes[k] }

  /* keepFromLine：把切点再往前挪到这一行所在那一节的标题行。只往前挪，不往后挪。 */
  if (keepFromLine > 0) {
    const target = keepFromLine - 1
    for (let idx = 0; idx < every.length; idx++) {
      const [a, b] = every[idx]
      if ((a <= target && target < b) || (idx === 0 && target < a)) { k = Math.min(k, idx); break }
    }
  }

  /* 切点不得越过任何未关闭的阻塞点：最早的未关闭阻塞点在切点之前时，把切点提前到它所在那一节的标题行。
   * 按结构（T-65 openBlocksOf 的行号）判断，不按关键词——旧记录里「阻塞」「待人工」到处都是，
   * 照关键词做永远分不了卷（docs/20 第 10 节最后一条）。 */
  const open = openBlocksOf(src)
  if (open.length) {
    const earliest = Math.min(...open.map(b => Number(b.line)).filter(n => Number.isFinite(n)))
    if (Number.isFinite(earliest)) {
      for (let idx = 0; idx < every.length; idx++) {
        const [a, b] = every[idx]
        if (a <= earliest && earliest < b) { k = Math.min(k, idx); break }
        if (idx === 0 && earliest < a) break
      }
    }
  }
  k = Math.max(0, Math.min(k, every.length))

  /* 文件头 = 开头到「分界行之后第一个节的标题行」之前（含分界行）；插件自己维护的
   * `## 归档索引`、`## 经验教训` 两段在分界行上面，算文件头的一部分。 */
  const prefixEnd = units[0]
  const head = lines.slice(0, prefixEnd).join('')
  const cutIdx = k > 0 ? every[k - 1][1] : prefixEnd
  const archived = lines.slice(prefixEnd, cutIdx).join('')
  const tail = lines.slice(cutIdx).join('')
  const cutLine = cutIdx + 1
  const maxLessonsN = maxLessons

  const base = {
    ok: false, reason: '', head, archived, tail, volumes: [], lessons: [], lessonVols: [], cutLine,
    eol, sourceSha: sha8(src), total,
    headBytes: byteLen(head), archivedBytes: byteLen(archived), tailBytes: byteLen(tail),
    maxLessons: maxLessonsN,
  }
  /* 不足 32 KB 就不分：为了几 KB 也写一批归档文件，等于把噪音搬了个地方。 */
  if (byteLen(archived) < 32 * 1024) return { ...base, ok: false, reason: 'nothing-to-archive' }

  /* 归档文件：按整节装，每个最多 volumeKb；再装一节会超过就另起一个；单独一节就超过的自成一个。 */
  const cap = volumeKb * 1024
  const vols = []
  let cur = null
  for (let idx = 0; idx < k; idx++) {
    const [a, b] = every[idx]
    if (cur && cur.bytes + sizes[idx] > cap) { vols.push(cur); cur = null }
    if (!cur) cur = { fromIdx: a, toIdx: b, lastHead: a, bytes: 0, sections: 0 }
    cur.toIdx = b
    cur.lastHead = a
    cur.bytes += sizes[idx]
    cur.sections += 1
  }
  if (cur) vols.push(cur)
  const volumes = vols.map(v => ({
    from: v.fromIdx + 1,
    to: v.toIdx,
    sections: v.sections,
    bytes: v.bytes,
    sha: sha8(lines.slice(v.fromIdx, v.toIdx).join('')),
    firstTitle: titleOf(lines[v.fromIdx]),
    lastTitle: titleOf(lines[v.lastHead]),
  }))

  /* 教训：搬走那段里以【教训】开头的行，去掉行首空白与列表/引用符号后比对；文字完全相同的只留一条。
   * 同时记下每条来自哪一卷（0 基）——索引行里的出处必须是「这条教训真正所在的那个文件」，
   * 全都标第一卷会让日后要翻原文的人找错地方。 */
  const lessons = []
  const lessonVols = []
  const archivedLines = splitLines(archived)
  for (let i = 0; i < archivedLines.length; i++) {
    const t = stripEol(archivedLines[i]).trim().replace(/^(?:[-*>]\s+)+/, '')
    if (!t.startsWith(LESSON_TAG) || lessons.includes(t)) continue
    lessons.push(t)
    const fullLine = prefixEnd + i + 1
    const vi = volumes.findIndex(v => v.from <= fullLine && fullLine <= v.to)
    lessonVols.push(vi >= 0 ? vi : 0)
  }

  return { ...base, ok: true, volumes, lessons, lessonVols }
}

/* -------------------------------------------------------------- 落盘（含 I/O） */

/** 同目录里下一个可用的归档序号（`.未登记` 文件不算已有的归档）。 */
export function nextArchiveNumber(filePath, deps = {}) {
  const readdir = deps.readdir || (p => fs.readdirSync(p))
  const file = path.resolve(String(filePath || ''))
  const dir = path.dirname(file)
  const stem = archiveStem(file)
  let max = 0
  for (const name of readdir(dir)) {
    if (!String(name).startsWith(stem + '.归档-')) continue
    const m = ARCHIVE_RE.exec(String(name))
    if (m) max = Math.max(max, Number(m[1]))
  }
  return max + 1
}

function archiveStem(file) {
  const name = path.basename(String(file || ''))
  return name.toLowerCase().endsWith('.md') ? name.slice(0, -3) : name
}

/** 索引行：从行首到「校验值 xxxxxxxx，」必须一字不差——参考工具的 --check 靠这一段找文件和校验值。 */
export function indexLineOf(vol, name, date) {
  const kb = Math.round(Number(vol.bytes || 0) / 1024)
  return `- \`${name}\`：校验值 ${vol.sha}，原第 ${vol.from}${ENDASH}${vol.to} 行，`
    + `${kb} KB，${vol.sections} 节，第一节「${vol.firstTitle}」，最后一节「${vol.lastTitle}」，${date} 分卷`
}

/** 在 lines 里找「去掉行尾后正好等于 text」的第一行（参考工具 find_line 同口径）。 */
function findLineIndex(lines, text) {
  const want = String(text ?? '')
  return lines.findIndex(ln => stripEol(ln).trim() === want)
}

/** 段的结束行：下一个 `## ` 或分界行。 */
function sectionStop(lines, headIdx) {
  let end = headIdx + 1
  while (end < lines.length && !SECTION_RE.test(lines[end]) && stripEol(lines[end]).trim() !== MARKER) end += 1
  return end
}

/**
 * 把 newLines 加到 lines 里名为 headText 的那一段末尾；段不存在时在 markerIdx 前面新建。
 * 段里已有的内容一字不动，只在段尾（去掉尾随空行后）插入。
 */
function addBlock(lines, headText, newLines, eol, markerIdx) {
  const out = lines.slice()
  const idx = findLineIndex(out, headText)
  if (idx >= 0) {
    let end = sectionStop(out, idx)
    while (end - 1 > idx && stripEol(out[end - 1]).trim() === '') end -= 1
    const block = newLines.map(t => String(t) + eol)
    if (end === idx + 1) block.unshift(eol)
    if (end >= out.length || stripEol(out[end]).trim() !== '') block.push(eol)
    out.splice(end, 0, ...block)
    return out
  }
  const at = markerIdx >= 0 ? markerIdx : out.length
  const block = [headText + eol, eol, ...newLines.map(t => String(t) + eol), eol]
  if (at > 0 && stripEol(out[at - 1]).trim() !== '') block.unshift(eol)
  out.splice(at, 0, ...block)
  return out
}

/**
 * 执行一份方案：先写归档文件并逐个读回比对，再重读主文档，最后原子替换。
 *
 * @param {string} filePath 主文档路径
 * @param {object} plan planRotation 的返回值
 * @param {object} deps 可注入 { readBytes, writeBytes, readdir, exists, rename, removeTmp, date }
 * @returns {{ok: boolean, reason: string, files?: string[], unregistered?: string[],
 *            newBytes?: number, archivedBytes?: number, tailBytes?: number, lessonCount?: number}}
 *
 * 保护（docs/19 T-67 要求 2）：归档写失败或读回不一致 → 主文档一个字节不动；
 * 写归档前重读不一致 → 什么都不写；替换前重读不一致 → 主文档不动，已写文件改名加 `.未登记`。
 * 整个过程不删除任何文件。
 */
export function applyRotation(filePath, plan, deps = {}) {
  const file = path.resolve(String(filePath || ''))
  const readBytes = deps.readBytes || (p => fs.readFileSync(p))
  const writeBytes = deps.writeBytes || ((p, b) => fs.writeFileSync(p, b, { flag: 'wx' }))
  const exists = deps.exists || (p => fs.existsSync(p))
  const rename = deps.rename || ((a, b) => fs.renameSync(a, b))
  const date = String(deps.date || '').trim() || new Date().toISOString().slice(0, 10)
  if (!plan || plan.ok !== true) return { ok: false, reason: (plan && plan.reason) || 'no-plan' }

  const sameAsSource = (buf) => sha8(buf.toString('utf8')) === plan.sourceSha
  /* 算方案时读过一次；写归档文件之前再读一次——别的会话可能正好往末尾追加了一条，
   * 不重读就会把那段追加盖掉（docs/20 第 5 节第 15 条）。 */
  if (!exists(file)) return { ok: false, reason: 'changed-during-rotate' }
  if (!sameAsSource(readBytes(file))) return { ok: false, reason: 'changed-during-rotate' }

  const dir = path.dirname(file)
  const stem = archiveStem(file)
  const start = nextArchiveNumber(file, deps)
  const names = plan.volumes.map((_, n) => `${stem}.归档-${String(start + n).padStart(3, '0')}.md`)
  const blobs = plan.volumes.map((v, n) => {
    const from = v.from - 1
    const to = v.to
    return Buffer.from(volumeSlice(plan, from, to), 'utf8')
  })

  const written = []
  for (let i = 0; i < names.length; i++) {
    const target = path.join(dir, names[i])
    if (exists(target)) return { ok: false, reason: 'archive-exists', files: [] }
    try {
      writeBytes(target, blobs[i])
    } catch (e) {
      return { ok: false, reason: `write-failed: ${String((e && e.message) || e).slice(0, 120)}`, files: written }
    }
    written.push(target)
    /* 按原始字节读回来比对：缓存/编码问题要在这里暴露，不能等到动了主文档才发现。 */
    let back
    try { back = readBytes(target) } catch { back = null }
    if (!back || Buffer.compare(Buffer.from(back), blobs[i]) !== 0) {
      return { ok: false, reason: 'archive-mismatch', files: [] }
    }
  }

  /* 替换主文档之前再读一次。 */
  if (!exists(file) || !sameAsSource(readBytes(file))) {
    const unregistered = []
    for (const p of written) {
      const to = p + '.未登记'
      try { rename(p, to); unregistered.push(path.basename(to)) } catch { /* 改名失败也返回同一个 reason，不删 */ }
    }
    return { ok: false, reason: 'changed-during-rotate', files: [], unregistered }
  }

  const built = buildNewMain(plan, names, date, deps)
  const tmp = file + `.tmp-${process.pid}`
  try {
    writeBytes(tmp, Buffer.from(built.main, 'utf8'))
    rename(tmp, file)
  } catch (e) {
    try { if (exists(tmp)) rename(tmp, tmp + '.未完成') } catch { /* 不删 */ }
    return { ok: false, reason: `main-write-failed: ${String((e && e.message) || e).slice(0, 120)}`, files: written.map(p => path.basename(p)) }
  }
  if (built.lessonArchive) {
    try {
      const lp = path.join(dir, `${stem}.教训归档.md`)
      const prev = exists(lp) ? readBytes(lp).toString('utf8') : ''
      const add = built.lessonArchive
      const body = prev ? (prev.endsWith(plan.eol) ? prev : prev + plan.eol) + add : add
      const ltmp = lp + `.tmp-${process.pid}`
      writeBytes(ltmp, Buffer.from(body, 'utf8'))
      rename(ltmp, lp)
    } catch { /* 教训归档写失败不影响本次分卷：教训行仍在主文档里，下一轮会再试 */ }
  }
  return {
    ok: true, reason: '',
    files: names,
    newBytes: byteLen(built.main),
    archivedBytes: plan.archivedBytes,
    tailBytes: plan.tailBytes,
    lessonCount: plan.lessons.length,
    lessonAdded: built.lessonAdded,
  }
}

/** 取某一卷对应的原文片段（volumes 的 from/to 是 1 基、闭区间）。 */
function volumeSlice(plan, from, to) {
  const lines = splitLines(plan.head + plan.archived + plan.tail)
  return lines.slice(from, to).join('')
}

/**
 * 拼新主文档：head（归档索引段、经验教训段加了新行）+ tail。
 * 两段不存在时建在分界行上面，先归档索引、后经验教训；已存在时只在段尾加行，段里人写的内容不动。
 */
function buildNewMain(plan, names, date, deps) {
  const eol = plan.eol
  let lines = splitLines(plan.head)
  const markerIdx = lines.findIndex(ln => stripEol(ln).trim() === MARKER)
  const rows = plan.volumes.map((v, i) => indexLineOf(v, names[i], date))
  /* 先插经验教训、再插归档索引：两段都不存在时，索引段最终落在教训段上面（docs/20 第 4 节的结构）。 */
  const hasLesson = findLineIndex(lines, LESSON_HEAD) >= 0
  const hasIndex = findLineIndex(lines, INDEX_HEAD) >= 0
  let lessonAdded = 0
  let lessonLines = []
  if (plan.lessons.length) {
    const existing = lines.join('')
    /* 出处标它真正所在的那一卷；plan.lessonVols 与 plan.lessons 一一对应。 */
    lessonLines = plan.lessons
      .map((t, i) => [t, names[plan.lessonVols?.[i] ?? 0] || names[0]])
      .filter(([t]) => !existing.includes(t))
      .map(([t, name]) => `- ${t}（出自 \`${name}\`）`)
    lessonAdded = lessonLines.length
    if (lessonLines.length && !hasLesson) {
      lines = addBlock(lines, LESSON_HEAD, lessonLines, eol, findLineIndex(lines, MARKER))
    }
  }
  if (!hasIndex) {
    const at = findLineIndex(lines, MARKER)
    const block = [INDEX_HEAD + eol, eol, ...rows.map(r => r + eol), eol]
    if (at > 0 && stripEol(lines[at - 1]).trim() !== '') block.unshift(eol)
    lines.splice(at >= 0 ? at : lines.length, 0, ...block)
  } else {
    lines = addBlock(lines, INDEX_HEAD, rows, eol, findLineIndex(lines, MARKER))
  }
  if (lessonLines.length && hasLesson) {
    lines = addBlock(lines, LESSON_HEAD, lessonLines, eol, findLineIndex(lines, MARKER))
  }

  /* 经验教训段超过上限：最早的逐字搬进 <原文件名>.教训归档.md（同样先写后比对，不删除）。 */
  let lessonArchive = ''
  const limit = Number(plan.maxLessons || LESSON_LIMIT)
  const lessHead = findLineIndex(lines, LESSON_HEAD)
  if (lessHead >= 0) {
    const stop = sectionStop(lines, lessHead)
    const rowsIdx = []
    for (let i = lessHead + 1; i < stop; i++) {
      if (stripEol(lines[i]).trim().replace(/^(?:[-*>]\s+)+/, '').startsWith(LESSON_TAG)) rowsIdx.push(i)
    }
    if (rowsIdx.length > limit) {
      const moveCount = rowsIdx.length - limit
      const moving = rowsIdx.slice(0, moveCount).map(i => stripEol(lines[i]))
      lessonArchive = moving.map(l => l + eol).join('')
      for (const i of rowsIdx.slice(0, moveCount).reverse()) lines.splice(i, 1)
    }
  }
  return { main: lines.join('') + plan.tail, lessonArchive, lessonAdded }
}


/**
 * v0.4.99（docs/19 T-67 第 4 条）：轮末自动分卷的判定与执行。
 *
 * 放在这里而不是 engine.js 里，是为了让 engine 只多一处调用（那一带已经是「信号解析完、
 * 水位已对齐」的位置）。判定条件按 docs/20 第 5 节 1–3 条：
 *   不在等人 + 未配 or 文件未超阈值 → 不动；两次分卷至少隔 24 小时（失败同样计时）。
 * 不做的事（每条都有代价考量）：
 *   - 有别的任务指向同一份进度文档时不分卷：两边各自判阈值、各自写归档，
 *     会把同一段时间的正文搬进两批文件里，索引也对不上。
 *   - 没有分界行时不分，也不写 progress-rotate-skipped —— 老文档天然没有分界行，
 *     每轮写一条日志就成了噪音；同一任务只写一次（runtime 里记标记）。
 *
 * @param {object} entry 任务条目
 * @param {object} runtime 该任务的运行态（就地写 rotateMarks，随 persist 落盘）
 * @param {object} deps { rotateKb, progressPath, otherPaths, clock, logEvent, persist }
 * @returns {Promise<object>} { ok, rotated, reason, files?, plan? }
 */
export async function maybeRotateProgress(entry, runtime, deps = {}) {
  const out = { ok: true, rotated: false, reason: '' }
  const rotateKb = Number(deps.rotateKb || 0)
  const file = String(deps.progressPath || '').trim()
  /* 0 = 不自动分卷（已登记任务迁移后的默认值）。文件路径为空同样没得做。 */
  if (!rotateKb || !file) return { ...out, reason: 'disabled' }
  if (!fs.existsSync(file)) return { ...out, reason: 'missing' }

  let size = 0
  try { size = fs.statSync(file).size } catch { return { ...out, reason: 'missing' } }
  if (size <= rotateKb * 1024) return { ...out, reason: 'below-threshold' }

  const marks = (runtime && runtime.rotateMarks && typeof runtime.rotateMarks === 'object') ? runtime.rotateMarks : {}
  const now = Number(deps.clock ? deps.clock() : Date.now())
  const DAY = 24 * 3600 * 1000
  /* 24 小时门限对失败同样生效：不能因为每次失败都不计时，就变成每轮都试一次。 */
  if (Number.isFinite(Number(marks.lastAt)) && now - Number(marks.lastAt) < DAY) {
    return { ...out, reason: 'too-soon' }
  }

  const others = (Array.isArray(deps.otherPaths) ? deps.otherPaths : [])
    .map(p => String(p || '').trim()).filter(Boolean)
  if (others.some(p => path.resolve(p) === path.resolve(file))) {
    if (!marks.sharedLogged) {
      marks.sharedLogged = true
      runtime.rotateMarks = marks
      if (deps.logEvent) deps.logEvent('progress-rotate-shared', { path: file })
      if (deps.persist) await deps.persist()
    }
    return { ...out, rotated: false, reason: 'shared-doc' }
  }

  let text = ''
  try { text = fs.readFileSync(file, 'utf8') } catch { return { ...out, reason: 'missing' } }
  const plan = planRotation(text, { keepKb: 64, volumeKb: 300, maxLessons: LESSON_LIMIT })

  if (!plan.ok && plan.reason === 'no-marker') {
    if (!marks.noMarkerLogged) {
      marks.noMarkerLogged = true
      runtime.rotateMarks = marks
      if (deps.persist) await deps.persist()
    }
    return { ...out, rotated: false, reason: 'no-marker' }
  }
  if (!plan.ok) {
    /* 分界行有、但按整节搬不动（例如阈值内没有可搬的整节）：不写 lastAt，
     * 否则一次误判会把分卷能力锁 24 小时。 */
    return { ...out, rotated: false, reason: plan.reason || 'no-plan' }
  }

  const res = applyRotation(file, plan, {})
  marks.lastAt = now
  if (!res.ok) {
    marks.lastFailAt = now
    runtime.rotateMarks = marks
    if (deps.logEvent) deps.logEvent('progress-rotate-failed', { reason: res.reason, file: path.basename(file) })
    if (deps.persist) await deps.persist()
    return { ok: false, rotated: false, reason: res.reason || 'apply-failed' }
  }

  marks.lastOkAt = now
  delete marks.noMarkerLogged
  delete marks.sharedLogged
  runtime.rotateMarks = marks
  /* 立刻用新内容重设水位基线（docs/20 第 5 节第 8 条）：不重设的话下一轮 readDelta 会认为
   * 文档被改写（新主文档不是旧全文的前缀），走 doc-rewritten 分支。虽然那也不会误判信号，
   * 但「本轮改了哪些行」会失真。resetBaseline 由 engine 提供——它才知道 setWaterline 要
   * 同时记住基线全文（baselineContents）这件事。 */
  if (typeof deps.resetBaseline === 'function') {
    try { deps.resetBaseline(file) } catch { /* 重设失败不影响分卷本身：下一轮按 rewritten 处理，仍不会误判 */ }
  }
  if (deps.logEvent) {
    deps.logEvent('progress-rotated', {
      files: res.files, archivedBytes: res.archivedBytes, tailBytes: res.tailBytes,
      lessons: res.lessonCount, lessonAdded: res.lessonAdded,
    })
  }
  if (deps.persist) await deps.persist()
  return { ok: true, rotated: true, reason: '', files: res.files, plan }
}
