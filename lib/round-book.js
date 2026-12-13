/**
 * round-book.js —— 按轮视图的每轮摘要（T-88，docs/40）。
 *
 * 负责人 2026-11-20：「按轮视图是否能在跑了100轮以后还能调取查看每一轮的记录？因为无人值守，
 * 可能跑了很多轮，然后人工返回时想看看每轮的情况汇总。」
 *
 * 运行日志到 5MB 轮转、只留 3 份，早先轮次的明细会移进回收站。这里把每一轮压成一行摘要，
 * 追加进日志同目录的 rounds.jsonl：不轮转，一轮一两 KB。
 *  - 第 N 轮 = 日志里 injected(N) 那一行起、到 injected(N+1) 之前的所有行。按行序切，不按时间：
 *    代答行记的是申请发起的时间，可能早于它前面那一行。
 *  - 每发出一轮指令就补记上一轮；打开每轮页时也先补一次。第一次补记把现存日志里的完整轮次
 *    一并建上，已经轮转进回收站的那部分补不回来。
 *  - 正在跑的那一轮不落盘，读的时候现算。
 *  - 摘要只留给人看的要点，文字在这里拼好，界面直接显示。
 */
import fs from 'node:fs'
import path from 'node:path'
import { LOG_KEEP } from './progress.js'
import { usageFromRows, usageList } from './usage-ledger.js'
import { summaryHoursOf, windowSummaryLines } from './pure/summary-window.js'

export const ROUND_BOOK_NAME = 'rounds.jsonl'
const TEXT_MAX = 160
const ITEM_MAX = 6
const INCIDENT_MAX = 12
const BLOCK_MAX = 400
const PAGE_MAX = 100

const GATE_TEXT = { 'allowed-once': '放行', rejected: '拒绝', 'to-human': '转人工', 'budget-exceeded': '超出每小时额度', error: '出错' }
const CORRECTION_TEXT = {
  supplement: '给出纠偏建议', 'no-need': '不用纠偏', held: '有疑点，暂不下结论', inconsistent: '结论自相矛盾，未采用',
  degraded: '分析失败，已降级', 'self-check-downgraded': '自检后降级', disabled: '纠偏已关闭', error: '纠偏出错',
}
const CALIBRATION_TEXT = { supplement: '给出校准建议', 'no-need': '计划不用调整', degraded: '分析失败，已降级', error: '校准出错' }
const RUN_TEXT = {
  start: '开始', pause: '暂停', resume: '继续', stop: '停止', 'restart-pause': '宿主重启后暂停', 'to-human-pause': '转人工并暂停',
  'waiting-resume': '人工处理后恢复', 'user-abort-pause': '人工中止本轮后暂停', 'block-closed': '阻塞点已关闭',
  'block-auto-decide': '阻塞点按设定方向自动裁决', 'block-auto-pause': '阻塞点自动暂停', 'block-continue': '登记阻塞点后继续',
  'auto-pause': '自动暂停', 'rebind-dispatch': '换绑后派发',
}
const NOTE_TEXT = [
  ['first round', '首轮'], ['with supplement', '带补充说明'], ['manual dispatch', '人工派发'], ['tick retry', '补投上次推迟的指令'],
  ['empty-round advice delivery', '空轮送达建议'], ['stall-recover', '停摆后恢复派发'], ['stall-probe', '长停摆探活'],
  ['manual rotate', '人工换会话后首轮'], ['plan', '制定计划'], ['collab', '协同轮'],
]
export const INCIDENT_TEXT = {
  human_request: '请求人工', 'error-retry': '报错后重试', 'error-retry-skip': '报错不再重试', 'empty-reply': '空回答',
  'turn-timeout': '回合超时', 'turn-timeout-resume': '超时后恢复', 'task-fallback-switch': '换用备用任务模型',
  'task-fallback-restore': '切回主任务模型', 'task-fallback-failed': '备用任务模型失败', 'task-fallback-exhausted': '备用任务模型都不可用',
  'auto-rotate-on-error': '连续报错后换新会话', 'auto-rotate-blocked': '连续报错但不能自动换会话', 'session-rotate': '换新会话',
  rotate: '换新会话', 'orphan-rebind': '会话失效后换绑', 'stall-recover': '停摆探活', 'continue-after-max-tokens': '输出到上限后续写',
  'injected-continuation': '续写（不计轮次）', 'empty-round-skip': '空轮：没有实质进展', 'empty-round-notify': '空轮提醒',
  'inject-skipped': '跳过派发', 'defer-dispatch': '派发推迟', 'queue-hold': '有人工排队指令，暂缓派发',
  'inject-storm-autopause': '注入连续失败，自动暂停', 'gate-budget-wait': '代答额度用完', done: '写了完成标记',
  'done-suspect': '完成标记存疑', verify: '完成验证', 'advice-steered': '会话中途插入了建议', 'doc-rewritten': '进度文档改了旧内容',
  'progress-append-refused': '进度追加被拒', 'collab-handoff': '协同交接', 'collab-token-take': '接过协同令牌',
  'collab-done-blocked': '协同完成标记被拦下', 'self-reference': '指令自引用',
  'pause-drain-end': '人工暂停：这一轮跑完，代答交还 DSH',
  'session-not-loaded': '会话没在 DSH 里加载，派发被拒',
}
const PICK_FIELDS = ['reasonText', 'reason', 'text', 'detail', 'note', 'next', 'action', 'to']
const ISO_AT = /^\d{4}-\d\d-\d\dT/

