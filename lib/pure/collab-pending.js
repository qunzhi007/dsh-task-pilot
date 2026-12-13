/**
 * 协同标记的「暂存批」合并与生命周期（v0.4.129，P1-6 正确性）。
 *
 * 场景：集群锁/文档锁被占用时，本轮解析出的【协同】标记不能丢（进度水位推进后
 * 它们不会再出现在下一轮 delta 里），于是暂存进 runtime.pendingCollab 等下次补写。
 *
 * 原实现的两个问题：
 *   ① 每轮都把「本轮解析结果」整批 append 进数组，而本轮解析结果已经合并了历史批次
 *      → 第 N 轮数组里躺着 N 份互相包含的副本，写盘量随失败轮数平方增长；
 *   ② 没有过期与上限，锁长期抢不到时暂存只增不减，恢复后一次性回放一大坨旧标记。
 *
 * 现在的形状：**始终只保留一批**，内容是「此前所有待补写标记」与「本轮新标记」的并集，
 * 时间戳取最早那次（at）与最近一次（updatedAt）。上限与 TTL 只做兜底：旧版本写下的
 * 多批数据、或者异常的庞大批次，读入时就收敛掉。
 */

/** 同一时刻最多保留几批（新写法恒为 1 批；上限只为兜住旧版本留下的多批数据）。 */
export const PENDING_COLLAB_MAX_BATCHES = 5
/** 一批最多带多少条需求/完成标记（超出只留最早的，它们最可能还没写进文档）。 */
export const PENDING_COLLAB_MAX_ITEMS = 200
/** 等多久还没补写成功就放弃（毫秒）。默认 24 小时，够覆盖长时间的锁争用与停机。 */
export const PENDING_COLLAB_TTL_MS = 24 * 60 * 60 * 1000

/**
 * 把 runtime.pendingCollab 归一成「可继续使用」的批次列表：
 * 丢掉非对象、过期的；旧数据没有 at 的按 now 起算（升级当轮不静默丢标记）；
 * 超过上限只留最近的几批。
 * @returns {{batches:Array<{at:number,requests:Array,dones:Array}>, expired:number, dropped:number}}
 */
export function normalizePendingBatches(pending, {
  now = Date.now(), ttlMs = PENDING_COLLAB_TTL_MS, maxBatches = PENDING_COLLAB_MAX_BATCHES,
} = {}) {
  const list = Array.isArray(pending) ? pending : []
  const survived = []
  let expired = 0
  for (const b of list) {
    if (!b || typeof b !== 'object') continue
    const raw = Number(b.at)
    const at = Number.isFinite(raw) && raw > 0 ? raw : Number(now)
    if (Number(now) - at > Number(ttlMs)) { expired++; continue }
    survived.push({
      at,
      requests: Array.isArray(b.requests) ? b.requests : [],
      dones: Array.isArray(b.dones) ? b.dones : [],
    })
  }
  const kept = survived.length > Number(maxBatches) ? survived.slice(-Number(maxBatches)) : survived
  return { batches: kept, expired, dropped: survived.length - kept.length }
}

/**
 * 把暂存批次合并进本轮解析结果（就地改 parsed.requests / parsed.dones）。
 * 需求按正文、完成按编号去重——跨批次也去重，所以同一批数据被重复暂存也不会写两遍。
 * @returns {{merged:number, expired:number, dropped:number}}
 */
export function carryPendingCollab(pending, parsed, opts = {}) {
  const norm = normalizePendingBatches(pending, opts)
  const seenReq = new Set((parsed.requests || []).map(x => String(x && x.text || '')))
  const seenDone = new Set((parsed.dones || []).map(x => Number(x && x.seq)))
  let merged = 0
  for (const b of norm.batches) {
    for (const q of b.requests) {
      const key = String(q && q.text || '')
      if (key && !seenReq.has(key)) { parsed.requests.push(q); seenReq.add(key); merged++ }
    }
    for (const d of b.dones) {
      const key = Number(d && d.seq)
      if (Number.isFinite(key) && !seenDone.has(key)) { parsed.dones.push(d); seenDone.add(key); merged++ }
    }
  }
  return { merged, expired: norm.expired, dropped: norm.dropped }
}

/**
 * 生成要写回 runtime.pendingCollab 的那一批（恒为 1 批，内容是并集）。
 * at 取「最早那次暂存」，这样 TTL 算的是真实等待时长，而不是被反复刷新。
 */
export function pendingBatchOf(parsed, { now = Date.now(), previous = [] } = {}) {
  const stamps = (Array.isArray(previous) ? previous : [])
    .map(b => Number(b && b.at))
    .filter(t => Number.isFinite(t) && t > 0)
  const at = stamps.length ? Math.min(...stamps, Number(now)) : Number(now)
  return {
    at,
    updatedAt: Number(now),
    requests: (parsed.requests || []).slice(0, PENDING_COLLAB_MAX_ITEMS),
    dones: (parsed.dones || []).slice(0, PENDING_COLLAB_MAX_ITEMS),
  }
}
