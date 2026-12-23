import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { ProfileRegistry } from "../adapters/agents/registry.ts";
import { registerScriptHandler } from "../adapters/agents/script.ts";
import { loadOrCreateOperatorToken } from "../cli/main.ts";
import { runDoctor, type DoctorReport } from "../cli/doctor.ts";
import { isLoopbackHost, startKernelHttpServer } from "../kernel/http.ts";
import {
  CURRENT_SCHEMA_VERSION,
  EventSourcedStore,
  SchemaVersionError,
  SNAPSHOT_VERSION,
} from "../kernel/store.ts";
import { SwarmHttpClient } from "../protocol/client.ts";
import { renderDashboardHtml } from "../ui/dashboard.ts";
import { SwarmPullWorker } from "../worker/pull-worker.ts";
import { resolveTscToolchain } from "../scripts/typecheck.ts";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function httpRequestRaw(
  url: string,
  options?: { method?: string; headers?: Record<string, string>; body?: string },
): Promise<{ statusCode: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: parsed.pathname + parsed.search,
        method: options?.method ?? "GET",
        headers: options?.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    if (options?.body) req.write(options.body);
    req.end();
  });
}

function readFirstSseChunk(
  url: string,
  headers?: Record<string, string>,
): Promise<{ statusCode: number; contentType: string; chunk: string }> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: parsed.pathname + parsed.search,
        method: "GET",
        headers,
      },
      (res) => {
        const statusCode = res.statusCode ?? 0;
        const contentType = String(res.headers["content-type"] ?? "");
        let buf = "";
        res.on("data", (d: Buffer) => {
          buf += d.toString("utf8");
          if (statusCode !== 200 || buf.includes("\n\n")) {
            req.destroy();
            resolve({ statusCode, contentType, chunk: buf });
          }
        });
        res.on("end", () => {
          resolve({ statusCode, contentType, chunk: buf });
        });
      },
    );
    req.on("error", (err) => {
      if ((err as NodeJS.ErrnoException).code === "ECONNRESET") return;
      reject(err);
    });
    req.end();
  });
}

