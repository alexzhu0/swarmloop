# INSTALL.md (Agent-Readable Setup Guide — `v1.0.1`)

This guide is designed so any coding agent (**Pi**, **OpenClaw**, **DeepSeek Harness (`dsh`)**, **Codex**, **Claude Code**, **Gemini CLI**, **OpenCode**, **Antigravity**) or human operator can install, verify, and operate **Swarmloop `v1.0.1`** autonomously.

## 1. Prerequisites
- `node -v` must be `>= 24.0.0` (Node 24+ runs `.ts` natively with zero external runtime dependencies — `"dependencies": {}`, no `npm install` needed!).
- `git --version` installed with `git worktree` support (required for `workspace: "share"` and `workspace: "branch"` isolation).
- Optional static typecheck toolchain (`typescript` + `@types/node`) installed outside the repo (e.g., `../.tools` or `SWARMLOOP_TOOLS_DIR`) to run `npm run typecheck`.

## 2. Five-Minute Setup & Preflight Verification

### Optional Safe Local Symlink Installer
`scripts/install-local.sh` requires an explicit `--bin-dir <dir>` and refuses to implicitly mutate `/usr/local/bin` or `~/.local/bin`:
```bash
./scripts/install-local.sh --bin-dir "$HOME/.local/bin"
swarmloop doctor
```

