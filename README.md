# Swarmloop

**跨智能体架构的便携式多智能体 Swarm 内核** —— 反推 Antigravity `/swarm` 的共享黑板、`@mention` 按需唤醒、动态招募、`#channel` 频道隔离、`swarm_wait` 零消耗长轮询与 `git worktree` 并行协作机制，并融合 `Agent-Autoloop` 的零依赖纯状态内核、事件溯源、挂起零消耗、指令数据分离与熔断护栏，让 **Pi Coding Agent、OpenClaw、DeepSeek Harness (`dsh`)、Codex CLI、Claude Code、ACP（Gemini CLI / OpenCode / Antigravity）以及任意命令行 Agent** 都能在同一个作战室里协作。

- **运行时依赖**：`0`（仅需 `Node >= 24`，原生执行 `.ts`）
- **内核边界**：`kernel/` 与 `protocol/` 零厂商名、纯逻辑模块零网络/零时钟/零子进程、`worker/pull-worker.ts` 纯 HTTP 零 `EventSourcedStore` 耦合（由 `tests/boundary.test.ts` 强制守护）

## 为什么做 Swarmloop？（Swarm vs Agent-Autoloop 架构对比）

| 维度 | Agent-Autoloop | Antigravity `/swarm` | **Swarmloop** |
|---|---|---|---|
| **核心范式** | 外部事件 → 静态 `rules.json` → 单 Agent 串行回合 + 批奏折 | 复杂目标 → 动态招募角色 → 共享黑板 + `@mention` 并行协作 | **动态多智能体黑板内核 + 批奏折审批卡 + 事件溯源账本** |
| **跨智能体架构** | 支持多 CLI，但单事项串行无共享群聊 | 锁定单一客户端内部模型 | **Pi + OpenClaw + DeepSeek Harness (`dsh`) + Codex + Claude + ACP 同室协作** |
| **频道与编组寻址** | 无多成员频道 | `@<base>` 编组、area `#channel`、`@#channel` | **完整对等：`@<base>` 编组唤醒 & 编组 `kill`、`#main` + area `#channel` 隔离、`@#channel` 唤醒、已终止名 Tombstone 禁复用** |
| **并行改代码隔离** | 同事项串行防冲突 | `inherit` / `share` / `branch` | **原生 `git worktree` + `kill` 前未合并防误删拦截与自动合并** |
| **零消耗等待与失速诊断** | 仅支持定时复查 (`later`) | `swarm_wait` + 定时唤醒 LLM Monitor | **事件驱动 `swarm_wait` 长轮询 + 内核 0-Token 确定性失速诊断（区分 `[done]` 休眠、漏 `@` 帖子 `#seq` 与失败回合）** |
| **防死循环熔断** | 线性跳数上限 (8 跳) | 无硬性跨模型熔断 | **因果跳数 TTL + 双人 A↔B 乒乓熔断 + 总轮数上限** |
| **跨厂商热切模型** | 切 Agent 重开新会话 | 仅限同平台内部会话 | **同架构原生 `--resume`/`--session`/`--session-id` + 跨架构 Portable Handoff Packet** |

## 一等驱动与四大接入面

不同智能体架构的扩展方式各不相同（Pi 使用进程内 TypeScript Extension；OpenClaw 使用本地 `--local` 会话与 `SKILL.md`；`dsh` 使用 `headless --json` JSONL 流与 Cordis `--patch`；Codex/Claude 支持结构化 JSON 与 MCP；裸脚本只吐 stdout），Swarmloop 在同一套本地 HTTP+JSON 内核协议上提供全栈原生适配：

