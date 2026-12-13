/**
 * guard.js — 派发门禁 + 并发闸 + 公平预算 + 静默停摆判定 + 跷跷板计数。
 *
 * 门禁沿用现役项目总管的「不确定 → 不推进、转人工」硬规则，并融合
 * 2026-10-24 队头饿死事故后的「候选池 + 每轮预算」思路。
 *
 * ⚠️ 不用 agent.status 轮询判完成；status 只作投递前的保守检查
 *    （turn/end 时宿主 status 可能仍为 running，官方 practices 明确说明）。
 */
import { planBusyReason } from './plan-format.js'

/**
 * T-101（docs/57）：到轮次上限的那一轮写了 DONE、正等核对（done-check.js 记下的 doneClaimRound 就是这一轮）时，
 * 放行这一轮核对。只放一轮：核对那一轮已经超过上限，不会再放。
 */
export function isDoneCheckAtCap(runtime, cap) {
  const round = Number((runtime && runtime.round) || 0)
  return round > 0 && round === Number(cap) && Number(runtime.doneClaimRound) === round
}

export function createGuard(clock = Date.now) {
  const inFlight = new Set()
  const now = () => Number(clock())
  const TERMINAL = new Set(['done', 'waiting_human', 'failed', 'stopped'])

  function recentWakes(runtime) {
    const cutoff = now() - 3600000
    return (runtime.wakeHistory || []).filter(t => Number(t) > cutoff)
  }

  function check({ entryCfg, runtime, docChanged = true, agentStatus, allowManual = false, ignoreRunStatus = false } = {}) {
    const d = entryCfg?.dispatch || {}
    if (!runtime) return { ok: false, reason: 'runtime not found' }
    // v0.4.12：运行开关（开始/暂停/继续/停止）优先于一切派发判定。
    // 默认 runStatus='stopped'，必须人工点「开始」才放行——与 Python 版一致。
    // v0.4.37：暂停来源（pauseKind）不影响本门禁——manual 与 auto 都不派发。
    // 「人工暂停只停派发、代答做完当前轮、纠偏继续」这条差异只体现在 autogate.lifecycleOf，
    // 派发侧保持单一口径，避免出现「暂停了却还在自己往前跑」的歧义。
    if (!ignoreRunStatus) {
      const rs = String(runtime.runStatus || 'stopped')
      if (rs === 'paused') {
        const kind = String(runtime.pauseKind || '') === 'manual' ? '人工暂停' : '自动暂停'
        return { ok: false, reason: `runStatus=paused（${kind}，点「继续」才恢复派发）` }
      }
      if (rs !== 'running') return { ok: false, reason: `runStatus=${rs}（需点「开始」）` }
    }
    const planBusy = planBusyReason(runtime.planCreate)
    if (planBusy) return { ok: false, reason: planBusy }
    // v0.4.12 串行协同：没拿到令牌的一方不得派发。
    const collab = entryCfg?.collab || {}
    if (collab.enabled === true && collab.mode === 'serial' && runtime.collabToken !== true) {
      return { ok: false, reason: '串行协同：当前未持有令牌（等对端交棒）' }
    }
    if (TERMINAL.has(runtime.phase)) return { ok: false, reason: `phase=${runtime.phase}` }
    if (inFlight.has('entry:' + runtime.entryId)) return { ok: false, reason: 'in-flight' }
    if (d.mode === 'manual' && !allowManual) return { ok: false, reason: 'dispatch.mode=manual（需人工点派发）' }
    if (!docChanged) return { ok: false, reason: 'no document delta（空转）' }
    if (agentStatus && agentStatus !== 'idle') return { ok: false, reason: `agent.status=${agentStatus}（留待 tick 补投）` }
    const last = Number(runtime.lastInjectedAt ? Date.parse(runtime.lastInjectedAt) : 0)
    if (last && now() - last < (d.cooldownMs || 3000)) return { ok: false, reason: `cooldown ${d.cooldownMs}ms` }
    if (recentWakes(runtime).length >= (d.maxPerHour || 6)) return { ok: false, reason: `每小时上限 ${d.maxPerHour}` }
    const cap = d.maxRoundsPerTask || 100
    if (Number(runtime.round || 0) >= cap && !isDoneCheckAtCap(runtime, cap)) return { ok: false, reason: `轮次上限 ${d.maxRoundsPerTask} → 转人工` }
    return { ok: true, reason: 'pass' }
  }

  function withInFlight(key, fn) {
    if (inFlight.has(key)) return Promise.resolve({ ok: false, reason: 'in-flight' })
    inFlight.add(key)
    return Promise.resolve().then(fn).finally(() => inFlight.delete(key))
  }

  function recordWake(runtime) {
    runtime.wakeHistory = [...recentWakes(runtime), now()]
    return runtime
  }

  function stuckCount(runtime, key) {
    if (!key) return 0
    if (runtime.lastProblemKey === key) return Number(runtime.stuckCount || 0) + 1
    return 1
  }

  /**
   * 每 tick 最多 maxDispatchPerTick 条待补投指令，按「最久未派发」排序，
   * 避免某个高频任务占满预算把其它任务饿死（api/main.py:392-398 的教训）。
   */
  function fairPending(pairs, budget = 2) {
    return pairs
      .filter(({ runtime }) => runtime && runtime.pendingPrompt && !TERMINAL.has(runtime.phase))
      .sort((a, b) => {
        const ta = Date.parse(a.runtime.lastInjectedAt || a.runtime.createdAt || '') || 0
        const tb = Date.parse(b.runtime.lastInjectedAt || b.runtime.createdAt || '') || 0
        return ta - tb
      })
      .slice(0, Math.max(1, Number(budget) || 2))
  }

  /** 非终态 + 距「最近一次真正推进」过久 = 静默停摆（不主动注入，只告警）。
   *  v0.4.3 修复：同一轮停摆只告警一次——上次告警后 silentStallMin 内不重发，
   *  否则每个 tick（pollMs 级）都会刷一条 stalled 日志。
   *  v0.4.93（T-34，使用者实机反馈「一开始就报静默停摆」）：起点改为
   *  max(lastInjectedAt || createdAt, runStatusChangedAt)——但**只在「开始/继续之后
   *  还没派发过」时**采用 runStatusChangedAt（即 runStatusChangedAt 晚于 lastInjectedAt）。
   *  原因：停止 2 小时后点「开始」，开始时会话正忙、首次派发被推迟，起点还是停止前
   *  那次注入 → 1 分钟内就误报停摆；而一旦真的派发过（lastInjectedAt 更新），
   *  就应以最近一次注入为准，否则长停摆永远判不出来。
   *  阈值与「同一轮只告警一次」不变。 */
  function isSilentStall(runtime, entryCfg) {
    if (!runtime || TERMINAL.has(runtime.phase)) return false
    // 暂停/停止的链不算停摆（人工冻结本来就不推进）。
    const rs = String(runtime.runStatus || 'stopped')
    if (rs !== 'running') return false
    // v0.4.94（使用者实机反馈，001 会话 2026-11-15 13:29-13:36 实证）：队列挂起期间
    // 不算停摆——queueHeld=true 说明有排队指令等消费、链路是「主动等待」而非「无声卡死」，
    // 此时补投本来就被 tick 挡住（engine.js 补投循环 queueHeld → continue），
    // 告警只会刷日志。（queueHeld 由 queueHeld() 轮询与 onInboxInserted 两条路径维护，
    // 读 runtime 状态位即可，不在此处探测宿主。）
    // T-75（2026-11-19 TP·015 静默 9h30m 实证）：上面那条不能无条件生效——「清除挂起」
    // 本来只在「即将派发/补投」时才探测（engine.js queueHeld 调用点），而空轮不派发、
    // pendingPrompt 为空又不进补投循环时两条路都不通，于是置位后永不再探测：本判据把告警
    // 与自愈一起关掉，形成「不派发、不告警、不自愈」的静默死锁（01:04 置位 → 10:38 重启，
    // 9h30m 零日志）。现在只在**宽限期**内静默，超过 dispatch.queueHoldTtlMin 就按普通停摆
    // 处理，让 engine 的告警/自愈路径重新拿到控制权。queueHeldSince 缺失（旧 runtime）仍按
    // 旧行为静默，避免升级后对存量挂起误报。
    if (runtime.queueHeld === true) {
      const ttlMin = Math.max(1, Number(entryCfg?.dispatch?.queueHoldTtlMin ?? 10))
      const heldSince = Date.parse(runtime.queueHeldSince || '') || 0
      if (!heldSince || now() - heldSince <= ttlMin * 60000) return false
    }
    const min = Number(entryCfg?.dispatch?.silentStallMin || 20)
    const injected = Date.parse(runtime.lastInjectedAt || runtime.createdAt || '') || 0
    const statusChanged = Date.parse(runtime.runStatusChangedAt || '') || 0
    // 只有「开始/继续」比最近一次注入更晚时，才用开始时间作起点（刚开始还没派发）。
    const anchor = statusChanged > injected ? statusChanged : injected
    if (!anchor) return false
    if (now() - anchor <= min * 60000) return false
    const lastNotice = Date.parse(runtime.lastStallNoticeAt || '') || 0
    if (lastNotice && now() - lastNotice < min * 60000) return false
    return true
  }

  return { check, withInFlight, recordWake, stuckCount, fairPending, isSilentStall, recentWakes, inFlight, TERMINAL }
}
