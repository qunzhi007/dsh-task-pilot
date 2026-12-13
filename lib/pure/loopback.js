/**
 * loopback.js — 「这条请求是否来自本机」的唯一口径（routes.js / bridge.js 共用）。
 *
 * 背景（v0.4.127 安全修复）：此前两个模块各自实现了一份回环判定，且都是
 * `/^127\./` 前缀匹配。前缀匹配把 `127.0.0.1.evil.com` 也判成回环——配合 DNS
 * rebinding（攻击者域名解析到 127.0.0.1），本机浏览器打开的恶意页面就能通过
 * 「loopback-only」这道门；再叠加当时 `syncBiliBase` 用请求 Host 头当配置写入
 * 来源，一次只读 GET /state 就能把 bili 的 tpbridge.baseUrl 永久改写成攻击者域名，
 * 之后所有摘要请求（含会话与代码上下文）都会被送到攻击者服务器。
 *
 * 现在的口径：
 *   1. 回环只认精确值 `127.0.0.1` / `::1` / `localhost`，不做任何前缀/通配匹配；
 *   2. 配置写入来源不再取请求 Host 头，改取连接自身的 localPort（客户端伪造不了）；
 *   3. 写 bili 配置前再校验一次 origin 必须是回环。
 *
 * 纯函数、无 IO、无 Node 依赖。
 */

/** 归一化主机值：去 IPv4-mapped 前缀、去 IPv6 方括号与端口、小写。 */
export function normalizeHostValue(value) {
  let text = String(value || '').trim()
  if (!text) return ''
  text = text.replace(/^::ffff:/i, '')
  if (text.startsWith('[')) {
    const end = text.indexOf(']')
    text = end > 0 ? text.slice(1, end) : text.slice(1)
  } else {
    /* 裸主机可能带端口（`127.0.0.1:56060`）：只有一个冒号才拆，多个冒号是 IPv6 本身。 */
    const colon = text.indexOf(':')
    if (colon > 0 && text.indexOf(':', colon + 1) < 0) text = text.slice(0, colon)
  }
  return text.toLowerCase()
}

/** 精确回环判定。`127.0.0.1.evil.com`、`127.1`、`0.0.0.0` 一律不是回环。 */
export function isLoopbackHost(value) {
  const text = normalizeHostValue(value)
  return text === '127.0.0.1' || text === '::1' || text === 'localhost'
}

/** 把 `Host` 头拆成 { host, port }，正确处理 `[::1]:56060` 这类 IPv6 写法。 */
export function parseHostPort(value) {
  const text = String(value || '').trim()
  if (!text) return { host: '', port: '' }
  if (text.startsWith('[')) {
    const end = text.indexOf(']')
    if (end > 0) {
      const rest = text.slice(end + 1).trim()
      return { host: text.slice(0, end + 1), port: rest.startsWith(':') ? rest.slice(1) : '' }
    }
  }
  const colon = text.indexOf(':')
  if (colon > 0 && text.indexOf(':', colon + 1) < 0) {
    return { host: text.slice(0, colon), port: text.slice(colon + 1) }
  }
  return { host: text, port: '' }
}

/**
 * 端到端回环判定：连接来源地址与 Host 头都必须指向本机。
 * Electron 的 fetch IPC bridge 可能没有 socket 地址，此时只校验 Host（既有行为，保留）。
 */
export function isLoopbackRequest(req) {
  const remote = req?.socket?.remoteAddress || req?.connection?.remoteAddress || ''
  if (remote && !isLoopbackHost(remote)) return false
  const hostHeader = String(req?.headers?.host || '').trim()
  if (!hostHeader) return true
  const { host } = parseHostPort(hostHeader)
  return !host || isLoopbackHost(host)
}

/** 这条连接真实打到的本地监听端口 → `http://127.0.0.1:<port>`；拿不到端口返回 ''。 */
export function localOriginOf(req) {
  const port = Number(req?.socket?.localPort || 0)
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return ''
  return `http://127.0.0.1:${port}`
}

/** 校验「要写进 bili 配置的 origin」必须是回环；返回归一化 origin 或拒绝原因。 */
export function validateLoopbackOrigin(origin) {
  let url
  try {
    url = new URL(String(origin || '').trim())
  } catch {
    return { ok: false, reason: 'origin 无效' }
  }
  if (!['http:', 'https:'].includes(url.protocol)) return { ok: false, reason: 'origin 必须是 http/https' }
  const host = url.hostname.replace(/^\[|\]$/g, '')
  if (!isLoopbackHost(host)) return { ok: false, reason: `origin 不是回环地址：${host}` }
  const portText = url.port || (url.protocol === 'https:' ? '443' : '80')
  const port = Number(portText)
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return { ok: false, reason: `端口无效：${portText}` }
  const shownHost = host === '::1' ? '[::1]' : host
  return { ok: true, origin: `${url.protocol}//${shownHost}:${port}` }
}
