/**
 * routes.js — 配置面板的 loopback 管理路由（Host 侧 ctx.inject(['webServer']) 可选注入）。
 *
 * 契约照抄已装 dsh-zcode-startplan 的实证写法：
 *   ctx.webServer.register({kind:'exact', path, handler(req,res)}) 返回 disposer。
 * 安全：只服务本机；任何响应都不含 webhook/secret 原文（一律脱敏）。
 * 界面与 tp_* 工具调用同一批引擎方法，不写两套逻辑。
 */
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { DEFAULT_ALLOW_RULES, DEFAULT_DENY_RULES, DEFAULT_RULE_NOTE, globalSettingsFile, writeGlobalSettings, PILOT_DIR_NAME } from './config.js'
import { projectTrashRootsOf, PROJECT_TRASH_DIR_NAME } from './registry.js'
import { extractJsonObject, DECISION_DIRECTIONS, buildDecisionAdvice } from './prompt.js'
import { latestBlock, readLogTail } from './progress.js'
import { humanItemsOf, resolveHumanItem, resolveHumanItems, resolveHumanTodo, dismissHumanItems, restoreHumanItems, blockTargetOf } from './human-items-routes.js'
import { rotateProgressOf } from './progress-rotate-routes.js'
import { saveEntryConfig } from './config-save.js'
import { renameWithRetry } from './pure/fs-retry.js'
import { isLoopbackRequest, localOriginOf } from './pure/loopback.js'
import { checkWebhookUrl } from './notify.js'
import { summarizeGateApprovals } from './gate-approval.js'
import { recordModelUsage, runtimeOrNull, sumUsage, usageRoundsFor, usageSummaryFor } from './usage-ledger.js'
import { roundsOf } from './round-book.js'
import { askWithTools, runToolCall } from './llm-tools.js'

export const API_PREFIX = '/api/dsh-task-pilot'

/** v0.4.93（T-31）：.dsh-task-pilot/docs 内的子目录递归（最多剩 depth 层，只认 .md，跳过隐藏目录）。 */
function depth2WithinPilotDocs(dir, depth, root, out, limit) {
  if (depth <= 0 || out.length >= limit) return true
  let entries = []
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return true }
  for (const e of entries) {
    if (out.length >= limit) break
    const p = path.join(dir, e.name)
    if (e.isDirectory()) {
      depth2WithinPilotDocs(p, depth - 1, root, out, limit)
    } else if (e.isFile() && /\.md$/i.test(e.name) && !e.name.startsWith('.')) {
      out.push({ path: p, relative: path.relative(root, p).replace(/\\/g, '/') })
    }
  }
  return true
}

/* v0.4.79b（运维改进）：插件版本（读 bundle/package.json，加载一次）——/state 暴露给
 * 界面与 verify-after-restart.mjs，让「重载后新代码是否生效」能用精确的版本一致性判定。
 * 此前版本号停在 0.4.41 且路由不暴露，verify 只能靠 v0.4.13 时代的字段间接推断。 */
let PLUGIN_VERSION = ''
try {
  PLUGIN_VERSION = String(JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version || '')
} catch {}
/* T-105：插件这次加载的时刻和进程号，/state 回包带上（instance），重启前后、两份插件同时在时能分清回包来自哪个实例。 */
const INSTANCE = Object.freeze({ pid: process.pid, startedAt: new Date().toISOString() })

/** 任务正因模型请求人工协助（request/handoff）而等待时返回引擎记下的请求；其它原因的等待或已恢复时返回 null。
 *  docs/25 T-81：toHuman 现在给所有转人工原因都存 humanRequest（供待办清单展示），
 *  但只有 request/handoff 两类走「人工请求」裁决通道；turn-abnormal 等只在清单里展示，不能据此裁决。 */
function pendingHumanRequest(runtime) {
  const req = runtime && runtime.phase === 'waiting_human' ? runtime.humanRequest : null
  if (!req || !(req.text || req.context)) return null
  const kind = String(req.kind || 'request')
  return (kind === 'request' || kind === 'handoff') ? req : null
}

/* 回环校验挡不住「本机浏览器里打开的网页」向本机端口发请求：那类请求同样来自 127.0.0.1。
 * 口径与 DSH 官方插件 dsh-do 的设置路由一致：带 Origin 时必须与 Host 同源；sec-fetch-site=cross-site 拒绝；
 * POST 必须是 application/json（跨站页面不经 CORS 预检发不出这种请求）；GET 只开放只读路由。 */
const READ_ONLY_GET = /\/(?:state|models|probe)$/

function crossSiteDenial(req) {
  const headers = req?.headers || {}
  if (headers.origin !== undefined) {
    let foreign = true
    try {
      const url = new URL(String(headers.origin))
      foreign = !['http:', 'https:'].includes(url.protocol) || url.host !== String(headers.host || '')
    } catch {}
    if (foreign) return { status: 403, error: 'forbidden: cross-origin request' }
  }
  if (String(headers['sec-fetch-site'] || '').toLowerCase() === 'cross-site') {
    return { status: 403, error: 'forbidden: cross-site request' }
  }
  const method = String(req?.method || 'GET').toUpperCase()
  if (method === 'POST') {
    const type = String(headers['content-type'] || '').split(';')[0].trim().toLowerCase()
    return type === 'application/json' ? null : { status: 415, error: 'unsupported: content-type 必须是 application/json' }
  }
  if ((method === 'GET' || method === 'HEAD') && READ_ONLY_GET.test(String(req?.url || '').split('?')[0])) return null
  return { status: 405, error: 'method not allowed: 只有 state/models/probe 接受 GET，其余接口只接受 POST' }
}

function writeJson(res, status, data) {
  try {
    const body = JSON.stringify(data)
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    res.end(body)
  } catch (error) {
    res.writeHead(500, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: false, error: String(error && error.message || error) }))
  }
}

function readBody(req, limit = 256 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (c) => {
      size += c.length
      if (size > limit) {
        /* v0.4.121（审计轻微）：超限此前 reject(new Error('请求体过大')) + req.destroy()——
         * destroy 会先触发 'error'（ECONNRESET）抢在 reject 之前落给外层 catch，
         * 外层按 500「ECONNRESET」回写，而此时连接已毁、响应根本发不出去，客户端看到的就是
         * 一次莫名其妙的网络错误。现在：超限走带 status 的专用错误，外层据此回 413。 */
        const err = new Error(`请求体过大（>${Math.round(limit / 1024)}KB）`)
        err.statusCode = 413
        reject(err)
        req.destroy()
        return
      }
      chunks.push(c)
    })
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8')
      if (!text.trim()) return resolve({})
      try { resolve(JSON.parse(text)) } catch (e) { reject(new Error(`JSON 解析失败: ${e.message}`)) }
    })
    req.on('error', reject)
  })
}

/** 列出项目目录里的候选 md 文档（供界面「文档选择」用，只读、限深度与数量）。 */
/**
 * v0.4.44：列出项目内 .md 文档。
 *
 * @param projectDir 项目根
 * @param opts.max       无关键词时的默认返回上限（默认 500）
 * @param opts.keyword   关键词：**非空时走全库扫描 + 大小写不敏感包含匹配，不受 max 限制**
 *                       （仅受 hardCap=2000 保护）。这是「搜索必须能搜到」的保证：
 *                       实测某项目 850 个 .md，上限 500 会把 docs/tasks/ 下的文件挤出，
 *                       只在前端过滤已取回的 500 条 → 搜「框架设计」0 命中。
 * @param opts.hardCap   有关键词时的硬上限（默认 2000）
 */
/**
 * v0.4.93（T-31）：export 以便单测直接调用；参数与返回格式不变。
 * 先扫 <项目根>/.dsh-task-pilot/docs（目录存在才扫，最多 2 层子目录，只认 .md），
 * 再扫项目根——先扫它是为了在 .md 很多的项目里不被数量上限挤掉（任务模型写的
 * 整改进度.md、骨架的方案/计划/进度.md 必须永远在候选里）。只放开 docs 这一个
 * 子目录：.dsh-task-pilot 下的 instructions/logs/state/projects 等插件内部目录
 * 以及其它以 . 开头的目录仍然不列。
 * @param projectDir 项目根
 * @param opts.max       无关键词时的默认返回上限（默认 500）
 * @param opts.keyword   关键词：**非空时走全库扫描 + 大小写不敏感包含匹配，不受 max 限制**
 *                       （仅受 hardCap 保护）。这是「搜索必须能搜到」的保证：
 *                       实测某项目 850 个 .md，上限 500 会把 docs/tasks/ 下的文件挤出，
 *                       只在前端过滤已取回的 500 条 → 搜「框架设计」0 命中。
 * @param opts.hardCap   有关键词时的硬上限（默认 2000）
 */
