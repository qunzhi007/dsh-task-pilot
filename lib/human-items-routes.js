/* v0.4.98（docs/19 T-65）：「待人工清单」的接口层。
 *
 * 从 routes.js 抽出来的原因：T-68 规定一个任务对 routes.js 净增不超过 20 行。
 * 两个新接口（清单查询 + 单条处理）的正文必然超过 20 行，所以正文放这里，
 * routes.js 只加两行接线（{ kind, path, handler } 委托给本文件的两个函数）。
 *
 * 依赖全部由调用方注入（engine/registry/fs/clock），本文件不自己读配置，
 * 这样测试可以直接喂假的 engine/registry，不用起宿主。
 */
import { removeRequest, countPending, dismissBlocks, openBlocksOf, dismissedKeyOf, autoDecidedBlockSet } from './human-items.js'
import { latestBlock } from './progress.js'
import fs from 'node:fs'

/**
 * 裁决接口要裁的那一段（替换 routes.js 里原来直接调 latestBlock 的写法）。
 *
 * blockKey 为空：和以前完全一样，取全文最后一个未关闭的阻塞点段；
 * blockKey 给出：只认 runtime.openBlocks 里那一条——人在清单里点了哪一项就裁哪一项，
 *   不会因为文档末尾又出现了别的阻塞点而裁错对象。
 * 有名字时把名字写进正文首行，裁决文字与「本轮补充」里都能看到裁的是哪一件。
 */
export function blockTargetOf(engine, entry, blockKey) {
  const key = String(blockKey || '').trim()
  if (key) {
    const runtime = engine.runtimeOf(entry)
    const hit = (Array.isArray(runtime?.openBlocks) ? runtime.openBlocks : []).find(b => b && b.key === key)
    if (!hit) return { state: 'none', text: '', missing: true }
    const name = String(hit.name || '').trim()
    /* v0.4.143（017 现场 B1）：runtime 里的正文是为状态文件小才截到 400 字的，裁决分析必须读全文——
     * 按同一个键回进度文档取完整段。400 字正好把「方案 B」的后果切在句子中间，分析模型只能凑出
     * 残缺的 A/B 两个选项（017 复现：B 的 label 以「…隔离库目录重」戛然而止）。 */
    const full = fullBlockTextOf(engine, entry, key)
    return { state: 'open', text: (name ? `【阻塞点：${name}】\n` : '') + (full || String(hit.text || '')) }
  }
  try {
    const rc = engine.resolved(entry)
    if (!rc.ok) return { state: 'none', text: '' }
    return latestBlock(fs.readFileSync(rc.documents.progressPath, 'utf8'))
  } catch { return { state: 'none', text: '' } }
}

/** 按规范键回进度文档取这一段阻塞点的完整正文（读不到就返回空串，调用方退回 runtime 里的截断版）。 */
function fullBlockTextOf(engine, entry, key) {
  try {
    if (typeof engine.resolved !== 'function') return ''
    const rc = engine.resolved(entry)
    if (!rc || !rc.ok) return ''
    const hit = openBlocksOf(fs.readFileSync(rc.documents.progressPath, 'utf8')).find(b => b && b.key === key)
    return hit ? String(hit.text || '') : ''
  } catch { return '' }
}

/**
 * GET /project/human-items：返回该条目当前「在等人」的两份清单。
 * 返回 { ok, entryId, blocks, requests, total }——
 *   blocks   = 未关闭阻塞点（key/name/text/round/at，来自 runtime.openBlocks，引擎每轮按全文重算）
 *   requests = 未处理人工请求（key/kind/text/round/at，kind 缺省按 'request'）
 * 两份清单都给全量（面板要能一次显示全部）；面板卡片上的 N 取 total。
 */
