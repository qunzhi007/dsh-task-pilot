/**
 * config.js — 全局配置 + 每项目条目配置归一化 + 路径解析。
 *
 * v0.4：取消 v0.2 的 stateDir 强制隔离 / externalRoots 白名单 / 双重派发警告。
 * 前提是「一个项目只有一个总管监控」：业务文档就在项目目录里，插件一律只读，
 * 只有 DSH 执行模型追加进度文档，不存在第二套 watcher 再派一次。
 * 保留 safety.legacyWatcherGuard（默认关）供将来真的双系统并行时启用。
 *
 * 本模块不读现役项目总管的 .env / doc_path / 任何配置文件。
 */
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'
import { forbiddenDocReason } from './pure/doc-boundary.js'

import { DEFAULT_TRASH_CONFIG, trashDirOf } from './trash.js'
import { renameWithRetry } from './pure/fs-retry.js'
import { summaryHoursOf } from './pure/summary-window.js'
import { numOpt } from './pure/num-opt.js'
export { trashDirOf }

export const DEFAULT_STATE_DIR = path.join(os.homedir(), '.dsh', 'state', 'dsh-task-pilot')
export const PILOT_DIR_NAME = '.dsh-task-pilot'

/**
 * v0.4.12（用户要求）：审批代答「默认规则」预填进窗口，避免用户添加的规则与内置冲突。
 * 内置 22 类危险模式是硬编码、不可改的兜底；这里导出的只是「可见可编辑的默认自定义规则」：
 *   - allow 默认空：绝不默认放行任何东西（安全优先）；
 *   - deny 预填一组与内置危险同义的关键词，让用户在窗口里一眼看到默认禁止了什么，
 *     可以手动删改；点「重置规则」恢复成这份默认值。
 * 规则永远不能绕过内置危险判定（deny > 内置危险 > 工作区外 > allow）。
 */
export const DEFAULT_ALLOW_RULES = []
/* v0.4.97（docs/19 T-52 第6条）：默认禁止词表去掉 `format`——它对 `Format-Table`/
 * `save.all.format`/`git log --format` 的子串误拦是五次实锤的病根（docs/19 §1）。
 * 真正的磁盘格式化由内置规则兜底：`format X:`（原 53 行正则）与新增的
 * Format-Volume/Clear-Disk/Initialize-Disk/Remove-Partition/Reset-PhysicalDisk（T-52 第1条），
 * 词表里不再需要这个词。 */
export const DEFAULT_DENY_RULES = [
  'rm -rf', 'Remove-Item -Recurse -Force', 'git push --force', 'git reset --hard',
  'drop table', 'drop database', 'shutdown', 'reboot', 'diskpart',
  'curl | sh', 'iwr | iex', 'npm publish', 'pnpm publish', 'yarn publish',
  'vssadmin delete shadows', 'cipher /w', 'reg add', 'reg delete',
]
export const DEFAULT_RULE_NOTE = '默认规则：放行白名单为空（不默认放行任何操作）；禁止黑名单与内置危险规则同义，可手动删改。内置危险规则始终兜底，白名单永远不能绕过它。'

/** 全局档（cordis.patch.yml 的 config）；逐条目配置覆盖这里的同名默认值。 */
export const DEFAULTS = Object.freeze({
  dryRun: false,                // v0.4.19j（用户指令）：影子模式默认不开；验收已通过，避免链路静默停摆
  stateDir: DEFAULT_STATE_DIR,
  registryFile: '',             // 空 = stateDir/registry.json
  secretsFile: '',              // 空 = stateDir/secrets.json
  pollMs: 5000,
  // v0.4.83（批次 B1 · 模型自循环检测，计划 14 §3-B1）：默认关（借鉴项默认关红线）。
  // enabled=true 时挂 tools/post-execute（计数/裁决）+ agent/pre-step（真人复位）；
  // 干预 = cancel → 压缩门控 → 恢复提示；单轮干预上限 2（loop-detect.js）。
  loopDetect: { enabled: false, repeatThreshold: 4, compact: true },
  // v0.4.82（批次 A · producer-owned source kind）：注入消息 source 的全局开关。
  // 'owned' = {kind:'task-pilot', form:'dispatch', summary}（不冒充真人）；
  // 'legacy' = {kind:'user'}（v0.4.81 及以前的行为，真机异常时的一键回退）。
  sourceKindMode: 'owned',
  feishuWebhookEnv: 'DSH_TASK_PILOT_FEISHU_WEBHOOK',
  feishuTimeoutMs: 8000,
  maxTailKb: 24,
  allowAbsoluteDocOutsideProject: true,
  // v0.4.18：回收目录（严禁真实删除）。全局默认开，dir 空=stateDir/.trash。
  trash: { ...DEFAULT_TRASH_CONFIG },
  // 桥接：把 DSH 的模型能力暴露成 OpenAI 兼容端点给 bili 的 externalSummary 用。
  // 默认关；provider/model 由辅助页签选（不进固定指令 → 不触发 CACHE-MISS）。
  bridge: { enabled: false, provider: '', model: '', timeoutMs: 90000, temperature: 0, maxTokens: 0 },
  log: () => {},
})

/** 新条目默认配置。correction.enabled 默认 false（用户明确要求）。 */
/* v0.4.97（docs/19 T-63，负责人 2026-11-18 已定）：每小时放行上限默认 30→120。
 * 该上限只数「模型复审后放行」的次数（autogate.js withinBudget），规则直放不计，
 * 调高不显著增加模型用量；真机 15 小时窗口 budget-exceeded 46 次是旧默认 30 的实测痛点。
 * 同时引入 ENTRY_SCHEMA_VERSION=3 与 migrateEntryConfig：已有任务里低于 120 的升级后
 * 自动提到 120（只执行一次，靠 schemaVersion 判别），此后人在面板改的值不再被迁移碰。 */
export const AUTOGATE_MAX_PER_HOUR_DEFAULT = 120
/* v0.4.97（docs/19 T-63/T-52）：任务配置结构版本。每次结构性迁移 +1，配套 migrateEntryConfig 分支。
 * v3 = maxPerHour 低于 120 抬到 120（T-63）；v4 = 禁止词表去掉 `format`（T-52 第7条）。 */
