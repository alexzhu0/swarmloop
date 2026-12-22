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

---

## Battle 2 — Large Real Open-Source Repo Trial (`RDFLib/rdflib`, 9,104 Files / 130.9k Python LOC)

- **Date**: 2026-12-22
- **Swarm ID**: `swm-battle-2-rdflib`
- **Target Repo**: Local read-only clone of `RDFLib/rdflib` (`9,104` tracked files, `5,402` commits, `592` Python files, `130,900` Python LOC)
- **Merge Gate `verifyCommand`**: `PYTHONDONTWRITEBYTECODE=1 PYTHONPATH=".:<pydeps>" python3 -m pytest -q -o addopts="" -p no:cacheprovider test/test_having.py test/test_*_edge_cases.py`
- **Session Rotation Threshold**: `limits.maxSessionInputTokens = 8_000` (intentionally lowered to force real cloud LLM `MemberSessionRotated` -> `checkpoint_handoff` across Turn 1 -> Turn 2+)
- **Sandbox Mode**: `auto` (`macos-seatbelt`)
- **Final Outcome**: **COMPLETED AUTONOMOUSLY** — **2 new edge-case test suites** (`388` lines, **89 new pytest tests**; **92/92 passed in 0.11s** at the Merge Gate), **5 live session rotations**, **3 completed `checkpoint_handoff` turns across `dsh` and `codex`**, clean `main` working tree.

### 1. Large-Repo Baseline Timings (`9,104` Tracked Files)

| Operation | Cold | Warm | Dirty (1 untracked file) | Notes |
| :--- | ---: | ---: | ---: | :--- |
| `provisionWorkspace` (`share` git worktree) | `531.1 ms` (bench) / `542.8 ms` (pre-run) | — | — | Full 9,104-file checkout |
| `getWorkspaceChangedFiles` (`git status --porcelain -z -uall` Stop-Hook) | `223.5 ms` (initial cold) / `46.2 ms` (pre-run) | `36.6 ms` / `44.1 ms` | `34.5 ms` | Detected `test/test_bench_probe.py` accurately |
| `teardownWorkspace` (`share` worktree cleanup) | `369.3 ms` | — | — | Worktree + branch removed cleanly |

### 2. Live Heterogeneous CLI Roster & Session Rotations

| Member | Archetype | CLI Profile | Workspace Mode | Ownership (`owns`) | Turns | Rotations (`maxSessionInputTokens=8,000`) |
| :--- | :--- | :--- | :--- | :--- | ---: | :--- |
| `@coordinator` | `coordinator` | `codex` (auto-MCP) | `inherit` | Orchestration only | 2 (1 timed out at 300s, recovered cleanly) | n/a |
| `@util-tests` | `author` | `dsh` (`0.3.0-rc.4`) | `share` | `test/test_util_edge_cases.py` | 3 (2 in `checkpoint_handoff`) | `42,260/8,000` (`session-dc03e43a...`) -> `33,952/8,000` (`session-77549d23...`) -> `15,062/8,000` (`session-915bcbcb...`) |
| `@graph-tests` | `author` | `codex` | `share` | `test/test_graph_ops_edge_cases.py` | 2 (1 in `checkpoint_handoff`) | `301,818/8,000` (`01a29e9c...`) -> `17,395/8,000` (`01a29e9f...`) |
| `@verifier` | `verifier` | `openclaw` (`--local --json`) | `inherit` (read-only Seatbelt) | Read-only auditor | 2 (`initial` + `native_resume`) | — |

### 3. Quantitative Metrics & `checkpoint_handoff` Continuity Proof

- **Total Wall-Clock Duration**: `434.7s` (7m 15s from `16:35:34Z` to `16:42:48Z`).
- **Ledger Events**: `86` events; **Board Posts**: `22` posts; **Total Turns**: `9`.
- **Deliverables Landed**:
  - `test/test_util_edge_cases.py` (`308` lines, `80` pytest tests: `78` in Turn 1 commit `f7b1b6bf` + `2` `rdflib.util.from_n3` edge-case tests in Turn 2 commit `d7fa2f82`, merged at `b7800fad`).
  - `test/test_graph_ops_edge_cases.py` (`80` lines, `9` pytest tests covering `Graph` set algebra, term identity/hashing, and N-Triples/Turtle round-trips, commit `af263aff`, merged at `a239739f`).
