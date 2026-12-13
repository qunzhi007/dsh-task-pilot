/**
 * review-evidence.js — 复审要判断的东西，插件先替它读全（G1）。
 *
 * 为什么要有（负责人 2026-11-19：「模型为什么会拿不准，是不是因为没有足够的信息判断？」）：
 * 36 小时运行日志里复审没放行的 16 次，11 次是复审模型调用失败，其余 5 次「拿不准」是同一个原因——
 * 要执行的文件它没读到：3 次按命令里的路径找不到文件，1 次是 pnpm <脚本名> 间接执行，
 * 1 次脚本 45KB 被截在 24KB。没有一次是「读全了仍然判断不了」。
 *
 * 这里做四件事，全部是确定性的只读操作（不调模型、不起子进程）：
 *  1. 路径没解析到 → 在工作区和信任目录里按路径结尾找，找到就附上，并注明是定位到的；
 *  2. pnpm / npm / yarn / bun 运行脚本名 → 读 package.json 里的定义，定义引用的脚本文件一并附上；
 *  3. 单个脚本可附 96KB（原 24KB），一次复审合计 192KB；再大的附开头和结尾；
 *  4. 复审点名还要看的文件（need）→ 只补读工作区内、非凭据的脚本或配置类文件。
 * 不读的口径不变：文件名像凭据的、工作区外的数据文件（json/yaml/psd1），内容不发给复审模型。
 */
import fs from 'node:fs'
import path from 'node:path'

/* 负责人 2026-11-24 指令②「它为什么不能一次性读完脚本内容，是脚本内容太长了吗」：
 * 旧值 96KB/192KB 是按「一次审批的正文成本」拍的，实测造成复审看不到关键文件——
 * 某项目 03:55 那条拒绝里 3 个脚本被截断、6 个完全没名额，复审只能按「看不到」拒。
 * 抬到 256KB/512KB：单文件基本不再截断，一次复审最多约 512KB 正文（约 13 万 token 级）。
 * 名额同步 16 → 32，配合「链跟随 + 模块导入」把一次 vitest 的全部测试与被 import 的模块读完。 */
export const REVIEW_FILE_MAX_BYTES = 256 * 1024
export const REVIEW_TOTAL_MAX_BYTES = 512 * 1024
export const REVIEW_MAX_FILES = 32
/* 只有状态、没有正文的条目（找不到/像凭据/不是普通文件/无权限/总量已满）单独限数：
 * 它们不占正文名额，但也不能无限堆积（每条约 100 字）。 */
export const REVIEW_MAX_STATUS_ONLY = 6
const OLD_FILE_BYTES = 24 * 1024
export const SKIP_DIRS = new Set(['node_modules', '.git', '.hg', '.svn', 'dist', 'build', 'out', 'target', '.next', '.nuxt', '.turbo',
  '.cache', 'coverage', '__pycache__', '.venv', 'venv', '.worktrees', '.dsh-task-pilot', '.pnpm-store'])
const DATA_FILE_RE = /\.(?:json|ya?ml|psd1)$/i
export const SECRET_NAME_RE = /(?:secret|credential|password|passwd|token|apikey|api[_-]key|\.env\b)/i
const NEED_EXT_RE = /\.(?:psm1|psd1|ps1|bat|cmd|sh|bash|zsh|py|js|mjs|cjs|ts|mts|cts|tsx|jsx|json|ya?ml|toml|rb|pl|php|go|rs|lua|gradle|mk|cmake)$|(?:^|\/)(?:makefile|dockerfile|cmakelists\.txt)$/i
const NOT_FOUND = '找不到文件（已按项目目录和命令开头的 cd 目录解析'

const slash = (p) => String(p || '').replace(/\\/g, '/')
const rootKey = (d) => slash(d).replace(/\/+$/, '').toLowerCase()
const uniq = (list) => list.filter((x, i) => x && list.indexOf(x) === i)

