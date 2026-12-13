/**
 * llm-tools.js — 让复审模型与分析模型拥有真正的 read 工具（v0.4.111）。
 *
 * 负责人 2026-11-24 指令：「在插件中我们自己做一个 read 的工具」「不用保留 askWithFiles，
 * 直接做真工具调用」。
 *
 * 为什么能这么做（一手证据，tools/asar-inspect.js 读宿主 app.asar）：
 *  - `dsh-llm/lib/index.js`：`llm.stream(options)` 的 `options.tools` 经
 *    `projectToolUpdates(...)` → `dispatch(this.forAdapter(projectedOptions, adapter))` 直达适配器；
 *    `forAdapter` 只过滤消息 replayState，不动 tools。
 *  - `dsh-llm-pi-ai/lib/index.js`：`toolsOf(options)` = `options.tools.filter(t => !t.deferLoading).map(piTool)`，
 *    `piTool` = `{ name, description, parameters }`。
 *  - 模型发起调用时流里回 `{ type: 'tool-call-delta', index, id?, name?, argumentsDelta }`；
 *    工具结果要以 `{ role: 'tool', toolCallId, content, isError }` 回灌
 *    （`createToolResultMessage` 的形状，适配器再转成 pi-ai 的 `toolResult`）。
 *
 * 一轮对话的形状（顺序不能错，适配器按 toolCallId 配对）：
 *   assistant(带 tool-call block) → tool(结果) → 再问
 */
import fs from 'node:fs'
import path from 'node:path'

/** 最多几轮「模型要工具 → 我们执行 → 回灌」（初次不算）。 */
export const TOOL_LOOP_MAX_ROUNDS = 4
/** 一轮里模型最多同时要几个工具调用（防一次点名上万个）。 */
export const TOOL_MAX_CALLS_PER_ROUND = 8
/** 单次工具结果正文上限（字节）；超了截断并标注，避免把上下文撑爆。 */
export const TOOL_RESULT_MAX_BYTES = 256 * 1024

/** read 工具的声明。parameters 用 JSON Schema，与宿主 pi-ai 的 `piTool` 口径一致。 */
export const READ_TOOL = {
  name: 'read',
  description: '读一个文本文件的完整内容。判断命令/脚本/配置做什么之前先用它取真实内容，不要凭文件路径猜。'
    + '只能读项目工作区与面板信任目录内的文件。路径照你在命令或脚本里看到的样子写即可。',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: '要读的文件路径（绝对路径，或相对项目根/当前脚本目录）' },
    },
    required: ['path'],
  },
}

/** 可用的工具集合。目前只有 read；将来要加工具在这里并列即可。 */
export const AGENT_TOOLS = [READ_TOOL]

/**
 * 把路径限制在工作区/信任目录内。
 * 与复审「插件替模型读全」的宽松口径不同：这是**模型主动点名**，不能给它任意文件读取能力。
 */
