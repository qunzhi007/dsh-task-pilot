/*
 * v0.4.99（docs/19 T-57）：工具解析到「哪个任务」之后的两件事——
 * ① 写类工具不许走 global 退路（否则会改到别的项目的任务）；
 * ② 结果里写明这次调用作用在哪个任务上，模型和人一眼看得出来。
 * 纯函数放这里，tools.js 只做接线（tools.js 自 T-68 起是冻结文件，净增受限）。
 */

/* 只读类：只读状态、不写配置、不改运行状态、不发消息的才算（docs/19 T-57 第 2 条点名清单）。
 * tp_notify_summary 按卡列入；它其实会发一条飞书汇总，见进度文档第 80 轮的口径说明。 */
export const READ_ONLY_TOOLS = new Set([
  'tp_status', 'tp_list', 'tp_progress_read', 'tp_sessions', 'tp_probe', 'tp_llm_probe', 'tp_notify_summary',
])

export const GLOBAL_REFUSED =
  '无法确定这次调用属于哪个任务（调用会话没有绑定任务，也拿不到会话目录）。请显式传 entryId。'

export const GLOBAL_READ_WARNING = '未指定 entryId，按全局当前任务处理；它不一定是你所在的项目'

/* 拒绝时给候选，模型能直接挑一个 id 重试；最多 20 条，免得把整份清单灌进上下文。 */
export const candidatesOf = (list, limit = 20) =>
  (Array.isArray(list) ? list : []).slice(0, limit)
    .map((e) => ({ id: e.id, displayName: e.displayName, projectDir: e.projectDir }))

/* 结果里回显的条目身份；source 说明这次从哪条路径解析到的（explicit/session/project/global）。 */
export const tagOf = (entry, source) => ({
  id: entry.id, displayName: entry.displayName, projectDir: entry.projectDir, source,
})

/*
 * 把条目身份贴到工具结果上。结果已是 JSON 字符串（fmt 的产物），解析回来再序列化回去，
 * 序列化用调用方给的 serialize，走同一套凭据过滤（fmt 会摘掉 webhookTail 之类的尾部）。
 * 结果里本来就有 entry 字段的不覆盖，改叫 resolvedEntry。
 */
export function tagResult(out, { entry, source, readOnly = false }, serialize) {
  let value = out
  if (typeof out === 'string') {
    try { value = JSON.parse(out) } catch { return out }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out
  const key = Object.prototype.hasOwnProperty.call(value, 'entry') ? 'resolvedEntry' : 'entry'
  const next = { ...value, [key]: tagOf(entry, source) }
  if (readOnly && source === 'global') next.warning = GLOBAL_READ_WARNING
  return serialize(next)
}
