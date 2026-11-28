/**
 * M5 衰减验收（node --test）：半衰期对照表 / 归档扫描 / 重巩固上限。
 * 时间全部外部注入（nowMs），禁止内部 Date.now()（v0.2 M5 红线）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { openDb, upsertMemory, getById, bumpStrength, sweepArchived, closeDb } from '../src/store.mjs'
import { decayStrength, shouldArchive, HALF_LIFE_DAYS, LN2 } from '../src/decay.mjs'
import { CONFIG } from '../src/config.mjs'

const DAY = 24 * 3600 * 1000
const NOW = Date.UTC(2026, 10, 26)

openDb(':memory:')

test('M5 半衰期对照表：30/60/90 天强度与公式逐项吻合（误差<0.01）', () => {
  for (const kind of ['pref', 'episode', 'emotion', 'other']) {
    let half = HALF_LIFE_DAYS[kind]
    if (kind === 'episode') half = half / (1 + CONFIG.persona.健忘程度 * 0.5)
    const tau = half / LN2
    for (const days of [30, 60, 90]) {
      const card = { kind, strength: 1, last_hit_at: NOW - days * DAY, created_at: NOW - days * DAY }
      const got = decayStrength(card, NOW, CONFIG.persona)
      const want = Math.exp(-days / tau)
      assert.ok(Math.abs(got - want) < 0.01, `${kind}@${days}d: got ${got} want ${want}`)
    }
  }
  // fact 不衰减
  const fact = { kind: 'fact', strength: 1, last_hit_at: NOW - 3650 * DAY }
  assert.equal(decayStrength(fact, NOW, CONFIG.persona), 1)
})

test('M5 归档扫描：strength<0.2 且 30 天未命中 → 归档；其余不动', () => {
  const old = upsertMemory({ kind: 'other', text: '该归档的琐事', source_seq: 'decay#1', score: 0.5, strength: 0.1, created_at: NOW - 40 * DAY })
  const fresh = upsertMemory({ kind: 'other', text: '还新鲜的琐事', source_seq: 'decay#2', score: 0.5, strength: 0.9, created_at: NOW })
  // old 的 last_hit_at=created_at=NOW-40d，已满足归档条件
  const n = sweepArchived(NOW)
  assert.ok(n >= 1)
  assert.ok(getById(old).archived_at)
  assert.equal(getById(fresh).archived_at ?? null, null)
})

test('M5 重巩固上限：每日累计 ≤0.2，会话内 ≤0.1 由调用方控制', () => {
  const id = upsertMemory({ kind: 'pref', text: '上限测试卡', source_seq: 'decay#3', score: 0.7, strength: 0.5, created_at: NOW })
  // 连打 10 次 0.05：日上限 0.2 → 强度最多 +0.2
  for (let i = 0; i < 10; i++) bumpStrength(id, 0.05, { nowMs: NOW })
  const card = getById(id)
  assert.ok(card.strength <= 0.5 + CONFIG.reconsolidation.perDay + 1e-9, `strength=${card.strength}`)
  assert.ok(card.strength > 0.5, '至少巩固了一次')
  // 换一天又能巩固
  bumpStrength(id, 0.05, { nowMs: NOW + DAY })
  assert.ok(getById(id).strength > card.strength)
})

test('M5 shouldArchive 边界：strength=0.2 不归档', () => {
  assert.equal(shouldArchive({ strength: 0.2, last_hit_at: NOW - 31 * DAY }, NOW), false)
  assert.equal(shouldArchive({ strength: 0.19, last_hit_at: NOW - 31 * DAY }, NOW), true)
  assert.equal(shouldArchive({ strength: 0.19, last_hit_at: NOW - 29 * DAY }, NOW), false)
})

test.after(() => closeDb())
