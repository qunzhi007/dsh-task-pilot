/**
 * notify.js — 飞书 + DSH 原生双通道通知，按项目条目独立配置。
 *
 * v0.4.10 双模式：
 *  - webhook 模式：自定义机器人 webhook（可选签名）；界面填 webhook 即走此路。
 *  - 企业应用模式（v0.4.10 新增）：app_id + app_secret + chat_id（复用现役项目总管
 *    的企业机器人），走 /auth/v3/tenant_access_token/internal + /im/v1/messages。
 *    凭据从环境变量 FEISHU_APP_ID / FEISHU_APP_SECRET / FEISHU_CHAT_ID 读取
 *    （与现役 .env 同名，只读复用、不打印密钥），也可在 secrets.json 覆盖。
 *  - 优先级：secrets.json 显式配置 > 环境变量 > 未配置。webhook 与企业应用都可用时
 *    默认只发 webhook（mode: 'auto' 可改 'app' 强制走企业应用）。
 *
 * 融合现役项目总管 2026-11-04 的去重口径：
 *  - 同一「更新键」永久去重（门禁不通过时同一更新会被反复编排，通知只能一次）；
 *  - 同一句话 6h 窗口去重（换了说法或超时后的新请求仍能通知）；
 *  - 协同转述块内的人工标记由 progress.parseSignals 先剔除，这里不再重复通知。
 */
import { createHmac } from 'node:crypto'
import { md5, iso } from './state.js'

const EVENT_TITLES = {
  human_request: '需要人工协助',
  done: '任务完成',
  stalled: '静默停摆告警',
  error: '派发链路异常',
  correction: '已触发纠偏',
  parallel_assist: '并行协助项（无需人工）',
  timeout: '人工协助超时提醒',
  test: '连通性测试',
  // v0.4.19s（用户指令②）：人工要求的汇总分析反馈。免订阅、强制发飞书（不弹 DSH 窗）。
  summary: '任务汇总分析反馈',
  // v0.4.19z-9（用户 2026-11-10 指令④）：阻塞点自动暂停必须让用户在飞书看到。
  block: '阻塞点自动暂停',
  // v0.4.98（docs/19 T-56）：盘满后日志/快照写入静默失败，标题必须一眼看出是磁盘问题。
  'disk-low': '磁盘剩余空间不足',
  // 纠偏触发时同步知会（correction 已在默认订阅列表）——v0.4.73 去掉重复键（原文件 correction 出现两次，值相同，后者覆盖前者）。
}

/** 飞书签名：key = timestamp + "\n" + secret，消息为空串，HMAC-SHA256 → base64。 */
export function feishuSign(secret, timestamp) {
  const stringToSign = `${timestamp}\n${secret}`
  return createHmac('sha256', stringToSign).update('').digest('base64')
}

/**
 * v0.4.93（T-01）：webhook 地址三级校验（纯函数，保存接口与发送前共用）。
 * 目的：防止把通知内容（任务名、阻塞问题、进度摘要）发到非预期地址（SSRF / 探测内网）。
 * 返回 { level: 'ok' | 'warn' | 'error', reason }；reason 一律不回显地址原文。
 *  - error：解析失败、非 https、内网地址（localhost / 127.* / 10.* / 192.168.* /
 *    172.16–31.* / ::1）；
 *  - warn：非飞书官方域名（open.feishu.cn / open.larksuite.com）——可能是公司中转，
 *    提示确认但放行；
 *  - ok：官方域名。
 */
export function checkWebhookUrl(url) {
  const raw = String(url || '').trim()
  if (!raw) return { level: 'error', reason: 'webhook 地址为空' }
  let u
  try { u = new URL(raw) } catch { return { level: 'error', reason: 'webhook 地址无法解析（请填完整的 https 地址）' } }
  if (u.protocol !== 'https:') return { level: 'error', reason: 'webhook 必须是 https 地址' }
  const host = String(u.hostname || '').toLowerCase().replace(/^\[|\]$/g, '')
  const isPrivateV4 = /^127\./.test(host) || /^10\./.test(host) || /^192\.168\./.test(host)
    || /^172\.(1[6-9]|2\d|3[01])\./.test(host)
  if (host === 'localhost' || host === '::1' || isPrivateV4) {
    return { level: 'error', reason: 'webhook 不能指向内网/本机地址' }
  }
  if (host !== 'open.feishu.cn' && host !== 'open.larksuite.com') {
    return { level: 'warn', reason: '不是飞书官方域名，请确认是公司的中转地址' }
  }
  return { level: 'ok', reason: '' }
}

