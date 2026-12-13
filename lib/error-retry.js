/**
 * error-retry.js — 对话轮以 error 结束时，先在原会话里「等一会儿再试」，试够次数才转人工（S-1）。
 *
 * 为什么要有（2026-11-19 负责人 36 小时审计）：四个任务 36 小时内 13 次以 error/aborted 结束，
 * 根因几乎全是上游模型服务（额度用尽、限流、上游服务错误、流式响应中断、通道暂时不可用），
 * 不是任务本身的问题。旧行为：每一次 error 都转 waiting_human 并暂停（人工绑定的任务连换会话都不做），
 * 没人在时任务就停到有人来点「继续」。这类故障等一等基本都会好，人来了做的也只是点一下继续。
 *
 * 做法：按根因分类定等待时长（额度类等得久，瞬时故障等得短），把一条「从断点继续」的指令放进
 * runtime.pendingPrompt，到点后由 tick 的补投通道投出去（门禁、排队、每小时上限都照常生效）。
 * 不重试的：鉴权失败、上下文过大（换会话才有用，由 T-58 处理）、试满次数、配置关掉（errorRetryMax=0）。
 * 安全边界：只处理 kind=error；aborted（人按了停止）、blocked 不在这里，仍走原路径转人工。
 * T-84：一轮 completed 结束但模型返回空回答，由 empty-reply.js 认出后也走这里（调用方直接给类别 empty-reply）。
 */
import { isContextOverflow } from './host.js'

const MIN = 60000

/** 各类故障第 1、2、3… 次重试前等多少分钟；超出表长用最后一个值。 */
export const RETRY_DELAYS_MIN = {
  transient: [1, 3, 10, 20, 30, 60],
  unknown: [2, 5, 15, 30, 60, 60],
  'rate-limit': [3, 10, 20, 30, 60, 60],
  quota: [15, 30, 60, 60, 120, 120],
  'invalid-request': [1, 5],
  'empty-reply': [1, 3, 10, 20, 30, 60],
}
/** 这几类最多试几次（与配置的 errorRetryMax 取小）：400 类请求原样重发多半还是 400。 */
const CLASS_MAX = { 'invalid-request': 2 }
/** 换会话可能有用的类别；额度、限流、空回答（故障在通道，见 empty-reply.js）换会话没用，只能等。 */
const ROTATABLE = new Set(['transient', 'unknown', 'invalid-request'])
export const ERROR_RETRY_MAX_DEFAULT = 6
/** 到点后这么久还没投出去（会话一直不空闲等），就交回常规的停摆判据，避免无声地一直等。 */
const DUE_WINDOW_MS = 10 * MIN
const PENDING_NOTE = 'error-retry'

const CLASS_LABEL = {
  transient: '上游服务瞬时故障', unknown: '未归类的错误', 'rate-limit': '限流或容量保护',
  quota: '模型通道额度用尽', 'invalid-request': '请求被上游拒收（400）',
  auth: '鉴权失败', 'context-overflow': '上下文过大', 'empty-reply': '模型返回空回答',
}
/** 类别的中文说法（task-fallback.js 写说明文字也用）。 */
export function classLabel(cls) { return CLASS_LABEL[cls] || cls }

/** 宿主给的根因文本 → 类别。词表取自真机日志里出现过的原文，判不出来归 unknown（仍会重试，等得稍久）。 */
export function classifyTurnError(reasonText) {
  const s = String(reasonText || '').toLowerCase()
  if (!s.trim()) return 'unknown'
  if (/invalid[_ -]?(?:api[_ -]?)?key|unauthori[sz]ed|authentication|forbidden|鉴权|未授权|密钥无效|登录已失效|账号.{0,6}(?:封|禁)/.test(s)) return 'auth'
  /* 英文判据与 T-58 换会话用同一份（host.isContextOverflow，含 413 / egress_window）：两处各写一份时，
   * 不自动换会话的任务遇到 413 会被归成 unknown，在同一个超长会话里白等几小时才转人工。 */
  if (isContextOverflow(s) || /上下文.{0,8}(?:过大|过长|超)/.test(s)) return 'context-overflow'
  if (/额度|配额|quota|余额不足|insufficient[_ ]?(?:quota|balance|credit)|billing/.test(s)) return 'quota'
  if (/限流|容量保护|rate[_ -]?limit|too many requests|(?:^|\D)429(?:\D|$)|overloaded|capacity/.test(s)) return 'rate-limit'
  if (/invalid_request|请求参数不正确|bad request|(?:^|\D)400(?:\D|$)/.test(s)) return 'invalid-request'
  if (/上游|流式|中断|中途失败|不可用|超时|网络|服务错误|timeout|timed out|network|socket|econn|etimedout|enotfound|fetch failed|(?:^|\D)50[0-9](?:\D|$)|server error|unavailable|terminated|stream/.test(s)) return 'transient'
  return 'unknown'
}

