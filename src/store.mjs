/**
 * 茉莉记忆 · SQLite 存储层（v0.2 M1）
 *
 * 表：memories（卡片）/ episodes（剧情线）/ entities（实体字典）/ links（卡片↔实体关联）
 *      / extract_cache（M2 提炼块缓存）
 * hash 去重：同 kind + 同文本只存一条，命中则合并。
 * forget 级联清理 links 与孤儿实体（红线：删除需级联清理引用）。
 * schema 迁移：旧库缺列自动 ADD COLUMN。
 *   ⚠️ 顺序铁律：先建表 → 再迁移补列 → 最后建索引。
 *   （索引若引用新列，必须在补列之后创建，否则旧库打开即报错——2026-11-26 踩过。）
 * 降级：任何失败抛给调用方，由 index.js 记警告——本层不静默吞错。
 */

import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { logger } from './logger.mjs'
import { CONFIG } from './config.mjs'
import { shouldArchive } from './decay.mjs'

const SCHEMA_TABLES = `
CREATE TABLE IF NOT EXISTS memories (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  kind          TEXT    NOT NULL CHECK(kind IN ('fact','pref','episode','emotion','other')),
  text          TEXT    NOT NULL,
  source_seq    TEXT    NOT NULL,
  entities      TEXT,              -- JSON array
  score         REAL    NOT NULL DEFAULT 0,
  strength      REAL    NOT NULL DEFAULT 1.0,
  created_at    INTEGER NOT NULL,
  last_hit_at   INTEGER,
  hit_count     INTEGER NOT NULL DEFAULT 0,
  needs_review  INTEGER NOT NULL DEFAULT 0,
  archived_at   INTEGER,
  batch_id      TEXT,              -- M2 批次回滚用
  hash          TEXT    UNIQUE
);

CREATE TABLE IF NOT EXISTS episodes (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  day         TEXT    NOT NULL,          -- YYYY-MM-DD（日摘要）/ YYYY-MM（月合并行）
  summary     TEXT    NOT NULL,          -- 剧情线摘要（3~5 行，带情绪标记）
  source_seq  TEXT    NOT NULL,
  created_at  INTEGER NOT NULL,
  merged_at   INTEGER                    -- 已被 C 层合并的时间戳（原文不删）
);

CREATE TABLE IF NOT EXISTS entities (
  id    INTEGER PRIMARY KEY AUTOINCREMENT,
  name  TEXT    NOT NULL UNIQUE,
  type  TEXT    NOT NULL DEFAULT 'topic'  -- person | project | place | topic
);

CREATE TABLE IF NOT EXISTS links (
  memory_id  INTEGER NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
  entity_id  INTEGER NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
  PRIMARY KEY (memory_id, entity_id)
);

CREATE TABLE IF NOT EXISTS extract_cache (
  chunk_hash   TEXT    PRIMARY KEY,
  card_count   INTEGER NOT NULL DEFAULT 0,
  extracted_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS appraisals (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  target_type TEXT    NOT NULL,             -- memory | episode
  target_id   INTEGER NOT NULL,
  text        TEXT    NOT NULL,             -- 当前解释（认知）
  history     TEXT    NOT NULL DEFAULT '[]',-- JSON [{t, text, evidence}] 版本痕迹
  updated_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS actions (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  day        TEXT NOT NULL,                 -- YYYY-MM-DD
  stimulus   TEXT NOT NULL,                 -- 刺激类
  response   TEXT NOT NULL,                 -- 反应类
  weight     REAL NOT NULL DEFAULT 1,       -- 情绪分量
  created_at INTEGER NOT NULL
);
`

const SCHEMA_INDEXES = `
CREATE INDEX IF NOT EXISTS idx_memories_kind     ON memories(kind);
CREATE INDEX IF NOT EXISTS idx_memories_strength ON memories(strength DESC);
CREATE INDEX IF NOT EXISTS idx_memories_archived ON memories(archived_at);
CREATE INDEX IF NOT EXISTS idx_memories_batch    ON memories(batch_id);
CREATE INDEX IF NOT EXISTS idx_links_entity      ON links(entity_id);
CREATE INDEX IF NOT EXISTS idx_episodes_day      ON episodes(day);
`

export const SCHEMA = SCHEMA_TABLES + SCHEMA_INDEXES

let _db = null

/** 打开（或创建）数据库；旧库自动迁移缺列（建表→补列→建索引） */
export function openDb(dbPath) {
  if (_db) return _db
  const dir = path.dirname(dbPath)
  if (dir && dir !== ':memory:' && dir !== '.') {
    try { mkdirSync(dir, { recursive: true }) } catch { /* ignore */ }
  }

  _db = new DatabaseSync(dbPath)
  _db.exec('PRAGMA journal_mode = WAL')
  _db.exec('PRAGMA foreign_keys = ON')
  _db.exec(SCHEMA_TABLES)
  migrate(_db)
  _db.exec(SCHEMA_INDEXES)
  return _db
}

