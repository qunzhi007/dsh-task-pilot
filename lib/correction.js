/**
 * correction.js — 逐项目独立的「项目经理 LLM」纠偏分析。
 *
 * 默认关（correction.enabled=false）：纯规则档，零额外 token、零 LLM 调用。
 * 开启时做一次「会话外补全」，不写入任何会话历史：
 *   恒定分析前缀 + 末尾本轮增量 → 结构化结论 → 只在固定指令末尾追加一条补充。
 * 未选 provider/model 或调用失败 ⇒ 降级为不纠偏并记日志，绝不自行猜模型、绝不静默改前缀。
 *
 * 注入门槛：模型判了偏离/存疑，严重度不低于 correction.minSeverity（默认 medium），
 * 并且给出了进度原文摘录（evidence）和具体建议，才生成补充；其余只记日志。
 */
import {
  CORRECTION_SYSTEM, buildCorrectionUser, parseCorrectionJson, severityRank,
  summarizeProgressSections, planNextStepExcerpt,
} from './prompt.js'
import { tailBytes } from './pure/tailBytes.js'
import { codeFactsFor } from './code-evidence.js'
import { askWithTools, runToolCall } from './llm-tools.js'
import { effectiveTrustedDirs } from './host-workspaces.js'
/* v0.4.117：manual 通道统一走共享模块，显式关思考（智谱 glm-4.5 强制思考会撞超时）。 */
import { manualComplete as sharedManualComplete } from './manual-llm.js'

const MIN_SEVERITIES = ['low', 'medium', 'high']
const SEVERITY_TEXT = { none: '无', low: '低', medium: '中', high: '高' }
// 空转纠偏没有本轮增量，改看进度文档末尾；只取最近一段，避免把整份历史塞给模型。
const STALL_TAIL_CHARS = 8 * 1024

