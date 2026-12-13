# Task Pilot（`dsh-task-pilot`）

> 一个用于 [DeepSeek Harness](https://github.com/deepseek-ai)（DSH）的插件 / A [DeepSeek Harness](https://github.com/deepseek-ai) (DSH) plugin.

**中文**：驱动"自管理项目"——监控每个项目的进度文档，把计划中的下一条固定指令派发到该项目专属的 DSH 会话，并可选地提供逐项目纠偏、审批网关以及飞书 / DSH 通知。

**EN**: Drives self-managed projects — it watches each project's progress document, dispatches the next fixed instruction into that project's own DSH session, and optionally provides per-project correction, an approval gateway, and Feishu / DSH notifications.

> 代码版本以 `package.json` 为准（当前 `0.4.158`）/ Code version is defined by `package.json` (currently `0.4.158`).

## 功能 Features

- **逐项目任务链 Per-project task chain** — 在同一项目目录下注册多个任务；每个任务拥有自己的会话、进度文档和固定指令前缀，互不覆盖。 / Register multiple tasks in one project directory; each owns its own session, progress document, and fixed instruction prefix, without overwriting one another.
- **进度监控 Progress monitoring** — 读取任务模型写入进度文档的 `## 进度标记` 段并在面板显示完成百分比。插件只解析和展示，绝不自行估算进度。 / Reads the `## 进度标记` section that the task model appends to the progress document and displays completion percentage. The plugin only parses and displays; it never estimates progress.
- **固定指令派发 Fixed-instruction dispatch** — 把计划中的下一条指令注入已绑定会话，支持冷却时间、静默停滞检测与人工超时提醒。 / Injects the next instruction from the plan into the bound session, with cooldown, silent-stall detection, and human-timeout reminders.
- **纠偏 / 计划 / 决策辅助 Correction / planning / decision helpers** — 可选的 LLM 驱动纠偏、计划校准与决策支持（默认全部关闭）。 / Optional LLM-driven course correction, plan calibration, and decision support (all off by default).
- **审批网关 Approval gateway** — 可选的复审模型，在执行 shell 操作前先读取命令 / 脚本文件。 / An optional review model that reads command / script files before allowing shell operations.
- **通知 Notifications** — 可选的飞书 webhook / 应用内人工请求通知。 / Optional Feishu webhook / in-app human-request notifications.
- **网页配置面板 Web config panel** — 在插件详情页管理任务条目、文档路径与开关。 / A plugin-detail page to manage entries, documents, and switches.

## 环境要求 Requirements

- Node.js `>= 20`
- DeepSeek Harness Desktop `>= 0.2.1`（插件注入 `@deepseek-ai/dsh-client-ui-renderer` 与 `@deepseek-ai/dsh-client-ui-conversation`，由宿主提供）/ (the plugin injects `@deepseek-ai/dsh-client-ui-renderer` and `@deepseek-ai/dsh-client-ui-conversation`, provided by the host)

## 安装 Installation

**中文**：从 DSH 插件市场搜索 **Task Pilot** 安装，或从源码安装：

**EN**: Install from the DSH plugin marketplace (search for **Task Pilot**), or from source:

1. 克隆本仓库。 / Clone this repository.
2. 在 DSH 会话中运行 `plugin_manager` → `install_bundle`，`target` 指向本仓库根目录（`package.json` 与 `cordis.patch.yml` 位于根目录）。 / In a DSH session, run `plugin_manager` → `install_bundle` and point `target` at this repository root (`package.json` and `cordis.patch.yml` live at the root).
3. 打开插件详情页，为你的项目目录注册一个任务。 / Open the plugin's detail panel and register a task for your project directory.

> 请勿手动编辑 `~/.dsh/profiles/<profile>/package.json` 或其 `cordis.patch.yml`。 / Do not manually edit `~/.dsh/profiles/<profile>/package.json` or its `cordis.patch.yml`.

## 配置 Configuration

**中文**：全局开关（dry-run、轮询间隔、通知默认值）在 `cordis.patch.yml`。每个任务的设置存放在 `<project>/.dsh-task-pilot/projects/<id>.json`，并在 **设置 → 插件 → Task Pilot** 面板维护。

**EN**: Global switches (dry-run, poll interval, notification defaults) live in `cordis.patch.yml`. Per-task settings are stored under `<project>/.dsh-task-pilot/projects/<id>.json` and maintained in the **Settings → Plugins → Task Pilot** panel.

关键任务设置 / Key per-task settings:

- `goal` — 任务目标 / the task objective.
- `documents.progressPath` / `planPath` / `solutionPath` — 文档路径（相对项目目录）；进度文档必须已存在，插件只向其追加。 / Document paths (relative to the project directory); the progress document must already exist, the plugin only appends to it.
- `instruction` — 固定指令（位于 `.dsh-task-pilot/instructions/` 下的文件）/ the fixed instruction (a file under `.dsh-task-pilot/instructions/`).
- `dispatch.mode` — `auto` 或 `manual` / `auto` or `manual`.
- `correction.enabled`、`plan.enabled`、`notify.feishu.enabled` — 可选功能（默认关闭）/ optional features (off by default).

**中文**：修改 `goal`、文档路径或指令会改变冻结的提示前缀；插件返回 `requiresConfirm: "CACHE-MISS"` 并要求确认后才重建前缀。

**EN**: Changing `goal`, document paths, or the instruction changes the frozen prompt prefix; the plugin returns `requiresConfirm: "CACHE-MISS"` and asks you to confirm before rebuilding the prefix.

### 进度标记格式 Progress marker format

**中文**：任务模型向进度文档追加如下段落：/ **EN**: The task model appends a section like this to the progress document:

```markdown
## 进度标记
- 完成进度：11/12 章节（92%）
- 已完成章节：A、B、C
- 未完事项：无
```

**中文**：插件解析**最后一个** `## 进度标记` 段；格式错误则不显示，而不是猜测数值。 / **EN**: The plugin parses the **last** `## 进度标记` section; format errors yield no display rather than a guessed value.

> **注意 Note**：由于标记从整份进度文档读取，刻意共用同一进度文档的任务会看到彼此最新的标记。建议每个任务使用独立的进度文档以避免此问题。 / Because the marker is read from the whole progress document, tasks that intentionally share one progress document can see each other's latest marker. Use one progress document per task to avoid this.

## 开发 Development

```bash
npm test       # node:test 测试套件（位于含完整 test/ 的开发仓库）/ node:test suite (in the dev repository with the full test/)
npm run lint   # eslint
```

**中文**：本仓库是可发布的插件 bundle（根目录 manifest + `lib/`、`client.js`、`locale/`、`assets/`）；完整测试框架与设计文档在上游开发仓库。

**EN**: This repository is the publishable plugin bundle (root manifest + `lib/`, `client.js`, `locale/`, `assets/`); the full test harness and design documents live in the upstream development repository.

## 许可证 License

[GPL-3.0-or-later](./LICENSE)。

**中文**：本插件通过 `cordis.patch.yml` 注入 DeepSeek Harness，仅依赖宿主的公开接口（注入的 `@deepseek-ai/*` UI 模块）。它是独立于 DeepSeek Harness 宿主的作品，宿主本身不受本许可证约束。

**EN**: This plugin is injected into DeepSeek Harness through `cordis.patch.yml` and depends only on the host's public interface (injected `@deepseek-ai/*` UI modules). It is a separate work from the DeepSeek Harness host; the host itself is not covered by this license.
