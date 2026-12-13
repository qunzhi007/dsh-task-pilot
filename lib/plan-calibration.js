/**
 * plan-calibration.js — 低频「计划校准」（v0.4.36，用户第 21 轮反馈①）。
 *
 * 与纠偏并列的第二条会话外补全通道，职责分离：
 *  - 纠偏：看「本轮增量」是否偏离任务目标；
 *  - 计划校准：看「实施进度与计划是否脱节」（连续多轮无新编号 / 编号跳跃 / 下一步与实际不一致）。
 *
 * 纪律（绝不削弱 / 绝不触发 CACHE-MISS）：
 *  - 只读进度文档与计划文档，绝不写任何业务文档（写只发生在 runtime 的 pendingPlanCalibration，
 *    由 buildExecution 作为 supplement 注入下一轮，让任务模型自己评估并在进度文档留痕）；
 *  - 不改 goal / documents.*Path / instruction / collab.enabled / trashDir —— 这些才会改前缀指纹；
 *  - 模型复用 correction.provider/model 及其备选（不另配、不自行猜模型；未配 → 降级空建议）；
 *  - 低频：每 N 轮（默认 20）一次，未命中节拍直接 skipped，不调用模型、不写日志；
 *  - fail-safe 全同纠偏：模型不可用 / 超时 / 输出不可解析 / 抛异常 → 空建议、不阻塞任务链。
 */
import {
  PLAN_CALIBRATION_SYSTEM, summarizeProgressSections, planNextStepExcerpt,
  buildPlanCalibrationUser, parsePlanCalibrationJson,
} from './prompt.js'
import { tailBytes } from './pure/tailBytes.js'
import { codeFactsFor } from './code-evidence.js'
import { askWithTools, runToolCall } from './llm-tools.js'
import { effectiveTrustedDirs } from './host-workspaces.js'

