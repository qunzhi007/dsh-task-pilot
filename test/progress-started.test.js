/**
 * progress-started.test.js — hasTaskStarted() 从未开工任务判定（node:test，v0.4.159）。
 *
 * 意图：新建任务默认继承同项目共享的 docs/进度.md，hydrate() 会把别的任务写下的
 * 进度标记与全文水位灌进新任务的 runtime。绝不能用 contentHash/contentLength
 * 这类可能被污染的字段判断"是否开工"，只能用 lastInjectedAt / round / sessionRound。
 *
 * 双模式：node:test 注册 + runAll() 沙箱内直跑。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { hasTaskStarted } from '../lib/progress.js'

export const CASES = [
  ['全新 runtime（全 0/空）未开工', () => {
    assert.equal(hasTaskStarted({}), false)
    assert.equal(hasTaskStarted({
      round: 0, index: 0, sessionRound: 0,
      contentHash: '', contentLength: 0,
      lastInjectedAt: '', lastTurnEndAt: '', doneAt: '',
    }), false)
  }],
  ['有 sessionId 但从未派发仍未开工（截图场景）', () => {
    assert.equal(hasTaskStarted({
      sessionId: 'session-a1f133a1', phase: 'idle', runStatus: 'stopped',
      round: 0, index: 0, sessionRound: 0, lastInjectedAt: '',
    }), false)
  }],
  ['被 hydrate 灌入脏 contentHash/contentLength 仍未开工（回归核心）', () => {
    assert.equal(hasTaskStarted({
      round: 0, sessionRound: 0, lastInjectedAt: '',
      contentHash: '9331249cde324ae4a9da1a12c870ad92', contentLength: 44200,
    }), false)
  }],
  ['仅 doneAt 或 lastTurnEndAt 不足以判定开工', () => {
    assert.equal(hasTaskStarted({ doneAt: '2026-12-13T03:30:56.250Z' }), false)
    assert.equal(hasTaskStarted({ lastTurnEndAt: '2026-12-13T03:30:56.250Z' }), false)
  }],
  ['真正派发过（lastInjectedAt 非空）→ 已开工', () => {
    assert.equal(hasTaskStarted({ round: 0, lastInjectedAt: '2026-12-13T03:33:10.615Z' }), true)
  }],
  ['round > 0 → 已开工', () => {
    assert.equal(hasTaskStarted({ round: 1, lastInjectedAt: '' }), true)
  }],
  ['sessionRound > 0 → 已开工', () => {
    assert.equal(hasTaskStarted({ sessionRound: 2 }), true)
  }],
  ['空值/undefined 容错', () => {
    assert.equal(hasTaskStarted(), false)
    assert.equal(hasTaskStarted(null), false)
  }],
]

for (const [name, fn] of CASES) test(name, fn)

export async function runAll() {
  let passed = 0
  for (const [name, fn] of CASES) {
    await fn()
    passed++
    console.log(`PASS ${name}`)
  }
  console.log(`=== progress-started: ${passed} passed, 0 failed ===`)
  return passed
}
