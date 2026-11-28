/**
 * M11 会话考古验收（node --test）：临时 zstd 档案往返、关键词全命中、日界过滤、限量。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import * as zlib from 'node:zlib'
import { searchSessions, formatHits } from '../src/archaeology.mjs'

const DAY = 86400000
const T = Date.UTC(2026, 10, 21, 12) // 2026-11-21 20:00 +08

function mkSession(dir, name, entries) {
  const sdir = path.join(dir, 'ws', name)
  fs.mkdirSync(sdir, { recursive: true })
  // 两帧拼接，验证多帧解包
  const f1 = entries.slice(0, 2).map(e => JSON.stringify(e)).join('\n') + '\n'
  const f2 = entries.slice(2).map(e => JSON.stringify(e)).join('\n') + '\n'
  const buf = Buffer.concat([zlib.zstdCompressSync(Buffer.from(f1)), zlib.zstdCompressSync(Buffer.from(f2))])
  fs.writeFileSync(path.join(sdir, 'session.v4.jsonl.zstd'), buf)
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'moli-arch-'))
mkSession(tmp, 'session-aaa', [
  { type: 'user/message', seq: 1, time: T, data: { content: [{ type: 'text', text: '小号方案风险太高，我们放弃吧' }] } },
  { type: 'assistant/message', seq: 2, time: T + 1000, data: { content: [{ type: 'text', text: '好，那就官方机器人' }] } },
  { type: 'user/message', seq: 3, time: T + DAY, data: { content: [{ type: 'text', text: '今天聊点别的' }] } },
  { type: 'tool/call', seq: 4, time: T, data: {} },
])
mkSession(tmp, 'session-bbb', [
  { type: 'user/message', seq: 1, time: T, data: { content: [{ type: 'text', text: '无关内容一二三' }] } },
])

test('M11 多帧解包 + 关键词全命中', () => {
  const hits = searchSessions('小号 放弃', { sessionsDir: tmp })
  assert.equal(hits.length, 1)
  assert.equal(hits[0].role, 'user')
  assert.ok(hits[0].excerpt.includes('小号方案风险太高'))
  assert.equal(hits[0].session, 'session-aaa')
})

test('M11 日界过滤：只捞指定那天', () => {
  const hits = searchSessions('聊点别的', { sessionsDir: tmp, day: '2026-11-22' })
  assert.equal(hits.length, 1)
  const none = searchSessions('聊点别的', { sessionsDir: tmp, day: '2026-11-21' })
  assert.equal(none.length, 0)
})

test('M11 限量与格式', () => {
  const hits = searchSessions('我们', { sessionsDir: tmp, limit: 1 })
  assert.equal(hits.length, 1)
  const text = formatHits(hits)
  assert.ok(text.includes('老大'))
  assert.equal(formatHits([]), '（档案里没挖到相关的）')
})

test('M11 空查询安全', () => {
  assert.deepEqual(searchSessions('', { sessionsDir: tmp }), [])
  assert.deepEqual(searchSessions('   ', { sessionsDir: tmp }), [])
})
