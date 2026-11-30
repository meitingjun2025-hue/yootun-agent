/**
 * 平台中立红线用例骨架：`dsh-im-router`、`dsh-im-output-card`、`dsh-im-bots`、
 * `dsh-client-ui-im` 的 `src/**` 不得含 `wecom` / `lark` / `feishu` 字面量（配置
 * 与测试夹具除外）。随 M1 的路由与渲染器实现生效，M0 占位跳过。
 * 运行：`pnpm --filter @yootun/cordis-plugin-im-adapter-wecom test`。
 */
import { test } from 'node:test'

test('business plugins stay platform-neutral (M1)', { skip: 'enforced from M1' }, () => {})
