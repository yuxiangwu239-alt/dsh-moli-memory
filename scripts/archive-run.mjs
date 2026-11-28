/**
 * M10 归档运行器
 *
 *   node scripts/archive-run.mjs --date 2026-11-21 [--mode b|c|all] [--dry] [--sessions <dir>]
 *
 * B 模式：扫 .dsh/sessions 全部档案，合并该日轮次 → 写当天剧情线（幂等）
 * C 模式：30 天前的日摘要按月合并（源行打标不删）
 * 只读 L0，永不改原始日志（红线）。
 */
import fs from 'node:fs'
import path from 'node:path'
import { decodeFrames, turnsFromLines } from './extract-run.mjs'
import { buildDayEpisode, mergeOldEpisodes } from '../src/archive.mjs'
import { openDb, closeDb } from '../src/store.mjs'
import { CONFIG } from '../src/config.mjs'
import { logger } from '../src/logger.mjs'

const argv = process.argv.slice(2)
const args = {}
for (let i = 0; i < argv.length; i++) {
  if (!argv[i].startsWith('--')) continue
  const key = argv[i].slice(2)
  const next = argv[i + 1]
  if (next && !next.startsWith('--')) { args[key] = next; i++ } else { args[key] = true }
}

function collectTurnsForDay(day, sessionsDir) {
  const turns = []
  // 档案结构是两层：sessions\<workspace>\session-<uuid>\session.v4.jsonl.zstd
  const walk = (dir, depth) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, ent.name)
      if (ent.isDirectory()) {
        if (depth < 2) walk(p, depth + 1)
        continue
      }
      if (!ent.name.endsWith('.jsonl.zstd')) continue
      try {
        const buf = fs.readFileSync(p)
        const lines = decodeFrames(buf).split('\n').filter(Boolean)
        turns.push(...turnsFromLines(lines, { day, maxTurns: 100000 }))
      } catch (err) {
        logger.warn(`跳过坏档案 ${p}：${err?.message ?? err}`)
      }
    }
  }
  walk(sessionsDir, 0)
  return turns
}

function main() {
  const day = typeof args.date === 'string' ? args.date : new Date(Date.now() - 86400000).toISOString().slice(0, 10)
  const mode = args.mode === 'c' ? 'c' : args.mode === 'b' ? 'b' : 'all'
  const dry = !!args.dry
  const sessionsDir = typeof args.sessions === 'string' ? args.sessions : CONFIG.l0.sessionsDir

  openDb(CONFIG.dbPath)

  if (mode !== 'c') {
    const turns = collectTurnsForDay(day, sessionsDir)
    logger.info(`${day} 轮次合计：${turns.length}`)
    const ep = buildDayEpisode(day, turns, { dry })
    if (!ep) logger.info(`${day} 剧情线已存在，跳过（幂等）`)
    else if (dry) console.log(ep.summary)
  }
  if (mode !== 'b') {
    const months = mergeOldEpisodes(Date.now(), { dry })
    logger.info(`C 层${dry ? '（dry）' : ''}：合并月份 ${months.join(', ') || '（无）'}`)
  }
  closeDb()
}

main()
