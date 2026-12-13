/**
 * engine.js — v0.4 状态机核心（纯逻辑，宿主交互全部经 host 适配层，可离线 mock）。
 *
 * 主驱动：session/event → turn/end(reason.kind=completed) → 扫进度文档增量 → 判定 → 派下一轮。
 * 兜底：tick 只做「失败补投（带预算）/ 静默停摆告警 / 人工超时提醒」，不主动判完成。
 *
 * 三条不可省语义（现役项目总管 2026-10-21 defer_dispatch 的同构实现）：
 *  1. 只在 guard 通过时注入；被拒时**必须留下待重试指令 + 对应水位**，否则静默卡死；
 *  2. 注入失败不消费水位、不推进 index；
 *  3. index 单调递增 + 原子写，重启后按状态恢复、不重投。
 *
 * 本轮融合：系统自写块跳过、并行协助项不转人工、6h 同文去重、静默停摆、
 * 派发预算公平轮转、注入连续失败告警、下一步建议解析、逐项目纠偏开关。
 *
 * 文档读写：进度文档只读（水位/增量）；协同文档只由本引擎写入。任务模型不写协同文档。
 */
import fs from 'node:fs'
import path from 'node:path'
import { createRuntimeStore, iso } from './state.js'
import { writeGlobalSettings } from './config.js'
/* 2026-12-01：移除全局回收站——插件内部旧文件（日志轮转、计划重建）也进**当前项目自己的 .trash**。
 * moveToTrash / rotateProjectTrash / ymdOf 原语保留（纯函数仍被单测覆盖），只是不再从全局 cfg.trash 取路径。 */
import { moveToTrash, rotateProjectTrash, trashStats, ymdOf } from './trash.js'
import { projectTrashRootsOf, PROJECT_TRASH_DIR_NAME, PROJECT_TRASH_README } from './registry.js'
import {
  buildExecution, buildHandoff, buildIdentity, buildCollab, buildCollabReadHint, fingerprint, fixedPrefix,
  buildDecisionAdvice, DECISION_DIRECTIONS,
} from './prompt.js'
import {
  readDoc, readDelta, parseSignals, tailLines, problemKey, suggestionKey, appendLog, appendDoc,
  parseCollabLines, acquireCollabLock, releaseCollabLock, syncCollabDoc, collabChangedSince,
  parseCollabDigest, migrateCollabDoc, parseProgressMarker, hasTaskStarted,
} from './progress.js'
import { COMPLETED_KINDS, ABNORMAL_KINDS } from './host.js'
import { openBlocksOf, blockNameOf, blockKeyOfFirstLine, mergeRequests, staleCount, registerHandoffs, dismissedBlockSet, dismissedKeyOf, autoDecidedBlockSet } from './human-items.js' // T-65 待人工清单 / T-73 转人工 / v0.4.143 直接清除
import { decideHandoff, handoffPauseText, countOpenHandoffs } from './handoff.js' // v0.4.99（docs/19 T-73）：转人工判定
import { overflowRotateStep, rotateFallbackReason } from './rotate-fallback.js' // T-58 轮换失效兜底
import { createErrorRetry } from './error-retry.js' // S-1 轮次报错先等待重试
import { createTaskFallback } from './task-fallback.js' // T-79 任务模型备选：报错换备选马上重发，做完一轮试通主模型再切回
import { createEmptyReply, idleStallReason } from './empty-reply.js' // T-84 模型返回空回答按模型故障处理
import { judgeDone } from './done-check.js' // T-78 没法验证的 DONE 先核对再算数
import { isDoneCheckAtCap } from './guard.js' // T-101（docs/57）到上限那一轮写了 DONE 时放行一轮核对
import { createTurnWatch, stallNoticeKey, elapsedText } from './turn-watch.js' // T-77 一轮挂住不动的看门狗
import { createInstantAdvice } from './instant-advice.js' // S-2 复审/纠偏/校准结论即时插入会话
import { recordAttempts, answeredBy } from './usage-ledger.js' // T-87 监督模型逐笔记账（用途 × 实际回答的模型）
import { injectedExtra, roundEndFields, scheduleRoundSync, windowSummaryOf } from './round-book.js' // T-88 按轮视图：每轮摘要另存，不随日志轮转
import { addGateApproval, GATE_APPROVAL_TTL_MS, gateApprovedNotice } from './gate-approval.js'
import { createCollabService } from './collab-service.js'
import { createSystemInstruction } from './system-instruction.js'
// v0.4.88（批次 D3）：从 engine.js 抽出的纯判定（零依赖、node:test 覆盖）；主链行为不变。
import { injectStormAction, markPaused, markRunning, markStopped, roundInFlight } from './pure/runtime-controls.js'
import { computeProgress } from './pure/progress-heuristic.js'
import { createCoalescer } from './pure/coalesce.js'
import { sameDir } from './pure/project-dir.js'
import { tailBytes } from './pure/tailBytes.js'
import { isUserAbort, humanTodoView } from './pure/human-todo.js' // docs/19 T-81：人工待办判定与列表视图
import {
  PLAN_GUIDE_FILE, PLAN_SPEC_FILE, PLAN_GUIDE_TEMPLATE, PLAN_SPEC_TEMPLATE, PLAN_BUSY, PLAN_TURN, PLAN_STATUS_ZH,
  planBusyReason, validateAnalysis, validatePlan, formatAnswers, siblingDocPath, isPlaceholderDoc,
  buildPlanStep, buildPlanFix,
} from './plan-format.js'
import { runVerifyCommand, verifyTimeoutMsOf } from './verify-command.js'
/* v0.4.97（docs/19 T-64）：阻塞点处置策略纯函数（isWaitingSuggestion/decideBlockAction）。 */
import { isWaitingSuggestion, decideBlockAction } from './block-policy.js'
import { checkDiskMarks } from './disk-watch.js' // v0.4.98（docs/19 T-56）磁盘余量观测：只提醒，不删除不注入
import { maybeRotateProgress } from './progress-rotate.js' // v0.4.99（docs/19 T-67）进度文档自动分卷
import { sessionSeqLabel } from './pure/session-seq.js' // T-83（docs/27）会话标题序号 = 这是任务的第几个会话
import { clockText, isSessionNotLive, sessionNotLoadedKey, sessionNotLoadedTexts } from './pure/session-not-loaded.js' // T-100（docs/55）会话没在 DSH 里加载时提醒
import { numOpt } from './pure/num-opt.js' // v0.4.130（P1-7）可选数值配置统一口径：显式 0/1 不再被 || 与 Math.max 吞掉
import { createCollabToken, NO_TOKEN_RE, isFinishedRuntime, nextHolderIndex } from './collab-token.js' // T-93（docs/45）串行令牌：没令牌安静等、结束时交棒、跳过已结束的对端

import {
  TERMINAL_PHASES, ROTATE_CWD_FAIL_COOLDOWN_MS, SHORT_TRIGGER_BODY, SHORT_TRIGGER_MARK,
  AUTO_DECIDE_MAX_STREAK,
  releaseHumanWait, hashText,
  correctionContextOf, correctionVerdict, correctionLogFields,
} from './engine-helpers.js' // v0.4.99（docs/19 T-69）：顶层常量与纯函数已搬到 engine-helpers.js
/* T-83（docs/27）：停用的任务不能启动、派发或换会话；停止、解绑、标记完成、恢复不拦，停用后还要能收尾。 */
const DISABLED_REASON = '这个任务已停用，不能启动、派发或换会话。要继续用它，先在插件的任务列表里点「启用」。'

/**
 * v0.4.88（批次 D3）：注入风暴动作与 pauseKind 三态切换已抽到
 * `pure/runtime-controls.js`（零依赖纯函数，node:test 覆盖，行为逐字不变）。
 * v0.4.37 的设计说明（人工暂停 vs 自动暂停）保留在该模块头注释里。
 */

