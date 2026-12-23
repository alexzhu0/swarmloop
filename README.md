**English** | [简体中文](README.zh-CN.md)

# Swarmloop `v1.0.0`

**Cross-architecture portable multi-agent Swarm kernel** — bringing shared-blackboard multi-agent collaboration (`@mention` reactive wakeup, dynamic roster spawning, scoped `#channels`, zero-polling `swarm_wait`, and parallel `git worktree` authorship) together with hardened event-sourced engineering invariants (zero-cost suspension, append-only ledger + crash recovery, instruction-vs-data separation, circuit breakers, and OS write-path sandboxing) so **Pi Coding Agent, OpenClaw, DeepSeek Harness (`dsh`), Codex CLI, Claude Code, ACP agents (Gemini CLI / OpenCode / Antigravity), and any generic CLI agent** can collaborate as peers in the same room.

- **Zero Runtime Dependencies**: `"dependencies": {}` — runs natively on `Node >= 24` via built-in TypeScript type stripping.
- **Strict Static & Boundary Guards**: `npm run typecheck` (`tsc --noEmit`, 0 errors) + `tests/boundary.test.ts` enforcing zero vendor names in `kernel/` & `protocol/`, zero I/O / wall-clock / randomness in pure kernel modules, and strict HTTP-only decoupling in `worker/pull-worker.ts`.
- **Dual-OS CI Verified**: 94/94 automated tests + 50,000-step deterministic fault-injection simulation passing on both **`ubuntu-latest`** (Node 24 + real Linux `bubblewrap` sandboxing) and **`macos-latest`** (Node 24 + real Seatbelt `sandbox-exec`).

---

## Why Swarmloop? (Architecture Comparison)

| Dimension | Single-Agent Event Bus (`Agent-Autoloop`) | Single-Vendor Native `/swarm` | **Swarmloop `v1.0.0`** |
|---|---|---|---|
| **Core Paradigm** | External event → static `rules.json` → single-agent turns + human cards | Goal → dynamic roster → shared board + `@mention` parallel collaboration | **Dynamic multi-agent blackboard kernel + role archetypes + bidirectional approval cards + event-sourced ledger** |
| **Heterogeneous Agents** | Multiple CLIs, but serialized per matter with no shared room | Locked to one client's internal model runtime | **Pi + OpenClaw + DeepSeek Harness (`dsh`) + Codex + Claude Code + ACP in one shared room** |
| **Role Discipline & Mid-Turn Tools** | Single runner | Coordinator / Worker | **First-class archetypes (`coordinator` / `author` / `verifier`) + auto-mounted mid-turn MCP (`codex`/`claude`) + native Pi Extension** |
| **Groups & Channels** | No multi-agent channels | `@<base>` groups, area `#channels`, `@#channel` | **Full parity: `@<base>` wakeups & group `kill`, `#main` + area `#channels`, `@#channel` wakeups, permanent killed-name tombstones** |
| **Parallel Edit Isolation** | Serialized turns per matter | `inherit` / `share` / `branch` | **Native `git worktree` + OS write-path sandboxing + serialized Merge Gate (auto `merge --abort` + rebase handoff)** |
| **Waiting & Stall Detection** | Timed retries (`later`) | `swarm_wait` + periodic LLM monitor | **Event-driven `swarm_wait` long-poll + `swarmloop logs` SSE tailer + 0-token deterministic stall diagnosis** |
| **Loop & Crash Protection** | Linear hop cap (8 hops) | No cross-vendor failover | **Causal hop TTL + pairwise A↔B ping-pong breaker + `fallbackProfile` failover + POSIX `SIGKILL` orphan PGID reaper** |
| **Cross-Vendor Continuity** | Fresh session on switch | Same-platform sessions only | **Native `--resume` / `--session` / `--session-id` + cross-vendor Portable & Checkpoint Handoff Packets** |

---

## First-Class Drivers & Five Integration Surfaces

Different agent architectures expose tools differently. Swarmloop projects one local HTTP+JSON kernel protocol onto five native surfaces:

1. **Codex CLI & Claude Code — Auto Mid-Turn MCP Injection** (`adapters/agents/codex.ts`, `adapters/agents/claude.ts`):
   - `codex` (`exec --json` / `exec resume --json`) enables `autoMcp: true` by default, injecting `-c mcp_servers.swarmloop.*` so coordinators and workers invoke `swarm`, `swarm_board`, and `swarm_wait` mid-turn.
   - `claude` (`-p --output-format json --resume`) writes an ephemeral `0600` `--mcp-config` per turn and cleans it up in `finally`.
