/**
 * M3 检索验收（node --test）
 * 数据：fixtures 卡片（自包含，不依赖任何真实记忆库）。
 * 门槛：5 查询 ≥4 个对应卡进 Top3；Top3 相关性下限；P95 < 50ms。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { rebuildIndex, recall, tokenize, expandAliases } from '../src/recall.mjs'
import { CONFIG } from '../src/config.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))

const cards = JSON.parse(
  fs.readFileSync(path.join(here, '..', 'fixtures', 'cards.json'), 'utf8'),
).map((c, i) => ({
  ...c,
  id: `fx${i}`,
  strength: c.strength ?? 1.0,
  created_at: c.created_at ?? Date.now(),
  last_hit_at: Date.now(),
}))

rebuildIndex(cards)

const CASES = [
  { q: '小号方案为什么放弃', expect: '小号' },
  { q: '校园网开代理要注意什么', expect: '代理' },
  { q: '寒假回老家看海的约定', expect: '寒假' },
  { q: '最喜欢吃什么', expect: '米饭' },
  { q: '关屏闪烁怎么解决的', expect: '关屏' },
]

test('M3 验收：5 查询 ≥4 个对应卡进 Top3', () => {
  let hits = 0
  const detail = []
  for (const c of CASES) {
    const top3 = recall(c.q, { limit: CONFIG.recall.topK })
    const ok = top3.some(r => r.text.includes(c.expect))
    if (ok) hits++
    detail.push(`${ok ? '✓' : '✗'} ${c.q} → ${top3[0]?.text?.slice(0, 24) ?? '（空）'}`)
  }
  assert.ok(
    hits >= CONFIG.recall.acceptHits,
    `命中 ${hits}/${CASES.length}（要求 ≥${CONFIG.recall.acceptHits}）\n${detail.join('\n')}`,
  )
})

test('M3 相关性下限：Top3 每张卡都与查询共享 token（含别名展开）', () => {
  for (const c of CASES) {
    const qTokens = new Set(tokenize(c.q).flatMap(expandAliases))
    const top3 = recall(c.q, { limit: CONFIG.recall.topK })
    for (const r of top3) {
      const rTokens = new Set(tokenize(r.text))
      const overlap = [...qTokens].some(t => rTokens.has(t))
      assert.ok(overlap, `无关卡混入 Top3：查询「${c.q}」→「${r.text}」`)
    }
  }
})

test('M3 性能：单检索 P95 < 50ms', () => {
  const times = []
  for (let i = 0; i < 100; i++) {
    for (const c of CASES) {
      const t0 = process.hrtime.bigint()
      recall(c.q, { limit: CONFIG.recall.topK })
      times.push(Number(process.hrtime.bigint() - t0) / 1e6)
    }
  }
  times.sort((a, b) => a - b)
  const p95 = times[Math.floor(times.length * 0.95)]
  assert.ok(p95 < CONFIG.recall.p95Ms, `P95=${p95.toFixed(3)}ms ≥ ${CONFIG.recall.p95Ms}ms`)
})

test('M3 空库安全：无索引时返回空数组', () => {
  rebuildIndex([])
  assert.deepEqual(recall('任意查询', { limit: 3 }), [])
  rebuildIndex(cards)
})