/** 企业应用 tenant_access_token（内存缓存 90 分钟，飞书侧有效期 2h）。
 * v0.4.73（缺陷修复）：按 appId 分键——旧实现全局单槽，多条目配置不同企业应用时
 * （entryA 用 app1，entryB 用 app2），90 分钟窗口内 B 会拿到 A 的 token → 业务失败。 */
const tokenCache = new Map() // appId+secret指纹 -> { token, at }
export async function tenantToken({ appId, appSecret, timeoutMs = 15000, fetchImpl = fetch } = {}) {
  /* 2026-12-01（独立审计 B3）：缓存键此前只按 appId——appSecret 轮换后（飞书后台重置密钥），
   * 90 分钟窗口内仍返回旧 secret 换来的 token（若旧 secret 已撤销 → 连续 401，命令无回复）。
   * 缓存键加入 secret 指纹（不存明文），secret 变化自然换键、旧 token 不再复用。 */
  const cacheKey = appId ? `${String(appId)}|${md5(String(appSecret || ''))}` : ''
  const hit = cacheKey ? tokenCache.get(cacheKey) : null
  if (hit && hit.token && Date.now() - hit.at < 5400000) return hit.token
  if (!appId || !appSecret) return ''
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetchImpl('https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
      signal: controller.signal,
    })
    const data = await res.json().catch(() => ({}))
    const tok = String(data.tenant_access_token || '').trim()
    if (!tok) return ''
    if (cacheKey) tokenCache.set(cacheKey, { token: tok, at: Date.now() })
    return tok
  } catch { return '' }
  finally { clearTimeout(timer) }
}

/** 企业应用发文本消息到 chat_id（im/v1/messages，receive_id_type=chat_id）。 */
export async function appSendText({ appId, appSecret, chatId, text, timeoutMs = 20000, fetchImpl = fetch } = {}) {
  const token = await tenantToken({ appId, appSecret, timeoutMs, fetchImpl })
  if (!token) return { ok: false, reason: 'tenant_access_token 获取失败（检查 app_id/app_secret）' }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetchImpl('https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=chat_id', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ receive_id: chatId, msg_type: 'text', content: JSON.stringify({ text: String(text || '') }) }),
      signal: controller.signal,
    })
    const data = await res.json().catch(() => ({}))
    const bizOk = Number(data.code ?? 0) === 0
    return {
      ok: res.ok && bizOk,
      status: res.status,
      body: JSON.stringify(data).slice(0, 300),
      reason: bizOk ? '' : `飞书业务失败: ${String(data.msg || '')}（code=${data.code}）`,
    }
  } catch (error) {
    return { ok: false, reason: String(error && error.message || error) }
  } finally { clearTimeout(timer) }
}

