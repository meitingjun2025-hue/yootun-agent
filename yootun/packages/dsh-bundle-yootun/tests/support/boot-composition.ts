/**
 * 组合测试共用装配（`bootComposition`）：官方 `@deepseek-ai/dsh-im-bundle` patch
 * 与 yootun patch 按 `DESKTOP_BUNDLES` 顺序（官方在前、yootun 在后）经 include
 * 依次加载，飞书适配器模块替换为 `FakeAdapter` fixture（官方 testing 构建产物），
 * 装配真实 `@deepseek-ai/dsh-im`、`im-session-commands` 与 agent 栈、假模型。
 * 装配模板：官方 im-bundle 的 loader-composition 用例。
 *
 * yootun patch 里面向 web-app 基座的覆盖行（ui-brand-official、llm-pi-ai、
 * agent-default-model）在本组合没有目标条目，`im` / `im-feishu` 覆盖行携带
 * `!!js` 表达式（disabled 与 env），本组合直接改写官方行的 config 并把飞书行
 * 换成 fixture——覆盖行的表达式节点因此整体剔除；其余 insert 行以惰性占位模
 * 块挂载，占位不 import 任何包。
 *
 * 假平台的 open 派发挂在 `http/websocket` 钩子内以宏任务执行：`prepare()` 同步
 * 取走占位 socket，core 在其后的微任务里注册 open 监听器，宏任务必然晚于监听
 * 器注册（原先 boot 侧固定 20ms 的 open 与装配速度竞争，高负载下监听器错过
 * open，连接永久挂起——M4 交付报告记录的一次高负载失败即此根因）。
 *
 * 工单 M5 的切换演练经 `BootOptions.storage`（跨 boot 共享存储 facility）与
 * `BootOptions.drill`（`im-wecom` 行挂占位官方适配器）两个装配选项复用本函数。
 * 真机联调修复轮 5 增加审批缝：装配真实 `ApprovalService`，路由覆盖行
 * （`approval: ask`）按 applyPatches 原生合并；`BootOptions.probeTool` 再注册
 * 探针工具（执行体在审批缝上挂起）并把模型第一个请求脚本化为对该工具的调
 * 用，假适配器带按钮渲染模式（`[button id=… data=…]` 标记），用例据此派发点
 * 击。
 */
import { readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import Http from '@deepseek-ai/cordis-plugin-http'
import Include, { parseEntryYaml, type PatchOptions } from '@deepseek-ai/cordis-plugin-include'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import { h, Satori, type MessageRef } from '@deepseek-ai/cordis-plugin-im-core'
import type { ImActivity, ImSegment } from '@deepseek-ai/dsh-im'
import { imKit } from '@yootun/dsh-im-kit'
import * as Markdown from '@deepseek-ai/cordis-plugin-im-markdown'
import { FakeAdapter } from '@deepseek-ai/cordis-plugin-im-core/testing'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { brandString } from '@deepseek-ai/dsh-brand'
import CommandRuntime from '@deepseek-ai/dsh-commands'
import LlmRuntime, { LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk, ToolCallId } from '@deepseek-ai/dsh-llm'
import ImService from '@deepseek-ai/dsh-im'
import * as SessionCommands from '@deepseek-ai/dsh-im-session-commands'
import SessionStore from '@deepseek-ai/dsh-session-store'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import Storage from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import ToolRuntime, { defineTool, type ParameterSchemaSpec, type ValueSchemaSpec } from '@deepseek-ai/dsh-tools'
import ApprovalService from '@deepseek-ai/dsh-user-approval'
import * as ApprovalBridge from '@yootun/dsh-im-approval'
import * as Reactions from '@yootun/dsh-im-reactions'
import * as Router from '@yootun/dsh-im-router'
import * as OutputCard from '@yootun/dsh-im-output-card'
import * as OutputText from '@yootun/dsh-im-output-text'
import * as AdmissionPlugin from '@yootun/dsh-im-bots/admission'
import * as BotsPlugin from '@yootun/dsh-im-bots'
import * as SetupPlugin from '@yootun/dsh-im-feishu-setup'
import * as WeixinSetupPlugin from '@yootun/dsh-im-weixin-setup'
import WecomAdapter, { WecomBot } from '@yootun/cordis-plugin-im-adapter-wecom'
import WeixinAdapter, { WeixinBot } from '@yootun/cordis-plugin-im-adapter-weixin'
// 假企微 / 假微信平台是适配器包的测试支撑（未发布面），经仓内相对路径复用一份事实。
import { FakeWecomPlatform } from '../../../dsh-im-adapter-wecom/tests/support/fake-wecom-platform.ts'
import { FakeWeixinPlatform } from '../../../dsh-im-adapter-weixin/tests/support/fake-weixin-platform.ts'
// 审批桥接包的按钮渲染模式（按钮渲染为 `[button id=… data=…]标签` 标记），
// 组合用例据此从流式负载提取按钮 id 再派发点击；同样经仓内相对路径复用。
import { createButtonMode } from '../../../../plugins/dsh-im-approval/tests/support/host.ts'
import { DrillAdapter } from './drill-adapter.ts'
import { MemoryStorageBackend } from './memory-backend.ts'

/** One row of a bundle patch, with the fields this test rewrites. */
interface Row {
  id?: string
  name?: string
  disabled?: unknown
  config?: Record<string, unknown>
}

/** One patch of a bundle file. */
interface PatchList {
  id?: string
  insert?: Row[]
  config?: Record<string, unknown>
}

/**
 * Install a stand-in for one service the composition only needs to see mounted. The typed `provide`
 * overload demands the real service class, so this widens the name to `string`, which selects the
 * Context API's untyped name overload.
 * @param ctx - context of the plugin that would own the service.
 * @param name - service name the stand-in registers.
 * @param value - the stand-in implementation.
 */
function installStandIn(ctx: Context, name: string, value: unknown): void {
  ctx.provide(name, value)
}

/**
 * One scripted JSON answer for the setup protocol's fetch hook.
 * @param status - HTTP status to answer with.
 * @param body - the JSON body.
 * @returns the response.
 */
function jsonResponse(status: number, body: object): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

/**
 * Poll until `probe` answers a truthy value other than `false`. node:test has no `vi.waitFor`;
 * this is the local replacement.
 * @param probe - the condition to poll.
 * @param timeoutMs - overall deadline in milliseconds.
 * @returns the first truthy answer of `probe`.
 */
export async function waitFor<T>(probe: () => T | undefined | false, timeoutMs = 15000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = probe()
    if (value !== undefined && value !== false) return value
    if (Date.now() > deadline) throw new Error('waitFor: condition not met within the deadline')
    await new Promise(resolve => setTimeout(resolve, 25))
  }
}

