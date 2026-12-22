# INSTALL.md (Agent-Readable Setup Guide)

This guide is designed so any coding agent (**Pi**, **OpenClaw**, **DeepSeek Harness (`dsh`)**, **Codex**, **Claude Code**, **Gemini CLI**, **Antigravity**) can install, verify, and wire **Swarmloop** autonomously.

## 1. Prerequisites
- `node -v` must be `>= 24.0.0` (Node 24+ runs `.ts` natively with zero external runtime dependencies — no `npm install` needed!).
- `git --version` installed (required for `workspace: "share"` and `workspace: "branch"` isolation).

## 2. Verify Installation & Run Self-Tests
From the repository root:
```bash
npm test
npm run sim:stress
npm run demo
```
- `npm test` (`node --test tests/*.test.ts`) must exit `0` with **56/56 tests passing across 8 suites** (including `tests/boundary.test.ts`, P0–P3 hardening, OS sandboxing, SSE streaming, crash-safe ledger truncation, and snapshot compaction).
- `npm run sim:stress` runs **50,000 randomized fault-injection steps** across 5 seeds with `determinismVerified: true` and `0` invariant violations.
- `npm run demo` (`node bin/swarmloop.ts demo`) runs the offline multi-agent worktree + approval-card + merge + `why` walkthrough.

To run the live multi-CLI verification against real installed agent binaries (`codex`, `openclaw`, `dsh`, `pi`) under the hardened kernel/supervisor/sandbox/Stop-Hooks stack:
```bash
npm run test:live
# or: node scripts/verify-live-swarm.ts
```

## 3. Connect Your Agent Architecture

### A. Pi Coding Agent (`pi`)
- Load the native in-process extension when starting Pi interactively, or let Swarmloop inject it automatically via `-e`:
  ```bash
  pi -e /path/to/swarmloop/integrations/pi/swarmloop-extension.ts
  ```
- The extension automatically mounts all 3 kernel tools (`swarm`, `swarm_board`, `swarm_wait`) directly inside Pi's process with zero MCP overhead.
- Each Pi swarm worker receives an isolated resumable session file under `~/.swarmloop/sessions/<swarmId>--<member>.pi.jsonl`.
- Optional profile config fields: `config.autoExtension` (default `true`), `config.provider` (`--provider <name>`), `config.extraArgs` (`string[]`).

### B. OpenClaw (`openclaw`)
- Copy `skills/swarmloop/SKILL.md` into your OpenClaw workspace's `.agents/skills/swarmloop/SKILL.md` (or `<workspace>/skills/swarmloop/SKILL.md`).
- Outbound OpenClaw workers default to local resumable session mode without requiring a background Gateway daemon:
  ```bash
  openclaw agent --local --session-id swarmloop-<swarmId>-<member> --message <prompt>
  ```
- Optional profile config fields: `config.local` (default `true`; set `false` to route through a running Gateway), `config.json` (`true` to pass `--json` and extract clean assistant text), `config.agentId`, or `config.mode: "exec"` for ephemeral `openclaw agent exec` runs.

### C. DeepSeek Harness (`dsh >= 0.2.2`)
- Built-in profiles: `dsh` (`access: "edit"` -> `--permission-mode workspace-write`), `dsh-readonly` (`access: "read"` -> `--permission-mode read-only`), and `dsh-headless`.
- Swarmloop invokes `dsh headless --json --permission-mode <preset> --approval-policy never`, parses JSONL `session` / `status` (`step_end` token usage) / `final` / `error` events, and passes `--session-id <id>` automatically on Turn 2+.
- When running `dsh` inside a `workspace: "share"` Git worktree, grant access to the parent repo's shared `.git` directory via `config.addDirs: ["/path/to/repo/.git"]` (`--add-dir`).
- If using stored credentials in `~/.dsh/.credentials.yaml` rather than `DEEPSEEK_API_KEY` env vars, pass a Cordis patch overlay via `config.patch` that sets `credentials`, `authorization`, and `deepseek-account` to `disabled: false`.

### D. Codex CLI / Claude Code / Gemini CLI / Cursor (Native Drivers + MCP Mode)
- Built-in native drivers:
  - `codex`: `codex exec --json` on Turn 1, `codex exec resume --json <thread_id>` on Turn 2+.
  - `claude`: `claude -p --output-format json` on Turn 1, `--resume <session_id>` on Turn 2+.
  - `gemini-acp` / `opencode-acp` / `agy-acp`: JSON-RPC over ACP stdio.
- Or register the zero-dependency stdio MCP server (`swarm`, `swarm_board`, `swarm_wait`) in any MCP-capable client:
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

