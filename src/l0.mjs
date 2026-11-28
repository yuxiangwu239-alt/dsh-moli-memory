/**
 * 茉莉记忆 · L0 原始日志读取工具（只读，永不改档案——红线）
 *
 * DSH 会话档案是逐帧追加的 zstd（多帧拼接），node 的 sync 解包只认首帧，
 * 必须按帧魔数 0xFD2FB528 切分后逐帧解。
 */
import fs from 'node:fs'
import path from 'node:path'
import * as zlib from 'node:zlib'

const MAGIC = 0xFD2FB528

/** 多帧 zstd 解包；坏帧跳过不阻断 */
export function decodeFrames(buf) {
  const offs = []
  for (let i = 0; i + 4 <= buf.length; i++) {
    if (buf.readUInt32LE(i) === MAGIC) offs.push(i)
  }
  let text = ''
  for (let k = 0; k < offs.length; k++) {
    const start = offs[k]
    const end = k + 1 < offs.length ? offs[k + 1] : buf.length
    try {
      text += zlib.zstdDecompressSync(buf.subarray(start, end)).toString('utf8')
    } catch { /* 坏帧跳过 */ }
  }
  return text
}

/** 从 jsonl 行里取对话轮次（user/assistant message），按北京日界 + 轮数截断 */
export function turnsFromLines(lines, { day, maxTurns = 20 } = {}) {
  let start = -Infinity
  let end = Infinity
  if (day) {
    const [y, m, d] = String(day).split('-').map(Number)
    start = Date.UTC(y, m - 1, d) - 8 * 3600 * 1000
    end = start + 24 * 3600 * 1000
  }
  const turns = []
  for (const line of lines) {
    let o
    try { o = JSON.parse(line) } catch { continue }
    if (o.type !== 'user/message' && o.type !== 'assistant/message') continue
    if (o.time < start || o.time >= end) continue
    const text = (o.data?.content ?? [])
      .filter(p => p?.type === 'text' && typeof p.text === 'string')
      .map(p => p.text)
      .join('\n')
      .trim()
    if (!text) continue
    if (o.type === 'user/message' && text.startsWith('[SCHEDULE')) continue
    turns.push({ role: o.type === 'user/message' ? 'user' : 'assistant', text })
    if (turns.length >= maxTurns) break
  }
  return turns
}

/** 两层档案目录：sessions\<workspace>\session-<uuid>\*.jsonl.zstd */
export function listSessionFiles(sessionsDir) {
  const out = []
  const walk = (dir, depth) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, ent.name)
      if (ent.isDirectory()) {
        if (depth < 2) walk(p, depth + 1)
        continue
      }
      if (ent.name.endsWith('.jsonl.zstd')) out.push(p)
    }
  }
  walk(sessionsDir, 0)
  return out
}
