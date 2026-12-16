/**
 * 微信视频工作流的稳定错误面：工具层只返回附录 E 中的错误码，不把内部配置
 * 内容或路径回显给模型。
 * @module
 */

/** 全部已规划工作流错误码；后续阶段只消费对应成员，不新增运行时别名。 */
export type MediaWorkflowErrorCode =
  | 'workflow_not_configured'
  | 'workflow_invalid'
  | 'prompt_empty'
  | 'im_bot_unresolved'
  | 'media_not_found'
  | 'media_expired'
  | 'media_too_large'
  | 'media_unsupported'
  | 'stage_failed'
  | 'staged_not_found'
  | 'staged_expired'
  | 'upload_failed'
  | 'uploader_not_configured'
  | 'wait_invalid'
  | 'wait_aborted'
  | 'video_too_large'
  | 'download_failed'
  | 'send_refused'
  | 'stale_revision'
  | 'confirmation_required'
  | 'identity_changed'
  | 'draft_incomplete'
  | 'task_ambiguous'
  | 'storage_unavailable'
  | 'submission_uncertain'
  | 'delivery_uncertain'

/** 每个错误码对应的模型可见静态短句；静态文案不含内部路径、URL 或提示词全文。 */
const MESSAGES: Readonly<Record<MediaWorkflowErrorCode, string>> = Object.freeze({
  workflow_not_configured: 'Workflow is not configured.',
  workflow_invalid: 'Workflow configuration is invalid.',
  prompt_empty: 'Workflow prompt is empty.',
  im_bot_unresolved: 'The WeChat bot identity could not be resolved.',
  media_not_found: 'Media was not found.',
  media_expired: 'Media has expired.',
  media_too_large: 'Media exceeds the configured size limit.',
  media_unsupported: 'Media type is not supported.',
  stage_failed: 'Media could not be staged.',
  staged_not_found: 'Staged media was not found.',
  staged_expired: 'Staged media has expired.',
  upload_failed: 'Media upload failed.',
  uploader_not_configured: 'The upload service is not configured.',
  wait_invalid: 'Wait duration is invalid.',
  wait_aborted: 'The wait was aborted.',
  video_too_large: 'The video exceeds the configured size limit.',
  download_failed: 'The video could not be downloaded.',
  send_refused: 'The video could not be sent.',
  stale_revision: 'The confirmation no longer matches the current draft.',
  confirmation_required: 'The user must confirm the shown summary first.',
  identity_changed: 'The session identity no longer matches the original operation.',
  draft_incomplete: 'The draft is missing required media.',
  task_ambiguous: 'The target task could not be identified uniquely.',
  storage_unavailable: 'The operation store is unavailable.',
  submission_uncertain: 'Whether the submission reached the server is unknown.',
  delivery_uncertain: 'Whether the delivery reached the user is unknown.',
})

/**
 * 读取错误码的模型可见静态短句。
 * @param code - 稳定错误码。
 * @returns 不含内部细节的英文短句。
 */
export function messageOf(code: MediaWorkflowErrorCode): string {
  return MESSAGES[code]
}

/** 工作流内部失败；工具层统一捕获并投影为稳定错误输出。 */
export class MediaWorkflowError extends Error {
  /** 稳定错误码，附录 E 中的唯一标识。 */
  readonly code: MediaWorkflowErrorCode

  /**
   * 创建一个带稳定码的工作流错误。
   * @param code - 附录 E 中的错误码。
   * @param message - 可选内部日志信息；工具输出改用静态短句。
   */
  constructor(code: MediaWorkflowErrorCode, message?: string) {
    super(message ?? messageOf(code))
    this.name = 'MediaWorkflowError'
    this.code = code
  }
}
