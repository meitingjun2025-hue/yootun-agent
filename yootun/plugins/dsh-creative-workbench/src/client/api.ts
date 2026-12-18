/**
 * 创作台 client 读取层（实施单 §2.7 同源接口、§3.7 读取器；H02 的读取部分）：
 * 页面只访问本机同源路由（`/api/desktop/yootun/creative-workbench` 与
 * `.../file`），不直连任何远端地址，不引入 Node 运行时或本地路径。十项 JSON
 * action 经 kit `createHostAction`（缺省 30 秒预算、same-origin 凭证、
 * `redirect: 'error'`）；原图、缩略图与下载走同源二进制 POST，成功只接受真实
 * 图片 MIME 的完整 Blob——对象 URL 的生成与回收归 flows/UI，本层只交付字节。
 * 响应形状校验在 `./schema.ts`。失败保持可区分，flows 按 `instanceof` 与
 * `code` 分流，绝不把异常当正常返回值：
 *
 * | 情形 | 抛出 |
 * |---|---|
 * | 断网、超时、非 JSON、非信封响应 | `HostActionError('host_unreachable')` |
 * | 结构性拒绝（405/403/400） | `HostActionError('method_not_allowed' \| 'forbidden' \| 'unknown_action')` |
 * | 请求体超限（413） | `HostActionError('CREATIVE_ROUTE_PAYLOAD_TOO_LARGE')` |
 * | HTTP 200 业务错误 | `HostActionError('<插件稳定码>', detail?)` |
 * | 成功载荷形状违规 | `CreativeProtocolError` |
 *
 * `status:'error'` 由 kit 抛出 {@linkcode HostActionError}；业务阶段在
 * `run.phase`、`slot.remote` 与 `slot.save`，本层不用顶层 `status` 表达远端
 * 状态。路由路径与 action 名的事实来源是 `src/host/protocol.ts`（`ROUTE_PATH`、
 * `FILE_ROUTE_PATH`、action 白名单），漂移由常量对齐用例守护。
 * @module
 */
// 从 kit 叶子模块源码路径导入（非桶），与另外几个工作台的 api.ts 同一种导入
// 形态：桶导出会把组件与其样式表拖进宿主 bundle。
import { createHostAction, HostActionError, type HostResponse } from '@yootun/dsh-client-ui-kit/src/host-action.ts'
import {
  readAssetResponse,
  readBootstrapResponse,
  readCreateResponse,
  readDeleteResponse,
  readFavoriteResponse,
  readGalleryResponse,
  readLookupRunResponse,
  readRecentResponse,
  readRemoveRunResponse,
  readRunResponse,
  readSlotResponse,
  CreativeProtocolError,
  type CreativeAssetDetail,
  type CreativeAssetId,
  type CreativeBootstrap,
  type CreativeCreateInput,
  type CreativeCreateOutcome,
  type CreativeDeleteResult,
  type CreativeLookupRunResult,
  type CreativeFavoriteResult,
  type CreativeRemoveRunResult,
  type CreativeFileVariant,
  type CreativeGalleryPage,
  type CreativeGalleryQuery,
  type CreativePageQuery,
  type CreativeRecentPage,
  type CreativeRun,
  type CreativeRunId,
  type CreativeRunSlot,
} from './schema.ts'

export type { HostResponse, HostActionError }

/**
 * schema 公开面的完整转发：flows 与页面统一从本模块拿 wire 类型、品牌 ID、
 * 枚举常量、ID 守卫与生成函数、响应读取函数（`read*Response`）和
 * {@linkcode CreativeProtocolError}——同一事实一份声明，两条导入路径同形。
 */
export * from './schema.ts'

/** 同源 action 路由路径（事实来源 `src/host/protocol.ts` 的 `ROUTE_PATH`）。 */
export const CREATIVE_HOST_PATH = '/api/desktop/yootun/creative-workbench'

/** 同源二进制读取路由路径（事实来源 `src/host/protocol.ts` 的 `FILE_ROUTE_PATH`）。 */
export const CREATIVE_FILE_PATH = '/api/desktop/yootun/creative-workbench/file'

