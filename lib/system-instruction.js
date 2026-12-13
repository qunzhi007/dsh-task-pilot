/**
 * v0.4.38 方案 D（用户第 26 轮指令「验证 D 可行，可行就实施」）：
 * 把冻结指令全文注入 system prompt（surface node 0），后续轮次只派短触发语。
 *
 * 取证链（全部一手源码，app.asar）：
 *  1) dsh-system-prompt/lib/index.js:215-258  SystemPrompt Service，
 *     `section({name, order, text})` 可注册段；`text` 可为函数，每次 assemble(context)
 *     以 context 调用（L389），context.agent = 发请求的 agent（agent-loop L679-683 +
 *     dsh-agent L407-413 assembleContextFor）→ 可按会话返回内容。
 *  2) dsh-agent-loop/lib/index.js:236-294 SystemPromptProjection：
 *     renderPrompt(assembly) 写成 system/message（L839-854），
 *     「The first prompt, even empty, reserves surface node 0」（L227）。
 *  3) dsh-compaction-basic/lib/index.js:396-415 systemHead + firstIdx：
 *     surface node 0 为 system/message 时压缩区间从 node 1 起 → **system 永不被压缩摘要**。
 *
 * 设计（不推翻既有冻结前缀契约，而是叠加一条 system 段）：
 *  - system 段 = 任务固定指令全文（与 instructionText 逐字一致）；
 *  - 每轮 user 派发改为短触发语（默认「继续」+ 本轮要点），不再携带指令全文；
 *  - 换绑/新建会话：section 注册是全局的（text 按 agent 过滤），新会话组装时自动带上，无需重发；
 *  - 未绑定/非本插件会话：text 返回 ''（renderPrompt 会丢弃空段，L120 filter），
 *    其他会话的 system prompt 不受影响；
 *  - 指令变更：rebind/CACHE-MISS 流程照旧，system 段随 instructionText 更新，
 *    assemble 在下一步组装时自然拿到新文本（渲染出的 system/message 由宿主投影替换 node 0）。
 *
 * 安全边界：
 *  - 只注册一个具名 section，绝不触碰 harness 身份/工具/其他段；
 *  - 服务缺席（旧宿主）→ probe 返回 supported:false，引擎保持旧路径（每轮发全文）；
 *  - text() 内任何异常都吞掉并返回 ''（绝不让组装失败影响任务会话）。
 */

/** system 段名：scoped shadow 无关，本插件只用全局唯一名字。 */
export const SYSTEM_INSTRUCTION_SECTION = 'task-pilot:instruction'

/**
 * section order：放在 harness 身份（-1000）之后、persona（0）之前 —— 指令是"部署级"内容，
 * 早于所有工具/流程段，位置稳定不漂移。
 */
export const SYSTEM_INSTRUCTION_ORDER = -500

export function createSystemInstruction({ cfg, registry, engine, log = () => {}, clock = Date.now }) {
  /** sessionId → { text, fingerprint, at }；只存短指纹与长度，不复制全文。 */
  const injected = new Map()

  /**
   * 从 agent 拿 sessionId。assemble 传来的 context.agent 可能是 agent 对象或 id 字符串。
   */
  function sessionIdOf(agent) {
    if (!agent) return ''
    if (typeof agent === 'string') return agent
    const sid = agent.session?.id ?? agent.id ?? ''
    return String(sid || '')
  }

  /**
   * 计算 (sessionId → 指令全文) 的即时映射。
   * 以「当前绑定」为准：findBySession 是 O(entries) 的小循环，每步组装调用一次可接受
   * （比 readConfig 便宜得多；readConfig 在派发路径每轮本来就在跑）。
   */
  function instructionFor(sessionId) {
    const sid = String(sessionId || '')
    if (!sid) return { text: '', entryId: '' }
    const entry = engine?.findBySession?.(sid)
    if (!entry) return { text: '', entryId: '' }
    const r = registry.readConfig(entry)
    if (!r.ok) return { text: '', entryId: entry.id }
    return { text: String(r.instructionText || ''), entryId: entry.id, fingerprint: r.prefixFingerprint }
  }

  /**
   * system-prompt section text 供应商。每次任何 agent 的请求组装都会调用：
   *  - 该会话未绑定本插件条目 → ''（空段被 renderPrompt 丢弃，零影响）；
   *  - 绑定了 → 返回该条目的冻结指令全文（逐字 == instructionText）。
   */
  function sectionText(context = {}) {
    try {
      const sid = sessionIdOf(context?.agent)
      const found = instructionFor(sid)
      if (!found.text) return ''
      const prev = injected.get(sid)
      if (!prev || prev.fingerprint !== found.fingerprint || prev.bytes !== Buffer.byteLength(found.text, 'utf8')) {
        injected.set(sid, {
          fingerprint: found.fingerprint || '',
          bytes: Buffer.byteLength(found.text, 'utf8'),
          entryId: found.entryId,
          at: iso(clock),
        })
        log(`[system-instruction] 会话 ${sid.slice(-12)}… 已由 system 段承载指令（${found.entryId}，${Buffer.byteLength(found.text, 'utf8')}B）`)
      }
      return found.text
    } catch (error) {
      log(`[system-instruction] sectionText 异常（忽略，返回空）: ${String(error && error.message || error)}`)
      return ''
    }
  }

  function iso(clockFn) {
    try { return new Date(clockFn()).toISOString() } catch { return '' }
  }

  /** 状态探测：宿主是否有 systemPrompt 服务。 */
  function probe() {
    return { registered: registered, sessions: [...injected.keys()] }
  }

  let registered = false

  /**
   * 注册 section。服务缺席时静默返回 { ok:false }（引擎走旧路径）。
   * @returns {{ok: boolean, reason?: string}}
   */
  function register() {
    const sp = cfg.hostCtx && cfg.hostCtx.get ? safeGet(cfg.hostCtx, 'systemPrompt') : undefined
    if (!sp || typeof sp.section !== 'function') {
      return { ok: false, reason: '宿主未提供 systemPrompt 服务（保持旧派发路径）' }
    }
    try {
      const disposer = sp.section({
        name: SYSTEM_INSTRUCTION_SECTION,
        order: SYSTEM_INSTRUCTION_ORDER,
        text: sectionText,
      })
      registered = true
      log(`[system-instruction] section 已注册（order=${SYSTEM_INSTRUCTION_ORDER}，text 为动态供应商）`)
      return { ok: true, disposer }
    } catch (error) {
      return { ok: false, reason: `注册 section 失败: ${String(error && error.message || error)}` }
    }
  }

  function safeGet(ctx, name) {
    try { return ctx.get(name) } catch { return undefined }
  }

  return {
    register, probe, sectionText, instructionFor,
    injectedSessions: () => [...injected.keys()],
  }
}
