/**
 * M2 提炼骨架验收（node --test）：分块 / 重叠 / hash 缓存 / 未接线保护。不烧模型调用。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { openDb, closeDb, deleteBatch } from '../src/store.mjs'
import {
  estimateTokens, parseTurns, chunkTurns, chunkHash, extractSession, NotWiredError,
} from '../src/extract.mjs'
import { CONFIG } from '../src/config.mjs'

openDb(':memory:')

const mkTurns = (n, len = 60) =>
  Array.from({ length: n }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', text: `第${i}轮：${'内'.repeat(len)}` }))

test('M2 分块：超预算即切块，块间重叠 1 轮', () => {
  const turns = mkTurns(10, 2000) // 每轮 ≈2004 tokens → 每块 4 轮（8k）
  const chunks = chunkTurns(turns, { chunkTokens: 8000, overlapTurns: 1 })
  assert.ok(chunks.length >= 3, `块数 ${chunks.length}`)
  for (let i = 1; i < chunks.length; i++) {
    assert.equal(chunks[i][0], chunks[i - 1][chunks[i - 1].length - 1], '重叠轮不符')
  }
  // 每块不超预算（首轮除外）
  for (const ch of chunks) {
    const total = ch.reduce((s, t) => s + estimateTokens(`${t.role}: ${t.text}`), 0)
    assert.ok(total <= 8000 + estimateTokens(`${ch[0].role}: ${ch[0].text}`), '块超预算')
  }
})

test('M2 parseTurns：JSONL 与数组双兼容', () => {
  const jsonl = '{"role":"user","text":"嗨"}\n{"type":"assistant","content":"嗨嗨"}\n坏行\n'
  const turns = parseTurns(jsonl)
  assert.equal(turns.length, 2)
  assert.equal(turns[1].role, 'assistant')
  assert.equal(parseTurns([{ role: 'user', text: 'x' }]).length, 1)
})

test('M2 hash 缓存：同块二次跑跳过，不重复产卡', async () => {
  const turns = mkTurns(2, 100)
  const fake = async () => [{ kind: 'fact', text: `缓存测试卡${Math.random()}`, source_seq: 'extract-test', score: 0.8 }]
  const r1 = await extractSession(turns, { llmExtract: fake, batchId: 'bx1' })
  assert.equal(r1.extracted, 1)
  assert.equal(r1.cards, 1)
  const r2 = await extractSession(turns, { llmExtract: fake, batchId: 'bx2' })
  assert.equal(r2.skipped, 1)
  assert.equal(r2.extracted, 0)
  assert.equal(deleteBatch('bx1'), 1)
})

test('M2 未接线保护：默认 llmExtract 抛 NotWiredError', async () => {
  const turns = mkTurns(1, 50)
  await assert.rejects(() => extractSession(turns, {}), NotWiredError)
})

test('M2 配置同源：分块参数来自 config.mjs', () => {
  assert.equal(CONFIG.extract.chunkTokens, 8000)
  assert.equal(CONFIG.extract.overlapTurns, 1)
  assert.equal(CONFIG.models.extract, 'qwen3.8-flash')
})

test('M2 parseCards：剥代码围栏、剔非法卡', async () => {
  const { parseCards } = await import('../src/llm.mjs')
  const raw = '给你\n```json\n[{"kind":"fact","text":"有效卡","score":0.8},{"kind":"nope","text":"x"},{"text":"没kind"}]\n```\n'
  const cards = parseCards(raw)
  assert.equal(cards.length, 1)
  assert.equal(cards[0].kind, 'fact')
  assert.equal(parseCards('回复里没有数组').length, 0)
})

test('M2 无钥保护：缺 BAILIAN_API_KEY 时 makeLlmExtract 清晰报错', { skip: process.env.BAILIAN_API_KEY ? '环境有钥，跳过' : false }, async () => {
  const { makeLlmExtract, NoApiKeyError } = await import('../src/llm.mjs')
  await assert.rejects(() => makeLlmExtract()('任意文本', {}), NoApiKeyError)
})

test.after(() => closeDb())
