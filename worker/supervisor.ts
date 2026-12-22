import crypto from "node:crypto";
import {
  getNextCooldownExpiryMs,
  hasTurnAuthoredBoardAction,
  isPostVisibleToMember,
  listReadyMembers,
} from "../kernel/query.ts";
import { type EventSourcedStore, hashTurnToken } from "../kernel/store.ts";
import type { LedgerEvent, SwarmState, TurnErrorKind, TurnRecord } from "../kernel/types.ts";
import { SwarmHttpClient } from "../protocol/client.ts";
import {
  buildTurnPrompt,
  parseTurnReceipt,
  writeTurnContextFile,
} from "../protocol/receipt.ts";
import { getWorkspaceGitSummary } from "../workspace/git-worktree.ts";
import type { SandboxMode } from "../workspace/sandbox.ts";
import type { ProfileRegistry } from "../adapters/agents/registry.ts";
import { classifyDriverError, reapOrphanedTurnProcesses } from "../adapters/agents/types.ts";
import type { ChannelNotifier } from "../adapters/channels/desktop.ts";
import { evaluateTurnStopHooks, isDoneClaimText } from "./stop-hooks.ts";
import { TurnStreamPublisher } from "./stream-publisher.ts";

export interface SupervisorOptions {
  store: EventSourcedStore;
  registry: ProfileRegistry;
  apiUrl: string;
  maxConcurrentTurns?: number;
  stallPollMs?: number;
  defaultCooldownMs?: number;
  quotaCooldownMs?: number;
  crashBackoffMs?: number;
  maxCrashRetries?: number;
  maxStopHookRetries?: number;
  turnLeaseMs?: number;
  heartbeatIntervalMs?: number;
  enableStopHooks?: boolean;
  sandboxMode?: SandboxMode;
  channels?: ChannelNotifier[];
  onLog?: (msg: string) => void;
}

export class SwarmSupervisor {
  private readonly store: EventSourcedStore;
  private readonly registry: ProfileRegistry;
  private readonly apiUrl: string;
  private readonly maxConcurrentTurns: number;
  private readonly stallPollMs: number;
  private readonly defaultCooldownMs: number;
  private readonly quotaCooldownMs: number;
  private readonly crashBackoffMs: number;
  private readonly maxCrashRetries: number;
  private readonly maxStopHookRetries: number;
  private readonly turnLeaseMs: number;
  private readonly heartbeatIntervalMs: number;
  private readonly enableStopHooks: boolean;
  private readonly sandboxMode: SandboxMode;
  private readonly channels: ChannelNotifier[];
  private readonly onLog: (msg: string) => void;

  private activeTurns: Map<string, { controller: AbortController; swarmId: string; memberName: string }>;
  private profileCooldowns: Map<string, number>;
  private cooldownTimers: Map<string, ReturnType<typeof setTimeout>>;
  private stopHookRejections: Map<string, number>;
  private crashFailoverVisited: Map<string, Set<string>>;
  private unsubscribe?: () => void;
  private stallTimer?: ReturnType<typeof setInterval>;
  private started: boolean;
  private pumping: boolean;
  private pumpQueued: boolean;

  constructor(options: SupervisorOptions) {
    this.store = options.store;
    this.registry = options.registry;
    this.apiUrl = options.apiUrl;
    this.maxConcurrentTurns = options.maxConcurrentTurns ?? 6;
    this.stallPollMs = options.stallPollMs ?? 1000;
    this.defaultCooldownMs = options.defaultCooldownMs ?? 60_000;
    this.quotaCooldownMs = options.quotaCooldownMs ?? 1_800_000;
    this.crashBackoffMs = options.crashBackoffMs ?? 5_000;
    this.maxCrashRetries = options.maxCrashRetries ?? 2;
    this.maxStopHookRetries = options.maxStopHookRetries ?? 2;
    this.turnLeaseMs = options.turnLeaseMs ?? 60_000;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? 20_000;
    this.enableStopHooks = options.enableStopHooks ?? true;
    this.sandboxMode = options.sandboxMode ?? "auto";
    this.channels = options.channels ?? [];
    this.onLog = options.onLog ?? (() => {});

    this.activeTurns = new Map();
    this.profileCooldowns = new Map();
    this.cooldownTimers = new Map();
    this.stopHookRejections = new Map();
    this.crashFailoverVisited = new Map();
    this.started = false;
    this.pumping = false;
    this.pumpQueued = false;
  }

