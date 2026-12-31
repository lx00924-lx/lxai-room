/* 本地群聊网页：纯原生 JS，无构建步骤。 */
(() => {
  const $ = (id) => document.getElementById(id);
  const els = {
    roomName: $('room-name'), roomSub: $('room-sub'), statusDot: $('status-dot'), statusText: $('status-text'),
    stopBtn: $('stop-btn'), messages: $('messages'), input: $('input'), sendBtn: $('send-btn'),
    mentionBar: $('mention-bar'), members: $('members'), gateLog: $('gate-log'),
  };
  let state = null;
  let messages = [];
  let gateLog = [];
  let sending = false;

  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmtTime = (iso) => {
    try { const d = new Date(iso); return d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit' }); }
    catch { return ''; }
  };

  function memberById(id) { return state?.state?.members?.find((m) => m.id === id); }
  function memberName(id) {
    const fromState = memberById(id)?.name;
    if (fromState) return fromState;
    const msg = messages.find((m) => m.sender_id === id);
    return msg?.sender_name || id;
  }

  function renderMessages() {
    const atBottom = els.messages.scrollHeight - els.messages.scrollTop - els.messages.clientHeight < 80;
    els.messages.innerHTML = messages.map((m) => {
      const isUser = m.sender_kind === 'user';
      const cls = ['msg', isUser ? 'user' : 'agent', 'harness-' + (m.harness || '')].join(' ');
      const who = isUser ? '用户' : (m.harness || 'agent');
      return `<div class="${cls}" data-seq="${m.seq}">
        <div class="msg-head"><span class="msg-name">${esc(m.sender_name)}</span><span class="badge">${esc(who)}</span><span class="seq">#${m.seq} · ${esc(fmtTime(m.created_at))}</span></div>
        <div class="bubble">${esc(m.content)}</div>
      </div>`;
    }).join('');
    if (atBottom || messages.length <= 1) els.messages.scrollTop = els.messages.scrollHeight;
  }

  function renderMembers() {
    const ms = state?.state?.members || [];
    els.members.innerHTML = ms.map((m) => {
      const active = state?.state?.active?.memberId === m.id;
      const u = m.usage;
      let usageText = '';
      if (u && u.totalTokens) {
        const k = (n) => (n >= 1000 ? (n / 1000).toFixed(1) + 'k' : String(n));
        usageText = `上下文 ~${k(u.totalTokens)} tok`;
        if (u.contextWindow) usageText += ` / ${k(u.contextWindow)}（${Math.min(999, Math.round(u.totalTokens / u.contextWindow * 100))}%）`;
      }
      const usagePct = (u?.totalTokens && u?.contextWindow) ? u.totalTokens / u.contextWindow : 0;
      const usageClass = usagePct >= 0.85 ? 'usage-danger' : (usagePct >= 0.7 ? 'usage-warn' : '');
      return `<div class="member ${m.enabled ? '' : 'disabled'}">
        <div class="member-top"><span class="member-name">${esc(m.name)}</span><span class="badge">${esc(m.harness)}${active ? ' · 发言中' : ''}</span><button class="btn tiny new-session-btn" data-member="${esc(m.id)}">换会话</button></div>
        <div class="member-meta">id: ${esc(m.id)} · gate ${m.gate_seq} / agent ${m.agent_seq}<br>${m.session_ref ? 'session: ' + esc(String(m.session_ref).slice(0, 18)) + '…' : '尚未建会话'}${usageText ? `<br><span class="usage ${usageClass}">${esc(usageText)}</span>` : ''}</div>
      </div>`;
    }).join('');
    els.mentionBar.innerHTML = ms.filter((m) => m.enabled).map((m) => `<button class="mention-chip" data-mention="${esc(m.name)}">@${esc(m.name)}</button>`).join('')
      + '<button class="mention-chip" data-mention="所有人">@所有人</button>';
  }

  function renderGateLog() {
    els.gateLog.innerHTML = [...gateLog].reverse().map((g) => {
      const action = g.action || 'PASS';
      const cls = action === 'SPEAK' ? 'speak' : action === 'ABSTAIN' ? 'abstain' : action === 'ERROR' ? 'error' : '';
      const score = g.urgency ? ` ${g.urgency}分` : '';
      const point = g.point ? ` · ${esc(g.point)}` : '';
      return `<div class="gate-item ${cls}"><span class="who">${esc(memberName(g.member_id))}</span> · ${esc(action)}${score}${point} <span class="seq">(#${g.trigger_seq ?? '-'})</span></div>`;
    }).join('');
  }

  function renderStatus() {
    const s = state?.state;
    if (!s) return;
    els.roomName.textContent = state.room?.name || '群聊';
    const active = s.active ? ` · ${memberName(s.active.memberId)} ${s.active.reason === 'gate' ? '举手发言' : s.active.reason === 'direct' ? '被点名' : '兜底发言'}中` : '';
    els.roomSub.textContent = `epoch ${s.epoch} · 自然发言 ${s.naturalCount}${s.stopped ? ' · 已停止' : ''}${active}`;
    const busy = Boolean(s.active) || s.passRunning;
    els.statusDot.className = 'dot ' + (busy ? 'busy' : 'idle');
    els.statusText.textContent = s.stopped ? '已停止' : (s.active ? `${memberName(s.active.memberId)} 思考中…` : (s.passRunning ? '判断发言意愿…' : '空闲'));
    els.stopBtn.disabled = false;
  }

  function renderAll() { renderMessages(); renderMembers(); renderGateLog(); renderStatus(); }

  async function loadState() {
    const resp = await fetch('/api/state', { cache: 'no-store' });
    const data = await resp.json();
    state = data;
    messages = data.messages || [];
    gateLog = data.gateLog || [];
    renderAll();
  }

  async function send() {
    const content = els.input.value.trim();
    if (!content || sending) return;
    sending = true; els.sendBtn.disabled = true;
    try {
      const resp = await fetch('/api/messages', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ content }) });
      if (!resp.ok) { const e = await resp.json().catch(() => ({})); throw new Error(e.error || ('HTTP ' + resp.status)); }
      els.input.value = '';
      await loadState();
    } catch (err) {
      alert('发送失败：' + (err?.message || err));
    } finally {
      sending = false; els.sendBtn.disabled = false; els.input.focus();
    }
  }

  async function stopAll() {
    try { await fetch('/api/stop', { method: 'POST' }); await loadState(); } catch { /* ignore */ }
  }

  els.sendBtn.addEventListener('click', send);
  els.stopBtn.addEventListener('click', stopAll);
  els.input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); }
  });
  els.mentionBar.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-mention]');
    if (!btn) return;
    const text = '@' + btn.dataset.mention + ' ';
    const start = els.input.selectionStart ?? els.input.value.length;
    const end = els.input.selectionEnd ?? start;
    els.input.value = els.input.value.slice(0, start) + text + els.input.value.slice(end);
    els.input.focus();
    els.input.selectionStart = els.input.selectionEnd = start + text.length;
  });
  els.members.addEventListener('click', async (e) => {
    const btn = e.target.closest('.new-session-btn');
    if (!btn) return;
    const id = btn.dataset.member;
    const m = memberById(id);
    if (!confirm(`给「${m?.name || id}」换一个新会话？\n新会话只会带最近 30 条群聊原文，不压缩、不写摘要。`)) return;
    btn.disabled = true;
    try {
      const resp = await fetch(`/api/members/${encodeURIComponent(id)}/new-session`, { method: 'POST' });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) throw new Error(data.error || ('HTTP ' + resp.status));
      await loadState();
    } catch (err) {
      alert('换会话失败：' + (err?.message || err));
    } finally {
      btn.disabled = false;
    }
  });

  const es = new EventSource('/api/events');
  es.onmessage = (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    if (msg.type === 'message') {
      const m = msg.payload;
      if (!messages.some((x) => x.seq === m.seq)) { messages.push(m); messages.sort((a, b) => a.seq - b.seq); renderMessages(); }
      loadState().catch(() => {});
    } else if (msg.type === 'gate') {
      gateLog.push({ id: Date.now(), member_id: msg.payload.memberId, action: msg.payload.action, urgency: msg.payload.urgency, point: msg.payload.point, trigger_seq: msg.payload.triggerSeq });
      if (gateLog.length > 200) gateLog = gateLog.slice(-200);
      renderGateLog();
    } else if (msg.type === 'state') {
      if (state) state.state = msg.payload;
      renderStatus(); renderMembers();
    }
  };
  es.onerror = () => { /* 浏览器会自动重连 */ };

  loadState().then(() => { els.input.focus(); }).catch((err) => { els.roomSub.textContent = '加载失败：' + (err?.message || err); });
})();
