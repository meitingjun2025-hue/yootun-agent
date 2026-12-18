/**
 * 本机图库的跨模块品牌 ID（实施单 §2.8）：`IntentId`、`RunId`、`RemoteTaskId`、
 * `AssetId` 用品牌类型区分，HTTP、MCP、文件恢复等入口一律经 `parse*` 校验
 * 格式后才进入路径拼接或索引写入。本地生成的三类 ID 是 `cwi-/cwr-/cwa-` 前缀
 * 加 UUIDv4；`RemoteTaskId` 是服务端 ID，只收安全字符集。意图与运行之间是
 * `cwi-<uuid>` ↔ `cwr-<同 uuid>` 的稳定一一映射（{@linkcode runIdFromIntentId} /
 * {@linkcode intentIdFromRunId}），映射本身即意图键，不新增持久字段。生成与
 * 校验是无副作用纯函数，不读文件、不发请求。
 * @module
 */
import { randomUUID } from 'node:crypto'
import { CreativeStoreError } from './errors.ts'

declare const brand: unique symbol

/** Mark a string as a validated gallery identifier. */
type Brand<B extends string> = string & { readonly [brand]: B }

/** 一次生成意图的客户端随机 ID（可作 runId 先登记后发请求）。 */
export type IntentId = Brand<'IntentId'>
/** 本机一次受理记录的 ID。 */
export type RunId = Brand<'RunId'>
/** Tools/通道侧的远端任务或批次 ID。 */
export type RemoteTaskId = Brand<'RemoteTaskId'>
/** 一张已保存作品的本机 ID（文件名段）。 */
export type AssetId = Brand<'AssetId'>

/** 本地 ID 的 UUIDv4 形状（小写、连字符分组、版本与变体位固定）。 */
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u

function prefixedUuid(prefix: string): string {
  return `${prefix}-${randomUUID()}`
}

function hasShape(value: string, prefix: string): boolean {
  return value.startsWith(prefix) && UUID_V4.test(value.slice(prefix.length))
}

/** `value` 是否是合法 {@linkcode IntentId} 格式。 */
export function isIntentId(value: string): value is IntentId {
  return hasShape(value, 'cwi-')
}

/** `value` 是否是合法 {@linkcode RunId} 格式。 */
export function isRunId(value: string): value is RunId {
  return hasShape(value, 'cwr-')
}

/** `value` 是否是合法 {@linkcode AssetId} 格式。 */
export function isAssetId(value: string): value is AssetId {
  return hasShape(value, 'cwa-')
}

/**
 * `value` 是否是合法 {@linkcode RemoteTaskId}：安全字符集、1–128 字符。服务端
 * ID 的内部结构（批次/单图前缀）不由本仓裁决，只把不能安全进索引与日志的
 * 值挡在外面。
 */
export function isRemoteTaskId(value: string): value is RemoteTaskId {
  return value.length >= 1 && value.length <= 128 && /^[A-Za-z0-9_-]+$/u.test(value)
}

/** `value` 是否是规范化意图摘要（sha256 小写 hex）。 */
export function isIntentDigest(value: string): boolean {
  return /^[0-9a-f]{64}$/u.test(value)
}

/** Generate a fresh intent id（生成值经同一校验入口自证格式）。 */
export function newIntentId(): IntentId {
  return parseIntentId(prefixedUuid('cwi'))
}

/** Generate a fresh run id（生成值经同一校验入口自证格式）。 */
export function newRunId(): RunId {
  return parseRunId(prefixedUuid('cwr'))
}

/** Generate a fresh asset id（生成值经同一校验入口自证格式）。 */
export function newAssetId(): AssetId {
  return parseAssetId(prefixedUuid('cwa'))
}

/**
 * 意图 → 运行的稳定一一对应（实施单 §2.7「可用同一 intentId 作为 runId」）：
 * `cwi-<uuid>` 派生 `cwr-<同 uuid>`。员工根内的意图唯一键即此映射，同一意图
 * 的重复登记与按 ID 恢复都不需要额外持久字段。
 * @param intentId - the validated client intent id.
 * @returns the derived run id sharing the same UUID segment.
 */
export function runIdFromIntentId(intentId: IntentId): RunId {
  return parseRunId(`cwr-${intentId.slice('cwi-'.length)}`)
}

/**
 * {@linkcode runIdFromIntentId} 的反向映射：`cwr-<uuid>` 还原 `cwi-<同 uuid>`，
 * 供调用方从已登记 run 找回客户端意图 ID。
 * @param runId - the validated run id.
 * @returns the derived intent id sharing the same UUID segment.
 */
export function intentIdFromRunId(runId: RunId): IntentId {
  return parseIntentId(`cwi-${runId.slice('cwr-'.length)}`)
}

/** 校验并返回 {@linkcode IntentId}；非法值抛 `CREATIVE_STORE_INVALID`。 */
export function parseIntentId(value: string): IntentId {
  if (isIntentId(value)) return value
  throw new CreativeStoreError('CREATIVE_STORE_INVALID', 'intent id fails the expected format')
}

/** 校验并返回 {@linkcode RunId}；非法值抛 `CREATIVE_STORE_INVALID`。 */
export function parseRunId(value: string): RunId {
  if (isRunId(value)) return value
  throw new CreativeStoreError('CREATIVE_STORE_INVALID', 'run id fails the expected format')
}

/** 校验并返回 {@linkcode AssetId}；非法值抛 `CREATIVE_STORE_INVALID`。 */
export function parseAssetId(value: string): AssetId {
  if (isAssetId(value)) return value
  throw new CreativeStoreError('CREATIVE_STORE_INVALID', 'asset id fails the expected format')
}

/** 校验并返回 {@linkcode RemoteTaskId}；非法值抛 `CREATIVE_STORE_INVALID`。 */
export function parseRemoteTaskId(value: string): RemoteTaskId {
  if (isRemoteTaskId(value)) return value
  throw new CreativeStoreError('CREATIVE_STORE_INVALID', 'remote task id fails the expected format')
}
