/**
 * host.js — DSH 宿主接口唯一适配层（离线可 mock）。
 *
 * 一手实证（宿主 0.2.1-rc.5，app.asar 内源码）：
 *  - ctx.agents.create/resume/get/list；agent.followup(UserMessage) 追加一轮
 *  - ctx.on('session/event', (session,event)=>…, {global:true})；turn/end 的
 *    data = { turn, reason: { kind } }
 *  - ctx.llm.listProviders() -> [{id,name}]；await listModels(provider.id) -> [{id,name}]
 *  - ctx.llm.stream({provider, model, system, messages:[{role:'user',
 *    content:[{type:'text',text}]}], temperature, signal}) -> async iterable，
 *    chunk.type==='text-delta' 取 chunk.text，'finish' 看 reason.kind
 *    （dsh-experimental-auto-review/lib/index.js:397-412、translator:214-250）
 *  - ctx.directoryPicker.capability() -> {kind:'native', pick(signal)} 或
 *    {kind:'browse', list, createDirectory}（dsh-host-directory-picker-native/lib/index.js）
 *  - ctx.inject(['webServer'], cb) 是可选注入，服务缺席不会挂起插件
 *    （cordis: inject(inject, callback) → this.plugin({inject, apply: callback})）
 */
import { randomUUID } from 'node:crypto'
import { createHostModel } from './host-model.js' // T-79 任务模型备选：选模型、读上次请求的模型
import { pickWorkspace } from './pure/project-dir.js'

export const COMPLETED_KINDS = new Set(['completed'])
export const ABNORMAL_KINDS = new Set(['blocked', 'max-tokens', 'error', 'aborted', 'interrupted'])

/**
 * v0.4.99（docs/19 T-58 要求 2）：上游「上下文过大」的判据——只看错误文案。
 * 命中：413 / egress_window / context length|window / prompt is too long / maximum context / too many tokens。
 * 不命中：429 限流、402 欠费等——那些换会话救不了，反而丢掉现场。
 */
const CONTEXT_OVERFLOW_RE = /\b413\b|egress_window|context[ _-]?(length|window)|prompt is too long|maximum context|too many tokens/i
export function isContextOverflow(reasonText) {
  const text = String(reasonText || '')
  return text ? CONTEXT_OVERFLOW_RE.test(text) : false
}

export function service(ctx, name) {
  if (!ctx) return undefined
  try {
    if (typeof ctx.get === 'function') {
      const viaGet = ctx.get(name)
      if (viaGet) return viaGet
    }
  } catch {}
  try { return ctx[name] } catch { return undefined }
}

/**
 * v0.4.82（批次 A · producer-owned source kind，计划 14 §3-A）：
 * 注入消息不再冒充真人 —— 默认 owned 态打 `source:{kind:'task-pilot', form:'dispatch', summary}`，
 * legacy 态保持宿主 0.2.1-rc.5 的 `{kind:'user'}`（一键回退开关，见 config.js sourceKindMode）。
 *
 * 一手实证（tools/asar-inspect.js，2026-11-14）：
 *  - dsh-agent-loop/lib/index.js:570 `followup()` 对 source 零校验 → owned kind 不会被宿主拒绝；
 *  - MessageSourceMap（typert.host.js:549）已有 webhook 等插件自有 kind，
 *    其形状 `{kind:'webhook', …, form:'notice', summary}` 是本结构的原型；
 *  - kind==='user' 的既有语义（lastPromptAt / steering 分类 / firstClaimedHuman）正是要摘掉的「冒充真人」；
 *  - 计费只看 text 内容，source 元数据不进模型输入计费。
 * 摘要取正文首行/前 80 字符（按 code point 截断，防 surrogate 破损），换行压空格。
 */
const PILOT_SOURCE_KIND = 'task-pilot'

export function pilotSourceSummary(text, max = 80) {
  const flat = String(text || '').split(/\r?\n/, 1)[0].replace(/\s+/g, ' ').trim()
  if (!flat) return '(空注入)'
  return [...flat].length > max ? [...flat].slice(0, max).join('') + '…' : flat
}

/** @param {{sourceKindMode?: 'owned'|'legacy'}} [opts] */
export function userMessage(text, opts = {}) {
  const owned = String(opts.sourceKindMode || 'owned') !== 'legacy'
  const source = owned
    ? { kind: PILOT_SOURCE_KIND, form: 'dispatch', summary: pilotSourceSummary(text) }
    : { kind: 'user' }
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source,
  }
}

/**
 * v0.4.93（T-34）：判断一条 inbox 消息是不是插件自己派发的。
 *  - source.kind === 'task-pilot'（owned 模式，v0.4.89 起默认）→ 是自己；
 *  - legacy 模式下 source 是 { kind: 'user' }，只能靠「最近发出过的 message.id」认。
 * @param {object} message 宿主 agent/inbox/inserted 事件里的 message
 * @param {Set<string>|Map<string,any>} recentIds 最近 followup 发出的 message.id
 */
export function isPilotMessage(message, recentIds) {
  if (!message || typeof message !== 'object') return false
  const kind = message.source && message.source.kind
  if (kind === PILOT_SOURCE_KIND) return true
  const id = String(message.id || '')
  if (!id) return false
  try {
    if (recentIds && typeof recentIds.has === 'function') return recentIds.has(id)
  } catch {}
  return false
}

