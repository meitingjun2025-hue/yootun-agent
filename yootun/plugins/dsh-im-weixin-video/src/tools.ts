/**
 * W1 只读工具装配：`im_workflow_spec` 返回步骤与默认参数，`im_video_prompt`
 * 返回配置中的提示词原文。两个工具都不接受模型入参，错误路径使用稳定码。
 * @module
 */
import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { Context } from '@deepseek-ai/cordis'
import type { Config } from './config.ts'
import { MediaWorkflowError, messageOf, type MediaWorkflowErrorCode } from './errors.ts'
import type { ResolvedWorkflow } from './workflow.ts'

/** W1 只读工具可能返回的错误码。 */
type WorkflowToolErrorCode = Extract<MediaWorkflowErrorCode, 'workflow_not_configured' | 'workflow_invalid' | 'prompt_empty'>
import { resolveWorkflow } from './workflow.ts'

/** 工具稳定错误投影。 */
export interface WorkflowToolError {
  /** 失败标记。 */
  ok: false
  /** 稳定错误体。 */
  error: { code: WorkflowToolErrorCode; message: string }
}

/** `im_workflow_spec` 的成功输出。 */
export interface WorkflowSpecSuccess {
  /** 成功标记。 */
  ok: true
  /** 当前版本、步骤与默认参数。 */
  version: {
    id: string
    name: string
    steps: { index: number; key: string; label: string; hint: string }[]
    defaults: {
      duration: number
      resolution: string
      ratio: string
      generateAudio: boolean
      watermark: boolean
    }
  }
}

/** `im_video_prompt` 的成功输出。 */
export interface WorkflowPromptSuccess {
  /** 成功标记。 */
  ok: true
  /** 提示词原文。 */
  prompt: string
}

/** 工作流步骤的输出 schema。 */
const workflowStepValue = {
  type: 'object',
  additionalProperties: false,
  properties: {
    index: { type: 'integer', required: true, description: 'One-based image number.' },
    key: { type: 'string', required: true, description: 'Stable step key.' },
    label: { type: 'string', required: true, description: 'Step label.' },
    hint: { type: 'string', required: true, description: 'Visual details to collect.' },
  },
} as const

/** 工作流默认参数的输出 schema。 */
const workflowDefaultsValue = {
  type: 'object',
  additionalProperties: false,
  properties: {
    duration: { type: 'integer', required: true, description: 'Configured video duration in seconds.' },
    resolution: { type: 'string', required: true, description: 'Configured resolution.' },
    ratio: { type: 'string', required: true, description: 'Configured aspect ratio.' },
    generateAudio: { type: 'boolean', required: true, description: 'Whether audio generation is enabled.' },
    watermark: { type: 'boolean', required: true, description: 'Whether a watermark is enabled.' },
  },
} as const

/** 工作流工具共用的稳定错误 schema。 */
const workflowErrorValue = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ok: { type: 'boolean', const: false, required: true },
    error: {
      type: 'object',
      additionalProperties: false,
      required: true,
      properties: {
        code: {
          oneOf: [
            { type: 'string', const: 'workflow_not_configured' },
            { type: 'string', const: 'workflow_invalid' },
            { type: 'string', const: 'prompt_empty' },
          ],
          required: true,
        },
        message: { type: 'string', required: true },
      },
    },
  },
} as const

/** `im_workflow_spec` 的输出 schema。 */
const workflowSpecOutput = {
  oneOf: [
    {
      type: 'object',
      additionalProperties: false,
      properties: {
        ok: { type: 'boolean', const: true, required: true },
        version: {
          type: 'object',
          additionalProperties: false,
          required: true,
          properties: {
            id: { type: 'string', required: true },
            name: { type: 'string', required: true },
            steps: { type: 'array', items: workflowStepValue, required: true },
            defaults: workflowDefaultsValue,
          },
        },
      },
    },
    workflowErrorValue,
  ],
} as const

