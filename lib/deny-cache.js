/**
 * deny-cache.js — 被拒申请的指纹缓存（docs/19 第三批 T-53，v0.4.98）。
 *
 * 意图（为什么这个行为重要）：
 *  实测同一轮里同一条被拒命令原样重发 8 次以上，每次都全价复审——模型偶尔会放行
 *  本该拒的命令，「多问几次总有一次放行」成了绕过审批的口子，也白烧复审 token。
 *  同参命令 10 分钟内再发 → 直接拒（via=gate-deny-cache-hit），不再问模型。
 *
 * 口径（保守，与 autogate.js 的 gateCache 同源）：
 *  - 只缓存**模型类拒绝**（via=model-human / model-deny）。budget-exceeded、
 *    model-unavailable、args-unavailable、answerer-error 是暂时性失败，不缓存
 *    （现场恢复后必须重新复审）；custom-deny/builtin-deny/rule-unsafe 是规则层判定，
 *    不经过模型，无复审可省。
 *  - humanFallback=true 时调用方不读也不写（拒绝必须回到人工手上）。
 *  - TTL 10 分钟；上限 500 条（超限丢最旧）；指纹键与放行缓存一致 = entryId|tool|argsJson 哈希。
 *  - 进程内 Map 不持久化：重启即清空，重启后第一次同参命令重新复审（保守正确）。
 */

export const DENY_CACHE_TTL_MS = 10 * 60 * 1000
export const DENY_CACHE_MAX = 500

/** 命中返回 { at, via, note, count }；不存在或过期返回 null（顺手清掉过期项）。
 * 调用方可在命中后直接改 count（T-53：第 K 次命中时 +1，at 不动——窗口从首次被拒起算）。 */
export function denyCacheGet(map, key, nowMs) {
  const hit = map.get(key)
  if (!hit) return null
  if (nowMs - hit.at > DENY_CACHE_TTL_MS) { map.delete(key); return null }
  return hit
}

/** 写入一条模型类拒绝。count = 10 分钟窗口内第几次被拒（窗口过期后重新从 1 计）。 */
export function denyCachePut(map, key, nowMs, note, via) {
  const prev = map.get(key)
  const count = prev && nowMs - prev.at <= DENY_CACHE_TTL_MS ? prev.count + 1 : 1
  map.set(key, { at: Number(nowMs), via: String(via || ''), note: String(note || ''), count })
  while (map.size > DENY_CACHE_MAX) {
    const oldest = [...map.entries()].sort((a, b) => a[1].at - b[1].at)[0]
    if (!oldest) break
    map.delete(oldest[0])
  }
}

/** T-53 命中提示文案：「与 N 分钟前被拒的申请完全相同（第 K 次），未再复审：<note>」。
 * N = 距首次被拒的分钟数（不足 1 分钟按 1 计）；K = 本次是同参第几次被拒。 */
export function denyHitNote(hit, nowMs) {
  const minutes = Math.max(1, Math.round((Number(nowMs) - Number(hit.at)) / 60000))
  return `与 ${minutes} 分钟前被拒的申请完全相同（第 ${hit.count} 次），未再复审：${hit.note}`
}