export function createCorrection({ cfg, host, log = () => {} }) {
  function shouldAnalyze(entryCfg, reason = '', runtime = null) {
    const c = entryCfg?.correction || {}
    if (c.enabled !== true) return false
    if (c.trigger === 'manual') return false
    if (c.trigger === 'onStall' && reason !== 'stall') return false
    /* v0.4.17（用户要求）：trigger='rounds' 时每 N 轮分析一次（1~100，默认 5）。
     * runtime.round 在派发时已预增（inject 里 +1），onTurnEnd 里它是「已完成轮数」（第1轮=0）。
     * v0.4.93（T-43）：旧实现 `(round+1) % every === 0` 要求恰好落在倍数点上——onTurnEnd 是
     * 异步事件，触发轮恰逢暂停/轮换/inFlight 就跳空（DLL 任务校准 every=20 实测 0 次）。
     * 改为「距上次触发满 every 轮」（correctionLastRound 由 engine 触发时写回）；
     * runtime 无记录（旧存档/首跑）时按老口径算，首个倍数点起效。 */
    if (c.trigger === 'rounds') {
      const every = Math.min(100, Math.max(1, Math.round(Number(c.everyNRounds) || 5)))
      const finishedRounds = Number(runtime?.round || 0) + 1
      const lastAtRaw = Number(runtime?.correctionLastRound || 0)
      if (lastAtRaw > 0) return finishedRounds - lastAtRaw >= every
      return finishedRounds % every === 0
    }
    return true
  }

  async function manualComplete(c, system, user, timeoutMs) {
    /* v0.4.117：改为委托共享通道——它会显式发 thinking:{type:'disabled'}，
     * 智谱 glm-4.5 默认思考时单次请求可达 60s，会把纠偏超时吃光。返回值多出 usage/model 字段，
     * 调用方只取 ok/text/reason，向下兼容。 */
    return sharedManualComplete(c, { system, user, timeoutMs, log })
  }

  /** 主模型调用一次；调用失败或输出不是约定 JSON，配了备选就用备选再试一次。 */
  async function complete(entry, c, system, user, timeoutMs, entryCfg = null) {
    const attempts = []
    const callDsh = async (provider, model, fallback = false) => {
      /* v0.4.111（负责人 2026-11-24「在插件中自己做一个 read 工具」「直接做真工具调用」）：
       * 纠偏模型可以用 read 工具自己取文件内容（真工具调用，不是点名补读）。
       * 读盘范围 = 项目工作区 + 面板信任目录；出界由 runToolCall 拒绝并回一条错误结果。 */
      const roots = { projectDir: entry?.projectDir || '', trustedDirs: effectiveTrustedDirs(entryCfg?.autogate, null, entry?.projectDir || '') }
      const completion = await askWithTools({
        complete: (args) => host.llmComplete(args),
        provider, model, system, user, temperature: 0, timeoutMs,
        runCall: (call) => runToolCall(call, roots),
        log,
      })
      attempts.push({ provider, model, usage: (completion && completion.usage) || null, ok: Boolean(completion && completion.ok), fallback })
      return completion
    }

    /* v0.4.93（T-12）：备选重试抽成一段，DSH 来源与 manual 来源共用（docs/15 明说不要复制一份）。
     * 有无备选的判定：两个字段都非空，且不与主模型完全相同（配成一样等于没配）。
     * 注意 manual 来源没有 provider，所以这里的「相同」只对 DSH 来源可比。 */
    const hasFallback = c.fallbackProvider && c.fallbackModel
      && !(c.source !== 'manual' && c.fallbackProvider === c.provider && c.fallbackModel === c.model)
    const retryWithFallback = async (completion, parsed, cause) => {
      if (parsed || !hasFallback) return { completion, parsed, attempts }
      log(`[correction] ${entry.id} ${cause}，改用备用模型 ${c.fallbackProvider}/${c.fallbackModel} 重试`)
      const next = await callDsh(c.fallbackProvider, c.fallbackModel, true)
      const nextParsed = next.ok ? parseCorrectionJson(next.text) : null
      if (nextParsed) log(`[correction] ${entry.id} 备用模型重试成功`)
      return { completion: next, parsed: nextParsed, attempts }
    }

    if (c.source === 'manual') {
      /* 自填接口地址（OpenAI 兼容）不稳定时，纠偏原本会整轮丢弃：失败即返回。
       * T-12 起：manual 失败（请求失败 **或** 输出不是约定 JSON）且配了备用模型，
       * 就用 DSH 侧的备用模型重试一次——备用模型走 host.llmComplete，
       * 与 manualComplete 是两条通道，所以接口挂掉时备用仍可用。 */
      const completion = await manualComplete(c.manual || {}, system, user, timeoutMs)
      const parsed = completion.ok ? parseCorrectionJson(completion.text) : null
      const why = completion.ok ? '输出不是约定 JSON' : (completion.reason || '调用失败')
      return retryWithFallback(completion, parsed, `人工来源失败（${why}）`)
    }

    const completion = await callDsh(c.provider, c.model)
    const parsed = completion.ok ? parseCorrectionJson(completion.text) : null
    // v0.4.41（用户 2026-11-13 需求①「备选模型」）：留空 = 无备选，失败即降级。
    /* v0.4.93（T-40）：aborted/超时也属于「ok=false → retryWithFallback 可重试」的范围。
     * DLL 任务日志里 4 次 aborted 零产出发生在旧版本（当时 aborted 未触发备选）；
     * T-12 重构后 ok=false 一律进 retryWithFallback（下方实测用例锁住 aborted 场景），
     * 这里只把 cause 文案如实区分（aborted/超时 vs 输出不是约定 JSON），供日志归因。 */
    const why = completion.ok ? '输出不是约定 JSON' : (completion.reason || '调用失败')
    return retryWithFallback(completion, parsed, `主模型失败（${why}）`)
  }

  /**
   * progressText：进度文档全文（可选），取最近小节标题；空转纠偏无增量时用它的末尾作材料。
   * planText：计划文档全文（可选），取「下一步」摘录。
   * lastCorrection：上次注入的纠偏 {round, text}（可选），让模型判断问题是否已改正。
   * @returns {ok, supplement, analysis, skipped?, degraded?, reason?}
   */
  async function analyze({ entry, entryCfg, runtime, delta, reason = '', progressText = '', planText = '', lastCorrection = null, lastCalibration = null, misreportNotes = [], evidence = null }) {
    const c = entryCfg?.correction || {}
    if (!shouldAnalyze(entryCfg, reason, runtime)) {
      return { ok: true, supplement: '', skipped: c.enabled ? `trigger=${c.trigger}` : 'disabled' }
    }
    /* v0.4.93（T-16）：配置项叫 maxTailKb（KB=1024 字节），截取就必须按字节。
     * 旧写法 `.slice(-maxChars)` 按 UTF-16 码元计数，中文一字 3 字节 → 配的 24KB
     * 实际发出去约 72KB，费用与超时都翻 3 倍。tailBytes 从末尾按字节取且不切断字符。 */
    const maxBytes = Number(c.maxTailKb || 24) * 1024
    let material = 'delta'
    let tail = tailBytes(String(delta || ''), maxBytes)
    if (!tail.trim() && reason === 'stall' && String(progressText || '').trim()) {
      material = 'tail'
      tail = tailBytes(String(progressText), Math.min(maxBytes, STALL_TAIL_CHARS))
    }
    if (!tail.trim()) return { ok: true, supplement: '', skipped: 'empty-delta' }
    if (c.source !== 'manual' && (!c.provider || !c.model)) {
      log(`[correction] ${entry.id} 纠偏已开启但未选 provider/model → 降级为不纠偏（不猜模型）`)
      return { ok: false, degraded: true, supplement: '', reason: '未选择 provider/model' }
    }

    /* E-1：磁盘实况——最近一次派发以来实际改了哪些文件、记录提到的文件在不在、相关代码片段。
     * 时间点和要排除的文档由 engine 传入（evidence），读盘在 code-evidence.js；读不到就是空串，不影响分析。 */
    const codeFacts = await codeFactsFor({
      entry, kb: c.evidenceKb, text: tail, since: evidence && evidence.since, exclude: evidence && evidence.docPaths,
      extraRoots: effectiveTrustedDirs(entryCfg?.autogate, null, entry?.projectDir || ''), log, tag: 'correction',
    })
    const user = buildCorrectionUser({
      goal: entryCfg.goal, delta: tail, round: runtime.round, material,
      planNextStep: String(planText || '').trim() ? planNextStepExcerpt(planText) : '',
      recentHeadings: String(progressText || '').trim() ? summarizeProgressSections(progressText).headings : [],
      lastCorrection,
      /* v0.4.93（T-37）：另一条监督通道的最近结论（双向知会）与执行者的误报回流摘录。
       * 由 engine 传入（engine 端从 runtime 里取），这两样 correction 不自己去读。 */
      lastCalibration: lastCalibration || null,
      misreportNotes: misreportNotes || [],
      codeFacts,
    })
    const { completion, parsed, attempts } = await complete(entry, c, CORRECTION_SYSTEM, user, Number(c.timeoutMs || 30000), entryCfg)
    if (!completion.ok) {
      log(`[correction] ${entry.id} 模型调用失败 → 降级为不纠偏: ${completion.reason}`)
      return { ok: false, degraded: true, supplement: '', reason: completion.reason, usage: completion.usage || null, attempts }
    }
    if (!parsed) {
      log(`[correction] ${entry.id} 输出不是约定 JSON → 降级为不纠偏`)
      return { ok: false, degraded: true, supplement: '', reason: 'LLM 输出无法解析为约定 JSON', usage: completion.usage || null, attempts }
    }
    const flags = []
    if (parsed.direction === 'deviated') flags.push('方向偏离')
    if (parsed.conclusion === 'doubtful') flags.push('结论存疑')
    const minSeverity = MIN_SEVERITIES.includes(c.minSeverity) ? c.minSeverity : 'medium'
    // v0.4.19z-11 / v0.4.41：analysis（含 flags 与用量）随返回值带出，供引擎写进日志与通知。
    const analysis = { ...parsed, flags, minSeverity, material, usage: completion.usage || null }
    /* T-54（docs/19）：模型判「方向正常」（无标志）却写了具体纠正建议——自相矛盾。
     * 注入门槛不放宽（上次停摆的起因就是误报被注入）：只把矛盾标出来留痕
     * （analysis.inconsistent），让人能在日志里查到；照旧不注入。 */
    if (!flags.length && parsed.correction
      && severityRank(parsed.severity) >= severityRank(minSeverity)) {
      analysis.inconsistent = true
      analysis.held = '模型判定方向正常，却给了纠正建议（自相矛盾），未注入'
    }
    if (!flags.length || !parsed.correction) return { ok: true, supplement: '', analysis, attempts }
    if (severityRank(parsed.severity) < severityRank(minSeverity)) {
      analysis.held = `严重度${SEVERITY_TEXT[parsed.severity]}，低于注入门槛${SEVERITY_TEXT[minSeverity]}`
      return { ok: true, supplement: '', analysis, attempts }
    }
    if (!parsed.evidence) {
      analysis.held = '模型没有摘录进度原文作依据'
      return { ok: true, supplement: '', analysis, attempts }
    }
    const supplement = `本轮纠偏（第 ${Number(runtime.round || 0) + 1} 轮，严重度${SEVERITY_TEXT[parsed.severity]}）：模型判定${flags.join('、')}。`
      + `依据：「${parsed.evidence}」。${parsed.correction} `
      + '请先在进度文档追加「## 纠偏说明」写清偏差和修正办法，再按修正后的做法继续；任务目标不变。'
    return { ok: true, supplement, analysis, attempts }
  }

  return { analyze, shouldAnalyze }
}