export function humanItemsOf(engine, entry) {
  const runtime = engine.runtimeOf(entry)
  if (!runtime) return { ok: false, error: 'runtime not found' }
  /* v0.4.147（017 用户 2026-12-06）：已经按「自动裁决」授权给任务模型的项不再算待人工——
   * 人不必把机器已经做完的事再点一遍。只有 decision.enabled 为真时才排除；
   * 关掉自动裁决后它们会回到清单里等人处理（与引擎的裁决开关同口径）。 */
  /* v0.4.156：已清除键集合提前取好，回落路径也要用。 */
  const dismissedKeySet = new Set((Array.isArray(runtime.dismissedBlocks) ? runtime.dismissedBlocks : [])
    .map(dismissedKeyOf).filter(Boolean))
  let decisionEnabled = false
  try {
    if (typeof engine.resolved === 'function') {
      const rc = engine.resolved(entry)
      decisionEnabled = rc && rc.ok && rc.config && rc.config.decision && rc.config.decision.enabled === true
    }
  } catch { /* 配置读不到就按「没开自动裁决」处理，宁可多列出来让人看见 */ }
  const autoDone = autoDecidedBlockSet(runtime, decisionEnabled)
  /* v0.4.154：已授权计数只能数「还在清单里」的项——autoDecidedBlocks 是历史记账，
   * 里面会留着已经关闭/消失的旧键（实测某任务返回 16，实际只有 1 项）。 */
  const autoLiveCount = decisionEnabled
    ? (Array.isArray(runtime.openBlocks) ? runtime.openBlocks : [])
      .filter(b => b && b.key && autoDone.has(String(b.key))).length
    : 0
  /* v0.4.156（架构收口）：「还需要人处理」的判定不再在这里重写一遍。
   * 唯一口径是 engine.manualBlocksOf（扣已授权 + 扣已清除）。没有它的旧调用方（离线测试、
   * 早期宿主）退回到本文件自己的过滤，behavior 保持一致。 */
  const manualBlocks = (typeof engine.manualBlocksOf === 'function')
    ? engine.manualBlocksOf(runtime, { decision: { enabled: decisionEnabled } })
    : (Array.isArray(runtime.openBlocks) ? runtime.openBlocks : [])
      .filter(b => b && b.key && !autoDone.has(String(b.key)) && !dismissedKeySet.has(String(b.key)))
  const blocks = manualBlocks.map(b => ({
    key: String((b && b.key) || ''),
    name: String((b && b.name) || ''),
    text: String((b && b.text) || ''),
    round: b && b.round != null ? b.round : null,
    at: String((b && b.at) || ''),
    via: 'block',
  })).filter(b => b.key)
  const requests = (Array.isArray(runtime.openHumanRequests) ? runtime.openHumanRequests : []).map(r => ({
    key: String((r && r.key) || ''),
    kind: String((r && r.kind) || 'request'),
    text: String((r && r.text) || ''),
    round: r && r.round != null ? r.round : null,
    at: String((r && r.at) || ''),
    via: 'request',
  })).filter(r => r.key)
  /* v0.4.144：把「已清除」的键也交出去——清除是破坏性操作，人得能看到清掉了什么、并且能恢复。
   * 只给键（不给正文）：这些项按定义已经不在清单里，正文随时可从进度文档重算回来。 */
  const dismissed = [...dismissedKeySet]
  return {
    ok: true, entryId: entry.id, blocks, requests, dismissed,
    /* v0.4.151：告诉界面「有几项是被自动裁决授权掉的」——全部授权时清单是空的，
     * 但那不等于「本来就没有待办」，人需要知道那些项去哪了。 */
    autoDecidedCount: autoLiveCount,
    total: countPending({ blocks, requests }),
  }
}

/**
 * POST /project/human-items/resolve：人工处理掉一条人工请求（body: entryId, key, note）。
 *
 * 做三件事：
 *   1. 从 runtime.openHumanRequests 里去掉这一条（改 runtime 后立即 persist，掉电也不丢）；
 *   2. 经 engine.setGateAdvice 写一句「人工已处理：<原文前 100 字>；说明：<note>」——
 *      下一轮派发时以「本轮补充」带给任务模型，用后即清（与裁决同一条通道）；
 *   3. 任务在运行中不改运行状态；已暂停就照 decision/apply 的写法恢复（人工已介入，等同点「继续」）。
 *
 * 注意：这里**只处理人工请求**，不处理阻塞点——阻塞点的处理走 decision/apply（带 blockKey）。
 * 两者分开的理由：阻塞点要人拍板方向，人工请求只是「这件事人做完了，告诉模型一声」。
 */
