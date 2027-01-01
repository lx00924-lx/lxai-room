// 成员适配器：每个成员 = 一个适配器 + 它自己的原生会话。
// DSH 成员用普通专用 DSH 会话（不是子代理，避免每轮 settlement 通知刷主会话）。
// Pi 成员用 pi CLI 的 --print --mode json + 持久会话；mock 适配器只用于本地自测。

import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDshSession, dshPrompt, dshState, dshEvents, recordsToEvents, textOfContent, dshMaxSeq, dshCancel, rememberRoomSession } from './dsh.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOM_DIR = path.resolve(__dirname, '..');
const DEFAULT_PI_SESSION_DIR = path.join(ROOM_DIR, 'data', 'pi-sessions');

function defaultWorkspaceFor(member) {
  return path.join(ROOM_DIR, 'data', 'workspaces', String(member.id || 'member'));
}

function killTree(child) {
  if (!child || child.exitCode !== null) return;
  try {
    if (process.platform === 'win32' && child.pid) {
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    } else {
      child.kill('SIGTERM');
    }
  } catch {
    try { child.kill(); } catch { /* ignore */ }
  }
}

export class MockAdapter {
  constructor(member, store) {
    this.member = member;
    this.store = store;
  }

  async send(member, _prompt) {
    const reply = String(member.config?.reply || '');
    await sleep(50);
    return reply;
  }

  getUsage() { return null; }
  async newSession() { return ''; }
  async cancel() {}
}

export class DshAdapter {
  constructor(member, store) {
    this.member = member;
    this.store = store;
    this.lastUsage = null;
  }

  get cfg() {
    return this.member.config || {};
  }

  getUsage() {
    if (!this.lastUsage) return null;
    const cw = Number(this.cfg.contextWindow) || 0;
    return { ...this.lastUsage, contextWindow: cw || null };
  }

  recordUsage(raw) {
    if (!raw || typeof raw !== 'object') return;
    const input = Number(raw.inputTokens ?? raw.input ?? 0) || 0;
    const output = Number(raw.outputTokens ?? raw.output ?? 0) || 0;
    const cacheRead = Number(raw.cacheReadTokens ?? raw.cacheRead ?? 0) || 0;
    const cacheWrite = Number(raw.cacheWriteTokens ?? raw.cacheWrite ?? 0) || 0;
    const total = Number(raw.totalTokens ?? 0) || (input + output + cacheRead + cacheWrite);
    if (!total) return;
    this.lastUsage = {
      inputTokens: input,
      outputTokens: output,
      cacheReadTokens: cacheRead,
      totalTokens: total,
    };
  }

  async refreshUsage() {
    const fresh = this.store.getMember(this.member.id);
    const sid = String(fresh?.session_ref || this.cfg.sessionId || '').trim();
    if (!sid) return;
    const baseUrl = this.cfg.baseUrl || 'http://127.0.0.1:3080';
    try {
      const records = await dshEvents(baseUrl, sid, { maxMessages: 30 });
      const events = recordsToEvents(records);
      for (const ev of events) {
        if (ev.type === 'assistant/message') this.recordUsage(ev.data?.usage);
      }
    } catch { /* usage 只是展示信息，读不到不影响聊天 */ }
  }

  async ensureSession(member) {
    const fresh = this.store.getMember(member.id);
    let sid = String(fresh?.session_ref || this.cfg.sessionId || '').trim();
    if (sid) {
      rememberRoomSession(sid);
      if (fresh && !fresh.session_ref) this.store.updateMemberSession(member.id, sid);
      return sid;
    }
    const baseUrl = this.cfg.baseUrl || 'http://127.0.0.1:3080';
    sid = await createDshSession(baseUrl, {
      workspacePath: this.cfg.workspacePath || '',
      title: this.cfg.title || `群聊 · ${member.name}`,
      timeoutMs: 10000,
    });
    rememberRoomSession(sid);
    this.store.updateMemberSession(member.id, sid);
    console.log(`[room/dsh] 已创建群聊专用 DSH 会话: ${sid}`);
    return sid;
  }

