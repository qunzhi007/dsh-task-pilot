/**
 * code-evidence.js — 纠偏和计划校准判断时，把磁盘上的实况一起给它（E-1）。
 *
 * 为什么要有（负责人 2026-11-19：「分析和复审模型，不要只读任务模型在记录文档中的结论，要读相关代码」）：
 * 纠偏和计划校准原来只读执行者自己写的进度记录。记录写「已完成、已通过」，它只能信；
 * 记录没贴验证输出，它只能猜。两种情况缺的是同一样东西：磁盘上现在是什么样。
 *
 * 这里给三样只读事实（不调模型、不起子进程、异步读盘不卡界面）：
 *  1. 某个时间点之后实际改动过的文件（按修改时间）；
 *  2. 记录里提到的文件在不在、这段时间改没改；
 *  3. 这些文件里和记录相关的代码片段。
 * 不读：依赖与产物目录、名字像凭据的文件和目录、进度和计划文档本身、非文本文件；片段发出前过一遍密钥打码。
 * 任何一步出错都返回空串——实况只是辅助材料，不能挡住分析本身。
 */
import fs from 'node:fs'
import path from 'node:path'
import { SKIP_DIRS, SECRET_NAME_RE } from './review-evidence.js'
import { redactSecrets } from './autogate.js'

export const CODE_FACTS_DEFAULT_KB = 12
export const CODE_FACTS_MAX_KB = 64
/** 读盘最多等这么久；超过就不带实况（网络盘掉线之类的情况不能把分析挂住）。 */
export const CODE_FACTS_HARD_MS = 5000
const EXTS = 'js|mjs|cjs|ts|mts|cts|tsx|jsx|vue|svelte|py|rb|php|go|rs|java|kt|kts|swift|cs|c|cc|cpp|cxx|h|hh|hpp|hxx|mm|lua|scala|dart|sh|bash|ps1|psm1|psd1|bat|cmd|sql|html|htm|css|scss|less|json|jsonc|yaml|yml|toml|ini|xml|gradle|cmake|proto|md|txt|csproj|vcxproj|sln|props|targets|rc|def|idl|glsl|hlsl'
const TEXT_FILE_RE = new RegExp(`\\.(?:${EXTS})$`, 'i')
const MENTION_RE = new RegExp(`(?:[A-Za-z]:[\\\\/])?(?:[\\w.@-]+[\\\\/])*[\\w.@-]+\\.(?:${EXTS})(?!\\w)`, 'gi')
const DOC_FILE_RE = /\.(?:md|txt)$/i
/* 目录过滤沿用复审找文件那一套，但 .worktrees 要看：在 git worktree 里干活的任务，改动全在那里面。 */
const SKIP = new Set([...SKIP_DIRS].filter((d) => d !== '.worktrees'))

const slash = (p) => String(p || '').replace(/\\/g, '/')
const low = (p) => slash(p).replace(/\/+$/, '').toLowerCase()
const bytesOf = (s) => Buffer.byteLength(String(s), 'utf8')
const kbText = (n) => (n < 1024 ? `${n}B` : `${(n / 1024).toFixed(1)}KB`)

function ago(ms) {
  const m = Math.max(0, Math.round(Number(ms) / 60000))
  if (m < 1) return '不到 1 分钟前'
  if (m < 60) return `${m} 分钟前`
  const h = Math.round(m / 60)
  return h < 48 ? `${h} 小时前` : `${Math.round(h / 24)} 天前`
}

/** 扫一遍 roots 下的文本类文件（源码、配置、文档），带修改时间。有条数和时间上限，没扫完时 complete=false。 */
async function scan(roots, { maxEntries = 40000, maxFiles = 12000, maxMs = 2500 } = {}) {
  const files = []
  const start = Date.now()
  let seen = 0
  let complete = true
  /* 2026-12-01：roots[0]（项目目录自己）必须最先扫。
   * stack 是 pop() 取值（后进先出），原来按 roots 顺序压栈 → 主项目在栈底、最后才扫；
   * 一旦 extraRoots（v0.4.116 起默认并入宿主工作区，本机 8 个）把 maxEntries/maxMs 吃光，
   * 主项目一个文件都没扫到，collectCodeFacts 只剩一句「只扫描了一部分」，
   * 纠偏拿到的磁盘实况退化成空——实测无 extraRoots 818 字、带宿主工作区 44 字。 */
  const stack = roots.map((r, i) => ({ dir: r, root: r, main: i === 0 })).reverse()
  while (stack.length) {
    const { dir, root, main } = stack.pop()
    let ents
    try { ents = await fs.promises.readdir(dir, { withFileTypes: true }) } catch { continue }
    const batch = []
    for (const e of ents) {
      if (++seen > maxEntries) { complete = false; break }
      if (e.isDirectory()) { if (!SKIP.has(e.name.toLowerCase()) && !SECRET_NAME_RE.test(e.name)) stack.push({ dir: path.join(dir, e.name), root, main }); continue }
      if (e.isFile() && TEXT_FILE_RE.test(e.name) && !SECRET_NAME_RE.test(e.name)) batch.push(path.join(dir, e.name))
    }
    const stats = await Promise.all(batch.map((f) => fs.promises.stat(f).then((st) => ({ f, st }), () => null)))
    for (const s of stats) {
      if (!s) continue
      // 项目目录里的文件显示相对路径，信任目录里的显示完整路径
      const rel = main ? slash(path.relative(root, s.f)) : slash(s.f)
      files.push({ abs: s.f, rel, relLow: rel.toLowerCase(), size: s.st.size, mtimeMs: s.st.mtimeMs })
    }
    if (!complete || files.length >= maxFiles || Date.now() - start > maxMs) { complete = complete && !stack.length; break }
  }
  return { files, complete }
}

