/**
 * feishu-longconn.js — 飞书长连接，一条连接对应一个企业自建应用（T-92，docs/52）。
 *
 * 流程对照飞书官方 SDK（@larksuiteoapi/node-sdk 1.76.0 的 WSClient）：
 *  1. POST {domain}/callback/ws/endpoint {AppID, AppSecret} 取连接地址和 ClientConfig（秒）；
 *  2. 连 wss；地址查询参数里的 service_id 写进 ping 帧；地址里带连接凭证，不进日志；
 *  3. 连上就发一次 ping，之后每 PingInterval 发一次；pong 里带新的 ClientConfig；
 *     三个心跳周期没收到任何帧就当断线（半开连接）；
 *  4. 数据帧 type=event 按 message_id 合并分片，先回执（飞书要求 3 秒内，否则重推），再交给 onEvent；
 *  5. 断线后第一次等随机 ReconnectNonce，之后等 ReconnectInterval + 随机 ReconnectNonce 重连；
 *     凭据不对、没权限、连接数超限这类重试也没用的错误记为 failed，10 分钟后再试。
 */
import { Buffer } from 'node:buffer'
import { connectWebSocket } from './feishu-ws.js'
import { encodeFrame, decodeFrame, headerOf, FRAME_CONTROL, FRAME_DATA } from './pure/pbbp2.js'

export const FEISHU_DOMAIN = 'https://open.feishu.cn'
const FATAL_CODES = new Set([403, 514, 1000040350])
const FAILED_RETRY_MS = 10 * 60 * 1000
const FRAGMENT_TTL_MS = 30 * 1000
const MAX_FRAGMENTS = 64

function describe(error) {
  return String(error?.message || error || '未知错误').slice(0, 200)
}

