import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../lib/store.mjs';
import { Room } from '../lib/room.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, timeoutMs = 1500) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await fn()) return;
    await sleep(15);
  }
}

function makeRoom(t, { gateFn, limits = {}, members = ['a', 'b'], replies = {}, fallbackMemberId = '' }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'room-test-'));
  const store = new Store(path.join(dir, 'room.db'));
  const roomId = 'main';
  store.ensureRoom(roomId, '测试群', dir);
  for (const id of members) {
    store.upsertMember({ id, roomId, name: id.toUpperCase(), harness: 'mock', roleCard: '', config: {}, enabled: true });
  }
  const sent = [];
  const adapters = new Map(members.map((id) => [id, {
    async send(member) {
      sent.push(member.id);
      const r = replies[member.id];
      return typeof r === 'function' ? r(sent.length) : (r ?? `${member.id} 发言`);
    },
    async newSession() { return ''; },
    async cancel() {},
  }]));
  const config = {
    roomName: '测试群',
    gate: { mode: 'rule', debounceMs: 0, minUrgency: 3 },
    limits: { maxNaturalPerUserTurn: 10, maxMemberNatural: 10, agentChainSoft: 4, agentChainHard: 6, ...limits },
    fallbackMemberId,
  };
  const room = new Room({ store, roomId, config, adapters, gateFn });
  t.after(() => {
    room.stop();
    store.close();
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });
  return { room, store, roomId, sent };
}

test('用户 @ 直接叫醒；成员互 @ 不绕过 gate/上限', async (t) => {
  let mode = 'user';
  const gateFn = async ({ member, trigger }) => {
    if (mode === 'agent_pass') return { action: 'PASS', urgency: 1, point: '' };
    if (trigger.sender_kind === 'user') {
      if ((trigger.mentions || []).includes(member.id)) return { action: 'SPEAK', urgency: 5, point: '被点名' };
      if (member.id === 'a') return { action: 'SPEAK', urgency: 3, point: '想说话' };
      return { action: 'PASS', urgency: 1, point: '' };
    }
    return { action: 'PASS', urgency: 1, point: '' };
  };
  const { room, store, roomId } = makeRoom(t, {
    gateFn,
    replies: { a: '@B 你看呢？', b: 'B 的回复' },
  });

  // 用户普通消息 -> gate 只叫醒 A；A 发言里 @B 不能绕过 gate 直接把 B 拉起来。
  mode = 'user';
  room.postUserMessage('开始讨论');
  await waitFor(() => store.listMessages(roomId).length >= 2);
  await sleep(150);
  let msgs = store.listMessages(roomId);
  assert.equal(msgs.length, 2, 'A 发言后不应因为 agent 互 @ 再叫醒 B');
  assert.equal(msgs[1].sender_id, 'a');

  // 用户 @B -> 直接叫醒 B（即使 gate 全 PASS）。
  mode = 'agent_pass';
  room.postUserMessage('@B 你说说');
  await waitFor(() => store.listMessages(roomId).some((m) => m.seq > 2 && m.sender_id === 'b'));
  msgs = store.listMessages(roomId);
  assert.equal(msgs[msgs.length - 1].sender_id, 'b');
});

test('agent 互聊硬上限：连续 agent 发言到 chainHard 物理停机', async (t) => {
  const gateFn = async () => ({ action: 'SPEAK', urgency: 5, point: '继续说' });
  const { room, store, roomId, sent } = makeRoom(t, {
    gateFn,
    limits: { maxNaturalPerUserTurn: 20, maxMemberNatural: 20, agentChainSoft: 4, agentChainHard: 6 },
    replies: { a: 'A 说', b: 'B 说' },
  });
  room.postUserMessage('开始');
  await waitFor(() => store.listMessages(roomId).length >= 7);
  await sleep(200);
  const msgs = store.listMessages(roomId);
  assert.equal(msgs.length, 7, '1 条用户消息 + 最多 6 条 agent 消息');
  assert.equal(sent.length, 6);
});

