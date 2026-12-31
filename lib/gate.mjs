// 发言意愿门：每个成员一条很轻的判断，只决定「此刻想不想在群里说话」。
// 输出 { action: 'PASS' | 'SPEAK', urgency: 1..5, point: '半句理由' }。

import { readDshRef } from './dsh.mjs';

const clampUrgency = (n) => {
  const v = Number(n);
  if (!Number.isFinite(v)) return 0;
  return Math.max(1, Math.min(5, Math.round(v)));
};

export function resolveGateApiKey(gate) {
  if (gate?.apiKey) return String(gate.apiKey);
  if (gate?.apiKeyEnv && process.env[gate.apiKeyEnv]) return String(process.env[gate.apiKeyEnv]);
  if (gate?.apiKeyRef) return readDshRef(gate.apiKeyRef);
  return '';
}

function renderTranscript(messages) {
  return messages.map((m) => {
    const who = m.sender_kind === 'user' ? '用户' : 'agent';
    return `[${m.seq}] ${m.sender_name}（${who}）：${m.content}`;
  }).join('\n');
}

function parseGateJson(text) {
  const raw = String(text || '').trim();
  if (!raw) return null;
  const fenced = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  const start = fenced.indexOf('{');
  const end = fenced.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const obj = JSON.parse(fenced.slice(start, end + 1));
    if (!obj || typeof obj !== 'object') return null;
    const action = String(obj.action || '').toUpperCase() === 'SPEAK' ? 'SPEAK' : 'PASS';
    return { action, urgency: clampUrgency(obj.urgency), point: String(obj.point || '').slice(0, 240) };
  } catch {
    return null;
  }
}

function ruleGate({ member, trigger, isFallback }) {
  if (trigger?.sender_kind === 'user') {
    if (isFallback || (trigger.mentions || []).includes(member.id)) {
      return { action: 'SPEAK', urgency: 3, point: '用户发言，先接一下', raw: 'rule' };
    }
  }
  return { action: 'PASS', urgency: 1, point: '', raw: 'rule' };
}

export async function gateMember({ gate, member, messages, lastOwn, trigger, isFallback = false }) {
  const mode = String(gate?.mode || 'rule').toLowerCase();
  if (mode !== 'openai') return ruleGate({ member, trigger, isFallback });

  const apiKey = resolveGateApiKey(gate);
  if (!apiKey) {
    return { action: 'PASS', urgency: 1, point: '', raw: 'gate: 缺少 API key，按 PASS 处理' };
  }

  const recent = messages.slice(-30);
  const transcript = renderTranscript(recent).slice(-12000);
  const own = lastOwn ? `[${lastOwn.seq}] ${lastOwn.content}`.slice(0, 1200) : '（还没发过言）';
  const roleCard = String(member.role_card || '').slice(0, 4000);
  const userContent = [
    `你的角色卡：${roleCard}`,
    `你上一条发言：${own}`,
    `群里最近的未读消息：\n${transcript || '（无）'}`,
    '请判断你现在是否要在群里发言。只输出一个 JSON 对象，不要输出任何其他文字：',
    '{"action":"PASS"|"SPEAK","urgency":1到5的整数,"point":"一句话说明你想说什么"}',
  ].join('\n\n');

  const system = [
    '你是群聊的「发言意愿判断器」，只替一个群成员判断此刻要不要发言，不替他写发言内容。',
    '规则：',
    '- 只有发现错误、有新的实质信息、被直接问到、或与你的职责强相关时才 SPEAK。',
    '- 不要礼貌性附和、不要重复别人已经说过的、不要为了刷存在感发言。',
    '- urgency：1=附和/捧场；2=小补充；3=新视角/新信息；4=发现明显错误或职责强相关；5=被直接问到/关键卡点。',
    '- 没话说就 PASS。',
  ].join('\n');

  try {
    const body = {
      model: gate.model,
      temperature: 0,
      max_tokens: 300,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: userContent },
      ],
      ...(gate.extraBody && typeof gate.extraBody === 'object' ? gate.extraBody : {}),
    };
    const resp = await fetch(`${String(gate.baseUrl || '').replace(/\/+$/, '')}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(Number(gate.timeoutMs) || 30000),
    });
    const raw = await resp.text();
    if (!resp.ok) {
      return { action: 'PASS', urgency: 1, point: '', raw: `gate HTTP ${resp.status}: ${raw.slice(0, 300)}` };
    }
    let data;
    try { data = JSON.parse(raw); } catch { return { action: 'PASS', urgency: 1, point: '', raw: `gate 非 JSON: ${raw.slice(0, 200)}` }; }
    const msgObj = data?.choices?.[0]?.message || {};
    const content = msgObj.content;
    const parsed = parseGateJson(content);
    if (!parsed) {
      const reasoning = String(msgObj.reasoning_content || msgObj.reasoning || '').trim();
      const hint = !String(content || '').trim() && reasoning
        ? '（content 为空，疑似思考吃光输出；可在 config.gate.extraBody 里传关思考参数）'
        : '';
      return { action: 'PASS', urgency: 1, point: '', raw: `gate 无法解析${hint}: ${String(content || '').slice(0, 300)}` };
    }
    return { ...parsed, raw: String(content || '').slice(0, 500) };
  } catch (err) {
    return { action: 'PASS', urgency: 1, point: '', raw: `gate 异常: ${err?.message || err}` };
  }
}
