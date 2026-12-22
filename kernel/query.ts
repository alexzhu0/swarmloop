import type { BoardPost, LedgerEvent, MemberState, StoreState, SwarmState, TurnRecord } from "./types.ts";

export function isPostVisibleToMember(post: BoardPost, member: MemberState): boolean {
  if (member.role === "coordinator" || member.name === "coordinator") return true;
  const ch = post.channel || "main";
  return ch === "main" || member.channels.includes(ch) || post.mentions.includes(member.name);
}

export function getMemberUnreadPosts(swarm: SwarmState, memberName: string): BoardPost[] {
  const member = swarm.members[memberName];
  if (!member) return [];
  return swarm.board.filter((p) => p.seq > member.boardCursor && isPostVisibleToMember(p, member));
}

export function listReadyMembers(swarm: SwarmState, nowMs?: number): string[] {
  if (swarm.status !== "active") return [];

  const candidates: Array<{ name: string; earliestSeq: number }> = [];
  for (const member of Object.values(swarm.members)) {
    if (member.state !== "waiting" && member.state !== "stopped") continue;
    if (nowMs !== undefined && member.limitedUntilMs !== undefined && member.limitedUntilMs > nowMs) {
      continue;
    }
    const unread = getMemberUnreadPosts(swarm, member.name);
    const firstTrigger = unread.find((p) => p.mentions.includes(member.name));
    if (firstTrigger) {
      candidates.push({ name: member.name, earliestSeq: firstTrigger.seq });
    }
  }

  candidates.sort((a, b) => a.earliestSeq - b.earliestSeq || a.name.localeCompare(b.name));
  return candidates.map((c) => c.name);
}

export function getNextCooldownExpiryMs(swarm: SwarmState, nowMs: number): number | null {
  let earliest: number | null = null;
  for (const member of Object.values(swarm.members)) {
    if (member.state === "killed") continue;
    if (member.limitedUntilMs !== undefined && member.limitedUntilMs > nowMs) {
      if (earliest === null || member.limitedUntilMs < earliest) {
        earliest = member.limitedUntilMs;
      }
    }
  }
  return earliest;
}

export function findClaimedTurnById(
  state: StoreState,
  turnId: string,
): { swarm: SwarmState; turn: TurnRecord; member: MemberState } | null {
  for (const swarm of Object.values(state.swarms)) {
    const turn = swarm.turns[turnId];
    if (turn && turn.status === "claimed") {
      const member = swarm.members[turn.memberName];
      if (member) {
        return { swarm, turn, member };
      }
    }
  }
  return null;
}

export function getMemberRecentPosts(
  swarm: SwarmState,
  memberName: string,
  limit = 5,
): BoardPost[] {
  const authored = swarm.board.filter((p) => p.author === memberName);
  return authored.slice(Math.max(0, authored.length - limit));
}

export function getMemberByTurnTokenHash(
  swarm: SwarmState,
  turnTokenHash: string,
): { member: MemberState; turn: TurnRecord } | null {
  for (const turn of Object.values(swarm.turns)) {
    if (turn.status === "claimed" && turn.turnTokenHash === turnTokenHash) {
      const member = swarm.members[turn.memberName];
      if (member && member.state !== "killed") {
        return { member, turn };
      }
    }
  }
  return null;
}

export function hasTurnAuthoredBoardAction(swarm: SwarmState, turnId: string): boolean {
  const posted = swarm.board.some((p) => p.triggerTurnId === turnId);
  if (posted) return true;
  return Object.values(swarm.cards).some((c) => c.turnId === turnId);
}

