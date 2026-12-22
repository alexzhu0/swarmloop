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
});
