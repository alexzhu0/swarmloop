import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import type { ProfileRegistry } from "../adapters/agents/registry.ts";
import { classifyDriverError, reapOrphanedTurnProcesses } from "../adapters/agents/types.ts";
import { hasTurnAuthoredBoardAction } from "../kernel/query.ts";
import type { SwarmState, TurnErrorKind } from "../kernel/types.ts";
import { SwarmHttpClient, type ClaimedJob } from "../protocol/client.ts";
import {
  buildTurnPrompt,
  parseTurnReceipt,
  writeTurnContextFile,
} from "../protocol/receipt.ts";
import { getWorkspaceGitSummary } from "../workspace/git-worktree.ts";
import type { SandboxMode } from "../workspace/sandbox.ts";
import { TurnStreamPublisher } from "./stream-publisher.ts";

export interface PullWorkerOptions {
  apiUrl: string;
  token?: string;
  operatorToken?: string;
  registry: ProfileRegistry;
  workerId?: string;
  stateDir?: string;
  swarmId?: string;
  memberName?: string;
  profiles?: string[];
  sameProfileForkSupported?: boolean;
  maxConcurrentJobs?: number;
  pollIntervalMs?: number;
  leaseMs?: number;
  heartbeatIntervalMs?: number;
  defaultCooldownMs?: number;
  quotaCooldownMs?: number;
  crashBackoffMs?: number;
  maxCrashRetries?: number;
  maxStopHookRetries?: number;
  sandboxMode?: SandboxMode;
  keepProcessAlive?: boolean;
  onLog?: (msg: string) => void;
  onHeartbeat?: (info: { jobId: string; leaseExpiresAtMs: number }) => void;
}

export interface PullWorkerStats {
  workerId: string;
  claimed: number;
  completed: number;
  failed: number;
  heartbeatsSent: number;
  leaseLosses: number;
  stopHookRejections: number;
  activeJobs: number;
}

interface ActiveJobEntry {
  job: ClaimedJob;
  controller: AbortController;
  abortReason?: "shutdown" | "lease_lost";
  promise: Promise<void>;
}

function countPriorStopHookRejections(
  swarm: SwarmState,
  memberName: string,
  currentTurnId: string,
): number {
  const memberTurns = Object.values(swarm.turns)
    .filter((t) => t.memberName === memberName && t.turnId !== currentTurnId && t.status !== "claimed")
    .sort((a, b) => (b.finishedAtMs ?? b.startedAtMs) - (a.finishedAtMs ?? a.startedAtMs));
  let count = 0;
  for (const t of memberTurns) {
    if (t.status === "failed" && t.error && t.error.includes("STOP_HOOK_REJECTED")) {
      count += 1;
    } else {
      break;
    }
  }
  return count;
}

