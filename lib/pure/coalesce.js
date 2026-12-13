/**
 * 按 key 串行执行异步任务：执行期间再到达的调用不丢弃，只保留最后一个，
 * 在当前执行结束后补跑一次（补跑期间再到达的同样合并）。
 */
export function createCoalescer({ onError = () => {} } = {}) {
  // key 存在 = 正在执行；值为等待补跑的任务，null 表示没有排队。
  const queued = new Map()

  async function drain(key) {
    for (;;) {
      const next = queued.get(key)
      if (!next) { queued.delete(key); return }
      queued.set(key, null)
      try { await next() } catch (error) { onError(error) }
    }
  }

  return function run(key, task, onCoalesced = () => {}) {
    if (queued.has(key)) {
      const replaced = queued.get(key) !== null
      queued.set(key, task)
      onCoalesced({ replaced })
      return Promise.resolve({ ok: false, reason: 'coalesced', replaced })
    }
    queued.set(key, null)
    const first = Promise.resolve().then(task)
    first.then(() => drain(key), () => drain(key))
    return first
  }
}
