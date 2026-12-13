/**
 * usage-ledger.js —— 插件自己调用模型的用量记账（T-87，docs/39）。
 *
 * 负责人 2026-11-20：「所有分析模型和复审模型和备用模型使用后的 token 消耗统计也记录，
 * 包含当前任务的各模型总 token 数和每轮的。」
 *
 * 记的是插件自己发起的每一次模型调用：审批复审、纠偏分析、计划校准、阻塞点裁决助理、
 * 任务模型备选的连通性试探。任务模型在会话里干活用的 token 宿主没有交给插件，这里记不到。
 *
 * 口径：
 *  - 一次调用记一笔，按「用途 × 实际调用的 provider/model」归类。主模型失败后由备选回答的记在备选名下
 *    并标 fallback；主模型失败的那次也单独记一笔，标 failed。
 *  - 失败的调用只计次数，宿主报了真实用量才计 token：宿主拿不到用量时按字数粗估（estimated），
 *    而被拒掉的调用不一定真用了 token。
 *  - runtime.usageTotals 照旧累进（v0.4.95 起的总数）；runtime.usageByModel 是 T-87 起实时累计的分模型数。
 *  - 每笔写一条 model-usage 日志，带 round 和 ledger:1。分轮统计从日志算：第 N 轮 = 第 N 轮指令发出
 *    到下一轮指令发出之间的调用，含对第 N 轮产出的纠偏分析和计划校准（它们记的 round 都是 N）。
 *  - T-87 之前的用量从现存日志补建一次，写进 runtime.usageHistoric：只算没有 ledger 标记的行，
 *    和实时记账不重叠；重跑是整体替换，不会重复累加。
 */
import fs from 'node:fs'
import readline from 'node:readline'
import { LOG_KEEP } from './progress.js'

export const SCENE_TEXT = Object.freeze({
  'gate-review': '审批复审',
  correction: '纠偏分析',
  'plan-calibration': '计划校准',
  decision: '阻塞点裁决助理',
  'task-probe': '任务模型连通性试探',
  summary: '汇总分析',
})

const USAGE_KINDS = ['model-usage', 'correction', 'plan-calibration']
const COUNT_FIELDS = ['calls', 'inputTokens', 'outputTokens', 'cacheReadTokens', 'estimatedCalls', 'failedCalls', 'fallbackCalls']
const num = (v) => Math.max(0, Number(v) || 0)
const keyOf = (n) => `${n.scene}|${n.provider}|${n.model}`
const blank = (n = {}) => ({
  scene: String(n.scene || ''), provider: String(n.provider || ''), model: String(n.model || ''),
  calls: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0,
})

/** 一次调用计多少 token。没有用量对象返回 null（不记账）；失败且是粗估的只计次数。 */
export function tokensOf(usage, failed = false) {
  if (!usage || typeof usage !== 'object') return null
  const estimated = usage.estimated === true
  if (failed && estimated) return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, estimated: false }
  return { inputTokens: num(usage.inputTokens), outputTokens: num(usage.outputTokens), cacheReadTokens: num(usage.cacheReadTokens), estimated }
}

function normalize(n) {
  const t = tokensOf(n, n.failed === true)
  if (!t) return null
  return { ...blank({ ...n, scene: n.scene || 'other' }), ...t, failed: n.failed === true, fallback: n.fallback === true }
}

function bump(node, rec) {
  node.calls += 1
  node.inputTokens += rec.inputTokens
  node.outputTokens += rec.outputTokens
  node.cacheReadTokens += rec.cacheReadTokens
  if (rec.estimated) node.estimatedCalls = (node.estimatedCalls || 0) + 1
  if (rec.failed) node.failedCalls = (node.failedCalls || 0) + 1
  if (rec.fallback) node.fallbackCalls = (node.fallbackCalls || 0) + 1
  return node
}

/**
 * 记一笔：累进 usageTotals 和 usageByModel，写一条 model-usage 日志。只改内存，落盘由调用方随后 persist。
 * usage 不是对象时什么都不做，返回 null。
 */
