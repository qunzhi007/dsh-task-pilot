/**
 * feishu-ws.js — 飞书长连接用的最小 WebSocket 客户端（RFC 6455，零依赖；T-92，docs/52）。
 *
 * 插件不带第三方包，跑在 DSH 自带的 Node 里，版本未必有全局 WebSocket（Node 20 没有），
 * 所以用 node:https 的 upgrade 自己握手。只做长连接用得到的部分：
 *  - 客户端发二进制帧（按规范加掩码）；
 *  - 收文本/二进制帧、拼分片；服务端 ping 自动回 pong；关闭握手；
 *  - 单条消息超过 maxPayload（默认 8MB）就断开，防止异常数据吃内存。
 * 握手被拒（不是 101）时把状态码和响应头带出来：飞书会在 handshake-status / handshake-msg 里写原因。
 */
import https from 'node:https'
import http from 'node:http'
import { Buffer } from 'node:buffer'
import { EventEmitter } from 'node:events'
import { createHash, randomBytes } from 'node:crypto'

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
const DEFAULT_MAX_PAYLOAD = 8 * 1024 * 1024

export const OP = { continuation: 0x0, text: 0x1, binary: 0x2, close: 0x8, ping: 0x9, pong: 0xa }

export function wsAcceptOf(key) {
  return createHash('sha1').update(String(key) + GUID).digest('base64')
}

/** 编一帧。客户端发出的帧必须加掩码；测试里的服务端用 mask:false。 */
export function encodeWsFrame(opcode, payload = Buffer.alloc(0), { mask = true, fin = true } = {}) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload)
  const len = data.length
  const extLen = len >= 65536 ? 8 : len >= 126 ? 2 : 0
  const out = Buffer.alloc(2 + extLen + (mask ? 4 : 0) + len)
  out[0] = (fin ? 0x80 : 0) | (opcode & 0x0f)
  out[1] = extLen === 8 ? 127 : extLen === 2 ? 126 : len
  if (extLen === 8) out.writeBigUInt64BE(BigInt(len), 2)
  else if (extLen === 2) out.writeUInt16BE(len, 2)
  let off = 2 + extLen
  if (!mask) {
    data.copy(out, off)
    return out
  }
  out[1] |= 0x80
  const key = randomBytes(4)
  key.copy(out, off)
  off += 4
  for (let i = 0; i < len; i++) out[off + i] = data[i] ^ key[i & 3]
  return out
}

/** 增量解帧：push(chunk) 返回这次凑齐的帧 [{ fin, opcode, payload }]；帧太大抛错。 */
export function createWsParser({ maxPayload = DEFAULT_MAX_PAYLOAD } = {}) {
  let buf = Buffer.alloc(0)
  return function push(chunk) {
    buf = buf.length ? Buffer.concat([buf, chunk]) : Buffer.from(chunk)
    const frames = []
    for (;;) {
      if (buf.length < 2) break
      const masked = (buf[1] & 0x80) !== 0
      let len = buf[1] & 0x7f
      let off = 2
      if (len === 126) {
        if (buf.length < 4) break
        len = buf.readUInt16BE(2)
        off = 4
      } else if (len === 127) {
        if (buf.length < 10) break
        const big = buf.readBigUInt64BE(2)
        if (big > BigInt(maxPayload)) throw new Error('WebSocket 帧超过上限')
        len = Number(big)
        off = 10
      }
      if (len > maxPayload) throw new Error('WebSocket 帧超过上限')
      const start = off + (masked ? 4 : 0)
      if (buf.length < start + len) break
      const payload = Buffer.from(buf.subarray(start, start + len))
      if (masked) for (let i = 0; i < len; i++) payload[i] ^= buf[off + (i & 3)]
      frames.push({ fin: (buf[0] & 0x80) !== 0, opcode: buf[0] & 0x0f, payload })
      buf = buf.subarray(start + len)
    }
    return frames
  }
}

/**
 * 连一个 ws:// 或 wss:// 地址。成功时返回事件对象：
 *   on('message', (buf, isBinary))、on('close', ({ code, reason }))、on('error', err)
 *   send(buf) 发二进制帧；close(code) 关闭握手；terminate() 直接断。
 */
