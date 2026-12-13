/* v0.4.98（docs/19 T-65）：「待人工清单」的纯逻辑——不读文件、不发通知、不碰 runtime。
 *
 * 为什么要有这个文件：T-64 之后会同时存在多个未关闭的阻塞点，也会有多条「继续运行的人工请求」。
 * 旧实现有两处只看「最后一个」——progress.latestBlock() 只看全文最后一个阻塞点段，
 * 裁决接口因此只能对最后一个未关闭的阻塞点下发裁决。人回来时看到的是「一件在等」，
 * 实际可能有几件，处理完一件还得再跑一轮才发现下一件。
 *
 * 本文件把「文档里有哪几件在等人」这件事做成可重算的纯函数：
 *   - 引擎每轮轮末用 openBlocksOf(全文) 重算 runtime.openBlocks（替换 T-64 的增减计数做法）——
 *     重算比增减稳：文档被人工手工编辑、追加了没写名字的关闭段，增减会计错，重算不会；
 *   - routes 用它按 blockKey 精确裁决某一项（而不是「最后一个」）。
 *
 * 名字的写法由固定指令约定（prompt.js「阻塞点」一节 + docs/01）：
 *   打开写 `## 阻塞点（<名字>）`，关闭写 `## 阻塞点（<同一个名字>，已裁决）`。
 * 老文档没写名字也能工作：关闭段找不到同名项时关掉最近的那一项。
 */
import { mergeHandoffs, countOpenHandoffs, handoffNotice, fencedLines } from './handoff.js'
/* v0.4.158（架构收口）：阻塞点标题正则从 progress.js 取，不再本地复制。 */
import { BLOCK_HEAD as BLOCK_HEAD_HEAD, BLOCK_CLOSED_HEAD } from './progress.js'

/** 阻塞点标题行：`## 阻塞点` 或 `## 阻塞点（说明）`。与 progress.js 的 BLOCK_HEAD 同口径。 */
const BLOCK_HEAD = BLOCK_HEAD_HEAD
/** 关闭标题：`已裁决`/`已解决`/`已关闭`… 与 progress.js 的 BLOCK_CLOSED_HEAD 同口径，另加「已处理」。 */
/* v0.4.158：关闭判定改用 progress.js 的唯一来源（原来这里抄了一份，两份会各自演化）。 */
const BLOCK_CLOSED = BLOCK_CLOSED_HEAD
/** 代码块围栏：写在代码块里的 `## 阻塞点` 是示例文本，不是真阻塞点。 */
const FENCE = /^\s*(?:```|~~~)/
/* v0.4.121（审计中等）：openBlocksOf 不再用 FENCE 简单翻转——一个**未闭合**的围栏会把
 * 其后所有真实阻塞点全部吞掉（文档里只要有奇数个 ``` 就静默丢清单）。
 * 改用 handoff.fencedLines 成对配对：开头行找不到同符号关闭行时按普通文字处理，
 * 未闭合不吞后续行；FENCE 常量保留给外部兼容引用（本文件内不再使用）。 */
/** 标题里括号内的名字：`（R3-C7 帧号）/ (T-65) / 全角半角都收`。 */
const NAME_IN_PAREN = /[（(]\s*([^）)]*?)\s*[）)]/
/** 名字里的尾部状态后缀，比对前去掉。 */
const NAME_SUFFIX = /[，,、]?\s*已(?:裁决|解决|关闭|解除|处理|消除|撤销|取消)\s*$/

/**
 * 从一条阻塞点标题行里取名字。没写括号或括号里只有关闭状态时返回空串（视为「无名」）。
 * 例：
 *   '## 阻塞点（R3-C7 给结果加帧号）'        → 'R3-C7 给结果加帧号'
 *   '## 阻塞点（R3-C7 给结果加帧号，已裁决）' → 'R3-C7 给结果加帧号'
 *   '## 阻塞点（已裁决）'                    → ''
 *   '## 阻塞点'                             → ''
 */
export function blockNameOf(line) {
  const t = String(line || '').trim()
  if (!BLOCK_HEAD.test(t)) return ''
  const m = NAME_IN_PAREN.exec(t)
  if (!m) return ''
  return String(m[1] || '').replace(NAME_SUFFIX, '').trim()
}

