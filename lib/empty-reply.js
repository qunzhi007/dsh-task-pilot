/**
 * empty-reply.js — 认出「模型返回空回答」的一轮，按模型服务故障处理（T-84）。
 *
 * 真机事故（2026-11-20 凌晨）：05:22 起同一条模型通道对三个任务的每次请求都返回空回答——
 * assistant/message 的 content 是空数组、用量全 0、流里只有一个 usage 块和 finish stop，宿主照常记
 * turn/end completed。宿主自带的模型接入会把「正常结束但没有内容块」报成可重试的 EMPTY_RESPONSE；
 * 出事的那条通道的接入没有这一步，空回答就成了「正常完成的一轮」。插件把它当普通空轮：记一条
 * empty-round-skip 后不派发，只剩每小时一次的长停摆探活，三个任务停了 6 个半小时。
 *
 * 做法：
 *  ① 收到 assistant/message 事件就记下「这个会话最近一条回复是不是空的」；
 *  ② 一轮 completed 结束、没有实质文档增量、最后一条回复是空的 → 不算任务空转，交给 error-retry
 *     按 empty-reply 类等待重试，试满转人工并写明原因；
 *  ③ 不换会话：出事时三个会话的上下文分别约 36 万、11 万、7 万 token，且都处理过更大的上下文——
 *     故障在通道不在会话，换新会话只会多建几个同样拿不到回答的会话；
 *  ④ 开了任务模型备选（T-79）时先换到下一个备选马上重发，没开、备选用完或任务没在运行时才按 ② 等待重试。
 * 判定口径与宿主一致：只认「没有任何内容块」（或只有空白文字块）。不看耗时：几秒钟结束的一轮也可能是
 * 模型正常回了一句话。收不到 assistant/message 事件时本模块不起作用，行为退回原来的空轮处理。
 */
import { planErrorRetry } from './error-retry.js'

export const EMPTY_REPLY_CLASS = 'empty-reply'
export const EMPTY_REPLY_REASON = '模型返回空回答（没有文字，也没有工具调用）'
const EMPTY_REPLY_WHY = '没有文字，也没有工具调用'
const ts = (s) => Date.parse(s || '') || 0

/** 一条 assistant/message 的载荷是不是空回答。形状认不出来按「不是」处理。 */
export function isEmptyReply(data) {
  const content = data && data.message && data.message.content
  if (!Array.isArray(content)) return false
  return content.every((b) => b && b.type === 'text' && !String(b.text || '').trim())
}

/**
 * 停摆提醒里「会话空闲」时最可能的原因。旧文案一律写「插件没收到轮次结束事件，或指令没有送达」，
 * 而事故当晚轮次结束事件明明收到了：按收没收到、是不是空回答分开写。
 */
export function idleStallReason(runtime) {
  const injectedAt = ts(runtime && runtime.lastInjectedAt)
  if (!(ts(runtime && runtime.lastTurnEndAt) >= injectedAt && injectedAt > 0)) return '会话空闲，但插件没收到新的轮次结束事件，或指令没有送达'
  if (ts(runtime.lastEmptyReplyAt) >= injectedAt) return '上一轮模型返回了空回答（没有文字，也没有工具调用），多半是模型通道故障：换一个模型通道，或稍后再试'
  return '上一轮已经结束，但没有往进度文档写新内容（模型这一轮没有产出），插件按空轮处理、没有续派'
}

/**
 * 接到引擎上的那一层。引擎只需要：收到 assistant/message 调 note，收到 turn/end 时当场问 tailOf，
 * 空轮分支里调 onEmptyRound。
 * @param {object} deps
 * @param {{onError:function}} deps.errorRetry error-retry.js 的实例（等待重试、计次、落盘都用它）
 * @param {function} deps.toHuman 引擎的转人工函数
 * @param {{onTurnError:function}} [deps.taskFallback] task-fallback.js 的实例：空回答先交给它换备选（T-79）
 */