/** The official bundle patch and the yootun patch, in `DESKTOP_BUNDLES` order (official first). */
function bundlePatches(): PatchOptions[] {
  const official = fileURLToPath(import.meta.resolve('@deepseek-ai/dsh-im-bundle/cordis.patch.yml'))
  const yootun = fileURLToPath(new URL('../../cordis.patch.yml', import.meta.url))
  return [
    ...parseEntryYaml(readFileSync(official, 'utf8')) as PatchOptions[],
    ...parseEntryYaml(readFileSync(yootun, 'utf8')) as PatchOptions[],
  ]
}

/**
 * Model adapter scripting every request with one visible answer, recording the requests. The
 * scripted latency keeps the turn running past the stream scheduler's first-publication delay, so
 * the placeholder card, one refresh tick and the terminal close all reach the platform.
 */
export class BundleModel extends LlmAdapter {
  readonly requests: GenerateOptions[] = []
  /** When set, the next request rejects once (scripting an errored turn). */
  failNext = false

  override async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    if (this.failNext) {
      this.failNext = false
      throw new Error('bundle model: scripted failure')
    }
    yield* this.replyScript()
  }

  /**
   * The scripted answer. The placeholder opens at the scheduler's first-publication delay (800 ms
   * for `edit`); the first delta lands well after it and the turn stays open long enough for that
   * delta's tick to publish before the terminal close coalesces everything. 正文带一个 GFM 标题
   * 行：组合测试据此断言渲染器发的 `<markdown>` 经真实 im-markdown 展开（`##` 记号被解析
   * 掉）而不是按字面送达。
   */
  protected async *replyScript(): AsyncIterable<StreamChunk> {
    const reply = 'ack\n\n## 小标题'
    await new Promise(resolve => setTimeout(resolve, 1400))
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: reply }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: reply } }
    await new Promise(resolve => setTimeout(resolve, 500))
    yield { type: 'finish', reason: { kind: 'stop' } }
  }

  /** Text of every request, joined per message block. */
  promptText(index: number): string {
    return (this.requests[index]?.messages ?? [])
      .flatMap(message => message.content)
      .flatMap(block => (block.type === 'text' ? [block.text] : []))
      .join('\n')
  }
}

/** The probe tool the approval-bridge cases script the model to call (`bootComposition({ probeTool })`). */
export const PROBE_TOOL = 'yootun_probe_needs_approval'
/** The ask reason the probe tool carries onto the approval card. */
export const PROBE_REASON = '组合测试探针：需要批准才能继续'

/**
 * 审批桥接用例的模型：第一个请求发一次 `yootun_probe_needs_approval` 工具调用
 * （工具执行体在审批缝上挂起，点击后放行 / 拒绝），后续请求走基类的回答脚本。
 */
export class ProbeModel extends BundleModel {
  override async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    if (this.requests.length === 1) {
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield {
        type: 'block-end',
        index: 0,
        block: { type: 'tool-call', id: brandString<ToolCallId>('call-probe-1'), name: PROBE_TOOL, arguments: '{}' },
      }
      yield { type: 'usage', usage: { inputTokens: 5, outputTokens: 5 } }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    yield* this.replyScript()
  }
}

/** The path `SendFileModel` scripts the `im_send_file` call with (the fs stand-in admits it; no real file needed). */
export const SEND_FILE_PATH = 'report.png'

/**
 * 出站文件放开用例（`bootComposition({ sendFile: true })`）的模型：第一个请求发一次
 * `im_send_file` 调用（`publishFiles` 下的只读预设仍注册该工具），后续请求走基类的回答脚本。
 */
export class SendFileModel extends BundleModel {
  override async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    if (this.requests.length === 1) {
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield {
        type: 'block-end',
        index: 0,
        block: {
          type: 'tool-call',
          id: brandString<ToolCallId>('call-send-file-1'),
          name: 'im_send_file',
          arguments: `{"path":"${SEND_FILE_PATH}"}`,
        },
      }
      yield { type: 'usage', usage: { inputTokens: 5, outputTokens: 5 } }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    yield* this.replyScript()
  }
}

/** One recorded reaction call of the fake platform (`react` = 添加，`unreact` = 撤除). */
export interface RecordedReaction {
  op: 'react' | 'unreact'
  /** Platform message id the reaction targeted. */
  message: string
  emoji: string
}

/**
 * 带表情回应能力的 `FakeAdapter` 子类：`im/activity` 驱动的表情调用记入子类
 * 自有的 `reactions` 序列（`FakeOperation.op` 是封闭联合，不混入 `operations`，
 * 既有用例的 op 过滤不受影响）。平台取 `lark`——表情目录表里有条目，反应插
 * 件对每次托管轮次都会发布表情。
 */
export class ReactingFakeAdapter extends FakeAdapter {
  /** Reaction calls in platform order. */
  readonly reactions: RecordedReaction[] = []

  override async createReaction(message: MessageRef, emoji: string): Promise<void> {
    this.reactions.push({ op: 'react', message: message.id, emoji })
  }

  override async deleteReaction(message: MessageRef, emoji: string): Promise<void> {
    this.reactions.push({ op: 'unreact', message: message.id, emoji })
  }
}

