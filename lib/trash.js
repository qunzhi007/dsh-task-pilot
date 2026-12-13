/**
 * trash.js — 回收目录（v0.4.18，用户 2026-11-07 需求）。
 *
 * 核心原则：**严禁任何真实删除**（包括脚本里的 fs.unlinkSync / rm / Remove-Item）。
 * 所有「删除指令」都改成交给 moveToTrash：把文件/目录剪切到回收目录根，
 * 每天按日期归档进 <trashDir>/<YYYY-MM-DD>/，滚动保留 retainDays 天的日期目录，
 * 超出部分**移动到 <trashDir>/archive/**（仍是移动，不是删除）。
 *
 * 这样即使误删，也能在 7 天内从回收目录找回。archive 永不清理（除非用户手动）。
 *
 * 纯函数 + 最小依赖（fs/path），不依赖 DSH，可离线自测。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

const DEFAULT_TRASH_DIR_NAME = '.trash'
const LAST_ROTATE_FILE = '.lastRotate'
const ARCHIVE_DIR = 'archive'

/* 项目回收目录（<项目>/.trash）里插件写入的 README.txt 以这一行开头（registry.PROJECT_TRASH_README）。
 * 只有带这份说明的目录才按专用回收目录轮转：用户自己的同名 .trash 不动。 */
export const PROJECT_TRASH_README_FILE = 'README.txt'
export const PROJECT_TRASH_README_HEAD = '项目回收目录（严禁真实删除）'
export const PROJECT_TRASH_RETAIN_DAYS = 7

/* moveToTrash 生成的条目名：<原名>.<YYYY-MM-DD>T<时间戳尾数>.<6 位随机>，归档重名时再追加 .<6 位随机>。
 * 轮转只搬这种条目：回收目录若被配到真实工作目录，里面原有的文件与日期名目录不能被每天挖走。 */
const TRASH_ITEM_RE = /\.\d{4}-\d{2}-\d{2}T\d{1,6}\.[0-9a-f]{6}(?:\.[0-9a-f]{6})*$/

export function isTrashItemName(name) {
  return TRASH_ITEM_RE.test(String(name || ''))
}

function holdsOnlyTrashItems(dir) {
  try { return fs.readdirSync(dir).every((name) => isTrashItemName(name)) } catch { return false }
}

export const DEFAULT_TRASH_CONFIG = Object.freeze({
  enabled: true,                 // 总闸：关掉则 moveToTrash 直接拒绝（绝不悄悄删除）
  dir: '',                      // 空 = <stateDir>/.trash
  retainDays: 7,                // 保留最近 N 个日期目录，更早的移入 archive（移动，不删除）
  archiveBeyond: true,          // 超出 retainDays 的日期目录移入 archive（而非删除）
})

/** 解析回收目录根路径。 */
export function trashDirOf(cfg, globalTrash = {}) {
  const dir = String(globalTrash.dir || cfg?.trash?.dir || '').trim()
  if (dir) return path.resolve(dir)
  return path.resolve(cfg?.stateDir || globalTrash.stateDir || '', DEFAULT_TRASH_DIR_NAME)
}

/**
 * v0.4.93（T-02）：全局回收目录合法性校验（纯函数，保存接口与每日轮转兜底共用）。
 * 防止把回收目录配到项目目录、盘符根或用户主目录：
 *  - 非绝对路径 / 盘符根（如 C:\）/ 等于用户主目录 → 不合规；
 *  - 等于任一项目根、是其上级、或在其内部（含项目自己的 .trash）→ 不合规，
 *    原因写明「项目自己的 .trash 留给任务使用」；
 *  - Windows 下比较忽略大小写（path.resolve 后 toLowerCase）；「在内部」按分隔符判：
 *    E:\proj2 不在 E:\proj 内部。
 * @returns {{ok: boolean, reason: string}}
 */
export function checkTrashDir(dir, { projectRoots = [], homeDir = os.homedir() } = {}) {
  const raw = String(dir || '').trim()
  const norm = (p) => path.resolve(String(p || '')).toLowerCase()
  const withSep = (p) => p.endsWith(path.sep) ? p : p + path.sep
  // 非绝对路径（resolve 会把它拼到 cwd 下，直接拒绝）
  if (raw && !path.isAbsolute(raw)) return { ok: false, reason: '回收目录必须是绝对路径' }
  const n = norm(raw)
  if (!raw) return { ok: false, reason: '回收目录为空' }
  // 盘符根：形如 c:\（去尾分隔符后只剩盘符）
  const withoutSep = n.replace(/[\\/]+$/, '')
  if (/^[a-z]:$/.test(withoutSep)) return { ok: false, reason: '回收目录不能是盘符根目录' }
  if (n === norm(homeDir)) return { ok: false, reason: '回收目录不能是用户主目录' }
  for (const root of projectRoots) {
    const r = norm(root)
    if (!r) continue
    if (n === r || n === withSep(r)) {
      return { ok: false, reason: '回收目录不能放在项目目录里（项目自己的 .trash 留给任务使用），也不能是项目目录的上级' }
    }
    if (n.startsWith(withSep(r))) {
      return { ok: false, reason: '回收目录不能放在项目目录里（项目自己的 .trash 留给任务使用），也不能是项目目录的上级' }
    }
    if (r.startsWith(withSep(n))) {
      return { ok: false, reason: '回收目录不能放在项目目录里（项目自己的 .trash 留给任务使用），也不能是项目目录的上级' }
    }
  }
  return { ok: true, reason: '' }
}