/** v0.1 → v0.2 迁移：memories 缺列补列 */
function migrate(db) {
  const cols = db.prepare('PRAGMA table_info(memories)').all().map(c => c.name)
  if (!cols.includes('batch_id')) {
    db.exec('ALTER TABLE memories ADD COLUMN batch_id TEXT')
    logger.info('schema 迁移：memories 补 batch_id 列')
  }
  if (!cols.includes('recon_day')) {
    db.exec('ALTER TABLE memories ADD COLUMN recon_day TEXT')
    db.exec('ALTER TABLE memories ADD COLUMN recon_today REAL NOT NULL DEFAULT 0')
    logger.info('schema 迁移：memories 补 recon_day/recon_today 列')
  }
  const ecols = db.prepare('PRAGMA table_info(episodes)').all().map(c => c.name)
  if (ecols.length && !ecols.includes('merged_at')) {
    db.exec('ALTER TABLE episodes ADD COLUMN merged_at INTEGER')
    logger.info('schema 迁移：episodes 补 merged_at 列')
  }
}

export const initDb = openDb

function getDb() {
  if (!_db) throw new Error('数据库未打开，先调用 openDb()')
  return _db
}

/** 规范化文本 */
function normalize(text) {
  return String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
}

/** 计算 hash */
function computeHash(kind, text) {
  return createHash('sha1')
    .update(`${kind}:${normalize(text)}`)
    .digest('hex')
}

/**
 * 插入或更新卡片。
 * 相同 hash → 合并（更新 last_hit_at、hit_count，不新增行）。
 */
