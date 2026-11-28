/**
 * 茉莉记忆 · M8 情绪引擎一期（情绪与性格引擎设计 v0.1 §3.1/§4.2）
 *
 * 状态槽 memory/state.json：实时衰减的情绪状态（快环数据源）。
 * 曲线两段：
 *   反刍期（可选）：无人干涉且被反复唤起时有限增长，封顶 v_max；
 *   衰减期：v(t) = floor + (v_peak − floor)·exp(−Δt/τ)，τ = T½/ln2。
 * 疤痕地板：v 永不低于 floor（记仇度派生负向疤痕）。
 * 性格调制：记仇度拉长负向半衰期并压低地板；豁达度微调正向半衰期。
 * 铁律：纯公式、零模型调用、时间全部 nowMs 注入（缓存与成本纪律）。
 */
import fs from 'node:fs'
import path from 'node:path'
import { CONFIG } from './config.mjs'
import { logger } from './logger.mjs'

const LN2 = Math.log(2)
const HOUR = 3600 * 1000

export function loadState(statePath = CONFIG.emotions.path) {
  try {
    const s = JSON.parse(fs.readFileSync(statePath, 'utf8'))
    return Array.isArray(s.slots) ? s : { slots: [] }
  } catch {
    return { slots: [] }
  }
}