  start(): void {
    if (this.started) return;
    this.started = true;

    this.store.recoverOrphanedTurns();
    void reapOrphanedTurnProcesses(this.store.stateDir).catch(() => {});

    this.unsubscribe = this.store.subscribe((events) => {
      for (const ev of events) {
        if (ev.type === "CardAsked") {
          for (const ch of this.channels) {
            Promise.resolve(ch.notifyCard(ev.payload.card, this.apiUrl)).catch((err) => {
              this.onLog(`channel notify error: ${err instanceof Error ? err.message : String(err)}`);
            });
          }
        } else if (ev.type === "MemberKilled") {
          for (const [, active] of this.activeTurns) {
            if (active.swarmId === ev.swarmId && active.memberName === ev.payload.memberName) {
              active.controller.abort();
            }
          }
        }
      }
      this.schedulePump();
    });

    this.stallTimer = setInterval(() => {
      this.checkAllSwarmsForStall();
    }, this.stallPollMs);
    this.stallTimer.unref?.();

    this.schedulePump();
  }

  async stop(): Promise<void> {
    if (!this.started) return;
    this.started = false;
    if (this.unsubscribe) {
      this.unsubscribe();
      this.unsubscribe = undefined;
    }
    if (this.stallTimer) {
      clearInterval(this.stallTimer);
      this.stallTimer = undefined;
    }
    for (const timer of this.cooldownTimers.values()) {
      clearTimeout(timer);
    }
    this.cooldownTimers.clear();
    for (const [, active] of this.activeTurns) {
      active.controller.abort();
    }
    this.activeTurns.clear();
    this.crashFailoverVisited.clear();
  }

  getActiveTurnCount(): number {
    return this.activeTurns.size;
  }

  getProfileCooldownUntil(profileId: string): number | undefined {
    const until = this.profileCooldowns.get(profileId);
    if (until !== undefined && until <= Date.now()) {
      this.profileCooldowns.delete(profileId);
      return undefined;
    }
    return until;
  }

  private scheduleWakeupAt(key: string, targetMs: number): void {
    if (!this.started) return;
    const prev = this.cooldownTimers.get(key);
    if (prev) clearTimeout(prev);

    const delay = Math.max(10, targetMs - Date.now() + 5);
    const timer = setTimeout(() => {
      this.cooldownTimers.delete(key);
      this.schedulePump();
    }, delay);
    timer.unref?.();
    this.cooldownTimers.set(key, timer);
  }

  private resolveAvailableFallback(
    profileId: string,
    nowMs: number,
    excludeProfiles?: ReadonlySet<string>,
  ): string | null {
    const visited = new Set<string>([profileId]);
    if (excludeProfiles) {
      for (const p of excludeProfiles) visited.add(p);
    }
    let cursor = this.registry.getProfile(profileId)?.fallbackProfile;
    while (cursor) {
      if (visited.has(cursor)) return null;
      visited.add(cursor);
      const candidate = this.registry.getProfile(cursor);
      if (!candidate) return null;
      const limitedUntil = this.profileCooldowns.get(candidate.id);
      if (limitedUntil === undefined || limitedUntil <= nowMs) {
        return candidate.id;
      }
      cursor = candidate.fallbackProfile;
    }
    return null;
  }