function waitUntil(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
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

describe("Phase 1 Engineering Gate Closure", () => {
  it("classifies loopback vs non-loopback hosts accurately and persists 0600 operator.token", () => {
    assert.equal(isLoopbackHost("127.0.0.1"), true);
    assert.equal(isLoopbackHost("127.0.0.2"), true);
    assert.equal(isLoopbackHost("localhost"), true);
    assert.equal(isLoopbackHost("LOCALHOST"), true);
    assert.equal(isLoopbackHost("::1"), true);
    assert.equal(isLoopbackHost("[::1]"), true);
    assert.equal(isLoopbackHost("::ffff:127.0.0.1"), true);

    assert.equal(isLoopbackHost("0.0.0.0"), false);
    assert.equal(isLoopbackHost("::"), false);
    assert.equal(isLoopbackHost("192.168.1.42"), false);
    assert.equal(isLoopbackHost("10.0.0.5"), false);
    assert.equal(isLoopbackHost("swarm.internal"), false);
    assert.equal(isLoopbackHost("127.999.0.1"), false);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "swarmloop-optok-"));
    try {
      const first = loadOrCreateOperatorToken(tmpDir);
      assert.equal(first.created, true);
      assert.match(first.token, /^[0-9a-f]{64}$/);
      assert.equal(first.tokenPath, path.join(tmpDir, "operator.token"));
      if (process.platform !== "win32") {
        const mode = fs.statSync(first.tokenPath).mode & 0o777;
        assert.equal(mode, 0o600);
      }

      const second = loadOrCreateOperatorToken(tmpDir);
      assert.equal(second.created, false);
      assert.equal(second.token, first.token);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("enforces operatorToken on operator endpoints while keeping /v1/health, /, SSE ?token=, and worker turnTokens functional", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "swarmloop-auth-"));
    const stateOpen = path.join(tmpDir, "open");
    const stateProtected = path.join(tmpDir, "protected");
    const repoDir = path.join(tmpDir, "repo");
    fs.mkdirSync(repoDir, { recursive: true });

    const openStore = new EventSourcedStore(stateOpen);
    const openServer = await startKernelHttpServer({
      store: openStore,
      host: "127.0.0.1",
      port: 0,
      renderDashboard: renderDashboardHtml,
    });

    const operatorToken = "op-secret-phase1-token-0123456789abcdef";
    const protectedStore = new EventSourcedStore(stateProtected);
    const protectedServer = await startKernelHttpServer({
      store: protectedStore,
      host: "127.0.0.1",
      port: 0,
      operatorToken,
      renderDashboard: renderDashboardHtml,
    });

    const cleanups: Array<() => void> = [];
    let pullWorker: SwarmPullWorker | undefined;

    try {
      // 1. Unset operatorToken on loopback stays open
      const openClient = new SwarmHttpClient({ apiUrl: openServer.url });
      const openState = await openClient.getState();
      assert.deepEqual(openState.swarms, {});

      // 2. Protected server keeps GET /v1/health and GET / open
      const healthRes = await httpRequestRaw(`${protectedServer.url}/v1/health`);
      assert.equal(healthRes.statusCode, 200);
      assert.equal(JSON.parse(healthRes.body).ok, true);

      const dashRes = await httpRequestRaw(`${protectedServer.url}/`);
      assert.equal(dashRes.statusCode, 200);
      assert.match(dashRes.body, /swarmloop_operator_token/);
      assert.match(dashRes.body, /authBanner/);
      assert.match(dashRes.body, /\/v1\/events\/stream\?token=/);

      // 3. Unauthenticated & wrong-token requests get 401 UNAUTHORIZED
      const anonClient = new SwarmHttpClient({ apiUrl: protectedServer.url });
      const wrongClient = new SwarmHttpClient({ apiUrl: protectedServer.url, token: "wrong-token" });

      for (const badClient of [anonClient, wrongClient]) {
        await assert.rejects(
          () => badClient.getState(),
          (err: Error & { statusCode?: number; code?: string }) =>
            err.statusCode === 401 && err.code === "UNAUTHORIZED",
        );
        await assert.rejects(
          () => badClient.getProfiles(),
          (err: Error & { statusCode?: number; code?: string }) =>
            err.statusCode === 401 && err.code === "UNAUTHORIZED",
        );
        await assert.rejects(
          () =>
            badClient.createSwarm({
              swarmId: "swm-blocked",
              title: "Blocked",
              goal: "Should not be created",
              rootWorkspace: repoDir,
            }),
          (err: Error & { statusCode?: number; code?: string }) =>
            err.statusCode === 401 && err.code === "UNAUTHORIZED",
        );
        await assert.rejects(
          () => badClient.claimJob({ workerId: "w-anon" }),
          (err: Error & { statusCode?: number; code?: string }) =>
            err.statusCode === 401 && err.code === "UNAUTHORIZED",
        );
      }

      // 4. SSE /v1/events/stream rejects missing/wrong token and accepts ?token=<operatorToken>
      const sseUnauth = await readFirstSseChunk(`${protectedServer.url}/v1/events/stream`);
      assert.equal(sseUnauth.statusCode, 401);

      const sseWrong = await readFirstSseChunk(`${protectedServer.url}/v1/events/stream?token=nope`);
      assert.equal(sseWrong.statusCode, 401);

      const sseOk = await readFirstSseChunk(
        `${protectedServer.url}/v1/events/stream?token=${encodeURIComponent(operatorToken)}`,
      );
      assert.equal(sseOk.statusCode, 200);
      assert.match(sseOk.contentType, /text\/event-stream/);
      assert.match(sseOk.chunk, /event: snapshot/);

      // 5. Valid operator Bearer works on all operator endpoints
      const opClient = new SwarmHttpClient({ apiUrl: protectedServer.url, operatorToken });
      const created = await opClient.createSwarm({
        swarmId: "swm-auth",
        title: "Protected Swarm",
        goal: "Verify operator + worker auth separation",
        rootWorkspace: repoDir,
        coordinatorProfile: "auth-script",
      });
      assert.equal(created.swarmId, "swm-auth");

      const stateAfter = await opClient.getState();
      assert.ok(stateAfter.swarms["swm-auth"]);

      const whyRes = await opClient.getWhy("swm-auth");
      assert.match(whyRes.text, /CREATED/);

      // Unauthenticated swarm action/read/wait rejected with 401
      await assert.rejects(
        () => anonClient.getSwarm("swm-auth"),
        (err: Error & { statusCode?: number; code?: string }) =>
          err.statusCode === 401 && err.code === "UNAUTHORIZED",
      );
      await assert.rejects(
        () => anonClient.action("swm-auth", { action: "post", body: "unauth post" }),
        (err: Error & { statusCode?: number; code?: string }) =>
          err.statusCode === 401 && err.code === "UNAUTHORIZED",
      );
      await assert.rejects(
        () => anonClient.waitForBoard("swm-auth", { since: 0, timeoutMs: 10 }),
        (err: Error & { statusCode?: number; code?: string }) =>
          err.statusCode === 401 && err.code === "UNAUTHORIZED",
      );

      // 6. Claim job as operator/pull-worker, then verify worker turnToken works on worker endpoints
      const claimed = await opClient.claimJob({
        workerId: "worker-auth-1",
        swarmId: "swm-auth",
        leaseMs: 15_000,
      });
      assert.ok(claimed.job);
      const workerClient = new SwarmHttpClient({
        apiUrl: protectedServer.url,
        token: claimed.job.turnToken,
      });

      // Worker turnToken works on /v1/swarms/:id, /actions, /wait, /jobs/:id/heartbeat, /stream, /complete
      const workerSwarm = await workerClient.getSwarm("swm-auth");
      assert.equal(workerSwarm.swarmId, "swm-auth");

      const hb = await workerClient.heartbeatJob(claimed.job.jobId, {
        workerId: "worker-auth-1",
        leaseMs: 15_000,
      });
      assert.equal(hb.ok, true);

      const streamRes = await workerClient.streamJob(claimed.job.jobId, {
        workerId: "worker-auth-1",
        kind: "status",
        text: "working",
      });
      assert.equal(streamRes.ok, true);

      const postRes = await workerClient.action("swm-auth", {
        action: "post",
        body: "Authenticated worker update.",
      });
      assert.equal(postRes.ok, true);

      const waitRes = await workerClient.waitForBoard("swm-auth", {
        since: 0,
        mentionsOnly: false,
        timeoutMs: 10,
      });
      assert.equal(waitRes.ok, true);
      assert.ok(waitRes.posts.length >= 1);

      // Worker turnToken MUST be rejected on operator-only endpoints
      await assert.rejects(
        () => workerClient.getState(),
        (err: Error & { statusCode?: number; code?: string }) =>
          err.statusCode === 401 && err.code === "UNAUTHORIZED",
      );
      await assert.rejects(
        () => workerClient.claimJob({ workerId: "w-escalate" }),
        (err: Error & { statusCode?: number; code?: string }) =>
          err.statusCode === 401 && err.code === "UNAUTHORIZED",
      );

      // Unauthenticated job heartbeat rejected even with matching workerId when operatorToken is set
      await assert.rejects(
        () => anonClient.heartbeatJob(claimed.job!.jobId, { workerId: "worker-auth-1" }),
        (err: Error & { statusCode?: number; code?: string }) =>
          err.statusCode === 401 && err.code === "UNAUTHORIZED",
      );

      // Complete turn using worker turnToken
      const completeRes = await workerClient.completeJob(claimed.job.jobId, {
        workerId: "worker-auth-1",
        summary: "Worker completed turn",
      });
      assert.equal(completeRes.ok, true);

      // 7. Operator can post as human and SwarmPullWorker with operatorToken executes end-to-end
      const registry = new ProfileRegistry({
        "auth-script": {
          id: "auth-script",
          driver: "script",
          description: "Auth test script",
          config: { handler: "phase1-auth-worker" },
        },
      });
      cleanups.push(
        registerScriptHandler("phase1-auth-worker", async () => {
          return {
            text: [
              "Handled authenticated follow-up.",
              "```swarmloop",
              JSON.stringify({ complete: "Completed via authenticated pull-worker" }),
              "```",
            ].join("\n"),
          };
        }),
      );

      await opClient.action("swm-auth", {
        action: "post",
        actor: "human",
        body: "@coordinator finish up",
      });

      pullWorker = new SwarmPullWorker({
        apiUrl: protectedServer.url,
        operatorToken,
        registry,
        swarmId: "swm-auth",
        pollIntervalMs: 30,
      });
      pullWorker.start();

      await waitUntil(() => protectedStore.getState().swarms["swm-auth"].status === "completed");
      assert.equal(protectedStore.getState().swarms["swm-auth"].status, "completed");
    } finally {
      await pullWorker?.stop();
      await openServer.close();
      await protectedServer.close();
      for (const c of cleanups) c();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("runs `swarmloop doctor --json` and returns structured runtime, sandbox, tsc, and CLI diagnostics", () => {
    const out = execFileSync(
      process.execPath,
      [path.join(REPO_ROOT, "bin", "swarmloop.ts"), "doctor", "--json"],
      {
        cwd: REPO_ROOT,
        encoding: "utf8",
        timeout: 20_000,
      },
    );
    const report = JSON.parse(out) as DoctorReport;

    assert.equal(report.ok, true);
    assert.equal(report.node.ok, true);
    assert.ok(report.node.major >= 24);
    assert.equal(report.node.nativeTypeStripping, true);

    assert.equal(report.git.ok, true);
    assert.equal(report.git.worktreeAvailable, true);
    assert.ok(typeof report.git.version === "string" && report.git.version.length > 0);

    assert.ok(["none", "macos-seatbelt", "linux-bwrap"].includes(report.sandbox.backend));
    if (process.platform === "darwin") {
      assert.equal(report.sandbox.backend, "macos-seatbelt");
      assert.equal(report.sandbox.smokeTestPassed, true);
    }

    assert.equal(report.tsc.ok, true);
    assert.ok(report.tsc.path && report.tsc.version);

    const cliNames = report.agentClis.map((c) => c.name);
    assert.deepEqual(cliNames, ["codex", "dsh", "openclaw", "pi", "claude", "gemini"]);
    for (const cli of report.agentClis) {
      assert.ok(cli.status === "ready" || cli.status === "missing");
      if (cli.status === "ready") {
        assert.ok(typeof cli.path === "string" && cli.path.length > 0);
      } else {
        assert.equal(cli.path, null);
      }
    }
  });

  it("persists schema.json (v2), migrates legacy v1 snapshots cleanly, and rejects future schemaVersion 99", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "swarmloop-schema-"));
    try {
      // 1. Fresh store writes schema.json with CURRENT_SCHEMA_VERSION (2)
      const dirFresh = path.join(tmpDir, "fresh");
      const store1 = new EventSourcedStore(dirFresh, { snapshotIntervalEvents: 100 });
      assert.equal(CURRENT_SCHEMA_VERSION, 2);
      assert.equal(SNAPSHOT_VERSION, 2);
      assert.equal(store1.getSchemaVersion(), 2);
      assert.equal(fs.existsSync(store1.schemaPath), true);
      const schemaOnDisk = JSON.parse(fs.readFileSync(store1.schemaPath, "utf8")) as {
        schemaVersion: number;
      };
      assert.equal(schemaOnDisk.schemaVersion, 2);

      store1.dispatch(
        {
          type: "CreateSwarm",
          swarmId: "s-mig",
          title: "Migration Test",
          goal: "Verify v1 snapshot migration",
          rootWorkspace: "/tmp/repo",
          coordinatorProfile: "prof-a",
        },
        { nowMs: 1000, idempotencyKey: "k-create" },
      );
      store1.dispatch(
        { type: "PostMessage", swarmId: "s-mig", actor: "human", body: "post 1" },
        { nowMs: 1001, idempotencyKey: "k-p1" },
      );
      const v2Snap = store1.writeSnapshot();
      assert.equal(v2Snap.version, 2);

      // 2. Simulate legacy v1 snapshot.json + v1 schema.json -> fast-boots and upgrades cleanly
      const dirLegacyV1 = path.join(tmpDir, "legacy-v1");
      fs.mkdirSync(dirLegacyV1, { recursive: true });
      fs.copyFileSync(store1.ledgerPath, path.join(dirLegacyV1, "ledger.jsonl"));
      fs.writeFileSync(
        path.join(dirLegacyV1, "schema.json"),
        JSON.stringify({ schemaVersion: 1 }),
        "utf8",
      );
      fs.writeFileSync(
        path.join(dirLegacyV1, "snapshot.json"),
        JSON.stringify({ ...v2Snap, version: 1 }),
        "utf8",
      );

      const migratedStore = new EventSourcedStore(dirLegacyV1);
      const migStats = migratedStore.getLoadStats();
      assert.equal(migStats.loadedFromSnapshot, true);
      assert.equal(migStats.snapshotSeq, 3);
      assert.equal(migStats.replayedLedgerEvents, 0);
      assert.equal(migratedStore.getSchemaVersion(), 2);
      assert.equal(migratedStore.getState().swarms["s-mig"].title, "Migration Test");
      const upgradedSchema = JSON.parse(
        fs.readFileSync(path.join(dirLegacyV1, "schema.json"), "utf8"),
      ) as { schemaVersion: number };
      assert.equal(upgradedSchema.schemaVersion, 2);

      const rewrittenSnap = migratedStore.writeSnapshot();
      assert.equal(rewrittenSnap.version, 2);

      // 3. Future schema.json (schemaVersion: 99) -> MUST throw SCHEMA_VERSION_UNSUPPORTED
      const dirFutureSchema = path.join(tmpDir, "future-schema");
      fs.mkdirSync(dirFutureSchema, { recursive: true });
      fs.writeFileSync(
        path.join(dirFutureSchema, "schema.json"),
        JSON.stringify({ schemaVersion: 99 }),
        "utf8",
      );
      assert.throws(
        () => new EventSourcedStore(dirFutureSchema),
        (err: unknown) =>
          err instanceof SchemaVersionError &&
          err.code === "SCHEMA_VERSION_UNSUPPORTED" &&
          /SCHEMA_VERSION_UNSUPPORTED/.test(err.message),
      );

      // 4. Future snapshot.json (version: 99) -> MUST throw SCHEMA_VERSION_UNSUPPORTED
      const dirFutureSnap = path.join(tmpDir, "future-snap");
      fs.mkdirSync(dirFutureSnap, { recursive: true });
      fs.copyFileSync(store1.ledgerPath, path.join(dirFutureSnap, "ledger.jsonl"));
      fs.writeFileSync(
        path.join(dirFutureSnap, "snapshot.json"),
        JSON.stringify({ ...v2Snap, version: 99 }),
        "utf8",
      );
      assert.throws(
        () => new EventSourcedStore(dirFutureSnap),
        (err: unknown) =>
          err instanceof SchemaVersionError &&
          err.code === "SCHEMA_VERSION_UNSUPPORTED" &&
          /SCHEMA_VERSION_UNSUPPORTED/.test(err.message),
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("resolveTscToolchain auto-discovers main repo sibling .tools from a linked git worktree", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "swarmloop-tsc-wt-"));
    try {
      const mainRepo = path.join(tmpDir, "repo");
      const toolsDir = path.join(tmpDir, ".tools");
      const tscBinName = process.platform === "win32" ? "tsc.cmd" : "tsc";
      const tscBinPath = path.join(toolsDir, "node_modules", ".bin", tscBinName);
      const typesNodeDir = path.join(toolsDir, "node_modules", "@types", "node");
      const wtGitDir = path.join(mainRepo, ".git", "worktrees", "author-a");
      const worktreeDir = path.join(tmpDir, "isolated-state", "workspaces", "swm-1", "author-a");

      fs.mkdirSync(path.dirname(tscBinPath), { recursive: true });
      fs.mkdirSync(typesNodeDir, { recursive: true });
      fs.mkdirSync(wtGitDir, { recursive: true });
      fs.mkdirSync(worktreeDir, { recursive: true });
      fs.writeFileSync(tscBinPath, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      fs.writeFileSync(path.join(wtGitDir, "commondir"), "../..\n", "utf8");
      fs.writeFileSync(path.join(worktreeDir, ".git"), `gitdir: ${wtGitDir}\n`, "utf8");

      const resolved = resolveTscToolchain({
        repoRoot: worktreeDir,
        toolsDir: "",
        pathEnv: "",
      });
      assert.equal(resolved.found, true);
      assert.equal(resolved.source, "sibling_tools");
      assert.equal(resolved.tscPath, tscBinPath);
      assert.equal(resolved.typeRoots, path.join(toolsDir, "node_modules", "@types"));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("honors SWARMLOOP_TOOLS_DIR override over sibling .tools and marks crashing tsc as not ok in doctor", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "swarmloop-tsc-override-"));
    const prevToolsDir = process.env.SWARMLOOP_TOOLS_DIR;
    try {
      const mainRepo = path.join(tmpDir, "repo");
      const brokenSiblingTools = path.join(tmpDir, ".tools");
      const overrideTools = path.join(tmpDir, "linux-tools");
      const tscBinName = process.platform === "win32" ? "tsc.cmd" : "tsc";
      const brokenTsc = path.join(brokenSiblingTools, "node_modules", ".bin", tscBinName);
      const overrideTsc = path.join(overrideTools, "node_modules", ".bin", tscBinName);
      const overrideTypesNode = path.join(overrideTools, "node_modules", "@types", "node");

      fs.mkdirSync(mainRepo, { recursive: true });
      fs.mkdirSync(path.dirname(brokenTsc), { recursive: true });
      fs.mkdirSync(path.dirname(overrideTsc), { recursive: true });
      fs.mkdirSync(overrideTypesNode, { recursive: true });
      fs.writeFileSync(brokenTsc, "#!/bin/sh\necho 'Error: missing platform binary' >&2\nexit 1\n", {
        mode: 0o755,
      });
      fs.writeFileSync(overrideTsc, "#!/bin/sh\necho 'Version 7.1.2'\nexit 0\n", {
        mode: 0o755,
      });

      delete process.env.SWARMLOOP_TOOLS_DIR;
      const brokenReport = runDoctor({ repoRoot: mainRepo, pathEnv: "" });
      assert.equal(brokenReport.tsc.source, "sibling_tools");
      assert.equal(brokenReport.tsc.ok, false);
      assert.equal(brokenReport.tsc.version, null);

      process.env.SWARMLOOP_TOOLS_DIR = overrideTools;
      const resolved = resolveTscToolchain({ repoRoot: mainRepo, pathEnv: "" });
      assert.equal(resolved.found, true);
      assert.equal(resolved.source, "env_tools_dir");
      assert.equal(resolved.tscPath, overrideTsc);
      assert.equal(resolved.typeRoots, path.join(overrideTools, "node_modules", "@types"));

      const fixedReport = runDoctor({ repoRoot: mainRepo, pathEnv: "" });
      assert.equal(fixedReport.tsc.source, "env_tools_dir");
      assert.equal(fixedReport.tsc.ok, true);
      assert.equal(fixedReport.tsc.version, "Version 7.1.2");
    } finally {
      if (prevToolsDir === undefined) {
        delete process.env.SWARMLOOP_TOOLS_DIR;
      } else {
        process.env.SWARMLOOP_TOOLS_DIR = prevToolsDir;
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
