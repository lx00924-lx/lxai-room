// room 服务入口：本地 HTTP + SSE + 静态网页。
// 用法：node room/server.mjs [--config room/config.json]

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openStore } from './lib/store.mjs';
import { createAdapter } from './lib/adapters.mjs';
import { Room } from './lib/room.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function argValue(name, fallback) {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const configPath = path.resolve(ROOT, argValue('--config', 'room/config.json'));
const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
const dbPath = path.resolve(ROOT, config.dbPath || 'room/data/room.db');
const store = openStore(dbPath);
const ROOM_ID = 'main';

store.ensureRoom(ROOM_ID, config.roomName || '群聊', config.workspace || '');
const adapters = new Map();
for (const m of config.members || []) {
  const saved = store.upsertMember({
    id: m.id, roomId: ROOM_ID, name: m.name, harness: m.harness,
    roleCard: m.roleCard || '', config: m.config || {}, enabled: m.enabled !== false,
  });
  adapters.set(m.id, createAdapter(saved, store));
}

// 启动时补读一次各成员最近的 usage（DSH 从最近 assistant/message 事件里取）。
await Promise.all([...adapters.values()].map((a) => a.refreshUsage?.().catch(() => {}) ?? Promise.resolve()));

const room = new Room({ store, roomId: ROOM_ID, config, adapters });
const sseClients = new Set();

room.onEvent((ev) => {
  const line = `data: ${JSON.stringify(ev)}\n\n`;
  for (const res of sseClients) {
    try { res.write(line); } catch { sseClients.delete(res); }
  }
});

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
};

function json(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(data);
}

function readBody(req, limit = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
    const p = url.pathname;

    if (req.method === 'GET' && p === '/api/state') {
      json(res, 200, room.snapshot());
      return;
    }
    if (req.method === 'GET' && p === '/api/messages') {
      const afterSeq = Number(url.searchParams.get('afterSeq') || 0) || 0;
      const beforeSeq = Number(url.searchParams.get('beforeSeq') || 0) || 0;
      const sender = (url.searchParams.get('sender') || '').trim();
      const q = (url.searchParams.get('q') || '').trim();
      const limit = Number(url.searchParams.get('limit') || 100) || 100;
      const messages = store.searchMessages(ROOM_ID, { afterSeq, beforeSeq, sender, q, limit });
      json(res, 200, { ok: true, latestSeq: store.latestSeq(ROOM_ID), messages });
      return;
    }
    const messageSeqMatch = req.method === 'GET' && p.match(/^\/api\/messages\/(\d+)$/);
    if (messageSeqMatch) {
      const msg = store.getMessage(Number(messageSeqMatch[1]));
      if (!msg || msg.room_id !== ROOM_ID) { json(res, 404, { error: '消息不存在' }); return; }
      json(res, 200, { ok: true, message: msg });
      return;
    }
    if (req.method === 'GET' && p === '/api/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      });
      res.write(`data: ${JSON.stringify({ type: 'hello', payload: room.stateSnapshot() })}\n\n`);
      sseClients.add(res);
      const hb = setInterval(() => { try { res.write(': ping\n\n'); } catch { /* ignore */ } }, 15000);
      req.on('close', () => { clearInterval(hb); sseClients.delete(res); });
      return;
    }
    if (req.method === 'POST' && p === '/api/messages') {
      const raw = await readBody(req);
      let body;
      try { body = JSON.parse(raw || '{}'); } catch { json(res, 400, { error: '无效 JSON' }); return; }
      const content = String(body.content || '').trim();
      if (!content) { json(res, 400, { error: '消息不能为空' }); return; }
      const msg = room.postUserMessage(content);
      json(res, 200, { ok: true, message: msg });
      return;
    }
    if (req.method === 'POST' && p === '/api/stop') {
      room.stop();
      json(res, 200, { ok: true, state: room.stateSnapshot() });
      return;
    }
    const newSessionMatch = req.method === 'POST' && p.match(/^\/api\/members\/([^/]+)\/new-session$/);
    if (newSessionMatch) {
      try {
        const member = await room.newSession(decodeURIComponent(newSessionMatch[1]));
        json(res, 200, { ok: true, member: { id: member.id, name: member.name, session_ref: member.session_ref } });
      } catch (err) {
        json(res, 400, { error: String(err?.message || err) });
      }
      return;
    }

    if (req.method === 'GET') {
      const rel = p === '/' ? '/index.html' : p;
      const publicDir = path.resolve(path.join(__dirname, 'public'));
      const file = path.resolve(publicDir, '.' + rel);
      if (file !== publicDir && !file.startsWith(publicDir + path.sep)) { json(res, 403, { error: 'forbidden' }); return; }
      if (fs.existsSync(file) && fs.statSync(file).isFile()) {
        res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
        fs.createReadStream(file).pipe(res);
        return;
      }
    }
    json(res, 404, { error: 'not found' });
  } catch (err) {
    console.error('[room/server] 请求出错:', err);
    try { json(res, 500, { error: String(err?.message || err) }); } catch { /* ignore */ }
  }
});

server.listen(Number(config.port) || 3210, config.host || '127.0.0.1', () => {
  console.log(`[room] 服务已启动: http://${config.host || '127.0.0.1'}:${Number(config.port) || 3210}`);
  console.log(`[room] 配置: ${configPath}`);
  console.log(`[room] 数据库: ${dbPath}`);
});

function shutdown() {
  for (const res of sseClients) { try { res.end(); } catch { /* ignore */ } }
  server.close(() => { store.close(); process.exit(0); });
  setTimeout(() => process.exit(0), 1500).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
