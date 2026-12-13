/**
 * feishu-command.js — 飞书群里 @机器人 的只读命令（T-92，docs/52）。纯函数，不碰网络和文件。
 *
 * 只认「状态」「汇总 N 小时」和「帮助」。继续 / 暂停这类会改任务状态的词一律不执行，
 * 回一句去 DSH 面板操作（负责人定的：飞书这边只读）。
 * 状态文字只用 listStatus 里的名称、运行态、轮次、阶段、待人工计数、最近错误、下一步建议，
 * 不带项目目录和会话标识。
 */

export const PHASE_ZH = {
  idle: '空闲（未开始）', running: '运行中', execution_injected: '已注入指令·执行中',
  waiting_human: '等待人工处理', paused: '已暂停', stopped: '已停止',
  done: '任务已完成', failed: '异常失败', stalled: '空转停摆',
}
export const RUN_ZH = { running: '运行中', paused: '已暂停', stopped: '已停止' }
export const SUMMARY_MAX_HOURS = 72
export const CONTROL_TEXT = '飞书里只能查状态、要汇总；继续、暂停、停止这类操作请到 DSH 插件面板里点。'

const CONTROL_WORDS = /^(继续|暂停|停止|停下|开始|启动|恢复|重启|重跑|中止|终止|取消|派发|执行|跳过|批准|同意|拒绝|start|stop|pause|resume|continue)/i
const RECENT = '(?:最近|近|过去)?'

const clip = (s, n) => {
  const t = String(s || '').replace(/\s+/g, ' ').trim()
  return t.length > n ? `${t.slice(0, n)}…` : t
}
const norm = (s) => String(s || '').normalize('NFKC').toLowerCase().replace(/\s+/g, '')
const nameOf = (item) => String(item?.displayName || item?.id || '')

/** 去掉飞书在文本里留的 @ 占位（@_user_1 / @_all），全角转半角。 */
export function stripMentions(text) {
  return String(text || '').normalize('NFKC').replace(/@_user_\d+|@_all/g, ' ').replace(/\s+/g, ' ').trim()
}

/** 取消息正文：纯文本取 text；富文本（post）把各段文字拼起来；图片、文件等返回空串。 */
export function textOfMessage(message) {
  let content
  try { content = JSON.parse(message?.content || '{}') } catch { return '' }
  if (message?.message_type === 'text') return String(content?.text || '')
  if (message?.message_type !== 'post') return ''
  const body = Array.isArray(content?.content) ? content : Object.values(content || {}).find(v => Array.isArray(v?.content)) || {}
  return (body.content || []).flat().filter(n => n && n.tag === 'text').map(n => String(n.text || '')).join(' ')
}

function parseSummary(rest) {
  let hours = null
  let name = rest
  const unit = rest.match(new RegExp(`${RECENT}\\s*(\\d+(?:\\.\\d+)?)\\s*(?:个\\s*)?(?:小时|钟头|hours?|hrs?|h)(?![a-z])`, 'i'))
  if (unit) {
    hours = Number(unit[1])
    name = `${rest.slice(0, unit.index)} ${rest.slice(unit.index + unit[0].length)}`
  } else {
    const bare = rest.match(new RegExp(`^${RECENT}\\s*(\\d+(?:\\.\\d+)?)$`))
    if (bare) {
      hours = Number(bare[1])
      name = ''
    }
  }
  name = name.replace(/\s+/g, ' ').trim()
  if (hours !== null && !(Number.isInteger(hours) && hours >= 0 && hours <= SUMMARY_MAX_HOURS)) return { kind: 'bad-hours', hours }
  return { kind: 'summary', name, hours }
}

/** 解析一条去掉 @ 之后的命令。kind：help / control / status / summary / bad-hours / unknown。 */
export function parseCommand(raw) {
  const t = stripMentions(raw)
  if (!t || /^(帮助|help|菜单|命令|\?)$/i.test(t)) return { kind: 'help' }
  if (CONTROL_WORDS.test(t)) return { kind: 'control' }
  let m = t.match(/^(?:查看状态|查状态|状态|进度)\s*(.*)$/)
  if (m) return { kind: 'status', name: m[1].trim() }
  m = t.match(/^(?:汇总|总结)(?:分析)?\s*(.*)$/)
  if (m) return parseSummary(m[1].trim())
  return { kind: 'unknown' }
}

