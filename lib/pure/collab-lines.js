/**
 * 协同行解析与协同文档里的时间（docs/45 T-93）。
 *
 * 只认「行首」的协同标记：前面只允许列表符（- * + 或 1. 1)）和加粗/斜体记号。
 * 叙述里引用的「【协同】……」、引用块（>）、表格、标题里的都不算——
 * 真机并行测试里，任务模型在核对段和教训里引用协同行原文，被当成新需求抓了 4 条，
 * 还有一句叙述被当成了完成标记（旧实现取行里第一个 #N）。
 * 完成行的编号依次取：紧跟协同标记的 #N → 紧挨完成标记前面的 #N → 紧跟完成标记的 #N；都没有就是 null，不猜。
 */

const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const LEAD = String.raw`^(?:[-*+]\s*|\d+[.)]\s*)?(?:\*\*|__|\*|_)?\s*`
const GAP = String.raw`[\s*_]*`
const SEQ = String.raw`#\s*(\d+)`

/**
 * 从「实施记录增量」里抽出协同行：
 *   - 行首是协同标记、不含完成标记 → 新需求 { text }（正文为空的不算）
 *   - 行首是协同标记、含完成标记 → 完成 { text, seq }
 * 任务模型只写实施记录；这些行由插件搬运到协同文档。
 * @returns {{requests:Array<{text:string}>, dones:Array<{text:string, seq:number|null}>}}
 */
export function parseCollabLines(delta, { requestMarker = '【协同】', doneMarker = '编号完成' } = {}) {
  const reqMark = String(requestMarker || '【协同】')
  const doneMark = String(doneMarker || '编号完成')
  const head = new RegExp(LEAD + escapeRe(reqMark))
  const seqRes = [
    new RegExp(LEAD + escapeRe(reqMark) + GAP + SEQ),
    new RegExp(SEQ + GAP + escapeRe(doneMark)),
    new RegExp(escapeRe(doneMark) + String.raw`[\s*_：:]*` + SEQ),
  ]
  const requests = []
  const dones = []
  for (const line of String(delta || '').split('\n').map(l => l.trim()).filter(Boolean)) {
    const m = line.match(head)
    if (!m) continue
    if (line.includes(doneMark)) {
      const hit = seqRes.map(re => line.match(re)).find(Boolean)
      dones.push({ text: line, seq: hit ? Number(hit[1]) : null })
      continue
    }
    // v0.4.14：需求正文里不留协同标记（它只是「这行是协同」的信令），开头的列表符、强调记号一并剥掉。
    const text = line.slice(m[0].length).split(reqMark).join('')
      .replace(/^[\s：:，,、*_]+/, '').replace(/[\s*_]+$/, '').slice(0, 1000)
    if (text) requests.push({ text })
  }
  return { requests, dones }
}

/** 本机时间、ISO 样式、不带时区（2026-11-20T22:17:05）。协同文档是给人看的，按本机时间写（负责人看北京时间）。 */
export function localIsoOf(ms = Date.now()) {
  const d = new Date(Number(ms))
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}
