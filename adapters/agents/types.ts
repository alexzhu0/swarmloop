import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import type {
  MemberArchetype,
  SessionRef,
  TokenUsage,
  TurnErrorKind,
  TurnStreamKind,
  WorkspaceMode,
} from "../../kernel/types.ts";
import {
  detectSandboxBackend,
  parseSandboxMode,
  SandboxUnavailableError,
  wrapCommandWithSandbox,
  type SandboxLaunchConfig,
  type SandboxMode,
} from "../../workspace/sandbox.ts";

const AGENTS_DIR = path.dirname(fileURLToPath(import.meta.url));

export interface RuntimeProfile {
  id: string;
  driver: "pi" | "openclaw" | "claude" | "codex" | "dsh" | "acp" | "command" | "script";
  description: string;
  program?: string;
  model?: string;
  command?: string[];
  env?: Record<string, string>;
  config?: Record<string, unknown>;
  fallbackProfile?: string;
  cooldownMs?: number;
}

export interface AgentStreamChunk {
  kind: TurnStreamKind;
  phase?: string;
  text: string;
}

export interface AgentTurnInput {
  swarmId: string;
  turnId: string;
  memberName: string;
  role: "coordinator" | "worker";
  archetype?: MemberArchetype;
  profile: RuntimeProfile;
  cwd: string;
  rootWorkspace?: string;
  workspaceMode?: WorkspaceMode;
  branchName?: string;
  sandboxMode?: SandboxMode;
  stateDir: string;
  prompt: string;
  contextFile: string;
  apiUrl: string;
  turnToken: string;
  model?: string;
  sessionRef: SessionRef | null;
  sessionRotationCount?: number;
  forkSessionRef?: SessionRef | null;
  onStream?: (chunk: AgentStreamChunk) => void;
  signal?: AbortSignal;
}

export interface AgentTurnOutput {
  text: string;
  sessionRef?: SessionRef | null;
  usage?: TokenUsage;
  error?: string;
  errorKind?: TurnErrorKind;
  retryAfterMs?: number;
}

export interface AgentAdapter {
  readonly driver: RuntimeProfile["driver"];
  readonly supportsSameProfileFork?: boolean;
  runTurn(input: AgentTurnInput): Promise<AgentTurnOutput>;
}

export function buildTurnEnv(input: AgentTurnInput): NodeJS.ProcessEnv {
  return {
    ...process.env,
    ...(input.profile.env ?? {}),
    SWARMLOOP_API_URL: input.apiUrl,
    SWARMLOOP_TOKEN: input.turnToken,
    SWARMLOOP_SWARM_ID: input.swarmId,
    SWARMLOOP_MEMBER: input.memberName,
    SWARMLOOP_TURN_ID: input.turnId,
    SWARMLOOP_CONTEXT_FILE: input.contextFile,
    SWARMLOOP_ROLE: input.role,
    ...(input.archetype ? { SWARMLOOP_ARCHETYPE: input.archetype } : {}),
  };
}

export interface SpawnResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut?: "wall_clock" | "inactivity";
  aborted?: boolean;
}

export interface TrackedTurnProcess {
  ownerPid: number;
  childPid: number;
  pgid: number;
  swarmId?: string;
  memberName?: string;
  turnId?: string;
  startedAtMs: number;
}

export interface TurnProcessTrackingOptions {
  stateDir: string;
  swarmId?: string;
  memberName?: string;
  turnId?: string;
}

export interface ReapOrphanedProcessesResult {
  reaped: TrackedTurnProcess[];
  removedStaleFiles: number;
}

function getActiveProcsDir(stateDir: string): string {
  return path.join(path.resolve(stateDir), "active-procs");
}

function deriveStateDirFromContextFile(contextFile: string | undefined): string | undefined {
  if (!contextFile) return undefined;
  const resolved = path.resolve(contextFile);
  const swarmDir = path.dirname(resolved);
  const contextDir = path.dirname(swarmDir);
  if (path.basename(contextDir) !== "context") return undefined;
  return path.dirname(contextDir);
}

function isPosixPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    return code === "EPERM";
  }
}

function isPosixProcessGroupAlive(pgid: number): boolean {
  if (!Number.isInteger(pgid) || pgid <= 0 || process.platform === "win32") return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    return code === "EPERM";
  }
}

