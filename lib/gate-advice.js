/**
 * gate-advice.js — 「为什么被拒 + 这类危险该怎么做」的分类指引（2026-12-01 负责人要求）。
 *
 * 背景：审批代答拒绝后本来就会把理由回流给任务模型（engine.setGateAdvice → host.steer，
 * 会话还在跑就插进下一步边界）。但旧的回流文案是**通用模板**——「不要原样重发，按上述意见
 * 调整方法后重试」。模型只知道「被拒了」，不知道该换成什么做法，常见结果是换一种写法继续试，
 * 或者干脆卡住空转。
 *
 * 2026-12-01 误删事故（`cmd /c "rmdir /s /q \"$d\""` 被解析成 `D:\` 根，删掉整个仓库含 .git）：
 * 实证 evaluateRules 判的是 dangerous（review 档），也就是**确实送复审模型了**，模型按
 * GATE_SYSTEM「工作区内临时目录可 allow」的口径放行。所以缺口不在档位，而在
 * ① 目标由变量拼出时没有确定性兜底；② 拒绝/放行口径没有告诉模型「正确做法是什么」。
 *
 * 本模块只做一件事：把规则命中的标签翻译成**一句可照做的替代做法**。
 * 纯函数、无 IO、无副作用，便于离线直测。
 *
 * 2026-12-01 独立审计补强：此前多类危险（自定义 deny 的 git push --force / shutdown、
 * antiwipe 的盘符/用户目录删除、重启、换运行时等）匹配不到任何规则 → 返回空串 →
 * 任务模型只拿到通用模板。现在覆盖全部内置标签 + 常见自定义 deny 关键词，
 * 并在末尾加兜底：任何危险命中都至少有可操作的做法，绝不空串。
 */

