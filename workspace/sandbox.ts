import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { WorkspaceMode } from "../kernel/types.ts";
import { resolveRealPath } from "./git-worktree.ts";

export const SandboxModes = {
  Off: "off",
  Auto: "auto",
  Strict: "strict",
} as const;
export type SandboxMode = (typeof SandboxModes)[keyof typeof SandboxModes];

export type SandboxBackend = "none" | "macos-seatbelt" | "linux-bwrap";

export class SandboxUnavailableError extends Error {
  readonly code = "SANDBOX_UNAVAILABLE";

  constructor(message: string) {
    super(message);
    this.name = "SandboxUnavailableError";
  }
}

export interface SandboxLaunchConfig {
  mode: SandboxMode;
  workspaceMode: WorkspaceMode;
  rootWorkspace: string;
  workspacePath: string;
  stateDir?: string;
  branchName?: string;
  readOnly?: boolean;
  platform?: NodeJS.Platform;
  pathEnv?: string;
  binaryOverride?: string | null;
}

export interface SandboxWrappedCommand {
  program: string;
  args: string[];
  sandboxApplied: boolean;
  backend: SandboxBackend;
  profile?: string;
  reason?: string;
}

export function parseSandboxMode(raw: unknown, fallback: SandboxMode = "auto"): SandboxMode {
  if (raw === undefined || raw === null || raw === "") {
    return fallback;
  }
  if (raw === "off" || raw === "auto" || raw === "strict") {
    return raw;
  }
  throw new Error(`Invalid sandbox mode '${String(raw)}': expected "off", "auto", or "strict".`);
}