export function createLongConnection({
  appId, appSecret, onEvent = () => {}, log = () => {},
  domain = FEISHU_DOMAIN, fetchImpl = fetch, connect = connectWebSocket,
  now = () => Date.now(), random = Math.random, minDelayMs = 1000, failedRetryMs = FAILED_RETRY_MS,
} = {}) {
  const cfg = { pingMs: 120000, reconnectCount: -1, reconnectMs: 120000, nonceMs: 30000 }
  const fragments = new Map()
  let gen = 0
  let running = false
  let state = 'idle'
  let ws = null
  let serviceId = 0
  let retryTimer = null
  let pingTimer = null
  let attempts = 0
  let lastError = ''
  let connectedAt = 0
  let lastFrameAt = 0
  let lastEventAt = 0
  let nextRetryAt = 0
  let events = 0

  function applyClientConfig(cc) {
    if (!cc || typeof cc !== 'object') return
    const sec = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) * 1000 : null)
    cfg.pingMs = sec(cc.PingInterval) ?? cfg.pingMs
    cfg.reconnectMs = sec(cc.ReconnectInterval) ?? cfg.reconnectMs
    cfg.nonceMs = sec(cc.ReconnectNonce) ?? cfg.nonceMs
    if (Number.isInteger(Number(cc.ReconnectCount))) cfg.reconnectCount = Number(cc.ReconnectCount)
  }

  async function pullEndpoint() {
    const ctl = new AbortController()
    const timer = setTimeout(() => ctl.abort(), 15000)
    try {
      const res = await fetchImpl(`${domain}/callback/ws/endpoint`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', locale: 'zh' },
        body: JSON.stringify({ AppID: appId, AppSecret: appSecret }),
        signal: ctl.signal,
      })
      const body = await res.json().catch(() => ({}))
      if (body?.code === 0 && body.data?.URL) return body.data
      const code = body?.code ?? res.status
      const error = new Error(`取长连接地址失败：code ${code}${body?.msg ? ` ${String(body.msg).slice(0, 120)}` : ''}`)
      error.fatal = FATAL_CODES.has(Number(code)) || res.status === 401 || res.status === 403
      throw error
    } finally {
      clearTimeout(timer)
    }
  }

  function handshakeError(error) {
    const h = error?.headers || {}
    const status = Number(h['handshake-status'] || 0)
    if (!status) return error
    const authCode = Number(h['handshake-autherrcode'] || 0)
    const msg = String(h['handshake-msg'] || '').slice(0, 120)
    const wrapped = new Error(`长连接握手被拒：status ${status}${authCode ? ` autherrcode ${authCode}` : ''}${msg ? ` ${msg}` : ''}`)
    wrapped.fatal = FATAL_CODES.has(status) || FATAL_CODES.has(authCode)
    return wrapped
  }

  function clearPing() {
    clearTimeout(pingTimer)
    pingTimer = null
  }

  function sendPing(socket) {
    socket.send(encodeFrame({ SeqID: 0, LogID: 0, service: serviceId, method: FRAME_CONTROL, headers: [{ key: 'type', value: 'ping' }] }))
  }

  function pingLoop(socket) {
    clearPing()
    const tick = () => {
      if (ws !== socket) return
      if (now() - lastFrameAt > cfg.pingMs * 3) {
        lastError = '长时间没收到飞书的任何数据，重连'
        socket.terminate()
        return
      }
      sendPing(socket)
      pingTimer = setTimeout(tick, cfg.pingMs)
      pingTimer.unref?.()
    }
    sendPing(socket)
    pingTimer = setTimeout(tick, cfg.pingMs)
    pingTimer.unref?.()
  }

  function mergeFragments(frame) {
    const payload = frame.payload || Buffer.alloc(0)
    const sum = Number(headerOf(frame, 'sum') || 1)
    const seq = Number(headerOf(frame, 'seq') || 0)
    if (sum === 1 && seq === 0) return payload
    if (!Number.isInteger(sum) || !Number.isInteger(seq) || sum < 1 || sum > MAX_FRAGMENTS || seq < 0 || seq >= sum) return null
    const id = headerOf(frame, 'message_id')
    const t = now()
    for (const [key, item] of fragments) if (t - item.at > FRAGMENT_TTL_MS) fragments.delete(key)
    let item = fragments.get(id)
    if (!item || item.parts.length !== sum) {
      item = { at: t, parts: new Array(sum).fill(null) }
      fragments.set(id, item)
    }
    item.parts[seq] = payload
    if (!item.parts.every(Boolean)) return null
    fragments.delete(id)
    return Buffer.concat(item.parts)
  }

  function onMessage(socket, buf) {
    lastFrameAt = now()
    let frame
    try { frame = decodeFrame(buf) } catch (error) {
      lastError = `帧解析失败：${describe(error)}`
      return
    }
    const type = headerOf(frame, 'type')
    if (frame.method === FRAME_CONTROL) {
      if (type === 'pong' && frame.payload?.length) {
        try { applyClientConfig(JSON.parse(frame.payload.toString('utf8'))) } catch {}
      }
      return
    }
    if (frame.method !== FRAME_DATA || type !== 'event') return
    const started = now()
    const merged = mergeFragments(frame)
    if (!merged) return
    let event = null
    try { event = JSON.parse(merged.toString('utf8')) } catch {}
    /* v0.4.121（审计中等）：ACK 语义收紧——旧实现只要 JSON.parse 出任意对象就回 code:200，
     * 之后 onEvent 里 token 失败/取机器人信息失败等只是日志 return，事件实际没被处理，
     * 飞书却已收到 200 不会再重推 → 命令静默丢失。现在：只有 JSON.parse 成功才 ACK 200；
     * parse 失败回 500，让飞书按其重推策略再送一次（feishu-inbound 按 message_id 去重，
     * 重推不会造成重复处理；真正坏帧重推几次仍失败也只是多几行日志，好过丢命令）。 */
    socket.send(encodeFrame({
      ...frame,
      headers: [...frame.headers, { key: 'biz_rt', value: String(now() - started) }],
      payload: Buffer.from(JSON.stringify({ code: event ? 200 : 500 })),
    }))
    if (!event) return
    events++
    lastEventAt = now()
    Promise.resolve()
      .then(() => onEvent(event))
      .catch(error => log('warn', `处理飞书事件出错：${describe(error)}`))
  }

  function schedule(fatal) {
    if (!running) return
    clearTimeout(retryTimer)
    attempts++
    let delay
    if (fatal || (cfg.reconnectCount >= 0 && attempts > cfg.reconnectCount)) {
      state = 'failed'
      delay = failedRetryMs
    } else {
      state = 'reconnecting'
      delay = (attempts > 1 ? cfg.reconnectMs : 0) + Math.floor(random() * cfg.nonceMs)
    }
    delay = Math.max(minDelayMs, delay)
    nextRetryAt = now() + delay
    const my = gen
    retryTimer = setTimeout(() => { if (my === gen) open() }, delay)
    retryTimer.unref?.()
  }

  function fail(error) {
    lastError = describe(error)
    log(error?.fatal ? 'error' : 'warn', lastError)
    schedule(Boolean(error?.fatal))
  }

  async function open() {
    const my = gen
    if (!running) return
    if (state !== 'failed') state = attempts ? 'reconnecting' : 'connecting'
    nextRetryAt = 0
    let data
    try { data = await pullEndpoint() } catch (error) {
      if (my === gen) fail(error)
      return
    }
    if (my !== gen) return
    applyClientConfig(data.ClientConfig)
    try { serviceId = Number(new URL(data.URL).searchParams.get('service_id') || 0) } catch {
      fail(new Error('长连接地址无法解析'))
      return
    }
    let socket
    try { socket = await connect(data.URL, { timeoutMs: 15000 }) } catch (error) {
      if (my === gen) fail(handshakeError(error))
      return
    }
    if (my !== gen) {
      socket.terminate()
      return
    }
    ws = socket
    state = 'connected'
    attempts = 0
    lastError = ''
    connectedAt = now()
    lastFrameAt = connectedAt
    socket.on('message', (buf) => onMessage(socket, buf))
    socket.on('error', (error) => { lastError = describe(error) })
    socket.on('close', ({ code } = {}) => {
      if (ws !== socket) return
      ws = null
      clearPing()
      if (!lastError) lastError = `连接断开（${code}）`
      log('warn', `长连接断开（${code}），稍后重连`)
      schedule(false)
    })
    log('info', '长连接已连上')
    pingLoop(socket)
  }

  function start() {
    if (running) return
    running = true
    gen++
    attempts = 0
    state = 'connecting'
    open()
  }

  function stop() {
    if (!running) return
    running = false
    gen++
    clearTimeout(retryTimer)
    clearPing()
    state = 'stopped'
    nextRetryAt = 0
    fragments.clear()
    const socket = ws
    ws = null
    if (socket) socket.close(1000)
  }

  function status() {
    return { state, lastError, connectedAt, lastEventAt, nextRetryAt, attempts, events }
  }

  return { start, stop, status }
}
