/**
 * M8 情绪引擎一期验收（node --test）：半衰期性质 / 疤痕地板 / 性格调制 / 反刍封顶 /  mood 行。
 * 时间全部注入；状态文件用临时路径，不碰真 state.json。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { addEmotion, slotValue, currentMood, sweepEmotions, loadState, reappraiseSlot } from '../src/emotion.mjs'
import { CONFIG } from '../src/config.mjs'

const HOUR = 3600 * 1000
const T = Date.UTC(2026, 10, 26, 12)
const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'moli-emo-')), 'state.json')

test('M8 半衰期性质：过一个 T½，值落在 (v0+floor)/2', () => {
  const s = addEmotion({ event: '被老大夸可爱', preset: '被夸', statePath: tmp }, T)
  assert.equal(slotValue(s, T), 1.5)
  const atHalf = slotValue(s, T + s.halfHours * HOUR)
  assert.ok(Math.abs(atHalf - (s.v0 + s.floor) / 2) < 0.01, `atHalf=${atHalf}`)
  // 性格调制生效：被夸半衰期 = 24h × (1+豁达0.6×0.5) = 31.2h
  assert.ok(Math.abs(s.halfHours - 24 * (1 + CONFIG.persona.豁达度 * 0.5)) < 0.01)
})

test('M8 疤痕地板：衰减永不低于 floor，且收敛贴地板', () => {
  const s = addEmotion({ event: '被凶了一下', preset: '被骂', statePath: tmp }, T)
  // 记仇度调制：负向地板 = -0.1×记仇
  assert.ok(s.floor < 0, `floor=${s.floor}`)
  for (let h = 0; h <= 2000; h += 7) {
    const v = slotValue(s, T + h * HOUR)
    // 疤痕不变式：v 与 v0 在地板同侧（负向情绪永远不淡过疤痕，正向永远不低于地板）
    assert.ok((v - s.floor) * (s.v0 - s.floor) >= -1e-9, `h=${h} v=${v} 越过地板`)
  }
  const far = slotValue(s, T + 500 * HOUR)
  assert.ok(Math.abs(far - s.floor) < 0.01)
})

test('M8 反刍：增长期封顶 v_max，过峰后转入衰减', () => {
  const s = addEmotion({ event: '越想越气的事', preset: '被骂', ruminationHours: 2, statePath: tmp }, T)
  const v1 = slotValue(s, T + 1 * HOUR)
  assert.ok(v1 < s.v0, '负向反刍应更深')
  assert.ok(v1 >= s.vMax - 1e-9, '不得突破反刍封顶')
  const atPeak = slotValue(s, s.tPeak)
  const after = slotValue(s, s.tPeak + s.halfHours * HOUR)
  assert.ok(Math.abs(after - (s.floor + (atPeak - s.floor) / 2)) < 0.02, '峰后应按半衰期衰减')
})

test('M8 mood 行与收敛清理', () => {
  const m = currentMood(T + 1 * HOUR, tmp)
  assert.ok(m.line.startsWith('当前情绪：'), m.line)
  // 把被骂槽拨到收敛后清理
  const far = T + 5000 * HOUR
  const removed = sweepEmotions(far, tmp)
  assert.ok(removed >= 1)
  const after = loadState(tmp)
  for (const s of after.slots) {
    assert.ok(Math.abs(slotValue(s, far) - s.floor) >= 0.05 - 1e-9)
  }
  const calm = currentMood(far, tmp)
  assert.ok(calm.line.length > 0)
})

test('M8b 认知改写情绪槽：重评后衰减加速、无证据不动', () => {
  const tmp2 = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'moli-emo2-')), 'state.json')
  const s = addEmotion({ event: '被当众骂了', preset: '被骂', ruminationHours: 0, statePath: tmp2 }, T)
  const vBefore = slotValue(s, T + 2 * HOUR)
  assert.throws(() => reappraiseSlot(s.id, { decayAccel: 0.5 }, T + 2 * HOUR, tmp2), /无证据/)
  const s2 = reappraiseSlot(s.id, {
    decayAccel: 0.25, floorRaise: 0.02,
    text: '认知更新：是我自己的错', evidence: 'session-y t7：监控原文',
  }, T + 2 * HOUR, tmp2)
  const vAfter = slotValue(s2, T + 2 * HOUR)
  assert.ok(s2.halfHours < s.halfHours)
  assert.ok(vAfter > vBefore, `重评后应更接近地板：${vAfter} vs ${vBefore}`)
  assert.equal(s2.appraisals.length, 1)
  assert.equal(s2.appraisals[0].evidence.includes('监控'), true)
})
