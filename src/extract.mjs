/**
 * 茉莉记忆 · M2 写入提炼骨架（v0.2）
 *
 * 管线：会话文本 → 轮次 → 分块（≤8k tokens、块间重叠 1 轮）→ hash 缓存跳过已提炼块
 *       → 模型提炼（可插拔 llmExtract）→ 卡片入库（带 batch_id，可整批回滚）
 *
 * 骨架阶段不烧模型调用：llmExtract 默认抛 NotWiredError，M2 验收时接线。
 * 成本纪律（任务分解 §9）：接线后只允许用 CONFIG.models.extract（flash）。
 */
import { createHash } from 'node:crypto'
import { CONFIG } from './config.mjs'
import { logger } from './logger.mjs'
import { upsertMemory, isChunkExtracted, markChunkExtracted } from './store.mjs'

export class NotWiredError extends Error {
  constructor() { super('M2 模型调用未接线（骨架阶段），请在验收时注入 llmExtract') }
}

/** 粗估 token：CJK 1 字 ≈ 1 token，其余 2 字符 ≈ 1 token（保守上界，只用于分块） */
export function estimateTokens(text) {
  const s = String(text ?? '')
  const cjk = (s.match(/[\u4e00-\u9fff]/g) ?? []).length
  return cjk + Math.ceil((s.length - cjk) / 2)
}

/**
 * 解析会话片段 → 轮次数组 [{ role, text }]
 * 兼容：数组直传 / JSONL；字段容错 role|type、text|content。
 */
export function parseTurns(input) {
  const lines = Array.isArray(input) ? input : String(input).split('\n').filter(l => l.trim())
  const turns = []
  for (const line of lines) {
    const obj = typeof line === 'string' ? safeJson(line) : line
    if (!obj || typeof obj !== 'object') continue
    const role = obj.role ?? obj.type ?? 'unknown'
    const text = obj.text ?? obj.content ?? ''
    if (typeof text === 'string' && text.trim()) turns.push({ role: String(role), text })
  }
  return turns
}

function safeJson(line) {
  try { return JSON.parse(line) } catch { return null }
}

/** 轮次 → 文本块（贪心装到 chunkTokens，下一块带 overlapTurns 轮重叠保上下文） */
export function chunkTurns(turns, opts = {}) {
  const { chunkTokens = CONFIG.extract.chunkTokens, overlapTurns = CONFIG.extract.overlapTurns } = opts
  const chunks = []
  let start = 0
  while (start < turns.length) {
    let budget = chunkTokens
    let end = start
    while (end < turns.length) {
      const cost = estimateTokens(turnText(turns[end]))
      if (end > start && cost > budget) break
      budget -= cost
      end++
    }
    chunks.push(turns.slice(start, end))
    start = Math.max(end - overlapTurns, end === turns.length ? end : end - overlapTurns)
    if (end >= turns.length) break
  }
  return chunks
}

export function turnText(turn) {
  return `${turn.role}: ${turn.text}`
}

export function chunkText(chunk) {
  return chunk.map(turnText).join('\n')
}

/** 块的 sha1（提炼缓存键） */
export function chunkHash(chunk) {
  return createHash('sha1').update(chunkText(chunk)).digest('hex')
}

/**
 * 跑一遍提炼管线。
 * @param {Array} turns - 轮次数组
 * @param {object} opts - { llmExtract: async (chunkStr, ctx) => cards[], batchId }
 * @returns {Promise<{chunks, skipped, extracted, cards, batchId}>}
 */
export async function extractSession(turns, opts = {}) {
  const {
    llmExtract = async () => { throw new NotWiredError() },
    batchId = `b${Date.now()}`,
  } = opts

  const chunks = chunkTurns(turns)
  const report = { chunks: chunks.length, skipped: 0, extracted: 0, cards: 0, batchId }

  for (const chunk of chunks) {
    const h = chunkHash(chunk)
    if (isChunkExtracted(h)) {
      report.skipped++
      continue
    }
    const cards = await llmExtract(chunkText(chunk), { batchId, hash: h })
    for (const c of cards ?? []) {
      upsertMemory({
        ...c,
        batch_id: batchId,
        source_seq: c.source_seq ?? `extract:${h.slice(0, 8)}`,
      })
    }
    markChunkExtracted(h, (cards ?? []).length)
    report.extracted++
    report.cards += (cards ?? []).length
  }

  logger.info(`提炼管线：${report.chunks} 块，跳过 ${report.skipped}，提炼 ${report.extracted}，产卡 ${report.cards}（batch ${batchId}）`)
  return report
}
