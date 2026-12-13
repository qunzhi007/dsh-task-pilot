/**
 * path-norm.js — 路径归一化的唯一口径（2026-12-01 独立审计统一）。
 *
 * 背景：autogate.js 的 normPathLow（解析 `.`/`..`、小写）与 host-workspaces.js 的
 * normLow（只去尾斜杠、小写、不解析 `..`）口径不一致。前者用于信任/项目内前缀判定，
 * 后者用于「宿主工作区清单里哪些属于本任务」。当 projectDir 或工作区路径含 `..` 时，
 * 两边结论可能不同——一处判为信任、另一处判为越界，边界出现裂缝。
 *
 * 统一到本模块：所有参与前缀比较/归属判定的路径都必须先过 normPathLow。
 * 纯函数、无 IO、无 Node 依赖（不 resolve 到真实文件系统，只做字符串归一）。
 */

/**
 * 路径归一：反斜杠转正斜杠、去空段与 `.`、解析 `..`（能弹则弹、不能则保留）、小写。
 * 形如 `C:\trusted\..\outside\evil.ps1` → `c:/outside/evil.ps1`，
 * 前缀比较 `startsWith('c:/trusted/')` 就不再误命中。
 */
export function normPathLow(p) {
  const segs = []
  for (const seg of String(p || '').replace(/\\/g, '/').split('/')) {
    if (!seg || seg === '.') continue
    if (seg === '..') { if (segs.length) segs.pop(); else segs.push('..') }
    else segs.push(seg)
  }
  return segs.join('/').toLowerCase()
}

/** 归一后的路径 low 是否落在任一目录之内或恰为其本身（前缀按分隔符边界）。 */
export function isInside(lowPath, lowDirs) {
  return (Array.isArray(lowDirs) ? lowDirs : [])
    .filter(Boolean)
    .some((d) => lowPath === d || lowPath.startsWith(d + '/'))
}
