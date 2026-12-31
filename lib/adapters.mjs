// 成员适配器：每个成员 = 一个适配器 + 它自己的原生会话。
// DSH 成员用普通专用 DSH 会话（不是子代理，避免每轮 settlement 通知刷主会话）。
// mock 适配器只用于本地自测。

import { createDshSession, dshPrompt, dshState, dshEvents, recordsToEvents, textOfContent, dshMaxSeq, dshCancel, rememberRoomSession } from './dsh.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

  async cancel() {}
}

export class DshAdapter {
  constructor(member, store) {
    this.member = member;
    this.store = store;
  }

  get cfg() {
    return this.member.config || {};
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
    while (Date.now() - started < timeoutMs) {
      const st = await dshState(baseUrl, sid).catch(() => null);
      if (st?.running) sawRunning = true;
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
        }
        if (reply) return reply;
        if (sawRunning && Date.now() - started > 1500) {
          // 本轮已经跑完但没拿到正文：等下一拍再读一次，避免事件落盘延迟。
          await sleep(500);
          continue;
        }
      }
      await sleep(500);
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
}

export function createAdapter(member, store) {
  if (member.harness === 'dsh') return new DshAdapter(member, store);
  if (member.harness === 'mock') return new MockAdapter(member, store);
  throw new Error(`不支持的成员 harness: ${member.harness}`);
}