  async waitIdle(baseUrl, sid, timeoutMs = 30000) {
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
      const st = await dshState(baseUrl, sid);
      if (!st.running) return;
      await sleep(400);
    }
    throw new Error('DSH 会话一直忙，等待空闲超时');
  }

  async send(member, prompt) {
    const baseUrl = this.cfg.baseUrl || 'http://127.0.0.1:3080';
    const sid = await this.ensureSession(member);
    const timeoutMs = Number(this.cfg.timeoutMs) || 180000;
    await this.waitIdle(baseUrl, sid);
    const baseline = await dshMaxSeq(baseUrl, sid);

    let lastErr = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await dshPrompt(baseUrl, sid, prompt, { timeoutMs: 20000 });
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
        if (String(err?.message || err).includes('agent-busy')) {
          await sleep(1200);
          continue;
        }
        throw err;
      }
    }
    if (lastErr) throw lastErr;

    const started = Date.now();
    let sawRunning = false;
    let idleSince = null;
    while (Date.now() - started < timeoutMs) {
      const st = await dshState(baseUrl, sid).catch(() => null);
      if (st?.running) {
        sawRunning = true;
        idleSince = null;
      }
      if (st && !st.running) {
        const records = await dshEvents(baseUrl, sid, { maxMessages: 300 }).catch(() => []);
        const events = recordsToEvents(records);
        let reply = '';
        for (const ev of events) {
          if (!Number.isInteger(ev?.seq) || ev.seq <= baseline) continue;
          if (ev.type !== 'assistant/message') continue;
          const msg = ev.data?.message;
          if (!msg || msg.role !== 'assistant') continue;
          const text = textOfContent(msg.content).trim();
          if (text) reply = text;
          this.recordUsage(ev.data?.usage);
        }
        if (reply) return reply;
        if (idleSince === null) idleSince = Date.now();
        // 本轮跑完但没拿到正文：短暂等事件落盘后直接报错，别空等到 180 秒超时。
        const idleMs = Date.now() - idleSince;
        if ((sawRunning && idleMs >= 2500) || (!sawRunning && Date.now() - started >= 8000)) {
          throw new Error('DSH 本轮没有返回正文（可能模型出错或未开始）');
        }
      }
      await sleep(400);
    }
    throw new Error('等待 DSH 群聊会话回复超时');
  }

  async cancel(member) {
    const fresh = this.store.getMember(member.id);
    const sid = String(fresh?.session_ref || '').trim();
    if (!sid) return;
    const baseUrl = this.cfg.baseUrl || 'http://127.0.0.1:3080';
    await dshCancel(baseUrl, sid).catch(() => {});
  }

  async newSession(member) {
    const baseUrl = this.cfg.baseUrl || 'http://127.0.0.1:3080';
    const sid = await createDshSession(baseUrl, {
      workspacePath: this.cfg.workspacePath || '',
      title: this.cfg.title || `群聊 · ${member.name}`,
      timeoutMs: 10000,
    });
    rememberRoomSession(sid);
    this.store.updateMemberSession(member.id, sid);
    this.lastUsage = null;
    return sid;
  }
}

function resolvePiCli(cfg) {
  const explicit = String(cfg.cliPath || process.env.PI_CLI_PATH || '').trim();
  if (explicit && fs.existsSync(explicit)) return explicit;
  const exeDir = path.dirname(process.execPath);
  const candidates = [
    path.join(exeDir, 'node_modules', '@earendil-works', 'pi-coding-agent', 'dist', 'bundle', 'cli.js'),
    process.env.APPDATA ? path.join(process.env.APPDATA, 'npm', 'node_modules', '@earendil-works', 'pi-coding-agent', 'dist', 'bundle', 'cli.js') : '',
  ].filter(Boolean);
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  try {
    const cmd = process.platform === 'win32' ? 'where.exe' : 'which';
    const res = spawnSync(cmd, ['pi'], { encoding: 'utf8', windowsHide: true });
    for (const line of String(res.stdout || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean)) {
      if (line.toLowerCase().endsWith('.js') && fs.existsSync(line)) return line;
      const dir = path.dirname(line);
      const c = path.join(dir, 'node_modules', '@earendil-works', 'pi-coding-agent', 'dist', 'bundle', 'cli.js');
      if (fs.existsSync(c)) return c;
    }
  } catch { /* fallthrough */ }
  throw new Error('找不到 Pi CLI：请安装 pi 或在成员 config.cliPath 指定 cli.js 路径');
}

