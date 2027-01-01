# lxai-room

自己写的跨 harness 群聊房间：DSH、Pi、Codex 等成员共读一份 append-only 的群聊日志，按「发言意愿门 + 单步举手-放行」决定谁说话；不做接力路由，不写回个人记忆库。

独立仓库；运行时是一个本地 Node 进程 + 网页，不依赖主项目的中继/桥接/App。

## 当前状态

- ✅ 独立 `room` 服务：Node 24 内置 `node:sqlite` + `node:http`，无新依赖
- ✅ 共享消息日志（带发言人身份、seq、时间、@、reply_to）
- ✅ 发言意愿门（`smart-deepseek` / 关思考；失败按 PASS）与单步举手-放行循环
- ✅ 双游标 `gate_seq` / `agent_seq`；`[PASS]` 弃权；@ 直接叫醒；用户发言全员 PASS 时兜底成员接话；自然发言上限 6 / 单人 2；急停
- ✅ 本地网页（聊天 + 成员面板 + 发言意愿调试面板，SSE 实时刷新）
- ✅ DSH 成员适配器（普通专用 DSH 会话；不是子代理，避免子代理每轮 settlement 通知刷主会话）
- ✅ Pi 成员适配器（`pi --print --mode json` + 持久 session；默认 `--no-tools` 纯聊天，可配只读工具白名单）
- ✅ WorkBuddy / CodeBuddy 成员适配器（`codebuddy --print --output-format json` + 持久 session；默认无工具纯聊天）
- ✅ OpenCode 成员适配器（走桌面版后台服务 API，`/api/session` 创建/续接会话、轮询回复、读取 usage；默认 `opencode/flint-v1.1-free`，只给意见）
- ✅ 群聊会话不写回 `dsh-persona-memory` 的个人记忆库、不被日记定时器选中
- ✅ agent 互聊软/硬上限：连续 agent 发言 ≥ soft 后只放行 urgency 5，≥ hard 物理停机；成员互 `@` 不再绕过 gate/上限
- ✅ 成员面板「换会话」按钮：DSH 新建专用会话 / Pi 生成新 session id，新会话只带最近 30 条群聊原文（不压缩、不写摘要）
- ⏳ Codex 适配器未接
- ✅ 成员面板显示最近一次上下文用量（DSH 从 assistant/message usage 取、Pi 从 JSON usage 取；成员 `config.contextWindow` 可配，用于显示百分比）
- ✅ 原文查询接口：`GET /api/messages?afterSeq=&beforeSeq=&sender=&q=&limit=` 与 `GET /api/messages/:seq`（成员提示词里也带了这个指针，DSH 可用 curl 查更早原文）
- ⏳ FTS5 全文索引暂未做（先用 LIKE，几万条以内足够）

## 运行

需要 Node 24+。在仓库根目录：

```powershell
copy config.example.json config.json
# 按本机情况改 config.json（DSH 地址、成员、gate 模型等）
node server.mjs
```

打开 <http://127.0.0.1:3210>。

mock 自测（不需要 DSH / 模型）：

```powershell
node server.mjs --config config.mock.json
```

### 群聊会话与个人记忆隔离

DSH 成员是一个**普通专用 DSH 会话**（标题如「群聊 · LxAI」），不是子代理。

⚠️ 需要配套的 `dsh-persona-memory` 插件支持（本仓库不含该插件）：

- 插件在写回 `memory.db` 前读取 `~/.dsh/room-sessions.json`，命中名单的会话跳过写回；
- 该名单里的会话也不参与日记定时器的「最近活跃会话」选择。

room 服务在首次创建群聊 DSH 会话时会自动把 session id 写进 `~/.dsh/room-sessions.json`。**改完插件后必须重启 DSH 才生效**（DSH 用户插件无热重载）。

## 配置（`config.json`）

- `port` / `host`：本地监听地址，默认 `127.0.0.1:3210`
- `gate`：发言意愿门
  - `mode`: `openai` 或 `rule`（自测用）
  - `baseUrl` / `model`: 默认走 OpenAI 兼容中转站（示例 `smart-deepseek`）
  - `apiKeyRef`: 从 `~/.dsh/.credentials.yaml` 的 `refs` 段读 key
  - `minUrgency`: 3；`debounceMs`: 1200