export function recordModelUsage({ rt, entry, logEvent, scene, round, provider, model, usage, failed = false, fallback = false, extra = {} }) {
  const rec = rt && usage && typeof usage === 'object' ? normalize({ ...usage, scene, provider, model, failed, fallback }) : null
  if (!rec) return null
  const u = rt.usageTotals || (rt.usageTotals = { calls: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 })
  u.calls = num(u.calls) + 1
  u.inputTokens = num(u.inputTokens) + rec.inputTokens
  u.outputTokens = num(u.outputTokens) + rec.outputTokens
  u.cacheReadTokens = num(u.cacheReadTokens) + rec.cacheReadTokens
  const byModel = rt.usageByModel || (rt.usageByModel = {})
  byModel[keyOf(rec)] = bump(byModel[keyOf(rec)] || blank(rec), rec)
  try {
    if (typeof logEvent === 'function') {
      logEvent(entry, 'model-usage', {
        scene: rec.scene, round: num(round), ...extra, provider: rec.provider, model: rec.model,
        inputTokens: rec.inputTokens, outputTokens: rec.outputTokens, cacheReadTokens: rec.cacheReadTokens, estimated: rec.estimated,
        ...(rec.fallback ? { fallback: true } : {}), ...(rec.failed ? { failed: true } : {}), ledger: 1,
      })
    }
  } catch {}
  return rec
}

/**
 * 一次纠偏或计划校准里实际发生的调用逐笔记账。result.attempts 由 correction.js / plan-calibration.js 给出；
 * 没有 attempts 的旧形状按配置的主模型记一笔（用 analysis.usage 或 usage）。返回记了几笔。
 */
export function recordAttempts({ rt, entry, logEvent, scene, round, result, cfg = {} }) {
  const attempts = Array.isArray(result && result.attempts) ? result.attempts
    : [{ provider: cfg.provider, model: cfg.model, usage: (result && ((result.analysis && result.analysis.usage) || result.usage)) || null }]
  let n = 0
  for (const a of attempts) {
    const rec = recordModelUsage({ rt, entry, logEvent, scene, round, provider: a.provider, model: a.model, usage: a.usage, failed: a.ok === false, fallback: a.fallback === true })
    if (rec) n += 1
  }
  return n
}

/** 日志行里写的模型：实际回答的那次调用（attempts 最后一笔）；没有 attempts 时是配置的主模型。 */
export function answeredBy(result, cfg = {}) {
  const attempts = Array.isArray(result && result.attempts) ? result.attempts : []
  const last = attempts[attempts.length - 1]
  if (!last) return { provider: cfg.provider, model: cfg.model }
  return { provider: String(last.provider || ''), model: String(last.model || ''), ...(last.fallback ? { fallback: true } : {}) }
}

/**
 * 从日志行算用量。model-usage 行逐笔计。更早的纠偏「不用纠」行、v0.4.95 之前的计划校准行只把用量
 * 写在自己那一行：同一轮同一用途没有 model-usage 行时按它们计，记在当时配置的主模型名下。
 * legacyOnly 只算 T-87 之前写的行（补建用）。
 * 返回 { byModel: Map, byRound: Map<round, { round, firstAt, lastAt, totals, byModel: Map }> }。
 */
export function usageFromRows(rows, { legacyOnly = false } = {}) {
  const byModel = new Map()
  const byRound = new Map()
  const add = (n) => {
    const rec = normalize(n)
    if (!rec) return
    const key = keyOf(rec)
    byModel.set(key, bump(byModel.get(key) || blank(rec), rec))
    const round = num(n.round)
    const at = String(n.at || '')
    const r = byRound.get(round) || { round, firstAt: at, lastAt: at, totals: blank(), byModel: new Map() }
    if (at && (!r.firstAt || at < r.firstAt)) r.firstAt = at
    if (at > r.lastAt) r.lastAt = at
    bump(r.totals, rec)
    r.byModel.set(key, bump(r.byModel.get(key) || blank(rec), rec))
    byRound.set(round, r)
  }
  const seen = new Set()
  for (const r of rows || []) {
    if (!r || r.kind !== 'model-usage') continue
    seen.add(`${num(r.round)}|${r.scene}`)
    if (!(legacyOnly && r.ledger)) add(r)
  }
  for (const r of rows || []) {
    if (!r || (r.kind !== 'correction' && r.kind !== 'plan-calibration') || r.usageLogged) continue
    if (!r.usage || typeof r.usage !== 'object' || seen.has(`${num(r.round)}|${r.kind}`)) continue
    add({ ...r.usage, scene: r.kind, provider: r.provider, model: r.model, round: r.round, at: r.at })
  }
  return { byModel, byRound }
}

