/**
 * 茉莉记忆插件 · 主入口
 *
 * 注册 memory_recall 工具，供模型在回复前按需检索长期记忆。
 * 走工具调用 → 结果追加到历史尾部 → 缓存友好（百炼成金模式）。
 */

import { defineTool } from '@deepseek-ai/dsh-tools'
import { openDb, getAllActive, upsertMemory, bumpStrength, sweepArchived, reappraiseMemory, recordAction, closeDb } from './src/store.mjs'
import { recall, rebuildIndex, formatRecall } from './src/recall.mjs'
import { buildBrief } from './src/inject.mjs'
import { addEmotion, currentMood, sweepEmotions, reappraiseSlot } from './src/emotion.mjs'
import { searchSessions, formatHits } from './src/archaeology.mjs'
import { CONFIG } from './src/config.mjs'

export const name = 'dsh-moli-memory'
export const inject = ['tools']

// M12 每轮情绪行自动注入开关。
// 钩子语义已实证（2026-11-27 app.asar 逆向：ctx.on('agent/pre-step', (payload, next) => waterfall)，
// 见 docs/开发进度.md 22:50 条）；但追加消息的 id/形状未经实机验证，
// 故默认 OFF——实机验证通过后改 true 即全自动。OFF 时情绪行走 memory_brief 半自动通道，功能不缺口。
const EMOTION_INJECT_ENABLED = true

