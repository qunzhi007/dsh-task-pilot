/**
 * plan-format.js ——「创建计划」的两份内置规范、方案分析报告与实施计划的校验、发给任务模型的本轮补充（纯函数）。
 *
 * 校验只看结构，不评判内容好坏。标题层级不限，按标题里的关键词找章节；代码块里的「#」不算标题。
 * 计划的必有章节从项目里的计划格式规范读：规范里每个 `## ` 标题都是必有章节，标题带「可省略」的除外。
 * 规范里删掉的章节（如「方案覆盖对照」），对应的交叉核对也跳过。
 */
import path from 'node:path'

export const PLAN_GUIDE_FILE = '制定计划指令.md'
export const PLAN_SPEC_FILE = '计划格式.md'
export const MAX_QUESTIONS = 8

/* 创建计划的状态。BUSY 期间任务不能开始、也不常规派发；TURN 表示正等模型这一轮写完。 */
export const PLAN_BUSY = new Set(['analyzing', 'writing', 'waiting_answers', 'infeasible'])
export const PLAN_TURN = new Set(['analyzing', 'writing'])
export const PLAN_STATUS_ZH = {
  analyzing: '分析方案中',
  writing: '写计划中',
  waiting_answers: '等回答问题',
  infeasible: '分析结论不可行，等人决定',
  done: '计划已生成',
  failed: '创建失败',
  cancelled: '已取消',
}

export function planBusyReason(planCreate) {
  const status = String((planCreate && planCreate.status) || '')
  return PLAN_BUSY.has(status) ? `正在创建计划（${PLAN_STATUS_ZH[status]}）：先完成或取消` : ''
}

