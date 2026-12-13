/* review-models.js — 复审模型怎么选、失败了按什么顺序换备选（docs/48 T-95 从 autogate.js 搬出）。
 *
 * 审批代答（autogate.askModel）和「汇总分析发飞书」（summary-analyst.js）共用这一份规则，口径不会分叉。
 * 规则本身没有变：
 *  - 主模型：autogate.model（门禁里「复审模型」一栏）> correction 主模型。v0.4.41（用户需求③「未选择复审模型
 *    就默认使用分析模型」）：复审用于代答、分析用于纠偏/校准/裁决，两者可分别选也可共用。
 *  - 备选：autogate.fallbackModel > correction 备选 > correction 主模型（只在主模型取自 autogate.model 时，互兜底）；
 *    和主模型相同的、重复的去掉。
 * 纯函数：只看传进来的两段配置，不读盘。从哪里读配置由调用方决定（autogate 一律 registry.readConfig）。
 */

/** @returns {{provider:string, model:string, source:string}|null} */
export function pickReviewModel(gateCfg, correction) {
  const c = gateCfg && gateCfg.model && gateCfg.model.provider && gateCfg.model.model ? gateCfg.model : null
  if (c) return { provider: c.provider, model: c.model, source: 'autogate.model' }
  const cor = correction || {}
  /* v0.4.117：correction.source='manual' 时也作为复审模型——插件自有 OpenAI 兼容通道，
   * 能显式发 thinking:{type:'disabled'}（智谱 glm-4.5 强制思考时单次 60 秒会撞超时）。
   * 优先级仍在 autogate.model 之后（用户显式选的 DSH 复审模型优先）。 */
  if (cor.source === 'manual' && cor.manual && cor.manual.baseUrl && cor.manual.model) {
    return { provider: 'manual', model: String(cor.manual.model), source: 'correction.manual', manual: cor.manual }
  }
  if (cor.provider && cor.model) return { provider: cor.provider, model: cor.model, source: 'correction(默认)' }
  return null
}

/** @returns {Array<{provider:string, model:string, source:string}>} */
export function pickReviewFallbacks(gateCfg, correction, primary) {
  const out = []
  const push = (p, m, src, manual) => {
    if (!p || !m) return
    if (primary && primary.provider === p && primary.model === m) return
    if (out.some(x => x.provider === p && x.model === m)) return
    out.push({ provider: p, model: m, source: src, ...(manual ? { manual } : {}) })
  }
  const fb = (gateCfg && gateCfg.fallbackModel) || {}
  push(fb.provider, fb.model, 'autogate.fallbackModel')
  const cor = correction || {}
  push(cor.fallbackProvider, cor.fallbackModel, 'correction.fallback')
  if (primary && primary.source === 'autogate.model') {
    if (cor.source === 'manual' && cor.manual && cor.manual.baseUrl && cor.manual.model) {
      push('manual', String(cor.manual.model), 'correction.manual', cor.manual)
    } else if (cor.provider && cor.model) push(cor.provider, cor.model, 'correction')
  }
  return out
}

/** 按尝试顺序排好：主模型 + 最多 3 个备选（和 askModel 的 attempts 同一口径）。一个都没配返回空数组。 */
export function reviewChain(config) {
  const gate = (config && config.autogate) || {}
  const cor = (config && config.correction) || {}
  const primary = pickReviewModel(gate, cor)
  return primary ? [primary, ...pickReviewFallbacks(gate, cor, primary).slice(0, 3)] : []
}