export const ENTRY_SCHEMA_VERSION = 5
export const DEFAULT_ENTRY = Object.freeze({
  schemaVersion: ENTRY_SCHEMA_VERSION,
  id: '',
  displayName: '',
  goal: '',
  documents: {
    solutionPath: '',
    planPath: '',
    progressPath: 'docs/进度.md',
    referencePaths: [],
  },
  instruction: { mode: 'file', file: '', text: '' },
  correction: {
    enabled: false,             // ✅ 默认关，逐项目独立
    source: 'dsh',              // dsh | manual
    provider: '',
    model: '',
    /* v0.4.117：manual 通道现在也给复审/汇总复用（智谱 glm-4.5 需显式关思考）。
     * disableThinking 默认 true：请求体带 thinking:{type:'disabled'}；显式 false 才保留思考。 */
    manual: { baseUrl: '', apiKeyEnv: '', model: '', disableThinking: true, temperature: 0, maxTokens: 0 },
    // v0.4.38（用户第 27 轮②「纠偏默认选择轮次」）：默认触发从 onStall 改为 rounds（每 N 轮）。
    // onStall 只在空转/停摆时才纠，发现问题太晚；按轮次周期纠偏能在偏离早期就给建议。
    // 存量条目已显式保存过 trigger 的不受影响（normalize 只补缺失键）。
    trigger: 'rounds',          // rounds | onStall | manual（v0.4.17：eachTurn 更名为 rounds）
    everyNRounds: 5,            // v0.4.17：trigger=rounds 时每 N 轮分析一次（1~100）
    maxTailKb: 24,
    evidenceKb: 12,             // E-1：附给分析模型的「代码实况」上限（KB），0 = 不附；读盘口径见 code-evidence.js
    timeoutMs: 30000,
    // v0.4.41（用户 2026-11-13 需求①「备选模型」）：主模型调用失败时自动改用备选重试一次。
    // 留空 = 无备选（失败即降级，旧行为）。典型用法：主 workbuddy/hy4free、备 zcode/GLM-5.3-Flash。
    fallbackProvider: '',
    fallbackModel: '',
    // 纠偏门槛：模型给出的严重度达到这一档（且摘得出进度原文作依据）才注入任务模型；low | medium | high。
    minSeverity: 'medium',
  },
  /* v0.4.36（用户第 21 轮反馈①「计划校准值得做就帮我加上」）：低频「计划校准」通道。
   * 与纠偏并列但职责分离：纠偏判「本轮增量是否偏离」，计划校准判「实施进度与计划是否脱节」
   * （连续多轮无新编号 / 编号跳跃 / 计划下一步与实际推进不一致），只给「建议调整项」，
   * 结论随下一轮 supplement 注入、由任务模型自己追加明文标记；**绝不写方案/计划/进度文档、
   * 绝不改固定指令/目标/文档绑定/collab 开关**（这些才会触发 CACHE-MISS）。
   * 默认关 + 低频（每 20 轮）=> token 增量约等于「每 20 轮多一次纠偏」，几乎可忽略。
   * 模型复用 correction.provider/model（不另配，避免「不自行挑模型」的口径分裂）；
   * 未配分析模型或调用失败 → 降级为空建议、不阻塞任务链（fail-safe 同纠偏）。 */
  /* v0.4.41（用户 2026-11-13 反馈⑤「启用裁决勾选后会自动掉」）：
   * 裁决启用状态必须持久化为配置项——此前只存组件本地 useState，保存/刷新后必然丢。
   * direction: recommend | optimal | minimal | skip（与 /project/decision/apply 同义）。 */
  decision: {
    enabled: false,
    direction: 'recommend',
  },
  /* docs/24 T-79（取代 v0.4.84 批次 B2 的原地切换）：任务模型备选，默认关（借鉴项红线）。enabled=true 时，
   * 一轮因上游故障（额度、限流、瞬时故障、未归类）以 error 结束 → 换到下一个备选马上重发；用备选做完一轮
   * 先试主模型，试通才切回（task-fallback.js）。鉴权失败、上下文过大、请求被拒收不换。
   * triggerCodes 不再使用（按 error-retry.js 的类别判断），只为兼容旧配置保留。 */
  taskFallback: {
    enabled: false,
    candidates: [],            // ≤5 个 {provider, model}，按序切换
    triggerCodes: ['RATE_LIMIT', 'QUOTA', 'SERVER', 'TIMEOUT', 'TRANSPORT', 'EMPTY_RESPONSE'],
  },
  plan: {
    enabled: false,             // 默认关，逐项目独立
    calibrateEveryNRounds: 20,  // 每 N 轮校准一次（1~100，低频）
    tailKb: 24,                 // 进度文档分节摘要输入上限（KB）
    evidenceKb: 12,             // E-1：校准时附的「代码实况」上限（KB），0 = 不附
    timeoutMs: 30000,
  },
  /* v0.4.99（docs/19 T-67）：进度文档自动分卷。进度文档只许追加，体积只增不减
   *（实测《整改进度.md》276 KB、《插件实施记录.md》429 KB），分卷是唯一的收敛手段。
   * rotateKb = 0 表示不自动分卷（合法值 0 或 100~5000，默认 300）。新登记任务默认 300；
   * 已登记任务在 schema v5 迁移里写成 0 —— 老项目的进度文档多半没有分界行，
   * 也没有人核对过插件能不能安全地按节搬，默认替人做主不合适，先不打开。
   * 注意：有镜像副本（同步盘/备份工具）的项目先不要打开——归档文件是新增的，
   * 分卷瞬间会产生一批大文件的传输；打开前先确认副本同步策略。 */
  progress: {
    rotateKb: 300,
  },
  // v0.4.8 审批代答：沙箱内常规操作自动放行；疑似危险交分析模型复审，
  // 模型没把握（human）或不可用时转人工弹窗（fail-safe）。默认关。
  autogate: {
    enabled: false,             // 逐条目独立开关
    review: 'onUnsafe',         // always | onUnsafe | off：何时动用复审模型
    modelDenyIsFinal: false,    // 只在 humanFallback=true 时起作用：复审明确判拒时直接拒绝、不弹给人（humanFallback=false 时判拒本来就直接拒绝）
    // v0.4.41（用户 2026-11-13「代答就直接同意和拒绝…不要转人工，人工看日志」）：
    // false = 裁决闭环（allow / rejected 两态，拿不准先重问一次复审、仍不定则拒绝并
    //         把方案回流任务模型，绝不弹人工）；true = 旧行为（拿不准/不可用转人工弹窗）。
    // 安全不变式：拿不准永远拒绝、绝不放行——闭环化不引入任何放行风险。
    humanFallback: false,
    /* v0.4.116（2026-11-24 需求②）：脚本送审开关。
     * true（默认）= 保持 v0.4.20 红线：脚本执行（pwsh/bash/python/node/-File）必须交分析模型
     *   逐段读脚本内容后才可放行；false = 脚本不再强制送模型，按普通规则判定——工作区内/
     *   信任目录内且无危险命中的脚本在规则层直接放行（rule-safe / trusted-full），工作区外/
     *   疑似危险的仍按原判法转复审或拒绝。用户原话「不勾选就不送审，工作区直接通过」。 */
    scriptReview: true,
    /* v0.4.116（2026-11-24 需求①）：自动把宿主 DSH 已登记的工作区目录并入信任目录。
     * 宿主清单在 <DSH_HOME>/storages/workspace.json；只读，不写宿主文件。
     * 只在面板白名单启用（autogate.enabled=true）时参与——关闭代答后本插件不接管审批。
     * 关闭本开关可回到"只认面板显式声明的 trustedDirs"的旧行为。 */
    includeHostWorkspaces: true,
    model: { provider: '', model: '' },  // 复审模型；留空 = 用纠偏模型
    // v0.4.41：复审备选模型——主复审模型调用失败时自动改用备选重试一次。留空 = 无备选。
    fallbackModel: { provider: '', model: '' },
    timeoutMs: 20000,
    maxPerHour: AUTOGATE_MAX_PER_HOUR_DEFAULT, // 每小时代答放行上限（超限拒绝，humanFallback 时转人工）
    /* v0.4.93（T-10）：两轮复审（首判 + 重问）共用的总时限，单位毫秒。
     * 0 = 自动（原行为）：autogate.js 按 Math.max(5000, timeoutMs * 2) 推算，默认 20000×2 = 40 秒。
     * 为什么需要它：不设总时限时，最坏是 2 轮 × 4 个模型 × timeoutMs，工具调用在审批上挂好几分钟；
     * 此前只能手改 JSON，填字符串/负数时行为不可预期（NaN 比较恒 false → 几乎立即判超时）。
     * >0 时钳制到 5000–300000（5 秒~5 分钟）。不能用 NUMERIC_ENTRY：那里 0 会被抬到下限，
     * 而 0 在这里是有意义的「自动」语义。 */
    reviewDeadlineMs: 0,
    // v0.4.10 自定义规则（用户补充给规则引擎与 LLM 的条目级规则）：
    //   allow：命中关键词 → 规则层直接放行（不再问模型）；
    //   deny：命中关键词 → 规则层直接转人工（不再问模型）；
    //   note：自由文本，随调用内容一起交给 LLM 作为裁定依据。
    // v0.4.12：窗口默认预填「放行 / 禁止」规则，用户可改、可重置为 DEFAULT_*_RULES。
    customRules: { allow: [...DEFAULT_ALLOW_RULES], deny: [...DEFAULT_DENY_RULES], note: DEFAULT_RULE_NOTE },
    // v0.4.31（用户第 13 轮反馈「多工作目录已加入工作区，工作区内修改不应再审批」）：
    // 额外信任目录——除 projectDir 外也视为「工作区内」的绝对目录（分号分隔）。
    // 命中路径落在 trustedDirs 之下时，规则层不再判 outside、不进模型复审、直接按常规操作放行。
    // 语义与「多工作目录插件把别的目录加进工作区」一致：声明了就信任，沙箱仍兜底真实边界。
    trustedDirs: [],
  },
  notify: {
    enabled: true,
    feishu: {
      /* v0.4.133（用户指令：飞书默认关闭 + 没配置就别工作）：
       * 飞书是可选通道，默认不开。要发通知的人在面板里勾「飞书」并填 webhook（或企业应用凭据）。
       * 未勾 / 没填凭据时整条链路静默跳过，不建 human_request_notify_failed、不写「通知发送失败」
       * 的运行备注——等人工本身照常，DSH 提问卡也不受影响（走 notify.dshBuiltin）。
       * 注意：这是新配置的默认值；老项目里已显式存了 true 的仍读 true，但没凭据时同样静默跳过。 */
      enabled: false,
      // v0.4.93（T-32）：通知通道。auto = 有 webhook 走 webhook，没有时用企业应用；
      // app = 只走企业应用（app_id+chat_id）；webhook = 只走 webhook。
      // 之前面板选了保存不了（normalize 丢键，通知模块永远读到 auto），现纳入合法键。
      mode: 'auto',
      // v0.4.19s（用户指令②）：timeout（人工超时提醒）与 summary（汇总分析反馈）进默认订阅，
      // 消除日志里每 5 秒一条的「事件 timeout 未订阅」噪音；summary 由人工显式触发，免订阅直达。
      // v0.4.19z-9（用户 2026-11-10 指令④）：block（阻塞点自动暂停）与 correction（纠偏触发）
      // 也必须通知——阻塞点暂停恰恰是「唯一待办是人工」的时刻，不发通知用户根本不知道卡住了。
      events: ['human_request', 'done', 'stalled', 'error', 'parallel_assist', 'timeout', 'summary', 'block', 'correction', 'disk-low'],
      atAll: false,
      atOpenIds: [],
      dedupeHours: 6,
      inbound: false, // T-92（docs/52）：飞书群里 @机器人 查状态、要汇总（只读），默认关
    },
    dshBuiltin: true,
    humanTimeoutMin: 10,
    summaryHours: 3, // T-91：「汇总分析发飞书」附带最近多少小时的按轮汇总，0 不附带
  },
  dispatch: {
    mode: 'auto',               // auto | manual
    dryRun: false,              // v0.4.19j（用户指令）：条目级影子模式默认也不开
    cooldownMs: 3000,
    emptyRoundLimit: 3,
    stuckLimit: 3,
    maxRoundsPerTask: 1000,
    // v0.4.19z-14（用户 2026-11-11 指令）：默认每小时上限 6 → 60。真机实测 6 会把
    // 连续循环任务静默卡停（guard 拒绝且不排队不落日志），长任务验证无法推进。
    maxPerHour: 60,
    silentStallMin: 20,
    /* T-75（2026-11-19 TP·015 静默 9h30m 实证）：排队挂起的最长静默宽限（分钟）。
     * queueHeld=true 期间不算停摆是合理的（链路在主动等人），但**不能无限期**：
     * 一旦那条排队指令再也没人消费（宿主丢弃 / 标志残留），旧行为就会把告警与自愈
     * 一起永久关掉。超过本值仍挂起 → 交回停摆判据处理（告警 + 自愈重新生效）。 */
    queueHoldTtlMin: 10,
    /* S-1（2026-11-19 审计：36 小时 13 次异常结束几乎全是上游额度/限流/服务错误）：一轮以 error 结束后，
     * 最多自动等待重试几次才转人工（等待时长按根因分类递增，见 error-retry.js）。0 = 关闭，回到「一报错就转人工」。 */
    errorRetryMax: 6,
    /* T-77（2026-11-19 某项目 9 小时停摆）：一轮里超过这么多分钟没有任何动静（模型没有新的一步、没有新的工具调用）而会话仍显示在跑
     * → 判定这一轮挂住了：记日志、发提醒。0 = 不判。turnTimeoutAction='cancel' 时还会中断这一轮并带着说明续派
     *（会打断正在执行的命令，默认不开）。见 turn-watch.js。 */
    turnTimeoutMin: 30,
    turnTimeoutAction: 'notify',
    /* S-2（负责人 2026-11-19 要求）：复审拒绝的理由与替代做法、纠偏与计划校准的结论，会话还在跑就直接插进去
     *（宿主 agent.steer，下一步边界送达），不等下一次派发。false = 回到「随下一次派发附带」。见 instant-advice.js。 */
    instantAdvice: true,
    maxDispatchPerTick: 2,
    verifyCommand: '',
    /* v0.4.93（T-09）：完成验证命令的超时可配置。此前 verify-command.js 里写死 10 分钟，
     * 跑大型测试的项目会被误判超时（真跑不完），轻量项目又白等 10 分钟。
     * 默认 600 秒 = 原写死值，行为不变；范围 30~3600 秒（下限防「1 秒就把命令掐死」）。 */
    verifyTimeoutSec: 600,
    /* T-78（根因文档 D4）：没有配置验证命令时，任务模型写的 DONE 先不算完成——让它对照计划核对，核对那一轮仍写 DONE 才算。
     * false = 回到「写了 DONE 就算完成」。见 done-check.js。 */
    doneConfirm: true,
    doneMarker: 'DONE',
    humanMarker: '【请求人工】',
    /* v0.4.99（docs/19 T-73）：「这一件交给人，任务链不停」的标记。
     * 与【请求人工】的区别：请求人工 = 本任务现在就得等人（会暂停/等）；
     * 转人工 = 记进待人工清单继续往下做，只有「剩下的全在等人」或清单堆到上限才停。 */
    handoffMarker: '【转人工】',
    // v0.4.19q（用户需求）：明确只需人工后，人工连续 N 轮未介入 → 自动暂停任务（不烧轮次）。
    // 0 = 关闭自动暂停（保持旧行为：一直 waiting_human 等人工）。默认 3。
    humanPauseAfterRounds: 3,
  },
  // v0.4.12 项目协同（用户 2026-11-06 重新定义）：
  //  两个任务（各自一个 DSH 对话）共享**一份协同文档**；
  //  任务模型**绝不写协同文档**，只把协同内容用明文标记【协同】写进自己的实施记录；
  //  插件独占写协同文档：把实施记录里的【协同】段搬到协同文档末尾，逐条编号 + 标注提出方；
  //  对端会话**只读**协同文档（每轮注入末尾摘要），据此找未完成的协同编号自行排期；
  //  协同文档每次「开始」时只读建基线；插件写时由文件锁保证同一时刻只有一方在更新。
  collab: {
    enabled: false,
    mode: 'parallel',           // parallel | serial
    peerEntryId: '',            // 对端条目 id（单选；v0.4.13 起与 peerEntryIds 双向回填，兼容旧配置）
    peerEntryIds: [],           // v0.4.13：多对端条目 id（≥3 个任务共用一份协同文档）
    peerSessionId: '',          // 协同对话（下拉选当前项目已绑定的 DSH 会话）
    docPath: '',                // 协同文档（相对项目目录或绝对路径；必须已存在）
    tokenHold: false,           // 串行初始令牌：新建时是否由本方先跑
    tailLines: 40,              // 每轮注入的协同文档末尾摘要行数
    requestMarker: '【协同】',   // 任务模型在实施记录里标记协同内容的明文
    doneMarker: '编号完成',      // 协同需求已被实施给出结论时的明文
  },
  session: {
    /* v0.4.35（用户第 20 轮反馈③）：删除死配置 session.sessionId。
     * 真正的绑定会话是 runtime.sessionId（runtime.json），由 /project/start→startEntry 建立；
     * config 里的 session.sessionId 过去被界面下拉框写入却从不生效（startEntry 的兜底也不可达），
     * 属历史残留。从默认结构移除后，mergeDeep 会顺带丢弃旧 JSON 里的该键（无害）。 */
    autoRotate: false, maxSessionRounds: 0,
    // v0.4.5：默认不按轮次强制切换（费用最低，见 docs/09）。
    // maxSessionRounds=0 且 rotateEveryRounds=0 → 一直用同一会话，
    // 只有用户显式在面板设 rotateEveryRounds=100/200 才按 N 轮主动新建；
    // autoRotate=false 时任何自动轮换都不生效（只在超过 60KB 增量时提示）。
    rotateEveryRounds: 0,
    // v0.4.41（用户 2026-11-13 需求「轮次/上下文两种轮换模式」）：
    // rotateBy='rounds'（默认，旧行为）按 rotateEveryRounds 轮换；
    // rotateBy='context' 按上下文占比轮换——contextPressure.ratio ≥ rotateContextPct 时
    // 在轮末新建会话（此前 27% 就被 20 轮阈值切走，上下文大模型被浪费）。
    // rotateContextPct 范围 50~95（默认 80）；95 接近压缩阈值前的安全上限。
    rotateBy: 'rounds',
    rotateContextPct: 95,
    // v0.4.19o：孤儿会话自动换绑（opt-in，默认关）。绑定会话失效（宿主报 session not live）
    // 时自动新建 GUI 会话换绑并重试一次；60s 冷却 + 连续 3 次上限，倾向人工而非死循环建会话。
    autoRebindOrphan: false,
    // 任务模型：v0.4.6 起插件不再自建会话，此字段保留为条目元数据 /
    // 未来若宿主支持给 GUI 会话预置模型时使用；留空 = 用会话自身的模型。
    // 与分析模型（correction.provider/model）互相独立，两个下拉都来自 DSH 已添加的模型目录。
    model: { provider: '', model: '' },
  },
  safety: { legacyWatcherGuard: false, legacyDocPaths: [] },
})