/** kit 传输失败收敛码（kit 内部常量 `host_unreachable` 的同值引用）。 */
const HOST_UNREACHABLE = 'host_unreachable'

/** 文件读取的预算（毫秒）：与 kit 缺省 action 预算同口径（本机回环大 Blob）。 */
const FILE_TIMEOUT_MS = 30_000

/** 绑定到本工作台同源路由的 Host action 调用器（kit 统一实现）。 */
export const hostAction = createHostAction(CREATIVE_HOST_PATH)

// ---------------------------------------------------------------------------
// 请求体组装（缺省可选键不出现在发送体上，与 exactOptionalPropertyTypes 对齐）。
// ---------------------------------------------------------------------------

/** create 的发送体：固定键直传，可选键仅在有值时出现。 */
function createArgsOf(input: CreativeCreateInput): Record<string, unknown> {
  return {
    intentId: input.intentId,
    prompt: input.prompt,
    model: input.model,
    ratio: input.ratio,
    resolution: input.resolution,
    count: input.count,
    ...(input.format === undefined ? {} : { format: input.format }),
    ...(input.background === undefined ? {} : { background: input.background }),
    ...(input.optimize === undefined ? {} : { optimize: input.optimize }),
    references: input.references,
  }
}

/** 分页参数的发送体：`undefined` 与显式 `null` 语义分开（null = 从头/默认值）。 */
function pageArgsOf(query: CreativePageQuery): Record<string, unknown> {
  return {
    ...(query.cursor === undefined ? {} : { cursor: query.cursor }),
    ...(query.limit === undefined ? {} : { limit: query.limit }),
  }
}

/** gallery 参数的发送体。 */
function galleryArgsOf(query: CreativeGalleryQuery): Record<string, unknown> {
  return {
    ...(query.query === undefined ? {} : { query: query.query }),
    ...(query.favoriteOnly === undefined ? {} : { favoriteOnly: query.favoriteOnly }),
    ...pageArgsOf(query),
  }
}

// ---------------------------------------------------------------------------
// 十项 JSON action（逐项校验真实响应后交付强类型）。
// ---------------------------------------------------------------------------

/**
 * 读取可显示模型、默认表单值、预算与本人近史摘要（不下发凭证或私有路径）。
 * @returns the bootstrap projection.
 */
export async function fetchCreativeBootstrap(): Promise<CreativeBootstrap> {
  return readBootstrapResponse(await hostAction('bootstrap'))
}

/**
 * 受理一次生成意图（实施单 §3.5：一次意图一个随机
 * {@linkcode CreativeCreateInput.intentId}，由 schema 的 `newCreativeIntentId`
 * 生成；同一意图重复进入返回既有记录且 `replayed: true`）。
 * @param input - the creation intent (prompt, model, parameters and ordered references).
 * @returns the accepted-or-replayed run projection.
 */
export async function submitCreativeIntent(input: CreativeCreateInput): Promise<CreativeCreateOutcome> {
  return readCreateResponse(await hostAction('create', createArgsOf(input)))
}

/**
 * 读取本人近期批次摘要（本机投影；浏览器刷新不新建远端轮询）。
 * @param query - keyset 分页；缺省从头开始。
 * @returns one summary page and the next cursor.
 */
export async function fetchCreativeRecent(query: CreativePageQuery = {}): Promise<CreativeRecentPage> {
  return readRecentResponse(await hostAction('recent', pageArgsOf(query)))
}

/**
 * 按 runId 读取本机 run 投影（短轮询入口；`runId` 为本机 ID）。
 * @param runId - the local run id.
 * @returns the run projection.
 */
export async function fetchCreativeRun(runId: CreativeRunId): Promise<CreativeRun> {
  return readRunResponse(await hostAction('run', { runId }))
}

/**
 * 恢复有远端 ID 的只读跟踪（单飞；不补发 create，绝不以创建冒充查询）。
 * @param runId - the local run id.
 * @returns the run projection after recovery.
 */
export async function resumeCreativeQuery(runId: CreativeRunId): Promise<CreativeRun> {
  return readRunResponse(await hostAction('resumeQuery', { runId }))
}

