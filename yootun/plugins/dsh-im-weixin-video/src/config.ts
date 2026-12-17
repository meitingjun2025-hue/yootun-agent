/**
 * 微信视频工作流的部署配置：插件按 `role` 分成根级策略与专用 preset 工具两个
 * 加载角色；结构越界在 Config 解析或加载期交叉校验中 fail-closed。
 * @module
 */
import z from '@deepseek-ai/schemastery'
import { assertNever } from '@deepseek-ai/dsh-util-values'

/**
 * 轮询间隔可取的最大整秒数：换算成毫秒后不得超过 Node 定时器可表达的最大延迟
 * （2147483647 毫秒）。配置校验与冻结预算的持久化校验共用同一口径，超过即拒
 * 绝，不在恢复时把超长延迟交给计时器溢出成 1ms 提前查询。
 */
export const MAX_POLL_INTERVAL_SECONDS = 2_147_483

/** 一个工作流步骤；顺序与提示词中的「图N」一致。 */
export interface WorkflowStep {
  /** 配置内稳定键，例如 scene 或 front。 */
  key: string
  /** 展示标签，例如「图1 空场景」。 */
  label: string
  /** 收图提示，说明该步骤应关注的画面要点。 */
  hint: string
}

/** 视频任务默认参数。 */
export interface WorkflowDefaults {
  /** 时长秒数；-1 表示跟随服务端默认，其余可为 4–15。 */
  duration: number
  /** 分辨率枚举。 */
  resolution: '480p' | '720p'
  /** 画面比例；非空字符串，由部署与服务端契约约定。 */
  ratio: string
  /** 是否生成音频。 */
  generateAudio: boolean
  /** 是否加水印。 */
  watermark: boolean
}

/** 一个可配置工作流版本。 */
export interface WorkflowVersion {
  /** 全局唯一版本 id。 */
  id: string
  /** 展示名。 */
  name: string
  /** 生成请求中的参考图顺序。 */
  steps: WorkflowStep[]
  /** 按收图顺序划分的步骤键与各组指引；省略时一次收齐。 */
  collectionGroups?: { keys: string[]; guide: string }[]
  /** 逐字返回给模型的提示词模板。 */
  promptTemplate: string
  /** 创建任务时使用的默认参数。 */
  defaults: WorkflowDefaults
  /** 覆盖示例图的 https 地址；不配置时「发送指引」前发送随插件分发的内置示例图。 */
  exampleImageUrl?: string
}

/** 本地暂存配置；W1 只声明契约，W2 消费。 */
export interface StagingConfig {
  /** 覆盖根目录；空串表示运行时解析 $DSH_HOME/yootun/im/staging。 */
  dir: string
  /** 暂存存活时长。 */
  ttlMs: number
  /** 单个媒体明文上限。 */
  maxBytes: number
}

/** 轮询等待配置；W1 只声明契约，W3 消费。 */
export interface WaitConfig {
  /** 单次等待下限。 */
  minSeconds: number
  /** 单次等待上限。 */
  maxSeconds: number
  /** 默认轮询间隔。 */
  pollIntervalSeconds: number
  /** 默认轮询次数上限。 */
  maxPolls: number
  /** 首段用尽后的续查间隔；缺省时解析阶段收敛到 `[pollIntervalSeconds, maxSeconds]`。 */
  continuationIntervalSeconds?: number
  /** 续查次数上限；缺省时解析阶段取 {@link WaitConfig.continuationIntervalSeconds} 的建议值口径。 */
  continuationMaxPolls?: number
}

/** 视频任务创建通道与模型；由宿主写入创建请求，不得由对话模型提供。 */
export interface GenerationTargetConfig {
  /** 服务端生成通道。 */
  channel: string
  /** 服务端模型名；与聊天模型无关。 */
  model: string
}

