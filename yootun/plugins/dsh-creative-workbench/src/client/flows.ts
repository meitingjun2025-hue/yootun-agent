/**
 * 创作台 client 薄编排（实施单 §3.7 读取器 → 流程 → 组件）：bootstrap 读取、
 * 生成意图组装与失败归一。本模块不持有状态；一次意图的随机 `intentId` 由
 * schema 的 `newCreativeIntentId` 生成，有序 `references` 由提交方在提交时刻
 * 组装后传入（本机文件此刻才编码 dataUri，图库只送 assetId）。与模型档案
 * 默认值相同的可选高级键不出现在发送体上（api.ts 的 `createArgsOf` 只在
 * 显式提供时携带）；业务校验（码点、模型目录、规格组合）在 Host 登记前裁
 * 决，本层不重复实现。失败保持可区分：
 *
 * | 情形 | 归一 |
 * |---|---|
 * | `HostActionError`（传输/信封/稳定业务码） | `{code, detail}` 原样 |
 * | `CreativeProtocolError`（成功载荷形状违规） | `creative_protocol_invalid` |
 * | 其他异常 | `internal_error`，不透传内部信息 |
 * @module
 */
import { HostActionError } from '@yootun/dsh-client-ui-kit/src/host-action.ts'
import {
  fetchCreativeBootstrap,
  submitCreativeIntent,
  type CreativeBootstrap,
  type CreativeCreateInput,
  type CreativeCreateOutcome,
  type CreativeIntentId,
  type CreativeModelOption,
  type CreativeRatio,
  type CreativeReferenceArg,
  type CreativeRunId,
  type ImageBackground,
  type ImageOptimizeMode,
  type ImageOutputFormat,
  type ImageResolution,
  CreativeProtocolError,
} from './api.ts'
import { isCreativeRunId } from './schema.ts'
export { fetchCreativeRun, resumeCreativeQuery } from './api.ts'
import type { CreativeLocaleKey, Translate } from './locales.ts'

/** 一次失败的可区分落态（稳定码 + 可选 Host 受控说明）。 */
export interface CreativeFailure {
  /** 稳定错误码（`HostActionError.code` 或本地收敛码）。 */
  readonly code: string
  /** Host 注入的面向用户说明；无值时页面只按 `code` 走词典。 */
  readonly detail: string | undefined
}

/** 本地兜底码（非 HostActionError / 协议错误的异常收敛）。 */
const INTERNAL_CODE = 'internal_error'

/**
 * 异常 → 落态：`HostActionError`（含 HTTP 200 业务错误与传输收敛）原样保留
 * 稳定码与受控说明；协议形状违规收敛 `creative_protocol_invalid`；其余异常
 * 兜底 `internal_error`，不回显异常文本（防注入）。
 * @param error - flows 调用抛出的失败。
 * @returns the normalized failure.
 */
export function failureOf(error: unknown): CreativeFailure {
  if (error instanceof HostActionError) return { code: error.code, detail: error.detail }
  if (error instanceof CreativeProtocolError) return { code: error.code, detail: undefined }
  return { code: INTERNAL_CODE, detail: undefined }
}

/** 稳定码 → 词典键的映射（无映射的码落 `error.generic`）。覆盖 kit 路由拒绝
 * 码（`forbidden` 等）、连接器码（`NOT_ATTEMPTED_CODES`：未激活 / 未广播 /
 * 域门 / 凭证）、Host 白名单码与 client 协议错。授权代次失效
 *（`CREATIVE_ACCESS_UNAVAILABLE`）与断网（`host_unreachable`）语义分开：前者
 * 提示访问失效，后者提示网络不通。页面文案全部走词典（locale-owned），不直显
 * 英文 `detail`。 */
const FAILURE_KEYS: Readonly<Partial<Record<string, CreativeLocaleKey>>> = {
  host_unreachable: 'error.network',
  CREATIVE_ACCESS_UNAVAILABLE: 'error.accessUnavailable',
  forbidden: 'error.forbidden',
  CREATIVE_STORE_BUSY: 'error.busy',
  CREATIVE_FORBIDDEN: 'error.forbidden',
  CREATIVE_ROUTE_PAYLOAD_TOO_LARGE: 'error.tooLarge',
  CREATIVE_PROTOCOL_INVALID: 'error.protocol',
  creative_protocol_invalid: 'error.protocol',
  workbench_not_activated: 'error.notActivated',
  workbench_tool_unavailable: 'error.toolUnavailable',
  workbench_unavailable: 'error.toolUnavailable',
  workbench_credential_unavailable: 'error.toolUnavailable',
  workbench_tool_denied: 'error.toolUnavailable',
  workbench_unauthorized: 'error.forbidden',
  CREATIVE_ACCESS_LOST: 'error.forbidden',
}

