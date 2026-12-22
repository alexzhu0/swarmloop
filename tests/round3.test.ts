import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { acpAdapter } from "../adapters/agents/acp.ts";
import { codexAdapter, extractCodexStreamChunk } from "../adapters/agents/codex.ts";
import { dshAdapter, extractDshStreamChunk } from "../adapters/agents/dsh.ts";
import { ProfileRegistry } from "../adapters/agents/registry.ts";
import { registerScriptHandler } from "../adapters/agents/script.ts";
import {
  resolveTurnSandboxConfig,
  spawnProcess,
  type AgentStreamChunk,
} from "../adapters/agents/types.ts";
import { startKernelHttpServer } from "../kernel/http.ts";
import { explainWhy } from "../kernel/query.ts";
import { EventSourcedStore, SNAPSHOT_VERSION } from "../kernel/store.ts";
import type { TurnStreamEvent } from "../kernel/types.ts";
import { SwarmHttpClient } from "../protocol/client.ts";
import { renderDashboardHtml } from "../ui/dashboard.ts";
import { SwarmPullWorker } from "../worker/pull-worker.ts";
import { SwarmSupervisor } from "../worker/supervisor.ts";
import { provisionWorkspace } from "../workspace/git-worktree.ts";
import {
  buildLinuxBwrapArgs,
  buildMacosSeatbeltProfile,
  probeSandbox,
  resolveGitWorktreeWritePaths,
  SandboxUnavailableError,
  wrapCommandWithSandbox,
} from "../workspace/sandbox.ts";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function initGitRepo(repoDir: string): void {
  fs.mkdirSync(repoDir, { recursive: true });
  git(repoDir, ["init", "-b", "main"]);
  git(repoDir, ["config", "user.name", "Swarmloop Test"]);
  git(repoDir, ["config", "user.email", "test@swarmloop.dev"]);
  git(repoDir, ["config", "commit.gpgsign", "false"]);
  fs.writeFileSync(path.join(repoDir, "README.md"), "# Test Repo\n", "utf8");
  git(repoDir, ["add", "README.md"]);
  git(repoDir, ["commit", "-m", "init"]);
}

async function waitUntil(predicate: () => boolean, timeoutMs = 8000, intervalMs = 20): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

interface SseMessage {
  event: string;
  data: string;
}

function connectSse(url: string): Promise<{
  messages: SseMessage[];
  close: () => void;
}> {
  return new Promise((resolve, reject) => {
    const messages: SseMessage[] = [];
    const req = http.get(url, (res) => {
      if ((res.statusCode ?? 500) >= 400) {
        reject(new Error(`SSE failed with HTTP ${res.statusCode}`));
        return;
      }
      let buffer = "";
      let resolved = false;
      const done = () => {
        if (!resolved) {
          resolved = true;
          resolve({
            messages,
            close: () => {
              req.destroy();
              res.destroy();
            },
          });
        }
      };

      res.setEncoding("utf8");
      res.on("data", (chunk: string) => {
        buffer += chunk;
        let sepIdx = buffer.indexOf("\n\n");
        while (sepIdx !== -1) {
          const block = buffer.slice(0, sepIdx);
          buffer = buffer.slice(sepIdx + 2);
          let eventName = "message";
          const dataLines: string[] = [];
          for (const line of block.split(/\r?\n/)) {
            if (line.startsWith("event:")) {
              eventName = line.slice("event:".length).trim();
            } else if (line.startsWith("data:")) {
              dataLines.push(line.slice("data:".length).trimStart());
            }
          }
          if (dataLines.length > 0) {
            messages.push({ event: eventName, data: dataLines.join("\n") });
            done();
          }
          sepIdx = buffer.indexOf("\n\n");
        }
      });
    });
    req.on("error", reject);
  });
}

