/**
 * block-policy.js — 阻塞点处置策略纯函数（docs/19 T-64，v0.4.97）。
 *
 * 意图（为什么这个行为重要）：
 *  「## 阻塞点」旧语义是「唯一待办需人工 → 整条任务链暂停」。但计划里常有
 *  不依赖被卡任务的工作：被卡的那一件停下等裁决就够了，整条链一起停会把
 *  还能干的活也冻住（014 实测：等一个裁决，几百轮只读元记录）。
 *  与 v0.4.19z-9 的「人工请求 ≠ 必须停」同构：只有「下一步就是等」时才暂停。
 *
 * 纯函数：不读文件、不发通知、不碰 runtime——入参显式、返回值可断言，
 * 行为策略全部集中在这里，engine 只做执行。
 */

/** 等待类措辞：等人工/等待 X/等拍板/等反馈/等回复/等提供/阻塞/暂停——
 * 这些都意味着「下一步就是等」，没有可继续的非人工工作。
 * v0.4.97（T-64）：从 engine.js 请求人工分支原样搬来（单一来源，engine 改为调用本函数）。 */
export function isWaitingSuggestion(sug) {
  return /请求人工|等待|等[待人]|等[^待]{0,10}(拍板|反馈|回复|提供|凭据|审批)|阻塞|暂停/.test(String(sug || '').trim())
}

/**
 * 阻塞点处置决策（docs/19 T-64 要求 1）。全部入参来自 engine 的 signals 与 runtime：
 *   hasBlock         增量里出现未关闭的「## 阻塞点」（signals.hasBlock）
 *   blockKey         本轮阻塞点指纹（hashText(blockItems.join('\n'))）
 *   nextSuggestion   signals.nextSuggestion（进度文档「## 下一步建议」第一条实质行）
 *   decisionEnabled  配置 decision.enabled（自动裁决开关）
 *   decided          runtime.autoDecidedBlocks（已自动裁决过的 blockKey 列表）
 *   streak           runtime.autoDecideStreak（连续出现阻塞点的轮数）
 *   maxStreak        AUTO_DECIDE_MAX_STREAK（连续 N 轮改回暂停）
 *   openBlocks       runtime.openBlocks（未关闭阻塞点清单 [{key,text,round,at}]）
 *   maxOpen          openBlocks 上限（默认 5，到顶暂停）
 *   lastPause        runtime.blockPause（上次因阻塞点暂停时记下的签名）
 * 返回 { action, refused, signature?, suppressed? }：action ∈ 'none' | 'auto-decide' | 'continue' | 'pause'；
 * refused 仅在 pause 且因自动裁决被拒时带原因文案。
 *
 * v0.4.137（与 handoff 同源缺陷）：同一状态只停一次。
 * 这里原来还有一个只在「状态没变」时触发的暂停——本轮增量没有新阻塞点，而清单里
 * 还有未关闭的项、下一步又是等待类措辞，就每轮都停。人点「继续」既不改变清单也不
 * 改变下一步，于是下一轮同一条件再次命中，变成「继续→跑一轮→又停」的自锁
 * （034 就出现过 action=block-auto-pause、refused=连续 2 轮出现阻塞点）。
 * 现在把暂停签名（未关闭清单的键集合 + 暂停理由 + 本轮阻塞点键）记进 lastPause：
 * 签名与上次完全一致时按住不停，继续派发让任务去干不依赖它的活。清单里出现新键、
 * 理由变了、或本轮是另一个阻塞点，签名就变，该停照停——第一次停永远不被吞掉。
 * 只压制「状态型」暂停（refused 为空，或「剩下的任务都在等人工裁决」）。自动裁决的
 * 两条拒停（连续 N 轮 / 同一项重复出现）是防死循环的刹车，属于「有变化」，不受抑制。
 */
export function decideBlockAction({
  hasBlock, blockKey = '', nextSuggestion = '', decisionEnabled = false,
  decided = [], streak = 0, maxStreak = 2, openBlocks = [], maxOpen = 5, lastPause = null,
  currentBlockText = '',
} = {}) {
  const res = decideBlockActionRaw({
    hasBlock, blockKey, nextSuggestion, decisionEnabled, decided, streak, maxStreak, openBlocks, maxOpen, currentBlockText,
  })
  if (res.action !== 'pause') return res
  const signature = blockStateSignature(openBlocks, res.refused, hasBlock === true ? blockKey : '')
  const prev = lastPause && typeof lastPause === 'object' ? lastPause : null
  const statePause = !res.refused || res.refused === '剩下的任务都在等人工裁决'
  if (statePause && prev && String(prev.signature || '') === signature) {
    return { action: 'none', refused: '', signature, suppressed: res.refused || '阻塞点状态未变' }
  }
  return { ...res, signature }
}