/**
 * 扫全文，返回仍未关闭的阻塞点清单（按文档顺序，早的在前）。
 *
 * 每项：{ key, name, text, line }——
 *   key  = 名字（有名字时）或正文哈希（没名字时），跨轮稳定，供裁决接口按 key 定位；
 *   name = 括号里的名字，没写时为空串；
 *   text = 标题行起、到下一个 `## ` 标题为止的整段原文（含标题），最多 maxChars；
 *   line = 标题所在行号（0 基），供面板显示位置。
 *
 * 关闭规则（只追加的文档只能靠追加关闭段）：
 *   1. 关闭标题有名字 → 关掉同名的**最早那条未关闭**（同名多条时先开的先关）；
 *   2. 有名字但清单里没有同名的 → 关掉最近增加的那一条（兼容名字写错/改写法）；
 *   3. 关闭标题没名字（`## 阻塞点（已裁决）`）→ 关掉最近增加的那一条。
 * 代码块里的标题不算（那是在讲这件事，不是在登记这件事）。
 */
export function openBlocksOf(fullText, maxChars = 4096) {
  const lines = String(fullText || '').split(/\r?\n/)
  /** @type {{ key: string, name: string, text: string, line: number, head: number }[]} */
  const open = []
  /* v0.4.121：成对配对的围栏表（未闭合围栏不再吞掉其后全部真实阻塞点）。 */
  const inFence = fencedLines(lines)
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]
    if (inFence[i]) continue
    const t = raw.trim()
    if (!BLOCK_HEAD.test(t)) continue
    const name = blockNameOf(t)
    if (BLOCK_CLOSED.test(t)) {
      /* 1：有名字 → 只关同名的（同名多条时先开的先关）；
       * 2：没名字 → 关掉最近增加的那一条（兼容 T-65 之前没写名字的旧写法）；
       * 3：有名字但清单里没有同名的 → **不关**。这里选保守不选「关最近一条」：
       *    名字是给人看的，模型笔误多打一个字（空格、大小写）时，静默关掉另一件
       *    会让人以为已经处理完了，而真正那件还卡着没人知道——漏一件的代价远大于多留一件。 */
      if (!name) {
        if (open.length) open.pop()
      } else {
        const idx = open.findIndex(b => b.name && b.name === name)
        if (idx >= 0) open.splice(idx, 1)
      }
      continue
    }
    // 段正文：到下一个 `## ` 标题（含其它 `## 阻塞点`）为止。
    let end = lines.length
    for (let j = i + 1; j < lines.length; j++) {
      if (/^##\s/.test(lines[j].trim())) { end = j; break }
    }
    const text = lines.slice(i, end).join('\n').slice(0, maxChars)
    open.push({ key: name ? `n:${name}` : `h:${hashOf(t + '\n' + text)}`, name, text, line: i, head: i })
    i = end - 1
  }
  return open.map(({ key, name, text, line }) => ({ key, name, text, line }))
}

/** 阻塞点清单与人工请求清单合成的「待人工」总数（面板卡片显示 N 项用）。 */
export function countPending(items) {
  const blocks = Array.isArray(items && items.blocks) ? items.blocks.length : 0
  const requests = Array.isArray(items && items.requests) ? items.requests.length : 0
  return blocks + requests
}

/**
 * v0.4.128（P1-5）：按正文首行回查这一项在阻塞点清单里的**规范键**。
 *
 * 为什么需要它：进度里同一件事有两种键形态——有名字的是 `n:<名字>`，没名字的是
 * `h:<正文哈希>`（见 openBlocksOf）。引擎每轮自己算一个指纹去和清单比，两套键空间
 * 永不相等，于是每轮白写盘白通知、`maxOpen` 判定还差一项、`autoDecidedBlocks`
 * 也对不上。这里把「怎么从正文找回清单键」做成纯函数，好单测也好复用。
 *
 * 匹配规则：两侧都按 `trim()` + 前 300 字归一。progress.js 给的是 trim 过的行，
 * openBlocksOf 给的是原文行，缩进和行宽都可能不同，直接 includes 会漏匹配。
 *
 * **从后往前走**：blockItems 来自本轮增量，指的就是文档里**最新**那次出现。同一句
 * 正文可能在多个未关闭段里都有（例如把同一个阻塞点又抄了一遍），从头找会命中更早
 * 那一段的键——本轮这一项就被判成「不是它」，自动裁决去重随之失效（engine-flow 里
 * 「同一阻塞点再次出现就暂停」正是这么挂的）。从后往前找，命中的才是这一轮新写的那段。
 *
 * @param {Array<{ key?: string, text?: string }>} openBlocks 清单（openBlocksOf 的结果）
 * @param {string} firstLine 这一段的第一行正文（progress.js 的 blockItems[0]）
 * @returns {string} 命中的规范键；查不到返回空串
 */
