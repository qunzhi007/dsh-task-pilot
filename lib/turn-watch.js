/**
 * turn-watch.js — 一轮挂住不动时的看门狗（T-77，根因文档 D3 / D9）。
 *
 * 真机事故（2026-11-19 某项目）：00:27 复审放行了一条 pwsh 命令，之后会话一直显示「在跑」、再没有任何动静，
 * 直到 09:36 宿主才结束这一轮。插件的停摆自愈要求会话空闲，所以整夜没动；停摆提醒又被去重挡掉，
 * 等于 9 小时没人知道，也没有任何东西能让它继续。
 *
 * 这里做三件事：
 *  1. 记「最近一次动静」：模型开始新的一步、工具调用发出（index.js 的两个宿主钩子调 note）。只放内存。
 *  2. tick 里判断：任务在运行、会话不空闲、距最近一次动静超过 dispatch.turnTimeoutMin 分钟
 *     → 记 turn-timeout、面板写明卡在哪、发提醒。同一轮只处理一次；
 *     v0.4.120（2026-11-29 审计）：notify 提醒后同一轮挂住继续恶化（距上次提醒又满一个周期、仍无新动静）
 *     → 再次提醒、换通知键，不再永久静默——某项目 9 小时事故的另一面：停摆自愈要求会话空闲，
 *     一提醒就永久静默等于整夜没人知道。重复提醒不升级为中断；cancel 仍同一轮只一次。
 *  3. dispatch.turnTimeoutAction = 'cancel' 时再多做一步：中断这一轮（宿主 agent.cancel，保留人排队的指令），
 *     这一轮以 aborted 结束后不转人工，带着说明续派。连续两轮都靠中断才结束就不再中断、只提醒，
 *     避免反复杀同一条本来就要跑很久的命令。
 *
 * 没有绑定任务的会话有动静时不判超时：任务派出去的子代理在别的会话里干活时，主会话这边看起来就是
 * 一个一直没返回的工具调用，不能当成挂住。
 *
 * 宿主行为的依据（dsh-agent-loop/lib/index.js，2026-11-19 读源码）：cancel(cause, options) 默认会清空会话里
 * 排队的指令，传 keepInbox:true 才保留；被中断的一轮以 turn/end { kind:'aborted', reason:{ kind:'hook', reason } }
 * 结束。正在执行的命令进程会不会跟着被杀掉，没有在真机上验证过——所以 'cancel' 不是默认值。
 */

export const TURN_TIMEOUT_MIN_DEFAULT = 30
export const TURN_CANCEL_REASON = 'task-pilot turn-watchdog'
/** 连续几轮靠中断才结束后就不再中断（完成一轮清零）。 */
export const CANCEL_STREAK_MAX = 2
const PENDING_NOTE = 'turn-watch'
const MIN = 60000
const ts = (s) => Date.parse(s || '') || 0

/** 钩子载荷里取会话 id：不同钩子给的 agent 形状不完全一样。 */
export const STALL_RENOTIFY_MS = 2 * 3600000

/** F8：停摆通知的去重键。旧键 stall-<上次派发时间> 在同一轮里永远不变，通知层按键永久去重，
 * 挂 9 小时也只有第 20 分钟那一条。现在同一轮每满 everyMs 换一个键，通知才会再发一次；
 * 头一段沿用旧键——升级前已经通知过的停摆，不会因为换了键立刻再发一遍。 */
export function stallNoticeKey(base, nowMs, everyMs = STALL_RENOTIFY_MS) {
  const start = Date.parse(String(base || ''))
  const n = Number.isFinite(start) && everyMs > 0 ? Math.floor((Number(nowMs) - start) / everyMs) : 0
  return n > 0 ? `stall-${base}-r${n}` : `stall-${base}`
}

/** 「已经过去多久」的写法；base 解析不出时间时返回空串。 */
export function elapsedText(base, nowMs) {
  const start = Date.parse(String(base || ''))
  if (!Number.isFinite(start)) return ''
  const min = Math.max(0, Math.round((Number(nowMs) - start) / 60000))
  return min >= 60 ? `${Math.floor(min / 60)} 小时 ${min % 60} 分钟` : `${min} 分钟`
}

