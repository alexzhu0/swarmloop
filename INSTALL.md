# INSTALL.md (Agent-Readable Setup Guide)

This guide is designed so any coding agent (**Pi**, **OpenClaw**, **Claude Code**, **Codex**, **Gemini CLI**, **Antigravity**) can install, verify, and wire **Swarmloop** autonomously.

## 1. Prerequisites
- `node -v` must be `>= 24.0.0` (Node 24+ runs `.ts` natively with zero external dependencies — no `npm install` needed!).
- `git --version` installed (required for `workspace: "share"` and `workspace: "branch"` isolation).

## 2. Verify Installation & Run Offline Self-Test
From the repository root:
```bash
node --test tests/*.test.ts
node bin/swarmloop.ts demo
```
Both commands must exit `0` with zero failures.

## 3. Connect Your Agent Architecture

### A. Pi Coding Agent (`pi`)
- Load the native in-process extension when starting Pi interactively, or let Swarmloop inject it automatically via `-e`:
  ```bash
  pi -e /path/to/swarmloop/integrations/pi/swarmloop-extension.ts
  ```
- Each Pi swarm worker automatically receives an isolated resumable session file under `~/.swarmloop/sessions/<swarmId>--<member>.pi.jsonl`.

### B. OpenClaw (`openclaw`)
- Copy `skills/swarmloop/SKILL.md` into your OpenClaw workspace's `.agents/skills/swarmloop/SKILL.md` (or `<workspace>/skills/swarmloop/SKILL.md`).
- OpenClaw automatically discovers the skill and can run `swarmloop` CLI commands to coordinate swarms or answer board messages.
- Outbound OpenClaw workers default to `openclaw agent --session-id swarmloop-<swarmId>-<member> --message <prompt>` so Gateway session history persists across `@mention` wakeups.

### C. Claude Code / Codex / Gemini CLI / Cursor (MCP Mode)
Register the zero-dependency stdio MCP server in your client's MCP config:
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

### D. Any Other CLI Agent (Zero-SDK Mode)
Add an entry to `~/.swarmloop/profiles.json` using `"driver": "command"`:
```json
{
  "my-agent": {
    "driver": "command",
    "command": ["my-agent-cli", "--cwd", "{cwd}", "--prompt", "{prompt}"]
  }
}
```
The agent only needs to print plain text (with `@member` mentions) or append a trailing ```` ```swarmloop { ... } ``` ```` JSON receipt block.
