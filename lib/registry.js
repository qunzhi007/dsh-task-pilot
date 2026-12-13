/**
 * registry.js — 全局项目注册表 + 项目内配置目录（类似 .cursor）+ 凭据存储。
 *
 * 关键约束（本轮用户要求）：
 *  - 注册表按 entryId 去重，**不按 projectDir 去重**：同一项目目录可以重复登记多条，
 *    各自拥有不同的方案/计划/进度文档、固定指令、sessionId、纠偏开关。
 *  - 插件只读业务文档；只在「新添加项目」这一次生成 .dsh-task-pilot/ 骨架，
 *    之后写权限仅限 projects/<id>.json、instructions/<id>.md、logs/<id>/；
 *    「创建计划」第一次用到时补写 instructions/ 下两份计划规范（已存在不覆盖）。
 *  - 飞书 webhook/secret 存 ~/.dsh/state/dsh-task-pilot/secrets.json，绝不写进项目目录。
 */
import fs from 'node:fs'
import path from 'node:path'
import { createJsonStore, newEntryId, md5, iso } from './state.js'
import {
  DEFAULT_ENTRY, normalizeEntryConfig, validateDocuments,
  pilotDirOf, entryStateDir, resolveDocPath,
} from './config.js'
import { INSTRUCTION_TEMPLATE, expandInstruction, fingerprint } from './prompt.js'
import { PLAN_GUIDE_FILE, PLAN_SPEC_FILE, PLAN_GUIDE_TEMPLATE, PLAN_SPEC_TEMPLATE } from './plan-format.js'
import { appendLog } from './progress.js'
import { renameWithRetry } from './pure/fs-retry.js'

function clone(v) { return JSON.parse(JSON.stringify(v)) }

/**
 * v0.4.41（用户第 31 轮①②）：「项目回收站」——每个项目目录内各一个 .trash。
 *
 * 设计（2026-12-01：全局回收站已移除，项目回收站是唯一机制）：
 *  - 插件内部旧文件（日志轮转、计划重建）与任务模型的删除，统一进 <项目>/.trash；
 *    不再有 state 侧的全局回收根目录。
 *  - 项目回收站**只建本任务自己的那一个**：<entry.projectDir>/.trash。
 *    2026-12-01（负责人）：「当前的项目是 D:\projects\legacy-app，那么就只增加它自己的 .trash，
 *    其他的白名单也是给当前项目设置的，所以都以当前项目的回收站来」——此前会把
 *    autogate.trustedDirs 里每条都各建一个 .trash（my-app、_evidence 等），等于跨项目乱建，
 *    白名单目录的删除也该归到当前项目自己的回收站，而不是在别人目录下建 .trash。
 *  - 目录内放一份 README.txt 说明「只移动、绝不真删」。
 *  - 只创建、绝不删除；幂等（已存在原样保留，README 不覆盖）。
 *
 * 返回 { roots: string[], created: string[], errors: string[] }。
 * 纯 fs 操作，可离线断言；任何单项失败都记入 errors，不影响其它目录。
 */
export const PROJECT_TRASH_DIR_NAME = '.trash'
export const PROJECT_TRASH_README = `项目回收目录（严禁真实删除）

用途：本任务内任何「删除文件或目录」的意图，一律改为把目标移动（剪切）到本目录，
     不得使用 rm / del / Remove-Item / fs.unlink / fs.rm 等真实删除。
     例：Move-Item -LiteralPath '<目标>' -Destination '<本目录>\\<名称>.<时间戳>'

规则：
  - 编译产物 bin / obj / build 由构建工具自行重建，不需要任务侧发删除命令；
    若确需清理，同样移动到本目录，不真删。
  - 插件每日按日期归档（<本目录>\\YYYY-MM-DD\\），滚动保留 7 天，
    更早的日期目录移入 <本目录>\\archive\\（仍是移动，不是删除），误删可找回。
  - 目标属于哪个项目，就移动到哪个项目下的 .trash，不要跨项目混放。
`

/**
 * 本任务的项目回收站根目录：只有 entry.projectDir 自己。
 * 2026-12-01 负责人明确：白名单目录是为当前项目服务的，删除一律归到当前项目自己的 .trash，
 * 不在每个白名单目录下各建一个。config 参数保留兼容（调用方不用改签名），但不再参与。
 */
export function projectTrashRootsOf(entry, config) {
  const s = String(entry?.projectDir || '').trim()
  if (!s) return []
  return [path.resolve(s)]
}

/**
 * 当前项目自己的回收目录 <projectDir>/.trash（2026-12-01：全局回收站已移除）。
 * 建目录时顺带写 README 标记（幂等）——否则 rotateProjectTrash 的 README 门控会让
 * 日志轮转/旧文档进了 .trash 却永不归档，且返回 ok:true 假成功（独立审计 BUG-1）。
 */
function projectTrashDirOf(entry) {
  const roots = projectTrashRootsOf(entry)
  if (!roots.length) return ''
  const dir = path.join(roots[0], PROJECT_TRASH_DIR_NAME)
  try {
    fs.mkdirSync(dir, { recursive: true })
    const readme = path.join(dir, 'README.txt')
    if (!fs.existsSync(readme)) fs.writeFileSync(readme, PROJECT_TRASH_README, 'utf8')
  } catch {}
  return dir
}

/** 在每个项目目录下创建 .trash（幂等）。返回 created 列表，供界面提示。 */
export function ensureProjectTrashDirs(entry, config) {
  const out = { roots: projectTrashRootsOf(entry, config), created: [], errors: [] }
  for (const root of out.roots) {
    try {
      const tDir = path.join(root, PROJECT_TRASH_DIR_NAME)
      const existed = fs.existsSync(tDir)
      fs.mkdirSync(tDir, { recursive: true })
      const readme = path.join(tDir, 'README.txt')
      if (!fs.existsSync(readme)) fs.writeFileSync(readme, PROJECT_TRASH_README, 'utf8')
      if (!existed) out.created.push(tDir)
    } catch (error) {
      out.errors.push(`${root}: ${String(error && error.message || error)}`)
    }
  }
  return out
}