/** 恢复记录保留设置；根级 policy 角色消费。 */
export interface RecoveryConfig {
  /** 一条生成记录的最长保留时间。 */
  recordTtlMs: number
  /** 未受理原请求载荷的最长保留时间；不得长于 recordTtlMs。 */
  requestTtlMs: number
  /** 过期清扫周期。 */
  sweepIntervalMs: number
  /** 单会话最多保留的记录数；容量满时先清可清记录，否则拒绝新写。 */
  maxRecordsPerSession: number
}

/** 视频下载与发送配置；W1 只声明契约，W3 消费。 */
export interface SendConfig {
  /** 下载上限；实际发送时仍与适配器上限取较小值。 */
  maxBytes: number
  /** 下载与发送的总预算。 */
  timeoutMs: number
}

/** 专用 preset 与自动批准目标；根级 policy 角色消费。 */
export interface ApprovalConfig {
  /** 策略命中的 agent preset。 */
  preset: string
  /** 需自动批准的 MCP 工具公共名。 */
  toolName: string
}

/** 静默收集与判定看门狗设置；根级 policy 角色消费。 */
export interface CollectConfig {
  /** 最后一张图之后的静默窗口。 */
  windowMs: number
  /** 单轮图片数量上限。 */
  maxItems: number
  /** 判定 turn 等待批量提交的看门狗时长。 */
  judgeTimeoutMs: number
}

/** 根级 policy 角色配置。 */
export interface PolicyConfig {
  /** 插件加载角色判别值。 */
  role: 'policy'
  /** 专用 preset 与审批目标设置。 */
  approval: ApprovalConfig
  /** 宿主编排开关；缺省启用。关闭时 tools 角色保持旧模型编排工具，仅供旧基线测试。 */
  orchestration?: boolean
  /** 多图静默收集设置。 */
  collect: CollectConfig
  /** 恢复记录保留设置；schema 缺省填推荐值，手装配置缺席时装配层回落同一组默认。 */
  recovery?: RecoveryConfig | undefined
}

/** 专用 preset 内 tools 角色配置。 */
export interface ToolsConfig {
  /** 插件加载角色判别值。 */
  role: 'tools'
  /** 可用工作流版本。 */
  versions: WorkflowVersion[]
  /** 默认版本 id，必须存在于 versions。 */
  defaultVersion: string
  /** 本地暂存设置。 */
  staging: StagingConfig
  /** 轮询等待设置。 */
  wait: WaitConfig
  /** 视频发送设置。 */
  send: SendConfig
  /** 创建通道与模型；由宿主冻结进创建请求。 */
  generation: GenerationTargetConfig
}

/** 插件解析后的配置。 */
export type Config = PolicyConfig | ToolsConfig

/** 解析完成后的等待配置：续查两成员已由 {@link assertConfig} 补齐运行值。 */
export interface ResolvedWait extends Omit<WaitConfig, 'continuationIntervalSeconds' | 'continuationMaxPolls'> {
  /** 首段用尽后的续查间隔。 */
  continuationIntervalSeconds: number
  /** 续查次数上限。 */
  continuationMaxPolls: number
}

/**
 * 返回续查参数已补齐的等待配置；`assertConfig` 之后就绪，缺席说明调用顺序错误。
 * @param config - 已通过 {@link assertConfig} 的 tools 配置。
 * @returns 续查成员为确定值的等待配置。
 */
export function resolvedWaitOf(config: ToolsConfig): ResolvedWait {
  const { continuationIntervalSeconds, continuationMaxPolls } = config.wait
  if (continuationIntervalSeconds === undefined || continuationMaxPolls === undefined) {
    throw new Error('yootun-im-weixin-video: wait continuation settings must be resolved before use')
  }
  return { ...config.wait, continuationIntervalSeconds, continuationMaxPolls }
}

function positiveInteger(): ReturnType<typeof z.natural> {
  return z.natural().min(1)
}

