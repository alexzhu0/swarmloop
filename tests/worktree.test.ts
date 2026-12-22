import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  inspectWorkspaceLanding,
  provisionWorkspace,
  teardownWorkspace,
  teardownWorkspaceAsync,
  WorkspaceError,
} from "../workspace/git-worktree.ts";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

describe("Git Worktree Workspace Isolation & Safe Landing", () => {
  it("provisions parallel share worktrees and branch clone, blocks unsafe kill, and cleanly merges branches", () => {
    const tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "swarmloop-wt-")));
    const repoDir = path.join(tmpRoot, "repo");
    const stateDir = path.join(tmpRoot, "state");
    fs.mkdirSync(repoDir, { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true });

    try {
      git(repoDir, ["init", "-b", "main"]);
      git(repoDir, ["config", "user.name", "Test User"]);
      git(repoDir, ["config", "user.email", "test@example.com"]);
      git(repoDir, ["config", "commit.gpgsign", "false"]);
      fs.writeFileSync(path.join(repoDir, "README.md"), "# Repo\n", "utf8");
      git(repoDir, ["add", "README.md"]);
      git(repoDir, ["commit", "-m", "init"]);

      // Provision two parallel share worktrees and one branch clone
      const wt1 = provisionWorkspace({
        stateDir,
        rootWorkspace: repoDir,
        swarmId: "swm-1",
        memberName: "coder-1",
        mode: "share",
      });
      const wt2 = provisionWorkspace({
        stateDir,
        rootWorkspace: repoDir,
        swarmId: "swm-1",
        memberName: "coder-2",
        mode: "share",
      });
      const br1 = provisionWorkspace({
        stateDir,
        rootWorkspace: repoDir,
        swarmId: "swm-1",
        memberName: "exp-1",
        mode: "branch",
      });

      assert.equal(wt1.branchName, "swarm/swm-1/coder-1");
      assert.equal(wt2.branchName, "swarm/swm-1/coder-2");
      assert.equal(br1.branchName, "swarm/swm-1/exp-1");
      assert.ok(fs.existsSync(wt1.workspacePath));
      assert.ok(fs.existsSync(wt2.workspacePath));
      assert.ok(fs.existsSync(br1.workspacePath));

      // Parallel commits in both worktrees
      fs.writeFileSync(path.join(wt1.workspacePath, "api.ts"), "export const api = 1;\n", "utf8");
      git(wt1.workspacePath, ["add", "api.ts"]);
      git(wt1.workspacePath, ["commit", "-m", "feat: add api.ts"]);

      fs.writeFileSync(path.join(wt2.workspacePath, "cli.ts"), "export const cli = 2;\n", "utf8");
      git(wt2.workspacePath, ["add", "cli.ts"]);
      git(wt2.workspacePath, ["commit", "-m", "feat: add cli.ts"]);

      // Uncommitted dirty file in branch clone
      fs.writeFileSync(path.join(br1.workspacePath, "scratch.txt"), "wip\n", "utf8");

      const st1 = inspectWorkspaceLanding({
        rootWorkspace: repoDir,
        workspacePath: wt1.workspacePath,
        branchName: wt1.branchName,
        mode: "share",
      });
      assert.equal(st1.clean, false);
      assert.equal(st1.unmergedCommits.length, 1);

      // Unsafe kill without merge/discard MUST throw UNLANDED_WORK
      assert.throws(
        () =>
          teardownWorkspace({
            rootWorkspace: repoDir,
            workspacePath: wt1.workspacePath,
            branchName: wt1.branchName,
            mode: "share",
            memberName: "coder-1",
          }),
        (err: unknown) => err instanceof WorkspaceError && err.code === "UNLANDED_WORK",
      );

      // Dirty branch clone without discard MUST throw UNLANDED_WORK
      assert.throws(
        () =>
          teardownWorkspace({
            rootWorkspace: repoDir,
            workspacePath: br1.workspacePath,
            branchName: br1.branchName,
            mode: "branch",
            memberName: "exp-1",
          }),
        (err: unknown) => err instanceof WorkspaceError && err.code === "UNLANDED_WORK",
      );

      // Cleanly merge both share worktrees into main
      const m1 = teardownWorkspace({
        rootWorkspace: repoDir,
        workspacePath: wt1.workspacePath,
        branchName: wt1.branchName,
        mode: "share",
        merge: true,
        memberName: "coder-1",
      });
      const m2 = teardownWorkspace({
        rootWorkspace: repoDir,
        workspacePath: wt2.workspacePath,
        branchName: wt2.branchName,
        mode: "share",
        merge: true,
        memberName: "coder-2",
      });
      assert.equal(m1.merged, true);
      assert.equal(m1.commitsMerged, 1);
      assert.equal(m2.merged, true);
      assert.equal(m2.commitsMerged, 1);

      // Discard exp-1 cleanly
      teardownWorkspace({
        rootWorkspace: repoDir,
        workspacePath: br1.workspacePath,
        branchName: br1.branchName,
        mode: "branch",
        discard: true,
        memberName: "exp-1",
      });

      assert.equal(fs.existsSync(path.join(repoDir, "api.ts")), true);
      assert.equal(fs.existsSync(path.join(repoDir, "cli.ts")), true);
      assert.equal(fs.existsSync(wt1.workspacePath), false);
      assert.equal(fs.existsSync(wt2.workspacePath), false);
      assert.equal(fs.existsSync(br1.workspacePath), false);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("serializes 3 concurrent share worktree merges via Promise.all, aborts conflicts cleanly, rebases onto main, and passes final verifyCommand", async () => {
    const tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "swarmloop-wt-concurrent-")));
    const repoDir = path.join(tmpRoot, "repo");
    const stateDir = path.join(tmpRoot, "state");
    const lockProbeFile = path.join(tmpRoot, "verify-mutex.lock");
    const timelineFile = path.join(tmpRoot, "verify-timeline.jsonl");
    const verifyScript = path.join(tmpRoot, "verify-probe.mjs");
    fs.mkdirSync(repoDir, { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true });

    try {
      git(repoDir, ["init", "-b", "main"]);
      git(repoDir, ["config", "user.name", "Test User"]);
      git(repoDir, ["config", "user.email", "test@example.com"]);
      git(repoDir, ["config", "commit.gpgsign", "false"]);
      fs.writeFileSync(
        path.join(repoDir, "shared.ts"),
        "export const header = 'base';\nexport const value = 'initial';\n",
        "utf8",
      );
      git(repoDir, ["add", "shared.ts"]);
      git(repoDir, ["commit", "-m", "init"]);

      // Provision 3 concurrent share worktrees from the same base commit
      const wt1 = provisionWorkspace({
        stateDir,
        rootWorkspace: repoDir,
        swarmId: "swm-conc",
        memberName: "coder-1",
        mode: "share",
      });
      const wt2 = provisionWorkspace({
        stateDir,
        rootWorkspace: repoDir,
        swarmId: "swm-conc",
        memberName: "coder-2",
        mode: "share",
      });
      const wt3 = provisionWorkspace({
        stateDir,
        rootWorkspace: repoDir,
        swarmId: "swm-conc",
        memberName: "coder-3",
        mode: "share",
      });

      // coder-1 edits shared.ts + adds worker1.ts
      fs.writeFileSync(
        path.join(wt1.workspacePath, "shared.ts"),
        "export const header = 'base';\nexport const value = 'from-coder-1';\n",
        "utf8",
      );
      fs.writeFileSync(path.join(wt1.workspacePath, "worker1.ts"), "export const w1 = 1;\n", "utf8");
      git(wt1.workspacePath, ["add", "shared.ts", "worker1.ts"]);
      git(wt1.workspacePath, ["commit", "-m", "feat: coder-1 changes"]);

      // coder-2 makes a conflicting edit to shared.ts + adds worker2.ts
      fs.writeFileSync(
        path.join(wt2.workspacePath, "shared.ts"),
        "export const header = 'base';\nexport const value = 'from-coder-2';\n",
        "utf8",
      );
      fs.writeFileSync(path.join(wt2.workspacePath, "worker2.ts"), "export const w2 = 2;\n", "utf8");
      git(wt2.workspacePath, ["add", "shared.ts", "worker2.ts"]);
      git(wt2.workspacePath, ["commit", "-m", "feat: coder-2 conflicting changes"]);

      // coder-3 adds disjoint worker3.ts (no conflict)
      fs.writeFileSync(path.join(wt3.workspacePath, "worker3.ts"), "export const w3 = 3;\n", "utf8");
      git(wt3.workspacePath, ["add", "worker3.ts"]);
      git(wt3.workspacePath, ["commit", "-m", "feat: coder-3 disjoint change"]);

      // Verify script proves strict mutual exclusion (no overlapping verifyCommand runs on rootWorkspace)
      fs.writeFileSync(
        verifyScript,
        `
          import fs from "node:fs";
          const member = process.argv[2];
          const lockFile = ${JSON.stringify(lockProbeFile)};
          const timeline = ${JSON.stringify(timelineFile)};
          let fd;
          try {
            fd = fs.openSync(lockFile, "wx");
          } catch (err) {
            console.error("CONCURRENT_VERIFY_OVERLAP:" + member + ":" + err.code);
            process.exit(99);
          }
          const startedAt = Date.now();
          await new Promise((r) => setTimeout(r, 75));
          const endedAt = Date.now();
          fs.appendFileSync(timeline, JSON.stringify({ member, startedAt, endedAt }) + "\\n");
          fs.closeSync(fd);
          fs.unlinkSync(lockFile);
        `,
        "utf8",
      );

      type MergeOutcome =
        | { memberName: string; ok: true; res: { merged: boolean; commitsMerged: number; verified?: boolean } }
        | { memberName: string; ok: false; err: unknown };

      const launchMerge = (wt: typeof wt1, memberName: string): Promise<MergeOutcome> =>
        teardownWorkspaceAsync({
          rootWorkspace: repoDir,
          workspacePath: wt.workspacePath,
          branchName: wt.branchName,
          mode: "share",
          merge: true,
          memberName,
          verifyCommand: `"${process.execPath}" "${verifyScript}" "${memberName}"`,
        })
          .then((res): MergeOutcome => ({ memberName, ok: true, res }))
          .catch((err): MergeOutcome => ({ memberName, ok: false, err }));

      // Launch all 3 merges concurrently via Promise.all
      const outcomes = await Promise.all([
        launchMerge(wt1, "coder-1"),
        launchMerge(wt2, "coder-2"),
        launchMerge(wt3, "coder-3"),
      ]);

      const o1 = outcomes.find((o) => o.memberName === "coder-1")!;
      const o2 = outcomes.find((o) => o.memberName === "coder-2")!;
      const o3 = outcomes.find((o) => o.memberName === "coder-3")!;

      assert.equal(o1.ok, true, `expected coder-1 merge to succeed: ${o1.ok ? "" : String(o1.err)}`);
      assert.equal(o3.ok, true, `expected coder-3 merge to succeed: ${o3.ok ? "" : String(o3.err)}`);
      if (o1.ok) {
        assert.equal(o1.res.merged, true);
        assert.equal(o1.res.commitsMerged, 1);
        assert.equal(o1.res.verified, true);
      }
      if (o3.ok) {
        assert.equal(o3.res.merged, true);
        assert.equal(o3.res.commitsMerged, 1);
        assert.equal(o3.res.verified, true);
      }

      // Conflicting branch (coder-2) must fail with MERGE_CONFLICT and cleanly abort
      assert.equal(o2.ok, false, "expected coder-2 merge to fail with MERGE_CONFLICT");
      if (!o2.ok) {
        assert.ok(o2.err instanceof WorkspaceError);
        assert.equal(o2.err.code, "MERGE_CONFLICT");
        const conflicted = (o2.err.details?.conflictedFiles as string[] | undefined) ?? [];
        assert.ok(conflicted.includes("shared.ts"), `expected shared.ts in conflictedFiles, got ${conflicted.join(",")}`);
      }

      // Per-root mutex serialization proof: zero overlap between coder-1 and coder-3 verify runs
      const timelineEntries = fs
        .readFileSync(timelineFile, "utf8")
        .trim()
        .split(/\r?\n/)
        .map((line) => JSON.parse(line) as { member: string; startedAt: number; endedAt: number });
      assert.equal(timelineEntries.length, 2);
      assert.equal(timelineEntries[0].member, "coder-1");
      assert.equal(timelineEntries[1].member, "coder-3");
      assert.ok(
        timelineEntries[1].startedAt >= timelineEntries[0].endedAt,
        `Expected serialized verifyCommand execution, got overlap: ${JSON.stringify(timelineEntries)}`,
      );

      // rootWorkspace must remain 100% clean (no MERGE_HEAD, no dirty files)
      assert.equal(git(repoDir, ["status", "--porcelain"]), "");
      assert.equal(fs.existsSync(path.join(repoDir, ".git", "MERGE_HEAD")), false);
      assert.equal(fs.existsSync(path.join(repoDir, "worker1.ts")), true);
      assert.equal(fs.existsSync(path.join(repoDir, "worker3.ts")), true);
      assert.equal(fs.existsSync(path.join(repoDir, "worker2.ts")), false);

      // coder-1 & coder-3 worktrees cleaned up; coder-2 worktree preserved intact for rebase
      assert.equal(fs.existsSync(wt1.workspacePath), false);
      assert.equal(fs.existsSync(wt3.workspacePath), false);
      assert.equal(fs.existsSync(wt2.workspacePath), true);

      // Rebase conflicting coder-2 branch onto updated main and resolve shared.ts
      let rebaseConflicted = false;
      try {
        git(wt2.workspacePath, ["rebase", "main"]);
      } catch {
        rebaseConflicted = true;
      }
      assert.equal(rebaseConflicted, true, "expected git rebase main to hit conflict on shared.ts");

      fs.writeFileSync(
        path.join(wt2.workspacePath, "shared.ts"),
        "export const header = 'base';\nexport const value = 'from-coder-1+coder-2';\n",
        "utf8",
      );
      git(wt2.workspacePath, ["add", "shared.ts"]);
      execFileSync("git", ["-c", "core.editor=true", "rebase", "--continue"], {
        cwd: wt2.workspacePath,
        encoding: "utf8",
        env: { ...process.env, GIT_EDITOR: "true" },
      });
      assert.equal(git(wt2.workspacePath, ["status", "--porcelain"]), "");

      // Final clean merge of rebased coder-2 with full integration verifyCommand
      const finalVerifyCmd = [
        `"${process.execPath}"`,
        "-e",
        JSON.stringify(
          `const fs = require("node:fs");` +
            `for (const f of ["worker1.ts", "worker2.ts", "worker3.ts"]) { if (!fs.existsSync(f)) process.exit(2); }` +
            `const shared = fs.readFileSync("shared.ts", "utf8");` +
            `if (!shared.includes("from-coder-1+coder-2")) process.exit(3);`,
        ),
      ].join(" ");

      const finalMerge = await teardownWorkspaceAsync({
        rootWorkspace: repoDir,
        workspacePath: wt2.workspacePath,
        branchName: wt2.branchName,
        mode: "share",
        merge: true,
        memberName: "coder-2",
        verifyCommand: finalVerifyCmd,
      });

      assert.equal(finalMerge.merged, true);
      assert.equal(finalMerge.commitsMerged, 1);
      assert.equal(finalMerge.verified, true);
      assert.equal(fs.existsSync(wt2.workspacePath), false);
      assert.equal(git(repoDir, ["status", "--porcelain"]), "");
      assert.equal(fs.existsSync(path.join(repoDir, "worker1.ts")), true);
      assert.equal(fs.existsSync(path.join(repoDir, "worker2.ts")), true);
      assert.equal(fs.existsSync(path.join(repoDir, "worker3.ts")), true);
      assert.match(fs.readFileSync(path.join(repoDir, "shared.ts"), "utf8"), /from-coder-1\+coder-2/);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
