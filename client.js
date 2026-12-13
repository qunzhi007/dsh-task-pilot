/**
 * client.js — 「设置 → 插件 → Task Pilot 详情页」配置面板。
 *
 * 装配（官方 ui-plugin.md / dsh-zcode-startplan 实证）：
 *   - window.__ModuleLoader__.load({ id: <包名>, factory(require){…} })
 *   - React 来自浏览器模块表 require('react')，不自带、不走 CDN
 *   - ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({name,key}, Panel))
 *     key 必须等于 npm 包名（宿主用 entryKey: pkg.name 派发）
 *   - 同源 fetch /api/dsh-task-pilot/*，凭据只在 Host 侧脱敏回显
 *
 * 核心交互：**选中哪个项目条目，下面整组配置（含文档选择）就切到那一条**。
 * 同一项目目录可重复登记，用 displayName 区分并行任务。
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-task-pilot',
  factory(require) {
    const React = require('react')
    const hRaw = React.createElement
    const { useCallback, useEffect, useMemo, useState, useRef } = React

    /* v0.4.21（用户指令④）：悬停提示此前只覆盖顶栏 4 个按钮，其余按钮/功能控件没有 title。
     * 这里包一层 createElement：凡是 <button>（以及带 onClick 的可点控件）没有显式 title 时，
     * 按「按钮文案」从 HINTS 表自动补一条中文功能说明；已有 title 的一律不动。
     * 好处：新增按钮只要文案命中 HINTS 就自动有提示，不必逐处手写。 */
    const HINTS = {
      '刷新': '重新读取插件状态（不改任何配置）',
      '刷新模型目录': '重新从宿主读取可用模型列表，供纠偏/代答选择',
      '开始': '启动任务链：向绑定会话派发第一轮固定指令并开始按轮推进',
      '暂停': '只冻结后续派发：当前轮跑完不再派下一轮；正在跑的那一轮跑完前继续审批代答，跑完后交还 DSH；轮末纠偏/计划校准照常',
      '继续': '恢复派发：从暂停/等待人工处继续派发下一轮指令',
      '停止': '作废待派发指令并回到初始状态，主按钮恢复为「开始」',
      '派发下一步': '一次性手动派发下一轮固定指令，不改变开始/暂停/停止的运行状态',
      '汇总分析发飞书': '由复审模型把本任务全貌写成分析（连同原样数据）强制推送到飞书；模型没写成就发模板汇总（需已配置通知）',
      '查看本任务日志': '读取本任务最近的权限代答 / 纠偏 / 阻塞点日志（最近 200 条）',
      '重新加载': '重新读取本任务运行日志',
      '手动解绑': '解除本会话与任务的绑定，回到任务初始页；不会删除任何文档',
      '解除绑定': '解除本会话与任务的绑定，回到任务初始页；不会删除任何文档',
      '绑定当前会话到此任务': '把当前对话绑定为这个任务的执行会话，之后派发都发到这里',
      '新建会话并打开项目总管': '新建一个 GUI 可见会话并绑定/换绑当前任务，然后切换到该会话（标签页可见）',
      '设为当前': '把该条目设为插件当前操作的条目（只影响面板默认选中，不影响运行）',
      '传送': '切换到该任务已绑定的执行会话（主区域跳转；失败时复制 sessionId）',
      '启用': '重新启用该任务条目，让插件继续调度它',
      '停用': '暂停调度该任务条目（不停止会话、不删文档），可随时重新启用',
      '新增条目': '把填写的项目目录登记为一个新任务条目（同目录可重复登记）',
      '删除选中': '只移除插件里的任务登记，不删除方案/计划/进度文档，也不关闭对话',
      '浏览添加项目目录': '打开系统目录选择器，选中的目录会登记为任务条目',
      '保存配置': '把本页改动写回该任务条目配置；固定指令变更会自动重建前缀',
      '重置模板': '把固定指令恢复为内置模板（保存后自动重建前缀，需确认 CACHE-MISS）',
      '清理旧会话（预览）': '只预览：列出该任务轮换产生、可安全 dispose 的旧会话，不实际处理',
      '确认清理': '真正 dispose 预览里列出的旧会话；当前绑定会话与其他任务绝不触碰',
      '立即交棒给对端': '把串行令牌交给协同对端，并立即派发对端一轮',
      '抢回令牌': '把串行令牌从对端抢回本方，之后由本方推进',
      '迁移旧格式为小节': '把历史单行协同需求一次性转成带状态标题的小节；只改结构，不动编号与提出方',
      '发送测试': '向已配置的飞书渠道发一条测试消息，验证 webhook/签名是否正确',
      '测试通知': '向已配置的飞书渠道发一条测试消息，验证 webhook/签名是否正确',
      '项目总管': '打开「项目总管」标签页：任务绑定、开始/暂停、纠偏、代答日志与配置',
      '取消': '取消当前操作，不写入任何改动',
      '确认': '确认执行该操作',
      '批准一次': '确认后会通知任务模型原样重发这条命令；30 分钟内重发放行一次',
      '保存': '保存当前改动',
    }
    const h = (type, props, ...children) => {
      if (props && typeof props === 'object' && !props.title) {
        // ① 按钮：按文案查 HINTS
        if (type === 'button') {
          const text = children.length === 1 && typeof children[0] === 'string' ? children[0].trim() : ''
          const hit = text && HINTS[text]
          if (hit) return hRaw(type, { ...props, title: hit }, ...children)
        }
        /* ② v0.4.23（用户指令③「各个控件都要添加悬停，包括设置说明」）：
         * 表单控件没有显式 title 时，用 placeholder / aria-label / value 兜底，
         * 至少让鼠标悬停有反馈，不再出现「这个框是干什么的」的无提示控件。 */
        if (type === 'select' || type === 'input' || type === 'textarea') {
          const fb = props.placeholder || props['aria-label'] || ''
          if (fb) return hRaw(type, { ...props, title: String(fb) }, ...children)
        }
      }
      return hRaw(type, props, ...children)
    }

    const SLOT = 'plugins.bundle.config'
    const BUNDLE_KEY = '@local/dsh-task-pilot'
    const API = '/api/dsh-task-pilot'
    const EVENTS = [
      ['human_request', '请求人工'], ['done', '任务完成'], ['stalled', '静默停摆'],
      ['error', '链路异常'], ['correction', '已纠偏'], ['parallel_assist', '并行协助'], ['timeout', '人工超时'],
      ['disk-low', '磁盘不足'],
    ]

    const CSS = `
      /* v0.4.9：面板样式与新中间栏卡片风融合（圆角 10 / 分区标题 / stat 宫格）。 */
      .tp{display:flex;flex-direction:column;gap:12px;width:100%;min-width:0;color:var(--dsw-alias-label-primary);font-size:12.5px;line-height:18px}
      .tp-row{display:flex;flex-wrap:wrap;align-items:center;gap:8px;min-width:0}
      .tp-title{margin:0;font-size:13px;font-weight:600;line-height:20px}
      .tp-muted{color:var(--dsw-alias-label-tertiary);font-size:11.5px;word-break:break-word;min-width:0;line-height:17px}
      /* v0.4.36：所有悬停提示统一为「一个 ? 图标」——不再有带虚线下划线的文字标签。
       * .tp-tip 是唯一提示样式；Hint 组件已改为复用它（label 并入 title 前缀）。 */
      .tp-tip{display:inline-flex;align-items:center;justify-content:center;width:14px;height:14px;margin-left:5px;border-radius:50%;border:1px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-tertiary);font-size:10px;line-height:12px;cursor:help;user-select:none;flex:none;vertical-align:middle}
      .tp-tip:hover,.tp-tip:focus{color:var(--dsw-alias-state-business-primary);border-color:var(--dsw-alias-state-business-primary);outline:none}
      .tp-spacer{flex:1}
      .tp-btn{font:inherit;cursor:pointer;border:1px solid var(--dsw-alias-border-l2);border-radius:7px;color:var(--dsw-alias-label-primary);background:transparent;padding:5px 12px;font-size:12px;line-height:18px;flex:none}
      .tp-btn:hover:enabled{background:var(--dsw-alias-interactive-bg-hover)}
      .tp-btn:disabled{cursor:default;opacity:.5}
      .tp-btn[data-primary=true]{border-color:var(--dsw-alias-state-business-primary);color:var(--dsw-alias-state-business-primary);font-weight:600}
      .tp-btn[data-danger=true]{color:var(--dsw-alias-label-danger)}
      .tp-btn[data-warn=true]{border-color:var(--dsw-alias-label-danger);color:var(--dsw-alias-label-danger);font-weight:600}
      .tp-badge-danger{display:inline-flex;min-width:18px;height:18px;padding:0 5px;border:0;border-radius:999px;background:var(--dsw-alias-label-danger);color:#fff;font:inherit;font-size:11px;font-weight:700;line-height:18px;justify-content:center;align-items:center;cursor:pointer;vertical-align:middle}
      .tp-card{display:flex;flex-direction:column;gap:10px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);border-radius:10px;padding:12px;min-width:0}
      .tp-card[data-active=true]{border-color:var(--dsw-alias-state-business-primary)}
      .tp-group{display:flex;flex-direction:column;gap:6px;border-top:1px solid var(--dsw-alias-border-l2);padding-top:8px;margin-top:0;min-width:0}
      .tp-group>summary{cursor:pointer;font-weight:600;font-size:12.5px}
      .tp-section-label{font-size:10.5px;font-weight:600;color:var(--dsw-alias-label-tertiary);letter-spacing:.04em;text-transform:uppercase}
      .tp-field{display:flex;flex-direction:column;gap:3px;min-width:180px;flex:1}
      .tp-field>label{color:var(--dsw-alias-label-secondary);font-size:11.5px}
      .tp-input,.tp-select,.tp-textarea{font:inherit;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l2);border-radius:7px;padding:5px 8px;width:100%;box-sizing:border-box;min-width:0}
      .tp-input:focus,.tp-textarea:focus,.tp-select:focus{outline:none;border-color:var(--dsw-alias-state-business-primary)}
      .tp-textarea{min-height:150px;resize:vertical;font-family:var(--dsw-font-mono,monospace);font-size:11.5px;line-height:16px}
      .tp-check{display:inline-flex;align-items:center;gap:5px;font-size:12px;white-space:nowrap}
      .tp-err{color:var(--dsw-alias-label-danger);margin:0;font-size:12px;word-break:break-word}
      .tp-ok{color:var(--dsw-alias-state-success-primary);margin:0;font-size:12px;word-break:break-word}
.tp-plan{display:flex;flex-direction:column;gap:8px;border:1px dashed var(--dsw-alias-border-l1);border-radius:8px;padding:10px;margin:6px 0}
.tp-plan-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.tp-plan-q{display:flex;flex-direction:column;gap:6px;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;padding:8px}
.tp-plan-q-title{font-weight:600}
.tp-plan-opt{display:flex;align-items:flex-start;gap:6px;cursor:pointer}
.tp-plan-list{margin:0;padding-left:18px;font-size:12px}
      .tp-warn{color:var(--dsw-alias-label-warning,var(--dsw-alias-label-danger));margin:0;font-size:12px;word-break:break-word}
      /* v0.4.35：附加只读参考「＋」多选选择器 */
      .tp-refpicker{display:flex;flex-direction:column;gap:8px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;padding:9px 10px;background:var(--dsw-alias-bg-layer-2);min-width:0}
      .tp-refpicker-head,.tp-refpicker-foot{display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:12px}
      .tp-refpicker-list{display:flex;flex-direction:column;gap:3px;max-height:200px;overflow:auto;padding:6px 8px;border:1px solid var(--dsw-alias-border-l1);border-radius:6px;background:var(--dsw-alias-bg-layer-1)}
      .tp-refpicker-item{display:flex;align-items:center;gap:7px;font-size:12px;cursor:pointer;padding:2px 0;word-break:break-all}
      .tp-refpicker-item input{margin:0;flex:none}
      .tp-refpicker-add{font-weight:600;font-size:15px;line-height:1;padding:2px 9px}
      /* v0.4.45（用户反馈「展开后旁边的字段也会跟着调整位置」）：文档选择器必须是**上层浮层**，
       * 不能作为 flex 子项参与布局。字段容器 position:relative 作锚点，浮层 absolute 覆盖在其下方。 */
      .tp-docfield{position:relative;flex:1;min-width:0}
      .tp-docpicker-pop{position:absolute;top:100%;left:0;right:0;z-index:60;margin-top:4px;
        box-shadow:0 8px 24px rgba(0,0,0,.28);border-radius:8px;background:var(--dsw-alias-bg-layer-1)}
      .tp-docpicker-pop .tp-refpicker{border-radius:8px;background:var(--dsw-alias-bg-layer-1)}
      .tp-docpicker-pop .tp-refpicker-list{max-height:260px}
      .tp-entries{display:flex;flex-direction:column;gap:6px;max-height:220px;overflow:auto}
      .tp-entry{display:flex;align-items:center;gap:8px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;padding:7px 10px;cursor:pointer;background:transparent;color:inherit;text-align:left;width:100%;font:inherit}
      .tp-entry:hover{background:var(--dsw-alias-interactive-bg-hover)}
      .tp-entry[data-active=true]{border-color:var(--dsw-alias-state-business-primary);background:transparent}
      .tp-dot{width:7px;height:7px;border-radius:50%;background:var(--dsw-alias-label-tertiary);flex:none}
      .tp-dot[data-on=true]{background:var(--dsw-alias-state-success-primary)}
      .tp-tag{display:inline-flex;border:1px solid var(--dsw-alias-border-l2);border-radius:999px;padding:1px 8px;font-size:10.5px;line-height:16px;color:var(--dsw-alias-label-secondary);flex:none;white-space:nowrap}
      .tp-kv{display:grid;grid-template-columns:130px 1fr;gap:3px 10px;font-size:12px}
      .tp-kv>span:nth-child(odd){color:var(--dsw-alias-label-tertiary)}
      .tp-kv>span:nth-child(even){word-break:break-word}
      .tp-stat-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(118px,1fr));gap:8px}
      .tp-stat{border:1px solid var(--dsw-alias-border-l2);border-radius:8px;padding:8px 10px;background:var(--dsw-alias-bg-layer-2)}
      .tp-stat-k{font-size:10.5px;color:var(--dsw-alias-label-tertiary)}
      .tp-stat-v{font-size:13px;font-weight:600;margin-top:2px;word-break:break-word}
      @media (max-width:560px){.tp-field{min-width:100%}.tp-kv{grid-template-columns:96px 1fr}}
    `

    /* v0.4.6 中间栏标签页专用样式：与配置面板共用设计 token，独立渲染也能生效。 */
    const DESK_CSS = `
      .tpdesk{display:flex;flex-direction:column;gap:14px;height:100%;overflow:auto;padding:24px clamp(20px,4vw,44px);box-sizing:border-box;color:var(--dsw-alias-label-primary);font-size:12.5px;line-height:18px}
      .tpdesk-head{display:flex;align-items:center;gap:12px;flex-wrap:wrap}
      .tpdesk-title{margin:0;font-size:15px;font-weight:600;line-height:22px}
      .tpdesk-sub{color:var(--dsw-alias-label-tertiary);font-size:11.5px}
      .tpdesk-spacer{flex:1}
      /* v0.4.20（用户指令⑤）：悬停提示——常驻只有一个「?」小按钮，鼠标悬停才展开使用说明浮层，界面保持干净 */
      .tpdesk-help{position:relative;display:inline-flex;align-items:center;justify-content:center;width:20px;height:20px;border-radius:50%;border:1px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-tertiary);font-size:11px;cursor:help;flex:none;user-select:none}
      .tpdesk-help:hover{border-color:var(--dsw-alias-state-business-primary);color:var(--dsw-alias-state-business-primary)}
      .tpdesk-help-body{display:none;position:absolute;right:0;top:26px;z-index:60;width:min(340px,80vw);max-height:340px;overflow:auto;padding:12px 14px;border:1px solid var(--dsw-alias-border-l1);border-radius:10px;background:var(--dsw-alias-bg-layer-2);box-shadow:0 8px 24px rgba(0,0,0,.22);color:var(--dsw-alias-label-primary);font-size:11.5px;line-height:1.7;white-space:normal;font-weight:400}
      .tpdesk-help:hover .tpdesk-help-body,.tpdesk-help:focus-within .tpdesk-help-body{display:block}
      .tpdesk-help-body b{display:block;margin:6px 0 2px;color:var(--dsw-alias-label-secondary)}
      .tpdesk-help-body div{margin:2px 0}
      .tpdesk-banner{display:flex;align-items:center;gap:10px;border:1px solid var(--dsw-alias-border-l1);border-radius:10px;padding:10px 14px;background:var(--dsw-alias-bg-layer-1)}
      .tpdesk-banner[data-tone=ok]{border-color:var(--dsw-alias-state-success-primary);border-left-width:3px}
      .tpdesk-banner[data-tone=warn]{border-color:var(--dsw-alias-label-warning,var(--dsw-alias-border-l3));border-left-width:3px}
      .tpdesk-banner[data-tone=err]{border-color:var(--dsw-alias-label-danger);border-left-width:3px}
      .tpdesk-ico{width:8px;height:8px;border-radius:50%;flex:none;background:var(--dsw-alias-label-tertiary)}
      .tpdesk-banner[data-tone=ok] .tpdesk-ico{background:var(--dsw-alias-state-success-primary)}
      .tpdesk-banner[data-tone=warn] .tpdesk-ico{background:var(--dsw-alias-label-warning,var(--dsw-alias-label-tertiary))}
      .tpdesk-banner[data-tone=err] .tpdesk-ico{background:var(--dsw-alias-label-danger)}
      .tpdesk-banner-text{flex:1;min-width:0;word-break:break-word}
      .tpdesk-grid{display:grid;grid-template-columns:minmax(220px,300px) 1fr;gap:14px;align-items:start;min-height:0}
      @media (max-width:760px){.tpdesk-grid{grid-template-columns:1fr}}
      .tpdesk-panel{border:1px solid var(--dsw-alias-border-l1);border-radius:10px;background:var(--dsw-alias-bg-layer-1);padding:12px;min-width:0}
      .tpdesk-panel-title{display:flex;align-items:center;gap:8px;font-size:12px;font-weight:600;margin:0 0 10px;color:var(--dsw-alias-label-secondary)}
      .tpdesk-count{font-size:11px;color:var(--dsw-alias-label-tertiary);font-weight:400}
      .tpdesk-entries{display:flex;flex-direction:column;gap:6px;max-height:340px;overflow:auto}
      .tpdesk-entry{display:flex;flex-direction:column;gap:4px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;padding:9px 11px;cursor:pointer;background:transparent;color:inherit;text-align:left;width:100%;font:inherit}
      .tpdesk-entry:hover{background:var(--dsw-alias-interactive-bg-hover)}
      .tpdesk-entry[data-active=true]{border-color:var(--dsw-alias-state-business-primary)}
      .tpdesk-entry-top{display:flex;align-items:center;gap:7px;min-width:0}
      .tpdesk-entry-name{font-weight:600;flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
      .tpdesk-entry-meta{display:flex;gap:10px;color:var(--dsw-alias-label-tertiary);font-size:11px;padding-left:15px;flex-wrap:wrap}
      .tpdesk-badge{display:inline-flex;align-items:center;gap:4px;border-radius:999px;padding:1px 8px;font-size:10.5px;line-height:16px;border:1px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-secondary);white-space:nowrap;flex:none}
      .tpdesk-badge[data-on=run]{border-color:var(--dsw-alias-state-success-primary);color:var(--dsw-alias-state-success-primary)}
      .tpdesk-badge[data-on=wait]{border-color:var(--dsw-alias-label-warning,var(--dsw-alias-border-l3));color:var(--dsw-alias-label-warning,var(--dsw-alias-label-secondary))}
      /* v0.4.26：tpdesk-detail-head/name 已随 statusStrip 删除（无使用者）。 */
      /* v0.4.27：多页签栏（总览/运行/任务/设置），样式对齐主理鱼插件的胶囊页签。 */
      .tpdesk-tabs{display:flex;gap:4px;border:1px solid var(--dsw-alias-border-l2);border-radius:10px;padding:4px;background:var(--dsw-alias-bg-layer-2)}
      .tpdesk-tab{flex:1;text-align:center;border:1px solid var(--dsw-alias-border-l2);border-radius:7px;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12.5px;line-height:26px;padding:0 10px;cursor:pointer;white-space:nowrap;transition:background .12s,border-color .12s,color .12s}
      .tpdesk-tab:hover{color:var(--dsw-alias-label-primary)}
      .tpdesk-tab[data-active=true]{background:var(--dsw-alias-bg-layer-1);border-color:var(--dsw-alias-state-business-primary);border-width:1.5px;color:var(--dsw-alias-state-business-primary);font-weight:700;cursor:default;box-shadow:0 0 0 2px rgba(64,158,255,.22)}
      /* v0.4.27：任务页/设置页共用同一份完整配置 Panel，用 data-configpage + data-group 过滤分组，
       * 避免为每页复制一份 Panel。任务页 = 结构配置；设置页 = 模型与通知。
       * 「保存配置」按钮和「技术信息」不在 tp-group 里，两页都会显示（保存按钮两页都需要）。 */
      /* v0.4.41（用户反馈③）：辅助页只放模型/纠偏/代答/通知/裁决，不再显示
       * 「显示名/任务目标/文档绑定/固定指令/派发会话」这些任务结构项——它们只在任务页设置，
       * 两页都放容易冲突。 */
      [data-configpage='settings'] [data-group='basics'],
      [data-configpage='settings'] [data-group='docs'],
      [data-configpage='settings'] [data-group='instruction'],
      [data-configpage='settings'] [data-group='dispatch'],
      [data-configpage='settings'] [data-group='session'],
      [data-configpage='settings'] [data-group='collab'],
      [data-configpage='task'] [data-group='model'],
      [data-configpage='task'] [data-group='correction'],
      [data-configpage='task'] [data-group='autogate'],
      [data-configpage='task'] [data-group='notify'],
       /* v0.4.90（用户 2026-11-14 反馈）：计划校准 / 阻塞点裁决同属辅助语义，
        * 之前漏写进任务页隐藏规则，任务页仍显示这两组辅助内容。补齐后两页零重复。 */
       [data-configpage='task'] [data-group='plan'],
       [data-configpage='task'] [data-group='decision'],
      [data-configpage='settings'] [data-group='collab'],
      [data-configpage='settings'] [data-group='docs'],
      [data-configpage='settings'] [data-group='instruction'],
      [data-configpage='settings'] [data-group='dispatch'],
      [data-configpage='settings'] [data-group='session']{display:none}
      /* v0.4.41（用户反馈「辅助页仍有当前配置/显示名/任务目标」）：
       * 这段内容在任务页与辅助页是**同一个 Panel 渲染两份**（configPage 用 data-configpage 区分），
       * 靠 [data-configpage] [data-group] 规则过滤。之前给 basics 写了内联 display:contents，
       * 内联样式优先级高于 CSS 选择器，把 display:none 覆盖掉了 → 辅助页一直显示。
       * 现在改为 class 提供布局（类选择器优先级 0,1,0 低于属性选择器 0,2,0），隐藏规则可生效。 */
      .tp-basics-wrap{display:flex;flex-direction:column;gap:10px;min-width:0}
      .tpdesk-section{border-top:1px solid var(--dsw-alias-border-l2);padding-top:10px;margin-top:10px}
      .tpdesk-label{font-size:10.5px;font-weight:600;color:var(--dsw-alias-label-tertiary);letter-spacing:.04em;margin-bottom:7px;text-transform:uppercase}
      .tpdesk-stat-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(118px,1fr));gap:8px}
      .tpdesk-stat{border:1px solid var(--dsw-alias-border-l2);border-radius:8px;padding:8px 10px;background:var(--dsw-alias-bg-layer-2)}
      .tpdesk-stat-k{font-size:10.5px;color:var(--dsw-alias-label-tertiary)}
      .tpdesk-stat-v{font-size:13px;font-weight:600;margin-top:2px;word-break:break-word}
      .tpdesk-actions{display:flex;flex-wrap:wrap;gap:7px}
      .tpdesk-panel[data-top=true]{border-color:var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-2)}
      .tpdesk-btn{font:inherit;cursor:pointer;border:1px solid var(--dsw-alias-border-l3);border-radius:7px;color:var(--dsw-alias-label-primary);background:transparent;padding:5px 12px;font-size:12px;line-height:18px;flex:none}
      .tpdesk-btn:hover:enabled{background:var(--dsw-alias-interactive-bg-hover)}
      .tpdesk-btn:disabled{cursor:default;opacity:.5}
      .tpdesk-btn[data-primary=true]{border-color:var(--dsw-alias-state-business-primary);color:var(--dsw-alias-state-business-primary);font-weight:600}
      .tpdesk-btn[data-danger=true]{color:var(--dsw-alias-label-danger)}
      .tpdesk-hint{color:var(--dsw-alias-label-tertiary);font-size:11.5px;line-height:17px}
      .tpdesk-empty{padding:24px 8px;text-align:center;color:var(--dsw-alias-label-tertiary);font-size:12px}
      .tpdesk-mono{font-family:var(--dsw-font-mono,monospace);font-size:11px}
      .tpdesk-input{font:inherit;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l2);border-radius:7px;padding:6px 9px;width:100%;box-sizing:border-box;min-width:0}
      .tpdesk-input:focus{outline:none;border-color:var(--dsw-alias-state-business-primary)}
      .tpdesk-stack{display:flex;flex-direction:column;gap:12px;min-width:0}
      .tpdesk-config{margin-top:2px}
      /* 内嵌配置面板沿用配置页 .tp-* 样式；卡片在窄列里放开最大宽度限制。 */
      .tpdesk-config .tp{width:100%}
      .tpdesk-config .tp-card{max-width:none}
    `

    const CLIENT_VERSION = '0.4.158'

    /* v0.4.19z-7（用户 2026-11-10 要求）：运行日志按类别筛选。
     * 用户原话：「我没法区分那个是纠偏、哪个是代答、哪个是阻塞。加个下拉菜单选择然后单独筛选检查」
     * 一次取回全部类别，切换下拉只在前端过滤，不再重复请求后端。 */
    /* v0.4.36：计划校准（plan-calibration）加入日志筛选与配色。 */
    /* v0.4.46（用户反馈「运行日志都没有更新」）：
     * 原清单缺 run-control / aborted / human_request / error / config-write / unbind / rebind 等，
     * 恰好把「为什么转人工、什么时候暂停/恢复」这些最该看的记录过滤掉了。补全。 */
    const LOG_KINDS = ['gate', 'gate-advice', 'correction', 'plan-calibration', 'blocking', 'model-usage',
      'run-control', 'aborted', 'human_request', 'error', 'timeout', 'stalled',
      'config-write', 'unbind', 'rebind', 'injected', 'session-rotate', 'stall-recover', 'defer-dispatch', 'gate-terminal', 'empty-round-notify']
    const LOG_FILTER_OPTIONS = [
      { value: '', label: '全部（代答 + 纠偏 + 计划校准 + 阻塞）' },
      { value: 'gate', label: '代答 · gate（放行/拒绝/转人工）' },
      { value: 'gate-advice', label: '裁决 · gate-advice（人工裁决授权）' },
      { value: 'model-usage', label: '用量 · model-usage（分析模型逐笔 token）' },
      { value: 'gate-terminal', label: '终止 · gate-terminal（门禁终止性拒绝→转人工）' },
      { value: 'correction', label: '纠偏 · correction' },
      { value: 'plan-calibration', label: '计划校准 · plan-calibration' },
      { value: 'blocking', label: '阻塞 · blocking' },
      /* v0.4.94（用户需求「点击人工待办宫格打开代办内容」）：人工请求事件行入列。
       * LOG_KINDS 已含 human_request（v0.4.46），但筛选下拉一直没给它入口——
       * 待办宫格点击后预选此类别，请求原文（text+question）在行展开里可读。 */
      { value: 'human_request', label: '人工待办 · human_request（请求原文与上下文）' },
    ]
    // 单类别配色：代答=黄、纠偏=绿、计划校准=蓝、阻塞=红。与两个视图共用，避免各写一份。
    function logKindColor(kind) {
      if (kind === 'blocking') return 'var(--dsw-alias-label-danger)'
      if (kind === 'gate-advice') return 'var(--dsw-alias-state-business-primary)'
      if (kind === 'model-usage') return 'var(--dsw-alias-label-secondary)'
      if (kind === 'gate-terminal') return 'var(--dsw-alias-label-danger)'
      if (kind === 'correction') return 'var(--dsw-alias-label-success)'
      if (kind === 'plan-calibration') return 'var(--dsw-alias-state-business-primary)'
      return 'var(--dsw-alias-label-warn)'
    }
    /* v0.4.41（用户 2026-11-13「这些异常申请在日志中标红显示注意查看记录就可以」）：
     * gate 行按 outcome 三级着色——
     *   danger（红）：rejected / error / budget-exceeded / args-unavailable → 需人工查看记录；
     *   warn（黄）：to-human（humanFallback 模式才有）；
     *   默认灰：allowed-once（常规放行，不打扰）。
     * 返回 { color, flag }，flag 为行首红标文案。 */
    function gateRowSeverity(r) {
      const o = String(r.outcome || '')
      if (o === 'rejected' || o === 'error') return { color: 'var(--dsw-alias-label-danger)', flag: '⚠ 需查看' }
      if (o === 'budget-exceeded' || o === 'args-unavailable') return { color: 'var(--dsw-alias-label-danger)', flag: '⚠ 需查看' }
      if (o === 'to-human') return { color: 'var(--dsw-alias-label-warn)', flag: '⚖ 转人工' }
      return { color: '', flag: '' }
    }
    // 类别下拉 + 计数：日志卡片的公共头部（两个 slot 视图共用同一套行为）。
    function logKindSelect(value, onChange) {
      return h('select', {
        className: 'tp-select',
        title: '按类别筛选运行日志：代答（gate）/ 纠偏（correction）/ 计划校准（plan-calibration）/ 阻塞（blocking）',
        style: { flex: '0 0 auto', minWidth: 210, maxWidth: 260 },
        value: value || '',
        onChange: (e) => onChange(e.target.value),
      }, LOG_FILTER_OPTIONS.map(o => h('option', { key: o.value || 'all', value: o.value }, o.label)))
    }
    // 按当前选中类别过滤；空 = 全部。
    // v0.4.27（用户第 7 轮反馈①）：日志**倒序**显示——最新的在最上面。
    // 后端按文件顺序返回（最旧在前），这里统一反转；两个日志视图共用本函数，行为一致。
    function filterLogRows(rows, kind) {
      const list = Array.isArray(rows) ? rows : []
      const filtered = kind ? list.filter(r => String(r.kind || '') === kind) : list
      return [...filtered].reverse()
    }
    // 一条日志的可读摘要：不同 kind 把关键字段放前面，避免只看到 JSON。
    // v0.4.19z-11：correction 行优先显示 verdict（模型具体结论）。
    // v0.4.20：优先显示「第 N 轮」轮次说明（用户要求按轮数纠偏、后面显示第几轮）。
    function logRowText(r) {
      if (r.kind === 'correction' && r.roundText) return String(r.roundText).slice(0, 240) + (r.verdict ? '｜' + String(r.verdict).slice(0, 160) : '')
      // v0.4.36：计划校准行优先显示「第 N 轮计划校准」+ 建议调整项。
      if (r.kind === 'plan-calibration') {
        const head = r.roundText ? String(r.roundText) : '计划校准'
        const detail = r.suggestion || r.reason || r.outcome || ''
        return head.slice(0, 120) + (detail ? '｜' + String(detail).slice(0, 160) : '')
      }
      /* v0.4.93（T-48，负责人反馈「injected 是什么看不懂」）：派发链类事件专述人话。
       * 此前 injected/defer-dispatch/queue-hold 等既无 text 也无 tool/reason，
       * 落到兜底 JSON.stringify——用户看到的就是一坨英文 JSON。按事件语义逐类翻译：
       * injected=这一轮指令已成功发进会话；defer-dispatch=想发但被挡（附原因）；
       * queue-hold/resumed=排队保护；model-detected=识别到会话当前模型（只读跟随）。 */
      const dispatchZh = dispatchRowText(r)
      if (dispatchZh) return dispatchZh
      const pick = (r.kind === 'correction' && r.verdict) ? r.verdict
        : (r.text || r.tool || r.reason || r.outcome || r.action || r.note || '')
      if (pick) return String(pick).slice(0, 240)
      try { return JSON.stringify(r).slice(0, 240) } catch { return '' }
    }
    /* v0.4.93（T-48）：派发链类事件的人话字典（行首摘要与展开详情共用）。
     * 每个 kind 一句话说明「发生了什么」，字段语义一并译出：
     *  - via：followup=直接派发 / tick=补投重试 / run-resume=恢复运行后派发；
     *  - sha：注入内容指纹（相邻两条相同 = 补充内容没变化，固定前缀逐字相同）；
     *  - reason：defer-dispatch 的挡闸原因（运行状态/会话忙/冷却等）。 */
    function dispatchRowText(r) {
      const zh = {
        'injected': () => {
          const via = r.via === 'tick' ? '（定时补投）' : r.via === 'run-resume' ? '（恢复运行后派发）' : r.via === 'start' ? '（开始任务的首轮）' : ''
          return `第 ${Number(r.round || 0)} 轮指令已发进会话${via}`
        },
        'injected-continuation': () => `第 ${Number(r.round || 0)} 轮续写已发进会话（不计轮次）`,
        'defer-dispatch': () => {
          const why = String(r.reason || '')
          const whyZh = why.includes('runStatus=paused') ? '任务已暂停（点「继续」后才派发）'
            : why.includes('agent.status=running') ? '上一轮还在执行中（等它跑完再投）'
            : why.includes('cooldown') ? '派发冷却中（防连发保护）'
            : why.includes('waiting_human') ? '正在等待人工处理'
            : why.includes('collab') ? '等待协同对端' : why
          return `第 ${Number(r.round || 0) + 1} 轮暂缓派发：${whyZh}（指令已保留，到点自动补投）`
        },
        'queue-hold': () => '有排队指令未消费：上一轮还在跑，暂停自动派发避免指令堆叠（跑完自动恢复）',
        'queue-resumed': () => '排队恢复：上一轮已结束，继续派发后续轮次',
        'waiting-resumed': () => '人工处理后恢复：继续派发',
        'model-detected': () => `识别到会话当前使用模型 ${String(r.provider || '')}/${String(r.model || '')}${r.source === 'requestHeader.config' ? '（跟随你在 DSH 里选的模型，插件只读记录、不会改它）' : ''}`,
        'session-rotate': () => `会话已轮换到新会话（旧会话 ${String(r.parentSessionId || r.sessionId || '').slice(-8)}…），进度文档继续，指令前缀不变`,
        'stall-recover': () => '静默停摆恢复：任务一度无进展，已自动补投推进',
        'config-write': () => `配置已保存${Array.isArray(r.keys) && r.keys.length ? '（改动：' + r.keys.join('、') + '）' : ''}`,
        'rebind': () => '任务已换绑到另一个会话（旧会话脱绑，派发改发新会话）',
        'unbind': () => '任务已解绑会话',
        'stalled': () => `静默停摆告警：超过 ${r.silentStallMin || 20} 分钟没有新进展（可能卡住，提醒查看）`,
        'timeout': () => '人工确认超时：等待处理超过了设定时限，任务已按超时策略继续或暂停',
        'start': () => '任务已启动（绑定会话并开始派发）',
        'session-created': () => '新会话已创建并绑定到本任务',
        'auto-rotate-on-error': () => '连续异常结束，已自动轮换到新会话继续（保留进度文档与水位）',
        'empty-round-notify': () => '本轮无实质进展（空转）：已按空转策略处理',
        'rotate-skipped': () => '会话轮换暂缓：任务暂停中不轮换（避免换走你正在用的会话）',
        'rotate-cooldown': () => '轮换冷却中：上次自动轮换的会话目录不符，30 分钟内不再尝试',
        'gate-terminal': () => '审批终止：这次申请被判定为终态拒绝（不重试），任务转人工处理',
        'start-defer': () => '启动暂缓：绑定完成但派发条件未满足（稍后自动重试）',
        'done': () => '任务已完成（进度文档写了 DONE）',
        'plan-turn-ignored': () => '创建计划轮次的结果不参与常规判定（计划校验专用轮）',
      }
      const fn = zh[String(r.kind || '')]
      return fn ? String(fn()).slice(0, 240) : ''
    }
    /* v0.4.19z-10：代答三态。v0.4.41：裁决闭环化后 rejected 是常态拒绝（含「复审拿不准已重问」
     * 「盲区」「模型不可用」「自定义禁止」等 via），行首以红色「⚠ 需查看」标记（gateRowSeverity）。 */
    function gateRowHead(r) {
      const verdict = r.outcome === 'allowed-once' ? '✅ 已代答放行'
        : r.outcome === 'rejected' ? '⛔ 已代答拒绝'
        : r.outcome === 'to-human' ? '⚖️ 未代答转人工'
        : String(r.outcome || '?')
      const via = r.via === 'rule-safe' ? (r.argsRecovered ? '规则白名单·路径已恢复' : '规则白名单')
        : r.via === 'trusted-full' ? '信任目录全权'
        : r.via === 'model-allow' ? '模型复审'
        : r.via === 'model-script-review' ? '模型复审·已读脚本'
        : r.via === 'model-deny' ? '模型拒绝'
        : r.via === 'custom-deny' ? '自定义禁止规则'
        : r.via === 'builtin-deny' ? '内置禁止规则'
        : r.via === 'model-human' ? '复审拿不准→拒绝'
        : r.via === 'model-unavailable' ? '复审不可用→拒绝'
        : r.via === 'args-unavailable' ? '参数盲区→拒绝'
        : r.via === 'budget-exceeded' ? '代答上限→拒绝'
        : r.via === 'answerer-error' ? '代答异常→拒绝'
        : r.via === 'rule-unsafe' ? '规则非安全→拒绝'
        : r.via === 'gate-deny-cache-hit' ? '被拒缓存命中→拒绝'
        : String(r.via || '')
      return (r.tool || '?') + ' → ' + verdict + (via ? '（' + via + '）' : '')
    }
    function gateDetailLines(r) {
      const out = []
      // 申请参数：解析 argsJson 逐字段展示（file_path / command / justification 等）
      try {
        const args = typeof r.argsJson === 'string' ? JSON.parse(r.argsJson) : (r.argsJson || {})
        for (const [k, v] of Object.entries(args)) {
          const val = typeof v === 'string' ? v.replace(/\s+/g, ' ').slice(0, 300) : JSON.stringify(v).slice(0, 300)
          out.push('申请参数.' + k + '：' + val)
        }
      } catch { if (r.argsJson) out.push('申请参数（原文）：' + String(r.argsJson).slice(0, 300)) }
      // 判定依据：规则命中 / 模型结论
      if (r.rules) {
        if (r.rules.verdict) out.push('规则判定：' + String(r.rules.verdict))
        if (Array.isArray(r.rules.hits) && r.rules.hits.length) out.push('规则命中：' + r.rules.hits.join('；').slice(0, 300))
        if (r.rules.note) out.push('规则说明：' + String(r.rules.note).slice(0, 300))
      }
      if (r.model) out.push('模型复审：' + (typeof r.model === 'string' ? r.model : JSON.stringify(r.model).slice(0, 200)))
      if (r.note) out.push('备注：' + String(r.note).slice(0, 300))
      return out
    }
    // 代答行的展开/收起状态（按 callId 记忆，跨重渲染保持）
    /* v0.4.31（用户第 14 轮反馈「运行日志显示的是昨天下午」）：日志里的 at 是 UTC ISO 串，
     * 界面原样截断显示 → UTC 16:13 被误读成「下午 4 点」，实际是本地 00:13。
     * 统一转本地时间显示；解析失败原样返回。 */
    function fmtLocalTime(v) {
      const s = String(v || '')
      const d = new Date(s)
      if (!s || isNaN(d.getTime())) return s
      const p = (n) => String(n).padStart(2, '0')
      return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate())
        + ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds())
    }
    // v0.4.93（T-61）：第 4 参 approve 是行尾控件（「批准一次」按钮或批准状态），收起/展开两态都渲染。
    function gateDetailToggle(r, open, onToggle, approve) {
      const head = gateRowHead(r)
      const sev = gateRowSeverity(r)
      const tail = approve || null
      if (!open) {
        return h('div', {
          style: { cursor: 'pointer', padding: '3px 0', borderBottom: '1px solid var(--dsw-alias-border-l2)',
            ...(sev.color ? { color: sev.color, fontWeight: 600 } : {}) },
          onClick: onToggle, title: '点击展开申请内容与代答结果',
        },
          h('span', { style: { color: logKindColor(r.kind) } }, '[gate] '),
          h('span', { className: 'tpdesk-hint', style: sev.color ? { color: sev.color } : null }, fmtLocalTime(r.at) + ' ' + head),
          sev.flag ? h('span', { style: { color: sev.color, marginLeft: 6 } }, sev.flag) : null,
          h('span', { className: 'tpdesk-hint', style: { opacity: 0.6 } }, ' ▸'),
          tail)
      }
      return h('div', { style: { padding: '5px 0', borderBottom: '1px solid var(--dsw-alias-border-l2)' } },
        h('div', { style: { cursor: 'pointer' }, onClick: onToggle, title: '点击收起' },
          h('span', { style: { color: logKindColor(r.kind) } }, '[gate] '),
          h('span', { className: 'tpdesk-hint', style: sev.color ? { color: sev.color } : null }, fmtLocalTime(r.at) + ' ' + head),
          sev.flag ? h('span', { style: { color: sev.color, marginLeft: 6 } }, sev.flag) : null,
          h('span', { className: 'tpdesk-hint', style: { opacity: 0.6 } }, ' ▾'),
          tail),
        h('div', { style: { margin: '4px 0 0 14px', padding: '6px 8px', background: 'var(--dsw-alias-bg-layer-2)', borderRadius: 4 } },
          gateDetailLines(r).map((line, j) => h('div', { key: j, style: { fontSize: 11, lineHeight: 1.6, wordBreak: 'break-all' } }, line))))
    }
    /* v0.4.93（T-61）：被拒申请的「批准一次」——人工事后兜底。
     * 后端（T-60）的批准表按「工具名 + 参数」强指纹（sha256）记一条 30 分钟有效的一发批准（T-82 起 Shell 类另记操作指纹，只改说明文字也算同一条），
     * 任务模型原样重发同一条命令时由 autogate 消费一次即失效；批准时会通知任务模型去重发。面板只做两件事：
     *   ① 判断哪一行可以点（rejected / budget-exceeded、带强指纹、且不是内置禁止）；
     *   ② 判断点过之后这一行该显示什么（等待重发剩余分钟 / 已使用）。
     * 两种状态都从后端事实推导，不存前端记忆：
     *   - 还在批准表里 → 等待重发；剩余分钟按 expiresAt 现算（过期即不再显示，条目随后被裁剪）；
     *   - 日志里已有同指纹、或 approvedFp 指向本行的 human-approved-once 记录 → 已被用掉（批准项此时已从表中消失）。
     * 所以刷新页面、换一台机器看到的都是同一状态。 */
    function gateApproveEligible(r) {
      if (!r || !r.fp) return false
      // 内置禁止（builtin-deny）只能回宿主弹窗处理，后端 approveGateOnce 也会拒绝，面板不给按钮。
      if (String(r.via || '') === 'builtin-deny') return false
      const o = String(r.outcome || '')
      return o === 'rejected' || o === 'budget-exceeded'
    }
    function gateApproveState(r, ctx) {
      const c = ctx || {}
      if (!r || !r.fp) return ''
      const fp = String(r.fp)
      // 用掉之后 autogate 会再记一条 allowed-once（via=human-approved-once）的 gate 记录：同指纹，或只改了说明文字、approvedFp 指向本行（T-82）。
      // 只比指纹 + via：配置页传进来的台账是 /autogate/status 的 history，没有 kind 字段。
      const used = (Array.isArray(c.rows) ? c.rows : []).some((x) => x && String(x.via || '') === 'human-approved-once'
        && (String(x.fp || '') === fp || String(x.approvedFp || '') === fp))
      if (used) return '已使用'
      const fp12 = fp.slice(0, 12)
      const hit = (Array.isArray(c.approvals) ? c.approvals : []).find((a) => a && String(a.fp || '') === fp12)
      if (!hit) return ''
      const left = Math.ceil((Number(hit.expiresAt || 0) - Number(c.now || Date.now())) / 60000)
      return left > 0 ? '已批准，等待重发（剩余 ' + left + ' 分钟）' : ''
    }
    /* 确认框正文：工具名 + 参数全文（后端 argsJson 已脱敏）+ 被拒原因 + 有效期说明。
     * 纯文本拼给 window.confirm，进不了 DOM，也就不存在把记录内容当 HTML 解释的问题。 */
    function gateApproveConfirmText(r) {
      const why = r.reason || r.note || (r.rules && r.rules.verdict) || ''
      const hits = (r.rules && Array.isArray(r.rules.hits) && r.rules.hits.length) ? r.rules.hits.join('；') : ''
      const lines = ['批准一次：' + String(r.tool || '?'), '',
        '参数（已脱敏）：', String(r.argsJson || '（记录里没有参数原文）'), '',
        '被拒原因：' + (why ? String(why) : '记录里没有写明原因')]
      if (hits) lines.push('规则命中：' + hits)
      lines.push('', '批准后会通知任务模型原样重发这条命令（说明文字可以不同，命令改了不放行），30 分钟内有效，只放行一次。任务暂停着的话，请在 30 分钟内点「继续」。')
      return lines.join('\n')
    }
    /* 行尾控件：可批准 → 按钮；已批准 / 已使用 → 一句状态文字；其余 → 不渲染。
     * 按钮自带 stopPropagation：收起态整行都绑了 onClick 展开，不拦住会把点击吃掉。 */
    function gateApproveNode(r, ctx) {
      if (!gateApproveEligible(r)) return null
      const c = ctx || {}
      const state = gateApproveState(r, c)
      if (state) return h('span', { className: 'tpdesk-hint', style: { marginLeft: 8 }, title: '批准状态（有效期内重发同一条命令即自动放行一次）' }, state)
      const busy = c.busyFp === String(r.fp).slice(0, 12)
      return h('button', {
        className: 'tpdesk-btn', 'data-primary': 'true', disabled: Boolean(busy), style: { marginLeft: 8 },
        title: '批准后通知任务模型原样重发，30 分钟内放行一次（命令改了不放行）',
        onClick: (e) => { if (e && typeof e.stopPropagation === 'function') e.stopPropagation(); if (!busy) c.onApprove(r) },
      }, busy ? '提交中…' : '批准一次')
    }
    /* 一次批准动作：确认 → POST /project/gate-approve → 交回调用方重取状态。
     * 配置页台账与对话侧栏共用同一份实现，避免两条异步流程各自演化出不同提示。 */
    async function runGateApprove(r, ctx) {
      const c = ctx || {}
      if (!gateApproveEligible(r) || !c.entryId) return
      const ask = (typeof window !== 'undefined' && typeof window.confirm === 'function') ? window.confirm : null
      if (ask && !ask(gateApproveConfirmText(r))) return
      c.setBusy(String(r.fp).slice(0, 12))
      try {
        await api('/project/gate-approve', { entryId: c.entryId, fp: r.fp })
        c.onOk('已批准「' + String(r.tool || '') + '」并通知任务：30 分钟内原样重发这条命令会被放行一次')
        if (c.reload) await c.reload()
      } catch (e) { c.onErr(String((e && e.message) || e)) }
      finally { c.setBusy('') }
    }
    /* v0.4.141：逐条待人工的动作——「裁决」（analyze → apply）与「已处理」（单条 / 勾选批量）。
     * 任务管理页和会话侧栏共用这一份（017 的死结正是侧栏没有这套动作，只剩「看日志」）。
     * deps：id() 当前条目；decide() / note() 读当前裁决卡与说明；setBusy / setDecide / setSel /
     * setBatchBusy / setNote 写状态；reload() 成功后刷新；report(ok, text) 回执。
     * 每个动作自带 try/catch：任何异常都显示出来，按钮不再「点了没反应」。 */
    function humanItemActions(d) {
      const id = () => String(d.id() || '')
      const key = (it) => String((it && it.key) || '')
      const note = () => String(d.note() || '').slice(0, 300)
      const fail = (e) => d.report(false, String((e && e.message) || e))
      const done = async (text) => { d.setSel({}); d.setNote(''); await d.reload(); d.report(true, text) }
      return {
        /* 裁决第一步（只读）：分析点中的那一条。带 blockKey——分析和下发放的是同一条。 */
        async decide(it) {
          d.setBusy(key(it)); d.setDecide(null)
          try {
            const r = await api('/project/decision/analyze', { id: id(), blockKey: key(it) })
            d.setDecide({ ...r, blockKey: key(it) })
          } catch (e) { d.setDecide({ error: String((e && e.message) || e) }) }
          finally { d.setBusy('') }
        },
        /* 裁决第二步：下发选中的选项；后端把暂停的链一并恢复。 */
        async apply(label) {
          const c = d.decide() || {}
          d.setBusy(String(c.blockKey || ''))
          try {
            const r = await api('/project/decision/apply', {
              id: id(), mode: 'pick', pickedLabel: label, block: c.block || '', blockKey: c.blockKey || '',
            })
            d.setDecide(null)
            await d.reload()
            d.report(true, '已下发裁决「' + label + '」' + (r && r.resumed ? '，任务已恢复派发。' : '，随下一轮派发送达。'))
          } catch (e) { d.setDecide({ ...c, error: String((e && e.message) || e) }) }
          finally { d.setBusy('') }
        },
        /* 已处理（单条）：说明可留空，随下一轮带给任务模型。 */
        async resolve(it) {
          const k = key(it)
          if (!k) return
          d.setBusy(k)
          try {
            const r = await api('/project/human-items/resolve', { id: id(), key: k, note: note() })
            if (!r || r.ok === false) throw new Error((r && (r.reason || r.error)) || '提交失败')
            await done('已标记处理：' + String((it && it.text) || '').slice(0, 40))
          } catch (e) { fail(e) }
          finally { d.setBusy('') }
        },
        /* 批量已处理：只清人工请求、不动阻塞点（阻塞点行没有勾选框，keys 里不会有它们）。 */
        async resolveBatch(keys) {
          const list = (Array.isArray(keys) ? keys : []).filter(Boolean)
          if (!list.length) return
          d.setBatchBusy(true)
          try {
            const r = await api('/project/human-items/resolve', { id: id(), keys: list, note: note() })
            if (!r || r.ok === false) throw new Error((r && (r.reason || r.error)) || '提交失败')
            const left = Number(r.remaining)
            await done('已批量标记处理 ' + (Number(r.removedCount) || list.length) + ' 条'
              + (Number.isFinite(left) ? '，还剩 ' + left + ' 条人工请求' : ''))
          } catch (e) { fail(e) }
          finally { d.setBatchBusy(false) }
        },
        /* v0.4.143（用户 2026-12-06）：直接清除——只把项从清单里去掉，不裁决、不写说明、不恢复派发。
         * 用在「这些待办我在别处已经处理过了」的场景：回来继续任务不必逐条再点一遍。
         * 阻塞点会记进 runtime.dismissedBlocks，引擎重算时滤掉，不会从进度文档里再长回来。 */
        async dismiss(keys) {
          const list = (Array.isArray(keys) ? keys : []).filter(Boolean)
          d.setBatchBusy(true)
          try {
            const r = await api('/project/human-items/dismiss', list.length ? { id: id(), keys: list } : { id: id() })
            if (!r || r.ok === false) throw new Error((r && (r.reason || r.error)) || '提交失败')
            d.setDecide(null); d.setSel({}); d.setNote('')
            await d.reload()
            const nb = Number(r.removedBlocks) || 0
            const nr = Number(r.removedRequests) || 0
            const left = Number((r.remaining && r.remaining.blocks) || 0) + Number((r.remaining && r.remaining.requests) || 0)
            d.report(true, '已直接清除 ' + (nb + nr) + ' 项（阻塞点 ' + nb + '、人工请求 ' + nr + '）'
              + (Number.isFinite(left) ? '，清单还剩 ' + left + ' 项' : '') + '。要继续推进请点「继续」。')
          } catch (e) { fail(e) }
          finally { d.setBatchBusy(false) }
        },
        /* v0.4.144：撤销「直接清除」。清除是破坏性操作，点错一次必须有回头路。 */
        async restore(keys) {
          const list = (Array.isArray(keys) ? keys : []).filter(Boolean)
          d.setBatchBusy(true)
          try {
            const r = await api('/project/human-items/restore', list.length ? { id: id(), keys: list } : { id: id() })
            if (!r || r.ok === false) throw new Error((r && (r.reason || r.error)) || '提交失败')
            d.setDecide(null); d.setSel({}); d.setNote('')
            await d.reload()
            const n = Array.isArray(r.restored) ? r.restored.length : 0
            const miss = Array.isArray(r.missing) ? r.missing.length : 0
            d.report(true, '已恢复 ' + n + ' 项到清单' + (miss ? '；' + miss + ' 项在进度文档里已经找不到（可能已被关闭）' : '')
              + (r.adviceCleared ? '；同时撤掉了还没送达的清除说明' : '') + '。')
          } catch (e) { fail(e) }
          finally { d.setBatchBusy(false) }
        },
        toggleSel: (k) => d.setSel((m) => ({ ...(m || {}), [k]: !((m || {})[k]) })),
        selectAll: (keys) => {
          const next = {}
          for (const k of (Array.isArray(keys) ? keys : [])) if (k) next[String(k)] = true
          d.setSel(next)
        },
      }
    }
    /* v0.4.98（docs/19 T-66）：待人工清单的展示口径——类型、轮次、等待时长、卡片计数。
     * 全部是纯函数：输入是 T-65 status()/human-items 返回的裸数据，不碰 DOM、不拼 HTML。 */
    const HUMAN_DIRECTION_TEXT = { recommend: '按任务模型推荐', optimal: '按最优方案', minimal: '按最小改造', skip: '跳过这一项' }
    function humanItemKindLabel(it) {
      if (!it) return ''
      if (String(it.via || '') === 'block') return '要拍板'
      return String(it.kind || '') === 'handoff' ? '转人工' : '要人动手'
    }
    function humanWaitText(at, now) {
      const t = Date.parse(String(at || ''))
      if (!isFinite(t)) return '时间未知'
      const min = Math.floor(Math.max(0, Number(now || Date.now()) - t) / 60000)
      if (min < 1) return '刚提出'
      if (min < 60) return '等了 ' + min + ' 分钟'
      const hr = Math.floor(min / 60)
      return hr < 24 ? '等了 ' + hr + ' 小时' : '等了 ' + Math.floor(hr / 24) + ' 天'
    }
    function humanItemRoundText(it) {
      const r = it && it.round
      return (r == null || r === '') ? '轮次未知' : '第 ' + Number(r) + ' 轮提出'
    }
    /* 卡片上的 N：优先用引擎算好的总数（阻塞点 + 人工请求），拿不到再相加。 */
    function humanItemCount(st) {
      const s = st || {}
      const total = Number(s.openHumanRequestTotal)
      if (isFinite(total) && total > 0) return total
      return (Number(s.openBlockCount) || 0) + (Number(s.openHumanRequestCount) || 0)
    }
    /* 卡片按钮文案：0 项返回空串（调用方据此整块不渲染），别让每行都挂「待人工 0 项」。
     * v0.4.145：还有「已清除」项时也要给入口——否则清空清单后「全部恢复」够不着。 */
    function humanItemBadgeText(st) {
      const s = st || {}
      if (humanItemCount(s) > 0) return '待人工 ' + humanItemCount(s) + ' 项'
      const dis = Number(s.openDismissedCount) || 0
      return dis > 0 ? '已清除 ' + dis + ' 项·点开可恢复' : ''
    }
    /* docs/19 T-81：人工待办清单的行——从传入的条目里挑等待人工的，等得久的排前面。T-85：调用方只传本页这个任务。
     * 会话已不在（没绑定 / not-live）的行不能「继续」，只能「只清除」。
     * v0.4.132：以前只收 phase==='waiting_human'，于是「任务已被暂停/空闲、但还压着几十条历史人工请求」
     * 这种最常见的情况在弹窗里完全看不见——用户点开「人工待办」显示「现在没有等人处理的任务」，
     * 而卡片上明明写着「待人工 53 项」。现在只要还有积压就列出来，并标明它当前不在等待态。 */
    function humanTodoRows(entries, now) {
      return (Array.isArray(entries) ? entries : [])
        .filter(e => e && (String(e.phase || '') === 'waiting_human' || humanItemCount(e) > 0
          /* v0.4.145：只剩「已清除」项时也要出一行，否则弹窗说「没有待办」，
           * 下面那块能恢复的面板就成了没头没尾的东西。 */
          || (Number(e.openDismissedCount) || 0) > 0))
        .map(e => {
          const hr = e.humanRequest || {}
          const waiting = String(e.phase || '') === 'waiting_human'
          const count = humanItemCount(e)
          const stale = !e.sessionId || String(e.hostStatus || '') === 'not-live'
          return {
            id: e.id, name: e.displayName || e.id,
            waiting, count,
            round: hr.round != null ? hr.round : e.round,
            at: String(hr.at || ''),
            waitText: waiting ? humanWaitText(hr.at, now) : '当前不在等待',
            why: waiting
              ? String(hr.why || '任务停下来等人')
              : '历史积压：任务现在不在等待人工（已暂停或空闲），这些事项是以前提的、一直没被逐条处理',
            todo: waiting
              ? (stale ? '这个任务的会话已经不在，没有可以继续的地方。确认不用管就点「只清除」' : String(hr.todo || ''))
              : '在弹窗下方的清单里逐条点「裁决」或「已处理」；人工请求可勾选后「批量已处理」，阻塞点不进批量',
            text: String(hr.text || ''),
            stale, canContinue: waiting && !stale,
            moreItems: Number(e.openHumanRequestTotal) || count,
            dismissedCount: Number(e.openDismissedCount) || 0,
          }
        })
        .sort((a, b) => String(a.at).localeCompare(String(b.at)))
    }
    /* docs/19 T-81：点状态宫格「人工待办」格弹出的清单。写法照 humanItemsPanel——
     * 所有文字都作 h() 的文字子节点，模型写的原文只当文字，不拼 HTML。
     * ctx 提供 busyKey / result / onClose / onContinue / onClear / onLog，行为由调用方给。 */
    function humanTodoDialog(rows, ctx) {
      const c = ctx || {}
      const list = Array.isArray(rows) ? rows : []
      const busy = String(c.busyKey || '')
      return h('div', {
        'data-human-todo': 'true',
        style: { marginTop: 6, padding: '8px 10px', border: '1px solid #d1d5db', borderRadius: 6, textAlign: 'left' },
      },
        h('div', { className: 'tp-row', style: { justifyContent: 'space-between' } },
          h('span', { style: { fontWeight: 600 } }, '人工待办 ' + list.length + ' 项'),
          h('button', { className: 'tp-btn', onClick: c.onClose }, '关闭')),
        !list.length ? h('div', { className: 'tp-muted' }, '现在没有等人处理的任务，也没有积压的人工事项') : null,
        ...list.map((row) => {
          const id = String(row.id || '')
          const rowBusy = busy === id
          const res = c.result && c.result[id]
          const resText = res && typeof res === 'object' ? String(res.text || '') : String(res || '')
          const resOk = Boolean(res && typeof res === 'object' && res.ok)
          return h('div', { key: id, 'data-human-todo-row': id, className: 'tp-card', style: { marginTop: 6 } },
            h('div', null,
              row.name + ' · ' + (row.round != null ? '第 ' + Number(row.round) + ' 轮' : '轮次未知') + ' · ' + row.waitText,
              row.waiting === false
                ? h('span', { className: 'tp-tag', style: { marginLeft: 6 } }, '历史积压 ' + Number(row.count || 0) + ' 项，当前不在等待')
                : null,
              row.stale ? h('span', { className: 'tp-tag', style: { marginLeft: 6 } }, '旧任务，会话已不在') : null),
            h('div', { className: 'tp-muted', style: { marginTop: 3 } }, '为什么停：' + row.why),
            h('div', { className: 'tp-muted', style: { marginTop: 2, whiteSpace: 'pre-wrap', wordBreak: 'break-word' } },
              '原文：' + (row.text ? String(row.text).slice(0, 400) : '（没有原文，点「看日志」）')),
            row.todo ? h('div', { className: 'tp-muted', style: { marginTop: 2 } }, '建议：' + row.todo) : null,
            row.moreItems > 0 ? h('div', { className: 'tp-muted', style: { marginTop: 2 } },
              '它还有 ' + Number(row.moreItems) + ' 条要逐条处理的事项，逐条清单见下方（任务卡片的「待人工 ' + Number(row.moreItems) + ' 项」里是同一份）。') : null,
            /* v0.4.132：说明用内联输入框，不再依赖 window.prompt（桌面端不可用会让按钮静默失效）。
             * 不在等待态的行不给输入框和「继续」——后端会拒绝，给了只会让人以为能点。 */
            row.canContinue ? h('textarea', {
              className: 'tp-textarea', 'data-human-todo-note': id, disabled: rowBusy, rows: 2,
              placeholder: '说明（可留空；会随下一轮派发给任务模型）',
              value: String((c.noteOf && c.noteOf(id)) || ''),
              onChange: (e) => { if (c.onNote) c.onNote(id, (e && e.target && e.target.value) || '') },
              style: { marginTop: 6, width: '100%', resize: 'vertical' },
            }) : null,
            h('div', { className: 'tp-row', style: { marginTop: 6, flexWrap: 'wrap' } },
              row.canContinue ? h('button', {
                className: 'tp-btn', 'data-primary': 'true', disabled: rowBusy,
                onClick: () => c.onContinue(row),
              }, rowBusy ? '提交中…' : '已处理，继续') : null,
              row.waiting !== false ? h('button', { className: 'tp-btn', disabled: rowBusy, onClick: () => c.onClear(row) },
                rowBusy ? '提交中…' : '只清除') : null,
              h('button', { className: 'tp-btn', disabled: rowBusy, onClick: () => c.onLog(row) }, '看日志')),
            resText ? h('div', { className: resOk ? 'tp-ok' : 'tp-err', style: { marginTop: 4 } }, resText) : null)
        }),
        /* v0.4.141（017「只剩看日志」死结）：逐条清单（裁决/已处理/批量）直接挂在弹窗里。
         * 以前非等待态的积压行只剩「看日志」，提示却让人去任务卡片的「待人工 N 项」——
         * 会话侧栏里根本没有那个面板，几十条积压就此无路可走。 */
        c.panel || null)
    }
    /* 单条待人工行：类型徽标 + 原文 + 轮次 + 等待时长 + 一个动作按钮。
     * 原文一律作为 h() 的文字子节点进 DOM——模型写的东西只当文字，不拼 HTML 串、不走危险插入接口。 */
    function humanItemRow(it, ctx) {
      const c = ctx || {}
      const isBlock = String((it && it.via) || '') === 'block'
      const key = String((it && it.key) || '')
      const busy = Boolean(c.busyKey) && c.busyKey === key
      const checked = Boolean(c.sel && c.sel[key])
      const stop = (e) => { if (e && typeof e.stopPropagation === 'function') e.stopPropagation() }
      const action = isBlock
        ? h('button', {
            className: 'tpdesk-btn', 'data-primary': 'true', disabled: busy,
            title: '按这一条阻塞点做裁决（只裁这一项，别的阻塞点不受影响）',
            onClick: (e) => { stop(e); if (!busy) c.onDecide(it) },
          }, busy ? '分析中…' : '裁决')
        : h('button', {
            className: 'tpdesk-btn', disabled: busy,
            title: '标记这条人工请求已处理（说明可留空），下一轮带给任务模型',
            onClick: (e) => { stop(e); if (!busy) c.onResolve(it) },
          }, busy ? '提交中…' : '已处理')
      return h('div', { key, style: { padding: '6px 0', borderTop: '1px dashed #e5e7eb' } },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' } },
          /* v0.4.135：只有人工请求能勾选批量清理；阻塞点必须逐条裁决，不给勾选框。 */
          isBlock ? null : h('input', {
            type: 'checkbox', 'data-human-sel': key, checked, disabled: Boolean(c.batchBusy),
            title: '勾选后可与其他项一起批量标记已处理',
            onChange: () => { if (!c.batchBusy) c.onToggleSel(key) },
          }),
          h('span', { className: 'tp-tag' }, humanItemKindLabel(it)),
          h('span', { className: 'tp-muted' }, humanItemRoundText(it) + ' · ' + humanWaitText(it && it.at, c.now)),
          action,
          /* v0.4.143（用户 2026-12-06）：逐条的「清除」——不裁决、不写说明、不恢复派发，
           * 只把这一项从清单里去掉。待办已在别处处理过时用这个，不必再走裁决/已处理。 */
          h('button', {
            className: 'tpdesk-btn', 'data-danger': 'true', disabled: busy || Boolean(c.batchBusy),
            title: isBlock
              ? '直接从清单里清除这一项：不裁决、不写说明、不恢复派发。清除的阻塞点会记住，不会从进度文档里再长回来。'
              : '直接从清单里清除这一项：不写说明、不恢复派发。适合已经在别处处理过的待办。',
            onClick: (e) => { stop(e); if (!busy && !c.batchBusy) c.onDismiss(it) },
          }, '清除')),
        /* v0.4.141：阻塞点把名字单独显示一行——正文可能很长，人靠名字认出是哪一件。 */
        isBlock && it.name ? h('div', { style: { marginTop: 2, fontWeight: 600 } }, String(it.name)) : null,
        h('div', { className: 'tp-muted', style: { marginTop: 2, whiteSpace: 'pre-wrap', wordBreak: 'break-word' } },
          String((it && it.text) || '（没有原文）').slice(0, 400)))
    }
    /* 裁决卡：分析出的可选项。
     * v0.4.143（017「裁决点击后没有弹出选项按钮」）：以前这张卡固定挂在整块清单的最底部——
     * 5 个阻塞点 + 36 条请求时它被挤到几百像素之外，人点了裁决只看到按钮闪一下，以为没反应。
     * 现在渲染在「被点的那一行正下方」（见 humanItemsPanel），并滚进视口。 */
    function decisionCard(decide, ctx, cardKey) {
      const c = ctx || {}
      const opts = Array.isArray(decide && decide.options) ? decide.options : []
      return h('div', {
        key: cardKey || 'decide-card', className: 'tp-card', 'data-decide-card': 'true',
        style: { marginTop: 6, marginLeft: 12, borderLeft: '3px solid var(--dsw-alias-state-business-primary)' },
        /* 卡出现时滚进视口：清单是限高滚动区，点的那一行可能在底部，卡在它下面会看不见。 */
        ref: (el) => { if (el && typeof el.scrollIntoView === 'function') { try { el.scrollIntoView({ block: 'nearest' }) } catch {} } },
      },
        decide.error ? h('p', { className: 'tp-err' }, String(decide.error)) : null,
        decide.done ? h('p', { className: 'tp-ok' }, String(decide.done)) : null,
        decide.degraded ? h('p', { className: 'tp-warn' }, String(decide.degraded)) : null,
        decide.question ? h('div', { style: { fontWeight: 600 } }, '要裁决：' + String(decide.question)) : null,
        ...opts.map((o) => h('div', {
          key: 'o-' + String(o.key || '') + String(o.label || ''), className: 'tp-row',
          style: { alignItems: 'flex-start', flexWrap: 'nowrap' },
        },
          h('button', {
            className: 'tp-btn', 'data-primary': 'true', disabled: Boolean(c.busyKey),
            onClick: () => c.onApply((o.key ? o.key + '：' : '') + String(o.label || '')),
          }, o.key ? o.key + '：' : '', String(o.label || '')),
          o.consequence ? h('span', { className: 'tp-muted', style: { marginLeft: 6 } }, String(o.consequence)) : null)),
        /* v0.4.143：分析出「没有可选项」时给一句解释。以前只显示问题、下面一片空白，看着像没弹出来。 */
        !decide.error && !decide.degraded && decide.question && !opts.length
          ? h('p', { className: 'tp-muted' }, '这一项没有可选方向（缺信息或要人亲自操作）。处理好后点「继续」，或直接点「清除」把它从清单里去掉。')
          : null,
        decide.block ? h('details', null,
          h('summary', { className: 'tp-muted', style: { cursor: 'pointer' } }, '阻塞点原文'),
          h('pre', { style: { whiteSpace: 'pre-wrap', wordBreak: 'break-word', margin: '6px 0 0', fontSize: 12 } },
            String(decide.block))) : null)
    }
    /* 展开后的清单：阻塞点在上、人工请求在下，各带动作按钮；
     * 点「裁决」后，分析出的可选项就地显示在那一行下面（v0.4.143，以前挂在整块底部会被长清单挤走）。 */
    function humanItemsPanel(entryId, data, decide, ctx) {
      const c = ctx || {}
      const d = data || {}
      const blocks = Array.isArray(d.blocks) ? d.blocks : []
      const requests = Array.isArray(d.requests) ? d.requests : []
      const total = blocks.length + requests.length
      const rowCtx = {
        busyKey: c.busyKey, onDecide: c.onDecide, onResolve: c.onResolve, onDismiss: c.onDismiss, now: Date.now(),
        sel: c.sel || {}, onToggleSel: c.onToggleSel, batchBusy: Boolean(c.batchBusy),
      }
      /* v0.4.135：批量条。015 现场压了 50 条人工请求，逐条点「已处理」不现实。
       * 只给人工请求做批量；阻塞点没有勾选框（要人拍板方向，逐条裁决）。
       * 「继续 ≠ 清积压」照旧：批量清的是逐条事项，不代表整项等待已经过去。 */
      const selKeys = Object.keys(c.sel || {}).filter(k => (c.sel || {})[k])
      const batchBar = requests.length
        ? h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', marginTop: 4 } },
            h('button', {
              className: 'tp-btn', disabled: Boolean(c.batchBusy),
              title: '把当前列出的 ' + requests.length + ' 条人工请求全选中（阻塞点不参与）',
              onClick: () => c.onSelectAll(requests.map(it => String(it.key || '')).filter(Boolean)),
            }, '全选 ' + requests.length + ' 条'),
            selKeys.length ? h('button', {
              className: 'tp-btn', disabled: Boolean(c.batchBusy),
              title: '取消当前勾选', onClick: () => c.onSelectAll([]),
            }, '清空选择') : null,
            selKeys.length ? h('button', {
              className: 'tp-btn', 'data-primary': 'true', disabled: Boolean(c.batchBusy),
              title: '把勾选的 ' + selKeys.length + ' 条一次性标记已处理，只发一条汇总结论给任务模型',
              onClick: () => c.onResolveBatch(selKeys),
            }, c.batchBusy ? '提交中…' : '批量已处理（' + selKeys.length + ' 项）') : null,
            selKeys.length ? h('span', { className: 'tp-muted' }, '只清人工请求，不动阻塞点') : null)
        : null
      const dismissed = Array.isArray(d.dismissed) ? d.dismissed : []
      const decideKey = decide && decide.blockKey ? String(decide.blockKey) : ''
      return h('div', {
        'data-human-panel': entryId || '',
        style: { marginTop: 4, padding: '6px 8px', border: '1px solid #e5e7eb', borderRadius: 6, textAlign: 'left' },
      },
        d.error ? h('p', { className: 'tp-err' }, String(d.error)) : null,
        /* v0.4.151：全部阻塞点都被自动裁决授权掉时，清单是空的但**不是**「没有待人工」——
         * 人需要知道那几项去哪了（被插件按预设方向授权了，不是丢了），
         * 否则会以为自己的待办凭空消失。 */
        (!total && Number(d.autoDecidedCount) > 0)
          ? h('div', { className: 'tp-muted' },
              `这 ${Number(d.autoDecidedCount)} 项阻塞点已按「自动裁决」的预设方向授权给任务模型，不用你再逐条点；`
              + '关掉自动裁决后它们会回到这里。')
          : null,
        (!total && !Number(d.autoDecidedCount)) ? h('div', { className: 'tp-muted' }, '没有待人工项目（可能刚被处理，刷新后即消失）') : null,
        /* v0.4.143（用户 2026-12-06）：标题行带「直接清除全部」——待办已在别处处理过时，
         * 回来继续任务不必逐条再点一遍（重复且多余）。只清清单，不恢复派发。 */
        h('div', { className: 'tp-row', style: { justifyContent: 'space-between', flexWrap: 'wrap' } },
          h('span', { className: 'tp-muted', style: { fontWeight: 600 } },
            '阻塞点 ' + blocks.length + ' 项 · 人工请求 ' + requests.length + ' 项'),
          total && c.onDismissAll ? h('button', {
            className: 'tpdesk-btn', 'data-danger': 'true', disabled: Boolean(c.batchBusy),
            title: '把这份清单全部清掉（阻塞点 ' + blocks.length + ' 项 + 人工请求 ' + requests.length + ' 项）：不裁决、不写说明、不恢复派发。'
              + '适合这些待办已经在别处处理过的情况；被清除的阻塞点会记住，不会从进度文档里再长回来。',
            onClick: () => c.onDismissAll(),
          }, c.batchBusy ? '清除中…' : '直接清除全部 ' + total + ' 项') : null),
        /* v0.4.144：已清除的项单独一行 + 「恢复」。清除是破坏性操作，人得能看见清掉了什么并撤销。 */
        dismissed.length && c.onRestore ? h('div', { className: 'tp-muted', style: { marginTop: 4, display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' } },
          h('span', null, '已清除 ' + dismissed.length + ' 项（不再从进度文档重算，也不显示在清单里）'),
          h('button', {
            className: 'tp-btn', disabled: Boolean(c.batchBusy),
            title: '把已清除的 ' + dismissed.length + ' 项放回清单（点错了可以用这个撤销）',
            onClick: () => c.onRestore(dismissed.slice()),
          }, c.batchBusy ? '恢复中…' : '全部恢复')) : null,
        blocks.length ? h('div', { style: { maxHeight: 260, overflowY: 'auto' } }, blocks.map((it) => {
          const k = String(it.key || '')
          return [humanItemRow(it, rowCtx), decideKey && decideKey === k ? decisionCard(decide, c, 'decide-' + k) : null]
        })) : null,
        requests.length ? h('div', { className: 'tp-muted', style: { fontWeight: 600, marginTop: 6 } }, '人工请求 ' + requests.length + ' 项') : null,
        batchBar,
        /* v0.4.141：说明改内联输入框——桌面端没有 window.prompt，旧写法要么没说明可填、要么按钮挂住。
         * 一份说明跟随下一次「已处理」或「批量已处理」（可留空），提交成功即清空。
         * 清单可能很长（017 现场 34 条请求），行放进限高滚动区，批量条/说明/裁决卡始终露在外面。 */
        requests.length && c.onNote ? h('textarea', {
          className: 'tp-textarea', 'data-human-note': 'true', rows: 1, disabled: Boolean(c.batchBusy), maxLength: 300,
          placeholder: '说明（可留空）：跟随下一次「已处理」或「批量已处理」带给任务模型',
          value: String(c.note || ''),
          onChange: (e) => c.onNote((e && e.target && e.target.value) || ''),
          style: { marginTop: 4, width: '100%', resize: 'vertical' },
        }) : null,
        requests.length ? h('div', { style: { maxHeight: 220, overflowY: 'auto' } }, requests.map((it) => humanItemRow(it, rowCtx))) : null,
        /* 兜底：没有 blockKey 的旧裁决卡（任务页「分析当前阻塞点」不走这里，留作兼容）。 */
        decide && !decideKey ? decisionCard(decide, c, 'decide-legacy') : null)
    }
    // v0.4.20（用户指令②）：纠偏 / 阻塞条目也能点击展开；阻塞内容改成「人话 + 明细」。
    // v0.4.20（用户指令②）：阶段中文映射 + 内部键黑名单（不展示给用户看不懂的 key）
    const PHASE_ZH = {
      idle: '空闲（未开始）', running: '运行中', execution_injected: '已注入指令·执行中',
      waiting_human: '等待人工处理', paused: '已暂停', stopped: '已停止',
      done: '任务已完成', failed: '异常失败', stalled: '空转停摆',
    }
    const INTERNAL_LOG_KEYS = new Set([
      'kind', 'at', 'entryId', 'reason', 'reasonText', 'phase', 'phaseText', 'round',
      'text', 'detailText', 'notified', 'updateKey', 'verdict', 'trigger', 'direction',
      'conclusion', 'correction', 'provider', 'model', 'skipped', 'outcome', 'runStatus',
      'tool', 'argsJson', 'rules', 'note', 'via', 'callId', 'scriptReview', 'roundText',
      'everyNRounds', 'flags', 'lastNote', 'hostStatus', 'stuckCount', 'emptyRounds',
      'silentStallMin', 'sent', 'updateKey', 'notified', 'hint', 'turnKind', 'streak',
      'openCount', 'roundText', 'reasonText', 'phaseText', 'detailText', 'scriptPaths',
      // v0.4.36 计划校准（已在计划校准明细里逐项中文展示，不重复列原始键）
      'drift', 'suggestion', 'doneCount', 'maxNumber', 'argsRecovered',
      'sessionId', 'entryId', 'enabled', 'lifecycle',
    ])
    // 阻塞 reason 中英字典：把引擎内部状态机术语翻成可读短语。
    const BLOCKING_REASON_LABELS = {
      to_human: '停下等人工处理',
      block_auto_pause: '自动暂停（进度文档出现「## 阻塞点」）',
      turn_abnormal: '对话轮异常结束',
      silent_stall: '静默停摆告警（不切断链）',
      queue_hold: '排队等待告警（不切断链）',
      notify_failed: '通知发送失败',
      human_timeout: '人工超时未响应',
      gate_blocked: '权限审批被阻塞',
    }
    function blockingHead(r) {
      const reason = String(r.reason || '')
      const label = r.reasonText || BLOCKING_REASON_LABELS[reason] || ('原因：' + (reason || '未标注'))
      const phase = r.phaseText || PHASE_ZH[String(r.phase || '')] || (r.phase ? '（状态 ' + r.phase + '）' : '')
      const round = (r.round != null) ? '第 ' + r.round + ' 轮' : ''
      return [label, phase ? '（' + String(phase).replace(/^[（(]|[）)]$/g, '') + '）' : '', round].filter(Boolean).join(' · ')
    }
    // 一条日志的详情页：按 kind 把关键字段逐项展开，避免只看到压缩摘要。
    function logDetailLines(r) {
      const out = []
      const add = (k, v) => { if (v !== undefined && v !== null && v !== '') out.push(k + '：' + (typeof v === 'object' ? JSON.stringify(v) : String(v)).slice(0, 400)) }
      /* v0.4.93（T-48）：派发链类事件详情——行首摘要之外，把技术字段译成人话展开。 */
      if (dispatchRowText(r)) {
        add('发生轮次', r.round != null ? ('第 ' + Number(r.round) + ' 轮') : '')
        add('事件时间', fmtLocalTime(r.at))
        if (r.phase) add('阶段', PHASE_ZH[String(r.phase || '')] || r.phase)
        if (r.reason) add('原因（原文）', r.reason)
        if (r.via) add('投递通道', r.via === 'followup' ? 'agent.followup()（直接派发）' : r.via === 'tick' ? '定时巡检补投' : r.via === 'run-resume' ? '恢复运行后立即派发' : r.via === 'start' ? '开始任务首轮派发' : r.via)
        if (r.sha) add('注入内容指纹', String(r.sha).slice(0, 16) + '（与上一轮相同 = 补充内容没变化，指令前缀缓存命中）')
        if (r.parentSessionId) add('前序会话', String(r.parentSessionId).slice(-16))
        if (r.silentStallMin) add('告警阈值', r.silentStallMin + ' 分钟')
        return out
      }
      if (r.kind === 'gate') return gateDetailLines(r)
      if (r.kind === 'blocking') {
        // v0.4.20（用户指令②）：全部中文可读，不展示 updateKey / notified / silentStallMin 等内部键。
        // 旧日志（v0.4.20 前）没有 phaseText/reasonText/detailText，这里按字段兜底译成中文。
        const reasonZh = r.reasonText || BLOCKING_REASON_LABELS[String(r.reason || '')] || ('原因：' + (r.reason || '未标注'))
        const detailZh = r.detailText || [
          reasonZh,
          r.text ? ('具体情况：' + String(r.text)) : '',
          r.silentStallMin ? ('已静默超过 ' + r.silentStallMin + ' 分钟没有新进展（告警阈值）') : '',
          r.notified === true ? '已通过通知渠道告知人工' : (r.notified === false ? '尚未通知人工' : ''),
          r.updateKey ? '同一问题的提醒已合并，不会重复打扰' : '',
          r.round != null ? ('发生在第 ' + r.round + ' 轮') : '',
        ].filter(Boolean).join('；')
        add('阶段', r.phaseText || PHASE_ZH[String(r.phase || '')] || r.phase)
        add('阻塞原因', reasonZh)
        add('详细说明', detailZh)
        add('发生轮次', r.round != null ? ('第 ' + r.round + ' 轮') : '')
        add('事件时间', fmtLocalTime(r.at))
        add('原始文本', r.text)
        // 其余字段：只展示非内部键，且全部翻译成中文标签
        const restLabels = {
          runStatus: '运行状态', lastNote: '最近备注', stuckCount: '连续无进展轮数',
          emptyRounds: '空转轮数', hostStatus: '宿主会话状态',
        }
        for (const [k, v] of Object.entries(r || {})) {
          if (INTERNAL_LOG_KEYS.has(k) || v === undefined || v === null || v === '') continue
          if (typeof v === 'object') continue
          add(restLabels[k] || ('附加信息.' + k), v)
        }
      } else if (r.kind === 'correction') {
        // v0.4.20：轮次必须显眼——「第 N 轮纠偏（每 M 轮一次）」；旧日志没有 roundText 时按 round+1 生成。
        const every = r.everyNRounds || 5
        add('纠偏轮次', r.roundText || (r.round != null ? `第 ${Number(r.round) + 1} 轮纠偏（每 ${every} 轮一次）` : ''))
        add('纠偏节拍', r.trigger === 'rounds' ? `配置为每 ${every} 轮分析一次；本条若为「节拍检查」则未真正调用模型` : (r.trigger || ''))
        // 旧日志（v0.4.20 前）每轮都写一条：skipped 命中即为「跳过节拍的空记录」，界面明确标注，避免误解成每轮都纠偏。
        add('是否调用分析模型', r.skipped ? '否（本条仅为节拍检查/跳过记录，未调用模型；v0.4.20 起此类不再写日志）' : (r.outcome === 'disabled' ? '否（纠偏已关闭）' : '是'))
        add('模型结论', r.verdict || r.outcome)
        add('方向判定', r.direction)
        add('结论摘要', r.conclusion)
        add('纠偏建议', r.correction)
        add('严重度', r.severity
          ? `${({ none: '无', low: '低', medium: '中', high: '高' })[r.severity] || r.severity}`
            + (r.minSeverity ? `（注入门槛：${({ low: '低', medium: '中', high: '高' })[r.minSeverity] || r.minSeverity}）` : '')
          : '')
        add('依据（进度原文）', r.evidence)
        add('未注入原因', r.held)
        add('触发方式', r.trigger)
        add('提供方 / 模型', [r.provider, r.model].filter(Boolean).join(' / '))
        add('降级原因', r.reason)
        add('跳过说明', r.skipped)
        add('事件时间', fmtLocalTime(r.at))
      } else if (r.kind === 'plan-calibration') {
        // v0.4.36：计划校准明细——低频、只给建议、不写文档。
        const every = r.everyNRounds || 20
        add('校准轮次', r.roundText || (r.round != null ? `第 ${Number(r.round) + 1} 轮计划校准（每 ${every} 轮一次）` : ''))
        add('结论', r.outcome === 'supplement' ? '给出建议调整项（已随下一轮注入）'
          : r.outcome === 'no-need' ? '计划与实际一致，无需调整'
          : r.outcome === 'degraded' ? '降级：本次没有完成校准' : (r.outcome || ''))
        add('脱节判定', r.drift === 'stale' ? '计划与实际不一致' : r.drift === 'stuck' ? '疑似卡住' : (r.drift || ''))
        add('建议调整项', r.suggestion)
        add('判定依据', r.reason)
        add('进度编号', [r.doneCount != null ? `已完成 ${r.doneCount} 个` : '', r.maxNumber != null ? `最大编号 ${r.maxNumber}` : ''].filter(Boolean).join('｜'))
        add('提供方 / 模型', [r.provider, r.model].filter(Boolean).join(' / '))
        add('纪律', '只给建议、不写方案/计划/进度文档、不改固定指令；不触发 CACHE-MISS')
        add('事件时间', fmtLocalTime(r.at))
      }
      // 收尾：把剩余未展示字段（排除内部键与已展示的大字段）以「字段：值」列出，保证信息不丢。
      // v0.4.20：silentStallMin / updateKey / notified 等内部键一律不展示（用户明确要求「看不懂的信息不要加」）。
      for (const [k, v] of Object.entries(r || {})) {
        if (!INTERNAL_LOG_KEYS.has(k) && v !== undefined && v !== null && v !== '' && typeof v !== 'object') add('附加信息.' + k, v)
      }
      return out
    }
    // 通用可展开日志行：标题行点击展开/收起，展开后按字段逐个陈列。
    /**
     * v0.4.41（用户反馈①）：裁决记录详情——必须能看清「裁决了什么阻塞点、选了哪个方向、
     * 依据是什么」，而不是只说「已裁决」。
     */
    function gateAdviceDetailLines(r) {
      const out = []
      /* v0.4.41（用户反馈②「裁决日志还是旧日志」）：v0.4.41 之前的裁决记录只有 advice 字段，
       * 没有 direction/block。这里对旧记录做兜底：从 advice 文本里识别方向，并如实标注
       * 「旧记录，无阻塞点原文」——不假装有详情，也不让它只显示一句空话。 */
      const isLegacy = !r.direction && !r.directionLabel && !r.block
      let dirLabel = r.directionLabel || r.direction || ''
      if (!dirLabel && r.advice) {
        const a = String(r.advice)
        if (a.includes('按照任务模型推荐')) dirLabel = '按照任务模型推荐'
        else if (a.includes('最优方案') || a.includes('更优的实现')) dirLabel = '按照最优方案'
        else if (a.includes('最小改造') || a.includes('改动最小')) dirLabel = '按照最小改造'
        else if (a.includes('跳过') || a.includes('后续再定')) dirLabel = '跳过（后续再定）'
      }
      if (dirLabel) out.push('裁决方向：' + dirLabel)
      out.push('裁决场景：' + (r.scene === 'gate-review' ? '审批复审' : '阻塞点实施方向'))
      if (r.round != null) out.push('第 ' + r.round + ' 轮')
      if (r.block) {
        out.push('')
        out.push('被裁决的阻塞点原文：')
        for (const line of String(r.block).split('\n')) { if (line.trim()) out.push('  ' + line.trim()) }
      } else if (isLegacy) {
        out.push('')
        out.push('（这是升级前的旧记录：当时只保存了授权原文，没有存阻塞点原文；新一轮裁决会带完整详情）')
      }
      if (r.advice) {
        out.push('')
        out.push('写入任务的授权（原文）：')
        out.push('  ' + String(r.advice).slice(0, 900))
      }
      return out
    }

    function logDetailToggle(r, open, onToggle) {
      const head = r.kind === 'blocking' ? blockingHead(r) : logRowText(r)
      /* v0.4.41：裁决记录用专门的详情（方向 + 阻塞点原文 + 写入授权）。 */
      const label = r.kind === 'blocking' ? '⛔ 阻塞' : r.kind === 'correction' ? '🔄 纠偏'
        : r.kind === 'plan-calibration' ? '🧭 计划校准'
        : r.kind === 'gate-advice'
          ? '⚖ 裁决：' + (r.directionLabel || r.direction || (/按照任务模型推荐|任务模型推荐/.test(String(r.advice||'')) ? '按照任务模型推荐' : /最优方案|更优的实现/.test(String(r.advice||'')) ? '按照最优方案' : /最小改造|改动最小/.test(String(r.advice||'')) ? '按照最小改造' : /跳过|后续再定/.test(String(r.advice||'')) ? '跳过（后续再定）' : '—'))
        : r.kind === 'model-usage' ? '📊 用量'
: r.kind === 'gate-terminal' ? '⛔ 门禁终止'
        : r.kind === 'empty-round-notify' ? '📨 空转送达' : '[' + String(r.kind || 'log') + ']'
      if (!open) {
        return h('div', {
          style: { cursor: 'pointer', padding: '3px 0', borderBottom: '1px solid var(--dsw-alias-border-l2)' },
          onClick: onToggle, title: '点击展开完整明细',
        },
          h('span', { style: { color: logKindColor(r.kind) } }, label + ' '),
          h('span', { className: 'tpdesk-hint' }, fmtLocalTime(r.at) + ' ' + head),
          h('span', { className: 'tpdesk-hint', style: { opacity: 0.6 } }, ' ▸'))
      }
      return h('div', { style: { padding: '5px 0', borderBottom: '1px solid var(--dsw-alias-border-l2)' } },
        h('div', { style: { cursor: 'pointer' }, onClick: onToggle, title: '点击收起' },
          h('span', { style: { color: logKindColor(r.kind) } }, label + ' '),
          h('span', { className: 'tpdesk-hint' }, fmtLocalTime(r.at) + ' ' + head),
          h('span', { className: 'tpdesk-hint', style: { opacity: 0.6 } }, ' ▾')),
        h('div', { style: { margin: '4px 0 0 14px', padding: '6px 8px', background: 'var(--dsw-alias-bg-layer-2)', borderRadius: 4 } },
          (r.kind === 'gate-advice' ? gateAdviceDetailLines(r) : logDetailLines(r)).map((line, j) => h('div', { key: j, style: { fontSize: 11, lineHeight: 1.6, wordBreak: 'break-all' } }, line))))
    }
    // apply(ctx) 里赋值。任务管理页在 factory 内、apply 外，用这一层把客户端服务传进来。
    let openBoundSession = () => ({ ok: false, reason: 'uiWorkspace 尚未就绪' })

    /* 传送（T-102，docs/56）：后端只回报绑定会话和状态，不再因 not-live 解绑——DSH 重启后还没加载的会话也报 not-live，
     * 打开一次就加载了。DSH 明确报会话不存在（unknown session）才调 /project/unbind（v0.4.42：会话已删除应自动解绑）。 */
    async function teleportEntry(id, switchedNote = '') {
      const r = await api('/project/teleport', { id })
      if (!r || r.ok !== true) throw new Error((r && (r.reason || r.error)) || '传送失败')
      const tail = String(r.sessionId).slice(-12)
      let switched = null
      try { switched = openBoundSession(r.sessionId) }
      catch (err) { switched = { ok: false, reason: String(err && err.message || err) } }
      if (switched && switched.ok) {
        return { hint: r.status === 'not-live' ? '绑定会话 ' + tail + ' 之前没在 DSH 里加载，已打开' : '已切换到绑定会话 ' + tail + switchedNote }
      }
      if (r.status === 'not-live' && /unknown session/i.test(String((switched && switched.reason) || ''))) {
        const u = await api('/project/unbind', { id, sessionId: r.sessionId })
        return { hint: '绑定会话 ' + tail + ' 已删除，' + (u && u.ok ? '已自动解绑，可人工删除条目。' : '自动解绑没成功：' + ((u && (u.reason || u.error)) || '未知')) }
      }
      try {
        await navigator.clipboard.writeText(r.sessionId)
        return { hint: '没能切换主区域（' + ((switched && switched.reason) || '未知') + '）。sessionId 已复制。' + (r.guiHint || '') }
      } catch {
        return { hint: (r.guiHint || '') + '（sessionId=' + r.sessionId + '）' }
      }
    }

    async function api(path, body) {
      const init = body === undefined ? {} : {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      }
      let response
      try { response = await fetch(API + path, init) }
      catch (e) {
        throw new Error(`无法访问 Host 管理路由（${e.message}）。桌面端若走 IPC bridge 失败，请在 DSH 会话里改用 tp_* 工具配置。`)
      }
      const data = await response.json().catch(() => ({}))
      if (!response.ok || data.ok === false) {
        /* v0.4.76（缺陷修复）：error 缺失时回退读 reason——部分路由失败结果只带 reason
         * （服务端 wrap 现已归一化，这里是客户端侧防御，避免任何通道漏归一化时 UI 显示
         * 无意义的「HTTP 200」而丢掉真实失败原因）。 */
        const msg = typeof data.error === 'string' && data.error ? data.error
          : (typeof data.reason === 'string' && data.reason ? data.reason : '')
        /* v0.4.118（用户反馈：点了「派发下一步」像没反应）：保留结构化失败上下文
         * （reason / hint），让调用方能显示「怎么操作来恢复」而不只是技术错误串。
         * 不覆盖 error.message，旧调用方 catch (e) => e.message 行为完全不变。 */
        const error = new Error(msg || `HTTP ${response.status}`)
        error.result = data
        throw error
      }
      return data
    }

    function clone(v) { return v == null ? v : JSON.parse(JSON.stringify(v)) }
    /* v0.4.41：客户端深合并（与 registry.deepMergeConfig 同语义）——
     * 用于把「调用方显式覆盖项」并入 diffDraft 结果，避免 setState 异步导致刚改的值丢失。 */
    function mergeDeepClient(base, patch) {
      const out = { ...(base || {}) }
      for (const [k, v] of Object.entries(patch || {})) {
        if (v && typeof v === 'object' && !Array.isArray(v)
          && out[k] && typeof out[k] === 'object' && !Array.isArray(out[k])) {
          out[k] = mergeDeepClient(out[k], v)
        } else if (v !== undefined) out[k] = v
      }
      return out
    }
    function mask(v) { return v ? '******' + String(v).slice(-6) : '' }

    /* v0.4.22：整段灰色说明改为「悬停提示」。
     * v0.4.36（用户第 21 轮反馈②）：**所有**悬停提示统一成「一个 ? 图标」的样式，
     * 不再有「带虚线下划线的文字标签」（如「这些值是什么意思」「本页能做什么」「说明」）。
     * 做法：Hint 与 Tip 共用同一份渲染逻辑（? 图标 + 原生 title），
     * 且把 label 并入 title 作为前缀（如「这些值是什么意思：……」），信息一条不丢；
     * 所有 43 处调用点因此一次性统一，无需逐个改、也不会遗漏。
     * 调用点负责把 Hint/Tip 放在对应标题或标签**后面**（本轮已把独立成段的主要说明移到标题旁）。 */
    function Tip(props) {
      const text = String(props && props.text || '')
      if (!text) return null
      return h('span', {
        className: 'tp-tip',
        tabIndex: 0,
        title: text,
        'aria-label': text,
        style: props && props.inline ? { marginLeft: 6 } : undefined,
      }, '?')
    }

    /** Hint = Tip 的别名：label 并入 title 前缀，统一渲染成「?」。 */
    function Hint(props) {
      const text = String(props && props.text || '')
      if (!text) return null
      const label = String(props && props.label || '')
      const merged = label && label !== '说明' ? `${label}：${text}` : text
      return h(Tip, { text: merged, inline: props && props.inline })
    }

    function Field(props) {
      const { label, value, onChange, placeholder, type, list, disabled, hint, tip, min, max, step } = props
      return h('div', { className: 'tp-field' },
        h('label', { title: tip || hint || undefined },
          label, tip || hint ? h(Tip, { text: tip || hint }) : null),
        type === 'textarea'
          ? h('textarea', { className: 'tp-textarea', value: value || '', placeholder, disabled, title: tip || hint || placeholder, onChange: e => onChange(e.target.value) })
          : h('input', {
              className: 'tp-input', type: type || 'text', value: value || '', placeholder, list, disabled, min, max, step,
              title: tip || hint || placeholder,
              onChange: e => onChange(e.target.value),
            }),
        /* 说明改为悬停：只有显式要求常显（hintAlways）时才铺一行 */
        hint && props.hintAlways ? h('span', { className: 'tp-muted' }, hint) : null,
      )
    }

    function Check(props) {
      return h('label', { className: 'tp-check', title: props.tip || props.label },
        h('input', { type: 'checkbox', checked: props.checked === true, disabled: props.disabled, title: props.tip || props.label, onChange: e => props.onChange(e.target.checked) }),
        props.label)
    }

    /* 2026-12-01（用户反馈：英文分号 `;` 输不进去，框里什么都不显示）：
     *
     * 这批输入框原来是「数组 join('; ') 显示 + onChange 里 split→filter(Boolean)→存数组」的纯受控写法。
     * 于是空框里敲一个英文分号：';'.split(/[;\n]/) → ['',''] → filter(Boolean) → [] → 回显 ''，
     * **刚敲的分号立刻被吞**；先打路径再打分号也一样（结尾空项被过滤）。中文全角 '；' 不在 split 规则里
     * 所以能留住，但它是路径字符、不是分隔符，最终存成一条畸形路径（真实事故：两个目录被拼成
     * `D:\projects\my-app；D:\projects\_evidence\handover`，两个都失效）。
     *
     * 修法：**编辑期间保留原始文本**（raw 串），只在「保存配置」时再 split。
     * 数组仍是唯一持久化形态，归一化（config.js 的 toList 自带 trim+filter(Boolean)）不变；
     * 输入框只是获得「正在编辑的文本」这一层缓冲，分号/换行都能正常显示。
     * 用不受 Suspense 影响的模块级 Map 存草稿文本，键 = 字段路径；草稿被外部改写（切换任务条目、
     * 点「恢复默认规则」）时，由调用方 clearListDraft(key) 放弃缓冲、回到数组渲染。 */
    const listDrafts = new Map()
    const listDraftText = (key, arr) => (listDrafts.has(key) ? listDrafts.get(key) : (Array.isArray(arr) ? arr.join('; ') : ''))
    const setListDraft = (key, text) => { listDrafts.set(key, String(text ?? '')) }
    const clearListDraft = (key) => { listDrafts.delete(key) }
    /** 保存前把草稿文本写回数组：分号/竖线/换行都算分隔符，trim 后丢空项（与旧行为一致）。 */
    const listFromDraft = (text) => String(text || '').split(/[;|\n]/).map(s => s.trim()).filter(Boolean)
    /* 与 api() 同一通道，但 ok:false 时原样返回结果：创建计划要读 needsPlanPath / needsOverwrite 等字段。 */
    async function apiResult(path, body) {
      let response
      try {
        response = await fetch(API + path, {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
        })
      } catch (e) {
        throw new Error(`无法访问 Host 管理路由（${e.message}）。桌面端若走 IPC bridge 失败，请在 DSH 会话里改用 tp_* 工具配置。`)
      }
      return response.json().catch(() => ({ ok: false, reason: `HTTP ${response.status}` }))
    }

    const PLAN_STATUS_TEXT = {
      analyzing: '分析方案中：模型在写分析报告，写完自动校验',
      writing: '写计划中：模型在按计划格式写计划，写完自动校验',
      waiting_answers: '等你回答问题',
      infeasible: '分析结论是「不可行」，等你决定',
      done: '计划已生成',
      failed: '创建失败',
      cancelled: '已取消',
    }

    /* 「创建计划」（docs/17）：挂在任务页「文档绑定」里。状态全部来自 /state 的 active.planCreate；
     * 按钮只调 /project/plan/*，之后只刷新状态、不重建配置草稿。桌面端没有 window.prompt，路径和覆盖都在面板里问。 */
    function PlanCreatePanel(props) {
      const { entryId, plan, runStatus, sessionId, dirty, onRefresh, onConfigChanged } = props
      const [busy, setBusy] = useState(false)
      const [err, setErr] = useState('')
      const [msg, setMsg] = useState('')
      const [askPath, setAskPath] = useState(null)
      const [askOverwrite, setAskOverwrite] = useState(null)
      const [picks, setPicks] = useState({})
      const [notes, setNotes] = useState({})
      const status = plan ? String(plan.status || '') : ''
      const inTurn = status === 'analyzing' || status === 'writing'
      const questions = (plan && plan.questions) || []

      useEffect(() => {
        if (!inTurn || !onRefresh) return undefined
        const timer = setInterval(() => { onRefresh() }, 5000)
        return () => clearInterval(timer)
      }, [inTurn, onRefresh])
      useEffect(() => {
        setPicks({}); setNotes({}); setAskPath(null); setAskOverwrite(null); setErr(''); setMsg('')
      }, [entryId, plan && plan.startedAt])

      const step = async (fn) => {
        setBusy(true); setErr(''); setMsg('')
        try { await fn() } catch (e) { setErr(e.message) }
        finally {
          setBusy(false)
          if (onRefresh) await onRefresh()
        }
      }
      const post = async (path, body, okText) => {
        const r = await apiResult(path, { id: entryId, ...body })
        if (!r || r.ok === false) throw new Error((r && (r.reason || r.error)) || '操作失败')
        setMsg(okText)
        return r
      }
      const create = (extra = {}) => step(async () => {
        const r = await apiResult('/project/plan/create', { id: entryId, ...extra })
        if (extra.planPath && onConfigChanged) await onConfigChanged()
        if (r && r.needsPlanPath) { setAskOverwrite(null); setAskPath({ value: r.suggestedPlanPath || '' }); return }
        if (r && r.needsOverwrite) { setAskPath(null); setAskOverwrite({ files: r.existing || [], planPath: extra.planPath || '' }); return }
        if (!r || r.ok === false) throw new Error((r && (r.reason || r.error)) || '创建失败')
        setAskPath(null); setAskOverwrite(null)
        setMsg('已开始：模型先分析方案，写完插件自动校验')
      })
      const cancel = () => step(() => post('/project/plan/cancel', {}, '已取消创建计划'))
      const answer = (useDefaults) => step(() => post('/project/plan/answer', useDefaults
        ? { useDefaults: true }
        : { answers: questions.map((q) => ({ id: q.id, choice: picks[q.id] || '', note: notes[q.id] || '' })) },
      '已提交：模型开始写计划，写完插件自动校验'))
      const revalidate = () => step(async () => {
        const r = await post('/project/plan/validate', {}, '')
        setMsg(r.valid ? `校验通过：${(r.tasks || []).length} 个任务` : `校验没通过：${(r.errors || []).length} 处要改`)
      })

      const sessionWhy = sessionId ? '' : '任务还没绑定会话：先绑定会话（不用点开始）'
      const blockedWhy = runStatus === 'running' ? '任务运行中：先暂停或停止，再创建计划'
        : (sessionWhy || (dirty ? '有没保存的配置改动：先点「保存配置」' : ''))
      const list = (items) => h('ul', { className: 'tp-plan-list' }, ...items.map((t, i) => h('li', { key: i }, t)))
      const files = plan ? [
        plan.analysisPath ? `分析报告：${plan.analysisPath}` : '',
        plan.planPath ? `计划：${plan.planPath}` : '',
      ].filter(Boolean) : []
      const idle = !inTurn && status !== 'waiting_answers' && status !== 'infeasible'

      return h('div', { className: 'tp-plan', 'data-plan-status': status || 'none' },
        h('div', { className: 'tp-plan-head' },
          h('span', { className: 'tp-title' }, '创建计划'),
          h(Tip, { text: '先按「制定计划指令」分析方案：逐条判断可行性，找出模糊和缺失的地方，要你拍板的列成问题；你回答后再按「计划格式」写计划。每步写完插件自动校验，缺项会让模型补一次。两份规范在项目的 .dsh-task-pilot/instructions/ 下，可以按项目改。创建期间任务不能开始。' }),
          status ? h('span', { className: 'tp-muted' }, `状态：${PLAN_STATUS_TEXT[status] || status}${inTurn && Number(plan.attempt) > 1 ? '（补正中）' : ''}`) : null),
        files.length ? h('span', { className: 'tp-muted' }, files.join(' · ')) : null,

        askPath ? h('div', { className: 'tp-plan-q' },
          h('span', null, '「计划」现在和进度文档是同一个文件，创建计划要单独的计划文件。填路径（相对项目目录或绝对路径）：'),
          h('input', { className: 'tp-input', value: askPath.value, disabled: busy, onChange: (e) => setAskPath({ value: e.target.value }) }),
          h('span', { className: 'tp-muted' }, '确定后这个路径会写进「文档绑定」，固定指令前缀随之重建（这个会话有一次缓存 miss）。'),
          h('div', { className: 'tp-plan-head' },
            h('button', { className: 'tp-btn', disabled: busy || !askPath.value.trim(), onClick: () => create({ planPath: askPath.value.trim() }) }, '用这个路径创建'),
            h('button', { className: 'tp-btn', disabled: busy, onClick: () => setAskPath(null) }, '取消'))) : null,

        askOverwrite ? h('div', { className: 'tp-plan-q' },
          h('span', null, '这些文件已有内容：'),
          list(askOverwrite.files),
          h('span', { className: 'tp-muted' }, '覆盖后旧文件先移进回收目录（可找回），计划位置留一个占位，再由模型重写。'),
          h('div', { className: 'tp-plan-head' },
            h('button', { className: 'tp-btn', disabled: busy, onClick: () => create({ overwrite: true, ...(askOverwrite.planPath ? { planPath: askOverwrite.planPath } : {}) }) }, '覆盖并创建'),
            h('button', { className: 'tp-btn', disabled: busy, onClick: () => setAskOverwrite(null) }, '取消'))) : null,

        inTurn ? h('div', { className: 'tp-plan-head' },
          h('span', { className: 'tp-muted' }, `这一步开始于 ${plan.turnStartedAt ? new Date(plan.turnStartedAt).toLocaleTimeString() : '—'}，面板每 5 秒刷新；单步超过 30 分钟算失败。`),
          h('button', { className: 'tp-btn', disabled: busy, onClick: cancel }, '取消创建')) : null,

        status === 'waiting_answers' ? h('div', { className: 'tp-plan' },
          h('span', null, `分析结论：${plan.conclusion || '—'}。下面 ${questions.length} 个问题要你定，没选的按推荐处理：`),
          ...questions.map((q) => h('div', { key: q.id, className: 'tp-plan-q' },
            h('span', { className: 'tp-plan-q-title' }, `${q.id} ${q.title}`),
            q.why ? h('span', { className: 'tp-muted' }, `为什么问：${q.why}`) : null,
            ...(q.options || []).map((o) => h('label', { key: o.key, className: 'tp-plan-opt' },
              h('input', { type: 'radio', name: `tp-plan-${q.id}`, checked: picks[q.id] === o.key, disabled: busy, onChange: () => setPicks((p) => ({ ...p, [q.id]: o.key })) }),
              h('span', null, `${o.key}. ${o.text}${q.recommend === o.key ? '（推荐）' : ''}`))),
            q.recommendReason ? h('span', { className: 'tp-muted' }, `推荐理由：${q.recommendReason}`) : null,
            q.fallback ? h('span', { className: 'tp-muted' }, `不回答时：${q.fallback}`) : null,
            h('input', { className: 'tp-input', value: notes[q.id] || '', placeholder: '补充说明（可选）', disabled: busy, onChange: (e) => setNotes((n) => ({ ...n, [q.id]: e.target.value })) }))),
          h('div', { className: 'tp-plan-head' },
            h('button', { className: 'tp-btn', disabled: busy || !!sessionWhy, onClick: () => answer(false) }, '提交回答，开始写计划'),
            h('button', { className: 'tp-btn', disabled: busy || !!sessionWhy, onClick: () => answer(true) }, '全部按推荐'),
            h('button', { className: 'tp-btn', disabled: busy, onClick: cancel }, '取消创建'))) : null,

        status === 'infeasible' ? h('div', { className: 'tp-plan-q' },
          h('span', null, `模型分析后认为方案不可行，理由见分析报告：${plan.analysisPath || ''}`),
          h('span', { className: 'tp-muted' }, '可以先改方案再重新分析；也可以坚持按方案写计划（分析里的风险会写进对应任务）；或者取消。'),
          h('div', { className: 'tp-plan-head' },
            h('button', { className: 'tp-btn', disabled: busy || !!sessionWhy, onClick: () => step(() => post('/project/plan/proceed', { action: 'reanalyze' }, '已重新开始分析')) }, '重新分析'),
            h('button', { className: 'tp-btn', disabled: busy || !!sessionWhy, onClick: () => step(() => post('/project/plan/proceed', { action: 'continue' }, '已开始写计划：分析里的风险会写进对应任务')) }, '仍按方案写计划'),
            h('button', { className: 'tp-btn', disabled: busy, onClick: cancel }, '取消创建'))) : null,

        status === 'done' ? h('div', { className: 'tp-plan-q' },
          h('span', { className: 'tp-ok' }, `计划已生成并通过校验：${plan.taskCount || 0} 个任务。先过目，确认后再点「开始」。`),
          (plan.warnings || []).length ? h('span', { className: 'tp-muted' }, `提醒（不挡生成，共 ${plan.warnings.length} 条）：`) : null,
          (plan.warnings || []).length ? list(plan.warnings.slice(0, 8)) : null) : null,

        status === 'failed' ? h('div', { className: 'tp-plan-q' },
          h('span', { className: 'tp-err' }, '失败原因：'),
          list((plan.errors || []).slice(0, 10)),
          h('span', { className: 'tp-muted' }, '可以手改计划后点「重新校验」，或者重新创建。')) : null,

        idle ? h('div', { className: 'tp-plan-head' },
          h('button', { className: 'tp-btn', disabled: busy || !!blockedWhy, title: blockedWhy || '按「制定计划指令」分析方案，再按「计划格式」写计划', onClick: () => create() }, status ? '重新创建计划' : '创建计划'),
          status === 'done' || status === 'failed' ? h('button', { className: 'tp-btn', disabled: busy, onClick: revalidate }, '重新校验') : null,
          blockedWhy ? h('span', { className: 'tp-muted' }, blockedWhy) : null) : null,
        err ? h('p', { className: 'tp-err' }, err) : null,
        msg ? h('p', { className: 'tp-ok' }, msg) : null)
    }

    /**
     * v0.4.35（用户第 20 轮反馈⑤）：附加只读参考「＋」多选增量添加。
     * 点击「＋」打开当前项目目录的候选 md 文档清单（复用 /project/documents 的 docList），
     * 可一次勾选多个，确认后把所选相对路径**增量**并入 documents.referencePaths（已存在的不重复添加）。
     * 关掉后再点「＋」还能继续增量添加；不取代原有的手填文本框（手填仍可精确指定绝对路径）。
     */
    /**
     * v0.4.43（用户反馈「文档绑定的箭头展开后看不到目录下的文件，无法选择」）：
     * 原生 <datalist> 只是浏览器自动补全，输入框为空时不显示候选，且无法点开浏览——
     * 所以看起来就是「展开没有文件」。这里提供**可点开的单选清单**（带搜索框），
     * 与「＋」多选选择器同一交互模式；手填输入框保留（仍可精确写绝对路径）。
     */
    function SingleDocPicker(props) {
      const { docs, value, busy, onPick, onClose, title, onSearch } = props
      const [q, setQ] = useState('')
      /* v0.4.44（用户反馈「搜索框架设计也搜不出来」）：根因是前端只过滤已取回的列表，
       * 而列表可能被上限截断（某项目 850 个 .md 只取 500）。改为**输入关键词时请求后端全库搜索**，
       * 保证「该搜到的搜得到」；无关键词时用传入的默认列表。 */
      const [remote, setRemote] = useState(null)
      const [searching, setSearching] = useState(false)
      useEffect(() => {
        const kw = q.trim()
        if (!kw) { setRemote(null); setSearching(false); return undefined }
        setSearching(true)
        const timer = setTimeout(async () => {
          try {
            const r = await api('/project/documents', { id: props.entryId, keyword: kw })
            setRemote((r && r.docs) || [])
          } catch { setRemote([]) }
          finally { setSearching(false) }
        }, 250)
        return () => clearTimeout(timer)
      }, [q, props.entryId])
      const kw = q.trim().toLowerCase()
      const list = remote !== null
        ? remote
        : (docs || []).filter(d => {
            if (!kw) return true
            return String(d.relative || '').toLowerCase().includes(kw)
          })
      return h('div', { className: 'tp-refpicker', 'data-docpicker': 'true' },
        h('div', { className: 'tp-refpicker-head' },
          h('span', null, title || '从项目目录选择文档（可搜索，点击即选中）'),
          h('span', { className: 'tp-spacer' }),
          h('button', { className: 'tp-btn', disabled: busy, onClick: onClose, title: '关闭，不写入任何改动' }, '取消')),
        h('div', { className: 'tp-row', style: { marginTop: 6 } },
          h('input', {
            className: 'tp-input', placeholder: searching ? '搜索中…' : '输入关键词全库搜索，例如 框架设计 / 方案 / 实施记录',
            value: q, onChange: e => setQ(e.target.value), autoFocus: true,
          })),
        h('div', { className: 'tp-refpicker-list' },
          list.length === 0
            ? h('span', { className: 'tp-muted' }, kw
                ? '（全库搜索没有匹配「' + q.trim() + '」的 .md 文档；换个关键词，或直接手填绝对路径）'
                : '（项目目录内没有找到 .md 文档；请确认项目目录路径是否正确，或直接手填绝对路径）')
            : list.map(d => h('button', {
                key: d.relative, className: 'tp-refpicker-item',
                style: { cursor: 'pointer', textAlign: 'left', background: 'transparent', border: 0, font: 'inherit', color: 'inherit', padding: '3px 4px', width: '100%' },
                title: d.path || d.relative,
                onClick: () => { onPick(String(d.relative || '')); onClose() },
              }, (String(d.relative) === String(value) ? '✓ ' : '') + d.relative))))
    }

    function RefPicker(props) {
      const { docs, existing, busy, onAdd, onClose } = props
      const [picked, setPicked] = useState({})
      const already = new Set((existing || []).map(x => String(x).replace(/\\/g, '/')))
      const candidates = (docs || []).filter(d => !already.has(String(d.relative || '').replace(/\\/g, '/')))
      const chosen = candidates.filter(d => picked[d.relative]).map(d => d.relative)
      return h('div', { className: 'tp-refpicker', 'data-refpicker': 'true' },
        h('div', { className: 'tp-refpicker-head' },
          h('span', null, '从当前项目目录勾选附加只读参考（可多选，已添加的不再列出）'),
          h('span', { className: 'tp-spacer' }),
          h('button', { className: 'tp-btn', disabled: busy, onClick: onClose, title: '关闭选择器，不写入任何改动' }, '取消')),
        h('div', { className: 'tp-refpicker-list' },
          candidates.length === 0
            ? h('span', { className: 'tp-muted' }, '（项目目录内没有可新增的 .md 文档，或都已被添加）')
            : candidates.map(d => h('label', { key: d.relative, className: 'tp-refpicker-item', title: d.path || d.relative },
                h('input', {
                  type: 'checkbox', checked: Boolean(picked[d.relative]),
                  onChange: e => setPicked(prev => ({ ...prev, [d.relative]: e.target.checked })),
                }),
                h('span', null, d.relative)))
        ),
        h('div', { className: 'tp-refpicker-foot' },
          h('span', { className: 'tp-muted' }, `已选 ${chosen.length} 个`),
          h('span', { className: 'tp-spacer' }),
          h('button', {
            className: 'tp-btn', 'data-primary': true, disabled: busy || chosen.length === 0,
            title: '把勾选的文档增量加入附加只读参考（不覆盖已有项；之后仍可再点 ＋ 继续添加）',
            onClick: () => { onAdd(chosen); onClose() },
          }, '添加所选')))
    }

    /** docs/24 T-80：共用备选和主模型是同一家供应商时的提醒；两边供应商都不为空且相同才提醒。 */
    function sameProviderHint(primary, fallback) {
      const p = String(primary || '').trim()
      return p && p === String(fallback || '').trim() ? '备选和主模型是同一家供应商，这一家不通时两个都不通' : ''
    }

    /** v0.4.118（用户反馈：点「派发下一步」没反应、提示只有英文 needsRebind）：
     *  把派发失败原因归到几类，每类给中文「发生了什么 + 怎么做」的操作指引。
     *  纯函数、零依赖，便于单测；server 值取 /project/dispatch 返回体（可能经 api()
     *  作为 e.result 带过来），也兼容直接传 reason 字符串。 */
    function dispatchFailure(server) {
      const r = (server && typeof server === 'object') ? server : {}
      const reason = String(r.reason || r.error || (typeof server === 'string' ? server : '') || '')
      const hit = (re) => re.test(reason)
      /* needsRebind 优先级最高：固定指令/文档变更需要确认一次缓存 miss 重建，
       * 这是用户最容易卡住、也最需要「点哪里」指引的一种。 */
      if (hit(/needsRebind/i)) return {
        tone: 'warn', reason,
        text: '固定指令或绑定的文档已变更，前缀失效，引擎已停止派发（needsRebind）。',
        hint: '点顶部「保存配置」确认重建前缀（接受一次缓存 miss），等它提示成功后，再点「派发下一步」。',
        action: 'rebuild',
      }
      if (hit(/^cooldown |^每小时上限/)) return {
        tone: 'info', reason,
        text: '触发了插件自己的节流（冷却或每小时派发上限），到点会自动放行。',
        hint: '无需重复点击；等冷却/限额窗口过去后 tick 会自动补投，也可稍后手动再点。',
      }
      if (hit(/轮次上限/)) return {
        tone: 'warn', reason,
        text: '任务已到轮次上限（maxRoundsPerTask），引擎停止自动派发。',
        hint: '这是防失控的护栏：先人工核对任务进展，确认还需要继续就调大「每小时/任务轮次」上限并保存，再点「派发下一步」。',
      }
      if (hit(/dispatch\.mode=manual/)) return {
        tone: 'warn', reason,
        text: '该任务处于手动派发模式（dispatch.mode=manual），tick 不会自动派发。',
        hint: '在「任务管理」里把派发模式改回自动并保存；或保持手动模式、由你点「派发下一步」推进每一轮。',
      }
      if (hit(/gate:\s*agent\.status=|agent\.status=/) || hit(/留待 tick 补投/)) return {
        tone: 'info', reason,
        text: '绑定的会话正忙，本轮指令已留好，等到这一轮结束会自动补投（不是没派发）。',
        hint: '无需重复点击；等会话跑完当前轮次即可。急的话可先「暂停」，但暂停不会丢掉这次已留好的指令。',
      }
      if (/\bin-flight\b/i.test(reason)) return {
        tone: 'info', reason,
        text: '上一次派发还在进行中，本次请求被并发闸拦下。',
        hint: '稍等片刻再点「派发下一步」；上一轮完成后的补投照常。',
      }
      if (hit(/phase=|waiting_human|串行协同|未持有令牌|runStatus=/)) return {
        tone: 'warn', reason,
        text: '当前阶段/运行状态不允许手动派发。',
        hint: '看顶部状态：done 点「开始」；waiting_human 先处理人工待办再点「继续」；paused 点「继续」；串行协同等对端交棒。',
      }
      if (hit(/这个任务已停用|disabled/)) return {
        tone: 'warn', reason,
        text: '这个任务已停用，不能派发。',
        hint: '到「任务管理」里把该条目重新「启用」，再回来派发。',
      }
      if (hit(/配置无效|文件路径|不存在|not found|校验/)) return {
        tone: 'warn', reason,
        text: '任务配置或绑定的文档有问题，派发被拦下。',
        hint: '到「任务」页核对三份文档路径与固定指令，点「保存配置」后再派发。',
      }
      return { tone: 'err', reason, text: reason || '派发没有成功。', hint: '若反复失败，点「刷新」并重开本标签页；仍不行可到任务日志看最近错误。' }
    }

    /** 供应商 + 模型双下拉；数据来自 Host 的 /models，两个模型组可独立选同一个模型。warn 非空时在下拉下面显示一行提醒。 */
    function ModelSelect(props) {
      const { label, provider, model, providers, onChange, hint, disabled, warn } = props
      const current = (providers || []).find(p => p.id === provider)
      const options = current?.models || []
      return h('div', { className: 'tp-field', style: { minWidth: 280, maxWidth: 420 } },
        h('label', { style: disabled ? { opacity: 0.6 } : undefined, title: hint || undefined },
          label, hint ? h(Tip, { text: hint }) : null),
        h('div', { className: 'tp-row' },
          h('select', {
            className: 'tp-select', style: { flex: 1, minWidth: 0 }, value: provider || '', disabled,
            title: '供应商：留空表示使用 DSH 默认；分析模型建议与任务模型分开，避免限流互相挤占',
            /* v0.4.23（用户反馈④）：切换供应商时**保留当前 model 文本**，不要无条件置空——
             * 无条件置空会让「只换供应商、还没选模型」的中间态把已配置的模型丢掉，
             * 保存后配置就变成空模型。是否有效由保存时的校验决定。 */
            onChange: e => onChange(e.target.value, model || ''),
          },
          h('option', { value: '' }, '（供应商：留空 = DSH 默认）'),
          (providers || []).map(p => h('option', { key: p.id, value: p.id }, p.name || p.id))),
          h('select', {
            className: 'tp-select', style: { flex: 1, minWidth: 0 }, value: model || '', disabled,
            title: '模型：留空表示使用 DSH 默认；纠偏/代答只需「有界分类」能力，便宜稳定的模型即可，不必更贵',
            onChange: e => onChange(provider, e.target.value),
          },
          h('option', { value: '' }, '（模型：留空 = DSH 默认）'),
          /* v0.4.23（用户反馈④）：已保存的 model 若不在当前目录里（供应商临时不可用、
           * 目录未刷新、或模型名改过），<select value> 找不到匹配项会**显示为空**，
           * 看起来就像「保存后又变空」。这里把已存值补一个 option 兜底显示，
           * 用户能看见真实值，也能继续保存而不丢配置。 */
          (model && !options.some(m => m.id === model))
            ? h('option', { key: '__saved__', value: model }, model + '（当前已保存）')
            : null,
          options.map(m => h('option', { key: m.id, value: m.id }, m.name || m.id)))),
        warn ? h('p', { className: 'tp-warn' }, warn) : null,
      )
    }

    /* v0.4.93（T-33）：任务模型栏 + 失败备选模型「＋」下拉。
     * 无状态组件：不存状态、不用 hooks，旧数组绝不原地改，每次改动都调 onChange(新数组, 开关)。
     * 行为约定（与后端 normalize 兼容）：添加第一个备选自动勾上开关；删光备选自动取消开关；
     * 供应商/模型没选全的行提示「保存时会被丢掉」（后端归一化只留两者都非空的候选）；
     * 已保存但不在目录里的 provider/model 补「（当前已保存）」option 兜底显示（v0.4.23 同款）。 */
    function TaskModelField(props) {
      const {
        sessionModelText, placeholder, hint,
        candidates, enabled, providers, onChange, busy = false,
      } = props
      const list = (Array.isArray(candidates) ? candidates : [])
        .map(c => ({ provider: String(c && c.provider || ''), model: String(c && c.model || '') }))
      const full = list.length >= 5
      const providersList = Array.isArray(providers) ? providers : []
      const hasCatalog = providersList.length > 0
      const setList = (next, on) => onChange(next, on === undefined ? enabled : on)
      const addRow = () => {
        if (full) return
        const next = [...list, { provider: '', model: '' }]
        setList(next, next.length === 1 ? true : undefined)
      }
      const move = (i, delta) => {
        const j = i + delta
        if (j < 0 || j >= list.length) return
        const next = [...list]
        const tmp = next[i]
        next[i] = next[j]
        next[j] = tmp
        setList(next)
      }
      const remove = (i) => {
        const next = list.filter((_, k) => k !== i)
        setList(next, next.length === 0 ? false : undefined)
      }
      const patch = (i, field, value) => {
        const next = list.map((row, k) => {
          if (k !== i) return row
          const updated = { ...row, [field]: value }
          // 换供应商时：新供应商下没有当前模型就把模型清空
          if (field === 'provider') {
            const np = providersList.find(p => p.id === value)
            if (np && !(np.models || []).some(m => m.id === updated.model)) updated.model = ''
          }
          return updated
        })
        setList(next)
      }
      const modelOptions = (row) => {
        const np = providersList.find(p => p.id === row.provider)
        const options = np ? (np.models || []) : []
        const extra = row.model && !options.some(m => m.id === row.model)
          ? [h('option', { key: '__saved__', value: row.model }, row.model + '（当前已保存）')]
          : []
        const providerExtra = row.provider && !providersList.some(p => p.id === row.provider)
          ? [h('option', { key: '__saved_p__', value: row.provider }, row.provider + '（当前已保存）')]
          : []
        return { options, extra, providerExtra }
      }
      return h('div', { className: 'tp-field', style: { minWidth: 280, maxWidth: 460 } },
        h('label', { style: { opacity: 0.6 } }, '任务模型（自动识别当前会话，不可设置）'),
        h('div', { className: 'tp-row' },
          h('input', {
            className: 'tp-input', readOnly: true, disabled: true,
            value: sessionModelText, placeholder,
            title: '当前会话正在用的模型，自动识别，不能在这里改。右边 ＋ 添加任务模型失败时切换用的备选模型',
          }),
          h('button', {
            className: 'tp-btn', 'data-primary': true,
            disabled: busy || full || !hasCatalog,
            title: !hasCatalog
              ? '读不到 DSH 的模型列表，暂时不能添加'
              : (full ? '已有 5 个备选，不能再加' : '添加一个备选模型：任务模型请求失败、DSH 自己重试也没救回时，按备选从上到下依次切换。在当前会话里切换，不新建会话；任务模型这一轮因上游故障报错、或模型返回空回答时，换到备选马上重发一轮；备选也报错就换下一个；用备选做完一轮后先试一次原来的模型，通了就切回，不通就继续用备选，下一轮做完再试。最多 5 个'),
            onClick: addRow,
          }, '＋'),
          full ? h('span', { className: 'tp-muted' }, '最多 5 个') : null),
        !hasCatalog ? h('div', { className: 'tp-muted' }, '读不到 DSH 模型列表，确认 DSH 里模型可用后刷新本页') : null,
        list.map((row, i) => {
          const { options, extra, providerExtra } = modelOptions(row)
          return h('div', { key: i, className: 'tp-row', style: { flexWrap: 'wrap', gap: 4 } },
            h('span', { className: 'tp-muted', style: { minWidth: 52 }, title: '切换顺序：备选 1 最先试，它也失败才试备选 2，依此类推' }, `备选 ${i + 1}`),
            h('select', {
              className: 'tp-select', style: { flex: 1, minWidth: 120 }, value: row.provider,
              title: '备选模型的供应商，列表来自 DSH 的模型配置。先选供应商，再选模型',
              onChange: e => patch(i, 'provider', e.target.value),
            },
            h('option', { value: '' }, '（选择供应商）'),
            providerExtra,
            providersList.map(p => h('option', { key: p.id, value: p.id }, p.name || p.id))),
            h('select', {
              className: 'tp-select', style: { flex: 1, minWidth: 120 }, value: row.model,
              disabled: !row.provider,
              title: row.provider
                ? '备选模型，列出所选供应商下的模型。供应商和模型都选好，这一行才生效'
                : '先选左边的供应商',
              onChange: e => patch(i, 'model', e.target.value),
            },
            h('option', { value: '' }, '（选择模型）'),
            extra,
            options.map(m => h('option', { key: m.id, value: m.id }, m.name || m.id))),
            h('button', {
              className: 'tp-btn', disabled: i === 0,
              title: '上移：更早尝试这个备选', 'aria-label': `备选 ${i + 1} 上移`,
              onClick: () => move(i, -1),
            }, '↑'),
            h('button', {
              className: 'tp-btn', disabled: i === list.length - 1,
              title: '下移：更晚尝试这个备选', 'aria-label': `备选 ${i + 1} 下移`,
              onClick: () => move(i, 1),
            }, '↓'),
            h('button', {
              className: 'tp-btn', title: '删除这个备选', 'aria-label': `备选 ${i + 1} 删除`,
              onClick: () => remove(i),
            }, '✕'),
            (!row.provider || !row.model)
              ? h('div', { className: 'tp-muted', style: { width: '100%' } }, '这一行没选全，保存时会被丢掉')
              : null)
        }),
        list.length ? h(Check, {
          label: '失败时自动切换到备选', checked: enabled,
          tip: '勾选：任务模型请求失败（限流、额度用完、服务端出错、超时、网络断开、空回复）且 DSH 自己重试也没救回时，按备选顺序换模型，在当前会话里重发这一轮。鉴权失败、上下文超长不换。备选都试过仍失败，交回原来的「换会话 / 转人工」流程；你在会话里发一条消息会清空「已试过」的记录。换过去后不会自动换回，要换回请在对话里手动选模型。不勾：只保存备选，不切换。添加第一个备选时自动勾上，删光备选时自动取消',
          onChange: v => setList(list, v),
        }) : null,
        h(Hint, { text: hint || '', label: '说明' }),
      )
    }

    /** v0.4.3 未绑定会话下拉 + 绑定按钮。 */
    function UnboundSessionPicker({ sessions, busy, onBind }) {
      const [pick, setPick] = useState('')
      const options = sessions || []
      const value = options.some(s => s.sessionId === pick) ? pick : (options[0] || {}).sessionId || ''
      return h('div', { className: 'tp-row' },
        h('select', {
          className: 'tp-select', style: { flex: 1, minWidth: 0 }, value,
          title: '选择一个当前未绑定的 DSH 会话，把这个任务绑定过去；绑定后派发都发到该会话',
          onChange: e => setPick(e.target.value),
        },
        options.map(s => h('option', { key: s.sessionId, value: s.sessionId },
          `${String(s.sessionId).slice(-12)}… ${s.cwd ? '· ' + s.cwd.split('\\').pop() : ''} ${s.status ? '· ' + s.status : ''}`))),
        h('button', {
          className: 'tp-btn', 'data-primary': true, disabled: busy || !value,
          onClick: () => onBind(value),
        }, '绑定到当前任务'))
    }

    /** v0.4.3 本条目历史会话清单（只读展示）。 */
    function HistorySessionList({ history, disposed }) {
      const dead = new Set(disposed || [])
      return h('div', { className: 'tp-entries', style: { maxHeight: 120 } },
        [...(history || [])].reverse().map((item, i) => h('div', {
          key: item.sessionId + i, className: 'tp-row', style: { gap: 6 },
        },
        h('span', { className: 'tp-tag' }, dead.has(item.sessionId) ? '已清理' : '历史'),
        h('span', { className: 'tp-muted' },
          `${String(item.sessionId || '').slice(-12)}…（至轮次 ${item.untilRound ?? '?'}，${fmtLocalTime(item.at)}）`))))
    }


    /* T-88（docs/40）：按轮视图。每轮一张卡，新的在前：开始时间、用时、派发原因、进度新增字数，
     * 代答/纠偏/校准/阻塞次数和监督模型 token；点开看本轮带去的补充说明、进度文档新增的开头和各项明细。
     * 数据来自 /project/rounds（rounds.jsonl，不随运行日志轮转丢失），一次取 20 轮，往前翻再取。 */
    const ROUND_PAGE = 20
    const fmtNum = (n) => Number(n || 0).toLocaleString()
    function roundDuration(a, b) {
      const ms = Date.parse(b || '') - Date.parse(a || '')
      if (!(ms > 0)) return ''
      const min = Math.floor(ms / 60000)
      if (min >= 60) return Math.floor(min / 60) + ' 小时 ' + (min % 60) + ' 分'
      return (min ? min + ' 分 ' : '') + Math.floor((ms % 60000) / 1000) + ' 秒'
    }
    function roundBadges(r) {
      const g = r.gate || {}
      return [
        g.total ? '代答 ' + g.total + (g.rejected || g.toHuman ? '（拒 ' + (g.rejected || 0) + '，转人工 ' + (g.toHuman || 0) + '）' : '') : '',
        (r.corrections || []).length ? '纠偏 ' + r.corrections.length : '',
        (r.calibrations || []).length ? '校准 ' + r.calibrations.length : '',
        (r.blocks || []).length ? '阻塞 ' + r.blocks.length : '',
        r.usage ? fmtNum(r.usage.totalTokens) + ' token' : '',
      ].filter(Boolean)
    }
    function roundList(title, items) {
      if (!items || !items.length) return null
      return h('div', { style: { marginTop: 6 } },
        h('div', { className: 'tpdesk-hint', style: { fontWeight: 600 } }, title),
        items.map((it, i) => h('div', { key: i, style: { fontSize: 12, marginTop: 2, whiteSpace: 'pre-wrap' } },
          (it.at ? fmtLocalTime(it.at).slice(11) + '  ' : '') + it.text)))
    }
    function roundPara(title, text) {
      if (!text) return null
      return h('div', { style: { marginTop: 6 } },
        h('div', { className: 'tpdesk-hint', style: { fontWeight: 600 } }, title),
        h('div', { style: { fontSize: 12, whiteSpace: 'pre-wrap', maxHeight: 180, overflow: 'auto' } }, text))
    }
    function roundUsageLines(u) {
      if (!u) return null
      const head = '监督模型用量：' + fmtNum(u.calls) + ' 次，' + fmtNum(u.totalTokens) + ' token'
        + (u.failedCalls ? '，失败 ' + u.failedCalls + ' 次' : '') + (u.fallbackCalls ? '，备选回答 ' + u.fallbackCalls + ' 次' : '')
      return roundList(head, (u.models || []).map((m) => ({ text: m.text + '：' + fmtNum(m.calls) + ' 次，' + fmtNum(m.totalTokens) + ' token' })))
    }
    function roundCard(r, open, onToggle) {
      const took = roundDuration(r.startedAt, r.endedAt)
      const g = r.gate || {}
      return h('div', { key: (r.startedAt || '') + '#' + r.round, className: 'tpdesk-entry', style: { marginTop: 6 }, onClick: onToggle },
        h('div', { className: 'tpdesk-entry-top' },
          h('span', { className: 'tpdesk-entry-name' }, '第 ' + r.round + ' 轮' + (r.inProgress ? '（进行中）' : '')),
          roundBadges(r).map((b, i) => h('span', { key: i, className: 'tpdesk-badge' }, b))),
        h('div', { className: 'tpdesk-entry-meta' },
          h('span', null, fmtLocalTime(r.startedAt)),
          took ? h('span', null, (r.inProgress ? '已跑 ' : '用时 ') + took) : null,
          r.dispatch ? h('span', null, r.dispatch) : null,
          r.progress ? h('span', null, '进度新增 ' + fmtNum(r.progress.chars) + ' 字') : null),
        open
          ? h('div', { style: { cursor: 'text' }, onClick: (e) => e.stopPropagation() },
              roundPara('本轮带去的补充说明', r.supplement),
              roundPara('进度文档新增（开头）', r.progress && r.progress.head),
              roundList('代答：放行 ' + (g.allowed || 0) + '，拒绝 ' + (g.rejected || 0) + '，转人工 ' + (g.toHuman || 0) + (g.other ? '，其他 ' + g.other : '') + '（先列没放行的，最多 6 条）', g.items),
              roundList('纠偏', r.corrections),
              roundList('计划校准', r.calibrations),
              roundList('阻塞点', r.blocks),
              roundList('其他事件', r.incidents),
              roundUsageLines(r.usage),
              !r.dispatch && !r.progress
                ? h('div', { className: 'tpdesk-hint', style: { marginTop: 6 } }, '这一轮发生在 T-88 之前，日志里没有派发原因和进度新增。')
                : null)
          : null)
    }
    function RoundsPanel({ entryId }) {
      const [page, setPage] = useState(null)
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState('')
      const [open, setOpen] = useState({})
      const load = async (more) => {
        if (!entryId) return
        setBusy(true); setError('')
        try {
          const r = await api('/project/rounds', { id: entryId, offset: more && page ? page.rounds.length : 0, limit: ROUND_PAGE })
          if (!r || r.ok === false) throw new Error((r && r.reason) || '读取失败')
          setPage((p) => (more && p ? { ...r, rounds: p.rounds.concat(r.rounds || []) } : r))
        } catch (e) { setError(String((e && e.message) || e)) }
        finally { setBusy(false) }
      }
      useEffect(() => { setPage(null); setOpen({}); load(false) }, [entryId])
      const toggle = (k) => setOpen((m) => ({ ...m, [k]: !m[k] }))
      const rounds = (page && page.rounds) || []
      return h('div', { className: 'tpdesk-panel' },
        h('h3', { className: 'tpdesk-panel-title' },
          '每轮记录',
          h(Tip, { text: '每轮一张卡，新的在前。第 N 轮 = 第 N 轮指令发出到下一轮指令发出之间。摘要存在任务日志目录的 rounds.jsonl，不随运行日志轮转丢失；在这之前已经轮转进回收站的轮次补不回来。卡片上是开始时间、用时、派发原因、进度新增字数，以及代答、纠偏、校准、阻塞的次数和本轮监督模型 token（输入+输出+缓存读）；点开看本轮带去的补充说明、进度文档新增的开头和明细。正在跑的一轮现算，不落盘。' })),
        h('div', { className: 'tpdesk-actions', style: { marginTop: 6, flexWrap: 'wrap' } },
          h('button', { className: 'tpdesk-btn', disabled: busy || !entryId, onClick: () => load(false) }, busy ? '读取中…' : '刷新'),
          page ? h('span', { className: 'tpdesk-hint', style: { marginLeft: 8 } }, '已记下 ' + page.total + ' 轮，显示 ' + rounds.length + ' 轮') : null),
        error ? h('div', { className: 'tpdesk-banner', 'data-tone': 'err', style: { marginTop: 6 } }, error) : null,
        page && page.current ? roundCard(page.current, Boolean(open.current), () => toggle('current')) : null,
        rounds.map((r) => roundCard(r, Boolean(open[r.startedAt + '#' + r.round]), () => toggle(r.startedAt + '#' + r.round))),
        page && !rounds.length && !page.current
          ? h('div', { className: 'tpdesk-hint', style: { marginTop: 8 } }, '还没有每轮记录。任务跑完一轮、发出下一轮指令后，上一轮的摘要就会出现在这里。')
          : null,
        page && rounds.length < page.total
          ? h('button', { className: 'tpdesk-btn', style: { marginTop: 8 }, disabled: busy, onClick: () => load(true) }, '再往前看 ' + ROUND_PAGE + ' 轮')
          : null)
    }

    /* ================================================================
     * v0.4.16「Task Pilot · 任务管理」——插件配置页的主视图。
     *
     * 定位（用户要求）：插件配置页只做**所有对话的插件任务管理**：
     *   - 列出全部任务（跨项目/跨对话，不受当前会话限制）
     *   - 每个任务显示：名称/团队身份、项目目录、绑定的对话、运行状态、协同对端
     *   - 管理操作：删除条目、启用/停用、切换为「当前条目」
     *   - 详细配置仍在页面下方的「完整配置」区（原 Panel，不丢功能）
     *
     * 与「对话侧栏」的分工：
     *   - 对话侧栏（conversation.view）= 当前这一个会话/任务的操作台，保持现状；
     *   - 插件配置页（plugins.bundle.config）= 全局任务管理台账（本组件）。
     * ================================================================ */
    function TaskManagerPage(props) {
      const [data, setData] = useState(null)
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState('')
      const [okMsg, setOkMsg] = useState('')
      const [confirmId, setConfirmId] = useState('')

      const load = useCallback(async () => {
        try {
          const d = await api('/state', {})
          setData(d)
          setError('')
        } catch (e) { setError(e.message) }
      }, [])
      useEffect(() => { load() }, [load])

      const act = async (fn, okText) => {
        setBusy(true); setError(''); setOkMsg('')
        try {
          const r = await fn()
          setOkMsg(typeof okText === 'function' ? okText(r) : (okText || '完成'))
          await load()
        } catch (e) { setError(e.message) }
        finally { setBusy(false) }
      }

      const entries = (data && data.registry && data.registry.entries) || []
      const statusList = (data && data.list && data.list.entries) || []
      const activeId = (data && data.registry && data.registry.activeId) || ''
      const liveSessions = (data && data.sessionOptions && data.sessionOptions.liveSessions) || []
      // v0.4.19 修复：listStatus().entries[] 的键是 id（与 engine.listStatus 一致），
      // 而 active 的键是 entryId，statusList 里两种都可能（兼容），故两者都匹配。
      const byId = (id) => statusList.find(x => x.id === id || x.entryId === id) || {}
      // v0.4.19（用户需求2/3）：排队任务快照查表（由 /state 的 queue 提供）。
      const queueOf = (id) => {
        const q = (data && data.queue) || []
        return q.find(x => x.id === id) || null
      }

      const shortSid = (sid) => (sid ? String(sid).slice(-12) + '…' : '（未绑定）')
      const runBadge = (st) => {
        if (st.phase === 'done') return '已完成'
        const rs = String(st.runStatus || 'stopped')
        if (rs === 'running') return '运行中'
        if (rs === 'paused') return String(st.pauseKind || '') === 'manual' ? '已暂停派发' : '已暂停'
        return '未启动'
      }

      const trashCfg = (data && data.config && data.config.trash) || { enabled: true, dir: '', retainDays: 7 }
      const [trashBusy, setTrashBusy] = useState(false)
      const [trashMsg, setTrashMsg] = useState('')
      const [trashErr, setTrashErr] = useState('')

      /* 2026-12-01：全局回收站已移除，不再有可保存的 dir/保留天数配置。 */
      const rotateNow = async () => {
        setTrashBusy(true); setTrashErr(''); setTrashMsg('')
        try {
          const r = await api('/project/trash', { action: 'rotate' })
          if (!r || r.ok === false) throw new Error((r && (r.reason || r.error)) || '轮转失败')
          setTrashMsg('已立即归档并滚动清理（移动而非删除）')
        } catch (e) { setTrashErr(e.message) }
        finally { setTrashBusy(false) }
      }

      // v0.4.18：运行日志（权限代答 / 纠偏 / 阻塞点）——读取该条目的 pilot.log.jsonl 并筛选。
      const [logId, setLogId] = useState('')
      const [logRows, setLogRows] = useState(null)
      const [logBusy, setLogBusy] = useState(false)
      /* v0.4.93（T-41）：监督模型 token 汇总（后端按 scene × model 聚合 model-usage），
       * 面板日志页顶部渲染一块汇总表——DLL 任务复盘时人工逐条翻日志算 39 万 token 的自动化。 */
      const [logUsage, setLogUsage] = useState([])
      // v0.4.19z-7：下拉筛选类别，'' = 全部
      const [logKind, setLogKind] = useState('')
      /* v0.4.93（T-61）：当前日志条目的批准表摘要（fp 前 12 位 / tool / expiresAt），
       * 与日志行同一次 /state 取回，给被拒行显示「等待重发」或「已使用」；
       * approveBusyFp 记住正在提交的那一行（fp 前 12 位），防连点重复提交。 */
      const [gateApprovals, setGateApprovals] = useState([])
      const [approveBusyFp, setApproveBusyFp] = useState('')
      /* v0.4.98（docs/19 T-66）：待人工清单——humanId 是当前展开的任务条目，
       * humanData 是 human-items 返回的 {blocks,requests,total}，humanBusyKey 记住正在
       * 提交的那一条（防连点），humanDecide 是「裁决」按钮弹出后的分析/下发结果卡。 */
      const [humanId, setHumanId] = useState('')
      const [humanData, setHumanData] = useState(null)
      const [humanBusyKey, setHumanBusyKey] = useState('')
      const [humanDecide, setHumanDecide] = useState(null)
      /* v0.4.135：批量勾选。按 key 记布尔值；切换任务/收起面板时清空，避免把上一个任务的
       * 勾选带到另一个任务的清单上（key 是内容哈希，理论上可能撞，但拒绝依赖这个假设）。 */
      const [humanSel, setHumanSel] = useState({})
      const [humanBatchBusy, setHumanBatchBusy] = useState(false)
      /* v0.4.141：「已处理」的说明——面板里的内联输入框（data-human-note），不再用桌面端不存在的 window.prompt。 */
      const [humanNote, setHumanNote] = useState('')
      const loadHuman = async (id) => {
        const r = await api('/project/human-items', { id })
        setHumanData(r && r.ok !== false ? r : { blocks: [], requests: [], total: 0 })
      }
      const toggleHuman = async (id) => {
        if (humanId === id) { setHumanId(''); setHumanData(null); setHumanDecide(null); setHumanSel({}); setHumanNote(''); return }
        setHumanId(id); setHumanData(null); setHumanDecide(null); setHumanBusyKey(''); setHumanSel({}); setHumanNote('')
        try { await loadHuman(id) } catch (e) { setError(String((e && e.message) || e)) }
      }
      /* v0.4.141：清单动作改走 humanItemActions——与会话侧栏弹窗里挂的是同一份实现（017：侧栏以前
       * 没有这套动作，积压只剩「看日志」）。「裁决」analyze 时带上点中那一项的 blockKey，后端按 key
       * 取同一条阻塞点来分析，apply 再按同一个 key 下发——不会「点一项、分析另一项」。
       * 「已处理」的说明来自面板里的内联输入框（humanNote），不再用桌面端不存在的 window.prompt。 */
      const humanActs = humanItemActions({
        id: () => humanId, decide: () => humanDecide, note: () => humanNote,
        setBusy: setHumanBusyKey, setDecide: setHumanDecide, setSel: setHumanSel,
        setBatchBusy: setHumanBatchBusy, setNote: setHumanNote,
        reload: async () => { await loadHuman(humanId); await load() },
        report: (isOk, text) => (isOk ? setOkMsg : setError)(text),
      })
      // v0.4.19z-8：代答行展开状态（key=callId，默认收起）
      const [openGate, setOpenGate] = useState({})
      const toggleGate = (cid) => setOpenGate(m => ({ ...m, [cid]: !m[cid] }))
      /* v0.4.46（用户反馈「运行日志都没有更新」）：原实现只在点按钮时拉一次，之后不再刷新，
       * 新发生的 human_request / error / run-control 永远显示不出来。
       * 现在支持静默刷新（silent=true 时不置 busy、不清空旧数据），并加 5 秒轮询。 */
      const viewLog = async (id, silent = false) => {
        if (!silent) { setLogId(id); setLogBusy(true) }
        try {
          const d = await api('/state', { id })
          if (d.notFound) { if (!silent) { setLogRows([]); setLogUsage([]); setGateApprovals([]) } return } // T-105：查不到时不拿别的任务的数据充数，静默刷新也不清空正在看的日志
          const logFile = (d.active && d.active.logFile) || ''
          // 仅当日志在插件自己的 .dsh-task-pilot 目录内（绝不读业务文档）。
        if (!logFile || !String(logFile).includes('.dsh-task-pilot/')) { setLogRows([]); setLogUsage([]); setGateApprovals([]); return }
          const resp = await api('/project/log', { id, filter: LOG_KINDS.join(',') })
          setLogRows((resp && resp.rows) || [])
          setLogUsage(Array.isArray(resp && resp.usageSummary) ? resp.usageSummary : [])
          // v0.4.93（T-61）：批准表摘要跟日志一起刷新，被拒行的「等待重发/已使用」才不会停在旧状态。
          setGateApprovals(Array.isArray(d && d.gateApprovals) ? d.gateApprovals : [])
          setLogId(id)
        } catch { if (!silent) setLogRows([]) }
        finally { if (!silent) setLogBusy(false) }
      }

      const row = (e) => {
        const st = byId(e.id)
        const isActive = e.id === activeId
        const deleting = confirmId === e.id
        return h('tr', { key: e.id, 'data-active': isActive ? 'true' : 'false' },
          h('td', null,
            h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' } },
              h('span', { className: 'tp-dot', 'data-on': e.enabled !== false }),
              h('strong', null, e.displayName || '(未命名)'),
              /* v0.4.142（017 用户「没看到红色徽标」）：待人工数 > 0 时名字旁挂红色数字角标，点了就展开清单。
               * 以前只有按钮、且 data-warn 没有任何样式（见上），在 17 行的表里等于隐身。 */
              humanItemBadgeText(st) ? h('button', {
                className: 'tp-badge-danger', 'data-human-badge': e.id,
                title: '待人工 ' + humanItemCount(st) + ' 项：点开看是什么、等了多久、直接处理',
                onClick: () => toggleHuman(e.id),
              }, String(humanItemCount(st))) : null,
              isActive ? h('span', { className: 'tp-tag' }, '当前条目') : null,
              st.team && st.team.source === 'entry-displayName'
                ? h('span', { className: 'tp-tag', title: '宿主未暴露会话任务名称，暂用条目显示名' }, '团队身份=显示名')
                : null),
            h('div', { className: 'tp-muted', style: { marginTop: 2 } }, e.id)),
          h('td', null, h('span', { className: 'tp-muted', style: { wordBreak: 'break-all' } }, e.projectDir || '—')),
          h('td', null,
            h('div', { className: 'tp-muted' }, st.sessionId ? shortSid(st.sessionId) : '未绑定对话'),
            st.sessionId ? h('div', { className: 'tp-muted' }, '宿主：' + (st.hostStatus || 'not-live')) : null),
          h('td', null,
            h('div', null, runBadge(st)),
            h('div', { className: 'tp-muted' },
              '阶段 ' + (st.phase || 'idle') + ' · 轮次 ' + (st.round != null ? st.round : 0)),
            st.phase === 'done'
              ? h('div', { className: 'tp-muted' }, '任务已完成，运行已停止。点「开始」重新开始。')
              : null,
            queueOf(e.id) && queueOf(e.id).held
              ? h('div', { style: { marginTop: 2, color: '#b45309', fontWeight: 600 } },
                  '⏳ 排队 ' + queueOf(e.id).queued + ' 条｜自动派发暂停')
              : null,
            /* v0.4.98（T-66）：有几件事在等人——0 项整块不渲染，避免每行都挂个「待人工 0 项」。 */
            humanItemBadgeText(st)
              ? h('div', { style: { marginTop: 2 } },
                  h('button', {
                    className: 'tp-btn', 'data-warn': true,
                    title: '未关闭的阻塞点 + 未处理的人工请求：点开看是什么、等了多久、直接处理',
                    onClick: () => toggleHuman(e.id),
                  }, '待人工 ' + humanItemCount(st) + ' 项' + (humanId === e.id ? '（点我收起）' : '')),
                  humanId === e.id ? humanItemsPanel(humanId, humanData, humanDecide, {
                    busyKey: humanBusyKey, onDecide: humanActs.decide, onApply: humanActs.apply, onResolve: humanActs.resolve,
                    onDismiss: (it) => humanActs.dismiss([String((it && it.key) || '')]), onDismissAll: () => humanActs.dismiss([]), onRestore: (keys) => humanActs.restore(keys),
                    sel: humanSel, onToggleSel: humanActs.toggleSel, onSelectAll: humanActs.selectAll,
                    onResolveBatch: humanActs.resolveBatch, batchBusy: humanBatchBusy,
                    note: humanNote, onNote: setHumanNote,
                  }) : null)
              : null),
          h('td', null,
            st.collab && st.collab.enabled
              ? h('div', null,
                  h('div', null, (st.collab.mode === 'serial' ? '串行' : '并行') + ' · 编号 ' + (st.collab.seq || 0)),
                  h('div', { className: 'tp-muted' },
                    (st.collab.peerRuns && st.collab.peerRuns.length)
                      ? '对端 ' + st.collab.peerRuns.map(p => p.displayName).join('、')
                      : '无对端'))
              : h('span', { className: 'tp-muted' }, '未启用')),
          h('td', null,
            h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
              /* 删除：两段式确认，避免误删 */
              deleting
                ? h('span', { style: { display: 'flex', gap: 6 } },
                    h('button', {
                      className: 'tp-btn', 'data-danger': true, disabled: busy,
                      onClick: () => act(
                        () => api('/project/remove', { id: e.id }),
                        r => (r && r.ok !== false
                          ? '已删除条目「' + (e.displayName || e.id) + '」（只移除登记；业务文档与对话都保留）'
                          : '删除失败：' + ((r && (r.reason || r.error)) || '未知'))).then(() => setConfirmId('')),
                    }, '确认删除'),
                    h('button', { className: 'tp-btn', disabled: busy, onClick: () => setConfirmId('') }, '取消'))
                : h('button', {
                    className: 'tp-btn', 'data-danger': true, disabled: busy,
                    onClick: () => setConfirmId(e.id),
                  }, '删除'),
              isActive
                ? null
                : h('button', {
                    className: 'tp-btn', disabled: busy,
                    onClick: () => act(() => api('/project/select', { id: e.id }), '已切换到「' + (e.displayName || e.id) + '」'),
                  }, '设为当前'),
              /* 传送：客户端 uiWorkspace.openSession 切换主区域。
               * 必须在本模块 inject 里声明 uiWorkspace，否则 ctx.get 抛
               * cannot get property "uiWorkspace" without inject。
               * 宿主 sessionController 没有激活接口；切失败时仍复制 sessionId。 */
              h('button', {
                className: 'tp-btn', disabled: busy || !st.sessionId,
                title: st.sessionId ? '打开绑定会话：' + st.sessionId : '该任务未绑定会话',
                onClick: () => act(() => teleportEntry(e.id), r => (r && r.hint) || '已定位'),
              }, '传送'),
              h('button', {
                className: 'tp-btn', disabled: busy,
                onClick: () => act(
                  () => api('/project/enable', { id: e.id, enabled: e.enabled === false }),
                  (e.enabled === false ? '已启用' : '已停用') + '「' + (e.displayName || e.id) + '」'),
              }, e.enabled === false ? '启用' : '停用'))))
      }

      const header = h('div', { className: 'tp-row' },
        h('span', { className: 'tp-title' }, 'Task Pilot · 任务管理',
          /* v0.4.36：把原来独立成段的两条说明改为标题后的「?」，位置紧贴标签。 */
          h(Tip, { text: '本页能做什么：本页管理所有对话的任务（不受当前会话限制）：查看绑定情况、运行状态、协同对端，并执行删除 / 停用 / 设为当前条目。删除只移除插件里的任务登记，不会删除你的方案/计划/进度文档，也不会关闭对话；需要时可随时重新登记。\n\n任务配置在哪改：每个任务的具体配置（文档绑定、固定指令、模型、纠偏、计划校准、通知等）在该任务的对话里操作：打开对应对话，用右侧的「项目总管」标签；本页不再重复这些设置。' })),
        /* data 未就绪时不显示数量：否则首帧会误导成「0 个任务」 */
        data ? h('span', { className: 'tp-tag' }, entries.length + ' 个任务') : null,
        data ? h('span', { className: 'tp-tag' }, liveSessions.length + ' 个活跃对话') : null,
        h('span', { className: 'tp-spacer' }),
        h('button', { className: 'tp-btn', disabled: busy, onClick: () => load() }, '刷新'))

      const hint = h('div', { className: 'tp-group' },
        /* v0.4.25（用户第 5 轮反馈①）：把「空白对话不能直接配置」这个宿主限制写进配置页。
         * 用户原话：「空白对话是没有任务的，也没有指令可以发，因为还没有新建……是的话就在
         * 插件配置页中进行说明」。这里用醒目的一条 Hint 说明正确操作顺序。 */
        h('div', { className: 'tp-card', style: { borderLeft: '3px solid var(--dsw-alias-state-warning-primary, var(--dsw-alias-label-warning, #d89614))' } },
          h('span', { className: 'tp-title' }, '首次使用：先发一条消息，才能配置任务',
            h(Tip, { text: '为什么？DSH 的空白对话（还没发过消息）不渲染右侧「项目总管」标签页——这是宿主的硬限制，插件改不了。而且空白对话本来就还没有任务、也没有指令可派发。正确顺序：① 在该对话里先发一条任意消息（例如 hi）让对话脱离空白状态；② 右侧出现「项目总管」标签页后点开；③ 在标签页里新建/绑定任务、填写三文档路径并保存；④ 点「开始」启动派发。配置完成后，本页的「新建会话并打开项目总管」按钮可用于给任务换一个已激活的会话。' }))),
        /* v0.4.20（用户指令④）：人工 Ctrl+N 新建的会话看不到「项目总管」标签页 ——
         * 宿主 conversation.view 槽位只注入到「被 workspace attach 的会话」；插件通过
         * sessionController.create 显式带 workspaceId 建会话，能被 attach，标签页可见。
         * 这里给一个「新建会话并打开」按钮：一步创建 GUI 会话 + 绑定到当前选中任务 + 切换过去。 */
        h('div', { className: 'tp-row', style: { marginTop: 6, flexWrap: 'wrap', alignItems: 'center' } },
          h('button', {
            className: 'tp-btn', disabled: busy || !activeId,
            title: '新建一个 GUI 会话（自动 attach 到工作区，标签页可见）并绑定/换绑当前任务，然后切换到该会话',
            onClick: () => act(async () => {
              const r = await api('/project/control', { id: activeId, action: 'new-session', resumeFirst: true })
              if (!r || r.ok !== true) throw new Error((r && (r.reason || r.error)) || '新建会话失败')
              const sid = String(r.sessionId || (r.result && r.result.sessionId) || '')
              if (!sid) return { hint: '已触发新建会话，但未返回 sessionId：' + JSON.stringify(r) }
              let switched = null
              try { switched = openBoundSession(sid) }
              catch (err) { switched = { ok: false, reason: String(err && err.message || err) } }
              if (switched && switched.ok) return { hint: '已新建并切换到会话 ' + sid.slice(-12) + '…；请在右侧「项目总管」标签页操作（若未出现，刷新页面）' }
              return { hint: '新会话已建：' + sid.slice(-12) + '…；主区域切换失败（' + ((switched && switched.reason) || '未知') + '），请在 GUI 会话清单中手动打开它。' }
            }, r => (r && r.hint) || '已新建会话'),
          }, '新建会话并打开项目总管'),
          h(Hint, { text: '人工 Ctrl+N 新建的会话若没出现在工作区清单，右侧「项目总管」标签页不会注入；用本按钮创建会话可保证被 attach（标签页可见），并自动绑定当前选中任务。', label: '说明' })),
        )

      /* v0.4.16：data 还没回来时，先给「正在读取」而不是「0 个任务」——
       * 后者会让人以为任务丢了（真机上 /state 有一次往返，首帧必然是空）。 */
      if (!data) {
        return h('div', { className: 'tp' },
          h('style', null, CSS),
          header,
          error ? h('p', { className: 'tp-err' }, error) : null,
          h('div', { className: 'tp-card' },
            h('span', { className: 'tp-muted' }, error
              ? '读取任务列表失败：' + error
              : '正在读取任务列表…（若长时间停在这里，点右上「刷新」重试）')))
      }

      const table = entries.length
        ? h('div', { style: { overflowX: 'auto' } },
            h('table', { className: 'tp-table', style: { width: '100%', borderCollapse: 'collapse', fontSize: 12 } },
              h('thead', null,
                h('tr', null,
                  ['任务 / 团队身份', '项目目录', '绑定对话', '运行状态', '协同', '操作'].map(k =>
                    h('th', {
                      key: k,
                      style: { textAlign: 'left', padding: '6px 8px', borderBottom: '1px solid var(--dsw-alias-border-l2)', whiteSpace: 'nowrap', fontWeight: 600 },
                    }, k)))),
              h('tbody', null, entries.map(row))))
        : h('div', { className: 'tp-card' },
            h(Hint, { text: '还没有登记任何任务。在对话里打开「项目总管」标签，或到下方「完整配置」区新增条目。', label: '说明' }))

      return h('div', { className: 'tp' },
        h('style', null, CSS),
        header,
        error ? h('p', { className: 'tp-err' }, error) : null,
        okMsg ? h('p', { className: 'tp-ok' }, okMsg) : null,
        hint,
        table,
        /* 2026-12-01：全局回收站已移除——回收站固定为**当前项目自己的 .trash**，只读展示 + 立即归档 */
        h('div', { className: 'tp-card' },
          h('h3', { className: 'tp-card-title' }, '项目回收站（严禁真实删除）',
            h(Tip, { text: '所有「删除文件/目录」的指令都改为剪切到当前项目自己的 .trash；插件每日按日期归档、滚动保留 7 天，更早的移入 archive（移动而非删除），误删也能找回。全局回收站已移除，无需配置。当前项目回收站：' + (trashCfg.dir || '(未选中项目)') })),
          h('div', { style: { display: 'flex', gap: 8, marginTop: 6, alignItems: 'center', flexWrap: 'wrap' } },
            h('span', { className: 'tp-muted' }, '当前项目回收站：'),
            h('code', null, trashCfg.dir || '(未选中项目)'),
            h('button', { className: 'tp-btn', disabled: trashBusy, onClick: rotateNow }, '立即归档并清理'))),
        /* v0.4.18：运行日志（权限代答 / 纠偏 / 阻塞点）；v0.4.19z-5 加入纠偏日志 */
        h('div', { className: 'tp-card' },
          h('h3', { className: 'tp-card-title' }, '运行日志（权限代答 / 纠偏 / 阻塞点）'),
          h(Hint, { text: '选择一条任务，查看它的权限代答（gate/gate-release）、纠偏（correction）与阻塞点记录；用下方下拉可按类别单独筛选（仅读取插件自己的 state 目录日志）。', label: '说明' }),
          h('div', { style: { display: 'flex', gap: 8, marginTop: 6, flexWrap: 'wrap' } },
            entries.map(e => h('button', {
              key: e.id, className: 'tp-btn', disabled: logBusy,
              'data-primary': logId === e.id, onClick: () => viewLog(e.id),
            }, e.displayName || e.id)),
            logBusy ? h('span', { className: 'tp-muted' }, '读取中…') : null),
          /* v0.4.19z-7：类别下拉筛选（一次取全量，切换只在前端过滤） */
          h('div', { style: { display: 'flex', gap: 8, marginTop: 8, alignItems: 'center', flexWrap: 'wrap' } },
            logKindSelect(logKind, setLogKind),
            logRows
              ? h('span', { className: 'tp-muted' },
                  '共 ' + logRows.length + ' 条，当前显示 ' + filterLogRows(logRows, logKind).length + ' 条')
              : h('span', { className: 'tp-muted' }, '选择任务加载后可按类别筛选')),
          trashErr ? h('p', { className: 'tp-err' }, trashErr) : null,
          trashMsg ? h('p', { className: 'tp-ok' }, trashMsg) : null,
          /* v0.4.93（T-41）：监督模型 token 汇总——复审、纠偏、计划校准等按用途 × 模型聚合，看得到钱花在哪。
           * T-87 起是全周期：现存日志补建的历史加实时记账，按实际回答的模型分开（备选顶上的记在备选名下），
           * 用途的中文名由后端给（sceneText）。 */
          logUsage && logUsage.length
            ? h('div', { style: { marginTop: 10 } },
                h('div', { className: 'tp-muted', style: { marginBottom: 4 } },
                  '分析与复审模型 token 汇总（全周期，按用途 × 实际回答的模型；合计 = 输入 + 输出 + 缓存读）：'),
                h('table', { className: 'tp-table', style: { width: '100%', fontSize: 12 } },
                  h('thead', null, h('tr', null,
                    h('th', null, '用途'), h('th', null, '模型'), h('th', null, '调用'),
                    h('th', null, '输入'), h('th', null, '输出'), h('th', null, '缓存读'), h('th', null, '合计'))),
                  h('tbody', null, logUsage.map(u => h('tr', { key: u.scene + '|' + u.provider + '|' + u.model },
                    h('td', null, u.sceneText || u.scene || '—'),
                    h('td', null, (u.provider || '') + '/' + (u.model || '') || '—'),
                    h('td', { style: { textAlign: 'right' } }, String(u.calls)),
                    h('td', { style: { textAlign: 'right' } }, String(u.inputTokens)),
                    h('td', { style: { textAlign: 'right' } }, String(u.outputTokens)),
                    h('td', { style: { textAlign: 'right' } }, String(u.cacheReadTokens)),
                    h('td', { style: { textAlign: 'right', fontWeight: 600 } }, String(u.totalTokens))))))
                  )
            : null,
          logRows
            ? (() => {
                const shown = filterLogRows(logRows, logKind)
                if (!shown.length) {
                  return h('p', { className: 'tp-muted', style: { marginTop: 8 } },
                    logRows.length
                      ? ('该类别暂无记录（共 ' + logRows.length + ' 条，换个类别看看）')
                      : '该任务暂无权限代答 / 纠偏 / 阻塞点记录。')
                }
                return h('div', { style: { marginTop: 8, maxHeight: 280, overflow: 'auto', fontFamily: 'monospace', fontSize: 12 } },
                  shown.map((r, i) => r.kind === 'gate'
                    ? gateDetailToggle(r, Boolean(openGate[r.callId || i]), () => toggleGate(r.callId || i),
                        /* v0.4.93（T-61）：被拒申请的「批准一次」——point 到当前日志条目。 */
                        gateApproveNode(r, {
                          rows: logRows, approvals: gateApprovals, busyFp: approveBusyFp,
                          entryId: logId || activeId,
                          onApprove: (g) => runGateApprove(g, {
                            entryId: logId || activeId, busyFp: approveBusyFp,
                            setBusy: setApproveBusyFp, onOk: setOkMsg, onErr: setError,
                            reload: () => viewLog(logId || activeId, true),
                          }),
                        }))
                    /* v0.4.20：纠偏 / 阻塞同样可点击展开明细（设置页运行日志） */
                    : logDetailToggle(r, Boolean(openGate['log' + (r.at || '') + i]), () => toggleGate('log' + (r.at || '') + i))))
              })()
            : null))
    }

    /* v0.4.93（T-03）：配置损坏恢复——每个条目 id 只在进程内提示一次，避免每次 /state 刷新都重复弹。 */
    const configRecoveredNotified = new Set()

    function Panel(props) {
      const sessionIdProp = String((props && props.sessionId) || '')
      const [data, setData] = useState(null)
      const [selected, setSelected] = useState('')
      const [draft, setDraft] = useState(null)
      // v0.4.19w：保存基线——记录 load() 时从磁盘读到的配置快照。
      // 保存时只提交「与基线不同」的字段（diff 合并），避免把面板打开期间
      // 由其它通道改掉的值（如 tp_autogate 开关、绑定会话）用旧表单值覆盖回磁盘。
      const [draftBaseline, setDraftBaseline] = useState(null)
      const [instruction, setInstruction] = useState('')
      const [webhook, setWebhook] = useState('')
      const [secret, setSecret] = useState('')
      const [appCred, setAppCred] = useState({ appId: '', appSecret: '', chatId: '' }) // T-92（docs/52）：企业应用凭据
      // 只有用户真的改过凭据输入框，保存配置才回传 secrets；否则一律不动磁盘上的值。
      const [secretsDirty, setSecretsDirty] = useState(false)
      /* 裁决面板的瞬时态（启用与方向是配置项 decision.*）：decideInfo 是最近一次分析/下发的结果卡，切换任务即清空。 */
      const [decideInfo, setDecideInfo] = useState(null)
      const [decideBusy, setDecideBusy] = useState(false)
      useEffect(() => { setDecideInfo(null) }, [selected])
      const analyzeBlock = async () => {
        setDecideBusy(true)
        setDecideInfo(null)
        try {
          const r = await api('/project/decision/analyze', { id: selected })
          setDecideInfo({ ...r, analyzed: true })
        } catch (e) { setDecideInfo({ error: String((e && e.message) || e) }) }
        finally { setDecideBusy(false) }
      }
      const pickOption = async (o) => {
        const label = o.key ? `${o.key}：${o.label}` : o.label
        setDecideBusy(true)
        try {
          const r = await api('/project/decision/apply', { id: selected, mode: 'pick', pickedLabel: label, block: (decideInfo && decideInfo.block) || '' })
          setDecideInfo({ done: `已下发裁决「${label}」` + (r.resumed ? '，任务已恢复派发。' : '，随下一轮派发送达。') })
          await load(selected)
        } catch (e) { setDecideInfo({ ...(decideInfo || {}), error: String((e && e.message) || e) }) }
        finally { setDecideBusy(false) }
      }
      const changeWebhook = (v) => { setWebhook(v); setSecretsDirty(true) }
      const changeSecret = (v) => { setSecret(v); setSecretsDirty(true) }
      const changeApp = (key) => (v) => { setAppCred(c => ({ ...c, [key]: v })); setSecretsDirty(true) }
      const [newDir, setNewDir] = useState('')
      const [newName, setNewName] = useState('')
      const [docList, setDocList] = useState([])
      /* v0.4.43：哪个文档字段的选择器展开（'' | solutionPath | planPath | progressPath）。 */
      const [docPicker, setDocPicker] = useState('')
      const [models, setModels] = useState({ ok: false, providers: [] })
      // v0.4.3 会话绑定卡片：未绑定会话清单 + 清理预览
      const [sessionInfo, setSessionInfo] = useState(null)
      const [gateInfo, setGateInfo] = useState(null)
      const [cleanupPreview, setCleanupPreview] = useState(null)
      /* v0.4.35（用户第 20 轮反馈⑤）：附加只读参考「＋」多选选择器开关。 */
      const [refPickerOpen, setRefPickerOpen] = useState(false)
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState('')
      const [okMsg, setOkMsg] = useState('')

      /**
       * v0.4.1 修复「显示已切换但配置没换」：
       * 旧版把旧 selected 当 keepSelection 传回 load()，load 发现旧条目仍在注册表里，
       * 就又调用 /project/select 把 activeId 改回旧条目，界面于是永远停在原配置。
       * 现在切换/新增时显式传目标 id，/state 直接返回该条目的整组配置。
       */
      /**
       * v0.4.9 会话中心化：props.sessionId 存在时（中间栏上下文），优先选中
       * 绑定到本会话的条目 —— 一个总管绑一个会话，这个会话里就只看这条配置。
       * 没有绑定（新会话/未绑定）时保持普通逻辑（全局 active 条目）。
       */
      const load = useCallback(async (wantId) => {
        setBusy(true); setError('')
        try {
          let d = await api('/state', wantId ? { id: wantId } : {})
          const sid = String(props.sessionId || '')
          const mine = sid ? (d.list?.entries || []).find(e => e.sessionId === sid) : null
          /* v0.4.28（用户第 8 轮反馈④「任务/设置页签一直在加载」的根因）：
           * draft 只有在 d.active.entryId === 选中 id 时才有 config；会话模式下本会话
           * 绑定的条目常与后端 active 条目不同（例如任务管理页选过别的条目），
           * 此时 detail=null → draft=null → 页面永远停在「正在加载本条目配置…」。
           * 修复：发现不一致时带 id 再请求一次 /state，确保拿到本会话条目的完整配置。 */
          if (mine && !wantId && d.active && d.active.entryId !== mine.id) {
            d = await api('/state', { id: mine.id })
          }
          // T-105（docs/61）：带 id 查不到时插件报 notFound。刚重启可能还没加载完，等 1 秒再查一次；还查不到就提示，选中项和页面保持原样。
          if (d.notFound) { await new Promise((r) => setTimeout(r, 1000)); d = await api('/state', { id: d.notFound }) }
          if (d.notFound) { setError('找不到任务 ' + d.notFound + '：可能已删除，或插件刚重启还没加载完。请在任务列表里重新选择。'); return }
          const boundPick = mine && !wantId ? mine.id : ''
          const id = boundPick || d.selectedId || d.active?.entryId || d.registry.activeId
            || (d.registry.entries[0] || {}).id || ''
          setData(d)
          setModels(d.models || { ok: false, providers: [] })
          setSelected(id)
          const detail = d.active && d.active.entryId === id ? d.active : null
          const loaded = detail && detail.config ? clone(detail.config) : null
          /* 切换任务条目（或重新从磁盘加载）时放弃列表输入框的编辑缓冲，回到数组渲染，
           * 否则会因为共用一份草稿文本，A 条目的输入被带进 B 条目。 */
          clearListDraft('autogate.customRules.allow')
          clearListDraft('autogate.customRules.deny')
          clearListDraft('autogate.trustedDirs')
          setDraft(loaded)
          setDraftBaseline(loaded ? clone(loaded) : null)
          /* v0.4.41：优先回显**文件原文**（未展开占位符）——用户手填什么就看到什么，
            保存时再以这份所见内容落盘，实现「以指令正文实际内容保存」。 */
          setInstruction(detail?.instructionRaw || detail?.instructionText || '')
          setWebhook(detail?.secrets?.webhookSet ? mask(detail.secrets.webhookTail) : '')
          setSecret(detail?.secrets?.secretSet ? mask(detail.secrets.secretTail) : '')
          setAppCred({ appId: detail?.secrets?.appIdSet ? mask(detail.secrets.appIdTail) : '', appSecret: detail?.secrets?.appSecretSet ? '******' : '', chatId: detail?.secrets?.chatIdSet ? mask(detail.secrets.chatIdTail) : '' })
          setSecretsDirty(false)
          if (id) {
            try { const docs = await api('/project/documents', { id }); setDocList(docs.docs || []) } catch { setDocList([]) }
            /* v0.4.56：切换条目时关闭已展开的文档选择器/参考选择器——否则旧项目的候选列表会跨条目残留（数据源错位）。 */
            setDocPicker(''); setRefPickerOpen(false); setCleanupPreview(null)
            try { setSessionInfo(await api('/project/sessions', { id })) } catch { setSessionInfo(null) }
            try { setGateInfo(await api('/autogate/status', { id })) } catch { setGateInfo(null) }
          } else { setDocList([]); setSessionInfo(null); setGateInfo(null) }
        } catch (e) { setError(e.message) }
        finally { setBusy(false) }
      }, [props.sessionId])

      useEffect(() => { if (props.view !== 'summary') load() }, [load, props.view])

        /* v0.4.41（用户反馈④⑥）：run() 末尾的 load() 会用磁盘配置重建 draft，冲掉未保存改动。
         * 只读类操作传 keepDraft=true，只刷新 data 不重建 draft。 */
        const run = async (fn, success, nextSelection, keepDraft = false) => {
        setBusy(true); setError(''); setOkMsg('')
        try {
          const r = await fn()
          setOkMsg(typeof success === 'function' ? success(r) : (success || '完成'))
          const target = typeof nextSelection === 'function' ? nextSelection(r) : nextSelection
            if (keepDraft) { setDraft(prev => prev); setData(d => d) } else { await load(target === undefined ? selected : target) }
        } catch (e) { setError(e.message) }
        finally { setBusy(false) }
      }

      /* 创建计划面板只刷新状态，不重建配置草稿（草稿里可能有没保存的改动）。 */
      const refreshStatus = useCallback(async () => {
        if (!selected) return
        try { const d = await api('/state', { id: selected }); if (!d.notFound) setData(d) } catch {} // T-105：查不到时保留原来的状态，不换成别的任务的
      }, [selected])
      const draftDirty = Boolean(draft && draftBaseline && JSON.stringify(draft) !== JSON.stringify(draftBaseline))

      /* v0.4.29（用户第 10 轮反馈③）：「保存配置」按钮上移到顶部操作条（开始/停止那一行）。
       * 这里把真正的保存动作通过 ref 暴露给父组件 PilotDesk，由它把按钮挂在 topBar 里；
       * 任务/辅助页不再各自放一份「保存配置」（删掉页内那个，避免重复 + 位置偏远）。
       * 仅在已绑定（有 selectedId）时按钮可用。 */
      const doSaveConfig = useCallback(async (override) => {
        /* v0.4.29（修正·白屏根因①）：draft 在 load() 完成前是 null——
         * deps 里写 draft.displayName 会在首次渲染时直接抛 TypeError，
         * 把任务/辅助页整棵树打崩（React 渲染期异常 → 白屏）。改用可选链。 */
        if (!selected || !draft) return null
        setBusy(true); setError(''); setOkMsg('')
        try {
          let changed = diffDraft(draft, draftBaseline) || {}
          /* v0.4.41（用户反馈①「裁决勾选勾不上」）：允许调用方显式传 override——
           * 因为 setState 是异步的，onChange 里刚 patchDraft 立刻调 saveConfig 时，
           * useCallback 闭包里的 draft 还是旧值，会把刚勾的项当成"没改"而丢掉。
           * override 用 deepMerge 语义并入 changed，保证调用方给的字段一定落盘。 */
          if (override && typeof override === 'object') changed = mergeDeepClient(changed, override)
          const saved = await api('/project/save', {
            id: selected, config: changed, instructionText: instruction,
            displayName: draft.displayName,
            ...(secretsDirty ? { secrets: { webhook, secret, ...appCred } } : {}),
          })
          if (saved && saved.ok !== false) { try { await load(selected) } catch {} }
          // v0.4.93（T-01）：webhook 地址校验的 warn 级提示（error 会被 api() 抛出走 setError）。
          // v0.4.120（审计严重#4 方案B）：前缀重建提示不再被 warning 遮蔽——重建永远显示，告警拼接在后。
          setOkMsg(saved && saved.rebind && saved.rebind.changed
            ? `已保存，并自动重建前缀（接受了一次缓存 miss），可直接派发${saved.warning ? `；注意：${saved.warning}` : ''}`
            : (saved && saved.warning ? `已保存，注意：${saved.warning}` : '已保存（前缀未变化，缓存不受影响）'))
          return saved
        } catch (e) { setError(e.message); return null }
        finally { setBusy(false) }
      }, [selected, draft, draftBaseline, instruction, draft && draft.displayName, secretsDirty, webhook, secret, appCred])
      /* v0.4.29（修正）：registerSave 必须在 useEffect 里调用，绝不能在渲染体里直接调——
       * 否则会在子组件（Panel）渲染期间更新父组件（PilotDesk）状态，触发无限重渲染循环（白屏）。
       * 卸载时反注册（置 null），避免切走页签后 topBar 还拿着已卸载 Panel 的过期闭包去保存旧 draft。 */
      useEffect(() => {
        if (!props.registerSave) return undefined
        props.registerSave(doSaveConfig)
        return () => props.registerSave(null)
      }, [props.registerSave, doSaveConfig])

      const refreshModels = async () => {
        setBusy(true); setError(''); setOkMsg('')
        try {
          const r = await api('/models')
          setModels(r)
          const count = (r.providers || []).reduce((n, p) => n + (p.models || []).length, 0)
          setOkMsg(r.ok === false ? `模型目录不可用：${r.reason}` : `已读取 ${r.providers.length} 个供应商 / ${count} 个模型`)
        } catch (e) { setError(e.message) }
        finally { setBusy(false) }
      }

      /**
       * v0.4.19w：把 draft 与基线做深度 diff，只返回用户真正改过的字段。
       * 作用：面板打开期间其它通道（tp_autogate 工具 / 绑定接口）改过的值，
       * 不会被这份旧表单整份覆盖回磁盘（此前 autogate.enabled 反复被翻回 false 的根因）。
       * 数组整体比较（用户改了任一元素即视为改过该数组）。
       */
      const diffDraft = (next, base) => {
        if (next === null || next === undefined) return null
        if (base === null || base === undefined) return clone(next)
        const out = {}
        for (const key of Object.keys(next)) {
          const a = next[key], b = base[key]
          if (a && typeof a === 'object' && !Array.isArray(a) && b && typeof b === 'object' && !Array.isArray(b)) {
            const sub = diffDraft(a, b)
            if (sub && Object.keys(sub).length) out[key] = sub
          } else if (JSON.stringify(a) !== JSON.stringify(b)) {
            out[key] = a
          }
        }
        return out
      }

      const patchDraft = (key, value) => {
        setDraft(prev => {
          const next = clone(prev || {})
          const keys = key.split('.')
          let node = next
          for (let i = 0; i < keys.length - 1; i++) { if (!node[keys[i]]) node[keys[i]] = {}; node = node[keys[i]] }
          node[keys[keys.length - 1]] = value
          return next
        })
      }

      /** v0.4.35：附加只读参考「＋」增量添加——函数式合并，避免选择器打开期间
       * 用户在文本框里手改过 referencePaths 时被闭包里的旧值覆盖。 */
      const appendReferencePaths = (paths) => {
        setDraft(prev => {
          const next = clone(prev || {})
          if (!next.documents) next.documents = {}
          const cur = Array.isArray(next.documents.referencePaths) ? next.documents.referencePaths : []
          const add = (paths || []).filter(p => !cur.includes(p))
          next.documents.referencePaths = [...cur, ...add]
          return next
        })
      }

      /** 一次 state 更新里改多个字段，避免连着两次 patchDraft 互相覆盖。 */
      const patchMany = (updates) => {
        setDraft(prev => {
          const next = clone(prev || {})
          for (const [key, value] of updates) {
            const keys = key.split('.')
            let node = next
            for (let i = 0; i < keys.length - 1; i++) { if (!node[keys[i]]) node[keys[i]] = {}; node = node[keys[i]] }
            node[keys[keys.length - 1]] = value
          }
          return next
        })
      }

      const entries = data?.registry?.entries || []
      const listStatusEntries = (data?.list?.entries || [])
      const active = data?.active || null
      const runtime = active?.runtime || {}
      const modelProviders = models.providers || []
      const modelCount = modelProviders.reduce((n, p) => n + (p.models || []).length, 0)
      const selectedEntry = entries.find(e => e.id === selected)
      const docOptions = useMemo(() => docList.map(d => d.relative), [docList])
      const needsRebind = Boolean(active?.needsRebind)

      /* v0.4.12：任务模型只读回显——取 /state 的 sessionModel（当前会话人工选定的模型）。
       * 未绑定会话时退回 runtime 里记录的上次识别结果，仍不可编辑。
       * v0.4.24（用户反馈②）：原来拿不到就直接显示「未识别到当前模型」，
       * 但这多半只是 data 还没加载完（首帧）而不是真的识别失败，措辞会误导用户。
       * 现在分三种情况：加载中 / 已识别 / 确实识别不到（后者才提示去对话里切模型）。 */
      const sm = (data && data.sessionModel) || null
      const smKnown = !!(sm && sm.ok && (sm.provider || sm.model))
      const sessionModelText = smKnown
        ? [sm.provider, sm.model].filter(Boolean).join(' / ') + (sm.reasoningEffort ? `（${sm.reasoningEffort}）` : '')
        : (runtime.lastModel ? [runtime.lastModel.provider, runtime.lastModel.model].filter(Boolean).join(' / ') : '')
      const sessionModelPlaceholder = !data
        ? '（正在读取…）'
        : '（本会话还没选过模型；在对话底部选一个即可自动跟随）'
      const runStatus = String(runtime.runStatus || 'stopped')

      if (props.view === 'summary') {
        return h('div', { className: 'tp-muted' }, '项目任务链：进度监控 + 固定指令派发（配置见插件详情页）')
      }

      /* v0.4.10 会话模式（scope:'session'）：隐藏条目管理/新增/删除与全局刷新，
       * 只保留「本条目」的完整配置；条目选择由外层 PilotDesk 的绑定视图负责。 */
      const sessionScope = props.scope === 'session'
      const boundToSession = sessionIdProp ? listStatusEntries.find(e => e.sessionId === sessionIdProp) : null
      /* v0.4.29（用户第 10 轮反馈②）：任务/辅助页里原本有「本会话 xxxx… 已绑定任务「…」」一行，
       * 与状态下方的「本会话绑定任务「…」」banner 重复。这里只保留会话号，去掉「已绑定任务」文案，
       * 会话号由下方 banner 统一显示。 */
      /* v0.4.41（用户反馈②）：Panel 内不再重复会话号，统一由顶栏显示完整会话。 */
      const sessionNotice = null

      return h('div', { className: 'tp' },
        h('style', null, CSS),
        sessionNotice,
        sessionScope ? null : h('div', { className: 'tp-row' },
          h('span', { className: 'tp-title' }, 'Task Pilot · 项目任务链'),
          h('span', { className: 'tp-tag' }, `${entries.length} 个条目`),
          h('span', { className: 'tp-spacer' }),
          h('button', { className: 'tp-btn', disabled: busy, onClick: () => load(selected) }, '刷新')),
        error ? h('p', { className: 'tp-err' }, error) : null,
        okMsg ? h('p', { className: 'tp-ok' }, okMsg) : null,

        /* ---------- 项目条目（会话模式下由外层管理，隐藏） ---------- */
        sessionScope ? null : h('div', { className: 'tp-card' },
          h('span', { className: 'tp-title' }, '项目条目（同一目录可重复登记，文档各自独立）'),
          h('div', { className: 'tp-entries' }, entries.length
            ? entries.map(e => h('button', {
                key: e.id, className: 'tp-entry', 'data-active': e.id === selected,
                onClick: () => {
                  setSelected(e.id)
                  run(() => api('/project/select', { id: e.id }), '已切换到 ' + e.displayName, e.id)
                },
              },
              h('span', { className: 'tp-dot', 'data-on': e.enabled !== false }),
              h('span', null, e.displayName),
              h('span', { className: 'tp-muted' }, e.projectDir),
              h('span', { className: 'tp-spacer' }),
              h('span', { className: 'tp-tag' }, e.id),
            ))
            : h('span', { className: 'tp-muted' }, '还没有条目。点「浏览添加项目目录」或直接填绝对路径。')),
          h('div', { className: 'tp-row' },
            h('div', { className: 'tp-field', style: { minWidth: 240 } },
              h('label', null, '项目目录绝对路径'),
              h('input', { className: 'tp-input', value: newDir, placeholder: 'D:\\projects\\my-app', onChange: ev => setNewDir(ev.target.value) })),
            h('div', { className: 'tp-field', style: { minWidth: 160 } },
              h('label', null, '显示名（区分同目录多任务）'),
              h('input', { className: 'tp-input', value: newName, placeholder: '主线 / 并行B', onChange: ev => setNewName(ev.target.value) })),
            h('button', { className: 'tp-btn', disabled: busy, onClick: () => run(async () => {
              const r = await api('/picker/directory')
              if (!r.ok || !r.path) throw new Error(r.reason || '已取消选择（也可直接手填绝对路径）')
              setNewDir(r.path)
              return r
            }, r => `已选择目录：${r.path}（请点「新增条目」）`) }, '浏览…'),
            h('button', { className: 'tp-btn', 'data-primary': true, disabled: busy || !newDir.trim(), onClick: () => run(async () => {
              const r = await api('/project/add', { projectDir: newDir.trim(), displayName: newName.trim() })
              setNewDir(''); setNewName('')
              return r
            }, r => `已新增 ${r.entry.displayName}（该目录现登记 ${r.duplicates} 条）`, r => r.entry.id) }, '新增条目'),
            h('button', { className: 'tp-btn', 'data-danger': true, disabled: busy || !selected, onClick: () => run(() => api('/project/remove', { id: selected }), '已删除', '') }, '删除选中')),
          data?.capabilities?.directoryPickerKind
            ? h(Hint, { text: `目录选择能力：${data.capabilities.directoryPickerKind}（不可用时手填路径即可）`, label: '目录选择' })
            : null),

        /* ---------- 选中条目的整组配置 ---------- */
        sessionScope && !draft ? h('div', { className: 'tp-card' },
          h('span', { className: 'tp-muted' }, '正在加载本条目配置…')) :
        /* v0.4.41（用户反馈①「辅助页还有显示名/任务目标」）：把「当前配置 + 显示名 + 任务目标」
         * 这组任务结构项包进 data-group='basics'，辅助页据此隐藏——它只在任务页配置。 */
        draft && selectedEntry ? h('div', { className: 'tp-card' },
          /* v0.4.41（用户反馈①）：只把「当前配置标题 + 显示名 + 任务目标」包进 basics 分组，
           * 辅助页据此隐藏这三项；同一卡片里的协同组不受影响（它要留在辅助页）。 */
          h('div', { 'data-group': 'basics', className: 'tp-basics-wrap' },
            h('span', { className: 'tp-title' }, `当前配置：${selectedEntry.displayName}`),
            h(Hint, { label: '目录 ' + selectedEntry.projectDir, text: '选中项目后，下面文档/指令/纠偏/通知/派发全部属于这一条。' }),
            /* v0.4.93（T-03）：配置文件损坏已被恢复——黄色提示，同一进程内每个条目只提示一次。 */
            (active?.configRecovered && !configRecoveredNotified.has(selectedEntry.id))
              ? (() => { configRecoveredNotified.add(selectedEntry.id); return h('p', { className: 'tp-warn' },
                  `⚠ 配置文件损坏，已从${active.configRecovered === 'bak' ? '备份（.bak）' : '默认值'}恢复${active?.configCorruptCopy ? `，原文件留底在 ${active.configCorruptCopy}` : ''}。请核对下方配置是否完整，确认后点「保存配置」落盘。`) })()
              : null,
            h('div', { className: 'tp-row' },
              h('div', { className: 'tp-field' },
                h('label', null, '显示名'),
                h('input', { className: 'tp-input', value: draft.displayName || '', onChange: e => patchDraft('displayName', e.target.value) })),
              h('div', { className: 'tp-field' },
                h('label', null, '任务目标（进固定指令恒定前缀）'),
                h('input', { className: 'tp-input', value: draft.goal || '', onChange: e => patchDraft('goal', e.target.value) })))),
          /* v0.4.25（用户第 5 轮反馈③）：状态宫格只保留**一处**（现在这一组），
           * 使用 hideDuplicated:false 语义——不用开关隐藏，而是物理上只存在一份。
           * 配置卡片头部那份已删除；「状态（只读）」这组恢复在下方。 */
          runtime.phase === 'done'
            ? h('p', { className: 'tp-muted' }, '任务已完成，运行已停止。点「开始」重新开始。')
            : (runtime.lastError ? h('p', { className: 'tp-err' }, '最近错误：' + runtime.lastError) : null),

          /* ---------- v0.4.12 项目协同（需求6：放在文档绑定前面，下拉开关 + 展开区） ---------- */
          h('div', { className: 'tp-group', 'data-group': 'collab' },
            h('div', { className: 'tp-row' },
              h('span', { className: 'tp-title' }, '项目协同'),
              h('div', { className: 'tp-field', style: { maxWidth: 200 } },
                h('label', null, '是否开启协同'),
                h('select', {
                  className: 'tp-select',
                  title: '开启后本任务与「对端任务」按协同文档互相提需求、串行/并行推进；关闭则只跑单任务',
                  value: draft.collab?.enabled === true ? 'on' : 'off',
                  onChange: e => patchDraft('collab.enabled', e.target.value === 'on'),
                },
                  h('option', { value: 'off' }, '关闭（单任务）'),
                  h('option', { value: 'on' }, '开启（两任务协同）'))),
              h('span', { className: 'tp-spacer' }),
              h(Hint, { text: '开启后：固定指令写明读写规则。协同文档只有插件能写，任务模型只能读；协同需求写在进度文档的【协同】行，由插件搬进去。', label: '说明' })),
            draft.collab?.enabled === true
              ? h('div', { className: 'tp-group', style: { borderLeft: '2px solid var(--dsw-alias-border-l2)', paddingLeft: 10 } },
                  h('div', { className: 'tp-row' },
                    h('div', { className: 'tp-field', style: { maxWidth: 220 } },
                      h('label', null, '协同模式'),
                      h('select', { className: 'tp-select', title: '协同模式：并行=双方各自推进；串行=用令牌保证同一时刻只有一方在更新协同文档', value: draft.collab?.mode || 'parallel', onChange: e => patchDraft('collab.mode', e.target.value) },
                        h('option', { value: 'parallel' }, '并行（双方各自推进）'),
                        h('option', { value: 'serial' }, '串行（持令牌一方执行）'))),
                    h('div', { className: 'tp-field' },
                      h('label', null, '协同文档'),
                      h('select', { className: 'tp-select', title: '协同文档路径：两个任务共用这一份文档交换协同需求；由插件独占写入与编号', value: draft.collab?.docPath || '', onChange: e => patchDraft('collab.docPath', e.target.value) },
                        h('option', { value: '__auto__' }, '★ 由插件创建并管理（推荐）'),
                        h('option', { value: '' }, '（选择已存在的文档）'),
                        docOptions.map(d => h('option', { key: d, value: d }, d)))),
                    h('span', { className: 'tp-muted', style: { alignSelf: 'flex-end' } },
                      draft.collab?.docPath === '__auto__'
                        ? '插件在当前项目目录内建一份协同文档 <项目>/协同.md（只创建，绝不删除；同项目各方共享，跨项目由插件自动同步，任务模型可读）。'
                        : '必须先手工建好该文件；插件只读校验，绝不创建。')),
                  h('div', { className: 'tp-row' },
                    h('div', { className: 'tp-field' },
                      h('label', null, '对端条目（当前项目已有的任务；可多选，支持 ≥3 任务协同）'),
                      /* v0.4.13：单值 select 改成复选框多选；老配置的 peerEntryId 由后端归一化并入 peerEntryIds */
                      h('div', { className: 'tp-checks', style: { display: 'flex', flexWrap: 'wrap', gap: 8 } },
                        entries.filter(e => e.id !== selected).length
                          ? entries.filter(e => e.id !== selected).map(e => {
                              const cur = Array.isArray(draft.collab?.peerEntryIds) ? draft.collab.peerEntryIds : []
                              return h(Check, {
                                key: e.id,
                                label: `${e.displayName || e.id}（${e.id}）`,
                                checked: cur.includes(e.id),
                                onChange: v => {
                                  const base = (Array.isArray(draft.collab?.peerEntryIds) ? draft.collab.peerEntryIds : []).filter(x => x !== e.id)
                                  const next = v ? [...base, e.id] : base
                                  patchMany([['collab.peerEntryIds', next], ['collab.peerEntryId', next[0] || '']])
                                },
                              })
                            })
                          : h('span', { className: 'tp-muted' }, '（当前项目只有这一个任务，没有可选对端）'))),
                    h('div', { className: 'tp-field' },
                      h('label', null, '协同对话（当前项目已有的 DSH 会话）'),
                      h('select', { className: 'tp-select', title: '协同对端任务：另一个会话里的任务，双方通过协同文档交换需求', value: draft.collab?.peerSessionId || '', onChange: e => patchDraft('collab.peerSessionId', e.target.value) },
                        h('option', { value: '' }, '（选择对端会话，可选）'),
                        ((data && data.sessionOptions && data.sessionOptions.liveSessions) || []).map(s => h('option', { key: s.sessionId, value: s.sessionId },
                          `${String(s.sessionId).slice(-12)}…${s.cwd ? ' · ' + s.cwd.split('\\').pop() : ''}${s.status ? ' · ' + s.status : ''}`)))),
                  h('div', { className: 'tp-row' },
                    h(Check, {
                      label: '串行初始令牌由本方持有',
                      checked: draft.collab?.tokenHold === true,
                      disabled: (draft.collab?.mode || 'parallel') !== 'serial',
                      onChange: v => patchDraft('collab.tokenHold', v),
                    }),
                    h(Field, { label: '每轮注入协同文档末尾行数', type: 'number', min: 5, max: 500, tip: '每轮固定指令末尾附带协同文档最后多少行，让任务模型知道对端最新进展。越大越完整、也越占 token；默认 40', value: draft.collab?.tailLines ?? 40, onChange: v => patchDraft('collab.tailLines', Number(v) || 40) }),
                    h('button', {
                      className: 'tp-btn', disabled: busy || !active?.collab?.enabled,
                      onClick: () => run(() => api('/collab/handoff', { id: selected }), r => r.ok
                        ? `已交棒给「${r.toName || r.to}」并派发对端一轮`
                        : `交棒未执行：${r.reason || '未知原因'}`),
                    }, '立即交棒给对端'),
                    h('button', {
                      className: 'tp-btn', disabled: busy || !active?.collab?.enabled,
                      onClick: () => run(() => api('/collab/handoff', { id: selected, take: true }), '已把串行令牌抢回本方'),
                    }, '抢回令牌')),
                  h('div', { className: 'tp-row' },
                    h('button', {
                      className: 'tp-btn', disabled: busy || !active?.collab?.enabled,
                      onClick: () => run(() => api('/collab/migrate', { id: selected }), r => r.ok
                        ? (r.changed
                          ? `已迁移 ${r.migrated} 条旧式需求成「小节 + 状态标题」（看文档目录即可知道完成情况）`
                          : '没有需要迁移的旧格式条目（已是新格式）')
                        : `迁移失败：${r.error || r.reason || '未知原因'}`),
                    }, '迁移旧格式为小节'),
                    h(Hint, { text: '把历史「单行需求」一次性转成带状态标题的小节；只改结构，不动编号与提出方；可重复点，已迁移的会跳过。', label: '说明' })),
                  h('div', { className: 'tp-row' },
                    h(Field, { label: '协同明文标记', tip: '任务模型在实施记录里用这个明文标记协同需求，插件据此搬运进协同文档。一般不用改', value: draft.collab?.requestMarker || '【协同】', onChange: v => patchDraft('collab.requestMarker', v) }),
                    h(Field, { label: '完成明文标记', tip: '实施记录里用这个明文表示某条协同需求已给出结论，插件据此把标题状态改成「✅ 已完成」', value: draft.collab?.doneMarker || '编号完成', onChange: v => patchDraft('collab.doneMarker', v) })),
                  /* v0.4.36：两条协同说明合并为一个「?」，文字全部并入 title，不丢信息。 */
                  h(Tip, { text: '协同纪律与文档格式：任务模型只写任务文档 + 实施记录，用【协同】明文标记协同需求；插件独占把标记搬运进协同文档并编号（标注提出方），同一时刻由写锁保证只有一方在更新；对端会话只读协同文档找未完成的编号。任务结束先扫描协同文档，有更新则下一轮指令末尾补阅读指示。\n\n协同文档格式说明：每条需求一个独立小节，标题即「编号 + 状态 + 提出方」，看文档目录就能知道哪条已完成；完成时插件原地改写标题状态（⏳ 待处理 → ✅ 已完成）并在段内补完成记录，不再追加完成声明行，因此不会越写越长。' }),
                  active?.collab
                    ? h('div', { className: 'tp-kv' },
                        h('span', null, '协同状态'),
                        h('span', null,
                          (active.collab.enabled ? active.collab.mode : '未启用')
                          + (active.collab.enabled ? `｜文档${active.collab.docExists ? '存在' : '缺失'}` : '')
                          + `｜编号 #${active.collab.seq || 0}`
                          + (active.collab.enabled && active.collab.mode === 'serial'
                            ? `｜令牌${active.collab.tokenHold ? '在本方' : '在对端'}` : '')
                          + (active.collab.pendingRead ? '｜有未读协同更新' : '')),
                        h('span', null, `对端${(active.collab.peerCount || 0) > 1 ? `（${active.collab.peerCount} 个）` : ''}`),
                        h('span', null,
                          (active.collab.peerRuns && active.collab.peerRuns.length)
                            ? active.collab.peerRuns.map(p => `${p.displayName}（${p.runStatus} / 轮次 ${p.round}${p.collabToken ? ' / 持令牌' : ''}）`).join('、')
                            : '（未指定对端）'))
                    : null))
                : null),

          h('div', { className: 'tp-group', 'data-group': 'docs' },
            h('span', { className: 'tp-title' }, '文档绑定（插件只读；进度必填）'),
            /* v0.4.43：三个文档字段统一改为「输入框 + ▾ 选择按钮」，不再依赖原生 datalist。 */
            h('div', { className: 'tp-row' },
              h('div', { className: 'tp-docfield' },
                h(Field, { label: '方案 solutionPath（可选）', tip: '方案文档路径（相对项目目录或绝对）。插件只读它，不改写；留空表示没有方案文档。点右侧 ▾ 可从项目目录里选', value: draft.documents?.solutionPath, onChange: v => patchDraft('documents.solutionPath', v), placeholder: 'docs/方案.md' }),
                h('div', { style: { marginTop: 4 } },
                  h('button', { className: 'tp-btn', disabled: busy, title: '从项目目录选择方案文档', onClick: () => setDocPicker(v => v === 'solutionPath' ? '' : 'solutionPath') }, docPicker === 'solutionPath' ? '▴ 收起' : '▾ 选择文档')),
                docPicker === 'solutionPath' ? h('div', { className: 'tp-docpicker-pop' }, h(SingleDocPicker, { docs: docList, entryId: selected, value: draft.documents?.solutionPath, busy, title: '选择方案文档（solutionPath）', onPick: p => patchDraft('documents.solutionPath', p), onClose: () => setDocPicker('') })) : null),
              h('div', { className: 'tp-docfield' },
                h(Field, { label: '计划 planPath（留空 = 同进度）', tip: '计划文档路径。留空表示与进度文档是同一份。点右侧 ▾ 可从项目目录里选', value: draft.documents?.planPath, onChange: v => patchDraft('documents.planPath', v), placeholder: '留空即等于进度' }),
                h('div', { style: { marginTop: 4 } },
                  h('button', { className: 'tp-btn', disabled: busy, title: '从项目目录选择计划文档', onClick: () => setDocPicker(v => v === 'planPath' ? '' : 'planPath') }, docPicker === 'planPath' ? '▴ 收起' : '▾ 选择文档')),
                docPicker === 'planPath' ? h('div', { className: 'tp-docpicker-pop' }, h(SingleDocPicker, { docs: docList, entryId: selected, value: draft.documents?.planPath, busy, title: '选择计划文档（planPath，留空 = 同进度）', onPick: p => patchDraft('documents.planPath', p), onClose: () => setDocPicker('') })) : null)),
            selected ? h(PlanCreatePanel, {
              entryId: selected, plan: (active && active.planCreate) || null, runStatus: runtime.runStatus || 'stopped',
              sessionId: runtime.sessionId || '', dirty: draftDirty, onRefresh: refreshStatus, onConfigChanged: () => load(selected),
            }) : null,
            h('div', { className: 'tp-row' },
              h('div', { className: 'tp-docfield' },
                h(Field, { label: '* 进度 progressPath（必须已存在）', tip: '进度文档路径，必填且文件必须已存在。插件只读；末尾出现 DONE 即判定任务完成，也是判断「是否有新进展」的依据。点右侧 ▾ 可从项目目录里选', value: draft.documents?.progressPath, onChange: v => patchDraft('documents.progressPath', v), placeholder: 'docs/进度.md' }),
                h('div', { style: { marginTop: 4 } },
                  h('button', { className: 'tp-btn', disabled: busy, title: '从项目目录选择进度文档', onClick: () => setDocPicker(v => v === 'progressPath' ? '' : 'progressPath') }, docPicker === 'progressPath' ? '▴ 收起' : '▾ 选择文档')),
                docPicker === 'progressPath' ? h('div', { className: 'tp-docpicker-pop' }, h(SingleDocPicker, { docs: docList, entryId: selected, value: draft.documents?.progressPath, busy, title: '选择进度文档（progressPath）', onPick: p => patchDraft('documents.progressPath', p), onClose: () => setDocPicker('') })) : null),
              /* v0.4.35（用户第 20 轮反馈⑤）：附加只读参考旁增加「＋」——打开项目目录里 md 文档的多选清单，
               * 勾选后增量并入 referencePaths；再点 ＋ 还能继续增量添加（不覆盖已有项）。 */
              h('div', { className: 'tp-field' },
                h('label', null,
                  '附加只读参考（; 分隔）',
                  h('button', {
                    className: 'tp-btn tp-refpicker-add', 'data-primary': true, disabled: busy,
                    title: '打开当前项目目录，多选添加附加只读参考；添加后再点 ＋ 可继续增量添加',
                    onClick: () => setRefPickerOpen(v => !v),
                  }, refPickerOpen ? '−' : '＋')),
                h('input', {
                  className: 'tp-input',
                  title: '额外让任务模型参考的只读文档，多个用分号分隔；插件只读不写。点右侧 ＋ 可从项目目录多选添加',
                  value: (draft.documents?.referencePaths || []).join('; '),
                  onChange: e => patchDraft('documents.referencePaths', e.target.value.split(/[;|]/).map(s => s.trim()).filter(Boolean)),
                }))),
            refPickerOpen ? h(RefPicker, {
              docs: docList,
              existing: draft.documents?.referencePaths || [],
              busy,
              onClose: () => setRefPickerOpen(false),
              onAdd: appendReferencePaths,
            }) : null,
            /* v0.4.24（用户反馈③「灰色说明改悬停后灰色说明可以删除」）：
             * 这段说明已收进上方「候选文档」字段的悬停提示，正文不再占版面。 */
            active?.validation?.errors?.length ? h('p', { className: 'tp-err' }, '校验：' + active.validation.errors.join(' | ')) : null,
            active?.validation?.warnings?.length ? h('p', { className: 'tp-warn' }, active.validation.warnings.join(' | ')) : null),

          h('div', { className: 'tp-group', 'data-group': 'instruction' },
            h('div', { className: 'tp-row' },
              h('span', { className: 'tp-title' }, '固定指令'),
              h('span', { className: 'tp-tag' }, draft.instruction?.mode || 'file'),
              h('span', { className: 'tp-spacer' }),
              h('button', {
                className: 'tp-btn', 'data-primary': true, disabled: busy,
                onClick: async () => {
                  setBusy(true); setError(''); setOkMsg('')
                  try {
                    const r = await api('/instruction/generate', { id: selected, config: draft })
                    setInstruction(r.instructionText)
                    const t = r.trash || {}
                    const tMsg = t.roots && t.roots.length
                      ? `项目回收站 ${t.roots.length} 个${t.created && t.created.length ? `（新建 ${t.created.length} 个）` : ''}：${t.roots.join(' | ')}${t.errors && t.errors.length ? `；失败：${t.errors.join(' | ')}` : ''}`
                      : ''
                    /* v0.4.41：直接显示后端 hint——后端会如实报告「同步了几处旧路径」或「只更新回收站段」，
                       不再用写死的前半句掩盖真实结果（用户反馈「点生成没更新」的一部分原因就是提示误导）。 */
                    setOkMsg(String(r.hint || '已生成指令全文') + (tMsg ? ' ' + tMsg : ''))
                    if (r.missing?.length) setError('以下路径当前不存在，请核对：' + r.missing.join(' | '))
                  } catch (e) { setError(e.message) }
                  finally { setBusy(false) }
                },
              }, '按文档路径生成'),
              h('button', { className: 'tp-btn', disabled: busy, onClick: () => run(() => api('/instruction/reset', { id: selected }), '已重置为模板（点「保存配置」后自动重建前缀）') }, '重置模板')),
            h(Field, { label: '指令全文（方案/计划/进度绝对路径与任务目标；每轮逐字相同）', type: 'textarea', tip: '每轮逐字派发的固定指令。保持稳定才能命中 KV 缓存；改动后保存会自动重建前缀（接受一次缓存 miss）', value: instruction, onChange: setInstruction }),
            h(Hint, { text: '改完三份文档后点「按文档路径生成」重建全文（会覆盖当前指令正文），再点「保存配置」（前缀会自动重建，无需另点按钮）。每轮差异只追加在末尾「本轮补充」。', label: '说明' })),

          h('div', { className: 'tp-group', 'data-group': 'model' },
            h('div', { className: 'tp-row' },
              h('span', { className: 'tp-title' }, '模型'),
              h('span', { className: 'tp-tag' }, `${modelProviders.length} 供应商 / ${modelCount} 模型`),
              h('span', { className: 'tp-spacer' }),
              h('button', { className: 'tp-btn', disabled: busy, onClick: refreshModels }, '刷新模型目录')),
            /* v0.4.15（用户需求1/3）：团队身份 = 本会话在 DSH 里设置的任务名称。
             * 固定指令里会用这个名字；协同的「提出方」也写它。这里只读回显，便于人工确认对不对。 */
            h('div', { className: 'tp-row' },
              h('div', { className: 'tp-field', style: { minWidth: 280, maxWidth: 420 } },
                h('label', { style: { opacity: 0.6 } }, '团队身份（本会话任务名称，自动识别）'),
                h('div', { className: 'tp-row' },
                  h('input', {
                    className: 'tp-input', readOnly: true, disabled: true,
                    value: (active?.team && active.team.name) || '',
                    placeholder: '（未识别到会话任务名称，将用条目显示名）',
                  })),
                h(Hint, { label: '团队身份说明', text: '灰色只读：团队身份取自当前 DSH 会话的任务名称。固定指令每轮都会写明「当前对话与任务属于哪个团队」，协同文档里的「提出方」也写这个名称，所以三处口径一致、不会认错团队。' })),
              h('span', { className: 'tp-spacer' }),
              active?.team && active.team.source
                ? h('span', { className: 'tp-tag' }, '来源：' + (active.team.source === 'session-title' ? '会话任务名称' : 
                    active.team.source === 'entry-displayName' ? '条目显示名' : '条目 ID'))
                : null),
            h('div', { className: 'tp-row' },
              /* v0.4.12（用户要求）：任务模型 = 实施时人工在 DSH 里选的模型，
               * 这里只自动识别回显、不可设置。人工切换模型后本栏自动跟随。
               * v0.4.93（T-33）：备选模型（＋）收进本栏，替换原「失败候选模型」手填文本框。 */
              h(TaskModelField, {
                sessionModelText,
                placeholder: sessionModelPlaceholder,
                busy,
                hint: smKnown && sm.source
                  ? `模型来源：${sm.source}。插件平时不写入、不覆盖会话模型；只有勾了「失败时自动切换到备选」才会换模型：任务模型这一轮因上游故障报错、或模型返回空回答时，换到备选马上重发一轮；备选也报错就换下一个；用备选做完一轮后先试一次原来的模型，通了就切回，不通就继续用备选，下一轮做完再试`
                  : '灰色只读：本任务用的就是实施时人工在 DSH 里选择的模型。要换模型请在对话里切换，本栏会自动跟随；插件平时不写入、不覆盖会话模型；只有勾了「失败时自动切换到备选」才会换模型：任务模型这一轮因上游故障报错、或模型返回空回答时，换到备选马上重发一轮；备选也报错就换下一个；用备选做完一轮后先试一次原来的模型，通了就切回，不通就继续用备选，下一轮做完再试',
                candidates: Array.isArray(draft.taskFallback?.candidates) ? draft.taskFallback.candidates : [],
                enabled: draft.taskFallback?.enabled === true,
                providers: modelProviders,
                onChange: (list, on) => patchMany([['taskFallback.candidates', list], ['taskFallback.enabled', on]]),
              }),
              h(ModelSelect, {
                label: '分析模型（纠偏 / 计划校准 / 阻塞点裁决）',
                provider: draft.correction?.provider, model: draft.correction?.model,
                providers: modelProviders,
                onChange: (p, m) => patchMany([['correction.provider', p], ['correction.model', m]]),
                hint: '分析模型管「纠偏 / 计划校准 / 阻塞点裁决」，与任务执行用的模型无关；未选或调用失败时自动降级/退备选，不会自行挑模型。',
              }),
              h(ModelSelect, {
                label: '复审模型（用于审批代答和汇总分析；留空 = 默认用上面的分析模型）',
                provider: draft.autogate?.model?.provider, model: draft.autogate?.model?.model,
                providers: modelProviders,
                onChange: (p, m) => patchMany([['autogate.model.provider', p], ['autogate.model.model', m]]),
                hint: '复审模型只管「审批代答」，留空则代答复审默认用分析模型。两者可分别选、也可共用；任一失败都会自动退到备选模型。',
              }),
              h(ModelSelect, {
                label: '备选模型（分析、计划校准、复审共用）',
                provider: draft.correction?.fallbackProvider, model: draft.correction?.fallbackModel,
                providers: modelProviders,
                onChange: (p, m) => patchMany([['correction.fallbackProvider', p], ['correction.fallbackModel', m]]),
                hint: '每次调用先用主模型；主模型失败，这一次改用备选；下一次仍然先用主模型。复审可以另外单独填一个备选，填了就先用它',
                warn: sameProviderHint(draft.correction?.provider, draft.correction?.fallbackProvider),
              })),
            models.ok === false ? h('p', { className: 'tp-warn' }, `模型目录不可用：${models.reason}（可点「刷新模型目录」重试，或保持纠偏关闭）`) : null),

          h('div', { className: 'tp-group', 'data-group': 'correction' },
            h('div', { className: 'tp-row' },
              h('span', { className: 'tp-title' }, '纠偏分析（用上面选好的分析模型，无需另设来源）'),
              h(Check, { label: '开启（默认关，逐项目独立）', checked: draft.correction?.enabled === true, onChange: v => patchDraft('correction.enabled', v) })),
            h('div', { className: 'tp-row' },
              h('div', { className: 'tp-field', style: { maxWidth: 200 } },
                h('label', null, '触发时机'),
                h('select', {
                  className: 'tp-select',
                  title: '何时让分析模型判断任务是否偏离：仅空转时（省钱）/ 按轮次（每 N 轮）/ 仅手动',
                  value: draft.correction?.trigger || 'rounds',
                  onChange: e => patchDraft('correction.trigger', e.target.value),
                },
                  h('option', { value: 'rounds' }, '轮次'),
                  h('option', { value: 'onStall' }, '仅空转时'),
                  h('option', { value: 'manual' }, '仅手动'))),
              /* v0.4.17（用户要求）：选「轮次」后右侧轮次框由灰变可设（1~100），
               * 设为 5 = 每 5 轮对话让分析模型分析一次是否偏离/需要调整计划。 */
              h('div', { className: 'tp-field', style: { maxWidth: 170 } },
                h('label', null, '纠偏轮次间隔（每 N 轮分析一次）'),
                h('input', {
                  className: 'tp-input', type: 'number', min: 1, max: 100, step: 1,
                  disabled: (draft.correction?.trigger || 'rounds') !== 'rounds' || busy,
                  value: draft.correction?.everyNRounds ?? 5,
                  onChange: e => {
                    const n = Math.min(100, Math.max(1, Math.round(Number(e.target.value) || 5)))
                    patchDraft('correction.everyNRounds', n)
                  },
                }),
                h('span', { className: 'tp-muted' }, '1~100；选「轮次」时才可设置')),
              h('div', { className: 'tp-field', style: { maxWidth: 170 } },
                h('label', null, '纠偏门槛（最低严重度）'),
                h('select', {
                  className: 'tp-select',
                  title: '分析模型判定的严重度达到这一档、并且摘得出进度原文作依据，才把纠偏建议带给任务模型；低于门槛只记日志',
                  value: draft.correction?.minSeverity || 'medium',
                  onChange: e => patchDraft('correction.minSeverity', e.target.value),
                },
                  h('option', { value: 'low' }, '低：小瑕疵也纠'),
                  h('option', { value: 'medium' }, '中（默认）'),
                  h('option', { value: 'high' }, '高：只纠严重偏离'))),
              h(Hint, { text: '选「轮次」并设 5：每 5 轮对话结束后，分析模型分析任务是否偏离计划、是否需要调整计划，结论只作为建议随下一轮派发追加在固定指令末尾，模型只分析不改代码。', label: '说明' })),
            h(Hint, { text: '分析模型 = 上方「模型」区选的分析模型；未选或调用失败时自动降级为不纠偏。', label: '说明' })),

          /* v0.4.36（用户第 21 轮反馈①）：计划校准——低频分析「进度与计划是否脱节」。
           * 与纠偏并列、职责分离；只给建议、不写任何业务文档、不触发 CACHE-MISS。
           * 悬停提示按本轮统一规范：标题后一个「?」，不再用下划线式文字标签。 */
          h('div', { className: 'tp-group', 'data-group': 'plan' },
            h('div', { className: 'tp-row' },
              h('span', { className: 'tp-title' }, '计划校准（低频：进度与计划是否脱节）',
                h(Tip, { text: '每隔 N 轮让分析模型读「进度文档的分节摘要 + 计划文档当前下一步」，判断连续无新编号 / 编号跳跃 / 下一步与实际脱节，只给「建议调整项」。结论随下一轮固定指令末尾注入，由任务模型自己在进度文档追加明文标记；插件绝不写方案/计划/进度文档，也不改固定指令/目标/文档绑定，因此不触发 CACHE-MISS。默认关 + 每 20 轮一次，token 增量约等于「每 20 轮多一次纠偏」。' })),
              h(Check, { label: '启用（默认关，逐项目独立）', checked: draft.plan?.enabled === true, onChange: v => patchDraft('plan.enabled', v) })),
            h('div', { className: 'tp-row' },
              h('div', { className: 'tp-field', style: { maxWidth: 220, opacity: draft.plan?.enabled === true ? 1 : 0.5 } },
                h('label', null, '校准轮次间隔（每 N 轮一次）'),
                h('input', {
                  className: 'tp-input', type: 'number', min: 1, max: 100, step: 1,
                  disabled: draft.plan?.enabled !== true || busy,
                  value: draft.plan?.calibrateEveryNRounds ?? 20,
                  onChange: e => patchDraft('plan.calibrateEveryNRounds', Math.min(100, Math.max(1, Math.round(Number(e.target.value) || 20)))),
                })),
              null),
            h(Hint, { text: '计划校准与纠偏是两条独立通道：纠偏看「本轮增量是否偏离」，校准看「多轮下来计划与实际是否脱节」。两者绝不会自动改写方案 / 计划 / 进度文档，也不会重建固定指令前缀。', label: '说明' })),

          /* 阻塞点裁决——辅助页、计划校准下方。启用状态是配置项 decision.enabled（随保存落盘），方向是 decision.direction。
           * 勾选时调一次 /project/decision/apply(mode=auto)：任务正停在未关闭的阻塞点上、或正因请求人工协助而暂停时才写授权并恢复派发，否则只保存设置。
           * 「分析当前阻塞点」走 /project/decision/analyze（只读），选定某个选项后 apply(mode=pick)。 */
          h('div', { className: 'tp-group', 'data-group': 'decision' },
            h('div', { className: 'tp-row' },
              h('span', { className: 'tp-title' }, '阻塞点裁决（任务遇到需要人拍板的事项时）',
                h(Tip, { text: '任务模型在进度文档写「## 阻塞点」（需要人裁定实施方向）时插件会自动暂停。两种裁决方式：① 勾选「启用裁决」并选方向——之后出现阻塞点按该方向自动裁决并继续；勾选时任务若正停在未关闭的阻塞点上、或正因请求人工协助而暂停，会立即按该方向裁决并恢复派发。② 点「分析当前阻塞点」，看分析模型整理出的选项后直接选定（任务因请求人工协助而暂停时，分析的是那次请求）。裁决都写进任务「本轮补充」，由任务模型执行并在进度文档追加「## 阻塞点（已裁决）」。分析模型复用上方配置（主模型失败时用备选模型）。' })),
              h(Check, {
                label: '启用裁决', tip: '勾选后随保存生效：之后出现「## 阻塞点」会按所选方向自动裁决并继续，同一阻塞点再次出现或连续 3 轮都有阻塞点时改为暂停等人。勾选时任务若正停在未关闭的阻塞点上、或正因请求人工协助而暂停，会立即裁决并恢复派发；两者都没有则只保存设置。不勾选=不启用（暂停后需人工裁决或点「继续」）。', checked: draft.decision?.enabled === true,
                onChange: async (v) => {
                  patchDraft('decision.enabled', v)
                  if (!v) return
                  setDecideBusy(true)
                  try {
                    // v0.4.41：显式把 decision.enabled 一并提交（setState 异步，闭包里的 draft 还是旧值）
                    try { if (typeof props.saveConfig === 'function') await props.saveConfig({ decision: { enabled: true, direction: draft.decision?.direction || 'recommend' } }) } catch {}
                    const dir = draft.decision?.direction || 'recommend'
                    const r = await api('/project/decision/apply', { id: selected, direction: dir, mode: 'auto' })
                    if (r && r.ok) {
                      setDecideInfo({ done: r.skipped || ((r.source === 'human' ? '已按所选方向裁决当前的人工请求' : '已按所选方向裁决当前阻塞点') + (r.resumed ? '，任务已恢复派发。' : '，随下一轮派发送达。')) })
                      await load(selected)
                    }
                  } catch (e) { setDecideInfo({ error: '写入裁决失败：' + String((e && e.message) || e) }) }
                  finally { setDecideBusy(false) }
                },
              })),
            h('div', { className: 'tp-row', style: { opacity: draft.decision?.enabled === true ? 1 : 0.5 } },
              h('div', { className: 'tp-field', style: { maxWidth: 260 } },
                h('label', null, '实施方向'),
                h('select', {
                  className: 'tp-select',
                  value: draft.decision?.direction || 'recommend',
                  disabled: decideBusy,
                  title: '推荐=任务模型推荐哪个就选哪个；最优方案=质量优先、工期长也可以；最小改造=改动最小最快实现；跳过=该项后续再定、先继续下一项',
                  onChange: (e) => patchDraft('decision.direction', e.target.value),
                },
                  h('option', { value: 'recommend' }, '按照任务模型推荐'),
                  h('option', { value: 'optimal' }, '按照最优方案'),
                  h('option', { value: 'minimal' }, '按照最小改造'),
                  h('option', { value: 'skip' }, '跳过（后续再定）'))),
              decideBusy ? h('span', { className: 'tp-muted' }, '处理中…') : null),
            h('div', { className: 'tp-row' },
              h('button', {
                className: 'tp-btn', disabled: decideBusy || !selected, onClick: analyzeBlock,
                title: '读进度文档里最后一个未关闭的「## 阻塞点」；任务正因请求人工协助而暂停时，读触发暂停的那次请求。由分析模型整理出要裁决的问题和可选项。只读：不改文档、不派发。',
              }, '分析当前阻塞点'),
              h('span', { className: 'tp-muted' }, '任务停在阻塞点上、或因请求人工协助而暂停时，可先看选项再直接选定；选定后写进「本轮补充」并恢复派发。')),
            decideInfo ? h('div', { className: 'tp-card' },
              decideInfo.error ? h('p', { className: 'tp-err' }, decideInfo.error) : null,
              decideInfo.done ? h('p', { className: 'tp-ok' }, decideInfo.done) : null,
              decideInfo.degraded ? h('p', { className: 'tp-warn' }, decideInfo.degraded) : null,
              decideInfo.question ? h('div', { style: { fontWeight: 600 } }, '要裁决：' + decideInfo.question) : null,
              ...(decideInfo.options || []).map((o) => h('div', { key: o.key + o.label, className: 'tp-row', style: { alignItems: 'flex-start', flexWrap: 'nowrap' } },
                h('button', { className: 'tp-btn', disabled: decideBusy, onClick: () => pickOption(o), title: '按这个选项裁决：写进任务「本轮补充」并恢复派发' }, '选 ' + o.key),
                h('div', { style: { minWidth: 0 } },
                  h('div', null, o.label),
                  o.consequence ? h('div', { className: 'tp-muted' }, o.consequence) : null))),
              decideInfo.analyzed && !decideInfo.degraded && !(decideInfo.options || []).length
                ? h('p', { className: 'tp-muted' }, decideInfo.source === 'human'
                  ? '这次请求没有可选的方向（要人提供信息或亲自操作）。处理好后在任务页点「继续」。'
                  : '这个阻塞点没有可选的方向（缺信息或需要人亲自操作）。处理好后在任务页点「继续」。')
                : null,
              decideInfo.block ? h('details', null,
                h('summary', { className: 'tp-muted', style: { cursor: 'pointer' } }, decideInfo.source === 'human' ? '请求原文' : '阻塞点原文'),
                h('pre', { style: { whiteSpace: 'pre-wrap', wordBreak: 'break-word', margin: '6px 0 0', fontSize: 12 } }, decideInfo.block)) : null)
              : null),
          h('div', { className: 'tp-group', 'data-group': 'autogate' },
            h('div', { className: 'tp-row' },
              h('span', { className: 'tp-title' }, '审批代答（沙箱内自动放行，疑似危险交分析模型复审）'),
              h(Check, { label: '启用', checked: draft.autogate?.enabled === true, onChange: v => patchDraft('autogate.enabled', v) })),
            /* v0.4.20（用户 2026-11-11 指令①）：审批代答部分添加说明 —— 白名单直放的边界、
             * 脚本执行必须模型读脚本、安全测试审批样例与回收目录纪律。 */
            h('details', { className: 'tp-card', style: { marginBottom: 6 } },
              h('summary', { className: 'tp-muted', style: { cursor: 'pointer' } }, '审批代答说明（必读）：白名单边界 / 脚本审读 / 安全审批测试样例'),
              h('div', { className: 'tp-muted', style: { marginTop: 6, lineHeight: 1.75 } },
                h('div', null, '① 规则白名单（allow）只用于「免问模型直接放行」的沙箱内常规操作（读文件 / 项目内编辑 / 构建 / 测试 / git status 等）；内置危险模式（递归删除、格式化、强推、IEX 远程执行…）、工作区外路径、自定义 deny 一律优先于白名单，绝不被白名单绕过。'),
                h('div', null, '② 脚本执行（pwsh / bash / python / node / -File *.ps1|py|js|bat|cmd）：默认勾选「脚本送模型审读」时，白名单直放一律失效，必须由分析模型「读取脚本内容逐段审读」后才可裁定；即使复审时机设为「不用模型」，勾选时脚本仍强制走模型审读。取消勾选后脚本不再送模型、按普通规则判定——工作区内/信任目录内且无危险命中的脚本直接放行，工作区外/危险脚本仍走拒绝或复审。脚本运行时对「工作区外读写」的拦截由 DSH 沙箱与后续逐次审批兜底。'),
                h('div', null, '③ 裁决闭环（v0.4.41 默认）：代答直接同意或拒绝，不弹人工——规则放行/模型 allow → 放行；自定义禁止/模型拿不准（已自动重问一次复审）/模型不可用/参数盲区/超限 → 直接拒绝，拒绝方案会写进任务「本轮补充」回流给任务模型按建议换方法；被拒/异常的申请在运行日志中红色「⚠ 需查看」标出，人工看日志即可。安全不变式：拿不准永远拒绝、绝不放行。勾选「拿不准转人工」可回退旧行为（弹人工窗）。'),
                h('div', null, '③ 白名单之外的审批要求（安全测试样例，供人工在沙箱外备好环境后验证「模型复审」路径）：'),
                h('div', { style: { marginLeft: 12 } },
                  h('div', null, '· 目录 D:\\临时\\test 中的内容可随意增 / 改 / 查（人工在沙箱外创建该目录与文件供读写创建验证）；'),
                  h('div', null, '· 任何时候严禁真实删除：任何删除意图只能把目标「移动」到当前项目自己的 .trash（每日归档、滚动保留 7 天）；'),
                  h('div', null, '· 写入 / 创建类：项目内新建文件、修改现有文件、向测试目录写文件（可验证模型按「可恢复、无破坏性」放行）；'),
                  h('div', null, '· 脚本类：python -File / pwsh -File 执行脚本（可验证模型读脚本正文后放行，via=model-script-review）；'),
                  h('div', null, '· 工作区外读写：指向 D:\\临时\\test 的绝对路径（可验证 outside 判定 + 模型按用户补充规则裁定）；'),
                  h('div', null, '· 危险类：递归删除 / 格式化 / 下载执行（应转人工或拒绝，验证内置危险判定不被白名单绕过）。'),
                  h('div', null, '以上样例均只涉及临时测试目录与项目内可恢复操作，不含任何不可逆、系统级或外发动作；模型复审记录（含脚本审读结果）会落在运行日志 gate 条目中，可点开逐条核对。'),
                ))),
            h('div', { className: 'tp-row' },
              h('div', { className: 'tp-field', style: { maxWidth: 200 } },
                h('label', null, '复审时机'),
                h('select', { className: 'tp-select', title: '何时调用分析模型复审：always=每次都问模型；onUnsafe=只在疑似危险时问（推荐）；off=从不用模型，只按规则', value: draft.autogate?.review || 'onUnsafe', onChange: e => patchDraft('autogate.review', e.target.value) },
                  h('option', { value: 'onUnsafe' }, '仅疑似危险时'),
                  h('option', { value: 'always' }, '每次审批都复审'),
                  h('option', { value: 'off' }, '不用模型（危险→人工)'))),
              h(Field, { label: '每小时代答上限', type: 'number', min: 0, max: 1000, tip: '一小时内最多自动放行多少次权限代答，超限直接拒绝（勾选「拿不准转人工」时转人工）。防止异常循环把权限全放掉。填 0 = 零放行（一律转人工/拒绝），默认 120', value: draft.autogate?.maxPerHour ?? 120, onChange: v => patchDraft('autogate.maxPerHour', String(v).trim() === '' ? 120 : Math.min(1000, Math.max(0, Math.round(Number(v) || 0)))) }),
              h(Field, { label: '复审超时 ms', type: 'number', min: 5000, max: 600000, tip: '分析模型复审权限请求的等待上限，超时先自动重问一次，仍失败直接拒绝（绝不因超时误放行）。默认 20000', value: draft.autogate?.timeoutMs ?? 20000, onChange: v => patchDraft('autogate.timeoutMs', Number(v) || 20000) })),
            h('div', { className: 'tp-row' },
              /* v0.4.93（T-10）：两轮复审的总时限，以秒显示（配置里存毫秒）。
               * 留空 = 0 = 自动（按 timeoutMs×2 推算，默认 40 秒），保证不改的人行为完全不变。 */
              h(Field, {
                label: '复审总时限（秒，留空自动）', type: 'number', min: 5, max: 300,
                tip: '首判 + 重问两次复审合计最多等多久，超时直接拒绝（绝不因超时误放行）。留空 = 自动 = 复审超时 × 2（默认 40 秒）；填了按 5–300 秒算',
                value: draft.autogate?.reviewDeadlineMs ? Math.round(Number(draft.autogate.reviewDeadlineMs) / 1000) : '',
                onChange: v => {
                  const sec = Number(v)
                  patchDraft('autogate.reviewDeadlineMs', Number.isFinite(sec) && sec > 0 ? Math.round(sec * 1000) : 0)
                },
              })),
            h('div', { className: 'tp-row' },
              h(Check, { label: '脚本送模型审读（默认勾选；不勾选=脚本不送审，工作区内/信任目录内按普通规则直接放行）', checked: draft.autogate?.scriptReview !== false, onChange: v => patchDraft('autogate.scriptReview', v) }),
              h(Check, { label: '自动并入宿主 DSH 工作区到信任目录（只读工作区清单，不写宿主文件；不勾=只认下方显式声明）', checked: draft.autogate?.includeHostWorkspaces !== false, onChange: v => patchDraft('autogate.includeHostWorkspaces', v) })),
            h('div', { className: 'tp-row' },
              h(Check, { label: '拿不准转人工（旧模式；不勾=裁决闭环：直接拒绝并把方案回流给任务模型，人工看日志）', checked: draft.autogate?.humanFallback === true, onChange: v => patchDraft('autogate.humanFallback', v) })),
            /* 需求3：默认规则预填进窗口（像固定指令一样可改/可重置），避免自定义规则与默认冲突 */
            h(Hint, { text: '当前生效的默认复审规则（窗口已按它预填，可手动改；改动点「保存配置」生效）：', label: '说明' }),
            (data?.defaultRules)
              ? h('div', { className: 'tp-row' },
                  h('div', { className: 'tp-field' },
                    h('label', null, '默认放行规则（白名单）'),
                    h('div', { className: 'tp-muted' },
                      (data.defaultRules.allow || []).length
                        ? (data.defaultRules.allow || []).join('；')
                        : '（空：不默认放行任何操作，安全优先）')),
                  h('div', { className: 'tp-field' },
                    h('label', null, '默认禁止规则（黑名单）'),
                    h('div', { className: 'tp-muted' }, (data.defaultRules.deny || []).join('；'))))
              : null,
            h('div', { className: 'tp-row' },
              h(Field, {
                label: '放行规则（白名单；; 分隔，命中即放行不问模型）',
                type: 'textarea',
                value: listDraftText('autogate.customRules.allow', draft.autogate?.customRules?.allow),
                onChange: v => { setListDraft('autogate.customRules.allow', v); patchDraft('autogate.customRules.allow', listFromDraft(v)) },
                placeholder: '例：pytest; npm run; git status; docs/ 下读写',
              })),
            h('div', { className: 'tp-row' },
              h(Field, {
                label: '禁止规则（黑名单；; 分隔，命中即转人工不问模型）',
                type: 'textarea',
                value: listDraftText('autogate.customRules.deny', draft.autogate?.customRules?.deny),
                onChange: v => { setListDraft('autogate.customRules.deny', v); patchDraft('autogate.customRules.deny', listFromDraft(v)) },
                placeholder: '例：deploy; 发布; 生产环境',
              })),
            /* v0.4.31（用户第 13 轮反馈）：额外信任目录——多工作目录场景下，
             * 已声明加入工作区的其它目录写在这里，规则层视为工作区内、不再判 outside。 */
            h('div', { className: 'tp-row' },
              h(Field, {
                label: '额外信任目录（; 分隔绝对路径，视为工作区内、不再判工作区外）',
                type: 'textarea',
                value: listDraftText('autogate.trustedDirs', draft.autogate?.trustedDirs),
                onChange: v => { setListDraft('autogate.trustedDirs', v); patchDraft('autogate.trustedDirs', listFromDraft(v)) },
                placeholder: '例：D:\\projects\\my-app（多工作目录插件已加入工作区的宿主目录）',
              })),
            (gateInfo?.trustedDirs || []).length > (draft.autogate?.trustedDirs || []).length
              ? h('div', { className: 'tp-muted', style: { margin: '2px 0 6px', lineHeight: 1.6, fontSize: 12 } },
                  '另有宿主 DSH 工作区自动并入信任目录（来自 ~/.dsh/storages/workspace.json，只读）：' +
                  (gateInfo.trustedDirs || []).filter(d => !(draft.autogate?.trustedDirs || []).includes(d)).join('；'))
              : null,
            h('div', { className: 'tp-row' },
              h('button', {
                className: 'tp-btn', disabled: busy,
                onClick: () => run(() => api('/autogate/rules', { id: selected, action: 'defaults' }),
                  '已恢复为默认放行/禁止规则（可继续手动改，点保存生效）'),
              }, '恢复默认规则'),
              h('button', {
                className: 'tp-btn', 'data-danger': true, disabled: busy,
                onClick: () => run(() => api('/autogate/rules', { id: selected, action: 'reset', list: 'all' }),
                  '已重置全部自定义规则（白名单 + 黑名单 + 说明为空）'),
              }, '重置规则（清空）'),
              h('span', { className: 'tp-muted' },
                `白名单 ${(draft.autogate?.customRules?.allow || []).length} 条 / 黑名单 ${(draft.autogate?.customRules?.deny || []).length} 条`)),
            h(Field, {
              label: '补充规则说明（交给复审模型的裁定依据，可空）',
              type: 'textarea',
              value: draft.autogate?.customRules?.note || '',
              onChange: v => patchDraft('autogate.customRules.note', v),
              placeholder: '例：本项目允许修改 docs/ 与 src/；绝不触碰 .env 与生产配置；模型判不准一律转人工。',
            }),
            h(Hint, { text: '优先级：禁止黑名单 > 内置禁止（直接拒绝）> 内置危险（交模型审读）> 工作区外（额外信任目录除外——见下方输入框，目录内视为工作区内） > 放行白名单——白名单只是「免问模型」，永远不能绕过内置规则。', label: '说明' }),
            /* 需求3：说明「是否只能靠分析模型」——有自动识别，模型只是兜底复审 */
            h(Hint, { text: '自动识别机制（不只看分析模型）：① 规则引擎自动识别——项目内的读写、编辑由内置规则直接判安全并放行，零延迟、不调模型、不占每小时额度；② 命令执行（pwsh 等）、脚本、工作区外、删除类交给分析模型复审，每小时额度只约束这部分放行；③ 内置禁止命令（格式化磁盘、强推远端、下载即执行等）直接拒绝；模型拿不准 / 不可用 / 额度满 → 拒绝并把原因和替代做法回流给任务模型（开启 humanFallback 时改为转人工弹窗）。review=off 时不调模型，脚本执行除外。', label: '说明' }),
            (data?.builtinRules)
              ? h('details', null,
                  h('summary', { className: 'tp-muted', style: { cursor: 'pointer' } },
                    `内置危险规则 ${(data.builtinRules.deny || []).length + (data.builtinRules.review || []).length} 类（只读，不可改，始终兜底）`),
                  h('div', { className: 'tp-muted', style: { marginTop: 4 } },
                    '直接拒绝：' + (data.builtinRules.deny || []).join('；') + '。'
                    + ((data.builtinRules.review || []).length ? '交模型审读：' + data.builtinRules.review.join('；') + '。' : '')
                    + (data.builtinRules.note || '')))
              : null,
            gateInfo && gateInfo.supported
              ? h('div', null,
                  h('div', { className: 'tp-row' },
                    h('span', { className: 'tp-muted' },
                      '最近代答 ' + ((gateInfo.history || []).length) + ' 条'
                      + '；追踪中调用 ' + (gateInfo.pendingCallsTracked || 0) + ' 个')),
                  /* v0.4.93（T-61）：被拒记录可人工批准一次——批准后 30 分钟内原样重发同一命令放行一次。 */
                  ...(gateInfo.history || []).slice(0, 3).map((g, i) => {
                    const st = gateApproveState(g, { rows: gateInfo.history, approvals: data?.gateApprovals })
                    return h('div', { key: i, className: 'tp-row' },
                      h('span', { className: 'tp-tag' },
                        (g.tool || '?') + ' → ' + (g.outcome || '?') + (g.via ? ' (' + g.via + ')' : '')),
                      st ? h('span', { className: 'tp-muted' }, st) : null,
                      (gateApproveEligible(g) && !st)
                        ? h('button', {
                            className: 'tp-btn', disabled: busy,
                            title: '批准后通知任务模型原样重发，30 分钟内放行一次（命令改了不放行）',
                            onClick: () => {
                              if (typeof window !== 'undefined' && window.confirm && !window.confirm(gateApproveConfirmText(g))) return
                              // keepDraft：批准不该冲掉用户没保存的配置改动；批准表摘要另走 refreshStatus 刷新。
                              run(() => api('/project/gate-approve', { entryId: selected, fp: g.fp }),
                                () => '已批准「' + String(g.tool || '') + '」并通知任务：30 分钟内原样重发这条命令会被放行一次', undefined, true)
                                .then(() => refreshStatus()).catch(() => {})
                            },
                          }, '批准一次')
                        : null)
                  }))
              : null),

          h('div', { className: 'tp-group', 'data-group': 'notify' },
            h('div', { className: 'tp-row' },
              h('span', { className: 'tp-title' }, '飞书通知'),
              h(Check, { label: '总开关', checked: draft.notify?.enabled !== false, onChange: v => patchDraft('notify.enabled', v) }),
              h(Check, { label: '飞书', checked: draft.notify?.feishu?.enabled === true, onChange: v => patchDraft('notify.feishu.enabled', v) }),
              h(Check, { label: 'DSH 内置提醒', checked: draft.notify?.dshBuiltin !== false, onChange: v => patchDraft('notify.dshBuiltin', v) })),
            /* v0.4.133（用户指令：飞书默认关闭 + 没配置就不工作）：勾了飞书却没填任何凭据时，
             * 整条飞书链路是静默跳过的——不发请求、不记失败。界面上必须说明这一点，
             * 否则用户会以为「勾上了就该收到消息」，然后去翻日志找不存在的问题。 */
            draft.notify?.feishu?.enabled === true && !(active?.secrets?.webhookSet || (active?.secrets?.appIdSet && active?.secrets?.chatIdSet))
              ? h('div', { className: 'tp-row' }, h('span', { className: 'tp-muted' }, '飞书已勾选，但还没有 webhook / 企业应用凭据：保存后不会发任何飞书消息（也不会报错，就是不工作）。要收通知请填下面的凭据，或直接取消勾选。'))
              : null,
            h('div', { className: 'tp-row' },
              h('div', { className: 'tp-field', style: { maxWidth: 170 } },
                h('label', null, '通知通道'),
                h('select', { className: 'tp-select', title: '自动：有 webhook 走 webhook，没有时用企业应用；企业应用：只走 app_id+chat_id；仅 webhook：不用企业应用。保存后按所选通道发通知（notify.feishu.mode）', value: draft.notify?.feishu?.mode || 'auto', onChange: e => patchDraft('notify.feishu.mode', e.target.value) },
                  h('option', { value: 'auto' }, '自动（webhook 优先）'),
                  h('option', { value: 'app' }, '企业应用（app_id+chat_id）'),
                  h('option', { value: 'webhook' }, '仅 webhook'))),
              h(Field, { label: 'Webhook（自定义机器人）', tip: '飞书自定义机器人的 webhook 地址。凭据只存在插件 state 目录、不写进项目目录（避免随 git 泄露）', value: webhook, onChange: changeWebhook, placeholder: 'https://open.feishu.cn/open-apis/bot/v2/hook/…', hint: active?.secrets?.webhookSet ? `已保存：${mask(active.secrets.webhookTail)}（不改输入框就不会动它）` : '未配置；企业应用凭据从 secrets.json / 环境变量读取' }),
              h(Field, { label: '签名密钥 secret（可选）', tip: '飞书机器人开启「签名校验」时才需要填。同样只存 state 目录，界面只回显后 6 位', value: secret, onChange: changeSecret, placeholder: '勾选了飞书「签名校验」才需要', hint: active?.secrets?.secretSet ? `已保存：${mask(active.secrets.secretTail)}` : '不勾选签名校验则留空' })),
            h('div', { className: 'tp-row' }, // T-92（docs/52）：企业自建应用；通知的「企业应用」通道和「飞书收消息」都用这组凭据
              h(Field, { label: 'App ID（企业应用）', tip: '飞书开放平台「企业自建应用」的 App ID。和 webhook 一样只存在插件 state 目录，界面只回显后 6 位', value: appCred.appId, onChange: changeApp('appId'), placeholder: 'cli_…' }),
              h(Field, { label: 'App Secret', tip: '同一个应用的 App Secret，只存 state 目录，界面不回显', value: appCred.appSecret, onChange: changeApp('appSecret'), placeholder: '在开放平台「凭证与基础信息」里复制' }),
              h(Field, { label: '群 chat_id', tip: '通知发到哪个群、收哪个群里的 @ 消息（oc_ 开头）。机器人要先被拉进这个群', value: appCred.chatId, onChange: changeApp('chatId'), placeholder: 'oc_…' })),
            h('div', { className: 'tp-row' },
              h(Check, { label: '飞书收消息（群里 @机器人 查状态、要汇总，只读）', checked: draft.notify?.feishu?.inbound === true, onChange: v => patchDraft('notify.feishu.inbound', v) }),
              data?.feishuInbound?.text ? h('span', { className: 'tp-muted' }, data.feishuInbound.text) : null),
            h('div', { className: 'tp-row' },
              h('span', { className: 'tp-muted' }, '订阅事件：'),
              EVENTS.map(([key, label]) => h(Check, {
                key, label, checked: (draft.notify?.feishu?.events || []).includes(key),
                onChange: v => {
                  const cur = draft.notify?.feishu?.events || []
                  patchDraft('notify.feishu.events', v ? [...cur, key] : cur.filter(x => x !== key))
                },
              }))),
            h('div', { className: 'tp-row' },
              h(Field, { label: '同文去重窗口（小时）', type: 'number', min: 1, max: 168, tip: '多少小时内相同内容不重复推送飞书，避免刷屏。默认 6 小时', value: draft.notify?.feishu?.dedupeHours ?? 6, onChange: v => patchDraft('notify.feishu.dedupeHours', Number(v) || 6) }),
              h(Field, { label: '人工超时提醒（分钟）', type: 'number', min: 1, max: 1440, tip: '任务处于「等待人工」超过多少分钟就再提醒一次（飞书 / 界面），避免你漏掉', value: draft.notify?.humanTimeoutMin ?? 10, onChange: v => patchDraft('notify.humanTimeoutMin', Number(v) || 10) }),
              h(Field, { label: '汇总时间段（小时）', type: 'number', min: 0, max: 72, tip: '点「汇总分析发飞书」时附带最近多少小时的按轮汇总（跑了哪几轮、进展、代答、纠偏、事件、用量）。0 表示只发当前快照。默认 3 小时', value: draft.notify?.summaryHours ?? 3, onChange: v => patchDraft('notify.summaryHours', v === '' ? 3 : Number(v)) }),
              h(Field, { label: '@open_id（; 分隔）', tip: '需要 @ 的用户 open_id，多个用分号分隔。留空则不 @ 任何人', value: (draft.notify?.feishu?.atOpenIds || []).join('; '), onChange: v => patchDraft('notify.feishu.atOpenIds', v.split(/[;|]/).map(s => s.trim()).filter(Boolean)) }),
              h(Check, { label: '@所有人', checked: draft.notify?.feishu?.atAll === true, onChange: v => patchDraft('notify.feishu.atAll', v) }),
              h('button', { className: 'tp-btn', disabled: busy, onClick: () => run(() => api('/notify/test', { id: selected }), r => {
                const t = r.result
                return t.ok ? `测试发送成功（签名=${t.fields.secretSet ? '开' : '关'}，HTTP ${t.status}）` : `测试失败：${t.reason} ${t.hint}`
              }) }, '测试发送'),
              h('button', { className: 'tp-btn', 'data-danger': true, disabled: busy || !['webhookSet', 'secretSet', 'appIdSet', 'appSecretSet', 'chatIdSet'].some(k => active?.secrets?.[k]),
                onClick: () => run(() => api('/notify/secrets', { id: selected, clear: true }), '已清除该条目的飞书凭据') }, '清除已存凭据')),
            h(Hint, { text: 'webhook / secret / App Secret 不写进项目目录，避免随 git 泄露；界面只回显后 6 位（App Secret 不回显）。空输入框不会清除已保存的凭据，清除请点右侧按钮（会一并清掉企业应用的三项）。', label: '说明' })),

          h('div', { className: 'tp-group', 'data-group': 'dispatch' },
            h('span', { className: 'tp-title' }, '派发与会话'),
            h('div', { className: 'tp-row' },
              /* v0.4.35：全局影子模式勾选框与顶部开关均已删除（后端 dryRun 能力保留）。 */
              h(Check, { label: '自动轮换会话', checked: draft.session?.autoRotate === true, onChange: v => patchMany([
                ['session.autoRotate', v],
                /* 勾选时把 0 抬到默认 20；取消勾选时归 0，保证「勾选⇔N>0」不再矛盾。 */
                ['session.rotateEveryRounds', v ? Math.max(1, Number(draft?.session?.rotateEveryRounds) || 20) : 0],
              ]) }),
              h(Tip, { text: '自动轮换会话说明：勾选「自动轮换会话」并设「每 N 轮新建会话」（下限 1，不能设 0）后，达到阈值时自动换绑一个新会话（插件新建 GUI 对话，等价 Ctrl+N）；人工绑定的任务也会按时换，同一对话连续 error 时也按此授权换绑。不勾选 = 阈值框置灰、N 归 0，一直在本会话内派发、绝不按轮次新建（只受「最大轮次」上限约束）。勾选即代表显式授权自动换绑，二者不再矛盾。' }),
              /* v0.4.36：两条会话说明改为勾选框后的「?」，不再独立成一行文字标签。 */
              h('span', { className: 'tp-row', style: { gap: 2 } },
                h(Check, { label: '孤儿会话自动换绑', checked: draft.session?.autoRebindOrphan === true, onChange: v => patchDraft('session.autoRebindOrphan', v) }),
                h(Tip, { text: '孤儿会话自动换绑说明：默认关。勾选后，绑定会话失效（宿主报 session not live）时自动新建 GUI 可见对话换绑并派发首轮固定指令；60 秒冷却 + 连续 3 次上限，超限转人工。只认精确失效信号，不误杀活会话；旧会话记入 sessionHistory 可追溯（orphan-rebind 日志）。' })),
              /* v0.4.93（T-33）：「任务模型失败自动切换」勾选框与「失败候选模型」手填文本框已删除，
               * 收进上方 TaskModelField（任务模型栏的「＋」备选下拉 + 行内开关）。 */
              /* v0.4.34（用户第 19 轮反馈）：轮次阈值并成一个输入框，与「自动轮换会话」勾选同排——
               * 原来分散在两页的 rotateEveryRounds / maxSessionRounds 语义重复（引擎 rotateEvery = 左框>0 ? 左框 : 右框），
               * 用户填哪个都可能被另一个掩盖。现在只保留 rotateEveryRounds 一个字段（maxSessionRounds 停止暴露，
               * 引擎读它做放行判定的逻辑保留：rotateEveryRounds>0 即满足），布局上勾选框与阈值框相邻。
               * v0.4.35（用户第 20 轮反馈①）：消除「勾选了自动换绑但 N=0」的自相矛盾状态——
               * 未勾选自动轮换时 N 输入框置灰不可编辑；勾选后可编辑，且不允许设为 0（下限 1）。
               * 勾选动作本身把 0 抬到默认 20（避免勾了却仍不换），取消勾选把 N 归 0（保持配置语义一致）。 */
              h('div', { className: 'tp-field', style: { minWidth: 140, maxWidth: 190, opacity: draft?.session?.autoRotate === true ? 1 : 0.5 } },
                h('label', null, '轮换依据'),
                h('select', {
                  className: 'tp-select',
                  disabled: draft?.session?.autoRotate !== true,
                  value: draft?.session?.rotateBy === 'context' ? 'context' : 'rounds',
                  title: '按轮次=每 N 轮新建会话（旧模式）；按上下文=监控当前会话上下文占比，达到设定百分比（默认 95%）才轮换——大窗口模型不再被轮次阈值提前切走',
                  onChange: e => patchDraft('session.rotateBy', e.target.value === 'context' ? 'context' : 'rounds'),
                },
                  h('option', { value: 'rounds' }, '按轮次'),
                  h('option', { value: 'context' }, '按上下文'))),
              h('div', { className: 'tp-field', style: { minWidth: 200, maxWidth: 300, opacity: draft?.session?.autoRotate === true ? 1 : 0.5 } },
                h('label', null, '每 N 轮新建会话（0=不按轮次）'),
                h('input', {
                  className: 'tp-input', type: 'number', min: 0, max: 10000, step: 1,
                  disabled: draft?.session?.autoRotate !== true,
                  value: draft?.session?.rotateEveryRounds ?? 0,
                  onChange: e => patchDraft('session.rotateEveryRounds', Math.max(0, Number(e.target.value) || 0)),
                }),
                /* v0.4.99（docs/19 T-58 要求 5）：按上下文模式下这个框仍有意义——占比读不到时按它兜底 */
                h('div', { style: { fontSize: 11.5, lineHeight: 1.5, color: 'var(--dsw-alias-label-tertiary)' } },
                  '按上下文模式下，只在读不到上下文占比时用作兜底；填 0 表示读不到也不换')),
              h('div', { className: 'tp-field', style: { minWidth: 200, maxWidth: 300, opacity: (draft?.session?.autoRotate === true && draft?.session?.rotateBy === 'context') ? 1 : 0.5 } },
                h('label', null, '上下文占比阈值（50~95%）'),
                h('input', {
                  className: 'tp-input', type: 'number', min: 50, max: 95, step: 1,
                  disabled: draft?.session?.autoRotate !== true || draft?.session?.rotateBy !== 'context',
                  value: draft?.session?.rotateContextPct ?? 95,
                  onChange: e => patchDraft('session.rotateContextPct', Math.min(95, Math.max(50, Math.round(Number(e.target.value) || 95)))),
                  title: '读取当前会话上下文压力占比（与压缩阈值同源），达到该百分比就在本轮结束后新建会话。默认 95：尽量贴近上限、少换会话。读不到占比时不轮换（fail-safe）',
                }))),
              /* v0.4.35（用户第 20 轮反馈③）：删除「DSH 会话（每条目唯一；从当前项目已有会话选择）」下拉框。
               * 取证结论：它写的是 config.session.sessionId（projects/<id>.json 里的配置文本），
               * 而真正的绑定会话是 runtime.sessionId（runtime.json），只能经 /project/start→startEntry 建立/解绑；
               * /project/save 只写 config 文件，绝不改 runtime.sessionId，所以该下拉框是历史残留的死配置 + 误导 UI
               * （回显值与「当前绑定」各读各的，且违反 v0.4.19t「已绑定不显示绑定选择器」）。
               * 绑定/换绑/解绑已由初始页「绑定当前会话」、UnboundSessionPicker、⚡自动新建会话换绑、
               * 手动解绑、tp_start/tp_unbind/tp_rotate 完整覆盖，删除不削弱任何能力。
               * 后端 engine.listSessions()/sessionOptions 仍有别的消费者（活跃对话计数、协同对端会话下拉、
               * UnboundSessionPicker、tp_sessions），一律保留。 */
            h(Hint, { label: `运行状态：${runStatus}（本会话已用 ${runtime.sessionRound ?? 0} 轮）`, text: '开始 / 暂停 / 继续 / 停止 在中间栏「项目总管」顶部操作条；会话绑定在下方「会话绑定」组管理与换绑。' }),
            /* v0.4.36：原独立成行的「自动轮换会话说明 / 孤儿会话自动换绑说明」已移到勾选框后的「?」，
             * 不再单独占一行；说明文字与 title 前缀合并不丢。 */
            h('div', { className: 'tp-row' },
              h(Field, { label: '冷却 ms', type: 'number', min: 1, max: 86400000, tip: '两次派发之间的最小间隔（毫秒）。太小会连着灌指令，太大会拖慢推进；默认 3000（3 秒）', value: draft.dispatch?.cooldownMs ?? 3000, onChange: v => patchDraft('dispatch.cooldownMs', Number(v) || 3000) }),
              h(Field, { label: '空轮上限', type: 'number', min: 1, max: 100, tip: '连续多少轮「派发后没有任何新进展」就转人工。默认 3；识别假推进，防止空转烧钱', value: draft.dispatch?.emptyRoundLimit ?? 3, onChange: v => patchDraft('dispatch.emptyRoundLimit', Number(v) || 3) }),
              h(Field, { label: '跷跷板轮数', type: 'number', min: 1, max: 100, tip: '同一件事连续多少轮结论反复摇摆（A→B→A）就判卡住并转人工。默认 3；填 1 = 同一条建议第一次出现就转人工', value: draft.dispatch?.stuckLimit ?? 3, onChange: v => patchDraft('dispatch.stuckLimit', String(v).trim() === '' ? 3 : Math.min(100, Math.max(1, Math.round(Number(v) || 0)))) }),
              h(Field, { label: '静默停摆（分钟）', type: 'number', min: 1, max: 1440, tip: '进度文档多久没有新增内容就发静默停摆告警（不切断任务链）。默认 20 分钟', value: draft.dispatch?.silentStallMin ?? 20, onChange: v => patchDraft('dispatch.silentStallMin', Number(v) || 20) }),
              /* v0.4.19q：人工等待自动暂停（明确只需人工后，人工 N 轮未介入 → 自动暂停省预算） */
              h(Field, { label: '人工暂停（轮）', type: 'number', min: 0, max: 100, tip: '等待人工时，暂停多少轮后再提醒一次（0 = 不重复提醒）', value: draft.dispatch?.humanPauseAfterRounds ?? 3, onChange: v => patchDraft('dispatch.humanPauseAfterRounds', Math.max(0, Math.round(Number(v) || 0))) }),
              h(Field, { label: '每 tick 派发预算', type: 'number', min: 1, max: 50, tip: '每次轮询最多派发几条任务，防止一次把所有任务同时灌下去。默认 2', value: draft.dispatch?.maxDispatchPerTick ?? 2, onChange: v => patchDraft('dispatch.maxDispatchPerTick', Number(v) || 2) }),
              h(Field, { label: '最大轮次', type: 'number', min: 1, max: 100000, tip: '单个任务最多自动派发多少轮，到上限自动暂停等人工；到上限的那一轮写了 DONE 时，会再派一轮让它核对。默认 100；调大可跑更久，但要注意费用', value: draft.dispatch?.maxRoundsPerTask ?? 100, onChange: v => patchDraft('dispatch.maxRoundsPerTask', Number(v) || 100) })),
            h('div', { className: 'tp-row' },
              h(Field, { label: 'DONE 后的确定性验证命令（可选）', tip: '任务声明完成后自动执行的验证命令（如 pytest -q）。验证不通过则判定完成无效并转人工；留空跳过验证', value: draft.dispatch?.verifyCommand || '', onChange: v => patchDraft('dispatch.verifyCommand', v), placeholder: '例如：pytest -q（留空跳过）' }),
              /* v0.4.93（T-09）：验证命令超时。此前写死 10 分钟，跑大型测试的项目会被误判超时。
               * 范围与后端 config.js 的 dispatch.verifyTimeoutSec 一致（30~3600，上限来自 NUMERIC_ENTRY_MAX）。 */
              h(Field, { label: '验证超时（秒）', type: 'number', min: 30, max: 3600, tip: '完成验证命令最多跑多久，超时即判定验证不通过。30–3600，默认 600（10 分钟）；大型测试项目可调大，轻量项目可调小', value: draft.dispatch?.verifyTimeoutSec ?? 600, onChange: v => patchDraft('dispatch.verifyTimeoutSec', Number(v) || 600) }))),

          /* ---------- 操作（v0.4.29：页内「保存配置」按钮已上移到顶部操作条） ----------
           * 这里只保留 needsRebind 提示，并把提示里的「再点一次保存配置」变成一个可点的按钮，
           * 直接调用上移后的保存动作（通过 props.saveConfig）。 */
          needsRebind ? h('p', { className: 'tp-warn' },
            h('span', null, '⚠ 固定指令/文档已变更，needsRebind=true：引擎已停止派发。'),
            h('button', {
              className: 'tp-btn', 'data-primary': true, disabled: busy,
              onClick: () => { const fn = props.saveConfig; if (fn) fn() },
            }, '点此重建前缀（接受一次缓存 miss）')) : null,

          /* ---------- v0.4.3 会话绑定 ---------- */
          h('div', { className: 'tp-group', 'data-group': 'session' },
            h('div', { className: 'tp-row' },
              h('span', { className: 'tp-title' }, '会话绑定'),
              h('span', { className: 'tp-spacer' }),
              h('span', { className: 'tp-muted' },
                `历史对话 ${(sessionInfo?.entrySessions?.sessionHistory || []).length} 个`
                + (sessionInfo?.entrySessions?.disposedSessions?.length
                  ? `，已清理 ${sessionInfo.entrySessions.disposedSessions.length} 个` : ''))),
            h('div', { className: 'tp-kv' },
              h('span', null, '当前绑定'),
              h('span', null,
                runtime.sessionId
                  ? `${runtime.sessionId.slice(-12)}…（${active?.hostStatus || 'not-live'}，会话轮次 ${runtime.sessionRound ?? 0}）`
                  : '（未绑定）'),
              h('span', null, '绑定方式'),
              h('span', null, '新建界面对话（Ctrl+N）后在此选择绑定；绑定只建立归属，点顶部「开始」才会派发首轮。')),
            /* v0.4.28（用户第 8 轮反馈②）：「⚡ 自动新建会话换绑」按钮已移到「会话与日志」页，
             * 与「手动解绑」放一起；这里只保留语义说明。 */
            h(Hint, { text: '插件不会创建无头会话。「⚡ 自动新建会话换绑」按钮在「会话与日志」页，由宿主新建 GUI 可见对话（等价 Ctrl+N）并立即换绑；也可用 tp_rotate 换绑到手工 Ctrl+N 建好的对话。', label: '说明' }),
            /* v0.4.34（用户第 19 轮反馈）：轮次阈值已合并到「派发与会话」组（辅助页）——
             * 原来这里并排的两个阈值框（rotateEveryRounds / maxSessionRounds）语义重复、
             * 还与勾选框分居两页。现在只剩辅助页一个「每 N 轮新建会话」。 */
            /* v0.4.19t（用户指令③）：能打开本任务配置页 = 已绑定；已绑定时不再显示
             * 「绑定到当前任务」选择器（避免误导，也避免把 1:1 归属抢到别的会话）。
             * 想换会话必须先在上层 boundView/remoteView 点「手动解绑」回到初始页。 */
            boundToSession
              ? h('span', { className: 'tp-muted' }, '任务已绑定本会话；如需更换，请先在任务页点「手动解绑」。')
              : ((sessionInfo?.unboundSessions || []).length > 0
                ? h(UnboundSessionPicker, {
                    sessions: sessionInfo.unboundSessions,
                    busy,
                    onBind: (sessionId) => run(
                      () => api('/project/start', { id: selected, sessionId, confirm: 'CACHE-MISS' }),
                      r => r.ok ? `已绑定 ${String(sessionId).slice(-12)}… 并派发首轮（${r.action || 'injected'}）` : `未绑定：${r.reason}`),
                  })
                : h(Hint, { text: '当前没有未绑定的活跃对话。新建对话（Ctrl+N）后点「刷新」出现。', label: '说明' })),
            (sessionInfo?.entrySessions?.sessionHistory || []).length > 0
              ? h(HistorySessionList, { history: sessionInfo.entrySessions.sessionHistory, disposed: sessionInfo.entrySessions.disposedSessions || [] })
              : null,
            h('div', { className: 'tp-row' },
              h('button', {
                className: 'tp-btn', disabled: busy,
                onClick: () => run(async () => {
                  const info = await api('/project/sessions', { id: selected }); setSessionInfo(info); return info
                }, '已刷新会话清单'),
              }, '刷新'),
              h('button', {
                className: 'tp-btn', 'data-danger': true, disabled: busy || !(sessionInfo?.entrySessions?.sessionHistory || []).length,
                onClick: () => run(async () => {
                  const preview = await api('/project/sessions/cleanup', { id: selected, dry: true })
                  setCleanupPreview(preview); return preview
                }, (preview) => {
                  const results = preview?.results || []
                  const list = results.filter(x => x.wouldDispose)
                  const held = results.filter(x => x.skipped && x.reason !== '已清理过')
                  const heldText = held.length
                    ? `；另有 ${held.length} 个已跳过（${[...new Set(held.map(x => x.reason))].join('、')}）`
                    : ''
                  return (list.length ? `可清理 ${list.length} 个旧会话，请核对后确认` : '没有可清理的旧会话（界面建的旧对话请手动关闭）') + heldText
                }),
              }, '清理旧会话（预览）'),
              cleanupPreview && (cleanupPreview.results || []).some(x => x.wouldDispose)
                ? h('button', {
                    className: 'tp-btn', 'data-danger': true, disabled: busy,
                    onClick: () => run(
                      () => api('/project/sessions/cleanup', { id: selected, dry: false }),
                      r => `已自动 dispose ${(r.disposed || []).length} 个旧会话；`
                        + (r.manualClose?.length
                          ? `另有 ${r.manualClose.length} 个界面对话需手动关闭：${r.manualClose.map(s => String(s).slice(-12)).join('、')}…`
                          : '无需手动处理')
                        + `。当前绑定 ${String(r.kept || '').slice(-12)}… 不受影响`),
                  }, '确认清理')
                : null),
            h(Hint, { text: '清理范围：仅本任务轮换产生的旧会话（优先自动 dispose 插件自建的；界面手动建的对话无法自动关闭，请手动删除）。当前绑定会话、其他任务与未绑定对话绝不会被触碰。', label: '说明' })),

          /* ---------- 状态宫格（v0.4.25 恢复，全插件**仅此一处**）----------
           * 用户第 5 轮反馈③：「删状态宫格只是因为有两个重复的状态宫格，删一个就可以，
           * 现在两个都没有了」。v0.4.23 我把配置卡片头部 + 本组两处宫格全删了，过头了。
           *
           * v0.4.26（用户第 6 轮反馈②③）：宫格从 Panel 尾部**上移**到 PilotDesk 顶部
           * （原 statusStrip 状态条位置），并且状态条整条删除——用户确认两者内容重复，
           * 「保留状态宫格，删除状态条」。宫格现在全插件**仅此一处**，位于页面最上方。 */
          /* 状态宫格已移至 PilotDesk 顶部（见 statGrid），Panel 不再重复渲染。 */
          h('details', { className: 'tp-group', style: { marginTop: 8 } },
            h('summary', { style: { cursor: 'pointer', fontSize: 11.5, color: 'var(--dsw-alias-label-tertiary)' },
              title: '技术信息：前缀指纹、日志路径、并行协助项、上次错误——排查时看，平时折叠' },
              '技术信息（排查用）'),
            h('div', { className: 'tp-kv', style: { marginTop: 6 } },
              h('span', null, '前缀指纹'), h('span', { style: { fontFamily: 'var(--dsw-font-mono,monospace)', fontSize: 11 } }, active?.prefixFingerprint || '（未绑定）'),
              h('span', null, '下一步建议'), h('span', null, runtime.nextSuggestion || '（无）'),
              h('span', null, '并行协助项'), h('span', null, (runtime.parallelAssistItems || []).map(x => x.topic).join(' | ') || '（无）'),
              h('span', null, 'lastError'), h('span', { style: runtime.lastError ? { color: 'var(--dsw-alias-label-danger)' } : undefined }, runtime.lastError || '（无）'),
              h('span', null, '日志'), h('span', { style: { fontFamily: 'var(--dsw-font-mono,monospace)', fontSize: 11, wordBreak: 'break-all' } }, active?.logFile || '—'))),
        ) : h('div', { className: 'tp-card' }, h('span', { className: 'tp-muted' },
          sessionScope ? '本条目配置加载中，或该条目尚未配置（在上方绑定视图选择任务后自动加载）。' : '新增或选择一个项目条目后，这里会切换成该条目的完整配置。')),
      )
    }

    /**
     * 模型桥接面板：把 DSH 的模型能力暴露成 OpenAI 兼容端点给 bili 的 externalSummary 用。
     * 全局配置（不进固定指令 → 不触发 CACHE-MISS）；本面板读 /bridge/status、写 /bridge/config。
     */
    function BridgePanel() {
      const [state, setState] = useState(null)
      const [draft, setDraft] = useState(null)
      const [busy, setBusy] = useState(false)
      const [tip, setTip] = useState('')
      const [test, setTest] = useState('')
      const [origin, setOrigin] = useState('')
      const [providers, setProviders] = useState([])
      useEffect(() => {
        try { setOrigin(window.location.origin || 'http://127.0.0.1:58220') } catch { setOrigin('http://127.0.0.1:58220') }
        // 自取模型目录（本组件是独立组件，作用域里没有 PilotDesk 的 data）。
        api('/models', {}).then(m => setProviders((m && m.providers) || [])).catch(() => {})
      }, [])
      const load = useCallback(async () => {
        try {
          // 带上当前 origin：后端会据此自愈 bili 配置里的 tpbridge.baseUrl（端口随重启变化）。
          const s = await api('/bridge/status', { origin: (typeof window !== 'undefined' && window.location && window.location.origin) || '' })
          setState(s)
          /* v0.4.126：bili 压缩链路体检。injectTool/injectNudge 关掉时 nudge 永不注入，
           * 长会话不压缩直到上游溢出，而且日志看起来一切正常——必须显式提示。 */
          const bh = s && s.biliHealth
          if (bh && Array.isArray(bh.warnings) && bh.warnings.length) setTip('bili 压缩链路异常：' + bh.warnings[0])
          else if (s && s.biliSync && s.biliSync.changed) setTip('已自动同步 bili 桥接地址为当前端口：' + s.biliSync.baseUrl)
          setDraft({
            enabled: s.enabled === true,
            provider: s.provider || '',
            model: s.model || '',
            timeoutMs: s.timeoutMs || 90000,
            temperature: s.temperature == null ? 0 : s.temperature,
          })
        } catch (e) { setTip(String(e && e.message || e)) }
      }, [])
      useEffect(() => { load() }, [load])
      const patch = (k, v) => setDraft(d => ({ ...d, [k]: v }))
      const save = async () => {
        setBusy(true); setTip('')
        try {
          const r = await api('/bridge/config', { action: 'set', patch: draft })
          setTip(r && r.ok ? '已保存。' : String((r && r.error) || '保存失败'))
          await load()
        } catch (e) { setTip(String(e && e.message || e)) }
        finally { setBusy(false) }
      }
      const probe = async () => {
        setBusy(true); setTest('')
        try {
          const url = origin + ((state && state.path) || '/api/dsh-task-pilot/bridge/v1/chat/completions')
          const r = await fetch(url, {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              model: (draft && draft.model) || '',
              messages: [{ role: 'user', content: '只回复两个字：可用' }],
              temperature: 0,
            }),
          })
          const j = await r.json().catch(() => ({}))
          const content = j && j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content
          setTest(r.ok && content ? '✓ 桥接可用，模型回复：' + content : '✗ HTTP ' + r.status + ' ' + String((j && j.error && j.error.message) || ''))
        } catch (e) { setTest('✗ 请求失败：' + String(e && e.message || e)) }
        finally { setBusy(false) }
      }
      const fullUrl = origin + ((state && state.path) || '/api/dsh-task-pilot/bridge/v1/chat/completions')
      // bili 用具名 provider 引用摘要目标；api=openai 时 baseUrl 自动补 /chat/completions，
      // 所以 baseUrl 只到 /v1 这一层（去掉末尾的 /chat/completions）。
      const biliBase = fullUrl.replace(/\/chat\/completions$/, '')
      const biliSnippet = JSON.stringify({
        providers: {
          tpbridge: {
            baseUrl: biliBase,
            api: 'openai',
            // bili 配方要求恰好一个「已配置」的凭据；复用它自带的 primary（桥接不校验，收到也忽略）。
            credentialRef: 'primary',
            models: { [(draft && draft.model) || 'MODEL_ID']: { contextWindow: 960000 } },
          },
        },
        compress: { externalSummary: { enabled: true, targets: ['tpbridge/' + ((draft && draft.model) || 'MODEL_ID')] } },
      }, null, 2)
      const copyBili = () => {
        try {
          navigator.clipboard.writeText(biliSnippet).then(
            () => setTip('bili 配置片段已复制到剪贴板。'),
            () => setTip('复制失败，请手动选中下面文本框复制。'),
          )
        } catch { setTip('复制失败，请手动选中下面文本框复制。') }
      }
      return h('div', { className: 'tpdesk-panel', style: { marginTop: 10 } },
        h('h3', { className: 'tpdesk-panel-title' }, '通用模型桥接（OpenAI 兼容端点）',
          h(Tip, { text: '把 DSH 的模型能力暴露成一个 OpenAI 兼容的本地 HTTP 端点——这是通用模块，任何支持 OpenAI baseUrl 的工具都能接（bili 摘要、其它 agent、脚本等）。端点固定随 DSH web 端口，选好 provider/model 后下游只需填这个地址；换模型在下面重选即可，下游不用改。凭据与账号池由 DSH 负责，桥接不碰 token。配置是全局的，不进固定指令、不触发缓存失效。' })),
        !draft ? h('p', { className: 'tp-muted' }, '加载中…') : h('div', { className: 'tpdesk-stack' },
          h('div', { className: 'tp-row', style: { alignItems: 'center', gap: 10, marginBottom: 8 } },
            h(Check, { label: '启用桥接', checked: draft.enabled, onChange: v => patch('enabled', v) })),
          h(ModelSelect, {
            label: '桥接模型', provider: draft.provider, model: draft.model, providers,
            onChange: (p, m) => setDraft(d => ({ ...d, provider: p, model: m })),
            hint: '选一个便宜/免费且稳定的模型做压缩摘要。workbuddy/hy4flash-free 每日有免费额度、960K 窗口，是首选。',
          }),
          h(Field, { label: '超时（毫秒）', type: 'number', min: 1000, max: 600000, value: draft.timeoutMs,
            onChange: v => patch('timeoutMs', v === '' ? 90000 : Number(v)),
            tip: '摘要请求较长，默认 90 秒；比 bili 的 targetTimeoutMs 略大即可。' }),
          h('div', { className: 'tp-row', style: { gap: 8, marginTop: 6 } },
            h('button', { className: 'tp-btn', 'data-primary': 'true', disabled: busy, onClick: save }, busy ? '处理中…' : '保存桥接配置'),
            h('button', { className: 'tp-btn', disabled: busy || !draft.enabled, onClick: probe }, '测试桥接')),
          tip ? h('p', { className: 'tp-muted', style: { marginTop: 6, wordBreak: 'break-all' } }, tip) : null,
          test ? h('p', { className: 'tp-muted', style: { marginTop: 6, wordBreak: 'break-all' } }, test) : null,
          h('div', { className: 'tp-group', style: { marginTop: 12 } },
            h('h4', { className: 'tp-muted' }, '接入信息（通用 OpenAI 端点）'),
            h('p', { className: 'tp-muted', style: { fontSize: 12, wordBreak: 'break-all' } }, '端点（完整 URL）：', fullUrl),
            h('p', { className: 'tp-muted', style: { fontSize: 12, lineHeight: 1.6 } },
              '把下面片段合并进 ~/.config/billion-context/billion-context.json 的顶层（只并入 providers 和 compress.externalSummary，保留其余配置）。bili 要求配方带一个凭据，这里复用了它自带的 primary（桥接不校验、收到也忽略）。部署前先用「测试桥接」确认端点通，然后重启 bili / DSH 生效。'),
            h('button', { className: 'tp-btn', style: { marginBottom: 6 }, onClick: copyBili }, '复制 bili 配置片段'),
            h('textarea', {
              readOnly: true, className: 'tp-input', value: biliSnippet,
              style: { width: '100%', minHeight: 190, fontFamily: 'var(--dsw-font-mono)', fontSize: 11, resize: 'vertical' },
              title: '合并进 billion-context.json 的 bili 配置片段',
            }))))
    }

    /**
     * v0.4.6 P6：中间栏「项目总管」标签页（conversation.view slot）。
     * v0.4.10 会话中心化重做（用户裁定：一个总管绑定一个会话）：
     *  - 本会话已绑定条目 → 只显示这一条：瘦身状态条 + 操作 + 完整配置（内嵌 Panel）；
     *  - 未绑定 → 条目选择器，一键「绑定当前会话到此任务」（此处才需要看到全部条目）；
     *  - 无会话上下文 → 只读监控列表。
     * 不再有双列大卡片 / 大号条目控件 / 全量条目列表。
     */
    function PilotDesk(props) {
      const sessionId = String((props && props.sessionId) || '')
      const [data, setData] = useState(null)
      const [err, setErr] = useState('')
      /* v0.4.118：派发失败的「中文说明 + 操作指引」单独存，成功派发或下次点击即清空。 */
      const [dispatchFail, setDispatchFail] = useState(null)
      const [msg, setMsg] = useState('')
      const [busy, setBusy] = useState(false)
      const [pick, setPick] = useState('')
      /* v0.4.19z-6：侧栏运行日志（代答 / 纠偏 / 阻塞点）状态与加载器 */
      const [logRows, setLogRows] = useState(null)
      /* v0.4.47：记录当前拉过日志的条目 id，供 5 秒静默轮询依赖（此前 viewLog 引用 setLogId 但未声明）。 */
      const [logId, setLogId] = useState('')
      const [logBusy, setLogBusy] = useState(false)
      // v0.4.19z-7：下拉筛选类别，'' = 全部
      const [logKind, setLogKind] = useState('')
      // v0.4.19z-8：代答行展开状态（key=callId，默认收起）
      const [openGate, setOpenGate] = useState({})
      const toggleGate = (cid) => setOpenGate(m => ({ ...m, [cid]: !m[cid] }))
      /* v0.4.95（需求②）：监督模型 token 汇总 state——usageSummary（T-87 起是各模型全周期）
       * 与 usageTotals（全周期累计）分开存，logPanel 分两块渲染。 */
      const [logUsage, setLogUsage] = useState(null)
      const [logTotals, setLogTotals] = useState(null)
      /* v0.4.93（T-61）：批准表的「正在提交」标记（fp 前 12 位）；批准表摘要本身取自
       * data.gateApprovals（load() 的 /state 已带回），不另存一份，避免两处状态打架。 */
      const [approveBusyFp, setApproveBusyFp] = useState('')
      /* docs/19 T-81：点状态宫格「人工待办」格弹出的清单——open 控制显隐，
       * busyKey 记住正在提交的行（防连点），result 存每行的失败原因。 */
      const [humanTodoOpen, setHumanTodoOpen] = useState(false)
      const [humanTodoBusyKey, setHumanTodoBusyKey] = useState('')
      const [humanTodoResult, setHumanTodoResult] = useState({})
      /* v0.4.132（用户反馈「点『已处理，继续』没反应」）：说明改成弹窗内联输入框。
       * 旧实现走 window.prompt——桌面端（Electron）里 prompt 不可用：要么不是函数、
       * 要么调用就抛异常/挂住。异常发生在 resolveTodo 的 try 之外，按钮于是变成
       * 「点了完全没反应」：不提交、不报错、日志里也没有任何请求记录。
       * 现在说明由本状态持有，action 一律走 try/catch，任何异常都显示在那一行。 */
      const [humanTodoNotes, setHumanTodoNotes] = useState({})
      /* v0.4.141（017「只剩看日志」）：弹窗里挂逐条清单要用的状态与加载器。以前侧栏只有「整项等待」的
       * 继续/清除，积压的逐条事项只能去任务卡片的「待人工 N 项」处理，而会话侧栏里根本没有那个面板。
       * 一个对象存全部字段：data 清单 / busyKey 正在提交的行 / decide 裁决卡 / sel 勾选 / batchBusy / note 说明。 */
      const [humanItem, setHumanItem] = useState({ data: null, busyKey: '', decide: null, sel: {}, batchBusy: false, note: '' })
      const patchItem = (k) => (v) => setHumanItem((m) => ({ ...m, [k]: typeof v === 'function' ? v(m[k]) : v }))
      const loadHumanItems = useCallback(async (id) => {
        if (!id) { setHumanItem((m) => ({ ...m, data: null, decide: null, sel: {}, note: '' })); return }
        /* v0.4.143（017「裁决点了没反应」）：以前每次加载都把裁决卡/勾选/说明清空，于是
         * 「点了裁决 → 选项刚分析出来 → 任何一次 reload（已处理/批量/切页）就把卡冲掉」。
         * 现在只丢「已经不在清单里」的项：还在的保留，选项和勾选继续有效。 */
        const merge = (data) => setHumanItem((m) => {
          const keys = new Set([...(data.blocks || []), ...(data.requests || [])]
            .map((x) => String((x && x.key) || '')).filter(Boolean))
          const decide = m.decide && m.decide.blockKey && keys.has(String(m.decide.blockKey)) ? m.decide : null
          const sel = {}
          for (const k of Object.keys(m.sel || {})) if (m.sel[k] && keys.has(k)) sel[k] = true
          return { ...m, data, decide, sel }
        })
        try {
          const r = await api('/project/human-items', { id })
          const okData = r && r.ok !== false ? r : null
          merge({ blocks: [], requests: [], total: 0, ...(okData || {}), entryId: id, error: okData ? '' : String((r && (r.error || r.reason)) || '清单读取失败') })
        } catch (e) {
          merge({ entryId: id, blocks: [], requests: [], total: 0, error: String((e && e.message) || e) })
        }
      }, [])
      const openHumanTodo = (id) => {
        setHumanTodoResult({})
        setHumanTodoNotes({})
        setHumanTodoOpen(true)
        loadHumanItems(id)
      }
      const viewLog = async (id, silent = false) => {
        if (!silent) { setLogBusy(true); setLogId(id) }
        try {
          const resp = await api('/project/log', { id, filter: LOG_KINDS.join(',') })
          setLogRows((resp && resp.rows) || [])
          setLogUsage((resp && resp.usageSummary) || [])
          setLogTotals((resp && resp.usageTotals) || null)
          setLogId(id)
        } catch (e) { if (!silent) { setLogRows([]); setErr(String(e && e.message || e)) } }
        finally { if (!silent) setLogBusy(false) }
      }

      const load = useCallback(async () => {
        try {
          let d = await api('/state', { sessionId })
          const entries = (d.list && d.list.entries) || []
          const bound = sessionId ? entries.find(e => e.sessionId === sessionId) : null
          // 会话中心化：绑定条目的完整状态（runtime/documents）必须与它对应
          if (bound && d.active && d.active.entryId !== bound.id) {
            d = await api('/state', { id: bound.id, sessionId })
          }
          setData(d)
          setErr('')
        } catch (e) { setErr(e.message) }
      }, [sessionId])
      useEffect(() => { load() }, [load])
      /* v0.4.47（用户反馈「运行日志都没有更新」）：日志面板打开期间每 5 秒静默刷新，
       * 让新发生的审批/暂停/异常记录自动出现，不必手动点「重新加载」。 */
      useEffect(() => {
        if (!logId) return undefined
        const timer = setInterval(() => { viewLog(logId, true).catch(() => {}) }, 5000)
        return () => clearInterval(timer)
      }, [logId])

      /* v0.4.27（用户第 7 轮反馈⑤）：多页签布局（对标主理鱼插件的「总览/判定/触发/设置」）。
       * 默认页 = 总览；切换纯前端 state，不重发请求。已绑定任务时才显示页签；
       * 未绑定的初始页（选任务/新建任务）保持单页。 */
      /* v0.4.28（用户第 8 轮反馈①②③）：
       *  - 「运行」页签取消——topBar 运行操作条常驻在状态宫格下方（页签外），打开即见、直接点。
       *  - 「总览」改名「会话与日志」——该页内容 = 任务要点 + 解绑 + 自动新建会话换绑 + 运行日志。
       *  - 「设置」改名「辅助」。 */
      const DESK_TABS = [
        ['overview', '📋 会话与日志'],
        ['rounds', '🔁 每轮'],
        ['task', '⚙ 任务'],
        ['settings', '🔧 辅助'],
      ]
      const [deskTab, setDeskTab] = useState('overview')

      const act = async (fn, okText) => {
        setBusy(true); setMsg(''); setErr('')
        try {
          const r = await fn()
          setMsg(typeof okText === 'function' ? okText(r) : (okText || '完成'))
          await load()
        } catch (e) { setErr(e.message) }
        finally { setBusy(false) }
      }

      /* v0.4.118：「派发下一步」专用处理——失败时不再只丢给顶部 errBanner 显示英文 reason，
       * 而是按类型显示中文说明 + 操作指引；needsRebind 附一键重建按钮。api() 在失败时
       * 把返回体挂在 e.result 上，这里优先读它（含 reason），兼容直接传字符串。 */
      const dispatchNext = async (id) => {
        setBusy(true); setMsg(''); setErr(''); setDispatchFail(null)
        try {
          const r = await api('/project/dispatch', { id })
          await load()
          /* 返回响应体给按钮的 okText 设置成功/只记录文案（act 在处理函数返回后统一 setMsg）；
           * 失败时不向上抛，由 catch 落分类横幅，okText 收到 undefined 只清空文案。 */
          return r
        } catch (e) {
          setErr(e.message)
          setDispatchFail(dispatchFailure(e.result || e.message))
        } finally { setBusy(false) }
      }
      const rebuildAndDispatch = async () => {
        const fn = saveConfigRef.current
        if (!fn) return
        setDispatchFail(null)
        try { await fn(); await load(); setMsg('前缀已重建，现在可再点「派发下一步」。') }
        catch (e) { setErr(e.message) }
      }

      /* docs/19 T-81：人工待办清单的三个动作 + 统一提交入口。
       * 「已处理，继续」带说明（弹窗内联输入框，可留空），「只清除」不带说明；
       * 两者都打 /project/human-todo/resolve，成功后重拉状态，失败原因留在这一行。
       * v0.4.132：整个动作包一层 try/catch——任何同步异常（旧实现在这里调
       * window.prompt）都要显示在那一行，不能再变成「点了没反应」。 */
      const resolveTodo = async (row, action, note) => {
        const id = String(row.id || '')
        setHumanTodoBusyKey(id)
        setHumanTodoResult((m) => ({ ...m, [id]: '' }))
        try {
          const body = note == null ? { id, action } : { id, action, note }
          const r = await api('/project/human-todo/resolve', body)
          if (!r || r.ok === false) throw new Error((r && (r.reason || r.error)) || '提交失败')
          /* 成功也要有回执：这一项「继续」只是解除等待并恢复派发，
           * 挡在「待人工 N 项」里的逐条事项不会因此消失，得说清楚。 */
          const left = Number(row.moreItems) || 0
          setHumanTodoResult((m) => ({
            ...m,
            [id]: {
              ok: true,
              text: action === 'continue'
                ? `已继续：解除等待并恢复派发${r.resumed ? '' : '（派发未启动，看运行日志）'}。`
                  + (left > 0 ? `还有 ${left} 条事项在「待人工 ${left} 项」里，要逐条点「已处理」或「裁决」。` : '')
                : '已清除等待（不派发）。',
            },
          }))
          await load()
        } catch (e) {
          setHumanTodoResult((m) => ({ ...m, [id]: { ok: false, text: String((e && e.message) || e) } }))
        } finally { setHumanTodoBusyKey('') }
      }
      const continueTodo = (row) => {
        const id = String(row.id || '')
        const note = String((humanTodoNotes && humanTodoNotes[id]) || '').slice(0, 300)
        return resolveTodo(row, 'continue', note)
      }
      const clearTodo = (row) => resolveTodo(row, 'clear')
      const logTodo = (row) => {
        setDeskTab('overview')
        setLogKind('human_request')
        viewLog(String(row.id || ''))
        setHumanTodoOpen(false)
      }

      const list = (data && data.list && data.list.entries) || []
      const boundHere = sessionId ? list.find(e => e.sessionId === sessionId) : null
      const active = (data && data.active) || null
      const rt = (active && active.runtime) || {}
      // v0.4.19i（用户指正）：绑定归属 = 条目只有一个会话；「换绑到独立 GUI 会话」后旧会话脱绑是设计行为，
      // 数据层 1:1 无冲突。界面不应按「当前会话是否绑定」判绑定（那会把「绑在别的会话」误显示成「未绑定」，
      // 并冒出会把绑定抢回管理对话的按钮、让顶栏 id 为空）。统一按「当前选中条目」判定。
      const selectedId = String((data && data.selectedId) || (active && active.entryId) || (boundHere && boundHere.id) || '')
      const activeEntry = list.find(e => e.id === selectedId) || (active && active.entryId === selectedId ? active : null) || boundHere
      const activeSessionId = String((activeEntry && activeEntry.sessionId) || (rt && rt.sessionId) || '')
      /* v0.4.141（017「只剩看日志」）：弹窗里挂逐条清单（裁决 / 已处理 / 勾选批量），动作与任务管理页共用
       * humanItemActions。清单只认当前这个任务：entryId 对不上就不显示（T-85，不拿别的任务的待办充数），
       * 弹窗开着时换了任务就重新拉新任务的。 */
      const humanPanelData = humanItem.data && humanItem.data.entryId === selectedId ? humanItem.data : null
      useEffect(() => {
        if (humanTodoOpen && selectedId && humanItem.data && !humanPanelData) loadHumanItems(selectedId)
      }, [humanTodoOpen, selectedId, humanItem.data, humanPanelData, loadHumanItems])
      const humanActs = humanItemActions({
        id: () => selectedId, decide: () => humanItem.decide, note: () => humanItem.note,
        setBusy: patchItem('busyKey'), setDecide: patchItem('decide'), setSel: patchItem('sel'),
        setBatchBusy: patchItem('batchBusy'), setNote: patchItem('note'),
        reload: async () => { await loadHumanItems(selectedId); await load() },
        report: (isOk, text) => setHumanTodoResult((m) => ({ ...m, [selectedId]: { ok: isOk, text } })),
      })
      const humanPanel = humanPanelData
        ? humanItemsPanel(selectedId, humanPanelData, humanItem.decide, {
            busyKey: humanItem.busyKey, onDecide: humanActs.decide, onApply: humanActs.apply, onResolve: humanActs.resolve,
            onDismiss: (it) => humanActs.dismiss([String((it && it.key) || '')]), onDismissAll: () => humanActs.dismiss([]), onRestore: (keys) => humanActs.restore(keys),
            sel: humanItem.sel, onToggleSel: humanActs.toggleSel, onSelectAll: humanActs.selectAll,
            onResolveBatch: humanActs.resolveBatch, batchBusy: humanItem.batchBusy,
            note: humanItem.note, onNote: patchItem('note'),
          })
        : null
      // v0.4.19t（用户指令②/③）：未绑定本会话的标签页一律显示「可选任务 + 新建任务」初始页。
      // 旧实现只要全局 active 指向别的会话就显示 remoteView（只读管理视图），把初始页盖掉了——
      // 这正是「初始页看不到」的根因。现在 remoteView 只在人工从任务管理页显式选中该任务时生效。
      const explicitSelection = Boolean((data && data.requestedId) || (data && data.selectedId && boundHere === null && data.forceDetail))
      const boundElsewhere = Boolean(!boundHere && activeSessionId && sessionId && activeSessionId !== sessionId && explicitSelection)
      const phase = rt.phase || (activeEntry && activeEntry.phase) || (boundHere && boundHere.phase) || 'idle'
      // v0.4.12：运行开关四态（stopped/running/paused），与 phase 独立。
      const runStatus = String(rt.runStatus || (activeEntry && activeEntry.runStatus) || (boundHere && boundHere.runStatus) || 'stopped')
      /* v0.4.35：全局影子模式 UI 已删除，globalDry 变量不再需要（后端 dryRun 闸门仍保留）。 */
      const collab = (active && active.collab) || null
      const badgeOn = (p) => ((p === 'running' || p === 'execution_injected') ? 'run'
        : ((p === 'idle' || p === 'done') ? 'none' : 'wait'))
      const docs = (active && active.documents) || (activeEntry && activeEntry.documents) || (boundHere && boundHere.documents) || {}
      const fileName = (p) => (p ? String(p).split(/[\\/]/).pop() : '—')
      // v0.4.19（用户需求2/3）：本条目的「排队任务」快照（只读，由 /state 的 queue 提供）。
      const queueId = (activeEntry && activeEntry.id) || (boundHere && boundHere.id) || ''
      const queueInfo = (data && data.queue && queueId)
        ? (data.queue.find(q => q.id === queueId) || null) : null
      const queueHeld = Boolean(queueInfo && queueInfo.held)

      const head = h('div', { className: 'tpdesk-head' },
        h('h2', { className: 'tpdesk-title' }, '项目总管'),
        h('span', { className: 'tpdesk-sub' }, '一个会话 · 一个任务'),
        h('span', { className: 'tpdesk-spacer' }),
        /* v0.4.20（用户指令⑤）：功能说明 / 使用说明悬停卡，常驻只占一个「?」 */
        h('span', { className: 'tpdesk-help', tabIndex: 0, title: '悬停查看功能说明与使用说明' }, '?',
          h('div', { className: 'tpdesk-help-body' },
            h('b', null, '项目总管 · 功能说明'),
            h('div', null, '· 一个会话绑定一个任务：插件按进度文档「下一步建议」逐轮注入固定指令，您只需在进度文档末尾追加进展。'),
            h('div', null, '· 开始 / 暂停 / 继续 / 停止：控制任务链的运行与冻结。「暂停」只冻结后续派发，正在跑的那一轮跑完前继续代答、跑完后交还 DSH，轮末纠偏/计划校准照常。'),
            h('div', null, '· 权限代答：沙箱内常规操作由规则白名单直接放行；疑似危险与脚本执行交分析模型复审，拿不准转人工。'),
            h('div', null, '· 纠偏：分析模型按设定轮次判断任务是否偏离，结论只作建议随下一轮派发。'),
            h('div', null, '· 运行日志：代答 / 纠偏 / 阻塞三类记录可按类别筛选，点击任意条目展开完整明细。'),
            h('b', null, '使用说明'),
            h('div', null, '1. 新会话：在「选择要绑定的任务」里选条目点绑定，或在下方「新建任务并绑定」填项目目录一步完成。'),
            h('div', null, '2. 绑定后点「▶ 开始」启动链；运行中可「⏸ 暂停 / ▶ 继续」（暂停只停派发，代答做完当前轮就交还 DSH），点「停止」回到初始页。'),
            h('div', null, '3. 每轮完成后固定指令会在下一轮自动派发；协同、人工介入等按进度文档中的标记与说明处理。'),
            h('div', null, '4. 严禁真实删除：删除意图一律「移动」到当前项目自己的 .trash；脚本执行会由模型读脚本审读后才放行。'),
            h('div', null, '5. 本标签页配置（模型、纠偏、审批代答、通知等）与设置页「插件 → Task Pilot」同步。'))),
        h('span', { className: 'tpdesk-badge tpdesk-mono' },
          sessionId ? '本会话 ' + String(sessionId) : '未处于会话上下文'),
        h('button', { className: 'tpdesk-btn', disabled: busy, onClick: () => load(), title: '重新读取插件状态' }, '刷新'))

      /**
       * v0.4.12（对齐 Python 版 web/index.html 的 runAction/runActionLabel）：
       *  - **一个三态按钮**：stopped→「▶ 开始」(start) / running→「⏸ 暂停」(pause) /
       *    paused→「▶ 继续」(resume)；点一下按当前状态执行对应 action，不是三个按钮。
       *  - **独立「停止」按钮**：stopped 时灰色禁用；running/paused 时可点；
       *    点「停止」→ stopped 后，主按钮才恢复成「▶ 开始」。
       *  - 未点停止前，主按钮永远在「暂停 ⇄ 继续」之间切换（与 Python 版一致）。
       *  - 派发下一步（一次性手动派发，不改状态）保留；全局影子模式开关已删（v0.4.35）。
       * 「换绑到 GUI 对话」已删除：与未绑定视图的绑定入口语义重复。
       */
      /* v0.4.29（用户第 10 轮反馈③）：「保存配置」上移到顶部操作条。
       * saveConfig 由子 Panel 通过 registerSave 回调注入（见 configPage 传入的 prop）。
       * registerSave 用 useRef 兜底 + 函数式 setSaveConfig，确保回调本身稳定、且只存 fn（不触发无谓重渲染）。 */
      const [saveConfig, setSaveConfig] = useState(null)
      const saveConfigRef = useRef(null)
      const registerSave = useCallback((fn) => {
        saveConfigRef.current = fn
        setSaveConfig(() => fn)
      }, [])

      const topBar = () => {
        const id = selectedId || (activeEntry && activeEntry.id) || (boundHere && boundHere.id)
        const btn = (key, label, fn, okText, opts = {}) => h('button', {
          key, className: 'tpdesk-btn', 'data-primary': opts.primary === true, 'data-danger': opts.danger === true,
          disabled: busy || (opts.disabled === true), onClick: () => act(fn, okText),
          /* v0.4.20（用户指令⑤）：悬停显示功能说明，界面保持干净 */
          title: opts.hint || '',
        }, label)
        // v0.4.19d（用户需求）：waiting_human/failed + running 时主按钮直接显示「继续」——
        // 点「继续」= 解除等待 + 恢复派发（engine.runControl 已支持），不再需要单独的「解除等待」按钮。
        const waitPending = phase === 'waiting_human' || phase === 'failed'
        const completed = phase === 'done'
        const runAction = completed
          ? 'start'
          : (runStatus === 'running'
            ? (waitPending ? 'resume' : 'pause')
            : (runStatus === 'paused' ? 'resume' : 'start'))
        const runLabel = completed ? '▶ 开始'
          : (waitPending ? '▶ 继续（解除等待）'
            : (runStatus === 'running' ? '⏸ 暂停' : (runStatus === 'paused' ? '▶ 继续' : '▶ 开始')))
        const confirmAct = (msg) => {
          if (typeof window !== 'undefined' && typeof window.confirm === 'function') return window.confirm(msg)
          return true
        }
        /* v0.4.37（用户第 22 轮反馈②）：上下文占用只读回显。
         * 数据来自 /project/status 的 contextPressure（host.tokenMeter.contextPressure）；
         * 宿主未提供该能力时返回 null，界面不显示这一行（不猜、不占位）。 */
        /* v0.4.41（用户反馈「运行状态改成一行」）：状态文字与按钮同排；
         * 原来那些「—— 绑定≠启动 / 每轮结束自动派发…」长句全部移进悬停提示，
         * 界面只留 运行状态｜阶段｜轮次 三个关键值。 */
        const statusBrief = id
          ? `运行状态 ${runStatus}${String(rt.pauseKind || '') === 'manual' ? '（人工暂停）' : (String(rt.pauseKind || '') === 'auto' ? '（自动暂停）' : '')}｜阶段 ${phase}｜轮次 ${rt.round ?? 0}`
          : '先把本会话绑定到一个任务，操作按钮才会生效。'
        const statusTip = [
          id ? `运行状态 ${runStatus}${String(rt.pauseKind || '') === 'manual' ? (Number(rt.pauseDrainRound) > 0 ? `（人工暂停·第 ${rt.pauseDrainRound} 轮跑完前继续代答）` : '（人工暂停·代答已交还 DSH）') : (String(rt.pauseKind || '') === 'auto' ? '（自动暂停·已交还人工）' : '')}｜阶段 ${phase}｜轮次 ${rt.round ?? 0}` : '',
          !completed && runStatus === 'stopped' ? '绑定 ≠ 启动，点「开始」才会自动派发。' : '',
          !completed && runStatus === 'running' && !waitPending ? '每轮结束（turn/end）会自动派发下一轮；点「暂停」只冻结后续派发，点「停止」作废。' : '',
          queueHeld ? '⏳ 检测到排队指令，自动派发暂停，待其完成自动恢复。' : '',
        ].filter(Boolean).join('\n')
        const cp = (data && data.contextPressure) || (activeEntry && activeEntry.contextPressure) || null
        const cpText = (cp && cp.ok && cp.contextWindow)
          ? `上下文占用 ${cp.pressureTokens ?? '—'} / ${cp.contextWindow} tokens`
            + (cp.ratio === null || cp.ratio === undefined ? '' : `（${(cp.ratio * 100).toFixed(1)}%${cp.ratio >= 0.8 ? ' · 已达宿主压缩阈值' : ''}）`)
          : ''
        /* v0.4.35（用户第 20 轮反馈④）：删除「全局影子模式」开关与相关悬停说明、横幅。
         * 后端 dryRun 能力（engine.js 注入闸门 / setDryRun / tp_dryrun / dryrun-global 路由）
         * 全部保留——它既是 dryRun=true 时「只记录不注入」的防失控本体，也是残留配置唯一的关闸通道；
         * 删后端反而会削弱能力。默认 cfg.dryRun=false，删 UI 后默认态不会静默停摆。 */
        return h('div', { className: 'tpdesk-panel', 'data-top': 'true' },
          h('div', { className: 'tpdesk-actions', style: { alignItems: 'center' } },
            /* v0.4.41：状态文字与按钮同排（左侧），长说明走悬停。 */
            h('span', { className: 'tpdesk-hint', title: statusTip, style: { cursor: 'help', whiteSpace: 'nowrap' } }, statusBrief),
            h('span', { className: 'tpdesk-spacer' }),
            id ? h('button', {
              key: 'run-toggle', className: 'tpdesk-btn',
              'data-primary': completed || !(runStatus === 'running' && !waitPending),
              disabled: busy,
              title: '开始/暂停/继续：启动任务链、冻结后续派发或恢复派发（按当前运行状态自动切换）',
              style: (!completed && runStatus === 'running' && !waitPending) ? { background: '#f59e0b', color: '#fff' } : undefined,
              onClick: () => {
                if (runAction === 'pause' && !confirmAct('确认暂停？只冻结后续派发（待派发指令保留），正在跑的那一轮跑完前继续审批代答，跑完后交还 DSH；轮末纠偏/计划校准照常；点「继续」恢复派发。')) return
                act(() => api('/project/run', { id, action: runAction }),
                  r => r.ok ? `${runLabel.replace(/^\S+\s*/, '')}成功（${r.from} → ${r.runStatus}）` : `${runLabel}失败：${r.reason}`)
              },
            }, runLabel) : null,
            id ? btn('stop', '⏹ 停止', () => {
              if (!confirmAct('确认停止？停止后待派发信息全部作废，主按钮会恢复成「开始」。')) return Promise.resolve({ ok: false, reason: '已取消' })
              return api('/project/run', { id, action: 'stop' })
            }, r => (r.ok ? `已停止（${r.from} → ${r.runStatus}），点「开始」重新启动` : `停止失败：${r.reason}`),
              { danger: true, disabled: runStatus === 'stopped', hint: '停止：作废待派发指令并回到初始状态，主按钮恢复为「开始」' }) : null,
            id ? btn('dispatch', '派发下一步', () => dispatchNext(id),
              /* v0.4.118：失败提示改为分类横幅（中文说明 + 操作指引），不再只显示英文 reason。
               * v0.4.119 修复：此前 {hint} 误占 okText 槽位，act 把该对象当成功文案 setMsg，
               * okBanner 把对象当 React 子元素渲染 → 渲染树崩溃 → 点「派发下一步」整页全白。 */
              r => (r && r.dryRun ? '已记录本轮指令、未注入（配置处于只记录状态，请用 tp_dryrun 关闭）'
                : (r && r.ok ? '已派发下一步' : '')),
              { hint: '一次性手动派发下一轮固定指令，不改变开始/暂停/停止的运行状态' }) : null,
            // v0.4.19s（用户指令②）：人工要求的汇总分析反馈，点一下把任务全貌强制发飞书。
            id ? btn('summary', '汇总分析发飞书', () => api('/notify/summary', { id }),
              r => (r.sent ? '汇总分析已发送到飞书' + (r.analysis ? (r.analysis.ok ? `（复审模型 ${r.analysis.provider}/${r.analysis.model} 写的分析）` : '（复审模型没写成，发的是模板汇总，原因见飞书消息第三行）') : '') : `汇总发送失败：${r.reason}`),
              { hint: '由复审模型把本任务全貌写成分析（连同原样数据）强制推送到飞书；模型没写成就发模板汇总（需已配置通知）' }) : null,
            /* v0.4.29（用户第 10 轮反馈③）：「保存配置」上移到顶部操作条，与开始/停止同一行。
             * 仅当配置面板已挂载且暴露了保存动作时可用（saveConfig 通过子 Panel 的 registerSave 注入）。 */
            (id && saveConfig) ? h('button', {
              key: 'save-config', className: 'tpdesk-btn', 'data-primary': true, disabled: busy,
              title: '把本页（任务/辅助）改动写回该任务条目配置；固定指令变更会自动重建前缀',
              onClick: () => { const fn = saveConfig; if (fn) fn() },
            }, '保存配置') : null),
          // v0.4.19（用户需求2/3）：排队任务护栏指示灯——有人工排队指令未完成时高亮提示「只记录不派发」。
          queueHeld
            ? h('span', {
                key: 'qhold', className: 'tpdesk-badge', 'data-tone': 'warn',
                style: { marginLeft: 8, background: '#f59e0b', color: '#fff' },
                title: (queueInfo && queueInfo.reason) || '本会话有排队指令未完成',
              }, `⏳ 排队 ${queueInfo ? queueInfo.queued : 0} 条｜自动派发已暂停（只记录不派发）`)
            : null,
          /* v0.4.37（用户第 22 轮反馈②「读上下文长度，达到 80% 就压缩一次」）：
           * 只把占用率**显示出来**，不在这里触发压缩——压缩由宿主 compaction-basic 按
           * thresholdRatio=0.8 自己决定；插件插手压缩会改写前缀 → KV-cache 全 miss。
           * 数据来自 /project/status 的 contextPressure（host.tokenMeter.contextPressure）。 */
          (id && cpText) ? h('div', {
            className: 'tpdesk-hint', style: { marginTop: 2 },
            title: '宿主上下文窗口占用（只读）。压缩由宿主 compaction-basic 在 80% 自动处理；'
              + '本插件不主动触发压缩，以免改写前缀导致缓存全 miss。',
          }, cpText) : null)
      }

      // v0.4.19i：任务绑在独立 GUI 会话时，管理对话应显示「由独立会话执行」而非「未绑定」，
      // 且不得诱导把绑定抢回本会话（1:1 归属，换绑会让旧会话脱绑）。
      // v0.4.19v（用户指令①）：初始页严格只显示「任务选择列表 + 新建任务」。
      // 旧实现用「全局 active 条目」拼 banner，未绑定本会话时也会显示别的任务的
      // 「别的任务已绑定会话 xxxx… · 某阶段 · 轮次 N」——与本会话无关，纯噪音。
      // 现在：boundHere 才显示状态 banner；未绑定时只留一句「本会话尚未绑定任务」的引导。
      const banner = h('div', { className: 'tpdesk-banner',
        'data-tone': boundHere ? 'ok' : (sessionId ? 'warn' : 'err') },
        h('span', { className: 'tpdesk-ico' }),
        h('span', { className: 'tpdesk-banner-text' },
          boundHere
            ? '本会话绑定任务「' + (boundHere.displayName || boundHere.id) + '」' + (sessionId ? '（会话 ' + sessionId.slice(-12) + '…）' : '')
            : (sessionId
              ? '本会话尚未绑定任务 —— 在下方选择一个任务，或新建一个任务并绑定。'
              : '未拿到会话上下文；此处仅作只读监控。')))

      /* v0.4.35：全局影子模式横幅随 UI 开关一并删除（后端 dryRun 闸门仍在，
       * 若历史 global.json 残留 dryRun=true，请经 tp_dryrun / tp_probe 排查与关闭）。 */
      const errBanner = err ? h('div', { className: 'tpdesk-banner', 'data-tone': 'err' },
        h('span', { className: 'tpdesk-ico' }),
        h('span', { className: 'tpdesk-banner-text' }, err)) : null

      const okBanner = msg ? h('div', { className: 'tpdesk-banner', 'data-tone': 'ok' },
        h('span', { className: 'tpdesk-ico' }),
        h('span', { className: 'tpdesk-banner-text' }, msg)) : null

      /* v0.4.118：「派发下一步」失败的分类提示——中文说明 + 操作指引，needsRebind 附一键重建。 */
      const dispatchBanner = dispatchFail ? h('div', {
        className: 'tpdesk-banner', 'data-tone': dispatchFail.tone || 'err',
        style: { flexWrap: 'wrap' },
      },
        h('span', { className: 'tpdesk-ico' }),
        h('span', { className: 'tpdesk-banner-text' },
          h('b', null, '派发未完成：'), dispatchFail.text,
          h('br'), '操作：' + dispatchFail.hint,
          dispatchFail.reason ? h('span', { style: { opacity: 0.7, fontSize: 11 } }, '（技术原因：' + dispatchFail.reason + '）') : null),
        dispatchFail.action === 'rebuild' && saveConfig
          ? h('button', {
            className: 'tpdesk-btn', 'data-primary': true, disabled: busy,
            onClick: rebuildAndDispatch,
            title: '确认一次缓存 miss 重建前缀，再点派发',
          }, '一键重建前缀') : null) : null

      /* 未绑定：条目选择器 + 新建任务（唯一需要看到全部条目的地方）。
       * v0.4.10 Q2 主次关系：对话是主、任务是次 —— 只列与当前会话
       * 工作目录同项目的条目。
       * v0.4.40（用户第 30 轮①「项目目录就看不到非项目目录的任务」）：
       * 旧实现拿不到 sessionCwd 时 `sameProject` 返回 true → 退回全量列表，
       * 于是非本项目目录的会话也能看到别的项目的任务（灰显但可见）。
       * 现在语义收紧为**按项目目录严格过滤**：拿不到 cwd 时不再假设「全部可见」，
       * 只显示真正同项目的条目（无同项目条目则显示空态提示，引导新建任务）。
       * 判定：会话 cwd 与条目 projectDir 完全相同；子目录、父目录都不算同一项目（与后端 pure/project-dir.js 同口径）。 */
      const sessionCwd = String((data && data.sessionCwd) || '')
      const normDir = (p) => String(p || '').trim().replace(/[\\/]+/g, '/').replace(/\/+$/, '').toLowerCase()
      const sameProject = (e) => {
        const cwd = normDir(sessionCwd)
        return Boolean(cwd) && cwd === normDir(e.projectDir)
      }
      const bindableList = list.filter(sameProject)
      const otherDirList = list.filter(e => !sameProject(e))
      const otherDirHint = otherDirList.length
        ? h('div', { className: 'tp-muted', key: 'other-dirs', style: { marginTop: 8 } },
            '另有 ' + otherDirList.length + ' 个任务在其他文件夹，这里不显示：'
            + otherDirList.slice(0, 5).map(e => '「' + (e.displayName || e.id) + '」' + (e.enabled === false ? '（已停用）' : '') + ' ' + e.projectDir).join('；')
            + (otherDirList.length > 5 ? ' 等' : '') + '。要操作它们，请打开对应文件夹下的会话。')
        : null
      const newDirState = useState(''); const newDir = newDirState[0]; const setNewDir = newDirState[1]
      const newNameState = useState(''); const newName = newNameState[0]; const setNewName = newNameState[1]
      useEffect(() => { if (sessionCwd && !newDir) setNewDir(sessionCwd) }, [sessionCwd])
      /* v0.4.19u（用户指令③）：传送到任务已绑定的会话，供人工在那里点「手动解绑」。 */
      const teleportTo = (entryId) => act(() => teleportEntry(entryId, '…，请在该会话点「手动解绑」'), r => (r && r.hint) || '已定位')

      const firstSelectable = (bindableList.find(x => !x.sessionId || x.sessionId === sessionId) || {}).id || ''
      const bindView = h('div', { className: 'tpdesk-panel' },
        h('h3', { className: 'tpdesk-panel-title' },
          '选择要绑定的任务', h('span', { className: 'tpdesk-count' }, bindableList.length + ' 个' + (sessionCwd ? '（当前项目）' : ''))),
        bindableList.length
          ? [
              h('div', { className: 'tpdesk-entries', key: 'list' }, bindableList.map(e => {
                // 已被「其他会话」绑定的任务：置灰不可选，右侧给传送按钮（去那个会话手动解绑）。
                const boundOther = Boolean(e.sessionId && e.sessionId !== sessionId)
                return h('div', { key: e.id, style: { display: 'flex', gap: 8, alignItems: 'stretch' } },
                  h('button', {
                    className: 'tpdesk-entry', style: { flex: 1, minWidth: 0 },
                    'data-locked': boundOther ? 'true' : undefined,
                    disabled: boundOther || busy,
                    title: boundOther ? '该任务已绑定其他会话，请先用右侧「传送」到该会话点「手动解绑」' : '点击选择此任务',
                    'data-active': !boundOther && (pick || firstSelectable) === e.id ? 'true' : 'false',
                    onClick: () => { if (!boundOther) setPick(e.id) },
                  },
                    h('div', { className: 'tpdesk-entry-top' },
                      h('span', { className: 'tpdesk-entry-name' }, e.displayName || '(未命名)'),
                      h('span', { className: 'tpdesk-badge', 'data-on': badgeOn(e.phase) }, e.phase || 'idle')),
                    h('div', { className: 'tpdesk-entry-meta' },
                      h('span', null, '轮次 ' + (e.round || 0)),
                      e.sessionId
                        ? h('span', { className: 'tpdesk-mono' }, (boundOther ? '已被其他会话绑定 ' : '已绑本会话 ') + String(e.sessionId).slice(-8) + '…')
                        : h('span', null, '未绑定会话'))),
                  boundOther
                    ? h('button', {
                        className: 'tpdesk-btn', disabled: busy, style: { alignSelf: 'center' },
                        onClick: () => teleportTo(e.id),
                      }, '传送')
                    : null)
              })),
              h('div', { className: 'tpdesk-actions', key: 'act', style: { marginTop: 10 } },
                h('button', {
                  className: 'tpdesk-btn',
                  'data-primary': true,
                  disabled: busy || !(pick || firstSelectable) || Boolean(pick && bindableList.find(x => x.id === pick && x.sessionId && x.sessionId !== sessionId)),
                  onClick: () => act(
                    () => api('/project/start', { id: pick || firstSelectable, sessionId, confirm: 'CACHE-MISS' }),
                    r => (r.ok
                      ? '已绑定本会话（' + (r.runStatus === 'running' ? '已在运行' : '点顶部「开始」才会自动派发') + '）'
                      : '未绑定：' + r.reason)),
                }, '绑定当前会话到此任务')),
            ]
          : h('div', { className: 'tpdesk-empty' }, sessionCwd
            ? '当前项目目录下没有任务条目（只显示与「' + (data && data.sessionCwd) + '」同项目的任务），可在下方新建一个。'
            : '本会话工作目录未知，无法确定属于哪个项目；为免误绑，这里不列出其他项目的任务。可在下方按项目目录新建任务并绑定。'),
        otherDirHint)
      /* v0.4.10 Q1：对话里直接新建任务（登记项目条目 + 绑定一步完成） */
      /* v0.4.93（T-30）：会话目录已自动识别（sessionCwd 非空）时，「浏览…」没有任何用处——
       * 1ae5102 之后只能在本会话的项目目录下建任务，选了别的目录点创建也会被一致性检查拒绝；
       * 且 Windows 上系统对话框可能开在 DSH 窗口后面，面板最多卡 2 分钟。故 sessionCwd 非空时
       * 不再渲染目录输入框与「浏览…」，只显示只读目录行；创建改用 dirForNew（顺带修复
       * 「建完一个任务不刷新就建第二个时按钮一直灰」的旧毛病：newDir 被清空而 useEffect 不回填）。 */
      const dirForNew = sessionCwd || newDir.trim()
      const newTaskView = h('div', { className: 'tpdesk-panel' },
        h('h3', { className: 'tpdesk-panel-title' }, '新建任务并绑定'),
        h('div', { className: 'tpdesk-actions', style: { flexDirection: 'column', alignItems: 'stretch', gap: 8 } },
          sessionCwd
            ? h('div', { className: 'tpdesk-hint' },
                `项目目录：${sessionCwd}（按本会话自动识别）`)
            : h('input', {
                className: 'tpdesk-input', value: newDir,
                placeholder: '项目目录绝对路径（D:\\projects\\my-app）',
                onChange: (ev) => setNewDir(ev.target.value),
              }),
          h('div', { className: 'tpdesk-actions' },
            h('input', {
              className: 'tpdesk-input', value: newName, style: { flex: 1 },
              placeholder: '任务名（如：主线 / 并行B）',
              onChange: (ev) => setNewName(ev.target.value),
            }),
            !sessionCwd && h('button', {
              className: 'tpdesk-btn', disabled: busy,
              onClick: () => act(async () => {
                const r = await api('/picker/directory')
                if (!r.ok || !r.path) throw new Error(r.reason || '已取消选择')
                setNewDir(r.path)
                return r
              }, r => '已选择：' + r.path),
            }, '浏览…')),
          h('button', {
            className: 'tpdesk-btn', 'data-primary': true,
            disabled: busy || !dirForNew,
            onClick: () => act(async () => {
              if (sessionCwd && normDir(dirForNew) !== normDir(sessionCwd)) {
                throw new Error('只能在本会话的项目目录（' + sessionCwd + '）下新建任务：每个项目目录只看到、只绑定在这个目录下创建的任务。给别的目录建任务，请到那个目录的会话里新建。')
              }
              const added = await api('/project/add', { projectDir: dirForNew, displayName: newName.trim() || '新任务' })
              setNewDir(''); setNewName('')
              const started = await api('/project/start', { id: added.entry.id, sessionId, confirm: 'CACHE-MISS' })
              return { added, started }
            }, r => (r.started && r.started.ok
              ? '已新建「' + r.added.entry.displayName + '」并绑定本会话（点顶部「开始」启动派发；三文档路径可在下方配置区补填）'
              : '已新建条目并绑定，但未派发：' + ((r.started && r.started.reason) || '未知'))),
          }, '新建并绑定本会话')),
        h('div', { className: 'tpdesk-hint', style: { marginTop: 8 } },
          '新建后会立即绑定本会话并显示任务页：在任务页补三文档路径 → 点「保存配置」（前缀自动重建）→ 点顶部「开始」启动派发。'))

      /* v0.4.19t（用户指令③）：唯一的解绑入口。绑定后绝不自动解绑，只能人工点此按钮；
       * 解绑后 runStatus=stopped、boundManually=false，本标签页自动回到「可选任务 + 新建任务」初始页。
       * v0.4.26 清理：原 statusStrip 专用的 PHASE_TIP / RUN_TIP / HOST_TIP / badge() 已随状态条删除；
       * 状态解释现在由顶部状态宫格每格的 title 提供。monitorView 里的 phase 徽章直接写 className。 */

      /* v0.4.27（用户第 7 轮反馈④）：手动解绑按钮与「保存配置」风格一致——
       * 都是主按钮样式（data-primary 描边高亮），不再用红色危险样式；
       * 误触保护靠点击确认弹窗保留。 */
      const unbindBtn = (id) => h('button', {
        className: 'tpdesk-btn', 'data-primary': true, disabled: busy,
        title: '解除本会话与任务的绑定，回到任务列表初始页；任务停止派发，可在任意会话重新绑定。不会删除任何文档',
        onClick: () => {
          if (typeof window !== 'undefined' && typeof window.confirm === 'function'
            && !window.confirm('确认手动解绑？解绑后本会话回到任务列表初始页，任务停止派发，可在任意会话重新绑定。')) return
          act(() => api('/project/unbind', { id, sessionId }),
            r => (r.ok ? '已手动解绑，页面已回到初始页' : `解绑失败：${r.reason}`))
        },
      }, '手动解绑')

      /* v0.4.26：statusStrip 状态条已删除——用户裁定它与状态宫格内容重复，
       * 「保留状态宫格，删除状态条」。状态统一见顶部 statGrid。 */

      /* 文档绑定行：改为悬停看全文，页面上只留短标签。 */
      const docsRow = () => h('div', { className: 'tpdesk-hint', style: { marginTop: 6 }, title:
        '方案文档：' + (docs.solutionPath || '未配置') + '\n计划文档：' + (docs.planPath || '未配置')
        + '\n进度文档：' + (docs.progressPath || '未配置') + '\n（插件只读这些文档；进度文档末尾的 DONE 决定任务完成）' },
        '文档：' + [docs.solutionPath, docs.planPath, docs.progressPath].map(fileName).filter(Boolean).join(' · '),
        h(Tip, { text: '方案 / 计划 / 进度三个文档的完整路径；插件只读，不改写你的文档。进度文档末尾出现 DONE 即判定任务完成。' }))

      /* v0.4.19i：任务绑在独立 GUI 会话时的只读管理视图。
       * 关键：不渲染「绑定当前会话到此任务」按钮（会把 1:1 归属抢回管理对话），
       * 顶栏操作仍可用（id 取 selectedId，不依赖 boundHere）。
       * v0.4.19t：管理对话也提供「手动解绑」——解绑后本对话即可从初始页重新选择任务。 */
      /* v0.4.26（用户第 6 轮反馈②③）：状态宫格移到页面**最上方**（原状态条位置），
       * 状态条 statusStrip 整条删除——用户确认两者内容重复，裁定「保留状态宫格，删除状态条」。
       * 宫格全插件仅此一处；数据与原 Panel 内宫格同源（active.runtime / active.hostStatus），
       * 未选中条目时不显示（没有可显示的任务状态）。每格悬停有解释。 */
      const statGrid = (selectedId || active)
        ? [h('div', { className: 'tpdesk-panel', style: { padding: '10px 14px' } },
            h('div', { className: 'tp-row', style: { marginBottom: 6 } },
              h('span', { className: 'tpdesk-panel-title', style: { margin: 0 } }, '状态（只读）'),
              h(Tip, { text: '这些值是什么意思：插件运行时内部计数的只读快照，不能改。运行状态=任务链整体是否在派发（running / paused / stopped，含暂停来源）；阶段=本轮进度（idle / execution_injected / waiting_human / done 等）；轮次=已派发多少轮固定指令；完成进度=任务模型按固定指令在进度文档写明文章节完成度（未声明则不显示）；空轮/跷跷板=连续没有进展的轮数与防卡死计数；进度水位=任务开始时进度文档的字数基线。' })),
            h('div', { className: 'tp-stat-grid' },
              [/* v0.4.90（用户 2026-11-14 反馈「状态宫格应该是运行状态，包括整体任务运行状态」）：旧第一格只显示 phase，paused/running/stopped 的整体运行态在别处，手动暂停后宫格仍显示 execution_injected 容易误判。现把第一格改为 runStatus（附暂停来源），并单列「阶段」一格保留 phase 语义。 */
                ['运行状态', (() => { const rs = String(rt.runStatus || (activeEntry && activeEntry.runStatus) || 'stopped'); const pk = String(rt.pauseKind || ''); const suffix = rs === 'paused' ? (pk === 'manual' ? '（人工暂停）' : (pk === 'auto' ? '（自动暂停）' : '')) : ''; return rs + suffix })(), '任务链整体运行状态：running 运行中（每轮结束自动派发下一轮）/ paused 已暂停（只冻结后续派发；人工暂停时正在跑的那一轮跑完前继续代答，跑完后交还 DSH；轮末纠偏照常）/ stopped 已停止。括号里是暂停来源：manual=人工点暂停，auto=转人工/阻塞点/注入风暴/重启等自动暂停。'],
                ['阶段', `${rt.phase || (activeEntry && activeEntry.phase) || 'idle'}`, '任务当前阶段（本轮进度）：idle 空闲 / execution_injected 已派发指令·执行中 / waiting_human 等待人工 / done 已完成 / failed 失败 / stalled 空转停摆。与「运行状态」是两个独立维度。'],
                ['轮次 / 会话轮次', `${rt.round ?? (activeEntry && activeEntry.round) ?? 0} / ${rt.sessionRound ?? 0}`, '已派发的固定指令轮数 / 当前会话内累计轮数（换会话后清零重计）。'],
                /* v0.4.91（用户 2026-11-14 指令）：完成进度由任务模型在进度文档写
                 * `## 进度标记` 明文提供，插件解析后显示；未声明/格式不符 → 整格不渲染（不回落估算）。 */
                ...(active && active.progress ? [['完成进度', `${active.progress.pct}%（${active.progress.label}）`,
                  '任务模型按固定指令在进度文档末尾写「## 进度标记」声明章节完成度，插件只读取并显示；未声明或格式不符时不显示此格。'
                ]] : []),
               ['空轮/跷跷板', `${rt.emptyRounds ?? 0} / ${rt.stuckCount ?? 0}`, '空轮=连续几轮进度文档没有新增内容；跷跷板=防卡死计数，超过上限会停下等人工。'],
                 /* v0.4.94（用户 2026-11-16 需求「任务状态宫格添加人工待办宫格，点击打开代办内容」）：
                  * 数据源是本任务的 runtime.humanRequest（toHuman 写入）；其它原因转人工（无 humanRequest）也显示入口，不丢待办。
                  * T-85（负责人 2026-11-20：任务待办只记本任务，不同任务的内容完全隔离）：只看本页这个任务，
                  * 不扫 data.list 里别的任务。别的任务在等人，到它自己的会话页、任务管理页的「待人工 N 项」
                  * 或不在会话里打开时的监控列表看。 */
                 ...(() => {
                   const hr = (rt.humanRequest && (rt.humanRequest.text || rt.humanRequest.context)) ? rt.humanRequest : null
                   /* v0.4.132：积压也算待办。以前只认「当前 humanRequest / waiting_human」，于是
                    * 「任务已暂停或空闲、但仍压着几十条历史人工请求」在宫格里显示「待办项 0」且点不开——
                    * 积压就此隐藏（015 现场 3 个阻塞点 + 50 条请求，状态栏看不到就是这个原因）。
                    * runtime 只带两份清单数组，总数在 list 条目上，所以这里直接数数组长度。 */
                   /* v0.4.156（架构收口）：不再自己算「哪些阻塞点还要人处理」。
                    * 这个口径现在只有一处定义（engine.manualBlocksOf），由 status()/listStatus()
                    * 算好交过来。客户端是 IIFE，拿不到 decision.enabled，自己按 autoDecidedBlocks
                    * 过滤必然与服务端不一致（实测关掉自动裁决后宫格 1 项、面板 2 项）。
                    * 取值顺序：status() 的 openBlockCount → list 条目的 openBlockCount → 原始数组长度（旧回包兜底）。 */
                   const liveBlocks = (active && Number.isFinite(Number(active.openBlockCount)))
                     ? Number(active.openBlockCount)
                     : ((activeEntry && Number.isFinite(Number(activeEntry.openBlockCount)))
                       ? Number(activeEntry.openBlockCount)
                       : (Array.isArray(rt.openBlocks) ? rt.openBlocks.length : 0))
                   const backlog = liveBlocks
                     + (Number(rt.openHumanRequestCount) || (Array.isArray(rt.openHumanRequests) ? rt.openHumanRequests.length : 0))
                   /* v0.4.145：还有「已清除」的项时，格子必须仍可点开——否则清空清单后
                    * 「全部恢复」再也够不着（这正是 v0.4.144 的漏口：清完就恢复不了）。 */
                   /* rt 是原始 runtime（只有 dismissedBlocks 数组），openDismissedCount 只在
                    * status()/listStatus() 的回包里——两处都认，避免字段名对不上时静默失效。 */
                   const dismissedN = Number(rt.openDismissedCount) || 0
                     || (Array.isArray(rt.dismissedBlocks) ? rt.dismissedBlocks.length : 0)
                   if (!hr && String(rt.phase || '') !== 'waiting_human' && backlog <= 0 && dismissedN <= 0) {
                     return [['人工待办', '待办项 0', '当前没有等待人工处理的任务。', false, '']]
                   }
                   if (!hr && String(rt.phase || '') !== 'waiting_human' && backlog <= 0 && dismissedN > 0) {
                     return [['人工待办', `已清除 ${dismissedN} 项·点开可恢复`,
                       `清单里没有待人工项目了，但有 ${dismissedN} 项被你清除过（不在清单里显示）。`
                       + '点开弹窗可以看到清掉了哪些，点「全部恢复」能把它们放回清单。',
                       true, selectedId]]
                   }
                   if (!hr && String(rt.phase || '') !== 'waiting_human') {
                     return [['人工待办', `待办项 ${backlog}·历史积压·点开看`,
                       `这个任务当前不在等待人工，但还压着 ${backlog} 条以前提的待人工事项（人工请求 + 阻塞点）。`
                       + `点开弹窗，在下方的清单里逐条点「裁决」或「已处理」；人工请求可勾选后「批量已处理」，阻塞点不进批量。`,
                       true, selectedId]]
                   }
                   return [['人工待办',
                     hr && hr.round != null ? `待办项 1·第 ${hr.round} 轮·待处理` : '待办项 1·等待中·点开处理',
                     (hr && hr.text)
                       ? String(hr.text).slice(0, 300)
                       : '任务处于等待人工状态（其它原因转人工，如阻塞点/异常）；点击打开运行日志查看请求内容。',
                     true, selectedId]]
                 })(),
               ['进度水位', `${rt.contentLength ?? 0} 字`, '任务开始时进度文档的字数基线。插件只比较「当前字数是否超过水位」来判断这一轮有没有写进展，不把全文塞进状态文件。']].map(([k, v, tip, clickable, logTarget]) => h('div', {
                  className: 'tp-stat', key: k, title: tip,
                  /* v0.4.94：可点击格（人工待办）用 pointer；只读格保持 help 光标语义。 */
                  style: { cursor: clickable ? 'pointer' : 'help' },
                  /* v0.4.141：点格除了开弹窗，还要拉这个任务的逐条清单——
                   * 弹窗里的「裁决 / 已处理 / 批量」靠它渲染；拉不到时面板里如实显示读取失败。 */
                  onClick: clickable ? () => openHumanTodo(logTarget) : undefined
                },
                 h('div', { className: 'tp-stat-k' }, k), h('div', { className: 'tp-stat-v' }, v))))),
               (humanTodoOpen
                 ? humanTodoDialog(humanTodoRows(list.filter(e => e.id === selectedId), Date.now()), {
                     busyKey: humanTodoBusyKey, result: humanTodoResult,
                     noteOf: (id) => String((humanTodoNotes && humanTodoNotes[id]) || ''),
                     onNote: (id, v) => setHumanTodoNotes((m) => ({ ...m, [id]: v })),
                     onClose: () => setHumanTodoOpen(false),
                     onContinue: continueTodo, onClear: clearTodo, onLog: logTodo,
                     /* v0.4.141（017）：逐条清单挂在弹窗底部——只挂当前选中任务的（T-85）。 */
                     panel: humanPanel,
                   })
                 : null)]
        : null

      /* ---------- v0.4.27 多页签内容块（用户第 7 轮反馈⑤）----------
       * 按用户分类参考 + 功能归属拆 4 页（对标主理鱼的「总览/判定/触发/设置」）：
       *   总览   = 状态宫格 + 运行日志 + 手动解绑/执行会话信息（监控与排查）
       *   运行   = 开始/停止/派发下一步/汇总发飞书 + 排队提示（操作）
       *   任务   = 完整配置里的项目目录/文档/指令/派发与会话（结构配置）
       *   设置   = 分析模型/纠偏/计划校准/阻塞点裁决/审批代答/飞书通知（模型与通知）
       * Panel 内部配置区按页过滤：通过传 viewFilter props 控制？——Panel 是独立组件、
       * 自成一体，为避免大改其内部结构，采用「css 折叠分组」方案：任务页/设置页各渲染
       * 一个 Panel 实例并用 data-page 属性隐藏不相关 tp-group（见 DESK_CSS 的 [data-tabbody] 规则）。
       * 每页顶部保留宫格（总览）或精简提示，保证上下文不丢。 */
      const logPanel = () => h('div', { className: 'tpdesk-panel' },
        h('h3', { className: 'tpdesk-panel-title' },
          '运行日志',
          h(Tip, { text: '权限代答 gate、纠偏 correction、阻塞点 blocking 三类记录，最新在最上。点任意条目可展开完整明细；用下拉可按类别筛选。只取最近 200 条。' })),
        h('div', { className: 'tpdesk-actions', style: { marginTop: 6, flexWrap: 'wrap' } },
          logKindSelect(logKind, setLogKind),
          h('button', {
            className: 'tpdesk-btn', disabled: logBusy,
            onClick: () => viewLog(selectedId || (boundHere && boundHere.id) || ''),
          }, logBusy ? '读取中…' : (logRows ? '重新加载' : '查看本任务日志')),
          logRows
            ? h('span', { className: 'tpdesk-hint', style: { marginLeft: 8 }, title: '共 ' + logRows.length + ' 条记录，当前类别显示 ' + filterLogRows(logRows, logKind).length + ' 条' },
                logRows.length + ' 条 / 显示 ' + filterLogRows(logRows, logKind).length)
            : null),
        logRows
          ? (() => {
              const shown = filterLogRows(logRows, logKind)
              if (!shown.length) {
                return h('div', { className: 'tpdesk-hint', style: { marginTop: 8 } },
                  logRows.length
                    ? ('该类别暂无记录（共 ' + logRows.length + ' 条，换个类别看看）')
                    : '该任务暂无权限代答 / 纠偏 / 阻塞点记录。任务运行期间产生的代答与纠偏才会进日志。')
              }
              return h('div', { style: { marginTop: 8, maxHeight: 320, overflow: 'auto', fontFamily: 'monospace', fontSize: 12 } },
                shown.map((r, i) => r.kind === 'gate'
                  ? gateDetailToggle(r, Boolean(openGate[r.callId || i]), () => toggleGate(r.callId || i),
                      /* v0.4.93（T-61）：被拒申请的人工事后批准——批准表摘要来自 load() 的 /state。 */
                      gateApproveNode(r, {
                        rows: logRows, approvals: (data && data.gateApprovals) || [], busyFp: approveBusyFp,
                        entryId: selectedId || logId,
                        onApprove: (g) => runGateApprove(g, {
                          entryId: selectedId || logId, busyFp: approveBusyFp,
                          setBusy: setApproveBusyFp, onOk: setMsg, onErr: setErr,
                          reload: async () => { await load(); await viewLog(selectedId || logId, true) },
                        }),
                      }))
                  : logDetailToggle(r, Boolean(openGate['log' + (r.at || '') + i]), () => toggleGate('log' + (r.at || '') + i))))
            })()
          : h('div', { className: 'tpdesk-hint', style: { marginTop: 8 } },
              '点「查看本任务日志」加载；日志只记录任务运行期间的事件，停止状态下不会有新记录。'),
        /* ---------- v0.4.95（用户 2026-11-16 需求②）：监督模型 token 汇总 ----------
         * 两块口径并存：
         *  - 全周期累计（usageTotals）：T-87 起等于下方各模型之和，还没有分模型数据时是 runtime 的旧总数；
         *  - 各模型明细（usageSummary）：全周期，按用途 × 实际回答的模型（现存日志补建 + 实时记账），
         *    看「钱花在哪条通道」。两块都为零说明该任务从未调过监督模型。 */
        (logRows && (logTotals || (logUsage && logUsage.length)))
          ? (() => {
              const tot = logTotals || { calls: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 }
              const fmt = (n) => Number(n || 0).toLocaleString()
              const total = tot.inputTokens + tot.outputTokens + tot.cacheReadTokens
              return h('div', { style: { marginTop: 12 } }, [
                h('div', { className: 'tpdesk-hint', style: { fontWeight: 600 } },
                  '分析与复审模型 token 汇总',
                  h(Tip, { text: '全周期累计 = 下方各模型之和：本任务所有审批复审、纠偏分析、计划校准、阻塞点裁决助理、任务模型试探的调用（存在任务状态文件里，不受日志轮转影响；T-87 之前的部分按现存日志补建）。主模型失败后由备选回答的记在备选名下；失败的调用只计次数。口径均为 输入+输出+缓存读。' })),
                h('div', { className: 'tpdesk-entry', style: { cursor: 'default', marginTop: 6 } },
                  h('div', { className: 'tpdesk-entry-top' },
                    h('span', { className: 'tpdesk-entry-name' }, '全周期累计'),
                    h('span', { className: 'tpdesk-badge' }, fmt(tot.calls) + ' 次调用')),
                  h('div', { className: 'tpdesk-entry-meta' },
                    h('span', null, '输入 ' + fmt(tot.inputTokens)),
                    h('span', null, '输出 ' + fmt(tot.outputTokens)),
                    h('span', null, '缓存读 ' + fmt(tot.cacheReadTokens)),
                    h('span', null, '合计 ' + fmt(total)))),
                (logUsage && logUsage.length)
                  ? h('div', { style: { marginTop: 8, fontSize: 12 } },
                      h('div', { className: 'tpdesk-hint' }, '各模型全周期明细（按用途 × 实际回答的模型）：'),
                      logUsage.map((u, i) => h('div', { key: i, className: 'tpdesk-entry', style: { cursor: 'default', marginTop: 4 } },
                        h('div', { className: 'tpdesk-entry-top' },
                          h('span', { className: 'tpdesk-entry-name' }, (u.sceneText || u.scene || 'other') + ' · ' + (u.provider || '?') + '/' + (u.model || '?')),
                          h('span', { className: 'tpdesk-badge' }, fmt(u.calls) + ' 次')),
                        h('div', { className: 'tpdesk-entry-meta' },
                          h('span', null, '输入 ' + fmt(u.inputTokens)),
                          h('span', null, '输出 ' + fmt(u.outputTokens)),
                          h('span', null, '缓存读 ' + fmt(u.cacheReadTokens)),
                          h('span', null, '合计 ' + fmt(u.totalTokens))))))
                  : h('div', { className: 'tpdesk-hint', style: { marginTop: 6 } }, '还没有分模型的用量记录（该任务可能从未调用过监督模型）。'),
              ])
             })() : null)

      /* 总览页：宫格（已在页面顶部常驻）+ 任务要点 + 日志 + 解绑。 */
      const overviewPage = () => h('div', { className: 'tpdesk-stack' },
        h('div', { className: 'tpdesk-panel' },
          phase === 'done'
            ? h('div', { className: 'tpdesk-hint', style: { marginTop: 2, cursor: 'help' }, title: '任务已完成（进度文档出现 DONE），运行已停止。切到「运行」页点「开始」重新开始。' }, '任务已完成，点「开始」重新开始')
            : (rt.lastError ? h('div', { className: 'tpdesk-hint', style: { marginTop: 2, color: 'var(--dsw-alias-label-danger)' }, title: '最近一次错误：' + rt.lastError }, '最近错误：' + rt.lastError) : null),
          docsRow(),
          collab && collab.enabled
            ? h('div', { className: 'tpdesk-hint', style: { marginTop: 4, cursor: 'help' }, title:
                '协同模式：' + collab.mode + '\n协同文档：' + fileName(collab.docResolved || collab.docPath)
                + (collab.docExists ? '' : '（缺失）')
                + (collab.mode === 'serial' ? '\n串行令牌：' + (collab.tokenHold ? '在本方' : '在对端') : '')
                + (collab.peerRun ? '\n对端任务：' + collab.peerRun.displayName + '（' + collab.peerRun.runStatus + '）' : '') },
                '协同 ' + collab.mode + '｜' + fileName(collab.docResolved || collab.docPath) + (collab.docExists ? '' : '（缺失）'),
                h(Tip, { text: '两个任务协同推进：任务模型只读写自己的文档，协同文档由插件独占搬运与编号；串行模式还用一个令牌保证同一时刻只有一方在更新。' }))
            : null,
          rt.nextSuggestion ? h('div', { className: 'tpdesk-hint', style: { marginTop: 4 }, title: '插件给出的下一步建议：' + rt.nextSuggestion }, '下一步：' + rt.nextSuggestion) : null,
          activeSessionId && activeSessionId !== sessionId
            ? h('div', { className: 'tpdesk-hint', style: { marginTop: 4, cursor: 'help' },
                title: '执行会话是宿主 sessionController 新建的 GUI 可见对话（' + activeSessionId + '）。本对话仅用于查看与管理：「运行」页的操作对该任务生效。' },
              '执行会话：' + activeSessionId.slice(-12) + '…',
              h(Tip, { text: '这个任务是绑在另一个 GUI 会话上执行的；当前对话只是管理视图，「运行」页操作依然对该任务生效。' }))
            : null,
          h('div', { className: 'tpdesk-actions', style: { marginTop: 10, flexWrap: 'wrap' } },
            unbindBtn(selectedId || (boundHere && boundHere.id) || ''),
            /* v0.4.28（用户第 8 轮反馈②）：把「自动新建会话换绑」从任务页的会话绑定组移到这里，
             * 和「手动解绑」放一起——都是会话归属操作，集中在一页更好找。 */
            h('button', {
              className: 'tpdesk-btn', 'data-primary': true, disabled: busy,
              title: '通过宿主 sessionController.create 新建 GUI 可见对话并立即换绑（等价 Ctrl+N，非无头会话）',
              onClick: () => act(
                () => api('/project/control', { id: selectedId || (boundHere && boundHere.id) || '', action: 'new-session', resumeFirst: true }),
                r => (r && r.ok
                  ? `已自动新建 GUI 对话并换绑：${String(r.sessionId || '').slice(-12)}…（${r.note || ''}）`
                  : `自动新建失败：${(r && (r.reason || r.error)) || '未知'}`)),
            }, '⚡ 自动新建会话换绑'),
            h(Tip, { text: '新建一个 GUI 可见对话（标签页可见）并把本任务换绑过去，同时派发首轮。与「手动新建对话再绑定」等价，但一步完成。' }))),
        logPanel())

      /* v0.4.28（用户第 8 轮反馈①）：「运行」页签取消——运行操作条（topBar）常驻在
       * 状态宫格下方、页签外面，打开插件标签页就能直接点，不用先切页签。
       * overviewPage 也不再包含运行内容。 */

      /* 任务页 / 辅助页：完整配置 Panel 按页过滤分组。
       * v0.4.29（修正）：configPage 必须是稳定函数（依赖空），否则 PilotDesk 每次重渲染都重建它、
       * 让内层 Panel 被当作新组件反复卸载重建，叠加 registerSave 触发父 state 更新 → 无限循环白屏。
       * 子 Panel 通过 registerSave 把最新保存动作注入 saveConfigRef；这里用 ref 读最新值，避免重建。 */
      const configPage = useCallback((page) => h('div', { className: 'tpdesk-panel', 'data-configpage': page },
        h('h3', { className: 'tpdesk-panel-title' }, page === 'task' ? '任务结构（目录 / 文档 / 指令 / 派发与会话）' : '辅助（分析模型 / 纠偏 / 计划校准 / 阻塞点裁决 / 审批代答 / 飞书）'),
        h(Panel, { view: 'desk', sessionId, scope: 'session', saveConfig: saveConfigRef.current, registerSave })), [sessionId])

      /* v0.4.41（用户第 31 轮①）：任务页签显示「本项目回收站」路径，可点「打开」直接查看。
       * 2026-12-01：数据来自 /state 的 projectTrash（只按 projectDir 计算，只有当前项目自己的 .trash，只读）。
       * 打开走 /project/trash/open（后端白名单校验 + explorer.exe），不把任意路径交给前端。
       * v0.4.41 修正：此处**绝不能调 useState**——本卡片是 taskPage() 的普通函数调用产物
       * （不是独立组件），在父组件渲染函数体内条件 return 之后调 Hook 违反 React Hooks
       * 规则（渲染间 Hook 数量不一致）→ 整个页签渲染抛错白屏（真机 23:15 复现）。
       * 打开动作不需要本地 state：结果反馈用 msg/err 通道（act 的既有模式）。 */
      const projectTrashCard = () => {
        const dirs = (data && data.projectTrash && data.projectTrash.dirs) || []
        if (!dirs.length) return null
        const openTrash = (dir) => act(
          () => api('/project/trash/open', { id: selectedId, dir }),
          (r) => (r && r.ok ? '已打开回收站：' + r.opened : '打开失败：' + ((r && r.error) || '未知原因')),
        )
        return h('div', { className: 'tpdesk-panel', style: { marginTop: 10 } },
          h('h3', { className: 'tpdesk-panel-title' }, '项目回收站',
            h('span', { className: 'tpdesk-count' }, dirs.length + ' 个目录')),
          h(Tip, { text: '2026-12-01：每个项目只有自己的一个 .trash；删除意图一律把目标「移动」到当前项目的回收站，严禁真实删除。点「打开」直接在系统文件管理器中查看。点「按文档路径生成」会自动创建缺失的目录并把路径写进固定指令。' }),
          ...dirs.map(dir => h('div', { key: dir, className: 'tpdesk-entry', style: { cursor: 'default', marginTop: 6 } },
            h('div', { className: 'tpdesk-entry-top' },
              h('span', { className: 'tpdesk-entry-name', style: { wordBreak: 'break-all', fontSize: 12 } }, dir),
              h('button', {
                className: 'tp-btn',
                onClick: () => openTrash(dir),
              }, '打开')))))
      }

      const taskPage = () => h('div', { className: 'tpdesk-stack' }, configPage('task'), projectTrashCard())
      const settingsPage = () => h('div', { className: 'tpdesk-stack' }, configPage('settings'), h(BridgePanel))

      /* 页签栏：仅已绑定（或有显式选中条目）时显示。 */
      const tabBar = (selectedId || boundHere)
        ? h('div', { className: 'tpdesk-tabs' },
            DESK_TABS.map(([key, label]) => h('button', {
              key, className: 'tpdesk-tab', 'data-active': deskTab === key ? 'true' : 'false',
              onClick: () => setDeskTab(key),
            }, label)))
        : null

      const remoteView = () => h('div', { className: 'tpdesk-stack' },
        deskTab === 'task' ? taskPage()
          : deskTab === 'rounds' ? h(RoundsPanel, { entryId: selectedId || (boundHere && boundHere.id) || '' })
          : deskTab === 'settings' ? settingsPage()
          : overviewPage())

      /* 已绑定：页签内容（宫格 + 运行操作条在页面顶部常驻，不随页签切换）。 */
      const boundView = () => h('div', { className: 'tpdesk-stack' },
        deskTab === 'task' ? taskPage()
          : deskTab === 'rounds' ? h(RoundsPanel, { entryId: selectedId || (boundHere && boundHere.id) || '' })
          : deskTab === 'settings' ? settingsPage()
          : overviewPage())

      /* 无会话上下文：只读监控 */
      /* v0.4.96（第 59 轮遗留清单①）：monitorView 不再纯只读——waiting_human/failed 的
       * 条目（往往已无绑定会话）在此前没有任何解除入口，实测 p-1a2b3c4d 解绑后残留
       * waiting_human 两天只能写 API 清。现给这类条目加「解除等待」按钮：调
       * /project/control action=resume（后端 releaseHumanWait 只清等待、不派发、
       * 不动 runStatus，第 58 轮已验证）。其余条目保持只读。 */
      const monitorView = h('div', { className: 'tpdesk-panel' },
        h('h3', { className: 'tpdesk-panel-title' },
          '任务条目', h('span', { className: 'tpdesk-count' }, list.length + ' 个')),
        list.length
          ? h('div', { className: 'tpdesk-entries' }, list.map(e => {
              const releaseable = e.phase === 'waiting_human' || e.phase === 'failed'
              return h('div', { key: e.id, className: 'tpdesk-entry', style: { cursor: 'default' } },
                h('div', { className: 'tpdesk-entry-top' },
                  h('span', { className: 'tpdesk-entry-name' }, e.displayName || '(未命名)'),
                  h('span', { className: 'tpdesk-badge', 'data-on': badgeOn(e.phase) }, e.phase || 'idle'),
                  releaseable
                    ? h('button', {
                        className: 'tpdesk-btn', disabled: busy,
                        title: '解除等待人工/失败状态（只清待办，不派发、不改运行状态）',
                        onClick: () => act(() => api('/project/control', { id: e.id, action: 'resume' }),
                          r => r && r.ok ? `已解除「${e.displayName || e.id}」的等待` : '解除失败'),
                      }, '解除等待')
                    : null),
                h('div', { className: 'tpdesk-entry-meta' },
                  h('span', null, '轮次 ' + (e.round || 0)),
                  e.hostStatus ? h('span', null, e.hostStatus) : null))
            }))
          : h('div', { className: 'tpdesk-empty' }, '暂无任务条目。'),
        h('div', { className: 'tpdesk-hint', style: { marginTop: 8 } }, '在某个会话内打开本标签页即可绑定与配置该会话的任务。'))

      /* v0.4.16：数据未就绪时给出明确提示，而不是渲染出一个几乎空白的页面。
       * 真机上若 /state 请求慢或失败，此前会只剩页头 → 用户看到「白屏」。
       * 这里区分「还在加载」与「加载失败」两种状态，都能看到可读内容。
       * v0.4.93（T-47，负责人反馈「点标签页先闪一下未绑定初始页再更新过去」）：
       * 此前只处理了 `!data && err`（失败态），**加载中态（!data && !err）会掉进
       * 主渲染分支**——boundHere=null（list 空）被当成「未绑定」，先渲染一帧
       * 「选任务 + 新建任务」初始页，/state 往返完成后才切到真正的绑定视图，
       * 表现为每次点开标签页闪一下初始页。与 TaskManagerPage v0.4.16 的修复
       * （1388 行「正在读取任务列表…」）同模式对齐：加载中渲染占位卡片、
       * 不渲染任何业务分支（不猜绑定状态）。 */
      if (!data && err) {
        return h('div', { className: 'tpdesk' }, [
          h('style', { key: 'css' }, DESK_CSS + CSS),
          head,
          statGrid,
          h('div', { className: 'tpdesk-banner', 'data-tone': 'err' },
            h('span', { className: 'tpdesk-ico' }),
            h('span', { className: 'tpdesk-banner-text' }, '读取插件状态失败：' + err)),
          h('div', { className: 'tpdesk-panel' },
            h('div', { className: 'tpdesk-hint' }, '可点右上「刷新」重试；若持续失败，请确认插件已启用。')),
          sessionId
            ? h('div', { className: 'tpdesk-panel' },
                h('div', { className: 'tpdesk-hint' }, '本会话 ' + String(sessionId || '')))
            : null,
        ])
      }
      if (!data) {
        return h('div', { className: 'tpdesk' }, [
          h('style', { key: 'css' }, DESK_CSS + CSS),
          head,
          statGrid,
          h('div', { className: 'tpdesk-panel' },
            h('div', { className: 'tpdesk-hint' },
              '正在读取任务状态…（若长时间停在这里，点右上「刷新」重试）')),
        ])
      }

      /* v0.4.16：主体渲染包 try/catch —— 任何区块异常都显示「可读的错误卡片 + 版本号」，
       * 绝不让对话侧栏变成用户看不出原因的空白页。 */
      try {
        return h('div', { className: 'tpdesk' }, [
          h('style', { key: 'css' }, DESK_CSS + CSS),
          head,
          /* v0.4.26：顶部状态宫格（唯一状态显示；状态条已按用户裁定删除）。 */
          statGrid,
          /* v0.4.28（用户第 8 轮反馈①）：运行操作条常驻在宫格下方、页签外面——
           * 打开插件标签页即见「开始/暂停/继续/停止/派发下一步/汇总发飞书」，直接点，不用切页签。 */
          (boundHere || boundElsewhere) ? topBar() : null,
          banner,
          errBanner,
          okBanner,
          dispatchBanner,
          /* v0.4.28：页签栏（会话与日志 / 任务 / 辅助）。 */
          tabBar,
          /* 版本标记（v0.4.22）：改成**始终显示**并放进顶栏右侧——
           * 用户排查「改了代码但界面没变」时，一眼就能确认加载的是哪个版本。 */
          h('div', { className: 'tpdesk-hint', style: { marginBottom: 2, textAlign: 'right' },
            title: '客户端 bundle 版本。若这里显示的不是最新版本，说明 DSH 还在用旧的客户端缓存：需完全退出 DSH 桌面端再重开（停用/启用插件不会重载客户端代码）。' },
            'v' + CLIENT_VERSION),
          /* v0.4.95（用户 2026-11-16 反馈③「待办格点击没反应」根因 A）：
           * 未绑定初始页与监控视图原本没有日志面板——点击状态宫格「人工待办」格后
           * viewLog(logTarget) 拉到了日志，但页面上没有任何落点显示它。现把
           * 日志面板追加到这两个视图底部：点击待办格 → setDeskTab('overview') +
           * viewLog(目标条目) → 日志面板直接显示该条目的 human_request 记录。
           * 已绑定/远程视图走 overviewPage（内含 logPanel），不受影响。 */
          sessionId
            ? (boundElsewhere
                ? remoteView()
                : (boundHere ? boundView() : [h('div', { key: 'bind' }, bindView), h('div', { key: 'new' }, newTaskView), h('div', { key: 'log' }, logPanel())]))
            : [monitorView, h('div', { key: 'log' }, logPanel())],
        ])
      } catch (renderError) {
        return h('div', { className: 'tpdesk' }, [
          h('style', { key: 'css' }, DESK_CSS),
          head,
          h('div', { className: 'tpdesk-banner', 'data-tone': 'err' },
            h('span', { className: 'tpdesk-ico' }),
            h('span', { className: 'tpdesk-banner-text' },
              '侧栏渲染出错（客户端 v' + CLIENT_VERSION + '）：' + String(renderError && renderError.message || renderError))),
          h('div', { className: 'tpdesk-panel' },
            h('div', { className: 'tpdesk-hint' }, '请把这段错误信息发给开发，或在插件管理里停用/启用一次「Task Pilot」后重试。')),
        ])
      }
    }

    return {
      // uiWorkspace 与 slots 一样必须写进 inject。侧栏插件同样声明它，再用 ctx.get 取。
      // 不声明时访问该属性会抛 cannot get property "uiWorkspace" without inject。
      inject: ['slots', 'uiWorkspace'],
      apply(ctx) {
        /* v0.4.22：统一取 uiWorkspace 的入口，避免各处各自 try/catch 写法不一致。 */
        const wsGet = () => {
          try {
            return ctx && typeof ctx.get === 'function' ? ctx.get('uiWorkspace') : (ctx && ctx.uiWorkspace)
          } catch { return null }
        }
        /* v0.4.25（用户第 5 轮反馈①）：删除空白会话 hero 上的「项目总管」按钮。
         * 用户裁定：空白对话没有任务、也没有指令可派发（任务还没新建），
         * 所以「点按钮就新建会话并派发一条指令」这个设计本身不成立，改不了也不该做。
         * 正确路径 = 先在该对话里发一条消息（如 hi）让会话脱离 blank 状态 →
         * conversation.view 才渲染 → 右侧「项目总管」标签页出现 → 在那里新建/绑定任务并配置。
         * 这一约束已写进插件配置页顶部说明。hero/dock 两个入口与 startContentSession 一并移除。 */
        openBoundSession = (sessionId) => {
          const ws = wsGet()
          if (!ws || typeof ws.openSession !== 'function') {
            return { ok: false, reason: '客户端没有 uiWorkspace.openSession' }
          }
          ws.openSession(sessionId)
          return { ok: true }
        }
        // ① 设置 → 插件 → Task Pilot 详情页（原有完整配置面板）
        // v0.4.16：插件配置页 = 「任务管理」为主 + 原「完整配置」在下。
        // 两个 view 用同一个 slot，因此这里注册一个外壳组件把它们串起来。
        ctx.slots.inject(SLOT, () => ctx.slots.register({ name: SLOT, key: BUNDLE_KEY }, function PluginPage(pp) {
          /* v0.4.17（用户裁定）：插件配置页**只做任务管理**，不再内嵌完整配置——
           * 每个任务的文档绑定/固定指令/模型/纠偏/通知等设置在该任务的对话里操作
           * （对话右侧「项目总管」标签），避免两处重复维护。 */
          try {
            return h('div', { className: 'tp' },
              h(TaskManagerPage, pp || {}))
          } catch (renderError) {
            return h('div', { className: 'tp' },
              h('style', null, CSS),
              h('p', { className: 'tp-err' },
                '插件配置页渲染出错（客户端 v' + CLIENT_VERSION + '）：' + String(renderError && renderError.message || renderError)))
          }
        }))
        // ② v0.4.6 P6：中间栏「项目总管」标签页，天然带当前会话 ID，绑定一步到位
        try {
          ctx.effect(() => ctx.slots.inject('conversation.view', () => {
            const off = ctx.slots.register({
              name: 'conversation.view',
              id: 'task-pilot-desk',
              order: 35,
              label: '项目总管',
            }, PilotDesk)
            return off
          }))
        } catch (e) { /* 会话 UI 缺席时静默降级，配置页仍可用 */ }
        /* ③ v0.4.25（用户第 5 轮反馈①）：**已删除**空白会话 hero / composer dock 上的「项目总管」按钮。
         * 原因（用户裁定）：空白对话没有任务、也没有指令可派发（任务还没新建），
         * 因此「点按钮→新建会话→派发一条指令」这个设计不成立。宿主 hard 约束：
         * blank Session 不渲染 conversation.view（dsh-client-ui-conversation/README.zh.md:107），
         * 所以标签页在空白会话里根本不存在，按钮再怎么点也打不开。
         * 正确用法（已写进插件配置页顶部说明）：先在该对话发一条消息（如 hi）让会话脱离 blank，
         * 右侧「项目总管」标签页才会出现，再在标签页里新建/绑定任务并配置。 */
      },
    }
  },
})