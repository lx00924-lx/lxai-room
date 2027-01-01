import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../lib/store.mjs';
import { WorkBuddyAdapter } from '../lib/adapters.mjs';

function setup(t, config = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'room-wb-test-'));
  const store = new Store(path.join(dir, 'room.db'));
  store.ensureRoom('main', '测试群', dir);
  const member = store.upsertMember({
    id: 'wb', roomId: 'main', name: 'WorkBuddy', harness: 'workbuddy',
    roleCard: '你是群里的 WorkBuddy。', config, enabled: true,
  });
  t.after(() => {
    store.close();
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });
  return { dir, store, member };
}

test('WorkBuddyAdapter：解析 JSON 结果、续接会话、usage 口径正确', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'room-wb-fake-'));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } });
  const argsFile = path.join(dir, 'args.json');
  const envFile = path.join(dir, 'env.json');
  const productConfig = path.join(dir, 'product.json');
  fs.writeFileSync(productConfig, '{}', 'utf8');
  const fake = path.join(dir, 'fake-wb.mjs');
  fs.writeFileSync(fake, [
    'import fs from "node:fs";',
    'const args = process.argv.slice(2);',
    'fs.writeFileSync(process.env.FAKE_WB_ARGS_FILE, JSON.stringify(args));',
    'fs.writeFileSync(process.env.FAKE_WB_ENV_FILE, JSON.stringify({ ACC_PRODUCT_CONFIG_PATH: process.env.ACC_PRODUCT_CONFIG_PATH || "" }));',
    'let sid = "wb-s1";',
    'if (args.includes("--session-id")) sid = args[args.indexOf("--session-id") + 1];',
    'if (args.includes("--resume")) sid = args[args.indexOf("--resume") + 1];',
    'if (process.env.FAKE_WB_MODE === "error") { process.stderr.write("boom"); process.exit(1); }',
    'if (process.env.FAKE_WB_MODE === "empty") { process.stdout.write(JSON.stringify([{ type: "result", subtype: "success", is_error: false, result: "", session_id: sid, usage: { input_tokens: 10, output_tokens: 0 } }])); process.exit(0); }',
    'const out = [{ type: "message", role: "assistant", content: "ignored" }, { type: "result", subtype: "success", is_error: false, result: "群聊回复 ok", session_id: sid, usage: { input_tokens: 12534, output_tokens: 1315, cache_read_input_tokens: 6208, cache_creation_input_tokens: 0 } }];',
    'process.stdout.write(JSON.stringify(out));',
  ].join('\n'), 'utf8');

  process.env.FAKE_WB_ARGS_FILE = argsFile;
  process.env.FAKE_WB_ENV_FILE = envFile;
  process.env.FAKE_WB_MODE = 'ok';
  t.after(() => { delete process.env.FAKE_WB_ARGS_FILE; delete process.env.FAKE_WB_ENV_FILE; delete process.env.FAKE_WB_MODE; });

  const { store, member } = setup(t, {
    cliPath: fake, cwd: dir, timeoutMs: 5000,
    productConfigPath: productConfig,
    model: 'hy4.1-flash', effort: 'high',
  });
  const adapter = new WorkBuddyAdapter(member, store);
  const reply = await adapter.send(member, '你好');
  assert.equal(reply, '群聊回复 ok');
  assert.equal(adapter.getUsage().totalTokens, 13849, 'input_tokens 已含缓存，不能再加 cache_read');
  assert.equal(adapter.getUsage().inputTokens, 12534);
  assert.equal(adapter.getUsage().cacheReadTokens, 6208);

  const saved = store.getMember('wb');
  assert.match(saved.session_ref, /^wb-[0-9a-f-]+$/);
  const args = JSON.parse(fs.readFileSync(argsFile, 'utf8'));
  assert.ok(args.includes('--print'));
  assert.ok(args.includes('--output-format'));
  assert.equal(args[args.indexOf('--output-format') + 1], 'json');
  assert.ok(args.includes('--tools='));
  assert.ok(args.includes('--system-prompt'));
  assert.equal(args[args.indexOf('--system-prompt') + 1], '你是群里的 WorkBuddy。');
  assert.equal(args[args.indexOf('--model') + 1], 'hy4.1-flash');
  assert.equal(args[args.indexOf('--effort') + 1], 'high');
  assert.equal(args[args.indexOf('--session-id') + 1], saved.session_ref);
  assert.equal(args[args.length - 2], '--');
  assert.equal(args[args.length - 1], '你好');
  const envSaved = JSON.parse(fs.readFileSync(envFile, 'utf8'));
  assert.equal(envSaved.ACC_PRODUCT_CONFIG_PATH, productConfig);

  // 第二轮应该用 --resume 续接同一个会话
  await adapter.send(member, '第二句');
  const args2 = JSON.parse(fs.readFileSync(argsFile, 'utf8'));
  assert.equal(args2[args2.indexOf('--resume') + 1], saved.session_ref);
  assert.ok(args2.includes('--resume-create-missing'));
  assert.ok(!args2.includes('--session-id'));

  // 手动换会话：清 usage，下一轮用新的 --session-id
  const newSid = await adapter.newSession(member);
  assert.match(newSid, /^wb-[0-9a-f-]+$/);
  assert.notEqual(newSid, saved.session_ref);
  assert.equal(adapter.getUsage(), null);
  assert.equal(store.getMember('wb').session_ref, newSid);
  await adapter.send(member, '换会话后的第一句');
  const args3 = JSON.parse(fs.readFileSync(argsFile, 'utf8'));
  assert.equal(args3[args3.indexOf('--session-id') + 1], newSid);
});