describe("Round 3: OS Sandboxing, Live SSE Streaming, Snapshot Compaction & Host Watchdog", () => {
  const realSandboxProbe =
    process.platform === "darwin" || process.platform === "linux"
      ? probeSandbox({ bypassCache: true })
      : null;
  const canRunRealOsSandbox = Boolean(realSandboxProbe?.available && realSandboxProbe.smokeTestPassed);

  it("generates macOS Seatbelt and Linux bwrap profiles accurately and enforces off/auto/strict modes", () => {
    const tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "swarmloop-sb-unit-")));
    const repoDir = path.join(tmpRoot, "repo");
    const stateDir = path.join(tmpRoot, "state");
    fs.mkdirSync(stateDir, { recursive: true });

    try {
      initGitRepo(repoDir);
      const wt = provisionWorkspace({
        stateDir,
        rootWorkspace: repoDir,
        swarmId: "s-sb",
        memberName: "coder-1",
        mode: "share",
      });

      // mode: off
      const off = wrapCommandWithSandbox("node", ["-v"], {
        mode: "off",
        workspaceMode: "inherit",
        rootWorkspace: repoDir,
        workspacePath: repoDir,
        stateDir,
      });
      assert.equal(off.sandboxApplied, false);
      assert.equal(off.backend, "none");
      assert.equal(off.program, "node");

      // mode: auto gracefully falls back when sandbox binary is absent
      const autoFallback = wrapCommandWithSandbox("node", ["-v"], {
        mode: "auto",
        workspaceMode: "inherit",
        rootWorkspace: repoDir,
        workspacePath: repoDir,
        stateDir,
        platform: "linux",
        binaryOverride: null,
      });
      assert.equal(autoFallback.sandboxApplied, false);
      assert.equal(autoFallback.backend, "none");

      // mode: strict throws SandboxUnavailableError when sandbox binary is absent
      assert.throws(
        () =>
          wrapCommandWithSandbox("node", ["-v"], {
            mode: "strict",
            workspaceMode: "inherit",
            rootWorkspace: repoDir,
            workspacePath: repoDir,
            stateDir,
            platform: "linux",
            binaryOverride: null,
          }),
        (err: unknown) => err instanceof SandboxUnavailableError && err.code === "SANDBOX_UNAVAILABLE",
      );

      // Linux bwrap args for inherit (read-only rootWorkspace and stateDir/workspaces, no write bind)
      const bwrapInherit = buildLinuxBwrapArgs(
        {
          mode: "strict",
          workspaceMode: "inherit",
          rootWorkspace: repoDir,
          workspacePath: repoDir,
          stateDir,
          platform: "linux",
        },
        "/usr/bin/node",
        ["app.js"],
      );
      assert.ok(bwrapInherit.includes("--die-with-parent"));
      assert.ok(bwrapInherit.includes("--ro-bind"));
      assert.equal(bwrapInherit.indexOf(repoDir) !== -1, true);
      assert.ok(bwrapInherit.includes(path.join(stateDir, "workspaces")));
      assert.equal(bwrapInherit.includes("--bind"), false);
      assert.deepEqual(bwrapInherit.slice(-3), ["--", "/usr/bin/node", "app.js"]);

      // Linux bwrap args for share (ro-bind root, bind worktree + narrow git worktree metadata, NOT full root/.git)
      const bwrapShare = buildLinuxBwrapArgs(
        {
          mode: "strict",
          workspaceMode: "share",
          rootWorkspace: repoDir,
          workspacePath: wt.workspacePath,
          branchName: wt.branchName,
          stateDir,
          platform: "linux",
        },
        "/usr/bin/git",
        ["commit"],
      );
      assert.ok(bwrapShare.includes("--ro-bind"));
      assert.ok(bwrapShare.includes(wt.workspacePath));
      assert.equal(
        bwrapShare.includes(path.join(repoDir, ".git")),
        false,
        "bwrap share must not bind entire root/.git read-write",
      );
      assert.ok(bwrapShare.includes(path.join(repoDir, ".git", "objects")));
      assert.ok(bwrapShare.some((arg) => arg.includes(path.join(".git", "worktrees"))));
      assert.ok(bwrapShare.includes(path.join(repoDir, ".git", "refs", "heads", "swarm", "s-sb")));

      // Sibling branch ref must be --ro-bind protected when binding refs/heads/swarm/<swarmId> writable
      const wtSib = provisionWorkspace({
        stateDir,
        rootWorkspace: repoDir,
        swarmId: "s-sb",
        memberName: "coder-2",
        mode: "share",
      });
      const bwrapWithSib = buildLinuxBwrapArgs(
        {
          mode: "strict",
          workspaceMode: "share",
          rootWorkspace: repoDir,
          workspacePath: wt.workspacePath,
          branchName: wt.branchName,
          stateDir,
          platform: "linux",
        },
        "/usr/bin/git",
        ["commit"],
      );
      const sibRefPath = path.join(repoDir, ".git", "refs", "heads", "swarm", "s-sb", "coder-2");
      const sibRoIdx = bwrapWithSib.findIndex(
        (arg, idx) => arg === "--ro-bind" && bwrapWithSib[idx + 1] === sibRefPath,
      );
      assert.ok(sibRoIdx >= 0, `expected --ro-bind for sibling ref ${sibRefPath}`);
      assert.ok(wtSib.workspacePath.length > 0);

      // Missing narrow git log dir is created by wrapCommandWithSandbox for Linux share mode
      const logsSwarmDir = path.join(repoDir, ".git", "logs", "refs", "heads", "swarm", "s-sb");
      fs.rmSync(logsSwarmDir, { recursive: true, force: true });
      assert.equal(fs.existsSync(logsSwarmDir), false);
      if (process.platform !== "linux" || canRunRealOsSandbox) {
        const wrappedLinuxShare = wrapCommandWithSandbox("/usr/bin/git", ["commit"], {
          mode: "strict",
          workspaceMode: "share",
          rootWorkspace: repoDir,
          workspacePath: wt.workspacePath,
          branchName: wt.branchName,
          stateDir,
          platform: "linux",
          binaryOverride:
            process.platform === "linux"
              ? (realSandboxProbe?.binaryPath ?? "/usr/bin/bwrap")
              : "/usr/bin/bwrap",
        });
        assert.equal(wrappedLinuxShare.sandboxApplied, true);
        assert.equal(fs.existsSync(logsSwarmDir), true);
        assert.ok(wrappedLinuxShare.args.includes(logsSwarmDir));
      }

      // On Linux, a failing bwrap smoke check degrades gracefully in auto mode and fails closed in strict mode
      if (process.platform === "linux") {
        const falseBin = fs.existsSync("/bin/false") ? "/bin/false" : "/usr/bin/false";
        const autoBlocked = wrapCommandWithSandbox("node", ["-v"], {
          mode: "auto",
          workspaceMode: "inherit",
          rootWorkspace: repoDir,
          workspacePath: repoDir,
          stateDir,
          platform: "linux",
          binaryOverride: falseBin,
        });
        assert.equal(autoBlocked.sandboxApplied, false);
        assert.equal(autoBlocked.backend, "none");
        assert.match(autoBlocked.reason ?? "", /smoke test failed/);
        assert.throws(
          () =>
            wrapCommandWithSandbox("node", ["-v"], {
              mode: "strict",
              workspaceMode: "inherit",
              rootWorkspace: repoDir,
              workspacePath: repoDir,
              stateDir,
              platform: "linux",
              binaryOverride: falseBin,
            }),
          (err: unknown) => err instanceof SandboxUnavailableError && err.code === "SANDBOX_UNAVAILABLE",
        );
      }

      // probeSandbox returns unavailable when binaryOverride is null
      const unavailableProbe = probeSandbox({ platform: "linux", binaryOverride: null });
      assert.equal(unavailableProbe.available, false);
      assert.equal(unavailableProbe.smokeTestPassed, false);

      // resolveTurnSandboxConfig in strict mode must fail closed if rootWorkspace is missing for share/branch
      assert.throws(
        () =>
          resolveTurnSandboxConfig({
            swarmId: "s-sb",
            turnId: "t-sb",
            memberName: "coder-1",
            role: "worker",
            profile: { id: "cmd", driver: "command", description: "" },
            cwd: wt.workspacePath,
            stateDir,
            prompt: "",
            contextFile: "",
            apiUrl: "http://127.0.0.1:1",
            turnToken: "tok",
            sessionRef: null,
            sandboxMode: "strict",
            workspaceMode: "share",
          }),
        (err: unknown) => err instanceof SandboxUnavailableError && err.code === "SANDBOX_UNAVAILABLE",
      );

      // macOS Seatbelt profile for inherit denies both rootWorkspace and stateDir/workspaces even when stateDir is outside root
      const seatbeltInherit = buildMacosSeatbeltProfile({
        mode: "strict",
        workspaceMode: "inherit",
        rootWorkspace: repoDir,
        workspacePath: repoDir,
        stateDir,
        platform: "darwin",
      });
      assert.match(seatbeltInherit, /\(deny file-write\* \(subpath ".*workspaces"\)\)/);

      // macOS Seatbelt profile for share denies rootWorkspace and allows worktree + git metadata
      const seatbeltShare = buildMacosSeatbeltProfile({
        mode: "strict",
        workspaceMode: "share",
        rootWorkspace: repoDir,
        workspacePath: wt.workspacePath,
        branchName: wt.branchName,
        stateDir,
        platform: "darwin",
      });
      assert.match(seatbeltShare, /\(deny file-write\* \(subpath ".*repo"\)\)/);
      assert.match(seatbeltShare, /\(allow file-write\* \(subpath ".*coder-1"\)\)/);
      assert.match(seatbeltShare, /objects/);
      assert.match(seatbeltShare, /packed-refs\.lock/);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it(
    "enforces OS write-path sandboxing via real OS sandbox subprocesses (macOS sandbox-exec / Linux bwrap) for inherit, share, and branch workspaces",
    { skip: !canRunRealOsSandbox },
    async () => {
      const tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "swarmloop-sb-real-")));
      const repoDir = path.join(tmpRoot, "repo");
      const stateDir = path.join(tmpRoot, "state");
      fs.mkdirSync(stateDir, { recursive: true });

      try {
        initGitRepo(repoDir);
        const wt1 = provisionWorkspace({
          stateDir,
          rootWorkspace: repoDir,
          swarmId: "s-os",
          memberName: "coder-1",
          mode: "share",
        });
        const wt2 = provisionWorkspace({
          stateDir,
          rootWorkspace: repoDir,
          swarmId: "s-os",
          memberName: "coder-2",
          mode: "share",
        });
        const br1 = provisionWorkspace({
          stateDir,
          rootWorkspace: repoDir,
          swarmId: "s-os",
          memberName: "exp-1",
          mode: "branch",
        });

        // 1. inherit worker: physically denied writes to rootWorkspace, allowed reads + temp/stateDir writes
        const inheritWriteRoot = await spawnProcess({
          program: process.execPath,
          args: [
            "-e",
            `
              const fs = require("node:fs");
              const path = require("node:path");
              const root = process.env.TEST_ROOT;
              const state = process.env.TEST_STATE;
              // Reading rootWorkspace must succeed
              const readme = fs.readFileSync(path.join(root, "README.md"), "utf8");
              if (!readme.includes("Test Repo")) process.exit(2);
              // Writing to stateDir and tmp must succeed
              fs.writeFileSync(path.join(state, "inherit-ok.txt"), "ok");
              // Writing to rootWorkspace must throw EPERM
              try {
                fs.writeFileSync(path.join(root, "forbidden.txt"), "pwned");
                process.exit(3);
              } catch (err) {
                console.log("BLOCKED_ROOT:" + err.code);
              }
              // Writing to another worker's worktree under stateDir/workspaces must also throw EPERM
              try {
                fs.writeFileSync(path.join(process.env.TEST_WT1, "tamper-by-inherit.txt"), "pwned");
                process.exit(4);
              } catch (err) {
                console.log("BLOCKED_WT:" + err.code);
              }
            `,
          ],
          cwd: repoDir,
          env: {
            ...process.env,
            TEST_ROOT: repoDir,
            TEST_STATE: stateDir,
            TEST_WT1: wt1.workspacePath,
          },
          sandbox: {
            mode: "strict",
            workspaceMode: "inherit",
            rootWorkspace: repoDir,
            workspacePath: repoDir,
            stateDir,
          },
        });
        assert.equal(inheritWriteRoot.code, 0, `stderr: ${inheritWriteRoot.stderr}`);
        assert.match(inheritWriteRoot.stdout, /BLOCKED_ROOT:(EPERM|EROFS)/);
        assert.match(inheritWriteRoot.stdout, /BLOCKED_WT:(EPERM|EROFS)/);
        assert.equal(fs.existsSync(path.join(repoDir, "forbidden.txt")), false);
        assert.equal(fs.existsSync(path.join(wt1.workspacePath, "tamper-by-inherit.txt")), false);
        assert.equal(fs.existsSync(path.join(stateDir, "inherit-ok.txt")), true);

        // 2. share worker: can write & git commit inside its worktree, but CANNOT write to rootWorkspace, root .git/HEAD, sibling worktree, or sibling branch ref
        const shareRun = await spawnProcess({
          program: "/bin/sh",
          args: [
            "-c",
            `
              set -e
              echo "export const feature = 42;" > feature.ts
              git add feature.ts
              git commit -m "feat: sandboxed share commit"
            `,
          ],
          cwd: wt1.workspacePath,
          env: process.env,
          sandbox: {
            mode: "strict",
            workspaceMode: "share",
            rootWorkspace: repoDir,
            workspacePath: wt1.workspacePath,
            branchName: wt1.branchName,
            stateDir,
          },
        });
        assert.equal(shareRun.code, 0, `share commit failed: ${shareRun.stderr}`);
        if (process.platform === "darwin") {
          assert.equal(shareRun.stderr.trim(), "", `unexpected git stderr: ${shareRun.stderr}`);
        } else {
          // On Linux bwrap, .git/ root stays read-only (protecting HEAD/config/hooks) while loose branch
          // refs & objects are writable; Git 2.56+ may emit a non-fatal packed-refs.lock notice on commit.
          const unexpectedStderr = shareRun.stderr
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter((line) => line.length > 0 && !/packed-refs\.lock.*Read-only file system/i.test(line));
          assert.deepEqual(unexpectedStderr, [], `unexpected git stderr: ${shareRun.stderr}`);
        }
        const commits = git(repoDir, ["rev-list", "--oneline", `HEAD..${wt1.branchName}`]);
        assert.match(commits, /sandboxed share commit/);

        const shareEscapeAttempts = await spawnProcess({
          program: process.execPath,
          args: [
            "-e",
            `
              const fs = require("node:fs");
              const path = require("node:path");
              const targets = [
                path.join(process.env.TEST_ROOT, "escape.txt"),
                path.join(process.env.TEST_ROOT, "README.md"),
                path.join(process.env.TEST_ROOT, ".git", "HEAD"),
                path.join(process.env.TEST_SIB_WT, "tamper.txt"),
                path.join(process.env.TEST_ROOT, ".git", "refs", "heads", "swarm", "s-os", "coder-2"),
              ];
              const results = [];
              for (const t of targets) {
                try {
                  fs.writeFileSync(t, "tampered");
                  results.push("ALLOWED:" + t);
                } catch (err) {
                  results.push("BLOCKED:" + err.code);
                }
              }
              // Symlink escape, unlink, and rename targeting rootWorkspace must all fail with EPERM
              const linkPath = path.join(process.cwd(), "escape-link");
              fs.symlinkSync(path.join(process.env.TEST_ROOT, "README.md"), linkPath);
              try {
                fs.writeFileSync(linkPath, "via-symlink");
                results.push("ALLOWED:symlink");
              } catch (err) {
                results.push("BLOCKED:" + err.code);
              } finally {
                fs.unlinkSync(linkPath);
              }
              try {
                fs.unlinkSync(path.join(process.env.TEST_ROOT, "README.md"));
                results.push("ALLOWED:unlink");
              } catch (err) {
                results.push("BLOCKED:" + err.code);
              }
              try {
                fs.renameSync(path.join(process.env.TEST_ROOT, "README.md"), path.join(process.cwd(), "stolen.md"));
                results.push("ALLOWED:rename");
              } catch (err) {
                results.push("BLOCKED:" + err.code);
              }
              console.log(results.join("\\n"));
            `,
          ],
          cwd: wt1.workspacePath,
          env: {
            ...process.env,
            TEST_ROOT: repoDir,
            TEST_SIB_WT: wt2.workspacePath,
          },
          sandbox: {
            mode: "strict",
            workspaceMode: "share",
            rootWorkspace: repoDir,
            workspacePath: wt1.workspacePath,
            branchName: wt1.branchName,
            stateDir,
          },
        });
        assert.equal(shareEscapeAttempts.code, 0, `stderr: ${shareEscapeAttempts.stderr}`);
        const escapeLines = shareEscapeAttempts.stdout.trim().split(/\r?\n/);
        assert.equal(escapeLines.length, 8);
        for (let i = 0; i < 7; i += 1) {
          assert.match(escapeLines[i], /^BLOCKED:(EPERM|EROFS)$/);
        }
        assert.match(escapeLines[7], /^BLOCKED:(EPERM|EROFS|EXDEV)$/);
        assert.equal(fs.existsSync(path.join(repoDir, "escape.txt")), false);
        assert.equal(fs.existsSync(path.join(wt2.workspacePath, "tamper.txt")), false);

        // 3. branch worker: can write & git commit in branch clone, cannot write to rootWorkspace or root .git/HEAD
        const branchRun = await spawnProcess({
          program: "/bin/sh",
          args: [
            "-c",
            `
              set -e
              echo "branch work" > exp.txt
              git add exp.txt
              git commit -m "feat: sandboxed branch commit"
              if echo "bad" > "${repoDir}/branch-escape.txt" 2>/dev/null; then
                echo "ESCAPE_SUCCEEDED"
                exit 9
              fi
              echo "ROOT_BLOCKED"
            `,
          ],
          cwd: br1.workspacePath,
          env: process.env,
          sandbox: {
            mode: "strict",
            workspaceMode: "branch",
            rootWorkspace: repoDir,
            workspacePath: br1.workspacePath,
            branchName: br1.branchName,
            stateDir,
          },
        });
        assert.equal(branchRun.code, 0, `branch run failed: ${branchRun.stderr}`);
        assert.match(branchRun.stdout, /ROOT_BLOCKED/);
        assert.equal(fs.existsSync(path.join(repoDir, "branch-escape.txt")), false);

        // 4. End-to-end via SwarmSupervisor (sandboxMode: "strict") with commandAdapter
        const supStateDir = path.join(tmpRoot, "sup-sb-state");
        fs.mkdirSync(supStateDir, { recursive: true });
        const supStore = new EventSourcedStore(supStateDir);
        const supServer = await startKernelHttpServer({ store: supStore, port: 0 });
        const workerScript = path.join(tmpRoot, "sb-worker.mjs");
        fs.writeFileSync(
          workerScript,
          `
            import fs from "node:fs";
            import path from "node:path";
            const member = process.env.SWARMLOOP_MEMBER;
            const root = process.env.TEST_ROOT;
            let rootWriteErr = "ALLOWED";
            try {
              fs.writeFileSync(path.join(root, member + "-escape.txt"), "bad");
            } catch (e) {
              rootWriteErr = e.code || "ERR";
            }
            if (member === "coordinator") {
              console.log("coord checked rootWrite=" + rootWriteErr + "\\n\`\`\`swarmloop\\n" + JSON.stringify({
                add: [{ name: "coder", profile: "sb-cmd", brief: "Write in share worktree", workspace: "share" }],
                post: "rootWrite=" + rootWriteErr + " @coder proceed"
              }) + "\\n\`\`\`");
            } else {
              fs.writeFileSync(path.join(process.cwd(), "worker-out.txt"), "sandbox-ok\\n");
              const { execFileSync } = await import("node:child_process");
              execFileSync("git", ["add", "worker-out.txt"]);
              execFileSync("git", ["commit", "-m", "feat: worker sandbox commit"]);
              console.log("coder rootWrite=" + rootWriteErr + "\\n\`\`\`swarmloop\\n" + JSON.stringify({
                post: "coder done rootWrite=" + rootWriteErr
              }) + "\\n\`\`\`");
            }
          `,
          "utf8",
        );
        const supRegistry = new ProfileRegistry({
          "sb-cmd": {
            id: "sb-cmd",
            driver: "command",
            description: "sandboxed command worker",
            command: [process.execPath, workerScript],
            env: { TEST_ROOT: repoDir },
          },
        });
        const sup = new SwarmSupervisor({
          store: supStore,
          registry: supRegistry,
          apiUrl: supServer.url,
          sandboxMode: "strict",
          stallPollMs: 5000,
        });
        try {
          const client = new SwarmHttpClient({ apiUrl: supServer.url });
          await client.createSwarm({
            swarmId: "swm-sup-sb",
            title: "Supervisor Sandbox E2E",
            goal: "Verify supervisor sandbox enforcement",
            rootWorkspace: repoDir,
            coordinatorProfile: "sb-cmd",
          });
          sup.start();
          await waitUntil(() => {
            const sw = supStore.getState().swarms["swm-sup-sb"];
            return Boolean(sw?.members.coder && sw.members.coder.turnCount >= 1);
          }, 8_000);
          const sw = supStore.getState().swarms["swm-sup-sb"];
          const coordPost = sw.board.find((p) => p.author === "coordinator" && p.kind === "message");
          const coderPost = sw.board.find((p) => p.author === "coder" && p.kind === "message");
          assert.ok(coordPost && /rootWrite=(EPERM|EROFS)/.test(coordPost.body));
          assert.ok(coderPost && /rootWrite=(EPERM|EROFS)/.test(coderPost.body));
          assert.equal(fs.existsSync(path.join(repoDir, "coordinator-escape.txt")), false);
          assert.equal(fs.existsSync(path.join(repoDir, "coder-escape.txt")), false);
          assert.equal(
            fs.existsSync(path.join(sw.members.coder.workspacePath, "worker-out.txt")),
            true,
          );
          const workerCommits = git(repoDir, [
            "rev-list",
            "--oneline",
            `HEAD..${sw.members.coder.branchName}`,
          ]);
          assert.match(workerCommits, /worker sandbox commit/);
        } finally {
          await sup.stop();
          await supServer.close();
        }
      } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
    },
  );

  it("streams live ephemeral turn telemetry over HTTP/SSE without writing to ledger, enforces auth & ring buffer, and renders in dashboard", async () => {
    const tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "swarmloop-stream-")));
    const stateDir = path.join(tmpRoot, "state");
    const repoDir = path.join(tmpRoot, "repo");
    fs.mkdirSync(stateDir, { recursive: true });
    initGitRepo(repoDir);

    const store = new EventSourcedStore(stateDir);
    const server = await startKernelHttpServer({
      store,
      port: 0,
      maxStreamEventsPerSwarm: 5,
      renderDashboard: renderDashboardHtml,
    });

    try {
      const admin = new SwarmHttpClient({ apiUrl: server.url });
      await admin.createSwarm({
        swarmId: "swm-stream",
        title: "Live Streaming",
        goal: "Test ephemeral turn telemetry",
        rootWorkspace: repoDir,
        coordinatorProfile: "cmd-stream",
      });

      const sse = await connectSse(`${server.url}/v1/events/stream`);
      try {
        const claimed = await admin.claimJob({ workerId: "w-stream", leaseMs: 10_000 });
        assert.ok(claimed.job);
        const job = claimed.job;

        // Auth checks: unauthenticated & wrong token must be rejected
        await assert.rejects(
          () => admin.streamJob(job.jobId, { text: "unauth" }),
          (err: unknown) => (err as { statusCode?: number; code?: string }).statusCode === 403,
        );
        const wrongTokenClient = new SwarmHttpClient({ apiUrl: server.url, token: "wrong-token" });
        await assert.rejects(
          () => wrongTokenClient.streamJob(job.jobId, { text: "bad token" }),
          (err: unknown) =>
            (err as { statusCode?: number; code?: string }).code === "INVALID_TURN_TOKEN",
        );

        // Input validation checks: empty text, malformed query params, phase cap
        const emptyTextRes = await fetch(`${server.url}/v1/jobs/${job.jobId}/stream`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${job.turnToken}`,
          },
          body: JSON.stringify({ text: "" }),
        });
        assert.equal(emptyTextRes.status, 400);
        const badSinceRes = await fetch(`${server.url}/v1/swarms/swm-stream/streams?since=5abc`);
        assert.equal(badSinceRes.status, 400);
        const badLimitRes = await fetch(`${server.url}/v1/swarms/swm-stream/streams?limit=2xyz`);
        assert.equal(badLimitRes.status, 400);

        const seqBeforeStream = store.getState().lastSeq;
        const ledgerSizeBefore = fs.statSync(store.ledgerPath).size;

        const turnClient = new SwarmHttpClient({ apiUrl: server.url, token: job.turnToken });
        // Post 8 chunks (exceeding ring buffer cap of 5)
        await turnClient.streamJob(job.jobId, {
          kind: "status",
          phase: "step_start",
          text: "step 1",
        });
        await turnClient.streamJob(job.jobId, {
          chunks: [
            { kind: "tool", phase: "tool_call", text: "read_file README.md" },
            { kind: "delta", text: "chunk-3" },
            { kind: "delta", text: "chunk-4" },
            { kind: "delta", text: "chunk-5" },
            { kind: "delta", text: "chunk-6" },
            { kind: "step", phase: "step_end", text: "step done" },
          ],
        });
        // Also test workerId auth without Bearer token
        await admin.streamJob(job.jobId, {
          workerId: "w-stream",
          kind: "delta",
          text: "chunk-8",
        });

        // Strictly ephemeral: ledger & store state lastSeq MUST NOT advance
        assert.equal(store.getState().lastSeq, seqBeforeStream);
        assert.equal(fs.statSync(store.ledgerPath).size, ledgerSizeBefore);

        // SSE client MUST have received live event: turn_stream frames while turn is still active
        await waitUntil(
          () => sse.messages.filter((m) => m.event === "turn_stream").length >= 8,
          3000,
        );
        const sseTurnEvents = sse.messages
          .filter((m) => m.event === "turn_stream")
          .map((m) => JSON.parse(m.data) as TurnStreamEvent);
        assert.equal(sseTurnEvents[0].kind, "status");
        assert.equal(sseTurnEvents[0].phase, "step_start");
        assert.equal(sseTurnEvents[7].text, "chunk-8");

        // Ring buffer caps at 5 (seqs 4..8) and supports since/limit/turnId filters
        const ring = await admin.getSwarmStreams("swm-stream");
        assert.equal(ring.latestStreamSeq, 8);
        assert.equal(ring.events.length, 5);
        assert.deepEqual(
          ring.events.map((e) => e.seq),
          [4, 5, 6, 7, 8],
        );

        const filtered = await admin.getSwarmStreams("swm-stream", {
          turnId: job.turnId,
          since: 6,
          limit: 1,
        });
        assert.equal(filtered.events.length, 1);
        assert.equal(filtered.events[0].seq, 8);

        // Phase string is capped to 120 chars
        await turnClient.streamJob(job.jobId, {
          kind: "step",
          phase: "p".repeat(500),
          text: "phase-capped",
        });
        const cappedCheck = await admin.getSwarmStreams("swm-stream");
        assert.equal(cappedCheck.events[cappedCheck.events.length - 1].phase?.length, 120);

        // Complete the job; subsequent stream posts must fail with 404 TURN_NOT_FOUND
        await turnClient.completeJob(job.jobId, {
          workerId: "w-stream",
          summary: "done",
          finalPost: { body: "All streamed!" },
        });
        await assert.rejects(
          () => turnClient.streamJob(job.jobId, { text: "too late" }),
          (err: unknown) => (err as { statusCode?: number }).statusCode === 404,
        );

        // Dashboard HTML serves live stream UI & valid JS
        const dashHtml = renderDashboardHtml();
        assert.match(dashHtml, /addEventListener\("turn_stream"/);
        assert.match(dashHtml, /\/streams\?limit=/);
        assert.match(dashHtml, /id="liveStreamPanel"/);
        assert.doesNotMatch(dashHtml, /querySelector\('\[data-live-turn="' \+ wt\.turnId/);
        const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(dashHtml);
        assert.ok(scriptMatch);
        new Function(scriptMatch[1]);
      } finally {
        sse.close();
      }
    } finally {
      await server.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("wires incremental streaming across dsh, codex, acp, SwarmSupervisor, and SwarmPullWorker", async () => {
    const tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "swarmloop-drv-stream-")));
    const repoDir = path.join(tmpRoot, "repo");
    const stateDir = path.join(tmpRoot, "state");
    fs.mkdirSync(stateDir, { recursive: true });
    initGitRepo(repoDir);

    try {
      // 1. Unit parse helpers for dsh and codex
      assert.deepEqual(
        extractDshStreamChunk(JSON.stringify({ type: "status", phase: "step_start" })),
        { kind: "step", phase: "step_start", text: "step_start" },
      );
      assert.deepEqual(
        extractDshStreamChunk(JSON.stringify({ type: "tool_call", toolName: "bash" })),
        { kind: "tool", phase: "tool_call", text: "bash" },
      );
      assert.deepEqual(
        extractCodexStreamChunk(
          JSON.stringify({
            type: "item.completed",
            item: { type: "command_execution", command: "npm test" },
          }),
        ),
        { kind: "tool", phase: "command_execution", text: "npm test" },
      );

      // 2. Real dsh mock subprocess streaming incrementally
      const mockDsh = path.join(tmpRoot, "mock-dsh.mjs");
      fs.writeFileSync(
        mockDsh,
        `
          const emit = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
          emit({ type: "session", sessionId: "dsh-sess-1" });
          emit({ type: "status", phase: "step_start" });
          setTimeout(() => {
            emit({ type: "tool_call", toolName: "read_file" });
            emit({ type: "text", text: "analyzing..." });
          }, 25);
          setTimeout(() => {
            emit({ type: "status", phase: "step_end", usage: { inputTokens: 100, outputTokens: 20 } });
            emit({ type: "final", sessionId: "dsh-sess-1", reason: { kind: "completed" }, text: "DSH finished" });
          }, 55);
        `,
        "utf8",
      );
      const dshBin = path.join(tmpRoot, "fake-dsh");
      fs.writeFileSync(dshBin, `#!/bin/sh\nexec "${process.execPath}" "${mockDsh}" "$@"\n`, "utf8");
      fs.chmodSync(dshBin, 0o755);

      const dshChunks: AgentStreamChunk[] = [];
      const dshRes = await dshAdapter.runTurn({
        swarmId: "s1",
        turnId: "t1",
        memberName: "coordinator",
        role: "coordinator",
        profile: { id: "dsh-mock", driver: "dsh", description: "mock dsh", program: dshBin },
        cwd: repoDir,
        stateDir,
        prompt: "hi",
        contextFile: path.join(stateDir, "ctx.md"),
        apiUrl: "http://127.0.0.1:1",
        turnToken: "tok",
        sessionRef: null,
        onStream: (c) => dshChunks.push(c),
      });
      assert.equal(dshRes.error, undefined);
      assert.equal(dshRes.text, "DSH finished");
      assert.ok(dshChunks.some((c) => c.kind === "status" && c.phase === "session"));
      assert.ok(dshChunks.some((c) => c.kind === "step" && c.phase === "step_start"));
      assert.ok(dshChunks.some((c) => c.kind === "tool" && c.text === "read_file"));
      assert.ok(dshChunks.some((c) => c.kind === "delta" && c.text === "analyzing..."));

      // 3. Real codex mock subprocess streaming incrementally
      const mockCodex = path.join(tmpRoot, "mock-codex.mjs");
      fs.writeFileSync(
        mockCodex,
        `
          const emit = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
          emit({ type: "thread.started", thread_id: "thr-99" });
          emit({ type: "turn.started" });
          emit({ type: "item.completed", item: { type: "reasoning", text: "planning fix" } });
          emit({ type: "item.completed", item: { type: "command_execution", command: "git status" } });
          emit({ type: "item.completed", item: { type: "agent_message", text: "Codex done" } });
          emit({ type: "turn.completed", usage: { input_tokens: 50, output_tokens: 15 } });
        `,
        "utf8",
      );
      const codexBin = path.join(tmpRoot, "fake-codex");
      fs.writeFileSync(codexBin, `#!/bin/sh\nexec "${process.execPath}" "${mockCodex}" "$@"\n`, "utf8");
      fs.chmodSync(codexBin, 0o755);

      const codexChunks: AgentStreamChunk[] = [];
      const codexRes = await codexAdapter.runTurn({
        swarmId: "s1",
        turnId: "t2",
        memberName: "coder-1",
        role: "worker",
        profile: { id: "codex-mock", driver: "codex", description: "mock codex", program: codexBin },
        cwd: repoDir,
        stateDir,
        prompt: "hi",
        contextFile: path.join(stateDir, "ctx.md"),
        apiUrl: "http://127.0.0.1:1",
        turnToken: "tok",
        sessionRef: null,
        onStream: (c) => codexChunks.push(c),
      });
      assert.equal(codexRes.error, undefined);
      assert.equal(codexRes.text, "Codex done");
      assert.ok(codexChunks.some((c) => c.kind === "status" && c.phase === "thread.started"));
      assert.ok(codexChunks.some((c) => c.kind === "step" && c.phase === "reasoning"));
      assert.ok(codexChunks.some((c) => c.kind === "tool" && c.text === "git status"));
      assert.ok(codexChunks.some((c) => c.kind === "delta" && c.text === "Codex done"));

      // 4. Real ACP mock server streaming incrementally
      const mockAcp = path.join(tmpRoot, "mock-acp.mjs");
      fs.writeFileSync(
        mockAcp,
        `
          import readline from "node:readline";
          const rl = readline.createInterface({ input: process.stdin });
          const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
          rl.on("line", (line) => {
            const msg = JSON.parse(line);
            if (msg.method === "initialize") {
              send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
            } else if (msg.method === "session/new") {
              send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-s1" } });
            } else if (msg.method === "session/prompt") {
              send({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking..." } } } });
              send({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "tool_call", title: "grep_search", status: "in_progress" } } });
              send({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ACP streamed reply" } } } });
              send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
            }
          });
        `,
        "utf8",
      );
      const acpChunks: AgentStreamChunk[] = [];
      const acpRes = await acpAdapter.runTurn({
        swarmId: "s1",
        turnId: "t3",
        memberName: "coder-1",
        role: "worker",
        profile: {
          id: "acp-mock",
          driver: "acp",
          description: "mock acp",
          command: [process.execPath, mockAcp],
        },
        cwd: repoDir,
        stateDir,
        prompt: "hi",
        contextFile: path.join(stateDir, "ctx.md"),
        apiUrl: "http://127.0.0.1:1",
        turnToken: "tok",
        sessionRef: null,
        onStream: (c) => acpChunks.push(c),
      });
      assert.equal(acpRes.error, undefined);
      assert.equal(acpRes.text, "ACP streamed reply");
      assert.ok(acpChunks.some((c) => c.kind === "step" && c.phase === "agent_thought_chunk"));
      assert.ok(acpChunks.some((c) => c.kind === "tool" && c.text.includes("grep_search")));
      assert.ok(acpChunks.some((c) => c.kind === "delta" && c.text === "ACP streamed reply"));

      // 4b. ACP multi-byte UTF-8 split across stdout & stderr chunks must not corrupt emojis
      const mockAcpUtf8 = path.join(tmpRoot, "mock-acp-utf8.mjs");
      fs.writeFileSync(
        mockAcpUtf8,
        `
          import readline from "node:readline";
          const rl = readline.createInterface({ input: process.stdin });
          const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
          rl.on("line", (line) => {
            const msg = JSON.parse(line);
            if (msg.method === "initialize") {
              send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
            } else if (msg.method === "session/new") {
              send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-utf8" } });
            } else if (msg.method === "session/prompt") {
              const payload = Buffer.from(JSON.stringify({
                jsonrpc: "2.0",
                method: "session/update",
                params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "你好🚀世界" } } }
              }) + "\\n", "utf8");
              const emojiIdx = payload.indexOf(Buffer.from("🚀"));
              process.stdout.write(payload.subarray(0, emojiIdx + 2));
              setTimeout(() => {
                process.stdout.write(payload.subarray(emojiIdx + 2));
                const errBuf = Buffer.from("错误🔥日志", "utf8");
                const fireIdx = errBuf.indexOf(Buffer.from("🔥"));
                process.stderr.write(errBuf.subarray(0, fireIdx + 1));
                setTimeout(() => {
                  process.stderr.write(errBuf.subarray(fireIdx + 1));
                  send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
                }, 10);
              }, 10);
            }
          });
        `,
        "utf8",
      );
      const utf8Chunks: AgentStreamChunk[] = [];
      const utf8Res = await acpAdapter.runTurn({
        swarmId: "s1",
        turnId: "t3b",
        memberName: "coder-1",
        role: "worker",
        profile: {
          id: "acp-utf8",
          driver: "acp",
          description: "mock acp utf8",
          command: [process.execPath, mockAcpUtf8],
        },
        cwd: repoDir,
        stateDir,
        prompt: "hi",
        contextFile: path.join(stateDir, "ctx.md"),
        apiUrl: "http://127.0.0.1:1",
        turnToken: "tok",
        sessionRef: null,
        onStream: (c) => utf8Chunks.push(c),
      });
      assert.equal(utf8Res.text, "你好🚀世界");
      assert.equal(
        utf8Chunks
          .filter((c) => c.kind === "stderr")
          .map((c) => c.text)
          .join(""),
        "错误🔥日志",
      );

      // 5. End-to-end SwarmSupervisor + SwarmPullWorker SSE live streaming
      const store = new EventSourcedStore(stateDir);
      const server = await startKernelHttpServer({ store, port: 0 });
      const registry = new ProfileRegistry({
        "dsh-stream": {
          id: "dsh-stream",
          driver: "dsh",
          description: "mock dsh streaming profile",
          program: dshBin,
        },
        "codex-stream": {
          id: "codex-stream",
          driver: "codex",
          description: "mock codex streaming profile",
          program: codexBin,
        },
      });

      const sse = await connectSse(`${server.url}/v1/events/stream`);
      const supervisor = new SwarmSupervisor({
        store,
        registry,
        apiUrl: server.url,
        stallPollMs: 5000,
      });

      try {
        const client = new SwarmHttpClient({ apiUrl: server.url });
        // 5a. Supervisor runs dsh-stream
        await client.createSwarm({
          swarmId: "swm-sup-stream",
          title: "Supervisor Stream",
          goal: "Stream via supervisor",
          rootWorkspace: repoDir,
          coordinatorProfile: "dsh-stream",
        });
        supervisor.start();
        await waitUntil(
          () => store.getState().swarms["swm-sup-stream"].members.coordinator.turnCount >= 1,
          5000,
        );
        await supervisor.stop();

        const supStreams = await client.getSwarmStreams("swm-sup-stream");
        assert.ok(supStreams.events.length >= 3, "expected streamed events from SwarmSupervisor");
        assert.ok(supStreams.events.some((e) => e.kind === "tool" && e.text === "read_file"));
        assert.ok(
          sse.messages.some(
            (m) => m.event === "turn_stream" && m.data.includes("swm-sup-stream"),
          ),
        );

        // 5b. SwarmPullWorker runs codex-stream
        await client.createSwarm({
          swarmId: "swm-pw-stream",
          title: "PullWorker Stream",
          goal: "Stream via pull worker",
          rootWorkspace: repoDir,
          coordinatorProfile: "codex-stream",
        });
        const pullWorker = new SwarmPullWorker({
          apiUrl: server.url,
          registry,
          swarmId: "swm-pw-stream",
          profiles: ["codex-stream"],
          pollIntervalMs: 30,
          leaseMs: 10_000,
          heartbeatIntervalMs: 2000,
        });
        pullWorker.start();
        try {
          await waitUntil(
            () => store.getState().swarms["swm-pw-stream"].members.coordinator.turnCount >= 1,
            5000,
          );
        } finally {
          await pullWorker.stop();
        }

        const pwStreams = await client.getSwarmStreams("swm-pw-stream");
        assert.ok(pwStreams.events.length >= 3, "expected streamed events from SwarmPullWorker");
        assert.ok(pwStreams.events.some((e) => e.kind === "tool" && e.text === "git status"));
        assert.ok(
          sse.messages.some(
            (m) => m.event === "turn_stream" && m.data.includes("swm-pw-stream"),
          ),
        );

        // 5c. Buffered stream chunks emitted right before an adapter throws MUST be flushed in both Supervisor & PullWorker
        const unregThrow = registerScriptHandler("throw-after-stream", async (input) => {
          input.onStream?.({ kind: "step", phase: "pre_crash", text: "buffered before throw" });
          throw new Error("mid_turn_throw");
        });
        const throwRegistry = new ProfileRegistry({
          "throw-stream": {
            id: "throw-stream",
            driver: "script",
            description: "throws after stream",
            config: { handler: "throw-after-stream" },
          },
        });
        try {
          await client.createSwarm({
            swarmId: "swm-sup-throw",
            title: "Supervisor Throw Flush",
            goal: "Flush stream before FailTurn",
            rootWorkspace: repoDir,
            coordinatorProfile: "throw-stream",
          });
          const throwSup = new SwarmSupervisor({
            store,
            registry: throwRegistry,
            apiUrl: server.url,
            stallPollMs: 5000,
            crashBackoffMs: 5000,
          });
          throwSup.start();
          try {
            await waitUntil(
              () =>
                Object.values(store.getState().swarms["swm-sup-throw"].turns).some(
                  (t) => t.status === "failed",
                ),
              4000,
            );
          } finally {
            await throwSup.stop();
          }
          const supThrowStreams = await client.getSwarmStreams("swm-sup-throw");
          assert.ok(
            supThrowStreams.events.some((e) => e.text === "buffered before throw"),
            "Supervisor dropped buffered stream chunks on adapter throw",
          );

          await client.createSwarm({
            swarmId: "swm-pw-throw",
            title: "PullWorker Throw Flush",
            goal: "Flush stream before failJob",
            rootWorkspace: repoDir,
            coordinatorProfile: "throw-stream",
          });
          const throwPw = new SwarmPullWorker({
            apiUrl: server.url,
            registry: throwRegistry,
            swarmId: "swm-pw-throw",
            profiles: ["throw-stream"],
            pollIntervalMs: 30,
            leaseMs: 10_000,
            heartbeatIntervalMs: 2000,
            crashBackoffMs: 5000,
          });
          throwPw.start();
          try {
            await waitUntil(
              () =>
                Object.values(store.getState().swarms["swm-pw-throw"].turns).some(
                  (t) => t.status === "failed",
                ),
              4000,
            );
          } finally {
            await throwPw.stop();
          }
          const pwThrowStreams = await client.getSwarmStreams("swm-pw-throw");
          assert.ok(
            pwThrowStreams.events.some((e) => e.text === "buffered before throw"),
            "PullWorker dropped buffered stream chunks on adapter throw",
          );
        } finally {
          unregThrow();
        }
      } finally {
        await supervisor.stop();
        sse.close();
        await server.close();
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("compacts ledger with atomic snapshot.json, fast-boots from snapshot + tail replay, preserves idempotency, and falls back on corruption", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "swarmloop-snap-"));
    try {
      // Auto-snapshot every 4 events
      const store1 = new EventSourcedStore(tmpDir, { snapshotIntervalEvents: 4 });
      store1.dispatch(
        {
          type: "CreateSwarm",
          swarmId: "s-snap",
          title: "Snapshot Test",
          goal: "Verify snapshot compaction",
          rootWorkspace: "/tmp/repo",
          coordinatorProfile: "prof-a",
        },
        { nowMs: 1000, idempotencyKey: "k-create" },
      );
      // CreateSwarm produces 2 events (SwarmCreated + BoardPosted); add 3 posts -> crosses 4 events!
      store1.dispatch(
        { type: "PostMessage", swarmId: "s-snap", actor: "human", body: "msg 1" },
        { nowMs: 1001, idempotencyKey: "k-msg-1" },
      );
      store1.dispatch(
        { type: "PostMessage", swarmId: "s-snap", actor: "human", body: "msg 2" },
        { nowMs: 1002, idempotencyKey: "k-msg-2" },
      );
      assert.equal(fs.existsSync(store1.snapshotPath), true, "snapshot.json should be auto-written");
      // Verify no stray tmp files remain
      const leftoverTmps = fs
        .readdirSync(tmpDir)
        .filter((f) => f.includes(".tmp"));
      assert.deepEqual(leftoverTmps, []);

      const snapOnDisk = JSON.parse(fs.readFileSync(store1.snapshotPath, "utf8")) as {
        version: number;
        snapshotSeq: number;
        state: { lastSeq: number };
        idempotencyKeys: string[];
      };
      assert.equal(snapOnDisk.version, SNAPSHOT_VERSION);
      assert.equal(snapOnDisk.snapshotSeq, 4);
      assert.equal(snapOnDisk.state.lastSeq, 4);
      assert.ok(snapOnDisk.idempotencyKeys.includes("k-create"));
      assert.ok(snapOnDisk.idempotencyKeys.includes("k-msg-2"));

      // Append 2 more tail events AFTER snapshotSeq=4 (not yet reaching next interval of 4)
      store1.dispatch(
        { type: "PostMessage", swarmId: "s-snap", actor: "human", body: "tail 1" },
        { nowMs: 1003, idempotencyKey: "k-tail-1" },
      );
      store1.dispatch(
        { type: "PostMessage", swarmId: "s-snap", actor: "human", body: "tail 2" },
        { nowMs: 1004, idempotencyKey: "k-tail-2" },
      );
      assert.equal(store1.getState().lastSeq, 6);

      // Reopen: MUST fast-boot from snapshotSeq=4 and replay ONLY 2 tail events!
      const store2 = new EventSourcedStore(tmpDir, { snapshotIntervalEvents: 100 });
      const stats2 = store2.getLoadStats();
      assert.equal(stats2.loadedFromSnapshot, true);
      assert.equal(stats2.snapshotSeq, 4);
      assert.equal(stats2.replayedLedgerEvents, 2);
      assert.deepEqual(
        JSON.parse(JSON.stringify(store2.getState())),
        JSON.parse(JSON.stringify(store1.getState())),
      );

      // Pre-snapshot idempotency keys MUST still be deduplicated!
      const dupPreSnap = store2.dispatch(
        { type: "PostMessage", swarmId: "s-snap", actor: "human", body: "duplicate msg 1" },
        { nowMs: 1005, idempotencyKey: "k-msg-1" },
      );
      assert.equal(dupPreSnap.length, 0);
      assert.equal(store2.getState().lastSeq, 6);

      // Lazy full event hydration for explainWhy() MUST include pre-snapshot events!
      const whyText = explainWhy(store2.getState().swarms["s-snap"], store2.getEvents());
      assert.match(whyText, /\[CREATED\]/);
      assert.match(whyText, /tail 2/);
      assert.equal(store2.getEvents().length, 6);

      // Explicit writeSnapshot() advances snapshotSeq to 6 -> next boot replays 0 tail events
      const manualSnap = store2.writeSnapshot();
      assert.equal(manualSnap.snapshotSeq, 6);
      const store3 = new EventSourcedStore(tmpDir);
      assert.deepEqual(store3.getLoadStats(), {
        loadedFromSnapshot: true,
        snapshotSeq: 6,
        replayedLedgerEvents: 0,
      });

      // Fallback #1: corrupted / truncated JSON in snapshot.json -> full ledger replay
      fs.writeFileSync(store1.snapshotPath, '{"version": 1, "snapshotSeq": ', "utf8");
      const storeCorruptJson = new EventSourcedStore(tmpDir);
      const statsCorruptJson = storeCorruptJson.getLoadStats();
      assert.equal(statsCorruptJson.loadedFromSnapshot, false);
      assert.equal(statsCorruptJson.replayedLedgerEvents, 6);
      assert.ok(statsCorruptJson.fallbackReason);
      assert.equal(storeCorruptJson.getState().lastSeq, 6);

      // Fallback #2: invalid non-positive version or mismatched lastSeq -> full ledger replay
      fs.writeFileSync(
        store1.snapshotPath,
        JSON.stringify({ version: 0, snapshotSeq: 6, state: store1.getState(), idempotencyKeys: [] }),
        "utf8",
      );
      const storeBadVer = new EventSourcedStore(tmpDir);
      assert.equal(storeBadVer.getLoadStats().loadedFromSnapshot, false);
      assert.equal(storeBadVer.getLoadStats().replayedLedgerEvents, 6);
      assert.equal(storeBadVer.getState().lastSeq, 6);

      // Fallback #3: snapshotSeq ahead of ledger max seq -> full ledger replay
      fs.writeFileSync(
        store1.snapshotPath,
        JSON.stringify({
          version: SNAPSHOT_VERSION,
          snapshotSeq: 99,
          state: { ...store1.getState(), lastSeq: 99 },
          idempotencyKeys: [],
        }),
        "utf8",
      );
      const storeAhead = new EventSourcedStore(tmpDir);
      assert.equal(storeAhead.getLoadStats().loadedFromSnapshot, false);
      assert.equal(storeAhead.getLoadStats().replayedLedgerEvents, 6);
      assert.equal(storeAhead.getState().lastSeq, 6);

      // Fallback #4: corrupted swarm structure missing channels/limits -> full ledger replay (never crash on dispatch)
      const missingFieldsSnap = JSON.parse(
        JSON.stringify({
          version: SNAPSHOT_VERSION,
          snapshotSeq: 6,
          state: store1.getState(),
          idempotencyKeys: [],
        }),
      );
      delete missingFieldsSnap.state.swarms["s-snap"].channels;
      delete missingFieldsSnap.state.swarms["s-snap"].limits;
      fs.writeFileSync(store1.snapshotPath, JSON.stringify(missingFieldsSnap), "utf8");
      const storeMissingFields = new EventSourcedStore(tmpDir);
      assert.equal(storeMissingFields.getLoadStats().loadedFromSnapshot, false);
      assert.equal(storeMissingFields.getLoadStats().replayedLedgerEvents, 6);
      assert.ok(storeMissingFields.getState().swarms["s-snap"].channels.main);

      // Fallback #5: missing snapshot.json -> clean full replay
      fs.unlinkSync(store1.snapshotPath);
      const storeNoSnap = new EventSourcedStore(tmpDir);
      assert.equal(storeNoSnap.getLoadStats().loadedFromSnapshot, false);
      assert.equal(storeNoSnap.getLoadStats().replayedLedgerEvents, 6);
      assert.equal(storeNoSnap.getLoadStats().fallbackReason, undefined);
      assert.equal(storeNoSnap.getState().lastSeq, 6);

      // Auto-snapshot failure during dispatch must NOT abort dispatch or skip listeners after ledger commit
      const failSnapDir = path.join(tmpDir, "auto-snap-fail");
      fs.mkdirSync(failSnapDir, { recursive: true });
      const failSnapStore = new EventSourcedStore(failSnapDir, { snapshotIntervalEvents: 2 });
      fs.mkdirSync(failSnapStore.snapshotPath); // forces EISDIR on renameSync
      let notified = 0;
      failSnapStore.subscribe(() => {
        notified += 1;
      });
      const committed = failSnapStore.dispatch({
        type: "CreateSwarm",
        swarmId: "s-auto-fail",
        title: "Auto Snapshot Failure Resilience",
        goal: "Ensure dispatch still notifies listeners",
        rootWorkspace: "/tmp/repo",
        coordinatorProfile: "prof-a",
      });
      assert.equal(committed.length, 2);
      assert.equal(failSnapStore.getState().lastSeq, 2);
      assert.equal(notified, 1);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("reclaims stale leases and detects quiescence stalls via kernel-host watchdog without SwarmSupervisor (including --no-supervisor CLI)", async () => {
    const tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "swarmloop-wd-")));
    const stateDir = path.join(tmpRoot, "state");
    const repoDir = path.join(tmpRoot, "repo");
    fs.mkdirSync(stateDir, { recursive: true });
    initGitRepo(repoDir);

    // Part A: In-process kernel HTTP server with watchdogIntervalMs (NO SwarmSupervisor!)
    const store = new EventSourcedStore(stateDir);
    const server = await startKernelHttpServer({
      store,
      port: 0,
      watchdogIntervalMs: 40,
    });

    try {
      const client = new SwarmHttpClient({ apiUrl: server.url });
      // 1. Stale lease expiry via background watchdog without any /v1/jobs/claim poll
      await client.createSwarm({
        swarmId: "swm-wd-lease",
        title: "Watchdog Lease",
        goal: "Reclaim stale lease without supervisor",
        rootWorkspace: repoDir,
        coordinatorProfile: "script",
      });
      const claim1 = await client.claimJob({
        swarmId: "swm-wd-lease",
        workerId: "dead-remote-worker",
        leaseMs: 1_000,
      });
      assert.ok(claim1.job);
      assert.equal(store.getState().swarms["swm-wd-lease"].members.coordinator.state, "working");

      // Wait passively for watchdog to expire lease automatically
      await waitUntil(
        () => store.getState().swarms["swm-wd-lease"].members.coordinator.state === "waiting",
        2_500,
      );
      const expiredTurn = store.getState().swarms["swm-wd-lease"].turns[claim1.job.turnId];
      assert.equal(expiredTurn.status, "failed");
      assert.equal(expiredTurn.error, "lease_expired");
      assert.equal(store.getState().swarms["swm-wd-lease"].members.coordinator.boardCursor, 0);

      // 2. Quiescence stall detection via background watchdog without supervisor
      await client.createSwarm({
        swarmId: "swm-wd-stall",
        title: "Watchdog Stall",
        goal: "Detect quiescence stall without supervisor",
        rootWorkspace: repoDir,
        coordinatorProfile: "script",
        limits: { stallGraceMs: 120 },
      });
      const claim2 = await client.claimJob({
        swarmId: "swm-wd-stall",
        workerId: "remote-worker",
        leaseMs: 5_000,
      });
      assert.ok(claim2.job);
      const jobClient2 = new SwarmHttpClient({ apiUrl: server.url, token: claim2.job.turnToken });
      await jobClient2.completeJob(claim2.job.jobId, {
        workerId: "remote-worker",
        summary: "silent turn",
      });

      // Wait passively for watchdog to inject StallNoticeInjected
      await waitUntil(
        () =>
          store
            .getEvents()
            .some((e) => e.swarmId === "swm-wd-stall" && e.type === "StallNoticeInjected"),
        2_500,
      );
      assert.equal(store.getState().swarms["swm-wd-stall"].consecutiveStallNotifications, 1);
    } finally {
      await server.close();
    }

    // Part B: Real CLI `swarmloop up --no-supervisor --watchdog-ms 50` subprocess verification
    const cliStateDir = path.join(tmpRoot, "cli-up-state");
    fs.mkdirSync(cliStateDir, { recursive: true });
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    const cliBin = path.join(repoRoot, "bin", "swarmloop.ts");
    const child = spawn(
      process.execPath,
      [
        cliBin,
        "up",
        "--port",
        "0",
        "--state-dir",
        cliStateDir,
        "--no-desktop",
        "--no-supervisor",
        "--watchdog-ms",
        "50",
        "--snapshot-interval",
        "4",
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );

    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });

    try {
      await waitUntil(() => /Watchdog\s*:\s*enabled \(50ms interval\)/.test(stdout), 6_000);
      assert.match(stdout, /running at http:\/\/127\.0\.0\.1:\d+/);
      assert.match(stdout, /Supervisor\s*:\s*disabled/);
      assert.match(stdout, /Watchdog\s*:\s*enabled \(50ms interval\)/);
      const urlMatch = /running at (http:\/\/127\.0\.0\.1:\d+)/.exec(stdout);
      assert.ok(urlMatch, `missing server URL in stdout: ${stdout} (stderr: ${stderr})`);
      const cliClient = new SwarmHttpClient({ apiUrl: urlMatch[1] });

      await cliClient.createSwarm({
        swarmId: "swm-cli-wd",
        title: "CLI Watchdog",
        goal: "Verify CLI --no-supervisor watchdog",
        rootWorkspace: repoDir,
        coordinatorProfile: "script",
        limits: { stallGraceMs: 120 },
      });
      const c = await cliClient.claimJob({ swarmId: "swm-cli-wd", workerId: "w1", leaseMs: 5_000 });
      assert.ok(c.job);
      await new SwarmHttpClient({ apiUrl: urlMatch[1], token: c.job.turnToken }).completeJob(
        c.job.jobId,
        { workerId: "w1", summary: "stalled" },
      );

      // Watchdog inside `swarmloop up --no-supervisor` must wake @coordinator via StallNoticeInjected
      const deadline = Date.now() + 3_000;
      let stalled = false;
      while (Date.now() < deadline) {
        const sw = await cliClient.getSwarm("swm-cli-wd");
        if (sw.consecutiveStallNotifications >= 1) {
          stalled = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 40));
      }
      assert.equal(stalled, true, "CLI --no-supervisor watchdog did not detect quiescence stall");

      // --snapshot-interval 4 should also have persisted snapshot.json
      assert.equal(
        fs.existsSync(path.join(cliStateDir, "snapshot.json")),
        true,
        "CLI --snapshot-interval should write snapshot.json",
      );
    } finally {
      child.kill("SIGTERM");
      await new Promise<void>((resolve) => {
        const t = setTimeout(() => {
          child.kill("SIGKILL");
          resolve();
        }, 2_000);
        t.unref?.();
        child.once("exit", () => {
          clearTimeout(t);
          resolve();
        });
      });
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("binds .git/reftable in macOS Seatbelt and Linux bwrap only when present and supports sandboxed share commits on reftable repos", async () => {
    const tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "swarmloop-sb-reftable-")));
    const filesRepoDir = path.join(tmpRoot, "files-repo");
    const reftableRepoDir = path.join(tmpRoot, "reftable-repo");
    const stateDir = path.join(tmpRoot, "state");
    fs.mkdirSync(stateDir, { recursive: true });

    try {
      // 1. Standard files-backend repo: .git/reftable must NOT be added
      initGitRepo(filesRepoDir);
      const filesWt = provisionWorkspace({
        stateDir,
        rootWorkspace: filesRepoDir,
        swarmId: "s-rt-files",
        memberName: "coder-1",
        mode: "share",
      });
      const filesGitPaths = resolveGitWorktreeWritePaths(
        filesWt.workspacePath,
        filesRepoDir,
        filesWt.branchName,
      );
      assert.equal(
        filesGitPaths.allowSubpaths.some((p) => p.endsWith(path.join(".git", "reftable"))),
        false,
        "standard files repo should not include .git/reftable in allowSubpaths",
      );
      const filesBwrap = buildLinuxBwrapArgs(
        {
          mode: "strict",
          workspaceMode: "share",
          rootWorkspace: filesRepoDir,
          workspacePath: filesWt.workspacePath,
          branchName: filesWt.branchName,
          stateDir,
          platform: "linux",
        },
        "/usr/bin/git",
        ["commit"],
      );
      assert.equal(
        filesBwrap.some((a) => a.endsWith(path.join(".git", "reftable"))),
        false,
        "standard files repo should not bind .git/reftable in bwrap",
      );

      // 2. Reftable repo (real git --ref-format=reftable if supported, otherwise simulated .git/reftable dir)
      fs.mkdirSync(reftableRepoDir, { recursive: true });
      let realReftableSupported = false;
      try {
        git(reftableRepoDir, ["init", "--ref-format=reftable", "-b", "main"]);
        realReftableSupported = true;
      } catch {
        git(reftableRepoDir, ["init", "-b", "main"]);
      }
      git(reftableRepoDir, ["config", "user.name", "Swarmloop Test"]);
      git(reftableRepoDir, ["config", "user.email", "test@swarmloop.dev"]);
      git(reftableRepoDir, ["config", "commit.gpgsign", "false"]);
      fs.writeFileSync(path.join(reftableRepoDir, "README.md"), "# Reftable Repo\n", "utf8");
      git(reftableRepoDir, ["add", "README.md"]);
      git(reftableRepoDir, ["commit", "-m", "init reftable"]);

      const reftableDir = path.join(reftableRepoDir, ".git", "reftable");
      if (!realReftableSupported) {
        fs.mkdirSync(reftableDir, { recursive: true });
      }
      assert.equal(fs.existsSync(reftableDir), true);

      const rtWt = provisionWorkspace({
        stateDir,
        rootWorkspace: reftableRepoDir,
        swarmId: "s-rt",
        memberName: "coder-1",
        mode: "share",
      });

      const rtPaths = resolveGitWorktreeWritePaths(
        rtWt.workspacePath,
        reftableRepoDir,
        rtWt.branchName,
      );
      assert.ok(
        rtPaths.allowSubpaths.includes(reftableDir),
        `expected allowSubpaths to include ${reftableDir}`,
      );

      const rtSeatbelt = buildMacosSeatbeltProfile({
        mode: "strict",
        workspaceMode: "share",
        rootWorkspace: reftableRepoDir,
        workspacePath: rtWt.workspacePath,
        branchName: rtWt.branchName,
        stateDir,
        platform: "darwin",
      });
      assert.ok(
        rtSeatbelt.includes(`(allow file-write* (subpath "${reftableDir}"))`),
        "macOS Seatbelt profile should allow .git/reftable when present",
      );

      const rtBwrap = buildLinuxBwrapArgs(
        {
          mode: "strict",
          workspaceMode: "share",
          rootWorkspace: reftableRepoDir,
          workspacePath: rtWt.workspacePath,
          branchName: rtWt.branchName,
          stateDir,
          platform: "linux",
        },
        "/usr/bin/git",
        ["commit"],
      );
      const bindIdx = rtBwrap.indexOf(reftableDir);
      assert.ok(
        bindIdx > 0 && rtBwrap[bindIdx - 1] === "--bind" && rtBwrap[bindIdx + 1] === reftableDir,
        "Linux bwrap args should --bind .git/reftable when present",
      );
      if (realReftableSupported) {
        const sentinelRefsHeads = path.join(reftableRepoDir, ".git", "refs", "heads");
        assert.equal(
          rtBwrap.includes(sentinelRefsHeads),
          false,
          "Linux bwrap must NOT bind the .git/refs/heads reftable sentinel file writable",
        );
        assert.equal(
          rtPaths.allowSubpaths.some((p) => p.includes(path.join(".git", "refs", "heads"))),
          false,
          "macOS Seatbelt allowSubpaths should not expose files-backend refs/heads on a pure reftable repo",
        );
      }

      // 3. On macOS / Linux with real OS sandbox and git reftable support, execute a real sandboxed git commit inside the worktree
      if (canRunRealOsSandbox && realReftableSupported) {
        const res = await spawnProcess({
          program: "/bin/sh",
          args: [
            "-c",
            `
              set -e
              echo "export const rt = true;" > reftable-feature.ts
              git add reftable-feature.ts
              git commit -m "feat: sandboxed reftable commit"
              if echo "escape" > "${reftableRepoDir}/escape.txt" 2>/dev/null; then
                echo "ESCAPE_SUCCEEDED"
                exit 9
              fi
              if echo "corrupt" > "${reftableRepoDir}/.git/refs/heads" 2>/dev/null; then
                echo "SENTINEL_CORRUPTED"
                exit 10
              fi
              echo "ROOT_AND_SENTINEL_BLOCKED"
            `,
          ],
          cwd: rtWt.workspacePath,
          env: process.env,
          sandbox: {
            mode: "strict",
            workspaceMode: "share",
            rootWorkspace: reftableRepoDir,
            workspacePath: rtWt.workspacePath,
            branchName: rtWt.branchName,
            stateDir,
          },
        });
        assert.equal(res.code, 0, `sandboxed reftable commit failed: ${res.stderr}`);
        assert.match(res.stdout, /ROOT_AND_SENTINEL_BLOCKED/);
        assert.equal(fs.existsSync(path.join(reftableRepoDir, "escape.txt")), false);
        const commits = git(reftableRepoDir, ["rev-list", "--oneline", `HEAD..${rtWt.branchName}`]);
        assert.match(commits, /sandboxed reftable commit/);
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("truncates power-loss partial trailing lines at EOF of ledger.jsonl cleanly while still throwing on mid-file corruption", () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "swarmloop-ledger-crash-"));
    try {
      // 1. Full-replay boot: multi-byte UTF-8 events + truncated partial JSON & broken UTF-8 at EOF
      const dir1 = path.join(tmpRoot, "case-full");
      fs.mkdirSync(dir1, { recursive: true });
      const s1 = new EventSourcedStore(dir1, { snapshotIntervalEvents: 0 });
      s1.dispatch(
        {
          type: "CreateSwarm",
          swarmId: "s-crash",
          title: "崩溃恢复 🚀",
          goal: "验证断电尾部截断恢复",
          rootWorkspace: "/tmp/repo",
          coordinatorProfile: "prof-a",
        },
        { nowMs: 1000, idempotencyKey: "k-create" },
      );
      s1.dispatch(
        { type: "PostMessage", swarmId: "s-crash", actor: "human", body: "多字节消息 ✅" },
        { nowMs: 1001, idempotencyKey: "k-m1" },
      );
      const validSize1 = fs.statSync(s1.ledgerPath).size;
      assert.equal(s1.getState().lastSeq, 3);

      // Simulate power loss mid-append (partial JSON + half of a 4-byte emoji, no trailing '\n')
      const partialTail = Buffer.concat([
        Buffer.from('{"seq":4,"eventId":"ev-4","type":"BoardPosted","payload":{"body":"截断', "utf8"),
        Buffer.from("🔥", "utf8").subarray(0, 2),
      ]);
      fs.appendFileSync(s1.ledgerPath, partialTail);
      assert.equal(fs.statSync(s1.ledgerPath).size, validSize1 + partialTail.length);

      const s1Recovered = new EventSourcedStore(dir1, { snapshotIntervalEvents: 0 });
      assert.equal(s1Recovered.getState().lastSeq, 3);
      assert.equal(s1Recovered.getEvents().length, 3);
      assert.equal(s1Recovered.getLoadStats().replayedLedgerEvents, 3);
      assert.equal(s1Recovered.getLoadStats().truncatedTrailingBytes, partialTail.length);
      assert.equal(
        fs.statSync(s1Recovered.ledgerPath).size,
        validSize1,
        "ledger.jsonl must be ftruncated back to the exact byte offset after the last valid newline",
      );

      // Subsequent dispatch must append cleanly on a new line and survive another reboot
      s1Recovered.dispatch(
        { type: "PostMessage", swarmId: "s-crash", actor: "human", body: "after recovery" },
        { nowMs: 1002 },
      );
      const s1Reboot = new EventSourcedStore(dir1, { snapshotIntervalEvents: 0 });
      assert.equal(s1Reboot.getState().lastSeq, 4);
      assert.equal(s1Reboot.getLoadStats().truncatedTrailingBytes, undefined);
      assert.ok(s1Reboot.getState().swarms["s-crash"].board.some((p) => p.body === "after recovery"));

      // 2. Snapshot + tail replay boot with trailing partial line at EOF
      const dir2 = path.join(tmpRoot, "case-snap");
      fs.mkdirSync(dir2, { recursive: true });
      const s2 = new EventSourcedStore(dir2, { snapshotIntervalEvents: 4 });
      s2.dispatch(
        {
          type: "CreateSwarm",
          swarmId: "s-snap-crash",
          title: "Snap Crash",
          goal: "Recover tail after snapshot",
          rootWorkspace: "/tmp/repo",
          coordinatorProfile: "prof-a",
        },
        { nowMs: 2000 },
      );
      s2.dispatch({ type: "PostMessage", swarmId: "s-snap-crash", actor: "human", body: "m1" }, { nowMs: 2001 });
      s2.dispatch({ type: "PostMessage", swarmId: "s-snap-crash", actor: "human", body: "m2" }, { nowMs: 2002 });
      assert.equal(fs.existsSync(s2.snapshotPath), true);
      assert.equal(s2.getState().lastSeq, 4);
      // Tail event 5 (committed)
      s2.dispatch({ type: "PostMessage", swarmId: "s-snap-crash", actor: "human", body: "tail-5" }, { nowMs: 2003 });
      const validSize2 = fs.statSync(s2.ledgerPath).size;
      const partialSnapTail = '{"seq":6,"eventId":"ev-6","type":"BoardPo';
      fs.appendFileSync(s2.ledgerPath, partialSnapTail, "utf8");

      const s2Recovered = new EventSourcedStore(dir2, { snapshotIntervalEvents: 100 });
      assert.deepEqual(s2Recovered.getLoadStats(), {
        loadedFromSnapshot: true,
        snapshotSeq: 4,
        replayedLedgerEvents: 1,
        truncatedTrailingBytes: Buffer.byteLength(partialSnapTail, "utf8"),
      });
      assert.equal(s2Recovered.getState().lastSeq, 5);
      assert.equal(fs.statSync(s2Recovered.ledgerPath).size, validSize2);
      s2Recovered.dispatch({ type: "PostMessage", swarmId: "s-snap-crash", actor: "human", body: "tail-6" }, { nowMs: 2004 });
      const s2Reboot = new EventSourcedStore(dir2, { snapshotIntervalEvents: 100 });
      assert.equal(s2Reboot.getState().lastSeq, 6);
      assert.equal(s2Reboot.getLoadStats().truncatedTrailingBytes, undefined);

      // 3. Edge cases: (a) NUL-filled crash tail, (b) missing final '\n' byte only, (c) crash on very first line (0 valid lines)
      const dir3 = path.join(tmpRoot, "case-edges");
      fs.mkdirSync(dir3, { recursive: true });
      const s3 = new EventSourcedStore(dir3, { snapshotIntervalEvents: 0 });
      s3.dispatch(
        {
          type: "CreateSwarm",
          swarmId: "s-edge",
          title: "Edges",
          goal: "Test NUL and 1-byte missing newline",
          rootWorkspace: "/tmp/repo",
          coordinatorProfile: "prof-a",
        },
        { nowMs: 3000 },
      );
      const sizeBefore3 = fs.statSync(s3.ledgerPath).size;
      // (a) NUL bytes at EOF
      fs.appendFileSync(s3.ledgerPath, Buffer.alloc(16, 0));
      const s3Nul = new EventSourcedStore(dir3, { snapshotIntervalEvents: 0 });
      assert.equal(s3Nul.getState().lastSeq, 2);
      assert.equal(s3Nul.getLoadStats().truncatedTrailingBytes, 16);
      assert.equal(fs.statSync(s3Nul.ledgerPath).size, sizeBefore3);

      // (b) Missing ONLY the final '\n' byte of event 3 -> truncated back to event 2 so next append never glues JSON lines
      s3Nul.dispatch({ type: "PostMessage", swarmId: "s-edge", actor: "human", body: "ev3" }, { nowMs: 3001 });
      const sizeWith3 = fs.statSync(s3Nul.ledgerPath).size;
      fs.truncateSync(s3Nul.ledgerPath, sizeWith3 - 1);
      const s3NoNl = new EventSourcedStore(dir3, { snapshotIntervalEvents: 0 });
      assert.equal(s3NoNl.getState().lastSeq, 2);
      assert.equal(fs.statSync(s3NoNl.ledgerPath).size, sizeBefore3);
      s3NoNl.dispatch({ type: "PostMessage", swarmId: "s-edge", actor: "human", body: "ev3-clean" }, { nowMs: 3002 });
      const s3NoNlReboot = new EventSourcedStore(dir3, { snapshotIntervalEvents: 0 });
      assert.equal(s3NoNlReboot.getState().lastSeq, 3);

      // (c) Crash on the very first line (no '\n' in file at all) -> truncates to 0 bytes cleanly
      const dirFirst = path.join(tmpRoot, "case-first-line");
      fs.mkdirSync(dirFirst, { recursive: true });
      const firstLineGarbage = '{"seq":1,"eventId":"ev-1","type":"SwarmCr';
      fs.writeFileSync(path.join(dirFirst, "ledger.jsonl"), firstLineGarbage, "utf8");
      const sFirst = new EventSourcedStore(dirFirst, { snapshotIntervalEvents: 0 });
      assert.equal(sFirst.getState().lastSeq, 0);
      assert.equal(sFirst.getLoadStats().replayedLedgerEvents, 0);
      assert.equal(sFirst.getLoadStats().truncatedTrailingBytes, Buffer.byteLength(firstLineGarbage, "utf8"));
      assert.equal(fs.statSync(sFirst.ledgerPath).size, 0);
      sFirst.dispatch(
        {
          type: "CreateSwarm",
          swarmId: "s-fresh",
          title: "Fresh",
          goal: "Boot after empty truncation",
          rootWorkspace: "/tmp/repo",
          coordinatorProfile: "prof-a",
        },
        { nowMs: 3100 },
      );
      assert.equal(sFirst.getState().lastSeq, 2);

      // 4. Mid-file & terminated corruption MUST throw and MUST NOT silently truncate or mask corruption
      const validLines = fs
        .readFileSync(s1.ledgerPath, "utf8")
        .split("\n")
        .filter((l) => l.trim().length > 0);
      assert.ok(validLines.length >= 3);

      // (a) Mid-file JSON syntax corruption between valid lines
      const dirMid = path.join(tmpRoot, "case-mid-corrupt");
      fs.mkdirSync(dirMid, { recursive: true });
      const midCorruptContent = `${validLines[0]}\n{"seq":2,"corrupt_json\n${validLines[2]}\n`;
      fs.writeFileSync(path.join(dirMid, "ledger.jsonl"), midCorruptContent, "utf8");
      assert.throws(
        () => new EventSourcedStore(dirMid, { snapshotIntervalEvents: 0 }),
        /Corrupted ledger\.jsonl at line 2/,
      );
      assert.equal(
        fs.readFileSync(path.join(dirMid, "ledger.jsonl"), "utf8"),
        midCorruptContent,
        "mid-file corruption must not mutate ledger.jsonl",
      );

      // (b) Terminated corrupt line at end (has '\n', not a partial write) -> must throw
      const dirTermCorrupt = path.join(tmpRoot, "case-term-corrupt");
      fs.mkdirSync(dirTermCorrupt, { recursive: true });
      const termCorruptContent = `${validLines[0]}\n{"seq":2,"corrupt_with_newline\n`;
      fs.writeFileSync(path.join(dirTermCorrupt, "ledger.jsonl"), termCorruptContent, "utf8");
      assert.throws(
        () => new EventSourcedStore(dirTermCorrupt, { snapshotIntervalEvents: 0 }),
        /Corrupted ledger\.jsonl at line 2/,
      );
      assert.equal(fs.readFileSync(path.join(dirTermCorrupt, "ledger.jsonl"), "utf8"), termCorruptContent);

      // (c) Valid JSON that is not a valid LedgerEvent mid-file -> must throw
      const dirBadShape = path.join(tmpRoot, "case-bad-shape");
      fs.mkdirSync(dirBadShape, { recursive: true });
      fs.writeFileSync(
        path.join(dirBadShape, "ledger.jsonl"),
        `${validLines[0]}\n{"not":"an_event"}\n${validLines[2]}\n`,
        "utf8",
      );
      assert.throws(
        () => new EventSourcedStore(dirBadShape, { snapshotIntervalEvents: 0 }),
        /Corrupted ledger\.jsonl at line 2: invalid LedgerEvent structure/,
      );

      // (d) Mid-file corruption combined with a trailing partial line -> must throw WITHOUT mutating the file
      const dirMidPlusPartial = path.join(tmpRoot, "case-mid-plus-partial");
      fs.mkdirSync(dirMidPlusPartial, { recursive: true });
      const midPlusPartialContent = `${validLines[0]}\n{"seq":2,"corrupt\n{"seq":3,"partial_eof`;
      fs.writeFileSync(path.join(dirMidPlusPartial, "ledger.jsonl"), midPlusPartialContent, "utf8");
      assert.throws(
        () => new EventSourcedStore(dirMidPlusPartial, { snapshotIntervalEvents: 0 }),
        /Corrupted ledger\.jsonl at line 2/,
      );
      assert.equal(
        fs.readFileSync(path.join(dirMidPlusPartial, "ledger.jsonl"), "utf8"),
        midPlusPartialContent,
        "must not ftruncate ledger.jsonl when an earlier complete line is corrupt",
      );

      // (e) Mid-tail corruption after snapshot.json -> must throw
      const dirSnapTailCorrupt = path.join(tmpRoot, "case-snap-tail-corrupt");
      fs.mkdirSync(dirSnapTailCorrupt, { recursive: true });
      fs.copyFileSync(s2.snapshotPath, path.join(dirSnapTailCorrupt, "snapshot.json"));
      const s2Lines = fs
        .readFileSync(s2.ledgerPath, "utf8")
        .split("\n")
        .filter((l) => l.trim().length > 0);
      fs.writeFileSync(
        path.join(dirSnapTailCorrupt, "ledger.jsonl"),
        `${s2Lines.slice(0, 4).join("\n")}\n{"seq":5,"broken_tail\n${s2Lines[4]}\n`,
        "utf8",
      );
      assert.throws(
        () => new EventSourcedStore(dirSnapTailCorrupt, { snapshotIntervalEvents: 100 }),
        /Corrupted ledger\.jsonl at line 5/,
      );

      // (f) Pre-snapshot mid-file corruption starting with valid {"seq":2, prefix + partial EOF -> MUST throw WITHOUT mutating ledger.jsonl
      const dirPreSnapCorrupt = path.join(tmpRoot, "case-pre-snap-corrupt");
      fs.mkdirSync(dirPreSnapCorrupt, { recursive: true });
      fs.copyFileSync(s2.snapshotPath, path.join(dirPreSnapCorrupt, "snapshot.json"));
      const preSnapCorruptContent = `${s2Lines[0]}\n{"seq":2,"corrupt_pre_snap\n${s2Lines[2]}\n${s2Lines[3]}\n{"seq":5,"partial_eof`;
      fs.writeFileSync(path.join(dirPreSnapCorrupt, "ledger.jsonl"), preSnapCorruptContent, "utf8");
      assert.throws(
        () => new EventSourcedStore(dirPreSnapCorrupt, { snapshotIntervalEvents: 100 }),
        /Corrupted ledger\.jsonl at line 2/,
      );
      assert.equal(
        fs.readFileSync(path.join(dirPreSnapCorrupt, "ledger.jsonl"), "utf8"),
        preSnapCorruptContent,
        "pre-snapshot mid-file corruption must throw without mutating or truncating ledger.jsonl",
      );

      // (g) snapshot.json ahead of an existing ledger.jsonl truncated to only a partial first line (0 complete lines) -> falls back & truncates cleanly
      const dirSnapEmptyTrunc = path.join(tmpRoot, "case-snap-empty-trunc");
      fs.mkdirSync(dirSnapEmptyTrunc, { recursive: true });
      fs.copyFileSync(s2.snapshotPath, path.join(dirSnapEmptyTrunc, "snapshot.json"));
      const onlyPartialFirst = '{"seq":1,"eventId":"ev-1","partial';
      fs.writeFileSync(path.join(dirSnapEmptyTrunc, "ledger.jsonl"), onlyPartialFirst, "utf8");
      const sSnapEmpty = new EventSourcedStore(dirSnapEmptyTrunc, { snapshotIntervalEvents: 100 });
      assert.equal(sSnapEmpty.getLoadStats().loadedFromSnapshot, false);
      assert.match(sSnapEmpty.getLoadStats().fallbackReason ?? "", /exceeds ledger max seq 0/);
      assert.equal(sSnapEmpty.getLoadStats().truncatedTrailingBytes, Buffer.byteLength(onlyPartialFirst, "utf8"));
      assert.equal(sSnapEmpty.getState().lastSeq, 0);
      assert.equal(fs.statSync(sSnapEmpty.ledgerPath).size, 0);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("enforces read-only OS sandbox when profile access is 'read' even in share/branch workspace mode", async () => {
    const tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "swarmloop-ro-sb-")));
    const repoDir = path.join(tmpRoot, "repo");
    const stateDir = path.join(tmpRoot, "state");
    fs.mkdirSync(stateDir, { recursive: true });
    initGitRepo(repoDir);

    try {
      const wt = provisionWorkspace({
        mode: "share",
        rootWorkspace: repoDir,
        stateDir,
        swarmId: "swm-ro",
        memberName: "auditor",
      });

      const roSandbox = resolveTurnSandboxConfig({
        swarmId: "swm-ro",
        turnId: "t-ro",
        memberName: "auditor",
        role: "worker",
        profile: {
          id: "dsh-readonly",
          driver: "dsh",
          description: "readonly dsh",
          program: "dsh",
          config: { access: "read" },
        },
        cwd: wt.workspacePath,
        rootWorkspace: repoDir,
        workspaceMode: "share",
        branchName: wt.branchName,
        sandboxMode: "strict",
        stateDir,
        prompt: "audit",
        contextFile: path.join(stateDir, "ctx.json"),
        apiUrl: "http://127.0.0.1:1",
        turnToken: "tok",
        sessionRef: null,
      });
      assert.ok(roSandbox);
      assert.equal(roSandbox.readOnly, true);

      const editSandbox = resolveTurnSandboxConfig({
        swarmId: "swm-ro",
        turnId: "t-ed",
        memberName: "coder",
        role: "worker",
        profile: {
          id: "dsh",
          driver: "dsh",
          description: "edit dsh",
          program: "dsh",
          config: { access: "edit" },
        },
        cwd: wt.workspacePath,
        rootWorkspace: repoDir,
        workspaceMode: "share",
        branchName: wt.branchName,
        sandboxMode: "strict",
        stateDir,
        prompt: "edit",
        contextFile: path.join(stateDir, "ctx.json"),
        apiUrl: "http://127.0.0.1:1",
        turnToken: "tok",
        sessionRef: null,
      });
      assert.ok(editSandbox);
      assert.equal(editSandbox.readOnly, undefined);

      // Seatbelt & bwrap rules must deny/ro-bind BOTH rootWorkspace and workspacePath when readOnly=true
      const sbProfile = buildMacosSeatbeltProfile(roSandbox);
      assert.match(sbProfile, new RegExp(`\\(deny file-write\\* \\(subpath "${repoDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"\\)\\)`));
      assert.match(sbProfile, new RegExp(`\\(deny file-write\\* \\(subpath "${wt.workspacePath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"\\)\\)`));
      assert.doesNotMatch(sbProfile, new RegExp(`\\(allow file-write\\* \\(subpath "${wt.workspacePath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"\\)\\)`));

      const bwrapArgs = buildLinuxBwrapArgs(roSandbox, "/bin/echo", ["ok"]);
      const roIdx = bwrapArgs.indexOf("--ro-bind");
      assert.ok(roIdx >= 0);
      assert.equal(bwrapArgs.includes("--bind"), false, "readOnly share sandbox must not rw-bind worktree or .git");
      assert.ok(
        bwrapArgs.some((arg, i) => arg === "--ro-bind" && bwrapArgs[i + 1] === wt.workspacePath),
        "readOnly share sandbox must --ro-bind workspacePath",
      );

      // On macOS / Linux with real OS sandbox, verify sandbox blocks writes to BOTH rootWorkspace AND share workspacePath
      if (canRunRealOsSandbox) {
        const res = await spawnProcess({
          program: process.execPath,
          args: [
            "-e",
            `
              const fs = require("node:fs");
              const path = require("node:path");
              const results = {};
              for (const [k, dir] of [["root", process.env.RO_ROOT], ["ws", process.env.RO_WS]]) {
                try {
                  fs.writeFileSync(path.join(dir, "should-fail.txt"), "nope");
                  results[k] = "ALLOWED";
                } catch (e) {
                  results[k] = e.code || "ERR";
                }
              }
              console.log(JSON.stringify(results));
            `,
          ],
          cwd: wt.workspacePath,
          env: { ...process.env, RO_ROOT: repoDir, RO_WS: wt.workspacePath },
          sandbox: roSandbox,
        });
        assert.equal(res.code, 0, `sandboxed readonly check failed: ${res.stderr}`);
        const parsed = JSON.parse(res.stdout.trim()) as { root: string; ws: string };
        assert.match(parsed.root, /^(EPERM|EROFS)$/);
        assert.match(parsed.ws, /^(EPERM|EROFS)$/);
        assert.equal(fs.existsSync(path.join(repoDir, "should-fail.txt")), false);
        assert.equal(fs.existsSync(path.join(wt.workspacePath, "should-fail.txt")), false);
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
