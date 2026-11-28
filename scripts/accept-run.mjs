/**
 * 端到端验收运行器（设计 §10 机器可验部分，自包含版）
 *   node scripts/accept-run.mjs            # 用 fixtures 建内存库跑六项
 *   node scripts/accept-run.mjs --real     # 额外对真实记忆库跑一遍（有数据才断言）
 * 全绿输出 PASS 汇总；任何 FAIL 退出码 1。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { openDb, closeDb, upsertMemory, getAllActive, addEpisode } from '../src/store.mjs'
import { rebuildIndex, recall } from '../src/recall.mjs'
import { buildBrief } from '../src/inject.mjs'
import { addEmotion, slotValue, currentMood } from '../src/emotion.mjs'
import { CONFIG } from '../src/config.mjs'

const HOUR = 3600 * 1000
const NOW = Date.now()
const here = path.dirname(fileURLToPath(import.meta.url))
const results = []
const check = (name, fn) => {
  try {
    fn()
    results.push(['PASS', name])
  } catch (e) {
    results.push(['FAIL', `${name} :: ${e?.message ?? e}`])
  }
}
const assert = (cond, msg) => { if (!cond) throw new Error(msg) }

const CASES = [
  ['小号 放弃', '小号'],
  ['代理 热点', '代理'],
  ['寒假 海', '寒假'],
  ['米饭', '米饭'],
  ['关屏 闪烁', '关屏'],
]

function seedFixtures() {
  const cards = JSON.parse(fs.readFileSync(path.join(here, '..', 'fixtures', 'cards.json'), 'utf8'))
  for (const c of cards) {
    upsertMemory({ ...c, strength: 1, created_at: NOW - HOUR, last_hit_at: NOW - HOUR })
  }
  addEpisode(new Date(NOW).toISOString().slice(0, 10), '今天跑了验收。', 'accept#1')
  rebuildIndex(getAllActive())
}

// ── 内存库：六项机器可验 ──
openDb(':memory:')
seedFixtures()

check('§10-1 基本盘 5 查询全命中', () => {
  for (const [q, expect] of CASES) {
    const top = recall(q, { limit: 3, nowMs: NOW })
    assert(top.some(t => t.text.includes(expect)), `查询「${q}」未命中「${expect}」`)
  }
})

check('§10-2 无中生有不命中', () => {
  const top = recall('我表弟的婚礼在哪办', { limit: 3, nowMs: NOW })
  assert(!top.some(t => t.text.includes('表弟')), '不应命中表弟')
})

check('§10-4 brief ≤1500 tokens 且带情绪行', () => {
  const b = buildBrief('代理 热点', { nowMs: NOW })
  assert(b.tokens <= CONFIG.inject.maxTokens, `tokens=${b.tokens}`)
  assert(b.text.startsWith('当前情绪'), '缺情绪行')
})

check('§10-5 情绪槽半衰期与疤痕地板', () => {
  const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'moli-accept-')), 'state.json')
  const s = addEmotion({ event: '验收被夸', preset: '被夸', statePath: tmp }, NOW)
  const half = slotValue(s, NOW + s.halfHours * HOUR)
  assert(Math.abs(half - (s.v0 + s.floor) / 2) < 0.01, `half=${half}`)
  const neg = addEmotion({ event: '验收被骂', preset: '被骂', statePath: tmp }, NOW)
  const far = slotValue(neg, NOW + 400 * HOUR)
  assert(far >= neg.floor - 1e-9 && far <= 0, `疤痕不变式失败：${far} / floor ${neg.floor}`)
  assert(currentMood(NOW, tmp).line.startsWith('当前情绪'), 'mood 行格式')
})

check('§10-4 注入预算：超量按序截断', () => {
  for (let i = 0; i < 40; i++) {
    upsertMemory({ kind: 'fact', text: `代理热点注意事项第${i}条：${'很长'.repeat(200)}`, source_seq: `long#${i}`, score: 0.7 })
  }
  rebuildIndex(getAllActive())
  const b = buildBrief('代理 热点 注意事项', { nowMs: NOW, budget: 400 })
  assert(b.tokens <= 400, `tokens=${b.tokens}`)
})

closeDb()

// ── 真实库（可选）──
if (process.argv.includes('--real') && fs.existsSync(CONFIG.dbPath)) {
  openDb(CONFIG.dbPath)
  check('真实库完整性 PRAGMA integrity_check', () => {
    const db = new DatabaseSync(CONFIG.dbPath, { readOnly: true })
    const r = db.prepare('PRAGMA integrity_check').get()
    db.close()
    assert(Object.values(r)[0] === 'ok', `integrity=${JSON.stringify(r)}`)
  })
  check('真实库有可检索内容', () => {
    rebuildIndex(getAllActive())
    assert(getAllActive().length > 0, '记忆库为空')
  })
  closeDb()
}

for (const [st, name] of results) console.log(`${st}  ${name}`)
const fails = results.filter(r => r[0] === 'FAIL').length
console.log(fails ? `验收 FAIL ${fails} 项` : '验收全 PASS')
process.exit(fails ? 1 : 0)
