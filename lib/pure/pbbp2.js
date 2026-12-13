/**
 * pbbp2.js — 飞书长连接帧（pbbp2.Frame）的 protobuf 编解码，零依赖（T-92，docs/52）。
 *
 * 字段号对照飞书官方 SDK（@larksuiteoapi/node-sdk 1.76.0）里的定义：
 *   Header { 1 key: string, 2 value: string }
 *   Frame  { 1 SeqID: uint64, 2 LogID: uint64, 3 service: int32, 4 method: int32, 5 headers: Header[],
 *            6 payloadEncoding: string, 7 payloadType: string, 8 payload: bytes, 9 LogIDNew: string }
 * method 0 是控制帧（ping / pong），1 是数据帧（事件）。
 * SeqID / LogID 可能超过 2^53，用 BigInt 保存；回执要原样带回去。
 */
import { Buffer } from 'node:buffer'

export const FRAME_CONTROL = 0
export const FRAME_DATA = 1

function varint(value) {
  const out = []
  let v = BigInt.asUintN(64, BigInt(value))
  while (v > 0x7fn) {
    out.push(Number(v & 0x7fn) | 0x80)
    v >>= 7n
  }
  out.push(Number(v))
  return Buffer.from(out)
}

const tag = (field, wire) => varint((field << 3) | wire)
const bytesField = (field, buf) => Buffer.concat([tag(field, 2), varint(buf.length), buf])
const stringField = (field, s) => bytesField(field, Buffer.from(String(s), 'utf8'))

export function encodeHeader(header = {}) {
  return Buffer.concat([stringField(1, header.key ?? ''), stringField(2, header.value ?? '')])
}

/** 编码顺序和 SDK 一致：四个必填数字字段总是写（哪怕是 0），可选字段有值才写。 */
export function encodeFrame(frame = {}) {
  const parts = [
    tag(1, 0), varint(frame.SeqID ?? 0),
    tag(2, 0), varint(frame.LogID ?? 0),
    tag(3, 0), varint(frame.service ?? 0),
    tag(4, 0), varint(frame.method ?? 0),
  ]
  for (const h of frame.headers || []) parts.push(bytesField(5, encodeHeader(h)))
  if (frame.payloadEncoding != null) parts.push(stringField(6, frame.payloadEncoding))
  if (frame.payloadType != null) parts.push(stringField(7, frame.payloadType))
  if (frame.payload != null) parts.push(bytesField(8, Buffer.from(frame.payload)))
  if (frame.LogIDNew != null) parts.push(stringField(9, frame.LogIDNew))
  return Buffer.concat(parts)
}

function reader(buf) {
  let pos = 0
  const need = (n) => { if (pos + n > buf.length) throw new Error('pbbp2: 数据不完整') }
  function varintBig() {
    let result = 0n
    for (let i = 0, shift = 0n; i < 10; i++, shift += 7n) {
      need(1)
      const b = buf[pos++]
      result |= BigInt(b & 0x7f) << shift
      if ((b & 0x80) === 0) return result
    }
    throw new Error('pbbp2: varint 超过 10 字节')
  }
  function bytes() {
    const len = Number(varintBig())
    need(len)
    const out = buf.subarray(pos, pos + len)
    pos += len
    return out
  }
  function skip(wire) {
    if (wire === 0) varintBig()
    else if (wire === 1) { need(8); pos += 8 }
    else if (wire === 2) bytes()
    else if (wire === 5) { need(4); pos += 4 }
    else throw new Error(`pbbp2: 不支持的 wire type ${wire}`)
  }
  return { done: () => pos >= buf.length, next: () => { const t = Number(varintBig()); return [t >>> 3, t & 7] }, varintBig, bytes, skip }
}

export function decodeHeader(input) {
  const r = reader(Buffer.from(input))
  const header = { key: '', value: '' }
  while (!r.done()) {
    const [field, wire] = r.next()
    if (field === 1 && wire === 2) header.key = r.bytes().toString('utf8')
    else if (field === 2 && wire === 2) header.value = r.bytes().toString('utf8')
    else r.skip(wire)
  }
  return header
}

export function decodeFrame(input) {
  const r = reader(Buffer.isBuffer(input) ? input : Buffer.from(input))
  const frame = { SeqID: 0n, LogID: 0n, service: 0, method: 0, headers: [] }
  while (!r.done()) {
    const [field, wire] = r.next()
    if (wire === 0 && field === 1) frame.SeqID = r.varintBig()
    else if (wire === 0 && field === 2) frame.LogID = r.varintBig()
    else if (wire === 0 && field === 3) frame.service = Number(BigInt.asIntN(32, r.varintBig()))
    else if (wire === 0 && field === 4) frame.method = Number(BigInt.asIntN(32, r.varintBig()))
    else if (wire === 2 && field === 5) frame.headers.push(decodeHeader(r.bytes()))
    else if (wire === 2 && field === 6) frame.payloadEncoding = r.bytes().toString('utf8')
    else if (wire === 2 && field === 7) frame.payloadType = r.bytes().toString('utf8')
    else if (wire === 2 && field === 8) frame.payload = Buffer.from(r.bytes())
    else if (wire === 2 && field === 9) frame.LogIDNew = r.bytes().toString('utf8')
    else r.skip(wire)
  }
  return frame
}

export function headerOf(frame, key) {
  const hit = (frame?.headers || []).find(h => h && h.key === key)
  return hit ? hit.value : ''
}
