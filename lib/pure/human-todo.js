/**
 * pure/human-todo.js — 「人工待办」的纯判定与文案（docs/19 T-81）。
 *
 * 零依赖：不读写文件、不碰宿主；入参显式、返回值可断言。
 *  - isUserAbort：这一轮是不是人按停止中断的（根因就是 user 四个字母）；
 *  - isEmptyHumanRequest：空的【请求人工】等于没有请求；
 *  - HUMAN_TODO_KINDS：每类待办在面板上显示的「为什么停 / 建议怎么做」；
 *  - humanTodoView：给列表用的一行待办视图。
 */

/** 这一轮是不是人按停止中断的。宿主给的根因就是 user 四个字母（日志里 11 条全是这个写法）。 */
export function isUserAbort(kind, reasonText) {
  return String(kind || '') === 'aborted' && String(reasonText || '').trim().toLowerCase() === 'user'
}

/** 【请求人工】后面写的是「无」「暂无」「无需…」这一类，等于没有请求。 */
export function isEmptyHumanRequest(line, marker = '【请求人工】') {
  const s = String(line || '')
  const i = s.indexOf(marker)
  if (i < 0) return false
  /* v0.4.131：标记出现在行尾时（`- 2026-11-10 [阶段] 需要人工提供凭据【请求人工】`），
   * 旧实现只看标记**之后**的正文——后面是空的就判「空的请求」，于是把一件真实的人工
   * 待办当成噪音静默丢掉（tasks 里模型写成句尾是常见笔法，契约要求的行首写法不是总能守住）。
   * 现在先看标记**之前**有没有实质内容：去掉列表符号、日期、`[阶段]` 这类元信息后还剩
   * 真文字，就说明这是一条带说明的请求，不算空。 */
  if (hasSubstantiveTextBefore(s.slice(0, i))) return false
  const rest = s.slice(i + marker.length).replace(/^[\s:：\-—]+/, '').trim()
  if (!rest) return true
  if (/^(无需|不需要)/.test(rest)) return true
  return /^(无|暂无|没有|none|n\/a)(?=$|[^\u4e00-\u9fa5A-Za-z0-9])/i.test(rest)
}

/** 标记左侧是否还有真内容（列表符号 / 日期 / `[阶段]` 这类记账前缀不算）。 */
function hasSubstantiveTextBefore(before) {
  const t = String(before || '')
    .replace(/^\s*[-*+]\s*/, '')
    .replace(/\d{4}[-/]\d{1,2}[-/]\d{1,2}/g, ' ')
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/[\s:：、,，。.\-—]+/g, '')
  return t.length > 0
}

/** 每一类待办：面板上显示的「为什么停」和「建议怎么做」。文字只在这里写一份。 */
export const HUMAN_TODO_KINDS = {
  'request': { why: '任务模型请你做一件事', todo: '按原文做完，在说明里写结果，点「已处理，继续」' },
  /* v0.4.141（017）：以前写「到任务卡片…」，而会话侧栏里根本没有那个面板，人被指到一个够不着的地方。
   * 现在侧栏点开「人工待办」格，弹窗下方就是同一份逐条清单。 */
  'handoff': { why: '剩下的事都在等人', todo: '在「人工待办」弹窗下方的清单里逐条处理：阻塞点点「裁决」，人工请求点「已处理」' },
  'upstream-error': { why: '模型服务连续报错', todo: '看原文里的报错。额度用完就等额度恢复或换模型，然后点「已处理，继续」' },
  'turn-abnormal': { why: '这一轮没有正常结束', todo: '看原文里的根因，确认没问题就点「已处理，继续」' },
  'context-overflow': { why: '会话内容太长，模型服务拒收', todo: '到这个任务的会话里点「新建会话」；这里点「只清除」' },
  'max-tokens': { why: '连续多次一口气写太长被截断', todo: '在说明里写「把这一步拆成几小步做」，点「已处理，继续」' },
  'progress-missing': { why: '找不到进度文档', todo: '把进度文档放回原路径，或到任务设置里改路径，然后点「已处理，继续」' },
  'verify-failed': { why: '任务说做完了，但验证命令没通过', todo: '看原文末尾的输出。要它修，就在说明里写「验证没过，先修」，点「已处理，继续」' },
  'no-progress': { why: '连续几轮没有推进', todo: '看最近几轮在做什么，在说明里给一句方向，点「已处理，继续」' },
  'gate-terminal': { why: '插件的派发检查不允许继续', todo: '看原文里的原因，按原因处理；这里点「只清除」' },
  'other': { why: '任务停下来等人', todo: '点「看日志」了解原因，确认可以继续就点「已处理，继续」' },
}

/** 给列表用的待办视图。没在等人返回 null。老存档里 humanRequest 是 null 也要能出一行。 */
export function humanTodoView(runtime) {
  const rt = runtime || {}
  const hr = rt.humanRequest
  if (!hr && rt.phase !== 'waiting_human') return null
  const kind = HUMAN_TODO_KINDS[hr && hr.kind] ? hr.kind : 'other'
  return {
    kind, why: HUMAN_TODO_KINDS[kind].why, todo: HUMAN_TODO_KINDS[kind].todo,
    text: String((hr && hr.text) || '').slice(0, 400),
    context: String((hr && hr.context) || '').slice(0, 300),
    round: hr && hr.round != null ? hr.round : (rt.round != null ? rt.round : null),
    at: String((hr && hr.at) || rt.humanSince || ''),
  }
}
