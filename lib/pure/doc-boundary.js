/**
 * doc-boundary.js — 业务文档路径的硬边界（v0.4.127，P0-3）。
 *
 * 背景（2026-12-02 独立审计，已逐条对源码复核属实）：
 * 文档路径此前只做到「项目目录外 → 打一条 warning」，没有任何硬边界。
 * 而 progressPath 的正文每轮都会被 readDoc 读进模型上下文。于是任何能写
 * documents.progressPath 的入口（未绑定会话、面板误填、配置手改）都可以把它
 * 指到 `~/.dsh/state/dsh-task-pilot/secrets.json` 或 `~/.ssh/id_rsa`，
 * 下一轮凭据内容就直接进上下文。
 *
 * 这里只回答一个问题：这个绝对路径是否落在**凭据区**里。与项目目录的包含关系
 * 由 config.js 的 allowAbsoluteDocOutsideProject 决定（那是产品策略，不是安全边界），
 * 两者分开，避免把「用户有意跨仓引用文档」和「读到密钥」混为一谈。
 *
 * 纯函数、无 IO。
 */
import os from 'node:os'
import path from 'node:path'
import { normPathLow, isInside } from './path-norm.js'

/**
 * 凭据区清单。projectDir 自己落在其中时整项豁免——用户明确选择在该目录里工作时，
 * 把项目文档当越界处理没有意义（也避免把自托管 stateDir 的部署方式判死）。
 */
export function forbiddenZones({ stateDir = '', secretsFile = '', projectDir = '', home = os.homedir() } = {}) {
  const h = path.resolve(String(home || os.homedir()))
  const zones = []
  const push = (p, label) => {
    const t = String(p || '').trim()
    if (!t) return
    zones.push({ low: normPathLow(path.resolve(t)), label })
  }
  push(stateDir, '插件状态目录（含 secrets.json）')
  push(secretsFile, '凭据文件')
  push(path.join(h, '.dsh', 'state'), 'DSH 状态目录（各插件凭据与运行数据）')
  push(path.join(h, '.ssh'), 'SSH 私钥目录')
  push(path.join(h, '.aws'), '云凭据目录')
  const proj = normPathLow(path.resolve(String(projectDir || '.')))
  return zones.filter((z) => z.low && !isInside(proj, [z.low]))
}

/**
 * 命中则返回人类可读的原因（用于报错），未命中返回 ''。
 * 判定一律走 normPathLow，`..` 会被解析，`C:\x\..\..\secrets.json` 逃不掉。
 */
export function forbiddenDocReason(absPath, opts = {}) {
  const low = normPathLow(path.resolve(String(absPath || '')))
  if (!low) return ''
  const zones = forbiddenZones(opts)
  for (const z of zones) {
    if (low === z.low || isInside(low, [z.low])) return z.label
  }
  return ''
}
