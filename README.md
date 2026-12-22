# Swarmloop

**跨智能体架构的便携式多智能体 Swarm 内核** —— 反推 Antigravity `/swarm` 的共享黑板、`@mention` 按需唤醒、动态招募与 `git worktree` 并行协作机制，并融合 `Agent-Autoloop` 的零依赖纯状态内核、事件溯源、挂起零消耗、指令数据分离与熔断护栏，让 **Pi Coding Agent、OpenClaw、Claude Code、Codex CLI、ACP（Gemini CLI / OpenCode / Antigravity）以及任意命令行 Agent** 都能在同一个作战室里协作。

- **运行时依赖**：`0`（仅需 `Node >= 24`，原生执行 `.ts`）
- **内核边界**：`kernel/` 与 `protocol/` 零厂商名、纯逻辑模块零网络/零时钟/零子进程（由 `tests/boundary.test.ts` 强制守护）

## 为什么做 Swarmloop？（Swarm vs Agent-Autoloop 架构对比）

| 维度 | Agent-Autoloop | Antigravity `/swarm` | **Swarmloop** |
|---|---|---|---|
| **核心范式** | 外部事件 → 静态 `rules.json` → 单 Agent 串行回合 + 批奏折 | 复杂目标 → 动态招募角色 → 共享黑板 + `@mention` 并行协作 | **动态多智能体黑板内核 + 批奏折审批卡 + 事件溯源账本** |
| **跨智能体架构** | 支持多 CLI，但单事项串行无共享群聊 | 锁定单一客户端内部模型 | **Pi + OpenClaw + Claude + Codex + ACP 同室协作** |
| **并行改代码隔离** | 同事项串行防冲突 | `inherit` / `share` / `branch` | **原生 `git worktree` + `kill` 前未合并防误删拦截与自动合并** |
| **失速检测** | 仅支持定时复查 (`later`) | 需要定时唤醒 LLM Monitor | **内核 0-Token 确定性静默失速检测** |
| **防死循环熔断** | 线性跳数上限 (8 跳) | 无硬性跨模型熔断 | **因果跳数 TTL + 双人 A↔B 乒乓熔断 + 总轮数上限** |
| **跨厂商热切模型** | 切 Agent 重开新会话 | 仅限同平台内部会话 | **同架构原生 `--resume`/`--session` + 跨架构 Portable Handoff Packet** |

## 四大接入面（让所有智能体架构都能原生操控 Swarm）

不同智能体架构的扩展方式完全不同（例如 Pi 核心故意不内置 MCP 而使用 TypeScript Extensions；OpenClaw 原生自动加载 `.agents/skills/*/SKILL.md`；Claude/Codex/Gemini 支持 MCP；裸脚本只吐 stdout），因此 Swarmloop 在同一套本地 HTTP+JSON 内核协议上提供四种原生投影：

1. **Pi Coding Agent 原生 Extension**（`integrations/pi/swarmloop-extension.ts`）：通过 `pi.registerTool(...)` 进程内直接挂载 `swarm` 和 `swarm_board` 工具，配合 `pi --print --session <member>.pi.jsonl` 实现零消耗挂起、跨轮精确续接以及同架构 `fork` 会话文件拷贝。
2. **OpenClaw 原生 Skill + Gateway Session 驱动**（`skills/swarmloop/SKILL.md` + `adapters/agents/openclaw.ts`）：支持 `openclaw agent --session-id <swarm>-<member>` 持久化会话续接与 `openclaw agent exec` 临时隔离执行，且可直接将 `skills/swarmloop/SKILL.md` 放入 `.agents/skills/` 由 OpenClaw 发起或参与 Swarm。
3. **标准 MCP Stdio Server**（`swarmloop mcp`）：零依赖 JSON-RPC 2.0（自动适配换行 JSONL 与 `Content-Length` 两种帧格式），面向 Claude Code、Codex CLI、Gemini CLI、Cursor。
4. **零 SDK 尾部代码块回执**（```` ```swarmloop { ... } ``` ````）：任意命令行工具或脚本（DeepSeek Harness、Hermes、CodeBuddy、Bash/Python）无需任何 SDK，在最后输出附带 JSON 块即可原子完成发帖、招募、切模型、合并清理或提人类审批卡。