### E. Any Other CLI Agent (Zero-SDK Mode)
Add an entry to `~/.swarmloop/profiles.json` using `"driver": "command"`:
```json
{
  "my-agent": {
    "driver": "command",
    "command": ["my-agent-cli", "--cwd", "{cwd}", "--prompt", "{prompt}"]
  }
}
```
The agent only needs to print plain text (with `@member`, `@group`, or `@#channel` mentions) or append a trailing ```` ```swarmloop { ... } ``` ```` JSON receipt block.

## 4. Production Hardening & Distributed Deployment (P0–P3)
- **OS Write-Path Sandboxing (`--sandbox auto|strict|off`)**:
  - Defaults to `auto` (enforces macOS Seatbelt `sandbox-exec` or Linux `bwrap` when available; use `strict` to fail closed if unavailable, or `off` to disable).
  - Supports both standard `.git/refs` and Git `reftable` repositories. When Swarmloop's outer OS sandbox is active, `dsh` and `codex` automatically disable their redundant inner sandboxes to avoid nested `sandbox_apply` failures while preserving kernel-enforced isolation (including read-only OS enforcement for `access: "read"` profiles like `dsh-readonly`).
- **Distributed Kernel + Pull-Worker Topology**:
  - Run a kernel-only host with built-in lease/stall watchdog:
    ```bash
    swarmloop up --port 7788 --no-supervisor --watchdog-ms 1000 --snapshot-interval 100
    ```
  - Connect one or more standalone HTTP pull-workers (zero `EventSourcedStore` coupling):
    ```bash
    swarmloop worker --api http://127.0.0.1:7788 --sandbox auto --concurrency 4 --lease-ms 60000 --heartbeat-ms 20000 --poll-ms 250
    ```
- **Deterministic Stop-Hooks & Context Hygiene**:
  - `add --owns "src/api/**"` enforces file-ownership globs (including `git mv` and untracked files); dirty `share`/`branch` worktrees (`DIRTY_WORKTREE`) and mid-turn unread `@mention`s (`NEW_MENTIONS_ARRIVED`) gate premature `[done]` / `complete` calls automatically.
  - `init --max-session-tokens <N>` enables automatic session compaction rotation (`MemberSessionRotated`) with a Checkpoint Handoff Packet.
- **Crash-Safe Event Store & Live Streaming**:
  - `EventSourcedStore` atomically writes `snapshot.json` every `--snapshot-interval` events (`0` disables), fast-boots from snapshot + tail replay, falls back to full ledger replay if `snapshot.json` is corrupt/inconsistent, and safely `ftruncateSync`s power-loss truncated partial trailing lines at EOF of `ledger.jsonl` (while still throwing on mid-file corruption).
  - Ephemeral turn progress streams over `POST /v1/jobs/:id/stream`, `GET /v1/swarms/:id/streams`, and SSE `/v1/events/stream` (`event: turn_stream`) without writing to `ledger.jsonl`.

## 5. Key CLI Commands
- `swarmloop up [--port 7788] [--state-dir ~/.swarmloop] [--profiles profiles.json] [--sandbox auto|strict|off] [--snapshot-interval 100] [--no-supervisor] [--watchdog-ms 1000]` — start kernel HTTP API, Web Dashboard, optional in-process Supervisor, and optional host watchdog
- `swarmloop worker --api <url> [--worker-id <id>] [--swarm <id>] [--member <name>] [--profile <p>] [--profiles profiles.json] [--state-dir <dir>] [--sandbox auto|strict|off] [--concurrency 4] [--lease-ms 60000] [--heartbeat-ms 20000] [--poll-ms 250]` — run standalone HTTP pull-worker
- `swarmloop init --title "..." --goal "..." --workspace <repo> --coordinator <profile> [--max-session-tokens <N>] [--verify-command "<cmd>"]`
- `swarmloop add --swarm <id> --name <name> --profile <profile> --brief "..." [--workspace inherit|share|branch] [--channel <ch>] [--owns "<glob>"] [--tasks "slice 1" --tasks "slice 2"]`
- `swarmloop post --swarm <id> [--channel main] "Message with @member, @group, or @#channel"`
- `swarmloop wait --swarm <id> [--since 0] [--as <member>] [--all] [--timeout 30000]` — zero-cost reactive long-poll
- `swarmloop model --swarm <id> --name <member|group|all> --profile <newProfile> [--model <m>] [--reason "..."]`
- `swarmloop kill --swarm <id> --name <member|group> [--merge | --discard] [--verify-command "<cmd>"]`
- `swarmloop why <swarmId> [turnId]` — event-sourced causal trace
