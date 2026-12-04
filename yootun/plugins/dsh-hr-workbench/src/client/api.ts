/**
 * Host API 客户端：页面只访问本地同源路由
 * （`/api/desktop/yootun/hr-workbench`），不直连任何远端地址；请求契约
 * （30 秒缺省预算、`redirect: 'error'`、same-origin 凭证）与错误收敛统一由
 * kit 的 `createHostAction` 承担；未知传输失败收敛为 `host_unreachable`，业务
 * envelope 以稳定 `reason` 抛出。`import.preview`（xlsx / CSV 解析）与 `export`
 * （工作簿生成）是服务端重动作，单独放宽预算。
 * @module
 */
// 从 kit 叶子模块源码路径导入（非桶），与另外三个工作台的 api.ts 同一种导入
// 形态：桶导出会把组件与其样式表拖进宿主 bundle。
import { createHostAction, type HostResponse } from '@yootun/dsh-client-ui-kit/src/host-action.ts'

export const HOST_PATH = '/api/desktop/yootun/hr-workbench'

export type { HostResponse }

/** 服务端重动作的单独预算（毫秒）：导入文件（xlsx / CSV）解析预览与 xlsx 导出放宽到 90 秒。 */
const HEAVY_ACTION_TIMEOUTS_MS: Readonly<Record<string, number>> = Object.freeze({
  'import.preview': 90_000,
  'export': 90_000,
})

/** 绑定到本工作台同源路由的 Host action 调用器（kit 统一实现）。 */
export const hostAction = createHostAction(HOST_PATH, { actionTimeouts: HEAVY_ACTION_TIMEOUTS_MS })
