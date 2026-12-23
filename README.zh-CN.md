[English](README.md) | **简体中文**

# Swarmloop `v1.0.0`

**跨智能体架构的便携式多智能体 Swarm 内核** —— 反推 Antigravity `/swarm` 的共享黑板、`@mention` 按需唤醒、动态招募、`#channel` 频道隔离、`swarm_wait` 零消耗长轮询与 `git worktree` 并行协作机制，并融合 `Agent-Autoloop` 的零依赖纯状态内核、事件溯源、挂起零消耗、指令数据分离与熔断护栏，让 **Pi Coding Agent、OpenClaw、DeepSeek Harness (`dsh`)、Codex CLI、Claude Code、ACP（Gemini CLI / OpenCode / Antigravity）以及任意命令行 Agent** 都能在同一个作战室里协作。

- **版本与运行时依赖**：`v1.0.0`，`0` 运行时依赖（`"dependencies": {}`，仅需 `Node >= 24`，原生执行 `.ts`）
- **静态类型与架构守卫**：`npm run typecheck`（`tsc --noEmit` 0 错误）+ `tests/boundary.test.ts` 强守护（`kernel/` 与 `protocol/` 零厂商名、纯内核模块零网络/零时钟/零子进程、`worker/pull-worker.ts` 纯 HTTP 零 `EventSourcedStore` 耦合）

## 为什么做 Swarmloop？（Swarm vs Agent-Autoloop 架构对比）

| 维度 | Agent-Autoloop | Antigravity `/swarm` | **Swarmloop `v1.0.0`** |
|---|---|---|---|
| **核心范式** | 外部事件 → 静态 `rules.json` → 单 Agent 串行回合 + 批奏折 | 复杂目标 → 动态招募角色 → 共享黑板 + `@mention` 并行协作 | **动态多智能体黑板内核 + 角色原型 + 双向审批卡 + 事件溯源账本** |
| **跨智能体架构** | 支持多 CLI，但单事项串行无共享群聊 | 锁定单一客户端内部模型 | **Pi + OpenClaw + DeepSeek Harness (`dsh`) + Codex + Claude + ACP 同室协作** |
| **角色原型与中场工具** | 单一执行器 | Coordinator / Worker | **一等角色原型 (`coordinator` / `author` / `verifier`) + `codex` / `claude` 自动注入回合内 MCP + Pi 原生 Extension** |
| **频道与编组寻址** | 无多成员频道 | `@<base>` 编组、area `#channel`、`@#channel` | **完整对等：`@<base>` 编组唤醒 & 编组 `kill`、`#main` + area `#channel` 隔离、`@#channel` 唤醒、已终止名 Tombstone 禁复用** |
| **并行改代码隔离** | 同事项串行防冲突 | `inherit` / `share` / `branch` | **原生 `git worktree` + OS 写路径沙箱 + 原子 Merge Gate（冲突自动回滚并唤醒变基）** |
| **零消耗等待与失速诊断** | 仅支持定时复查 (`later`) | `swarm_wait` + 定时唤醒 LLM Monitor | **事件驱动 `swarm_wait` 长轮询 + `swarmloop logs` 实时 SSE 追踪 + 0-Token 确定性失速诊断** |
| **防死循环与故障恢复** | 线性跳数上限 (8 跳) | 无硬性跨模型熔断 | **因果跳数 TTL + A↔B 乒乓熔断 + `fallbackProfile` 跨架构接力 + `SIGKILL` 孤儿进程组自动收割** |
| **跨厂商热切与上下文轮换** | 切 Agent 重开新会话 | 仅限同平台内部会话 | **同架构原生 `--resume`/`--session`/`--session-id` + 跨架构 Portable/Checkpoint Handoff Packet** |

## 一等驱动与五大接入面

不同智能体架构的扩展方式各不相同，Swarmloop 在同一套本地 HTTP+JSON 内核协议上提供全栈原生适配：

