/**
 * M2 提炼运行器（v0.2）
 *
 * 用法：
 *   node scripts/extract-run.mjs --session <session.v4.jsonl.zstd> --date 2026-11-21 --turns 20 \
 *        --mode cards --cards <cards.json> --batch b20261126 [--dry]
 *   node scripts/extract-run.mjs --session <...> --date 2026-11-21 --turns 20 --mode llm --batch bXX
 *
 * mode cards：注入预提炼卡片（茉莉人工/代理提炼），走同一管线（hash 缓存 + batch 入库）
 * mode llm  ：接 flash 自动提炼（需 BAILIAN_API_KEY，只允许在 DSH 运行环境内跑）
 * --dry     ：只打印不入库
 * 产出：docs/M2-抽查-<batch>.md 人工抽查清单
 */
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { openDb, upsertMemory, closeDb } from '../src/store.mjs'
import { extractSession } from '../src/extract.mjs'
import { makeLlmExtract } from '../src/llm.mjs'
import { CONFIG } from '../src/config.mjs'
import { logger } from '../src/logger.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))

// ── 参数 ──
const argv = process.argv.slice(2)
const args = {}
for (let i = 0; i < argv.length; i++) {
  if (!argv[i].startsWith('--')) continue
  const key = argv[i].slice(2)
  const next = argv[i + 1]
  if (next && !next.startsWith('--')) { args[key] = next; i++ } else { args[key] = true }
}

// L0 读取能力统一在 src/l0.mjs（多帧 zstd / 轮次解析 / 档案遍历），此处转出口供 archive-run 复用
export { decodeFrames, turnsFromLines, listSessionFiles } from '../src/l0.mjs'
import { decodeFrames, turnsFromLines } from '../src/l0.mjs'

// ── 主流程 ──
async function main() {
  if (!args.session || !fs.existsSync(args.session)) {
    console.error('用法：--session <zstd 路径> --date YYYY-MM-DD --turns N --mode cards|llm --cards <json> --batch <id> [--dry]')
    process.exit(2)
  }
  const batch = typeof args.batch === 'string' ? args.batch : `b${Date.now()}`
  const dry = !!args.dry

  openDb(CONFIG.dbPath)
  const buf = fs.readFileSync(args.session)
  const lines = decodeFrames(buf).split('\n').filter(Boolean)
  const turns = turnsFromLines(lines, { day: args.date ?? '2026-11-21', maxTurns: Number(args.turns) || 20 })
  logger.info(`会话解包：${lines.length} 行 → ${turns.length} 轮（${args.date}）`)

  let cards = []
  if (args.mode === 'cards') {
    cards = JSON.parse(fs.readFileSync(args.cards, 'utf8'))
    if (!dry) {
      for (const c of cards) upsertMemory({ ...c, batch_id: batch })
    }
  } else {
    const report = await extractSession(turns, { llmExtract: makeLlmExtract(), batchId: batch })
    logger.info(`llm 提炼报告：${JSON.stringify(report)}`)
    if (!dry) writeSpotcheck(batch, args, turns.length, 'llm')
    closeDb()
    return
  }

  if (!dry) writeSpotcheck(batch, args, turns.length, 'cards', cards)
  logger.info(`入库完成：${cards.length} 张卡，batch=${batch}${dry ? '（DRY，未入库）' : ''}`)
  closeDb()
}

/** 人工抽查清单（M2 红线：事实类 100% 抽查） */
function writeSpotcheck(batch, args, turnCount, mode, cards = []) {
  const docsDir = CONFIG.docsDir
  fs.mkdirSync(docsDir, { recursive: true })
  const file = path.join(docsDir, `M2-spotcheck-${batch}.md`)
  const rows = cards.map((c, i) =>
    `| ${i + 1} | ${c.kind} | ${c.text} | ${c.score ?? '-'} | ${c.source_seq ?? '-'} | ☐ |`,
  ).join('\n')
  fs.writeFileSync(file, `# M2 人工抽查清单 · ${batch}

- 日期：${new Date().toISOString().slice(0, 10)}
- 会话：${path.basename(path.dirname(args.session))}（${args.date}，取 ${turnCount} 轮）
- 模式：${mode}
- 卡片数：${cards.length}

| # | kind | 卡片内容 | score | 出处 | 抽查 |
|---|---|---|---|---|---|
${rows}

抽查标准（v0.2 M2）：事实准确、无编造、无寒暄卡、source_seq 可回查。不通过则 \`deleteBatch('${batch}')\` 整批回滚。
`, 'utf8')
  logger.info(`抽查清单：${file}`)
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href
if (isMain) {
  main().catch(err => {
    logger.error('提炼运行器失败：', err?.message ?? err)
    process.exit(1)
  })
}