/** What one booted composition exposes to the assertions. */
export interface Composition {
  ctx: Context
  model: BundleModel
  /** The Feishu FakeAdapter (present in every boot). */
  fake: FakeAdapter
  /** The WeCom bot and its fake platform, only for a `wecom` boot. */
  wecom?: { bot: WecomBot; platform: FakeWecomPlatform; savedImages: SavedImage[] }
  /** The weixin bot and its fake platform, only for a `weixin` bots boot. */
  weixin?: { bot: WeixinBot; platform: FakeWeixinPlatform }
  /** The setup boot handles: registered route handlers and the fake credential store. */
  setup?: SetupHandles
  /** The placeholder official adapter, only for a `drill` boot. */
  drill?: { adapter: DrillAdapter }
  root: string
  close(): Promise<void>
}

/** The route handler face the fake webServer registers（结构兼容 IncomingMessage / ServerResponse）。 */
export type CompositionRouteHandler = (req: {
  method?: string
  socket: { remoteAddress?: string }
  headers: Record<string, unknown>
  [Symbol.asyncIterator](): AsyncIterator<string | Buffer>
}, res: { statusCode: number; setHeader(name: string, value: string): void; end(body?: string): void }) => Promise<void>

/** The setup boot handles the assertions drive. */
export interface SetupHandles {
  /** Registered same-origin route handlers, keyed by path. */
  routes: Map<string, CompositionRouteHandler>
  /** The fake credential store the registry wrote into (resolve misses for a Feishu script on purpose). */
  credentials: Map<string, string>
  /** The scripted protocol answers still queued, keyed by endpoint role. */
  script: {
    begins: { status: number; body: object }[]
    polls: { status: number; body: object }[]
    weixin?: { qr: { body?: object; status?: number; bodyHangs?: boolean }[]; statuses: { body: object; status?: number; hangMs?: number }[] }
  }
}

/** One image the `attachments.saveImages` stand-in recorded. */
export interface SavedImage {
  data: Uint8Array
  mediaType: string
  name?: string
}

/** The wecom boot options: a fake platform plus the bot identity the row gets. */
export interface WecomBoot {
  botId: string
  platform: FakeWecomPlatform
  savedImages: SavedImage[]
}

/** The weixin variant of the registry bots boot: a seeded weixin record + fake platform. */
export interface WeixinBotsBoot {
  /** The fake iLink platform the adapter's transport lands on. */
  platform: FakeWeixinPlatform
  /** The seeded `ilink_bot_id` (the registry principal and the adapter's botId). */
  botId: string
  /** The credential reference the seeded record carries (the stand-in store keys by it). */
  credential: string
  /** The secret behind the credential reference. */
  secret: string
  /** The binding user the admission gate expects. */
  ownerId: string
  /**
   * The composition preset the seeded record runs; the default `im` is an
   * ordinary weixin bot, the video preset (`yootun-weixin-video`) aims the
   * reset-welcome path at this record with the product welcome entry unchanged.
   */
  agentPreset?: string
}

/** The registry bots boot options: a seeded registry + fake credential store + fake platform. */
export interface BotsBoot {
  /** Seed one wecom bot binding and deliver its fake platform; absent, the registry starts empty. */
  botId?: string
  platform?: FakeWecomPlatform
  /** The credential reference the seeded record carries (the stand-in store keys by it). */
  credential?: string
  secret?: string
  /** Seed one weixin bot binding instead (mutually exclusive with the wecom fields). */
  weixin?: WeixinBotsBoot
}

/** The setup boot options: the scripted protocol answers plus the fake webServer. */
export interface SetupBoot {
  /** The `begin` answers, consumed in order (the Feishu device-authorization flow). */
  begins?: { status: number; body: object }[]
  /** The `poll` answers, consumed in order (the Feishu device-authorization flow). */
  polls?: { status: number; body: object }[]
  /** The iLink QR answers, consumed in order (the WeChat scan-to-bind flow). */
  weixin?: {
    /** The `get_bot_qrcode` answers, consumed in order; `bodyHangs` returns a head-only response whose body never ends. */
    qr: { body?: object; status?: number; bodyHangs?: boolean }[]
    /**
     * The `get_qrcode_status` answers, consumed in order; `hangMs` holds the
     * answer back for that long (longer than a small `pollTimeoutMs` scripts
     * a real long-poll deadline against the real HTTP service).
     */
    statuses: { body: object; status?: number; hangMs?: number }[]
    /** Overrides of the setup plugin's timing config (e.g. a small `pollTimeoutMs`). */
    config?: { requestTimeoutMs?: number; pollTimeoutMs?: number; pollRetryDelaysMs?: number[]; maxPollFailures?: number }
  }
}

/** Composition-wide assembly options beyond the three per-row boots. */
export interface BootOptions {
  /**
   * Shared storage facility: when given, every boot mounts it instead of a fresh in-memory one, so
   * `im_sessions` records persist across boots (the switch drill migrates what a previous boot wrote).
   * The caller owns the facility's lifetime and disposes it after the last boot closed.
   */
  storage?: DomainFacility
  /** Mount the placeholder official adapter (`DrillAdapter`) on the `im-wecom` row instead of the real one. */
  drill?: boolean
  /** Mount the plain `FakeAdapter` (no reaction methods) instead of `ReactingFakeAdapter`; default false. */
  plainAdapter?: boolean
  /**
   * Mount the real `ApprovalService`, register the probe tool (`PROBE_TOOL`, its execute asks at
   * the approval seam) and script the first model request to call it; the test drives the
   * approval card by dispatching a button click. Default false.
   */
  probeTool?: boolean
  /**
   * Script the first model request to call `im_send_file` with `SEND_FILE_PATH`（出站文件放开
   * 轮的组合守卫）：托管会话工具面在 `readOnly` + `publishFiles` 下仍含 `im_send_file`，
   * 执行体经 fs 替身走宿主内文件路径发布。Default false.
   */
  sendFile?: boolean
  /**
   * Mount the real `yootun-im-output-text` renderer (the weixin catalog's output id) instead
   * of the inert stub（微信接入工单 M3 的真实渲染器端到端用例）。Default false.
   */
  realOutputText?: boolean
  /**
   * Mount the real `yootun-im-weixin-setup` plugin (its routes and the scan-to-bind
   * persistence callback) instead of the inert stub. Requires `setup.weixin` script data and
   * the bots boot (the registry plugin writes the binding). Default false.
   */
  weixinSetup?: boolean
  /**
   * The fake iLink platform the mounted weixin adapter talks to once the scan
   * landed（与 `weixinSetup` 同用；扫码 boot 不经 `bots.weixin` 种子注册表，
   * 平台经此独立注入）。`install` rides the `im`-isolated HTTP instance.
   */
  weixinSetupPlatform?: FakeWeixinPlatform
  /**
   * Pin the official `im-session-commands` row to admin-only `/new` with this
   * list: the admitted sender ids only（重置欢迎的被拒用例需要真实拒绝路径，
   * 其余用例保持 schema 默认的 `allow: 'all'`）。
   */
  sessionCommandsAdmins?: string[]
}

