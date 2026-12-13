/**
 * num-opt.js — 可选数值配置的统一解析（v0.4.130，P1-7）。
 *
 * 为什么需要这个模块：
 *  `Number(x || 默认)` 把「显式填了 0」和「压根没配」混成一件事，而且同一个 0
 *  写成数字还是字符串，结果相反——数字 0 是 falsy 被 `||` 吞成默认值（120），
 *  字符串 "0" 是 truthy 得到 0。于是「autogate.maxPerHour=0 表示零放行」这个
 *  意图，填数字时静默失效、填字符串时才生效，用户在面板上填 0 永远看不到效果。
 *
 * 口径（本模块的全部语义）：
 *  - `undefined` / `null` / 空白串 / 非有限数（NaN、Infinity）→ 视为**没配**，返回 fallback；
 *  - 显式 `0`（数字或 "0"）→ 是**一个合法取值**，按 min 决定是否保留（min=0 时保留）；
 *  - 其余数值按 [min, max] 钳制，round=true 时取整。
 *
 * 纯函数、无 IO，可被 config / autogate / guard / engine 共用，避免各写一份 `||` 又各错一遍。
 */

/**
 * @param {*} value 配置原文（可能来自 JSON、面板输入框、老存档）
 * @param {number} fallback 没配或非法时的回落值
 * @param {{min?: number, max?: number, round?: boolean}} [opts]
 * @returns {number}
 */
export function numOpt(value, fallback, opts = {}) {
  const min = Number.isFinite(opts.min) ? opts.min : 0
  const max = Number.isFinite(opts.max) ? opts.max : Number.POSITIVE_INFINITY
  const round = opts.round === true
  const fb = Number.isFinite(fallback) ? fallback : min
  // 空串要单独判：Number('') === 0，若不拦就会被当成「显式 0」，把没填变成全禁。
  const missing = value === undefined || value === null
    || (typeof value === 'string' && value.trim() === '')
  if (missing) return fb
  const n = Number(value)
  if (!Number.isFinite(n)) return fb
  const v = round ? Math.round(n) : n
  return Math.min(max, Math.max(min, v))
}