/** 把 roots 下的文件按文件名建索引（跳过依赖与产物目录）。有条数和时间上限，没扫完时 complete=false。 */
export function indexFiles(roots, { maxEntries = 30000, maxMs = 600, clock = Date.now } = {}) {
  const byName = new Map()
  const start = Number(clock())
  let seen = 0
  let complete = true
  const stack = uniq((roots || []).map((r) => String(r || '')))
  while (stack.length) {
    const dir = stack.pop()
    let ents
    try { ents = fs.readdirSync(dir, { withFileTypes: true }) } catch { continue }
    for (const e of ents) {
      if (++seen > maxEntries || Number(clock()) - start > maxMs) { complete = false; stack.length = 0; break }
      if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name.toLowerCase())) stack.push(path.join(dir, e.name)); continue }
      const k = e.name.toLowerCase()
      const list = byName.get(k)
      if (list) list.push(path.join(dir, e.name)); else byName.set(k, [path.join(dir, e.name)])
    }
  }
  return { byName, complete, seen }
}

/** 索引里路径以 rel 结尾的文件（按路径段对齐，不区分大小写）。 */
export function findBySuffix(index, rel, limit = 5) {
  const want = slash(rel).replace(/^(?:\.{0,2}\/)+/, '').toLowerCase()
  if (!want || !index) return []
  const base = want.split('/').pop()
  return (index.byName.get(base) || []).filter((f) => ('/' + slash(f).toLowerCase()).endsWith('/' + want)).slice(0, limit)
}

/* 负责人 2026-11-24 指令②③：模型读完命令/脚本就该能自己判定，不该因为「找不到」而拿不准。
 * 某项目实证（2026-11-23 03:48、03:52 两次拒绝）：测试源码写 `from "../path/stages.js"`，
 * 源文件其实叫 stages.ts —— TS/ESM 惯例（编译前由 tsx/vitest 解析），磁盘上没有 .js。
 * 旧逻辑按文件名找同名文件，找不到就标「找不到文件」，复审只能按「无法确定内容」拒。
 * 这里补一层扩展名换名：.js→.ts/.tsx、.mjs→.mts、.cjs→.cts、.jsx→.tsx，其它方向同理。
 * 只在原路径确实不存在时才会走到这里，不改变「找得到就按原路径」的既有行为。 */
export const EXT_SWAP = {
  '.js': ['.ts', '.tsx'], '.mjs': ['.mts'], '.cjs': ['.cts'], '.jsx': ['.tsx'],
  '.ts': ['.js'], '.tsx': ['.jsx', '.js'], '.mts': ['.mjs'], '.cts': ['.cjs'],
}

/** 原路径不存在时去索引里找：先用整段相对路径，再用末两段，最后只按文件名。 */
export function locateFile(p, roots, index) {
  const raw = slash(p)
  const low = raw.toLowerCase()
  let rel = raw
  for (const r of roots || []) {
    const k = rootKey(r)
    if (k && low.startsWith(k + '/')) { rel = raw.slice(k.length + 1); break }
  }
  /* 扩展名换名候选排在最前：同目录同名的 .ts 比「工作区别处同名文件」可信得多。 */
  const ext = path.extname(rel).toLowerCase()
  const swapped = (EXT_SWAP[ext] || []).map((e) => rel.slice(0, -ext.length) + e)
  for (const t of uniq(swapped)) {
    const hits = findBySuffix(index, t)
    if (hits.length === 1) return hits
  }
  const segs = rel.split('/').filter((s) => s && s !== '.' && s !== '..' && !/^[A-Za-z]:$/.test(s))
  for (const t of uniq([segs.join('/'), segs.slice(-2).join('/'), segs.slice(-1).join('/')])) {
    const hits = findBySuffix(index, t)
    if (hits.length) return hits
  }
  return []
}

function readHeadTail(file, size, cap) {
  const headN = Math.floor(cap * 0.7)
  const tailN = cap - headN
  const fd = fs.openSync(file, 'r')
  try {
    const head = Buffer.alloc(headN)
    fs.readSync(fd, head, 0, headN, 0)
    const tail = Buffer.alloc(tailN)
    fs.readSync(fd, tail, 0, tailN, size - tailN)
    return `${head.toString('utf8')}\n……（中间省略 ${size - cap} 字节）……\n${tail.toString('utf8')}`
  } finally { fs.closeSync(fd) }
}

