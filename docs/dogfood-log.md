# Swarmloop Dogfooding Log

## Battle 1 — True Self-Hosting: Swarmloop Builds Two Production Features for Swarmloop

- **Date**: 2026-12-22
- **Swarm ID**: `swm-battle-1`
- **Target Worktree**: `/Users/dtalex/contributor/alexzhu0/swarmloop/pr-002-dogfood` (branch `dogfood/battle-1`, branched from `c27a20d`)
- **Merge Gate `verifyCommand`**: `npm run typecheck && npm test`
- **Sandbox Mode**: `auto` (`macos-seatbelt` via `/usr/bin/sandbox-exec`)
- **Final Outcome**: **COMPLETED AUTONOMOUSLY** — 6 files changed (`+1,530 / -4`), **84/84 tests passing**, `npm run typecheck` exit 0, **0 human code edits** to either feature.

### 1. Live Heterogeneous CLI Roster

| Member | Archetype | CLI Profile | Binary & Version | Workspace Mode | Branch / Ownership | Turns |
| :--- | :--- | :--- | :--- | :--- | :--- | ---: |
| `@coordinator` | `coordinator` | `codex` | `/Users/dtalex/.local/bin/codex` (`codex-cli 0.179.0-alpha.5.1`, auto-MCP) | `inherit` (read-only Seatbelt) | Orchestration only (0 code edits) | 4 |
| `@webhook` | `author` | `dsh` | `.tools/node_modules/.bin/dsh` (`0.3.0-rc.4`, Cordis credentials patch) | `share` (git worktree) | `swarm/swm-battle-1/webhook` (`adapters/channels/webhook-callback.ts`, `kernel/http.ts`, `tests/webhook-callback.test.ts`) | 1 |
| `@logs` | `author` | `codex` | `/Users/dtalex/.local/bin/codex` (`codex-cli 0.179.0-alpha.5.1`) | `share` (git worktree) | `swarm/swm-battle-1/logs` (`cli/logs.ts`, `tests/logs.test.ts`) | 1 |
| `@cli-wiring` | `author` | `codex` | `/Users/dtalex/.local/bin/codex` (`codex-cli 0.179.0-alpha.5.1`) | `share` (git worktree) | `swarm/swm-battle-1/cli-wiring` (`cli/main.ts`, `tests/webhook-callback.test.ts`, `tests/logs.test.ts`) | 1 |
| `@verifier` | `verifier` | `openclaw` | `/Users/dtalex/.local/node/bin/openclaw` (`OpenClaw 2026.12.7 (717efdc)`, `--local --json`) | `inherit` (read-only Seatbelt) | Read-only auditor across Wave 1 & Wave 2 | 5 (incl. 1 recovered) |

### 2. Quantitative Metrics

- **Total Wall-Clock Duration**: `1091.7s` (18m 12s from `16:08:29.313Z` to `16:26:41.061Z`, including a `39.1s` harness restart gap that exercised real orphaned-turn crash recovery).
- **Ledger Events**: `102` events persisted in `ledger.jsonl`.
- **Board Posts**: `23` posts (max causal hop: `6`).
- **Total Turns**: `12` claimed turns (`10` completed, `1` interrupted by 15-min harness timeout and cleanly recovered via `daemon_restart_recovery`, `1` final coordinator turn that called `swarm(action:"complete")` mid-turn via MCP).
- **Per-Turn Wall Times**:
  - `@coordinator` Turn 1 (`codex`, initial decomposition via MCP): `45.5s`
  - `@verifier` Turn 1 (`openclaw`, read-only worktree probe): `33.6s`
  - `@webhook` Turn 1 (`dsh`, Feature A implementation + tests + commit): `135.4s`
  - `@logs` Turn 1 (`codex`, Feature B implementation + tests + commit): `247.8s`
  - `@verifier` Turn 2 (`openclaw`, Wave 1 Feature A audit — rejected by `NEW_MENTIONS_ARRIVED` when `@logs` finished mid-review): `216.3s`
  - `@verifier` Turn 3 (`openclaw`, Wave 1 combined Feature A + B audit): `225.5s`
  - `@coordinator` Turn 3 (`codex`, merged `@webhook` + `@logs` through Merge Gate + spawned Wave 2 `@cli-wiring`): `60.3s`
  - `@cli-wiring` Turn 1 (`codex`, Wave 2 `cli/main.ts` wiring + CLI subprocess tests + commit): `148.1s`
  - `@verifier` Turn 4 -> 5 (`openclaw`, Wave 2 audit recovered via `daemon_restart_recovery` in `5ms` -> completed): `72.7s`
  - `@coordinator` Turn 4 (`codex`, merged `@cli-wiring` through Merge Gate, killed `@verifier`, completed swarm): `~79.6s`