export function connectWebSocket(url, { headers = {}, timeoutMs = 15000, maxPayload = DEFAULT_MAX_PAYLOAD, agent } = {}) {
  return new Promise((resolve, reject) => {
    let u
    try { u = new URL(url) } catch { return reject(new Error('WebSocket 地址无法解析')) }
    const secure = u.protocol === 'wss:'
    if (!secure && u.protocol !== 'ws:') return reject(new Error(`不支持的协议 ${u.protocol}`))
    const key = randomBytes(16).toString('base64')
    const req = (secure ? https : http).request({
      hostname: u.hostname,
      port: u.port || (secure ? 443 : 80),
      path: `${u.pathname}${u.search}`,
      method: 'GET',
      agent,
      headers: { ...headers, Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': key },
    })
    let settled = false
    const settle = (fn, value) => { if (!settled) { settled = true; clearTimeout(timer); fn(value) } }
    const timer = setTimeout(() => { req.destroy(); settle(reject, new Error(`握手超时（${timeoutMs}ms）`)) }, timeoutMs)
    req.on('error', (error) => settle(reject, error))
    req.on('response', (res) => {
      const error = new Error(`握手被拒：HTTP ${res.statusCode}`)
      error.status = res.statusCode
      error.headers = res.headers
      res.resume()
      settle(reject, error)
    })
    req.on('upgrade', (res, socket, head) => {
      if (settled) { socket.destroy(); return }
      if (res.headers['sec-websocket-accept'] !== wsAcceptOf(key)) {
        socket.destroy()
        return settle(reject, new Error('握手应答的 Sec-WebSocket-Accept 不对'))
      }
      settle(resolve, wrapSocket(socket, head, maxPayload))
    })
    req.end()
  })
}

function wrapSocket(socket, head, maxPayload) {
  const ws = new EventEmitter()
  const parse = createWsParser({ maxPayload })
  let parts = []
  let partsSize = 0
  let partsBinary = true
  let closed = false
  let closing = false
  let closeTimer = null

  const emitError = (error) => { if (ws.listenerCount('error')) ws.emit('error', error) }
  const write = (opcode, payload) => {
    if (closed) return false
    try { socket.write(encodeWsFrame(opcode, payload)); return true } catch (error) { emitError(error); return false }
  }
  function finish(code, reason) {
    if (closed) return
    closed = true
    clearTimeout(closeTimer)
    try { socket.destroy() } catch {}
    ws.emit('close', { code, reason })
  }
  function onFrame(frame) {
    const { opcode, payload } = frame
    if (opcode === OP.close) {
      const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005
      if (!closing) write(OP.close, payload.subarray(0, 2))
      finish(code, payload.subarray(2).toString('utf8'))
      return
    }
    if (opcode === OP.ping) { write(OP.pong, payload); return }
    if (opcode === OP.pong) return
    if (opcode === OP.text || opcode === OP.binary) {
      parts = [payload]
      partsSize = payload.length
      partsBinary = opcode === OP.binary
    } else if (opcode === OP.continuation && parts.length) {
      parts.push(payload)
      partsSize += payload.length
    } else return
    if (partsSize > maxPayload) {
      emitError(new Error('WebSocket 消息超过上限'))
      write(OP.close, Buffer.from([0x03, 0xf1]))
      finish(1009, 'message too big')
      return
    }
    if (!frame.fin) return
    const message = parts.length === 1 ? parts[0] : Buffer.concat(parts)
    parts = []
    partsSize = 0
    ws.emit('message', message, partsBinary)
  }
  function onData(chunk) {
    let frames
    try { frames = parse(chunk) } catch (error) {
      emitError(error)
      finish(1009, String(error.message))
      return
    }
    for (const frame of frames) {
      if (closed) return
      onFrame(frame)
    }
  }

  socket.setNoDelay?.(true)
  socket.on('data', onData)
  socket.on('error', emitError)
  socket.on('close', () => finish(1006, 'connection lost'))
  // 握手包里已经带上的帧等调用方挂好监听再处理。
  if (head && head.length) setImmediate(() => onData(head))

  ws.send = (data) => write(OP.binary, data)
  ws.close = (code = 1000) => {
    if (closed || closing) return
    closing = true
    const payload = Buffer.alloc(2)
    payload.writeUInt16BE(code, 0)
    write(OP.close, payload)
    closeTimer = setTimeout(() => finish(code, 'closed by client'), 1000)
    closeTimer.unref?.()
  }
  ws.terminate = () => finish(1006, 'terminated')
  ws.isOpen = () => !closed
  return ws
}