function hasOrphanedProcessInGroup(pgid: number, childPid: number): boolean {
  if (process.platform === "win32") return false;
  try {
    const out = execFileSync("ps", ["-axo", "pid=,ppid=,pgid="], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    for (const line of out.split(/\r?\n/)) {
      const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s*$/.exec(line);
      if (!m) continue;
      const pid = Number.parseInt(m[1], 10);
      const ppid = Number.parseInt(m[2], 10);
      const rowPgid = Number.parseInt(m[3], 10);
      if (rowPgid === pgid && (ppid === 1 || (pid === childPid && ppid === 1))) {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

export function registerTrackedTurnProcess(params: {
  stateDir: string;
  childPid: number;
  pgid: number;
  swarmId?: string;
  memberName?: string;
  turnId?: string;
}): () => void {
  if (process.platform === "win32" || !Number.isInteger(params.childPid) || params.childPid <= 0) {
    return () => {};
  }
  const dir = getActiveProcsDir(params.stateDir);
  const safeTurn = (params.turnId ?? "turn").replace(/[^a-zA-Z0-9._-]+/g, "_").slice(0, 48);
  const filePath = path.join(dir, `pgid-${params.pgid}-${safeTurn}.json`);
  const record: TrackedTurnProcess = {
    ownerPid: process.pid,
    childPid: params.childPid,
    pgid: params.pgid,
    ...(params.swarmId ? { swarmId: params.swarmId } : {}),
    ...(params.memberName ? { memberName: params.memberName } : {}),
    ...(params.turnId ? { turnId: params.turnId } : {}),
    startedAtMs: Date.now(),
  };
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(record), "utf8");
  } catch {
    return () => {};
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    try {
      fs.rmSync(filePath, { force: true });
    } catch {
      // best effort cleanup
    }
  };
}

export async function reapOrphanedTurnProcesses(
  stateDir: string,
  options?: { swarmId?: string; memberName?: string; graceMs?: number },
): Promise<ReapOrphanedProcessesResult> {
  if (process.platform === "win32" || !stateDir) {
    return { reaped: [], removedStaleFiles: 0 };
  }
  const dir = getActiveProcsDir(stateDir);
  if (!fs.existsSync(dir)) {
    return { reaped: [], removedStaleFiles: 0 };
  }
  let entries: string[];
  try {
    entries = fs.readdirSync(dir).filter((f) => f.endsWith(".json"));
  } catch {
    return { reaped: [], removedStaleFiles: 0 };
  }

  const graceMs = Math.max(20, options?.graceMs ?? 300);
  const reaped: TrackedTurnProcess[] = [];
  let removedStaleFiles = 0;

  for (const name of entries) {
    const filePath = path.join(dir, name);
    let record: TrackedTurnProcess;
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as Partial<TrackedTurnProcess>;
      if (
        typeof parsed.ownerPid !== "number" ||
        typeof parsed.childPid !== "number" ||
        typeof parsed.pgid !== "number"
      ) {
        fs.rmSync(filePath, { force: true });
        removedStaleFiles += 1;
        continue;
      }
      record = {
        ownerPid: parsed.ownerPid,
        childPid: parsed.childPid,
        pgid: parsed.pgid,
        swarmId: typeof parsed.swarmId === "string" ? parsed.swarmId : undefined,
        memberName: typeof parsed.memberName === "string" ? parsed.memberName : undefined,
        turnId: typeof parsed.turnId === "string" ? parsed.turnId : undefined,
        startedAtMs: typeof parsed.startedAtMs === "number" ? parsed.startedAtMs : 0,
      };
    } catch {
      try {
        fs.rmSync(filePath, { force: true });
        removedStaleFiles += 1;
      } catch {
        // ignore
      }
      continue;
    }

    if (options?.swarmId && record.swarmId && record.swarmId !== options.swarmId) continue;
    if (options?.memberName && record.memberName && record.memberName !== options.memberName) continue;

    // Never touch process groups owned by a still-living worker/supervisor process
    if (record.ownerPid === process.pid || isPosixPidAlive(record.ownerPid)) {
      continue;
    }

    // Owner worker is dead (e.g., SIGKILL / OOM). If the detached child PGID already exited, clean up file.
    if (!isPosixProcessGroupAlive(record.pgid)) {
      try {
        fs.rmSync(filePath, { force: true });
        removedStaleFiles += 1;
      } catch {
        // ignore
      }
      continue;
    }

    // Confirm the live process group is genuinely orphaned (reparented to PID 1) to avoid PID reuse hazards.
    if (!hasOrphanedProcessInGroup(record.pgid, record.childPid)) {
      try {
        fs.rmSync(filePath, { force: true });
        removedStaleFiles += 1;
      } catch {
        // ignore
      }
      continue;
    }

    try {
      process.kill(-record.pgid, "SIGTERM");
    } catch {
      // ignore if already gone
    }

    const deadline = Date.now() + graceMs;
    while (Date.now() < deadline && isPosixProcessGroupAlive(record.pgid)) {
      await new Promise((r) => setTimeout(r, 25));
    }

    if (isPosixProcessGroupAlive(record.pgid)) {
      try {
        process.kill(-record.pgid, "SIGKILL");
      } catch {
        // ignore
      }
      const killDeadline = Date.now() + 500;
      while (Date.now() < killDeadline && isPosixProcessGroupAlive(record.pgid)) {
        await new Promise((r) => setTimeout(r, 25));
      }
    }

    reaped.push(record);
    try {
      fs.rmSync(filePath, { force: true });
      removedStaleFiles += 1;
    } catch {
      // ignore
    }
  }

  return { reaped, removedStaleFiles };
}

export function killProcessGroup(child: ChildProcess, graceMs = 3_000): () => void {
  const pid = child.pid;
  const sendSig = (sig: NodeJS.Signals) => {
    if (pid && process.platform !== "win32") {
      try {
        process.kill(-pid, sig);
        return;
      } catch {
        // Fallback to direct child kill if process group already exited
      }
    }
    try {
      child.kill(sig);
    } catch {
      // ignore already exited
    }
  };

  sendSig("SIGTERM");

  let escalationTimer: ReturnType<typeof setTimeout> | undefined;
  if (graceMs > 0) {
    escalationTimer = setTimeout(() => {
      sendSig("SIGKILL");
    }, graceMs);
    escalationTimer.unref?.();
  } else {
    sendSig("SIGKILL");
  }

  return () => {
    if (escalationTimer) {
      clearTimeout(escalationTimer);
      escalationTimer = undefined;
    }
  };
}

export function resolveTurnSandboxConfig(input: AgentTurnInput): SandboxLaunchConfig | undefined {
  const mode =
    input.sandboxMode ??
    parseSandboxMode(input.profile.config?.sandboxMode, "off");
  if (mode === "off") return undefined;
  const workspaceMode = input.workspaceMode ?? "inherit";
  const rootWorkspace = input.rootWorkspace ?? (workspaceMode === "inherit" ? input.cwd : undefined);
  if (!rootWorkspace) {
    if (mode === "strict") {
      throw new SandboxUnavailableError(
        `Strict OS sandbox requested for workspaceMode '${workspaceMode}' but rootWorkspace was not provided.`,
      );
    }
    return undefined;
  }
  const readOnly =
    input.profile.config?.access === "read" ||
    (input.archetype === "verifier" && workspaceMode === "inherit");
  return {
    mode,
    workspaceMode,
    rootWorkspace,
    workspacePath: input.cwd,
    stateDir: input.stateDir,
    branchName: input.branchName,
    ...(readOnly ? { readOnly: true } : {}),
  };
}

export function willApplyOsSandbox(sandbox?: SandboxLaunchConfig): boolean {
  if (!sandbox || sandbox.mode === "off") return false;
  const detected = detectSandboxBackend({
    platform: sandbox.platform,
    pathEnv: sandbox.pathEnv,
    binaryOverride: sandbox.binaryOverride,
  });
  return detected.backend !== "none" && Boolean(detected.binaryPath);
}

export function createRawStreamForwarder(
  onStream?: (chunk: AgentStreamChunk) => void,
): ((stream: "stdout" | "stderr", chunk: string) => void) | undefined {
  if (!onStream) return undefined;
  return (stream, chunk) => {
    if (!chunk) return;
    onStream({ kind: stream, text: chunk });
  };
}

export function spawnProcess(params: {
  program: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  stdinText?: string;
  timeoutMs?: number;
  inactivityTimeoutMs?: number;
  killGraceMs?: number;
  sandbox?: SandboxLaunchConfig;
  processTracking?: TurnProcessTrackingOptions;
  onOutput?: (stream: "stdout" | "stderr", chunk: string) => void;
  signal?: AbortSignal;
}): Promise<SpawnResult> {
  return new Promise((resolve, reject) => {
    let launchProgram = params.program;
    let launchArgs = params.args;
    if (params.sandbox) {
      try {
        const wrapped = wrapCommandWithSandbox(params.program, params.args, params.sandbox);
        launchProgram = wrapped.program;
        launchArgs = wrapped.args;
      } catch (err) {
        reject(err);
        return;
      }
    }

    const child = spawn(launchProgram, launchArgs, {
      cwd: params.cwd,
      env: params.env,
      shell: false,
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"],
    });

    const trackingStateDir =
      params.processTracking?.stateDir ??
      params.sandbox?.stateDir ??
      deriveStateDirFromContextFile(params.env.SWARMLOOP_CONTEXT_FILE);
    const releaseTrackedProc =
      trackingStateDir && child.pid
        ? registerTrackedTurnProcess({
            stateDir: trackingStateDir,
            childPid: child.pid,
            pgid: child.pid,
            swarmId: params.processTracking?.swarmId ?? params.env.SWARMLOOP_SWARM_ID,
            memberName: params.processTracking?.memberName ?? params.env.SWARMLOOP_MEMBER,
            turnId: params.processTracking?.turnId ?? params.env.SWARMLOOP_TURN_ID,
          })
        : () => {};

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    const stdoutDecoder = params.onOutput ? new StringDecoder("utf8") : undefined;
    const stderrDecoder = params.onOutput ? new StringDecoder("utf8") : undefined;
    let settled = false;
    let wallTimer: ReturnType<typeof setTimeout> | undefined;
    let inactivityTimer: ReturnType<typeof setTimeout> | undefined;
    let cancelKillEscalation: (() => void) | undefined;
    let timedOut: "wall_clock" | "inactivity" | undefined;
    let aborted = false;
    let killing = false;
    const graceMs = params.killGraceMs ?? 3_000;

    const triggerKill = () => {
      if (killing) return;
      killing = true;
      cancelKillEscalation = killProcessGroup(child, graceMs);
    };

    const resetInactivityTimer = () => {
      if (!params.inactivityTimeoutMs || params.inactivityTimeoutMs <= 0) return;
      if (inactivityTimer) clearTimeout(inactivityTimer);
      inactivityTimer = setTimeout(() => {
        if (settled) return;
        timedOut = "inactivity";
        triggerKill();
      }, params.inactivityTimeoutMs);
      inactivityTimer.unref?.();
    };

    const cleanup = () => {
      releaseTrackedProc();
      if (wallTimer) {
        clearTimeout(wallTimer);
        wallTimer = undefined;
      }
      if (inactivityTimer) {
        clearTimeout(inactivityTimer);
        inactivityTimer = undefined;
      }
      if (cancelKillEscalation) {
        cancelKillEscalation();
        cancelKillEscalation = undefined;
      }
      if (params.signal) {
        params.signal.removeEventListener("abort", onAbort);
      }
    };

    const onAbort = () => {
      aborted = true;
      triggerKill();
    };

    if (params.signal) {
      if (params.signal.aborted) {
        onAbort();
      } else {
        params.signal.addEventListener("abort", onAbort, { once: true });
      }
    }

    if (params.timeoutMs && params.timeoutMs > 0) {
      wallTimer = setTimeout(() => {
        if (settled) return;
        timedOut = "wall_clock";
        triggerKill();
      }, params.timeoutMs);
      wallTimer.unref?.();
    }

    resetInactivityTimer();

    child.stdout.on("data", (chunk: Buffer) => {
      stdoutChunks.push(chunk);
      resetInactivityTimer();
      if (params.onOutput && stdoutDecoder) {
        const decoded = stdoutDecoder.write(chunk);
        if (decoded) params.onOutput("stdout", decoded);
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderrChunks.push(chunk);
      resetInactivityTimer();
      if (params.onOutput && stderrDecoder) {
        const decoded = stderrDecoder.write(chunk);
        if (decoded) params.onOutput("stderr", decoded);
      }
    });

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    });

    child.on("close", (code, sig) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (params.onOutput) {
        const remOut = stdoutDecoder?.end();
        if (remOut) params.onOutput("stdout", remOut);
        const remErr = stderrDecoder?.end();
        if (remErr) params.onOutput("stderr", remErr);
      }
      resolve({
        code,
        signal: sig,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        timedOut,
        aborted: aborted || undefined,
      });
    });

    child.stdin.on("error", () => {
      // Ignore EPIPE if child exits before stdin finishes writing
    });

    if (params.stdinText !== undefined) {
      child.stdin.write(params.stdinText, "utf8");
    }
    child.stdin.end();
  });
}

