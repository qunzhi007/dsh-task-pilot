/**
 * loop-mount.js — 模型自循环检测的宿主挂载层（v0.4.83，批次 B1）。
 *
 * 职责单一：把 loop-detect.js 的纯函数接到宿主事件（tools/post-execute + agent/pre-step），
 * 干预动作（cancel → 压缩门控 → 恢复提示）与状态（重复链/干预预算）per-session 内存态。
 * 纯函数与状态推进解耦（可单测），宿主交互集中在本文件（与插件分层惯例一致）。
 *
 * 挂点一手实证（tools/asar-inspect.js，2026-11-14）：
 *  - tools/post-execute 是 waterfall：`ctx.on('tools/post-execute', async (exec, result, next) => …)`
 *    （dsh-spill-policy/lib/index.js:237、dsh-repeat-tool-reminder/lib/index.js:2252 同款；
 *    被拒调用同样经过 → 「反复试被拒调用」这种最典型的空转也能抓到）。
 *  - agent/pre-step 签名 `({ agent, messages, step, signal }, next)`
 *    (dsh-agent-instructions/lib/index.js:1480)：扫 messages 找真人消息复位 episode。
 *  - 干预后 `agent.whenIdle()` 等待收尾（dsh-agent-loop/lib/index.js:602 附近有该方法）。
 *
 * 默认关（计划 §0.4 红线：借鉴项全部默认关），cfg.loopDetect.enabled 打开才安装。
 */
import {
  advanceRepeatChain,
  canonicalizeArguments,
  decideLoopVerdict,
  isHumanResetMessage,
  renderLoopNotice,
  renderRecoveryPrompt,
} from './loop-detect.js'

const EMPTY_STATE = () => ({ chain: undefined, interventions: 0 })

/**
 * @param {{cfg: object, host: object, log: function}} deps
 */
export function createLoopMount({ cfg, host, log }) {
  const states = new Map() // sessionId -> { chain, interventions }

  function policyOf() {
    const ld = cfg.loopDetect || {}
    return {
      enabled: ld.enabled === true,
      repeatThreshold: Number(ld.repeatThreshold || 4),
      compact: ld.compact !== false,
    }
  }

  /** compaction 服务探测（干预第三步；缺席则降级为只中断+重发，行为如实降级）。 */
  let compactionAvailable = undefined
  function compactionProbe() {
    if (compactionAvailable !== undefined) return compactionAvailable
    try { compactionAvailable = Boolean(host.service?.('compaction')) } catch { compactionAvailable = false }
    return compactionAvailable
  }

  function stateOf(sid) {
    if (!states.has(sid)) states.set(sid, EMPTY_STATE())
    return states.get(sid)
  }

  /** agent/pre-step：扫进入 step 的 messages，真人消息复位链与干预预算。 */
  async function onPreStep(context, next) {
    if (policyOf().enabled !== true) return next()
    try {
      const sid = String(context?.agent?.id || '')
      const messages = Array.isArray(context?.messages) ? context.messages : []
      for (const m of messages) {
        if (isHumanResetMessage(m)) {
          states.delete(sid)
          log(`[loop-detect] ${sid.slice(0, 12)}: 真人消息 → 重复链与干预预算已复位`)
          break
        }
        if (m?.source?.kind === 'task-pilot') break // 本插件注入不属于真人新输入，不打断既有链
      }
    } catch (e) { log(`[loop-detect] pre-step 复位扫描异常（不影响步骤）: ${String(e && e.message || e)}`) }
    return next()
  }

  /**
   * tools/post-execute：每次工具调用落定后推进重复链并裁决。
   * 被拒调用同样经过（一手证据），状态 per-session 内存态：重启即清零 → 保守重新计数。
   */
  async function onPostExecute(exec, result, next) {
    if (policyOf().enabled !== true) return next()
    try {
      const sid = String(exec?.agent?.id || exec?.agent?.sessionId || '')
      if (!sid) return next()
      const name = String(exec?.name || exec?.tool || '')
      if (!name) return next()
      const canonical = canonicalizeArguments(exec?.args ?? exec?.parameters ?? null)
      const state = stateOf(sid)
      state.chain = advanceRepeatChain(state.chain, name, canonical)
      const verdict = decideLoopVerdict(state.chain, policyOf(), false, state.interventions)
      if (verdict.kind === 'continue') return next()

      if (verdict.kind === 'nudge') {
        log(`[loop-detect] ${sid.slice(0, 12)}: ${verdict.name} 连续 ${verdict.count} 次 → nudge（有驱动接管或预算到顶，只投纠正上下文）`)
        try {
          const agent = host.getAgent?.(sid)
          if (typeof agent?.inject === 'function') agent.inject(renderLoopNotice(verdict.name, verdict.count, canonical))
        } catch {}
        state.chain = undefined // nudge 后断链重新计数，避免每步都 nudge
        return next()
      }

      // intervene：中断本轮 → 等收尾 → （压缩门控）→ 恢复提示。
      const st = stateOf(sid)
      st.interventions = Number(st.interventions || 0) + 1
      log(`[loop-detect] ${sid.slice(0, 12)}: ${verdict.name} 连续 ${verdict.count} 次 → intervene（第 ${st.interventions} 次）`)
      state.chain = undefined
      try {
        const agent = host.getAgent?.(sid)
        if (!agent) return next()
        if (typeof agent.cancel === 'function') agent.cancel({ kind: 'hook', reason: 'task-pilot loop-detect' })
        if (typeof agent.whenIdle === 'function') await agent.whenIdle()
        let compacted = false
        if (policyOf().compact && compactionProbe() && typeof agent.compaction?.compactNow === 'function') {
          try { await agent.compaction.compactNow(agent); compacted = true } catch (e) { log(`[loop-detect] compaction 失败（降级只中断+重发）: ${String(e && e.message || e)}`) }
        }
        host.followup(sid, renderRecoveryPrompt(verdict.name, verdict.count, compacted).map(b => b.text).join('\n'))
      } catch (e) {
        log(`[loop-detect] 干预动作异常（本轮放行）: ${String(e && e.message || e)}`)
      }
      return next()
    } catch (e) {
      log(`[loop-detect] post-execute 扫描异常（放行）: ${String(e && e.message || e)}`)
      return next()
    }
  }

  return { onPreStep, onPostExecute, policyOf, stateOf }
}