export async function resolveHumanItem(engine, entry, body) {
  const runtime = engine.runtimeOf(entry)
  if (!runtime) return { ok: false, error: 'runtime not found' }
  const key = String(body?.key || '').trim()
  if (!key) return { ok: false, error: 'key 不能为空' }
  const note = String(body?.note || '').trim().slice(0, 300)
  const { list, removed } = removeRequest(runtime.openHumanRequests, key)
  if (!removed) return { ok: false, error: '清单里没有这一项（可能已经被处理过）' }
  runtime.openHumanRequests = list
  if (typeof engine.persist === 'function') await engine.persist(entry)
  if (typeof engine.setGateAdvice === 'function') {
    const head = String(removed.text || '').slice(0, 100)
    engine.setGateAdvice(entry, { tool: '人工处理' },
      `人工已处理：${head}${note ? `；说明：${note}` : ''}。这一项已从待人工清单里去掉，继续推进。`,
      { scene: 'human-resolved' })
  }
  /* 运行状态处理与 decision/apply 一致：已暂停（或 running 但卡在 waiting_human/failed）才恢复，其余不动。
   * 必须走 runControl：resumeEntry 只重置 phase，不恢复 runStatus、不派发，建议会一直送不出去。 */
  let resumed = false
  let dispatched = null
  const status = String(runtime.runStatus || '')
  const waiting = runtime.phase === 'waiting_human' || runtime.phase === 'failed'
  if (status === 'paused' || (status === 'running' && waiting)) {
    const rr = await engine.runControl(entry.id, 'resume')
    resumed = Boolean(rr && rr.ok)
    dispatched = (rr && rr.dispatched) || null
  }
  return { ok: true, removed: { key: removed.key, text: String(removed.text || '').slice(0, 200) }, note, resumed, dispatched }
}

/**
 * POST /project/human-items/resolve 的批量分支（body: entryId, keys: [], note）。
 *
 * 为什么要有批量：015 现场积压 50 条人工请求，一条一条点「已处理」不现实。
 * 语义与单条完全一致（同一份 removeRequest、同一个「本轮补充」通道），差别只有三点：
 *   1. 一次 persist：50 条只落一次盘，不会写 50 遍；
 *   2. 一条汇总建议：50 条只发一句「人工已批量处理 N 条」，不给任务模型灌 50 条补充；
 *   3. 仍然**只处理人工请求**，不动 openBlocks——阻塞点要人拍板方向，继续走 decision/apply。
 * 另外「继续 ≠ 清积压」不变：这里清的是逐条事项，整项等待/派发状态由并发的 resume 决定。
 */
export async function resolveHumanItems(engine, entry, body) {
  const runtime = engine.runtimeOf(entry)
  if (!runtime) return { ok: false, error: 'runtime not found' }
  const raw = Array.isArray(body?.keys) ? body.keys : []
  const keys = [...new Set(raw.map(k => String(k || '').trim()).filter(Boolean))]
  if (!keys.length) return { ok: false, error: 'keys 不能为空' }
  const note = String(body?.note || '').trim().slice(0, 300)
  let list = Array.isArray(runtime.openHumanRequests) ? runtime.openHumanRequests.slice() : []
  const removed = []
  const missing = []
  for (const k of keys) {
    const r = removeRequest(list, k)
    if (r.removed) { list = r.list; removed.push(r.removed) } else missing.push(k)
  }
  if (!removed.length) return { ok: false, error: '这些项都不在清单里（可能已经被处理过）', missing }
  runtime.openHumanRequests = list
  if (typeof engine.persist === 'function') await engine.persist(entry)
  if (typeof engine.setGateAdvice === 'function') {
    const head = removed.slice(0, 3).map(r => `「${String(r.text || '').slice(0, 40)}」`).join('、')
    engine.setGateAdvice(entry, { tool: '人工处理' },
      `人工已批量标记处理 ${removed.length} 条历史积压（${head}${removed.length > 3 ? ' 等' : ''}）${note ? `；说明：${note}` : ''}。这些项已从待人工清单里去掉，继续推进。`,
      { scene: 'human-resolved' })
  }
  let resumed = false
  let dispatched = null
  const status = String(runtime.runStatus || '')
  const waiting = runtime.phase === 'waiting_human' || runtime.phase === 'failed'
  if (status === 'paused' || (status === 'running' && waiting)) {
    const rr = await engine.runControl(entry.id, 'resume')
    resumed = Boolean(rr && rr.ok)
    dispatched = (rr && rr.dispatched) || null
  }
  return {
    ok: true,
    removedCount: removed.length,
    removed: removed.map(r => ({ key: r.key, text: String(r.text || '').slice(0, 120) })),
    missing, remaining: list.length, note, resumed, dispatched,
  }
}

