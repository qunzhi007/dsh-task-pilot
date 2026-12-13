/**
 * dsh-task-pilot v0.4 — DSH 宿主内自驱的「项目进度监控 + 下一步派发」插件。
 *
 * 装配：Host bundle + 可选 Client 配置面板；零第三方依赖。
 * 主驱动 session/event → turn/end；定时器只做兜底（补投/停摆/超时）。
 *
 * 不影响现役项目总管：不读写其代码/配置/.env/doc_path。
 * 文档读写：方案、计划、参考只读；进度文档只由任务模型追加，插件不写；
 * 协同文档只由插件写，任务模型只读。
 * 其余写入在 ~/.dsh/state/dsh-task-pilot/ 与项目目录 .dsh-task-pilot/logs/。
 */
import { resolveConfig } from './lib/config.js'
import { createRegistry } from './lib/registry.js'
import { createGuard } from './lib/guard.js'
import { createHostAdapter } from './lib/host.js'
import { createNotifier } from './lib/notify.js'
import { createCorrection } from './lib/correction.js'
import { createPlanCalibration } from './lib/plan-calibration.js'
import { createEngine } from './lib/engine.js'
import { createSummaryAnalyst } from './lib/summary-analyst.js'
import { createAutoGate } from './lib/autogate.js'
import { createLoopMount } from './lib/loop-mount.js'
import { sessionIdOfAgent } from './lib/turn-watch.js'
import { createFallbackMount } from './lib/fallback-mount.js'
import { createFeishuInbound } from './lib/feishu-inbound.js'
import { createRoutes } from './lib/routes.js'
import { createBridge } from './lib/bridge.js'
import { registerTools } from './lib/tools.js'
import { createNonOverlapping } from './lib/pure/non-overlap.js'

export const inject = ['tools', 'agents']