  private checkAllSwarmsForStall(): void {
    if (!this.started) return;
    const nowMs = Date.now();
    const state = this.store.getState();
    for (const swarm of Object.values(state.swarms)) {
      this.store.dispatch(
        {
          type: "ExpireStaleLeases",
          swarmId: swarm.swarmId,
        },
        { nowMs },
      );

      if (swarm.status !== "active") continue;

      const nextCooldown = getNextCooldownExpiryMs(swarm, nowMs);
      if (nextCooldown !== null) {
        this.scheduleWakeupAt(`swarm:${swarm.swarmId}`, nextCooldown);
      }

      this.store.dispatch(
        {
          type: "CheckQuiescenceStall",
          swarmId: swarm.swarmId,
        },
        { nowMs },
      );
    }
  }

  private schedulePump(): void {
    if (!this.started) return;
    if (this.pumping) {
      this.pumpQueued = true;
      return;
    }
    queueMicrotask(() => this.pump());
  }

  private pump(): void {
    if (!this.started) return;
    this.pumping = true;
    try {
      const nowMs = Date.now();
      const state = this.store.getState();
      for (const swarm of Object.values(state.swarms)) {
        if (swarm.status !== "active") continue;
        if (this.activeTurns.size >= this.maxConcurrentTurns) break;

        const nextCooldown = getNextCooldownExpiryMs(swarm, nowMs);
        if (nextCooldown !== null) {
          this.scheduleWakeupAt(`swarm:${swarm.swarmId}`, nextCooldown);
        }

        const ready = listReadyMembers(swarm, nowMs);
        for (const memberName of ready) {
          if (this.activeTurns.size >= this.maxConcurrentTurns) break;
          this.tryClaimAndRun(swarm.swarmId, memberName, nowMs);
        }
      }
    } finally {
      this.pumping = false;
      if (this.pumpQueued && this.started) {
        this.pumpQueued = false;
        this.schedulePump();
      }
    }
  }

  private tryClaimAndRun(swarmId: string, memberName: string, nowMs: number): void {
    let swarm = this.store.getState().swarms[swarmId];
    if (!swarm) return;
    let member = swarm.members[memberName];
    if (!member) return;

    // Respect profile-level cooldowns before spawning another request against a rate-limited provider
    const profileLimitedUntil = this.profileCooldowns.get(member.profile);
    if (profileLimitedUntil !== undefined && profileLimitedUntil > nowMs) {
      const fallbackId = this.resolveAvailableFallback(member.profile, nowMs);
      if (fallbackId) {
        this.store.dispatch(
          {
            type: "SwitchModel",
            swarmId,
            actor: "kernel",
            targetName: member.name,
            profile: fallbackId,
            reason: `proactive failover while '${member.profile}' is cooling down`,
          },
          { nowMs },
        );
        swarm = this.store.getState().swarms[swarmId];
        member = swarm?.members[memberName];
        if (!member) return;
      } else {
        this.scheduleWakeupAt(`profile:${member.profile}`, profileLimitedUntil);
        return;
      }
    } else if (profileLimitedUntil !== undefined) {
      this.profileCooldowns.delete(member.profile);
    }

    let sameProfileForkSupported = false;
    try {
      const resolved = this.registry.resolve(member.profile);
      sameProfileForkSupported = Boolean(resolved.adapter.supportsSameProfileFork);
    } catch {
      sameProfileForkSupported = false;
    }

    const turnToken = crypto.randomBytes(24).toString("hex");
    const turnTokenHash = hashTurnToken(turnToken);

    const events: LedgerEvent[] = this.store.dispatch(
      {
        type: "ClaimNextTurn",
        swarmId,
        memberName,
        turnTokenHash,
        sameProfileForkSupported,
        leaseMs: this.turnLeaseMs,
        workerId: "supervisor",
      },
      { nowMs },
    );

    const claimed = events.find((e) => e.type === "TurnClaimed");
    if (!claimed || claimed.type !== "TurnClaimed") return;

    const turn = claimed.payload.turn;
    const controller = new AbortController();
    this.activeTurns.set(turn.turnId, { controller, swarmId, memberName });

    void this.executeTurn(swarmId, turn, turnToken, controller.signal).finally(() => {
      this.activeTurns.delete(turn.turnId);
      this.schedulePump();
    });
  }