const QUOTA_EXHAUSTED_RE =
  /\b(quota_exhausted|insufficient_quota|billing_hard_limit|account_deactivated)\b|exceeded your current quota|credit balance is too low|out of credits|usage limit reached|payment required|\bhttp\s*402\b/i;

const RATE_LIMIT_RE =
  /\b(rate_limit(?:_exceeded)?|too_many_requests|overloaded_error|resource_exhausted)\b|rate[- ]?limit|too many requests|\bhttp\s*429\b|\bstatus[:=\s]+429\b|\b429\b.*(?:limit|too many|request|quota)|\b529\b.*overload|try again in \d+|retry[- ]after/i;

const TIMEOUT_RE =
  /\b(timed out|inactivity timeout|wall-clock timeout|etimedout|lease_expired)\b/i;

const RETRY_AFTER_RE =
  /(?:retry[- ]after[:=\s]+|try again in[ \t]+)(\d+(?:\.\d+)?)(?:[ \t]*(ms|milliseconds?|s|sec|secs|seconds?|m|min|mins|minutes?)\b)?/i;

export function parseRetryAfterMs(text: string): number | undefined {
  const match = RETRY_AFTER_RE.exec(text);
  if (!match) return undefined;
  const amount = Number.parseFloat(match[1]);
  if (!Number.isFinite(amount) || amount <= 0) return undefined;
  const unit = (match[2] ?? "s").toLowerCase();
  let ms: number;
  if (unit === "ms" || unit.startsWith("millisecond")) {
    ms = amount;
  } else if (unit === "m" || unit.startsWith("min")) {
    ms = amount * 60_000;
  } else {
    ms = amount * 1_000;
  }
  return Math.max(1_000, Math.min(3_600_000, Math.round(ms)));
}

