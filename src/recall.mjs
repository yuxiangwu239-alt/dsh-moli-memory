/**
 * 茉莉记忆 · 检索引擎
 *
 * 纯关键词匹配 + 实体别名：
 *   1. 内存倒排索引 + BM25 打分
 *   2. 实体别名表（中文同义词）
 *   3. 排序：相似度 × strength × exp(-Δt/τ)
 *
 * 先不做向量检索（留 embed 字段 + 接口，M7 后按需补）。
 */

import { decayStrength } from './decay.mjs'

// ═══════════════════════════════════════════════════
// 中文分词（简单字符 bigram，够用且可控）
// ═══════════════════════════════════════════════════

function tokenize(text) {
  const cleaned = String(text ?? '')
    .replace(/[，。！？、；：""''《》（）\s]+/g, ' ')
    .trim()
    .toLowerCase()

  if (cleaned.length === 0) return []

  const tokens = []
  // 字符 bigram（中文）
  for (let i = 0; i < cleaned.length - 1; i++) {
    const pair = cleaned[i] + cleaned[i + 1]
    if (/[\u4e00-\u9fff]/.test(pair[0]) && /[\u4e00-\u9fff]/.test(pair[1])) {
      tokens.push(pair)
    }
  }
  // 英文/数字词
  const words = cleaned.match(/[a-z0-9]+/g)
  if (words) tokens.push(...words)

  return [...new Set(tokens)]
}

// ═══════════════════════════════════════════════════
// 实体别名表（中文同义词）
// ═══════════════════════════════════════════════════

const ENTITY_ALIASES = new Map([
  ['关屏', ['锁屏', '屏幕关闭', '息屏', '屏幕闪烁', '闪屏']],
  ['机器人', ['聊天机器人', '机器人通道', '机器人桥']],
  ['电脑', ['笔记本', '台式机', '主机']],
  ['记忆', ['记忆插件', '长期记忆', '记忆系统']],
  ['人格', ['人设', '角色', '性格']],
  ['代理', ['VPN', '热点', '网络']],
  ['用户', ['主人']],  // 仅用于检索匹配，输出保留原称呼
])

/** 展开别名：输入词 → 所有等价词 */
function expandAliases(token) {
  const result = [token]
  for (const [key, aliases] of ENTITY_ALIASES) {
    if (token === key || aliases.includes(token)) {
      result.push(key)
      result.push(...aliases)
    }
  }
  return [...new Set(result)]
}

// ═══════════════════════════════════════════════════
// 倒排索引 + BM25
// ═══════════════════════════════════════════════════

let _index = null  // { postings, tokensOf, lengths, totalLength, docCount }

function buildIndex(cards) {
  const postings = new Map()  // token → Set<docId>
  const tokensOf = new Map()  // docId → Map<token, count>
  const lengths = new Map()   // docId → tokenCount
  let totalLength = 0

  for (const card of cards) {
    const tokens = tokenize(card.text)
    const counts = new Map()
    for (const t of tokens) {
      counts.set(t, (counts.get(t) ?? 0) + 1)
    }
    tokensOf.set(card.id, counts)
    lengths.set(card.id, tokens.length)
    totalLength += tokens.length

    for (const t of counts.keys()) {
      if (!postings.has(t)) postings.set(t, new Set())
      postings.get(t).add(card.id)
    }
  }

  _index = {
    postings,
    tokensOf,
    lengths,
    totalLength,
    docCount: cards.length,
    avgLength: cards.length > 0 ? totalLength / cards.length : 0,
    cardMap: new Map(cards.map(c => [c.id, c])),
  }
  return _index
}

/** BM25 分数 */
function bm25Score(queryTokens, docId) {
  if (!_index) return 0
  const { postings, tokensOf, lengths, docCount, avgLength } = _index
  const k1 = 1.2, b = 0.75
  const docLen = lengths.get(docId) ?? avgLength
  const docTokens = tokensOf.get(docId)
  if (!docTokens) return 0

  let score = 0
  for (const qt of queryTokens) {
    // 展开别名
    const expanded = expandAliases(qt)
    for (const token of expanded) {
      const bucket = postings.get(token)
      if (!bucket || !bucket.has(docId)) continue
      const df = bucket.size
      const tf = docTokens.get(token) ?? 0
      const idf = Math.log(1 + (docCount - df + 0.5) / (df + 0.5))
      const numerator = tf * (k1 + 1)
      const denominator = tf + k1 * (1 - b + b * (docLen / avgLength))
      score += idf * (numerator / denominator)
    }
  }
  return score
}

// ═══════════════════════════════════════════════════
// 检索入口
// ═══════════════════════════════════════════════════

/**
 * @param {string} query      - 用户查询
 * @param {object} options    - { limit, nowMs, persona }
 * @param {Array}  cards      - 可选，手动传入卡片列表（测试用）
 * @returns {Array} 排序后的卡片，每个带 _rank 字段
 */
export function recall(query, options = {}) {
  const {
    limit = 8,
    nowMs = Date.now(),
    persona,
  } = options

  if (!_index) return []

  const queryTokens = tokenize(query)
  if (queryTokens.length === 0) return []

  // 候选检索
  const candidates = new Map()
  for (const qt of queryTokens) {
    const expanded = expandAliases(qt)
    for (const token of expanded) {
      const bucket = _index.postings.get(token)
      if (!bucket) continue
      for (const docId of bucket) {
        candidates.set(docId, (candidates.get(docId) ?? 0) + 1)
      }
    }
  }

  if (candidates.size === 0) return []

  // 排序
  const ranked = []
  for (const [docId, hitCount] of candidates) {
    const card = _index.cardMap.get(docId)
    if (!card) continue

    const bm25 = bm25Score(queryTokens, docId)
    const strength = decayStrength(card, nowMs, persona)
    const rank = bm25 * strength * (1 + Math.log1p(hitCount))

    ranked.push({ ...card, _rank: Math.round(rank * 1000) / 1000 })
  }

  ranked.sort((a, b) => b._rank - a._rank)
  return ranked.slice(0, limit)
}

/**
 * 从卡片列表重建索引（打开 DB 或手动传入后调用）
 */
export function rebuildIndex(cards) {
  return buildIndex(cards)
}

/** 打印检索结果（工具输出用） */
export function formatRecall(results) {
  if (results.length === 0) return '（茉莉翻了翻记忆本子……没找到相关的）'

  const lines = results.map((r, i) => {
    const kindLabel = { fact: '事实', pref: '偏好', episode: '经历', emotion: '情绪', other: '其他' }[r.kind] ?? r.kind
    return `${i + 1}. [${kindLabel}] ${r.text}`
  })
  return lines.join('\n')
}

export { tokenize, ENTITY_ALIASES, expandAliases, buildIndex, bm25Score }