/** 指令里「项目回收站」段落（幂等替换：已有同名段落就整段换掉）。 */
export const PROJECT_TRASH_SECTION_HEAD = '## 项目回收站（严禁真实删除）'
export function renderProjectTrashSection(roots) {
  const lines = roots.map((r) => path.join(r, PROJECT_TRASH_DIR_NAME))
  return [
    PROJECT_TRASH_SECTION_HEAD,
    '',
    /* 2026-12-01：只有一个项目回收站——当前项目自己的 .trash；白名单目录的删除也归到这里。 */
    '- 本项目回收站（任何删除都移动到当前项目自己的这个目录，不跨项目混放）：',
    ...lines.map((p) => `  - \`${p}\``),
    '- 任何「删除文件或目录」意图都禁止 rm / del / Remove-Item / fs.unlink / fs.rm；改为 `Move-Item` 到上面的目录。',
    '- bin / obj / build 是编译产物、可由构建重建，任务侧不需要发删除命令；确需清理同样移动到回收站。',
    '- 插件每日按日期归档、滚动保留 7 天，更早的移入 archive（移动而非删除），误删可找回。',
    '',
  ].join('\n')
}

/**
 * 把项目回收站段落写进指令全文，幂等：
 *  - 已有该段 → 用正则整段替换到下一个同级标题（或文末）之前；
 *  - 没有 → 插到「## 本轮补充」之前（保证不污染冻结前缀尾部语义），否则追加到文末。
 * 不动其它任何字符，避免覆盖手写的长指令（TP·006 是 91 行自定义文件）。
 */
  /**
   * v0.4.41：定向同步「## 文档绑定」段内的路径字面量。
   *
   * 做法（不删减、不重写）：
   *  - 只在「## 文档绑定」到下一个 `## ` 标题之间操作；
   *  - 对该段内出现的**旧文档路径**（按文件名识别：同 basename 但目录/文件名不同的路径），
   *    替换为 documents 里对应角色的新绝对路径；
   *  - 逐字替换，不动该段其它文字，也不动全文其它段落；
   *  - 找不到旧路径（比如用户本来就没写路径）→ 不插入、不追加，返回 changes=[]。
   *
   * 识别规则：进度/方案/计划三类路径的 basename 若含「实施记录」「方案」「计划」，
   * 就把段内所有指向**同目录但不同文件**的旧记录名换成新名。这样既覆盖自定义写法，
   * 又不会误伤参考文档（basename 不同）。
   */
  /**
   * v0.4.42：判断指令文件是否仍是 scaffold 首写的**未展开标准模板**。
   * 判据：同时出现 ≥2 个已知模板变量（goal/solutionPath/planPath/progressPath/
   * referencePaths/trashDir/collabSection）。人工正文里零散的 {{myVar}} 不算。
   * 这样「人工在某些段落加了要求 + 残留一个 {{}} 字样」不会被全量重写。
   */
  function looksLikeRawInstructionTemplate(text) {
    const known = ['goal', 'solutionPath', 'planPath', 'progressPath', 'referencePaths', 'trashDir', 'collabSection']
    const found = new Set()
    for (const m of String(text || '').matchAll(/\{\{\s*(\w+)\s*\}\}/g)) {
      if (known.includes(m[1])) found.add(m[1])
    }
    return found.size >= 2
  }

  function syncDocumentBindings(text, documents) {
    const body = String(text || '')
    const changes = []
    /* v0.4.42（用户反馈④）：标题放宽——人工可能把段落叫「文档与路径」「文档绑定（只读）」等，
     * 原来只认精确 '## 文档绑定' 会匹配不到、路径不更新。 */
    const headRe = /^##[^\n]*(文档绑定|文档与路径|文档路径|文档清单)[^\n]*$/m
    const start = body.search(headRe)
    if (start < 0) return { text: body, changes }
    /* v0.4.42：同步范围改为**全文**——人工可能把文档路径写在任意段落，
     * 只扫「文档绑定」段会漏。但仍严格只替换「同类文档的旧文件名」，
     * 不动任何其它文字（见下方 keyword 判定），因此不破坏人工添加的内容。 */
    let seg = body

    const pairs = [
      ['solutionPath', '方案'],
      ['planPath', '计划'],
      ['progressPath', '实施记录'],
    ]
    for (const [key] of pairs) {
      const newPath = String(documents[key] || '')
      if (!newPath) continue
      const newBase = path.basename(newPath)
      // 收集段内所有反引号包裹的绝对路径，找出「同 basename 关键词但文件名不同」的旧记录名
      const candidates = new Set()
      for (const m of seg.matchAll(/`([^`]*\\[^`]*\.md)`/g)) candidates.add(m[1])
      for (const oldPath of candidates) {
        if (oldPath === newPath) continue
        const oldBase = path.basename(oldPath)
        // 只同步「实施记录」「方案」「计划」类文档；且旧新 basename 必须以同一关键词归类
        const keyword = /实施记录/.test(newBase) && /实施记录/.test(oldBase) ? '实施记录'
          : /方案/.test(newBase) && /方案/.test(oldBase) ? '方案'
          : /计划/.test(newBase) && /计划/.test(oldBase) ? '计划' : ''
        if (!keyword) continue
        if (oldBase === newBase) continue
        /* v0.4.41：只替换**同目录**下的旧文件名为新文件名——绝不改路径的目录部分。
         * 用户自定义指令里「宿主同名副本」是另一个目录下的独立文件，必须保留原目录，
         * 否则两份记录会被写成同一个绝对路径，破坏「两份同步」语义（实测发现的坑）。 */
        const oldDir = path.dirname(oldPath)
        const newPathForOldDir = path.join(oldDir, newBase)
        if (newPathForOldDir === oldPath) continue
        const before = seg
        seg = seg.split(oldPath).join(newPathForOldDir)
        if (seg !== before) changes.push({ from: oldPath, to: newPathForOldDir, role: key })
      }
    }
    return { text: seg, changes }
  }

