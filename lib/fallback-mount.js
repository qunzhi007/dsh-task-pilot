/**
 * fallback-mount.js — 任务模型失败切换的宿主挂载占位层（docs/19 T-79）。
 *
 * 历史：v0.4.84 批次 B2 曾在这里通过 agent/request-error 钩子原地切换模型并返回
 * {kind:'retry'} 让 DSH 重发。真机发现这个做法让任务模型整轮重做，且切换不当场生效、
 * 填多个备选会跳过前面的、换过去后不切回（docs/24 §0）。
 *
 * T-79 起，切换逻辑由引擎在轮末统一处理（见 task-fallback.js）：本挂载的两个钩子
 * 只把控制权交还下游 next()，不再动模型、不再记 episode。保留本文件是为了 index.js
 * 的挂载点和 setRuntimeResolver 调用不变——挂载结构 T-79 不动。
 */
export function createFallbackMount() {
  /** 下游先跑完再交还；T-79 起本层不再切换模型。 */
  async function onRequestError(payload, next) {
    return next()
  }

  /** 真人消息复位：T-79 起本层不再持有 episode，直接交还。 */
  async function onPreStep(context, next) {
    return next()
  }

  function setRuntimeResolver(_fn) { /* T-79 起无运行时依赖，保留空实现兼容 index.js 调用 */ }

  return { onRequestError, onPreStep, setRuntimeResolver }
}