export function blockKeyOfFirstLine(openBlocks, firstLine) {
  const want = String(firstLine || '').trim().slice(0, 300)
  if (!want || !Array.isArray(openBlocks)) return ''
  for (let i = openBlocks.length - 1; i >= 0; i--) {
    const b = openBlocks[i]
    if (!b || !b.key || !b.text) continue
    if (String(b.text).split('\n').some((l) => l.trim().slice(0, 300) === want)) return b.key
  }
  return ''
}

/**
 * 人工请求登记：把本轮新出现的人工请求合并进清单，返回新清单（不改入参）。
 * 同一 key 不重复登记；最多留 50 条（旧的先丢）。
 * kind 缺省按 'request'（T-65 只有这一种；T-73 的转人工写 'handoff'）。
 *
 * v0.4.140：满了 50 条上限后，最旧的那几条会被挤掉——和 handoff 一样是**静默丢项**。
 * `onDrop(n)` 让调用方记一条日志，避免「人只看到新增 1 条，处理完发现总数对不上」。
 * 默认 null 保持旧行为不变（纯函数、便于单测）。
 */
export function mergeRequests(existing, fresh, { max = 50, onDrop = null } = {}) {
  /* 已有项也过一遍规范化（补 kind 缺省）：T-65 之前写进 runtime 的项没有 kind，
   * 读到时要按 'request' 处理——否则面板拿到 kind=undefined，会当成未知类型不显示。 */
  const list = (Array.isArray(existing) ? existing : [])
    .filter(x => x && x.key)
    .map(x => ({ key: x.key, kind: x.kind || 'request', text: String(x.text || ''), round: x.round, at: x.at }))
  const seen = new Set(list.map(x => x.key))
  for (const item of Array.isArray(fresh) ? fresh : []) {
    if (!item || !item.key || seen.has(item.key)) continue
    seen.add(item.key)
    list.push({ key: item.key, kind: item.kind || 'request', text: String(item.text || ''), round: item.round, at: item.at })
  }
  const kept = list.length > max ? list.slice(-max) : list
  const dropped = list.length - kept.length
  if (dropped > 0 && typeof onDrop === 'function') onDrop(dropped)
  return kept
}

/** 去掉一条人工请求（人点了「已处理」）；返回 { list, removed }。 */
export function removeRequest(existing, key) {
  const list = Array.isArray(existing) ? existing.slice() : []
  const idx = list.findIndex(x => x && x.key === key)
  if (idx < 0) return { list, removed: null }
  const [removed] = list.splice(idx, 1)
  return { list, removed }
}

/**
 * v0.4.143（用户 2026-12-06「有些待办我可能在其他地方处理过了」）：人工「直接清除」过的阻塞点键。
 *
 * 为什么必须单独记一份：阻塞点不是「登记一次就一直在」的东西——引擎每轮按进度文档全文
 * 重算未关闭清单（openBlocksOf），只把 runtime.openBlocks 里的项删掉，下一轮它又从文档里
 * 原样长回来，清了等于没清。这里记的是 openBlocksOf 的规范键（n:名字 / h:正文哈希）：
 *   · 文档里那一段还在、名字没改 → 键不变 → 重算时被滤掉；
 *   · 任务模型真把它关闭（追加「已裁决」段）或改写成另一件事（键变）→ 不受这条记录影响。
 * 名单上限与 openBlocks 同口径（50），旧的先丢，避免 runtime 无限增长。
 */
export function dismissedBlockSet(runtime) {
  const list = Array.isArray(runtime && runtime.dismissedBlocks) ? runtime.dismissedBlocks : []
  return new Set(list.map(dismissedKeyOf).filter(Boolean))
}

/**
 * v0.4.147：已按「自动裁决」授权给任务模型的阻塞点键集合。
 *
 * 语义：这些项插件已经按人预设的方向（如「最优方案」）授权任务模型自行裁定，
 * **不再需要人逐条点「裁决」**，所以不该出现在「待人工」里——留着就是让人重复做一遍机器已经做过的事。
 * 只有 decision.enabled 为真时才算数：关掉自动裁决后，这些项要回到清单里等人处理。
 */
export function autoDecidedBlockSet(runtime, decisionEnabled) {
  if (decisionEnabled !== true) return new Set()
  const list = Array.isArray(runtime && runtime.autoDecidedBlocks) ? runtime.autoDecidedBlocks : []
  return new Set(list.map(k => String(k || '').trim()).filter(Boolean))
}

/** 一条「已清除」记录的键（v0.4.143 存的是裸字符串，v0.4.144 起存对象——两种都要认）。 */
export function dismissedKeyOf(item) {
  if (item && typeof item === 'object') return String(item.key || '').trim()
  return String(item || '').trim()
}