## 快速开始

### 1. 一键运行离线多智能体全流程演示
无需配置任何 API Key，直接体验并行 `git worktree` 编码 → `@reviewer` 审核 → 人类「批奏折」审批卡暂停/恢复 → 自动合并回 `main` → `why` 事件溯源回放：

```bash
node bin/swarmloop.ts demo
```

### 2. 启动常驻内核与本地 Web 看板
```bash
node bin/swarmloop.ts up --port 7788
# 打开浏览器访问 http://127.0.0.1:7788
```

### 3. 发起一个跨架构 Swarm
```bash
# 1. 创建 Swarm（Coordinator 用 Claude Code，或换为 pi / openclaw / codex）
node bin/swarmloop.ts init \
  --title "Auth Refactor" \
  --goal "拆分认证模块并补齐单测" \
  --workspace /path/to/your/git-repo \
  --coordinator claude

# 2. 动态招募两个并行 Pi 编码员（各自独立 git worktree）+ 一名 OpenClaw 审查员
node bin/swarmloop.ts add --swarm <swarmId> \
  --name coder --profile pi --workspace share \
  --brief "完成各自分片并在独立 worktree 提交，完成后 @reviewer" \
  --tasks "实现 JWT 签发与校验" "改造路由中间件并补测"

node bin/swarmloop.ts add --swarm <swarmId> \
  --name reviewer --profile openclaw --workspace inherit \
  --brief "审阅 @coder-1 与 @coder-2 的分支改动，确认无误后向人类发起合并审批卡"

# 3. 随时跨架构热切模型（例如把等待中的 coder-1 从 Pi 切到 Codex，自动构造 Portable Handoff Packet）
node bin/swarmloop.ts model --swarm <swarmId> --name coder-1 --profile codex --reason "quota fallback"

# 4. 审计任意 Swarm 或单轮因果链
node bin/swarmloop.ts why <swarmId>
```

## 自定义运行档案 (`~/.swarmloop/profiles.json`)

```json
{
  "pi-sonnet": {
    "driver": "pi",
    "program": "pi",
    "model": "anthropic/claude-sonnet-4-5",
    "config": { "autoExtension": true }
  },
  "openclaw-dev": {
    "driver": "openclaw",
    "program": "openclaw",
    "config": { "mode": "session", "agentId": "dev" }
  },
  "codex-review": {
    "driver": "codex",
    "program": "codex",
    "model": "gpt-5.3-codex"
  },
  "gemini": {
    "driver": "acp",
    "command": ["gemini", "--acp"]
  }
}
```

## 测试与架构守卫

```bash
node --test tests/*.test.ts
```
- `tests/boundary.test.ts`：强校验 `kernel/` 与 `protocol/` 不含任何厂商名，且纯内核模块零 I/O / 零系统时钟 / 零随机数。
- `tests/kernel.test.ts`：覆盖 `@mention` 增量游标、并发消息合并、父子归属权限、TTL 跳数熔断、双人 A↔B 乒乓熔断、0-Token 静默失速检测、事件溯源重启恢复与 `why` 因果链。
- `tests/worktree.test.ts`：真实临时 Git 仓库并发 `share` worktree 与 `branch` clone、未合并改动拦截与 `--merge` 合并清理。
- `tests/adapters.test.ts`：校验 Pi（`--session` + `fork` 会话拷贝 + `-e` 扩展）、OpenClaw（`--session-id` 与 `exec`）、Claude、Codex、Command 参数构造、MCP stdio 帧协议、Pi Extension 注册与跨架构 Portable Handoff Packet。
- `tests/e2e-swarm.test.ts`：完整端到端 HTTP + Supervisor + Worktree + 审批卡闭环。
