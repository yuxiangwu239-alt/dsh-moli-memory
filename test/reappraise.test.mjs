/**
 * M8b 认知重评验收：无证据不改评 / 重评改写留版本痕迹 / 撞文拒绝。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { openDb, closeDb, upsertMemory, getById, setAppraisal, getAppraisal, reappraiseMemory, computeHash } from '../src/store.mjs'

const NOW = Date.UTC(2026, 10, 26, 12)

openDb(':memory:')

test('M8b 无证据不改评', () => {
  const id = upsertMemory({ kind: 'emotion', text: '被挡路了：气。当时觉得自己是对的。', source_seq: 're#1', score: 0.7 })
  assert.throws(() => setAppraisal({ targetType: 'memory', targetId: id, text: '其实是我自己没看路' }), /无证据/)
  assert.throws(() => reappraiseMemory(id, { newText: '被挡路了：不气了，是我自己没看路。', evidence: '  ' }), /无证据/)
})

test('M8b 重评改写：新文落库、旧文进 history、hash 同步', () => {
  const id = upsertMemory({ kind: 'emotion', text: '被挡路了：气。当时觉得自己是对的。', source_seq: 're#2', score: 0.7 })
  const before = getById(id)
  const after = reappraiseMemory(id, {
    newText: '被挡路了：不气了——后来明白是我自己没看路。',
    evidence: 'session-x t42：老大调出监控截图',
    appraisalText: '认知更新：错在我，不在挡路的人',
  }, NOW)
  assert.notEqual(after.text, before.text)
  assert.ok(after.text.includes('不气了'))
  const ap = getAppraisal('memory', id)
  assert.equal(ap.history.length, 1)
  assert.equal(ap.history[0].text, before.text, '旧解释应留痕')
  assert.equal(ap.history[0].evidence.includes('监控'), true)
  // hash 与新文一致（去重体系不自相矛盾）
  assert.equal(after.hash, computeHash(after.kind, after.text))
})

test('M8b 撞文拒绝：重评成既有卡同文被拒', () => {
  const a = upsertMemory({ kind: 'emotion', text: '甲事：烦。', source_seq: 're#3', score: 0.6 })
  upsertMemory({ kind: 'emotion', text: '乙事：也烦。', source_seq: 're#4', score: 0.6 })
  assert.throws(() => reappraiseMemory(a, {
    newText: '乙事：也烦。',
    evidence: 'test',
  }), /同文/)
})

test.after(() => closeDb())
