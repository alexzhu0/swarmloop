import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { WorkspaceMode } from "../kernel/types.ts";

export class WorkspaceError extends Error {
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = "WorkspaceError";
    this.code = code;
    this.details = details;
  }
}

export interface ProvisionWorkspaceInput {
  stateDir: string;
  rootWorkspace: string;
  parentWorkspace?: string;
  swarmId: string;
  memberName: string;
  mode: WorkspaceMode;
}

export interface ProvisionedWorkspace {
  workspaceMode: WorkspaceMode;
  workspacePath: string;
  branchName?: string;
}

export interface WorkspaceLandingStatus {
  clean: boolean;
  modifiedFiles: string[];
  unmergedCommits: string[];
  diffStat: string;
  diffPreview: string;
}

export interface WorkspaceChangedFiles {
  committedFiles: string[];
  dirtyFiles: string[];
  allChangedFiles: string[];
}

function parsePorcelainFilePath(line: string): string {
  // Porcelain v1 lines are "XY path" or "XY old -> new"
  const rawPath = line.length > 3 ? line.slice(3).trim() : line.trim();
  const arrowIdx = rawPath.indexOf(" -> ");
  const target = arrowIdx !== -1 ? rawPath.slice(arrowIdx + 4).trim() : rawPath;
  if (target.startsWith('"') && target.endsWith('"') && target.length >= 2) {
    return target.slice(1, -1);
  }
  return target;
}

export function getWorkspaceChangedFiles(params: {
  rootWorkspace: string;
  workspacePath: string;
  branchName?: string;
  mode: WorkspaceMode;
}): WorkspaceChangedFiles {
  if (!fs.existsSync(params.workspacePath)) {
    return { committedFiles: [], dirtyFiles: [], allChangedFiles: [] };
  }
  const wsReal = resolveRealPath(params.workspacePath);
  if (!isGitRepoWithCommit(wsReal)) {
    return { committedFiles: [], dirtyFiles: [], allChangedFiles: [] };
  }

  let dirtyFiles: string[] = [];
  try {
    const statusOut = runGit(wsReal, ["status", "--porcelain"]);
    dirtyFiles = statusOut
      ? statusOut
          .split(/\r?\n/)
          .filter((line) => line.trim().length > 0)
          .map(parsePorcelainFilePath)
          .filter(Boolean)
      : [];
  } catch {
    dirtyFiles = [];
  }

  let committedFiles: string[] = [];
  try {
    if (params.mode === "share" && params.branchName) {
      const rootReal = resolveRealPath(params.rootWorkspace);
      const out = runGit(rootReal, ["diff", "--name-only", `HEAD...${params.branchName}`]);
      committedFiles = out ? out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean) : [];
    } else if (params.mode === "branch") {
      const out = runGit(wsReal, ["diff", "--name-only", "origin/HEAD...HEAD"]);
      committedFiles = out ? out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean) : [];
    }
  } catch {
    committedFiles = [];
  }

  const allSet = new Set<string>([...committedFiles, ...dirtyFiles]);
  return {
    committedFiles: Array.from(new Set(committedFiles)).sort(),
    dirtyFiles: Array.from(new Set(dirtyFiles)).sort(),
    allChangedFiles: Array.from(allSet).sort(),
  };
}

function runGit(cwd: string, args: string[]): string {
  try {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trimEnd();
  } catch (err) {
    const e = err as { stderr?: Buffer | string; stdout?: Buffer | string; message?: string };
    const stderr = typeof e.stderr === "string" ? e.stderr : e.stderr?.toString("utf8") ?? "";
    const detail = stderr.trim() || e.message || "git command failed";
    throw new WorkspaceError("GIT_ERROR", `git ${args.join(" ")} failed in ${cwd}: ${detail}`);
  }
}

export function resolveRealPath(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  return fs.existsSync(resolved) ? fs.realpathSync(resolved) : resolved;
}

export function isGitRepoWithCommit(dir: string): boolean {
  try {
    runGit(dir, ["rev-parse", "--verify", "HEAD"]);
    return true;
  } catch {
    return false;
  }
}

export function getWorkspaceGitSummary(workspacePath: string): {
  statusShort: string;
  diffStat: string;
  branch: string;
} {
  if (!fs.existsSync(workspacePath)) {
    return { statusShort: "", diffStat: "", branch: "" };
  }
  try {
    const branch = runGit(workspacePath, ["rev-parse", "--abbrev-ref", "HEAD"]);
    const statusShort = runGit(workspacePath, ["status", "--short"]);
    const diffStat = runGit(workspacePath, ["diff", "--stat"]);
    return { branch, statusShort, diffStat };
  } catch {
    return { statusShort: "", diffStat: "", branch: "" };
  }
}

