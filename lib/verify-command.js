import { spawn } from 'node:child_process'

export const VERIFY_TIMEOUT_MS = 10 * 60 * 1000
const TAIL_CHARS = 4000

/**
 * v0.4.93（T-09）：把条目配置里的「超时秒数」换算成毫秒。
 * 配置缺席/非法/非正数时返回 undefined，调用方据此沿用 VERIFY_TIMEOUT_MS（不改老行为）；
 * 秒 → 毫秒的换算单独成函数，是为了让它能在不 spawn 子进程的情况下被断言
 * （沙箱里 spawn 会被拦，而这条换算正是「配置改了两处单位」最容易出错的地方）。
 */
export function verifyTimeoutMsOf(sec) {
  const n = Number(sec)
  return Number.isFinite(n) && n > 0 ? Math.round(n * 1000) : undefined
}

/**
 * v0.4.93（T-07）：验证命令输出统一解码。
 * 中文 Windows 的 cmd.exe 默认代码页 936（GBK），输出先按 UTF-8（fatal）尝试：
 * 解码失败（非法 UTF-8 序列）且平台是 win32 时按 GBK 解（Node 20 自带完整 ICU）；
 * 其它平台用非 fatal 的 utf-8 容错（非法字节 → U+FFFD，不抛错）。
 * 不改命令本身（不自动加 chcp 65001——那会改变用户命令的行为）。
 */
export function decodeOutput(buf, platform = process.platform) {
  const buffer = Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf || ''), 'utf8')
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer)
  } catch {
    if (platform === 'win32') {
      try { return new TextDecoder('gbk').decode(buffer) } catch {}
      return new TextDecoder('utf-8').decode(buffer)
    }
    return new TextDecoder('utf-8').decode(buffer)
  }
}

// shell:true 时 child.kill() 只结束 shell 本身，它拉起的测试进程会留在后台，所以按进程树结束。
function killTree(child) {
  if (!child || !child.pid) return
  try {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
        .on('error', () => {})
    } else {
      process.kill(-child.pid, 'SIGKILL')
    }
  } catch {
    try { child.kill('SIGKILL') } catch {}
  }
}

/**
 * 异步执行完成验证命令。插件跑在 DSH 主进程里，同步执行会把整个桌面端卡到命令结束。
 * 返回 { ok, skipped?, status, reason?, output, ms }，output 取输出末尾（失败信息通常在最后）。
 */
export function runVerifyCommand(command, { cwd = '', timeoutMs = VERIFY_TIMEOUT_MS, now = Date.now } = {}) {
  const cmd = String(command || '').trim()
  if (!cmd) return Promise.resolve({ ok: true, skipped: true })
  const startedAt = now()
  return new Promise((resolve) => {
    // v0.4.93（T-07）：按 Buffer 收集输出（不逐块转字符串——多字节字符会被块边界切断），
    // 进程结束后用 decodeOutput 统一解码（中文 Windows 的 GBK 输出不再乱码）。
    // 长度上限逻辑保留：解码后取末尾 TAIL_CHARS 字符，最终 output 再取末尾 500。
    let chunks = []
    let bytes = 0
    let timedOut = false
    let settled = false
    const finish = (result) => {
      if (settled) return
      settled = true
      const decoded = decodeOutput(Buffer.concat(chunks))
      const tail = decoded.slice(-TAIL_CHARS)
      resolve({ ...result, output: tail.trim().slice(-500), ms: now() - startedAt })
    }
    let child
    try {
      child = spawn(cmd, {
        cwd: cwd || undefined, shell: true, windowsHide: true,
        detached: process.platform !== 'win32',
      })
    } catch (error) {
      finish({ ok: false, status: null, reason: `验证命令无法启动: ${String(error && error.message || error)}` })
      return
    }
    // Buffer 收集带上限：超出 TAIL_CHARS 的字节量（×4 余量防多字节）从头部丢弃，避免超大输出占内存。
    const keep = (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))
      chunks.push(buf)
      bytes += buf.length
      if (bytes > TAIL_CHARS * 4) {
        const merged = Buffer.concat(chunks)
        chunks = [merged.subarray(merged.length - TAIL_CHARS * 4)]
        bytes = chunks[0].length
      }
    }
    child.stdout && child.stdout.on('data', keep)
    child.stderr && child.stderr.on('data', keep)
    const timer = setTimeout(() => { timedOut = true; killTree(child) }, timeoutMs)
    child.on('error', (error) => {
      clearTimeout(timer)
      finish({ ok: false, status: null, reason: `验证命令启动失败: ${String(error && error.message || error)}` })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (timedOut) {
        finish({ ok: false, status: null, reason: `验证命令超时（${Math.round(timeoutMs / 1000)}s），已终止` })
      } else {
        finish({ ok: code === 0, status: code, reason: code === 0 ? '' : `退出码 ${code}` })
      }
    })
  })
}
