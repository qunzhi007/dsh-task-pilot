/**
 * host-workspaces.js（v0.4.116，用户 2026-11-24 需求①）：读宿主 DSH 的工作区清单，
 * 把宿主已登记的工作区目录并入 autogate 的信任目录（trustedDirs）。
 *
 * 背景：用户昨天以为"插件设白名单后把宿主 DSH 工作区也加进白名单"已经做成，
 * 实测仓库里没有任何实现（只有 host.js 用 workspaceRegistry 解析 workspaceId 建会话）。
 * 宿主清单是 <DSH_HOME>/storages/workspace.json（unit.workspace.version=2，
 * tables.workspaces[id].path），本机实测 9 个工作区；D:\projects\my-app 不在清单里，
 * 仍需在面板「额外信任目录」显式声明——本模块只读清单，不写宿主文件。
 *
 * 设计约束：
 *  - 纯 fs 只读：清单不存在/坏 JSON/字段缺失 → 返回空数组，绝不抛异常影响代答主链；
 *  - 归一化口径与 autogate.js isInsideTrusted / config.js trustedDirs 一致（正斜杠、去尾斜杠）；
 *  - 全局白名单之外的额外信任目录可以被它覆盖，但不会覆盖用户显式声明：由调用方合并去重。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
/* 2026-12-01：路径归一统一到 pure/path-norm.js——与 autogate 的信任判定同口径，
 * 消除「一处解析 ..、另一处不解析」造成的信任边界裂缝。 */
import { normPathLow, isInside } from './pure/path-norm.js'

export const DSH_WORKSPACE_FILE = path.join(os.homedir(), '.dsh', 'storages', 'workspace.json')

/** 读宿主工作区清单，返回绝对路径数组（去重、只保留存在的目录）。 */
export function readHostWorkspaceDirs(file = DSH_WORKSPACE_FILE) {
  try {
    const raw = JSON.parse(fs.readFileSync(String(file || DSH_WORKSPACE_FILE), 'utf8'))
    const table = raw && raw.tables && raw.tables.workspaces
    if (!table || typeof table !== 'object') return []
    const out = []
    for (const w of Object.values(table)) {
      const p = w && (w.path || w.dir || w.cwd)
      if (typeof p !== 'string' || !p.trim()) continue
      let abs = ''
      try { abs = path.resolve(p.trim()) } catch { continue }
      try {
        if (!fs.statSync(abs).isDirectory()) continue
      } catch { continue }
      if (!out.includes(abs)) out.push(abs)
    }
    return out
  } catch {
    return []
  }
}

/**
 * 生效信任目录 = 面板/配置显式声明 + （开关打开时）**本任务自己那个**宿主工作区。
 * 供 autogate 规则层、复审/纠偏/汇总的 read 工具根目录、项目回收站等统一使用，
 * 避免各消费点各自读清单造成口径分裂。纯函数式：不改传入的 cfg，也不写盘。
 *
 * 2026-12-01（负责人：「每个插件任务都会自动把其他会话的插件的信任目录也一并加进来？
 * 这样乱套了，只能本会话的白名单信任目录可以加进去，还有本会话的工作区」）：
 * 原实现把宿主清单里的**全部**工作区并入，与任务属于哪个项目无关——
 * 某项目的任务会拿到 BoBo、legacy-app、插件目录、甚至 testpm 夹具目录的全权，
 * 一个任务的删除/改写可以越过自己的项目边界，与「一个任务只管一个项目」的设计相悖。
 * 现在只并入与本条目 projectDir 相等或在其之下的那一个（projectDir 本身已由
 * evaluateRules 视为项目内，所以这通常是冗余项；它的价值仅在 read 工具根目录口径统一）。
 * 其他项目的工作区一律不并入，要信任它们必须在面板「额外信任目录」里显式声明。
 *
 * @param {object} cfg 条目 autogate 配置
 * @param {string[]|null} existing 已知的显式声明（调用方已算好时传入，省一次读取）
 * @param {string} projectDir 本条目的项目目录；缺省时不并入任何宿主工作区（保守）
 */
export function effectiveTrustedDirs(cfg, existing = null, projectDir = '') {
  const manual = Array.isArray(existing)
    ? existing
    : (Array.isArray(cfg?.trustedDirs) ? cfg.trustedDirs : [])
  if (cfg?.includeHostWorkspaces !== true) return manual
  const own = normPathLow(projectDir)
  if (!own) return manual
  /* 2026-12-01：与 autogate 同口径——路径先解析 `..` 再判归属。
   * 此前 normLow 不解析 `..`，`E:\proj\..\other` 归一后仍以 `e:/proj` 打头，
   * 会把 other 误当成 proj 自己的宿主工作区并入信任。 */
  const mine = readHostWorkspaceDirs().filter((d) => isInside(normPathLow(d), [own]))
  return [...new Set([...manual, ...mine])]
}
