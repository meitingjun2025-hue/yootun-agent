/**
 * 解析层测试（node --test；fixture 驱动，实施单 1130 §2.6 R1–R11 与附录 B
 * T12）：全部输入来自 tests/fixtures/creator-api/ 的探测样本（response.json），
 * 结构漂移即显式失败；R6 单位换算（analyze/list 0.118 → 11.8）单测锁定。
 * 运行：`node --test tests/parse.test.ts`。
 */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  ANALYZE_PAGE_SIZE, NOTE_TYPE_MAP, ParseCollectError, WORK_PUBLISH_SINCE_ISO, WORK_PUBLISH_SINCE_MS,
  filterInRange, mapAnalyzeWork, parseAccountBase, parseAnalyzeListPage, parseFansOverall,
  parseFansPortrait, parseUserInfo, resolveClientStatus,
} from '../src/parse.ts'

const FIXTURE_DIR = join(fileURLToPath(new URL('.', import.meta.url)), 'fixtures', 'creator-api')

/** 读一份 sample.json 的业务响应体（response.json）。 */
async function sampleResponse(...segments: string[]): Promise<unknown> {
  const raw = JSON.parse(await readFile(join(FIXTURE_DIR, ...segments), 'utf8')) as { response: { json: unknown } }
  return raw.response.json
}

test('parseAnalyzeListPage：02 样本 10 行 + total=21；nextPage 按 R10 计算', async () => {
  const raw = await sampleResponse('02-click-内容分析', 'GET-api-galaxy-creator-datacenter-note-analyze-list-0.sample.json')
  const page1 = parseAnalyzeListPage(raw, { pageNum: 1, pageSize: ANALYZE_PAGE_SIZE })
  assert.equal(page1.rawCount, 10)
  assert.equal(page1.works.length, 10)
  assert.equal(page1.total, 21)
  // 第 2 页（2×50=100 ≥ 21）已覆盖 → 终止。
  assert.equal(page1.nextPage, null)
  const small = parseAnalyzeListPage(raw, { pageNum: 1, pageSize: 10 })
  assert.equal(small.nextPage, 2, '1×10 < 21 → 下一页')
  assert.equal(parseAnalyzeListPage(raw, { pageNum: 2, pageSize: 10 }).nextPage, 3, '2×10=20 < 21 → 下一页')
  assert.equal(parseAnalyzeListPage(raw, { pageNum: 3, pageSize: 10 }).nextPage, null, '3×10 ≥ 21 → 终止')
})

test('parseAnalyzeListPage：note_infos 非数组结构漂移 → COLLECT_FAILED；code=-1 业务码由 requireBusinessOk 判 SESSION_EXPIRED', async () => {
  assert.throws(() => parseAnalyzeListPage({ success: true, code: 0, data: {} }), (error: unknown) =>
    error instanceof ParseCollectError && error.code === 'COLLECT_FAILED')
  assert.throws(() => parseAnalyzeListPage({ success: true, code: 0, data: { note_infos: 'nope' } }), (error: unknown) =>
    error instanceof ParseCollectError && error.code === 'COLLECT_FAILED')
})

test('mapAnalyzeWork：02 样本首行字段齐全（§2.5 映射）', async () => {
  const raw = await sampleResponse('02-click-内容分析', 'GET-api-galaxy-creator-datacenter-note-analyze-list-0.sample.json')
  const { works } = parseAnalyzeListPage(raw)
  const first = works[0] ?? null
  assert.ok(first !== null)
  const payload = mapAnalyzeWork(first)
  assert.ok(payload !== null)
  assert.equal(payload.work_id, '6b0bb814000000002303c06d')
  assert.equal(payload.title, '世界不缺化妆品，缺真实使命')
  assert.equal(payload.url, 'https://www.xiaohongshu.com/explore/6b0bb814000000002303c06d')
  assert.equal(payload.note_type, 'normal')
  assert.equal(payload.publish_time, new Date(1795930132000).toISOString())
  assert.equal(payload.imp_count, 935)
  assert.equal(payload.view_count, 176)
  assert.equal(payload.like_count, 14)
  assert.equal(payload.collect_count, 5)
  assert.equal(payload.comment_count, 0)
  assert.equal(payload.share_count, 1)
  assert.equal(payload.danmaku_count, 0)
  assert.equal(payload.fans_gain_count, 0)
  assert.equal(payload.avg_view_time_s, 17)
  assert.equal(payload.cover_click_rate_pct, 11.8)
  assert.equal(payload.data_gap, undefined)
})