/* 顺序即优先级：一条命令可能同时命中多条（如递归删除 + 变量目标），取第一条即可。 */
export const DANGER_ADVICE = [
  {
    key: 'variable-target',
    /* 目标由变量/%变量% 拼出、运行前无法确定删的是什么（事故原命令的 block 标签是
     * 「递归删除且目标是变量（删什么无法确定）」，必须匹配这一条而非通用递归删除）。 */
    test: /变量目标|无法确定目标|删什么无法确定/,
    advice: '目标由变量拼出、运行前无法确定删的是什么 → 改用写死的绝对路径，或把目标移动到回收站。',
  },
  {
    key: 'git-discard',
    test: /丢弃全部未提交修改|删除未跟踪文件|自定义禁止规则[^\n]*git\s+(reset\s+--hard|clean\s+-f)/i,
    advice: '改用 git stash push -u 保存现场，或 git restore <具体文件>；禁止 git reset --hard / git clean -f。',
  },
  {
    key: 'force-push',
    test: /强推远端分支|自定义禁止规则[^\n]*git\s+push[^\n]*--force/i,
    advice: '改用普通 git push，或先推到新分支再合并；禁止 --force。',
  },
  {
    key: 'remote-exec',
    test: /下载并直接执行|远程代码执行|下载即执行|自定义禁止规则[^\n]*(curl\s*\|\s*sh|iwr\s*\|\s*iex|irm\s*\|\s*iex)/i,
    advice: '先把远程脚本下载成工作区内的文件，读一遍确认内容，再决定是否执行；不要把下载内容直接管进解释器。',
  },
  {
    key: 'package-publish',
    test: /发包\/撤包|强制撤包|自定义禁止规则[^\n]*(npm|pnpm|yarn)\s+(publish|unpublish)/i,
    advice: 'publish 是对外不可逆操作，任务内不要执行；确实要发版由人在面板单独授权。',
  },
  {
    key: 'db-drop',
    test: /删库|自定义禁止规则[^\n]*drop\s+(table|database|schema)/i,
    advice: '删除表/库不可逆，任务内禁止执行；需要清理数据先备份并由人确认。',
  },
  {
    key: 'disk-wipe',
    /* 盘符/系统目录/根目录删除、格式化、关机重启、卷加密、不可恢复删除等——一律禁止执行。
     * 这些不可能「移到回收站」（目标就是回收站或整个盘），必须明确禁止。 */
    test: /磁盘格式化|清盘|分区|启动配置|擦除磁盘|删卷影|卸载卷|卷级破坏|磁盘加密|不可恢复删除|清空系统回收站|磁盘\/存储池|删除整个盘符|删除用户目录或系统目录|删除根目录|删除当前盘的根目录|枚举整个盘符再删除|镜像覆盖整个盘符|关机\/重启|^重启$|^关机$|替换全局运行时|全开权限|创建链接|dd\s+裸|自定义禁止规则[^\n]*(shutdown|reboot|diskpart|vssadmin|cipher\s+\/w)/i,
    advice: '禁止执行：这类操作作用于整个盘/系统/全局运行时，可能造成不可恢复损失。确实需要做，由人在面板单独授权；任务改用不依赖它的做法。',
  },
  {
    key: 'registry-policy',
    test: /写注册表|改注册表|改执行策略|改系统文件属性|自定义禁止规则[^\n]*reg\s+(add|delete|import)/i,
    advice: '不要改注册表/执行策略/系统文件属性；这类设置由人来做，任务里改用不依赖它的做法。',
  },
  {
    key: 'recursive-delete',
    /* 递归删除类（含自定义 deny 关键词与 antiwipe 的删除变体）——目标是具体文件/目录时可移到回收站。 */
    test: /递归.*删除|递归强删|rm\s+-r|remove-item\s+\S*\s*-r|rmdir\s+\/s|rd\s+\/s|del\s+\/s|erase\b.*\/s|镜像复制会删除|递归删除目录|删除版本库|删除当前目录下的全部内容/i,
    advice: '要清理就用「移动到回收站」：Move-Item 到 <项目>/.trash，不要用 rm / rmdir / Remove-Item -Recurse；构建产物直接交给构建覆盖即可。',
  },
  {
    /* 兜底：所有**危险类**标签（内置 + antiwipe + 自定义禁止规则）都已由上面规则覆盖；
     * 这里再给一层保险——凡明确带「禁止/危险/删除/拒绝」语义的标签，即便措辞未来有变，
     * 也至少有一句可操作的做法。刻意不匹配「自定义允许规则：x」「无关标签」这类非危险输入，
     * 保留 dangerAdviceOf 对未知标签返回空串的既有契约（调用方沿用通用文案）。 */
    key: 'danger-fallback',
    test: /禁止|危险|拒绝|删除|删除库|禁用|不可恢复|破坏|擦除|强制|^rm\b|^del\b|^rd\b/i,
    advice: '该操作被安全规则禁止执行：不要换写法反复申请，改用不依赖它的做法；确实必须执行，就在进度文档写「【请求人工】」并说明理由。',
  },
]

/**
 * 从规则命中的标签里挑一条替代做法。
 * @param {string[]} hits evaluateRules 返回的 hits（标签数组）
 * @returns {string} 没匹配上返回空串（调用方沿用原通用文案）
 */
export function dangerAdviceOf(hits) {
  const list = Array.isArray(hits) ? hits.map((h) => String(h || '')) : []
  if (!list.length) return ''
  for (const rule of DANGER_ADVICE) {
    if (list.some((h) => rule.test.test(h))) return rule.advice
  }
  return ''
}

/**
 * 把分类指引接到原因后面（原因在前，做法在后，便于模型先看为什么).
 * @param {string} reason 复审判定/规则命中的原因
 * @param {string[]} hits 规则命中标签
 * @param {number} budget 整段上限（setGateAdvice 默认截 300 字，先留位置)
 */
export function withDangerAdvice(reason, hits, budget = 280) {
  const r = String(reason || '').trim()
  const tip = dangerAdviceOf(hits)
  if (!tip) return r
  const room = Math.max(0, budget - tip.length - 1)
  return `${r.slice(0, room)} ${tip}`.trim()
}