test('WorkBuddyAdapter：resume 丢失时自动用同 id 重开会话', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'room-wb-fake-'));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } });
  const fake = path.join(dir, 'fake-wb.mjs');
  fs.writeFileSync(fake, [
    'if (process.argv.includes("--resume")) { process.stderr.write("session not found"); process.exit(1); }',
    'process.stdout.write(JSON.stringify([{ type: "result", subtype: "success", is_error: false, result: "重建后回复", session_id: "wb-s1", usage: { input_tokens: 20, output_tokens: 5 } }]));',
  ].join('\n'), 'utf8');
  const { store, member } = setup(t, { cliPath: fake, cwd: dir, timeoutMs: 5000 });
  store.updateMemberSession('wb', 'wb-existing');
  const adapter = new WorkBuddyAdapter(member, store);
  const reply = await adapter.send(member, 'hi');
  assert.equal(reply, '重建后回复');
});

test('WorkBuddyAdapter：CLI 改写 session_id 时以回报为准', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'room-wb-fake-'));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } });
  const argsFile = path.join(dir, 'args.json');
  const fake = path.join(dir, 'fake-wb.mjs');
  fs.writeFileSync(fake, [
    'import fs from "node:fs";',
    'fs.writeFileSync(process.env.FAKE_WB_ARGS_FILE, JSON.stringify(process.argv.slice(2)));',
    'process.stdout.write(JSON.stringify([{ type: "result", subtype: "success", is_error: false, result: "ok", session_id: "cli-rewritten-id", usage: { input_tokens: 20, output_tokens: 5 } }]));',
  ].join('\n'), 'utf8');
  process.env.FAKE_WB_ARGS_FILE = argsFile;
  t.after(() => { delete process.env.FAKE_WB_ARGS_FILE; });
  const { store, member } = setup(t, { cliPath: fake, cwd: dir, timeoutMs: 5000 });
  const adapter = new WorkBuddyAdapter(member, store);
  assert.equal(await adapter.send(member, 'hi'), 'ok');
  assert.equal(store.getMember('wb').session_ref, 'cli-rewritten-id');
  await adapter.send(member, 'second');
  const args2 = JSON.parse(fs.readFileSync(argsFile, 'utf8'));
  assert.equal(args2[args2.indexOf('--resume') + 1], 'cli-rewritten-id');
});

test('WorkBuddyAdapter：非零退出码、空正文、错误 usage 都不污染状态', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'room-wb-fake-'));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } });
  const fake = path.join(dir, 'fake-wb.mjs');
  fs.writeFileSync(fake, [
    'if (process.env.FAKE_WB_MODE === "ok") { process.stdout.write(JSON.stringify([{ type: "result", subtype: "success", is_error: false, result: "ok", session_id: "wb-s1", usage: { input_tokens: 100, output_tokens: 5 } }])); process.exit(0); }',
    'if (process.env.FAKE_WB_MODE === "errresult") { process.stdout.write(JSON.stringify([{ type: "result", subtype: "error", is_error: true, result: "boom", session_id: "wb-s1", usage: { input_tokens: 1, output_tokens: 0 } }])); process.exit(0); }',
    'if (process.env.FAKE_WB_MODE === "error") { process.stderr.write("no login"); process.exit(1); }',
    'process.stdout.write(JSON.stringify([{ type: "result", subtype: "success", is_error: false, result: "", session_id: "wb-s1", usage: { input_tokens: 10, output_tokens: 0 } }]));',
  ].join('\n'), 'utf8');
  t.after(() => { delete process.env.FAKE_WB_MODE; });
  const { store, member } = setup(t, { cliPath: fake, cwd: dir, timeoutMs: 5000 });
  const adapter = new WorkBuddyAdapter(member, store);
  process.env.FAKE_WB_MODE = 'ok';
  assert.equal(await adapter.send(member, 'hi'), 'ok');
  assert.equal(adapter.getUsage().totalTokens, 105);
  process.env.FAKE_WB_MODE = 'errresult';
  await assert.rejects(() => adapter.send(member, 'hi'), /WorkBuddy 没有返回正文.*boom/);
  assert.equal(adapter.getUsage().totalTokens, 105, '错误轮带回来的 usage 不能覆盖上一轮正常用量');
  process.env.FAKE_WB_MODE = 'error';
  await assert.rejects(() => adapter.send(member, 'hi'), /WorkBuddy 退出码 1.*no login/);
  process.env.FAKE_WB_MODE = 'empty';
  await assert.rejects(() => adapter.send(member, 'hi'), /WorkBuddy 没有返回正文/);
});

test('WorkBuddyAdapter：productConfigPath 不存在时直接报清晰错误', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'room-wb-fake-'));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } });
  const fake = path.join(dir, 'fake-wb.mjs');
  fs.writeFileSync(fake, 'process.exit(0);', 'utf8');
  const { store, member } = setup(t, { cliPath: fake, cwd: dir, timeoutMs: 5000, productConfigPath: 'missing-product.json' });
  const adapter = new WorkBuddyAdapter(member, store);
  await assert.rejects(() => adapter.send(member, 'hi'), /找不到 WorkBuddy productConfigPath/);
});