/**
 * 读出要交给复审的脚本正文。每项 { path, inProject, size?, content?, truncated?, status?, note? }：
 * status 为空表示读到了全文；note 是「这个文件是按文件名定位到的」一类说明。
 * v0.4.107：链上跟随——读到一个脚本后，把它正文里引用的下层脚本排进队一并附上
 * （DLL 验收链 ff-batch→compare-run→run-one-quiet→ab-series3→f4-run-one-keeplog 的下游
 * 全写在上游脚本的参数默认值 / Join-Path 里，命令行上不出现，复审因此反复「看不到下游」拒绝）。
 */
/** 下层脚本引用抽取：Join-Path $PSScriptRoot 字面量、正文里的绝对路径、对脚本目录 resolve 后真实存在的相对路径。 */
const NESTED_EXT = 'psm1|psd1|ps1|bat|cmd|py|mjs|cjs|js|ts|sh'
const NESTED_REL_RE = new RegExp(`(?:^|[\\s(=,&;|'"\\[])((?:\\.{1,2}[\\\\/])?[A-Za-z0-9_.\\\\/-]*\\.(?:${NESTED_EXT}))(?=$|[\\s'"&|,;)\\]])`, 'gm')
export function nestedScriptRefs(content, scriptDir) {
  const text = String(content || '')
  const dir = String(scriptDir || '.')
  const out = []
  const seen = new Set()
  const push = (p) => {
    const s = String(p || '').trim()
    if (!s || seen.has(s.toLowerCase())) return
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) return
    seen.add(s.toLowerCase())
    out.push(s)
  }
  for (const m of text.matchAll(new RegExp(`Join-Path\\s+\\$?PSScriptRoot\\s+['"]([^'"]+\\.(?:${NESTED_EXT}))['"]`, 'gi'))) {
    push(path.resolve(dir, m[1]))
  }
  for (const m of text.matchAll(new RegExp(`[A-Za-z]:[\\\\/][^\\s"';|&()<>]*?\\.(?:${NESTED_EXT})`, 'g'))) {
    push(m[0])
  }
  for (const m of text.matchAll(NESTED_REL_RE)) {
    try {
      const r = path.resolve(dir, m[1])
      if (fs.statSync(r).isFile()) push(r)
    } catch { /* 相对引用不存在的不是脚本链，不收 */ }
  }
  return out.slice(0, 10)
}

/**
 * v0.4.108（T-107）：TS/JS 模块导入单独成一层（`import … from './x.js'`、`import('./x')`、`require('./x')`）。
 * 某项目实证：g0-smoke.test.ts 写 `from "../../evals/scripts/run-g0.js"`，源文件其实是 run-g0.ts，
 * 旧抽取只认「同名文件存在」→ 复审按「导入的模块未附内容」拒（2026-11-22 03:33 那次）。
 * 与 nestedScriptRefs 分开的原因：模块是「顺带补读」，只能花剩余预算——实测 9 个测试文件
 * import 出 13 个模块，混在脚本链一批里会把测试文件自己挤成 4KB、还有 6 个整份没名额。
 * 只处理相对导入；外部包（`vitest` 等）不跟。
 */