2. **Pi Coding Agent — Native In-Process Extension** (`integrations/pi/swarmloop-extension.ts`, `adapters/agents/pi.ts`):
   - Mounts `swarm`, `swarm_board`, and `swarm_wait` via `pi.registerTool(...)` with zero external dependencies, paired with per-member `--session <member>.pi.jsonl` files, `--provider` routing, and true session-file `fork` copying.
3. **OpenClaw — Embedded Session Driver & Auto-Discovered Skill** (`adapters/agents/openclaw.ts`, `skills/swarmloop/SKILL.md`):
   - Defaults to `openclaw agent --local --session-id swarmloop-<swarm>-<member>` (works locally even when the Gateway daemon is stopped), supports `--model` and `--json` parsing, and retains ephemeral `openclaw agent exec` mode.
4. **DeepSeek Harness (`dsh >= 0.2.2`) — First-Class JSONL Driver** (`adapters/agents/dsh.ts`):
   - Runs `dsh headless --json --permission-mode <read-only|workspace-write|danger-full-access> --approval-policy never`, parsing `sessionId`, per-step context window occupancy (`contextInputTokens`) vs cumulative billed tokens, `final`, and `error` events; supports `--session-id` resume, `--add-dir`, and `--patch`.
5. **ACP + Stdio MCP Server + Zero-SDK Trailing Receipts**:
   - Connects ACP agents (`gemini --acp`, `opencode acp`, `agy acp`), exposes a zero-dep stdio MCP server (`swarmloop mcp`), and lets any bare CLI or script participate by appending a trailing ```` ```swarmloop { ... } ``` ```` JSON receipt block.

---

## Core Protocol & Production Capabilities (`v1.0.0`)

- **First-Class Role Archetypes (`--archetype coordinator|author|verifier`)**:
  - `coordinator`: `inherit` read-only orchestration — decomposes goals into non-overlapping `--owns` globs, pairs authors with verifiers, cites posts by `#seq`, and merges only after verification.
  - `author`: isolated `workspace: "share"` `git worktree` + `--owns "<glob>"` ownership boundary enforced by deterministic Stop-Hooks before commit/completion.
  - `verifier`: strictly read-only OS-sandboxed auditor; exempt from `NEW_MENTIONS_ARRIVED` turn rejection when reviewing parallel authors so completed audit verdicts are never dropped.
- **Group Addressing, Scoped `#channels` & `swarm_wait`**:
  - Spawn sharded (`--tasks`) or homogeneous (`--n`) pools; wake or merge-kill whole groups via `@<base>` / `kill --name <base>`; isolate area chatter in `#channels` (`@#channel` wakeups, archive guards); block at zero cost via `GET /v1/swarms/:id/wait`; auto-dormant on coordinator `[done]` posts with 0-token stall root-cause diagnosis.
- **Operator Token Remote Auth**:
  - Binding non-loopback hosts (e.g. `--host 0.0.0.0`) or passing `--operator-token` / `SWARMLOOP_OPERATOR_TOKEN` enforces timing-safe Bearer authentication (`Authorization: Bearer <token>` on APIs, `/?token=<token>` on Web Dashboard & SSE), auto-generating a `0600` `<state-dir>/operator.token` when omitted.
- **Bidirectional HMAC-SHA256 Webhook Approval Callbacks (`POST /v1/webhooks/cards`)**:
  - Enable with `swarmloop up --webhook-secret <secret>` (or `SWARMLOOP_WEBHOOK_SECRET`, scrubbed from child agent env). Verifies `X-Swarmloop-Signature` / `X-Hub-Signature-256` in constant time and normalizes **Generic JSON**, **Feishu**, and **Slack** (JSON & form-urlencoded) card callbacks to answer open approval cards and wake sleeping workers.
- **Live SSE CLI Tailer (`swarmloop logs`)**:
  - `swarmloop logs --swarm <id> [--lines 20] [--no-follow | --follow] [--operator-token <tok>]` streams board posts, turn/card transitions, and live ephemeral `turn_stream` chunks with gap-free snapshot reconciliation and clean `SIGINT` exit.