1. **Codex CLI & Claude Code 自动中场 MCP 注入**（`adapters/agents/codex.ts`、`adapters/agents/claude.ts`）：
   - `codex`（`exec --json` / `exec resume --json`）默认启用 `autoMcp: true`，自动通过 `-c mcp_servers.swarmloop...` 挂载内核 MCP 服务，让 Coordinator/Worker 在单轮内直接调用 `swarm`、`swarm_board`、`swarm_wait`（无需等回合结束）。
   - `claude`（`-p --output-format json --resume`）默认启用 `autoMcp: true`，自动写入 `0600` 权限临时 `--mcp-config` 并在回合结束自动清理。
2. **Pi Coding Agent 原生 Extension**（`integrations/pi/swarmloop-extension.ts` + `adapters/agents/pi.ts`）：通过 `pi.registerTool(...)` 进程内直接挂载 `swarm`、`swarm_board`、`swarm_wait` 三个工具，配合 `pi --print --session <member>.pi.jsonl` 实现零消耗挂起、跨轮精确续接、`--provider` 自定义路由以及同架构 `fork` 会话文件拷贝。
3. **OpenClaw 本地会话驱动 + 原生 Skill**（`adapters/agents/openclaw.ts` + `skills/swarmloop/SKILL.md`）：默认启用 `openclaw agent --local --session-id swarmloop-<swarm>-<member>`（无需常驻 Gateway 进程即可本地持久化会话），支持 `--model` 与 `--json` 结构化输出提取，并保留 `openclaw agent exec` 临时隔离模式。
4. **DeepSeek Harness (`dsh >= 0.2.2`) 一等驱动**（`adapters/agents/dsh.ts`）：原生调用 `dsh headless --json --permission-mode <read-only|workspace-write|danger-full-access> --approval-policy never`，自动解析 JSONL `sessionId` / `step_end` 末步上下文占用（`contextInputTokens`）与累计计费 token / `final` / `error` 事件，支持 `--session-id` 跨轮续接、`--add-dir` 与 `--patch` Cordis 配置叠加；内置 `dsh`、`dsh-readonly`、`dsh-headless` 预设。
5. **ACP + 标准 MCP Stdio Server + 零 SDK 尾部回执**：支持 ACP（`gemini --acp` / `opencode acp` / `agy acp`）、零依赖 JSON-RPC 2.0 MCP Server（`swarmloop mcp`），以及任意命令行 Agent 在末尾附带 ```` ```swarmloop { ... } ``` ```` JSON 回执块。

## 核心协议与生产级能力（v1.0.0）

- **一等角色原型（Role Archetypes）**：招募成员支持 `--archetype coordinator|author|verifier`（支持按角色自动推导默认提示词与护栏）：
  - `coordinator`：默认 `inherit` 只读协调，专注任务拆解、中场调度、审批卡与 Merge Gate 合并。
  - `author`：配合 `workspace: "share"` 独立 `git worktree` + `--owns "<glob>"` 文件所有权守卫，提交前经 Stop-Hooks 校验。
  - `verifier`：默认只读 OS 沙箱审计，并行审查多个 Author 时豁免 `NEW_MENTIONS_ARRIVED` 驳回（避免丢弃已完成的审查结论，下一轮自动唤醒处理队列中的新 `@mention`）。
- **编组寻址、分区 `#channel` 与 `swarm_wait`**：支持 `--tasks`/`--n` 编组、`@<base>` 编组唤醒 & `kill --merge`、Tombstone 禁复用、`#main` + area `#channel` 隔离、`@#channel` 唤醒、`GET /v1/swarms/:id/wait` 零轮询长轮询，以及 `[done]` 休眠与 0-Token 失速诊断。
- **Operator Token 远程/移动端鉴权**：
  - 绑定非回环地址（如 `--host 0.0.0.0`）或显式指定 `--operator-token <tok>` / `SWARMLOOP_OPERATOR_TOKEN` 时自动启用强鉴权；未显式提供时在 `<state-dir>/operator.token` 自动生成 `0600` 权限随机密钥。
  - HTTP API 支持 `Authorization: Bearer <token>`，Web 看板与 SSE 支持 `/?token=<token>`，并在启动日志直接输出已认证的 Dashboard URL。