/**
 * 对成功且保存失败的槽重试取回同一产物（同槽在途时幂等收敛为当前投影）。
 * @param runId - the local run id.
 * @param index - the slot index (1-based).
 * @returns the retried slot projection.
 */
export async function retryCreativeSave(runId: CreativeRunId, index: number): Promise<CreativeRunSlot> {
  return readSlotResponse(await hostAction('retrySave', { runId, index }))
}

/**
 * 读取图库作品摘要分页（仅摘要；列表不读全量原图）。
 * @param query - 筛选与 keyset 分页；缺省全部、从头开始。
 * @returns one asset-summary page and the next cursor.
 */
export async function fetchCreativeGallery(query: CreativeGalleryQuery = {}): Promise<CreativeGalleryPage> {
  return readGalleryResponse(await hostAction('gallery', galleryArgsOf(query)))
}

/**
 * 读取作品详情（含提示词与可复用参数；不含参考原件、签名 URL 或磁盘路径）。
 * @param assetId - the local asset id.
 * @returns the asset detail.
 */
export async function fetchCreativeAsset(assetId: CreativeAssetId): Promise<CreativeAssetDetail> {
  return readAssetResponse(await hostAction('asset', { assetId }))
}

/**
 * 设置收藏目标值（非翻转；同项串行，旧响应不得覆盖新值）。
 * @param assetId - the local asset id.
 * @param favorite - the target value.
 * @returns the applied value and revision.
 */
export async function setCreativeFavorite(assetId: CreativeAssetId, favorite: boolean): Promise<CreativeFavoriteResult> {
  return readFavoriteResponse(await hostAction('setFavorite', { assetId, favorite }))
}

/**
 * 删除一个作品（删除完成后才返回；UI 的二次确认发生在调用之前，
 * `confirm: true` 由本函数固定携带）。
 * @param assetId - the local asset id.
 * @returns the deletion confirmation.
 */
export async function deleteCreativeAsset(assetId: CreativeAssetId): Promise<CreativeDeleteResult> {
  return readDeleteResponse(await hostAction('deleteAsset', { assetId, confirm: true }))
}

/**
 * 本机移除一条不可核查的终态空 run（UI 的二次确认发生在调用之前，
 * `confirm: true` 由本函数固定携带）；只删本机记录，不取消、不重发远端。
 * 已不存在的 runId 幂等收敛为成功。
 * @param runId - the local run id.
 * @returns the removal confirmation.
 */
export async function removeCreativeRun(runId: CreativeRunId): Promise<CreativeRemoveRunResult> {
  return readRemoveRunResponse(await hostAction('removeRun', { runId, confirm: true }))
}

/**
 * 只读核实一条 unknown run 是否已有既有受理；命中时 Host 已受控找回（写远端
 * ID 并恢复跟踪），响应携带找回后的 run 投影。
 * @param runId - the unknown run to verify.
 * @returns the lookup result.
 */
export async function lookupCreativeRun(runId: CreativeRunId): Promise<CreativeLookupRunResult> {
  return readLookupRunResponse(await hostAction('imageTaskLookup', { runId }))
}

// ---------------------------------------------------------------------------
// 受控二进制读取（POST /file；错误在写流前是稳定 JSON，成功是图片字节流）。
// ---------------------------------------------------------------------------

/** 一次受控文件读取的结果（对象 URL 由调用方创建并负责回收）。 */
export interface CreativeFilePayload {
  /** 当前变体的完整字节（Host 校验后的原图或缩略图）。 */
  readonly blob: Blob
  /** 实际图片 MIME（`image/png` \| `image/jpeg`）。 */
  readonly mime: 'image/png' | 'image/jpeg'
  /** `download` 变体的安全文件名（其他变体为 `null`）。 */
  readonly downloadName: string | null
}

/**
 * 解析文件路由错误信封：非 JSON、非对象与非信封形状同 kit 收敛
 * `host_unreachable`；`status:'error'` 抛 `HostActionError(reason, detail?)`；
 * `status:'ok'` 的 JSON 是文件路由不可能出现的协议偏差。
 * @param response - the fetch response carrying the JSON envelope.
 * @returns never; always throws.
 */