/** The renderer id the weixin catalog entries name (the hosted session's spec.output). */
const WEIXIN_OUTPUT_ID = 'yootun-text'

/**
 * 测试内的最小输出渲染器（微信组合契约测试专用，不进产品代码）：注册
 * `yootun-text`，只在轮次终态（done）把已生成的文本段按空行拼接后经
 * `io.send` 发出——产品渲染器 `@yootun/dsh-im-output-text` 属工单 M3。
 */
const outputTextFixture = {
  name: 'yootun-im-output-text',
  inject: ['im'],
  apply: async (child: Context): Promise<void> => {
    imKit.registerOutput(child, {
      id: WEIXIN_OUTPUT_ID,
      begin: (_activity, io) => ({
        update: (_next: ImActivity): void => {},
        end: async (next: ImActivity): Promise<void> => {
          if (next.status !== 'done') return
          const text = next.segments
            .filter((segment): segment is Extract<ImSegment, { kind: 'text' }> => segment.kind === 'text')
            .map(segment => segment.text)
            .join('\n\n')
          if (text.trim() === '') return
          await io.send(h('message', h.text(text)))
        },
      }),
    })
  },
}

/** The group chat the switch drill's placeholder message lands in (the logical chat of the source boot). */
export const DRILL_CHAT_ID = 'wrChat1'
/** The sender of the switch drill's placeholder message. */
export const DRILL_USER_ID = 'u1'
/** The message id of the switch drill's placeholder message. */
export const DRILL_MSG_ID = 'msg_drill_1'

/**
 * Boot the two bundle patches on a real Loader, the Feishu module replaced by a `FakeAdapter`.
 * @param wecom - when given, the `im-wecom` row mounts the real `WecomBot`, wired to the fake
 *   platform through the `http/websocket` hook of the `im`-isolated HTTP instance.
 * @param bots - when given, the `yootun-im-bots` row mounts the real registry plugin: a seeded
 *   registry under a temporary `$DSH_HOME` (when `botId` is given), a fake credential service and
 *   the fake platform for the dynamic mount. The static `im-wecom` / `im-feishu` rows stay
 *   disabled (they are mutually exclusive with the dynamic mounts).
 * @param setup - when given, the `yootun-im-feishu-setup` row runs for real: a fake webServer
 *   captures its routes and the `im`-isolated HTTP answers the scripted protocol sequence.
 * @param options - composition-wide assembly options (shared storage facility, drill placeholder).
 * @returns the live context, the fake platform and the scripted model.
 */