export function createEmptyReply({ errorRetry, toHuman, taskFallback = null, clock = Date.now, logEvent = () => {}, log = () => {} } = {}) {
  const lastBySession = new Map()
  let announced = false

  /** 宿主事件调用：记下这个会话最近一条助手回复。绝不抛错（在宿主的事件链路上）。 */
  function note(sessionId, data) {
    try {
      const sid = String(sessionId || '')
      if (!sid) return
      if (!announced) { announced = true; log('[empty-reply] 已收到 assistant/message 事件，空回答识别可用') }
      const source = (data && data.message && data.message.source) || {}
      lastBySession.delete(sid)
      lastBySession.set(sid, {
        turn: data && data.turn, step: data && data.step, empty: isEmptyReply(data),
        provider: String(source.provider || ''), model: String(source.model || ''),
      })
      if (lastBySession.size > 200) lastBySession.delete(lastBySession.keys().next().value)
    } catch { /* 观测用，不能影响宿主 */ }
  }

  /** 这一轮（turn/end 给的 turn 序号）是不是以空回答结束。不是、序号对不上、或没记到 → null。 */
  function tailOf(sessionId, turn) {
    const m = lastBySession.get(String(sessionId || ''))
    if (!m || !m.empty) return null
    const known = (v) => v !== undefined && v !== null
    if (known(turn) && known(m.turn) && Number(turn) !== Number(m.turn)) return null
    return { turn: m.turn, step: m.step, provider: m.provider, model: m.model }
  }

  /**
   * 空轮分支里调用（tail 非空才调）。换了备选、排了重试或已转人工 → 返回结果（调用方直接 return）；
   * 自动重试被关掉（dispatch.errorRetryMax=0）→ 返回 null，照原来的空轮处理。
   * kept：这一轮开头「正常完成」清零之前的 runtime.errorRetry——空回答不算正常完成，连续次数要接着计。
   */
  async function onEmptyRound(entry, runtime, entryCfg, tail, kept = null) {
    runtime.lastEmptyReplyAt = new Date(Number(clock())).toISOString()
    runtime.lastTurnEndReason = EMPTY_REPLY_REASON
    logEvent(entry, 'empty-reply', {
      round: runtime.round, turn: tail.turn, step: tail.step, provider: tail.provider, model: tail.model,
      hint: '这一轮正常结束但最后一条回复没有任何内容：按模型服务故障处理，不计入空转',
    })
    if (taskFallback) {
      // 换备选的重发不加连续次数也不清零：先放回留着的次数，没换成再恢复原样
      const cleared = runtime.errorRetry
      runtime.errorRetry = kept
      const switched = await taskFallback.onTurnError(entry, runtime, entryCfg, { cls: EMPTY_REPLY_CLASS, reasonText: EMPTY_REPLY_WHY })
      if (switched) return { ...switched, scene: 'empty-reply' }
      runtime.errorRetry = cleared
    }
    if (planErrorRetry({ cls: EMPTY_REPLY_CLASS, max: entryCfg?.dispatch?.errorRetryMax }).disabled) return null
    runtime.errorRetry = kept
    const retried = await errorRetry.onError(entry, runtime, entryCfg, { cls: EMPTY_REPLY_CLASS, reasonText: EMPTY_REPLY_WHY })
    if (retried) return { ...retried, scene: 'empty-reply' }
    const n = Number((runtime.errorRetry && runtime.errorRetry.count) || 1)
    const via = [tail.provider, tail.model].filter(Boolean).join(' / ')
    await toHuman(entry, runtime, `模型连续 ${n} 次返回空回答`,
      `项目 ${entry.displayName} 的模型${via ? `（${via}）` : ''}连续 ${n} 次返回空回答（没有文字，也没有工具调用），自动重试 ${n - 1} 次无效。`
      + '多半是模型通道故障：请换一个模型通道，或稍后点「继续」。',
      `empty-reply-${runtime.round}`, { kind: 'upstream-error' })
    return { ok: false, reason: 'empty reply → waiting_human' }
  }

  return { note, tailOf, onEmptyRound }
}