/** 项目模板（templates/.dsh-task-pilot/instructions/制定计划指令.md）。 */
export const PLAN_GUIDE_TEMPLATE = `# 制定计划指令

你要把一份方案变成能逐个任务执行、逐个验收的实施计划。分两步，每步一轮，插件会告诉你本轮做哪一步。
方案可能写得潦草、概念模糊，这正是第 1 步要处理的：先弄清楚方案到底要什么、能不能做，再拆任务。

## 通用要求

- 方案和参考文档只读，只写插件在本轮指定的文件。不改代码，不提交 git，不删除任何文件。
- 结论要有依据：涉及现有代码的判断，写出文件和行号（或函数名），读过才写；没读到就写「未核实」。
- 用词具体：不写「完善」「优化」「适当」「尽量」这类无法判断做没做到的词。
- 不替方案加需求。方案之外但必须做的（测试基建、数据迁移、兼容处理）可以列出来，写明为什么必须。

## 第 1 步：方案分析

报告写到插件指定的分析文件，按下面的结构。

### 1. 目标复述
用两三句话写出：做完以后谁能得到什么，怎么判断成功。复述不出来，说明方案缺了最关键的东西，把它列为第一个待确认问题。

### 2. 要点清单
把方案拆成要点，逐条编号 P-01、P-02…：

| 编号 | 要点 | 清晰度 | 可行性 | 依据 |
|---|---|---|---|---|

- 清晰度：清晰 / 模糊 / 缺失 / 矛盾。模糊的写出两种以上合理理解；缺失的写清缺什么（输入、输出、边界、验收）；矛盾的写出和哪条冲突。
- 可行性：可行 / 有条件可行（写条件）/ 不可行（写原因和替代做法）。
- 依据：现有代码或文档里的事实（文件和行号），或推理。

### 3. 现状对照
方案依赖的模块现在是什么样：已有的、要新建的、和方案假设不一致的（方案以为有但没有、以为没有但已有、做法冲突）。

### 4. 风险与未知
技术风险、对外部条件的依赖（账号、环境、第三方服务、数据）、需要先做小实验验证的点。每条写出验证办法和失败时的退路。

### 5. 范围建议
最小可交付版本包含哪些要点，哪些可以往后放，理由。

### 6. 前提与假设
写计划时会当作成立的前提。小的不确定点不要问人，选一个合理的做法写在这里。

### 7. 可行性结论
单独写一行结论，从下面三行里选一行照抄，下一行写一句理由：

结论：可行
结论：有条件可行
结论：不可行

### 8. 待确认问题
只问会改变计划结构的问题：影响任务怎么拆、先做什么、做到什么程度、怎么验收。
能从代码和文档查到的自己查；无关紧要的按第 6 节处理。最多 8 个，最重要的在前。没有就写「无」。

每个问题这样写：

### Q-01 <一句话问题>
- 为什么问：方案哪里不清楚，影响计划的哪部分
- 选项 A：做法；后果
- 选项 B：做法；后果
- 推荐：A，理由
- 不回答时：按推荐处理

本步不写计划。写完停下。

## 第 2 步：写计划

依据方案、你的分析报告和负责人的回答写计划，结构以插件给的计划格式为准。

- 回答优先：负责人的回答和你的分析不一致时，以回答为准，在计划「前提与假设」里写明。「负责人未回答」的问题按推荐处理，也写进去。
- 先分阶段再拆任务：每个阶段结束都有能演示或能验证的结果。最小可交付版本放在最前面的阶段。
- 不确定的先探路：风险最高、未知最多的部分排在前面；需要实验的，先列一个验证任务，写清验证通过和失败各走哪条路。
- 任务大小：一个任务只解决一件事，一次提交能完成，能单独验收。拆不开的写清前置。
- 背景写到能直接动手：现状、相关文件和行号、为什么要改，执行时不必重新调查。
- 验收可检查：写跑什么命令、期望什么结果，或者能观察到的行为。改了代码的任务要写新增或修改哪些测试。
- 依赖写明，不能有环；「建议顺序」按依赖和风险排。
- 覆盖完整：每个要点（P-xx）都要在「方案覆盖对照」里对上任务；不做的在「对应任务」写「不做」，在「说明」写原因（不可行、放到后续、负责人取消）。
- 仍拿不准、但不影响开工的点，写进「需负责人决定的事项」，给选项、后果和推荐，不要停下来问。
- 在分析报告末尾追加一节「## 负责人回答」，原样记下本轮补充里的回答。

写完按下面的清单自查，有不符合的先改再停：

- [ ] 每个任务都有目标、背景、要求、测试与验收、前置
- [ ] 验收里没有「完善」「优化」这类判断不了的词
- [ ] 每个 P-xx 都出现在覆盖对照里，引用的任务编号都存在
- [ ] 依赖没有环，建议顺序只引用存在的编号
- [ ] 分析里的每条风险都有对应的验证任务或应对写法

最后在进度文档末尾追加「创建计划：共 N 个任务」，再追加 \`## 下一步建议\`，写从哪个任务开始。然后停下，不要写 DONE。
`

/** 项目模板（templates/.dsh-task-pilot/instructions/计划格式.md）。 */
export const PLAN_SPEC_TEMPLATE = `# <编号> <计划名称>

- 仓库：<路径>（分支 <名称>）
- 基线：<测试命令> 当前 <N> 项通过
- 依据：<方案文档路径>；分析报告：<路径>

## 0. 开始前必读
### 0.1 环境
### 0.2 每个任务都要遵守的约定（分支、提交、测试、行尾、禁改项、凭据、删除）
### 0.3 前提与假设（含负责人的回答）

## 1. 任务总览
| 编号 | 标题 | 阶段 | 优先级 | 难度 | 前置 |
|---|---|---|---|---|---|

## 2. 任务详情
### T-01 <标题>（P1，低难度）
- **目标**：做完后能观察到的结果
- **背景**：现状和问题，写清文件和行号（或函数名）
- **要求**：具体做法和边界
- **测试与验收**：新增哪些测试，跑什么命令，结果是什么
- **风险与回滚**：
- **前置**：无 / T-xx

## 3. 需负责人决定的事项（可省略）
### D-01 <问题>
- 选项 A：做法与后果
- 选项 B：做法与后果
- 推荐：<A/B>，理由

## 4. 建议顺序
T-01 → T-02 → …

## 5. 方案覆盖对照
| 要点 | 对应任务 | 说明 |
|---|---|---|
| P-01 | T-01、T-03 | |
| P-05 | 不做 | 不可行，见分析报告第 2 节 |
`