- **Live Cloud `checkpoint_handoff` Continuity**:
  - `@util-tests` (`dsh`) posted checkpoint token `RDFLIB-CKPT-2026` in `#5` (Turn 1, `session-dc03e43a...`), crossed `42,260/8,000` context tokens, emitted `MemberSessionRotated` (`#6`), and cleared its `sessionRef`.
  - On Turn 2 (`44-228-43c8a2-turn-1`, brand-new `session-77549d23...`) and Turn 3 (`60-268-e38d93-turn-1`, brand-new `session-915bcbcb...`), `@util-tests` woke with `handoffMode="checkpoint_handoff"`, implemented and committed the 2 `from_n3` tests (`d7fa2f82`), and echoed `RDFLIB-CKPT-2026` accurately in `#16` purely from the kernel's Checkpoint Handoff Packet.
  - `@graph-tests` (`codex`) likewise rotated from thread `01a29e9c...` to brand-new thread `01a29e9f...` under `checkpoint_handoff` (`43-227-421527-turn-1`, `17,395/8,000`).

### 4. `why` Trace Highlights (Battle 2)

```text
12-22 16:35:34Z [CLAIM]    3-2-d50c97-turn-1 @coordinator (codex, initial, triggers=#1)
12-22 16:35:55Z [ADD]      coordinator added @util-tests (dsh, share) / @graph-tests (codex, share) / @verifier (openclaw, inherit)
12-22 16:36:39Z [POST #5]  util-tests -> @verifier: [done] test/test_util_edge_cases.py committed (RDFLIB-CKPT-2026)
12-22 16:36:39Z [ROTATE]   @util-tests session rotated (42260/8000 input tokens, reason=session_token_limit)
12-22 16:37:12Z [ROTATE]   @graph-tests session rotated (301818/8000 input tokens, reason=session_token_limit)
12-22 16:39:37Z [POST #9]  verifier -> @coordinator @util-tests @graph-tests: [verified] Wave 1 clean
12-22 16:39:37Z [CLAIM]    43-227-421527-turn-1 @graph-tests (codex, checkpoint_handoff, triggers=#9)
12-22 16:39:37Z [CLAIM]    44-228-43c8a2-turn-1 @util-tests (dsh, checkpoint_handoff, triggers=#9)
12-22 16:39:45Z [POST #10] coordinator -> @util-tests: Turn 2 add 2 from_n3 edge-case tests & echo token
12-22 16:40:13Z [POST #14] kernel -> @util-tests: [STOP-HOOK REJECTED · attempt 1/2] [NEW_MENTIONS_ARRIVED] (#10)
12-22 16:40:13Z [CLAIM]    60-268-e38d93-turn-1 @util-tests (dsh, checkpoint_handoff, triggers=#10,#14)
12-22 16:40:28Z [POST #16] util-tests -> @coordinator: @coordinator [done] Turn 2 complete (d7fa2f82, RDFLIB-CKPT-2026)
12-22 16:40:37Z [FAIL]     3-2-d50c97-turn-1 @coordinator [timeout]: codex terminated due to wall-clock timeout (300s)
12-22 16:40:42Z [CLAIM]    70-300-f4b543-turn-1 @coordinator (codex, initial, triggers=#9,#16)
12-22 16:41:45Z [KILL]     coordinator killed @util-tests (Merge Gate pytest PASSED -> b7800fad)
12-22 16:41:52Z [KILL]     coordinator killed @graph-tests (Merge Gate pytest PASSED -> a239739f)
12-22 16:41:57Z [KILL]     coordinator killed @verifier
12-22 16:42:48Z [COMPLETED] by coordinator (92 passed in 0.11s)
```

### 5. Empirical Observations & Large-Repo Fix (Battle 2)

