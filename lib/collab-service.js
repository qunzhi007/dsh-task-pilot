/**
 * v0.4.19p（结构整理，不挡功能）：协同「文档层」逻辑从 engine.js 抽出。
 *
 * 背景：engine.js 已超 1900 行，协同文档读写占 ~260 行，与运行态调度（inject/guard/registry）
 * 耦合低——只依赖一组稳定服务闭包。抽出后 engine 主文件回到「调度与状态机」本位；
 * dispatchPeer / handoffToPeer / collabStatus 因深度依赖运行态调度仍留在 engine.js。
 *
 * 设计：工厂 + 服务闭包（resolved / readDoc / persist / logEvent / clock / iso / log / teamNameOf /
 * peerOf / persistNow）。**所有函数签名与行为与抽取前逐字节一致**，engine 解构后原调用点不变；
 * preflight 全部既有断言（含 4.18 协同全链路）继续锁死行为。
 */
import fs from 'node:fs'
import {
  readDoc, tailLines, parseCollabLines, acquireCollabLock, releaseCollabLock, syncCollabDoc,
  parseCollabDigest, parseCollabSections, migrateCollabDoc, maxCollabSeq,
  acquireCollabClusterLock, releaseCollabClusterLock,
} from './progress.js'
import { buildCollab, buildCollabReadHint } from './prompt.js'
import { localIsoOf } from './pure/collab-lines.js'
import { carryPendingCollab, pendingBatchOf } from './pure/collab-pending.js'

