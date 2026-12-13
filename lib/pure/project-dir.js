/**
 * pure/project-dir.js — 项目目录比对（零依赖纯函数）。
 *
 * 「同一项目」只认目录完全相同：子目录、父目录都不算。每个项目目录只看得到、只绑定在这个目录下创建的任务。
 * Windows 路径大小写不敏感、分隔符混用，比较前统一成小写正斜杠并去掉末尾斜杠。
 */

export function normDir(p) {
  return String(p || '').trim().replace(/[\\/]+/g, '/').replace(/\/+$/, '').toLowerCase()
}

export function sameDir(a, b) {
  const x = normDir(a)
  return Boolean(x) && x === normDir(b)
}

/**
 * 按会话目录在宿主的工作区清单里挑工作区。只认目录完全相同。
 * 返回三种之一：
 *   { workspaceId }        找到了
 *   { needWorkspace: true } 清单读到了，但里面没有这个目录
 *   { unknown: true }       清单读不到（宿主没有这个服务或返回的不是数组）
 */
export function pickWorkspace(list, cwd) {
  if (!Array.isArray(list)) return { unknown: true }
  const hit = list.find((w) => w && w.id && sameDir(w.path, cwd))
  return hit ? { workspaceId: String(hit.id) } : { needWorkspace: true }
}
