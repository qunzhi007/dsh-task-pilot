/**
 * bridge.js — 通用模型桥接：把 DSH 的模型能力暴露成一个 OpenAI 兼容的本地 HTTP 端点。
 *
 * 定位：这是**通用**桥接模块，不是 bili 专用。任何支持 OpenAI 兼容 baseUrl 的工具
 * （bili 的 externalSummary、其它 agent 的摘要器、脚本、第三方应用…）都能把它当作
 * 一个标准 OpenAI 端点接入。端点协议就是 POST {baseUrl}/chat/completions。
 *
 * 解决的问题：
 *  - workbuddy 的 hy4flash-free 免费模型走插件的 loopback shim（随机端口 + 随机 secret），
 *    外部工具无法填一个固定 baseUrl；
 *  - 本桥接挂在 DSH 自己的 webServer 路由上，地址固定（随 DSH web 端口），
 *    由 DSH 的 ctx.llm 负责凭据/账号池/换号，桥接本身不碰 token；
 *  - 换任何模型只需在辅助页签重新选一个 provider/model，所有下游消费方配置都不用动。
 *
 * 协议：只实现 bili externalSummary 实际使用的 POST /chat/completions（stream=false），
 * 返回标准 OpenAI chat.completion JSON。不实现 SSE 流式（bili 摘要请求实测 stream=false）。
 *
 * 端点：POST http://127.0.0.1:<dsh-web-port>/api/dsh-task-pilot/bridge/v1/chat/completions
 * 配置：全局 stateDir/global.json 的 bridge 块（不进固定指令 → 不触发 CACHE-MISS）。
 */
import { randomUUID } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'
import { writeGlobalSettings } from './config.js'
import { isLoopbackRequest, validateLoopbackOrigin } from './pure/loopback.js'

export const BRIDGE_PATH = '/api/dsh-task-pilot/bridge/v1/chat/completions'
/* v0.4.118：bili 的 tpbridge.baseUrl 自动跟随 DSH web 端口。
 * DSH 每次重启 web 端口都会变（实测 58220→62377），bili 配置里写死的旧端口会导致
 * external-summary connect-refused。这里只同步 tpbridge.baseUrl 这一个字段。 */
const BILI_CONFIG_FILE = path.join(os.homedir(), '.config', 'billion-context', 'billion-context.json')
const BILI_CONFIG_BAK = `${BILI_CONFIG_FILE}.bak-presync`
const BRIDGE_BASE_SUFFIX = BRIDGE_PATH.replace(/\/chat\/completions$/, '') // .../bridge/v1
const BILI_ADMIN_PORT = 18787 // bili 代理固定管理端口（native dsh lane，/__bili/health 实测）

/* v0.4.127：回环判定统一走 pure/loopback.js（精确枚举，不再 /^127\./ 前缀匹配）。
 * 原前缀匹配会把 127.0.0.1.evil.com 判成回环，配合 DNS rebinding 可绕过 loopback-only。 */

function crossOriginDenied(req) {
  const headers = req?.headers || {}
  if (headers.origin !== undefined) {
    let foreign = true
    try {
      const url = new URL(String(headers.origin))
      foreign = !['http:', 'https:'].includes(url.protocol) || url.host !== String(headers.host || '')
    } catch {}
    if (foreign) return true
  }
  return String(headers['sec-fetch-site'] || '').toLowerCase() === 'cross-site'
}

function sendJson(res, status, data) {
  try {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    res.end(JSON.stringify(data))
  } catch {
    try { res.end() } catch {}
  }
}

function openAiError(status, message, code = 'bridge_error', type = 'api_error') {
  return { status, body: { error: { message: String(message || ''), type, code } } }
}

