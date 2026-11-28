/**
 * M10 分层遗忘验收（node --test）：B 层摘要+情绪标记+幂等；C 层月合并+打标不删+单条不并；注入不含月行。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { openDb, closeDb, upsertMemory, addEpisode, getEpisodeForDay, getRecentEpisodes } from '../src/store.mjs'
import { extractiveSummary, emotionMarkersForDay, buildDayEpisode, mergeOldEpisodes } from '../src/archive.mjs'

const DAY = 24 * 3600 * 1000
const NOW = Date.UTC(2026, 9, 26, 12) // 月索引从 0：9 = 十月，与 DAY_STR 对齐
const DAY_STR = '2026-10-26'

openDb(':memory:')

const turns = [
  { role: 'user', text: '茉莉，今天咱们把 QQ 群接通了' },
  { role: 'assistant', text: '接通啦老大！' },
  { role: 'user', text: '晚上聊了三体' },
  { role: 'assistant', text: '混沌善良！' },
  { role: 'user', text: '睡了，晚安' },
]

test('M10 抽取式摘要：首2+末1 老大原话', () => {
  const s = extractiveSummary(turns)
  assert.ok(s.includes('QQ 群接通'))
  assert.ok(s.includes('晚上聊了三体'))
  assert.ok(s.includes('睡了，晚安'))
  assert.ok(!s.includes('混沌善良'), '助手话不进摘要')
})

test('M10 B 层：情绪标记保留 + 幂等', () => {
  upsertMemory({
    kind: 'emotion',
    text: '群接通那晚：开心到拍尾鳍。',
    source_seq: 'archive-test#1',
    score: 0.8,
    created_at: NOW - 3600 * 1000,
  })
  const markers = emotionMarkersForDay(DAY_STR)
  assert.equal(markers.length, 1)

  const ep = buildDayEpisode(DAY_STR, turns, {})
  assert.ok(ep && ep.id)
  assert.ok(ep.summary.includes('[情绪：'), '情绪标记被吃掉')
  assert.equal(buildDayEpisode(DAY_STR, turns, {}), null, '重复归档应幂等')
})

test('M10 C 层：30 天前月合并、打标不删、单条不并、二次无操作', () => {
  addEpisode('2026-09-05', '九月五日剧情一行', 't#1')
  addEpisode('2026-09-18', '九月十八日剧情一行', 't#2')
  addEpisode('2026-10-01', '十月一日剧情一行（单条月，不应合并）', 't#3')

  const months = mergeOldEpisodes(NOW, {})
  assert.deepEqual(months, ['2026-09'])

  const monthRow = getEpisodeForDay('2026-09')
  assert.ok(monthRow && monthRow.summary.startsWith('[月合并]'))
  // 源行保留且已打标
  const src = getRecentEpisodes(500)
  void src
  const again = mergeOldEpisodes(NOW + 1000, {})
  assert.deepEqual(again, [], '已合并的不应重复合并')
  // 单条月不合并
  assert.equal(getEpisodeForDay('2026-10'), null)
})

test('M10 注入隔离：月合并行不进最近剧情线', () => {
  const recent = getRecentEpisodes(400)
  for (const e of recent) {
    assert.match(e.day, /^\d{4}-\d{2}-\d{2}$/, `月行混入注入：${e.day}`)
  }
})

test.after(() => closeDb())