const REQUIRED_TASK_FIELDS = ['目标', '要求', '测试与验收']
const DEFAULT_TASK_FIELDS = ['目标', '背景', '要求', '测试与验收', '风险与回滚', '前置']
const CLARITY = ['清晰', '模糊', '缺失', '矛盾']
const FEASIBILITY = ['有条件可行', '不可行', '可行']
const VAGUE_RE = /完善|优化|适当|尽量|等等/
const CHECKABLE_RE = /[`\d]|命令|运行|执行|返回|显示|输出|通过|看到|出现|断言/

const HEADING_RE = /^(#{1,6})\s+(.+?)\s*#*\s*$/
const FENCE_RE = /^\s*(```|~~~)/
// 只认顶格（最多一个空格）的列表项：缩进的子列表算上一项的续行，不会被当成字段。
const FIELD_RE = /^ ?[-*]\s*(?:\*\*)?([^*:：\s][^*:：]{0,15}?)(?:\*\*)?\s*[:：]\s*(.*)$/

function lines(text) { return String(text || '').replace(/\r\n?/g, '\n').split('\n') }

/** 按标题切块：第 0 块是第一个标题之前的内容（level 0）。 */
function blocksOf(text) {
  const blocks = []
  let cur = { level: 0, title: '', lines: [] }
  let fence = false
  for (const line of lines(text)) {
    if (FENCE_RE.test(line)) fence = !fence
    const m = fence ? null : HEADING_RE.exec(line)
    if (m) { blocks.push(cur); cur = { level: m[1].length, title: m[2].trim(), lines: [] } } else cur.lines.push(line)
  }
  blocks.push(cur)
  return blocks
}

/** 第 i 块及其下属（更深层级）块的正文。 */
function sectionText(blocks, i) {
  const out = [...blocks[i].lines]
  for (let j = i + 1; j < blocks.length && blocks[j].level > blocks[i].level; j++) {
    out.push(`${'#'.repeat(blocks[j].level)} ${blocks[j].title}`, ...blocks[j].lines)
  }
  return out.join('\n')
}

function cleanTitle(title) {
  return String(title || '').replace(/^[\d.\s、]+/, '').replace(/[（(][^）)]*[）)]\s*$/, '').trim()
}

function findSection(blocks, keyword) {
  const i = blocks.findIndex((b) => b.level > 0 && cleanTitle(b.title).includes(keyword))
  return i < 0 ? null : { index: i, title: blocks[i].title, text: sectionText(blocks, i) }
}

/** 去掉空行、引用和占位符（<…>）后是否还有字。 */
function hasContent(text) {
  return lines(text).some((l) => {
    const s = l.replace(/<[^>]*>/g, '').replace(/^\s*(?:>|[-*]|\|)?\s*/, '').trim()
    return Boolean(s) && !/^[-|:\s]+$/.test(s)
  })
}

function tableRows(text) {
  return lines(text)
    .filter((l) => /^\s*\|/.test(l))
    .map((l) => l.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim()))
    .filter((cells) => !cells.every((c) => /^:?-{2,}:?$/.test(c) || c === ''))
}

function idKey(prefix, s) {
  const m = new RegExp(`${prefix}\\s*-\\s*(\\d+)`, 'i').exec(String(s || ''))
  return m ? `${prefix}-${String(Number(m[1])).padStart(2, '0')}` : ''
}

function idsIn(prefix, s) {
  const out = []
  const re = new RegExp(`${prefix}\\s*-\\s*(\\d+)`, 'gi')
  let m
  while ((m = re.exec(String(s || '')))) {
    const id = `${prefix}-${String(Number(m[1])).padStart(2, '0')}`
    if (!out.includes(id)) out.push(id)
  }
  return out
}

/** 「- **标签**：值」列表；值包含到下一个标签行为止的续行。 */
function fieldsOf(text) {
  const out = []
  for (const line of lines(text)) {
    if (HEADING_RE.test(line)) break
    const m = FIELD_RE.exec(line)
    if (m) out.push({ label: m[1].trim(), value: m[2] })
    else if (out.length) out[out.length - 1].value += `\n${line}`
  }
  return out.map((f) => ({ label: f.label, value: f.value.trim() }))
}

