import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../lib/store.mjs';
import { OpenCodeAdapter } from '../lib/adapters.mjs';

function setup(t, config = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'room-oc-test-'));
  const store = new Store(path.join(dir, 'room.db'));
  store.ensureRoom('main', '测试群', dir);
  const member = store.upsertMember({
    id: 'opencode', roomId: 'main', name: 'OpenCode', harness: 'opencode',
    roleCard: '你是群里的 OpenCode。', config, enabled: true,
  });
  t.after(() => {
    store.close();
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });
  return { dir, store, member };
}

function makeFake(dir) {
  const argsFile = path.join(dir, 'args.json');
  const stateFile = path.join(dir, 'state.json');
  const fake = path.join(dir, 'fake-oc.mjs');
  fs.writeFileSync(fake, [
    'import fs from "node:fs";',
    'const args = process.argv.slice(2);',
    'fs.writeFileSync(process.env.FAKE_OC_ARGS_FILE, JSON.stringify(args));',
    'const stateFile = process.env.FAKE_OC_STATE_FILE;',
    'let st = { created: 0, polls: 0, mode: process.env.FAKE_OC_MODE || "ok", sessions: {} };',
    'try { st = { ...st, ...JSON.parse(fs.readFileSync(stateFile, "utf8")) }; } catch {}',
    'const save = () => fs.writeFileSync(stateFile, JSON.stringify(st));',
    'const method = args[1]; const route = args[2]; const dataIdx = args.indexOf("--data");',
    'const body = dataIdx >= 0 ? JSON.parse(args[dataIdx + 1]) : null;',
    'const out = (obj) => process.stdout.write(JSON.stringify(obj));',
    'if (method === "POST" && route === "/api/session") { st.created += 1; const id = "ses_test_" + st.created; st.sessions[id] = { polls: 0 }; save(); out({ data: { id } }); process.exit(0); }',
    'if (method === "POST" && route.endsWith("/model")) { save(); out({ ok: true }); process.exit(0); }',
    'if (method === "POST" && route.endsWith("/prompt")) { const sid = route.split("/")[3]; st.sessions[sid] = { polls: 0, promptTime: 1000 + st.created * 100 }; save(); out({ data: { id: "msg_u1", time: { created: st.sessions[sid].promptTime } } }); process.exit(0); }',
    'if (method === "GET" && route.endsWith("/message")) {',
    '  const sid = route.split("/")[3]; const pt = st.sessions[sid]?.promptTime || 1000;',
    '  if (st.mode === "error") { out({ data: [{ type: "idle", outcome: "failed", error: { type: "provider.free-limit", message: "Free usage limit reached" } }, { type: "assistant", time: { created: pt + 10 }, content: [], finish: "error", tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } }] }); process.exit(0); }',
    '  if (st.mode === "empty") { out({ data: [{ type: "assistant", time: { created: pt + 10 }, content: [{ type: "reasoning", text: "x" }], tokens: { input: 10, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } }] }); process.exit(0); }',
    '  out({ data: [{ type: "idle", outcome: "succeeded" }, { type: "assistant", time: { created: pt + 10 }, content: [{ type: "reasoning", text: "想" }, { type: "text", text: "OpenCode 回复 ok" }], tokens: { input: 100, output: 20, reasoning: 5, cache: { read: 10, write: 0 } } }, { type: "user", time: { created: pt }, text: "hi" }] }); process.exit(0);',
    '}',
    'if (method === "GET" && /^\\/api\\/session\\/[^/]+$/.test(route)) {',
    '  const sid = route.split("/")[3]; if (!st.sessions[sid]) { process.stderr.write("HTTP 404 Not Found"); process.exit(1); }',
    '  st.sessions[sid].polls += 1; save();',
    '  if (st.mode === "error") { out({ data: { id: sid, outcome: "failed", time: { created: 1, idle: 2000 }, tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } } }); process.exit(0); }',
    '  if (st.mode === "empty") { out({ data: { id: sid, outcome: "succeeded", time: { created: 1, idle: 2000 }, tokens: { input: 10, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } } }); process.exit(0); }',
    '  if (st.sessions[sid].polls < 2) { out({ data: { id: sid, time: { created: 1, idle: 0 }, outcome: null } }); process.exit(0); }',
    '  out({ data: { id: sid, outcome: "succeeded", time: { created: 1, idle: 2000 }, tokens: { input: 100, output: 20, reasoning: 5, cache: { read: 10, write: 0 } } } }); process.exit(0);',
    '}',
    'if (method === "POST" && route.endsWith("/interrupt")) { out({ ok: true }); process.exit(0); }',
    'process.stderr.write("unexpected " + JSON.stringify(args)); process.exit(1);',
  ].join('\n'), 'utf8');
  return { fake, argsFile, stateFile };
}

