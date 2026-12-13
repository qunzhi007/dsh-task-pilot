/**
 * 会话没在 DSH 里加载时的提醒文案（T-100，docs/55）。
 *
 * DSH 重启后，任务绑定的会话要在 DSH 里点开一次才会加载；没加载时宿主拒收派发，
 * host.followup 返回 reason='session not live'。会话被删了也是这个原因，宿主分不出来，文案两种都管。
 */
export const SESSION_NOT_LIVE = 'session not live'

export function isSessionNotLive(reason) {
  return String(reason || '') === SESSION_NOT_LIVE
}

const OPEN_HINT = '请在 DSH 的会话列表里点开这个任务的会话'

/**
 * bootClock 是插件这次启动的「时:分」，要写进正文：通知的同文去重按正文算（6 小时），
 * 正文每次一样的话，6 小时内再重启一次就不提醒了。
 */
export function sessionNotLoadedTexts({ displayName = '', bootClock = '' } = {}) {
  const name = String(displayName || '').trim() || '未命名任务'
  return {
    lastError: `会话没在 DSH 里加载，派发被拒：${OPEN_HINT}`,
    text: `任务「${name}」的会话没在 DSH 里加载，插件派发不进去${bootClock ? `（插件 ${bootClock} 启动）` : ''}。`,
    question: `DSH 重启后，会话要点开一次才能收消息。${OPEN_HINT}，点开后插件会自动接着派发；`
      + '如果任务已经自动暂停，再在面板点「继续」。如果这个会话已经删了，请在面板里给任务重新绑定会话。',
    pauseWhy: `会话一直没在 DSH 里加载，${OPEN_HINT}`,
    pauseQuestion: `项目 ${name} 的会话一直没在 DSH 里加载，已自动暂停。${OPEN_HINT}，然后在面板点「继续」。`,
  }
}

/** 每次插件启动、每个会话一个键：同一次启动里只提醒一次，下次重启还会再提醒。 */
export function sessionNotLoadedKey(sessionId, bootedAt) {
  return `session-not-loaded-${sessionId}-${bootedAt}`
}

/** 本机时区的「时:分」；不是有效时间时返回空串。 */
export function clockText(ms) {
  const d = new Date(Number(ms))
  if (!Number.isFinite(d.getTime())) return ''
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}