export function sessionIdOfAgent(agent) {
  return String((agent && ((agent.session && agent.session.id) || agent.sessionId || agent.id)) || '')
}

function describe(last) {
  if (last && last.what === 'tool-start') return `工具 ${last.tool || '（未知）'} 的调用发出后一直没有返回（命令卡住，或在等人工审批）`
  if (last && last.what === 'step') return '模型开始了新的一步，之后一直没有回应（多半是模型服务那边卡住）'
  return '本轮指令发出后没有收到任何动静'
}

/**
 * 纯判断：这一轮算不算挂住了。不算返回 null。
 * @param {object} o
 * @param {object} o.runtime
 * @param {{turnTimeoutMin?:number}} o.dispatchCfg
 * @param {string} o.agentStatus 宿主给的会话状态；空（会话不在线）或 'idle' 都不归这里管（有停摆自愈）
 * @param {{at:number, what:string, tool?:string}|null} o.last 这个会话最近一次动静
 * @param {number} o.otherAt 没有绑定任务的会话最近一次动静的时刻（设计局限，2026-11-29 审计留档：
 *   不区分本任务派出的子代理与无关会话，无关会话的动静也会推迟挂住判定）
 * @param {number} o.bootAt 插件这次加载的时刻（加载之前的动静没记到，不能当成「一直没动静」）
 * @returns {{silentMin:number, limitMin:number, what:string, tool:string, where:string, repeat?:boolean}|null}
 *   repeat=true 表示这一轮之前已按 notify 提醒过、本次是挂住继续恶化的再次提醒
 */
export function judgeTurnTimeout({ runtime, dispatchCfg, agentStatus, last = null, otherAt = 0, bootAt = 0, now = Date.now() } = {}) {
  const limitMin = Number(dispatchCfg && dispatchCfg.turnTimeoutMin)
  if (!(limitMin > 0)) return null
  if (!runtime || String(runtime.runStatus || '') !== 'running' || !runtime.sessionId) return null
  if (!agentStatus || agentStatus === 'idle') return null
  const tw = runtime.turnWatch
  const handled = Boolean(tw && Number(tw.round) === Number(runtime.round || 0) && tw.sessionId === runtime.sessionId)
  /* 同一轮已处理过：cancel/未知 action 的旧记录保持「只处理一次」；notify 记录不再永久静默——
   * 挂住继续恶化时要再次提醒（某项目 9 小时事故的另一面：停摆自愈要求会话空闲进不来，
   * 一提醒就永久静默等于整夜没人知道。2026-11-29 审计）。 */
  if (handled && tw.action !== 'notify') return null
  const roundStart = Math.max(ts(runtime.lastInjectedAt), Number(bootAt) || 0)
  const mine = last && Number(last.at) >= roundStart ? last : null
  const anchor = Math.max(roundStart, ts(runtime.runStatusChangedAt), mine ? Number(mine.at) : 0, Number(otherAt) || 0)
  if (!anchor) return null
  /* 同一轮已提醒过：等待锚点取「最新动静」与「上次提醒时刻」的较大者——
   * 有新动静从动静重新计时，没新动静从上次提醒重新计时；满一个周期再提醒。 */
  const waitAnchor = handled ? Math.max(anchor, Date.parse(tw.at || '') || 0) : anchor
  if (now - waitAnchor < limitMin * MIN) return null
  return {
    silentMin: Math.floor((now - anchor) / MIN), limitMin,
    what: mine ? String(mine.what || '') : 'none', tool: mine && mine.what === 'tool-start' ? String(mine.tool || '') : '',
    where: describe(mine), repeat: handled,
  }
}

