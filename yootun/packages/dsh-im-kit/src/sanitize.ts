/**
 * 错误净化缺省预设清单：`dsh-im-router`（会话路由失败回复）与
 * `dsh-im-output-text`（纯文本渲染出错轮次）共享的 `sanitizeErrorPresets`
 * 缺省值。清单里的 agent 预设直接面向端用户回复（当前部署即微信视频工作流
 * 在聊天里出结果），原始轮次错误可能携带内部标识或上游文本，因此这两个渲染
 * 位缺省只回固定提示句。预设 id 由 `dsh-im-weixin-video` 的 Config 定义并
 * 可改配；共享缺省住本库（同 `WORKING_REACTIONS` 口径），业务插件的 Config
 * 按工厂引用取新数组，预设 id 不进业务插件源码。清单外的预设保持「前缀 +
 * 原始错误」的既有回复。
 * @module @yootun/dsh-im-kit/src/sanitize
 */

/**
 * The shared `sanitizeErrorPresets` default of the router and the text renderer:
 * agent presets whose errored turns answer end users with a fixed hint line
 * instead of the raw error text.
 * @returns a fresh array per call, so schema instances never share one mutable list.
 */
export function defaultSanitizeErrorPresets(): string[] {
  return ['yootun-weixin-video']
}
