/**
 * 茉莉记忆 · 衰减引擎
 *
 * 公式：strength(t) = clamp( base · exp(-Δt/τ) + 重巩固增量, 0, 1 )
 * 其中 τ = T½ / ln2，T½ 为半衰期。
 *
 * 人格参数（来自 design v0.1 §7）：
 *   健忘程度 75% → episode T½ = 30 天 ÷ (1 + 健忘×0.5) ≈ 21.8 天
 *   好奇心 85%   → 新主题信息增益 × (1 + 好奇心×0.35) ≈ ×1.30
 */

const LN2 = Math.log(2)

/** 各类型半衰期（天数） */
const HALF_LIFE_DAYS = {
  fact: Infinity,       // 事实不衰减
  pref: 180,            // 偏好
  episode: 30,          // 剧情（会被健忘系数缩放）
  emotion: 60,          // 情绪印象
  other: 7,             // 琐事快速褪去
}

/** 默认人格参数 */
const DEFAULT_PERSONA = {
  健忘程度: 0.75,       // 75%
  好奇心: 0.85,         // 85%
}

/**
 * 计算衰减后的强度
 * @param {object} card - { kind, strength, last_hit_at, hit_count }
 * @param {number} nowMs  - 当前时间戳（毫秒），必须外部注入
 * @param {object} persona - { 健忘程度, 好奇心 }
 * @param {number} sessionBump - 本会话已累计的重巩固增量（防刷）
 * @returns {number} 新的 strength 值
 */
export function decayStrength(card, nowMs, persona = DEFAULT_PERSONA, sessionBump = 0) {
  const baseHalf = HALF_LIFE_DAYS[card.kind] ?? 7

  // fact 不衰减
  if (!Number.isFinite(baseHalf)) return clamp(card.strength ?? 1.0)

  // 计算 τ
  let half = baseHalf
  if (card.kind === 'episode') {
    half = baseHalf / (1 + persona.健忘程度 * 0.5)
  }

  const tau = half / LN2  // 天 → 时间常数

  // Δt（天数）
  const lastHit = card.last_hit_at ?? card.created_at ?? nowMs
  const deltaDays = (nowMs - lastHit) / (1000 * 60 * 60 * 24)

  // 指数衰减
  const base = card.strength ?? 1.0
  const decayed = base * Math.exp(-deltaDays / tau)

  // 重巩固：每次命中 +0.1，每会话上限 +0.1（由调用方控制 sessionBump ≤ 0.1）
  const bump = Math.min(0.1, sessionBump)

  return clamp(decayed + bump)
}

/**
 * 判断卡片是否应该归档
 * strength < 0.2 且 30 天未命中
 */
export function shouldArchive(card, nowMs) {
  const strength = card.strength ?? 0
  const lastHit = card.last_hit_at ?? card.created_at ?? 0
  const daysSinceHit = (nowMs - lastHit) / (1000 * 60 * 60 * 24)
  return strength < 0.2 && daysSinceHit > 30
}

/**
 * 信息增益系数（受好奇心影响）
 */
export function curiosityBoost(persona = DEFAULT_PERSONA) {
  return 1 + persona.好奇心 * 0.35
}

/**
 * 提炼得分公式（v0.2 §5）
 * score = 0.30·信息增益 + 0.25·情绪强度 + 0.20·稳定性 + 0.15·新近性 + 0.10·新颖度
 */
export function extractScore({ 信息增益, 情绪强度, 稳定性, 新近性, 新颖度 }) {
  const parts = [
    0.30 * (信息增益 ?? 0),
    0.25 * (情绪强度 ?? 0),
    0.20 * (稳定性 ?? 0),
    0.15 * (新近性 ?? 0),
    0.10 * (新颖度 ?? 0),  // 新颖度 = 1 − 重复度
  ]
  return clamp(parts.reduce((a, b) => a + b, 0))
}

function clamp(v, min = 0, max = 1) {
  if (!Number.isFinite(v)) return min
  return Math.min(max, Math.max(min, v))
}

export { HALF_LIFE_DAYS, DEFAULT_PERSONA, LN2 }