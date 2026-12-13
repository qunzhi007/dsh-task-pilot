/**
 * 防清盘内置规则（docs/19 T-74）。格式和 autogate.js 的 DANGEROUS_PATTERNS 一样：[正则, 说明, 档位]。
 *   block  命中“实际要执行的命令”时规则层直接拒绝，不交复审模型。
 *   review 交复审模型看目标对不对。
 * 这些正则由设计方在 2026-11-18 用同目录 antiwipe-cases.json 的用例试过：
 * 必须拒绝 78 条、只审读 4 条、必须不命中 74 条，全部符合。
 * 正则一个字符都不要改；要改先改用例表，跑 antiwipe.selftest.mjs 全部通过再提交。
 * 前瞻不跨 ; & | 和换行，避免串到后一条命令（和 DANGEROUS_PATTERNS 的写法一致）。
 * evaluateRules 先拿规则去配“工具名 + JSON.stringify(参数)”，block 档再配命令原文；JSON 里反斜杠成双、
 * 引号前多一个反斜杠，所以路径分隔符一律写成“一个或多个”，结尾允许“反斜杠加引号”。
 */
export const ANTIWIPE_PATTERNS = [
  [/\b(?:remove-item|ri|rm|rmdir|rd|del|erase)\b[^;&|\r\n]*[\s'"=][a-z]:[\\/]*(?:\*(?:\.\*)?)?(?=$|[\s'";&|)]|\\["'])/i, '删除整个盘符下的内容', 'block'],
  [/\b(?:remove-item|ri|rm|rmdir|rd|del|erase)\b[^;&|\r\n]*[\s'"=](?:\$env:(?:userprofile|homepath|systemroot|windir|programfiles(?:\(x86\))?|programdata|appdata|localappdata|systemdrive|homedrive)|\$home|%(?:userprofile|homepath|systemroot|windir|programfiles(?:\(x86\))?|programdata|appdata|localappdata|systemdrive|homedrive)%|~|[a-z]:[\\/]+(?:windows|users|program files(?: \(x86\))?|programdata)(?:[\\/]+[^\\/\s'"*]+)?)[\\/]*\*?(?=$|[\s'";&|)]|\\["'])/i, '删除用户目录或系统目录', 'block'],
  [/\brm\b[^;&|\r\n]*\s-(?:-recursive\b|[a-z]*r[a-z]*\b)[^;&|\r\n]*\s(?:\\?["'])?(?:\/(?:\*|[a-z]\/?\*?)?|\$home\/?\*?)(?=$|[\s'";&|)]|\\["'])/i, '删除根目录 (rm -r /)', 'block'],
  [/\b(?:remove-item|ri|rm|rmdir|rd|del|erase)\b[^;&|\r\n]*\s(?:\\?["'])?(?:(?:\\\\)+|\\(?!["'])|\/)\*?(?=$|[\s'";&|)]|\\["'])/i, '删除当前盘的根目录', 'block'],
  [/(?<!\bgit\s+)\b(?:remove-item|ri|rm|rmdir|rd|del|erase)\b(?=[^;&|\r\n]*\s(?:-r(?:ec\w*)?\b|-[a-z]{0,3}r[a-z]{0,3}\b|\/s\b))[^;&|\r\n]*\s(?:\\?["'])?(?:\.{1,2}[\\/]*\*?|\*|\$pwd[\\/]*\*?)(?=$|[\s'";&|)]|\\["'])/i, '递归删除当前目录下的全部内容', 'block'],
  [/\b(?:remove-item|ri|rm|rmdir|rd|del|erase)\b[^;&|\r\n]*[\s'"\\/]\.git[\\/]*(?=$|[\s'";&|)]|\\["'])/i, '删除版本库目录 (.git)', 'block'],
  [/\b(?:get-childitem|gci|ls|dir)\b[^;&|\r\n]*[\s'"][a-z]:[\\/]*\*?(?=[\s'"|]|\\["'])[^;&\r\n]*\|\s*(?:remove-item|ri|rm|del|erase)\b/i, '枚举整个盘符再删除', 'block'],
  [/\bclear-recyclebin\b/i, '清空系统回收站', 'block'],
  [/\b(?:remove-virtualdisk|remove-storagepool|resize-partition|set-disk)\b/i, '磁盘/存储池操作 (PowerShell 存储命令)', 'block'],
  [/\b(?:manage-bde(?:\.exe)?\s+-(?:on|off|lock|forcerecovery|wipefreespace|changekey|protectors)\b|(?:enable|disable|lock)-bitlocker\b|remove-bitlockerkeyprotector\b|clear-bitlockerautounlock\b)/i, '磁盘加密/锁定 (BitLocker)', 'block'],
  [/\bsdelete(?:64)?(?:\.exe)?\b/i, '不可恢复删除 (sdelete)', 'block'],
  [/\bmountvol\b[^;&|\r\n]*\s\/[dprn]\b/i, '卸载卷 (mountvol)', 'block'],
  [/\bfsutil(?:\.exe)?\s+(?:volume\s+dismount|file\s+setzerodata|usn\s+deletejournal)\b/i, '卷级破坏操作 (fsutil)', 'block'],
  [/\brobocopy(?:\.exe)?\b[^;&|\r\n]*[\s'"][a-z]:[\\/]*['"]?(?=\s)[^;&|\r\n]*\s\/(?:mir|purge)\b/i, '镜像覆盖整个盘符 (robocopy /MIR)', 'block'],
  [/\brobocopy(?:\.exe)?\b[^;&|\r\n]*\s\/(?:mir|purge)\b/i, '镜像复制会删除目标目录里多出来的文件 (robocopy /MIR)', 'review'],
  [/\[(?:system\.)?io\.directory\]::delete\s*\([^)]*,\s*\$true\s*\)/i, '递归删除目录 (.NET Directory.Delete)', 'review'],
]
