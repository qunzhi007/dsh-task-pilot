/**
 * disk-watch.js — 磁盘剩余空间告警（docs/19 第三批 T-56，v0.4.98）。
 *
 * 意图（为什么这个行为重要）：
 *  长跑任务会往 projectDir 与代答目录写日志、快照、临时文件，盘满后所有写入静默失败，
 *  任务看起来还在跑实际早已丢数据。每轮末顺手查一次剩余空间，低于门限就提醒人工，
 *  宁可误报不可漏报。
 *
 * 口径（保守）：
 *  - 只观测与提醒：不删除任何文件、不注入任务流、不改派发行为（卡⑤）。
 *  - freeGbOf 单盘查询：statfs 不存在或抛错 → {ok:false,reason}，不抛异常给调用方。
 *  - checkDisk 多盘汇总：同物理盘（path.parse(dir).root 相同）只报一次（取第一个 dir）。
 *  - checkDiskMarks 带节流：节流状态整块存在调用方给的 marks 对象里（引擎挂 runtime.diskMarks），
 *    查询同任务 10 分钟一次、disk-low 同盘 6 小时一条通知、disk-check-failed 同盘每小时一条。
 *    节流放纯函数里是为了让引擎侧只留「查→记日志→通知」三行，不塞满时间戳算术。
 */

import fs from 'node:fs'
import path from 'node:path'

/** 轮询间隔：同任务 10 分钟内不重复查盘。 */
export const DISK_CHECK_MS = 10 * 60000
/** 同一块盘的低空间通知最多 6 小时一条（日志每轮照记，只有通知去重）。 */
export const DISK_NOTIFY_MS = 6 * 3600000
/** 同一块盘的查询失败日志最多 1 小时一条。 */
export const DISK_FAIL_LOG_MS = 3600000

/** 查一个目录所在盘的剩余空间。statfs 可注入（测试用假实现）。
 * 返回 {ok:true, freeGb, totalGb} 或 {ok:false, reason}。 */
export function freeGbOf(dir, statfs = fs.statfsSync) {
  try {
    if (typeof statfs !== 'function') {
      return { ok: false, reason: 'statfs 不可用（运行时不支持 fs.statfsSync）' }
    }
    const st = statfs(dir)
    const freeGb = (Number(st.bavail) * Number(st.bsize)) / 1024 ** 3
    const totalGb = (Number(st.blocks) * Number(st.bsize)) / 1024 ** 3
    if (!Number.isFinite(freeGb)) return { ok: false, reason: 'statfs 返回值异常' }
    return { ok: true, freeGb, totalGb }
  } catch (err) {
    return { ok: false, reason: err && err.message ? String(err.message) : String(err) }
  }
}

/** 汇总多个目录：同盘（path root 相同）只查一次（取第一个 dir）。
 * 返回 { low: 低于门限的盘 [{root,freeGb,minFreeGb,dir}], failed: 查询失败的盘 [{root,reason,dir}] }。
 * low/failed 都按查询顺序排列；要不要通知、要不要留痕由调用方决定。 */
export function checkDisk({ dirs, minFreeGb, statfs }) {
  const low = []
  const failed = []
  const seen = new Set()
  for (const dir of dirs || []) {
    const root = path.parse(String(dir)).root
    if (!root || seen.has(root)) continue
    seen.add(root)
    const r = freeGbOf(dir, statfs)
    if (r.ok) {
      if (r.freeGb < minFreeGb) low.push({ root, freeGb: r.freeGb, minFreeGb, dir: String(dir) })
    } else {
      failed.push({ root, reason: r.reason, dir: String(dir) })
    }
  }
  return { low, failed }
}

/** 带节流的轮末观测（引擎只调这一个）。
 * 入参 marks 是上一次返回的 marks（引擎存 runtime.diskMarks，缺省当空）。
 * 返回 { checked, marks, logs:[{kind,data}], notify:{text,note,updateKey}|null }：
 *  - checked=false 表示这次因 10 分钟窗口跳过，marks 原样返回；
 *  - logs 交调用方 logEvent（disk-low 每轮照记、disk-check-failed 按小时去重）；
 *  - notify 非空才发通知，同一块盘 6 小时内只给一次；text 给通知、note 给 runtime.lastNote
 *    （卡④原文短句「磁盘 <盘符> 只剩 <N> GB」）、updateKey 按 6 小时分桶（见下方注释）。 */
export function checkDiskMarks({ marks, dirs, minFreeGb, nowMs, statfs }) {
  const m = { checked: 0, lowAt: {}, failAt: {}, ...(marks || {}) }
  const out = { checked: false, marks: m, logs: [], notify: null }
  if (Number(nowMs) - Number(m.checked || 0) < DISK_CHECK_MS) return out
  m.checked = Number(nowMs)
  out.checked = true
  const { low, failed } = checkDisk({ dirs, minFreeGb, statfs })
  for (const x of low) {
    out.logs.push({ kind: 'disk-low', data: { root: x.root, freeGb: Math.round(x.freeGb * 10) / 10, minFreeGb: x.minFreeGb } })
    if (Number(nowMs) - Number((m.lowAt || {})[x.root] || 0) < DISK_NOTIFY_MS) continue
    m.lowAt = { ...(m.lowAt || {}), [x.root]: Number(nowMs) }
    const n = Math.round(x.freeGb)
    const text = `磁盘 ${x.root} 只剩 ${n} GB（低于 ${minFreeGb} GB 门限），日志/快照写入可能失败，请人工清理`
    // 一次最多提一块盘，其余下一轮再说：通知本身不该刷屏。
    // updateKey 带 6 小时时间桶：notify.js 的 updateKey 是**永久键**去重（命中即永久静音），
    // 固定键会让同一块盘一辈子只提醒一次，与「6 小时最多一条」相反；按桶分键才既不刷屏又能复提醒。
    if (!out.notify) out.notify = { text, note: `磁盘 ${x.root} 只剩 ${n} GB`, updateKey: `disk-low-${x.root}-${Math.floor(Number(nowMs) / DISK_NOTIFY_MS)}` }
  }
  for (const x of failed) {
    if (Number(nowMs) - Number((m.failAt || {})[x.root] || 0) < DISK_FAIL_LOG_MS) continue
    m.failAt = { ...(m.failAt || {}), [x.root]: Number(nowMs) }
    out.logs.push({ kind: 'disk-check-failed', data: { root: x.root, reason: x.reason } })
  }
  return out
}