test('mapAnalyzeWork：R6 封面点击率单位（0.118 → 11.8；越界记缺口不透传）', () => {
  assert.equal(mapAnalyzeWork({ id: 'w1', coverClickRate: 0.118 })?.cover_click_rate_pct, 11.8)
  assert.equal(mapAnalyzeWork({ id: 'w1', coverClickRate: 0.0215 })?.cover_click_rate_pct, 2.15)
  // 越出 0..100 的异常值不上报（服务端 le=100 会拒批）。
  assert.equal(mapAnalyzeWork({ id: 'w1', coverClickRate: 12 })?.cover_click_rate_pct, undefined)
  assert.equal(mapAnalyzeWork({ id: 'w1' })?.cover_click_rate_pct, undefined, '缺失省略键')
})

test('mapAnalyzeWork：R5 type 映射（1→normal、2→video、99→null+缺口；缺 id 整行拒绝）', () => {
  assert.equal(mapAnalyzeWork({ id: 'w1', type: 1 })?.note_type, NOTE_TYPE_MAP[1])
  assert.equal(mapAnalyzeWork({ id: 'w2', type: 2 })?.note_type, NOTE_TYPE_MAP[2])
  const unknown = mapAnalyzeWork({ id: 'w3', type: 99 })
  assert.equal(unknown?.note_type, undefined, '非法 type 不映射（R7 缺省键）')
  const gap = (unknown?.data_gap ?? {}) as Record<string, { reason: string }>
  assert.equal(gap.note_type?.reason, 'not_exposed')
  assert.equal(mapAnalyzeWork({ type: 1 }), null, '缺 id 整行拒绝')
  assert.equal(mapAnalyzeWork(null), null)
})

test('filterInRange：R8/R9 三类计数（范围内 / 范围外 / 缺 post_time 不入库）', () => {
  const works = [
    { work_id: 'in1', publish_time: '2026-06-15T00:00:00.000Z' },
    { work_id: 'out1', publish_time: '2026-05-01T00:00:00.000Z' },
    { work_id: 'missing1' },
    { work_id: 'in2', publish_time: '2026-11-01T00:00:00.000Z' },
  ]
  const result = filterInRange(works)
  assert.deepEqual(result.kept.map(work => work.work_id), ['in1', 'in2'])
  assert.equal(result.outOfRangeCount, 1)
  assert.equal(result.missingPublishTimeCount, 1)
  // 范围起点与抖音字面量一致（2026-05-31T16:00:00Z 毫秒）。
  assert.equal(Date.parse(WORK_PUBLISH_SINCE_ISO), WORK_PUBLISH_SINCE_MS)
})

test('parseAccountBase：01 样本 30 行、倒序输入按 day 升序、比率取 count_with_double、计数取 count', async () => {
  const raw = await sampleResponse('01-click-账号概览', 'GET-api-galaxy-v2-creator-datacenter-account-base-0.sample.json')
  const { metrics } = parseAccountBase(raw, { todayIso: '2026-11-30' })
  assert.equal(metrics.length, 30)
  const days = metrics.map(row => String(row.day))
  assert.deepEqual(days, [...days].sort(), '输出按 day 升序')
  assert.equal(days[0], '2026-10-31')
  assert.equal(days.at(-1), '2026-11-29')
  // 计数类取 count（impl_count_list first 的 count_with_double 恒 0，不采信）。
  const latest = metrics.at(-1)
  assert.ok(latest !== undefined)
  assert.equal(latest.imp_count, 17090)
  assert.equal(latest.view_count, 3092)
  // 比率类取 count_with_double（avg_view_time_list first：count=23、double=23.2）。
  assert.equal(latest.avg_view_time_s, 23.2)
  assert.equal(latest.cover_click_rate_pct, 18.8)
  assert.equal(latest.video_full_view_rate_pct, 0)
  // net_rise_fans_count 可负（样本非负；负值不被 ge=0 过滤丢弃的口径由列表分组保证）。
  assert.ok('net_rise_fans_count' in latest)
})