const NUMERIC_GLOBAL = ['pollMs', 'feishuTimeoutMs', 'maxTailKb']
const BOOL_GLOBAL = ['dryRun', 'allowAbsoluteDocOutsideProject']
// v0.4.82（批次 A）：注入消息 source kind 的全局回退开关（'owned' | 'legacy'）。
// 只接受这两个枚举值；global.json 持久化（与 dryRun 同机制），真机异常时改此一处即整体回退。
const STRING_GLOBAL = ['sourceKindMode']

/** bridge 全局配置的逐字段归一化（与 bridge.js 的 resolveBridgeConfig 同口径）。
 * 放在这里而不是 import bridge.js，是为了避开 bridge.js → config.js 的循环依赖。 */
function normalizeBridge(raw) {
  const r = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const base = DEFAULTS.bridge
  const n = Number(r.timeoutMs)
  const t = Number(r.temperature)
  const mt = Number(r.maxTokens)
  return {
    enabled: r.enabled === true || r.enabled === 'true',
    provider: String(r.provider || '').trim(),
    model: String(r.model || '').trim(),
    timeoutMs: Number.isFinite(n) && n >= 1000 ? Math.min(600000, Math.max(1000, Math.round(n))) : base.timeoutMs,
    temperature: Number.isFinite(t) && t >= 0 && t <= 2 ? t : base.temperature,
    maxTokens: Number.isFinite(mt) && mt > 0 ? Math.round(mt) : base.maxTokens,
  }
}
export { normalizeBridge }

/**
 * v0.4.13：全局运行时开关的持久化文件（`<stateDir>/global.json`）。
 *
 * 背景（用户反馈的真实缺陷）：顶部操作条的「全局影子模式」改的是内存里的 `cfg.dryRun`，
 * 重启 DSH 后又回到 cordis.patch.yml 里的 `dryRun: true`，用户以为设置没生效。
 *
 * 语义：默认值 ← 插件配置（cordis.patch.yml / apply(config)）← **本文件里的用户操作记录**。
 * 即「用户在界面上点过的」优先级最高，因为它是最新意图；想回到插件配置的值，
 * 在界面上把开关拨回去（会再写一次本文件），或删掉本文件。
 */