export function insideRoots(p, roots = []) {
  const low = String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
  if (!low) return false
  return (Array.isArray(roots) ? roots : [])
    .map((r) => String(r || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase())
    .filter(Boolean)
    .some((r) => low === r || low.startsWith(r + '/'))
}

/** 解析工具参数（模型给的是 JSON 字符串）。解析失败返回 null，由调用方回一条错误结果。 */
export function parseToolArgs(raw) {
  const s = String(raw == null ? '' : raw).trim()
  if (!s) return {}
  try {
    const v = JSON.parse(s)
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null
  } catch { return null }
}

/** 单条工具结果的正文裁剪（按字节，不切断字符）。 */
export function clipToolResult(text, max = TOOL_RESULT_MAX_BYTES) {
  const s = String(text == null ? '' : text)
  if (Buffer.byteLength(s, 'utf8') <= max) return { text: s, truncated: false }
  /* 按码点累积到预算内，避免把多字节字符切坏。 */
  let out = ''
  let used = 0
  for (const ch of s) {
    const n = Buffer.byteLength(ch, 'utf8')
    if (used + n > max) break
    out += ch
    used += n
  }
  return { text: out + `\n……（正文超过 ${Math.round(max / 1024)}KB，已截断）`, truncated: true }
}

/**
 * 把模型给的路径解析成绝对路径，并判断是否落在工作区/信任目录内。
 * 相对路径按「项目根 → 每个 root 依次试」解析，取第一个真实存在的；
 * 都不存在就按项目根解析（后续读会失败并如实回报）。
 * @returns {{ ok: boolean, path: string, reason?: string }}
 */
export function resolveToolPath(raw, { projectDir = '', trustedDirs = [], exists = defaultExists } = {}) {
  const s = String(raw || '').trim()
  if (!s) return { ok: false, path: '', reason: '路径为空' }
  const roots = [projectDir, ...(trustedDirs || [])].filter(Boolean)
  if (/^([A-Za-z]:[\\/]|\\\\)/.test(s)) {
    const abs = path.normalize(s)
    if (!insideRoots(abs, roots)) return { ok: false, path: abs, reason: '不在项目工作区或信任目录内' }
    return { ok: true, path: abs }
  }
  for (const r of roots) {
    const abs = path.resolve(r, s)
    if (exists(abs)) {
      if (!insideRoots(abs, roots)) continue
      return { ok: true, path: abs }
    }
  }
  const fallback = path.resolve(projectDir || '.', s)
  if (!insideRoots(fallback, roots)) return { ok: false, path: fallback, reason: '不在项目工作区或信任目录内' }
  return { ok: true, path: fallback }
}

function defaultExists(p) {
  try { return fs.statSync(p).isFile() } catch { return false }
}

/** 默认读取器：读 UTF-8 文本；不是普通文件/读不到就返回 error。 */
export function defaultReadFile(absPath) {
  try {
    const st = fs.statSync(absPath)
    if (!st.isFile()) return { error: '不是普通文件' }
    return { path: absPath, size: st.size, content: fs.readFileSync(absPath, 'utf8') }
  } catch (e) {
    const code = String((e && e.code) || (e && e.message) || e)
    return { error: code === 'ENOENT' ? '文件不存在' : code }
  }
}

/**
 * 执行一次工具调用。目前只认 read。
 * @returns {{ callId, name, content, isError, path?, size?, truncated? }}
 */
export function runToolCall(call, { projectDir = '', trustedDirs = [], readFile = defaultReadFile, exists = defaultExists } = {}) {
  const callId = String((call && call.id) || '')
  const name = String((call && call.name) || '')
  const args = parseToolArgs(call && call.arguments)
  if (args === null) {
    return { callId, name, content: `参数不是合法 JSON：${String((call && call.arguments) || '').slice(0, 200)}`, isError: true }
  }
  if (name !== READ_TOOL.name) {
    return { callId, name, content: `没有名为「${name}」的工具（可用：${AGENT_TOOLS.map((t) => t.name).join('、')}）`, isError: true }
  }
  const raw = String(args.path || '').trim()
  if (!raw) return { callId, name, content: 'read 缺少 path 参数', isError: true }
  const r = resolveToolPath(raw, { projectDir, trustedDirs, exists })
  if (!r.ok) return { callId, name, content: `拒绝读取「${raw}」：${r.reason}`, isError: true }
  const got = readFile(r.path)
  if (!got || got.error) return { callId, name, content: `读不到「${raw}」：${(got && got.error) || '未知原因'}`, isError: true }
  const clip = clipToolResult(got.content)
  return {
    callId, name, content: clip.text, isError: false,
    path: got.path || r.path, size: got.size, truncated: clip.truncated,
  }
}

/**
 * 跑「模型要工具 → 执行 → 回灌 → 再问」的循环，直到模型不再调用工具。
 *
 * @param complete  宿主 llmComplete（必须支持 tools 与返回 toolCalls）
 * @param system/user 题面
 * @param tools      工具声明数组（默认 AGENT_TOOLS）
 * @param runCall    执行单次调用：(call) => { callId, name, content, isError }
 * @param maxRounds  工具轮数上限
 * @returns {{ ok, text, toolCalls, toolResults, rounds, usage, finish, reason? }}
 */
export async function askWithTools({
  complete, provider, model, system, user, temperature = 0, timeoutMs = 30000,
  tools = AGENT_TOOLS, runCall, maxRounds = TOOL_LOOP_MAX_ROUNDS,
  maxCallsPerRound = TOOL_MAX_CALLS_PER_ROUND, log = () => {},
} = {}) {
  if (typeof complete !== 'function') return { ok: false, reason: '宿主不支持模型调用', rounds: 0, toolResults: [] }
  let messages = [{ role: 'user', content: [{ type: 'text', text: String(user || '') }] }]
  const toolResults = []
  let completion = null
  let rounds = 0
  for (let round = 0; round <= maxRounds; round++) {
    rounds += 1
    completion = await complete({ provider, model, system, messages, temperature, timeoutMs, tools })
    if (!completion || !completion.ok) return { ...(completion || { ok: false }), rounds, toolResults }
    const calls = (Array.isArray(completion.toolCalls) ? completion.toolCalls : []).slice(0, maxCallsPerRound)
    if (!calls.length) return { ...completion, rounds, toolResults }
    /* 助手消息要带上 tool-call block，适配器据此建立 callId → toolName 映射，
     * 后面 role:'tool' 的结果才能配对（顺序错了会被当成孤立的 tool 消息）。
     * v0.4.113（tp_llm_probe 真机实测修复）：必须带 source！宿主 forAdapter 对每条
     * assistant 消息读 message.source.replayState，foreignAssistant 读 source.provider/model；
     * 缺 source → TypeError → 第二轮「工具结果回灌后再问」稳定 finish.kind=error。
     * 第一轮只有 user 消息不触发，所以只有回灌轮报错。 */
    messages = [...messages, {
      role: 'assistant',
      source: { kind: 'model', provider, model },
      content: calls.map((c) => ({ type: 'tool-call', id: c.id, name: c.name, arguments: c.arguments })),
    }]
    const results = calls.map((c) => {
      const r = typeof runCall === 'function' ? runCall(c) : { callId: c.id, name: c.name, content: '没有执行器', isError: true }
      return { ...r, callId: r.callId || c.id, name: r.name || c.name }
    })
    toolResults.push(...results)
    log(`[llm-tools] 第 ${rounds} 轮：模型调用 ${results.length} 个工具（${[...new Set(results.map((r) => r.name))].join('、')}）`)
    messages = [...messages, ...results.map((r) => ({
      role: 'tool',
      toolCallId: r.callId,
      content: [{ type: 'text', text: String(r.content == null ? '' : r.content) }],
      isError: r.isError === true,
    }))]
  }
  /* 轮数用尽仍在要工具：把最后一次也返回，调用方据此知道「没问出结论」。 */
  return { ...(completion || { ok: false, reason: '工具轮数用尽' }), rounds, toolResults, exhausted: true }
}
