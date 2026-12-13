/**
 * manual-llm.js（v0.4.117）— 插件自有的 OpenAI 兼容模型通道。
 *
 * 为什么要有它：DSH 侧没有智谱 bigmodel.cn 的 provider 线路，走宿主 llm.stream 无法
 * 可靠关闭 glm-4.5 系列的"强制思考"（默认思考时一次极短请求就要 60 秒，会撞超时）。
 * 本模块直接 POST {baseUrl}/chat/completions，能精确控制请求体里的
 * `thinking:{type:"disabled"}`，且不依赖任何宿主 provider 配置或网关行为。
 *
 * 实测（2026-11-24）：glm-4.5-flash 默认思考 max_tokens=64 → 60.3s 且 content 为空；
 * 加 thinking:{type:"disabled"} → 短问答 2.39s、13K 输入摘要 3.87s。
 *
 * 只发 system + user 两条消息，不带 tools：复审/汇总的脚本与材料由调用方预读后
 * 拼进正文（见 autogate.gatherReviewEvidence / summary.summaryMaterial），
 * 这条通道刻意不启用 read 工具，减少工具轮次与 token 消耗。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomBytes } from 'node:crypto'

/**
 * 从宿主凭据文件读取密钥（v0.4.117）。
 * DSH 把 provider 密钥存在 ~/.dsh/.credentials.yaml 的 `refs:` 块里
 * （形如 `  ZAI_CODING_CN_API_KEY: <value>`），进程环境变量里通常没有这些键。
 * manual 通道用 apiKeyEnv 指定键名：先查 process.env，缺失再查这个文件。
 * 只读、不缓存（改凭据后下次请求即生效）；找不到返回 ''，调用方按无密钥处理。
 */
const DSH_CREDENTIALS_FILE = path.join(os.homedir(), '.dsh', '.credentials.yaml')
export function credentialValue(apiKeyEnv, file = DSH_CREDENTIALS_FILE) {
  const name = String(apiKeyEnv || '').trim()
  if (!name) return ''
  if (process.env[name]) return process.env[name]
  try {
    const lines = fs.readFileSync(String(file || DSH_CREDENTIALS_FILE), 'utf8').split(/\r?\n/)
    let inRefs = false
    for (const line of lines) {
      if (/^refs:\s*$/.test(line)) { inRefs = true; continue }
      if (inRefs && /^\S/.test(line)) break // refs 块结束（遇到顶层键）
      if (!inRefs) continue
      const m = /^\s+([A-Za-z0-9_.-]+):\s*(.*)$/.exec(line)
      if (m && m[1] === name) return String(m[2] || '').trim().replace(/^['"]|['"]$/g, '')
    }
  } catch {}
  return ''
}

/** 归一化 manual 配置；返回 null 表示没配全。 */
export function resolveManual(cfg) {
  if (!cfg || typeof cfg !== 'object') return null
  const baseUrl = String(cfg.baseUrl || '').trim().replace(/\/$/, '')
  const model = String(cfg.model || '').trim()
  if (!baseUrl || !model) return null
  return {
    baseUrl, model,
    apiKeyEnv: String(cfg.apiKeyEnv || '').trim(),
    disableThinking: cfg.disableThinking !== false, // 默认关思考；显式 false 才保留
    temperature: Number.isFinite(Number(cfg.temperature)) ? Number(cfg.temperature) : 0,
    maxTokens: Number(cfg.maxTokens) > 0 ? Math.round(Number(cfg.maxTokens)) : 0,
  }
}

/** 调一次 manual 模型。返回 { ok, text, usage, reason? }。绝不抛异常。 */
export async function manualComplete(cfg, { system = '', user = '', timeoutMs = 30000, log = () => {} } = {}) {
  const m = resolveManual(cfg)
  if (!m) return { ok: false, reason: 'manual 模型未配全 baseUrl/model' }
  /* v0.4.117：env 优先，缺失时从 ~/.dsh/.credentials.yaml 的 refs 块读（DSH 密钥多在这里）。 */
  const key = m.apiKeyEnv ? credentialValue(m.apiKeyEnv) : ''
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), Math.max(1000, Number(timeoutMs) || 30000))
  const tag = randomBytes(3).toString('hex')
  const body = {
    model: m.model,
    temperature: m.temperature,
    messages: [
      ...(system ? [{ role: 'system', content: String(system) }] : []),
      { role: 'user', content: String(user || '') },
    ],
    ...(m.disableThinking ? { thinking: { type: 'disabled' } } : {}),
    ...(m.maxTokens ? { max_tokens: m.maxTokens } : {}),
  }
  try {
    const res = await fetch(`${m.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(key ? { Authorization: `Bearer ${key}` } : {}) },
      body: JSON.stringify(body),
      signal: controller.signal,
    })
    const data = await res.json().catch(() => ({}))
    const msg = data && data.choices && data.choices[0] && data.choices[0].message
    const text = String((msg && msg.content) || '')
    if (!res.ok || !text) {
      return { ok: false, reason: `manual HTTP ${res.status}: ${String((data && data.error && data.error.message) || '').slice(0, 200)}` }
    }
    const u = data && data.usage
    const usage = u ? {
      inputTokens: Number(u.prompt_tokens) || 0,
      outputTokens: Number(u.completion_tokens) || 0,
      cacheReadTokens: Number(u.prompt_tokens_details && u.prompt_tokens_details.cached_tokens) || 0,
      cacheWriteTokens: 0,
      estimated: false,
    } : null
    log(`[manual-llm] ${tag} ${m.model} 成功（input=${usage ? usage.inputTokens : '?'} cached=${usage ? usage.cacheReadTokens : '?'} thinking=${m.disableThinking ? 'disabled' : 'on'}）`)
    return { ok: true, text, usage, model: m.model, thinking: m.disableThinking ? 'disabled' : 'on' }
  } catch (error) {
    return { ok: false, reason: `manual 调用失败：${String(error && error.message || error)}` }
  } finally {
    clearTimeout(timer)
  }
}
