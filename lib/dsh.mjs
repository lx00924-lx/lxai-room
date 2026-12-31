// DSH 0.3 的 HTTP unary Remote RPC 客户端（Node 版，复用桥接验证过的签名方式）。
// 不依赖 lxai_bridge.py；只做 room 需要的几件事：建会话、发消息、读状态/事件、取消。

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DSH_COOKIE_PREFIX = 'dsh-auth-';
const DSH_COOKIE_PAYLOAD_VERSION = 1;
const DSH_COOKIE_TTL_SECONDS = 30 * 24 * 3600;
const DSH_AUTH_RECORD_KEY = 'client-connection/browser-session';

export function dshHome() {
  const env = (process.env.DSH_HOME || '').trim();
  if (env && fs.existsSync(env)) return env;
  return path.join(os.homedir(), '.dsh');
}

function b64url(buf) {
  return Buffer.from(buf).toString('base64url');
}

function readBrowserSecret() {
  const file = path.join(dshHome(), '.credentials.yaml');
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return null; }
  let inRecords = false;
  let inRecord = false;
  let indentRecord = null;
  let secretText = null;
  for (const raw of text.split(/\r?\n/)) {
    if (!raw.trim() || raw.trimStart().startsWith('#')) continue;
    const indent = raw.length - raw.trimStart().length;
    const stripped = raw.trim();
    if (indent === 0) {
      inRecords = stripped.startsWith('records:');
      inRecord = false;
      indentRecord = null;
      continue;
    }
    if (!inRecords) continue;
    if (indentRecord === null || indent <= indentRecord) {
      if (stripped.endsWith(':')) {
        const name = stripped.slice(0, -1).trim().replace(/^['"]|['"]$/g, '');
        inRecord = name === DSH_AUTH_RECORD_KEY;
        indentRecord = indent;
        continue;
      }
    }
    if (inRecord && stripped.startsWith('secret:')) {
      secretText = stripped.slice('secret:'.length).trim().replace(/^['"]|['"]$/g, '');
      break;
    }
  }
  if (!secretText) return null;
  try {
    const raw = Buffer.from(secretText, 'base64url');
    return raw.length === 32 ? raw : null;
  } catch { return null; }
}

function cookieHeaderFor(url) {
  const secret = readBrowserSecret();
  if (!secret) return null;
  let u;
  try { u = new URL(url); } catch { return null; }
  const authority = u.port ? `${u.hostname}:${u.port}` : u.hostname;
  const now = Date.now();
  const payload = {
    version: DSH_COOKIE_PAYLOAD_VERSION,
    authority,
    issuedAt: now,
    expiresAt: now + DSH_COOKIE_TTL_SECONDS * 1000,
  };
  const body = b64url(Buffer.from(JSON.stringify(payload), 'utf8'));
  const signature = b64url(crypto.createHmac('sha256', secret).update(body, 'ascii').digest());
  const name = DSH_COOKIE_PREFIX + b64url(crypto.createHash('sha256').update(authority, 'utf8').digest());
  return `${name}=v${DSH_COOKIE_PAYLOAD_VERSION}.${body}.${signature}`;
}

function headersFor(url, extra = {}) {
  const headers = { 'Content-Type': 'application/json; charset=utf-8', Accept: 'application/json', ...extra };
  const cookie = cookieHeaderFor(url);
  if (cookie) headers.Cookie = cookie;
  return headers;
}

export async function dshRpc(baseUrl, method, args = {}, { timeoutMs = 10000 } = {}) {
  const base = String(baseUrl || 'http://127.0.0.1:3080').replace(/\/+$/, '');
  const url = `${base}/api/${method}`;
  const rpcId = `rpc_${method.replace(/\//g, '_')}_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  const envelope = { type: 'client-request', rpcId, method, payload: { args } };
  let resp;
  try {
    resp = await fetch(url, {
      method: 'POST',
      headers: headersFor(url),
      body: JSON.stringify(envelope),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw new Error(`本地宿主无法连接（${err?.message || err}）`);
  }
  const raw = await resp.text();
  let data;
  try { data = JSON.parse(raw); } catch { throw new Error(`宿主返回非 JSON（HTTP ${resp.status}）: ${raw.slice(0, 200)}`); }
  const result = data?.result;
  if (result && result.ok === true) return result.value;
  const err = result?.error;
  if (err) {
    const code = String(err.code || '').trim();
    const msg = String(err.message || '').trim();
    const detail = [code, msg].filter(Boolean).join(': ');
    throw new Error(detail || `宿主返回错误（HTTP ${resp.status}）`);
  }
  if (resp.status !== 200) throw new Error(`宿主返回 HTTP ${resp.status}: ${raw.slice(0, 200)}`);
  throw new Error('宿主返回格式异常');
}

export async function createDshSession(baseUrl, { workspacePath = '', title = '', timeoutMs = 10000 } = {}) {
  let workspaceId = '';
  const ws = String(workspacePath || '').trim();
  if (ws) {
    const val = await dshRpc(baseUrl, 'workspace/create', { request: { path: ws } }, { timeoutMs });
    workspaceId = String(val?.workspace?.workspaceId || '').trim();
    if (!workspaceId) throw new Error(`无法解析工作区「${ws}」`);
  }
  const request = workspaceId ? { workspaceId } : {};
  const created = await dshRpc(baseUrl, 'session/create', { request }, { timeoutMs });
  const sessionId = String(created?.sessionId || '').trim();
  if (!sessionId) throw new Error('session/create 未返回 sessionId');
  if (title) {
    try {
      await dshRpc(baseUrl, 'session/rename', { request: { sessionId, title: String(title).slice(0, 200) } }, { timeoutMs });
    } catch (err) {
      // 改名失败不影响会话本身；room 里仍用自己的名字。
      console.warn('[room/dsh] session/rename 失败:', err?.message || err);
    }
  }
  return sessionId;
}

export async function dshPrompt(baseUrl, sessionId, text, { mode = 'queue', timeoutMs = 20000 } = {}) {
  const request = {
    requestId: crypto.randomUUID(),
    sessionId,
    mode: mode === 'steer' ? 'steer' : 'queue',
    content: [{ type: 'text', text: String(text || '') }],
  };
  return dshRpc(baseUrl, 'session/prompt', { request }, { timeoutMs });
}

export async function dshState(baseUrl, sessionId, { timeoutMs = 8000 } = {}) {
  const val = await dshRpc(baseUrl, 'session/state', { request: { sessionId } }, { timeoutMs });
  return {
    sessionId,
    running: Boolean(val?.running),
    active: Boolean(val?.active),
    cursor: val?.cursor,
    queue: Array.isArray(val?.queue) ? val.queue : [],
    pendingInput: Array.isArray(val?.pendingInput) ? val.pendingInput : [],
  };
}

export async function dshEvents(baseUrl, sessionId, { maxMessages = 200, timeoutMs = 25000 } = {}) {
  const val = await dshRpc(baseUrl, 'session/events', { request: { address: { kind: 'session', sessionId }, maxMessages } }, { timeoutMs });
  return Array.isArray(val?.records) ? val.records : [];
}

export function recordsToEvents(records) {
  const out = [];
  for (const r of records || []) {
    if (r && r.type === 'event' && r.event) out.push(r.event);
  }
  return out;
}

export function textOfContent(content) {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string' && block.text.trim()) parts.push(block.text.trim());
  }
  return parts.join('\n\n').trim();
}

export async function dshMaxSeq(baseUrl, sessionId) {
  // 不能只取 1 条：末尾可能不是带 seq 的 event，或者会话刚创建/压缩后有非 event 记录。
  const records = await dshEvents(baseUrl, sessionId, { maxMessages: 30, timeoutMs: 25000 });
  const events = recordsToEvents(records);
  let max = 0;
  for (const ev of events) if (Number.isInteger(ev?.seq)) max = Math.max(max, ev.seq);
  return max;
}

export async function dshCancel(baseUrl, sessionId, { timeoutMs = 10000 } = {}) {
  return dshRpc(baseUrl, 'session/cancel', { request: { sessionId } }, { timeoutMs });
}

// 读取 ~/.dsh/.credentials.yaml 里 refs 段的模型 key（与 DSH 自身使用的一致）。
export function readDshRef(name) {
  if (!name) return '';
  const file = path.join(dshHome(), '.credentials.yaml');
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return ''; }
  let inRefs = false;
  for (const raw of text.split(/\r?\n/)) {
    if (!raw.trim() || raw.trimStart().startsWith('#')) continue;
    const indent = raw.length - raw.trimStart().length;
    const stripped = raw.trim();
    if (indent === 0) {
      inRefs = stripped === 'refs:';
      continue;
    }
    if (!inRefs) continue;
    const m = stripped.match(/^([A-Za-z0-9_]+):\s*(.*)$/);
    if (m && m[1] === name) return m[2].trim().replace(/^['"]|['"]$/g, '');
  }
  return '';
}

// 房间专用的 DSH 会话 id 记到 ~/.dsh/room-sessions.json；
// dsh-persona-memory 插件写回前会读这份名单，命中则跳过 memory.db 写回。
export function rememberRoomSession(sessionId) {
  if (!sessionId) return;
  const file = path.join(dshHome(), 'room-sessions.json');
  let arr = [];
  try { arr = JSON.parse(fs.readFileSync(file, 'utf8')); if (!Array.isArray(arr)) arr = []; } catch { arr = []; }
  if (!arr.includes(sessionId)) {
    arr.push(sessionId);
    try { fs.writeFileSync(file, JSON.stringify(arr, null, 2), 'utf8'); } catch (err) { console.warn('[room/dsh] 写 room-sessions.json 失败:', err?.message || err); }
  }
}