1. **Pi Coding Agent 原生 Extension**（`integrations/pi/swarmloop-extension.ts` + `adapters/agents/pi.ts`）：通过 `pi.registerTool(...)` 进程内直接挂载 `swarm`、`swarm_board`、`swarm_wait` 三个工具，配合 `pi --print --session <member>.pi.jsonl` 实现零消耗挂起、跨轮精确续接、`--provider` 自定义路由以及同架构 `fork` 会话文件拷贝。
2. **OpenClaw 本地会话驱动 + 原生 Skill**（`adapters/agents/openclaw.ts` + `skills/swarmloop/SKILL.md`）：默认启用 `openclaw agent --local --session-id swarmloop-<swarm>-<member>`（无需常驻 Gateway 进程即可本地持久化会话），支持 `--model` 与 `--json` 结构化输出提取，并保留 `openclaw agent exec` 临时隔离模式。
3. **DeepSeek Harness (`dsh >= 0.2.2`) 一等驱动**（`adapters/agents/dsh.ts`）：原生调用 `dsh headless --json --permission-mode <read-only|workspace-write|danger-full-access> --approval-policy never`，自动解析 JSONL `sessionId` / `step_end` token 用量 / `final` / `error` 事件，支持 `--session-id` 跨轮续接、`--add-dir`（共享 worktree `.git` 元数据授权）与 `--patch` Cordis 配置叠加；内置 `dsh`、`dsh-readonly`、`dsh-headless` 三个预设。
4. **Codex / Claude / ACP + 标准 MCP Stdio Server**（`swarmloop mcp`）：Codex (`exec --json` / `exec resume --json`)、Claude (`-p --output-format json --resume`)、ACP (`gemini --acp` / `opencode acp` / `agy acp`)，以及零依赖 JSON-RPC 2.0 MCP Server（同时支持换行 JSONL 与 `Content-Length` 帧，暴露 `swarm`、`swarm_board`、`swarm_wait`）。
5. **零 SDK 尾部代码块回执**（```` ```swarmloop { ... } ``` ````）：任意命令行工具或脚本无需任何 SDK，在末尾附带 JSON 块即可原子完成发帖、招募、切模型、合并清理或提人类审批卡。

## `/swarm` 核心协议能力

- **编组前缀寻址与批量清理**：用 `--tasks` 或 `--n` 招募 `coder-1`、`coder-2` 后，发帖 `@coder` 会自动唤醒组内所有未终止成员；`swarmloop kill --name coder --merge` 会逐个校验父子权限、合并清理工作区并终止全组；已终止成员名进入 Tombstone 集合不可复用。
- **分区频道（Scoped `#channel`）**：默认存在 `#main` 频道；可通过 HTTP/MCP `action: "channel"` 执行 `create` / `subscribe` / `unsubscribe` / `archive` / `list`。Worker 仅接收 `#main`、已订阅频道以及直接 `@` 自己的帖子；Helper 自动继承父 Worker 的非 `#main` 频道；`@#channel` 唤醒该频道所有订阅者与 Coordinator（拒绝 `@#main`、未知或已归档频道）。
- **零消耗响应式等待（`swarm_wait`）**：`GET /v1/swarms/:id/wait` 直接挂载在 `store.subscribe(...)` 上（零轮询），有匹配新帖立刻返回，否则挂起直至事件到达或 30s 上限。CLI 可直接运行 `swarmloop wait --swarm <id> --since <seq> [--as <member>] [--all] [--timeout 30000]`。
- **0-Token 静默失速诊断与 `[done]` 休眠**：当 Coordinator 最新帖子以 `[done]` 开头且无 `@mention` 时，内核判定为正常休眠不误报；否则精准诊断并引用 `#seq` 报告漏 `@` 的 Worker 帖子、最近失败回合或整体静默失速。

## 生产级加固能力（P0–P3）