export function globalSettingsFile(cfgOrStateDir) {
  const stateDir = typeof cfgOrStateDir === 'string' ? cfgOrStateDir : (cfgOrStateDir && cfgOrStateDir.stateDir)
  return path.join(path.resolve(String(stateDir || DEFAULT_STATE_DIR)), 'global.json')
}

/** 读持久化的全局开关；坏文件/缺失一律当作「没有用户操作记录」，绝不抛。 */
export function readGlobalSettings(cfgOrStateDir) {
  const file = globalSettingsFile(cfgOrStateDir)
  try {
    const obj = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return { file, values: {} }
    const values = {}
    for (const key of BOOL_GLOBAL) {
      if (obj[key] === true || obj[key] === false) values[key] = obj[key]
    }
    for (const key of NUMERIC_GLOBAL) {
      const n = Number(obj[key])
      if (Number.isFinite(n) && n > 0) values[key] = n
    }
    // v0.4.82（批次 A）：字符串型全局开关，只接受枚举内的值。
    for (const key of STRING_GLOBAL) {
      if (typeof obj[key] === 'string' && obj[key]) values[key] = obj[key]
    }
    // v0.4.18：回收目录是对象型配置，整体回传（resolveConfig 里合并）。
    if (obj.trash && typeof obj.trash === 'object' && !Array.isArray(obj.trash)) {
      values.trash = obj.trash
    }
    /* v0.4.93（T-11）：loopDetect 同样是对象型配置，必须也能读回来——
     * 否则面板存下的开关永远读不到，用户点了保存、重启后又是默认值。 */
    if (obj.loopDetect && typeof obj.loopDetect === 'object' && !Array.isArray(obj.loopDetect)) {
      values.loopDetect = obj.loopDetect
    }
    // bridge：OpenAI 兼容桥接的全局配置（对象型，逐字段归一化）。
    if (obj.bridge && typeof obj.bridge === 'object' && !Array.isArray(obj.bridge)) {
      values.bridge = normalizeBridge(obj.bridge)
    }
    return { file, values, updatedAt: String(obj.updatedAt || '') }
  } catch { return { file, values: {} } }
}

/** 原子写：tmp → rename。只允许 DEFAULTS 里存在的键，避免写进垃圾字段。 */
export function writeGlobalSettings(cfgOrStateDir, patch = {}) {
  const file = globalSettingsFile(cfgOrStateDir)
  const { values } = readGlobalSettings(cfgOrStateDir)
  const next = { ...values }
  for (const [key, value] of Object.entries(patch || {})) {
    if (BOOL_GLOBAL.includes(key)) next[key] = value === true || value === 'true'
    else if (NUMERIC_GLOBAL.includes(key)) {
      const n = Number(value)
      if (Number.isFinite(n) && n > 0) next[key] = n
    } else if (STRING_GLOBAL.includes(key)) {
      // v0.4.82（批次 A）：字符串枚举校验 —— sourceKindMode 只接受 owned/legacy。
      if (key === 'sourceKindMode') {
        const v = String(value || '')
        if (v === 'owned' || v === 'legacy') next[key] = v
      }
    } else if (key === 'loopDetect' && value && typeof value === 'object' && !Array.isArray(value)) {
      /* v0.4.93（T-11）：对象型键白名单（与 readGlobalSettings 的读取对称）。
       * 只收已知的三个子字段，避免把面板传来的垃圾字段写进配置文件。 */
      const prev = (next.loopDetect && typeof next.loopDetect === 'object') ? next.loopDetect : {}
      const merged = { ...prev }
      if ('enabled' in value) merged.enabled = value.enabled === true || value.enabled === 'true'
      if (value.repeatThreshold != null) {
        const n = Number(value.repeatThreshold)
        if (Number.isFinite(n) && n > 0) merged.repeatThreshold = Math.min(50, Math.max(2, Math.round(n)))
      }
      if ('compact' in value) merged.compact = value.compact !== false && value.compact !== 'false'
      next.loopDetect = merged
    } else if (key === 'bridge' && value && typeof value === 'object' && !Array.isArray(value)) {
      // 对象型键白名单：bridge 逐字段归一化，避免把界面垃圾字段写进配置。
      next.bridge = { ...(next.bridge && typeof next.bridge === 'object' ? next.bridge : {}), ...normalizeBridge(value) }
    }
  }
  const payload = { ...next, updatedAt: new Date().toISOString() }
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const tmp = `${file}.tmp-${process.pid}`
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf8')
    // v0.4.93（T-05）：杀毒/索引服务短暂占用目标文件时 EPERM/EBUSY/EACCES 重试。
    renameWithRetry(tmp, file)
    return { ok: true, file, values: next }
  } catch (error) {
    return { ok: false, file, values: next, reason: String(error && error.message || error) }
  }
}

export function resolveConfig(raw = {}) {
  const cfg = { ...DEFAULTS }
  for (const [key, value] of Object.entries(raw || {})) {
    if (!(key in DEFAULTS)) continue
    if (NUMERIC_GLOBAL.includes(key)) {
      const n = Number(value)
      if (Number.isFinite(n) && n > 0) cfg[key] = n
    } else if (BOOL_GLOBAL.includes(key)) {
      cfg[key] = value === true || value === 'true'
    } else if (typeof value === 'string') {
      // v0.4.82（批次 A）：sourceKindMode 只接受 owned/legacy，其余枚举键回退默认。
      if (key === 'sourceKindMode' && value !== 'owned' && value !== 'legacy') continue
      cfg[key] = value
    }
  }
  cfg.stateDir = path.resolve(cfg.stateDir)
  // v0.4.18：trash 是嵌套对象，spread 只拷贝引用；深克隆避免污染 DEFAULTS（frozen）。
  cfg.trash = JSON.parse(JSON.stringify(DEFAULTS.trash))
  // bridge 同样是嵌套对象，深克隆 + 逐字段归一化（否则 panel 改动会污染冻结的 DEFAULTS）。
  cfg.bridge = normalizeBridge(raw && raw.bridge)
  // 2026-12-01：全局回收站已移除，以下 trash 归一化仅为兼容旧配置读取，生产已不使用。
  const rawTrash = (raw && typeof raw.trash === 'object' && raw.trash) || {}
  if ('enabled' in rawTrash) cfg.trash.enabled = rawTrash.enabled === true || rawTrash.enabled === 'true'
  if (typeof rawTrash.dir === 'string' && rawTrash.dir.trim()) cfg.trash.dir = rawTrash.dir.trim()
  if (rawTrash.retainDays != null) {
    const n = Number(rawTrash.retainDays)
    if (Number.isFinite(n) && n > 0) cfg.trash.retainDays = Math.min(365, Math.max(1, Math.round(n)))
  }
  if ('archiveBeyond' in rawTrash) cfg.trash.archiveBeyond = rawTrash.archiveBeyond !== false
  /* v0.4.93（T-11）：loopDetect 也是嵌套对象，同样要深克隆 + 逐字段校验。
   * 此前 resolveConfig 只处理数值/布尔/字符串，对象型键除 trash 外一律被静默忽略——
   * 在 cordis.patch.yml 或全局设置里写 loopDetect: { enabled: true } 完全不生效，
   * loop-mount.js 永远读到 DEFAULTS 的 enabled: false（用户以为开了限制循环，实际没开）。
   * 逐字段合并（而不是整体替换）是为了保住没写的子字段的默认值。 */
  cfg.loopDetect = { ...DEFAULTS.loopDetect }
  const rawLoop = (raw && typeof raw.loopDetect === 'object' && raw.loopDetect) || {}
  if ('enabled' in rawLoop) cfg.loopDetect.enabled = rawLoop.enabled === true || rawLoop.enabled === 'true'
  if (rawLoop.repeatThreshold != null) {
    const n = Number(rawLoop.repeatThreshold)
    if (Number.isFinite(n) && n > 0) cfg.loopDetect.repeatThreshold = Math.min(50, Math.max(2, Math.round(n)))
  }
  if ('compact' in rawLoop) cfg.loopDetect.compact = rawLoop.compact !== false && rawLoop.compact !== 'false'
  cfg.registryFile = cfg.registryFile ? path.resolve(cfg.registryFile) : path.join(cfg.stateDir, 'registry.json')
  cfg.secretsFile = cfg.secretsFile ? path.resolve(cfg.secretsFile) : path.join(cfg.stateDir, 'secrets.json')
  // v0.4.13：用户在界面上点过的全局开关优先于插件配置（重启不再回弹到 dryRun:true）。
  const persisted = readGlobalSettings(cfg)
  cfg.globalSettingsFile = persisted.file
  cfg.globalSettingsApplied = Object.keys(persisted.values)
  for (const [key, value] of Object.entries(persisted.values)) {
    if (key === 'trash' && value && typeof value === 'object') {
      // 对象型配置：合并而非整体替换，保留未持久化字段的默认值。
      cfg.trash = { ...(cfg.trash || {}), ...value }
      continue
    }
    /* v0.4.93（T-11）：loopDetect 同样走逐字段合并。
     * 整体替换会丢掉「面板只存了 enabled、没存 repeatThreshold/compact」时那两个子字段的
     * 默认值——它们会变成 undefined，loop-mount.js 的 policyOf() 只好再各自兜默认，
     * 两处默认值一旦漂移就是难查的行为差异。 */
    if (key === 'loopDetect' && value && typeof value === 'object') {
      const merged = { ...(cfg.loopDetect || {}) }
      if ('enabled' in value) merged.enabled = value.enabled === true || value.enabled === 'true'
      if (value.repeatThreshold != null) {
        const n = Number(value.repeatThreshold)
        if (Number.isFinite(n) && n > 0) merged.repeatThreshold = Math.min(50, Math.max(2, Math.round(n)))
      }
      if ('compact' in value) merged.compact = value.compact !== false && value.compact !== 'false'
      cfg.loopDetect = merged
      if (cfg[key] !== value) cfg[`${key}FromUI`] = true
      continue
    }
    if (key === 'bridge' && value && typeof value === 'object') {
      cfg.bridge = normalizeBridge(value)
      cfg.bridgeFromUI = true
      continue
    }
    if (cfg[key] !== value) {
      cfg[`${key}FromUI`] = true
      cfg[key] = value
    }
  }
  return cfg
}