export function ymdOf(clock = Date.now) {
  const d = new Date(Number(clock()))
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

function ymd(dateNum) { return ymdOf(dateNum) }

/**
 * 把一个文件/目录移动到回收目录根（不做日期归档，归档由 rotateTrash 每日执行）。
 * @returns {{ok:boolean, reason?:string, dest?:string, moved?:boolean, copied?:boolean}}
 */
export function moveToTrash(target, { trashDir, clock = Date.now, log = () => {} } = {}) {
  const root = String(trashDir || '').trim()
  if (!root) return { ok: false, reason: '回收目录未配置' }
  const src = path.resolve(String(target || ''))
  if (!src) return { ok: false, reason: '路径为空' }
  let stat
  try { stat = fs.statSync(src) } catch { return { ok: false, reason: `源不存在: ${src}` } }
  // 不能把回收目录自己再移进回收目录（防递归）。root 可能还不存在，先试着建一次再判断。
  try { fs.mkdirSync(root, { recursive: true }) } catch {}
  try {
    if (fs.statSync(root).isDirectory() && (src === root || src.startsWith(root + path.sep))) {
      return { ok: false, reason: '不能把回收目录自身移入回收目录' }
    }
  } catch {}

  const stamp = ymd(clock) + 'T' + String(Number(clock())).slice(-6)
  const base = path.basename(src) || 'unnamed'
  const safeBase = base.replace(/[^\w.\-一-龥]/g, '_')
  const dest = path.join(root, `${safeBase}.${stamp}.${randomUUID().slice(0, 6)}`)
  try { fs.mkdirSync(root, { recursive: true }) } catch {}
  try {
    fs.renameSync(src, dest)
    log(`[trash] 已移动到回收目录: ${src} -> ${dest}`)
    return { ok: true, dest, moved: true }
  } catch (e) {
    // 跨设备（EXDEV）rename 失败：退化为复制，但**绝不删除源文件**（严守「严禁删除」）。
    if (e && e.code === 'EXDEV') {
      try {
        fs.cpSync(src, dest, { recursive: true })
        log(`[trash] 跨设备无法 rename，已复制（源文件保留未删）: ${src} -> ${dest}`)
        return { ok: true, dest, copied: true, note: 'cross-device: copied, source retained (deletion forbidden)' }
      } catch (ce) {
        return { ok: false, reason: `移动与复制均失败: ${ce && ce.message || ce}` }
      }
    }
    return { ok: false, reason: `移动失败: ${e && e.message || e}` }
  }
}

/**
 * 每日轮转：把回收根目录里「散落的内容」归档进当天的日期子目录；
 * 超出 retainDays 的日期目录移入 archive（移动，不删除）。
 *
 * 调用频率：engine.tick 每 pollMs 跑一次，这里用 lastRotate 日期去重，
 * 同一天只真正执行一次（lastRotate 同时落盘，重启后也不重复）。
 *
 * dedicated：目录是插件专用的回收目录（项目 .trash）。任务模型按 README 自行命名放入的条目不是
 * moveToTrash 格式，所以根目录散落项不论命名都归档、超期日期目录整体移入 archive；README.txt 原地保留。
 *
 * @returns {{ok:boolean, rotatedToday?:string, swept?:number, archived?:number, reason?:string}}
 */
export function rotateTrash({ trashDir, retainDays = 7, archiveBeyond = true, clock = Date.now, now = Date.now, log = () => {}, dedicated = false } = {}) {
  const root = String(trashDir || '').trim()
  if (!root) return { ok: false, reason: '回收目录未配置' }
  try { fs.mkdirSync(root, { recursive: true }) } catch {}
  const today = ymd(clock)
  const marker = path.join(root, LAST_ROTATE_FILE)
  let last = ''
  try { last = fs.readFileSync(marker, 'utf8').trim() } catch {}
  if (last === today) return { ok: true, rotatedToday: today, swept: 0, archived: 0, skipped: true }

  let swept = 0
  let foreign = 0
  // ① 把根目录里 moveToTrash 放进来的散落项（排除日期目录与 archive 与隐藏文件）归档进 today 子目录。
  const dateRe = /^\d{4}-\d{2}-\d{2}$/
  let entries = []
  try { entries = fs.readdirSync(root, { withFileTypes: true }) } catch { return { ok: false, reason: '无法读取回收目录' } }
  const todayDir = path.join(root, today)
  for (const ent of entries) {
    const name = ent.name
    if (name === LAST_ROTATE_FILE || name === ARCHIVE_DIR || name.startsWith('.')) continue
    if (dedicated && name === PROJECT_TRASH_README_FILE) continue
    if (dateRe.test(name)) continue // 已经是某天的日期目录，不动
    if (!dedicated && !isTrashItemName(name)) { foreign++; continue }
    const src = path.join(root, name)
    const dest = path.join(todayDir, name)
    try {
      fs.mkdirSync(todayDir, { recursive: true })
      // 同名则加随机后缀，避免覆盖。
      const finalDest = fs.existsSync(dest) ? `${dest}.${randomUUID().slice(0, 6)}` : dest
      fs.renameSync(src, finalDest)
      swept++
    } catch (e) {
      log(`[trash] 归档失败（跳过，不删除）: ${src} -> ${e && e.message || e}`)
    }
  }

  // ② 滚动：收集所有日期目录，按名称排序（YYYY-MM-DD 字典序=时间序），
  //    超出 retainDays 的最旧目录整体移入 archive（移动，不删除）。
  let archived = 0
  if (archiveBeyond) {
    const dateDirs = fs.readdirSync(root, { withFileTypes: true })
      .filter(e => e.isDirectory() && dateRe.test(e.name))
      .map(e => e.name)
      .sort()
    const excess = dateDirs.slice(0, Math.max(0, dateDirs.length - Math.max(1, Number(retainDays) || 7)))
    const movable = dedicated ? excess : excess.filter((d) => holdsOnlyTrashItems(path.join(root, d)))
    foreign += excess.length - movable.length
    if (movable.length) {
      const archDir = path.join(root, ARCHIVE_DIR)
      try { fs.mkdirSync(archDir, { recursive: true }) } catch {}
      for (const d of movable) {
        const src = path.join(root, d)
        const dest = path.join(archDir, d)
        if (fs.existsSync(dest)) continue
        try { fs.renameSync(src, dest); archived++ } catch (e) {
          log(`[trash] 归档到 archive 失败（跳过，不删除）: ${src} -> ${e && e.message || e}`)
        }
      }
    }
  }

  try { fs.writeFileSync(marker, today, 'utf8') } catch {}
  log(`[trash] 每日轮转完成：归档 ${swept} 项，移入 archive ${archived} 个旧日期目录（保留 ${retainDays} 天）`
    + (dedicated ? `: ${root}` : '')
    + (foreign ? `；${foreign} 项不是插件放入的回收条目，原地不动（请确认回收目录没有配到工作目录）: ${root}` : ''))
  return { ok: true, rotatedToday: today, swept, archived, foreign }
}

/**
 * 项目回收目录（<项目>/.trash）每日轮转：兑现 README 里「每日按日期归档、保留 7 天、更早移入 archive」的说明。
 * 只处理插件建的目录（README.txt 以 PROJECT_TRASH_README_HEAD 开头），其余一律跳过。
 */
export function rotateProjectTrash({ trashDir, clock = Date.now, log = () => {} } = {}) {
  const root = String(trashDir || '').trim()
  if (!root) return { ok: false, reason: '回收目录未配置' }
  let readme = ''
  try { readme = fs.readFileSync(path.join(root, PROJECT_TRASH_README_FILE), 'utf8').replace(/^\uFEFF/, '') } catch {}
  if (!readme.startsWith(PROJECT_TRASH_README_HEAD)) return { ok: true, skipped: true, reason: '不是插件创建的项目回收目录' }
  return rotateTrash({ trashDir: root, retainDays: PROJECT_TRASH_RETAIN_DAYS, archiveBeyond: true, clock, log, dedicated: true })
}

/** 统计回收目录概况（供 UI 展示）。 */
export function trashStats({ trashDir, clock = Date.now } = {}) {
  const root = String(trashDir || '').trim()
  const out = { ok: false, root, dateDirs: 0, archiveDirs: 0, rootLoose: 0 }
  if (!root) return out
  try { fs.mkdirSync(root, { recursive: true }) } catch {}
  let entries = []
  try { entries = fs.readdirSync(root, { withFileTypes: true }) } catch { return out }
  const dateRe = /^\d{4}-\d{2}-\d{2}$/
  for (const e of entries) {
    if (e.name === LAST_ROTATE_FILE || e.name.startsWith('.')) continue
    if (e.isDirectory() && dateRe.test(e.name)) out.dateDirs++
    else if (e.isDirectory() && e.name === ARCHIVE_DIR) out.archiveDirs++
    else out.rootLoose++
  }
  out.ok = true
  return out
}