- **Autonomous Deliverables Landed (0 human edits to feature code)**:
  - **Feature A (Signed Bidirectional Webhook Card Callback)**:
    - `adapters/channels/webhook-callback.ts` (199 lines): constant-time HMAC-SHA256 `verifyWebhookSignature` (`sha256=<hex>` & raw hex) + `parseCardCallbackPayload` (generic JSON, Feishu object & stringified `action.value`, Slack JSON & `application/x-www-form-urlencoded` `payload=`).
    - `kernel/http.ts` (+146 lines): `POST /v1/webhooks/cards` with 503 when unconfigured, 401 `INVALID_SIGNATURE` on missing/tampered/bad signatures, optional `parseWebhookCardCallback` hook with **zero vendor names** in `kernel/*.ts`, 404/409/400 status handling.
    - `cli/main.ts`: `--webhook-secret` / `SWARMLOOP_WEBHOOK_SECRET` wiring + `delete process.env.SWARMLOOP_WEBHOOK_SECRET` so child agent subprocesses cannot read the signing key.
    - `tests/webhook-callback.test.ts` (715 lines, 12 tests).
  - **Feature B (`swarmloop logs` Live SSE CLI Tailer)**:
    - `cli/logs.ts` (190 lines): `GET /v1/swarms/:id` history + `GET /v1/events/stream` SSE tailing with gap-free `snapshot` delta reconciliation, VT escape stripping via `stripVTControlCharacters`, `--lines`, `--follow`/`--no-follow`, `--operator-token` Bearer auth, clean `SIGINT` teardown.
    - `cli/main.ts`: `logs` subcommand + help text + strict flag validation.
    - `tests/logs.test.ts` (244 lines, 10 tests).

### 3. `why` Trace Highlights

```text
12-22 16:08:29Z [CLAIM]    3-2-1807ef-turn-1 @coordinator (codex, initial, triggers=#1)
12-22 16:08:47Z [ADD]      coordinator added @verifier (profile=openclaw, ws=inherit)
12-22 16:09:04Z [ADD]      coordinator added @webhook (profile=dsh, ws=share:swarm/swm-battle-1/webhook)
12-22 16:09:05Z [ADD]      coordinator added @logs (profile=codex, ws=share:swarm/swm-battle-1/logs)
12-22 16:11:20Z [POST #8]  webhook -> @verifier (hop=2): [done] @verifier Feature A ready @ 01c813b
12-22 16:13:03Z [POST #10] logs -> @verifier (hop=2): [done] @verifier Feature B ready @ c01e749
12-22 16:14:56Z [POST #12] kernel -> @verifier: [STOP-HOOK REJECTED · attempt 1/2] [NEW_MENTIONS_ARRIVED] (#10)
12-22 16:18:42Z [POST #13] verifier -> @coordinator (hop=3): @coordinator [verified] BOTH features (#8 + #10)
12-22 16:19:08Z [KILL]     coordinator killed @webhook (Merge Gate PASSED -> 3575eba)
12-22 16:19:24Z [KILL]     coordinator killed @logs (Merge Gate PASSED -> 0160998)
12-22 16:19:37Z [ADD]      coordinator added @cli-wiring (profile=codex, ws=share:swarm/swm-battle-1/cli-wiring)
12-22 16:21:57Z [POST #18] cli-wiring -> @verifier (hop=5): [done] @verifier Wave 2 ready @ a715577
12-22 16:24:08Z [FAIL]     81-118-0d3a5b-turn-1 @verifier: daemon_restart_recovery
12-22 16:24:08Z [CLAIM]    89-2-bd4fea-turn-1 @verifier (openclaw, native_resume, triggers=#18)
12-22 16:25:21Z [POST #20] verifier -> @coordinator (hop=6): @coordinator [verified] Wave 2 cli-wiring
12-22 16:25:47Z [KILL]     coordinator killed @cli-wiring (Merge Gate PASSED -> e17a885)
12-22 16:26:36Z [KILL]     coordinator killed @verifier
12-22 16:26:41Z [COMPLETED] by coordinator
```