- **双向 HMAC-SHA256 Webhook 审批卡回调**：
  - 启动 `swarmloop up --webhook-secret <secret>`（或环境变量 `SWARMLOOP_WEBHOOK_SECRET`，内核读取后立即从子进程 `process.env` 中清除以防 Agent 读取签名密钥）即可开启 `POST /v1/webhooks/cards`。
  - 恒定时间校验 `X-Swarmloop-Signature` / `X-Hub-Signature-256`（兼容 `sha256=<hex>` 与原始 hex），支持 **Generic JSON**、**飞书（Feishu）** 卡片回调（对象或字符串化 `action.value`）及 **Slack**（JSON 与 `application/x-www-form-urlencoded` `payload=`），未配置返回 `503`，篡改或缺失签名返回 `401 INVALID_SIGNATURE`。
- **实时 SSE CLI 日志追踪（`swarmloop logs`）**：
  - `swarmloop logs --swarm <id> [--lines 20] [--no-follow | --follow] [--operator-token <tok>]` 拉取历史并订阅 `/v1/events/stream`，内置无间隙 `snapshot` 增量对齐、VT 控制字符清洗与干净 `SIGINT` 退出。
- **P0–P3 生产加固全栈**：
  - **错误分类与故障切换**：精准区分 `rate_limit`（解析 `Retry-After`）、`quota_exhausted`、`timeout` 与 `fatal_crash`，按 `fallbackProfile` 构造 Portable Handoff Packet 跨架构无缝接力，内置循环切换保护。
  - **原子合并闸门（Merge Gate）**：同仓串行加锁合并；冲突时 `git merge --abort` 保持主工作区 100% 干净并自动 `@member` 唤醒变基；支持 `--verify-command` 合并前验证，失败时原子回滚。
  - **进程组（`-pid`）超时清理与 `SIGKILL` 孤儿收割**：回合子进程统一登记至 `<stateDir>/active-procs/`，超时或 `MemberKilled` 时按 `SIGTERM` → `SIGKILL` 清理整棵进程树；宿主机 Worker 异常遭 `SIGKILL` 后，重启或接管 Worker 会先校验 `ownerPid` 死亡且子进程已重挂 `ppid=1` 再精准收割孤儿进程组，防止 PID 复用误杀。
  - **分布式 HTTP Pull-Worker 与内核宿主 Watchdog**：支持 `--no-supervisor --watchdog-ms 1000` 独立回收过期租约与检测失速，并通过 `swarmloop worker` 纯 HTTP 水平扩展。
  - **崩溃安全存储与快照压缩**：`EventSourcedStore` 原子写入 `snapshot.json`（默认每 100 事件），启动时自动用 `fs.ftruncateSync` 精确截断断电导致的 `ledger.jsonl` 尾部残缺行（中段损坏坚持抛错不静默吞掉）。
  - **确定性 Stop-Hooks 与上下文轮换**：拦截 `DIRTY_WORKTREE`、`OWNERSHIP_VIOLATION` 与 `NEW_MENTIONS_ARRIVED`；支持 `init --max-session-tokens <N>` 按上下文占用（优先 `contextInputTokens`）触发 `MemberSessionRotated` + Checkpoint Handoff Packet。
  - **OS 写路径沙箱与零账本膨胀实时流**：`--sandbox auto|strict|off` 支持 macOS Seatbelt（`sandbox-exec`）与 Linux `bwrap`（含 Git `reftable` 后端）；实时思考/工具/输出流经 `/v1/events/stream` 推送至看板与 `swarmloop logs`，绝不污染 `ledger.jsonl`。
  - **确定性故障注入模拟器**：`npm run sim:stress` 在 5 组随机种子 × 10,000 步（50,000 步）下验证内核不变式与比特级确定性回放。

## 五分钟快速上手

### 1. 环境自检与离线演示
```bash
# 1. 环境体检（检查 Node >= 24、Git worktree、OS 沙箱冒烟、tsc 与已安装 Agent CLI）
node bin/swarmloop.ts doctor

# 2. 零 API Key 离线全流程演示（并行 worktree → 审核 → 批奏折审批卡 → 自动合并 → why 回放）
node bin/swarmloop.ts demo
```

