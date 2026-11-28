/**
 * 茉莉记忆 · M11 会话考古（情绪与性格引擎设计 §6 M11）
 *
 * 按关键词从 L0 会话档案捞原文行：只有**过滤后的摘录**进上下文，成本可控。
 * 只读：永不写会话档案（红线）。模糊印象可回溯的最后一环。
 */
import fs from 'node:fs'
import path from 'node:path'
import { decodeFrames, listSessionFiles } from './l0.mjs'
import { CONFIG } from './config.mjs'

/**
 * 考古检索：文本包含全部关键词（不区分大小写）的消息行。
 * @param {string} query - 空格分词的关键词，全部命中才返回
 * @param {object} opts - { day, limit, maxFiles, excerptChars, sessionsDir }
 * @returns {Array<{session, seq, time, role, excerpt}>}
 */
export function searchSessions(query, opts = {}) {
  const {
    day,
    limit = 5,
    maxFiles = 50,
    excerptChars = 200,
    sessionsDir = CONFIG.l0.sessionsDir,
  } = opts

  const kws = String(query ?? '').toLowerCase().split(/\s+/).filter(Boolean)
  if (!kws.length) return []

  let dayStart = -Infinity
  let dayEnd = Infinity
  if (day) {
    const [y, m, d] = String(day).split('-').map(Number)
    dayStart = Date.UTC(y, m - 1, d) - 8 * 3600 * 1000
    dayEnd = dayStart + 24 * 3600 * 1000
  }

  const hits = []
  for (const f of listSessionFiles(sessionsDir).slice(0, maxFiles)) {
    const session = path.basename(path.dirname(f))
    let lines
    try {
      lines = decodeFrames(fs.readFileSync(f)).split('\n').filter(Boolean)
    } catch { continue }
    for (const l of lines) {
      let o
      try { o = JSON.parse(l) } catch { continue }
      if (o.type !== 'user/message' && o.type !== 'assistant/message') continue
      if (o.time < dayStart || o.time >= dayEnd) continue
      const text = (o.data?.content ?? [])
        .filter(p => p?.type === 'text' && typeof p.text === 'string')
        .map(p => p.text)
        .join('\n')
      const low = text.toLowerCase()
      if (!kws.every(k => low.includes(k))) continue
      hits.push({
        session,
        seq: o.seq,
        time: o.time,
        role: o.type === 'user/message' ? 'user' : 'assistant',
        excerpt: text.replace(/\s+/g, ' ').slice(0, excerptChars),
      })
      if (hits.length >= limit) return hits
    }
  }
  return hits
}

/** 格式化成工具输出行 */
export function formatHits(hits) {
  if (!hits.length) return '（档案里没挖到相关的）'
  return hits.map(h =>
    `[${new Date(h.time).toISOString().slice(0, 16)} ${h.role === 'user' ? '老大' : '茉莉'}] ${h.excerpt}（${h.session.slice(0, 16)}#${h.seq}）`,
  ).join('\n')
}
