/**
 * 幂等键模板测试（node --test）：8 个模板的形状锁定——前缀、键段数、段非空。
 * 服务端按模板前缀校验（实施单 1130 §2.2）；键形错（前缀不符 / 后缀空段）会被
 * 服务端 INVALID_IDEMPOTENCY_KEY 拒绝，本文件锁定设备端生成的键永不出这些形态。
 * 运行：`node --test tests/idempotency.test.ts`。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  accountRemoveIdempotencyKey, accountSaveIdempotencyKey, attemptUuid, heartbeatIdempotencyKey,
  ingestBatchIdempotencyKey, ingestDailyIdempotencyKey, listMetaIdempotencyKey, runFinishIdempotencyKey,
  runStartIdempotencyKey, sessionIdempotencyKey,
} from '../src/idempotency.ts'

/** 键形状断言：前缀、段数、每段非空。 */
function assertKeyShape(key: string, prefix: string, expectedSegments: number, label: string): void {
  assert.ok(key.startsWith(`${prefix}:`), `${label}: 前缀不符 ${key}`)
  const segments = key.split(':')
  assert.equal(segments.length, expectedSegments, `${label}: 段数不符 ${key}`)
  for (const segment of segments) assert.ok(segment !== '', `${label}: 存在空段 ${key}`)
}

test('attemptUuid：32 位小写 hex（run_start 键段的白名单后缀）', () => {
  const value = attemptUuid()
  assert.equal(value.length, 32)
  assert.match(value, /^[0-9a-f]{32}$/u)
  assert.notEqual(value, attemptUuid())
})

test('sessionIdempotencyKey：xhs:session:{accountId}:{seq}（seq 空段拒绝形态不出现）', () => {
  assertKeyShape(sessionIdempotencyKey('acc-1', 1), 'xhs:session', 4, 'session')
  assert.equal(sessionIdempotencyKey('6a69bec20000000013003800', 42), 'xhs:session:6a69bec20000000013003800:42')
})

test('accountSaveIdempotencyKey：xhs:account:{accountId}:{stamp}（默认刻意时间戳）', () => {
  const key = accountSaveIdempotencyKey('acc-1', 1700000000000)
  assertKeyShape(key, 'xhs:account', 4, 'account')
  assert.equal(key, 'xhs:account:acc-1:1700000000000')
  assert.ok(accountSaveIdempotencyKey('acc-1').startsWith('xhs:account:acc-1:'))
})

test('accountRemoveIdempotencyKey：xhs:account_remove:{accountId}:{stamp}（与 account_save 同形；服务端要求 stamp 尾段）', () => {
  const key = accountRemoveIdempotencyKey('acc-1', 1700000000000)
  assertKeyShape(key, 'xhs:account_remove', 4, 'account_remove')
  assert.equal(key, 'xhs:account_remove:acc-1:1700000000000')
  assert.ok(accountRemoveIdempotencyKey('acc-1').startsWith('xhs:account_remove:acc-1:'))
  // 每次操作新键（默认时间戳单调，重发不撞收据）。
  assert.notEqual(accountRemoveIdempotencyKey('acc-1'), accountRemoveIdempotencyKey('acc-1', 1700000000001))
})

test('runStartIdempotencyKey：xhs:run_start:{attemptId}（尝试号非空）', () => {
  const key = runStartIdempotencyKey(attemptUuid())
  assertKeyShape(key, 'xhs:run_start', 3, 'run_start')
  assert.equal(runStartIdempotencyKey('abc123'), 'xhs:run_start:abc123')
})

test('listMetaIdempotencyKey：xhs:list_meta:{runId}', () => {
  const key = listMetaIdempotencyKey('run-1')
  assertKeyShape(key, 'xhs:list_meta', 3, 'list_meta')
  assert.equal(key, 'xhs:list_meta:run-1')
})

test('heartbeatIdempotencyKey：xhs:heartbeat:{runId}:{seq}（seq 单调）', () => {
  const key = heartbeatIdempotencyKey('run-1', 7)
  assertKeyShape(key, 'xhs:heartbeat', 4, 'heartbeat')
  assert.equal(key, 'xhs:heartbeat:run-1:7')
  assert.notEqual(heartbeatIdempotencyKey('run-1', 7), heartbeatIdempotencyKey('run-1', 8))
})

test('ingestBatchIdempotencyKey：xhs:ingest:{runId}:{batchNo}', () => {
  const key = ingestBatchIdempotencyKey('run-1', 2)
  assertKeyShape(key, 'xhs:ingest', 4, 'ingest')
  assert.equal(key, 'xhs:ingest:run-1:2')
})

test('ingestDailyIdempotencyKey：xhs:daily:{runId}', () => {
  const key = ingestDailyIdempotencyKey('run-1')
  assertKeyShape(key, 'xhs:daily', 3, 'daily')
  assert.equal(key, 'xhs:daily:run-1')
})

test('runFinishIdempotencyKey：xhs:run_finish:{runId}', () => {
  const key = runFinishIdempotencyKey('run-1')
  assertKeyShape(key, 'xhs:run_finish', 3, 'run_finish')
  assert.equal(key, 'xhs:run_finish:run-1')
})

test('键最坏长度在服务端约束内（accountId/runId 取 80、seq 取 16 位整数，实施单 §2.2）', () => {
  const wide = 'a'.repeat(80)
  const seq16 = 9_000_000_000_000_000
  assert.ok(sessionIdempotencyKey(wide, seq16).length <= 113)
  // 'xhs:account:' 实为 12 字符（实施单 §2.2 的 11 + 80 + 1 + 13 算式少计 1；
  // 106 ≤ 服务端键约束 128，无实际影响）。
  assert.ok(accountSaveIdempotencyKey(wide, 1700000000000).length <= 106)
  assert.ok(runStartIdempotencyKey('a'.repeat(32)).length <= 46)
  assert.ok(listMetaIdempotencyKey(wide).length <= 95)
  assert.ok(heartbeatIdempotencyKey(wide, seq16).length <= 115)
  assert.ok(ingestBatchIdempotencyKey(wide, 999_999).length <= 98)
  assert.ok(ingestDailyIdempotencyKey(wide).length <= 90)
  assert.ok(runFinishIdempotencyKey(wide).length <= 96)
})
