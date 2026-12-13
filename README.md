# Task Pilot (`dsh-task-pilot`)

A [DeepSeek Harness](https://github.com/deepseek-ai) (DSH) plugin that drives self-managed projects: it watches each project's progress document, dispatches the next fixed instruction into that project's own DSH session, and optionally applies per-project correction and Feishu/DSH notifications.

> Code version is defined by `package.json` (currently `0.4.158`).

## Features

- **Per-project task chain** — register multiple tasks in the same project directory; each owns its own session, progress document, and fixed instruction prefix. Tasks do not overwrite one another.
- **Progress monitoring** — reads the `## 进度标记` section that the task model appends to the progress document and displays completion percentage in the plugin panel. The plugin only parses and displays; it never estimates progress itself.
- **Fixed-instruction dispatch** — injects the next instruction from the plan into the bound session, with cooldown, silent-stall detection, and human-timeout reminders.
- **Correction / planning / decision helpers** — optional LLM-driven course correction, plan calibration, and decision support (all off by default).
- **Approval gateway** — an optional review model that reads command/script files before allowing shell operations.
- **Notifications** — optional Feishu webhook / in-app human-request notifications.
- **Web config panel** — a plugin-detail page to manage entries, documents, and switches.

## Requirements

- Node.js `>= 20`
- DeepSeek Harness Desktop `>= 0.2.1` (the plugin injects `@deepseek-ai/dsh-client-ui-renderer` and `@deepseek-ai/dsh-client-ui-conversation`, which the host provides)

## Installation

Install from the DSH plugin marketplace (search for **Task Pilot**), or install from source:

1. Clone this repository.
2. In a DSH session, run `plugin_manager` → `install_bundle` and point `target` at this repository root (the manifest `package.json` and `cordis.patch.yml` live at the root).
3. Open the plugin's detail panel and register a task for your project directory.

Do not manually edit `~/.dsh/profiles/<profile>/package.json` or its `cordis.patch.yml`.

## Configuration

Global switches (dry-run, poll interval, notification defaults) live in `cordis.patch.yml`. Per-task settings are stored under `<project>/.dsh-task-pilot/projects/<id>.json` and maintained in the **Settings → Plugins → Task Pilot** panel.

Key per-task settings:

- `goal` — the task objective.
- `documents.progressPath` / `planPath` / `solutionPath` — document paths (relative to the project directory). The progress document must already exist; the plugin only appends to it.
- `instruction` — the fixed instruction (a file under `.dsh-task-pilot/instructions/`).
- `dispatch.mode` — `auto` or `manual`.
- `correction.enabled`, `plan.enabled`, `notify.feishu.enabled` — optional features (off by default).

Changing `goal`, document paths, or the instruction changes the frozen prompt prefix; the plugin returns `requiresConfirm: "CACHE-MISS"` and asks you to confirm before rebuilding the prefix.

### Progress marker format

The task model appends a section like this to the progress document:

```markdown
## 进度标记
- 完成进度：11/12 章节（92%）
- 已完成章节：A、B、C
- 未完事项：无
```

The plugin parses the **last** `## 进度标记` section. Format errors yield no display rather than a guessed value.

> Note: because the marker is read from the whole progress document, tasks that intentionally share a single progress document can see each other's latest marker. Keep one progress document per task to avoid this.

## Development

```bash
npm test       # node:test suite (in the original project's test/ directory)
npm run lint   # eslint
```

This repository is the publishable plugin bundle (root manifest + `lib/`, `client.js`, `locale/`, `assets/`). The test harness and additional design documents live in the upstream development repository.

## License

[GPL-3.0-or-later](./LICENSE).

This plugin is injected into DeepSeek Harness through `cordis.patch.yml` and depends only on the host's public interface (`@deepseek-ai/*` injected UI modules). It is a separate work from the DeepSeek Harness host; the host itself is not covered by this license.