/**
 * POST /project/human-items/dismiss（body: entryId, keys?: []）。v0.4.143。
 *
 * 用户 2026-12-06：「有些待办我可能在其他地方处理过了，回来继续任务就不用一个个处理，重复且多余」。
 * 与 resolve 的差别是语义，不是省事：
 *   resolve = 「这一项我处理完了」——写一句说明随下一轮带给任务模型，暂停时恢复派发；
 *   dismiss = 「这一项不用再出现在清单里」——不恢复派发，只把清单弄干净。
 * 阻塞点必须另记一份 dismissedBlocks：引擎每轮按进度文档全文重算未关闭清单，
 * 只从 runtime.openBlocks 删掉是没用的，下一轮它又原样长回来。
 *
 * 不恢复派发是刻意的：清除只说明「清单里这些不用管了」，任务该不该继续由人点「继续」决定。
 */
export async function dismissHumanItems(engine, entry, body) {
  const runtime = engine.runtimeOf(entry)
  if (!runtime) return { ok: false, error: 'runtime not found' }
  const raw = Array.isArray(body?.keys) ? body.keys : null
  const keys = raw ? [...new Set(raw.map(k => String(k || '').trim()).filter(Boolean))] : null
  const blocks = Array.isArray(runtime.openBlocks) ? runtime.openBlocks : []
  const requests = Array.isArray(runtime.openHumanRequests) ? runtime.openHumanRequests : []
  const goneBlocks = (keys ? blocks.filter(b => b && keys.includes(String(b.key || ''))) : blocks.slice())
    .filter(b => b && b.key)
  let leftRequests = requests.slice()
  const goneRequests = []
  for (const r of requests) {
    const k = String((r && r.key) || '')
    if (!k) continue
    if (keys && !keys.includes(k)) continue
    const out = removeRequest(leftRequests, k)
    if (out.removed) { leftRequests = out.list; goneRequests.push(out.removed) }
  }
  if (!goneBlocks.length && !goneRequests.length) {
    return { ok: false, error: keys ? '这些项都不在清单里（可能已经被处理过）' : '清单本来就是空的' }
  }
  const goneKeys = new Set(goneBlocks.map(b => String(b.key || '')))
  runtime.openBlocks = blocks.filter(b => !goneKeys.has(String((b && b.key) || '')))
  runtime.openHumanRequests = leftRequests
  if (goneBlocks.length) runtime.dismissedBlocks = dismissBlocks(runtime.dismissedBlocks, goneBlocks)
  /* 清单清空就把暂停签名一起清掉（与引擎重算处同口径）：否则之后同一个阻塞点再出现会被当成
   * 「状态没变」按住不停，人点了清除却再也不暂停。 */
  if (!runtime.openBlocks.length && runtime.blockPause) runtime.blockPause = null
  if (typeof engine.persist === 'function') await engine.persist(entry)
  if (typeof engine.setGateAdvice === 'function') {
    const head = goneBlocks.slice(0, 3).map(b => `「${String(b.name || b.text || '').slice(0, 40)}」`).join('、')
    engine.setGateAdvice(entry, { tool: '人工清除' },
      `人工已直接清除 ${goneBlocks.length + goneRequests.length} 项待办（阻塞点 ${goneBlocks.length} 项、人工请求 ${goneRequests.length} 项`
      + `${head ? '：' + head + (goneBlocks.length > 3 ? ' 等' : '') : ''}）。`
      + '这些事项视为已在别处处理过，不再阻塞推进，也不要重复提出；继续推进其余工作。',
      { scene: 'human-resolved' })
  }
  try {
    if (typeof engine.logEventFor === 'function') {
      engine.logEventFor(entry.id, 'human-items-dismiss', {
        blocks: goneBlocks.length, requests: goneRequests.length,
        keys: [...goneKeys].slice(0, 50), all: keys ? 0 : 1,
      })
    }
  } catch { /* 日志失败不影响主流程 */ }
  return {
    ok: true,
    removedBlocks: goneBlocks.length,
    removedRequests: goneRequests.length,
    removed: [...goneKeys].concat(goneRequests.map(r => String((r && r.key) || ''))).slice(0, 100),
    remaining: { blocks: runtime.openBlocks.length, requests: runtime.openHumanRequests.length },
  }
}