export function createPlanCalibration({ cfg, host, log = () => {} }) {
  /**
   * 低频节流（v0.4.93 T-43 修正「错过即跳空」）。
   * 旧实现 `finishedRounds % every === 0` 要求 round+1 恰好是 N 的倍数——onTurnEnd 是
   * 异步事件，若那几轮恰逢暂停/轮换/inFlight，就永远错过那个点（DLL 任务 round=34
   * 实测 0 次校准：round=19 的触发点被打断，下次要等 round=59）。
   * 新实现：runtime 记录上次触发轮次，达到「上次触发 + every」即触发（跨过阈值就补上），
   * 首次按第 every 轮算。lastKey 由 engine 在触发时写回 runtime（planCalibrationLastRound）。
   */
  function shouldCalibrate(entryCfg, runtime = null) {
    const p = entryCfg?.plan || {}
    if (p.enabled !== true) return false
    const every = Math.min(100, Math.max(1, Math.round(Number(p.calibrateEveryNRounds) || 20)))
    const finishedRounds = Number(runtime?.round || 0) + 1
    const lastAt = Number(runtime?.planCalibrationLastRound || 0)
    // 上次触发之后的完成轮数 ≥ every → 触发（首次 lastAt=0 时按 finishedRounds ≥ every）
    return finishedRounds - lastAt >= every
  }

  /**
   * @returns {ok, supplement, analysis, skipped?, degraded?, reason?, usage?}
   * 入参：
   *  - progressText：进度文档全文（只读，用于分节摘要与完成编号）
   *  - planText：计划文档全文（只读，用于「下一步」摘录）；留空时 planPath==progressPath 由调用方传入
   *  - signals：{ emptyRounds, stuckCount, sessionRound } 运行信号快照
   */
  async function analyze({ entry, entryCfg, runtime, progressText, planText, signals = {}, lastCorrection = null, progressTail = '', evidence = null }) {
    const p = entryCfg?.plan || {}
    if (!shouldCalibrate(entryCfg, runtime)) {
      return { ok: true, supplement: '', skipped: p.enabled ? 'calibration-interval' : 'disabled' }
    }
    /* v0.4.93（T-16）：tailKb 是 KB（1024 字节），截取按字节而非 UTF-16 码元，
     * 否则中文项目实际发给模型的材料是配置值的约 3 倍。 */
    const maxBytes = Number(p.tailKb || 24) * 1024
    const summary = summarizeProgressSections(tailBytes(String(progressText || ''), maxBytes))
    const nextStep = planNextStepExcerpt(tailBytes(String(planText || ''), maxBytes))
    /* v0.4.93（T-37/T-38）：progressTail（进度正文末尾，engine 传入）让校准建议前能核对
     * 正文「已完成/已取消」记载；lastCorrection 是双向知会。
     * v0.4.93（T-44）：消费边界统一钳制——engine 传来的 progressTail 一律再过一次
     * tailBytes(maxBytes)，保证「喂给模型的正文」永不超过本条目 tailKb 配置；
     * 此前 engine 侧 `.slice(-4096)` 硬编码（UTF-16 码元）实测中文 4KB 配置实传 7868
     * 字节（1.92 倍）。钳制放在消费端是单一强制点：调用方传多传少都不会超配置，
     * 也不删任何内容（只按字节截尾，语义与 T-16 一致）。 */
    const tailText = tailBytes(String(progressTail || ''), maxBytes)
    /* E-1：磁盘实况——最近 24 小时改了哪些文件、进度和计划里提到的文件在不在。读盘在 code-evidence.js，读不到就是空串。 */
    const codeFacts = await codeFactsFor({
      entry, kb: p.evidenceKb, text: `${tailText}\n${nextStep}`, since: Date.now() - 24 * 3600 * 1000, windowText: '最近 24 小时内',
      exclude: evidence && evidence.docPaths, extraRoots: effectiveTrustedDirs(entryCfg?.autogate, null, entry?.projectDir || ''), log, tag: 'plan-calibration',
    })
    const user = buildPlanCalibrationUser({
      goal: entryCfg.goal, sections: summary.sections, nextStep,
      round: runtime?.round || 0, signals,
      doneNumbers: summary.doneNumbers, maxNumber: summary.maxNumber,
      progressTail: tailText, codeFacts,
      lastCorrection: lastCorrection || null,
    })
    const timeoutMs = Number(p.timeoutMs || 30000)
    // 模型口径与纠偏完全一致：只用显式配置的 correction.provider/model（及其备选），绝不回退会话模型。
    const c = entryCfg?.correction || {}
    if (!c.provider || !c.model) {
      log(`[plan-calibration] ${entry.id} 已开启但未选分析模型 → 降级为不校准（不猜模型）`)
      return { ok: false, degraded: true, supplement: '', reason: '未选择分析模型（correction.provider/model）' }
    }
    const callOnce = async ({ provider, model }) => {
      try {
        /* v0.4.111（负责人 2026-11-24「直接做真工具调用」）：计划校准模型可用 read 工具取文件内容，
         * 读盘范围 = 项目工作区 + 面板信任目录。 */
        const roots = { projectDir: entry?.projectDir || '', trustedDirs: effectiveTrustedDirs(entryCfg?.autogate, null, entry?.projectDir || '') }
        return await askWithTools({
          complete: (args) => host.llmComplete(args),
          provider, model, system: PLAN_CALIBRATION_SYSTEM, user, temperature: 0, timeoutMs,
          runCall: (call) => runToolCall(call, roots),
          log,
        })
      } catch (error) {
        return { ok: false, reason: String(error && error.message || error) }
      }
    }
    const attempts = []
    const call = async (route, fallback = false) => {
      const completion = await callOnce(route)
      attempts.push({ provider: route.provider, model: route.model, usage: (completion && completion.usage) || null, ok: Boolean(completion && completion.ok), fallback })
      return completion
    }
    let completion = await call({ provider: c.provider, model: c.model })
    let parsed = completion.ok ? parsePlanCalibrationJson(completion.text) : null
    if (!parsed && c.fallbackProvider && c.fallbackModel
      && !(c.fallbackProvider === c.provider && c.fallbackModel === c.model)) {
      log(`[plan-calibration] ${entry.id} 主模型失败（${completion.ok ? '输出不是约定 JSON' : completion.reason}），改用备选 ${c.fallbackProvider}/${c.fallbackModel} 重试`)
      completion = await call({ provider: c.fallbackProvider, model: c.fallbackModel }, true)
      parsed = completion.ok ? parsePlanCalibrationJson(completion.text) : null
    }
    if (!completion.ok) {
      log(`[plan-calibration] ${entry.id} 模型调用失败 → 降级为不校准: ${completion.reason}`)
      return { ok: false, degraded: true, supplement: '', reason: completion.reason, usage: completion.usage || null, attempts }
    }
    if (!parsed) {
      log(`[plan-calibration] ${entry.id} 输出不是约定 JSON → 降级为不校准`)
      return { ok: false, degraded: true, supplement: '', reason: 'LLM 输出无法解析为约定 JSON', usage: completion.usage || null, attempts }
    }
    const analysis = {
      ...parsed, maxNumber: summary.maxNumber, doneCount: summary.doneNumbers.length, usage: completion.usage || null,
    }
    if (!parsed.suggestion) return { ok: true, supplement: '', analysis, attempts }
    // 补充发给任务模型自行评估；采纳与否都要在进度文档留一句，人工事后可核对。
    const supplement = `本轮计划校准（第 ${Number(runtime?.round || 0) + 1} 轮，${parsed.drift === 'stuck' ? '疑似卡住' : '计划与实际可能脱节'}）：${parsed.suggestion}`
      + `（依据：${parsed.reason}）请先评估这条建议：采纳就在进度文档末尾追加「【计划校准】」写明调整了什么，再按调整后的下一步继续；`
      + '不采纳就在进度文档写一句理由，按原计划继续。不得修改方案 / 计划文档 / 固定指令，任务目标不变。'
    return { ok: true, supplement, analysis, attempts }
  }

  return { analyze, shouldCalibrate }
}
