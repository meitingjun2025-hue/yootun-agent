/**
 * 工作流解析纯函数：按会话选择或默认版本选出工作流，并把步骤、默认参数与
 * 提示词原文组装成工具只读输出。解析不改写、不截断任何部署配置内容。
 * @module
 */
import type { ToolsConfig, WorkflowDefaults, WorkflowStep, WorkflowVersion } from './config.ts'
import { MediaWorkflowError } from './errors.ts'

/** 工具所需的当前版本投影。 */
export interface ResolvedWorkflow {
  /** 版本 id 与展示名。 */
  version: { id: string; name: string }
  /** 从 1 开始的步骤顺序。 */
  steps: { index: number; key: string; label: string; hint: string }[]
  /** 收图顺序独立于生成请求中的参考图顺序。 */
  collectionGroups?: WorkflowVersion['collectionGroups']
  /** 任务默认参数。 */
  defaults: WorkflowDefaults
  /** 提示词原文。 */
  prompt: string
}

/** 版本选择的只读投影。 */
export interface WorkflowVersionChoice {
  /** 版本 id。 */
  id: string
  /** 展示名。 */
  name: string
}

/**
 * 列出配置内全部可选版本，顺序与配置声明一致。
 * @param config - 已解析的工作流配置。
 * @returns 版本 id 与展示名。
 */
export function listWorkflowVersions(config: ToolsConfig): WorkflowVersionChoice[] {
  return config.versions.map(version => ({ id: version.id, name: version.name }))
}

/**
 * 选出并投影工作流版本；versionId 缺省时取默认版本。
 * @param config - 已解析的工作流配置。
 * @param versionId - 会话已选择的版本 id。
 * @returns 步骤顺序、默认参数与提示词原文。
 * @throws `workflow_not_configured` 表示版本不存在；`workflow_invalid` 或 `prompt_empty` 表示版本结构不可用。
 */
export function resolveWorkflow(config: ToolsConfig, versionId?: string): ResolvedWorkflow {
  const id = versionId ?? config.defaultVersion
  const version = config.versions.find(candidate => candidate.id === id)
  if (version === undefined) throw new MediaWorkflowError('workflow_not_configured')
  if (version.steps.length === 0) throw new MediaWorkflowError('workflow_invalid', 'workflow has no steps')
  if (version.promptTemplate.trim() === '') throw new MediaWorkflowError('prompt_empty')
  const steps: WorkflowStep[] = version.steps
  return {
    version: { id: version.id, name: version.name },
    steps: steps.map((step, position) => ({ index: position + 1, ...step })),
    ...(version.collectionGroups?.length ? { collectionGroups: version.collectionGroups } : {}),
    defaults: { ...version.defaults },
    prompt: version.promptTemplate,
  }
}
