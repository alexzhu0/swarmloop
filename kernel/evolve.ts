import { DEFAULT_SWARM_LIMITS, type LedgerEvent, type StoreState, type SwarmState } from "./types.ts";

function cloneSwarm(swarm: SwarmState): SwarmState {
  return {
    ...swarm,
    limits: { ...swarm.limits },
    channels: { ...swarm.channels },
    members: { ...swarm.members },
    board: swarm.board.slice(),
    cards: { ...swarm.cards },
    turns: { ...swarm.turns },
  };
}

export function evolve(state: StoreState, event: LedgerEvent): StoreState {
  const nextSwarms: Record<string, SwarmState> = { ...state.swarms };

  switch (event.type) {
    case "SwarmCreated": {
      const p = event.payload;
      nextSwarms[event.swarmId] = {
        swarmId: event.swarmId,
        title: p.title,
        goal: p.goal,
        rootWorkspace: p.rootWorkspace,
        verifyCommand: p.verifyCommand,
        status: "active",
        createdAtMs: event.timestampMs,
        updatedAtMs: event.timestampMs,
        limits: { ...DEFAULT_SWARM_LIMITS, ...p.limits },
        channels: {
          main: {
            name: "main",
            topic: "Primary coordination channel",
            creator: "kernel",
            archived: false,
            createdAtMs: event.timestampMs,
          },
        },
        members: {
          coordinator: {
            name: "coordinator",
            role: "coordinator",
            archetype: "coordinator",
            parentName: "human",
            profile: p.coordinatorProfile,
            model: p.coordinatorModel,
            workspaceMode: "inherit",
            workspacePath: p.rootWorkspace,
            brief: `Coordinate swarm goal: ${p.goal}`,
            channels: ["main"],
            state: "waiting",
            boardCursor: 0,
            activeTurnId: null,
            sessionRef: null,
            sessionInputTokens: 0,
            sessionRotationCount: 0,
            createdAtMs: event.timestampMs,
            turnCount: 0,
            usage: { inputTokens: 0, outputTokens: 0 },
          },
        },
        board: [],
        cards: {},
        turns: {},
        lastActivityAtMs: event.timestampMs,
        stallNotifiedAtSeq: null,
        consecutiveStallNotifications: 0,
      };
      break;
    }

    case "TitleUpdated": {
      const prev = state.swarms[event.swarmId];
      if (!prev) break;
      const swarm = cloneSwarm(prev);
      swarm.title = event.payload.title;
      swarm.updatedAtMs = event.timestampMs;
      nextSwarms[event.swarmId] = swarm;
      break;
    }

    case "MemberAdded": {
      const prev = state.swarms[event.swarmId];
      if (!prev) break;
      const swarm = cloneSwarm(prev);
      swarm.members[event.payload.member.name] = {
        ...event.payload.member,
        archetype:
          event.payload.member.archetype ??
          (event.payload.member.role === "coordinator" ? "coordinator" : undefined),
        sessionInputTokens: event.payload.member.sessionInputTokens ?? 0,
        sessionRotationCount: event.payload.member.sessionRotationCount ?? 0,
        channels: event.payload.member.channels.slice(),
        owns: event.payload.member.owns?.slice(),
        usage: { ...event.payload.member.usage },
      };
      swarm.updatedAtMs = event.timestampMs;
      swarm.lastActivityAtMs = event.timestampMs;
      swarm.consecutiveStallNotifications = 0;
      nextSwarms[event.swarmId] = swarm;
      break;
    }

    case "MemberModelSwitched": {
      const prev = state.swarms[event.swarmId];
      if (!prev) break;
      const member = prev.members[event.payload.memberName];
      if (!member) break;
      const swarm = cloneSwarm(prev);
      const profileChanged = member.profile !== event.payload.profile;
      swarm.members[member.name] = {
        ...member,
        previousProfile: profileChanged ? member.profile : member.previousProfile,
        profile: event.payload.profile,
        model: event.payload.model,
        sessionRef: profileChanged ? null : member.sessionRef,
        sessionInputTokens: profileChanged ? 0 : (member.sessionInputTokens ?? 0),
        pendingCheckpointHandoff: profileChanged ? undefined : member.pendingCheckpointHandoff,
        limitedUntilMs: undefined,
        consecutiveFailures: 0,
      };
      swarm.updatedAtMs = event.timestampMs;
      nextSwarms[event.swarmId] = swarm;
      break;
    }

    case "MemberSessionRotated": {
      const prev = state.swarms[event.swarmId];
      if (!prev) break;
      const member = prev.members[event.payload.memberName];
      if (!member) break;
      const swarm = cloneSwarm(prev);
      swarm.members[member.name] = {
        ...member,
        sessionRef: null,
        sessionInputTokens: 0,
        sessionRotationCount: (member.sessionRotationCount ?? 0) + 1,
        pendingCheckpointHandoff: true,
      };
      swarm.updatedAtMs = event.timestampMs;
      nextSwarms[event.swarmId] = swarm;
      break;
    }

    case "MemberKilled": {
      const prev = state.swarms[event.swarmId];
      if (!prev) break;
      const member = prev.members[event.payload.memberName];
      if (!member) break;
      const swarm = cloneSwarm(prev);
      if (member.activeTurnId && swarm.turns[member.activeTurnId]?.status === "claimed") {
        swarm.turns[member.activeTurnId] = {
          ...swarm.turns[member.activeTurnId],
          status: "failed",
          finishedAtMs: event.timestampMs,
          error: "member_killed",
        };
      }
      for (const [cardId, card] of Object.entries(swarm.cards)) {
        if (card.status === "open" && card.kind === "agent_ask" && card.memberName === member.name) {
          swarm.cards[cardId] = { ...card, status: "cancelled" };
        }
      }
      swarm.members[member.name] = {
        ...member,
        state: "killed",
        activeTurnId: null,
        limitedUntilMs: undefined,
      };
      swarm.updatedAtMs = event.timestampMs;
      nextSwarms[event.swarmId] = swarm;
      break;
    }

    case "BoardPosted": {
      const prev = state.swarms[event.swarmId];
      if (!prev) break;
      const swarm = cloneSwarm(prev);
      swarm.board.push(event.payload.post);
      swarm.updatedAtMs = event.timestampMs;
      if (event.payload.post.author !== "kernel") {
        swarm.lastActivityAtMs = event.timestampMs;
        if (event.payload.post.mentions.length > 0 || event.payload.post.author === "human") {
          swarm.consecutiveStallNotifications = 0;
        }
      }
      nextSwarms[event.swarmId] = swarm;
      break;
    }

    case "TurnClaimed": {
      const prev = state.swarms[event.swarmId];
      if (!prev) break;
      const turn = event.payload.turn;
      const member = prev.members[turn.memberName];
      if (!member) break;
      const swarm = cloneSwarm(prev);
      swarm.turns[turn.turnId] = { ...turn };
      swarm.members[member.name] = {
        ...member,
        state: "working",
        activeTurnId: turn.turnId,
        boardCursor: turn.boardCursorEnd,
        previousProfile: undefined,
        limitedUntilMs: undefined,
      };
      swarm.updatedAtMs = event.timestampMs;
      swarm.lastActivityAtMs = event.timestampMs;
      nextSwarms[event.swarmId] = swarm;
      break;
    }

    case "TurnCompleted": {
      const prev = state.swarms[event.swarmId];
      if (!prev) break;
      const p = event.payload;
      const turn = prev.turns[p.turnId];
      const member = prev.members[p.memberName];
      if (!turn || !member) break;
      const swarm = cloneSwarm(prev);
      swarm.turns[p.turnId] = {
        ...turn,
        status: "completed",
        finishedAtMs: event.timestampMs,
        summary: p.summary,
        usage: p.usage,
      };
      const rawCtx = p.usage?.contextInputTokens;
      const hasContextInputTokens =
        typeof rawCtx === "number" && Number.isFinite(rawCtx) && rawCtx >= 0;
      const rawIn = p.usage?.inputTokens;
      const rawOut = p.usage?.outputTokens;
      const addIn =
        typeof rawIn === "number" && Number.isFinite(rawIn) && rawIn > 0 ? Math.floor(rawIn) : 0;
      const addOut =
        typeof rawOut === "number" && Number.isFinite(rawOut) && rawOut > 0 ? Math.floor(rawOut) : 0;
      const nextState = member.state === "killed" ? "killed" : p.nextState;
      swarm.members[member.name] = {
        ...member,
        state: nextState,
        activeTurnId: null,
        sessionRef: p.sessionRef !== undefined ? p.sessionRef : member.sessionRef,
        sessionInputTokens: hasContextInputTokens
          ? Math.floor(rawCtx)
          : (member.sessionInputTokens ?? 0) + addIn,
        pendingCheckpointHandoff: undefined,
        limitedUntilMs: undefined,
        consecutiveFailures: 0,
        turnCount: member.turnCount + 1,
        usage: {
          inputTokens: member.usage.inputTokens + addIn,
          outputTokens: member.usage.outputTokens + addOut,
          costUsd:
            member.usage.costUsd !== undefined || p.usage?.costUsd !== undefined
              ? (member.usage.costUsd ?? 0) + (p.usage?.costUsd ?? 0)
              : undefined,
        },
      };
      swarm.updatedAtMs = event.timestampMs;
      swarm.lastActivityAtMs = event.timestampMs;
      nextSwarms[event.swarmId] = swarm;
      break;
    }

    case "TurnFailed": {
      const prev = state.swarms[event.swarmId];
      if (!prev) break;
      const p = event.payload;
      const turn = prev.turns[p.turnId];
      const member = prev.members[p.memberName];
      if (!turn || !member) break;
      const swarm = cloneSwarm(prev);
      swarm.turns[p.turnId] = {
        ...turn,
        status: "failed",
        finishedAtMs: event.timestampMs,
        error: p.error,
        errorKind: p.errorKind,
      };
      const nextState = member.state === "killed" ? "killed" : p.resetState;
      swarm.members[member.name] = {
        ...member,
        state: nextState,
        activeTurnId: null,
        boardCursor: p.rewindCursor ? turn.boardCursorStart : member.boardCursor,
        limitedUntilMs: p.limitedUntilMs,
        consecutiveFailures: (member.consecutiveFailures ?? 0) + 1,
      };
      swarm.updatedAtMs = event.timestampMs;
      swarm.lastActivityAtMs = event.timestampMs;
      nextSwarms[event.swarmId] = swarm;
      break;
    }

    case "TurnHeartbeat": {
      const prev = state.swarms[event.swarmId];
      if (!prev) break;
      const p = event.payload;
      const turn = prev.turns[p.turnId];
      if (!turn) break;
      const swarm = cloneSwarm(prev);
      swarm.turns[p.turnId] = {
        ...turn,
        leaseExpiresAtMs: p.leaseExpiresAtMs,
        lastHeartbeatAtMs: event.timestampMs,
        workerId: p.workerId ?? turn.workerId,
      };
      swarm.updatedAtMs = event.timestampMs;
      swarm.lastActivityAtMs = event.timestampMs;
      nextSwarms[event.swarmId] = swarm;
      break;
    }

    case "CardAsked": {
      const prev = state.swarms[event.swarmId];
      if (!prev) break;
      const swarm = cloneSwarm(prev);
      swarm.cards[event.payload.card.cardId] = { ...event.payload.card };
      const member = swarm.members[event.payload.card.memberName];
      if (member && member.state === "waiting") {
        swarm.members[member.name] = { ...member, state: "blocked_on_human" };
      }
      swarm.updatedAtMs = event.timestampMs;
      swarm.lastActivityAtMs = event.timestampMs;
      nextSwarms[event.swarmId] = swarm;
      break;
    }

    case "CardAnswered": {
      const prev = state.swarms[event.swarmId];
      if (!prev) break;
      const p = event.payload;
      const card = prev.cards[p.cardId];
      if (!card) break;
      const swarm = cloneSwarm(prev);
      swarm.cards[card.cardId] = {
        ...card,
        status: "answered",
        selectedOption: p.selectedOption,
        answeredBy: p.answeredBy,
        answeredAtMs: event.timestampMs,
      };
      const member = swarm.members[card.memberName];
      const hasOtherOpenAgentCard = Object.values(swarm.cards).some(
        (c) =>
          c.cardId !== card.cardId &&
          c.status === "open" &&
          c.kind === "agent_ask" &&
          c.memberName === card.memberName,
      );
      if (member && member.state === "blocked_on_human" && !hasOtherOpenAgentCard) {
        swarm.members[member.name] = { ...member, state: "waiting" };
      }
      if (p.resumeSwarm && swarm.status === "paused_circuit_breaker") {
        swarm.status = "active";
        swarm.pauseReason = undefined;
      }
      if (p.extraHops) {
        swarm.limits.maxCausalHops += p.extraHops;
      }
      if (p.extraTurns) {
        swarm.limits.maxTotalTurns += p.extraTurns;
      }
      swarm.updatedAtMs = event.timestampMs;
      swarm.lastActivityAtMs = event.timestampMs;
      swarm.consecutiveStallNotifications = 0;
      nextSwarms[event.swarmId] = swarm;
      break;
    }

    case "CircuitBreakerTripped": {
      const prev = state.swarms[event.swarmId];
      if (!prev) break;
      const swarm = cloneSwarm(prev);
      swarm.status = "paused_circuit_breaker";
      swarm.pauseReason = `${event.payload.reason}: ${event.payload.detail}`;
      swarm.updatedAtMs = event.timestampMs;
      swarm.lastActivityAtMs = event.timestampMs;
      nextSwarms[event.swarmId] = swarm;
      break;
    }

    case "StallNoticeInjected": {
      const prev = state.swarms[event.swarmId];
      if (!prev) break;
      const swarm = cloneSwarm(prev);
      swarm.stallNotifiedAtSeq = event.payload.atBoardSeq;
      swarm.consecutiveStallNotifications += 1;
      swarm.updatedAtMs = event.timestampMs;
      swarm.lastActivityAtMs = event.timestampMs;
      nextSwarms[event.swarmId] = swarm;
      break;
    }

    case "ChannelUpdated": {
      const prev = state.swarms[event.swarmId];
      if (!prev) break;
      const swarm = cloneSwarm(prev);
      const p = event.payload;
      switch (p.op) {
        case "create": {
          swarm.channels[p.channel] = {
            name: p.channel,
            topic: p.topic ?? "",
            creator: p.actor,
            archived: false,
            createdAtMs: event.timestampMs,
          };
          break;
        }
        case "subscribe": {
          if (p.memberName && swarm.members[p.memberName]) {
            const member = swarm.members[p.memberName];
            if (!member.channels.includes(p.channel)) {
              swarm.members[member.name] = {
                ...member,
                channels: [...member.channels, p.channel],
              };
            }
          }
          break;
        }
        case "unsubscribe": {
          if (p.memberName && swarm.members[p.memberName]) {
            const member = swarm.members[p.memberName];
            swarm.members[member.name] = {
              ...member,
              channels: member.channels.filter((ch) => ch !== p.channel),
            };
          }
          break;
        }
        case "archive": {
          const existing = swarm.channels[p.channel];
          if (existing) {
            swarm.channels[p.channel] = {
              ...existing,
              archived: true,
            };
          }
          break;
        }
      }
      swarm.updatedAtMs = event.timestampMs;
      nextSwarms[event.swarmId] = swarm;
      break;
    }

    case "SwarmCompleted": {
      const prev = state.swarms[event.swarmId];
      if (!prev) break;
      const swarm = cloneSwarm(prev);
      swarm.status = "completed";
      swarm.updatedAtMs = event.timestampMs;
      swarm.lastActivityAtMs = event.timestampMs;
      nextSwarms[event.swarmId] = swarm;
      break;
    }
  }

  return {
    swarms: nextSwarms,
    lastSeq: Math.max(state.lastSeq, event.seq),
  };
}

export function replayLedger(initial: StoreState, events: readonly LedgerEvent[]): StoreState {
  let state = initial;
  for (const event of events) {
    state = evolve(state, event);
  }
  return state;
}