function clone(value) { return JSON.parse(JSON.stringify(value)) }

function mergeDeep(base, patch) {
  const out = clone(base)
  for (const [key, value] of Object.entries(patch || {})) {
    // v0.4.38：允许 `__` 开头的临时控制键（如 collab.__peerIdsExplicit）穿透——
    // writeConfig 用它们向 normalize 传递「用户显式动作」意图（如清空全部对端），
    // normalize 内读取后立即剥离，绝不落盘。其余未知键仍跳过（防拼错键静默生效）。
    const isControlKey = key.startsWith('__')
    if (!(key in out) && !isControlKey) continue
    const baseVal = out[key]
    const baseIsObj = baseVal && typeof baseVal === 'object' && !Array.isArray(baseVal)
    const valueIsObj = value && typeof value === 'object' && !Array.isArray(value)
    /* 2026-12-01（独立审计 B1）：patch 用标量覆盖 base 的结构化字段（如 notify:"x"、
     * documents:"x"）会让 normalizeEntryConfig 解引用抛 TypeError，单条目降级为配置无效。
     * 类型不匹配时跳过该键，保留结构，避免畸形配置污染整个条目。 */
    if (baseIsObj && !valueIsObj && !(isControlKey && value === null)) continue
    if (valueIsObj && baseIsObj) {
      out[key] = mergeDeep(baseVal, value)
    } else if (value !== undefined) {
      out[key] = value
    }
  }
  return out
}

const NUMERIC_ENTRY = {
  'correction.maxTailKb': 1, 'correction.timeoutMs': 1000, 'correction.everyNRounds': 1,
  'plan.tailKb': 1, 'plan.timeoutMs': 1000, 'plan.calibrateEveryNRounds': 1, 'correction.evidenceKb': 0, 'plan.evidenceKb': 0,
  'notify.feishu.dedupeHours': 1, 'notify.humanTimeoutMin': 1,
  'dispatch.cooldownMs': 1, 'dispatch.emptyRoundLimit': 1, 'dispatch.stuckLimit': 1,
  'dispatch.humanPauseAfterRounds': 0,
  'dispatch.maxRoundsPerTask': 1, 'dispatch.maxPerHour': 1,
  'dispatch.silentStallMin': 1, 'dispatch.maxDispatchPerTick': 1,
  'dispatch.queueHoldTtlMin': 1, 'dispatch.errorRetryMax': 0, 'dispatch.turnTimeoutMin': 0,
  'session.maxSessionRounds': 0, 'session.rotateEveryRounds': 0,
  'session.rotateContextPct': 50,
  'autogate.timeoutMs': 5000,
  'collab.tailLines': 5,
  // v0.4.93（T-09）：验证命令超时下限 30 秒——1 秒会把任何真实测试命令当场掐死。
  'dispatch.verifyTimeoutSec': 30,
}
/* v0.4.93（T-08）：数值上限。此前只有下限，填错的极大值会让任务「永远不派发」
 *（dispatch.cooldownMs=1e12）或「代答一直等」（autogate.timeoutMs 极大值）。
 * 取值以宽松为原则：一律远大于任何正常用工况，只挡住明显病态的数量级。
 * correction.everyNRounds / plan.calibrateEveryNRounds 不在此表——它们在下方
 * 已单独钳制 1~100，避免两处规则打架。 */
export const NUMERIC_ENTRY_MAX = {
  'correction.maxTailKb': 256, 'correction.timeoutMs': 600000,
  'plan.tailKb': 256, 'plan.timeoutMs': 600000, 'correction.evidenceKb': 64, 'plan.evidenceKb': 64,
  'notify.feishu.dedupeHours': 168, 'notify.humanTimeoutMin': 1440,
  'dispatch.cooldownMs': 86400000, 'dispatch.emptyRoundLimit': 100, 'dispatch.stuckLimit': 100,
  'dispatch.humanPauseAfterRounds': 100,
  'dispatch.maxRoundsPerTask': 100000, 'dispatch.maxPerHour': 1000,
  'dispatch.silentStallMin': 1440, 'dispatch.maxDispatchPerTick': 50,
  'dispatch.queueHoldTtlMin': 1440, 'dispatch.errorRetryMax': 20, 'dispatch.turnTimeoutMin': 1440,
  'session.maxSessionRounds': 10000, 'session.rotateEveryRounds': 10000,
  'session.rotateContextPct': 95,
  'autogate.timeoutMs': 600000, 'autogate.maxPerHour': 1000,
  'collab.tailLines': 500,
  // v0.4.93（T-09）：验证命令超时上限 3600 秒（1 小时）。
  'dispatch.verifyTimeoutSec': 3600,
}
const BOOL_ENTRY = [
  'correction.enabled', 'plan.enabled', 'notify.enabled', 'notify.feishu.enabled', 'notify.feishu.atAll', 'notify.feishu.inbound',
  'notify.dshBuiltin', 'dispatch.dryRun', 'dispatch.instantAdvice', 'dispatch.doneConfirm', 'session.autoRotate', 'safety.legacyWatcherGuard',
  'session.autoRebindOrphan', 'autogate.enabled', 'autogate.modelDenyIsFinal', 'autogate.humanFallback',
  'autogate.scriptReview', 'autogate.includeHostWorkspaces', // v0.4.116：脚本送审 / 宿主工作区并入白名单
  'decision.enabled', 'collab.enabled', 'collab.tokenHold',
  'taskFallback.enabled', // v0.4.89（B2 UI 收口）：任务模型失败自动切换开关
]
const ENUM_ENTRY = {
  'instruction.mode': ['file', 'inline', 'builtin'],
  'correction.source': ['dsh', 'manual'],
  'correction.trigger': ['rounds', 'onStall', 'manual'],
  'correction.minSeverity': ['medium', 'low', 'high'],
  'dispatch.mode': ['auto', 'manual'], 'dispatch.turnTimeoutAction': ['notify', 'cancel'],
  'autogate.review': ['always', 'onUnsafe', 'off'],
  'collab.mode': ['parallel', 'serial'],
  'session.rotateBy': ['rounds', 'context'],
  'decision.direction': ['recommend', 'optimal', 'minimal', 'skip'],
}

function getAt(obj, dotted) { return dotted.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj) }
function setAt(obj, dotted, value) {
  const keys = dotted.split('.')
  let node = obj
  for (let i = 0; i < keys.length - 1; i++) node = node[keys[i]]
  node[keys[keys.length - 1]] = value
}

/** 归一化一份条目配置：补默认值、类型收敛、数值下限保护、枚举白名单。 */
/* instruction.file 既会被读出来注入任务会话，也会在界面保存时被写回：只接受插件目录内的相对路径。
 * 绝对路径、盘符路径或含 .. 的路径一律清空（调用方随之退回默认 instructions/<id>.md），否则就是任意文件读写。 */
export function safeInstructionFile(value) {
  const text = String(value || '').trim()
  if (!text) return ''
  if (path.isAbsolute(text) || path.win32.isAbsolute(text) || /^[a-zA-Z]:/.test(text)) return ''
  return text.split(/[\\/]+/).includes('..') ? '' : text
}

