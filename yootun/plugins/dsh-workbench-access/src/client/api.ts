/** 同源 Host action 调用器（kit 统一实现；30 秒缺省预算足够）。 */
import { createHostAction, type HostResponse } from '@yootun/dsh-client-ui-kit/src/host-action.ts'

/** Same-origin access route path. */
export const HOST_PATH = '/api/desktop/yootun/workbench-access'
export type { HostResponse }
/** The access resolver action caller. */
export const hostAction = createHostAction(HOST_PATH)