/** `im_video_prompt` 的输出 schema。 */
const workflowPromptOutput = {
  oneOf: [
    {
      type: 'object',
      additionalProperties: false,
      properties: {
        ok: { type: 'boolean', const: true, required: true },
        prompt: { type: 'string', required: true },
      },
    },
    workflowErrorValue,
  ],
} as const

/**
 * 判断无入参工具是否真的没有收到额外字段。
 * @param args - 工具入参对象。
 * @returns 无自有字段时为 true。
 */
function isEmptyInput(args: object): boolean {
  return Object.keys(args).length === 0
}

/**
 * 将内部失败收敛为工具稳定错误；未知异常不回显原始消息。
 * @param error - 工作流解析抛出的异常。
 * @returns `{ ok: false }` 形态的稳定输出。
 */
function failureOf(error: unknown): WorkflowToolError {
  if (error instanceof MediaWorkflowError) {
    const { code } = error
    if (code === 'workflow_not_configured' || code === 'workflow_invalid' || code === 'prompt_empty') {
      return { ok: false, error: { code, message: messageOf(code) } }
    }
  }
  return { ok: false, error: { code: 'workflow_invalid', message: messageOf('workflow_invalid') } }
}

/**
 * 计算 `im_workflow_spec` 的完整结果。
 * @param config - 已校验的工作流配置。
 * @returns 成功投影或稳定错误。
 */
export async function runWorkflowSpec(config: Config, args: object = {}): Promise<WorkflowSpecSuccess | WorkflowToolError> {
  try {
    if (!isEmptyInput(args)) throw new MediaWorkflowError('workflow_invalid', 'workflow tool received input')
    const workflow: ResolvedWorkflow = resolveWorkflow(config)
    return { ok: true, version: { id: workflow.version.id, name: workflow.version.name, steps: workflow.steps, defaults: workflow.defaults } }
  } catch (error: unknown) {
    return failureOf(error)
  }
}

/**
 * 计算 `im_video_prompt` 的完整结果。
 * @param config - 已校验的工作流配置。
 * @returns 提示词原文或稳定错误。
 */
export async function runWorkflowPrompt(config: Config, args: object = {}): Promise<WorkflowPromptSuccess | WorkflowToolError> {
  try {
    if (!isEmptyInput(args)) throw new MediaWorkflowError('workflow_invalid', 'workflow tool received input')
    const workflow = resolveWorkflow(config)
    return { ok: true, prompt: workflow.prompt }
  } catch (error: unknown) {
    return failureOf(error)
  }
}

/**
 * 创建 W1 的两个只读工具定义；注册交给插件 scope。
 * @param config - 已校验的工作流配置。
 * @returns registry-ready 工具定义。
 */
export function workflowTools(config: Config): ToolDefinition[] {
  const render = (_args: object, value: unknown): [{ type: 'text'; text: string }] => {
    return [{ type: 'text', text: JSON.stringify(value) }]
  }
  const emptyParameters = {} as const
  return [
    defineTool({
      name: 'im_workflow_spec',
      description: 'Read the configured workflow steps and default video parameters.',
      parameters: emptyParameters,
      output: { schema: workflowSpecOutput, render },
      isConcurrencySafe: () => true,
      execute: (args) => runWorkflowSpec(config, args),
    }),
    defineTool({
      name: 'im_video_prompt',
      description: 'Read the exact configured prompt text to copy into a video task.',
      parameters: emptyParameters,
      output: { schema: workflowPromptOutput, render },
      isConcurrencySafe: () => true,
      execute: (args) => runWorkflowPrompt(config, args),
    }),
  ]
}

/**
 * 在持有 `tools` 服务的插件 scope 上注册 W1 工具。
 * @param ctx - 已注入 tools 的插件 scope。
 * @param config - 已校验的工作流配置。
 * @returns nothing；注册效果随 scope 卸载。
 */
export function registerWorkflowTools(ctx: Context, config: Config): void {
  for (const tool of workflowTools(config)) ctx.tools.register(tool)
}
