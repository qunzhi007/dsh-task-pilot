/**
 * instant-advice.js — 复审结论、纠偏结论、计划校准结论不等下一次派发，会话还在跑就直接插进去（S-2）。
 *
 * 为什么要有（负责人 2026-11-19 要求）：这三类结论原先只存进 runtime.pending*，等下一次派发时才随指令附带。
 * 一轮可能跑几十分钟，这期间任务模型看不到「刚才那个申请为什么被拒、该换什么做法」「你已经偏离计划」，
 * 会在错误的路上反复重试。宿主的 agent.steer 把消息排到「下一步边界」：当前这一步跑完模型就能读到，
 * 模型即便正要收尾也会因此再走一步（宿主源码 dsh-agent-loop/lib/index.js:573、790-798，2026-11-19 核实）。
 *
 * 规则：
 *  - 只在会话正在运行时插入；会话空闲时不动，结论留在 pending*，由紧接着的派发带上（与原先一致）。
 *  - 插入成功才清对应的 pending*（否则下一次派发会重复带一遍）；插入失败或被跳过，pending* 原样保留，兜底不变。
 *  - 影子模式（dryRun）不插入；dispatch.instantAdvice=false 关闭本功能。
 *  - 同一段文字 2 分钟内不重复插；每小时条数上限跟该任务的 autogate.maxPerHour 走（默认 120，
 *    负责人 2026-11-19：不要另设 30），超出的留给下一次派发。
 */
import { md5 } from './state.js'
import { AUTOGATE_MAX_PER_HOUR_DEFAULT } from './config.js'
import { numOpt } from './pure/num-opt.js'

const FIELDS = { gate: 'pendingGateAdvice', correction: 'pendingCorrection', plan: 'pendingPlanCalibration' }
const LABELS = { gate: '审批复审', correction: '纠偏分析', plan: '计划校准' }
export const INSTANT_ADVICE_DEDUPE_MS = 2 * 60000
export const INSTANT_ADVICE_MAX_PER_HOUR = AUTOGATE_MAX_PER_HOUR_DEFAULT
const HOUR = 3600000

/** 插进会话的正文：标明来源，说清这不是新任务。 */
export function instantAdviceText(kind, body) {
  return [
    '【项目总管·即时提醒｜' + (LABELS[kind] || kind) + '】',
    String(body || '').trim(),
    '（这条是插件在本轮进行中插入的提醒，不是新的任务指令：先按它调整做法，再继续当前工作；本轮收尾照常。）',
  ].join('\n')
}

export function createInstantAdvice({ host, cfg = {}, clock = Date.now, persist = async () => {}, logEvent = () => {}, log = () => {} } = {}) {
  /**
   * 把 runtime.pending*（kind = gate | correction | plan）里的结论立刻插进正在跑的会话。
   * @returns {{ok:true, via:string} | {ok:false, skipped?:string, reason?:string}}
   */
  function push(entry, runtime, entryCfg, kind) {
    // 日志里的类别字段叫 advice：logEvent 把 data 展开在 kind 之后，再叫 kind 会把事件名盖掉
    const field = FIELDS[kind]
    const body = field ? String((runtime && runtime[field]) || '').trim() : ''
    if (!body) return { ok: false, skipped: 'empty' }
    const d = (entryCfg && entryCfg.dispatch) || {}
    if (d.instantAdvice === false) return { ok: false, skipped: 'disabled' }
    if (cfg.dryRun === true || d.dryRun === true || runtime.dryRun === true) return { ok: false, skipped: 'dry-run' }
    const sid = String(runtime.sessionId || '').trim()
    if (!sid) return { ok: false, skipped: 'unbound-session' }
    if (!host || typeof host.steer !== 'function') return { ok: false, skipped: 'host-no-steer' }
    if (host.statusOf(sid) !== 'running') return { ok: false, skipped: 'session-not-running' }
    const now = Number(clock())
    const sha = md5(body)
    const recent = (Array.isArray(runtime.instantAdviceRecent) ? runtime.instantAdviceRecent : [])
      .filter((x) => x && now - Number(x.at || 0) < HOUR)
    if (recent.some((x) => x.sha === sha && now - Number(x.at || 0) < INSTANT_ADVICE_DEDUPE_MS)) return { ok: false, skipped: 'duplicate' }
    /* v0.4.130（P1-7 正确性）：即时提醒的每小时上限跟该任务的 autogate.maxPerHour 走，
     * 但旧写法 `Number(cfg) || 默认` 加 `Math.max(1, ...)` 把显式 0 变成 120——
     * 用户配 0（零放行、全转人工）本意是不插即时提醒，结果插得最勤。
     * 现在 0 就是 0：recent.length >= 0 恒真 → 直接走 hourly-cap 跳过。 */
    const cap = numOpt(entryCfg?.autogate?.maxPerHour, INSTANT_ADVICE_MAX_PER_HOUR, { min: 0, round: true })
    if (recent.length >= cap) {
      logEvent(entry, 'advice-steer-skipped', { round: runtime.round, advice: kind, reason: 'hourly-cap', cap })
      return { ok: false, skipped: 'hourly-cap' }
    }
    let res
    try {
      res = host.steer(sid, instantAdviceText(kind, body), { sourceKindMode: cfg.sourceKindMode })
    } catch (error) {
      res = { ok: false, reason: String((error && error.message) || error) }
    }
    if (!res || res.ok !== true) {
      const reason = String((res && res.reason) || 'steer failed')
      logEvent(entry, 'advice-steer-failed', { round: runtime.round, advice: kind, reason })
      return { ok: false, reason }
    }
    runtime[field] = ''
    runtime.instantAdviceRecent = [...recent, { at: now, sha, kind }]
    runtime.lastInstantAdviceAt = new Date(now).toISOString()
    try { const p = persist(entry); if (p && typeof p.catch === 'function') p.catch(() => {}) } catch {}
    logEvent(entry, 'advice-steered', { round: runtime.round, advice: kind, chars: body.length, via: res.via || 'steer', text: body.slice(0, 300) })
    log('[engine] ' + entry.id + ' 即时提醒已插入会话（' + (LABELS[kind] || kind) + '，' + body.length + ' 字）')
    return { ok: true, via: res.via || 'steer' }
  }

  return { push }
}
