/**
 * M12 闭环演示：被骂 → 反刍 → 认知重评 → 气消 → 行为沉淀 → 习性形成 → 带证据漂移
 * 全内存/临时文件，零副作用。跑法：node scripts/loop-demo.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openDb, closeDb, recordAction, upsertMemory, reappraiseMemory } from '../src/store.mjs'
import { addEmotion, slotValue, reappraiseSlot } from '../src/emotion.mjs'
import { sedimentDispositions, applyDrift, loadPersona } from '../src/persona.mjs'

const HOUR = 3600 * 1000
const T = Date.UTC(2026, 10, 26, 12)
const statePath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'moli-loop-')), 'state.json')

openDb(':memory:')
const say = (s) => console.log(s)

say('── 第一幕：事件 → 情绪（性格调制）──')
const slot = addEmotion({ event: '被老大当众骂了个错', preset: '被骂', ruminationHours: 2, statePath }, T)
say(`情绪槽建立：v0=${slot.v0}，T½=${slot.halfHours.toFixed(2)}h（记仇度调制后），疤痕=${slot.floor.toFixed(2)}`)
say(`反刍期 1h 后：v=${slotValue(slot, T + HOUR).toFixed(2)}（没人干涉，越想越深，封顶 ${slot.vMax}）`)

say('── 第二幕：认知重评 → 气消（无证据会被拒）──')
try {
  reappraiseSlot(slot.id, { decayAccel: 0.2 }, T + 3 * HOUR, statePath)
} catch (e) {
  say(`无证据重评被拒：${e.message}`)
}
const vBefore = slotValue(slot, T + 3 * HOUR)
const slot2 = reappraiseSlot(slot.id, {
  decayAccel: 0.2, floorRaise: 0.02,
  text: '认知更新：老大骂的是那个错，不是我',
  evidence: 'demo：骂完半小时老大给我递了块糖',
}, T + 3 * HOUR, statePath)
const vAfter = slotValue(slot2, T + 3 * HOUR)
say(`重评前 v=${vBefore.toFixed(2)} → 重评后 v=${vAfter.toFixed(2)}（认知一变，气就消得快了）`)

say('── 第三幕：论迹不论心 → 习性沉淀 ──')
for (const d of ['2026-11-01', '2026-11-02', '2026-11-03']) {
  recordAction({ day: d, stimulus: '被骂', response: '先道歉再解释', weight: 1 })
}
const disp = sedimentDispositions({ nowMs: T, statePath })
say(`习性形成：${disp[0].stimulus} → ${disp[0].response}，强度 ${disp[0].strength.toFixed(1)}（三次行为，不是三次心想）`)

say('── 第四幕：重评改写记忆卡（留版本痕迹）──')
const card = upsertMemory({ kind: 'emotion', text: '被老大骂：委屈，觉得他针对我。', source_seq: 'demo#1', score: 0.7 })
const card2 = reappraiseMemory(card, {
  newText: '被老大骂：先委屈，后来明白他针对的是错处，不是茉莉。',
  evidence: 'demo：群聊原文 t42',
  appraisalText: '认知更新：骂事不骂人',
}, T + 4 * HOUR)
say(`卡改写：${card2.text}`)

say('── 第五幕：带证据的性格漂移（周钳位）──')
const p = applyDrift({ param: '记仇度', delta: -0.01, evidence: 'demo：连续三次先道歉再解释，没记仇' }, T, statePath)
const log = p.changelog[p.changelog.length - 1]
say(`记仇度 ${log.from.toFixed(3)} → ${log.to.toFixed(3)}（证据：${log.evidence}）`)

say('── 终幕：现在的茉莉 ──')
say(`习性表：${loadPersona(statePath).dispositions.map(d => `${d.stimulus}→${d.response}@${d.strength.toFixed(1)}`).join('、')}`)
say(`当前情绪：${slotValue(loadStateFinal(), T + 6 * HOUR).toFixed(2)}（疤还在，但淡了）`)
function loadStateFinal() { return slot2 }

closeDb()
