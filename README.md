# Task Pilot（`dsh-task-pilot`）

> **无人值守 · 自动连续执行 · 自动审查 · 自动任务纠偏** —— 让 [DeepSeek Harness](https://github.com/deepseek-ai)（DSH）自管理项目的插件。 / **Unattended · continuous auto-execution · auto-review · auto task-correction** — a [DeepSeek Harness](https://github.com/deepseek-ai) (DSH) plugin for self-managed projects.

**中文**：配置一次、手动启动，Task Pilot 就会盯着每个项目的进度文档，自动把计划中的下一条指令派发到该项目专属会话，一路连续执行到任务完成——**全程无人值守**。需要时可开启**自动审查**（执行前先由复审模型读取命令 / 脚本并裁定 allow / deny）、**自动任务纠偏**（发现方向偏离先写纠偏说明再修正），并通过飞书 / DSH 通知关键节点。你让模型通过工具自动完成全部配置，然后手动按下启动即可。

**EN**: Configure once, start manually — Task Pilot watches each project's progress document, automatically dispatches the next planned instruction into that project's own session, and keeps running until completion, **fully unattended**. Opt in to **auto-review** (a review model reads commands / scripts and rules allow / deny before execution) and **auto task-correction** (on detected drift it records a correction note then fixes course), plus Feishu / DSH notifications on key events. Let the model configure everything through tools, then just flip the switch.

> 代码版本以 `package.json` 为准（当前 `0.4.158`）/ Code version is defined by `package.json` (currently `0.4.158`).

---

## 功能 Features

| 功能 Feature | 中文说明 | EN |
|---|---|---|
| 逐项目任务链 Per-project task chain | 同一项目目录可注册多条任务；每条拥有独立的会话、文档和指令前缀，互不覆盖。 | Register multiple tasks in one project directory; each owns its own session, documents, and instruction prefix, without overwriting one another. |
| 进度监控 Progress monitoring | 读取任务模型写入进度文档的 `## 进度标记` 段并在面板显示完成百分比。插件只解析和展示，绝不自行估算。 | Reads the `## 进度标记` section the task model appends and shows completion percentage. The plugin only parses and displays — it never estimates. |
| 固定指令派发 Fixed-instruction dispatch | 把计划中的下一条指令注入已绑定会话，支持冷却时间、静默停摆检测与人工超时提醒。 | Injects the next instruction from the plan into the bound session, with cooldown, silent-stall detection, and human-timeout reminders. |
| 纠偏 / 计划 / 决策 Correction / planning / decision | 可选的 LLM 驱动纠偏、计划校准与决策建议（默认全关）。 | Optional LLM-driven course correction, plan calibration, and decision advice (all off by default). |
| 审批网关 Approval gateway | 可选的复审模型，在执行 shell 操作前先读命令 / 脚本并裁定 allow / deny。 | An optional review model that reads command / script files and rules allow / deny before shell operations. |
| 通知 Notifications | 可选的飞书 webhook / 应用内人工请求、摘要推送。 | Optional Feishu webhook / in-app human requests and digest pushes. |
| 网页配置面板 Web config panel | 在插件详情页集中管理任务条目、文档路径与开关。 | A plugin-detail page to manage entries, documents, and switches. |
| 协同 Collaboration | 多条任务通过共享协同文档串行 / 并行推进，带令牌交接。 | Multiple tasks advance in serial / parallel through a shared collaboration document with token handoff. |

---

## 界面截图 Screenshots

**中文**：插件在 DSH 中的主要界面。右侧「项目总管」标签页打开后，顶部常驻运行状态、阶段、轮次、完成进度、空轮/跷跷板、进度水位等宫格，以及「开始 / 暂停 / 继续 / 停止 / 派发下一步」操作条；下方是多页签：

- **会话与日志 Overview**：运行状态总览、逐轮摘要（开始时间、用时、派发原因、进度新增字数、代答/纠偏/校准/阻塞次数与监督模型 token），可展开看本轮带去的补充说明与进度文档新增内容。
- **任务 Task**：项目目录、方案 / 计划 / 进度三份文档绑定、固定指令全文、派发冷却与会话设置、纠偏 / 计划校准 / 阻塞点裁决。
- **辅助 / 设置 Settings**：复审模型与审批代答（自动审查规则）、飞书 / DSH 通知、桥接配置、静默停摆告警。

**EN**: The main UI inside DSH. With the right-hand **Project Pilot** tab open, a persistent status grid shows run state, phase, rounds, completion, empty/stuck rounds, and the progress waterline, plus a **Start / Pause / Resume / Stop / Dispatch next** action bar. Below it are tabs:

- **Overview / conversation & logs**: run-state summary and per-round cards (start time, duration, dispatch reason, progress chars added, correction/calibration/block counts, supervisor-model tokens), expandable for details.
- **Task**: project directory, binding of the solution / plan / progress documents, fixed instruction, dispatch cooldown & session, correction / plan calibration / block-point decision.
- **Settings / assistant**: review model & approval auto-gate (auto-review rules), Feishu / DSH notifications, bridge config, silent-stall alerts.

> **中文**：各页签的实际界面截图待补充。当前开源仓库尚无可用截图素材——把截图放进 `assets/screenshots/` 后即可在此引用。建议三张：**总览/日志、任务配置、辅助设置**。/ **EN**: Real screenshots of each tab are pending — the public repository has no screenshot assets yet. Drop them into `assets/screenshots/` to reference them here. Suggested three: **Overview/logs, Task config, Settings/assistant**.

---

## 环境要求 Requirements

- Node.js `>= 20`
- DeepSeek Harness Desktop `>= 0.2.1`（插件注入 `@deepseek-ai/dsh-client-ui-renderer` 与 `@deepseek-ai/dsh-client-ui-conversation`，由宿主提供）/ the plugin injects `@deepseek-ai/dsh-client-ui-renderer` and `@deepseek-ai/dsh-client-ui-conversation`, provided by the host.

---

## 安装 Installation

**中文**：从 DSH 插件市场搜索 **Task Pilot** 安装，或从源码安装：

**EN**: Install from the DSH plugin marketplace (search **Task Pilot**), or from source:

1. 克隆本仓库。/ Clone this repository.
2. 在 DSH 会话中运行 `plugin_manager` → `install_bundle`，`target` 指向本仓库根目录（`package.json` 与 `cordis.patch.yml` 位于根目录）。/ In a DSH session, run `plugin_manager` → `install_bundle` with `target` pointing at the repository root (`package.json` and `cordis.patch.yml` live at the root).
3. 打开插件详情页，为你的项目目录注册一个任务。/ Open the plugin's detail panel and register a task for your project directory.

> 请勿手动编辑 `~/.dsh/profiles/<profile>/package.json` 或其 `cordis.patch.yml`。/ Do not manually edit `~/.dsh/profiles/<profile>/package.json` or its `cordis.patch.yml`.

---

## 快速开始：让模型配置，手动运行 Quick start: let the model configure, run manually

**中文**：这是最省事的路径。在已安装插件的 DSH 会话里，用自然语言让模型帮你配置，再由你决定何时启动。

**EN**: This is the least-effort path. In a DSH session with the plugin installed, describe what you want in natural language and let the model configure it, then you decide when to start.

1. **让模型配置 / Let the model configure**
   - "为当前项目建一个任务，目标是把这份计划做完，进度文档用 `docs/进度.md`。" → 模型会调用 `tp_projects add` + `tp_config set` 完成登记与文档绑定。
   - "帮我生成标准固定指令。" → `tp_config action="instruction-generate"`（改前缀需 `confirm:"CACHE-MISS"`）。
   - 模型改目标 / 文档 / 指令后会返回 `requiresConfirm: "CACHE-MISS"`，需确认一次缓存失效。

2. **确认配置无误 / Verify**
   - "看看任务配置对不对。" → `tp_config action="get"` 返回校验结果、文档解析路径与前缀状态。

3. **手动运行 / Run manually**
   - 面板点「开始」，或让模型调用 `tp_run action="start"`（绑定会话不会自动开跑，必须有人显式 start）。
   - 想一拍一拍推进：把 `dispatch.mode` 设为 `manual`，然后每次用 `tp_dispatch` 手动派发下一条指令。
   - 暂停 / 继续 / 停止：`tp_run action="pause" | "resume" | "stop"`。

**中文要点**：配置可以交给模型，但"是否启动、何时推进"始终由你掌控——这既符合插件的停止 / 派发设计，也避免误触发。

**EN note**: Configuration can be delegated to the model, but whether and when to start always stays under your control — this matches the plugin's stop / dispatch design and avoids accidental triggers.

---

## 核心概念 Core concepts

- **任务条目 Entry**：一次任务链的实例，含独占会话、进度文档、固定指令前缀。存于 `<project>/.dsh-task-pilot/projects/<id>.json`。/ One task-chain instance with its own session, progress document, and instruction prefix; stored at `<project>/.dsh-task-pilot/projects/<id>.json`.
- **会话绑定 Session binding**：条目通过 `sessionId` 绑定一个 DSH 会话；`tp_start` / `tp_rotate` 负责绑定，`tp_sessions` 可查未绑定会话。/ An entry binds one DSH session via `sessionId`; `tp_start` / `tp_rotate` bind, `tp_sessions` lists unbound sessions.
- **固定指令前缀 Frozen prefix**：目标 / 文档 / 指令拼成的提示前缀，用指纹标识。改这些字段需 `confirm:"CACHE-MISS"` 再重建，以保护缓存。/ The prompt prefix built from goal / documents / instruction, identified by a fingerprint. Changing them needs `confirm:"CACHE-MISS"` to rebuild, protecting the cache.
- **进度标记 Progress marker**：任务模型写入进度文档的 `## 进度标记` 段，插件只读最后一段。/ The `## 进度标记` section the task model writes; the plugin reads only the last one.
- **进度水位 Waterline**：任务开始时记录进度文档的长度与哈希，之后只增量读取新增内容。/ At start the plugin records the progress document's length and hash, then reads only appended content.

---

## 工具参考 Tool reference

**中文**：插件向模型暴露以下 `tp_*` 工具；你可以直接用自然语言让模型调用它们。未特别说明的都接受可选 `entryId`（不传取当前会话绑定条目）。

**EN**: The plugin exposes these `tp_*` tools to the model; you can invoke them through natural language. Unless noted, all accept an optional `entryId` (defaults to the current session's bound entry).

**任务生命周期 / Lifecycle**

| 工具 Tool | 作用 / What it does |
|---|---|
| `tp_start` | 绑定会话并注入第一条固定指令 / Bind a session and inject the first instruction. |
| `tp_run` | `start` / `pause` / `resume` / `stop` 运行状态机 / Run-control state machine. |
| `tp_dispatch` | 手动派发下一条指令（`dispatch.mode=manual`）/ Manually dispatch the next instruction. |
| `tp_stop` / `tp_resume` | 停止 / 恢复任务链 / Stop or resume the chain. |
| `tp_done` | 人工标记完成，链条停止 / Human marks the entry complete. |
| `tp_tick` | 手动触发兜底 tick（补投 / 停摆 / 超时）/ Manually trigger the fallback tick. |

**会话与绑定 / Sessions & binding**

| 工具 Tool | 作用 / What it does |
|---|---|
| `tp_sessions` | 列出活跃会话与绑定关系 / List live sessions and bindings. |
| `tp_sessions_cleanup` | 清理已轮转出的旧会话 / Dispose rotated-out old sessions. |
| `tp_rotate` | 改用已存在的未绑定 GUI 会话 / Rebind to an existing unbound GUI session. |
| `tp_bind` | 修改已有条目的文档 / 目标 / 改前缀需 `confirm` / Patch documents / goal; prefix change needs `confirm`. |
| `tp_unbind` | 解除会话绑定 / Unbind the session. |

**配置与计划 / Config & planning**

| 工具 Tool | 作用 / What it does |
|---|---|
| `tp_config` | `get` / `set` / `instruction-generate` / `instruction-reset` / `enable` / `disable` / `guide`；任务绑定会话下只允许 `get` 与 `guide` / Read or change one entry's config. |
| `tp_plan` | 创建计划文档（先出可行性分析与问题，再写计划）/ Create the plan document via analysis → questions → plan. |
| `tp_rebind` | 接受改前缀后的缓存失效 / Accept a changed prefix (one cache miss). |

**状态查询 / Status**

| 工具 Tool | 作用 / What it does |
|---|---|
| `tp_status` | 单条 / 全部状态，含 hostStatus / 轮次 / 校验 / 阻塞 / 人工项 / Full state of one or all entries. |
| `tp_list` | 列出当前项目的条目 / List entries of the current project. |
| `tp_projects` | `list` / `select` / `add` / `remove` 项目登记 / Manage project registrations. |
| `tp_progress_read` | 读取条目进度文档尾部 / Read the tail of an entry's progress document. |

**纠偏、审批与通知 / Correction, approval & notifications**

| 工具 Tool | 作用 / What it does |
|---|---|
| `tp_correction` | 逐条目开关纠偏 LLM / Toggle per-entry correction LLM. |
| `tp_llm_probe` | 只读验证上游模型是否真会调 `read` 工具 / Read-only probe of model tool-calling. |
| `tp_autogate` | 显示 / 切换审批自动门与白黑名单 / Show or toggle the approval auto-gate. |
| `tp_notify_test` | 发飞书测试消息并报告缺失字段 / Send a Feishu test message. |
| `tp_notify_summary` | 发送任务摘要 / 分析报告 / Send a task-summary / analysis report. |

**协同 / Collaboration**

| 工具 Tool | 作用 / What it does |
|---|---|
| `tp_collab` | 只读查看或修改协同配置 / 令牌 / Read collaboration status or change its config / token. |

---

## 配置 Configuration

**中文**：全局开关（dry-run、轮询间隔、通知默认值）在 `cordis.patch.yml`。每个任务的设置存放在 `<project>/.dsh-task-pilot/projects/<id>.json`，并在 **设置 → 插件 → Task Pilot** 面板维护。

**EN**: Global switches (dry-run, poll interval, notification defaults) live in `cordis.patch.yml`. Per-task settings are stored under `<project>/.dsh-task-pilot/projects/<id>.json` and maintained in the **Settings → Plugins → Task Pilot** panel.

关键任务设置 / Key per-task settings:

- `goal` — 任务目标 / the task objective.
- `documents.progressPath` / `planPath` / `solutionPath` — 文档路径（相对项目目录）；进度文档必须已存在，插件只追加。/ Document paths (relative to the project directory); the progress document must already exist, the plugin only appends.
- `instruction` — 固定指令（`.dsh-task-pilot/instructions/` 下的文件）/ the fixed instruction (a file under `.dsh-task-pilot/instructions/`).
- `dispatch.mode` — `auto` 或 `manual` / `auto` or `manual`.
- `correction.enabled`、`plan.enabled`、`notify.feishu.enabled` — 可选功能（默认关闭）/ optional features (off by default).

**中文**：修改 `goal`、文档路径或指令会改变冻结的提示前缀；插件返回 `requiresConfirm: "CACHE-MISS"` 并要求确认后才重建前缀。

**EN**: Changing `goal`, document paths, or the instruction changes the frozen prompt prefix; the plugin returns `requiresConfirm: "CACHE-MISS"` and asks you to confirm before rebuilding.

---

## 进度标记格式 Progress marker format

**中文**：任务模型向进度文档追加如下段落：/ **EN**: The task model appends a section like this to the progress document:

```markdown
## 进度标记
- 完成进度：11/12 章节（92%）
- 已完成章节：A、B、C
- 未完事项：无
```

**中文**：插件解析**最后一个** `## 进度标记` 段；格式错误则不显示，而不是猜测数值。从未真正派发过的新任务不会显示别的任务的标记。/ **EN**: The plugin parses the **last** `## 进度标记` section; format errors yield no display rather than a guessed value. A new task that has never been dispatched will not show another task's marker.

> **注意 Note**：刻意共用同一进度文档的任务会看到彼此最新的标记，建议每个任务使用独立的进度文档。/ Tasks that intentionally share one progress document can see each other's latest marker — use one progress document per task.

---

## 典型工作流 Typical workflows

**中文**

1. 建任务 → 绑定会话 → 配好进度 / 计划文档与固定指令。
2. `tp_run start` 启动；插件把第一条指令注入会话。
3. 任务模型按指令推进，并周期性向进度文档追加 `## 进度标记`。
4. 插件按冷却 / 停摆 / 超时节奏派发下一条；可开纠偏、审批网关与通知。
5. 需要人工时写入标记，面板显示待办，人工处理后再继续。
6. 完成后写 `DONE` 或由人工 `tp_done`。

**EN**

1. Create an entry → bind a session → configure progress / plan documents and the fixed instruction.
2. `tp_run start`; the plugin injects the first instruction.
3. The task model advances and periodically appends `## 进度标记` to the progress document.
4. The plugin dispatches the next instruction on the cooldown / stall / timeout cadence; correction, approval gateway, and notifications are optional.
5. On human needs it writes a marker, the panel shows a to-do, and work resumes after handling.
6. Finish with `DONE` or a human `tp_done`.

---

## 故障排查 Troubleshooting / FAQ

**中文**

- **面板没显示完成进度？** 只有任务模型在进度文档写了合法 `## 进度标记`、且任务真正派发过才会显示；格式错或从未开工都不显示（这是有意设计，不是 bug）。
- **改了目标 / 文档后要做什么？** 插件返回 `requiresConfirm: "CACHE-MISS"`，确认一次缓存失效；任务绑定会话下需用未绑定会话或面板完成 `tp_config set`。
- **进度水位是什么？** 任务开始时进度文档的字数基线，仅用于增量读取；新任务若从未开工则为 0，不会继承别的任务。
- **想手动一步步推进？** 把 `dispatch.mode` 设为 `manual`，每次用 `tp_dispatch` 派发。
- **改前缀报错 / 提示 needsRebind？** 用 `tp_rebind confirm="CACHE-MISS"` 接受一次缓存失效。
- **飞书通知没到？** 用 `tp_notify_test` 看具体缺哪个字段（webhook / appId / appSecret / chatId）。

**EN**

- **No completion progress shown?** It appears only after the task model writes a valid `## 进度标记` and the task has actually been dispatched; invalid format or never-run tasks show nothing (intentional, not a bug).
- **Changed goal / documents, now what?** The plugin returns `requiresConfirm: "CACHE-MISS"`; confirm one cache miss. `tp_config set` needs an unbound session or the panel when task-bound.
- **What is the waterline?** The progress document's length baseline recorded at start, used only for incremental reads; a never-run new task stays at 0 and does not inherit another task's value.
- **Want step-by-step control?** Set `dispatch.mode` to `manual` and call `tp_dispatch` each time.
- **Prefix error / needsRebind?** Use `tp_rebind confirm="CACHE-MISS"` to accept one cache miss.
- **Feishu notification missing?** Run `tp_notify_test` to see which field is missing (webhook / appId / appSecret / chatId).

---

## 开发 Development

```bash
npm test       # node:test 测试套件（位于含完整 test/ 的开发仓库）/ node:test suite (in the dev repository with the full test/)
npm run lint   # eslint
```

**中文**：本仓库是可发布的插件 bundle（根目录 manifest + `lib/`、`client.js`、`locale/`、`assets/`）；完整测试框架与设计文档在上游开发仓库。

**EN**: This repository is the publishable plugin bundle (root manifest + `lib/`, `client.js`, `locale/`, `assets/`); the full test harness and design documents live in the upstream development repository.

---

## 许可证 License

[GPL-3.0-or-later](./LICENSE)。

**中文**：本插件通过 `cordis.patch.yml` 注入 DeepSeek Harness，仅依赖宿主的公开接口（注入的 `@deepseek-ai/*` UI 模块）。它是独立于 DeepSeek Harness 宿主的作品，宿主本身不受本许可证约束。

**EN**: This plugin is injected into DeepSeek Harness through `cordis.patch.yml` and depends only on the host's public interface (injected `@deepseek-ai/*` UI modules). It is a separate work from the DeepSeek Harness host; the host itself is not covered by this license.