function parsePiJsonl(stdout) {
  let finalText = '';
  let stopReason = '';
  let errorMessage = '';
  let usage = null;
  for (const rawLine of String(stdout || '').split('\n')) {
    const line = rawLine.replace(/\r$/, '').trim();
    if (!line) continue;
    let rec;
    try { rec = JSON.parse(line); } catch { continue; }
    if (rec?.type === 'message_end' && rec.message?.role === 'assistant') {
      const content = rec.message.content;
      let text = '';
      if (typeof content === 'string') text = content;
      else if (Array.isArray(content)) {
        text = content
          .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
          .map((b) => b.text)
          .join('');
      }
      if (text.trim()) finalText = text.trim();
      if (rec.message.stopReason) stopReason = String(rec.message.stopReason);
      if (rec.message.errorMessage) errorMessage = String(rec.message.errorMessage);
      if (rec.message.usage) usage = rec.message.usage;
    }
    if (rec?.type === 'message_update' && rec.usage) usage = rec.usage;
    if (rec?.type === 'agent_settled' && rec.aborted) stopReason = stopReason || 'aborted';
  }
  return { finalText, stopReason, errorMessage, usage };
}

export class PiAdapter {
  constructor(member, store) {
    this.member = member;
    this.store = store;
    this.activeChild = null;
    this.lastUsage = null;
  }

  get cfg() {
    return this.member.config || {};
  }

  getUsage() {
    if (!this.lastUsage) return null;
    const cw = Number(this.cfg.contextWindow) || 0;
    return { ...this.lastUsage, contextWindow: cw || null };
  }

