/**
 * state.js — 通用 JSON 原子存储 + 每项目条目独立运行态。
 *
 * v0.4：不再用一张全局 tasks.json，改成
 *   ~/.dsh/state/dsh-task-pilot/registry.json          全局注册表
 *   ~/.dsh/state/dsh-task-pilot/secrets.json           凭据（只读脱敏回显）
 *   ~/.dsh/state/dsh-task-pilot/entries/<id>/runtime.json  每条链独立水位/轮次/门禁
 *
 * 所有写：tmp → rename，rename 前复制 .bak；坏文件留 .corrupt-* 后从 .bak 恢复。
 */
import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { entryStateDir } from './config.js'
import { renameWithRetry } from './pure/fs-retry.js'

export const SCHEMA_VERSION = 2

export function md5(text) { return createHash('md5').update(String(text || '')).digest('hex') }
export function newEntryId() { return 'p-' + randomUUID().slice(0, 8) }
export function iso(clock = Date.now) { return new Date(Number(clock())).toISOString() }

/**
 * 通用 JSON 存储。emptyFactory() 给出空表；串行化所有写，避免并发覆盖。
 */
export function createJsonStore(filePath, emptyFactory, { clock = Date.now, log = () => {} } = {}) {
  const file = path.resolve(filePath)
  const bak = file + '.bak'
  let state = null
  let writeChain = Promise.resolve()

  /**
   * v0.4.87（批次 D2 · 严格容错解析，计划 14 §3-D2）：
   *  - 顶层非对象：只描述**类型**，不回显内容（旧实现 String(error.message) 会把
   *    损坏文件的片段/凭据等原文泄进运行日志）；
   *  - 标量域（null/string/number/boolean）用 typeof 描述；对象/数组用
   *    Object.prototype.toString.call 取 [object Object]/[object Array] —— 绝不调
   *    value.toString()，防 `{"toString":null}` 这类畸形对象把解析流程掀翻；
   *  - JSON.parse 自身的语法错误信息先经 sanitizeParseError() 收敛为「语法错误 + 位置」，
   *    不回显原文 token；损坏 → .corrupt-* + .bak 恢复路径完全不变（4.82 既有断言）。
   */
  function describeType(value) {
    if (value === null) return 'null'
    if (Array.isArray(value)) return 'array'
    const t = typeof value
    if (t === 'object') return 'object'
    return t // string / number / boolean / undefined / bigint / symbol / function
  }

  function sanitizeParseError(error) {
    // JSON.parse 的 message 常含原文片段（如 "Unexpected token 's'…"），只保留位置类信息。
    const raw = String(error && error.message || error)
    const pos = raw.match(/position\s+(\d+)/i)
    return pos ? `JSON 语法错误（position ${pos[1]}）` : 'JSON 语法错误'
  }

  function parse(text) {
    let obj
    try {
      obj = JSON.parse(text)
    } catch (error) {
      throw new Error(sanitizeParseError(error))
    }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
      // 只描述类型，不回显内容；对 toString:null 的畸形对象零调用（describeType 用 typeof）。
      throw new Error(`顶层必须是对象，实际为 ${describeType(obj)}`)
    }
    return obj
  }

  function load() {
    if (state) return state
    fs.mkdirSync(path.dirname(file), { recursive: true })
    try {
      const text = fs.readFileSync(file, 'utf8')
      state = parse(text)
    } catch (error) {
      if (!fs.existsSync(file)) {
        state = emptyFactory()
      } else {
        const corrupt = `${file}.corrupt-${Date.now()}`
        try { fs.copyFileSync(file, corrupt) } catch {}
        try { state = parse(fs.readFileSync(bak, 'utf8')) } catch { state = emptyFactory() }
        // v0.4.87（D2）：损坏诊断只留「已收敛的原因」，且用 typeof 防护 toString:null 畸形对象
        const reason = error && typeof error.message === 'string' ? error.message : sanitizeParseError(error)
        state.lastRecovery = { at: iso(clock), reason, corruptFile: corrupt }
        log(`[state] ${path.basename(file)} 损坏，已从备份恢复`)
      }
    }
    return state
  }

  /**
   * v0.4.87（批次 D1 · 原子写 + fsync，计划 14 §3-D1）：
   * `openSync('wx') → writeSync → fsyncSync → closeSync → renameSync`。
   *  - 'wx' 独占创建：并发写者不会互踩同一个 tmp（旧 writeFileSync 会覆盖半截）；
   *  - fsyncSync(fd)：数据真正落盘后才 close/rename，断电/崩溃不留「长度对但内容旧」的文件
   *    （旧实现只依赖 OS 回写，rename 仍可能先把空/半截 tmp 换成正式文件）；
   *  - .bak 保留（既有 4.82 往返断言依赖它）；rename 前复制，失败不阻断主写；
   *  - 异常路径：try/finally 关闭 fd、删除残留 tmp（绝不把半截文件留在目录里），
   *    异常如实抛给本轮调用方（update 的 writeChain catch 复位语义不变）。
   */
  function save() {
    const s = load()
    s.updatedAt = iso(clock)
    const text = JSON.stringify(s, null, 2)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const tmp = `${file}.tmp-${process.pid}`
    let fd = null
    let renamed = false
    try {
      try {
        fd = fs.openSync(tmp, 'wx')
      } catch (e) {
        // 上一次崩溃残留的 tmp：清掉再独占创建一次（等价旧 writeFileSync 的覆盖语义，
        // 但清的是明确的陈旧文件，不覆盖并发写者的活文件——并发由 'wx' 兜底）。
        if (e && e.code === 'EEXIST') {
          try { fs.unlinkSync(tmp) } catch {}
          fd = fs.openSync(tmp, 'wx')
        } else throw e
      }
      const buf = Buffer.from(text, 'utf8')
      let off = 0
      while (off < buf.length) off += fs.writeSync(fd, buf, off, buf.length - off)
      fs.fsyncSync(fd)
      fs.closeSync(fd)
      fd = null
      if (fs.existsSync(file)) { try { fs.copyFileSync(file, bak) } catch {} }
      // v0.4.93（T-05）：杀毒/索引服务短暂占用目标文件时 EPERM/EBUSY/EACCES 重试（同步等待逐次翻倍）。
      renameWithRetry(tmp, file)
      renamed = true
    } finally {
      if (fd !== null) { try { fs.closeSync(fd) } catch {} }
      if (!renamed) { try { fs.unlinkSync(tmp) } catch {} }
    }
    return s
  }

  function update(mutator) {
    const run = writeChain.then(() => {
      const s = load()
      const result = mutator(s)
      save()
      return result
    })
    /* v0.4.79c（缺陷修复）：mutator（或 save）抛错会把 writeChain 变成 rejected promise——
     * 旧实现后续所有 update 直接链在 rejection 后面，回调永不执行 → **整个 store 的写
     * 被永久毒化**（第一个异常后所有写静默失败）。捕获本轮异常把链复位为可继续状态，
     * 异常本身仍如实抛给本轮调用方（run 保持 rejected，调用方正常感知失败）。 */
    writeChain = run.catch(() => {})
    return run
  }

  return { load, save, update, filePath: file, bakPath: bak }
}