/**
 * 这一次 error 要不要重试、等多久。attempt 从 1 起（连续第几次 error；完成一轮后清零）。
 * cls：调用方已经知道类别时直接给（空回答没有报错文本可归类），不给就按 reasonText 归类。
 * @returns {{retry:boolean, cls:string, attempt:number, max:number, delayMin:number, rotatable:boolean, disabled:boolean, why:string}}
 */
export function planErrorRetry({ reasonText = '', attempt = 1, max = ERROR_RETRY_MAX_DEFAULT, cls: given = '' } = {}) {
  const cls = given || classifyTurnError(reasonText)
  const cfgMax = Number.isFinite(Number(max)) ? Math.max(0, Math.floor(Number(max))) : ERROR_RETRY_MAX_DEFAULT
  const limit = Math.min(cfgMax, CLASS_MAX[cls] ?? cfgMax)
  const base = { cls, attempt, max: limit, delayMin: 0, rotatable: ROTATABLE.has(cls), disabled: cfgMax <= 0 }
  if (cfgMax <= 0) return { ...base, retry: false, why: '自动重试已关闭（dispatch.errorRetryMax=0）' }
  const delays = RETRY_DELAYS_MIN[cls]
  if (!delays) return { ...base, retry: false, why: `${CLASS_LABEL[cls] || cls}：重试没有用，要人处理` }
  if (attempt > limit) return { ...base, retry: false, why: `已连续重试 ${limit} 次仍报错` }
  return { ...base, retry: true, delayMin: delays[Math.min(attempt, delays.length) - 1], why: '' }
}

/** 重试时发给任务模型的话：说清不是它的错、上一轮可能已经改了一半、照常收尾。 */
export function errorRetryText({ cls, reasonText = '', attempt, max, delayMin, switchedTo = '' }) {
  const why = String(reasonText || '').replace(/\s+/g, ' ').trim().slice(0, 120)
  return [
    `上一轮因模型服务异常中断（${CLASS_LABEL[cls] || cls}${why ? '：' + why : ''}），不是任务本身的问题。`,
    switchedTo ? `已换到备选模型 ${switchedTo} 重发。` : `插件等了 ${delayMin} 分钟后自动重试（第 ${attempt}/${max} 次）。`,
    '请从断点继续：先看进度文档末尾和工作区现状（上一轮可能已经改了一部分文件、跑了一部分命令），',
    '确认哪些已经做完，再接着做没做完的部分，不要从头重做；本轮照常按固定指令在进度文档追加进展并收尾。',
  ].join('')
}

/**
 * 接到引擎上的那一层。engine 只需要：报错时调 onError，tick 里问 stateOf，完成一轮后调 clear。
 * runtime.errorRetry = { count, cls, at, reason, scheduled, notBefore?, delayMin? }，随 runtime 落盘，重启后仍有效。
 * count = 连续第几次 error：完成一轮清零；人动过运行开关（继续/开始）也从头计；换会话**不**清零
 * （否则「重试 → 换会话 → 重试 → 换会话」可以无限循环）。
 */