/** 读计划格式规范：必有章节、文件头字段、任务字段。规范为空或读不出章节时用内置规范。 */
export function parseSpec(specText) {
  let blocks = blocksOf(specText)
  if (!blocks.some((b) => b.level === 2)) blocks = blocksOf(PLAN_SPEC_TEMPLATE)
  const sections = blocks.filter((b) => b.level === 2).map((b) => ({ title: cleanTitle(b.title), optional: /可省略/.test(b.title) }))
  const header = fieldsOf(blocks[0].lines.concat(blocks[1] && blocks[1].level === 1 ? blocks[1].lines : []).join('\n')).map((f) => f.label)
  const ti = blocks.findIndex((b) => /^T\s*-\s*\d+/i.test(b.title))
  const fields = ti < 0 ? DEFAULT_TASK_FIELDS.slice() : fieldsOf(sectionText(blocks, ti)).map((f) => f.label)
  return { sections, header, fields }
}

function parseTasks(blocks) {
  const tasks = []
  blocks.forEach((b, i) => {
    const m = /^(T\s*-\s*\d+)\s*(.*)$/i.exec(b.title)
    if (!m || b.level < 2) return
    tasks.push({ id: idKey('T', m[1]), title: m[2].trim(), fields: fieldsOf(sectionText(blocks, i)) })
  })
  return tasks
}

function fieldOf(task, name) {
  return task.fields.find((f) => f.label === name) || task.fields.find((f) => f.label.includes(name) || name.includes(f.label)) || null
}

function findCycle(graph) {
  const state = new Map()
  const stack = []
  const visit = (id) => {
    state.set(id, 1)
    stack.push(id)
    for (const next of graph.get(id) || []) {
      if (state.get(next) === 1) return [...stack.slice(stack.indexOf(next)), next]
      if (!state.get(next)) { const c = visit(next); if (c) return c }
    }
    stack.pop()
    state.set(id, 2)
    return null
  }
  for (const id of graph.keys()) if (!state.get(id)) { const c = visit(id); if (c) return c }
  return null
}

/**
 * 校验实施计划。points 是分析报告里的要点编号，用来核对「方案覆盖对照」。
 * @returns {{ ok: boolean, tasks: Array<{id: string, title: string}>, errors: string[], warnings: string[] }}
 */