/**
 * v0.4.93（T-36，使用者 2026-11-15 实机「插件大升级」p-1a2b3c4d）：
 * 同步固定指令「## 每轮开工前（必做）」段里的方案 / 计划 / 进度三行与参考文档块。
 *
 * 背景：标准模板把文档路径写在「每轮开工前」段（`   - 方案：{{solutionPath}}` 等），
 * 而 syncDocumentBindings 只认「## 文档绑定」这类标题、只替换反引号里的路径——
 * 模板展开过一次以后，这几行再也不会更新。用户改了文档路径、点「按文档路径生成」，
 * 界面提示「只更新了项目回收站段」，三行一字未变，任务模型按过期路径读写文档。
 *
 * 规则：
 *  - 只处理「## 每轮开工前」这一段（到下一个 `## ` 标题为止）；没有这一段就原样返回。
 *  - 段内第一个以 `- 方案：` / `- 计划：` / `- 进度：` 开头的行（前面可以有空格，保留原缩进），
 *    把冒号后面整段换成当前值；占位与 expandInstruction 一致（方案/计划「（未配置，跳过）」、
 *    进度「（未配置）」）。
 *  - 参考文档：紧跟「- 进度：」行的若是空行，或是 `- 参考（只读）：` 加若干更深缩进的行，
 *    整块按当前 referencePaths 重写（写法与 expandInstruction 一致，没有参考就换成一个空行）；
 *    紧跟的若是别的内容（人改过）：有参考文档就在进度行后插入参考块，那一行保留。
 *  - 每改一处记 { role, from, to }；值没变不记。
 * @returns {{text: string, changes: Array<{role:string, from:string, to:string}>}}
 */