export function saveState(state, statePath = CONFIG.emotions.path) {
  const dir = path.dirname(statePath)
  fs.mkdirSync(dir, { recursive: true })
  const tmp = `${statePath}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8')
  fs.renameSync(tmp, statePath)
}

/**
 * 新建情绪槽。
 * @param {object} e - { event, preset, v0, floor, halfHours, ruminationHours, vMax, sourceSeq, persona, statePath }
 */
export function addEmotion(e = {}, nowMs = Date.now()) {
  const {
    event = '未命名事件',
    preset = 'custom',
    statePath = CONFIG.emotions.path,
    persona = CONFIG.persona,
    ruminationHours = 0,
    sourceSeq = 'manual',
  } = e

  const p = CONFIG.emotions.presets[preset] ?? {}
  const v0 = e.v0 ?? p.v0 ?? 1
  let halfHours = e.halfHours ?? p.halfHours ?? 24
  let floor = e.floor ?? p.floor ?? 0

  // 性格调制（设计 §4.2/§1.3：半衰期与地板由性格派生）
  const 记仇 = persona.记仇度 ?? 0.3
  const 豁达 = persona.豁达度 ?? 0.6
  if (v0 < 0) {
    halfHours *= (1 + 记仇 * 2)
    floor = Math.min(floor, -0.1 * 记仇) // 记仇留疤
  } else {
    halfHours *= (1 + 豁达 * 0.5)
  }

  const vMax = e.vMax ?? (v0 > 0 ? Math.min(2, v0 * 1.5) : Math.max(-2, v0 * 1.5))
  const slot = {
    id: `e${nowMs.toString(36)}-${Math.floor(Math.random() * 1e4)}`,
    event,
    preset,
    v0,
    floor,
    halfHours,
    t0: nowMs,
    tPeak: nowMs + ruminationHours * HOUR,
    vMax,
    rumination: ruminationHours > 0 ? 1 : 0,
    appraisal_id: e.appraisalId ?? null,
    appraisals: [],
    source_seq: sourceSeq,
  }
  const state = loadState(statePath)
  state.slots.push(slot)
  saveState(state, statePath)
  logger.info(`情绪槽新建：[${preset}] ${event} v0=${v0} T½=${halfHours.toFixed(2)}h floor=${floor.toFixed(2)}`)
  return slot
}

/** 槽在 nowMs 的情绪值（纯公式） */
export function slotValue(slot, nowMs) {
  const tau = slot.halfHours / LN2
  if (slot.rumination && nowMs < slot.tPeak) {
    const hours = (nowMs - slot.t0) / HOUR
    const growTau = Math.max(tau / 4, 0.5)
    return clampV(slot.v0 + (slot.vMax - slot.v0) * (1 - Math.exp(-hours / growTau)))
  }
  const vPeak = slot.rumination ? slot.vMax : slot.v0
  const tRef = slot.rumination ? slot.tPeak : slot.t0
  const hours = (nowMs - tRef) / HOUR
  return clampV(slot.floor + (vPeak - slot.floor) * Math.exp(-hours / tau))
}

function clampV(v) {
  return Math.max(-2, Math.min(2, v))
}

/** 当前情绪一览：主导槽 + 其余计数；顺带返回已收敛（贴地板）的槽 id 供清理 */
export function currentMood(nowMs = Date.now(), statePath = CONFIG.emotions.path) {
  const state = loadState(statePath)
  const live = []
  const converged = []
  for (const s of state.slots) {
    const v = slotValue(s, nowMs)
    if (Math.abs(v - s.floor) < 0.05) converged.push(s.id)
    else live.push({ ...s, v })
  }
  live.sort((a, b) => Math.abs(b.v - b.floor) - Math.abs(a.v - a.floor))
  const top = live[0]
  const line = top
    ? `当前情绪：${top.v >= 0 ? '+' : ''}${top.v.toFixed(1)}（${top.event}，${ago(top.t0, nowMs)}）${live.length > 1 ? `｜另有 ${live.length - 1} 道淡情绪` : ''}`
    : '当前情绪：平静'
  return { line, live, converged }
}

function ago(t0, nowMs) {
  const h = (nowMs - t0) / HOUR
  if (h < 1) return `${Math.max(1, Math.round(h * 60))} 分钟前`
  if (h < 48) return `${h.toFixed(1)} 小时前`
  return `${Math.round(h / 24)} 天前`
}

/** 清理已收敛到地板的槽（疤痕归记忆卡管，状态槽不留尸体）；返回清理数 */
export function sweepEmotions(nowMs = Date.now(), statePath = CONFIG.emotions.path) {
  const state = loadState(statePath)
  const before = state.slots.length
  state.slots = state.slots.filter(s => Math.abs(slotValue(s, nowMs) - s.floor) >= 0.05)
  const removed = before - state.slots.length
  if (removed > 0) saveState(state, statePath)
  return removed
}

/**
 * 认知重评改写实时情绪槽（M8b→M8 桥）：
 * 认知变了「自然就不气了」——decayAccel<1 加速衰减，floorRaise 把疤痕往 0 移。
 * 红线：无证据不改评；slot.appraisals 留版本痕迹。
 */
export function reappraiseSlot(slotId, { decayAccel = 1, floorRaise = 0, text, evidence }, nowMs = Date.now(), statePath = CONFIG.emotions.path) {
  if (!evidence || !String(evidence).trim()) throw new Error('重评被拒：无证据（无证据不改评）')
  const state = loadState(statePath)
  const slot = state.slots.find(s => s.id === slotId)
  if (!slot) throw new Error(`重评被拒：情绪槽不存在 ${slotId}`)
  const vBefore = slotValue(slot, nowMs)
  slot.halfHours = Math.max(0.05, slot.halfHours * decayAccel)
  if (floorRaise) {
    // 负向地板往 0 移（floorRaise 为正）；不越过 0
    slot.floor = slot.floor < 0 ? Math.min(0, slot.floor + floorRaise) : Math.max(0, slot.floor - floorRaise)
  }
  slot.appraisals = slot.appraisals ?? []
  slot.appraisals.push({ t: nowMs, text: text ?? '', evidence, decayAccel, floorRaise, vBefore })
  saveState(state, statePath)
  logger.info(`认知重评：槽 ${slotId} T½×${decayAccel} floor→${slot.floor.toFixed(2)}（证据：${String(evidence).slice(0, 40)}）`)
  return slot
}
