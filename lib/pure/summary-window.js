/**
 * summary-window.js —— 飞书汇总里的「最近 N 小时」一段（T-91，docs/44）。
 *
 * 负责人 2026-11-20：「飞书通知的内容可以测，包括飞书的人工消息解析，比如汇总3个小时任务进展」。
 * 原来的汇总只是发出那一刻的快照。这里把一段时间里跑完的轮次（T-88 每轮摘要本里的记录）
 * 合成几行：跑了哪几轮、几轮有进展、审批代答、纠偏与校准、异常、插件调模型的用量，
 * 再列最近几轮的要点。只用摘要本里已有的字段，不推测；摘要本里没有的轮次就不算。
 *
 * 一轮算不算进时间段，看它的结束时间（没有就看开始时间）。正在跑的那一轮（current 带 inProgress）只报「在跑」，不进统计；
 * 已经跑完、还没记进摘要本的最后一轮（current 不带 inProgress）照常按结束时间算（T-103）。
 * 纠偏、校准、阻塞点和各类事件的次数用每轮的 counts（不封顶），不用明细列表（每轮最多留几条）。
 */

export const SUMMARY_HOURS_DEFAULT = 3
export const SUMMARY_HOURS_MAX = 72
const DETAIL_ROUNDS = 6
const HEAD_MAX = 40

const str = (v) => (v == null ? '' : String(v))
const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0)
const ms = (v) => (typeof v === 'number' ? v : Date.parse(str(v)))
const pad = (n) => String(n).padStart(2, '0')

/** 本机时间 MM-DD HH:MM。 */
function stamp(t) {
  const d = new Date(t)
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}
const hm = (t) => stamp(t).slice(6)

/** 时间段小时数：调用方给的优先，其次配置，都没有用默认 3；0 表示不附带，最多 72。 */
export function summaryHoursOf(override, configured) {
  for (const v of [override, configured]) {
    if (v === undefined || v === null || v === '') continue
    const n = Number(v)
    if (Number.isFinite(n)) return Math.min(SUMMARY_HOURS_MAX, Math.max(0, n))
  }
  return SUMMARY_HOURS_DEFAULT
}

function endOf(r) {
  const end = ms(r.endedAt)
  return Number.isFinite(end) ? end : ms(r.startedAt)
}