/** 归一化 bridge 配置（只读，返回新对象）。 */
export function resolveBridgeConfig(raw) {
  const r = raw && typeof raw === 'object' ? raw : {}
  const enabled = r.enabled === true || r.enabled === 'true'
  const provider = String(r.provider || '').trim()
  const model = String(r.model || '').trim()
  const n = Number(r.timeoutMs)
  const timeoutMs = Number.isFinite(n) && n >= 1000 ? Math.min(600000, Math.max(1000, Math.round(n))) : 90000
  const t = Number(r.temperature)
  const temperature = Number.isFinite(t) && t >= 0 && t <= 2 ? t : 0
  const mt = Number(r.maxTokens)
  /* 2026-12-01（独立审计 B4）：maxTokens 此前只判 >0 不设上界，手改 global.json 可透传 1e10
   * 给宿主 llm。钳到 128000（与 correction.manual.maxTokens 同口径），0=不限。 */
  const maxTokens = Number.isFinite(mt) && mt > 0 ? Math.min(128000, Math.round(mt)) : 0
  return { enabled, provider, model, timeoutMs, temperature, maxTokens }
}

/**
 * v0.4.126：bili 压缩链路体检（只读，绝不改写 bili 配置）。
 *
 * 2026-12-02 实测根因：bili 的 `compress.injectTool=false` 会让 `compressSurfaceOn` 恒为假
 * （`resolveLaneDecisions` 里 `compressSurfaceOn = input.shouldInject && compressReachable`），
 * 于是 `nudgeOn` 恒假，nudge 永远停在 `ARMED-SUPPRESSED`——长会话因此不再压缩，直到上游溢出。
 * 面板上看起来一切正常（nudge 判定行照打，只是 never INJECT），极难自诊断。
 *
 * 这里只报告 bili 配置文件里的开关值并给出可读警告，帮助从插件侧一眼看出压缩链路是否被关掉。
 * 注意：运行时值可能被 env 覆盖（`ACP_COMPRESS_TOOL` / `ACP_COMPRESS_NUDGE`），
 * 这里读的是文件值，措辞里写明。
 *
 * @param {object} raw 已解析的 bili 配置对象
 * @returns {{ok:boolean, injectTool:boolean, injectNudge:boolean, nudgeGrowthTokens:number|null,
 *            autoFold:boolean, autoFoldTargetTokens:number|null, warnings:string[], notes:string[]}}
 */
export function resolveBiliCompressHealth(raw) {
  const obj = raw && typeof raw === 'object' ? raw : {}
  const compress = obj.compress && typeof obj.compress === 'object' ? obj.compress : {}
  const ext = compress.externalSummary && typeof compress.externalSummary === 'object' ? compress.externalSummary : {}
  const injectTool = compress.injectTool === true
  const injectNudge = compress.injectNudge === true
  const nt = Number(compress.nudgeGrowthTokens)
  const nudgeGrowthTokens = Number.isFinite(nt) && nt > 0 ? Math.round(nt) : null
  /* autoFold 在 bili 0.1.x 里挂在 compress 下；个别版本/手改配置落到 externalSummary 下，两处都认。 */
  const rawAutoFold = compress.autoFold !== undefined ? compress.autoFold : ext.autoFold
  const autoFold = rawAutoFold === true
  const at = Number(ext.autoFoldTargetTokens ?? compress.autoFoldTargetTokens)
  const autoFoldTargetTokens = Number.isFinite(at) && at > 0 ? Math.round(at) : null

  const warnings = []
  const notes = []
  if (!injectTool) {
    warnings.push('bili 的 compress.injectTool 未开启（false 或缺失）：compressSurfaceOn 恒为假，nudge 永远不会注入，长会话不会自动压缩。改成 true 后热重载 /__bili/config/reload 即可恢复。')
  }
  if (!injectNudge) {
    warnings.push('bili 的 compress.injectNudge 未开启（false 或缺失）：即使 injectTool 已开，nudge 也不会注入。')
  }
  if (injectTool && injectNudge) {
    notes.push('bili 压缩链路开关正常（文件值；若设了 ACP_COMPRESS_TOOL / ACP_COMPRESS_NUDGE 环境变量，以环境变量为准）。')
  }
  if (autoFold) {
    notes.push(`bili autoFold 已开启（目标 ${autoFoldTargetTokens ?? '默认'} tok）：展开时会压制 nudge，而 preflight 自动折叠是每会话一次性——若该会话额度已用尽，会形成「autoFold 不执行、nudge 被压制」的死锁。长会话建议 autoFold=false，靠 nudge → compress 工具持续压缩。`)
  }
  return { ok: true, injectTool, injectNudge, nudgeGrowthTokens, autoFold, autoFoldTargetTokens, warnings, notes }
}