- **P0 容错、租约拉取与崩溃安全存储**：
  - **错误分类与自动故障切换**：精准区分 `rate_limit`（解析 `Retry-After`）、`quota_exhausted`、`timeout` 与 `fatal_crash`；限流/超时自动回卷游标（零丢 `@mention`），按 `fallbackProfile` 构造 Portable Handoff Packet 跨架构无缝接力，并内置循环故障切换保护与崩溃重试上限升级。
  - **原子合并闸门（Merge Gate）**：对同一仓库的并发 worktree 合并自动串行加锁；冲突时 `git merge --abort` 保持主工作区 100% 干净并自动 `@member` 唤醒变基；支持 `--verify-command` 合并前验证，失败时原子回滚并清理未追踪产物。
  - **进程组（`-pid`）超时清理**：区分流式静默超时与总墙钟超时，超时或 `MemberKilled` 时按 `SIGTERM` → `SIGKILL` 清理整棵子进程树，零孤儿孙进程。
  - **分布式 HTTP Pull-Worker 与内核宿主 Watchdog**：通过 `/v1/jobs/claim`、`/heartbeat`、`/complete`、`/fail`、`/stream` 支持独立 `swarmloop worker` 水平扩展；内核支持 `--no-supervisor --watchdog-ms 1000` 独立回收过期租约与检测静默失速。
  - **快照压缩与断电尾部恢复**：`EventSourcedStore` 支持原子写入 `snapshot.json`（`--snapshot-interval`，默认每 100 事件）实现快照 + 尾部增量极速启动，并在启动时自动检测断电导致的 `ledger.jsonl` 尾部残缺行并用 `fs.ftruncateSync` 精确截断至上一个完整换行符（同时对文件中段损坏坚持直接抛错，绝不静默掩盖真实数据损坏）。
- **P1 确定性 Stop-Hooks 与上下文轮换**：
  - **原子 Stop-Hooks 校验**：在 Supervisor 与 HTTP 边界（`post` 中的 `[done]` 声明、`complete`、`/v1/jobs/:id/complete`）统一拦截未提交脏工作区（`DIRTY_WORKTREE`）、`--owns` 文件所有权越界（含 `git mv` 与未追踪文件，`OWNERSHIP_VIOLATION`）以及回合期间新到达的未读 `@mention`（`NEW_MENTIONS_ARRIVED`），驳回后带诊断信息自动重试。
  - **会话膨胀自动轮换**：通过 `init --max-session-tokens <N>` 触发 `MemberSessionRotated`，自动开启新会话并注入含任务 brief、近期进度、`git diffStat` 与未读增量的 Checkpoint Handoff Packet。
- **P2 OS 写路径沙箱与实时 SSE 流式遥测**：
  - **OS 内核级写路径隔离（`--sandbox auto|strict|off`）**：macOS 下基于 Seatbelt（`sandbox-exec`）、Linux 下基于 `bwrap`（兼容标准 `.git/refs` 与 Git `reftable` 后端），物理限制 `inherit` 及只读档案（如 `dsh-readonly`）成员只读、`share` 成员仅可写入自身 worktree 与窄化 `.git` 元数据、`branch` 成员仅可写入独立克隆；外层 OS 沙箱启用时自动避免 `dsh`/`codex` 嵌套沙箱冲突。
  - **零账本膨胀实时流（SSE）**：通过 `POST /v1/jobs/:id/stream`、`GET /v1/swarms/:id/streams` 与 `/v1/events/stream`（`event: turn_stream`）实时推送 `dsh` / `codex` / `acp` 及通用驱动的增量思考、工具调用与输出片段，仅驻留每 Swarm 有界环形缓冲区，绝不写入 `ledger.jsonl`，并在本地 Web 看板实时渲染。
- **P3 确定性故障注入模拟器**：
  - 内置确定性伪随机模拟器（`sim/`，`npm run sim:stress`），在 5 组随机种子 × 10,000 步（共 50,000 步）下注入断网、限流、租约过期、崩溃、Stop-Hook 驳回与快照重启，端到端验证内核不变式与比特级确定性回放。

## 快速开始

### 1. 一键运行离线多智能体全流程演示
无需配置任何 API Key，直接体验并行 `git worktree` 编码 → `@reviewer` 审核 → 人类「批奏折」审批卡暂停/恢复 → 自动合并回 `main` → `why` 事件溯源回放：

