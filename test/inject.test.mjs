/**
 * M4 注入验收（node --test）：预算 / 卡数 / 出处标记 / 截断顺序。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { openDb, getAllActive, closeDb } from '../src/store.mjs'
import { rebuildIndex } from '../src/recall.mjs'
import { buildBrief, HEAD } from '../src/inject.mjs'
import { CONFIG } from '../src/config.mjs'

openDb(':memory:')
// 内存库灌 fixtures + 一批长卡制造超预算场景
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { upsertMemory, addEpisode } from '../src/store.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const fixtures = JSON.parse(fs.readFileSync(path.join(here, '..', 'fixtures', 'cards.json'), 'utf8'))
fixtures.forEach((c, i) => upsertMemory({ ...c, id: `fx${i}`, strength: 1, created_at: Date.now(), last_hit_at: Date.now() }))
for (let i = 0; i < 30; i++) {
  upsertMemory({ kind: 'fact', text: `校园网代理热点注意事项第${i}条：${'很长'.repeat(200)}`, source_seq: `long#${i}`, score: 0.7 })
}
addEpisode('2026-11-26', '今天跑了 M4 注入验收。', 'diary#test')
rebuildIndex(getAllActive())

test('M4 常规：预算内、≤8 卡、带头标记与出处、带情绪行', () => {
  const b = buildBrief('校园网开代理要注意什么')
  assert.ok(b.text.includes(HEAD))
  assert.ok(b.text.startsWith('当前情绪'), 'brief 应自带情绪行')
  assert.ok(b.cards.length <= CONFIG.inject.maxCards)
  assert.ok(b.tokens <= CONFIG.inject.maxTokens, `tokens=${b.tokens}`)
  assert.ok(b.text.includes('（#'), '缺出处标记')
})

test('M4 超预算：先砍剧情线再砍卡，最终不超预算', () => {
  const b = buildBrief('校园网代理热点注意事项', { budget: 300 })
  assert.ok(b.tokens <= 300, `tokens=${b.tokens}`)
  assert.equal(b.episodes.length, 0, '剧情线应先被砍光')
  const b2 = buildBrief('校园网代理热点注意事项', { budget: 1 })
  assert.equal(b2.text, '')
  assert.equal(b2.cards.length, 0)
})

test('M4 空查询：不产卡、不报错、不超预算', () => {
  const b = buildBrief('')
  assert.equal(b.cards.length, 0)
  assert.ok(b.tokens <= CONFIG.inject.maxTokens)
})

test.after(() => closeDb())