/** 文字里提到的文件路径（只认带常见源码/配置/文档扩展名的），去重后留最后 limit 个。网址里的不算。 */
export function mentionedPaths(text, limit = 20) {
  const s = String(text || '')
  const out = []
  for (const m of s.matchAll(MENTION_RE)) {
    if (s.slice(Math.max(0, m.index - 2), m.index) === '//') continue
    const i = out.findIndex((x) => x.toLowerCase() === m[0].toLowerCase())
    if (i >= 0) out.splice(i, 1)
    out.push(m[0])
  }
  return out.slice(-limit)
}

/** 文字里点到的标识符（反引号里的名字、后面跟括号的函数名），用来在文件里找相关的那几行。 */
export function identifiersOf(text, limit = 30) {
  const s = String(text || '')
  const out = []
  const add = (w) => {
    const k = String(w).replace(/\(\)$/, '').split('.').pop()
    if (/^[A-Za-z_$][\w$]{3,}$/.test(k) && !out.includes(k)) out.push(k)
  }
  for (const m of s.matchAll(/`([^`\n]{3,80})`/g)) if (/^[A-Za-z_$][\w$.]*(?:\(\))?$/.test(m[1])) add(m[1])
  for (const m of s.matchAll(/([A-Za-z_$][\w$]{3,})\(/g)) add(m[1])
  return out.slice(0, limit)
}

/** 取文件里和标识符相关的几段（每段前后各 6 行，最多 3 段）；一个都没命中就取开头 30 行。不是文本的返回空串。 */
async function excerptOf(file, ids, budget) {
  let buf
  try {
    const fh = await fs.promises.open(file.abs, 'r')
    try {
      const b = Buffer.alloc(Math.min(file.size, 256 * 1024))
      const { bytesRead } = await fh.read(b, 0, b.length, 0)
      buf = b.subarray(0, bytesRead)
    } finally { await fh.close() }
  } catch { return '' }
  if (!buf.length || buf.subarray(0, 2048).includes(0)) return ''
  const lines = buf.toString('utf8').split(/\r?\n/)
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop()
  const hits = []
  if (ids.length) {
    const re = new RegExp(`(?<![\\w$])(?:${ids.map((w) => w.replace(/[$]/g, '\\$&')).join('|')})(?![\\w$])`)
    for (let i = 0; i < lines.length && hits.length < 3; i++) {
      if (re.test(lines[i]) && (!hits.length || i - hits[hits.length - 1] > 12)) hits.push(i)
    }
  }
  const ranges = hits.length
    ? hits.map((i) => [Math.max(0, i - 6), Math.min(lines.length - 1, i + 6)])
    : [[0, Math.min(lines.length - 1, 29)]]
  const parts = []
  let used = 0
  for (const [a, b] of ranges) {
    const body = []
    let n = 0
    for (let i = a; i <= b; i++) {
      const line = lines[i].length > 200 ? lines[i].slice(0, 200) + '…' : lines[i]
      if (used + n + bytesOf(line) + 80 > budget) break
      body.push(line)
      n += bytesOf(line) + 1
    }
    if (!body.length) break
    parts.push(`[${file.rel} 第 ${a + 1}–${a + body.length} 行]\n${body.join('\n')}`)
    used += n + 80
  }
  return redactSecrets(parts.join('\n'))
}

/** 清单里没有的路径，直接按路径在磁盘上看一眼（只要在不在、多大、什么时候改的）。文件名像凭据的只说在不在，不读内容。 */
async function statDirect(t, roots) {
  for (const abs of roots.length ? roots.map((r) => path.join(r, t)) : [t]) {
    try {
      const st = await fs.promises.stat(abs)
      if (st.isFile()) return { abs, rel: t, relLow: t.toLowerCase(), size: st.size, mtimeMs: st.mtimeMs, noRead: SECRET_NAME_RE.test(t) }
    } catch { /* 这一处没有，看下一处 */ }
  }
  return null
}
/**
 * 读出一段「代码实况」。
 * @param {object} o
 * @param {string} o.projectDir 项目目录；o.extraRoots 是额外一起看的目录（信任目录）
 * @param {string} o.text 进度记录（从里面找提到的文件和标识符）
 * @param {number} o.sinceMs 从什么时候算「有改动」；不是有效时间就不列改动清单
 * @param {string} o.windowText 这段时间怎么称呼（默认「最近一次派发指令（N 分钟前）以来」）
 * @returns {Promise<{ text: string, stats: object|null }>}
 */
export async function collectCodeFacts({ projectDir, extraRoots = [], text = '', sinceMs = NaN, windowText = '', maxBytes = CODE_FACTS_DEFAULT_KB * 1024, exclude = [], now = Date.now(), limits = {} } = {}) {
  const root = String(projectDir || '')
  if (!root || !(maxBytes > 0)) return { text: '', stats: null }
  try { if (!(await fs.promises.stat(root)).isDirectory()) return { text: '', stats: null } } catch { return { text: '', stats: null } }
  const roots = [root, ...(extraRoots || []).map((r) => String(r || '')).filter((r) => r && low(r) !== low(root))]
  const scanned = await scan(roots, limits)
  const skip = new Set((exclude || []).filter(Boolean).map((p) => low(path.resolve(root, String(p)))))
  const files = scanned.files.filter((f) => !skip.has(low(f.abs)))
  const byAbs = new Map(files.map((f) => [low(f.abs), f]))
  const byName = new Map()
  for (const f of files) {
    const k = f.relLow.split('/').pop()
    if (byName.has(k)) byName.get(k).push(f); else byName.set(k, [f])
  }
  const hasSince = Number.isFinite(sinceMs) && sinceMs > 0
  const isChanged = (f) => hasSince && f.mtimeMs >= sinceMs - 2000
  const changed = files.filter(isChanged).sort((a, b) => b.mtimeMs - a.mtimeMs)
  const state = (f) => (!hasSince ? `最后修改 ${ago(now - f.mtimeMs)}`
    : isChanged(f) ? `这段时间有改动（${ago(now - f.mtimeMs)}）` : `这段时间没有改动（最后修改 ${ago(now - f.mtimeMs)}）`)

  const out = []
  const where = roots.length > 1 ? '项目目录和信任目录内' : '项目目录内'
  if (hasSince) {
    const win = windowText || `本轮指令派发（${ago(now - sinceMs)}）以来`
    if (changed.length) {
      out.push(`${win}，${where}有改动的文件 ${changed.length} 个（新的在前）：`)
      for (const f of changed.slice(0, 20)) out.push(`- ${f.rel}（${ago(now - f.mtimeMs)}，${kbText(f.size)}）`)
      if (changed.length > 20) out.push(`- （另有 ${changed.length - 20} 个没有列出）`)
    } else if (scanned.complete) {
      out.push(`${win}，${where}没有源码、配置或文档类文件被改动（进度和计划文档、依赖与产物目录不算）。`)
    }
  }
  if (!scanned.complete) out.push('（项目目录较大，只扫描了一部分：没列出的文件不等于没改，下面的「没有找到」也不能确定。）')

  const rootLows = roots.map(low)
  const mentionLines = []
  const mentionedFiles = []
  let missing = 0
  for (const raw of mentionedPaths(text)) {
    let t = slash(raw)
    let hits
    let same = []
    let explicit = t.includes('/')
    const isAbs = /^[A-Za-z]:\//.test(t)
    if (isAbs) {
      if (!rootLows.some((r) => t.toLowerCase().startsWith(r + '/'))) continue // 项目目录和信任目录之外的不查
      const f = byAbs.get(t.toLowerCase())
      hits = f ? [f] : []
      explicit = true
    } else {
      t = t.replace(/^(?:\.{1,2}\/)+/, '')
      const key = t.toLowerCase()
      same = byName.get(key.split('/').pop()) || []
      // 同一个相对路径在几处都有（比如主目录和 worktree 各一份）时全算上，不只认项目根下那一份
      const bySuffix = same.filter((f) => ('/' + f.relLow).endsWith('/' + key))
      hits = bySuffix.length ? bySuffix : explicit ? [] : same
    }
    if (t.split('/').includes('..')) continue // 带 .. 的路径不去碰，免得读到目录外面
    if (!hits.length && explicit) {
      // 清单里没有不等于磁盘上没有：产物目录、插件自己的文档目录不在扫描范围，按路径直接再看一眼
      const direct = await statDirect(t, isAbs ? [] : roots)
      if (direct && skip.has(low(direct.abs))) continue // 进度、计划文档本身不提
      if (direct) hits = [direct]
    }
    if (!hits.length && explicit && same.length) {      mentionLines.push(`- ${t}：这个路径没有找到；同名文件有 ${same.slice(0, 3).map((f) => f.rel).join('、')}${same.length > 3 ? ' 等' : ''}`)
      missing++
      continue
    }
    if (hits.length === 1) {
      const f = hits[0]
      mentionLines.push(`- ${t}：存在${f.relLow === t.toLowerCase() ? '' : `（${f.rel}）`}，${state(f)}`)
      if (!mentionedFiles.includes(f) && !f.noRead) mentionedFiles.push(f)
    } else if (hits.length > 1) {
      const touched = hits.filter(isChanged)
      mentionLines.push(`- ${t}：同名文件有 ${hits.length} 个（${hits.slice(0, 3).map((f) => f.rel).join('、')}${hits.length > 3 ? ' 等' : ''}）${hasSince ? `，其中 ${touched.length} 个这段时间有改动` : ''}`)
      for (const f of touched) if (!mentionedFiles.includes(f)) mentionedFiles.push(f)
    } else if (explicit) {
      mentionLines.push(`- ${t}：没有找到（按路径和文件名都找过${scanned.complete ? '' : '；没有扫完，不能确定'}）`)
      missing++
    }
  }
  if (mentionLines.length) out.push('记录里提到的文件：', ...mentionLines.slice(-15))

  // 片段：先取「记录提到且有改动」的，再取其他有改动的源码，最后是提到但没改动的；文档只在被点名时取
  const picked = []
  const pick = (f) => { if (!picked.includes(f) && picked.length < 6 && f.size <= 512 * 1024) picked.push(f) }
  for (const f of mentionedFiles) if (isChanged(f)) pick(f)
  for (const f of changed) if (!DOC_FILE_RE.test(f.rel)) pick(f)
  for (const f of mentionedFiles) pick(f)
  const ids = identifiersOf(text)
  const excerpts = []
  let left = maxBytes - bytesOf(out.join('\n')) - 120
  for (let i = 0; i < picked.length && left > 500; i++) {
    const e = await excerptOf(picked[i], ids, Math.min(4000, Math.floor(left / (picked.length - i))))
    if (e) { excerpts.push(e); left -= bytesOf(e) + 1 }
  }
  if (excerpts.length) out.push('相关代码片段（方括号里是文件和行号）：', ...excerpts)

  while (out.length > 1 && bytesOf(out.join('\n')) > maxBytes) out.pop()
  const body = out.join('\n')
  return { text: body, stats: { scanned: files.length, complete: scanned.complete, changed: changed.length, mentioned: mentionLines.length, missing, excerpts: excerpts.length, bytes: bytesOf(body) } }
}

/** 给分析模型用的一段文字；关掉（kb=0）、没有项目目录或读盘出错都返回空串，不影响分析本身。 */
export async function codeFactsFor({ entry, kb, text = '', since = NaN, windowText = '', exclude = [], extraRoots = [], log = () => {}, tag = 'code-facts', hardMs = CODE_FACTS_HARD_MS, collect = collectCodeFacts } = {}) {
  const n = kb === undefined || kb === null || kb === '' ? CODE_FACTS_DEFAULT_KB : Number(kb)
  if (!(n > 0) || !entry || !entry.projectDir) return ''
  let timer = null
  try {
    const sinceMs = typeof since === 'number' ? since : Date.parse(String(since || ''))
    const work = Promise.resolve().then(() => collect({
      projectDir: entry.projectDir, extraRoots, text, sinceMs, windowText, exclude, maxBytes: Math.min(CODE_FACTS_MAX_KB, n) * 1024,
    }))
    work.catch(() => {})
    const r = await Promise.race([work, new Promise((resolve) => { timer = setTimeout(() => resolve(null), hardMs) })])
    if (!r) { log(`[${tag}] ${entry.id} 读取代码实况超过 ${hardMs}ms，这次不带（不影响分析）`); return '' }    if (r.stats) log(`[${tag}] ${entry.id} 代码实况：改动 ${r.stats.changed} 个、记录提到 ${r.stats.mentioned} 个（没找到 ${r.stats.missing} 个）、片段 ${r.stats.excerpts} 段，共 ${r.stats.bytes}B${r.stats.complete ? '' : '（没有扫完）'}`)
    return r.text
  } catch (e) {
    log(`[${tag}] ${entry.id} 读取代码实况失败（不影响分析）：${String((e && e.message) || e)}`)
    return ''
  } finally { clearTimeout(timer) }
}