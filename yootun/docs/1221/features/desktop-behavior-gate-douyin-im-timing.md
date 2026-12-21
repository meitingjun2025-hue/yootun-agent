# 抖音与 IM 机器人行为测试稳定性

2026-12-21 · [当日索引](../00-overview.md) · [跨仓流程](../../cross-repo-sync.md)

## 1. 范围

桌面打包运行 `50760953106` 的抖音成员下拉用例失败：成员筛选按钮出现时总览目录仍在加载，按钮处于禁用态，点击不会打开菜单。本地并发门禁还复现了另外两类失败：排期页账号条在默认选中 effect 落定前读取 `aria-pressed`；IM 机器人测试卸载后删除临时目录报 `ENOTEMPTY`，根因是首装配与串行链仍在临时根下写注册表、建工作目录，与清理删除竞争。

## 2. 契约增量

抖音两处仅调整测试的就绪信号，不改变产品请求、菜单、默认选中或渲染行为。IM 机器人卸载新增静止收尾：dispose 旗标先行，卸载等待首装配、挂载链、写链、分组链与按根目录写队列全部落定后返回；不新增超时、重试或放宽清理错误。

## 3. 影响面

- `yootun/plugins/dsh-douyin-workbench/tests/client/members.test.tsx`：两处成员筛选点击前等待按钮可用。
- `yootun/plugins/dsh-douyin-workbench/tests/client/douyin-client.test.tsx`：账号条选中态等待 effect 落定。
- `yootun/plugins/dsh-im-bots/src/index.ts`：首装配改为可等待任务并覆盖启动挂载；新增卸载排空 effect。
- `yootun/plugins/dsh-im-bots/tests/bots.test.ts`：新增确定性回归，用凭证解析屏障卡住启动挂载，关闭后断言临时根目录完全删除。
- 不改 Tools、部署仓与官方目录；不改 CI 并发、重试或超时策略。

## 4. 状态回填

2026-12-21，`main`：三处修复完成，本地行为门禁 30 包通过，远端桌面打包由发布人员重新发起。

## 5. 验收

- 抖音探针：旧成员下拉用例在 240ms 目录延迟下复现远端失败；修复后同延迟下通过。
- 抖音两文件 208 项客户端测试通过；整包 20 个 host 测试文件与 298 项客户端测试通过。
- IM 机器人新增确定性回归：启动目录就绪后关闭，旧实现卸载提前返回必败；新实现等待挂载收口、放行后临时根目录完全删除。整包 151 项通过；同回归在 6 份套件并发压力下 24/24 通过。
- `typecheck-tests.mjs` 351 文件 0 错误；根 `pnpm run lint` 通过；`git diff --check` 干净。
- 注入品牌环境、默认并发 3 执行 `node yootun/scripts/self-test.mjs --behavior-gate`，30 个包全部通过。

## 6. 第二轮：IM 机器人套件其余三处两步式竞态

远端运行 `50799863737` 的 `dsh-im-bots` 失败在 `workspace-group.test.ts:328`（分组顺序读到 `[派生, Existing]`）。该用例只等「分组出现」就断言顺序，而登记是「`create` 前插 → `setTitle` → `insertBefore` 移到末尾」三步。同轮 8 份套件并发压力另枚举出两处同类问题：`bots.test.ts` 两条 fatal 用例只等内存态就读 state 文件（落盘是 fire-and-forget）；`workspace-migration.test.ts` 只等注册表删除 cwd 就断言目录已移走（移动在注册表提交之后）。三处均改为等待最终事实（最终顺序 / state 文件落 fatal / 旧目录消失且目标文件可读）后再核对，产品代码不变。

验收：修复前 8×4 并发 13/32 轮失败；修复后 32/32 轮零失败，`workspace-group`、`bots`、`workspace-migration` 定向全过。