test('parseAccountBase：R4/R14 今天行丢弃（todayIso 注入）', async () => {
  const raw = await sampleResponse('01-click-账号概览', 'GET-api-galaxy-v2-creator-datacenter-account-base-0.sample.json')
  const { metrics } = parseAccountBase(raw, { todayIso: '2026-11-29' })
  assert.equal(metrics.length, 29, '2026-11-29（序列最新日）按今天丢弃')
  const { metrics: allKept } = parseAccountBase(raw, { todayIso: '2026-12-01' })
  assert.equal(allKept.length, 30)
})

test('parseFansOverall：03 样本 30 行正序、summary 取 thirty 汇总', async () => {
  const raw = await sampleResponse('03-click-粉丝数据', 'GET-api-galaxy-creator-data-fans-overall_new-0.sample.json')
  const { daily, summary } = parseFansOverall(raw, { todayIso: '2026-11-30' })
  assert.equal(daily.length, 30, 'fans 序列止于 2026-11-28，相对今天（11-30）全保留')
  const days = daily.map(row => String(row.day))
  assert.deepEqual(days, [...days].sort())
  assert.equal(days[0], '2026-10-30')
  assert.equal(days.at(-1), '2026-11-28')
  assert.equal(summary?.fanCount, 72)
  assert.equal(summary?.rise, 17)
  assert.equal(summary?.loss, 2)
  // 今天行丢弃口径：todayIso=2026-11-28 时当日行丢弃。
  assert.equal(parseFansOverall(raw, { todayIso: '2026-11-28' }).daily.length, 29)
  // 与 account/base 的日期范围相差 1 天：独立解析互不报错（分表口径）。
  const baseRaw = await sampleResponse('01-click-账号概览', 'GET-api-galaxy-v2-creator-datacenter-account-base-0.sample.json')
  const base = parseAccountBase(baseRaw, { todayIso: '2026-11-30' })
  assert.equal(base.metrics.length, 30)
  assert.notEqual(base.metrics.at(-1)?.day, daily.at(-1)?.day, '两表最新日不重合（样本相差 1 天）')
})

test('parseFansPortrait：03 样本只取 title/value/color，丢 set_*', async () => {
  const raw = await sampleResponse('03-click-粉丝数据', 'GET-api-galaxy-creator-data-fans_portrait_new-0.sample.json')
  const payload = parseFansPortrait(raw)
  assert.ok(payload !== null)
  assert.deepEqual(payload.gender, [
    { title: '男性', value: 18, color: '#3D8AF5' },
    { title: '女性', value: 82, color: '#FF7C8E' },
  ])
  for (const row of payload.gender ?? []) {
    assert.deepEqual(Object.keys(row).sort(), ['color', 'title', 'value'], '行内只有三键（set_* 已丢）')
  }
  assert.ok((payload.age?.length ?? 0) > 0)
  assert.ok((payload.city?.length ?? 0) > 0)
  assert.ok((payload.interest?.length ?? 0) > 0)
  assert.equal(parseFansPortrait({ success: true, code: 0, data: {} }), null, '四类全缺返回 null')
})

test('parseUserInfo：08 样本（userId/redId/头像）；缺 userId → null', async () => {
  const raw = await sampleResponse('08-goto-new-note-manager', 'GET-api-galaxy-user-info-0.sample.json')
  const info = parseUserInfo(raw)
  assert.ok(info !== null)
  assert.equal(info.accountId, '6a69bec20000000013003800')
  assert.equal(info.nickname, '阿睿说')
  assert.equal(info.redId, '18476222350')
  assert.ok(info.avatar !== null && info.avatar.startsWith('https://'))
  assert.equal(parseUserInfo({ success: true, code: 0, data: { userName: '无 id' } }), null)
  assert.equal(parseUserInfo(null), null)
})

test('resolveClientStatus：三态（与抖音同语义）', () => {
  assert.equal(resolveClientStatus({ listComplete: true, expected: 3, succeeded: 3, failed: 0 }), 'completed')
  assert.equal(resolveClientStatus({ listComplete: false, expected: 3, succeeded: 3, failed: 0 }), 'partial')
  assert.equal(resolveClientStatus({ listComplete: true, expected: 3, succeeded: 0, failed: 3 }), 'failed')
  assert.equal(resolveClientStatus({ listComplete: true, expected: 3, succeeded: 1, failed: 2 }), 'partial')
})