export async function bootComposition(wecom?: WecomBoot, bots?: BotsBoot, setup?: SetupBoot, options?: BootOptions): Promise<Composition> {
  // 进程全局 `DSH_HOME` 在装配入口捕获原值（可能本就缺失），`close()` 精确还原。
  const previousHome = process.env.DSH_HOME
  const root = await mkdtemp(join(tmpdir(), 'yootun-im-composition-'))
  const configPath = join(root, 'cordis.yml')
  await writeFile(configPath, '[]\n')
  if (bots !== undefined) {
    // bots / setup boot 的注册表都落在本组合的临时 $DSH_HOME，不触碰真实 home。
    process.env.DSH_HOME = root
  }
  if (bots !== undefined && (bots.botId !== undefined || bots.weixin !== undefined)) {
    // 注册表种子：启用 bot + 指向 mock 模型的 composition（默认值会指向 yootun
    // 真实路由，本组合没有该 provider）。微信记录带 endpoint 与 ownerId（扫码
    // 成功响应的两件随附信息）。
    const weixin = bots.weixin
    const record = weixin === undefined
      ? {
          id: 'bot-1',
          platform: 'wecom',
          botId: bots.botId,
          secretRef: bots.credential,
          label: 'Registry Bot',
          enabled: true,
          createdAt: '2026-11-30T00:00:00.000Z',
          composition: { agentPreset: 'im', provider: 'mock', model: 'mock', cwd: root },
        }
      : {
          id: 'bot-1',
          platform: 'weixin',
          botId: weixin.botId,
          secretRef: weixin.credential,
          label: 'Weixin Client',
          enabled: true,
          createdAt: '2026-11-30T00:00:00.000Z',
          endpoint: 'https://ilinkai.weixin.qq.com',
          ownerId: weixin.ownerId,
          composition: { agentPreset: weixin.agentPreset ?? 'im', provider: 'mock', model: 'mock', cwd: root },
        }
    await mkdir(join(root, 'yootun', 'im'), { recursive: true })
    await writeFile(join(root, 'yootun', 'im', 'bots.json'), `${JSON.stringify({ schemaVersion: 1, bots: [record] }, null, 2)}\n`)
  }
  const ctx = new Context()
  ctx.baseUrl = `${pathToFileURL(root).href}/`
  await ctx.plugin(Loader)
  ctx.loader.builtins.include = Include

  // The agent stack the hosted sessions run on (the second official loader-composition case).
  const model = options?.probeTool === true
    ? new ProbeModel()
    : options?.sendFile === true ? new SendFileModel() : new BundleModel()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(PersistedSessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  // 审批缝（真机联调修复轮 5 的 probeTool 用例需要）：托管会话策略由 patch 的
  // yootun-im-router 覆盖行钉 ask，审批请求经瀑布流落到桥接插件。
  await ctx.plugin(ApprovalService)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolRegistry)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(JsonlSessionPersistence, { root: join(root, 'sessions'), compression: 'none' })
  await ctx.plugin(AgentLoop)
  await ctx.plugin(CommandRuntime)
  await ctx.plugin(Storage)
  ctx.storage.backend.register('memory', new MemoryStorageBackend())
  const facility = options?.storage ?? new DomainFacility(ctx, { backend: 'memory', routes: {} })
  ctx.storage.mount('domain', facility)
  ctx.provide('storageDomain', facility)
  installStandIn(ctx, 'agentPresets', { mount: async () => {} })
  if (wecom) {
    // 企微用例把入站图片记录下来：解密后的字节经 `attachments.saveImages` 交付。
    installStandIn(ctx, 'attachments', {
      saveImages: async (images: SavedImage[]) => {
        wecom.savedImages.push(...images)
        return images.map((_, index) => ({ id: `att-${index}` }))
      },
      saveFile: async () => ({ id: 'att-file' }),
    })
  } else {
    installStandIn(ctx, 'attachments', { saveImages: async () => [] })
  }
  const setupHandles: SetupHandles | undefined = setup === undefined ? undefined : (() => {
    const routes = new Map<string, CompositionRouteHandler>()
    const credentials = new Map<string, string>()
    // 假 webServer：登记同源路由（status / bots / 两台 setup 的路由），测试直接调 handler。
    installStandIn(ctx, 'webServer', {
      getOrigin: () => 'http://127.0.0.1:3210',
      register: (route: { path: string; handler: CompositionRouteHandler }) => {
        routes.set(route.path, route.handler)
        return () => { routes.delete(route.path) }
      },
    })
    // 假 credentials 服务：飞书脚本沿用「resolve 恒缺」（飞书适配器的真实挂载不
    // 可测，工单 M4 断言到注册表与规则即可，挂载在解析凭据一步记录 fatal）；微信
    // 脚本可写可读——扫码落盘的凭据要能被注册表解析，真实 WeixinBot 才挂得上。
    const resolvable = setup.weixin !== undefined
    installStandIn(ctx, 'credentials', {
      resolve: async (ref: string) => resolvable && credentials.has(ref) ? { value: credentials.get(ref)!, source: 'store' } : undefined,
      describe: async (ref: string) => ({ configured: credentials.has(ref), writable: true }),
      set: async (ref: string, value: string) => { credentials.set(ref, value) },
      unset: async (ref: string) => { credentials.delete(ref) },
    })
    return {
      routes,
      credentials,
      script: {
        begins: setup.begins ?? [],
        polls: setup.polls ?? [],
        ...(setup.weixin !== undefined ? { weixin: setup.weixin } : {}),
      },
    }
  })()
  const botsCredential = bots?.weixin?.credential ?? bots?.credential
  if (botsCredential !== undefined) {
    // 假 credentials 服务：引用名 → secret 的内存替身（registry 只存引用）。
    const credential = botsCredential
    const secret = bots?.weixin?.secret ?? bots?.secret ?? ''
    installStandIn(ctx, 'credentials', {
      resolve: async (ref: string) => ref === credential ? { value: secret, source: 'store' } : undefined,
      describe: async (ref: string) => ({ configured: ref === credential, writable: true }),
      set: async () => {},
      unset: async () => {},
    })
  }
  // fs 替身覆盖 im_read_file / im_send_file 执行体的最小读取面：resolve 把传入路径
  // 直认为常规文件，processPathFromHostPath 回映射成立 → im_send_file 以 file:// URL
  // 发布（宿主内路径不读字节）；sendFile 用例据此断言发布负载，不需要真实文件。
  installStandIn(ctx, 'fs', {
    resolve: async (path: string) => ({ targetKey: path, displayPath: path, kind: 'file' }),
    processPath: (target: { targetKey: string }) => target.targetKey,
    processPathFromHostPath: (hostPath: string) => hostPath,
    fileUrl: (target: { targetKey: string }) => `file://${target.targetKey}`,
    stat: async () => ({ type: 'file', size: 4, version: 'v1' }),
    writeBytes: async () => ({ operation: 'create', version: 'v1' }),
  })
  installStandIn(ctx, 'workingDirectory', { ensure: async () => root })
  ctx.llm.registerAdapter(['mock'], model)

  // 审批桥接用例的探针工具：执行体只在审批缝上挂起一次——放行返回 approved，
  // 其余结果按拒绝抛错（工具失败）。注册在根工具注册表上，托管会话的工具面
  // 因此多出这个探针（既有用例的模型不调用任何工具，不受影响）。
  if (options?.probeTool === true) {
    ctx.tools.register(defineTool({
      name: PROBE_TOOL,
      description: 'Composition-test probe: the whole effect is one approval ask the chat must settle.',
      parameters: {} as const satisfies ParameterSchemaSpec,
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: { status: { type: 'string', required: true } },
        } as const satisfies ValueSchemaSpec,
        render: (_args, value) => [{ type: 'text', text: `probe ${value.status}` }],
      },
      execute: async (_args, exec) => {
        const agent = exec.agent
        if (agent === undefined) throw new Error('the probe tool needs an agent')
        const outcome = await ctx.approval.request({ agent, toolName: PROBE_TOOL, reason: PROBE_REASON })
        if (outcome !== 'allowed-once') throw new Error(`probe rejected (${outcome})`)
        return { status: 'approved' }
      },
    }))
  }

  // The Feishu application module replaced by the in-memory fake platform (platform `lark`,
  // the working-reactions table's entry), which delivers one group @ message and one `/stop`
  // command through the real intake. `plainAdapter` swaps in the method-less FakeAdapter for
  // the capability-absent case; both carry the same platform so only capability varies.
  const fixture = {
    name: 'im-feishu',
    inject: ['satori'],
    apply: async (child: Context): Promise<void> => {
      provideImSources(child)
      const adapter = options?.plainAdapter === true ? FakeAdapter : ReactingFakeAdapter
      // 按钮渲染模式：审批桥接用例从流式负载提取 `[button id=… data=…]` 标记
      // 再派发点击；文本 / p / br 的渲染与 createTextMode 一致，既有用例的负载
      // 断言不受影响。
      await child.plugin(adapter, { platform: 'lark', modes: { text: createButtonMode() }, stream: { text: 'edit' } })
      const bot = child.bots.find((candidate): candidate is FakeAdapter => candidate instanceof FakeAdapter)
      if (bot === undefined) throw new Error('composition fixture: the FakeAdapter bot is not mounted')
      await bot.receive(bot.session({
        type: 'message',
        id: 'evt-1',
        timestamp: 1000,
        message: {
          id: 'm-1',
          chat: { id: 'chat-1', type: 'group' },
          sender: { id: 'user-1', name: 'User' },
          content: h('message', h.text(' 你好')),
          mentions: { self: true, all: false, users: [] },
          time: 1000,
          referrer: undefined,
          raw: null,
        },
      }))
      await bot.receive(bot.session({
        type: 'message',
        id: 'evt-2',
        timestamp: 1001,
        message: {
          id: 'm-stop',
          // Another chat, so the command never cancels the turn the first message started.
          chat: { id: 'chat-2', type: 'group' },
          sender: { id: 'user-1', name: 'User' },
          content: h('message', h.text(' /stop')),
          mentions: { self: true, all: false, users: [] },
          time: 1001,
          referrer: undefined,
          raw: null,
        },
      }))
    },
  }

  // 切换演练（工单 M5）的占位「官方适配器」fixture：挂 `DrillAdapter` 并推一条
  // 群聊 @（与源 boot 同一逻辑聊天，聊天键为占位方案）。模块映射到 `im-wecom`
  // 行，路由 / 渲染 / 注册表三包零改动。
  const drillAdapter: { adapter?: DrillAdapter } = {}
  const drillFixture = {
    name: 'im-wecom',
    inject: ['satori'],
    apply: async (child: Context): Promise<void> => {
      provideImSources(child)
      await child.plugin(DrillAdapter)
      const bot = child.bots.find((candidate): candidate is DrillAdapter => candidate instanceof DrillAdapter)
      if (bot === undefined) throw new Error('composition fixture: the DrillAdapter bot is not mounted')
      drillAdapter.adapter = bot
      await bot.receive(bot.session({
        type: 'message',
        id: DRILL_MSG_ID,
        timestamp: 2000,
        message: {
          id: DRILL_MSG_ID,
          chat: { id: `chat:${DRILL_CHAT_ID}`, type: 'group' },
          sender: { id: DRILL_USER_ID, name: 'User' },
          content: h('message', h.text(' 你好')),
          mentions: { self: true, all: false, users: [] },
          time: 2000,
          referrer: undefined,
          raw: null,
        },
      }))
    },
  }

  const modules = new Map<string, unknown>([
    ['@deepseek-ai/cordis-plugin-http', Http],
    ['@deepseek-ai/cordis-plugin-im-core', Satori],
    ['@deepseek-ai/cordis-plugin-im-markdown', Markdown],
    ['fixture:fake-adapter', fixture],
    ['@deepseek-ai/cordis-plugin-im-adapter-qq', { name: 'im-qq', apply: () => {} }],
    ...(options?.drill
      ? [['@yootun/cordis-plugin-im-adapter-wecom', drillFixture] as const]
      : [['@yootun/cordis-plugin-im-adapter-wecom', WecomAdapter] as const]),
    ['@yootun/dsh-im-feishu-setup', SetupPlugin],
    ['@deepseek-ai/dsh-im', ImService],
    ['@deepseek-ai/dsh-im-session-commands', SessionCommands],
    ['@yootun/dsh-im-reactions', Reactions],
    ['@yootun/dsh-im-router', Router],
    ['@yootun/dsh-im-approval', ApprovalBridge],
    ['@yootun/dsh-im-output-card', OutputCard],
    ['@yootun/dsh-im-bots/admission', AdmissionPlugin],
    ...(bots ? [['@yootun/dsh-im-bots', BotsPlugin] as const] : []),
    ['@yootun/cordis-plugin-im-adapter-weixin', WeixinAdapter],
  ])

  // 上游 0.3.0 起准入规则不再经 im 行配置：组合把产品 patch 与用例覆盖里的来源
  // 收集到这里，Loader 完成后经 ctx.im.sources.provide 注册（启动等待窗内的消息
  // 按上游语义等待规则注册后派发）。
  const imSources: Array<{ id: string; bot: string; writable?: boolean; store?: 'all' | 'addressed' }> = []
  let imSourcesProvided = false
  /** 注册组合收集的准入规则（幂等）：上游 0.3.0 起规则经 ctx.im.sources.provide 注册。 */
  const provideImSources = (child: Context): void => {
    if (imSourcesProvided) return
    imSourcesProvided = true
    for (const source of imSources) {
      child.im.sources.provide({ ...source, chats: [], users: [] })
    }
  }
  const list = bundlePatches()
    // Rows that override entries of the web-app base cannot apply in this composition, and the
    // `im` / `im-feishu` overrides carry `!!js` expressions (env-gated disabled and credentials)
    // that would disable the Feishu row here; the entry configs below replace them directly.
    .filter(patch => !['ui-brand-official', 'llm-pi-ai', 'agent-default-model', 'im', 'im-feishu'].includes(patch.id ?? ''))
  for (const patch of list as PatchList[]) {
    // 路由覆盖行（真机联调修复轮 5）：产品 patch 的顶层同 id 行按 applyPatches
    // 语义整体替换 insert 行的 config（桥接挂载 ⇒ approval ask）。本组合把测
    // 试规则集并进同一份 config，经 Loader 原生合并生效。
    if (patch.id === 'yootun-im-router' && patch.insert === undefined) {
      patch.config = {
        approval: 'ask',
        rules: bots
          ? []
          : [{
              id: 'default',
              // 通配准入来源固定为 yootun-all（admission 插件先注册），规则按 bot 匹配、
              // 不绑定来源 id——与产品语义一致（来源过滤由 router.test.ts 覆盖）。
              sources: ['*'],
              scope: 'both',
              groupPolicy: 'mention',
              composition: { agentPreset: 'im', provider: 'mock', model: 'mock', cwd: root },
              output: 'yootun-card',
              delivery: 'steer',
              sessionKey: 'conversation',
            }],
      }
    }
    // 被拒用例：官方命令行钉 admin-only，绑定人不在名单——真实拒绝路径。
    if (patch.id === 'im-session-commands' && options?.sessionCommandsAdmins !== undefined) {
      patch.config = { ...(patch.config ?? {}), allow: 'admins', admins: options.sessionCommandsAdmins }
    }
    for (const row of patch.insert ?? []) {
      if (row.id === 'im-feishu') {
        // 产品 patch 的 im-feishu 行带 env 门控 disabled（上游 0.3.0 起该行由本产品
        // insert 提供）；夹具要用它挂 FakeAdapter，必须一并清掉 disabled。
        row.name = 'fixture:fake-adapter'
        delete row.disabled
        delete row.config
      }
      if (row.id === 'im') {
        if (bots) {
          // bots boot 走产品语义：通配准入来源 yootun-all 由产品插件 yootun-im-bots
          // 在加载时 provide（上游 0.3.0 起准入规则不再经 im 行配置），准入与
          // composition 全部来自注册表派生的规则提供者；夹具不重复注册（重复 id
          // 会被宿主拒绝）。路由规则 `sources: ['*']` 按 bot 匹配、不绑定来源 id。
          row.config = {
            media: { source: { file: false, internal: false } },
            tools: { readOnly: true, publishFiles: true, fileDir: '.dsh/im' },
          }
        } else {
          // 企微 boot 需要接纳 wecom 来源，并放开 `satori:` 内部媒体（解密路由交付图片）。
          // 通配来源 yootun-all 由产品 patch 的 yootun-im-admission 行（真实插件，见
          // modules 表）注册；夹具只补用例专属来源。
          imSources.push({ id: 'team', bot: 'fake:bot', writable: true, store: 'all' })
          if (wecom) imSources.push({ id: 'wecom', bot: `wecom:${wecom.botId}`, writable: true, store: 'all' })
          row.config = {
            media: { source: { file: false, internal: wecom !== undefined } },
            tools: { readOnly: true, publishFiles: true, fileDir: '.dsh/im' },
          }
        }
      }
      if (row.id === 'im-http' && (wecom !== undefined || bots !== undefined)) {
        // 钩子必须挂在 im 隔离 Http 自己的 fiber 上：cordis 瀑布从服务所在的 fiber
        // 收集监听器，根上下文的钩子收不到隔离实例的事件。官方 im-http 行被替换为
        // 先注册钩子、再按原配置挂载 Http 的 fixture。
        const hookPlatform = wecom?.platform ?? bots?.platform
        const weixinPlatform = bots?.weixin?.platform ?? options?.weixinSetupPlatform
        const script = setupHandles?.script
        row.name = 'fixture:wecom-http'
        const httpConfig = row.config
        delete row.config
        modules.set('fixture:wecom-http', {
          name: 'im-http',
          apply: async (child: Context): Promise<void> => {
            if (hookPlatform !== undefined) {
              // open 用宏任务派发（模块 JSDoc 的时序说明）：监听器注册先于 open。
              child.on('http/websocket', () => {
                setTimeout(() => hookPlatform.open(), 0)
                return hookPlatform
              })
            }
            child.on('http/fetch', (async (url: URL, init: { method?: string; body?: unknown }, _config: unknown, next: () => Promise<Response>) => {
              // 扫码协议脚本（工单 M4 / 微信接入工单 M3）：飞书 begin / poll 与微信
              // get_bot_qrcode / get_qrcode_status 按队列应答；其余 URL（`satori:`
              // 内部路由）交还给瀑布流。
              const form = String(init.body ?? '')
              if (script !== undefined && url.host === 'accounts.feishu.cn' && form.includes('action=begin')) {
                const answer = script.begins.shift()
                if (answer !== undefined) return jsonResponse(answer.status, answer.body)
              }
              if (script !== undefined && url.host === 'accounts.feishu.cn' && form.includes('action=poll')) {
                const answer = script.polls.shift()
                if (answer !== undefined) return jsonResponse(answer.status, answer.body)
              }
              if (script?.weixin !== undefined && url.pathname.endsWith('get_bot_qrcode')) {
                const answer = script.weixin.qr.shift()
                if (answer !== undefined) {
                  if (answer.bodyHangs === true) {
                    // 头立即到达、体永不结束：读体的超时保护（与请求头同一窗口）
                    // 由插件自管，宿主的 timeout 配置不参与。
                    return new Response(new ReadableStream<Uint8Array>({
                      start() { /* never enqueue, never close */ },
                    }), { status: 200, headers: { 'content-type': 'application/json' } })
                  }
                  return jsonResponse(answer.status ?? 200, answer.body ?? {})
                }
              }
              if (script?.weixin !== undefined && url.pathname.endsWith('get_qrcode_status')) {
                const answer = script.weixin.statuses.shift()
                if (answer !== undefined) {
                  if (answer.hangMs !== undefined) {
                    // 挂起应答感知客户端中止：到点的超时中止信号让钩子以中止原因
                    // 拒绝（与真实网络栈的挂起请求被中止同形），而不是照常返回
                    // 迟到的应答——修复前后的超时分类才在这条链路上有区分度。
                    const hangSignal = (init as { signal?: AbortSignal }).signal
                    await new Promise<void>((resolve, reject) => {
                      const timer = setTimeout(() => resolve(), answer.hangMs)
                      const onAbort = (): void => {
                        clearTimeout(timer)
                        reject(hangSignal?.reason ?? new Error('boot composition: the hanging answer was aborted'))
                      }
                      if (hangSignal?.aborted === true) return onAbort()
                      hangSignal?.addEventListener('abort', onAbort, { once: true })
                    })
                  }
                  return jsonResponse(answer.status ?? 200, answer.body)
                }
              }
              if (script !== undefined && url.pathname === '/open-apis/auth/v3/tenant_access_token/internal') {
                return jsonResponse(200, { code: 0, tenant_access_token: 't-scan', expire: 7200 })
              }
              if (script !== undefined && url.pathname === '/open-apis/bot/v3/info/') {
                return jsonResponse(200, { code: 0, bot: { app_name: 'Scripted App', activate_status: 1 } })
              }
              if (hookPlatform !== undefined && hookPlatform.ciphertexts.has(url.href)) return hookPlatform.respondFetch(url.href)
              return await next()
            }))
            if (weixinPlatform !== undefined) {
              // 微信走 HTTPS 长轮询：假平台经 http/fetch 钩子接管挂载适配器的 iLink
              // 请求。注册在协议脚本钩子之后——脚本钩子先应答扫码端点（fake 平台的
              // dispatch 对 ilink origin 一律拦截、不调 next），不认识的端点经 next()
              // 落到假平台。
              weixinPlatform.install(child)
            }
            await child.plugin(Http, httpConfig)
          },
        })
      }
      if (row.id === 'yootun-im-output-text' && bots?.weixin !== undefined) {
        // 微信组合（微信接入工单 M1）：该行挂测试内的最小脚本化渲染器（只在轮次
        // 终态发送文本）。工单 M3 起产品渲染器已落地，真实插件的端到端用例经
        // `realOutputText` 选项走下面的分支；其余 boot 保持惰性 stub。
        modules.set('@yootun/dsh-im-output-text', outputTextFixture)
      }
      if (row.id === 'yootun-im-output-text' && options?.realOutputText === true) {
        // 微信扫码接入组合（微信接入工单 M3）：挂产品渲染器本体。
        modules.set('@yootun/dsh-im-output-text', OutputText)
      }
      if (row.id === 'yootun-im-weixin-setup' && options?.weixinSetup === true) {
        // 微信扫码接入组合：该行真实挂载（其余 boot 保持惰性 stub）；
        // setup.weixin.config 覆盖时序字段（如真实超时用例的小 pollTimeoutMs）。
        const wxSetupConfig = setup?.weixin?.config
        if (wxSetupConfig !== undefined) row.config = { ...row.config, ...wxSetupConfig }
        modules.set('@yootun/dsh-im-weixin-setup', WeixinSetupPlugin)
      }
      if (row.id === 'im-wecom') {
        if (wecom) {
          // 真实适配器按真实配置挂载；长连接由 im 隔离实例的 `http/websocket` 钩子
          // 交付假平台（见 im-http 行处理）。
          delete row.disabled
          row.config = {
            botId: wecom.botId,
            secret: 'wecom-secret-1',
            ws: { heartbeatMs: 10_000, retryTimes: 0, retryInterval: 10, retryLazy: 20, connectTimeoutMs: 1000, displacedBackoffMs: 60_000 },
            reply: { timeoutMs: 2000 },
            stream: { intervalMs: 5 },
          }
        } else if (options?.drill) {
          // 切换演练：该行挂占位官方适配器（模块映射见 modules 表），配置由
          // fixture 自带，行上不留 wecom 字段。
          delete row.disabled
          delete row.config
        } else {
          // 飞书用例保持该行停用（无 DSH_WECOM_BOT_ID 的产品默认）；bots boot 的
          // bot 由注册表动态挂载，静态行同样停用（两者互斥）。
          row.disabled = true
          delete row.config
        }
      }
      // yootun rows outside this work order mount as inert stubs; they contribute no module import.
      if (row.name !== undefined && !modules.has(row.name)) {
        modules.set(row.name, { name: row.id, apply: () => {} })
      }
      if (row.id === 'yootun-im-bots') {
        // 组合的模型目录只有 mock：注册表记录未覆写模型时（扫码落盘的记录只带
        // cwd），托管会话的默认路由必须落回 mock，轮次才能跑完。
        row.config = { ...(row.config ?? {}), defaultProvider: 'mock', defaultModel: 'mock' }
      }
    }
  }

  // The Loader's module map (`internal`) is Node's own surface; this fixture only needs its `import()`.
  Object.defineProperty(ctx.loader, 'internal', {
    configurable: true,
    value: {
      version: 'v2',
      async import(specifier: string) {
        if (!modules.has(specifier)) throw new Error(`unexpected Loader import: ${specifier}`)
        return modules.get(specifier)
      },
    },
  })

  await ctx.loader.create({ name: 'cordis:include', config: { path: pathToFileURL(configPath).href, patches: list } })
  await ctx.loader.await()
  const fake = ctx.bots.find((candidate): candidate is FakeAdapter => candidate instanceof FakeAdapter)
  if (fake === undefined) throw new Error('composition boot: the FakeAdapter bot is not mounted')
  const wecomBot = wecom
    ? ctx.bots.find((candidate): candidate is WecomBot => candidate instanceof WecomBot)
    : undefined
  if (wecom && wecomBot === undefined) throw new Error('composition boot: the WecomBot is not mounted')
  // 注册表的动态挂载是 boot 完成后的异步 effect 链：这里不等待也不断言（与
  // 企微 bots boot 同口径），测试侧对 `composition.weixin` 轮询等待挂载完成。
  const weixinBot = bots?.weixin !== undefined
    ? ctx.bots.find((candidate): candidate is WeixinBot => candidate instanceof WeixinBot)
    : undefined
  return {
    ctx,
    model,
    fake,
    ...(wecom && wecomBot ? { wecom: { bot: wecomBot, platform: wecom.platform, savedImages: wecom.savedImages } } : {}),
    ...(bots?.weixin !== undefined && weixinBot !== undefined
      ? { weixin: { bot: weixinBot, platform: bots.weixin.platform } }
      : {}),
    ...(setupHandles !== undefined ? { setup: setupHandles } : {}),
    ...(options?.drill && drillAdapter.adapter !== undefined ? { drill: { adapter: drillAdapter.adapter } } : {}),
    root,
    async close(): Promise<void> {
      if (bots !== undefined) {
        if (previousHome === undefined) delete process.env.DSH_HOME
        else process.env.DSH_HOME = previousHome
      }
      await ctx.fiber.dispose()
      await rm(root, { recursive: true, force: true })
    },
  }
}