export function classifyDriverError(params: {
  error?: string;
  stderr?: string;
  stdout?: string;
  timedOut?: "wall_clock" | "inactivity" | boolean;
  aborted?: boolean;
}): { errorKind: TurnErrorKind; retryAfterMs?: number } {
  if (params.timedOut) {
    return { errorKind: "timeout" };
  }
  const combined = [params.error ?? "", params.stderr ?? "", params.stdout ?? ""].join("\n");
  const retryAfterMs = parseRetryAfterMs(combined);

  if (QUOTA_EXHAUSTED_RE.test(combined)) {
    return { errorKind: "quota_exhausted", retryAfterMs: retryAfterMs ?? 1_800_000 };
  }
  if (RATE_LIMIT_RE.test(combined)) {
    return { errorKind: "rate_limit", retryAfterMs: retryAfterMs ?? 60_000 };
  }
  if (TIMEOUT_RE.test(combined)) {
    return { errorKind: "timeout" };
  }
  return { errorKind: "fatal_crash" };
}

export function formatSpawnFailure(
  label: string,
  res: SpawnResult,
): { error: string; errorKind: TurnErrorKind; retryAfterMs?: number } {
  const detail = tailText(res.stderr || res.stdout);
  let error: string;
  if (res.timedOut === "inactivity") {
    error = `${label} terminated due to streaming inactivity timeout${detail ? `: ${detail}` : ""}`;
  } else if (res.timedOut === "wall_clock") {
    error = `${label} terminated due to wall-clock timeout${detail ? `: ${detail}` : ""}`;
  } else if (res.aborted) {
    error = `${label} aborted${detail ? `: ${detail}` : ""}`;
  } else {
    error = `${label} exited with code ${String(res.code)}${res.signal ? ` (signal ${res.signal})` : ""}: ${detail}`;
  }
  const classified = classifyDriverError({
    error,
    stderr: res.stderr,
    stdout: res.stdout,
    timedOut: res.timedOut,
    aborted: res.aborted,
  });
  return {
    error,
    errorKind: classified.errorKind,
    retryAfterMs: classified.retryAfterMs,
  };
}

export function tailText(text: string, maxChars = 400): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return trimmed.slice(trimmed.length - maxChars);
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

export function isBinaryOnPath(binaryName: string, pathEnv = process.env.PATH ?? ""): boolean {
  if (!pathEnv) return false;
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    if (isExecutableFile(path.join(dir, binaryName))) {
      return true;
    }
  }
  return false;
}

export function resolveToolProgram(
  defaultBinary: string,
  configuredProgram?: string,
  options?: { pathEnv?: string; fallbackPaths?: string[] },
): string {
  const trimmed = configuredProgram?.trim();
  if (trimmed && trimmed !== defaultBinary) {
    return trimmed;
  }
  const pathEnv = options?.pathEnv ?? process.env.PATH ?? "";
  if (isBinaryOnPath(defaultBinary, pathEnv)) {
    return defaultBinary;
  }
  const fallbacks = options?.fallbackPaths ?? [
    path.resolve(AGENTS_DIR, "../../../.tools/node_modules/.bin", defaultBinary),
    path.resolve(AGENTS_DIR, "../../.tools/node_modules/.bin", defaultBinary),
  ];
  for (const candidate of fallbacks) {
    if (isExecutableFile(candidate)) {
      return candidate;
    }
  }
  return defaultBinary;
}
