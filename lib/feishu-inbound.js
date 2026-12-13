/**
 * feishu-inbound.js — 飞书收消息（T-92，docs/52）。
 *
 * 任务里勾了「飞书收消息」（notify.feishu.inbound）、并在插件里填全企业自建应用的 App ID、App Secret、群 chat_id，
 * 插件就用飞书长连接收这个群里 @机器人 的消息，只执行只读命令：状态 / 汇总 N 小时 / 帮助。
 *
 * 只用插件里保存的凭据（secrets.json），不读环境变量：环境变量里那组可能正被别的程序用同一个应用连着，
 * 飞书会把事件随机分给同一应用的多条连接，两边都收不全。
 * 每 30 秒（以及保存配置后）按登记表对一次：要的应用连上，不要的断开；同一个应用的多个任务共用一条连接。
 * 过滤：群 chat_id 对得上、群聊、人发的、10 分钟内、@ 了本机器人；按 message_id 去重；
 * 每个群 10 分钟最多处理 20 条；同一个任务的汇总一次只生成一份。
 */
import { createLongConnection, FEISHU_DOMAIN } from './feishu-longconn.js'
import { tenantToken } from './notify.js'
import {
  parseCommand, textOfMessage, selectEntry, pickErrorText, statusText, statusListText, helpText, beijingTime,
  CONTROL_TEXT, SUMMARY_MAX_HOURS,
} from './pure/feishu-command.js'

const SYNC_MS = 30 * 1000
const MAX_AGE_MS = 10 * 60 * 1000
const RATE_WINDOW_MS = 10 * 60 * 1000
const RATE_MAX = 20
const SEEN_MAX = 500
const BOT_INFO_TTL_MS = 6 * 3600 * 1000
const COMMAND_ZH = {
  help: '帮助', control: '控制类命令（只回提示，不执行）', status: '状态', summary: '汇总',
  'bad-hours': '汇总（小时数不对）', unknown: '看不懂的命令',
}

const describe = (error) => String(error?.message || error || '未知错误').slice(0, 200)

async function feishuJson(fetchImpl, url, { method = 'GET', token, body, timeoutMs = 20000 } = {}) {
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), timeoutMs)
  try {
    const res = await fetchImpl(url, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json; charset=utf-8' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: ctl.signal,
    })
    const data = await res.json().catch(() => ({}))
    return { res, data }
  } finally {
    clearTimeout(timer)
  }
}