```bash
node bin/swarmloop.ts demo
```

### 2. 启动常驻内核与本地 Web 看板
```bash
# 单机一体化模式（内核 HTTP + 内置 Supervisor + Web 看板 + OS 写路径沙箱）
node bin/swarmloop.ts up --port 7788 --sandbox auto --snapshot-interval 100
# 打开浏览器访问 http://127.0.0.1:7788

# 或分布式拆分模式：纯内核宿主 + 独立 HTTP Pull-Worker 节点
node bin/swarmloop.ts up --port 7788 --no-supervisor --watchdog-ms 1000
node bin/swarmloop.ts worker --api http://127.0.0.1:7788 --sandbox auto --concurrency 4
```

### 3. 发起一个跨架构 Swarm
```bash
# 1. 创建 Swarm（Coordinator 可选 pi / openclaw / dsh / codex / claude；可配置会话轮换阈值与合并验证命令）
node bin/swarmloop.ts init \
  --title "Auth Refactor" \
  --goal "拆分认证模块并补齐单测" \
  --workspace /path/to/your/git-repo \
  --coordinator codex \
  --max-session-tokens 80000 \
  --verify-command "npm test"

# 2. 动态招募两个并行 dsh/pi 编码员（各自独立 git worktree，可用 --owns 限定可修改路径）+ 一名 Codex 审查员
node bin/swarmloop.ts add --swarm <swarmId> \
  --name coder --profile dsh --workspace share \
  --owns "src/auth/**" \
  --brief "完成各自分片并在独立 worktree 提交，完成后 @reviewer" \
  --tasks "实现 JWT 签发与校验" \
  --tasks "改造路由中间件并补测"

node bin/swarmloop.ts add --swarm <swarmId> \
  --name reviewer --profile codex --workspace inherit \
  --brief "审阅 @coder 的分支改动，确认无误后向人类发起合并审批卡"

# 3. 零消耗阻塞等待新消息到达
node bin/swarmloop.ts wait --swarm <swarmId> --since 0 --as coordinator --timeout 30000

# 4. 随时跨架构热切模型（自动构造 Portable Handoff Packet）
node bin/swarmloop.ts model --swarm <swarmId> --name coder-1 --profile openclaw --reason "quota fallback"

# 5. 编组合并并清理整组 coder-* 工作区
node bin/swarmloop.ts kill --swarm <swarmId> --name coder --merge

# 6. 审计任意 Swarm 或单轮因果链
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
  "openclaw-local": {
    "driver": "openclaw",
    "program": "openclaw",
    "config": { "mode": "session", "local": true, "json": true }
  },
  "dsh-worktree": {
    "driver": "dsh",
    "program": "dsh",
    "config": { "access": "edit", "addDirs": ["/path/to/repo/.git"] }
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

## 测试、故障注入压测与真机多 CLI 实测

### 离线单测与架构守卫（56/56 通过，8 个测试套件）
```bash
npm test
# 等价于：node --test tests/*.test.ts
```
- `tests/boundary.test.ts`：强校验 `package.json` 零运行时依赖、`kernel/` 与 `protocol/` 零厂商名、纯内核模块零 I/O / 零系统时钟 / 零随机数、`worker/pull-worker.ts` 零 `EventSourcedStore` 耦合。
- `tests/kernel.test.ts`：覆盖 `@mention` 增量游标、编组 `@<base>` 与编组 `kill`、Tombstone 禁复用、`#channel` 隔离与 `@#channel` 唤醒、`waitForBoard` 零消耗长轮询、`[done]` 休眠与 0-Token 失速诊断、TTL / 乒乓熔断、会话轮换、事件溯源与 `why` 因果链。
- `tests/worktree.test.ts`：真实临时 Git 仓库并发 `share` worktree 与 `branch` clone、未合并改动拦截、`--merge` 并发串行合并与冲突变基恢复。
- `tests/adapters.test.ts`：校验 `dsh`（参数构造、外层沙箱嵌套规避与 JSONL 流解析）、`pi`（`--session` / `--provider` / `fork` / `-e` 扩展 / 轮换会话名）、`openclaw`（`--local` / `--model` / `--json` / `exec`）、`claude`、`codex`（含外层沙箱嵌套规避）、MCP stdio 与 Pi Extension。
- `tests/hardening.test.ts`：覆盖 P0/P1 生产加固 —— 错误分类与 `Retry-After`、自动故障切换与循环保护、原子合并冲突回滚与 `verifyCommand` 清理、`-pid` 进程组超时清理、HTTP 租约拉取与独立 `SwarmPullWorker` 生命周期、Stop-Hooks（`DIRTY_WORKTREE` / `OWNERSHIP_VIOLATION` / `NEW_MENTIONS_ARRIVED`）与会话轮换 Checkpoint Handoff。
- `tests/round3.test.ts`：覆盖 P2/P0 深入验证 —— macOS Seatbelt / Linux `bwrap`（含 `reftable` 后端）真实子进程写路径隔离、HTTP/SSE 实时流式遥测与 Web 看板渲染、`snapshot.json` 原子压缩与回退、断电截断 `ledger.jsonl` 尾部残缺行 `ftruncateSync` 恢复（及中段损坏抛错守护）、以及 `--no-supervisor --watchdog-ms` 宿主看门狗。
- `tests/sim.test.ts` & `npm run sim:stress`：确定性故障注入模拟器单测（25,000 步）及全量 5-seed × 10,000 步（50,000 步）压力测试（`determinismVerified: true`，0 不变式违背）：
  ```bash
  npm run sim:stress
  ```
