# room 开发进度 / 交接笔记

> 最后更新：2027-01-02 02:40（接入 OpenCode 适配器）

## 现在能跑的

- 服务：`node room/server.mjs`（默认 `127.0.0.1:3210`，网页聊天 + 成员面板 + 意愿门日志）
- 成员：
  - `dsh`：启用，专用 DSH 会话 `session-9963dfe4-a165-4681-a3e3-583d17772993`（标题「群聊 · LxAI」）；群聊不写回个人 `memory.db`，不被日记定时器选中
  - `pi`：适配器已接好（`pi --print --mode json` + 持久 session），配置里默认 `enabled: false`，等用户明天自己配 API 后改 true 重启
  - `workbuddy`：适配器已接好并启用（`codebuddy --print --output-format json` + 持久 session，默认无工具纯聊天）；用户已全局安装 `@tencent-ai/codebuddy-code` 并登录；room 固定 `model: hy4.1-flash` + `effort: high`（免费 0 积分，模型仅支持 high 思考）
  - `opencode`：适配器已接好并启用，走 OpenCode 桌面版后台服务 API（`opencode api`），模型 `opencode/flint-v1.1-free`；禁 edit/shell/browser/skill，空工作区；需要桌面版保持运行
  - 工作区分工：DSH 留在 `F:\ai\flutter\123`（唯一带项目工作区和工具、负责落地修改）；Pi / WorkBuddy / OpenCode 等外部成员默认用 `room/data/workspaces/<memberId>` 独立空目录，只给意见
- 测试：`cd room && node --test`，当前 18 项全过

## 已实现的功能点

- 发言意愿门（OpenAI 兼容接口 / rule 模式）、防抖、epoch 作废旧 pass、并行 gate、urgency 选人、冷却、[PASS] 弃权、全员 PASS 兜底
- agent 互聊软/硬上限：连续 agent 发言 ≥ `agentChainSoft` 只放行 urgency=5，≥ `agentChainHard` 物理停机；成员互 `@` 不再绕过上限
- 手动换会话：成员面板「换会话」按钮 / `POST /api/members/:id/new-session`；DSH 新建专用会话并登记跳过记忆写回，Pi 生成新 session id；新会话游标回退到最近 30 条原文；发言中拒绝、防并发
- 上下文用量显示：DSH 从 `assistant/message.data.usage` 取、Pi 从 JSON `usage` 取；成员 `config.contextWindow` 可选（本机 DSH 配 1M）
- 提示词字符预算：`limits.maxPromptChars`（默认 24000），超了从最旧未读开始省略、至少保留最新一条；成员面板用量 ≥70% 黄色、≥85% 红色
- 原文查询 API：`GET /api/messages?afterSeq=&beforeSeq=&sender=&q=&limit=`、`GET /api/messages/:seq`；LIKE 通配符已转义；只有带工具能力的成员提示词里才注入查询指针
- 测试：`test/room.test.mjs`（互 @ / 软硬上限 / 兜底 / 查询 / 换会话）、`test/pi-adapter.test.mjs`（Pi JSONL 解析、参数、错误、换会话、usage）、`test/workbuddy-adapter.test.mjs`（WorkBuddy JSON 解析、续接会话、usage、错误、换会话）、`test/opencode-adapter.test.mjs`（OpenCode 服务 API 会话、权限、续接、usage、错误）

## 外部 harness 探测结果（2027-01-01 凌晨）

- **OpenCode CLI 2.3.2**：`opencode run --format json --session ses_... --model ...` 可用，JSON 事件流含 `step_start` / `error` 等；但当前可用模型受限：
  - `opencode/deepseek-v4.1-flash-free` → 429 `FreeUsageLimitError`（免费额度用尽）
  - `aws-quick/quick-fast` → 503 `model_not_found`（无可用通道）
  - `aws-quick/deepseek-v4.1-flash` → 同样 `No available channel` 持续 retry
  - 探测会话：`ses_room_probe_20270101024630`、`ses_room_probe_20270101024646`（都在 room 项目下）
- **WorkBuddy 5.13.2**：桌面 Electron 应用，但安装目录里带 CLI：
  - 入口：`F:\work Buddy\WorkBuddy\versions\5.13.2\resources\app.asar.unpacked\cli\dist\codebuddy-lite-wb.mjs`（CodeBuddy Code v2.185.0）
  - `node <入口> --help` 可用，支持 `-p/--print --output-format json --resume <sessionId> --model ... --tools ...`
  - 还支持 `--session-id <uuid>`、`--resume-create-missing`、`--system-prompt`、`--append-system-prompt`
  - 安装目录自带的是精简无 TUI 的 `codebuddy-lite-wb.mjs`，`/login` 无法交互；改用官方完整包 `@tencent-ai/codebuddy-code`（全局安装），配合 `ACC_PRODUCT_CONFIG_PATH` 指向 WorkBuddy 的 `cli/product.json` 后，交互 `/login` 登录成功
  - 适配器实测：`codebuddy --print --output-format json` 输出 JSON 数组，取最后一条 `type=result` 的 `result` 作为正文；首轮 `--session-id <uuid>`，续轮 `--resume <uuid> --resume-create-missing`（会话文件丢失时自动用同 id 重开）；usage 的 `input_tokens` 已含 `cache_read_input_tokens`，total 按 `input+output` 算
  - Gemini 复核后修了 6 处：预填 sessionId 写回 DB、CLI 改写 session_id 时以回报为准、JSON 数组前后杂讯容错、错误轮 usage 不覆盖上一轮、productConfigPath 存在性校验、急停与重建会话竞态
- **OpenCode 2.3.x**：CLI 和桌面版都提供免费额度（实测 `opencode/flint-v1.1-free`）。⚠️ 实测坑：CLI `opencode run` 如果传自定义 `--session ses_room_probe_...`（带下划线/非服务生成的 id）会返回 429 `FreeUsageLimitError`；不传 `--session` 用自动生成的 id 正常返回 `ok`，续接同一 session 也正常。桌面版后台服务（`127.0.0.1:28894`）走 `opencode api` 同样正常。Room 适配器走服务 API：创建会话 → 设置模型 → 发 prompt → 轮询 `/api/session/:id` → 取 `/message` 最后一条 assistant 的 text。注意会话 permissions 全量 deny 会走无工具通道并 429；保留默认工具协议、只禁 edit/shell/browser/skill 才正常。usage 取 assistant.tokens：input+output+reasoning+cache.read+cache.write
  - 桌面 App 的 IPC 端点在 `C:\Users\lx\.workbuddy\wbipc\endpoint.json`（命名管道，未深入）

## 下一步可做

1. 用户明天配好 Pi API（`pi auth login <provider> --api-key` 或 `~/.pi/agent/auth.json`），把 `config.json` 里 `pi.enabled` 改 true 后实测三方群聊
2. 可选：Codex 适配器（此前探测 `codex exec` 3 分钟无输出，未接）；FTS5 全文索引（目前 LIKE 已够几万条）、群聊摘要/换会话前自动总结、更多 UI 打磨

## 注意

- 公共仓库 `https://github.com/lx00924-lx/lxai-room`；`config.json`、`data/` 已 gitignore，绝不能提交
- 直连 GitHub 可能失败，走 Clash 代理 `http://127.0.0.1:7890` 可推
- 群聊专用 DSH 会话不要拿来和用户主会话混用；不要重启 DSH
