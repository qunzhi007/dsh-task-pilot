/**
 * engine-helpers.js — v0.4.99（docs/19 T-69）：从 `engine.js` 顶层搬出的纯常量与纯函数。
 *
 * 只搬家，不改名、不改逻辑、不整理格式：函数体与注释逐字照搬，
 * 唯一的改动是给需要跨文件使用的符号加 `export`。
 * 它们本来写在 `createEngine` 外面、用不到它里面的变量，所以可以原样移出。
 */
import { createHash } from 'node:crypto'
import { readDoc, parseCollabSections } from './progress.js'

export const TERMINAL_PHASES = new Set(['done', 'failed', 'stopped', 'waiting_human'])

/**
 * v0.4.96（负责人 2026-11-16 反馈「这个待办如何消除」）：**等待人工的统一释放口**。
 *
 * 根因（不是脏数据，是同一语义散在多处、部分路径漏清）：
 * 「等人」由两组字段共同表达——
 *   ① phase = 'waiting_human'（状态机语义，guard 据此停止派发）；
 *   ② runtime.humanRequest + humanSince + humanPauseCount（面板「人工待办」格的
 *      数据源：client.js 用 rt.humanRequest / phase 判定，routes.js pendingHumanRequest
 *      用 phase 判定）。
 * 旧实现里只有 runControl('resume') 分支清 phase，其余「等待已结束」的路径各清一半：
 *   - unbindEntry：清 sessionId + markStopped，**完全不碰 phase/humanRequest** →
 *     一个已经没有任何会话的条目永久停在 waiting_human，永久占着面板待办格；
 *     它没有会话可派发、面板上也没有解除入口，只能走 API 清（实测 p-1a2b3c4d
 *     2026-11-14 解绑后停了整整两天）。
 *   - claimSession 的会话归属收敛：同样只 markStopped，不释放 phase。
 *   - resumeEntry：清 phase/humanSince，**不清 humanRequest** → 格仍按
 *     rt.humanRequest 判定「第 N 轮·待处理」。
 *   - runControl('start')：清 phase/humanSince，同样不清 humanRequest。
 * 这正是本项目反复出现的「同一职责两条实现」形态：语义一处定义、清理多处各写一份，
 * 漏一处就是一个永久残留。故收成一个函数，所有「等待结束」的路径共用同一份字段列表；
 * 以后新增清理点时只需调用它，不会再漏字段。
 *
 * 边界：只释放「等人」相关字段。phase 仅在 waiting_human / failed 时归 idle——
 * done / stopped 是各自的终点语义，不能被「解绑」「开始」顺手改写（start 需要先把
 * 终态归 idle，由调用方按 start 语义处理，见 runControl）。
 * runStatus / 轮次 / 进度水位 / 文档基线与本函数无关，各有归属。
 */
export function releaseHumanWait(runtime) {
  if (!runtime) return runtime
  if (runtime.phase === 'waiting_human' || runtime.phase === 'failed') runtime.phase = 'idle'
  runtime.humanSince = ''
  runtime.humanRequest = null
  runtime.humanPauseCount = 0
  return runtime
}

/* v0.4.93（T-25）：自动轮换因「新建会话目录不符」失败后的冷却窗口。
 * 轮换条件（轮数/上下文占比）不会因一次失败而回退，若不冷却会每轮末新建一个孤儿会话。
 * 30 分钟 = 足够让用户注意到日志里的提示并处理，又不至于永久停掉自动轮换。 */
export const ROTATE_CWD_FAIL_COOLDOWN_MS = 30 * 60 * 1000

/**
 * v0.4.39（用户第 29 轮②③）：短触发语精简为两个字，动态内容只在有 supplement 时附加。
 *  - 用户原话②：「当前发的继续指令太长，而且还有本轮补充的很多内容，能不能直接使用继续两个字」
 *  - 用户原话③：「需要纠偏或计划调整时才在 继续 后面补充一次信息，然后恢复 继续」
 * 现状行为（v0.4.38）已满足③的一半：supplement 为空时不追加任何内容；有纠偏/校准时追加一次、
 * 注入成功后清空（下一轮自动回到纯触发语）。本轮只改触发语本体：
 *   SHORT_TRIGGER_BODY 从 ≈200 字符（内嵌操作指引）精简为「继续」。
 * 指引内容不丢：system 段承载的指令全文里有完整的「每轮开工前/本轮五段/收尾」纪律，
 * 模型按 system 纪律推进即可，user 侧无需每轮复述（这正是方案 D 的本意）。
 */
export const SHORT_TRIGGER_BODY = '继续'
/** 短触发语的首行标识：pendingPrompt 重新派发时用于识别 mode（避免把短触发语当全文重判）。 */
export const SHORT_TRIGGER_MARK = '继续'

/**
 * v0.4.13：从协同文档解析「编号 → 提出方」映射（防误标用）。
 * 只认插件自己写出的固定格式：`- [协同 #N] 提出方：<团队>｜...`
 * 同一编号多行时取**首次出现**的提出方（后续重复搬运不改归属）。
 */
