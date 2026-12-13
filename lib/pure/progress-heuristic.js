/**
 * pure/progress-heuristic.js — 编号进度启发式纯函数（v0.4.88，批次 D3）。
 *
 * 从 engine.js progressOf() 抽出的**纯文本判定主体**（原 L360-403，行为逐字保持）：
 *  - 方案文档里解析编号区间（R2-39～R2-365 / H-1～H-4 / DLL-x～y），取跨度最大者为主账本；
 *  - 进度文档里统计「DONE/已完成/通过/收口」等行中落在区间内的编号；
 *  - 无编号体系时回落「轮次进度」= round / maxRoundsPerTask。
 *
 * 零依赖：入参是两段文本 + 两个数字，返回 {pct, basis, done, total, label}。
 * 文件读取/配置解析仍留在 engine.js 的 progressOf()（主链行为零变化）。
 */
/**
 * v0.4.91（用户 2026-11-14 反馈「进度口径按章节来」）：章节进度纯函数。
 *
 * 分母 = 方案/计划文档里的「工作单元章节」标识（去重、有序）：
 *   - `### 批次 A` / `#### B1` 等批次/子批次标题；
 *   - `## 3.` 这类编号章节（仅取数字编号，避免把「## 进展」当章节）；
 *   - 表格里的 `| D1（⑤ …） |` 等工作项编号。
 * 分子 = 进度文档标题里出现的工作单元标识，且该节正文含完成语义
 *   （已收口 / 实施 / 全绿 / rc=0 / 通过 / 完成）。同一标识出现多次只算一次。
 *
 * 未收口保护：进度文档含「## 阻塞点」或「不写 DONE」时，百分比钳到 ≤95%，
 * 并在 label 里标注「有待人工项」——避免真机验证挂起时误报 100%。
 *
 * 零依赖、纯文本；识别不到章节返回 basis=''（由调用方继续回落编号/轮次口径）。
 */
export function computeChapterProgress(solText, progText) {
  const sol = String(solText || '')
  const prog = String(progText || '')
  const units = []
  const add = (u) => { const k = String(u || '').trim().toUpperCase(); if (k && /^[A-Z]\d*[A-Z]?$/.test(k) && !units.includes(k)) units.push(k) }
  // 计划侧：批次标题 + 子批次标题 + 表格工作项编号
  for (const line of sol.split('\n')) {
    let m
    while ((m = /^#{2,4}\s*(?:批次\s*)?([A-Z]\d+[A-Z]?)/gm.exec(line))) add(m[1])
    const t = line.match(/^\|\s*([A-Z]\d+[A-Z]?)（/); if (t) add(t[1])
  }
  if (!units.length) return { pct: 0, basis: '', done: 0, total: 0, label: '' }
  // 进度侧：按标题切节，标题里的单元标识 + 正文完成语义 → 已完成集合
  const doneSet = new Set()
  const sections = prog.split(/^(?=#{1,3}\s)/m)
  for (const sec of sections) {
    const head = String(sec.split('\n')[0] || '')
    const headUnits = []
    let m
    const re = /(?:批次\s*)?([A-Z]\d+[A-Z]?)/g
    while ((m = re.exec(head))) { const k = m[1].toUpperCase(); if (units.includes(k)) headUnits.push(k) }
    if (!headUnits.length) continue
    const body = sec.slice(sec.indexOf('\n') + 1)
    if (!/(已收口|实施|全绿|rc=0|通过|完成|收口)/.test(body)) continue
    for (const k of headUnits) doneSet.add(k)
  }
  const done = doneSet.size
  const total = units.length
  let pct = Math.min(100, Math.round((done / total) * 1000) / 10)
  const pending = /##\s*阻塞点/.test(prog) || /不写\s*DONE/.test(prog)
  if (pending) pct = Math.min(pct, 95)
  return {
    pct, basis: 'chapters', done, total,
    label: `章节 ${done}/${total}${pending ? '（有待人工项）' : ''}`,
  }
}

export function computeProgress(solText, progText, round, maxRoundsPerTask) {
  // v0.4.91：优先章节口径（用户指定）；无章节体系时保留原编号口径，最后才回落轮次占比。
  const chapters = computeChapterProgress(solText, progText)
  if (chapters.basis) return chapters
  const out = { pct: 0, basis: '', done: 0, total: 0, label: '' }
  const sol = String(solText || '')
  const prog = String(progText || '')

  // ① 编号进度：真实写法「R2-39 到 R2-365」，也支持 ~ ～ - —；
  //    排除 TC-H-1-01 这类测试用例编号（区间跨度必须 > 0 且两端都像主编号）。
  const ranges = []
  const rangeRe = /\b(R2|H|DLL)-(\d+)\s*(?:到|至|~|～|\-|—)\s*(?:R2-|H-|DLL-)?(\d+)\b/g
  let m
  while ((m = rangeRe.exec(sol))) {
    const a = Number(m[2]); const b = Number(m[3])
    if (!Number.isFinite(a) || !Number.isFinite(b) || b <= a) continue
    ranges.push({ prefix: m[1], from: a, to: b, span: b - a })
  }
  if (ranges.length) {
    // 取跨度最大的那个区间作为主账本（避免被零散小区间带偏）
    ranges.sort((x, y) => y.span - x.span)
    const main = ranges[0]
    const total = main.to - main.from + 1
    if (total > 1) {
      const doneSet = new Set()
      const doneRe = new RegExp(`\\b${main.prefix}-(\\d+)\\b`, 'g')
      for (const line of prog.split('\n')) {
        if (!/(DONE|已完成|完成\s*C\s*组|通过|收口)/.test(line)) continue
        let d
        while ((d = doneRe.exec(line))) {
          const n = Number(d[1])
          if (n >= main.from && n <= main.to) doneSet.add(n)
        }
      }
      const done = doneSet.size
      out.pct = Math.min(100, Math.round((done / total) * 1000) / 10)
      out.basis = 'numbering'
      out.done = done
      out.total = total
      out.label = `${main.prefix}-${main.from}~${main.to} 已完成 ${done}/${total}`
      return out
    }
  }

  // ② 轮次进度回落
  const cap = Number(maxRoundsPerTask || 0)
  const used = Number(round || 0)
  if (cap > 0) {
    out.pct = Math.min(100, Math.round((used / cap) * 1000) / 10)
    out.basis = 'rounds'
    out.done = used
    out.total = cap
    out.label = `已派发 ${used}/${cap} 轮`
  }
  return out
}