export function emptyRuntime(entryId, sessionId = '') {
  return {
    schemaVersion: SCHEMA_VERSION,
    entryId: String(entryId),
    sessionId: String(sessionId || ''),
    parentSessionId: '',
    sessionHistory: [],
    phase: 'idle',                 // idle | execution_injected | waiting_human | done | stopped | failed
    // v0.4.12 运行开关（对齐 Python 版 start/pause/resume/stop 四态机）：
    //   stopped → start → running → pause → paused → resume → running
    //   running/paused → stop → stopped
    // phase 是「这一轮的进度」，runStatus 是「这条链是否被放行派发」。
    runStatus: 'stopped',          // stopped | running | paused
    runStatusChangedAt: '',
    runStatusNote: '',
    /* v0.4.37（用户第 22 轮反馈①「点暂停后只停后续派发，纠偏和代答应继续」）：
     * 「暂停」过去只有一个 paused 值，人工暂停与自动暂停（转人工/阻塞点/注入风暴/重启/
     * 人工缺席）混在同一个状态里，于是「暂停」把审批代答一起关掉了——在飞的那一轮若正好
     * 需要授权，就卡在人工弹窗上。现在显式区分暂停来源：
     *   ''       = 未暂停（running / stopped / 从未暂停）
     *   'manual' = 人工点「暂停」：**只冻结后续派发**；轮末纠偏、计划校准继续正常工作，
     *              审批代答只做到正在跑的那一轮结束（T-89，见 pauseDrainRound）。
     *   'auto'   = 插件自动暂停（转人工 / 阻塞点 / 注入风暴 / 重启 / 人工缺席）：
     *              语义是「当前没有该继续的活」，代答一并交还人工（保持原有 fail-safe）。
     * 代答只看这个字段决定 paused 时是否接管（autogate.lifecycleOf）；派发侧不变，
     * 仍然 paused 一律不派发（guard.check 不看 pauseKind）。 */
    pauseKind: '',                 // '' | 'manual' | 'auto'
    pauseKindChangedAt: '',
    pauseDrainRound: 0,            // T-89：人工暂停时代答还要做完的那一轮；0 = 没有，代答交还 DSH
    collabToken: false,            // 串行协同：本方是否持有令牌
    collabTokenChangedAt: '',
    collabHandoffAt: '',
    // v0.4.12 协同（插件独占写协同文档）：
    collabDocHash: '',             // 协同文档基线 hash（每次「开始」只读建基线）
    collabDocBaselineAt: '',       // 建基线时间
    collabSeq: 0,                  // 协同需求编号计数器（单调递增，不重复）
    collabPendingRead: false,      // 结束扫描发现协同文档有更新 → 下轮末尾补「阅读协同条款」指示
    collabPendingReadAt: '',
    collabLastSyncAt: '',          // 上次搬运【协同】段的时间
    collabLastScanHash: '',        // 上次结束扫描时的协同文档 hash
    collabWriteOwner: '',          // 写锁持有者（entryId）；空 = 空闲
    // v0.4.12 任务模型记录（只读识别，人工切换模型后自动跟随）
    lastModel: null,
    modelHistory: [],
    round: 0, index: 0, sessionRound: 0,
    contentHash: '', contentLength: 0,
    prefixFingerprint: '', needsRebind: false,
    pendingPrompt: '', pendingPhase: '', pendingNote: '',
    pendingWaterline: null,
    lastInjectedAt: '', lastTurnEndAt: '', lastTurnEndKind: '', lastHostStatus: '',
    lastInjectedSha: '', lastError: '', lastNote: '',
    emptyRounds: 0, stuckCount: 0, lastProblemKey: '', injectFailures: 0,
    supplements: [], humanRequestsNotified: [], notifyHistory: [],
    // v0.4.36 计划校准（低频会话外补全）：独立 inFlight / 独立 pending，不与纠偏互相覆盖。
    planCalibrationInFlight: '', pendingPlanCalibration: '',
    parallelAssistItems: [], nextSuggestion: '',
    humanSince: '', humanRequest: null, doneAt: '', doneRound: null,
    /* v0.4.95（用户 2026-11-16 需求②「token 汇总要全周期」）：监督模型（代答复审/纠偏/
     * 计划校准）用量累计——随每次 model-usage 事件落 runtime 并持久化，是**权威全周期口径**，
     * 不受日志 5MB 轮转影响（旧口径只聚合日志尾部 512KB，轮转历史全丢）。
     * 三处累计点：autogate（gate-review）、engine 纠偏（correction）、engine 校准
     * （plan-calibration，此前从未发 model-usage 事件、一直漏计，本次一并修复）。
     * 旧档由 migrated() 按 base 键自动补齐。 */
    usageTotals: { calls: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 },
    gateApprovals: [],
    humanPauseCount: 0,           // v0.4.19q：人工等待自动暂停的 tick 观察计数（恢复/介入时清零）
    dryRunLog: [], wakeHistory: [],
    lastStallNoticeAt: '',
    createdAt: iso(),
  }
}