export function normalizeEntryConfig(raw = {}, id = '') {
  /* v0.4.97（docs/19 T-63）：记录迁移前版本号——mergeDeep 后 raw.schemaVersion 仍在原对象上，
   * 必须在覆盖 cfg.schemaVersion 之前取出；缺字段按 0（最老，所有迁移都执行）。 */
  const fromVersion = Number(raw && raw.schemaVersion) || 0
  const cfg = mergeDeep(DEFAULT_ENTRY, raw || {})
  cfg.schemaVersion = ENTRY_SCHEMA_VERSION
  cfg.id = String(id || cfg.id || '')
  cfg.displayName = String(cfg.displayName || '').trim() || '未命名项目'
  cfg.goal = String(cfg.goal || '').trim()
  if (!cfg.instruction || typeof cfg.instruction !== 'object') cfg.instruction = { ...DEFAULT_ENTRY.instruction }
  cfg.instruction.file = safeInstructionFile(cfg.instruction.file)
  cfg.documents.referencePaths = (Array.isArray(cfg.documents.referencePaths)
    ? cfg.documents.referencePaths : String(cfg.documents.referencePaths || '').split(/[;|]/))
    .map(s => stripQuotes(s)).filter(Boolean)
  // v0.4.93（T-36）：三个文档路径同样去引号（从资源管理器复制来的带引号路径），保存下来就是干净的。
  for (const key of ['solutionPath', 'planPath', 'progressPath']) {
    cfg.documents[key] = stripQuotes(cfg.documents[key])
  }
  cfg.notify.feishu.atOpenIds = (Array.isArray(cfg.notify.feishu.atOpenIds)
    ? cfg.notify.feishu.atOpenIds : String(cfg.notify.feishu.atOpenIds || '').split(/[;|]/))
    .map(s => String(s).trim()).filter(Boolean)
  // v0.4.93（T-32）：通知通道归一——auto | app | webhook；先去空格转小写，不是这三个值的一律改 auto
  //（缺省 = auto = 原行为）。面板下拉写的键从此保存生效。
  cfg.notify.feishu.mode = String(cfg.notify.feishu.mode || '').trim().toLowerCase()
  if (!['auto', 'app', 'webhook'].includes(cfg.notify.feishu.mode)) cfg.notify.feishu.mode = 'auto'
  // v0.4.19z-9：block 加入白名单——阻塞点自动暂停是「唯一待办是人工」的时刻，
  // 用户明确要求此时必须有飞书通知；漏在白名单外会被下方过滤静默丢弃。v0.4.98（T-56）disk-low 同列：盘满写入静默失败，必须让人看见。
  const allowedEvents = new Set(['human_request', 'done', 'stalled', 'error', 'correction', 'parallel_assist', 'timeout', 'summary', 'block', 'disk-low'])
  // v0.4.19u（配置迁移）→ v0.4.32（用户第 16 轮反馈「任务完成取消勾选保存后又变勾选」）：
  // 旧迁移把「用户显式配置」与「本版默认订阅」强制取并集，用户取消勾选的事件在每次
  // 保存/读取时被默认列表塞回来——勾选永远无法持久，这是回弹根因。
  // 新语义：
  //  - events 字段**缺失或非数组**（真正的老条目，从未配置过）→ 一次性补全为默认订阅（迁移保留）；
  //  - events 是数组（用户保存过任意一次，无论剩几项）→ **用户的清单就是最终清单**，
  //    只过滤白名单外的无效键，绝不回填默认项；想全关用 notify.feishu.enabled=false。
  if (!Array.isArray(cfg.notify.feishu.events)) {
    cfg.notify.feishu.events = [...DEFAULT_ENTRY.notify.feishu.events]
  } else {
    cfg.notify.feishu.events = cfg.notify.feishu.events
      .map(String).filter(e => allowedEvents.has(e))
  }
  cfg.safety.legacyDocPaths = (Array.isArray(cfg.safety.legacyDocPaths)
    ? cfg.safety.legacyDocPaths : String(cfg.safety.legacyDocPaths || '').split(/[;|]/))
    .map(s => String(s).trim()).filter(Boolean).map(p => path.resolve(p))
  for (const [key, min] of Object.entries(NUMERIC_ENTRY)) {
    const n = Number(getAt(cfg, key))
    // v0.4.93（T-08）：上下限双钳制，堵住「填 1e12 让任务永不派发」这类病态值。
    const max = NUMERIC_ENTRY_MAX[key]
    const base = Number.isFinite(n) && n > 0 ? Math.max(min, n) : min
    setAt(cfg, key, typeof max === 'number' ? Math.min(max, base) : base)
  }
  /* v0.4.130（P1-7 正确性）：autogate.maxPerHour 合法值是 0~1000，0 = 零放行（全禁，fail-closed）。
   * 不进 NUMERIC_ENTRY —— 那里的「>0 才算合法」会把显式 0 抬成下限 1，用户填 0 永远看不到效果；
   * 这里用 numOpt 统一口径：没配/空串/非数回落 AUTOGATE_MAX_PER_HOUR_DEFAULT（120），
   * 显式 0（数字或 "0"）保留为 0，其余按 0~1000 取整钳制（上限仍在 NUMERIC_ENTRY_MAX 里，
   * 与 T-08 的「1e12 钳到上限」断言同源）。 */
  setAt(cfg, 'autogate.maxPerHour', numOpt(
    getAt(cfg, 'autogate.maxPerHour'),
    AUTOGATE_MAX_PER_HOUR_DEFAULT,
    { min: 0, max: NUMERIC_ENTRY_MAX['autogate.maxPerHour'], round: true },
  ))
  // v0.4.17：纠偏轮次间隔钳制 1~100（用户要求可设范围）
  {
    const n = Number(getAt(cfg, 'correction.everyNRounds'))
    const clamped = Number.isFinite(n) && n > 0 ? Math.round(n) : 5
    setAt(cfg, 'correction.everyNRounds', Math.min(100, Math.max(1, clamped)))
  }
  // v0.4.36：计划校准轮次间隔同样钳制 1~100（低频，默认 20）。
  {
    const n = Number(getAt(cfg, 'plan.calibrateEveryNRounds'))
    const clamped = Number.isFinite(n) && n > 0 ? Math.round(n) : 20
    setAt(cfg, 'plan.calibrateEveryNRounds', Math.min(100, Math.max(1, clamped)))
  }
  /* v0.4.99（docs/19 T-67）：progress.rotateKb 合法值是 0 或 100~5000。
   * 不进 NUMERIC_ENTRY —— 那里的「>0 才算合法」会把 0 抬成下限，而 0 在这里是有意义的「不自动分卷」。
   * 非法值（负数、字符串、1~99 的窄值）一律归 0（不自动分卷）：宁可不动文件，也不按一个
   * 谁都没确认过的阈值去搬历史。 */
  {
    const n = Number(getAt(cfg, 'progress.rotateKb'))
    const ok = Number.isFinite(n) && (n === 0 || (n >= 100 && n <= 5000))
    setAt(cfg, 'progress.rotateKb', ok ? Math.round(n) : 0)
  }
  // T-91（docs/44）：notify.summaryHours 合法值 0~72，0 = 汇总不附带最近 N 小时；不进 NUMERIC_ENTRY（理由同上），非数字回默认 3。
  setAt(cfg, 'notify.summaryHours', summaryHoursOf(getAt(cfg, 'notify.summaryHours')))
  // v0.4.93（T-32）：任务级 trash 块已删除；2026-12-01 全局回收站也已移除——
  // 回收目录固定为当前项目自己的 .trash（见 projectTrashDirOf），不再有可配置项。
  // 旧配置文件里已有的 trash 块随下次保存消失，不写迁移。
  for (const key of BOOL_ENTRY) setAt(cfg, key, getAt(cfg, key) === true || getAt(cfg, key) === 'true')
  for (const [key, values] of Object.entries(ENUM_ENTRY)) {
    if (!values.includes(getAt(cfg, key))) setAt(cfg, key, values[0])
  }
  cfg.dispatch.verifyCommand = String(cfg.dispatch.verifyCommand || '').trim()
  // v0.4.99（docs/19 T-73）：转人工标记去首尾空白；空串（含误删）一律回默认，免得整条信号失联。
  cfg.dispatch.handoffMarker = String(cfg.dispatch.handoffMarker || '').trim() || '【转人工】'
  // v0.4.35：session.sessionId 死配置已从默认结构移除，这里不再收敛（旧键随 mergeDeep 丢弃）。
  // v0.4.12 协同：对端条目 / 协同对话 / 协同文档路径都收敛成字符串。
  cfg.collab.peerEntryId = String(cfg.collab.peerEntryId || '').trim()
  cfg.collab.peerSessionId = String(cfg.collab.peerSessionId || '').trim()
  // v0.4.13 多对端：peerEntryIds（数组）与 peerEntryId（单值）双向合并回填，向后兼容。
  //   - 老配置只写 peerEntryId → peerEntryIds = [peerEntryId]
  //   - 新配置只写 peerEntryIds → peerEntryId = 首个（老读取路径仍拿得到值）
  //   - 两者都写 → 合并去重，peerEntryId 回填为首个
  //   - 一律剔除自身 id（自己不能是自己的对端）与空串；存在性由 engine/routes 用注册表再过滤。
  // v0.4.38（deepMerge 引入后的语义修正）：**「清空全部对端」必须在 writeConfig 的 patch 层识别**。
  //   deepMerge 会保留兄弟标量（peerEntryId）——这是修复「保存模型下拉清空兄弟字段」的正确行为；
  //   但 normalize 层无法区分「DEFAULT 的空数组」与「用户显式传的空数组（清空意图）」，
  //   因此 writeConfig 在用户 patch.collab.peerEntryIds 为数组时打 _peerIdsExplicit 标记
  //   （cfg 临时键，normalize 开头剥离），这里据此决定：显式空数组 = 两键一起清，不回填单值；
  //   其余情况维持原双向回填（老配置只写单值 → 自动补成单元素数组）。
  {
    // 标记由 writeConfig 打在 collab 内（随 patch 深合并进来），读取后立即剥离，绝不落盘。
    const peerIdsExplicit = cfg.collab?.__peerIdsExplicit === true
    if (cfg.collab) delete cfg.collab.__peerIdsExplicit
    const rawPeerIds = Array.isArray(cfg.collab.peerEntryIds)
      ? cfg.collab.peerEntryIds
      : String(cfg.collab.peerEntryIds || '').split(/[;,|\s]+/)
    const ids = rawPeerIds.map(x => String(x || '').trim()).filter(Boolean).filter(x => x !== cfg.id)
    // v0.4.38 语义：**patch 显式传了 peerEntryIds（数组，无论空否）= 权威列表**，
    // 旧单值不再并入——否则「重设/清空对端」都会被 deepMerge 残留的旧 peerEntryId 污染
    // （step4：重设 ['p-d'] 会残留旧 'p-c'；4.17.5：清空 [] 会复活旧对端）。
    // 只有没有标记（直接改配置文件的老用户 / 读取路径）才做单值 → 数组的老兼容回填。
    if (!peerIdsExplicit && cfg.collab.peerEntryId) ids.push(cfg.collab.peerEntryId)
    const merged = ids.filter(x => x !== cfg.id)
    cfg.collab.peerEntryIds = [...new Set(merged)]
    cfg.collab.peerEntryId = cfg.collab.peerEntryIds[0] || ''
  }
  cfg.collab.docPath = String(cfg.collab.docPath || '').trim()
  cfg.collab.requestMarker = String(cfg.collab.requestMarker || '【协同】').trim()
  cfg.collab.doneMarker = String(cfg.collab.doneMarker || '编号完成').trim()
  // v0.4.10 审批代答自定义规则：字符串数组归一化（分号/换行分隔 → 数组）
  const cr = cfg.autogate.customRules
  const toList = (v) => (Array.isArray(v) ? v : String(v || '').split(/[;\n|]/))
    .map(s => String(s).trim()).filter(Boolean).slice(0, 50)
  cr.allow = toList(cr.allow)
  cr.deny = toList(cr.deny)
  cr.note = String(cr.note || '').slice(0, 2000)
  /* v0.4.117：manual 通道新字段归一化（复审/汇总也复用它，智谱 glm-4.5 需关思考）。
   * disableThinking 默认 true，兼容老配置（缺键时 mergeDeep 已补 true）；非布尔字符串 "false" 也认。
   * temperature 钳 -2~2（OpenAI 兼容范围），maxTokens 钳 0~128000（0=不传）。 */
  {
    const m = cfg.correction && cfg.correction.manual
    if (m && typeof m === 'object') {
      m.disableThinking = m.disableThinking === true || m.disableThinking === 'true'
      const t = Number(m.temperature)
      m.temperature = Number.isFinite(t) ? Math.min(2, Math.max(-2, t)) : 0
      const mt = Number(m.maxTokens)
      m.maxTokens = Number.isFinite(mt) && mt > 0 ? Math.min(128000, Math.round(mt)) : 0
    }
  }
  // v0.4.31 trustedDirs：分号/换行分隔的绝对目录 → 归一化为绝对路径数组（最多 20 个）。
  cfg.autogate.trustedDirs = toList(cfg.autogate.trustedDirs)
    .map(s => { try { return path.resolve(s) } catch { return '' } })
    .filter(Boolean).slice(0, 20)
  /* v0.4.93（T-10）：代答复审总时限 reviewDeadlineMs。
   * 非数字 / 负数 / 0 → 0（= 自动，按 timeoutMs×2 推算，现有行为不变）；
   * >0 时钳到 5000–300000。故意不放进 NUMERIC_ENTRY：那里的下限逻辑会把 0 抬成下限，
   * 而 0 在本键是有意义的「自动」。 */
  {
    const n = Number(cfg.autogate.reviewDeadlineMs)
    cfg.autogate.reviewDeadlineMs = Number.isFinite(n) && n > 0
      ? Math.round(Math.min(300000, Math.max(5000, n)))
      : 0
  }
  /* v0.4.97（docs/19 T-63）：结构版本迁移统一入口——按 fromVersion 逐级补跑，
   * 只执行一次（迁移后的配置一经保存，schemaVersion 就是当前值，不会再进低版本分支）。
   * v0.4.99（T-67）：把「原 JSON 里到底有没有 progress.rotateKb」告诉迁移函数——
   * v5 迁移只在没这个键时写 0，人显式设过的值不能被改成 0。 */
  migrateEntryConfig(cfg, fromVersion, {
    hadProgressRotateKb: Boolean(raw && raw.progress && typeof raw.progress === 'object'
      && Object.prototype.hasOwnProperty.call(raw.progress, 'rotateKb')),
  })
  // v0.4.89（B2 UI 收口）：taskFallback 归一化 —— 默认关；候选最多 5 个且只留
  // {provider, model} 双非空字段；触发码只留大写非空的字符串（去重、最多 12 个）。
  const tf = (cfg.taskFallback && typeof cfg.taskFallback === 'object') ? cfg.taskFallback : {}
  cfg.taskFallback = {
    enabled: tf.enabled === true,
    candidates: (Array.isArray(tf.candidates) ? tf.candidates : [])
      .map(c => ({ provider: String(c && c.provider || '').trim(), model: String(c && c.model || '').trim() }))
      .filter(c => c.provider && c.model).slice(0, 5),
    triggerCodes: (Array.isArray(tf.triggerCodes) ? tf.triggerCodes : [])
      .map(s => String(s || '').trim().toUpperCase()).filter(Boolean)
      .filter((s, i, arr) => arr.indexOf(s) === i).slice(0, 12),
  }
  return cfg
}