export function createErrorRetry({ clock = Date.now, persist = async () => {}, logEvent = () => {}, log = () => {} } = {}) {
  const nowMs = () => Number(clock())
  const ts = (s) => Date.parse(s || '') || 0

  /**
   * '' = 没有在等的重试（按常规流程处理）；'wait' = 还没到点，这段时间不派发、不报停摆；
   * 'due' = 到点了，该把待投指令送进补投通道。
   * 人在排定之后动过运行开关（暂停/继续/开始）就不再等，按常规流程处理（继续后立刻补投）。
   */
  function stateOf(runtime) {
    const er = runtime && runtime.errorRetry
    if (!er || er.scheduled !== true || !runtime.pendingPrompt) return ''
    if (ts(runtime.runStatusChangedAt) > ts(er.at)) return ''
    const notBefore = ts(er.notBefore)
    const now = nowMs()
    if (now < notBefore) return 'wait'
    return now - notBefore <= DUE_WINDOW_MS ? 'due' : ''
  }

  /**
   * 一轮以 error 结束时调用。排了重试返回结果对象（调用方直接 return）；不重试返回 null（走原来的换会话/转人工）。
   * preferRotate：调用方判断「现在可以且应该换会话」（连续 error 达到上限且允许自动换绑）。换会话可能有用的
   * 类别让给换会话；额度、限流换了也没用，继续等。
   */
  async function onError(entry, runtime, entryCfg, { preferRotate = false, cls = '', reasonText: given } = {}) {
    const prev = runtime.errorRetry
    const fresh = !prev || ts(runtime.runStatusChangedAt) > ts(prev.at)
    const attempt = (fresh ? 0 : Number(prev.count || 0)) + 1
    const reasonText = String(given ?? runtime.lastTurnEndReason ?? '')
    const plan = planErrorRetry({ reasonText, attempt, max: entryCfg?.dispatch?.errorRetryMax, cls })
    const now = nowMs()
    const base = { count: attempt, cls: plan.cls, at: new Date(now).toISOString(), reason: reasonText.slice(0, 200) }
    if (!plan.retry || (preferRotate && plan.rotatable)) {
      runtime.errorRetry = { ...base, scheduled: false }
      if (!plan.disabled) {
        logEvent(entry, 'error-retry-skip', {
          round: runtime.round, attempt, cls: plan.cls,
          why: plan.retry ? '连续报错达到换会话上限，改为换新会话' : plan.why,
        })
      }
      return null
    }
    const notBefore = new Date(now + plan.delayMin * MIN).toISOString()
    runtime.errorRetry = { ...base, scheduled: true, delayMin: plan.delayMin, notBefore }
    runtime.pendingPrompt = errorRetryText({ cls: plan.cls, reasonText, attempt, max: plan.max, delayMin: plan.delayMin })
    runtime.pendingPhase = 'execution_injected'
    runtime.pendingNote = PENDING_NOTE
    runtime.lastNote = `上一轮报错（${CLASS_LABEL[plan.cls] || plan.cls}），${plan.delayMin} 分钟后自动重试（第 ${attempt}/${plan.max} 次）`
    runtime.runStatusNote = runtime.lastNote
    await persist(entry)
    logEvent(entry, 'error-retry', {
      round: runtime.round, attempt, max: plan.max, cls: plan.cls, delayMin: plan.delayMin,
      notBefore, rootCause: reasonText.slice(0, 200),
    })
    log(`[engine] ${entry.id} 轮次报错（${plan.cls}），${plan.delayMin} 分钟后自动重试（${attempt}/${plan.max}）`)
    return { ok: true, action: 'error-retry-scheduled', attempt, cls: plan.cls, delayMin: plan.delayMin, notBefore }
  }

  /**
   * T-79：换了备选模型后马上重发（task-fallback.js 调用）。和 onError 排重试一样走补投通道，区别三处：
   * 不等待（notBefore 就是现在）；连续报错次数 count 不加一；说明文字 note 由调用方给。
   */
  async function scheduleNow(entry, runtime, { cls = '', reasonText: given, switchedTo = '', note = '' } = {}) {
    const prev = runtime.errorRetry
    const fresh = !prev || ts(runtime.runStatusChangedAt) > ts(prev.at)
    const count = fresh ? 0 : Number(prev.count || 0)
    const reasonText = String(given ?? runtime.lastTurnEndReason ?? '')
    const c = cls || classifyTurnError(reasonText)
    const at = new Date(nowMs()).toISOString()
    runtime.errorRetry = { count, cls: c, at, reason: reasonText.slice(0, 200), scheduled: true, delayMin: 0, notBefore: at }
    runtime.pendingPrompt = errorRetryText({ cls: c, reasonText, switchedTo })
    runtime.pendingPhase = 'execution_injected'
    runtime.pendingNote = PENDING_NOTE
    runtime.lastNote = note || `上一轮报错（${classLabel(c)}），马上重发`
    runtime.runStatusNote = runtime.lastNote
    await persist(entry)
    logEvent(entry, 'error-retry', {
      round: runtime.round, attempt: count, cls: c, delayMin: 0, notBefore: at, switchedTo, rootCause: reasonText.slice(0, 200),
    })
    log(`[engine] ${entry.id} ${runtime.lastNote}`)
    return { ok: true, action: 'error-retry-scheduled', attempt: count, cls: c, delayMin: 0, notBefore: at }
  }

  /** 正常完成一轮：连续报错计数清零；还没投出去的重试指令也作废（人已经在会话里自己接着做了）。 */
  function clear(runtime) {
    if (!runtime || !runtime.errorRetry) return
    if (runtime.errorRetry.scheduled === true && runtime.pendingNote === PENDING_NOTE) {
      runtime.pendingPrompt = ''
      runtime.pendingPhase = ''
      runtime.pendingNote = ''
    }
    runtime.errorRetry = null
  }

  return { onError, scheduleNow, stateOf, clear }
}