- `members`: 成员列表；每个成员有 `id / name / harness / enabled / roleCard / config`
  - `harness: "dsh"`：`config.sessionId` 指向群聊专用 DSH 会话；留空则首次发言时自动创建并登记跳过名单
  - `harness: "pi"`：`config.cliPath` 可指定 Pi 的 `dist/bundle/cli.js`（不填会自动找）；`config.cwd` 留空默认 `data/workspaces/pi`（每个外部成员一个独立空目录）；`config.tools` 留空 = `--no-tools` 纯聊天，填 `read,grep,find,ls` 可开只读工具；`config.sessionDir` 默认 `data/pi-sessions`
  - `harness: "workbuddy"`：先全局安装 `@tencent-ai/codebuddy-code` 并登录；`config.cliPath` 可指定 `bin/codebuddy`（不填自动找全局安装）；`config.cwd` 留空默认 `data/workspaces/workbuddy`；`config.tools` 留空 = 纯聊天；`config.model` 指定模型（免费模型如 `hy4.1-flash`、`deepseek-v4.1-flash`、`glm-5.3-flash`）；`config.effort` 指定思考深度（`minimal/low/medium/high/xhigh/max`，模型支持范围为准）；`config.productConfigPath` 可指向 WorkBuddy 安装目录的 `cli/product.json` 以使用 WorkBuddy 账号端点
  - `harness: "opencode"`：通过 OpenCode 桌面版后台服务 API 工作（需要桌面版在运行）；`config.cwd` 留空默认 `data/workspaces/opencode`；`config.model` 默认 `opencode/flint-v1.1-free`（自带免费模型）；`config.variant` 可选；`config.cliPath` 可指定 `opencode.exe`
  - `harness: "mock"`：仅用于自测
- `fallbackMemberId`: 用户发言后全员 PASS 时兜底叫醒的成员
- `limits`: 每条用户消息后自然发言上限 / 单人上限 / agent 互聊软硬上限（`agentChainSoft` 到阈值后只放行 urgency=5，`agentChainHard` 到阈值物理停机）
- `limits.maxPromptChars`: 单次成员提示词里群聊原文的字符预算（默认 24000；超了从最旧未读开始略，至少保留最新一条）

### Pi 成员

先安装 Pi CLI（`npm install -g --ignore-scripts @earendil-works/pi-coding-agent`），配好 provider / API key（例如 `pi auth login <provider> --api-key` 或 `~/.pi/agent/auth.json`）后，把 `config.json` 里 `pi` 成员的 `enabled` 改成 `true` 并重启 room 服务即可。

### WorkBuddy 成员

先全局安装完整 CLI（`npm install -g @tencent-ai/codebuddy-code`），运行 `codebuddy` 进入交互界面后输入 `/login` 完成登录；如果要用 WorkBuddy 桌面账号的端点，把 `config.json` 里 `workbuddy.config.productConfigPath` 指向 WorkBuddy 安装目录的 `cli/product.json`（例如 `...\WorkBuddy\versions\<版本>\resources\app.asar.unpacked\cli\product.json`）。默认 `config.tools` 为空走纯聊天；`config.cwd` 默认 `data/workspaces/workbuddy`。

### OpenCode 成员

保持 OpenCode 桌面版运行（它自带后台服务 `127.0.0.1:28894`，`opencode api` 会自动连上）。Room 不直接跑 `opencode run`，而是通过服务 API 创建/续接会话，所以能复用桌面版的登录态与免费额度；默认模型 `opencode/flint-v1.1-free`。会话权限禁掉写文件、执行命令、浏览器和技能，工作区为空的 `data/workspaces/opencode`，只让它给群聊意见。

测试：`node --test`（在 `room/` 目录下跑，覆盖互 @ 上限、互聊软硬上限、兜底、Pi / WorkBuddy JSON 解析与错误处理）。

## 设计要点（防止以后改歪）

1. **群聊记忆和个人记忆分开**：room 自己的 `data/room.db` 是群共享原文日志；`memory.db` 只记我和 lx 的个人对话。群聊 DSH 会话的 id 在 `~/.dsh/room-sessions.json` 里，记忆插件命中就跳过写回，也不让它成为日记定时器的目标会话。
2. **主会话不会跑进群聊**：群成员表里只有专用群聊会话 id，没有主会话 id；主会话没有发群消息的工具。主会话与群聊成员之间只有 `send_message` 私聊通道。
3. **不压缩**：room 日志只追加；换会话只把游标回退到最近 30 条群聊原文，配合角色卡与查原文的指针，不写摘要。
4. **分工**：DSH 是唯一带项目工作区与工具、负责落地修改的成员；其他外部成员默认使用 `data/workspaces/<id>` 独立空目录，只从群聊内容给意见，避免被项目既有代码和 `AGENTS.md` 带偏。OpenCode 因走桌面服务的免费额度通道，保留默认工具协议但禁掉写文件/执行命令/浏览器/技能。
5. **发言意愿门只决定「想不想说」**：不替成员写内容；完整成员被叫醒后读完上下文可以 `[PASS]` 弃权；1 分（捧场）按 PASS 拦；最近发过言的成员门槛加码到 4。
6. **所有 gate 判断记 `gate_log`**，只在网页右侧调试面板展示，不进正式聊天。

## 下一步

- Pi：适配器已接好，等用户配置 API 后把 `pi.enabled` 改 `true` 实测
- OpenCode：适配器已接好，走桌面服务 API（需桌面版运行）；Codex：适配器尚未接
- 可选：FTS5 全文索引（目前 LIKE 已够用）、自动换会话策略、更多 UI 打磨
