/**
 * 统一配置（所有可调参数集中于此，模块内禁止写死魔法数）
 *
 * 路径解析优先级：环境变量 > 工作区布局 > 用户目录默认（自动创建）。
 *   MOLI_MEMORY_HOME   记忆根目录（内含 db/ state.json persona_state.json）
 *   DSH_SESSIONS_DIR   DSH 会话档案目录（L0，只读）
 *   MOLI_DOCS_DIR      抽查清单等产出目录
 */
import path from 'node:path'
import os from 'node:os'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))

/** 找记忆根目录：env → 从包目录向上最多 4 层找 memory/（含 facts.md 或 db/）→ 用户目录 */
function resolveMemoryRoot() {
  if (process.env.MOLI_MEMORY_HOME) return process.env.MOLI_MEMORY_HOME
  let dir = path.resolve(here, '..')
  for (let i = 0; i < 5; i++) {
    dir = path.dirname(dir)
    const cand = path.join(dir, 'memory')
    try {
      if (fs.existsSync(path.join(cand, 'db')) || fs.existsSync(path.join(cand, 'facts.md'))) return cand
    } catch { /* ignore */ }
  }
  const fallback = path.join(os.homedir(), '.dsh-moli-memory')
  try { fs.mkdirSync(path.join(fallback, 'db'), { recursive: true }) } catch { /* ignore */ }
  return fallback
}

const MEM = resolveMemoryRoot()

export const CONFIG = {
  // 存储
  memoryRoot: MEM,
  dbPath: path.join(MEM, 'db', 'memo.sqlite'),

  // 模型：提炼与压缩摘要都用便宜档（成本纪律）
  models: { extract: process.env.MOLI_EXTRACT_MODEL || 'qwen3.8-flash', summarize: process.env.MOLI_SUMMARIZE_MODEL || 'qwen3.8-flash' },
  llm: {
    baseURL: process.env.MOLI_LLM_BASE_URL || 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    apiKeyEnv: process.env.MOLI_API_KEY_ENV || 'BAILIAN_API_KEY',
  },

  // 提炼：分块 ≤8k tokens、块间重叠 1 轮；阈值 0.30，[0.30,0.45) 标 needs_review
  extract: { chunkTokens: 8000, overlapTurns: 1, threshold: 0.30, reviewBandTop: 0.45 },

  // 注入预算：≤8 张卡 + 最近 3 天剧情线，总量 ≤1500 tokens
  inject: { maxCards: 8, maxTokens: 1500, diaryDays: 3 },

  // 衰减半衰期表（天；fact 为 Infinity 不衰减）——与 decay.mjs 同源
  halfLifeDays: { fact: Infinity, pref: 180, episode: 30, emotion: 60, other: 7 },

  // 人格参数（temperament 初始值；中文键与 decay.mjs / emotion.mjs 一致，改一边必须改另一边）
  persona: {
    好奇心: 0.85, 蠢萌度: 0.75, 大大咧咧: 0.70, 自由快乐: 0.85, 小傲娇: 0.35, 易害羞: 0.40,
    健忘程度: 0.75, 记仇度: 0.3, 豁达度: 0.6,
  },

  // 检索验收门槛
  recall: { topK: 3, acceptHits: 4, acceptQueries: 5, p95Ms: 50 },

  // 重巩固防刷：每会话 +0.1、每日 +0.2、上限 1.0
  reconsolidation: { perSession: 0.1, perDay: 0.2, cap: 1.0 },

  // 归档 + 分层遗忘（A 原文 / B 日摘要 / C 月合并 / D 卡片衰减）
  archive: {
    strengthFloor: 0.2,
    idleDays: 30,
    aHours: 48,
    bDays: 14,
    cMonthDays: 30,
    episodeMaxLines: 5,
  },

  // 情绪引擎
  emotions: {
    path: path.join(MEM, 'state.json'),
    presets: {
      被夸: { v0: 1.5, halfHours: 24, floor: 0 },
      被骂: { v0: -1.5, halfHours: 0.25, floor: 0 },
      一起玩: { v0: 1, halfHours: 3, floor: 0 },
      custom: {},
    },
  },

  // 双层性格状态文件
  personaState: path.join(MEM, 'persona_state.json'),

  // L0 原始会话档案（只读，永不改）
  l0: { sessionsDir: process.env.DSH_SESSIONS_DIR || path.join(os.homedir(), '.dsh', 'sessions') },

  // 抽查清单等产出目录
  docsDir: process.env.MOLI_DOCS_DIR || path.join(MEM, 'reports'),
}