const str = (v) => (v == null ? '' : String(v))
const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0)
const parse = (line) => { try { const r = JSON.parse(line); return r && typeof r === 'object' ? r : null } catch { return null } }

function clip(v, max = TEXT_MAX) {
  const s = str(v).replace(/\s+/g, ' ').trim()
  return s.length > max ? s.slice(0, max) + '…' : s
}

/** 多行文字（补充说明、进度新增）保留换行，只压掉连续空行。 */
function clipBlock(v, max = BLOCK_MAX) {
  const s = str(v).replace(/\r/g, '').replace(/\n{3,}/g, '\n\n').trim()
  return s.length > max ? s.slice(0, max) + '…' : s
}

function valueText(v) {
  if (v && typeof v === 'object') return v.model ? [v.provider, v.model].filter(Boolean).join('/') : ''
  return typeof v === 'boolean' ? '' : str(v)
}

function pick(r, fields = PICK_FIELDS) {
  for (const f of fields) {
    const t = clip(valueText(r[f]))
    if (t) return t
  }
  return ''
}

const joinText = (label, text) => (text ? `${label}：${text}` : label)

/** 运行控制行；人工暂停（T-89 起带 drainRound）注明代答做到哪，旧日志没有这一项就只写动作。 */
function runText(r) {
  const text = RUN_TEXT[r.action] || str(r.action)
  if (r.action !== 'pause' || r.drainRound == null) return text
  return num(r.drainRound) > 0 ? `${text}（第 ${num(r.drainRound)} 轮跑完前继续代答）` : `${text}（没有在跑的轮次，代答交还 DSH）`
}

function push(list, item, max = ITEM_MAX) {
  if (list.length < max) list.push(item)
}

function noteText(start) {
  if (!('note' in start)) return ''
  const n = str(start.note)
  if (!n) return '常规派发'
  if (n.startsWith('run ')) return n.includes('with supplement') ? '人工操作后派发（带补充说明）' : '人工操作后派发'
  const hit = NOTE_TEXT.find(([k]) => n.startsWith(k))
  return hit ? hit[1] : clip(n, 60)
}

function incidentText(r) {
  if (typeof r.ok === 'boolean') return r.ok ? '通过' : '未通过'
  return pick(r)
}

function usageOf(rows) {
  const models = usageList(usageFromRows(rows).byModel)
  if (!models.length) return null
  const t = { calls: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, totalTokens: 0, failedCalls: 0, fallbackCalls: 0 }
  for (const m of models) for (const f of Object.keys(t)) t[f] += num(m[f])
  return {
    ...t,
    models: models.map((m) => ({
      text: `${m.sceneText} · ${m.provider || '?'}/${m.model || '?'}`,
      calls: num(m.calls), totalTokens: num(m.totalTokens), failedCalls: num(m.failedCalls), fallbackCalls: num(m.fallbackCalls),
    })),
  }
}

/**
 * 一轮的日志行 → 一条摘要。rows[0] 是本轮的 injected 行。
 * 代答明细先列没放行的（拒绝、转人工、出错），再补放行的，最多 6 条；各类次数全记。
 */
