/**
 * pure/tailBytes.js — 按「字节」从末尾截取文本（v0.4.93，docs/15 T-16）。
 *
 * 问题：配置项叫 maxTailKb / tailKb（KB = 1024 字节），但旧实现写的是
 * `text.slice(-maxChars)` —— `String.prototype.slice` 按 **UTF-16 码元**计数。
 * 中文一个字占 3 字节（UTF-8），于是配置「24 KB」实际发给模型约 72 KB：
 * 费用和超时都按 3 倍估算，长中文项目最容易撞上。
 *
 * 做法：按 utf8 取末尾 maxBytes 字节，再解码回字符串；截断点可能落在多字节字符
 * 中间，解码后开头会出现 U+FFFD（替换字符），把它去掉——这是「不切断字符」的关键。
 *
 * 为什么不直接用 Buffer：
 *   调用方（correction / plan-calibration）拿到的都是字符串、要拼进 prompt，
 *   这里保持「字符串进、字符串出」，调用处只换一个函数名，不引入 Buffer 生命周期。
 */

const REPLACEMENT = '\uFFFD'

/**
 * 从末尾按字节截取，且不切断 UTF-8 字符。
 * @param {string} text 原文
 * @param {number} maxBytes 最多保留多少字节（<=0 或非法 → 返回空串）
 * @returns {string} 末尾的文本（字节数 ≤ maxBytes，无 U+FFFD 前缀）
 */
export function tailBytes(text, maxBytes) {
  const src = String(text == null ? '' : text)
  const limit = Math.floor(Number(maxBytes))
  if (!Number.isFinite(limit) || limit <= 0) return ''
  const buf = Buffer.from(src, 'utf8')
  // 整体就不超限：原样返回（避免无谓的编解码，也保证纯 ASCII 行为与原来一致）
  if (buf.length <= limit) return src
  // 只取末尾 limit 字节；起点可能落在多字节字符中间
  const sliced = buf.subarray(buf.length - limit).toString('utf8')
  // 起点落在字符中间时，解码出来的第一个字符是 U+FFFD，去掉它
  let out = sliced
  while (out.startsWith(REPLACEMENT)) out = out.slice(1)
  return out
}