const policySchema = z.object({
  role: z.const('policy').required(),
  approval: z.object({
    preset: z.string().min(1).default('yootun-weixin-video'),
    toolName: z.string().min(1).default('mcp__yootun-agent__yootun_video_task_create'),
  }).required(),
  // 宿主编排开关；缺省 true。旧基线测试显式传 false 回到旧模型编排工具。
  orchestration: z.boolean().default(true),
  collect: z.object({
    windowMs: z.number().step(1).min(500).max(10_000).default(2_500),
    maxItems: z.number().step(1).min(5).max(9).default(9),
    judgeTimeoutMs: z.number().step(1).min(10_000).max(600_000).default(90_000),
  }).default({ windowMs: 2_500, maxItems: 9, judgeTimeoutMs: 90_000 }),
  recovery: z.object({
    recordTtlMs: positiveInteger().role('ms').default(86_400_000),
    requestTtlMs: positiveInteger().role('ms').default(7_200_000),
    sweepIntervalMs: positiveInteger().role('ms').default(60_000),
    maxRecordsPerSession: positiveInteger().default(32),
  }).default({ recordTtlMs: 86_400_000, requestTtlMs: 7_200_000, sweepIntervalMs: 60_000, maxRecordsPerSession: 32 }),
}).description('微信多图生视频策略设置')

const toolsSchema = z.object({
  role: z.const('tools').required(),
  versions: z.array(z.object({
    id: z.string().min(1).required(),
    name: z.string().min(1).required(),
    steps: z.array(z.object({
      key: z.string().min(1).required(),
      label: z.string().min(1).required(),
      hint: z.string().min(1).required(),
    })).min(1).required(),
    collectionGroups: z.array(z.object({
      keys: z.array(z.string().min(1)).min(1).required(),
      guide: z.string().min(1).required(),
    })),
    promptTemplate: z.string().min(1).required(),
    exampleImageUrl: z.string().pattern(/^https:\/\/\S+$/u).description('覆盖示例图的 https 地址；不配置时「发送指引」前发送随插件分发的内置示例图。'),
    defaults: z.object({
      duration: z.union([-1, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15] as const).required(),
      resolution: z.union(['480p', '720p'] as const).required(),
      ratio: z.string().min(1).required(),
      generateAudio: z.boolean().required(),
      watermark: z.boolean().required(),
    }).required(),
  })).min(1).required(),
  defaultVersion: z.string().min(1).default('car-ad'),
  staging: z.object({
    dir: z.string().default(''),
    ttlMs: positiveInteger().default(7200000),
    maxBytes: positiveInteger().default(10485760),
  }).default({ dir: '', ttlMs: 7200000, maxBytes: 10485760 }),
  wait: z.object({
    minSeconds: positiveInteger().default(1),
    maxSeconds: positiveInteger().default(30),
    pollIntervalSeconds: positiveInteger().default(10),
    maxPolls: positiveInteger().default(36),
    // 续查两成员保持可选：缺省与显式提供的校验路径不同，由 assertToolsConfig 区分。
    continuationIntervalSeconds: positiveInteger(),
    continuationMaxPolls: positiveInteger(),
  }).default({
    minSeconds: 1,
    maxSeconds: 30,
    pollIntervalSeconds: 10,
    maxPolls: 36,
  }),
  send: z.object({
    maxBytes: positiveInteger().default(10485760),
    timeoutMs: positiveInteger().role('ms').default(120000),
  }).default({ maxBytes: 10485760, timeoutMs: 120000 }),
  generation: z.object({
    channel: z.string().min(1).default('ark'),
    model: z.string().min(1).default('doubao-seedance-2-0-mini-260615'),
  }).default({ channel: 'ark', model: 'doubao-seedance-2-0-mini-260615' }),
}).description('微信多图生视频工作流设置')

/** 插件 Config schema；字段级越界在加载期由 schemastery 拒绝。 */
export const Config = z.union([policySchema, toolsSchema]).description('微信多图生视频插件角色设置')

