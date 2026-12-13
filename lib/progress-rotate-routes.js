/* v0.4.99（docs/19 T-67）：进度文档分卷的手动入口。
 *
 * 为什么要有手动入口：自动分卷有条数众多的前提（不在等人、超阈值、隔 24 小时、文档有分界行），
 * 人想立刻整理一份涨到 500 KB 的记录时，不该靠「等它自己到点」。dryRun=true 只返回方案，
 * 让人先看清楚会搬走哪些节、留多少、新建几个文件，再决定要不要真写。
 */
import fs from 'node:fs'
import { planRotation, applyRotation } from './progress-rotate.js'

/**
 * @param {object} engine 引擎（用其 resolve 拿文档路径、logEvent 记日志）
 * @param {object} entry 任务条目
 * @param {object} body { dryRun, keepFromLine }
 */
export function rotateProgressOf(engine, entry, body = {}) {
  const r = typeof engine.resolve === 'function' ? engine.resolve(entry) : null
  const file = String((r && r.documents && r.documents.progressPath) || '').trim()
  if (!file) return { ok: false, error: '该任务没有绑定进度文档' }
  if (!fs.existsSync(file)) return { ok: false, error: `进度文档不存在：${file}` }

  const dryRun = body.dryRun === true || body.dryRun === 'true'
  const keepFromLine = Number(body.keepFromLine) || 0
  const text = fs.readFileSync(file, 'utf8')
  const plan = planRotation(text, { keepKb: 64, volumeKb: 300, keepFromLine })

  /* 方案都出不来时，把 reason 原样回给界面——人要知道是「没有分界行」还是「没有可搬的整节」，
   * 这两件事的下一步动作完全不同（前者要人先补分界行，后者等文档再长长）。 */
  if (!plan.ok) {
    return {
      ok: false, dryRun, reason: plan.reason, file,
      bytes: Buffer.byteLength(text, 'utf8'), total: plan.total,
      headBytes: plan.headBytes, archivedBytes: plan.archivedBytes, tailBytes: plan.tailBytes,
    }
  }

  const preview = {
    ok: true, dryRun, file, reason: '',
    bytes: Buffer.byteLength(text, 'utf8'), total: plan.total, cutLine: plan.cutLine,
    headBytes: plan.headBytes, archivedBytes: plan.archivedBytes, tailBytes: plan.tailBytes,
    volumes: plan.volumes.map(v => ({
      sections: v.sections, from: v.from, to: v.to, bytes: v.bytes,
      firstTitle: v.firstTitle, lastTitle: v.lastTitle, sha: v.sha,
    })),
    lessons: plan.lessons.length,
  }
  if (dryRun) return preview

  const res = applyRotation(file, plan, {})
  /* 手动执行同样要重设水位：否则下一轮 readDelta 会按「文档被改写」处理。
   * 自动分卷那条路在 maybeRotateProgress 里由 engine 传 resetBaseline，这里直连。 */
  if (res.ok && typeof engine.resetWaterlineFor === 'function') {
    try { engine.resetWaterlineFor(entry.id) } catch { /* 重设失败只影响下一轮增量口径，不影响分卷 */ }
  }
  if (typeof engine.logEventFor === 'function') {
    try { engine.logEventFor(entry.id, res.ok ? 'progress-rotated' : 'progress-rotate-failed', res.ok
      ? { files: res.files, archivedBytes: res.archivedBytes, tailBytes: res.tailBytes, lessons: res.lessonCount, manual: true }
      : { reason: res.reason, manual: true }) } catch { /* 日志失败不回滚分卷结果 */ }
  }
  return { ...preview, ...res, dryRun: false, volumes: preview.volumes }
}
