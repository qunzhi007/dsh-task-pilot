/**
 * 串行协同令牌的接线（docs/45 T-93）：判定在 pure/collab-ring.js，这里读写运行态、调用引擎的交棒与派发。
 *
 *   - onNoToken：tick 补投被「没令牌」拦下时不再转人工；对端持令牌就安静等，
 *     没人持有或持有方已结束（老版本留下的卡死状态）持续 ORPHAN_GRACE_MS 后由本方接过。
 *   - passOnFinish：持令牌的一方完成（写 DONE 判完成、人工标完成）时交棒并派对端一轮。
 */
import { isFinishedRuntime, noTokenStep } from './pure/collab-ring.js'

export { isFinishedRuntime, nextHolderIndex } from './pure/collab-ring.js'

/** guard.check 拒绝「没令牌」时的原因原文（guard.js）。 */
export const NO_TOKEN_RE = /串行协同：当前未持有令牌/
/** 没人持令牌、或持令牌的一方已结束，持续这么久才由等待的一方接过令牌。 */
export const ORPHAN_GRACE_MS = 15_000

export function createCollabToken({
  registry, runtimeOf, peerOf, persist, logEvent, clock,
  takeCollabToken, handoffToPeer, dispatchPeer,
}) {
  function holderOf(entry) {
    for (const peer of peerOf(entry).entries) {
      const rt = runtimeOf(peer)
      if (rt && rt.collabToken === true) return { entry: peer, runtime: rt }
    }
    return null
  }

  /** 返回 true：本方刚接过令牌，这个周期不再补投，下个周期照常。返回 false：继续等（待派发保留）。 */
  async function onNoToken(entry, runtime) {
    const holder = holderOf(entry)
    const step = noTokenStep({
      holderOpen: Boolean(holder) && !isFinishedRuntime(holder.runtime),
      orphanSince: runtime.collabOrphanSince, tokenChangedAt: runtime.collabTokenChangedAt,
      nowMs: Number(clock()), graceMs: ORPHAN_GRACE_MS,
    })
    if (step.action === 'take') {
      runtime.collabOrphanSince = ''
      const out = await takeCollabToken(entry)
      logEvent(entry, 'collab-token-take', {
        from: holder ? holder.entry.id : '', ok: Boolean(out && out.ok),
        reason: holder ? '持令牌的一方已结束' : '环上没有一方持令牌',
      })
      return Boolean(out && out.ok)
    }
    if (String(runtime.collabOrphanSince || '') !== String(step.orphanSince || '')) {
      runtime.collabOrphanSince = step.orphanSince
      await persist(entry)
    }
    return false
  }

  /** 令牌交给环上下一个没结束的对端并派它一轮；对端都结束了就留在手里（重新开始时按 tokenHold 重发）。 */
  async function passOnFinish(entry, runtime) {
    if (runtime.collabToken !== true) return null
    const ho = await handoffToPeer(entry, runtime, 'finished')
    if (!ho || !ho.ok || ho.self) return ho
    const peer = registry.get(ho.to)
    const res = peer ? await dispatchPeer(peer, 'collab turn') : null
    logEvent(entry, 'collab-turn', { to: ho.to, peerDispatched: Boolean(res && res.ok), via: 'finished' })
    return ho
  }

  return { holderOf, onNoToken, passOnFinish }
}