export function createEngine({
  cfg, registry, host, notifier, correction, planCalibration, guard,
  clock = Date.now, log = () => {}, hostCtx = null, summaryAnalyst = null,
} = {}) {
  const runtimeStores = new Map()
  let clearGateDeny = () => {}
  const bootedAt = Number(clock()) // T-100：会话没加载的提醒按插件这次启动去重
  const remindedNotLoaded = new Set()

  // v0.4.38（方案 D）：指令全文进 system 段 + 后续轮次短触发语。
  // 宿主无 systemPrompt 服务时 systemInstruction.register 失败、systemMode 恒为 'user'，
  // 全部派发点走旧路径（每轮发全文），行为与 v0.4.37 完全一致。
  const systemInstruction = createSystemInstruction({
    cfg: { hostCtx }, registry, engine: { findBySession: (sid) => findBySession(sid) }, clock, log,
  })
  const siRegister = systemInstruction.register()
  /** 'system' = 指令已由 system 段承载（新会话首轮可发短触发语）；'user' = 旧路径。 */
  const systemMode = siRegister.ok ? 'system' : 'user'
  if (siRegister.ok) log(`[engine] 方案 D 生效：指令全文由 system 段承载，后续派发使用短触发语`)
  else log(`[engine] 方案 D 未启用（${siRegister.reason}），派发保持每轮完整指令`)

  /**
   * 派发文本选择器（方案 D 核心，纯函数便于测试）。
   * @param {object} p
   * @param {string} p.instructionText - 冻结指令全文（buildExecution 前缀）。
   * @param {boolean} p.firstRound - 本会话是否首轮（runtime.sessionRound 起算）。
   * @param {string} [p.supplement] - 纠偏/协同/校准合并段（照旧追加在「## 本轮补充」后）。
   * @param {string} [p.handoff] - 交接段（仅换绑首轮）。
   * @param {string} [p.identity] - 任务身份段。
   * @param {string} [p.collab] - 协同动态段。
   * @param {string} [p.collabReadHint] - 协同阅读指示。
   * @returns {{text: string, mode: 'user-full'|'system-short'}}
   *   mode='user-full'：旧路径/旧会话首轮，指令全文进 user 消息（与 v0.4.37 逐字节一致）；
   *   mode='system-short'：system 段已承载全文，user 只发短触发语 + supplement 等动态段。
   * 关键不变量：
   *  - systemMode!=='system' 时永远 'user-full'（宿主能力缺失 → 行为不回退）；
   *  - firstRound=true 时永远 'user-full'（首轮全文是「对旧会话的兼容 + 新会话的明确开场」，
   *    即使 system 段也会带上——指令双保险出现在首轮一次，换取「首轮确定性」，可接受）；
   *  - supplement/handoff/identity/collab 无论哪种模式都照旧追加（动态内容永不进前缀）。
   */
  /**
   * 本轮注入文本装配（唯一出口）。
   *
   * v0.4.40（用户第 30 轮④，直接指令）：「这些指令和后续所有指令都不需要，
   * 直接发固定指令就可以」——指首轮里除固定指令之外的那些附加段：
   *   · `## 交接（本次为新会话首轮）` + 前序会话/进度末尾 60 行摘要（handoff）；
   *   · `## 团队身份…` 与 `## 任务身份…`（identity）。
   * 用户明确不要这些，所以**默认不再拼进 user 消息**。
   *
   * 但两类信息不能凭空消失，各有正确归属：
   *   1. 身份/纪律类常量 → 已在 system 段（v0.4.38 方案 D 的 `task-pilot:instruction`
   *      section 承载固定指令全文），模型从 system 与历史即可知道自己是谁；
   *   2. 交接上下文（前序会话、进度末尾摘要）→ 属于「补一次」的动态信息，
   *      仅在**轮换/换绑当轮**作为 supplement 出现一次，而不是每轮复述。
   *      这里由调用方通过 `supplement` 传入（见 onTurnEnd 的轮换分支）。
   *
   * 保留 `identity` / `handoff` 参数仅为兼容既有调用方与测试桩，默认丢弃；
   * 传 `includeIdentity: true` / `includeHandoff: true` 可显式恢复（排障用）。
   */
  function dispatchText({
    instructionText, firstRound, supplement = '', handoff = '', identity = '',
    collab = '', collabReadHint = '', includeIdentity = false, includeHandoff = false,
  }) {
    // v0.4.40：默认丢弃身份段与交接段（用户明确要求「直接发固定指令就可以」）。
    const identityOut = includeIdentity ? identity : ''
    const handoffOut = includeHandoff ? handoff : ''
    const full = buildExecution({
      instructionText, supplement, handoff: handoffOut, identity: identityOut, collab, collabReadHint,
    })
    if (systemMode !== 'system' || firstRound) return { text: full, mode: 'user-full' }
    /* v0.4.39（用户第 29 轮②③）：纯「继续」当没有 supplement 时；
     * 有 supplement（纠偏/计划校准/协同摘要/阅读指示）才组装
     * 「继续\n## 本轮补充\n- <supplement>」+ 动态段，注入成功后 supplement 清空，
     * 下一轮自动回到纯「继续」——正是用户要求的「需要时补一次，然后恢复继续」。
     * 注意前缀要带换行：buildExecution 对 supplement 直接拼 `- …`，无换行会粘成「继续- …」。 */
    const hasDynamic = Boolean(supplement || collab || collabReadHint)
    if (!hasDynamic) return { text: SHORT_TRIGGER_BODY, mode: 'system-short' }
    const short = buildExecution({
      instructionText: SHORT_TRIGGER_BODY + '\n',
      supplement, handoff: handoffOut, identity: identityOut, collab, collabReadHint,
    })
    return { text: short, mode: 'system-short' }
  }

  function runtimeStore(entry) {
    if (!runtimeStores.has(entry.id)) runtimeStores.set(entry.id, createRuntimeStore(cfg, entry.id, { clock, log }))
    return runtimeStores.get(entry.id)
  }
  function runtimeOf(entry) { return runtimeStore(entry).load() }
  async function persist(entry) { runtimeStore(entry).save() }
  const errorRetry = createErrorRetry({ clock, persist, logEvent, log })
  const taskFallback = createTaskFallback({ host, clock, persist, logEvent, log, scheduleNow: errorRetry.scheduleNow })
  const emptyReply = createEmptyReply({ errorRetry, toHuman, taskFallback, clock, logEvent, log }) // 空回答先试换备选（T-79 后补）
  const collabRing = createCollabToken({ registry, runtimeOf, peerOf, persist, logEvent, clock, takeCollabToken, handoffToPeer, dispatchPeer })
  const instantAdvice = createInstantAdvice({ host, cfg, clock, persist, logEvent, log })
  const turnWatch = createTurnWatch({ host, clock, persist, logEvent, log, emit, isBound: (sid) => Boolean(findBySession(sid)) })
  function logEvent(entry, kind, data = {}) {
    // 2026-12-01：日志轮转淘汰的旧份移进**当前项目自己的 .trash**（严禁真实删除）。
    appendLog(registry.logFile(entry), { entryId: entry.id, kind, ...data }, { trashDir: projectTrashDirOf(entry) })
    if (kind === 'injected') scheduleRoundSync(registry.logFile(entry), log) // T-88：新一轮开始，补记上一轮的摘要
  }

  // v0.4.18：阻塞点记录——凡「停下等人工 / 异常结束 / 静默停摆」都写一条独立的 blocking 日志，
  // 便于在运行日志里检索「阻塞点」并对齐固定指令里要求模型明文说明阻塞点的纪律。
  // v0.4.20（用户 2026-11-11 指令②）：阻塞详情全部中文可读——
  //  · phase 存中文阶段名；· 内部字段（updateKey / notified 等）不直接外泄，
  //    统一翻译成「详细说明」；· 原 text 保留但补一句「人话」详情。
  const PHASE_ZH = {
    idle: '空闲（未开始）', running: '运行中', execution_injected: '已注入指令·执行中',
    waiting_human: '等待人工处理', paused: '已暂停', stopped: '已停止',
    done: '任务已完成', failed: '异常失败', stalled: '空转停摆',
  }
  const BLOCK_REASON_ZH = {
    to_human: '任务链已停下，等待人工处理（需人工确认方案 / 授权 / 提供环境或凭据）',
    block_auto_pause: '进度文档出现「## 阻塞点」（唯一待办需人工/外部处理），插件自动暂停任务链',
    /* v0.4.97（docs/19 T-64）：计划里还有不依赖被卡任务的工作 → 只登记不暂停。 */
    block_continue: '进度文档出现「## 阻塞点」，计划里还有不依赖它的任务，任务链继续',
    turn_abnormal: '对话轮异常结束（未完成一轮），任务链暂停等待人工检查',
    silent_stall: '静默停摆告警：长时间没有新进展，但任务链未切断（仅提示）',
    queue_hold: '排队等待告警：有未完成的人工排队指令，自动派发暂缓（仅提示）',
    notify_failed: '通知发送失败（飞书 / DSH 提醒不可用），已记录但不阻塞任务',
    /* v0.4.132：这条以前掉进兜底文案「阻塞原因：human_request_notify_failed」，
     * 让人以为是新故障。实际语义是「人工请求已经建好、任务照常在等人，
     * 只是通知没送出去」——人不看面板就不知道它在等。
     * v0.4.139：飞书默认关闭、没配凭据静默跳过（v0.4.133/134）之后，这条只会由
     * 真失败触发（飞书配了却发不出去、或 DSH 提问卡没送达），文案改成如实描述，
     * 免得再被当成「飞书没配」这类无害情况。 */
    human_request_notify_failed: '人工请求已登记、任务照常在等人，但通知真的没送出去（飞书已配置却发送失败，或 DSH 提问卡没送达）——请直接看面板',
    human_timeout: '人工超时未响应，任务仍在等待中',
    gate_blocked: '权限审批被阻塞（代答未接管或转人工），任务暂停',
  }
  function blockingDetailText(reason, detail) {
    const parts = []
    parts.push(BLOCK_REASON_ZH[String(reason)] || ('阻塞原因：' + (reason || '未标注')))
    if (detail && detail.text) parts.push('具体情况：' + String(detail.text))
    if (detail && detail.rootCause) parts.push('根因：' + String(detail.rootCause).slice(0, 200))
    if (detail && detail.notified === true) parts.push('已通过通知渠道（飞书 / 内置提醒）告知人工')
    else if (detail && detail.notified === false) parts.push('尚未通知人工')
    if (detail && detail.updateKey) parts.push('去重标识：同一问题的提醒已合并，不会重复打扰')
    if (detail && detail.round != null) parts.push('发生在第 ' + detail.round + ' 轮')
    return parts.join('；')
  }
  function logBlock(entry, reason, detail = {}) {
    try {
      const rt = runtimeOf(entry)
      // 只写「人话」字段；updateKey / notified 等内部键不进入日志体（界面不再出现看不懂的 key）。
      const { updateKey, notified, text, ...rest } = detail || {}
      appendLog(registry.logFile(entry), {
        entryId: entry.id, kind: 'blocking', at: new Date().toISOString(),
        reason,
        reasonText: BLOCK_REASON_ZH[String(reason)] || ('阻塞原因：' + (reason || '未标注')),
        phase: rt.phase, phaseText: PHASE_ZH[String(rt.phase || '')] || String(rt.phase || ''),
        round: rt.round,
        text: String(text || ''),
        detailText: blockingDetailText(reason, { text, notified, updateKey, round: rt.round, ...rest }),
        notified: Boolean(notified),
        ...rest,
      }, { trashDir: projectTrashDirOf(entry) })
    } catch {}
  }
  /**
   * v0.4.53（缺陷修复）：判断 gate 拒绝是否为「终止性」——即不会随时间自行恢复。
   *
   * 终止性（重试无意义，必须清 pending 并交人工）：
   *   - 轮次上限、phase 终态、dispatch.mode=manual（串行协同没令牌不在此列：T-93 起交 collab-token.js 判断是等还是接过令牌）；
   * 非终止（可等）：agent.status 忙、cooldown、每小时限流、in-flight、no doc delta、runStatus=paused。
   *
   * 旧实现不分类：终止性拒绝也留着 pendingPrompt，tick 每轮补投→每轮失败→静默空转不告警。
   */
  function isTerminalGateReason(reason) {
    const s = String(reason || '')
    return /轮次上限/.test(s)
      || /^phase=/.test(s)
      || /dispatch\.mode=manual/.test(s)
  }

  /** 插件自己的节流（冷却、每小时上限）：到点自动放行，等待期间不算停摆。 */
  function isThrottleGateReason(reason) {
    return /^cooldown |^每小时上限/.test(String(reason || ''))
  }

  function resolved(entry) { return registry.readConfig(entry) }

  /**
   * 当前项目自己的回收目录 <entry.projectDir>/.trash（2026-12-01：移除全局回收站后，
   * 插件内部旧文件也移到这里——日志轮转淘汰的 .3、计划重建覆盖的旧文档）。
   * 与任务模型用的项目回收站是同一处；目录不存在时 moveToTrash 会自建。
   */
  function projectTrashDirOf(entry) {
    const roots = projectTrashRootsOf(entry)
    if (!roots.length) return ''
    const dir = path.join(roots[0], PROJECT_TRASH_DIR_NAME)
    /* 建目录时补 README 标记（幂等）：moveToTrash 自建的 .trash 若没有 README，
     * rotateProjectTrash 会 skipped 且 UI 假成功——日志/旧文档将永不归档（独立审计 BUG-1）。 */
    try {
      fs.mkdirSync(dir, { recursive: true })
      const readme = path.join(dir, 'README.txt')
      if (!fs.existsSync(readme)) fs.writeFileSync(readme, PROJECT_TRASH_README, 'utf8')
    } catch {}
    return dir
  }

  // v0.4.19p（结构整理）：协同「文档层」6 个函数迁往 collab-service.js（工厂 + 服务闭包）。
  // 函数签名/行为/日志逐字节不变；调度层（dispatchPeer / handoffToPeer / collabStatus）仍在本文件。
  const collabService = createCollabService({
    resolved,
    readDoc,
    persist: (entry) => persist(entry),
    logEvent,
    clock,
    iso,
    log,
    teamNameOf,
    peerOf,
    stateDir: cfg.stateDir, // 2026-12-01：协同集群锁放 stateDir（覆盖取号→写→广播整个事务）
  })
  const {
    collabOf, collabReadHintOf, syncCollabFromProgress, migrateCollab,
    baselineCollabDoc, scanCollabAtTurnEnd,
  } = collabService

  /** 动态比对前缀指纹：配置可在运行时被界面改写，不能只靠启动时 hydrate 的快照。 */
  function prefixDrift(r, runtime) {
    return Boolean(r.ok && runtime.prefixFingerprint && r.prefixFingerprint !== runtime.prefixFingerprint)
  }
  function ensureFrozen(entry, runtime, r) {
    if (!runtime.needsRebind && !prefixDrift(r, runtime)) return false
    if (!runtime.needsRebind) {
      runtime.needsRebind = true
      runtime.lastError = '固定指令/文档已变更，需确认 CACHE-MISS 后重建前缀'
      runtimeStores.get(entry.id).save()
    }
    return true
  }

  /**
   * v0.4.41：任务完成进度百分比（用户反馈⑤）。
   *
   * 口径（按可靠性优先级，取第一个可用）：
   *  ① **编号进度**（最准）：从方案文档里解析计划编号区间（如 R2-39～R2-365、H-1～H-4），
   *     再从进度文档里统计已完成编号（出现 `DONE`/`已完成`+编号、或节标题含编号），
   *     百分比 = 已完成数 / 计划总数。方案或进度任一更新，下次读取即重算。
   *  ② **轮次进度**（回落）：已派发轮次 / maxRoundsPerTask。适合没有编号体系的任务。
   *  ③ 都没有 → 0。
   * 只读文档，不写任何文件；异常一律回落，绝不让 status 抛错。
   */
  function progressOf(entry, runtime) {
    const out = { pct: 0, basis: '', done: 0, total: 0, label: '' }
    try {
      const r = resolved(entry)
      if (!r.ok) return out
      const solPath = r.documents.solutionPath || ''
      const progPath = r.documents.progressPath || ''
      let solText = ''
      let progText = ''
      try { if (solPath && fs.existsSync(solPath)) solText = fs.readFileSync(solPath, 'utf8') } catch {}
      try { if (progPath && fs.existsSync(progPath)) progText = fs.readFileSync(progPath, 'utf8') } catch {}
      // v0.4.88（批次 D3）：编号/轮次启发式主体已抽到 pure/progress-heuristic.js
      //（零依赖纯函数，node:test 覆盖）；这里只保留文件读取 + 配置解析，行为逐字不变。
      const cap = Number(r.config.dispatch.maxRoundsPerTask || 0)
      const used = Number(runtime.round || 0)
      return computeProgress(solText, progText, used, cap)
    } catch {}
    return out
  }

  function entryById(id) { return registry.get(id) }
  function allEntries() { return registry.list().filter(e => e.enabled !== false) }

  /**
   * v0.4.16（按用户澄清重定义）：团队身份 = **插件配置页里设置的任务名称**（条目 displayName）。
   *
   * 用户澄清原话：「团队名称就是插件标签页中设置的任务名称」
   * —— 不是 DSH 会话标题，就是本插件登记条目时填的「显示名 / 任务名」。
   * 因此不需要再探测会话标题（host.titleOf 已不再作为身份来源，保留但不使用）。
   *
   * 取值：displayName → entryId（兜底，永不空）。
   */
  function teamIdentityOf(entry, runtime) {
    const sid = runtime && runtime.sessionId ? String(runtime.sessionId) : ''
    const displayName = String(entry?.displayName || '').trim()
    if (displayName) {
      return {
        name: displayName,
        source: 'entry-displayName',
        sourceText: '插件里设置的任务名称',
        entryId: entry.id, displayName, sessionId: sid,
      }
    }
    return {
      name: String(entry?.id || ''),
      source: 'entry-id',
      sourceText: '条目 ID（未命名任务）',
      entryId: entry?.id || '', displayName: '', sessionId: sid,
    }
  }

  /** 取团队名（字符串）——协同写入、提出方标注、分派比较都用它。 */
  function teamNameOf(entry, runtime) { return teamIdentityOf(entry, runtime).name }

  function findBySession(sessionId) {
    if (!sessionId) return null
    for (const entry of registry.list()) {
      if (runtimeOf(entry).sessionId === String(sessionId)) return entry
    }
    return null
  }

  /** 会话的工作目录；宿主不暴露时返回空串，调用方按「无法判断」处理、不拦截。 */
  function sessionCwdOf(sessionId) {
    const sid = String(sessionId || '')
    if (!sid) return ''
    try {
      const agent = typeof host.getAgent === 'function' ? host.getAgent(sid) : null
      const s = agent && agent.session
      const cwd = String((s && (s.cwd || (s.header && s.header.cwd))) || (agent && agent.cwd) || '')
      if (cwd) return cwd
    } catch {}
    try {
      const hit = (listSessions().liveSessions || []).find(x => x.sessionId === sid)
      return String((hit && hit.cwd) || '')
    } catch { return '' }
  }

  /**
   * 水位是 (contentHash, contentLength)，不把全文塞进 runtime.json。当前文档前缀的哈希对得上
   * 才是纯追加；对不上时用内存里按哈希留存的旧全文，重启后没有旧全文则返回 content=null。
   */
  const baselineContents = new Map()
  function rememberBaseline(doc) {
    baselineContents.delete(doc.hash)
    baselineContents.set(doc.hash, String(doc.content || ''))
    while (baselineContents.size > 16) baselineContents.delete(baselineContents.keys().next().value)
  }
  function previousOf(runtime, doc) {
    const hash = runtime.contentHash || ''
    const prefix = String(doc.content || '').slice(0, Number(runtime.contentLength || 0))
    if (!hash || hashText(prefix) === hash) return { content: prefix, hash }
    const remembered = baselineContents.get(hash)
    return { content: typeof remembered === 'string' ? remembered : null, hash }
  }
  function setWaterline(runtime, doc) {
    rememberBaseline(doc)
    runtime.contentHash = doc.hash
    runtime.contentLength = String(doc.content || '').length
  }
  function waterlineOf(doc) {
    rememberBaseline(doc)
    return { hash: doc.hash, length: String(doc.content || '').length }
  }
  function consumeWaterline(runtime, waterline) {
    if (!waterline) return
    runtime.contentHash = waterline.hash
    runtime.contentLength = waterline.length
  }

  /**
   * 重启恢复：把当前文档全量设为水位基线；离线期间有变化只对齐、不派发。
   * 前缀指纹变化 → 标 needsRebind，必须人工确认 CACHE-MISS，绝不自动换前缀。
   */
  function hydrate() {
    for (const entry of registry.list()) {
      const r = resolved(entry)
      const runtime = runtimeOf(entry)
      if (r.ok) {
        const doc = readDoc(r.documents.progressPath)
        if (doc.exists) {
          /* v0.4.159（2026-12-13 串任务 bug）：从未真正开工过的任务，
           * 不能继承共享进度文档（同项目其他任务共用 docs/进度.md）的全文长度/
           * 哈希作为自己的水位——否则面板显示别人的「进度水位 44200 字」。
           * 真正的水位基线在 start 分支（act === 'start'）建立，这里跳过即可。
           * 同时主动清掉旧版本已经落盘的脏水位，让存量新任务也能自愈。 */
          if (!hasTaskStarted(runtime)) {
            if (runtime.contentHash || Number(runtime.contentLength || 0) > 0) {
              runtime.contentHash = ''
              runtime.contentLength = 0
              log(`[engine] hydrate ${entry.id}: 从未开工，清除继承来的脏水位`)
            }
          } else {
            if (runtime.contentHash && runtime.contentHash !== doc.hash) {
              runtime.lastNote = '离线期间进度文档变化，水位已对齐（不自动派发）'
              log(`[engine] hydrate ${entry.id}: 离线变更，只对齐水位`)
            }
            setWaterline(runtime, doc)
          }
        }
        if (!runtime.prefixFingerprint) runtime.prefixFingerprint = r.prefixFingerprint
        else if (runtime.prefixFingerprint !== r.prefixFingerprint) runtime.needsRebind = true
      } else {
        runtime.lastError = r.errors?.join(' | ') || '配置无效'
      }
      // v0.4.19v（历史绑定迁移）：重启前的旧进程建的绑定没有 boundManually 标记，
      // 4.19t 的「禁止自动解绑」闸门对它们不生效（仍可能被异常/轮换改绑到别的会话）。
      // 启动时对「已有 sessionId 且无标记」的条目补齐：等同人工绑定，享受同等保护。
      // 只做一次（幂等）；手动解绑会显式清为 false，之后 hydrate 不会再补回去。
      if (String(runtime.sessionId || '').trim() && runtime.boundManually !== false
        && runtime.boundManually !== true) {
        runtime.boundManually = true
        runtime.boundManuallyMigratedAt = iso(clock)
        log(`[engine] hydrate ${entry.id}: 历史绑定补 boundManually=true（4.19v 迁移）`)
      }
      // v0.4.19f（用户需求）：重启 DSH 后不自动续跑——running → paused，
      // 界面主按钮显示「继续」，用户点「继续」才恢复派发并顺带解除 waiting_human。
      // stopped / paused / done 等状态原样保留；只在启动这一刻做一次，不改历史状态机。
      if (String(runtime.runStatus || 'stopped') === 'running') {
        markPaused(runtime, 'auto', '重启后已自动暂停：点「继续」恢复派发（若处于等待人工也会一并解除）', iso(clock))
        logEvent(entry, 'run-control', { action: 'restart-pause', from: 'running', to: 'paused' })
        log(`[engine] hydrate ${entry.id}: 重启自动暂停 running → paused`)
      }
      // v0.4.41（2026-11-12 排查「20 轮换绑是否丢计划校准」时发现）：纠偏/计划校准是
      // 异步 fire-and-forget（onTurnEnd ⑦/⑦b 先置 InFlight='yes'，LLM 回来后 .then/.catch
      // 复位）。若 LLM 在飞期间进程重启/插件重载，旧进程的回调永远不会再执行，
      // InFlight 永久卡 'yes' → 「!== 'yes'」判定恒 false → 纠偏与计划校准从此静默停摆。
      // 重启后不可能有真正的在飞回调（旧进程对象已销毁），这里无条件复位，幂等安全。
      if (String(runtime.correctionInFlight || '') === 'yes') {
        runtime.correctionInFlight = ''
        log(`[engine] hydrate ${entry.id}: 复位重启残留的 correctionInFlight（防止纠偏永久停摆）`)
      }
      if (String(runtime.planCalibrationInFlight || '') === 'yes') {
        runtime.planCalibrationInFlight = ''
        log(`[engine] hydrate ${entry.id}: 复位重启残留的 planCalibrationInFlight（防止计划校准永久停摆）`)
      }
      if (Number(runtime.pauseDrainRound) > 0) runtime.pauseDrainRound = 0 // T-89：重启前在跑的那一轮收不到结束事件了，人工暂停的代答直接交还 DSH
      runtimeStores.get(entry.id).save()
    }
  }

  /** 实际注入。dryRun 下只记录、不注入、不推进、不消费水位。 */
  /** T-100：会话没加载、派发被拒时提醒；同一会话在插件这次启动里只提醒一次。 */
  async function remindSessionNotLoaded(entry, runtime, texts) {
    const key = sessionNotLoadedKey(runtime.sessionId, bootedAt)
    if (remindedNotLoaded.has(key)) return
    remindedNotLoaded.add(key)
    await emit(entry, runtime, { kind: 'error', text: texts.text, question: texts.question, updateKey: key })
    logEvent(entry, 'session-not-loaded', { failures: runtime.injectFailures, round: runtime.round })
  }

  async function inject(entry, runtime, text, nextPhase, meta = {}) {
    const stamp = iso(clock)
    const d = resolved(entry).config?.dispatch || {}
    if (cfg.dryRun === true || d.dryRun === true || runtime.dryRun === true) {
      runtime.dryRunLog = [...(runtime.dryRunLog || []), {
        at: stamp, round: Number(runtime.round || 0) + 1, phase: nextPhase,
        bytes: Buffer.byteLength(text, 'utf8'), sha: hashText(text), note: meta.note || '',
      }].slice(-50)
      runtime.lastWouldInjectAt = stamp
      await persist(entry)
      logEvent(entry, 'would-inject', { round: runtime.round + 1, phase: nextPhase, sha: hashText(text) })
      log(`[engine][dry-run] ${entry.id} phase=${nextPhase} bytes=${Buffer.byteLength(text, 'utf8')}`)
      return { ok: true, dryRun: true }
    }

    /* v0.4.93（T-26）：未绑定会话直接拒绝，不往空会话派发。
     * 旧实现从 runControl 到 inject 全程没人检查 runtime.sessionId：
     * guard.check 里 host.statusOf('') 返回 undefined → 闸门当成「空闲」放行 →
     * 一直走到 host.followup('') 才失败，报错信息看不出真正原因是「没绑定会话」
     * （用户看到的是「注入失败」这类模糊说法）。
     * 这里是最兜底的一层：inject 有 7 个调用方（首轮、轮末派发、手动派发、换绑、
     * 协同对端…），在入口判一次就全覆盖，不必逐个调用方补。
     * 位置放在 dryRun 之后：试运行只记录不注入，不需要真会话，不该被本检查拦掉。 */
    if (!String(runtime.sessionId || '').trim()) {
      runtime.lastError = '未绑定会话，无法派发'
      try { await persist(entry) } catch {}
      logEvent(entry, 'inject-skipped', { reason: 'unbound-session', phase: String(nextPhase || '') })
      return { ok: false, reason: '未绑定会话' }
    }

    // v0.4.82（批次 A）：sourceKindMode 由全局配置决定注入消息的 source（owned=task-pilot / legacy=user）。
    const result = host.followup(runtime.sessionId, text, { sourceKindMode: cfg.sourceKindMode })
    if (!result.ok) {
      // v0.4.19o：孤儿会话自动换绑（opt-in：session.autoRebindOrphan，默认关）。
      // 精确信号 = 宿主明确报 session not live（会话不存活），而非任何注入失败。
      // 防跷跷板：60 秒冷却 + 连续 3 次上限（成功注入后清零）；倾向转人工而非死循环建会话。
      const orphanOn = isSessionNotLive(result.reason)
        && resolved(entry).config?.session?.autoRebindOrphan === true
        && !TERMINAL_PHASES.has(runtime.phase)
      // T-100：没开孤儿换绑时，会话没加载就提醒去 DSH 点开；开了的由换绑自己处理、自己报错。
      const notLoaded = isSessionNotLive(result.reason) && !orphanOn
        ? sessionNotLoadedTexts({ displayName: entry.displayName, bootClock: clockText(bootedAt) }) : null
      if (orphanOn) {
        const nowMs = Number(clock())
        const lastAt = Date.parse(runtime.orphanRebindAt || '') || 0
        const count = Number(runtime.orphanRebindCount || 0)
        if (nowMs - lastAt < 60_000) {
          runtime.lastError = '孤儿会话换绑冷却中（60 秒内不重复建会话）'
          log(`[engine] ${entry.id} 孤儿换绑冷却中，留 pending 待人工或下轮重试`)
        } else if (count >= 3) {
          runtime.lastError = '孤儿会话连续换绑 3 次仍失败，已停止自动换绑（请人工检查 DSH 会话）'
          log(`[engine] ${entry.id} 孤儿换绑连续 3 次失败，停止自动换绑`)
        } else {
          const rOrphan = resolved(entry)
          const previousSid = String(runtime.sessionId || '')
          const rebound = await createAndRotate(entry.id, {
            cwd: rOrphan.config.projectDir || entry.projectDir || '', resumeFirst: false,
          })
          if (rebound.ok) {
            const newRt = runtimeOf(entry)
            logEvent(entry, 'orphan-rebind', { from: previousSid, to: rebound.sessionId || '', attempt: count + 1 })
            newRt.orphanRebindAt = iso(clock)
            newRt.orphanRebindCount = 0
            await persist(entry)
            log(`[engine] ${entry.id} 孤儿会话已换绑 ${previousSid} → ${rebound.sessionId}（第 ${count + 1} 次）`)
            // createAndRotate → startEntry(autoStart) 已在新会话注入首轮固定指令（gate 延迟时留
            // pending 待 tick 补投）。这里不再重复注入，避免同一指令双发。
            const dispatched = rebound.bound?.dispatched === true
            return { ok: true, via: 'orphan-rebind', orphanRebound: true, dispatched, sessionId: rebound.sessionId || '' }
          }
          /* 2026-12-01（独立审计 B2）：失败也要递增计数并写冷却时间戳——
           * 此前 count 从未 ++、lastAt 只在成功时写，导致「连续 3 次上限」是死代码、
           * 失败无冷却，每轮 inject 失败都新建一个会话（会话泄漏）。 */
          runtime.orphanRebindCount = count + 1
          runtime.orphanRebindAt = iso(clock)
          runtime.lastError = `孤儿会话自动换绑失败（第 ${count + 1}/3 次）：${rebound.reason || ''}`
          log(`[engine] ${entry.id} 孤儿换绑失败（第 ${count + 1}/3 次）: ${rebound.reason || ''}`)
        }
      }
      // v0.4.19o：孤儿换绑专属错误信息（冷却/上限/建会话失败）优先于通用失败原因，
      // 让界面与日志能区分「会话死了已自动处理」与「普通注入失败」。
      if (notLoaded) runtime.lastError = notLoaded.lastError
      else if (!String(runtime.lastError || '')) runtime.lastError = result.reason || 'inject failed'
      runtime.pendingPrompt = text
      runtime.pendingPhase = nextPhase
      runtime.pendingNote = meta.note || ''
      if (meta.doc) runtime.pendingWaterline = waterlineOf(meta.doc)
      runtime.injectFailures = Number(runtime.injectFailures || 0) + 1
      if (notLoaded) await remindSessionNotLoaded(entry, runtime, notLoaded)
      // v0.4.19y：注入失败风暴治理。
      // 事故（2026-11-09 15:52）：resume 后绑定会话已死，tick 每 5s 重试注入；
      // 原 updateKey=inject-fail-N 随计数递增每次都是「新键」→ 永久键去重失效，
      // 6 分 20 秒连发 77 条飞书 error。三件套修复：
      //  ① 仅第 3 次失败发首条提醒，updateKey 固定为会话级（同会话重复失败被去重）；
      //  ② 达到 injectStormPauseLimit（默认 10 次 ≈ 50 秒）自动暂停派发，只发一条暂停通知；
      //  ③ 暂停后 tick 不再注入，风暴根断；人工检查会话后点「继续」恢复。
      const stormLimit = Math.max(3, Number(d.injectStormPauseLimit ?? 10))
      const storm = injectStormAction(runtime.injectFailures, stormLimit, String(runtime.runStatus || 'running'))
      if (storm === 'notify' && !notLoaded) {
        await emit(entry, runtime, {
          kind: 'error',
          text: `连续 3 次注入失败：${runtime.lastError}`,
          question: `项目 ${entry.displayName} 派发持续失败（绑定会话可能已失效），累计 ${stormLimit} 次将自动暂停。`,
          updateKey: `inject-fail-${runtime.sessionId}`,
        })
      } else if (storm === 'pause-notify') {
        markPaused(runtime, 'auto', `连续 ${runtime.injectFailures} 次注入失败已自动暂停（${notLoaded ? notLoaded.pauseWhy : '绑定会话可能已失效'}），${notLoaded ? '点开后' : '请检查会话后'}点「继续」`, stamp)
        await emit(entry, runtime, {
          kind: 'error',
          text: `连续 ${runtime.injectFailures} 次注入失败，已自动暂停派发：${runtime.lastError}`,
          question: notLoaded ? notLoaded.pauseQuestion : `项目 ${entry.displayName} 因注入持续失败自动暂停，请检查绑定会话后点「继续」。`,
          updateKey: `inject-fail-autopause-${runtime.sessionId}`,
        })
        logEvent(entry, 'inject-storm-autopause', { failures: runtime.injectFailures, reason: runtime.lastError, round: runtime.round })
      }
      await persist(entry)
      log(`[engine] 注入失败 ${entry.id}: ${runtime.lastError}（水位未消费，下轮重试；累计 ${runtime.injectFailures} 次，动作=${storm}）`)
      return { ok: false, reason: runtime.lastError }
    }

    consumeWaterline(runtime, meta.doc ? waterlineOf(meta.doc) : runtime.pendingWaterline)
    runtime.pendingWaterline = null
    runtime.lastDeferReason = ''
    guard.recordWake(runtime)
    /* v0.4.85（批次 C1 · 输出上限自动续写）：meta.countRound=false 的续写注入**不计正式轮次**
     * —— round/index/sessionRound 不推进、空转计数不清（本轮没有实质进展）、phase 不变；
     * 只更新 lastInjectedAt/Sha 供诊断。计划 §3-C1：「本轮不 +1 round/index、不计正式轮次」。 */
    if (meta.countRound === false) {
      runtime.lastInjectedAt = stamp
      runtime.lastError = ''
      runtime.injectFailures = 0
      runtime.lastInjectedSha = hashText(text)
      await persist(entry)
      logEvent(entry, 'injected-continuation', { round: runtime.round, phase: nextPhase, via: result.via, sha: runtime.lastInjectedSha })
      log(`[engine] 已注入续写 ${entry.id}（不计轮次，round 仍=${runtime.round}）via=${result.via}`)
      return { ok: true, via: result.via, continuation: true }
    }
    runtime.index = Number(runtime.index || 0) + 1
    runtime.round = Number(runtime.round || 0) + 1
    runtime.sessionRound = Number(runtime.sessionRound || 0) + 1
    runtime.phase = nextPhase
    runtime.lastInjectedAt = stamp
    runtime.roundStartedAt = stamp // E-1：代码实况的「这段时间」从这里算起（续写注入不动它）
    runtime.lastError = ''
    runtime.injectFailures = 0
    runtime.pendingPrompt = ''
    runtime.pendingPhase = ''
    runtime.pendingNote = ''
    if (meta.keepEmptyRounds !== true) runtime.emptyRounds = 0 // T-84：探活、空轮送达建议不算有进展，连续空轮接着计
    runtime.lastInjectedSha = hashText(text)
    await persist(entry)
    logEvent(entry, 'injected', { round: runtime.round, phase: nextPhase, via: result.via, sha: runtime.lastInjectedSha, ...injectedExtra(meta) })
    log(`[engine] 已注入 ${entry.id} round=${runtime.round} via=${result.via}`)
    return { ok: true, via: result.via }
  }

  /** 通知 + 去重记录落盘（engine 统一管 runtime，notifier 不直接改 phase）。 */
  async function emit(entry, runtime, payload) {
    const r = await notifier.notify({ entry, runtime, ...payload })
    if (Array.isArray(r.records) && r.records.length) {
      runtime.notifyHistory = [...(runtime.notifyHistory || []), ...r.records].slice(-200)
      if (r.sent) {
        runtime.humanRequestsNotified = [...(runtime.humanRequestsNotified || []), r.records[0].textKey].slice(-100)
      }
      await persist(entry)
    }
    logEvent(entry, 'notify', { kind: payload.kind, sent: r.sent, reason: r.reason || '', dsh: r.dsh ? (r.dsh.ok ? 'ok' : String(r.dsh.reason || '')) : '' })
    return r
  }

  /**
   * v0.4.19s（用户指令②）：人工要求的「汇总分析反馈」——把当前任务的运行全貌
   * 汇总成一条飞书消息。材料全部取自插件自己的运行时/日志/文档；T-95 起接了分析器就由复审模型据此写分析，没写成照发模板。
   * summary 事件免订阅且强制发飞书（不弹 DSH 窗），每次点击都发（不去重）。
   */
  async function composeSummary(entryId, opts = {}) {
    const entry = entryById(entryId)
    if (!entry) return { ok: false, reason: 'entry not found' }
    const runtime = runtimeOf(entry)
    const r = resolved(entry)
    /* v0.4.93（T-28）：配置读取/重建失败时**先判 r.ok 再碰 r.documents**。
     * readConfig 失败只返回 { ok:false, errors }，没有 documents（registry.js 436/438 行），
     * 旧实现直接读 r.documents.progressPath → TypeError，汇总接口从「给出原因」退化成抛异常
     * （调用方看到的是 500 或未捕获错误，看不出真正原因是配置坏了）。
     * 写法与其它入口一致（manualDispatch / startEntry / rebind 等都用这一句）。 */
    if (!r.ok) return { ok: false, reason: `配置无效: ${(r.errors || []).join(' | ')}` }
    const doc = readDoc(r.documents.progressPath)
    // tailLines 返回 string[]（progress.js:150），需 join 后再送去重换行。
    const tail = tailLines(doc.content || '', 12).join('\n').replace(/\r/g, '')
    const notify = (runtime.notifyHistory || []).slice(-5)
      .map(h => `${String(h.at || '').slice(0, 16).replace('T', ' ')} ${h.kind}${h.feishuOk ? ' ✓已送达' : ''}`)
    const lines = [
      `【任务汇总分析反馈】${entry.displayName}（${entry.id}）`,
      `生成时间：${iso(clock)}`,
      '',
      `运行态：phase=${runtime.phase || 'idle'} / runStatus=${runtime.runStatus || 'stopped'} / round=${runtime.round || 0} / 会话轮次=${runtime.sessionRound || 0}`,
      `绑定会话：${runtime.sessionId ? String(runtime.sessionId).slice(-12) + '…' : '未绑定'}${runtime.boundManually ? '（人工绑定，禁止自动解绑）' : ''}`,
      `缓冲前缀：${runtime.needsRebind ? 'needsRebind=true（待重建）' : '稳定'}；最近注入 sha=${String(runtime.lastInjectedSha || '').slice(0, 12) || '—'}`,
      /* v0.4.37（用户第 22 轮反馈②「读上下文长度」）：只读回显占用率。
       * 只读不改：压缩仍由宿主 compaction-basic 按 thresholdRatio=0.8 自己决定，
       * 插件插手压缩会改写前缀 → KV-cache 全 miss（docs/09 已记录该代价）。 */
      (() => {
        try {
          const cp = host.contextPressureOf ? host.contextPressureOf(runtime.sessionId) : null
          if (!cp || !cp.ok) return `上下文占用：不可读（${cp ? cp.reason : '宿主不支持'}）`
          const pct = cp.ratio === null ? '—' : (cp.ratio * 100).toFixed(1) + '%'
          return `上下文占用：${cp.pressureTokens ?? '—'} / ${cp.contextWindow ?? '—'} tokens（${pct}）`
        } catch (e) { return `上下文占用：读取失败（${String(e && e.message || e)}）` }
      })(),
      `最近错误：${runtime.lastError || '无'}；备注：${runtime.lastNote || '无'}`,
      `下一步建议：${runtime.nextSuggestion || '（进度文档暂无）'}`,
      ...windowSummaryOf(registry.logFile(entry), { hours: opts.hours, configured: r.config.notify?.summaryHours }), // T-91 最近 N 小时（docs/44）
      '',
      `最近通知（${notify.length}）：`,
      ...(notify.length ? notify : ['（无）']),
      '',
      `进度文档末尾（${r.documents.progressPath.split(/[\\/]/).pop()}）：`,
      tail || '（空）',
    ]
    const sum = summaryAnalyst ? await summaryAnalyst.compose({ entry, runtime, lines, resolved: r }) : { text: lines.join('\n') } // T-95（docs/48）
    /* v0.4.121（审计轻微）：汇总模型用量 recordModelUsage 只改 runtime 内存（usage-ledger 注释：
     * 「落盘由调用方随后 persist」）。面板查询 / 飞书模板等纯读取路径此后不会再 persist，
     * 最后一笔 summary 用量重启即丢。汇总是人工触发的低频动作，这里兜底落盘一次。 */
    await persist(entry).catch(() => {})
    return { ok: true, entry, runtime, text: sum.text, lines: lines.length, analysis: sum.analysis || null }
  }

  /** T-92（docs/52）：飞书群里「汇总 N 小时」只取 composeSummary 的正文、回复到原消息下；面板按钮仍走这里发通知。 */
  async function emitSummary(entryId, opts = {}) {
    const c = await composeSummary(entryId, opts)
    if (!c.ok) return c
    const result = await emit(c.entry, c.runtime, { kind: 'summary', text: c.text, updateKey: `summary-${Date.now()}` })
    return { ok: true, sent: result.sent, reason: result.reason, lines: c.lines, analysis: c.analysis }
  }

  /** request：模型在进度文档里请求人工协助时的原文 { text, context }，人工裁决只认这一种等待；
   * 文档丢失、链路异常等其它原因转人工时为 null。 */
  async function toHuman(entry, runtime, text, question, updateKey = '', request = null) {
    const r = await emit(entry, runtime, { kind: 'human_request', text, question, updateKey })
    runtime.phase = 'waiting_human'
    runtime.pauseDrainRound = 0 // T-89：等人工时代答交还人工，人工暂停记着的那一轮不再算
    runtime.humanSince = iso(clock)
    runtime.humanRequest = {
      text: String(text || '').slice(0, 400),
      kind: 'other',
      ...(request || {}),
      round: runtime.round,
      at: runtime.humanSince,
    }
    runtime.pendingPrompt = ''
    runtime.pendingWaterline = null
    // v0.4.19 修复：若「请求人工」的通知发送失败（如未配置飞书/无可用渠道），
    // 任务会卡在 waiting_human 且无任何可见提示。这里把失败原因写进 runStatusNote
    // 并记一条 blocking 日志，让用户在界面/运行日志里能直接看到「为什么卡住」。
    /* v0.4.133（用户指令：飞书没配置就不工作 / 默认关闭）：只有「真有通道、但发失败」才算失败。
     * notify 的三种有意跳过都带 skipped：通道关/没配（skippedInert）、事件未订阅、去重已通知。
     * 它们都不该写「通知发送失败」的 runStatusNote，也不该记 human_request_notify_failed 阻塞日志
     * （015 历史上就这么刷了 70 条，把「没配飞书」说成故障，人工只看得到噪音）。 */
    if (r && r.sent === false && !r.skipped) {
      const why = (r.reason || '通知发送失败（未配置飞书 webhook / 企业应用凭据）')
      runtime.runStatusNote = `等待人工，但通知发送失败：${why}；请在界面点「继续」或处理`
      await persist(entry)
      // v0.4.121（审计轻微）：logBlock 第 1 参是 reason 槽（读 BLOCK_REASON_ZH 映射），
      // 旧调用把 'blocking' 塞进 reason 槽、真原因落进 detail.reason → 日志显示泛化
      // 「阻塞原因：blocking」、真原因埋进明细。真原因放回 reason 槽。
      logBlock(entry, 'human_request_notify_failed', {
        text: String(text || '').slice(0, 400),
        detail: why,
        hint: '通知未送达，任务已停在 waiting_human；需人工在界面点「继续」或处理该请求',
      })
    } else {
      runtime.runStatusNote = '等待人工协助'
      await persist(entry)
    }
    // v0.4.19w（用户 2026-11-10 指令②）：转人工 = 唯一待办是人工 → **自动暂停**。
    // 此前只置 phase=waiting_human、runStatus 保持不变，面板主按钮可能仍显示「暂停」，
    // 用户要再点一次才能停下派发。现在转人工即把运行状态改为 paused：
    // 主按钮直接显示「继续」，点击即恢复派发并解除等待（v0.4.19d 语义不变）。
    // 不清 pendingPrompt（恢复时仍按原 waterline 补投）；不写 pendingCorrection。
    if (runtime.runStatus === 'running') {
      markPaused(runtime, 'auto', '等待人工协助：已自动暂停（唯一待办是人工，点「继续」恢复派发并解除等待）', iso(clock))
      logEvent(entry, 'run-control', { action: 'to-human-pause', from: 'running', to: 'paused', phase: 'waiting_human' })
    }
    logBlock(entry, 'to_human', { text: String(text || '').slice(0, 400), updateKey, notified: Boolean(r && r.sent) })
    /* v0.4.95（用户 2026-11-16 需求③「点待办宫格要能看到请求原文」）：emit() 落盘的
     * notify 行只有 {kind,sent,reason}，请求原文只存在 runtime.humanRequest——运行日志
     * 里按「人工待办」筛选时没有内容可展开。补一条 kind:'human_request' 日志行（原文
     * 截 300 字，与面板悬停口径一致）。notify 行保留不动（承载 sent/reason 观测）。 */
    logEvent(entry, 'human_request', {
      round: runtime.round,
      text: String(text || '').slice(0, 300),
      context: String((request && request.context) || '').slice(0, 300),
      notified: Boolean(r && r.sent),
    })
  }

  async function runVerify(entry, entryCfg) {
    const cmd = String(entryCfg?.dispatch?.verifyCommand || '').trim()
    if (!cmd) return { ok: true, skipped: true }
    const cwd = String(entryCfg?.projectDir || entry.projectDir || '')
    /* v0.4.93（T-09）：超时按条目配置（dispatch.verifyTimeoutSec，秒）。
     * normalizeEntryConfig 已把范围钳到 30~3600 并给出默认 600，所以这里拿到的总是合法值；
     * 万一 entryCfg 未经 normalize（内部调用/测试直构造），verifyTimeoutMsOf 返回 undefined，
     * 退回 VERIFY_TIMEOUT_MS 即原有行为。 */
    const timeoutMs = verifyTimeoutMsOf(entryCfg?.dispatch?.verifyTimeoutSec)
    const result = await runVerifyCommand(cmd, timeoutMs ? { cwd, timeoutMs } : { cwd })
    logEvent(entry, 'verify', {
      ok: result.ok, status: result.status, reason: result.reason || '', ms: result.ms,
      outputTail: String(result.output || '').slice(-300),
    })
    return result
  }

  /**
   * v0.4.3 身份段：每轮注入的差异化尾部，标明本会话绑定的任务。
   * 进度由任务模型用文件工具追加。tp_progress_append 会拒绝。协同文档任务模型只读。
   */
  function identityOf(entry, runtime) {
    const r = resolved(entry)
    // v0.4.15：把「团队身份」一并写进身份段（用户需求3：固定指令要说明当前对话/任务是哪个团队）
    const team = teamIdentityOf(entry, runtime)
    return buildIdentity({
      entryId: entry.id,
      displayName: entry.displayName,
      /* v0.4.96（docs/19 T-50）：身份段补项目根目录与作用域约束——见 prompt.js buildIdentity 注释。 */
      projectDir: entry.projectDir || '',
      progressPath: r.ok ? r.documents.progressPath : (r.config?.documents?.progressPath || ''),
      sessionId: runtime.sessionId,
      round: runtime.round,
      sessionRound: runtime.sessionRound,
      teamName: team.name,
      teamSource: team.sourceText,
    })
  }

  /**
   * v0.4.19j（用户指令：进度文档插件不写）：tp_progress_append 底层不再代写进度文档。
   * 保留归属校验与目的说明，明确拒绝并指引自模型自行写入；
   * 进度文档只能由 DSH 模型本人追加，插件对该文件只读（水位/增量读取不受影响）。
   * appendDoc 不再被引擎调用（保留纯函数供测试/未来人工通道使用）。
   */
  async function progressAppend(entryId, { sessionId = '', text = '' } = {}) {
    const entry = entryById(entryId)
    if (!entry) return { ok: false, reason: `entry not found: ${entryId}` }
    const runtime = runtimeOf(entry)
    const sid = String(sessionId || '').trim()
    if (!sid || sid !== runtime.sessionId) {
      return {
        ok: false,
        reason: `会话未绑定该条目或 sessionId 不符（当前绑定: ${runtime.sessionId || '（无）'}）`,
        boundEntry: runtime.sessionId === sid ? entry.id : undefined,
      }
    }
    const r = resolved(entry)
    if (!r.ok) return { ok: false, reason: `配置无效: ${(r.errors || []).join(' | ')}` }
    logEvent(entry, 'progress-append-refused', {
      bytes: Buffer.byteLength(String(text || ''), 'utf8'), via: 'tp_progress_append',
    })
    return {
      ok: false,
      refused: true,
      reason: 'v0.4.19j 起进度文档插件不写：请模型用文件工具直接追加到 progressPath（插件对该文件只读）。',
      progressPath: r.documents.progressPath,
    }
  }

  /** v0.4.3 tp_sessions 底层：列出活跃会话与绑定关系，用于界面会话绑定排查。 */
  function listSessions() {
    let a = null
    try { a = typeof host.agents === 'function' ? host.agents() : null } catch {}
    let live = []
    if (a && typeof a.list === 'function') {
      try {
        const items = a.list() || []
        live = (Array.isArray(items) ? items : []).map(x => {
          const id = String(x?.id || x?.sessionId || x?.session?.id || '')
          // cwd 读取多路径兜底：session.cwd / header.cwd / workspace.root / meta.cwd / options.cwd
          let cwd = ''
          try {
            cwd = String(x?.session?.cwd || x?.session?.header?.cwd || x?.cwd
              || x?.session?.workspace?.root || x?.workspace?.root
              || x?.meta?.cwd || x?.session?.meta?.cwd || x?.options?.cwd || '')
          } catch {}
          let status = ''
          try { status = String(x?.status || x?.agent?.status || '') } catch {}
          return { sessionId: id, status, cwd }
        }).filter(x => x.sessionId)
      } catch (error) {
        return { ok: false, reason: `agents.list 抛错: ${String(error && error.message || error)}`, entries: [] }
      }
    }
    const entries = registry.list().map(e => {
      const runtime = runtimeOf(e)
      const r = resolved(e)
      return {
        entryId: e.id,
        displayName: e.displayName,
        sessionId: runtime.sessionId || '',
        phase: runtime.phase,
        round: Number(runtime.round || 0),
        sessionRound: Number(runtime.sessionRound || 0),
        progressPath: r.ok ? r.documents.progressPath : '',
        lastInjectedAt: runtime.lastInjectedAt || '',
      }
    })
    const bound = new Set(entries.map(x => x.sessionId).filter(Boolean))
    const unbound = live.filter(x => !bound.has(x.sessionId))
    return { ok: true, entries, liveSessions: live, unboundSessions: unbound }
  }

  /**
   * 会话轮换 = **新建一个 GUI 对话并换绑**（绝不挑选现有会话）。
   *
   * v0.4.40（用户第 30 轮②③，直接指令）：
   *  - ② 「自动轮次上限后换绑 应该是新建会话换绑，严禁选择现有会话」；
   *  - ③ 「哪个项目就是哪个项目目录，新建换绑必须落在原有项目目录上，而不是优先」。
   *
   * 旧实现（v0.4.6~v0.4.39）从宿主活跃会话里挑一个「未绑定的 GUI 对话」，只按 idle
   * 排序取第一个、cwd 是否匹配仅作**优先级**。真机事故：DLL 任务
   * （projectDir=D:\projects\legacy-app）被绑到 cwd 在插件工作区的闲置会话，
   * 任务全部读写变成「工作区外」，沙箱逐笔拦截（edit 靠白名单放行、编译缓存删除直接失败）。
   *
   * 现在语义改为**硬约束**：
   *  1. 一律调用 host.createGuiSession({ cwd: <条目项目目录> }) 新建（等价 Ctrl+N）；
   *  2. cwd 取 entry.projectDir（不是「优先匹配」，而是**唯一**目标目录）；
   *  3. 新建失败 / 宿主不支持 → 返回明确原因，由调用方降级「在本会话继续跑」，
   *     绝不回退去绑一个已有会话（那正是错绑的根因）。
   */
  async function rotateSession(entry, runtime, doc) {
    const current = String(runtime.sessionId || '')
    // 项目目录是硬目标：条目配置里的 projectDir 为空时不能瞎建，直接报错。
    const projectDir = String(entry.projectDir || '').trim()
    if (!projectDir) {
      return { ok: false, reason: '条目未登记 projectDir，无法确定新会话应落在哪个项目目录' }
    }
    if (typeof host.createGuiSession !== 'function') {
      return { ok: false, reason: '宿主未提供 createGuiSession（无法按项目目录新建会话）' }
    }
    const created = await host.createGuiSession({ cwd: projectDir })
    if (!created || created.ok !== true || !created.sessionId) {
      return {
        ok: false,
        reason: `按项目目录新建会话失败：${String((created && created.reason) || '未知原因')}`,
      }
    }
    const sessionId = String(created.sessionId)
    // 防御性校验：宿主回传的会话确实是目标目录（attach workspace 失败时会话会落在别处）。
    // 不匹配也不改绑——宁可本轮不轮换，也不把任务绑错目录。
    /* v0.4.93（T-25）：目录不符时的善后。
     * 旧实现只记日志 + 返回失败，**刚建出来的会话既不绑定也不回收** → 变成孤儿会话；
     * 而下一轮末轮换条件仍满足（轮数/上下文占比不会因为这次失败而回退），
     * 于是每轮又新建一个，会话越堆越多。这里补两件事：
     *  1. 只处置**这一个刚建的**会话（不动任何已有会话）；
     *  2. 记下这次失败的时间戳，`ROTATE_CWD_FAIL_COOLDOWN_MS` 内不再尝试自动轮换
     *     （面板手动「⚡ 新建会话并换绑」走 createAndRotate，不受这个冷却限制）。 */
    let cwdRejected = ''
    try {
      const verify = listSessions()
      const live = (verify.liveSessions || []).find(x => String(x.sessionId || '') === sessionId)
      const norm = (p) => String(p || '').replace(/[\\/]+/g, '/').replace(/\/+$/, '').toLowerCase()
      if (live && live.cwd && norm(live.cwd) !== norm(projectDir)) {
        cwdRejected = String(live.cwd || '')
        logEvent(entry, 'rotate-cwd-rejected', {
          round: runtime.round, sessionId, createdCwd: cwdRejected, projectDir,
          note: '新建会话的 cwd 与条目项目目录不一致，已放弃本次换绑（避免任务绑错目录）',
        })
        // 处置这一个刚建的会话；拿不到 dispose 就记日志提示人工关闭（绝不假装已清理）。
        const disposal = await disposeFreshSession(sessionId)
        logEvent(entry, 'rotate-orphan-disposed', {
          sessionId, disposed: disposal.disposed === true, via: disposal.via || '', reason: disposal.reason || '',
        })
        // 记住失败时间：冷却期内不再自动轮换（避免每轮新建一个孤儿会话）。
        runtime.rotateCwdRejectedAt = iso(clock)
        runtime.rotateCwdRejectedCwd = cwdRejected
        await persist(entry)
        return {
          ok: false,
          reason: `新建会话落在 ${cwdRejected}，与项目目录 ${projectDir} 不一致；本次不换绑`
            + (disposal.disposed ? '（该会话已处置）' : `（该会话无法自动关闭，请手动关闭：${disposal.reason || '宿主未提供 dispose'}）`),
          cwdRejected: true, orphanDisposed: disposal.disposed === true,
        }
      }
    } catch {}
    const parent = current
    runtime.parentSessionId = parent
    runtime.sessionId = sessionId
    runtime.sessionRound = 0
    runtime.sessionHistory = [...(runtime.sessionHistory || []), { sessionId: parent, untilRound: runtime.round, at: iso(clock) }].slice(-100)
    // v0.4.41（用户 2026-11-12 反馈「新建会话时的会话名称没有按照规则创建」）：
    // 自动轮换此前只改绑定不改名——新会话标题交给宿主首条消息 LLM 起名（真机显示成
    // 指令开头文字「# 任务执行指令 · DLL 与宿主重」）。手动「新建会话并换绑」
    // （createAndRotate L1936）一直有「<显示名> · TP · <序号>」改名，自动轮换却漏了。
    // 现在与 createAndRotate 同口径：序号 = 这是任务的第几个会话；旧会话上面已推进 history，新会话是 history 长度 + 1（T-83，旧写法少 1），
    // 补零 3 位；改名失败只记日志，绝不影响换绑主流程（不阻塞、不回滚绑定）。
    {
      const displayName = String(entry.displayName || '').trim() || entry.id
      const sessionSeq = sessionSeqLabel((runtime.sessionHistory || []).length, false)
      const titleWanted = `${displayName} · TP · ${sessionSeq}`
      try {
        if (typeof host.renameSession === 'function') {
          const titleResult = await host.renameSession(sessionId, titleWanted)
          if (!titleResult || titleResult.ok !== true) {
            log(`[engine] ${entry.id} 自动轮换改标题失败（不影响运行）: ${(titleResult && titleResult.reason) || '未知'}`)
          }
        }
      } catch (e) {
        log(`[engine] ${entry.id} 自动轮换改标题异常（不影响运行）: ${String(e && e.message || e)}`)
      }
    }
    await persist(entry)
    logEvent(entry, 'session-rotate', {
      parent, sessionId, untilRound: runtime.round, via: 'create-gui-session', cwd: projectDir,
    })
    return { ok: true, parent, sessionId, via: 'create-gui-session', cwd: projectDir, tail: tailLines(doc.content, 60) }
  }

  /**
   * 会话 handle 登记（进程内，不持久化）。
   * v0.4.6 起插件不再自建无头会话，这个 Map 通常为空；仅对历史上由
   * ctx.agents.create 建过、且进程没重启的会话仍可能命中 handle.dispose()。
   * 界面手动建的 GUI 对话没有 handle，清理只能如实报告 manualClose。
   */
  const sessionHandles = new Map()

  /**
   * v0.4.93（T-25）：处置一个**刚新建、还没绑定任何条目**的会话（自动轮换目录不符时的善后）。
   * 只用于这种「确定没有归属」的会话——绝不拿它去处置已绑定的会话。
   * 处置方式与 cleanupSessions 同源：优先进程内 handle.dispose()，其次 host.getAgent().dispose()；
   * 两者都没有（GUI 会话常见）就如实返回「无法自动关闭」，由调用方提示人工关闭，**不假装已清理**。
   */
  async function disposeFreshSession(sessionId) {
    const sid = String(sessionId || '')
    if (!sid) return { disposed: false, reason: '空会话 id' }
    try {
      const handle = sessionHandles.get(sid)
      if (handle && typeof handle.dispose === 'function') {
        await handle.dispose()
        sessionHandles.delete(sid)
        return { disposed: true, via: 'handle' }
      }
      const agent = host.getAgent(sid)
      if (agent && typeof agent.dispose === 'function') {
        await agent.dispose()
        return { disposed: true, via: 'agents.get' }
      }
      return { disposed: false, reason: '无 handle 且 agent 不可 dispose（界面会话请手动关闭）' }
    } catch (error) {
      return { disposed: false, reason: String(error && error.message || error) }
    }
  }

  /**
   * 一键清理旧会话：只处理本条目 sessionHistory 里登记的历史会话，
   * 绝不触碰当前绑定会话、未绑定会话或其他条目的任何会话。
   * v0.4.6：新会话一律是 GUI 对话（无 handle），统一走 agents.get().dispose 尝试，
   * 失败即列入 manualClose 让用户手动关闭——绝不硬删会话存储。
   */
  async function cleanupSessions(entryId, { dry = false } = {}) {
    const entry = entryById(entryId)
    if (!entry) return { ok: false, reason: `entry not found: ${entryId}` }
    const runtime = runtimeOf(entry)
    const current = String(runtime.sessionId || '')
    const history = [...(runtime.sessionHistory || [])]
    // 历史会话可能已换绑给别的条目（claimSession、手动绑定），那是别的任务正在用的会话。
    const boundElsewhere = new Map()
    for (const other of registry.list()) {
      if (other.id === entry.id) continue
      const sid = String(runtimeOf(other).sessionId || '')
      if (sid) boundElsewhere.set(sid, other.displayName || other.id)
    }
    const seen = new Set()
    const results = []
    for (const item of history) {
      const sid = String(item.sessionId || '')
      if (!sid || sid === current || seen.has(sid)) continue
      seen.add(sid)
      if ((runtime.disposedSessions || []).includes(sid)) {
        results.push({ sessionId: sid, skipped: true, reason: '已清理过' })
        continue
      }
      if (boundElsewhere.has(sid)) {
        results.push({ sessionId: sid, skipped: true, reason: `已绑定到任务「${boundElsewhere.get(sid)}」` })
        continue
      }
      const status = host.statusOf(sid)
      if (status && status !== 'idle') {
        results.push({ sessionId: sid, skipped: true, reason: `会话正在运行（${status}）` })
        continue
      }
      if (dry) { results.push({ sessionId: sid, wouldDispose: true }); continue }
      const outcome = { sessionId: sid }
      const handle = sessionHandles.get(sid)
      try {
        if (handle && typeof handle.dispose === 'function') {
          await handle.dispose()
          Object.assign(outcome, { disposed: true, via: 'handle' })
        } else {
          const agent = host.getAgent(sid)
          if (agent && typeof agent.dispose === 'function') {
            await agent.dispose()
            Object.assign(outcome, { disposed: true, via: 'agents.get' })
          } else {
            Object.assign(outcome, { disposed: false, reason: '无 handle 且 agent 不可 dispose（界面会话请手动关闭）' })
          }
        }
      } catch (error) {
        Object.assign(outcome, { disposed: false, reason: String(error && error.message || error) })
      }
      if (outcome.disposed) sessionHandles.delete(sid)
      results.push(outcome)
    }
    const disposed = results.filter(x => x.disposed).map(x => x.sessionId)
    const manualClose = results.filter(x => x.disposed === false && !x.skipped).map(x => x.sessionId)
    if (disposed.length) {
      runtime.disposedSessions = [...(runtime.disposedSessions || []), ...disposed].slice(-100)
      await persist(entry)
      logEvent(entry, 'sessions-cleaned', { count: disposed.length, kept: current })
    }
    return {
      ok: true, entryId, kept: current,
      historyCount: history.length,
      disposed, manualClose, results,
      note: manualClose.length
        ? `${manualClose.length} 个界面手动创建的旧对话插件无 handle、无法自动关闭，请在 GUI 会话列表手动删除；插件自建的旧会话已自动 dispose。当前绑定会话与其他对话不受影响。`
        : '只清理本条目轮换出的历史会话；当前绑定会话与其他对话不受影响。',
    }
  }

  /**
   * 串行协同的对端条目。
   * v0.4.13：支持多对端（`collab.peerEntryIds`）；老的单值 `peerEntryId` 由 config 归一化时并入数组。
   * 返回结构：{ entry, entries, ids, names }（entry = 首个有效对端，供串行令牌交棒用；无对端时 entry=null）。
   */
  function peerOf(entry) {
    const r = resolved(entry)
    const cfgPeers = r.ok ? (r.config.collab || {}) : {}
    const rawIds = Array.isArray(cfgPeers.peerEntryIds) && cfgPeers.peerEntryIds.length
      ? cfgPeers.peerEntryIds
      : (cfgPeers.peerEntryId ? [cfgPeers.peerEntryId] : [])
    const entries = []
    const seen = new Set()
    for (const raw of rawIds) {
      const pid = String(raw || '').trim()
      if (!pid || pid === entry.id || seen.has(pid)) continue
      const peer = registry.get(pid)
      if (!peer) continue            // 不存在的条目直接跳过，绝不阻断派发
      seen.add(pid)
      entries.push(peer)
    }
    return {
      entry: entries[0] || null,
      entries,
      ids: entries.map(x => x.id),
      names: entries.map(x => x.displayName || x.id),
    }
  }

  /** 兼容旧调用点：只要「首个对端条目或 null」。 */
  function primaryPeer(entry) {
    return peerOf(entry).entry
  }

  /**
   * 交棒后立刻给对端派一轮（串行协同的核心：同一时刻只有一方在跑）。
   * 对端门禁不过时只留待派发指令，不抛错——下一次 tick 会补投。
   */
  async function dispatchPeer(peer, note = 'collab turn') {
    if (!peer) return { ok: false, reason: '无协同对端' }
    const r = resolved(peer)
    if (!r.ok) return { ok: false, reason: `对端配置无效: ${(r.errors || []).join(' | ')}` }
    const runtime = runtimeOf(peer)
    if (ensureFrozen(peer, runtime, r)) return { ok: false, reason: '对端 needsRebind' }
    if (!runtime.sessionId) return { ok: false, reason: '对端未绑定会话' }
    if (TERMINAL_PHASES.has(runtime.phase)) return { ok: false, reason: `对端 phase=${runtime.phase}` }
    // v0.4.38（方案 D）：协同对端派发同样按会话轮次选择短/全（对端也是绑定会话，system 段同样生效）。
    // 串行模式下对端只经这里被派发：不带它待送达的纠偏/校准/裁决，这些结论就永远送不到。
    const supplement = pendingSupplementOf(runtime)
    const text = dispatchText({
      instructionText: r.instructionText,
      firstRound: Number(runtime.sessionRound || 0) <= 0,
      supplement,
      identity: identityOf(peer, runtime), collab: collabOf(peer, runtime),
      collabReadHint: collabReadHintOf(peer, runtime),
    }).text
    /* 2026-12-01（独立审计 B3）：排队人工指令优先——对端如果有未消费的排队输入，
     * 交棒派发也要让路（否则插队覆盖用户意图，与用户排队指令并发执行）。 */
    const peerHeld = await queueHeld(peer, runtime)
    const gate = guard.check({
      entryCfg: r.config, runtime, docChanged: true,
      agentStatus: host.statusOf(runtime.sessionId), allowManual: true,
    })
    if (!gate.ok || peerHeld) {
      runtime.pendingPrompt = text
      runtime.pendingPhase = 'execution_injected'
      runtime.pendingNote = supplement ? 'with supplement' : ''
      runtime.pendingWaterline = waterlineOf(readDoc(r.documents.progressPath))
      runtime.lastError = peerHeld ? 'queue-hold（对端有排队指令，交棒派发留待补投）' : gate.reason
      await persist(peer)
      return { ok: false, reason: peerHeld ? '对端 queue-hold：交棒派发留待补投' : `对端 gate: ${gate.reason}（留待补投）` }
    }
    return guard.withInFlight('entry:' + peer.id, async () => {
      const result = await inject(peer, runtime, text, 'execution_injected', { note })
      if (supplement && supplementDelivered(result)) await clearDeliveredSupplements(peer, runtime, text)
      if (result.ok && !result.dryRun && runtime.collabPendingRead) {
        runtime.collabPendingRead = false
        runtime.collabPendingReadAt = ''
        await persist(peer)
      }
      return result
    })
  }

  /**
   * v0.4.19（用户需求2/3）：排队任务护栏。
   * 只要本会话仍有「待发送的人工/编排指令」（DSH agent.inbox 未消费），
   * 自动派发就暂停——只记录不派发，让原生队列先把那条指令的任务跑完，
   * 免得插件抢跑覆盖用户意图（与用户「排队任务先完成再派发」一致）。
   *
   * 返回 true 表示应挂起；false 表示可照常派发。
   * 仅在「进入持有/解除持有」两个边沿各记一次日志，避免 tick 周期刷屏。
   * 探测未知（宿主未暴露 inbox 等）一律 false，按原逻辑放行，绝不阻断主循环。
   */
  async function queueHeld(entry, runtime) {
    if (!runtime.sessionId) {
      if (runtime.queueHeld) { runtime.queueHeld = false; runtime.queueHeldSince = '' }
      return false
    }
    const q = host.hasQueuedInput(runtime.sessionId)
    if (!q.ok || !q.hasPending) {
      if (runtime.queueHeld) {
        runtime.queueHeld = false
        runtime.queueHeldSince = ''
        runtime.lastNote = '排队指令已清空，恢复自动派发'
        logEvent(entry, 'queue-resumed', { queued: q.count })
        /* v0.4.96（第 59 轮遗留清单②）：清除边沿也要落盘。logEvent 只写 JSONL 日志、
         * 不写 runtime（见 logEvent 实现），不显式 persist 时「已恢复」只存在于内存——
         * 随即重启，盘上仍是 true，重启后误以为仍有排队指令继续挡派发，且
         * isSilentStall 在 queueHeld=true 期间静默，要等下一轮轮询探测才自愈。
         * 与事件路径 onInboxInserted 的 await persist 同口径。 */
        await persist(entry)
      }
      return false
    }
    const detail = { queued: q.count, source: q.source || 'inbox' }
    if (!runtime.queueHeld) {
      runtime.queueHeld = true
      /* T-75：记挂起起点，供 guard.isSilentStall 判「宽限期是否已过」。两处置位
       *（本函数与 onInboxInserted）必须同口径，否则一处有起点一处没有，TTL 判据会漏。 */
      runtime.queueHeldSince = iso(clock)
      runtime.lastNote = `队列持有：${q.count} 条排队指令未消费，暂停自动派发，待其完成`
      logEvent(entry, 'queue-hold', detail)
      logBlock(entry, 'queue_hold', detail)
      /* v0.4.96：挂起边沿落盘——否则重启后重记一次 queue-hold 边沿（重复日志行、
       * lastNote 被重写）。与 onInboxInserted 同口径（同一状态位只留一种落盘口径）。 */
      await persist(entry)
    }
    return true
  }

  /**
   * v0.4.86（批次 C2 · 竞争输入事件化，计划 §3-C2）：`agent/inbox/inserted` 即刻挂起。
   * 用户往绑定会话排队输入时，不等下次 tick/turn-end 的轮询，立即置 queueHeld 边沿
   * （与 queueHeld() 轮询同一状态位、同一日志口径——事件只是把发现时间从「下一次轮询」
   * 提前到「插入瞬间」，护栏语义零变化）。归属不符/探测不到条目 → 静默忽略。
   * 只读：绝不消费/改写排队内容（复用 hasQueuedInput 的只读约定）。
   */
  async function onInboxInserted(payload) {
    try {
      /* v0.4.93（T-34，使用者实机反馈「插件自己派的指令被记成人工排队」）：
       * 插件用 host.followup 派发，DSH 把消息排进会话队列并发 agent/inbox/inserted；
       * 旧实现不看是谁插的，一律当人工排队 → 日志里出现紧挨 injected 的「排队等待告警」。
       * 现在先认「是不是自己刚发的那条」，是就直接跳过（不改 queueHeld、不记日志）。
       * 宿主没给 message 时（旧版 DSH）照旧。queueHeld() 轮询那条路不动。 */
      if (host.isOwnMessage && host.isOwnMessage(payload?.message)) {
        return { ok: true, skipped: 'own-dispatch' }
      }
      const sid = String(payload?.agent?.id || '')
      if (!sid) return { ok: false, reason: 'no session id' }
      const entry = registry.list().find((e) => {
        const rt = runtimeStores.has(e.id) ? runtimeOf(e) : null
        return rt && rt.sessionId === sid
      })
      if (!entry) return { ok: false, reason: 'no bound entry' }
      const runtime = runtimeOf(entry)
      const q = host.hasQueuedInput(sid)
      const count = q.ok ? q.count : 1
      if (!runtime.queueHeld) {
        runtime.queueHeld = true
        runtime.queueHeldSince = iso(clock)
        runtime.lastNote = `队列持有（事件即刻）：${count} 条排队指令未消费，暂停自动派发，待其完成`
        logEvent(entry, 'queue-hold', { queued: count, source: 'agent/inbox/inserted' })
        logBlock(entry, 'queue_hold', { queued: count, source: 'agent/inbox/inserted' })
        log(`[engine] ${entry.id}: 用户向会话排队输入（事件即刻发现）→ 挂起自动派发`)
        await persist(entry)
      }
      return { ok: true, entryId: entry.id, queued: count }
    } catch (e) {
      return { ok: false, reason: String(e && e.message || e) }
    }
  }

  /**
   * v0.4.93（T-34）：把宿主给的根因转成看得懂的一段文字。
   * 字符串原样；数字转字符串；对象依次试 message / code / reason / kind（递归，最多 3 层）；
   * 都取不到就用 JSON.stringify 兜底（出错返回空串）。结果截到 400 字。
   * 宿主实际结构会在外面包一层 error / failure（`{ kind:'error', error:{ message } }`），
   * 先剥这一层再按上面的字段序取值（旧实现就是先剥壳再取 message/code/reason）。
   */
  function reasonText(v, depth = 0) {
    if (v === null || v === undefined) return ''
    if (typeof v === 'string') return v.slice(0, 400)
    if (typeof v === 'number' || typeof v === 'boolean') return String(v)
    if (typeof v !== 'object') return ''
    // 先剥宿主的包装层（error / failure），避免整层被 JSON 兜底掩盖真正的原因
    if (depth < 3) {
      for (const wrap of ['error', 'failure']) {
        const inner = v[wrap]
        if (inner && typeof inner === 'object') {
          const text = reasonText(inner, depth + 1)
          if (text) return text.slice(0, 400)
        } else if (typeof inner === 'string' && inner) {
          return inner.slice(0, 400)
        }
      }
    }
    if (depth >= 3) {
      try { return JSON.stringify(v).slice(0, 400) } catch { return '' }
    }
    for (const key of ['message', 'code', 'reason', 'kind']) {
      const inner = v[key]
      if (inner === null || inner === undefined || inner === '') continue
      const text = reasonText(inner, depth + 1)
      if (text) return text.slice(0, 400)
    }
    try {
      const json = JSON.stringify(v)
      return json && json !== '{}' ? json.slice(0, 400) : ''
    } catch { return '' }
  }

  /** 一轮结束后的主判定。 */
  async function onTurnEnd(entryId, reasonInput) {
    /* v0.4.55：reasonInput 可为旧的字符串（kind）或新对象 { kind, reason }。 */
    const isObj = reasonInput && typeof reasonInput === 'object'
    const reasonKind = isObj ? String(reasonInput.kind || '') : String(reasonInput || '')
    const reasonObj = isObj ? reasonInput.reason : null
    const emptyTail = (isObj && reasonInput.emptyReply) || null // T-84：这一轮是不是以空回答结束（onSessionEvent 当场查好带进来）
    const entry = entryById(entryId)
    if (!entry) return { ok: false, reason: 'entry not found' }
    const r = resolved(entry)
    const runtime = runtimeOf(entry)
    runtime.lastTurnEndAt = iso(clock)
    runtime.lastTurnEndKind = String(reasonKind || 'unknown')
    // T-89：人工暂停时代答只做完那一轮；输出上限截断后的续写还算这一轮，其余结束都算跑完。
    if (Number(runtime.pauseDrainRound) > 0 && reasonKind !== 'max-tokens') { logEvent(entry, 'pause-drain-end', { round: runtime.pauseDrainRound, turnKind: reasonKind }); runtime.pauseDrainRound = 0 }
    /* v0.4.55：把宿主给的根因（429/quota/LLM error 的具体 message/code）落到 runtime，
     * tp_status 与日志都能查到，不再只有一句「对话轮异常结束」。
     * v0.4.93（T-34）：reason 本身是对象时，旧写法 `err.message || err.code || err.reason`
     * 取到对象再 String() 就是「[object Object]」；改为 reasonText 递归取人话，取不到就 JSON。 */
    try {
      runtime.lastTurnEndReason = reasonText(reasonObj, 0)
    } catch { runtime.lastTurnEndReason = '' }
    runtime.lastHostStatus = String(host.statusOf(runtime.sessionId) || 'not-live')
    await persist(entry)
    // 「创建计划」借用会话的轮次只做计划校验，不进纠偏、空轮、轮换这些常规判定。
    const planRun = runtime.planCreate
    if (planRun && PLAN_TURN.has(planRun.status)) return planTurnEnd(entry, runtime, r, reasonKind)
    if (planRun && planRun.ignoreTurnEndUntil) {
      const until = Date.parse(planRun.ignoreTurnEndUntil)
      planRun.ignoreTurnEndUntil = ''
      await persist(entry)
      if (Number(clock()) <= until) {
        logEvent(entry, 'plan-turn-ignored', { turnKind: reasonKind, status: planRun.status })
        return { ok: true, ignored: true, reason: '创建计划已取消或超时，这一轮的结果不再校验' }
      }
    }
    if (!r.ok) return { ok: false, reason: `配置无效: ${(r.errors || []).join(' | ')}` }
    if (ensureFrozen(entry, runtime, r)) {
      // v0.4.19z-14（真机 100 轮实测「为什么又停了」第 2 例）：needsRebind 静默 return
      // 会让换文档后的每个轮末零日志退出——任务假 running 实停摆，用户无从发现。
      // 与主流程 gate 拒绝同口径：落 defer-dispatch 日志（reason 说明需 CACHE-MISS 确认）。
      // 不排队 pendingPrompt：本轮增量尚未判定，等 rebind 后由 tick/人工按水位补投。
      logEvent(entry, 'defer-dispatch', {
        reason: 'needsRebind: 固定指令/文档已变更，需确认 CACHE-MISS 重建前缀',
        turnKind: reasonKind, round: runtime.round,
      })
      /* T-55（docs/19 第 9 卡）：停派发时不看面板的人收不到任何信号。这里发一条通知
       * 「已变更、已停止派发、去点保存并重建前缀」；同一处变更只发一次——
       * runtime.rebindNotifiedAt 记「通知时的前缀指纹」（不是布尔：rebind 重建后前缀
       * 指纹换新，若清成布尔 true 会把下一次变更误判成已通知），rebind 成功段清空
       * （engine.js rebind 处），下次再变更就能再发。不转 waiting_human、不改派发行为。
       * v0.4.121（审计中等 M1）：旧写法先把锚点置为新指纹再 fire-and-forget emit，
       * 通知发送失败时锚点已写死、同一变更永不重发——静默吞掉失败。改为成功后再置锚点，
       * 失败保持旧锚点，下一次 tick/onTurnEnd 经过这里自然重试。 */
      if (runtime.rebindNotifiedAt !== runtime.prefixFingerprint) {
        /* v0.4.121（审计中等 M1，二次修正）：锚点**同步**先置——同一次变更只发一次的保证不变
         * （异步置锚会和连续轮末竞态：emit 未 resolve 时下一次拦截查锚点还是旧值，会再发一次）。
         * 审计缺陷「发送失败锚点已写死、同一变更永不重发」改由 catch 回滚解决：失败且前缀指纹
         * 未变时清空锚点，下一次 tick/onTurnEnd 经过这里自然重试；指纹已变（rebind 已重建）时
         * 不动锚点，防止迟到的失败回调覆盖 rebind 刚清空的状态。 */
        const fpAtSend = runtime.prefixFingerprint
        runtime.rebindNotifiedAt = fpAtSend
        emit(entry, runtime, {
          kind: 'rebind_needed',
          text: `任务 ${entry.displayName || entry.id} 的固定指令或文档已变更，已停止派发；到面板点「保存并重建前缀」后继续`,
        }).catch(() => {
          if (runtime.prefixFingerprint === fpAtSend) runtime.rebindNotifiedAt = ''
        })
      }
      return { ok: false, reason: 'needsRebind: 固定指令/文档已变更，需确认 CACHE-MISS' }
    }
    // v0.4.19c（现网排障 2026-11-07）：waiting_human 时收到「completed」turn/end，
    // 说明绑定会话真实跑完了一轮（人在对话里动过/模型继续干了活）——这正是人工已介入的信号。
    // 旧逻辑在这里直接 return，导致任务无声卡死（真机 p-1a2b3c4d 卡了 22 小时，重启也不恢复）。
    // 现在自动解除等待并正常走完本轮判定（含自动派发下一轮）。
    if (runtime.phase === 'waiting_human' && COMPLETED_KINDS.has(reasonKind)) {
      /* v0.4.96：自动解除等待也走统一释放口。旧实现手写清 phase/humanSince，
       * 漏 humanRequest——「会话出了新完成轮、等待已自动解除」之后，面板待办格
       * 仍按 rt.humanRequest 显示旧请求原文。 */
      releaseHumanWait(runtime)
      runtime.emptyRounds = 0
      runtime.stuckCount = 0
      runtime.lastProblemKey = ''
      runtime.lastError = ''
      runtime.errorStreak = 0
      runtime.runStatusNote = 'waiting_human 已随新轮次自动解除（会话有新的完成轮）'
      // v0.4.19w 配套：4.19w 转人工会自动暂停（runStatus→paused）；这里自动解除等待时
      // 一并恢复 running，否则「人工已介入、会话已完成新一轮」却仍停在 paused，
      // 派发被 guard 拒（4.3c 场景实证）。语义：completed 轮 = 人工已处理完 → 自动复工。
      if (runtime.runStatus === 'paused' && String(runtime.pauseKind || '') !== 'manual') {
        markRunning(runtime, '', iso(clock))
        logEvent(entry, 'run-control', { action: 'waiting-resume', from: 'paused', to: 'running', round: runtime.round })
      }
      await persist(entry)
      logEvent(entry, 'waiting-resumed', { turnKind: reasonKind, round: runtime.round })
    }
    if (TERMINAL_PHASES.has(runtime.phase)) return { ok: false, reason: `phase=${runtime.phase}` }
    if (!runtime.sessionId) return { ok: false, reason: 'sessionId 未绑定' }

    if (!COMPLETED_KINDS.has(reasonKind)) {
      /* v0.4.85（批次 C1 · 输出上限自动续写）：max-tokens 不是任务异常，是「说了一半被截断」。
       * 不走 turn_abnormal/toHuman；经续写通道注入「从断点续写，不要重头复述」，本轮不计正式轮次。
       * 防失控：连续 maxContinueStreak（默认 3）次仍被截断 → 转人工（写明连续 N 次撞上限）；
       * streak 在 completed 轮清零（见下方正常分支）。 */
      if (ABNORMAL_KINDS.has(reasonKind) && reasonKind === 'max-tokens') {
        const limit = Math.max(1, Math.floor(Number(r.config.dispatch.maxContinueStreak ?? 3)))
        runtime.continueStreak = Number(runtime.continueStreak || 0) + 1
        await persist(entry)
        if (runtime.continueStreak > limit) {
          const n = runtime.continueStreak
          runtime.continueStreak = 0
          await persist(entry)
          await toHuman(entry, runtime, `连续 ${n} 次撞输出上限`,
            `项目 ${entry.displayName} 连续 ${n} 轮输出被 max-tokens 截断（单轮上限过小或输出过长），是否调整后人工继续？`, `max-tokens-${runtime.round}`, { kind: 'max-tokens' })
          return { ok: false, reason: `连续 ${n} 次 max-tokens → waiting_human` }
        }
        logBlock(entry, 'continue_inject', {
          kind: 'max-tokens', round: runtime.round, streak: runtime.continueStreak, limit,
          rootCause: String(runtime.lastTurnEndReason || '').slice(0, 120),
        })
        const contText = [
          '上一轮输出在输出上限处被截断，尚未写完。请**从断点继续**：直接续写未完成的部分，',
          '不要重头复述已完成的内容；若内容确实已写完，请在进度文档追加本轮进展并按收尾纪律结束。',
          `（本提示不计正式轮次；连续撞上限 ${runtime.continueStreak}/${limit} 次）`,
        ].join('')
        const cont = await inject(entry, runtime, contText, 'execution_injected', {
          countRound: false, note: 'max-tokens 续写',
        })
        logEvent(entry, 'continue-after-max-tokens', {
          round: runtime.round, streak: runtime.continueStreak, ok: cont.ok,
        })
        if (!cont.ok) {
          // 续写注入失败：退回既有异常路径（turn_abnormal → 转人工），不静默吞掉
          await toHuman(entry, runtime, '输出上限续写注入失败',
            `项目 ${entry.displayName} 上轮 max-tokens 截断，续写注入失败：${cont.reason || ''}`, `max-tokens-inject-fail-${runtime.round}`, { kind: 'max-tokens' })
          return { ok: false, reason: 'max-tokens 续写注入失败 → waiting_human' }
        }
        return { ok: true, action: 'continue-after-max-tokens', round: runtime.round, streak: runtime.continueStreak }
      }
      const abnormal = ABNORMAL_KINDS.has(reasonKind) ? reasonKind : String(reasonKind || 'unknown')
      const twEnd = await turnWatch.onAbnormalEnd(entry, runtime, abnormal, reasonObj) // T-77：看门狗自己中断的那一轮 → 带说明续派，不转人工
      if (twEnd) return twEnd
      /* docs/19 T-81：人自己按停止中断的那一轮，只暂停任务，不记成人工待办。
       * 不调 toHuman：不进 waiting_human、不发通知、不写 human_request 日志。
       * phase 归 idle、清 pendingPrompt/pendingWaterline，与「转人工后点继续」同状态。 */
      if (isUserAbort(abnormal, runtime.lastTurnEndReason)) {
        const from = runtime.runStatus
        runtime.phase = 'idle'
        runtime.pendingPrompt = ''
        runtime.pendingWaterline = null
        if (from === 'running') markPaused(runtime, 'manual', `第 ${runtime.round} 轮被人手动中止，任务已暂停；点「继续」恢复派发`, iso(clock))
        await persist(entry)
        logEvent(entry, 'run-control', { action: 'user-abort-pause', round: runtime.round, from, to: runtime.runStatus })
        return { ok: true, action: 'user-abort-pause', round: runtime.round }
      }
      logBlock(entry, 'turn_abnormal', { kind: abnormal, round: runtime.round, rootCause: String(runtime.lastTurnEndReason || '').slice(0, 200) })
      // v0.4.19k（用户指令）：error 应自动识别为异常并自动新建会话，不再逐次打扰人工。
      // 同一会话连续 errorTurnLimit（默认 2）次 error → 直接 createAndRotate 换新会话继续；
      // 其它异常 kind（blocked/aborted 等）仍转人工（那些往往是任务本身的问题，换会话无意义）。
      const rotateRequested = Math.max(0, Math.floor(Number(r.config.session.rotateEveryRounds) || 0)) > 0
        || Math.max(0, Math.floor(Number(r.config.session.maxSessionRounds) || 0)) > 0
      // v0.4.99（T-58 要求 3/4）：上游报上下文过大 → 第一次就换会话；新会话第一轮再犯不再换（防循环）
      const overflowStep = overflowRotateStep({ kind: abnormal, reasonText: runtime.lastTurnEndReason, autoRotate: r.config.session?.autoRotate === true, round: runtime.round, rotatedAtRound: runtime.overflowRotatedAtRound, rotateRequested, boundManually: runtime.boundManually === true })
      if (overflowStep === 'rotate' && typeof host.createGuiSession === 'function') {
        runtime.overflowRotatedAtRound = runtime.round
        runtime.errorStreak = 0
        await persist(entry)
        logEvent(entry, 'rotate', { reason: 'upstream-context-overflow', round: runtime.round })
        const rotOv = await createAndRotate(entry.id, { resumeFirst: true })
        if (rotOv.ok) return { ok: true, action: 'auto-rotate-on-context-overflow', sessionId: rotOv.sessionId, note: '上游报上下文过大，已立即换新会话续派' }
      } else if (overflowStep === 'human') {
        await toHuman(entry, runtime, '上游报上下文过大（本轮不换会话）', `项目 ${entry.displayName} 上轮被上游以「上下文过大」拒收：${String(runtime.lastTurnEndReason || '').slice(0, 120)}；已换过一次仍未解决，或任务为人工绑定，转人工处理。`, `context-overflow-${runtime.round}`, { kind: 'context-overflow' })
        return { ok: false, reason: 'context overflow → waiting_human' }
      }
      if (abnormal === 'error') {
        const switched = await taskFallback.onTurnError(entry, runtime, r.config) // T-79：换备选马上重发，不算连续出错
        if (switched) return switched
        runtime.errorStreak = Number(runtime.errorStreak || 0) + 1
        const limit = Number(r.config.dispatch.errorTurnLimit || 2)
        // S-1：先在原会话等一会儿再试；连击到上限且允许换绑的让给下面换会话，试满次数才转人工
        const canRotate = !(runtime.boundManually === true && !rotateRequested) && typeof host.createGuiSession === 'function'
        const retried = await errorRetry.onError(entry, runtime, r.config, { preferRotate: canRotate && runtime.errorStreak >= limit })
        if (retried) return retried
        // v0.4.19t：人工绑定的任务绝不自动换绑（用户指令③）。只记告警、转人工，绑定保持不变。
        // v0.4.33（用户第 18 轮反馈①「设置了 20 轮但没自动切换」）：用户**显式设置过轮次阈值**
        // （rotateEveryRounds>0 或 maxSessionRounds>0）即视为授权自动换绑——这恰好是
        // boundManually=true 时"还想自动换绑"的唯一通道；两阈值都为 0 时维持 v0.4.19t 保护。
        // （rotateRequested 已上移：T-58 的上下文过大判定也要用它）
        if (runtime.boundManually === true && !rotateRequested) {
          runtime.lastNote = `会话连续 ${limit} 次 error，但任务为人工绑定，未自动换绑；请人工检查或手动解绑`
          await persist(entry)
          logEvent(entry, 'auto-rotate-blocked', { round: runtime.round, streak: limit, reason: 'manually-bound' })
          await toHuman(entry, runtime, `会话连续 error（${limit} 次）`, `项目 ${entry.displayName} 会话连续 error，任务已人工绑定未自动换绑，是否人工处理？`, `turn-error-${runtime.round}`, { kind: 'upstream-error' })
          return { ok: false, reason: 'error → manually bound, auto-rotate blocked' }
        }
        if (runtime.errorStreak >= limit && typeof host.createGuiSession === 'function') {
          runtime.errorStreak = 0
          await persist(entry)
          logEvent(entry, 'auto-rotate-on-error', { round: runtime.round, streak: limit })
          const rot = await createAndRotate(entry.id, { resumeFirst: true })
          if (rot.ok) {
            return { ok: true, action: 'auto-rotate-on-error', sessionId: rot.sessionId, note: `连续 ${limit} 次 error，已自动新建会话并续派` }
          }
          // 自动换绑失败（如宿主服务缺席）→ 退回转人工
          await toHuman(entry, runtime, `轮次连续 error（${limit} 次）且自动新建会话失败`,
            `项目 ${entry.displayName} 会话连续 error，自动换绑失败：${rot.reason || ''}`, `turn-error-${runtime.round}`, { kind: 'upstream-error' })
          return { ok: false, reason: 'error → auto-rotate failed → waiting_human' }
        }
        await persist(entry)
      }
      await toHuman(entry, runtime, `轮次异常结束：${abnormal}` + (runtime.lastTurnEndReason ? (`｜根因：${String(runtime.lastTurnEndReason).slice(0, 160)}`) : ''),
        `项目 ${entry.displayName} 上一轮以 ${abnormal} 结束，是否人工检查后继续？`, `turn-${abnormal}-${runtime.round}`, { kind: 'turn-abnormal' })
      return { ok: false, reason: `turn/end kind=${abnormal} → waiting_human` }
    }

    const docFull = readDoc(r.documents.progressPath)
    // v0.4.19k：一轮正常完成 = 会话健康，error 连击清零
    runtime.errorStreak = 0
    const erKept = emptyTail ? runtime.errorRetry : null // T-84：空回答不算正常完成，连续次数先留着
    errorRetry.clear(runtime); turnWatch.onCompleted(runtime)
    if (!emptyTail) await taskFallback.onTurnCompleted(entry, runtime, r.config) // T-79：用备选做完一轮先试主模型，通了就切回；空回答不算做完
    // v0.4.85（批次 C1）：completed 轮同时清零续写连击（防失控计数只在连续截断间累计）
    runtime.continueStreak = 0
    if (!docFull.exists) {
      await toHuman(entry, runtime, '进度文档不存在', `进度文档丢失：${r.documents.progressPath}`, 'progress-missing', { kind: 'progress-missing' })
      return { ok: false, reason: 'progress document missing' }
    }
    /* 2026-12-01（独立审计 B1）：let 而非 const——轮末进度文档自动分卷后必须把 doc
     * 更新为新主文档，否则后面 pendingWaterline / inject 用旧 doc 重算水位，回滚分卷结果。 */
    let doc = readDelta(r.documents.progressPath, previousOf(runtime, docFull))
    // v0.4.41（2026-11-12 真机缺陷）：rebind（保存指令/配置触发 CACHE-MISS）把水位重置为
    // (hash='', length=0)。若不特判，下一轮 turn/end 的 readDelta 会把**整份进度文档**
    // 当成增量 → parseSignals 扫到**历史**里的【请求人工】/DONE 行（旧轮次的记录），
    // 误判「唯一待办是人工」→ 转 waiting_human 自动暂停（15:11:01 真机复现：
    // R2-308 轮末 delta 里根本没有标记，却因 rebind 后全量重扫命中 L348/922/937 的旧标记）。
    // 水位为空 = 「没有可信的旧边界」，此时与 hydrate 的「离线变更只对齐水位」同语义：
    // 只记录当前水位、本轮不解析任何信号，绝不派生人工/完成判定。
    // 文档被改写且旧全文不在内存（重启后）同样没有可信边界；两种情况都只对齐水位、不解析信号，
    // 但不能按空转处理——那会停派，只能等长停摆探活。
    const waterlineEmpty = !runtime.contentHash && !Number(runtime.contentLength || 0)
    const baselineLost = waterlineEmpty || doc.baselineKnown === false
    if (baselineLost) {
      doc.delta = ''
      setWaterline(runtime, doc)
      await persist(entry)
      const cause = waterlineEmpty ? 'empty' : 'rewritten'
      logEvent(entry, 'waterline-resync', { round: runtime.round, hash: doc.hash, length: doc.content.length, cause })
      log(`[engine] ${entry.id}: 没有可信的旧水位（${cause}），本轮只对齐水位不解析信号，照常续派`)
    }
    else if (doc.rewritten) {
      // 模型勾选清单、改错字、整理格式都会改到历史；只用新增行判信号，不因此停摆。
      logEvent(entry, 'doc-rewritten', { round: runtime.round, addedChars: doc.delta.length })
    }
    logEvent(entry, 'round-end', roundEndFields(runtime.round, doc.delta)) // T-88：每轮摘要里的「进度新增」

    const signals = parseSignals(doc.delta, doc.content, {
      doneMarker: r.config.dispatch.doneMarker,
      humanMarker: r.config.dispatch.humanMarker,
      handoffMarker: r.config.dispatch.handoffMarker,
    })
    const updateKey = `doc-${doc.hash}`

    // v0.4.12 协同：把本轮实施记录增量里的【协同】行搬到协同文档（插件独占写 + 写锁）。
    // 同步在判定之前：即使本轮转人工/DONE，模型写下的协同需求也要落进协同文档。
    const collabSync = await syncCollabFromProgress(entry, runtime, doc.delta)
    if (collabSync && collabSync.ok && (collabSync.added || collabSync.closed)) {
      logEvent(entry, 'collab-turn-sync', { added: collabSync.added, closed: collabSync.closed })
    }

    // v0.4.12「任务结束时先扫描协同文档是否更新」：一轮 turn/end 即一轮任务结束。
    // 相对上次扫描游标有变化（对端写了新协同内容）→ 置 pendingRead，
    // 下一次注入的固定指令末尾补「阅读协同条款」指示（本轮各分支都先扫到）。
    const collabScan = await scanCollabAtTurnEnd(entry, runtime)

    // ① 系统/总管自写块：全部来自已编排过的正文，不能当新进度（防编排自触发死循环）。
    if (signals.systemWrittenOnly) {
      setWaterline(runtime, doc)
      await persist(entry)
      logEvent(entry, 'skip-orchestrator-block', { bytes: signals.deltaBytes })
      return { ok: false, reason: '增量全是系统自写块，已跳过（不空转）' }
    }

    // ② 并行协助项：登记 + 单独通知，绝不转人工、绝不阻断链。
    if (signals.hasParallelAssist) {
      const known = new Set((runtime.parallelAssistItems || []).map(x => x.topic))
      const fresh = signals.assistItems.filter(x => !known.has(x.topic))
      if (fresh.length) {
        runtime.parallelAssistItems = [...(runtime.parallelAssistItems || []), ...fresh.map(x => ({
          topic: x.topic, at: iso(clock), round: runtime.round,
        }))].slice(-100)
        await emit(entry, runtime, {
          kind: 'parallel_assist',
          text: fresh.map(x => `- ${x.topic}`).join('\n'),
          updateKey: fresh.map(x => `assist-${hashText(x.topic)}`).join('|'),
        })
      }
    }

    // ②-2 转人工（T-73）：记进待人工清单 + 通知一次，绝不在这里暂停。
    // v0.4.137：顺手记下本轮新增了几条，交给下面③-2 判断「同一状态只停一次」。
    let handoffAdded = 0
    if (signals.hasHandoff) {
      const ho = await registerHandoffs({ entry, runtime, signals, updateKey,
        deps: { nowIso: () => iso(clock), persist: () => persist(entry), emit: (p) => emit(entry, runtime, p), logEvent: logEvent.bind(null, entry) } })
      handoffAdded = Array.isArray(ho && ho.added) ? ho.added.length : 0
    }

    // ③ 人工请求：协同转述块内的标记已在 parseSignals 剔除，不重复通知。
    if (signals.hasHumanRequest) {
      const text = signals.humanRequests.join(' | ').slice(0, 400)
      /* T-65：人工请求也登记进待人工清单（继续运行的和转 waiting_human 的都登记，
       * 人回来能一件一件处理，处理结果经「本轮补充」带回任务模型）。同一原文不重复登记。 */
      runtime.openHumanRequests = mergeRequests(runtime.openHumanRequests,
        [{ key: `r:${hashText(text)}`, kind: 'request', text, round: runtime.round, at: iso(clock) }],
        // v0.4.140：满了 50 条上限时最旧的会被挤掉——记一条日志，别让人发现「总数对不上」却查不到原因。
        { onDrop: (n) => logEvent(entry, 'human-request-dropped', { round: runtime.round, dropped: n, openBefore: (runtime.openHumanRequests || []).length }) })
      // v0.4.19e 方案 B（用户授权）：自指涉软防护。
      // 模型把"进度文档里讨论/登记该标记本身"的段落当成真实人工请求写回时，
      // 正文会带元讨论特征（误判、自激、复现路径、第 N 次出现、登记等），或与主进度
      // 文档最新段高度重合——这类不是新的人工请求，不该转 waiting_human 反复打扰。
      // 降级为 stalled（不通知、不阻断链），记一条 self-reference 日志便于追溯。
      const META_RE = /误判|自激|复现路径|第\s*\d+\s*次出现|登记在案|该标记|请求人工符号|正反馈|自我指涉|被讨论的符号/
      // 注意：不能用「与文档末尾重合」判定——本轮 delta 本身就在文档末尾，恒真会误伤真实请求。
      const selfRef = META_RE.test(text)
      if (selfRef) {
        setWaterline(runtime, doc)
        await persist(entry)
        logEvent(entry, 'self-reference', { round: runtime.round, textHead: text.slice(0, 80) })
        logBlock(entry, 'blocking', {
          reason: 'human_request_self_reference',
          text,
          hint: '该人工请求正文是在讨论/登记请求人工符号本身，降级处理：不转 waiting_human、不发通知，轮末继续正常判定与派发',
        })
        // v0.4.19z-12（真机停摆缺陷，用户 2026-11-10「为什么没继续」）：
        // 此前这里 return —— 注释写「不阻断链」实现却是断链：水位已消费、又不派下一轮，
        // pendingPrompt 为空，tick 无从补投 → 任务假 running 实停摆（rebind 换文档后
        // 增量含历史元讨论字样必触发）。现在只记日志，落到下方 else 之外继续正常轮末判定。
      } else {
        setWaterline(runtime, doc)
      // v0.4.19z-9（用户 2026-11-10 指令④）：人工请求 ≠ 必须停。
      // 只有「人工是唯一待办」才转 waiting_human + 暂停；如果模型同时给出了
      // 可继续的非人工下一步（nextSuggestion 不含等待/人工字样），则**只发飞书通知**，
      // 任务继续正常判定与派发——不能因为一件人工事把还能干的活一起停掉。
      const sug = String(signals.nextSuggestion || '').trim()
      // 等待类措辞：等人工/等待 X/等拍板/等反馈/等回复/等提供/阻塞/暂停——
      // 这些都意味着「下一步就是等」，没有可继续的非人工工作。
      // v0.4.97（docs/19 T-64 要求 1）：正则原样搬进 block-policy.js（单一来源），此处改调它。
      const sugIsWaiting = isWaitingSuggestion(sug)
      if (sug && !sugIsWaiting) {
        await emit(entry, runtime, {
          kind: 'human_request',
          text: `（继续运行）人工待办：${text.slice(0, 200)}；非人工工作继续：${sug.slice(0, 120)}`,
          question: `项目 ${entry.displayName} 有一件需要人工处理的事（任务未暂停，仍在继续）：${text.slice(0, 200)}`,
          updateKey,
        })
        logEvent(entry, 'notify', { kind: 'human-request-continue', round: runtime.round, next: sug.slice(0, 120) })
        /* v0.4.95：与 toHuman 同口径——继续运行的人工待办也要有可检索的原文日志行。 */
        logEvent(entry, 'human_request', { round: runtime.round, text: String(text || '').slice(0, 300), context: '（继续运行，非人工待办不暂停）', notified: false })
        // 水位已消费，这里 return 就没人再派下一轮（tick 只能等长停摆探活），必须落到下方正常判定与派发。
      } else {
        await toHuman(entry, runtime, text, `项目 ${entry.displayName} 请求人工协助：${text}`, updateKey,
          { text, context: String(doc.delta || '').slice(-3000), kind: 'request' })
        return { ok: false, reason: 'human request → waiting_human' }
      }
      } // v0.4.19z-12 else 结束：自指涉时直接落到这里继续后续判定
    }

    /* ③-2 转人工是否该停（T-73）：只有「剩下的任务都在等人」或「清单堆到 20 项」才停，本轮另有【请求人工】时由③决定。
     * v0.4.137（016 自锁）：人点「继续」不会改变积压条数，旧实现下一轮又因同一个理由停，
     * 于是「继续→跑一轮→又停」无限循环（016 历史 55 次 to-human-pause，多是同一批 31 项）。
     * 现在把上次停的理由/条数记进 runtime.handoffPause，同状态同条数且本轮无新增时按住不停，
     * 继续派发让任务去干不依赖人工的活；真正原地打转交给 emptyRounds/stuckLimit/silentStall。 */
    {
      const openH = countOpenHandoffs(runtime.openHumanRequests)
      /* v0.4.138：清单被处理干净后，上次暂停的签名就失效了——和 blockPause 对称。
       * 否则「清空 → 重新攒到同样条数、同样理由」会被旧签名误 suppress，明明是新一批积压却按住不停。 */
      if (!openH && runtime.handoffPause) runtime.handoffPause = null
      const hd = decideHandoff({ openCount: openH, addedCount: handoffAdded, maxOpen: 20,
        nextSuggestionIsWaiting: isWaitingSuggestion(signals.nextSuggestion), hasHumanRequest: signals.hasHumanRequest,
        lastPause: runtime.handoffPause || null })
      if (hd.pause) {
        setWaterline(runtime, doc)
        runtime.handoffPause = { reason: hd.reason, openCount: openH, addedCount: handoffAdded, round: runtime.round, at: iso(clock) }
        const pt = handoffPauseText(hd.reason, runtime.openHumanRequests)
        await toHuman(entry, runtime, pt, `项目 ${entry.displayName} 剩下的都在等人处理：${hd.reason}`, updateKey, { text: pt, context: String(doc.delta || '').slice(-3000), kind: 'handoff' })
        return { ok: false, reason: 'handoff → waiting_human' }
      }
      if (hd.suppressed) {
        logEvent(entry, 'handoff-pause-suppressed', { round: runtime.round, reason: hd.suppressed, open: openH, added: handoffAdded })
        log(`[handoff] 同一状态已停过（${hd.suppressed}，${openH} 项，本轮无新增）——本次按住不停，继续派发`)
      }
    }

    // ④ DONE：可选确定性验证，通过才收尾。
    if (signals.done) {
      const verify = await runVerify(entry, r.config)
      if (!verify.ok) {
        setWaterline(runtime, doc)
        const tail = String(verify.output || '').slice(-200)
        await toHuman(entry, runtime, `DONE 已写但确定性验证未通过：${verify.reason || verify.status}${tail ? `；输出末尾：${tail}` : ''}`,
          `项目 ${entry.displayName} 声明完成但验证未通过，是否人工确认？`, updateKey, { kind: 'verify-failed' })
        return { ok: false, reason: 'verify failed → waiting_human' }
      }
      /* T-78：没有验证命令时，任务模型自己写的 DONE 先核对再算数（规则见 done-check.js）；不算数就带着核对要求照常往下派发。 */
      const dj = judgeDone({ verify, signals, runtime, enabled: r.config.dispatch.doneConfirm, documents: r.documents,
        openBlocks: (runtime.openBlocks || []).length, openHandoffs: countOpenHandoffs(runtime.openHumanRequests) })
      if (!dj.accept) {
        if (dj.claim) runtime.doneClaimRound = Number(runtime.round || 0)
        runtime.pendingCorrection = [String(runtime.pendingCorrection || ''), dj.note].filter(Boolean).join('\n\n')
        runtime.lastNote = '任务模型写了 DONE，但没有验证命令可以确认：已要求它对照计划核对，这一轮不按完成处理'
          + (isDoneCheckAtCap(runtime, r.config.dispatch.maxRoundsPerTask || 100) ? '；已到轮次上限，核对这一轮照常派发，核对后没确认完成就停在上限转人工' : '')
        logEvent(entry, 'done-suspect', { round: runtime.round, doneRound: signals.doneRound, reason: dj.reason })
        signals.done = false
      }
    }
    if (signals.done) {
      setWaterline(runtime, doc)
      runtime.phase = 'done'
      runtime.doneAt = iso(clock)
      runtime.doneRound = signals.doneRound
      // 完成不是错误：运行改为停止，清空上次门禁拒绝（例如 phase=done）。
      /* 审计中等（2026-11-30）：turn-end 完成停链也要释放人工待办——waiting_human 时轮
       * 正常跑完（或人工介入后跑完），旧实现不清 humanRequest/humanSince，面板「待人工」
       * 格一直显示已过时的请求原文。与 start/resume（v0.4.96）同口径走释放口。 */
      releaseHumanWait(runtime)
      markStopped(runtime, '任务已完成，运行已停止。点「开始」重新开始。', iso(clock))
      runtime.lastError = ''
      runtime.lastNote = `任务已完成（DONE ${signals.doneRound}）` // T-106（docs/63）：面板「最近备注」和汇总的「备注」都读它，不能留着核对前那句
      runtime.pendingPrompt = ''
      runtime.pendingPhase = ''
      runtime.pendingWaterline = null
      await persist(entry)
      await emit(entry, runtime, { kind: 'done', text: `任务已完成（DONE ${signals.doneRound}）`, updateKey })
      logEvent(entry, 'done', { round: signals.doneRound })
      await collabRing.passOnFinish(entry, runtime) // T-93：串行持令牌的一方完成时把令牌交出去
      return { ok: true, action: 'done' }
    }

    // ⑤ 无实质增量：消费水位，连续超限转人工；空转也是纠偏触发点之一。
    if (!baselineLost && (!doc.changed || !signals.hasSubstantive)) {
      // T-84：这一轮以空回答结束 → 按模型服务故障等待重试，不计入空转
      const emptyOut = emptyTail ? await emptyReply.onEmptyRound(entry, runtime, r.config, emptyTail, erKept) : null
      if (emptyOut) return emptyOut
      runtime.emptyRounds = Number(runtime.emptyRounds || 0) + 1
      setWaterline(runtime, doc)
      await persist(entry)
      if (runtime.emptyRounds >= (r.config.dispatch.emptyRoundLimit || 3)) {
        await toHuman(entry, runtime, `连续 ${runtime.emptyRounds} 轮无实质进展`,
          `项目 ${entry.displayName} 连续 ${runtime.emptyRounds} 轮没有写入实质进展，是否人工介入？`, updateKey, { kind: 'no-progress' })
        return { ok: false, reason: 'empty rounds → waiting_human' }
      }
      // onStall 触发档：只在空转时做一次项目经理 LLM 分析。
      if (correction && r.config.correction.enabled && r.config.correction.trigger === 'onStall') {
        const c = await correction.analyze({
          entry, entryCfg: r.config, runtime, delta: doc.delta, reason: 'stall',
          ...correctionContextOf(r, runtime, docFull),
        })
        const a = c.analysis || {}
        if (c.supplement) {
          // 必须进 pendingCorrection：只写 supplements 历史的话下方「空轮送达」不会派发，建议永远到不了任务模型。
          runtime.supplements = [...(runtime.supplements || []), c.supplement].slice(-100)
          runtime.pendingCorrection = c.supplement
          runtime.lastCorrection = { round: Number(runtime.round || 0), text: String(a.correction || '') }
          await persist(entry)
          await emit(entry, runtime, { kind: 'correction', text: c.supplement, updateKey: `corr-${hashText(c.supplement)}` })
        }
        if (!c.skipped || c.degraded) {
          logEvent(entry, 'correction', {
            round: runtime.round,
            outcome: c.supplement ? 'supplement' : (c.degraded ? 'degraded' : (a.inconsistent ? 'inconsistent' : (a.held ? 'held' : 'no-need'))),
            trigger: 'onStall', roundText: `第 ${Number(runtime.round || 0) + 1} 轮纠偏（空转触发）`,
            usage: a.usage || (c && c.usage) || null,
            provider: r.config.correction.provider, model: r.config.correction.model,
            reason: String(c.reason || ''), ...correctionLogFields(a),
            verdict: c.degraded ? `降级：${c.reason}` : correctionVerdict(a),
            ...(c.supplement ? { text: String(c.supplement).slice(0, 500) } : {}),
          })
        }
      }
      /* v0.4.65（TP·011 2h20m 卡死实证）：被拒申请的解决方案（pendingGateAdvice）
       * 只随「下一轮注入」送达；若被拒后模型空转（没写文档），这里静默 return →
       * advice 永远送不出 → 模型不知道被拒 → 永远空转 → 假 running 实卡死。
       * 修复：有待送达的会话外结论（advice/纠偏/校准）时，空转轮也照常走派发，
       * 把建议带给任务模型（guard.check 照常把关：额度/暂停/终态全部生效）。
       * 空转计数语义不变：emptyRounds 照常累计，连续超限仍转人工。 */
      const hasPendingAdvice = Boolean(
        String(runtime.pendingGateAdvice || '')
        || String(runtime.pendingCorrection || '')
        || String(runtime.pendingPlanCalibration || ''))
      if (hasPendingAdvice && String(runtime.runStatus || '') === 'running') {
        logEvent(entry, 'empty-round-notify', {
          round: runtime.round,
          note: '本轮无文档增量，但有待送达的审批建议/纠偏/校准 → 照常派发以送达（否则闭环死锁）',
        })
        // 与 ⑥ 主派发同口径构造（dispatchText；firstRound=false 走短触发+supplement）
        const dispatchedText = dispatchText({
          instructionText: r.instructionText,
          firstRound: Number(runtime.sessionRound || 0) <= 0,
          supplement: [String(runtime.pendingGateAdvice || ''), String(runtime.pendingCorrection || ''), String(runtime.pendingPlanCalibration || '')]
            .filter(Boolean).join('\n'),
          identity: identityOf(entry, runtime), collab: collabOf(entry, runtime),
          collabReadHint: collabReadHintOf(entry, runtime),
        })
        const gateRetry = guard.check({
          entryCfg: r.config, runtime, docChanged: true,
          agentStatus: host.statusOf(runtime.sessionId),
        })
        /* 2026-12-01（独立审计 B3）：空轮送达建议也不能插队——有人工排队指令时让路，
         * 建议留在 pending 里等队列清空后随下一轮送达（闭环不会丢，只是延后）。 */
        const adviceHeld = gateRetry.ok ? await queueHeld(entry, runtime) : false
        if (gateRetry.ok && !adviceHeld) {
          return await guard.withInFlight('entry:' + entry.id, async () => {
            const inj = await inject(entry, runtime, dispatchedText.text, 'execution_injected', {
              note: 'empty-round advice delivery', doc, keepEmptyRounds: true,
            })
            /* v0.4.72（缺陷修复）：清空守卫与主派发统一为「本轮 supplement 确已送达」。
             * dry-run（inj.ok=true 但从未真正发出）与 orphan-rebind（inj.ok=true 但送达的
             * 是新会话首轮固定指令、不带 supplement）都不能消费 pending，否则建议被
             * 静默丢失（dry-run 模式下 advice 每轮都被清、永远送不出）。 */
            const adviceDelivered = inj.ok && !inj.dryRun && inj.orphanRebound !== true
            if (adviceDelivered) {
              runtime.pendingGateAdvice = ''
              runtime.pendingCorrection = ''
              runtime.pendingPlanCalibration = ''
              await persist(entry)
            }
            return { ...inj, action: inj.ok ? 'injected' : 'failed', scene: 'empty-round-advice' }
          })
        }
        logEvent(entry, 'defer-dispatch', {
          reason: adviceHeld ? 'empty-round advice delivery 被排队指令挂起（建议留 pending，队列清空后送达）'
            : `empty-round advice delivery 被 gate 拒：${gateRetry.reason}`,
          round: runtime.round, queueHeld: adviceHeld,
        })
      }
      /* T-76（docs/19 后继卡 · 2026-11-19 TP·015 实证）：空轮不得**无声**返回。
       * 旧实现在「无待送达监督建议」时直接 return，一行日志都不写：夜间 DLL 02:33 那轮
       * 就这样凭空消失，事后完全无法区分「模型这轮没产出」与「插件根本没派发」——
       * 停摆排查只能靠猜。这里补一条留痕（round / 排队挂起状态 / 是否有待派发指令），
       * 并在界面 lastNote 留一句。**不改变「空轮不派发」的语义**：空轮立刻重派只会烧轮次，
       * 续派仍由 tick 的停摆自愈负责（T-75 已保证那条路不会被 queueHeld 永久屏蔽）。 */
      runtime.lastNote = `轮末无文档增量，本轮不派发（轮次 ${runtime.round}，排队挂起=${runtime.queueHeld === true}）`
      logEvent(entry, 'empty-round-skip', {
        round: runtime.round, queueHeld: runtime.queueHeld === true,
        pendingPrompt: Boolean(runtime.pendingPrompt), hasPendingAdvice: false,
        hint: '空轮静默跳过：不派发（避免空转烧轮次），续派交给 tick 停摆自愈',
      })
      await persist(entry)
      return { ok: false, reason: 'no substantive delta（不推进，水位已消费）' }
    }

    runtime.nextSuggestion = signals.nextSuggestion || ''

    // ⑤.9 阻塞点处置（v0.4.19z-3 → v0.4.97 docs/19 T-64 重构）：
    // 旧语义「见 ## 阻塞点 就暂停整条链」改为策略函数 decideBlockAction 统一裁决：
    //   auto-decide = 勾选自动裁决且未被拒（原分支原样保留，最优先）；
    //   continue    = 没开自动裁决、下一步可继续（非等待措辞）、未关闭清单未满
    //                 → 只登记这一项 + 发一条通知，任务链继续跑不依赖它的任务；
    //   pause       = 其余（下一步就是等 / 清单满 / 自动裁决被拒）→ 原暂停分支原样保留。
    // openBlocks 是「未关闭阻塞点清单」（T-64 新增 runtime 字段）：被卡的任务原样放着，
    // 不替人做决定、不绕过去做；closedBlockCount>0 时从末尾移除已关闭的（progress.js 提供）。
    // 只暂停/不转 waiting_human 终态/不清水位的语义保持（人工处理完点「继续」从原水位补投）。
    // 与 ⑥ 跷跷板互补：阻塞点是「模型已明说卡住」，跷跷板是「反复空转」——两条路都收口到暂停。
    if (signals.hasBlock !== true) runtime.autoDecideStreak = 0
    /* T-65：改为每轮按全文重算未关闭阻塞点清单（替换 T-64 的「按关闭标题条数从末尾减」）。
     * 重算比增减稳：人工手工编辑文档、追加没写名字的关闭段时，增减会计错，重算不会。
     * 同一项沿用首次登记的 round/at（人看到的「等了多久」不能因为重算被刷新成 0）。 */
    const recomputedAll = openBlocksOf(String(docFull.content || ''))
    /* v0.4.143（用户 2026-12-06「有些待办我可能在其他地方处理过了」）：人工点「直接清除」的阻塞点进
     * runtime.dismissedBlocks，重算时滤掉——否则下一轮又从进度文档全文里长回来，清了等于没清。
     * 过滤只作用于「清单与处置策略」；recomputedAll 留作回查本轮阻塞点的规范键（见下面 matchedBlockKey）。 */
    /* v0.4.146：清除记录要随「文档里真的关掉了」回收。
     * 否则记录只按名字（n:<名字>）永久生效：模型把这条关闭、之后又重开一个同名的新阻塞点，
     * 新问题会被旧记录一起吞掉——人永远看不到它，而且没有任何提示。
     * 判据两条，任一条成立即回收：
     *   ① 这条键已不在重算结果里 —— 文档里已经关了（或改写成了别的事）；
     *   ② 正文对不上 —— 名字相同但内容变了，说明是重开的新问题，不该被旧记录盖住。
     * 反过来，只要它还开着、正文也没变，就必须继续盖住（否则下一轮又长回来，清了等于没清）。 */
    const openByKey = new Map(recomputedAll.map(b => [b && b.key, b]).filter(([k]) => k))
    if (Array.isArray(runtime.dismissedBlocks) && runtime.dismissedBlocks.length) {
      const kept = runtime.dismissedBlocks.filter((d) => {
        const hit = openByKey.get(dismissedKeyOf(d))
        if (!hit) return false
        const before = String((d && typeof d === 'object' && d.text) || '').trim()
        /* 旧记录没存正文（v0.4.143 只存键）：无法比对，保守地继续盖住。 */
        if (!before) return true
        return String(hit.text || '').trim().slice(0, 200) === before
      })
      if (kept.length !== runtime.dismissedBlocks.length) {
        const dropped = runtime.dismissedBlocks.length - kept.length
        runtime.dismissedBlocks = kept
        logEvent(entry, 'run-control', { action: 'dismiss-recycled', dropped, round: runtime.round })
      }
    }
    const dismissed = dismissedBlockSet(runtime)
    const recomputed = recomputedAll.filter(b => !dismissed.has(b.key))
    /* P1-5：重算会覆盖 runtime.openBlocks，先把上一轮的键留下来（判「本轮新出现」要用重算前集合）。 */
    const prevOpenKeys = new Set((Array.isArray(runtime.openBlocks) ? runtime.openBlocks : [])
      .map(b => b && b.key).filter(Boolean))
    if (recomputed.length || (Array.isArray(runtime.openBlocks) && runtime.openBlocks.length)) {
      const prev = new Map((Array.isArray(runtime.openBlocks) ? runtime.openBlocks : []).map(b => [b && b.key, b]))
      runtime.openBlocks = recomputed.map(b => ({
        key: b.key, name: b.name, text: b.text.slice(0, 400),
        round: prev.get(b.key)?.round ?? runtime.round, at: prev.get(b.key)?.at ?? iso(clock),
      })).slice(-50)
      /* v0.4.155：每轮顺手清理「已经不在清单里」的自动裁决记账。
       * 原来只在授权那一刻过滤，于是任务跑一段之后 autoDecidedBlocks 会攒一堆早已关闭的旧键
       * （实测 p-1a2b3c4d 攒到 16 条而清单只剩 1 项）。它本身不影响正确性（匹配靠键），
       * 但会让「已授权多少项」这类统计失真，也白白撑大 runtime 文件。 */
      if (Array.isArray(runtime.autoDecidedBlocks) && runtime.autoDecidedBlocks.length) {
        const liveKeys = new Set(runtime.openBlocks.map(b => String((b && b.key) || '')).filter(Boolean))
        const pruned = runtime.autoDecidedBlocks.filter(k => liveKeys.has(String(k || '')))
        if (pruned.length !== runtime.autoDecidedBlocks.length) runtime.autoDecidedBlocks = pruned
      }
      await persist(entry)
      if (Number(signals.closedBlockCount || 0) > 0) logEvent(entry, 'run-control', { action: 'block-closed', remaining: runtime.openBlocks.length, round: runtime.round })
      /* v0.4.137：清单清空就把暂停签名一起清掉，否则「关掉又重开同一个阻塞点」会被当成
       * 状态没变而按住不停（签名只由键集合+理由组成，本身分不出「重开」）。 */
      if (!runtime.openBlocks.length && runtime.blockPause) runtime.blockPause = null
      /* T-65 要求 7：超过 24 小时没处理的项 → 每天最多一条汇总通知（updateKey 带日期，靠现有去重兜住）。
       * v0.4.150：已被自动裁决授权出去的阻塞点不算「没处理」——它们不需要人动手，
       * 还把它们计入「有 N 项超过 24 小时没处理」，人收到提醒去点却发现没什么要做的。 */
      const autoDecidedNow = autoDecidedBlockSet(runtime, (r.config.decision || {}).enabled === true)
      const staleCandidates = [
        ...runtime.openBlocks.filter(b => b && !autoDecidedNow.has(String(b.key || ''))),
        ...(Array.isArray(runtime.openHumanRequests) ? runtime.openHumanRequests : []),
      ]
      const staleN = staleCount(staleCandidates, Number(clock()))
      if (staleN > 0) await emit(entry, runtime, { kind: 'human_request', text: `待人工清单里有 ${staleN} 项超过 24 小时没有处理，面板「待人工」里可以逐项处理`, updateKey: `human-stale-${ymdOf(clock)}` })
    }
    const blockRunning = String(runtime.runStatus || '') === 'running'
    /* v0.4.128（P1-5 正确性）：统一阻塞点键空间。
     * openBlocksOf 给出的键是 `n:<名字>` / `h:<正文哈希>`，而这里原来用裸
     * hashText(blockItems) 去比——两套键空间永不相等，于是：
     *   ① continue 分支的 `already` 恒为 false，每一轮都白 persist + 白 emit
     *      （靠 notify.js 的永久 updateKey 才没让人看到重复通知）；
     *   ② block-policy 的「清单没满」判定把当前这一项当成额外一项，到顶时提前一轮暂停；
     *   ③ autoDecidedBlocks 存的是裸哈希，与清单里的键对不上。
     * 修法：先用正文回查本轮这一项在清单里的**规范键**，查不到才退回归一化哈希。
     * 名字键跨轮稳定，同一个人工待办改名后仍能对上（这正是 openBlocksOf 的设计）。 */
    const blockFpRaw = hashText((signals.blockItems || []).join('\n'))
    /* 兜底键加 `x:` 前缀，与 openBlocksOf 的 `n:`/`h:` 分开命名空间——否则裸哈希与 `h:` 哈希
     * 混在同一字段里，人看清单时分不清哪条是「清单键」哪条是「临时指纹」。 */
    const blockFpHash = `x:${blockFpRaw}`
    /* 用正文首行回查清单里的规范键（归一规则在 human-items.blockKeyOfFirstLine 里，好单测）。 */
    /* v0.4.143：回查要在「未过滤」的集合上做——被人工清除的项已不在 runtime.openBlocks 里，
     * 拿它回查会查不到，blockKey 退回临时指纹后，下面的 continue 分支又会把它当新项登记回来。
     * 两份合起来查：文档重算结果（含已清除项）+ runtime 里已有的项（兼容直接构造 runtime 的旧运行时/测试）。 */
    const lookupBlocks = recomputedAll.slice()
    for (const b of (Array.isArray(runtime.openBlocks) ? runtime.openBlocks : [])) {
      if (b && b.key && !lookupBlocks.some(x => x && x.key === b.key)) lookupBlocks.push(b)
    }
    const matchedBlockKey = blockKeyOfFirstLine(lookupBlocks, (signals.blockItems || [])[0])
    const blockKey = matchedBlockKey || blockFpHash
    /* 本轮这一项已被人工清除 → 整段阻塞点处置都跳过（不暂停、不登记、不通知）。 */
    const blockDismissed = Boolean(matchedBlockKey) && dismissed.has(matchedBlockKey)
    /* 迁移兼容：旧版本往 autoDecidedBlocks 里存的是裸哈希。升级当轮若拿不到规范键，
     * 「同一阻塞点只自动裁决一次」会失效、白多裁一轮——把旧裸哈希就地译成规范键。 */
    const decidedList = (Array.isArray(runtime.autoDecidedBlocks) ? runtime.autoDecidedBlocks : [])
      .map(k => (matchedBlockKey && (k === blockFpHash || k === blockFpRaw) ? matchedBlockKey : k))
    const blockAction = decideBlockAction({
      hasBlock: signals.hasBlock === true,
      blockKey,
      nextSuggestion: signals.nextSuggestion,
      decisionEnabled: r.config.decision?.enabled === true,
      decided: decidedList,
      streak: Number(runtime.autoDecideStreak || 0),
      maxStreak: AUTO_DECIDE_MAX_STREAK,
      openBlocks: Array.isArray(runtime.openBlocks) ? runtime.openBlocks : [],
      maxOpen: 5,
      /* v0.4.147：把本轮这一项的正文交给策略层——无名阻塞点的键会随正文变长而变，
       * 靠它把「同一个卡点被重写一次」认出来，避免反复授权、防循环刹车失效。 */
      currentBlockText: String((signals.blockItems || []).join('\n') || ''),
      /* v0.4.137：把上次因阻塞点暂停的签名带进去，同一状态不重复停（详见 block-policy.js 注释）。 */
      lastPause: runtime.blockPause || null,
    })
    if (blockRunning && !blockDismissed && (blockAction.action === 'auto-decide' || blockAction.action === 'pause' || blockAction.action === 'continue')) {
      const blockText = String(signals.blockItems[0]
        || (Array.isArray(runtime.openBlocks) && runtime.openBlocks.length ? runtime.openBlocks[0].text : '')
        || '')
      const dc = r.config.decision || {}
      const decided = Array.isArray(runtime.autoDecidedBlocks) ? runtime.autoDecidedBlocks : []
      const streak = Number(runtime.autoDecideStreak || 0)
      if (blockAction.action === 'auto-decide') {
        /* 勾选了「自动裁决」：按保存的裁决方向授权任务模型自行裁定，照常派发不暂停。
         * 防循环：同一个阻塞点只自动裁决一次；连续 AUTO_DECIDE_MAX_STREAK 轮都出现阻塞点就改回暂停等人。
         * v0.4.147：一次可以把清单里所有还没裁过的项一起授权（targets），不再只裁当轮新出现的那一项。 */
        const direction = DECISION_DIRECTIONS[dc.direction] ? dc.direction : 'recommend'
        const targets = (Array.isArray(blockAction.targets) && blockAction.targets.length)
          ? blockAction.targets
          : [blockKey]
        /* v0.4.151：容量必须与 openBlocks 同口径（50），否则清单超过 20 项时，先授权的那些被挤掉——
         * 它们就又回到「待人工」里，而且每个 tick 都会重新授权一遍（永远清不干净）。
         * 另外顺手只留「还在清单里」的键：磁盘上的记账不该无限攒已经不存在的项。 */
        const keepKeys = new Set((Array.isArray(runtime.openBlocks) ? runtime.openBlocks : []).map(b => String((b && b.key) || '')).filter(Boolean))
        const mergedDecided = [...decided, ...targets.filter(k => k && !decided.includes(k))]
          .filter((k, i, arr) => arr.indexOf(k) === i)
          .filter(k => !keepKeys.size || keepKeys.has(k))
        runtime.autoDecidedBlocks = mergedDecided.slice(-50)
        runtime.autoDecideStreak = streak + 1
        /* 建议里点名裁了哪几项，任务模型才知道这些阻塞点已经被授权、不必再等人工。 */
        const targetNames = targets
          .map((k) => {
            const hit = (Array.isArray(runtime.openBlocks) ? runtime.openBlocks : []).find(b => b && b.key === k)
            return String((hit && (hit.name || hit.text)) || '').slice(0, 40)
          })
          .filter(Boolean)
        setGateAdvice(entry, { tool: '自动裁决' }, buildDecisionAdvice({ direction, auto: true })
          + (targetNames.length ? `\n\n本次已自动裁决的阻塞点（${targetNames.length} 项）：${targetNames.join('、')}。` : ''), {
          scene: 'blocker-decision', direction, directionLabel: DECISION_DIRECTIONS[direction],
          block: signals.blockItems.join('\n') || targetNames.join('\n'),
        })
        await persist(entry)
        logEvent(entry, 'run-control', { action: 'block-auto-decide', direction, streak: runtime.autoDecideStreak, count: targets.length, round: runtime.round })
        await emit(entry, runtime, {
          kind: 'block',
          text: `已按裁决方向「${DECISION_DIRECTIONS[direction].split('：')[0]}」自动裁决 ${targets.length} 项阻塞点并继续：${blockText.slice(0, 200)}`,
          updateKey: `block-${hashText(targets.join('|') + blockText)}`,
        })
        log(`[engine] ${entry.id} 检测到阻塞点 → 按裁决方向 ${direction} 自动裁决并继续派发`)
      } else if (blockAction.action === 'pause') {
        runtime.autoDecideStreak = 0
        // v0.4.137：记下本次暂停签名，下一轮同状态不再重复停（否则「继续→跑一轮→又停」）。
        runtime.blockPause = {
          signature: String(blockAction.signature || ''),
          refused: String(blockAction.refused || ''),
          open: (Array.isArray(runtime.openBlocks) ? runtime.openBlocks : []).length,
          round: runtime.round,
          at: iso(clock),
        }
        setWaterline(runtime, doc)
        markPaused(runtime, 'auto', '检测到「## 阻塞点」（唯一待办需人工/外部处理）'
          + (blockAction.refused ? `，${blockAction.refused}，不再自动裁决` : '') + '，已自动暂停派发；处理完点「继续」恢复', iso(clock))
        await persist(entry)
        logEvent(entry, 'run-control', {
          action: 'block-auto-pause', from: 'running', to: 'paused', round: runtime.round,
          ...(blockAction.refused ? { autoDecideRefused: blockAction.refused } : {}),
        })
        logBlock(entry, 'block_auto_pause', {
          round: runtime.round,
          block: blockText.slice(0, 400),
          hint: '进度文档出现 ## 阻塞点 → 唯一待办是人工/外部依赖，自动暂停省轮次预算；点「继续」恢复'
            + (blockAction.refused === '剩下的任务都在等人工裁决' ? '（其余未关闭阻塞点的下一步都是等待类）' : ''),
        })
        await emit(entry, runtime, {
          kind: 'block',
          text: `进度文档出现「## 阻塞点」，已自动暂停：${blockText.slice(0, 200)}`,
          updateKey: `block-${hashText(blockText)}`,
        })
        log(`[engine] ${entry.id} 检测到阻塞点 → 自动暂停（4.19z-3${blockAction.refused ? '：' + blockAction.refused : ''}）`)
        return { ok: true, action: 'block-auto-pause' }
      } else {
        /* v0.4.97（T-64 新增 continue 分支）：只登记 + 通知一次，任务链继续。
         * 不 return、不 setWaterline，落到后面的正常判定和派发（与自动裁决分支一致）。 */
        runtime.autoDecideStreak = 0
        runtime.openBlocks = Array.isArray(runtime.openBlocks) ? runtime.openBlocks : []
        /* P1-5：这里原来用 `b.key === blockKey` 判断「是否已登记」，而 openBlocks 在上面
         * 已按全文重算过——本轮这个阻塞点必然已在里面，所以 already 恒为 true，
         * 「登记 + 通知一次」的语义实际退化成「永不通知」。
         * 正确判据是「本轮重算之前它是否已存在」（prevOpenKeys）。
         * 重算路径已经把新项连同 round/at 写进清单并持久化，所以这里只在重算
         * 没覆盖到它时补登记，避免同一键在清单里出现两条。 */
        const already = prevOpenKeys.has(blockKey)
        if (!already) {
          if (!runtime.openBlocks.some(b => b && b.key === blockKey)) {
            runtime.openBlocks = [...runtime.openBlocks, {
              key: blockKey, text: blockText.slice(0, 400), round: runtime.round, at: iso(clock),
            }].slice(-50)
          }
          await persist(entry)
          await emit(entry, runtime, {
            kind: 'block',
            text: `（继续运行）进度文档出现「## 阻塞点」，这一项等人裁决，其余任务继续：${blockText.slice(0, 200)}`
              + (String(signals.nextSuggestion || '').trim() ? `；下一步：${String(signals.nextSuggestion).trim().slice(0, 120)}` : ''),
            updateKey: `block-${hashText(blockText)}`,
          })
        }
        logEvent(entry, 'run-control', {
          action: 'block-continue', round: runtime.round,
          next: String(signals.nextSuggestion || '').slice(0, 120),
        })
        logBlock(entry, 'block_continue', {
          round: runtime.round,
          block: blockText.slice(0, 400),
          hint: '进度文档出现 ## 阻塞点 → 计划里还有不依赖它的任务，任务链继续（这一项在未关闭清单里等人工裁决）',
        })
      }
    }
    /* v0.4.137：同一状态已停过 → 本次按住不停。只记日志便于追溯，不再 markPaused。 */
    if (blockRunning && blockAction.suppressed) {
      logEvent(entry, 'block-pause-suppressed', {
        round: runtime.round,
        reason: String(blockAction.suppressed || ''),
        open: (Array.isArray(runtime.openBlocks) ? runtime.openBlocks : []).length,
      })
      log(`[engine] ${entry.id} 阻塞点状态未变（${blockAction.suppressed}）→ 本次按住不停，继续派发`)
    }

    // ⑥ 跷跷板：同一问题连续 N 轮未解决 → 请求人工。
    // v0.4.19z-3（用户 2026-11-10 实测指出，第 2 次出现）：原实现把「轮次问题签名」取成
    // **最后一行实质内容**的 md5，而模型每轮都会写新的等待登记行（如「仍无拍板…第 N 轮」），
    // 行文一变签名就变 → stuckCount 每轮被重置为 1，永远达不到 stuckLimit。
    // 真机实证：p-1a2b3c4d 连续 17 轮同一件事（等人工拍板）无进展，stuckCount 却停在 1，
    // 守卫全程静默，白烧 17 轮预算。
    //
    // 修复：签名**只用 `## 下一步建议`** —— 固定指令保证它是「下一轮要做的那一件事」，
    // 正是「同一件事是否在推进」的直接度量。它连续 N 轮不变 = 跷跷板。
    // 不再回落到「最后一行实质内容」：problemKey 会剥掉数字，导致「第 2 轮进展」与
    // 「第 3 轮进展」被误判为同一问题（preflight 4.26 实测回归），正常推进的任务会被误暂停。
    // 因此：没有下一步建议 = 无法判定 → 不计数（stuck=0），保持旧行为不误伤。
    const suggestionKey_ = suggestionKey(signals.nextSuggestion || '')
    const stuck = suggestionKey_ ? guard.stuckCount(runtime, suggestionKey_) : 0
    runtime.lastProblemKey = suggestionKey_
    runtime.stuckCount = stuck
    /* v0.4.130（P1-7 正确性）：此处此前是 Math.max(2, Number(cfg || 2))，
     * 把配置层明确允许的 dispatch.stuckLimit=1 静默抬成 2 —— 用户填 1 想要
     * 「同一条建议第一次出现就转人工」，实际要等到第二次，配置与行为对不上，
     * 而 model-guide 写的「≥1，实际至少按 2」正是这个 bug 的自我描述。
     * 现在与 config 的 NUMERIC_ENTRY 钳制口径一致：min 1（0 在配置层就已被抬成 1）、
     * 上限 100、取整。显式 1 生效，缺字段回落 2（保持裸配置/测试的既有行为）。 */
    const stuckLimit = numOpt(r.config.dispatch.stuckLimit, 2, { min: 1, max: 100, round: true })
    if (suggestionKey_ && stuck >= stuckLimit) {
      setWaterline(runtime, doc)
      await toHuman(entry, runtime,
        `同一件事连续 ${stuck} 轮未推进（下一步建议始终是「${String(signals.nextSuggestion || '').slice(0, 80)}」）`,
        `项目 ${entry.displayName} 同一件事连续 ${stuck} 轮没有推进，是否人工介入？`, updateKey, { kind: 'no-progress' })
      return { ok: false, reason: 'stuck → waiting_human' }
    }

    // ⑦ 纠偏（默认关；逐项目独立）。
    // v0.4.19r（用户发现）：分析模型调用曾连续 aborted（免费档不稳定），且原内联 await
    // 会让轮末处理阻塞最多 timeoutMs（30s）。改为 fire-and-forget 后台分析：
    // 完成后把补充写进 runtime.supplements 并置 collabPendingRead 同级的「下轮注入」标记
    // （pendingCorrection），下一轮 buildExecution 自然带上；不再阻塞本轮收尾。
    // 竞态防护：同一时刻只允许一个在飞分析（runtime.correctionInFlight）。
    // v0.4.19z-13（用户 2026-11-10 实测「纠偏不触发了」）：correction.enabled=false 时此分支
    // 整体跳过、零日志——用户无法区分「被关闭」和「坏了」（真机事故：GUI 保存把 enabled 翻成
    // false，快照 139 触发点静默无记录）。补一条 disabled 提示日志（不刷屏，每轮一条）。
    if (correction && !r.config.correction.enabled) {
      // v0.4.20：关闭状态只记「状态变化」一条，避免每轮刷一条 disabled 日志。
      if (runtime.correctionDisabledLogged !== true) {
        runtime.correctionDisabledLogged = true
        logEvent(entry, 'correction', {
          round: runtime.round, outcome: 'disabled',
          roundText: `第 ${Number(runtime.round || 0) + 1} 轮（纠偏配置状态）`,
          note: '纠偏已关闭（correction.enabled=false）；多为配置面板保存覆盖所致，如需纠偏请在配置里重新开启。本状态只记录一次。',
        })
      }
    } else if (correction && r.config.correction.enabled && String(runtime.correctionInFlight || '') !== 'yes') {
      if (runtime.correctionDisabledLogged) { runtime.correctionDisabledLogged = false; await persist(entry) }
      /* v0.4.93（T-43）：先过节拍判定再置 inFlight——shouldAnalyze 现在是「距上次触发满
       * N 轮」语义（correctionLastRound 由 engine 触发时写回），旧取模在触发轮被打断时跳空。 */
      if (correction.shouldAnalyze(r.config, 'turn', runtime)) {
        /* 审计中等（纠偏丢轮，2026-11-29）：快照必须在写回 correctionLastRound 之前建——
         * analyze 内 shouldAnalyze 二次判定读同一口径；快照只带 round 会丢「上次纠偏轮」，
         * 退回旧取模口径后，距上次触发不满 every 整倍数的轮（跳空后）被静默 skipped，
         * 而 inFlight/lastRound 已写、这一轮纠偏永不补。先快照（带原值）再写回：
         * 若快照带刚写回的新值，二次判定差值恒 0 < every，会把所有纠偏全部 skip。 */
        const snapRuntime = { round: runtime.round, correctionLastRound: runtime.correctionLastRound }
        runtime.correctionInFlight = 'yes'
        runtime.correctionLastRound = Number(runtime.round || 0) + 1
      void correction.analyze({
        entry, entryCfg: r.config, runtime: snapRuntime, delta: doc.delta, reason: 'turn',
        ...correctionContextOf(r, runtime, docFull),
        /* v0.4.93（T-37）：双向知会 + 误报回流——把最近校准结论与执行者的误报留痕喂给纠偏。 */
        lastCalibration: runtime.lastCalibration && runtime.lastCalibration.text ? runtime.lastCalibration : null,
        misreportNotes: Array.isArray(runtime.misreportNotes) ? runtime.misreportNotes : [],
      })
        .then(async (c) => {
          const rt = runtimeOf(entry)
          rt.correctionInFlight = ''
          if (c.degraded) rt.lastNote = `纠偏降级：${c.reason}`
          // v0.4.19z-11（用户反馈「纠偏日志看不懂，要是具体结论」）：
          // 把模型的具体结论写进日志——direction/conclusion/correction + 一句人类可读摘要。
          // no-need 也要带结论；degraded 写降级原因。z-5 的三态留痕保持不变。
          const a = c.analysis || {}
          const verdictLine = correctionVerdict(a)
          if (c.supplement) {
            rt.supplements = [...(rt.supplements || []), c.supplement].slice(-100)
            rt.pendingCorrection = c.supplement
            rt.lastCorrection = { round: Number(rt.round || 0), text: String(a.correction || '') }
            /* v0.4.93（T-37）：self_check 自查降级留痕——模型自查后承认证据属在途态而改判
             * normal 时记录下来（日志可观测自查机制是否起作用）。 */
            if (a.selfDowngraded) {
              logEvent(entry, 'correction', { round: rt.round, outcome: 'self-check-downgraded', selfCheck: String(a.selfCheck || '').slice(0, 200) })
              log(`[correction] ${entry.id} self_check 自查降级：模型承认证据属在途/常态，结论改判 normal`)
            }
            await persist(entry)
            instantAdvice.push(entry, rt, r.config, 'correction') // S-2
            await emit(entry, runtime, { kind: 'correction', text: c.supplement, updateKey: `corr-${hashText(c.supplement)}` })
            logEvent(entry, 'correction', {
              round: rt.round, outcome: 'supplement', trigger: r.config.correction.trigger,
              usage: a.usage || null, // v0.4.41：分析模型本次用量（estimated=true 为粗估）
              ...answeredBy(c, r.config.correction), usageLogged: true,
              flags: (a.flags && a.flags.length) ? a.flags : [],
              ...correctionLogFields(a),
              verdict: verdictLine, text: String(c.supplement).slice(0, 500),
            })
            try { if (recordAttempts({ rt, entry, logEvent, scene: 'correction', round: rt.round, result: c, cfg: r.config.correction })) await persist(entry) } catch {}
            log(`[correction] ${entry.id} 异步纠偏完成，补充已存待下轮注入`)
          } else {
            await persist(entry)
            // v0.4.20（用户 2026-11-11 指令①）：「按轮数纠偏」——节拍跳过（未真正调用模型）
            // 不写 kind:correction 日志，避免日志里几乎每轮一条、看起来像隔几秒纠偏一次；
            // 只有真正调用分析模型（no-need / degraded / error / supplement）才留痕，
            // 且每条都带「第 N 轮」可读摘要，界面可按此核对纠偏节拍。
            const wasAnalyzed = !c.skipped || c.degraded || c.reason
            if (wasAnalyzed) {
              const roundLabel = `第 ${Number(rt.round || 0) + 1} 轮`
              logEvent(entry, 'correction', {
                round: rt.round, outcome: c.degraded ? 'degraded' : (a.inconsistent ? 'inconsistent' : (a.held ? 'held' : 'no-need')),
                usage: a.usage || (c && c.usage) || null, // v0.4.41：分析模型本次用量
                trigger: r.config.correction.trigger,
                everyNRounds: r.config.correction.everyNRounds || 5,
                // 人类可读的轮次说明（界面直接展示，不再让用户猜 round 字段）
                roundText: `${roundLabel}纠偏（${r.config.correction.trigger === 'rounds' ? `每 ${r.config.correction.everyNRounds || 5} 轮一次` : '按触发条件'}）`,
                ...answeredBy(c, r.config.correction), usageLogged: true,
                skipped: String(c.skipped || ''), reason: String(c.reason || ''),
                ...correctionLogFields(a),
                verdict: c.degraded ? `降级：${c.reason}` : verdictLine,
              })
              try { if (recordAttempts({ rt, entry, logEvent, scene: 'correction', round: rt.round, result: c, cfg: r.config.correction })) await persist(entry) } catch {}
            }
            log(`[correction] ${entry.id} ${c.degraded ? `降级：${c.reason}` : (c.skipped ? `节拍跳过（${c.skipped}）· 未调用模型 · 不写日志` : verdictLine)}`)
          }
        })
        .catch(async (e) => {
          try {
            const rt = runtimeOf(entry)
            rt.correctionInFlight = ''
            rt.lastNote = `纠偏异常：${String(e && e.message || e).slice(0, 120)}`
            logEvent(entry, 'correction', {
              round: rt.round, outcome: 'error',
              trigger: r.config.correction.trigger,
              provider: r.config.correction.provider, model: r.config.correction.model,
              reason: String(e && e.message || e).slice(0, 300),
            })
            await persist(entry)
          } catch {}
        })
      }
    }

    /* ⑦b 计划校准（v0.4.36，用户第 21 轮反馈①）：与纠偏并列的第二条低频会话外补全通道。
     * 职责分离：纠偏看「本轮增量是否偏离」，校准看「进度与计划是否脱节」。
     * 独立 inFlight（planCalibrationInFlight）与独立 pending（pendingPlanCalibration），
     * 避免与纠偏互相覆盖；异步 fire-and-forget，绝不阻塞本轮收尾。
     * 输入只读：进度文档全文（分节摘要）+ 计划文档全文（下一步摘录）+ 运行信号；
     * 输出只进 pendingPlanCalibration → 下一轮 buildExecution 的 supplement（末尾追加），
     * 由任务模型自己把建议追加到进度文档明文标记；插件**绝不写任何业务文档**、
     * 绝不改 goal/文档绑定/指令/collab（这些才会触发 CACHE-MISS）。
     * fail-safe：未配模型 / 调用失败 / 输出不可解析 / 抛异常 → 空建议、不阻塞链。 */
    if (planCalibration && r.config.plan && r.config.plan.enabled === true
        && String(runtime.planCalibrationInFlight || '') !== 'yes') {
      if (planCalibration.shouldCalibrate(r.config, runtime)) {
        /* 审计（同纠偏丢轮口径，2026-11-29）：快照先建（带 planCalibrationLastRound 原值）——
         * analyze 内 shouldCalibrate 二次判定要与引擎侧同口径；快照带刚写回的新值会让
         * 二次判定差值恒 0 < every，校准全部被静默 skipped。 */
        const snapRuntime = { round: runtime.round, planCalibrationLastRound: runtime.planCalibrationLastRound }
        runtime.planCalibrationInFlight = 'yes'
        /* v0.4.93（T-43）：记录本次触发轮次——shouldCalibrate 改为「距上次触发满 N 轮」
         * 判定（旧取模会在触发点被打断时跳空 20 轮，DLL 任务 round=34 实测 0 次校准）。 */
        runtime.planCalibrationLastRound = Number(runtime.round || 0) + 1
        const progressText = String(docFull.content || '')
        let planText = ''
        try {
          // planPath 留空 = 与进度同一份（registry.resolve 已把空 planPath 归一到 progressPath）。
          const planPath = r.documents.planPath || r.documents.progressPath
          planText = planPath ? String(readDoc(planPath).content || '') : ''
        } catch (e) { planText = '' }
        const snapSignals = {
          emptyRounds: Number(runtime.emptyRounds || 0),
          stuckCount: Number(runtime.stuckCount || 0),
          sessionRound: Number(runtime.sessionRound || 0),
        }
        void planCalibration.analyze({
          entry, entryCfg: r.config, runtime: snapRuntime,
          progressText, planText, signals: snapSignals,
          evidence: { docPaths: [r.documents.progressPath, r.documents.planPath] }, // E-1：代码实况不把进度、计划文档本身算作改动
          /* v0.4.93（T-37/T-38）：双向知会——把最近纠偏结论喂给校准；加进度正文末尾
           * 让它建议前核对正文（校准曾三次建议做已入库的活，因为只看标题看不到正文）。
           * v0.4.93（T-44）：这里原写 `.slice(-4096)`（UTF-16 码元硬编码），绕开 T-16
           * 已统一的「按 plan.tailKb 字节、用 tailBytes 不切断字符」口径：实测中文项目
           * 配置 4KB 时实传 7868 字节（1.92 倍），且同一个 analyze 里分节摘要已按字节截断。
           * 改为与 plan-calibration.js 同源的 maxBytes + tailBytes，配置生效、内容不删减。 */
          lastCorrection: runtime.lastCorrection && runtime.lastCorrection.text ? runtime.lastCorrection : null,
          progressTail: tailBytes(String(docFull.content || ''), Number(r.config.plan.tailKb || 24) * 1024),
        })
          .then(async (c) => {
            const rt = runtimeOf(entry)
            rt.planCalibrationInFlight = ''
            if (c.degraded) rt.lastNote = `计划校准降级：${c.reason}`
            if (c.supplement) {
              rt.pendingPlanCalibration = c.supplement
              rt.supplements = [...(rt.supplements || []), c.supplement].slice(-100)
              /* v0.4.93（T-37）：记录最近校准建议（供纠偏通道双向知会读取）。 */
              rt.lastCalibration = { round: Number(rt.round || 0), text: String((c.analysis || {}).suggestion || c.supplement).slice(0, 400) }
              await persist(entry)
              instantAdvice.push(entry, rt, r.config, 'plan') // S-2
              logEvent(entry, 'plan-calibration', {
                round: rt.round, outcome: 'supplement',
                everyNRounds: r.config.plan.calibrateEveryNRounds || 20,
                ...answeredBy(c, r.config.correction), usageLogged: true,
                drift: (c.analysis || {}).drift || '',
                suggestion: String((c.analysis || {}).suggestion || '').slice(0, 400),
                reason: String((c.analysis || {}).reason || '').slice(0, 300),
                doneCount: (c.analysis || {}).doneCount || 0,
                maxNumber: (c.analysis || {}).maxNumber || 0,
                usage: (c.analysis || {}).usage || null,
                roundText: `第 ${Number(rt.round || 0) + 1} 轮计划校准`,
                text: String(c.supplement).slice(0, 500),
              })
              try { if (recordAttempts({ rt, entry, logEvent, scene: 'plan-calibration', round: rt.round, result: c, cfg: r.config.correction })) await persist(entry) } catch {}
              log(`[plan-calibration] ${entry.id} 异步校准完成，建议已存待下轮注入（不改任何文档）`)
            } else {
              await persist(entry)
              // 与纠偏一致：节拍未命中（未真正调模型）不写日志，避免刷屏；判 aligned 也要留痕。
              if (c.degraded || c.reason || c.analysis) {
                const pa = c.analysis || {}
                logEvent(entry, 'plan-calibration', {
                  round: rt.round, outcome: c.degraded ? 'degraded' : 'no-need',
                  usage: pa.usage || (c && c.usage) || null, // v0.4.41：分析模型本次用量
                  everyNRounds: r.config.plan.calibrateEveryNRounds || 20,
                  ...answeredBy(c, r.config.correction), usageLogged: true,
                  skipped: String(c.skipped || ''), reason: String(c.reason || pa.reason || ''),
                  drift: pa.drift || '', doneCount: pa.doneCount || 0, maxNumber: pa.maxNumber || 0,
                  roundText: `第 ${Number(rt.round || 0) + 1} 轮计划校准`,
                })
                try { if (recordAttempts({ rt, entry, logEvent, scene: 'plan-calibration', round: rt.round, result: c, cfg: r.config.correction })) await persist(entry) } catch {}
              }
            }
          })
          .catch(async (e) => {
            try {
              const rt = runtimeOf(entry)
              rt.planCalibrationInFlight = ''
              rt.lastNote = `计划校准异常：${String(e && e.message || e).slice(0, 120)}`
              logEvent(entry, 'plan-calibration', {
                round: rt.round, outcome: 'error', reason: String(e && e.message || e).slice(0, 300),
              })
              await persist(entry)
            } catch {}
          })
      }
    }

    // ⑧ 会话轮换（控上下文长度）；v0.4.5：两个阈值都为 0 时不按轮次轮换（费用最低）。
    // 只有用户显式设 rotateEveryRounds=100/200（或 maxSessionRounds>0）才按 N 轮主动新建。
    // v0.4.40：轮换当轮要补一句交接要点（rotateNote）——与纠偏同走 supplement 通道，只补一次。
    // v0.4.41（用户 2026-11-13 需求「轮次/上下文两种轮换模式」）：
    //   session.rotateBy='rounds'（默认，旧行为）→ sessionRound ≥ rotateEvery 时轮换；
    //   session.rotateBy='context' → 只看上下文占比：host.contextPressureOf(sessionId).ratio
    //   ≥ rotateContextPct/100 时轮换（此前 27% 就被 20 轮阈值切走，大窗口模型被浪费）。
    //   context 模式下 rotateEveryRounds 不参与判定（autoRotate 勾选仍为主开关）。
    //   ratio 读不到（宿主无 tokenMeter）→ 不轮换（fail-safe：宁可少换也不错切）。
    let handoff = ''
    let rotateNote = ''
    /* v0.4.93（T-24）：暂停中不自动轮换会话。
     * 轮换判定只看「上下文占比/轮数达到阈值」，不看 runStatus——任务暂停后人在该会话里
     * 继续对话（问问题、改文档），每轮结束同样走到这里，于是「暂停中自动新建会话并换绑，
     * 人正在用的会话被换走」。按上下文占比轮换的任务最容易触发。
     * 注意：**不能 return**——⑧ 之后还有串行协同交棒、纠偏消费、实际派发等逻辑。
     * 这里只把整段轮换包进条件：非 running 时跳过（含 boundManually 建议与 autoRotate 实际轮换）。
     * 同一次暂停只写一条日志（runtime.rotatePausedLoggedAt 去重，恢复运行时清空）。 */
    const rotateAllowed = String(runtime.runStatus || '') === 'running'
    /* v0.4.93（T-25）：目录不符失败后的冷却。自动轮换若因「新建会话落在错误目录」失败过，
     * 30 分钟内不再尝试——否则每轮末条件仍满足，会一轮新建一个孤儿会话。
     * 只拦**自动**轮换：面板手动「⚡ 新建会话并换绑」走 createAndRotate，不经过这里。 */
    let rotateCooldownHit = false
    if (rotateAllowed && String(runtime.rotateCwdRejectedAt || '')) {
      const rejectedAtMs = Date.parse(String(runtime.rotateCwdRejectedAt))
      if (Number.isFinite(rejectedAtMs) && (clock() - rejectedAtMs) < ROTATE_CWD_FAIL_COOLDOWN_MS) {
        rotateCooldownHit = true
        if (String(runtime.rotateCooldownLoggedAt || '') === '') {
          runtime.rotateCooldownLoggedAt = iso(clock)
          logEvent(entry, 'rotate-cooldown', {
            round: runtime.round, rejectedAt: String(runtime.rotateCwdRejectedAt),
            cwd: String(runtime.rotateCwdRejectedCwd || ''),
            note: '上次自动轮换因新会话目录不符失败，30 分钟内不再自动轮换（面板手动换绑不受限）',
          })
          await persist(entry)
        }
      } else {
        // 冷却已过：清掉标记与去重标记，下次失败还能再记一条
        runtime.rotateCwdRejectedAt = ''
        runtime.rotateCwdRejectedCwd = ''
        runtime.rotateCooldownLoggedAt = ''
      }
    }
    if (!rotateAllowed) {
      if (String(runtime.rotatePausedLoggedAt || '') === '') {
        runtime.rotatePausedLoggedAt = iso(clock)
        logEvent(entry, 'rotate-skipped', { round: runtime.round, reason: 'paused', runStatus: String(runtime.runStatus || '') })
        log(`[engine] ${entry.id} 任务暂停中，暂不轮换会话（恢复运行后的轮末再按条件判断）`)
        await persist(entry)
      }
    } else {
    runtime.rotatePausedLoggedAt = ''
    const maxRounds = Math.max(0, Math.floor(Number(r.config.session.maxSessionRounds) || 0))
    const every = Math.max(0, Math.floor(Number(r.config.session.rotateEveryRounds) || 0))
    const rotateEvery = every > 0 ? every : maxRounds // 0 = 不按轮次
    const rotateBy = String(r.config.session.rotateBy || 'rounds') === 'context' ? 'context' : 'rounds'
    let rotateReason = ''
    /* v0.4.97（docs/19 T-51 要求 1）：轮换判定留痕——占比/token 数/窗口/读不到原因
     * 全部落日志。第 66/67 轮查 413（上下文累积 160 万 token 被上游拒收）时，
     * 「为什么没换」完全无法事后审计（host.contextPressureOf 的判定输入没有任何记录）。
     * 这里把判定依据原样取出来，shouldRotate 算完统一写 rotate-check 日志（下方）。 */
    let pressureOk = null
    let ratio = null
    let pressureTokens = null
    let contextWindow = null
    let pressureReason = ''
    if (rotateBy === 'context') {
      const pct = Math.min(95, Math.max(50, Math.floor(Number(r.config.session.rotateContextPct) || 95)))
      const pressure = host.contextPressureOf ? host.contextPressureOf(runtime.sessionId) : { ok: false }
      pressureOk = Boolean(pressure && pressure.ok)
      pressureReason = pressure && pressure.ok ? '' : String((pressure && pressure.reason) || '宿主未提供')
      if (pressure && pressure.ok) {
        pressureTokens = Number.isFinite(Number(pressure.pressureTokens)) ? Number(pressure.pressureTokens) : null
        contextWindow = Number.isFinite(Number(pressure.contextWindow)) ? Number(pressure.contextWindow) : null
        /* v0.4.97（T-51 复核修正）：ratio **优先用宿主给的**（host.js:715-718 原口径——
         * 宿主可能只有 ratio 没有两字段；rotate-when-paused.test.js 的 mock 即此形态，
         * 重算会把 ratio 打成 null 导致永不轮换，回归已实测）。两字段齐时才算重算校验。
         * 注意 Number(null)=0 的 JS 坑：宿主 ratio/tokens 为 null 时必须保持 null，
         * 不能被转成 0（0 会让「占比 0% < 95%」判不换，且日志把盲区记成 0 占比）。 */
        const hostRatio = Number(pressure.ratio)
        ratio = (pressure.ratio !== null && pressure.ratio !== undefined && Number.isFinite(hostRatio))
          ? hostRatio
          : ((pressureTokens !== null && contextWindow) ? pressureTokens / contextWindow : null)
        if (ratio != null && ratio * 100 >= pct) rotateReason = `上下文占比 ${(ratio * 100).toFixed(1)}% ≥ ${pct}%`
      }
      // v0.4.99（docs/19 T-58 要求 1）：占比读不到时按轮数兜底；占比读得到时仍只看占比（上面已判）
      if (!rotateReason) rotateReason = rotateFallbackReason({ ratio, rotateEvery, sessionRound: Number(runtime.sessionRound || 0), pressureReason })
    } else if (rotateEvery > 0 && Number(runtime.sessionRound || 0) >= rotateEvery) {
      rotateReason = `本会话已 ${Number(runtime.sessionRound || 0)} 轮 ≥ 阈值 ${rotateEvery}`
    }
    const shouldRotate = (Boolean(rotateReason) || signals.deltaBytes >= 60 * 1024)
      && !rotateCooldownHit
    /* v0.4.97（docs/19 T-51 要求 2）：rotate-check 日志控频——每次轮末都写会刷屏。
     * 满足任一条才写：本轮判定要换（decided=true）；占比读不到或 ratio 为 null
     * （盲区必须每次留痕，这正是 413 复盘缺的证据）；整会话轮数逢 10；
     * 「读得到/读不到」状态与上一次不同（runtime.lastRotateCheckState 记 'ok'/'blind'）。 */
    {
      const pressureState = rotateBy === 'context' ? (pressureOk && ratio != null ? 'ok' : 'blind') : 'ok'
      const stateChanged = String(runtime.lastRotateCheckState || '') !== pressureState
      if (shouldRotate || pressureState === 'blind' || Number(runtime.sessionRound || 0) % 10 === 0 || stateChanged) {
        runtime.lastRotateCheckState = pressureState
        logEvent(entry, 'rotate-check', {
          round: runtime.round,
          sessionRound: Number(runtime.sessionRound || 0),
          rotateBy,
          pct: rotateBy === 'context' ? Math.min(95, Math.max(50, Math.floor(Number(r.config.session.rotateContextPct) || 95))) : null,
          rotateEvery,
          pressureOk,
          ratio: ratio != null ? Number(ratio.toFixed(4)) : null,
          pressureTokens,
          contextWindow,
          pressureReason,
          deltaBytes: Number(signals.deltaBytes || 0),
          cooldown: Boolean(rotateCooldownHit),
          decided: Boolean(shouldRotate),
          rotateReason,
        })
      }
    }
    if (shouldRotate) {
      // v0.4.19t：人工绑定不自动轮换/换绑，只记建议事件（用户指令③）。
      // v0.4.33（用户第 18 轮反馈①）：例外——用户**显式设置过轮次阈值**（rotateEveryRounds>0
      // 或 maxSessionRounds>0）即视为对自动换绑的显式授权，boundManually 也放行。
      // 没设阈值时维持原保护（人工绑定永不自动换绑）。
      // v0.4.41：rotateBy='context' 同样视为显式授权（autoRotate=true + rotateBy=context）。
      const rotateRequested = rotateBy === 'context'
        || Math.max(0, Math.floor(Number(r.config.session.rotateEveryRounds) || 0)) > 0
        || Math.max(0, Math.floor(Number(r.config.session.maxSessionRounds) || 0)) > 0
      if (runtime.boundManually === true && !rotateRequested) {
        runtime.sessionRotateSuggestedAt = iso(clock)
        logEvent(entry, 'rotate-blocked', { round: runtime.round, reason: 'manually-bound' })
        runtime.lastNote = '已达到会话轮换阈值，但任务为人工绑定，未自动换绑；如需换会话请手动解绑'
        await persist(entry)
      } else if (r.config.session.autoRotate === true) {
        const rotated = await rotateSession(entry, runtime, doc)
        if (rotated.ok) {
          /* v0.4.40（用户第 30 轮④）：轮换当轮的交接上下文不再作为独立
           * `## 交接` 段整块塞进 user 消息，而是压缩成一行要点、作为
           * **本轮补充**（supplement）补一次——与纠偏/计划校准同一条通道，
           * 下一轮自动消失。用户要求「这些指令和后续所有指令都不需要」。 */
          rotateNote = `已换到新会话（前序 ${String(rotated.parent || '').slice(-8)}…，`
            + `进度以当前文档为准，继续按固定指令推进）`
        } else {
          // 新建失败：不停链——照常用当前会话派发，只留提示等人工处理。
          runtime.lastNote = `轮换未执行：${rotated.reason}`
          logEvent(entry, 'rotate-deferred', { reason: rotated.reason })
        }
      } else {
        runtime.sessionRotateSuggestedAt = iso(clock)
        logEvent(entry, 'rotate-suggested', { round: runtime.round })
      }
    }
    } // v0.4.93（T-24）：else 结束——runStatus 不是 running 时整段轮换跳过

    // ⑥.5 串行协同：本轮由本方执行完毕 → 交棒给对端并立刻派对端一轮，本方不再派发。
    // 必须排在跷跷板、纠偏、计划校准、会话轮换之后：持令牌一方每轮都走这里，排在前面它们就永远不执行。
    // 交棒后本方 collabToken=false，guard 会拒绝本方再派发。
    const cc = r.config.collab || {}
    if (cc.enabled === true && cc.mode === 'serial' && runtime.collabToken === true) {
      setWaterline(runtime, doc)
      await persist(entry)
      const ho = await handoffToPeer(entry, runtime, 'turn-end')
      if (!ho.ok) {
        await emit(entry, runtime, {
          kind: 'collab', text: `串行协同交棒失败：${ho.reason}`, updateKey: `collab-${hashText(ho.reason)}`,
        })
        return { ok: false, reason: `collab handoff failed: ${ho.reason}` }
      }
      if (!ho.self) { // T-93：对端都已结束时令牌留在本方，落到下面照常派本方
        const peerResult = await dispatchPeer(registry.get(ho.to) || primaryPeer(entry), 'collab turn')
        logEvent(entry, 'collab-turn', { to: ho.to, peerDispatched: Boolean(peerResult && peerResult.ok) })
        return { ok: true, action: 'collab-handoff', to: ho.to, peer: peerResult }
      }
    }

    // v0.4.19r：纠偏已异步化——本轮若已有完成的后台纠偏结果（pendingCorrection），
    // 在这次注入中一次性消费（取出后清空，下轮不重复附带）。
    // v0.4.36：计划校准建议（pendingPlanCalibration）与纠偏并列消费——两段合并成一条
    // supplement（buildExecution 只加一个 "- " 前缀，故用换行拼接、每段自带标记），
    // 仍在固定指令末尾，绝不动前缀（assertStablePrefix 继续成立）。
    const pendingCorrection = String(runtime.pendingCorrection || '')
    const pendingPlanCalibration = String(runtime.pendingPlanCalibration || '')
    // v0.4.41（用户 2026-11-13 同意方案）：审批代答拒绝意见回流——复审模型拒绝某次
    // 工具调用时写的解决方案（setGateAdvice 存入 pendingGateAdvice）并入 supplement
    // 一次性带给任务模型，让「拒绝 → 给方案 → 任务模型按建议换方法」闭环；
    // 注入成功后清空（与纠偏/校准同口径），下一轮自动恢复纯「继续」。
    const pendingGateAdvice = String(runtime.pendingGateAdvice || '')
    // v0.4.40：轮换当轮把交接要点（rotateNote）并入 supplement——与纠偏同一条通道，
    // 注入成功后一次性清空，下一轮不再出现（用户要求「只补一次，然后恢复继续」）。
    /* v0.4.93（T-37）：监督意见冲突横幅——同一轮同时挂起纠偏补充与校准建议时注入。
     * DLL 事故的「照 A 挨 B 罚」死锁根源就是两条结论互不知情地同时下发且语义不对等；
     * 横幅把矛盾表面化：让执行者显式评估、以冻结指令为准、并在进度文档留痕（它本有此义务）。 */
    const supervisionConflict = Boolean(pendingCorrection) && Boolean(pendingPlanCalibration)
    const conflictBanner = supervisionConflict
      ? '【监督意见冲突】本轮同时收到纠偏与计划校准两条监督建议，且可能相互矛盾：以任务冻结指令与可摘录的进度原文为准，逐条核实其证据摘录后再决定是否采纳；采纳与否都在进度文档追加「## 纠偏说明」或「## 校准核对」写明依据。任何情况下推进不等待监督结论，也不因一条建议推翻另一条而停止核实。'
      : ''
    const combinedSupplement = [pendingCorrection, pendingPlanCalibration, pendingGateAdvice, conflictBanner, rotateNote]
      .filter(Boolean).join('\n')
    // v0.4.38（方案 D）：turn/end 自动派发是「后续轮次」——system 模式下发短触发语，
    // 旧模式/旧会话首轮（sessionRound<=1）发全文。首个用户轮次由 startEntry 处理。
    const dispatched = dispatchText({
      instructionText: r.instructionText,
      firstRound: Number(runtime.sessionRound || 0) <= 0,
      supplement: combinedSupplement, handoff,
      identity: identityOf(entry, runtime), collab: collabOf(entry, runtime),
      collabReadHint: collabReadHintOf(entry, runtime),
    })
    const text = dispatched.text
    /* v0.4.98（docs/19 T-56）磁盘余量观测：节流/判定全在纯函数里，这里只查、记日志、必要时提醒；不删除不注入。 */
    try {
      const dk = checkDiskMarks({
        marks: runtime.diskMarks, dirs: projectTrashRootsOf(entry, r.config), nowMs: Number(clock()),
        minFreeGb: Number(r.config.disk?.minFreeGb) || 20,
      })
      runtime.diskMarks = dk.marks
      for (const e of dk.logs) logEvent(entry, e.kind, e.data)
      if (dk.notify) { await emit(entry, runtime, { kind: 'disk-low', text: dk.notify.text, updateKey: dk.notify.updateKey }); runtime.lastNote = dk.notify.note }
    } catch (diskErr) {
      logEvent(entry, 'disk-watch-error', { reason: String((diskErr && diskErr.message) || diskErr) })
    }
    /* v0.4.99（docs/19 T-67）：进度文档自动分卷。位置有讲究——此处轮末信号已解析完、水位已对齐，
     * 文档不再有读者；失败只记账不阻断派发（分卷是收敛手段，不是正确性前提）。
     * 判定全在 maybeRotateProgress 里，这里只给三样它拿不到的东西：配置、其它任务的进度路径、日志出口。 */
    try {
      const rot = await maybeRotateProgress(entry, runtime, {
        rotateKb: Number(r.config.progress?.rotateKb) || 0,
        progressPath: r.documents.progressPath,
        otherPaths: registry.list().filter(o => o.id !== entry.id).map(o => o.config?.documents?.progressPath).filter(Boolean),
        clock: () => Number(clock()),
        logEvent: (kind, data) => logEvent(entry, kind, data),
        persist: () => persist(entry),
        /* 分卷成功后立刻重设水位基线：读一次新主文档，交给 setWaterline（它同时记住基线全文）。
         * 同时把局部 doc 换成新主文档——否则下面的 pendingWaterline=waterlineOf(doc) 与
         * inject({doc}) 会用分卷前的旧文档重算水位，把这里刚设的基线回滚（独立审计 B1）。 */
        resetBaseline: () => {
          const fresh = readDoc(r.documents.progressPath)
          setWaterline(runtime, fresh)
          return fresh
        },
      })
      if (rot && rot.ok && rot.rotated) {
        /* resetBaseline 返回的新文档可能已被调用；再读一次保证 doc 与磁盘一致（分卷幂等）。 */
        const fresh = readDoc(r.documents.progressPath)
        if (fresh.exists) doc = { ...fresh, delta: '' } // 分卷后本轮增量已处理完，新主文档无待解析增量
        log(`[engine] ${entry.id}: 进度文档已分卷 ${rot.files.join(', ')}`)
      }
    } catch (rotErr) {
      logEvent(entry, 'progress-rotate-failed', { reason: String((rotErr && rotErr.message) || rotErr) })
    }
    const gate = guard.check({
      entryCfg: r.config, runtime, docChanged: true,
      agentStatus: host.statusOf(runtime.sessionId),
    })
    if (!gate.ok) {
      // 关键：running / 冷却 / 限流 / manual 模式都必须留下待派发指令 + 水位。
      runtime.lastError = gate.reason
      // 多次信号只合并成一条待派发指令，避免补投时把同一段派多次。
      runtime.pendingPrompt = text
      runtime.pendingPhase = 'execution_injected'
      runtime.pendingNote = combinedSupplement ? 'with supplement' : ''
      runtime.pendingWaterline = waterlineOf(doc)
      await persist(entry)
      logEvent(entry, 'defer-dispatch', { reason: gate.reason, sha: hashText(text) })
      return { ok: false, reason: `gate: ${gate.reason}（留待补投）` }
    }

    // v0.4.19：排队任务护栏（用户需求2/3）——有人工排队指令未完成则只记录不派发。
    if (await queueHeld(entry, runtime)) {
      // 留待补投：把本轮执行指令压入 pending，等队列清空后 tick 补投。
      runtime.pendingPrompt = text
      runtime.pendingPhase = 'execution_injected'
      runtime.pendingNote = combinedSupplement ? 'with supplement' : ''
      runtime.pendingWaterline = waterlineOf(doc)
      await persist(entry)
      logEvent(entry, 'defer-dispatch', { reason: 'queue-hold（有排队指令，留待完成后再派发）', sha: hashText(text) })
      return { ok: false, reason: 'queue-hold：本会话有排队指令未完成，暂停自动派发（只记录不派发）' }
    }

    return guard.withInFlight('entry:' + entry.id, async () => {
      const result = await inject(entry, runtime, text, 'execution_injected', {
        note: combinedSupplement ? 'with supplement' : '', supplement: combinedSupplement, doc,
      })
      /* v0.4.72（缺陷修复）：pending 清空守卫统一为「本轮 supplement 确已送达」。
       * ① orphan-rebind：inject 返回 ok 但实际送达的是新会话首轮固定指令（不带 supplement）——
       *    旧代码把纠偏/校准/advice 一起清空 → 建议静默丢失；现在保留待下一轮送达。
       * ② 清空后立即落盘：inject 内部的 persist 发生在清空之前，磁盘仍留着旧值；
       *    若在下一轮开始前重载（disable→enable / 宿主重启），hydrate 会复活旧 advice
       *    → 下轮重复注入。与 4.65 空转送达路径同口径（dryRun 不消费保持原语义）。 */
      const supplementDelivered = result.ok && !result.dryRun && result.orphanRebound !== true
      if (supplementDelivered) {
        runtime.pendingCorrection = ''
        runtime.pendingPlanCalibration = '' // v0.4.36：与纠偏同口径，仅真实注入成功后清空
        runtime.pendingGateAdvice = '' // v0.4.41：代答拒绝建议用后即清，下轮恢复纯「继续」
        await persist(entry)
      }
      // 阅读指示已经随本轮注入发出，清除标记（下轮不再重复附加）。
      if (result.ok && !result.dryRun && runtime.collabPendingRead) {
        runtime.collabPendingRead = false
        runtime.collabPendingReadAt = ''
        await persist(entry)
      }
      return { ...result, action: result.dryRun ? 'dry-run' : 'injected', phase: 'execution_injected' }
    })
  }

  // 快速失败的一轮（限流、网络错误）会在上一条 turn/end 还没处理完时就到达；
  // 丢弃它就没人处理这一轮的结果，任务只能等长停摆探活。所以按会话合并后补跑。
  const runTurnEnd = createCoalescer({
    onError: (error) => log(`[engine] 补处理 turn/end 失败: ${String(error && error.message || error)}`),
  })

  // 上游请求失败只在内存里按会话计数：停摆告警靠它把「模型服务限流重试中」和插件故障区分开。
  const requestErrors = new Map()
  const REQUEST_ERROR_WINDOW_MS = 30 * 60000

  function noteRequestError(payload) {
    try {
      const sessionId = String(payload?.agent?.id || '')
      if (!sessionId) return
      const failure = payload?.failure || {}
      const code = String(failure.code || '') + (failure.status ? `/${failure.status}` : '')
      const at = Number(clock())
      const prev = requestErrors.get(sessionId)
      const fresh = Boolean(prev) && at - prev.lastAt < REQUEST_ERROR_WINDOW_MS
      requestErrors.set(sessionId, {
        code: code || 'unknown',
        count: fresh ? prev.count + 1 : 1,
        lastAt: at,
      })
    } catch { /* 观测用，不能影响宿主的错误处理链 */ }
  }

  function recentRequestErrorOf(sessionId, withinMs) {
    const rec = requestErrors.get(String(sessionId || ''))
    if (!rec || Number(clock()) - rec.lastAt > withinMs) return null
    return rec
  }

  function stallNoticeText(runtime, entryCfg, agentStatus) {
    const min = Number(entryCfg?.dispatch?.silentStallMin || 20)
    const upstream = recentRequestErrorOf(runtime.sessionId, min * 60000)
    const busy = Boolean(agentStatus) && agentStatus !== 'idle'
    const turnEnd = runtime.lastTurnEndAt
      ? `上次轮次结束于 ${runtime.lastTurnEndAt}（${runtime.lastTurnEndKind || 'unknown'}` +
        (runtime.lastTurnEndReason ? `：${String(runtime.lastTurnEndReason).slice(0, 80)}` : '') + '）'
      : '还没收到过轮次结束事件'
    const facts = [
      `会话状态=${agentStatus || '未连接'}`,
      turnEnd,
      runtime.pendingPrompt ? `有待补投指令（最近一次被拒：${runtime.lastError || '—'}）` : '',
      upstream ? `上游请求失败 ${upstream.count} 次（${upstream.code}，最近一次 ${new Date(upstream.lastAt).toISOString()}）` : '',
    ].filter(Boolean)
    const likely = busy && upstream ? '会话在重试上游请求（限流或网络问题），通常会自行恢复'
      : busy ? '会话仍在执行同一轮（长任务，或工具调用卡住）'
        : idleStallReason(runtime)
    const since = elapsedText(runtime.lastInjectedAt || runtime.createdAt, clock())
    return `距上次派发已${since ? `过去 ${since}` : `超过 ${min} 分钟`}（超过 ${min} 分钟算停摆）；phase=${runtime.phase}，round=${runtime.round}。${facts.join('；')}。最可能：${likely}。`
  }

  function onSessionEvent(session, event) {
    const type = event && event.type
    const sessionId = (session && session.id) || (event && event.sessionId) || ''
    if (type === 'assistant/message') return void emptyReply.note(sessionId, event.data) // T-84
    if (type !== 'turn/end') return undefined
    const reasonObj = event?.data?.reason || event?.reason || null
    const reasonKind = reasonObj?.kind || ''
    const entry = findBySession(String(sessionId))
    if (!entry) return undefined
    const emptyTail = emptyReply.tailOf(sessionId, event?.data?.turn) // T-84：当场查，等到排队处理时下一轮的回复可能已经到了
    /* v0.4.55：把完整 reason 对象透传（含 error.message/code/failure），
     * 旧实现只传 kind 字符串，导致 aborted 日志查不出根因。 */
    return runTurnEnd('session:' + String(sessionId),
      () => onTurnEnd(entry.id, { kind: String(reasonKind), reason: reasonObj, emptyReply: emptyTail }),
      ({ replaced }) => logEvent(entry, 'turn-end-coalesced', {
        turnKind: String(reasonKind), replaced,
        hint: '上一条 turn/end 尚未处理完，本条在其结束后补处理（只保留最新一条）',
      }))
  }

  const projectTrashRotatedOn = new Map()

  /** 兜底定时：失败补投（带预算）+ 静默停摆 + 人工超时，不主动判完成。 */
  async function tick() {
    /* 2026-12-01：全局回收站已移除。项目回收目录（<项目>/.trash）每日轮转——
     * 每个任务每天只扫一次各项目根，避免每轮 tick 都读配置和 README；
     * 目录内的 .lastRotate 另有落盘去重，重启后也不会同一天重复归档。 */
    try {
      const today = ymdOf(clock)
      for (const entry of allEntries()) {
        if (projectTrashRotatedOn.get(entry.id) === today) continue
        let allDone = true
        for (const root of projectTrashRootsOf(entry)) {
          const r = rotateProjectTrash({
            trashDir: path.join(root, PROJECT_TRASH_DIR_NAME),
            clock,
            log: (m) => { try { cfg.log && cfg.log(m) } catch {} },
          })
          /* 2026-12-01（独立审计 BUG-1）：README 被手工删除、或目录暂时不可写时
           * rotateProjectTrash 返回 skipped——此时不能置当天去重标记，否则同 tick 后面
           * readConfig 重建 README 后，当天其余 tick 都被 map 拦截，散落条目拖到次日。 */
          if (r && r.skipped === true) allDone = false
        }
        if (allDone) projectTrashRotatedOn.set(entry.id, today)
      }
    } catch (e) {
      try { cfg.log && cfg.log(`[trash] 项目回收目录轮转异常（不影响主循环）: ${e && e.message || e}`) } catch {}
    }

    const pairs = []
    for (const entry of allEntries()) {
      const r = resolved(entry)
      if (!r.ok) continue
      const runtime = runtimeOf(entry)
      if (planBusyReason(runtime.planCreate)) {
        await planTimeoutCheck(entry, runtime)
        continue
      }
      // 前缀漂移时连补投也要停：不能用一条已改过的指令冒充「同一条固定指令」。
      if (ensureFrozen(entry, runtime, r)) continue

      /* T-75（docs/19 后继卡 · 2026-11-19 TP·015 静默 9h30m 实证）：排队挂起不得自锁。
       * 旧行为只有「即将派发（turn/end）」和「补投循环」两个位置会探测队列，而空轮不派发
       *（见下方 1802 的静默 return）、pendingPrompt 为空又不进补投循环 —— 一旦 queueHeld
       * 置位，就再没有任何代码去探测它是否早已清空，标志便永真。配合 guard.isSilentStall
       * 对 queueHeld 的屏蔽，形成「不派发、不告警、不自愈」的静默死锁（01:04 一条
       * agent/inbox/inserted → 10:38 重启，中间 9h30m 零日志）。
       * 这里每个 tick 对运行中的条目无条件探一次真实队列：真空了立即解除并落盘（随后同一次
       * tick 就能走正常的告警/自愈路径）；仍挂着则由 guard 的 queueHoldTtlMin 宽限接管。
       * 代价只是一次本地对象读（host.hasQueuedInput 读 agent.inbox，不访问磁盘/网络）。 */
      if (runtime.queueHeld === true && String(runtime.runStatus || '') === 'running') {
        await queueHeld(entry, runtime)
      }

      /* v0.4.149（017 用户 2026-12-06）：即使任务停着，也把已授权的遗留阻塞点从「待人工」里清掉。
       * 自动裁决的方向是人早就设好的，这些项不需要人点；停着的任务不会再有轮末，
       * 只靠「点继续」时授权的话，人一打开面板看到的还是那 5 个写着「裁决」的待办——正是他抱怨的。
       * 这里每个 tick 兜一次底：只授权、不恢复派发、不改运行状态。
       * v0.4.150 修正：必须排除终态（done/stopped/failed）——那些任务不会再有下一轮，
       * 写进去的裁决建议永远无人消费，只是在 runtime 里留垃圾、并让「待人工」计数看起来被清过。 */
      if ((r.config.decision || {}).enabled === true
        && !TERMINAL_PHASES.has(runtime.phase)
        && Array.isArray(runtime.openBlocks) && runtime.openBlocks.length) {
        try {
          if (autoAuthorizeBacklog(entry, runtime, r.config, { willDispatch: false }).ok) await persist(entry)
        } catch { /* 兜底失败不影响主循环 */ }
      }
      if (runtime.phase === 'waiting_human' && runtime.humanSince) {
        const elapsed = Number(clock()) - Date.parse(runtime.humanSince)
        // v0.4.19s：同一次人工等待只提醒一次（permanentKey 已改由 humanSince 构造，
        // 不再每 5 秒 tick 就 emit 一条「timeout 未订阅」日志噪音）。新的一次等待会换 humanSince。
        // 去重标记写在 runtime 且先于发送：notify 对未订阅事件不返回记录，只靠 notifyHistory 会每轮 tick 重发。
        const timeoutKey = `timeout-${runtime.humanSince}`
        if (elapsed > (r.config.notify.humanTimeoutMin || 10) * 60000
          && runtime.timeoutNoticeKey !== timeoutKey
          && !(runtime.notifyHistory || []).some(h => h && h.permanentKey === `update:${timeoutKey}:timeout`)) {
          runtime.timeoutNoticeKey = timeoutKey
          runtime.lastTimeoutNoticeAt = iso(clock)
          await emit(entry, runtime, {
            kind: 'timeout',
            text: `人工协助已等待超过 ${r.config.notify.humanTimeoutMin} 分钟，任务仍停在 waiting_human`,
            updateKey: timeoutKey,
          })
          await persist(entry)
        }
        // v0.4.19q（用户需求）：明确只需人工后，人工连续 N 轮未介入 → 自动暂停。
        // 「轮」以 tick 观察计数（每个 poll 周期 +1，与空转轮同量级的稳定节奏）；
        // 只暂停不进终态，点「继续」即恢复。humanPauseAfterRounds=0 = 关闭（旧行为）。
        // v0.4.19s（实测缺陷修复）：观察计数每分钟最多 +1。原实现每个 poll 周期（默认 5s）
        // 就 +1，"3 轮"实际 15 秒就自动暂停（2026-11-09 00:43:43→00:43:58 日志实证），
        // 人工根本来不及介入。现在 60 秒内不重复计数，默认 3 轮 ≈ 3 分钟真实人工窗口。
        const pauseAfter = Number(r.config.dispatch.humanPauseAfterRounds || 0)
        if (pauseAfter > 0 && String(runtime.runStatus || '') === 'running') {
          const lastObs = Number(runtime.humanPauseLastAt || 0)
          if (!lastObs || Number(clock()) - lastObs >= 60000) {
            runtime.humanPauseLastAt = clock()
            const n = Number(runtime.humanPauseCount || 0) + 1
            runtime.humanPauseCount = n
            if (n >= pauseAfter) {
            markPaused(runtime, 'auto', `人工已等待 ${n} 轮未介入，任务自动暂停以省轮次预算。点「继续」恢复（人工回来后）。`, iso(clock))
            runtime.humanPauseCount = 0
            await persist(entry)
            logEvent(entry, 'run-control', { action: 'auto-pause', from: 'running', to: 'paused', reason: `human absent × ${n}` })
            logBlock(entry, 'human_pause_auto', { rounds: n, hint: '明确只需人工且人工连续多轮未介入，已自动暂停省预算；点「继续」恢复' })
            log(`[engine] ${entry.id} 人工等待 ${n} 轮未介入 → 自动暂停（4.19q）`)
          } else {
            await persist(entry)
            log(`[engine] ${entry.id} 人工等待计数 ${n}/${pauseAfter}（4.19q 自动暂停倒计时，≥1 分钟/轮）`)
          }
          }
        }
        continue
      }
      if (TERMINAL_PHASES.has(runtime.phase)) continue
      const retryState = errorRetry.stateOf(runtime) // S-1：报错后等重试——没到点不派发也不报停摆，到点走补投通道
      if (retryState) { if (retryState === 'due') pairs.push({ entry, runtime, r }); continue }
      if (await turnWatch.check(entry, runtime, r.config, host.statusOf(runtime.sessionId))) continue // T-77：会话不空闲但长时间没动静 = 这一轮挂住了

      // 静默停摆：非终态 + 长时间既无 turn/end 也无注入 → 告警（去重由 notify 做）。
      // v0.4.41（用户 2026-11-13 指令「自动化的时候应该自动继续，没有异常不停」）：
      // 告警之外增加**停摆自愈**——夜间宿主→插件的 turn/end 事件流可能中断（桌面休眠、
      // 重载间隙），会话实际跑完了一轮（进度文档已前进）但插件收不到事件，任务假 running
      // 实停摆（2026-11-13 凌晨 TP·007 实证：02:19 后 6 小时只有告警没有派发）。
      // 自愈判据（全部满足才续派，宁可不动也不误派）：
      //   ① runStatus=running、非终态、无 pendingPrompt（不是补投能解决的场景）；
      //   ② 距上次注入超过 silentStallMin 分钟（停摆已成立）；
      //   ③ 会话空闲（agent.status=idle）——不在飞轮次，派发不会打断正在跑的轮；
      //   ④ 进度文档水位与 runtime 不一致（文档有插件没消费过的内容）或距上次注入超过
      //      停摆阈值的 3 倍（完全无进度也续派一次短触发语，让任务自己报状态）。
      // 满足 → 按 dispatchText 派短触发语（与 turn/end 派发同一条路径），记 stall-recover 日志。
      if (guard.isSilentStall(runtime, r.config)) {
        const agentStatus = host.statusOf(runtime.sessionId)
        if (runtime.pendingPrompt) {
          const waitGate = guard.check({ entryCfg: r.config, runtime, docChanged: true, agentStatus })
          if (!waitGate.ok && isThrottleGateReason(waitGate.reason)) {
            runtime.lastStallNoticeAt = iso(clock)
            runtime.runStatusNote = `待派发指令在等插件限流窗口（${waitGate.reason}），到点自动补投`
            await persist(entry)
            logEvent(entry, 'defer-dispatch', { reason: waitGate.reason, via: 'tick-stall-check', round: runtime.round })
            pairs.push({ entry, runtime, r })
            continue
          }
        }
        // ④-1：水位差检测（文档有未消费内容 = 会话跑完了一轮但事件丢了）
        const docNow = readDoc(r.documents.progressPath)
        /* v0.4.52（缺陷修复）：原判据只比长度 `content.length > runtime.contentLength`，
         * 于是「任务模型重写进度文档使其变短」或「等长改写」都会被判成「没前进」→
         * 静默停摆自愈不触发，任务卡死等人工。
         * 现与主路径 readDelta 统一：**hash 不等即视为文档有新变化**；
         * 长度仍保留在日志里做辅助观测，但不再作为唯一判据。 */
        const docAdvanced = docNow.exists && Boolean(runtime.contentHash)
          ? docNow.hash !== String(runtime.contentHash)
          : docNow.exists && docNow.content.length > Number(runtime.contentLength || 0)
        // ④-2：完全无进度超 3 倍阈值 = 连「会话还在跑」的可能都没有，强行续派一次探活
        const stallMin = Number(r.config.dispatch.silentStallMin || 20)
        const anchorMs = Date.parse(runtime.lastInjectedAt || runtime.createdAt || '') || 0
        const stalledMs = anchorMs ? (Number(clock()) - anchorMs) : 0
        const longStall = stalledMs >= stallMin * 60000 * 3
        if (docAdvanced || longStall) {
          if (!agentStatus || agentStatus === 'idle') {
            const dispatched = dispatchText({
              instructionText: r.instructionText,
              firstRound: Number(runtime.sessionRound || 0) <= 0,
              supplement: pendingSupplementOf(runtime),
              identity: identityOf(entry, runtime), collab: collabOf(entry, runtime),
              collabReadHint: collabReadHintOf(entry, runtime),
            })
            const gate = guard.check({
              entryCfg: r.config, runtime,
              /* v0.4.78（缺陷修复）：这里恒传 true——本调用点是 tick 的**主动停摆自愈/探活**，
               * 不是 turn-end 的空转判定；docChanged: docAdvanced 让「长停摆探活」场景
               * （完全无进度超 3 倍阈值）恒被 guard 的「no document delta」拒绝 → 4.41 设计的
               * 探活续派从未生效（死代码，真机 TP·007 类"完全无进度"停摆只能等人工）。
               * 其余门禁（runStatus/令牌/冷却/每小时上限/轮次/in-flight/会话空闲）全部照常生效。 */
              docChanged: true,
              agentStatus, allowManual: true,
            })
            if (gate.ok) {
              const res = await guard.withInFlight('entry:' + entry.id, () =>
                inject(entry, runtime, dispatched.text, 'execution_injected', {
                  note: docAdvanced ? 'stall-recover（事件中断，水位已前进）' : 'stall-probe（长停摆探活）', doc: docNow, keepEmptyRounds: !docAdvanced,
                }))
              if (supplementDelivered(res)) await clearDeliveredSupplements(entry, runtime, dispatched.text)
              logEvent(entry, 'stall-recover', {
                round: runtime.round, via: docAdvanced ? 'waterline-advanced' : 'long-stall-probe',
                docBytes: docNow.content.length, injected: Boolean(res && res.ok),
                docHashChanged: docNow.hash !== String(runtime.pendingWaterline?.hash || runtime.contentHash || ''),
                hint: '静默停摆自愈：夜间 turn/end 事件中断，tick 检测到水位前进/长停摆且会话空闲，自动续派',
              })
              log(`[engine] ${entry.id} 停摆自愈：${docAdvanced ? '水位前进' : '长停摆探活'} → 已续派 round ${Number(runtime.round || 0) + 1}`)
              continue
            }
          }
        }
        runtime.lastStallNoticeAt = iso(clock)
        await emit(entry, runtime, {
          kind: 'stalled',
          text: stallNoticeText(runtime, r.config, agentStatus),
          question: `项目 ${entry.displayName} 疑似静默停摆，是否人工检查？`,
          updateKey: stallNoticeKey(runtime.lastInjectedAt || runtime.createdAt, clock()), // F8：同一轮每满 2 小时换键，再提醒一次
        })
        // v0.4.94（使用者实机反馈）：同一轮（lastInjectedAt 不变）的停摆只写一条运行日志，
        // 通知另按 stallNoticeKey 每 2 小时再发一次（F8），日志不跟着重复——告警节拍（每 silentStallMin 重判）保留给自愈
        // 探活用，但日志不再每 20 分钟重复刷一条；新一轮注入后 lastInjectedAt 变化，
        // key 随之更新，真停摆仍会再次记录。
        const stallLogKey = `stall-${runtime.lastInjectedAt || runtime.createdAt}`
        if (runtime.lastStallLogKey !== stallLogKey) {
          runtime.lastStallLogKey = stallLogKey
          logBlock(entry, 'silent_stall', { silentStallMin: r.config.dispatch.silentStallMin, round: runtime.round })
        }
        await persist(entry)
      }
      if (runtime.pendingPrompt) pairs.push({ entry, runtime, r })
    }

    /* v0.4.121（审计轻微）：防御性容错——config.js 的钳制契约是 maxDispatchPerTick ≥ 1（0 会被抬回 1），
     * 但历史配置/外部写入可能出现 0，旧写法 || 2 会把显式 0 吞成 2（反向放大）。现在 0 按「本 tick 不补投」
     * 的字面语义处理，负数/非法回 2；正常路径仍由 config.js 保证 ≥1。 */
    const budgets = pairs.map(p => {
      const n = Number(p.r.config.dispatch.maxDispatchPerTick)
      return Number.isFinite(n) && n >= 0 ? n : 2
    })
    /* v0.4.121：聚合也尊重 0——多个任务里只要有一个显式 0，最小值就是 0（都不补投）；
     * budgets 为空兜底 2 保持原口径。旧 Math.max(1, …) 会把显式 0 拉回 1，与上行钳制矛盾。 */
    const budget = budgets.length ? Math.min(...budgets) : 2
    /* 2026-12-01（独立审计 B4）：排队挂起的任务此前在 fairPending 切片**之后**才被
     * queueHeld 跳过，白占名额导致健康任务饿死（真机 7 次 queue-hold 后其它任务不动）。
     * fairPending 传「预算 + 排队任务数」的放大名额，让被挂起的任务跳过后健康任务仍有机会。 */
    const heldCount = (await Promise.all(pairs.map(p => queueHeld(p.entry, p.runtime)))).filter(Boolean).length
    for (const { entry, runtime, r } of guard.fairPending(pairs, budget + heldCount)) {
      // v0.4.19：排队任务护栏——有人工排队指令未完成则补投也挂起，只保留 pending。
      if (await queueHeld(entry, runtime)) continue
      const gate = guard.check({
        entryCfg: r.config, runtime, docChanged: true,
        agentStatus: host.statusOf(runtime.sessionId),
      })
      if (!gate.ok) {
        if (NO_TOKEN_RE.test(gate.reason) && await collabRing.onNoToken(entry, runtime)) continue // T-93：没令牌不转人工；持令牌的已结束或没人持有时由本方接过
        /* v0.4.53（缺陷修复）：终止性拒绝不能无限静默重试——清掉 pending 并转人工，
         * 否则 pendingPrompt 永远补投不成功、永远清不掉，每 pollMs 空转一次且无任何提示。 */
        if (isTerminalGateReason(gate.reason)) {
          runtime.pendingPrompt = ''
          runtime.pendingPhase = ''
          runtime.pendingNote = ''
          runtime.pendingWaterline = null
          await persist(entry)
          logEvent(entry, 'gate-terminal', { reason: gate.reason, round: runtime.round })
          await toHuman(entry, runtime, `派发门禁终止性拒绝：${gate.reason}`,
            `项目 ${entry.displayName} 无法继续派发（${gate.reason}），需要人工处理。`,
            `gate-terminal-${runtime.round}`, { kind: 'gate-terminal' })
          continue
        }
        // 非终止拒绝留给下一轮补投；只在原因变化时记一条，否则每个轮询周期都会刷一条。
        if (runtime.lastDeferReason !== gate.reason) {
          runtime.lastDeferReason = gate.reason
          runtime.lastError = gate.reason
          await persist(entry)
          logEvent(entry, 'defer-dispatch', { reason: gate.reason, via: 'tick-retry', round: runtime.round })
        }
        continue
      }
      const pendingText = runtime.pendingPrompt
      const retried = await guard.withInFlight('entry:' + entry.id, () =>
        inject(entry, runtime, pendingText, runtime.pendingPhase || 'execution_injected', { note: 'tick retry' }))
      if (supplementDelivered(retried)) await clearDeliveredSupplements(entry, runtime, pendingText)
    }
  }

  /**
   * 会话归属修复（v0.4.12，对应「退出重进变未绑定」事故）：
   * 历史版本允许多条目共享同一个 runtime.sessionId，findBySession 只返回第一条，
   * 于是界面按 sessionId 找不到自己那条 → 显示「未绑定」。
   * 这里把「同一个 sessionId 被多条链占用」的情况收敛成唯一归属：
   *   - 传入 keepEntryId 时，保留它，其它条目清空 sessionId；
   *   - 未传时，保留 round 最大 / 最近注入的那条（最可能是真正在跑的那条）。
   * 只改 runtime.json，不动宿主会话。
   */
  async function claimSession(sessionId, keepEntryId = '') {
    const sid = String(sessionId || '').trim()
    if (!sid) return { ok: true, sessionId: sid, cleared: [] }
    const holders = []
    for (const entry of registry.list()) {
      const runtime = runtimeOf(entry)
      if (String(runtime.sessionId || '') === sid) holders.push({ entry, runtime })
    }
    if (holders.length === 0) {
      return { ok: true, sessionId: sid, owner: keepEntryId || '', cleared: [] }
    }
    // 本次绑定者此时还没写入 sessionId，所以不在 holders 里——它本身就是「要保留的那条」，
    // 其余持有者一律解绑（这正是用户反馈 #3 的收敛语义）。
    let keep = keepEntryId ? { entry: registry.get(keepEntryId) || null, runtime: null } : null
    if (!keep || !keep.entry) {
      keep = holders.slice().sort((a, b) => {
        const ra = Number(a.runtime.round || 0), rb = Number(b.runtime.round || 0)
        if (rb !== ra) return rb - ra
        return String(b.runtime.lastInjectedAt || '').localeCompare(String(a.runtime.lastInjectedAt || ''))
      })[0]
    }
    if (holders.length === 1 && holders[0].entry.id === keep.entry.id) {
      return { ok: true, sessionId: sid, owner: keep.entry.id, cleared: [] }
    }
    const cleared = []
    for (const h of holders) {
      if (h.entry.id === keep.entry.id) continue
      h.runtime.sessionId = ''
      h.runtime.collabToken = false
      markStopped(h.runtime, '', iso(clock))
      /* v0.4.96：被收敛走的条目已无会话，等待人工也随之作废——否则它会永久占着
       * 面板「人工待办」格且无处解除（与 unbindEntry 同一个漏点）。 */
      releaseHumanWait(h.runtime)
      h.runtime.lastNote = `会话已归属条目 ${keep.entry.id}，本条目解绑（避免同会话多链）`
      await persist(h.entry)
      cleared.push(h.entry.id)
    }
    log(`[engine] 会话 ${sid} 归属收敛到 ${keep.entry.id}，解绑 ${cleared.join('、') || '（无）'}`)
    return { ok: true, sessionId: sid, owner: keep.entry.id, cleared }
  }

  /**
   * 绑定会话并注入首轮。sessionId 必须跨所有条目唯一（一个 DSH 会话只属一条链）。
   * confirm='CACHE-MISS' 才允许接受前缀变化。
   */
  async function startEntry(entryId, { sessionId = '', confirm = '', autoStart = false } = {}) {
    const entry = entryById(entryId)
    if (!entry) throw new Error(`entry not found: ${entryId}`)
    if (entry.enabled === false) return { ok: false, reason: DISABLED_REASON, disabled: true }
    const r = resolved(entry)
    if (!r.ok) throw new Error(`配置无效: ${(r.errors || []).join(' | ')}`)
    /* v0.4.35（用户第 20 轮反馈③）：删掉不可达的 config.session.sessionId 兜底。
     * 所有 startEntry 调用方（/project/start、tp_start、createAndRotate）都显式传 sessionId；
     * 真正的绑定只经此参数写入 runtime.sessionId，config 里不再有会话字段。 */
    const sid = String(sessionId || '').trim()
    if (!sid) throw new Error('sessionId 必填（请通过 /project/start 传入绑定会话 ID）')
    const planRun = runtimeOf(entry).planCreate
    if (planBusyReason(planRun) && (autoStart || PLAN_TURN.has(planRun.status))) {
      throw new Error(`${planBusyReason(planRun)}，再绑定会话`)
    }
    // 先于 claimSession：目录不符时不能把这个会话从别的条目那里抢过来。
    const projectDir = String(r.config.projectDir || entry.projectDir || '')
    const sessionCwd = sessionCwdOf(sid)
    if (sessionCwd && projectDir && !sameDir(sessionCwd, projectDir)) {
      logEvent(entry, 'bind-cwd-rejected', { sessionId: sid, sessionCwd, projectDir, autoStart })
      return {
        ok: false,
        reason: `会话工作目录 ${sessionCwd} 与任务项目目录 ${projectDir} 不一致，不能绑定：每个项目目录只绑定在这个目录下创建的任务`,
        sessionCwd, projectDir,
      }
    }
    // v0.4.12：同一会话只能有一条链。历史上被多条链共用的会话在这里收敛归属。
    const claim = await claimSession(sid, entry.id)

    const runtime = runtimeOf(entry)
    // v0.4.19t（用户指令③）：已有绑定时禁止「自动抢绑」——同一任务被别的会话重复调用
    // /project/start 不得把归属改走。但两类「新建」是人工主动动作，按用户补充规则放行：
    //  ① autoStart=true（仅 createAndRotate「新建会话并换绑」内部使用）；
    //  ② 新建任务并绑定（新条目没有旧绑定，manualBound 本就为 false）。
    // 手动解绑（unbindEntry）权限最高，任何时候都无条件生效，不受本闸门限制。
    const currentSid = String(runtime.sessionId || '').trim()
    const manualBound = runtime.boundManually === true
    if (manualBound && currentSid && currentSid !== sid && !autoStart) {
      return {
        ok: false, reason: '任务已绑定会话，请先在该会话的插件标签页点「手动解绑」再绑定（绑定后不会自动解绑）',
        boundSessionId: currentSid,
      }
    }
    if (runtime.prefixFingerprint && runtime.prefixFingerprint !== r.prefixFingerprint && confirm !== 'CACHE-MISS') {
      return {
        ok: false, requiresConfirm: 'CACHE-MISS',
        reason: '固定指令/文档已变更，会打散该会话的 KV-cache 前缀',
        hint: '确认接受一次全量 miss 后重新调用并传 confirm="CACHE-MISS"，或另开会话。',
      }
    }
    runtime.sessionId = sid
    runtime.prefixFingerprint = r.prefixFingerprint
    runtime.needsRebind = false
    // T-55：重建成功 → 解除「已通知」锚点。此后若文档再次变更（defer-dispatch 再触发），
    // 前缀指纹已换新、与 rebindNotifiedAt 不等，会再发一次通知；不发就永远静默。
    runtime.rebindNotifiedAt = ''
    // v0.4.19t：凡经 /project/start 的绑定都是人工在界面点出来的 → 打上保护标记。
    // 自动换绑路径（createAndRotate 内部也走 startEntry，但带 autoStart=true）不得改此标记，
    // 由各自动路径在调用前自行判断 boundManually 并拒绝执行。
    if (!autoStart) runtime.boundManually = true
    runtime.phase = 'idle'
    runtime.pendingPrompt = ''
    runtime.pendingWaterline = null
    runtime.lastError = ''
    // v0.4.12：绑定 ≠ 启动。与 Python 版一致，必须人工点「开始」才放行派发。
    // autoStart 只给「新建并绑定本会话」这种一次到位的入口用。
    const wasRunning = String(runtime.runStatus || 'stopped') === 'running'
    /* v0.4.93（T-13）：换绑恢复。用户「先解绑再在新会话绑定」= 一次人工换绑，
     * 解绑时若任务本来在跑（unboundWhileRunning），绑定后要恢复运行并立即派发一次，
     * 否则换完绑任务静默不动，用户得自己再点一次「开始」。
     * 只在「本来在跑」且当前不是 running 时恢复；stopped 且非换绑场景不受影响
     * （普通「绑定 ≠ 启动」语义保持不变）。 */
    const resumeAfterRebind = runtime.unboundWhileRunning === true && !wasRunning && String(runtime.runStatus || '') !== 'running'
    if (resumeAfterRebind) runtime.unboundWhileRunning = false
    if ((autoStart || resumeAfterRebind) && !wasRunning) {
      markRunning(runtime, resumeAfterRebind ? '换绑后立即派发' : '绑定并自动开始', iso(clock))
      if (r.config.collab?.enabled === true && r.config.collab.mode === 'serial' && r.config.collab.tokenHold === true) {
        /* 2026-12-01（独立审计 B7）：启动时按 tokenHold 拿令牌前，先清环上其他持有人——
         * 旧实现直接置 true 不清对端，两个条目同时 tokenHold 启动会双持令牌，
         * 串行「同一时刻只有一方」被破坏（guard 只查本方）。与 takeCollabToken 同口径。 */
        for (const id of peerOf(entry).ids) {
          const peer = registry.get(id)
          if (!peer) continue
          const pr = runtimeOf(peer)
          if (pr.collabToken === true) {
            pr.collabToken = false
            pr.collabTokenChangedAt = iso(clock)
            await persist(peer)
            logEvent(entry, 'collab-take', { from: id, via: 'auto-start' })
          }
        }
        runtime.collabToken = true
        runtime.collabTokenChangedAt = iso(clock)
      }
    }
    const doc = readDoc(r.documents.progressPath)
    setWaterline(runtime, doc)
    await persist(entry)
    logEvent(entry, 'start', {
      sessionId: sid, prefixFingerprint: r.prefixFingerprint,
      runStatus: runtime.runStatus, claimed: claim.cleared, autoStart: Boolean(autoStart),
      resumedAfterRebind: resumeAfterRebind,
    })
    if (resumeAfterRebind) {
      // 与「继续」同源的 run-control 日志口径：让人从日志就能看出「换绑触发了派发」。
      logEvent(entry, 'run-control', { action: 'rebind-dispatch', from: 'stopped', to: runtime.runStatus, sessionId: sid })
      log(`[engine] ${entry.id} 换绑后立即派发（新会话 ${sid}）`)
    }

    /* v0.4.40（用户第 30 轮④）：绑定/换绑首轮**只发固定指令**（含协同动态段）。
     * 不再追加团队身份/任务身份段——用户明确要求「这些指令和后续所有指令都不需要」。
     * 身份信息仍在 system 段的固定指令里（任务目标/文档绑定/纪律齐全），
     * 且 tp_status、进度文档、日志都可查绑定关系，不需要每轮在 user 消息里复述。 */
    const text = buildExecution({
      instructionText: r.instructionText,
      collab: collabOf(entry, runtime),
      collabReadHint: collabReadHintOf(entry, runtime),
    })
    const gate = guard.check({ entryCfg: r.config, runtime, docChanged: true, agentStatus: host.statusOf(sid), allowManual: true })
    if (!gate.ok) {
      // v0.4.19l：runStatus=running（autoStart 或本就在跑）时 gate 瞬时拒绝
      //（会话忙 / 冷却 / 每小时上限）必须把首轮指令留成 pending，否则 tick 补投路径
      //（要求 pendingPrompt 非空）永远不触发，首轮静默丢失（与 manualDispatch v0.4.19g 同口径）。
      // runStatus=stopped 仍不留：绑定 ≠ 启动，停止的链本来就不该自己动起来。
      runtime.lastError = gate.reason
      if (String(runtime.runStatus || 'stopped') === 'running') {
        runtime.pendingPrompt = text
        runtime.pendingPhase = 'execution_injected'
        runtime.pendingWaterline = waterlineOf(doc)
        logEvent(entry, 'start-defer', { reason: gate.reason, sessionId: sid })
        await persist(entry)
        return {
          ok: true, bound: true, entryId: entry.id, sessionId: sid,
          prefixFingerprint: r.prefixFingerprint, runStatus: runtime.runStatus,
          dispatched: false, pending: true, reason: `gate: ${gate.reason}（已留待补投）`,
          claimed: claim.cleared,
        }
      }
      // 门禁拒绝时不留待派发：runStatus=stopped 的链本来就不该自己动起来。
      await persist(entry)
      return {
        ok: true, bound: true, entryId: entry.id, sessionId: sid,
        prefixFingerprint: r.prefixFingerprint, runStatus: runtime.runStatus,
        dispatched: false, pending: false, reason: `gate: ${gate.reason}`,
        hint: runtime.runStatus !== 'running' ? '已绑定。点「开始」才会自动派发。' : undefined,
        claimed: claim.cleared,
      }
    }
    const result = await inject(entry, runtime, text, 'execution_injected', { note: 'first round', doc })
    return {
      ok: result.ok, ...result, bound: true, entryId: entry.id, sessionId: sid,
      prefixFingerprint: r.prefixFingerprint, runStatus: runtime.runStatus, claimed: claim.cleared,
    }
  }

  /** 配置改动后显式接受一次缓存 miss；水位对齐到当前进度文档，下一轮只看之后新写的内容。 */
  async function rebind(entryId, confirm = '') {
    const entry = entryById(entryId)
    if (!entry) return { ok: false, reason: 'entry not found' }
    const r = resolved(entry)
    if (!r.ok) return { ok: false, reason: (r.errors || []).join(' | ') }
    const runtime = runtimeOf(entry)
    if (runtime.prefixFingerprint === r.prefixFingerprint) return { ok: true, changed: false, prefixFingerprint: r.prefixFingerprint }
    if (confirm !== 'CACHE-MISS') {
      return { ok: false, requiresConfirm: 'CACHE-MISS', reason: '修改会打散该会话 KV-cache 前缀', hint: '界面点「保存并重建前缀」或传 confirm="CACHE-MISS"' }
    }
    runtime.prefixFingerprint = r.prefixFingerprint
    runtime.needsRebind = false
    // T-55：重建成功 → 解除「已通知」锚点（同 startEntry:2904）。此后前缀再次变更
    // （defer-dispatch 再触发）时指纹与锚点不等，通知可以再发；不清就永远静默。
    runtime.rebindNotifiedAt = ''
    const docNow = readDoc(r.documents.progressPath)
    if (docNow.exists) setWaterline(runtime, docNow)
    else { runtime.contentHash = ''; runtime.contentLength = 0 }
    runtime.pendingPrompt = ''
    runtime.pendingWaterline = null
    runtime.pendingPhase = ''
    /* 审计中等（2026-11-29）：rebind 只清 pending 不留补投——runStatus=running 且会话空闲时，
     * tick 补投要求 pendingPrompt 非空才触发，静默自愈又因水位刚对齐走不到 stall-recover，
     * 指令最长滞留 3×silentStallMin（默认 60min）。参照 manualDispatch 的 v0.4.19g 口径：
     * 重建待派发指令留给 tick 下一个轮询周期补投（会话忙时 gate 拒绝会继续留待，不会丢）。 */
    if (String(runtime.runStatus || '') === 'running' && !TERMINAL_PHASES.has(runtime.phase)) {
      const rebuilt = dispatchText({
        instructionText: r.instructionText,
        firstRound: Number(runtime.sessionRound || 0) <= 0,
        identity: identityOf(entry, runtime),
        collab: collabOf(entry, runtime),
        collabReadHint: collabReadHintOf(entry, runtime),
      })
      runtime.pendingPrompt = rebuilt.text
      runtime.pendingPhase = 'execution_injected'
      runtime.pendingWaterline = waterlineOf(readDoc(r.documents.progressPath))
      runtime.lastNote = '前缀已重建（接受一次缓存 miss），水位已对齐；待派发指令已重建，等会话空闲自动补投'
    } else {
      runtime.lastNote = '前缀已重建（接受一次缓存 miss），水位对齐到当前进度文档'
    }
    await persist(entry)
    logEvent(entry, 'rebind', { prefixFingerprint: r.prefixFingerprint, pendingRebuilt: String(runtime.pendingPrompt || '') !== '' })
    return { ok: true, changed: true, prefixFingerprint: r.prefixFingerprint, pendingRebuilt: String(runtime.pendingPrompt || '') !== '' }
  }

  async function manualDispatch(entryId) {
    const entry = entryById(entryId)
    if (!entry) return { ok: false, reason: 'entry not found' }
    if (entry.enabled === false) return { ok: false, reason: DISABLED_REASON, disabled: true }
    const r = resolved(entry)
    if (!r.ok) return { ok: false, reason: (r.errors || []).join(' | ') }
    const runtime = runtimeOf(entry)
    if (ensureFrozen(entry, runtime, r)) return { ok: false, reason: 'needsRebind' }
    if (TERMINAL_PHASES.has(runtime.phase)) return { ok: false, reason: `phase=${runtime.phase}` }
    // v0.4.38（方案 D）：pendingPrompt 已带 mode 语义（onTurnEnd 生成时已选好短/全）；
    // 无 pending 时按当前会话轮次选择：首轮全文，后续 system 模式短触发语。
    const pending = runtime.pendingPrompt
    const chosen = pending
      ? { text: pending, mode: pending.startsWith(SHORT_TRIGGER_MARK) ? 'system-short' : 'user-full' }
      : dispatchText({
        instructionText: r.instructionText,
        firstRound: Number(runtime.sessionRound || 0) <= 0,
        identity: identityOf(entry, runtime), collab: collabOf(entry, runtime),
        collabReadHint: collabReadHintOf(entry, runtime),
      })
    const text = chosen.text
    const gate = guard.check({
      entryCfg: r.config, runtime, docChanged: true,
      agentStatus: host.statusOf(runtime.sessionId), allowManual: true,
    })
    if (!gate.ok) {
      // v0.4.19g：gate 拒绝（多为会话正忙）时也要把重建的指令留成 pending，
      // 否则 rebind 清空 pendingPrompt 后，tick 补投路径（要求 pendingPrompt 非空）永远不触发，
      // 任务卡死在 round N（真机：rebind + agent.status=running 组合）。
      /* v0.4.121（审计轻微）：只有「会自己变好」的拒绝才值得留待补投——会话忙、节流、in-flight、
       * 协同等令牌。runStatus=stopped/paused（要点开始/继续）、轮次上限、dispatch.mode=manual
       * 这类必须人工动作的拒绝，tick 每轮补投每轮被同一理由拒，日志刷屏还谎称「已留待补投」；
       * 这类不写 pending，把真实理由交回给点按钮的人。 */
      const retryable = !isTerminalGateReason(gate.reason)
        && (/agent\.status=/.test(gate.reason) || isThrottleGateReason(gate.reason)
          || /in-flight/.test(gate.reason) || /串行协同/.test(gate.reason))
      if (!retryable) return { ok: false, reason: `gate: ${gate.reason}` }
      runtime.pendingPrompt = text
      runtime.pendingPhase = 'execution_injected'
      runtime.pendingWaterline = waterlineOf(readDoc(r.documents.progressPath))
      runtime.lastError = gate.reason
      await persist(entry)
      return { ok: false, reason: `gate: ${gate.reason}（已留待补投）` }
    }
    return guard.withInFlight('entry:' + entry.id, () =>
      inject(entry, runtime, text, 'execution_injected', { note: 'manual dispatch' }))
  }

  /* 「创建计划」（docs/17）：借任务绑定的会话跑两步。第 1 步按 制定计划指令.md 分析方案、写分析报告；
   * 第 2 步按负责人的回答和 计划格式.md 写计划。每步轮末插件校验，缺项自动补正一次；分析结论
   * 「不可行」时停下等人决定。全程不改任务的运行开关和阶段，原来排着的待派发内容原样保留。 */
  const PLAN_TURN_TIMEOUT_MS = 30 * 60000
  const PLAN_PLACEHOLDER = '# 计划\n\n> 由「创建计划」生成；生成前这里只是占位。\n'

  function planDocText(file) {
    if (!file) return ''
    try { return String(readDoc(file).content || '') } catch { return '' }
  }

  /** 两份规范缺了就按内置模板补写（已存在不覆盖）；文件是空的按内置模板用。 */
  function ensurePlanSpecs(r) {
    const dir = path.join(r.pilotDir, 'instructions')
    const [guide, spec] = [[PLAN_GUIDE_FILE, PLAN_GUIDE_TEMPLATE], [PLAN_SPEC_FILE, PLAN_SPEC_TEMPLATE]].map(([name, template]) => {
      const file = path.join(dir, name)
      if (!fs.existsSync(file)) {
        fs.mkdirSync(dir, { recursive: true })
        fs.writeFileSync(file, template, 'utf8')
      }
      const text = planDocText(file)
      return { file, text: text.trim() ? text : template }
    })
    return { guidePath: guide.file, guideText: guide.text, specPath: spec.file, specText: spec.text }
  }

  function planSessionReason(runtime) {
    if (String(runtime.runStatus || 'stopped') === 'running') return '任务正在运行：先暂停或停止，再创建计划'
    if (!runtime.sessionId) return '任务还没绑定会话：先绑定会话（不用点开始），再创建计划'
    const st = String(host.statusOf(runtime.sessionId) || '')
    if (st && st !== 'idle') return `绑定的会话正忙（${st}）：等这一轮结束再试`
    return ''
  }

  function planContext(entryId, statuses) {
    const entry = entryById(entryId)
    if (!entry) return { ok: false, reason: 'entry not found' }
    const runtime = runtimeOf(entry)
    const pc = runtime.planCreate
    if (!pc || !statuses.includes(pc.status)) {
      return { ok: false, reason: `创建计划不在这一步（当前：${pc ? PLAN_STATUS_ZH[pc.status] || pc.status : '还没开始'}）` }
    }
    return { ok: true, entry, r: resolved(entry), runtime, pc }
  }

  async function planDispatch(entry, runtime, r, supplement, { status, attempt, note }) {
    if (!r.ok) return finishPlan(entry, runtime, 'failed', [`配置无效：${(r.errors || []).join(' | ')}`])
    const pc = runtime.planCreate
    const keep = {
      pendingPrompt: runtime.pendingPrompt, pendingPhase: runtime.pendingPhase,
      pendingNote: runtime.pendingNote, pendingWaterline: runtime.pendingWaterline,
    }
    const { text } = dispatchText({
      instructionText: r.instructionText,
      firstRound: Number(runtime.sessionRound || 0) <= 0,
      supplement,
    })
    Object.assign(pc, { status, attempt, turnStartedAt: iso(clock) })
    await persist(entry)
    const res = await guard.withInFlight('entry:' + entry.id, () => inject(entry, runtime, text, runtime.phase, { note }))
    Object.assign(runtime, keep)
    await persist(entry)
    if (res && res.ok) return { ok: true, status, planCreate: pc }
    return finishPlan(entry, runtime, 'failed', [`派发失败：${(res && res.reason) || 'unknown'}`])
  }

  async function finishPlan(entry, runtime, status, errors = []) {
    const pc = runtime.planCreate
    Object.assign(pc, { status, finishedAt: iso(clock), turnStartedAt: '' })
    if (errors.length) pc.errors = errors
    await persist(entry)
    const done = status === 'done'
    const warned = (pc.warnings || []).length
    logEvent(entry, done ? 'plan-created' : 'plan-failed', done
      ? { planPath: pc.planPath, tasks: pc.taskCount, warnings: warned }
      : { errors: pc.errors || [] })
    await emit(entry, runtime, done
      ? {
        kind: 'human_request',
        text: `创建计划：计划已写到 ${pc.planPath}，共 ${pc.taskCount} 个任务${warned ? `，${warned} 条提醒` : ''}。请过目，确认后再开始任务`,
        updateKey: `plan-done-${pc.finishedAt}`,
      }
      : { kind: 'error', text: `创建计划失败：${(pc.errors || []).slice(0, 3).join('；')}`, updateKey: `plan-failed-${pc.finishedAt}` })
    /* v0.4.95：计划完成的人审请求同样补原文日志行（与 toHuman 口径一致），否则待办格
     * 点击打开日志后，这类 waiting（计划待人过目）也没有内容可看。 */
    if (done) {
      logEvent(entry, 'human_request', { round: runtime.round, text: `创建计划：计划已写到 ${pc.planPath}，共 ${pc.taskCount} 个任务${warned ? `，${warned} 条提醒` : ''}。请过目，确认后再开始任务`, context: '', notified: false })
    }
    return { ok: done, status, planCreate: pc, reason: done ? '' : `创建计划失败：${(pc.errors || []).join('；')}` }
  }

  async function planWait(entry, runtime, status) {
    const pc = runtime.planCreate
    Object.assign(pc, { status, turnStartedAt: '' })
    await persist(entry)
    const asking = status === 'waiting_answers'
    logEvent(entry, asking ? 'plan-questions' : 'plan-infeasible', { questions: (pc.questions || []).length })
    await emit(entry, runtime, {
      kind: 'human_request',
      text: asking
        ? `创建计划：${pc.questions.length} 个问题待回答（在任务页回答，或全部按推荐）`
        : `创建计划：方案分析的结论是「不可行」。看过 ${pc.analysisPath} 后，选重新分析、仍按方案写计划或取消`,
      updateKey: `plan-${status}-${iso(clock)}`,
    })
    /* v0.4.95：计划问询/不可行的人审请求同样补原文日志行（口径同上）。 */
    logEvent(entry, 'human_request', {
      round: runtime.round,
      text: asking
        ? `创建计划：${pc.questions.length} 个问题待回答（在任务页回答，或全部按推荐）`
        : `创建计划：方案分析的结论是「不可行」。看过 ${pc.analysisPath} 后，选重新分析、仍按方案写计划或取消`,
      context: '', notified: false,
    })
    return { ok: true, status, planCreate: pc }
  }

  function planStepOne(r, pc) {
    const specs = ensurePlanSpecs(r)
    Object.assign(pc, { specPath: specs.specPath, guidePath: specs.guidePath })
    return buildPlanStep({
      step: 1, solutionPath: pc.solutionPath, refs: (r.documents || {}).referencePaths || [],
      analysisPath: pc.analysisPath, planPath: pc.planPath, specPath: specs.specPath,
      progressPath: pc.progressPath, guideText: specs.guideText,
    })
  }

  async function planWrite(entry, runtime, r) {
    const pc = runtime.planCreate
    const specs = ensurePlanSpecs(r)
    Object.assign(pc, { specPath: specs.specPath, guidePath: specs.guidePath })
    const answers = formatAnswers(pc.questions || [], pc.answers || [])
    const supplement = buildPlanStep({
      step: 2, solutionPath: pc.solutionPath, refs: (r.documents || {}).referencePaths || [],
      analysisPath: pc.analysisPath, planPath: pc.planPath, specPath: specs.specPath,
      progressPath: pc.progressPath, guideText: specs.guideText, specText: specs.specText,
      answersText: pc.overrideInfeasible
        ? `- 负责人看过「不可行」的结论，决定仍按方案写计划：分析报告里列的风险写进对应任务的「风险与回滚」。\n${answers}`
        : answers,
    })
    return planDispatch(entry, runtime, r, supplement, { status: 'writing', attempt: 1, note: 'plan writing' })
  }

  async function planTurnEnd(entry, runtime, r, reasonKind) {
    const pc = runtime.planCreate
    if (!r.ok) return finishPlan(entry, runtime, 'failed', [`配置无效：${(r.errors || []).join(' | ')}`])
    if (!COMPLETED_KINDS.has(reasonKind)) {
      const why = runtime.lastTurnEndReason ? `：${runtime.lastTurnEndReason}` : ''
      return finishPlan(entry, runtime, 'failed', [`这一轮没有正常结束（${reasonKind || 'unknown'}${why}），看过会话后可再点一次创建计划`])
    }
    const canFix = Number(pc.attempt || 1) < 2
    if (pc.status === 'analyzing') {
      const v = validateAnalysis(planDocText(pc.analysisPath))
      Object.assign(pc, {
        conclusion: v.conclusion, points: v.points, questions: v.questions,
        errors: v.errors, warnings: v.warnings, turnStartedAt: '',
      })
      logEvent(entry, 'plan-analysis', {
        ok: v.ok, attempt: pc.attempt, conclusion: v.conclusion,
        points: v.points.length, questions: v.questions.length, errors: v.errors,
      })
      if (!v.ok) {
        if (!canFix) return finishPlan(entry, runtime, 'failed', v.errors)
        return planDispatch(entry, runtime, r, buildPlanFix({ kind: 'analysis', file: pc.analysisPath, errors: v.errors }),
          { status: 'analyzing', attempt: 2, note: 'plan analysis fix' })
      }
      if (v.conclusion === '不可行') return planWait(entry, runtime, 'infeasible')
      if (v.questions.length) return planWait(entry, runtime, 'waiting_answers')
      return planWrite(entry, runtime, r)
    }
    const v = validatePlan(planDocText(pc.planPath), planDocText(pc.specPath), { points: pc.points || [] })
    Object.assign(pc, { errors: v.errors, warnings: v.warnings, taskCount: v.tasks.length, turnStartedAt: '' })
    if (v.ok) return finishPlan(entry, runtime, 'done')
    if (!canFix) return finishPlan(entry, runtime, 'failed', v.errors)
    return planDispatch(entry, runtime, r, buildPlanFix({ kind: 'plan', file: pc.planPath, errors: v.errors }),
      { status: 'writing', attempt: 2, note: 'plan fix' })
  }

  async function planTimeoutCheck(entry, runtime) {
    const pc = runtime.planCreate
    if (!PLAN_TURN.has(pc.status) || !pc.turnStartedAt) return false
    if (Number(clock()) - Date.parse(pc.turnStartedAt) <= PLAN_TURN_TIMEOUT_MS) return false
    pc.ignoreTurnEndUntil = new Date(Number(clock()) + PLAN_TURN_TIMEOUT_MS).toISOString()
    logEvent(entry, 'plan-timeout', { status: pc.status, turnStartedAt: pc.turnStartedAt })
    await finishPlan(entry, runtime, 'failed', [`这一轮超过 ${PLAN_TURN_TIMEOUT_MS / 60000} 分钟还没结束，已不再等；看过会话后可再点一次创建计划`])
    return true
  }

  /** 「计划」没单独配置时用人在对话框里定的路径：建占位文件、写进文档绑定、重建前缀（对话框已说明会有一次缓存 miss）。 */
  async function bindPlanPath(entry, r, chosen) {
    const projectDir = String(r.config.projectDir || entry.projectDir || '')
    const file = path.resolve(projectDir, String(chosen).trim())
    if (!/\.md$/i.test(file)) return { ok: false, reason: `计划文件要用 .md：${file}` }
    const docs = r.documents || {}
    if (sameDir(file, docs.progressPath) || sameDir(file, docs.solutionPath)) {
      return { ok: false, reason: '计划文件不能和方案或进度文档是同一个文件' }
    }
    if (!fs.existsSync(file)) {
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, PLAN_PLACEHOLDER, 'utf8')
    }
    await registry.writeConfig(entry, { documents: { ...(r.config.documents || {}), planPath: file } })
    const rb = await rebind(entry.id, 'CACHE-MISS')
    if (!rb.ok) return { ok: false, reason: `计划路径已写进文档绑定，但前缀没能重建：${rb.reason}` }
    logEvent(entry, 'plan-path-bound', { planPath: file })
    return { ok: true, planPath: file }
  }

  /**
   * 创建计划第 1 步。前提：任务没在运行、绑了会话且会话空闲、方案有内容、「计划」单独配了文件。
   * 「计划」没单独配置时先返回 needsPlanPath，带上 planPath 再调一次就绑定并继续。
   * 分析报告或计划已有内容时先返回 needsOverwrite，确认后（overwrite=true）旧文件移进回收目录再开始。
   */
  async function createPlan(entryId, { overwrite = false, planPath: chosenPlanPath = '' } = {}) {
    const entry = entryById(entryId)
    if (!entry) return { ok: false, reason: 'entry not found' }
    let r = resolved(entry)
    if (!r.ok) return { ok: false, reason: `配置无效: ${(r.errors || []).join(' | ')}` }
    const runtime = runtimeOf(entry)
    const blocked = planBusyReason(runtime.planCreate) || planSessionReason(runtime)
    if (blocked) return { ok: false, reason: blocked }
    if (ensureFrozen(entry, runtime, r)) {
      return { ok: false, reason: 'needsRebind：固定指令或文档已改，先确认 CACHE-MISS 重建前缀，再创建计划' }
    }
    const docs = r.documents || {}
    const solutionPath = String(docs.solutionPath || '')
    if (!planDocText(solutionPath).trim()) return { ok: false, reason: `方案文件不存在或是空的：${solutionPath || '（未配置）'}` }
    let planPath = String(docs.planPath || '')
    if (!planPath || sameDir(planPath, docs.progressPath)) {
      if (!String(chosenPlanPath || '').trim()) {
        return {
          ok: false, needsPlanPath: true, suggestedPlanPath: siblingDocPath(solutionPath, '实施计划'),
          reason: '「计划」还没单独配置（现在用的是进度文档）：先定计划文件路径',
        }
      }
      const bound = await bindPlanPath(entry, r, chosenPlanPath)
      if (!bound.ok) return bound
      r = resolved(entry)
      if (!r.ok) return { ok: false, reason: `配置无效: ${(r.errors || []).join(' | ')}` }
      planPath = bound.planPath
    }
    const analysisPath = siblingDocPath(solutionPath, '方案分析')
    const existing = [analysisPath, planPath].filter((file) => fs.existsSync(file) && !isPlaceholderDoc(planDocText(file)))
    if (existing.length && !overwrite) {
      return { ok: false, needsOverwrite: true, existing, reason: `这些文件已有内容：${existing.join('、')}。确认覆盖后，旧文件先移进回收目录` }
    }
    const trashed = []
    for (const file of existing) {
      const moved = moveToTrash(file, { trashDir: projectTrashDirOf(entry), clock, log: cfg.log })
      if (!moved.ok) return { ok: false, reason: `旧文件没能移进回收目录（${moved.reason}），没有开始创建：${file}` }
      trashed.push({ from: file, to: moved.dest })
      // 计划文件挂在文档绑定上，缺了整条任务的配置都会判无效。
      if (sameDir(file, planPath)) fs.writeFileSync(planPath, PLAN_PLACEHOLDER, 'utf8')
    }
    runtime.planCreate = {
      status: 'analyzing', attempt: 1, startedAt: iso(clock), turnStartedAt: '', finishedAt: '',
      solutionPath, analysisPath, planPath, progressPath: String(docs.progressPath || ''),
      specPath: '', guidePath: '', conclusion: '', points: [], questions: [], answers: [],
      errors: [], warnings: [], taskCount: 0, trashed, overrideInfeasible: false, ignoreTurnEndUntil: '',
    }
    logEvent(entry, 'plan-create-start', { solutionPath, analysisPath, planPath, trashed })
    return planDispatch(entry, runtime, r, planStepOne(r, runtime.planCreate),
      { status: 'analyzing', attempt: 1, note: 'plan analysis' })
  }

  /** 回答第 1 步提的问题，然后写计划。useDefaults=true 表示全部按推荐。 */
  async function answerPlan(entryId, { answers = [], useDefaults = false } = {}) {
    const ctx = planContext(entryId, ['waiting_answers'])
    if (!ctx.ok) return ctx
    const { entry, r, runtime, pc } = ctx
    const blocked = planSessionReason(runtime)
    if (blocked) return { ok: false, reason: blocked }
    const byId = new Map((pc.questions || []).map((q) => [q.id, q]))
    pc.answers = useDefaults ? [] : (Array.isArray(answers) ? answers : []).flatMap((a) => {
      const q = byId.get(String((a && a.id) || '').trim())
      if (!q) return []
      const choice = String(a.choice || '').trim().toUpperCase()
      const note = String(a.note || '').trim().slice(0, 2000)
      return [{ id: q.id, choice: (q.options || []).some((o) => o.key === choice) ? choice : '', note }]
    })
    logEvent(entry, 'plan-answered', {
      answered: pc.answers.filter((a) => a.choice || a.note).length, total: byId.size, useDefaults: Boolean(useDefaults),
    })
    return planWrite(entry, runtime, r)
  }

  /** 分析结论「不可行」后由人选：reanalyze 改完方案重新分析；continue 仍按方案写计划。取消走 cancelPlan。 */
  async function resolveInfeasible(entryId, action) {
    const ctx = planContext(entryId, ['infeasible'])
    if (!ctx.ok) return ctx
    const { entry, r, runtime, pc } = ctx
    const act = String(action || '').trim()
    if (act !== 'reanalyze' && act !== 'continue') {
      return { ok: false, reason: `不认识的选择：${act || '（空）'}，只能是 reanalyze（重新分析）或 continue（仍按方案写计划）` }
    }
    if (act === 'continue' && (pc.questions || []).length) {
      pc.overrideInfeasible = true
      logEvent(entry, 'plan-infeasible-resolved', { action: act })
      return planWait(entry, runtime, 'waiting_answers')
    }
    const blocked = planSessionReason(runtime)
    if (blocked) return { ok: false, reason: blocked }
    logEvent(entry, 'plan-infeasible-resolved', { action: act })
    if (act === 'continue') {
      pc.overrideInfeasible = true
      return planWrite(entry, runtime, r)
    }
    Object.assign(pc, { conclusion: '', points: [], questions: [], answers: [], errors: [], warnings: [], overrideInfeasible: false })
    return planDispatch(entry, runtime, r, planStepOne(r, pc), { status: 'analyzing', attempt: 1, note: 'plan reanalysis' })
  }

  async function cancelPlan(entryId) {
    const ctx = planContext(entryId, [...PLAN_BUSY])
    if (!ctx.ok) return ctx
    const { entry, runtime, pc } = ctx
    const from = pc.status
    const inTurn = PLAN_TURN.has(from)
    Object.assign(pc, {
      status: 'cancelled', finishedAt: iso(clock), turnStartedAt: '',
      ignoreTurnEndUntil: inTurn ? new Date(Number(clock()) + PLAN_TURN_TIMEOUT_MS).toISOString() : '',
    })
    await persist(entry)
    logEvent(entry, 'plan-cancelled', { from })
    return { ok: true, status: 'cancelled', planCreate: pc, note: inTurn ? '会话里这一轮仍会跑完，结果不再校验' : '' }
  }

  /** 人改过计划后重新校验：只读文件、不派发；有上次的分析要点就连覆盖一起查。 */
  async function revalidatePlan(entryId) {
    const entry = entryById(entryId)
    if (!entry) return { ok: false, reason: 'entry not found' }
    const r = resolved(entry)
    if (!r.ok) return { ok: false, reason: `配置无效: ${(r.errors || []).join(' | ')}` }
    const runtime = runtimeOf(entry)
    const busy = planBusyReason(runtime.planCreate)
    if (busy) return { ok: false, reason: busy }
    const docs = r.documents || {}
    const planPath = String(docs.planPath || '')
    if (!planPath || sameDir(planPath, docs.progressPath)) {
      return { ok: false, reason: '「计划」还没单独配置（现在用的是进度文档），没有可校验的计划文件' }
    }
    const specs = ensurePlanSpecs(r)
    const old = runtime.planCreate
    const prev = old && old.planPath && sameDir(old.planPath, planPath) ? old : null
    const v = validatePlan(planDocText(planPath), specs.specText, { points: (prev && prev.points) || [] })
    runtime.planCreate = {
      ...(prev || {
        startedAt: '', finishedAt: '', solutionPath: String(docs.solutionPath || ''), analysisPath: '',
        progressPath: String(docs.progressPath || ''), conclusion: '', points: [], questions: [], answers: [],
        trashed: [], overrideInfeasible: false, ignoreTurnEndUntil: (old && old.ignoreTurnEndUntil) || '',
      }),
      planPath, specPath: specs.specPath, guidePath: specs.guidePath, turnStartedAt: '',
      status: v.ok ? 'done' : 'failed', errors: v.errors, warnings: v.warnings, taskCount: v.tasks.length,
      validatedAt: iso(clock),
    }
    await persist(entry)
    logEvent(entry, 'plan-validated', { planPath, ok: v.ok, tasks: v.tasks.length, errors: v.errors.length, warnings: v.warnings.length })
    return { ok: true, valid: v.ok, tasks: v.tasks, errors: v.errors, warnings: v.warnings, planCreate: runtime.planCreate }
  }

  /**
   * v0.4.19h（用户要求「自动化新建」）：一键创建 GUI 可见对话并换绑。
   * 走宿主 sessionController.create（等价于 Ctrl+N 建普通会话，绝非无头 ctx.agents.create），
   * 再用 startEntry 绑定 + 首轮派发。用于把任务执行会话与「当前管理对话」分离，
   * 根治 agent.status 恒 running 导致 tick 补投永远被拦的死结。
   */
  async function createAndRotate(entryId, { cwd = '', resumeFirst = false } = {}) {
    const entry = entryById(entryId)
    if (!entry) return { ok: false, reason: 'entry not found' }
    if (entry.enabled === false) return { ok: false, reason: DISABLED_REASON, disabled: true }
    const r = resolved(entry)
    if (!r.ok) return { ok: false, reason: `配置无效: ${(r.errors || []).join(' | ')}` }
    const runtime = runtimeOf(entry)
    if (runtime.phase === 'waiting_human') {
      if (!resumeFirst) return { ok: false, reason: 'phase=waiting_human（请先解除等待或传 resumeFirst:true）' }
      await resumeEntry(entryId)
    }
    const targetCwd = String(cwd || r.config.projectDir || entry.projectDir || '')
    const created = await host.createGuiSession({ cwd: targetCwd })
    if (!created.ok) return { ok: false, reason: created.reason, needGuiSession: false }
    /* v0.4.26（用户第 6 轮反馈①）：会话标题带序号「<显示名> · TP · 001」，补零到 3 位便于排序。
     * T-83（docs/27）：序号 = 这是任务的第几个会话。换绑前才把旧会话推进 history（见下），
     * 此刻正在用的会话还没记进去，要单独算上（旧写法只算 history，从第二个会话起少 1）。
     * 算法见 pure/session-seq.js 的 sessionSeqLabel。 */
    const displayName = String(entry.displayName || '').trim() || entry.id
    const sessionSeq = sessionSeqLabel(runtime.sessionHistory?.length, Boolean(runtime.sessionId))
    const titleWanted = `${displayName} · TP · ${sessionSeq}`
    let titleResult = { ok: false, reason: 'skipped' }
    if (typeof host.renameSession === 'function') {
      titleResult = host.renameSession(created.sessionId, titleWanted)
      if (!titleResult.ok) log(`[engine] ${entry.id} 新会话改标题失败（不影响运行）: ${titleResult.reason}`)
    }
    // 换绑前保留旧会话历史（与 rotateSession 一致），便于清理/追溯。
    const previous = String(runtime.sessionId || '')
    if (previous && previous !== created.sessionId) {
      runtime.parentSessionId = previous
      runtime.sessionHistory = [...(runtime.sessionHistory || []), {
        sessionId: previous, untilRound: runtime.round, at: iso(clock),
      }].slice(-100)
      runtime.sessionRound = 0
      await persist(entry)
    }
    // 绑定到新会话：接受一次 KV-cache miss（新会话本来就没有旧前缀），并自动继续运行。
    // v0.4.19t（用户补充规则）：「新建会话」是绑定后允许自动解绑的唯一例外——
    // 这是人工在界面主动点「新建会话并派发」按钮触发的，startEntry 以 autoStart=true 放行。
    // 其余自动路径（按轮次轮换 / 连续 error / 孤儿换绑）都不得改绑人工绑定的任务。
    const bound = await startEntry(entryId, {
      sessionId: created.sessionId, confirm: 'CACHE-MISS', autoStart: true,
    })
    if (!bound.ok) return { ok: false, reason: `新会话已建但绑定失败：${bound.reason || ''}`, sessionId: created.sessionId }
    logEvent(entry, 'session-created', { parent: runtime.parentSessionId || '', sessionId: created.sessionId, via: created.via, cwd: targetCwd, title: titleResult.ok ? titleWanted : '' })
    return {
      ok: true, sessionId: created.sessionId, via: created.via,
      title: titleResult.ok ? titleWanted : '',
      titleError: titleResult.ok ? '' : titleResult.reason,
      bound, runStatus: runtimeOf(entry).runStatus, round: runtimeOf(entry).round,
      note: '已自动新建 GUI 对话并换绑；后续轮次在新会话中执行',
    }
  }

  async function rotateNow(entryId, { resumeFirst = false } = {}) {
    const entry = entryById(entryId)
    if (!entry) return { ok: false, reason: 'entry not found' }
    if (entry.enabled === false) return { ok: false, reason: DISABLED_REASON, disabled: true }
    const r = resolved(entry)
    /* 审计中等（2026-11-30）：其他入口都先判 r.ok，这里漏了——配置无效时 r.config 是
     * 不完整对象，guard 可能先放行、随后 readDoc(r.documents.progressPath) 直接
     * TypeError。先挡住，与 manualDispatch/startEntry/runControl 同口径。 */
    if (!r.ok) return { ok: false, reason: `配置无效: ${(r.errors || []).join(' | ')}` }

    /**
     * v0.4.2 真机事故：旧版先 rotateSession()（真创建会话 + 写 runtime.sessionId），
     * 再过 guard.check；waiting_human 时门禁拒绝，却留下一个已创建、已绑定的孤儿会话，
     * 界面只看到 ok:false。现在先过闸：任何硬拒绝都不碰宿主、不改 sessionId。
     * agentStatus 传空，因为轮换本来就是要换掉旧会话，旧会话不活跃不应成为拒绝理由。
     */
    const precheck = (rt) => guard.check({
      entryCfg: r.config, runtime: rt, docChanged: true,
      agentStatus: undefined, allowManual: true,
    })
    let pre = precheck(runtimeOf(entry))
    if (!pre.ok && runtimeOf(entry).phase === 'waiting_human' && resumeFirst) {
      // 用户在界面显式点了「恢复并新建会话」才算确认解除人工等待，不擅自放行。
      await resumeEntry(entry.id)
      pre = precheck(runtimeOf(entry))
    }
    if (!pre.ok) {
      const phase = runtimeOf(entry).phase
      const human = phase === 'waiting_human'
      return {
        ok: false, reason: `rotate gate: ${pre.reason}`, phase,
        requiresConfirm: human ? 'RESUME-FIRST' : '',
        hint: human
          ? '当前处于 waiting_human（上次新建会话失败或人工协助中）。请先点「恢复」，或点「恢复并新建会话」显式确认。'
          : '请先解除当前终态 / 等待冷却或派发预算恢复后再新建会话。',
      }
    }

    const runtime = runtimeOf(entry)
    const doc = readDoc(r.documents.progressPath)
    const rotated = await rotateSession(entry, runtime, doc)
    if (!rotated.ok) return rotated
    /* v0.4.40（用户第 30 轮④）：新会话首轮**只发固定指令**。
     * 原实现拼 `## 交接`（前序会话 + 进度末尾 60 行摘要）与团队/任务身份段，
     * 用户明确不要。这里改为：首轮 = 固定指令全文（system 段同时承载全文），
     * 不追加 handoff、不追加身份段；换绑本身已在审计日志里留痕。 */
    const text = buildExecution({
      instructionText: r.instructionText,
      collab: collabOf(entry, runtime),
      collabReadHint: collabReadHintOf(entry, runtime),
    })
    const gate = guard.check({ entryCfg: r.config, runtime, docChanged: true, agentStatus: host.statusOf(runtime.sessionId), allowManual: true })
    if (!gate.ok) {
      runtime.pendingPrompt = text
      runtime.pendingPhase = 'execution_injected'
      runtime.lastError = `rotate gate: ${gate.reason}`
      await persist(entry)
      return { ok: false, reason: runtime.lastError, sessionId: runtime.sessionId, pending: true }
    }
    const result = await inject(entry, runtime, text, 'execution_injected', { note: 'manual rotate' })
    return { ...result, parentSessionId: rotated.parent, sessionId: runtime.sessionId }
  }

  /** v0.4.12 协同状态（界面展示 + 对端互查用）。v0.4.13：支持多对端，旧单值字段保留兼容。 */
  function collabStatus(entry, runtime, r) {
    const c = (r && r.ok ? r.config.collab : null) || {}
    const peerList = entry ? peerOf(entry).entries : []
    const runOf = (p) => {
      const pr = runtimeOf(p)
      return {
        entryId: p.id, displayName: p.displayName,
        sessionId: pr.sessionId || '', runStatus: pr.runStatus || 'stopped',
        phase: pr.phase, round: Number(pr.round || 0), collabToken: pr.collabToken === true,
      }
    }
    const peerRuns = peerList.map(runOf)
    return {
      enabled: c.enabled === true,
      mode: c.mode || 'parallel',
      docPath: c.docPath || '',
      docResolved: (r && r.documents ? r.documents.collabPath : '') || '',
      docExists: Boolean(r && r.ok && r.documents.collabPath && readDoc(r.documents.collabPath).exists),
      // v0.4.13 多对端（新）
      peerEntryIds: peerList.map(p => p.id),
      peers: peerList.map(p => ({ entryId: p.id, displayName: p.displayName })),
      peerRuns,
      // 旧单值字段：保留为「首个对端」，老界面/老代码继续可用
      peerEntryId: c.peerEntryId || '',
      peerSessionId: c.peerSessionId || '',
      peer: peerList[0] || null,
      peerRun: peerRuns[0] || null,
      peerCount: peerList.length,
      // 令牌只在串行模式下有意义；并行模式恒报 false，避免界面显示误导。
      tokenHold: (c.mode || 'parallel') === 'serial' && runtime.collabToken === true,
      tokenChangedAt: runtime.collabTokenChangedAt || '',
      handoffAt: runtime.collabHandoffAt || '',
      requestMarker: c.requestMarker || '【协同】',
      doneMarker: c.doneMarker || '编号完成',
      seq: Number(runtime.collabSeq || 0),
      docBaselineAt: runtime.collabDocBaselineAt || '',
      pendingRead: runtime.collabPendingRead === true,
      pendingReadAt: runtime.collabPendingReadAt || '',
      lastSyncAt: runtime.collabLastSyncAt || '',
    }
  }

  /** v0.4.147：还「真的需要人裁」的阻塞点数——扣掉已被自动裁决授权出去的项。
   * 自动裁决关着时返回全部（关掉开关后这些项要回到清单里等人）。 */
  /**
   * v0.4.156（架构收口）：「哪些阻塞点真的还需要人处理」的唯一口径。
   *
   * 为什么必须只有一个口径：这个概念原来被独立实现了 6 次（status、listStatus、
   * autoAuthorizeBacklog、轮末记账、humanItemsOf、客户端宫格），每处规则略有不同。
   * 于是每加一条约束（dismissed、decision.enabled…）就要改 6 处，漏一处就自相矛盾——
   * 这不是「又一处 bug」，是同一个概念没有单一来源。实测：关掉自动裁决后宫格显示 1 项、
   * 面板显示 2 项。
   *
   * 两条约束只在这里定义：
   *   ① 已被自动裁决授权（且开关仍开着）的项不算——机器已按人预设的方向裁过；
   *   ② 已被人工清除（dismissedBlocks）的项不算——人明确说过不用管。
   * 返回过滤后的数组（保留原对象），调用方只负责显示或计数。
   */
  function manualBlocksOf(runtime, config) {
    const all = Array.isArray(runtime.openBlocks) ? runtime.openBlocks : []
    const decisionEnabled = Boolean(config && config.decision && config.decision.enabled === true)
    const auto = autoDecidedBlockSet(runtime, decisionEnabled)
    const dismissed = dismissedBlockSet(runtime)
    return all.filter(b => b && b.key && !auto.has(String(b.key)) && !dismissed.has(String(b.key)))
  }
  function humanBlockCountOf(runtime, config) {
    /* v0.4.156：委托唯一口径，不再自己算一遍。 */
    return manualBlocksOf(runtime, config).length
  }

  /**
   * v0.4.148（017 用户 2026-12-06「我设了自动裁决，为什么还要我裁决」）：
   * 把清单里还没被授权过的阻塞点一次性按预设方向授权掉。
   *
   * 为什么必须在「继续/开始」时做一次：自动裁决原本只在**轮末**生效，而任务一旦暂停，
   * 就不会再有任何轮末——那几十项历史阻塞点只能永远停在「待人工」里等人逐条点。
   * 方向是人早就设好的（如「最优方案」），插件不需要分析模型也能授权，
   * 所以这些项根本不该变成要人点的待办。
   *
   * 只在 decision.enabled 为真时动作；关掉自动裁决时什么都不做（那些项就该回清单等人）。
   *
   * v0.4.157（架构修正）：能不能把建议送出去，由**调用方**告诉它（opts.willDispatch），
   * 不再自己按 runStatus 猜。原来它读 runStatus==='running' 判断，但 runControl 里它跑在
   * markRunning 之前——那一刻 runStatus 还是 paused，于是「点继续」永远被当成「送不出去」，
   * 建议一条都写不出来，全靠后面 flush 补救；而 flush 的触发标记只有 tick 路径会置位。
   * 两条路径的语义就这么错位了。
   * @param {{ willDispatch?: boolean }} [opts] willDispatch=true 表示紧接着就会派发，建议能送达。
   * @returns {{ ok: boolean, count: number, adviceWritten: boolean }}
   */
  function autoAuthorizeBacklog(entry, runtime, config, opts = {}) {
    const dc = (config && config.decision) || {}
    if (dc.enabled !== true) return { ok: false, count: 0 }
    const blocks = Array.isArray(runtime.openBlocks) ? runtime.openBlocks : []
    const decided = (Array.isArray(runtime.autoDecidedBlocks) ? runtime.autoDecidedBlocks : [])
      .map(k => String(k || '').trim()).filter(Boolean)
    const pending = blocks.filter(b => b && b.key && !decided.includes(String(b.key)))
    if (!pending.length) return { ok: false, count: 0 }
    const direction = DECISION_DIRECTIONS[dc.direction] ? dc.direction : 'recommend'
    const keys = pending.map(b => String(b.key || '')).filter(Boolean)
    /* v0.4.151：容量与 openBlocks 同口径（50）；只留仍在清单里的键。 */
    const keep = new Set(blocks.map(b => String((b && b.key) || '')).filter(Boolean))
    runtime.autoDecidedBlocks = [...decided, ...keys]
      .filter((k, i, arr) => arr.indexOf(k) === i)
      .filter(k => !keep.size || keep.has(k))
      .slice(-50)
    const names = pending.map(b => String((b && (b.name || b.text)) || '').slice(0, 40)).filter(Boolean)
    /* v0.4.153：建议只在「下一次派发能把它带出去」时才写。
     * 暂停/停止状态写进去没人消费——更糟的是 autoDecidedBlocks 已经记了「已授权」，
     * 人再点「继续」时因为「没有未授权项」而不再补写，任务模型永远收不到这条授权，
     * 插件却认为它已经知道了（静默不一致）。所以这里分开：记账随时可做，建议按需写。 */
    /* v0.4.157：由调用方声明「紧接着会不会派发」；只有 tick 兜底这种「不确定何时再派发」
     * 的场景才需要待补标记。显式传参比猜 runStatus 可靠——那个值在本函数执行时还没更新。 */
    const canDeliver = opts.willDispatch === true
    runtime.autoDecideAdvicePending = canDeliver ? false : true
    if (canDeliver) {
      setGateAdvice(entry, { tool: '自动裁决' }, buildDecisionAdvice({ direction, auto: true })
        + (names.length ? `\n\n本次已自动裁决的阻塞点（${names.length} 项）：${names.join('、')}。` : ''), {
        scene: 'blocker-decision', direction, directionLabel: DECISION_DIRECTIONS[direction],
        block: names.join('\n'),
      })
    }
    logEvent(entry, 'run-control', {
      action: 'block-auto-decide-backlog', count: keys.length, direction, round: runtime.round,
      adviceWritten: canDeliver,
    })
    return { ok: true, count: keys.length, adviceWritten: canDeliver }
  }
  /**
   * v0.4.153：把「已授权但建议没送出去」的那一笔补上。
   *
   * 场景：tick 兜底授权时任务已暂停 → 建议写不出去，但 autoDecidedBlocks 已经记了「已授权」，
   * 于是之后再点「继续」也不会重新授权（没有未授权项了），任务模型永远收不到这条授权，
   * 插件却认为它知道了——静默不一致。这里在真正能派发时按需要补一次。
   */
  function flushPendingAutoDecideAdvice(entry, runtime, config) {
    if (runtime.autoDecideAdvicePending !== true) return false
    const dc = (config && config.decision) || {}
    if (dc.enabled !== true) { runtime.autoDecideAdvicePending = false; return false }
    const blocks = Array.isArray(runtime.openBlocks) ? runtime.openBlocks : []
    const decided = new Set((Array.isArray(runtime.autoDecidedBlocks) ? runtime.autoDecidedBlocks : [])
      .map(k => String(k || '').trim()).filter(Boolean))
    const authorized = blocks.filter(b => b && b.key && decided.has(String(b.key)))
    runtime.autoDecideAdvicePending = false
    if (!authorized.length) return false
    const direction = DECISION_DIRECTIONS[dc.direction] ? dc.direction : 'recommend'
    const names = authorized.map(b => String((b && (b.name || b.text)) || '').slice(0, 40)).filter(Boolean)
    setGateAdvice(entry, { tool: '自动裁决' }, buildDecisionAdvice({ direction, auto: true })
      + (names.length ? `\n\n本次已自动裁决的阻塞点（${names.length} 项）：${names.join('、')}。` : ''), {
      scene: 'blocker-decision', direction, directionLabel: DECISION_DIRECTIONS[direction],
      block: names.join('\n'),
    })
    logEvent(entry, 'run-control', { action: 'block-auto-decide-advice-flushed', count: names.length, round: runtime.round })
    return true
  }
  function status(entryId) {
    const entry = entryId ? entryById(entryId) : registry.active()
    if (!entry) return null
    const r = resolved(entry)
    const runtime = runtimeOf(entry)
    // v0.4.12 任务模型记录：只读识别当前会话人工选定的模型并落进 runtime.lastModel。
    // 人工切换模型后下一次 status 就会更新——这就是「自动识别并跟随」。
    let model = { ok: false, provider: '', model: '', reasoningEffort: '', source: '' }
    try {
      model = host.modelOf ? host.modelOf(runtime.sessionId) : model
      if (model.ok) {
        const next = {
          provider: model.provider, model: model.model,
          reasoningEffort: model.reasoningEffort, source: model.source, at: iso(clock),
        }
        const prev = runtime.lastModel || {}
        if (prev.provider !== next.provider || prev.model !== next.model || prev.reasoningEffort !== next.reasoningEffort) {
          runtime.lastModel = next
          runtime.modelHistory = [...(runtime.modelHistory || []), next].slice(-30)
          runtimeStore(entry).save()
          logEvent(entry, 'model-detected', { provider: next.provider, model: next.model, source: next.source })
        }
      }
    } catch {}
    return {
      /* v0.4.91（用户指令）：完成进度由任务模型按固定指令在进度文档写明文
       * `## 进度标记` 提供，插件只解析并显示；读不到或格式不符 → progress=null
       * （状态宫格不显示该格），**绝不回落自动估算**（编号/轮次口径保留在
       * progressOf() 供其它调用方使用，不再用于本状态显示）。 */
      progress: (() => {
        /* v0.4.159（2026-12-13 串任务 bug）：从未真正开工过的任务，
         * 不读共享进度文档里的旧 `## 进度标记`（那是同项目其他任务写的），
         * progress=null → 面板不显示完成进度这一格。 */
        if (!hasTaskStarted(runtime)) return null
        try {
          const doc = readDoc(r.documents.progressPath)
          return doc.exists ? parseProgressMarker(doc.content) : null
        } catch { return null }
      })(),
      entryId: entry.id,
      displayName: entry.displayName,
      projectDir: entry.projectDir,
      enabled: entry.enabled !== false,
      active: (registry.active() || {}).id === entry.id,
      hostStatus: String(host.statusOf(runtime.sessionId) || 'not-live'),
      lastTurnEnd: runtime.lastTurnEndAt
        ? { at: runtime.lastTurnEndAt, kind: runtime.lastTurnEndKind, hostStatus: runtime.lastHostStatus } : null,
      prefixFingerprint: runtime.prefixFingerprint || '',
      needsRebind: Boolean(runtime.needsRebind) || prefixDrift(r, runtime),
      /* v0.4.97（docs/19 T-64 要求 5）：未关闭阻塞点计数——面板/状态页可直接看到「有几件在等人」。
       * v0.4.147：已经按「自动裁决」授权出去的项不算「在等人」——它们不再需要人点裁决，
       * 留在计数里会让人以为还有事要做（017 用户：「我设了自动裁决，为什么还要我裁决」）。 */
      /* v0.4.156：count 是「还需要人处理」的数（唯一口径）；total 是原始清单长度。
       * 界面一律用 count，不再自己按 autoDecidedBlocks 算——客户端拿不到 decision.enabled，
       * 自己算必然与面板不一致（实测关掉开关后宫格 1 项、面板 2 项）。 */
      openBlockCount: humanBlockCountOf(runtime, r.config),
      openBlockTotal: Array.isArray(runtime.openBlocks) ? runtime.openBlocks.length : 0,
      openBlocks: Array.isArray(runtime.openBlocks) ? runtime.openBlocks : [],
      /* T-65（要求 6）：待人工请求清单与总数——面板卡片显示「待人工 N 项」，两份清单各带前 20 项。 */
      openHumanRequestCount: Array.isArray(runtime.openHumanRequests) ? runtime.openHumanRequests.length : 0,
      openHumanRequestTotal: humanBlockCountOf(runtime, r.config)
        + (Array.isArray(runtime.openHumanRequests) ? runtime.openHumanRequests.length : 0),
      openHumanRequests: (Array.isArray(runtime.openHumanRequests) ? runtime.openHumanRequests : []).slice(-20),
      openHandoffCount: countOpenHandoffs(runtime.openHumanRequests), // T-73：未处理的转人工项
      /* v0.4.145：「已清除」计数必须单独透出。否则人点「直接清除全部」把清单清空后，
       * 宫格按「待办项 0」整块不渲染、任务管理页的徽标也消失——「全部恢复」按钮就再也够不着了，
       * 恢复功能等于不存在。这里给界面一个「还有被清掉的项」的信号。 */
      openDismissedCount: Array.isArray(runtime.dismissedBlocks) ? runtime.dismissedBlocks.length : 0,
      instructionSource: r.instructionSource || '',
      instructionText: r.instructionText || '',
      /* v0.4.41：文件原文（未展开），界面回显用它 → 用户手填什么就看到/保存什么。 */
      instructionRaw: r.instructionRaw || r.instructionText || '',
      documents: r.documents || {},
      planCreate: runtime.planCreate || null,
      collab: collabStatus(entry, runtime, r),
      // v0.4.15：团队身份（会话任务名称优先），界面与指令共用同一来源，避免两处显示不一致。
      team: teamIdentityOf(entry, runtime),
      model,
      config: r.config || null,
      validation: { ok: r.ok, errors: r.errors || [], warnings: r.warnings || [] },
      // v0.4.93（T-03）：配置损坏恢复状态透传给 /state → 界面（正常时为空串，不显示）。
      configRecovered: r.recovered || '',
      configCorruptCopy: r.corruptCopy || '',
      secrets: registry.secrets.masked(entry.id),
      logFile: r.logFile || registry.logFile(entry),
      /* v0.4.37（用户第 22 轮反馈②「读上下文长度」）：只读上下文占用，供界面显示与轮换判断。
       * 只读、绝不触发压缩：压缩由宿主 compaction-basic 按 thresholdRatio=0.8 自己决定，
       * 插件一旦插手压缩就会改写前缀、让 KV-cache 全 miss（docs/09 已记录该代价）。 */
      contextPressure: (() => {
        try { return host.contextPressureOf ? host.contextPressureOf(runtime.sessionId) : { ok: false, reason: '宿主不支持' } }
        catch (e) { return { ok: false, reason: String(e && e.message || e) } }
      })(),
      runtime,
    }
  }

  function listStatus() {
    return {
      schemaVersion: 2,
      dryRun: cfg.dryRun,
      stateDir: cfg.stateDir,
      activeId: (registry.active() || {}).id || '',
      entries: registry.list().map(e => {
        const s = status(e.id)
        return {
          id: e.id, displayName: e.displayName, projectDir: e.projectDir,
          enabled: e.enabled !== false,
          phase: s.runtime.phase, round: s.runtime.round, index: s.runtime.index,
          runStatus: s.runtime.runStatus || 'stopped',
          pauseKind: s.runtime.pauseKind || '',
          collabToken: s.runtime.collabToken === true,
          collabEnabled: Boolean(s.config?.collab?.enabled),
          sessionId: s.runtime.sessionId, hostStatus: s.hostStatus,
          correctionEnabled: Boolean(s.config?.correction?.enabled),
          needsRebind: s.needsRebind,
          documents: s.documents,
          validationOk: s.validation.ok,
          lastError: s.runtime.lastError || '',
          nextSuggestion: s.runtime.nextSuggestion || '',
          parallelAssistCount: (s.runtime.parallelAssistItems || []).length,
          /* v0.4.98（docs/19 T-66）：任务卡片要显示「待人工 N 项」——透传 T-65 已算好的
           * 未关闭阻塞点数与未处理人工请求数（N 由前端相加，0 就不显示）。 */
          openBlockCount: s.openBlockCount || 0,
          openBlockTotal: s.openBlockTotal || 0,
          openHumanRequestCount: s.openHumanRequestCount || 0,
          openHumanRequestTotal: s.openHumanRequestTotal || 0,
          openHandoffCount: s.openHandoffCount || 0, // T-73：卡片列表同样透传转人工计数
          openDismissedCount: s.openDismissedCount || 0, // v0.4.145：已清除项（清空后仍要有入口能恢复）
          /* v0.4.95（需求③）：待办宫格跨条目感知需要「谁在等、等什么」——listStatus 透传
           * humanRequest（原文截 300 字，与面板待办格悬停口径一致）。无请求（其它原因转人工）
           * 时为 null，前端回落「查看日志」引导文案。 */
          humanRequest: humanTodoView(s.runtime),
        }
      }),
    }
  }

  /**
   * v0.4.12 运行开关（对齐 Python 版 run-control 的四态机）：
   *   start : stopped → running（重建文档基线，历史内容不派发，立即派首轮）
   *   pause : running → paused （v0.4.37：只冻结后续派发，纠偏照常；T-89：代答只做到正在跑的那一轮结束）
   *   resume: paused  → running（恢复并补投待派发指令）
   *   stop  : running/paused → stopped（待派发信息全部作废，代答交还人工）
   * 与 phase 的区别：phase 描述「这一轮走到哪」，runStatus 决定「要不要派发」。
   * v0.4.37 补充：paused 还要看 pauseKind——manual（人工暂停，代答做完当前轮）vs auto
   * （自动暂停，代答交还人工）。见 markPaused() 与 autogate.lifecycleOf()。
   */
  const RUN_TRANSITIONS = {
    start: { from: ['stopped'], to: 'running' },
    pause: { from: ['running'], to: 'paused' },
    resume: { from: ['paused'], to: 'running' },
    stop: { from: ['running', 'paused'], to: 'stopped' },
  }

  /**
   * 串行协同：把令牌交给对端（对端必须也是本插件的条目）。
   * v0.4.13：支持多对端——令牌沿 `peerEntryIds` 环依次轮转。
   *   找到「当前持令牌者」在环上的下一个；本轮持有者是自己时，交给环上首个对端。
   *   兼容老配置（只有一个对端时行为与以前完全一致）。
   */
  async function handoffToPeer(entry, runtime, reason = 'turn-end') {
    const r = resolved(entry)
    const c = r.ok ? r.config.collab : null
    if (!c || c.enabled !== true || c.mode !== 'serial') {
      return { ok: false, reason: '未启用串行协同' }
    }
    const ring = peerOf(entry).entries
    if (!ring.length) return { ok: false, reason: '串行协同无有效对端' }
    // 环 = [自己, ...对端]；交出令牌给环上的下一个持令牌候选。
    const ids = [entry.id, ...ring.map(p => p.id)]
    // 谁当前持令牌？自己（runtime.collabToken），或某个对端。
    let curIdx = runtime.collabToken === true ? 0 : -1
    if (curIdx < 0) {
      for (let i = 1; i < ids.length; i++) {
        const pr = registry.get(ids[i]) ? runtimeOf(registry.get(ids[i])) : null
        if (pr && pr.collabToken === true) { curIdx = i; break }
      }
    }
    if (curIdx < 0) curIdx = 0                       // 谁都没持令牌 → 从自己开始轮
    const nextIdx = nextHolderIndex(ids.length, curIdx, (i) => !isFinishedRuntime(registry.get(ids[i]) ? runtimeOf(registry.get(ids[i])) : null)) // T-93：跳过已结束的对端
    const nextId = ids[nextIdx]
    if (nextId === entry.id) {
      /* v0.4.75（缺陷修复）：令牌轮回自己（手动交棒时原持有人是对端）——旧实现直接置 true、
       * 不清其他持有人 → 自己与原持有人同时持令牌，串行「同一时刻只有一方」被破坏
       * （guard 只查本方 runtime.collabToken，双方都能派发）。统一为「先清全环再持有」，
       * 与下方主路径同口径；原注释「环上只有自己/只清令牌」与行为相反，一并修正。 */
      for (const id of ids) {
        const e2 = registry.get(id)
        if (!e2) continue
        const pr = runtimeOf(e2)
        if (pr.collabToken === true) {
          pr.collabToken = false
          pr.collabTokenChangedAt = iso(clock)
          await persist(e2)
        }
      }
      runtime.collabToken = true
      runtime.collabHandoffAt = iso(clock)
      await persist(entry)
      return { ok: true, to: entry.id, toName: entry.displayName, self: true }
    }
    const peer = registry.get(nextId)
    if (!peer) return { ok: false, reason: `对端条目不存在: ${nextId}` }
    // 清掉全环令牌，只给下一个持有（多对端下保证「同一时刻只有一方」）
    for (const id of ids) {
      const e2 = registry.get(id)
      if (!e2) continue
      const pr = runtimeOf(e2)
      if (pr.collabToken === true) {
        pr.collabToken = false
        pr.collabTokenChangedAt = iso(clock)
        await persist(e2)
      }
    }
    runtime.collabToken = false
    runtime.collabHandoffAt = iso(clock)
    await persist(entry)
    const peerRuntime = runtimeOf(peer)
    peerRuntime.collabToken = true
    peerRuntime.collabTokenChangedAt = iso(clock)
    await persist(peer)
    logEvent(entry, 'collab-handoff', { to: peer.id, reason, ring: ids })
    return { ok: true, to: peer.id, toName: peer.displayName, ringSize: ids.length }
  }

  /** v0.4.75（缺陷修复）：强行接拿令牌（「抢回」）——先清全环持有人再授予自己。
   * 旧实现（routes take / tp_collab take）直接置 true 不清对端 → 原持有人与自己
   * 同时持令牌，串行模式双方都能派发（guard 只查本方 runtime.collabToken）。 */
  async function takeCollabToken(entry) {
    const r = resolved(entry)
    const c = r.ok ? r.config.collab : null
    if (!c || c.enabled !== true || c.mode !== 'serial') {
      return { ok: false, reason: '未启用串行协同' }
    }
    const ring = peerOf(entry).entries
    const ids = [entry.id, ...ring.map(p => p.id)]
    for (const id of ids) {
      if (id === entry.id) continue
      const e2 = registry.get(id)
      if (!e2) continue
      const pr = runtimeOf(e2)
      if (pr.collabToken === true) {
        pr.collabToken = false
        pr.collabTokenChangedAt = iso(clock)
        await persist(e2)
        logEvent(entry, 'collab-take', { from: id })
      }
    }
    const runtime = runtimeOf(entry)
    runtime.collabToken = true
    runtime.collabTokenChangedAt = iso(clock)
    await persist(entry)
    logEvent(entry, 'collab-take', { to: entry.id, ring: ids })
    return { ok: true, tokenHold: true, entryId: entry.id }
  }

  // 待送达的会话外结论（纠偏 / 计划校准 / 审批建议与人工裁决）。任何派发路径漏带，
  // 任务模型就拿不到裁决，会在同一阻塞点再次停下。
  function pendingSupplementOf(runtime) {
    return [runtime.pendingCorrection, runtime.pendingPlanCalibration, runtime.pendingGateAdvice]
      .map(s => String(s || '')).filter(Boolean).join('\n')
  }

  function supplementDelivered(result) {
    return Boolean(result && result.ok && !result.dryRun && result.orphanRebound !== true)
  }

  // 只清掉原文确实随 deliveredText 送出的那几条：留待补投期间新到的建议不能被顺带清掉。
  async function clearDeliveredSupplements(entry, runtime, deliveredText) {
    const text = String(deliveredText || '')
    let changed = false
    for (const key of ['pendingCorrection', 'pendingPlanCalibration', 'pendingGateAdvice']) {
      const value = String(runtime[key] || '').replace(/^\s*-\s*/, '')
      if (value && text.includes(value)) { runtime[key] = ''; changed = true }
    }
    if (changed) await persist(entry)
  }

  async function runControl(entryId, action) {
    const act = String(action || '').trim().toLowerCase()
    if (!RUN_TRANSITIONS[act]) {
      return { ok: false, reason: `非法操作: ${act}，允许 start|pause|resume|stop` }
    }
    const entry = entryById(entryId)
    if (!entry) return { ok: false, reason: `entry not found: ${entryId}` }
    const r = resolved(entry)
    if (!r.ok) return { ok: false, reason: `配置无效: ${(r.errors || []).join(' | ')}` }
    const runtime = runtimeOf(entry)
    /* v0.4.93（T-26，按「最优方案」裁决为「拒绝」）：未绑定会话时不能「开始/继续」。
     * 裁决依据（详见进度文档的「## 阻塞点（已裁决）」段）：另两个可选做法是
     * 「只改运行状态、等绑定后再派发」——但 tick 里并没有「等绑定后自动补派发」的实现，
     * 那样做会让界面显示「运行中」而实际永远不会派发，状态成了谎言，比明确拒绝更糟；
     * 要让它自洽就得新增补派发机制，那是新功能、超出本任务目标。
     * 拒绝的代价很小：未绑定会话时界面本来就只显示初始页（client.js:3247），
     * 正常入口没有「开始」按钮，只有 API/边缘路径会撞到这里。
     * 只拦 start/resume：pause/stop 在未绑定时仍应可用（用户总得能把链停下来）。 */
    if ((act === 'start' || act === 'resume') && !String(runtime.sessionId || '').trim()) {
      runtime.lastError = '未绑定会话，无法开始/继续'
      try { await persist(entry) } catch {}
      logEvent(entry, 'run-control-rejected', { action: act, reason: 'unbound-session' })
      return {
        ok: false,
        reason: '未绑定会话：请先在「会话绑定」里把本任务绑定到一个会话，再点开始/继续',
        runStatus: String(runtime.runStatus || 'stopped'),
        unbound: true,
      }
    }
    const planBlock = (act === 'start' || act === 'resume') ? planBusyReason(runtime.planCreate) : ''
    if (planBlock) return { ok: false, reason: `${planBlock}，再开始任务` }
    const cur = String(runtime.runStatus || 'stopped')
    const { from, to } = RUN_TRANSITIONS[act]
    // v0.4.19d（用户需求）：「继续」要能顺带解除 waiting_human/failed——
    // runStatus=running + phase=waiting_human 时主按钮显示「暂停」，但「继续」只认 paused，
    // 用户点了没反应。现在 phase 是等待/失败终态时 resume 一样合法（先解等待再恢复派发）。
    const resumeNeedsPhaseRelease = act === 'resume'
      && (runtime.phase === 'waiting_human' || runtime.phase === 'failed')
    // 完成之后主按钮是「开始」。运行中或已暂停时也允许开始，用来解开 done。
    const startClearsDone = act === 'start' && runtime.phase === 'done'
    if (!from.includes(cur) && !resumeNeedsPhaseRelease && !startClearsDone) {
      return { ok: false, reason: `当前运行状态为「${cur}」，无法执行「${act}」`, runStatus: cur }
    }
    /* 审计严重#2（2026-11-29）：start/resume 是仅有的两个不查前缀闸的派发入口——
     * needsRebind=true 时点「开始/继续」会用漂移后的新指令注入旧前缀会话，绕过
     * 「固定指令/文档变更必须人工确认 CACHE-MISS」的核心护栏（027 任务实证）。
     * 其余 5 处派发入口（tick/turnEnd/manualDispatch/startEntry/collab）都查 ensureFrozen，
     * 这里补上同口径闸：先重建前缀，再开始/继续。 */
    if (act === 'start' || act === 'resume') {
      if (ensureFrozen(entry, runtime, r)) {
        return { ok: false, needsRebind: true, reason: 'needsRebind：固定指令或绑定的文档已变更，请先点「保存配置」重建前缀（接受一次缓存 miss），再开始/继续' }
      }
    }

    let note = ''
    let drain = 0 // T-89：点暂停时正在跑的轮次号，0 = 没有
    let dispatched = null
    /* v0.4.148（017）：开始/继续时先把遗留阻塞点按预设方向授权掉。
     * 自动裁决原本只在轮末生效，任务一暂停就再也不会有轮末——那些历史阻塞点
     * 只能永远停在「待人工」里等人逐条点，而方向人早就设好了。 */
    let autoBacklog = { ok: false, count: 0 }
    if (act === 'start' || act === 'resume') {
      /* v0.4.157：start/resume 紧接着就派发，所以直接告诉 autoAuthorizeBacklog「能送达」，
       * 它会把建议一次写对；不必再依赖 flush 的双重兜底。 */
      try { autoBacklog = autoAuthorizeBacklog(entry, runtime, r.config, { willDispatch: true }) } catch { /* 授权失败不阻断继续 */ }
      /* 仍然保留 flush：处理「上一次 tick 兜底留下的待补建议」。它自己会看标记，没有就什么都不做。 */
      try { flushPendingAutoDecideAdvice(entry, runtime, r.config) } catch { /* 补写失败不影响继续 */ }
    }
    if (act === 'start') {
      const doc = readDoc(r.documents.progressPath)
      setWaterline(runtime, doc)             // 基线：历史内容不派发
      // 开始 = 重新开工。done / failed / waiting_human / stopped 都是终态，一律回到 idle。
      // 完成不是失败：done 与其它终态走同一条解开，不再单独补一句。
      if (TERMINAL_PHASES.has(runtime.phase)) runtime.phase = 'idle'
      runtime.emptyRounds = 0
      runtime.stuckCount = 0
      runtime.lastProblemKey = ''
      /* v0.4.96：开始 = 重新开工，等待人工随之作废。旧实现手写清 humanSince，
       * 漏了 humanRequest/humanPauseCount——面板「人工待办」格按 humanRequest 判定，
       * 于是「已重新开始」的任务格里仍显示旧的待办原文。统一走释放口。 */
      releaseHumanWait(runtime)
      runtime.lastError = ''
      runtime.pendingPrompt = ''
      runtime.pendingPhase = ''
      runtime.pendingWaterline = null
      // v0.4.12 协同文档每次「开始」只读建基线：历史协同内容不当作本轮更新。
      const cb = baselineCollabDoc(entry, runtime)
      note = cb
        ? '已建立文档基线（含协同文档只读基线），仅对开始后的新变更派发'
        : '已建立文档基线，仅对开始后的新变更派发'
    } else if (act === 'pause') {
      // T-89：只停派发；正在跑的那一轮跑完前继续审批代答，跑完后交还 DSH；轮末纠偏/计划校准照常。
      // v0.4.107（真机 2026-11-22 某项目实证）：roundInFlight 只认「插件派发 > 轮次结束」，
      // 负责人在 GUI 里直接对话驱动的轮次没有派发事件，信号缺失 → drain=0 → 暂停瞬间代答交还，
      // 在飞的审批弹人工框（悬停提示承诺「跑完前继续审批代答」）。看门狗的动静钩子（step/tool-start）
      // 对人工驱动的轮次同样触发：最近动静晚于最后一次轮次结束 = 有轮在飞（无论谁驱动），记为本轮。
      // 动静只存内存（重启即清），不会把早已结束的旧轮误判成在飞。
      drain = roundInFlight(runtime)
      if (!drain) {
        const lastActivity = turnWatch.lastOf(String(runtime.sessionId || ''))
        const activityAt = lastActivity ? Number(lastActivity.at) || 0 : 0
        const turnEndAt = Date.parse(runtime.lastTurnEndAt || '') || 0
        if (activityAt > turnEndAt && turnEndAt > 0) drain = Math.max(0, Math.floor(Number(runtime.round) || 0))
      }
      note = `已暂停后续派发${runtime.pendingPrompt ? '（待派发指令原样保留）' : ''}；${drain ? `第 ${drain} 轮跑完前继续审批代答，跑完后交还 DSH` : '没有在跑的轮次，审批代答已交还 DSH'}；轮末纠偏/计划校准照常`
    } else if (act === 'resume') {
      // v0.4.19d：继续 = 解除等待 + 恢复派发（waiting_human/failed 一并清掉）。
      if (resumeNeedsPhaseRelease) {
        /* v0.4.96：与 resumeEntry/start 共用统一释放口。旧实现手写清 phase/humanSince，
         * 漏 humanRequest——「继续」之后待办格仍显示旧请求原文。
         * emptyRounds/stuckCount/lastProblemKey/lastError 是「恢复」语义的额外清零，
         * 不属于「等人」字段，留在释放口之外。 */
        releaseHumanWait(runtime)
        runtime.emptyRounds = 0
        runtime.stuckCount = 0
        runtime.lastProblemKey = ''
        runtime.lastError = ''
        logEvent(entry, 'waiting-resumed', { turnKind: 'manual-resume', round: runtime.round })
      }
      note = (resumeNeedsPhaseRelease
        ? '已继续：解除等待并恢复派发'
        : '已继续：恢复派发')
        + (autoBacklog.count ? `；同时按「${DECISION_DIRECTIONS[String((r.config.decision || {}).direction || '')] ? String((r.config.decision || {}).direction) : 'recommend'}」方向自动裁决了 ${autoBacklog.count} 项遗留阻塞点，不用再逐条点` : '')
    } else if (act === 'stop') {
      runtime.phase = 'stopped'
      runtime.pendingPrompt = ''
      runtime.pendingPhase = ''
      runtime.pendingWaterline = null
      runtime.collabToken = false
      /* 审计中等（2026-11-30）：停止也释放人工待办——waiting_human 直接点「停止」时，
       * 旧实现残留 humanRequest/humanSince，面板「待人工」格里挂着已作废的请求原文。
       * 与 start/resume（v0.4.96）、turn-end 完成（同批审计）同口径走释放口。 */
      releaseHumanWait(runtime)
      note = '已停止：待派发信息全部作废'
    }

    /* v0.4.37（用户第 22 轮反馈①）：按动作区分暂停来源，而不是一律写 runStatus。
     *   pause  = 人工主动冻结 → pauseKind='manual'，只停后续派发；轮末纠偏/计划校准照常，
     *            审批代答只做到正在跑的那一轮结束（T-89，drain 是那一轮的轮次号）。
     *   start/resume → running，pauseKind 清空。
     *   stop  → stopped，pauseKind 清空（终止语义，代答必须交还人工）。 */
    if (act === 'pause') markPaused(runtime, 'manual', note, iso(clock), drain)
    else if (act === 'stop') {
      markStopped(runtime, note, iso(clock))
      /* v0.4.79（缺陷修复）：runControl('stop') 也要回收串行令牌——与 stopEntry（tp_stop
       * 显式清令牌）同口径；旧实现同一「停止」语义两条实现两种令牌结果，停止的链持令牌
       * 会让串行对端永远等不到交棒（重启也带着，collabToken 已持久化）。start 时令牌按
       * tokenHold 重算，不受本次回收影响。 */
      if (runtime.collabToken === true) {
        runtime.collabToken = false
        runtime.collabTokenChangedAt = iso(clock)
        logEvent(entry, 'collab-token-release', { via: 'run-stop' })
      }
    }
    else markRunning(runtime, note, iso(clock))
    if (r.config.collab?.enabled === true && r.config.collab.mode === 'serial' && act === 'start') {
      /* 2026-12-01（独立审计 B7）：与 startEntry(autoStart) 同口径——拿令牌前先清环上其他持有人，
       * 避免两个 tokenHold 条目同时点「开始」造成双持令牌、重复派发。 */
      if (r.config.collab.tokenHold === true) {
        for (const id of peerOf(entry).ids) {
          const peer = registry.get(id)
          if (!peer) continue
          const pr = runtimeOf(peer)
          if (pr.collabToken === true) {
            pr.collabToken = false
            pr.collabTokenChangedAt = iso(clock)
            await persist(peer)
            logEvent(entry, 'collab-take', { from: id, via: 'run-start' })
          }
        }
        runtime.collabToken = true
      } else runtime.collabToken = false
      runtime.collabTokenChangedAt = iso(clock)
    }
    await persist(entry)
    logEvent(entry, 'run-control', { action: act, from: cur, to, ...(act === 'pause' ? { drainRound: drain } : {}) })
    log(`[engine] ${entry.id} run ${cur} → ${to}（${act}）`)

    // 开始 / 继续 立刻派一轮（不再等下一次 turn/end；用户点「开始」就是要它动起来）。
    // v0.4.38（方案 D）：start/resume 在既有绑定会话上派发——resume 可能是暂停后继续
    // （非首轮），按会话轮次选择短/全；start 后若会话从未派发过（sessionRound=0）也是首轮。
    if (act === 'start' || act === 'resume') {
      const supplement = act === 'resume' ? pendingSupplementOf(runtime) : ''
      const text = dispatchText({
        instructionText: r.instructionText,
        firstRound: Number(runtime.sessionRound || 0) <= 0,
        supplement,
        identity: identityOf(entry, runtime), collab: collabOf(entry, runtime),
        collabReadHint: collabReadHintOf(entry, runtime),
      }).text
      const deferToTick = async (reason) => {
        runtime.pendingPrompt = text
        runtime.pendingPhase = 'execution_injected'
        runtime.pendingNote = supplement ? 'with supplement' : ''
        runtime.pendingWaterline = waterlineOf(readDoc(r.documents.progressPath))
        runtime.lastError = reason
        await persist(entry)
        logEvent(entry, 'defer-dispatch', { reason, via: `run-${act}`, withSupplement: Boolean(supplement) })
      }
      // v0.4.19：排队任务护栏——有人工排队指令未完成则只记录不派发（用户需求2/3）。
      if (await queueHeld(entry, runtime)) {
        await deferToTick('queue-hold')
        dispatched = { ok: false, reason: 'queue-hold：本会话有排队指令未完成，暂停自动派发（只记录不派发）' }
      } else {
        const gate = guard.check({
          entryCfg: r.config, runtime, docChanged: true,
          agentStatus: host.statusOf(runtime.sessionId), allowManual: true, ignoreRunStatus: true,
        })
        if (!gate.ok) {
          await deferToTick(gate.reason)
          dispatched = { ok: false, reason: `gate: ${gate.reason}（留待补投）` }
        } else {
          dispatched = await guard.withInFlight('entry:' + entry.id, async () => {
            const inj = await inject(entry, runtime, text, 'execution_injected', {
              note: supplement ? `run ${act} with supplement` : `run ${act}`, supplement,
            })
            if (supplement && supplementDelivered(inj)) await clearDeliveredSupplements(entry, runtime, text)
            return inj
          })
          if (dispatched && dispatched.reason === 'in-flight') {
            await deferToTick('in-flight')
            dispatched = { ok: false, reason: 'in-flight：已有派发在途（留待补投）' }
          }
        }
      }
    }
    return { ok: true, action: act, from: cur, runStatus: to, note, dispatched }
  }

  async function stopEntry(entryId, reason = '') {
    const entry = entryById(entryId)
    if (!entry) return { ok: false, reason: 'entry not found' }
    const runtime = runtimeOf(entry)
    /* 审计中等（2026-11-30）：停止也释放人工待办——waiting_human 直接停止时，旧实现
     * 不清 humanRequest/humanSince，面板「待人工」格残留已作废的请求原文。
     * 与 runControl('stop') / start / resume 同口径走统一释放口。 */
    releaseHumanWait(runtime)
    markStopped(runtime, reason || '已停止', iso(clock))
    runtime.phase = 'stopped'
    runtime.stopReason = reason
    runtime.pendingPrompt = ''
    runtime.pendingPhase = ''
    runtime.pendingWaterline = null
    runtime.collabToken = false
    await persist(entry)
    return { ok: true, phase: runtime.phase, runStatus: runtime.runStatus }
  }

  async function resumeEntry(entryId) {
    const entry = entryById(entryId)
    if (!entry) return { ok: false, reason: 'entry not found' }
    const runtime = runtimeOf(entry)
    if (!TERMINAL_PHASES.has(runtime.phase)) return { ok: false, reason: `phase=${runtime.phase} 无需恢复` }
    /* v0.4.96：改走统一释放口。旧实现手写清 phase/humanSince/humanPauseCount，
     * 漏了 humanRequest——面板「人工待办」格按 rt.humanRequest 判定，于是
     * 「已恢复但仍显示第 N 轮·待处理」。releaseHumanWait 只清「等人」相关字段，
     * emptyRounds/stuckCount/lastProblemKey/lastError 仍按恢复语义单独清零（下方保留）。 */
    releaseHumanWait(runtime)
    runtime.emptyRounds = 0
    runtime.stuckCount = 0
    runtime.lastProblemKey = ''
    runtime.lastError = ''
    await persist(entry)
    return { ok: true, phase: runtime.phase, runStatus: runtime.runStatus }
  }

  /**
   * v0.4.19t（用户指令③）：唯一的解绑途径——人工在插件标签页点「手动解绑」。
   * 清空绑定与保护标记，任务回到「未绑定」初始状态（界面自动回到初始页）。
   * 不改 runStatus 之外不推进任何状态、不派发、不动宿主会话（会话仍在，只是不再属于此任务）。
   * 允许重复调用（幂等）；带 sessionId 参数时做归属校验，防止别的会话误解绑。
   */
  async function unbindEntry(entryId, { sessionId = '' } = {}) {
    const entry = entryById(entryId)
    if (!entry) return { ok: false, reason: 'entry not found' }
    const runtime = runtimeOf(entry)
    const current = String(runtime.sessionId || '')
    const wantSid = String(sessionId || '').trim()
    if (wantSid && current && current !== wantSid) {
      return { ok: false, reason: '该会话不是此任务的绑定会话，拒绝解绑', boundSessionId: current }
    }
    const previous = current
    runtime.sessionId = ''
    runtime.boundManually = false
    runtime.pendingPrompt = ''
    runtime.pendingWaterline = null
    runtime.pendingPhase = ''
    /* v0.4.96（负责人 2026-11-16「这个待办如何消除」）：解绑后本条目已无会话，
     * 等待人工必须一并作废——旧实现只清 sessionId，phase/humanRequest 原样留着，
     * 于是条目永久停在 waiting_human，面板「人工待办」格永远计数它，而它既没有会话
     * 可派发、面板也没有解除入口（实测 p-1a2b3c4d 解绑后残留两天）。
     * 原先这里另有两行手写的 humanSince/humanPauseCount 清理，与下面统一口重复，
     * 已收敛进 releaseHumanWait（同一字段只留一处清理，避免再漏 humanRequest）。 */
    releaseHumanWait(runtime)
    /* v0.4.79（缺陷修复）：手动解绑也要回收串行令牌——与 claimSession（会话归属收敛时
     * 解绑回收）和 stopEntry 同口径。旧实现不清 → 令牌滞留在无会话条目上，串行环对端
     * 永远等不到交棒（持有人已无会话，turn-end 自动交棒不可达），只能人工交棒/抢回恢复。 */
    if (runtime.collabToken === true) {
      runtime.collabToken = false
      runtime.collabTokenChangedAt = iso(clock)
    }
    /* v0.4.93（T-13）：先记下「解绑时任务本来在跑」，再 markStopped。
     * 解绑→重新绑定是面板上的一次人工换绑动作（先解绑、再在新会话点绑定），
     * 但旧实现里 markStopped 会无条件把 running 打成 stopped，重新绑定后
     * startEntry 看到 runStatus!=='running' 就按「绑定 ≠ 启动」不派发——
     * 用户刚换完绑却发现任务不动了，只能自己再点一次「开始」。
     * 用这个标记把「本来在跑」的意图带过换绑这一段，绑定时恢复运行并立即派发。
     * 关闭任务/真停止（stopEntry）不经过这里，所以不会被误恢复。 */
    const wasRunning = String(runtime.runStatus || '') === 'running'
    markStopped(runtime, '已手动解绑：任务回到未绑定初始页，可在任意会话重新绑定', iso(clock))
    runtime.unboundWhileRunning = wasRunning
    await persist(entry)
    logEvent(entry, 'unbind', { previous, via: 'manual', wasRunning })
    return { ok: true, previous, unbound: true, runStatus: runtime.runStatus }
  }

  async function markDone(entryId, note = '') {
    const entry = entryById(entryId)
    if (!entry) return { ok: false, reason: 'entry not found' }
    const runtime = runtimeOf(entry)
    runtime.phase = 'done'
    runtime.doneAt = iso(clock)
    runtime.doneNote = note
    /* 审计中等（2026-11-30）：markDone 与 stopEntry/runControl stop 同口径——完成/停止
     * 后「等人」状态必须一并作废，否则面板「待人工」格残留已过时的请求原文。 */
    releaseHumanWait(runtime)
    markStopped(runtime, '任务已完成，运行已停止。点「开始」重新开始。', iso(clock))
    runtime.lastError = ''
    runtime.lastNote = note ? `已标记完成：${note}` : '已标记完成' // T-106（docs/63）：不留着之前的备注
    runtime.pendingPrompt = ''
    runtime.pendingPhase = ''
    runtime.pendingWaterline = null
    await persist(entry)
    await collabRing.passOnFinish(entry, runtime) // T-93：人工标完成也交棒
    return { ok: true, phase: runtime.phase }
  }

  async function setDryRun(entryId, enabled) {
    if (!entryId) {
      cfg.dryRun = Boolean(enabled)
      // v0.4.13：全局开关落盘，重启 DSH 不再回弹到 cordis.patch.yml 的 dryRun:true。
      const w = writeGlobalSettings(cfg, { dryRun: cfg.dryRun })
      if (!w.ok) log(`[engine] 全局开关持久化失败：${w.reason}`)
      return {
        ok: true, global: true, dryRun: cfg.dryRun,
        persisted: w.ok, settingsFile: w.file, reason: w.ok ? '' : w.reason,
      }
    }
    const entry = entryById(entryId)
    if (!entry) return { ok: false, reason: 'entry not found' }
    const r = resolved(entry)
    await registry.writeConfig(entry, { dispatch: { ...r.config.dispatch, dryRun: Boolean(enabled) } })
    return { ok: true, entryId, dryRun: Boolean(enabled) }
  }

  async function setCorrection(entryId, enabled) {
    const entry = entryById(entryId)
    if (!entry) return { ok: false, reason: 'entry not found' }
    const r = resolved(entry)
    await registry.writeConfig(entry, { correction: { ...r.config.correction, enabled: Boolean(enabled) } })
    return { ok: true, entryId, correctionEnabled: Boolean(enabled) }
  }

  async function approveGateOnce(entryId, fp) {
    const entry = entryById(entryId)
    if (!entry || !/^[a-f0-9]{64}$/.test(String(fp || ''))) return { ok: false }
    const runtime = runtimeOf(entry)
    const rec = [...(runtime.autogateHistory || [])].reverse().find(x => x.fp === fp)
    if (!rec || !['rejected', 'budget-exceeded'].includes(rec.outcome)) return { ok: false }
    if (rec.via === 'builtin-deny') return { ok: false, reason: '内置禁止的命令不能事后批准，需在宿主弹窗里处理' }
    const approvedAt = Number(clock())
    const expiresAt = approvedAt + GATE_APPROVAL_TTL_MS
    runtime.gateApprovals = addGateApproval(runtime.gateApprovals,
      { fp, ...(rec.op ? { op: rec.op } : {}), tool: rec.tool, approvedAt, expiresAt, by: 'panel' }, approvedAt)
    clearGateDeny(entryId, fp)
    setGateAdvice(entry, rec, gateApprovedNotice(rec, expiresAt), { scene: 'gate-approved' })
    await persist(entry)
    logEvent(entry, 'gate-approve', { fp: fp.slice(0, 12), tool: rec.tool, notified: true })
    return { ok: true, fp: fp.slice(0, 12), tool: rec.tool }
  }

  function registerGateDenyClearer(fn) { clearGateDeny = typeof fn === 'function' ? fn : () => {} }

  /* v0.4.99（docs/19 T-67）：手动分卷（面板入口）用——分卷把主文档换成了新的，
   * 水位必须重设，否则下一轮 readDelta 会把整份新文档当增量。engine 外面拿不到
   * setWaterline / readDoc 的组合，所以由引擎开一个窄口子出去。 */
  async function resetWaterlineFor(entryId) {
    const entry = entryById(entryId)
    if (!entry) return { ok: false, reason: 'entry not found' }
    const r = resolved(entry)
    if (!r.ok) return { ok: false, reason: `配置无效: ${(r.errors || []).join(' | ')}` }
    const doc = readDoc(r.documents.progressPath)
    /* v0.4.121（审计轻微）：改内存水位后立即落盘。state.js 的 runtime 是缓存对象，
     * 当前进程内正确，但若 persist 前重启，磁盘上还是旧水位——进度轮换（手动 rotate）
     * 与轮换路由的「水位重置」会静默丢失。 */
    setWaterline(runtimeOf(entry), doc)
    await persist(entry)
    return { ok: true, path: r.documents.progressPath }
  }
  /** 按 entryId 记一条事件（routes 的手动入口只有 id，没有 entry 对象）。 */
  function logEventFor(entryId, kind, data = {}) {
    const entry = entryById(entryId)
    if (!entry) return { ok: false }
    logEvent(entry, kind, data)
    return { ok: true }
  }

  function setGateAdvice(entry, gateRec, advice, meta = {}) {
    const runtime = runtimeOf(entry)
    const tool = String(gateRec?.tool || '')
    // 裁决口径是拼好的终稿（方向口径 + 收尾指示），按 300 字截断会截掉「追加已裁决段」的收尾指示；批准通知可能附 1500 字以内的命令原文。
    const scene = String(meta.scene || '')
    const bigScene = scene === 'gate-approved' ? 2400 : (scene === 'blocker-decision' || scene === 'human-resolved') ? 800 : 300
    const why = String(advice || '').trim().slice(0, bigScene)
    /* v0.4.69：按场景区分文案——两条链共用本通道：
     * ① 人工裁决（scene=blocker-decision）：明说「人工已裁决」，给执行口径；
     * ② 代答拒绝（默认）：明说「已拒绝+原因」，指示调整方法重试。
     * 旧单一模板把人工裁决也写成「被复审模型转人工」，语义不通且误导任务模型。 */
    if (String(meta.scene || '') === 'blocker-decision') {
      /* 裁决口径（routes 人工裁决 / 自动裁决）已是完整终稿，直接用原文，不套模板。 */
      runtime.pendingGateAdvice = why
    } else if (String(meta.scene || '') === 'human-resolved') {
      /* v0.4.136：人工把待办项标记「已处理」——这是解除等待，不是拒绝申请。
       * 旧实现落到默认 else，写成「审批代答拒绝了刚才「人工处理」的申请（人工已处理：…）」，
       * 语义完全反了，还会让任务模型以为要换写法重试。这里原文用，不套拒绝模板。 */
      const prev = String(runtime.pendingGateAdvice || '').trim()
      runtime.pendingGateAdvice = prev && !prev.startsWith('审批代答') ? `${prev}\n\n${why}` : why
    } else if (String(meta.scene || '') === 'gate-approved') {
      /* 批准通知：原文用，不套“拒绝”模板。还没送出去的如果是代答拒绝/暂缓的提示，就被这条取代；
       * 是别的（人工裁决口径），通知接在它后面，不丢。 */
      const prev = String(runtime.pendingGateAdvice || '').trim()
      runtime.pendingGateAdvice = prev && !prev.startsWith('审批代答') ? `${prev}\n\n${why}` : why
    } else if (String(meta.retryLater || '') === 'true') {
      /* v0.4.81：暂缓类拒绝（额度满/复审模型不可用）——申请本身没问题，正确动作是
       * 「先做无需审批的步骤，稍后原样重试」；不能用默认「不要原样重发」模板误导任务模型。 */
      runtime.pendingGateAdvice = `审批代答暂时无法处理刚才「${tool}」的申请（${why}）。` +
        `该申请未执行；可先做无需审批的其他步骤（工作区内读写不受影响），稍后原样重试该申请。`
    } else {
      runtime.pendingGateAdvice = `审批代答拒绝了刚才「${tool}」的申请（${why}）。` +
        `不要原样重发同一申请；按上述意见调整方法后重试，或改用其他可行做法。` +
        `这一条如果非执行不可：不要换写法反复申请，把命令和理由写进进度文档，先做不依赖它的工作；负责人在面板批准后你会收到通知，到时按通知原样重发。`
    }
    runtime.lastGateAdviceAt = iso(clock)
    instantAdvice.push(entry, runtime, resolved(entry).config, 'gate') // S-2：会话还在跑就立刻插进去，不等下一次派发
    /* v0.4.41（用户反馈①「裁决只显示裁决了，什么问题怎么裁决的都没有」）：
     * 记录完整裁决详情——场景(scene)、方向(direction)、方向含义、被裁决的阻塞点原文(block)。
     * 日志面板据此展示「裁决了什么 + 怎么裁的」，而不是一句「已裁决」的无用说明。 */
    try {
      logEvent(entry, 'gate-advice', {
        round: runtime.round,
        scene: String(meta.scene || 'gate-review'),
        tool,
        direction: String(meta.direction || ''),
        directionLabel: String(meta.directionLabel || ''),
        block: String(meta.block || '').slice(0, 1200),
        advice: why,
        retryLater: String(meta.retryLater || '') === 'true',
      })
    } catch {}
  }

  /** T-79 真机验证用（routes /task-fallback-probe）；能不能执行由 task-fallback.js 的 probe 核对。 */
  async function taskFallbackProbe(entryId, action) {
    const entry = entryById(entryId)
    const r = entry ? resolved(entry) : null
    if (!r || !r.ok) return { ok: false, reason: entry ? `配置无效: ${(r.errors || []).join(' | ')}` : `entry not found: ${entryId}` }
    return taskFallback.probe(entry, runtimeOf(entry), r.config, action)
  }

  hydrate()
  return {
    onSessionEvent, onTurnEnd, tick, startEntry, rebind, manualDispatch, rotateNow, createAndRotate,
    createPlan, answerPlan, resolveInfeasible, cancelPlan, revalidatePlan,
    onInboxInserted, noteRequestError, noteActivity: turnWatch.note,
    status, listStatus, stopEntry, resumeEntry, unbindEntry, markDone, setDryRun, setCorrection,
    runControl, taskFallbackProbe, handoffToPeer, dispatchPeer, claimSession, collabStatus, takeCollabToken,
    syncCollabFromProgress, baselineCollabDoc, scanCollabAtTurnEnd, collabReadHintOf, migrateCollab,
    hydrate, allEntries, findBySession, sessionCwdOf, resolved, runtimeOf, persist, logEvent,
    progressAppend, listSessions, cleanupSessions, emitSummary, composeSummary,
    // v0.4.38（方案 D）：派发文本选择器与 system 注入状态（测试与诊断用）。
    dispatchText,
    systemInstructionMode: () => systemMode,
    systemInstructionProbe: () => systemInstruction.probe(),
    // v0.4.41（用户 2026-11-13 同意方案）：审批代答拒绝意见回流。autogate 在复审模型
    // 判 human 时调用，把「被拒的调用 + 模型给出的替代方案」存进 runtime；
    // 下一轮派发并入「本轮补充」一次性带给任务模型（注入成功后清空）。带防抖：
    // 同一轮内多笔拒绝只保留最新一条（任务模型按最新建议行事即可，避免 supplement 膨胀）。
    setGateAdvice, approveGateOnce, registerGateDenyClearer,
    // v0.4.99（docs/19 T-67）：进度文档手动分卷（面板入口）用的两个窄口子。
    resetWaterlineFor, logEventFor,
    /* 2026-12-01：移除全局回收站，对外 API 改为项目口径——都显式传项目目录。
     * 保留函数名的同时兼容旧调用方：trashDir(entry) 返回该项目自己的 .trash。 */
    trashDir: (entry) => projectTrashDirOf(entry),
    moveToTrash: (target, opts) => moveToTrash(target, {
      ...opts, // 2026-12-01：先展开 opts，再覆盖算好的值——避免 opts.trashDir=undefined 把目标冲掉（独立审计 BUG-4）
      trashDir: opts?.trashDir || projectTrashDirOf(opts?.entry), clock, log: cfg.log,
    }),
    rotateTrash: (opts = {}) => {
      const root = opts.trashDir || projectTrashDirOf(opts.entry)
      return root ? rotateProjectTrash({ trashDir: root, clock, log: cfg.log }) : { ok: false, reason: '未指定项目回收目录' }
    },
    trashStats: (opts = {}) => trashStats({ trashDir: opts.trashDir || projectTrashDirOf(opts.entry), clock }),
    _internals: { previousOf, setWaterline, waterlineOf, consumeWaterline, fixedPrefix, fingerprint, injectStormAction, runVerify },
  }
}