### Full Self-Check Battery (from repository root)
```bash
node bin/swarmloop.ts doctor
npm run typecheck
npm test
npm run sim:stress
npm run demo
```
- `swarmloop doctor` (`--json` supported): checks `Node >= 24` native TS stripping, `git worktree`, OS sandbox smoke test (`macos-seatbelt` or Linux `bwrap`), `tsc` discovery, and installed agent CLIs.
- `npm run typecheck`: runs `tsc --noEmit` across the entire codebase (`0` errors; linked git worktrees auto-discover the main repository's sibling `.tools`).
- `npm test` (`node --test tests/*.test.ts`): exits `0` with **94/94 tests passing across 12 suites** (`boundary`, `kernel`, `worktree`, `adapters`, `hardening`, `round3`, `sim`, `e2e-swarm`, `phase1-maturity`, `webhook-callback`, `logs`, `dx-templates`).
- `npm run sim:stress`: runs **50,000 randomized fault-injection steps** across 5 seeds with `determinismVerified: true` and `0` invariant violations.
- `npm run demo` (`node bin/swarmloop.ts demo`): runs the offline multi-agent worktree + approval-card + merge + `why` walkthrough.

To run the live multi-CLI verification against real installed agent binaries (`codex`, `openclaw`, `dsh`, `pi`) under the hardened kernel/supervisor/sandbox/Stop-Hooks stack:
```bash
npm run test:live
# or: node scripts/verify-live-swarm.ts
```

## 3. Ready-to-Use Profile Templates (`examples/profiles/`)
Pass any bundled profile template directly via `--profiles` (or copy to `~/.swarmloop/profiles.json`):
- `examples/profiles/codex-dsh-openclaw.json` — `codex` Coordinator (auto-MCP) + `dsh` parallel Authors + `openclaw` Verifier + `dsh-readonly` read-only fallback with `fallbackProfile` failover chains.
- `examples/profiles/claude-codex-pi.json` — `claude` Coordinator (auto-MCP) + `pi` parallel Authors (native extension) + `codex` Verifier with `fallbackProfile` failover chains.
- `examples/profiles/local-all.json` — complete multi-architecture catalog (`codex`, `dsh`, `dsh-readonly`, `openclaw`, `pi`, `claude`, `gemini-acp`, `opencode-acp`).

Example:
```bash
node bin/swarmloop.ts up \
  --port 7788 \
  --profiles examples/profiles/codex-dsh-openclaw.json \
  --sandbox auto
```

## 4. Connect Your Agent Architecture

### A. Codex CLI & Claude Code (Native Drivers + Automatic Mid-Turn MCP)
- **Codex (`codex`)**: runs `codex exec --json` on Turn 1 and `codex exec resume --json <thread_id>` on Turn 2+. With `config.autoMcp` enabled by default (`true`), Swarmloop automatically injects `-c mcp_servers.swarmloop...` with the scoped `SWARMLOOP_API_URL`, `SWARMLOOP_TOKEN`, and `SWARMLOOP_SWARM_ID` so Codex can call `swarm`, `swarm_board`, and `swarm_wait` mid-turn.
- **Claude Code (`claude`)**: runs `claude -p --output-format json` on Turn 1 and `--resume <session_id>` (plus `--fork-session` for same-profile forks) on Turn 2+. With `config.autoMcp` enabled by default (`true`), Swarmloop writes a temporary `0600` `--mcp-config` file per turn and cleans it up on exit.
- Set `config.autoMcp: false` in a profile to opt out.

### B. Pi Coding Agent (`pi`)
- Load the native in-process extension interactively, or let Swarmloop inject it automatically via `-e` (`config.autoExtension: true`, default):
  ```bash
  pi -e /path/to/swarmloop/integrations/pi/swarmloop-extension.ts
  ```
- Mounts `swarm`, `swarm_board`, and `swarm_wait` directly in-process with zero MCP overhead, persisting resumable sessions under `~/.swarmloop/sessions/<swarmId>--<member>.pi.jsonl`.

### C. OpenClaw (`openclaw`)
- Copy `skills/swarmloop/SKILL.md` into your OpenClaw workspace's `.agents/skills/swarmloop/SKILL.md` (or `<workspace>/skills/swarmloop/SKILL.md`).
- Defaults to local resumable session mode without requiring a running Gateway daemon:
  ```bash
  openclaw agent --local --session-id swarmloop-<swarmId>-<member> --message <prompt>
  ```
- Supports `config.local` (default `true`), `config.json` (`--json` clean text extraction), `config.agentId`, and `config.mode: "exec"`.

### D. DeepSeek Harness (`dsh >= 0.2.2`)
- Built-in profiles: `dsh` (`access: "edit"` -> `--permission-mode workspace-write`), `dsh-readonly` (`access: "read"` -> `--permission-mode read-only`), and `dsh-headless`.
- Parses JSONL `session` / `step_end` (tracking both cumulative billed `inputTokens` and end-of-turn `contextInputTokens` for accurate session rotation) / `final` / `error` events, and resumes via `--session-id` on Turn 2+.
- Supports `config.addDirs` (`--add-dir`) and `config.patch` (Cordis config overlay).

### E. ACP & Standard MCP Stdio Server & Zero-SDK CLI Agents
- Built-in ACP profiles: `gemini-acp` (`gemini --acp`), `opencode-acp` (`opencode acp`), `agy-acp` (`agy acp`).
- Manual MCP registration for external clients (`swarmloop mcp`, `serverInfo.version: "1.0.1"`):
  ```json
  {
    "mcpServers": {
      "swarmloop": {
        "command": "node",
        "args": ["/path/to/swarmloop/bin/swarmloop.ts", "mcp"],
        "env": {
          "SWARMLOOP_API_URL": "http://127.0.0.1:7788"
        }
      }
    }
  }
  ```
- Any other CLI agent can use `"driver": "command"` and either emit plain `@member`/`@group`/`@#channel` text or append a trailing ```` ```swarmloop { ... } ``` ```` receipt block.

## 5. Security, Remote Auth, Webhooks & Production Hardening

- **Operator Token Remote/Mobile Auth (`--operator-token` / `operator.token`)**:
  - Binding to a non-loopback `--host` (e.g., `0.0.0.0`) automatically enables operator auth and creates a `0600` random secret at `<state-dir>/operator.token` unless `--operator-token <tok>` or `SWARMLOOP_OPERATOR_TOKEN` is explicitly provided.
  - CLI commands and pull-workers authenticate via `--operator-token <tok>` (`Authorization: Bearer <tok>`); browser/mobile dashboards and SSE streams accept `/?token=<tok>` (printed at startup).
- **Bidirectional HMAC-SHA256 Webhook Card Callbacks (`POST /v1/webhooks/cards`)**:
  - Enable with `swarmloop up --webhook-secret <secret>` (or `SWARMLOOP_WEBHOOK_SECRET`; the env var is immediately deleted after startup so child agent subprocesses cannot read it).
  - Verifies `X-Swarmloop-Signature` or `X-Hub-Signature-256` (`sha256=<hex>` or raw hex) in constant time (`503` when unconfigured, `401 INVALID_SIGNATURE` on missing/bad signature).
  - Parses Generic JSON, Feishu interactive card callbacks (object or stringified `action.value`), and Slack interactive payloads (JSON or `application/x-www-form-urlencoded` `payload=`).
- **First-Class Role Archetypes (`--archetype coordinator|author|verifier`)**:
  - Guides role-specific prompt contracts, enforces read-only OS sandboxing for `verifier`s, and exempts `verifier`s from `NEW_MENTIONS_ARRIVED` rejection so parallel review queues never discard completed audits.
- **Live SSE CLI Tailer (`swarmloop logs`)**:
  - `swarmloop logs --swarm <id> [--lines 20] [--no-follow | --follow] [--api <url>] [--operator-token <tok>]` fetches history and streams live board/turn events with gap-free snapshot reconciliation and VT control-character stripping.
- **OS Write-Path Sandboxing (`--sandbox auto|strict|off`)**:
  - Enforces macOS Seatbelt (`sandbox-exec`) or Linux `bwrap` (supporting standard `.git/refs` and Git `reftable`), automatically bypassing redundant inner sandboxes on `dsh` and `codex` when Swarmloop's outer OS sandbox is active.
- **Distributed Topology, PGID Orphan Reaper & Crash-Safe Ledger**:
  - Run `swarmloop up --no-supervisor --watchdog-ms 1000 --snapshot-interval 100` with standalone `swarmloop worker --api <url>` nodes.
  - Detached POSIX turn processes are tracked under `<state-dir>/active-procs/` and reaped (`SIGTERM` -> `SIGKILL` to `-pgid`) on startup/turn launch if `ownerPid` died via `SIGKILL` and the orphan was reparented to `ppid=1`.
  - `EventSourcedStore` writes atomic `snapshot.json` checkpoints and safely `ftruncateSync`s power-loss truncated EOF fragments in `ledger.jsonl` while still throwing on mid-file corruption.

## 6. Empirical Dogfooding & Platform Caveats
Full quantitative metrics and `why` traces for all three live cloud multi-CLI dogfooding battles live in [`docs/dogfood-log.md`](docs/dogfood-log.md):
- **Battle 1 (Self-Hosting)**: `codex` + `dsh` + `openclaw` autonomously built and merged bidirectional HMAC webhook callbacks and `swarmloop logs` (`+1,530/-4`, 0 human code edits, 84/84 tests passing at Merge Gate).
- **Battle 2 (Large OSS Repo — `RDFLib/rdflib`, 9,104 files / 130.9k LOC)**: 531 ms `share` worktree checkout, ~37 ms warm Stop-Hook `git status`, 89 new pytest tests landed (92/92 passed), 5 live cloud `MemberSessionRotated` -> `checkpoint_handoff` transitions verified.
- **Battle 3 (Live Chaos)**: Verified mid-turn `SIGKILL` pull-worker lease reclaim (~10.3s) + POSIX PGID orphan reaper (0 surviving descendants) and live Git merge-conflict auto `--abort` + sandboxed `codex` `git rebase main` self-healing recovery.

**Honest Platform Caveats**:
- Live multi-CLI cloud verification (`npm run test:live` and Battles 1–3) was executed on **macOS (Apple Silicon) with Seatbelt (`sandbox-exec`)**.
- **Linux (`bwrap`)** is verified via unit tests and dual-OS GitHub Actions CI (`ubuntu-latest` + `macos-latest` in `.github/workflows/ci.yml`), not yet via live multi-CLI cloud runs on a dedicated Linux host.
- **Windows** currently has no native OS write-path sandbox backend (`--sandbox auto` degrades to unsandboxed execution; `--sandbox strict` fails closed), has not been live-tested on a Windows host, and POSIX PGID orphan reaping applies to Unix/macOS/Linux only.

## 7. Key CLI Commands
- `swarmloop doctor [--json]` — preflight checks for Node >= 24, Git worktree, OS sandbox, TypeScript toolchain, and agent CLIs
- `swarmloop demo` — zero-API-key offline multi-agent worktree + approval-card + merge + `why` walkthrough
- `swarmloop up [--host 127.0.0.1] [--port 7788] [--operator-token <tok>] [--webhook-secret <secret>] [--state-dir ~/.swarmloop] [--profiles profiles.json] [--sandbox auto|strict|off] [--snapshot-interval 100] [--no-supervisor] [--watchdog-ms 1000]`
- `swarmloop worker --api <url> [--operator-token <tok>] [--worker-id <id>] [--swarm <id>] [--member <name>] [--profile <p>] [--profiles profiles.json] [--state-dir <dir>] [--sandbox auto|strict|off] [--concurrency 4] [--lease-ms 60000] [--heartbeat-ms 20000] [--poll-ms 250]`
- `swarmloop init --title "..." --goal "..." [--workspace .] [--coordinator pi|openclaw|claude|codex|dsh] [--max-session-tokens <N>] [--verify-command "<cmd>"]`
- `swarmloop add --swarm <id> --name <worker> --profile <profile> --brief "..." [--archetype author|verifier|coordinator] [--workspace inherit|share|branch] [--fork <member>] [--channel <ch>] [--owns "<glob>"] [--n 2] [--tasks "slice 1" --tasks "slice 2"]`
- `swarmloop post --swarm <id> [--as human|coordinator] [--channel main] "Message mentioning @member"`
- `swarmloop logs --swarm <id> [--lines 20] [--no-follow | --follow] [--api <url>] [--operator-token <tok>]`
- `swarmloop wait --swarm <id> [--since 0] [--as <member>] [--all] [--timeout 30000]`
- `swarmloop model --swarm <id> --name <member|group|all> --profile <newProfile> [--model <m>] [--reason "..."]`
- `swarmloop kill --swarm <id> --name <member|group> [--merge | --discard] [--verify-command "<cmd>"]`
- `swarmloop why <swarmId> [turnId]`
- `swarmloop mcp`
