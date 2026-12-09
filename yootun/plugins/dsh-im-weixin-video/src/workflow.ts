/**
 * 工作流解析纯函数：从配置中选出默认版本，并把步骤、默认参数与提示词原文
 * 组装成工具只读输出。解析不改写、不截断任何部署配置内容。
 * @module
 */
import type { ToolsConfig, WorkflowDefaults, WorkflowStep } from './config.ts'
import { MediaWorkflowError } from './errors.ts'

/** 工具所需的当前版本投影。 */
export interface ResolvedWorkflow {
  /** 默认版本 id 与展示名。 */
  version: { id: string; name: string }
  /** 从 1 开始的步骤顺序。 */
  steps: { index: number; key: string; label: string; hint: string }[]
  /** 任务默认参数。 */
  defaults: WorkflowDefaults
  /** 提示词原文。 */
  prompt: string
}

/**
 * 选出并投影默认工作流版本。
 * @param config - 已解析的工作流配置。
 * @returns 步骤顺序、默认参数与提示词原文。
 * @throws `workflow_not_configured` 表示默认版本不存在；`workflow_invalid` 或 `prompt_empty` 表示版本结构不可用。
 */
export function resolveWorkflow(config: ToolsConfig): ResolvedWorkflow {
  const version = config.versions.find(candidate => candidate.id === config.defaultVersion)
  if (version === undefined) throw new MediaWorkflowError('workflow_not_configured')
  if (version.steps.length === 0) throw new MediaWorkflowError('workflow_invalid', 'workflow has no steps')
  if (version.promptTemplate.trim() === '') throw new MediaWorkflowError('prompt_empty')
  const steps: WorkflowStep[] = version.steps
  return {
    version: { id: version.id, name: version.name },
    steps: steps.map((step, position) => ({ index: position + 1, ...step })),
    defaults: { ...version.defaults },
    prompt: version.promptTemplate,
  }
}
