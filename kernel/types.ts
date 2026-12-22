export const WorkspaceModes = {
  Inherit: "inherit",
  Share: "share",
  Branch: "branch",
} as const;
export type WorkspaceMode = (typeof WorkspaceModes)[keyof typeof WorkspaceModes];

export const MemberLifecycles = {
  Waiting: "waiting",
  Working: "working",
  BlockedOnHuman: "blocked_on_human",
  Stopped: "stopped",
  Killed: "killed",
} as const;
export type MemberLifecycle = (typeof MemberLifecycles)[keyof typeof MemberLifecycles];

export const MemberArchetypes = {
  Coordinator: "coordinator",
  Author: "author",
  Verifier: "verifier",
} as const;
export type MemberArchetype = (typeof MemberArchetypes)[keyof typeof MemberArchetypes];

export const TrustTiers = {
  Human: "human",
  Coordinator: "coordinator",
  Worker: "worker",
  ExternalData: "external_data",
} as const;
export type TrustTier = (typeof TrustTiers)[keyof typeof TrustTiers];

export const SwarmStatuses = {
  Active: "active",
  PausedCircuitBreaker: "paused_circuit_breaker",
  Completed: "completed",
  Archived: "archived",
} as const;
export type SwarmStatus = (typeof SwarmStatuses)[keyof typeof SwarmStatuses];

export type HandoffMode =
  | "initial"
  | "native_resume"
  | "portable_handoff"
  | "same_profile_fork"
  | "checkpoint_handoff";

export type CircuitBreakerReason =
  | "max_causal_hops"
  | "pair_ping_pong"
  | "max_total_turns";

export type TurnErrorKind =
  | "rate_limit"
  | "quota_exhausted"
  | "timeout"
  | "fatal_crash";

export type TurnStreamKind =
  | "status"
  | "step"
  | "tool"
  | "delta"
  | "stdout"
  | "stderr";

export interface TurnStreamEvent {
  seq: number;
  swarmId: string;
  turnId: string;
  memberName: string;
  timestampMs: number;
  kind: TurnStreamKind;
  phase?: string;
  text: string;
}

export interface SessionRef {
  profile: string;
  sessionId: string;
  sessionFile?: string;
}

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  costUsd?: number;
  /** Optional end-of-turn context-window occupancy (replaces cumulative billed inputTokens for session rotation). */
  contextInputTokens?: number;
}

export interface ChannelInfo {
  name: string;
  topic: string;
  creator: string;
  archived: boolean;
  createdAtMs: number;
}

export type ChannelOp = "create" | "subscribe" | "unsubscribe" | "archive";

export interface MemberState {
  name: string;
  role: "coordinator" | "worker";
  archetype?: MemberArchetype;
  parentName: string;
  profile: string;
  model?: string;
  previousProfile?: string;
  workspaceMode: WorkspaceMode;
  workspacePath: string;
  branchName?: string;
  brief: string;
  taskSlice?: string;
  forkFrom?: string;
  channels: string[];
  owns?: string[];
  state: MemberLifecycle;
  boardCursor: number;
  activeTurnId: string | null;
  sessionRef: SessionRef | null;
  sessionInputTokens: number;
  sessionRotationCount?: number;
  pendingCheckpointHandoff?: boolean;
  limitedUntilMs?: number;
  consecutiveFailures?: number;
  createdAtMs: number;
  turnCount: number;
  usage: TokenUsage;
}

export interface DataAttachment {
  id: string;
  label: string;
  filePath: string;
  untrusted: boolean;
}

export type BoardPostKind =
  | "brief"
  | "message"
  | "card_ask"
  | "card_answer"
  | "system_notice"
  | "external_event";

export interface BoardPost {
  seq: number;
  postId: string;
  timestampMs: number;
  author: string;
  trustTier: TrustTier;
  kind: BoardPostKind;
  channel: string;
  body: string;
  mentions: string[];
  causalHop: number;
  triggerTurnId?: string;
  attachments?: DataAttachment[];
}

export interface ApprovalCard {
  cardId: string;
  swarmId: string;
  key: string;
  memberName: string;
  turnId?: string;
  title: string;
  text: string;
  options: string[];
  status: "open" | "answered" | "cancelled";
  kind?: "agent_ask" | "circuit_breaker" | "stall_escalation";
  selectedOption?: string;
  answeredBy?: string;
  createdAtMs: number;
  answeredAtMs?: number;
}

