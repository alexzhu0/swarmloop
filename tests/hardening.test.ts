import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { acpAdapter } from "../adapters/agents/acp.ts";
import { ProfileRegistry } from "../adapters/agents/registry.ts";
import { registerScriptHandler } from "../adapters/agents/script.ts";
import {
  classifyDriverError,
  parseRetryAfterMs,
  reapOrphanedTurnProcesses,
  spawnProcess,
} from "../adapters/agents/types.ts";
import { startKernelHttpServer } from "../kernel/http.ts";
import { listReadyMembers } from "../kernel/query.ts";
import { EventSourcedStore } from "../kernel/store.ts";
import { SwarmHttpClient } from "../protocol/client.ts";
import { SwarmPullWorker } from "../worker/pull-worker.ts";
import {
  evaluateTurnStopHooks,
  findOwnershipViolations,
  isDoneClaimText,
  matchFileGlob,
} from "../worker/stop-hooks.ts";
import { SwarmSupervisor } from "../worker/supervisor.ts";
import {
  getWorkspaceChangedFiles,
  provisionWorkspace,
  teardownWorkspace,
  teardownWorkspaceAsync,
  WorkspaceError,
} from "../workspace/git-worktree.ts";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function initTempGitRepo(prefix: string): { tmpRoot: string; repoDir: string; stateDir: string } {
  const tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  const repoDir = path.join(tmpRoot, "repo");
  const stateDir = path.join(tmpRoot, "state");
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });

  git(repoDir, ["init", "-b", "main"]);
  git(repoDir, ["config", "user.name", "Hardening Test"]);
  git(repoDir, ["config", "user.email", "hardening@example.com"]);
  git(repoDir, ["config", "commit.gpgsign", "false"]);
  fs.writeFileSync(path.join(repoDir, "shared.ts"), "export const value = 'base';\n", "utf8");
  git(repoDir, ["add", "shared.ts"]);
  git(repoDir, ["commit", "-m", "initial commit"]);

  return { tmpRoot, repoDir, stateDir };
}

function waitUntil(predicate: () => boolean, timeoutMs = 8_000): Promise<void> {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const check = () => {
      if (predicate()) {
        resolve();
        return;
      }
      if (Date.now() - start > timeoutMs) {
        reject(new Error(`Timed out after ${timeoutMs}ms`));
        return;
      }
      setTimeout(check, 20);
    };
    check();
  });
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === "EPERM";
  }
}