  private handleTurnFailure(params: {
    swarmId: string;
    turn: TurnRecord;
    memberName: string;
    profileId: string;
    consecutiveFailures: number;
    error: string;
    errorKind: TurnErrorKind;
    retryAfterMs?: number;
  }): void {
    const nowMs = Date.now();
    const { swarmId, turn, memberName, profileId, error, errorKind, retryAfterMs } = params;
    const swarmNow = this.store.getState().swarms[swarmId];
    const memberNow = swarmNow?.members[memberName];
    if (!swarmNow || !memberNow || memberNow.state === "killed") {
      return;
    }
    const alreadyAuthored = hasTurnAuthoredBoardAction(swarmNow, turn.turnId);
    const profileCfg = this.registry.getProfile(profileId);

    if (errorKind === "rate_limit" || errorKind === "quota_exhausted") {
      const cooldownDuration =
        retryAfterMs ??
        profileCfg?.cooldownMs ??
        (errorKind === "quota_exhausted" ? this.quotaCooldownMs : this.defaultCooldownMs);
      const limitedUntilMs = nowMs + cooldownDuration;
      this.profileCooldowns.set(profileId, limitedUntilMs);
      this.scheduleWakeupAt(`profile:${profileId}`, limitedUntilMs);

      const fallbackId = this.resolveAvailableFallback(profileId, nowMs);
      if (fallbackId) {
        this.store.dispatch(
          {
            type: "FailTurn",
            swarmId,
            turnId: turn.turnId,
            memberName,
            error,
            errorKind,
            resetState: "waiting",
            rewindCursor: !alreadyAuthored,
          },
          { nowMs },
        );
        this.store.dispatch(
          {
            type: "SwitchModel",
            swarmId,
            actor: "kernel",
            targetName: memberName,
            profile: fallbackId,
            reason: `auto-failover from '${profileId}' due to ${errorKind}`,
          },
          { nowMs },
        );
        return;
      }

      this.store.dispatch(
        {
          type: "FailTurn",
          swarmId,
          turnId: turn.turnId,
          memberName,
          error,
          errorKind,
          resetState: "waiting",
          rewindCursor: !alreadyAuthored,
          limitedUntilMs,
        },
        { nowMs },
      );
      this.store.dispatch(
        {
          type: "PostMessage",
          swarmId,
          actor: "kernel",
          body: `Turn ${turn.turnId} for member '${memberName}' hit ${errorKind} on profile '${profileId}'. Cursor rewound; cooling down for ${Math.ceil(cooldownDuration / 1000)}s.`,
          kind: "system_notice",
        },
        { nowMs },
      );
      this.scheduleWakeupAt(`member:${swarmId}:${memberName}`, limitedUntilMs);
      return;
    }

    // timeout or fatal_crash
    const nextFailures = params.consecutiveFailures + 1;
    const memberKey = `${swarmId}:${memberName}`;
    const visitedCrashProfiles = this.crashFailoverVisited.get(memberKey) ?? new Set<string>();
    const fallbackId = this.resolveAvailableFallback(profileId, nowMs, visitedCrashProfiles);

    if (fallbackId && nextFailures >= this.maxCrashRetries) {
      visitedCrashProfiles.add(profileId);
      this.crashFailoverVisited.set(memberKey, visitedCrashProfiles);
      this.store.dispatch(
        {
          type: "FailTurn",
          swarmId,
          turnId: turn.turnId,
          memberName,
          error,
          errorKind,
          resetState: "waiting",
          rewindCursor: !alreadyAuthored,
        },
        { nowMs },
      );
      this.store.dispatch(
        {
          type: "SwitchModel",
          swarmId,
          actor: "kernel",
          targetName: memberName,
          profile: fallbackId,
          reason: `auto-failover from '${profileId}' after ${nextFailures} ${errorKind} failure(s)`,
        },
        { nowMs },
      );
      return;
    }

    if (nextFailures <= this.maxCrashRetries) {
      const backoffMs = this.crashBackoffMs * Math.pow(2, Math.min(3, nextFailures - 1));
      const limitedUntilMs = nowMs + backoffMs;
      this.store.dispatch(
        {
          type: "FailTurn",
          swarmId,
          turnId: turn.turnId,
          memberName,
          error,
          errorKind,
          resetState: "waiting",
          rewindCursor: !alreadyAuthored,
          limitedUntilMs,
        },
        { nowMs },
      );
      this.store.dispatch(
        {
          type: "PostMessage",
          swarmId,
          actor: "kernel",
          body: `Turn ${turn.turnId} for member '${memberName}' failed [${errorKind}] (${nextFailures}/${this.maxCrashRetries}): ${error}`,
          kind: "system_notice",
        },
        { nowMs },
      );
      this.scheduleWakeupAt(`member:${swarmId}:${memberName}`, limitedUntilMs);
      return;
    }

    // Retries exhausted and no fallback available: stop retrying automatically and notify coordinator
    this.crashFailoverVisited.delete(memberKey);
    this.store.dispatch(
      {
        type: "FailTurn",
        swarmId,
        turnId: turn.turnId,
        memberName,
        error,
        errorKind,
        resetState: "stopped",
        rewindCursor: false,
      },
      { nowMs },
    );
    const triggers = turn.triggerPostSeqs.map((s) => `#${s}`).join(", ");
    const notifyTarget = memberName === "coordinator" ? "" : "@coordinator ";
    this.store.dispatch(
      {
        type: "PostMessage",
        swarmId,
        actor: "kernel",
        body: `${notifyTarget}[MEMBER FAILURE] Member '${memberName}' failed ${nextFailures} consecutive times [${errorKind}] on profile '${profileId}' while processing ${triggers || "turn"}: ${error}. Switch profile, retry, or reassign.`,
        kind: "system_notice",
      },
      { nowMs },
    );
  }