export interface TurnRecord {
  turnId: string;
  swarmId: string;
  memberName: string;
  profile: string;
  model?: string;
  triggerPostSeqs: number[];
  boardCursorStart: number;
  boardCursorEnd: number;
  causalHop: number;
  status: "claimed" | "completed" | "failed";
  startedAtMs: number;
  finishedAtMs?: number;
  turnTokenHash: string;
  summary?: string;
  error?: string;
  errorKind?: TurnErrorKind;
  handoffMode: HandoffMode;
  usage?: TokenUsage;
  leaseExpiresAtMs?: number;
  lastHeartbeatAtMs?: number;
  workerId?: string;
}

export interface SwarmLimits {
  maxCausalHops: number;
  maxPairPingPong: number;
  maxTotalTurns: number;
  stallGraceMs: number;
  maxSessionInputTokens: number;
}

export const DEFAULT_SWARM_LIMITS: SwarmLimits = {
  maxCausalHops: 8,
  maxPairPingPong: 3,
  maxTotalTurns: 60,
  stallGraceMs: 3000,
  maxSessionInputTokens: 120_000,
};

export interface SwarmState {
  swarmId: string;
  title: string;
  goal: string;
  rootWorkspace: string;
  verifyCommand?: string;
  status: SwarmStatus;
  pauseReason?: string;
  createdAtMs: number;
  updatedAtMs: number;
  limits: SwarmLimits;
  channels: Record<string, ChannelInfo>;
  members: Record<string, MemberState>;
  board: BoardPost[];
  cards: Record<string, ApprovalCard>;
  turns: Record<string, TurnRecord>;
  lastActivityAtMs: number;
  stallNotifiedAtSeq: number | null;
  consecutiveStallNotifications: number;
}

export interface StoreState {
  swarms: Record<string, SwarmState>;
  lastSeq: number;
}

export function createInitialStoreState(): StoreState {
  return {
    swarms: {},
    lastSeq: 0,
  };
}

export interface LedgerEventBase {
  seq: number;
  eventId: string;
  idempotencyKey?: string;
  timestampMs: number;
  swarmId: string;
}

export type LedgerEvent =
  | (LedgerEventBase & {
      type: "SwarmCreated";
      payload: {
        title: string;
        goal: string;
        rootWorkspace: string;
        coordinatorProfile: string;
        coordinatorModel?: string;
        verifyCommand?: string;
        limits: SwarmLimits;
      };
    })
  | (LedgerEventBase & {
      type: "TitleUpdated";
      payload: {
        actor: string;
        title: string;
      };
    })
  | (LedgerEventBase & {
      type: "MemberAdded";
      payload: {
        actor: string;
        member: MemberState;
      };
    })
  | (LedgerEventBase & {
      type: "MemberModelSwitched";
      payload: {
        actor: string;
        memberName: string;
        profile: string;
        model?: string;
        reason?: string;
      };
    })
  | (LedgerEventBase & {
      type: "MemberSessionRotated";
      payload: {
        memberName: string;
        previousSessionRef: SessionRef | null;
        sessionInputTokens: number;
        maxSessionInputTokens: number;
        reason: "session_token_limit";
        turnId: string;
      };
    })
  | (LedgerEventBase & {
      type: "MemberKilled";
      payload: {
        actor: string;
        memberName: string;
        reason?: string;
      };
    })
  | (LedgerEventBase & {
      type: "BoardPosted";
      payload: {
        post: BoardPost;
      };
    })
  | (LedgerEventBase & {
      type: "TurnClaimed";
      payload: {
        turn: TurnRecord;
      };
    })
  | (LedgerEventBase & {
      type: "TurnCompleted";
      payload: {
        turnId: string;
        memberName: string;
        sessionRef?: SessionRef | null;
        summary?: string;
        usage?: TokenUsage;
        nextState: "waiting" | "blocked_on_human";
      };
    })
  | (LedgerEventBase & {
      type: "TurnFailed";
      payload: {
        turnId: string;
        memberName: string;
        error: string;
        errorKind?: TurnErrorKind;
        resetState: "waiting" | "stopped" | "blocked_on_human";
        rewindCursor?: boolean;
        limitedUntilMs?: number;
      };
    })
  | (LedgerEventBase & {
      type: "TurnHeartbeat";
      payload: {
        turnId: string;
        memberName: string;
        leaseExpiresAtMs: number;
        workerId?: string;
      };
    })
  | (LedgerEventBase & {
      type: "CardAsked";
      payload: {
        card: ApprovalCard;
      };
    })
  | (LedgerEventBase & {
      type: "CardAnswered";
      payload: {
        cardId: string;
        selectedOption: string;
        answeredBy: string;
        resumeSwarm?: boolean;
        extraHops?: number;
        extraTurns?: number;
        completeSwarm?: boolean;
      };
    })
  | (LedgerEventBase & {
      type: "CircuitBreakerTripped";
      payload: {
        reason: CircuitBreakerReason;
        detail: string;
        memberName: string;
        cardId: string;
      };
    })
  | (LedgerEventBase & {
      type: "StallNoticeInjected";
      payload: {
        atBoardSeq: number;
        escalatedToHuman: boolean;
      };
    })
  | (LedgerEventBase & {
      type: "ChannelUpdated";
      payload: {
        actor: string;
        op: ChannelOp;
        channel: string;
        topic?: string;
        memberName?: string;
      };
    })
  | (LedgerEventBase & {
      type: "SwarmCompleted";
      payload: {
        actor: string;
        summary: string;
      };
    });

