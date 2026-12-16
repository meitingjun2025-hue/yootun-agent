/**
 * 员工分区与受控路径测试（node --test）：stateDir 解析（env 覆盖与缺省根）、
 * 员工段派生（稳定、防碰撞、安全字符集）、员工根目录布局、按内部 ID 与白名单
 * 扩展名构造原图/缩略图路径（非法 ID 与扩展名拒绝，不拼任意路径）。
 * 运行：`node --test tests/store-partition.test.ts`。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  CREATIVE_STATE_DIR_ENV,
  DEFAULT_STATE_DIR_SEGMENTS,
  employeeRootLayout,
  employeeSegment,
  originalExtensions,
  resolveStateDir,
} from '../src/host/partition.ts'
import { newAssetId, newRunId } from '../src/host/ids.ts'

test('stateDir 解析：env 覆盖优先，缺省为 ~/.dofe/<dir>', () => {
  const custom = '/tmp/creative-root-a'
  assert.equal(resolveStateDir({ [CREATIVE_STATE_DIR_ENV]: custom }), custom)
  assert.equal(
    resolveStateDir({}),
    join(homedir(), ...DEFAULT_STATE_DIR_SEGMENTS),
  )
  // 空串覆盖不生效（按缺省根）。
  assert.equal(resolveStateDir({ [CREATIVE_STATE_DIR_ENV]: '' }), join(homedir(), ...DEFAULT_STATE_DIR_SEGMENTS))
})

test('员工段派生：稳定、防碰撞、安全字符集、不泄露原文', () => {
  const a = employeeSegment('employee-001')
  assert.equal(a, employeeSegment('employee-001'), 'same id maps to the same segment')
  assert.match(a, /^emp-[0-9a-f]{32}$/u)
  assert.equal(a.includes('employee-001'), false, 'segment must not carry the raw employee id')
  // 不同员工不同段；会被朴素字符替换合并的输入在此保持不同。
  assert.notEqual(employeeSegment('employee-001'), employeeSegment('employee-002'))
  assert.notEqual(employeeSegment('a/b'), employeeSegment('a?b'))
  assert.notEqual(employeeSegment('甲'), employeeSegment('乙'))
  // 空员工 id 拒绝（装配期错误，fail loud）。
  assert.throws(() => employeeSegment(''), /employee/i)
})

test('员工根布局：employees/<段>/ 下的 index、originals、thumbs、staging', () => {
  const stateDir = resolveStateDir({})
  const layout = employeeRootLayout(stateDir, 'employee-001')
  const seg = employeeSegment('employee-001')
  assert.equal(layout.root, join(stateDir, 'employees', seg))
  assert.equal(layout.indexFile, join(layout.root, 'index.json'))
  assert.equal(layout.originalsDir, join(layout.root, 'originals'))
  assert.equal(layout.thumbsDir, join(layout.root, 'thumbs'))
  assert.equal(layout.stagingDir, join(layout.root, 'staging'))
  // 同一 employeeId 在不同 stateDir 下互不影响。
  const other = employeeRootLayout('/tmp/creative-root-b', 'employee-001')
  assert.equal(other.root, join('/tmp/creative-root-b', 'employees', seg))
})

test('受控文件路径：合法 assetId + 白名单扩展名；非法值拒绝', () => {
  const layout = employeeRootLayout('/tmp/creative-root-c', 'employee-001')
  const assetId = newAssetId()
  // 路径构造收 string 并在内部校验格式（文件恢复处的同一条入口）。
  assert.equal(layout.originalPath(assetId, 'png'), join(layout.originalsDir, `${assetId}.png`))
  assert.equal(layout.thumbPath(assetId, 'jpeg'), join(layout.thumbsDir, `${assetId}.jpeg`))
  for (const bad of ['../../escape', 'cwa-not-a-uuid', `${newAssetId()}/x`, '']) {
    assert.throws(() => layout.originalPath(bad, 'png'), `originalPath should reject assetId ${bad}`)
  }
  assert.throws(() => layout.thumbPath(assetId, 'gif'), 'thumbPath should reject a non-whitelisted extension')
  assert.throws(() => layout.originalPath(assetId, '../x'), 'originalPath should reject a path-like extension')
  // 白名单与产品格式一致：PNG/JPEG。
  assert.deepEqual([...originalExtensions], ['png', 'jpeg'])
})

test('布局类型携带受控段：runId 不参与路径（作品键是 (runId,index) + assetId）', () => {
  // 防回归占位：runId 只进索引与日志，不构造磁盘路径。
  const runId = newRunId()
  const layout = employeeRootLayout('/tmp/creative-root-d', 'employee-001')
  const layoutKeys = Object.keys(layout)
  assert.equal(layoutKeys.some((key) => key.toLowerCase().includes('run')), false)
  void runId
})
