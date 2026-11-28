/**
 * 记忆能力 CLI 入口（M12 补丁）：让「老会话」也能用新能力。
 * 老会话的工具目录是开局快照，没有 memory_mood/memory_action/memory_appraise 等工具；
 * 但 pwsh 谁都会跑——回顾任务/老会话用本脚本等价调用。
 *
 * 用法：
 *   node scripts/memory-cli.mjs mood-get
 *   node scripts/memory-cli.mjs mood-add --event "…" --preset 被夸 [--rumination 2]
 *   node scripts/memory-cli.mjs action --stimulus 被夸 --response 大方接住 [--weight 1] [--day 2026-11-26]
 *   node scripts/memory-cli.mjs reappraise --target memory --id 12 --evidence "…" --new-text "…" [--appraisal-text "…"]
 *   node scripts/memory-cli.mjs reappraise --target slot --id eXXXX --evidence "…" [--decay-accel 0.2] [--floor-raise 0.02]
 *   node scripts/memory-cli.mjs brief --query "…"
 *   node scripts/memory-cli.mjs sweep
 */
import { openDb, closeDb, reappraiseMemory, recordAction, sweepArchived } from '../src/store.mjs'
import { rebuildIndex, recall } from '../src/recall.mjs'
import { getAllActive } from '../src/store.mjs'
import { buildBrief } from '../src/inject.mjs'
import { addEmotion, currentMood, sweepEmotions, reappraiseSlot } from '../src/emotion.mjs'
import { CONFIG } from '../src/config.mjs'

const argv = process.argv.slice(2)
const cmd = argv[0]
const args = {}
for (let i = 1; i < argv.length; i++) {
  if (!argv[i].startsWith('--')) continue
  const key = argv[i].slice(2)
  const next = argv[i + 1]
  if (next && !next.startsWith('--')) { args[key] = next; i++ } else { args[key] = true }
}

const need = (...keys) => {
  for (const k of keys) {
    if (args[k] === undefined || args[k] === true && k !== 'dry') {
      console.error(`缺参数 --${k}`)
      process.exit(2)
    }
  }
}

openDb(CONFIG.dbPath)
const now = Date.now()

try {
  switch (cmd) {
    case 'mood-get': {
      const m = currentMood(now)
      if (m.converged.length) sweepEmotions(now)
      console.log(m.line)
      break
    }
    case 'mood-add': {
      need('event')
      const slot = addEmotion({
        event: args.event,
        preset: args.preset ?? 'custom',
        ruminationHours: Number(args.rumination) || 0,
        sourceSeq: 'memory-cli',
      }, now)
      console.log(`情绪槽已记：[${slot.preset}] ${slot.event} v0=${slot.v0} T½=${slot.halfHours.toFixed(1)}h floor=${slot.floor.toFixed(2)}`)
      break
    }
    case 'action': {
      need('stimulus', 'response')
      const day = typeof args.day === 'string' ? args.day : new Date(now + 8 * 3600 * 1000).toISOString().slice(0, 10)
      const id = recordAction({ day, stimulus: args.stimulus, response: args.response, weight: Number(args.weight) || 1 })
      console.log(`行为已记：${day} ${args.stimulus} → ${args.response}（#${id}）`)
      break
    }
    case 'reappraise': {
      need('target', 'id', 'evidence')
      if (args.target === 'memory') {
        need('new-text')
        const card = reappraiseMemory(Number(args.id), {
          newText: args['new-text'],
          evidence: args.evidence,
          appraisalText: args['appraisal-text'],
        }, now)
        console.log(`卡 #${args.id} 已重评：${card.text}`)
      } else {
        const slot = reappraiseSlot(String(args.id), {
          decayAccel: Number(args['decay-accel']) || 1,
          floorRaise: Number(args['floor-raise']) || 0,
          text: args['appraisal-text'],
          evidence: args.evidence,
        }, now)
        console.log(`槽 ${slot.id} 已重评：T½=${slot.halfHours.toFixed(2)}h floor=${slot.floor.toFixed(2)}`)
      }
      break
    }
    case 'brief': {
      need('query')
      rebuildIndex(getAllActive())
      const b = buildBrief(args.query, { nowMs: now })
      console.log(b.text || '（没有相关记忆）')
      break
    }
    case 'sweep': {
      const n = sweepArchived(now)
      const e = sweepEmotions(now)
      console.log(`归档 ${n} 张卡，清理 ${e} 个收敛情绪槽`)
      break
    }
    default:
      console.error('未知子命令：' + cmd)
      process.exit(2)
  }
} catch (err) {
  console.error(`拒绝/失败：${err?.message ?? err}`)
  process.exit(1)
} finally {
  closeDb()
}