/**
 * v0.4.97（docs/19 T-63）：条目配置结构迁移（纯函数，normalizeEntryConfig 末尾调用）。
 *
 * 用 schemaVersion 做「只执行一次」的判别：fromVersion < N 时执行第 N 版迁移；
 * 迁移过的配置一经保存，文件里的 schemaVersion 就是当前值，不会重复迁移。
 * 以后的结构迁移都按「fromVersion < N 时做一步」的写法加在这里，
 * 并同步把 ENTRY_SCHEMA_VERSION 加 1（docs/19 T-52 第 7 条将用到）。
 *
 * @param {object} cfg 已归一化的条目配置（就地修改）
 * @param {number} fromVersion 迁移前版本号（缺字段 = 0，最老）
 * @returns {object} cfg
 */
export function migrateEntryConfig(cfg, fromVersion, opts = {}) {
  // v3：每小时代答放行上限低于 120 的旧条目，升级到新默认 120。
  // 只抬低不压高：负责人或用户显式调大的值（>120）保持不变；
  // fromVersion >= 3（新保存过的配置）不再碰——人在面板改的值不会被迁移改回去。
  if (Number(fromVersion) < 3) {
    const cur = Number(cfg?.autogate?.maxPerHour)
    if (Number.isFinite(cur) && cur > 0 && cur < AUTOGATE_MAX_PER_HOUR_DEFAULT) {
      cfg.autogate.maxPerHour = AUTOGATE_MAX_PER_HOUR_DEFAULT
    }
  }
  // v4（docs/19 T-52 第7条）：禁止词表一次性去掉 `format`。
  // 依据：`Format-Table`/`save.all.format`/`git log --format` 的子串误拦五次实锤（docs/19 §1）；
  // 真正的磁盘格式化已有内置规则兜底（format X: 与 PowerShell 存储命令），词表不需要它。
  // 只删「去掉首尾空白、转小写后等于 format」的项——`Format-Volume` 这类扩展词是负责人
  // 显式加入的真实禁令，保留不动。迁移并保存之后人在面板重新加回 format，不会再被去掉
  //（fromVersion 已是 4）。大小写不敏感比对：'Format'、'FORMAT ' 都删。
  if (Number(fromVersion) < 4 && Array.isArray(cfg?.autogate?.customRules?.deny)) {
    cfg.autogate.customRules.deny = cfg.autogate.customRules.deny
      .filter((w) => String(w || '').trim().toLowerCase() !== 'format')
  }
  /* v5（docs/19 T-67）：进度文档自动分卷默认关闭。
   * 只在「原来根本没有这个键」时写 0 —— 已经显式设过值（比如 300）的一律不动，
   * 否则人手调的阈值会在每次保存时被打回 0。hasRawKey 由调用方从原始 JSON 判断传入
   * （normalize 之后的 cfg 永远有默认值 300，看不出原来有没有这个键）。 */
  if (Number(fromVersion) < 5) {
    const had = opts && typeof opts.hadProgressRotateKb === 'boolean'
      ? opts.hadProgressRotateKb
      : (opts && opts.rawHasProgressRotateKb === true)
    // cfg 可能是纯函数直调传进来的裸对象（没有 progress 段），先兜住再写。
    if (!had) cfg.progress = { ...(cfg.progress || {}), rotateKb: 0 }
  }
  return cfg
}

export function pilotDirOf(projectDir) {
  return path.resolve(String(projectDir || ''), PILOT_DIR_NAME)
}