export function createCollabService({
  resolved, readDoc, persist, logEvent, clock, iso, log = () => {},
  teamNameOf, peerOf, stateDir = '',
}) {
  /**
   * 2026-12-01：托管协同文档（docPath='__auto__'）双向同步。
   * 托管文档现在位于各项目目录内（<projectDir>/协同.md），每项目一份；本方写完后把整份内容
   * 复制到每个协同项目的那份，保证任务模型只读自己项目内文档也能看到对端内容。
   * 只对托管文档生效——显式 docPath 是用户自己指定的，不覆盖（既有协同测试全部走显式路径）。
   */
  function managedPeerDocPaths(entry) {
    const r = resolved(entry)
    if (!r.ok || r.config.collab?.enabled !== true || r.documents.collabManaged !== true) return []
    const paths = new Set([r.documents.collabPath].filter(Boolean))
    for (const peer of (peerOf(entry).entries || [])) {
      try {
        const pr = resolved(peer)
        if (pr.ok && pr.documents.collabManaged === true && pr.documents.collabPath) paths.add(pr.documents.collabPath)
      } catch {}
    }
    return [...paths]
  }

  /** 集群已用最大编号（所有协同文档取 max），避免两份文档各自编号撞号。 */
  function maxSeqAcross(paths) {
    let max = 0
    for (const p of paths) {
      try {
        const f = readDoc(p)
        if (f.exists) max = Math.max(max, maxCollabSeq(f.content || ''))
      } catch {}
    }
    return max
  }

  /** 把本方文档整份内容复制到各协同项目那份（逐把锁、非嵌套，避免死锁；不碰对端 runtime）。 */
  function broadcastDoc(entry, sourcePath, paths) {
    let content = ''
    try { content = fs.readFileSync(sourcePath, 'utf8') } catch { return 0 }
    let copied = 0
    for (const p of paths) {
      if (p === sourcePath) continue
      const lock = acquireCollabLock(p, entry.id, { now: clock })
      if (!lock.ok) { logEvent(entry, 'collab-peer-lock-busy', { peerDoc: p, owner: lock.owner }); continue }
      try {
        let cur = ''
        try { cur = fs.readFileSync(p, 'utf8') } catch {}
        if (cur !== content) {
          fs.writeFileSync(p, content, 'utf8')
          copied++
        }
      } catch (e) {
        logEvent(entry, 'collab-peer-copy-failed', { peerDoc: p, reason: String(e && e.message || e) })
      } finally {
        releaseCollabLock(p, entry.id)
      }
    }
    return copied
  }
  /**
   * 注入正文里的协同段：未启用 → ''。
   * v0.4.13：多对端——注入正文里列出全部对端（名 + id），老的单值配置行为不变。
   */
  function collabOf(entry, runtime) {
    const r = resolved(entry)
    if (!r.ok) return ''
    const c = r.config.collab || {}
    if (c.enabled !== true || !c.docPath) return ''
    const peerInfo = peerOf(entry)
    const peers = peerInfo.entries.map(p => ({ name: p.displayName || p.id, entryId: p.id }))
    const full = readDoc(r.documents.collabPath || '')
    const lines = Number(c.tailLines || 40)
    const teamName = teamNameOf(entry, runtime)
    // v0.4.13 按需求分派：按「提出方」把未完成编号分成「要我处理 / 我方等待 / 未知来源」，
    // 让我处理的那几条置顶，减少无关读取代价（纯注入层，不改协同文档本身）。
    const digest = full.exists
      ? parseCollabDigest(full.content, {
          teamName,
          peers: peerInfo.names,
          requestMarker: c.requestMarker,
          doneMarker: c.doneMarker,
          // digest 用全文解析：展示用的原文摘要才按 tailLines 截断。
          // 若这里也只看末尾 N 行，靠前的未完成编号会被漏掉（4.18 有断言锁死）。
          limit: Number.MAX_SAFE_INTEGER,
        })
      : null
    return buildCollab({
      mode: c.mode,
      docPath: r.documents.collabPath || c.docPath,
      peers,
      tokenHold: runtime.collabToken === true,
      teamName,
      requestMarker: c.requestMarker,
      doneMarker: c.doneMarker,
      digest,
      tail: full.exists ? tailLines(full.content, lines) : [],
    })
  }

  /** 本轮是否需要「协同阅读指示」：上一轮结束扫描发现协同文档有更新。 */
  function collabReadHintOf(entry, runtime) {
    const r = resolved(entry)
    if (!r.ok || r.config.collab?.enabled !== true) return ''
    if (runtime.collabPendingRead !== true) return ''
    return buildCollabReadHint({
      docPath: r.documents.collabPath || r.config.collab.docPath,
      doneMarker: r.config.collab.doneMarker,
    })
  }

  /**
   * v0.4.12 插件独占写协同文档：把实施记录增量里的【协同】行搬到协同文档末尾。
   * 同一时刻只允许一方写（文件锁）；串行模式额外受令牌约束。
   * 在每轮 turn/end 处理完进度增量后调用；返回统计供日志与界面回显。
   */
  async function syncCollabFromProgress(entry, runtime, delta) {
    const r = resolved(entry)
    if (!r.ok) return { skipped: true, reason: '配置无效' }
    const c = r.config.collab || {}
    if (c.enabled !== true || !r.documents.collabPath) return { skipped: true, reason: '未启用协同' }
    // 串行模式下只有持令牌方写，天然互斥；并行模式靠文件锁。
    if (c.mode === 'serial' && runtime.collabToken !== true) {
      return { skipped: true, reason: '串行协同：本方未持令牌，不写协同文档' }
    }
    const parsed = parseCollabLines(delta, { requestMarker: c.requestMarker, doneMarker: c.doneMarker })
    /* 2026-12-01（独立审计 BUG-4）：合并上一轮因集群锁忙而暂存的协同标记——
     * 进度水位推进后，那些【协同】行不会再次出现在 delta 里，不暂存就永久丢失。 */
    /* v0.4.129（P1-6 正确性）：暂存批的合并/过期/上限收敛到 pure/collab-pending.js。
     * 原实现把「本轮解析结果（已含历史批次）」整批 append 回去，锁长期抢不到时数组里
     * 会叠出互相包含的 N 份副本，写盘量随失败轮数增长；且没有过期，恢复后回放旧标记。 */
    const pending = Array.isArray(runtime.pendingCollab) ? runtime.pendingCollab : []
    const carried = pending.length ? carryPendingCollab(pending, parsed, { now: clock() }) : { merged: 0, expired: 0, dropped: 0 }
    if (carried.merged) {
      log(`[collab] ${entry.id} 合并 ${carried.merged} 条暂存的协同标记（上轮锁忙未写）`)
    }
    if (carried.expired || carried.dropped) {
      log(`[collab] ${entry.id} 丢弃过期 ${carried.expired} 批、超限 ${carried.dropped} 批暂存标记`)
    }
    if (!parsed.requests.length && !parsed.dones.length) {
      // 暂存全过期时顺手清掉，免得每轮都重新判一遍过期、状态文件里也一直留着垃圾。
      if (pending.length && (carried.expired || carried.dropped)) { runtime.pendingCollab = []; await persist(entry) }
      return { skipped: true, reason: '本轮无【协同】标记' }
    }

    // v0.4.13 防误标：完成标记是「按编号」的全局语义。
    // 若本方标了别人提出的编号（转述/误抄），会把对端的条目一起标成完成 → 对端以为做完了。
    // 放行「本方提出」「本方是串行持令牌方」，以及并行模式下「提出方是环上的对端」（T-94，docs/46：处理方也能关）；其余拦下并留提示。
    const teamName = teamNameOf(entry, runtime)
    let blockedDones = []
    if (parsed.dones.length) {
      const docFull = readDoc(r.documents.collabPath)
      const owners = seqOwnersOf(docFull.exists ? docFull.content : '')
      const isSerialHolder = c.mode === 'serial' && runtime.collabToken === true
      const ringPeerNames = c.mode === 'serial' ? [] : peerOf(entry).entries.map(p => teamNameOf(p))
      const keep = []
      for (const d of parsed.dones) {
        if (d.seq == null) { blockedDones.push({ ...d, reason: '未指明编号' }); continue }
        const owner = owners.get(Number(d.seq)) || ''
        if (!owner) { blockedDones.push({ ...d, reason: `编号 #${d.seq} 不存在` }); continue }
        // 提出方是本方、本方是串行持令牌者（有权代为确认对端的条目），或并行模式下提出方是环上的对端，才放行
        if (sameTeamLoose(owner, teamName) || isSerialHolder || ringPeerNames.some(n => sameTeamLoose(owner, n))) { keep.push(d); continue }
        blockedDones.push({ ...d, reason: `#${d.seq} 属于「${owner}」，不能由「${teamName}」标完成` })
      }
      parsed.dones = keep
    }
    if (!parsed.requests.length && !parsed.dones.length) {
      runtime.lastNote = `协同完成标记被拦下：${blockedDones.map(x => x.reason).join('；')}`
      logEvent(entry, 'collab-done-blocked', { blocked: blockedDones.map(x => ({ seq: x.seq, reason: x.reason })) })
      await persist(entry)
      return { skipped: true, reason: '完成标记被拦下', blocked: blockedDones }
    }

    /* 2026-12-01：托管文档每项目一份，**整个「取号→写→广播」必须用集群锁串行化**。
     * 独立审计 + 并发实测确认：只用 per-doc 锁时，A/B 同时写会各自取到 #1、再互相整份覆盖，
     * 终态丢失一方内容（BUG-1/BUG-2）。集群锁按 [self + 所有 peer 的 id] 派生，
     * 保证同一协同集群的所有项目拿到同一把锁。
     *
     * 显式 docPath 的协同（同项目多条目）Set 去重后集群只有一份，退化为原有的 per-doc 语义。 */
    const clusterIds = [entry.id, ...peerOf(entry).ids]
    /* 并发写串行化：集群锁忙时**有界等待重试**，而不是直接丢弃本轮协同标记（BUG-3）。
     * 正常并发写入是毫秒级，1 秒内基本都能拿到；超时才按「本轮不写、留待下轮」处理。 */
    let clusterLock = { ok: true }
    if (stateDir) {
      const deadline = Date.now() + 1000
      clusterLock = acquireCollabClusterLock(stateDir, clusterIds, entry.id, { now: clock })
      while (!clusterLock.ok && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25))
        clusterLock = acquireCollabClusterLock(stateDir, clusterIds, entry.id, { now: clock })
      }
    }
    if (!clusterLock.ok) {
      /* BUG-4 / v0.4.129：锁拿不到就把本批协同标记持久化到 runtime.pendingCollab，
       * 下一轮合并进 delta 再写（水位推进后这些标记不会再出现，不暂存就永久丢失）。
       * 只保留**一批**：parsed 里已经含了历史暂存，再整批 append 会叠出互相包含的副本。 */
      runtime.pendingCollab = [pendingBatchOf(parsed, { now: clock(), previous: pending })]
      runtime.lastNote = `协同集群锁被占用（等待 1 秒仍未拿到，本轮标记已暂存下轮补写）：${clusterLock.reason}`
      logEvent(entry, 'collab-lock-busy', { owner: clusterLock.owner, scope: 'cluster', deferred: true })
      await persist(entry)
      return { ok: false, reason: clusterLock.reason, owner: clusterLock.owner, deferred: true }
    }
    let out
    try {
      /* 锁内计算：peer 文档路径 + 跨全部文档的最大编号。必须在集群锁内，否则读到的是旧值。 */
      const peerPaths = managedPeerDocPaths(entry)
      const clusterMax = peerPaths.length > 1 ? maxSeqAcross(peerPaths) : 0

      const docLock = acquireCollabLock(r.documents.collabPath, entry.id, { now: clock })
      if (!docLock.ok) {
        // 与集群锁忙同理：per-doc 锁失败也暂存，避免标记丢失（同样只留一批）
        runtime.pendingCollab = [pendingBatchOf(parsed, { now: clock(), previous: pending })]
        runtime.lastNote = `协同写锁被占用（本轮标记已暂存下轮补写）：${docLock.reason}`
        logEvent(entry, 'collab-lock-busy', { owner: docLock.owner, deferred: true })
        await persist(entry)
        return { ok: false, reason: docLock.reason, owner: docLock.owner, deferred: true }
      }
      try {
        out = syncCollabDoc(r.documents.collabPath, {
          teamName,
          requests: parsed.requests,
          dones: parsed.dones,
          startSeq: Math.max(Number(runtime.collabSeq || 0) + 1, clusterMax + 1),
          now: () => localIsoOf(clock()), // T-93：协同文档给人看，按本机时间写
        })
      } finally {
        releaseCollabLock(r.documents.collabPath, entry.id)
      }
      if (out.ok) {
        // v0.4.13：编号有两层约束
        //   ① syncCollabDoc 内部已取 max(文档已有最大编号, startSeq) 作为实际起始编号；
        //   ② runtime.collabSeq 的语义是「已经用到的最大编号」，不是 nextSeq。
        const added = Number(out.added || 0)
        const begin = Number(out.startSeq || 0)
        if (added > 0 && begin > 0) runtime.collabSeq = begin + added - 1
        runtime.collabLastSyncAt = iso(clock)
        const newHash = readDoc(r.documents.collabPath).hash
        runtime.collabDocHash = newHash
        // 本方这次是「自己写的」，内容已知，推进本方扫描游标，
        // 避免本方结束扫描把自己的写入误判成「对端更新」而给自己发阅读指示。
        runtime.collabLastScanHash = newHash
        await persist(entry)
        /* 2026-12-01：托管文档写完后，把整份内容同步到各协同项目那份——
         * 仍在集群锁内，保证广播的源是本方刚写的内容、且对端不会同时改。
         * 不碰对端 runtime（让对端 scanCollabAtTurnEnd 自己检测 hash 变化置 collabPendingRead）。 */
        if (peerPaths.length > 1 && (Number(out.added) > 0 || Number(out.closed) > 0)) {
          const copied = broadcastDoc(entry, r.documents.collabPath, peerPaths)
          if (copied > 0) logEvent(entry, 'collab-broadcast', { peers: copied, added: out.added, closed: out.closed })
        }
        /* 写入成功：清空暂存（含本轮合并进来的历史标记），避免下轮重复写。 */
        if (pending.length) runtime.pendingCollab = []
        logEvent(entry, 'collab-synced', { added: out.added, closed: out.closed, bytes: out.bytes })
        log(`[collab] ${entry.id} 协同同步：新增 ${out.added} 条、完成 ${out.closed} 条`)
      }
    } finally {
      if (stateDir) releaseCollabClusterLock(stateDir, clusterIds, entry.id)
    }
    if (blockedDones.length) logEvent(entry, 'collab-done-blocked', { blocked: blockedDones.map(x => ({ seq: x.seq, reason: x.reason })) }) // T-93：同一轮还有别的协同内容时也留痕
    return out
  }

  /**
   * v0.4.14：把协同文档里的旧式单行需求迁移成「需求小节 + 状态标题」。
   * 走写锁，避免与并行的写入打架；迁移不改任何已有信息，只改呈现结构。
   */
  function migrateCollab(collabDocPath) {
    const lock = acquireCollabLock(collabDocPath, 'migrate', { now: clock })
    if (!lock.ok) return { ok: false, migrated: 0, skipped: 0, changed: false, reason: lock.reason }
    try {
      return migrateCollabDoc(collabDocPath)
    } finally {
      releaseCollabLock(collabDocPath, 'migrate')
    }
  }

  /** 每次「开始」只读建立协同文档基线（历史内容不当作本轮更新）。 */
  function baselineCollabDoc(entry, runtime) {
    const r = resolved(entry)
    if (!r.ok || r.config.collab?.enabled !== true || !r.documents.collabPath) return null
    const full = readDoc(r.documents.collabPath)
    runtime.collabDocHash = full.hash
    runtime.collabDocBaselineAt = iso(clock)
    runtime.collabLastScanHash = full.hash
    runtime.collabPendingRead = false
    runtime.collabPendingReadAt = ''
    return full.hash
  }

  /**
   * 任务结束（一轮 turn/end 处理完毕 / DONE / 收尾）先扫描一次协同文档是否更新。
   * 若相对上次扫描有变化 → 置 collabPendingRead=true，下一次固定指令末尾补「阅读协同条款」指示。
   */
  async function scanCollabAtTurnEnd(entry, runtime) {
    const r = resolved(entry)
    if (!r.ok || r.config.collab?.enabled !== true || !r.documents.collabPath) return null
    const cur = readDoc(r.documents.collabPath)
    const changed = cur.hash !== String(runtime.collabLastScanHash || runtime.collabDocHash || '')
    if (changed) {
      runtime.collabPendingRead = true
      runtime.collabPendingReadAt = iso(clock)
      logEvent(entry, 'collab-updated', { hash: cur.hash })
    }
    runtime.collabLastScanHash = cur.hash
    await persist(entry)
    return { changed, hash: cur.hash }
  }

  return {
    collabOf, collabReadHintOf, syncCollabFromProgress, migrateCollab,
    baselineCollabDoc, scanCollabAtTurnEnd,
  }
}

