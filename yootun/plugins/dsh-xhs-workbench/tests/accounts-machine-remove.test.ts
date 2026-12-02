/**
 * accounts-machine 删除账号两步流程回归（account.removeRemote 接入）：本机清理
 * 成功且各项均清理干净后才远端删除；每步失败短路（零下一步调用）且 notice 为
 * 稳定码文案；全部成功提示并刷新列表。
 * 运行：`node --test tests/accounts-machine-remove.test.ts`。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createAccountsMachine, type AccountRow, type AccountsMachinePorts } from '../src/client/accounts-machine.ts'

/** 最小合法账号行：补齐投影必需字段，缺省值不参与断言。 */
const stubRow = (accountId: string, nickname: string): AccountRow => ({
  accountId,
  nickname,
  avatar: null,
  sessionStatus: 'ok',
  sessionCheckedAt: null,
  lastCollectedAt: null,
})

/** 调用记录（action 名 + 参数），供顺序与零调用断言。 */
const calls: string[] = []

/** 假 ports：removeLocal/removeRemote 可编程并记录调用顺序；其余动作不参与本组用例。 */
function fakePorts(overrides: Partial<AccountsMachinePorts> = {}): AccountsMachinePorts {
  return {
    listAccounts: async () => ({ accounts: [stubRow('a1', 'A1')] }),
    beginLogin: async () => ({}),
    loginStatus: async () => ({}),
    probe: async () => ({}),
    removeLocal: async () => {
      calls.push('removeLocal')
      return { status: 'ready', removed: { profile: true, storageState: true } }
    },
    removeRemote: async () => {
      calls.push('removeRemote')
      return undefined
    },
    startCollect: async () => ({}),
    collectStatus: async () => ({ collect: null }),
    cancelCollect: async () => ({}),
    browserStatus: async () => ({ chromeAvailable: true }),
    ...overrides,
  }
}

const flush = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 0))

test('两步顺序：本地清理成功后才调远端删除', async () => {
  calls.length = 0
  const machine = createAccountsMachine(fakePorts())
  machine.init()
  try {
    await flush()
    await machine.removeAccount('a1')
    assert.deepEqual(calls, ['removeLocal', 'removeRemote'], '先 removeLocal 后 removeRemote')
    const notice = machine.get().notice
    assert.equal(notice?.key, 'accounts.removedDone')
    assert.equal(notice?.kind, 'ok')
  } finally {
    machine.stop()
  }
})

test('本机清理部分失败短路：profile 或 storageState 任一未清理干净即不调远端', async () => {
  calls.length = 0
  const machine = createAccountsMachine(fakePorts({
    removeLocal: async () => {
      calls.push('removeLocal')
      return { status: 'ready', removed: { profile: false, storageState: true } }
    },
  }))
  machine.init()
  try {
    await flush()
    await machine.removeAccount('a1')
    assert.deepEqual(calls, ['removeLocal'], '本机未清理干净绝不进入 removeRemote')
    const notice = machine.get().notice
    assert.equal(notice?.kind, 'error')
    assert.equal(notice?.key, 'accounts.removeLocalIncomplete')
  } finally {
    machine.stop()
  }
})

test('本地失败短路：不调远端，notice 为本地失败文案', async () => {
  calls.length = 0
  const machine = createAccountsMachine(fakePorts({
    removeLocal: async () => {
      calls.push('removeLocal')
      throw new Error('PROFILE_BUSY')
    },
  }))
  machine.init()
  try {
    await flush()
    await machine.removeAccount('a1')
    assert.deepEqual(calls, ['removeLocal'], '本地失败绝不进入 removeRemote')
    const notice = machine.get().notice
    assert.equal(notice?.kind, 'error')
    assert.equal(notice?.reason, 'PROFILE_BUSY')
  } finally {
    machine.stop()
  }
})

test('远端失败短路：notice 为稳定码文案（RUN_STILL_ACTIVE 专属提示）', async () => {
  calls.length = 0
  const machine = createAccountsMachine(fakePorts({
    removeRemote: async () => {
      calls.push('removeRemote')
      throw new Error('RUN_STILL_ACTIVE')
    },
  }))
  machine.init()
  try {
    await flush()
    await machine.removeAccount('a1')
    assert.deepEqual(calls, ['removeLocal', 'removeRemote'], '远端失败发生在两步之后')
    const notice = machine.get().notice
    assert.equal(notice?.kind, 'error')
    assert.equal(notice?.key, 'reason.RUN_STILL_ACTIVE', '稳定码映射为专属文案键')
    assert.equal(notice?.reason, 'RUN_STILL_ACTIVE')
  } finally {
    machine.stop()
  }
})

test('成功路径：notice ok「账号已删除」且刷新列表', async () => {
  calls.length = 0
  let listCalls = 0
  const machine = createAccountsMachine(fakePorts({
    listAccounts: async () => {
      listCalls += 1
      return { accounts: [stubRow('a1', 'A1')] }
    },
  }))
  machine.init()
  try {
    await flush()
    const before = listCalls
    await machine.removeAccount('a1')
    const notice = machine.get().notice
    assert.equal(notice?.kind, 'ok')
    assert.equal(notice?.key, 'accounts.removedDone')
    assert.ok(listCalls > before, '删除成功后刷新账号列表')
  } finally {
    machine.stop()
  }
})
