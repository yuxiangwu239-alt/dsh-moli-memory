/**
 * 茉莉记忆 · M4 注入装配（v0.2）
 *
 * 输出【记忆，非对话历史】段落：≤8 张卡 + 最近 3 天剧情线，总量 ≤1500 tokens。
 * 超预算按排序截断：先砍剧情线，再砍卡（尾部=低 rank）。
 * 每张卡带短出处标记，便于追问溯源。
 * 缓存纪律：本段落只经工具返回或尾部注入，绝不进系统提示（百炼成金红线）。
 */
import { recall } from './recall.mjs'
import { getRecentEpisodes } from './store.mjs'
import { estimateTokens } from './extract.mjs'
import { currentMood } from './emotion.mjs'
import { CONFIG } from './config.mjs'

const KIND_LABEL = { fact: '事实', pref: '偏好', episode: '经历', emotion: '情绪', other: '其他' }
const HEAD = '【记忆，非对话历史】'

function cardLine(c, i) {
  const src = String(c.source_seq ?? '').slice(0, 24)
  return `${i + 1}. [${KIND_LABEL[c.kind] ?? c.kind}] ${c.text}（#${src}）`
}

function render(cards, episodes) {
  if (!cards.length && !episodes.length) return ''
  const body = cards.map(cardLine).join('\n')
  const epi = episodes.length
    ? `\n近${CONFIG.inject.diaryDays}天剧情线：\n` + episodes.map(e => `- ${e.day}：${e.summary}`).join('\n')
    : ''
  return `${HEAD}\n${body}${epi}`
}

/**
 * 装配注入段落。
 * @param {string} query - 当前用户消息（+最近轮次由调用方拼）
 * @returns {{ text: string, cards: Array, episodes: Array, tokens: number }}
 */
export function buildBrief(query, opts = {}) {
  const {
    nowMs = Date.now(),
    limit = CONFIG.inject.maxCards,
    budget = CONFIG.inject.maxTokens,
  } = opts

  const cards = recall(query, { limit, nowMs })
  let episodes = getRecentEpisodes(CONFIG.inject.diaryDays)

  let text = render(cards, episodes)
  // 超预算：先砍剧情线（整条整条砍），再按 rank 从尾部砍卡
  while (estimateTokens(text) > budget && episodes.length) {
    episodes = episodes.slice(0, -1)
    text = render(cards, episodes)
  }
  let kept = cards
  while (estimateTokens(text) > budget && kept.length) {
    kept = kept.slice(0, -1)
    text = render(kept, episodes)
  }
  // 情绪行随 brief 一起给（情绪→行为分寸的半自动通道；尾部钩子验证前的落点）
  const mood = currentMood(nowMs).line
  if (text) text = `${mood}\n${text}`
  return { text, cards: kept, episodes, tokens: estimateTokens(text), mood }
}

export { KIND_LABEL, HEAD }