1. **`runGitRaw` Default 1 MB `maxBuffer` Hazard on Large Multi-Thousand-File Repos**:
   - **Observed**: `workspace/git-worktree.ts` invoked `execFileSync("git", ...)` without an explicit `maxBuffer`, inheriting Node's 1 MB default (a latent `ENOBUFS` crash risk when running `git diff` or `git status --porcelain -z -uall` on 9k–18k+ file repositories).
   - **Fix Landed**: Raised `maxBuffer` in `runGitRaw()` to `32 * 1024 * 1024` (32 MB).
2. **`dsh` End-of-Turn `contextInputTokens` vs. `codex` Cumulative Billed `inputTokens`**:
   - Confirmed `dsh` accurately tracks end-of-turn context occupancy (`42,260` vs. `497,068` cumulative billed input tokens on Turn 1), whereas `codex exec --json` emits only aggregate turn-level `usage.input_tokens` across internal tool steps (`301,818` on Turn 1).
3. **Coordinator Long-Polling Inside Turn 1 Recovered Cleanly on Wall-Clock Timeout**:
   - `@coordinator` (`codex`) stayed inside Turn 1 polling MCP `swarm_wait` across Wave 1 + Wave 2 until hitting `timeoutMs: 300_000` (`#18`); crash-retry backoff re-woke `@coordinator` 5s later with `#9` and `#16` intact, and it completed both merges and swarm teardown cleanly.

---

## Battle 3 — Live Cloud CLI Chaos & Fault-Recovery Battle (`dsh` + `codex`)

- **Date**: 2026-12-22
- **Sandbox Mode**: `auto` (`macos-seatbelt`)
- **Final Outcome**: **BOTH CHAOS SCENARIOS PASSED LIVE** — and Chaos A uncovered a real POSIX orphaned process-group hazard on parent `SIGKILL`, which was fixed and regression-tested.

### 1. Chaos A — Abrupt Mid-Turn `SIGKILL` / Lease Death Recovery (`SwarmPullWorker` + `dsh`)

- **Setup**: Standalone kernel HTTP server (`watchdogIntervalMs: 1_000`, no in-process `SwarmSupervisor`) + standalone `SwarmPullWorker` subprocess (`worker-victim`, `leaseMs: 12_000`) claiming a real `dsh` `share`-worktree turn (`@coder` adding `subtract()` + unit test to `src/math.ts` / `tests/math.test.ts`).
- **Fault Injection**:
  - Run 1 (pre-fix): `worker-victim` (`pid=31656`) claimed `5-4-e9d053-turn-1` and spawned detached `dsh` (`pid=31681, ppid=31656, pgid=31681`). After 2.5s mid-flight, `SIGKILL` (`kill -9 31656`) abruptly killed `worker-victim`.
  - **Empirical Hazard Discovered**: 1s after `SIGKILL`, `ps` showed **1 live orphaned grandchild** (`pid=31681, ppid=1, pgid=31681`) reparented to `launchd` because `spawnProcess()` sets `detached: true` on POSIX. Although `dsh` happened to exit before recovery finished in Run 1, a slow/hung orphaned CLI process would survive indefinitely and race concurrently on the same git worktree with the recovery worker!
  - **Lease Expiry & Reclaim**: Kernel watchdog's `ExpireStaleLeases` marked `5-4-e9d053-turn-1` failed (`error=lease_expired`), rewound `boardCursor` to `1`, and returned `@coder` to `waiting` in **`10,367 ms`** after `SIGKILL` without losing `#2`.
  - **Recovery**: Fresh `SwarmPullWorker` (`worker-recovery`, `pid=31723`) claimed `7-44-aaac62-turn-1`, completed the task, passed `node --test tests/*.test.ts` (2/2) at Merge Gate, and landed cleanly in **`22.6s`** total.
- **Root-Cause Fix Landed (`Active Child PGID Registry & Orphan Reaper`)**:
  - Added `registerTrackedTurnProcess()` and `reapOrphanedTurnProcesses()` in `adapters/agents/types.ts` (wired into `spawnProcess()`, `adapters/agents/acp.ts`, `worker/pull-worker.ts`, and `worker/supervisor.ts`).
  - Every detached POSIX turn subprocess records `{ ownerPid, childPid, pgid, swarmId, memberName, turnId }` under `<stateDir>/active-procs/` and removes it on `close`/`error`.
  - On worker/supervisor startup and immediately before launching a turn, `reapOrphanedTurnProcesses()` checks for records whose `ownerPid` is dead (`ESRCH`) and verifies via `ps` that a live process in `pgid` is reparented to `ppid === 1` (preventing PID-reuse accidents), then escalates `SIGTERM` -> `SIGKILL` to `-pgid` and removes the stale file.
  - Added deterministic POSIX regression test in `tests/hardening.test.ts` (grandchild trapping `SIGTERM` survives parent `SIGKILL` reparented to `ppid=1`, ignored while owner is alive, deterministically killed via `-pgid` once owner dies).
