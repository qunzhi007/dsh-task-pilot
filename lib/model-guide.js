/**
 * 模型自助配置指南正文，tp_config action=guide 原样返回。
 * 由 tools/gen-model-guide.mjs 从 docs/18-模型自助配置指南.md 生成，不要手改；test/model-guide.test.js 校验两者一致。
 */
export const MODEL_GUIDE = `# 18 模型自助配置指南

> 给模型读的说明：人在 DeepSeek Harness（DSH）里让你配置 dsh-task-pilot 插件时，照这份指南做。
> 同一份内容随插件发布：调用 \`tp_config\`，参数 \`action="guide"\`，返回的就是本文。

## 1. 五条规矩

1. **先读再改**：改之前用 \`tp_config action="get"\` 看现状；改完再 \`get\` 一次核对。
2. **只改人要求的键**：patch 里只写人要改的那几个键。人没提的值不要顺手「优化」。
3. **前缀变动要人点头**：返回里出现 \`requiresConfirm: "CACHE-MISS"\` 时，这次改动已经全部还原。停下来告诉人：这个改动会让任务会话下一轮丢一次 KV 缓存，要整段重算固定指令。人同意后，才带 \`confirm="CACHE-MISS"\` 再调一次。不要替人同意。
4. **凭据不经手**：飞书 webhook、签名密钥这类凭据只能由人在任务面板里填。工具不收，你也不要在回复、文件和命令里写出它们。
5. **人的决定不代答**：创建计划时提出的问题、「分析结论不可行」之后怎么走，都要原样转给人，等人回答。

## 2. 几个概念

- **任务（条目）**：某个项目目录下的一个任务，id 形如 \`p-1a2b3c4d\`。一个目录可以有多个任务。配置在 \`<项目>/.dsh-task-pilot/projects/<id>.json\`，固定指令在 \`<项目>/.dsh-task-pilot/instructions/<id>.md\`。不要直接改这些文件，用工具改：工具会规整取值、检查文档、保护缓存、写审计日志。
- **绑定**：任务绑定到一个 DSH 对话（会话）后，插件每轮把指令派发进这个会话。会话的工作目录必须就是任务的项目目录；每个项目目录只看得到、只能绑定自己目录下的任务。
- **固定前缀**：派发时放在最前面的固定指令，等于指令文件把占位符展开后的全文。占位符取自 \`goal\`、四个文档路径、\`collab.enabled\` 和项目回收站。前缀不变，DSH 的 KV 缓存一直命中；一变，下一轮要整段重算一次（一次 cache miss）。所以只有 \`goal\`、\`documents.*\`、\`instruction.*\`、\`collab.enabled\` 和指令正文会动前缀，其它键都不会。
- **谁能改**：已经绑定了任务的会话（也就是任务模型自己）只能读：\`tp_config\` 的 \`get\`、\`guide\`，\`tp_plan\` 的 \`status\`，以及 \`tp_list\`、\`tp_status\`、\`tp_progress_read\` 这类只读工具。修改类调用会被拒，返回以 \`[refused: \` 开头。修改要在没有绑定任务的会话里做，或者请人在任务面板里做。人在任务会话里亲口让你改也一样会被拒，因为插件分不清是人还是模型的意思。

## 3. 用得到的工具

| 工具 | 做什么 | 已绑定任务的会话里 |
|---|---|---|
| \`tp_config\` | 读或改一个任务的配置，和面板「保存配置」走同一条保存路径；\`action="guide"\` 返回本指南 | 只能 \`get\`、\`guide\` |
| \`tp_plan\` | 创建计划：任务会话先写可行性分析并向人提问，人回答后再写计划 | 只能 \`status\` |
| \`tp_list\` / \`tp_status\` | 任务列表 / 运行状态；默认只列当前项目目录，\`all="true"\` 列全部 | 可用 |
| \`tp_projects\` | \`list\` 列任务；\`add\` 新建任务；\`select\` 设为当前任务；\`remove\` 移除 | 只能 \`list\` |
| \`tp_start\` | 把任务绑定到一个会话并派发第一条指令，必须给 \`sessionId\` | 拒绝 |
| \`tp_run\` | 开始 / 暂停 / 继续 / 停止派发（\`action\` 为 start / pause / resume / stop） | 拒绝 |
| \`tp_progress_read\` | 读进度文档末尾 | 可用 |
| \`tp_probe\` | 查看 DSH 宿主能力 | 可用 |

\`tp_autogate\`、\`tp_correction\` 改的键，用 \`tp_config\` 也能改。其它工具（\`tp_stop\`、\`tp_resume\`、\`tp_done\`、\`tp_dryrun\`、\`tp_rebind\`、\`tp_dispatch\`、\`tp_collab\`、\`tp_sessions\` 等）是运行控制，人没要求就不要调。

## 4. 标准流程：get → set → 核对

### 4.1 看现状

\`tp_config action="get" entryId="p-1a2b3c4d"\`

\`entryId\` 可以不填：不填时用本会话绑定的任务，或本项目目录下的当前/唯一任务。不确定是哪个，先 \`tp_list\`（加 \`all="true"\` 看所有项目）。

返回里要看的字段：

| 字段 | 看什么 |
|---|---|
| \`config\` | 当前配置（规整后的完整取值） |
| \`validation\` | 文档检查：\`ok\`、\`errors\`、\`warnings\` |
| \`documents\` | 文档的绝对路径 |
| \`instruction\` | 指令模式、来源、字数；\`unexpandedTemplate: true\` 表示还是没生成过的模板 |
| \`prefix\` | \`current\` 当前指纹，\`frozen\` 会话里冻结的指纹，\`needsRebind\` 表示两者不一致 |
| \`secrets\` | 只显示凭据是否已配置，不给原文 |

要看指令全文时加 \`instruction="true"\`。

### 4.2 修改

\`tp_config action="set" entryId="p-1a2b3c4d" patch='{"dispatch":{"cooldownMs":5000}}'\`

patch 的写法：

- 只写要改的键，按配置的层级嵌套，例如 \`{"correction":{"enabled":true,"everyNRounds":10}}\`。
- 列表整体替换，例如 \`{"documents":{"referencePaths":["docs/a.md","docs/b.md"]}}\`；路径列表也接受用 \`;\` 分隔的一个字符串。
- 改显示名写顶层 \`"displayName"\`；改指令全文写顶层 \`"instructionText"\`（只在 \`instruction.mode\` 是 \`file\` 时可用）。
- 不收的键：配置里没有的键、\`id\`、\`schemaVersion\`、凭据类键（webhook、secret、token、password、apiKey 等），还有层级写错的值（一组配置写成了单个值，或反过来）。只要有一处不合格，整份 patch 都不写入，返回 \`ok: false\` 和 \`problems\` 清单。

返回怎么读：

| 返回 | 含义 | 你要做的 |
|---|---|---|
| \`ok: true\` | 已保存 | 有 \`adjusted\` 时，把实际存下的值告诉人（超出范围的数会被夹到边界） |
| \`ok: false\` 和 \`problems\` | 一个键都没写 | 按 \`problems\` 改 patch 再试 |
| \`ok: false\`、\`requiresConfirm: "CACHE-MISS"\`、\`rolledBack: true\` | 会改前缀，已全部还原 | 按第 1 节第 3 条问人 |
| \`templatePending: true\` | 指令还是模板，为了不打散缓存这次没自动生成 | 人同意后用 \`action="instruction-generate"\` 加 \`confirm="CACHE-MISS"\` 生成 |
| 以 \`[refused: tp_config\` 开头 | 本会话绑定了任务，只能读 | 请人在任务面板里改，或换到没绑定任务的会话 |

### 4.3 核对

再 \`get\` 一次：值是人要的；\`validation.ok\` 为 \`true\`；\`prefix.needsRebind\` 为 \`false\`。需要时用 \`tp_status\` 看运行状态。

## 5. 常见场景

### 5.1 调派发节奏、通知、纠偏等（不动前缀）

直接 \`set\`。例：「冷却改成 5 秒，每小时最多 30 次」→ \`patch='{"dispatch":{"cooldownMs":5000,"maxPerHour":30}}'\`。

### 5.2 改目标或文档路径（会动前缀）

- 任务没绑定会话：直接保存，不需要确认；指令还是模板时，插件会顺带按新值生成。
- 任务绑定着会话：第一次调用会返回 \`requiresConfirm: "CACHE-MISS"\` 并还原。按第 1 节第 3 条问人，人同意后带 \`confirm="CACHE-MISS"\` 再调，插件保存并重建前缀。
- 文档路径写相对项目目录的路径（如 \`docs/进度.md\`）或绝对路径；\`.dsh-task-pilot/docs/…\` 指项目里插件自己的目录。进度文档必须已经存在，插件只读不建。

### 5.3 改固定指令

- \`action="instruction-generate"\`：按模板和当前目标、文档重新生成指令文件。
- \`action="instruction-reset"\`：把指令文件恢复成模板原文。
- 写全文：\`set\` 加顶层 \`instructionText\`。

这三种都只在 \`instruction.mode\` 是 \`file\` 时可用，都会改前缀，任务绑定着会话时都要人同意 CACHE-MISS。

### 5.4 启用、停用任务

\`action="enable"\` / \`action="disable"\`。

### 5.5 新建任务

1. 在没绑定任务的会话里：\`tp_projects action="add" projectDir="<项目绝对路径>" displayName="<任务名>"\`，记下返回的任务 id。\`projectDir\` 省略时用当前会话的目录。
2. \`tp_config action="set"\` 写 \`goal\` 和文档路径。进度文档必须先存在，没有就请人指定，或经人同意后新建一个文件。
3. \`tp_config action="get"\`，确认 \`validation.ok\` 为 \`true\`。
4. 绑定：请人在这个项目目录的会话里打开任务页，在「选择要绑定的任务」里选它绑定。人给了会话 ID 时，也可以调 \`tp_start sessionId="<会话ID>" entryId="<任务id>"\`。会话的工作目录必须就是项目目录。
5. 开始派发：请人点任务页顶部「开始」，或在人要求时调 \`tp_run action="start"\`。

### 5.6 创建计划（tp_plan）

1. \`tp_plan action="status"\` 看阶段和下一步。
2. \`tp_plan action="create"\`。计划文档还没单独绑定时要带 \`planPath\`（相对项目目录，如 \`docs/计划.md\`），这会绑定计划文档并重建前缀，先告诉人。计划文档已有内容时，要人同意后才带 \`overwrite="true"\`。
3. 任务会话先写可行性分析（和方案文档放在一起，文件名 \`<方案名>-方案分析.md\`），里面有给人的问题。阶段变成「等回答问题」（\`waiting_answers\`）后，用 \`status\` 取问题，**原样**转给人：题号、题目、选项、推荐项和理由都要带上。
4. 人回答后：\`tp_plan action="answer" answers='[{"id":"Q-01","choice":"B","note":"人的补充"}]'\`，也可以写 \`{"Q-01":"B"}\`；题号写 \`Q1\`、\`1\` 也认。人明确说「都按推荐」才用 \`useDefaults="true"\`。题号或选项不对时什么都不提交，返回 \`problems\`。
5. 阶段是「分析结论不可行，等人决定」（\`infeasible\`）时停下，把分析结论给人看。人决定后：\`action="proceed" choice="reanalyze"\`（人改完方案、重新分析），或 \`choice="continue"\`（仍按原方案写计划）。
6. 阶段是「计划已生成」（\`done\`）后可以 \`action="validate"\` 校验计划；要中止用 \`action="cancel"\`。

阶段一览：\`analyzing\` 分析方案中；\`writing\` 写计划中；\`waiting_answers\` 等回答问题；\`infeasible\` 分析结论不可行，等人决定；\`done\` 计划已生成；\`failed\` 创建失败；\`cancelled\` 已取消。

## 6. 配置键一览

取值规则：

- 数值：不是数字或不大于 0 时换成下限，小于下限按下限存；有上限的按上限截断。
- 开关：只有 \`true\`（或字符串 \`"true"\`）算开，其它一律算关。
- 枚举：不在可选值里时，换成表中列出的第一个可选值。
- ★ 表示会动前缀。

### 6.1 基本与文档

| 键 | 默认 | 取值 | 含义 |
|---|---|---|---|
| \`goal\` ★ | 空 | 文本 | 任务目标，写进固定指令 |
| \`displayName\` | 未命名项目 | 文本 | 任务名，只用于显示（写在 patch 顶层） |
| \`documents.solutionPath\` ★ | 空 | 路径 | 方案文档，可选，插件只读 |
| \`documents.planPath\` ★ | 空 | 路径 | 计划文档 |
| \`documents.progressPath\` ★ | \`docs/进度.md\` | 路径，文件必须已存在 | 进度文档：任务模型每轮在末尾追加，末尾出现完成标记即判定完成 |
| \`documents.referencePaths\` ★ | 空列表 | 路径列表 | 参考文档 |
| \`instruction.mode\` ★ | \`file\` | \`file\` / \`inline\` / \`builtin\` | 指令来源：指令文件 / 配置里的 \`instruction.text\` / 内置模板 |
| \`instruction.file\` ★ | 空（即 \`instructions/<id>.md\`） | 插件目录内的相对路径 | 指令文件；绝对路径、盘符、\`..\` 会被清空回默认 |
| \`instruction.text\` ★ | 空 | 文本 | \`mode\` 为 \`inline\` 时的指令全文 |

### 6.2 派发节奏 \`dispatch\`

| 键 | 默认 | 取值 | 含义 |
|---|---|---|---|
| \`dispatch.mode\` | \`auto\` | \`auto\` / \`manual\` | 自动派发，或只在人操作时派发 |
| \`dispatch.dryRun\` | \`false\` | 开关 | 影子模式：只记录、不真正派发 |
| \`dispatch.cooldownMs\` | 3000 | ≥1 | 两次派发的最小间隔（毫秒） |
| \`dispatch.maxPerHour\` | 60 | ≥1 | 每小时最多派发几次 |
| \`dispatch.maxRoundsPerTask\` | 1000 | ≥1 | 一个任务最多派发几轮；到上限的那一轮写了 DONE、还要核对时，多派一轮核对 |
| \`dispatch.maxDispatchPerTick\` | 2 | ≥1 | 每个调度周期最多派发几次 |
| \`dispatch.emptyRoundLimit\` | 3 | ≥1 | 连续几轮没有实质进展就转人工 |
| \`dispatch.stuckLimit\` | 3 | ≥1（1 = 同一条建议第一次出现就转人工） | 同一条纠偏建议连续出现几次判定为卡住 |
| \`dispatch.silentStallMin\` | 20 | ≥1 | 多少分钟没有动静判定为停摆 |
| \`dispatch.queueHoldTtlMin\` | 10 | ≥1 | 会话里有排队输入时最多静默等多少分钟（期间不派发、不报停摆）；超过就恢复告警与自愈，防止一次排队把任务永久挂死 |
| \`dispatch.errorRetryMax\` | 6 | 0–20，0 = 不重试 | 一轮因模型服务报错（额度用尽、限流、上游错误、流中断）结束后，最多自动等待重试几次才转人工；等待时长递增（瞬时故障 1→60 分钟，额度类 15→120 分钟）；鉴权失败不重试 |
| \`dispatch.turnTimeoutMin\` | 30 | 0–1440，0 = 不判 | 一轮里超过这么多分钟没有任何动静（模型没有新的一步、没有新的工具调用）而会话仍显示在跑，就判定这一轮挂住了：记 \`turn-timeout\` 日志、面板写明卡在哪、发提醒。经常要跑超过 30 分钟的单条命令（大型编译、渲染）的项目请调大 |
| \`dispatch.turnTimeoutAction\` | \`notify\` | \`notify\` / \`cancel\` | 判定挂住后做什么。\`notify\` 只记录和提醒；\`cancel\` 还会中断这一轮（正在执行的命令会被打断），结束后带着「卡在哪、不要原样重试、长命令放后台」的说明自动续派；连续两轮都靠中断才结束就不再中断、只提醒 |
| \`dispatch.instantAdvice\` | true | true / false | 复审拒绝的理由与替代做法、纠偏与计划校准的结论，在会话还在跑时直接插入会话（当前这一步跑完模型就能读到），不等下一次派发；false = 只随下一次派发附带。每小时最多插入的条数同 \`autogate.maxPerHour\`（默认 120，填 0 = 不插即时提醒） |
| \`dispatch.humanPauseAfterRounds\` | 3 | ≥0，0 = 不暂停 | 请求人工后连续几轮没人处理就自动暂停 |
| \`dispatch.doneMarker\` | \`DONE\` | 文本 | 进度末尾出现它就是任务模型声明完成（没配验证命令时要先核对一轮，见 \`dispatch.doneConfirm\`） |
| \`dispatch.humanMarker\` | \`【请求人工】\` | 文本 | 任务模型请求人工时写的标记 |
| \`dispatch.handoffMarker\` | \`【转人工】\` | 文本 | 这一件交给人、任务链继续的标记（v0.4.99/T-73；留空则回默认） |
| \`dispatch.verifyCommand\` | 空 | 命令 | 判定完成前在项目目录里执行的验证命令。**会真的执行命令，只按人给的原文设置** |
| \`dispatch.doneConfirm\` | true | true / false | 没有配置验证命令时，任务模型写的 DONE 先不算完成：把计划里的下一步发回去让它逐条核对，核对那一轮仍写 DONE 才算完成（真做完只多花一轮，防止「做完一批就当成全部做完」）。false = 写了 DONE 就算完成。配了验证命令的任务不受影响 |
| \`dispatch.verifyTimeoutSec\` | 600 | 30–3600 秒 | 验证命令最多跑多久，超时判定验证不通过并转人工。大型测试项目调大，轻量项目调小 |

### 6.3 纠偏 \`correction\`

| 键 | 默认 | 取值 | 含义 |
|---|---|---|---|
| \`correction.enabled\` | \`false\` | 开关 | 分析模型定期检查进展是否偏离，把建议补充给任务模型 |
| \`correction.source\` | \`dsh\` | \`dsh\` / \`manual\` | 分析模型来自 DSH 已添加的模型，或手工配置的接口 |
| \`correction.provider\` / \`correction.model\` | 空 | DSH 模型目录里的名字 | 分析模型；计划校准和审批代答默认也用它 |
| \`correction.manual.baseUrl\` / \`correction.manual.model\` | 空 | 文本 | \`source\` 为 \`manual\` 时的接口地址和模型 |
| \`correction.manual.apiKeyEnv\` | 空 | 环境变量名 | 存放密钥的环境变量**名字**，不是密钥本身 |
| \`correction.manual.maxTokens\` | \`0\` | 数字 | 单次请求输出上限（token）；\`0\` = 不传该参数、由服务端默认决定；显式值钳到 1~128000 |
| \`correction.manual.disableThinking\` | \`true\` | 开关 | \`source\` 为 \`manual\` 时是否显式发「关闭思考」（智谱 glm-4.5 等模型需要；字符串 "false" 也认） |
| \`correction.manual.temperature\` | \`0\` | -2~2 | manual 通道的采样温度，显式值钳到 -2~2 |
| \`correction.trigger\` | \`rounds\` | \`rounds\` / \`onStall\` / \`manual\` | 每 N 轮一次 / 只在空转停摆时 / 只手动 |
| \`correction.everyNRounds\` | 5 | 1–100 | \`trigger\` 为 \`rounds\` 时每几轮一次 |
| \`correction.minSeverity\` | \`medium\` | \`medium\` / \`low\` / \`high\` | 严重度达到这一档才把建议注入任务会话 |
| \`correction.maxTailKb\` | 24 | ≥1 | 交给分析模型的进度末尾长度（KB） |
| \`correction.evidenceKb\` | 12 | 0~64 | 纠偏时附给分析模型的「代码实况」上限（KB）：最近一次派发以来实际改动的文件、记录里提到的文件在不在、相关代码片段，都由插件直接读磁盘得到。不读依赖与产物目录、文件名像凭据的文件。0 = 不附 |
| \`correction.timeoutMs\` | 30000 | ≥1000 | 分析调用超时（毫秒） |
| \`correction.fallbackProvider\` / \`correction.fallbackModel\` | 空 | DSH 模型目录里的名字 | 分析、计划校准、复审共用的备选：每次调用先用主模型，主模型失败这一次改用备选，下一次仍先用主模型；复审填了自己的备选就先用它。和分析主模型是同一家供应商时，面板这一栏下面有提醒 |

### 6.4 计划校准 \`plan\`、阻塞点裁决 \`decision\`、任务模型失败切换 \`taskFallback\`

| 键 | 默认 | 取值 | 含义 |
|---|---|---|---|
| \`plan.enabled\` | \`false\` | 开关 | 低频检查实施进度和计划是否脱节，只给建议，不改文档 |
| \`plan.calibrateEveryNRounds\` | 20 | 1–100 | 每几轮校准一次 |
| \`plan.tailKb\` | 24 | ≥1 | 交给模型的进度摘要上限（KB） |
| \`plan.evidenceKb\` | 12 | 0~64 | 计划校准时附的「代码实况」上限（KB）：最近 24 小时改动的文件、进度和计划里提到的文件在不在。0 = 不附 |
| \`plan.timeoutMs\` | 30000 | ≥1000 | 调用超时（毫秒） |
| \`progress.rotateKb\` | 300 | \`0\` 或 100–5000 | 进度文档超过多少 KB 时分卷归档；\`0\` = 不自动分卷。已登记任务升级时默认写成 \`0\`（不擅自搬人已有文档）。**有镜像副本的项目先不要打开**：分卷改写主文档，镜像侧不会同步搬走，两边会不一致 |
| \`decision.enabled\` | \`false\` | 开关 | 阻塞点自动裁决 |
| \`decision.direction\` | \`recommend\` | \`recommend\` / \`optimal\` / \`minimal\` / \`skip\` | 裁决口径：按任务模型的推荐 / 最优方案 / 最小改造 / 跳过 |
| \`taskFallback.enabled\` | \`false\` | 开关 | 任务模型这一轮因上游故障（额度用尽、限流、上游瞬时故障、未归类的错误）报错、或模型返回空回答时，换到备选马上重发一轮；用备选做完一轮后先试一次原来的模型，通了就切回，不通就继续用备选、下一轮做完再试 |
| \`taskFallback.candidates\` | 空列表 | 最多 5 个 \`{"provider":"…","model":"…"}\` | 按顺序换：备选也报错就换下一个；都用完就切回原来的模型，交给「等一会儿再试」（\`dispatch.errorRetryMax\`） |
| \`taskFallback.triggerCodes\` | \`RATE_LIMIT\`、\`QUOTA\`、\`SERVER\`、\`TIMEOUT\`、\`TRANSPORT\`、\`EMPTY_RESPONSE\` | 大写、去重、最多 12 个 | 不再使用（T-79 起按报错类别判断），只为兼容旧配置保留；鉴权失败、上下文过大、请求被拒收都不换 |

### 6.5 审批代答 \`autogate\`

放宽这里的规则等于放宽任务模型的权限，只在人明确要求时改。

| 键 | 默认 | 取值 | 含义 |
|---|---|---|---|
| \`autogate.enabled\` | \`false\` | 开关 | 任务会话请求审批时由插件代答 |
| \`autogate.review\` | \`onUnsafe\` | \`always\` / \`onUnsafe\` / \`off\` | 什么时候请复审模型：总是 / 疑似危险时 / 从不 |
| \`autogate.humanFallback\` | \`false\` | 开关 | \`false\`：拿不准就拒绝，不弹给人；\`true\`：拿不准转人工弹窗。注意「拿不准」只指材料没到手（v0.4.109）：材料已附上时复审必须按读到的事实判 allow/deny，不能用「无法确认」回避判断 |
| \`autogate.modelDenyIsFinal\` | \`false\` | 开关 | 只在 \`humanFallback=true\` 时起作用：复审模型明确判拒时直接拒绝、不弹给人。\`humanFallback=false\` 时判拒本来就直接拒绝，并把理由和替代做法告诉任务模型 |
| \`autogate.model.provider\` / \`autogate.model.model\` | 空 | DSH 模型目录里的名字 | 复审模型，审批代答和「汇总分析发飞书」都用它（T-95）；空 = 用纠偏模型 |
| \`autogate.fallbackModel.provider\` / \`autogate.fallbackModel.model\` | 空 | 同上 | 复审模型的备选；汇总分析也按这个顺序换 |
| \`autogate.timeoutMs\` | 20000 | ≥5000 | 复审超时（毫秒） |
| \`autogate.reviewDeadlineMs\` | 0 | 0 或 5000–300000（毫秒） | 首判+重问两轮复审的**总时限**；0 = 自动（按 \`timeoutMs × 2\` 推算，默认 40 秒） |
| \`autogate.maxPerHour\` | 120 | 0–1000（0 = 零放行，一律转人工/拒绝） | 每小时最多代答放行几次（v0.4.97/T-63：旧任务里低于 120 的已随配置迁移自动提到 120；显式 0 不迁移） |
| \`autogate.customRules.allow\` | 空列表 | 最多 50 条关键词 | 命中直接放行；内置危险规则始终优先，放行不了危险操作 |
| \`autogate.customRules.deny\` | 预置一批危险命令 | 最多 50 条关键词 | 命中直接不放行 |
| \`autogate.customRules.note\` | 预置说明 | 最多 2000 字 | 交给复审模型参考的补充说明 |
| \`autogate.trustedDirs\` | 空列表 | 最多 20 个目录，存成绝对路径 | 项目目录之外也当作工作区的目录（命中的操作规则层直接 \`trusted-full\` 放行，不送复审模型） |
| \`autogate.scriptReview\` | \`true\` | 开关 | 是否把命令引用到的脚本正文附给复审模型自读（false 只附命令行与路径清单，复审常因读不到内容而拒绝） |
| \`autogate.includeHostWorkspaces\` | \`true\` | 开关 | 是否把宿主 DSH 工作区清单里的目录自动并入信任目录（只读清单不写宿主文件） |

#### 复审一次能读到多少（v0.4.109，写死在 \`lib/review-evidence.js\`，不是配置项）

| 项 | 值 | 说明 |
|---|---|---|
| 单个脚本上限 | 256KB | 超过才截断（附开头和结尾、中间省略） |
| 一次复审正文总量 | 512KB | 所有脚本合计；不够时按剩余份数公平分配 |
| 正文名额 | 32 个文件 | 只有状态、没有正文的条目另限 6 条 |
| 链跟随深度 | 5 层／新增 12 个 | 上游脚本引用到的下层脚本一并附上（\`Join-Path $PSScriptRoot\`、绝对路径、相对引用） |
| 模块导入补读 | 6 个 | 余量 > 25% 时补 \`import … from "./x.js"\`，\`.js\` 自动换名到 \`.ts\`／\`.tsx\` |

命令里写的 \`.js\` 路径不存在、磁盘上是 \`.ts\` 源文件时，按 TS/ESM 惯例换扩展名定位并附正文（这是正常写法，复审不该因此判「缺文件」）。

### 6.6 通知 \`notify\`

| 键 | 默认 | 取值 | 含义 |
|---|---|---|---|
| \`notify.enabled\` | \`true\` | 开关 | 通知总开关 |
| \`notify.feishu.enabled\` | \`false\` | 开关 | 飞书通知；默认关闭。没配 webhook / 企业应用凭据时自动跳过，不发请求、不记阻塞日志（v0.4.133） |
| \`notify.feishu.events\` | 十种全订 | \`human_request\`、\`done\`、\`stalled\`、\`error\`、\`correction\`、\`parallel_assist\`、\`timeout\`、\`summary\`、\`block\`、\`disk-low\` | 订阅哪些事件。只管飞书发不发，不影响 DSH 提问卡（v0.4.93 起，docs/15 T-27）；\`summary\` 是人点出来的，不看订阅 |
| \`notify.feishu.atAll\` | \`false\` | 开关 | @所有人 |
| \`notify.feishu.atOpenIds\` | 空列表 | open_id 列表 | 要 @ 的人 |
| \`notify.feishu.dedupeHours\` | 6 | ≥1 | 同一事件多少小时内只发一次 |
| \`notify.feishu.mode\` | \`auto\` | \`auto\` / \`app\` / \`webhook\` | 通知通道：\`auto\` 有 webhook 走 webhook，没有时用企业应用；\`app\` 只走企业应用（app_id+chat_id）；\`webhook\` 只走 webhook。面板「通知通道」下拉写的就是这个键 |
| \`notify.feishu.inbound\` | \`false\` | 开关 | 飞书收消息（T-92，docs/52）：在插件里填了企业自建应用的 App ID、App Secret、群 chat_id 后，插件用飞书长连接收这个群里 @机器人 的消息，只执行只读命令「状态」「汇总 N 小时」「帮助」；继续、暂停这类词只回提示不执行。只用插件里保存的凭据，不读环境变量。面板「飞书收消息」勾选框写的就是这个键 |
| \`notify.dshBuiltin\` | \`true\` | 开关 | 在 DSH 里弹提问卡 |
| \`notify.humanTimeoutMin\` | 10 | ≥1 | 等人工超过多少分钟发提醒 |
| \`notify.summaryHours\` | 3 | 0–72 | 「汇总分析发飞书」附带最近多少小时的按轮汇总（跑了哪几轮、进展、代答、纠偏、事件、用量）；0 表示只发当前快照（T-91） |

### 6.7 协同 \`collab\`

| 键 | 默认 | 取值 | 含义 |
|---|---|---|---|
| \`collab.enabled\` ★ | \`false\` | 开关 | 和其它任务共用一份协同文档；开启会把协同说明写进固定指令 |
| \`collab.mode\` | \`parallel\` | \`parallel\` / \`serial\` | 并行，或串行轮流 |
| \`collab.peerEntryIds\` | 空列表 | 任务 id 列表 | 对端任务（\`collab.peerEntryId\` 是旧的单选写法，两者互相回填） |
| \`collab.peerSessionId\` | 空 | 会话 ID | 协同对话 |
| \`collab.docPath\` | 空 | 已存在的文件，或 \`__auto__\` | 协同文档（\`__auto__\` = 插件在<项目>/协同.md建一份，跨项目自动同步） |
| \`collab.tokenHold\` | \`false\` | 开关 | 串行模式下新建时由本方先跑 |
| \`collab.tailLines\` | 40 | ≥5 | 每轮注入的协同文档末尾行数 |
| \`collab.requestMarker\` | \`【协同】\` | 文本 | 任务模型标记协同内容的明文 |
| \`collab.doneMarker\` | \`编号完成\` | 文本 | 协同需求已有结论时的明文 |

### 6.8 会话轮换 \`session\` 与其它

| 键 | 默认 | 取值 | 含义 |
|---|---|---|---|
| \`session.autoRotate\` | \`false\` | 开关 | 自动新建会话接力；关着时下面的轮换设置都不生效 |
| \`session.rotateBy\` | \`rounds\` | \`rounds\` / \`context\` | 按轮数，或按上下文占比轮换 |
| \`session.rotateEveryRounds\` | 0 | ≥0，0 = 不按轮数 | 每 N 轮换一个新会话 |
| \`session.maxSessionRounds\` | 0 | ≥0，0 = 不限 | 一个会话最多跑几轮 |
| \`session.rotateContextPct\` | 95 | 50–95 | \`rotateBy\` 为 \`context\` 时，上下文占比达到多少换会话 |
| \`session.autoRebindOrphan\` | \`false\` | 开关 | 绑定的会话失效时，自动新建会话换绑 |
| \`session.model.provider\` / \`session.model.model\` | 空 | — | 只作记录，不生效 |
| \`safety.legacyWatcherGuard\` / \`safety.legacyDocPaths\` | \`false\` / 空列表 | — | 旧版兼容项，保持默认 |

## 7. 安全

- 凭据只由人在任务面板里填。不要读、打印或复制 \`secrets.json\`、\`.env*\`，也不要把凭据写进 patch。
- \`dispatch.verifyCommand\` 会在项目目录里执行命令，只按人给的原文设置。
- 放宽 \`autogate\`（加 \`allow\` 或 \`trustedDirs\`、\`review\` 改成 \`off\`、打开 \`humanFallback\` 或 \`modelDenyIsFinal\` 等）等于改变任务模型的权限边界，只在人明确要求时改，改前说清影响。
- 在已绑定任务的会话里被拒，就请人去任务面板操作，不要想办法绕过。
`