  ensureSession(member) {
    const fresh = this.store.getMember(member.id);
    let sid = String(fresh?.session_ref || '').trim();
    if (!sid) {
      sid = `pi-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
      this.store.updateMemberSession(member.id, sid);
    }
    return sid;
  }

  async newSession(member) {
    const sid = `pi-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
    this.store.updateMemberSession(member.id, sid);
    this.lastUsage = null;
    return sid;
  }

  buildArgs(member, sessionId, prompt) {
    const cfg = this.cfg;
    const cli = resolvePiCli(cfg);
    const sessionDir = path.resolve(ROOM_DIR, String(cfg.sessionDir || DEFAULT_PI_SESSION_DIR));
    fs.mkdirSync(sessionDir, { recursive: true });
    const roleCard = String(member.role_card || '').trim();
    const tools = String(cfg.tools || '').trim();
    const args = [
      cli, '--print', '--mode', 'json',
      '--session-dir', sessionDir,
      '--session-id', sessionId,
      '--name', String(member.name || member.id).slice(0, 80),
      '--no-context-files', '--no-skills', '--no-prompt-templates', '--no-extensions', '--no-mcp',
    ];
    if (tools) {
      // 有工具时保留 Pi 默认 agent 提示词，只追加群成员角色卡。
      args.push('--tools', tools, '--append-system-prompt', roleCard || `你是群成员 ${member.name}。`);
    } else {
      // 纯聊天：用角色卡替换默认 coding assistant 提示词，省 token。
      args.push('--no-tools', '--system-prompt', roleCard || `你是群成员 ${member.name}，请用中文简短发言。`);
    }
    if (cfg.provider) args.push('--provider', String(cfg.provider));
    if (cfg.model) args.push('--model', String(cfg.model));
    if (cfg.thinking) args.push('--thinking', String(cfg.thinking));
    if (Array.isArray(cfg.extraArgs)) args.push(...cfg.extraArgs.map(String));
    args.push('--', String(prompt || ''));
    return args;
  }

  async send(member, prompt) {
    const sid = this.ensureSession(member);
    const cfg = this.cfg;
    const args = this.buildArgs(member, sid, prompt);
    const cwd = cfg.cwd ? path.resolve(ROOM_DIR, String(cfg.cwd)) : defaultWorkspaceFor(member);
    fs.mkdirSync(cwd, { recursive: true });
    const timeoutMs = Number(cfg.timeoutMs) || 180000;
    return await new Promise((resolve, reject) => {
      let settled = false;
      let stdout = '';
      let stderr = '';
      let timer = null;
      const child = spawn(process.execPath, args, {
        cwd,
        windowsHide: true,
        env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      this.activeChild = child;
      const finish = (err, value) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (this.activeChild === child) this.activeChild = null;
        if (err) reject(err); else resolve(value);
      };
      timer = setTimeout(() => {
        killTree(child);
        finish(new Error(`Pi 成员 ${member.id} 回复超时（${timeoutMs}ms）`));
      }, timeoutMs);
      child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
      child.stderr.on('data', (chunk) => {
        stderr += chunk.toString('utf8');
        if (stderr.length > 8000) stderr = stderr.slice(-8000);
      });
      child.on('error', (err) => finish(new Error(`启动 Pi 失败: ${err?.message || err}`)));
      child.on('close', (code, signal) => {
        const parsed = parsePiJsonl(stdout);
        if (parsed.usage) {
          const input = Number(parsed.usage.input ?? 0) || 0;
          const output = Number(parsed.usage.output ?? 0) || 0;
          const cacheRead = Number(parsed.usage.cacheRead ?? 0) || 0;
          const cacheWrite = Number(parsed.usage.cacheWrite ?? 0) || 0;
          const total = Number(parsed.usage.totalTokens ?? 0) || (input + output + cacheRead + cacheWrite);
          if (total) {
            this.lastUsage = { inputTokens: input, outputTokens: output, cacheReadTokens: cacheRead, totalTokens: total };
          }
        }
        if (code !== 0) {
          const detail = (parsed.errorMessage || stderr || '').replace(/\s+/g, ' ').trim().slice(0, 500);
          finish(new Error(`Pi 退出码 ${code}${signal ? ` (${signal})` : ''}${detail ? `：${detail}` : ''}`));
          return;
        }
        if (!parsed.finalText) {
          const detail = (parsed.errorMessage || stderr || '').replace(/\s+/g, ' ').trim().slice(0, 500);
          finish(new Error(`Pi 没有返回正文${parsed.stopReason ? `（stopReason=${parsed.stopReason}）` : ''}${detail ? `：${detail}` : ''}`));
          return;
        }
        finish(null, parsed.finalText);
      });
    });
  }

  async cancel() {
    const child = this.activeChild;
    if (child) killTree(child);
  }
}

function resolveWorkBuddyCli(cfg) {
  const explicit = String(cfg.cliPath || process.env.WORKBUDDY_CLI_PATH || '').trim();
  if (explicit && fs.existsSync(explicit)) return explicit;
  const exeDir = path.dirname(process.execPath);
  const candidates = [
    path.join(exeDir, 'node_modules', '@tencent-ai', 'codebuddy-code', 'bin', 'codebuddy'),
    process.env.APPDATA ? path.join(process.env.APPDATA, 'npm', 'node_modules', '@tencent-ai', 'codebuddy-code', 'bin', 'codebuddy') : '',
  ].filter(Boolean);
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  throw new Error('找不到 WorkBuddy/CodeBuddy CLI：请先全局安装 @tencent-ai/codebuddy-code，或在成员 config.cliPath 指定 bin/codebuddy 路径');
}

function parseWorkBuddyJson(stdout) {
  let records = null;
  const raw = String(stdout || '').trim();
  if (raw) {
    try { records = JSON.parse(raw); } catch { records = null; }
    if (!records) {
      // stdout 混入警告/提示时，尝试截取最外层 JSON 数组
      const start = raw.indexOf('[');
      const end = raw.lastIndexOf(']');
      if (start >= 0 && end > start) {
        try { records = JSON.parse(raw.slice(start, end + 1)); } catch { records = null; }
      }
    }
    if (!Array.isArray(records)) {
      // 兼容万一输出变成逐行 JSON 的情况
      const lines = raw.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      const parsed = [];
      for (const line of lines) {
        try { parsed.push(JSON.parse(line)); } catch { /* 非 JSON 行忽略 */ }
      }
      records = parsed;
    }
  }
  let result = null;
  if (Array.isArray(records)) {
    for (const rec of records) {
      if (rec && rec.type === 'result') result = rec;
    }
  } else if (records && typeof records === 'object' && records.type === 'result') {
    result = records;
  }
  return {
    finalText: result ? String(result.result ?? '').trim() : '',
    isError: !!result?.is_error,
    sessionId: result?.session_id ? String(result.session_id) : '',
    usage: result?.usage || null,
    errorMessage: result?.is_error ? String(result.result ?? '') : '',
    hasResult: !!result,
  };
}

export class WorkBuddyAdapter {
  constructor(member, store) {
    this.member = member;
    this.store = store;
    this.activeChild = null;
    this.lastUsage = null;
    this.freshSessions = new Set();
    this.cancelled = false;
  }

  get cfg() {
    return this.member.config || {};
  }

  getUsage() {
    if (!this.lastUsage) return null;
    const cw = Number(this.cfg.contextWindow) || 0;
    return { ...this.lastUsage, contextWindow: cw || null };
  }

  recordUsage(raw) {
    if (!raw || typeof raw !== 'object') return;
    const input = Number(raw.input_tokens ?? raw.inputTokens ?? raw.input ?? 0) || 0;
    const output = Number(raw.output_tokens ?? raw.outputTokens ?? raw.output ?? 0) || 0;
    const cacheRead = Number(raw.cache_read_input_tokens ?? raw.cacheReadTokens ?? raw.cacheRead ?? 0) || 0;
    // WorkBuddy/CodeBuddy 的 input_tokens 口径已含 cache_read_input_tokens，不能重复相加。
    const total = Number(raw.totalTokens ?? raw.total_tokens ?? 0) || (input + output);
    if (!total) return;
    this.lastUsage = { inputTokens: input, outputTokens: output, cacheReadTokens: cacheRead, totalTokens: total };
  }

  ensureSession(member) {
    const fresh = this.store.getMember(member.id);
    let sid = String(fresh?.session_ref || this.cfg.sessionId || '').trim();
    if (!sid) {
      sid = `wb-${crypto.randomUUID()}`;
      this.store.updateMemberSession(member.id, sid);
      this.freshSessions.add(sid);
    } else if (fresh && !fresh.session_ref) {
      this.store.updateMemberSession(member.id, sid);
    }
    return sid;
  }

  async newSession(member) {
    const sid = `wb-${crypto.randomUUID()}`;
    this.store.updateMemberSession(member.id, sid);
    this.lastUsage = null;
    this.freshSessions.add(sid);
    return sid;
  }

  buildArgs(member, sessionId, prompt, { resume }) {
    const cfg = this.cfg;
    const cli = resolveWorkBuddyCli(cfg);
    const roleCard = String(member.role_card || '').trim();
    const tools = String(cfg.tools || '').trim();
    const args = [cli, '--print', '--output-format', 'json'];
    if (resume) args.push('--resume', sessionId, '--resume-create-missing');
    else args.push('--session-id', sessionId);
    if (tools) {
      args.push('--tools', tools, '--append-system-prompt', roleCard || `你是群成员 ${member.name}。`);
    } else {
      args.push('--tools=', '--system-prompt', roleCard || `你是群成员 ${member.name}，请用中文简短发言。`);
    }
    if (cfg.model) args.push('--model', String(cfg.model));
    if (cfg.effort) args.push('--effort', String(cfg.effort));
    if (Array.isArray(cfg.extraArgs)) args.push(...cfg.extraArgs.map(String));
    args.push('--', String(prompt || ''));
    return args;
  }

  spawnOnce(member, prompt, sid, resume) {
    const cfg = this.cfg;
    const args = this.buildArgs(member, sid, prompt, { resume });
    const cwd = cfg.cwd ? path.resolve(ROOM_DIR, String(cfg.cwd)) : defaultWorkspaceFor(member);
    fs.mkdirSync(cwd, { recursive: true });
    const timeoutMs = Number(cfg.timeoutMs) || 180000;
    const env = { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0' };
    delete env.CODEBUDDY_FORCE_HEADLESS_BUNDLE;
    delete env.CODEBUDDY_FORCE_LITE_WB_BUNDLE;
    const productConfigRaw = String(cfg.productConfigPath || process.env.WORKBUDDY_PRODUCT_CONFIG || '').trim();
    if (productConfigRaw) {
      const productConfig = path.resolve(ROOM_DIR, productConfigRaw);
      if (!fs.existsSync(productConfig)) {
        throw new Error(`找不到 WorkBuddy productConfigPath：${productConfig}`);
      }
      env.ACC_PRODUCT_CONFIG_PATH = productConfig;
    }
    if (cfg.configDir) env.CODEBUDDY_CONFIG_DIR = path.resolve(ROOM_DIR, String(cfg.configDir));
    return new Promise((resolve, reject) => {
      let settled = false;
      let stdout = '';
      let stderr = '';
      let timer = null;
      const child = spawn(process.execPath, args, {
        cwd,
        windowsHide: true,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      this.activeChild = child;
      const finish = (err, value) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (this.activeChild === child) this.activeChild = null;
        if (err) reject(err); else resolve(value);
      };
      timer = setTimeout(() => {
        killTree(child);
        finish(new Error(`WorkBuddy 成员 ${member.id} 回复超时（${timeoutMs}ms）`));
      }, timeoutMs);
      child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
      child.stderr.on('data', (chunk) => {
        stderr += chunk.toString('utf8');
        if (stderr.length > 8000) stderr = stderr.slice(-8000);
      });
      child.on('error', (err) => finish(new Error(`启动 WorkBuddy 失败: ${err?.message || err}`)));
      child.on('close', (code, signal) => {
        const parsed = parseWorkBuddyJson(stdout);
        let rawDetail = parsed.errorMessage || stderr || '';
        if (!rawDetail && !parsed.hasResult && stdout.trim()) rawDetail = `stdout: ${stdout.trim().slice(0, 300)}`;
        rawDetail = rawDetail.replace(/\s+/g, ' ').trim();
        finish(null, { code, signal, parsed, detail: rawDetail.slice(0, 500), rawDetail });
      });
    });
  }

  async send(member, prompt) {
    this.cancelled = false;
    const sid = this.ensureSession(member);
    const fresh = this.freshSessions.has(sid);
    let out = await this.spawnOnce(member, prompt, sid, !fresh);
    if (this.cancelled) throw new Error('WorkBuddy 已取消');
    let parsed = out.parsed;
    const resumeMissing = !fresh && (out.code !== 0 || parsed.isError) && /session.*(not found|no such|不存在)|No conversation found|Cannot find session/i.test(`${out.rawDetail} ${parsed.finalText}`);
    if (resumeMissing) {
      // 会话文件可能被清掉：用同一个 id 重新起一个空会话，避免成员永久卡死。
      this.freshSessions.add(sid);
      if (this.cancelled) throw new Error('WorkBuddy 已取消');
      out = await this.spawnOnce(member, prompt, sid, false);
      if (this.cancelled) throw new Error('WorkBuddy 已取消');
      parsed = out.parsed;
    }
    if (out.code !== 0) {
      throw new Error(`WorkBuddy 退出码 ${out.code}${out.signal ? ` (${out.signal})` : ''}${out.detail ? `：${out.detail}` : ''}`);
    }
    if (parsed.isError || !parsed.finalText) {
      throw new Error(`WorkBuddy 没有返回正文${out.detail ? `：${out.detail}` : ''}`);
    }
    if (parsed.sessionId && parsed.sessionId !== sid) {
      // CLI 若改写了 session id，必须以它回报的为准，否则下一轮 resume 会找不到会话。
      this.store.updateMemberSession(member.id, parsed.sessionId);
      this.freshSessions.delete(sid);
      this.freshSessions.delete(parsed.sessionId);
    } else {
      this.freshSessions.delete(sid);
    }
    if (parsed.usage) this.recordUsage(parsed.usage);
    return parsed.finalText;
  }

  async cancel() {
    this.cancelled = true;
    const child = this.activeChild;
    if (child) killTree(child);
  }
}

function resolveOpenCodeCli(cfg) {
  const explicit = String(cfg.cliPath || process.env.OPENCODE_CLI_PATH || '').trim();
  if (explicit && fs.existsSync(explicit)) return explicit;
  const exeDir = path.dirname(process.execPath);
  const candidates = [
    path.join(exeDir, 'node_modules', '@opencode', 'cli', 'bin', 'opencode.exe'),
    process.env.APPDATA ? path.join(process.env.APPDATA, 'ai.opencode.desktop', 'cli', '2.3.0-x64', 'opencode-cli.exe') : '',
  ].filter(Boolean);
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  throw new Error('找不到 OpenCode CLI：请安装 @opencode/cli，或在成员 config.cliPath 指定 opencode.exe 路径');
}

export class OpenCodeAdapter {
  constructor(member, store) {
    this.member = member;
    this.store = store;
    this.lastUsage = null;
    this.activeSid = '';
    this.cancelled = false;
  }

  get cfg() {
    return this.member.config || {};
  }

  getUsage() {
    if (!this.lastUsage) return null;
    const cw = Number(this.cfg.contextWindow) || 0;
    return { ...this.lastUsage, contextWindow: cw || null };
  }

  recordUsage(raw) {
    if (!raw || typeof raw !== 'object') return;
    const input = Number(raw.input ?? raw.inputTokens ?? 0) || 0;
    const output = Number(raw.output ?? raw.outputTokens ?? 0) || 0;
    const reasoning = Number(raw.reasoning ?? 0) || 0;
    const cacheRead = Number(raw.cache?.read ?? raw.cacheReadTokens ?? 0) || 0;
    const cacheWrite = Number(raw.cache?.write ?? 0) || 0;
    const total = input + output + reasoning + cacheRead + cacheWrite;
    if (!total) return;
    this.lastUsage = { inputTokens: input, outputTokens: output + reasoning, cacheReadTokens: cacheRead, totalTokens: total };
  }

  get modelRef() {
    const raw = String(this.cfg.model || 'opencode/flint-v1.1-free').trim();
    let variant = String(this.cfg.variant || 'default').trim() || 'default';
    let modelPart = raw;
    if (raw.includes('#')) {
      const idx = raw.indexOf('#');
      modelPart = raw.slice(0, idx);
      variant = raw.slice(idx + 1) || variant;
    }
    const slash = modelPart.indexOf('/');
    if (slash <= 0) return { providerID: 'opencode', id: modelPart, variant };
    return { providerID: modelPart.slice(0, slash), id: modelPart.slice(slash + 1), variant };
  }

  workspaceDir(member) {
    const cwd = this.cfg.cwd ? path.resolve(ROOM_DIR, String(this.cfg.cwd)) : defaultWorkspaceFor(member);
    fs.mkdirSync(cwd, { recursive: true });
    return cwd;
  }

  runApi(member, apiArgs, timeoutMs = 20000) {
    const cli = resolveOpenCodeCli(this.cfg);
    const isJs = /\.(mjs|cjs|js)$/i.test(cli);
    const command = isJs ? process.execPath : cli;
    const spawnArgs = isJs ? [cli, 'api', ...apiArgs] : ['api', ...apiArgs];
    return new Promise((resolve, reject) => {
      let settled = false;
      let stdout = '';
      let stderr = '';
      let timer = null;
      const child = spawn(command, spawnArgs, {
        windowsHide: true,
        env: { ...process.env, NO_COLOR: '1' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const finish = (err, value) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (err) reject(err); else resolve(value);
      };
      timer = setTimeout(() => {
        killTree(child);
        finish(new Error('OpenCode API 请求超时'));
      }, timeoutMs);
      child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
      child.stderr.on('data', (chunk) => {
        stderr += chunk.toString('utf8');
        if (stderr.length > 8000) stderr = stderr.slice(-8000);
      });
      child.on('error', (err) => finish(new Error(`启动 OpenCode 失败: ${err?.message || err}`)));
      child.on('close', (code) => {
        const clean = stdout.replace(/^\uFEFF/, '').trim();
        if (code !== 0) {
          const detail = (stderr || clean).replace(/\s+/g, ' ').trim().slice(0, 500);
          finish(new Error(`OpenCode API 退出码 ${code}${detail ? `：${detail}` : ''}`));
          return;
        }
        if (!clean) { finish(null, null); return; }
        try { finish(null, JSON.parse(clean)); }
        catch { finish(new Error(`OpenCode API 返回非 JSON：${clean.slice(0, 200)}`)); }
      });
    });
  }

  api(member, method, route, body) {
    const args = [method, route];
    if (body !== undefined) args.push('--data', JSON.stringify(body));
    return this.runApi(member, args);
  }

  async createSession(member) {
    const cwd = this.workspaceDir(member);
    const res = await this.api(member, 'POST', '/api/session', {
      title: `群聊 · ${member.name}`,
      model: this.modelRef,
      location: { directory: cwd },
      // 注意：全量 deny 会让 OpenCode 走无工具通道，实测会命中另一条已耗尽的免费额度；
      // 这里保留默认工具通道，只禁写文件/执行命令/浏览器/技能，工作区本身为空。
      permissions: [
        { action: '*', resource: '*', effect: 'allow' },
        { action: 'edit', resource: '*', effect: 'deny' },
        { action: 'shell', resource: '*', effect: 'deny' },
        { action: 'browser', resource: '*', effect: 'deny' },
        { action: 'skill', resource: '*', effect: 'deny' },
      ],
    });
    const sid = String(res?.data?.id || '').trim();
    if (!sid) throw new Error('OpenCode 创建会话没有返回 id');
    this.store.updateMemberSession(member.id, sid);
    return sid;
  }

  async ensureSession(member) {
    const fresh = this.store.getMember(member.id);
    const sid = String(fresh?.session_ref || '').trim();
    if (sid) return sid;
    return await this.createSession(member);
  }

  async newSession(member) {
    const sid = await this.createSession(member);
    this.lastUsage = null;
    return sid;
  }

  async send(member, prompt) {
    this.cancelled = false;
    let sid = await this.ensureSession(member);
    const model = this.modelRef;
    const enc = encodeURIComponent(sid);
    try {
      await this.api(member, 'POST', `/api/session/${enc}/model`, { model });
    } catch (err) {
      if (!/404|not found|NotFound/i.test(String(err?.message || err))) throw err;
      sid = await this.createSession(member);
      await this.api(member, 'POST', `/api/session/${encodeURIComponent(sid)}/model`, { model });
    }
    const roleCard = String(member.role_card || '').trim();
    const text = roleCard ? `${roleCard}\n\n${String(prompt || '')}` : String(prompt || '');
    this.activeSid = sid;
    let promptTime = Date.now();
    try {
      const pr = await this.api(member, 'POST', `/api/session/${encodeURIComponent(sid)}/prompt`, { text });
      promptTime = Number(pr?.data?.time?.created) || promptTime;
      const timeoutMs = Number(this.cfg.timeoutMs) || 180000;
      const started = Date.now();
      let session = null;
      while (Date.now() - started < timeoutMs) {
        if (this.cancelled) throw new Error('OpenCode 已取消');
        await sleep(500);
        const res = await this.api(member, 'GET', `/api/session/${encodeURIComponent(sid)}`);
        session = res?.data || null;
        if (session && Number(session.time?.idle || 0) >= promptTime && session.outcome) break;
      }
      if (!session || !(Number(session.time?.idle || 0) >= promptTime && session.outcome)) {
        throw new Error('等待 OpenCode 回复超时');
      }
      if (session.outcome !== 'succeeded') {
        let detail = '';
        try {
          const msgs = await this.api(member, 'GET', `/api/session/${encodeURIComponent(sid)}/message`);
          const idle = (msgs?.data || []).find((m) => m.type === 'idle' && m.error);
          if (idle?.error?.message) detail = String(idle.error.message).slice(0, 300);
        } catch { /* ignore */ }
        throw new Error(`OpenCode 没有返回正文（outcome=${session.outcome}）${detail ? `：${detail}` : ''}`);
      }
      const msgs = await this.api(member, 'GET', `/api/session/${encodeURIComponent(sid)}/message`);
      const list = Array.isArray(msgs?.data) ? msgs.data : [];
      let assistant = null;
      for (const m of list) {
        if (m.type !== 'assistant' || Number(m.time?.created || 0) < promptTime) continue;
        if (!assistant || Number(m.time.created) > Number(assistant.time.created)) assistant = m;
      }
      if (!assistant) throw new Error('OpenCode 没有返回 assistant 消息');
      const finalText = (assistant.content || [])
        .filter((c) => c && c.type === 'text' && typeof c.text === 'string')
        .map((c) => c.text)
        .join('')
        .trim();
      if (!finalText) throw new Error('OpenCode 没有返回正文');
      this.recordUsage(assistant.tokens || session.tokens);
      return finalText;
    } finally {
      if (this.activeSid === sid) this.activeSid = '';
    }
  }

  async cancel() {
    this.cancelled = true;
    const sid = this.activeSid;
    if (!sid) return;
    try {
      await this.api(this.member, 'POST', `/api/session/${encodeURIComponent(sid)}/interrupt`, {});
    } catch { /* ignore */ }
  }
}

export function createAdapter(member, store) {
  if (member.harness === 'dsh') return new DshAdapter(member, store);
  if (member.harness === 'pi') return new PiAdapter(member, store);
  if (member.harness === 'workbuddy') return new WorkBuddyAdapter(member, store);
  if (member.harness === 'opencode') return new OpenCodeAdapter(member, store);
  if (member.harness === 'mock') return new MockAdapter(member, store);
  throw new Error(`不支持的成员 harness: ${member.harness}`);
}