### 2. （可选）安全本地链接 `swarmloop` 命令
仓库提供显式目标目录的本地安装脚本（拒绝隐式修改 `/usr/local/bin` 或 `~/.local/bin`，必须显式传入 `--bin-dir`）：
```bash
./scripts/install-local.sh --bin-dir "$HOME/.local/bin"
swarmloop doctor
```

### 3. 开箱即用的多架构档案模板（`examples/profiles/`）
直接配合 `--profiles` 启动，无需手写 JSON：
- [`examples/profiles/codex-dsh-openclaw.json`](examples/profiles/codex-dsh-openclaw.json)：`codex` Coordinator + `dsh` 并行 Author + `openclaw` Verifier（含 `dsh-readonly` 只读回退与 `fallbackProfile` 链）
- [`examples/profiles/claude-codex-pi.json`](examples/profiles/claude-codex-pi.json)：`claude` Coordinator + `pi` 并行 Author + `codex` Verifier（含 `fallbackProfile` 链）
- [`examples/profiles/local-all.json`](examples/profiles/local-all.json)：完整全架构目录（`codex`、`dsh`、`dsh-readonly`、`openclaw`、`pi`、`claude`、`gemini-acp`、`opencode-acp`）

```bash
# 启动内核 + 看板 + 预设档案（可叠加 --operator-token 与 --webhook-secret）
node bin/swarmloop.ts up \
  --port 7788 \
  --profiles examples/profiles/codex-dsh-openclaw.json \
  --sandbox auto \
  --snapshot-interval 100

# 或分布式模式：纯内核宿主 + 独立 HTTP Pull-Worker
node bin/swarmloop.ts up --host 0.0.0.0 --port 7788 --no-supervisor --watchdog-ms 1000
node bin/swarmloop.ts worker --api http://127.0.0.1:7788 --operator-token <tok> --sandbox auto --concurrency 4
```

### 4. 发起跨架构 Swarm 并实时追踪
```bash
# 1. 创建 Swarm
node bin/swarmloop.ts init \
  --title "Auth Refactor" \
  --goal "拆分认证模块并补齐单测" \
  --workspace /path/to/your/git-repo \
  --coordinator codex \
  --max-session-tokens 80000 \
  --verify-command "npm run typecheck && npm test"

# 2. 动态招募并行 Author（独立 git worktree + 路径所有权）与只读 Verifier
node bin/swarmloop.ts add --swarm <swarmId> \
  --name coder --archetype author --profile dsh --workspace share \
  --owns "src/auth/**" \
  --brief "完成各自分片并在独立 worktree 提交，完成后 @verifier" \
  --tasks "实现 JWT 签发与校验" \
  --tasks "改造路由中间件并补测"

node bin/swarmloop.ts add --swarm <swarmId> \
  --name verifier --archetype verifier --profile openclaw --workspace inherit \
  --brief "只读审阅 @coder 分支改动，确认无误后 @coordinator [verified]"

# 3. 实时 SSE 追踪黑板与 Agent 流式输出
node bin/swarmloop.ts logs --swarm <swarmId> --lines 20

# 4. 零消耗长轮询等待 / 跨架构热切 / 编组合并 / 因果回放
node bin/swarmloop.ts wait --swarm <swarmId> --since 0 --as coordinator --timeout 30000
node bin/swarmloop.ts model --swarm <swarmId> --name coder-1 --profile claude --reason "quota fallback"
node bin/swarmloop.ts kill --swarm <swarmId> --name coder --merge
node bin/swarmloop.ts why <swarmId>
```

## 真实实战 Dogfooding 战报（[`docs/dogfood-log.md`](docs/dogfood-log.md)）

在 `v1.0.0` 发布前，Swarmloop 完成了三场真机云端多 CLI 实战演练（全部记录于 [`docs/dogfood-log.md`](docs/dogfood-log.md)）：