function formatTs(tsMs: number): string {
  const d = new Date(tsMs);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}Z`;
}

export function explainWhy(
  swarm: SwarmState,
  events: readonly LedgerEvent[],
  turnId?: string,
): string {
  const swarmEvents = events.filter((e) => e.swarmId === swarm.swarmId);
  const lines: string[] = [];

  if (turnId) {
    const turn = swarm.turns[turnId];
    if (!turn) {
      return `Turn '${turnId}' not found in swarm '${swarm.swarmId}'.`;
    }
    const member = swarm.members[turn.memberName];
    lines.push(
      `Turn ${turn.turnId} · member=${turn.memberName} · profile=${turn.profile}${turn.model ? `/${turn.model}` : ""} · handoff=${turn.handoffMode} · status=${turn.status}`,
    );
    lines.push(
      `  Workspace: ${member?.workspaceMode ?? "inherit"} · ${member?.workspacePath ?? swarm.rootWorkspace}${member?.branchName ? ` (${member.branchName})` : ""}`,
    );
    lines.push(`  Causal hop: ${turn.causalHop} · Board offset: ${turn.boardCursorStart} -> ${turn.boardCursorEnd}`);
    lines.push(`  Triggered by board posts:`);
    for (const seq of turn.triggerPostSeqs) {
      const post = swarm.board.find((p) => p.seq === seq);
      if (post) {
        const snippet = post.body.replace(/\s+/g, " ").slice(0, 120);
        lines.push(
          `    #${post.seq} [${formatTs(post.timestampMs)}] ${post.author} (${post.trustTier}, hop=${post.causalHop}): ${snippet}`,
        );
      }
    }
    if (turn.summary) {
      lines.push(`  Summary: ${turn.summary}`);
    }
    if (turn.error) {
      lines.push(`  Error: ${turn.error}`);
    }
    return lines.join("\n");
  }

  lines.push(`Swarm ${swarm.swarmId} · ${swarm.title} [${swarm.status}]`);
  lines.push(`Goal: ${swarm.goal}`);
  lines.push(`Workspace: ${swarm.rootWorkspace}`);
  lines.push(`Timeline (${swarmEvents.length} ledger events):`);

  for (const ev of swarmEvents) {
    const ts = formatTs(ev.timestampMs);
    switch (ev.type) {
      case "SwarmCreated":
        lines.push(`  ${ts} [CREATED] coordinator profile=${ev.payload.coordinatorProfile}`);
        break;
      case "MemberAdded":
        lines.push(
          `  ${ts} [ADD] ${ev.payload.actor} added @${ev.payload.member.name} (profile=${ev.payload.member.profile}, ws=${ev.payload.member.workspaceMode}${ev.payload.member.branchName ? `:${ev.payload.member.branchName}` : ""})`,
        );
        break;
      case "MemberModelSwitched":
        lines.push(
          `  ${ts} [MODEL] ${ev.payload.actor} switched @${ev.payload.memberName} -> ${ev.payload.profile}${ev.payload.model ? `/${ev.payload.model}` : ""}`,
        );
        break;
      case "MemberSessionRotated":
        lines.push(
          `  ${ts} [ROTATE] @${ev.payload.memberName} session rotated (${ev.payload.sessionInputTokens}/${ev.payload.maxSessionInputTokens} input tokens, reason=${ev.payload.reason})`,
        );
        break;
      case "MemberKilled":
        lines.push(`  ${ts} [KILL] ${ev.payload.actor} killed @${ev.payload.memberName}`);
        break;
      case "BoardPosted": {
        const p = ev.payload.post;
        const snippet = p.body.replace(/\s+/g, " ").slice(0, 96);
        const mTag = p.mentions.length > 0 ? ` -> @${p.mentions.join(" @")}` : "";
        const chTag = p.channel && p.channel !== "main" ? ` [#${p.channel}]` : "";
        lines.push(`  ${ts} [POST #${p.seq}]${chTag} ${p.author}${mTag} (hop=${p.causalHop}): ${snippet}`);
        break;
      }
      case "ChannelUpdated": {
        const p = ev.payload;
        const detail = p.memberName ? ` @${p.memberName}` : p.topic ? ` (${p.topic})` : "";
        lines.push(`  ${ts} [CHANNEL] ${p.actor} ${p.op} #${p.channel}${detail}`);
        break;
      }
      case "TurnClaimed": {
        const t = ev.payload.turn;
        lines.push(
          `  ${ts} [CLAIM] ${t.turnId} @${t.memberName} (${t.profile}, ${t.handoffMode}, triggers=#${t.triggerPostSeqs.join(",#")})`,
        );
        break;
      }
      case "TurnCompleted":
        lines.push(
          `  ${ts} [DONE] ${ev.payload.turnId} @${ev.payload.memberName} -> ${ev.payload.nextState}${ev.payload.summary ? ` (${ev.payload.summary.slice(0, 72)})` : ""}`,
        );
        break;
      case "TurnFailed":
        lines.push(
          `  ${ts} [FAIL] ${ev.payload.turnId} @${ev.payload.memberName}${ev.payload.errorKind ? ` [${ev.payload.errorKind}]` : ""}: ${ev.payload.error}`,
        );
        break;
      case "TurnHeartbeat":
        lines.push(
          `  ${ts} [HEARTBEAT] ${ev.payload.turnId} @${ev.payload.memberName} (leaseUntil=${ev.payload.leaseExpiresAtMs})`,
        );
        break;
      case "CardAsked":
        lines.push(
          `  ${ts} [CARD ASK] ${ev.payload.card.cardId} by @${ev.payload.card.memberName}: ${ev.payload.card.title}`,
        );
        break;
      case "CardAnswered":
        lines.push(
          `  ${ts} [CARD ANSWER] ${ev.payload.cardId} by ${ev.payload.answeredBy}: ${ev.payload.selectedOption}`,
        );
        break;
      case "CircuitBreakerTripped":
        lines.push(
          `  ${ts} [BREAKER] ${ev.payload.reason} on @${ev.payload.memberName}: ${ev.payload.detail}`,
        );
        break;
      case "StallNoticeInjected":
        lines.push(
          `  ${ts} [STALL] quiescence at post #${ev.payload.atBoardSeq} (escalated=${String(ev.payload.escalatedToHuman)})`,
        );
        break;
      case "SwarmCompleted":
        lines.push(`  ${ts} [COMPLETED] by ${ev.payload.actor}: ${ev.payload.summary}`);
        break;
      default:
        break;
    }
  }
  return lines.join("\n");
}