export function provisionWorkspace(input: ProvisionWorkspaceInput): ProvisionedWorkspace {
  const rootReal = resolveRealPath(input.rootWorkspace);
  const parentReal = input.parentWorkspace ? resolveRealPath(input.parentWorkspace) : rootReal;

  if (input.mode === "inherit") {
    return {
      workspaceMode: "inherit",
      workspacePath: parentReal,
    };
  }

  if (!isGitRepoWithCommit(parentReal)) {
    throw new WorkspaceError(
      "WORKSPACE_NO_COMMITS",
      `Workspace '${parentReal}' must be a git repository with at least one commit to use workspace:"${input.mode}".`,
    );
  }

  const branchName = `swarm/${input.swarmId}/${input.memberName}`;
  const workspaceDir = path.join(
    resolveRealPath(input.stateDir),
    "workspaces",
    input.swarmId,
    input.memberName,
  );
  fs.mkdirSync(path.dirname(workspaceDir), { recursive: true });

  if (fs.existsSync(workspaceDir)) {
    try {
      runGit(rootReal, ["worktree", "remove", "--force", workspaceDir]);
    } catch {
      fs.rmSync(workspaceDir, { recursive: true, force: true });
    }
  }

  if (input.mode === "share") {
    const baseHead = runGit(parentReal, ["rev-parse", "HEAD"]);
    runGit(rootReal, ["worktree", "add", "-B", branchName, workspaceDir, baseHead]);
    return {
      workspaceMode: "share",
      workspacePath: resolveRealPath(workspaceDir),
      branchName,
    };
  }

  runGit(rootReal, ["clone", "--shared", parentReal, workspaceDir]);
  runGit(workspaceDir, ["checkout", "-B", branchName]);
  return {
    workspaceMode: "branch",
    workspacePath: resolveRealPath(workspaceDir),
    branchName,
  };
}

export function inspectWorkspaceLanding(params: {
  rootWorkspace: string;
  workspacePath: string;
  branchName?: string;
  mode: WorkspaceMode;
}): WorkspaceLandingStatus {
  if (params.mode === "inherit" || !fs.existsSync(params.workspacePath)) {
    return {
      clean: true,
      modifiedFiles: [],
      unmergedCommits: [],
      diffStat: "",
      diffPreview: "",
    };
  }

  const rootReal = resolveRealPath(params.rootWorkspace);
  const wsReal = resolveRealPath(params.workspacePath);
  const statusOut = runGit(wsReal, ["status", "--porcelain"]);
  const modifiedFiles = statusOut
    ? statusOut
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
    : [];

  let unmergedCommits: string[] = [];
  let diffStat = "";
  let diffPreview = "";

  if (params.mode === "share" && params.branchName) {
    const revOut = runGit(rootReal, ["rev-list", "--oneline", `HEAD..${params.branchName}`]);
    unmergedCommits = revOut ? revOut.split(/\r?\n/).filter(Boolean) : [];
    diffStat = runGit(rootReal, ["diff", "--stat", `HEAD...${params.branchName}`]);
    diffPreview = runGit(rootReal, ["diff", `HEAD...${params.branchName}`]).slice(0, 8000);
  } else if (params.mode === "branch") {
    const revOut = runGit(wsReal, ["rev-list", "--oneline", "origin/HEAD..HEAD"]);
    unmergedCommits = revOut ? revOut.split(/\r?\n/).filter(Boolean) : [];
    diffStat = runGit(wsReal, ["diff", "--stat", "origin/HEAD...HEAD"]);
    diffPreview = runGit(wsReal, ["diff", "origin/HEAD...HEAD"]).slice(0, 8000);
  }

  return {
    clean: modifiedFiles.length === 0 && unmergedCommits.length === 0,
    modifiedFiles,
    unmergedCommits,
    diffStat,
    diffPreview,
  };
}

