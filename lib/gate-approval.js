import { createHash } from 'node:crypto'

export const GATE_APPROVAL_TTL_MS = 30 * 60 * 1000
export const GATE_APPROVAL_MAX = 20

export function strongFp(toolName, args) {
  if (!toolName || args == null || (typeof args === 'object' && !Object.keys(args).length)) return ''
  return createHash('sha256').update(`${String(toolName)}\n${JSON.stringify(args)}`).digest('hex')
}

/** 只是说明、不参与执行的参数键。 */
export const GATE_EXPLAIN_KEYS = ['description', 'justification', 'reason', 'explanation']

/**
 * 操作指纹：工具名 + 去掉说明键以后的参数（键按字母排序）。
 * 负责人批准的是要执行的内容；任务模型重发时说明文字会变，命令和权限参数不变。
 * 参数不是对象、或者去掉说明键以后什么都不剩，返回 ''（调用方只用强指纹）。
 */
export function opFp(toolName, args) {
  if (!toolName || !args || typeof args !== 'object' || Array.isArray(args)) return ''
  const keys = Object.keys(args).filter((k) => !GATE_EXPLAIN_KEYS.includes(k)).sort()
  if (!keys.length) return ''
  const core = {}
  for (const k of keys) core[k] = args[k]
  return createHash('sha256').update(`op\n${String(toolName)}\n${JSON.stringify(core)}`).digest('hex')
}

export function pruneGateApprovals(list, nowMs) {
  return (Array.isArray(list) ? list : [])
    .filter((item) => item && Number(item.expiresAt) > Number(nowMs))
    .slice(-GATE_APPROVAL_MAX)
}

/** op 是本次申请的操作指纹：批准表那一条也带 op 且相同就算命中；老存档没有 op，仍要整份参数相同。 */
export function consumeGateApproval(list, fp, tool, nowMs, op = '') {
  const approvals = pruneGateApprovals(list, nowMs)
  const index = approvals.findIndex((item) => item.tool === tool && item.by === 'panel'
    && (item.fp === fp || Boolean(op && item.op && item.op === op)))
  return { approvals, match: index < 0 ? null : approvals.splice(index, 1)[0] }
}

export function addGateApproval(list, approval, nowMs) {
  return [...pruneGateApprovals(list, nowMs), approval].slice(-GATE_APPROVAL_MAX)
}

/* v0.4.93（T-61）：/state 用的批准表摘要——面板只认同前 12 位指纹（与 gate-approve 日志口径一致），
 * 也只需要「还在等哪条命令重发」这三个字段，64 位指纹不必要地暴露给界面。
 * 刻意不做过期裁剪：routes 层没有注入 clock（引擎的 clock 是测试可替换的），
 * 在这里用 Date.now() 会和引擎时钟口径打架；过期与否由面板按 expiresAt 自己算，
 * 真正的消费裁剪仍在 pruneGateApprovals/consumeGateApproval 里。 */
export function summarizeGateApprovals(list) {
  return (Array.isArray(list) ? list : []).filter((item) => item && item.fp).map((item) => ({
    fp: String(item.fp || '').slice(0, 12),
    tool: String(item.tool || ''),
    expiresAt: Number(item.expiresAt) || 0,
  }))
}

const clock8 = (x) => { const d = new Date(x); return Number.isNaN(d.getTime()) ? '' : d.toTimeString().slice(0, 8) }

/**
 * 批准后发给任务模型的通知。rec 是被拒的那条代答记录（autogateHistory 里的一项）。
 * 记录里的参数经过脱敏和截断：只有它的操作指纹和当时算的一样（说明没被改动），才附上命令原文。
 */
export function gateApprovedNotice(rec, expiresAtMs) {
  const tool = String(rec?.tool || '')
  let command = ''
  let verbatim = false
  try {
    const args = JSON.parse(String(rec?.argsJson || ''))
    command = typeof args?.command === 'string' ? args.command : ''
    verbatim = Boolean(command) && Boolean(rec?.op) && opFp(tool, args) === rec.op
  } catch {}
  const head = `负责人已在面板批准你 ${clock8(rec?.at)} 被拒绝的那一次「${tool}」申请，有效到 ${clock8(expiresAtMs).slice(0, 5)}，只放行一次。`
  const how = '请原样重发那一次申请：命令和权限参数一字不改，说明文字可以重写。命令改了就不在批准范围内，会重新复审。'
  if (verbatim && command.length <= 1500) return [head, how, '那一次的命令：', '```', command, '```'].join('\n')
  const hint = command
    ? `那一次的命令开头是：${command.slice(0, 80).replace(/\s+/g, ' ')}……（记录里的命令经过脱敏或太长，原文请从你自己的会话记录里取）`
    : ''
  return [head, how, hint].filter(Boolean).join('\n')
}
