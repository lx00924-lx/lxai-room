import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../lib/store.mjs';
import { PiAdapter } from '../lib/adapters.mjs';

function setup(t, config = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'room-pi-test-'));
  const store = new Store(path.join(dir, 'room.db'));
  store.ensureRoom('main', '测试群', dir);
  const member = store.upsertMember({
    id: 'pi', roomId: 'main', name: 'Pi', harness: 'pi',
    roleCard: '你是群里的 Pi。', config, enabled: true,
  });
  t.after(() => {
    store.close();
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });
  return { dir, store, member };
}

test('PiAdapter：JSONL 取最终 text、持久 session、参数正确', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'room-pi-fake-'));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } });
  const argsFile = path.join(dir, 'args.json');
  const fake = path.join(dir, 'fake-pi.mjs');
  fs.writeFileSync(fake, [
    'import fs from "node:fs";',
    'fs.writeFileSync(process.env.FAKE_PI_ARGS_FILE, JSON.stringify(process.argv.slice(2)));',
    'if (process.env.FAKE_PI_MODE === "error") { process.stderr.write("No API key found"); process.exit(1); }',
    'if (process.env.FAKE_PI_MODE === "empty") {',
    '  process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "thinking", thinking: "x" }], stopReason: "error", errorMessage: "boom" } }) + "\\n");',
    '  process.exit(0);',
    '}',
    'process.stdout.write(JSON.stringify({ type: "session", version: 3, id: "s1" }) + "\\n");',
    'process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "thinking", thinking: "想" }, { type: "text", text: "群聊回复 ok" }], stopReason: "stop", usage: { input: 120, output: 8, cacheRead: 0, cacheWrite: 0, totalTokens: 128 } } }) + "\\n");',
  ].join('\n'), 'utf8');

  process.env.FAKE_PI_ARGS_FILE = argsFile;
  process.env.FAKE_PI_MODE = 'ok';
  t.after(() => { delete process.env.FAKE_PI_ARGS_FILE; delete process.env.FAKE_PI_MODE; });

  const { store, member } = setup(t, { cliPath: fake, cwd: dir, sessionDir: path.join(dir, 'sessions'), timeoutMs: 5000 });
  const adapter = new PiAdapter(member, store);
  const reply = await adapter.send(member, '你好');
  assert.equal(reply, '群聊回复 ok');
  assert.equal(adapter.getUsage().totalTokens, 128);
  assert.equal(adapter.getUsage().inputTokens, 120);

  const saved = store.getMember('pi');
  assert.match(saved.session_ref, /^pi-[a-z0-9-]+$/);
  const args = JSON.parse(fs.readFileSync(argsFile, 'utf8'));
  assert.ok(args.includes('--print'));
  assert.ok(args.includes('--mode'));
  assert.equal(args[args.indexOf('--mode') + 1], 'json');
  assert.ok(args.includes('--no-tools'));
  assert.ok(args.includes('--system-prompt'));
  assert.equal(args[args.indexOf('--system-prompt') + 1], '你是群里的 Pi。');
  assert.equal(args[args.indexOf('--session-id') + 1], saved.session_ref);
  assert.equal(args[args.indexOf('--session-dir') + 1], path.join(dir, 'sessions'));
  assert.equal(args[args.length - 2], '--');
  assert.equal(args[args.length - 1], '你好');

  // 第二次发送复用同一个 session id
  await adapter.send(member, '第二句');
  const args2 = JSON.parse(fs.readFileSync(argsFile, 'utf8'));
  assert.equal(args2[args2.indexOf('--session-id') + 1], saved.session_ref);

  // 手动换会话：生成新 session id 并持久化，下一次发送使用新 id
  const newSid = await adapter.newSession(member);
  assert.match(newSid, /^pi-[a-z0-9-]+$/);
  assert.notEqual(newSid, saved.session_ref);
  assert.equal(adapter.getUsage(), null, '换会话后旧会话的 usage 必须清空');
  assert.equal(store.getMember('pi').session_ref, newSid);
  await adapter.send(member, '换会话后的第一句');
  const args3 = JSON.parse(fs.readFileSync(argsFile, 'utf8'));
  assert.equal(args3[args3.indexOf('--session-id') + 1], newSid);
});

test('PiAdapter：配置 tools 时走只读工具白名单 + append-system-prompt', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'room-pi-fake-'));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } });
  const argsFile = path.join(dir, 'args.json');
  const fake = path.join(dir, 'fake-pi.mjs');
  fs.writeFileSync(fake, [
    'import fs from "node:fs";',
    'fs.writeFileSync(process.env.FAKE_PI_ARGS_FILE, JSON.stringify(process.argv.slice(2)));',
    'process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop" } }) + "\\n");',
  ].join('\n'), 'utf8');
  process.env.FAKE_PI_ARGS_FILE = argsFile;
  process.env.FAKE_PI_MODE = 'ok';
  t.after(() => { delete process.env.FAKE_PI_ARGS_FILE; delete process.env.FAKE_PI_MODE; });

  const { store, member } = setup(t, { cliPath: fake, cwd: dir, tools: 'read,grep', timeoutMs: 5000 });
  const adapter = new PiAdapter(member, store);
  await adapter.send(member, 'hi');
  const args = JSON.parse(fs.readFileSync(argsFile, 'utf8'));
  assert.ok(!args.includes('--no-tools'));
  assert.equal(args[args.indexOf('--tools') + 1], 'read,grep');
  assert.ok(args.includes('--append-system-prompt'));
  assert.equal(args[args.indexOf('--append-system-prompt') + 1], '你是群里的 Pi。');
});

test('PiAdapter：非零退出码与空正文都抛错，不把错误当群发言', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'room-pi-fake-'));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } });
  const fake = path.join(dir, 'fake-pi.mjs');
  fs.writeFileSync(fake, [
    'if (process.env.FAKE_PI_MODE === "error") { process.stderr.write("No API key found"); process.exit(1); }',
    'process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "thinking", thinking: "x" }], stopReason: "error", errorMessage: "boom" } }) + "\\n");',
  ].join('\n'), 'utf8');
  t.after(() => { delete process.env.FAKE_PI_MODE; });
  const { store, member } = setup(t, { cliPath: fake, cwd: dir, timeoutMs: 5000 });
  const adapter = new PiAdapter(member, store);

  process.env.FAKE_PI_MODE = 'error';
  await assert.rejects(() => adapter.send(member, 'hi'), /Pi 退出码 1.*No API key found/);
  process.env.FAKE_PI_MODE = 'empty';
  await assert.rejects(() => adapter.send(member, 'hi'), /Pi 没有返回正文/);
});
