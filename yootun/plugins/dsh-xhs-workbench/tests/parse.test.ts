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
  filterInRange, mapAnalyzeWork, parseAccountAudienceSource, parseAccountBase, parseAccountViewPeriods,
  parseAnalyzeListPage, parseAudienceSource, parseAudienceSourceDetail, parseFansOverall, parseFansPortrait,
  parseNoteBase, parseUserInfo, resolveClientStatus, shanghaiDayEndMs,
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

// --- 1201 详情采集解析（09 批次样本）---

test('parseNoteBase：09 p4 样本（发布满 14 天）——KPI 累计值、fans 对比、view_list 15 条日增量', async () => {
  const raw = await sampleResponse('09-note-detail-probe-20261201', 'GET-api-galaxy-creator-datacenter-note-base-0.sample.json')
  const { kpi, fans, viewDaily, notePostDays } = parseNoteBase(raw)
  assert.equal(kpi.impCount, 89972)
  assert.equal(kpi.viewCount, 19462)
  assert.equal(kpi.likeCount, 589)
  assert.equal(kpi.commentCount, 28)
  assert.equal(kpi.collectCount, 56)
  assert.equal(kpi.shareCount, 24)
  assert.equal(kpi.riseFansCount, 3)
  // 响应无互动量直发字段：interactionCount = 赞 589 + 评 28 + 藏 56 + 享 24。
  assert.equal(kpi.interactionCount, 697)
  assert.equal(kpi.viewTimeAvgS, 32)
  assert.equal(kpi.coverClickRatePct, 22.6)
  assert.equal(kpi.fullViewRatePct, 0)
  assert.equal(fans.impRateWithFans, 0)
  assert.equal(fans.likeRateWithFans, 0.5)
  assert.equal(fans.interactionRateWithFans, 55.6)
  assert.equal(fans.coverClickRateWithFans, 45)
  assert.equal(fans.viewTimeAvgWithFans, 24)
  // day.view_list：11-01 至 11-15 共 15 条日增量（止于发布后第 14 天），date 为毫秒时间戳。
  assert.equal(notePostDays, 29)
  assert.equal(viewDaily.length, 15)
  assert.equal(viewDaily[0]?.day, '2026-11-01')
  assert.equal(viewDaily[0]?.viewCount, 834)
  assert.equal(viewDaily.at(-1)?.day, '2026-11-15')
  assert.deepEqual(viewDaily.map(point => point.day), [...viewDaily.map(point => point.day)].sort())
})

test('parseNoteBase：09 fresh 空态——viewDaily 空、-1 占位记缺口、interactionCount 取实时四项之和', async () => {
  const raw = await sampleResponse('09-note-detail-probe-20261201', 'GET-api-galaxy-creator-datacenter-note-base-2.sample.json')
  const { kpi, fans, viewDaily, notePostDays } = parseNoteBase(raw)
  // note_post_days=-1 → null；无 day 键 → viewDaily 空数组。
  assert.equal(notePostDays, null)
  assert.deepEqual(viewDaily, [])
  // 观看 / 点赞等实时值仍在；曝光等暂无指标 -1 记缺口（键省略）。
  assert.equal(kpi.viewCount, 174)
  assert.equal(kpi.likeCount, 21)
  assert.equal(kpi.collectCount, 12)
  assert.equal(kpi.commentCount, 0)
  assert.equal(kpi.shareCount, 2)
  assert.equal(kpi.interactionCount, 35)
  assert.equal(kpi.impCount, undefined)
  assert.equal(kpi.coverClickRatePct, undefined)
  assert.equal(fans.impRateWithFans, undefined)
  // data 缺失是结构漂移：fail-loud，绝不静默伪装成空态。
  assert.throws(() => parseNoteBase({ success: true, code: 0 }), (error: unknown) =>
    error instanceof ParseCollectError && error.code === 'COLLECT_FAILED')
})

