/**
 * 快照组合的门禁输入替身（合成凭证，仅本目录场景使用）：本组合按官方
 * base bundle 的 profileContext 条件显式禁用 settings/config-editor，且
 * headless 不装载 credentials-local；managed-mcp 激活门禁的 settings 与
 * credentials 输入由本 fixture 以组合装配提供与生产同形状的最小实现——
 * `settings.describe` 暴露已激活的 `yootun-access` 快照（字段集对应
 * `@yootun/dsh-client-ui-access` 的 Config），`credentials.resolve` 只应答
 * `MODELS_API_KEY`。guard、supervisor、审批与回放路径全部保持真实。
 *
 * 本插件同时把 Agent 面工具的真实注册完成事件桥接给假服务：监听注册表
 * `tools/change`，观察到 `mcp__yootun-agent__` 前缀工具后向假服务的
 * `/__tools-ready` 上报当前前缀注册数；假服务在数量达到其广播数时放行
 * 驱动的 stdin 锚。注入私面（yootun-workbench / yootun-catalog）与 Agent
 * 面由此区分：私面前缀不进入上报计数。
 */

/** 插件名（组合内唯一）。 */
export const name = 'yootun-managed-mcp-snapshot-gate-services'

/** 提供工具注册表的只读视图。 */
export const inject = ['tools']

/** Agent 面公开工具名前缀（与官方 mcp-client 的 server 限定名规则一致）。 */
const AGENT_TOOL_PREFIX = 'mcp__yootun-agent__'

/**
 * 提供门禁输入替身与注册就绪上报；注册随本插件 fiber 卸载。
 * @param ctx - fixture 插件上下文（含注入的 tools）。
 */
export function apply(ctx) {
  ctx.reflect.provide('settings', {
    describe: () => [{
      ns: 'yootun-access',
      value: { setupComplete: true, validationVersion: 1, enabledPlugins: [], modelId: 'deepseek-v4-flash' },
    }],
  })
  ctx.reflect.provide('credentials', {
    resolve: async (ref) => ref === 'MODELS_API_KEY'
      ? { source: 'snapshot-fixture', value: process.env.MODELS_API_KEY ?? '' }
      : undefined,
  })

  const readyUrl = new URL('/__tools-ready', process.env.YOOTUN_AGENT_MCP_URL)
  const report = () => {
    // 组合装配早期 native/PTC registry 尚未装载，getAll 会拒绝（
    // ToolRegistryUnavailableError）：这是等待态而非故障，交由后续
    // tools/change（含 root registry 装载本身）重试上报。
    let count = 0
    try {
      count = ctx.tools.getAll().filter(definition => definition.name.startsWith(AGENT_TOOL_PREFIX)).length
    } catch {
      return
    }
    if (count === 0) return
    void fetch(readyUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ count }),
    }).then(() => undefined, () => undefined)
  }
  // 初始读一次兜底「注册先于监听」的窗口，之后每次注册表变更实时上报。
  report()
  ctx.on('tools/change', () => { report() })
}