export function createNotifier({ cfg, registry, host, clock = Date.now, log = () => {} }) {
  /** 组装某条目的飞书凭据：secrets.json 覆盖环境变量（现役 .env 同名键）。 */
  function credentials(entryId) {
    const saved = registry.secrets.get(entryId)
    const env = (name) => String(process.env[name] || '').trim()
    const webhook = saved.webhook || env(cfg.feishuWebhookEnv) || ''
    const app = {
      appId: saved.appId || env('FEISHU_APP_ID') || '',
      appSecret: saved.appSecret || env('FEISHU_APP_SECRET') || '',
      chatId: saved.chatId || env('FEISHU_CHAT_ID') || '',
    }
    return {
      webhook,
      secret: saved.secret || '',
      app,
      source: webhook ? 'secrets.json/env-webhook'
        : (app.appId && app.appSecret && app.chatId ? 'env-feishu-app' : 'unconfigured'),
    }
  }

  /**
   * v0.4.133（用户指令：飞书没配置就不工作 / 默认关闭）：这条条目现在有没有可用的飞书通道。
   * 返回 { usable, why }——usable=false 且 why='off' 表示开关关着；why='unconfigured' 表示
   * 开了但既没 webhook 也没齐 app_id+app_secret+chat_id（旧项目常见：配置里 enabled=true，
   * secrets 里什么都没有）。
   * 语义边界：没配置 ≠ 发送失败。前者静默跳过、不建阻塞日志；后者才要报警。
   */
  function channelOf(entryId, nc, fc) {
    if (nc.enabled === false) return { usable: false, why: 'off', reason: 'notify.enabled=false' }
    if (fc.enabled === false) return { usable: false, why: 'off', reason: 'notify.feishu.enabled=false' }
    const cred = credentials(entryId)
    const mode = String(fc.mode || 'auto')
    const appReady = Boolean(cred.app.appId && cred.app.appSecret && cred.app.chatId)
    if (mode === 'webhook') return cred.webhook ? { usable: true, why: '', cred } : { usable: false, why: 'unconfigured', reason: '未配置飞书 webhook', cred }
    if (mode === 'app') return appReady ? { usable: true, why: '', cred } : { usable: false, why: 'unconfigured', reason: '未配置企业应用凭据（FEISHU_APP_ID / FEISHU_APP_SECRET / FEISHU_CHAT_ID）', cred }
    return (cred.webhook || appReady) ? { usable: true, why: '', cred }
      : { usable: false, why: 'unconfigured', reason: `未配置飞书通知（webhook 或企业应用凭据；环境变量 ${cfg.feishuWebhookEnv} / FEISHU_APP_ID…）`, cred }
  }

  function buildPayload(text, secret, atAll, atOpenIds) {
    let content = String(text || '')
    if (atAll === true) content += '\n<at user_id="all">所有人</at>'
    for (const id of Array.isArray(atOpenIds) ? atOpenIds : []) {
      if (id) content += `\n<at user_id="${String(id)}">${String(id)}</at>`
    }
    const payload = { msg_type: 'text', content: { text: content } }
    if (secret) {
      const timestamp = Math.floor(Number(clock()) / 1000)
      payload.timestamp = String(timestamp)
      payload.sign = feishuSign(secret, timestamp)
    }
    return payload
  }

  async function postFeishu(entry, text, { force = false } = {}) {
    const config = registry.readConfig(entry)
    const nc = config.config?.notify || {}
    const fc = nc.feishu || {}
    if (!force && (nc.enabled === false || fc.enabled === false)) {
      return { ok: false, reason: 'notify.feishu.enabled=false', configured: false, skipped: true, skippedInert: true, channel: 'off' }
    }
    const cred = credentials(entry.id)
    const mode = String(fc.mode || 'auto')

    // 企业应用通道：mode=app 强制；mode=auto 且没有 webhook 但企业凭据齐 → 走企业应用。
    const wantApp = mode === 'app' || (mode === 'auto' && !cred.webhook && cred.app.appId && cred.app.appSecret && cred.app.chatId)
    if (wantApp) {
      if (!cred.app.appId || !cred.app.appSecret || !cred.app.chatId) {
        return { ok: false, reason: '企业应用模式缺凭据（需 FEISHU_APP_ID / FEISHU_APP_SECRET / FEISHU_CHAT_ID）', configured: false }
      }
      const r = await appSendText({ ...cred.app, text: String(text || '') })
      return { ...r, signed: false, source: cred.source, mode: 'app', configured: true }
    }

    if (!cred.webhook) {
      return {
        ok: false,
        reason: `未配置飞书通知（webhook 或企业应用凭据；环境变量 ${cfg.feishuWebhookEnv} / FEISHU_APP_ID…）`,
        configured: false,
      }
    }
    // v0.4.93（T-01）：发送前复查——拦住旧存量错配置（保存校验上线前已写入的地址）。
    // error 级直接拒绝，不发请求；不回显地址原文。
    const check = checkWebhookUrl(cred.webhook)
    if (check.level === 'error') {
      log(`[notify] ${entry.id} webhook 地址未通过校验（${check.reason}），已拦截本次发送`)
      return { ok: false, reason: `webhook 地址未通过校验：${check.reason}`, configured: true, blocked: true }
    }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), cfg.feishuTimeoutMs || 8000)
    try {
      const payload = buildPayload(text, cred.secret, fc.atAll, fc.atOpenIds)
      const res = await fetch(cred.webhook, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: controller.signal,
      })
      const body = await res.text().catch(() => '')
      let parsed = null
      let parseFailed = false
      try { parsed = JSON.parse(body) } catch { parseFailed = true }
      // 飞书 webhook 即使 HTTP 200 也可能业务失败（code != 0 / StatusCode != 0）。
      /* v0.4.121（审计中等）：旧写法 `!parsed ||` 让「响应不是 JSON（网关错误页/空正文）」也判 businessOk=true，
       * 配合 res.ok=true 就整体 ok——真实发送结果未知却记成已送达，去重记录照样写、人工可能永远看不到这条通知。
       * 现在非 JSON 一律按业务失败处理（fail-close），失败信息里带上正文片段便于排查。 */
      const businessOk = !parseFailed && (parsed.code === 0 || parsed.StatusCode === 0
        || (parsed.code === undefined && parsed.StatusCode === undefined))
      return {
        ok: res.ok && businessOk,
        status: res.status, body: String(body).slice(0, 400),
        businessOk, signed: Boolean(cred.secret), source: cred.source, mode: 'webhook', configured: true,
        reason: businessOk ? '' : `飞书业务失败: ${String(parsed?.msg || parsed?.StatusMessage || body).slice(0, 200)}`,
      }
    } catch (error) {
      return { ok: false, reason: String(error && error.message || error), configured: true, signed: Boolean(cred.secret), source: cred.source }
    } finally { clearTimeout(timer) }
  }

  function titleOf(kind) { return EVENT_TITLES[kind] || '插件通知' }

  /**
   * 通知人工 / 事件。返回 {sent, reason, feishu, dsh, records}；
   * 不修改 runtime.phase（由 engine 统一改），只产出去重记录供 engine 落盘。
   */
  async function notify({ entry, runtime, kind = 'human_request', text = '', question = '', updateKey = '' } = {}) {
    const config = registry.readConfig(entry)
    const nc = config.config?.notify || {}
    const fc = nc.feishu || {}
    const allowed = Array.isArray(fc.events) ? fc.events : []
    /* v0.4.93（T-27）：飞书事件订阅只决定**飞书**发不发，不再连带关闭 DSH 提问卡。
     * 旧实现未订阅就在这里提前 return，后面 host.askUser（DSH 提问卡）根本不会执行——
     * 用户取消 human_request 的飞书订阅只是想「飞书别发」，结果 DSH 里也收不到提问卡，
     * 人工只能靠翻运行日志才能发现任务在等。提问卡与订阅是两个独立通道：
     * 订阅管飞书，提问卡跟 question 走（有 question 且 dshBuiltin!==false 就弹）。
     * 未订阅时飞书通道跳过（feishuSubscribed=false），DSH 通道照常；
     * 返回值里两个通道的结果分别写明（feishu.reason 说明被订阅挡下）。 */
    const feishuSubscribed = kind === 'test' || kind === 'summary' || allowed.includes(kind)
    /* v0.4.19s：summary 是人工显式点按钮触发的汇总反馈，即使未勾选订阅也强制送达。 */
    /* v0.4.133：关掉的通道是「静默跳过」而不是「发送失败」——带上 skippedInert，
     * engine.toHuman 据此不再写 runStatusNote 失败文案、不再记 human_request_notify_failed
     * 阻塞日志（旧实现把「没配飞书」当失败，015 里刷了 70 条误导性阻塞）。 */
    if (nc.enabled === false && kind !== 'test' && kind !== 'summary') {
      const off = { ok: false, reason: 'notify.enabled=false', skipped: true, skippedInert: true, configured: false, channel: 'off' }
      return { sent: false, reason: 'notify.enabled=false', feishu: off, dsh: { ok: false, reason: 'skipped' }, skipped: true, skippedInert: true, configured: false, channel: 'off', records: [] }
    }

    const stamp = iso(clock)
    /* v0.4.121（审计轻微）：dedupeHours 显式填 0 表示「不做同文窗口去重」，旧写法 || 6 把 0 吞成 6。 */
    const dedupeCfg = Number(fc.dedupeHours)
    const dedupeHours = Number.isFinite(dedupeCfg) && dedupeCfg >= 0 ? dedupeCfg : 6
    const textKey = `${kind}:${md5(String(text || question || '').slice(0, 200))}`
    const permanentKey = updateKey ? `update:${updateKey}:${kind}` : ''
    /* v0.4.73（文档契约补齐）：summary 不去重——人工每次显式点击都应送达， PermanentKey
     * 虽因 Date.now() 天然唯一，但 6h 同文窗口仍会吞掉内容相同的二次点击。 */
    const noDedupe = kind === 'summary'
    const history = Array.isArray(runtime.notifyHistory) ? runtime.notifyHistory : []
    if (!noDedupe && permanentKey && history.some(h => h && h.permanentKey === permanentKey)) {
      /* v0.4.133：去重也**不是**发送失败——这一条此前已经通知过了。旧实现返回裸 sent:false，
       * engine.toHuman 会当成「通知没送出去」写失败文案+阻塞日志，与事实相反。 */
      return { sent: false, reason: '同一更新已通知过（永久键去重）', skipped: true, skippedInert: true, deduped: true, configured: true, channel: 'dedupe', records: [] }
    }
    const cutoff = Number(clock()) - dedupeHours * 3600000
    /* v0.4.54（缺陷修复）：原代码读 h.atIso，但记录写入的字段一直是 `at`
     * （全库核对 atIso 仅此一处、写入端从不写它）→ 时间窗口去重永久失效。
     * 统一读 `at`，兼容历史/外部写入的 atIso（双读）；解析失败按 0 处理——
     * 读不出时间的旧记录不参与去重（保守，不误吞新通知）。 */
    const stampOf = (h) => {
      const raw = h && (h.at || h.atIso)
      if (!raw) return 0
      const n = Date.parse(raw)
      return Number.isFinite(n) ? n : 0
    }
    /* v0.4.73（缺陷修复）：同文窗口只认「已送达」的记录——失败尝试（feishuOk=false /
     * dshOk=false）也写进 notifyHistory（审计需要，status 显示最近 5 条），但旧去重一并命中
     * → 送达失败后同一事件 6h 内的重试全被吞（对 human_request 最致命：人永远收不到，
     * 任务还在等）。permanentKey 永久去重保持「不看送达与否」——它的场景（inject-fail /
     * timeout 等待）是 per-tick 节奏，失败重试会造成 tick 级风暴（4.19y 教训），且 engine
     * 的 timeout 去重直接消费 permanentKey 记录（engine.js notifyHistory.some）。 */
    /* T-97（docs/50）：「任务完成」不进同文窗口，只按上面的永久键去重——它的 updateKey 是进度文档内容的指纹，
     * 同一次完成不会重发。同一个任务重新开始后再次完成，文案常和上次一字不差（「任务已完成（DONE n）」的 n 是模型写的），
     * 2026-11-20 真机串行复测里第二次完成就被 6h 窗口吞掉了。 */
    if (!noDedupe && kind !== 'done' && history.some(h => h && h.textKey === textKey && stampOf(h) > cutoff
      && (h.feishuOk === true || h.dshOk === true))) {
      return { sent: false, reason: `同文 ${dedupeHours}h 内已通知`, skipped: true, skippedInert: true, deduped: true, configured: true, channel: 'dedupe', records: [] }
    }

    const title = titleOf(kind)
    const header = `[dsh-task-pilot] ${title}`
    const body = [header, `条目：${entry.displayName}（${entry.id}）`, `轮次：${runtime.round ?? 0}`, '', String(text || '')].filter(Boolean).join('\n')

    /* v0.4.73：summary 强制送达——feishu.enabled=false / notify.enabled=false 不再拦截人工显式的汇总发送。
     * v0.4.93（T-27）：force 之外再加 feishuSubscribed 闸——未订阅的事件**只跳过飞书**，
     * 不再影响后面的 DSH 提问卡。 */
    /* v0.4.133（用户指令：飞书没配置就不工作 + 默认关闭）：先判通道可用性再决定发不发。
     * 关掉 / 没配凭据 → 静默跳过，不发请求、不写失败日志；
     * test（人工点连通性测试）和 summary（人工点汇总）仍强制走 postFeishu，
     * 由它回报到底缺哪个字段——那是诊断，不是故障噪音。 */
    const forcedKind = kind === 'test' || kind === 'summary'
    let feishu
    if (!feishuSubscribed) {
      feishu = { ok: false, reason: `事件 ${kind} 未订阅（仅跳过飞书，DSH 提问卡不受影响）`, skippedBySubscription: true, skipped: true, configured: false, channel: 'off' }
    } else {
      const ch = channelOf(entry.id, nc, fc)
      if (!forcedKind && !ch.usable) {
        feishu = { ok: false, reason: ch.reason, skipped: true, skippedInert: true, configured: false, channel: ch.why === 'off' ? 'off' : 'unconfigured' }
      } else {
        feishu = await postFeishu(entry, body, { force: forcedKind })
      }
    }
    let dsh = { ok: false, reason: 'skipped' }
    const dshAttempted = Boolean(question) && nc.dshBuiltin !== false && kind !== 'test'
    if (dshAttempted) {
      dsh = await host.askUser({ header: title, question })
    }
    const records = [{ at: stamp, kind, textKey, permanentKey, feishuOk: feishu.ok, dshOk: dsh.ok }]
    if (kind === 'human_request' || kind === 'stalled' || kind === 'error') {
      records.push({ at: stamp, kind: 'human_flag', key: textKey })
    }
    log(`[notify] ${title} entry=${entry.id} feishu=${feishu.ok} dsh=${dsh.ok}${feishu.skippedInert ? ' (飞书跳过：未启用/未配置)' : ''}`)
    /* T-27：reason 只描述飞书通道；两个通道的结果在 feishu / dsh 字段里分别可见。
     * v0.4.133：把「有意跳过」上提到顶层供 engine 判读，不去猜 reason 文案。
     * 三种有意跳过——通道关/没配（skippedInert）、事件未订阅（skippedBySubscription）、
     * 去重命中（deduped）——都不算失败；但若 DSH 提问卡真试过又失败，那才是真失败，
     * 此时 reason 取提问卡的原因，别拿「飞书没配」冒充故障。 */
    const feishuSkipped = Boolean(feishu.skipped || feishu.skippedBySubscription)
    const delivered = Boolean(feishu.ok || dsh.ok)
    return {
      sent: delivered,
      reason: feishu.ok ? ''
        : (feishuSkipped && dshAttempted && !dsh.ok ? String(dsh.reason || 'DSH 提问卡未送达') : String(feishu.reason || dsh.reason || '')),
      feishu, dsh, records,
      /* 只有「两路都没送到、且都不是有意跳过或压根没试」才算失败。 */
      skipped: !delivered && feishuSkipped && !dshAttempted,
      skippedInert: Boolean(feishu.skippedInert),
      configured: feishu.configured !== false,
    }
  }

  /** 连通性测试：回报缺哪个字段、走哪条通道、HTTP 与业务结果。 */
  async function test(entry) {
    const config = registry.readConfig(entry)
    const fc = config.config?.notify?.feishu || {}
    const cred = credentials(entry.id)
    const fields = {
      webhookSet: Boolean(cred.webhook),
      webhookTail: cred.webhook ? String(cred.webhook).slice(-8) : '',
      secretSet: Boolean(cred.secret),
      appIdSet: Boolean(cred.app.appId),
      appSecretSet: Boolean(cred.app.appSecret),
      chatIdSet: Boolean(cred.app.chatId),
      chatIdTail: cred.app.chatId ? String(cred.app.chatId).slice(-6) : '',
    }
    const mode = String(fc.mode || 'auto')
    const missing = []
    if (mode === 'app' || (!cred.webhook && (cred.app.appId || cred.app.appSecret || cred.app.chatId))) {
      if (!cred.app.appId) missing.push('FEISHU_APP_ID')
      if (!cred.app.appSecret) missing.push('FEISHU_APP_SECRET')
      if (!cred.app.chatId) missing.push('FEISHU_CHAT_ID')
      if (missing.length) {
        return { ok: false, mode, fields, missing, reason: `企业应用模式缺环境变量：${missing.join(' / ')}（在现役项目总管 .env 里已有，重启 DSH 后即可读到）`, hint: '' }
      }
    } else if (!cred.webhook) {
      return { ok: false, mode, fields, missing: ['webhook'], reason: '未配置 webhook，也未配置企业应用凭据', hint: '界面填 webhook，或让 DSH 能读到现役 .env 的 FEISHU_APP_* 环境变量' }
    }
    const r = await postFeishu(entry, `[dsh-task-pilot] 连通性测试（条目 ${entry.displayName}）`, { force: true })
    return { ok: r.ok, mode: r.mode || mode, fields, missing, status: r.status, body: r.body, businessOk: r.businessOk, reason: r.reason, hint: r.ok ? '测试消息已发出，请到飞书群确认' : '' }
  }

  return { notify, test, postFeishu, credentials, titleOf }
}