export function upsertMemory(card) {
  const db = getDb()
  const h = computeHash(card.kind, card.text)
  const now = card.created_at ?? Date.now()

  // 查重
  const existing = db.prepare('SELECT id, strength, hit_count FROM memories WHERE hash = ?').get(h)
  if (existing) {
    db.prepare(`
      UPDATE memories
      SET last_hit_at = ?, hit_count = hit_count + 1, strength = ?, score = ?
      WHERE id = ?
    `).run(now, card.strength ?? existing.strength, card.score ?? 0, existing.id)
    return existing.id
  }

  const stmt = db.prepare(`
    INSERT INTO memories (kind, text, source_seq, entities, score, strength, created_at, last_hit_at, needs_review, batch_id, hash)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)
  const result = stmt.run(
    card.kind,
    card.text,
    card.source_seq ?? 'unknown',
    JSON.stringify(card.entities ?? []),
    card.score ?? 0,
    card.strength ?? 1.0,
    now,
    now,
    card.needs_review ? 1 : 0,
    card.batch_id ?? null,
    h,
  )
  return result.lastInsertRowid
}

/** 按类型查询 */
export function getByKind(kind, limit = 50) {
  return getDb().prepare(`
    SELECT * FROM memories
    WHERE kind = ? AND archived_at IS NULL
    ORDER BY strength DESC
    LIMIT ?
  `).all(kind, limit).map(parse)
}

/** 按 ID 查询 */
export function getById(id) {
  const row = getDb().prepare('SELECT * FROM memories WHERE id = ?').get(id)
  return row ? parse(row) : null
}

/**
 * 全文搜索（简单 LIKE，实际检索交给 recall.mjs 的倒排索引）
 */
export function searchText(query, limit = 20) {
  const keyword = `%${query.replace(/\s+/g, '%')}%`
  return getDb().prepare(`
    SELECT * FROM memories
    WHERE archived_at IS NULL
      AND needs_review = 0
      AND (text LIKE ? OR entities LIKE ?)
    ORDER BY strength DESC
    LIMIT ?
  `).all(keyword, keyword, limit).map(parse)
}

/**
 * 提升强度（重巩固，带防刷上限）：
 *  - 每日累计上限 CONFIG.reconsolidation.perDay（recon_day/recon_today 记录）
 *  - 每会话上限由调用方经 opts.sessionRemaining 控制（index.js 每卡 ≤0.1）
 *  - 时间经 opts.nowMs 注入；缺省当前时间（工具路径）
 */
export function bumpStrength(id, delta = 0.1, opts = {}) {
  const db = getDb()
  const card = getById(id)
  if (!card) return
  const now = opts.nowMs ?? Date.now()
  const day = new Date(now).toISOString().slice(0, 10)
  const today = card.recon_day === day ? (card.recon_today ?? 0) : 0
  let add = Math.min(delta, CONFIG.reconsolidation.perDay - today)
  if (opts.sessionRemaining != null) add = Math.min(add, opts.sessionRemaining)
  if (add <= 0) return
  const newStrength = Math.min(CONFIG.reconsolidation.cap, (card.strength ?? 0.5) + add)
  db.prepare(`
    UPDATE memories SET strength = ?, last_hit_at = ?, hit_count = hit_count + 1, recon_day = ?, recon_today = ? WHERE id = ?
  `).run(newStrength, now, day, today + add, id)
}

/** 归档扫描：strength < 0.2 且 30 天未命中 → 归档（不物理删除）；返回归档数 */
export function sweepArchived(nowMs = Date.now()) {
  const rows = getDb().prepare('SELECT * FROM memories WHERE archived_at IS NULL').all().map(parse)
  let n = 0
  for (const c of rows) {
    if (shouldArchive(c, nowMs)) {
      archive(c.id)
      n++
    }
  }
  return n
}

/** 归档（不物理删除） */
export function archive(id) {
  getDb().prepare('UPDATE memories SET archived_at = ? WHERE id = ?').run(Date.now(), id)
}

/**
 * 删除：传数字按 id，传字符串按文本模糊匹配。
 * 级联：links 由外键 ON DELETE CASCADE 自动清理；随后清孤儿实体。
 */
export function forget(idOrQuery) {
  const db = getDb()
  if (typeof idOrQuery === 'number') {
    db.prepare('DELETE FROM memories WHERE id = ?').run(idOrQuery)
  } else {
    const kw = `%${String(idOrQuery).replace(/\s+/g, '%')}%`
    db.prepare('DELETE FROM memories WHERE text LIKE ?').run(kw)
  }
  pruneOrphanEntities()
}

/** 按批次回滚（M2 数据污染应对：抽查不通过整批删除） */
export function deleteBatch(batchId) {
  const db = getDb()
  const r = db.prepare('DELETE FROM memories WHERE batch_id = ?').run(batchId)
  pruneOrphanEntities()
  return Number(r.changes)
}

/** 清掉不再被任何 link 引用的实体 */
function pruneOrphanEntities() {
  getDb().prepare('DELETE FROM entities WHERE id NOT IN (SELECT DISTINCT entity_id FROM links)').run()
}

/** 实体字典：存在则返回 id，不存在则创建 */
export function ensureEntity(name, type = 'topic') {
  const db = getDb()
  const row = db.prepare('SELECT id FROM entities WHERE name = ?').get(name)
  if (row) return row.id
  return Number(db.prepare('INSERT INTO entities (name, type) VALUES (?, ?)').run(name, type).lastInsertRowid)
}

/** 建立卡片↔实体关联（重复调用无副作用） */
export function linkMemory(memoryId, entityId) {
  getDb().prepare('INSERT OR IGNORE INTO links (memory_id, entity_id) VALUES (?, ?)').run(memoryId, entityId)
}

/** 按名查实体（测试/调试用） */
export function getEntity(name) {
  return getDb().prepare('SELECT * FROM entities WHERE name = ?').get(name) ?? null
}

/** 剧情线：写入某天摘要 */
export function addEpisode(day, summary, sourceSeq) {
  return Number(getDb().prepare(`
    INSERT INTO episodes (day, summary, source_seq, created_at) VALUES (?, ?, ?, ?)
  `).run(day, summary, sourceSeq, Date.now()).lastInsertRowid)
}

/** 剧情线：取最近 n 天（仅日摘要行，月合并行不进注入） */
export function getRecentEpisodes(days = 3) {
  return getDb().prepare(`
    SELECT * FROM episodes
    WHERE day GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'
    ORDER BY day DESC LIMIT ?
  `).all(days)
}

/** 剧情线：该天已存在则返回 null（幂等） */
export function addEpisodeIfAbsent(day, summary, sourceSeq) {
  if (getEpisodeForDay(day)) return null
  return addEpisode(day, summary, sourceSeq)
}

/** 按天查剧情线 */
export function getEpisodeForDay(day) {
  return getDb().prepare('SELECT * FROM episodes WHERE day = ?').get(day) ?? null
}

/** 未合并的、早于 daysOld 天的日摘要（C 层合并候选） */
export function getUnmergedEpisodesBefore(daysOld, nowMs = Date.now()) {
  const cutoff = new Date(nowMs - daysOld * 86400000).toISOString().slice(0, 10)
  return getDb().prepare(`
    SELECT * FROM episodes
    WHERE merged_at IS NULL
      AND day GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'
      AND day <= ?
    ORDER BY day
  `).all(cutoff)
}

/** 标记日摘要已被 C 层合并（原文保留，只打标） */
export function markEpisodesMerged(ids, nowMs = Date.now()) {
  const stmt = getDb().prepare('UPDATE episodes SET merged_at = ? WHERE id = ?')
  for (const id of ids) stmt.run(nowMs, id)
}

/** M2 提炼缓存：块是否已提炼 */
export function isChunkExtracted(hash) {
  return !!getDb().prepare('SELECT 1 FROM extract_cache WHERE chunk_hash = ?').get(hash)
}

/** M2 提炼缓存：登记已提炼块 */
export function markChunkExtracted(hash, cardCount = 0) {
  getDb().prepare(`
    INSERT OR REPLACE INTO extract_cache (chunk_hash, card_count, extracted_at) VALUES (?, ?, ?)
  `).run(hash, cardCount, Date.now())
}

// ── M8b 认知层（appraisals）与重评 ──

/**
 * 写入/更新认知评价。红线：无证据不改评。
 * 更新时旧解释进 history，留版本痕迹。
 */
export function setAppraisal({ targetType, targetId, text, evidence, prevText }, nowMs = Date.now()) {
  if (!evidence || !String(evidence).trim()) throw new Error('重评被拒：无证据（无证据不改评）')
  const db = getDb()
  const row = db.prepare('SELECT * FROM appraisals WHERE target_type = ? AND target_id = ?').get(targetType, targetId)
  if (row) {
    const history = JSON.parse(row.history ?? '[]')
    history.push({ t: nowMs, text: row.text, evidence })
    db.prepare('UPDATE appraisals SET text = ?, history = ?, updated_at = ? WHERE id = ?')
      .run(text, JSON.stringify(history), nowMs, row.id)
    return row.id
  }
  return Number(db.prepare(`
    INSERT INTO appraisals (target_type, target_id, text, history, updated_at) VALUES (?, ?, ?, ?, ?)
  `).run(targetType, targetId, text, JSON.stringify([{ t: nowMs, text: prevText ?? text, evidence }]), nowMs).lastInsertRowid)
}

export function getAppraisal(targetType, targetId) {
  const row = getDb().prepare('SELECT * FROM appraisals WHERE target_type = ? AND target_id = ?').get(targetType, targetId)
  if (!row) return null
  return { ...row, history: JSON.parse(row.history ?? '[]') }
}

/**
 * 重评改写记忆卡（记忆再巩固）：旧文进 appraisal history，新文+新 hash 落库。
 * 红线：无证据拒绝；与既有卡撞文拒绝（防重复）。
 */
export function reappraiseMemory(cardId, { newText, evidence, appraisalText }, nowMs = Date.now()) {
  if (!evidence || !String(evidence).trim()) throw new Error('重评被拒：无证据（无证据不改评）')
  const card = getById(cardId)
  if (!card) throw new Error(`重评被拒：卡不存在 id=${cardId}`)
  const db = getDb()
  const h = computeHash(card.kind, newText)
  const dup = db.prepare('SELECT id FROM memories WHERE hash = ? AND id != ?').get(h, cardId)
  if (dup) throw new Error('重评被拒：与既有卡片同文')
  db.prepare('UPDATE memories SET text = ?, hash = ?, last_hit_at = ? WHERE id = ?').run(newText, h, nowMs, cardId)
  setAppraisal({ targetType: 'memory', targetId: cardId, text: appraisalText ?? newText, evidence, prevText: card.text }, nowMs)
  return getById(cardId)
}

// ── M9 行为日志（习性沉淀的数据源：论迹不论心） ──

export function recordAction({ day, stimulus, response, weight = 1 }, nowMs = Date.now()) {
  return Number(getDb().prepare(`
    INSERT INTO actions (day, stimulus, response, weight, created_at) VALUES (?, ?, ?, ?, ?)
  `).run(day, stimulus, response, weight, nowMs).lastInsertRowid)
}

export function getActions() {
  return getDb().prepare('SELECT * FROM actions ORDER BY day').all()
}

/** 获取所有未归档卡片（用于倒排索引构建） */
export function getAllActive() {
  return getDb().prepare(`
    SELECT * FROM memories
    WHERE archived_at IS NULL AND needs_review = 0
  `).all().map(parse)
}

/** 关闭数据库 */
export function closeDb() {
  if (_db) {
    _db.close()
    _db = null
  }
}

/** 解析行（entities JSON → 数组） */
function parse(row) {
  if (!row) return null
  let entities = []
  try { entities = JSON.parse(row.entities ?? '[]') } catch { /* keep empty */ }
  return { ...row, entities }
}

export { SCHEMA_TABLES, SCHEMA_INDEXES, computeHash, normalize }