/** 在本群绑定的任务里挑一个：没给名字且只有一个就是它；给了名字先全名匹配、再唯一包含匹配。 */
export function selectEntry(entries, name = '') {
  const list = Array.isArray(entries) ? entries : []
  const key = norm(name)
  if (!key) return list.length === 1 ? { entry: list[0] } : { entries: list }
  const exact = list.filter(e => norm(nameOf(e)) === key || e.id === name)
  if (exact.length === 1) return { entry: exact[0] }
  const partial = list.filter(e => norm(nameOf(e)).includes(key))
  if (partial.length === 1) return { entry: partial[0] }
  return partial.length ? { entries: partial } : { entries: [], notFound: true }
}

export function pickErrorText(sel, name, all = []) {
  const names = (sel.notFound ? all : sel.entries).map(nameOf).filter(Boolean)
  const listed = names.length ? `「${names.slice(0, 10).join('」「')}」` : '（无）'
  if (sel.notFound) return `没找到叫「${clip(name, 30)}」的任务。本群的任务：${listed}`
  return `对应的任务不止一个：${listed}。请在命令后面加任务名，例如「状态 ${names[0] || '任务名'}」。`
}

export function beijingTime(ms) {
  const d = new Date(Number(ms) + 8 * 3600 * 1000)
  const p = (x) => String(x).padStart(2, '0')
  return `${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`
}

const pendingOf = (item) => Number(item.openBlockCount || 0) + Number(item.openHumanRequestCount || 0)

function runText(item) {
  const run = RUN_ZH[item.runStatus] || clip(item.runStatus, 20) || RUN_ZH.stopped
  return item.runStatus === 'paused' && item.pauseKind === 'manual' ? `${run}（人工暂停）` : run
}

function phaseText(item) {
  return PHASE_ZH[item.phase] || clip(item.phase, 20) || PHASE_ZH.idle
}

export function statusText(item, { now = Date.now() } = {}) {
  const lines = [`【${nameOf(item)}】${runText(item)} · 第 ${item.round || 0} 轮 · ${phaseText(item)}`]
  if (item.enabled === false) lines.push('这个任务在面板里已停用。')
  const pending = pendingOf(item)
  if (pending) lines.push(`待人工：${pending} 项（阻塞点 ${item.openBlockCount || 0}，人工请求 ${item.openHumanRequestCount || 0}），请到 DSH 面板处理。`)
  if (item.lastError) lines.push(`最近错误：${clip(item.lastError, 120)}`)
  if (item.nextSuggestion) lines.push(`下一步建议：${clip(item.nextSuggestion, 120)}`)
  lines.push(`（北京时间 ${beijingTime(now)}）`)
  return lines.join('\n')
}

export function statusListText(items, { now = Date.now() } = {}) {
  if (items.length === 1) return statusText(items[0], { now })
  const rows = items.map((it) => {
    const pending = pendingOf(it)
    return `· ${nameOf(it)}：${runText(it)} · 第 ${it.round || 0} 轮 · ${phaseText(it)}${pending ? ` · 待人工 ${pending} 项` : ''}`
  })
  return [`本群对应 ${items.length} 个任务：`, ...rows, '发「状态 任务名」看单个任务的详情。', `（北京时间 ${beijingTime(now)}）`].join('\n')
}

export function helpText(names = []) {
  return [
    '可以 @我 发这些（只查看，不改任务）：',
    '· 状态 —— 任务现在跑到哪、有没有待人工的事',
    `· 汇总 3 小时 —— 最近 3 小时的汇总分析（0 表示只看当前快照，最多 ${SUMMARY_MAX_HOURS}；不写小时数按面板里的设置）`,
    ...(names.length > 1 ? [`本群对应多个任务，命令后面加任务名，例如「状态 ${names[0]}」。`] : []),
    '继续、暂停这类操作请到 DSH 插件面板里点。',
  ].join('\n')
}
