import crypto from "node:crypto";
import { hasTurnAuthoredBoardAction, listReadyMembers } from "../kernel/query.ts";
import { EventSourcedStore, hashTurnToken } from "../kernel/store.ts";
import type { LedgerEvent, SwarmState, TurnRecord } from "../kernel/types.ts";
import { SwarmHttpClient } from "../protocol/client.ts";
import {
  buildTurnPrompt,
  parseTurnReceipt,
  writeTurnContextFile,
} from "../protocol/receipt.ts";
import { getWorkspaceGitSummary } from "../workspace/git-worktree.ts";
import type { ProfileRegistry } from "../adapters/agents/registry.ts";
import type { ChannelNotifier } from "../adapters/channels/desktop.ts";

export interface SupervisorOptions {
  store: EventSourcedStore;
  registry: ProfileRegistry;
  apiUrl: string;
  maxConcurrentTurns?: number;
  stallPollMs?: number;
  channels?: ChannelNotifier[];
  onLog?: (msg: string) => void;
}

export class SwarmSupervisor {
  private readonly store: EventSourcedStore;
  private readonly registry: ProfileRegistry;
  private readonly apiUrl: string;
  private readonly maxConcurrentTurns: number;
  private readonly stallPollMs: number;
  private readonly channels: ChannelNotifier[];
  private readonly onLog: (msg: string) => void;

  private activeTurns: Map<string, AbortController>;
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
    this.channels = options.channels ?? [];
    this.onLog = options.onLog ?? (() => {});

    this.activeTurns = new Map();
    this.started = false;
    this.pumping = false;
    this.pumpQueued = false;
  }

  start(): void {
    if (this.started) return;
    this.started = true;

    this.store.recoverOrphanedTurns();

    this.unsubscribe = this.store.subscribe((events) => {
      for (const ev of events) {
        if (ev.type === "CardAsked") {
          for (const ch of this.channels) {
            Promise.resolve(ch.notifyCard(ev.payload.card, this.apiUrl)).catch((err) => {
              this.onLog(`channel notify error: ${err instanceof Error ? err.message : String(err)}`);
            });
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
    for (const [, controller] of this.activeTurns) {
      controller.abort();
    }
    this.activeTurns.clear();
  }

  getActiveTurnCount(): number {
    return this.activeTurns.size;
  }

  private checkAllSwarmsForStall(): void {
    if (!this.started) return;
    const state = this.store.getState();
    for (const swarm of Object.values(state.swarms)) {
      if (swarm.status !== "active") continue;
      this.store.dispatch({
        type: "CheckQuiescenceStall",
        swarmId: swarm.swarmId,
      });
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
      const state = this.store.getState();
      for (const swarm of Object.values(state.swarms)) {
        if (swarm.status !== "active") continue;
        if (this.activeTurns.size >= this.maxConcurrentTurns) break;

        const ready = listReadyMembers(swarm);
        for (const memberName of ready) {
          if (this.activeTurns.size >= this.maxConcurrentTurns) break;
          this.tryClaimAndRun(swarm.swarmId, memberName);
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

  private tryClaimAndRun(swarmId: string, memberName: string): void {
    const swarm = this.store.getState().swarms[swarmId];
    if (!swarm) return;
    const member = swarm.members[memberName];
    if (!member) return;

    let sameProfileForkSupported = false;
    try {
      const resolved = this.registry.resolve(member.profile);
      sameProfileForkSupported = Boolean(resolved.adapter.supportsSameProfileFork);
    } catch {
      sameProfileForkSupported = false;
    }

    const turnToken = crypto.randomBytes(24).toString("hex");
    const turnTokenHash = hashTurnToken(turnToken);

    const events: LedgerEvent[] = this.store.dispatch({
      type: "ClaimNextTurn",
      swarmId,
      memberName,
      turnTokenHash,
      sameProfileForkSupported,
    });

    const claimed = events.find((e) => e.type === "TurnClaimed");
    if (!claimed || claimed.type !== "TurnClaimed") return;

    const turn = claimed.payload.turn;
    const controller = new AbortController();
    this.activeTurns.set(turn.turnId, controller);

    void this.executeTurn(swarmId, turn, turnToken, controller.signal).finally(() => {
      this.activeTurns.delete(turn.turnId);
      this.schedulePump();
    });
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

    try {
      const { profile, adapter } = this.registry.resolve(member.profile);
      const unreadPosts = swarmBefore.board.filter(
        (p) => p.seq > turn.boardCursorStart && p.seq <= turn.boardCursorEnd,
      );
      const workspaceSummary = getWorkspaceGitSummary(member.workspacePath);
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

      const output = await adapter.runTurn({
        swarmId,
        turnId: turn.turnId,
        memberName: member.name,
        role: member.role,
        profile,
        cwd: member.workspacePath,
        stateDir: this.store.stateDir,
        prompt,
        contextFile,
        apiUrl: this.apiUrl,
        turnToken,
        model: member.model,
        sessionRef: member.sessionRef,
        forkSessionRef,
        signal,
      });

      if (output.error) {
        this.store.dispatch({
          type: "FailTurn",
          swarmId,
          turnId: turn.turnId,
          memberName: member.name,
          error: output.error,
          resetState: "waiting",
        });
        this.store.dispatch({
          type: "PostMessage",
          swarmId,
          actor: "kernel",
          body: `Turn ${turn.turnId} for @${member.name} failed: ${output.error}`,
          kind: "system_notice",
        });
        return;
      }

      const parsed = parseTurnReceipt(output.text ?? "");
      const client = new SwarmHttpClient({ apiUrl: this.apiUrl, token: turnToken });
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
              profile: addItem.profile,
              model: addItem.model,
              brief: addItem.brief,
              workspace: addItem.workspace,
              fork: addItem.fork,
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
            });
          }
        }
        if (ops.post) {
          await client.action(swarmId, { action: "post", body: ops.post });
          receiptPostedOrAsked = true;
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
        if (ops.complete) {
          await client.action(swarmId, { action: "complete", summary: ops.complete });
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
      const message = err instanceof Error ? err.message : String(err);
      this.onLog(`turn ${turn.turnId} (@${member.name}) error: ${message}`);
      this.store.dispatch({
        type: "FailTurn",
        swarmId,
        turnId: turn.turnId,
        memberName: member.name,
        error: message,
        resetState: "waiting",
      });
    }
  }
}