- `tests/e2e-swarm.test.ts`：完整端到端 HTTP + Supervisor + Worktree + 审批卡闭环。

### 真机四 CLI 联调验证 (`npm run test:live`)
`scripts/verify-live-swarm.ts` 通过真实 `EventSourcedStore` + `startKernelHttpServer` + `SwarmSupervisor`（启用默认 `sandboxMode: "auto"`、实时 SSE 流与 Stop-Hooks）+ 真实临时 Git 仓库（`share` worktree）端到端实测全部 4 个真实已安装 CLI 二进制：

```bash
npm run test:live
# 或直接执行：node scripts/verify-live-swarm.ts
```

实测结果矩阵（4/4 PASS）：

| CLI | 版本 | 执行模式 | Turn 1 实测 | Turn 2 会话续接 | Worktree / 黑板交接 | 耗时 |
|---|---|---|---|---|---|---|
| `dsh` | `0.3.0-rc.4` | `live-cloud-llm` | PASS（在 Seatbelt 沙箱 `share` worktree 写入并提交 `multiply.ts`） | PASS（`--session-id` 成功回忆 `DSH-TAG-719`） | PASS（`share` worktree → `@reviewer` → 合并回 `main`） | ~37.2s |
| `codex` | `codex-cli 0.179.0-alpha.5.1` | `live-cloud-llm` | PASS（持久化 `thread_id`） | PASS（`exec resume` 成功回忆 `CODEX-TAG-304`） | PASS（`inherit` 审阅分支 → `@coordinator [done]`） | ~34.2s |
| `openclaw` | `OpenClaw 2026.12.7` | `live-cloud-llm` | PASS（`--local --json` 直连 DeepSeek） | PASS（`--session-id` 成功回忆 `CLAW-ALPHA-88`） | PASS（黑板 `@claw` 唤醒 + 结构化 JSON 提取） | ~24.4s |
| `pi` | `1.11.0` | `real-binary + local-loopback-llm` | PASS（`-e swarmloop-extension.ts` 真实调用 `swarm_board` HTTP API） | PASS（`.pi.jsonl` 回放 `PI-ORION-42`） | PASS（挂载 3 个工具，0 重复发帖） | ~0.7s |
