/**
 * pure/non-overlap.js — 把异步任务包装成不重叠执行。
 *
 * 上一轮未结束时直接跳过；超过 staleMs 仍未结束视为卡死，允许新一轮（并回调 onStale）。
 * 卡死的那一轮之后即使结束，也不会清掉新一轮的占用标记。
 */
export function createNonOverlapping(task, { staleMs = 5 * 60 * 1000, now = Date.now, onError = () => {}, onStale = () => {} } = {}) {
  let running = null
  return function run() {
    const t = now()
    if (running && t - running.startedAt < staleMs) return Promise.resolve({ skipped: true })
    if (running) onStale(t - running.startedAt)
    const mine = { startedAt: t }
    running = mine
    return Promise.resolve()
      .then(() => task())
      .then(() => ({ skipped: false }), (error) => { onError(error); return { skipped: false, error } })
      .finally(() => { if (running === mine) running = null })
  }
}