test('parseNoteBase：字符串 date（"MM-DD HH:mm"）按 post_time 推年，跨年取发布年 + 1', () => {
  const postTimeMs = Date.parse('2026-12-20T12:00:00+08:00')
  const raw = {
    success: true,
    code: 0,
    data: {
      note_info: { post_time: postTimeMs },
      day: {
        view_list: [
          { date: '12-25 00:00', count: 5, count_with_double: 5 },
          { date: '01-05 00:00', count: 7, count_with_double: 7 },
          { date: '12-20 00:00', count: 3, count_with_double: 3 },
          { date: 1793462400000, count: 9, count_with_double: 9 },
          { date: '13-99 00:00', count: 1 },
          { count: 2 },
        ],
      },
    },
  }
  const { viewDaily } = parseNoteBase(raw)
  // 数字时间戳 1793462400000 = 2026-11-01；字符串 ≥ 发布日 MM-DD 取发布年，早于取 +1。
  assert.deepEqual(viewDaily, [
    { day: '2026-11-01', viewCount: 9 },
    { day: '2026-12-20', viewCount: 3 },
    { day: '2026-12-25', viewCount: 5 },
    { day: '2027-01-05', viewCount: 7 },
  ])
  // post_time 缺失：字符串行无法推年 → 丢弃；数字行不受影响。
  const noPost = parseNoteBase({ success: true, code: 0, data: { day: { view_list: [{ date: 1793462400000, count: 4 }] } } })
  assert.deepEqual(noPost.viewDaily, [{ day: '2026-11-01', viewCount: 4 }])
})

test('parseAudienceSource：09 mid 样本 4 类来源、99 类无 info、value 取 with_double；fresh no_data 返回空', async () => {
  const raw = await sampleResponse('09-note-detail-probe-20261201', 'GET-api-galaxy-creator-datacenter-note-audience-source-0.sample.json')
  const { viewSource, sourceUpdatedAt } = parseAudienceSource(raw)
  assert.equal(viewSource.length, 4)
  const first = viewSource[0]
  assert.equal(first?.sourceType, 1)
  assert.equal(first?.title, '首页推荐')
  assert.equal(first?.valuePct, 88.3)
  assert.equal(first?.info?.impCount, 1961)
  assert.equal(first?.info?.interactionCount, 67)
  assert.equal(first?.info?.viewTimeAvgS, 20.2)
  // 「其他来源」（source_type 99）无 info 键 → null。
  const other = viewSource.find(item => item.sourceType === 99)
  assert.equal(other?.title, '其他来源')
  assert.equal(other?.info, null)
  // last_update_time 毫秒 → ISO。
  assert.equal(sourceUpdatedAt, new Date(1796054400000).toISOString())
  const freshRaw = await sampleResponse('09-note-detail-probe-20261201', 'GET-api-galaxy-creator-datacenter-note-audience-source-1.sample.json')
  const fresh = parseAudienceSource(freshRaw)
  assert.deepEqual(fresh.viewSource, [])
  assert.equal(fresh.sourceUpdatedAt, null)
})

test('parseAudienceSource：sourceType/valuePct 缺失的行丢弃（服务端必填，null 行会让整批被拒）', () => {
  const raw = {
    success: true,
    code: 0,
    data: {
      last_update_time: 1796054400000,
      source: [
        { source_type: 1, title: '首页推荐', value_with_double: 88.3, info: { imp_count: 10 } },
        { source_type: null, title: '无来源类型', value_with_double: 5 },
        { title: '无来源类型键', value_with_double: 5 },
        { source_type: 2, title: '无占比', value: null },
        { source_type: 3, title: '占比越界', value_with_double: 120 },
        { source_type: -1, title: '负来源类型', value_with_double: 1 },
      ],
    },
  }
  const { viewSource } = parseAudienceSource(raw)
  // 合法行保留；null/越界/负值行全部丢弃（类型收窄为非 null）。
  assert.deepEqual(viewSource.map(item => item.sourceType), [1])
  assert.equal(viewSource[0]?.valuePct, 88.3)
  assert.equal(viewSource[0]?.title, '首页推荐')
  assert.equal(viewSource[0]?.info?.impCount, 10)
})