function headLine(progress) {
  const first = str(progress && progress.head).split('\n').map((s) => s.replace(/^[\s>#*-]+/, '').trim()).find(Boolean) || ''
  return first.length > HEAD_MAX ? first.slice(0, HEAD_MAX) + '…' : first
}

function roundLine(r) {
  const start = ms(r.startedAt)
  const end = ms(r.endedAt)
  const when = Number.isFinite(start) ? ` ${hm(start)}${Number.isFinite(end) ? `–${hm(end)}` : ''}` : ''
  const parts = []
  if (r.dispatch) parts.push(str(r.dispatch))
  const chars = num(r.progress && r.progress.chars)
  const head = headLine(r.progress)
  parts.push(chars > 0 ? `新增 ${chars} 字${head ? `「${head}」` : ''}` : '没有新增')
  const g = r.gate || {}
  if (num(g.total)) parts.push(`代答 ${num(g.total)} 次${num(g.rejected) || num(g.toHuman) ? `（拒绝 ${num(g.rejected)}、转人工 ${num(g.toHuman)}）` : ''}`)
  const c = r.counts || {}
  if (num(c.correction)) parts.push(`纠偏 ${num(c.correction)} 次`)
  if (num(c.blocking)) parts.push(`阻塞点 ${num(c.blocking)} 次`)
  return `第 ${num(r.round)} 轮${when}：${parts.join('；')}`
}

function roundRange(list) {
  const ns = list.map((r) => num(r.round)).filter((n) => n > 0)
  if (!ns.length) return ''
  const lo = Math.min(...ns)
  const hi = Math.max(...ns)
  return lo === hi ? `第 ${lo} 轮` : `第 ${lo} 至 ${hi} 轮`
}

/**
 * 每轮摘要 → 飞书汇总里的一段文字（首行是空行，用来和上文隔开）。hours 不大于 0 时返回空数组。
 * labels：事件种类 → 中文名（round-book.js 的 INCIDENT_TEXT），同名的合并计数。
 */
export function windowSummaryLines({ rounds = [], current = null, hours = 0, now = Date.now(), labels = {} } = {}) {
  const h = Number(hours)
  if (!(h > 0)) return []
  const until = ms(now)
  const since = until - h * 3600e3
  const list = (Array.isArray(rounds) ? rounds : []).concat(current && !current.inProgress ? [current] : [])
    .filter((r) => r && typeof r === 'object' && !r.inProgress)
    .filter((r) => { const t = endOf(r); return Number.isFinite(t) && t >= since && t <= until })
  const live = current && current.inProgress && num(current.round) > 0
    ? `第 ${num(current.round)} 轮在跑${Number.isFinite(ms(current.startedAt)) ? `（${hm(ms(current.startedAt))} 开始）` : ''}`
    : ''
  const out = ['', `最近 ${h} 小时（${stamp(since)} 至 ${stamp(until)}）：`]
  if (!list.length) {
    out.push(`- 这段时间没有跑完的轮次${live ? `；${live}` : ''}`)
    return out
  }

  const gate = { total: 0, allowed: 0, rejected: 0, toHuman: 0, other: 0 }
  let moved = 0
  let chars = 0
  let corrections = 0
  let calibrations = 0
  let blocks = 0
  let calls = 0
  let tokens = 0
  const events = new Map()
  const models = new Map()
  for (const r of list) {
    const c = r.counts || {}
    const add = num(r.progress && r.progress.chars)
    if (add > 0) { moved++; chars += add }
    for (const k of Object.keys(gate)) gate[k] += num(r.gate && r.gate[k])
    corrections += num(c.correction)
    calibrations += num(c['plan-calibration'])
    blocks += num(c.blocking)
    for (const [kind, label] of Object.entries(labels)) {
      if (num(c[kind]) > 0) events.set(label, (events.get(label) || 0) + num(c[kind]))
    }
    if (r.usage) {
      calls += num(r.usage.calls)
      tokens += num(r.usage.totalTokens)
      for (const m of Array.isArray(r.usage.models) ? r.usage.models : []) {
        const x = models.get(str(m.text)) || { calls: 0, tokens: 0 }
        x.calls += num(m.calls)
        x.tokens += num(m.totalTokens)
        models.set(str(m.text), x)
      }
    }
  }
  const range = roundRange(list)
  const gateParts = [`放行 ${gate.allowed}`, `拒绝 ${gate.rejected}`, `转人工 ${gate.toHuman}`].concat(gate.other ? [`其他 ${gate.other}`] : [])
  const eventText = [...events].sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`).join('、')
  const modelText = [...models].map(([k, x]) => `${k} ${x.calls} 次 ${x.tokens} tokens`).join('；')
  out.push(
    `- 轮次：跑完 ${list.length} 轮${range ? `（${range}）` : ''}${live ? `；${live}` : ''}`,
    `- 进展：${moved} 轮有新增，共 ${chars} 字；${list.length - moved} 轮没有新增`,
    `- 审批代答：${gate.total} 次${gate.total ? `（${gateParts.join('、')}）` : ''}`,
    `- 纠偏 ${corrections} 次；计划校准 ${calibrations} 次；阻塞点 ${blocks} 次`,
    `- 事件：${eventText || '无'}`,
    `- 插件调模型（复审、纠偏、校准等）：${calls ? `${calls} 次，共 ${tokens} tokens${modelText ? `（${modelText}）` : ''}` : '无'}`,
    `- 最近 ${Math.min(DETAIL_ROUNDS, list.length)} 轮（新的在前）：`,
  )
  for (const r of list.slice(-DETAIL_ROUNDS).reverse()) out.push(`  - ${roundLine(r)}`)
  return out
}