export function createBridge({ cfg, host, log = () => {}, biliConfigFile = BILI_CONFIG_FILE }) {
  /** 当前生效配置（cfg.bridge 由 resolveConfig 从 global.json 合并而来）。 */
  function config() { return resolveBridgeConfig(cfg && cfg.bridge) }

  /** 写回全局配置；cfg 是闭包持有的同一对象，改完立即生效。 */
  function setConfig(patch) {
    const next = resolveBridgeConfig({ ...config(), ...(patch || {}) })
    if (next.enabled && (!next.provider || !next.model)) {
      return { ok: false, error: '启用桥接前必须选好 provider 和 model' }
    }
    const saved = writeGlobalSettings(cfg, { bridge: next })
    if (!saved.ok) return { ok: false, error: saved.error || '写全局配置失败' }
    cfg.bridge = next
    log(`[bridge] 配置已保存：${next.enabled ? `${next.provider}/${next.model}` : '未启用'}`)
    return { ok: true, bridge: next }
  }

  /**
   * v0.4.118：把 bili 配置里的 tpbridge.baseUrl 同步到当前 DSH web 端口。
   * 触发点：/bridge/status 被读时（面板加载/刷新）——每次 DSH 重启后端口变化，
   * 面板一打开就会自愈，无需人手改 bili 配置。只改 tpbridge.baseUrl 这一个字段，
   * 带一次备份（.bak-presync），其余配置逐字保留；失败一律吞掉只记日志，绝不影响桥接本身。
   * @param {string} origin 调用方传入的当前 web origin（如 http://127.0.0.1:62377）
   */
  function syncBiliBase(origin) {
    try {
      /* v0.4.127（安全）：写 bili 配置前先校验 origin 必须是回环。
       * 此前只要形如 http(s)://host:port 就写——攻击者用 DNS rebinding 拿到一次
       * 请求就能把端点永久改到自己域名，摘要请求（含代码与会话上下文）全部外送。
       * 端口自愈不受影响：自愈来源是 localPort / DSH_WEB_URL，都是本机地址。 */
      const checked = validateLoopbackOrigin(origin)
      if (!checked.ok) {
        log(`[bridge] 拒绝同步 bili baseUrl：${checked.reason}`)
        return { ok: false, reason: checked.reason }
      }
      const text = checked.origin.replace(/\/+$/, '')
      const m = /^(https?):\/\/([^/:]+):(\d+)$/.exec(text)
      if (!m) return { ok: false, reason: 'origin 无效' }
      let raw = ''
      try { raw = fs.readFileSync(biliConfigFile, 'utf8') } catch (e) { return { ok: false, reason: 'bili 配置读不到: ' + e.message } }
      const obj = JSON.parse(raw)
      const tp = obj && obj.providers && obj.providers.tpbridge
      if (!tp || typeof tp !== 'object') return { ok: false, reason: 'bili 配置无 tpbridge provider' }
      const want = `${m[1]}://${m[2]}:${m[3]}${BRIDGE_BASE_SUFFIX}`
      if (tp.baseUrl === want) return { ok: true, changed: false, baseUrl: want }
      const backup = `${biliConfigFile}.bak-presync`
      try { fs.copyFileSync(biliConfigFile, backup) } catch {}
      tp.baseUrl = want
      const tmp = `${biliConfigFile}.tmp-${process.pid}`
      fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', 'utf8')
      fs.renameSync(tmp, biliConfigFile)
      // 通知 bili 热重载 provider（不重启代理）；失败只记日志，文件已改，下次 bili 启动也会读到。
      try {
        const ctl = new AbortController()
        const t = setTimeout(() => ctl.abort(), 3000)
        fetch(`http://127.0.0.1:${BILI_ADMIN_PORT}/__bili/config/reload`, { method: 'POST', signal: ctl.signal })
          .then((r) => log(`[bridge] 通知 bili 热重载配置 → HTTP ${r.status}`))
          .catch((e) => log(`[bridge] 通知 bili 热重载失败（下次启动生效）：${String(e && e.message || e)}`))
          .finally(() => clearTimeout(t))
      } catch {}
      log(`[bridge] 已同步 bili tpbridge.baseUrl → ${want}（备份 ${backup}）`)
      return { ok: true, changed: true, baseUrl: want }
    } catch (e) {
      log(`[bridge] 同步 bili baseUrl 失败：${String(e && e.message || e)}`)
      return { ok: false, reason: String(e && e.message || e) }
    }
  }

  /** v0.4.126：读 bili 配置做压缩链路体检（只读；读不到/坏 JSON 不抛，返回 ok:false）。 */
  function biliHealth() {
    try {
      const obj = JSON.parse(fs.readFileSync(biliConfigFile, 'utf8'))
      return resolveBiliCompressHealth(obj)
    } catch (e) {
      return { ok: false, reason: 'bili 配置读不到或不是合法 JSON: ' + String((e && e.message) || e), warnings: [], notes: [] }
    }
  }

  /** bili 接入 URL，由 UI 读 location.origin 拼出；这里只给路径。
   *  origin 传入时顺带自愈 bili 的 tpbridge.baseUrl（跟随当前 web 端口）。 */
  function info(origin) {
    const c = config()
    const synced = origin ? syncBiliBase(origin) : null
    return {
      ok: true,
      path: BRIDGE_PATH,
      enabled: c.enabled,
      provider: c.provider,
      model: c.model,
      timeoutMs: c.timeoutMs,
      temperature: c.temperature,
      maxTokens: c.maxTokens,
      ready: Boolean(c.enabled && c.provider && c.model),
      biliSync: synced,
      biliHealth: biliHealth(),
      note: 'bili 侧 externalSummary.targets 用桥接 provider；baseUrl 填本页显示的完整 URL。',
    }
  }

  /** 一次 OpenAI 兼容的 completion。返回 { status, body }，绝不抛。 */
  async function completion(body) {
    const c = config()
    if (!c.enabled) return openAiError(503, 'bridge is disabled', 'bridge_disabled', 'invalid_request_error')
    if (!c.provider || !c.model) return openAiError(503, 'bridge has no provider/model configured', 'bridge_unconfigured', 'invalid_request_error')

    const messages = Array.isArray(body?.messages) ? body.messages : []
    let system = ''
    const plain = []
    for (const m of messages) {
      const role = String(m?.role || '')
      /* v0.4.118 修复：DSH 的 ctx.llm.stream 适配器要求每条消息的 content 是
       * content block 数组 [{type:'text',text}]，不是纯字符串——适配器内部会调
       * content.some(...) 判断 block 类型，传字符串会抛 `content.some is not a function`
       * （桥接测试 502 的真因）。本插件所有能跑通的调用方（llm-tools.js / task-fallback.js /
       * host.js 派发）都用 block 形态，这里对齐。system 仍是字符串（host.llmComplete 内部
       * String(system||'') 处理）。
       * 入站 OpenAI 消息的 content 可能是字符串或 [{type:'text',text}] 两种形态，统一提取成文本
       * 后再包成 block。assistant/tool 消息不带 tool-call（摘要请求是纯文本），故只用 text block。 */
      const text = typeof m?.content === 'string' ? m.content
        : Array.isArray(m?.content) ? m.content.map((b) => (b && typeof b.text === 'string' ? b.text : '')).join('')
          : ''
      if (role === 'system') system += (system ? '\n' : '') + text
      else if (role === 'user' || role === 'assistant') plain.push({ role, content: [{ type: 'text', text }] })
    }
    if (!plain.length) return openAiError(400, 'no user/assistant message', 'invalid_request_error', 'invalid_request_error')

    const requestedTemp = Number(body?.temperature)
    const temperature = Number.isFinite(requestedTemp) && requestedTemp >= 0 && requestedTemp <= 2 ? requestedTemp : c.temperature
    /* 2026-12-01（独立审计 B5）：OpenAI 兼容客户端（bili externalSummary）会在请求里带
     * max_tokens 限制输出长度。此前只读全局 c.maxTokens，请求级上限被静默丢弃。
     * 请求级合法值优先（同样钳到 128000），全局作兜底。 */
    const reqMt = Number(body?.max_tokens ?? body?.maxTokens)
    const requestMax = Number.isFinite(reqMt) && reqMt > 0 ? Math.min(128000, Math.round(reqMt)) : 0
    const effectiveMax = requestMax > 0 ? requestMax : c.maxTokens
    const out = await host.llmComplete({
      provider: c.provider,
      model: c.model,
      system,
      messages: plain,
      temperature,
      timeoutMs: c.timeoutMs,
      maxTokens: effectiveMax > 0 ? effectiveMax : undefined,
    })
    if (!out || !out.ok) {
      const reason = String((out && out.reason) || 'LLM call failed')
      log(`[bridge] 调用失败：${reason}`)
      return openAiError(502, reason, 'bridge_llm_failed')
    }
    const usage = out.usage || {}
    const promptTokens = Number(usage.inputTokens) || 0
    const completionTokens = Number(usage.outputTokens) || 0
    const bodyOut = {
      id: `chatcmpl-bridge-${randomUUID()}`,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: String(body?.model || c.model),
      choices: [{
        index: 0,
        message: { role: 'assistant', content: String(out.text || '') },
        finish_reason: 'stop',
      }],
      usage: {
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        total_tokens: promptTokens + completionTokens,
      },
    }
    log(`[bridge] ${c.provider}/${c.model} 完成（in=${promptTokens} out=${completionTokens}）`)
    return { status: 200, body: bodyOut }
  }

  /** webServer route handler：自带 loopback / 跨站 / content-type 校验，正确回传 HTTP 状态码。 */
  function handler() {
    return async (req, res) => {
      if (!isLoopbackRequest(req)) return sendJson(res, 403, { error: { message: 'forbidden: loopback-only', type: 'invalid_request_error', code: 'forbidden' } })
      if (crossOriginDenied(req)) return sendJson(res, 403, { error: { message: 'forbidden: cross-origin', type: 'invalid_request_error', code: 'forbidden' } })
      if (String(req.method || '').toUpperCase() !== 'POST') {
        return sendJson(res, 405, { error: { message: 'only POST allowed', type: 'invalid_request_error', code: 'method_not_allowed' } })
      }
      const ct = String(req.headers?.['content-type'] || '').split(';')[0].trim().toLowerCase()
      if (ct !== 'application/json') {
        return sendJson(res, 415, { error: { message: 'content-type must be application/json', type: 'invalid_request_error', code: 'unsupported_content_type' } })
      }
      let raw = ''
      try {
        for await (const chunk of req) {
          raw += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')
          if (raw.length > 4 * 1024 * 1024) {
            return sendJson(res, 413, { error: { message: 'body too large', type: 'invalid_request_error', code: 'body_too_large' } })
          }
        }
      } catch (e) {
        return sendJson(res, 400, { error: { message: `body read failed: ${e.message}`, type: 'invalid_request_error', code: 'bad_body' } })
      }
      let body = {}
      try { body = raw.trim() ? JSON.parse(raw) : {} }
      catch (e) {
        return sendJson(res, 400, { error: { message: `invalid JSON: ${e.message}`, type: 'invalid_request_error', code: 'invalid_json' } })
      }
      try {
        const result = await completion(body)
        return sendJson(res, result.status, result.body)
      } catch (e) {
        log(`[bridge] handler 异常：${String(e && e.message || e)}`)
        return sendJson(res, 500, { error: { message: String(e && e.message || e), type: 'api_error', code: 'bridge_error' } })
      }
    }
  }

  return { info, config, setConfig, completion, handler, syncBiliBase, path: BRIDGE_PATH }
}