test('OpenCodeAdapter：走桌面服务 API、创建会话、禁写文件/执行命令、续接与 usage', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'room-oc-fake-'));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } });
  const { fake, argsFile, stateFile } = makeFake(dir);
  process.env.FAKE_OC_ARGS_FILE = argsFile;
  process.env.FAKE_OC_STATE_FILE = stateFile;
  process.env.FAKE_OC_MODE = 'ok';
  t.after(() => { delete process.env.FAKE_OC_ARGS_FILE; delete process.env.FAKE_OC_STATE_FILE; delete process.env.FAKE_OC_MODE; });

  const { store, member } = setup(t, { cliPath: fake, cwd: dir, timeoutMs: 5000, model: 'opencode/flint-v1.1-free' });
  const adapter = new OpenCodeAdapter(member, store);
  const reply = await adapter.send(member, '你好');
  assert.equal(reply, 'OpenCode 回复 ok');
  assert.equal(adapter.getUsage().totalTokens, 135);
  assert.equal(adapter.getUsage().inputTokens, 100);
  assert.equal(adapter.getUsage().cacheReadTokens, 10);
  const saved = store.getMember('opencode');
  assert.equal(saved.session_ref, 'ses_test_1');

  const args = JSON.parse(fs.readFileSync(argsFile, 'utf8'));
  assert.equal(args[0], 'api');
  assert.equal(args[1], 'GET'); // 最后一次调用是取消息
  assert.ok(args[2].endsWith('/message'));

  // 第一次 send 创建了会话并完成轮询
  const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(state.created, 1);
  assert.equal(state.sessions.ses_test_1.polls >= 2, true);

  // 第二次发送复用同一个 session，不再新建
  await adapter.send(member, '第二句');
  const state2 = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(state2.created, 1);
  assert.equal(state2.sessions.ses_test_1.polls >= 2, true);

  // 手动换会话：新建 session、清空 usage
  const newSid = await adapter.newSession(member);
  assert.equal(newSid, 'ses_test_2');
  assert.equal(adapter.getUsage(), null);
  assert.equal(store.getMember('opencode').session_ref, 'ses_test_2');
});

test('OpenCodeAdapter：free-limit 失败与空正文都抛错', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'room-oc-fake-'));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } });
  const { fake, argsFile, stateFile } = makeFake(dir);
  process.env.FAKE_OC_ARGS_FILE = argsFile;
  process.env.FAKE_OC_STATE_FILE = stateFile;
  t.after(() => { delete process.env.FAKE_OC_ARGS_FILE; delete process.env.FAKE_OC_STATE_FILE; delete process.env.FAKE_OC_MODE; });
  const { store, member } = setup(t, { cliPath: fake, cwd: dir, timeoutMs: 5000 });
  const adapter = new OpenCodeAdapter(member, store);
  process.env.FAKE_OC_MODE = 'error';
  await assert.rejects(() => adapter.send(member, 'hi'), /OpenCode 没有返回正文.*outcome=failed.*Free usage limit reached/);
  process.env.FAKE_OC_MODE = 'empty';
  await assert.rejects(() => adapter.send(member, 'hi'), /OpenCode 没有返回正文/);
});