function isExecutableFile(filePath: string): boolean {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function findBinary(binaryName: string, pathEnv: string, absoluteFallbacks: string[]): string | undefined {
  for (const dir of pathEnv.split(path.delimiter).filter(Boolean)) {
    const candidate = path.join(dir, binaryName);
    if (isExecutableFile(candidate)) {
      return candidate;
    }
  }
  for (const fallback of absoluteFallbacks) {
    if (isExecutableFile(fallback)) {
      return fallback;
    }
  }
  return undefined;
}

export interface SandboxProbeResult {
  available: boolean;
  platform: NodeJS.Platform;
  backend: SandboxBackend;
  binaryPath: string | null;
  smokeTestPassed: boolean;
  detail: string;
}

const linuxBwrapSmokeCache = new Map<string, { passed: boolean; detail: string }>();

function runLinuxBwrapSmokeCheck(
  binaryPath: string,
  bypassCache = false,
): { passed: boolean; detail: string } {
  if (!bypassCache) {
    const cached = linuxBwrapSmokeCache.get(binaryPath);
    if (cached) return cached;
  }

  const trueBin = fs.existsSync("/bin/true") ? "/bin/true" : "/usr/bin/true";
  let result: { passed: boolean; detail: string };
  try {
    const smoke = spawnSync(binaryPath, ["--ro-bind", "/", "/", "--", trueBin], {
      encoding: "utf8",
      timeout: 5_000,
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (smoke.status === 0) {
      result = {
        passed: true,
        detail: "Linux bubblewrap smoke test passed",
      };
    } else {
      const errMsg = (smoke.stderr || smoke.error?.message || "").trim();
      result = {
        passed: false,
        detail: `Linux bubblewrap smoke test failed (exit ${String(smoke.status)})${errMsg ? `: ${errMsg}` : ""}`,
      };
    }
  } catch (err) {
    result = {
      passed: false,
      detail: `Linux bubblewrap smoke test error: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  linuxBwrapSmokeCache.set(binaryPath, result);
  return result;
}

export function probeSandbox(options?: {
  platform?: NodeJS.Platform;
  pathEnv?: string;
  binaryOverride?: string | null;
  bypassCache?: boolean;
}): SandboxProbeResult {
  const platform = options?.platform ?? process.platform;
  const pathEnv = options?.pathEnv ?? process.env.PATH ?? "";

  if (platform === "darwin") {
    if (options?.binaryOverride === null) {
      return {
        available: false,
        platform,
        backend: "none",
        binaryPath: null,
        smokeTestPassed: false,
        detail: "macOS sandbox-exec binary unavailable (override=null)",
      };
    }
    const bin =
      options?.binaryOverride ??
      findBinary("sandbox-exec", pathEnv, ["/usr/bin/sandbox-exec"]);
    if (!bin) {
      return {
        available: false,
        platform,
        backend: "none",
        binaryPath: null,
        smokeTestPassed: false,
        detail: "macOS sandbox-exec binary not found at /usr/bin/sandbox-exec or on PATH",
      };
    }
    if (process.platform !== "darwin") {
      return {
        available: true,
        platform,
        backend: "macos-seatbelt",
        binaryPath: bin,
        smokeTestPassed: false,
        detail: "macOS Seatbelt binary configured (cross-platform non-darwin host)",
      };
    }
    try {
      const smoke = spawnSync(bin, ["-p", "(version 1)(allow default)", "--", "/usr/bin/true"], {
        encoding: "utf8",
        timeout: 5_000,
        stdio: ["ignore", "pipe", "pipe"],
      });
      const passed = smoke.status === 0;
      const errMsg = (smoke.stderr || smoke.error?.message || "").trim();
      return {
        available: passed,
        platform,
        backend: "macos-seatbelt",
        binaryPath: bin,
        smokeTestPassed: passed,
        detail: passed
          ? "macOS Seatbelt sandbox-exec smoke test passed"
          : `sandbox-exec smoke test failed (exit ${String(smoke.status)})${errMsg ? `: ${errMsg}` : ""}`,
      };
    } catch (err) {
      return {
        available: false,
        platform,
        backend: "macos-seatbelt",
        binaryPath: bin,
        smokeTestPassed: false,
        detail: `sandbox-exec error: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  if (platform === "linux") {
    if (options?.binaryOverride === null) {
      return {
        available: false,
        platform,
        backend: "none",
        binaryPath: null,
        smokeTestPassed: false,
        detail: "Linux bwrap binary unavailable (override=null)",
      };
    }
    const bin =
      options?.binaryOverride ??
      findBinary("bwrap", pathEnv, ["/usr/bin/bwrap", "/bin/bwrap"]);
    if (!bin) {
      return {
        available: false,
        platform,
        backend: "none",
        binaryPath: null,
        smokeTestPassed: false,
        detail: "Linux bwrap (bubblewrap) binary not found on PATH or /usr/bin/bwrap",
      };
    }
    if (process.platform !== "linux") {
      return {
        available: true,
        platform,
        backend: "linux-bwrap",
        binaryPath: bin,
        smokeTestPassed: false,
        detail: "Linux bwrap binary configured (cross-platform non-linux host)",
      };
    }
    const smoke = runLinuxBwrapSmokeCheck(bin, Boolean(options?.bypassCache));
    return {
      available: smoke.passed,
      platform,
      backend: "linux-bwrap",
      binaryPath: bin,
      smokeTestPassed: smoke.passed,
      detail: smoke.detail,
    };
  }

  return {
    available: false,
    platform,
    backend: "none",
    binaryPath: null,
    smokeTestPassed: false,
    detail: `No OS write-path sandbox backend supported on platform '${platform}'`,
  };
}

export function isLinuxBwrapAvailable(options?: {
  pathEnv?: string;
  binaryOverride?: string | null;
  bypassCache?: boolean;
}): boolean {
  if (process.platform !== "linux") return false;
  const probe = probeSandbox({
    platform: "linux",
    pathEnv: options?.pathEnv,
    binaryOverride: options?.binaryOverride,
    bypassCache: options?.bypassCache,
  });
  return probe.backend === "linux-bwrap" && probe.available && probe.smokeTestPassed;
}

export function detectSandboxBackend(options?: {
  platform?: NodeJS.Platform;
  pathEnv?: string;
  binaryOverride?: string | null;
  bypassCache?: boolean;
}): { backend: SandboxBackend; binaryPath?: string; reason?: string } {
  const platform = options?.platform ?? process.platform;
  const pathEnv = options?.pathEnv ?? process.env.PATH ?? "";

  if (platform === "darwin") {
    if (options?.binaryOverride === null) {
      return {
        backend: "none",
        reason: "macOS sandbox-exec binary unavailable (override=null)",
      };
    }
    const bin =
      options?.binaryOverride ??
      findBinary("sandbox-exec", pathEnv, ["/usr/bin/sandbox-exec"]);
    if (bin) {
      return { backend: "macos-seatbelt", binaryPath: bin };
    }
    return {
      backend: "none",
      reason: "macOS sandbox-exec binary not found at /usr/bin/sandbox-exec or on PATH",
    };
  }

  if (platform === "linux") {
    if (options?.binaryOverride === null) {
      return {
        backend: "none",
        reason: "Linux bwrap binary unavailable (override=null)",
      };
    }
    const bin =
      options?.binaryOverride ??
      findBinary("bwrap", pathEnv, ["/usr/bin/bwrap", "/bin/bwrap"]);
    if (bin) {
      if (process.platform === "linux") {
        const smoke = runLinuxBwrapSmokeCheck(bin, Boolean(options?.bypassCache));
        if (!smoke.passed) {
          return {
            backend: "none",
            reason: smoke.detail,
          };
        }
      }
      return { backend: "linux-bwrap", binaryPath: bin };
    }
    return {
      backend: "none",
      reason: "Linux bwrap (bubblewrap) binary not found on PATH or /usr/bin/bwrap",
    };
  }

  return {
    backend: "none",
    reason: `No OS write-path sandbox backend supported on platform '${platform}'`,
  };
}

function isStrictlyInside(childPath: string, parentPath: string): boolean {
  const rel = path.relative(parentPath, childPath);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function escapeSeatbeltString(value: string): string {
  if (/[\r\n\0]/.test(value)) {
    throw new Error(`Invalid path containing control characters for Seatbelt profile: ${JSON.stringify(value)}`);
  }
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function isExistingDirectory(dirPath: string): boolean {
  try {
    return fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

export interface GitWorktreeWritePaths {
  gitDir?: string;
  gitCommonDir?: string;
  allowSubpaths: string[];
  allowLiterals: string[];
}

export function resolveGitWorktreeWritePaths(
  workspacePath: string,
  rootWorkspace: string,
  branchName?: string,
): GitWorktreeWritePaths {
  const wsReal = resolveRealPath(workspacePath);
  const rootReal = resolveRealPath(rootWorkspace);
  const dotGitPath = path.join(wsReal, ".git");

  if (!fs.existsSync(dotGitPath)) {
    return { allowSubpaths: [], allowLiterals: [] };
  }

  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(dotGitPath);
  } catch {
    return { allowSubpaths: [], allowLiterals: [] };
  }

  // Branch clones have their own .git directory inside workspacePath; no writes inside rootWorkspace needed.
  if (stat.isDirectory()) {
    return { allowSubpaths: [], allowLiterals: [] };
  }

  if (!stat.isFile()) {
    return { allowSubpaths: [], allowLiterals: [] };
  }

  let rawGitFile = "";
  try {
    rawGitFile = fs.readFileSync(dotGitPath, "utf8").trim();
  } catch {
    return { allowSubpaths: [], allowLiterals: [] };
  }

  const match = /^gitdir:\s*(.+)$/.exec(rawGitFile);
  if (!match) {
    return { allowSubpaths: [], allowLiterals: [] };
  }

  const gitDirRaw = match[1].trim();
  const gitDirResolved = path.isAbsolute(gitDirRaw)
    ? resolveRealPath(gitDirRaw)
    : resolveRealPath(path.resolve(wsReal, gitDirRaw));

  let gitCommonDir: string | undefined;
  const commonDirFile = path.join(gitDirResolved, "commondir");
  if (fs.existsSync(commonDirFile)) {
    try {
      const relCommon = fs.readFileSync(commonDirFile, "utf8").trim();
      if (relCommon) {
        gitCommonDir = resolveRealPath(path.resolve(gitDirResolved, relCommon));
      }
    } catch {
      // fall through
    }
  }
  if (!gitCommonDir) {
    const parent = path.dirname(gitDirResolved);
    if (path.basename(parent) === "worktrees") {
      gitCommonDir = resolveRealPath(path.dirname(parent));
    } else {
      const rootDotGit = path.join(rootReal, ".git");
      if (fs.existsSync(rootDotGit)) {
        gitCommonDir = resolveRealPath(rootDotGit);
      }
    }
  }

  const allowSubpaths: string[] = [gitDirResolved];
  const allowLiterals: string[] = [];

  if (gitCommonDir) {
    allowSubpaths.push(path.join(gitCommonDir, "objects"));
    const reftableDir = path.join(gitCommonDir, "reftable");
    const hasReftable = isExistingDirectory(reftableDir);
    if (hasReftable) {
      allowSubpaths.push(reftableDir);
    }

    const refsHeadsDir = path.join(gitCommonDir, "refs", "heads");
    const hasFilesRefsBackend = isExistingDirectory(refsHeadsDir) || !hasReftable;
    if (hasFilesRefsBackend) {
      const normalizedBranch = branchName?.replace(/^refs\/heads\//, "").trim();
      if (normalizedBranch) {
        const refFile = path.join(gitCommonDir, "refs", "heads", normalizedBranch);
        const logFile = path.join(gitCommonDir, "logs", "refs", "heads", normalizedBranch);
        if (fs.existsSync(path.dirname(refFile))) {
          allowLiterals.push(refFile, `${refFile}.lock`);
        } else if (normalizedBranch.includes("/")) {
          allowSubpaths.push(path.join(gitCommonDir, "refs", "heads", normalizedBranch.split("/")[0]));
        } else {
          allowLiterals.push(refFile, `${refFile}.lock`);
        }
        if (fs.existsSync(path.dirname(logFile))) {
          allowLiterals.push(logFile, `${logFile}.lock`);
        } else if (normalizedBranch.includes("/")) {
          allowSubpaths.push(path.join(gitCommonDir, "logs", "refs", "heads", normalizedBranch.split("/")[0]));
        } else {
          allowLiterals.push(logFile, `${logFile}.lock`);
        }
      } else {
        allowSubpaths.push(path.join(gitCommonDir, "refs", "heads", "swarm"));
        allowSubpaths.push(path.join(gitCommonDir, "logs", "refs", "heads", "swarm"));
      }

      allowLiterals.push(path.join(gitCommonDir, "packed-refs"));
      allowLiterals.push(path.join(gitCommonDir, "packed-refs.lock"));
    }
  }

  return {
    gitDir: gitDirResolved,
    gitCommonDir,
    allowSubpaths: Array.from(new Set(allowSubpaths)),
    allowLiterals: Array.from(new Set(allowLiterals)),
  };
}

export function buildMacosSeatbeltProfile(config: SandboxLaunchConfig): string {
  const rootReal = resolveRealPath(config.rootWorkspace);
  const wsReal = resolveRealPath(config.workspacePath);
  const stateDirReal = config.stateDir ? resolveRealPath(config.stateDir) : undefined;
  const workspacesRoot = stateDirReal ? path.join(stateDirReal, "workspaces") : undefined;

  const lines: string[] = [
    "(version 1)",
    "(allow default)",
    `(deny file-write* (subpath "${escapeSeatbeltString(rootReal)}"))`,
  ];

  if (config.workspaceMode === "inherit" || config.readOnly) {
    const stateInsideWs = Boolean(
      stateDirReal && stateDirReal !== wsReal && isStrictlyInside(stateDirReal, wsReal),
    );
    if (wsReal !== rootReal && !isStrictlyInside(wsReal, rootReal) && stateInsideWs) {
      lines.push(`(deny file-write* (subpath "${escapeSeatbeltString(wsReal)}"))`);
    }
    if (
      stateDirReal &&
      stateDirReal !== rootReal &&
      stateDirReal !== wsReal &&
      (isStrictlyInside(stateDirReal, rootReal) || stateInsideWs)
    ) {
      lines.push(`(allow file-write* (subpath "${escapeSeatbeltString(stateDirReal)}"))`);
    }
    if (workspacesRoot) {
      lines.push(`(deny file-write* (subpath "${escapeSeatbeltString(workspacesRoot)}"))`);
    }
    if (wsReal !== rootReal && !stateInsideWs) {
      lines.push(`(deny file-write* (subpath "${escapeSeatbeltString(wsReal)}"))`);
    }
    return lines.join("\n");
  }

  // share / branch mode: deny sibling worktrees under stateDir/workspaces, allow assigned workspacePath
  if (workspacesRoot && isStrictlyInside(wsReal, workspacesRoot)) {
    lines.push(`(deny file-write* (subpath "${escapeSeatbeltString(workspacesRoot)}"))`);
  }

  lines.push(`(allow file-write* (subpath "${escapeSeatbeltString(wsReal)}"))`);

  // If stateDir is inside rootWorkspace, keep stateDir/sessions writable (e.g. session JSONL)
  if (stateDirReal && stateDirReal !== rootReal && isStrictlyInside(stateDirReal, rootReal)) {
    const sessionsDir = path.join(stateDirReal, "sessions");
    lines.push(`(allow file-write* (subpath "${escapeSeatbeltString(sessionsDir)}"))`);
  }

  if (config.workspaceMode === "share") {
    const gitPaths = resolveGitWorktreeWritePaths(wsReal, rootReal, config.branchName);
    for (const dir of gitPaths.allowSubpaths) {
      lines.push(`(allow file-write* (subpath "${escapeSeatbeltString(dir)}"))`);
    }
    for (const file of gitPaths.allowLiterals) {
      lines.push(`(allow file-write* (literal "${escapeSeatbeltString(file)}"))`);
    }
  }

  return lines.join("\n");
}

function ensureLinuxShareGitDirs(config: SandboxLaunchConfig): void {
  if (config.workspaceMode !== "share" || config.readOnly) return;
  const rootReal = resolveRealPath(config.rootWorkspace);
  const wsReal = resolveRealPath(config.workspacePath);
  const gitPaths = resolveGitWorktreeWritePaths(wsReal, rootReal, config.branchName);
  if (!gitPaths.gitCommonDir) return;

  const refsHeadsDir = path.join(gitPaths.gitCommonDir, "refs", "heads");
  // Never touch .git/refs/heads when it is a reftable sentinel file or absent.
  if (!isExistingDirectory(refsHeadsDir)) return;

  const logsHeadsDir = path.join(gitPaths.gitCommonDir, "logs", "refs", "heads");
  const normalizedBranch = config.branchName?.replace(/^refs\/heads\//, "").trim();

  const tryMkdir = (dirPath: string) => {
    try {
      fs.mkdirSync(dirPath, { recursive: true });
    } catch {
      // Best-effort: buildLinuxBwrapArgs only binds paths that exist on disk.
    }
  };

  if (normalizedBranch) {
    const refParent = path.dirname(path.join(refsHeadsDir, normalizedBranch));
    if (isStrictlyInside(refParent, refsHeadsDir)) {
      tryMkdir(refParent);
    }
    const logParent = path.dirname(path.join(logsHeadsDir, normalizedBranch));
    if (isStrictlyInside(logParent, logsHeadsDir)) {
      tryMkdir(logParent);
    }
  } else {
    tryMkdir(path.join(refsHeadsDir, "swarm"));
    tryMkdir(path.join(logsHeadsDir, "swarm"));
  }
}

function collectSiblingRoBinds(dirPath: string, allowedLeaf: string): string[] {
  const roPaths: string[] = [];
  if (!isExistingDirectory(dirPath)) return roPaths;
  let entries: string[] = [];
  try {
    entries = fs.readdirSync(dirPath);
  } catch {
    return roPaths;
  }
  const lockName = `${allowedLeaf}.lock`;
  for (const name of entries) {
    if (name === allowedLeaf || name === lockName) continue;
    const fullPath = path.join(dirPath, name);
    try {
      const stat = fs.lstatSync(fullPath);
      if (stat.isFile() || stat.isDirectory()) {
        roPaths.push(fullPath);
      }
    } catch {
      // ignore races
    }
  }
  return roPaths;
}

export function buildLinuxBwrapArgs(
  config: SandboxLaunchConfig,
  program: string,
  args: string[],
): string[] {
  const rootReal = resolveRealPath(config.rootWorkspace);
  const wsReal = resolveRealPath(config.workspacePath);
  const stateDirReal = config.stateDir ? resolveRealPath(config.stateDir) : undefined;
  const workspacesRoot = stateDirReal ? path.join(stateDirReal, "workspaces") : undefined;

  // Mount broad host root first (without shadowing /tmp, where temp repos/stateDirs live),
  // then layer narrow --ro-bind and --bind overrides strictly from broad to specific.
  const bwrapArgs: string[] = [
    "--die-with-parent",
    "--dev-bind",
    "/",
    "/",
    "--ro-bind",
    rootReal,
    rootReal,
  ];

  if (config.workspaceMode === "inherit" || config.readOnly) {
    const stateInsideWs = Boolean(
      stateDirReal && stateDirReal !== wsReal && isStrictlyInside(stateDirReal, wsReal),
    );
    if (
      wsReal !== rootReal &&
      !isStrictlyInside(wsReal, rootReal) &&
      stateInsideWs &&
      fs.existsSync(wsReal)
    ) {
      bwrapArgs.push("--ro-bind", wsReal, wsReal);
    }
    if (
      stateDirReal &&
      stateDirReal !== rootReal &&
      stateDirReal !== wsReal &&
      (isStrictlyInside(stateDirReal, rootReal) || stateInsideWs) &&
      fs.existsSync(stateDirReal)
    ) {
      bwrapArgs.push("--bind", stateDirReal, stateDirReal);
    }
    if (workspacesRoot && fs.existsSync(workspacesRoot)) {
      bwrapArgs.push("--ro-bind", workspacesRoot, workspacesRoot);
    }
    if (wsReal !== rootReal && !stateInsideWs && fs.existsSync(wsReal)) {
      bwrapArgs.push("--ro-bind", wsReal, wsReal);
    }
  } else {
    if (workspacesRoot && isStrictlyInside(wsReal, workspacesRoot) && fs.existsSync(workspacesRoot)) {
      bwrapArgs.push("--ro-bind", workspacesRoot, workspacesRoot);
    }

    if (fs.existsSync(wsReal)) {
      bwrapArgs.push("--bind", wsReal, wsReal);
    }

    if (stateDirReal && stateDirReal !== rootReal && isStrictlyInside(stateDirReal, rootReal)) {
      const sessionsDir = path.join(stateDirReal, "sessions");
      if (fs.existsSync(sessionsDir)) {
        bwrapArgs.push("--bind", sessionsDir, sessionsDir);
      }
    }

    if (config.workspaceMode === "share") {
      const gitPaths = resolveGitWorktreeWritePaths(wsReal, rootReal, config.branchName);
      const bwrapGitBinds = new Set<string>();
      const bwrapSiblingRoBinds = new Set<string>();
      const addExistingBind = (targetPath: string | undefined) => {
        if (targetPath && fs.existsSync(targetPath)) {
          bwrapGitBinds.add(targetPath);
        }
      };

      addExistingBind(gitPaths.gitDir);
      if (gitPaths.gitCommonDir) {
        addExistingBind(path.join(gitPaths.gitCommonDir, "objects"));
        const reftableDir = path.join(gitPaths.gitCommonDir, "reftable");
        const hasReftable = isExistingDirectory(reftableDir);
        if (hasReftable) {
          addExistingBind(reftableDir);
        }
        const refsHeadsDir = path.join(gitPaths.gitCommonDir, "refs", "heads");
        const logsHeadsDir = path.join(gitPaths.gitCommonDir, "logs", "refs", "heads");
        const normalizedBranch = config.branchName?.replace(/^refs\/heads\//, "").trim();

        // Only bind files-backend ref/log directories when refs/heads is a real directory
        // (in Git reftable repos, .git/refs/heads is a sentinel regular file that must stay read-only).
        if (isExistingDirectory(refsHeadsDir)) {
          if (normalizedBranch) {
            const branchLeaf = path.basename(normalizedBranch);
            const refParent = path.dirname(path.join(refsHeadsDir, normalizedBranch));
            const boundRefDir =
              isStrictlyInside(refParent, refsHeadsDir) && isExistingDirectory(refParent)
                ? refParent
                : refsHeadsDir;
            addExistingBind(boundRefDir);
            if (boundRefDir === refParent) {
              for (const sib of collectSiblingRoBinds(boundRefDir, branchLeaf)) {
                bwrapSiblingRoBinds.add(sib);
              }
            }

            const logParent = path.dirname(path.join(logsHeadsDir, normalizedBranch));
            if (isStrictlyInside(logParent, logsHeadsDir) && isExistingDirectory(logParent)) {
              addExistingBind(logParent);
              for (const sib of collectSiblingRoBinds(logParent, branchLeaf)) {
                bwrapSiblingRoBinds.add(sib);
              }
            } else if (isExistingDirectory(logsHeadsDir)) {
              addExistingBind(logsHeadsDir);
            } else if (isExistingDirectory(path.join(gitPaths.gitCommonDir, "logs"))) {
              addExistingBind(path.join(gitPaths.gitCommonDir, "logs"));
            }
          } else {
            const swarmRefsDir = path.join(refsHeadsDir, "swarm");
            const swarmLogsDir = path.join(logsHeadsDir, "swarm");
            addExistingBind(isExistingDirectory(swarmRefsDir) ? swarmRefsDir : refsHeadsDir);
            if (isExistingDirectory(swarmLogsDir)) {
              addExistingBind(swarmLogsDir);
            } else if (isExistingDirectory(logsHeadsDir)) {
              addExistingBind(logsHeadsDir);
            } else if (isExistingDirectory(path.join(gitPaths.gitCommonDir, "logs"))) {
              addExistingBind(path.join(gitPaths.gitCommonDir, "logs"));
            }
          }
        }
      }

      for (const bindPath of bwrapGitBinds) {
        bwrapArgs.push("--bind", bindPath, bindPath);
      }
      for (const roPath of bwrapSiblingRoBinds) {
        bwrapArgs.push("--ro-bind", roPath, roPath);
      }
    }
  }

  bwrapArgs.push("--", program, ...args);
  return bwrapArgs;
}

export function wrapCommandWithSandbox(
  program: string,
  args: string[],
  config?: SandboxLaunchConfig,
): SandboxWrappedCommand {
  if (!config || config.mode === "off") {
    return {
      program,
      args,
      sandboxApplied: false,
      backend: "none",
      reason: "sandboxMode is off",
    };
  }

  const detected = detectSandboxBackend({
    platform: config.platform,
    pathEnv: config.pathEnv,
    binaryOverride: config.binaryOverride,
  });

  if (detected.backend === "none" || !detected.binaryPath) {
    if (config.mode === "strict") {
      throw new SandboxUnavailableError(
        `Strict OS sandbox requested but unavailable: ${detected.reason ?? "unknown reason"}`,
      );
    }
    return {
      program,
      args,
      sandboxApplied: false,
      backend: "none",
      reason: detected.reason,
    };
  }

  if (detected.backend === "macos-seatbelt") {
    const profile = buildMacosSeatbeltProfile(config);
    return {
      program: detected.binaryPath,
      args: ["-p", profile, "--", program, ...args],
      sandboxApplied: true,
      backend: "macos-seatbelt",
      profile,
    };
  }

  ensureLinuxShareGitDirs(config);
  const bwrapArgs = buildLinuxBwrapArgs(config, program, args);
  return {
    program: detected.binaryPath,
    args: bwrapArgs,
    sandboxApplied: true,
    backend: "linux-bwrap",
  };
}
