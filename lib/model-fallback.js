/**
 * model-fallback.js — 模型路由解析纯函数（v0.4.84 批次 B2 → docs/19 T-79 收敛）。
 *
 * T-79（docs/24）把「任务模型失败自动切换」的整体逻辑搬到独立模块 task-fallback.js：
 * 由引擎在轮次以 error 结束时判定、换模型、安排立即重发，并在正常完成后试主模型切回。
 * 本模块随之收敛，只保留仍被使用的两个纯函数：把 "provider/model" 字符串或
 * {provider, model} 对象解析成规范路由，以及判断两条路由是否相同。
 * 原来的触发码 / episode / 选候选函数已删除（对应测试同步删除）。
 *
 * 本模块全纯函数、零运行时依赖 —— node:test 双模式覆盖（D3 规范）。
 */

/**
 * @typedef {{provider:string, model:string}} ModelRoute
 */

/** 解析 "provider/model" 或 {provider, model} 为规范路由；无效返回 null。 */
export function parseModelRoute(input) {
  if (!input) return null
  if (typeof input === 'string') {
    const i = input.indexOf('/')
    if (i <= 0 || i === input.length - 1) return null
    const provider = input.slice(0, i).trim()
    const model = input.slice(i + 1).trim()
    if (!provider || !model) return null
    return { provider, model }
  }
  if (typeof input === 'object') {
    const provider = String(input.provider || '').trim()
    const model = String(input.model || '').trim()
    if (!provider || !model) return null
    return { provider, model }
  }
  return null
}

/** 两条路由是否同一（provider+model 全等）。 */
export function sameRoute(a, b) {
  const x = parseModelRoute(a)
  const y = parseModelRoute(b)
  return Boolean(x && y && x.provider === y.provider && x.model === y.model)
}