/** 中断后续派时发给任务模型的话：说清不是它的错、卡在哪、别原样重试、长命令放后台。 */
export function turnTimeoutText({ silentMin, where, tool }) {
  return [
    `上一轮被插件中断了：${where}，已经 ${silentMin} 分钟没有任何动静。不是任务本身出错。`,
    '请从断点继续：先看进度文档末尾和工作区现状（上一轮可能已经改了一部分文件、跑了一部分命令），',
    '确认哪些已经做完，再接着做没做完的部分，不要从头重做。',
    tool
      ? `不要原样再执行上一轮卡住的那次 ${tool} 调用：它如果本来就要跑很久、或者会一直等输入（启动服务或界面程序、等待按键、长时间渲染或编译），`
        + '改成放到后台运行、把输出写进日志文件、带上超时，再轮询日志看结果。'
      : '',
    '本轮照常按固定指令在进度文档追加进展并收尾，并写明上一轮卡在哪一步。',
  ].join('')
}

/** turn/end 的原因里是不是带着看门狗自己的中断标记（人点停止、宿主关闭会话的 aborted 不带）。 */
export function isOwnCancel(reasonObj, reasonText = '') {
  if (String(reasonText || '').includes(TURN_CANCEL_REASON)) return true
  try { return JSON.stringify(reasonObj || null).includes(TURN_CANCEL_REASON) } catch { return false }
}

/**
 * 接到引擎上的那一层。引擎只需要：tick 里调 check，一轮非正常结束时问 onAbnormalEnd，正常完成一轮调 onCompleted。
 * runtime.turnWatch = { round, sessionId, at, silentMin, where, tool, action, resumed? } 随 runtime 落盘。
 * @param {object} deps
 * @param {function(string):boolean} deps.isBound 这个会话是不是绑定了某个任务
 */