export function validatePlan(text, specText = '', { points = [] } = {}) {
  const errors = []
  const warnings = []
  const spec = parseSpec(specText)
  const blocks = blocksOf(text)
  if (!hasContent(text)) return { ok: false, tasks: [], errors: ['计划文件是空的'], warnings }
  if (!blocks.some((b) => b.level === 1)) errors.push('缺文件标题（# 开头的一行）')
  const firstSection = blocks.findIndex((b) => b.level === 2)
  const preamble = blocks.slice(0, firstSection < 0 ? blocks.length : firstSection).map((b) => b.lines.join('\n')).join('\n')
  const headerFields = fieldsOf(preamble).map((f) => f.label)
  for (const key of spec.header) {
    if (headerFields.some((l) => l.includes(key))) continue
    if (key === '依据') errors.push('文件头缺「依据」（方案文档路径）')
    else warnings.push(`文件头缺「${key}」`)
  }
  for (const s of spec.sections) {
    if (s.optional || findSection(blocks, s.title)) continue
    errors.push(`缺「${s.title}」一节`)
  }
  const sub = findSection(blocks, '前提与假设')
  if (!sub) warnings.push('缺「前提与假设」（负责人的回答写在这里）')

  const tasks = parseTasks(blocks)
  if (!tasks.length) errors.push('没有任务（每个任务一个「### T-01 标题」小节）')
  const ids = new Set()
  for (const t of tasks) {
    if (ids.has(t.id)) errors.push(`任务编号 ${t.id} 重复`)
    ids.add(t.id)
  }
  const required = spec.fields.filter((f) => REQUIRED_TASK_FIELDS.includes(f))
  const recommended = spec.fields.filter((f) => !REQUIRED_TASK_FIELDS.includes(f))
  const graph = new Map()
  for (const t of tasks) {
    for (const name of required) {
      const f = fieldOf(t, name)
      if (!f || !hasContent(f.value)) errors.push(`${t.id} 缺「${name}」`)
    }
    for (const name of recommended) {
      const f = fieldOf(t, name)
      if (!f || (name !== '前置' && !hasContent(f.value))) warnings.push(`${t.id} 缺「${name}」`)
    }
    const acc = fieldOf(t, '测试与验收')
    if (acc && hasContent(acc.value) && VAGUE_RE.test(acc.value) && !CHECKABLE_RE.test(acc.value)) {
      warnings.push(`${t.id} 的验收不好判断（只有「完善」「优化」一类的词，没有命令或可观察的结果）`)
    }
    const pre = fieldOf(t, '前置')
    const deps = pre ? idsIn('T', pre.value).filter((d) => d !== t.id) : []
    for (const d of deps) if (!ids.has(d)) errors.push(`${t.id} 的前置 ${d} 不存在`)
    graph.set(t.id, deps.filter((d) => ids.has(d)))
  }
  const cycle = findCycle(graph)
  if (cycle) errors.push(`前置成环：${cycle.join(' → ')}`)

  const overview = findSection(blocks, '任务总览')
  if (overview && tasks.length) {
    const listed = tableRows(overview.text).map((r) => idKey('T', r[0])).filter(Boolean)
    for (const t of tasks) if (!listed.includes(t.id)) errors.push(`任务总览里没有 ${t.id}`)
    for (const id of listed) if (!ids.has(id)) errors.push(`任务总览里的 ${id} 在任务详情里没有`)
  }
  const order = findSection(blocks, '建议顺序')
  if (order) {
    const seq = idsIn('T', order.text)
    if (!seq.length) errors.push('「建议顺序」里没有任务编号')
    for (const id of seq) if (!ids.has(id)) errors.push(`建议顺序里的 ${id} 不存在`)
    const missing = tasks.filter((t) => !seq.includes(t.id)).map((t) => t.id)
    if (seq.length && missing.length) warnings.push(`建议顺序里没排 ${missing.join('、')}`)
  }
  if (spec.sections.some((s) => s.title.includes('覆盖'))) {
    const cov = findSection(blocks, '覆盖')
    const rows = cov ? tableRows(cov.text).filter((r) => idKey('P', r[0])) : []
    const covered = new Set()
    for (const r of rows) {
      const p = idKey('P', r[0])
      covered.add(p)
      const refs = idsIn('T', r[1] || '')
      for (const id of refs) if (!ids.has(id)) errors.push(`覆盖对照里 ${p} 引用的 ${id} 不存在`)
      if (!refs.length && !/不做/.test(r[1] || '')) errors.push(`覆盖对照里 ${p} 没有对应任务，也没写「不做」`)
      if (!refs.length && /不做/.test(r[1] || '') && !hasContent(r.slice(2).join(' '))) warnings.push(`覆盖对照里 ${p} 写了「不做」但没写原因`)
    }
    for (const p of points) if (!covered.has(idKey('P', p))) errors.push(`方案要点 ${idKey('P', p)} 没出现在覆盖对照里`)
  }
  return { ok: errors.length === 0, tasks: tasks.map((t) => ({ id: t.id, title: t.title })), errors, warnings }
}

