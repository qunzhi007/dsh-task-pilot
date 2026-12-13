/**
 * progress.js — 业务文档的增量读取与信号解析 + 协同文档独占写入。
 *
 * ⚠️ 硬约束（v0.4.12 更新）：
 *  - 任务文档（方案/计划/进度/参考）：插件**只读**，由 DSH 执行模型追加进度。
 *  - 协同文档：插件**独占写入**（唯一例外，用户 2026-11-06 明确要求）——
 *    把模型写进实施记录的 `【协同】` 行搬到协同文档末尾，且带互斥写锁，
 *    保证同一时刻只有一方在更新；任务模型与对端会话都只读协同文档。
 *  - 插件自己的状态只写 logs/ 与 ~/.dsh/state/。
 *
 * 从现役项目总管融合进来的判定：
 *  - 总管自写块识别（document_watcher.py:93-130）：协同同步/汇总/系统审计块
 *    全部来自已编排过的正文，再次当成新进度会触发空转死循环。
 *  - 「人工」与「并行协助项」分清（loop_discipline.py:22-29）：并行协助项不转人工、
 *    不阻断链，只登记 + 单独通知；人工标记若位于协同转述块内也不重复通知。
 */
import fs from 'node:fs'
import path from 'node:path'
import { md5 } from './state.js'
import { parseHandoffLines, HANDOFF_MARKER_DEFAULT } from './handoff.js'
import { moveToTrash } from './trash.js'
import { isEmptyHumanRequest } from './pure/human-todo.js' // docs/19 T-81：空的【请求人工】不登记
import { localIsoOf } from './pure/collab-lines.js' // T-93（docs/45）协同文档里的时间按本机时间写

const ORCH_BLOCK_HEAD = /^##\s*(?:来自\s*\S+\s*的进度同步|协同汇总)/
const ORCH_LINE_PREFIXES = ['[编排同步]', '[项目总管·', '[项目总管]', '[插件]']
const SEPARATORS = new Set(['---', '----', '***', '___'])
const ASSIST_HEAD = /^##\s*并行协助项\s*$/
const ASSIST_ITEM = /^-\s*\[协助\]\s*主题[：:]\s*(.+)$/
const SUGGEST_HEAD = /^##\s*下一步建议\s*$/
// v0.4.19z-3（用户 2026-11-10 指令①）：阻塞点 = 模型显式声明「卡住/等人工」的段落。
// 固定指令要求模型遇阻必须写 `## 阻塞点`，所以这是**有契约保证**的可靠信号，
// 比从行文里猜关键词稳得多。出现即视为「唯一待办是人工」→ 交给 engine 自动暂停。
/* v0.4.158（架构收口）：阻塞点标题的两个正则成为**唯一来源**，其余文件一律 import。
 * 为什么：human-items.js 里原本抄了一份一模一样的 BLOCK_CLOSED（还多一个「处理」），
 * 两份定义分散在 progress / human-items 两个文件，改一处必然漏另一处——
 * 「引擎认为已关闭、清单却认为还开着」这类矛盾就是这么来的。 */
export const BLOCK_HEAD = /^##\s*阻塞点/  // v0.4.67：允许「## 阻塞点（说明后缀）」变体——真机 4 处段标题 3 处带后缀，严格 $ 匹配全漏
// 进度文档只追加，阻塞点靠追加「## 阻塞点（已裁决）」这类段来关闭；关闭段是裁决记录，不是新的阻塞。
export const BLOCK_CLOSED_HEAD = /^##\s*阻塞点.*已经?(?:裁决|解决|关闭|解除|处理|消除|撤销|取消)/

/** 阻塞点段标题状态：'open' 待处理，'closed' 已关闭，null 不是阻塞点标题。 */
export function blockHeadState(line) {
  const t = String(line || '').trim()
  if (!BLOCK_HEAD.test(t)) return null
  return BLOCK_CLOSED_HEAD.test(t) ? 'closed' : 'open'
}

/* v0.4.121（审计中等）：DONE/【请求人工】/【转人工】/## 阻塞点/## 进度标记 全都按「裸行」识别，
 * 示例代码块里的这些字样会被当成真信号（误 DONE、误暂停）。handoff.js 已有逐行围栏表
 * fencedLines（成对配对：开头行找不到关闭行时按普通文字处理，未闭合不吞后续行），这里复用，
 * 给 parseSignals/latestBlock/parseProgressMarker 提供同口径的「这行在不在代码块里」判定。 */
import { fencedLines } from './handoff.js'