/**
 * POST /project/human-items/restore（body: entryId, keys?: []）。v0.4.144。
 *
 * 「直接清除」是破坏性操作（清单里不再显示），必须有撤销入口——否则点错一次就没有回头路，
 * 而人根本记不清刚才清掉了哪一项。这里做三件事：
 *   ① 把键从 runtime.dismissedBlocks 里去掉（引擎重算时就不会再过滤它）；
 *   ② 立刻按同一个键回进度文档取这一段，补回 runtime.openBlocks，界面不用等下一轮；
 *   ③ 若 pendingGateAdvice 还是「人工已直接清除…」那句（还没被下一轮消费），一并清掉——
 *      否则任务模型会收到「这些事项已在别处处理过、不要重复提出」，与「恢复」的意图相反。
 *
 * 只恢复「已清除」名单里的项；清单里本来就在的、或文档里已经删掉的，都如实报出来，不假装成功。
 */
export async function restoreHumanItems(engine, entry, body) {
  const runtime = engine.runtimeOf(entry)
  if (!runtime) return { ok: false, error: 'runtime not found' }
  const raw = Array.isArray(body?.keys) ? body.keys : null
  const keys = raw ? [...new Set(raw.map(k => String(k || '').trim()).filter(Boolean))] : null
  const dismissed = Array.isArray(runtime.dismissedBlocks) ? runtime.dismissedBlocks : []
  const norm = dismissed.map(d => (d && typeof d === 'object' ? { ...d, key: dismissedKeyOf(d) } : { key: dismissedKeyOf(d) }))
  const gone = keys ? norm.filter(d => keys.includes(d.key)) : norm.slice()
  if (!gone.length) return { ok: false, error: keys ? '这些项不在已清除名单里（可能已经被恢复过）' : '没有已清除的项' }
  const goneKeys = new Set(gone.map(d => d.key))
  runtime.dismissedBlocks = dismissed.filter(d => !goneKeys.has(dismissedKeyOf(d)))
  /* 立刻补回清单：按同一个键回进度文档重算，命中才补（文档里已经删掉的不硬塞）。 */
  const restored = []
  const missing = []
  try {
    if (typeof engine.resolved === 'function') {
      const rc = engine.resolved(entry)
      if (rc && rc.ok) {
        const live = openBlocksOf(fs.readFileSync(rc.documents.progressPath, 'utf8'))
        const have = new Set((Array.isArray(runtime.openBlocks) ? runtime.openBlocks : []).map(b => String((b && b.key) || '')))
        for (const rec of gone) {
          const key = rec.key
          const hit = live.find(b => b && b.key === key)
          if (!hit) { missing.push(key); continue }
          if (have.has(key)) { restored.push(key); continue }
          runtime.openBlocks = [...(Array.isArray(runtime.openBlocks) ? runtime.openBlocks : []), {
            key: hit.key, name: hit.name, text: String(hit.text || '').slice(0, 400),
            /* 等待时长按清除时记下的值还原（没有记录才退回当前轮/现在）——
             * 恢复出来的项不能显示成「刚提出」，那等于把等了多久抹掉了。 */
            round: rec.round != null ? rec.round : runtime.round,
            at: rec.at ? String(rec.at) : new Date().toISOString(),
          }].slice(-50)
          restored.push(key)
        }
      }
    }
  } catch { /* 读文档失败不影响「从名单里移除」这一步 */ }
  /* 清掉还没被消费的清除建议——否则任务模型会被告知「这些不要重复提出」。 */
  let adviceCleared = false
  if (typeof runtime.pendingGateAdvice === 'string' && runtime.pendingGateAdvice.startsWith('人工已直接清除')) {
    runtime.pendingGateAdvice = ''
    adviceCleared = true
  }
  if (typeof engine.persist === 'function') await engine.persist(entry)
  try {
    if (typeof engine.logEventFor === 'function') {
      engine.logEventFor(entry.id, 'human-items-restore', { restored: restored.length, missing: missing.length, keys: gone.slice(0, 50) })
    }
  } catch { /* 日志失败不影响主流程 */ }
  return { ok: true, restored, missing, adviceCleared, remaining: (Array.isArray(runtime.dismissedBlocks) ? runtime.dismissedBlocks.length : 0) }
}

