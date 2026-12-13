/**
 * task-fallback.js — 任务模型备选（docs/24 T-79）。
 *
 * 任务模型这一轮因上游故障以 error 结束：换到备选马上重发一轮；备选也报错就按顺序换下一个；
 * 用备选做完一轮后先试一次主模型，试通才切回，没试通就继续用备选，下一轮做完再试。
 * T-84 认出的空回答（一轮正常结束、最后一条回复没有任何内容）也一样换：empty-reply.js 调 onTurnError 时直接给类别 empty-reply。
 *
 * 为什么在轮末做、不在 agent/request-error 里原地换（v0.4.84 批次 B2 的做法）：真机上原地换让任务模型
 * 整轮重做，换的模型当场不生效，填多个备选会跳过前面的，换过去也不切回（docs/24 第 0、1.2 节）。
 * 换模型走 host.selectModel（agent.model.select，从下一步起生效）；重发走 error-retry 的补投通道
 * （scheduleNow，不等待），门禁、排队、每小时上限照常生效。
 * 只在任务运行中（runStatus=running）动模型：暂停或停止时人自己在会话里发消息，插件不换也不切回。
 *
 * runtime.taskFallback（没在用备选时为 null，随 runtime 落盘）：
 *   { sessionId, primary: {provider, model, reasoningEffort}, active: {provider, model},
 *     since, sinceRound, switches, probeFails }
 *   sinceRound 是第一轮用备选跑的轮次：报错的那一轮还是主模型，换模型后重发的下一轮才用备选。
 * runtime.taskFallbackLast = { restoredRound, flaps }：上一次切回在第几轮、已经来回了几次（防来回）。
 * 默认关（taskFallback.enabled=false）。taskFallback.triggerCodes 不再使用，按 classifyTurnError 的类别判断。
 */
import { classifyTurnError, classLabel } from './error-retry.js'
import { parseModelRoute, sameRoute } from './model-fallback.js'
import { recordModelUsage } from './usage-ledger.js'

export const PROBE_TIMEOUT_MS = 20000
/** 换模型可能有用的类别；鉴权失败、上下文过大、请求被拒收，换了也没用。空回答多半是通道故障，换模型有用。 */
export const SWITCH_CLASSES = new Set(['quota', 'rate-limit', 'transient', 'unknown', 'empty-reply'])
/** 来回切了这么多次之后，用备选至少做满 FLAP_MIN_ROUNDS 轮才再试主模型。 */
export const FLAP_LIMIT = 2
export const FLAP_MIN_ROUNDS = 3
const PROBE_ACTIONS = new Set(['status', 'switch', 'restore', 'probe'])

const routeName = (r) => (r ? `${r.provider}/${r.model}` : '')
const asPrimary = (m) => ({ provider: String(m.provider || ''), model: String(m.model || ''), reasoningEffort: String(m.reasoningEffort || '') })

/**
 * 试一次主模型现在答不答得出一句话：走插件自己调模型的通道（分析、复审用的 host.llmComplete），
 * 不经过任务会话，不往会话里写任何东西。不往外抛。
 */
export async function probeModel(llmComplete, route, timeoutMs) {
  const started = Date.now()
  try {
    const r = await llmComplete({
      provider: String(route.provider), model: String(route.model),
      system: '这是一次连通性检查。',
      messages: [{ role: 'user', content: [{ type: 'text', text: '只回复两个字：收到' }] }],
      temperature: 0, timeoutMs,
    })
    const ok = Boolean(r && r.ok && String(r.text || '').trim())
    return { ok, ms: Date.now() - started, reason: ok ? '' : String((r && r.reason) || '空回复').slice(0, 200), usage: (r && r.usage) || null }
  } catch (error) {
    return { ok: false, ms: Date.now() - started, reason: String(error && error.message || error).slice(0, 200) }
  }
}