/** 每条链一个 runtime.json，互不覆盖（同目录多条目并行的基础）。 */
export function createRuntimeStore(cfg, entryId, { clock = Date.now, log = () => {} } = {}) {
  const dir = entryStateDir(cfg, entryId)
  const store = createJsonStore(path.join(dir, 'runtime.json'), () => emptyRuntime(entryId), { clock, log })
  /**
   * v0.4.12 迁移：旧 runtime.json 没有 runStatus / collabToken / lastModel 等字段。
   * 直接用空模板补齐缺失键（只补不覆盖），避免界面读到 undefined 而显示空白。
   * 不在这里落盘——等下一次 persist 自然写入，避免只读接口产生写副作用。
   */
  const rawLoad = store.load
  const migrated = () => {
    const r = rawLoad()
    const base = emptyRuntime(entryId, r.sessionId)
    for (const k of Object.keys(base)) {
      if (r[k] === undefined) r[k] = base[k]
    }
    /* v0.4.37（用户第 22 轮反馈①）一次性迁移：升级前就已暂停的条目没有 pauseKind。
     * 若一律补 ''（保守=交还代答），用户升级后会看到「我明明只是点了暂停，代答却停了」，
     * 与本次修复的意图相反；但也不能一律补 'manual'（会把「转人工/阻塞点」这类
     * 必须交还人工的自动暂停错当成人工暂停，代答在等待人工期间继续乱答）。
     * 因此按**旧版唯一可区分的证据**——runStatusNote 文案——反推来源：
     *   旧版人工暂停的文案是「已暂停：停止新扫描与派发（…待派发指令原样保留）」；
     *   旧版自动暂停的文案分别以「重启后已自动暂停」「连续 N 次注入失败已自动暂停」
     *   「等待人工协助：已自动暂停」「检测到「## 阻塞点」…已自动暂停」开头。
     * 认不出的（空/自定义）保持 ''，仍按保守语义交还人工——宁可少代答，不可错代答。
     * 只写内存、不落盘（沿用本函数的「只读接口不产生写副作用」约定），下次 persist 自然写入。 */
    if (r.runStatus === 'paused' && !r.pauseKind) {
      const note = String(r.runStatusNote || '')
      // 先判「自动暂停」（含「已自动暂停」「任务自动暂停」两种措辞），再判人工暂停：
      // 这样即使将来某条自动暂停文案也以「已暂停…」开头，仍会被正确归到 auto，
      // 不会误让等待人工期间继续代答。人工暂停文案两代都以「已暂停」开头（旧版带冒号、新版接「后续派发」）。
      if (/自动暂停/.test(note)) r.pauseKind = 'auto'
      else if (/^已暂停/.test(note)) r.pauseKind = 'manual'
    }
    /* v0.4.95：usageTotals 深补齐——上面对象键是浅拷贝（r[k]===undefined 才补），
     * 旧档若已存 usageTotals 但缺内部键（手工编辑/半写坏），逐键补默认值防 NaN 累加。 */
    if (r.usageTotals && typeof r.usageTotals === 'object') {
      for (const k of ['calls', 'inputTokens', 'outputTokens', 'cacheReadTokens']) {
        if (typeof r.usageTotals[k] !== 'number' || !Number.isFinite(r.usageTotals[k])) r.usageTotals[k] = 0
      }
    }
    return r
  }
  return { ...store, load: migrated, runtimeFile: store.filePath, dir }
}

/** 兼容旧调用方（离线自测/工具）：保留导出名。 */
export function createStateStore(cfg, clock = Date.now) {
  return createJsonStore(path.resolve(cfg.stateDir, 'tasks.json'), () => ({ schemaVersion: SCHEMA_VERSION, tasks: {} }), { clock })
}