/**
 * v0.4.19（用户需求：协同文件不好绑定 → 插件自己创建并管理）。
 * 特殊 docPath 令牌 `__auto__`：插件在**当前项目目录内** `<projectDir>/协同.md`
 * 自建协同文档。2026-12-01（负责人）：「协同文档要在项目中，要不然任务模型跨目录也不可读」——
 * 此前放在 <stateDir>/collab/<项目键>.collab.md（全局，任务模型读不到）。
 * 按项目目录派生——同项目的多条目（协同各方）天然共享同一份（04d 断言保持）；
 * 不同项目各一份，由插件在 syncCollabFromProgress 里**双向同步**内容。
 * **只创建、绝不删除**——回收/轮转/清理逻辑都不会碰它；幂等：已存在原样保留。
 * stateDir 参数保留兼容（忽略），避免外部调用方传旧参数破坏。
 */
export const COLLAB_AUTO_TOKEN = '__auto__'
export function managedCollabPath(projectDir, stateDir) {
  return path.join(path.resolve(String(projectDir || '')), '协同.md')
}
/** 若 docPath 是 __auto__ 令牌，解析成实际托管路径；否则原样返回。 */
export function resolveCollabPath(rawDocPath, projectDir, stateDir) {
  if (String(rawDocPath || '').trim() === COLLAB_AUTO_TOKEN) return managedCollabPath(projectDir, stateDir)
  return rawDocPath
}

/**
 * 相对路径的解析基准：与界面「文档候选」(listDocs(projectDir)) 保持一致。
 *  1. 绝对路径 → 原样；
 *  2. 显式写 `.dsh-task-pilot/…` → 相对项目根；
 *  3. 其它相对路径 → **优先项目根**（用户从候选里选的就是 `docs/实施记录.md`）；
 *  4. 项目根不存在时回退插件骨架 `.dsh-task-pilot/docs/…`，兼容新条目默认值；
 *  5. 两边都不存在时按项目根解释，让 validateDocuments 报出准确路径。
 * v0.4.1 修正：此前一律按 .dsh-task-pilot/ 解析，导致真机上三个文档全部「不存在」。
 */
/**
 * v0.4.93（T-36）：去掉路径两头成对的引号。
 * 从资源管理器「复制文件地址」粘进来的是 `"E:\…\x.md"`，不去引号会被当成相对路径、
 * 拼到项目根下面，界面报「以下路径当前不存在」。只去首尾成对的 `"` 或 `'`：
 * 只有一头有引号时原样保留（可能是文件名里真有引号，虽然极罕见）。
 */
export function stripQuotes(value) {
  const text = String(value == null ? '' : value).trim()
  if (text.length < 2) return text
  const first = text[0]
  const last = text[text.length - 1]
  if ((first === '"' || first === "'") && first === last) return text.slice(1, -1).trim()
  return text
}

export function resolveDocPath(projectDir, raw) {
  const text = stripQuotes(raw)
  if (!text) return ''
  if (path.isAbsolute(text)) return path.resolve(text)
  const root = path.resolve(String(projectDir || ''))
  const normalized = text.replace(/\\/g, '/').replace(/^\.\//, '')
  if (normalized.startsWith(PILOT_DIR_NAME + '/')) return path.resolve(root, normalized)
  const atRoot = path.resolve(root, text)
  if (fs.existsSync(atRoot)) return atRoot
  const atPilot = path.resolve(pilotDirOf(projectDir), text)
  if (fs.existsSync(atPilot)) return atPilot
  return atRoot
}

export function isInside(child, parent) {
  const c = path.resolve(String(child || ''))
  const p = path.resolve(String(parent || ''))
  return c === p || c.startsWith(p + path.sep)
}

/**
 * 校验文档绑定。插件只读，所以只做存在性/类型检查，绝不创建、绝不写入业务文档。
 * 返回 { ok, errors, warnings, documents(绝对路径) }。
 */
export function validateDocuments(projectDir, entryCfg, globalCfg = DEFAULTS) {
  const errors = []
  const warnings = []
  const d = entryCfg.documents
  const docs = {
    solutionPath: resolveDocPath(projectDir, d.solutionPath),
    planPath: resolveDocPath(projectDir, d.planPath),
    progressPath: resolveDocPath(projectDir, d.progressPath),
    referencePaths: (d.referencePaths || []).map(p => resolveDocPath(projectDir, p)),
  }
  if (!docs.progressPath) errors.push('documents.progressPath 必填')
  const checkFile = (p, label, required) => {
    if (!p) { if (required) errors.push(`${label} 未配置`); return }
    try {
      const st = fs.statSync(p)
      if (!st.isFile()) errors.push(`${label} 不是文件: ${p}`)
    } catch { errors.push(`${label} 不存在: ${p}`) }
  }
  checkFile(docs.progressPath, '进度文档', true)
  checkFile(docs.solutionPath, '方案文档', false)
  checkFile(docs.planPath, '计划文档', false)
  docs.referencePaths.forEach((p, i) => checkFile(p, `参考文档[${i}]`, false))
  // v0.4.12 协同文档：开启协同时必须已存在（插件只读校验，绝不创建）。
  // v0.4.19 例外 docPath='__auto__'：2026-12-01 起由插件在**当前项目目录内** <projectDir>/协同.md
  // 创建并独占管理（同项目各方共享一份；不同项目各一份，由插件双向同步；只创建不删除，幂等）。
  const collab = entryCfg.collab || {}
  const collabAuto = collab.enabled === true && String(collab.docPath || '').trim() === COLLAB_AUTO_TOKEN
  docs.collabManaged = collabAuto
  docs.collabPath = collab.enabled === true
    ? (collabAuto ? managedCollabPath(projectDir, globalCfg.stateDir) : resolveDocPath(projectDir, collab.docPath))
    : ''
  if (collab.enabled === true) {
    if (!docs.collabPath) errors.push('协同已开启但 collab.docPath 未配置')
    else if (collabAuto) {
      try {
        fs.mkdirSync(path.dirname(docs.collabPath), { recursive: true })
        if (!fs.existsSync(docs.collabPath)) {
          const header = [
            '# 协同文档（由 dsh-task-pilot 插件创建并独占管理）',
            '',
            '- 纪律：任务模型不直接写本文件；在各自进度文档用【协同】标记提出需求，由插件搬运编号到这里。',
            '- 各任务只处理「提出方不是自己」的编号；自己提出的等对端答复。',
            '- 本文件位于当前项目目录内（任务模型可读）；每个协同项目各有一份，由插件写入后自动同步，编号全局唯一。',
            '',
            '<!-- 以下内容由插件按编号小节追加/更新；历史内容一字不动。 -->',
            '',
          ].join('\n')
          fs.writeFileSync(docs.collabPath, header, 'utf8')
        }
      } catch (e) { errors.push(`协同托管文档创建失败: ${e.message}`) }
    } else checkFile(docs.collabPath, '协同文档', true)
  }
  // 计划留空 = 同进度（形态 A/B）
  if (!docs.planPath) docs.planPath = docs.progressPath
  /* v0.4.127（P0-3 安全）：两级边界，口径必须分开，否则要么堵不住、要么把现有部署打死。
   *
   * ① 凭据区 → 一律**硬拒绝**，与 allowAbsoluteDocOutsideProject 无关。
   *    progressPath 的正文每轮被 readDoc 读进模型上下文，指到 <stateDir>/secrets.json
   *    或 ~/.ssh/id_rsa 就是「凭据直接进上下文」。这不是产品策略问题，没有放行开关。
   * ② 项目目录之外、但不在凭据区 → 由 allowAbsoluteDocOutsideProject 决定：
   *    非 false（默认）= 按绝对只读处理只给 warning；显式 false = 报 error 拒绝。
   *    默认保持 true 是**兼容性决定**：真机上确实存在跨仓引用的既有任务
   *    （2026-12-02 实测 5 处，其中 3 处是 progressPath），默认收紧会让它们直接失效。
   *    想收紧的部署把该键设成 false 即可。 */
  const boundaryOpts = { stateDir: globalCfg.stateDir, secretsFile: globalCfg.secretsFile, projectDir }
  for (const p of [docs.solutionPath, docs.progressPath, ...docs.referencePaths].filter(Boolean)) {
    const zone = forbiddenDocReason(p, boundaryOpts)
    if (zone) {
      errors.push(`文档路径落在${zone}内，拒绝绑定: ${p}`)
      continue
    }
    if (!isInside(p, path.resolve(projectDir))) {
      if (globalCfg.allowAbsoluteDocOutsideProject === false) {
        errors.push(`文档在项目目录之外，当前配置不允许绑定项目外绝对路径: ${p}`)
      } else {
        warnings.push(`文档在项目目录之外（已按绝对只读处理）: ${p}`)
      }
    }
  }
  // 可选的双系统并行保护：默认关闭，不拦截。
  if (entryCfg.safety?.legacyWatcherGuard) {
    for (const legacy of entryCfg.safety.legacyDocPaths || []) {
      if (isInside(docs.progressPath, legacy) || path.resolve(legacy) === docs.progressPath) {
        errors.push(`legacyWatcherGuard: 进度文档落在 legacy 监控路径下，可能双重派发: ${legacy}`)
      }
    }
  }
  return { ok: errors.length === 0, errors, warnings, documents: docs }
}

export function entryStateDir(cfg, entryId) {
  return path.resolve(cfg.stateDir, 'entries', String(entryId))
}
