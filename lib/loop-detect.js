/**
 * loop-detect.js — 模型自循环检测纯函数（v0.4.83，批次 B1，计划 14 §3-B1）。
 *
 * 借鉴行为（docs/13 §②，不拷贝实现）：连续相同 (tool, canonicalArgs) 调用是空转，
 * 达阈值即干预（中断→压缩→纠正重发），有自主驱动接管时只投递纠正上下文不中断。
 * 真人消息（source.kind==='user'）重置链与干预预算；task-pilot 注入不重置。
 *
 * 与 dsh-do 的差异（架构选型，计划 §0 红线）：
 *  - 我们无 loop 身份；"driverArmed" 对应我们唯一的自主驱动 = goal-round-driver（宿主官方），
 *    由引擎在挂点处判定传入，本模块不感知运行时。
 *  - 我们挂在 tools/post-execute（被拒调用同样经过）+ agent/pre-step（复位判定），
 *    挂载门控在 index.js（compaction 缺席时只告警不中断）。
 *
 * 本模块全纯函数、零运行时依赖 —— node:test 直接覆盖（D3 规范起步）。
 */

/** 默认判定阈值：连续 4 次相同调用判为空转（dsh-do 同款取舍）。 */
export const DEFAULT_REPEAT_THRESHOLD = 4

/** 单轮干预上限：到顶只记日志不再中断，防「检测器自己变成循环」。 */
export const MAX_INTERVENTIONS_PER_TURN = 2

/**
 * 深键排序 JSON 值：属性顺序不影响 canonical 结果；数组保序（语义上有序）。
 * 值域 = JSON 值域（工具参数是 JSON 解析产物）；undefined/非 JSON 值归 null。
 */
export function sortJsonValue(value) {
  if (value === undefined || value === null) return null
  if (Array.isArray(value)) return value.map(sortJsonValue)
  if (typeof value === 'object') {
    const out = {}
    for (const k of Object.keys(value).sort()) out[k] = sortJsonValue(value[k])
    return out
  }
  if (typeof value === 'bigint') return String(value)
  return value
}

/** 参数 canonical 串：深键排序后 JSON.stringify（失败回退 String()）。 */
export function canonicalizeArguments(value) {
  try {
    return JSON.stringify(sortJsonValue(value)) ?? 'null'
  } catch {
    return String(value)
  }
}

/** 一条重复链：[name, canonicalArgs] 定键，count 为当前连击长度（≥1）。 */
/**
 * @typedef {Object} RepeatChain
 * @property {string} key  `[name, canonicalArgs]` 定键，换调用即断链
 * @property {number} count  当前连击长度（≥1）
 */

/**
 * 推进重复链：同 (name, canonical) 连击 +1；不同调用重置为新链（count=1）。
 * @param {RepeatChain|undefined} previous
 * @param {string} name
 * @param {string} canonical
 * @returns {RepeatChain}
 */
export function advanceRepeatChain(previous, name, canonical) {
  const key = `${String(name)} ${String(canonical)}`
  if (previous && previous.key === key) return { key, count: Number(previous.count || 0) + 1 }
  return { key, count: 1 }
}

/**
 * 干预裁决三态：
 * @typedef {{kind:'continue'}} LoopVerdictContinue
 * @typedef {{kind:'nudge', count:number, name:string}} LoopVerdictNudge
 * @typedef {{kind:'intervene', count:number, name:string}} LoopVerdictIntervene
 * @typedef {LoopVerdictContinue|LoopVerdictNudge|LoopVerdictIntervene} LoopVerdict
 */

/**
 * 裁决一次 settled 调用：
 *  - count < threshold → continue（放行）；
 *  - 达阈值且有自主驱动接管（driverArmed）→ nudge（只投纠正上下文，不动他人机制）；
 *  - 达阈值无接管 → 干预预算未尽（< MAX_INTERVENTIONS_PER_TURN）→ intervene；
 *    预算已尽 → 退化为 nudge（只记录，不再中断，防检测器自身成环）。
 * @param {RepeatChain} chain  advanceRepeatChain 之后的链
 * @param {{enabled:boolean, repeatThreshold?:number}} policy  运行时判定设置
 * @param {boolean} driverArmed  本会话续跑是否已被自主驱动（官方 goal driver）接管
 * @param {number} interventions  本轮已执行的中断次数
 * @returns {LoopVerdict}
 */
export function decideLoopVerdict(chain, policy, driverArmed, interventions) {
  if (!policy || policy.enabled !== true) return { kind: 'continue' }
  const threshold = Math.max(2, Number(policy.repeatThreshold || DEFAULT_REPEAT_THRESHOLD))
  const count = Number(chain && chain.count || 0)
  if (count < threshold) return { kind: 'continue' }
  const name = String((chain && chain.key || '').split(' ')[0])
  if (driverArmed) return { kind: 'nudge', count, name }
  if (Number(interventions || 0) >= MAX_INTERVENTIONS_PER_TURN) return { kind: 'nudge', count, name }
  return { kind: 'intervene', count, name }
}

/** canonical 参数的引用头截断（模型可见文案里引用，默认 120 字符）。 */
export function previewArguments(canonical, cap = 120) {
  const s = String(canonical || '')
  return s.length <= cap ? s : s.slice(0, cap) + '…'
}

/** 纠正上下文（nudge）：作为下一轮 context 注入，不中断当前轮。 */
export function renderLoopNotice(name, count, canonical) {
  return [
    { type: 'text', text: [
      `[task-pilot] 检测到重复空转：工具 ${name} 连续 ${count} 次以相同参数调用，未产生新进展。`,
      `参数摘要：${previewArguments(canonical)}`,
      '请停止重复该调用：换一个真正推进任务的下一步（改参数、换方法、或写进度后停下等下一轮指令）。',
    ].join('\n') },
  ]
}

/** 恢复提示（intervene 后重发）：从压缩后的历史续跑，不重头复述。 */
export function renderRecoveryPrompt(name, count, compacted) {
  return [
    { type: 'text', text: [
      `[task-pilot] 刚才那个重复调用（工具 ${name} 连续 ${count} 次相同参数）不是有效下一步，本轮已被中断${compacted ? '并压缩了历史' : ''}。`,
      '请从当前状态继续任务：先复核进度文档末尾与上一步真实产出，再走一个不同的、能推进任务的下一步；',
      '若确实需要重试该调用，必须先改变参数或先说明为何重试会得到不同结果。',
    ].join('\n') },
  ]
}

/**
 * 真人输入复位判定：source.kind==='user' 的消息 = 真人带了新信息 → 清空重复链与干预预算；
 * task-pilot 注入（kind==='task-pilot'）与其余自有 kind 不复位。
 * 纯函数，供 agent/pre-step 挂点逐消息判定。
 */
export function isHumanResetMessage(message) {
  const source = message && message.source
  return Boolean(source && source.kind === 'user')
}
