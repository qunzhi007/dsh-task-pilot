/**
 * host-model.js — 给任务会话选模型、读上一次真正发出去的请求用的模型（docs/24 T-79，只有 task-fallback.js 用）。
 * 由 createHostAdapter 接进适配器，对外是 host.selectModel / host.lastRequestModelOf。
 * 单独成文件是因为 host.js 已经接近体量守卫的 800 行上限。
 */
export function createHostModel(getAgent) {
  /** 给会话选模型：从下一步开始生效。不带 reasoningEffort 时 DSH 不沿用旧的。 */
  function selectModel(sessionId, route) {
    const agent = getAgent(sessionId)
    if (!agent) return { ok: false, reason: 'session not live' }
    const m = agent.model
    if (!m || typeof m.select !== 'function') return { ok: false, reason: 'agent.model.select 不存在（DSH 版本不支持）' }
    try {
      const sel = { provider: String(route.provider), model: String(route.model) }
      if (route.reasoningEffort) sel.reasoningEffort = String(route.reasoningEffort)
      m.select(sel)
      return { ok: true }
    } catch (error) { return { ok: false, reason: String(error && error.message || error) } }
  }

  /** 上一次真正发出去的请求用的模型（没发过请求返回 ok:false）。 */
  function lastRequestModelOf(sessionId) {
    const agent = getAgent(sessionId)
    if (!agent) return { ok: false, reason: 'session not live' }
    try {
      const c = typeof agent.session?.requestHeader === 'function' ? agent.session.requestHeader()?.config : null
      if (c && (c.provider || c.model)) return { ok: true, provider: String(c.provider || ''), model: String(c.model || '') }
    } catch {}
    return { ok: false, reason: 'no request yet' }
  }

  return { selectModel, lastRequestModelOf }
}
