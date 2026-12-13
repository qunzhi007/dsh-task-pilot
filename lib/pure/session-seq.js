/**
 * pure/session-seq.js — 会话标题里的序号（零依赖纯函数）。
 * 序号 = 这是任务的第几个会话。
 * historyLength：已经换下、记进 sessionHistory 的会话数。
 * hasCurrent：还有一个正在用、尚未记进 sessionHistory 的会话。
 */
export function sessionSeqLabel(historyLength, hasCurrent) {
  const past = Math.max(0, Math.floor(Number(historyLength) || 0))
  return String(past + (hasCurrent ? 1 : 0) + 1).padStart(3, '0')
}
