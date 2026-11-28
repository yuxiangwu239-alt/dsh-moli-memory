/**
 * 茉莉记忆 · M10 分层遗忘管线（情绪与性格引擎设计 §5 / 老大的压缩愿景）
 *
 *   A 层（≤48h）：对话原文，DSH 会话自管，本管线不碰（CONFIG.archive.aHours 记录策略）。
 *   B 层（2~14 天）：每天一条剧情线摘要（≤5 行）+ [情绪：…] 标记，写 episodes。
 *   C 层（>30 天）：日摘要按月合并成月行；源行只打 merged_at 标，原文不删。
 *   D 层（永久）：卡片 + strength 衰减（decay.mjs / sweepArchived）。
 *
 * B 层摘要默认抽取式骨架（确定性、零模型）；llmSummarize 可插拔，留给每晚回顾接线。
 * 情绪标记红线：当天 emotion 卡的标记必须保留，不许被摘要吃掉。
 */
import {
  getEpisodeForDay, addEpisodeIfAbsent, addEpisode,
  getUnmergedEpisodesBefore, markEpisodesMerged, getByKind,
} from './store.mjs'
import { CONFIG } from './config.mjs'
import { logger } from './logger.mjs'

/** 抽取式骨架摘要：老大原话首 2 条 + 末 1 条，每条 ≤80 字 */
export function extractiveSummary(turns, { maxLines = CONFIG.archive.episodeMaxLines } = {}) {
  const userTurns = turns.filter(t => t.role === 'user')
  const pick = [...userTurns.slice(0, 2), ...userTurns.slice(-1)].slice(0, maxLines)
  const seen = new Set()
  const lines = []
  for (const t of pick) {
    const line = t.text.replace(/\s+/g, ' ').slice(0, 80)
    if (line && !seen.has(line)) {
      seen.add(line)
      lines.push(`- 老大：${line}`)
    }
  }
  return lines.join('\n')
}

/** 当天情绪标记：从当天创建的 emotion 卡取（D 层反哺 B 层） */
export function emotionMarkersForDay(day) {
  const [y, m, d] = String(day).split('-').map(Number)
  const start = Date.UTC(y, m - 1, d) - 8 * 3600 * 1000
  const end = start + 86400000
  const cards = getByKind('emotion', 500).filter(c => c.created_at >= start && c.created_at < end)
  return cards.map(c => `[情绪：${c.text.replace(/\s+/g, ' ').slice(0, 40)}]`)
}

/**
 * B 层：生成并写入当天剧情线（幂等：已有则返回 null）。
 * @returns {{ day, summary, id? } | null}
 */
export function buildDayEpisode(day, turns, opts = {}) {
  const { llmSummarize = null, sourceSeq = `archive:${day}`, dry = false } = opts
  if (getEpisodeForDay(day)) return null

  const base = llmSummarize ? llmSummarize(turns, day) : extractiveSummary(turns)
  const markers = emotionMarkersForDay(day)
  const summary = markers.length ? `${base}\n${markers.join(' ')}` : base

  if (dry) return { day, summary, dry: true }
  const id = addEpisodeIfAbsent(day, summary, sourceSeq)
  logger.info(`B 层归档：${day} 剧情线已写（${summary.length} 字，情绪标记 ${markers.length} 个）`)
  return { day, summary, id }
}

/**
 * C 层：把 cMonthDays 天前的日摘要按月合并；源行只打标不删；单条不合并。
 * @returns {string[]} 被合并的月份
 */
export function mergeOldEpisodes(nowMs = Date.now(), opts = {}) {
  const { dry = false } = opts
  const old = getUnmergedEpisodesBefore(CONFIG.archive.cMonthDays, nowMs)
  const byMonth = new Map()
  for (const e of old) {
    const month = e.day.slice(0, 7)
    if (!byMonth.has(month)) byMonth.set(month, [])
    byMonth.get(month).push(e)
  }
  const written = []
  for (const [month, eps] of byMonth) {
    if (eps.length < 2) continue
    const body = eps
      .map(e => `- ${e.day}：${e.summary.split('\n')[0].replace(/^- /, '').slice(0, 60)}`)
      .join('\n')
      .slice(0, 600)
    if (!dry) {
      addEpisode(month, `[月合并] ${eps.length} 天剧情\n${body}`, `merge:${month}`)
      markEpisodesMerged(eps.map(e => e.id), nowMs)
    }
    written.push(month)
  }
  if (written.length) logger.info(`C 层归档：月合并 ${written.join(', ')}`)
  return written
}
