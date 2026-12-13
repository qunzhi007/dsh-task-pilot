/**
 * v0.4.99（docs/19 T-58）：轮换的两个「失效兜底」判定，全部做成纯函数，engine 只接线。
 *
 * 背景：按上下文轮换只看占比；占比读不到（宿主没给数据、拿不到会话句柄）就永远不换，
 * 一路累积到上游以 HTTP 413 拒收（014 第 416 轮上下文约 160 万 token 被拒，靠人工切模型才恢复）。
 * 这里补两条只在「已经失效」时才介入的判据：
 *   ① 占比读不到 + 已到轮数阈值 → 按轮数兜底换会话（占比读得到时仍只看占比）；
 *   ② 上游明说上下文过大 → 第一次就换会话，不等连续两次 error。
 */
import { isContextOverflow } from './host.js'

/** ① 占比读不到时的兜底理由；返回 '' 表示不换（占比读得到 / 阈值未到 / 阈值填 0）。 */
export function rotateFallbackReason({ ratio, rotateEvery, sessionRound, pressureReason } = {}) {
  if (ratio != null) return ''
  const every = Math.max(0, Math.floor(Number(rotateEvery) || 0))
  const round = Math.max(0, Math.floor(Number(sessionRound) || 0))
  if (every <= 0 || round < every) return ''
  const why = String(pressureReason || '宿主未给数据')
  return `上下文占比读不到（${why}），按轮数兜底：本会话已 ${round} 轮 ≥ 阈值 ${every}`
}

/**
 * ② 上游报上下文过大时怎么走：
 *   'rotate' = 立刻换会话（不等第二次 error）；
 *   'human'  = 不换，转人工（新会话第一轮又犯同一原因，或任务为人工绑定且没显式设阈值）；
 *   ''       = 与上下文过大无关，交回既有的异常处理。
 * rotatedAtRound 是上一次因此换会话的轮号：同一问题只给一次自动换会话。
 */
export function overflowRotateStep({
  kind, reasonText, autoRotate, round, rotatedAtRound, rotateRequested, boundManually,
} = {}) {
  if (String(kind || '') !== 'error') return ''
  if (autoRotate !== true) return ''
  if (!isContextOverflow(reasonText)) return ''
  // v0.4.19t：人工绑定的任务不自动换绑；只有显式设过轮数阈值才算授权。
  if (boundManually === true && rotateRequested !== true) return 'human'
  const now = Math.max(0, Math.floor(Number(round) || 0))
  const last = Number(rotatedAtRound)
  if (Number.isFinite(last) && last >= 0 && now - last <= 1) return 'human'
  return 'rotate'
}