export function seqOwnersOf(content) {
  const map = new Map()
  // v0.4.14：用分段解析（兼容旧单行格式），拿到「编号 → 提出方」。
  try {
    const parsed = parseCollabSections(content)
    for (const s of parsed.sections) {
      if (!map.has(s.seq)) map.set(s.seq, String(s.proposer || '').trim())
    }
  } catch {}
  if (map.size) return map
  // 兜底：旧单行格式
  for (const raw of String(content || '').split('\n')) {
    const m = String(raw || '').match(/^\s*[-*]\s*\[协同\s*#(\d+)\]\s*提出方\s*[：:]\s*([^｜|]+?)\s*[｜|]/)
    if (!m) continue
    const seq = Number(m[1])
    if (!map.has(seq)) map.set(seq, String(m[2] || '').trim())
  }
  return map
}

/**
 * v0.4.13：团队名比较（容错）。
 * 与 progress.sameTeam 同构但独立实现，避免 engine 依赖 progress 的内部工具函数。
 * 去空白后完全相同，或一方包含另一方，视为同一团队（容忍改名留下的前后缀差异）。
 */
export function sameTeamLoose(a, b) {
  const x = String(a || '').replace(/\s+/g, '')
  const y = String(b || '').replace(/\s+/g, '')
  if (!x || !y) return false
  if (x === y) return true
  return x.includes(y) || y.includes(x)
}

export function hashText(t) { return createHash('md5').update(String(t || '')).digest('hex') }

/** v0.4.5：若上一个会话是界面手动创建的（非插件 pilot- 前缀），作为一行索引附在交接段末尾。 */
export function guiSessionRef(sessionId) {
  const sid = String(sessionId || '')
  return sid && !sid.startsWith('pilot-') ? sid : ''
}

/** 纠偏的可选上下文：进度全文（小节标题/空转材料）、计划全文（下一步摘录）、上次注入的纠偏。
 * v0.4.93（T-37）：另附误报回流摘录——从进度文档「## 纠偏说明」段里取执行者用原文实证
 * 推翻纠偏结论的记录（识别口径：段内出现「误判」「不成立」「推翻」「与事实不符」「实际是」
 * 等词），喂回下次纠偏 prompt，让同类误判不重犯。每次分析最多带最近 3 条。 */
export function correctionMisreportNotesOf(docFull) {
  const text = String((docFull && docFull.content) || '')
  if (!text) return []
  const out = []
  // 扫「## 纠偏说明」段（到下一个 ## 标题为止），段内按「- [进展]」行的口径摘句子
  const re = /^##[^\n]*纠偏说明[^\n]*$/gm
  let m
  while ((m = re.exec(text))) {
    const segStart = m.index + m[0].length
    const next = text.slice(segStart).search(/^## /m)
    const seg = text.slice(segStart, next > 0 ? segStart + next : undefined)
    if (!/(误判|不成立|推翻|与事实不符|实际是|并未|不存在)/.test(seg)) continue
    // 取段内最长的几行作为摘录（通常就是执行者的核实结论）
    const lines = seg.split('\n').map(s => s.trim()).filter(s => s.length > 24 && !s.startsWith('#'))
    for (const line of lines.slice(-2)) out.push(line.slice(0, 220))
  }
  return out.slice(-3)
}

/** 纠偏的可选上下文：进度全文（小节标题/空转材料）、计划全文（下一步摘录）、上次注入的纠偏。 */
export function correctionContextOf(r, runtime, docFull) {
  const progressText = String((docFull && docFull.content) || '')
  const planPath = r.documents.planPath || r.documents.progressPath
  let planText = progressText
  if (planPath && planPath !== r.documents.progressPath) {
    try { planText = String(readDoc(planPath).content || '') } catch { planText = '' }
  }
  const last = runtime.lastCorrection
  /* v0.4.93（T-37）：误报回流——每次分析时从进度文档现摘（不落 runtime，文档是最新的）。 */
  const misreportNotes = correctionMisreportNotesOf(docFull)
  if (misreportNotes.length) runtime.misreportNotes = misreportNotes
  /* E-1：代码实况要的两样——从什么时候算「有改动」（本轮指令派发时；中途的续写注入不算，否则续写前改的文件会被说成没改），
   * 以及不算改动的文档（进度、计划本身）。升级前就在跑的任务还没有 roundStartedAt，先用最近一次注入的时间。 */
  const evidence = { since: runtime.roundStartedAt || runtime.lastInjectedAt, docPaths: [r.documents.progressPath, r.documents.planPath] }
  return { progressText, planText, lastCorrection: last && last.text ? last : null, evidence }
}

export const SEVERITY_LABEL = { none: '无', low: '低', medium: '中', high: '高' }
// 勾选「自动裁决」后，连续这么多轮都出现阻塞点就改回暂停等人，防止「裁决—再阻塞」循环。
// 负责人 2026-11-24 指令：「三次阻塞未处理就暂停，改成两次阻塞」→ 3 改 2。
export const AUTO_DECIDE_MAX_STREAK = 2

/** 纠偏结论的一句话摘要（日志「模型结论」）。 */
export function correctionVerdict(a = {}) {
  const directionText = a.direction === 'deviated' ? '方向偏离' : '方向正常'
  const conclusionText = a.conclusion === 'doubtful' ? '结论存疑' : '结论扎实'
  const severityText = a.severity ? `、严重度${SEVERITY_LABEL[a.severity] || a.severity}` : ''
  return `模型判定：${directionText}、${conclusionText}${severityText}`
    + (a.correction ? `；建议：${String(a.correction).slice(0, 200)}` : '；无需修正')
    + (a.held ? `；未注入：${a.held}` : '')
}

export function correctionLogFields(a = {}) {
  return {
    direction: a.direction || '', conclusion: a.conclusion || '',
    severity: a.severity || '', minSeverity: a.minSeverity || '',
    evidence: String(a.evidence || '').slice(0, 200), held: String(a.held || ''),
    correction: String(a.correction || '').slice(0, 300),
  }
}
