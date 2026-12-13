/**
 * pure/fs-retry.js — Windows 下原子替换（rename）的重试（v0.4.93，docs/15 T-05）。
 *
 * 问题：杀毒软件 / 索引服务会短暂占用目标文件，fs.renameSync 抛 EPERM/EBUSY/EACCES，
 * 状态与配置写入失败 → 表现为「重启后任务回到旧状态」「配置保存偶尔失败」。
 *
 * 做法：遇到这三类瞬时占用错误时，同步等待后重试，等待时间逐次翻倍；
 * 其它错误（ENOENT 等）立即抛出；全部失败抛最后一个错误。保持同步：
 * 调用方（state/registry/config/routes 的写链）都是同步函数。
 *
 * 纯模块约定（pure/）：不读全局配置；fs 通过 fsImpl 注入以便单测；等待用
 * Atomics.wait（同步阻塞当前线程，主进程短暂等待可接受：最坏 50+100+200+400 = 750ms）。
 */
import fs from 'node:fs'

/** 同步等待 ms 毫秒（事件循环会阻塞，等待窗口很短且只发生在瞬时占用错误后）。 */
function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/** 这三类是 Windows 文件被占用 / ACL 瞬时抖动的典型错误码，值得重试。 */
function isTransientLockError(error) {
  return error && (error.code === 'EPERM' || error.code === 'EBUSY' || error.code === 'EACCES')
}

/**
 * 带重试的原子替换。参数与语义与 fs.renameSync 完全一致，只是瞬时占用错误会重试。
 * @param {string} tmp  源文件（临时文件）
 * @param {string} file 目标文件
 * @param {{ tries?: number, delayMs?: number, fsImpl?: object }} [opts]
 *   tries   总尝试次数（默认 5，即最多 4 次重试）
 *   delayMs 首次重试前的等待毫秒（默认 50，逐次翻倍）
 *   fsImpl   注入的 fs 实现（默认 node:fs，单测传假实现）
 */
export function renameWithRetry(tmp, file, { tries = 5, delayMs = 50, fsImpl = fs } = {}) {
  let lastError = null
  let delay = Math.max(1, Number(delayMs) || 50)
  for (let attempt = 1; attempt <= Math.max(1, Number(tries) || 5); attempt++) {
    try {
      fsImpl.renameSync(tmp, file)
      return
    } catch (error) {
      if (!isTransientLockError(error)) throw error
      lastError = error
      if (attempt < tries) {
        sleepSync(delay)
        delay *= 2
      }
    }
  }
  throw lastError
}