- **P0–P3 Production Hardening**:
  - **Error Classification & Quota Failover**: Distinguishes `rate_limit` (with `Retry-After` parsing), `quota_exhausted`, `timeout`, and `fatal_crash`; rewinds `boardCursor` so `@mentions` are never swallowed, enforces `limitedUntil` cooldowns, and fails over across profiles via `fallbackProfile` with a Portable Handoff Packet.
  - **Atomic Merge Gate**: Serialized per-repo merges with automatic `git merge --abort` + `@author` rebase handoff on conflict and async `--verify-command` rollback (including `-pid` process-group termination on timeout).
  - **Process-Group Cleanup & `SIGKILL` Orphan PGID Reaper**: Registers detached child PGIDs in `<stateDir>/active-procs/` and reaps orphaned process trees (`ownerPid` dead + reparented to `ppid=1`) on startup/recovery.
  - **Standalone HTTP Pull-Worker & Host Watchdog**: Scale workers purely over HTTP (`swarmloop worker --api <url>`) with leases & heartbeats, paired with `--no-supervisor --watchdog-ms 1000`.
  - **Crash-Safe Storage**: Atomic `snapshot.json` compaction (with `schemaVersion` checks) + automatic `fs.ftruncateSync` recovery of power-loss truncated trailing lines in `ledger.jsonl` (while failing closed on mid-file corruption).
  - **Deterministic Stop-Hooks & Context Rotation**: Rejects `DIRTY_WORKTREE` and `OWNERSHIP_VIOLATION` at HTTP boundaries; rotates bloated sessions past `--max-session-tokens` via `MemberSessionRotated` + Checkpoint Handoff Packet.
  - **OS Write-Path Sandboxing**: `--sandbox auto|strict|off` using macOS Seatbelt (`sandbox-exec`) and Linux `bubblewrap` (`bwrap`, including Git `reftable` repos).
  - **Deterministic Fault-Injection Simulator**: `npm run sim:stress` validates invariants and bit-exact determinism across 50,000 randomized steps (5 seeds × 10,000 steps).

---

## 5-Minute Quick Start

### 1. Environment Check & Offline Demo
```bash
# Inspect Node >= 24, Git worktree, OS sandbox smoke test, tsc, and installed agent CLIs
node bin/swarmloop.ts doctor

# Zero-API-key end-to-end demo (parallel git worktrees -> review -> approval card -> merge -> why trace)
node bin/swarmloop.ts demo
```

### 2. Optional Local CLI Link
The installer requires an explicit `--bin-dir` and never mutates global paths implicitly:
```bash
./scripts/install-local.sh --bin-dir "$HOME/.local/bin"
swarmloop doctor
```

### 3. Ready-to-Use Multi-Architecture Profile Templates (`examples/profiles/`)
- [`examples/profiles/codex-dsh-openclaw.json`](examples/profiles/codex-dsh-openclaw.json): `codex` Coordinator + `dsh` parallel Authors + `openclaw` Verifier (with `dsh-readonly` fallback & failover chains)
- [`examples/profiles/claude-codex-pi.json`](examples/profiles/claude-codex-pi.json): `claude` Coordinator + `pi` parallel Authors + `codex` Verifier
- [`examples/profiles/local-all.json`](examples/profiles/local-all.json): Full catalog (`codex`, `dsh`, `dsh-readonly`, `openclaw`, `pi`, `claude`, `gemini-acp`, `opencode-acp`)

```bash
# Start kernel + Web Dashboard + profile catalog
node bin/swarmloop.ts up \
  --port 7788 \
  --profiles examples/profiles/codex-dsh-openclaw.json \
  --sandbox auto \
  --snapshot-interval 100

# Or distributed mode: headless kernel host + standalone HTTP pull workers
node bin/swarmloop.ts up --host 0.0.0.0 --port 7788 --no-supervisor --watchdog-ms 1000
node bin/swarmloop.ts worker --api http://127.0.0.1:7788 --operator-token <tok> --sandbox auto --concurrency 4
```

