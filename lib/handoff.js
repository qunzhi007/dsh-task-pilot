/**
 * 转人工（docs/19 T-73）：只有纯函数，不读文件、不发通知、不改传进来的对象。
 *
 * 两种明文的分工：
 *   转人工标记：这一件事要人来做，计划里还有不依赖它的任务 -> 登记、通知一次、任务链不暂停。
 *   请求人工标记：剩下的任务全都在等人 -> 暂停（原有行为，不在本文件里）。
 */
import { md5 } from './state.js'

export const HANDOFF_MARKER_DEFAULT = '【转人工】'
export const HANDOFF_MAX_OPEN_DEFAULT = 20

/* 行首允许出现的列表、引用、强调、勾选框符号："- "、"* "、"> "、"1. "、"2）"、"**"、"[ ]"。 */
const LIST_PREFIX_RE = /^(?:\s*(?:[-*+>_]|\d{1,3}[.)、）]|\[[ xX]\])\s*)*/
const FENCE_RE = /^ {0,3}(`{3,}|~{3,})/

/** 去掉行首的列表/引用/强调符号和首尾空白。 */
export function stripListPrefix(line) {
  return String(line == null ? '' : line).replace(LIST_PREFIX_RE, '').trim()
}

/**
 * 找出在代码块里的行。开头行找不到同一种符号的结束行时，这个开头按普通文字处理，
 * 免得一个没关上的代码块把后面的行全吞掉。
 * @returns {boolean[]} 和 lines 等长，true 表示这一行在代码块里（含开头和结束行）
 */
export function fencedLines(lines) {
  const src = Array.isArray(lines) ? lines : []
  const inFence = new Array(src.length).fill(false)
  let i = 0
  while (i < src.length) {
    const open = FENCE_RE.exec(String(src[i] == null ? '' : src[i]))
    if (!open) { i++; continue }
    const ch = open[1][0]
    const need = open[1].length
    let close = -1
    for (let j = i + 1; j < src.length; j++) {
      const m = FENCE_RE.exec(String(src[j] == null ? '' : src[j]))
      if (m && m[1][0] === ch && m[1].length >= need && String(src[j]).trim() === m[1]) { close = j; break }
    }
    if (close < 0) { i++; continue }
    for (let k = i; k <= close; k++) inFence[k] = true
    i = close + 1
  }
  return inFence
}

/**
 * 从增量的各行里找转人工行。只认“去掉行首列表符号以后，以标记开头”的行：
 * 句子中间提到这个标记、代码块里的行、标记后面没写内容的行都不算。
 * @returns {{ index: number, line: string, text: string }[]}
 */
export function parseHandoffLines(lines, marker = HANDOFF_MARKER_DEFAULT) {
  const mk = String(marker == null ? '' : marker).trim()
  const src = Array.isArray(lines) ? lines : []
  if (!mk || !src.length) return []
  const inFence = fencedLines(src)
  const out = []
  for (let i = 0; i < src.length; i++) {
    if (inFence[i]) continue
    const raw = String(src[i] == null ? '' : src[i])
    const body = stripListPrefix(raw)
    if (!body.startsWith(mk)) continue
    const text = body.slice(mk.length).replace(/^[\s:：*_]+/, '').trim()
    if (text.length < 2) continue
    out.push({ index: i, line: raw.trim(), text: text.slice(0, 300) })
  }
  return out
}

/** 同一件事的键：空白压成一个空格、转小写以后取 md5 前 12 位。 */
export function handoffKey(text) {
  const norm = String(text == null ? '' : text).replace(/\s+/g, ' ').trim().toLowerCase()
  return md5(norm).slice(0, 12)
}

/**
 * 把本轮的转人工项并进待人工清单。同一件事（键相同）不重复登记。
 * @param {object[]} open  现有清单（runtime.openHumanRequests），不会被改动
 * @param {(string|{text:string})[]} items  本轮的转人工项
 * @returns {{ open: object[], added: object[] }} open 是新清单，added 是这次新登记的
 */
export function mergeHandoffs(open, items, { round = 0, at = '', max = 50 } = {}) {
  const list = Array.isArray(open) ? open.slice() : []
  const seen = new Set(list.map((x) => (x && x.key) || ''))
  const added = []
  for (const it of Array.isArray(items) ? items : []) {
    const text = String(typeof it === 'string' ? it : (it && it.text) || '').trim()
    if (!text) continue
    const key = handoffKey(text)
    if (seen.has(key)) continue
    seen.add(key)
    const rec = { key, kind: 'handoff', text: text.slice(0, 400), round, at }
    list.push(rec)
    added.push(rec)
  }
  const kept = list.slice(-Math.max(1, max))
  const keptKeys = new Set(kept.map((x) => (x && x.key) || ''))
  /* v0.4.139：added 只保留真正留在清单里的项。
   * 原来一次新增超过 max 条时，被截掉的早期新增仍算进 added，通知正文说「转人工 60 项」
   * 而清单里只有 50 项；dropped 用来把「满额后挤掉最旧几条」这件事显式报出去，
   * 不再静默丢历史项。 */
  return { open: kept, added: added.filter((x) => keptKeys.has(x.key)), dropped: list.length - kept.length }
}

/** 清单里还没处理的转人工项有几条。 */
export function countOpenHandoffs(open) {
  return (Array.isArray(open) ? open : []).filter((x) => x && x.kind === 'handoff').length
}

/**
 * 转人工本身不暂停。只有两种情况要停：
 *   1) 没处理的转人工项到了上限（无人看守时不能无限往外转）；
 *   2) 还有没处理的转人工项，而任务模型的下一步建议是“等”——剩下的任务都在等人。
 * 本轮增量里另有请求人工标记时，由原有的人工请求分支定停不停，这里不管。
 *
 * v0.4.137（016 自锁实证）：同一状态只停一次。
 * 旧实现只要「积压条数 ≥ 上限」或「下一步是等」就每轮都停，于是变成
 * 「人点继续 → 跑一轮 → 又停」的死循环（016 历史 55 次 to-human-pause，
 * 其中大多数是同一批 31 项转人工积压反复触发）。人点「继续」并不会改变
 * 积压条数，再停一次给人看的信息和上次一字不差，除了烧轮次预算没有任何作用。
 * 现在把上次停的理由和条数记进 lastPause：理由、条数都没变、本轮又没有新增
 * 转人工项时不再停，继续派发让任务去干不依赖它的活；等积压条数变了
 * （人清掉几条、或模型又新增几条）或停的理由变了，才允许再停一次。
 *
 * @returns {{ pause: boolean, reason: string, suppressed?: string }}
 *   suppressed 非空表示「本来要停，但状态没变，本次按住不停」，只用于写日志。
 */
export function decideHandoff({
  openCount = 0, addedCount = 0, nextSuggestionIsWaiting = false,
  hasHumanRequest = false, maxOpen = HANDOFF_MAX_OPEN_DEFAULT, lastPause = null,
} = {}) {
  if (hasHumanRequest) return { pause: false, reason: '' }
  let reason = ''
  if (openCount >= maxOpen) reason = `待人工事项已有 ${openCount} 项没处理`
  else if (openCount > 0 && nextSuggestionIsWaiting) reason = '剩下的任务都在等人工处理'
  if (!reason) return { pause: false, reason: '' }
  const prev = lastPause && typeof lastPause === 'object' ? lastPause : null
  if (prev && String(prev.reason || '') === reason && Number(prev.openCount || 0) === openCount && !(addedCount > 0)) {
    return { pause: false, reason: '', suppressed: reason }
  }
  return { pause: true, reason }
}

/** 一轮里新登记了几项都只发一条通知，这是通知正文。 */
export function handoffNotice(added, openCount, nextSuggestion = '') {
  const list = Array.isArray(added) ? added : []
  const first = list[0] ? String(list[0].text || '').slice(0, 120) : ''
  const more = list.length > 1 ? `（另有 ${list.length - 1} 项）` : ''
  const next = String(nextSuggestion == null ? '' : nextSuggestion).trim().slice(0, 120)
  return `（继续运行）转人工 ${list.length} 项：${first}${more}；待人工共 ${openCount} 项` + (next ? `；任务链继续：${next}` : '')
}

/** 因为转人工而暂停时给人看的正文：原因 + 最早的三项。 */
export function handoffPauseText(reason, open) {
  const items = (Array.isArray(open) ? open : []).filter((x) => x && x.kind === 'handoff').slice(0, 3)
  const heads = items.map((x, n) => `${n + 1}) ${String(x.text || '').slice(0, 80)}`).join('；')
  return heads ? `${reason}：${heads}` : String(reason || '')
}
