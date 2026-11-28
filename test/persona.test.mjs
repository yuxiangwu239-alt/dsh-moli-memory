/**
 * M9 双层性格验收：白名单/证据/周钳位/changelog；习性只认行为日志、跨天≥3 次才沉淀。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openDb, closeDb, recordAction } from '../src/store.mjs'
import {
  loadPersona, applyDrift, sedimentDispositions,
  TEMPERAMENT_WHITELIST, DRIFT_WEEKLY_CAP,
} from '../src/persona.mjs'

const DAY = 86400000
const NOW = Date.UTC(2026, 10, 26, 12)
const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'moli-per-')), 'persona_state.json')

openDb(':memory:')

test('M9 漂移守卫：白名单外拒绝、无证据拒绝', () => {
  assert.throws(() => applyDrift({ param: '善良度', delta: 0.01, evidence: 'x' }, NOW, tmp), /白名单/)
  assert.throws(() => applyDrift({ param: '易害羞', delta: 0.01, evidence: '' }, NOW, tmp), /无证据/)
  assert.ok(TEMPERAMENT_WHITELIST.includes('记仇度'))
})

test('M9 周钳位：一周内累计 ≤0.02，换周恢复额度', () => {
  const p1 = applyDrift({ param: '易害羞', delta: 0.02, evidence: '连续两周被夸都接住了' }, NOW, tmp)
  assert.ok(Math.abs(p1.temperament['易害羞'] - (0.4 + 0.02)) < 1e-9)
  const p2 = applyDrift({ param: '易害羞', delta: 0.02, evidence: '同周再来一次' }, NOW + DAY, tmp)
  assert.equal(p2.temperament['易害羞'], p1.temperament['易害羞'], '同周超额应钳零')
  assert.equal(p2.changelog.filter(c => c.param === '易害羞').length, 1)
  const p3 = applyDrift({ param: '易害羞', delta: 0.01, evidence: '换周了' }, NOW + 8 * DAY, tmp)
  assert.ok(p3.temperament['易害羞'] > p2.temperament['易害羞'])
  assert.ok(p3.changelog.every(c => c.evidence && c.evidence.length > 0))
  assert.ok(DRIFT_WEEKLY_CAP > 0)
})

test('M9 习性沉淀：同刺激-反应跨天≥3 次才形成，当天刷无效', () => {
  // 同一天刷 3 次 → 不沉淀
  for (let i = 0; i < 3; i++) {
    recordAction({ day: '2026-11-01', stimulus: '被夸', response: '害羞但接住', weight: 1 })
  }
  assert.equal(sedimentDispositions({ nowMs: NOW, statePath: tmp }).length, 0)

  // 跨 3 天 → 沉淀
  recordAction({ day: '2026-11-02', stimulus: '被夸', response: '害羞但接住', weight: 1 })
  recordAction({ day: '2026-11-03', stimulus: '被夸', response: '害羞但接住', weight: 1 })
  const formed = sedimentDispositions({ nowMs: NOW, statePath: tmp })
  assert.equal(formed.length, 1)
  assert.equal(formed[0].stimulus, '被夸')
  assert.ok(formed[0].strength >= 0.3)

  // 再沉淀一次强化 +0.1 且不重复建
  const again = sedimentDispositions({ nowMs: NOW + DAY, statePath: tmp })
  const p = loadPersona(tmp)
  assert.equal(p.dispositions.length, 1)
  assert.ok(again[0].strength > formed[0].strength - 1e-9)
})

test('M9 冷启动：无状态文件时 temperament = 人设卡初始值', () => {
  const ghost = path.join(os.tmpdir(), 'moli-ghost-' + Date.now(), 'persona_state.json')
  const p = loadPersona(ghost)
  assert.equal(p.temperament['好奇心'], 0.85)
  assert.equal(p.temperament['健忘程度'], 0.75)
  assert.deepEqual(p.dispositions, [])
})

test.after(() => closeDb())