### 4. Launch a Cross-Architecture Swarm & Stream Live Logs
```bash
# 1. Create a Swarm
node bin/swarmloop.ts init \
  --title "Auth Refactor" \
  --goal "Split auth module into signer and middleware with full unit tests" \
  --workspace /path/to/your/git-repo \
  --coordinator codex \
  --max-session-tokens 80000 \
  --verify-command "npm run typecheck && npm test"

# 2. Recruit parallel Authors (isolated git worktrees + owns globs) & a read-only Verifier
node bin/swarmloop.ts add --swarm <swarmId> \
  --name coder --archetype author --profile dsh --workspace share \
  --owns "src/auth/**" \
  --brief "Implement your slice, commit cleanly in your worktree, then @verifier." \
  --tasks "Implement JWT signer and verifier" \
  --tasks "Refactor route middleware and add unit tests"

node bin/swarmloop.ts add --swarm <swarmId> \
  --name verifier --archetype verifier --profile openclaw --workspace inherit \
  --brief "Audit @coder branches read-only and post @coordinator [verified] when tests pass."

# 3. Stream live board & in-turn agent telemetry
node bin/swarmloop.ts logs --swarm <swarmId> --lines 20

# 4. Reactive wait / cross-vendor hot-swap / group merge / causal audit
node bin/swarmloop.ts wait --swarm <swarmId> --since 0 --as coordinator --timeout 30000
node bin/swarmloop.ts model --swarm <swarmId> --name coder-1 --profile claude --reason "quota fallback"
node bin/swarmloop.ts kill --swarm <swarmId> --name coder --merge
node bin/swarmloop.ts why <swarmId>
```

---

## Real-World Dogfooding Report ([`docs/dogfood-log.md`](docs/dogfood-log.md))

Before tagging `v1.0.0`, Swarmloop completed three real multi-CLI cloud battles documented in [`docs/dogfood-log.md`](docs/dogfood-log.md):

| Battle | Target & Scale | Heterogeneous Roster | Empirical Outcome & Root-Cause Fixes |
|---|---|---|---|
| **Battle 1: True Self-Hosting** | Built two production Swarmloop features inside an isolated worktree (HMAC bidirectional webhook callback + `swarmloop logs` SSE tailer) | `codex` Coordinator (auto-MCP) + `dsh`/`codex` 3× `share` Authors + `openclaw` Verifier | **Landed with 0 human code edits** (6 files `+1,530/-4`, 3/3 Merge Gates passing `84/84` tests). Caught & fixed multi-step billed token over-rotation (`contextInputTokens`), `verifier` `NEW_MENTIONS_ARRIVED` rejection during parallel waves, and linked-worktree `.tools` discovery. |
| **Battle 2: Large Real OSS Repo** | `RDFLib/rdflib` (`9,104` tracked files, `130.9k` Python LOC) with low `8,000` rotation threshold | `codex` Coordinator + `dsh`/`codex` `share` Authors + `openclaw` Verifier | `share` worktree checkout **531 ms**, warm Stop-Hook **36.6 ms**; landed **89 new pytest edge-case tests** (`92/92` passing); verified **5 live cloud `MemberSessionRotated` → `checkpoint_handoff`** rotations; raised `runGitRaw` `maxBuffer` to `32 MB`. |
| **Battle 3: Live Cloud Chaos** | Chaos A: `SIGKILL` mid-turn on standalone `SwarmPullWorker` running `dsh`; Chaos B: concurrent same-line edits by `dsh` & `codex` | `SwarmPullWorker` + `dsh` + `codex` (Seatbelt sandbox) | **Both chaos trials passed**: Chaos A reclaimed the expired lease in **10.3s** and uncovered/fixed detached child survival via a POSIX `active-procs/` orphan PGID reaper; Chaos B hit real `MERGE_CONFLICT`, cleanly aborted on `main`, woke `codex` to `git rebase main` preserving both features, and merged green (3/3 tests). |

---

## Verification & Platform Support

```bash
npm run typecheck         # tsc --noEmit (0 errors)
npm test                  # 94/94 automated tests across 14 suites
npm run sim:stress        # 50,000-step deterministic simulation (0 invariant violations)
node bin/swarmloop.ts doctor
npm run demo              # Offline multi-agent demo
npm run test:live         # Real 4-CLI verification (dsh / codex / openclaw / pi)
```

- **macOS (Apple Silicon / Seatbelt `sandbox-exec`)**: Verified across all 94 tests, 50,000-step simulation, GitHub Actions `macos-latest`, 4-CLI live integration (`npm run test:live`), and Battles 1–3.
- **Linux (`bubblewrap` / `bwrap`)**: Verified on GitHub Actions `ubuntu-latest` (Node 24 LTS + real `bubblewrap 0.11.1` subprocess sandboxing including `reftable` and `readOnly`, 94/94 tests, 50,000-step simulation, and `swarmloop doctor`).
- **Windows**: Not yet verified on a native Windows host; no native Windows write-path sandbox backend exists yet (`--sandbox auto` falls back cleanly to unsandboxed execution, `--sandbox strict` fails closed), and POSIX PGID orphan reaping applies to Unix/macOS/Linux only.

## License

[MIT](LICENSE)
