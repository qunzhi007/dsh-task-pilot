/**
 * pure/runtime-controls.js — 运行态判定纯函数（v0.4.88，批次 D3）。
 *
 * 从 engine.js 抽出的零依赖判定（行为逐字保持，主链只改 import）：
 *  - injectStormAction：注入连击的动作分发（notify/pause-notify/paused-quiet/quiet）；
 *  - pauseKind 三态切换：markPaused/markRunning/markStopped（v0.4.37 的运行态统一出口）；
 *  - roundInFlight：点暂停这一刻正在跑的轮次（T-89）。
 * 纯函数：不读写文件、不碰 registry/clock；入参显式、返回值可断言。
 */

/**
 * 注入连击动作（原 engine.js:58-62，行为不变）：
 *  'notify'       — 第 3 次失败：发一条提醒（键含 sessionId，去重）；
 *  'pause-notify' — 达到上限：自动暂停 + 唯一一条暂停通知；
 *  'paused-quiet' — 已暂停/停止态：静默；
 *  'quiet'        — 3 < n < 上限：已被首条提醒覆盖，静默重试。
 */
export function injectStormAction(n, limit, runStatus) {
  if (runStatus === 'paused' || runStatus === 'stopped') return 'paused-quiet'
  if (n === 3) return 'notify'
  if (n >= limit) return 'pause-notify'
  return 'quiet'
}

const PASSIVE_PHASES = new Set(['stopped', 'done', 'failed', 'waiting_human'])

/**
 * 点暂停这一刻正在跑的轮次号，没有就是 0（T-89）。
 * 最后一次派发（含输出上限续写）晚于最后一次轮次结束，才算还在跑；两个时间都是 ISO 串，直接比大小。
 */
export function roundInFlight(runtime) {
  const rt = runtime || {}
  if (!String(rt.sessionId || '').trim() || PASSIVE_PHASES.has(String(rt.phase || ''))) return 0
  if (!(String(rt.lastInjectedAt || '') > String(rt.lastTurnEndAt || ''))) return 0
  return Math.max(0, Math.floor(Number(rt.round) || 0))
}

function applyTransition(runtime, status, pauseKind, note, stamp, drainRound = 0) {
  runtime.runStatus = status
  runtime.pauseKind = pauseKind
  runtime.pauseKindChangedAt = stamp
  runtime.runStatusChangedAt = stamp
  runtime.pauseDrainRound = drainRound
  if (note) runtime.runStatusNote = note
  return runtime
}

/**
 * 人工暂停 vs 自动暂停（v0.4.37）：manual 只冻结后续派发（纠偏照常），
 * auto 表示「没有该继续的活」（代答一并交还人工）。其余 kind 一律归 auto（fail-safe）。
 * T-89：人工暂停时代答只做完正在跑的那一轮。drainRound 是那一轮的轮次号，引擎在这一轮结束时清零；
 * 0 表示没有在跑的轮次，代答马上交还 DSH。自动暂停、继续、停止都清零。
 */
export function markPaused(runtime, kind, note, stamp, drainRound = 0) {
  return applyTransition(runtime, 'paused', kind === 'manual' ? 'manual' : 'auto', note, stamp,
    kind === 'manual' ? Math.max(0, Math.floor(Number(drainRound) || 0)) : 0)
}

export function markRunning(runtime, note, stamp) {
  return applyTransition(runtime, 'running', '', note, stamp)
}

export function markStopped(runtime, note, stamp) {
  return applyTransition(runtime, 'stopped', '', note, stamp)
}