export function createHostAdapter(ctx, log = () => {}) {
  const optional = { llm: null, directoryPicker: null, webServer: null, userQuestions: null }

  /* v0.4.93（T-34）：最近 followup 发出的 message.id（最多 50 个）。
   * legacy 模式下消息 source 是 { kind: 'user' }，宿主事件里认不出是谁发的，
   * 只能靠这份集合判断「是不是我刚发的那条」，避免把插件自己的派发记成人工排队。 */
  const recentSentIds = new Set()
  const rememberSent = (id) => {
    const key = String(id || '')
    if (!key) return
    recentSentIds.add(key)
    while (recentSentIds.size > 50) {
      const first = recentSentIds.values().next().value
      recentSentIds.delete(first)
    }
  }
  const isOwnMessage = (m) => isPilotMessage(m, recentSentIds)

  function agents() { return service(ctx, 'agents') }

  function getAgent(sessionId) {
    const a = agents()
    if (!a || typeof a.get !== 'function') return undefined
    try { return a.get(sessionId) } catch (error) {
      log(`[host] agents.get 抛错: ${String(error && error.message || error)}`)
      return undefined
    }
  }
  const { selectModel, lastRequestModelOf } = createHostModel(getAgent)

  function statusOf(sessionId) {
    const agent = getAgent(sessionId)
    return agent ? agent.status : undefined
  }

  /**
   * v0.4.19（用户需求2/3）：只读探测「本会话存在排队的人工指令」。
   *
   * 用户原话两点：
   *   (2) 若有「待发送的人工指令 / 排队任务」，自动派发要等这类指令的任务完成后再派发；
   *   (3) 最好能获取排队任务的信息，有排队任务就只记录不派发。
   *
   * 一手实证（app.asar / dsh-agent-loop/lib/index.js + dsh-agent README）：
   *  Agent 句柄暴露 agent.inbox（结构接口 Inbox），其中：
   *   - inbox.hasPending  —— next-turn 或 next-step 任一非空即为 true
   *   - inbox.nextStep    —— 等候「下一步边界」的人工/编排输入（steer/inject 写入）
   *   - inbox.nextTurn    —— 等候「下一轮」的普通 followup 输入
   *  followup() 入 next-turn；steer()/inject() 入 next-step。两者都算「排队任务」。
   *
   * 语义：只要本会话还有未消费的人工/编排排队输入，插件就**只记录不派发**，
   * 让 DSH 原生队列先把那条指令的任务跑完，再恢复自动派发（避免抢跑、覆盖用户意图）。
   *
   * 只读、可降级：宿主句柄未暴露 inbox（旧版/不同实现）时返回 {ok:false}，
   * 调用方据此「未知 → 按原逻辑放行」，绝不因探测失败而阻断主循环。
   * 绝不调用 clear()/splice()/remove()，绝不改动用户排队内容。
   */
  function hasQueuedInput(sessionId) {
    const agent = getAgent(sessionId)
    if (!agent) return { ok: false, hasPending: false, count: 0, reason: 'session not live' }
    try {
      const inbox = agent.inbox
      if (!inbox) return { ok: false, hasPending: false, count: 0, reason: 'agent.inbox 未暴露' }
      // S-2：插件自己 steer/followup 进去、还在等边界的即时提醒不算「人工排队」（否则会误挂起派发、误报排队）。
      const stepArr = Array.isArray(inbox.nextStep) ? inbox.nextStep : null
      const turnArr = Array.isArray(inbox.nextTurn) ? inbox.nextTurn : null
      const ownStep = stepArr ? stepArr.filter((m) => isOwnMessage(m)).length : 0
      /* 2026-12-01（独立审计 B5）：nextTurn 此前无条件全算「人工排队」——
       * 但 legacy source 模式下插件自己的 followup 也进 nextTurn，注入后、agent 消费前的
       * tick 会误置 queueHeld，挡住自动派发（真机 7 次 queue-hold 的假阳性来源）。
       * 与 nextStep 同口径过滤掉自己的消息。 */
      const ownTurn = turnArr ? turnArr.filter((m) => isOwnMessage(m)).length : 0
      // 优先用原生 hasPending（统计 next-turn + next-step）。
      if (typeof inbox.hasPending === 'boolean') {
        const count = (stepArr ? stepArr.length - ownStep : 0) + (turnArr ? turnArr.length - ownTurn : 0)
        const onlyOwn = count === 0
        return { ok: true, hasPending: Boolean(inbox.hasPending) && !onlyOwn, count, source: 'inbox.hasPending' }
      }
      // 退化：手动统计两个 pending 列表（都过滤自己的消息）。
      const nextStep = stepArr ? stepArr.filter((m) => !isOwnMessage(m)) : []
      const nextTurn = turnArr ? turnArr.filter((m) => !isOwnMessage(m)) : []
      return { ok: true, hasPending: nextStep.length > 0 || nextTurn.length > 0, count: nextStep.length + nextTurn.length, source: 'inbox.next*' }
    } catch (error) {
      return { ok: false, hasPending: false, count: 0, reason: `探测抛错: ${String(error && error.message || error)}` }
    }
  }

  /**
   * v0.4.15（用户需求1/3）：读取「本会话已设置的任务名称」，作为**团队身份**。
   *
   * 用户原话：「每个会话已经设置了任务名称，那么就用任务名称作为团队身份」
   *        「固定指令中要描述说明当前对话和任务是哪个团队，确认身份是否也很重要」
   *
   * 宿主没有统一约定这个字段名，所以按常见路径逐个探测，第一个非空即用：
   *   agent.title / agent.name / agent.label
   *   agent.session.title / .name / .label
   *   agent.session.header.title / .name
   *   agent.session.meta.title / .name
   *   agent.meta.title / agent.options.title
   *   agent.session.requestHeader().title
   * 全部拿不到 → {ok:false}，由调用方退回条目 displayName。
   *
   * 只读，绝不写会话状态。
   */
  function titleOf(sessionId) {
    const agent = getAgent(sessionId)
    if (!agent) return { ok: false, title: '', source: '', reason: 'session not live' }
    const pick = (v) => (typeof v === 'string' && v.trim() ? v.trim() : '')
    const candidates = [
      ['agent.title', () => pick(agent.title)],
      ['agent.name', () => pick(agent.name)],
      ['agent.label', () => pick(agent.label)],
      ['agent.session.title', () => pick(agent.session?.title)],
      ['agent.session.name', () => pick(agent.session?.name)],
      ['agent.session.label', () => pick(agent.session?.label)],
      ['agent.session.header.title', () => pick(agent.session?.header?.title)],
      ['agent.session.header.name', () => pick(agent.session?.header?.name)],
      ['agent.session.meta.title', () => pick(agent.session?.meta?.title)],
      ['agent.session.meta.name', () => pick(agent.session?.meta?.name)],
      ['agent.meta.title', () => pick(agent.meta?.title)],
      ['agent.options.title', () => pick(agent.options?.title)],
      ['requestHeader.title', () => {
        const hdr = typeof agent.session?.requestHeader === 'function' ? agent.session.requestHeader() : null
        return pick(hdr?.title || hdr?.name)
      }],
    ]
    for (const [source, get] of candidates) {
      try {
        const title = get()
        if (title) return { ok: true, title, source }
      } catch {}
    }
    return { ok: false, title: '', source: '', reason: '宿主未暴露会话标题字段' }
  }

  /**
   * v0.4.12 当前会话模型（对应「任务模型应为灰色、自动识别工作区人工选择的模型」）：
   * 多路径兜底读取，任一可用即可，全部失败返回 {ok:false} 由界面显示「未知」：
   *  1. agent.model.current()           —— AgentModel 投影（含 lastUsed/pending/next）
   *  2. agent.session.requestHeader().config —— {provider, model, reasoningEffort}
   *  3. agent.options / agent.model（字符串或对象）
   * 只读，不写任何会话状态，绝不改动用户选择的模型。
   *
   * v0.4.93（T-17）：这些字段**都不是 DSH 的公开契约**，属于「按现有实现探测」。
   * DSH 升级后可能全部取不到 → 永远返回 ok:false，而引擎那边只是不再记录任务模型，
   * 「依赖它的功能静默失效」：面板上模型显示「未知」、模型切换检测（model-detected 日志）
   * 与 taskFallback 的模型来源都跟着哑掉，用户没有任何线索。
   * 所以：全部探测失败**且会话在线**时，按会话每小时最多记一条诊断日志（见 noteModelMiss）。
   */
  /* 模型识别失败的日志节流表：sessionId → 上次记录时间（毫秒）。每小时最多一条，
   * 避免 status() 被面板轮询时每秒刷一行。 */
  const modelMissLoggedAt = new Map()
  const MODEL_MISS_LOG_INTERVAL_MS = 60 * 60 * 1000

  function noteModelMiss(sessionId, detail = '') {
    const key = String(sessionId || '')
    const now = Date.now()
    const last = modelMissLoggedAt.get(key) || 0
    if (now - last < MODEL_MISS_LOG_INTERVAL_MS) return
    modelMissLoggedAt.set(key, now)
    try {
      log(`[host] 无法识别会话模型（DSH 版本可能变化）session=${key || '(unknown)'}${detail ? `：${detail}` : ''}`)
    } catch {}
  }

  function modelOf(sessionId) {
    const agent = getAgent(sessionId)
    if (!agent) return { ok: false, reason: 'session not live' }
    const out = { ok: false, provider: '', model: '', reasoningEffort: '', source: '' }
    const take = (provider, model, effort, source) => {
      if (!out.ok && (provider || model)) {
        out.ok = true
        out.provider = String(provider || '')
        out.model = String(model || '')
        out.reasoningEffort = String(effort || '')
        out.source = source
      }
    }
    try {
      const m = typeof agent.model === 'function' ? agent.model() : agent.model
      // T-79：真机的 agent.model 是 { current(), select() }，current() 是待生效的选择（没有就是上次用的），换了备选要立刻读到
      if (m && typeof m === 'object' && typeof m.current === 'function') {
        const cur = m.current()
        if (cur && typeof cur === 'object') take(cur.provider, cur.model, cur.reasoningEffort, 'model.current')
      }
      if (m && typeof m === 'object') {
        const used = m.lastUsed || m.current || m.pending || m.next || null
        if (used && typeof used === 'object') take(used.provider, used.model, used.reasoningEffort, 'model.current')
        else if (typeof used === 'string') take('', used, '', 'model.current')
        if (m.provider || m.model) take(m.provider, m.model, m.reasoningEffort, 'model')
      } else if (typeof m === 'string' && m) {
        take('', m, '', 'model')
      }
    } catch (error) { out.error = String(error && error.message || error) }
    try {
      const hdr = typeof agent.session?.requestHeader === 'function' ? agent.session.requestHeader() : null
      const c = hdr && hdr.config
      if (c) take(c.provider, c.model, c.reasoningEffort, 'requestHeader.config')
    } catch {}
    try {
      const o = agent.options || agent.session?.options
      if (o) take(o.provider, o.model, o.reasoningEffort, 'options')
    } catch {}
    /* T-17：会话在线却一个形态都没取到 → 打一条节流诊断日志。
     * 会话不在线（getAgent 返回空）不算异常，上面已提前返回，不记。 */
    if (!out.ok) {
      noteModelMiss(sessionId, [
        out.error ? `model() 抛错 ${out.error}` : '',
        agent.model === undefined ? 'agent.model 缺失' : '',
        !agent.options && !agent.session?.options ? 'options 缺失' : '',
        typeof agent.session?.requestHeader !== 'function' ? 'requestHeader 不是函数' : '',
      ].filter(Boolean).join('；'))
    }
    return out
  }

  /** v0.4.93（T-17）：供单测/诊断读取节流状态（只读，不改变行为）。 */
  function modelMissDiagnostics() {
    return { logged: modelMissLoggedAt.size, intervalMs: MODEL_MISS_LOG_INTERVAL_MS }
  }

  /** S-2：会话正在跑时插一条提醒。宿主 agent.steer 把消息放进 next-step 队列，当前这一步跑完模型就读到，模型正要收尾
   *  也会再走一步（dsh-agent-loop/lib/index.js:573、790-798，2026-11-19 核实）。不回退到 followup：那是「下一轮」语义。 */
  function steer(sessionId, text, opts = {}) {
    const agent = getAgent(sessionId)
    if (!agent) return { ok: false, reason: 'session not live' }
    if (typeof agent.steer !== 'function') return { ok: false, reason: 'agent.steer 未提供' }
    const message = userMessage(text, opts)
    try { rememberSent(message.id) } catch {}
    try { agent.steer(message); return { ok: true, via: 'steer', messageId: message.id } } catch (error) {
      return { ok: false, reason: `throw: ${String(error && error.message || error)}` }
    }
  }

  /** 只追加一条 user 消息，不重建 messages 数组。sourceKindMode 由装配层传入（批次 A 回退开关）。 */
  function followup(sessionId, text, opts = {}) {
    const agent = getAgent(sessionId)
    if (!agent) return { ok: false, reason: 'session not live' }
    const message = userMessage(text, opts)
    // v0.4.93（T-34）：发出前记下 id，供 isOwnMessage 认「自己刚发的那条」（legacy source 模式靠它）。
    try { rememberSent(message.id) } catch {}
    try {
      if (typeof agent.followup === 'function') { agent.followup(message); return { ok: true, via: 'followup' } }
      if (typeof agent.steer === 'function') { agent.steer(message); return { ok: true, via: 'steer' } }
      const inbox = agent.inbox || (agent.session && agent.session.inbox)
      if (inbox && typeof inbox.append === 'function') { inbox.append('next-turn', message); return { ok: true, via: 'inbox.append' } }
      return { ok: false, reason: 'no followup/steer/inbox on agent' }
    } catch (error) {
      return { ok: false, reason: `throw: ${String(error && error.message || error)}` }
    }
  }

  /**
   * 新建会话。一手实证（app.asar / dsh-agent/lib/types + dsh-tool-cordis api-catalog）：
   *   CreateAgentOptions = { sessionId(必填), meta?:{cwd?,parentSession?}, agentOptions?:AgentOptions,
   *                          signal?, setup?, seed?, inheritedEventCount? }
   *   AgentOptions = { provider?, model?, reasoningEffort?, maxTokens? }
   *   AgentHandle = { agent, dispose() } —— 没有 sessionId 字段！
   * v0.4.1 修正：此前调用 create({}) 未传 sessionId，真机报
   *   `agent id "undefined" does not match session id "session-2"`；
   *   且试图从 handle.sessionId 取 ID，必然取不到。现在自己生成并直接返回该 ID。
   */
  async function createSession({ sessionId = '', agentOptions, meta } = {}) {
    const a = agents()
    if (!a || typeof a.create !== 'function') return { ok: false, reason: 'ctx.agents.create 不可用' }
    const sid = String(sessionId || '').trim() || `pilot-${randomUUID()}`
    const options = { sessionId: sid }
    if (agentOptions && typeof agentOptions === 'object') {
      const ao = {}
      for (const key of ['provider', 'model', 'reasoningEffort', 'maxTokens']) {
        const value = agentOptions[key]
        if (value !== undefined && value !== null && value !== '') ao[key] = value
      }
      if (Object.keys(ao).length) options.agentOptions = ao
    }
    if (meta && typeof meta === 'object') {
      const m = {}
      if (meta.cwd) m.cwd = String(meta.cwd)
      if (meta.parentSession) m.parentSession = String(meta.parentSession)
      if (Object.keys(m).length) options.meta = m
    }
    try {
      const handle = await a.create(options)
      return { ok: true, sessionId: sid, handle, via: 'agents.create', options }
    } catch (error) {
      return { ok: false, sessionId: sid, options, reason: `create throw: ${String(error && error.message || error)}` }
    }
  }

  /**
   * v0.4.19h（用户要求「自动化新建，不是让用户手动 Ctrl+N」）：
   * 通过宿主 sessionController 服务创建一个「普通会话」（GUI 可见对话），
   * 与 v0.4.6 起禁用的无头会话 ctx.agents.create 是两条不同路径，绝不回退到无头。
   *
   * v0.4.19l（用户实测纠偏）：只传 cwd 时宿主**跳过 workspace attach**——会话不进
   * workspace.json 的 sessionIds，GUI 侧栏按工作区分组渲染时**不可见**（用户实证：
   * 列表里找不到编号）。修复：先从 workspaceRegistry 查到 projectDir 对应的 workspaceId，
   * 创建时**显式传 workspaceId**，让宿主走 attachSession 写链路 → 会话立即进 GUI 会话清单。
   *
   * 一手实证（app.asar）：
   *  - dsh-tool-cordis/lib/types/api-catalog.js:2599 将 sessionController 列为宿主服务；
   *  - dsh-api-session-controller/lib/index.js:666 SessionCommands.create：
   *    仅当 request.workspaceId !== undefined 时 workspace=registry.get(...) 并 attachSession；
   *    只传 cwd 时 workspace===undefined → 不 attach（= 不可见的根因）；
   *  - dsh-workspace/lib/index.js attachSession：校验会话 header.cwd 与 workspace.path 一致才收；
   *  - dsh-schedule/lib/index.js:1499-1508 用 ctx.get('sessionController').create 自动化建会话。
   *
   * request: { workspaceId?|cwd?, sessionId?, agentPreset? }；两者互斥（宿主校验）。
   * 返回 { ok, sessionId, via, workspaceId }；服务缺席/抛错一律 { ok:false, reason }，绝不静默降级。
   *
   * T-83（docs/27）：按 cwd 找工作区只认目录完全相同，见 pure/project-dir.js 的 pickWorkspace。
   * 清单读到了但没有这个目录时不建会话（返回 needWorkspace，免得会话落进「未分组」）；清单读不到时照旧只传 cwd。
   */
  async function createGuiSession({ cwd = '', workspaceId = '', sessionId = '', agentPreset = '' } = {}) {
    const controller = service(ctx, 'sessionController')
    if (!controller || typeof controller.create !== 'function') {
      return { ok: false, reason: '宿主未提供 sessionController.create（无法自动新建 GUI 对话）' }
    }
    const request = {}
    // v0.4.19l：优先 workspaceId（GUI 可见的关键）；未显式传则从 workspaceRegistry 按 cwd 解析
    let wsId = String(workspaceId || '').trim()
    if (!wsId && cwd) {
      let list
      try {
        const wreg = service(ctx, 'workspaceRegistry')
        // 宿主内部是同步 list()（dsh-api-session-controller L987 直接 .find）；返回的不是数组按「读不到」处理
        list = wreg && typeof wreg.list === 'function' ? wreg.list() : undefined
      } catch {}
      const picked = pickWorkspace(list, cwd)
      if (picked.needWorkspace) {
        return {
          ok: false, needWorkspace: true, workspaceId: '',
          reason: `「${cwd}」还不是 DSH 的工作区，新建的会话会落在“未分组”。先在 DSH 里把这个文件夹添加为工作区，再新建会话。`,
        }
      }
      wsId = picked.workspaceId || ''
    }
    if (wsId) request.workspaceId = wsId
    else if (cwd) request.cwd = String(cwd)
    if (sessionId) request.sessionId = String(sessionId)
    if (agentPreset) request.agentPreset = String(agentPreset)
    try {
      const created = await controller.create(request)
      const sid = String(created && (created.sessionId || (created.value && created.value.sessionId)) || sessionId || '')
      if (!sid) return { ok: false, reason: `sessionController.create 未返回 sessionId：${JSON.stringify(created || {})}`, workspaceId: wsId }
      return { ok: true, sessionId: sid, via: 'sessionController.create', workspaceId: wsId, created }
    } catch (error) {
      return { ok: false, reason: `sessionController.create throw: ${String(error && error.message || error)}`, workspaceId: wsId }
    }
  }

  /**
   * v0.4.23（用户指令③）：给新建的 GUI 会话设置可读标题「<显示名> · 项目总管」。
   *
   * 一手依据（app.asar）：
   *  - dsh-session-title/lib/index.js: `rename(session, title)`，
   *    内部先 `ctx.sessions.get(session.id) !== session` 校验「必须是活跃会话对象」，
   *    再 append `session/title` 事件；标题持久、可回放，且**绝不进入模型输入**。
   *  - 标题来源三选一、最新者胜：首条用户消息回退 / 提供方生成 / 显式 rename。
   *    这里用显式 rename（source.kind='user'），最稳且不消耗任何模型 token。
   * 失败一律返回 { ok:false, reason }，不影响主流程（标题只是展示）。
   */
  function renameSession(sessionId, title) {
    const sid = String(sessionId || '').trim()
    const text = String(title || '').trim()
    if (!sid) return { ok: false, reason: 'sessionId 为空' }
    if (!text) return { ok: false, reason: 'title 为空' }
    const titleSvc = service(ctx, 'sessionTitle')
    if (!titleSvc || typeof titleSvc.rename !== 'function') {
      return { ok: false, reason: '宿主未提供 sessionTitle.rename' }
    }
    const sessions = service(ctx, 'sessions')
    if (!sessions || typeof sessions.get !== 'function') {
      return { ok: false, reason: '宿主未提供 sessions.get' }
    }
    let session
    try { session = sessions.get(sid) } catch (error) {
      return { ok: false, reason: `sessions.get 抛错: ${String(error && error.message || error)}` }
    }
    if (!session) return { ok: false, reason: '会话不是活跃状态，无法改名' }
    try {
      titleSvc.rename(session, text)
      return { ok: true, title: text }
    } catch (error) {
      return { ok: false, reason: `rename 失败: ${String(error && error.message || error)}` }
    }
  }

  /**
   * DSH 内置提问卡，用作人工通知。不可用时由 notifier 走飞书单通道 + 日志。
   *
   * 宿主契约（dsh-user-questions）：ask({ questions: [{ id, question, header?, options? }], agent? })，
   * 返回的 Promise 要等到有人回答才结束。通知不能等答案（调用方可能拿着会话锁或在巡检里），
   * 所以只等 acceptMs 看宿主是否当场拒绝（如 NO_PROVIDER），之后立即返回。
   * 不传 agent：挂在绑定会话上的待答提问可能干扰该会话的后续派发。
   */
  async function askUser({ header = '', question = '', acceptMs = 1500 } = {}) {
    const q = optional.userQuestions || service(ctx, 'userQuestions')
    if (!q || typeof q.ask !== 'function') return { ok: false, reason: 'ctx.userQuestions 不可用' }
    const text = String(question || '').trim()
    if (!text) return { ok: false, reason: '提问内容为空' }
    const request = {
      questions: [{
        id: 'task-pilot-notice',
        question: text,
        ...(header ? { header: String(header).slice(0, 40) } : {}),
        options: [{ label: '知道了', description: '关闭这条提醒；任务继续还是暂停以插件面板为准。' }],
      }],
    }
    let pending
    try { pending = Promise.resolve(q.ask(request)) } catch (error) {
      return { ok: false, reason: `ask throw: ${String(error && error.message || error)}` }
    }
    const settled = pending.then(
      () => ({ ok: true, answered: true }),
      (error) => ({ ok: false, reason: `ask rejected: ${String(error && error.message || error)}` }),
    )
    let timer = null
    const accepted = new Promise((resolve) => {
      timer = setTimeout(() => resolve({ ok: true, pending: true }), Math.max(0, Number(acceptMs) || 0))
    })
    const result = await Promise.race([settled, accepted])
    clearTimeout(timer)
    return result
  }

  function onSessionEvent(handler) {
    if (!ctx || typeof ctx.on !== 'function') return () => {}
    try {
      const off = ctx.on('session/event', (session, event) => {
        try { handler(session, event) } catch (error) {
          log(`[host] session/event handler 抛错: ${String(error && error.message || error)}`)
        }
      }, { global: true })
      return typeof off === 'function' ? off : () => {}
    } catch (error) {
      log(`[host] 订阅 session/event 失败: ${String(error && error.message || error)}`)
      return () => {}
    }
  }

  /**
   * v0.4.86（批次 C2 · 竞争输入事件化）：订阅 `agent/inbox/inserted { agent, message }`
   * （api-catalog.js:4692；goal-round-driver:249 / dsh-subagent:1868 插件侧订阅先例）。
   * 用户往绑定会话排队输入时**即刻**通知引擎挂起该条目派发——现实现最快也要等下次
   * tick/turn-end 的 hasQueuedInput 轮询才发现（计划 §3-C2 的「用户手敲即刻停」）。
   * global 订阅（每条目独立会话）；宿主事件缺席时返回 no-op off（可降级，沿用
   * hasQueuedInput 轮询护栏）。异常只记日志，绝不影响插入本身。
   */
  function onInboxInserted(handler) {
    if (!ctx || typeof ctx.on !== 'function') return () => {}
    try {
      const off = ctx.on('agent/inbox/inserted', (payload) => {
        try { handler(payload) } catch (error) {
          log(`[host] inbox/inserted handler 抛错: ${String(error && error.message || error)}`)
        }
      }, { global: true })
      return typeof off === 'function' ? off : () => {}
    } catch (error) {
      log(`[host] 订阅 agent/inbox/inserted 失败（降级为轮询护栏）: ${String(error && error.message || error)}`)
      return () => {}
    }
  }

  /**
   * 可选服务注入：每个服务单独挂一个子插件，缺席时只是回调不执行，
   * 不会让整个插件 fiber 挂起（zcode 0.4.4 的踩坑结论）。
   */
  function injectOptional(handlers = {}) {
    if (!ctx || typeof ctx.inject !== 'function') {
      log('[host] ctx.inject 不可用：LLM 目录/目录选择/界面路由降级')
      return { injectAvailable: false }
    }
    const groups = [
      ['llm', (c) => { optional.llm = c.llm || null; try { handlers.onLlm?.(c) } catch (e) { log(`[host] onLlm: ${e.message}`) } }],
      ['directoryPicker', (c) => { optional.directoryPicker = c.directoryPicker || null }],
      ['webServer', (c) => { optional.webServer = c.webServer || null; try { handlers.onWebServer?.(c) } catch (e) { log(`[host] onWebServer: ${e.message}`) } }],
      ['userQuestions', (c) => { optional.userQuestions = c.userQuestions || null }],
    ]
    for (const [name, cb] of groups) {
      try { ctx.inject([name], cb) } catch (error) { log(`[host] 可选注入 ${name} 失败: ${error.message}`) }
    }
    return { injectAvailable: true }
  }

  function llmService() { return optional.llm || service(ctx, 'llm') }

  /** 模型下拉数据：provider [{id,name}]、model [{id,name}]。 */
  async function modelCatalog() {
    const llm = llmService()
    if (!llm || typeof llm.listProviders !== 'function') return { ok: false, reason: 'ctx.llm 不可用', providers: [] }
    try {
      // 宿主实现是同步返回数组，但 listProviders 带 @Remote 装饰器；
      // await 对数组同样成立，避免经 client bridge 时拿到 Promise 导致下拉为空。
      const rawProviders = await llm.listProviders()
      const providers = Array.isArray(rawProviders) ? rawProviders : []
      const groups = []
      for (const p of providers) {
        const id = String(p?.id || p?.provider || '')
        if (!id) continue
        let models = []
        try {
          if (typeof llm.listModels === 'function') {
            const list = await llm.listModels(id)
            models = (Array.isArray(list) ? list : []).map(m => ({
              id: String(m?.id || ''), name: String(m?.name || m?.id || ''),
            })).filter(m => m.id)
          }
        } catch (error) { groups.push({ id, name: String(p?.name || id), models: [], error: String(error.message || error) }); continue }
        groups.push({ id, name: String(p?.name || id), models })
      }
      return { ok: true, providers: groups }
    } catch (error) { return { ok: false, reason: String(error.message || error), providers: [] } }
  }

  /** 会话外补全：不写入任何会话历史，主会话前缀一字不动。
   *
   * v0.4.111（负责人 2026-11-24「在插件中自己做一个 read 工具」「直接做真工具调用」）：
   * 宿主的 `ctx.llm.stream(options)` **接受 `options.tools`**（一手证据见 tools/asar-inspect.js 读
   * dsh-llm/lib/index.js：`resolvedOptions.tools` → `projectToolUpdates` → `dispatch(forAdapter(...))`，
   * 适配器 dsh-llm-pi-ai 的 `toolsOf(options)` 再转成 `{ name, description, parameters }`）。
   * 模型发起工具调用时，流里回来的是 `{ type: 'tool-call-delta', index, id?, name?, argumentsDelta }`，
   * 这里按 index 聚合成 `toolCalls: [{ id, name, arguments }]`（arguments 是原始 JSON 字符串）。
   * 调用方拿到 toolCalls 后自行执行工具、把结果以 role:'tool' 消息回灌、再调一次。
   */
  async function llmComplete({ provider, model, system, messages, temperature = 0, timeoutMs = 30000, tools = null, maxTokens = 0 } = {}) {
    const llm = llmService()
    if (!llm || typeof llm.stream !== 'function') return { ok: false, reason: 'ctx.llm.stream 不可用' }
    if (!provider || !model) return { ok: false, reason: '未选择 provider/model' }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), Math.max(1000, Number(timeoutMs) || 30000))
    const useTools = Array.isArray(tools) && tools.length
      ? tools.filter((t) => t && typeof t.name === 'string' && t.name).map((t) => ({
        name: t.name,
        ...(t.description ? { description: String(t.description) } : {}),
        ...(t.parameters ? { parameters: t.parameters } : {}),
      }))
      : null
    /* v0.4.121（审计轻微）：bridge 配置的 maxTokens（单次输出上限）此前没透传——info() 展示了
     * 却从未生效。请求级 options.maxTokens 由底层适配器消费（dsh-llm-deepseek：
     * max_tokens: options.maxTokens ?? 模型默认）；仅合法正整数时透传，其余走模型默认。 */
    const mt = Number(maxTokens)
    const options = {
      provider, model, system: String(system || ''), messages, temperature, signal: controller.signal,
      ...(useTools ? { tools: useTools } : {}),
      ...(Number.isSafeInteger(mt) && mt > 0 ? { maxTokens: mt } : {}),
    }
    let text = ''
    let finish = null
    /* v0.4.41（用户 2026-11-13 需求②「把分析模型逐笔用量记录进日志」）：
     * 宿主 `llm.stream` 的 chunk 可能带 `usage`（字段见 tokenMeter/types：inputTokens /
     * cacheReadTokens / cacheWriteTokens / outputTokens）。这里捕获任意带 usage 的 chunk，
     * 取最终一次（多数适配器在 finish 前发一次累计 usage）。
     * 抓不到时按文本长度粗估（中文≈1.5 字/token、英文≈4 字符/token），并标 estimated=true，
     * 绝不把估算当精确值。 */
    let usage = null
    /* v0.4.111：工具调用按 index 聚合。适配器可能在碎片里重复给 id/name（也可能只给一次），
     * argumentsDelta 必须按到达顺序累加——拼错的 JSON 等于把参数弄坏。 */
    const toolParts = new Map()
    try {
      for await (const chunk of llm.stream(options)) {
        if (!chunk) continue
        if (chunk.type === 'text-delta') text += String(chunk.text || '')
        else if (chunk.type === 'tool-call-delta') {
          const idx = Number(chunk.index) || 0
          const cur = toolParts.get(idx) || { id: '', name: '', args: '' }
          if (chunk.id) cur.id = String(chunk.id)
          if (chunk.name) cur.name = String(chunk.name)
          if (chunk.argumentsDelta) cur.args += String(chunk.argumentsDelta)
          toolParts.set(idx, cur)
        } else if (chunk.type === 'finish') finish = chunk.reason || null
        if (chunk.usage && typeof chunk.usage === 'object') usage = chunk.usage
      }
      const toolCalls = [...toolParts.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([i, p]) => ({ id: p.id || `call-${i}`, name: p.name, arguments: p.args }))
        .filter((c) => c.name)
      /* v0.4.112（tp_llm_probe 真机实测修复）：`tool-calls` 是模型请求工具调用的**正常**结束信号，
       * 此时上面的 toolCalls 已按 index 聚合好，必须作为成功返回，让调用方执行工具并把结果回灌。
       * 只有 max-tokens / blocked / error / aborted 这类异常结束才判失败——max-tokens 截断时
       * 残余的工具调用不可执行（宿主 assembler 同样丢弃）。
       * 【教训】此前把一切非 stop 的 finish 都当错误，导致真工具调用全被误判，探针 finish=tool-calls
       *         却 toolCalls 被丢弃；记住 tool-calls 与 stop 同为正常结束。 */
      const normalFinish = !finish || !finish.kind || finish.kind === 'stop' || finish.kind === 'tool-calls'
      if (!normalFinish) {
        /* v0.4.113：宿主 error/aborted finish 的 reason.failure 带 message/code，
         * 只报 kind 会把真正的失败原因吞掉（tp_llm_probe 第二轮回灌报错定位不到）。
         * 透传出来，让调用方与诊断工具能归因。 */
        const failure = finish && finish.failure
        const detail = failure
          ? `${failure.code || 'ERROR'}: ${failure.message || ''}`.trim()
          : ''
        return { ok: false, finish, reason: `LLM finish kind=${finish.kind}${detail ? ' — ' + detail : ''}`, usage: normalizeUsage(usage, text, system, messages) }
      }
      return { ok: true, text: text.trim(), finish, toolCalls, usage: normalizeUsage(usage, text, system, messages) }
    } catch (error) {
      return { ok: false, reason: String(error && error.message || error), usage: normalizeUsage(usage, text, system, messages) }
    } finally { clearTimeout(timer) }
  }

  /** v0.4.41：把宿主上报的 usage 归一化；缺失时按字符数粗估并标注 estimated。
   * v0.4.74（缺陷修复）：估算口径落地注释承诺——中文类字符按 1.5 字符/token、其余按
   * 4 字符/token（旧实现统一除以 3，与注释不符：高估英文、低估中文）。 */
  function estTokens(s) {
    const text = String(s || '')
    let cjk = 0
    for (const ch of text) {
      if (/[\u3000-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]/.test(ch)) cjk++
    }
    const other = text.length - cjk
    return Math.max(1, Math.round(cjk / 1.5 + other / 4))
  }
  function normalizeUsage(raw, outText, system, messages) {
    const inText = String(system || '') + (Array.isArray(messages) ? messages.map((m) => {
      const c = m && m.content
      if (typeof c === 'string') return c
      if (Array.isArray(c)) return c.map(b => (b && typeof b.text === 'string' ? b.text : '')).join('')
      return ''
    }).join('') : '')
    if (raw && Number.isFinite(Number(raw.inputTokens))) {
      return {
        inputTokens: Number(raw.inputTokens) || 0,
        outputTokens: Number(raw.outputTokens) || 0,
        cacheReadTokens: Number(raw.cacheReadTokens) || 0,
        cacheWriteTokens: Number(raw.cacheWriteTokens) || 0,
        estimated: false,
      }
    }
    return { inputTokens: estTokens(inText), outputTokens: estTokens(outText), cacheReadTokens: 0, cacheWriteTokens: 0, estimated: true }
  }

  function pickerCapability() {
    const p = optional.directoryPicker || service(ctx, 'directoryPicker')
    if (!p || typeof p.capability !== 'function') return { ok: false, reason: 'ctx.directoryPicker 不可用' }
    try { return { ok: true, capability: p.capability() } }
    catch (error) { return { ok: false, reason: String(error && error.message || error) } }
  }

  /** native：打开系统目录选择框，返回绝对路径或 null（取消）。 */
  async function pickDirectory(timeoutMs = 120000) {
    const c = pickerCapability()
    if (!c.ok) return c
    const cap = c.capability || {}
    if (cap.kind !== 'native' || typeof cap.pick !== 'function') {
      return { ok: false, reason: `directoryPicker 能力为 ${cap.kind || 'unknown'}，请在界面手填项目绝对路径`, kind: cap.kind || 'unknown' }
    }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try { return { ok: true, path: await cap.pick(controller.signal) || '' } }
    catch (error) { return { ok: false, reason: String(error && error.message || error) } }
    finally { clearTimeout(timer) }
  }

  /** browse：目录逐级列表，供界面浏览选文档。 */
  async function browseDirectory(dirPath) {
    const c = pickerCapability()
    if (!c.ok) return c
    const cap = c.capability || {}
    if (cap.kind !== 'browse' || typeof cap.list !== 'function') {
      return { ok: false, reason: `directoryPicker 能力为 ${cap.kind || 'unknown'}，不支持 in-app 浏览；可手填路径`, kind: cap.kind || 'unknown' }
    }
    try { return { ok: true, listing: await cap.list(dirPath || undefined) } }
    catch (error) { return { ok: false, reason: String(error && error.message || error) } }
  }

  /** 注册 loopback 管理路由；返回 disposer 列表。 */
  function registerRoutes(routes = []) {
    const server = optional.webServer
    const target = server && typeof server.register === 'function' ? server : null
    const fallback = service(ctx, 'webServer')
    const use = target || (fallback && typeof fallback.register === 'function' ? fallback : null)
    if (!use) return { ok: false, reason: 'ctx.webServer 不可用', disposers: [] }
    const disposers = []
    for (const route of routes) {
      try {
        const off = use.register(route)
        if (typeof off === 'function') disposers.push(off)
      } catch (error) { log(`[host] 注册路由 ${route.path} 失败: ${error.message}`) }
    }
    return { ok: disposers.length > 0, count: disposers.length, disposers }
  }

  /**
   * v0.4.37（用户第 22 轮反馈②「读上下文长度，达到 80% 就压缩一次」）：
   * 只读探测宿主的上下文占用能力。**绝不主动触发压缩**——压缩会改写前缀、
   * 让 KV-cache 全 miss（见 docs/09 与 compaction-basic 的 selectCompactableRange），
   * 因此本插件只读取数字给界面/日志参考，压缩仍由宿主 compaction-basic 自己按
   * thresholdRatio=0.8 决定（用户已全局开启该插件）。
   *
   * 一手实证（app.asar / dsh-token-meter/lib/index.js:818-824）：
   *   ctx.tokenMeter.contextPressure(session) -> { pressureTokens?, contextWindow? }
   *   两个字段都可能缺席（对应事件还没记录），调用方必须容忍 undefined。
   * 另：measure(session, header?) 可算出更精确的 projectedTokens，但需要 requestHeader，
   * 插件在会话外拿不到等价 header，故只用 contextPressure（不臆造 header）。
   */
  function tokenMeterService() { return service(ctx, 'tokenMeter') }

  function contextPressureOf(sessionId) {
    const sid = String(sessionId || '')
    if (!sid) return { ok: false, reason: '未绑定会话' }
    const meter = tokenMeterService()
    if (!meter || typeof meter.contextPressure !== 'function') {
      return { ok: false, reason: '宿主未提供 tokenMeter.contextPressure' }
    }
    const agent = getAgent(sid)
    const session = agent && agent.session
    if (!session) return { ok: false, reason: '会话句柄不可用（拿不到 session 对象）' }
    try {
      const p = meter.contextPressure(session) || {}
      const pressureTokens = Number.isFinite(Number(p.pressureTokens)) ? Number(p.pressureTokens) : null
      const contextWindow = Number.isFinite(Number(p.contextWindow)) ? Number(p.contextWindow) : null
      const ratio = (pressureTokens !== null && contextWindow) ? pressureTokens / contextWindow : null
      return { ok: true, pressureTokens, contextWindow, ratio }
    } catch (error) {
      return { ok: false, reason: `contextPressure 抛错：${String(error && error.message || error)}` }
    }
  }

  function probe() {
    const a = agents()
    const cap = pickerCapability()
    return {
      hasAgentsService: Boolean(a),
      agentsMethods: a ? ['create', 'resume', 'get', 'list', 'roots'].filter(m => typeof a[m] === 'function') : [],
      // v0.4.19h：能否自动新建 GUI 可见对话（宿主 sessionController，非无头会话）。
      canCreateGuiSession: (() => {
        const c = service(ctx, 'sessionController')
        return Boolean(c && typeof c.create === 'function')
      })(),
      hasToolsService: Boolean(service(ctx, 'tools')),
      hasLlm: Boolean(llmService()),
      hasUserQuestions: Boolean(optional.userQuestions || service(ctx, 'userQuestions')),
      hasWebServer: Boolean(optional.webServer || service(ctx, 'webServer')),
      directoryPickerKind: cap.ok ? (cap.capability?.kind || 'unknown') : 'unavailable',
      canSubscribeSessionEvent: Boolean(ctx && typeof ctx.on === 'function'),
      canOptionalInject: Boolean(ctx && typeof ctx.inject === 'function'),
      // v0.4.38（方案 D）：system prompt 注入能力探测（指令进 system node 0，受压缩保护）。
      hasSystemPrompt: Boolean(service(ctx, 'systemPrompt')),
      // v0.4.37：上下文占用只读探测（压缩仍由宿主 compaction-basic 决定，插件不自作主张）。
      hasTokenMeter: Boolean(tokenMeterService()),
      canReadContextPressure: Boolean(tokenMeterService() && typeof tokenMeterService().contextPressure === 'function'),
    }
  }

  return {
    getAgent, statusOf, hasQueuedInput, modelOf, titleOf, followup, steer, createSession, createGuiSession,
    // v0.4.93（T-17）：模型识别失败的节流状态（只读，供单测/诊断）。
    modelMissDiagnostics,
    renameSession, contextPressureOf, selectModel, lastRequestModelOf,
    askUser, onSessionEvent, onInboxInserted,
    // v0.4.93（T-34）：引擎用它在 onInboxInserted 里认出「插件自己刚发的那条」。
    isOwnMessage,
    injectOptional, optional, modelCatalog, llmComplete, pickDirectory, browseDirectory,
    registerRoutes, probe, agents, service,
  }
}
