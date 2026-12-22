import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { ProfileRegistry } from "../adapters/agents/registry.ts";
import { registerScriptHandler } from "../adapters/agents/script.ts";
import {
  classifyDriverError,
  parseRetryAfterMs,
  spawnProcess,
} from "../adapters/agents/types.ts";
import { startKernelHttpServer } from "../kernel/http.ts";
import { EventSourcedStore } from "../kernel/store.ts";
import { SwarmHttpClient } from "../protocol/client.ts";
import { findOwnershipViolations, matchFileGlob } from "../worker/stop-hooks.ts";
import { SwarmSupervisor } from "../worker/supervisor.ts";
import { provisionWorkspace, teardownWorkspace, WorkspaceError } from "../workspace/git-worktree.ts";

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
});
