/**
 * 茉莉记忆 · M2 模型调用方（v0.2）
 *
 * 默认提炼调用方：百炼 OpenAI 兼容壳 + CONFIG.models.extract（成本纪律：只允许 flash）。
 * 无钥 → NoApiKeyError 清晰报错，不静默降级、不偷换模型。
 * 输出解析容错：剥代码围栏、只认合法卡片字段。
 */
import { CONFIG } from './config.mjs'
import { logger } from './logger.mjs'

export class NoApiKeyError extends Error {
  constructor(name) { super(`缺少 ${name}：无法调用提炼模型（请设置该环境变量后重试）`) }
}

const PROMPT = `你是茉莉的记忆提炼模块。从以下对话片段中提炼值得长期记住的内容，只输出纯 JSON 数组（不要代码围栏），每个元素：
{"kind":"fact|pref|episode|emotion|other","text":"一句话到三句话","source_seq":"轮次范围如 t3-t7","score":0到1的小数,"entities":["实体名"],"needs_review":0或1}
规则：
- fact 必须可溯源到原文；寒暄、工具调用过程、一次性调试信息不得成卡；密钥/证件号/第三方隐私一律丢弃。
- score = 0.30*信息增益 + 0.25*情绪强度 + 0.20*稳定性 + 0.15*新近性 + 0.10*新颖度；低于 0.30 不要输出。
- 0.30 到 0.45 之间 needs_review 设为 1。
- 没有值得记的输出 []。
对话片段：
`

/** 构造提炼调用方；opts 可覆盖 model / baseURL（测试用） */
export function makeLlmExtract(opts = {}) {
  const model = opts.model ?? CONFIG.models.extract
  const base = opts.baseURL ?? CONFIG.llm.baseURL
  const keyName = opts.apiKeyEnv ?? CONFIG.llm.apiKeyEnv

  return async function llmExtract(chunkText, ctx = {}) {
    const key = process.env[keyName]
    if (!key) throw new NoApiKeyError(keyName)

    const res = await fetch(`${base}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify({
        model,
        messages: [{ role: 'user', content: PROMPT + chunkText }],
        temperature: 0.2,
      }),
    })
    if (!res.ok) {
      throw new Error(`提炼模型调用失败: HTTP ${res.status} ${await res.text().catch(() => '')}`)
    }
    const json = await res.json()
    const raw = json?.choices?.[0]?.message?.content ?? ''
    const cards = parseCards(raw)
    logger.info(`提炼调用 ${model}：${chunkText.length} 字 → ${cards.length} 卡（batch ${ctx.batchId ?? '-'}）`)
    return cards
  }
}

/** 从模型回复里解析卡片数组（容错：围栏/前后废话） */
export function parseCards(raw) {
  const m = String(raw).match(/\[[\s\S]*\]/)
  if (!m) return []
  let arr
  try { arr = JSON.parse(m[0]) } catch { return [] }
  if (!Array.isArray(arr)) return []
  const KINDS = ['fact', 'pref', 'episode', 'emotion', 'other']
  return arr
    .filter(c => c && typeof c.text === 'string' && c.text.trim() && KINDS.includes(c.kind))
    .map(c => ({
      kind: c.kind,
      text: c.text.trim(),
      source_seq: typeof c.source_seq === 'string' ? c.source_seq : 'llm-extract',
      score: Number.isFinite(c.score) ? Math.min(1, Math.max(0, c.score)) : 0.5,
      entities: Array.isArray(c.entities) ? c.entities : [],
      needs_review: c.needs_review ? 1 : 0,
    }))
}