/** 全文最后一个阻塞点段：state 为 'open'（附段落原文，到下一个 ## 为止）、'closed'（最近一段已关闭）或 'none'。 */
export function latestBlock(text, maxChars = 4096) {
  const lines = String(text || '').split(/\r?\n/)
  /* v0.4.121：示例代码块里的 `## 阻塞点` 不是真阻塞点，跳过。 */
  const inFence = fencedLines(lines)
  let head = -1
  let state = 'none'
  for (let i = 0; i < lines.length; i++) {
    if (inFence[i]) continue
    const s = blockHeadState(lines[i])
    if (!s) continue
    state = s
    head = i
  }
  if (state !== 'open') return { state, text: '' }
  let end = lines.length
  for (let i = head + 1; i < lines.length; i++) {
    if (/^##\s/.test(lines[i].trim())) { end = i; break }
  }
  return { state, text: lines.slice(head, end).join('\n').slice(0, maxChars) }
}

export function readDoc(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return { exists: false, content: '', hash: md5('') }
  try {
    const content = fs.readFileSync(filePath, 'utf8')
    return { exists: true, content, hash: md5(content) }
  } catch { return { exists: false, content: '', hash: md5('') } }
}

/**
 * 读增量。previous.content 是上次水位时的全文：纯追加时切出尾部；历史被改动（不以旧内容开头）时
 * 只取新增的行，避免把历史里的旧标记当成本轮信号。previous.content === null 表示旧全文未知，
 * 此时返回空增量和 baselineKnown=false，由调用方重新对齐水位。
 */
export function readDelta(filePath, previous = { content: '', hash: '' }) {
  const current = readDoc(filePath)
  if (!current.exists) return { ...current, delta: '', changed: false, rewritten: false, baselineKnown: true }
  const changed = current.hash !== (previous.hash || '')
  if (previous.content === null) return { ...current, delta: '', changed, rewritten: true, baselineKnown: false }
  const old = typeof previous.content === 'string' ? previous.content : ''
  const rewritten = old.length > 0 && !current.content.startsWith(old)
  const delta = rewritten ? addedLines(old, current.content) : current.content.slice(old.length)
  return { ...current, delta, changed, rewritten, baselineKnown: true }
}

/** 新文本里比旧文本多出来的行（按出现次数计，忽略行尾 \r），按在新文本里的顺序返回。 */
/**
 * 新文本里比旧文本多出来的行（按出现次数计，忽略行尾 \r），按在新文本里的顺序返回。
 *
 * v0.4.93（T-19）：这里用的是**行的多重集合**而不是集合——旧文档里每一行按出现次数
 * 建计数表，新文本逐行遇到就先扣计数、扣不到才收进结果。语义后果：
 *  - 旧 `a`、新 `a\na` → 返回 `a`（多出的那一行算新增）；
 *  - 旧 `---`（1 次）、新 `---`（2 次）→ 多出的 `---` 算新增；
 *  - 但「旧 1 次、新 1 次」的同文行会被完全抵消，不会出现在结果里。
 * 这样做的目的：readDelta 在「历史被改写」时只想拿**新出现的量**，
 * 不能被旧文档里既有的分隔线/重复标记（如多条 `---`、重复的 DONE 行）当成新信号灌进本轮增量。
 * 已知限制（改之前务必知道）：如果本轮新增的内容**恰好与旧文档某行逐字相同且旧文档已有该行**，
 * 那么这一行会被抵消掉、识别不出——此时应结合 changed/rewritten 与轮次信息判断，别只信 delta。
 * 改成 Set（每行只记一次）会破坏上面的抵消语义，是错的。
 */
export function addedLines(oldContent, newContent) {
  const remaining = new Map()
  for (const line of String(oldContent || '').split('\n')) {
    const key = line.replace(/\r$/, '')
    remaining.set(key, (remaining.get(key) || 0) + 1)
  }
  const added = []
  for (const line of String(newContent || '').split('\n')) {
    const key = line.replace(/\r$/, '')
    const left = remaining.get(key) || 0
    if (left > 0) remaining.set(key, left - 1)
    else added.push(line)
  }
  return added.join('\n')
}

/** 该段增量是否「整个都是系统/总管自写块」——是则不能当作新进度。 */
export function isOrchestratorWrittenBlock(delta) {
  const lines = String(delta || '').split('\n')
  let i = lines.findIndex(l => l.trim().length > 0)
  if (i < 0) return false
  while (i < lines.length && SEPARATORS.has(lines[i].trim())) i++
  if (i >= lines.length) return false
  const head = lines[i].trim()
  if (ORCH_LINE_PREFIXES.some(p => head.startsWith(p))) return true
  return ORCH_BLOCK_HEAD.test(head)
}

/** 若增量里含协同转述块，返回这些块内的行（用于跳过重复人工通知）。 */
function collabBlockLines(lines) {
  const out = []
  let inBlock = false
  for (const line of lines) {
    const t = line.trim()
    if (ORCH_BLOCK_HEAD.test(t) || t.startsWith('## 来自 ') && t.includes('的进度同步')) { inBlock = true; out.push(line); continue }
    if (inBlock && /^##\s/.test(t) && !ORCH_BLOCK_HEAD.test(t)) { inBlock = false; continue }
    if (inBlock) out.push(line)
  }
  return out
}

function escapeRe(s) { return String(s || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&') }

/**
 * 解析增量信号。doneMarker / humanMarker / handoffMarker 可由项目配置指定，
 * 默认 DONE / 【请求人工】/ 【转人工】。
 * DONE 必须是全文最后一个非空行（契约：收尾即停）。
 */
export function parseSignals(delta, fullContent = '', opts = {}) {
  const doneMarker = String(opts.doneMarker || 'DONE')
  const humanMarker = String(opts.humanMarker || '【请求人工】')
  const handoffMarker = String(opts.handoffMarker || HANDOFF_MARKER_DEFAULT)
  const doneRe = new RegExp(`^${escapeRe(doneMarker)}\\s+(\\d+)\\s*$`)
  const humanRe = new RegExp(escapeRe(humanMarker))

  const lines = String(delta || '').split('\n')
  /* v0.4.121（审计中等）：本批增量里的示例代码块内容不参与任何信号判定——
   * 代码里出现的 DONE / 【请求人工】 / 【转人工】 / ## 阻塞点 是在讲这件事，不是在声明它。 */
  const inFence = fencedLines(lines)
  const vis = (i) => !inFence[i] // 该行是否参与信号判定
  const inCollab = collabBlockLines(lines)
  const collabTrimmed = new Set(inCollab.map(l => l.trim()))
  /* v0.4.99（docs/19 T-73）：转人工行先摘出来——它以转人工标记开头，哪怕后面的文字里
   * 提到【请求人工】，也只算转人工，不能同时被当成人工请求（那样就会误暂停）。
   * 协同转述块里的转人工行不算转人工（是别的任务的转述，不是本任务在转人工）。 */
  const handoffHits = parseHandoffLines(lines, handoffMarker)
    .filter(h => !collabTrimmed.has(String(lines[h.index] || '').trim()))
    .filter(h => vis(h.index))
  const handoffLineSet = new Set(handoffHits.map(h => String(lines[h.index] || '').trim()))
  const handoffs = handoffHits.map(h => h.text)
  const allHumanRequests = lines.filter((l, i) => vis(i) && humanRe.test(l) && !handoffLineSet.has(l.trim())).map(l => l.trim())
  const humanInCollab = inCollab.filter(l => humanRe.test(l)).length
  const humanRequests = allHumanRequests.filter(l => !collabTrimmed.has(l) && !isEmptyHumanRequest(l, humanMarker))

  /* v0.4.121：全文末行的 DONE 判定同样要跳过代码块——末行恰好是示例代码的收尾时不算完成声明。 */
  const fullRawLines = String(fullContent || '').split('\n')
  const fullInFence = fencedLines(fullRawLines)
  const fullVisLines = fullRawLines.filter((_, i) => !fullInFence[i]).map(l => l.trim()).filter(Boolean)
  const last = fullVisLines[fullVisLines.length - 1] || ''
  const doneMatch = doneRe.exec(last)

  // 并行协助项：只看本轮增量，按主题去重由调用方做。
  const assistItems = []
  let inAssist = false
  for (let i = 0; i < lines.length; i++) {
    if (!vis(i)) continue
    const t = lines[i].trim()
    if (ASSIST_HEAD.test(t)) { inAssist = true; continue }
    if (inAssist && /^##\s/.test(t)) { inAssist = false; continue }
    if (inAssist) {
      const m = ASSIST_ITEM.exec(t)
      if (m) assistItems.push({ topic: m[1].trim().slice(0, 200), raw: t })
    }
  }

  // 下一步建议：取增量里最后一段「## 下一步建议」之后的第一条实质行。
  let nextSuggestion = ''
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!vis(i)) continue
    if (SUGGEST_HEAD.test(lines[i].trim())) {
      for (let j = i + 1; j < lines.length; j++) {
        if (!vis(j)) continue
        const t = lines[j].trim()
        if (/^##\s/.test(t)) break
        if (!t) continue // P1：标题后空一行再写建议是常见写法，空行跳过，不当作段落结束
        if (t.startsWith('-') || t.length > 1) { nextSuggestion = t.replace(/^[-*]\s*/, '').slice(0, 300); break }
      }
      break
    }
  }

  const substantive = lines.filter((l, i) => {
    if (!vis(i)) return false
    const t = l.trim()
    if (!t || /^#{1,6}\s/.test(t) || /^>\s/.test(t) || /^-\s*$/.test(t)) return false
    // DONE 行与人工标记本身不算「实质进展」，避免空内容也推进一轮。
    if (doneRe.test(t) || humanRe.test(t)) return false
    return true
  })

  // 阻塞点：本批增量里出现的 `## 阻塞点` 段及其正文（到下一个 ## 为止）。
  // 契约保证：固定指令要求模型「凡是遇到需要人处理/卡住/等外部依赖，必须写 ## 阻塞点」。
  // 因此它出现 = 存在人工/外部依赖阻塞，是最可靠的「唯一待办是人工」信号。
  const blockItems = []
  /* v0.4.97（docs/19 T-64 要求 3）：增量里「## 阻塞点（已裁决/已解决/…）」标题行数——
   * 引擎据此从未关闭阻塞点清单（runtime.openBlocks）末尾移除对应条数。 */
  let closedBlockCount = 0
  {
    let inBlock = false
    for (let i = 0; i < lines.length; i++) {
      if (!vis(i)) continue // v0.4.121：示例代码块里的阻塞点标题/正文不算信号
      const t = lines[i].trim()
      if (BLOCK_HEAD.test(t)) {
        inBlock = !BLOCK_CLOSED_HEAD.test(t)
        if (BLOCK_CLOSED_HEAD.test(t)) closedBlockCount++
        continue
      }
      if (inBlock && /^##\s/.test(t)) { inBlock = false; continue }
      if (inBlock && t) blockItems.push(t.slice(0, 300))
    }
  }

  /* v0.4.57（缺陷修复）：原逻辑只认「全文末行」的 DONE。任务模型偶尔违约——
   * 写完 DONE 后又补一句说明（如「已同步宿主副本」），此时末行不再是 DONE，
   * done 永远检测不到 → 任务写明完成却继续派发、消耗轮次。
   * 增补：本轮**增量**里出现 DONE 行也判完成（增量 = 本轮新写，历史 DONE 不会重复进入）。 */
  let deltaDone = null
  for (let i = 0; i < lines.length; i++) { if (!vis(i)) continue; const m2 = doneRe.exec(lines[i].trim()); if (m2) { deltaDone = m2; break } }
  /* T-78：DONE 是不是写在「最后」——全文末行就是 DONE，或本轮增量里最后一个 DONE 之后至多再有 2 行（容许收尾补一句说明）。
   * DONE 之后还接着写一大段的，不是「全部做完」的意思（引擎据此不把它当完成声明，见 done-check.js）。 */
  let afterDone = -1
  for (let i = 0; i < lines.length; i++) {
    if (!vis(i)) continue
    const t = lines[i].trim()
    if (doneRe.test(t)) afterDone = 0; else if (afterDone >= 0 && t) afterDone++
  }
  return {
    done: Boolean(doneMatch || deltaDone),
    doneInDelta: Boolean(deltaDone), doneAtEnd: Boolean(doneMatch) || (afterDone >= 0 && afterDone <= 2),
    doneRound: doneMatch ? Number(doneMatch[1]) : (deltaDone ? Number(deltaDone[1]) : null),
    humanRequests,
    hasHumanRequest: humanRequests.length > 0,
    handoffs,
    hasHandoff: handoffs.length > 0,
    humanRequestsInCollabBlock: humanInCollab,
    assistItems,
    hasParallelAssist: assistItems.length > 0,
    hasParallelAssistSection: lines.some(l => ASSIST_HEAD.test(l.trim())),
    blockItems,
    hasBlock: blockItems.length > 0,
    closedBlockCount,
    nextSuggestion,
    substantiveLines: substantive,
    hasSubstantive: substantive.length > 0,
    systemWrittenOnly: isOrchestratorWrittenBlock(delta),
    deltaBytes: Buffer.byteLength(String(delta || ''), 'utf8'),
  }
}

/** 末尾 N 行（会话交接摘要用）。 */
export function tailLines(content, n = 60) {
  const lines = String(content || '').split('\n')
  while (lines.length && lines[lines.length - 1].trim() === '') lines.pop()
  return lines.slice(-Math.max(1, n))
}

/**
 * v0.4.3：代「已绑定会话」追加进度（tp_progress_append 的底层）。
 * 这是插件对业务文档的唯一写入点，内容逐字追加、不加前缀不改历史；
 * 调用方（engine.progressAppend）负责校验条目与 sessionId 归属。
 */
export function appendDoc(filePath, text) {
  if (!filePath) return { ok: false, reason: 'filePath 为空' }
  try {
    if (!fs.existsSync(filePath)) return { ok: false, reason: `进度文档不存在: ${filePath}` }
    const st = fs.statSync(filePath)
    if (!st.isFile()) return { ok: false, reason: `不是文件: ${filePath}` }
    const body = String(text || '')
    if (!body.trim()) return { ok: false, reason: '内容为空' }
    const suffix = body.endsWith('\n') ? '' : '\n'
    fs.appendFileSync(filePath, body + suffix, 'utf8')
    return { ok: true, bytes: Buffer.byteLength(body + suffix, 'utf8') }
  } catch (error) { return { ok: false, reason: String(error && error.message || error) } }
}

/** 规范化问题签名，用于「同一问题连续 N 轮未解决」的跷跷板判定。 */
export function problemKey(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[【】\[\]（）()「」《》:：,，。.；;!！?？\s\d]/g, '')
    .slice(0, 120)
}

/**
 * v0.4.19z-3：「下一步建议」的签名，用于判定「同一件事是否连续多轮没推进」。
 *
 * 与 problemKey 的关键差别：**保留数字**。
 * problemKey 为旧跷跷板设计会剥掉所有数字，导致「做第 2 件」与「做第 3 件」归一成同一签名，
 * 把正常按序推进的任务误判成卡住（preflight 实测误伤）。下一步建议恰恰是靠序号/数量区分
 * 「下一件事」的，剥掉数字等于自毁判据。
 * 因此这里只做大小写与标点归一，数字原样保留。
 */
export function suggestionKey(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[【】\[\]（）()「」《》:：,，。.；;!！?？\s]/g, '')
    .slice(0, 160)
}

/**
 * 只写插件自己的日志（logs/<id>/pilot.log.jsonl）。
 * 绝不接受业务文档路径：调用前由 logPathOf 校验。
 *
 * v0.4.93（T-04）：日志不再无限增长——写入前查大小，超过 LOG_ROTATE_BYTES 轮转：
 * 淘汰 .3 → 回收站（moveToTrash，严禁真实删除）、.2→.3、.1→.2、当前→.1，再写新行。
 * 回收目录取不到（opts.trashDir 未传 / 移动失败）就不轮转、继续追加（fail-open：
 * 轮转是运维优化，绝不能反过来丢日志）。
 */

export const LOG_ROTATE_BYTES = 5 * 1024 * 1024
export const LOG_KEEP = 3
export const LOG_TAIL_BYTES = 512 * 1024

/**
 * 轮转一次：.3 进回收站（trashDir 可用且移动成功时），其余顺移。
 * @returns {{rotated: boolean, trashed?: string, reason?: string}}
 */
function rotateLog(logFile, { trashDir } = {}) {
  const third = `${logFile}.${LOG_KEEP}`
  let trashed = ''
  if (fs.existsSync(third)) {
    if (trashDir) {
      try {
        const r = moveToTrash(third, { trashDir })
        if (r && r.ok) trashed = r.dest || ''
      } catch {}
    }
    // 回收不可用时不阻塞轮转：.3 只能被下一次轮转顺移覆盖前先淘汰（保守起见直接返回不轮转，
    // 宁可日志超限也不丢历史）——只有成功移走 .3（或 .3 根本不存在）才继续顺移。
    if (fs.existsSync(third)) return { rotated: false, reason: '最旧一份无法移入回收站，跳过轮转' }
  }
  for (let i = LOG_KEEP - 1; i >= 1; i--) {
    const from = `${logFile}.${i}`
    const to = `${logFile}.${i + 1}`
    if (fs.existsSync(from)) { try { fs.renameSync(from, to) } catch { return { rotated: false, reason: `轮转重命名失败: ${from}` } } }
  }
  try { fs.renameSync(logFile, `${logFile}.1`) } catch { return { rotated: false, reason: '当前日志改名 .1 失败' } }
  return { rotated: true, ...(trashed ? { trashed } : {}) }
}

export function appendLog(logFile, record, opts = {}) {
  try {
    fs.mkdirSync(path.dirname(logFile), { recursive: true })
    // v0.4.93（T-04）：写前轮转。文件不存在（ENOENT）时照旧追加，不轮转。
    let size = 0
    try { size = fs.statSync(logFile).size } catch {}
    if (size >= LOG_ROTATE_BYTES) rotateLog(logFile, opts)
    fs.appendFileSync(logFile, JSON.stringify({ at: new Date().toISOString(), ...record }) + '\n', 'utf8')
    return true
  } catch { return false }
}

/**
 * v0.4.93（T-04）：只读日志末尾 LOG_TAIL_BYTES（面板 /project/log 用，不再整文件读入）。
 * 非 0 起读时丢弃第一行（可能是半行）；返回已 parse 的对象数组（坏行跳过），
 * 失败/文件不存在返回 []。
 */
export function readLogTail(logFile, { tailBytes = LOG_TAIL_BYTES } = {}) {
  try {
    if (!fs.existsSync(logFile)) return []
    const size = fs.statSync(logFile).size
    const start = Math.max(0, size - tailBytes)
    let buffer
    if (start === 0) {
      buffer = fs.readFileSync(logFile)
    } else {
      const len = size - start
      buffer = Buffer.alloc(len)
      const fd = fs.openSync(logFile, 'r')
      try {
        let offset = 0
        while (offset < len) {
          const n = fs.readSync(fd, buffer, offset, len - offset, start + offset)
          if (n <= 0) break
          offset += n
        }
      } finally { fs.closeSync(fd) }
    }
    let text = buffer.toString('utf8')
    if (start > 0) text = text.slice(text.indexOf('\n') + 1) // 丢掉首个可能半截的行
    return text.split('\n').map(l => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
  } catch { return [] }
}

/* ------------------------------------------- v0.4.12 协同：解析 / 写锁 / 独占写入 */

/** 协同文档写锁路径（放在 .dsh-task-pilot/ 下，不污染业务文档目录）。 */
export function collabLockPath(collabDocPath) {
  return path.resolve(path.dirname(String(collabDocPath || '')), '.dsh-task-pilot', 'collab.lock')
}

/**
 * 锁文件底层：原子 create（'wx' 只有一个进程成功），持有者 + 时间戳，陈旧锁回收。
 * 2026-12-01（独立审计）：抽成底层函数，供「文档锁」与「集群锁」共用——
 * 此前集群锁把派生好的锁路径再传给 acquireCollabLock，后者又套一层 collabLockPath，
 * 导致所有集群的锁都落到 <stateDir>/collab/.dsh-task-pilot/collab.lock（集群隔离失效）。
 * @param {string} lockPath 已经是**最终的锁文件路径**（不再二次派生）
 */
function acquireLockFile(lockPath, owner, { now = Date.now, staleMs = 600000 } = {}) {
  if (!lockPath) return { ok: false, reason: '锁路径为空' }
  try {
    fs.mkdirSync(path.dirname(lockPath), { recursive: true })
    const body = JSON.stringify({ owner: String(owner || ''), at: Number(now()) })
    try {
      fs.writeFileSync(lockPath, body, { flag: 'wx' })
      return { ok: true, owner: String(owner || '') }
    } catch (e) {
      if (e.code !== 'EEXIST') throw e
      // 已存在：读一下，陈旧则清掉重试；否则明确报告「当前有人持锁」。
      let cur = {}
      try { cur = JSON.parse(fs.readFileSync(lockPath, 'utf8')) } catch {}
      const age = Number(now()) - Number(cur.at || 0)
      if (Number.isFinite(age) && age > staleMs) {
        try { fs.unlinkSync(lockPath) } catch {}
        try { fs.writeFileSync(lockPath, body, { flag: 'wx' }); return { ok: true, owner: String(owner || ''), reclaimed: true } } catch {}
      }
      return { ok: false, owner: String(cur.owner || '?'), reason: `锁正由 ${cur.owner || '?'} 持有，请等它写完` }
    }
  } catch (error) { return { ok: false, reason: String(error && error.message || error) } }
}

/** 释放锁文件：只允许持有者本人释放（避免 A 把 B 的锁删掉）。 */
function releaseLockFile(lockPath, owner) {
  try {
    const cur = JSON.parse(fs.readFileSync(lockPath, 'utf8'))
    if (String(cur.owner || '') !== String(owner || '')) return { ok: false, reason: '不是锁持有者，不能释放' }
    fs.unlinkSync(lockPath)
    return { ok: true }
  } catch (error) {
    if (error && error.code === 'ENOENT') return { ok: true }
    return { ok: false, reason: String(error && error.message || error) }
  }
}

/** 尝试获取协同文档写锁（原子 create，'wx' 保证只有一个进程成功）。 */
export function acquireCollabLock(collabDocPath, owner, opts) {
  if (!collabDocPath) return { ok: false, reason: '协同文档路径为空' }
  return acquireLockFile(collabLockPath(collabDocPath), owner, opts)
}

/** 释放写锁：只允许持有者本人释放。 */
export function releaseCollabLock(collabDocPath, owner) {
  return releaseLockFile(collabLockPath(collabDocPath), owner)
}

/**
 * 2026-12-01：协同**集群锁**——覆盖「跨所有协同文档取号 → 写本方 → 广播对端」整个事务。
 * 每项目一份文档时，光靠 per-doc 锁挡不住两个项目并发写各自文档、再互相整份覆盖导致
 * 丢失更新/撞号（本机并发复现：A、B 同时写都得 #1，终态只剩一方）。
 * 集群锁放 stateDir（锁不是文档，不违反「文档在项目内」），用稳定排序的条目 id 派生 key，
 * 保证同一协同集群的所有项目都算到同一把锁上。
 */
export function collabClusterLockPath(stateDir, ids) {
  const base = path.resolve(String(stateDir || ''))
  /* 2026-12-01（独立审计）：
   * ① 用 sha256 摘要做 key，不再用「替换非法字符 + slice(-120)」——后者会让长 id 或含
   *    `|`/空格的 id 碰撞到同一把锁（防护失效/误串行）。
   * ② 直接返回最终锁文件路径；acquire/release 必须走 acquireLockFile/releaseLockFile
   *    底层，绝不能再经 acquireCollabLock 二次派生 collabLockPath。 */
  const key = [...new Set((Array.isArray(ids) ? ids : []).map(x => String(x || '').trim()).filter(Boolean))]
    .sort().join('|') || 'solo'
  const digest = md5(key) // 32 位十六进制，稳定且无碰撞（相对 id 长度）
  return path.join(base, 'collab', `cluster-${digest}.lock`)
}

/** 集群锁的获取/释放走锁文件底层（非二次派生），保证每个集群一把独立锁。 */
export function acquireCollabClusterLock(stateDir, ids, owner, opts) {
  return acquireLockFile(collabClusterLockPath(stateDir, ids), owner, opts)
}
export function releaseCollabClusterLock(stateDir, ids, owner) {
  return releaseLockFile(collabClusterLockPath(stateDir, ids), owner)
}

/** 协同行解析搬到 pure/collab-lines.js（T-93 起只认行首的协同标记），从这里转出，原来的导入路径不变。 */
export { parseCollabLines } from './pure/collab-lines.js'

/**
 * 扫描协同文档里**已经用过的最大编号**。
 *
 * v0.4.13：并行模式下多个任务各自持有本地计数器（都从 1 开始），
 * 若直接按本地计数器写，两个任务会写出重复编号（`#1` `#1`），
 * 之后「按编号标完成」就会把别人的条目一起标掉。
 * 所以每次写之前必须以「文档里已有的最大编号」与「本地计数器」的较大者为基准。
 *
 * 只看带编号的行：需求行 `[协同 #N]`、完成声明 `[协同 #N 编号完成]`。
 * @returns {number} 文档里出现过的最大编号；没有则 0
 */
export function maxCollabSeq(content) {
  const parsed = parseCollabSections(content)
  /* v0.4.76（缺陷修复）：取「结构化解析」与「正则兜底」两者的最大值——旧实现二者取其一
   * （解析出任何编号就不再兜底扫描）：文档里只要有一个小节标题被手工改坏（如状态 emoji
   * 被删、多打了空格），该小节编号就漏计 → 新需求可能撞号 → 「按编号标完成」会误关条目。 */
  let max = parsed.maxSeq
  for (const raw of String(content || '').split('\n')) {
    const re = /\[协同\s*#(\d+)/g
    let m
    while ((m = re.exec(raw)) !== null) {
      const n = Number(m[1])
      if (Number.isFinite(n) && n > max) max = n
    }
  }
  return max
}

/**
 * 插件独占写协同文档：把新协同需求逐条编号 + 标注提出方，追加到末尾；
 * 同时把 done 标记对应编号改写为完成（只追加，不重写历史：追加一条完成声明）。
 * 调用方必须先 acquireCollabLock 成功，写完 releaseCollabLock。
 *
 * v0.4.13：起始编号取 `max(文档里已有最大编号, startSeq)`，
 * 避免多任务并行各自从 1 开始导致编号重复。
 * @returns {{ok:boolean, added:number, closed:number, bytes:number, nextSeq:number, startSeq:number, reason?:string}}
 */
export function syncCollabDoc(collabDocPath, {
  teamName = '', requests = [], dones = [], startSeq = 1, now = () => localIsoOf(),
} = {}) {
  if (!collabDocPath) return { ok: false, added: 0, closed: 0, bytes: 0, nextSeq: 1, startSeq: 1, reason: '协同文档路径为空' }
  if (!requests.length && !dones.length) return { ok: true, added: 0, closed: 0, bytes: 0, nextSeq: Math.max(1, Number(startSeq) || 1), startSeq: Math.max(1, Number(startSeq) || 1) }
  try {
    if (!fs.existsSync(collabDocPath)) return { ok: false, added: 0, closed: 0, bytes: 0, nextSeq: 1, startSeq: 1, reason: `协同文档不存在: ${collabDocPath}` }
    const stamp = String(now()).slice(0, 16).replace('T', ' ')
    const original = fs.readFileSync(collabDocPath, 'utf8')
    const parsed = parseCollabSections(original)
    /* 起始编号：不能只看本地计数器，必须叠加文档里已经用过的最大编号。
     * v0.4.76（缺陷修复）：改用 maxCollabSeq（结构化解析 + 正则兜底取最大）——
     * 旧实现只看 parsed.maxSeq（严格格式），手工改坏标题的小节编号漏计 → 撞号。
     * maxCollabSeq 专为此设计且有 4.21 断言锁死，但从未接入写入路径（死代码）。 */
    const begin = Math.max(1, Number(startSeq) || 1, maxCollabSeq(original) + 1)
    let seq = begin

    // ---- ① 原地更新已完成条目（改标题状态 + 补完成记录），绝不追加一行完成声明 ----
    const lines = original.split('\n')
    const closedSeqs = []
    const doneBySeq = new Map()
    for (const d of dones) {
      if (d.seq == null) continue
      const target = parsed.sections.find(s => s.seq === Number(d.seq))
      if (!target) continue
      doneBySeq.set(target.seq, `${teamName || '（未命名任务）'} 于 ${stamp} 标记 —— ${String(d.text || '').trim()}`)
    }
    // 从后往前改，避免行号漂移
    const toRewrite = parsed.sections
      .filter(s => doneBySeq.has(s.seq) && s.status !== COLLAB_STATUS_DONE)
      .sort((a, b) => b.startLine - a.startLine)
    for (const s of toRewrite) {
      const doneText = doneBySeq.get(s.seq)
      const proposer = s.proposer || '（未命名任务）'
      const replacement = renderCollabSection({
        seq: s.seq, proposer, text: s.text, at: s.at,
        status: COLLAB_STATUS_DONE, doneText,
      }).replace(/\n$/, '').split('\n')
      // 保留小节之间的分隔空行：原来段尾若已有空行就不再补，否则补一个
      const tailIdx = s.endLine + 1
      const tailBlank = lines[tailIdx] !== undefined && String(lines[tailIdx]).trim() === ''
      if (!tailBlank) replacement.push('')
      lines.splice(s.startLine, (s.endLine - s.startLine) + 1, ...replacement)
      closedSeqs.push(s.seq)
    }

    // ---- ② 追加新需求小节（分段，带状态标题，便于看目录） ----
    const addedSections = []
    for (const r of requests) {
      addedSections.push(renderCollabSection({
        seq, proposer: teamName || '（未命名任务）', text: r.text, at: stamp,
      }))
      seq++
    }

    let body = lines.join('\n')
    if (addedSections.length || toRewrite.length) {
      // 统一收尾：先清掉末尾的旧 synced 注释与多余空行，避免越积越多
      body = body.replace(/(?:\s*<!-- synced [^>]*-->\s*)+/g, '\n').replace(/\s*$/, '\n')
      if (addedSections.length) {
        body += '\n' + addedSections.join('\n')
      }
      body += `\n<!-- synced ${stamp} by ${teamName || 'plugin'} -->\n`
    }

    // 内容没变就不写盘（避免无意义 mtime 变化触发对端扫描）
    if (body !== original) fs.writeFileSync(collabDocPath, body, 'utf8')
    return {
      ok: true,
      added: requests.length,
      closed: closedSeqs.length > 0 ? closedSeqs.length : 0,
      closedSeqs,
      // nextSeq = 下一个可用编号；startSeq = 本次实际起始编号（调用方据此推本地计数器）
      nextSeq: seq, startSeq: begin,
      bytes: Buffer.byteLength(body, 'utf8'),
      changed: body !== original,
    }
  } catch (error) { return { ok: false, added: 0, closed: 0, bytes: 0, nextSeq: 1, startSeq: 1, reason: String(error && error.message || error) } }
}

/** 协同文档内容是否相对基线 hash 发生变化（任务结束时扫描用）。 */
export function collabChangedSince(collabDocPath, baselineHash) {
  const cur = readDoc(collabDocPath)
  return { changed: cur.exists && cur.hash !== String(baselineHash || ''), hash: cur.hash, exists: cur.exists }
}

/**
 * v0.4.14：把协同文档里的**旧式单行需求**一次性迁移成新式「需求小节」。
 *
 * 旧：`- [协同 #1] 提出方：主线｜需要 X` + 可选 `- [协同 #1 编号完成] 由 并行B 标记：...`
 * 新：`### [协同 #1] ⏳ 待处理 — 提出方：主线` + 段内 `- 需求 / - 提出时间 / - 完成`
 *
 * 设计取舍：
 *  - **保留原始编号与提出方**，不改写任何已有信息；只改变呈现结构。
 *  - 旧格式没有「提出时间」，迁移时留空（不编造）。
 *  - 已被完成声明标过的条目，迁移时直接写成 ✅ 并带上完成记录。
 *  - 幂等：已是新格式的条目原样跳过；重复调用不再变化（返回 changed=false）。
 *  - 不删除文档里与协同无关的任何内容（标题、交接段、说明文字都原样保留）。
 *
 * @returns {{ok:boolean, migrated:number, skipped:number, changed:boolean, reason?:string}}
 */
export function migrateCollabDoc(collabDocPath) {
  if (!collabDocPath) return { ok: false, migrated: 0, skipped: 0, changed: false, reason: '协同文档路径为空' }
  try {
    if (!fs.existsSync(collabDocPath)) return { ok: false, migrated: 0, skipped: 0, changed: false, reason: `协同文档不存在: ${collabDocPath}` }
    const original = fs.readFileSync(collabDocPath, 'utf8')
    const parsed = parseCollabSections(original)
    const legacy = parsed.sections.filter(s => s.format === 'line')
    if (!legacy.length) return { ok: true, migrated: 0, skipped: 0, changed: false }

    const lines = original.split('\n')
    let migrated = 0
    // 从后往前替换，避免行号漂移。
    // 旧格式里「完成声明」是独立一行，在下方统一按 COLLAB_DONE_RE 删除（其信息已并入小节完成字段）。
    const sorted = legacy.slice().sort((a, b) => b.startLine - a.startLine)
    for (const s of sorted) {
      const replacement = renderCollabSection({
        seq: s.seq,
        proposer: s.proposer,
        text: s.text,
        at: s.at || '',
        status: s.status,
        doneText: s.doneText || '',
      }).replace(/\n$/, '').split('\n')
      replacement.push('')                     // 小节之间留空行
      lines.splice(s.startLine, (s.endLine - s.startLine) + 1, ...replacement)
      migrated++
    }
    // 删掉旧式完成声明行（信息已并入小节）
    const kept = []
    for (let i = 0; i < lines.length; i++) {
      const trimmed = String(lines[i] || '').trim()
      if (COLLAB_DONE_RE.test(trimmed)) continue
      kept.push(lines[i])
    }
    let body = kept.join('\n')
    // 整理空行：连续 3 个以上空行压成 2 个
    body = body.replace(/\n{3,}/g, '\n\n').replace(/\s*$/, '\n')
    if (body === original) return { ok: true, migrated: 0, skipped: legacy.length, changed: false }
    fs.writeFileSync(collabDocPath, body, 'utf8')
    return { ok: true, migrated, skipped: parsed.sections.length - migrated, changed: true }
  } catch (error) {
    return { ok: false, migrated: 0, skipped: 0, changed: false, reason: String(error && error.message || error) }
  }
}

/* ------------------------------------------------------------------ v0.4.13 按需求分派 */

/**
 * 协同文档里一条需求行（request）的形状（由 syncCollabDoc 写入，格式固定）：
 *   `- [协同 #3] 提出方：主线任务｜需要对端提供 X 接口字段定义`
 * 完成声明的形状：
 *   `- [协同 #3 编号完成] 由 主线任务 标记：...`
 */
const COLLAB_REQUEST_RE = /^[-*]\s*\[协同\s*#(\d+)\]\s*提出方\s*[：:]\s*([^｜|]+?)\s*[｜|]\s*([\s\S]*)$/
const COLLAB_DONE_RE = /^[-*]\s*\[协同\s*#?(\d+)?\s*编号完成\]\s*由\s*([^：:]+?)\s*[：:]\s*([\s\S]*)$/

/* ------------------------------------------------------------------ v0.4.14 分段 + 状态 */

/**
 * v0.4.14（用户要求）：协同需求改成**按段落列出**，每段一个 Markdown 标题，
 * 标题里带编号与状态，这样看文档目录（大纲）就知道哪条完成、哪条没做：
 *
 *   ### [协同 #1] ⏳ 待处理 — 提出方：主线
 *   - 需求：需要对端提供 X 接口字段定义
 *   - 提出时间：2026-11-06 18:00
 *
 * 完成后**原地改写标题状态**（不是追加一行完成声明），并在段内补一条完成记录：
 *
 *   ### [协同 #1] ✅ 已完成 — 提出方：主线
 *   - 需求：...
 *   - 提出时间：...
 *   - 完成：由 并行B 于 2026-11-06 19:00 标记 —— 已补齐校验用例
 */
export const COLLAB_STATUS_PENDING = '⏳ 待处理'
export const COLLAB_STATUS_DONE = '✅ 已完成'

/** 新格式小节标题：`### [协同 #N] ⏳ 待处理 — 提出方：X` */
const COLLAB_SECTION_HEAD_RE = /^#{2,4}\s*\[协同\s*#(\d+)\]\s*(⏳\s*待处理|✅\s*已完成)\s*(?:[—-]\s*提出方\s*[：:]\s*(.*))?$/
/** 段内字段行：`- 需求：xxx` / `- 提出时间：xxx` / `- 完成：xxx` */
const COLLAB_FIELD_RE = /^[-*]\s*(需求|提出时间|完成)\s*[：:]\s*([\s\S]*)$/

/** 生成一个新需求小节（带空行，保证 Markdown 渲染成独立段落）。 */
export function renderCollabSection({ seq, proposer, text, at, status = COLLAB_STATUS_PENDING, doneText = '' }) {
  const lines = [
    `### [协同 #${seq}] ${status} — 提出方：${proposer || '（未命名任务）'}`,
    `- 需求：${text || ''}`,
    `- 提出时间：${at || ''}`,
  ]
  if (status === COLLAB_STATUS_DONE && doneText) lines.push(`- 完成：${doneText}`)
  return lines.join('\n') + '\n'
}

/**
 * 解析协同文档里所有「需求小节」——新格式（分段标题）与旧格式（单行）都认。
 * 旧格式作为兼容输入：老文档没迁移也能读，下一次 sync 时会原地升级成新格式。
 *
 * @returns {{sections:Array<{seq:number,status:string,proposer:string,text:string,at:string,doneText:string,
 *            format:'section'|'line', startLine:number, endLine:number}>, maxSeq:number}}
 */
export function parseCollabSections(content) {
  const lines = String(content || '').split('\n')
  const sections = []
  let cur = null
  const flush = (endLine) => {
    if (cur) { cur.endLine = endLine; sections.push(cur); cur = null }
  }
  for (let i = 0; i < lines.length; i++) {
    const line = String(lines[i] || '')
    const trimmed = line.trim()

    // 新格式小节标题
    const head = trimmed.match(COLLAB_SECTION_HEAD_RE)
    if (head) {
      flush(i - 1)
      cur = {
        seq: Number(head[1]),
        status: /✅/.test(head[2]) ? COLLAB_STATUS_DONE : COLLAB_STATUS_PENDING,
        proposer: String(head[3] || '').trim(),
        text: '', at: '', doneText: '',
        format: 'section', startLine: i, endLine: i,
      }
      continue
    }
    // 段内字段
    if (cur) {
      const field = trimmed.match(COLLAB_FIELD_RE)
      if (field) {
        const key = field[1]
        const val = String(field[2] || '').trim()
        if (key === '需求') cur.text = val
        else if (key === '提出时间') cur.at = val
        else if (key === '完成') cur.doneText = val
        continue
      }
      // 遇到新的标题（任意级别）就结束当前段
      if (/^#{1,6}\s/.test(trimmed)) { flush(i - 1); continue }
    }
    // 旧格式单行需求（兼容）
    const legacy = trimmed.match(COLLAB_REQUEST_RE)
    if (legacy) {
      flush(i - 1)
      sections.push({
        seq: Number(legacy[1]),
        status: COLLAB_STATUS_PENDING,
        proposer: String(legacy[2] || '').trim(),
        text: String(legacy[3] || '').trim(),
        at: '', doneText: '',
        format: 'line', startLine: i, endLine: i,
      })
      continue
    }
    // 旧格式完成声明（兼容）：只用来给同编号打完成
    const legacyDone = trimmed.match(COLLAB_DONE_RE)
    if (legacyDone && legacyDone[1]) {
      const target = sections.find(x => x.seq === Number(legacyDone[1]))
      if (target) {
        target.status = COLLAB_STATUS_DONE
        if (!target.doneText) {
          // 旧声明形如 `由 X 标记：<内容>`：g2 已是「X 标记」（含「标记」二字），
          // 直接接内容即可，别再加一个「标记」。
          const who = String(legacyDone[2] || '').trim()
          const what = String(legacyDone[3] || '').trim()
          target.doneText = `${who}：${what}`
        }
      }
    }
  }
  flush(lines.length - 1)
  let maxSeq = 0
  for (const s of sections) if (s.seq > maxSeq) maxSeq = s.seq
  return { sections, maxSeq }
}

/**
 * 名字归一化：去掉空白（含全角空格）后比较。
 * 现实里团队名会被人工改过（`主线` → `主线任务`），协同文档里留的可能是旧名，
 * 所以只做精确比较太脆；这里允许「一方包含另一方」视为同一团队。
 * 代价：若两个任务名互相包含（`主线` 与 `主线任务` 同时存在）会判成同一个——
 * 这在配置阶段就能看出来，且误判方向是把待办说成「我方已提出」，不会重复派活，风险可控。
 */
function sameTeam(a, b) {
  const x = String(a || '').replace(/\s+/g, '')
  const y = String(b || '').replace(/\s+/g, '')
  if (!x || !y) return false
  if (x === y) return true
  return x.includes(y) || y.includes(x)
}

/**
 * v0.4.13：把协同文档解析成「按需求分派」的摘要。
 *
 * 背景：多对端协同时，每个会话都会看到全部未完成编号，只能靠模型自律判断
 * 「哪条是给我的」，无关条目白读一遍还很贵。这里按 **提出方** 分派：
 *   - 提出方 是我自己 → 这是我方提出、等对端答复的（`mineWaiting`），不是我要做的；
 *   - 提出方 是某个对端 → 这是**要我处理**的（`forMe`），置顶；
 *   - 提出方 既不是我也不是已知对端（历史遗留/三手转述）→ 归 `unknown`，仍列出但不置顶；
 *   - 已被 `编号完成` 标记的 → 进 `closed`，不再出现在待办里。
 *
 * 名字比较用 sameTeam（容忍空白与改名导致的前后缀差异）。
 *
 * @param {string} content 协同文档全文（或末尾摘要片段）
 * @param {{teamName?:string, peers?:string[], requestMarker?:string, doneMarker?:string, limit?:number}} opts
 * @returns {{forMe:Array, mineWaiting:Array, unknown:Array, closed:Array, openCount:number}}
 */
export function parseCollabDigest(content, {
  teamName = '', peers = [], requestMarker = '【协同】', doneMarker = '编号完成', limit = 200,
} = {}) {
  const me = String(teamName || '').trim()
  const peerNames = (Array.isArray(peers) ? peers : []).map(p => String(p || '').trim()).filter(Boolean)
  // v0.4.14：优先用分段解析（新格式），它同时兼容旧单行格式。
  const parsed = parseCollabSections(content)
  const requests = parsed.sections.map(s => ({
    seq: s.seq,
    proposer: s.proposer,
    text: String(s.text || '').slice(0, 400),
    done: s.status === COLLAB_STATUS_DONE,
    doneText: s.doneText || '',
  }))
  const forMe = []
  const mineWaiting = []
  const unknown = []
  const closed = []
  const seen = new Set()
  for (const item of requests) {
    if (seen.has(item.seq)) continue          // 同一编号多段（历史残留）只算一次
    seen.add(item.seq)
    if (item.done) { closed.push(item); continue }
    if (!me) { forMe.push(item); continue }
    if (sameTeam(item.proposer, me)) mineWaiting.push(item)
    else if (peerNames.some(p => sameTeam(item.proposer, p))) forMe.push(item)
    else unknown.push(item)
  }
  return {
    forMe, mineWaiting, unknown, closed,
    openCount: forMe.length + mineWaiting.length + unknown.length,
  }
}

/**
 * v0.4.91（用户 2026-11-14 指令「进度由任务模型按固定指令明文提供，插件获取并显示」）：
 * 解析进度文档全文**最后一个** `## 进度标记` 段。
 *
 * 契约（固定指令「收尾」第 3 条，逐字格式）：
 *   ## 进度标记
 *   - 完成进度：<已完成章节数>/<总章节数> 章节（<整数>%）
 *   - 已完成章节：<章节标识，逗号分隔>
 *   - 未完事项：<一句话；无则「无」>
 *
 * - 只读全文最后一个标记段（新标记覆盖旧标记生效，历史标记一字不动）；
 * - 格式不符/缺失 → 返回 null（调用方据此**不显示**完成进度，绝不回落自动估算）；
 * - pct 只认括号里的整数百分比，0~100 钳制；done/total 做一致性校验（done ≤ total）。
 * 纯函数、零 I/O：入参是文档全文，出参是结构化对象或 null。
 */
export function parseProgressMarker(fullContent = '') {
  const text = String(fullContent || '')
  const lines = text.split('\n')
  /* v0.4.121：示例代码块里的 `## 进度标记` 是讲解示例，不是真标记；同口径跳过。 */
  const inFence = fencedLines(lines)
  // 从后往前找最后一个标记段起点
  let start = -1
  for (let i = lines.length - 1; i >= 0; i--) {
    if (inFence[i]) continue
    if (/^##\s*进度标记\s*$/.test(lines[i].trim())) { start = i; break }
  }
  if (start < 0) return null
  const block = []
  for (let j = start + 1; j < lines.length; j++) {
    if (inFence[j]) continue // v0.4.121：段内代码块内容不参与字段解析
    const t = lines[j].trim()
    if (/^##\s/.test(t)) break // 下一个 ## 段即结束
    if (t) block.push(t)
  }
  const get = (prefix) => {
    const hit = block.find(l => l.startsWith(prefix))
    return hit ? hit.slice(prefix.length).trim() : ''
  }
  const progressLine = get('- 完成进度：')
  const chaptersLine = get('- 已完成章节：')
  const pendingLine = get('- 未完事项：')
  if (!progressLine) return null
  const m = progressLine.match(/^(\d+)\s*\/\s*(\d+)\s*章节\s*（\s*(\d+)\s*%\s*）$/)
  if (!m) return null
  const done = Number(m[1])
  const total = Number(m[2])
  let pct = Number(m[3])
  if (!Number.isFinite(pct)) return null
  pct = Math.min(100, Math.max(0, Math.round(pct)))
  if (total <= 0 || done < 0 || done > total) return null
  /* v0.4.92（瑕疵修复）：pending 原文常自带括号（如「真机 3 项待人工（按指示先不管）」），
   * 旧实现无条件再包一层 → 末尾「））」双重括号、观感差。规则：
   *  - pending 不含任何括号 → 用「（…）」包裹（旧观感保持）；
   *  - pending 自带括号 → 直接以「 · 」拼接，绝不叠加外包（无嵌套、无双右括号）。
   * 只影响 label 展示；pending 原值保持不变（数据不丢）。 */
  const hasParen = /[（(）)]/.test(pendingLine)
  const pendingLabel = pendingLine && pendingLine !== '无'
    ? (hasParen ? ' · ' + pendingLine.slice(0, 40) : '（' + pendingLine.slice(0, 40) + '）') : ''
  return {
    declared: true,
    basis: 'declared',
    done, total, pct,
    chapters: chaptersLine ? chaptersLine.split(/[,，、]/).map(s => s.trim()).filter(Boolean) : [],
    pending: pendingLine || '',
    label: `章节 ${done}/${total}${pendingLabel}`,
  }
}

/**
 * v0.4.159（2026-12-13 串任务 bug 修复）：判断任务是否真正开工过。
 *
 * 背景：新建任务默认继承 `docs/进度.md`，同项目其他任务写的 `## 进度标记` 与全文长度
 * 会被本任务读到，导致 round 0 / stopped 的新任务也显示别人的完成进度与水位。
 *
 * 关键：**绝不依赖 contentHash / contentLength** —— hydrate() 会给从未运行的新任务
 * 写入共享进度文档的哈希与全文长度（实测新任务 contentLength 可达 44200），
 * 这两个字段在新任务上本身可能就是脏的。
 * 只用「真正派发/推进」才会产生的字段：lastInjectedAt / round / sessionRound。
 * 纯函数、零 I/O。
 */
export function hasTaskStarted(runtime = {}) {
  if (!runtime) return false
  if (runtime.lastInjectedAt) return true
  if (Number(runtime.round || 0) > 0) return true
  if (Number(runtime.sessionRound || 0) > 0) return true
  return false
}