export function createFeishuInbound({
  registry, engine, log = () => {},
  fetchImpl = fetch, domain = FEISHU_DOMAIN, connectionFactory = createLongConnection,
  now = () => Date.now(), syncMs = SYNC_MS,
} = {}) {
  const apps = new Map() // appId -> { appSecret, conn, botOpenId, botAt, entries: [{ id, chatId }] }
  const seen = new Map()
  const rate = new Map()
  const busy = new Set()
  const last = new Map()
  let timer = null
  let started = false

  const say = (message) => log(`[feishu-inbound] ${message}`)

  function feishuOf(entry) {
    try { return registry.readConfig(entry)?.config?.notify?.feishu || null } catch { return null }
  }

  function wanted() {
    const out = new Map()
    for (const entry of registry.list()) {
      if (feishuOf(entry)?.inbound !== true) continue
      const s = registry.secrets.get(entry.id) || {}
      if (!s.appId || !s.appSecret || !s.chatId) continue
      const app = out.get(s.appId) || { appSecret: s.appSecret, entries: [] }
      if (app.appSecret !== s.appSecret) continue
      app.entries.push({ id: entry.id, chatId: s.chatId })
      out.set(s.appId, app)
    }
    return out
  }

  function sync() {
    if (!started) return
    let want
    try { want = wanted() } catch (error) {
      say(`读取配置失败：${describe(error)}`)
      return
    }
    for (const [appId, app] of apps) {
      const w = want.get(appId)
      if (w && w.appSecret === app.appSecret) continue
      app.conn.stop()
      apps.delete(appId)
      say('一个应用不再需要收消息，已断开长连接')
    }
    for (const [appId, w] of want) {
      let app = apps.get(appId)
      if (!app) {
        app = { appSecret: w.appSecret, botOpenId: '', botAt: 0, entries: [] }
        const self = app
        app.conn = connectionFactory({
          appId, appSecret: w.appSecret, domain, fetchImpl,
          onEvent: (event) => onEvent(appId, self, event),
          log: (level, message) => say(message),
        })
        apps.set(appId, app)
        app.conn.start()
      }
      app.entries = w.entries
    }
  }

  async function tokenOf(appId, app) {
    const token = await tenantToken({ appId, appSecret: app.appSecret, fetchImpl })
    if (!token) throw new Error('tenant_access_token 获取失败（检查 App ID / App Secret）')
    return token
  }

  async function botOpenIdOf(appId, app) {
    if (app.botOpenId && now() - app.botAt < BOT_INFO_TTL_MS) return app.botOpenId
    const { res, data } = await feishuJson(fetchImpl, `${domain}/open-apis/bot/v3/info`, { token: await tokenOf(appId, app) })
    const openId = data?.bot?.open_id
    if (data?.code !== 0 || !openId) throw new Error(`取机器人信息失败：code ${data?.code ?? res.status}`)
    app.botOpenId = String(openId)
    app.botAt = now()
    return app.botOpenId
  }

  async function reply(appId, app, messageId, text) {
    const { res, data } = await feishuJson(fetchImpl, `${domain}/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/reply`, {
      method: 'POST', token: await tokenOf(appId, app), body: { msg_type: 'text', content: JSON.stringify({ text: String(text) }) },
    })
    if (data?.code !== 0) throw new Error(`回复失败：code ${data?.code ?? res.status}${data?.msg ? ` ${String(data.msg).slice(0, 80)}` : ''}`)
  }

  function remember(messageId) {
    seen.set(messageId, now())
    while (seen.size > SEEN_MAX) seen.delete(seen.keys().next().value)
  }

  function allow(chatId) {
    const t = now()
    const recent = (rate.get(chatId) || []).filter(at => t - at < RATE_WINDOW_MS)
    const ok = recent.length < RATE_MAX
    if (ok) recent.push(t)
    rate.set(chatId, recent)
    return ok
  }

  function record(ids, kind, ok, reason) {
    const item = { at: now(), command: kind, ok, reason }
    for (const id of ids) {
      last.set(id, item)
      const entry = registry.get(id)
      if (!entry) continue
      const text = `飞书群里 @机器人：${COMMAND_ZH[kind] || kind}${ok ? '，已回复' : `，失败：${reason}`}`
      try { engine.logEvent(entry, 'feishu-inbound', { at: new Date(item.at).toISOString(), command: kind, ok, reason, text }) } catch {}
    }
  }

  function boundItems(bound) {
    let list = []
    try { list = engine.listStatus().entries || [] } catch {}
    return list.filter(it => bound.some(b => b.id === it.id))
  }

  async function summarize(appId, app, msg, item, hours) {
    const name = item.displayName || item.id
    if (busy.has(item.id)) return `「${name}」上一份汇总还在生成，请稍后再发。`
    busy.add(item.id)
    try {
      const span = hours === null ? '的汇总（时长按面板里的设置）' : hours === 0 ? '当前快照的汇总' : `最近 ${hours} 小时的汇总`
      await reply(appId, app, msg.message_id, `收到，正在生成「${name}」${span}，稍等…`)
      const r = await engine.composeSummary(item.id, hours === null ? {} : { hours })
      return r?.ok ? r.text : `汇总没生成出来：${describe(r?.reason)}`
    } finally {
      busy.delete(item.id)
    }
  }

  async function handle(appId, app, msg, text, bound) {
    const cmd = parseCommand(text)
    const items = boundItems(bound)
    const names = items.map(it => it.displayName || it.id)
    let targets = bound.map(b => b.id)
    let out = ''
    try {
      if (cmd.kind === 'help') out = helpText(names)
      else if (cmd.kind === 'unknown') out = `没看懂这条命令。\n${helpText(names)}`
      else if (cmd.kind === 'control') out = CONTROL_TEXT
      else if (cmd.kind === 'bad-hours') out = `小时数要是 0 到 ${SUMMARY_MAX_HOURS} 的整数，例如「汇总 3 小时」；0 表示只看当前快照。`
      else if (cmd.kind === 'status' && !cmd.name) out = items.length ? statusListText(items, { now: now() }) : '没读到任务状态，请到 DSH 面板查看。'
      else {
        const sel = selectEntry(items, cmd.name)
        if (!sel.entry) out = pickErrorText(sel, cmd.name, items)
        else {
          targets = [sel.entry.id]
          out = cmd.kind === 'status' ? statusText(sel.entry, { now: now() }) : await summarize(appId, app, msg, sel.entry, cmd.hours)
        }
      }
      await reply(appId, app, msg.message_id, out)
      record(targets, cmd.kind, true, '')
    } catch (error) {
      record(targets, cmd.kind, false, describe(error))
      say(`处理命令失败：${describe(error)}`)
    }
  }

  async function onEvent(appId, app, event) {
    if ((event?.header?.event_type || event?.type) !== 'im.message.receive_v1') return
    const msg = event.event?.message || {}
    const messageId = String(msg.message_id || '')
    /* 2026-12-01（独立审计 B6）：去重键此前只有 message_id，且在任何过滤之前就 remember——
     * 同一 app 上其它群/非@机器人/超时消息的噪声会挤满 500 容量的 seen，把真实命令 ID 顶掉，
     * 飞书重推时重复处理。改为：① 键加 appId 前缀（多应用隔离）；② 所有过滤通过后
     * 才 remember（紧接 handle 前），噪声不再消耗 seen 名额。 */
    const seenKey = messageId ? `${String(appId || '')}|${messageId}` : ''
    if (!seenKey || seen.has(seenKey)) return
    if (msg.chat_type !== 'group' || event.event?.sender?.sender_type !== 'user') return
    const bound = app.entries.filter(e => e.chatId === msg.chat_id)
    if (!bound.length) return
    const created = Number(msg.create_time || 0)
    if (created && now() - created > MAX_AGE_MS) return
    const mentions = Array.isArray(msg.mentions) ? msg.mentions : []
    const text = textOfMessage(msg)
    if (!mentions.length || !text) return
    let botId
    try { botId = await botOpenIdOf(appId, app) } catch (error) {
      /* v0.4.121（审计中等）：token 失败时旧实现只写插件日志——发命令的人得不到任何反馈，
       * 面板「最近一条命令」也看不出异常。回复通道（reply）同样要 token，回不了消息；
       * 至少把失败记进 last/引擎日志：看起来是对机器人下的命令才记（unknown 多半是普通
       * 聊天或在 @ 别的机器人，不记，避免噪音）。 */
      say(describe(error))
      const cmd = parseCommand(text)
      if (cmd.kind !== 'unknown') record(bound.map(b => b.id), cmd.kind, false, `机器人信息获取失败：${describe(error)}`)
      return
    }
    if (!mentions.some(m => m?.id?.open_id === botId)) return
    if (!allow(msg.chat_id)) return
    remember(seenKey) // 所有过滤通过、真正要处理时才记入去重（B6：噪声不再挤占 seen）
    await handle(appId, app, msg, text, bound)
  }

  function start() {
    if (started) return
    started = true
    sync()
    timer = setInterval(sync, syncMs)
    timer.unref?.()
  }

  function stop() {
    if (!started) return
    started = false
    clearInterval(timer)
    for (const app of apps.values()) app.conn.stop()
    apps.clear()
  }

  /** 面板显示用：文字由这里拼好，前端只管展示。 */
  function statusOf(entryId) {
    const entry = entryId ? registry.get(entryId) : null
    if (!entry || feishuOf(entry)?.inbound !== true) return { enabled: false, state: 'off', text: '' }
    const base = { enabled: true }
    const s = registry.secrets.get(entry.id) || {}
    if (!s.appId || !s.appSecret || !s.chatId) {
      return { ...base, state: 'unconfigured', text: '飞书收消息：已勾选，还要在上面填全企业应用的 App ID、App Secret 和群 chat_id 并保存' }
    }
    const app = apps.get(s.appId)
    if (!started || !app) return { ...base, state: 'pending', text: '飞书收消息：等待连接（保存后 30 秒内生效）' }
    if (app.appSecret !== s.appSecret) {
      return { ...base, state: 'conflict', text: '飞书收消息：同一个 App ID 在另一个任务里填了不同的 App Secret，这个任务没接上' }
    }
    const st = app.conn.status()
    const lastCmd = last.get(entry.id)
    const tail = lastCmd
      ? `；最近一条命令 ${beijingTime(lastCmd.at)}「${COMMAND_ZH[lastCmd.command] || lastCmd.command}」${lastCmd.ok ? '已回复' : `失败：${lastCmd.reason}`}`
      : ''
    const retry = st.nextRetryAt ? `，${beijingTime(st.nextRetryAt)} 前后重试` : ''
    const text = st.state === 'connected' ? `飞书收消息：已连上${tail}`
      : st.state === 'failed' ? `飞书收消息：连不上（${st.lastError}）${retry}。请核对 App ID / App Secret，以及应用是否开了机器人能力和长连接事件订阅`
        : st.state === 'reconnecting' ? `飞书收消息：连接断了${st.lastError ? `（${st.lastError}）` : ''}${retry}${tail}`
          : '飞书收消息：正在连接…'
    return { ...base, state: st.state, text, lastError: st.lastError, lastEventAt: st.lastEventAt, lastCommand: lastCmd || null }
  }

  return { start, stop, sync, statusOf }
}