test('parseAudienceSourceDetail：四维画像与粉丝画像同构；fresh 亦有画像', async () => {
  const raw = await sampleResponse('09-note-detail-probe-20261201', 'GET-api-galaxy-creator-datacenter-note-audience-source-detail-0.sample.json')
  const detail = parseAudienceSourceDetail(raw)
  assert.deepEqual(detail.gender?.[0], { title: '男性', value: 66, color: '#3D8AF5' })
  assert.equal(detail.gender?.length, 2)
  assert.equal(detail.age?.length, 5)
  assert.ok((detail.city?.length ?? 0) > 0)
  assert.ok((detail.interest?.length ?? 0) > 0)
  const freshRaw = await sampleResponse('09-note-detail-probe-20261201', 'GET-api-galaxy-creator-datacenter-note-audience-source-detail-1.sample.json')
  const fresh = parseAudienceSourceDetail(freshRaw)
  assert.ok((fresh.gender?.length ?? 0) > 0)
  assert.equal(parseAudienceSourceDetail({ success: true, code: 0 }).gender, null)
})

test('shanghaiDayEndMs：采集日 23:59:59.999（Asia/Shanghai 日界）', () => {
  // 2026-12-01 12:00 Asia/Shanghai 的毫秒值。
  const noon = Date.parse('2026-12-01T04:00:00Z')
  assert.equal(shanghaiDayEndMs(() => noon), Date.parse('2026-12-01T15:59:59.999Z'))
  // UTC 2026-12-01 20:00 = 上海 12-02 04:00 → 日界跟随上海日期。
  const utcNight = Date.parse('2026-12-01T20:00:00Z')
  assert.equal(shanghaiDayEndMs(() => utcNight), Date.parse('2026-12-02T15:59:59.999Z'))
})

// ---- 1201 单 C2：账号级观众快照（source/account + view/periods 两接口）----

test('parseAccountAudienceSource：01 样本两窗口切片与窗口日期（毫秒 → 上海语义日）', async () => {
  const raw = await sampleResponse('01-click-账号概览', 'GET-api-galaxy-v2-creator-datacenter-audience-source-account-0.sample.json')
  const result = parseAccountAudienceSource(raw)
  assert.deepEqual(result.seven, [
    { sourceType: 1, title: '首页推荐', valuePct: 92, color: '#FF2442' },
    { sourceType: 2, title: '搜索', valuePct: 3, color: '#FF5068' },
    { sourceType: 99, title: '其他来源', valuePct: 5, color: '#FF7C8E' },
  ])
  assert.deepEqual(result.thirty.map(item => item.valuePct), [91, 4, 5])
  assert.equal(result.sevenBeginDay, '2026-11-23')
  assert.equal(result.sevenEndDay, '2026-11-29')
  assert.equal(result.thirtyBeginDay, '2026-10-31')
  assert.equal(result.thirtyEndDay, '2026-11-29')
})

test('parseAccountAudienceSource：value 越界/非数值、title 缺失、source_type 负数的行丢弃；color 超长或空串置 null', () => {
  const result = parseAccountAudienceSource({ success: true, code: 0, data: {
    seven: [
      { source_type: 1, title: 'a', value: 92, color: '#FF2442' },
      { source_type: 2, title: 'b', value: 150 },
      { source_type: 3, title: 'c', value: -1 },
      { source_type: 4, title: 'd', value: 'x' },
      { source_type: 5, value: 10 },
      { source_type: -1, title: 'e', value: 10 },
      { source_type: 6, title: 'f', value: 7, color: 'x'.repeat(17) },
      // 空串不是合法颜色（服务端 color 长度 ≥ 1）：置 null 而不是原样透传。
      { source_type: 7, title: 'g', value: 1, color: '' },
    ],
  } })
  assert.deepEqual(result.seven, [
    { sourceType: 1, title: 'a', valuePct: 92, color: '#FF2442' },
    { sourceType: 6, title: 'f', valuePct: 7, color: null },
    { sourceType: 7, title: 'g', valuePct: 1, color: null },
  ])
})