/**
 * 校验 Config schema 表达不了的字段级枚举与交叉关系，并把 tools 角色的可选续查
 * 参数解析为运行值；在插件 apply 首行调用。
 * 续查间隔缺省时把建议值 30 秒约束到 `[pollIntervalSeconds, maxSeconds]`（旧配置
 * 可加载），显式提供但越界则加载即报错，不在运行时默默修正。
 * @param config - 已由 {@link Config} 解析的配置；tools 角色的可选续查成员就地补齐。
 * @throws 当 policy 审批目标为空、恢复保留期交叉非法、duration 不是 -1 或 4–15、默认版本缺失、版本 id 重复、提示词模板只有空白，或等待范围、轮询总预算与定时器可表达延迟的交叉校验失败时。
 */
export function assertConfig(config: Config): void {
  switch (config.role) {
    case 'policy': {
      if (config.approval.preset.trim() === '' || config.approval.toolName.trim() === '') {
        throw new Error('yootun-im-weixin-video: approval.preset and approval.toolName must not be blank')
      }
      assertCollectConfig(config.collect)
      assertRecoveryConfig(config.recovery)
      return
    }
    case 'tools': {
      assertToolsConfig(config)
      return
    }
    default: assertNever(config)
  }
}

/**
 * 校验恢复记录保留设置的交叉关系。
 * @param recovery - policy 配置中的恢复设置。
 * @returns nothing。
 * @throws 当原请求保留期长于记录期时。
 */
function assertRecoveryConfig(recovery: RecoveryConfig | undefined): void {
  if (recovery === undefined) return
  if (recovery.requestTtlMs > recovery.recordTtlMs) {
    throw new Error('yootun-im-weixin-video: recovery.requestTtlMs must not exceed recovery.recordTtlMs')
  }
  if (recovery.maxRecordsPerSession < 1) {
    throw new Error('yootun-im-weixin-video: recovery.maxRecordsPerSession must be a positive integer')
  }
}

/**
 * 校验 schema 之后仍需保证的收集范围，使部署可变量保持显式契约。
 * @param collect - policy 配置中的收集设置。
 * @returns nothing。
 * @throws 当窗口、单轮上限或看门狗时长超出部署契约时。
 */
function assertCollectConfig(collect: CollectConfig): void {
  assertRange('collect.windowMs', collect.windowMs, 500, 10_000)
  assertRange('collect.maxItems', collect.maxItems, 5, 9)
  assertRange('collect.judgeTimeoutMs', collect.judgeTimeoutMs, 10_000, 600_000)
}

/**
 * 校验一个整数部署值处于闭区间内。
 * @param path - 字段路径。
 * @param value - 实际配置值。
 * @param min - 最小值。
 * @param max - 最大值。
 * @returns nothing。
 * @throws 当值不是安全整数或超出闭区间时。
 */
function assertRange(path: string, value: number, min: number, max: number): void {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`yootun-im-weixin-video: ${path} ${JSON.stringify(value)} must be between ${min} and ${max}`)
  }
}