export function importRefsFromContent(content, scriptDir, { max = 6 } = {}) {
  const text = String(content || '')
  const dir = String(scriptDir || '.')
  const out = []
  const seen = new Set()
  const EXT_SWAP = { '.js': ['.ts', '.tsx'], '.mjs': ['.mts'], '.cjs': ['.cts'], '.jsx': ['.tsx'] }
  for (const m of text.matchAll(/(?:from\s*|import\s*\(\s*|require\s*\(\s*)['"]([^'"]+)['"]/g)) {
    if (out.length >= max) break
    const spec = String(m[1] || '')
    if (!spec.startsWith('.')) continue
    const base = path.resolve(dir, spec)
    const ext = path.extname(base).toLowerCase()
    const cands = [base, ...(EXT_SWAP[ext] || []).map((e2) => base.slice(0, -ext.length) + e2)]
    if (!ext) for (const e2 of ['.ts', '.tsx', '.js', '.mjs', '.cjs']) cands.push(base + e2)
    for (const c of cands) {
      try {
        if (fs.statSync(c).isFile()) {
          if (!seen.has(c.toLowerCase())) { seen.add(c.toLowerCase()); out.push(c) }
          break
        }
      } catch { /* 试下一个候选 */ }
    }
  }
  return out
}

export function readScriptsForReview(scriptPaths, projectDir, trustedDirs = [], opts = {}) {
  const { redact = (s) => s, maxFiles = REVIEW_MAX_FILES, fileMax = REVIEW_FILE_MAX_BYTES, totalMax = REVIEW_TOTAL_MAX_BYTES, statusMax = REVIEW_MAX_STATUS_ONLY, find = {} } = opts
  const rootsRaw = uniq([projectDir, ...(trustedDirs || [])].map((d) => String(d || '')))
  const roots = rootsRaw.map(rootKey)
  let index = opts.index || null
  const getIndex = () => (index || (index = indexFiles(rootsRaw, find)))
  const out = []
  const seen = new Set()
  let budget = totalMax
  /* v0.4.108（T-107）：名额分两条线——读到正文的条目占 maxFiles（16），
   * 只有状态的条目占 statusMax（6）。旧实现两类共用一个 out.length < maxFiles 名额，
   * 一个「找不到」的点名就把链尾脚本挤掉（23:30 P6d 实证）。 */
  let readN = 0
  let statusN = 0
  const statusOnly = (item) => { if (statusN < statusMax) { out.push(item); statusN += 1 } }
  const queue = uniq((scriptPaths || []).map((p) => String(p || ''))).map((p) => ({ p }))
  while (queue.length && (readN < maxFiles || statusN < statusMax)) {
    const { p, located, chainFrom } = queue.shift()
    const key = slash(p).toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    const inProject = roots.some((r0) => key === r0 || key.startsWith(r0 + '/'))
    const chainNote = chainFrom ? `由链上脚本「${chainFrom}」引用` : ''
    let st
    try { st = fs.statSync(p) } catch (e) {
      const code = String((e && e.code) || '')
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        statusOnly({ path: p, inProject, status: '无法读取（被沙箱拦截/无权限）→ 模型须 human：' + (code || String((e && e.message) || e)) })
        continue
      }
      const hits = located ? [] : locateFile(p, rootsRaw, getIndex())
      if (hits.length && hits.length <= 3) {
        const more = getIndex().complete ? '' : '；工作区较大没有扫完，可能还有同名文件'
        /* 换名命中（.js→.ts 等）单独说明，让复审知道「写 .js 实际是 TS 源文件」是正常写法，不是缺文件。 */
        const swappedHit = hits.find((h) => path.extname(String(h)).toLowerCase() !== path.extname(String(p)).toLowerCase())
        const note = hits.length === 1
          ? (swappedHit
            ? `命令里写的路径「${p}」不存在，按 TS/ESM 惯例换扩展名后在工作区内定位到唯一源文件（这是正常写法，不是缺文件）${more}`
            : `命令里写的路径「${p}」不存在，这是按文件名在工作区内定位到的唯一匹配${more}`)
          : `命令里写的路径「${p}」不存在，工作区内同名文件有 ${hits.length} 个，逐个附上${more}`
        queue.unshift(...hits.map((h) => ({ p: h, located: note })))
        continue
      }
      statusOnly({ path: p, inProject, status: (chainNote ? chainNote + '，但' : '') + NOT_FOUND + (hits.length ? `；工作区内同名文件有 ${hits.length} 个${hits.length >= 5 ? '以上' : ''}，无法确定是哪一个）` : '；按文件名在工作区内也没有找到）') })
      continue
    }
    if (!st.isFile()) { statusOnly({ path: p, inProject, status: '不是普通文件 → 模型须 human' }); continue }
    if (DATA_FILE_RE.test(key) && (SECRET_NAME_RE.test(path.basename(key)) || !inProject)) {
      statusOnly({ path: p, size: st.size, inProject, status: inProject
        ? '文件名像凭据文件，内容不外发给复审模型（未附内容）'
        : '工作区外的数据文件，内容不外发给复审模型（未附内容）' })
      continue
    }
    if (readN >= maxFiles) {
      statusOnly({ path: p, size: st.size, inProject, status: `本次复审正文已达上限（${maxFiles} 个文件），这个脚本未附正文`, ...(located || chainFrom ? { note: [located, chainNote].filter(Boolean).join('；') } : {}) })
      continue
    }
    /* v0.4.108（T-107）：预算快用完时按剩余个数公平分配，避免「前几个吃满、后面的一个字节都没有」。
     * 实测 12 个 21KB 文件（合计 246KB）对 192KB 预算：旧实现前 10 个占满、最后 2 个完全没正文
     * → 复审按「未附内容」拒绝。现在每个至少拿 budget/剩余个数（下限 4KB，够看头尾与关键调用）。 */
    const pending = Math.max(1, queue.length + 1)
    const cap = Math.min(fileMax, budget, Math.max(4096, Math.floor(budget / pending)))
    if (cap < 2048) {
      statusOnly({ path: p, size: st.size, inProject, status: `本次复审可附的脚本总量已满（${Math.round(totalMax / 1024)}KB），这个文件未附内容`, ...(located || chainFrom ? { note: [located, chainNote].filter(Boolean).join('；') } : {}) })
      continue
    }
    try {
      const truncated = st.size > cap
      const raw = truncated ? readHeadTail(p, st.size, cap) : fs.readFileSync(p, 'utf8')
      const content = redact(raw)
      budget -= Math.min(st.size, cap)
      readN += 1
      const noteBits = [located, chainNote].filter(Boolean)
      out.push({ path: p, size: st.size, inProject, content, truncated, ...(noteBits.length ? { note: noteBits.join('；') } : {}),
        status: truncated ? `文件 ${st.size}B 超过可附上限 ${Math.round(cap / 1024)}KB，已附开头和结尾、中间省略（已截断）` : undefined })
      /* 链上跟随：这份脚本引用的下层脚本排进队（存在与否都附——存在给正文，不存在如实标注）。 */
      for (const ref of nestedScriptRefs(raw, path.dirname(p))) {
        queue.push({ p: ref, chainFrom: path.basename(p) })
      }
    } catch (e) {
      statusOnly({ path: p, size: st.size, inProject, status: '无法读取（被沙箱拦截/无权限）→ 模型须 human：' + String((e && e.code) || (e && e.message) || e) })
    }
  }
  return out
}

/** 命令里出现的包管理器调用：{ pm, name（脚本名）, dir（-C/--dir/--prefix）, filter（--filter/-F/workspace） }。 */
export function parsePmInvocations(cmdText) {
  const out = []
  const re = /(?:^|[\s;&|(`])(pnpm|npm|yarn|bun)(?:\.cmd|\.exe)?[ \t]+([^\r\n;&|)]*)/gi
  for (const m of String(cmdText || '').matchAll(re)) {
    const pm = m[1].toLowerCase()
    const toks = (m[2].match(/"[^"]*"|'[^']*'|\S+/g) || []).map((t) => t.replace(/^(["'])(.*)\1$/, '$2'))
    let dir = ''
    let filter = ''
    let name = ''
    for (let i = 0; i < toks.length; i++) {
      const t = toks[i]
      if (t === '--') break
      if (t.startsWith('-')) {
        const eq = t.indexOf('=')
        const key = eq > 0 ? t.slice(0, eq) : t
        const isDir = key === '-C' || key === '--dir' || key === '--prefix' || key === '--cwd'
        const isFilter = key === '--filter' || key === '-F' || key === '--workspace' || (key === '-w' && pm === 'npm')
        const val = eq > 0 ? t.slice(eq + 1) : (isDir || isFilter ? String(toks[++i] || '') : '')
        if (isDir) dir = val
        else if (isFilter) filter = val
        continue
      }
      if (t === 'run' || t === 'run-script') { name = String(toks[i + 1] || ''); break }
      if (t === 'workspace' && pm === 'yarn') { filter = String(toks[i + 1] || ''); i += 1; continue }
      name = t
      break
    }
    if (name && !name.startsWith('-') && !name.startsWith('$')) out.push({ pm, name, dir, filter })
  }
  return out
}

function readPkg(dir) {
  try {
    const file = path.join(dir, 'package.json')
    const st = fs.statSync(file)
    if (!st.isFile() || st.size > 512 * 1024) return null
    const j = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
    if (!j || typeof j !== 'object') return null
    return { file, dir, name: String(j.name || ''), scripts: j.scripts && typeof j.scripts === 'object' ? j.scripts : {} }
  } catch { return null }
}

/**
 * pnpm / npm / yarn / bun 运行脚本名时，把 package.json 里的定义展开给复审。
 * @returns {{ notes: string[], files: string[] }} notes 是定义原文，files 是定义里引用的脚本文件
 */
export function packageScriptsOf(cmdText, { projectDir, cdDir = '', extractFiles = () => [], getIndex = null, maxNotes = 6 } = {}) {
  const notes = []
  const files = []
  const visited = new Set()
  const root = String(projectDir || '')
  const relOf = (f) => (root ? slash(path.relative(root, f)) || '.' : slash(f))
  const walk = (text, baseDir, depth) => {
    if (depth > 3) return
    for (const inv of parsePmInvocations(text)) {
      if (notes.length >= maxNotes) return
      const base = baseDir || root
      const dirs = []
      if (inv.dir && !inv.dir.startsWith('$')) dirs.push(path.resolve(base, inv.dir))
      if (inv.filter && /^\.{0,2}[\\/]/.test(inv.filter)) dirs.push(path.resolve(base, inv.filter))
      else if (inv.filter && getIndex) {
        for (const f of findBySuffix(getIndex(), 'package.json', 150)) {
          const p = readPkg(path.dirname(f))
          if (p && p.name === inv.filter) dirs.push(p.dir)
        }
      }
      if (!inv.dir && !inv.filter) {
        // 包管理器从当前目录往上找最近的 package.json
        for (let d = base, i = 0; d && i < 8; i++) {
          dirs.push(d)
          const up = path.dirname(d)
          if (up === d || (root && rootKey(d) === rootKey(root))) break
          d = up
        }
        dirs.push(root)
      }
      for (const d of uniq(dirs)) {
        const pkg = readPkg(d)
        if (!pkg || typeof pkg.scripts[inv.name] !== 'string') continue
        const vkey = rootKey(pkg.file) + '|' + inv.name
        if (visited.has(vkey)) break
        visited.add(vkey)
        for (const n of ['pre' + inv.name, inv.name, 'post' + inv.name]) {
          const def = pkg.scripts[n]
          if (typeof def !== 'string' || !def.trim()) continue
          notes.push(`package.json 脚本定义（${relOf(pkg.file)}）：「${n}」= ${def.slice(0, 600)}`)
          for (const f of extractFiles({ command: def }, pkg.dir) || []) if (!files.includes(f)) files.push(f)
          walk(def, pkg.dir, depth + 1)
        }
        break
      }
    }
  }
  walk(String(cmdText || ''), cdDir || root, 0)
  return { notes: notes.slice(0, maxNotes), files }
}

/** 复审点名要补读的文件：只留工作区（含信任目录）内、文件名不像凭据的脚本或配置类文件。 */
export function safeNeed(need, projectDir, trustedDirs = []) {
  const roots = uniq([projectDir, ...(trustedDirs || [])].map((d) => String(d || ''))).map(rootKey)
  const paths = []
  const notes = []
  /* v0.4.121（审计轻微）：GATE_SYSTEM 文案与 autogate.js 解析侧都是「最多 8 个」need 路径，
     这里旧取 6 会把模型列出的第 7/8 个静默丢弃；对齐到 8。 */
  for (const raw of (Array.isArray(need) ? need : []).slice(0, 8)) {
    const s = String(raw || '').trim().replace(/^["'`]+|["'`]+$/g, '')
    if (!s || s.length > 400 || /^\$|[*?<>|]/.test(s)) continue
    const abs = path.isAbsolute(s) ? path.normalize(s) : path.resolve(String(projectDir || '.'), s)
    const k = slash(abs).toLowerCase()
    if (!roots.some((r) => k === r || k.startsWith(r + '/'))) { notes.push(`复审要求补读的「${s}」在工作区外，不补读`); continue }
    if (SECRET_NAME_RE.test(path.basename(k))) { notes.push(`复审要求补读的「${s}」文件名像凭据文件，不补读`); continue }
    if (!NEED_EXT_RE.test(k)) { notes.push(`复审要求补读的「${s}」不是脚本或配置类文本文件，不补读`); continue }
    if (!paths.includes(abs)) paths.push(abs)
  }
  return { paths, notes }
}

/** 附的正文超过旧上限 24KB 的部分，每 4KB 给复审多 1 秒（最多 60 秒）；没超过就不加。 */
export function reviewExtraMs(bytes) {
  return Math.min(60000, 1000 * Math.ceil(Math.max(0, Number(bytes || 0) - OLD_FILE_BYTES) / 4096))
}

/**
 * T-85：从已读到的脚本内容里抽出它引用的其它脚本路径（-File / 解释器 + 脚本路径两种写法）。
 * 相对路径按该脚本所在目录解析；只收真实存在的普通文件。导出供离线直测。
 * 与 readScriptsForReview 内部的 nestedScriptRefs 互补：它覆盖 -File 字面/变量常见写法，
 * nestedScriptRefs 覆盖 Join-Path $PSScriptRoot 拼接与裸相对引用（DLL 实证链是两种都有）。
 */
export function scriptRefsFromContent(content, baseDir, { maxPerLevel = 6 } = {}) {
  const out = []
  const text = String(content || '')
  if (!text) return out
  const EXT = 'psm1|psd1|ps1|bat|cmd|py|js|mjs|cjs|ts|sh'
  const re = new RegExp(`(?:--?f(?:ile)?|dotnet\\s+(?:\\S+\\s+)?)\\s*["']?([^"'\\s;&|]+\\.(?:${EXT}))`, 'gi')
  let m
  while ((m = re.exec(text)) && out.length < maxPerLevel) {
    const raw = String(m[1] || '')
    if (!raw || /^\$/.test(raw)) continue
    const p = /^(?:[A-Za-z]:[\\/]|\\\\)/.test(raw) ? raw : path.resolve(String(baseDir || '.'), raw)
    try { if (!fs.statSync(p).isFile()) continue } catch { continue }
    if (!out.includes(p)) out.push(p)
  }
  return out
}

/**
 * 一次复审要附的全部材料。tools 由 autogate 传入（commandTextOf / leadingDirOf / scriptFilesFromArgs / redactSecrets），
 * 避免两个文件互相 import。
 * @returns {{ scriptReview: object[], notes: string[], bytes: number, extraMs: number }}
 */
export function gatherReviewEvidence({ args, rules = {}, isScript = false, projectDir = '', trustedDirs = [], need = [], tools = {}, find = {} } = {}) {
  const { commandTextOf = () => '', leadingDirOf = () => '', scriptFilesFromArgs = () => [], redactSecrets = (s) => s } = tools
  const rootsRaw = uniq([projectDir, ...(trustedDirs || [])].map((d) => String(d || '')))
  let index = null
  const getIndex = () => (index || (index = indexFiles(rootsRaw, find)))
  const cmdText = commandTextOf(args)
  // 包管理器脚本名不管规则层算不算「脚本执行」都展开：命令里没有这类调用时什么都不读
  const pkg = packageScriptsOf(cmdText, { projectDir, cdDir: leadingDirOf(cmdText, projectDir), extractFiles: scriptFilesFromArgs, getIndex })
  const wanted = safeNeed(need, projectDir, trustedDirs)
  const paths = [...wanted.paths, ...pkg.files, ...(isScript ? (rules.scriptPaths || []) : [])]
  /* v0.4.108（T-107）：多批读取共享同一份预算与名额——readScriptsForReview 每次调用都从头算
   * totalMax/maxFiles，分批调用会各自拿满一份（实测 9 测试文件 + 6 模块 = 248KB > 192KB）。
   * 这里把「已花正文量 / 已用正文名额」带下去。 */
  let spent = 0
  let usedFiles = 0
  const readBatch = (batchPaths) => {
    if (!batchPaths.length) return []
    const out = readScriptsForReview(batchPaths, projectDir, trustedDirs, {
      redact: redactSecrets, find, index: getIndex(),
      totalMax: Math.max(0, REVIEW_TOTAL_MAX_BYTES - spent),
      maxFiles: Math.max(0, REVIEW_MAX_FILES - usedFiles),
    })
    const got = out.filter((s) => s.content)
    usedFiles += got.length
    spent += got.reduce((n, s) => n + Buffer.byteLength(s.content, 'utf8'), 0)
    return out
  }
  let scriptReview = readBatch(paths)
  /* T-85：scriptRefsFromContent 兜底补读——readScriptsForReview 的链跟随已覆盖 Join-Path /
   * 相对引用（DLL 实证链全靠它们）；这里补 -File 字面量写法（相对路径按脚本目录解析），
   * 两套抽取器互补。上限 3 轮、新增合计 8 个，预算仍受 192KB 总量约束。 */
  /* v0.4.108（T-107）：链深度与新增数放宽——DLL 验收链实测最深 4 层
   * （ff-ab → ff-batch → compare-run → ab-series3 → keeptl → keeplog），旧上限 3 轮会把链尾截掉。 */
  const LIMIT_ROUNDS = 5
  const LIMIT_NEW = 12
  let added = 0
  for (let round = 0; round < LIMIT_ROUNDS; round++) {
    const known = new Set(scriptReview.filter((s) => s.path).map((s) => slash(s.path).toLowerCase()))
    const nextPaths = []
    for (const s of scriptReview) {
      if (!s || !s.content || !s.path) continue
      if (nextPaths.length >= LIMIT_NEW - added) break
      for (const ref of scriptRefsFromContent(s.content, path.dirname(s.path))) {
        const k = slash(ref).toLowerCase()
        if (known.has(k)) continue
        known.add(k)
        nextPaths.push(ref)
        if (nextPaths.length >= LIMIT_NEW - added) break
      }
    }
    if (!nextPaths.length) break
    added += nextPaths.length
    scriptReview = [...scriptReview, ...readBatch(nextPaths)]
  }
  /* v0.4.108（T-107）：模块导入「顺带补读」单独一批——只在脚本链读完、还有余量时做。
   * 理由见 importRefsFromContent 注释：9 个测试文件 import 出 13 个模块时，混一批会把
   * 命令点名的测试文件正文挤成 4KB、还有整份没名额的。这里限 6 个模块、仅在余量 > 25% 预算时补。 */
  const bytes0 = spent
  if (bytes0 < REVIEW_TOTAL_MAX_BYTES * 0.75) {
    const known0 = new Set(scriptReview.filter((s) => s.path).map((s) => slash(s.path).toLowerCase()))
    const modPaths = []
    for (const s of scriptReview) {
      if (!s || !s.content || !s.path) continue
      if (modPaths.length >= 6) break
      for (const ref of importRefsFromContent(s.content, path.dirname(s.path), { max: 6 - modPaths.length })) {
        const k = slash(ref).toLowerCase()
        if (known0.has(k)) continue
        known0.add(k)
        modPaths.push(ref)
      }
    }
    if (modPaths.length) {
      scriptReview = [...scriptReview, ...readBatch(modPaths)]
    }
  }
  const bytes = spent
  return { scriptReview, notes: [...pkg.notes, ...wanted.notes], bytes, extraMs: reviewExtraMs(bytes) }
}