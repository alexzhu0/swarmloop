# INSTALL.md (Agent-Readable Setup Guide)

This guide is designed so any coding agent (**Pi**, **OpenClaw**, **DeepSeek Harness (`dsh`)**, **Codex**, **Claude Code**, **Gemini CLI**, **Antigravity**) can install, verify, and wire **Swarmloop** autonomously.

## 1. Prerequisites
- `node -v` must be `>= 24.0.0` (Node 24+ runs `.ts` natively with zero external runtime dependencies — no `npm install` needed!).
- `git --version` installed (required for `workspace: "share"` and `workspace: "branch"` isolation).

## 2. Verify Installation & Run Self-Tests
From the repository root:
```bash
node --test tests/*.test.ts
node bin/swarmloop.ts demo
```
Both commands must exit `0` with zero failures (23/23 tests including `tests/boundary.test.ts`).

To run the live multi-CLI verification against real installed agent binaries (`codex`, `openclaw`, `dsh`, `pi`):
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

## 4. Key CLI Commands
- `swarmloop up [--port 7788]` — start kernel HTTP API, Supervisor, and Web Dashboard
- `swarmloop init --title "..." --goal "..." --workspace <repo> --coordinator <profile>`
- `swarmloop add --swarm <id> --name <name> --profile <profile> --brief "..." [--workspace inherit|share|branch] [--channel <ch>] [--tasks ...]`
- `swarmloop post --swarm <id> [--channel main] "Message with @member, @group, or @#channel"`
- `swarmloop wait --swarm <id> [--since 0] [--as <member>] [--all] [--timeout 30000]` — zero-cost reactive long-poll
- `swarmloop kill --swarm <id> --name <member|group> [--merge | --discard]`
- `swarmloop why <swarmId> [turnId]` — event-sourced causal trace