function parseQuestions(blocks) {
  const out = []
  blocks.forEach((b, i) => {
    const m = /^(Q\s*-\s*\d+)\s*[:：.、]?\s*(.*)$/i.exec(b.title)
    if (!m || b.level < 2) return
    const q = { id: idKey('Q', m[1]), title: m[2].trim(), why: '', options: [], recommend: '', recommendReason: '', fallback: '' }
    for (const f of fieldsOf(sectionText(blocks, i))) {
      const opt = /^选项\s*([A-Za-z])$/.exec(f.label)
      if (opt) q.options.push({ key: opt[1].toUpperCase(), text: f.value.split('\n')[0].trim() })
      else if (f.label.includes('为什么')) q.why = f.value.split('\n')[0].trim()
      else if (f.label === '推荐') {
        const r = /^(?:选项\s*)?([A-Za-z])\b\s*[，,。.；;:：]?\s*(.*)$/.exec(f.value.split('\n')[0].trim())
        if (r) { q.recommend = r[1].toUpperCase(); q.recommendReason = r[2].trim() }
      } else if (f.label.includes('不回答')) q.fallback = f.value.split('\n')[0].trim()
    }
    out.push(q)
  })
  return out
}

function conclusionOf(text) {
  let found = ''
  for (const line of lines(text)) {
    const m = /^\s*(?:[-*>]\s*)?\**\s*(?:可行性)?结论\s*\**\s*[:：]\s*\**\s*(有条件可行|不可行|可行)(.*)$/.exec(line)
    if (m && !/[、或/]/.test(m[2])) found = m[1]
  }
  return found
}

/**
 * 校验方案分析报告。
 * @returns {{ ok: boolean, conclusion: string, points: string[], questions: object[], errors: string[], warnings: string[] }}
 */
export function validateAnalysis(text) {
  const errors = []
  const warnings = []
  if (!hasContent(text)) return { ok: false, conclusion: '', points: [], questions: [], errors: ['分析报告是空的'], warnings }
  const blocks = blocksOf(text)
  const need = (kw) => { const s = findSection(blocks, kw); if (!s) errors.push(`缺「${kw}」一节`); return s }
  const goal = need('目标复述')
  if (goal && !hasContent(goal.text)) errors.push('「目标复述」是空的')
  const list = need('要点清单')
  const points = []
  if (list) {
    const rows = tableRows(list.text)
    const head = rows.find((r) => r.some((c) => c.includes('清晰度') || c.includes('可行性'))) || []
    const ci = head.findIndex((c) => c.includes('清晰度'))
    const fi = head.findIndex((c) => c.includes('可行性'))
    for (const r of rows) {
      const id = idKey('P', r[0])
      if (!id) continue
      if (points.includes(id)) { errors.push(`要点编号 ${id} 重复`); continue }
      points.push(id)
      const clarity = r[ci < 0 ? 2 : ci] || ''
      const feas = r[fi < 0 ? 3 : fi] || ''
      if (!CLARITY.some((v) => clarity.startsWith(v))) errors.push(`${id} 的清晰度「${clarity}」不是清晰 / 模糊 / 缺失 / 矛盾`)
      if (!FEASIBILITY.some((v) => feas.startsWith(v))) errors.push(`${id} 的可行性「${feas}」不是可行 / 有条件可行 / 不可行`)
    }
    if (!points.length) errors.push('「要点清单」里没有 P-01 这样编号的要点')
  }
  for (const kw of ['现状对照', '风险', '范围建议', '前提与假设']) if (!findSection(blocks, kw)) warnings.push(`缺「${kw}」一节`)
  const conclusion = conclusionOf(text)
  if (!conclusion) errors.push('缺可行性结论（单独一行「结论：可行」「结论：有条件可行」或「结论：不可行」）')
  const qs = need('待确认问题')
  const questions = parseQuestions(blocks)
  if (qs && !questions.length && !/无/.test(qs.text)) errors.push('「待确认问题」里没有 Q-01 这样的问题，也没写「无」')
  if (questions.length > MAX_QUESTIONS) errors.push(`待确认问题最多 ${MAX_QUESTIONS} 个，现在有 ${questions.length} 个`)
  const seen = new Set()
  for (const q of questions) {
    if (seen.has(q.id)) errors.push(`问题编号 ${q.id} 重复`)
    seen.add(q.id)
    if (!q.title) errors.push(`${q.id} 没写问题`)
    if (q.options.length < 2) errors.push(`${q.id} 少于两个选项（「- 选项 A：…」）`)
    if (!q.recommend || !q.options.some((o) => o.key === q.recommend)) errors.push(`${q.id} 没写推荐，或推荐的不是列出的选项`)
    if (!q.why) warnings.push(`${q.id} 没写为什么问`)
  }
  return { ok: errors.length === 0, conclusion, points, questions, errors, warnings }
}