export function teardownWorkspace(params: {
  rootWorkspace: string;
  workspacePath: string;
  branchName?: string;
  mode: WorkspaceMode;
  merge?: boolean;
  discard?: boolean;
  memberName: string;
  verifyCommand?: string;
  verifyTimeoutMs?: number;
}): { merged: boolean; commitsMerged: number; verified?: boolean } {
  if (params.mode === "inherit") {
    return { merged: false, commitsMerged: 0 };
  }
  if (!fs.existsSync(params.workspacePath)) {
    return { merged: false, commitsMerged: 0 };
  }

  const rootReal = resolveRealPath(params.rootWorkspace);
  const wsReal = resolveRealPath(params.workspacePath);
  const status = inspectWorkspaceLanding(params);

  if (params.merge) {
    if (status.modifiedFiles.length > 0) {
      throw new WorkspaceError(
        "WORKSPACE_DIRTY",
        `Cannot merge worker '${params.memberName}': uncommitted files remain (${status.modifiedFiles.join(", ")}). Commit or discard them first.`,
        { modifiedFiles: status.modifiedFiles, memberName: params.memberName },
      );
    }
    const rootStatus = runGit(rootReal, ["status", "--porcelain"]);
    if (rootStatus.length > 0) {
      throw new WorkspaceError(
        "ROOT_WORKSPACE_DIRTY",
        `Cannot merge into root workspace '${rootReal}' because it has uncommitted changes.`,
      );
    }
    const verifyCommand = params.verifyCommand?.trim() || undefined;
    if (status.unmergedCommits.length > 0 && params.branchName) {
      const prevHead = runGit(rootReal, ["rev-parse", "HEAD"]);
      if (params.mode === "branch") {
        runGit(rootReal, ["fetch", wsReal, `${params.branchName}:${params.branchName}`]);
      }

      try {
        runGit(rootReal, [
          "merge",
          "--no-ff",
          "-m",
          `Merge swarm worker ${params.memberName} (${params.branchName})`,
          params.branchName,
        ]);
      } catch (mergeErr) {
        let conflictedFiles: string[] = [];
        try {
          const uOut = runGit(rootReal, ["diff", "--name-only", "--diff-filter=U"]);
          conflictedFiles = uOut ? uOut.split(/\r?\n/).map((s) => s.trim()).filter(Boolean) : [];
        } catch {
          conflictedFiles = [];
        }
        try {
          runGit(rootReal, ["merge", "--abort"]);
        } catch {
          try {
            runGit(rootReal, ["reset", "--hard", prevHead]);
          } catch {
            // best effort
          }
        }
        if (params.mode === "branch") {
          try {
            runGit(rootReal, ["branch", "-D", params.branchName]);
          } catch {
            // ignore
          }
        }
        const conflictSummary =
          conflictedFiles.length > 0
            ? conflictedFiles.join(", ")
            : mergeErr instanceof Error
              ? mergeErr.message
              : String(mergeErr);
        throw new WorkspaceError(
          "MERGE_CONFLICT",
          `Merge conflict landing '${params.memberName}' (${params.branchName}) into root workspace: ${conflictSummary}. Root workspace was cleanly aborted.`,
          {
            conflictedFiles,
            branchName: params.branchName,
            memberName: params.memberName,
            prevHead,
          },
        );
      }

      if (verifyCommand) {
        const timeout = params.verifyTimeoutMs ?? 120_000;
        const shellCmd = process.platform === "win32" ? "cmd.exe" : "/bin/sh";
        const shellArgs = process.platform === "win32" ? ["/c", verifyCommand] : ["-c", verifyCommand];
        const check = spawnSync(shellCmd, shellArgs, {
          cwd: rootReal,
          encoding: "utf8",
          timeout,
          stdio: ["ignore", "pipe", "pipe"],
        });
        if (check.error || check.status !== 0) {
          try {
            runGit(rootReal, ["reset", "--hard", prevHead]);
          } catch {
            // best effort rollback
          }
          if (params.mode === "branch") {
            try {
              runGit(rootReal, ["branch", "-D", params.branchName]);
            } catch {
              // ignore
            }
          }
          const combined = [check.stdout ?? "", check.stderr ?? "", check.error?.message ?? ""]
            .filter(Boolean)
            .join("\n")
            .trim();
          const tail = combined.length > 800 ? combined.slice(combined.length - 800) : combined;
          throw new WorkspaceError(
            "MERGE_VERIFY_FAILED",
            `Integration check '${verifyCommand}' failed after merging '${params.memberName}' (exit=${String(check.status)}). Root workspace rolled back to ${prevHead.slice(0, 8)}.`,
            {
              verifyCommand,
              exitCode: check.status,
              signal: check.signal,
              output: tail,
              prevHead,
              branchName: params.branchName,
              memberName: params.memberName,
            },
          );
        }
      }
    }
    cleanupWorkspaceFiles(rootReal, wsReal, params.mode, params.branchName);
    return {
      merged: true,
      commitsMerged: status.unmergedCommits.length,
      verified: Boolean(verifyCommand),
    };
  }

  if (!params.discard && !status.clean) {
    throw new WorkspaceError(
      "UNLANDED_WORK",
      `Worker '${params.memberName}' has unlanded work (${status.unmergedCommits.length} unmerged commits, ${status.modifiedFiles.length} dirty files). Pass merge:true to land commits or discard:true to force delete.`,
    );
  }

  cleanupWorkspaceFiles(rootReal, wsReal, params.mode, params.branchName);
  return { merged: false, commitsMerged: 0 };
}

function cleanupWorkspaceFiles(
  rootReal: string,
  wsReal: string,
  mode: WorkspaceMode,
  branchName?: string,
): void {
  if (mode === "share") {
    try {
      runGit(rootReal, ["worktree", "remove", "--force", wsReal]);
    } catch {
      fs.rmSync(wsReal, { recursive: true, force: true });
      try {
        runGit(rootReal, ["worktree", "prune"]);
      } catch {
        // ignore prune failure
      }
    }
    if (branchName) {
      try {
        runGit(rootReal, ["branch", "-D", branchName]);
      } catch {
        // branch may not exist
      }
    }
    return;
  }

  if (mode === "branch") {
    fs.rmSync(wsReal, { recursive: true, force: true });
    if (branchName) {
      try {
        runGit(rootReal, ["branch", "-D", branchName]);
      } catch {
        // branch may not have been fetched
      }
    }
  }
}