function assertToolsConfig(config: ToolsConfig): void {
  const seen = new Set<string>()
  for (const [index, version] of config.versions.entries()) {
    if (version.id.trim() === '') {
      throw new Error(`yootun-im-weixin-video: versions[${index}].id must not be blank`)
    }
    if (version.name.trim() === '') {
      throw new Error(`yootun-im-weixin-video: versions[${index}].name must not be blank`)
    }
    if (seen.has(version.id)) {
      throw new Error(`yootun-im-weixin-video: versions[${index}].id ${JSON.stringify(version.id)} is declared more than once`)
    }
    seen.add(version.id)
    if (version.steps.length === 0) {
      throw new Error(`yootun-im-weixin-video: versions[${index}].steps must contain at least one step`)
    }
    for (const [stepIndex, step] of version.steps.entries()) {
      for (const field of ['key', 'label', 'hint'] as const) {
        if (step[field].trim() === '') {
          throw new Error(`yootun-im-weixin-video: versions[${index}].steps[${stepIndex}].${field} must not be blank`)
        }
      }
    }
    if (version.collectionGroups?.length === 0) delete version.collectionGroups
    if (version.collectionGroups !== undefined) {
      const keys = version.collectionGroups.flatMap(group => group.keys)
      const uniqueKeys = new Set(keys)
      if (version.collectionGroups.some(group => !group.guide.trim() || !group.keys.length)
        || uniqueKeys.size !== keys.length || keys.length !== version.steps.length
        || version.steps.some(step => !uniqueKeys.delete(step.key))) {
        throw new Error(`yootun-im-weixin-video: versions[${index}].collectionGroups must cover each step exactly once with a guide`)
      }
    }
    if (version.promptTemplate.trim() === '') {
      throw new Error(`yootun-im-weixin-video: versions[${index}].promptTemplate must not be blank`)
    }
    if (version.defaults.duration !== -1 && (version.defaults.duration < 4 || version.defaults.duration > 15)) {
      throw new Error(`yootun-im-weixin-video: versions[${index}].defaults.duration must be -1 or between 4 and 15`)
    }
    if (version.defaults.ratio.trim() === '') {
      throw new Error(`yootun-im-weixin-video: versions[${index}].defaults.ratio must not be blank`)
    }
  }
  if (!seen.has(config.defaultVersion)) {
    throw new Error(`yootun-im-weixin-video: defaultVersion ${JSON.stringify(config.defaultVersion)} is absent from versions`)
  }
  if (config.wait.maxSeconds < config.wait.minSeconds) {
    throw new Error('yootun-im-weixin-video: wait.maxSeconds must be at least wait.minSeconds')
  }
  if (config.wait.pollIntervalSeconds < config.wait.minSeconds || config.wait.pollIntervalSeconds > config.wait.maxSeconds) {
    throw new Error('yootun-im-weixin-video: wait.pollIntervalSeconds must be within wait.minSeconds and wait.maxSeconds')
  }
  if (config.wait.pollIntervalSeconds > MAX_POLL_INTERVAL_SECONDS) {
    throw new Error(`yootun-im-weixin-video: wait.pollIntervalSeconds ${config.wait.pollIntervalSeconds} must not exceed ${MAX_POLL_INTERVAL_SECONDS} seconds (the maximum delay a timer can express)`)
  }
  const { continuationIntervalSeconds, continuationMaxPolls } = config.wait
  if (continuationIntervalSeconds === undefined) {
    // 旧配置未给续查间隔：解析阶段把建议值 30 秒约束进当前等待界限。首段
    // 间隔已在上方限界，缺省值不会超过定时器可表达延迟。
    config.wait.continuationIntervalSeconds = Math.min(Math.max(30, config.wait.pollIntervalSeconds), config.wait.maxSeconds)
  } else if (continuationIntervalSeconds < config.wait.pollIntervalSeconds || continuationIntervalSeconds > config.wait.maxSeconds) {
    throw new Error('yootun-im-weixin-video: wait.continuationIntervalSeconds must be within wait.pollIntervalSeconds and wait.maxSeconds')
  } else if (continuationIntervalSeconds > MAX_POLL_INTERVAL_SECONDS) {
    throw new Error(`yootun-im-weixin-video: wait.continuationIntervalSeconds ${continuationIntervalSeconds} must not exceed ${MAX_POLL_INTERVAL_SECONDS} seconds (the maximum delay a timer can express)`)
  }
  if (continuationMaxPolls === undefined) {
    // 缺省续查 6 次与显式提供同一口径：两段合计仍受轮询总预算约束。
    if (config.wait.maxPolls + 6 > 10_000) {
      throw new Error('yootun-im-weixin-video: wait.maxPolls plus wait.continuationMaxPolls must stay within the polling budget')
    }
    config.wait.continuationMaxPolls = 6
  } else if (config.wait.maxPolls + continuationMaxPolls > 10_000) {
    throw new Error('yootun-im-weixin-video: wait.maxPolls plus wait.continuationMaxPolls must stay within the polling budget')
  }
}