async function throwFileEnvelopeError(response: Response): Promise<never> {
  let payload: unknown
  try {
    payload = JSON.parse(await response.text())
  } catch {
    throw new HostActionError(HOST_UNREACHABLE)
  }
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new HostActionError(HOST_UNREACHABLE)
  }
  const record = payload as Record<string, unknown>
  if (typeof record['status'] !== 'string') throw new HostActionError(HOST_UNREACHABLE)
  if (record['status'] !== 'error') {
    throw new CreativeProtocolError('file route json response is not an error envelope')
  }
  const reason = typeof record['reason'] === 'string' && record['reason'] !== '' ? record['reason'] : HOST_UNREACHABLE
  const rawDetail = record['detail']
  const detail = typeof rawDetail === 'string' && rawDetail.trim() !== '' ? rawDetail : undefined
  throw new HostActionError(reason, detail)
}

/**
 * 解析响应 MIME：只接受本插件的两类图片 MIME（参数部分忽略）。
 * @param contentType - the raw content-type header.
 * @returns the image mime.
 */
function imageMimeOf(contentType: string | null): CreativeFilePayload['mime'] {
  const bare = (contentType ?? '').split(';')[0]?.trim().toLowerCase() ?? ''
  if (bare === 'image/png' || bare === 'image/jpeg') return bare
  throw new CreativeProtocolError('file response content-type')
}

/**
 * 解析 `download` 变体的 content-disposition 文件名：缺失、空串或含路径段与
 * 控制字符都是协议错误（Host 的文件名由内部 ID 派生，不含这些字符）。
 * @param headerValue - the raw content-disposition header.
 * @returns the safe download file name.
 */
function downloadNameOf(headerValue: string | null): string {
  const match = headerValue === null ? null : /filename="([^"]*)"|filename=([^;\s]+)/u.exec(headerValue)
  const raw = match === null ? undefined : match[1] ?? match[2]
  if (raw === undefined || raw === '' || /[/\\\u0000-\u001f]/u.test(raw)) {
    throw new CreativeProtocolError('file download disposition name')
  }
  return raw
}

/**
 * 受控读取一个作品变体（`thumb`/`original`/`download`）：归属、删除标记与缺
 * 件都在 Host 租约内裁决；本函数只消费同源响应。失败可区分：错误信封（含
 * 413 与业务码）抛 `HostActionError`，断网与中断抛 `host_unreachable`，非图
 * 片 MIME、空体与坏下载名抛 `CreativeProtocolError`。
 * @param assetId - the local asset id.
 * @param variant - the read variant.
 * @returns the payload bytes with the actual mime and download name.
 */
export async function fetchCreativeFile(assetId: CreativeAssetId, variant: CreativeFileVariant): Promise<CreativeFilePayload> {
  let response: Response
  try {
    response = await fetch(CREATIVE_FILE_PATH, {
      method: 'POST',
      credentials: 'same-origin',
      redirect: 'error',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ assetId, variant }),
      signal: AbortSignal.timeout(FILE_TIMEOUT_MS),
    })
  } catch {
    throw new HostActionError(HOST_UNREACHABLE)
  }
  const contentType = response.headers.get('content-type')
  // 非 200 与 JSON 响应都走稳定信封（写流前的失败总是 JSON；含 413/405/403）。
  if (response.status !== 200 || (contentType ?? '').startsWith('application/json')) {
    await throwFileEnvelopeError(response)
  }
  const mime = imageMimeOf(contentType)
  let blob: Blob
  try {
    blob = await response.blob()
  } catch {
    // 写流后中断（连接断开、超时）：响应不再是完整图片。
    throw new HostActionError(HOST_UNREACHABLE)
  }
  if (blob.size === 0) throw new CreativeProtocolError('file response body')
  return {
    blob,
    mime,
    downloadName: variant === 'download' ? downloadNameOf(response.headers.get('content-disposition')) : null,
  }
}