/**
 * v0.4.13：从协同文档解析「编号 → 提出方」映射（防误标用）。
 * 只认插件自己写出的固定格式：`- [协同 #N] 提出方：<团队>｜...`
 * 同一编号多行时取**首次出现**的提出方（后续重复搬运不改归属）。
 */
function seqOwnersOf(content) {
  const map = new Map()
  // v0.4.14：用分段解析（兼容旧单行格式），拿到「编号 → 提出方」。
  try {
    const parsed = parseCollabSections(content)
    for (const s of parsed.sections) {
      if (!map.has(s.seq)) map.set(s.seq, String(s.proposer || '').trim())
    }
  } catch {}
  if (map.size) return map
  // 兜底：旧单行格式
  for (const raw of String(content || '').split('\n')) {
    const m = String(raw || '').match(/^\s*[-*]\s*\[协同\s*#(\d+)\]\s*提出方\s*[：:]\s*([^｜|]+?)\s*[｜|]/)
    if (!m) continue
    const seq = Number(m[1])
    if (!map.has(seq)) map.set(seq, String(m[2] || '').trim())
  }
  return map
}

/**
 * v0.4.13：团队名比较（容错）。
 * 与 progress.sameTeam 同构但独立实现，避免 engine 依赖 progress 的内部工具函数。
 * 去空白后完全相同，或一方包含另一方，视为同一团队（容忍改名留下的前后缀差异）。
 */
function sameTeamLoose(a, b) {
  const x = String(a || '').replace(/\s+/g, '')
  const y = String(b || '').replace(/\s+/g, '')
  if (!x || !y) return false
  if (x === y) return true
  return x.includes(y) || y.includes(x)
}
