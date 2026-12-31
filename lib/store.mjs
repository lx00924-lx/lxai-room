// room 服务自己的 SQLite 存储。独立于 lxai-memory 的 memory.db。
// 设计：消息 append-only，seq 自增；每个成员两个游标 gate_seq / agent_seq。

import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS rooms (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  workspace TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  settings_json TEXT NOT NULL DEFAULT '{}'
);

CREATE TABLE IF NOT EXISTS messages (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  room_id TEXT NOT NULL,
  sender_id TEXT NOT NULL,
  sender_name TEXT NOT NULL,
  sender_kind TEXT NOT NULL,
  harness TEXT NOT NULL DEFAULT '',
  content TEXT NOT NULL,
  mentions_json TEXT NOT NULL DEFAULT '[]',
  reply_to INTEGER,
  created_at TEXT NOT NULL,
  meta_json TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_messages_room_seq ON messages(room_id, seq);

CREATE TABLE IF NOT EXISTS members (
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL,
  name TEXT NOT NULL,
  harness TEXT NOT NULL,
  role_card TEXT NOT NULL DEFAULT '',
  config_json TEXT NOT NULL DEFAULT '{}',
  gate_seq INTEGER NOT NULL DEFAULT 0,
  agent_seq INTEGER NOT NULL DEFAULT 0,
  enabled INTEGER NOT NULL DEFAULT 1,
  session_ref TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS gate_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  room_id TEXT NOT NULL,
  trigger_seq INTEGER,
  member_id TEXT NOT NULL,
  action TEXT NOT NULL DEFAULT '',
  urgency INTEGER,
  point TEXT NOT NULL DEFAULT '',
  raw TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_gate_log_room ON gate_log(room_id, id);

CREATE TABLE IF NOT EXISTS room_kv (
  room_id TEXT NOT NULL,
  key TEXT NOT NULL,
  value TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (room_id, key)
);
`;

const nowIso = () => new Date().toISOString();

export class Store {
  constructor(dbPath) {
    mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec(SCHEMA);
  }

  close() {
    this.db.close();
  }

  ensureRoom(id, name, workspace) {
    const row = this.db.prepare('SELECT * FROM rooms WHERE id = ?').get(id);
    if (row) return row;
    this.db.prepare('INSERT INTO rooms (id, name, workspace, created_at) VALUES (?, ?, ?, ?)')
      .run(id, name, workspace || '', nowIso());
    return this.db.prepare('SELECT * FROM rooms WHERE id = ?').get(id);
  }

  getRoom(id) {
    return this.db.prepare('SELECT * FROM rooms WHERE id = ?').get(id);
  }

  upsertMember(member) {
    const now = nowIso();
    const existing = this.db.prepare('SELECT * FROM members WHERE id = ?').get(member.id);
    const configJson = JSON.stringify(member.config || {});
    if (existing) {
      this.db.prepare(`UPDATE members SET room_id=?, name=?, harness=?, role_card=?, config_json=?, enabled=?, updated_at=? WHERE id=?`)
        .run(member.roomId, member.name, member.harness, member.roleCard || '', configJson, member.enabled === false ? 0 : 1, now, member.id);
    } else {
      this.db.prepare(`INSERT INTO members (id, room_id, name, harness, role_card, config_json, gate_seq, agent_seq, enabled, session_ref, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, 0, 0, ?, '', ?, ?)`)
        .run(member.id, member.roomId, member.name, member.harness, member.roleCard || '', configJson, member.enabled === false ? 0 : 1, now, now);
    }
    return this.getMember(member.id);
  }

  getMember(id) {
    const row = this.db.prepare('SELECT * FROM members WHERE id = ?').get(id);
    return row ? this.hydrateMember(row) : null;
  }

  listMembers(roomId) {
    return this.db.prepare('SELECT * FROM members WHERE room_id = ? ORDER BY rowid ASC').all(roomId).map((r) => this.hydrateMember(r));
  }

  hydrateMember(row) {
    let config = {};
    try { config = JSON.parse(row.config_json || '{}'); } catch { /* 保留空配置 */ }
    return { ...row, enabled: row.enabled !== 0, config };
  }

  updateMemberSession(id, sessionRef) {
    this.db.prepare('UPDATE members SET session_ref=?, updated_at=? WHERE id=?').run(String(sessionRef || ''), nowIso(), id);
  }

  updateMemberCursors(id, { gateSeq, agentSeq } = {}) {
    const cur = this.getMember(id);
    if (!cur) return;
    const g = gateSeq === undefined ? cur.gate_seq : gateSeq;
    const a = agentSeq === undefined ? cur.agent_seq : agentSeq;
    this.db.prepare('UPDATE members SET gate_seq=?, agent_seq=?, updated_at=? WHERE id=?').run(g, a, nowIso(), id);
  }

  appendMessage(roomId, msg) {
    const created = msg.createdAt || nowIso();
    const res = this.db.prepare(`INSERT INTO messages (room_id, sender_id, sender_name, sender_kind, harness, content, mentions_json, reply_to, created_at, meta_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(roomId, msg.senderId, msg.senderName, msg.senderKind, msg.harness || '', msg.content, JSON.stringify(msg.mentions || []), msg.replyTo ?? null, created, JSON.stringify(msg.meta || {}));
    return this.getMessage(Number(res.lastInsertRowid));
  }

  getMessage(seq) {
    const row = this.db.prepare('SELECT * FROM messages WHERE seq = ?').get(seq);
    return row ? this.hydrateMessage(row) : null;
  }

  hydrateMessage(row) {
    let mentions = [];
    let meta = {};
    try { mentions = JSON.parse(row.mentions_json || '[]'); } catch { /* ignore */ }
    try { meta = JSON.parse(row.meta_json || '{}'); } catch { /* ignore */ }
    return { ...row, mentions, meta };
  }

  latestSeq(roomId) {
    const row = this.db.prepare('SELECT MAX(seq) AS seq FROM messages WHERE room_id = ?').get(roomId);
    return Number(row?.seq || 0);
  }

  listMessages(roomId, { afterSeq = 0, limit = 500 } = {}) {
    return this.db.prepare('SELECT * FROM messages WHERE room_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?')
      .all(roomId, afterSeq, limit).map((r) => this.hydrateMessage(r));
  }

  recentMessages(roomId, limit = 200) {
    const rows = this.db.prepare('SELECT * FROM messages WHERE room_id = ? ORDER BY seq DESC LIMIT ?').all(roomId, limit);
    return rows.reverse().map((r) => this.hydrateMessage(r));
  }

  /**
   * 查群聊原文：按 seq 区间 / 发言人 / 关键词过滤。
   * 早期用 LIKE 足够（几万条以内都很快）；等真的聊出几千条再加 FTS5 索引。
   */
  searchMessages(roomId, { afterSeq = 0, beforeSeq = 0, sender = '', q = '', limit = 100 } = {}) {
    const where = ['room_id = ?'];
    const params = [roomId];
    if (afterSeq > 0) { where.push('seq > ?'); params.push(afterSeq); }
    if (beforeSeq > 0) { where.push('seq < ?'); params.push(beforeSeq); }
    if (sender) { where.push('(sender_id = ? OR sender_name = ?)'); params.push(sender, sender); }
    if (q) {
      // SQLite LIKE 里 % 和 _ 是通配符：按字面搜 100% / gate_seq 时要转义。
      const escaped = String(q).replace(/[\\%_]/g, '\\$&');
      where.push("(content LIKE ? ESCAPE '\\' OR sender_name LIKE ? ESCAPE '\\')");
      params.push(`%${escaped}%`, `%${escaped}%`);
    }
    const lim = Math.max(1, Math.min(500, Number(limit) || 100));
    const rows = this.db.prepare(`SELECT * FROM messages WHERE ${where.join(' AND ')} ORDER BY seq ASC LIMIT ?`)
      .all(...params, lim);
    return rows.map((r) => this.hydrateMessage(r));
  }

  addGateLog(roomId, entry) {
    const res = this.db.prepare('INSERT INTO gate_log (room_id, trigger_seq, member_id, action, urgency, point, raw, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(roomId, entry.triggerSeq ?? null, entry.memberId, entry.action || '', entry.urgency ?? null, entry.point || '', entry.raw || '', nowIso());
    return Number(res.lastInsertRowid);
  }

  recentGateLog(roomId, limit = 100) {
    const rows = this.db.prepare('SELECT * FROM gate_log WHERE room_id = ? ORDER BY id DESC LIMIT ?').all(roomId, limit);
    return rows.reverse();
  }
}

export function openStore(dbPath) {
  return new Store(dbPath);
}