export function summarizeRound(rows, { endedAt = '', inProgress = false } = {}) {
  const list = (rows || []).filter((r) => r && typeof r === 'object')
  const start = list[0] || {}
  const s = {
    v: 1, round: num(start.round), startedAt: str(start.at), endedAt: str(endedAt || (list[list.length - 1] || {}).at),
    ...(inProgress ? { inProgress: true } : {}),
    dispatch: noteText(start), supplement: clipBlock(start.supplement), progress: null,
    gate: { total: 0, allowed: 0, rejected: 0, toHuman: 0, other: 0, items: [] },
    corrections: [], calibrations: [], blocks: [], incidents: [], counts: {}, usage: null,
  }
  const flagged = []
  const routine = []
  for (const r of list.slice(1)) {
    const kind = str(r.kind)
    const at = str(r.at)
    s.counts[kind] = (s.counts[kind] || 0) + 1
    if (kind === 'gate') {
      const o = str(r.outcome)
      s.gate.total++
      if (o === 'allowed-once') s.gate.allowed++
      else if (o === 'rejected') s.gate.rejected++
      else if (o === 'to-human') s.gate.toHuman++
      else s.gate.other++
      ;(o === 'allowed-once' ? routine : flagged).push({ at, text: joinText(`${GATE_TEXT[o] || o || '未知'} · ${str(r.tool) || '?'}`, pick(r, ['note', 'reason'])) })
    } else if (kind === 'correction') {
      push(s.corrections, { at, text: joinText(CORRECTION_TEXT[r.outcome] || str(r.outcome), pick(r, ['correction', 'conclusion', 'verdict', 'held', 'reason', 'note', 'selfCheck'])) })
    } else if (kind === 'plan-calibration') {
      push(s.calibrations, { at, text: joinText(CALIBRATION_TEXT[r.outcome] || str(r.outcome), pick(r, ['suggestion', 'drift', 'reason', 'skipped'])) })
    } else if (kind === 'blocking') {
      push(s.blocks, { at, text: joinText(str(r.reasonText || r.reason) || '阻塞', clip(r.text)) })
    } else if (kind === 'round-end') {
      const p = s.progress || { chars: 0, head: '' }
      s.progress = { chars: p.chars + num(r.addedChars), head: p.head || clipBlock(r.head) }
    } else if (kind === 'run-control') {
      push(s.incidents, { at, text: joinText('运行控制', runText(r)) }, INCIDENT_MAX)
    } else if (INCIDENT_TEXT[kind]) {
      push(s.incidents, { at, text: joinText(INCIDENT_TEXT[kind], incidentText(r)) }, INCIDENT_MAX)
    }
  }
  s.gate.items = flagged.concat(routine).slice(0, ITEM_MAX)
  s.usage = usageOf(list)
  return s
}

export function roundBookFile(logFile) {
  return path.join(path.dirname(logFile), ROUND_BOOK_NAME)
}

/** 这一行是不是开始时间不晚于 sinceAt 的 injected 行。 */
function startedBy(line, sinceAt) {
  if (!line.includes('"kind":"injected"')) return false
  const r = parse(line)
  return !!r && r.kind === 'injected' && ISO_AT.test(str(r.at)) && str(r.at) <= sinceAt
}

/**
 * 现存日志的原始行（旧的在前）。给了 sinceAt 就只往回读到含有那一轮 injected 行的那一份为止。
 * 不看每份第一行的时间：代答行记的是申请发起的时间，转人工等得久时可能早于上一轮开始。
 */
export function retainedLines(logFile, sinceAt = '') {
  const files = [logFile, ...Array.from({ length: LOG_KEEP }, (_, i) => `${logFile}.${i + 1}`)]
  const parts = []
  for (const file of files) {
    let text
    try { text = fs.readFileSync(file, 'utf8') } catch { continue }
    const lines = text.split('\n').filter((l) => l.trim())
    parts.unshift(lines)
    if (sinceAt && lines.some((l) => startedBy(l, sinceAt))) break
  }
  return parts.flat()
}

/**
 * 按 injected 行切轮。开始时间不晚于 after 的轮已经记过，跳过。返回已经切完的轮和最后一轮。
 * 结束时间取本轮自己最后一条 round-end（正常跑完才记，续写中的不记），没有才用下一轮 injected 的时间：
 * 停下、暂停或隔夜后再开时，上一轮的时长才不会被拉长（T-103）。open.endedAt 非空就是最后一轮已经跑完。
 */
export function splitRounds(lines, after = '') {
  const done = []
  let open = null
  for (const line of lines) {
    const isStart = line.includes('"kind":"injected"')
    if (!isStart && !open) continue
    const row = parse(line)
    if (!row) continue
    if (isStart && row.kind === 'injected') {
      if (open) done.push({ rows: open.rows, endedAt: open.endedAt || str(row.at) })
      open = after && str(row.at) <= after ? null : { rows: [row], endedAt: '' }
    } else if (open) {
      open.rows.push(row)
      if (row.kind === 'round-end' && num(row.round) === num(open.rows[0].round)) open.endedAt = str(row.at)
    }
  }
  return { done, open }
}

/** 摘要本最后一条（只读末尾 64KB），以及文件是否以换行结尾：上次写到一半的话先补换行再追加。 */
function bookTail(file) {
  let fd
  try {
    const size = fs.statSync(file).size
    if (!size) return { last: null, newline: true }
    const len = Math.min(size, 65536)
    const buf = Buffer.alloc(len)
    fd = fs.openSync(file, 'r')
    fs.readSync(fd, buf, 0, len, size - len)
    const text = buf.toString('utf8')
    const lines = text.split('\n')
    let last = null
    for (let i = lines.length - 1; i >= 0 && !last; i--) {
      const r = lines[i].trim() ? parse(lines[i]) : null
      if (r && r.startedAt) last = r
    }
    return { last, newline: text.endsWith('\n') }
  } catch {
    return { last: null, newline: true }
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd) } catch {}
  }
}