test('parseAccountAudienceSource：data 非对象 → COLLECT_FAILED；窗口时间戳缺失为 null；列表缺失宽容为空', () => {
  assert.throws(() => parseAccountAudienceSource({ success: true, code: 0, data: 'nope' }), (error: unknown) =>
    error instanceof ParseCollectError && error.code === 'COLLECT_FAILED')
  assert.throws(() => parseAccountAudienceSource({ success: true, code: 0 }), (error: unknown) =>
    error instanceof ParseCollectError && error.code === 'COLLECT_FAILED')
  const result = parseAccountAudienceSource({ success: true, code: 0, data: {} })
  assert.deepEqual(result.seven, [])
  assert.deepEqual(result.thirty, [])
  assert.equal(result.sevenBeginDay, null)
  assert.equal(result.sevenEndDay, null)
  assert.equal(result.thirtyBeginDay, null)
  assert.equal(result.thirtyEndDay, null)
})

test('parseAccountAudienceSource：超 32 项截断（服务端 ingest_daily schema 上限）', () => {
  const rows = Array.from({ length: 40 }, (_, index) => ({ source_type: index + 1, title: `s${String(index)}`, value: 1 }))
  const result = parseAccountAudienceSource({ success: true, code: 0, data: { seven: rows } })
  assert.equal(result.seven.length, 32)
})

test('parseAccountViewPeriods：01 样本两窗口各 24 项 + 窗口日期', async () => {
  const raw = await sampleResponse('01-click-账号概览', 'GET-api-galaxy-v2-creator-datacenter-audience-view-periods-0.sample.json')
  const result = parseAccountViewPeriods(raw)
  assert.equal(result.seven.length, 24)
  assert.equal(result.thirty.length, 24)
  assert.deepEqual(result.seven[0], { startHour: 0, endHour: 1, viewCount: 338 })
  assert.deepEqual(result.thirty[0], { startHour: 0, endHour: 1, viewCount: 982 })
  assert.deepEqual(result.seven.at(-1), { startHour: 23, endHour: 24, viewCount: 728 })
  assert.equal(result.sevenBeginDay, '2026-11-23')
  assert.equal(result.thirtyBeginDay, '2026-10-31')
})

test('parseAccountViewPeriods：start/end/count 越界行丢弃；超 24 项截断', () => {
  const rows = [
    { start_point: 0, end_point: 1, count: 10 },
    { start_point: 24, end_point: 25, count: 10 },
    { start_point: -1, end_point: 1, count: 10 },
    { start_point: 1, end_point: 0, count: 10 },
    { start_point: 1, end_point: 25, count: 10 },
    { start_point: 2, end_point: 3, count: -5 },
    { start_point: 3, end_point: 4 },
    { start_point: 4, end_point: 5, count: 20 },
  ]
  const result = parseAccountViewPeriods({ success: true, code: 0, data: { seven: rows } })
  assert.deepEqual(result.seven, [
    { startHour: 0, endHour: 1, viewCount: 10 },
    { startHour: 4, endHour: 5, viewCount: 20 },
  ])
  assert.deepEqual(result.thirty, [])
  const overflow = parseAccountViewPeriods({
    success: true, code: 0,
    data: { seven: Array.from({ length: 30 }, (_, index) => ({ start_point: index, end_point: index + 1, count: 1 })) },
  })
  assert.equal(overflow.seven.length, 24)
})

test('parseAccountViewPeriods：data 非对象 → COLLECT_FAILED', () => {
  assert.throws(() => parseAccountViewPeriods({ success: true, code: 0, data: 3 }), (error: unknown) =>
    error instanceof ParseCollectError && error.code === 'COLLECT_FAILED')
})