test('agent 互聊软上限：达到 chainSoft 后只允许 urgency=5', async (t) => {
  const gateFn = async () => ({ action: 'SPEAK', urgency: 4, point: '普通补充' });
  const { room, store, roomId } = makeRoom(t, {
    gateFn,
    limits: { maxNaturalPerUserTurn: 20, maxMemberNatural: 20, agentChainSoft: 2, agentChainHard: 10 },
    replies: { a: 'A 说', b: 'B 说' },
  });
  room.postUserMessage('开始');
  await waitFor(() => store.listMessages(roomId).length >= 3);
  await sleep(250);
  const msgs = store.listMessages(roomId);
  assert.equal(msgs.length, 3, '连续 2 条 agent 发言后 urgency=4 应被拦下');
});

test('全员 PASS 时兜底成员接话', async (t) => {
  const gateFn = async () => ({ action: 'PASS', urgency: 1, point: '' });
  const { room, store, roomId } = makeRoom(t, {
    gateFn,
    fallbackMemberId: 'a',
    replies: { a: '兜底发言', b: 'B' },
  });
  room.postUserMessage('有人吗');
  await waitFor(() => store.listMessages(roomId).length >= 2);
  const msgs = store.listMessages(roomId);
  assert.equal(msgs[1].sender_id, 'a');
  assert.equal(msgs[1].content, '兜底发言');
});

test('原文查询：按发言人 / 关键词 / seq 区间过滤', async (t) => {
  const gateFn = async () => ({ action: 'PASS', urgency: 1, point: '' });
  const { room, store, roomId } = makeRoom(t, { gateFn, replies: {} });
  room.postUserMessage('关于缓存的讨论');
  room.postUserMessage('另一个话题');
  const byQ = store.searchMessages(roomId, { q: '缓存' });
  assert.equal(byQ.length, 1);
  assert.match(byQ[0].content, /缓存/);
  const bySender = store.searchMessages(roomId, { sender: 'lx' });
  assert.equal(bySender.length, 2);
  const byRange = store.searchMessages(roomId, { afterSeq: 1 });
  assert.equal(byRange.length, 1);
  assert.equal(byRange[0].seq, 2);
});

test('原文查询：LIKE 通配符按字面匹配', async (t) => {
  const gateFn = async () => ({ action: 'PASS', urgency: 1, point: '' });
  const { store, roomId } = makeRoom(t, { gateFn, replies: {} });
  for (const content of ['进度 100% 完成', 'gate_seq 变量', 'gateXseq 变量']) {
    store.appendMessage(roomId, { senderId: 'lx', senderName: 'lx', senderKind: 'user', content });
  }
  assert.equal(store.searchMessages(roomId, { q: '100%' }).length, 1);
  assert.equal(store.searchMessages(roomId, { q: 'gate_seq' }).length, 1);
});

test('手动换会话：拒绝发言中的成员；换完游标回退最近 30 条且清 skip', async (t) => {
  const gateFn = async () => ({ action: 'PASS', urgency: 1, point: '' });
  const { room, store, roomId } = makeRoom(t, { gateFn, replies: {} });
  for (let i = 1; i <= 40; i++) {
    store.appendMessage(roomId, { senderId: 'lx', senderName: 'lx', senderKind: 'user', content: `消息 ${i}` });
  }
  room.active = { memberId: 'a', reason: 'gate', startedAt: Date.now() };
  await assert.rejects(() => room.newSession('a'), /正在发言中/);
  room.active = null;
  room.skipSeq.set('a', 40);
  const m = await room.newSession('a');
  assert.equal(m.gate_seq, 10);
  assert.equal(m.agent_seq, 10);
  assert.equal(room.skipSeq.has('a'), false);
});

test('提示词字符预算：超长时从最旧未读开始省略，保留最新一条', async (t) => {
  const gateFn = async () => ({ action: 'PASS', urgency: 1, point: '' });
  const { room } = makeRoom(t, { gateFn, limits: { maxPromptChars: 200 } });
  const msgs = Array.from({ length: 10 }, (_, i) => ({
    seq: i + 1, sender_kind: 'user', sender_name: 'lx', content: `消息${i + 1} ` + 'x'.repeat(50),
  }));
  const prompt = room.buildPrompt({ id: 'a', name: 'A', harness: 'mock', role_card: '' }, msgs);
  assert.ok(prompt.includes('[10] lx'));
  assert.ok(!prompt.includes('[1] lx'));
  assert.match(prompt, /更早的 \d+ 条未读略/);
});