/** 把现存日志里已经结束、还没记过的轮次追加进摘要本。全程同步读写，两处同时触发也不会交错追加。 */
export function syncRoundBook(logFile) {
  const file = roundBookFile(logFile)
  const { last, newline } = bookTail(file)
  const after = last ? str(last.startedAt) : ''
  const { done, open } = splitRounds(retainedLines(logFile, after), after)
  if (done.length) {
    const text = done.map((r) => JSON.stringify(summarizeRound(r.rows, { endedAt: r.endedAt }))).join('\n') + '\n'
    fs.appendFileSync(file, (newline ? '' : '\n') + text, 'utf8')
  }
  return { appended: done.length, current: open ? summarizeRound(open.rows, open.endedAt ? { endedAt: open.endedAt } : { inProgress: true }) : null }
}

export function readRoundBook(file) {
  let text
  try { text = fs.readFileSync(file, 'utf8') } catch { return [] }
  const out = []
  for (const line of text.split('\n')) {
    const r = line.trim() ? parse(line) : null
    if (r && r.startedAt) out.push(r)
  }
  return out
}

/** 每轮页：先补记，再按新的在前分页（每页最多 100 轮）。current 是还没记进摘要本的最后一轮：还在跑的带 inProgress，已经跑完的不带；没有就是 null。 */
export function roundPage({ logFile, offset = 0, limit = 20 }) {
  const { current } = syncRoundBook(logFile)
  const all = readRoundBook(roundBookFile(logFile))
  const start = Math.max(0, Math.floor(Number(offset) || 0))
  const size = Math.min(PAGE_MAX, Math.max(1, Math.floor(Number(limit) || 20)))
  const end = Math.max(0, all.length - start)
  return { total: all.length, offset: start, limit: size, current, rounds: all.slice(Math.max(0, end - size), end).reverse() }
}

/** /project/rounds 的处理：只读插件自己 .dsh-task-pilot 目录里的日志和摘要本。 */
export function roundsOf(registry, b = {}) {
  const entry = registry.get(b.id || registry.active()?.id)
  if (!entry) return { ok: false, reason: '条目不存在' }
  const logFile = registry.logFile(entry)
  if (!String(logFile).replace(/\\/g, '/').includes('.dsh-task-pilot/')) return { ok: false, reason: '日志不在插件 .dsh-task-pilot 目录内，拒绝读取' }
  return { ok: true, ...roundPage({ logFile, offset: b.offset, limit: b.limit }) }
}

/** injected 行带上派发原因和补充说明的开头（T-88 之前的日志没有这两项，摘要里就空着）。 */
export function injectedExtra(meta = {}) {
  const supplement = clipBlock(meta.supplement)
  return { note: str(meta.note), ...(supplement ? { supplement } : {}) }
}

/** 轮末一行：本轮进度文档新增多少字、开头一段。 */
export function roundEndFields(round, delta) {
  return { round: num(round), addedChars: str(delta).length, head: clipBlock(delta) }
}

const pendingSync = new Set()

/** 新一轮指令发出后补记上一轮：放到当前事件之后做，失败只写宿主日志，不影响派发。 */
export function scheduleRoundSync(logFile, log) {
  if (!logFile || pendingSync.has(logFile)) return
  pendingSync.add(logFile)
  setImmediate(() => {
    pendingSync.delete(logFile)
    try { syncRoundBook(logFile) } catch (e) {
      try { log?.(`[round-book] 补记每轮摘要失败：${(e && e.message) || e}`) } catch {}
    }
  })
}

/**
 * 飞书汇总的「最近 N 小时」（T-91，docs/44）：先补记，再按时间段合成（文字在 pure/summary-window.js）。
 * hours 是调用方给的，configured 是配置 notify.summaryHours；算出来是 0 就不附带。读不了摘要本时给一行原因，不抛。
 */
export function windowSummaryOf(logFile, { hours, configured, now = Date.now() } = {}) {
  const h = summaryHoursOf(hours, configured)
  if (!(h > 0)) return []
  try {
    const { current } = syncRoundBook(logFile)
    return windowSummaryLines({ rounds: readRoundBook(roundBookFile(logFile)), current, hours: h, now, labels: { ...INCIDENT_TEXT, 'run-control': '运行控制' } })
  } catch (e) {
    return ['', `最近 ${h} 小时：读每轮摘要失败（${str(e && e.message ? e.message : e)}）`]
  }
}