- **Post-Fix Live Re-Verification (Run 2)**:
  - `worker-victim` (`pid=44318`) claimed `5-4-47a685-turn-1`, spawned `dsh` (`pid=44357, pgid=44357`), received `SIGKILL`, watchdog reclaimed lease in **`10,348 ms`**, `worker-recovery` (`pid=45800`) started with orphan reaper active, completed `7-44-959dc0-turn-1`, merged cleanly (`2/2` tests pass), **`0` surviving victim descendants**, total **`21.8s`**.

### 2. Chaos B — Real Git Merge Conflict + Auto `--abort` + Live Cloud CLI Self-Healing Rebase (`dsh` + `codex`)

- **Setup**: Two real cloud CLI `share` `author` workers — `@coder-a` (`dsh`, `owns: ["src/config.ts", "tests/feature-a.test.ts"]`) and `@coder-b` (`codex`, `owns: ["src/config.ts", "tests/feature-b.test.ts"]`) — concurrently edited the exact same `features: ["core"],` line in `src/config.ts` with Merge Gate `verifyCommand: "node --test tests/*.test.ts"`.
- **Execution & Recovery**:
  1. Both `@coder-a` (`80bba4c`) and `@coder-b` committed cleanly in parallel Seatbelt-sandboxed `share` worktrees.
  2. `kill(name: "coder-a", merge: true)` landed cleanly onto `main` at `bf25800` (`verified: true`, `git status --porcelain` empty).
  3. `kill(name: "coder-b", merge: true)` hit a real `MERGE_CONFLICT` on `src/config.ts` (HTTP `409`, `handoffPosted: true`). Verified `git merge --abort` left `rootWorkspace` **100% clean** (`git status --porcelain` empty, no `.git/MERGE_HEAD`) and the kernel automatically posted `#8` mentioning `@coder-b`.
  4. `@coder-b` (`codex`) woke up automatically via `native_resume` (`20-50-003193-turn-1`), ran `git rebase main` inside its Seatbelt-sandboxed `share` worktree, resolved `src/config.ts` preserving **both** `"feature-a"` and `"feature-b"` (`features: ["core", "feature-a", "feature-b"]`), passed all 3 tests, committed `92675ca`, and posted `#9` `[done]`.
  5. Re-running `kill(name: "coder-b", merge: true)` merged cleanly at `1e1ba57` passing `node --test tests/*.test.ts` (**3/3 passed**: base, feature-a, feature-b) in **`48.2s`** total!

```text
12-22 16:43:31Z [ADD]      coordinator added @coder-a (dsh, share) & @coder-b (codex, share)
12-22 16:43:40Z [POST #5]  coder-a: [done] feature-a committed and verified.
12-22 16:43:55Z [POST #6]  coder-b: [done] feature-b committed and verified.
12-22 16:43:55Z [KILL]     coordinator killed @coder-a (merged 1 commit -> bf25800)
12-22 16:43:56Z [POST #8]  kernel -> @coder-b: [MERGE GATE REJECTED · MERGE_CONFLICT] src/config.ts (root cleanly aborted)
12-22 16:43:56Z [CLAIM]    20-50-003193-turn-1 @coder-b (codex, native_resume, triggers=#8)
12-22 16:44:18Z [POST #9]  coder-b -> @coordinator: [done] rebased cleanly preserving both feature-a and feature-b. All 3 tests passed.
12-22 16:44:18Z [KILL]     coordinator killed @coder-b (merged 1 commit -> 1e1ba57, 3/3 tests passed)
12-22 16:44:19Z [COMPLETED] by coordinator
```