export function createTurnWatch({
  host, clock = Date.now, persist = async () => {}, logEvent = () => {}, log = () => {},
  emit = async () => {}, isBound = () => true,
} = {}) {
  const nowMs = () => Number(clock())
  const bootAt = nowMs()
  const lastBySession = new Map()
  let otherAt = 0

  /** 宿主钩子调用：记一次动静。what = 'step' | 'tool-start'。绝不抛错（钩子在宿主的主链路上）。 */
  function note(sessionId, what, tool = '') {
    try {
      const sid = String(sessionId || '')
      if (!sid) return
      if (!isBound(sid)) { otherAt = nowMs(); return }
      lastBySession.delete(sid)
      lastBySession.set(sid, { at: nowMs(), what: String(what || ''), tool: String(tool || '') })
      if (lastBySession.size > 200) lastBySession.delete(lastBySession.keys().next().value)
    } catch { /* 观测用，不能影响宿主 */ }
  }

  function cancelTurn(sessionId) {
    try {
      const agent = host && typeof host.getAgent === 'function' ? host.getAgent(sessionId) : null
      if (!agent || typeof agent.cancel !== 'function') return { ok: false, reason: '宿主没有提供中断接口' }
      agent.cancel({ kind: 'hook', reason: TURN_CANCEL_REASON }, { keepInbox: true })
      return { ok: true }
    } catch (error) { return { ok: false, reason: String((error && error.message) || error) } }
  }

  /** tick 里对每个运行中的任务调用。这一轮判定为挂住并已处理 → true；其余 false。 */
  async function check(entry, runtime, entryCfg, agentStatus) {
    const d = (entryCfg && entryCfg.dispatch) || {}
    const hit = judgeTurnTimeout({
      runtime, dispatchCfg: d, agentStatus, now: nowMs(), bootAt, otherAt,
      last: lastBySession.get(String((runtime && runtime.sessionId) || '')) || null,
    })
    if (!hit) return false
    const streak = Number(runtime.turnCancelStreak || 0)
    let action = 'notify'
    let why = ''
    /* 同一轮的再次提醒只提醒、不再中断：第一次处理没能解开挂住时，升级动作交给
     * streak 上限与人工，重复路径不重复 cancel（也不碰续派语义）。 */
    if (hit.repeat !== true && d.turnTimeoutAction === 'cancel') {
      if (streak >= CANCEL_STREAK_MAX) why = `已经连续 ${streak} 轮靠中断才结束，这次不再中断`
      else {
        const res = cancelTurn(runtime.sessionId)
        if (res.ok) action = 'cancel'
        else why = `中断没有成功：${res.reason}`
      }
    }
    const notifiedCount = hit.repeat === true
      ? Number((runtime.turnWatch && runtime.turnWatch.notifiedCount) || 1) + 1
      : 1
    runtime.turnWatch = {
      round: Number(runtime.round || 0), sessionId: runtime.sessionId, at: new Date(nowMs()).toISOString(),
      silentMin: hit.silentMin, where: hit.where, tool: hit.tool, action, notifiedCount,
    }
    if (action === 'cancel') runtime.turnCancelStreak = streak + 1
    const tail = action === 'cancel'
      ? '插件已中断这一轮，等它结束后带着说明自动续派'
      : `要人到会话里看一眼${why ? `（${why}）` : ''}`
    runtime.lastNote = `这一轮已经 ${hit.silentMin} 分钟没有动静：${hit.where}。${tail}${notifiedCount > 1 ? `（第 ${notifiedCount} 次提醒）` : ''}`
    await persist(entry)
    logEvent(entry, 'turn-timeout', {
      round: runtime.round, silentMin: hit.silentMin, limitMin: hit.limitMin, last: hit.what, tool: hit.tool,
      agentStatus: String(agentStatus || ''), action, note: why, notifiedCount,
    })
    log(`[engine] ${entry.id} 第 ${runtime.round} 轮 ${hit.silentMin} 分钟没有动静（${hit.what}${hit.tool ? ' ' + hit.tool : ''}）→ ${action}${notifiedCount > 1 ? `（第 ${notifiedCount} 次提醒）` : ''}`)
    try {
      await emit(entry, runtime, {
        kind: 'stalled',
        text: `${runtime.lastNote}（round=${runtime.round}，会话状态=${agentStatus}）`,
        question: `项目 ${entry.displayName} 这一轮挂住了，是否人工检查？`,
        /* 重复提醒换通知键：通知层按 updateKey 去重，同键会被挡掉（挂 9 小时只有第 20 分钟一条的老坑）。 */
        updateKey: `turn-timeout-${runtime.sessionId}-${runtime.round}${notifiedCount > 1 ? `-r${notifiedCount}` : ''}`,
      })
    } catch (error) { log(`[engine] ${entry.id} 挂住提醒发送失败：${String((error && error.message) || error)}`) }
    return true
  }

  /**
   * 一轮非正常结束时调用（引擎在转人工之前问一句）。是看门狗自己中断的那一轮 → 排好续派（走补投通道，会话空闲后
   * 由 tick 投出），返回结果对象；不是 → null，调用方按原来的规则处理（人点停止的 aborted 仍然转人工）。
   */
  async function onAbnormalEnd(entry, runtime, kind, reasonObj) {
    const tw = runtime && runtime.turnWatch
    if (!tw || tw.action !== 'cancel' || tw.resumed === true) return null
    if (kind !== 'aborted' || !isOwnCancel(reasonObj, runtime.lastTurnEndReason)) return null
    tw.resumed = true
    runtime.pendingPrompt = turnTimeoutText(tw)
    runtime.pendingPhase = 'execution_injected'
    runtime.pendingNote = PENDING_NOTE
    runtime.lastNote = `上一轮挂住 ${tw.silentMin} 分钟后被插件中断，正在带着说明续派`
    await persist(entry)
    logEvent(entry, 'turn-timeout-resume', { round: runtime.round, silentMin: tw.silentMin, tool: tw.tool })
    return { ok: true, action: 'turn-timeout-resume', round: runtime.round }
  }

  /** 正常完成一轮：连续中断计数清零。 */
  function onCompleted(runtime) {
    if (runtime && runtime.turnCancelStreak) runtime.turnCancelStreak = 0
  }

  return { note, check, onAbnormalEnd, onCompleted, lastOf: (sid) => lastBySession.get(String(sid || '')) || null }
}