| 实战 | 目标与规模 | 参战异构阵容 | 实测结果与沉淀修复 |
|---|---|---|---|
| **Battle 1：真正自举开发** | 用 Swarmloop 在独立 worktree 为 Swarmloop 自身开发两项生产功能（HMAC 双向 Webhook 回调 + `swarmloop logs` SSE 追踪器） | `codex` Coordinator（自动 MCP）+ `dsh`/`codex` 3 名 `share` Author + `openclaw` Verifier | **0 人工改代码全自动合入**（6 文件 `+1,530/-4`，Merge Gate `84/84` 测试通过）；暴露并根治多步计费 token 累加误轮换（新增 `contextInputTokens`）、Verifier `NEW_MENTIONS_ARRIVED` 排队误驳回与 linked worktree `.tools` 自动发现。 |
| **Battle 2：大型真实开源仓** | 9,104 个追踪文件 / 130.9k Python LOC 的 `RDFLib/rdflib`，压低轮换阈值至 `8,000` 强制触发真实云端会话轮换 | `codex` Coordinator + `dsh` / `codex` `share` Authors + `openclaw` Verifier | `share` worktree 检出 **531 ms**、热 Stop-Hook **~37 ms**；全自动交付 **89 个新 pytest 边界用例**（Merge Gate `92/92` 通过）；端到端实证 **5 次真实云端 `MemberSessionRotated` → `checkpoint_handoff`** 续接；提升 `runGitRaw` `maxBuffer` 至 `32 MB`。 |
| **Battle 3：云端混沌与故障恢复** | Chaos A：独立 `SwarmPullWorker` 运行 `dsh` 途中直接 `SIGKILL`；Chaos B：`dsh` 与 `codex` 并发改同一行制造真实 Git 合并冲突 | `SwarmPullWorker` + `dsh` + `codex`（Seatbelt 沙箱） | **两项混沌测试全部真机通过**：Chaos A 在 **10.3s** 内回收过期租约并由新 Worker 接力交付，同时发现并落地 POSIX `active-procs/` 孤儿 PGID 自动收割器（复测 0 残留子进程）；Chaos B 触发真实 `MERGE_CONFLICT` 后主仓 100% 干净回滚，自动唤醒 `codex` 在沙箱内 `git rebase main` 保留双方改动并一次合入（3/3 测试通过）。 |

## 验证体系与平台支持说明

### 完整发布验证矩阵
```bash
npm run typecheck         # tsc --noEmit（0 错误）
npm test                  # 94/94 离线单测与架构守卫（14 个测试套件）
npm run sim:stress        # 50,000 步确定性故障注入压测（determinismVerified: true，0 违背）
node bin/swarmloop.ts doctor
npm run demo              # 离线多智能体全流程演练
npm run test:live         # 真机 4 CLI（dsh / codex / openclaw / pi）全栈联调
```

- **离线测试套件（14 个套件，94/94 通过）**：`boundary`、`kernel`、`worktree`、`adapters`、`hardening`、`round3`、`sim`、`e2e-swarm`、`phase1-maturity`、`webhook-callback`、`logs`、`dx-templates`。
- **真机四 CLI 联调（`npm run test:live`，4/4 PASS）**：在真实 `EventSourcedStore` + HTTP Server + `SwarmSupervisor`（`sandboxMode: "auto"` + SSE + Stop-Hooks）+ 临时 Git 仓下验证 `dsh`、`codex`、`openclaw`、`pi` 的双轮会话续接与黑板/worktree 闭环。

### 平台实测边界（如实说明）
- **macOS（Apple Silicon / Seatbelt `sandbox-exec`）**：完整通过全部离线单测、50,000 步压测、`npm run test:live` 四 CLI 真机验证以及上述 3 场真机云端 Dogfooding 实战。
- **Linux（`bwrap` / bubblewrap）**：在 GitHub Actions `ubuntu-latest` CI（Node 24 LTS + `bubblewrap 0.11.1`）上全量通过 94/94 测试（含真实 `bwrap` 子进程沙箱拦截与 `reftable`）、50,000 步压测与 `swarmloop doctor`。
- **Windows**：暂未在真实 Windows 宿主机完成真机验证；当前无原生 Windows OS 写路径沙箱后端（`--sandbox auto` 会自动回退为非沙箱执行，`--sandbox strict` 按预期快速失败），且 POSIX PGID 孤儿进程收割仅作用于 Unix/macOS/Linux。