/** 把若干阻塞点并进「已清除」名单（返回新数组，不改入参）。 */
export function dismissBlocks(existing, blocks, { max = 50 } = {}) {
  /* v0.4.144：记录里带上 round/at（以及一段正文摘要），恢复时才能把「等了多久」原样还回去——
   * 只存键的话，恢复出来的项会显示成「刚提出」，等于把等待时长抹掉了。 */
  const list = (Array.isArray(existing) ? existing : [])
    .map(d => (d && typeof d === 'object'
      ? { key: dismissedKeyOf(d), round: d.round, at: d.at, text: String(d.text || '') }
      : { key: dismissedKeyOf(d), round: undefined, at: undefined, text: '' }))
    .filter(d => d.key)
  const seen = new Set(list.map(d => d.key))
  for (const b of (Array.isArray(blocks) ? blocks : [])) {
    const k = dismissedKeyOf(b)
    if (!k || seen.has(k)) continue
    seen.add(k)
    list.push({
      key: k,
      round: b && b.round != null ? b.round : undefined,
      at: b && b.at ? String(b.at) : undefined,
      text: String((b && b.text) || '').slice(0, 200),
    })
  }
  return list.slice(-max)
}

/**
 * v0.4.99（docs/19 T-73）：登记本轮新出现的【转人工】行。
 *
 * 与人工请求的区别：转人工**不暂停**任务链，只把这一件记进待人工清单并通知人一次。
 * 逻辑放在这里而不是 engine.js，是因为 T-68 规定 engine.js 每个任务净增不超过 20 行。
 *
 * 做四件事（顺序固定：先改内存再落盘，掉电最多丢一条通知不会丢清单）：
 *   ① 并进 runtime.openHumanRequests（kind='handoff'，键相同不重复登记）；
 *   ② 有新项才 persist；
 *   ③ 有新项才发**一条**通知（一轮里新登记几项都只发一条，否则一次转三件会连响三次）；
 *   ④ 每项写一行可检索日志 + 一条汇总 notify 日志。
 *
 * @returns {{ open: Array, added: Array, count: number }}
 */
export async function registerHandoffs({ entry, runtime, signals, updateKey, deps }) {
  const list = Array.isArray(signals && signals.handoffs) ? signals.handoffs : []
  if (!list.length) return { open: runtime.openHumanRequests || [], added: [], count: 0 }
  const round = runtime.round
  const at = String((deps && deps.nowIso && deps.nowIso()) || new Date().toISOString())
  const merged = mergeHandoffs(runtime.openHumanRequests, list, { round, at, max: 50 })
  runtime.openHumanRequests = merged.open
  const added = merged.added
  const count = countOpenHandoffs(merged.open)
  /* v0.4.139：满了 50 条上限后挤掉最旧的，不再静默——否则人只看到「新增 3 项」，
   * 清单里 3 条老项已经被顶掉了，逐条处理时会莫名少几条。 */
  if (deps && typeof deps.logEvent === 'function' && merged.dropped > 0) {
    deps.logEvent('handoff-dropped', { round, dropped: merged.dropped, open: count })
  }
  if (!added.length) return { open: merged.open, added: [], count }
  if (deps && typeof deps.persist === 'function') await deps.persist()
  if (deps && typeof deps.emit === 'function') {
    const first = String(added[0].text || '').slice(0, 200)
    await deps.emit({
      kind: 'human_request',
      text: handoffNotice(added, count, String((signals && signals.nextSuggestion) || '')),
      question: `项目 ${entry.displayName || entry.id} 有 ${added.length} 件事转给人工处理（任务未暂停，仍在继续）：${first}`,
      updateKey,
    })
  }
  if (deps && typeof deps.logEvent === 'function') {
    for (const item of added) {
      deps.logEvent('human_request', { round, text: String(item.text || '').slice(0, 300), context: '（转人工，任务链不暂停）', notified: false })
    }
    deps.logEvent('notify', { kind: 'handoff', round, count: added.length })
  }
  return { open: merged.open, added, count }
}

/** 超过 staleMs 没处理的项：返回这些项的条数（每天一条汇总通知的判据）。 */
export function staleCount(items, nowMs, staleMs = 24 * 3600 * 1000) {
  const list = Array.isArray(items) ? items : []
  const now = Number(nowMs) || 0
  return list.filter(x => {
    const at = Date.parse(String((x && x.at) || ''))
    return Number.isFinite(at) && now - at > staleMs
  }).length
}

/** 内部：稳定短键（不引入 node:crypto，纯函数好测；FNV-1a 32 位）。 */
function hashOf(s) {
  let h = 0x811c9dc5
  const str = String(s || '')
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i)
    h = (h + ((h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24))) >>> 0
  }
  return h.toString(16).padStart(8, '0')
}