export function listDocs(projectDir, opts = {}) {
  const max = Number(opts.max) > 0 ? Number(opts.max) : 2000
  const keyword = String(opts.keyword || '').trim().toLowerCase()
  const hardCap = Number(opts.hardCap) > 0 ? Number(opts.hardCap) : 3000
  const limit = keyword ? hardCap : max
  const root = path.resolve(String(projectDir || ''))
  const out = []
  /* v0.4.43（用户反馈「文档绑定展开看不到文件」）：扩大跳过清单——构建产物与归档目录里的
   * .md 会把 200 个名额占满，把 docs/ 下的关键文档挤出候选（实测 my-app 里 bin/Debug 独占数百个）。 */
  const skip = new Set(['node_modules', '.git', '.svn', 'dist', 'build', '__pycache__', '.venv', 'venv', '.idea', '.vscode',
    'bin', 'obj', 'Debug', 'Release', 'x64', 'x86', 'archive', '.trash', '.dsh-task-pilot', 'packages', '.vs'])
  if (!fs.existsSync(root)) return out
  const walk = (dir, depth) => {
    if (out.length >= limit || depth > 5) return
    let entries = []
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      if (out.length >= limit) break
      const p = path.join(dir, e.name)
      if (e.isDirectory()) {
        /* v0.4.43：目录名大小写不敏感匹配（真实项目里有 Docs/Archive、Bin 等写法）。 */
        if (!skip.has(e.name.toLowerCase()) && !e.name.startsWith('.')) walk(p, depth + 1)
      } else if (e.isFile() && /\.md$/i.test(e.name)) {
        out.push({ path: p, relative: path.relative(root, p).replace(/\\/g, '/') })
      }
    }
  }
  // v0.4.93（T-31）：先扫插件自己的 docs 子目录（<root>/.dsh-task-pilot/docs，最多 2 层）。
  // 只认 basename 恰为 .dsh-task-pilot 的这个目录；README.txt 等非 .md 不受影响。
  const pilotDocs = path.join(root, PILOT_DIR_NAME, 'docs')
  if (fs.existsSync(pilotDocs)) {
    let pilotEntries = []
    try { pilotEntries = fs.readdirSync(pilotDocs, { withFileTypes: true }) } catch {}
    for (const e of pilotEntries) {
      if (out.length >= limit) break
      const p = path.join(pilotDocs, e.name)
      if (e.isDirectory()) {
        if (depth2WithinPilotDocs(p, 2, root, out, limit)) continue
      } else if (e.isFile() && /\.md$/i.test(e.name)) {
        out.push({ path: p, relative: path.relative(root, p).replace(/\\/g, '/') })
      }
    }
  }
  walk(root, 0)
  let list = out
  /* v0.4.44：有关键词 → 大小写不敏感包含匹配（路径或文件名含该词即命中）。
   * 走的是全库扫描结果，不受默认上限截断，保证「该搜到的搜得到」。 */
  if (keyword) {
    list = out.filter(d => String(d.relative).toLowerCase().includes(keyword))
  } else {
    /* v0.4.43 的「docs/ 目录整体优先」被证明会饿死其它目录（某项目 850 个里 498 个被 docs/ 直接子层吃掉，
     * docs/tasks/ 下的文件全被挤出）。改为**文件名更像文档的优先**：短路径、README、含方案/设计/记录等词优先，
     * 同一目录内按字母序——这样任何目录下的关键文档都有机会进入默认列表。 */
    const score = (rel) => {
      const p = String(rel || '')
      const segs = p.split('/').length - 1
      let s = segs * 10
      if (/(readme|方案|设计|记录|计划|进度|方案|提示词|契约|说明)/i.test(p)) s -= 25
      if (p.length > 80) s += 5
      return s
    }
    list = out.slice().sort((a, b) => {
      const d = score(a.relative) - score(b.relative)
      if (d !== 0) return d
      return String(a.relative).localeCompare(String(b.relative), 'zh')
    })
  }
  return list
}