### 4. Empirical Findings & Root-Cause Fixes Applied

1. **Premature Session Rotation from Multi-Step Billed Token Summing (`dsh` & `codex`)**:
   - **Observed**: Every coding author rotated after a *single* turn because adapters summed input tokens across all internal tool-calling steps (`@webhook`: `1,634,454 / 120,000`; `@logs`: `1,265,730 / 120,000`; `@cli-wiring`: `668,884 / 120,000`; `@coordinator`: `148,445 / 120,000`).
   - **Root Cause**: `adapters/agents/dsh.ts` summed `inputTokens + cacheReadTokens + cacheWriteTokens` across all 20–30 `step_end` events instead of tracking end-of-turn context-window occupancy, and `kernel/decide.ts` / `kernel/evolve.ts` only supported additive `inputTokens`.
   - **Root-Cause Fix Landed**: Added optional `TokenUsage.contextInputTokens` (end-of-turn context occupancy) to `kernel/types.ts`, `kernel/decide.ts`, `kernel/evolve.ts`, and `kernel/http.ts`, and populated `contextInputTokens` from the final `step_end` sample in `adapters/agents/dsh.ts` while preserving cumulative billed `inputTokens` for cost accounting (regression tested in `tests/adapters.test.ts` and `tests/kernel.test.ts`).

2. **Stop-Hook `NEW_MENTIONS_ARRIVED` Dropped a Completed `verifier` Review During Parallel Wave 1**:
   - **Observed**: While `@verifier` (`openclaw`) was auditing `@webhook` (`#8`), `@logs` completed in parallel and posted `#10`. When `@verifier` finished auditing `@webhook` (`216.3s`), `NEW_MENTIONS_ARRIVED` rejected its turn and discarded the `@webhook` sign-off, costing an extra `225.5s` turn.
   - **Root Cause**: `worker/stop-hooks.ts` applied `NEW_MENTIONS_ARRIVED` uniformly to all members including read-only `verifier`s that service a parallel queue of independent authors. Because the kernel only advances `boardCursor` to `turn.boardCursorEnd`, `@verifier` would already wake immediately on the next turn for `#10`.
   - **Root-Cause Fix Landed**: Scoped `NEW_MENTIONS_ARRIVED` in `worker/stop-hooks.ts` to exclude `member.archetype === "verifier"` while keeping strict enforcement for `coordinator` and `author` (regression tested in `tests/hardening.test.ts`).

3. **`scripts/typecheck.ts` Could Not Auto-Discover `../.tools` From Linked Git Worktrees**:
   - **Observed**: Isolated `share` worktrees live under `<stateDir>/workspaces/<swarmId>/<member>`, where `../.tools` does not exist; Battle 1 required exporting `SWARMLOOP_TOOLS_DIR` explicitly in the harness so workers could run `npm run typecheck`.
   - **Root Cause**: `resolveTscToolchain` only checked `repoRoot/../.tools` and `repoRoot/.tools`, without following linked worktree `.git` -> `commondir` back to the main repository's sibling `.tools`.
   - **Root-Cause Fix Landed**: Added `resolveWorktreeMainRepoRoot()` in `scripts/typecheck.ts` so linked git worktrees automatically discover the main repository's `.tools` / `node_modules` without env overrides (regression tested in `tests/phase1-maturity.test.ts`).

4. **Expected OS Sandbox Proof — Nested macOS Seatbelt `sandbox_apply` Inside Self-Hosting Workers**:
   - **Observed**: Both `@verifier` (`#20`) and `@coordinator` (`#23`) honestly reported that running Swarmloop's *own* full `npm test` inside a Seatbelt-sandboxed worker produced `78/84` because 6 tests in `tests/round3.test.ts` and `tests/phase1-maturity.test.ts` spawn nested `sandbox-exec` processes (which macOS kernel forbids with `sandbox_apply: Operation not permitted`), while the host kernel's Merge Gate (`npm run typecheck && npm test` running outside Seatbelt) passed `84/84` on all 3 merges.
   - **Conclusion**: No fix needed — this empirically confirms macOS Seatbelt OS isolation is genuinely enforced and non-escapable on worker turns, while host Merge Gate verifies the full unsandboxed suite before landing.