/** 把若干份分模型数据（Map 或普通对象）合成汇总表，按合计降序；合计 = 输入 + 输出 + 缓存读（与 T-41 同口径）。 */
export function usageList(...parts) {
  const merged = new Map()
  for (const part of parts) {
    const nodes = part instanceof Map ? [...part.values()] : Object.values(part || {})
    for (const n of nodes) {
      if (!n || typeof n !== 'object') continue
      const base = blank(n)
      const key = keyOf(base)
      const m = merged.get(key) || base
      for (const f of COUNT_FIELDS) if (n[f]) m[f] = num(m[f]) + num(n[f])
      merged.set(key, m)
    }
  }
  return [...merged.values()]
    .map((n) => ({ ...n, sceneText: SCENE_TEXT[n.scene] || n.scene, totalTokens: n.inputTokens + n.outputTokens + n.cacheReadTokens }))
    .sort((a, b) => b.totalTokens - a.totalTokens)
}

/** 取条目运行态；引擎没有 runtimeOf 或它抛错时返回 null（读用量不能拖垮日志接口）。 */
export function runtimeOrNull(engine, entry) {
  try { return (engine && typeof engine.runtimeOf === 'function' && engine.runtimeOf(entry)) || null } catch { return null }
}

/** 汇总表的总数：调用次数、输入、输出、缓存读。 */
export function sumUsage(list) {
  const t = { calls: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 }
  for (const n of list || []) for (const f of Object.keys(t)) t[f] += num(n && n[f])
  return t
}

/** 读本条目现存的全部日志（.3 → .2 → .1 → 当前，旧的在前），只解析 kinds 里的类别。读不到的文件跳过，不往外抛。 */
export async function readRetainedRows(logFile, kinds = USAGE_KINDS) {
  const files = [...Array.from({ length: LOG_KEEP }, (_, i) => `${logFile}.${LOG_KEEP - i}`), logFile]
  const marks = kinds.map((k) => `"kind":"${k}"`)
  const rows = []
  for (const file of files) {
    if (!fs.existsSync(file)) continue
    try {
      const lines = readline.createInterface({ input: fs.createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity })
      for await (const line of lines) {
        if (!marks.some((m) => line.includes(m))) continue
        try { rows.push(JSON.parse(line)) } catch {}
      }
    } catch {}
  }
  return rows
}

/** 第一次读用量时用现存日志补建 T-87 之前的分模型数，整体写进 usageHistoric（重跑是替换，不重复累加）。补过就返回 false。 */
export async function backfillUsage(rt, logFile) {
  if (!rt || (rt.usageLedger && rt.usageLedger.backfilledAt)) return false
  const rows = await readRetainedRows(logFile)
  rt.usageHistoric = Object.fromEntries(usageFromRows(rows, { legacyOnly: true }).byModel)
  rt.usageLedger = { backfilledAt: new Date().toISOString(), historicFrom: String((rows.find((r) => r && r.at) || {}).at || '') }
  return true
}

/** 本任务各模型的全周期用量：补建的历史加 T-87 起的实时累计。没有运行态时直接按现存日志算。 */
export async function usageSummaryFor({ rt, logFile, persist }) {
  if (!rt) return usageList(usageFromRows(await readRetainedRows(logFile)).byModel)
  if (await backfillUsage(rt, logFile)) {
    try { await persist?.() } catch {}
  }
  return usageList(rt.usageHistoric, rt.usageByModel)
}

/** 分轮用量，新的在前，按现存日志算（轮转进回收站的那部分看不到）。offset/limit 分页，每页最多 200 轮。 */
export async function usageRoundsFor({ logFile, offset = 0, limit = 20 }) {
  const { byRound } = usageFromRows(await readRetainedRows(logFile))
  const all = [...byRound.values()].sort((a, b) => b.round - a.round)
  const start = Math.max(0, Math.floor(Number(offset) || 0))
  const size = Math.min(200, Math.max(1, Math.floor(Number(limit) || 20)))
  return {
    roundsTotal: all.length,
    rounds: all.slice(start, start + size).map((r) => {
      const t = r.totals
      return {
        round: r.round, firstAt: r.firstAt, lastAt: r.lastAt, ...sumUsage([t]),
        totalTokens: t.inputTokens + t.outputTokens + t.cacheReadTokens,
        failedCalls: t.failedCalls || 0, fallbackCalls: t.fallbackCalls || 0, estimatedCalls: t.estimatedCalls || 0,
        models: usageList(r.byModel),
      }
    }),
  }
}