export function apply(ctx) {
  // 数据库路径：由 config 解析（env MOLI_MEMORY_HOME > 工作区 memory/ > ~/.dsh-moli-memory）
  const dbPath = CONFIG.dbPath

  let db
  const sessionRecon = new Map() // 重巩固每会话累计（防刷：每卡每会话 ≤0.1）
  try {
    db = openDb(dbPath)
  } catch (err) {
    // 降级：数据库不可用时工具返回空结果（红线：不许静默吞错，必须记警告）
    console.warn(`[dsh-moli-memory] 数据库打开失败，记忆工具降级为空结果: ${dbPath}`, err?.message ?? err)
  }

  // 构建检索索引
  function refreshIndex() {
    try {
      const cards = getAllActive()
      rebuildIndex(cards)
    } catch (err) {
      // 降级：保留旧索引或空索引，但必须记警告（红线5：不许静默吞错）
      console.warn('[dsh-moli-memory] 检索索引重建失败，本轮检索降级', err?.message ?? err)
    }
  }
  refreshIndex()

  // 启动归档扫描（M5/M8）：褪到忘线的卡归档、收敛的情绪槽清理
  try {
    const n = sweepArchived()
    if (n > 0) {
      console.warn(`[dsh-moli-memory] 启动归档 ${n} 张褪线卡片`)
      refreshIndex()
    }
    sweepEmotions()
  } catch (err) {
    console.warn('[dsh-moli-memory] 启动归档扫描失败（跳过，不阻断）', err?.message ?? err)
  }

  // ── 注册 memory_recall 工具 ──
  ctx.tools.register(defineTool({
    name: 'memory_recall',
    description: `检索茉莉的长期记忆——事实、偏好、经历、情绪。当前消息 + 最近对话中提到的关键词会自动匹配。调用时机：用户提到之前发生的事、问「上次」「之前」「还记得吗」、或者上下文不够需要翻旧账时。中文查询效果最好。`,

    parameters: {
      query: {
        type: 'string',
        description: '用中文写要查的东西，尽量用具体关键词。比如「关屏闪烁怎么解决的」「小号方案为什么放弃」「老大喜欢吃什么」',
        required: true,
      },
      limit: {
        type: 'number',
        description: '最多返回几条，默认 5，上限 10。',
      },
    },

    output: {
      schema: { type: 'string' },
      render(_args, value) {
        return [{ type: 'text', text: String(value ?? '（没找到相关记忆）') }]
      },
    },

    async execute(args) {
      const query = String(args?.query ?? '').trim()
      if (!query) return '（茉莉翻了翻记忆本子……没找到相关的）'

      const limit = Math.min(10, Math.max(1, Number(args?.limit) || 5))
      const results = recall(query, { limit })

      // 命中后提升强度（重巩固）：每会话每卡累计 ≤0.1，每日 ≤0.2（store 内强制）
      for (const r of results) {
        try {
          const used = sessionRecon.get(r.id) ?? 0
          const remaining = Math.max(0, 0.1 - used)
          if (remaining > 0) {
            const add = Math.min(0.05, remaining)
            bumpStrength(r.id, add, { sessionRemaining: remaining })
            sessionRecon.set(r.id, used + add)
          }
        } catch (err) {
          console.warn('[dsh-moli-memory] 重巩固失败（忽略本卡）', err?.message ?? err)
        }
      }

      if (results.length === 0) return '（茉莉翻了翻记忆本子……没找到相关的）'

      return results.map((r, i) =>
        `${i + 1}. [${r.kind}] ${r.text}`
      ).join('\n')
    },
  }))

  // ── 注册 memory_remember 工具（手动写入）──
  ctx.tools.register(defineTool({
    name: 'memory_remember',
    description: `让茉莉记住一件事。老大说「记住」「写进本子」「这个很重要」时调用。支持 fact（事实/约定）、pref（偏好/习惯）、episode（经历/事件）、emotion（情绪印象）四种类型。`,

    parameters: {
      kind: {
        type: 'string',
        enum: ['fact', 'pref', 'episode', 'emotion'],
        description: '卡片类型：fact=事实/约定/决定，pref=偏好/习惯，episode=经历/事件，emotion=情绪印象',
        required: true,
      },
      text: {
        type: 'string',
        description: '一句话到三句话的卡片正文。',
        required: true,
      },
      source: {
        type: 'string',
        description: '出处（日期/会话/谁说的），用作 source_seq。',
      },
    },

    output: {
      schema: { type: 'string' },
      render(_args, value) {
        return [{ type: 'text', text: String(value ?? '没存进去……') }]
      },
    },

    async execute(args) {
      const id = upsertMemory({
        kind: args.kind,
        text: args.text,
        source_seq: args.source ?? '手动记录',
        score: 0.7,
        strength: 1.0,
        created_at: Date.now(),
      })
      refreshIndex()
      return `记下了～ [${args.kind}] ${args.text}`
    },
  }))

  // ── 注册 memory_brief 工具（M4/M6：注入段落装配）──
  ctx.tools.register(defineTool({
    name: 'memory_brief',
    description: `装配「【记忆，非对话历史】」段落：最多 8 张最相关记忆卡 + 最近 3 天剧情线，总量 ≤1500 tokens。新会话开场、或回答需要旧上下文的问题时调用。`,
    parameters: {
      query: {
        type: 'string',
        description: '围绕什么话题装配记忆（中文，具体关键词）',
        required: true,
      },
    },
    output: {
      schema: { type: 'string' },
      render(_args, value) {
        return [{ type: 'text', text: String(value ?? '（没有相关记忆）') }]
      },
    },
    async execute(args) {
      const q = String(args?.query ?? '').trim()
      if (!q) return '（没给话题）'
      try {
        const b = buildBrief(q)
        return b.text || '（茉莉的本子里没有相关记忆）'
      } catch (err) {
        console.warn('[dsh-moli-memory] memory_brief 装配失败，降级空结果', err?.message ?? err)
        return '（茉莉的本子暂时翻不开）'
      }
    },
  }))

  // ── 注册 memory_mood 工具（M8：情绪状态槽）──
  ctx.tools.register(defineTool({
    name: 'memory_mood',
    description: `茉莉的实时情绪状态。action=get 读当前情绪一行（用来校准回复分寸）；action=add 记一条情绪事件（preset：被夸/被骂/一起玩/custom）。情绪按真实时间衰减、有疤痕地板、半衰期由性格调制。`,
    parameters: {
      action: { type: 'string', enum: ['get', 'add'], required: true },
      event: { type: 'string', description: '事件一句话（add 时必填）' },
      preset: { type: 'string', enum: ['被夸', '被骂', '一起玩', 'custom'] },
      ruminationHours: { type: 'number', description: '反刍期小时数：此窗口内无人干涉会有限增长封顶；默认 0' },
    },
    output: {
      schema: { type: 'string' },
      render(_args, value) {
        return [{ type: 'text', text: String(value ?? '') }]
      },
    },
    async execute(args) {
      const now = Date.now()
      try {
        if (args?.action === 'add') {
          if (!args.event) return '（记情绪要写事件呀）'
          const slot = addEmotion({
            event: args.event,
            preset: args.preset ?? 'custom',
            ruminationHours: Number(args.ruminationHours) || 0,
            sourceSeq: 'memory_mood 工具',
          }, now)
          return `记下了：[${slot.preset}] ${slot.event}（v0=${slot.v0}，T½=${slot.halfHours.toFixed(1)}h，疤痕=${slot.floor.toFixed(2)}）`
        }
        const m = currentMood(now)
        if (m.converged.length) sweepEmotions(now)
        return m.line
      } catch (err) {
        console.warn('[dsh-moli-memory] memory_mood 失败，降级平静', err?.message ?? err)
        return '当前情绪：平静'
      }
    },
  }))

  // ── 注册 memory_archaeology 工具（M11：会话考古）──
  ctx.tools.register(defineTool({
    name: 'memory_archaeology',
    description: `会话考古：按关键词从 L0 会话档案捞原文行（只有过滤后的摘录进上下文，成本可控）。记忆卡太模糊、需要核对原话、或要找压缩掉的中段细节时用。只读，永不改档案。`,
    parameters: {
      query: {
        type: 'string',
        description: '关键词，空格分隔多个，全部命中才返回。如「小号 放弃」',
        required: true,
      },
      day: {
        type: 'string',
        description: '可选：只看某天 YYYY-MM-DD',
      },
      limit: {
        type: 'number',
        description: '最多返回几条，默认 5，上限 10',
      },
    },
    output: {
      schema: { type: 'string' },
      render(_args, value) {
        return [{ type: 'text', text: String(value ?? '（没挖到）') }]
      },
    },
    async execute(args) {
      try {
        const hits = searchSessions(String(args?.query ?? ''), {
          day: typeof args?.day === 'string' ? args.day : undefined,
          limit: Math.min(10, Number(args?.limit) || 5),
        })
        return formatHits(hits)
      } catch (err) {
        console.warn('[dsh-moli-memory] 考古失败，降级空结果', err?.message ?? err)
        return '（考古工具暂时不可用）'
      }
    },
  }))

  // ── 注册 memory_appraise 工具（M8b/M12：认知重评，证据守卫）──
  ctx.tools.register(defineTool({
    name: 'memory_appraise',
    description: `认知重评：认知改变后改写旧记忆卡或实时情绪槽。必须给 evidence（哪次对话/哪段原文/哪个截图），无证据直接拒绝。卡重评留旧文版本痕迹；槽重评可加速衰减（decay_accel<1）或移疤痕（floor_raise）。`,
    parameters: {
      target: { type: 'string', enum: ['memory', 'slot'], required: true, description: 'memory=记忆卡，slot=情绪槽' },
      id: { type: 'string', required: true, description: '卡 id（数字）或槽 id（e 开头字符串）' },
      evidence: { type: 'string', required: true, description: '证据：出处会话/原文/截图说明，无证据会被拒' },
      new_text: { type: 'string', description: 'target=memory 时：改写后的卡片正文' },
      appraisal_text: { type: 'string', description: '新的认知解释（一句话）' },
      decay_accel: { type: 'number', description: 'target=slot 时：衰减加速倍率（0~1，越小气消得越快），默认 1 不变' },
      floor_raise: { type: 'number', description: 'target=slot 时：疤痕向 0 移动的量，默认 0' },
    },
    output: {
      schema: { type: 'string' },
      render(_args, value) {
        return [{ type: 'text', text: String(value ?? '') }]
      },
    },
    async execute(args) {
      const now = Date.now()
      try {
        if (args?.target === 'memory') {
          if (!args.new_text) return '（重评记忆卡要给新正文）'
          const card = reappraiseMemory(Number(args.id), {
            newText: args.new_text,
            evidence: args.evidence,
            appraisalText: args.appraisal_text,
          }, now)
          return `重评完成：卡 #${args.id} → ${card.text}`
        }
        const slot = reappraiseSlot(String(args.id), {
          decayAccel: Number(args.decay_accel) || 1,
          floorRaise: Number(args.floor_raise) || 0,
          text: args.appraisal_text,
          evidence: args.evidence,
        }, now)
        return `重评完成：槽 ${slot.id} T½=${slot.halfHours.toFixed(2)}h floor=${slot.floor.toFixed(2)}`
      } catch (err) {
        return `重评被拒：${err?.message ?? err}`
      }
    },
  }))

  // ── 注册 memory_action 工具（M9/M12：行为日志，论迹不论心的迹）──
  ctx.tools.register(defineTool({
    name: 'memory_action',
    description: `行为日志：记一条「在某类刺激下做了某类反应」。同刺激-反应跨天 ≥3 次会沉淀成习性（性格习性层唯一数据源）。只记显著行为模式，不记寒暄与一次性操作。`,
    parameters: {
      stimulus: { type: 'string', required: true, description: '刺激类，如「被夸」「被骂」「老大累了」' },
      response: { type: 'string', required: true, description: '反应类，如「害羞但接住」「先道歉再解释」' },
      weight: { type: 'number', description: '情绪分量 0~1，默认 1' },
      day: { type: 'string', description: '可选 YYYY-MM-DD，默认今天' },
    },
    output: {
      schema: { type: 'string' },
      render(_args, value) {
        return [{ type: 'text', text: String(value ?? '') }]
      },
    },
    async execute(args) {
      try {
        const day = typeof args?.day === 'string' ? args.day : new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10)
        const id = recordAction({
          day,
          stimulus: String(args?.stimulus ?? '').trim(),
          response: String(args?.response ?? '').trim(),
          weight: Number(args?.weight) || 1,
        })
        return `记下一笔行为：${day} ${args.stimulus} → ${args.response}（#${id}）`
      } catch (err) {
        console.warn('[dsh-moli-memory] 行为日志失败', err?.message ?? err)
        return '（行为没记上）'
      }
    },
  }))

  // ── M12：pre-step 情绪行自动注入（默认 OFF，实机验证后开）──
  // waterfall 语义：next() 拿默认 decision，往 decision.messages 尾部追加当轮情绪行。
  // 追加在尾部、历史前缀字节不变 → 百炼成金缓存安全。
  if (EMOTION_INJECT_ENABLED && typeof ctx.on === 'function') {
    try {
      ctx.on('agent/pre-step', async ({ signal }, next) => {        const decision = await next()
        if (!decision || decision.kind !== 'enter' || signal?.aborted) return decision
        try {
          const line = currentMood(Date.now()).line
          const msg = {
            id: `moli-mood-${Date.now()}`,
            role: 'user',
            content: [{ type: 'text', text: `【茉莉当前情绪·非对话内容】${line}` }],
            source: { kind: 'user' },
          }
          return { ...decision, messages: [...(decision.messages ?? []), msg] }
        } catch (err) {
          console.warn('[dsh-moli-memory] 情绪行注入失败，本步跳过', err?.message ?? err)
          return decision
        }
      })
      console.log('[dsh-moli-memory] pre-step 情绪行注入钩子已挂载（EMOTION_INJECT_ENABLED=true）')
    } catch (err) {
      console.warn('[dsh-moli-memory] pre-step 钩子挂载失败（降级半自动通道）', err?.message ?? err)
    }
  } else if (EMOTION_INJECT_ENABLED) {
    console.warn('[dsh-moli-memory] ctx.on 不可用，情绪行注入未挂载（降级半自动通道）')
  }

  // 释放
  return () => {
    try { closeDb() } catch { /* 安静关闭 */ }
  }
}