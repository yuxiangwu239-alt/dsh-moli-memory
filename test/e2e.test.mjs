/**
 * M7 端到端回归（v0.2 M7 验收）：提炼→检索→注入→衰减→遗忘 全链路 + 重复导入不产生重复卡。
 * 全内存/临时文件，零副作用。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  openDb, closeDb, upsertMemory, getAllActive, forget, deleteBatch, bumpStrength, archive, getById,
} from '../src/store.mjs'
import { rebuildIndex, recall } from '../src/recall.mjs'
import { buildBrief } from '../src/inject.mjs'
import { decayStrength } from '../src/decay.mjs'
import { extractSession } from '../src/extract.mjs'
import { CONFIG } from '../src/config.mjs'

const DAY = 86400000
const NOW = Date.UTC(2026, 10, 26, 12)

openDb(':memory:')

test('E2E 全链路：提炼→检索→注入→衰减→遗忘', async () => {
  // 1) 提炼（假 llm）入库
  const turns = [
    { role: 'user', text: '老大说以后关机都要先问一句' },
    { role: 'assistant', text: '记下了' },
  ]
  const rep = await extractSession(turns, {
    batchId: 'e2e',
    llmExtract: async () => [{ kind: 'fact', text: '关机前必须先问老大一句。', source_seq: 'e2e#1', score: 0.8 }],
  })
  assert.equal(rep.cards, 1)

  // 2) 检索命中
  rebuildIndex(getAllActive())
  const hits = recall('关机 问', { limit: 3, nowMs: NOW })
  assert.ok(hits.some(h => h.text.includes('关机前必须先问')))

  // 3) 注入装配含该卡且带情绪行
  const brief = buildBrief('关机 问', { nowMs: NOW })
  assert.ok(brief.text.includes('关机前必须先问'))
  assert.ok(brief.text.startsWith('当前情绪'))
  assert.ok(brief.tokens <= CONFIG.inject.maxTokens)

  // 4) 衰减：fact 不衰减 / other 七天半衰期方向正确
  const fact = hits.find(h => h.text.includes('关机'))
  assert.equal(decayStrength(fact, NOW + 365 * DAY, CONFIG.persona), fact.strength)
  const other = upsertMemory({ kind: 'other', text: '琐事一条', source_seq: 'e2e#2', score: 0.4, created_at: NOW })
  const oCard = getById(other)
  const v30 = decayStrength({ ...oCard, last_hit_at: NOW }, NOW + 30 * DAY, CONFIG.persona)
  assert.ok(v30 < 0.1, `30 天后应几乎褪去：${v30}`)

  // 5) 遗忘：归档不物理删除 + forget 级联
  archive(other)
  assert.ok(getById(other).archived_at)
  assert.ok(getById(other).text, '归档不物理删除')
  forget(fact.id)
  assert.equal(getById(fact.id), null)
})

test('E2E 重复导入不产生重复卡（M7 验收）', async () => {
  const all = JSON.parse(fs.readFileSync(new URL('../fixtures/cards.json', import.meta.url), 'utf8'))
  const cards = all.slice(0, 6)
  const ids1 = new Set(cards.map(c => upsertMemory({ ...c, batch_id: 'e2e-dup' })))
  const ids2 = cards.map(c => upsertMemory({ ...c, batch_id: 'e2e-dup-2' }))
  assert.equal(ids1.size, cards.length, '首导应全部新建')
  assert.deepEqual([...new Set(ids2)].sort(), [...ids1].sort(), '重复导入应全部合并到同一批 id')
  // 批次回滚只回滚真新增部分；合并进旧卡的批次不应误删
  const removed = deleteBatch('e2e-dup-2')
  assert.equal(removed, 0, '合并批次删除不应误删旧卡')
  assert.equal(deleteBatch('e2e-dup'), cards.length)
})

test.after(() => closeDb())