function getHttpErrorCode(err: unknown): string | undefined {
  if (err && typeof err === "object" && "code" in err) {
    const code = (err as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

function getHttpStatusCode(err: unknown): number | undefined {
  if (err && typeof err === "object" && "statusCode" in err) {
    const status = (err as { statusCode?: unknown }).statusCode;
    return typeof status === "number" ? status : undefined;
  }
  return undefined;
}

export class SwarmPullWorker {
  readonly workerId: string;
  private readonly apiUrl: string;
  private readonly registry: ProfileRegistry;
  private readonly stateDir: string;
  private readonly swarmId?: string;
  private readonly memberName?: string;
  private readonly profiles?: string[];
  private readonly sameProfileForkSupported: boolean;
  private readonly maxConcurrentJobs: number;
  private readonly pollIntervalMs: number;
  private readonly leaseMs: number;
  private readonly heartbeatIntervalMs: number;
  private readonly defaultCooldownMs: number;
  private readonly quotaCooldownMs: number;
  private readonly crashBackoffMs: number;
  private readonly maxCrashRetries: number;
  private readonly maxStopHookRetries: number;
  private readonly sandboxMode: SandboxMode;
  private readonly keepProcessAlive: boolean;
  private readonly onLog: (msg: string) => void;
  private readonly onHeartbeat?: (info: { jobId: string; leaseExpiresAtMs: number }) => void;

  private readonly client: SwarmHttpClient;
  private readonly activeJobs: Map<string, ActiveJobEntry>;
  private readonly inFlightClaims: Set<Promise<unknown>>;
  private readonly stopHookRejectionsByMember: Map<string, number>;
  private started: boolean;
  private stopping: boolean;
  private polling: boolean;
  private pollTimer?: ReturnType<typeof setTimeout>;

  private claimedCount: number;
  private completedCount: number;
  private failedCount: number;
  private heartbeatsSent: number;
  private leaseLosses: number;
  private stopHookRejectionCount: number;

  constructor(options: PullWorkerOptions) {
    this.apiUrl = options.apiUrl.replace(/\/+$/, "");
    this.registry = options.registry;
    this.workerId =
      options.workerId?.trim() ||
      `worker-${os.hostname()}-${process.pid}-${crypto.randomBytes(3).toString("hex")}`;
    this.stateDir = path.resolve(
      options.stateDir ?? path.join(os.tmpdir(), `swarmloop-worker-${this.workerId}`),
    );
    this.swarmId = options.swarmId;
    this.memberName = options.memberName;
    this.profiles = options.profiles && options.profiles.length > 0 ? options.profiles.slice() : undefined;
    this.sameProfileForkSupported =
      options.sameProfileForkSupported ?? this.inferForkSupport();
    this.maxConcurrentJobs = Math.max(1, options.maxConcurrentJobs ?? 4);
    this.pollIntervalMs = Math.max(10, options.pollIntervalMs ?? 250);
    this.leaseMs = Math.min(600_000, Math.max(1_000, options.leaseMs ?? 60_000));
    this.heartbeatIntervalMs =
      options.heartbeatIntervalMs !== undefined
        ? Math.max(0, options.heartbeatIntervalMs)
        : Math.max(250, Math.floor(this.leaseMs / 3));
    this.defaultCooldownMs = options.defaultCooldownMs ?? 60_000;
    this.quotaCooldownMs = options.quotaCooldownMs ?? 1_800_000;
    this.crashBackoffMs = options.crashBackoffMs ?? 5_000;
    this.maxCrashRetries = options.maxCrashRetries ?? 2;
    this.maxStopHookRetries = options.maxStopHookRetries ?? 2;
    this.sandboxMode = options.sandboxMode ?? "auto";
    this.keepProcessAlive = options.keepProcessAlive ?? false;
    this.onLog = options.onLog ?? (() => {});
    this.onHeartbeat = options.onHeartbeat;

    this.client = new SwarmHttpClient({
      apiUrl: this.apiUrl,
      token: options.token ?? options.operatorToken,
    });
    this.activeJobs = new Map();
    this.inFlightClaims = new Set();
    this.stopHookRejectionsByMember = new Map();
    this.started = false;
    this.stopping = false;
    this.polling = false;

    this.claimedCount = 0;
    this.completedCount = 0;
    this.failedCount = 0;
    this.heartbeatsSent = 0;
    this.leaseLosses = 0;
    this.stopHookRejectionCount = 0;
  }

  private inferForkSupport(): boolean {
    if (!this.profiles || this.profiles.length !== 1) return false;
    try {
      return Boolean(this.registry.resolve(this.profiles[0]).adapter.supportsSameProfileFork);
    } catch {
      return false;
    }
  }

  start(): void {
    if (this.started) return;
    this.stopping = false;
    this.started = true;
    void reapOrphanedTurnProcesses(this.stateDir, {
      swarmId: this.swarmId,
      memberName: this.memberName,
    }).catch(() => {});
    this.scheduleNextPoll(0);
  }

  async stop(): Promise<void> {
    if (!this.started && this.activeJobs.size === 0 && this.inFlightClaims.size === 0) return;
    this.started = false;
    this.stopping = true;
    if (this.pollTimer !== undefined) {
      clearTimeout(this.pollTimer);
      this.pollTimer = undefined;
    }
    if (this.inFlightClaims.size > 0) {
      await Promise.allSettled(Array.from(this.inFlightClaims));
    }
    const pending: Promise<void>[] = [];
    for (const entry of this.activeJobs.values()) {
      entry.abortReason = "shutdown";
      entry.controller.abort();
      pending.push(entry.promise);
    }
    if (pending.length > 0) {
      await Promise.allSettled(pending);
    }
    this.activeJobs.clear();
  }

  getActiveJobCount(): number {
    return this.activeJobs.size;
  }

  getStats(): PullWorkerStats {
    return {
      workerId: this.workerId,
      claimed: this.claimedCount,
      completed: this.completedCount,
      failed: this.failedCount,
      heartbeatsSent: this.heartbeatsSent,
      leaseLosses: this.leaseLosses,
      stopHookRejections: this.stopHookRejectionCount,
      activeJobs: this.activeJobs.size,
    };
  }

  private scheduleNextPoll(delayMs: number): void {
    if (!this.started) return;
    if (this.pollTimer !== undefined) {
      clearTimeout(this.pollTimer);
      this.pollTimer = undefined;
    }
    this.pollTimer = setTimeout(() => {
      this.pollTimer = undefined;
      void this.pollLoopTick();
    }, Math.max(0, delayMs));
    if (!this.keepProcessAlive) {
      this.pollTimer.unref?.();
    }
  }

  private async pollLoopTick(): Promise<void> {
    if (!this.started) return;
    if (this.polling) return;
    this.polling = true;
    let claimedAny = false;
    try {
      while (this.started && this.activeJobs.size < this.maxConcurrentJobs) {
        const claimed = await this.claimOneJob();
        if (!claimed) break;
        claimedAny = true;
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.onLog(`poll error: ${msg}`);
    } finally {
      this.polling = false;
      if (this.started) {
        this.scheduleNextPoll(claimedAny && this.activeJobs.size < this.maxConcurrentJobs ? 0 : this.pollIntervalMs);
      }
    }
  }

  async pollOnce(): Promise<boolean> {
    if (this.activeJobs.size >= this.maxConcurrentJobs) return false;
    return await this.claimOneJob();
  }

  private async claimOneJob(): Promise<boolean> {
    if (this.stopping) return false;
    const registeredProfiles = this.registry.list().map((p) => p.id);
    const effectiveProfiles =
      this.profiles ?? (registeredProfiles.length > 0 ? registeredProfiles : undefined);
    const claimPromise = this.client.claimJob({
      workerId: this.workerId,
      swarmId: this.swarmId,
      memberName: this.memberName,
      profiles: effectiveProfiles,
      leaseMs: this.leaseMs,
      sameProfileForkSupported: this.sameProfileForkSupported,
    });
    this.inFlightClaims.add(claimPromise);
    let res: Awaited<typeof claimPromise>;
    try {
      res = await claimPromise;
    } finally {
      this.inFlightClaims.delete(claimPromise);
    }
    if (!res.job) return false;

    const job = res.job;
    if (this.stopping) {
      const releaseClient = new SwarmHttpClient({ apiUrl: this.apiUrl, token: job.turnToken });
      try {
        await releaseClient.failJob(job.jobId, {
          workerId: this.workerId,
          error: "worker_shutdown",
          errorKind: "fatal_crash",
          rewindCursor: true,
          resetState: "waiting",
        });
      } catch {
        // best-effort lease release on shutdown
      }
      return false;
    }

    this.claimedCount += 1;
    const controller = new AbortController();
    const entry: ActiveJobEntry = {
      job,
      controller,
      promise: Promise.resolve(),
    };
    const promise = this.executeJob(job, entry).finally(() => {
      this.activeJobs.delete(job.jobId);
      if (this.started && !this.stopping) {
        this.scheduleNextPoll(0);
      }
    });
    entry.promise = promise;
    this.activeJobs.set(job.jobId, entry);
    return true;
  }

  private async reportFailure(params: {
    job: ClaimedJob;
    jobClient: SwarmHttpClient;
    consecutiveFailures: number;
    error: string;
    errorKind: TurnErrorKind;
    retryAfterMs?: number;
  }): Promise<void> {
    const { job, jobClient, consecutiveFailures, error, errorKind, retryAfterMs } = params;
    let alreadyAuthored = false;
    try {
      const freshSwarm = await jobClient.getSwarm(job.swarmId);
      alreadyAuthored = hasTurnAuthoredBoardAction(freshSwarm, job.turnId);
    } catch {
      // fallback to false if swarm fetch fails
    }

    const nowMs = Date.now();
    const profileCfg = this.registry.getProfile(job.profile);

    if (errorKind === "rate_limit" || errorKind === "quota_exhausted") {
      const cooldownDuration =
        retryAfterMs ??
        profileCfg?.cooldownMs ??
        (errorKind === "quota_exhausted" ? this.quotaCooldownMs : this.defaultCooldownMs);
      await jobClient.failJob(job.jobId, {
        workerId: this.workerId,
        error,
        errorKind,
        rewindCursor: !alreadyAuthored,
        limitedUntilMs: nowMs + cooldownDuration,
        resetState: "waiting",
      });
      this.failedCount += 1;
      return;
    }

    const nextFailures = consecutiveFailures + 1;
    if (nextFailures <= this.maxCrashRetries) {
      const backoffMs = this.crashBackoffMs * Math.pow(2, Math.min(3, nextFailures - 1));
      await jobClient.failJob(job.jobId, {
        workerId: this.workerId,
        error,
        errorKind,
        rewindCursor: !alreadyAuthored,
        limitedUntilMs: nowMs + backoffMs,
        resetState: "waiting",
      });
      this.failedCount += 1;
      return;
    }

    await jobClient.failJob(job.jobId, {
      workerId: this.workerId,
      error,
      errorKind,
      rewindCursor: false,
      resetState: "stopped",
    });
    this.failedCount += 1;
  }

  private async releaseJobOnShutdown(job: ClaimedJob, jobClient: SwarmHttpClient): Promise<void> {
    let alreadyAuthored = false;
    try {
      const freshSwarm = await jobClient.getSwarm(job.swarmId);
      alreadyAuthored = hasTurnAuthoredBoardAction(freshSwarm, job.turnId);
    } catch {
      // ignore if server is unreachable during shutdown
    }
    try {
      await jobClient.failJob(job.jobId, {
        workerId: this.workerId,
        error: "worker_shutdown",
        errorKind: "fatal_crash",
        rewindCursor: !alreadyAuthored,
        resetState: "waiting",
      });
    } catch {
      // ignore if server already closed or lease already released
    }
  }

  private async executeJob(job: ClaimedJob, entry: ActiveJobEntry): Promise<void> {
    const controller = entry.controller;
    const signal = controller.signal;
    const jobClient = new SwarmHttpClient({ apiUrl: this.apiUrl, token: job.turnToken });
    const streamPublisher = new TurnStreamPublisher({
      client: jobClient,
      jobId: job.jobId,
      workerId: this.workerId,
      onError: (err) => {
        this.onLog(
          `job ${job.jobId} stream error: ${err instanceof Error ? err.message : String(err)}`,
        );
      },
    });

    let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
    let heartbeatInFlight = false;

    if (this.heartbeatIntervalMs > 0) {
      heartbeatTimer = setInterval(() => {
        if (signal.aborted || heartbeatInFlight) return;
        heartbeatInFlight = true;
        void jobClient
          .heartbeatJob(job.jobId, {
            workerId: this.workerId,
            leaseMs: this.leaseMs,
          })
          .then((hb) => {
            this.heartbeatsSent += 1;
            this.onHeartbeat?.({ jobId: job.jobId, leaseExpiresAtMs: hb.leaseExpiresAtMs });
          })
          .catch((err) => {
            const status = getHttpStatusCode(err);
            const code = getHttpErrorCode(err);
            if (
              status === 404 ||
              status === 403 ||
              status === 401 ||
              code === "TURN_NOT_FOUND" ||
              code === "INVALID_TURN_TOKEN" ||
              code === "FORBIDDEN_ACTION" ||
              code === "UNAUTHORIZED"
            ) {
              this.leaseLosses += 1;
              entry.abortReason = "lease_lost";
              this.onLog(
                `job ${job.jobId} (@${job.memberName}) lost lease (${code ?? status}); aborting local execution`,
              );
              controller.abort();
            } else {
              this.onLog(
                `job ${job.jobId} heartbeat error: ${err instanceof Error ? err.message : String(err)}`,
              );
            }
          })
          .finally(() => {
            heartbeatInFlight = false;
          });
      }, this.heartbeatIntervalMs);
      heartbeatTimer.unref?.();
    }

    let consecutiveFailures = 0;
    let priorStopHookRejections = 0;
    try {
      const swarm: SwarmState = await jobClient.getSwarm(job.swarmId);
      if (signal.aborted) {
        if (entry.abortReason === "shutdown") {
          await this.releaseJobOnShutdown(job, jobClient);
        }
        return;
      }

      const member = swarm.members[job.memberName];
      const turn = swarm.turns[job.turnId];
      if (!member || !turn || member.state === "killed" || turn.status !== "claimed") {
        return;
      }
      consecutiveFailures = member.consecutiveFailures ?? 0;
      priorStopHookRejections = countPriorStopHookRejections(swarm, member.name, turn.turnId);

      const { profile, adapter } = this.registry.resolve(job.profile);
      const workspaceSummary = getWorkspaceGitSummary(job.workspacePath, {
        rootWorkspace: swarm.rootWorkspace,
        branchName: member.branchName,
        mode: member.workspaceMode,
      });
      const contextFile = writeTurnContextFile({
        stateDir: this.stateDir,
        swarm,
        member,
        turn,
        unreadPosts: job.unreadPosts,
        workspaceSummary,
      });

      const prompt = buildTurnPrompt({
        swarm,
        member,
        turn,
        unreadPosts: job.unreadPosts,
        contextFile,
        workspaceSummary,
      });

      const forkSource =
        member.forkFrom && member.turnCount === 0 ? swarm.members[member.forkFrom] : undefined;
      const forkSessionRef =
        forkSource && forkSource.profile === member.profile ? forkSource.sessionRef : null;

      await reapOrphanedTurnProcesses(this.stateDir, {
        swarmId: job.swarmId,
        memberName: job.memberName,
      }).catch(() => {});

      const output = await adapter.runTurn({
        swarmId: job.swarmId,
        turnId: job.turnId,
        memberName: job.memberName,
        role: member.role,
        archetype: member.archetype ?? job.archetype,
        profile,
        cwd: job.workspacePath,
        rootWorkspace: swarm.rootWorkspace,
        workspaceMode: member.workspaceMode,
        branchName: member.branchName,
        sandboxMode: this.sandboxMode,
        stateDir: this.stateDir,
        prompt,
        contextFile,
        apiUrl: this.apiUrl,
        turnToken: job.turnToken,
        model: job.model,
        sessionRef: member.sessionRef,
        sessionRotationCount: member.sessionRotationCount,
        forkSessionRef,
        onStream: (chunk) => streamPublisher.push(chunk),
        signal,
      });

      if (signal.aborted) {
        if (entry.abortReason === "shutdown") {
          await this.releaseJobOnShutdown(job, jobClient);
        }
        return;
      }

      await streamPublisher.flush();

      if (output.error) {
        const classified =
          output.errorKind !== undefined
            ? { errorKind: output.errorKind, retryAfterMs: output.retryAfterMs }
            : classifyDriverError({ error: output.error });
        await this.reportFailure({
          job,
          jobClient,
          consecutiveFailures,
          error: output.error,
          errorKind: classified.errorKind,
          retryAfterMs: classified.retryAfterMs,
        });
        return;
      }

      const parsed = parseTurnReceipt(output.text ?? "");
      let receiptPostedOrAsked = false;
      let finalPost: { body: string } | undefined;
      let completeSwarmSummary: string | undefined;

      if (parsed.hasReceipt && parsed.receipt) {
        const ops = parsed.receipt;
        if (ops.title) {
          await jobClient.action(job.swarmId, { action: "title", title: ops.title });
        }
        if (ops.add) {
          for (const addItem of ops.add) {
            await jobClient.action(job.swarmId, {
              action: "add",
              name: addItem.name,
              archetype: addItem.archetype,
              profile: addItem.profile,
              model: addItem.model,
              brief: addItem.brief,
              workspace: addItem.workspace,
              fork: addItem.fork,
              owns: addItem.owns,
              n: addItem.n,
              tasks: addItem.tasks,
            });
            receiptPostedOrAsked = true;
          }
        }
        if (ops.model) {
          for (const sw of ops.model) {
            await jobClient.action(job.swarmId, {
              action: "model",
              name: sw.name,
              profile: sw.profile,
              model: sw.model,
              reason: sw.reason,
            });
          }
        }
        if (ops.kill) {
          for (const k of ops.kill) {
            await jobClient.action(job.swarmId, {
              action: "kill",
              name: k.name,
              merge: k.merge,
              discard: k.discard,
              reason: k.reason,
              verifyCommand: k.verifyCommand,
            });
          }
        }
        if (ops.ask) {
          for (const card of ops.ask) {
            await jobClient.action(job.swarmId, {
              action: "ask",
              key: card.key,
              title: card.title,
              text: card.text,
              options: card.options,
            });
            receiptPostedOrAsked = true;
          }
        }
        if (ops.post) {
          finalPost = { body: ops.post };
          receiptPostedOrAsked = true;
        }
        if (ops.complete) {
          completeSwarmSummary = ops.complete;
          receiptPostedOrAsked = true;
        }
      }

      if (!receiptPostedOrAsked && parsed.cleanText.length > 0) {
        const freshSwarm = await jobClient.getSwarm(job.swarmId);
        const alreadyActed = hasTurnAuthoredBoardAction(freshSwarm, job.turnId);
        if (!alreadyActed) {
          finalPost = { body: parsed.cleanText };
        }
      }

      if (signal.aborted) {
        if (entry.abortReason === "shutdown") {
          await this.releaseJobOnShutdown(job, jobClient);
        }
        return;
      }

      await jobClient.completeJob(job.jobId, {
        workerId: this.workerId,
        summary: parsed.cleanText.slice(0, 140) || "completed",
        sessionRef: output.sessionRef,
        usage: output.usage,
        ...(finalPost ? { finalPost } : {}),
        ...(completeSwarmSummary ? { completeSwarmSummary } : {}),
      });
      this.stopHookRejectionsByMember.delete(`${job.swarmId}:${job.memberName}`);
      this.completedCount += 1;
    } catch (err) {
      if (signal.aborted) {
        if (entry.abortReason === "shutdown") {
          await this.releaseJobOnShutdown(job, jobClient);
        }
        return;
      }
      const code = getHttpErrorCode(err);
      const message = err instanceof Error ? err.message : String(err);
      this.onLog(`job ${job.jobId} (@${job.memberName}) error: ${message}`);

      if (
        code !== "TURN_NOT_FOUND" &&
        code !== "INVALID_TURN_TOKEN" &&
        code !== "FORBIDDEN_ACTION"
      ) {
        await streamPublisher.flush().catch(() => {});
      }

      if (code === "STOP_HOOK_REJECTED") {
        this.stopHookRejectionCount += 1;
        const key = `${job.swarmId}:${job.memberName}`;
        const localPrev = this.stopHookRejectionsByMember.get(key) ?? 0;
        const rejections = Math.max(localPrev, priorStopHookRejections) + 1;
        this.stopHookRejectionsByMember.set(key, rejections);
        try {
          if (rejections <= this.maxStopHookRetries) {
            await jobClient.failJob(job.jobId, {
              workerId: this.workerId,
              error: `STOP_HOOK_REJECTED (${rejections}/${this.maxStopHookRetries}): ${message}`,
              errorKind: "fatal_crash",
              rewindCursor: true,
              resetState: "waiting",
            });
          } else {
            this.stopHookRejectionsByMember.delete(key);
            await jobClient.failJob(job.jobId, {
              workerId: this.workerId,
              error: `STOP_HOOK_REJECTED (escalated after ${rejections} attempts): ${message}`,
              errorKind: "fatal_crash",
              rewindCursor: false,
              resetState: "stopped",
            });
          }
          this.failedCount += 1;
        } catch (failErr) {
          this.onLog(
            `job ${job.jobId} failed to report stop-hook rejection: ${failErr instanceof Error ? failErr.message : String(failErr)}`,
          );
        }
        return;
      }

      if (
        code === "TURN_NOT_FOUND" ||
        code === "INVALID_TURN_TOKEN" ||
        code === "FORBIDDEN_ACTION"
      ) {
        return;
      }

      const classified = classifyDriverError({ error: message });
      try {
        await this.reportFailure({
          job,
          jobClient,
          consecutiveFailures,
          error: message,
          errorKind: classified.errorKind,
          retryAfterMs: classified.retryAfterMs,
        });
      } catch (failErr) {
        this.onLog(
          `job ${job.jobId} failed to report failure: ${failErr instanceof Error ? failErr.message : String(failErr)}`,
        );
      }
    } finally {
      streamPublisher.stop();
      if (heartbeatTimer !== undefined) {
        clearInterval(heartbeatTimer);
      }
    }
  }
}