export function createRoutes({ cfg, registry, engine, host, notifier, autogate, feishuInbound = null, bridge = null, log = () => {} }) {
  /* v0.4.127（安全）：同步来源从「请求 Host 头」改为「连接自身的 localPort」。
   * 原写法 `syncBiliBase('http://' + host头)` 把攻击者可控的请求头当成配置写入来源：
   * 配合 DNS rebinding（恶意域解析到 127.0.0.1），一次只读 GET 就能把 bili 的
   * tpbridge.baseUrl 永久改成攻击者域名，之后所有摘要请求被外送。
   * localPort 是这条连接真实打到的本地监听端口，客户端伪造不了，端口自愈能力不变。 */
  let lastSyncedOrigin = ''
  const wrap = (handler) => async (req, res) => {
    if (!isLoopbackRequest(req)) return writeJson(res, 403, { ok: false, error: 'forbidden: loopback-only' })
    const denial = crossSiteDenial(req)
    if (denial) return writeJson(res, denial.status, { ok: false, error: denial.error })
    try {
      const origin = localOriginOf(req)
      if (bridge && origin && origin !== lastSyncedOrigin) {
        lastSyncedOrigin = origin
        try { bridge.syncBiliBase(origin) } catch {}
      }
    } catch {}
    try {
      const body = req.method === 'POST' ? await readBody(req) : {}
      const result = await handler(body, req)
      /* v0.4.76（缺陷修复）：ok:false 的失败结果统一补 error 字段——部分 handler 返回
       * { ok:false, reason }（无 error），客户端 api() 只读 error，拿不到就抛「HTTP 200」，
       * 真实的失败原因被丢弃（routes 里 reason 形态 5 处 / error 形态 44 处，口径不齐）。 */
      if (result && result.ok === false && typeof result.error !== 'string'
        && typeof result.reason === 'string' && result.reason) {
        result.error = result.reason
      }
      return writeJson(res, 200, result)
    } catch (error) {
      log(`[routes] ${req.method} ${req.url} 失败: ${error.message}`)
      /* v0.4.121：readBody 超限带 statusCode=413 时按 413 回（虽然连接多半已被 destroy，
       * 语义正确；其余错误维持 500）。 */
      const status = Number(error && error.statusCode) === 413 ? 413 : 500
      return writeJson(res, status, { ok: false, error: String(error && error.message || error) })
    }
  }

  const entryOf = (body) => registry.get(body.id || registry.active()?.id || '')
  const syncInbound = (result) => { try { feishuInbound?.sync() } catch {} return result } // T-92：保存后收消息的开关和凭据马上生效

  const routes = [
    {
      kind: 'exact', path: `${API_PREFIX}/state`,
      handler: wrap(async (b) => {
        // v0.4.1：界面切换条目时显式带 id，直接取该条目的整组配置，
        // 不再依赖「先改全局 activeId 再重读」这一步（曾导致显示已切换但内容没换）。
        const requested = b && b.id ? registry.get(b.id) : null
        // 会话侧栏（带 sessionId）只认本会话绑定的条目：没绑定就没有选中条目。
        // 全局当前条目可能属于别的项目，不能拿来充数；插件配置页不带 sessionId，照旧用全局当前条目。
        const sessionScoped = Boolean(b && b.sessionId) && !requested
        // T-105：带了 id 却查不到（已删除，或插件刚重启还没加载完）时如实报 notFound，同样不拿全局当前条目充数。
        const notFound = b && b.id && !requested && !sessionScoped ? String(b.id) : ''
        const active = requested || (sessionScoped ? (engine.findBySession(String(b.sessionId)) || null) : notFound ? null : registry.active())
        const models = await host.modelCatalog()
        const listStatus = engine.listStatus()
        // v0.4.10 Q2：主次关系（对话主、任务次）——中间栏按会话工作目录过滤任务，
        // 这里尽力解析当前会话的 cwd（宿主不保证暴露，拿不到为空串，界面退回全量列表）。
        let sessionCwd = ''
        let sessionModel = { ok: false, provider: '', model: '', reasoningEffort: '', source: '' }
        try {
          // 优先用界面传入的当前会话；没传（如设置页面板）时退回选中条目绑定的会话，
          // 保证「人工切换模型后下次 /state 就跟随」在两处界面都成立。
          let sid = String(b?.sessionId || '')
          if (!sid && active) {
            try { sid = String(engine.runtimeOf(active)?.sessionId || '') } catch {}
          }
          if (sid) {
            const agent = host.getAgent(sid)
            const s = agent && agent.session
            sessionCwd = String((s && (s.cwd || (s.header && s.header.cwd))) || (agent && agent.cwd) || '')
            // v0.4.12 任务模型 = 当前会话人工选定的模型（插件只读识别，不设置）。
            sessionModel = host.modelOf(sid)
          }
          /* v0.4.24（用户反馈②「任务模型提示未识别到当前模型」）：
           * 上面的识别依赖「能拿到 agent」。当界面传进来的是刚新建的空白会话、
           * 或宿主还没把该会话的 agent 注册好时，host.modelOf 会返回 ok:false，
           * 界面就显示「未识别到当前模型」——但任务其实一直在用某个模型跑。
           * 这里补一层兜底：识别失败时退回 runtime.lastModel（上次派发时记录的真实模型），
           * 并标注 source 说明它来自历史记录，避免用户以为插件没识别到。 */
          if (!sessionModel || sessionModel.ok !== true) {
            try {
              const last = active ? engine.runtimeOf(active)?.lastModel : null
              if (last && (last.provider || last.model)) {
                sessionModel = {
                  ok: true,
                  provider: String(last.provider || ''),
                  model: String(last.model || ''),
                  reasoningEffort: String(last.reasoningEffort || ''),
                  source: 'runtime.lastModel（上次派发记录）',
                }
              }
            } catch {}
          }
        } catch {}
        return {
          ok: true,
          config: {
            dryRun: cfg.dryRun, stateDir: cfg.stateDir, pollMs: cfg.pollMs, feishuWebhookEnv: cfg.feishuWebhookEnv,
            // v0.4.79b：插件版本（与 bundle/package.json 一致），重载有效性可精确判定。
            pluginVersion: PLUGIN_VERSION,
            // v0.4.13：全局开关已持久化到 <stateDir>/global.json，重启不再回弹。
            globalSettingsFile: cfg.globalSettingsFile || globalSettingsFile(cfg),
            globalSettingsApplied: cfg.globalSettingsApplied || [],
            /* 2026-12-01：全局回收站已移除。trash 字段保留给旧面板兼容，改为当前项目自己的 .trash；
             * 真正的项目回收站信息在下面的 projectTrash 字段。 */
            trash: {
              enabled: true,
              dir: active && engine.trashDir ? engine.trashDir(active) : '',
              retainDays: 7,
              archiveBeyond: true,
              stats: active && engine.trashStats ? engine.trashStats({ entry: active }) : null,
            },
          },
          registry: { activeId: registry.active()?.id || '', entries: registry.list() },
          selectedId: active?.id || '',
          // v0.4.41：本项目各目录的回收站路径（任务页签显示 / 打开用）。只读计算，不创建目录。
          projectTrash: (() => {
            if (!active) return { roots: [], dirs: [] }
            let cfgActive = null
            try { cfgActive = registry.readConfig(active)?.config } catch {}
            const roots = projectTrashRootsOf(active, cfgActive)
            return {
              roots,
              dirs: roots.map(r => path.join(r, PROJECT_TRASH_DIR_NAME)),
            }
          })(),
          // v0.4.19t：界面显式带 id 查看某任务时为 true（如任务管理页点开详情），
          // 供侧栏区分「未绑定初始页」与「绑在别处的只读管理视图」；常规侧栏不带 id。
          requestedId: requested ? requested.id : '',
          ...(notFound ? { notFound } : {}), // T-105（docs/61）
          instance: INSTANCE,
          list: listStatus,
          active: active ? engine.status(active.id) : null,
          feishuInbound: active && feishuInbound ? feishuInbound.statusOf(active.id) : null, // T-92（docs/52）
          /* v0.4.93（T-61）：被拒申请「批准一次」后的等待状态。面板凭 fp 前 12 位把自己的
           * 被拒记录和这里的批准项对上——只回摘要，不回完整 64 位指纹（面板不需要它）。 */
          gateApprovals: (() => {
            if (!active) return []
            try { return summarizeGateApprovals(engine.runtimeOf(active)?.gateApprovals) } catch { return [] }
          })(),
          // v0.4.19（用户需求2/3）：每个条目绑定会话的「排队任务」只读快照，供界面显示护栏状态。
          queue: (listStatus.entries || []).map((st) => {
            const sid = st?.sessionId || ''
            if (!sid) return { id: st?.id, sessionId: '', queued: 0, held: false, known: false }
            const q = host.hasQueuedInput(sid)
            return {
              id: st.id, sessionId: sid,
              queued: q.count || 0,
              held: Boolean(q.ok && q.hasPending),
              known: q.ok,
              source: q.source || '',
              reason: q.reason || '',
            }
          }),
          models,
          // v0.4.12：任务模型不可手选，只回显当前工作区人工选定的模型（灰显 + 自动跟随）。
          sessionModel,
          // v0.4.12：会话清单 / 对端条目候选供界面下拉选择（需求5/6）。
          sessionOptions: engine.listSessions(),
          capabilities: host.probe(),
          sessionCwd,
          builtinRules: autogate?.builtinRules?.() || null,
          defaultRules: {
            allow: [...DEFAULT_ALLOW_RULES],
            deny: [...DEFAULT_DENY_RULES],
            note: DEFAULT_RULE_NOTE,
          },
        }
      }),
    },
    { kind: 'exact', path: `${API_PREFIX}/models`, handler: wrap(async () => host.modelCatalog()) },
    {
      kind: 'exact', path: `${API_PREFIX}/probe`,
      handler: wrap(async () => ({ ok: true, host: host.probe(), entries: engine.listStatus() })),
    },
    {
      kind: 'exact', path: `${API_PREFIX}/project/add`,
      handler: wrap(async (b) => {
        const result = await registry.add({ projectDir: b.projectDir, displayName: b.displayName, config: b.config || {} })
        return { ok: true, entry: result.entry, created: result.created, configPath: result.configPath, duplicates: registry.duplicatesOf(result.entry.projectDir).length }
      }),
    },
    {
      kind: 'exact', path: `${API_PREFIX}/project/select`,
      handler: wrap(async (b) => registry.setActive(b.id)),
    },
    {
      kind: 'exact', path: `${API_PREFIX}/project/remove`,
      handler: wrap(async (b) => {
        const r = await registry.remove(b.id)
        if (r.ok) await registry.secrets.remove(b.id)
        return r
      }),
    },
    {
      kind: 'exact', path: `${API_PREFIX}/project/save`,
      handler: wrap(async (b) => syncInbound(await saveEntryConfig({ registry, engine, log }, entryOf(b), {
        config: b.config,
        instructionText: b.instructionText,
        displayName: b.displayName,
        secrets: b.secrets,
      }))),
    },
    {
      kind: 'exact', path: `${API_PREFIX}/project/rebind`,
      handler: wrap(async (b) => engine.rebind(b.id || registry.active()?.id, b.confirm || '')),
    },
    {
      kind: 'exact', path: `${API_PREFIX}/project/enable`,
      handler: wrap(async (b) => registry.setEnabled(b.id, b.enabled)),
    },
    {
      kind: 'exact', path: `${API_PREFIX}/project/start`,
      handler: wrap(async (b) => engine.startEntry(b.id || registry.active()?.id, {
        sessionId: b.sessionId || '', confirm: b.confirm || '', autoStart: b.autoStart === true,
      })),
    },
    {
      // v0.4.19t（用户指令③）：唯一的人工解绑入口；解绑后界面回到初始页。
      kind: 'exact', path: `${API_PREFIX}/project/unbind`,
      handler: wrap(async (b) => engine.unbindEntry(b.id || registry.active()?.id, { sessionId: b.sessionId || '' })),
    },
    {
      kind: 'exact', path: `${API_PREFIX}/project/dispatch`,
      handler: wrap(async (b) => engine.manualDispatch(b.id || registry.active()?.id)),
    },
    // 「创建计划」（docs/17）：create → （answer | proceed）→ 轮末自动校验；cancel 随时可停；validate 只读重校。
    {
      kind: 'exact', path: `${API_PREFIX}/project/plan/create`,
      handler: wrap(async (b) => engine.createPlan(b.id || registry.active()?.id, {
        overwrite: b.overwrite === true, planPath: String(b.planPath || ''),
      })),
    },
    {
      kind: 'exact', path: `${API_PREFIX}/project/plan/answer`,
      handler: wrap(async (b) => engine.answerPlan(b.id || registry.active()?.id, {
        answers: Array.isArray(b.answers) ? b.answers : [], useDefaults: b.useDefaults === true,
      })),
    },
    {
      kind: 'exact', path: `${API_PREFIX}/project/plan/proceed`,
      handler: wrap(async (b) => engine.resolveInfeasible(b.id || registry.active()?.id, String(b.action || ''))),
    },
    {
      kind: 'exact', path: `${API_PREFIX}/project/plan/cancel`,
      handler: wrap(async (b) => engine.cancelPlan(b.id || registry.active()?.id)),
    },
    {
      kind: 'exact', path: `${API_PREFIX}/project/plan/validate`,
      handler: wrap(async (b) => engine.revalidatePlan(b.id || registry.active()?.id)),
    },
    {
      // 传送的切换发生在客户端：ctx.uiWorkspace.openSession(sessionId)
      // （dsh-client-ui-workspace，替换 mainView）。宿主 sessionController 没有激活方法。
      // 本路由只回报绑定会话，供按钮调用；切失败时界面仍复制 sessionId。
      kind: 'exact', path: `${API_PREFIX}/project/teleport`,
      handler: wrap(async (b) => {
        const entry = entryOf(b)
        if (!entry) return { ok: false, error: 'entry not found' }
        const rt = engine.runtimeOf(entry)
        const sid = String(rt.sessionId || '')
        if (!sid) return { ok: false, reason: '该条目未绑定会话' }
        const status = host.statusOf(sid) || 'not-live'
        /* T-102（docs/56）：not-live 也可能只是 DSH 重启后会话还没加载，宿主分不出来，这里不据此解绑
         * （v0.4.42 曾一律解绑，会把只是没加载的任务解绑掉）。由界面去打开会话：打开就加载了；
         * DSH 报会话不存在（unknown session）时界面再调 /project/unbind，「会话已删除应自动解绑」的需求保留。 */
        return {
          ok: true,
          sessionId: sid,
          status,
          displayName: entry.displayName,
          guiHint: status === 'not-live'
            ? `绑定会话 ${sid.slice(-12)}… 没在 DSH 里加载，正在打开。`
            : `绑定会话 ${sid.slice(-12)}…（当前状态 ${status}）。切换由界面调用 uiWorkspace.openSession。`,
        }
      }),
    },
    {
      kind: 'exact', path: `${API_PREFIX}/project/log`,
      // v0.4.18：读取该条目的运行日志（仅插件自己的 state 目录），可按 kind 过滤。
      // 绝不读业务文档；路径不在 stateDir 内直接拒绝。
      handler: wrap(async (b) => {
        const id = b.id || registry.active()?.id
        const entry = registry.get(id)
        if (!entry) return { ok: false, reason: '条目不存在' }
        const logFile = registry.logFile(entry)
        // 安全边界：只读插件自己的 .dsh-task-pilot 下的日志，绝不读业务文档。
        if (!String(logFile).replace(/\\/g, '/').includes('.dsh-task-pilot/')) {
          return { ok: false, reason: '日志不在插件 .dsh-task-pilot 目录内，拒绝读取' }
        }
        // v0.4.19z-10：gate-release 已不落盘（非运行态不留记录）。
        // v0.4.36：默认过滤加入 plan-calibration（计划校准），否则界面看不到校准日志。
        const want = String(b.filter || 'gate,gate-advice,correction,plan-calibration,blocking,model-usage').split(',').map(s => s.trim()).filter(Boolean)
        try {
          /* v0.4.95（需求②）：runtime 累计的用量总数，旧档无该字段时返回全零对象。T-87 起只在还没有分模型数据时用它：
           * 它从 v0.4.95 才开始记，又漏了纠偏「不用纠」的调用。 */
          const usageTotals = (() => {
            try {
              const rt = engine.runtimeOf ? engine.runtimeOf(entry) : null
              const u = (rt && rt.usageTotals) || {}
              return {
                calls: Number(u.calls) || 0,
                inputTokens: Number(u.inputTokens) || 0,
                outputTokens: Number(u.outputTokens) || 0,
                cacheReadTokens: Number(u.cacheReadTokens) || 0,
              }
            } catch { return { calls: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 } }
          })()
          if (!fs.existsSync(logFile)) return { ok: true, rows: [], usageSummary: [], usageTotals }
          // v0.4.93（T-04）：只读文件末尾 LOG_TAIL_BYTES（约 512KB），不再整文件读入——
          // 日志到几十 MB 后面板定时调用会明显变慢。半行丢弃由 readLogTail 处理，过滤逻辑不变。
          const parsed = readLogTail(logFile)
          const rows = parsed
            .filter(r => want.length === 0 || want.includes(String(r.kind || '')))
            .slice(-200)
          /* T-87：各模型全周期用量（现存日志补建的历史 + 实时记账，见 usage-ledger.js），全周期累计取它们的和。 */
          const usageSummary = await usageSummaryFor({ rt: runtimeOrNull(engine, entry), logFile, persist: () => engine.persist?.(entry) })
          return { ok: true, rows, usageSummary, usageTotals: usageSummary.length ? sumUsage(usageSummary) : usageTotals }
        } catch (e) { return { ok: false, reason: String(e.message || e) } }
      }),
    },
    {
      kind: 'exact', path: `${API_PREFIX}/project/usage`,
      // T-87：本任务各模型全周期用量 + 分轮用量（新的在前，offset/limit 分页）。只读插件自己的日志和运行态。
      handler: wrap(async (b) => {
        const entry = registry.get(b.id || registry.active()?.id)
        if (!entry) return { ok: false, reason: '条目不存在' }
        const logFile = registry.logFile(entry)
        if (!String(logFile).replace(/\\/g, '/').includes('.dsh-task-pilot/')) return { ok: false, reason: '日志不在插件 .dsh-task-pilot 目录内，拒绝读取' }
        const byModel = await usageSummaryFor({ rt: runtimeOrNull(engine, entry), logFile, persist: () => engine.persist?.(entry) })
        return { ok: true, totals: sumUsage(byModel), byModel, ...(await usageRoundsFor({ logFile, offset: b.offset, limit: b.limit })) }
      }),
    },
    {
      kind: 'exact', path: `${API_PREFIX}/project/rounds`,
      // T-88：按轮视图——每轮摘要，新的在前，offset/limit 分页；摘要本 rounds.jsonl 不随日志轮转。
      handler: wrap(async (b) => roundsOf(registry, b)),
    },
    {
      kind: 'exact', path: `${API_PREFIX}/project/session/title`,
      /**
       * v0.4.41（用户 2026-11-12 反馈「会话名没按规则创建」的补名通道）：
       * 给**当前绑定会话**改名（透传 host.renameSession → 宿主 sessionTitle.rename）。
       * 安全边界：只允许改本条目 runtime.sessionId 指向的会话，不接受任意 sessionId；
       * 标题需非空、长度 ≤ 120；改名失败如实返回，绝不影响任务链。
       */
      handler: wrap(async (b) => {
        const entry = entryOf(b)
        if (!entry) return { ok: false, error: 'entry not found' }
        const runtime = engine.runtimeOf(entry)
        const boundSid = String((runtime && runtime.sessionId) || '')
        if (!boundSid) return { ok: false, error: '该任务未绑定会话' }
        const title = String(b.title || '').trim()
        if (!title) return { ok: false, error: 'title 为空' }
        if (title.length > 120) return { ok: false, error: 'title 过长（>120）' }
        if (b.sessionId && String(b.sessionId) !== boundSid) {
          return { ok: false, error: '只允许改当前绑定的会话' }
        }
        if (typeof host?.renameSession !== 'function') {
          return { ok: false, error: '宿主未提供 renameSession' }
        }
        const r = await host.renameSession(boundSid, title)
        return { ok: Boolean(r && r.ok), sessionId: boundSid, title, ...(r || {}) }
      }),
    },
    {
      kind: 'exact', path: `${API_PREFIX}/project/decision/analyze`,
      /**
       * v0.4.41（用户 2026-11-13 需求「需要裁定的，页签勾选后由分析模型生成提示」）：
       * 读进度文档末尾的「## 阻塞点」原文，交分析模型整理成结构化裁决卡：
       *   { ok, block: 原文摘要, options: [每个可选项的一句话后果], question: 要裁决什么 }
       * 只读文档 + 会话外 LLM，不改任何文件、不派发、不动前缀。模型不可用时降级返回原文。
       */
      handler: wrap(async (b) => {
        const entry = entryOf(b)
        if (!entry) return { ok: false, error: 'entry not found' }
        const r = registry.readConfig(entry)
        if (!r.ok) return { ok: false, error: (r.errors || []).join(' | ') }
        /* 任务正因模型请求人工协助而等待时，裁决对象是触发暂停的那次请求（模型未必写了阻塞点段），
         * 文档里更早的阻塞点段不算。 */
        /* v0.4.142（017 复核）：带 blockKey 时只认清单里点中的那一条，哪怕任务同时挂着「请求人工」——
         * 以前人工请求一票优先，人点的是阻塞点甲、裁决卡出来的却是那条请求的选项（点一项、分析另一项）。 */
        const blockKey = String(b.blockKey || '').trim()
        const human = blockKey ? null : pendingHumanRequest(engine.runtimeOf(entry))
        const source = human ? 'human' : 'block'
        let tail = ''
        if (human) tail = `请求原文：${human.text || ''}\n本轮进度增量（末尾）：\n${human.context || ''}`
        else {
          try {
            /* 没有未关闭的阻塞点就不调模型：拿文档其他部分去问，模型会编出文中没有的「可选项」，
             * 选定后又会把没停在阻塞点上的任务带偏。段标题的开/关判定与引擎暂停同口径（progress.blockHeadState）。 */
            /* v0.4.141：带 blockKey 时只认清单里点中的那一条（与 decision/apply 同口径）——
             * 以前一律取文档末尾最近一段，点前一条阻塞点、分析出来的却是后一条的选项。 */
            const block = blockKey ? blockTargetOf(engine, entry, blockKey) : latestBlock(fs.readFileSync(r.documents.progressPath, 'utf8'))
            if (block.missing) return { ok: true, source, block: '', options: [], question: '', degraded: '清单里没有这一项阻塞点（可能已经被处理或已关闭），请刷新后重试' }
            if (block.state === 'closed') return { ok: true, source, block: '', options: [], question: '', degraded: '当前没有待裁决的阻塞点（最近一个阻塞点段已标记为已裁决）' }
            if (block.state === 'none') return { ok: true, source, block: '', options: [], question: '', degraded: '进度文档里没有「## 阻塞点」段，任务也不在等待人工协助，当前不需要裁决' }
            tail = block.text
          } catch (e) { return { ok: false, error: `进度文档读取失败: ${String(e.message || e)}` } }
        }
        if (!host.llmComplete) return { ok: true, source, block: tail.slice(0, 2000), options: [], question: '', degraded: '宿主未提供 LLM 服务' }
        const cc = r.config.correction || {}
        const candidates = [[cc.provider, cc.model], [cc.fallbackProvider, cc.fallbackModel]]
          .filter(([p, m], i, all) => p && m && !(i === 1 && p === all[0][0] && m === all[0][1]))
        if (!candidates.length) return { ok: true, source, block: tail.slice(0, 2000), options: [], question: '', degraded: '未配置分析模型' }
        let failure = ''
        for (const [provider, modelName] of candidates) {
          try {
            /* v0.4.111（负责人 2026-11-24「直接做真工具调用」）：裁决助理可用 read 工具取文件内容
             * （它只看到进度文档片段，缺选项时可以去读全文/计划文档）。
             * 读盘范围 = 项目工作区 + 面板信任目录。 */
            const roots = { projectDir: entry?.projectDir || '', trustedDirs: r.config.autogate?.trustedDirs || [] }
            const completion = await askWithTools({
              complete: (args) => host.llmComplete(args),
              provider, model: modelName, temperature: 0, timeoutMs: 30000,
              user: (human ? '' : '进度文档片段：\n') + tail.slice(0, 3500),
              runCall: (call) => runToolCall(call, roots),
              log: engine.logEvent ? (m) => { try { engine.logEvent(entry, 'note', { text: String(m).slice(0, 240) }) } catch {} } : () => {},
              system: '你是任务裁决助理。' + (human
                ? '任务模型在进度文档里请求了人工协助，任务已暂停；给定的是请求原文和那一轮的进度增量，请求里可能有要人在几个实施方向里做的选择。'
                : '给定的进度文档片段里有一个「## 阻塞点」，需要人工在几个实施方向里做选择。')
                + '你的任务：① 用一句话概括「要裁决什么」；② 列出文中的全部可选项（A/B/C/…），每项一句话说明「选它的后果（工期/风险/返工）」，'
                + '不要添加文中没有的选项，不要给建议，不要改文档。' + (human ? '请求' : '阻塞点')
                + '是缺信息或需要人亲自操作、没有可选方向时，options 给空数组。输出单行 JSON：'
                + '{"question":"一句话","options":[{"key":"A","label":"选项名","consequence":"后果一句话"},…]}',
            })
            const rtNow = runtimeOrNull(engine, entry)
            if (recordModelUsage({ rt: rtNow, entry, logEvent: engine.logEvent, scene: 'decision', round: rtNow?.round, provider, model: modelName, usage: completion.usage, failed: !completion.ok, fallback: candidates[0][0] !== provider || candidates[0][1] !== modelName })) await Promise.resolve(engine.persist?.(entry)).catch(() => {})
            if (!completion.ok) { failure = `分析模型 ${provider}/${modelName} 不可用：${completion.reason}`; continue }
            const parsed = extractJsonObject(completion.text, 'options')
            if (!parsed) { failure = `分析模型 ${provider}/${modelName} 输出无法解析`; continue }
            const options = (Array.isArray(parsed.options) ? parsed.options : []).slice(0, 8)
              .map((o, i) => (typeof o === 'string'
                ? { key: String.fromCharCode(65 + i), label: o.slice(0, 200), consequence: '' }
                : {
                    key: String((o && o.key) || String.fromCharCode(65 + i)).slice(0, 8),
                    label: String((o && o.label) || '').slice(0, 200),
                    consequence: String((o && o.consequence) || '').slice(0, 300),
                  }))
              .filter(o => o.label)
            return { ok: true, source, block: tail.slice(0, 2000), question: String(parsed.question || '').slice(0, 300), options, model: `${provider}/${modelName}` }
          } catch (e) {
            failure = `分析模型 ${provider}/${modelName} 调用失败：${String(e.message || e)}`
          }
        }
        return { ok: true, source, block: tail.slice(0, 2000), options: [], question: '', degraded: failure }
      }),
    },
    {
      kind: 'exact', path: `${API_PREFIX}/project/decision/apply`,
      /**
       * v0.4.41：把人工在页签选定的方向（推荐/最优/最小改造/跳过 或阻塞点里的具体选项）
       * 写进 runtime.pendingGateAdvice（与代答建议同一条 supplement 通道）——下一轮派发时
       * 以「本轮补充」带给任务模型，用后即清。同时把暂停的链恢复为 running（自动继续）。
       * 语义（用户定义）：recommend=按任务模型推荐；optimal=按最优方案（工期长也可）；
       * minimal=按最小改造最快实现；skip=该项后续再定，先继续下一项。
       * mode=auto 时插件只写「人工已授权按 X 方向裁决」的明文提示，由任务模型按提示自行选定
       * 并在进度文档写明依据；mode=pick 时人工直接选定了阻塞点里的具体选项 key/label。
       */
      handler: wrap(async (b) => {
        const entry = entryOf(b)
        if (!entry) return { ok: false, error: 'entry not found' }
        const runtime = engine.runtimeOf(entry)
        if (!runtime) return { ok: false, error: 'runtime not found' }
        const dir = String(b.direction || '')
        const mode = String(b.mode || 'auto')
        const picked = String(b.pickedLabel || '').trim()
        /* v0.4.142（017 复核）：带 blockKey 时只裁清单里点中的那一项，不被同时挂着的「请求人工」抢走对象（与 analyze 同口径）。 */
        const blockKey = String(b.blockKey || '').trim()
        const human = blockKey ? null : pendingHumanRequest(runtime)
        const source = human ? 'human' : 'block'
        const advice = buildDecisionAdvice(mode === 'pick' && picked ? { picked, source } : { direction: dir, source })
        if (!advice) return { ok: false, error: 'direction 必须是 recommend|optimal|minimal|skip，或 mode=pick 且提供 pickedLabel' }
        if (typeof engine.setGateAdvice !== 'function') return { ok: false, error: '引擎未提供 setGateAdvice' }
        /* 只有进度文档里有未关闭的阻塞点、或任务正因模型请求人工协助而等待时才下发：两者都没有时裁决口径会随「本轮补充」
         * 发给任务模型，它会凭空追加「## 阻塞点（已裁决）」，下面的恢复还会把人工暂停的任务重新跑起来。
         * 勾选「启用裁决」（mode=auto）时两者都没有只算保存设置，之后出现阻塞点由引擎按方向自动裁决。 */
        let block = { state: 'none', text: '' }
        /* T-65：带 blockKey 时只裁清单里那一项（人在「待人工」里点哪件就裁哪件）；不带时照旧取最后一个。 */
        if (!human) {
          if (blockKey) block = blockTargetOf(engine, entry, blockKey)
          else { try { const rc = registry.readConfig(entry); if (rc.ok) block = latestBlock(fs.readFileSync(rc.documents.progressPath, 'utf8')) } catch {} }
        }
        if (!human && block.missing) return { ok: false, error: '清单里没有这一项（可能已经被处理或已关闭），请刷新后重试' }
        if (!human && block.state !== 'open') {
          if (mode === 'pick') return { ok: false, error: '进度文档里没有未关闭的「## 阻塞点」，任务也不在等待人工协助（可能已经裁决过），请重新分析当前阻塞点' }
          return { ok: true, advice: '', resumed: false, dispatched: null, skipped: '当前没有待裁决的阻塞点或人工请求：设置已保存，之后出现阻塞点时按所选方向自动裁决' }
        }
        /* v0.4.46（用户反馈「我设的最优方案，它按模型推荐裁决」）：补传 meta——
         * v0.4.41 加了 meta 支撑（direction/directionLabel/block）却没接上调用方，
         * 日志里 direction 一直为空，无法追溯裁决方向。 */
        engine.setGateAdvice(entry, { tool: '人工裁决' }, advice, {
          scene: 'blocker-decision',
          direction: dir,
          directionLabel: (mode === 'pick' && picked) ? picked : (DECISION_DIRECTIONS[dir] || ''),
          block: String(b.block || (human ? human.text : block.text) || ''),
        })
        // 用户点裁决 = 人工已介入，等同点「继续」（人工暂停也一并恢复）。
        // 必须走 runControl：resumeEntry 只重置 phase，不恢复 runStatus、不派发，裁决建议会一直送不出去。
        const status = String(runtime.runStatus || '')
        const waiting = runtime.phase === 'waiting_human' || runtime.phase === 'failed'
        let resumed = false
        let dispatched = null
        if (status === 'paused' || (status === 'running' && waiting)) {
          const rr = await engine.runControl(entry.id, 'resume')
          resumed = Boolean(rr && rr.ok)
          dispatched = (rr && rr.dispatched) || null
        }
        return { ok: true, advice, resumed, dispatched, source }
      }),
    },
    {
      kind: 'exact', path: `${API_PREFIX}/project/human-items`,
      /** T-65：待人工清单（未关闭阻塞点 + 未处理人工请求），面板卡片「待人工 N 项」点开用。 */
      /* v0.4.100（T-73 顺带修）：handler 必须过 wrap——裸函数不写响应，调用方拿到空 body。 */
      handler: wrap((b) => { const entry = entryOf(b); return entry ? humanItemsOf(engine, entry) : { ok: false, error: 'entry not found' } }),
    },
    {
      kind: 'exact', path: `${API_PREFIX}/project/human-items/resolve`,
      /** T-65：人工处理掉人工请求，下一轮以「本轮补充」带给任务模型。
       *  body 带 keys（数组）走批量（v0.4.135），带 key 走单条；批量只清人工请求，不动阻塞点。 */
      handler: wrap((b) => {
        const entry = entryOf(b)
        if (!entry) return { ok: false, error: 'entry not found' }
        return Array.isArray(b && b.keys) ? resolveHumanItems(engine, entry, b) : resolveHumanItem(engine, entry, b)
      }),
    },
    {
      kind: 'exact', path: `${API_PREFIX}/project/human-items/dismiss`,
      /** v0.4.143：直接清除——把项从清单里去掉，不恢复派发。
       *  body 带 keys（数组）只清这些项，不带 keys 清空整份清单；阻塞点另记 dismissedBlocks，不再从文档长回来。 */
      handler: wrap((b) => {
        const entry = entryOf(b)
        return entry ? dismissHumanItems(engine, entry, b) : { ok: false, error: 'entry not found' }
      }),
    },
    {
      kind: 'exact', path: `${API_PREFIX}/project/human-items/restore`,
      /** v0.4.144：撤销「直接清除」——从已清除名单里去掉，并把项补回清单（清除是破坏性操作，必须有回头路）。 */
      handler: wrap((b) => {
        const entry = entryOf(b)
        return entry ? restoreHumanItems(engine, entry, b) : { ok: false, error: 'entry not found' }
      }),
    },
    {
      kind: 'exact', path: `${API_PREFIX}/project/human-todo/resolve`,
      /** T-81：处理「人工待办」格的整项等待（action=clear 只清等待；continue 清等待并恢复派发，note 随下轮带给模型）。 */
      handler: wrap((b) => {
        const entry = entryOf(b)
        return entry ? resolveHumanTodo(engine, entry, b, { sessionLive: (_e, rt) => (host.statusOf(rt.sessionId) || 'not-live') !== 'not-live' }) : { ok: false, error: 'entry not found' }
      }),
    },
    {
      kind: 'exact', path: `${API_PREFIX}/task-fallback-probe`,
      /** T-79 真机验证（tools/verify-task-fallback.mjs）：action=status|switch|restore|probe；只在任务暂停或停止、会话在线、开了备选时执行。 */
      handler: wrap((b) => engine.taskFallbackProbe(String(b.id || ''), String(b.action || ''))),
    },
    {
      kind: 'exact', path: `${API_PREFIX}/project/progress/rotate`,
      /** v0.4.99（docs/19 T-67）：进度文档分卷的手动入口。dryRun=true 只出方案不写文件。 */
      handler: wrap((b) => { const entry = entryOf(b); return entry ? rotateProgressOf(engine, entry, b) : { ok: false, error: 'entry not found' } }),
    },
    {
      kind: 'exact', path: `${API_PREFIX}/project/trash/open`,
      /**
       * v0.4.41（用户第 31 轮①）：任务页签「打开」按钮。
       * 安全边界：只允许打开本条目 projectTrashRootsOf 计算出的 .trash 目录（绝对路径逐字比对），
       * 绝不接受任意路径；Windows 用 explorer.exe，其它平台用 open/xdg-open，失败如实返回。
       * 只读打开、不写任何文件。
       */
      handler: wrap(async (b) => {
        const entry = entryOf(b)
        if (!entry) return { ok: false, error: 'entry not found' }
        let cfgEntry = null
        try { cfgEntry = registry.readConfig(entry)?.config } catch {}
        const allowed = projectTrashRootsOf(entry, cfgEntry).map(r => path.join(r, PROJECT_TRASH_DIR_NAME))
        const target = path.resolve(String(b.dir || ''))
        if (!allowed.includes(target)) return { ok: false, error: '只允许打开本项目的回收站目录' }
        if (!fs.existsSync(target)) return { ok: false, error: `目录不存在：${target}` }
        const isWin = process.platform === 'win32'
        const cmd = isWin ? 'explorer.exe' : (process.platform === 'darwin' ? 'open' : 'xdg-open')
        try {
          const child = spawn(cmd, [target], { detached: true, stdio: 'ignore', shell: false })
          child.unref()
          return { ok: true, opened: target, via: cmd }
        } catch (e) { return { ok: false, error: String(e && e.message || e) } }
      }),
    },
    {
      kind: 'exact', path: `${API_PREFIX}/project/trash`,
      /* 2026-12-01：全局回收站已移除——本项目回收站固定在 <项目>/.trash，不再有可配置的全局 dir。
       * 保留 rotate（立即轮转当前项目回收站）与 status（概况），config 动作改为返回只读说明。 */
      handler: wrap(async (b) => {
        const action = String(b.action || 'status')
        const entry = entryOf(b) // 当前选中条目；status/rotate 都针对它
        const tDir = entry && engine.trashDir ? engine.trashDir(entry) : ''
        if (action === 'rotate') {
          if (!tDir) return { ok: false, error: '没有选中的项目' }
          const res = engine.rotateTrash ? engine.rotateTrash({ entry }) : { ok: false, reason: '引擎未提供 rotateTrash' }
          return { ok: res.ok !== false, ...res, dir: tDir }
        }
        if (action === 'config') {
          return { ok: true, readonly: true, note: '回收站固定为当前项目自己的 .trash，无需配置', dir: tDir }
        }
        // status
        return {
          ok: true,
          trash: {
            enabled: true,
            dir: tDir,
            retainDays: 7,
            archiveBeyond: true,
            stats: entry && engine.trashStats ? engine.trashStats({ entry }) : null,
          },
        }
      }),
    },
    {
      kind: 'exact', path: `${API_PREFIX}/project/run`,
      // v0.4.12：开始 / 暂停 / 继续 / 停止 四态机（对齐 Python 版 run-control）。
      handler: wrap(async (b) => engine.runControl(b.id || registry.active()?.id, b.action || b.runAction || '')),
    },
    {
      kind: 'exact', path: `${API_PREFIX}/project/control`,
      handler: wrap(async (b) => {
        const id = b.id || registry.active()?.id
        switch (String(b.action || '')) {
          case 'stop': return engine.stopEntry(id, b.reason || '')
          // v0.4.19t：人工解绑（唯一解除绑定途径；自动路径一律禁止改绑）。
          case 'unbind': return engine.unbindEntry(id, { sessionId: b.sessionId || '' })
          case 'resume': return engine.resumeEntry(id)
          case 'done': return engine.markDone(id, b.note || '')
          case 'rotate': return engine.rotateNow(id, { resumeFirst: b.resumeFirst === true || b.resumeFirst === 'true' })
          // v0.4.19h：自动新建 GUI 可见对话（宿主 sessionController.create，非无头）并换绑。
          case 'new-session': return engine.createAndRotate(id, {
            cwd: b.cwd || '', resumeFirst: b.resumeFirst === true || b.resumeFirst === 'true',
          })
          case 'dryrun': return engine.setDryRun(id, b.enabled === true || b.enabled === 'true')
          case 'correction': return engine.setCorrection(id, b.enabled === true || b.enabled === 'true')
          case 'dryrun-global': return engine.setDryRun('', b.enabled === true || b.enabled === 'true')
          default: return { ok: false, error: `未知 action: ${b.action}` }
        }
      }),
    },
    {
      kind: 'exact', path: `${API_PREFIX}/collab/set`,
      // v0.4.12 协同：两个任务只共读共写一份协同文档；可并行/串行。
      handler: wrap(async (b) => {
        const entry = entryOf(b)
        if (!entry) return { ok: false, error: 'entry not found' }
        const patch = b.collab && typeof b.collab === 'object' ? b.collab : {}
        await registry.writeConfig(entry, { collab: patch })
        const r = registry.readConfig(entry)
        const before = engine.status(entry.id)
        const drifted = Boolean(before.runtime.prefixFingerprint
          && before.runtime.prefixFingerprint !== r.prefixFingerprint)
        if (drifted) await engine.rebind(entry.id, 'CACHE-MISS')
        const status = engine.status(entry.id)
        return {
          ok: true,
          validation: { ok: r.ok, errors: r.errors, warnings: r.warnings },
          rebind: { changed: drifted },
          // v0.4.121（审计中等，方案 B 口径）：自动重建保留（面板点击即人工确认），但不许静默——
          // 回执必须明示「前缀已重建、打散了一次 KV-cache」，与 /project/save 的重建提示同款。
          rebindHint: drifted ? '检测到固定前缀变更：已自动重建前缀（接受一次缓存 miss）' : '',
          collab: status.collab,
          hint: '协作文档必须已存在（插件只读校验，绝不创建）。',
        }
      }),
    },
    {
      kind: 'exact', path: `${API_PREFIX}/collab/migrate`,
      // v0.4.14：把协同文档里的旧式单行需求一次性迁移成「需求小节 + 状态标题」。
      // 只改呈现结构，不改编号/提出方/正文；走写锁；幂等。
      handler: wrap(async (b) => {
        const entry = entryOf(b)
        if (!entry) return { ok: false, error: 'entry not found' }
        const r = registry.readConfig(entry)
        if (!r.ok) return { ok: false, error: `配置无效: ${(r.errors || []).join(' | ')}` }
        const docPath = r.documents?.collabPath || ''
        if (r.config.collab?.enabled !== true) return { ok: false, error: '该条目未启用协同' }
        if (!docPath) return { ok: false, error: '未配置协同文档路径' }
        const out = engine.migrateCollab(docPath)
        const after = engine.status(entry.id)
        return {
          ok: out.ok !== false,
          migrated: out.migrated || 0,
          skipped: out.skipped || 0,
          changed: out.changed === true,
          docPath,
          reason: out.reason || '',
          after: { collab: after?.collab || null },
          hint: out.changed
            ? `已把 ${out.migrated} 条旧式需求迁移成「小节 + 状态标题」，现在看文档目录即可知道每条是否完成。`
            : '没有需要迁移的旧格式条目（已是新格式或文档为空）。',
        }
      }),
    },
    {
      kind: 'exact', path: `${API_PREFIX}/collab/handoff`,
      // 串行协同手动交棒（或强行抢回令牌）。
      handler: wrap(async (b) => {
        const id = b.id || registry.active()?.id
        const entry = registry.get(id)
        if (!entry) return { ok: false, error: 'entry not found' }
        const runtime = engine.runtimeOf(entry)
        const r = registry.readConfig(entry)
        if (!r.ok || r.config.collab?.enabled !== true || r.config.collab.mode !== 'serial') {
          return { ok: false, error: '未启用串行协同' }
        }
        if (b.take === true) {
          /* v0.4.75：改走 engine.takeCollabToken——先清全环持有人再授予自己，
           * 不再内联置 true（旧实现与原持有人并存，串行不变式被破坏）。 */
          const out = await engine.takeCollabToken(entry)
          return out.ok ? { ok: true, tokenHold: true, entryId: entry.id } : { ok: false, error: out.reason }
        }
        const out = await engine.handoffToPeer(entry, runtime, 'manual')
        if (out.ok) await engine.dispatchPeer(registry.get(out.to), 'collab manual')
        return out
      }),
    },
    {
      kind: 'exact', path: `${API_PREFIX}/project/sessions`,
      handler: wrap(async (b) => {
        const entry = entryOf(b)
        if (!entry) return { ok: false, error: 'entry not found' }
        return { ok: true, ...engine.listSessions(), entrySessions: engine.status(entry.id).runtime || {} }
      }),
    },
    {
      kind: 'exact', path: `${API_PREFIX}/project/sessions/cleanup`,
      handler: wrap(async (b) => engine.cleanupSessions(b.id || registry.active()?.id, { dry: b.dry === true })),
    },
    {
      kind: 'exact', path: `${API_PREFIX}/notify/test`,
      handler: wrap(async (b) => {
        const entry = entryOf(b)
        if (!entry) return { ok: false, error: 'entry not found' }
        return { ok: true, result: await notifier.test(entry) }
      }),
    },
    {
      // v0.4.19s：人工点「汇总分析发飞书」→ 免订阅强制送达当前任务全貌。
      kind: 'exact', path: `${API_PREFIX}/notify/summary`,
      handler: wrap(async (b) => engine.emitSummary(b.id || registry.active()?.id, { hours: b.hours })),
    },
    {
      kind: 'exact', path: `${API_PREFIX}/autogate/status`,
      handler: wrap(async (b) => {
        const entry = entryOf(b)
        if (!entry) return { ok: false, error: 'entry not found' }
        if (!autogate) return { ok: true, supported: false }
        return { ok: true, supported: true, ...autogate.statusOf(entry.id) }
      }),
    },
    {
      kind: 'exact', path: `${API_PREFIX}/project/gate-approve`,
      handler: wrap(async (b) => engine.approveGateOnce(String(b.entryId || ''), String(b.fp || ''))),
    },
    {
      kind: 'exact', path: `${API_PREFIX}/autogate/set`,
      handler: wrap(async (b) => {
        const entry = entryOf(b)
        if (!entry) return { ok: false, error: 'entry not found' }
        if (!autogate) return { ok: false, error: 'autogate unavailable' }
        const patch = b.autogate && typeof b.autogate === 'object' ? { autogate: b.autogate } : {}
        const r = await registry.writeConfig(entry, patch)
        return { ok: r.ok, validation: { ok: r.ok, errors: r.errors, warnings: r.warnings }, autogate: autogate.statusOf(entry.id) }
      }),
    },
    {
      kind: 'exact', path: `${API_PREFIX}/autogate/rules`,
      /**
       * v0.4.12 白/黑名单维护：action=merge|reset|defaults
       *  merge：把 allow/deny 追加进现有规则（去重、限 50 条/类）
       *  reset：清空指定类别（list='allow'|'deny'|'both'|'all'）
       *  defaults：把窗口恢复成 DEFAULT_*_RULES（预填的默认放行/禁止规则），用户可再次手改
       * 规则只影响「是否免问模型 / 是否直接转人工」，永远不能绕过内置危险判定。
       */
      handler: wrap(async (b) => {
        const entry = entryOf(b)
        if (!entry) return { ok: false, error: 'entry not found' }
        if (!autogate) return { ok: false, error: 'autogate unavailable' }
        const cur = registry.readConfig(entry)
        if (!cur.ok) return { ok: false, error: (cur.errors || []).join(' | ') }
        const rules = { ...(cur.config.autogate.customRules || {}) }
        const action = String(b.action || 'merge').toLowerCase()
        const split = (v) => (Array.isArray(v) ? v : String(v || '').split(/[;\n|]/))
          .map(x => String(x || '').trim()).filter(Boolean)
        if (action === 'defaults') {
          rules.allow = [...DEFAULT_ALLOW_RULES]
          rules.deny = [...DEFAULT_DENY_RULES]
          rules.note = DEFAULT_RULE_NOTE
        } else if (action === 'reset') {
          const list = String(b.list || 'both').toLowerCase()
          if (list === 'allow' || list === 'both' || list === 'all') rules.allow = []
          if (list === 'deny' || list === 'both' || list === 'all') rules.deny = []
          if (list === 'all') rules.note = ''
        } else {
          const addAllow = split(b.allow)
          const addDeny = split(b.deny)
          if (addAllow.length) rules.allow = [...new Set([...(rules.allow || []), ...addAllow])].slice(0, 50)
          if (addDeny.length) rules.deny = [...new Set([...(rules.deny || []), ...addDeny])].slice(0, 50)
          if (typeof b.note === 'string') rules.note = b.note.slice(0, 2000)
        }
        await registry.writeConfig(entry, { autogate: { ...cur.config.autogate, customRules: rules } })
        log(`[routes] autogate rules ${entry.id} action=${action} allow=${rules.allow.length} deny=${rules.deny.length}`)
        return { ok: true, action, customRules: rules, autogate: autogate.statusOf(entry.id) }
      }),
    },
    {
      kind: 'exact', path: `${API_PREFIX}/notify/secrets`,
      handler: wrap(async (b) => {
        const entry = entryOf(b)
        if (!entry) return { ok: false, error: 'entry not found' }
        // v0.4.93（T-01）：webhook 地址校验——error 拒写；warn 写入但带 warning 提示；
        // 空串表示清除，不校验。返回值不含地址原文。
        const url = String(b.webhook || '').trim()
        if (url) {
          const check = checkWebhookUrl(url)
          if (check.level === 'error') return { ok: false, error: `webhook 未保存：${check.reason}` }
          await registry.secrets.set(entry.id, {
            webhook: b.webhook, secret: b.secret, clear: b.clear === true,
          })
          log(`[routes] notify/secrets ${entry.id} webhook 已保存（校验级别 ${check.level}）`)
          return {
            ok: true,
            ...(check.level === 'warn' ? { warning: check.reason } : {}),
            secrets: registry.secrets.masked(entry.id),
          }
        }
        await registry.secrets.set(entry.id, {
          webhook: b.webhook, secret: b.secret, clear: b.clear === true,
        })
        return { ok: true, secrets: registry.secrets.masked(entry.id) }
      }),
    },
    {
      kind: 'exact', path: `${API_PREFIX}/picker/directory`,
      handler: wrap(async () => host.pickDirectory()),
    },
    {
      kind: 'exact', path: `${API_PREFIX}/picker/list`,
      handler: wrap(async (b) => {
        const picked = await host.browseDirectory(b.path || '')
        if (picked.ok) return picked
        // browse 后端不可用时，退回只读目录列表，界面仍可浏览。
        const root = b.path ? path.resolve(b.path) : (registry.active()?.projectDir || '')
        return { ok: true, fallback: true, reason: picked.reason, docs: listDocs(root) }
      }),
    },
    {
      kind: 'exact', path: `${API_PREFIX}/project/documents`,
      handler: wrap(async (b) => {
        const entry = entryOf(b)
        if (!entry) return { ok: false, error: 'entry not found' }
        /* v0.4.44：支持关键词搜索——带 keyword 时后端全库扫描（不受默认上限截断）。 */
        const kw = String(b.keyword || '').trim()
        return {
          ok: true, projectDir: entry.projectDir, keyword: kw,
          docs: listDocs(entry.projectDir, { keyword: kw }),
        }
      }),
    },
    {
      kind: 'exact', path: `${API_PREFIX}/instruction/generate`,
      handler: wrap(async (b) => {
        const entry = entryOf(b)
        if (!entry) return { ok: false, error: 'entry not found' }
        // config 来自界面当前 draft（可以是尚未保存的文档路径），只生成不落盘。
        return registry.generateInstruction(entry, b.config || {})
      }),
    },
    {
      kind: 'exact', path: `${API_PREFIX}/instruction/reset`,
      handler: wrap(async (b) => {
        const entry = entryOf(b)
        if (!entry) return { ok: false, error: 'entry not found' }
        return registry.resetInstruction(entry)
      }),
    },
    /* ===== OpenAI 兼容桥接（供 bili externalSummary）=====
     * 管理端点走 wrap（面板 api() 用的 POST JSON）；
     * completion 端点必须暴露原始 (req,res)，因为它要自己回传 OpenAI 的 HTTP 状态码/错误体。
     * 注意：wrap 的 READ_ONLY_GET 不允许 GET bridge，这里管理端点也用 POST。 */
    {
      kind: 'exact', path: `${API_PREFIX}/bridge/status`,
      // b.origin 由面板传当前 location.origin；bridge.info 会据此自愈 bili 的 tpbridge.baseUrl。
      handler: wrap(async (b) => (bridge ? bridge.info(b && b.origin) : { ok: false, error: 'bridge 未装配' })),
    },
    {
      kind: 'exact', path: `${API_PREFIX}/bridge/config`,
      handler: wrap(async (b) => {
        if (!bridge) return { ok: false, error: 'bridge 未装配' }
        if (b && b.action === 'set') return bridge.setConfig(b.patch || b)
        return bridge.info(b && b.origin)
      }),
    },
    ...(bridge ? [{
      kind: 'exact',
      path: `${API_PREFIX}/bridge/v1/chat/completions`,
      handler: bridge.handler(),
    }] : []),
  ]
  return routes
}
