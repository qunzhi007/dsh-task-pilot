/**
 * 串行协同令牌的纯判定（docs/45 T-93），接线在 collab-token.js。
 *
 * 真机串行测试里的两个毛病：
 *   ① 没令牌的一方点开始后，补投被「当前未持有令牌」拦下，被当成终止性拒绝：转人工、自动暂停，
 *      对端交棒后它也不会接着跑（误报，还得人工点继续）；
 *   ② 持令牌的一方写完 DONE 结束时不交棒，令牌卡在已结束的任务手里，对端的下一轮派不出去。
 */

const FINISHED_PHASES = new Set(['done', 'failed', 'stopped'])

/** 已结束：完成、失败或被停止。等人处理（waiting_human）、暂停、还没点开始都不算——它们之后还会跑。 */
export function isFinishedRuntime(rt) {
  return !rt || FINISHED_PHASES.has(String(rt.phase || ''))
}

/** 环 = [自己, ...对端]。从 curIdx 往后找下一个能接令牌的位置；0 号是自己，总能接——对端都结束了，令牌就留在自己手里。 */
export function nextHolderIndex(count, curIdx, isOpenAt) {
  const n = Math.max(1, Number(count) || 1)
  for (let step = 1; step <= n; step++) {
    const i = (Number(curIdx) + step) % n
    if (i === 0 || isOpenAt(i)) return i
  }
  return 0
}

/**
 * 补投被「没令牌」拦下时下一步：
 *   - 有对端持令牌、而且它没结束 → wait：安静等它交棒，不转人工；
 *   - 没人持令牌，或持令牌的已结束 → 先记下发现的时间（arm），这种状态持续 graceMs 才 take（本方接过令牌）。
 *     多等这一会儿，是为了躲开交棒途中「旧持有人已清、新持有人还没写上」的瞬间；
 *     记下时间以后本方令牌又变过（tokenChangedAt 更晚），说明中间拿到过又交出去了，重新计时。
 */
export function noTokenStep({ holderOpen, orphanSince = '', tokenChangedAt = '', nowMs, graceMs }) {
  if (holderOpen) return { action: 'wait', orphanSince: '' }
  const since = Date.parse(orphanSince || '')
  const changed = Date.parse(tokenChangedAt || '')
  if (!Number.isFinite(since) || (Number.isFinite(changed) && changed > since)) {
    return { action: 'arm', orphanSince: new Date(Number(nowMs)).toISOString() }
  }
  return Number(nowMs) - since >= graceMs ? { action: 'take', orphanSince: '' } : { action: 'wait', orphanSince }
}