export function syncTemplateDocLines(text, documents = {}) {
  const body = String(text || '')
  const changes = []
  const headRe = /^##[^\n]*每轮开工前[^\n]*$/m
  const headMatch = headRe.exec(body)
  if (!headMatch) return { text: body, changes }
  const headStart = headMatch.index
  const afterHead = headStart + headMatch[0].length
  // 段结束：下一个以 `## ` 开头的标题（不含当前行）
  const rest = body.slice(afterHead)
  const nextHead = rest.search(/^## /m)
  const segEnd = nextHead < 0 ? body.length : afterHead + nextHead
  const seg = body.slice(afterHead, segEnd)

  const lines = seg.split('\n')
  const labelOf = { solutionPath: '方案', planPath: '计划', progressPath: '进度' }
  const placeholderOf = { solutionPath: '（未配置，跳过）', planPath: '（未配置，跳过）', progressPath: '（未配置）' }
  const indentOf = (line) => (line.match(/^\s*/) || [''])[0]

  /** 处理「- 进度：」行后的参考文档块。 */
  function syncRefs(arr, progressIdx, progressIndent, indentFn) {
    const refs = (Array.isArray(documents.referencePaths) ? documents.referencePaths : [])
      .filter(Boolean).map(String)
    // 参考行与三行同缩进（模板里都是 3 空格），条目行再深 2 格（模板是 `     - <路径>`）
    const refIndent = progressIndent
    const refLineIndent = ' '.repeat(progressIndent.length + 2)
    const refBlockLines = refs.length
      ? [`${refIndent}- 参考（只读）：`, ...refs.map(p => `${refLineIndent}- ${p}`)]
      : ['']
    const next = arr[progressIdx + 1]
    const isRefHead = next !== undefined && /^\s*-\s*参考（只读）：\s*$/.test(next)
    const isBlank = next !== undefined && next.trim() === ''
    // 旧参考块占用的行：从进度行的下一行起，遇到第一个「不是参考标题也不是更深缩进条目」的行就停
    const oldEnd = () => {
      let end = progressIdx + 1
      if (end < arr.length && isRefHead) end++            // 吃掉「参考（只读）：」标题行
      else if (end < arr.length && arr[end].trim() === '') end++  // 吃掉空行占位
      else return end                                      // 人改过的内容：不碰
      while (end < arr.length && /^\s+-\s+\S/.test(arr[end]) && indentFn(arr[end]).length > progressIndent.length) end++
      return end
    }
    if (isBlank || isRefHead) {
      const end = oldEnd()
      const before = arr.slice(progressIdx + 1, end).join('\n')
      arr.splice(progressIdx + 1, end - (progressIdx + 1), ...refBlockLines)
      const after = refBlockLines.join('\n')
      if (before !== after) changes.push({ role: 'referencePaths', from: before, to: refs.join('、') })
      return
    }
    // 紧跟的是别的内容（人改过）：有参考文档就插入，没有就不动
    if (refs.length) {
      arr.splice(progressIdx + 1, 0, ...refBlockLines)
      changes.push({ role: 'referencePaths', from: '', to: refs.join('、') })
    }
  }

  // 1. 三行：找每类第一个匹配行，替换冒号后整段
  const replacedLines = []          // 三行的行号（全文替换时要跳过它们）
  const oldToNew = new Map()        // 旧路径 → 新路径（供全文同步）
  for (const role of ['solutionPath', 'planPath', 'progressPath']) {
    const label = labelOf[role]
    const re = new RegExp(`^(\\s*)-\\s*${label}：([^\\n]*)$`)
    for (let i = 0; i < lines.length; i++) {
      const m = re.exec(lines[i])
      if (!m) continue
      const indent = m[1]
      const from = m[2]
      const value = String(documents[role] || '') || placeholderOf[role]
      const to = value
      if (from !== to) {
        lines[i] = `${indent}- ${label}：${to}`
        changes.push({ role, from, to })
        if (from && from !== placeholderOf[role]) oldToNew.set(from, to)
      }
      replacedLines.push(i)
      // 记下「进度：」行的位置，供参考块处理
      if (role === 'progressPath') {
        syncRefs(lines, i, indent, indentOf)
      }
      break
    }
  }
  /* 2. 全文同步：模板「收尾」段还引用了 {{progressPath}}（「在 … 末尾追加本轮进展」），
   *    若只改开工前段那三行，指令里会出现两个不同的进度文档，任务模型会写错文件。
   *    注意 lines 只是「每轮开工前」段内的行，收尾段不在里面——所以这一步在**整篇**上做，
   *    并且跳过形如 `- 方案：/计划：/进度：` 的行（它们已是新值）。 */
  const newSeg = lines.join('\n')
  let whole = body.slice(0, afterHead) + newSeg + body.slice(segEnd)
  if (oldToNew.size) {
    const isDocLine = (line) => /^\s*-\s*(方案|计划|进度)：/.test(line)
    const wholeLines = whole.split('\n')
    let touched = false
    for (const [from, to] of oldToNew) {
      if (!from || from === to) continue
      for (let k = 0; k < wholeLines.length; k++) {
        if (isDocLine(wholeLines[k])) continue
        if (wholeLines[k].includes(from)) { wholeLines[k] = wholeLines[k].split(from).join(to); touched = true }
      }
    }
    if (touched) whole = wholeLines.join('\n')
  }
  return { text: whole, changes }
}

export function injectProjectTrashSection(text, roots) {
  const body = String(text || '')
  const section = renderProjectTrashSection(roots)
  const headRe = new RegExp(`^${PROJECT_TRASH_SECTION_HEAD.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`, 'm')
  const start = body.search(headRe)
  if (start >= 0) {
    const rest = body.slice(start)
    // 找到下一个 ## 标题（不含本段自身），作为本段结束边界
    const next = rest.slice(1).search(/^## /m)
    const end = next >= 0 ? start + 1 + next : body.length
    return body.slice(0, start) + section + '\n' + body.slice(end)
  }
  const marker = '## 本轮补充'
  const at = body.indexOf(marker)
  if (at >= 0) return body.slice(0, at) + section + '\n' + body.slice(at)
  return body.replace(/\s*$/, '') + '\n\n' + section
}

/**
 * v0.4.38（2026-11-12 用户实测）：递归深合并配置补丁。
 * 旧实现 writeConfig 用浅展开 {...current.config, ...patch}：界面 diffDraft 只回传
 * 被改动的子字段（如 correction:{model:'hy3'}），浅展开会把 correction 整个对象
 * 替换成只有 model 的部分对象，兄弟字段 provider 被清空——「分析模型下拉保存后
 * 只记录最后一次选择、另一个下拉被清空」的根因。对象逐键递归合并；数组与标量
 * 保持整体替换（与 diffDraft 的数组整体比较语义一致）。
 */
function deepMergeConfig(base, patch) {
  const out = { ...(base || {}) }
  for (const [key, value] of Object.entries(patch || {})) {
    if (value && typeof value === 'object' && !Array.isArray(value)
      && out[key] && typeof out[key] === 'object' && !Array.isArray(out[key])) {
      out[key] = deepMergeConfig(out[key], value)
    } else if (value !== undefined) {
      out[key] = value
    }
  }
  return out
}

/**
 * v0.4.38：把「用户 patch 是否显式设置了 peerEntryIds」透传给 normalize。
 * normalize 层无法区分「DEFAULT 的空数组」与「用户显式传的空数组（清空意图）」，
 * 所以 writeConfig 在 patch.collab.peerEntryIds 是数组时打 __peerIdsExplicit 临时标记
 * （normalizeEntryConfig 读取后立即剥离，绝不落盘）。
 * 没有这个标记，用户在界面上删光对端后保存 → deepMerge 保留旧 peerEntryId 单值 →
 * 归一化回填复活 → 「删除全部对端」永远不生效（preflight 4.17.5 抓住的正是这条）。
 */
function markPeerIdsExplicit(patch) {
  const collab = patch && patch.collab
  if (collab && Array.isArray(collab.peerEntryIds)) return { ...collab, __peerIdsExplicit: true }
  return collab
}

export function createSecrets(cfg, { clock = Date.now, log = () => {} } = {}) {
  const store = createJsonStore(cfg.secretsFile, () => ({ schemaVersion: 2, feishu: {} }), { clock, log })
  // v0.4.10：企业应用凭据（appId/appSecret/chatId）与 webhook 并列存储；
  // get() 透传全部键，set() 合并写入且保留未知键（不丢企业凭据）。
  const SECRET_KEYS = ['webhook', 'secret', 'appId', 'appSecret', 'chatId']
  function get(entryId) {
    const s = store.load()
    const v = (s.feishu || {})[entryId] || {}
    const out = {}
    for (const k of SECRET_KEYS) out[k] = String(v[k] || '')
    return out
  }
  async function set(entryId, patch = {}) {
    return store.update(s => {
      s.feishu = s.feishu || {}
      // 显式清除：只有带 clear:true 才允许删，避免「保存配置」误删凭据。
      if (patch.clear === true) {
        delete s.feishu[entryId]
        return { ok: true, cleared: true, masked: { webhookSet: false, webhookTail: '', secretSet: false, secretTail: '' } }
      }
      const cur = s.feishu[entryId] || {}
      const next = {}
      for (const k of SECRET_KEYS) next[k] = String(cur[k] || '')
      // 界面回显是脱敏值（******xxxxxx）或空输入框；两者都表示「不修改」。
      // v0.4.1 真机事故：保存配置时无条件回传 {webhook:'', secret:''}，把已存的 webhook 清空了。
      for (const key of SECRET_KEYS) {
        if (patch[key] === undefined) continue
        const value = String(patch[key]).trim()
        if (!value) continue                       // 空 = 没填，绝不覆盖已有凭据
        if (/^\*+$/.test(value) || /^\*{2,}/.test(value)) continue  // 脱敏回显 = 不修改
        next[key] = value
      }
      s.feishu[entryId] = next
      return { ok: true }
    })
  }
  function masked(entryId) {
    const v = get(entryId)
    return {
      webhookSet: Boolean(v.webhook),
      webhookTail: v.webhook ? v.webhook.slice(-6) : '',
      secretSet: Boolean(v.secret),
      secretTail: v.secret ? v.secret.slice(-6) : '',
      appIdSet: Boolean(v.appId),
      appIdTail: v.appId ? v.appId.slice(-6) : '',
      appSecretSet: Boolean(v.appSecret),
      chatIdSet: Boolean(v.chatId),
      chatIdTail: v.chatId ? v.chatId.slice(-6) : '',
    }
  }
  async function remove(entryId) {
    return store.update(s => { if (s.feishu) delete s.feishu[entryId]; return { ok: true } })
  }
  return { ...store, get, set, masked, remove, filePath: store.filePath }
}

function writeIfAbsent(file, text) {
  if (fs.existsSync(file)) return false
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text, 'utf8')
  return true
}

/**
 * v0.4.52（缺陷修复）：JSON 配置原子写。
 *
 * 旧实现裸 writeFileSync：写入中途中断会留下半截 JSON，而 readConfig 只自愈 ENOENT、
 * 对损坏 JSON 直接报错 → 条目永久读不出配置且无备份。
 * 与 state.js 的 runtime 写同模式：tmp → 备份 .bak → rename。
 */
function writeJsonAtomic(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const text = JSON.stringify(obj, null, 2)
  const tmp = file + '.tmp-' + process.pid
  const bak = file + '.bak'
  fs.writeFileSync(tmp, text, 'utf8')
  if (fs.existsSync(file)) { try { fs.copyFileSync(file, bak) } catch {} }
  // v0.4.93（T-05）：杀毒/索引服务短暂占用目标文件时 EPERM/EBUSY/EACCES 重试。
  renameWithRetry(tmp, file)
  return text
}

/** v0.4.93（T-03）：损坏留底文件名的时间戳段，YYYYMMDD-HHmmss（本地时区）；clock 可注入以便测试。 */
function stampOfClock(clock = Date.now) {
  const d = new Date(Number(clock()))
  const p = (n, w = 2) => String(n).padStart(w, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

export function createRegistry(cfg, { clock = Date.now, log = () => {} } = {}) {
  const store = createJsonStore(cfg.registryFile, () => ({ schemaVersion: 2, activeId: '', entries: [] }), { clock, log })
  const secrets = createSecrets(cfg, { clock, log })
  /* v0.4.93（T-03）：条目配置损坏恢复记录（进程内粘滞，id → { recovered, corruptCopy }）。
   * readConfig 首次自愈时写入，之后每次读取都随返回值带出，供 engine.status → /state → 界面
   * 提示「配置已从备份/默认值恢复」；界面按条目 id 去重后只提示一次。 */
  const recoveredNotices = new Map()

  /* 2026-12-01（独立审计 B2）：entries 被手工改坏成非数组时，旧实现 .filter 抛错，
   * 会让 apply()/tick 整体崩。用 Array.isArray 兜底，坏结构按「无条目」处理，不崩插件。 */
  function list() {
    const entries = store.load().entries
    return (Array.isArray(entries) ? entries : []).filter(e => e && e.id)
  }
  function get(id) { return list().find(e => e.id === String(id)) || null }
  function active() { const s = store.load(); return get(s.activeId) || list()[0] || null }
  async function setActive(id) {
    return store.update(s => {
      if (!s.entries.some(e => e.id === String(id))) return { ok: false, reason: 'entry not found' }
      s.activeId = String(id)
      return { ok: true, activeId: s.activeId }
    })
  }
  function pilotDir(entry) { return pilotDirOf(entry.projectDir) }
  function configPath(entry) { return path.resolve(pilotDir(entry), String(entry.configPath || `projects/${entry.id}.json`)) }
  function instructionPath(entry) { return path.resolve(pilotDir(entry), 'instructions', `${entry.id}.md`) }
  function logFile(entry) { return path.resolve(pilotDir(entry), 'logs', entry.id, 'pilot.log.jsonl') }
  function stateDir(entry) { return path.resolve(pilotDir(entry), 'state', entry.id) }

  /** 仅「新添加项目」这一次生成骨架；已存在的文件绝不覆盖。 */
  function ensureScaffold(entry) {
    const root = pilotDir(entry)
    const created = []
    for (const dir of [
      path.join(root, 'projects'), path.join(root, 'instructions'), path.join(root, 'docs'),
      path.join(root, 'logs', entry.id), stateDir(entry),
    ]) fs.mkdirSync(dir, { recursive: true })

    if (writeIfAbsent(path.join(root, 'docs', '方案.md'), '# 方案\n\n> 人维护。插件只读。\n')) created.push('docs/方案.md')
    if (writeIfAbsent(path.join(root, 'docs', '计划.md'), '# 计划\n\n> 人维护；留空时配置里 planPath 等于进度文档。插件只读。\n')) created.push('docs/计划.md')
    if (writeIfAbsent(path.join(root, 'docs', '进度.md'), '# 任务进度\n\n> 只追加，不重写。由 DSH 执行模型写；插件只读。\n\n## 进展\n')) created.push('docs/进度.md')
    if (writeIfAbsent(instructionPath(entry), INSTRUCTION_TEMPLATE)) created.push(`instructions/${entry.id}.md`)
    for (const [name, template] of [[PLAN_GUIDE_FILE, PLAN_GUIDE_TEMPLATE], [PLAN_SPEC_FILE, PLAN_SPEC_TEMPLATE]]) {
      if (writeIfAbsent(path.join(root, 'instructions', name), template)) created.push(`instructions/${name}`)
    }
    if (writeIfAbsent(path.join(root, 'README.md'),
      `# .dsh-task-pilot\n\n本目录由 dsh-task-pilot 插件生成。\n\n- \`projects/*.json\`：每个任务条目一份配置（可重复指向本目录，但文档路径不同）。\n- \`instructions/*.md\`：该条目专属固定指令，登记后冻结，改动需确认 CACHE-MISS。\n- \`instructions/制定计划指令.md\`、\`instructions/计划格式.md\`：「创建计划」用的指令和计划格式，可按项目改，下次创建计划生效。\n- \`docs/\`：方案 / 计划 / 进度。插件只读；进度由 DSH 模型只追加。\n- \`logs/<id>/\`、\`state/<id>/\`：插件自己的日志与运行态。\n- 飞书 webhook / 签名密钥不在这里，存于 \`~/.dsh/state/dsh-task-pilot/secrets.json\`。\n- 让模型配置这里的任务：先调用 \`tp_config\`（action=guide）读插件自带的模型自助配置指南，再按 get → set → 核对的顺序改。\n`)) created.push('README.md')
    return created
  }

  /**
   * 添加项目条目。projectDir 可重复：不去重、不合并、不覆盖已有配置。
   */
  async function add({ projectDir, displayName = '', config = {} } = {}) {
    const rawDir = String(projectDir || '').trim()
    if (!rawDir) throw new Error('projectDir 必填')
    const dir = path.resolve(rawDir)
    let stat
    try { stat = fs.statSync(dir) } catch { throw new Error(`项目目录不存在: ${dir}`) }
    if (!stat.isDirectory()) throw new Error(`不是目录: ${dir}`)

    const id = newEntryId()
    const entry = {
      schemaVersion: 2,
      id,
      displayName: String(displayName || '').trim() || `${path.basename(dir)} · ${id}`,
      projectDir: dir,
      configPath: `projects/${id}.json`,
      enabled: true,
      createdAt: iso(clock),
    }
    const created = ensureScaffold(entry)
    const cfgEntry = normalizeEntryConfig({ ...clone(DEFAULT_ENTRY), ...(config || {}), id, displayName: entry.displayName }, id)
    cfgEntry.instruction.file = `instructions/${id}.md`
    writeJsonAtomic(configPath(entry), cfgEntry)

    await store.update(s => {
      s.entries = Array.isArray(s.entries) ? s.entries : []
      s.entries.push(entry)
      s.activeId = entry.id
    })
    log(`[registry] 添加条目 ${id} (${dir})，允许同目录重复登记`)
    return { entry, created, configPath: configPath(entry) }
  }

  async function remove(id) {
    return store.update(s => {
      const before = (s.entries || []).length
      s.entries = (s.entries || []).filter(e => e.id !== String(id))
      if (s.activeId === String(id)) s.activeId = (s.entries[0] || {}).id || ''
      if (s.entries.length === before) return { ok: false, reason: 'entry not found' }
      return { ok: true }
    })
  }

  async function setEnabled(id, enabled) {
    return store.update(s => {
      const e = (s.entries || []).find(x => x.id === String(id))
      if (!e) return { ok: false, reason: 'entry not found' }
      e.enabled = enabled === true || enabled === 'true'
      return { ok: true, enabled: e.enabled }
    })
  }

  /** 读取并校验一份条目配置；不改任何文件。 */
  function readConfig(entry) {
    if (!entry) return { ok: false, errors: ['entry not found'] }
    /* v0.4.93（T-03）：损坏恢复记录，进程内粘滞——第一次自愈后记下来源与留底路径，
     * 之后每次 readConfig 都带上，直到进程结束。原因：恢复只发生在某一次读取，
     * 而界面经 /state 轮询 status()，中间任何读取（tick、describe…）都会把
     * 「只报一次」的信息消费掉，界面永远看不到；粘滞 + 界面按条目 id 去重
     * （client.js 的 configRecoveredNotified）正好实现「只提示一次」。 */
    let raw
    try { raw = JSON.parse(fs.readFileSync(configPath(entry), 'utf8')) }
    catch (error) {
      // 条目在注册表里但 projects/<id>.json 丢失（手工删除/迁移）时自愈，
      // 只重建插件自己的配置文件，绝不碰业务文档；否则界面会显示为「无配置」。
      /* v0.4.52（缺陷修复）：损坏 JSON（SyntaxError）此前直接返回错误 → 条目永久不可用。
       * 现在与 ENOENT 同口径自愈：优先从 .bak 恢复，失败则重建默认配置（绝不碰业务文档）。 */
      const corrupt = error instanceof SyntaxError || /JSON/i.test(String(error && error.message || ''))
      if ((error && error.code === 'ENOENT') || corrupt) {
        /* 优先尝试备份恢复，失败再用默认配置。 */
        let fromBak = null
        try {
          const bakFile = configPath(entry) + '.bak'
          if (fs.existsSync(bakFile)) fromBak = JSON.parse(fs.readFileSync(bakFile, 'utf8'))
        } catch {}
        // v0.4.93（T-03）：损坏（SyntaxError/JSON 错误）时，覆盖前先把原文件复制为
        // .corrupt-<YYYYMMDD-HHmmss> 留底——用户的任务目标、文档绑定、代答规则全部在这份
        // 文件里，直接覆盖等于静默丢掉全部设置（state.js 4.82 通用存储同模式）。
        // 只对「真损坏」留底：ENOENT（文件丢失）没有现场可留，照旧、也不留底不带 notice。
        // 注意 /JSON/i 启发式会命中 ENOENT 消息里的「….json」文件名，必须用 code 显式排除。
        const isMissing = error && error.code === 'ENOENT'
        let corruptCopy = ''
        if (corrupt && !isMissing) {
          try {
            corruptCopy = `${configPath(entry)}.corrupt-${stampOfClock(clock)}`
            fs.copyFileSync(configPath(entry), corruptCopy)
          } catch { corruptCopy = '' } // 留底失败不阻断自愈（自愈本身仍要继续）
          recoveredNotices.set(entry.id, {
            recovered: fromBak ? 'bak' : 'default',
            corruptCopy,
          })
        }
        raw = fromBak || { ...clone(DEFAULT_ENTRY), id: entry.id, displayName: entry.displayName }
        if (fromBak) { try { log('[registry] ' + entry.id + ' 配置损坏，已从 .bak 恢复') } catch {} }
        else if (corrupt && !isMissing) { try { log('[registry] ' + entry.id + ' 配置损坏，已用默认配置重建' + (corruptCopy ? `，损坏原文件留底: ${corruptCopy}` : '，留底失败（现场未保留）')) } catch {} }
        try {
          fs.mkdirSync(path.dirname(configPath(entry)), { recursive: true })
          writeJsonAtomic(configPath(entry), raw)
          log(`[registry] 重建缺失配置 ${configPath(entry)}`)
        } catch (writeError) {
          const notice = recoveredNotices.get(entry.id)
          return { ok: false, errors: [`配置重建失败: ${writeError.message}`], ...(notice || {}) }
        }
      } else return { ok: false, errors: [`配置读取失败: ${error.message}`] }
    }
    /* 审计严重#3（2026-11-29 全面审计）：类型混乱的畸形配置（如 documents:"x"、notify:"x"、
     * autogate:"x"）会让 normalizeEntryConfig 抛 TypeError——JSON 语法损坏有 .bak 自愈，
     * 类型混乱此前没有兜底，而 resolved()/hydrate 循环都不捕获 → 一个条目的坏配置
     * 能让整个插件启动崩溃（其余任务全部不可用）。这里按「配置无效」口径降级，
     * 面板显示校验错误，人工修好前只影响本条目。 */
    let config
    try { config = normalizeEntryConfig(raw, entry.id) }
    catch (error) {
      return { ok: false, errors: [`配置格式无效（字段类型异常）: ${String((error && error.message) || error)}`] }
    }
    const validation = validateDocuments(entry.projectDir, config, cfg)
    let instructionText = ''
    let instructionSource = ''
    if (config.instruction.mode === 'file') {
      const p = path.resolve(pilotDir(entry), config.instruction.file || `instructions/${entry.id}.md`)
      try { instructionText = fs.readFileSync(p, 'utf8'); instructionSource = p }
      catch { return { ok: false, config, errors: [`固定指令文件不存在: ${p}`], ...validation } }
    } else if (config.instruction.mode === 'inline') {
      instructionText = String(config.instruction.text || '')
      instructionSource = 'inline'
    } else {
      instructionText = INSTRUCTION_TEMPLATE
      instructionSource = 'builtin'
    }
    const parts = {
      goal: config.goal,
      solutionPath: validation.documents.solutionPath,
      planPath: validation.documents.planPath,
      progressPath: validation.documents.progressPath,
      referencePaths: validation.documents.referencePaths,
      // 2026-12-01：{{trashDir}} 占位符展开为当前项目自己的 .trash（全局回收站已移除）。
      trashDir: projectTrashDirOf(entry),
      // v0.4.12：协同开启时把固定协同说明节展开进前缀（位置固定不变）；
      // 未开启则为空，整节消失。改这个开关会改前缀 → 保存时自动重建。
      collabEnabled: config.collab?.enabled === true,
    }
    /* v0.4.41（用户反馈「指令正文人工填写的内容，保存配置要以正文实际内容来保存」）：
     * 保留**文件原文**（未做 expandInstruction），供界面回显与「所见即所存」语义使用。
     * 展开后的 instructionText 仍用于派发/前缀计算（模板占位符是设计内行为），两者分离。
     */
    const instructionRaw = instructionText
    instructionText = expandInstruction(instructionText, parts)
    return {
      ok: validation.ok,
      config, documents: validation.documents, validation,
      instructionText, instructionRaw, instructionSource,
      prefixFingerprint: fingerprint(instructionText),
      // v0.4.93（T-03）：损坏恢复来源与留底路径（进程内粘滞，见 recoveredNotices；
      // 正常读取时为空串，不出现）。
      ...(recoveredNotices.get(entry.id) || {}),
      errors: validation.errors, warnings: validation.warnings,
      logFile: logFile(entry), stateDir: stateDir(entry), pilotDir: pilotDir(entry),
      secrets: secrets.masked(entry.id),
    }
  }

  /** 界面保存：只写 projects/<id>.json（及可选指令文本），绝不碰业务文档。 */
  async function writeConfig(entry, patch = {}) {
    if (!entry) return { ok: false, reason: 'entry not found' }
    const current = readConfig(entry)
    // v0.4.19y：__via 是审计来源标记（不是配置键），取出后必须剥离，避免 merge 进配置正文。
    const via = String((patch && patch.__via) || 'unknown')
    const cleanPatch = { ...(patch || {}) }
    delete cleanPatch.__via
    // v0.4.38：把「用户显式设置了 peerEntryIds」的意图透传给 normalize（临时标记，见 markPeerIdsExplicit）。
    const explicitCollab = markPeerIdsExplicit(cleanPatch)
    if (explicitCollab) cleanPatch.collab = explicitCollab
    const raw = deepMergeConfig(current.config || clone(DEFAULT_ENTRY), cleanPatch)
    const next = normalizeEntryConfig(raw, entry.id)
    delete next.__peerIdsExplicit
    delete next.instructionText
    // 界面可单独传 instructionText（mode=file 时写回指令文件）。
    if (typeof patch.instructionText === 'string' && next.instruction.mode === 'file') {
      const p = path.resolve(pilotDir(entry), next.instruction.file || `instructions/${entry.id}.md`)
      fs.mkdirSync(path.dirname(p), { recursive: true })
      fs.writeFileSync(p, patch.instructionText, 'utf8')
    }
    writeJsonAtomic(configPath(entry), next)
    // v0.4.19y（2026-11-10）：配置写入审计——autogate.enabled 曾两次被翻回 false（第 77/79 轮），
    // 因 writeConfig 无日志无法锁定写入者。此后**每次**配置落盘都留痕（keys + 关键开关值 + 来源）。
    // via 由调用方传入（GUI save / tp_autogate / tp_correction …），未传则记 'unknown'。
    // v0.4.97（docs/19 T-51 要求 3）：加 session 五值——第 66/67 轮查轮换问题时，
    // config-write 只记 keys 不记值，无法确证「什么时候把 rotateBy 改成了 context」。
    // 只记会话相关的五个标量，不把整段配置写进日志。
    try {
      appendLog(logFile(entry), {
        entryId: entry.id, kind: 'config-write',
        via,
        keys: Object.keys(cleanPatch),
        session: {
          autoRotate: next.session?.autoRotate === true,
          rotateBy: String(next.session?.rotateBy || ''),
          rotateContextPct: Number(next.session?.rotateContextPct) || 0,
          rotateEveryRounds: Number(next.session?.rotateEveryRounds) || 0,
          maxSessionRounds: Number(next.session?.maxSessionRounds) || 0,
        },
        autogateEnabled: next.autogate?.enabled,
        correctionEnabled: next.correction?.enabled,
        dryRun: next.dispatch?.dryRun,
      }, { trashDir: projectTrashDirOf(entry) })
    } catch {}
    if (patch.displayName && String(patch.displayName).trim()) {
      await store.update(s => {
        const e = (s.entries || []).find(x => x.id === entry.id)
        if (e) e.displayName = String(patch.displayName).trim()
      })
    }
    return { ok: true, configPath: configPath(entry) }
  }

  /**
   * 界面「按文档路径生成」：
   *  v0.4.41（用户第 31 轮①②④）改为「保留现有指令全文，只补齐项目回收站」：
   *   - 本项目涉及的每个目录（projectDir + autogate.trustedDirs）各创建一个 .trash；
   *   - 把全部回收站路径写进指令的「## 项目回收站」段（幂等替换，不动其它任何字符）；
   *   - 只有该条目**还没有任何指令文件**时才退回标准模板（首次登记场景）。
   *  这样 TP·006 那种手写的 91 行自定义固定指令（A~G 组、硬契约、两份文档同步等约束）
   *  不会被通用模板覆盖——直接覆盖会删掉全部任务纪律，是灾难性回归。
   *  只返回文本，不落盘；点「保存配置」才写 instructions/<id>.md。
   */
  function generateInstruction(entry, patch = {}) {
    if (!entry) return { ok: false, reason: 'entry not found' }
    const current = readConfig(entry)
    const base = current.config || normalizeEntryConfig(clone(DEFAULT_ENTRY), entry.id)
    const config = normalizeEntryConfig({ ...clone(base), ...clone(patch || {}), id: entry.id }, entry.id)
    const documents = {
      solutionPath: resolveDocPath(entry.projectDir, config.documents.solutionPath),
      planPath: resolveDocPath(entry.projectDir, config.documents.planPath),
      progressPath: resolveDocPath(entry.projectDir, config.documents.progressPath),
      referencePaths: (config.documents.referencePaths || [])
        .map(p => resolveDocPath(entry.projectDir, p)).filter(Boolean),
    }
    if (!documents.planPath) documents.planPath = documents.progressPath // 留空 = 同进度
    // v0.4.41：创建项目回收站目录（幂等），并收集路径供指令与界面使用。
    const trash = ensureProjectTrashDirs(entry, config)
    const trashRoots = trash.roots.map(r => path.join(r, PROJECT_TRASH_DIR_NAME))
    // 以磁盘上现有的指令全文为底；文件不存在/读取失败才用标准模板。
    // v0.4.41：scaffold 首次写的是**未展开**的 INSTRUCTION_TEMPLATE（含 {{...}}），
    // 这类文件不能当「自定义全文」保留，否则占位符不展开、文档路径永远不进指令。
    // 判据：含未展开占位符 ⇒ 视为模板，先按当前文档绑定展开。
    let existing = ''
    let isRawTemplate = false
    try {
      const p = path.resolve(pilotDir(entry), config.instruction.file || `instructions/${entry.id}.md`)
      if (config.instruction.mode === 'file' && fs.existsSync(p)) {
        existing = fs.readFileSync(p, 'utf8')
        /* v0.4.42（用户反馈④）：不再用「全文含任意 {{...}}」判定未展开模板——
         * 人工在正文里写 {{myVar}} 之类字样会被误判，导致整篇被标准模板全量重写、
         * 人工添加的要求全部丢失。改为：只有当文件中仍含**多个已知标准模板变量**
         * （说明它确实是 scaffold 首写的 INSTRUCTION_TEMPLATE 原文）时才判为模板。 */
        isRawTemplate = looksLikeRawInstructionTemplate(existing)
      } else if (config.instruction.mode === 'inline') {
        existing = String(config.instruction.text || '')
        isRawTemplate = looksLikeRawInstructionTemplate(existing)
      }
    } catch {}
    const template = expandInstruction(INSTRUCTION_TEMPLATE, {
      goal: config.goal, ...documents,
      trashDir: projectTrashDirOf(entry),
      collabEnabled: config.collab?.enabled === true,
    })
    const fromTemplate = !existing || isRawTemplate
    const baseText = (isRawTemplate || !existing) ? template : existing
    /* v0.4.41（用户反馈「点按文档路径生成没更新」）：保留自定义全文时，
     * 旧实现只 injectProjectTrashSection，文档绑定段里的旧路径永不刷新——
     * 用户改了进度/方案路径后界面文本与磁盘一字不差，看起来就是「没反应」。
     * 这里做**定向同步**：只替换「## 文档绑定」段内出现的旧路径字面量为新路径，
     * 不改该段其它文字、不动全文任何其它段落（严守「不删减自定义指令」）。
     * 模板路径（fromTemplate）本来就是按当前绑定展开的，无需同步。 */
    const synced = syncDocumentBindings(baseText, documents)
    /* v0.4.93（T-36）：模板展开出来的「每轮开工前」三行（方案 / 计划 / 进度）与参考列表
     * 也一起同步——展开一次以后再也不会更新是使用者实机反馈的问题。两处 changes 合并上报。 */
    const lineSync = syncTemplateDocLines(synced.text, documents)
    for (const change of lineSync.changes) synced.changes.push(change)
    const instructionText = injectProjectTrashSection(lineSync.text, trash.roots)
    const missing = []
    for (const [key, value] of Object.entries({
      solutionPath: documents.solutionPath, planPath: documents.planPath, progressPath: documents.progressPath,
    })) if (value && !fs.existsSync(value)) missing.push(`${key}: ${value}`)
    for (const p of documents.referencePaths) if (!fs.existsSync(p)) missing.push(`reference: ${p}`)
    return {
      ok: true, instructionText, goal: config.goal, documents, synced: synced.changes,
      prefixFingerprint: fingerprint(instructionText), missing,
      // v0.4.41：界面与工具据此显示「本项目回收站」路径清单、提示新创建了哪些。
      trash: { roots: trashRoots, created: trash.created, errors: trash.errors, fromTemplate },
      hint: fromTemplate
        ? '当前条目还没有固定指令文件，已按标准模板生成并写入项目回收站路径；请点「保存配置」（前缀会自动重建）。'
        : (synced.changes.length
          ? `已保留原有固定指令全文，并把 ${synced.changes.length} 处文档路径同步为当前配置（${synced.changes.map(c => c.to).join('、')}），同时更新「项目回收站」段（${trashRoots.length} 个目录）；请点「保存配置」（前缀会自动重建）。`
          : `已保留原有固定指令全文，只更新「项目回收站」段（${trashRoots.length} 个目录）${trash.created.length ? `，新建 ${trash.created.length} 个回收目录` : '，目录均已存在'}；请点「保存配置」（前缀会自动重建）。`),
    }
  }

  async function resetInstruction(entry) {
    if (!entry) return { ok: false, reason: 'entry not found' }
    const p = instructionPath(entry)
    fs.mkdirSync(path.dirname(p), { recursive: true })
    fs.writeFileSync(p, INSTRUCTION_TEMPLATE, 'utf8')
    return { ok: true, instructionPath: p }
  }

  /** 供界面展示的脱敏摘要。 */
  function describe(entry) {
    const c = readConfig(entry)
    return {
      entry: { ...entry, secrets: undefined },
      secrets: secrets.masked(entry.id),
      config: c.config || null,
      documents: c.documents || {},
      instruction: {
        source: c.instructionSource || '',
        text: c.instructionText || '',
        prefixFingerprint: c.prefixFingerprint || '',
      },
      validation: { ok: c.ok, errors: c.errors || [], warnings: c.warnings || [] },
    }
  }

  function duplicatesOf(projectDir) {
    const d = path.resolve(String(projectDir || ''))
    return list().filter(e => path.resolve(e.projectDir) === d)
  }

  return {
    ...store, secrets, list, get, active, setActive, add, remove, setEnabled,
    ensureScaffold, readConfig, writeConfig, generateInstruction, resetInstruction,
    describe, duplicatesOf,
    pilotDir, configPath, instructionPath, logFile, stateDir,
    registryFile: store.filePath,
  }
}

export { md5 }