/** 顺序表：主模型在最前，后面按设置里的顺序排备选；相同的模型只留第一个。 */
export function fallbackChain(primary, candidates) {
  const chain = []
  for (const raw of [primary, ...(Array.isArray(candidates) ? candidates : [])]) {
    const r = parseModelRoute(raw)
    if (r && !chain.some((c) => sameRoute(c, r))) chain.push(r)
  }
  return chain
}

/** 开了备选并且至少填了一个时返回备选列表，否则 null。 */
function candidatesOf(config) {
  const tf = config && config.taskFallback
  if (!tf || tf.enabled !== true) return null
  const list = (Array.isArray(tf.candidates) ? tf.candidates : []).map(parseModelRoute).filter(Boolean)
  return list.length ? list : null
}

export function createTaskFallback({ host, clock = Date.now, persist = async () => {}, logEvent = () => {}, log = () => {}, scheduleNow } = {}) {
  const nowMs = () => Number(clock())
  const call = (name, ...args) => {
    if (!host || typeof host[name] !== 'function') return { ok: false, reason: `host.${name} 不可用` }
    try { return host[name](...args) || { ok: false, reason: `host.${name} 没有返回结果` } } catch (error) {
      return { ok: false, reason: String(error && error.message || error) }
    }
  }
  const llmComplete = (args) => host.llmComplete(args)
  /* T-87：试探也是插件自己调的模型，用量记进本任务的账（用途 task-probe，记在被试探的主模型名下）。 */
  async function probeAndRecord(entry, runtime, route) {
    const p = await probeModel(llmComplete, route, PROBE_TIMEOUT_MS)
    const rec = recordModelUsage({ rt: runtime, entry, logEvent, scene: 'task-probe', round: runtime.round, provider: route.provider, model: route.model, usage: p.usage, failed: !p.ok })
    if (rec) await persist(entry)
    return p
  }
  const running = (runtime) => String(runtime.runStatus || '') === 'running'
  const stateOf = (runtime, sid) => (runtime.taskFallback && runtime.taskFallback.sessionId === sid ? runtime.taskFallback : null)

  function enterFallback(runtime, sid, st, primary, route) {
    runtime.taskFallback = {
      sessionId: sid,
      primary,
      active: { provider: route.provider, model: route.model },
      since: st ? st.since : new Date(nowMs()).toISOString(),
      sinceRound: st ? st.sinceRound : Number(runtime.round || 0) + 1,
      switches: Number(st ? st.switches : 0) + 1,
      probeFails: st ? Number(st.probeFails || 0) : 0,
    }
  }

  async function clearState(entry, runtime, reason, model = '') {
    runtime.taskFallback = null
    logEvent(entry, 'task-fallback-clear', { round: runtime.round, reason, ...(model ? { model } : {}) })
    await persist(entry)
  }

  /**
   * 一轮以 error 结束时调用。换了模型并排好重发，返回结果对象（调用方直接 return）；不处理返回 null，调用方照原来的流程走。
   * given：调用方已经认出原因时直接给 { cls, reasonText }（T-84 的空回答：cls 是 empty-reply）。
   */
  async function onTurnError(entry, runtime, config, given = {}) {
    const candidates = candidatesOf(config)
    if (!candidates || typeof scheduleNow !== 'function' || !running(runtime)) return null
    const reasonText = String(given.reasonText || runtime.lastTurnEndReason || '')
    const cls = given.cls || classifyTurnError(reasonText)
    if (!SWITCH_CLASSES.has(cls)) return null
    const sid = String(runtime.sessionId || '')
    const cur = call('modelOf', sid)
    const curRoute = cur.ok ? parseModelRoute(cur) : null
    if (!curRoute) {
      log(`[task-fallback] ${entry.id} 读不到当前模型（${cur.reason || '没有供应商或模型名'}），不换`)
      return null
    }
    let st = stateOf(runtime, sid)
    if (runtime.taskFallback && !st) runtime.taskFallback = null
    let primary = st ? st.primary : asPrimary(cur)
    let chain = fallbackChain(primary, candidates)
    let pos = chain.findIndex((c) => sameRoute(c, curRoute))
    if (pos < 0) { // 人把模型改成了名单外的：以它为主模型重新排
      st = null
      runtime.taskFallback = null
      primary = asPrimary(cur)
      chain = fallbackChain(primary, candidates)
      pos = 0
    }
    if (pos > 0) {
      const last = call('lastRequestModelOf', sid)
      if (last.ok && !sameRoute(last, curRoute)) {
        log(`[task-fallback] ${entry.id} 备选 ${routeName(curRoute)} 还没发出过请求，这次报错不算它的，交给等待重试`)
        return null
      }
    }
    const next = chain[pos + 1]
    if (!next) {
      if (st) {
        const back = call('selectModel', sid, st.primary)
        runtime.taskFallback = null
        logEvent(entry, 'task-fallback-exhausted', {
          round: runtime.round, cls, from: routeName(curRoute), to: routeName(st.primary),
          restored: back.ok === true, ...(back.ok ? {} : { reason: String(back.reason || '') }),
        })
        await persist(entry)
      }
      return null
    }
    const sel = call('selectModel', sid, next)
    if (!sel.ok) {
      logEvent(entry, 'task-fallback-failed', { round: runtime.round, step: 'switch', cls, to: routeName(next), reason: String(sel.reason || '') })
      return null
    }
    if (!st && runtime.taskFallbackLast) {
      const last = runtime.taskFallbackLast
      const flapped = Number(runtime.round || 0) - Number(last.restoredRound || 0) <= 1
      runtime.taskFallbackLast = { ...last, flaps: flapped ? Number(last.flaps || 0) + 1 : 0 }
    }
    enterFallback(runtime, sid, st, primary, next)
    const switchedTo = routeName(next)
    const note = `上一轮报错（${classLabel(cls)}），已换到备选模型 ${switchedTo}，马上重发`
    await scheduleNow(entry, runtime, { cls, reasonText, switchedTo, note })
    logEvent(entry, 'task-fallback-switch', { round: runtime.round, cls, from: routeName(curRoute), to: switchedTo, index: pos + 1, of: chain.length - 1 })
    log(`[task-fallback] ${entry.id} ${note}`)
    return { ok: true, action: 'task-fallback-switch', to: switchedTo }
  }

  /** 一轮正常完成时调用：用备选做完一轮，先试一次主模型，试通才切回。 */
  async function onTurnCompleted(entry, runtime) {
    const st = runtime.taskFallback
    if (!st) {
      if (runtime.taskFallbackLast) {
        runtime.taskFallbackLast = null
        await persist(entry)
      }
      return
    }
    if (!running(runtime)) return
    const sid = String(runtime.sessionId || '')
    if (st.sessionId !== sid) return clearState(entry, runtime, 'session-changed')
    const cur = call('modelOf', sid)
    const curRoute = cur.ok ? parseModelRoute(cur) : null
    if (curRoute && !sameRoute(curRoute, st.active)) return clearState(entry, runtime, 'manual-change', routeName(curRoute))
    const flaps = Number((runtime.taskFallbackLast && runtime.taskFallbackLast.flaps) || 0)
    if (flaps >= FLAP_LIMIT && Number(runtime.round || 0) - Number(st.sinceRound || 0) + 1 < FLAP_MIN_ROUNDS) return
    const p = await probeAndRecord(entry, runtime, st.primary)
    if (!p.ok) {
      st.probeFails = Number(st.probeFails || 0) + 1
      logEvent(entry, 'task-fallback-probe-failed', { round: runtime.round, reason: p.reason, ms: p.ms, probeFails: st.probeFails })
      await persist(entry)
      return
    }
    const back = call('selectModel', sid, st.primary)
    if (!back.ok) {
      logEvent(entry, 'task-fallback-failed', { round: runtime.round, step: 'restore', to: routeName(st.primary), reason: String(back.reason || '') })
      await persist(entry)
      return
    }
    runtime.taskFallback = null
    runtime.taskFallbackLast = { restoredRound: Number(runtime.round || 0), flaps }
    const usedMin = Math.max(0, Math.round((nowMs() - (Date.parse(st.since || '') || nowMs())) / 60000))
    logEvent(entry, 'task-fallback-restore', { round: runtime.round, from: routeName(st.active), to: routeName(st.primary), usedMin, probeMs: p.ms })
    log(`[task-fallback] ${entry.id} 主模型 ${routeName(st.primary)} 试通了，已切回（用备选 ${usedMin} 分钟）`)
    await persist(entry)
  }

  /**
   * 真机验证用（routes /task-fallback-probe，docs/24 第 2.4 节）。只在任务暂停或停止、会话在线、开了备选并且
   * 至少填了一个时执行。status / switch / restore 返回 { ok, before, after, state }（before、after 来自 host.modelOf）；
   * probe 只试一次主模型，返回 { ok, ms, reason }，不改任何状态。
   */
  async function probe(entry, runtime, config, action) {
    const act = String(action || '').trim().toLowerCase()
    if (!PROBE_ACTIONS.has(act)) return { ok: false, reason: `action 只能是 status、switch、restore、probe 之一（收到「${act}」）` }
    const runStatus = String(runtime.runStatus || 'stopped')
    if (runStatus !== 'paused' && runStatus !== 'stopped') return { ok: false, reason: `任务在运行（${runStatus}），先暂停再验证` }
    const sid = String(runtime.sessionId || '')
    const live = Boolean(sid) && Boolean(host) && typeof host.statusOf === 'function' && (host.statusOf(sid) || 'not-live') !== 'not-live'
    if (!live) return { ok: false, reason: '任务没有绑定在线会话' }
    const candidates = candidatesOf(config)
    if (!candidates) return { ok: false, reason: '没开任务模型备选，或一个备选都没填' }
    const st = stateOf(runtime, sid)
    const before = call('modelOf', sid)
    if (act === 'probe') {
      const primary = st ? st.primary : (before.ok ? parseModelRoute(before) : null)
      if (!primary) return { ok: false, ms: 0, reason: '读不到主模型' }
      return probeAndRecord(entry, runtime, primary)
    }
    if (act === 'switch') {
      const curRoute = before.ok ? parseModelRoute(before) : null
      if (!curRoute) return { ok: false, reason: '读不到当前模型', before, after: before, state: st }
      const primary = st ? st.primary : asPrimary(before)
      const chain = fallbackChain(primary, candidates)
      const target = chain[1]
      if (!target) return { ok: false, reason: '备选和主模型相同，没有可换的', before, after: before, state: st }
      const sel = call('selectModel', sid, target)
      if (!sel.ok) return { ok: false, reason: String(sel.reason || ''), before, after: call('modelOf', sid), state: st }
      enterFallback(runtime, sid, st, primary, target)
      logEvent(entry, 'task-fallback-switch', { round: runtime.round, cls: 'verify', from: routeName(curRoute), to: routeName(target), index: 1, of: chain.length - 1, via: 'task-fallback-probe' })
      await persist(entry)
    } else if (act === 'restore') {
      if (!st) return { ok: false, reason: '现在没在用备选，不用切回', before, after: before, state: null }
      const sel = call('selectModel', sid, st.primary)
      if (!sel.ok) return { ok: false, reason: String(sel.reason || ''), before, after: call('modelOf', sid), state: st }
      runtime.taskFallback = null
      logEvent(entry, 'task-fallback-restore', { round: runtime.round, from: routeName(st.active), to: routeName(st.primary), via: 'task-fallback-probe' })
      await persist(entry)
    }
    return { ok: true, before, after: call('modelOf', sid), state: runtime.taskFallback || null }
  }

  return { onTurnError, onTurnCompleted, probe }
}