export interface CommandMeta {
  nowMs: number;
  idSeed: string;
  idempotencyKey?: string;
}

export interface AddMemberProvisionedSpec {
  name: string;
  archetype?: MemberArchetype;
  workspaceMode: WorkspaceMode;
  workspacePath: string;
  branchName?: string;
  taskSlice?: string;
  owns?: string[];
}

export type KernelCommand =
  | {
      type: "CreateSwarm";
      swarmId: string;
      title: string;
      goal: string;
      rootWorkspace: string;
      coordinatorProfile: string;
      coordinatorModel?: string;
      verifyCommand?: string;
      limits?: Partial<SwarmLimits>;
      initialMessage?: string;
    }
  | {
      type: "SetTitle";
      swarmId: string;
      actor: string;
      title: string;
    }
  | {
      type: "AddMembers";
      swarmId: string;
      actor: string;
      actorTurnId?: string;
      baseName: string;
      archetype?: MemberArchetype;
      profile: string;
      model?: string;
      brief: string;
      workspaceMode: WorkspaceMode;
      forkFrom?: string;
      channels?: string[];
      owns?: string[];
      n?: number;
      tasks?: string[];
      provisioned?: AddMemberProvisionedSpec[];
    }
  | {
      type: "SwitchModel";
      swarmId: string;
      actor: string;
      targetName: string;
      profile: string;
      model?: string;
      reason?: string;
    }
  | {
      type: "KillMember";
      swarmId: string;
      actor: string;
      targetName: string;
      reason?: string;
    }
  | {
      type: "PostMessage";
      swarmId: string;
      actor: string;
      actorTurnId?: string;
      body: string;
      channel?: string;
      kind?: BoardPostKind;
      attachments?: DataAttachment[];
      explicitMentions?: string[];
    }
  | {
      type: "InjectExternalEvent";
      swarmId: string;
      source: string;
      summary: string;
      targetMember?: string;
      attachments: DataAttachment[];
    }
  | {
      type: "AskHumanCard";
      swarmId: string;
      actor: string;
      actorTurnId?: string;
      key: string;
      title: string;
      text: string;
      options: string[];
    }
  | {
      type: "AnswerHumanCard";
      swarmId: string;
      cardId: string;
      selectedOption: string;
      answeredBy: string;
      comment?: string;
    }
  | {
      type: "ClaimNextTurn";
      swarmId: string;
      memberName?: string;
      turnTokenHash: string;
      sameProfileForkSupported?: boolean;
      leaseMs?: number;
      workerId?: string;
    }
  | {
      type: "CompleteTurn";
      swarmId: string;
      turnId: string;
      memberName: string;
      sessionRef?: SessionRef | null;
      summary?: string;
      usage?: TokenUsage;
    }
  | {
      type: "FailTurn";
      swarmId: string;
      turnId: string;
      memberName: string;
      error: string;
      errorKind?: TurnErrorKind;
      resetState?: "waiting" | "stopped" | "blocked_on_human";
      rewindCursor?: boolean;
      limitedUntilMs?: number;
    }
  | {
      type: "HeartbeatTurn";
      swarmId: string;
      turnId: string;
      memberName: string;
      leaseMs: number;
      workerId?: string;
    }
  | {
      type: "ExpireStaleLeases";
      swarmId: string;
    }
  | {
      type: "CheckQuiescenceStall";
      swarmId: string;
    }
  | {
      type: "ManageChannel";
      swarmId: string;
      actor: string;
      op: ChannelOp;
      channel: string;
      topic?: string;
      memberName?: string;
    }
  | {
      type: "CompleteSwarm";
      swarmId: string;
      actor: string;
      summary: string;
    };

export class KernelDecisionError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "KernelDecisionError";
    this.code = code;
  }
}
