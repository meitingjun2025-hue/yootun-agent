/**
 * 快照组合的脚本化审批应答器（官方 ptc-script-retained 场景
 * approve-temporary-run.mjs 同模式）：按到达序号消费补丁注入的决策脚本，
 * 只应答 managed-mcp 会话 guard 提交的 ask；脚本耗尽或未提供时委托 next()
 * fail closed。真实的 approval 审计对（asked/decided）仍由官方 approval
 * 服务写入会话。
 *
 * 放行前等待工具注册：Agent 面工具的注册晚于首个模型请求（组合侧
 * gate-services 经注册表 `tools/change` 桥接的 stdin 锚保证），批准的调用
 * 在其后的 dispatch 才能成功，所以本应答器在放行前等请求的工具真正进入
 * 注册表——等待消费注册表 `tools/change` 事件而非轮询，初始同步读一次
 * 兜底「注册先于监听」的窗口（有界，超时 fail loud），把「批准后执行」
 * 的竞速钉成确定时序。
 */

/** 插件名（组合内唯一）。 */
export const name = 'yootun-managed-mcp-snapshot-approval-answerer'

/** 提供工具注册表的只读视图。 */
export const inject = ['tools']

/** 等待注册的预算（毫秒）；超时即抛错，让场景以明确失败收场。 */
const REGISTRATION_BUDGET_MS = 15_000

/**
 * 注册审批应答 waterfall：`allow` → allowed-once，`reject` → rejected，
 * 其余/越界委托 next()。计数闭包按到达序号推进。
 * @param ctx - fixture 插件上下文（含注入的 tools）。
 * @param config - `decisions` 逗号分隔脚本（如 "reject,allow"）。
 */
export function apply(ctx, config) {
  let answered = 0
  const decisions = typeof config.decisions === 'string' && config.decisions.trim() !== ''
    ? config.decisions.split(',').map(entry => entry.trim())
    : []

  /** Resolve once the requested tool name is registered; bounded, fail loud. */
  const waitRegistered = (toolName) => new Promise((resolve, reject) => {
    if (ctx.tools.getAll().some(definition => definition.name === toolName)) return resolve()
    let stop = () => {}
    const timer = setTimeout(() => {
      stop()
      reject(new Error(`approval-answerer: tool never registered within budget: ${toolName}`))
    }, REGISTRATION_BUDGET_MS)
    stop = ctx.on('tools/change', () => {
      if (!ctx.tools.getAll().some(definition => definition.name === toolName)) return
      clearTimeout(timer)
      stop()
      resolve()
    })
  })

  ctx.on('approval/request', async (request, next) => {
    const decision = decisions[answered]
    answered += 1
    if (decision !== 'allow' && decision !== 'reject') return next()
    if (!request.toolName.startsWith('mcp__yootun-agent__')) return decision === 'allow' ? 'allowed-once' : 'rejected'
    await waitRegistered(request.toolName)
    return decision === 'allow' ? 'allowed-once' : 'rejected'
  })
}