/** 负责人的回答 → 第 2 步补充里的一段文字。answers: [{ id, choice, note }] */
export function formatAnswers(questions = [], answers = []) {
  if (!questions.length) return '分析报告没有待确认问题。'
  const byId = new Map((answers || []).map((a) => [idKey('Q', a && a.id), a]))
  return questions.map((q) => {
    const a = byId.get(q.id) || {}
    const note = String(a.note || '').replace(/\s+/g, ' ').trim()
    const opt = q.options.find((o) => o.key === String(a.choice || '').toUpperCase())
    const head = `- ${q.id} ${q.title}：`
    if (opt) return `${head}选 ${opt.key}（${opt.text}）${note ? `；补充：${note}` : ''}`
    if (note) return `${head}负责人补充：${note}`
    return `${head}负责人未回答，按推荐 ${q.recommend}`
  }).join('\n')
}

/** 方案旁边的默认文件：<方案名>-方案分析.md / <方案名>-实施计划.md。 */
export function siblingDocPath(solutionPath, suffix) {
  const p = String(solutionPath || '')
  const ext = path.extname(p)
  return path.join(path.dirname(p), `${path.basename(p, ext)}-${suffix}${ext || '.md'}`)
}

/** 文件只有标题、引用和占位文字（项目骨架）时视为空，不必确认覆盖。 */
export function isPlaceholderDoc(text) {
  return !lines(text).some((l) => {
    const s = l.trim()
    return s && !/^#/.test(s) && !/^>/.test(s)
  })
}

function listLines(items) { return items.map((s) => `- ${s}`).join('\n') }

/** 第 1 步（方案分析）或第 2 步（写计划）的本轮补充。 */
export function buildPlanStep({ step, solutionPath, refs = [], analysisPath, planPath, specPath, progressPath, guideText, specText = '', answersText = '' }) {
  const guide = String(guideText || PLAN_GUIDE_TEMPLATE).trim()
  const refLine = refs.length ? refs.join('、') : '无'
  if (step === 1) {
    return [
      '本轮是「创建计划」的第 1 步：方案分析。不按进度文档的下一步建议执行。',
      `- 方案：${solutionPath}；参考文档：${refLine}。`,
      `- 按下面「制定计划指令」的第 1 步做，报告写到 ${analysisPath}。`,
      '  本轮例外：允许新建或覆盖这个文件；方案和参考文档照旧只读。',
      '- 不写计划，不改代码，不提交 git，不写进度文档。写完停下。',
      '',
      guide,
    ].join('\n')
  }
  return [
    '本轮是「创建计划」的第 2 步：写计划。不按进度文档的下一步建议执行。',
    `- 依据：方案 ${solutionPath}、你的分析报告 ${analysisPath}、下面负责人的回答。`,
    `- 按「制定计划指令」的第 2 步和下面的计划格式（${specPath}）写计划，保存到 ${planPath}。`,
    '  本轮例外：允许新建或覆盖计划文件，并在分析报告末尾追加「负责人回答」一节。',
    `- 写完在进度文档 ${progressPath} 末尾追加「创建计划：共 N 个任务」，再追加 \`## 下一步建议\`，然后停下。不要写 DONE。`,
    '- 不改代码，不提交 git。',
    '',
    '负责人的回答：',
    String(answersText || '分析报告没有待确认问题。'),
    '',
    guide,
    '',
    `## 计划格式（${specPath}）`,
    '',
    String(specText || PLAN_SPEC_TEMPLATE).trim(),
  ].join('\n')
}

/** 校验没通过时自动补一轮的补充。 */
export function buildPlanFix({ kind, file, errors = [] }) {
  const what = kind === 'analysis' ? '分析报告' : '计划'
  return [
    `本轮是「创建计划」的补正：${what}校验没通过，缺这些：`,
    listLines(errors.slice(0, 20)),
    `只改 ${file} 补齐，其它不动。改完停下。`,
  ].join('\n')
}