  private async executeTurn(
    swarmId: string,
    turn: TurnRecord,
    turnToken: string,
    signal: AbortSignal,
  ): Promise<void> {
    const swarmBefore = this.store.getState().swarms[swarmId];
    if (!swarmBefore) return;
    const member = swarmBefore.members[turn.memberName];
    if (!member) return;

    let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
    if (this.turnLeaseMs > 0 && this.heartbeatIntervalMs > 0) {
      heartbeatTimer = setInterval(() => {
        if (signal.aborted) return;
        try {
          this.store.dispatch({
            type: "HeartbeatTurn",
            swarmId,
            turnId: turn.turnId,
            memberName: member.name,
            leaseMs: this.turnLeaseMs,
            workerId: "supervisor",
          });
        } catch {
          // Turn may have completed or expired
        }
      }, this.heartbeatIntervalMs);
      heartbeatTimer.unref?.();
    }

    const turnClient = new SwarmHttpClient({ apiUrl: this.apiUrl, token: turnToken });
    const streamPublisher = new TurnStreamPublisher({
      client: turnClient,
      jobId: turn.turnId,
      workerId: "supervisor",
      onError: (err) => {
        this.onLog(
          `turn ${turn.turnId} stream error: ${err instanceof Error ? err.message : String(err)}`,
        );
      },
    });

    try {
      const { profile, adapter } = this.registry.resolve(member.profile);
      const unreadPosts = swarmBefore.board.filter(
        (p) =>
          p.seq > turn.boardCursorStart &&
          p.seq <= turn.boardCursorEnd &&
          isPostVisibleToMember(p, member),
      );
      const workspaceSummary = getWorkspaceGitSummary(member.workspacePath, {
        rootWorkspace: swarmBefore.rootWorkspace,
        branchName: member.branchName,
        mode: member.workspaceMode,
      });
      const contextFile = writeTurnContextFile({
        stateDir: this.store.stateDir,
        swarm: swarmBefore,
        member,
        turn,
        unreadPosts,
        workspaceSummary,
      });

      const prompt = buildTurnPrompt({
        swarm: swarmBefore,
        member,
        turn,
        unreadPosts,
        contextFile,
        workspaceSummary,
      });

      const forkSource =
        member.forkFrom && member.turnCount === 0
          ? swarmBefore.members[member.forkFrom]
          : undefined;
      const forkSessionRef =
        forkSource && forkSource.profile === member.profile
          ? forkSource.sessionRef
          : null;

      await reapOrphanedTurnProcesses(this.store.stateDir, {
        swarmId,
        memberName: member.name,
      }).catch(() => {});

      const output = await adapter.runTurn({
        swarmId,
        turnId: turn.turnId,
        memberName: member.name,
        role: member.role,
        archetype: member.archetype,
        profile,
        cwd: member.workspacePath,
        rootWorkspace: swarmBefore.rootWorkspace,
        workspaceMode: member.workspaceMode,
        branchName: member.branchName,
        sandboxMode: this.sandboxMode,
        stateDir: this.store.stateDir,
        prompt,
        contextFile,
        apiUrl: this.apiUrl,
        turnToken,
        model: member.model,
        sessionRef: member.sessionRef,
        sessionRotationCount: member.sessionRotationCount,
        forkSessionRef,
        onStream: (chunk) => streamPublisher.push(chunk),
        signal,
      });

      if (!this.started || signal.aborted) {
        return;
      }

      await streamPublisher.flush();

      if (output.error) {
        const classified =
          output.errorKind !== undefined
            ? { errorKind: output.errorKind, retryAfterMs: output.retryAfterMs }
            : classifyDriverError({ error: output.error });
        this.handleTurnFailure({
          swarmId,
          turn,
          memberName: member.name,
          profileId: member.profile,
          consecutiveFailures: member.consecutiveFailures ?? 0,
          error: output.error,
          errorKind: classified.errorKind,
          retryAfterMs: classified.retryAfterMs,
        });
        return;
      }

      const parsed = parseTurnReceipt(output.text ?? "");
      const client = turnClient;
      let receiptPostedOrAsked = false;

      if (parsed.hasReceipt && parsed.receipt) {
        const ops = parsed.receipt;
        if (ops.title) {
          await client.action(swarmId, { action: "title", title: ops.title });
        }
        if (ops.add) {
          for (const addItem of ops.add) {
            await client.action(swarmId, {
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
            await client.action(swarmId, {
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
            await client.action(swarmId, {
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
            await client.action(swarmId, {
              action: "ask",
              key: card.key,
              title: card.title,
              text: card.text,
              options: card.options,
            });
            receiptPostedOrAsked = true;
          }
        }
      }

      // Deterministic Stop-Hooks: verify host facts before accepting [done] / turn completion
      const swarmBeforeComplete = this.store.getState().swarms[swarmId];
      const latestMember = swarmBeforeComplete?.members[member.name] ?? member;
      const hasOpenApprovalCard = swarmBeforeComplete
        ? Object.values(swarmBeforeComplete.cards).some(
            (c) => c.status === "open" && c.memberName === member.name,
          )
        : false;
      const plannedPostText = parsed.receipt?.post ?? parsed.cleanText ?? "";
      const authoredDonePost = swarmBeforeComplete
        ? swarmBeforeComplete.board.some(
            (p) => p.triggerTurnId === turn.turnId && isDoneClaimText(p.body),
          )
        : false;
      const claimsDone =
        Boolean(parsed.receipt?.complete) ||
        isDoneClaimText(plannedPostText) ||
        authoredDonePost;

      const rejectionKey = `${swarmId}:${member.name}`;
      if (this.enableStopHooks && swarmBeforeComplete && latestMember.state !== "killed") {
        const hookEval = evaluateTurnStopHooks({
          swarm: swarmBeforeComplete,
          member: latestMember,
          turn,
          claimsDone,
          hasOpenApprovalCard,
        });

        if (!hookEval.ok) {
          const rejections = (this.stopHookRejections.get(rejectionKey) ?? 0) + 1;
          this.stopHookRejections.set(rejectionKey, rejections);
          const violationText = hookEval.violations
            .map((v) => `[${v.code}] ${v.message}`)
            .join(" | ");

          this.store.dispatch({
            type: "CompleteTurn",
            swarmId,
            turnId: turn.turnId,
            memberName: member.name,
            sessionRef: output.sessionRef,
            summary: `[STOP-HOOK REJECTED] ${violationText.slice(0, 120)}`,
            usage: output.usage,
          });

          if (rejections <= this.maxStopHookRetries) {
            this.store.dispatch({
              type: "PostMessage",
              swarmId,
              actor: "kernel",
              body: `@${member.name} [STOP-HOOK REJECTED · attempt ${rejections}/${this.maxStopHookRetries}] Turn completion rejected due to host verification failure(s):\n${hookEval.violations.map((v) => `- [${v.code}] ${v.message}`).join("\n")}\nFix these issues before reporting done.`,
              kind: "system_notice",
            });
          } else {
            this.stopHookRejections.delete(rejectionKey);
            const escalateTo = member.name === "coordinator" ? "" : "@coordinator ";
            this.store.dispatch({
              type: "PostMessage",
              swarmId,
              actor: "kernel",
              body: `${escalateTo}[STOP-HOOK ESCALATION] Member '${member.name}' failed Stop-Hook verification ${rejections} consecutive times: ${violationText}. Please inspect, intervene, or discard/reassign.`,
              kind: "system_notice",
            });
          }
          return;
        }
        this.stopHookRejections.delete(rejectionKey);
      }

      if (parsed.hasReceipt && parsed.receipt) {
        if (parsed.receipt.post) {
          await client.action(swarmId, { action: "post", body: parsed.receipt.post });
          receiptPostedOrAsked = true;
        }
        if (parsed.receipt.complete) {
          await client.action(swarmId, { action: "complete", summary: parsed.receipt.complete });
          receiptPostedOrAsked = true;
        }
      }

      const swarmAfterOps: SwarmState | undefined = this.store.getState().swarms[swarmId];
      const alreadyActed =
        receiptPostedOrAsked ||
        (swarmAfterOps ? hasTurnAuthoredBoardAction(swarmAfterOps, turn.turnId) : false);

      if (!alreadyActed && parsed.cleanText.length > 0) {
        await client.action(swarmId, {
          action: "post",
          body: parsed.cleanText,
        });
      }

      this.crashFailoverVisited.delete(`${swarmId}:${member.name}`);
      this.store.dispatch({
        type: "CompleteTurn",
        swarmId,
        turnId: turn.turnId,
        memberName: member.name,
        sessionRef: output.sessionRef,
        summary: parsed.cleanText.slice(0, 140) || "completed",
        usage: output.usage,
      });
    } catch (err) {
      if (!this.started) return;
      if (!signal.aborted) {
        await streamPublisher.flush().catch(() => {});
      }
      const message = err instanceof Error ? err.message : String(err);
      this.onLog(`turn ${turn.turnId} (@${member.name}) error: ${message}`);
      const classified = classifyDriverError({ error: message });
      this.handleTurnFailure({
        swarmId,
        turn,
        memberName: member.name,
        profileId: member.profile,
        consecutiveFailures: member.consecutiveFailures ?? 0,
        error: message,
        errorKind: classified.errorKind,
        retryAfterMs: classified.retryAfterMs,
      });
    } finally {
      streamPublisher.stop();
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = undefined;
      }
    }
  }
}
