/**
 * 创建与修复共用的权限清单：官方 `adapter-lark` 实际调用的 API 推导的 tenant
 * scopes + 长连接事件订阅 + 卡片回调。每个名称对照开放平台文档核实过（2026-11-30，
 * 依据见 README「API → scope」对照表）。刻意不申请的敏感/无关面：全群消息
 * `im:message.group_msg`（设计只接纳 @ 消息，群聊历史读取随之不可用，见
 * `extraTenantScopes`）、Slash 命令面 `application:app_slash_command:*`（原生
 * 面板列为不做）、CardKit `cardkit:card:write`（官方适配器的卡片是
 * `interactive` 消息走 PATCH，不是 CardKit 实体）。
 * @module
 */
import type { RegistrationAddons } from './protocol.ts'

/**
 * Tenant scopes 每个名称的核实依据（开放平台文档「权限要求」，2026-11-30）：
 *
 * - `im:message.p2p_msg:readonly` — 接收消息事件的单聊项（接收消息 im.message.receive_v1）。
 * - `im:message.group_at_msg:readonly` — 接收消息事件的群聊 @ 机器人项。
 * - `im:message:send_as_bot` — 发送 / 回复 / 更新卡片（PATCH）/ 撤回消息的任一权限项。
 * - `im:message:readonly` — 读取指定消息、读取消息资源文件、读取表情回复列表的任一权限项。
 * - `im:message.reactions:write_only` — 添加 / 删除表情回复的专有权限项。
 * - `im:resource` — 上传图片 / 上传文件的任一权限项（下载图片与获取机器人信息不要求权限）。
 * - `im:chat:readonly` — 获取群信息与获取群成员列表的任一权限项。
 */
export const TENANT_SCOPES: readonly string[] = [
  'im:message.p2p_msg:readonly',
  'im:message.group_at_msg:readonly',
  'im:message:send_as_bot',
  'im:message:readonly',
  'im:message.reactions:write_only',
  'im:resource',
  'im:chat:readonly',
]

/** 长连接订阅的接收消息事件（im.message.receive_v1；权限项同上表前两行）。 */
export const RECEIVE_EVENT = 'im.message.receive_v1'

/** 卡片按钮回调（card.action.trigger；文档「权限要求：暂无」）。 */
export const CARD_ACTION_CALLBACK = 'card.action.trigger'

/**
 * Build the addons manifest both modes share: the verified tenant scopes (the
 * deployment's extras appended, first occurrence wins), the receive event and
 * the card-action callback, with `preset: false` so the landing page only
 * confirms what this list carries.
 * @param extraTenantScopes - the deployment's additional tenant scopes.
 * @returns the addons manifest.
 */
export function buildAddons(extraTenantScopes: readonly string[]): RegistrationAddons {
  const tenant = [...new Set([...TENANT_SCOPES, ...extraTenantScopes])]
  return {
    preset: false,
    scopes: { tenant },
    events: { items: { tenant: [RECEIVE_EVENT] } },
    callbacks: { items: [CARD_ACTION_CALLBACK] },
  }
}