/** 阻塞点暂停签名：未关闭清单的键集合 + 暂停理由 +（有新阻塞点时）它的键。
 *  任一项变了就是新状态，允许再停一次。 */
export function blockStateSignature(openBlocks, refused = '', blockKey = '') {
  const keys = (Array.isArray(openBlocks) ? openBlocks : [])
    .map(b => String((b && b.key) || ''))
    .filter(Boolean)
    .sort()
  return `${keys.join('|')}#${String(refused || '')}#${String(blockKey || '')}`
}

/** 不带「同一状态只停一次」抑制的原始决策，纯策略留在这一层，便于单测逐条断言。 */
function decideBlockActionRaw({
  hasBlock, blockKey = '', nextSuggestion = '', decisionEnabled = false,
  decided = [], streak = 0, maxStreak = 2, openBlocks = [], maxOpen = 5, currentBlockText = '',
} = {}) {
  const sug = String(nextSuggestion || '').trim()
  /* v0.4.147（017 用户 2026-12-06）：自动裁决必须覆盖「以前遗留、本轮增量里没再出现」的阻塞点。
   * 旧实现只认 hasBlock（= 本轮增量里出现阻塞点标题），于是设置里明明开着自动裁决、方向也选好了，
   * 历史阻塞点却永远进不了自动裁决分支，只能静静躺在「待人工」里等人逐条点——这正是
   * 「我设了自动裁决，为什么还要我裁决」的直接原因。
   * 现在：只要开着自动裁决，清单里所有还没裁过的项一次授权掉（同一句方向口径覆盖全部）。 */
  if (decisionEnabled === true) {
    /* 连续 N 轮都出现阻塞点是防死循环的刹车，优先于自动裁决（与旧语义一致）。 */
    if (hasBlock === true && Number(streak || 0) >= Number(maxStreak || 2)) {
      return { action: 'pause', refused: `连续 ${streak} 轮出现阻塞点` }
    }
    /* 本轮新出现的这一项（增量里写了标题）。它可能还没进 openBlocks（清单在轮末才重算），
     * 所以不能只靠 openBlocks 判断，否则「刚写下的阻塞点」会漏裁。 */
    const current = (hasBlock === true && blockKey && !(decided || []).includes(blockKey)) ? String(blockKey) : ''
    /* 历史遗留、还没裁过的项（v0.4.147 新增：这些项以前永远进不了自动裁决分支）。
     * 无名阻塞点（h: 正文哈希）的键会随「这一段正文变长」而改变——同一个卡点被重写一次就换了键，
     * 于是 autoDecidedBlocks 里那条旧键对不上它。这类「正文与本轮同一句」的项要排除，
     * 否则会把同一个卡点反复授权，防循环的「同一项再次出现就暂停」永远不触发。 */
    const curText = String(currentBlockText || '').trim()
    const curLine = curText ? curText.split('\n')[0] : ''
    const sameAsCurrent = (b) => Boolean(curLine) && String((b && b.text) || '').includes(curLine)
    const historical = (openBlocks || [])
      .filter(b => b && b.key && !(decided || []).includes(String(b.key))
        && String(b.key) !== current && !sameAsCurrent(b))
      .map(b => String(b.key))
    const targets = [...new Set([...(current ? [current] : []), ...historical])]
    if (targets.length) {
      return {
        action: 'auto-decide', refused: '',
        /* target = 本轮优先裁的那一项；targets = 这一次一并授权的全部。 */
        target: current || targets[0],
        targets,
      }
    }
    /* 没有可裁的项：本轮那一项已经裁过 → 按旧语义暂停（同一项重复出现是防循环刹车）。 */
    if (hasBlock === true && blockKey && (decided || []).includes(blockKey)) {
      return { action: 'pause', refused: '同一个阻塞点自动裁决后再次出现' }
    }
    /* 清单里的项都已授权过、本轮也没有新项 → 不需要人工，也不必因为「还有未关闭阻塞点」暂停。 */
    return { action: 'none', refused: '' }
  }
  // 没有新阻塞点：若清单里还有未关闭的（之前的轮留下），且下一步就是等 → 剩下的任务都在等人，暂停。
  if (hasBlock !== true) {
    if ((openBlocks || []).length > 0 && isWaitingSuggestion(sug)) {
      return { action: 'pause', refused: '剩下的任务都在等人工裁决' }
    }
    return { action: 'none', refused: '' }
  }
  // 没开自动裁决：下一步可继续（非等待措辞）且未关闭清单没满 → 只登记这一项，任务链继续。
  if (sug && !isWaitingSuggestion(sug) && (openBlocks || []).filter(b => b && b.key !== blockKey).length < Number(maxOpen || 5)) {
    return { action: 'continue', refused: '' }
  }
  // 其余（无下一步 / 下一步就是等 / 清单满）→ 暂停。
  return { action: 'pause', refused: '' }
}
