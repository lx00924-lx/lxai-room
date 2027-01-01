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
    'fs.writeFileSync(process.env.FAKE_OC_ARGS_FILE, JSON.stringify({ args, cwd: process.cwd() }));',
    'const stateFile = process.env.FAKE_OC_STATE_FILE;',
    'let st = { created: 0, prompts: 0, mode: process.env.FAKE_OC_MODE || "ok", sessions: {} };',
    'try { st = { ...st, ...JSON.parse(fs.readFileSync(stateFile, "utf8")) }; } catch {}',
    'const save = () => fs.writeFileSync(stateFile, JSON.stringify(st));',
    'const modelIdx = args.indexOf("--model");',
    'const sessionIdx = args.indexOf("--session");',
    'let sid = sessionIdx >= 0 ? args[sessionIdx + 1] : "";',
    'if (!sid) { st.created += 1; sid = "ses_test" + st.created; }',
    'if (!st.sessions[sid]) st.sessions[sid] = { prompts: 0 };',
    'st.prompts += 1; st.sessions[sid].prompts += 1; st.lastModel = modelIdx >= 0 ? args[modelIdx + 1] : ""; st.lastPrompt = args[args.length - 1]; save();',
    'const emit = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");',
    'emit({ type: "step_start", sessionID: sid, part: { type: "step-start" } });',
    'if (st.mode === "error") { emit({ type: "error", sessionID: sid, error: { type: "provider.free-limit", message: "Free usage limit reached" } }); process.exit(1); }',
    'if (st.mode === "empty") { emit({ type: "step_finish", sessionID: sid, part: { tokens: { input: 10, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } } }); process.exit(0); }',
    'emit({ type: "text", sessionID: sid, part: { type: "text", text: "OpenCode 回复 ok" } });',
    'emit({ type: "step_finish", sessionID: sid, part: { tokens: { input: 100, output: 20, reasoning: 5, cache: { read: 10, write: 0 } } } });',
  ].join('\n'), 'utf8');
  return { fake, argsFile, stateFile };
}

test('OpenCodeAdapter：走 CLI、自动生成 session、续接、usage 与换会话', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'room-oc-fake-'));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } });
  const { fake, argsFile, stateFile } = makeFake(dir);
  process.env.FAKE_OC_ARGS_FILE = argsFile;
  process.env.FAKE_OC_STATE_FILE = stateFile;
  process.env.FAKE_OC_MODE = 'ok';
  t.after(() => { delete process.env.FAKE_OC_ARGS_FILE; delete process.env.FAKE_OC_STATE_FILE; delete process.env.FAKE_OC_MODE; });

  const { store, member } = setup(t, { cliPath: fake, cwd: dir, timeoutMs: 5000, model: 'opencode/mimo-v2.6-flash-free' });
  const adapter = new OpenCodeAdapter(member, store);
  const reply = await adapter.send(member, '你好');
  assert.equal(reply, 'OpenCode 回复 ok');
  assert.equal(adapter.getUsage().totalTokens, 135);
  assert.equal(adapter.getUsage().inputTokens, 100);
  assert.equal(adapter.getUsage().cacheReadTokens, 10);
  assert.equal(store.getMember('opencode').session_ref, 'ses_test1');

  const first = JSON.parse(fs.readFileSync(argsFile, 'utf8'));
  assert.deepEqual(first.args.slice(0, 5), ['run', '--format', 'json', '--model', 'opencode/mimo-v2.6-flash-free']);
  assert.equal(first.args.includes('--session'), false);
  assert.ok(first.args[first.args.length - 1].includes('你是群里的 OpenCode。'));
  assert.ok(first.args[first.args.length - 1].includes('你好'));
  assert.equal(path.resolve(first.cwd), path.resolve(dir));
  const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(state.created, 1);
  assert.equal(state.lastModel, 'opencode/mimo-v2.6-flash-free');

  // 第二次发送带 --session，复用同一个会话
  await adapter.send(member, '第二句');
  const second = JSON.parse(fs.readFileSync(argsFile, 'utf8'));
  const sidx = second.args.indexOf('--session');
  assert.ok(sidx > 0);
  assert.equal(second.args[sidx + 1], 'ses_test1');
  const state2 = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(state2.created, 1);
  assert.equal(state2.sessions.ses_test1.prompts, 2);

  // 手动换会话：清掉 session、清空 usage，下次发送新建 session
  await adapter.newSession(member);
  assert.equal(store.getMember('opencode').session_ref, '');
  assert.equal(adapter.getUsage(), null);
  await adapter.send(member, '第三句');
  assert.equal(store.getMember('opencode').session_ref, 'ses_test2');

  // 历史遗留的不合规自定义 session（带下划线）不传给 CLI，自动开新会话
  store.updateMemberSession('opencode', 'ses_room_probe_bad');
  await adapter.send(member, '第四句');
  const fourth = JSON.parse(fs.readFileSync(argsFile, 'utf8'));
  assert.equal(fourth.args.includes('--session'), false);
  assert.equal(store.getMember('opencode').session_ref, 'ses_test3');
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
  await assert.rejects(() => adapter.send(member, 'hi'), /OpenCode 没有返回正文.*Free usage limit reached/);
  process.env.FAKE_OC_MODE = 'empty';
  await assert.rejects(() => adapter.send(member, 'hi'), /OpenCode 没有返回正文/);
});
