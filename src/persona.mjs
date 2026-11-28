/**
 * 茉莉记忆 · M9 双层性格（情绪与性格引擎设计 v0.1 §1.3/§4.5/§4.6）
 *
 * temperament 层：天生（初始=人设卡参数），只读白名单内可微漂；
 * dispositions 层：习性——「在这种刺激下做过这种反应」的痕迹沉淀。
 *
 * 「论迹不论心」原理：习性只由 actions 行为日志统计形成，
 * 不由认知 introspection、不由"老大喜欢什么"驱动。
 * 漂移钳位：白名单参数 + 每周 ±0.02 + changelog 必带证据。
 */
import fs from 'node:fs'
import path from 'node:path'
import { CONFIG } from './config.mjs'
import { logger } from './logger.mjs'
import { getActions } from './store.mjs'

export const TEMPERAMENT_WHITELIST = ['好奇心', '蠢萌度', '大大咧咧', '自由快乐', '小傲娇', '易害羞', '记仇度', '豁达度']
export const DRIFT_WEEKLY_CAP = 0.02
export const DISPOSITION_MIN_TIMES = 3
export const DISPOSITION_MIN_DAYS = 3

export function defaultPersona() {
  return {
    temperament: { ...CONFIG.persona },
    dispositions: [],
    changelog: [],
  }
}

export function loadPersona(statePath = CONFIG.personaState) {
  try {
    const p = JSON.parse(fs.readFileSync(statePath, 'utf8'))
    return { ...defaultPersona(), ...p }
  } catch {
    return defaultPersona()
  }
}

export function savePersona(p, statePath = CONFIG.personaState) {
  const dir = path.dirname(statePath)
  fs.mkdirSync(dir, { recursive: true })
  const tmp = `${statePath}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(p, null, 2), 'utf8')
  fs.renameSync(tmp, statePath)
}

function weekKey(ms) {
  const d = new Date(ms)
  const oneJan = Date.UTC(d.getUTCFullYear(), 0, 1)
  return `${d.getUTCFullYear()}-W${Math.floor((ms - oneJan) / (7 * 86400000))}`
}

/**
 * 性格漂移：白名单参数、每周钳位、changelog 带证据。
 * 超额部分直接钳到 0 并记警告（不静默）。
 */
export function applyDrift({ param, delta, evidence }, nowMs = Date.now(), statePath = CONFIG.personaState) {
  if (!TEMPERAMENT_WHITELIST.includes(param)) throw new Error(`漂移被拒：参数不在白名单 ${param}`)
  if (!evidence || !String(evidence).trim()) throw new Error('漂移被拒：无证据')
  const p = loadPersona(statePath)
  const week = weekKey(nowMs)
  const used = p.changelog
    .filter(c => c.week === week && c.param === param)
    .reduce((s, c) => s + Math.abs(c.delta), 0)
  const room = DRIFT_WEEKLY_CAP - used
  const eff = Math.max(-room, Math.min(room, delta))
  if (eff === 0) {
    logger.warn(`漂移钳零：${param} 本周额度已用尽（${used.toFixed(3)}）`)
    return p
  }
  const from = p.temperament[param] ?? 0
  p.temperament[param] = Math.max(0, Math.min(1, from + eff))
  p.changelog.push({ week, t: nowMs, param, delta: eff, from, to: p.temperament[param], evidence })
  savePersona(p, statePath)
  logger.info(`性格漂移：${param} ${from.toFixed(3)} → ${p.temperament[param].toFixed(3)}（${evidence}）`)
  return p
}

/**
 * 习性沉淀：同 (刺激, 反应) 跨天 ≥3 次 → 形成/强化 disposition。
 * 只认行为日志（actions 表），不认内心戏。
 */
export function sedimentDispositions(opts = {}) {
  const {
    minTimes = DISPOSITION_MIN_TIMES,
    minDays = DISPOSITION_MIN_DAYS,
    nowMs = Date.now(),
    statePath = CONFIG.personaState,
  } = opts
  const p = loadPersona(statePath)
  const groups = new Map()
  for (const a of getActions()) {
    const k = `${a.stimulus}||${a.response}`
    if (!groups.has(k)) groups.set(k, [])
    groups.get(k).push(a)
  }
  const formed = []
  for (const [k, acts] of groups) {
    const days = new Set(acts.map(a => a.day))
    if (acts.length < minTimes || days.size < minDays) continue
    const [stimulus, response] = k.split('||')
    let disp = p.dispositions.find(d => d.stimulus === stimulus && d.response === response)
    if (!disp) {
      disp = { stimulus, response, strength: 0.3, formedAt: nowMs, history: [] }
      p.dispositions.push(disp)
    }
    disp.strength = Math.min(1, disp.strength + 0.1)
    disp.lastReinforced = nowMs
    disp.history.push({ t: nowMs, actionIds: acts.map(a => a.id) })
    formed.push(disp)
  }
  if (formed.length) {
    savePersona(p, statePath)
    logger.info(`习性沉淀：${formed.map(d => `${d.stimulus}→${d.response}@${d.strength.toFixed(1)}`).join('、')}`)
  }
  return formed
}