export function apply(ctx, config = {}) {
  const cfg = resolveConfig(config)
  const log = (message) => { try { console.log(`[dsh-task-pilot] ${message}`) } catch {} }

  const registry = createRegistry(cfg, { log })
  const guard = createGuard()
  const host = createHostAdapter(ctx, log)
  const notifier = createNotifier({ cfg, registry, host, log })
  const correction = createCorrection({ cfg, host, log })
  // v0.4.36：低频计划校准（会话外补全，与纠偏并列、职责分离；默认关）。
  const planCalibration = createPlanCalibration({ cfg, host, log })
  // v0.4.38（方案 D）：hostCtx 必须传入——引擎用它探测 systemPrompt 服务并注册指令 section；
  // 缺席时引擎自动降级为旧派发路径（每轮全文），行为等同 v0.4.37。
  // T-95（docs/48）：「汇总分析发飞书」由复审模型写分析；记账用的 engine.logEvent 到调用时才取（那时 engine 早已建好）。
  const summaryAnalyst = createSummaryAnalyst({ registry, host, log, logEvent: (...a) => engine.logEvent(...a) })
  const engine = createEngine({ cfg, registry, host, notifier, correction, planCalibration, guard, log, hostCtx: ctx, summaryAnalyst })
  const autogate = createAutoGate({ registry, host, correction, engine, log })
  engine.registerGateDenyClearer(autogate.clearDenied)
  // v0.4.83（批次 B1）：模型自循环检测挂载（默认关；cfg.loopDetect.enabled 打开才生效）。
  const loopMount = createLoopMount({ cfg, host, log })
  // v0.4.84（批次 B2）：任务模型失败自动切换挂载（默认关；条目 taskFallback.enabled 才生效）。
  const fallbackMount = createFallbackMount({ registry, host, log })
  // T-92（docs/52）：飞书收消息（逐条目开关，默认关；只执行只读命令）。
  const feishuInbound = createFeishuInbound({ registry, engine, log })
  // OpenAI 兼容桥接：把 ctx.llm 的模型能力暴露给 bili 的 externalSummary（默认关）。
  const bridge = createBridge({ cfg, host, log })
  // v0.4.119：端口自愈移到 onWebServer（web 就绪后）执行——apply() 顶层读
  // process.env.DSH_WEB_URL 太早，重启后仍是旧端口，导致 bili 连死端口（已实测复发）。
  const routes = createRoutes({ cfg, registry, engine, host, notifier, autogate, feishuInbound, bridge, log })

  // 工具只在 apply() 里注册一次；运行中不装卸，保住 KV-cache 前缀稳定。
  const toolCount = registerTools(ctx, { cfg, engine, registry, host, guard, notifier, autogate, log })

  let routeDisposers = []
  // v0.4.120：webServer 回调上下文里带的是真实监听端口，比 process.env.DSH_WEB_URL
  // 可靠（重启时序里 env 可能仍是旧端口）。记下来供 tick 未来自愈复用。
  let capturedOrigin = ''
  const injectResult = host.injectOptional({
    onWebServer: (c) => {
      const registered = host.registerRoutes(routes)
      routeDisposers = registered.disposers || []
      if (registered.ok) log(`配置面板路由已挂载：/api/dsh-task-pilot/* (${registered.count} 条)`)
      else log(`配置面板路由未挂载：${registered.reason}（Host 引擎不受影响）`)
      // web 就绪时同步 bili baseUrl：优先用回调上下文里的真实端口，env 兜底。
      try {
        const cbOrigin = String((c && (c.origin || c.baseUrl || c.url)) || '').trim()
        const envOrigin = String(process.env.DSH_WEB_URL || '').trim()
        if (cbOrigin) capturedOrigin = cbOrigin
        // v0.4.122：env 优先——回调上下文在启动瞬间可能带旧端口，遮蔽过正确 env
        // 导致 tick 一直同步旧端口（实测复发）。env 在主进程里是 DSH_WEB_URL 权威值。
        const origin = envOrigin || cbOrigin
        if (origin) {
          const synced = bridge.syncBiliBase(origin)
          log(`[bridge] web 就绪端口自愈：${JSON.stringify(synced)} origin=${origin} env=${envOrigin} cb=${cbOrigin}`)
        }
      } catch (e) { log(`[bridge] web 就绪端口自愈失败：${e.message}`) }
    },
  })
  if (!injectResult.injectAvailable) {
    // 兼容没有 ctx.inject 的宿主：直接尝试一次（服务缺席会返回明确原因）。
    const registered = host.registerRoutes(routes)
    routeDisposers = registered.disposers || []
  }

  // global:true 才能收到其它会话的事件（每个项目条目独占一个会话）。
  const offEvent = host.onSessionEvent((session, event) => engine.onSessionEvent(session, event))
  // v0.4.86（批次 C2）：竞争输入事件化 —— 用户向绑定会话排队输入时即刻挂起该条目自动派发。
  // 宿主事件缺席时 host.onInboxInserted 返回 no-op（轮询护栏 hasQueuedInput 仍在，行为可降级）。
  const offInboxInserted = host.onInboxInserted((payload) => { engine.onInboxInserted(payload) })

  // v0.4.8 审批代答：① tools/pre-execute 记录每次调用的 args（approval 请求里没有）；
  // ② approval/request 应答器按规则+分析模型代答，拿不准转人工（fail-safe）。
  // 两个监听器只在插件启用期间存在；teardown 一并摘除。
  let offPreExecute = null
  let offApproval = null
  try {
    offPreExecute = ctx.on('tools/pre-execute', (exec, next) => {
      autogate.recordPreExecute(exec)
      engine.noteActivity(sessionIdOfAgent(exec?.agent), 'tool-start', exec?.name) // T-77：记一次动静，用来判断一轮是不是挂住了
      return next()
    })
  } catch (e) { log(`[autogate] tools/pre-execute 挂载失败: ${String(e && e.message || e)}`) }
  // v0.4.19z-4（2026-11-10 真机缺陷）：approval/request 是 waterfall，先注册者先执行且可短路。
  // DSH 内置 dsh-acp 的处理器一旦 ownedRecord(request.agent) 命中就直接返回结果、不再调用 next()，
  // 因此本插件若按默认（push 到队尾）注册，永远轮不到 → 真机 kind:gate 恒为 0。
  // 用 { prepend: true } 插到队首，才能先于内置 ACP 应答器拿到请求；判不准时仍然 next() 交还原链。
  try {
    offApproval = ctx.on('approval/request', (req, next) => autogate.answerer(req, next), { prepend: true })
  } catch (e) { log(`[autogate] approval/request 挂载失败: ${String(e && e.message || e)}`) }
  // v0.4.83（批次 B1）：自循环检测双挂点（waterfall 纪律：不拥有决定必须 next()）。
  // pre-step 恒装：task-fallback 的 episode 复位不依赖 loopDetect 开关。
  // waterfall 约束：宿主的 next() 只能调用一次，所以两个观察者串成一条链。
  let offPreStep = null
  try {
    offPreStep = ctx.on('agent/pre-step', (context, next) => {
      engine.noteActivity(sessionIdOfAgent(context?.agent), 'step') // T-77
      return loopMount.onPreStep(context, () => fallbackMount.onPreStep(context, next))
    })
  } catch (e) { log(`[pre-step] agent/pre-step 挂载失败: ${String(e && e.message || e)}`) }
  let offPostExecute = null
  if (loopMount.policyOf().enabled) {
    try {
      offPostExecute = ctx.on('tools/post-execute', (exec, result, next) => loopMount.onPostExecute(exec, result, next))
    } catch (e) { log(`[loop-detect] tools/post-execute 挂载失败: ${String(e && e.message || e)}`) }
    if (offPostExecute) log('[loop-detect] 已挂载自循环检测（cfg.loopDetect.enabled）')
  }
  // v0.4.84（批次 B2）：request-error 监听器恒装（挂载内部逐会话判条目开关；默认关时
  // taskFallbackOfAgent 返回 null → 直接 next()，零行为差异）。
  let offRequestError = null
  try {
    offRequestError = ctx.on('agent/request-error', (payload, next) => {
      engine.noteRequestError(payload)
      return fallbackMount.onRequestError(payload, next)
    })
  } catch (e) { log(`[task-fallback] agent/request-error 挂载失败: ${String(e && e.message || e)}`) }
  fallbackMount.setRuntimeResolver((entry) => { try { return engine.runtimeOf(entry) } catch { return null } })
  if (offRequestError) log('[task-fallback] 已挂载 agent/request-error（逐条目开关，默认关）')
  if (offPreExecute || offApproval) {
    log(`[autogate] 已挂载审批代答监听器 preExecute=${Boolean(offPreExecute)} approval=${Boolean(offApproval)}（逐条目开关，默认关）`)
  }

  // 兜底定时器：只处理补投、静默停摆、人工超时，不主动判完成。
  // v0.4.86（批次 C2）：withoutInitiator 包裹——共享定时器是进程本地工作，
  // 不冒充任何 agent 的发起者（dsh-schedule:1153 同款；api-catalog:227 公开 API）。
  const tickOnce = createNonOverlapping(() => engine.tick(), {
    onError: (error) => log(`[tick] ${String(error && error.message || error)}`),
    onStale: (ms) => log(`[tick] 上一轮巡检已运行 ${Math.round(ms / 1000)}s 未结束，按卡死处理并开始新一轮`),
  })
  // v0.4.120：端口自愈兜底。syncBiliBase 内部对同端口 no-op（只读文件比对），
  // 故每次 tick 无条件比对一次即可——不再用 lastSyncedOrigin 状态机，避免它
  // 在插件加载时被初始化成当前 env 值后永远判定“没变化”而一次都不同步（实测复发）。
  const timer = setInterval(() => {
    try {
      const nowOrigin = String(
        process.env.DSH_WEB_URL || capturedOrigin || ''
      ).trim()
      if (nowOrigin) {
        try {
          const synced = bridge.syncBiliBase(nowOrigin)
          if (synced && synced.changed) log(`[bridge] tick 端口自愈：${JSON.stringify(synced)} origin=${nowOrigin}`)
        } catch (e) { log(`[bridge] tick 端口自愈失败：${e.message}`) }
      }
      const run = ctx?.agents?.withoutInitiator
      if (typeof run === 'function') run(tickOnce)
      else tickOnce()
    } catch { tickOnce() }
  }, Math.max(1000, cfg.pollMs))
  if (typeof timer.unref === 'function') timer.unref()
  feishuInbound.start()

  const teardown = () => {
    try { clearInterval(timer) } catch {}
    try { feishuInbound.stop() } catch {}
    try { offEvent() } catch {}
    try { offInboxInserted() } catch {}
    try { if (typeof offPreExecute === 'function') offPreExecute() } catch {}
    try { if (typeof offApproval === 'function') offApproval() } catch {}
    try { if (typeof offPreStep === 'function') offPreStep() } catch {}
    try { if (typeof offPostExecute === 'function') offPostExecute() } catch {}
    try { if (typeof offRequestError === 'function') offRequestError() } catch {}
    for (const off of routeDisposers) { try { off() } catch {} }
    log('disposed')
  }
  try { ctx.effect(() => teardown) } catch {}
  try { ctx.on('dispose', teardown) } catch {}

  log(`applied v0.4: tools=${toolCount} routes=${routes.length} entries=${registry.list().length} ` +
      `dryRun=${cfg.dryRun} stateDir=${cfg.stateDir} pollMs=${cfg.pollMs}`)
}