/**
 * POST /project/human-todo/resolve（body: id, action, note）。docs/19 T-81。
 *
 * action = 'clear'：只清等待，不派发，不改运行状态（engine.resumeEntry）。
 * action = 'continue'：清等待并恢复派发（engine.runControl resume）；note 不为空时随下一轮带给任务模型。
 * 与 resolveHumanItem 的区别：这里处理的是「整个任务停下等人」的人工待办，不是逐条事项。
 */
export async function resolveHumanTodo(engine, entry, body, { sessionLive = () => true } = {}) {
  const runtime = engine.runtimeOf(entry)
  /* v0.4.132（用户反馈「点『已处理，继续』没反应」）：无论成功还是被拒都留一条
   * human-todo-resolve 事件。旧实现只在成功时由 runControl 间接落日志，
   * 「没在等人」「会话不在线」「恢复失败」三种拒绝完全不留痕——用户点了没反应，
   * 日志里也查不到，无法判断请求到底有没有到后端。 */
  const trace = (data) => {
    try {
      if (engine && typeof engine.logEventFor === 'function') engine.logEventFor(entry.id, 'human-todo-resolve', data)
    } catch { /* 日志失败绝不影响主流程 */ }
  }
  if (!runtime) {
    trace({ ok: false, error: 'runtime-not-found', action: String(body?.action || '') })
    return { ok: false, error: 'runtime not found' }
  }
  const action = String(body?.action || '')
  if (runtime.phase !== 'waiting_human' && runtime.phase !== 'failed') {
    trace({ action, ok: false, error: 'not-waiting', phase: String(runtime.phase || ''), runStatus: String(runtime.runStatus || '') })
    return { ok: false, error: '这个任务现在没有在等人（可能已经处理过）' }
  }
  if (action === 'clear') {
    const r = await engine.resumeEntry(entry.id)
    trace({ action, ok: Boolean(r && r.ok), phase: String((r && r.phase) || '') })
    return r && r.ok ? { ok: true, action, phase: r.phase, runStatus: r.runStatus } : { ok: false, error: String((r && r.reason) || '清除失败') }
  }
  if (action !== 'continue') {
    trace({ action, ok: false, error: 'bad-action' })
    return { ok: false, error: 'action 只能是 continue 或 clear' }
  }
  if (!runtime.sessionId || !sessionLive(entry, runtime)) {
    trace({ action, ok: false, error: 'session-not-live', sessionId: String(runtime.sessionId || '') })
    return { ok: false, error: '这个任务的会话不在线，只能清除' }
  }
  const note = String(body?.note || '').trim().slice(0, 300)
  if (note && typeof engine.setGateAdvice === 'function') {
    const head = String((runtime.humanRequest && runtime.humanRequest.text) || '').slice(0, 100)
    engine.setGateAdvice(entry, { tool: '人工处理' }, `人工已处理：${head}；说明：${note}。继续推进。`, { scene: 'human-resolved' })
  }
  const rr = await engine.runControl(entry.id, 'resume')
  trace({ action, ok: Boolean(rr && rr.ok), note: note ? 1 : 0, error: rr && rr.ok ? '' : String((rr && rr.reason) || '') })
  return rr && rr.ok ? { ok: true, action, resumed: true, dispatched: rr.dispatched || null } : { ok: false, error: String((rr && rr.reason) || '恢复失败') }
}