describe("P0/P1 Production Hardening", () => {
  it("classifies rate_limit, quota_exhausted, timeout, and fatal_crash errors and parses Retry-After", () => {
    assert.equal(parseRetryAfterMs("HTTP 429 Too Many Requests; Retry-After: 45s"), 45_000);
    assert.equal(parseRetryAfterMs("Rate limit reached, try again in 2m"), 120_000);
    assert.equal(parseRetryAfterMs("Retry-After: 500ms"), 1_000); // clamped to >= 1000ms

    const rl = classifyDriverError({ stderr: "Error: HTTP 429 rate_limit_exceeded, retry-after: 15" });
    assert.equal(rl.errorKind, "rate_limit");
    assert.equal(rl.retryAfterMs, 15_000);

    const qe = classifyDriverError({ error: "insufficient_quota: You exceeded your current quota" });
    assert.equal(qe.errorKind, "quota_exhausted");

    const to = classifyDriverError({ timedOut: "inactivity" });
    assert.equal(to.errorKind, "timeout");

    const fc = classifyDriverError({ error: "SyntaxError: unexpected token" });
    assert.equal(fc.errorKind, "fatal_crash");
  });

  it("rewinds cursor on rate_limit and automatically fails over to fallbackProfile with Portable Handoff Packet", async () => {
    const { tmpRoot, repoDir, stateDir } = initTempGitRepo("swarmloop-failover-");
    const cleanups: Array<() => void> = [];
    const seenPrompts: Array<{ profile: string; prompt: string }> = [];
    let primaryHits = 0;

    const registry = new ProfileRegistry({
      "primary-prof": {
        id: "primary-prof",
        driver: "script",
        description: "Primary profile that gets 429'd",
        fallbackProfile: "backup-prof",
        cooldownMs: 30_000,
        config: { handler: "failover-primary" },
      },
      "backup-prof": {
        id: "backup-prof",
        driver: "script",
        description: "Backup cross-architecture profile",
        config: { handler: "failover-backup" },
      },
    });

    cleanups.push(
      registerScriptHandler("failover-primary", async (input) => {
        primaryHits += 1;
        seenPrompts.push({ profile: input.profile.id, prompt: input.prompt });
        return {
          text: "",
          error: "HTTP 429 Too Many Requests: rate_limit_exceeded",
          errorKind: "rate_limit",
          retryAfterMs: 30_000,
        };
      }),
    );

    cleanups.push(
      registerScriptHandler("failover-backup", async (input) => {
        seenPrompts.push({ profile: input.profile.id, prompt: input.prompt });
        const client = new SwarmHttpClient({ apiUrl: input.apiUrl, token: input.turnToken });
        await client.action(input.swarmId, {
          action: "complete",
          summary: "Recovered via backup-prof",
        });
        return { text: "Recovered via backup-prof" };
      }),
    );

    const store = new EventSourcedStore(stateDir);
    const server = await startKernelHttpServer({ store, host: "127.0.0.1", port: 0 });
    const supervisor = new SwarmSupervisor({ store, registry, apiUrl: server.url, stallPollMs: 5000 });

    try {
      supervisor.start();
      const client = new SwarmHttpClient({ apiUrl: server.url });
      await client.createSwarm({
        swarmId: "swm-failover",
        title: "Failover Test",
        goal: "Ship critical fix despite 429",
        rootWorkspace: repoDir,
        coordinatorProfile: "primary-prof",
      });

      await waitUntil(() => store.getState().swarms["swm-failover"].status === "completed");

      const swarm = store.getState().swarms["swm-failover"];
      assert.equal(primaryHits, 1);
      assert.equal(swarm.members.coordinator.profile, "backup-prof");
      assert.ok(supervisor.getProfileCooldownUntil("primary-prof") !== undefined);

      // Verify backup-prof received the rewound original @coordinator mention AND Portable Handoff Packet!
      const backupCall = seenPrompts.find((p) => p.profile === "backup-prof");
      assert.ok(backupCall);
      assert.match(backupCall.prompt, /PORTABLE CROSS-ARCHITECTURE HANDOFF PACKET/);
      assert.match(backupCall.prompt, /Ship critical fix despite 429/);
    } finally {
      await supervisor.stop();
      await server.close();
      for (const c of cleanups) c();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("enforces limitedUntil cooldown without losing @mentions when no fallback exists, then retries automatically", async () => {
    const { tmpRoot, repoDir, stateDir } = initTempGitRepo("swarmloop-cooldown-");
    const cleanups: Array<() => void> = [];
    const callTimestamps: number[] = [];

    const registry = new ProfileRegistry({
      "solo-prof": {
        id: "solo-prof",
        driver: "script",
        description: "Solo profile without fallback",
        config: { handler: "cooldown-solo" },
      },
    });

    cleanups.push(
      registerScriptHandler("cooldown-solo", async (input) => {
        callTimestamps.push(Date.now());
        if (callTimestamps.length === 1) {
          return {
            text: "",
            error: "HTTP 429 rate_limit_exceeded",
            errorKind: "rate_limit",
            retryAfterMs: 180,
          };
        }
        const client = new SwarmHttpClient({ apiUrl: input.apiUrl, token: input.turnToken });
        await client.action(input.swarmId, {
          action: "complete",
          summary: "Succeeded after cooldown",
        });
        return { text: "Done after cooldown" };
      }),
    );

    const store = new EventSourcedStore(stateDir);
    const server = await startKernelHttpServer({ store, host: "127.0.0.1", port: 0 });
    const supervisor = new SwarmSupervisor({ store, registry, apiUrl: server.url, stallPollMs: 5000 });

    try {
      supervisor.start();
      const client = new SwarmHttpClient({ apiUrl: server.url });
      await client.createSwarm({
        swarmId: "swm-cooldown",
        title: "Cooldown Test",
        goal: "Wait out rate limit",
        rootWorkspace: repoDir,
        coordinatorProfile: "solo-prof",
      });

      await waitUntil(() => store.getState().swarms["swm-cooldown"].status === "completed");
      assert.equal(callTimestamps.length, 2);
      assert.ok(
        callTimestamps[1] - callTimestamps[0] >= 150,
        `expected cooldown delay >= 150ms, got ${callTimestamps[1] - callTimestamps[0]}ms`,
      );
    } finally {
      await supervisor.stop();
      await server.close();
      for (const c of cleanups) c();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("aborts merge cleanly on conflict, keeps rootWorkspace clean, and auto-wakes @coder for rebase; rolls back on verifyCommand failure", async () => {
    const { tmpRoot, repoDir, stateDir } = initTempGitRepo("swarmloop-mergegate-");
    const store = new EventSourcedStore(stateDir);
    const server = await startKernelHttpServer({ store, host: "127.0.0.1", port: 0 });

    try {
      const client = new SwarmHttpClient({ apiUrl: server.url });
      await client.createSwarm({
        swarmId: "swm-merge",
        title: "Merge Gate",
        goal: "Test conflict abort and verifyCommand",
        rootWorkspace: repoDir,
        coordinatorProfile: "script",
      });

      // Add two parallel share workers that edit the same file differently
      await client.action("swm-merge", {
        action: "add",
        actor: "coordinator",
        name: "coder",
        profile: "script",
        workspace: "share",
        brief: "Edit shared.ts",
        n: 2,
      });

      const swarm = store.getState().swarms["swm-merge"];
      const ws1 = swarm.members["coder-1"].workspacePath;
      const ws2 = swarm.members["coder-2"].workspacePath;

      fs.writeFileSync(path.join(ws1, "shared.ts"), "export const value = 'from-coder-1';\n", "utf8");
      git(ws1, ["add", "shared.ts"]);
      git(ws1, ["commit", "-m", "coder-1 change"]);

      fs.writeFileSync(path.join(ws2, "shared.ts"), "export const value = 'from-coder-2';\n", "utf8");
      git(ws2, ["add", "shared.ts"]);
      git(ws2, ["commit", "-m", "coder-2 conflicting change"]);

      // 1. Failing verifyCommand must roll back main atomically and post @coder-1 handoff!
      const headBeforeVerify = git(repoDir, ["rev-parse", "HEAD"]);
      await assert.rejects(
        () =>
          client.action("swm-merge", {
            action: "kill",
            actor: "coordinator",
            name: "coder-1",
            merge: true,
            verifyCommand: "node -e \"console.error('smoke test failed'); process.exit(1)\"",
          }),
        (err: Error & { code?: string }) => err.code === "MERGE_VERIFY_FAILED",
      );
      assert.equal(git(repoDir, ["rev-parse", "HEAD"]), headBeforeVerify);
      assert.equal(git(repoDir, ["status", "--porcelain"]), "");
      assert.notEqual(store.getState().swarms["swm-merge"].members["coder-1"].state, "killed");
      assert.ok(fs.existsSync(ws1));
      assert.ok(
        store
          .getState()
          .swarms["swm-merge"].board.some(
            (p) => p.mentions.includes("coder-1") && p.body.includes("MERGE GATE REJECTED · VERIFY_FAILED"),
          ),
      );

      // 2. Passing verifyCommand lands coder-1 cleanly
      const merge1 = await client.action("swm-merge", {
        action: "kill",
        actor: "coordinator",
        name: "coder-1",
        merge: true,
        verifyCommand: "node -e \"const fs=require('fs'); if(!fs.readFileSync('shared.ts','utf8').includes('from-coder-1')) process.exit(1)\"",
      });
      assert.equal(merge1.ok, true);
      assert.equal(store.getState().swarms["swm-merge"].members["coder-1"].state, "killed");

      // 3. Merging coder-2 now conflicts on shared.ts -> MUST abort cleanly and auto-wake @coder-2!
      const headAfterMerge1 = git(repoDir, ["rev-parse", "HEAD"]);
      await assert.rejects(
        () =>
          client.action("swm-merge", {
            action: "kill",
            actor: "coordinator",
            name: "coder-2",
            merge: true,
          }),
        (err: Error & { code?: string }) => err.code === "MERGE_CONFLICT",
      );

      // rootWorkspace MUST be 100% clean (no MERGE_HEAD, no conflict markers, same HEAD)
      assert.equal(git(repoDir, ["status", "--porcelain"]), "");
      assert.equal(git(repoDir, ["rev-parse", "HEAD"]), headAfterMerge1);
      assert.equal(fs.existsSync(path.join(repoDir, ".git", "MERGE_HEAD")), false);

      // coder-2 stays alive and received automatic kernel rebase handoff mention!
      const swarmAfterConflict = store.getState().swarms["swm-merge"];
      assert.notEqual(swarmAfterConflict.members["coder-2"].state, "killed");
      assert.ok(fs.existsSync(ws2));
      const conflictPost = swarmAfterConflict.board.find(
        (p) => p.mentions.includes("coder-2") && p.body.includes("MERGE GATE REJECTED · MERGE_CONFLICT"),
      );
      assert.ok(conflictPost, "expected kernel conflict handoff post mentioning @coder-2");
      assert.match(conflictPost.body, /shared\.ts/);
    } finally {
      await server.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("cleans up entire process group (-pid) on timeout and distinguishes inactivity vs wall-clock timeouts", async () => {
    const tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "swarmloop-pgid-")));
    const pidFile = path.join(tmpDir, "grandchild.pid");

    try {
      // 1. Inactivity timeout kills parent AND background grandchild in the same process group
      const silentRes = await spawnProcess({
        program: "/bin/sh",
        args: ["-c", `sleep 30 & echo $! > "${pidFile}"; wait`],
        cwd: tmpDir,
        env: process.env,
        inactivityTimeoutMs: 220,
        timeoutMs: 5_000,
        killGraceMs: 150,
      });
      assert.equal(silentRes.timedOut, "inactivity");
      assert.ok(fs.existsSync(pidFile), "expected grandchild pid file to be written");
      const grandchildPid = Number.parseInt(fs.readFileSync(pidFile, "utf8").trim(), 10);
      assert.ok(Number.isInteger(grandchildPid) && grandchildPid > 0);
      await new Promise((r) => setTimeout(r, 120));
      assert.equal(
        isProcessAlive(grandchildPid),
        false,
        `grandchild PID ${grandchildPid} leaked after process-group kill`,
      );

      // 2. Streaming output resets inactivity timeout so process completes cleanly
      const activeRes = await spawnProcess({
        program: process.execPath,
        args: [
          "-e",
          "let i=0; const t=setInterval(()=>{ console.log('tick', ++i); if(i===4){ clearInterval(t); } }, 80);",
        ],
        cwd: tmpDir,
        env: process.env,
        inactivityTimeoutMs: 250,
        timeoutMs: 5_000,
      });
      assert.equal(activeRes.code, 0);
      assert.equal(activeRes.timedOut, undefined);
      assert.match(activeRes.stdout, /tick 4/);

      // 3. Wall-clock timeout still kills a chatty process that keeps streaming past timeoutMs
      const wallRes = await spawnProcess({
        program: process.execPath,
        args: ["-e", "setInterval(() => console.log('alive'), 40);"],
        cwd: tmpDir,
        env: process.env,
        inactivityTimeoutMs: 1_000,
        timeoutMs: 250,
        killGraceMs: 150,
      });
      assert.equal(wallRes.timedOut, "wall_clock");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("supports HTTP pull leases (/v1/jobs/claim, /v1/jobs/:id/heartbeat, /complete) and reclaims expired leases without losing mentions", async () => {
    const { tmpRoot, repoDir, stateDir } = initTempGitRepo("swarmloop-lease-");
    const store = new EventSourcedStore(stateDir);
    const server = await startKernelHttpServer({ store, host: "127.0.0.1", port: 0 });

    try {
      const client = new SwarmHttpClient({ apiUrl: server.url });
      await client.createSwarm({
        swarmId: "swm-lease",
        title: "Lease Test",
        goal: "Test distributed pull leases",
        rootWorkspace: repoDir,
        coordinatorProfile: "prof-a",
      });

      // Worker 1 claims job with short 1s lease (clamped min 1000ms)
      const claim1 = await client.claimJob({
        workerId: "worker-1",
        swarmId: "swm-lease",
        leaseMs: 1_000,
      });
      assert.ok(claim1.job);
      assert.equal(claim1.job.memberName, "coordinator");
      assert.equal(claim1.job.triggerPostSeqs.length, 1);

      // No duplicate job available while claimed
      const claimDup = await client.claimJob({ workerId: "worker-2", swarmId: "swm-lease" });
      assert.equal(claimDup.job, null);

      // Wrong workerId cannot heartbeat worker-1's lease
      await assert.rejects(
        () => client.heartbeatJob(claim1.job!.jobId, { workerId: "worker-2", leaseMs: 1_000 }),
        (err: Error & { code?: string }) => err.code === "FORBIDDEN_ACTION",
      );

      // Valid heartbeat extends lease
      const hb = await client.heartbeatJob(claim1.job.jobId, { workerId: "worker-1", leaseMs: 1_000 });
      assert.equal(hb.ok, true);
      assert.ok(hb.leaseExpiresAtMs > Date.now());

      // Simulate lease expiration deterministically via kernel ExpireStaleLeases at future time
      store.dispatch(
        { type: "ExpireStaleLeases", swarmId: "swm-lease" },
        { nowMs: hb.leaseExpiresAtMs + 500 },
      );

      // Worker 2 can now reclaim the rewound turn with the exact original @coordinator mention!
      const claim2 = await client.claimJob({
        workerId: "worker-2",
        swarmId: "swm-lease",
        leaseMs: 5_000,
      });
      assert.ok(claim2.job);
      assert.equal(claim2.job.memberName, "coordinator");
      assert.deepEqual(claim2.job.triggerPostSeqs, claim1.job.triggerPostSeqs);

      // Worker 2 completes job with its turn token
      const workerClient = new SwarmHttpClient({ apiUrl: server.url, token: claim2.job.turnToken });
      await workerClient.action("swm-lease", { action: "complete", summary: "Finished by worker-2" });
      const done = await workerClient.completeJob(claim2.job.jobId, {
        workerId: "worker-2",
        summary: "Done",
      });
      assert.equal(done.ok, true);
      assert.equal(store.getState().swarms["swm-lease"].status, "completed");
    } finally {
      await server.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("matches file globs accurately and enforces Stop-Hooks for dirty worktrees, owns boundaries, and mid-turn @mentions", async () => {
    // 1. Unit-check glob matcher
    assert.equal(matchFileGlob("src/api/users.ts", "src/api/**"), true);
    assert.equal(matchFileGlob("src/api/v2/auth.ts", "src/api/**"), true);
    assert.equal(matchFileGlob("src/ui/button.ts", "src/api/**"), false);
    assert.equal(matchFileGlob("tests/a.test.ts", "tests/*.{ts,tsx}"), true);
    assert.equal(matchFileGlob("src/foo.ts", "src/**/foo.ts"), true);
    assert.deepEqual(
      findOwnershipViolations(["src/api/ok.ts", "src/ui/bad.ts", "README.md"], ["src/api/**"]),
      ["src/ui/bad.ts", "README.md"],
    );

    // 2. End-to-end Stop-Hooks verification with Supervisor
    const { tmpRoot, repoDir, stateDir } = initTempGitRepo("swarmloop-stophooks-");
    const cleanups: Array<() => void> = [];
    let coderCalls = 0;
    let coordCalls = 0;

    const registry = new ProfileRegistry({
      "hook-coord": {
        id: "hook-coord",
        driver: "script",
        description: "Stop-Hook Coordinator",
        config: { handler: "hook-coord" },
      },
      "hook-coder": {
        id: "hook-coder",
        driver: "script",
        description: "Stop-Hook Coder",
        config: { handler: "hook-coder" },
      },
    });

    cleanups.push(
      registerScriptHandler("hook-coord", async (input) => {
        coordCalls += 1;
        const client = new SwarmHttpClient({ apiUrl: input.apiUrl, token: input.turnToken });
        if (coordCalls === 1) {
          await client.action(input.swarmId, {
            action: "add",
            name: "coder",
            profile: "hook-coder",
            workspace: "share",
            owns: ["src/api/**"],
            brief: "Implement src/api/hello.ts and report to @coordinator",
          });
          return { text: "Spawned coder." };
        }
        if (coordCalls === 2) {
          // Simulate a new @coordinator message arriving mid-turn right before coordinator tries [done]/complete!
          const humanClient = new SwarmHttpClient({ apiUrl: input.apiUrl });
          await humanClient.action(input.swarmId, {
            action: "post",
            actor: "human",
            body: "@coordinator wait, also verify the final summary!",
          });
          return {
            text: [
              "[done] Everything finished.",
              "```swarmloop",
              JSON.stringify({ complete: "Attempted premature complete" }),
              "```",
            ].join("\n"),
          };
        }
        // Turn 3: addressed the newly arrived @coordinator mention -> merge coder and complete cleanly
        await client.action(input.swarmId, { action: "kill", name: "coder", merge: true });
        return {
          text: [
            "Verified final summary after addressing human note.",
            "```swarmloop",
            JSON.stringify({ complete: "Verified & merged cleanly" }),
            "```",
          ].join("\n"),
        };
      }),
    );

    cleanups.push(
      registerScriptHandler("hook-coder", async (input) => {
        coderCalls += 1;
        if (coderCalls === 1) {
          // Turn 1: violate BOTH owns (edit forbidden.ts) AND leave dirty uncommitted file!
          fs.writeFileSync(path.join(input.cwd, "forbidden.ts"), "export const bad = 1;\n", "utf8");
          return { text: "All done! @coordinator" };
        }
        // Turn 2: self-correct after Stop-Hook rejection: remove forbidden.ts, commit owned src/api/hello.ts
        assert.match(input.prompt, /STOP-HOOK REJECTED/);
        assert.match(input.prompt, /OWNERSHIP_VIOLATION/);
        assert.match(input.prompt, /DIRTY_WORKTREE/);
        fs.rmSync(path.join(input.cwd, "forbidden.ts"), { force: true });
        fs.mkdirSync(path.join(input.cwd, "src", "api"), { recursive: true });
        fs.writeFileSync(path.join(input.cwd, "src", "api", "hello.ts"), "export const ok = true;\n", "utf8");
        git(input.cwd, ["add", "src/api/hello.ts"]);
        git(input.cwd, ["commit", "-m", "feat: add owned api module"]);
        return { text: "Fixed and committed src/api/hello.ts cleanly! @coordinator" };
      }),
    );

    const store = new EventSourcedStore(stateDir);
    const server = await startKernelHttpServer({ store, host: "127.0.0.1", port: 0 });
    const supervisor = new SwarmSupervisor({ store, registry, apiUrl: server.url, stallPollMs: 5000 });

    try {
      supervisor.start();
      const client = new SwarmHttpClient({ apiUrl: server.url });
      await client.createSwarm({
        swarmId: "swm-hooks",
        title: "Stop-Hooks Test",
        goal: "Enforce deterministic Stop-Hooks",
        rootWorkspace: repoDir,
        coordinatorProfile: "hook-coord",
      });

      await waitUntil(() => store.getState().swarms["swm-hooks"].status === "completed");

      const swarm = store.getState().swarms["swm-hooks"];
      assert.equal(coderCalls, 2, "coder should have been rejected once and succeeded on turn 2");
      assert.equal(coordCalls, 3, "coordinator should have had turn 2 [done] blocked by NEW_MENTIONS_ARRIVED and succeeded on turn 3");
      assert.ok(
        swarm.board.some((p) => p.body.includes("NEW_MENTIONS_ARRIVED")),
        "expected NEW_MENTIONS_ARRIVED Stop-Hook rejection on board",
      );
      // Verify coder's premature Turn 1 text was suppressed
      assert.equal(
        swarm.board.some((p) => p.body === "All done! @coordinator"),
        false,
      );
      // Verify owned file merged cleanly and forbidden file never landed
      assert.equal(fs.existsSync(path.join(repoDir, "src", "api", "hello.ts")), true);
      assert.equal(fs.existsSync(path.join(repoDir, "forbidden.ts")), false);
    } finally {
      await supervisor.stop();
      await server.close();
      for (const c of cleanups) c();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("prevents circular fallbackProfile loops when both profiles are rate-limited, and caps fatal_crash retries with coordinator escalation", async () => {
    const { tmpRoot, repoDir, stateDir } = initTempGitRepo("swarmloop-edgefail-");
    const cleanups: Array<() => void> = [];
    let profAHits = 0;
    let profBHits = 0;
    let crashHits = 0;
    let coordSawFailure = false;

    const registry = new ProfileRegistry({
      "cycle-a": {
        id: "cycle-a",
        driver: "script",
        description: "Cycle A",
        fallbackProfile: "cycle-b",
        cooldownMs: 120,
        config: { handler: "edge-cycle-a" },
      },
      "cycle-b": {
        id: "cycle-b",
        driver: "script",
        description: "Cycle B",
        fallbackProfile: "cycle-a",
        cooldownMs: 120,
        config: { handler: "edge-cycle-b" },
      },
      "always-crash": {
        id: "always-crash",
        driver: "script",
        description: "Always crashes",
        config: { handler: "edge-crash" },
      },
    });

    cleanups.push(
      registerScriptHandler("edge-cycle-a", async () => {
        profAHits += 1;
        return { text: "", error: "HTTP 429 rate_limit", errorKind: "rate_limit", retryAfterMs: 120 };
      }),
    );

    cleanups.push(
      registerScriptHandler("edge-cycle-b", async (input) => {
        profBHits += 1;
        if (profBHits === 1) {
          // Both cycle-a and cycle-b are now cooling down -> must wait out cooldown instead of bouncing back immediately!
          return { text: "", error: "HTTP 429 rate_limit", errorKind: "rate_limit", retryAfterMs: 120 };
        }
        const client = new SwarmHttpClient({ apiUrl: input.apiUrl, token: input.turnToken });
        if (input.prompt.includes("[MEMBER FAILURE]")) {
          coordSawFailure = true;
          await client.action(input.swarmId, { action: "complete", summary: "Handled worker crash escalation" });
          return { text: "Completed after crash escalation." };
        }
        await client.action(input.swarmId, {
          action: "add",
          name: "crasher",
          profile: "always-crash",
          workspace: "inherit",
          brief: "Run fragile step",
        });
        return { text: "Spawned crasher." };
      }),
    );

    cleanups.push(
      registerScriptHandler("edge-crash", async () => {
        crashHits += 1;
        return { text: "", error: "Segmentation fault (core dumped)", errorKind: "fatal_crash" };
      }),
    );

    const store = new EventSourcedStore(stateDir);
    const server = await startKernelHttpServer({ store, host: "127.0.0.1", port: 0 });
    const supervisor = new SwarmSupervisor({
      store,
      registry,
      apiUrl: server.url,
      stallPollMs: 5000,
      crashBackoffMs: 25,
      maxCrashRetries: 2,
    });

    try {
      supervisor.start();
      const client = new SwarmHttpClient({ apiUrl: server.url });
      await client.createSwarm({
        swarmId: "swm-edgefail",
        title: "Edge Failover & Crash Cap",
        goal: "Verify no infinite bounce or crash loop",
        rootWorkspace: repoDir,
        coordinatorProfile: "cycle-a",
      });

      await waitUntil(() => store.getState().swarms["swm-edgefail"].status === "completed");

      assert.equal(profAHits, 1, "cycle-a should fail once and fail over to cycle-b");
      assert.ok(profBHits >= 2, "cycle-b should wait out cooldown and then succeed");
      // maxCrashRetries=2 => 1 initial + 2 retries = 3 total attempts, then stop + escalate!
      assert.equal(crashHits, 3, `expected 3 crash attempts (1 + 2 retries), got ${crashHits}`);
      assert.equal(coordSawFailure, true, "coordinator must receive [MEMBER FAILURE] escalation");
      assert.equal(store.getState().swarms["swm-edgefail"].members.crasher.state, "stopped");
    } finally {
      await supervisor.stop();
      await server.close();
      for (const c of cleanups) c();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("revokes turn capability token immediately on MemberKilled and aborts branch-mode merge conflicts cleanly", async () => {
    const { tmpRoot, repoDir, stateDir } = initTempGitRepo("swarmloop-kill-branch-");
    const store = new EventSourcedStore(stateDir);
    const server = await startKernelHttpServer({ store, host: "127.0.0.1", port: 0 });

    try {
      const client = new SwarmHttpClient({ apiUrl: server.url });
      await client.createSwarm({
        swarmId: "swm-kb",
        title: "Kill & Branch Conflict",
        goal: "Check token revocation and branch mode conflict abort",
        rootWorkspace: repoDir,
        coordinatorProfile: "script",
      });

      await client.action("swm-kb", {
        action: "add",
        actor: "coordinator",
        name: "worker-a",
        profile: "script",
        workspace: "inherit",
        brief: "Work A",
      });

      // Claim worker-a's turn via HTTP pull API to get its live turnToken
      const claimed = await client.claimJob({
        workerId: "ext-1",
        swarmId: "swm-kb",
        memberName: "worker-a",
      });
      assert.ok(claimed.job);
      const workerClient = new SwarmHttpClient({ apiUrl: server.url, token: claimed.job.turnToken });

      // Coordinator kills worker-a while its turn is still claimed!
      await client.action("swm-kb", {
        action: "kill",
        actor: "coordinator",
        name: "worker-a",
        reason: "terminated mid-turn",
      });

      // Killed worker's turnToken MUST be rejected immediately with 403 INVALID_TURN_TOKEN
      await assert.rejects(
        () => workerClient.action("swm-kb", { action: "post", body: "zombie post" }),
        (err: Error & { code?: string }) => err.code === "INVALID_TURN_TOKEN",
      );

      // Verify branch-mode merge conflict cleans up rootWorkspace AND removes fetched branch ref
      const br = provisionWorkspace({
        stateDir,
        rootWorkspace: repoDir,
        swarmId: "swm-kb",
        memberName: "exp-branch",
        mode: "branch",
      });
      fs.writeFileSync(path.join(repoDir, "shared.ts"), "export const value = 'main-diverged';\n", "utf8");
      git(repoDir, ["add", "shared.ts"]);
      git(repoDir, ["commit", "-m", "main change"]);

      fs.writeFileSync(path.join(br.workspacePath, "shared.ts"), "export const value = 'branch-diverged';\n", "utf8");
      git(br.workspacePath, ["add", "shared.ts"]);
      git(br.workspacePath, ["commit", "-m", "branch conflicting change"]);

      const headBefore = git(repoDir, ["rev-parse", "HEAD"]);
      assert.throws(
        () =>
          teardownWorkspace({
            rootWorkspace: repoDir,
            workspacePath: br.workspacePath,
            branchName: br.branchName,
            mode: "branch",
            merge: true,
            memberName: "exp-branch",
          }),
        (err: unknown) => err instanceof WorkspaceError && err.code === "MERGE_CONFLICT",
      );
      assert.equal(git(repoDir, ["rev-parse", "HEAD"]), headBefore);
      assert.equal(git(repoDir, ["status", "--porcelain"]), "");
      assert.ok(fs.existsSync(br.workspacePath), "branch clone should remain intact for conflict resolution");
    } finally {
      await server.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("handles multiline Retry-After, nested brace globs, untracked nested owned dirs, and git mv ownership bypasses", () => {
    // 1. Multiline Retry-After must not read the first letter of the next line ('M' of Message) as minutes
    assert.equal(parseRetryAfterMs("Retry-After: 15\nMessage: too many requests"), 15_000);
    assert.equal(parseRetryAfterMs("Retry-After: 30 more seconds"), 30_000);

    // 2. Nested brace globs and duplicate slashes
    assert.equal(matchFileGlob("src/b/c.ts", "src/{a,b/{c,d}}.ts"), true);
    assert.equal(matchFileGlob("src/b/d.ts", "src/{a,b/{c,d}}.ts"), true);
    assert.equal(matchFileGlob("src/b/e.ts", "src/{a,b/{c,d}}.ts"), false);
    assert.equal(matchFileGlob("src//api/ok.ts", "src/api/**"), true);

    // 3. Untracked nested owned file must not false-positive as "src/", and git mv must catch deleted unowned source
    const { tmpRoot, repoDir, stateDir } = initTempGitRepo("swarmloop-gitfiles-");
    try {
      const ws = provisionWorkspace({
        stateDir,
        rootWorkspace: repoDir,
        swarmId: "swm-gf",
        memberName: "coder",
        mode: "share",
      });

      fs.mkdirSync(path.join(ws.workspacePath, "src", "api"), { recursive: true });
      fs.writeFileSync(path.join(ws.workspacePath, "src", "api", "ok.ts"), "export const ok = 1;\n", "utf8");
      const chUntracked = getWorkspaceChangedFiles({
        rootWorkspace: repoDir,
        workspacePath: ws.workspacePath,
        branchName: ws.branchName,
        mode: "share",
      });
      assert.deepEqual(chUntracked.dirtyFiles, ["src/api/ok.ts"]);
      assert.deepEqual(findOwnershipViolations(chUntracked.allChangedFiles, ["src/api/**"]), []);

      // Attempt to bypass owns:["src/api/**"] via `git mv shared.ts src/api/stolen.ts` (both staged and committed)
      fs.rmSync(path.join(ws.workspacePath, "src", "api", "ok.ts"));
      git(ws.workspacePath, ["mv", "shared.ts", "src/api/stolen.ts"]);
      const chStagedMove = getWorkspaceChangedFiles({
        rootWorkspace: repoDir,
        workspacePath: ws.workspacePath,
        branchName: ws.branchName,
        mode: "share",
      });
      assert.deepEqual(findOwnershipViolations(chStagedMove.allChangedFiles, ["src/api/**"]), ["shared.ts"]);

      git(ws.workspacePath, ["commit", "-m", "move shared.ts into owned dir"]);
      const chCommittedMove = getWorkspaceChangedFiles({
        rootWorkspace: repoDir,
        workspacePath: ws.workspacePath,
        branchName: ws.branchName,
        mode: "share",
      });
      assert.deepEqual(findOwnershipViolations(chCommittedMove.allChangedFiles, ["src/api/**"]), ["shared.ts"]);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("enforces Stop-Hooks at HTTP boundaries (mid-turn complete & /v1/jobs/:id/complete), requires job auth, and protects existing worktrees on duplicate add", async () => {
    const { tmpRoot, repoDir, stateDir } = initTempGitRepo("swarmloop-http-hooks-");
    const store = new EventSourcedStore(stateDir);
    const server = await startKernelHttpServer({ store, host: "127.0.0.1", port: 0 });

    try {
      const client = new SwarmHttpClient({ apiUrl: server.url });
      await client.createSwarm({
        swarmId: "swm-hh",
        title: "HTTP Stop-Hooks & Auth",
        goal: "Verify HTTP boundary enforcement",
        rootWorkspace: repoDir,
        coordinatorProfile: "script",
      });

      // Claim coordinator turn without workerId -> anonymous heartbeat/complete must be rejected
      const coordClaim = await client.claimJob({ swarmId: "swm-hh", memberName: "coordinator" });
      assert.ok(coordClaim.job);
      await assert.rejects(
        () => client.heartbeatJob(coordClaim.job!.jobId, { leaseMs: 2_000 }),
        (err: Error & { code?: string }) => err.code === "FORBIDDEN_ACTION",
      );

      const coordClient = new SwarmHttpClient({ apiUrl: server.url, token: coordClaim.job.turnToken });
      await coordClient.action("swm-hh", {
        action: "add",
        name: "coder",
        profile: "script",
        workspace: "share",
        owns: ["src/api/**"],
        brief: "Work on api",
      });

      const coderWs = store.getState().swarms["swm-hh"].members.coder.workspacePath;
      fs.writeFileSync(path.join(coderWs, "wip.ts"), "export const wip = true;\n", "utf8");

      // Duplicate add of existing 'coder' MUST reject AND must NOT destroy coder's existing worktree!
      await assert.rejects(
        () =>
          coordClient.action("swm-hh", {
            action: "add",
            name: "coder",
            profile: "script",
            workspace: "share",
            brief: "Duplicate coder",
          }),
        (err: Error & { code?: string }) => err.code === "MEMBER_ALREADY_EXISTS",
      );
      assert.equal(fs.existsSync(path.join(coderWs, "wip.ts")), true);

      // Mid-turn HTTP action:"complete" from coordinator MUST be rejected with STOP_HOOK_REJECTED (DIRTY_WORKER_WORKTREE)
      await assert.rejects(
        () => coordClient.action("swm-hh", { action: "complete", summary: "Premature complete" }),
        (err: Error & { code?: string }) =>
          err.code === "STOP_HOOK_REJECTED" && err.message.includes("DIRTY_WORKER_WORKTREE"),
      );
      assert.equal(store.getState().swarms["swm-hh"].status, "active");

      // External pull worker /v1/jobs/:id/complete MUST reject dirty/unowned worktree
      const coderClaim = await client.claimJob({
        workerId: "pull-1",
        swarmId: "swm-hh",
        memberName: "coder",
      });
      assert.ok(coderClaim.job);
      const coderClient = new SwarmHttpClient({ apiUrl: server.url, token: coderClaim.job.turnToken });
      await assert.rejects(
        () => coderClient.completeJob(coderClaim.job!.jobId, { summary: "Done" }),
        (err: Error & { code?: string }) =>
          err.code === "STOP_HOOK_REJECTED" &&
          err.message.includes("DIRTY_WORKTREE") &&
          err.message.includes("OWNERSHIP_VIOLATION"),
      );

      // Clean up coder's worktree -> coder /complete now succeeds
      fs.rmSync(path.join(coderWs, "wip.ts"));
      const coderDone = await coderClient.completeJob(coderClaim.job.jobId, { summary: "Clean" });
      assert.equal(coderDone.ok, true);

      // New @coordinator post arrives mid-turn -> mid-turn HTTP action:"complete" rejected by NEW_MENTIONS_ARRIVED
      await client.action("swm-hh", {
        action: "post",
        actor: "human",
        body: "@coordinator hold on, check one more thing",
      });
      await assert.rejects(
        () => coordClient.action("swm-hh", { action: "complete", summary: "Ignoring human" }),
        (err: Error & { code?: string }) =>
          err.code === "STOP_HOOK_REJECTED" && err.message.includes("NEW_MENTIONS_ARRIVED"),
      );
      assert.equal(store.getState().swarms["swm-hh"].status, "active");

      // Explicit human override complete remains unrestricted
      await client.action("swm-hh", {
        action: "complete",
        actor: "human",
        summary: "Human force complete",
      });
      assert.equal(store.getState().swarms["swm-hh"].status, "completed");
    } finally {
      await server.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("cleans untracked verifyCommand artifacts, kills verifyCommand grandchildren on timeout, and handles partial group kill conflicts", async () => {
    const { tmpRoot, repoDir, stateDir } = initTempGitRepo("swarmloop-verify-group-");
    const store = new EventSourcedStore(stateDir);
    const server = await startKernelHttpServer({ store, host: "127.0.0.1", port: 0 });

    try {
      const client = new SwarmHttpClient({ apiUrl: server.url });
      await client.createSwarm({
        swarmId: "swm-vg",
        title: "Verify & Group Kill",
        goal: "Test async verify cleanup and partial group merge conflict",
        rootWorkspace: repoDir,
        coordinatorProfile: "script",
      });

      await client.action("swm-vg", {
        action: "add",
        actor: "coordinator",
        name: "coder",
        profile: "script",
        workspace: "share",
        brief: "Parallel edits",
        n: 2,
      });

      const swarm = store.getState().swarms["swm-vg"];
      const ws1 = swarm.members["coder-1"].workspacePath;
      const ws2 = swarm.members["coder-2"].workspacePath;

      fs.writeFileSync(path.join(ws1, "shared.ts"), "export const value = 'coder-1';\n", "utf8");
      git(ws1, ["add", "shared.ts"]);
      git(ws1, ["commit", "-m", "coder-1 update"]);

      fs.writeFileSync(path.join(ws2, "shared.ts"), "export const value = 'coder-2';\n", "utf8");
      git(ws2, ["add", "shared.ts"]);
      git(ws2, ["commit", "-m", "coder-2 conflicting update"]);

      // 1. Failing verifyCommand that leaves an untracked file AND spawns a grandchild that times out
      const pidFile = path.join(tmpRoot, "verify-grandchild.pid");
      const hangScript = [
        `const fs = require('fs');`,
        `const { spawn } = require('child_process');`,
        `fs.writeFileSync('dirty-verify-artifact.log', 'temp');`,
        `const gc = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });`,
        `fs.writeFileSync(${JSON.stringify(pidFile)}, String(gc.pid));`,
        `setInterval(() => {}, 1000);`,
      ].join(" ");

      const headBefore = git(repoDir, ["rev-parse", "HEAD"]);
      await assert.rejects(
        () =>
          teardownWorkspaceAsync({
            rootWorkspace: repoDir,
            workspacePath: ws1,
            branchName: swarm.members["coder-1"].branchName,
            mode: "share",
            merge: true,
            memberName: "coder-1",
            verifyCommand: `${JSON.stringify(process.execPath)} -e ${JSON.stringify(hangScript)}`,
            verifyTimeoutMs: 250,
            verifyKillGraceMs: 150,
          }),
        (err: unknown) => err instanceof WorkspaceError && err.code === "MERGE_VERIFY_FAILED",
      );

      assert.equal(git(repoDir, ["rev-parse", "HEAD"]), headBefore);
      assert.equal(git(repoDir, ["status", "--porcelain"]), "", "untracked verify artifact must be cleaned up");
      const gcPid = Number.parseInt(fs.readFileSync(pidFile, "utf8").trim(), 10);
      assert.ok(Number.isInteger(gcPid) && gcPid > 0);
      await waitUntil(() => !isProcessAlive(gcPid), 3_000);

      // 2. Group kill --merge: coder-1 lands cleanly and is marked killed, coder-2 conflicts and remains alive with handoff
      await assert.rejects(
        () =>
          client.action("swm-vg", {
            action: "kill",
            actor: "coordinator",
            name: "coder",
            merge: true,
          }),
        (err: Error & { code?: string }) => err.code === "MERGE_CONFLICT",
      );

      const afterGroup = store.getState().swarms["swm-vg"];
      assert.equal(afterGroup.members["coder-1"].state, "killed");
      assert.notEqual(afterGroup.members["coder-2"].state, "killed");
      assert.equal(git(repoDir, ["status", "--porcelain"]), "");
      assert.equal(fs.readFileSync(path.join(repoDir, "shared.ts"), "utf8"), "export const value = 'coder-1';\n");
      assert.ok(
        afterGroup.board.some(
          (p) => p.mentions.includes("coder-2") && p.body.includes("MERGE GATE REJECTED · MERGE_CONFLICT"),
        ),
      );
    } finally {
      await server.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("prevents circular fatal_crash failover loops, enforces maxStopHookRetries escalation, and isolates #channel unread posts", async () => {
    const { tmpRoot, repoDir, stateDir } = initTempGitRepo("swarmloop-crashcycle-");
    const cleanups: Array<() => void> = [];
    let crashAHits = 0;
    let crashBHits = 0;
    let stubbornHits = 0;
    let frontendSawBackendSecret = false;
    let coordSawCrashEscalation = false;
    let coordSawStopHookEscalation = false;
    let coordStep = 0;

    const registry = new ProfileRegistry({
      "coord-prof": {
        id: "coord-prof",
        driver: "script",
        description: "Coordinator",
        config: { handler: "cc-coord" },
      },
      "crash-a": {
        id: "crash-a",
        driver: "script",
        description: "Crash A",
        fallbackProfile: "crash-b",
        config: { handler: "cc-crash-a" },
      },
      "crash-b": {
        id: "crash-b",
        driver: "script",
        description: "Crash B",
        fallbackProfile: "crash-a",
        config: { handler: "cc-crash-b" },
      },
      "stubborn-dirty": {
        id: "stubborn-dirty",
        driver: "script",
        description: "Always leaves dirty file",
        config: { handler: "cc-stubborn" },
      },
      "frontend-prof": {
        id: "frontend-prof",
        driver: "script",
        description: "Frontend worker",
        config: { handler: "cc-frontend" },
      },
    });

    cleanups.push(
      registerScriptHandler("cc-crash-a", async () => {
        crashAHits += 1;
        return { text: "", error: "Fatal crash A", errorKind: "fatal_crash" };
      }),
      registerScriptHandler("cc-crash-b", async () => {
        crashBHits += 1;
        return { text: "", error: "Fatal crash B", errorKind: "fatal_crash" };
      }),
      registerScriptHandler("cc-stubborn", async (input) => {
        stubbornHits += 1;
        fs.writeFileSync(path.join(input.cwd, "uncommitted.ts"), "export const dirty = 1;\n", "utf8");
        return { text: "Done without committing @coordinator" };
      }),
      registerScriptHandler("cc-frontend", async (input) => {
        if (input.prompt.includes("BACKEND_TOP_SECRET_42")) {
          frontendSawBackendSecret = true;
        }
        return { text: "Frontend ready @coordinator" };
      }),
      registerScriptHandler("cc-coord", async (input) => {
        coordStep += 1;
        const client = new SwarmHttpClient({ apiUrl: input.apiUrl, token: input.turnToken });
        if (input.prompt.includes("[MEMBER FAILURE]")) {
          coordSawCrashEscalation = true;
        }
        if (input.prompt.includes("[STOP-HOOK ESCALATION]")) {
          coordSawStopHookEscalation = true;
        }
        if (coordStep === 1) {
          await client.action(input.swarmId, { action: "channel", op: "create", channel: "backend" });
          await client.action(input.swarmId, { action: "channel", op: "create", channel: "frontend" });
          await client.action(input.swarmId, {
            action: "post",
            channel: "backend",
            body: "BACKEND_TOP_SECRET_42 internal note",
          });
          await client.action(input.swarmId, {
            action: "add",
            name: "fe",
            profile: "frontend-prof",
            workspace: "inherit",
            channels: ["frontend"],
            brief: "Check visibility",
          });
          await client.action(input.swarmId, {
            action: "add",
            name: "looper",
            profile: "crash-a",
            workspace: "inherit",
            brief: "Crash circularly",
          });
          await client.action(input.swarmId, {
            action: "add",
            name: "stubborn",
            profile: "stubborn-dirty",
            workspace: "share",
            brief: "Never commit",
          });
          return { text: "Spawned workers." };
        }
        if (coordSawCrashEscalation && coordSawStopHookEscalation) {
          await client.action(input.swarmId, { action: "kill", name: "stubborn", discard: true });
          await client.action(input.swarmId, { action: "complete", summary: "All escalations handled" });
          return { text: "Completed after escalations." };
        }
        return { text: "Waiting for remaining escalations." };
      }),
    );

    const store = new EventSourcedStore(stateDir);
    const server = await startKernelHttpServer({ store, host: "127.0.0.1", port: 0 });
    const supervisor = new SwarmSupervisor({
      store,
      registry,
      apiUrl: server.url,
      stallPollMs: 5000,
      crashBackoffMs: 15,
      maxCrashRetries: 1,
      maxStopHookRetries: 1,
    });

    try {
      supervisor.start();
      const client = new SwarmHttpClient({ apiUrl: server.url });
      await client.createSwarm({
        swarmId: "swm-cc",
        title: "Crash Cycle & Stop-Hook Escalation",
        goal: "Verify bounded crash failover, Stop-Hook escalation, and channel isolation",
        rootWorkspace: repoDir,
        coordinatorProfile: "coord-prof",
      });

      await waitUntil(() => store.getState().swarms["swm-cc"].status === "completed", 10_000);

      assert.equal(crashAHits, 1, "crash-a should fail once and failover to crash-b (maxCrashRetries=1)");
      assert.equal(crashBHits, 2, "crash-b should exhaust retries without bouncing back to crash-a");
      assert.equal(stubbornHits, 2, "stubborn worker should be rejected once then escalated on attempt 2");
      assert.equal(frontendSawBackendSecret, false, "scoped #backend post must not leak to #frontend worker");
      assert.equal(coordSawCrashEscalation, true);
      assert.equal(coordSawStopHookEscalation, true);
    } finally {
      await supervisor.stop();
      await server.close();
      for (const c of cleanups) c();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("handles ACP mock-server turns, pre-aborted AbortSignal without TDZ crash, and inactivity timeout with -pid cleanup", async () => {
    const tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "swarmloop-acp-")));
    try {
      const pidFile = path.join(tmpDir, "acp-grandchild.pid");
      const mockAcpServer = path.join(tmpDir, "mock-acp.mjs");
      fs.writeFileSync(
        mockAcpServer,
        `
import fs from "node:fs";
import { spawn } from "node:child_process";
import readline from "node:readline";

const mode = process.argv[2] || "ok";
if (mode === "hang") {
  const gc = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  fs.writeFileSync(${JSON.stringify(pidFile)}, String(gc.pid));
}

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const req = JSON.parse(line);
  if (req.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { protocolVersion: 1 } }) + "\\n");
  } else if (req.method === "session/new") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { sessionId: "acp-sess-1" } }) + "\\n");
  } else if (req.method === "session/prompt") {
    if (mode === "hang") {
      return; // stay silent to trigger inactivity timeout
    }
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hello from ACP" } } }
    }) + "\\n");
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { stopReason: "end_turn" } }) + "\\n");
  }
});
`,
        "utf8",
      );

      const baseInput = {
        swarmId: "swm-acp",
        turnId: "t-acp",
        memberName: "coder",
        role: "worker" as const,
        cwd: tmpDir,
        stateDir: tmpDir,
        prompt: "Say hello",
        contextFile: path.join(tmpDir, "ctx.json"),
        apiUrl: "http://127.0.0.1:1",
        turnToken: "tok",
        sessionRef: null,
      };

      // 1. Pre-aborted AbortSignal must NOT throw ReferenceError (TDZ) and must return aborted error cleanly
      const preAborted = new AbortController();
      preAborted.abort();
      const abortRes = await acpAdapter.runTurn({
        ...baseInput,
        profile: {
          id: "acp-abort",
          driver: "acp",
          description: "ACP abort test",
          command: [process.execPath, mockAcpServer, "ok"],
          config: { killGraceMs: 100 },
        },
        signal: preAborted.signal,
      });
      assert.match(abortRes.error ?? "", /aborted/i);

      // 2. Normal mock ACP turn succeeds and returns sessionRef
      const okRes = await acpAdapter.runTurn({
        ...baseInput,
        profile: {
          id: "acp-ok",
          driver: "acp",
          description: "ACP ok test",
          command: [process.execPath, mockAcpServer, "ok"],
        },
      });
      assert.equal(okRes.error, undefined);
      assert.equal(okRes.text, "Hello from ACP");
      assert.deepEqual(okRes.sessionRef, { profile: "acp-ok", sessionId: "acp-sess-1" });

      // 3. Inactivity timeout kills ACP process group (-pid) including grandchild
      const timeoutRes = await acpAdapter.runTurn({
        ...baseInput,
        profile: {
          id: "acp-hang",
          driver: "acp",
          description: "ACP hang test",
          command: [process.execPath, mockAcpServer, "hang"],
          config: { inactivityTimeoutMs: 200, timeoutMs: 5_000, killGraceMs: 100 },
        },
      });
      assert.equal(timeoutRes.errorKind, "timeout");
      assert.match(timeoutRes.error ?? "", /inactivity timeout/i);
      const gcPid = Number.parseInt(fs.readFileSync(pidFile, "utf8").trim(), 10);
      assert.ok(Number.isInteger(gcPid) && gcPid > 0);
      await waitUntil(() => !isProcessAlive(gcPid), 3_000);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("gates mid-turn turn-authenticated action:'post' [done] claims on dirty share/branch worktrees and owns violations without blocking normal progress posts", async () => {
    // 1. Unit check isDoneClaimText for leading @mentions, multiline, sentence-prefixed, trailing, and false-positive guards
    assert.equal(isDoneClaimText("[done] Finished all tasks"), true);
    assert.equal(isDoneClaimText("@coordinator [done] ready for merge"), true);
    assert.equal(isDoneClaimText("@coordinator, @reviewer: [DONE] verified"), true);
    assert.equal(isDoneClaimText("@coordinator - [done] ready"), true);
    assert.equal(isDoneClaimText("@coordinator\n[done] committed"), true);
    assert.equal(isDoneClaimText("Implemented parser.\n@coordinator [done]"), true);
    assert.equal(isDoneClaimText("All set! @coordinator [done] ready for review"), true);
    assert.equal(isDoneClaimText("Committed feature. [done] @coordinator"), true);
    assert.equal(
      isDoneClaimText("@reviewer Confirm multiply.ts and post @coordinator [done] approved."),
      false,
    );
    assert.equal(isDoneClaimText("@reviewer Confirm multiply.ts and post @coordinator [done]"), false);
    assert.equal(isDoneClaimText("Please don't post @coordinator [done]"), false);
    assert.equal(isDoneClaimText("Still working, not [done] yet"), false);
    assert.equal(isDoneClaimText("Still working, not [done]"), false);
    assert.equal(isDoneClaimText("Use `[done]` when finished"), false);

    const { tmpRoot, repoDir, stateDir } = initTempGitRepo("swarmloop-post-gate-");
    const store = new EventSourcedStore(stateDir);
    const server = await startKernelHttpServer({ store, host: "127.0.0.1", port: 0 });

    try {
      const client = new SwarmHttpClient({ apiUrl: server.url });
      await client.createSwarm({
        swarmId: "swm-pg",
        title: "Mid-Turn Post Stop-Hook Gate",
        goal: "Prevent premature @coordinator [done] wakeup",
        rootWorkspace: repoDir,
        coordinatorProfile: "script",
      });

      // Consume coordinator's initial turn so coordinator is idle and waiting
      const coordClaim = await client.claimJob({ swarmId: "swm-pg", memberName: "coordinator" });
      assert.ok(coordClaim.job);
      const coordClient = new SwarmHttpClient({ apiUrl: server.url, token: coordClaim.job.turnToken });
      await coordClient.action("swm-pg", {
        action: "add",
        name: "share-w",
        profile: "script",
        workspace: "share",
        owns: ["src/api/**"],
        brief: "Implement src/api/feature.ts",
      });
      await coordClient.action("swm-pg", {
        action: "add",
        name: "branch-w",
        profile: "script",
        workspace: "branch",
        owns: ["src/ui/**"],
        brief: "Implement src/ui/view.ts",
      });
      await coordClient.completeJob(coordClaim.job.jobId, { summary: "Spawned workers" });
      assert.equal(listReadyMembers(store.getState().swarms["swm-pg"]).includes("coordinator"), false);

      // Claim share-w turn
      const shareClaim = await client.claimJob({
        workerId: "w-share",
        swarmId: "swm-pg",
        memberName: "share-w",
      });
      assert.ok(shareClaim.job);
      const shareClient = new SwarmHttpClient({ apiUrl: server.url, token: shareClaim.job.turnToken });
      const shareWs = shareClaim.job.workspacePath;

      // Dirty + out-of-bounds file -> mid-turn "@coordinator [done]" (including multiline & prose-prefixed) MUST be rejected with 409 STOP_HOOK_REJECTED
      fs.writeFileSync(path.join(shareWs, "forbidden.ts"), "export const nope = 1;\n", "utf8");
      for (const body of [
        "@coordinator [done] finished!",
        "Implemented feature.\n@coordinator [done]",
        "All set! @coordinator [done] ready to merge",
      ]) {
        await assert.rejects(
          () =>
            shareClient.action("swm-pg", {
              action: "post",
              body,
            }),
          (err: Error & { code?: string; statusCode?: number }) =>
            err.statusCode === 409 &&
            err.code === "STOP_HOOK_REJECTED" &&
            err.message.includes("DIRTY_WORKTREE") &&
            err.message.includes("OWNERSHIP_VIOLATION"),
        );
      }
      // Coordinator MUST NOT be woken!
      assert.equal(listReadyMembers(store.getState().swarms["swm-pg"]).includes("coordinator"), false);

      // Regular non-[done] progress/question post mid-turn MUST still succeed
      const progressRes = await shareClient.action("swm-pg", {
        action: "post",
        body: "WIP update: investigating src/api layout (not done yet)",
      });
      assert.equal(progressRes.ok, true);

      // Remove forbidden.ts, write owned file WITHOUT committing -> still rejected by DIRTY_WORKTREE
      fs.rmSync(path.join(shareWs, "forbidden.ts"));
      fs.mkdirSync(path.join(shareWs, "src", "api"), { recursive: true });
      fs.writeFileSync(path.join(shareWs, "src", "api", "feature.ts"), "export const ok = true;\n", "utf8");
      await assert.rejects(
        () =>
          shareClient.action("swm-pg", {
            action: "post",
            body: "@coordinator [done] ready to review",
          }),
        (err: Error & { code?: string; statusCode?: number }) =>
          err.statusCode === 409 &&
          err.code === "STOP_HOOK_REJECTED" &&
          err.message.includes("DIRTY_WORKTREE") &&
          !err.message.includes("OWNERSHIP_VIOLATION"),
      );
      assert.equal(listReadyMembers(store.getState().swarms["swm-pg"]).includes("coordinator"), false);

      // Commit owned file -> mid-turn "@coordinator [done]" now succeeds and wakes @coordinator!
      git(shareWs, ["add", "src/api/feature.ts"]);
      git(shareWs, ["commit", "-m", "feat: add owned api feature"]);
      const donePost = await shareClient.action("swm-pg", {
        action: "post",
        body: "@coordinator [done] committed src/api/feature.ts",
      });
      assert.equal(donePost.ok, true);
      assert.equal(listReadyMembers(store.getState().swarms["swm-pg"]).includes("coordinator"), true);
      await shareClient.completeJob(shareClaim.job.jobId, { summary: "Committed cleanly" });

      // Also verify branch-mode worktree dirty file blocks mid-turn "@coordinator [done]"
      const branchClaim = await client.claimJob({
        workerId: "w-branch",
        swarmId: "swm-pg",
        memberName: "branch-w",
      });
      assert.ok(branchClaim.job);
      const branchClient = new SwarmHttpClient({ apiUrl: server.url, token: branchClaim.job.turnToken });
      fs.mkdirSync(path.join(branchClaim.job.workspacePath, "src", "ui"), { recursive: true });
      fs.writeFileSync(
        path.join(branchClaim.job.workspacePath, "src", "ui", "view.ts"),
        "export const ui = 1;\n",
        "utf8",
      );
      await assert.rejects(
        () =>
          branchClient.action("swm-pg", {
            action: "post",
            body: "@coordinator [done] branch done",
          }),
        (err: Error & { code?: string; statusCode?: number }) =>
          err.statusCode === 409 &&
          err.code === "STOP_HOOK_REJECTED" &&
          err.message.includes("DIRTY_WORKTREE"),
      );
      git(branchClaim.job.workspacePath, ["add", "src/ui/view.ts"]);
      git(branchClaim.job.workspacePath, ["commit", "-m", "feat: add ui view"]);
      const branchDone = await branchClient.action("swm-pg", {
        action: "post",
        body: "@coordinator [done] branch committed",
      });
      assert.equal(branchDone.ok, true);
    } finally {
      await server.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("rotates bloated worker sessions end-to-end with Checkpoint Handoff Packet containing brief, progress posts, git state, and unread delta", async () => {
    const { tmpRoot, repoDir, stateDir } = initTempGitRepo("swarmloop-rotation-e2e-");
    const cleanups: Array<() => void> = [];
    const workerTurns: Array<{
      turnNo: number;
      sessionRef: unknown;
      prompt: string;
      contextJson: Record<string, unknown>;
    }> = [];
    let coordTurns = 0;

    const registry = new ProfileRegistry({
      "rot-coord": {
        id: "rot-coord",
        driver: "script",
        description: "Rotation Coordinator",
        config: { handler: "rot-coord" },
      },
      "rot-worker": {
        id: "rot-worker",
        driver: "script",
        description: "Rotation Worker",
        config: { handler: "rot-worker" },
      },
    });

    cleanups.push(
      registerScriptHandler("rot-coord", async (input) => {
        coordTurns += 1;
        const client = new SwarmHttpClient({ apiUrl: input.apiUrl, token: input.turnToken });
        if (coordTurns === 1) {
          await client.action(input.swarmId, {
            action: "add",
            name: "builder",
            profile: "rot-worker",
            workspace: "share",
            brief: "Build incremental parser module",
          });
          return { text: "Spawned @builder for step 1." };
        }
        if (coordTurns === 2) {
          return { text: "@builder proceed to step 2" };
        }
        if (coordTurns === 3) {
          return { text: "@builder proceed to step 3 (post-rotation checkpoint)" };
        }
        await client.action(input.swarmId, { action: "kill", name: "builder", merge: true });
        await client.action(input.swarmId, { action: "complete", summary: "Rotation handoff verified" });
        return { text: "Completed after session rotation." };
      }),
      registerScriptHandler("rot-worker", async (input) => {
        const turnNo = workerTurns.length + 1;
        const contextJson = JSON.parse(fs.readFileSync(input.contextFile, "utf8")) as Record<string, unknown>;
        workerTurns.push({
          turnNo,
          sessionRef: input.sessionRef,
          prompt: input.prompt,
          contextJson,
        });

        if (turnNo === 1) {
          fs.writeFileSync(path.join(input.cwd, "parser.ts"), "export const step = 1;\n", "utf8");
          git(input.cwd, ["add", "parser.ts"]);
          git(input.cwd, ["commit", "-m", "feat: parser step 1"]);
          return {
            text: "Progress: completed parser step 1. @coordinator",
            sessionRef: { profile: "rot-worker", sessionId: "sess-old-1" },
            usage: { inputTokens: 600, outputTokens: 120 },
          };
        }
        if (turnNo === 2) {
          fs.writeFileSync(path.join(input.cwd, "parser.ts"), "export const step = 2;\n", "utf8");
          git(input.cwd, ["add", "parser.ts"]);
          git(input.cwd, ["commit", "-m", "feat: parser step 2"]);
          return {
            text: "Progress: completed parser step 2. @coordinator",
            sessionRef: { profile: "rot-worker", sessionId: "sess-old-1" },
            usage: { inputTokens: 550, outputTokens: 110 },
          };
        }
        return {
          text: "@coordinator [done] finished step 3 on fresh rotated session",
          sessionRef: { profile: "rot-worker", sessionId: "sess-fresh-2" },
          usage: { inputTokens: 200, outputTokens: 60 },
        };
      }),
    );

    const store = new EventSourcedStore(stateDir);
    const server = await startKernelHttpServer({ store, host: "127.0.0.1", port: 0 });
    const supervisor = new SwarmSupervisor({ store, registry, apiUrl: server.url, stallPollMs: 5000 });

    try {
      supervisor.start();
      const client = new SwarmHttpClient({ apiUrl: server.url });
      await client.createSwarm({
        swarmId: "swm-rot-e2e",
        title: "Session Compaction Rotation E2E",
        goal: "Verify automatic session rotation and Checkpoint Handoff Packet",
        rootWorkspace: repoDir,
        coordinatorProfile: "rot-coord",
        limits: { maxSessionInputTokens: 1_000 },
      });

      await waitUntil(() => store.getState().swarms["swm-rot-e2e"].status === "completed");

      assert.equal(workerTurns.length, 3);
      // Turn 1: initial (sessionRef=null)
      assert.equal(workerTurns[0].sessionRef, null);
      // Turn 2: native_resume with sess-old-1 (600 < 1000)
      assert.deepEqual(workerTurns[1].sessionRef, { profile: "rot-worker", sessionId: "sess-old-1" });
      // Turn 3: rotated after 600+550=1150 >= 1000 -> sessionRef cleared to null & Checkpoint Handoff Packet delivered!
      assert.equal(workerTurns[2].sessionRef, null);
      assert.match(workerTurns[2].prompt, /CHECKPOINT HANDOFF PACKET/);
      assert.match(workerTurns[2].prompt, /Build incremental parser module/);
      assert.match(workerTurns[2].prompt, /completed parser step 1/);
      assert.match(workerTurns[2].prompt, /completed parser step 2/);
      assert.match(workerTurns[2].prompt, /Workspace Git State/);
      assert.match(workerTurns[2].prompt, /parser\.ts/);
      assert.match(workerTurns[2].prompt, /proceed to step 3 \(post-rotation checkpoint\)/);
      const cp = workerTurns[2].contextJson.checkpointHandoff as {
        workspaceSummary?: { diffStat?: string };
      };
      assert.ok(cp);
      assert.match(cp.workspaceSummary?.diffStat ?? "", /parser\.ts/);

      const swarm = store.getState().swarms["swm-rot-e2e"];
      assert.equal(swarm.members.builder.sessionRotationCount, 1);
      assert.equal(swarm.members.builder.sessionInputTokens, 200);
      assert.equal(swarm.members.builder.usage.inputTokens, 1_350);
      assert.equal(swarm.members.builder.sessionRef?.sessionId, "sess-fresh-2");
    } finally {
      await supervisor.stop();
      await server.close();
      for (const c of cleanups) c();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("runs standalone HTTP SwarmPullWorker end-to-end with heartbeat renewal, lease expiry recovery, and CLI worker process", async () => {
    const { tmpRoot, repoDir, stateDir } = initTempGitRepo("swarmloop-pull-worker-");
    const cleanups: Array<() => void> = [];
    const store = new EventSourcedStore(stateDir);
    const server = await startKernelHttpServer({ store, host: "127.0.0.1", port: 0 });

    try {
      const client = new SwarmHttpClient({ apiUrl: server.url });

      // Part A: Heartbeat renewal keeps a slow job (> leaseMs) alive so another worker cannot steal it
      let slowWorkerStarted = false;
      let slowWorkerCompleted = false;
      const registryA = new ProfileRegistry({
        "pull-slow": {
          id: "pull-slow",
          driver: "script",
          description: "Slow pull job needing heartbeats",
          config: { handler: "pull-slow-handler" },
        },
      });
      cleanups.push(
        registerScriptHandler("pull-slow-handler", async (input) => {
          slowWorkerStarted = true;
          await new Promise((r) => setTimeout(r, 1_550));
          const tc = new SwarmHttpClient({ apiUrl: input.apiUrl, token: input.turnToken });
          await tc.action(input.swarmId, { action: "complete", summary: "Completed with live heartbeats" });
          slowWorkerCompleted = true;
          return { text: "Slow job finished cleanly" };
        }),
      );

      await client.createSwarm({
        swarmId: "swm-pull-hb",
        title: "Pull Worker Heartbeat",
        goal: "Keep job alive via HTTP heartbeat",
        rootWorkspace: repoDir,
        coordinatorProfile: "pull-slow",
      });

      const workerHb = new SwarmPullWorker({
        apiUrl: server.url,
        registry: registryA,
        workerId: "pw-hb-1",
        stateDir: path.join(tmpRoot, "pw-hb-1"),
        swarmId: "swm-pull-hb",
        leaseMs: 1_000,
        heartbeatIntervalMs: 250,
        pollIntervalMs: 30,
      });

      const workerRival = new SwarmPullWorker({
        apiUrl: server.url,
        registry: registryA,
        workerId: "pw-rival",
        stateDir: path.join(tmpRoot, "pw-rival"),
        swarmId: "swm-pull-hb",
        leaseMs: 1_000,
        heartbeatIntervalMs: 300,
        pollIntervalMs: 80,
      });

      workerHb.start();
      await waitUntil(() => slowWorkerStarted, 3_000);
      // Start rival worker while pw-hb-1 is still running beyond initial 1000ms lease
      workerRival.start();
      await waitUntil(
        () =>
          store.getState().swarms["swm-pull-hb"].status === "completed" &&
          workerHb.getStats().completed === 1,
        6_000,
      );
      const rivalClaims = workerRival.getStats().claimed;
      const hbStats = workerHb.getStats();
      await workerHb.stop();
      await workerRival.stop();

      assert.equal(slowWorkerCompleted, true);
      assert.equal(hbStats.claimed, 1);
      assert.equal(hbStats.completed, 1);
      assert.ok(hbStats.heartbeatsSent >= 3, `expected >= 3 heartbeats, got ${hbStats.heartbeatsSent}`);
      assert.equal(rivalClaims, 0, "rival worker must not steal a heartbeated lease");

      // Part B: Lease expiry recovery + lease-loss abort on stale heartbeat
      let stalledAttempts = 0;
      let stalledAborted = false;
      let recoveredByW2 = false;
      const registryB = new ProfileRegistry({
        "pull-stall": {
          id: "pull-stall",
          driver: "script",
          description: "Stall handler for worker-1",
          config: { handler: "pull-stall-w1" },
        },
      });
      const registryB2 = new ProfileRegistry({
        "pull-stall": {
          id: "pull-stall",
          driver: "script",
          description: "Healthy handler for worker-2",
          config: { handler: "pull-recover-w2" },
        },
      });
      cleanups.push(
        registerScriptHandler("pull-stall-w1", async (input) => {
          stalledAttempts += 1;
          await new Promise<void>((resolve) => {
            const t = setTimeout(resolve, 10_000);
            t.unref?.();
            input.signal?.addEventListener(
              "abort",
              () => {
                stalledAborted = true;
                clearTimeout(t);
                resolve();
              },
              { once: true },
            );
          });
          return { text: "Should never complete" };
        }),
        registerScriptHandler("pull-recover-w2", async (input) => {
          recoveredByW2 = true;
          const tc = new SwarmHttpClient({ apiUrl: input.apiUrl, token: input.turnToken });
          await tc.action(input.swarmId, { action: "complete", summary: "Recovered by pull-worker-2" });
          return { text: "Recovered cleanly" };
        }),
      );

      await client.createSwarm({
        swarmId: "swm-pull-expire",
        title: "Pull Worker Lease Expiry Recovery",
        goal: "Recover expired lease automatically over HTTP",
        rootWorkspace: repoDir,
        coordinatorProfile: "pull-stall",
      });

      const stalledWorker = new SwarmPullWorker({
        apiUrl: server.url,
        registry: registryB,
        workerId: "pw-stalled-1",
        stateDir: path.join(tmpRoot, "pw-stalled-1"),
        swarmId: "swm-pull-expire",
        maxConcurrentJobs: 1,
        leaseMs: 1_000,
        heartbeatIntervalMs: 1_300, // slower than 1000ms lease -> lease expires, then stale heartbeat sees 404 and aborts!
        pollIntervalMs: 40,
      });
      const recoveryWorker = new SwarmPullWorker({
        apiUrl: server.url,
        registry: registryB2,
        workerId: "pw-recovery-2",
        stateDir: path.join(tmpRoot, "pw-recovery-2"),
        swarmId: "swm-pull-expire",
        leaseMs: 5_000,
        heartbeatIntervalMs: 1_000,
        pollIntervalMs: 60,
      });

      stalledWorker.start();
      await waitUntil(() => stalledAttempts === 1, 3_000);
      // Start recoveryWorker — it will poll, expire pw-stalled-1's 1s lease, reclaim the rewound turn, and complete!
      recoveryWorker.start();
      await waitUntil(
        () =>
          store.getState().swarms["swm-pull-expire"].status === "completed" &&
          recoveryWorker.getStats().completed === 1 &&
          stalledAborted,
        6_000,
      );

      const recStats = recoveryWorker.getStats();
      const stalledStats = stalledWorker.getStats();
      await stalledWorker.stop();
      await recoveryWorker.stop();

      assert.equal(recoveredByW2, true);
      assert.equal(recStats.claimed, 1);
      assert.equal(recStats.completed, 1);
      assert.equal(stalledAborted, true, "stalled worker must abort local execution on lease loss");
      assert.ok(stalledStats.leaseLosses >= 1, `expected leaseLosses >= 1, got ${stalledStats.leaseLosses}`);
      const expiredSwarm = store.getState().swarms["swm-pull-expire"];
      assert.ok(
        Object.values(expiredSwarm.turns).some((t) => t.status === "failed" && t.error === "lease_expired"),
        "expected first turn to fail with lease_expired",
      );

      // Part B2: Pull worker /v1/jobs/:id/fail retry on transient error (rate_limit) + recovery
      let flakyHits = 0;
      const registryFlaky = new ProfileRegistry({
        "pull-flaky": {
          id: "pull-flaky",
          driver: "script",
          description: "Rate-limited once then succeeds",
          config: { handler: "pull-flaky-handler" },
        },
      });
      cleanups.push(
        registerScriptHandler("pull-flaky-handler", async (input) => {
          flakyHits += 1;
          if (flakyHits === 1) {
            return {
              text: "",
              error: "HTTP 429 Too Many Requests",
              errorKind: "rate_limit",
              retryAfterMs: 120,
            };
          }
          const tc = new SwarmHttpClient({ apiUrl: input.apiUrl, token: input.turnToken });
          await tc.action(input.swarmId, { action: "complete", summary: "Recovered after /fail cooldown" });
          return { text: "Recovered after 429" };
        }),
      );

      await client.createSwarm({
        swarmId: "swm-pull-fail",
        title: "Pull Worker Fail & Retry",
        goal: "Verify /v1/jobs/:id/fail cooldown and recovery",
        rootWorkspace: repoDir,
        coordinatorProfile: "pull-flaky",
      });

      const flakyWorker = new SwarmPullWorker({
        apiUrl: server.url,
        registry: registryFlaky,
        workerId: "pw-flaky-1",
        stateDir: path.join(tmpRoot, "pw-flaky-1"),
        swarmId: "swm-pull-fail",
        leaseMs: 5_000,
        heartbeatIntervalMs: 1_000,
        pollIntervalMs: 40,
      });
      flakyWorker.start();
      await waitUntil(
        () =>
          store.getState().swarms["swm-pull-fail"].status === "completed" &&
          flakyWorker.getStats().completed === 1,
        6_000,
      );
      const flakyStats = flakyWorker.getStats();
      await flakyWorker.stop();
      assert.equal(flakyHits, 2);
      assert.equal(flakyStats.failed, 1);
      assert.equal(flakyStats.completed, 1);

      // Part C: Real CLI child process `swarmloop worker --api <url>` executes a command profile strictly over HTTP
      const cliProfilesPath = path.join(tmpRoot, "cli-profiles.json");
      const cliAgentScript = path.join(tmpRoot, "cli-agent.mjs");
      fs.writeFileSync(
        cliAgentScript,
        `console.log("CLI pull worker done\\n\`\`\`swarmloop\\n" + JSON.stringify({ complete: "Completed by CLI pull-worker" }) + "\\n\`\`\`");\n`,
        "utf8",
      );
      fs.writeFileSync(
        cliProfilesPath,
        JSON.stringify({
          "cli-cmd": {
            id: "cli-cmd",
            driver: "command",
            description: "CLI pull worker command profile",
            command: [process.execPath, cliAgentScript],
          },
        }),
        "utf8",
      );

      await client.createSwarm({
        swarmId: "swm-pull-cli",
        title: "CLI Pull Worker E2E",
        goal: "Verify swarmloop worker CLI subprocess",
        rootWorkspace: repoDir,
        coordinatorProfile: "cli-cmd",
      });

      const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
      const cliBin = path.join(repoRoot, "bin", "swarmloop.ts");
      const cliChild = spawn(
        process.execPath,
        [
          cliBin,
          "worker",
          "--api",
          server.url,
          "--worker-id",
          "cli-worker-1",
          "--swarm",
          "swm-pull-cli",
          "--profile",
          "cli-cmd",
          "--profiles",
          cliProfilesPath,
          "--state-dir",
          path.join(tmpRoot, "cli-worker-state"),
          "--poll-ms",
          "50",
          "--lease-ms",
          "5000",
          "--heartbeat-ms",
          "1000",
        ],
        { stdio: ["ignore", "pipe", "pipe"] },
      );

      try {
        await waitUntil(() => store.getState().swarms["swm-pull-cli"].status === "completed", 8_000);
        assert.equal(store.getState().swarms["swm-pull-cli"].status, "completed");
      } finally {
        cliChild.kill("SIGTERM");
        await new Promise<void>((resolve) => {
          const t = setTimeout(() => {
            cliChild.kill("SIGKILL");
            resolve();
          }, 2_000);
          t.unref?.();
          cliChild.once("exit", () => {
            clearTimeout(t);
            resolve();
          });
        });
      }
    } finally {
      await server.close();
      for (const c of cleanups) c();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("enforces atomic Stop-Hooks, retry feedback, multi-worker escalation, shutdown release, and sessionRef validation on SwarmPullWorker", async () => {
    const { tmpRoot, repoDir, stateDir } = initTempGitRepo("swarmloop-pull-hooks-");
    const cleanups: Array<() => void> = [];
    const store = new EventSourcedStore(stateDir);
    const server = await startKernelHttpServer({ store, host: "127.0.0.1", port: 0 });

    try {
      const client = new SwarmHttpClient({ apiUrl: server.url });

      // Part 1: Atomic Stop-Hooks on non-[done] final post + retry prompt feedback + self-fix + session rotation over HTTP
      let coderAttempts = 0;
      let retrySawStopHookFeedback = false;
      let rotatedTurnSawBranchDiffStat = false;
      let coordTurns = 0;

      const registry1 = new ProfileRegistry({
        "ph-coord": {
          id: "ph-coord",
          driver: "script",
          description: "Pull-hook coordinator",
          config: { handler: "ph-coord" },
        },
        "ph-coder": {
          id: "ph-coder",
          driver: "script",
          description: "Pull-hook coder",
          config: { handler: "ph-coder" },
        },
      });

      cleanups.push(
        registerScriptHandler("ph-coord", async (input) => {
          coordTurns += 1;
          const tc = new SwarmHttpClient({ apiUrl: input.apiUrl, token: input.turnToken });
          if (coordTurns === 1) {
            await tc.action(input.swarmId, {
              action: "add",
              name: "coder",
              profile: "ph-coder",
              workspace: "share",
              brief: "Implement feature.ts cleanly",
            });
            return { text: "Assigned @coder." };
          }
          if (coordTurns === 2) {
            // Must ONLY be woken AFTER coder actually committed feature.ts (not on dirty attempt 1!)
            const coderWs = store.getState().swarms[input.swarmId].members.coder.workspacePath;
            assert.equal(git(coderWs, ["status", "--porcelain"]), "", "coordinator must not wake while coder worktree is dirty");
            return { text: "@coder now verify on rotated session" };
          }
          await tc.action(input.swarmId, { action: "kill", name: "coder", merge: true });
          await tc.action(input.swarmId, { action: "complete", summary: "Pull-worker Stop-Hook + rotation verified" });
          return { text: "All done." };
        }),
        registerScriptHandler("ph-coder", async (input) => {
          coderAttempts += 1;
          if (coderAttempts === 1) {
            // Leave feature.ts uncommitted and return a plain text mention (NO [done]!) -> MUST NOT wake @coordinator!
            fs.writeFileSync(path.join(input.cwd, "feature.ts"), "export const feat = 1;\n", "utf8");
            return {
              text: "Finished feature.ts! @coordinator",
              sessionRef: { profile: "ph-coder", sessionId: "ph-sess-1" },
              usage: { inputTokens: 1_200, outputTokens: 100 },
            };
          }
          if (coderAttempts === 2) {
            if (
              input.prompt.includes("PREVIOUS TURN REJECTED BY STOP-HOOK") &&
              input.prompt.includes("DIRTY_WORKTREE") &&
              input.prompt.includes("feature.ts")
            ) {
              retrySawStopHookFeedback = true;
            }
            git(input.cwd, ["add", "feature.ts"]);
            git(input.cwd, ["commit", "-m", "feat: commit feature.ts after stop-hook feedback"]);
            return {
              text: "@coordinator [done] committed feature.ts",
              sessionRef: { profile: "ph-coder", sessionId: "ph-sess-1" },
              usage: { inputTokens: 1_200, outputTokens: 100 },
            };
          }
          // Turn 3 (after crossing maxSessionInputTokens=1000 on attempt 2): must receive Checkpoint Handoff with committed feature.ts diffStat
          if (
            input.sessionRef === null &&
            input.prompt.includes("CHECKPOINT HANDOFF PACKET") &&
            input.prompt.includes("feature.ts")
          ) {
            rotatedTurnSawBranchDiffStat = true;
          }
          return {
            text: "@coordinator [done] verified on fresh rotated session",
            sessionRef: { profile: "ph-coder", sessionId: "ph-sess-2" },
            usage: { inputTokens: 150, outputTokens: 40 },
          };
        }),
      );

      await client.createSwarm({
        swarmId: "swm-pull-hooks",
        title: "Pull Worker Stop-Hooks & Rotation",
        goal: "Verify atomic Stop-Hooks, retry feedback, and HTTP rotation",
        rootWorkspace: repoDir,
        coordinatorProfile: "ph-coord",
        limits: { maxSessionInputTokens: 1_000 },
      });

      const worker1 = new SwarmPullWorker({
        apiUrl: server.url,
        registry: registry1,
        workerId: "pw-hooks-1",
        stateDir: path.join(tmpRoot, "pw-hooks-1"),
        swarmId: "swm-pull-hooks",
        maxStopHookRetries: 2,
        pollIntervalMs: 30,
        leaseMs: 5_000,
        heartbeatIntervalMs: 1_000,
      });
      worker1.start();
      await waitUntil(() => store.getState().swarms["swm-pull-hooks"].status === "completed", 8_000);
      const stats1 = worker1.getStats();
      await worker1.stop();

      assert.equal(coderAttempts, 3);
      assert.equal(coordTurns, 3);
      assert.equal(retrySawStopHookFeedback, true, "retried pull-worker turn must receive Stop-Hook violation feedback");
      assert.equal(rotatedTurnSawBranchDiffStat, true, "HTTP rotated turn must receive committed branch diffStat");
      assert.equal(stats1.stopHookRejections, 1);

      // Part 2: Cross-worker maxStopHookRetries escalation to @coordinator + unconfigured profile non-stealing
      let stubbornRuns = 0;
      let coordEscalated = false;
      const registryEsc = new ProfileRegistry({
        "esc-coord": {
          id: "esc-coord",
          driver: "script",
          description: "Escalation coord",
          config: { handler: "esc-coord" },
        },
        "esc-stubborn": {
          id: "esc-stubborn",
          driver: "script",
          description: "Always dirty worker",
          config: { handler: "esc-stubborn" },
        },
      });
      const registryUnrelated = new ProfileRegistry({
        "other-only": {
          id: "other-only",
          driver: "script",
          description: "Unrelated profile",
          config: { handler: "esc-stubborn" },
        },
      });
      cleanups.push(
        registerScriptHandler("esc-coord", async (input) => {
          const tc = new SwarmHttpClient({ apiUrl: input.apiUrl, token: input.turnToken });
          if (input.prompt.includes("[STOP-HOOK ESCALATION]")) {
            coordEscalated = true;
            await tc.action(input.swarmId, { action: "kill", name: "dirtyw", discard: true });
            await tc.action(input.swarmId, { action: "complete", summary: "Handled pull-worker escalation" });
            return { text: "Escalation resolved." };
          }
          await tc.action(input.swarmId, {
            action: "add",
            name: "dirtyw",
            profile: "esc-stubborn",
            workspace: "share",
            brief: "Leave dirty files",
          });
          return { text: "Added @dirtyw." };
        }),
        registerScriptHandler("esc-stubborn", async (input) => {
          stubbornRuns += 1;
          fs.writeFileSync(path.join(input.cwd, "dirty.ts"), "export const bad = 1;\n", "utf8");
          return { text: "@coordinator [done] never committed" };
        }),
      );

      await client.createSwarm({
        swarmId: "swm-pull-esc",
        title: "Cross-Worker Stop-Hook Escalation",
        goal: "Verify maxStopHookRetries across two pull workers",
        rootWorkspace: repoDir,
        coordinatorProfile: "esc-coord",
      });

      // Unrelated worker without esc-coord/esc-stubborn in its registry must NOT steal jobs
      const unrelatedWorker = new SwarmPullWorker({
        apiUrl: server.url,
        registry: registryUnrelated,
        workerId: "pw-unrelated",
        stateDir: path.join(tmpRoot, "pw-unrelated"),
        swarmId: "swm-pull-esc",
        pollIntervalMs: 30,
      });
      assert.equal(await unrelatedWorker.pollOnce(), false, "worker must not claim profiles missing from its registry");

      const pwA = new SwarmPullWorker({
        apiUrl: server.url,
        registry: registryEsc,
        workerId: "pw-esc-a",
        stateDir: path.join(tmpRoot, "pw-esc-a"),
        swarmId: "swm-pull-esc",
        maxStopHookRetries: 1,
        pollIntervalMs: 25,
      });
      const pwB = new SwarmPullWorker({
        apiUrl: server.url,
        registry: registryEsc,
        workerId: "pw-esc-b",
        stateDir: path.join(tmpRoot, "pw-esc-b"),
        swarmId: "swm-pull-esc",
        maxStopHookRetries: 1,
        pollIntervalMs: 25,
      });
      pwA.start();
      pwB.start();
      await waitUntil(() => store.getState().swarms["swm-pull-esc"].status === "completed", 8_000);
      await pwA.stop();
      await pwB.stop();

      assert.equal(stubbornRuns, 2, "two pull workers must enforce maxStopHookRetries=1 globally (2 total attempts)");
      assert.equal(coordEscalated, true, "exhausted Stop-Hook retries must notify @coordinator");

      // Part 3: Malformed sessionRef validation on /v1/jobs/:id/complete + graceful worker.stop() immediate lease release
      let holdStarted = false;
      const registryHold = new ProfileRegistry({
        "hold-prof": {
          id: "hold-prof",
          driver: "script",
          description: "Holds until aborted",
          config: { handler: "hold-handler" },
        },
      });
      cleanups.push(
        registerScriptHandler("hold-handler", async (input) => {
          holdStarted = true;
          await new Promise<void>((resolve) => {
            const t = setTimeout(resolve, 10_000);
            t.unref?.();
            input.signal?.addEventListener(
              "abort",
              () => {
                clearTimeout(t);
                resolve();
              },
              { once: true },
            );
          });
          return { text: "aborted" };
        }),
      );

      await client.createSwarm({
        swarmId: "swm-pull-stop",
        title: "Graceful Shutdown & Validation",
        goal: "Release lease immediately on stop() and reject bad sessionRef",
        rootWorkspace: repoDir,
        coordinatorProfile: "hold-prof",
      });

      const stopWorker = new SwarmPullWorker({
        apiUrl: server.url,
        registry: registryHold,
        workerId: "pw-stop-1",
        stateDir: path.join(tmpRoot, "pw-stop-1"),
        swarmId: "swm-pull-stop",
        leaseMs: 60_000,
        pollIntervalMs: 25,
      });
      stopWorker.start();
      await waitUntil(() => holdStarted, 3_000);
      await stopWorker.stop();

      // Lease must be released immediately (NOT stuck for 60s!) so another client can claim right away
      const reclaimed = await client.claimJob({
        workerId: "pw-reclaim",
        swarmId: "swm-pull-stop",
        memberName: "coordinator",
      });
      assert.ok(reclaimed.job, "job lease should be immediately reclaimable after graceful worker.stop()");

      // Malformed sessionRef must be rejected with 400 INVALID_PAYLOAD
      const reclaimClient = new SwarmHttpClient({ apiUrl: server.url, token: reclaimed.job.turnToken });
      await assert.rejects(
        () =>
          reclaimClient.completeJob(reclaimed.job!.jobId, {
            workerId: "pw-reclaim",
            sessionRef: { profile: "", sessionId: "" },
          }),
        (err: Error & { code?: string; statusCode?: number }) =>
          err.statusCode === 400 && err.code === "INVALID_PAYLOAD",
      );
      await reclaimClient.completeJob(reclaimed.job.jobId, { workerId: "pw-reclaim", summary: "Cleanly done" });
    } finally {
      await server.close();
      for (const c of cleanups) c();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("allows verifier archetype to complete an audit without NEW_MENTIONS_ARRIVED dropping parallel peer reviews", () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "swarmloop-verifier-hook-"));
    try {
      const store = new EventSourcedStore(path.join(tmpRoot, "state"));
      store.dispatch({
        type: "CreateSwarm",
        swarmId: "swm-vh",
        title: "Verifier Parallel Queue",
        goal: "Test verifier stop-hook carveout",
        rootWorkspace: tmpRoot,
        coordinatorProfile: "script",
      });
      store.dispatch({
        type: "AddMembers",
        swarmId: "swm-vh",
        actor: "coordinator",
        baseName: "verifier",
        archetype: "verifier",
        profile: "script",
        brief: "Audit author branches",
        workspaceMode: "inherit",
      });
      const claim = store.dispatch({
        type: "ClaimNextTurn",
        swarmId: "swm-vh",
        memberName: "verifier",
        turnTokenHash: "vh-tok",
      });
      const claimed = claim.find((e) => e.type === "TurnClaimed");
      assert.ok(claimed && claimed.type === "TurnClaimed");

      // Second parallel author mentions @verifier mid-audit
      store.dispatch({
        type: "PostMessage",
        swarmId: "swm-vh",
        actor: "human",
        body: "@verifier Second branch is ready for review",
      });

      const swarm = store.getState().swarms["swm-vh"];
      const evalRes = evaluateTurnStopHooks({
        swarm,
        member: swarm.members.verifier,
        turn: claimed.payload.turn,
        claimsDone: true,
        hasOpenApprovalCard: false,
      });
      assert.equal(evalRes.ok, true, "verifier should not drop completed review due to parallel peer mention");
      assert.equal(evalRes.newMentionsDuringTurn.length, 1);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("reaps orphaned detached grandchild process groups after parent worker SIGKILL without harming live owners", async () => {
    if (process.platform === "win32") return;
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "swarmloop-orphan-reap-"));
    const stateDir = path.join(tmpRoot, "state");
    fs.mkdirSync(stateDir, { recursive: true });
    const childPidFile = path.join(tmpRoot, "grandchild.pid");
    const typesModUrl = new URL("../adapters/agents/types.ts", import.meta.url).href;

    const launcherScript = `
      import fs from "node:fs";
      import { spawnProcess } from ${JSON.stringify(typesModUrl)};
      const childCode = [
        'const fs = require("node:fs");',
        'process.on("SIGTERM", () => {});',
        'fs.writeFileSync(' + JSON.stringify(${JSON.stringify(childPidFile)}) + ', String(process.pid), "utf8");',
        'setInterval(() => {}, 1000);',
      ].join("\\n");
      void spawnProcess({
        program: process.execPath,
        args: ["-e", childCode],
        cwd: ${JSON.stringify(tmpRoot)},
        env: { ...process.env },
        processTracking: {
          stateDir: ${JSON.stringify(stateDir)},
          swarmId: "swm-reap",
          memberName: "coder",
          turnId: "turn-victim-1",
        },
      });
      setInterval(() => {}, 1000);
    `;
    const launcherPath = path.join(tmpRoot, "victim-worker.mjs");
    fs.writeFileSync(launcherPath, launcherScript, "utf8");

    const victim = spawn(process.execPath, [launcherPath], { stdio: "ignore" });
    try {
      // Wait for grandchild to start and register its active-procs tracking file
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline && !fs.existsSync(childPidFile)) {
        await new Promise((r) => setTimeout(r, 30));
      }
      assert.ok(fs.existsSync(childPidFile), "detached grandchild should write its pid");
      const grandchildPid = Number.parseInt(fs.readFileSync(childPidFile, "utf8").trim(), 10);
      assert.ok(grandchildPid > 0);

      // While victim owner is STILL ALIVE, reaper must NOT touch the live process group
      const beforeKill = await reapOrphanedTurnProcesses(stateDir, {
        swarmId: "swm-reap",
        memberName: "coder",
        graceMs: 100,
      });
      assert.equal(beforeKill.reaped.length, 0, "reaper must never kill active process groups whose owner is alive");
      process.kill(grandchildPid, 0);

      // Abruptly SIGKILL parent victim worker (simulating OOM / sudden machine crash)
      process.kill(victim.pid!, "SIGKILL");
      const deathDeadline = Date.now() + 3_000;
      while (Date.now() < deathDeadline) {
        try {
          process.kill(victim.pid!, 0);
          await new Promise((r) => setTimeout(r, 25));
        } catch {
          break;
        }
      }
      await new Promise((r) => setTimeout(r, 150));

      // Confirm detached grandchild survived parent SIGKILL reparented to PID 1
      let survived = false;
      try {
        process.kill(grandchildPid, 0);
        survived = true;
      } catch {
        survived = false;
      }
      assert.equal(survived, true, "detached grandchild survives parent SIGKILL before reaping");

      // Run reaper -> must escalate SIGTERM -> SIGKILL on -pgid and clean up active-procs file
      const afterKill = await reapOrphanedTurnProcesses(stateDir, {
        swarmId: "swm-reap",
        memberName: "coder",
        graceMs: 120,
      });
      assert.equal(afterKill.reaped.length, 1, "reaper must terminate orphaned detached process group");
      assert.equal(afterKill.reaped[0].childPid, grandchildPid);

      let aliveAfterReap = true;
      try {
        process.kill(grandchildPid, 0);
      } catch {
        aliveAfterReap = false;
      }
      assert.equal(aliveAfterReap, false, "orphaned grandchild must be dead after reaping");
    } finally {
      try {
        if (victim.pid) process.kill(victim.pid, "SIGKILL");
      } catch {
        // ignore
      }
      if (fs.existsSync(childPidFile)) {
        const gpid = Number.parseInt(fs.readFileSync(childPidFile, "utf8").trim(), 10);
        if (gpid > 0) {
          try {
            process.kill(-gpid, "SIGKILL");
          } catch {
            // ignore
          }
          try {
            process.kill(gpid, "SIGKILL");
          } catch {
            // ignore
          }
        }
      }
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