/**
 * 落态 → 页面文案：只按稳定码映射词典，无映射落通用文案。Host 受控说明
 *（`detail`）是英文诊断文字，不直接呈现（locale-owned 文案原则）。
 * @param failure - the normalized failure.
 * @param t - the page translate helper.
 * @returns the localized user-facing message.
 */
export function failureMessageOf(failure: CreativeFailure, t: Translate): string {
  return t(FAILURE_KEYS[failure.code] ?? 'error.generic')
}

/**
 * 由意图 ID 派生本机 run ID（Host `src/host/ids.ts` 的 `runIdFromIntentId`
 * 同一稳定映射：`cwi-<uuid>` ↔ `cwr-<同 uuid>`）。创建响应丢失后据此用
 * `run` action 核查本机登记，绝不以再次创建冒充查询。派生值经
 * {@linkcode isCreativeRunId} 自证格式。
 * @param intentId - the client intent id.
 * @returns the derived local run id.
 */
export function runIdFromIntentId(intentId: CreativeIntentId): CreativeRunId {
  const derived = `cwr-${intentId.slice('cwi-'.length)}` as CreativeRunId
  if (!isCreativeRunId(derived)) {
    throw new CreativeProtocolError('derived run id')
  }
  return derived
}

/**
 * Read the bootstrap projection（可显示模型、默认表单值、预算、本人近史）。
 * @returns the bootstrap projection.
 * @throws {HostActionError} stable reason + controlled detail.
 * @throws {CreativeProtocolError} on a shape-violating payload.
 */
export async function loadCreativeBootstrap(): Promise<CreativeBootstrap> {
  return fetchCreativeBootstrap()
}

/** create 的表单快照（点击时冻结；pending 期间的编辑不进入本批）。 */
export interface CreativeIntentSnapshot {
  readonly prompt: string
  readonly modelId: string
  /** `null` = 自动比例（Host 侧解析为档位本身）。 */
  readonly ratio: CreativeRatio | null
  readonly resolution: ImageResolution
  /** 协议约束 1–4；表单按 bootstrap `maxCount` 约束后再送。 */
  readonly count: CreativeCreateInput['count']
  readonly format: ImageOutputFormat
  readonly background: ImageBackground
  readonly optimize: ImageOptimizeMode
}

/**
 * 表单快照 → create 发送输入：`intentId` 由调用方按一次意图生成；可选高级键
 * 与模型档案默认值相同时省略（发送体最小化），`ratio`/`resolution`/`count`/
 * `references` 恒传。`references` 是提交时刻组装的有序参考（本机文件此刻才
 * 编码 dataUri、图库只送 assetId）；无参考为空数组（§1.4：0 张省略语义）。
 * @param intentId - one random id per user intent.
 * @param snapshot - the frozen form snapshot.
 * @param model - the selected model's option row (default-value omission).
 * @param references - the ordered wire references assembled at submit time.
 * @returns the create wire input.
 */
export function creativeInputOf(intentId: CreativeIntentId, snapshot: CreativeIntentSnapshot, model: CreativeModelOption, references: readonly CreativeReferenceArg[]): CreativeCreateInput {
  return {
    intentId,
    prompt: snapshot.prompt,
    model: snapshot.modelId,
    ratio: snapshot.ratio,
    resolution: snapshot.resolution,
    count: snapshot.count,
    ...(snapshot.format === model.defaultOutputFormat ? {} : { format: snapshot.format }),
    ...(snapshot.background === model.defaultBackground ? {} : { background: snapshot.background }),
    ...(snapshot.optimize === model.defaultOptimizeMode ? {} : { optimize: snapshot.optimize }),
    references,
  }
}

/**
 * 受理一次生成意图（Host 先持久登记随机意图再调一次 MCP；同意图重放返回
 * `replayed: true`，本层按正常受理交付）。
 * @param input - the creation intent.
 * @returns the accepted-or-replayed run projection.
 * @throws {HostActionError} stable reason + controlled detail.
 * @throws {CreativeProtocolError} on a shape-violating payload.
 */
export async function submitCreativeSnapshot(input: CreativeCreateInput): Promise<CreativeCreateOutcome> {
  return submitCreativeIntent(input)
}
